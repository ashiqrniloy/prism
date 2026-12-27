import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  type AgentConfig,
  AgentConfigError,
  type AgentEvent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type RunLedger,
  type RunRecord,
  type RunResult,
  type AgentEventRecord,
  type ToolCallRecord,
  type UsageRecord,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

function recordingLedger() {
  const runs: RunRecord[] = [];
  const events: AgentEventRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const usage: UsageRecord[] = [];
  const ledger: RunLedger = {
    appendRun(record) {
      runs.push(record);
    },
    appendEvent(record) {
      events.push(record);
    },
    appendToolCall(record) {
      toolCalls.push(record);
    },
    appendUsage(record) {
      usage.push(record);
    },
  };
  return { runs, events, toolCalls, usage, ledger };
}

function textOfRequest(request: Parameters<ModelProvider["generate"]>[0]): string {
  return request.messages.flatMap((message) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))).join("\n");
}

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("run trace id end to end (plan 269 Task 2)", () => {
  it("run_ledger_records_carry_trace_id", async () => {
    const recorded = recordingLedger();
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call" as const, call: toolCallContent("call-1", "echo", { text: "hi" }) };
          yield providerDone({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
          return;
        }
        yield providerTextDelta("done");
        yield providerDone({ inputTokens: 5, outputTokens: 6, totalTokens: 11 });
      },
    };
    const agent = await createAgent({
      id: "trace-agent",
      model: MODEL,
      packages: [providerPackage("trace-provider", [provider])],
      tools: {
        add: [
          {
            name: "echo",
            parameters: { type: "object", properties: { text: { type: "string" } } },
            execute: (args, context) => ({ toolCallId: context.toolCallId, name: "echo", value: args }),
          },
        ],
      },
      runLedger: recorded.ledger,
    });
    const result = await (await agent.session()).run("go");
    assert.equal(result.status, "completed");
    assert.match(result.traceId ?? "", /^[0-9a-f]{32}$/);
    assert.notEqual(result.traceId, "0".repeat(32));

    const traceId = result.traceId;
    assert.ok(recorded.runs.length >= 2, "start and finish run rows are written");
    assert.ok(recorded.runs.every((row) => row.traceId === traceId));
    assert.ok(recorded.events.length > 0);
    assert.ok(recorded.events.every((row) => row.traceId === traceId));
    assert.ok(recorded.toolCalls.length > 0, "the tool call wrote rows");
    assert.ok(recorded.toolCalls.every((row) => row.traceId === traceId));
    assert.ok(recorded.usage.length > 0, "provider and run-total usage rows are written");
    assert.ok(recorded.usage.every((row) => row.traceId === traceId));
    const started = recorded.events.find((row) => row.type === "run.started");
    assert.ok(started, "a run.started event was recorded");
    assert.equal((started.event as Extract<AgentEvent, { type: "run.started" }>).traceId, traceId);
    await agent.dispose();
  });

  it("invalid_trace_id_fails_before_any_event", async () => {
    const recorded = recordingLedger();
    const seen: AgentEvent[] = [];
    const config: AgentConfig = {
      id: "invalid-trace-agent",
      model: MODEL,
      packages: [
        providerPackage("invalid-trace-provider", [
          {
            id: "mock",
            async *generate() {
              yield providerDone();
            },
          },
        ]),
      ],
      hooks: (hooks) => hooks.on("run.started", (event) => void seen.push(event)),
      runLedger: recorded.ledger,
    };
    const agent = await createAgent(config);
    const session = await agent.session();
    for (const traceId of ["", "bad\ntrace", "x".repeat(129), "\u0000"]) {
      await assert.rejects(session.run("go", { traceId }), (error: unknown) => {
        assert.ok(error instanceof AgentConfigError);
        assert.equal(error.code, "invalid_trace_id");
        return true;
      });
    }
    assert.equal(seen.length, 0);
    assert.equal(recorded.runs.length + recorded.events.length + recorded.toolCalls.length + recorded.usage.length, 0);
    await agent.dispose();
  });

  it("child_run_inherits_trace_id_through_charge_to", async () => {
    let childResult: RunResult | undefined;
    let parentTurns = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        if (textOfRequest(request).includes("child work")) {
          yield providerTextDelta("child answer");
          yield providerDone();
          return;
        }
        parentTurns += 1;
        if (parentTurns === 1) {
          yield { type: "tool_call" as const, call: toolCallContent("spawn-1", "spawn", {}) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("parent answer");
        yield providerDone();
      },
    };
    const spawner = definePackage({
      name: "@test/trace-spawner",
      version: "1.0.0",
      requires: { api: 4 },
      capabilities: ["sessions"],
      setup(prism) {
        prism.tools.register({
          name: "spawn",
          parameters: {},
          async execute(_args, context) {
            if (!context.session) throw new Error("spawn requires a session view");
            const child = await prism.sessions.open({ parent: { sessionId: context.sessionId! } });
            childResult = await child.run("child work", { chargeTo: context.session });
            return { toolCallId: context.toolCallId, name: "spawn", value: childResult.status };
          },
        });
      },
    });
    const agent = await createAgent({
      id: "trace-parent",
      model: MODEL,
      packages: [providerPackage("trace-spawner-provider", [provider]), spawner],
      slots: { store: createMemorySessionStore() },
    });
    const parent = await agent.session();
    const result = await parent.run("spawn", { traceId: "host-parent-trace" });
    assert.equal(result.status, "completed");
    assert.equal(result.traceId, "host-parent-trace");
    assert.equal(childResult?.status, "completed");
    assert.equal(childResult?.traceId, result.traceId, "the child inherits the active ancestor's trace id");
    await agent.dispose();
  });

  it("resume_keeps_the_suspended_runs_trace_id", async () => {
    const recorded = recordingLedger();
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", { value: "ok" }) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("finished");
        yield providerDone();
      },
    };
    const agent = await createAgent({
      id: "trace-resume-agent",
      model: MODEL,
      packages: [providerPackage("trace-resume-provider", [provider])],
      slots: { store: createMemorySessionStore() },
      hooks: askEveryTool(),
      runLedger: recorded.ledger,
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: (args, context) => ({ toolCallId: context.toolCallId, name: "write", value: args }),
          },
        ],
      },
    });
    const session = await agent.session();
    const suspended = await session.run("go", { traceId: "host-resume-trace" });
    assert.equal(suspended.status, "suspended");
    assert.equal(suspended.traceId, "host-resume-trace");
    assert.equal(suspended.runState?.traceId, "host-resume-trace");
    const decision = suspended.pending![0]!;
    const events = await collect(
      session.resume([{ approvalId: decision.approvalId, outcome: "allow_once" as const }], { interactive: false }),
    );
    const resumedStart = events.find((event): event is Extract<AgentEvent, { type: "run.started" }> => event.type === "run.started");
    assert.equal(resumedStart?.traceId, "host-resume-trace");
    assert.ok(recorded.runs.every((row) => row.traceId === "host-resume-trace"));
    assert.ok(recorded.events.every((row) => row.traceId === "host-resume-trace"));
    await agent.dispose();
  });
});
