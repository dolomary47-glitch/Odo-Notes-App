
/**
 * Sonner-compatible toast API backed by the animate-ui / Base UI toast
 * primitive (src/components/ui/toast.tsx).
 *
 * Durations are intentionally generous so messages are actually readable:
 * - success / info / warning: 6s
 * - error: 8s
 * - loading: sticky until replaced or dismissed
 * All toasts pause while hovered and show a progress bar.
 */

import { toast as manager } from '@/components/ui/toast';

export interface ToastOptions {
  /** Replaces an existing toast in place when the same id is used. */
  id?: string;
  description?: string;
  /** Auto-dismiss timeout in ms. `0` keeps the toast until dismissed. */
  duration?: number;
  /** Renders a button inside the toast. */
  action?: { label: React.ReactNode; onClick: () => void };
}

const SUCCESS_TIMEOUT = 6000;
const ERROR_TIMEOUT = 8000;
const LOADING_TIMEOUT = 0; // sticky

function actionProps(options?: ToastOptions) {
  if (!options?.action) return undefined;
  return {
    children: options.action.label,
    onClick: options.action.onClick,
  };
}

function add(
  type: 'success' | 'error' | 'info' | 'warning' | 'loading',
  title: string,
  options?: ToastOptions
): string {
  return manager.add({
    id: options?.id,
    title,
    description: options?.description,
    type,
    timeout: options?.duration ?? (type === 'error' ? ERROR_TIMEOUT : type === 'loading' ? LOADING_TIMEOUT : SUCCESS_TIMEOUT),
    actionProps: actionProps(options),
  });
}

export const toast = Object.assign(
  // Generic call: toast('message') — treated as neutral info
  function toast(title: string, options?: ToastOptions) {
    return add('info', title, options);
  },
  {
    success(title: string, options?: ToastOptions) {
      return add('success', title, options);
    },
    error(title: string, options?: ToastOptions) {
      return add('error', title, options);
    },
    info(title: string, options?: ToastOptions) {
      return add('info', title, options);
    },
    warning(title: string, options?: ToastOptions) {
      return add('warning', title, options);
    },
    loading(title: string, options?: ToastOptions) {
      return add('loading', title, options);
    },
    /** Dismiss a specific toast, or all when omitted. */
    dismiss(id?: string) {
      manager.close(id);
    },
    /** Tracks a promise: loading → success/error, reusing one toast slot. */
    promise<Value>(
      promise: Promise<Value>,
      messages: {
        loading: string;
        success: string | ((result: Value) => string);
        error: string | ((error: unknown) => string);
      }
    ): Promise<Value> {
      return manager.promise(promise, {
        loading: { title: messages.loading, type: 'loading', timeout: LOADING_TIMEOUT },
        success: (result: Value) => ({
          title:
            typeof messages.success === 'function'
              ? messages.success(result)
              : messages.success,
          type: 'success',
          timeout: SUCCESS_TIMEOUT,
        }),
        error: (error: unknown) => ({
          title:
            typeof messages.error === 'function' ? messages.error(error) : messages.error,
          type: 'error',
          timeout: ERROR_TIMEOUT,
        }),
      });
    },
  }
);

export default toast;
