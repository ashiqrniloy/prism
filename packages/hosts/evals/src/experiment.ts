import type { EvaluationRecord } from "@arnilo/prism";
import { type Message, type RunResult, type Session, type Usage } from "@arnilo/prism";
import { validateSplit } from "./dataset.js";
import { EvalDatasetError, EvalError } from "./errors.js";
import { DEFAULT_SCORER_CONCURRENCY } from "./limits.js";
import { toExperimentReportRecord } from "./report-record.js";
import { executeScenario, isScenarioInput, validateScenario, withTrialSession } from "./scenario-runner.js";
import { collectWhileRunning, mulberry32, resolveTrialsConfig, validateEvalManifest } from "./scenarios.js";
import { checkRequirements, defaultToAgentInput, scoreRun, skipScorers } from "./score.js";
import { bootstrapInterval, clusteredStandardError, fleissKappa, passAtK, passHatK, wilsonInterval } from "./stats.js";
import { loadTimeline } from "./timeline.js";
import type {
  DatasetItem,
  ExecutionTimeline,
  ExperimentAggregate,
  ExperimentItemResult,
  ExperimentReport,
  ExperimentTrials,
  RunExperimentOptions,
  ScorerStats,
  TimelineFolder,
  UserSimulation,
} from "./types.js";
import { assertFiniteUnitInterval, hash32, mapPool, normalizeConcurrency, randomId, toErrorInfo, untilAborted } from "./util.js";

function aggregateEvaluations(
  evaluations: readonly EvaluationRecord[],
  passThresholds: ReadonlyMap<string, number>,
  trialCount: number,
  itemCount: number,
  seed = 0,
): ExperimentAggregate {
  const scored = evaluations.filter((record) => record.status === "scored" && record.score !== undefined);
  const groups = new Map<string, Map<string, number[]>>();
  const panelLabels = new Map<string, string[][]>();
  for (const record of scored) {
    const items = groups.get(record.scorerId) ?? new Map<string, number[]>();
    const values = items.get(record.itemId!) ?? [];
    values.push(record.score!);
    items.set(record.itemId!, values);
    groups.set(record.scorerId, items);
    const labels = record.metadata?.labels;
    // Fleiss requires complete, equally sized rating rows; failed/unlabeled members stay null.
    if (Array.isArray(labels) && labels.length >= 2 && labels.every((label) => typeof label === "string" && label.trim())) {
      const rows = panelLabels.get(record.scorerId) ?? [];
      if (!rows.length || rows[0]!.length === labels.length) rows.push(labels);
      panelLabels.set(record.scorerId, rows);
    }
  }
  const scorers = Object.fromEntries(
    [...groups].map(([id, items]): [string, ScorerStats] => {
      const values = [...items.values()];
      const means = values.map((scores) => scores.reduce((sum, score) => sum + score, 0) / scores.length);
      const mean = means.reduce((sum, score) => sum + score, 0) / means.length;
      const records = values.reduce((sum, scores) => sum + scores.length, 0);
      const threshold = passThresholds.get(id)!;
      const successes = values.map((scores) => scores.filter((score) => score >= threshold).length);
      const passRate = successes.reduce((sum, c, i) => sum + c / values[i]!.length, 0) / items.size;
      const reliability: Pick<ScorerStats, "passRate" | "passAtK" | "passHatK" | "passKCounts"> = { passRate };
      const judgeAgreement = fleissKappa(panelLabels.get(id) ?? []);
      const agreement = judgeAgreement === undefined ? {} : { judgeAgreement };
      if (trialCount > 1) {
        const at: Record<number, number> = {},
          hat: Record<number, number> = {};
        const counts: Record<number, { items: number; excludedItems: number }> = {};
        for (let k = 1; k <= trialCount; k++) counts[k] = { items: 0, excludedItems: itemCount };
        for (let i = 0; i < values.length; i++) {
          const n = values[i]!.length,
            c = successes[i]!;
          let atK = passAtK(n, c, 1),
            hatK = passHatK(n, c, 1);
          for (let k = 1; k <= Math.min(n, trialCount); k++) {
            // Extend the estimators by one draw, computing all k in O(n).
            if (k > 1) {
              atK = n - c < k ? 1 : atK + ((1 - atK) * c) / (n - k + 1);
              hatK = c < k ? 0 : (hatK * (c - k + 1)) / (n - k + 1);
            }
            at[k] = (at[k] ?? 0) + atK;
            hat[k] = (hat[k] ?? 0) + hatK;
            counts[k]!.items++;
            counts[k]!.excludedItems--;
          }
        }
        for (const key of Object.keys(at)) {
          const k = Number(key);
          at[k] = at[k]! / counts[k]!.items;
          hat[k] = hat[k]! / counts[k]!.items;
        }
        Object.assign(reliability, { passAtK: at, passHatK: hat, passKCounts: counts });
      }
      if (items.size < 2) return [id, { items: items.size, records, mean, ...reliability, ...agreement, method: "single_item" }];
      const binary = values.every((scores) => scores.length === 1 && (scores[0] === 0 || scores[0] === 1));
      // The SE of the reported estimator, the mean of item means: one cluster per item mean. Pooling the
      // raw records would weight items by their trial/step count, which `mean` does not.
      const se = clusteredStandardError(
        means,
        means.map((_, i) => i),
      );
      // Resampling item means preserves equal item weights even with unequal trial/step counts.
      const ci95 = binary
        ? wilsonInterval(
            means.reduce((sum, value) => sum + value, 0),
            items.size,
          )
        : bootstrapInterval(means, {
            seed,
            clusterIds: [...items.keys()],
            statistic: (sample) => sample.reduce((sum, value) => sum + value, 0) / sample.length,
          });
      return [
        id,
        { items: items.size, records, mean, ...reliability, ...agreement, se, ci95, method: binary ? "wilson" : "cluster_bootstrap" },
      ];
    }),
  );
  const stats = Object.values(scorers);
  const macroMean = stats.length ? stats.reduce((sum, value) => sum + value.mean, 0) / stats.length : undefined;

  // Written by `scoreRun` from the scorer's `invariant` declaration only; a scorer cannot set it.
  const invariantRecords = evaluations.filter((record) => record.metadata?.invariant === true);
  const invariantsPassed =
    invariantRecords.length > 0 ? invariantRecords.every((record) => record.status === "scored" && record.score === 1) : undefined;

  return {
    itemCount: 0,
    scoredCount: scored.length,
    skippedCount: evaluations.filter((record) => record.status === "skipped").length,
    failedCount: evaluations.filter((record) => record.status === "failed").length,
    macroMean,
    scorers,
    ...(invariantsPassed !== undefined ? { invariantsPassed } : {}),
  };
}

/** Sum observed usage; billing is published only with complete trial evidence. */
function aggregateCost(items: readonly ExperimentItemResult[]): NonNullable<ExperimentAggregate["cost"]> {
  const trials = items.flatMap((item) => item.trials);
  const totals: { -readonly [K in keyof Usage]?: Usage[K] } = {};
  const meanPerItem: { -readonly [K in keyof Usage]?: Usage[K] } & { durationMs?: number } = {};
  for (const field of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const values = trials.flatMap((trial) => (trial.usage?.[field] === undefined ? [] : [trial.usage[field]!]));
    if (values.length) {
      totals[field] = values.reduce((sum, value) => sum + value, 0);
      meanPerItem[field] = totals[field]! / items.length;
    }
  }
  if (trials.some((trial) => trial.usage?.estimated)) totals.estimated = meanPerItem.estimated = true;
  const currency = trials[0]?.usage?.currency;
  const totalCost = trials.reduce((sum, trial) => sum + (trial.usage?.cost ?? 0), 0);
  const costComplete =
    trials.length > 0 && trials.every((trial) => trial.costComplete && trial.usage?.currency === currency) && Number.isFinite(totalCost);
  if (costComplete) {
    totals.cost = totalCost;
    meanPerItem.cost = totalCost / items.length;
    if (currency !== undefined) totals.currency = meanPerItem.currency = currency;
  }
  const durations = trials.flatMap((trial) => (trial.durationMs === undefined ? [] : [trial.durationMs])).sort((a, b) => a - b);
  if (durations.length) meanPerItem.durationMs = durations.reduce((sum, value) => sum + value, 0) / items.length;
  return {
    ...totals,
    costComplete,
    meanPerItem,
    ...(durations.length
      ? {
          durationMs: { p50: durations[Math.ceil(durations.length * 0.5) - 1]!, p95: durations[Math.ceil(durations.length * 0.95) - 1]! },
        }
      : {}),
  };
}

/**
 * One item's trial signal: the experiment's signal, aborted also at `timeoutMs` with `ERR_PRISM_EVAL_ITEM_TIMEOUT`.
 * Without a timeout it is the experiment's signal unchanged.
 */
function itemDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  itemId: string,
): { readonly signal: AbortSignal | undefined; dispose(): void } {
  if (timeoutMs === undefined) return { signal, dispose() {} };
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new EvalError(`item ${itemId} exceeded itemTimeoutMs ${timeoutMs}`, "ERR_PRISM_EVAL_ITEM_TIMEOUT")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    },
  };
}

type TrialError = ExperimentItemResult["error"];
type TrialAccounting = ExperimentItemResult["trials"][number];

/** Resolved, validated experiment settings shared by every trial, plus the run-wide flags trials set. */
interface ExperimentContext<TInput, TExpected> {
  readonly options: RunExperimentOptions<TInput, TExpected>;
  readonly experimentId: string;
  readonly items: readonly DatasetItem<TInput, TExpected>[];
  readonly passThresholds: ReadonlyMap<string, number>;
  readonly concurrency: number;
  readonly scorerConcurrency: number;
  readonly itemTimeoutMs: number | undefined;
  readonly trialPlan: Omit<ExperimentTrials, "sampleCount"> | undefined;
  readonly trialCount: number;
  readonly toAgentInput: (input: TInput) => string | Message | readonly Message[];
  readonly state: { aborted: boolean; sampleCount: number };
}

interface TrialOutcome<TInput, TExpected> {
  readonly result?: RunResult;
  readonly accounting: TrialAccounting;
  readonly evaluations: readonly EvaluationRecord[];
  readonly error?: ExperimentItemResult<TInput, TExpected>["error"];
}

/** What a trial's agent runs observed, for the trial's status and cost accounting. */
interface TrialRunState {
  result?: RunResult;
  error?: TrialError;
  durationMs: number;
  startedTurns: number;
  completedTurns: number;
  pricedTurns: boolean;
  settledRuns: boolean;
  currency?: string;
  readonly runResults: RunResult[];
}

/** Validate options once, before any agent run. */
function resolveExperiment<TInput, TExpected>(options: RunExperimentOptions<TInput, TExpected>): ExperimentContext<TInput, TExpected> {
  if (!options.scorers.length) throw new EvalError("at least one scorer is required", "ERR_PRISM_EVAL_EXPERIMENT");
  const passThresholds = new Map(
    options.scorers.map((scorer) => [
      scorer.id,
      assertFiniteUnitInterval(scorer.passThreshold === undefined ? 1 : scorer.passThreshold, `passThreshold.${scorer.id}`),
    ]),
  );
  if (options.manifest) validateEvalManifest(options.manifest);
  checkRequirements(options.scorers, {
    timeline: options.timeline !== undefined && options.timeline !== "off",
    trace: options.traceResolver !== undefined,
    environment: options.toEnvironment !== undefined,
  });
  const concurrency = normalizeConcurrency(options.concurrency);
  const scorerConcurrency = normalizeConcurrency(options.scorerConcurrency, DEFAULT_SCORER_CONCURRENCY, "scorerConcurrency");
  const itemTimeoutMs = options.itemTimeoutMs;
  if (itemTimeoutMs !== undefined && (!Number.isSafeInteger(itemTimeoutMs) || itemTimeoutMs < 1)) {
    throw new EvalError("itemTimeoutMs must be an integer >= 1", "ERR_PRISM_EVAL_BOUNDS");
  }
  const splits = options.split === undefined ? undefined : Array.isArray(options.split) ? options.split : [options.split];
  splits?.forEach(validateSplit);
  const items = options.dataset.items.filter((item) => splits === undefined || (item.split !== undefined && splits.includes(item.split)));
  if (options.allowHeldout !== true && items.some((item) => item.split === "heldout")) {
    throw new EvalDatasetError("heldout items require allowHeldout: true", { code: "ERR_PRISM_EVAL_HELDOUT" });
  }
  for (const item of items) if (isScenarioInput(item.input)) validateScenario(item.input);
  const trialPlan = options.trials !== undefined ? resolveTrialsConfig(options.trials, options.seed) : undefined;
  if (typeof options.agent !== "function" && (options.hooks !== undefined || options.slots !== undefined)) {
    throw new EvalError("hooks and slots require an agent factory; an Agent instance cannot be reconfigured", "ERR_PRISM_EVAL_EXPERIMENT");
  }
  return {
    options,
    experimentId: options.experimentId ?? randomId("experiment"),
    items,
    passThresholds,
    concurrency,
    scorerConcurrency,
    itemTimeoutMs,
    trialPlan,
    trialCount: trialPlan?.count ?? 1,
    toAgentInput: options.toAgentInput ?? ((input: TInput) => defaultToAgentInput(input)),
    state: { aborted: false, sampleCount: 0 },
  };
}

/** One trial: settle early on an abort or a passed deadline, else run it in its own session. */
async function runTrial<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
  item: DatasetItem<TInput, TExpected>,
  trialIndex: number,
  signal: AbortSignal | undefined,
): Promise<TrialOutcome<TInput, TExpected>> {
  const { options } = ctx;
  if (options.signal?.aborted) {
    ctx.state.aborted = true;
    return {
      accounting: { status: "aborted", costComplete: false },
      evaluations: [],
      error: toErrorInfo(options.signal.reason ?? new Error("experiment aborted")),
    };
  }
  if (signal?.aborted) {
    return {
      accounting: { status: "failed", reason: "item_timeout", costComplete: false },
      evaluations: [],
      error: toErrorInfo(signal.reason),
    };
  }
  // One stream per (item, trial): identical sampling at concurrency 1 and 8. An explicit
  // `random` keeps the old single shared stream, which is order-dependent by nature.
  const random = options.random ?? (options.seed !== undefined ? mulberry32(hash32(options.seed, item.id, trialIndex)) : undefined);
  const factory = options.agent;
  const agent = typeof factory === "function" ? () => factory({ hooks: options.hooks, slots: options.slots, item }) : factory;
  return await withTrialSession(
    agent,
    undefined,
    (session) => executeTrial(ctx, item, trialIndex, signal, session, random),
    options.disposeFactoryAgents !== false,
  );
}

/** Run the item (one input or a scenario), score it, and account for it. */
async function executeTrial<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
  item: DatasetItem<TInput, TExpected>,
  trialIndex: number,
  signal: AbortSignal | undefined,
  session: Session,
  random: (() => number) | undefined,
): Promise<TrialOutcome<TInput, TExpected>> {
  const { options } = ctx;
  let folder: TimelineFolder | undefined;
  if (options.timeline && options.timeline !== "off") {
    const { createTimelineFolder } = await loadTimeline();
    folder = createTimelineFolder({ content: options.timeline, redactor: options.redactor });
  }
  const state: TrialRunState = { durationMs: 0, startedTurns: 0, completedTurns: 0, pricedTurns: true, settledRuns: true, runResults: [] };
  const run = createTrialRun(ctx, session, folder, signal, state);
  const scoring = createTrialScoring(ctx, item, trialIndex, signal, folder, random, state);
  const scenario = isScenarioInput(item.input) ? item.input : undefined;
  const evaluations: EvaluationRecord[] = [];
  let simulation: UserSimulation | undefined;
  let scoringError = false;
  try {
    if (scenario) {
      simulation = await executeScenario(
        { ...scenario, signal, redactor: options.redactor, secrets: options.secrets },
        run,
        async (current, turnIndex) => {
          if (scenario.scoreTurns !== "each") return;
          try {
            if (scenario.user) await scoring.defer(current, turnIndex);
            else evaluations.push(...(await scoring.score(turnIndex)));
          } catch (caught) {
            scoringError = true;
            throw caught;
          }
        },
      );
    } else {
      await run(ctx.toAgentInput(item.input));
    }
  } catch (caught) {
    if (scoringError) throw caught;
    state.error = toErrorInfo(caught);
  }
  // `signal` aborts on the experiment's signal or the item deadline; only the deadline is a timeout.
  const timedOut = signal?.aborted === true && options.signal?.aborted !== true;
  if (timedOut) state.error = toErrorInfo(signal.reason);
  const skipReason = timedOut
    ? "item_timeout"
    : state.error?.code === "ERR_PRISM_EVAL_USER_SIMULATOR"
      ? "ERR_PRISM_EVAL_USER_SIMULATOR"
      : undefined;
  if (skipReason) evaluations.push(...(await scoring.skip(skipReason)));
  else evaluations.push(...(await scoring.scoreDeferred(scenario?.scoreTurns !== "each")));
  if (evaluations.length) ctx.state.sampleCount += 1;
  return { result: state.result, accounting: trialAccounting(options, state, simulation, timedOut), evaluations, error: state.error };
}

/** One agent run of the trial, recording turns, usage and the settled run id into `state`. */
function createTrialRun<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
  session: Session,
  folder: TimelineFolder | undefined,
  signal: AbortSignal | undefined,
  state: TrialRunState,
): (input: string | Message | readonly Message[]) => Promise<RunResult> {
  const { options } = ctx;
  return async (input) => {
    const started = performance.now();
    let settledRunId: string | undefined;
    const turnsBefore = state.completedTurns;
    try {
      const current = await collectWhileRunning(
        session,
        folder,
        () =>
          untilAborted(
            signal,
            session.run(input, {
              ...options.runOptions,
              signal,
              ownership: options.ownership ?? options.runOptions?.ownership,
              redactor: options.redactor ?? options.runOptions?.redactor,
            }),
          ),
        (event) => {
          if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.suspended") settledRunId = event.runId;
          if (event.type === "turn.started") state.startedTurns++;
          if (event.type !== "turn.completed") return;
          if (state.completedTurns++ === 0) state.currency = event.usage?.currency;
          const usage = event.usage;
          state.pricedTurns &&=
            usage !== undefined &&
            usage.estimated !== true &&
            usage.cost !== undefined &&
            Number.isFinite(usage.cost) &&
            usage.cost >= 0 &&
            usage.currency === state.currency;
        },
      );
      state.settledRuns &&= settledRunId === current.runId && state.completedTurns > turnsBefore;
      state.result = current;
      state.runResults.push(current);
      if (current.status === "failed" || current.status === "aborted") {
        state.error = current.error ?? toErrorInfo(new Error(`Agent run ${current.status}`));
      }
      return current;
    } finally {
      state.durationMs += performance.now() - started;
    }
  };
}

/** Scoring for one trial: per turn, deferred turns (simulated users), the final result, or skips. */
function createTrialScoring<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
  item: DatasetItem<TInput, TExpected>,
  trialIndex: number,
  signal: AbortSignal | undefined,
  folder: TimelineFolder | undefined,
  random: (() => number) | undefined,
  state: TrialRunState,
) {
  const { options } = ctx;
  const scenario = isScenarioInput(item.input) ? item.input : undefined;
  const deferred: { result: RunResult; timeline?: ExecutionTimeline; environment: unknown; turnIndex: number }[] = [];
  let scoredSteps = 0;
  // The steps since the last scored turn; the whole timeline for a final score.
  const nextTimeline = (perTurn: boolean) => {
    const snapshot = folder?.snapshot();
    const timeline = !perTurn || snapshot === undefined ? snapshot : { ...snapshot, steps: snapshot.steps.slice(scoredSteps) };
    scoredSteps = snapshot?.steps.length ?? 0;
    return timeline;
  };
  const score = async (turnIndex?: number, captured?: (typeof deferred)[number]): Promise<readonly EvaluationRecord[]> => {
    const timeline = captured ? captured.timeline : nextTimeline(turnIndex !== undefined);
    const environment = captured
      ? captured.environment
      : options.toEnvironment
        ? await options.toEnvironment(item, state.result, timeline)
        : undefined;
    const scoredResult = captured?.result ?? state.result;
    if (!scoredResult) return [];
    return await scoreRun({
      result: scoredResult,
      scorers: options.scorers,
      scorerConcurrency: ctx.scorerConcurrency,
      sampling: options.sampling,
      store: options.store,
      telemetry: options.telemetry,
      ownership: options.ownership,
      redactor: options.redactor,
      secrets: options.secrets,
      signal,
      datasetId: options.dataset.id,
      itemId: item.id,
      experimentId: ctx.experimentId,
      traceId: options.traceId,
      traceResolver: options.traceResolver,
      traceLimits: options.traceLimits,
      metadata: {
        ...options.metadata,
        ...(ctx.trialPlan !== undefined || scenario ? { trialIndex } : {}),
        ...(turnIndex === undefined ? {} : { turnIndex }),
      },
      random,
      item,
      timeline: options.timeline,
      injectedTimeline: timeline,
      environment,
    });
  };
  return {
    score,
    /** A simulated-user turn is scored after the conversation ends; capture its evidence now. */
    async defer(current: RunResult, turnIndex: number) {
      const timeline = nextTimeline(true);
      const environment = options.toEnvironment ? await options.toEnvironment(item, current, timeline) : undefined;
      deferred.push({ result: current, timeline, environment, turnIndex });
    },
    async scoreDeferred(final: boolean): Promise<EvaluationRecord[]> {
      const records: EvaluationRecord[] = [];
      for (const turn of deferred) records.push(...(await score(turn.turnIndex, turn)));
      if (final) records.push(...(await score()));
      return records;
    },
    skip: (reason: string) =>
      skipScorers(
        {
          result: state.result,
          scorers: options.scorers,
          store: options.store,
          telemetry: options.telemetry,
          ownership: options.ownership,
          redactor: options.redactor,
          secrets: options.secrets,
          datasetId: options.dataset.id,
          itemId: item.id,
          experimentId: ctx.experimentId,
          traceId: options.traceId,
          metadata: { ...options.metadata, trialIndex },
        },
        reason,
      ),
  };
}

/** The trial's status, summed usage, and whether its cost is complete enough to publish. */
function trialAccounting(
  options: Pick<RunExperimentOptions, "signal">,
  state: TrialRunState,
  simulation: UserSimulation | undefined,
  timedOut: boolean,
): TrialAccounting {
  const { runResults, result, error } = state;
  const usage: { -readonly [K in keyof Usage]?: Usage[K] } = {};
  for (const field of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "cost"] as const) {
    const values = runResults.flatMap((run) => (run.usage?.[field] === undefined ? [] : [run.usage[field]!]));
    if (values.length) usage[field] = values.reduce((sum, value) => sum + value, 0);
  }
  if (runResults.some((run) => run.usage?.estimated)) usage.estimated = true;
  const usageCurrency = runResults[0]?.usage?.currency;
  if (runResults.every((run) => run.usage?.currency === usageCurrency) && usageCurrency !== undefined) usage.currency = usageCurrency;
  return {
    simulation,
    usage: runResults.length === 1 ? result?.usage : runResults.length ? usage : undefined,
    durationMs: state.durationMs,
    ...(timedOut ? { reason: "item_timeout" as const } : {}),
    status: timedOut
      ? "failed"
      : options.signal?.aborted || result?.status === "aborted"
        ? "aborted"
        : error
          ? "failed"
          : (result?.status ?? (simulation?.stopReason === "goal_reached" ? "completed" : "failed")),
    costComplete:
      error === undefined &&
      state.settledRuns &&
      runResults.length > 0 &&
      state.startedTurns === state.completedTurns &&
      state.pricedTurns &&
      runResults.every(
        (run) =>
          run.status === "completed" &&
          run.usage?.cost !== undefined &&
          run.usage.estimated !== true &&
          Number.isFinite(run.usage.cost) &&
          run.usage.cost >= 0 &&
          run.usage.currency === state.currency,
      ),
  };
}

/** Every item's trials under the item pool; finished items keep their results when the run stops. */
async function runItems<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
): Promise<{ readonly itemResults: ExperimentItemResult<TInput, TExpected>[]; readonly fatal?: unknown }> {
  const { options, trialCount } = ctx;
  const failedTrials = (status: "aborted" | "failed") => Array.from({ length: trialCount }, () => ({ status, costComplete: false }));
  try {
    const itemResults = await mapPool(
      ctx.items,
      ctx.concurrency,
      async (item): Promise<ExperimentItemResult<TInput, TExpected>> => {
        const evaluations: EvaluationRecord[] = [];
        const trials: TrialAccounting[] = [];
        let result: RunResult | undefined;
        let error: TrialError;
        const deadline = itemDeadline(options.signal, ctx.itemTimeoutMs, item.id);
        try {
          for (let trialIndex = 0; trialIndex < trialCount; trialIndex++) {
            const trial = await runTrial(ctx, item, trialIndex, deadline.signal);
            evaluations.push(...trial.evaluations);
            trials.push(trial.accounting);
            result = trial.result ?? result;
            error = trial.error ?? error;
          }
        } finally {
          deadline.dispose();
        }
        const itemResult: ExperimentItemResult<TInput, TExpected> = { item, result, trials, evaluations, error };
        await options.onItem?.(itemResult);
        return itemResult;
      },
      options.signal,
      // Settle-all: finished items keep their results, unstarted ones fail with the abort reason.
      (item, _index, error) => ({
        item,
        evaluations: [],
        trials: failedTrials(options.signal?.aborted ? "aborted" : "failed"),
        error: toErrorInfo(error),
      }),
    );
    return { itemResults };
  } catch (fatal) {
    ctx.state.aborted = options.signal?.aborted === true;
    const status = ctx.state.aborted ? "aborted" : "failed";
    return {
      fatal,
      itemResults: ctx.items.map((item) => ({ item, trials: failedTrials(status), evaluations: [], error: toErrorInfo(fatal) })),
    };
  }
}

/** Aggregate, status and the report; the report keeps dataset item order and scorer order. */
function buildReport<TInput, TExpected>(
  ctx: ExperimentContext<TInput, TExpected>,
  itemResults: ExperimentItemResult<TInput, TExpected>[],
  fatal: unknown,
): ExperimentReport<TInput, TExpected> {
  const { options, passThresholds, trialCount } = ctx;
  const evaluations = itemResults.flatMap((item) => item.evaluations);
  const tagGroups = new Map<string, { itemCount: number; evaluations: EvaluationRecord[] }>();
  for (const result of itemResults)
    for (const tag of new Set(result.item.tags ?? [])) {
      const group = tagGroups.get(tag) ?? { itemCount: 0, evaluations: [] };
      group.itemCount++;
      group.evaluations.push(...result.evaluations);
      tagGroups.set(tag, group);
    }
  const byTag = Object.fromEntries(
    [...tagGroups].map(([tag, group]) => [
      tag,
      { scorers: aggregateEvaluations(group.evaluations, passThresholds, trialCount, group.itemCount, options.seed).scorers },
    ]),
  );
  const aggregate = {
    ...aggregateEvaluations(evaluations, passThresholds, trialCount, ctx.items.length, options.seed),
    itemCount: ctx.items.length,
    failedItemCount: itemResults.filter((item) => item.result === undefined).length,
    cost: aggregateCost(itemResults),
    byTag,
  };
  const status =
    ctx.state.aborted || options.signal?.aborted
      ? "aborted"
      : fatal ||
          itemResults.some(
            (item) =>
              item.error &&
              (!item.result || isScenarioInput(item.item.input) || item.trials.some((trial) => trial.reason === "item_timeout")),
          )
        ? "failed"
        : "succeeded";
  const trials: ExperimentTrials | undefined = ctx.trialPlan ? { ...ctx.trialPlan, sampleCount: ctx.state.sampleCount } : undefined;
  return {
    experimentId: ctx.experimentId,
    datasetId: options.dataset.id,
    datasetVersion: options.dataset.version,
    datasetContentHash: options.dataset.contentHash,
    split: options.split,
    canary: options.dataset.canary,
    status,
    items: itemResults,
    evaluations,
    aggregate,
    manifest: options.manifest,
    trials,
    error: fatal ? toErrorInfo(fatal) : undefined,
  };
}

/**
 * Run a pinned dataset snapshot through an agent with bounded concurrency and scorers.
 * Item order in the report matches dataset order. `trials` re-runs each item N times.
 * Scorers for one trial run concurrently up to `scorerConcurrency` (default 4).
 */
export async function runExperiment<TInput = unknown, TExpected = unknown>(
  options: RunExperimentOptions<TInput, TExpected>,
): Promise<ExperimentReport<TInput, TExpected>> {
  const ctx = resolveExperiment(options);
  const { itemResults, fatal } = await runItems(ctx);
  const report = buildReport(ctx, itemResults, fatal);
  await options.experimentStore?.append(toExperimentReportRecord(report, options.ownership));
  return report;
}
