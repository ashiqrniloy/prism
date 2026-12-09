/** Plan 220 Task 7: the live recurring-failure family (rows L2, Z1), proved offline. */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { assertMemoryModelFixture, robustnessIdsHash } from "../robustness.mjs";
import { createWorkPersona, familyVocabulary, personaIds, RECURRING_FAILURE_FAMILY, WORK_OUTCOME_FAMILIES } from "./personas.mjs";
import {
  drawRecurringFailurePartitions,
  RECURRING_FAILURE_STRATA,
  recurringFailurePartitionFile,
  recurringFailurePartitions,
} from "./recurring-failure.mjs";
import { runWorkOutcome } from "./run.mjs";

const ids = () => personaIds(RECURRING_FAILURE_FAMILY);

test("recurring_failure_family_partitions_frozen", async () => {
  const committed = JSON.parse(await readFile(new URL("../work-outcome-recurring-failure.json", import.meta.url), "utf8"));
  assert.deepEqual(committed, recurringFailurePartitionFile(), "the committed file is the draw, byte for byte");
  assert.equal(robustnessIdsHash(committed.abilities), committed.idsHash);
  assert.equal(recurringFailurePartitions().idsHash, committed.idsHash);
  // The criteria pin the frozen file (fixture `recurring-failure`, amendment 24), so a redraw is refused before gate M-4.
  assert.match(assertMemoryModelFixture("recurring-failure"), /^[0-9a-f]{64}$/);
  // Label-blind: a pure function of the id list (order and labels never enter).
  assert.deepEqual(drawRecurringFailurePartitions([...ids()].reverse()), drawRecurringFailurePartitions());
  const parts = ["dev", "heldout-a", "heldout-b"].map((partition) => committed.abilities[partition]["recurring-failure-coding"]);
  assert.deepEqual(
    parts.map((part) => part.length),
    RECURRING_FAILURE_STRATA["recurring-failure-coding"],
  );
  assert.equal(new Set(parts.flat()).size, ids().length, "partitions are disjoint and cover every id");
  assert.throws(() => drawRecurringFailurePartitions(ids().slice(0, 5)), /RecurringFailureDraw/);
  // Not a W-criteria family: the frozen work-outcome criteria still pin two.
  assert.deepEqual([...WORK_OUTCOME_FAMILIES], ["coding", "assistant"]);
  const v = familyVocabulary(RECURRING_FAILURE_FAMILY);
  for (const id of ids()) {
    const persona = createWorkPersona(RECURRING_FAILURE_FAMILY, Number(id.slice(2)));
    const actions = persona.schedule.filter((session) => session.action);
    assert.deepEqual(
      actions.map((session) => session.ordinal),
      [1, 2, 5],
    );
    // Nobody corrects the action; the failure names the right command, one text per persona across sessions.
    assert.ok(persona.schedule.every((session) => session.correction === null && session.w1Opportunity === false));
    assert.deepEqual(
      persona.schedule.filter((session) => session.rfOpportunity).map((session) => session.ordinal),
      [2, 5],
    );
    assert.ok(v.action.choices.includes(persona.labels.action.right));
    assert.ok(v.action.failure(persona.labels.action.right).includes(`= \`${persona.labels.action.right}\``));
    // The hidden right command never reaches a prompt.
    for (const session of persona.schedule) assert.ok(!session.opening.includes(persona.labels.action.right), `${session.id}`);
  }
});

test("recurring_failure_offline_computes_rf", async () => {
  const report = await runWorkOutcome({ offline: true, families: [RECURRING_FAILURE_FAMILY], arms: ["memory-off"], personaLimit: 2 });
  const pooled = report.summary["memory-off"].pooled;
  assert.equal(pooled.RF.n, 4, "two RF opportunities per persona");
  assert.equal(pooled.RF.mean, 1, "without memory the failing command recurs");
  const rows = report.rows["memory-off"];
  // The agent recovers within each action session from the error text: the run ends on the right command.
  for (const row of rows.filter((item) => [1, 2, 5].includes(item.ordinal))) assert.equal(row.status, "succeeded", row.id);
  assert.ok(rows.every((row) => row.W1 === null));
  assert.equal(JSON.stringify(report).includes("E_RUNNER_CONFIG"), false, "the report carries no error text");
}, 300_000);
