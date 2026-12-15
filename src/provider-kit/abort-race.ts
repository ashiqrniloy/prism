/**
 * Internal (not re-exported from the provider-kit index): races a credential await against the request
 * signal, so a stalled vault or token endpoint cannot hold a turn past `abort()` (plan 257 Task 4).
 */

/**
 * Settles with `promise`, or rejects with `signal.reason` (an `AbortError` when the reason is unset) as soon
 * as `signal` aborts. The underlying work is not cancelled: a shared refresh other turns wait on keeps
 * running. The one listener is removed when `promise` settles.
 */
export function raceAbort<T>(promise: T | Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return Promise.resolve(promise);
  const pending = Promise.resolve(promise);
  if (signal.aborted) {
    pending.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}
