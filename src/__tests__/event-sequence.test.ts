import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  type AgentEvent,
  type AgentEventRecord,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  type RunLedger,
  type RunRecord,
  type RunResult,
  toolCallContent,
  type ToolCallRecord,
  type UsageRecord,
} from "../index.js";
import { EventSubscriber } from "../agent-session/event-subscriber.js";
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

async function collect(stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function subscriber(options: ConstructorParameters<typeof EventSubscriber>[1] = {}): EventSubscriber {
  return new EventSubscriber("s1", options, () => {});
}

async function drain(sub: EventSubscriber): Promise<AgentEvent[]> {
  sub.close();
  const events: AgentEvent[] = [];
  for await (const event of sub) events.push(event);
  return events;
}

const delta = (text: string, seq: number): AgentEvent => ({
  type: "message.delta",
  sessionId: "s1",
  runId: "r1",
  seq,
  content: { type: "text", text },
});

const progress = (toolCallId: string, value: number, seq: number): AgentEvent => ({
  type: "tool.progress",
  sessionId: "s1",
  runId: "r1",
  seq,
  toolCallId,
  name: "t",
  progress: value,
});

describe("live event sequence numbers (plan 269 Task 3)", () => {
  it("run_events_carry_increasing_seq_from_one", async () => {
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        yield providerTextDelta("hi");
        yield providerDone();
      },
    };
    const agent = await createAgent({
      id: "seq-agent",
      model: MODEL,
      packages: [providerPackage("seq-provider", [provider])],
    });
    const session = await agent.session();
    const events = await collect(session.stream("go"));
    const runEvents = events.filter((event) => "runId" in event && typeof event.runId === "string" && event.runId.length > 0);
    assert.ok(runEvents.length >= 4);
    assert.equal(runEvents[0]?.type, "run.started");
    assert.equal(runEvents[0]?.seq, 1);
    assert.deepEqual(
      runEvents.map((event) => event.seq),
      runEvents.map((_, index) => index + 1),
    );
    assert.equal(events.at(-1)?.seq, runEvents.length);
    await agent.dispose();
  });

  it("drop_oldest_subscriber_sees_a_gap_in_seq", async () => {
    const sub = subscriber({ maxQueuedEvents: 3, overflow: "drop_oldest" });
    sub.push(delta("1", 1));
    assert.equal((await sub.next()).value?.seq, 1);
    for (let seq = 2; seq <= 6; seq += 1) sub.push(delta(String(seq), seq));
    const remaining = await drain(sub);
    assert.deepEqual(
      remaining.map((event) => event.seq),
      [4, 5, 6],
      "dropped seq 2 and 3 leave a visible gap from the delivered seq 1",
    );
  });

  it("drop_newest_subscriber_keeps_events_unchanged_and_leaves_a_gap", async () => {
    const sub = subscriber({ maxQueuedEvents: 3, overflow: "drop_newest" });
    sub.push(delta("1", 1));
    assert.equal((await sub.next()).value?.seq, 1);
    for (let seq = 2; seq <= 6; seq += 1) sub.push(delta(String(seq), seq));
    const remaining = await drain(sub);
    assert.deepEqual(
      remaining.map((event) => event.seq),
      [2, 3, 4],
    );
  });

  it("coalesced_delta_carries_seq_from", async () => {
    const sub = subscriber();
    sub.push(delta("a", 1));
    sub.push(delta("b", 2));
    sub.push(delta("c", 3));
    const merged = await drain(sub);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.seq, 3);
    assert.equal(merged[0]?.seqFrom, 1);
    assert.deepEqual(merged[0]?.type === "message.delta" ? merged[0].content : undefined, { type: "text", text: "abc" });

    const progressSub = subscriber();
    progressSub.push(progress("call-1", 1, 1));
    progressSub.push(progress("call-1", 2, 2));
    progressSub.push(progress("call-1", 3, 3));
    const progressEvents = await drain(progressSub);
    assert.equal(progressEvents.length, 1);
    assert.equal(progressEvents[0]?.seq, 3);
    assert.equal(progressEvents[0]?.seqFrom, 1);
    assert.equal(
      progressEvents[0]?.type === "tool.progress" ? progressEvents[0].progress : undefined,
      3,
    );
  });

  it("ledger_sequence_equals_live_seq", async () => {
    const recorded = recordingLedger();
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        yield providerTextDelta("hello");
        yield providerDone({ inputTokens: 2, outputTokens: 3, totalTokens: 5 });
      },
    };
    const agent = await createAgent({
      id: "seq-ledger-agent",
      model: MODEL,
      packages: [providerPackage("seq-ledger-provider", [provider])],
      runLedger: recorded.ledger,
    });
    const session = await agent.session();
    const live = await collect(session.stream("go"));
    const liveSeq = live.filter((event) => event.seq !== undefined).map((event) => event.seq);
    assert.deepEqual(
      recorded.events.map((record) => record.sequence),
      liveSeq,
    );
    assert.ok(recorded.events.every((record) => record.sequence === record.event.seq));
    await agent.dispose();
  });

  it("resume_continues_seq_and_ledger_sequence", async () => {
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
      id: "seq-resume-agent",
      model: MODEL,
      packages: [providerPackage("seq-resume-provider", [provider])],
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
    const first = await collect(session.stream("go"));
    const suspended = first.find((event) => event.type === "run.suspended");
    assert.ok(suspended);
    const runId = suspended.runId;
    const suspendedSeq = suspended.seq;
    assert.equal(typeof suspendedSeq, "number");
    const pending = (await session.entries()).find((entry) => entry.kind === "suspended_run");
    assert.ok(pending);
    const pendingDecisions =
      pending.kind === "suspended_run"
        ? ((pending.data as { state: { pendingCalls?: { approvalId: string }[] } }).state.pendingCalls ?? []).map((entry) => entry.approvalId)
        : [];
    assert.equal(pendingDecisions.length, 1);
    const resumed = await collect(
      session.resume([{ approvalId: pendingDecisions[0]!, outcome: "allow_once" as const }], { interactive: false }),
    );
    const resumedRunEvents = resumed.filter((event) => "runId" in event && event.runId === runId);
    assert.equal(resumedRunEvents[0]?.type, "decision.resolved");
    assert.equal(resumedRunEvents[0]?.seq, (suspendedSeq as number) + 1);
    for (let index = 1; index < resumedRunEvents.length; index += 1) {
      assert.equal(resumedRunEvents[index]?.seq, (resumedRunEvents[index - 1]!.seq as number) + 1);
    }
    const combined = [...first.filter((event) => event.runId === runId), ...resumedRunEvents];
    const ledgerForRun = recorded.events.filter((record) => record.runId === runId);
    assert.deepEqual(
      ledgerForRun.map((record) => record.sequence),
      combined.map((event) => event.seq),
    );
    await agent.dispose();
  });

  it("events_without_run_have_no_seq", async () => {
    const agent = await createAgent({ id: "no-run-seq-agent", model: MODEL });
    const seen: AgentEvent[] = [];
    const subscription = agent.subscribe({ overflow: "close" });
    const reader = (async () => {
      for await (const event of subscription) {
        seen.push(event);
        if (event.type === "session.opened") break;
      }
    })();
    const session = await agent.session();
    await reader;
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.type, "session.opened");
    assert.equal(seen[0]?.runId, "");
    assert.equal(seen[0]?.seq, undefined);
    assert.equal(Object.hasOwn(seen[0]!, "seq"), false);
    await session.close();
    await agent.dispose();
  });
});
