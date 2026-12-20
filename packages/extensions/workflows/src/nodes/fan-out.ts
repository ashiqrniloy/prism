import type { DriverError } from "@arnilo/prism/driver-kit";
import { siblingFailedError, WorkflowAbortError, WorkflowRuntimeError } from "../errors.js";
import { combineSignals, isAbortError } from "../util.js";

/** First wait of the profile backoff; it doubles up to `maxProfileBackoffMs`. */
export const FIRST_BACKOFF_MS = 100;
export const DEFAULT_MAX_PROFILE_BACKOFF_MS = 2000;

/** True for the driver kit's structured `profile_busy`; only `code` is read, never the message. */
export function isProfileBusy(error: unknown): error is DriverError {
  for (let current: unknown = error, depth = 0; current !== null && typeof current === "object" && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === "profile_busy") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export interface FanOutPoolOptions {
  readonly concurrency: number;
  readonly maxBackoffMs: number;
  readonly signal?: AbortSignal;
  readonly nodeId?: string;
}

/**
 * Runs `run(index, signal)` for each index with at most `concurrency` in flight, results in index order.
 * An item that fails with `profile_busy` is re-queued behind the others, so it holds no slot, process,
 * or session while it waits; it is tried again when a sibling finishes, or after a bounded backoff when the
 * holder is outside this node. Any other failure aborts the pool's sibling items before waiting for in-flight
 * workers to settle, and is rethrown.
 */
export async function runFanOutPool<R>(
  count: number,
  run: (index: number, signal: AbortSignal) => Promise<R>,
  options: FanOutPoolOptions,
): Promise<R[]> {
  const results = new Array<R>(count);
  const queue = Array.from({ length: count }, (_, index) => index);
  const fanOutAbort = new AbortController();
  const itemSignal = combineSignals([options.signal, fanOutAbort.signal])!;
  let failed: unknown;
  const waiters = new Set<() => void>();
  let finishes = 0;
  const finished = (): void => {
    finishes += 1;
    for (const resolve of [...waiters]) resolve();
  };
  /** Resolves on the next sibling completion, after `backoff` ms, or on abort; leaves no timer behind. */
  const wait = (backoff: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (itemSignal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        waiters.delete(done);
        itemSignal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, backoff);
      waiters.add(done);
      itemSignal.addEventListener("abort", done, { once: true });
    });

  const runner = async (): Promise<void> => {
    let streak = 0;
    let backoff = FIRST_BACKOFF_MS;
    while (failed === undefined) {
      if (itemSignal.aborted) {
        const reason = options.signal?.aborted
          ? (options.signal.reason ?? new WorkflowAbortError())
          : (fanOutAbort.signal.reason ?? new WorkflowAbortError());
        if (failed === undefined) failed = reason;
        throw reason;
      }
      const index = queue.shift();
      if (index === undefined) return;
      try {
        results[index] = await run(index, itemSignal);
        streak = 0;
        backoff = FIRST_BACKOFF_MS;
        finished();
      } catch (error) {
        if (isProfileBusy(error) && !isAbortError(error) && !itemSignal.aborted) {
          queue.push(index);
          streak += 1;
          if (streak >= queue.length) {
            const seen = finishes;
            await wait(backoff);
            backoff = Math.min(backoff * 2, options.maxBackoffMs);
            if (finishes !== seen) backoff = FIRST_BACKOFF_MS;
            streak = 0;
          }
          continue;
        }
        if (failed === undefined) {
          failed = error;
          if (!fanOutAbort.signal.aborted) {
            fanOutAbort.abort(siblingFailedError(`${options.nodeId ?? "fan_out"}[${index}]`));
          }
        }
        finished();
        throw error;
      }
    }
  };

  const runners = Array.from({ length: Math.min(Math.max(options.concurrency, 1), count) }, runner);
  try {
    await Promise.all(runners);
  } catch (error) {
    if (!fanOutAbort.signal.aborted) {
      fanOutAbort.abort(error);
    }
    await Promise.allSettled(runners);
    throw failed !== undefined ? failed : error;
  }
  if (queue.length > 0) throw new WorkflowRuntimeError("Fan-out ended with unstarted items", "ERR_PRISM_WORKFLOW_FANOUT");
  return results;
}
