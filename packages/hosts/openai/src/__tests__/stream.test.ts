import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism";
import { chat, fixture, framesOf, handlerFor, hang, say, USAGE } from "./fixtures.js";

const text = (frames: any[]) => frames.flatMap((frame) => frame.choices?.[0]?.delta.content ?? []).join("");

describe("streamed chat completions", () => {
  it("streaming_chunks_end_with_done_and_usage", async () => {
    const { agent } = await fixture(async function* () {
      yield providerTextDelta("Hel");
      yield providerTextDelta("lo.");
      yield providerDone(USAGE, "end_turn");
    });
    const response = await handlerFor(agent)(chat({ stream: true, stream_options: { include_usage: true } }));
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const frames = await framesOf(response);
    assert.equal(frames.at(-1), "[DONE]");
    const chunks = frames.slice(0, -1);
    assert.ok(chunks.every((chunk) => chunk.object === "chat.completion.chunk" && chunk.id === chunks[0].id));
    assert.deepEqual(chunks[0].choices[0].delta, { role: "assistant", content: "" });
    assert.equal(text(chunks), "Hello.");
    assert.equal(chunks.at(-2).choices[0].finish_reason, "stop");
    assert.equal(chunks.at(-2).usage, null);
    assert.deepEqual(chunks.at(-1).choices, []);
    assert.equal(chunks.at(-1).usage.total_tokens, USAGE.totalTokens);
  });

  it("usage_is_left_out_unless_asked_for", async () => {
    const { agent } = await fixture();
    const frames = await framesOf(await handlerFor(agent)(chat({ stream: true })));
    assert.ok(frames.slice(0, -1).every((chunk) => !("usage" in chunk) && chunk.choices.length === 1));
  });

  it("text_around_a_tool_call_does_not_run_together", async () => {
    const { agent } = await fixture(
      async function* (_request, turn) {
        if (turn > 1) return yield* say("Found it.");
        yield providerTextDelta("Looking.");
        yield { type: "tool_call" as const, call: toolCallContent("call-1", "lookup", {}) };
        yield providerDone(USAGE, "tool_calls");
      },
      {
        tools: {
          add: [
            {
              name: "lookup",
              parameters: { type: "object" },
              execute: (_args: unknown, context: { toolCallId: string }) => ({ toolCallId: context.toolCallId, name: "lookup", value: 1 }),
            },
          ],
        },
      },
    );
    const frames = await framesOf(await handlerFor(agent)(chat({ stream: true })));
    assert.equal(text(frames), "Looking.\n\nFound it.");
    assert.ok(!JSON.stringify(frames).includes("lookup"));
  });

  it("a_failure_mid_stream_is_one_fixed_error_frame", async () => {
    const { agent, logged } = await fixture(async function* () {
      yield providerTextDelta("Par");
      throw new Error("upstream at 10.0.0.7 refused");
    });
    const frames = await framesOf(await handlerFor(agent)(chat({ stream: true })));
    const { error } = frames.at(-1);
    assert.equal(error.code, "internal_error");
    assert.ok(!frames.includes("[DONE]"));
    assert.ok(!JSON.stringify(frames).includes("10.0.0.7"));
    assert.ok(JSON.stringify(logged).includes(error.correlation_id));
  });

  it("a_client_that_goes_away_aborts_the_run", async () => {
    let aborted = false;
    const { agent, sessionCount } = await fixture(async function* (request) {
      yield providerTextDelta("first");
      await new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(request.signal?.reason);
        });
      });
    });
    const handler = handlerFor(agent, { limits: { maxConcurrentRuns: 1 } });
    const reader = (await handler(chat({ stream: true }))).body?.getReader();
    assert.ok(reader);
    await reader.read();
    await reader.read();
    await reader.cancel();
    await handler.close();
    assert.equal(aborted, true);
    assert.equal(await sessionCount(), 0);
  });

  it("the_agents_redactor_applies_to_every_frame", async () => {
    const { agent } = await fixture(() => say("the key is hunter2-secret"), { redactor: createSecretRedactor(["hunter2-secret"]) });
    const handler = handlerFor(agent);
    assert.ok(!(await (await handler(chat({ stream: true }))).text()).includes("hunter2"));
    assert.ok(!(await (await handler(chat())).text()).includes("hunter2"));
  });

  it("a_stopped_run_ends_the_stream_with_its_error", async () => {
    const { agent } = await fixture(hang);
    const frames = await framesOf(await handlerFor(agent, { limits: { runTimeoutMs: 100 } })(chat({ stream: true })));
    assert.equal(text(frames.slice(0, -1)), "Partial");
    assert.equal(frames.at(-1).error.code, "request_timeout");
  });
});
