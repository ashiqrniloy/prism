import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  finalAssistantMessage,
  type Message,
  type ModelProvider,
  messageText,
  providerDone,
  providerTextDelta,
  providerThinkingDelta,
  renderTranscript,
  type ToolDefinition,
  type TranscriptSlice,
  toolCallContent,
} from "../index.js";
import { providerContentDelta } from "../models/events.js";
import { providerPackage } from "../provider-kit/index.js";

const text = (value: string) => ({ type: "text" as const, text: value });
const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };

describe("transcript kit (plan 260 Task 1)", () => {
  it("final_assistant_message_matches_run_result_text", async () => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        yield providerThinkingDelta("weighing it", "sig");
        if (turn === 1) {
          yield providerTextDelta("checking first");
          yield { type: "tool_call" as const, call: toolCallContent("call-1", "probe", {}) };
        } else {
          yield providerTextDelta("the answer ");
          yield providerContentDelta(text("is 42"));
        }
        yield providerDone();
      },
    };
    const probe: ToolDefinition = {
      name: "probe",
      description: "probe",
      parameters: { type: "object" },
      execute: () => ({ toolCallId: "call-1", name: "probe", content: [text("probed")] }),
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "demo", capabilities: { tools: true } },
      packages: [providerPackage("test-provider", [provider])],
      tools: { add: [probe] },
    });
    const session = await agent.session();
    const result = await session.run("go");
    assert.equal(result.status, "completed");
    const history = await session.messages();
    assert.ok(
      history.some((message) => message.content.some((block) => block.type === "tool_call")),
      "the run made a tool call",
    );
    const final = finalAssistantMessage(history);
    assert.ok(result.text.length > 0);
    assert.equal(final.text, result.text);
    assert.deepEqual(final.content, result.content);
  });

  it("final_assistant_message_empty_without_assistant", () => {
    assert.deepEqual(finalAssistantMessage([{ role: "user", content: [text("hi")] }]), { content: [], text: "" });
  });

  it("message_text_uses_placeholder_for_images", () => {
    const message: Message = {
      role: "user",
      content: [text("  look at"), image, { type: "thinking", text: "hidden" }, toolCallContent("c", "probe", {}), text("this  ")],
    };
    assert.equal(messageText(message), "look at\n[image omitted]\nthis");
    assert.equal(messageText(message, { separator: "", imagePlaceholder: "" }), "look atthis");
    assert.equal(messageText(message, { separator: " | ", imagePlaceholder: "<img>" }), "look at | <img> | this");
    assert.equal(messageText({ role: "assistant", content: [] }), "");
  });

  it("render_transcript_orders_summaries_then_messages", () => {
    const slice: TranscriptSlice = {
      summaries: ["early work", "middle work"],
      pinned: [{ role: "user", content: [text("the task")] }],
      messages: [
        { role: "user", content: [text("question")] },
        { role: "assistant", content: [] },
        { role: "assistant", content: [text("reply")] },
      ],
      turns: 1,
      omittedTurns: 0,
      truncated: false,
    };
    assert.equal(
      renderTranscript(slice),
      [
        "Summary of earlier conversation:\nearly work",
        "Summary of earlier conversation:\nmiddle work",
        "user: the task",
        "user: question",
        "assistant: reply",
      ].join("\n\n"),
    );
    assert.equal(renderTranscript({ ...slice, summaries: [], pinned: [], messages: [] }), "");
  });
});
