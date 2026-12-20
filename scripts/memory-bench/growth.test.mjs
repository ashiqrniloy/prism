import { test } from "bun:test";
import assert from "node:assert/strict";
import { renderGrowthArmsMarkdown, renderGrowthMarkdown, runGrowth, runGrowthArms } from "./growth.mjs";

function syntheticRow(sessions = 36) {
  return {
    id: "monthly",
    question: "What did we decide about the monthly release?",
    answerSessionIds: [],
    sessions: Array.from({ length: sessions }, (_, index) => ({
      id: `raw-${index}`,
      date: `2025-${String((index % 12) + 1).padStart(2, "0")}-01T00:00:00.000Z`,
      messages: [
        {
          id: `raw-${index}:u`,
          role: "user",
          text: `unique${index}alpha unique${index}bravo unique${index}charlie unique${index}delta unique${index}echo unique${index}foxtrot`,
        },
        { id: `raw-${index}:a`, role: "assistant", text: `recorded unique${index}answer` },
      ],
    })),
  };
}

test("growth_month12_criterion_evaluated", async () => {
  const report = await runGrowth({ rows: [syntheticRow()], maxQuestions: 1, hotTokens: 100, source: "test-fixture" });
  assert.equal(report.modelCalls, 0);
  assert.equal(report.exchanges, 36);
  assert.deepEqual(Object.keys(report.snapshots).map(Number), [1, 6, 12]);
  assert.equal(report.snapshots[1].accuracy, 1, "month-1 content is active at month 1");
  assert.ok(report.snapshots[6].archived + report.snapshots[6].demoted > 0, "maintenance acted by month 6");
  assert.ok(report.snapshots[12].archived + report.snapshots[12].demoted > 0, "maintenance acted by month 12");
  assert.ok(report.criterion.pass, "month-12 accuracy stays within 3 points of month 1");
  assert.ok(report.snapshots[12].accuracy >= report.snapshots[1].accuracy - 0.03);
  assert.equal(report.snapshots[12].archivedInclusiveAccuracy, 1, "the demoted month-1 exchanges remain searchable");
  assert.match(renderGrowthMarkdown(report), /Criterion.*PASS/);
});

test("growth_sleep_arm_reports_retrieval_and_bytes", async () => {
  const report = await runGrowthArms({ rows: [syntheticRow()], maxQuestions: 1, hotTokens: 100, source: "test-fixture" });
  assert.deepEqual(Object.keys(report.arms), ["base", "sleep"]);
  const { base, sleep } = report.arms;
  // The same stream and questions in both arms.
  assert.equal(base.exchanges, sleep.exchanges);
  assert.equal(base.questions, sleep.questions);
  // The sleep arm slept every night it wrote (36 sessions, one a night here) and its forget job acted.
  assert.equal(sleep.sleep.sleeps, 36);
  assert.ok(sleep.sleep.forget.archived + sleep.sleep.forget.evicted > 0, "nightly forget acted");
  // An exchange-only stream gives the model jobs nothing to read: no call.
  assert.equal(sleep.modelCalls, 0);
  for (const arm of [base, sleep])
    for (const month of [1, 6, 12]) {
      const snapshot = arm.snapshots[month];
      assert.ok(snapshot.storeBytes > 0, "store bytes are reported");
      assert.equal(typeof snapshot.retrieval.candidateRecall32, "number", "retrieval-bench candidate recall@32");
      assert.equal(typeof snapshot.retrieval.allRequired, "number", "retrieval-bench all-required coverage");
    }
  // Forgetting archives; it never deletes: month 12 holds every exchange in both arms.
  for (const arm of [base, sleep]) {
    const { notes } = arm.snapshots[12];
    assert.equal(notes.active + notes.archived + notes.other, 36);
  }
  assert.equal(sleep.snapshots[1].retrieval.candidateRecall32, 1, "the month-1 exchange is a candidate at month 1");
  assert.equal(typeof report.month12.deltaPoints.candidateRecall32, "number");
  assert.ok(report.month12.storeBytesRatio > 0);
  assert.match(renderGrowthArmsMarkdown(report), /Candidate recall@32/);
});
