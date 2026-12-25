/**
 * Plan 255 Task 4: `session.close()` ends its live run first (abort `session_closed`, wait within
 * `limits.backgroundSettleMs`), a closing or closed handle refuses work, and `agent.dispose()` closes its sessions
 * together. Probe `kernel-run/p3.ts` (a, b).
 */
import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { agentRuntime } from "../agent-session/create-agent.js";
import {
  type Agent,
  AgentDisposedError,
  type LoopStrategy,
  type ModelProvider,
  type PackageAPI,
  type RunLedger,
  type RunResult,
  SESSION_CLOSED_CODE,
  type Session,
  SessionClosedError,
  type SessionStore,
  type ToolDefinition,
  type ToolResult,
  createAgent,
  createMemorySessionStore,
  definePackage,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { textProvider } from "../testing/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks for one `danger` call on each of `turns` turns, then answers text. */
function toolEachTurn(turns: number): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn <= turns) yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "danger", {}) };
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

/** A tool that records each execution and takes `ms`, honouring its signal unless `ignoreSignal`. */
function dangerTool(executed: string[], ms: number, ignoreSignal = false): ToolDefinition {
  return {
    name: "danger",
    parameters: { type: "object", properties: {} },
    async execute(_args, context) {
      executed.push(context.toolCallId);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        if (!ignoreSignal)
          context.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
      });
      return { toolCallId: context.toolCallId, name: "danger", value: "ran" };
    },
  };
}

function openCount(agent: Agent, session: Session): number {
  return [...agentRuntime(agent).openSessions].filter((handle) => handle === session).length;
}

describe("session.close() ends the live run (plan 255 Task 4)", () => {
  it("close_mid_run_then_dispose_runs_no_more_tools", async () => {
    // Probe p3 (a): before the fix dispose() resolved, then the run executed three tools and completed.
    const executed: string[] = [];
    const agent = await createAgent({
      model: MODEL,
      packages: [providerPackage("test-provider", [toolEachTurn(3)])],
      tools: { add: [dangerTool(executed, 5)] },
    });
    const session = await agent.session();
    const run = session.run("go");
    await sleep(10);
    await session.close();
    const afterClose = executed.length;
    await agent.dispose();
    const result = await run;
    assert.equal(executed.length, afterClose, "no tool runs after close() begins");
    assert.ok(executed.length < 3, `the run stopped early: ${JSON.stringify(executed)}`);
    assert.equal(result.status, "aborted");
    assert.equal(result.error?.code, "session_closed");
  });

  it("dispose_resolves_after_the_aborted_runs_writes", async () => {
    // Probe p3 (b): before the fix the log was DISPOSE RESOLVED → append message:tool → ledger run:aborted.
    const log: string[] = [];
    const inner = createMemorySessionStore();
    const store: SessionStore = new Proxy(inner, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== "append" || typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await sleep(15);
          const entry = args[0] as { kind?: string; message?: { role?: string } };
          if (entry.kind === "message" && entry.message?.role === "tool") log.push("append message:tool");
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const ledger: RunLedger = {
      async appendRun(record) {
        await sleep(15);
        if (record.status === "aborted") log.push("ledger run:aborted");
      },
      appendEvent: () => undefined,
      appendToolCall: () => undefined,
      appendUsage: () => undefined,
    };
    const agent = await createAgent({
      model: MODEL,
      slots: { store },
      runLedger: ledger,
      packages: [providerPackage("test-provider", [toolEachTurn(1)])],
      tools: { add: [dangerTool([], 500)] },
    });
    const session = await agent.session();
    const run = session.run("go");
    await sleep(120);
    await agent.dispose();
    log.push("DISPOSE RESOLVED");
    const result = await run;
    assert.equal(result.error?.code, "agent_disposed");
    assert.deepEqual(log, ["append message:tool", "ledger run:aborted", "DISPOSE RESOLVED"]);
  });

  it("closed_handle_refuses_run_with_session_closed", async () => {
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("test-provider", [textProvider()])] });
    const session = await agent.session();
    await session.run("first");
    await session.close();
    const refused = (error: unknown) => error instanceof SessionClosedError && error.code === SESSION_CLOSED_CODE;
    const drain = async (stream: AsyncIterable<unknown>) => {
      for await (const _event of stream);
    };
    await assert.rejects(session.run("again"), refused, "run");
    await assert.rejects(drain(session.stream("again")), refused, "stream");
    await assert.rejects(drain(session.resume([])), refused, "resume");
    await assert.rejects(session.continue(), refused, "continue");
    await assert.rejects(drain(session.continueStream()), refused, "continueStream");
    assert.throws(() => session.steer("more"), refused, "steer");
    await assert.rejects(session.compact(), refused, "compact");
    await assert.rejects(session.checkout(), refused, "checkout");
    await agent.dispose();
  });

  it("closed_handle_still_reads_entries", async () => {
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("test-provider", [textProvider()])] });
    const session = await agent.session();
    await session.run("first");
    await session.close();
    assert.ok((await session.entries()).length > 0);
    assert.ok((await session.messages()).length > 0);
    const fork = await session.fork();
    assert.ok((await fork.messages()).length > 0, "a fork of a closed handle is a read that opens a new handle");
    await agent.dispose();
  });

  it("close_bound_expires_and_session_leaves_registry_on_settle", async () => {
    const executed: string[] = [];
    const agent = await createAgent({
      model: MODEL,
      limits: { backgroundSettleMs: 50 },
      packages: [providerPackage("test-provider", [toolEachTurn(1)])],
      tools: { add: [dangerTool(executed, 0)] },
      // A recording hook keeps the run for 2× the bound: it gets a grace after an abort, a gate does not.
      hooks: (registrar) =>
        registrar.on("message.append", (message) => (message.role === "assistant" ? sleep(100).then(() => undefined) : undefined)),
    });
    const session = await agent.session();
    const closed: string[] = [];
    void (async () => {
      for await (const event of agent.subscribe()) if (event.type === "session.closed") closed.push(event.sessionId);
    })();
    const run = session.run("go");
    await sleep(10);
    const startedAt = performance.now();
    await session.close();
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed >= 40 && elapsed < 95, `close() resolves at the bound, not the tool: ${elapsed}ms`);
    assert.equal(openCount(agent, session), 1, "the run is live, so the handle stays registered");
    assert.deepEqual(closed, []);
    const result = await run;
    await sleep(0);
    assert.equal(result.error?.code, "session_closed");
    assert.deepEqual(executed, [], "the gated call is denied, not executed");
    assert.equal(openCount(agent, session), 0, "the handle leaves once its run settled");
    assert.deepEqual(closed, [session.id]);
    await agent.dispose();
  });

  it("dispose_closes_sessions_concurrently", async () => {
    let api!: PackageAPI<any>;
    const agent = await createAgent({
      model: MODEL,
      limits: { backgroundSettleMs: 5_000 },
      packages: [
        definePackage<any>({
          name: "@acme/bg",
          version: "1.0.0",
          requires: { api: 2 },
          capabilities: ["background"] as never,
          setup(prism) {
            api = prism;
            prism.commands.register({
              name: "work",
              description: "100 ms of background work",
              run: (_args, ctx) => {
                ctx.session?.background("work", () => sleep(100));
                return "ok";
              },
            });
          },
        }),
        providerPackage("test-provider", [textProvider()]),
      ],
    });
    assert.ok(api);
    const sessions = await Promise.all([0, 1, 2].map(() => agent.session()));
    for (const session of sessions) await agent.commands.run("work", {}, { session });
    const startedAt = performance.now();
    await agent.dispose();
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed < 250, `dispose waits for the slowest session, not the sum: ${elapsed}ms`);
  });

  it("closed_handle_denies_tools_from_a_loop_that_ignores_its_signal", async () => {
    const executed: string[] = [];
    const results: ToolResult[] = [];
    let session!: Session;
    const ignoringAbort: LoopStrategy = {
      name: "ignoring-abort",
      revision: "1",
      async run(run) {
        const turn = await run.turn();
        void session.close();
        // The run is aborted now; a loop that ignores the signal must get denials, not execution.
        results.push(...(await run.executeTools(turn.toolCalls)));
        results.push(...(await run.executeTools(turn.toolCalls)));
      },
    };
    const agent = await createAgent({
      model: MODEL,
      slots: { loop: ignoringAbort },
      packages: [providerPackage("test-provider", [toolEachTurn(1)])],
      tools: { add: [dangerTool(executed, 0)] },
    });
    session = await agent.session();
    await session.run("go");
    assert.deepEqual(executed, [], "no tool runs after close() starts");
    assert.ok(results.length >= 2);
    assert.ok(
      results.every((entry) => entry.error?.code === "session_closed"),
      JSON.stringify(results),
    );
    await agent.dispose();
  });

  it("close_keeps_async_delegation_grace", async () => {
    // A detached child run tracked as the parent's background work (the async delegate shape) finishes within the
    // parent's `backgroundSettleMs`: the parent settles its background before it closes its children.
    let childResult: RunResult | undefined;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        await sleep(40);
        yield providerTextDelta("child answer");
        yield providerDone();
      },
    };
    const agent = await createAgent({
      model: MODEL,
      limits: { backgroundSettleMs: 1_000 },
      packages: [
        definePackage<any>({
          name: "@acme/delegate-like",
          version: "1.0.0",
          requires: { api: 2 },
          capabilities: ["sessions", "background"] as never,
          setup(prism) {
            prism.commands.register({
              name: "spawn",
              description: "an async child run",
              run: async (_args, ctx) => {
                const parent = ctx.session;
                if (!parent) throw new Error("spawn needs a session");
                const child = await prism.sessions.open({ parent: { sessionId: parent.id } });
                parent.background("delegate:child", async () => {
                  childResult = await child.run("child task");
                });
                return "started";
              },
            });
          },
        }),
        providerPackage("test-provider", [provider]),
      ],
    });
    const parent = await agent.session();
    await agent.commands.run("spawn", {}, { session: parent });
    await parent.close();
    assert.equal(childResult?.status, "completed", JSON.stringify(childResult?.error));
    await agent.dispose();
  });

  it("subscribe_on_closed_handle_is_done", async () => {
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("test-provider", [textProvider()])] });
    const session = await agent.session();
    await session.close();
    const events: unknown[] = [];
    for await (const event of session.subscribe()) events.push(event);
    assert.deepEqual(events, []);
    await agent.dispose();
  });

  it("fork_after_dispose_throws", async () => {
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("test-provider", [textProvider()])] });
    const session = await agent.session();
    await session.run("first");
    await agent.dispose();
    await assert.rejects(session.fork(), AgentDisposedError);
  });
});
