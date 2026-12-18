import { useEffect, useState } from 'react';
import { resolveAudioSource } from '@/lib/tauri-api';

export interface AudioSourceState {
  /** URL suitable for `<audio src>`; empty while loading or on failure. */
  src: string;
  loading: boolean;
  error: string | null;
}

interface ResolvedState extends AudioSourceState {
  key: string;
}

/**
 * Resolve a stored media URL into a playable `<audio>` source.
 *
 * Media-library clips are loaded over IPC and exposed as typed `blob:` URLs
 * (WebKitGTK cannot play custom URI schemes directly). Object URLs are
 * revoked when the source changes or the component unmounts.
 */
export function useAudioSource(source: string | null | undefined): AudioSourceState {
  const key = (source ?? '').trim();
  const [state, setState] = useState<ResolvedState>(() => ({
    key,
    src: '',
    loading: key.length > 0,
    error: null,
  }));

  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | null = null;

    if (!key) {
      setState({ key, src: '', loading: false, error: null });
      return;
    }

    setState({ key, src: '', loading: true, error: null });

    resolveAudioSource(key)
      .then((resolved) => {
        if (cancelled) {
          resolved.release();
          return;
        }
        release = resolved.release;
        setState({ key, src: resolved.url, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const raw =
          error instanceof Error ? error.message : String(error ?? '');
        const message = raw.trim() || 'Failed to load audio';
        setState({ key, src: '', loading: false, error: message });
      });

    return () => {
      cancelled = true;
      release?.();
    };
  }, [key]);

  if (state.key !== key) {
    return { src: '', loading: key.length > 0, error: null };
  }
  return { src: state.src, loading: state.loading, error: state.error };
}
