
import { useEffect, useRef, useState } from 'react';
import { OdoBootFace } from '@/components/odo-boot-face';
import { Progress } from '@/components/animate-ui/progress';
import { Button } from '@/components/ui/button';
import {
  continueWithoutModel,
  MODEL_STATUS_EVENT,
  retryModelInstall,
  type ModelStatusDetail,
} from '@/lib/model-install';
import { cn } from '@/lib/utils';

type BootPhase = 'visible' | 'fading' | 'gone';

const READY_EVENT = 'odo:app-ready';
/** Minimum time the loader stays on screen (avoids a jarring flash). */
const MIN_SHOW_MS = 250;
/** Must match the `duration-[400ms]` transition on the overlay. */
const FADE_MS = 400;
/** Never trap the user behind the loader for more than this. */
const MAX_BOOT_MS = 8000;
/** Model downloads can take minutes — the cap extends while installing. */
const MAX_INSTALL_MS = 15 * 60 * 1000;
/** On error, give the user a moment to retry/continue, then let them in. */
const ERROR_DISMISS_MS = 60 * 1000;

declare global {
  interface Window {
    /** Set by the app root once initial data has loaded and painted. */
    __odoAppReady?: boolean;
  }
}

/**
 * Full-screen boot overlay, server-rendered so the very first paint already
 * shows the branded loader (no blank flash while JS/data load). It fades out
 * when the app root dispatches `odo:app-ready` — or after MAX_BOOT_MS as a
 * safety net — and unmounts once the fade completes.
 */
export function AppBootOverlay() {
  const [phase, setPhase] = useState<BootPhase>('visible');
  const [model, setModel] = useState<ModelStatusDetail | null>(null);
  const phaseRef = useRef<BootPhase>('visible');
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    shownAtRef.current = Date.now();
    const timers: ReturnType<typeof setTimeout>[] = [];

    const beginFade = () => {
      if (phaseRef.current !== 'visible') return;
      phaseRef.current = 'fading';
      // Respect the minimum display time so fast loads don't strobe.
      const elapsed = shownAtRef.current ? Date.now() - shownAtRef.current : MIN_SHOW_MS;
      const wait = Math.max(0, MIN_SHOW_MS - elapsed);
      timers.push(
        setTimeout(() => {
          setPhase('fading');
          timers.push(
            setTimeout(() => {
              phaseRef.current = 'gone';
              setPhase('gone');
            }, FADE_MS)
          );
        }, wait)
      );
    };

    // The safety cap adapts to what the boot gate is doing: a model download
    // gets a long leash, an install error a short one, everything else the
    // usual MAX_BOOT_MS.
    let safety = setTimeout(beginFade, MAX_BOOT_MS);
    const resetSafety = (ms: number) => {
      clearTimeout(safety);
      safety = setTimeout(beginFade, ms);
    };
    const onModelStatus = (event: Event) => {
      const detail = (event as CustomEvent<ModelStatusDetail>).detail;
      if (!detail) return;
      setModel(detail);
      if (detail.phase === 'installing') resetSafety(MAX_INSTALL_MS);
      else if (detail.phase === 'error') resetSafety(ERROR_DISMISS_MS);
      else resetSafety(MAX_BOOT_MS);
    };
    window.addEventListener(MODEL_STATUS_EVENT, onModelStatus);

    if (window.__odoAppReady === true) {
      // Ready fired before this effect ran (child effects run first) — fade now.
      beginFade();
    } else {
      window.addEventListener(READY_EVENT, beginFade, { once: true });
    }

    return () => {
      timers.forEach(clearTimeout);
      clearTimeout(safety);
      window.removeEventListener(READY_EVENT, beginFade);
      window.removeEventListener(MODEL_STATUS_EVENT, onModelStatus);
    };
  }, []);

  if (phase === 'gone') return null;

  const showProgress =
    model !== null &&
    (model.phase === 'checking' ||
      model.phase === 'installing' ||
      model.phase === 'finishing');
  const showError = model?.phase === 'error';

  return (
    <div
      id="odo-boot-overlay"
      aria-hidden={phase !== 'visible'}
      className={cn(
        'fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-7 bg-background',
        'transition-opacity duration-[400ms] ease-out',
        phase === 'fading' && 'pointer-events-none opacity-0'
      )}
    >
      <OdoBootFace className="h-28 w-28" />
      <div className="flex flex-col items-center gap-1.5">
        <span className="text-xl font-bold lowercase tracking-tight text-foreground">odo</span>
        <span className="text-xs text-muted-foreground">
          A quiet space for thoughts to connect.
        </span>
      </div>
      {showProgress && (
        <div className="flex w-72 flex-col items-center gap-2">
          <span className="text-xs text-muted-foreground">{model.label}</span>
          <Progress
            aria-label="Speech model installation"
            value={model.percent ?? undefined}
            className="w-full"
          />
          {model.percent != null && (
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {Math.round(model.percent)}%
            </span>
          )}
        </div>
      )}
      {showError && (
        <div className="flex w-80 flex-col items-center gap-3">
          <span className="text-center text-xs text-muted-foreground">
            {model.error || 'The speech model could not be installed.'}
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={retryModelInstall}>
              Retry
            </Button>
            <Button size="sm" variant="ghost" onClick={continueWithoutModel}>
              Continue without dictation
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
