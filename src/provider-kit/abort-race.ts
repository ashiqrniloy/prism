import { ignore } from "../util/ignore.js";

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
    pending.catch(ignore("already aborted: the losing promise's rejection is unobserved by design"));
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

/** The error a run ends with once `signal` aborted: the reason when it is an `Error`, else a fixed text. */
export function runAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted");
}

/** {@link raceAbort} for an await a run owns: an abort rejects with {@link runAbortError}. */
export async function raceRunAbort<T>(work: T | Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  try {
    return await raceAbort(work, signal);
  } catch (error) {
    throw signal?.aborted ? runAbortError(signal) : error;
  }
}

/**
 * Reads `stream` until it ends or `signal` aborts, with one listener for the whole stream. An abort calls the
 * iterator's `return()` once and does not wait for it: an async generator queues `return()` behind its pending
 * `next()`, so a silent stream would never answer it. A late event or rejection is dropped.
 */
export async function* untilAborted<T>(stream: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T, void, undefined> {
  if (signal.aborted) throw runAbortError(signal);
  const iterator = stream[Symbol.asyncIterator]();
  // One replaceable slot: a `Promise.race` against a long-lived abort promise would keep a reaction per event.
  let lose: ((error: Error) => void) | undefined;
  const onAbort = () => lose?.(runAbortError(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  const raced = <V>(work: V | PromiseLike<V>): Promise<V> =>
    new Promise<V>((resolve, reject) => {
      lose = reject;
      Promise.resolve(work).then(resolve, reject);
      if (signal.aborted) onAbort();
    });
  const close = async () => {
    const closing = (async () => iterator.return?.())();
    if (signal.aborted) closing.catch(ignore("an abandoned stream closes on its own"));
    else
      await raced(closing).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
  };
  let open = true;
  try {
    while (open) {
      if (signal.aborted) throw runAbortError(signal);
      const step = await raced(iterator.next());
      if (step.done) open = false;
      else yield step.value;
    }
  } catch (error) {
    // `next()` itself failed: the stream is over, as in `for await`.
    if (!signal.aborted) open = false;
    throw error;
  } finally {
    try {
      if (open) await close();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}
