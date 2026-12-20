import { it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  type EvaluationRecord,
  type ProductionPersistenceStore,
  providerDone,
  providerTextDelta,
  type RunFeedbackRecord,
  type RunFeedbackStore,
  type RunResult,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import {
  calibrateJudge,
  createPairwiseJudge,
  defineDataset,
  labeledItemsFromFeedback,
  runExperiment,
  type Scorer,
  scoreRun,
} from "../index.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Scorers that each wait `ms` and record how many scorers were in flight at once. */
function slowScorers(count: number, ms: (index: number) => number) {
  const meter = { inFlight: 0, max: 0, finished: [] as string[] };
  const scorers: Scorer[] = Array.from({ length: count }, (_, index) => ({
    id: `s${index}`,
    async score() {
      meter.max = Math.max(meter.max, ++meter.inFlight);
      await delay(ms(index));
      meter.inFlight--;
      meter.finished.push(`s${index}`);
      return { score: index / count };
    },
  }));
  return { scorers, meter };
}

const result: RunResult = { sessionId: "s", runId: "r", status: "completed", text: "answer", content: [], messages: [] };

async function answeringAgent() {
  return createAgent({
    model: { provider: "mock", model: "agent" },
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
  });
}

it("scorers_run_concurrently_up_to_the_bound", async () => {
  const agent = await answeringAgent();
  try {
    const dataset = defineDataset({ id: "d", items: [{ id: "i", input: "q" }] });
    const parallel = slowScorers(6, () => 60);
    const started = performance.now();
    const report = await runExperiment({ agent, dataset, scorers: parallel.scorers });
    const elapsed = performance.now() - started;
    assert.equal(report.evaluations.length, 6);
    assert.equal(parallel.meter.max, 4, "default scorerConcurrency is 4");
    // Two waves of 60 ms, not six.
    assert.ok(elapsed < 6 * 60 - 60, `elapsed ${elapsed} ms`);

    const serial = slowScorers(3, () => 5);
    await runExperiment({ agent, dataset, scorers: serial.scorers, scorerConcurrency: 1 });
    assert.equal(serial.meter.max, 1);

    const wide = slowScorers(3, () => 5);
    await scoreRun({ result, scorers: wide.scorers, scorerConcurrency: 8 });
    assert.equal(wide.meter.max, 3);

    for (const scorerConcurrency of [0, 1.5]) {
      await assert.rejects(runExperiment({ agent, dataset, scorers: serial.scorers, scorerConcurrency }), {
        code: "ERR_PRISM_EVAL_BOUNDS",
        message: "scorerConcurrency must be an integer >= 1",
      });
    }
  } finally {
    await agent.dispose();
  }
});

it("pairwise_orders_run_concurrently", async () => {
  const meter = { inFlight: 0, max: 0 };
  const judge = await createAgent({
    model: { provider: "judge", model: "judge" },
    packages: [
      providerPackage("test-slow-judge", [
        {
          id: "judge",
          async *generate(request) {
            meter.max = Math.max(meter.max, ++meter.inFlight);
            await delay(40);
            meter.inFlight--;
            // Always prefer the "left answer", whichever position it holds.
            const forward = JSON.stringify(request.messages).includes('\\"A\\":\\"left answer\\"');
            yield providerTextDelta(JSON.stringify({ reasoning: "Compare", winner: forward ? "A" : "B" }));
            yield providerDone();
          },
        },
      ]),
    ],
  });
  try {
    const scorer = createPairwiseJudge({
      agent: judge,
      rubric: { id: "pair", version: "1", criteria: "Better answer" },
      judgedModels: { left: { provider: "mock", model: "a" }, right: { provider: "mock", model: "b" } },
    });
    const output = await scorer.score({
      item: { id: "i", input: "q" },
      left: { name: "a", result: { ...result, text: "left answer" } },
      right: { name: "b", result: { ...result, text: "right answer" } },
    });
    assert.equal(output.preference, "left");
    assert.equal(output.metadata?.positionInconsistent, false);
    assert.equal(meter.max, 2, "both orders are in flight together");
  } finally {
    await judge.dispose();
  }
});

it("report_order_is_unchanged", async () => {
  const agent = await answeringAgent();
  const appended: string[] = [];
  const store = { append: async (record: EvaluationRecord) => void appended.push(record.scorerId) };
  try {
    // The first scorer finishes last; records still follow scorer order.
    const { scorers, meter } = slowScorers(4, (index) => 40 - index * 10);
    const report = await runExperiment({
      agent,
      dataset: defineDataset({
        id: "d",
        items: [
          { id: "a", input: "q" },
          { id: "b", input: "q" },
        ],
      }),
      scorers,
      store: store as never,
      trials: 2,
    });
    assert.deepEqual(meter.finished.slice(0, 4), ["s3", "s2", "s1", "s0"]);
    const order = ["s0", "s1", "s2", "s3"];
    assert.deepEqual(
      report.evaluations.map((record) => record.scorerId),
      [...order, ...order, ...order, ...order],
    );
    assert.deepEqual(
      report.items.map((item) => item.item.id),
      ["a", "b"],
    );
    assert.deepEqual(
      appended,
      report.evaluations.map((record) => record.scorerId),
    );
    assert.deepEqual(
      report.evaluations.map((record) => record.metadata?.trialIndex),
      [0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1],
    );
  } finally {
    await agent.dispose();
  }
});

it("calibration_resolves_traces_per_page", async () => {
  const ownership = { tenantId: "t", userId: "u" };
  const feedback = (id: string, sessionId: string, runId: string): RunFeedbackRecord => ({
    id,
    sessionId,
    runId,
    ...ownership,
    rating: 1,
    tags: [],
    scorerIds: [],
    evaluationIds: [],
    createdAt: "2026-01-01",
  });
  const records = [feedback("f1", "s1", "r1"), feedback("f2", "s1", "r2"), feedback("f3", "s2", "r3")];
  const calls: { kind: string; query: Record<string, unknown> }[] = [];
  const run = (sessionId: string, id: string) => ({ id, sessionId, status: "succeeded", startedAt: "2026-01-01", ...ownership });
  const persistence = {
    queryRuns: async (query: Record<string, unknown>) => {
      calls.push({ kind: "runs", query });
      return { items: query.sessionId === "s1" ? [run("s1", "r1"), run("s1", "r2")] : [run("s2", "r3")] };
    },
    queryEvents: async (query: Record<string, unknown>) => {
      calls.push({ kind: "events", query });
      return {
        items: ["user", "assistant"].map((role, i) => ({
          id: `${query.runId}-${i}`,
          sessionId: query.sessionId,
          runId: query.runId,
          ...ownership,
          type: "message.completed",
          timestamp: "2026-01-01",
          event: {
            type: "message.completed",
            sessionId: query.sessionId,
            runId: query.runId,
            message: { role, content: [{ type: "text", text: `${role} ${query.runId}` }] },
          },
        })),
      };
    },
    queryToolCalls: async (query: Record<string, unknown>) => {
      calls.push({ kind: "toolCalls", query });
      return { items: [] };
    },
    queryUsage: async (query: Record<string, unknown>) => {
      calls.push({ kind: "usage", query });
      return { items: [] };
    },
  } as unknown as ProductionPersistenceStore;
  const feedbackStore = { query: async () => ({ items: records }) } as unknown as RunFeedbackStore;

  const loaded = await labeledItemsFromFeedback({ feedbackStore, persistence, ownership });
  assert.deepEqual(
    loaded.map((row) => [row.item.id, row.result.runId, row.result.text]),
    [
      ["f1", "r1", "assistant r1"],
      ["f2", "r2", "assistant r2"],
      ["f3", "r3", "assistant r3"],
    ],
  );
  // One run read per session, one message read per run; no tool-call or usage reads.
  assert.deepEqual(
    calls
      .filter((call) => call.kind === "runs")
      .map((call) => call.query.sessionId)
      .sort(),
    ["s1", "s2"],
  );
  const events = calls.filter((call) => call.kind === "events");
  assert.deepEqual(events.map((call) => call.query.runId).sort(), ["r1", "r2", "r3"]);
  assert.ok(events.every((call) => call.query.type === "message.completed" && call.query.tenantId === "t"));
  assert.equal(calls.filter((call) => call.kind === "toolCalls" || call.kind === "usage").length, 0);

  // Calibration judging runs under the same bound and keeps item order.
  const meter = { inFlight: 0, max: 0 };
  const judge: Scorer = {
    id: "j",
    async score({ result: judged }) {
      meter.max = Math.max(meter.max, ++meter.inFlight);
      await delay(judged.runId === "r1" ? 30 : 5);
      meter.inFlight--;
      return { score: judged.runId === "r2" ? 0 : 1 };
    },
  };
  const report = await calibrateJudge({ judge, items: loaded, scorerConcurrency: 2 });
  assert.equal(meter.max, 2);
  assert.equal(report.n, 3);
  assert.deepEqual(report.confusion, {
    labels: [0, 1],
    counts: [
      [0, 0],
      [1, 2],
    ],
  });
});
