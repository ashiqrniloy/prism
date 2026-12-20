import {
  type AgentEventRecord,
  type Message,
  type OwnershipScope,
  type ProductionPersistenceStore,
  type RunFeedbackQuery,
  type RunFeedbackRecord,
  type RunFeedbackStore,
  type RunRecord,
  type RunResult,
  resolveRedactor,
  type SecretRedactor,
} from "@arnilo/prism";
import { EvalError } from "./errors.js";
import {
  DEFAULT_REPORT_MAX_BYTES,
  DEFAULT_SCORER_CONCURRENCY,
  DEFAULT_TRACE_MAX_BYTES,
  DEFAULT_TRACE_PAGE_SIZE,
  DEFAULT_TRACE_PAGES,
} from "./limits.js";
import { checkRequirements } from "./score.js";
import { bootstrapInterval, cohensKappa, krippendorffAlpha, spearman } from "./stats.js";
import { limit, pages } from "./trace.js";
import type { CalibrationItem, CalibrationReport, Scorer, TraceLimits } from "./types.js";
import { assertFiniteUnitInterval, exactOwnershipMatches, mapPool, normalizeConcurrency, validateScoreResult } from "./util.js";

export interface CalibrateJudgeOptions<TInput = unknown, TExpected = unknown> {
  readonly judge: Scorer<TInput, TExpected>;
  readonly items: readonly CalibrationItem<TInput, TExpected>[];
  readonly scale?: "nominal" | "ordinal";
  readonly seed?: number;
  readonly signal?: AbortSignal;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  /** Items judged at once. Default 4. Each is a judge model call, so this multiplies concurrent judge spend. */
  readonly scorerConcurrency?: number;
}

/** Score labels once, then bootstrap paired items without additional judge calls. */
export async function calibrateJudge<TInput = unknown, TExpected = unknown>(
  options: CalibrateJudgeOptions<TInput, TExpected>,
): Promise<CalibrationReport> {
  const { judge, items, scale = "nominal", seed = 0, signal } = options;
  if (!["nominal", "ordinal"].includes(scale) || !Number.isSafeInteger(seed)) {
    throw new EvalError("invalid calibration scale, seed, or item count", "ERR_PRISM_EVAL_CALIBRATION");
  }
  signal?.throwIfAborted();
  checkRequirements([judge], { timeline: false, trace: false, environment: false });
  for (const row of items) assertFiniteUnitInterval(row.humanScore, "humanScore");
  const redactor = resolveRedactor(options.redactor, options.secrets);
  const concurrency = normalizeConcurrency(options.scorerConcurrency, DEFAULT_SCORER_CONCURRENCY, "scorerConcurrency");
  // Judge concurrently; pairs keep item order, so the bootstrap draws the same resamples.
  const verdicts = await mapPool(
    items,
    concurrency,
    async ({ item, result }) => {
      try {
        return validateScoreResult(await judge.score({ item, result, expected: item.expected, redactor, signal })).score;
      } catch {
        return undefined;
      }
    },
    signal,
  );
  signal?.throwIfAborted();
  const human: number[] = [],
    judged: number[] = [];
  let judgeFailures = 0;
  for (const [index, score] of verdicts.entries()) {
    if (score === undefined) {
      judgeFailures++;
      continue;
    }
    human.push(items[index]!.humanScore);
    judged.push(score);
  }
  const labels = [...new Set([...human, ...judged])].sort((a, b) => a - b);
  const indices = new Map(labels.map((label, i) => [label, i]));
  if (labels.length ** 2 * 8 > DEFAULT_REPORT_MAX_BYTES) {
    throw new EvalError("calibration confusion matrix exceeds report bounds", "ERR_PRISM_EVAL_CALIBRATION");
  }
  const counts = labels.map(() => labels.map(() => 0));
  for (let i = 0; i < human.length; i++) counts[indices.get(human[i]!)!]![indices.get(judged[i]!)!]!++;
  const kappa = cohensKappa(human, judged);
  return {
    n: human.length,
    judgeFailures,
    cohensKappa: kappa ?? null,
    ...(scale === "ordinal" ? { weightedKappa: cohensKappa(human, judged, true) ?? null } : {}),
    krippendorffAlpha: krippendorffAlpha(human, judged) ?? null,
    spearman: spearman(human, judged) ?? null,
    confusion: { labels, counts },
    ...(kappa === undefined
      ? {}
      : {
          kappaCi95: bootstrapInterval(
            human.map((_, i) => i),
            {
              // Degenerate one-category resamples provide no agreement evidence; use the worst kappa.
              seed,
              statistic: (sample) =>
                cohensKappa(
                  sample.map((i) => human[i]!),
                  sample.map((i) => judged[i]!),
                ) ?? -1,
            },
          ),
        }),
  };
}

export interface LabeledItemsFromFeedbackOptions {
  readonly feedbackStore: RunFeedbackStore;
  readonly persistence: ProductionPersistenceStore;
  readonly ownership: OwnershipScope;
  readonly query?: Omit<RunFeedbackQuery, keyof OwnershipScope>;
  readonly toScore?: (feedback: RunFeedbackRecord) => number | undefined;
  readonly traceLimits?: TraceLimits;
  readonly signal?: AbortSignal;
  readonly redactor?: SecretRedactor;
  readonly secrets?: readonly (string | undefined)[];
  /** Feedback records whose traces are read at once. Default 4. */
  readonly concurrency?: number;
}

/** Read bounded owner-scoped feedback and traces; never include feedback in the judge's item/result. */
export async function labeledItemsFromFeedback(
  options: LabeledItemsFromFeedbackOptions,
): Promise<readonly CalibrationItem<Message | undefined>[]> {
  const { ownership, query = {}, signal } = options;
  if (
    !ownership.tenantId?.trim() ||
    !(ownership.accountId?.trim() || ownership.userId?.trim()) ||
    (ownership.accountId !== undefined && !ownership.accountId.trim()) ||
    (ownership.userId !== undefined && !ownership.userId.trim()) ||
    Object.keys(ownership).some((key) => !["tenantId", "accountId", "userId"].includes(key)) ||
    ["tenantId", "accountId", "userId"].some((key) => key in query)
  ) {
    throw new EvalError("calibration feedback requires explicit ownership without query overrides", "ERR_PRISM_EVAL_TRACE_OWNERSHIP");
  }
  signal?.throwIfAborted();
  const pageSize = limit(options.traceLimits?.pageSize, DEFAULT_TRACE_PAGE_SIZE, "pageSize");
  const maxPages = limit(options.traceLimits?.maxPages, DEFAULT_TRACE_PAGES, "maxPages");
  const records = await pages(
    (cursor) => options.feedbackStore.query({ ...query, ...ownership, limit: pageSize, cursor, signal }),
    maxPages,
  );
  const maxBytes = limit(options.traceLimits?.maxBytes, DEFAULT_TRACE_MAX_BYTES, "maxBytes");
  const redactor = resolveRedactor(options.redactor, options.secrets);
  const labeled: { readonly record: RunFeedbackRecord; readonly humanScore: number }[] = [];
  for (const record of records) {
    if (!exactOwnershipMatches(ownership, record)) throw new EvalError("feedback ownership mismatch", "ERR_PRISM_EVAL_TRACE_OWNERSHIP");
    const humanScore = options.toScore ? options.toScore(record) : record.rating === undefined ? undefined : (record.rating + 1) / 2;
    if (humanScore === undefined) continue;
    assertFiniteUnitInterval(humanScore, "humanScore");
    labeled.push({ record, humanScore });
  }
  // Calibration needs a run's record and its completed messages, nothing else: one run read per session
  // (shared by every feedback record in it) and one message read per run, all under one bound.
  const sessionRuns = new Map<string, Promise<RunRecord[]>>();
  const runsOf = (sessionId: string) => {
    let runs = sessionRuns.get(sessionId);
    if (!runs) {
      runs = pages<RunRecord>(
        (cursor) => options.persistence.queryRuns({ sessionId, cursor, order: "asc", limit: pageSize, ...ownership }),
        maxPages,
      );
      sessionRuns.set(sessionId, runs);
    }
    return runs;
  };
  const concurrency = normalizeConcurrency(options.concurrency, DEFAULT_SCORER_CONCURRENCY);
  return mapPool(
    labeled,
    concurrency,
    async ({ record, humanScore }) => {
      const [runs, rows] = await Promise.all([
        runsOf(record.sessionId),
        pages<AgentEventRecord>(
          (cursor) =>
            options.persistence.queryEvents({
              sessionId: record.sessionId,
              runId: record.runId,
              type: "message.completed",
              order: "asc",
              limit: pageSize,
              cursor,
              ...ownership,
            }),
          maxPages,
        ),
      ]);
      signal?.throwIfAborted();
      const found = runs.find((candidate) => candidate.id === record.runId);
      if (!found) throw new EvalError("evaluation trace run not found", "ERR_PRISM_EVAL_TRACE_NOT_FOUND");
      if (found.sessionId !== record.sessionId || [found, ...rows].some((row) => !exactOwnershipMatches(ownership, row))) {
        throw new EvalError("evaluation trace ownership mismatch", "ERR_PRISM_EVAL_TRACE_OWNERSHIP");
      }
      if (rows.some((row) => row.sessionId !== record.sessionId || row.runId !== record.runId)) {
        throw new EvalError("evaluation trace identity mismatch", "ERR_PRISM_EVAL_TRACE_IDENTITY");
      }
      // A store that ignores the type filter still yields only completed messages here.
      const raw = { run: found, events: rows.filter((row) => row.event.type === "message.completed") };
      const trace = redactor ? redactor.redact(raw) : raw;
      if (Buffer.byteLength(JSON.stringify(trace)) > maxBytes) {
        throw new EvalError("evaluation trace byte limit exceeded", "ERR_PRISM_EVAL_TRACE_BOUNDS");
      }
      const messages = trace.events.flatMap((row) => (row.event.type === "message.completed" ? [row.event.message] : []));
      const message = [...messages].reverse().find((row) => row.role === "assistant");
      const content = message?.content ?? [];
      const run = trace.run;
      if (!["succeeded", "failed", "aborted", "suspended", "denied"].includes(run.status ?? "")) {
        throw new EvalError("calibration requires a settled run", "ERR_PRISM_EVAL_CALIBRATION");
      }
      const result: RunResult = {
        sessionId: run.sessionId,
        runId: run.id,
        status:
          run.status === "succeeded"
            ? run.stopReason
              ? "stopped"
              : "completed"
            : run.status === "denied"
              ? "stopped"
              : (run.status as "failed" | "aborted" | "suspended"),
        text: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
        content,
        message,
        messages,
        error: run.error,
        abortReason: run.abortReason,
        stopReason: run.status === "denied" ? "denied" : run.stopReason,
      };
      return { item: { id: record.id, input: messages.find((row) => row.role === "user") }, result, humanScore };
    },
    signal,
  );
}
