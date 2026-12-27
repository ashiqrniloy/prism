import { test } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, PendingDecision } from "@arnilo/prism";
import { initialAgentView, reduceAgentEvent } from "../index.js";

const event = <T extends AgentEvent>(value: T): T => value;
const base = (type: string, sessionId = "s1", runId = "r1") => ({ type, sessionId, runId }) as unknown as AgentEvent;

function required<T>(value: T | undefined, label: string): T {
  assert.ok(value !== undefined, `expected ${label}`);
  return value;
}

function session(view: ReturnType<typeof initialAgentView>, id = "s1") {
  return required(view.sessions[id], `session ${id}`);
}

const decision: PendingDecision = {
  approvalId: "a1",
  kind: "tool_approval",
  toolCallId: "c1",
  scope: { toolName: "write" },
  reason: "Tool side effect requires approval",
};

test("reducer_builds_messages_from_deltas_and_final", () => {
  let view = initialAgentView();
  view = reduceAgentEvent(view, event({ type: "run.started", sessionId: "s1", runId: "r1", traceId: "abc123" }));
  view = reduceAgentEvent(view, event({ type: "message.delta", sessionId: "s1", runId: "r1", content: { type: "text", text: "hel" } }));
  view = reduceAgentEvent(view, event({ type: "message.delta", sessionId: "s1", runId: "r1", content: { type: "text", text: "lo" } }));
  const streaming = session(view);
  assert.equal(streaming.messages.length, 1);
  assert.equal(required(streaming.messages[0], "message 0").role, "assistant");
  assert.equal(required(streaming.messages[0], "message 0").text, "hello");
  assert.equal(required(streaming.messages[0], "message 0").streaming, true);

  view = reduceAgentEvent(
    view,
    event({
      type: "message.completed",
      sessionId: "s1",
      runId: "r1",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "final hello" }] },
    }),
  );
  view = reduceAgentEvent(
    view,
    event({
      type: "message.completed",
      sessionId: "s1",
      runId: "r1",
      message: { id: "u1", role: "user", content: [{ type: "text", text: "question" }] },
    }),
  );
  const messages = session(view).messages;
  assert.deepEqual(
    messages.map(({ id, role, text, streaming: live }) => ({ id, role, text, live })),
    [
      { id: "m1", role: "assistant", text: "final hello", live: false },
      { id: "u1", role: "user", text: "question", live: false },
    ],
  );
  // Pure: the earlier view still holds the streamed value.
  assert.equal(required(streaming.messages[0], "message 0").text, "hello");
});

test("reducer_tracks_tool_call_lifecycle", () => {
  let view = initialAgentView();
  view = reduceAgentEvent(
    view,
    event({
      type: "tool.started",
      sessionId: "s1",
      runId: "r1",
      call: { type: "tool_call", id: "c1", name: "write", arguments: { path: "x" } },
    }),
  );
  assert.deepEqual(session(view).toolCalls.c1, { id: "c1", name: "write", status: "started" });

  view = reduceAgentEvent(
    view,
    event({
      type: "tool.progress",
      sessionId: "s1",
      runId: "r1",
      toolCallId: "c1",
      name: "write",
      progress: { percent: 50 },
      metadata: { stage: "disk" },
    }),
  );
  assert.deepEqual(session(view).toolCalls.c1.progress, { percent: 50 });
  assert.deepEqual(session(view).toolCalls.c1.progressMetadata, { stage: "disk" });
  assert.equal(session(view).toolCalls.c1.status, "started");

  view = reduceAgentEvent(
    view,
    event({
      type: "tool.completed",
      sessionId: "s1",
      runId: "r1",
      toolCallId: "c1",
      name: "write",
      result: { toolCallId: "c1", name: "write", content: [{ type: "text", text: "wrote x" }] },
      metadata: { durationMs: 42, status: "finished" },
      status: "finished",
    }),
  );
  const call = session(view).toolCalls.c1;
  assert.equal(call.status, "finished");
  assert.equal(call.summary, "wrote x");
  assert.equal(call.durationMs, 42);
});

test("reducer_lists_and_clears_pending_decisions", () => {
  const view0 = initialAgentView();
  const view = reduceAgentEvent(
    view0,
    event({
      type: "run.suspended",
      sessionId: "s1",
      runId: "r1",
      version: 1,
      interruption: {
        kind: "tool_approval",
        reason: "Tool side effect requires approval",
        toolCallId: "c1",
        toolName: "write",
        pendingDecisions: [decision],
      },
    }),
  );
  assert.deepEqual(session(view).pending, [decision]);
  assert.equal(session(view).runs.r1.status, "suspended");

  const cleared = reduceAgentEvent(
    view,
    event({
      type: "decision.resolved",
      sessionId: "s1",
      runId: "r1",
      decisions: [{ toolCallId: "c1", outcome: "allow" }],
      via: "resume",
    }),
  );
  assert.deepEqual(session(cleared).pending, []);
  assert.equal(session(cleared).runs.r1.status, "suspended");

  const resumed = reduceAgentEvent(view, event({ type: "run.started", sessionId: "s1", runId: "r1", resumed: true, traceId: "trace-1" }));
  assert.deepEqual(session(resumed).pending, []);
  assert.equal(session(resumed).runs.r1.status, "running");
  assert.equal(session(resumed).runs.r1.traceId, "trace-1");
  // Original view is unchanged.
  assert.deepEqual(session(view).pending, [decision]);
});

test("reducer_records_seq_gaps", () => {
  let view = initialAgentView();
  view = reduceAgentEvent(view, { ...base("message.delta"), seq: 1, content: { type: "text", text: "a" } } as AgentEvent);
  view = reduceAgentEvent(view, { ...base("message.delta"), seq: 4, content: { type: "text", text: "d" } } as AgentEvent);
  assert.deepEqual(session(view).gaps, [{ runId: "r1", from: 2, to: 3 }]);

  // A coalesced event's seqFrom marks the first absorbed event, so it does not create a gap.
  let coalesced = initialAgentView();
  coalesced = reduceAgentEvent(coalesced, { ...base("message.delta"), seq: 1, content: { type: "text", text: "a" } } as AgentEvent);
  coalesced = reduceAgentEvent(coalesced, {
    ...base("message.delta"),
    seq: 5,
    seqFrom: 2,
    content: { type: "text", text: "e" },
  } as AgentEvent);
  assert.deepEqual(session(coalesced).gaps, []);

  // Runs are tracked separately.
  let runs = initialAgentView();
  runs = reduceAgentEvent(runs, { ...base("message.delta"), seq: 1, content: { type: "text", text: "a" } } as AgentEvent);
  runs = reduceAgentEvent(runs, { ...base("message.delta", "s1", "r2"), seq: 3, content: { type: "text", text: "b" } } as AgentEvent);
  assert.deepEqual(session(runs).gaps, [{ runId: "r2", from: 1, to: 2 }]);
});

test("reducer_ignores_unknown_events_boundedly", () => {
  let view = initialAgentView();
  for (let index = 0; index < 110; index += 1) {
    view = reduceAgentEvent(view, { type: "future.event", index } as unknown as AgentEvent);
  }
  assert.equal(view.other.length, 100);
  assert.deepEqual(view.other[0], { type: "future.event", index: 10 });
  assert.deepEqual(view.other[99], { type: "future.event", index: 109 });

  // Malformed values and prototype keys also land in `other` without throwing.
  view = reduceAgentEvent(view, null as unknown as AgentEvent);
  view = reduceAgentEvent(view, { type: "toString" } as unknown as AgentEvent);
  assert.equal(view.other.length, 100);
  assert.deepEqual(view.other.at(-1), { type: "toString" });

  // A known event with no modelled payload stays out of `other`.
  const before = view.other.length;
  view = reduceAgentEvent(
    view,
    event({
      type: "turn.started",
      sessionId: "s1",
      runId: "r1",
      turn: 1,
      metadata: { providerId: "mock", model: { provider: "mock", model: "m" } },
    }),
  );
  assert.equal(view.other.length, before);
});

test("reducer_accumulates_usage_and_run_trace_without_double_counting", () => {
  let view = initialAgentView();
  view = reduceAgentEvent(view, event({ type: "run.started", sessionId: "s1", runId: "r1", traceId: "trace-1" }));
  view = reduceAgentEvent(
    view,
    event({
      type: "turn.completed",
      sessionId: "s1",
      runId: "r1",
      turn: 1,
      metadata: { providerId: "mock", model: { provider: "mock", model: "m" } },
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 1 },
    }),
  );
  view = reduceAgentEvent(
    view,
    event({
      type: "run.completed",
      sessionId: "s1",
      runId: "r1",
      status: "completed",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 1 },
    }),
  );
  assert.deepEqual(session(view).usage, {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    cacheReadTokens: 3,
    cacheWriteTokens: 1,
  });
  assert.equal(session(view).runs.r1.status, "completed");
  assert.equal(session(view).runs.r1.traceId, "trace-1");

  // A run that only reports its run total (no turn events) still counts it.
  view = reduceAgentEvent(
    view,
    event({
      type: "run.completed",
      sessionId: "s1",
      runId: "r2",
      status: "completed",
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    }),
  );
  assert.deepEqual(session(view).usage, {
    inputTokens: 12,
    outputTokens: 6,
    totalTokens: 18,
    cacheReadTokens: 3,
    cacheWriteTokens: 1,
  });
});

test("a_delta_that_only_adds_citations_or_a_server_tool_opens_no_message", () => {
  let view = reduceAgentEvent(initialAgentView(), event({ type: "run.started", sessionId: "s1", runId: "r1", traceId: "abc123" }));
  for (const content of [
    { type: "text", text: "", citations: [{ url: "https://example.com", start: -2, end: 0 }] },
    { type: "server_tool", id: "s", name: "web_search", status: "running" },
  ] as const) {
    view = reduceAgentEvent(view, event({ type: "message.delta", sessionId: "s1", runId: "r1", content }));
  }
  assert.deepEqual(session(view).messages, []);
});
