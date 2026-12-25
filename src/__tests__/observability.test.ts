import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { AgentEvent, ProviderRequest } from "../index.js";
import { createAgent, createToolRegistry, dispatchToolCall, providerDone, providerTextDelta } from "../index.js";
import { createProviderTurnMetadata, readProviderHttpStatus } from "../observability.js";
import { mockProvider } from "../testing/index.js";

describe("observability helpers", () => {
  it("createProviderTurnMetadata reads requestId from metadata then sessionId", () => {
    const model = { provider: "mock", model: "demo" };
    const fromMetadata = createProviderTurnMetadata({ model, messages: [], metadata: { requestId: "req_meta" } }, "mock", {
      attempt: 2,
      latencyMs: 10,
    });
    assert.equal(fromMetadata.requestId, "req_meta");
    assert.equal(fromMetadata.attempt, 2);
    assert.equal(fromMetadata.latencyMs, 10);

    const fromSession = createProviderTurnMetadata({ model, messages: [], options: { sessionId: "sess_1" } } as ProviderRequest, "mock");
    assert.equal(fromSession.requestId, "sess_1");
    assert.equal(fromSession.tools?.count, 0);
    assert.match(fromSession.tools?.idsHash ?? "", /^sha256:[0-9a-f]{64}$/);
  });

  it("hashes request tool names in order and never stores args", () => {
    const model = { provider: "mock", model: "demo" };
    const echo = {
      name: "echo",
      parameters: { type: "object" as const, properties: {} },
      execute() {
        return { toolCallId: "x", name: "echo" };
      },
    };
    const secret = {
      name: "secret",
      parameters: { type: "object" as const, properties: {} },
      execute() {
        return { toolCallId: "x", name: "secret" };
      },
    };
    const first = createProviderTurnMetadata({ model, messages: [], tools: [echo, secret] }, "mock");
    const same = createProviderTurnMetadata({ model, messages: [], tools: [echo, secret] }, "mock");
    const swapped = createProviderTurnMetadata({ model, messages: [], tools: [secret, echo] }, "mock");
    assert.equal(first.tools?.count, 2);
    assert.equal(first.tools?.idsHash, same.tools?.idsHash);
    assert.notEqual(first.tools?.idsHash, swapped.tools?.idsHash);
    assert.equal(JSON.stringify(first.tools).includes("arguments"), false);
  });

  it("readProviderHttpStatus reads numeric error codes", () => {
    assert.equal(readProviderHttpStatus({ message: "rate limited", code: 429 }), 429);
    assert.equal(readProviderHttpStatus({ message: "bad" }), undefined);
  });
});

describe("provider turn agent events", () => {
  it("emits provider_turn_started and provider_turn_finished with metadata", async () => {
    const session = await (
      await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [mockProvider([[providerTextDelta("hi"), providerDone({ inputTokens: 1, outputTokens: 2 })]])],
      })
    ).session();

    const reader = (async () => {
      const events: AgentEvent[] = [];
      for await (const event of session.subscribe()) events.push(event);
      return events;
    })();
    await session.run("hello");
    const events = await reader;

    const started = events.find((event) => event.type === "turn.started");
    const finished = events.find((event) => event.type === "turn.completed");
    assert.ok(started?.type === "turn.started");
    assert.ok(finished?.type === "turn.completed");
    assert.equal(started?.metadata?.providerId, "mock");
    assert.equal(started?.metadata?.attempt, 1);
    assert.equal(typeof finished?.metadata?.latencyMs, "number");
    assert.deepEqual(finished.usage, { inputTokens: 1, outputTokens: 2 });
  });
});

describe("tool execution metadata", () => {
  it("includes durationMs and status on finished error and blocked events", async () => {
    const events: AgentEvent[] = [];
    const registry = createToolRegistry([
      {
        name: "echo",
        execute(_args, ctx) {
          return { toolCallId: ctx.toolCallId, name: "echo" };
        },
      },
      {
        name: "boom",
        execute() {
          throw new Error("fail");
        },
      },
    ]);
    const context = { sessionId: "s1", runId: "r1", toolCallId: "c1" };
    const emit = (event: AgentEvent) => {
      events.push(event);
    };

    await dispatchToolCall({
      call: { type: "tool_call", id: "c1", name: "echo", arguments: {} },
      registry,
      context,
      emit,
    });
    await dispatchToolCall({
      call: { type: "tool_call", id: "c2", name: "boom", arguments: {} },
      registry,
      context,
      emit,
    });
    await dispatchToolCall({
      call: { type: "tool_call", id: "c3", name: "missing", arguments: {} },
      registry,
      context,
      emit,
    });

    const finished = events.find((event) => event.type === "tool.completed");
    const error = events.find((event) => event.type === "tool.completed" && event.status === "error");
    const blocked = events.find((event) => event.type === "tool.completed" && event.status === "blocked");
    assert.equal(finished?.type === "tool.completed" ? finished.metadata.status : undefined, "finished");
    assert.equal(error?.type === "tool.completed" ? error.metadata.status : undefined, "error");
    assert.equal(blocked?.type === "tool.completed" ? blocked.metadata.status : undefined, "blocked");
    assert.equal(typeof (finished?.type === "tool.completed" ? finished.metadata.durationMs : undefined), "number");
    assert.equal(typeof (error?.type === "tool.completed" ? error.metadata.durationMs : undefined), "number");
    assert.equal(typeof (blocked?.type === "tool.completed" ? blocked.metadata.durationMs : undefined), "number");
  });
});
