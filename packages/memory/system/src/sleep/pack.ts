/**
 * Sleep's `pack` job (plan 223.1 Task 5): the scope's notes in fewer bytes, with nothing lost. It calls the store's
 * `compact` for the scope, then `reclaimSpace` so the file shrinks too. No model call, and no note's content, status or
 * counters change; the store's change sequence stands still, so no other job reads the scope again for it.
 *
 * It keeps no cursor of its own. The store knows which notes are plain, and a cursor can be wrong about it: a derived
 * index built again from its files holds plain notes under a change sequence that started over. Asking a scope with
 * nothing plain costs one read of its notes' sizes. A stopped run needs no mark either: what it packed stays packed.
 */
import type { JsonObject } from "@arnilo/prism";
import type { VectorStore } from "@arnilo/prism-memory-system/core";
import type { SleepJob, SleepJobRun, SleepScope } from "./jobs.js";

/** The scope mark that keeps what the last pack did, for `memory:status`. */
export const SLEEP_PACK_MARK = "memory.sleep.pack";
/** Why the store refused the write; upkeep then waits for the next sleep instead of failing what this one did. */
const REFUSED: Readonly<Record<string, string>> = { BUSY: "store_busy", LOCKED: "store_busy", FULL: "disk_full" };
/** How often a running pack looks at the clock and the caller's signal. The store yields to it between two batches. */
const STOP_CHECK_MS = 5;

export interface PackDeps {
  readonly store: VectorStore;
  /** Wall clock (ms) for the mark's date; default the system's. */
  readonly now?: () => number;
}

/** What the last sleep that packed anything did, summed over the scopes asked about. */
export interface PackSummary {
  readonly packed: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** When the latest of them ran (ms). */
  readonly at: number;
}

export function createPackJob(deps: PackDeps): SleepJob<SleepScope> {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  return {
    name: "pack",
    usesModel: false,
    select: async (_cursor, scope) => ({ items: [scope], position: {} }),
    async run(_items, budget, scope): Promise<SleepJobRun> {
      const compact = store.compact?.bind(store);
      if (compact === undefined) {
        return { read: 0, written: 0, rejected: 0, calls: 0, complete: true, detail: { skipped: "store_without_compact" } };
      }
      const identity = { tenantId: scope.tenantId, resourceId: scope.resourceId };
      const stopped = () => budget.signal?.aborted === true || budget.expired();
      let result = { packed: 0, bytesBefore: 0, bytesAfter: 0 };
      try {
        if (!stopped()) result = await untilStopped(stopped, (signal) => compact(identity, { signal }));
        // Notes are packed whether or not the run was stopped, so their count is kept either way.
        if (result.packed > 0) {
          const mark: JsonObject = {
            v: 1,
            packed: result.packed,
            bytesBefore: result.bytesBefore,
            bytesAfter: result.bytesAfter,
            at: now(),
          };
          await store.scopeMarks?.set({ ...identity, name: SLEEP_PACK_MARK }, mark);
        }
      } catch (error) {
        const code = String((error as { code?: unknown } | undefined)?.code);
        const skipped = REFUSED[/^SQLITE_([A-Z]+)/.exec(code)?.[1] ?? ""];
        if (skipped === undefined) throw error;
        return { read: result.packed, written: result.packed, rejected: 0, calls: 0, complete: true, detail: { ...result, skipped } };
      }
      const complete = !stopped();
      // Rewriting the file cannot be stopped half way, so it does not start once the time is up; the next sleep does it.
      const freedBytes = complete ? ((await store.reclaimSpace?.())?.freedBytes ?? 0) : 0;
      return {
        read: result.packed,
        written: result.packed,
        rejected: 0,
        calls: 0,
        complete,
        detail: { packed: result.packed, bytesBefore: result.bytesBefore, bytesAfter: result.bytesAfter, freedBytes },
      };
    },
  };
}

/** Runs `work` under a signal that aborts when `stopped` answers true: the run's clock is not a timer's to know. */
async function untilStopped<T>(stopped: () => boolean, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (stopped()) controller.abort();
  }, STOP_CHECK_MS);
  try {
    return await work(controller.signal);
  } finally {
    clearInterval(timer);
  }
}

/** The last pack of each scope, summed; undefined when none of them was ever packed, or the store keeps no marks. */
export async function readPackSummary(
  store: VectorStore,
  scopes: readonly { readonly tenantId: string; readonly resourceId: string }[],
): Promise<PackSummary | undefined> {
  if (store.scopeMarks === undefined) return undefined;
  let total: PackSummary | undefined;
  for (const { tenantId, resourceId } of scopes) {
    const mark = await store.scopeMarks.get({ tenantId, resourceId, name: SLEEP_PACK_MARK });
    if (typeof mark !== "object" || mark === null || Array.isArray(mark)) continue;
    const { v, packed, bytesBefore, bytesAfter, at } = mark as JsonObject;
    if (v !== 1 || ![packed, bytesBefore, bytesAfter, at].every(Number.isSafeInteger)) continue;
    total = {
      packed: (total?.packed ?? 0) + (packed as number),
      bytesBefore: (total?.bytesBefore ?? 0) + (bytesBefore as number),
      bytesAfter: (total?.bytesAfter ?? 0) + (bytesAfter as number),
      at: Math.max(total?.at ?? 0, at as number),
    };
  }
  return total;
}
