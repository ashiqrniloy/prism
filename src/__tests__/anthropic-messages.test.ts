import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, ModelConfig, ProviderEvent, ProviderRequest } from "@arnilo/prism";
import type { CacheControlledMessage } from "@arnilo/prism/provider-kit";
import {
  type AnthropicMessagesRouteHooks,
  anthropicMessagesBody,
  anthropicMessagesEvents,
} from "../provider-kit/codecs/anthropic-messages.js";
import { createToolNameMap } from "../provider-kit/tool-names.js";
import { anthropicSegments, assertWireSegmentsStable } from "../testing/prefix-stability-conformance.js";

const model: ModelConfig = {
  provider: "shared-fixture",
  model: "test-model",
  capabilities: { input: ["text"], output: ["text"], reasoning: true, tools: true, streaming: true },
  compat: { route: "anthropic", preserveThinking: true, ownedTwist: "must-not-leak" },
  cache: { kind: "cache_control" },
  limits: { maxOutputTokens: 2048 },
};

const hooks: AnthropicMessagesRouteHooks = {
  applyCacheControl: (request) => {
    const messages: CacheControlledMessage[] = [...request.messages] as CacheControlledMessage[];
    const last = messages.at(-1);
    if (last && last.role !== "tool") {
      messages[messages.length - 1] = {
        ...last,
        content: last.content.map((block, blockIndex) =>
          blockIndex === last.content.length - 1 ? { ...block, cache_control: { type: "ephemeral" } } : block,
        ),
      };
    }
    return messages;
  },
  preserveThinking: () => true,
  thinking: () => undefined,
  effort: () => undefined,
  stripOwnedCompat: (compat) => {
    const {
      route: _route,
      reasoning_effort: _effort,
      preserveThinking: _preserve,
      ownedTwist: _ownedTwist,
      thinkingFamily: _family,
      ...rest
    } = (compat ?? {}) as Record<string, unknown>;
    return Object.keys(rest).length > 0 ? (rest as JsonObject) : undefined;
  },
};

const request: ProviderRequest = {
  model,
  messages: [
    { role: "system", content: [{ type: "text", text: "be brief" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", text: "hidden", signature: "sig" },
        { type: "text", text: "ok" },
      ],
    },
  ],
  tools: [
    {
      name: "lookup",
      parameters: { type: "object", properties: { b: {}, a: {} } },
      execute: () => ({ toolCallId: "c", name: "lookup", content: [] }),
    },
  ],
  options: { compat: { route: "anthropic", preserveThinking: true, ownedTwist: "must-not-leak" } },
};

function ok(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function sse(events: readonly object[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

describe("@arnilo/prism/provider-kit (anthropic-messages)", () => {
  it("transform_body_runs_last_and_sees_extra", async () => {
    const withExtra: ProviderRequest = { ...request, options: { ...request.options, extra: { provider: { only: ["a"] } } } };
    let seen: ProviderRequest | undefined;
    const body = await anthropicMessagesBody(withExtra, {
      ...hooks,
      transformBody: (input, req) => {
        seen = req;
        return { ...input, provider: { ...(input.provider as JsonObject), data_collection: "deny" } };
      },
    });
    assert.deepEqual(body.provider, { only: ["a"], data_collection: "deny" });
    assert.equal(seen?.model, withExtra.model, "the hook receives the request");
    const plain = await anthropicMessagesBody(withExtra, hooks);
    assert.deepEqual(plain.provider, { only: ["a"] }, "no hook leaves the body unchanged");
  });

  it("shared_anthropic_body_serializes_messages_system_tools_and_drops_owned_compat", async () => {
    const body = await anthropicMessagesBody(request, hooks);
    assert.equal(body.model, "test-model");
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 2048);
    assert.equal(body.system, "be brief");
    assert.deepEqual(
      (body.messages as any[]).map((m: any) => m.role),
      ["user", "assistant"],
    );
    const assistant = (body.messages as any[])[1];
    assert.deepEqual(assistant.content[0], { type: "thinking", thinking: "hidden", signature: "sig" });
    // cache marker applied to the last-stable message only (here: assistant); user untouched
    assert.equal(assistant.content[1].cache_control?.type, "ephemeral");
    const user = (body.messages as any[])[0];
    assert.equal(user.content[0].cache_control, undefined);
    // owned compat removed, caller compat preserved
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes("ownedTwist"), "provider-owned compat must not reach the wire");
    assert.ok(!serialized.includes("preserveThinking"), "provider-owned compat must not reach the wire");
    // tool schema canonicalized (keys sorted: a before b)
    assert.ok(serialized.includes('"properties":{"a":{},"b":{}}'));
  });

  it("shared_anthropic_body_carries_trailing_tool_result_text", async () => {
    const withTool: ProviderRequest = {
      model,
      messages: [
        {
          role: "tool",
          content: [
            { type: "tool_result", toolCallId: "call_1", name: "read", result: "file body" },
            { type: "text", text: "[context-files] nested rule" },
          ],
        },
      ],
    };
    const body = await anthropicMessagesBody(withTool, hooks);
    const content = (body.messages as any[])[0]?.content;
    assert.equal(content?.[0]?.content, "file body\n[context-files] nested rule");
  });

  it("shared_anthropic_body_emits_resolved_thinking_and_output_config_effort", async () => {
    const body = await anthropicMessagesBody(
      { ...request, options: { compat: { thinking: { type: "adaptive" }, reasoning_effort: "medium" } } },
      {
        ...hooks,
        thinking: (r) => r.options?.compat?.thinking as JsonObject | undefined,
        effort: (r) => (r.options?.compat?.reasoning_effort as string | undefined) ?? undefined,
      },
    );
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.deepEqual(body.output_config, { effort: "medium" });
    assert.equal(body.effort, undefined, "no top-level effort field may reach the wire");
    assert.ok(!JSON.stringify(body).includes("reasoning_effort"), "resolved effort must not leak as a raw compat key");
  });

  it("shared_anthropic_body_and_events_encode_dotted_tool_names", async () => {
    const dotted = { ...request, tools: [{ ...request.tools![0], name: "memory.recall" }] };
    const body = await anthropicMessagesBody(dotted, hooks);
    assert.equal((body.tools as JsonObject[])[0]?.name, "memory_recall");
    const replay = await anthropicMessagesBody(
      {
        ...dotted,
        messages: [
          ...dotted.messages,
          { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: "memory.recall", arguments: {} }] },
        ],
      },
      hooks,
    );
    const replayed = (replay.messages as JsonObject[]).at(-1)?.content as JsonObject[];
    assert.equal(replayed?.at(-1)?.name, "memory_recall");

    const stream = ok(
      sse([
        { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "memory_recall" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]),
    );
    const events = [];
    for await (const event of anthropicMessagesEvents(stream.body!, { toolNames: createToolNameMap(dotted.tools) })) events.push(event);
    const call = events.find((event) => event.type === "tool_call") as { call?: { name?: string } } | undefined;
    assert.equal(call?.call?.name, "memory.recall", "the decoded call uses the product name");
  });

  it("shared_anthropic_body_emits_no_thinking_fields_when_hooks_return_none", async () => {
    const body = await anthropicMessagesBody(request, hooks);
    assert.equal(body.thinking, undefined);
    assert.equal(body.output_config, undefined);
  });
  it("shared_anthropic_events_yields_deltas_tool_usage_and_done", async () => {
    const stream = ok(
      sse([
        { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "think" } },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "call_1", name: "lookup" } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q":"x"}' } },
        { type: "content_block_stop", index: 2 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 },
        },
        { type: "message_stop" },
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);

    assert.equal(events[0].type, "content_delta");
    assert.equal((events[0] as any).content.text, "hi");
    assert(events.some((e) => e.type === "content_delta" && e.content.type === "thinking"));
    const usage = events.find((e) => e.type === "usage") as any;
    assert.equal(usage.usage.inputTokens, 16);
    assert.equal(usage.usage.outputTokens, 5);
    assert.equal(usage.usage.totalTokens, 21);
    assert.equal(usage.usage.cacheReadTokens, 4);
    assert.equal(usage.usage.cacheWriteTokens, 2);
    assert.deepEqual(
      events.filter((e) => e.type === "tool_call").map((e: any) => e.call),
      [{ type: "tool_call", id: "call_1", name: "lookup", arguments: { q: "x" } }],
    );
    assert.equal(events.at(-1)?.type, "done");
  });

  it("shared_anthropic_events_fails_truncated_stream_without_done", async () => {
    const stream = ok(
      sse([
        { type: "message_start" },
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
        // no content_block_stop, no message_stop
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);
    assert.equal(events.at(-1)?.type, "error");
    assert.match(String((events.at(-1) as any).error?.message ?? events.at(-1)), /completion evidence/);
    assert.ok(!events.some((e) => e.type === "done"), "truncated stream must not emit done");
  });

  it("anthropic_message_delta_sets_stop_reason_and_usage", async () => {
    const stream = ok(
      sse([
        { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 2 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 8 },
        },
        { type: "message_stop" },
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);

    const usageEvent = events.find((e) => e.type === "usage") as any;
    assert.ok(usageEvent, "providerUsage must be yielded on message_delta");
    assert.equal(usageEvent.usage.inputTokens, 12);
    assert.equal(usageEvent.usage.outputTokens, 8);
    assert.equal(usageEvent.usage.totalTokens, 20);

    const doneEvent = events.at(-1) as any;
    assert.equal(doneEvent?.type, "done");
    assert.equal(doneEvent?.stopReason, "end_turn");
    assert.equal(doneEvent?.usage?.inputTokens, 12);
    assert.equal(doneEvent?.usage?.outputTokens, 8);
  });

  it("anthropic_usage_merges_start_and_delta", async () => {
    const stream = ok(
      sse([
        {
          type: "message_start",
          message: { usage: { input_tokens: 12, cache_read_input_tokens: 900 } },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ans" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 40 },
        },
        { type: "message_stop" },
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);

    const doneEvent = events.at(-1) as any;
    assert.equal(doneEvent?.type, "done");
    assert.deepEqual(doneEvent.usage, {
      inputTokens: 912,
      outputTokens: 40,
      cacheReadTokens: 900,
      totalTokens: 952,
    });
  });

  it("anthropic_signature_delta_is_captured_and_replayed", async () => {
    const stream = ok(
      sse([
        { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "deep thought" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_12345" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "result" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
        { type: "message_stop" },
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);

    const thinkingDeltas = events.filter((e) => e.type === "content_delta" && e.content.type === "thinking");
    assert.ok(thinkingDeltas.length >= 2, "must yield thinking text and signature deltas");
    const sigDelta = thinkingDeltas.find((e: any) => e.content.signature === "sig_12345");
    assert.ok(sigDelta, "signature_delta must be emitted in content_delta");

    // Test encoder replay with signature
    const replayRequest: ProviderRequest = {
      model,
      messages: [
        { role: "user", content: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "deep thought", signature: "sig_12345" },
            { type: "text", text: "result" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "follow up" }] },
      ],
    };
    const body = await anthropicMessagesBody(replayRequest, hooks);
    const assistantMsg = (body.messages as any[])[1];
    assert.deepEqual(assistantMsg.content[0], {
      type: "thinking",
      thinking: "deep thought",
      signature: "sig_12345",
    });
  });

  it("unsigned_thinking_is_omitted_on_anthropic_route", async () => {
    const replayRequest: ProviderRequest = {
      model,
      messages: [
        { role: "user", content: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "unsigned reasoning" },
            { type: "text", text: "answer" },
          ],
        },
      ],
    };
    const before = structuredClone(replayRequest.messages);
    const plain = { ...hooks, applyCacheControl: undefined };
    const body = await anthropicMessagesBody(replayRequest, plain);
    const assistantMsg = (body.messages as any[])[1];
    // Neither a `thinking` block the route cannot verify nor the reasoning as assistant `text`.
    assert.deepEqual(assistantMsg.content, [{ type: "text", text: "answer" }]);
    assert.ok(!JSON.stringify(body).includes("unsigned reasoning"));
    // A signed block is omitted too when thinking is not preserved.
    const signed: ProviderRequest = {
      ...replayRequest,
      messages: [
        replayRequest.messages[0]!,
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "signed", signature: "sig" },
            { type: "text", text: "answer" },
          ],
        },
      ],
    };
    const notPreserved = await anthropicMessagesBody(signed, { ...plain, preserveThinking: () => false });
    assert.deepEqual((notPreserved.messages as any[])[1].content, [{ type: "text", text: "answer" }]);
    // Stored history is unchanged; only the wire body differs.
    assert.deepEqual(replayRequest.messages, before);
  });

  it("signed_thinking_is_replayed_when_preserved", async () => {
    const replayRequest: ProviderRequest = {
      model,
      messages: [
        { role: "user", content: [{ type: "text", text: "question" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "signed reasoning", signature: "sig_abc" },
            { type: "thinking", text: "unsigned reasoning" },
            { type: "text", text: "answer" },
          ],
        },
      ],
    };
    const body = await anthropicMessagesBody(replayRequest, { ...hooks, applyCacheControl: undefined });
    assert.deepEqual((body.messages as any[])[1].content, [
      { type: "thinking", thinking: "signed reasoning", signature: "sig_abc" },
      { type: "text", text: "answer" },
    ]);
  });

  it("empty_assistant_message_is_omitted_and_users_merge", async () => {
    const replayRequest: ProviderRequest = {
      model,
      messages: [
        { role: "user", content: [{ type: "text", text: "question" }] },
        { role: "assistant", content: [{ type: "thinking", text: "unsigned reasoning" }] },
        { role: "user", content: [{ type: "text", text: "go on" }] },
      ],
    };
    const body = await anthropicMessagesBody(replayRequest, { ...hooks, applyCacheControl: undefined });
    const messages = body.messages as any[];
    assert.deepEqual(messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "question" },
          { type: "text", text: "go on" },
        ],
      },
    ]);
    assert.ok(!JSON.stringify(body).includes('"text":""'), "no empty text block is sent");
  });

  it("prefix_stability_holds_after_omission", async () => {
    const turn1: ProviderRequest["messages"] = [
      { role: "system", content: [{ type: "text", text: "be brief" }] },
      { role: "user", content: [{ type: "text", text: "question" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "foreign reasoning" },
          { type: "text", text: "answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "follow up" }] },
    ];
    const turn2: ProviderRequest["messages"] = [
      ...turn1,
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "more foreign reasoning" },
          { type: "text", text: "second" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "and then" }] },
    ];
    const first = await anthropicMessagesBody({ ...request, messages: turn1 }, hooks);
    const second = await anthropicMessagesBody({ ...request, messages: turn2 }, hooks);
    assertWireSegmentsStable(anthropicSegments(first), anthropicSegments(second));
    assert.ok(!JSON.stringify(second).includes("foreign reasoning"));
  });

  it("anthropic_redacted_thinking_round_trips", async () => {
    const stream = ok(
      sse([
        { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "enc_blob_xyz" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "safe answer" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);

    const redacted = events.find((e) => e.type === "content_delta" && e.content.type === "thinking" && e.content.redacted === true) as any;
    assert.ok(redacted, "redacted_thinking block must be emitted");
    assert.equal(redacted.content.data, "enc_blob_xyz");

    // Replay through encoder
    const replayRequest: ProviderRequest = {
      model,
      messages: [
        { role: "user", content: [{ type: "text", text: "prompt" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "", redacted: true, data: "enc_blob_xyz" },
            { type: "text", text: "safe answer" },
          ],
        },
      ],
    };
    const body = await anthropicMessagesBody(replayRequest, hooks);
    const assistantMsg = (body.messages as any[])[1];
    assert.deepEqual(assistantMsg.content[0], {
      type: "redacted_thinking",
      data: "enc_blob_xyz",
    });
  });

  it("anthropic_error_event_maps_transient_codes", async () => {
    // 1. overloaded_error -> transient
    const stream1 = ok(sse([{ type: "message_start" }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]));
    const events1: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream1.body!, undefined)) events1.push(event);
    assert.equal(events1.length, 1);
    assert.equal(events1[0].type, "error");
    assert.equal((events1[0] as any).error.code, "overloaded_error");
    assert.equal((events1[0] as any).error.failureClass, "transient");

    // 2. api_error -> transient
    const stream2 = ok(sse([{ type: "error", error: { type: "api_error", message: "Internal server error" } }]));
    const events2: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream2.body!, undefined)) events2.push(event);
    assert.equal(events2[0].type, "error");
    assert.equal((events2[0] as any).error.code, "api_error");
    assert.equal((events2[0] as any).error.failureClass, "transient");

    // 3. invalid_request_error -> permanent
    const stream3 = ok(sse([{ type: "error", error: { type: "invalid_request_error", message: "Invalid model" } }]));
    const events3: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream3.body!, undefined)) events3.push(event);
    assert.equal(events3[0].type, "error");
    assert.equal((events3[0] as any).error.code, "invalid_request_error");
    assert.equal((events3[0] as any).error.failureClass, "permanent");
  });

  it("anthropic_malformed_frame_is_terminal_error", async () => {
    const encoder = new TextEncoder();
    const stream = ok(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("data: {invalid json frame\n\n"));
          controller.close();
        },
      }),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "error");
    assert.match(String((events[0] as any).error.message), /Malformed Anthropic SSE frame/);
    assert.ok(!events.some((e) => e.type === "done"), "stream must not emit done on malformed frame");
  });

  it("anthropic_ignores_ping", async () => {
    const encoder = new TextEncoder();
    const stream = ok(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "message_start",
                message: { usage: { input_tokens: 3, output_tokens: 1 } },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "text" },
              })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "pong" },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`));
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 2 },
              })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
          controller.close();
        },
      }),
    );
    const events: ProviderEvent[] = [];
    for await (const event of anthropicMessagesEvents(stream.body!, undefined)) events.push(event);
    assert.equal(events[0].type, "content_delta");
    assert.equal((events[0] as any).content.text, "pong");
    assert.equal(events.at(-1)?.type, "done");
  });

  it("anthropic_tool_result_sets_is_error", async () => {
    const body = await anthropicMessagesBody(
      {
        model,
        messages: [
          {
            role: "tool",
            content: [{ type: "tool_result", toolCallId: "call_1", name: "shell", error: { name: "Error", message: "boom" } }],
          },
        ],
      },
      hooks,
    );
    const block = (body.messages as any[])[0].content[0];
    assert.equal(block.type, "tool_result");
    assert.equal(block.is_error, true);
    assert.equal(block.content, "boom");
  });

  it("anthropic_tool_result_carries_image_block", async () => {
    const body = await anthropicMessagesBody(
      {
        model: { ...model, capabilities: { input: ["text", "image"], output: ["text"] } },
        messages: [
          {
            role: "tool",
            content: [
              { type: "tool_result", toolCallId: "call_1", name: "read", result: "screenshot" },
              { type: "image", mimeType: "image/png", data: PNG_1X1 },
            ],
          },
        ],
      },
      hooks,
    );
    const block = (body.messages as any[])[0].content[0];
    assert.equal(block.content[0].type, "text");
    assert.equal(block.content[0].text, "screenshot");
    assert.equal(block.content[1].type, "image");
    assert.equal(block.content[1].source.type, "base64");
    assert.equal(block.content[1].source.data, PNG_1X1);
  });

  it("anthropic_tool_result_image_without_capability_is_noted", async () => {
    const body = await anthropicMessagesBody(
      {
        model,
        messages: [
          {
            role: "tool",
            content: [
              { type: "tool_result", toolCallId: "call_1", name: "read", result: "screenshot" },
              { type: "image", mimeType: "image/png", data: PNG_1X1 },
            ],
          },
        ],
      },
      hooks,
    );
    const block = (body.messages as any[])[0].content[0];
    assert.equal(typeof block.content, "string");
    assert.match(block.content, /screenshot/);
    assert.match(block.content, /\[image omitted: the model does not accept images\]/);
  });
});

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

describe("anthropic messages structured output", () => {
  it("anthropic_messages_codec_rejects_structured_output", async () => {
    const schema = { type: "object", properties: { title: { type: "string" } } };
    const capable: ModelConfig = { ...model, capabilities: { ...model.capabilities, structuredOutput: "json_schema" } };
    for (const target of [model, capable]) {
      await assert.rejects(
        anthropicMessagesBody({ model: target, messages: [], options: { structuredOutput: { name: "a", schema } } } as ProviderRequest),
        (error: Error & { code?: string }) => error.name === "StructuredOutputError" && error.code === "unsupported_model",
      );
    }
  });

  it("anthropic_messages_codec_sends_output_config_format_when_the_route_opts_in", async () => {
    const schema = { type: "object", properties: { title: { type: "string" } }, additionalProperties: false };
    const capable: ModelConfig = { ...model, capabilities: { ...model.capabilities, structuredOutput: "json_schema" } };
    const body = await anthropicMessagesBody(
      {
        model: capable,
        messages: [],
        options: { structuredOutput: { name: "a", schema }, compat: { reasoning_effort: "low" } },
      } as ProviderRequest,
      { structuredOutput: true },
    );
    assert.deepEqual(body.output_config, { effort: "low", format: { type: "json_schema", schema } });
    // Opting in never bypasses the capability gate.
    await assert.rejects(
      anthropicMessagesBody({ model, messages: [], options: { structuredOutput: { name: "a", schema } } } as ProviderRequest, {
        structuredOutput: true,
      }),
      (error: Error & { code?: string }) => error.code === "unsupported_model",
    );
  });
});

describe("Anthropic Messages media budget (plan 245 Task 4)", () => {
  // 1×1 PNG.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const vision: ModelConfig = {
    provider: "anthropic",
    model: "claude-x",
    capabilities: { input: ["text", "image"], reasoning: true, tools: true },
    cache: { kind: "cache_control" },
  };
  const NOTE = "[image omitted: older than this request's media budget]";
  const screenshots = (n: number): ProviderRequest["messages"] => {
    const messages: ProviderRequest["messages"][number][] = [{ role: "user", content: [{ type: "text", text: "browse" }] }];
    for (let i = 0; i < n; i++) {
      messages.push({ role: "assistant", content: [{ type: "tool_call", id: `c${i}`, name: "screenshot", arguments: {} }] });
      messages.push({
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: `c${i}`, name: "screenshot", result: "ok" },
          { type: "image", data: png, mimeType: "image/png" },
        ],
      });
    }
    return messages;
  };
  const count = (body: JsonObject, needle: string) => JSON.stringify(body).split(needle).length - 1;

  it("thirty_three_images_build_a_messages_body", async () => {
    const messages = screenshots(33);
    const body = await anthropicMessagesBody({ model: vision, messages });
    assert.equal(count(body, '"type":"image"'), 25);
    assert.equal(count(body, NOTE), 8);
    assert.equal(messages.filter((m) => m.content.some((b) => b.type === "image")).length, 33, "the stored branch keeps every image");
  });

  it("cache_markers_follow_the_budgeted_messages", async () => {
    const messages: ProviderRequest["messages"] = [
      {
        id: "anchor",
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: png, mimeType: "image/png" },
        ],
      },
      ...screenshots(32).slice(1),
      { role: "user", content: [{ type: "text", text: "next" }] },
    ];
    const body = await anthropicMessagesBody({
      model: vision,
      messages,
      options: { cache: { breakpoints: [{ location: "message_id", messageId: "anchor" }] } },
    });
    const first = (body.messages as JsonObject[])[0] as { content: JsonObject[] };
    assert.deepEqual(first.content.at(-1), { type: "text", text: NOTE, cache_control: { type: "ephemeral" } });
    assert.equal(count(body, '"cache_control"'), 1, "the marker is on a block that is sent, once");
  });

  it("prefix_stability_holds_for_a_growing_image_history", async () => {
    for (let n = 33; n < 40; n++) {
      const before = await anthropicMessagesBody({ model: vision, messages: screenshots(n) });
      const after = await anthropicMessagesBody({ model: vision, messages: screenshots(n + 1) });
      assertWireSegmentsStable(anthropicSegments(before), anthropicSegments(after));
    }
  });
});

describe("Anthropic thinking provenance (plan 245 Task 5)", () => {
  const noCache = { ...hooks, applyCacheControl: undefined };
  const replay = (blocks: readonly any[]): ProviderRequest => ({
    model,
    messages: [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [...blocks, { type: "text", text: "a" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ],
  });
  const assistantContent = async (blocks: readonly any[]) =>
    ((await anthropicMessagesBody(replay(blocks), noCache)).messages as any[])[1].content;

  it("codex_redacted_reasoning_is_not_sent_to_anthropic", async () => {
    const data = JSON.stringify({ provider: "openai-codex", item: { type: "reasoning", encrypted_content: "enc" } });
    // Stamped by the kernel and legacy (unstamped) both stay off the wire.
    for (const block of [
      { type: "thinking", text: "", redacted: true, data, provider: "openai-codex" },
      { type: "thinking", text: "", redacted: true, data },
    ]) {
      const content = await assistantContent([block]);
      assert.deepEqual(content, [{ type: "text", text: "a" }]);
    }
  });

  it("chat_reasoning_details_signature_is_not_sent_to_anthropic", async () => {
    const entry = { type: "reasoning.text", text: "r", signature: "s" };
    const content = await assistantContent([
      { type: "thinking", text: "r", data: JSON.stringify(entry), signature: JSON.stringify([entry]) },
      { type: "thinking", text: "r", signature: JSON.stringify([entry]) },
      { type: "thinking", text: "r", signature: "sig", provider: "openrouter" },
    ]);
    assert.deepEqual(content, [{ type: "text", text: "a" }]);
  });

  it("own_signed_thinking_still_replays", async () => {
    const content = await assistantContent([
      { type: "thinking", text: "mine", signature: "sig_own", provider: model.provider },
      { type: "thinking", text: "", redacted: true, data: "blob", provider: model.provider },
    ]);
    assert.deepEqual(content, [
      { type: "thinking", thinking: "mine", signature: "sig_own" },
      { type: "redacted_thinking", data: "blob" },
      { type: "text", text: "a" },
    ]);
  });

  it("legacy_unstamped_anthropic_block_still_replays", async () => {
    const content = await assistantContent([
      { type: "thinking", text: "old", signature: "sig_old" },
      { type: "thinking", text: "", redacted: true, data: "old_blob" },
    ]);
    assert.deepEqual(content, [
      { type: "thinking", thinking: "old", signature: "sig_old" },
      { type: "redacted_thinking", data: "old_blob" },
      { type: "text", text: "a" },
    ]);
  });
});

describe("Anthropic Messages parallel tool results (plan 257 Task 12)", () => {
  // The default breakpoints `applyDefaultProviderRequestOptions` fills (`provider-request-policy.ts`).
  const DEFAULT_BREAKPOINTS = [{ location: "system_prompt" }, { location: "last_message" }] as const;
  const cached: ModelConfig = { ...model, compat: undefined };

  function round(r: number, calls: number): ProviderRequest["messages"] {
    return [
      {
        role: "assistant",
        content: [
          { type: "text", text: `round ${r}` },
          ...Array.from({ length: calls }, (_, i) => ({
            type: "tool_call" as const,
            id: `r${r}c${i}`,
            name: "lookup",
            arguments: { i },
          })),
        ],
      },
      ...Array.from({ length: calls }, (_, i) => ({
        role: "tool" as const,
        content: [{ type: "tool_result" as const, toolCallId: `r${r}c${i}`, name: "lookup", result: `result ${r}.${i}` }],
      })),
    ];
  }

  function session(rounds: number, calls: number): ProviderRequest["messages"] {
    return [
      { role: "system", content: [{ type: "text", text: "be brief" }] },
      { role: "user", content: [{ type: "text", text: "go" }] },
      ...Array.from({ length: rounds }, (_, r) => round(r, calls)).flat(),
    ];
  }

  function encode(messages: ProviderRequest["messages"]): Promise<JsonObject> {
    return anthropicMessagesBody({ model: cached, messages, options: { cache: { breakpoints: DEFAULT_BREAKPOINTS } } });
  }

  function blocks(body: JsonObject): JsonObject[] {
    return (body.messages as { content: JsonObject[] }[]).flatMap((message) => message.content);
  }

  function lastMarked(list: readonly JsonObject[]): number {
    for (let index = list.length - 1; index >= 0; index -= 1) if (list[index]!.cache_control !== undefined) return index;
    return -1;
  }

  /** Lookback positions in `(from, to]`; a run of `tool_use` blocks counts as one, and so does a run of `tool_result` blocks. */
  function lookbackPositions(list: readonly JsonObject[], from: number, to: number): number {
    let positions = 0;
    for (let index = from + 1; index <= to; index += 1) {
      const type = list[index]!.type;
      const continuesRun = (type === "tool_use" || type === "tool_result") && list[index - 1]?.type === type && index - 1 > from;
      if (!continuesRun) positions += 1;
    }
    return positions;
  }

  it("parallel_tool_results_share_one_user_message", async () => {
    const body = await encode(session(1, 3));
    const wire = body.messages as { role: string; content: JsonObject[] }[];
    assert.deepEqual(
      wire.map((m) => m.role),
      ["user", "assistant", "user"],
    );
    assert.deepEqual(
      wire[2]!.content.map((block) => [block.type, block.tool_use_id]),
      [
        ["tool_result", "r0c0"],
        ["tool_result", "r0c1"],
        ["tool_result", "r0c2"],
      ],
    );
  });

  it("single_tool_result_body_is_unchanged", async () => {
    const body = await encode([...session(2, 1), { role: "user", content: [{ type: "text", text: "thanks" }] }]);
    assert.equal(
      JSON.stringify(body.messages),
      JSON.stringify([
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "round 0" },
            { type: "tool_use", id: "r0c0", name: "lookup", input: { i: 0 } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "r0c0", content: "result 0.0" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "round 1" },
            { type: "tool_use", id: "r1c0", name: "lookup", input: { i: 0 } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "r1c0", content: "result 1.0" }] },
        { role: "user", content: [{ type: "text", text: "thanks", cache_control: { type: "ephemeral" } }] },
      ]),
    );
  });

  it("cache_marker_survives_the_merge", async () => {
    const body = await encode(session(1, 3));
    const results = (body.messages as { content: JsonObject[] }[])[2]!.content;
    assert.deepEqual(
      results.map((block) => block.cache_control),
      [undefined, undefined, { type: "ephemeral" }],
      "last_message marks the last result, inside the merged message",
    );
    const middle = await anthropicMessagesBody({
      model: cached,
      messages: session(1, 3),
      options: { cache: { breakpoints: [{ location: "last_stable_message" }] } },
    });
    assert.deepEqual(
      (middle.messages as { content: JsonObject[] }[])[2]!.content.map((block) => block.cache_control),
      [undefined, { type: "ephemeral" }, undefined],
      "a marker on a result that is not last stays on that block",
    );
  });

  it("twelve_call_round_adds_fewer_than_twenty_lookback_positions", async () => {
    for (let rounds = 1; rounds <= 3; rounds += 1) {
      const previous = await encode(session(rounds, 12));
      const next = await encode(session(rounds + 1, 12));
      assertWireSegmentsStable(anthropicSegments(previous), anthropicSegments(next));
      const before = blocks(previous);
      const after = blocks(next);
      const from = lastMarked(before);
      const to = lastMarked(after);
      assert.ok(from >= 0 && to > from, "both requests carry a last_message breakpoint");
      assert.equal(to - from, 25, "the round itself is 25 blocks: text, 12 tool_use, 12 tool_result");
      const positions = lookbackPositions(after, from, to);
      assert.equal(positions, 3);
      assert.ok(positions < 20, "the previous breakpoint is inside the 20-position lookback");
    }
  });

  it("prefix_stability_holds_over_a_session_with_parallel_rounds", async () => {
    // Append-only history: round r makes r + 1 parallel calls, then the user speaks.
    let history = session(0, 0);
    let previous = await encode(history);
    for (let r = 0; r < 5; r += 1) {
      for (const turn of [round(r, r + 1), [{ role: "user" as const, content: [{ type: "text" as const, text: `more ${r}` }] }]]) {
        history = [...history, ...turn];
        const next = await encode(history);
        assertWireSegmentsStable(anthropicSegments(previous), anthropicSegments(next));
        previous = next;
      }
    }
  });

  it("anthropic_events_take_options_only", () => {
    // The `AbortSignal` overload is gone (plan 257 Task 17); the signal rides in the options.
    const body = new Response("").body!;
    // @ts-expect-error an AbortSignal is not AnthropicMessagesEventsOptions
    const typeOnly = () => anthropicMessagesEvents(body, new AbortController().signal);
    void typeOnly;
    const events: AsyncIterable<ProviderEvent> = anthropicMessagesEvents(body, { signal: new AbortController().signal });
    assert.ok(events);
  });
});
