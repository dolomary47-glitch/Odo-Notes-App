
import { useEffect, useRef, useState } from 'react';
import { OdoBootFace } from '@/components/odo-boot-face';
import { cn } from '@/lib/utils';

type BootPhase = 'visible' | 'fading' | 'gone';

const READY_EVENT = 'odo:app-ready';
/** Minimum time the loader stays on screen (avoids a jarring flash). */
const MIN_SHOW_MS = 250;
/** Must match the `duration-[400ms]` transition on the overlay. */
const FADE_MS = 400;
/** Never trap the user behind the loader for more than this. */
const MAX_BOOT_MS = 8000;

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

    if (window.__odoAppReady === true) {
      // Ready fired before this effect ran (child effects run first) — fade now.
      beginFade();
    } else {
      window.addEventListener(READY_EVENT, beginFade, { once: true });
    }
    const safety = setTimeout(beginFade, MAX_BOOT_MS);

    return () => {
      timers.forEach(clearTimeout);
      clearTimeout(safety);
      window.removeEventListener(READY_EVENT, beginFade);
    };
  }, []);

  if (phase === 'gone') return null;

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
    </div>
  );
}
