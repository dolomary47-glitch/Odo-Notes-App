/**
 * Boot-time dictation model install.
 *
 * On launch the app checks whether a local whisper model is required and
 * present (`dictation_model_status`). When it is missing, the model is
 * downloaded with streamed progress (`dictation_model_install`) while the
 * boot overlay shows a progress bar. Completion is signalled through window
 * CustomEvents — the same convention as `odo:app-ready` — so `AppPage` can
 * gate `odo:app-ready` on `odo:model-ready`.
 */
import {
  dictationModelStatus,
  ensureDictationModel,
  isTauriEnv,
} from '@/lib/tauri-api';

export const MODEL_STATUS_EVENT = 'odo:model-status';
export const MODEL_READY_EVENT = 'odo:model-ready';

export type ModelInstallPhase =
  | 'checking'
  | 'installing'
  | 'finishing'
  | 'error'
  | 'not-needed';

export interface ModelStatusDetail {
  phase: ModelInstallPhase;
  /** 0-100, or null while the total size is unknown (indeterminate). */
  percent: number | null;
  label: string;
  error?: string;
}

declare global {
  interface Window {
    /** Set once the model check/install has resolved (or been skipped). */
    __odoModelReady?: boolean;
  }
}

function hasWindow(): boolean {
  return typeof window !== 'undefined';
}

function dispatchStatus(detail: ModelStatusDetail): void {
  if (!hasWindow()) return;
  window.dispatchEvent(
    new CustomEvent<ModelStatusDetail>(MODEL_STATUS_EVENT, { detail })
  );
}

function markModelReady(): void {
  if (!hasWindow() || window.__odoModelReady) return;
  window.__odoModelReady = true;
  window.dispatchEvent(new CustomEvent(MODEL_READY_EVENT));
}

/** Resolves once the model gate is released (installed, skipped, or continued). */
export function waitForModelReady(): Promise<void> {
  if (!hasWindow() || window.__odoModelReady) return Promise.resolve();
  return new Promise((resolve) => {
    window.addEventListener(MODEL_READY_EVENT, () => resolve(), { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let started = false;

/** Idempotent entry point — call once on app mount. */
export function bootModelInstall(): void {
  if (started) return;
  started = true;
  void runStatusCheck();
}

/** Re-runs the whole check (used by the overlay's Retry button). */
export function retryModelInstall(): void {
  started = false;
  bootModelInstall();
}

/** Releases the boot gate without a model (dictation will error if used). */
export function continueWithoutModel(): void {
  markModelReady();
}

async function runStatusCheck(): Promise<void> {
  dispatchStatus({ phase: 'checking', percent: null, label: 'Checking speech model…' });
  if (!isTauriEnv()) {
    dispatchStatus({ phase: 'not-needed', percent: null, label: '' });
    markModelReady();
    return;
  }

  let status;
  try {
    status = await dictationModelStatus();
  } catch (error) {
    dispatchStatus({
      phase: 'error',
      percent: null,
      label: '',
      error: errorMessage(error),
    });
    return;
  }

  if (!status.needed || status.installed) {
    dispatchStatus({ phase: 'not-needed', percent: null, label: '' });
    markModelReady();
    return;
  }
  await runInstall();
}

async function runInstall(): Promise<void> {
  dispatchStatus({
    phase: 'installing',
    percent: null,
    label: 'Downloading speech model…',
  });
  try {
    await ensureDictationModel((progress) => {
      const percent =
        progress.totalBytes > 0
          ? (progress.receivedBytes / progress.totalBytes) * 100
          : null;
      const label =
        progress.phase === 'verifying'
          ? 'Verifying download…'
          : progress.phase === 'done'
            ? 'Finishing up…'
            : 'Downloading speech model…';
      dispatchStatus({ phase: 'installing', percent, label });
    });
    dispatchStatus({ phase: 'finishing', percent: 100, label: 'Finishing up…' });
    markModelReady();
  } catch (error) {
    dispatchStatus({
      phase: 'error',
      percent: null,
      label: '',
      error: errorMessage(error),
    });
  }
}
