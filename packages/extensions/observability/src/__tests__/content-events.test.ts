/** `content: "redacted"`: what leaves, in which shape, and how much of it. */
import { describe, it, jest } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  type AgentEvent,
  type ContentBlock,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  definePackage,
  type JsonValue,
  type ModelProvider,
  type ToolResult,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { utf8ByteLength } from "@arnilo/prism/util";
import packs from "../../../guardrail-packs/src/index.js";
import { boundContent, boundMessages, messageContent } from "../content.js";
import {
  createInMemoryTelemetry,
  createInstrumentationParts,
  createObservabilityDefinition,
  type InMemoryTelemetry,
  type ObservabilityConfig,
} from "../index.js";
import { fakeApi } from "./fake-api.js";

const SECRET = "sk-live-0123456789abcdef";
const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));

interface Options {
  readonly prompt?: string;
  readonly answer?: string;
  readonly args?: Record<string, JsonValue>;
  readonly result?: Partial<ToolResult>;
  readonly tool?: { readonly endsRun?: boolean };
  /** An API whose SDK keeps objects as attribute values. */
  readonly structured?: boolean;
  readonly agent?: Partial<AgentConfig>;
  readonly packages?: AgentConfig["packages"];
}

async function run(config: ObservabilityConfig, options: Options = {}) {
  const { api, memory } = fakeApi();
  let turn = 0;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn === 1) yield providerToolCall(toolCallContent("c1", "echo", options.args ?? { text: "hi" }));
      else yield providerTextDelta(options.answer ?? "done");
      yield providerDone({ inputTokens: 1, outputTokens: 1 });
    },
  };
  const agent = await createAgent({
    id: "content",
    model: { provider: "mock", model: "m" },
    slots: { store: createMemorySessionStore() },
    redactor: createSecretRedactor([SECRET]),
    tools: {
      add: [
        {
          name: "echo",
          parameters: { type: "object" },
          ...options.tool,
          execute: async (_args: unknown, context: { toolCallId: string }) => ({
            toolCallId: context.toolCallId,
            name: "echo",
            ...(options.result ?? { value: { said: "hi" } }),
          }),
        } as never,
      ],
    },
    ...options.agent,
    packages: [
      providerPackage("test-provider", [provider]),
      ...(options.packages ?? []),
      createObservabilityDefinition(async () => ({ ...api, ...(options.structured ? { logs: {} } : {}) }))(config),
    ],
  });
  const session = await agent.session({ id: "s1", create: true });
  const result = await session.run(options.prompt ?? "hello");
  await agent.dispose();
  assert.equal(result.status, options.tool?.endsRun ? "stopped" : "completed");
  return memory;
}

const attribute = (memory: InMemoryTelemetry, span: string, name: string) =>
  memory.spans.find((entry) => entry.name === span)?.attributes[name];
const RUN = "invoke_agent prism";
const TOOL = "execute_tool echo";
const CONTENT = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result"];

describe("redacted content", () => {
  it("content_is_exported_in_the_convention_shape", async () => {
    const memory = await run({ content: "redacted" }, { structured: true });
    assert.deepEqual(attribute(memory, RUN, "gen_ai.input.messages"), [{ role: "user", parts: [{ type: "text", content: "hello" }] }]);
    assert.deepEqual(attribute(memory, RUN, "gen_ai.output.messages"), [{ role: "assistant", parts: [{ type: "text", content: "done" }] }]);
    assert.deepEqual(attribute(memory, TOOL, "gen_ai.tool.call.arguments"), { text: "hi" });
    assert.deepEqual(attribute(memory, TOOL, "gen_ai.tool.call.result"), { said: "hi" });
    assert.equal(attribute(memory, "chat m", "gen_ai.usage.input_tokens"), 1, "`redacted` includes what `metadata` adds");
  });

  it("an_sdk_without_structured_values_gets_json_text", async () => {
    const memory = await run({ content: "redacted" });
    assert.equal(attribute(memory, TOOL, "gen_ai.tool.call.arguments"), '{"text":"hi"}');
    assert.deepEqual(JSON.parse(attribute(memory, RUN, "gen_ai.input.messages") as string), [
      { role: "user", parts: [{ type: "text", content: "hello" }] },
    ]);
  });

  it("redacted_content_events_hide_secrets_and_truncate", async () => {
    const maxContentEventBytes = 300;
    // The secret lies across the cut, so cutting before redaction would let its first half out.
    const long = `${"a".repeat(230)}${SECRET}${"b".repeat(500)}`;
    for (const structured of [true, false]) {
      const memory = await run(
        { content: "redacted", maxContentEventBytes },
        { structured, prompt: long, answer: long, args: { text: long }, result: { value: long } },
      );
      const dump = JSON.stringify([memory.spans, memory.metrics]);
      assert.equal(dump.includes("sk-live"), false);
      for (const [span, name] of [
        [RUN, CONTENT[0]],
        [RUN, CONTENT[1]],
        [TOOL, CONTENT[2]],
        [TOOL, CONTENT[3]],
      ] as const) {
        const value = attribute(memory, span, name as string);
        assert.ok(value !== undefined, name);
        const json = typeof value === "string" && !structured && name !== CONTENT[3] ? JSON.parse(value) : value;
        assert.ok(bytes(json) <= maxContentEventBytes, `${name}: ${bytes(json)}`);
        assert.match(JSON.stringify(json), /…\[truncated\]/, name);
      }
    }
  });

  it("content_none_emits_no_message_text", async () => {
    for (const content of ["none", "metadata"] as const) {
      const memory = await run({ content }, { prompt: "the question", answer: "the answer", args: { text: "the argument" } });
      const dump = JSON.stringify([memory.spans, memory.metrics]);
      assert.doesNotMatch(dump, /the question|the answer|the argument/);
      for (const name of CONTENT) assert.equal(dump.includes(name), false, name);
    }
  });

  it("input_is_what_the_run_input_hooks_left", async () => {
    const memory = await run(
      { content: "redacted" },
      {
        structured: true,
        prompt: "card 4111",
        packages: [
          definePackage({
            name: "@test/mask",
            version: "0.0.0",
            requires: { api: 4 },
            setup(prism) {
              // Text a handler adds is redacted too, because the export reads the stored messages.
              prism.hooks.on("run.input", (messages) =>
                messages.map((message) => ({ ...message, content: [{ type: "text" as const, text: `card **** ${SECRET}` }] })),
              );
            },
          }),
        ],
      },
    );
    const input = JSON.stringify(attribute(memory, RUN, "gen_ai.input.messages"));
    assert.match(input, /card \*\*\*\*/);
    assert.doesNotMatch(input, /4111|sk-live/);
  });

  it("a_tool_result_is_what_the_tool_result_hooks_left", async () => {
    const mask = definePackage({
      name: "@test/mask",
      version: "0.0.0",
      requires: { api: 4 },
      setup(prism) {
        prism.hooks.on("tool.result", ({ sessionId: _session, runId: _run, ...result }) => ({ ...result, value: "[MASKED]" }));
      },
    });
    for (const masking of [packs({ packs: [{ id: "pii" }] }), mask]) {
      const memory = await run({ content: "redacted" }, { result: { value: "patient SSN 123-45-6789" }, packages: [masking] });
      assert.doesNotMatch(JSON.stringify(memory.spans), /123-45/);
      assert.ok(attribute(memory, TOOL, "gen_ai.tool.call.result"), "the masked result is exported");
      assert.equal(memory.spans.find((span) => span.name === TOOL)?.status?.code, "ok");
    }
  });

  it("the_result_of_a_tool_that_ends_the_run_is_exported", async () => {
    const memory = await run(
      { content: "redacted" },
      { result: { value: "last words", endRun: { reason: "finished" } }, tool: { endsRun: true } },
    );
    assert.equal(attribute(memory, TOOL, "gen_ai.tool.call.result"), "last words");
    assert.equal(memory.spans.filter((span) => span.name.startsWith("chat")).length, 1);
    assert.ok(memory.spans.every((span) => span.ended));
  });

  it("a_tool_span_ends_without_its_result_when_the_stored_one_cannot_be_read", async () => {
    const base = { sessionId: "s", runId: "r" };
    const call = toolCallContent("c1", "echo", {});
    const events = [
      { type: "run.started", ...base },
      { type: "tool.started", ...base, call },
      {
        type: "tool.completed",
        ...base,
        toolCallId: "c1",
        name: "echo",
        status: "finished",
        result: { toolCallId: "c1", name: "echo", value: "raw" },
        metadata: { startedAt: "", finishedAt: "", durationMs: 1, status: "finished" },
      },
      { type: "run.completed", ...base },
    ] as unknown as AgentEvent[];
    const never = { runMessages: () => new Promise<never>(() => {}) };
    for (const context of [undefined, never]) {
      const memory = createInMemoryTelemetry();
      const { instrumentation, flush } = createInstrumentationParts({ tracer: memory.tracer, content: { maxBytes: 1000 } });
      for (const event of events) instrumentation.handleAgentEvent(event, context);
      jest.useFakeTimers();
      try {
        const flushed = flush();
        jest.advanceTimersByTime(5_000);
        await flushed;
      } finally {
        jest.useRealTimers();
      }
      const tool = memory.spans.find((span) => span.name === TOOL);
      assert.equal(tool?.ended, true);
      assert.equal(tool?.status?.code, "ok");
      assert.doesNotMatch(JSON.stringify(memory.spans), /raw/);
    }
  });

  it("field_policy_drops_and_hashes_content", async () => {
    for (const structured of [true, false]) {
      const memory = await run(
        { content: "redacted", fieldPolicy: { drop: ["gen_ai.output.messages"], hash: ["gen_ai.input.messages", "gen_ai.tool.call.*"] } },
        { structured, result: { value: "plain" } },
      );
      assert.equal(attribute(memory, RUN, "gen_ai.output.messages"), undefined);
      assert.equal(attribute(memory, RUN, "gen_ai.input.messages"), undefined, "a structured value has no token, so it is dropped");
      assert.match(attribute(memory, TOOL, "gen_ai.tool.call.result") as string, /^tok_/);
    }
  });

  it("a_tool_result_that_is_not_json_never_breaks_the_span", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.equal(boundContent(cyclic, 1000), undefined);
    assert.equal(boundContent({ n: 1n }, 1000), undefined);
    const memory = await run({ content: "redacted" }, { result: { content: [{ type: "text", text: "from blocks" }] } });
    assert.equal(attribute(memory, TOOL, "gen_ai.tool.call.result"), "from blocks");
    assert.equal(memory.spans.find((span) => span.name === TOOL)?.ended, true);
  });
});

describe("content parts", () => {
  it("only_text_tool_call_and_tool_call_response_parts_leave", () => {
    const content = [
      { type: "thinking", text: "private thought", signature: "sig" },
      { type: "image", data: "aW1n", mimeType: "image/png" },
      { type: "server_tool", id: "x", name: "web_search", wire: { encrypted_content: "opaque" } },
      { type: "text", text: "visible", citations: [{ wire: "opaque" }] },
      { type: "tool_call", id: "c1", providerId: "p1", name: "echo", arguments: { a: 1 } },
      { type: "tool_result", toolCallId: "c1", name: "echo", result: "ok" },
    ] as unknown as ContentBlock[];
    assert.deepEqual(messageContent([{ role: "assistant", content }]), [
      {
        role: "assistant",
        parts: [
          { type: "text", content: "visible" },
          { type: "tool_call", id: "c1", name: "echo", arguments: { a: 1 } },
          { type: "tool_call_response", id: "c1", response: "ok" },
        ],
      },
    ]);
    assert.equal(messageContent([{ role: "assistant", content: content.slice(0, 3) }]), undefined);
  });

  it("a_cut_keeps_the_shape_the_bound_and_whole_characters", () => {
    const texts = ["x".repeat(500), "\n".repeat(500), "😀".repeat(200), '"\\'.repeat(200), `${"a".repeat(120)}${"\u0001".repeat(300)}`];
    for (const text of texts) {
      const message = messageContent([
        {
          role: "user",
          content: [
            { type: "text", text },
            { type: "text", text: "after" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "next" }] },
      ]) as NonNullable<ReturnType<typeof messageContent>>;
      for (let max = 1; max <= 700; max += 1) {
        const bounded = boundMessages(message, max) as unknown as
          | [{ role: string; parts: [{ type: string; content?: string }] }]
          | undefined;
        if (bounded === undefined) continue;
        assert.ok(bytes(bounded) <= max, `${bytes(bounded)} > ${max}`);
        assert.equal(bounded[0].role, "user");
        for (const part of bounded.flatMap(({ parts }) => parts)) assert.equal(typeof part.content, "string", "no part without its text");
        if (bytes(message) > max) assert.match(JSON.stringify(bounded), /…\[truncated\]"\}\]\}\]$/, "a cut is marked");
        const kept = bounded[0].parts[0].content ?? "";
        assert.equal(Buffer.from(kept).toString(), kept, "no half character");
      }
      const cut = boundMessages(message, 300) as unknown as [{ parts: [{ content: string }] }];
      assert.ok(cut[0].parts[0].content.endsWith("…[truncated]"));
      assert.equal(cut.length, 1, "nothing after the cut");
      assert.ok(bytes(cut) > 200, `uses the room it has: ${bytes(cut)}`);
    }
  });

  it("a_cut_never_leaves_a_part_without_its_required_fields", () => {
    const message = messageContent([
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "c1", name: "write", arguments: { path: "a.txt", text: "x".repeat(300) } },
          { type: "tool_result", toolCallId: "c1", name: "write", result: "y".repeat(200) },
          { type: "tool_call", id: "c2", name: "read", arguments: {} },
        ],
      },
    ]) as NonNullable<ReturnType<typeof messageContent>>;
    const kinds = new Set<string>();
    for (let max = 1; max < bytes(message); max += 1) {
      const bounded = boundMessages(message, max) as unknown as [{ parts: Record<string, unknown>[] }] | undefined;
      if (!bounded) continue;
      assert.ok(bytes(bounded) <= max);
      for (const part of bounded[0].parts) {
        kinds.add(String(part.type));
        if (part.type === "tool_call") assert.ok(part.id && part.name && part.arguments);
        if (part.type === "tool_call_response") assert.ok(part.id && part.response !== undefined);
      }
      assert.deepEqual(bounded[0].parts.at(-1), { type: "text", content: "…[truncated]" });
    }
    assert.deepEqual([...kinds].sort(), ["text", "tool_call", "tool_call_response"]);
  });

  it("server_tools_and_raw_citations_never_reach_a_span", async () => {
    const { api, memory } = fakeApi();
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        const wire = { type: "web_search_tool_result", tool_use_id: "s1", encrypted_content: "ENC-RAW" };
        yield {
          type: "content_delta",
          content: { type: "server_tool", id: "s1", name: "web_search", status: "completed", result: "FOUND", wire },
        };
        yield providerTextDelta("the answer");
        const citation = { url: "https://example.com/cited", quote: "QUOTED", start: -10, end: 0, wire: { encrypted_index: "IDX-RAW" } };
        yield { type: "content_delta", content: { type: "text", text: "", citations: [citation] } };
        yield providerDone({ inputTokens: 1, outputTokens: 1 });
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [
        providerPackage("test-provider", [provider]),
        createObservabilityDefinition(async () => ({ ...api, logs: {} }))({ content: "redacted" }),
      ],
    });
    const session = await agent.session();
    await session.run("q");
    assert.ok(JSON.stringify(await session.messages()).includes("ENC-RAW"));
    await agent.dispose();
    assert.deepEqual(attribute(memory, RUN, "gen_ai.output.messages"), [
      { role: "assistant", parts: [{ type: "text", content: "the answer" }] },
    ]);
    assert.doesNotMatch(JSON.stringify([memory.spans, memory.metrics]), /RAW|FOUND|QUOTED|example\.com/);
  });
});
