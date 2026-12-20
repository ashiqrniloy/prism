/**
 * Sleep's `forget` job (plan 221 Task 2): the retired `memory:maintain` pass, unchanged — strength-based archive,
 * capacity eviction and duplicate merge, the episode and exchange tiers, and the raw-exchange archive exemption. It
 * makes no model call. It runs for a scope only when the store's change sequence or the scope clock moved since its
 * cursor, since the forgetting rule ages notes by the scope clock.
 */
import type { JsonObject } from "@arnilo/prism";
import { type MaintenanceDeps, runMaintenance, scopeClock } from "../ltm/lifecycle/maintain.js";
import { readSleepPosition, unchangedSince } from "./cursor.js";
import type { SleepJob, SleepScope } from "./jobs.js";

export function createForgetJob(deps: MaintenanceDeps): SleepJob<SleepScope> {
  return {
    name: "forget",
    usesModel: false,
    async select(cursor, scope, signal) {
      const memory = deps.memories[scope.index];
      const stored = deps.store === undefined ? {} : await readSleepPosition(deps.store, scope, signal);
      // The clock the pass ages by: the store's scope clock, or the process clock when the store keeps none.
      const position = { ...stored, ...(memory === undefined ? {} : { sessions: await scopeClock(deps, memory) }) };
      return { items: unchangedSince(cursor, position) ? [] : [scope], position };
    },
    async run(items, budget) {
      let read = 0;
      let archived = 0;
      let merged = 0;
      let evicted = 0;
      const overBudget: JsonObject[] = [];
      for (const scope of items) {
        const report = await runMaintenance(deps, {
          scope: scope.resourceId,
          ...(budget.signal === undefined ? {} : { signal: budget.signal }),
        });
        read += report.scanned;
        archived += report.archived;
        merged += report.merged;
        evicted += report.evicted;
        overBudget.push(...report.overBudget.map((entry) => ({ ...entry })));
      }
      const written = archived + merged + evicted;
      return {
        read,
        written,
        rejected: 0,
        calls: 0,
        complete: true,
        detail: { archived, merged, evicted, overBudget },
      };
    },
  };
}
