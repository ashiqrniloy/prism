/**
 * Plan 245 Task 5: the kernel stamps every thinking block with the provider of the call that produced it, and
 * coalescing keeps that stamp and never merges thinking across providers.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  type ContentBlock,
  type Message,
  createAgent,
  createMemorySessionStore,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerThinkingDelta,
} from "../index.js";
import { mergeContentBlocks } from "../agent-session/coalesce.js";
import { providerPackage } from "../provider-kit/index.js";

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function thinkingProvider(id: string, seen: string[] = []): ModelProvider {
  return {
    id,
    async *generate(request) {
      seen.push(request.model.provider);
      yield providerThinkingDelta("let me ");
      yield providerThinkingDelta("think");
      // An Anthropic signature arrives as a later, text-less delta merged into the unsigned block.
      yield providerThinkingDelta("", `sig-${id}`);
      yield providerTextDelta("answer");
      yield providerDone(usage);
    },
  };
}

async function assistantThinking(session: { messages(): Promise<readonly Message[]> }): Promise<ContentBlock[]> {
  const assistant = [...(await session.messages())].reverse().find((message) => message.role === "assistant")!;
  return assistant.content.filter((block) => block.type === "thinking");
}

describe("thinking provenance (plan 245 Task 5)", () => {
  it("ingestion_stamps_provider_on_thinking", async () => {
    const agent = await createAgent({
      model: { provider: "alpha", model: "a" },
      packages: [providerPackage("alpha-provider", [thinkingProvider("alpha")])],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "s", create: true });
    const deltas: AgentEvent[] = [];
    const reading = (async () => {
      for await (const event of session.subscribe()) if (event.type === "message.delta") deltas.push(event);
    })();
    await session.run("go");
    await reading;
    assert.deepEqual(await assistantThinking(session), [
      { type: "thinking", text: "let me think", signature: "sig-alpha", provider: "alpha" },
    ]);
    const streamed = deltas.flatMap((event) =>
      event.type === "message.delta" && event.content.type === "thinking" ? [event.content] : [],
    );
    assert.ok(streamed.length > 0 && streamed.every((block) => block.type === "thinking" && block.provider === "alpha"));
    await agent.dispose();
  });

  it("routed_turn_stamps_the_serving_provider", async () => {
    const seen: string[] = [];
    const agent = await createAgent({
      model: { provider: "alpha", model: "a" },
      packages: [providerPackage("two-providers", [thinkingProvider("alpha", seen), thinkingProvider("beta", seen)])],
      slots: { store: createMemorySessionStore() },
      hooks: (hooks) => {
        hooks.on("model.call", async (request, _next, context) => context.call!({ ...request, model: { provider: "beta", model: "b" } }));
      },
    });
    const session = await agent.session({ id: "s", create: true });
    await session.run("go");
    assert.deepEqual(seen, ["beta"]);
    assert.deepEqual(await assistantThinking(session), [
      { type: "thinking", text: "let me think", signature: "sig-beta", provider: "beta" },
    ]);
    await agent.dispose();
  });

  it("coalescing_keeps_provider_and_splits_on_change", () => {
    const a1: ContentBlock = { type: "thinking", text: "a", provider: "alpha" };
    const a2: ContentBlock = { type: "thinking", text: "b", signature: "sig", provider: "alpha" };
    assert.deepEqual(mergeContentBlocks(a1, a2), { type: "thinking", text: "ab", signature: "sig", provider: "alpha" });
    assert.equal(mergeContentBlocks(a1, { type: "thinking", text: "b", provider: "beta" }), undefined);
    assert.equal(mergeContentBlocks(a1, { type: "thinking", text: "b" }), undefined, "stamped and legacy do not merge");
    assert.deepEqual(mergeContentBlocks({ type: "thinking", text: "a" }, { type: "thinking", text: "b" }), {
      type: "thinking",
      text: "ab",
    });
  });
});
