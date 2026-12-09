import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  HY4_FLASH_RATES,
  M3_MEASURED_ROWS,
  minDetectableDifference,
  normalQuantile,
  requiredClusterSample,
  requiredPairedSample,
  requiredProportionSample,
  sizeMemoryModelRows,
  sizingMarkdown,
  usageCostUsd,
} from "./power.mjs";

test("power_check_matches_the_closed_form_for_a_known_paired_design", () => {
  // Reference values: z(0.975) = 1.959964, z(0.8) = 0.841621.
  assert.ok(Math.abs(normalQuantile(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(normalQuantile(0.8) - 0.841621) < 1e-5);
  assert.ok(Math.abs(normalQuantile(0.025) + 1.959964) < 1e-5);
  // 60 pairs, 10% of them answered differently: delta = 2.8016 * sqrt(0.1 / (60 + 7.849)) = 0.1076.
  const delta = minDetectableDifference({ n: 60, discordance: 0.1 });
  assert.ok(Math.abs(delta - 0.1076) < 5e-4, `got ${delta}`);
  // More pairs see smaller differences; more discordance hides them.
  assert.ok(minDetectableDifference({ n: 240, discordance: 0.1 }) < delta);
  assert.ok(minDetectableDifference({ n: 60, discordance: 0.3 }) > delta);
});

test("power_check_rejects_impossible_designs", () => {
  assert.throws(() => minDetectableDifference({ n: 1, discordance: 0.1 }), /n must be/);
  assert.throws(() => minDetectableDifference({ n: 60, discordance: 0 }), /discordance/);
  assert.throws(() => minDetectableDifference({ n: 60, discordance: 0.1, alpha: 1 }), /alpha and power/);
  assert.throws(() => requiredPairedSample({ effect: 0, discordance: 0.1 }), /effect/);
  assert.throws(() => requiredPairedSample({ effect: 0.2, discordance: 0.1 }), /discordance/);
  assert.throws(() => requiredPairedSample({ effect: 0.1, discordance: 0.2, icc: 1.2 }), /icc/);
  assert.throws(() => requiredClusterSample({ effect: 0, clusterSd: 0.1 }), /effect/);
  assert.throws(() => requiredClusterSample({ effect: 0.1, clusterSd: 0 }), /clusterSd/);
  assert.throws(() => requiredProportionSample({ nullShare: 0.2, trueShare: 0.2 }), /differ/);
});

test("required_paired_sample_is_the_exact_inverse_of_min_detectable_difference", () => {
  for (const [effect, discordance] of [
    [2 / 12, 2 / 12],
    [1 / 14, 1 / 14],
    [0.1, 0.2],
  ]) {
    const sized = requiredPairedSample({ effect, discordance });
    assert.ok(minDetectableDifference({ n: sized.requiredEffectivePairs, discordance }) <= effect);
    assert.ok(minDetectableDifference({ n: sized.requiredEffectivePairs - 1, discordance }) > effect);
  }
  // Clustering inflates raw pairs by DEFF = 1 + (m - 1) * icc so achieved effective pairs still clear the effect.
  const clustered = requiredPairedSample({ effect: 1 / 14, discordance: 1 / 14, clusterSize: 2, icc: 0.25 });
  assert.equal(clustered.deff, 1.25);
  assert.equal(clustered.requiredEffectivePairs, 103);
  assert.equal(clustered.clusters, 65);
  assert.ok(clustered.achievedEffectivePairs >= clustered.requiredEffectivePairs);
  assert.ok(clustered.minDetectable <= 1 / 14);
});

test("hy4_flash_pricing_matches_gate_m3_wire_logs", () => {
  // Observed opencode-go/hy4-flash wire rows: list_cost = 0.00071587 / 0.00013108, allowance = 60% of list.
  const uncached = usageCostUsd({ inputTokens: 6369, cacheReadTokens: 0, outputTokens: 961 });
  assert.ok(Math.abs(uncached.listUsd - 0.00071587) < 1e-8);
  assert.ok(Math.abs(uncached.allowanceUsd - 0.000429522) < 1e-8);
  const cached = usageCostUsd({ inputTokens: 1537 + 6144, cacheReadTokens: 6144, outputTokens: 18 });
  assert.ok(Math.abs(cached.listUsd - 0.00013108) < 1e-8);
  assert.equal(HY4_FLASH_RATES.model, "opencode-go/hy4-flash");
});

test("row_sizes_meet_power_for_measured_effects", () => {
  const sized = sizeMemoryModelRows();
  assert.equal(sized.status, "proposed-awaiting-owner-approval");
  assert.deepEqual(sized.gates, ["M-T", "M-4", "M-5", "A"]);
  assert.deepEqual(Object.keys(sized.rows).sort(), ["AMA-Bench", "R1", "R6", "W1"]);

  // 1. R6 (LoCoMo temporal): M-3's 12 questions were underpowered; 60 questions meet power even at ICC=0.10.
  const r6 = sized.rows.R6;
  assert.ok(r6.current.mdd > r6.measuredEffect, "M-3 R6 sample was underpowered");
  assert.equal(r6.sized.requiredEffectivePairs, 40);
  assert.equal(r6.sized.questions, 60);
  assert.ok(r6.sized.mddAtIcc0 <= r6.measuredEffect);
  assert.ok(r6.sized.mddAtIcc10 <= r6.measuredEffect);
  assert.ok(
    minDetectableDifference({ n: r6.sized.requiredEffectivePairs - 1, discordance: M3_MEASURED_ROWS.R6.m3.discordance }) >
      M3_MEASURED_ROWS.R6.m3.effect,
  );
  assert.equal(r6.sized.feasibleInPool, true);
  assert.equal(r6.sized.heldoutUntouched, true);
  assert.ok(r6.cost.sharedIngestListUsd > 0 && r6.cost.sharedIngestListUsd < r6.cost.unsharedListUsd);

  // 2. W1 (work-outcome): M-3's 14 rows were underpowered; 70 personas (140 W1 rows) meet power up to ICC=0.25.
  const w1 = sized.rows.W1;
  assert.ok(w1.current.mdd > w1.measuredEffect, "M-3 W1 sample was underpowered");
  assert.equal(w1.sized.personas, 70);
  assert.equal(w1.sized.codingPersonas, 40);
  assert.equal(w1.sized.assistantPersonas, 30);
  assert.equal(w1.sized.w1Rows, 140);
  assert.ok(w1.sized.effectivePairsAtIcc25 >= w1.sized.requiredEffectivePairs);
  assert.ok(w1.sized.mddAtIcc0 <= w1.measuredEffect);
  assert.ok(w1.sized.mddAtIcc25 <= w1.measuredEffect);
  assert.equal(w1.sized.heldoutUntouched, true);
  assert.ok(w1.cost.listUsd > 0 && w1.cost.allowanceUsd < w1.cost.listUsd);

  // 3. R1 (multi-session lifecycle): 7 seeds sat right at the point-estimate floor; 15 seeds clear 0.20 at alpha=0.05.
  const r1 = sized.rows.R1;
  assert.equal(r1.current.seeds, 7);
  assert.equal(r1.sized.seedsPointEstimateClearsThreshold, 7);
  assert.equal(r1.sized.seeds, 15);
  assert.ok(r1.sized.mddClusterTwoSided <= r1.measuredSeedMean - r1.threshold);
  const z = normalQuantile(0.975) + normalQuantile(0.8);
  assert.ok((z * r1.measuredSeedSd) / Math.sqrt(r1.sized.seeds - 1) > r1.measuredSeedMean - r1.threshold);
  assert.ok(r1.cost.listUsd > 0 && r1.cost.allowanceUsd < r1.cost.listUsd);

  // 4. AMA-Bench: M-3's 12 episodes were underpowered for +3.13pp; 102 episodes meet power and fit the dev pool.
  const ama = sized.rows["AMA-Bench"];
  assert.ok(ama.current.mddCluster > ama.measuredEffect, "M-3 AMA sample was underpowered");
  assert.equal(ama.sized.episodes, 102);
  assert.ok(ama.sized.mddCluster <= ama.measuredEffect);
  assert.ok((z * ama.measuredClusterSd) / Math.sqrt(ama.sized.episodes - 1) > ama.measuredEffect);
  assert.equal(ama.sized.feasibleInDevPool, true);
  assert.equal(ama.sized.heldoutUntouched, true);
  assert.ok(ama.cost.listUsd > 0 && ama.cost.allowanceUsd < ama.cost.listUsd);

  // Totals and markdown report carry numbers and USD only.
  assert.ok(sized.totals.listUsd > 0 && sized.totals.allowanceUsd < sized.totals.listUsd);
  const md = sizingMarkdown(sized);
  for (const label of ["R6", "W1", "R1", "AMA-Bench", "hy4-flash"]) assert.ok(md.includes(label), label);
});
