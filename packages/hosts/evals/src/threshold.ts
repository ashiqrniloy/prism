import { resolveRedactor } from "@arnilo/prism";
import { compareExperiments } from "./compare-experiments.js";
import { EvalError } from "./errors.js";
import { DEFAULT_REPORT_MAX_BYTES } from "./limits.js";
import type {
  ComparisonReport,
  EvaluationGateResult,
  EvaluationReportOutputOptions,
  EvaluationThresholdResult,
  EvaluationThresholds,
  ExperimentComparison,
  ExperimentReport,
} from "./types.js";
import { assertFiniteUnitInterval } from "./util.js";

export class EvalThresholdError extends EvalError {
  constructor(message: string) {
    super(message, "ERR_PRISM_EVAL_THRESHOLD");
    this.name = "EvalThresholdError";
  }
}

type AnyReport = ExperimentReport | ComparisonReport;
/** Messages of one gate, empty when it passed; `undefined` when the gate is not requested or does not apply. */
type Gate = (report: AnyReport, thresholds: EvaluationThresholds) => readonly string[] | undefined;

const asExperiment = (report: AnyReport) => ("aggregate" in report ? report : undefined);
const asComparison = (report: AnyReport) => ("wins" in report ? report : undefined);
/** Above `limit` by more than the rounding of a floating-point sum. */
const exceeds = (value: number, limit: number) => value > limit * (1 + 1e-9);
const failIf = (failed: boolean, message: string): readonly string[] => (failed ? [message] : []);

function countLimit(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new EvalThresholdError(`${name} must be an integer >= 0`);
  return value;
}

/** Run a check for every entry of a keyed threshold, in key order. */
function perKey<T>(entries: Readonly<Record<string, T>> | undefined, check: (id: string, value: T) => readonly string[]) {
  return (
    entries &&
    Object.entries(entries)
      .sort()
      .flatMap(([id, value]) => check(id, value))
  );
}

const minimumMacroMean: Gate = (report, thresholds) => {
  if (thresholds.minimumMacroMean === undefined) return undefined;
  const minimum = assertFiniteUnitInterval(thresholds.minimumMacroMean, "minimumMacroMean");
  const mean = asExperiment(report)?.aggregate.macroMean;
  return failIf(mean === undefined || mean < minimum, `macro mean < ${minimum}`);
};

const maximumFailures: Gate = (report, thresholds) => {
  const maximum = countLimit(thresholds.maximumFailures ?? 0, "maximumFailures");
  const failed = asExperiment(report)?.aggregate.failedCount ?? asComparison(report)?.failures ?? 0;
  return failIf(failed > maximum, `failures > ${maximum}`);
};

const experimentStatus: Gate = (report, thresholds) => {
  const experiment = asExperiment(report);
  return (
    experiment && failIf(experiment.status !== "succeeded" && thresholds.allowIncomplete !== true, `experiment status ${experiment.status}`)
  );
};

// Item coverage: an item without a run result (the run threw, or never started) is missing evidence.
const maximumFailedItems: Gate = (report, thresholds) => {
  const maximum = countLimit(thresholds.maximumFailedItems ?? 0, "maximumFailedItems");
  const experiment = asExperiment(report);
  if (!experiment) return undefined;
  const failed = (experiment.items ?? []).filter((item) => item.result === undefined).length;
  return failIf(failed > maximum, `failed items ${failed} > ${maximum}`);
};

const minimumScoredItems: Gate = (report, thresholds) => {
  if (thresholds.minimumScoredItems === undefined) return undefined;
  const minimum = countLimit(thresholds.minimumScoredItems, "minimumScoredItems");
  const experiment = asExperiment(report);
  if (!experiment) return undefined;
  const scored = (experiment.items ?? []).filter((item) => item.evaluations.some((record) => record.status === "scored")).length;
  return failIf(scored < minimum, `scored items ${scored} < ${minimum}`);
};

const minimumByScorer: Gate = (report, thresholds) =>
  perKey(thresholds.minimumByScorer, (scorerId, rawMinimum) => {
    const minimum = assertFiniteUnitInterval(rawMinimum, `minimumByScorer.${scorerId}`);
    const mean = asExperiment(report)?.aggregate.scorers[scorerId]?.mean;
    return failIf(mean === undefined || mean < minimum, `${scorerId} mean < ${minimum}`);
  });

const minimumPassHatK: Gate = (report, thresholds) =>
  perKey(thresholds.minimumPassHatK, (scorerId, { k, minimum: rawMinimum }) => {
    if (!Number.isSafeInteger(k) || k < 1) throw new EvalThresholdError(`minimumPassHatK.${scorerId}.k must be an integer >= 1`);
    const minimum = assertFiniteUnitInterval(rawMinimum, `minimumPassHatK.${scorerId}.minimum`);
    const value = asExperiment(report)?.aggregate.scorers[scorerId]?.passHatK?.[k];
    return failIf(value === undefined || value < minimum, `${scorerId} pass^${k} < ${minimum} or unavailable`);
  });

const minimumLowerBound: Gate = (report, thresholds) =>
  perKey(thresholds.minimumLowerBound, (scorerId, rawMinimum) => {
    const minimum = assertFiniteUnitInterval(rawMinimum, `minimumLowerBound.${scorerId}`);
    const ci = asExperiment(report)?.aggregate.scorers[scorerId]?.ci95;
    if (!ci || !Number.isFinite(ci.low) || !Number.isFinite(ci.high) || ci.low < 0 || ci.high > 1 || ci.low > ci.high) {
      return [`${scorerId} lower bound < ${minimum}: ci95 unavailable or invalid`];
    }
    return failIf(ci.low < minimum, `${scorerId} lower bound < ${minimum}: ci95=[${ci.low}, ${ci.high}]`);
  });

const maximumRegression: Gate = (report, thresholds) => {
  if (!thresholds.maximumRegression) return undefined;
  const { baseline, delta = 0, alpha = 0.05, scorers } = thresholds.maximumRegression;
  assertFiniteUnitInterval(delta, "maximumRegression.delta");
  const experiment = asExperiment(report);
  if (!experiment) throw new EvalThresholdError("maximumRegression requires an experiment report");
  let comparison: ExperimentComparison;
  try {
    comparison = compareExperiments(baseline, experiment, { alpha, scorers });
  } catch (error) {
    // An item one report did not score is missing evidence: a failed gate, so the other gates are still reported.
    if (error instanceof EvalError && error.code === "ERR_PRISM_EVAL_COMPARE_UNPAIRED") return [`maximumRegression: ${error.message}`];
    throw error;
  }
  return Object.entries(comparison.scorers).flatMap(([scorerId, stats]) =>
    failIf(
      stats.difference < -delta && stats.significant,
      `${scorerId} difference ${stats.difference} < -${delta}: ci95=[${stats.ci95.low}, ${stats.ci95.high}], p=${stats.pValue}, q=${stats.qValue} <= alpha=${alpha}`,
    ),
  );
};

const validKappa = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 1;

const calibrations: Gate = (report, thresholds) => {
  const records = asExperiment(report)?.evaluations ?? asComparison(report)?.records ?? [];
  const judged = new Set(records.map((record) => record.scorerId));
  const failures = perKey(thresholds.calibrations, (scorerId, { report: calibration, minimumKappa, minimumN = 30 }) => {
    if (!validKappa(minimumKappa) || !Number.isSafeInteger(minimumN) || minimumN < 1) {
      throw new EvalThresholdError(`invalid calibration threshold for ${scorerId}`);
    }
    if (!judged.has(scorerId)) return [];
    const ci = calibration?.kappaCi95;
    return failIf(
      !calibration ||
        !Number.isSafeInteger(calibration.n) ||
        calibration.n < minimumN ||
        !validKappa(calibration.cohensKappa) ||
        (ci !== undefined && (!ci || !validKappa(ci.low) || !validKappa(ci.high) || ci.low > ci.high)) ||
        (ci?.low ?? calibration.cohensKappa ?? -Infinity) < minimumKappa,
      `${scorerId} calibration requires n >= ${minimumN} and kappa lower bound >= ${minimumKappa}`,
    );
  });
  // Nothing was checked when no listed scorer has a record: leave the gate out instead of reporting a pass.
  return Object.keys(thresholds.calibrations ?? {}).some((scorerId) => judged.has(scorerId)) ? failures : undefined;
};

const minimumCandidateWins: Gate = (report, thresholds) =>
  perKey(thresholds.minimumCandidateWins, (candidate, rawMinimum) => {
    const minimum = countLimit(rawMinimum, `minimumCandidateWins.${candidate}`);
    return failIf((asComparison(report)?.wins[candidate] ?? 0) < minimum, `${candidate} wins < ${minimum}`);
  });

// Requiring invariants means requiring evidence that they ran: an omitted invariant scorer is a gap.
const requireInvariants: Gate = (report, thresholds) => {
  const passed = asExperiment(report)?.aggregate.invariantsPassed;
  if (passed === false) return ["hard invariant failed"];
  if (passed === true) return [];
  return thresholds.requireInvariants === true ? ["no invariant scorers evaluated"] : undefined;
};

type Cost = NonNullable<ExperimentReport["aggregate"]["cost"]>;
interface PricedCost {
  readonly amount: number;
  readonly currency: string | undefined;
}

/** The cost picked from a complete aggregate, or why there is none. Missing evidence is never zero. */
function costEvidence(report: AnyReport, pick: (cost: Cost) => number | undefined): PricedCost | string {
  const cost = asExperiment(report)?.aggregate.cost;
  if (!cost) return "no cost evidence";
  if (cost.costComplete !== true) return "cost is incomplete";
  const amount = pick(cost);
  if (amount === undefined || !Number.isFinite(amount) || amount < 0) return "no cost evidence";
  return { amount, currency: cost.currency };
}

const perItem = (cost: Cost) => cost.meanPerItem?.cost;

function costLimit(name: "maximumCostPerItem" | "maximumTotalCost", pick: (cost: Cost) => number | undefined): Gate {
  return (report, thresholds) => {
    const limit = thresholds[name];
    if (limit === undefined) return undefined;
    const { amount, currency } = limit;
    if (!Number.isFinite(amount) || amount < 0) throw new EvalThresholdError(`${name}.amount must be a finite number >= 0`);
    if (typeof currency !== "string" || !currency) throw new EvalThresholdError(`${name}.currency must be a nonempty string`);
    const unmet = (why: string) => [`${name} limit ${amount} ${currency}: ${why}`];
    const cost = costEvidence(report, pick);
    if (typeof cost === "string") return unmet(cost);
    if (cost.currency !== currency) return unmet(cost.currency === undefined ? "cost has no currency" : `cost is in ${cost.currency}`);
    return failIf(exceeds(cost.amount, amount), `${name} ${cost.amount} ${currency} > ${amount} ${currency}`);
  };
}

const maximumP95DurationMs: Gate = (report, thresholds) => {
  const maximum = thresholds.maximumP95DurationMs;
  if (maximum === undefined) return undefined;
  if (!Number.isFinite(maximum) || maximum < 0) throw new EvalThresholdError("maximumP95DurationMs must be a finite number >= 0");
  const p95 = asExperiment(report)?.aggregate.cost?.durationMs?.p95;
  if (p95 === undefined || !Number.isFinite(p95)) return [`maximumP95DurationMs limit ${maximum}: no measured trial`];
  return failIf(p95 > maximum, `maximumP95DurationMs ${p95} > ${maximum}`);
};

/** Why two reports' costs per item cannot be compared: another dataset, item selection or trial count. */
function costDesignMismatch(baseline: ExperimentReport, candidate: ExperimentReport): string | undefined {
  if (candidate.datasetContentHash === undefined || baseline.datasetContentHash !== candidate.datasetContentHash)
    return "baseline has another dataset content hash";
  const trials = (report: ExperimentReport) => report.trials?.count ?? 1;
  if (trials(baseline) !== trials(candidate)) return `baseline has ${trials(baseline)} trials per item, not ${trials(candidate)}`;
  const ids = (report: ExperimentReport) => new Set((report.items ?? []).map((item) => item.item.id));
  const baselineIds = ids(baseline);
  const candidateIds = ids(candidate);
  if (baselineIds.size !== candidateIds.size || [...candidateIds].some((id) => !baselineIds.has(id))) return "baseline has other items";
  return undefined;
}

const maximumCostRegression: Gate = (report, thresholds) => {
  if (!thresholds.maximumCostRegression) return undefined;
  const { baseline, ratio } = thresholds.maximumCostRegression;
  if (!Number.isFinite(ratio) || ratio <= 0) throw new EvalThresholdError("maximumCostRegression.ratio must be a finite number > 0");
  const unmet = (why: string) => [`maximumCostRegression ratio ${ratio}: ${why}`];
  const cost = costEvidence(report, perItem);
  if (typeof cost === "string") return unmet(cost);
  const before = costEvidence(baseline, perItem);
  if (typeof before === "string") return unmet(`baseline ${before}`);
  const mismatch = costDesignMismatch(baseline, report as ExperimentReport);
  if (mismatch) return unmet(mismatch);
  const unit = cost.currency ?? "no currency";
  if (cost.currency !== before.currency) return unmet(`cost is in ${unit}, baseline in ${before.currency ?? "no currency"}`);
  return failIf(
    exceeds(cost.amount, before.amount * ratio),
    `maximumCostRegression ${cost.amount} ${unit} > ${before.amount} ${unit} x ${ratio}`,
  );
};

/** Every gate in the order its messages are reported. */
const GATES: Readonly<Record<string, Gate>> = {
  minimumMacroMean,
  maximumFailures,
  status: experimentStatus,
  maximumFailedItems,
  minimumScoredItems,
  minimumByScorer,
  minimumPassHatK,
  minimumLowerBound,
  maximumRegression,
  calibrations,
  minimumCandidateWins,
  requireInvariants,
  maximumCostPerItem: costLimit("maximumCostPerItem", perItem),
  maximumTotalCost: costLimit("maximumTotalCost", (cost) => cost.cost),
  maximumP95DurationMs,
  maximumCostRegression,
};

/**
 * Check a report against `thresholds` and return every requested gate, passed or failed, as data. An invalid
 * threshold still throws. `assertEvaluationThreshold` throws on the same results.
 */
export function thresholdResult(report: AnyReport, thresholds: EvaluationThresholds): EvaluationThresholdResult {
  const gates = Object.entries(GATES).flatMap(([gate, check]): EvaluationGateResult[] => {
    const messages = check(report, thresholds);
    if (!messages) return [];
    return [messages.length ? { gate, passed: false, message: messages.join("; ") } : { gate, passed: true }];
  });
  return { passed: gates.every((gate) => gate.passed), gates };
}

/** Fail a CI process through a stable thrown error when report thresholds regress. */
export function assertEvaluationThreshold(report: ExperimentReport | ComparisonReport, thresholds: EvaluationThresholds): void {
  const failures = thresholdResult(report, thresholds).gates.flatMap((gate) => gate.message ?? []);
  if (failures.length) throw new EvalThresholdError(failures.join("; "));
}

/** Redact a value before it is formatted, so that escaping cannot hide a secret from the redactor. */
export function redactReport<T>(value: T, options: EvaluationReportOutputOptions): T {
  const redactor = resolveRedactor(options.redactor, options.secrets);
  return redactor ? redactor.redact(value) : value;
}

/** A report byte bound: the given value or the 4 MiB default. */
export function reportMaxBytes(maxBytes: number = DEFAULT_REPORT_MAX_BYTES): number {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new EvalError("maxBytes must be a positive integer", "ERR_PRISM_EVAL_REPORT_BOUNDS");
  }
  return maxBytes;
}

/** Return `text`, or throw when it is over the byte bound. Nothing is cut. */
export function boundReport(text: string, options: EvaluationReportOutputOptions): string {
  if (Buffer.byteLength(text) > reportMaxBytes(options.maxBytes)) {
    throw new EvalError("evaluation report byte limit exceeded", "ERR_PRISM_EVAL_REPORT_BOUNDS");
  }
  return text;
}

/** Produce deterministic, bounded, optionally redacted JSON suitable for CI artifacts. */
export function serializeEvaluationReport(report: unknown, options: EvaluationReportOutputOptions = {}): string {
  return boundReport(JSON.stringify(redactReport(report, options), null, 2), options);
}
