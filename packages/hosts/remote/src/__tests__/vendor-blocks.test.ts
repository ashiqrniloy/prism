import { expect, test } from "bun:test";
import {
  createAgent,
  createMemorySessionStore,
  type ModelProvider,
  type ProviderEvent,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { connectProxy, MODEL } from "./helpers.js";

const agentOf = (generate: ModelProvider["generate"]) =>
  createAgent({
    model: MODEL,
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("test-provider", [{ id: "mock", generate }])],
    tools: {
      add: [
        {
          name: "look",
          parameters: { type: "object" },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "look", value: "x" }),
        },
      ],
    },
  });

test("remote_messages_carry_no_raw_vendor_data", async () => {
  const agent = await agentOf(async function* () {
    yield {
      type: "content_delta",
      content: {
        type: "server_tool",
        id: "s1",
        name: "web_search",
        status: "completed",
        result: [{ url: "https://example.com" }],
        wire: { type: "web_search_tool_result", tool_use_id: "s1", content: [{ encrypted_content: "ENC==" }] },
      },
    } as ProviderEvent;
    yield providerTextDelta("hi");
    yield providerDone();
  });
  const { proxy } = await connectProxy(agent, undefined);
  const session = await proxy.session({});
  await session.run("go");
  const messages = JSON.stringify(await session.messages());
  expect(messages).toContain("https://example.com");
  expect(messages).not.toContain("ENC==");
  await agent.dispose();
});

test("a_refusal_without_text_does_not_answer_with_an_earlier_message", async () => {
  let turn = 0;
  const agent = await agentOf(async function* () {
    turn += 1;
    if (turn === 1) {
      yield providerTextDelta("Let me check.");
      yield { type: "tool_call", call: toolCallContent("c1", "look", {}) };
      yield providerDone();
    } else yield providerDone(undefined, "refusal");
  });
  const { proxy } = await connectProxy(agent, undefined);
  const result = await (await proxy.session({})).run("go");
  expect([result.status, result.text]).toEqual(["completed", ""]);
  await agent.dispose();
});
