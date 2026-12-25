import type {
  Agent,
  AgentEventRecord,
  CredentialResolver,
  ErrorInfo,
  EvaluationRecord,
  EvaluationStore,
  ExperimentReportStore,
  ModelConfig,
  OwnershipScope,
  PersistencePage,
  Principal,
  RunFeedbackRecord,
  RunFeedbackStore,
  RunRecord,
  RunResult,
  SecretRedactor,
  ToolCallRecord,
  Usage,
  UsageRecord,
} from "@arnilo/prism";
import type { EvaluationTelemetry } from "@arnilo/prism-extensions/observability";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";

/** JSON configuration; bind an agent with createUserSimulator before execution. */
export interface UserSimulatorSpec {
  readonly persona: string;
  readonly goal: string;
  readonly maxTurns?: number;
  readonly stop?: string;
  readonly timeoutMs?: number;
}

export interface UserSimulator extends UserSimulatorSpec {
  readonly simulatorModel: Pick<ModelConfig, "provider" | "model">;
}

export interface UserSimulation {
  readonly turns: readonly { readonly user: string; readonly assistant: string }[];
  readonly stopReason: "goal_reached" | "max_turns" | "agent_stopped";
  readonly simulatorModel: Pick<ModelConfig, "provider" | "model">;
}

export type ScenarioInput = {
  readonly kind: "scenario";
  readonly maxTurns?: number;
  readonly scoreTurns?: "last" | "each";
} & (
  | { readonly turns: readonly (string | import("./scenario-runner.js").ScenarioTurn)[]; readonly user?: never }
  | { readonly user: UserSimulatorSpec; readonly turns?: never }
);

export interface ExecutionStep {
  readonly id: string;
  readonly parentId?: string;
  readonly kind: string;
  readonly name: string;
  readonly order: number;
  readonly status: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly error?: ErrorInfo;
  readonly usage?: Usage;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ExecutionTimeline {
  readonly schemaVersion: 1;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly workflowId?: string;
  readonly workflowRevision?: string;
  readonly traceId?: string;
  readonly status: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly input?: unknown;
  readonly result?: unknown;
  readonly usage?: Usage;
  readonly steps: readonly ExecutionStep[];
  readonly redacted?: boolean;
  readonly content?: string;
}

export interface TimelineFolder {
  push(event: unknown): void;
  snapshot(): ExecutionTimeline;
}

/** Score payload returned by a scorer. `score` must be finite and within `[0, 1]`. */
export interface ScoreResult {
  readonly score: number;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Input a scorer needs. Declared on the scorer, enforced by every entry point before a run. */
export type ScorerRequirement = "timeline" | "trace" | "environment";

/** Input passed to a scorer. Scorers receive results only — no credentials, tools, or workspace. */
export interface ScorerInput<TInput = unknown, TExpected = unknown> {
  readonly result: RunResult;
  readonly item?: DatasetItem<TInput, TExpected>;
  readonly expected?: TExpected;
  readonly signal?: AbortSignal;
  readonly target?: EvaluationTarget;
  readonly timeline?: ExecutionTimeline;
  /** The step under evaluation when `forEach` is set; undefined for a whole-run score. */
  readonly step?: ExecutionStep;
  readonly environment?: unknown;
  /**
   * The entry point's resolved redactor (`redactor` or `secrets`), when the host configured one.
   * Everything else here is raw: a scorer that sends `result`, `item` or `timeline` text out of the
   * process (a judge prompt, a simulator turn) must redact it with this first.
   */
  readonly redactor?: SecretRedactor;
}

/** Deterministic function scorer. */
export interface Scorer<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  /** Known judge identity, used by panels to check model diversity before scoring. */
  readonly judgeModel?: Pick<ModelConfig, "provider" | "model">;
  readonly description?: string;
  /**
   * Inputs this scorer cannot work without. An entry point that cannot supply one throws
   * `EvalError` (`ERR_PRISM_EVAL_{TIMELINE,TRACE,ENVIRONMENT}_REQUIRED`) naming the scorer instead
   * of scoring a missing input as an agent failure.
   */
  readonly requires?: readonly ScorerRequirement[];
  /**
   * A hard invariant: the run is disqualified unless every record scores `1`. `scoreRun` stamps
   * `metadata.invariant` on every record of such a scorer, so a throwing invariant still fails the gate.
   * A `metadata.invariant` returned by `score` is ignored.
   */
  readonly invariant?: boolean;
  /** A scored record passes at or above this value in [0, 1]. Default: 1. */
  readonly passThreshold?: number;
  score(input: ScorerInput<TInput, TExpected>): ScoreResult | Promise<ScoreResult>;
}

export type Split = "dev" | "test" | "heldout";

/** One dataset row. */
export interface DatasetItem<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly input: TInput;
  readonly expected?: TExpected;
  readonly split?: Split;
  readonly tags?: readonly string[];
  readonly label?: {
    readonly source: "human" | "model" | "curated" | "synthetic";
    readonly adjudicated?: boolean;
    readonly by?: string;
  };
  readonly expectedTrajectory?: readonly import("./trajectory.js").ToolCallSpec[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Immutable dataset snapshot. */
export interface Dataset<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly version?: string;
  readonly canary?: string;
  readonly contentHash: string;
  readonly items: readonly DatasetItem<TInput, TExpected>[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DefineScorerInput<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly judgeModel?: Scorer<TInput, TExpected>["judgeModel"];
  readonly description?: string;
  readonly requires?: readonly ScorerRequirement[];
  readonly invariant?: boolean;
  /** A scored record passes at or above this value in [0, 1]. Default: 1. */
  readonly passThreshold?: number;
  readonly score: Scorer<TInput, TExpected>["score"];
}

/** Opt-in dataset leak checks. Exact cross-split duplicates are always refused, with or without this. */
export interface LeakCheckOptions {
  /**
   * Refuse two items in different splits (`dev`, `test`, `heldout`) whose input text is nearly the same.
   * Case, punctuation and whitespace are ignored; math and currency signs count as words. The error carries the two ids and never the text.
   */
  readonly nearDuplicate: {
    /** Jaccard similarity in (0, 1] at or above which a pair is a leak. Default 0.7. */
    readonly threshold?: number;
    /** Words per shingle, an integer >= 1. Default 3. Larger values miss small edits in short texts. */
    readonly shingleSize?: number;
  };
}

export interface DefineDatasetInput<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly version?: string;
  readonly canary?: string;
  readonly items: readonly DatasetItem<TInput, TExpected>[];
  /** Near-duplicate check across splits. Off when absent. A leak throws `ERR_PRISM_EVAL_SPLIT_LEAK`. */
  readonly leakCheck?: LeakCheckOptions;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Optional observer; exceptions never alter evaluation records. */
export interface EvaluationTelemetrySink {
  handleEvaluation(evaluation: EvaluationTelemetry): void;
}

export interface EvaluationSamplingMetadata {
  readonly stratum: string;
  readonly probability: number;
}

export interface EvaluationSampling {
  /** Default per-run inclusion probability in `[0, 1]`. Defaults to `1`. */
  readonly rate?: number;
  /** Optional classifier mapping a run result to its stratum name (called once per run). */
  readonly strata?: (result: RunResult) => string;
  /** Optional per-stratum inclusion probabilities in `[0, 1]`, overriding `rate`. */
  readonly rates?: Readonly<Record<string, number>>;
  /** Optional predicate forcing inclusion with `probability: 1` (e.g. failed or denied runs). */
  readonly always?: (result: RunResult) => boolean;
  /** Optional seed for per-run RNG (`mulberry32(hash32(seed, runId, 0))`). */
  readonly seed?: number;
}

export interface EstimateOnlineOptions {
  /** Scorer id to estimate; optional when all supplied records share one scorerId. */
  readonly scorerId?: string;
  /** Bootstrap seed, default 0. */
  readonly seed?: number;
  /** Bootstrap resamples, default 2,000. */
  readonly resamples?: number;
  /** Interval coverage in (0, 1), default 0.95. */
  readonly confidence?: number;
}

export interface OnlineEstimate {
  readonly scorerId: string;
  readonly n: number;
  readonly effectiveN: number;
  readonly mean: number;
  readonly ci95: { readonly low: number; readonly high: number };
  readonly byStratum: Readonly<
    Record<
      string,
      {
        readonly n: number;
        readonly mean: number;
        readonly weightSum: number;
      }
    >
  >;
}

export interface ScoreRunOptions<TInput = unknown, TExpected = unknown> {
  readonly result: RunResult;
  readonly scorers: readonly Scorer<TInput, TExpected>[];
  /** Stratified, weighted sampling configuration. Defaults to `rate: 1` when supplied. */
  readonly sampling?: EvaluationSampling;
  /** Seed for per-run RNG (`mulberry32(hash32(seed, runId, 0))`) when `random` is omitted. */
  readonly seed?: number;
  readonly store?: EvaluationStore;
  readonly telemetry?: EvaluationTelemetrySink;
  readonly ownership?: OwnershipScope;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
  readonly datasetId?: string;
  readonly itemId?: string;
  readonly item?: DatasetItem<TInput, TExpected>;
  readonly experimentId?: string;
  readonly traceId?: string;
  /** Optional explicit resolver; requires ownership, sessionId, and runId. */
  readonly traceResolver?: TraceResolver;
  readonly traceLimits?: TraceLimits;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Injectable RNG for deterministic sampling tests. Returns `[0, 1)`. */
  /** Explicit RNG overrides `seed`. One shared stream, so decisions depend on completion order. */
  readonly random?: () => number;
  /** Hooks for the agent factory. With an `Agent` instance they throw: it cannot be reconfigured. */
  readonly hooks?: import("@arnilo/prism").AgentConfig["hooks"];
  /** Slots for the agent factory. With an `Agent` instance they throw: it cannot be reconfigured. */
  readonly slots?: import("@arnilo/prism").AgentConfig["slots"];
  /** Timeline projection mode. Defaults to "off". */
  readonly timeline?: "off" | "metadata" | "redacted_io";
  /** Injected timeline instance (bypasses trace projection when supplied). */
  readonly injectedTimeline?: ExecutionTimeline;
  /** Optional host-supplied environment state snapshot. */
  readonly environment?: unknown;
  /** Evaluate scorers per step matching kind rather than once per run. */
  readonly forEach?: "tool" | "workflow_node";
  /** Maximum step evaluations per run under forEach. Default 32, hard 128. */
  readonly maxStepScores?: number;
  /**
   * Scorers (and, under `forEach`, step × scorer pairs) scored at once. Default 4. Records keep scorer
   * order. Each judge scorer is a model call: raising this multiplies concurrent judge spend.
   */
  readonly scorerConcurrency?: number;
}

export interface LiveScoreOptions<TInput = unknown, TExpected = unknown> extends Omit<ScoreRunOptions<TInput, TExpected>, "result"> {
  readonly onError?: (error: unknown) => void;
}

export interface ExperimentItemResult<TInput = unknown, TExpected = unknown> {
  readonly item: DatasetItem<TInput, TExpected>;
  readonly result?: RunResult;
  readonly trials: readonly {
    readonly usage?: Usage;
    readonly durationMs?: number;
    readonly status: RunResult["status"];
    /** `item_timeout`: the item passed `itemTimeoutMs`; the trial is `failed` and its scorers are skipped. */
    readonly reason?: "item_timeout";
    /** Every observed provider attempt was priced in the same currency. */
    readonly costComplete: boolean;
    readonly simulation?: UserSimulation;
  }[];
  readonly evaluations: readonly EvaluationRecord[];
  readonly error?: ErrorInfo;
}

export interface ScorerStats {
  readonly items: number;
  readonly records: number;
  readonly mean: number;
  readonly passRate: number;
  /** The scorer's pass threshold in [0, 1] that `passRate` was counted with. Absent on external or older reports. */
  readonly passThreshold?: number;
  /** Item-averaged reliability estimates; present only with multiple configured trials. */
  readonly passAtK?: Readonly<Record<number, number>>;
  readonly passHatK?: Readonly<Record<number, number>>;
  /** Counts include dataset items with no scored trials; estimates omit k with zero eligible items. */
  readonly passKCounts?: Readonly<Record<number, { readonly items: number; readonly excludedItems: number }>>;
  readonly se?: number;
  readonly ci95?: { readonly low: number; readonly high: number };
  /** Fleiss’ κ over complete panel label rows; absent when undefined or unavailable. */
  readonly judgeAgreement?: number;
  readonly method: "single_item" | "wilson" | "cluster_bootstrap";
}

export interface ExperimentAggregate {
  readonly itemCount: number;
  readonly scoredCount: number;
  readonly skippedCount: number;
  /** Failed scorer records. */
  readonly failedCount: number;
  /** Items with no run result (the run threw first, or never started). Optional for external score-only reports. */
  readonly failedItemCount?: number;
  readonly macroMean?: number;
  /** Always produced by runExperiment; optional for externally constructed score-only reports. */
  readonly cost?: Usage & {
    readonly costComplete: boolean;
    readonly meanPerItem: Usage & { readonly durationMs?: number };
    /** Nearest-rank percentiles of measured trial run times, excluding scoring. */
    readonly durationMs?: { readonly p50: number; readonly p95: number };
  };
  readonly scorers: Readonly<Record<string, ScorerStats>>;
  readonly byTag?: Readonly<Record<string, { readonly scorers: Readonly<Record<string, ScorerStats>> }>>;
  /** True when all hard invariant scorers passed with score 1.0. */
  readonly invariantsPassed?: boolean;
}

export interface ExperimentTrials {
  readonly count: number;
  readonly seed?: number;
  readonly sampleCount: number;
}

export interface ExperimentReport<TInput = unknown, TExpected = unknown> {
  readonly experimentId: string;
  readonly datasetId: string;
  readonly datasetVersion?: string;
  /** Present on reports produced by runExperiment; optional for external score-only reports. */
  readonly datasetContentHash?: string;
  readonly split?: Split | readonly Split[];
  readonly canary?: string;
  readonly status: "succeeded" | "failed" | "aborted";
  readonly items: readonly ExperimentItemResult<TInput, TExpected>[];
  readonly evaluations: readonly EvaluationRecord[];
  readonly aggregate: ExperimentAggregate;
  readonly manifest?: EvalManifest;
  readonly trials?: ExperimentTrials;
  readonly error?: ErrorInfo;
}

/** Options for paired baseline-versus-candidate inference. */
export interface CompareExperimentsOptions {
  /** Defaults to the union of observed scorer ids; each must score every paired item. */
  readonly scorers?: readonly string[];
  readonly byTag?: boolean;
  readonly seed?: number;
  /** Bootstrap default 2,000; permutation default 10,000. */
  readonly resamples?: number;
  /** BH-adjusted significance level, default 0.05. Does not change ci95 coverage. */
  readonly alpha?: number;
}

export interface ExperimentComparison {
  /** BH correction across all tag/scorer pairs; tags with fewer than two paired items are omitted. */
  readonly byTag?: Readonly<Record<string, ExperimentComparison>>;
  readonly pairedItems: number;
  readonly scorers: Readonly<
    Record<
      string,
      {
        readonly baselineMean: number;
        readonly candidateMean: number;
        /** Candidate minus baseline. */
        readonly difference: number;
        readonly ci95: { readonly low: number; readonly high: number };
        readonly pValue: number;
        readonly qValue: number;
        readonly test: "mcnemar" | "paired_permutation";
        readonly significant: boolean;
      }
    >
  >;
}

export interface TraceLimits {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxBytes?: number;
}

export interface EvaluationTrace {
  readonly run: RunRecord;
  readonly events: readonly AgentEventRecord[];
  readonly toolCalls: readonly ToolCallRecord[];
  readonly usage: readonly UsageRecord[];
}

export interface EvaluationTarget {
  readonly result: RunResult;
  readonly trace?: EvaluationTrace;
  readonly timeline?: ExecutionTimeline;
}

export interface TraceResolverInput extends OwnershipScope {
  readonly sessionId: string;
  readonly runId: string;
  readonly limits?: TraceLimits;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
}

export type TraceResolver = (input: TraceResolverInput) => Promise<EvaluationTrace>;

export interface ModelJudgeRequest<TInput = unknown, TExpected = unknown> {
  readonly rubric: string;
  readonly rubricVersion: string;
  readonly target: EvaluationTarget;
  readonly item?: DatasetItem<TInput, TExpected>;
  readonly signal: AbortSignal;
}

export interface ModelJudgeOptions<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly rubric: string;
  readonly rubricVersion: string;
  readonly judge: (request: ModelJudgeRequest<TInput, TExpected>) => Promise<ScoreResult>;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly maxOutputBytes?: number;
  readonly maxInputBytes?: number;
  readonly maxRubricBytes?: number;
}

export interface JudgeRubric {
  readonly id: string;
  readonly version: string;
  readonly criteria: string;
  readonly scale: readonly { readonly label: string; readonly score: number; readonly description: string }[];
}

export interface RubricJudgeOptions<TInput = unknown, TExpected = unknown> {
  /** Defaults to the rubric id. */
  readonly id?: string;
  /** Host-owned; the scorer closes each session, but never disposes the agent. */
  readonly agent: Agent | (() => Agent | Promise<Agent>);
  readonly rubric: JudgeRubric;
  readonly reference?: (item: DatasetItem<TInput, TExpected>) => string | undefined;
  readonly include?: "answer" | "answer+timeline";
  /** Actual candidate model, including any run override. Missing identity fails closed unless allowed. */
  readonly judgedModel?:
    | Pick<ModelConfig, "provider" | "model">
    | ((input: ScorerInput<TInput, TExpected>) => Pick<ModelConfig, "provider" | "model"> | undefined);
  readonly allowSelfJudging?: boolean;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxRubricBytes?: number;
}

export interface JudgePanelOptions<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  readonly judges: readonly Scorer<TInput, TExpected>[];
  readonly combine: "majority" | "mean" | "median";
  /** Default true: every judge must declare a known, distinct judgeModel at construction. */
  readonly requireDistinctModels?: boolean;
}

export interface PairwiseJudgeOptions<TInput = unknown, TExpected = unknown>
  extends Omit<RubricJudgeOptions<TInput, TExpected>, "rubric" | "reference" | "include" | "judgedModel"> {
  readonly rubric: Pick<JudgeRubric, "id" | "version" | "criteria">;
  readonly allowTie?: boolean;
  /** Actual models for both candidates, including run overrides. Missing identities fail closed unless allowed. */
  readonly judgedModels?:
    | { readonly left: Pick<ModelConfig, "provider" | "model">; readonly right: Pick<ModelConfig, "provider" | "model"> }
    | ((
        input: PairwiseScorerInput<TInput, TExpected>,
      ) => { readonly left: Pick<ModelConfig, "provider" | "model">; readonly right: Pick<ModelConfig, "provider" | "model"> } | undefined);
}

export type PairwisePreference = "left" | "right" | "tie";
export interface PairwiseScoreResult {
  readonly preference: PairwisePreference;
  readonly reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface PairwiseScorerInput<TInput = unknown, TExpected = unknown> {
  readonly left: { readonly name: string; readonly result: RunResult };
  readonly right: { readonly name: string; readonly result: RunResult };
  readonly item: DatasetItem<TInput, TExpected>;
  /** Redact before sending candidate or item content to a judge. */
  readonly redactor?: SecretRedactor;
  readonly signal?: AbortSignal;
}
export interface PairwiseScorer<TInput = unknown, TExpected = unknown> {
  readonly id: string;
  score(input: PairwiseScorerInput<TInput, TExpected>): PairwiseScoreResult | Promise<PairwiseScoreResult>;
}
export type ComparisonCandidate<TInput = unknown, TExpected = unknown> = (
  item: DatasetItem<TInput, TExpected>,
  signal?: AbortSignal,
) => Promise<RunResult>;
export interface ComparisonRecord {
  readonly trialIndex: number;
  readonly itemId: string;
  readonly scorerId: string;
  readonly left: string;
  readonly right: string;
  readonly preference?: PairwisePreference;
  /**
   * `forfeit`: one candidate's run threw or ended `failed`/`aborted`, so the judge was skipped.
   * A forfeit is an infrastructure failure, not a quality judgment: it has no `preference`,
   * `forfeitedBy` names the candidate, and `error` is its error. Both candidates failing is `failed`.
   */
  readonly status: "scored" | "failed" | "forfeit";
  readonly forfeitedBy?: string;
  readonly reason?: string;
  readonly error?: ErrorInfo;
  readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface ComparisonReport {
  /** Separate fit per scorer; null means unavailable evidence, never a confident rank. */
  readonly ranking: readonly {
    readonly scorerId: string;
    readonly candidate: string;
    readonly strength: number | null;
    readonly ci95: readonly [number, number] | null;
    readonly rank: number | null;
  }[];
  /** Consistent / successful swapped judgments; scorers without swap evidence are omitted. */
  readonly positionConsistency: Readonly<Record<string, number>>;
  readonly datasetId: string;
  readonly datasetVersion?: string;
  readonly candidates: readonly string[];
  readonly records: readonly ComparisonRecord[];
  /** Scored wins per candidate. Forfeits count only with `countForfeitsAsLosses`. */
  readonly wins: Readonly<Record<string, number>>;
  /** Forfeit records per candidate that forfeited (one per opponent, scorer and trial). */
  readonly forfeits: Readonly<Record<string, number>>;
  readonly ties: number;
  readonly failures: number;
}
export interface RunComparisonOptions<TInput = unknown, TExpected = unknown> {
  readonly trials?: number;
  /** Seed for item-bootstrap intervals; does not seed host candidate or scorer calls. */
  readonly seed?: number;
  readonly dataset: Dataset<TInput, TExpected>;
  readonly candidates: Readonly<Record<string, ComparisonCandidate<TInput, TExpected>>>;
  readonly scorers: readonly PairwiseScorer<TInput, TExpected>[];
  readonly concurrency?: number;
  readonly maxCandidates?: number;
  readonly maxCandidateBytes?: number;
  readonly maxScorerOutputBytes?: number;
  /**
   * Count a forfeit as a loss for the candidate that forfeited, in `wins`, `ties` and the
   * Bradley–Terry ranking (the ranking before 0.16). Default `false`: forfeits stay out of both.
   */
  readonly countForfeitsAsLosses?: boolean;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
}

/** A cost limit. The report's currency must be exactly `currency`; there is no conversion. */
export interface EvaluationCostLimit {
  /** Finite and >= 0. */
  readonly amount: number;
  readonly currency: string;
}

/**
 * Release gates. A gate without the evidence it needs fails, except that `minimumScoredItems` does not apply to a
 * comparison report and a `calibrations` entry applies only to a scorer with records. The cost and latency gates read
 * `aggregate.cost`, so they also fail on a comparison report.
 */
export interface EvaluationThresholds {
  readonly calibrations?: Readonly<
    Record<
      string,
      {
        readonly report: CalibrationReport;
        readonly minimumKappa: number;
        readonly minimumN?: number;
      }
    >
  >;
  readonly minimumMacroMean?: number;
  /** Failed scorer records allowed. Default `0`. */
  readonly maximumFailures?: number;
  /**
   * Accept an experiment whose `status` is not `succeeded` (`failed` or `aborted`). Default `false`:
   * an incomplete experiment fails the gate. Item bounds below still apply.
   */
  readonly allowIncomplete?: boolean;
  /** Items in `report.items` with no run result (the run threw, or never started) allowed. Default `0`. */
  readonly maximumFailedItems?: number;
  /** Require at least this many items with one or more `scored` evaluation records. Opt-in. */
  readonly minimumScoredItems?: number;
  readonly minimumByScorer?: Readonly<Record<string, number>>;
  /** Require a valid 95% interval whose lower bound meets the minimum. Missing evidence fails. */
  readonly minimumLowerBound?: Readonly<Record<string, number>>;
  /** Gate candidate-minus-baseline drops using BH-adjusted significance against zero. */
  readonly maximumRegression?: {
    readonly baseline: ExperimentReport;
    readonly delta?: number;
    readonly alpha?: number;
    readonly scorers?: readonly string[];
  };
  /** Most mean cost per item, over all of its trials. Fails when the cost is incomplete or in another currency. */
  readonly maximumCostPerItem?: EvaluationCostLimit;
  /** Most cost of the whole experiment. Fails when the cost is incomplete or in another currency. */
  readonly maximumTotalCost?: EvaluationCostLimit;
  /** Most p95 run time of one trial in ms, scoring excluded. Fails when no trial was measured. */
  readonly maximumP95DurationMs?: number;
  /**
   * Most mean cost per item relative to a baseline: `1.1` allows 10% more. Fails when either cost is
   * incomplete, or when the baseline has another dataset hash, item set, trial count or currency.
   */
  readonly maximumCostRegression?: {
    readonly baseline: ExperimentReport;
    /** Finite and > 0. */
    readonly ratio: number;
  };
  readonly minimumPassHatK?: Readonly<Record<string, { readonly k: number; readonly minimum: number }>>;
  readonly minimumCandidateWins?: Readonly<Record<string, number>>;
  /**
   * If true, the report must contain invariant records and all of them must score `1`. Omitted, a
   * present-but-failing invariant still fails; an absent one only fails when this is set.
   */
  readonly requireInvariants?: boolean;
}

/** One checked gate. */
export interface EvaluationGateResult {
  /** The `EvaluationThresholds` field, or the name of a check that always runs. */
  readonly gate: string;
  readonly passed: boolean;
  /** Why the gate failed: gate, value and limit. Present only on a failed gate. */
  readonly message?: string;
}

/** Gate results as data: the same checks `assertEvaluationThreshold` throws on, in the same order. */
export interface EvaluationThresholdResult {
  readonly passed: boolean;
  readonly gates: readonly EvaluationGateResult[];
}

/** Bounds and redaction for a report that leaves the process. Redaction runs before formatting. */
export interface EvaluationReportOutputOptions {
  /** Default 4 MiB. A larger output throws `ERR_PRISM_EVAL_REPORT_BOUNDS`; nothing is cut. */
  readonly maxBytes?: number;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
}

export type EvaluationReportFormat = "junit" | "markdown" | "csv";

export interface FormatEvaluationReportOptions extends EvaluationReportOutputOptions {
  /** Pass threshold by scorer id, for a report without `ScorerStats.passThreshold`. Default 1. */
  readonly passThresholds?: Readonly<Record<string, number>>;
  /** `thresholdResult(...).gates`. The Markdown report lists the failed ones. */
  readonly gates?: readonly EvaluationGateResult[];
  /** Failed items listed in the Markdown report. Default 50; the rest are counted. */
  readonly maxFailedItems?: number;
}

export interface ReadBaselineOptions {
  /** Hash of the dataset under test. A baseline of another dataset version, or `undefined`, is refused. */
  readonly datasetContentHash: string | undefined;
  /** Largest file read. Default 4 MiB. */
  readonly maxBytes?: number;
}

export interface CreateReviewQueueOptions {
  readonly evaluations: EvaluationStore;
  readonly feedback: RunFeedbackStore;
  /** Keeps the sampled items across processes. Without it the queue lives in memory. */
  readonly checkpoints?: CheckpointStore;
  /** Applied to reasons the queue returns and to reviewer notes before they are stored. */
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
}

/**
 * `low_score`: the lowest scores. `judge_disagreement`: panel records whose judges gave two or more
 * different labels, or different scores when no judge gave a label. `random`: a seeded uniform sample.
 */
export type ReviewStrategy = "low_score" | "judge_disagreement" | "random";

export interface ReviewSampleInput {
  readonly scorerId: string;
  readonly strategy: ReviewStrategy;
  /** Items wanted, a positive integer. There is no other maximum. Fewer come back when fewer match. */
  readonly size: number;
  /** The same seed over the same records picks the same items. */
  readonly seed: number;
  /** Only records of exactly this owner are read. */
  readonly ownership: OwnershipScope;
  /** With `low_score`: skip records that score above this value in [0, 1]. Default: none. */
  readonly maxScore?: number;
  /**
   * Pages of evaluation records to read, and pages of existing review labels, 100 rows each. Default 100.
   * More rows fail the call: a part is never sampled.
   */
  readonly maxPages?: number;
  readonly signal?: AbortSignal;
}

/** One evaluation record waiting for a human label. */
export interface ReviewItem {
  readonly reviewId: string;
  readonly evaluationId: string;
  readonly runId: string;
  readonly itemId?: string;
  readonly score: number;
  /** The scorer's reason, redacted. Never written to the queue state. */
  readonly reason?: string;
}

export interface ReviewLabelInput {
  readonly reviewId: string;
  /** Human rating in [-1, 1]; calibration reads it as `(rating + 1) / 2`. */
  readonly rating: number;
  /** Stored as the feedback comment, redacted and bounded by the feedback store. */
  readonly note?: string;
  /** The person who labels, as the host verified them. The same reviewer cannot label a review twice. */
  readonly reviewer: Principal;
  /** The owner the item was sampled for. */
  readonly ownership: OwnershipScope;
  readonly signal?: AbortSignal;
}

export interface ReviewPendingQuery {
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/** A human review queue over the evaluation and feedback stores. The host draws the UI. */
export interface ReviewQueue {
  /** Pick records that have no review label yet and add them to the queue. */
  sample(input: ReviewSampleInput): Promise<readonly ReviewItem[]>;
  /** Store a label as run feedback tagged `review`, which `labeledItemsFromFeedback` reads. */
  label(input: ReviewLabelInput): Promise<RunFeedbackRecord>;
  /** Sampled items without a label, in pages. */
  pending(ownership: OwnershipScope, query?: ReviewPendingQuery): Promise<PersistencePage<ReviewItem>>;
}

/** One arm of an online experiment. The first arm is the control. */
export interface ExperimentArm {
  readonly id: string;
  /** Share of units, > 0. The weights of all arms sum to 1 within 1e-9. */
  readonly weight: number;
}

export interface AssignArmOptions {
  readonly experimentId: string;
  /** What is assigned, such as a user id. It never leaves this call: records carry its salted hash. */
  readonly unitId: string;
  /** Changing the order, the weights or the set of arms moves units to other arms. */
  readonly arms: readonly ExperimentArm[];
  /** Secret ref such as `env:AB_SALT`. A literal is refused. */
  readonly salt: string;
  /** Resolves `salt`. Default: `env:` refs only. */
  readonly credentials?: CredentialResolver;
  readonly signal?: AbortSignal;
}

/** Spread this into the `metadata` of the unit's evaluation records; `analyzeOnlineExperiment` reads both keys. */
export interface ArmAssignment {
  /** Arm id. */
  readonly arm: string;
  /** Salted hash of the unit id. */
  readonly unit: string;
}

export interface AnalyzeOnlineExperimentOptions {
  /** Only records with this `experimentId` are read. Pass all of them, the `skipped` ones of `sampling` included. */
  readonly experimentId: string;
  readonly scorerId: string;
  /** The arms units were assigned with. The first arm is the control. */
  readonly arms: readonly ExperimentArm[];
  /** Units that have records in every arm are compared with themselves. Without it, a unit in two arms is an error. */
  readonly paired?: boolean;
  readonly seed?: number;
  /** Bootstrap default 2,000; permutation default 10,000. */
  readonly resamples?: number;
}

export interface OnlineArmResult {
  readonly id: string;
  /** Distinct units with a scored record. */
  readonly units: number;
  /** Computed over one value per unit, so many records of one unit do not narrow the interval. */
  readonly estimate: OnlineEstimate;
}

export interface OnlineArmComparison {
  readonly arm: string;
  readonly control: string;
  /** Mean over units, arm minus control; with `paired`, over the units that have records in every arm. */
  readonly difference: number;
  readonly pValue: number;
  /** Benjamini-Hochberg adjusted over all compared arms; equal to `pValue` with two arms. */
  readonly qValue: number;
  readonly test: "unpaired_permutation" | "paired_permutation";
}

export interface OnlineExperimentReport {
  readonly experimentId: string;
  readonly scorerId: string;
  readonly arms: readonly OnlineArmResult[];
  /** Every arm after the first against the first. */
  readonly comparisons: readonly OnlineArmComparison[];
  /**
   * Records of this experiment and scorer that enter no mean: no known arm, no unit, or not scored. Sampled-out
   * records still count toward the unit's sampling probability and, like failed ones, toward `srmPValue`.
   */
  readonly excluded: number;
  /** Chi-square p-value of the distinct units per arm, with any record, against the weights. 1 with `paired`. */
  readonly srmPValue: number;
  /** `sample_ratio_mismatch`: `srmPValue` is below 0.001, so the comparison is not trustworthy. */
  readonly warnings: readonly "sample_ratio_mismatch"[];
}

export interface CalibrationItem<TInput = unknown, TExpected = unknown> {
  readonly item: DatasetItem<TInput, TExpected>;
  readonly result: RunResult;
  readonly humanScore: number;
}

export interface CalibrationReport {
  /** Successfully scored human/judge pairs; failures do not count toward minimumN. */
  readonly n: number;
  readonly judgeFailures: number;
  readonly cohensKappa: number | null;
  readonly weightedKappa?: number | null;
  /** Nominal alpha, also when the optional kappa scale is ordinal. */
  readonly krippendorffAlpha: number | null;
  readonly spearman: number | null;
  /** Rows are human scores; columns are judge scores. */
  readonly confusion: { readonly labels: readonly number[]; readonly counts: readonly (readonly number[])[] };
  readonly kappaCi95?: { readonly low: number; readonly high: number };
}

export interface EvalManifest {
  readonly promptId?: string;
  readonly promptVersion?: string;
  readonly toolFingerprint?: string;
  readonly skillsRevision?: string;
  readonly model?: string;
  readonly policyRevision?: string;
  readonly runtimeRevision: string;
  readonly datasetVersion: string;
  readonly datasetContentHash?: string;
}

export interface RunExperimentOptions<TInput = unknown, TExpected = unknown> {
  readonly agent:
    | import("@arnilo/prism").Agent
    | ((
        extra: Pick<import("@arnilo/prism").AgentConfig, "hooks" | "slots"> & { readonly item: DatasetItem<TInput, TExpected> },
      ) => Promise<import("@arnilo/prism").Agent>);
  readonly dataset: Dataset<TInput, TExpected>;
  readonly split?: Split | readonly Split[];
  readonly allowHeldout?: boolean;
  readonly scorers: readonly Scorer<TInput, TExpected>[];
  /** Items run at once. Default 1: each item is an agent run, so raising it multiplies provider spend. */
  readonly concurrency?: number;
  /**
   * Scorers run at once for one trial (see `ScoreRunOptions.scorerConcurrency`). Default 4. The bound is
   * per trial, so up to `concurrency × scorerConcurrency` judge calls can be in flight.
   */
  readonly scorerConcurrency?: number;
  /**
   * With an agent factory: dispose each agent it returns once the trial's session closes. Default `true`.
   * Set `false` when the factory hands out agents the host built once and disposes itself.
   */
  readonly disposeFactoryAgents?: boolean;
  /**
   * Per-item deadline in ms, across all of the item's trials. Past it the trial signal aborts, the trial
   * records `status: "failed"` with `reason: "item_timeout"`, and later trials of the item do not start.
   * Default: none.
   */
  readonly itemTimeoutMs?: number;
  readonly sampling?: EvaluationSampling;
  readonly store?: EvaluationStore;
  readonly telemetry?: EvaluationTelemetrySink;
  readonly experimentStore?: ExperimentReportStore;
  /**
   * Save every finished trial, one write each, and skip saved trials when the same `experimentId` runs again.
   * Requires an explicit `experimentId`. A saved trial of another dataset hash, scorer set, sampling, trial
   * plan, seed or manifest fails the run with `ERR_PRISM_EVAL_RESUME_MISMATCH` before any model call. Failed and
   * timed-out trials count as finished; one that `signal` aborted runs again. Checkpoints hold accounting and evaluation records, no
   * transcript, so a loaded item's `result` has no text. Only the final report is appended to `experimentStore`:
   * not an aborted run, nor one with an item that failed as a whole. `onItem` is called at most once per item: not
   * for an item loaded whole, so a delivery that failed is not repeated. A custom `random` stream is not replayed; use `seed`.
   */
  readonly checkpoints?: CheckpointStore;
  readonly ownership?: OwnershipScope;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  readonly signal?: AbortSignal;
  /** Default: a random id. Required with `checkpoints`. */
  readonly experimentId?: string;
  readonly traceId?: string;
  readonly traceResolver?: TraceResolver;
  readonly traceLimits?: TraceLimits;
  readonly runOptions?: import("@arnilo/prism").RunOptions;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Explicit RNG overrides `seed`. One shared stream, so decisions depend on completion order. */
  readonly random?: () => number;
  /** Hooks for the agent factory. With an `Agent` instance they throw: it cannot be reconfigured. */
  readonly hooks?: import("@arnilo/prism").AgentConfig["hooks"];
  /** Slots for the agent factory. With an `Agent` instance they throw: it cannot be reconfigured. */
  readonly slots?: import("@arnilo/prism").AgentConfig["slots"];
  readonly onItem?: (item: ExperimentItemResult<TInput, TExpected>) => void | Promise<void>;
  /** Convert dataset input into agent input. Defaults to string/Message passthrough or JSON.stringify. */
  readonly toAgentInput?: (input: TInput) => string | import("@arnilo/prism").Message | readonly import("@arnilo/prism").Message[];
  /** Timeline projection mode. Defaults to "off". */
  readonly timeline?: "off" | "metadata" | "redacted_io";
  /** Optional callback to resolve host-trusted environment snapshot per item. */
  readonly toEnvironment?: (
    item: DatasetItem<TInput, TExpected>,
    result?: RunResult,
    timeline?: ExecutionTimeline,
  ) => unknown | Promise<unknown>;
  /** Repeated trials count. Defaults to 1, hard cap 16. */
  readonly trials?: number;
  /**
   * Seed for per-trial RNG: each `(itemId, trialIndex)` gets `mulberry32(hash32(seed, itemId, trialIndex))`,
   * so sampling decisions are the same at any concurrency. Not a claim of LLM determinism.
   */
  readonly seed?: number;
  /** Eval manifest binding runtime, dataset, model, and policy revisions. */
  readonly manifest?: EvalManifest;
}
