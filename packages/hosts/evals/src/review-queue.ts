import { type EvaluationRecord, type OwnershipScope, resolveRedactor } from "@arnilo/prism";
import { isRecord } from "@arnilo/prism/util";
import { CHECKPOINT_CONFLICT_CODE, type CheckpointRecord, createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { EvalError } from "./errors.js";
import { appendEvaluationFeedback } from "./feedback.js";
import { DEFAULT_EVALUATION_PAGE_SIZE, DEFAULT_REVIEW_SCAN_PAGES } from "./limits.js";
import { mulberry32 } from "./scenarios.js";
import { limit, pages } from "./trace.js";
import type { CreateReviewQueueOptions, ReviewItem, ReviewLabelInput, ReviewQueue, ReviewSampleInput, ReviewStrategy } from "./types.js";
import { assertFiniteUnitInterval, canonicalDigest, exactOwnershipMatches, hash32, ownerDigest, ownerOf } from "./util.js";

const NAMESPACE = "prism.eval.review";
const REVIEW_TAG = "review";
/** What the feedback stores accept as `createdBy`. */
const FEEDBACK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

type ReviewState = "pending" | "labeled";
type Candidate = { readonly record: EvaluationRecord & { readonly runId: string; readonly score: number }; readonly rank: number };

/** The labels a panel's judges gave or, when none gave one (a `mean` or `median` panel), their scores. */
function panelVerdicts({ labels, judges }: Readonly<Record<string, unknown>>): readonly unknown[] {
  const given = Array.isArray(labels) ? labels.filter((label) => typeof label === "string") : [];
  if (given.length || !Array.isArray(judges)) return given;
  return judges.flatMap((judge) => (isRecord(judge) && typeof judge.score === "number" ? [judge.score] : []));
}

const strategies: Readonly<Record<ReviewStrategy, (record: Candidate["record"], maxScore: number) => boolean>> = {
  low_score: (record, maxScore) => record.score <= maxScore,
  judge_disagreement: ({ metadata }) => metadata?.evaluatorKind === "panel" && new Set(panelVerdicts(metadata)).size > 1,
  random: () => true,
};

/** Sample evaluation records for people to label, and store the labels as run feedback. */
export function createReviewQueue(options: CreateReviewQueueOptions): ReviewQueue {
  const { evaluations, feedback, checkpoints = createMemoryCheckpointStore() } = options;
  const redactor = resolveRedactor(options.redactor, options.secrets);
  /** Feedback ids being stored: a store may check the id, wait, and then write, so two calls at once could both pass. */
  const storing = new Set<string>();

  /** Whether the reviewer's label is in the store. */
  async function hasLabel(owner: OwnershipScope, id: string, runId: string): Promise<boolean> {
    const rows = await pages(
      (cursor) => feedback.query({ ...owner, tag: REVIEW_TAG, runId, limit: DEFAULT_EVALUATION_PAGE_SIZE, cursor }),
      DEFAULT_REVIEW_SCAN_PAGES,
    );
    return rows.some((row) => row.id === id);
  }

  /** Write one queue row. False when another writer got there first. */
  async function save(
    owner: OwnershipScope,
    item: ReviewItem,
    state: ReviewState,
    version: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    // The reason is text from a run or a judge: it stays in the evaluation store.
    const { reason: _reason, ...value } = item;
    try {
      const key = rowKey(owner, item.reviewId);
      await checkpoints.saveCheckpoint({
        ...owner,
        namespace: NAMESPACE,
        key,
        category: state,
        version,
        expectedVersion: version - 1,
        value,
        signal,
      });
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === CHECKPOINT_CONFLICT_CODE) return false;
      throw error;
    }
  }

  async function load(owner: OwnershipScope, reviewId: string, signal?: AbortSignal): Promise<CheckpointRecord> {
    const row = await checkpoints.loadCheckpoint({ ...owner, namespace: NAMESPACE, key: rowKey(owner, reviewId), signal });
    if (!row || !exactOwnershipMatches(owner, row)) throw fail("review not found");
    return row;
  }

  /** Put a sampled item in the queue. One whose label was deleted becomes pending again. */
  async function enqueue(owner: OwnershipScope, item: ReviewItem, signal?: AbortSignal): Promise<void> {
    if (await save(owner, item, "pending", 1, signal)) return;
    const row = await load(owner, item.reviewId, signal);
    if (row.category === "pending") return;
    const labels = await feedback.query({ ...owner, tag: REVIEW_TAG, evaluationId: item.evaluationId, limit: 1, signal });
    if (labels.items.length === 0) await save(owner, item, "pending", row.version + 1, signal);
  }

  /** The best `size` unlabeled records. Holds one page plus the best so far. */
  async function select(owner: OwnershipScope, input: ReviewSampleInput, maxPages: number): Promise<readonly Candidate[]> {
    const { scorerId, strategy, size, seed, signal, maxScore = 1 } = input;
    const labeled = new Set(
      await pages(async (cursor) => {
        const page = await feedback.query({ ...owner, tag: REVIEW_TAG, scorerId, limit: DEFAULT_EVALUATION_PAGE_SIZE, cursor, signal });
        return { items: page.items.flatMap((row) => row.evaluationIds), nextCursor: page.nextCursor };
      }, maxPages),
    );
    const wanted = (record: EvaluationRecord): record is Candidate["record"] =>
      record.scorerId === scorerId &&
      record.status === "scored" &&
      record.score !== undefined &&
      record.runId !== undefined &&
      exactOwnershipMatches(owner, record) &&
      !labeled.has(record.id) &&
      strategies[strategy](record as Candidate["record"], maxScore);
    let best: Candidate[] = [];
    await pages(async (cursor) => {
      const page = await evaluations.query({
        ...owner,
        scorerId,
        status: "scored",
        limit: DEFAULT_EVALUATION_PAGE_SIZE,
        cursor,
        signal,
      });
      const found = page.items.filter(wanted).map((record) => ({ record, rank: mulberry32(hash32(seed, record.id, 0))() }));
      best = [...best, ...found]
        .sort(
          (a, b) =>
            (strategy === "low_score" ? a.record.score - b.record.score : 0) || a.rank - b.rank || (a.record.id < b.record.id ? -1 : 1),
        )
        .slice(0, size);
      return { items: [], nextCursor: page.nextCursor };
    }, maxPages);
    return best;
  }

  return {
    async sample(input) {
      const owner = reviewOwner(input.ownership);
      assertSampleInput(input);
      const best = await select(owner, input, limit(input.maxPages, DEFAULT_REVIEW_SCAN_PAGES, "maxPages"));
      const items = best.map(({ record }): ReviewItem => {
        const reason = record.reason === undefined || !redactor ? record.reason : redactor.redact(record.reason);
        return {
          reviewId: `review_${canonicalDigest([record.id])}`,
          evaluationId: record.id,
          runId: record.runId,
          ...(record.itemId === undefined ? {} : { itemId: record.itemId }),
          score: record.score,
          ...(reason === undefined ? {} : { reason }),
        };
      });
      for (const item of items) await enqueue(owner, item, input.signal);
      return items;
    },

    async label(input) {
      const owner = reviewOwner(input.ownership);
      assertLabelInput(input);
      const { reviewId, rating, note, signal } = input;
      const reviewer = { kind: input.reviewer.kind, id: input.reviewer.id };
      const row = await load(owner, reviewId, signal);
      const item = row.value as ReviewItem;
      const settle = async () => {
        // A lost write means another reviewer settled the item.
        if (row.category === "pending") await save(owner, item, "labeled", row.version + 1, signal);
      };
      // One id per owner, review and reviewer: a second label is a duplicate id.
      const id = `review_${canonicalDigest([ownerDigest(owner), reviewId, reviewer.kind, reviewer.id])}`;
      if (storing.has(id)) throw fail("this reviewer's label for the review is already being stored");
      storing.add(id);
      try {
        const stored = await appendEvaluationFeedback({
          evaluationStore: evaluations,
          feedbackStore: feedback,
          evaluationIds: [item.evaluationId],
          feedback: {
            ...owner,
            id,
            runId: item.runId,
            rating,
            ...(note === undefined ? {} : { comment: redactor ? redactor.redact(note) : note }),
            tags: [REVIEW_TAG],
            createdBy: FEEDBACK_ID.test(reviewer.id) ? reviewer.id : `reviewer_${canonicalDigest([reviewer.id])}`,
            metadata: { reviewId, reviewer },
            signal,
          },
        }).catch(async (error: unknown) => {
          // Of two processes at once, a SQL store refuses one with its driver's own error.
          const duplicate =
            (isRecord(error) && error.code === "ERR_PRISM_RUN_FEEDBACK_DUPLICATE") ||
            (await hasLabel(owner, id, item.runId).catch(() => false));
          if (!duplicate) throw error;
          // The first call may have stopped between the label and the queue row.
          await settle();
          throw fail("this reviewer has already labeled the review", error);
        });
        await settle();
        return stored;
      } finally {
        storing.delete(id);
      }
    },

    async pending(ownership, query = {}) {
      const owner = reviewOwner(ownership);
      const page = await checkpoints.listCheckpoints({
        ...owner,
        namespace: NAMESPACE,
        keyPrefix: rowKey(owner, ""),
        category: "pending",
        limit: query.limit ?? DEFAULT_EVALUATION_PAGE_SIZE,
        cursor: query.cursor,
        signal: query.signal,
      });
      return {
        items: page.items.filter((row) => exactOwnershipMatches(owner, row)).map((row) => row.value as ReviewItem),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    },
  };
}

function fail(message: string, cause?: unknown): EvalError {
  return new EvalError(message, "ERR_PRISM_EVAL_REVIEW", cause === undefined ? undefined : { cause });
}

const rowKey = (owner: OwnershipScope, reviewId: string) => `${ownerDigest(owner)}/${reviewId}`;

/** The owner fields alone. Feedback needs a tenant and an account or user, so a sample without them could never be labeled. */
function reviewOwner(ownership: OwnershipScope): OwnershipScope {
  const { tenantId, accountId, userId } = ownership;
  const blank = [tenantId, accountId, userId].some((part) => part !== undefined && !part.trim());
  if (blank || tenantId === undefined || (accountId === undefined && userId === undefined)) {
    throw fail("review ownership needs a tenantId and an accountId or userId");
  }
  return ownerOf(ownership);
}

function assertSampleInput({ scorerId, strategy, size, seed, maxScore }: ReviewSampleInput): void {
  if (!scorerId.trim()) throw fail("scorerId must not be empty");
  if (!Object.hasOwn(strategies, strategy)) throw fail("strategy must be low_score, judge_disagreement or random");
  if (!Number.isSafeInteger(size) || size < 1) throw fail("size must be a positive integer");
  if (!Number.isSafeInteger(seed)) throw fail("seed must be a safe integer");
  if (maxScore !== undefined) assertFiniteUnitInterval(maxScore, "maxScore");
}

function assertLabelInput({ rating, reviewer }: ReviewLabelInput): void {
  if (!(rating >= -1 && rating <= 1)) throw fail("rating must be a number in [-1, 1]");
  if (!reviewer.kind?.trim() || !reviewer.id?.trim()) throw fail("reviewer needs a kind and an id");
}
