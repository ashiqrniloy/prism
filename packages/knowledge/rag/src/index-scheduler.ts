/**
 * The one scheduler behind every index pass of the RAG package: the first `rag_search` or `context.build` retrieval,
 * `rag:reindex`, and in background mode the start and interval timers. Passes run one at a time. The package owns
 * them: a caller's abort ends only that caller's wait, and disposing the package aborts the running pass.
 */
import type { AgentState } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import type { IndexSourcesResult } from "./index-sources.js";

/**
 * Why a pass runs. `index`: the agent's index is missing or a reindex replaces it, everything is read, and retrieval
 * waits for it. `refresh`: a timed re-run of the items in `due` over a finished index, which retrieval does not wait for.
 */
export type IndexPass = { readonly kind: "index" } | { readonly kind: "refresh"; readonly due: ReadonlySet<string> };

/** When the next timed pass runs, and what it re-reads. */
export interface NextIndexPass {
  readonly delayMs: number;
  readonly due: ReadonlySet<string>;
}

export interface BackgroundIndexOptions {
  /** `false` while other packages are still in setup, so services they provide are not visible yet. */
  readonly isReady: () => boolean;
  /**
   * The item whose timed pass is a full `index` pass while the agent has no index, because the last one failed. Without
   * it among the due items, only those are read, and the index is left to the next retrieval.
   */
  readonly indexItem: string;
  /** Called when any pass ends, with the items it read (`"all"` for an `index` pass). `undefined`: no timed pass is due. */
  readonly next: (ran: ReadonlySet<string> | "all") => NextIndexPass | undefined;
  /** Called with the error when a timed pass fails, once until a timed pass over the same items succeeds. */
  readonly onFailure: (error: unknown) => void;
}

export interface IndexSchedulerOptions {
  /** Holds the agent's index promise; empty until a pass is wanted and after one failed. */
  readonly cached: AgentState<Promise<IndexSourcesResult> | undefined>;
  readonly run: (signal: AbortSignal, pass: IndexPass) => Promise<IndexSourcesResult>;
  /** Unset for lazy indexing: no timer is ever armed. */
  readonly background?: BackgroundIndexOptions;
}

export interface IndexScheduler {
  /** The current index: joins the running or finished pass, or starts one. `signal` ends only this wait. */
  ensure(signal?: AbortSignal): Promise<IndexSourcesResult>;
  /** Queues a pass that becomes the current index; later {@link ensure} calls wait for it. */
  reindex(): Promise<IndexSourcesResult>;
  /** Runs `job`, which reads `items`, between two passes; retrieval does not wait for it. */
  update<T>(items: ReadonlySet<string>, job: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** True while a timed re-run over a finished index, or an update, is queued or running. */
  refreshing(): boolean;
  /** Clears the timers, aborts the running pass, and waits for it to settle, at most {@link DISPOSE_WAIT_MS}. */
  dispose(): Promise<void>;
}

/** How often the start timer checks whether every package finished setup. */
const READY_POLL_MS = 25;
/** An embedder that ignores its abort signal must not hold `agent.dispose()` longer than this. */
const DISPOSE_WAIT_MS = 5_000;

export function createIndexScheduler(options: IndexSchedulerOptions): IndexScheduler {
  const { cached, background } = options;
  const disposal = new AbortController();
  let tail: Promise<unknown> = Promise.resolve();
  let refreshes = 0;
  let timers: Timers | undefined;

  const enqueue = <T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const settled = tail.then(() => {
      disposal.signal.throwIfAborted();
      return job(disposal.signal);
    });
    tail = settled.catch(ignore("whoever asked for the pass sees its error; the queue only needs it settled"));
    return settled;
  };
  const enqueueIndex = (): Promise<IndexSourcesResult> =>
    enqueue((signal) => options.run(signal, { kind: "index" })).finally(() => timers?.ended("all"));
  const refresh = <T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    refreshes += 1;
    return enqueue(job).finally(() => {
      refreshes -= 1;
    });
  };
  /** Makes `pass` the agent's index; a failed pass is dropped so the next retrieval retries. */
  const cache = (pass: Promise<IndexSourcesResult>): Promise<IndexSourcesResult> => {
    const current: Promise<IndexSourcesResult> = pass.catch((error: unknown) => {
      if (cached.get() === current) cached.set(undefined);
      throw error;
    });
    current.catch(ignore("a pass every caller stopped waiting for must not become an unhandled rejection"));
    cached.set(current);
    return current;
  };
  /**
   * A timed pass over `due`: the first one (`due` unset) joins a pass a search already started; a later one leaves the
   * finished index current. `ran` is what the pass reads.
   */
  const pass = (due: ReadonlySet<string> | undefined, indexItem: string): TimedPass => {
    const current = cached.get();
    if (!due) return { ran: "all", settled: current ?? cache(enqueueIndex()) };
    if (!current && due.has(indexItem)) return { ran: "all", settled: cache(enqueueIndex()) };
    return { ran: due, settled: refresh((signal) => options.run(signal, { kind: "refresh", due })) };
  };

  if (background) timers = startTimers(background, disposal.signal, (due) => pass(due, background.indexItem));

  return {
    ensure: (signal) => raceSignal(cached.get() ?? cache(enqueueIndex()), signal),
    reindex: () => cache(enqueueIndex()),
    update: (items, job) => refresh(job).finally(() => timers?.ended(items)),
    refreshing: () => refreshes > 0,
    async dispose() {
      timers?.stop();
      disposal.abort(new DOMException("The RAG package was disposed.", "AbortError"));
      let expire: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<void>((resolve) => {
        expire = setTimeout(resolve, DISPOSE_WAIT_MS);
      });
      await Promise.race([tail, expired]);
      clearTimeout(expire);
    },
  };
}

interface TimedPass {
  readonly ran: ReadonlySet<string> | "all";
  readonly settled: Promise<unknown>;
}

interface Timers {
  /** A pass that no timer started has read `ran`, so the next timed pass may be due at another time. */
  ended(ran: ReadonlySet<string> | "all"): void;
  stop(): void;
}

/** Runs `pass` once every package is set up, then whenever `background.next` says. */
function startTimers(background: BackgroundIndexOptions, signal: AbortSignal, pass: (due?: ReadonlySet<string>) => TimedPass): Timers {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** What the timed pass read whose failure was reported; the report is not repeated until those items succeed. */
  let failed: TimedPass["ran"] | undefined;
  /** The start timer, and then a timed pass until it ended, arm the next timer themselves. */
  let busy = true;
  const arm = (ran: ReadonlySet<string> | "all"): void => {
    if (signal.aborted) return;
    const next = background.next(ran);
    if (busy) return;
    clearTimeout(timer);
    if (!next) return;
    timer = setTimeout(() => void tick(next.due), next.delayMs);
    // An idle process may exit between two passes.
    timer.unref();
  };
  const tick = async (due?: ReadonlySet<string>): Promise<void> => {
    busy = true;
    const { ran, settled } = pass(due);
    try {
      await settled;
      if (failed !== undefined && covers(ran, failed)) failed = undefined;
    } catch (error) {
      if (failed === undefined && !signal.aborted) background.onFailure(error);
      failed ??= ran;
    }
    busy = false;
    arm(ran);
  };
  const start = (): void => {
    if (background.isReady()) void tick();
    else timer = setTimeout(start, READY_POLL_MS);
  };
  timer = setTimeout(start, 0);
  return { ended: arm, stop: () => clearTimeout(timer) };
}

function covers(ran: TimedPass["ran"], items: TimedPass["ran"]): boolean {
  return ran === "all" || (items !== "all" && [...items].every((item) => ran.has(item)));
}

/** `promise`, or a rejection with `signal.reason` as soon as `signal` aborts; the promise itself keeps running. */
function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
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

/**
 * One next-due time per item, so items with different intervals share one timer. An item runs again `interval` after
 * the pass that read it ended; an `unfinished` item runs again after its own delay when that is sooner.
 */
export function createDueTimes(
  intervals: ReadonlyMap<string, number>,
  unfinished: () => Iterable<{ readonly item: string; readonly delayMs: number }>,
): (ran: ReadonlySet<string> | "all") => NextIndexPass | undefined {
  const dueAt = new Map<string, number>();
  return (ran) => {
    const now = Date.now();
    for (const item of ran === "all" ? [...dueAt.keys()] : ran) dueAt.delete(item);
    for (const [item, interval] of intervals) if (!dueAt.has(item)) dueAt.set(item, now + interval);
    for (const { item, delayMs } of unfinished()) dueAt.set(item, Math.min(dueAt.get(item) ?? Number.POSITIVE_INFINITY, now + delayMs));
    if (dueAt.size === 0) return undefined;
    const at = Math.max(now, Math.min(...dueAt.values()));
    const due = new Set([...dueAt].flatMap(([item, time]) => (time <= at ? [item] : [])));
    return { delayMs: at - now, due };
  };
}
