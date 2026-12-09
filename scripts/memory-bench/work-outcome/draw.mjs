#!/usr/bin/env bun
/**
 * Plan 209 Task 5: the frozen work-outcome partitions, extended on `dev` by plan 219.2 Task 15 (W1 power).
 * Run once and commit the outputs before any measurement:
 *
 *   timeout 60 bun scripts/memory-bench/work-outcome/draw.mjs
 *
 * Label-blind (the `drawHeldoutV3` / plan 202 Task 2 / `m1DevPersonas` pattern): base persona ids (`wc0`-`wc11`,
 * `wa0`-`wa8`) are ordered by `SHA-256(seed + ":" + id)` inside the family stratum and dealt into `dev`, `heldout-a`
 * and `heldout-b`. Extension ids (`wc12`-`wc47`, `wa9`-`wa35`) are ordered by the same hash and join `dev` only, so
 * the original three-way draw (`baseIdsHash`) and both held-out partitions stay untouched.
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { ROBUSTNESS_PARTITIONS, robustnessIdsHash } from "../robustness.mjs";
import {
  basePersonaIds,
  personaId,
  personaIds,
  WORK_OUTCOME_BASE_COUNTS,
  WORK_OUTCOME_DEV_EXTENSION,
  WORK_OUTCOME_FAMILIES,
  WORK_OUTCOME_PERSONA_COUNTS,
} from "./personas.mjs";

/** Base personas per partition: [dev, heldout-a, heldout-b] (plan 209 Task 5). */
export const WORK_OUTCOME_STRATA = Object.freeze({
  coding: Object.freeze({ "coding-work": [4, 4, 4] }),
  assistant: Object.freeze({ "assistant-work": [3, 3, 3] }),
});

export const workOutcomeSeed = (family) => `prism-209-work-outcome-${family}`;

/** Pure draw over ids; throws when either the base or dev-extension stratum is short. */
export function drawWorkOutcomePartitions(family, ids = personaIds(family)) {
  const strata = WORK_OUTCOME_STRATA[family];
  if (!strata) throw new Error(`WorkOutcomeArguments: unknown family ${family}`);
  const seed = workOutcomeSeed(family);
  const hash = (id) => createHash("sha256").update(`${seed}:${id}`).digest("hex");
  const baseSet = new Set(basePersonaIds(family));
  const extensionCount = WORK_OUTCOME_DEV_EXTENSION[family];
  const unique = [...new Set(ids.map(String))];
  const baseIds = unique.filter((id) => baseSet.has(id));
  const extraIds = unique.filter((id) => !baseSet.has(id));
  const baseAbilities = Object.fromEntries(ROBUSTNESS_PARTITIONS.map((partition) => [partition, {}]));
  const abilities = Object.fromEntries(ROBUSTNESS_PARTITIONS.map((partition) => [partition, {}]));
  const residualPool = {};
  let extensionDev = [];
  for (const [stratum, sizes] of Object.entries(strata)) {
    const neededBase = sizes.reduce((sum, size) => sum + size, 0);
    if (baseIds.length < neededBase) throw new Error(`WorkOutcomeDraw: ${family}/${stratum} base has ${baseIds.length} of ${neededBase}`);
    if (extraIds.length < extensionCount)
      throw new Error(`WorkOutcomeDraw: ${family}/${stratum} extension has ${extraIds.length} of ${extensionCount}`);
    const orderedBase = [...baseIds].sort((a, b) => hash(a).localeCompare(hash(b)));
    let start = 0;
    ROBUSTNESS_PARTITIONS.forEach((partition, index) => {
      const slice = orderedBase.slice(start, start + sizes[index]);
      baseAbilities[partition][stratum] = slice;
      abilities[partition][stratum] = [...slice];
      start += sizes[index];
    });
    extensionDev = [...extraIds].sort((a, b) => hash(a).localeCompare(hash(b))).slice(0, extensionCount);
    abilities.dev[stratum] = [...abilities.dev[stratum], ...extensionDev];
    residualPool[stratum] = baseIds.length - neededBase + (extraIds.length - extensionCount);
  }
  return {
    seed,
    abilities,
    baseIdsHash: robustnessIdsHash(baseAbilities),
    extensionDev,
    residualPool,
    idsHash: robustnessIdsHash(abilities),
  };
}

export function partitionFile(family) {
  const draw = drawWorkOutcomePartitions(family);
  const baseCount = WORK_OUTCOME_BASE_COUNTS[family];
  const totalCount = WORK_OUTCOME_PERSONA_COUNTS[family];
  return {
    seed: draw.seed,
    draw: `SHA-256("${draw.seed}:" + id), ascending inside the family stratum`,
    source: `work-outcome/personas.mjs family=${family} (project-owned synthetic generator)`,
    strata: WORK_OUTCOME_STRATA[family],
    part: "dev | heldout-a | heldout-b; dev is plan 209 Task 6's (extended for W1 power by plan 219.2 Task 15); heldout-a and heldout-b are plan 210 Task 9's / gate A's and stay untouched",
    residualPool: draw.residualPool,
    extension: {
      decision: "plan 219.2 Task 15 (T2, W1 power; awaiting owner approval)",
      rule: `${personaId(family, baseCount)}-${personaId(family, totalCount - 1)} all join dev, in the draw's seed order; the three-way draw of the first ${baseCount} and heldout-a/heldout-b are unchanged`,
      dev: draw.extensionDev,
      baseIdsHash: draw.baseIdsHash,
    },
    idsHash: draw.idsHash,
    abilities: draw.abilities,
  };
}

if (import.meta.main) {
  for (const family of WORK_OUTCOME_FAMILIES) {
    const output = partitionFile(family);
    await writeFile(new URL(`../work-outcome-${family}.json`, import.meta.url), `${JSON.stringify(output, null, 2)}\n`);
    console.log(`${family}: ${ROBUSTNESS_PARTITIONS.map((p) => `${p}=${Object.values(output.abilities[p]).flat().length}`).join(" ")}`);
  }
}
