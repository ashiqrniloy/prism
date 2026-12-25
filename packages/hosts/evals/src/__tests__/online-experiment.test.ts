import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { CredentialResolver, EvaluationRecord } from "@arnilo/prism";
import { type AssignArmOptions, analyzeOnlineExperiment, assignArm, EvalError, estimateOnline } from "../index.js";
import { mulberry32 } from "../scenarios.js";
import { scoreRun } from "../score.js";
import { chiSquareSurvival, unpairedPermutationTest } from "../stats.js";

const SALT = "s3cret-salt-value";
const credentials: CredentialResolver = {
  resolve: (ref) => (ref === "env:AB_SALT" ? { type: "api_key", value: SALT } : undefined),
};
const armA = { id: "a", weight: 0.5 };
const armB = { id: "b", weight: 0.5 };
const arms = [armA, armB];
const base: AssignArmOptions = { experimentId: "prompt-v2", unitId: "user-1", arms, salt: "env:AB_SALT", credentials };
const isExperimentError = (error: unknown) => error instanceof EvalError && error.code === "ERR_PRISM_EVAL_ONLINE_EXPERIMENT";
const near = (actual: number, expected: number, tolerance: number) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

let nextId = 0;
function record(arm: string, unit: string, score: number, fields: Partial<EvaluationRecord> = {}): EvaluationRecord {
  return {
    id: `e${nextId++}`,
    scorerId: "helpfulness",
    status: "scored",
    score,
    sampled: true,
    experimentId: "prompt-v2",
    createdAt: "2026-01-01T00:00:00.000Z",
    metadata: { arm, unit },
    ...fields,
  };
}
const options = { experimentId: "prompt-v2", scorerId: "helpfulness", arms, seed: 1, resamples: 500 };

test("assignment_is_deterministic_and_respects_weights", async () => {
  const weighted = [
    { id: "control", weight: 0.7 },
    { id: "b", weight: 0.2 },
    { id: "c", weight: 0.1 },
  ];
  const counts = new Map<string, number>();
  const units = new Set<string>();
  for (let index = 0; index < 100_000; index++) {
    const { arm, unit } = await assignArm({ ...base, unitId: `user-${index}`, arms: weighted });
    counts.set(arm, (counts.get(arm) ?? 0) + 1);
    units.add(unit);
  }
  for (const { id, weight } of weighted) near((counts.get(id) ?? 0) / 100_000, weight, 0.01);
  assert.equal(units.size, 100_000);

  // Recomputed here from the documented scheme, so every process and release agrees on it.
  const mac = (label: string) =>
    createHmac("sha256", SALT)
      .update(JSON.stringify([label, "prompt-v2", "user-1"]))
      .digest();
  const share = mac("arm").readUIntBE(0, 6) / 2 ** 48;
  assert.deepEqual(await assignArm(base), { arm: share < 0.5 ? "a" : "b", unit: mac("unit").toString("hex") });
  // Ids that join to the same text stay different units.
  const left = await assignArm({ ...base, experimentId: "x/y", unitId: "z" });
  const right = await assignArm({ ...base, experimentId: "x", unitId: "y/z" });
  assert.notEqual(left.unit, right.unit);
});

test("assignment_refuses_bad_input_without_echoing_the_salt", async () => {
  for (const salt of [SALT, `${SALT}:x`, "env:", "env:MISSING", "keyring:MISSING"]) {
    await assert.rejects(assignArm({ ...base, salt }), (error) => {
      assert.ok(isExperimentError(error));
      assert.ok(!String((error as Error).message).includes(SALT));
      return true;
    });
  }
  for (const bad of [
    { unitId: "" },
    { experimentId: "" },
    { arms: [] },
    { arms: [armA] },
    { arms: [armA, armA] },
    { arms: [armA, { id: "b", weight: 0.4 }] },
    {
      arms: [
        { id: "a", weight: 1 },
        { id: "b", weight: 0 },
      ],
    },
    { arms: [{ id: "a", weight: Number.NaN }, armB] },
  ]) {
    await assert.rejects(assignArm({ ...base, ...bad }), isExperimentError, JSON.stringify(bad));
  }
  assert.ok(!JSON.stringify(await assignArm(base)).includes("user-1"));
});

test("analysis_detects_a_known_effect", () => {
  const random = mulberry32(11);
  const simulate = (effect: number) =>
    Array.from({ length: 800 }, (_, index) => {
      const arm = index % 2 ? "b" : "a";
      return record(arm, `u${index}`, random() < 0.5 + (arm === "b" ? effect : 0) ? 1 : 0);
    });
  const found = analyzeOnlineExperiment(simulate(0.2), options);
  assert.deepEqual(
    found.arms.map(({ id, units }) => ({ id, units })),
    [
      { id: "a", units: 400 },
      { id: "b", units: 400 },
    ],
  );
  const [comparison] = found.comparisons;
  near(comparison?.difference, 0.2, 0.08);
  near(comparison?.difference, found.arms[1]?.estimate.mean - found.arms[0]?.estimate.mean, 1e-12);
  assert.ok(comparison?.pValue < 0.01);
  assert.equal(comparison?.qValue, comparison?.pValue);
  assert.equal(comparison?.test, "unpaired_permutation");
  assert.ok(found.arms[0]?.estimate.ci95.low < found.arms[0]?.estimate.mean);
  assert.deepEqual(found.warnings, []);
  assert.equal(found.srmPValue, 1);
  assert.ok(analyzeOnlineExperiment(simulate(0), options).comparisons[0]?.pValue > 0.05);
});

test("repeated_records_of_one_unit_are_one_observation", () => {
  const once = [0.2, 0.4, 0.3, 0.6].flatMap((score, index) => [record("a", `a${index}`, score), record("b", `b${index}`, score + 0.1)]);
  const often = once.flatMap((row) => Array.from({ length: 50 }, () => ({ ...row, id: `e${nextId++}` })));
  const [left, right] = [once, often].map((rows) => analyzeOnlineExperiment(rows, options));
  near(right?.comparisons[0]?.pValue, left?.comparisons[0]?.pValue, 1e-12);
  assert.equal(right?.arms[0]?.units, 4);
  assert.equal(right?.arms[0]?.estimate.n, 4);
});

test("sampled_records_keep_their_weights", () => {
  const sampled = (arm: string, unit: string, score: number, stratum: string, probability: number) =>
    record(arm, unit, score, { metadata: { arm, unit, sampling: { stratum, probability } } });
  // Failures are always scored, successes one time in ten: without weights arm a would read 0.5.
  const rows = [
    ...["1", "2", "3"].map((id) => sampled("a", `a${id}`, 0, "failed", 1)),
    ...["4", "5", "6"].map((id) => sampled("a", `a${id}`, 1, "ok", 0.1)),
    ...["1", "2", "3", "4", "5", "6"].map((id) => sampled("b", `b${id}`, 1, "ok", 0.1)),
  ];
  const report = analyzeOnlineExperiment(rows, options);
  near(report.arms[0]?.estimate.mean, 30 / 33, 1e-12);
  near(report.comparisons[0]?.difference, 1 - 30 / 33, 1e-12);
  assert.deepEqual(Object.keys(report.arms[0]?.estimate.byStratum).sort(), ["failed", "ok"]);
  // One unit with both kinds of record: its mean is weighted, and it was certain to be seen.
  const mixed = analyzeOnlineExperiment([...rows, sampled("a", "a7", 0, "failed", 1), sampled("a", "a7", 1, "ok", 0.1)], options);
  assert.equal(mixed.arms[0]?.estimate.byStratum.mixed?.weightSum, 1);
  near(mixed.arms[0]?.estimate.byStratum.mixed?.mean, 10 / 11, 1e-12);
  assert.throws(() => analyzeOnlineExperiment([sampled("a", "x", 1, "ok", 0), record("b", "y", 1)], options), EvalError);
});

test("paired_analysis_uses_shared_units", () => {
  // Units differ a lot, the arm effect is small and constant: only the paired test can see it.
  const shared = Array.from({ length: 40 }, (_, index) => {
    const score = (index % 10) / 11;
    return [record("a", `u${index}`, score), record("b", `u${index}`, score + 0.02 + (index % 3) / 100)];
  }).flat();
  const rows = [...shared, record("a", "only-a", 1)];
  const report = analyzeOnlineExperiment(rows, { ...options, paired: true });
  const [comparison] = report.comparisons;
  assert.equal(comparison?.test, "paired_permutation");
  assert.ok(comparison?.pValue < 0.01);
  near(comparison?.difference, 0.02 + (14 * 0 + 13 * 0.01 + 13 * 0.02) / 40, 1e-9);
  assert.equal(report.arms[0]?.units, 41);

  assert.throws(() => analyzeOnlineExperiment(rows, options), isExperimentError, "a unit in two arms needs paired");
  assert.throws(
    () => analyzeOnlineExperiment([record("a", "x", 1), record("b", "y", 1)], { ...options, paired: true }),
    isExperimentError,
    "no shared unit",
  );
});

test("sample_ratio_mismatch_is_flagged", () => {
  const split = (a: number, b: number) => [
    ...Array.from({ length: a }, (_, index) => record("a", `a${index}`, index % 2)),
    ...Array.from({ length: b }, (_, index) => record("b", `b${index}`, index % 2)),
  ];
  const skewed = analyzeOnlineExperiment(split(600, 400), options);
  assert.deepEqual(skewed.warnings, ["sample_ratio_mismatch"]);
  assert.ok(skewed.srmPValue < 0.001);
  assert.deepEqual(analyzeOnlineExperiment(split(510, 490), options).warnings, []);
  // The check counts units: one chatty unit does not skew it.
  const chatty = [...split(50, 50), ...Array.from({ length: 900 }, () => record("a", "a0", 1))];
  assert.deepEqual(analyzeOnlineExperiment(chatty, options).warnings, []);
});

test("other_records_are_ignored_and_unusable_ones_counted", () => {
  const rows = [
    record("a", "u1", 1),
    record("b", "u2", 0),
    record("a", "u3", 1, { experimentId: "other" }),
    record("a", "u4", 1, { scorerId: "tone" }),
    record("ghost", "u5", 1),
    record("a", "u6", 1, { metadata: { arm: "a" } }),
    record("a", "u7", 0, { status: "failed", score: undefined }),
    record("a", "u8", 0, { metadata: undefined }),
  ];
  const report = analyzeOnlineExperiment(rows, options);
  assert.equal(report.excluded, 4);
  assert.deepEqual(
    report.arms.map((arm) => arm.units),
    [1, 1],
  );
  assert.throws(() => analyzeOnlineExperiment(rows.slice(0, 1), options), isExperimentError, "an arm without a unit");
  assert.throws(() => analyzeOnlineExperiment(rows, { ...options, arms: [armA] }), isExperimentError);
});

test("three_arms_are_compared_with_the_control_and_adjusted", () => {
  const three = ["a", "b", "c"].map((id) => ({ id, weight: 1 / 3 }));
  const rows = Array.from({ length: 30 }, (_, index) =>
    record("abc".charAt(index % 3), `u${index}`, index % 3 === 2 ? 1 : (index % 5) / 5),
  );
  const { comparisons } = analyzeOnlineExperiment(rows, { ...options, arms: three });
  assert.deepEqual(
    comparisons.map(({ arm, control }) => [arm, control]),
    [
      ["b", "a"],
      ["c", "a"],
    ],
  );
  const smallest = Math.min(...comparisons.map((row) => row.pValue));
  near(comparisons.find((row) => row.pValue === smallest)?.qValue ?? Number.NaN, Math.min(1, 2 * smallest), 1e-12);
});

test("one_record_per_unit_matches_estimate_online", () => {
  const rows = [0.1, 0.7, 0.4, 0.9].map((score, index) =>
    record("a", `u${index}`, score, { metadata: { arm: "a", unit: `u${index}`, sampling: { stratum: "s", probability: 0.25 } } }),
  );
  const report = analyzeOnlineExperiment([...rows, record("b", "z", 1)], options);
  assert.deepEqual(report.arms[0]?.estimate, estimateOnline(rows, { seed: 1, resamples: 500 }));
});

test("chi_square_survival_matches_table_values", () => {
  // Upper critical values of the chi-square distribution (NIST/SEMATECH e-Handbook, section 1.3.6.7.4).
  for (const [x, df, p] of [
    [3.841, 1, 0.05],
    [10.828, 1, 0.001],
    [5.991, 2, 0.05],
    [13.816, 2, 0.001],
    [7.815, 3, 0.05],
    [16.266, 3, 0.001],
    [18.307, 10, 0.05],
    [29.588, 10, 0.001],
    [24.996, 15, 0.05],
  ] as const) {
    near(chiSquareSurvival(x, df), p, p * 0.002);
  }
  near(chiSquareSurvival(4, 2), Math.exp(-2), 1e-15);
  assert.equal(chiSquareSurvival(0, 1), 1);
  assert.equal(chiSquareSurvival(1e6, 1), 0);
  assert.throws(() => chiSquareSurvival(-1, 1), EvalError);
  assert.throws(() => chiSquareSurvival(1, 0), EvalError);
});

test("unpaired_permutation_matches_known_values", () => {
  // Complete separation of 3 and 3: only the 2 extreme splits of C(6,3) = 20 reach it.
  assert.equal(unpairedPermutationTest([1, 2, 3], [4, 5, 6], { seed: 0 }), 2 / 20);
  // Means 1.5 and 4 differ by 2.5; of the 10 splits only {1,2} and {4,5} reach that.
  assert.equal(unpairedPermutationTest([1, 2], [3, 4, 5], { seed: 0 }), 2 / 10);
  assert.equal(unpairedPermutationTest([1, 1], [1, 1, 1], { seed: 0 }), 1);
  // Above 16 values it draws: Fisher's exact test for 8 of 10 against 2 of 10 is 0.023014.
  const binary = (ones: number) => Array.from({ length: 10 }, (_, index) => Number(index < ones));
  near(unpairedPermutationTest(binary(8), binary(2), { seed: 3, resamples: 50_000 }), 0.023014, 0.003);
  assert.equal(unpairedPermutationTest(binary(8), binary(3), { seed: 3 }), unpairedPermutationTest(binary(8), binary(3), { seed: 3 }));
  // Equal weights change nothing; unequal ones enter the mean difference.
  const weights = { a: [2, 2, 2], b: [2, 2, 2] };
  assert.equal(unpairedPermutationTest([1, 2, 3], [4, 5, 6], { seed: 0, weights }), 2 / 20);
  assert.equal(unpairedPermutationTest([0, 1], [1, 1], { seed: 0, weights: { a: [1, 9], b: [1, 1] } }), 1);
  assert.throws(() => unpairedPermutationTest([], [1], { seed: 0 }), EvalError);
  assert.throws(() => unpairedPermutationTest([1], [1], { seed: 0, weights: { a: [0], b: [1] } }), EvalError);
  assert.throws(() => unpairedPermutationTest([1], [1], { seed: 0, weights: { a: [1, 1], b: [1] } }), EvalError);
});

/** Records of simulated runs through the real sampler, sampled-out ones included. */
async function simulateRuns(
  units: number,
  runsOf: (random: () => number, arm: string) => readonly { readonly score: number; readonly failed?: boolean }[],
) {
  const random = mulberry32(3);
  const records: EvaluationRecord[] = [];
  for (let index = 0; index < units; index++) {
    const arm = index % 2 ? "b" : "a";
    for (const [run, { score, failed }] of runsOf(random, arm).entries()) {
      records.push(
        ...(await scoreRun({
          result: { sessionId: "s", runId: `r${index}-${run}`, status: failed ? "failed" : "completed" } as never,
          scorers: [{ id: "helpfulness", score: () => ({ score }) }],
          experimentId: "prompt-v2",
          random,
          sampling: { rate: 0.1, always: (result) => result.status === "failed" },
          metadata: { arm, unit: `u${index}` },
        })),
      );
    }
  }
  return records;
}

test("a_units_sampled_out_runs_count_toward_its_weight", async () => {
  // Half the units have ten runs that score 0.9, half have one that scores 0.1: every unit counts once, so 0.5.
  const records = await simulateRuns(4_000, (random) =>
    random() < 0.5 ? Array.from({ length: 10 }, () => ({ score: 0.9 })) : [{ score: 0.1 }],
  );
  const report = analyzeOnlineExperiment(records, options);
  for (const arm of report.arms) near(arm.estimate.mean, 0.5, 0.05);
  assert.deepEqual(report.warnings, []);
  // Several step records of one run are one draw.
  const step = (id: string) =>
    record("a", "steps", 1, { id, runId: "one", metadata: { arm: "a", unit: "steps", sampling: { stratum: "s", probability: 0.25 } } });
  const steps = analyzeOnlineExperiment([step("s1"), step("s2"), record("b", "z", 1)], options);
  assert.equal(steps.arms[0]?.estimate.byStratum.s?.weightSum, 4);
});

test("outcome_dependent_sampling_is_not_a_sample_ratio_mismatch", async () => {
  const records = await simulateRuns(2_000, (random, arm) => {
    const failed = random() < (arm === "a" ? 0.3 : 0.1);
    return [{ score: failed ? 0 : 1, failed }];
  });
  const report = analyzeOnlineExperiment(records, options);
  assert.ok((report.arms[0]?.units ?? 0) > 1.5 * (report.arms[1]?.units ?? 0), "far more units of arm a are scored");
  assert.equal(report.srmPValue, 1);
  assert.deepEqual(report.warnings, []);
  near(report.arms[0]?.estimate.mean ?? 0, 0.7, 0.05);
});

test("paired_analysis_weighs_units_and_skips_the_sample_ratio_check", () => {
  const pair = (unit: string, a: number, b: number, probability: number) =>
    [record("a", unit, a), record("b", unit, b)].map((row) => ({
      ...row,
      metadata: { ...row.metadata, sampling: { stratum: "s", probability } },
    }));
  const rows = [
    ...Array.from({ length: 100 }, (_, index) => pair(`f${index}`, 0.6, 0.4, 1)),
    ...Array.from({ length: 50 }, (_, index) => pair(`o${index}`, 0.4, 0.6, 0.5)),
  ].flat();
  const uneven = [
    { id: "a", weight: 0.9 },
    { id: "b", weight: 0.1 },
  ];
  const report = analyzeOnlineExperiment(rows, { ...options, arms: uneven, paired: true });
  // Each of the 50 pairs stands for 4 units: (50 * 4 * 0.2 - 100 * 0.2) / 300.
  near(report.comparisons[0]?.difference ?? 0, 20 / 300, 1e-12);
  assert.equal(report.srmPValue, 1);
  assert.deepEqual(report.warnings, []);
});
