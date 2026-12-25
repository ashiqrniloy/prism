import { test } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, type EvaluationRecord, type ProductionPersistenceStore } from "@arnilo/prism";
import { createMemoryEvaluationStore, createMemoryRunFeedbackStore } from "@arnilo/prism-extensions/store-codecs";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { type CheckpointStore, createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { calibrateJudge, createReviewQueue, EvalError, labeledItemsFromFeedback } from "../index.js";

const ownership = { tenantId: "t1", userId: "u1" };
const other = { tenantId: "t2", userId: "u1" };
const ada = { kind: "user", id: "ada" };
const grace = { kind: "user", id: "grace" };

function record(index: number, fields: Partial<EvaluationRecord> = {}): EvaluationRecord {
  return {
    id: `e${index}`,
    scorerId: "helpfulness",
    status: "scored",
    score: index / 1000,
    sampled: true,
    sessionId: "s1",
    runId: `r${index}`,
    itemId: `i${index}`,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    ...ownership,
    ...fields,
  };
}

function setup(records: readonly EvaluationRecord[], checkpoints?: CheckpointStore) {
  const evaluations = createMemoryEvaluationStore(records);
  const feedback = createMemoryRunFeedbackStore({
    resolveRun: ({ runId, ownership: owner }) => ({ runId, sessionId: "s1", ...owner }),
  });
  return { evaluations, feedback, queue: createReviewQueue({ evaluations, feedback, ...(checkpoints ? { checkpoints } : {}) }) };
}

const sampleInput = { scorerId: "helpfulness", strategy: "low_score", size: 2, seed: 7, ownership } as const;
const isReviewError = (error: unknown) => error instanceof EvalError && error.code === "ERR_PRISM_EVAL_REVIEW";
const ids = (items: readonly { readonly evaluationId: string }[]) => items.map((item) => item.evaluationId);

test("low_score_sampling_returns_unlabeled_low_records", async () => {
  // The low scores sit on the last evaluation page, so one page is not enough.
  const records = Array.from({ length: 250 }, (_, index) => record(index, { score: (249 - index) / 250, reason: `because ${index}` }));
  const { queue } = setup([
    ...records,
    record(900, { score: undefined, status: "failed" }),
    record(901, { score: 0, scorerId: "tone" }),
    record(902, { score: 0, runId: undefined }),
  ]);
  const first = await queue.sample(sampleInput);
  assert.deepEqual(ids(first), ["e249", "e248"]);
  assert.deepEqual(
    { ...first[0], reviewId: "x" },
    { reviewId: "x", evaluationId: "e249", runId: "r249", itemId: "i249", score: 0, reason: "because 249" },
  );
  assert.deepEqual(await queue.sample(sampleInput), first, "sampling again before a label gives the same items");

  await queue.label({ reviewId: first[0]?.reviewId, rating: -1, reviewer: ada, ownership });
  assert.deepEqual(ids(await queue.sample(sampleInput)), ["e248", "e247"]);
  assert.deepEqual(ids(await queue.sample({ ...sampleInput, size: 50, maxScore: 2 / 250 })), ["e248", "e247"]);
});

test("random_sampling_is_seeded", async () => {
  const records = Array.from({ length: 200 }, (_, index) => record(index));
  const draw = async (seed: number) => ids(await setup(records).queue.sample({ ...sampleInput, strategy: "random", size: 20, seed }));
  assert.deepEqual(await draw(7), await draw(7));
  assert.notDeepEqual(await draw(7), await draw(8));
  assert.equal(new Set(await draw(7)).size, 20);
});

test("disagreement_sampling_returns_split_panel_records", async () => {
  const panel = (labels: readonly (string | null)[], evaluatorKind = "panel") => ({ metadata: { evaluatorKind, labels } });
  const scores = (values: readonly (number | undefined)[]) => ({
    metadata: { evaluatorKind: "panel", labels: values.map(() => null), judges: values.map((score) => ({ score })) },
  });
  const { queue } = setup([
    record(1, panel(["yes", "yes", "yes"])),
    record(2, panel(["yes", "no", "yes"])),
    record(3, panel(["yes", null, "yes"])),
    record(4, panel(["a", "b"], "rubric")),
    record(5),
    record(6, panel(["no", null, "yes"])),
    // A mean panel's judges give scores and no labels.
    record(7, scores([0, 1, 1])),
    record(8, scores([0.5, 0.5, undefined])),
  ]);
  const items = await queue.sample({ ...sampleInput, strategy: "judge_disagreement", size: 10 });
  assert.deepEqual(ids(items).sort(), ["e2", "e6", "e7"]);
});

test("label_writes_review_feedback_with_the_reviewer", async () => {
  const { evaluations, feedback } = setup([record(1)]);
  const queue = createReviewQueue({ evaluations, feedback, redactor: createSecretRedactor(["hunter2"]) });
  const [item] = await queue.sample(sampleInput);
  const stored = await queue.label({ reviewId: item?.reviewId, rating: 0.5, note: "key hunter2 leaked", reviewer: ada, ownership });
  assert.equal(stored.createdBy, "ada");
  assert.equal(stored.rating, 0.5);
  assert.equal(stored.runId, "r1");
  assert.deepEqual(stored.tags, ["review"]);
  assert.deepEqual(stored.evaluationIds, ["e1"]);
  assert.deepEqual(stored.scorerIds, ["helpfulness"]);
  assert.deepEqual(stored.metadata?.reviewer, ada);
  assert.ok(!JSON.stringify(stored).includes("hunter2"));
  assert.deepEqual((await feedback.query({ ...ownership, tag: "review" })).items, [stored]);
  assert.deepEqual((await queue.pending(ownership)).items, []);

  // An id the feedback store refuses is hashed; the original stays readable in the metadata.
  const mail = { kind: "user", id: "ada@example.com" };
  const hashed = await queue.label({ reviewId: item?.reviewId, rating: 1, reviewer: mail, ownership });
  assert.match(hashed.createdBy ?? "", /^reviewer_[0-9a-f]{64}$/);
  assert.deepEqual(hashed.metadata?.reviewer, mail);
});

test("duplicate_label_by_same_reviewer_is_refused", async () => {
  const { feedback, queue } = setup([record(1)]);
  const [item] = await queue.sample(sampleInput);
  const label = { reviewId: item?.reviewId, rating: 1, ownership };
  await queue.label({ ...label, reviewer: ada });
  await assert.rejects(queue.label({ ...label, rating: -1, reviewer: ada }), isReviewError);
  await queue.label({ ...label, reviewer: grace });
  await queue.label({ ...label, reviewer: { kind: "service", id: "ada" } });
  assert.deepEqual(
    (await feedback.query(ownership)).items.map((row) => row.rating),
    [1, 1, 1],
  );
});

test("racing_reviewers_and_a_crash_before_the_state_change_settle_the_item", async () => {
  const checkpoints = createMemoryCheckpointStore();
  const { evaluations, feedback, queue } = setup([record(1), record(2)], checkpoints);
  const [first, second] = await queue.sample(sampleInput);
  await Promise.all([ada, grace].map((reviewer) => queue.label({ reviewId: first?.reviewId, rating: 1, reviewer, ownership })));
  assert.deepEqual(ids((await queue.pending(ownership)).items), [second?.evaluationId]);

  const broken = createReviewQueue({
    evaluations,
    feedback,
    checkpoints: { ...checkpoints, saveCheckpoint: () => Promise.reject(new Error("store down")) },
  });
  const label = { reviewId: second?.reviewId, rating: 1, reviewer: ada, ownership };
  await assert.rejects(broken.label(label), /store down/);
  assert.equal((await queue.pending(ownership)).items.length, 1);
  await assert.rejects(queue.label(label), isReviewError, "the label was stored, so the retry is a duplicate");
  assert.deepEqual((await queue.pending(ownership)).items, []);
  assert.equal((await feedback.query({ ...ownership, evaluationId: second?.evaluationId })).items.length, 1);
});

test("an_item_whose_label_was_deleted_is_pending_again", async () => {
  const { feedback, queue } = setup([record(1)]);
  const [item] = await queue.sample(sampleInput);
  const stored = await queue.label({ reviewId: item?.reviewId, rating: 1, reviewer: ada, ownership });
  assert.deepEqual(await queue.sample(sampleInput), []);
  await feedback.delete({ id: stored.id, ...ownership });
  assert.deepEqual(await queue.sample(sampleInput), [item!]);
  assert.equal((await queue.pending(ownership)).items.length, 1);
});

test("queue_state_is_shared_through_checkpoints_and_holds_no_text", async () => {
  const checkpoints = createMemoryCheckpointStore();
  const { evaluations, feedback, queue } = setup(
    [1, 2, 3].map((index) => record(index, { reason: "PRIVATE REASON" })),
    checkpoints,
  );
  const items = await queue.sample({ ...sampleInput, size: 3 });
  assert.equal(items[0]?.reason, "PRIVATE REASON");
  assert.ok(!JSON.stringify(await checkpoints.listCheckpoints()).includes("PRIVATE REASON"));

  const elsewhere = createReviewQueue({ evaluations, feedback, checkpoints });
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await elsewhere.pending(ownership, { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
    assert.ok(page.items.length <= 2);
    seen.push(...ids(page.items));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.deepEqual(seen.sort(), ["e1", "e2", "e3"]);
  await elsewhere.label({ reviewId: items[0]?.reviewId, rating: 1, reviewer: ada, ownership });
  assert.equal((await queue.pending(ownership)).items.length, 2);
});

test("calibrate_judge_uses_review_labels", async () => {
  const { feedback, queue } = setup([record(1), record(2)]);
  const items = await queue.sample(sampleInput);
  for (const [index, item] of items.entries()) {
    await queue.label({ reviewId: item.reviewId, rating: index === 0 ? -1 : 1, reviewer: ada, ownership });
  }
  const persistence = {
    queryRuns: async () => ({
      items: ["r1", "r2"].map((id) => ({ id, sessionId: "s1", status: "succeeded", startedAt: "", ...ownership })),
    }),
    queryEvents: async ({ runId }: { runId: string }) => ({
      items: [
        {
          sessionId: "s1",
          runId,
          ...ownership,
          event: {
            type: "message.completed",
            sessionId: "s1",
            runId,
            message: { role: "assistant", content: [{ type: "text", text: runId }] },
          },
        },
      ],
    }),
  } as unknown as ProductionPersistenceStore;
  const labeled = await labeledItemsFromFeedback({
    feedbackStore: feedback,
    persistence,
    ownership,
    query: { tag: "review", scorerId: "helpfulness" },
  });
  const report = await calibrateJudge({
    judge: { id: "helpfulness", score: ({ result }) => ({ score: result.text === "r1" ? 0 : 1 }) },
    items: labeled,
  });
  assert.equal(report.n, 2);
  assert.equal(report.cohensKappa, 1);
});

test("other_owners_records_are_never_sampled", async () => {
  const checkpoints = createMemoryCheckpointStore();
  const records = [record(1, { score: 0.9 }), record(2, { score: 0, ...other }), record(3, { score: 0, accountId: "a1" })];
  const { evaluations, feedback, queue } = setup(records, checkpoints);
  // A store that ignores the owner filter must not widen the sample either.
  const leaky = createReviewQueue({ evaluations: { ...evaluations, query: async () => ({ items: records }) }, feedback, checkpoints });
  for (const candidate of [queue, leaky]) assert.deepEqual(ids(await candidate.sample({ ...sampleInput, size: 10 })), ["e1"]);

  const [item] = (await queue.pending(ownership)).items;
  assert.deepEqual((await queue.pending(other)).items, []);
  await assert.rejects(queue.label({ reviewId: item?.reviewId, rating: 1, reviewer: ada, ownership: other }), isReviewError);
  assert.equal((await feedback.query(ownership)).items.length, 0);
});

test("the_host_size_is_the_only_cap", async () => {
  const { queue } = setup(Array.from({ length: 1_200 }, (_, index) => record(index, { score: index / 1_200 })));
  assert.equal((await queue.sample({ ...sampleInput, size: 1_100 })).length, 1_100);
});

test("invalid_review_input_is_refused", async () => {
  const { queue } = setup(Array.from({ length: 150 }, (_, index) => record(index)));
  for (const bad of [
    { size: 0 },
    { size: 1.5 },
    { size: Number.POSITIVE_INFINITY },
    { seed: 0.5 },
    { strategy: "worst" as never },
    { scorerId: " " },
    { ownership: {} },
    { ownership: { tenantId: "t1" } },
  ]) {
    await assert.rejects(queue.sample({ ...sampleInput, ...bad }), isReviewError, JSON.stringify(bad));
  }
  await assert.rejects(queue.sample({ ...sampleInput, maxScore: 2 }), EvalError);
  await assert.rejects(queue.sample({ ...sampleInput, maxPages: 1 }), /page limit/, "a partial scan is never sampled");
  const [item] = await queue.sample(sampleInput);
  const label = { reviewId: item?.reviewId, rating: 1, reviewer: ada, ownership };
  for (const bad of [
    { rating: 2 },
    { rating: undefined as never },
    { reviewer: { kind: "user", id: "" } },
    { reviewId: "review_missing" },
  ]) {
    await assert.rejects(queue.label({ ...label, ...bad }), isReviewError, JSON.stringify(bad));
  }
});

test("two_labels_at_once_by_one_reviewer_keep_the_first", async () => {
  const persistence = createSqlitePersistence({ filename: ":memory:" });
  try {
    await persistence.appendRun({ id: "r1", sessionId: "s1", startedAt: "2026-01-01T00:00:00Z", ...ownership });
    await persistence.evaluations.append(record(1));
    const memory = setup([record(1)]);
    const { evaluations, feedback } = persistence;
    const checkpoints = createMemoryCheckpointStore();
    const queues = [1, 2].map(() => createReviewQueue({ evaluations, feedback, checkpoints }));
    for (const [store, first, second] of [
      [memory.feedback, memory.queue, memory.queue],
      [feedback, queues[0], queues[0]],
      // Two processes: only the store sees both, and its unique key refuses one.
      [feedback, queues[0], queues[1]],
    ] as const) {
      const [item] = (await first?.sample(sampleInput)) ?? [];
      const label = { reviewId: item?.reviewId, reviewer: ada, ownership };
      const [kept, refused] = await Promise.allSettled([first?.label({ ...label, rating: 1 }), second?.label({ ...label, rating: -1 })]);
      assert.equal(kept.status, "fulfilled");
      assert.ok(refused.status === "rejected" && isReviewError(refused.reason), "the second label is a review error");
      const stored = (await store.query(ownership)).items;
      assert.deepEqual(
        stored.map((row) => row.rating),
        [1],
      );
      assert.equal((await first?.pending(ownership))?.items.length, 0);
      for (const { id } of stored) await store.delete({ id, ...ownership });
    }
  } finally {
    await persistence.close();
  }
});
