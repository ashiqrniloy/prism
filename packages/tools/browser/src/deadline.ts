/**
 * The browser package's one deadline (plan 250 Task 7): the action queue, `locator.count()` and
 * `evaluate` race their work against it, so a dialog or a never-settling promise cannot hold a
 * session's queue forever.
 */

import { ignore } from "@arnilo/prism/util";
import { BrowserError } from "./errors.js";

export type DeadlineReason = "timeout" | "abort";

/**
 * Settles with `promise`, or rejects with `onExpire(reason)` when `ms` passes or `signal` aborts,
 * whichever comes first. One timer, cleared on settle. The losing promise is left running; its
 * rejection is swallowed.
 *
 * `ms` may be a function returning the time still left; it is asked again when the timer fires and
 * the deadline re-arms while it returns more than 0 (the queue uses this to leave host approval
 * time out of an action's budget).
 */
export function withDeadline<T>(
  promise: Promise<T>,
  ms: number | (() => number),
  signal: AbortSignal | undefined,
  onExpire: (reason: DeadlineReason) => Error,
): Promise<T> {
  const endsAt = typeof ms === "number" ? Date.now() + ms : 0;
  const remaining = typeof ms === "function" ? ms : () => endsAt - Date.now();
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const expire = (reason: DeadlineReason) => {
      let error: Error;
      try {
        error = onExpire(reason);
      } catch (thrown) {
        error = thrown instanceof Error ? thrown : new Error(String(thrown));
      }
      finish(() => reject(error));
    };
    const onAbort = () => expire("abort");
    const arm = () => {
      const left = remaining();
      if (left <= 0) {
        expire("timeout");
        return;
      }
      timer = setTimeout(arm, left);
    };
    if (signal?.aborted) {
      void promise.catch(ignore("unhandled-rejection guard: the abandoned operation settles after the abort"));
      expire("abort");
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    arm();
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** A caller's `timeoutMs`, or `hard` when unset; outside 1..`hard` is refused, never clamped silently. */
export function clampTimeout(value: number | undefined, hard: number): number {
  if (value === undefined) return hard;
  if (!Number.isSafeInteger(value) || value < 1 || value > hard) {
    throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `timeoutMs must be 1..${hard}`);
  }
  return value;
}
