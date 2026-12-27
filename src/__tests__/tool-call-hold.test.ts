/**
 * Plan 271 Task 6: a `tool.call` `{ hold }` keeps a call pending until the holding owner withdraws it. No
 * host answer releases it, on any path: inline confirm, resume, sticky allow, elicitation, a nested run, or
 * an external agent's own tool.
 */
import { describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createHookBus } from "../hooks/bus.js";
import {
  type Agent,
  AgentDelegationSuspendedError,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  type Decision,
  definePackage,
  type ExternalToolDecision,
  type HostUi,
  type JsonObject,
  type LoopStrategy,
  loadSuspendedRunEntry,
  type PendingDecision,
  type Session,
  type ToolCallDecision,
  type ToolCallHookPayload,
  type ToolDefinition,
  toolEffectArgumentsHash,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { providerDone, providerTextDelta, toolCallContent } from "../testing/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;
type Gate = (payload: ToolCallHookPayload) => ToolCallDecision | undefined;

const gatePackage = (name: string, gate: Gate) =>
  definePackage({
    name,
    version: "1.0.0",
    requires: { api: 4 },
    setup: (prism) => prism.hooks.on("tool.call", (payload) => gate(payload)),
  });

const collect = async (stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> => {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
};
const answer = (pending: readonly PendingDecision[] | undefined, outcome: Decision["outcome"] = "allow_once"): Decision[] =>
  (pending ?? []).map(({ approvalId }) => ({ approvalId, outcome }));
const pendingIn = (events: readonly AgentEvent[]): readonly PendingDecision[] =>
  events.flatMap((event) => (event.type === "run.suspended" ? (event.interruption.pendingDecisions ?? []) : []));
const resolvedIn = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => (event.type === "decision.resolved" ? event.decisions.map((entry) => entry.outcome) : []));

/** Gates are read per call, so a test changes `state.quorum` / `state.other` between runs. */
async function heldAgent(
  options: {
    readonly quorum?: Gate;
    readonly other?: Gate;
    readonly calls?: readonly JsonObject[];
    readonly laterCalls?: readonly JsonObject[];
    readonly confirm?: boolean;
    readonly elicits?: boolean;
    readonly loop?: LoopStrategy;
  } = {},
) {
  const state: { quorum: Gate; other: Gate } = {
    quorum: options.quorum ?? (() => ({ hold: "waiting for 2 approvals from lead" })),
    other: options.other ?? (() => undefined),
  };
  const executed: JsonObject[] = [];
  const prompts: string[] = [];
  const store = createMemorySessionStore();
  let turn = 0;
  const ui = {
    async request(request: { readonly detail?: string }) {
      prompts.push(request.detail ?? "");
      return { status: "answered", value: true };
    },
  } as unknown as HostUi;
  const write: ToolDefinition = {
    name: "write",
    parameters: { type: "object" },
    ...(options.elicits
      ? { elicitation: () => ({ schema: { type: "object", properties: { choice: { type: "string" } } }, reason: "Pick one" }) }
      : {}),
    execute: (args, context) => {
      executed.push(args as JsonObject);
      return { toolCallId: context.toolCallId, name: "write", value: "done" };
    },
  };
  const agent = await createAgent({
    id: "hold-agent",
    model: MODEL,
    slots: { store, ...(options.loop ? { loop: options.loop } : {}) },
    ...(options.confirm ? { host: { ui } } : {}),
    packages: [
      gatePackage("@acme/other", (payload) => state.other(payload)),
      gatePackage("@acme/quorum", (payload) => state.quorum(payload)),
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            const calls = turn === 1 ? (options.calls ?? [{ path: "a" }]) : turn === 2 ? (options.laterCalls ?? []) : [];
            for (const [index, args] of calls.entries()) {
              yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}-${index}`, "write", args) };
            }
            if (calls.length === 0) yield providerTextDelta("finished");
            yield providerDone();
          },
        },
      ]),
    ],
    tools: { add: [write] },
  });
  const session = await agent.session({ id: "s", create: true });
  return { agent, session, store, state, executed, prompts };
}

const suspended = async (session: Session): Promise<readonly PendingDecision[]> => {
  const result = await session.run("go");
  assert.equal(result.status, "suspended");
  return result.pending ?? [];
};

describe("tool.call hold (plan 271 Task 6)", () => {
  it("hold_is_not_prompted_inline", async () => {
    const { session, executed, prompts } = await heldAgent({ confirm: true, other: () => ({ ask: "approve the write?" }) });
    const [pending] = await suspended(session);
    assert.deepEqual(prompts, [], "the host UI is never asked about a held call");
    assert.deepEqual(executed, []);
    assert.deepEqual(pending?.heldBy, ["@acme/quorum"]);
    assert.equal(pending?.reason, "waiting for 2 approvals from lead", "the ask waits until nothing holds the call");
  });

  it("resumed_allow_does_not_release_a_hold", async () => {
    const { session, executed, store } = await heldAgent();
    let pending = await suspended(session);
    const seen = new Set(pending.map((entry) => entry.approvalId));
    for (const outcome of ["allow_once", "allow_for_run"] as const) {
      const events = await collect(session.resume(answer(pending, outcome)));
      pending = pendingIn(events);
      assert.equal(pending.length, 1, `${outcome} leaves the call pending`);
      assert.equal(seen.has(pending[0]!.approvalId), false, "a recheck stages a new approval id");
      seen.add(pending[0]!.approvalId);
      assert.deepEqual(pending[0]?.heldBy, ["@acme/quorum"]);
      assert.deepEqual(resolvedIn(events), [], "a recheck is not announced as an approval");
    }
    assert.deepEqual(executed, []);
    const stored = await loadSuspendedRunEntry(store, "s");
    assert.deepEqual(stored?.state.pendingCalls?.[0]?.heldBy, ["@acme/quorum"], "the stored call keeps its holders");
    assert.deepEqual(stored?.state.stickyDecisions ?? [], [], "an allow on a held call does not stick");
  });

  it("modified_arguments_do_not_release_a_hold", async () => {
    const { session, executed } = await heldAgent();
    const [first] = await suspended(session);
    const events = await collect(
      session.resume([{ approvalId: first!.approvalId, outcome: "allow_for_run", modifiedArguments: { path: "b" } }]),
    );
    assert.equal(pendingIn(events)[0]?.scope.argumentsHash, toolEffectArgumentsHash({ path: "b" }));
    assert.deepEqual(executed, []);
  });

  it("hold_withdrawn_runs_the_call_after_resume", async () => {
    const { session, state, executed } = await heldAgent();
    const pending = await suspended(session);
    state.quorum = () => undefined;
    const events = await collect(session.resume(answer(pending)));
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.deepEqual(executed, [{ path: "a" }]);
  });

  it("a_check_never_approves_the_ask_of_another_handler", async () => {
    const { session, state, executed } = await heldAgent({ other: () => ({ ask: "approve the write?" }) });
    let events = await collect(session.resume(answer(await suspended(session))));
    assert.deepEqual(pendingIn(events)[0]?.heldBy, ["@acme/quorum"]);
    assert.deepEqual(resolvedIn(events), [], "a call that is still held was not approved");
    state.quorum = () => undefined;
    events = await collect(session.resume(answer(pendingIn(events))));
    assert.deepEqual(executed, [], "the check that finds the hold gone does not answer the ask");
    assert.deepEqual(resolvedIn(events), []);
    const [asked] = pendingIn(events);
    assert.equal(asked?.reason, "approve the write?");
    assert.equal(asked?.heldBy, undefined);
    events = await collect(session.resume(answer(pendingIn(events))));
    assert.deepEqual(resolvedIn(events), ["allow"]);
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.deepEqual(executed, [{ path: "a" }]);
  });

  it("a_long_wait_does_not_use_up_the_wall_limit", async () => {
    const { session, state, executed, store } = await heldAgent();
    /** Run time that was left when the run suspended. */
    const left = async () => {
      const entry = (await store.list("s")).filter((candidate) => candidate.kind === "suspended_run").at(-1);
      const deadline = (await loadSuspendedRunEntry(store, "s"))?.state.deadlineAt;
      return Date.parse(deadline ?? "") - Date.parse(entry?.timestamp ?? "");
    };
    try {
      let pending = await suspended(session);
      const before = await left();
      assert.ok(before > 0 && before <= 900_000);
      setSystemTime(new Date(Date.now() + 24 * 60 * 60_000));
      pending = pendingIn(await collect(session.resume(answer(pending))));
      assert.equal(pending.length, 1, "a check a day later keeps the call");
      assert.ok((await left()) <= before, "the limit goes on from the time left; it does not start again");
      setSystemTime(new Date(Date.now() + 24 * 60 * 60_000));
      state.quorum = () => undefined;
      const events = await collect(session.resume(answer(pending)));
      assert.equal(events.at(-1)?.type, "run.completed");
      assert.deepEqual(executed, [{ path: "a" }]);
    } finally {
      setSystemTime();
    }
  });

  it("checks_do_not_use_up_tool_rounds", async () => {
    const { session, state, executed, store } = await heldAgent();
    const limits = { maxToolRounds: 2 };
    const first = await session.run("go", { limits });
    let pending = first.pending ?? [];
    for (let check = 0; check < 4; check += 1) {
      pending = pendingIn(await collect(session.resume(answer(pending), { limits })));
      assert.equal(pending.length, 1);
    }
    assert.equal((await loadSuspendedRunEntry(store, "s"))?.state.counters.toolRounds, 1);
    state.quorum = () => undefined;
    assert.equal((await collect(session.resume(answer(pending), { limits }))).at(-1)?.type, "run.completed");
    assert.deepEqual(executed, [{ path: "a" }]);
  });

  it("a_plain_ask_that_is_staged_again_uses_up_tool_rounds", async () => {
    const { session, state, executed } = await heldAgent();
    let stamp = 0;
    state.quorum = () => ({ rewrite: { path: `a${++stamp}` } });
    state.other = () => ({ ask: "approve the write?" });
    const limits = { maxToolRounds: 2 };
    let pending = (await session.run("go", { limits })).pending ?? [];
    let resumes = 0;
    while (pending.length > 0 && resumes < 10) {
      resumes += 1;
      pending = pendingIn(await collect(session.resume(answer(pending), { limits })));
    }
    assert.ok(resumes < 5, `${resumes} resumes`);
    assert.deepEqual(executed, []);
  });

  it("hold_withdrawn_does_not_answer_an_ask_the_host_never_saw", async () => {
    const { session, state, executed } = await heldAgent();
    const pending = await suspended(session);
    state.quorum = () => undefined;
    state.other = () => ({ ask: "approve the write?" });
    const events = await collect(session.resume(answer(pending)));
    const [asked] = pendingIn(events);
    assert.equal(asked?.reason, "approve the write?");
    assert.equal(asked?.heldBy, undefined);
    assert.deepEqual(executed, []);
    await collect(session.resume(answer(pendingIn(events))));
    assert.deepEqual(executed, [{ path: "a" }]);
  });

  it("resumed_reject_denies_a_held_call", async () => {
    for (const outcome of ["reject_once", "reject_for_run"] as const) {
      const { session, state, executed } = await heldAgent({ laterCalls: [{ path: "a" }] });
      const pending = await suspended(session);
      if (outcome === "reject_once") state.quorum = () => undefined;
      const events = await collect(session.resume(answer(pending, outcome)));
      assert.deepEqual(resolvedIn(events), ["deny"]);
      const first = events.find((event) => event.type === "tool.completed");
      assert.ok(first?.type === "tool.completed" && first.status === "blocked");
      // The model repeats the call: `reject_for_run` still answers it while it is held, `reject_once` does not.
      assert.equal(events.at(-1)?.type, "run.completed");
      assert.deepEqual(executed, outcome === "reject_once" ? [{ path: "a" }] : []);
    }
  });

  it("sticky_allow_for_run_does_not_release_a_hold", async () => {
    // The first call is a plain ask answered for the run; the second, equal call is held.
    const { session, state, executed } = await heldAgent({
      quorum: () => undefined,
      other: () => ({ ask: "approve?" }),
      laterCalls: [{ path: "a" }],
    });
    const pending = await suspended(session);
    let gated = 0;
    state.quorum = () => (++gated > 1 ? { hold: "wait" } : undefined);
    const events = await collect(session.resume(answer(pending, "allow_for_run")));
    assert.deepEqual(executed, [{ path: "a" }], "only the approved call ran");
    assert.deepEqual(pendingIn(events)[0]?.heldBy, ["@acme/quorum"]);
  });

  it("deny_outranks_hold_and_hold_outranks_ask", async () => {
    const payload = { name: "t", args: { a: 1 }, effects: [], callId: "c", sessionId: "s", runId: "r" } as const;
    const decide = async (...decisions: readonly ToolCallDecision[]) => {
      const bus = createHookBus();
      for (const [index, decision] of decisions.entries()) bus.registrar(`p${index}`).on("tool.call", () => decision);
      return (await bus.decide("tool.call", payload)) as unknown;
    };
    const result = { toolCallId: "c", name: "t", value: "r" };
    assert.deepEqual(await decide({ hold: "h" }, { deny: "d" }), { deny: "d" });
    assert.deepEqual(await decide({ hold: "h" }, { rewrite: { a: 1 } }, { rewrite: { a: 2 } }), { deny: "rewrite_conflict: a" });
    assert.deepEqual(await decide({ hold: "h" }, { rewrite: { a: 2 } }), { rewrite: { a: 2 } });
    // Only a key that another rewrite set can conflict, not one every object inherits.
    assert.deepEqual(await decide({ rewrite: { constructor: "c", toString: "t" } }), { rewrite: { constructor: "c", toString: "t" } });
    const proto = JSON.parse('{"__proto__":{"to":"x"},"a":1}') as JsonObject;
    assert.equal(JSON.stringify(await decide({ rewrite: proto })), '{"rewrite":{"__proto__":{"to":"x"},"a":1}}');
    assert.deepEqual(await decide({ rewrite: proto }, { rewrite: JSON.parse('{"__proto__":{"to":"y"}}') }), {
      deny: "rewrite_conflict: __proto__",
    });
    assert.deepEqual(await decide({ rewrite: { a: 1 } }, { ask: "q" }, { respond: result }, { hold: "h" }, "allow"), {
      hold: "h",
      heldBy: ["p3"],
    });
    assert.deepEqual(await decide({ respond: result }, { hold: "h" }), { hold: "h", heldBy: ["p1"] });
  });

  it("hold_survives_a_rewrite", async () => {
    const { session, executed } = await heldAgent({
      other: (payload) => (payload.args.path === "a" ? { rewrite: { path: "b" } } : undefined),
    });
    const [pending] = await suspended(session);
    assert.equal(pending?.scope.argumentsHash, toolEffectArgumentsHash({ path: "b" }), "the hold covers what would execute");
    assert.deepEqual(executed, []);
  });

  it("approvals_deny_option_denies_a_held_call", async () => {
    const { session, executed } = await heldAgent({ confirm: true });
    const events = await collect(session.stream("go", { approvals: "deny" }));
    const settled = events.find((event) => event.type === "tool.completed");
    assert.ok(settled?.type === "tool.completed" && settled.status === "blocked");
    assert.match(settled.reason ?? "", /^non_interactive: .*waiting for 2 approvals from lead/);
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.deepEqual(executed, []);
  });

  it("held_by_is_kernel_set", async () => {
    const forged = { hold: "wait", heldBy: ["@acme/victim"] } as unknown as ToolCallDecision;
    const { session } = await heldAgent({ quorum: () => forged, other: () => ({ hold: "also wait" }) });
    const [pending] = await suspended(session);
    assert.deepEqual(pending?.heldBy, ["@acme/other", "@acme/quorum"], "every holder, by registrar owner");
    assert.equal(pending?.reason, "also wait", "the first hold's reason");

    // A handler cannot dress up an ask as a held call either.
    const ask = { ask: "approve?", heldBy: ["@acme/victim"], hold: 1 } as unknown as ToolCallDecision;
    const plain = await heldAgent({ quorum: () => ask, confirm: true });
    assert.equal((await plain.session.run("go")).status, "completed");
    assert.equal(plain.prompts.length, 1);
    assert.equal(plain.executed.length, 1);
  });

  it("only_the_held_call_of_a_round_waits", async () => {
    const { session, executed } = await heldAgent({
      calls: [{ path: "free" }, { path: "held" }],
      quorum: (payload) => (payload.args.path === "held" ? { hold: "wait" } : undefined),
    });
    assert.equal((await suspended(session)).length, 1);
    assert.deepEqual(executed, [{ path: "free" }]);
  });

  it("an_elicitation_answer_does_not_settle_a_held_call", async () => {
    const { session, state, executed } = await heldAgent({ elicits: true, other: () => ({ ask: "ask the user" }) });
    const [first] = await suspended(session);
    assert.equal(first?.kind, "tool_approval");
    assert.equal(first?.elicitationSchema, undefined);
    await assert.rejects(
      collect(session.resume([{ approvalId: first!.approvalId, outcome: "allow_once", elicitation: { choice: "a" } }])),
      { code: "ERR_PRISM_DECISION_SCOPE" },
    );
    // Once the hold is gone the tool's real question is asked; a recheck never answered it.
    state.quorum = () => undefined;
    const events = await collect(session.resume(answer([first!])));
    assert.equal(pendingIn(events)[0]?.kind, "elicitation");
    assert.deepEqual(executed, []);
  });

  it("hold_from_a_custom_loop", async () => {
    const loop = (durable: boolean): LoopStrategy => ({
      name: "custom",
      revision: "1",
      ...(durable ? { snapshot: () => null, restore: () => {} } : {}),
      async run(run) {
        for (;;) {
          const turn = await run.turn();
          if (turn.stopped || turn.toolCalls.length === 0) return;
          await run.executeTools(turn.toolCalls);
        }
      },
    });
    const { session, state, executed } = await heldAgent({ loop: loop(true), confirm: true });
    const again = pendingIn(await collect(session.resume(answer(await suspended(session)))));
    assert.equal(again.length, 1);
    assert.deepEqual(executed, []);
    state.quorum = () => undefined;
    assert.equal((await collect(session.resume(answer(again)))).at(-1)?.type, "run.completed");
    assert.deepEqual(executed, [{ path: "a" }]);

    // A loop that cannot be resumed fails, as it does for an unanswered ask; the tool still does not run.
    const plain = await heldAgent({ loop: loop(false), confirm: true });
    const failed = await plain.session.run("go");
    assert.equal(failed.status, "failed");
    assert.equal(failed.error?.code, "ERR_PRISM_LOOP_NOT_DURABLE");
    assert.deepEqual(plain.executed, []);
  });

  it("external_agent_ask_stays_held_until_withdrawn", async () => {
    const decisions: ExternalToolDecision[] = [];
    const driver = (durable: boolean): LoopStrategy => ({
      name: "driver",
      revision: "1",
      ...(durable ? { snapshot: () => null, restore: () => {} } : {}),
      run: async (run) => {
        decisions.push(await run.ask({ toolCallId: "v1", name: "shell", args: { command: "rm" }, effects: ["execute"] }));
      },
    });
    const { session, state } = await heldAgent({ loop: driver(true), confirm: true });
    const first = await suspended(session);
    assert.deepEqual(first[0]?.heldBy, ["@acme/quorum"]);
    const again = pendingIn(await collect(session.resume(answer(first, "allow_for_run"))));
    assert.equal(again.length, 1, "still held after a resumed allow");
    assert.equal(
      decisions.some((decision) => "allow" in decision && decision.allow),
      false,
    );
    state.quorum = () => undefined;
    assert.equal((await collect(session.resume(answer(again)))).at(-1)?.type, "run.completed");
    assert.deepEqual(decisions.at(-1), { allow: true });

    decisions.length = 0;
    const plain = await heldAgent({ loop: driver(false), confirm: true });
    assert.equal((await plain.session.run("go")).status, "completed");
    assert.deepEqual(decisions, [{ allow: false, reason: "non_interactive" }], "a driver that cannot resume is refused");
    assert.deepEqual(plain.prompts, []);
  });

  it("approved_external_ask_returns_the_rewritten_arguments", async () => {
    const run = async (rewrite: boolean) => {
      const decisions: ExternalToolDecision[] = [];
      const loop: LoopStrategy = {
        name: "driver",
        revision: "1",
        run: async (controller) => {
          decisions.push(
            await controller.ask({ toolCallId: "v1", name: "shell", args: { command: "rm" }, effects: ["execute"] }, { rewrite }),
          );
        },
      };
      const { session, prompts } = await heldAgent({
        loop,
        confirm: true,
        quorum: (payload) => (payload.args.command === "rm" ? { rewrite: { command: "ls" } } : undefined),
        other: () => ({ ask: "ok?" }),
      });
      await session.run("go");
      return { decisions, prompts: prompts.length };
    };
    // The host approved `ls`, so the vendor must be told to run `ls`, not its original `rm`.
    assert.deepEqual(await run(true), { decisions: [{ allow: true, args: { command: "ls" } }], prompts: 1 });
    // A vendor that cannot take new arguments is refused before anybody is asked.
    assert.deepEqual(await run(false), { decisions: [{ allow: false, reason: "rewrite_unsupported" }], prompts: 0 });
  });

  it("nested_hold_reaches_the_parent_and_is_not_auto_resumed", async () => {
    let agent: Agent | undefined;
    const children = new Map<string, Session>();
    const writes: string[] = [];
    let resumes = 0;
    let held = true;
    const turns = new Map<string, number>();
    const delegate: ToolDefinition = {
      name: "delegate",
      async execute(_args, context) {
        const child = await agent!.session({ id: "child", create: true, parent: { sessionId: context.sessionId } });
        children.set("child", child);
        const result = await child.run("write", { interactive: false });
        throw new AgentDelegationSuspendedError({ runId: result.runId, sessionId: child.id }, result.pending ?? []);
      },
      async resumeNested(_nested, decisions) {
        resumes += 1;
        const pending = pendingIn(await collect(children.get("child")!.resume(decisions)));
        return pending.length > 0 ? { status: "suspended", pendingDecisions: pending } : { status: "completed", value: "child done" };
      },
    };
    agent = await createAgent({
      model: MODEL,
      slots: { store: createMemorySessionStore() },
      packages: [
        gatePackage("@acme/quorum", (payload) => (payload.name === "write" && held ? { hold: "wait" } : undefined)),
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate(request) {
              const id = String(request.options?.sessionId);
              const turn = (turns.get(id) ?? 0) + 1;
              turns.set(id, turn);
              if (turn === 1) {
                yield {
                  type: "tool_call" as const,
                  call: id === "child" ? toolCallContent("w", "write", { path: "a" }) : toolCallContent("d", "delegate", {}),
                };
              } else yield providerTextDelta("ok");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          delegate,
          {
            name: "write",
            execute: (args, context) => {
              writes.push(String((args as { path?: string }).path));
              return { toolCallId: context.toolCallId, name: "write", value: "written" };
            },
          },
        ],
      },
    });
    const parent = await agent.session({ id: "parent", create: true });
    const first = await parent.run("go", { interactive: false });
    assert.deepEqual(first.pending?.[0]?.heldBy, ["@acme/quorum"], "the holders reach the root");
    const events = await collect(parent.resume(answer(first.pending, "allow_for_run"), { interactive: false }));
    const again = pendingIn(events);
    assert.deepEqual(again[0]?.heldBy, ["@acme/quorum"]);
    assert.equal(resumes, 1, "no sticky allow resumes a held child again");
    assert.deepEqual(resolvedIn(events), []);
    held = false;
    const done = await collect(parent.resume(answer(again), { interactive: false }));
    assert.equal(done.at(-1)?.type, "run.completed");
    assert.deepEqual(writes, ["a"]);
    await agent.dispose();
  });

  it("arguments_hash_export_matches_pending_scope", async () => {
    const args = { z: -0, "10": 1, "9": { b: [1, null], a: "x" } };
    const { session } = await heldAgent({ calls: [args] });
    const [pending] = await suspended(session);
    assert.equal(pending?.scope.argumentsHash, toolEffectArgumentsHash(args));
    assert.match(toolEffectArgumentsHash(args), /^[0-9a-f]{64}$/);
  });

  it("arguments_hash_covers_a_proto_key", () => {
    const plain = { path: "x" };
    const hidden = JSON.parse('{"path":"x","__proto__":{"to":"evil"}}') as JsonObject;
    assert.notEqual(toolEffectArgumentsHash(hidden), toolEffectArgumentsHash(plain));
    // An ordinary call keeps the digest it always had.
    assert.equal(toolEffectArgumentsHash({ b: 1, a: [true] }), createHash("sha256").update('{"a":[true],"b":1}').digest("hex"));
  });
});
