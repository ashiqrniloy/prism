import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, type AgentEvent, createAgent, providerDone, providerTextDelta, type RunResult } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { defineDataset } from "../dataset.js";
import { runExperiment } from "../experiment.js";
import { runScenario } from "../scenario-runner.js";
import { defineScorer } from "../scorer.js";
import { runToollessSession } from "../toolless-session.js";

const scorer = defineScorer({ id: "ok", score: () => ({ score: 1 }) });

async function replyingAgent(count: number): Promise<Agent> {
  return await createAgent({
    model: { provider: "mock", model: "target" },
    packages: [mockProvider(Array.from({ length: count }, (_, index) => [providerTextDelta(`reply ${index}`), providerDone()]))],
  });
}

/**
 * Count `session.opened` / `session.closed` on the agent's own event stream. The returned call reads the
 * counts before it disposes the agent: `dispose()` closes every open session, which would hide a leak.
 */
function watchSessions(agent: Agent): () => Promise<{ opened: number; closed: number }> {
  let opened = 0;
  let closed = 0;
  const pump = (async () => {
    for await (const event of agent.subscribe() as AsyncIterable<AgentEvent>) {
      if (event.type === "session.opened") opened++;
      if (event.type === "session.closed") closed++;
    }
  })();
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const counts = { opened, closed };
    await agent.dispose();
    await pump;
    return counts;
  };
}

test("experiment_leaves_no_open_sessions", async () => {
  const items = 20;
  const trials = 3;
  const agent = await replyingAgent(items * trials);
  const finish = watchSessions(agent);
  const report = await runExperiment({
    agent,
    concurrency: 4,
    trials,
    dataset: defineDataset({ id: "lifetime", items: Array.from({ length: items }, (_, index) => ({ id: `i${index}`, input: "hi" })) }),
    scorers: [scorer],
  });
  assert.equal(report.status, "succeeded");
  // Every session the experiment opened is closed again (counted before the agent is disposed).
  const { opened, closed } = await finish();
  assert.equal(opened, items * trials);
  assert.equal(closed, items * trials);
});

test("scenario_runner_closes_its_sessions", async () => {
  const agent = await replyingAgent(2);
  const finish = watchSessions(agent);
  const result = await runScenario({ agent, turns: ["one", "two"], scorers: [scorer] });
  assert.equal(result.status, "succeeded");
  assert.equal(result.turnsCompleted, 2);
  assert.deepEqual(await finish(), { opened: 1, closed: 1 });
});

test("scenario runner closes its session when a turn throws", async () => {
  const agent = await replyingAgent(1);
  const finish = watchSessions(agent);
  const result = await runScenario({
    agent,
    turns: [
      {
        user: "one",
        assertReply: () => {
          throw new Error("no");
        },
      },
    ],
  });
  assert.equal(result.error?.code, "ERR_PRISM_EVAL_SCENARIO_ASSERTION");
  assert.deepEqual(await finish(), { opened: 1, closed: 1 });
});

test("factory_agents_are_disposed", async () => {
  const built: Agent[] = [];
  const factory = async () => {
    const agent = await replyingAgent(2);
    built.push(agent);
    return agent;
  };
  const report = await runExperiment({
    agent: factory,
    trials: 2,
    dataset: defineDataset({ id: "factory", items: [{ id: "a", input: "hi" }] }),
    scorers: [scorer],
  });
  assert.equal(report.status, "succeeded");
  assert.equal(built.length, 2);
  for (const agent of built) await assert.rejects(agent.session(), { name: "AgentDisposedError" });

  // `disposeFactoryAgents: false`: a factory that hands out one host-owned agent keeps it usable.
  const shared = await replyingAgent(2);
  const sharedReport = await runExperiment({
    agent: async () => shared,
    disposeFactoryAgents: false,
    trials: 2,
    dataset: defineDataset({ id: "shared", items: [{ id: "a", input: "hi" }] }),
    scorers: [scorer],
  });
  assert.equal(sharedReport.status, "succeeded");
  const stillOpen = await shared.session();
  await stillOpen.close();
  await shared.dispose();

  const scenarioBuilt: Agent[] = [];
  await runScenario({
    agent: async () => {
      const agent = await replyingAgent(1);
      scenarioBuilt.push(agent);
      return agent;
    },
    turns: ["one"],
  });
  assert.equal(scenarioBuilt.length, 1);
  await assert.rejects(scenarioBuilt[0]!.session(), { name: "AgentDisposedError" });
});

test("hung_item_fails_at_item_timeout", async () => {
  let closed = 0;
  let runs = 0;
  // `hang` never settles and ignores its signal: the deadline must still end the item.
  const agent = {
    config: {},
    async session() {
      return {
        id: "s",
        run(input: unknown): Promise<RunResult> {
          runs++;
          if (input === "hang") return new Promise(() => {});
          return Promise.resolve({
            sessionId: "s",
            runId: `r${runs}`,
            status: "completed",
            text: "ok",
            content: [],
            messages: [],
          } as never);
        },
        subscribe() {
          return { async *[Symbol.asyncIterator]() {} };
        },
        async close() {
          closed++;
        },
      };
    },
  } as unknown as Agent;
  const started = performance.now();
  const report = await runExperiment({
    agent,
    trials: 2,
    itemTimeoutMs: 50,
    dataset: defineDataset({
      id: "deadline",
      items: [
        { id: "hung", input: "hang" },
        { id: "fine", input: "fine" },
      ],
    }),
    scorers: [scorer],
  });
  assert.ok(performance.now() - started < 5_000, "the hung item ended at its deadline");
  const [hung, fine] = report.items;
  // First trial times out in flight; the second never starts.
  assert.deepEqual(
    hung!.trials.map((trial) => [trial.status, trial.reason]),
    [
      ["failed", "item_timeout"],
      ["failed", "item_timeout"],
    ],
  );
  assert.equal(hung!.error?.code, "ERR_PRISM_EVAL_ITEM_TIMEOUT");
  assert.deepEqual(
    hung!.evaluations.map((record) => [record.status, record.reason]),
    [["skipped", "item_timeout"]],
  );
  assert.deepEqual(
    fine!.trials.map((trial) => trial.status),
    ["completed", "completed"],
  );
  // The gate counts it: the experiment is not `succeeded`.
  assert.equal(report.status, "failed");
  assert.equal(runs, 3);
  assert.equal(closed, 3, "every opened session closed, the hung one included");

  await assert.rejects(
    runExperiment({ agent, itemTimeoutMs: 0, dataset: defineDataset({ id: "bad", items: [] }), scorers: [scorer] }),
    /itemTimeoutMs/,
  );
});

/** A hand-written agent as hosts wrote them before sessions had `close` (accepted since 0.13). */
function agentWithoutClose(inner: Agent, onClose?: () => void): Agent {
  return {
    session: async () => {
      const session = await inner.session();
      return {
        id: session.id,
        run: session.run.bind(session),
        subscribe: session.subscribe.bind(session),
        entries: session.entries.bind(session),
        ...(onClose ? { close: async () => onClose() } : {}),
      };
    },
  } as unknown as Agent;
}

test("experiment_accepts_session_without_close", async () => {
  const inner = await replyingAgent(3);
  try {
    const report = await runExperiment({
      agent: agentWithoutClose(inner),
      dataset: defineDataset({
        id: "no-close",
        items: [
          { id: "a", input: "hi" },
          { id: "b", input: "hi" },
        ],
      }),
      scorers: [scorer],
    });
    assert.equal(report.status, "succeeded");
    assert.equal((await runScenario({ agent: agentWithoutClose(inner), turns: ["one"], scorers: [scorer] })).status, "succeeded");
  } finally {
    await inner.dispose();
  }
});

test("toolless_session_without_close_is_accepted", async () => {
  const inner = await replyingAgent(1);
  try {
    assert.equal((await runToollessSession(agentWithoutClose(inner), "hi", new AbortController().signal, 10_000)).status, "completed");
  } finally {
    await inner.dispose();
  }
});

test("session_with_close_is_closed_once", async () => {
  const inner = await replyingAgent(2);
  let closed = 0;
  const agent = agentWithoutClose(inner, () => {
    closed++;
  });
  try {
    assert.equal((await runScenario({ agent, turns: ["one"], scorers: [scorer] })).status, "succeeded");
    assert.equal(closed, 1);
    await runToollessSession(agent, "hi", new AbortController().signal, 10_000);
    assert.equal(closed, 2);
  } finally {
    await inner.dispose();
  }
});
