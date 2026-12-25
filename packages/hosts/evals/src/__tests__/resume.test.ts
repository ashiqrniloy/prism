import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  createAgent,
  type EvaluationRecord,
  type ProviderEvent,
  providerDone,
  providerTextDelta,
  providerUsage,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createMemoryExperimentReportStore } from "@arnilo/prism-extensions/store-codecs";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { type CheckpointStore, createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { defineDataset } from "../dataset.js";
import { runExperiment } from "../experiment.js";
import { formatEvaluationReport } from "../format.js";
import { defineScorer } from "../scorer.js";
import { thresholdResult } from "../threshold.js";
import type { DatasetItem, ExperimentReport, RunExperimentOptions } from "../types.js";
import { createUserSimulator } from "../user-simulator.js";

const OWNER = { tenantId: "tenant", userId: "user" };
const REPLY: readonly ProviderEvent[] = [
  providerTextDelta("transcript-marker"),
  providerUsage({ inputTokens: 3, outputTokens: 2, totalTokens: 5, cost: 0.25, currency: "USD" }),
  providerDone(),
];

/** An agent factory and the count of requests its model answered. */
function countingAgent(script: readonly (readonly ProviderEvent[])[] = [REPLY]) {
  const state = { calls: 0 };
  const agent = (): Promise<Agent> =>
    createAgent({
      model: { provider: "mock", model: "target" },
      packages: [mockProvider(script, { onRequest: () => void state.calls++ })],
    });
  return { agent, state };
}

/** A factory whose agents take their answers from one script, in request order. */
function sharedScript(script: readonly (readonly ProviderEvent[])[]): () => Promise<Agent> {
  let next = 0;
  return () => countingAgent([script[next++] ?? REPLY]).agent();
}

const ids = (count: number): DatasetItem[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `group/${index}`,
    input: `input-marker ${index}`,
    tags: [index % 2 ? "odd" : "even"],
  }));
const dataset = defineDataset({ id: "nightly", items: ids(5) });

/** Deterministic, varied over items, below the threshold for some. */
const quality = defineScorer({
  id: "quality",
  passThreshold: 0.5,
  score: ({ item }) => ({ score: (Number(item?.id.split("/")[1]) % 3) / 2, reason: "judged" }),
});
const passes = defineScorer({ id: "passes", score: () => ({ score: 1 }) });

type Overrides = Partial<RunExperimentOptions<unknown, unknown>>;
const options = (checkpoints: CheckpointStore | undefined, agent: () => Promise<Agent>, overrides: Overrides = {}) => ({
  agent,
  dataset,
  scorers: [quality, passes],
  trials: 2,
  seed: 11,
  experimentId: "nightly-1",
  ownership: OWNER,
  checkpoints,
  ...overrides,
});

/** Run until `trials` trials have scored, then abort: the caller's process going away mid-experiment. */
async function interrupt(checkpoints: CheckpointStore, trials: number, overrides: Overrides = {}, target = countingAgent()) {
  const controller = new AbortController();
  const { agent, state } = target;
  let started = 0;
  const report = await runExperiment(
    options(
      checkpoints,
      () => {
        if (++started > trials) controller.abort(new Error("stop"));
        return agent();
      },
      { ...overrides, signal: controller.signal },
    ),
  );
  assert.equal(report.status, "aborted");
  return { report, calls: state.calls };
}

/** What two runs of one experiment must agree on: everything but generated ids, times and transcripts. */
function comparable(report: ExperimentReport) {
  const evaluation = ({ id, sessionId, runId, traceId, createdAt, ...rest }: EvaluationRecord) => rest;
  assert.ok(report.aggregate.cost);
  const { durationMs, meanPerItem, ...cost } = report.aggregate.cost;
  const { durationMs: _mean, ...perItem } = meanPerItem;
  return JSON.parse(
    JSON.stringify({
      ...report,
      aggregate: { ...report.aggregate, cost: { ...cost, meanPerItem: perItem } },
      evaluations: report.evaluations.map(evaluation),
      items: report.items.map((item) => ({
        item: item.item,
        error: item.error,
        status: item.result?.status,
        usage: item.result?.usage,
        evaluations: item.evaluations.map(evaluation),
        trials: item.trials.map(({ durationMs: _duration, ...trial }) => trial),
      })),
    }),
  );
}

async function rows(store: CheckpointStore) {
  return (await store.listCheckpoints({ namespace: "prism.eval", limit: 500 })).items;
}

const stores: readonly (readonly [string, () => { store: CheckpointStore; close(): unknown }])[] = [
  ["memory", () => ({ store: createMemoryCheckpointStore(), close() {} })],
  [
    "sqlite",
    () => {
      const persistence = createSqlitePersistence({ filename: ":memory:" });
      return { store: persistence.checkpoints, close: () => persistence.close() };
    },
  ],
];

for (const [name, open] of stores) {
  describe(`resume on the ${name} checkpoint store`, () => {
    const withStore = (id: string, body: (store: CheckpointStore) => Promise<void>) =>
      test(id, async () => {
        const { store, close } = open();
        try {
          await body(store);
        } finally {
          await close();
        }
      });

    withStore("crashed_experiment_resumes_and_skips_finished_trials", async (store) => {
      const first = await interrupt(store, 5);
      assert.equal(first.calls, 5);
      assert.equal((await rows(store)).length, 5);
      const { agent, state } = countingAgent();
      const report = await runExperiment(options(store, agent));
      assert.equal(state.calls, 5, "10 trials, 5 of them already saved");
      assert.equal(report.status, "succeeded");
      assert.equal(report.evaluations.length, 20);
      // A finished experiment resumes to the same report without a model call.
      const again = await runExperiment(options(store, agent));
      assert.equal(state.calls, 5);
      assert.deepEqual(comparable(again), comparable(report));
    });

    withStore("resumed_report_equals_uninterrupted_report", async (store) => {
      await interrupt(store, 5);
      const { agent, state } = countingAgent();
      const resumed = await runExperiment(options(store, agent));
      assert.equal(state.calls, 5);
      const uninterrupted = await runExperiment(options(undefined, countingAgent().agent));
      assert.deepEqual(comparable(resumed), comparable(uninterrupted));
      assert.equal(resumed.aggregate.cost?.costComplete, true);
      assert.equal(resumed.aggregate.cost?.cost, 2.5);
      assert.equal(resumed.trials?.sampleCount, 10);
      assert.equal(resumed.aggregate.failedItemCount, 0);
    });

    withStore("resumed_report_gives_the_same_gates_and_junit", async (store) => {
      // Request 5 is the first trial of group/2: a provider error. The scorer breaks on group/1.
      const failure: readonly ProviderEvent[] = [{ type: "error", error: { message: "provider down" } }];
      const script = [REPLY, REPLY, REPLY, REPLY, failure, ...Array.from({ length: 5 }, () => REPLY)];
      const fragile = defineScorer({
        id: "fragile",
        score: ({ item }) => {
          if (item?.id === "group/1") throw new Error("judge down");
          return { score: 1 };
        },
      });
      const overrides: Overrides = { scorers: [quality, fragile] };
      const uninterrupted = await runExperiment(options(undefined, sharedScript(script), overrides));
      // Stops inside group/2, after its failed first trial.
      const first = await interrupt(store, 5, overrides, { agent: sharedScript(script), state: { calls: 0 } });
      assert.equal(first.report.items[2]?.trials[0]?.status, "failed");
      const { agent, state } = countingAgent();
      const resumed = await runExperiment(options(store, agent, overrides));
      assert.equal(state.calls, 5);

      const better = defineScorer({ id: "quality", passThreshold: 0.5, score: () => ({ score: 1 }) });
      const baseline = await runExperiment(options(undefined, countingAgent().agent, { scorers: [better] }));
      const gatesOf = (report: ExperimentReport) =>
        thresholdResult(report, {
          minimumByScorer: { quality: 0.9, fragile: 1 },
          minimumPassHatK: { quality: { k: 2, minimum: 0.9 } },
          minimumLowerBound: { quality: 0.5 },
          maximumRegression: { baseline, scorers: ["quality"] },
          maximumTotalCost: { amount: 100, currency: "USD" },
          maximumCostRegression: { baseline, ratio: 2 },
          maximumP95DurationMs: 600_000,
        });
      const gates = gatesOf(uninterrupted);
      assert.deepEqual(
        gates.gates.filter((gate) => !gate.passed).map((gate) => gate.gate),
        ["maximumFailures", "minimumByScorer", "minimumPassHatK", "minimumLowerBound", "maximumTotalCost", "maximumCostRegression"],
      );
      assert.deepEqual(gatesOf(resumed), gates);

      // Measured run times differ between any two runs.
      const junit = (report: ExperimentReport) =>
        formatEvaluationReport(report, "junit").replace(/time="[^"]*"|(?<=name="(?:durationMs|p95DurationMs)" )value="[^"]*"/g, "");
      assert.match(junit(uninterrupted), /<failure [\s\S]*<error [^>]*judge down/);
      assert.equal(junit(resumed), junit(uninterrupted));
    });

    withStore("another_owner_with_the_same_experiment_id_is_isolated", async (store) => {
      await interrupt(store, 5);
      const { agent, state } = countingAgent();
      await runExperiment(options(store, agent, { ownership: { tenantId: "tenant", userId: "other" } }));
      assert.equal(state.calls, 10);
      const unowned = countingAgent();
      await runExperiment(options(store, unowned.agent, { ownership: undefined }));
      assert.equal(unowned.state.calls, 10);
      const owner = countingAgent();
      await runExperiment(options(store, owner.agent));
      assert.equal(owner.state.calls, 5);
    });
  });
}

test("resume_reads_more_than_one_page", async () => {
  const store = createMemoryCheckpointStore({ maxPageSize: 3 });
  await interrupt(store, 8);
  const { agent, state } = countingAgent();
  await runExperiment(options(store, agent));
  assert.equal(state.calls, 2);
});

test("ids_with_separators_do_not_collide", async () => {
  const store = createMemoryCheckpointStore();
  const one = defineDataset({ id: "d", items: [{ id: "b/c", input: "x" }] });
  const two = defineDataset({ id: "d", items: [{ id: "c", input: "x" }] });
  const first = countingAgent();
  await runExperiment(options(store, first.agent, { dataset: one, experimentId: "a", trials: 1 }));
  const second = countingAgent();
  await runExperiment(options(store, second.agent, { dataset: two, experimentId: "a/b", trials: 1 }));
  assert.equal(second.state.calls, 1);
  assert.equal((await rows(store)).length, 2);
});

test("run_options_ownership_scopes_the_checkpoints", async () => {
  const store = createMemoryCheckpointStore();
  const { agent } = countingAgent();
  await runExperiment(options(store, agent, { ownership: undefined, runOptions: { ownership: OWNER } }));
  const saved = await rows(store);
  assert.equal(saved.length, 10);
  assert.ok(saved.every((row) => row.tenantId === "tenant" && row.userId === "user"));
});

test("changed_dataset_hash_refuses_resume", async () => {
  const store = createMemoryCheckpointStore();
  await interrupt(store, 3);
  const changed = defineDataset({ id: "nightly", items: [...ids(4), { id: "group/4", input: "changed" }] });
  const manifest = { runtimeRevision: "r1", datasetVersion: "1", model: "manifest-marker" };
  const cases: readonly (readonly [string, Overrides])[] = [
    ["datasetContentHash", { dataset: changed }],
    ["scorerIds", { scorers: [quality] }],
    ["invariantScorerIds", { scorers: [quality, { ...passes, invariant: true }] }],
    ["sampling", { sampling: { rate: 0.5 } }],
    ["trials", { trials: 3 }],
    ["seed", { seed: 12 }],
    ["seed", { seed: undefined }],
    ["manifest", { manifest }],
  ];
  for (const [field, overrides] of cases) {
    const { agent, state } = countingAgent();
    await assert.rejects(runExperiment(options(store, agent, overrides)), (error: Error & { code?: string }) => {
      assert.equal(error.code, "ERR_PRISM_EVAL_RESUME_MISMATCH");
      assert.match(error.message, new RegExp(`\\b${field}\\b`));
      assert.doesNotMatch(error.message, /manifest-marker/);
      return true;
    });
    assert.equal(state.calls, 0, `${field}: refused before any model call`);
  }
  // Scorer order is not part of the plan.
  await runExperiment(options(store, countingAgent().agent, { scorers: [passes, quality] }));
});

test("checkpoints_without_experiment_id_fail", async () => {
  const { agent, state } = countingAgent();
  await assert.rejects(runExperiment(options(createMemoryCheckpointStore(), agent, { experimentId: undefined })), {
    code: "ERR_PRISM_EVAL_EXPERIMENT",
  });
  assert.equal(state.calls, 0);
});

test("checkpoints_hold_no_transcript_and_no_secret", async () => {
  const store = createMemoryCheckpointStore();
  const { agent } = countingAgent([REPLY, REPLY, [{ type: "error", error: { message: "bad key sk-secret-value" } }]]);
  const shared = await agent();
  const simulator = await countingAgent([[providerTextDelta("user-marker"), providerDone()]]).agent();
  await runExperiment(
    options(store, async () => shared, {
      disposeFactoryAgents: false,
      secrets: ["sk-secret-value"],
      trials: 1,
      dataset: defineDataset<unknown>({
        id: "content",
        items: [
          { id: "plain", input: "input-marker" },
          {
            id: "simulated",
            input: {
              kind: "scenario",
              maxTurns: 1,
              user: createUserSimulator({ agent: simulator, persona: "p", goal: "goal-marker" }),
            },
          },
          { id: "failing", input: "input-marker" },
        ],
      }),
    }),
  );
  await shared.dispose();
  await simulator.dispose();
  const saved = await rows(store);
  assert.equal(saved.length, 3);
  const text = JSON.stringify(saved);
  assert.doesNotMatch(text, /transcript-marker|input-marker|goal-marker|user-marker|sk-secret-value/);
  assert.match(text, /REDACTED/, "the failed trial keeps its redacted error");
});

test("aborted_run_is_not_stored_and_the_resumed_report_is_stored_once", async () => {
  const store = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  await interrupt(store, 3, { experimentStore });
  const stored = async () => (await experimentStore.query({ ...OWNER, id: "nightly-1" })).items.length;
  assert.equal(await stored(), 0);
  await runExperiment(options(store, countingAgent().agent, { experimentStore }));
  assert.equal(await stored(), 1);
  await runExperiment(options(store, countingAgent().agent, { experimentStore }));
  assert.equal(await stored(), 1);
});

test("failed_save_fails_its_item_and_the_trial_runs_again", async () => {
  const memory = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  let saves = 0;
  const flaky: CheckpointStore = {
    ...memory,
    async saveCheckpoint(input) {
      if (++saves === 3) throw new Error("disk full");
      return await memory.saveCheckpoint(input);
    },
  };
  const report = await runExperiment(options(flaky, countingAgent().agent, { experimentStore }));
  assert.equal(report.status, "failed");
  assert.deepEqual(
    report.items.map((item) => item.error?.message),
    [undefined, 'trial 0 of item "group/1" could not be saved', undefined, undefined, undefined],
  );
  // The report is not final, so it does not take the experiment's one place in the store.
  assert.equal((await experimentStore.query({ ...OWNER })).items.length, 0);
  const { agent, state } = countingAgent();
  const resumed = await runExperiment(options(memory, agent, { experimentStore }));
  assert.equal(state.calls, 2);
  assert.equal(resumed.status, "succeeded");
  assert.equal((await experimentStore.query({ ...OWNER })).items.length, 1);
});

test("trial_saved_by_another_process_is_a_conflict", async () => {
  const store = createMemoryCheckpointStore();
  const { agent } = countingAgent();
  let raced = false;
  const report = await runExperiment(
    options(store, async () => {
      if (!raced) {
        raced = true;
        await runExperiment(options(store, countingAgent().agent));
      }
      return await agent();
    }),
  );
  assert.equal(report.status, "failed");
  assert.match(String(report.items[0]?.error?.cause), /compare-and-swap/);
});

test("timed_out_and_failed_trials_count_as_finished", async () => {
  const store = createMemoryCheckpointStore();
  const items: DatasetItem[] = [
    { id: "hang", input: "hang" },
    { id: "fail", input: "fail" },
  ];
  let runs = 0;
  const agent = {
    async session() {
      return {
        async run(input: unknown) {
          runs++;
          if (input === "hang") return await new Promise(() => {});
          throw new Error("no answer");
        },
        subscribe: () => ({ async *[Symbol.asyncIterator]() {} }),
        async close() {},
      };
    },
  } as unknown as Agent;
  const overrides: Overrides = { agent, itemTimeoutMs: 50, dataset: defineDataset({ id: "bad", items }) };
  const run = () => runExperiment(options(store, async () => agent, overrides));
  const first = await run();
  assert.equal(runs, 3, "the hung item's second trial never starts");
  const second = await run();
  assert.equal(runs, 3);
  assert.deepEqual(comparable(second), comparable(first));
  // A crash right after the timed-out trial: the item's later trials still do not start.
  const last = (await rows(store)).find((row) => row.key.endsWith("/hang/1"));
  assert.ok(last);
  assert.equal(await store.deleteCheckpoint(last), true);
  const third = await run();
  assert.equal(runs, 3);
  assert.deepEqual(comparable(third), comparable(first));
});

test("on_item_is_not_called_for_an_item_loaded_whole", async () => {
  const store = createMemoryCheckpointStore();
  await interrupt(store, 3);
  const seen: string[] = [];
  const report = await runExperiment(options(store, countingAgent().agent, { onItem: ({ item }) => void seen.push(item.id) }));
  assert.deepEqual(seen, ["group/1", "group/2", "group/3", "group/4"]);
  assert.equal(report.items[0]?.result?.text, "");
  assert.equal(report.items[1]?.result?.text, "transcript-marker");
});

test("split_runs_ignore_saved_trials_of_other_items", async () => {
  const store = createMemoryCheckpointStore();
  const split = defineDataset({
    id: "split",
    items: [
      { id: "a", input: "a", split: "dev" },
      { id: "b", input: "b", split: "test" },
    ],
  });
  await runExperiment(options(store, countingAgent().agent, { dataset: split }));
  const { agent, state } = countingAgent();
  const report = await runExperiment(options(store, agent, { dataset: split, split: "dev" }));
  assert.equal(state.calls, 0);
  assert.deepEqual(
    report.items.map((item) => item.item.id),
    ["a"],
  );
  assert.equal(report.evaluations.length, 4);
});

test("scorer_stats_carry_the_pass_threshold", async () => {
  const report = await runExperiment(options(undefined, countingAgent().agent));
  assert.equal(report.aggregate.scorers.quality?.passThreshold, 0.5);
  assert.equal(report.aggregate.scorers.passes?.passThreshold, 1);
  assert.equal(report.aggregate.byTag?.even?.scorers.quality?.passThreshold, 0.5);
});

test("changed_sampling_refuses_resume", async () => {
  const sampling = { rates: { b: 1, a: 0.5 }, strata: () => "a", seed: 3 };
  const store = createMemoryCheckpointStore();
  await interrupt(store, 3, { sampling });
  for (const changed of [
    undefined,
    { ...sampling, rates: { a: 1, b: 1 } },
    { ...sampling, always: () => true },
    { ...sampling, seed: 4 },
  ]) {
    const { agent, state } = countingAgent();
    await assert.rejects(runExperiment(options(store, agent, { sampling: changed })), /another sampling/);
    assert.equal(state.calls, 0);
  }
  const { agent, state } = countingAgent();
  await runExperiment(options(store, agent, { sampling: { ...sampling, rates: { a: 0.5, b: 1 } } }));
  assert.equal(state.calls, 7, "key order is not part of the plan");
});

test("a_trial_the_agent_aborted_itself_is_finished", async () => {
  let runs = 0;
  const agent = {
    async session() {
      return {
        async run() {
          runs++;
          return { sessionId: "s", runId: `r${runs}`, status: "aborted", text: "", content: [], messages: [] };
        },
        subscribe: () => ({ async *[Symbol.asyncIterator]() {} }),
        async close() {},
      };
    },
  } as unknown as Agent;
  const store = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  const run = () => runExperiment(options(store, async () => agent, { experimentStore, disposeFactoryAgents: false }));
  assert.equal((await run()).items[0]?.trials[0]?.status, "aborted");
  assert.equal(runs, 10);
  assert.equal((await experimentStore.query({ ...OWNER })).items.length, 1);
  await run();
  assert.equal(runs, 10, "not paid for again");
});

const splitDataset = defineDataset({
  id: "split",
  items: [
    { id: "a", input: "a", split: "dev" },
    { id: "b", input: "b", split: "test" },
  ],
});
const isMismatch = (error: Error & { code?: string }) =>
  error.code === "ERR_PRISM_EVAL_RESUME_MISMATCH" && /already has a stored report/.test(error.message);

test("a_stored_report_of_another_run_is_an_error_not_a_silent_skip", async () => {
  const store = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  const half = (passThreshold: number) => ({ scorers: [defineScorer({ id: "half", passThreshold, score: () => ({ score: 0.5 }) })] });
  const dev: Overrides = { dataset: splitDataset, split: "dev", experimentStore };
  await runExperiment(options(store, countingAgent().agent, { ...dev, ...half(0.5) }));
  const { agent, state } = countingAgent();
  // More items, or no saved trials.
  await assert.rejects(runExperiment(options(store, agent, { ...dev, ...half(0.5), split: undefined })), isMismatch);
  await assert.rejects(runExperiment(options(createMemoryCheckpointStore(), agent, { experimentStore })), isMismatch);
  // Every trial is saved, but another pass threshold gives another report.
  await assert.rejects(runExperiment(options(store, agent, { ...dev, ...half(1) })), isMismatch);
  await runExperiment(options(store, agent, { ...dev, ...half(0.5) }));
  assert.equal(state.calls, 0, "refused before any model call");
  assert.equal((await experimentStore.query({ ...OWNER })).items.length, 1);
});

test("two_processes_that_finish_together_store_one_report", async () => {
  const store = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  await runExperiment(options(store, countingAgent().agent));
  const { agent } = countingAgent();
  const reports = await Promise.all([1, 2].map(() => runExperiment(options(store, agent, { experimentStore }))));
  assert.deepEqual(comparable(reports[0] as ExperimentReport), comparable(reports[1] as ExperimentReport));
  assert.equal((await experimentStore.query({ ...OWNER })).items.length, 1);
});

test("a_report_id_another_owner_holds_loses_no_trial", async () => {
  const store = createMemoryCheckpointStore();
  const experimentStore = createMemoryExperimentReportStore();
  await runExperiment(options(store, countingAgent().agent, { experimentStore }));
  const { agent, state } = countingAgent();
  const other: Overrides = { ownership: { tenantId: "tenant", userId: "other" } };
  await assert.rejects(runExperiment(options(store, agent, { ...other, experimentStore })), {
    code: "ERR_PRISM_EVAL_STORE_FAILURE",
    message: /without experimentStore returns the report/,
  });
  assert.equal(state.calls, 10);
  const report = await runExperiment(options(store, agent, other));
  assert.equal(report.status, "succeeded");
  assert.equal(state.calls, 10);
});

test("an_unreachable_report_store_is_a_store_failure", async () => {
  const store = createMemoryCheckpointStore();
  const { agent, state } = countingAgent();
  const down = async () => Promise.reject(new Error("connection refused"));
  // The store answers the check before the run, then goes away.
  let queries = 0;
  const query = async () => (queries++ === 0 ? { items: [] } : await down());
  const experimentStore = { ...createMemoryExperimentReportStore(), query, append: down };
  await assert.rejects(runExperiment(options(store, agent, { experimentStore })), {
    code: "ERR_PRISM_EVAL_STORE_FAILURE",
    message: /without experimentStore returns the report/,
  });
  assert.equal((await runExperiment(options(store, agent))).status, "succeeded");
  assert.equal(state.calls, 10);
});
