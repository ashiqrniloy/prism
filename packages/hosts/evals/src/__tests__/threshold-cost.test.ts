import { expect, test } from "bun:test";
import type { EvaluationRecord } from "@arnilo/prism";
import type { ComparisonReport, EvaluationThresholds, ExperimentReport } from "../index.js";
import { assertEvaluationThreshold, thresholdResult } from "../threshold.js";

type Cost = NonNullable<ExperimentReport["aggregate"]["cost"]>;

function report(cost?: Partial<Cost>, overrides: Partial<ExperimentReport> = {}): ExperimentReport {
  return {
    experimentId: "exp",
    datasetId: "dataset",
    datasetContentHash: "sha256:a",
    status: "succeeded",
    items: [],
    evaluations: [],
    aggregate: {
      itemCount: 2,
      scoredCount: 2,
      skippedCount: 0,
      failedCount: 0,
      scorers: {},
      ...(cost === undefined ? {} : { cost: { costComplete: true, meanPerItem: {}, ...cost } }),
    },
    ...overrides,
  };
}

const priced = (perItem: number, currency = "USD"): Partial<Cost> => ({
  cost: perItem * 2,
  currency,
  meanPerItem: { cost: perItem, currency },
});
const usd = (amount: number) => ({ amount, currency: "USD" });
const check = (candidate: ExperimentReport, thresholds: EvaluationThresholds) => () => assertEvaluationThreshold(candidate, thresholds);

test("cost_per_item_over_limit_fails", () => {
  expect(check(report(priced(0.03)), { maximumCostPerItem: usd(0.02) })).toThrow("maximumCostPerItem 0.03 USD > 0.02 USD");
  expect(check(report(priced(0.02)), { maximumCostPerItem: usd(0.02) })).not.toThrow();
  expect(check(report(priced(0.03)), { maximumTotalCost: usd(0.05) })).toThrow("maximumTotalCost 0.06 USD > 0.05 USD");
  expect(check(report(priced(0.03)), { maximumTotalCost: usd(0.06) })).not.toThrow();
});

test("incomplete_cost_fails_a_cost_gate", () => {
  const incomplete = report({ costComplete: false, meanPerItem: {} });
  for (const thresholds of [{ maximumCostPerItem: usd(1) }, { maximumTotalCost: usd(1) }]) {
    expect(check(incomplete, thresholds)).toThrow("limit 1 USD: cost is incomplete");
    expect(check(report(), thresholds)).toThrow("limit 1 USD: no cost evidence");
  }
  // An external report can claim completeness without a number.
  expect(check(report({ currency: "USD", meanPerItem: {} }), { maximumTotalCost: usd(1) })).toThrow("no cost evidence");
});

test("currency_mismatch_fails", () => {
  expect(check(report(priced(0.01, "EUR")), { maximumCostPerItem: usd(1) })).toThrow("maximumCostPerItem limit 1 USD: cost is in EUR");
  const noCurrency = report({ cost: 0, meanPerItem: { cost: 0 } });
  expect(check(noCurrency, { maximumTotalCost: usd(1) })).toThrow("maximumTotalCost limit 1 USD: cost has no currency");
});

test("p95_duration_over_limit_fails", () => {
  const slow = report({ costComplete: false, durationMs: { p50: 10, p95: 31_000 } });
  expect(check(slow, { maximumP95DurationMs: 30_000 })).toThrow("maximumP95DurationMs 31000 > 30000");
  expect(check(slow, { maximumP95DurationMs: 31_000 })).not.toThrow();
  expect(check(report(priced(1)), { maximumP95DurationMs: 30_000 })).toThrow("maximumP95DurationMs limit 30000: no measured trial");
});

test("cost_regression_ratio_against_baseline", () => {
  const baseline = report(priced(0.1));
  const gate = (candidate: ExperimentReport, base = baseline) =>
    check(candidate, { maximumCostRegression: { baseline: base, ratio: 1.5 } });
  expect(gate(report(priced(0.15)))).not.toThrow();
  expect(gate(report(priced(0.2)))).toThrow("maximumCostRegression 0.2 USD > 0.1 USD x 1.5");
  expect(gate(report({ costComplete: false }))).toThrow("maximumCostRegression ratio 1.5: cost is incomplete");
  expect(gate(report(priced(0.1)), report({ costComplete: false }))).toThrow("ratio 1.5: baseline cost is incomplete");
  expect(gate(report(priced(0.1, "EUR")))).toThrow("ratio 1.5: cost is in EUR, baseline in USD");
  for (const hash of ["sha256:b", undefined]) {
    expect(gate(report(priced(0.1)), { ...baseline, datasetContentHash: hash })).toThrow("baseline has another dataset content hash");
  }
  expect(gate(report(priced(0.1), { datasetContentHash: undefined }), { ...baseline, datasetContentHash: undefined })).toThrow(
    "baseline has another dataset content hash",
  );
  expect(gate(report(priced(0.1), { trials: { count: 3, sampleCount: 3 } }))).toThrow("baseline has 1 trials per item, not 3");
  const item = (id: string) => ({ item: { id, input: "q" }, result: {} as never, trials: [], evaluations: [] });
  expect(gate(report(priced(0.1), { items: [item("a")] }), { ...baseline, items: [item("b")] })).toThrow("baseline has other items");
  // A free baseline allows only a free candidate, still in the same currency.
  expect(gate(report(priced(0)), report(priced(0)))).not.toThrow();
  expect(gate(report(priced(0.01)), report(priced(0)))).toThrow("0.01 USD > 0 USD x 1.5");
});

test("cost and latency gates fail closed on a comparison report", () => {
  const comparison = { failures: 0, wins: {}, records: [] } as unknown as ComparisonReport;
  const thresholds: EvaluationThresholds = {
    maximumCostPerItem: usd(1),
    maximumTotalCost: usd(1),
    maximumP95DurationMs: 1,
    maximumCostRegression: { baseline: report(priced(1)), ratio: 1 },
  };
  expect(
    thresholdResult(comparison, thresholds)
      .gates.filter((gate) => !gate.passed)
      .map((gate) => gate.gate),
  ).toEqual(["maximumCostPerItem", "maximumTotalCost", "maximumP95DurationMs", "maximumCostRegression"]);
});

test("invalid cost and latency limits throw instead of passing", () => {
  const candidate = report({ ...priced(1), durationMs: { p50: 1, p95: 1 } });
  const invalid: EvaluationThresholds[] = [
    ...[-1, Number.NaN, Number.POSITIVE_INFINITY].flatMap((value) => [
      { maximumCostPerItem: usd(value) },
      { maximumTotalCost: usd(value) },
      { maximumP95DurationMs: value },
      { maximumCostRegression: { baseline: candidate, ratio: value } },
    ]),
    { maximumCostPerItem: { amount: 1, currency: "" } },
    { maximumCostRegression: { baseline: candidate, ratio: 0 } },
  ];
  for (const thresholds of invalid) {
    expect(() => thresholdResult(candidate, thresholds)).toThrow(expect.objectContaining({ code: "ERR_PRISM_EVAL_THRESHOLD" }));
  }
});

test("threshold_result_lists_the_gates_the_assertion_throws_on", () => {
  const candidate = report(priced(0.03), { status: "failed" });
  const thresholds = { minimumMacroMean: 0.9, maximumCostPerItem: usd(0.02), maximumTotalCost: usd(1) };
  const result = thresholdResult(candidate, thresholds);
  expect(result).toEqual({
    passed: false,
    gates: [
      { gate: "minimumMacroMean", passed: false, message: "macro mean < 0.9" },
      { gate: "maximumFailures", passed: true },
      { gate: "status", passed: false, message: "experiment status failed" },
      { gate: "maximumFailedItems", passed: true },
      { gate: "maximumCostPerItem", passed: false, message: "maximumCostPerItem 0.03 USD > 0.02 USD" },
      { gate: "maximumTotalCost", passed: true },
    ],
  });
  expect(check(candidate, thresholds)).toThrow(
    expect.objectContaining({
      message: "macro mean < 0.9; experiment status failed; maximumCostPerItem 0.03 USD > 0.02 USD",
    }),
  );
  expect(thresholdResult(report(), {}).passed).toBe(true);
});

test("a failed invariant is one gate, with or without requireInvariants", () => {
  const failed = report();
  const candidate = { ...failed, aggregate: { ...failed.aggregate, invariantsPassed: false } };
  expect(check(candidate, { requireInvariants: true })).toThrow(expect.objectContaining({ message: "hard invariant failed" }));
  expect(check(candidate, {})).toThrow(expect.objectContaining({ message: "hard invariant failed" }));
  expect(check(failed, { requireInvariants: true })).toThrow("no invariant scorers evaluated");
});

test("a cost at the limit passes whatever the rounding of its sum", () => {
  const cost = [1, 2, 3, 4, 5, 6].reduce((sum) => sum + 0.01, 0);
  expect(cost).toBeGreaterThan(0.06);
  const candidate = report({ cost, currency: "USD", meanPerItem: { cost, currency: "USD" } });
  const thresholds = { maximumTotalCost: usd(0.06), maximumCostRegression: { baseline: report(priced(0.06)), ratio: 1 } };
  expect(thresholdResult(candidate, thresholds).passed).toBe(true);
  expect(thresholdResult(candidate, { maximumTotalCost: usd(0.0599) }).passed).toBe(false);
});

const scoredItem = (id: string, status: EvaluationRecord["status"]) => ({
  item: { id, input: "q" },
  result: {} as never,
  trials: [],
  evaluations: [{ id, scorerId: "x", status, sampled: true, createdAt: "", ...(status === "scored" ? { score: 1 } : {}) }],
});

test("an unscored item is a failed regression gate beside the others", () => {
  const items = (last: EvaluationRecord["status"]) => [scoredItem("a", "scored"), scoredItem("b", "scored"), scoredItem("c", last)];
  const baseline = report(priced(1), { items: items("scored") });
  const candidate = report(priced(2), { items: items("failed") });
  const thresholds: EvaluationThresholds = { maximumRegression: { baseline }, maximumTotalCost: usd(1) };
  const failed = thresholdResult(candidate, thresholds).gates.filter((gate) => !gate.passed);
  expect(failed.map((gate) => gate.gate)).toEqual(["maximumRegression", "maximumTotalCost"]);
  expect(failed[0]?.message).toBe("maximumRegression: Missing scorer x on paired item c");
  expect(check(candidate, thresholds)).toThrow(expect.objectContaining({ code: "ERR_PRISM_EVAL_THRESHOLD" }));
  // An invalid option is a mistake in the call, not a result.
  expect(() => thresholdResult(baseline, { maximumRegression: { baseline, alpha: 2 } })).toThrow("alpha");
});

test("a calibration that matches no scorer is not listed as a passed gate", () => {
  const calibration = { report: undefined as never, minimumKappa: 0.5 };
  const candidate = report(undefined, { evaluations: scoredItem("a", "scored").evaluations });
  const gate = (calibrations: EvaluationThresholds["calibrations"]) =>
    thresholdResult(candidate, { calibrations }).gates.find(({ gate }) => gate === "calibrations");
  expect(gate({ typo: calibration })).toBeUndefined();
  expect(gate({ typo: calibration, x: calibration })).toMatchObject({ passed: false });
  expect(() => gate({ typo: { ...calibration, minimumKappa: 2 } })).toThrow("invalid calibration");
});
