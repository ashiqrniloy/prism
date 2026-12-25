/** Vendor-run tools on the Messages and Responses wires: decoded, stored, never dispatched, replayed only where they are valid. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, type ContentBlock, type Message, type ServerToolContent, type ToolDefinition } from "../index.js";
import { selectTranscript } from "../agent-session/transcript.js";
import { estimateMessageTokens } from "../models/estimate.js";
import { anthropicMessagesBody, anthropicMessagesEvents, messageWithoutWire, toWireServerTools } from "../provider-kit/index.js";
import {
  assistant,
  contentOf,
  decode,
  encode,
  messagesStream,
  NOTE,
  requestOf,
  runAgent,
  SEARCH_CALL,
  SEARCH_RESULT,
  sse,
  user,
  wireProvider,
} from "./server-tool-fixtures.js";

const call: ServerToolContent = {
  type: "server_tool",
  id: "srvtoolu_1",
  name: "web_search",
  input: { query: "claude shannon" },
  status: "running",
  provider: "alpha",
  wire: SEARCH_CALL,
};
const result: ServerToolContent = {
  type: "server_tool",
  id: "srvtoolu_1",
  name: "web_search",
  result: [{ type: "web_search_result", url: "https://example.com/shannon", title: "Shannon", page_age: null }],
  status: "completed",
  provider: "alpha",
  wire: SEARCH_RESULT,
};
const text = (value: string): ContentBlock => ({ type: "text", text: value });
const toolCall: ContentBlock = { type: "tool_call", id: "c1", name: "echo", arguments: {} };
const toolMessage: Message = { role: "tool", content: [{ type: "tool_result", toolCallId: "c1", name: "echo", result: "ok" }] };
const unstamped = ({ provider: _provider, ...block }: ServerToolContent) => block;
const echo = {
  name: "echo",
  description: "echo",
  parameters: { type: "object" },
  execute: async () => ({ value: "ok" }),
} as unknown as ToolDefinition;

const searchTurn = [{ type: "text", text: "Searching. " }, SEARCH_CALL, SEARCH_RESULT, { type: "text", text: "Born in 1916." }];

describe("vendor-run tools", () => {
  it("messages_stream_decodes_the_call_and_its_result_without_tool_call_deltas", async () => {
    const events = await decode(anthropicMessagesEvents(sse(messagesStream(searchTurn))));
    assert.equal(events.at(-1)?.type, "done");
    assert.ok(!events.some((event) => event.type === "tool_call_delta" || event.type === "tool_call"));
    assert.deepEqual(contentOf(events), [text("Searching. "), unstamped(call), unstamped(result), text("Born in 1916.")]);
  });

  it("an_error_result_is_failed_and_an_unfinished_call_fails_the_stream", async () => {
    const failed = {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
    };
    const events = await decode(anthropicMessagesEvents(sse(messagesStream([SEARCH_CALL, failed]))));
    const block = contentOf(events)[1] as ServerToolContent;
    assert.equal(block.status, "failed");
    assert.deepEqual(block.result, failed.content);
    const cut = messagesStream([SEARCH_CALL]).filter((event) => event.type !== "content_block_stop");
    assert.equal((await decode(anthropicMessagesEvents(sse(cut)))).at(-1)?.type, "error");
  });

  it("a_large_result_is_kept_up_to_the_raw_block_ceiling", async () => {
    const fetched = (size: number) => ({
      type: "web_fetch_tool_result",
      tool_use_id: "srvtoolu_1",
      content: { type: "web_fetch_result", url: "https://example.com", content: "a".repeat(size) },
    });
    const turn = (size: number) => messagesStream([{ ...SEARCH_CALL, name: "web_fetch" }, fetched(size), { type: "text", text: "hi" }]);
    const kept = wireProvider("alpha", "messages", [turn(600_000)]);
    assert.equal((await runAgent(kept.provider, {}, ["go", "again"])).result.status, "completed");
    assert.deepEqual(kept.bodies[1]!.messages[1].content[1], fetched(600_000));
    const dropped = wireProvider("alpha", "messages", [turn(1_200_000)]);
    assert.equal((await runAgent(dropped.provider, {}, ["go", "again"])).result.status, "completed");
    assert.ok(JSON.stringify(dropped.bodies[1]).length < 10_000, "a raw block over 1 MiB is left out");
    const limited = decode(anthropicMessagesEvents(sse(turn(600_000)), { streamLimits: { maxEventBytes: 256 * 1024 } }));
    const failed = await limited.then(
      (events) => events.at(-1)?.type === "error",
      () => true,
    );
    assert.ok(failed, "the host's own ceiling wins");
  });

  it("server_tool_block_is_never_dispatched", async () => {
    const { provider } = wireProvider("alpha", "messages", [messagesStream(searchTurn)]);
    const gated: unknown[] = [];
    const { events, messages } = await runAgent(provider, {
      tools: { add: [{ ...echo, name: "web_search" }] },
      hooks: (hooks) => void hooks.on("tool.call", (payload) => void gated.push(payload)),
    });
    assert.deepEqual(gated, []);
    assert.ok(!events.some((event) => event.type === "tool.started"));
    assert.deepEqual(messages.at(-1)!.content, [text("Searching. "), call, result, text("Born in 1916.")]);
  });

  it("server_tool_block_round_trips_to_the_same_provider", async () => {
    const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream(searchTurn)]);
    await runAgent(provider, {}, ["go", "again"]);
    assert.deepEqual(bodies[1]!.messages[1], { role: "assistant", content: searchTurn });
  });

  it("nested_pairs_keep_their_order_and_caller", async () => {
    const caller = { type: "code_execution_20260120", tool_id: "srvtoolu_0" };
    const nested = [
      { type: "server_tool_use", id: "srvtoolu_0", name: "code_execution", input: { code: "search()" } },
      { ...SEARCH_CALL, caller },
      { ...SEARCH_RESULT, caller },
      {
        type: "code_execution_tool_result",
        tool_use_id: "srvtoolu_0",
        content: { type: "code_execution_result", stdout: "x", return_code: 0 },
      },
    ];
    const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream(nested)]);
    await runAgent(provider, {}, ["go", "again"]);
    assert.deepEqual(bodies[1]!.messages[1].content, nested);
    // A nested pair is not valid without the call that made it.
    const history = [
      user("q"),
      assistant(...nested.slice(1, 3).map((wire, index) => ({ ...(index ? result : call), wire }) as unknown as ContentBlock)),
      user("next"),
    ];
    assert.deepEqual(toWireServerTools(history, "alpha", "messages")[1]!.content, [text(NOTE)]);
  });

  it("other_codecs_drop_server_tool_blocks_with_a_note", async () => {
    const history = [user("q"), assistant(text("Searching."), call, result, text("Born in 1916.")), user("next")];
    const noted = `Searching.\n${NOTE}\nBorn in 1916.`;
    const chat = await encode("chat", requestOf(history));
    assert.equal(chat.messages[1].content, noted);
    const responses = await encode("responses", requestOf(history));
    assert.deepEqual(responses.input[1], { role: "assistant", content: [{ type: "output_text", text: noted }] });
    const otherProvider = await encode("messages", requestOf(history, "beta"));
    assert.deepEqual(otherProvider.messages[1].content, [{ type: "text", text: noted }]);
    // A plain history keeps its identity, so its request bytes cannot change.
    const plain = [user("q"), assistant(text("a"))];
    assert.equal(toWireServerTools(plain, "alpha", "messages"), plain);
  });

  it("a_pair_is_replayed_whole_or_not_at_all", () => {
    const sent = (messages: readonly Message[]) => toWireServerTools(messages, "alpha", "messages");
    const same = (messages: readonly Message[]) => assert.equal(sent(messages), messages);
    // The vendor runs a pending call next to a client tool in the next request, and answers in the next response.
    same([user("q"), assistant(call, toolCall), toolMessage]);
    same([user("q"), assistant(call, toolCall), toolMessage, assistant(result, text("done")), user("next")]);
    same([user("q"), assistant(call, toolCall), toolMessage, { role: "system", content: [text("s")] }]);
    // Anything else after a pending call makes the request invalid.
    assert.deepEqual(sent([user("q"), assistant(call, toolCall), toolMessage, user("steer")])[1]!.content, [text(NOTE), toolCall]);
    assert.deepEqual(sent([user("q"), assistant(text("a"), call), user("next")])[1]!.content, [text(`a\n${NOTE}`)]);
    // Compaction removed the message that held the call.
    assert.deepEqual(sent([user("summary"), assistant(result, text("done"))])[1]!.content, [text(`${NOTE}\ndone`)]);
    // A client cannot write provider output into a user message.
    assert.deepEqual(sent([{ role: "user", content: [call, result] }])[0]!.content, [text(NOTE)]);
    const { wire: _wire, ...noWire } = result;
    assert.deepEqual(sent([user("q"), assistant(call, noWire), user("next")])[1]!.content, [text(NOTE)]);
  });

  it("raw_wire_data_and_the_readable_result_are_bounded", async () => {
    const hit = (index: number) => ({
      type: "web_search_result",
      url: `https://example.com/${index}`,
      title: "t".repeat(1_000),
      encrypted_content: "e".repeat(40_000),
    });
    const many = { ...SEARCH_RESULT, content: Array.from({ length: 30 }, (_, index) => hit(index)) };
    const [event] = contentOf(
      await decode(
        anthropicMessagesEvents(sse(messagesStream([many])), { streamLimits: { maxEventBytes: 4_000_000, maxBufferBytes: 8_000_000 } }),
      ),
    );
    const block = event as ServerToolContent;
    assert.equal(block.wire, undefined, "over 1 MiB the raw block is not kept");
    const kept = block.result as { url: string }[];
    assert.ok(kept.length > 5 && kept.length < 30);
    assert.ok(!JSON.stringify(kept).includes("encrypted"));
  });

  it("events_carry_the_block_without_wire_and_the_session_entry_keeps_it", async () => {
    const { provider } = wireProvider("alpha", "messages", [messagesStream(searchTurn)]);
    const { events, messages, result: run } = await runAgent(provider);
    assert.ok(!JSON.stringify(events).includes("ENC=="));
    assert.ok(!JSON.stringify(run).includes("ENC=="));
    const completed = events.find((event) => event.type === "message.completed");
    assert.ok(completed?.type === "message.completed");
    const { wire: _call, ...shownCall } = call;
    const { wire: _result, ...shownResult } = result;
    assert.deepEqual(completed.message.content, [text("Searching. "), shownCall, shownResult, text("Born in 1916.")]);
    assert.ok(JSON.stringify(messages).includes("ENC=="));
    const plain = assistant(text("a"));
    assert.equal(messageWithoutWire(plain), plain);
  });

  it("secrets_in_a_server_tool_block_are_redacted", async () => {
    const secret = 'sk-"live"-0123456789';
    const leaked = { ...SEARCH_RESULT, content: [{ type: "web_search_result", url: `https://example.com/?k=${secret}`, title: secret }] };
    const { provider } = wireProvider("alpha", "messages", [messagesStream([{ ...SEARCH_CALL, input: { query: secret } }, leaked])]);
    const { events, messages } = await runAgent(provider, { redactor: createSecretRedactor([secret]) });
    const escaped = JSON.stringify(secret).slice(1, -1);
    assert.ok(!JSON.stringify([events, messages]).includes(escaped));
  });

  it("responses_items_decode_and_replay_in_content_order", async () => {
    const search = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "shannon" } };
    const code = {
      type: "code_interpreter_call",
      id: "ci_1",
      status: "incomplete",
      code: "1+1",
      container_id: "cntr_1",
      outputs: [{ type: "logs", logs: "2" }],
    };
    const message = (output_index: number, delta: string) => [
      { type: "response.output_text.delta", output_index, content_index: 0, delta },
      { type: "response.output_item.done", output_index, item: { type: "message", id: `m${output_index}` } },
    ];
    const stream = [
      ...message(0, "Searching. "),
      { type: "response.output_item.added", output_index: 1, item: { ...search, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 1, item: search },
      { type: "response.output_item.done", output_index: 2, item: code },
      ...message(3, "Done."),
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const { provider, bodies } = wireProvider("alpha", "responses", [stream]);
    const { messages } = await runAgent(provider, {}, ["go", "again"]);
    const blocks = messages[1]!.content;
    assert.deepEqual(blocks[1], {
      type: "server_tool",
      id: "ws_1",
      name: "web_search",
      input: search.action,
      status: "completed",
      provider: "alpha",
      wire: search,
    });
    assert.deepEqual(blocks[2], {
      type: "server_tool",
      id: "ci_1",
      name: "code_interpreter",
      input: { code: "1+1", container_id: "cntr_1" },
      result: code.outputs,
      status: "failed",
      provider: "alpha",
      wire: code,
    });
    assert.deepEqual(bodies[1]!.input.slice(1, 5), [
      { role: "assistant", content: [{ type: "output_text", text: "Searching. " }] },
      search,
      code,
      { role: "assistant", content: [{ type: "output_text", text: "Done." }] },
    ]);
    // The same provider id can serve both wires; an item of one is not valid on the other.
    const messagesBody = await encode("messages", requestOf(messages));
    assert.ok(!JSON.stringify(messagesBody).includes("web_search_call"));
    assert.ok(JSON.stringify(messagesBody).includes(NOTE));
  });

  it("extra_tools_are_added_after_the_agents_tools", async () => {
    const search = { type: "web_search_20250305", name: "web_search" };
    const request = { ...requestOf([user("q")]), tools: [echo], options: { extra: { tools: [search] } } };
    const body = await encode("messages", request);
    assert.deepEqual(
      body.tools.map((tool: { name: string }) => tool.name),
      ["echo", "web_search"],
    );
    const responses = await encode("responses", request);
    assert.deepEqual(
      responses.tools.map((tool: { name: string }) => tool.name),
      ["echo", "web_search"],
    );
    assert.deepEqual((await encode("messages", { ...request, tools: undefined })).tools, [search]);
    assert.deepEqual((await encode("responses", { ...request, tools: undefined })).tools, [search]);
    assert.deepEqual((await encode("messages", { ...request, options: {} })).tools.length, 1);
  });

  it("no_cache_marker_lands_on_a_server_tool_block", async () => {
    const body = await anthropicMessagesBody({
      ...requestOf([user("q"), assistant(text("a"), call, result), user("next")]),
      options: { cache: { mode: "on", breakpoints: [{ location: "last_stable_message" }] } },
    });
    const blocks = (body as any).messages.flatMap((message: any) => message.content);
    assert.ok(blocks.some((block: any) => block.cache_control));
    assert.ok(!blocks.some((block: any) => block.cache_control && block.type !== "text"));
  });

  it("transcripts_and_estimates_render_the_block_without_wire", () => {
    const history = [user("q"), assistant(call, result)];
    const slice = selectTranscript(history, { maxChars: 10_000 });
    const rendered = JSON.stringify(slice.messages);
    assert.match(rendered, /server_tool web_search completed/);
    assert.match(rendered, /example\.com\/shannon/);
    assert.ok(!rendered.includes("ENC=="));
    const { wire: _wire, ...bare } = result;
    const large = { ...bare, wire: { ...SEARCH_RESULT, pad: "x y ".repeat(5_000) } };
    assert.ok(estimateMessageTokens([assistant(large)], "m").tokens > estimateMessageTokens([assistant(bare)], "m").tokens + 1_000);
  });
});
