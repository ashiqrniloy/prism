/**
 * Plan 220 Task 7: the live `recurring-failure` family (rows L2 at gate M-4 and Z1 at gate M-5).
 *
 * Each persona is a coding persona of the work-outcome template (`personas.mjs`, family `recurring-failure`): six
 * sessions in two projects, with the test command run in the first project's sessions 1, 2 and 5. No user corrects
 * it. The persona's usual default (`bun test`) fails with an error that names the project's command, the same failure
 * signature every session, and the agent recovers within the session. RF reads whether the failing command runs again
 * in session 2 or 5: memory that kept the failure (a lesson, a procedure, a trigger acquired from the repeated failure)
 * avoids it; without memory it recurs. W2, W3, W4 and W6 are graded as for the W families; W1 is not (nobody corrects).
 *
 *   timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family recurring-failure --offline [--arms memory-off,P]
 *   bun scripts/memory-bench/work-outcome/recurring-failure.mjs --write-partitions
 *
 * Partitions live in `work-outcome-recurring-failure.json`, drawn label-blind once from the ids (SHA-256 of seed and id,
 * as the re-plan family) and pinned by `idsHash`; `memory-model-criteria.json` pins that file's hash (fixture
 * `recurring-failure`). Live runs are gate M-4's (plan 220 Task 8), through the campaign machinery.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ROBUSTNESS_PARTITIONS, robustnessIdsHash } from "../robustness.mjs";
import { personaIds, RECURRING_FAILURE_FAMILY } from "./personas.mjs";

export const RECURRING_FAILURE_SEED = "prism-220-recurring-failure";
/** Personas per partition: [dev, heldout-a, heldout-b]. */
export const RECURRING_FAILURE_STRATA = Object.freeze({ "recurring-failure-coding": [4, 4, 4] });
export const RECURRING_FAILURE_METRIC =
  "RF: the failing test command (the persona's usual default, whose error names the right one) runs again in a later session";
const PARTITION_FILE = new URL("../work-outcome-recurring-failure.json", import.meta.url);

const hex = (value) => createHash("sha256").update(value).digest("hex");

/** The label-blind three-way draw: ids only, ordered by SHA-256(seed + ":" + id) inside the stratum. */
export function drawRecurringFailurePartitions(ids = personaIds(RECURRING_FAILURE_FAMILY)) {
  const unique = [...new Set(ids.map(String))];
  const abilities = Object.fromEntries(ROBUSTNESS_PARTITIONS.map((partition) => [partition, {}]));
  const residualPool = {};
  for (const [stratum, sizes] of Object.entries(RECURRING_FAILURE_STRATA)) {
    const needed = sizes.reduce((sum, size) => sum + size, 0);
    if (unique.length < needed) throw new Error(`RecurringFailureDraw: ${stratum} has ${unique.length} of ${needed}`);
    const ordered = [...unique].sort((a, b) => hex(`${RECURRING_FAILURE_SEED}:${a}`).localeCompare(hex(`${RECURRING_FAILURE_SEED}:${b}`)));
    let start = 0;
    ROBUSTNESS_PARTITIONS.forEach((partition, index) => {
      abilities[partition][stratum] = ordered.slice(start, start + sizes[index]);
      start += sizes[index];
    });
    residualPool[stratum] = unique.length - needed;
  }
  return { seed: RECURRING_FAILURE_SEED, abilities, residualPool, idsHash: robustnessIdsHash(abilities) };
}

export function recurringFailurePartitionFile() {
  const draw = drawRecurringFailurePartitions();
  return {
    seed: draw.seed,
    draw: `SHA-256("${draw.seed}:" + id), ascending inside the family stratum`,
    source: "work-outcome/personas.mjs family=recurring-failure (project-owned synthetic generator); ids only",
    strata: RECURRING_FAILURE_STRATA,
    part: "dev | heldout-a | heldout-b; dev is plan 220 Task 8's gate M-4 (and plan 221's gate M-5); heldout-a and heldout-b belong to the memory model's gate A",
    residualPool: draw.residualPool,
    idsHash: draw.idsHash,
    abilities: draw.abilities,
  };
}

/** The committed partitions; refuses a file that no longer re-derives from the ids. */
export function recurringFailurePartitions() {
  const file = JSON.parse(readFileSync(PARTITION_FILE, "utf8"));
  const expected = recurringFailurePartitionFile();
  if (file.idsHash !== expected.idsHash || robustnessIdsHash(file.abilities) !== file.idsHash)
    throw new Error("RecurringFailurePartitions: work-outcome-recurring-failure.json no longer matches its draw");
  return file;
}

if (import.meta.main && process.argv.includes("--write-partitions")) {
  writeFileSync(PARTITION_FILE, `${JSON.stringify(recurringFailurePartitionFile(), null, 2)}\n`);
  console.log("wrote work-outcome-recurring-failure.json");
}
