/** Default experiment worker concurrency. */
export const DEFAULT_EXPERIMENT_CONCURRENCY = 1;

/**
 * Default bound on concurrent scoring work: scorers for one run, calibration judgments, and calibration
 * trace reads. Each judge scorer is a model call, so this multiplies concurrent judge spend.
 */
export const DEFAULT_SCORER_CONCURRENCY = 4;

/** Hard ceiling for experiment concurrency. */

/** Default sample rate (always score). */
export const DEFAULT_SAMPLE_RATE = 1;

/** Default page size for evaluation store queries. */
export const DEFAULT_EVALUATION_PAGE_SIZE = 100;

/** Hard ceiling for evaluation store page size. */

export const DEFAULT_TRACE_PAGE_SIZE = 100;
export const DEFAULT_TRACE_PAGES = 20;
export const DEFAULT_TRACE_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_JUDGE_TIMEOUT_MS = 30_000;
export const DEFAULT_JUDGE_MAX_ATTEMPTS = 1;
export const DEFAULT_RUBRIC_JUDGE_MAX_ATTEMPTS = 2;
export const DEFAULT_JUDGE_MAX_OUTPUT_BYTES = 16 * 1024;
export const DEFAULT_COMPARISON_CANDIDATES = 8;
export const DEFAULT_REPORT_MAX_BYTES = 4 * 1024 * 1024;
/** Frozen ceiling for one curated dataset item (datasetFromRuns); not configurable. */
export const HARD_CURATION_ITEM_MAX_BYTES = 4 * 1024 * 1024;

export const DEFAULT_CANDIDATE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_JUDGE_MAX_INPUT_BYTES = 1024 * 1024;
export const DEFAULT_JUDGE_MAX_RUBRIC_BYTES = 16 * 1024;

export const DEFAULT_MAX_STEP_SCORES = 32;
export const DEFAULT_TRIALS_COUNT = 1;

/** Hard ceiling for bootstrap and Monte Carlo permutation resamples. */
