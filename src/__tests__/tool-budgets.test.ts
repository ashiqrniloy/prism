/**
 * Per-tool call budgets: `ToolDefinition.maxCallsPerRun` and `tools.budgets` block a call over the budget, the run
 * goes on, and the counts belong to the run through a suspension, a resume and a continuation.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { parseAgentRunState, publicState, type StoredAgentRunState } from "../agent-run-state.js";
import { bridgeTools } from "../driver-kit/index.js";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  createToolRegistry,
  type HookRegistrar,
  type LoopStrategy,
  providerDone,
  providerTextDelta,
  type RunController,
  type RunOptions,
  type SessionStore,
  type ToolDefinition,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { RunLimitTracker, resolveRunLimits, resolveToolBudgets } from "../run-limits.js";
import { parseSuspendedRunEntry } from "../suspended-run.js";

const model = { provider: "mock", model: "demo" } as const;
let nextId = 0;

/** One turn per script entry: that many `search` calls (each with its own query), or a provider failure; then text. */
async function setup(script: (number | "fail")[], tool: Partial<ToolDefinition> = {}, config: Partial<AgentConfig> = {}) {
  const ran: string[] = [];
  const search: ToolDefinition = {
    name: "search",
    effects: ["read"],
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    execute: (args, context) => {
      ran.push(String(args.q));
      return { toolCallId: context.toolCallId, name: "search", value: `found ${args.q}` };
    },
    ...tool,
  };
  const agent = await createAgent({
    id: "budgeted",
    model,
    packages: [
      providerPackage("p", [
        {
          id: "mock",
          async *generate() {
            const step = script.shift() ?? 0;
            if (step === "fail") throw new Error("provider down");
            for (let i = 0; i < step; i += 1) {
              nextId += 1;
              yield { type: "tool_call" as const, call: toolCallContent(`c${nextId}`, "search", { q: `q${nextId}` }) };
            }
            if (step === 0) yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
    slots: { store: createMemorySessionStore() },
    ...config,
    tools: { add: [search], ...config.tools },
  });
  return { agent, ran, session: await agent.session({ id: "s", create: true }) };
}

const five = { budgets: { search: { maxCallsPerRun: 5 } } };
const two = { budgets: { search: { maxCallsPerRun: 2 } } };
const usage = (used: number, max: number) => [{ name: "search", used, max }];

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const completedOf = (events: readonly AgentEvent[]) =>
  events.filter((event): event is Extract<AgentEvent, { type: "tool.completed" }> => event.type === "tool.completed");
const askSearch = (hooks: HookRegistrar) => {
  hooks.on("tool.call", () => ({ ask: "approve?" }));
};

describe("per-tool call budgets", () => {
  it("sixth_call_of_a_five_call_tool_is_blocked_and_run_continues", async () => {
    const { agent, session, ran } = await setup([1, 1, 1, 1, 1, 1], {}, { tools: five });
    const watched = collect(session.subscribe());
    const result = await session.run("go");
    const events = await watched;
    assert.equal(result.status, "completed");
    assert.equal(result.text, "done");
    assert.equal(ran.length, 5);
    const blocked = completedOf(events).at(-1);
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.reason, "tool_budget_exhausted");
    assert.deepEqual(blocked?.error, { code: "tool_budget_exhausted", message: "search may run at most 5 times per run" });
    assert.deepEqual(result.toolBudgets, usage(5, 5));
    // The next run starts with the whole budget, and with no live run the session reports none.
    assert.equal((await session.limits()).toolBudgets, undefined);
    assert.deepEqual((await session.run("again")).toolBudgets, usage(0, 5));
    await agent.dispose();
  });

  it("tool_definition_budget_applies_without_policy_package", async () => {
    const { agent, session, ran } = await setup([1, 1, 1], { maxCallsPerRun: 2 });
    const result = await session.run("go");
    assert.equal(result.status, "completed");
    assert.equal(ran.length, 2);
    assert.deepEqual(result.toolBudgets, usage(2, 2));
    await agent.dispose();
    for (const maxCallsPerRun of [0, 1.5, -1]) {
      assert.throws(() => createToolRegistry([{ name: "t", maxCallsPerRun, execute: () => assert.fail() }]), /maxCallsPerRun/);
    }
  });

  it("run_budget_narrows_agent_budget", async () => {
    const run = async (agentMax: number, runMax: number, declared?: number) => {
      const { agent, session, ran } = await setup([4], declared === undefined ? {} : { maxCallsPerRun: declared }, {
        tools: { budgets: { search: { maxCallsPerRun: agentMax } } },
      });
      await session.run("go", { tools: { budgets: { search: { maxCallsPerRun: runMax } } } });
      await agent.dispose();
      return ran.length;
    };
    assert.equal(await run(3, 1), 1);
    assert.equal(await run(2, 4), 2, "a run cannot raise the agent's budget");
    assert.equal(await run(4, 4, 3), 3, "nor can either raise the tool's own");
    assert.deepEqual(
      [...resolveToolBudgets({ a: { maxCallsPerRun: 2 } }, { b: { maxCallsPerRun: 1 } })],
      [
        ["a", 2],
        ["b", 1],
      ],
    );
  });

  it("parallel_round_cannot_exceed_the_budget", async () => {
    const { agent, session, ran } = await setup([4], {}, { tools: { ...two, concurrency: 4 } });
    const events = await collect(session.stream("go"));
    assert.equal(ran.length, 2);
    assert.equal(completedOf(events).filter((event) => event.reason === "tool_budget_exhausted").length, 2);
    await agent.dispose();
  });

  it("invalid_arguments_do_not_spend_the_budget", async () => {
    // Every `q` is a string, so the schema refuses each call before it is charged.
    const { agent, session, ran } = await setup(
      [2],
      { parameters: { type: "object", properties: { q: { type: "object" } }, required: ["q"] } },
      { tools: two },
    );
    const result = await session.run("go");
    assert.equal(ran.length, 0);
    assert.deepEqual(result.toolBudgets, usage(0, 2));
    await agent.dispose();
  });

  it("live_run_counts_are_in_session_limits", async () => {
    const seen: unknown[] = [];
    const { agent, session } = await setup(
      [1],
      {},
      {
        tools: two,
        hooks: (hooks) =>
          hooks.on("run.end", async () => {
            seen.push((await session.limits()).toolBudgets);
            return undefined;
          }),
      },
    );
    await session.run("go");
    assert.deepEqual(seen, [usage(1, 2)]);
    await agent.dispose();
  });

  it("unknown_budget_tool_fails_closed_before_events", async () => {
    const { agent, session } = await setup([1]);
    const options: RunOptions = { tools: { budgets: { serach: { maxCallsPerRun: 1 } } } };
    await assert.rejects(session.run("go", options), /RunOptions.tools.budgets names unknown tools: serach/);
    const events: AgentEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of session.stream("go", options)) events.push(event);
    }, /names unknown tools/);
    assert.deepEqual(events, []);
    assert.deepEqual(await session.entries(), []);
    await agent.dispose();
  });

  it("agent_budget_for_an_unknown_tool_is_reported_once", async () => {
    const { agent, session } = await setup([1], {}, { tools: { budgets: { serach: { maxCallsPerRun: 1 } } } });
    const events = await collect(session.stream("go"));
    const notes = events.filter((event) => event.type === "package.event" && event.name === "tool_budget.unknown");
    assert.equal(notes.length, 1);
    assert.deepEqual((notes[0] as { data?: unknown }).data, { names: ["serach"] });
    assert.equal(events.at(-1)?.type, "run.completed");
    await agent.dispose();
  });

  it("budget_shape_is_checked", async () => {
    for (const budgets of [
      [],
      { search: 5 },
      { search: {} },
      { search: { maxCallsPerRun: 0 } },
      { search: { max: 1 } },
      { "": { maxCallsPerRun: 1 } },
    ]) {
      const tools = { budgets } as unknown as AgentConfig["tools"];
      await assert.rejects(setup([], {}, { tools }), /budgets/, JSON.stringify(budgets));
    }
  });

  it("vendor_call_of_a_prism_tool_is_budgeted", async () => {
    const reasons: (string | undefined)[] = [];
    const tool: ToolDefinition = {
      name: "search",
      effects: ["read"],
      execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "search", value: "ok" }),
    };
    const loop: LoopStrategy = {
      name: "driver",
      revision: "1",
      snapshot: () => null,
      restore: () => {},
      async run(run: RunController) {
        const origin = { kind: "external", agent: "driver", agentId: "driver", depth: 0, executedBy: "external" } as const;
        const bridge = bridgeTools(run, ["search"], { origin, tools: [tool] });
        for (const id of ["1", "2", "3"]) {
          const result = await bridge.invoke({ type: "tool_call", id, name: "search", arguments: {} });
          reasons.push(result.error?.code as string | undefined);
        }
      },
    };
    const { agent, session } = await setup([], {}, { slots: { loop }, tools: { ...two, add: [tool] } });
    await session.run("go");
    assert.deepEqual(reasons, [undefined, undefined, "tool_budget_exhausted"]);
    await agent.dispose();
  });
});

describe("budgets across a suspension", () => {
  /** A run that used 1 of 2 calls (the budget set on the run only) and then suspended for its second call. */
  async function suspended(store: SessionStore, script: (number | "fail")[], extra: Partial<AgentConfig> = {}) {
    let asks = false;
    return setup(
      script,
      {},
      {
        ...extra,
        hooks: (hooks) =>
          hooks.on("tool.call", () => {
            const ask = asks;
            asks = true;
            return ask ? { ask: "approve?" } : undefined;
          }),
        slots: { store },
      },
    );
  }

  it("budget_survives_suspend_and_resume", async () => {
    const store = createMemorySessionStore();
    const agentConfig = { hooks: askSearch, tools: two, slots: { store } };
    const { agent } = await setup([1, 1, 1], {}, agentConfig);
    let session = await agent.session({ id: "budget", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    assert.deepEqual(first.toolBudgets, usage(0, 2), "an undecided call is not charged");
    let pending = first.pending ?? [];
    let last: AgentEvent | undefined;
    for (let round = 0; round < 3; round += 1) {
      const events = await collect(session.resume(pending.map(({ approvalId }) => ({ approvalId, outcome: "allow_once" }))));
      last = events.at(-1);
      const done = completedOf(events)[0];
      assert.equal(done?.reason, round < 2 ? undefined : "tool_budget_exhausted", `round ${round}`);
      pending = (last?.type === "run.suspended" && last.interruption.pendingDecisions) || [];
      session = await agent.session({ id: "budget" });
    }
    assert.equal(last?.type, "run.completed");
    await agent.dispose();
  });

  it("run_budget_survives_resume_without_options", async () => {
    const store = createMemorySessionStore();
    const { agent, ran } = await suspended(store, [1, 1, 1]);
    const session = await agent.session({ id: "s2", create: true });
    const first = await session.run("go", { tools: two });
    assert.equal(first.status, "suspended");
    assert.deepEqual(first.toolBudgets, usage(1, 2));
    // `resume` names no budget, and a wider one would not raise the stored one.
    let events = await collect(
      session.resume(
        (first.pending ?? []).map(({ approvalId }) => ({ approvalId, outcome: "allow_for_run" })),
        { tools: five },
      ),
    );
    const again = events.at(-1);
    if (again?.type === "run.suspended") {
      const pending = again.interruption.pendingDecisions ?? [];
      events = await collect(session.resume(pending.map(({ approvalId }) => ({ approvalId, outcome: "allow_once" }))));
    }
    assert.equal(ran.length, 2);
    assert.equal(completedOf(events).at(-1)?.reason, "tool_budget_exhausted");
    await agent.dispose();
  });

  it("refused_resume_with_unknown_budget_stays_resumable", async () => {
    const store = createMemorySessionStore();
    const { agent } = await suspended(store, [1, 1]);
    const session = await agent.session({ id: "s3", create: true });
    const first = await session.run("go", { tools: two });
    const decisions = (first.pending ?? []).map(({ approvalId }) => ({ approvalId, outcome: "allow_once" as const }));
    const wrong = { tools: { budgets: { nope: { maxCallsPerRun: 1 } } } };
    await assert.rejects(collect(session.resume(decisions, wrong)), /unknown tools: nope/);
    assert.equal((await collect(session.resume(decisions))).at(-1)?.type, "run.completed");
    await agent.dispose();
  });

  it("budget_survives_continue_with_turn_durability", async () => {
    const store = createMemorySessionStore();
    const { agent, ran } = await setup([1, 1, "fail", 1], {}, { durability: "turn", slots: { store }, retry: false });
    const session = await agent.session({ id: "s4", create: true });
    const first = await session.run("go", { tools: two });
    assert.equal(first.status, "failed");
    assert.deepEqual(first.toolBudgets, usage(2, 2));
    const second = await session.continue();
    assert.equal(second.status, "completed");
    assert.equal(second.runId, first.runId);
    assert.equal(ran.length, 2, "the continued run has no call left");
    await agent.dispose();
  });

  it("budget_survives_a_crash_after_the_resume_claim", async () => {
    const store = createMemorySessionStore();
    const { agent } = await suspended(store, [1, 1, "fail"], { durability: "turn", retry: false });
    const session = await agent.session({ id: "s5", create: true });
    const first = await session.run("go", { tools: two });
    await collect(session.resume((first.pending ?? []).map(({ approvalId }) => ({ approvalId, outcome: "allow_once" }))));
    const entries = await session.entries();
    const at = entries.findIndex((entry) => entry.kind === "suspended_run");
    const claim = entries.slice(at).find((entry) => entry.kind === "run_checkpoint");
    assert.ok(claim);
    assert.deepEqual((claim.data as unknown as StoredAgentRunState).toolBudgets, usage(1, 2), "the claim itself carries the counts");
    await agent.dispose();
  });

  it("malformed_stored_budget_fails_closed", async () => {
    const store = createMemorySessionStore();
    const { agent } = await suspended(store, [1, 1]);
    const session = await agent.session({ id: "s6", create: true });
    await session.run("go", { tools: two });
    const entry = (await session.entries()).find((candidate) => candidate.kind === "suspended_run");
    assert.ok(entry);
    const state = parseSuspendedRunEntry(entry).state;
    assert.deepEqual(state.toolBudgets, usage(1, 2));
    assert.equal("toolBudgets" in publicState(state), false);
    const row = { name: "search", used: 1, max: 2 };
    for (const toolBudgets of [{}, [null], [{ ...row, used: -1 }], [{ ...row, max: 0 }], [{ ...row, name: "" }], [row, row]]) {
      assert.throws(() => parseAgentRunState({ ...state, toolBudgets }), /Malformed agent run tool budgets/, JSON.stringify(toolBudgets));
    }
    const limits = resolveRunLimits();
    const tracker = new RunLimitTracker(limits, { toolBudgetUsage: usage(3, 5), toolBudgets: new Map([["search", 2]]) });
    assert.deepEqual(tracker.toolBudgetUsage, usage(3, 2));
    assert.equal(tracker.chargeToolBudget("search"), 2, "a cap lowered below the count blocks the next call");
    tracker.dispose();
    await agent.dispose();
  });
});
