
import { useSyncExternalStore } from 'react';

const emptySubscribe = () => () => {};

/**
 * True once the client has hydrated — false during SSR and the very first
 * client render, flipping to true right after mount. Useful for gating
 * render trees that must match between server and hydration, but may swap
 * to theme/mount-dependent UI afterwards.
 */
export function useIsHydrated(): boolean {
  return useSyncExternalStore(emptySubscribe, () => true, () => false);
}
