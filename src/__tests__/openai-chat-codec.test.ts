import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type {
  ContentBlock,
  JsonObject,
  Message,
  ModelConfig,
  ModelSpec,
  ProviderEvent,
  ProviderRequest,
  RunResult,
  ToolDefinition,
} from "../index.js";
import { createAgent } from "../index.js";
import {
  assertRecordedStreamConforms,
  createRoutedProvider,
  mapOpenAIChatUsage,
  type OpenAIChatEventsOptions,
  openAIChatBody,
  openAIChatEvents,
  providerPackage,
  replayFetch,
} from "../provider-kit/index.js";
import { createToolNameMap } from "../provider-kit/tool-names.js";
import { failedRun } from "./run-result-helpers.js";

/** A Chat Completions SSE body from raw chunks, ending in `[DONE]` unless `done: false`. */
function sseStream(frames: readonly unknown[], options: { readonly done?: boolean } = {}): ReadableStream<Uint8Array> {
  const text = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + (options.done === false ? "" : "data: [DONE]\n\n");
  return new Response(text, { headers: { "content-type": "text/event-stream" } }).body!;
}

async function eventsOf(frames: readonly unknown[], options: OpenAIChatEventsOptions = {}): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of openAIChatEvents(sseStream(frames), options)) events.push(event);
  return events;
}

function terminalError(events: readonly ProviderEvent[]): Extract<ProviderEvent, { type: "error" }> {
  const terminal = events.at(-1);
  assert.equal(terminal?.type, "error", "the stream must end with one terminal error");
  return terminal as Extract<ProviderEvent, { type: "error" }>;
}

const text = (value: string): ContentBlock => ({ type: "text", text: value });

/** Provider tools carry an executor; the codec only reads name/description/parameters. */
const tool = (name: string, description?: string): ToolDefinition =>
  ({ name, description, parameters: { type: "object" }, execute: () => ({ name, toolCallId: name }) }) as unknown as ToolDefinition;

function thinkingBlocks(events: readonly ProviderEvent[]): Extract<ContentBlock, { type: "thinking" }>[] {
  const blocks: Extract<ContentBlock, { type: "thinking" }>[] = [];
  for (const event of events) {
    if (event.type === "content_delta" && event.content.type === "thinking") blocks.push(event.content);
  }
  return blocks;
}

function spec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return { provider: "openrouter", model: "anthropic/claude-haiku-4.5", capabilities: { reasoning: true }, ...overrides };
}

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return { model: spec(), messages: [{ role: "user", content: [text("hi")] }], ...overrides };
}

describe("OpenAI Chat codec: stream error frames (plan 203 Task 3)", () => {
  it("openai_chat_mid_stream_error_frame_is_terminal_error", async () => {
    const cases: readonly (readonly [number, string, string])[] = [
      [429, "rate_limited", "rate limit exceeded"],
      [429, "quota", "You exceeded your current quota"],
      [502, "transient", "bad gateway"],
      [503, "transient", "upstream overloaded"],
      [400, "permanent", "invalid tool schema"],
      [402, "permanent", "payment required"],
    ];
    for (const [code, failureClass, message] of cases) {
      const events = await eventsOf([
        { choices: [{ delta: { content: "partial" } }] },
        { error: { code, message, metadata: { error_type: "upstream_error" } } },
      ]);
      const error = terminalError(events);
      assert.equal(error.error.code, code);
      assert.equal(error.error.failureClass, failureClass, `status ${code}`);
      assert.equal(error.error.message, `upstream_error: ${message}`);
      assert.equal(
        events.some((event) => event.type === "done"),
        false,
        "no done follows an error frame",
      );
    }
  });

  it("openai_chat_finish_reason_error_without_error_object_is_error", async () => {
    const events = await eventsOf([{ choices: [{ delta: { content: "partial" } }] }, { choices: [{ delta: {}, finish_reason: "error" }] }]);
    terminalError(events);
    assert.equal(
      events.some((event) => event.type === "done"),
      false,
    );
  });

  it("openai_chat_overflow_error_frame_recovers_once", async () => {
    const overflow = { error: { code: 400, message: "This endpoint's maximum context length is 204800 tokens" } };
    const before = terminalError(await eventsOf([overflow]));
    assert.equal(before.error.failureClass, "context_overflow");

    const recovery = await runSession([
      { path: "/chat/completions", status: 200, contentType: "text/event-stream", responseBody: frameBody([overflow]) },
      okRecording("recovered"),
    ]);
    assert.equal(recovery.result.status, "completed", "one compaction and one retry");
    assert.equal(recovery.requests.length, 2);
    const compactions = recovery.entries.filter((entry) => entry.kind === "compaction");
    assert.equal(compactions.length, 1);
    assert.equal((compactions[0]!.data as { trigger?: string }).trigger, "overflow");

    const started = await runSession([
      {
        path: "/chat/completions",
        status: 200,
        contentType: "text/event-stream",
        responseBody: frameBody([{ choices: [{ delta: { content: "partial " } }] }, overflow]),
      },
    ]);
    const failed = await failedRun(Promise.resolve(started.result), /already started/, "failed");
    assert.equal(failed.error?.code, "context_overflow");
    assert.equal(started.requests.length, 1, "a started stream is never replayed");
  });
});

describe("OpenAI Chat codec: reasoning_details (plan 203 Task 3)", () => {
  it("openai_chat_reasoning_details_merge_and_round_trip", async () => {
    const frames = [
      { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "Let me " }] } }] },
      { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "think." }] } }] },
      { choices: [{ delta: { reasoning_details: [{ type: "reasoning.encrypted", index: 1, id: "enc-1", data: "abc123" }] } }] },
      { choices: [{ delta: { content: "answer" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ];
    const events = await eventsOf(frames);
    const thinking = thinkingBlocks(events);
    assert.equal(thinking.length, 2, "two logical entries: merged text plus one discrete encrypted entry");
    assert.equal(thinking[0]!.text, "Let me think.");
    assert.deepEqual(JSON.parse(thinking[0]!.data!), { type: "reasoning.text", index: 0, text: "Let me think." });
    assert.equal(thinking[1]!.redacted, true);
    assert.equal(thinking[1]!.text, "");

    const body = openAIChatBody(request({ messages: [{ role: "assistant", content: [...thinking, text("answer")] }] }), {
      reasoningReplay: "reasoning_details",
    });
    const replayed = (body.messages as readonly JsonObject[])[0]!;
    assert.deepEqual(replayed.reasoning_details, [
      { type: "reasoning.text", index: 0, text: "Let me think." },
      { type: "reasoning.encrypted", index: 1, id: "enc-1", data: "abc123" },
    ]);
    assert.equal("reasoning_content" in replayed, false);
    assert.equal(replayed.content, "answer", "thinking text is not folded when it replays as details");
  });

  it("openai_chat_reasoning_not_duplicated", async () => {
    const frames = [
      {
        choices: [
          {
            delta: {
              reasoning: "abc",
              reasoning_details: [
                { type: "reasoning.text", index: 0, text: "abc" },
                { type: "reasoning.summary", index: 1, summary: "sum " },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: { reasoning: "def", reasoning_details: [{ type: "reasoning.summary", index: 1, summary: "mary" }] } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ];
    const events = await eventsOf(frames);
    const streamed = thinkingBlocks(events).map((block) => block.text);
    assert.deepEqual(streamed, ["abc", "sum mary"], "details own the text; delta.reasoning never repeats it");
  });

  it("openai_chat_fold_mode_never_sends_reasoning_details", async () => {
    const thinking: ContentBlock = {
      type: "thinking",
      text: "internal",
      data: JSON.stringify({ type: "reasoning.text", text: "internal" }),
    };
    const body = openAIChatBody(request({ messages: [{ role: "assistant", content: [thinking, text("answer")] }] }), {
      reasoningReplay: "fold",
    });
    const message = (body.messages as readonly JsonObject[])[0]!;
    assert.equal("reasoning_details" in message, false);
    assert.deepEqual(
      message.content,
      [
        { type: "text", text: "internal" },
        { type: "text", text: "answer" },
      ],
      "fold mode keeps its existing text placement",
    );
  });

  it("openai_chat_default_replay_drops_reasoning_text", async () => {
    // Plan 227 Further Action: the default no longer folds reasoning into assistant `content`.
    const thinking: ContentBlock = { type: "thinking", text: "foreign reasoning", signature: "sig" };
    const call: ContentBlock = { type: "tool_call", id: "c1", name: "first", arguments: {} };
    const body = openAIChatBody(
      request({
        messages: [
          { role: "assistant", content: [thinking, text("answer")] },
          { role: "assistant", content: [thinking, call] },
          { role: "assistant", content: [thinking] },
        ],
      }),
      { preserveThinking: () => true },
    );
    const [plain, withCall, onlyThinking] = body.messages as readonly JsonObject[];
    assert.deepEqual(plain, { role: "assistant", content: "answer" });
    assert.equal(withCall!.content, null);
    assert.equal(onlyThinking!.content, "");
    assert.equal(JSON.stringify(body).includes("foreign reasoning"), false);
  });
});

describe("OpenAI Chat codec: cache_control blocks (plan 203 Task 3)", () => {
  const tools = [tool("first"), tool("second")];
  const messages: readonly Message[] = [
    { role: "system", content: [text("system prompt")] },
    { role: "user", content: [text("hi")] },
    { role: "assistant", content: [text("hello")] },
    { role: "user", content: [text("   "), text("last question")] },
  ];
  const cacheModel = spec({ cache: { kind: "cache_control", longRetention: true } });

  it("openai_chat_cache_control_blocks_match_pi_placement", () => {
    const body = openAIChatBody(
      { model: cacheModel, messages, tools, options: { cacheRetention: "long" } },
      { cacheControl: "anthropic-blocks", cacheControlOnTools: true },
    );
    const marked: string[] = [];
    (body.messages as readonly JsonObject[]).forEach((message, index) => {
      const content = message.content;
      if (!Array.isArray(content)) return;
      content.forEach((part, partIndex) => {
        if ((part as JsonObject).cache_control) marked.push(`messages[${index}].content[${partIndex}]`);
      });
    });
    (body.tools as readonly JsonObject[]).forEach((tool, index) => {
      if (tool.cache_control) marked.push(`tools[${index}]`);
    });

    assert.deepEqual(marked.sort(), ["messages[0].content[0]", "messages[3].content[1]", "tools[1]"].sort());
    assert.equal(marked.length <= 4, true, "at most 4 markers");
    const marker = ((body.tools as readonly JsonObject[])[1]!.cache_control ?? {}) as JsonObject;
    assert.deepEqual(marker, { type: "ephemeral", ttl: "1h" }, "long retention is only sent when the model declares it");
  });

  it("openai_chat_no_cache_control_without_option", () => {
    const body = openAIChatBody({ model: cacheModel, messages, tools, options: { cacheRetention: "long" } });
    assert.equal(JSON.stringify(body).includes("cache_control"), false);
    assert.equal("cache_control" in ((body.tools as readonly JsonObject[])[1] as JsonObject), false);
  });

  it("marks tools only when the route declares cacheControlOnTools", () => {
    const body = openAIChatBody({ model: cacheModel, messages, tools }, { cacheControl: "anthropic-blocks" });
    const toolList = body.tools as readonly JsonObject[];
    assert.deepEqual(
      toolList.map((tool) => tool.cache_control),
      [undefined, undefined],
      "a gateway without tool-definition caching gets no tool markers",
    );
  });
});

describe("OpenAI Chat codec: usage and conformance (plan 203 Task 3)", () => {
  it("routed_provider_map_usage_receives_chunk", async () => {
    const seen: { usage: unknown; chunk?: JsonObject }[] = [];
    const provider = createRoutedProvider({
      id: "chunky",
      baseUrl: "https://chunky.test",
      fetch: replayFetch({
        path: "/chat/completions",
        status: 200,
        contentType: "text/event-stream",
        responseBody: frameBody([
          { id: "gen-1", model: "demo", choices: [{ delta: { content: "ok" } }] },
          { id: "gen-2", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
        ]),
      }),
      routes: {
        chat: {
          format: "openai-chat",
          path: "/chat/completions",
          mapUsage: (usage, chunk) => {
            seen.push({ usage, chunk });
            return undefined;
          },
        },
      },
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.generate(request())) events.push(event);
    assert.equal(events.at(-1)?.type, "done");
    assert.equal(seen.length, 2, "every chunk reaches the mapper");
    assert.equal(seen[1]!.chunk?.id, "gen-2");
    assert.deepEqual(seen[1]!.usage, { prompt_tokens: 3, completion_tokens: 1 });
  });

  it("assert_recorded_stream_conformance_accepts_a_200_error_frame", async () => {
    const provider = createRoutedProvider({
      id: "recorded",
      baseUrl: "https://recorded.test",
      fetch: replayFetch({
        path: "/chat/completions",
        status: 200,
        contentType: "text/event-stream",
        responseBody: frameBody([{ error: { code: 503, message: "overloaded" } }]),
      }),
      routes: { chat: { format: "openai-chat", path: "/chat/completions" } },
    });
    const events = await assertRecordedStreamConforms({
      provider,
      request: request(),
      recording: {
        path: "/chat/completions",
        status: 200,
        contentType: "text/event-stream",
        responseBody: frameBody([{ error: { code: 503, message: "overloaded" } }]),
      },
    });
    assert.equal(events.at(-1)?.type, "error");
  });

  it("openai_chat_existing_fixtures_unchanged", async () => {
    // The Hyper and OpenCode Go Chat routes set exactly these codec options.
    const body = openAIChatBody(
      {
        model: {
          provider: "hyper",
          model: "demo",
          parameters: { maxTokens: 64 },
          capabilities: { input: ["text"], reasoning: true },
        },
        messages: [
          { role: "system", content: [text("be brief")] },
          { role: "user", content: [text("hi")] },
          { role: "assistant", content: [{ type: "thinking", text: "plan" }, text("hello")] },
          { role: "tool", content: [{ type: "tool_result", toolCallId: "call_1", name: "read", result: "ok" }] },
        ],
        tools: [tool("read", "read a file")],
      },
      { reasoningReplay: "reasoning_content", maxTokensField: "max_tokens" },
    );
    assert.deepEqual(body, {
      model: "demo",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello", reasoning_content: "plan" },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
      tools: [{ type: "function", function: { name: "read", description: "read a file", parameters: { type: "object" } } }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 64,
    });

    const events = await eventsOf([
      { choices: [{ delta: { content: "ok" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
    ]);
    assert.deepEqual(
      events.map((event) => event.type),
      ["content_delta", "usage", "done"],
    );
    assert.deepEqual(events[0], { type: "content_delta", content: { type: "text", text: "ok" } });
    assert.equal((events[2] as Extract<ProviderEvent, { type: "done" }>).stopReason, "end_turn");
  });

  it("openai_chat_replays_unoffered_dotted_tool_call_wire_safe", () => {
    const body = openAIChatBody({
      model: { provider: "mock", model: "m" },
      messages: [
        { role: "user", content: [text("recall the color")] },
        { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: "memory.recall", arguments: { query: "color" } }] },
        { role: "tool", content: [{ type: "tool_result", toolCallId: "call_1", name: "memory.recall", result: { hits: [] } }] },
      ],
    } as ProviderRequest);
    assert.equal(body.tools, undefined, "the dotted tool is not offered this turn");
    const replayed = (body.messages as JsonObject[])[1]?.tool_calls as JsonObject[];
    assert.equal(
      ((replayed[0]?.function ?? {}) as JsonObject).name,
      "memory_recall",
      "a replayed call must be wire-safe even without a request map",
    );
  });

  it("encodes invalid tool names on the wire and decodes the model's call", async () => {
    const memory = tool("memory.recall");
    const names = createToolNameMap([memory, tool("memory_recall")]);
    const body = openAIChatBody({
      model: { provider: "mock", model: "m" },
      messages: [{ role: "user", content: [text("hi")] }],
      tools: [memory, tool("memory_recall")],
    } as ProviderRequest);
    const wireNames = (body.tools as JsonObject[]).map((entry) => (entry.function as JsonObject).name);
    assert.deepEqual(wireNames, ["memory_recall_2", "memory_recall"]);

    const events = await eventsOf(
      [
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "memory_recall_2", arguments: "{}" } }] },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      ],
      { toolNames: names },
    );
    const call = events.find((event) => event.type === "tool_call");
    assert.equal(call?.type === "tool_call" ? call.call.name : undefined, "memory.recall");
  });
});

/** One SSE frame per chunk, terminated by the `[DONE]` marker. */
function frameBody(frames: readonly unknown[]): string {
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

function okRecording(content: string): { path: string; status: number; contentType: string; responseBody: string } {
  return {
    path: "/chat/completions",
    status: 200,
    contentType: "text/event-stream",
    responseBody: frameBody([
      { choices: [{ delta: { content } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 2 } },
    ]),
  };
}

/** Runs one session against a recording-driven routed provider and returns what it observed. */
async function runSession(
  exchanges: readonly { path: string; status: number; contentType: string; responseBody: string }[],
): Promise<{ result: RunResult; requests: ProviderRequest[]; entries: readonly { kind: string; data?: unknown }[] }> {
  const requests: ProviderRequest[] = [];
  const fetchImpl = replayFetch(exchanges as never);
  const provider = createRoutedProvider({
    id: "mock",
    baseUrl: "https://mock.test",
    fetch: (input, init) => {
      requests.push(JSON.parse(String(init?.body)) as ProviderRequest);
      return fetchImpl(input, init);
    },
    routes: { chat: { format: "openai-chat", path: "/chat/completions" } },
  });
  const model: ModelConfig = { provider: "mock", model: "demo", limits: { contextWindow: 2000, maxOutputTokens: 100 } };
  const agent = await createAgent({
    model,
    packages: [providerPackage("test-provider", [provider])],
    compaction: { keepRecentEntries: 1 },
  });
  const session = await agent.session({ id: `s-openai-chat-${Math.random()}`, create: true });
  const result = await session.run("a long request");
  const entries = await session.entries();
  await session.close();
  return { result, requests, entries: entries as readonly { kind: string; data?: unknown }[] };
}

describe("OpenAI Chat codec: reasoning_details provenance (plan 245 Task 5)", () => {
  const replayed = (blocks: readonly ContentBlock[]) =>
    (
      openAIChatBody(request({ messages: [{ role: "assistant", content: [...blocks, text("answer")] }] }), {
        reasoningReplay: "reasoning_details",
      }).messages as readonly JsonObject[]
    )[0]!;

  it("codex_reasoning_is_not_sent_as_chat_reasoning_details", () => {
    const data = JSON.stringify({ provider: "openai-codex", item: { type: "reasoning", encrypted_content: "enc" } });
    for (const block of [
      { type: "thinking", text: "", redacted: true, data, provider: "openai-codex" },
      { type: "thinking", text: "", redacted: true, data },
    ] as ContentBlock[]) {
      assert.equal("reasoning_details" in replayed([block]), false);
    }
  });

  it("chat_reasoning_details_replay_only_to_their_own_provider", () => {
    const entry = { type: "reasoning.text", index: 0, text: "r" };
    const own: ContentBlock = { type: "thinking", text: "r", data: JSON.stringify(entry), provider: spec().provider };
    const foreign: ContentBlock = {
      type: "thinking",
      text: "r",
      data: JSON.stringify(entry),
      signature: JSON.stringify([entry]),
      provider: "other",
    };
    assert.deepEqual(replayed([own]).reasoning_details, [entry]);
    assert.equal("reasoning_details" in replayed([foreign]), false, "neither data nor the signature list of a foreign block");
    assert.deepEqual(
      replayed([{ type: "thinking", text: "r", data: JSON.stringify(entry) }]).reasoning_details,
      [entry],
      "legacy entry replays",
    );
  });
});

describe("OpenAI Chat codec: calls without index (plan 257 Task 8)", () => {
  const toolCalls = (events: readonly ProviderEvent[]) => events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []));
  const deltaIndexes = (events: readonly ProviderEvent[]) =>
    events.flatMap((event) => (event.type === "tool_call_delta" ? [[event.index, event.id]] : []));
  const chunk = (toolCall: JsonObject) => ({ choices: [{ delta: { tool_calls: [toolCall] } }] });
  const finish = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };

  it("chat_calls_without_index_are_not_merged", async () => {
    const events = await eventsOf([
      chunk({ id: "call_a", type: "function", function: { name: "read", arguments: '{"x":1}' } }),
      chunk({ id: "call_b", type: "function", function: { name: "write", arguments: '{"y":2}' } }),
      finish,
    ]);
    assert.equal(events.at(-1)?.type, "done");
    const calls = toolCalls(events);
    assert.deepEqual(
      calls.map((call) => [call.id, call.name, call.arguments, call.argumentsError]),
      [
        ["call_a", "read", { x: 1 }, undefined],
        ["call_b", "write", { y: 2 }, undefined],
      ],
    );
  });

  it("chat_id_less_continuation_appends_to_its_call", async () => {
    const events = await eventsOf([
      chunk({ id: "call_a", type: "function", function: { name: "read", arguments: '{"x"' } }),
      chunk({ function: { arguments: ":1}" } }),
      chunk({ id: "call_b", type: "function", function: { name: "write", arguments: '{"y"' } }),
      chunk({ function: { arguments: ":2}" } }),
      // Repeating the held id is a continuation, not a new call.
      chunk({ id: "call_b", function: { arguments: "" } }),
      finish,
    ]);
    assert.deepEqual(
      toolCalls(events).map((call) => [call.id, call.arguments]),
      [
        ["call_a", { x: 1 }],
        ["call_b", { y: 2 }],
      ],
    );
  });

  it("chat_split_call_gets_a_new_delta_index", async () => {
    const events = await eventsOf([
      chunk({ id: "call_a", type: "function", function: { name: "read", arguments: "{}" } }),
      chunk({ id: "call_b", type: "function", function: { name: "write", arguments: "{" } }),
      chunk({ function: { arguments: "}" } }),
      // A later wire index 1 must not land on the split call's index.
      chunk({ index: 1, id: "call_c", type: "function", function: { name: "list", arguments: "{}" } }),
      finish,
    ]);
    assert.deepEqual(deltaIndexes(events), [
      [0, "call_a"],
      [1, "call_b"],
      [1, undefined],
      [2, "call_c"],
    ]);
    assert.deepEqual(
      toolCalls(events).map((call) => [call.id, call.name, call.arguments]),
      [
        ["call_a", "read", {}],
        ["call_b", "write", {}],
        ["call_c", "list", {}],
      ],
    );
  });
});

describe("OpenAI Chat codec: reasoning tokens (plan 257 Task 9)", () => {
  it("chat_usage_carries_reasoning_tokens", () => {
    const usage = mapOpenAIChatUsage({ prompt_tokens: 10, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 12 } });
    assert.deepEqual(usage?.metadata, { reasoningTokens: 12 });
    assert.equal(
      mapOpenAIChatUsage({ prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 0 } })?.metadata,
      undefined,
    );
  });
});
