/**
 * Sleep's `skills` job (plan 221 Task 5, design §5.6.2): mature procedures are proposed as skills through plan 220
 * Task 3's graduation, the same path as `memory:skills:propose`. It makes no model call.
 *
 * - **With a person to ask** (`memory:sleep` run from a session, or a host passing `ui` to `sleep()`), each eligible
 *   procedure of the scope is proposed through that UI: one confirm each, the host's accept handler writes the skill,
 *   and only a written skill graduates the procedure.
 * - **With nobody to ask** (`memory.system.sleep()` or a scheduler without `ui`), nothing is proposed and nothing is
 *   recorded: the eligible procedures are listed in the report, and `memory:status` lists them too, for later.
 * - A procedure a person already turned down (`denied` or `dismissed`) is not asked about again by Sleep;
 *   `memory:skills:propose` still can.
 *
 * A skill always needs a person: Sleep never writes one.
 */
import type { JsonObject } from "@arnilo/prism";
import type { VectorStore } from "@arnilo/prism-memory-system/core";
import type { SkillGraduation } from "../ltm/skills.js";
import { readSleepPosition } from "./cursor.js";
import type { SleepCursorPosition, SleepJob, SleepJobRun, SleepScope } from "./jobs.js";

/** Proposal outcomes a person gave: Sleep does not ask again. */
const TURNED_DOWN: ReadonlySet<string> = new Set(["denied", "dismissed"]);

export interface SkillsDeps {
  readonly store: VectorStore;
  /** Plan 220 Task 3's graduation, bound once the package has built it. Absent: the job does nothing. */
  readonly graduation: () => SkillGraduation | undefined;
  readonly now?: () => number;
}

interface SkillsItem {
  readonly scope: SleepScope;
  readonly ids: readonly string[];
}

export function createSkillsJob(deps: SkillsDeps): SleepJob<SkillsItem> {
  const now = deps.now ?? Date.now;
  return {
    name: "skills",
    usesModel: false,
    async select(cursor, scope, signal) {
      const { changes } = await readSleepPosition(deps.store, scope, signal);
      const position: SleepCursorPosition = { ...(changes === undefined ? {} : { changes }), at: now() };
      const graduation = deps.graduation();
      if (graduation === undefined) return { items: [], position };
      if (cursor?.changes !== undefined && changes !== undefined && cursor.changes === changes) return { items: [], position };
      const ids = (await graduation.eligible(signal))
        .filter((item) => item.scope.memory.scope.resourceId === scope.resourceId && item.scope.memory.scope.tenantId === scope.tenantId)
        .filter((item) => {
          const skill = item.metadata.procedure?.skill;
          return !(skill?.state === "proposed" && TURNED_DOWN.has(skill.reason ?? ""));
        })
        .map((item) => item.id);
      return { items: ids.length === 0 ? [] : [{ scope, ids }], position };
    },
    async run(items, budget) {
      const graduation = deps.graduation();
      const detail = { eligible: 0, graduated: 0, proposed: 0, listed: [] as string[] };
      if (graduation === undefined)
        return { read: 0, written: 0, rejected: 0, calls: 0, complete: true, detail: detail as unknown as JsonObject };
      const ui = budget.ui;
      let complete = true;
      let written = 0;
      let rejected = 0;
      scopes: for (const item of items) {
        for (const id of item.ids) {
          detail.eligible += 1;
          if (ui === undefined) {
            detail.listed.push(id);
            continue;
          }
          if (budget.signal?.aborted || budget.expired()) {
            complete = false;
            break scopes;
          }
          for (const proposal of await graduation.propose({ id, ui, ...(budget.signal === undefined ? {} : { signal: budget.signal }) })) {
            if (proposal.outcome === "graduated") {
              written += 1;
              detail.graduated += 1;
            } else {
              rejected += 1;
              detail.proposed += 1;
            }
          }
        }
      }
      return {
        read: detail.eligible,
        written,
        rejected,
        calls: 0,
        complete,
        detail: detail as unknown as JsonObject,
      } satisfies SleepJobRun;
    },
  };
}
