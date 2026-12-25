/** A refused reply ends the turn: its text is kept and marked, its tool calls never run, and no repair is asked for. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type AgentEvent, providerDone, providerTextDelta, providerToolCall, toolCallContent, type ToolDefinition } from "../index.js";
import { messagesStream, runAgent, wireProvider } from "./server-tool-fixtures.js";

const refusal = (explanation: string | null) => ({
  stop_reason: "refusal",
  stop_details: { type: "refusal", category: explanation ? "cyber" : null, explanation },
});
const stopReason = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => (event.type === "turn.completed" ? [event.metadata.stopReason] : []));
const spyTool = (ran: unknown[]) =>
  ({
    name: "echo",
    description: "echo",
    parameters: { type: "object" },
    execute: async (args: unknown) => {
      ran.push(args);
      return { value: "ok" };
    },
  }) as unknown as ToolDefinition;

describe("refusals", () => {
  it("refusal_sets_stop_reason_refusal", async () => {
    const { provider } = wireProvider("alpha", "messages", [
      messagesStream([{ type: "text", text: "I can't help with that." }], refusal("policy")),
    ]);
    const { events, messages, result } = await runAgent(provider);
    assert.deepEqual(stopReason(events), ["refusal"]);
    assert.equal(result.status, "completed");
    assert.equal(result.text, "I can't help with that.");
    assert.equal(messages.at(-1)!.metadata?.refusal, true);
  });

  it("a_refused_reply_runs_no_tool_even_after_a_complete_tool_use", async () => {
    const ran: unknown[] = [];
    const call = { type: "tool_use", id: "toolu_1", name: "echo", input: { text: "hi" } };
    const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream([{ type: "text", text: "Sure" }, call], refusal(null))]);
    const { events, messages } = await runAgent(provider, { tools: { add: [spyTool(ran)] } });
    assert.deepEqual(ran, []);
    assert.equal(bodies.length, 1);
    assert.ok(!events.some((event) => event.type === "tool.started"));
    assert.deepEqual(messages.at(-1)!.content, [{ type: "text", text: "Sure" }]);
    // A refusal can cut a tool call in half; that is not a broken stream.
    const cut = messagesStream([{ type: "text", text: "Sure" }, call], refusal(null)).filter(
      (event) => !(event.type === "content_block_stop" && event.index === 1),
    );
    assert.deepEqual(stopReason((await runAgent(wireProvider("alpha", "messages", [cut]).provider)).events), ["refusal"]);
  });

  it("whole_calls_from_any_provider_are_cleared_on_a_refusal", async () => {
    const ran: unknown[] = [];
    const provider = {
      id: "alpha",
      async *generate() {
        yield providerTextDelta("no");
        yield providerToolCall(toolCallContent("c1", "echo", {}));
        yield providerDone(undefined, "refusal");
      },
    };
    const { messages } = await runAgent(provider, { tools: { add: [spyTool(ran)] } });
    assert.deepEqual(ran, []);
    assert.deepEqual(messages.at(-1)!.content, [{ type: "text", text: "no" }]);
  });

  it("the_explanation_is_the_text_when_nothing_was_streamed", async () => {
    const { provider } = wireProvider("alpha", "messages", [messagesStream([], refusal("Declined: cyber harm."))]);
    const { result, messages } = await runAgent(provider);
    assert.equal(result.text, "Declined: cyber harm.");
    assert.equal(messages.at(-1)!.metadata?.refusal, true);
  });

  it("an_empty_refusal_appends_no_message_and_does_not_show_an_older_answer", async () => {
    const { provider } = wireProvider("alpha", "messages", [
      messagesStream([{ type: "text", text: "first answer" }]),
      messagesStream([], refusal(null)),
    ]);
    const { events, messages, result } = await runAgent(provider, {}, ["one", "two"]);
    assert.equal(messages.at(-1)!.role, "user");
    assert.equal(stopReason(events).at(-1), "refusal");
    assert.equal(result.text, "");
    assert.equal(result.message, undefined);
  });

  it("responses_refusal_text_sets_the_stop_reason_although_the_status_is_completed", async () => {
    const ran: unknown[] = [];
    const stream = [
      { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: "I can't " },
      { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: "do that." },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { type: "function_call", id: "fc", call_id: "c1", name: "echo", arguments: "{}" },
      },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const { provider } = wireProvider("alpha", "responses", [stream]);
    const { events, messages, result } = await runAgent(provider, { tools: { add: [spyTool(ran)] } });
    assert.deepEqual(stopReason(events), ["refusal"]);
    assert.equal(result.text, "I can't do that.");
    assert.equal(messages.at(-1)!.metadata?.refusal, true);
    assert.deepEqual(ran, []);
  });

  it("a_refusal_gets_no_structured_output_repair", async () => {
    for (const blocks of [[{ type: "text", text: "No." }], []]) {
      const { provider, bodies } = wireProvider("alpha", "messages", [messagesStream(blocks, refusal(null))]);
      const { result } = await runAgent(provider, {}, ["go"], {
        providerOptions: { structuredOutput: { name: "answer", schema: { type: "object", required: ["a"] }, mode: "prompted" } },
      });
      assert.equal(bodies.length, 1);
      assert.equal(result.output, undefined);
    }
  });
});
