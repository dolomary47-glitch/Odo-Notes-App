/**
 * Boot-time dictation model install orchestration (`src/lib/model-install.ts`).
 *
 * `@tauri-apps/api/core` is mocked so `invoke` and `Channel` are fakes; `window`
 * is a minimal event-target stub because vitest runs in the `node` environment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  channels: [] as { onmessage: ((data: never) => void) | null }[],
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  Channel: class {
    onmessage: ((data: never) => void) | null = null;
    constructor() {
      mocks.channels.push(this);
    }
  },
}));

function makeWindow(tauri: boolean) {
  const dispatched: { type: string; detail: unknown }[] = [];
  const listeners = new Map<string, Set<(event: { type: string }) => void>>();
  const w: Record<string, unknown> = {
    addEventListener(type: string, fn: (event: { type: string }) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: { type: string }) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string; detail?: unknown }) {
      dispatched.push({ type: event.type, detail: event.detail });
      listeners.get(event.type)?.forEach((fn) => fn(event));
      return true;
    },
  };
  if (tauri) w.__TAURI_INTERNALS__ = {};
  vi.stubGlobal('window', w);
  vi.stubGlobal(
    'CustomEvent',
    class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
  );
  return { w, dispatched };
}

async function freshModule() {
  vi.resetModules();
  return await import('../model-install');
}

function statusEvents(dispatched: { type: string; detail: unknown }[]) {
  return dispatched
    .filter((e) => e.type === 'odo:model-status')
    .map((e) => e.detail as Record<string, unknown>);
}

function readyCount(dispatched: { type: string }[]) {
  return dispatched.filter((e) => e.type === 'odo:model-ready').length;
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.channels.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('bootModelInstall', () => {
  it('marks the model ready immediately outside the Tauri webview', async () => {
    const { dispatched } = makeWindow(false);
    const mod = await freshModule();

    mod.bootModelInstall();
    await expect(mod.waitForModelReady()).resolves.toBeUndefined();

    expect(readyCount(dispatched)).toBe(1);
    expect(mocks.invoke).not.toHaveBeenCalled();
    const phases = statusEvents(dispatched).map((d) => d.phase);
    expect(phases).toContain('not-needed');
  });

  it('skips the download when no local model is needed', async () => {
    const { dispatched } = makeWindow(true);
    mocks.invoke.mockResolvedValueOnce({ needed: false, installed: false, path: null });
    const mod = await freshModule();

    mod.bootModelInstall();
    await vi.waitFor(() => expect(readyCount(dispatched)).toBe(1));

    expect(mocks.invoke).toHaveBeenCalledWith('dictation_model_status');
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      'dictation_model_install',
      expect.anything()
    );
  });

  it('skips the download when a model is already installed', async () => {
    const { dispatched } = makeWindow(true);
    mocks.invoke.mockResolvedValueOnce({
      needed: true,
      installed: true,
      path: '/models/ggml-base-q5_1.bin',
    });
    const mod = await freshModule();

    mod.bootModelInstall();
    await vi.waitFor(() => expect(readyCount(dispatched)).toBe(1));
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      'dictation_model_install',
      expect.anything()
    );
  });

  it('runs the install and reports progress percentages', async () => {
    const { dispatched } = makeWindow(true);
    let resolveInstall: (value: unknown) => void = () => {};
    mocks.invoke
      .mockResolvedValueOnce({ needed: true, installed: false, path: null })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInstall = resolve;
          })
      );
    const mod = await freshModule();

    mod.bootModelInstall();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        'dictation_model_install',
        expect.objectContaining({ onProgress: expect.anything() })
      )
    );
    expect(mocks.channels).toHaveLength(1);

    const channel = mocks.channels[0];
    channel.onmessage?.({ phase: 'downloading', receivedBytes: 50, totalBytes: 200 } as never);
    channel.onmessage?.({ phase: 'downloading', receivedBytes: 10, totalBytes: 0 } as never);

    const events = statusEvents(dispatched);
    const pct = events.find((d) => d.percent === 25);
    expect(pct).toBeDefined();
    expect(pct?.phase).toBe('installing');
    const indeterminate = events.find((d) => d.percent === null && d.phase === 'installing');
    expect(indeterminate).toBeDefined();

    resolveInstall({ needed: true, installed: true, path: '/models/x.bin' });
    await vi.waitFor(() => expect(readyCount(dispatched)).toBe(1));
    expect(statusEvents(dispatched).at(-1)?.phase).toBe('finishing');
  });

  it('surfaces install errors without marking ready, then allows continue/retry', async () => {
    const { dispatched } = makeWindow(true);
    mocks.invoke
      .mockResolvedValueOnce({ needed: true, installed: false, path: null })
      .mockRejectedValueOnce('Could not download speech model: boom');
    const mod = await freshModule();

    mod.bootModelInstall();
    await vi.waitFor(() => {
      const last = statusEvents(dispatched).at(-1);
      expect(last?.phase).toBe('error');
      expect(last?.error).toBe('Could not download speech model: boom');
    });
    expect(readyCount(dispatched)).toBe(0);

    // Continue without dictation releases the boot gate.
    mod.continueWithoutModel();
    await expect(mod.waitForModelReady()).resolves.toBeUndefined();
    expect(readyCount(dispatched)).toBe(1);
  });

  it('retryModelInstall re-runs the status check and install', async () => {
    const { dispatched } = makeWindow(true);
    mocks.invoke
      .mockResolvedValueOnce({ needed: true, installed: false, path: null })
      .mockRejectedValueOnce('network down')
      .mockResolvedValueOnce({ needed: true, installed: false, path: null })
      .mockResolvedValueOnce({ needed: true, installed: true, path: '/models/x.bin' });
    const mod = await freshModule();

    mod.bootModelInstall();
    await vi.waitFor(() =>
      expect(statusEvents(dispatched).at(-1)?.phase).toBe('error')
    );

    mod.retryModelInstall();
    await vi.waitFor(() => expect(readyCount(dispatched)).toBe(1));
    expect(mocks.invoke).toHaveBeenCalledTimes(4);
  });

  it('bootModelInstall is idempotent — a second call does not re-check', async () => {
    const { dispatched } = makeWindow(true);
    mocks.invoke.mockResolvedValue({ needed: false, installed: false, path: null });
    const mod = await freshModule();

    mod.bootModelInstall();
    mod.bootModelInstall();
    await vi.waitFor(() => expect(readyCount(dispatched)).toBe(1));
    const statusCalls = mocks.invoke.mock.calls.filter(
      ([cmd]) => cmd === 'dictation_model_status'
    );
    expect(statusCalls).toHaveLength(1);
  });
});
