import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type AgentEvent, createAgent, definePackage, type ProviderRequest } from "@arnilo/prism";
import { createAnthropicProvider } from "../index.js";
import { ANTHROPIC_THINKING_BINDING_BETA } from "../provider.js";

const request: ProviderRequest = {
  model: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    capabilities: { input: ["text"], output: ["text"], reasoning: true, tools: true, streaming: true },
    limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    parameters: { temperature: 0.5 },
  },
  messages: [
    { role: "system", content: [{ type: "text", text: "instructions" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ],
  tools: [
    {
      name: "memory.recall",
      description: "Recall",
      parameters: { type: "object", properties: {} },
      execute: async () => undefined as never,
    },
  ],
};

interface Call {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

function anthropic(respond: () => Response) {
  const calls: Call[] = [];
  const provider = createAnthropicProvider({
    apiKey: async () => "sk-ant-test",
    fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
      return respond();
    }) as typeof fetch,
  });
  return { provider, calls };
}

const counted = (value: unknown) => () => Response.json({ input_tokens: value });

describe("@arnilo/prism-ai/anthropic token count", () => {
  it("posts_the_turn_body_to_count_tokens_with_the_turn_credentials", async () => {
    const { provider, calls } = anthropic(counted(403));
    assert.deepEqual(await provider.countTokens!(request), { inputTokens: 403 });
    const { url, headers, body } = calls[0]!;
    assert.equal(url, "https://api.anthropic.com/v1/messages/count_tokens");
    assert.equal(headers.get("x-api-key"), "sk-ant-test");
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("anthropic-beta"), ANTHROPIC_THINKING_BINDING_BETA, "the body carries block_binding");
    const { stream: _stream, max_tokens: _max, temperature: _temperature, ...turn } = await provider.encode(request);
    assert.deepEqual(body, turn, "messages, system, tools and thinking are the ones generate sends");
  });

  it("sends_only_fields_the_endpoint_documents", async () => {
    const { provider, calls } = anthropic(counted(1));
    await provider.countTokens!({
      ...request,
      options: {
        extra: { metadata: { user_id: "u" }, service_tier: "auto", tool_choice: { type: "auto" }, mcp_servers: [{ name: "docs" }] },
        compat: { made_up: true },
      },
    });
    assert.deepEqual(Object.keys(calls[0]!.body).sort(), [
      "mcp_servers",
      "messages",
      "model",
      "system",
      "thinking",
      "tool_choice",
      "tools",
    ]);
  });

  it("http_errors_reject_redacted_and_classified", async () => {
    const { provider } = anthropic(() => new Response("bad key sk-ant-test", { status: 429 }));
    await assert.rejects(provider.countTokens!(request), (error: Error & { failureClass?: string }) => {
      assert.doesNotMatch(error.message, /sk-ant-test/);
      assert.equal(error.failureClass, "rate_limited");
      return true;
    });
  });

  it("malformed_and_oversized_bodies_reject", async () => {
    const bodies = [
      () => new Response("not json"),
      () => Response.json({}),
      counted("403"),
      () => Response.json({ input_tokens: 1, pad: "x".repeat(2_000_000) }),
    ];
    for (const respond of bodies) await assert.rejects(anthropic(respond).provider.countTokens!(request));
  });

  it("an_agent_in_native_mode_counts_and_then_sends_and_a_refused_count_still_sends", async () => {
    const stream = [
      { type: "message_start", message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 9, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    for (const count of [counted(12), () => Response.json({ type: "error", error: { type: "invalid_request_error" } }, { status: 400 })]) {
      const urls: string[] = [];
      const provider = createAnthropicProvider({
        apiKey: async () => "sk-ant-test",
        fetch: (async (input: RequestInfo | URL) => {
          urls.push(new URL(String(input)).pathname);
          return urls.at(-1)!.endsWith("count_tokens")
            ? count()
            : new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch,
      });
      const agent = await createAgent({
        model: request.model,
        models: { countTokens: "native" },
        packages: [
          definePackage({
            name: "@acme/anthropic",
            version: "1.0.0",
            requires: { api: 4 },
            capabilities: ["credentials"],
            setup: (prism) => void prism.providers.register(provider),
          }),
        ],
      });
      const session = await agent.session();
      const events: AgentEvent[] = [];
      for await (const event of session.stream("hi")) events.push(event);
      assert.deepEqual(urls, ["/v1/messages/count_tokens", "/v1/messages"]);
      assert.ok(events.some((event) => event.type === "run.completed"));
    }
  });

  it("a_turn_with_a_server_tool_is_estimated_when_the_endpoint_refuses_to_count_it", async () => {
    const counted: Record<string, unknown>[] = [];
    const sent: Record<string, unknown>[] = [];
    const stream = [
      { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 9, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    const provider = createAnthropicProvider({
      apiKey: async () => "sk-ant-test",
      fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (!String(input).endsWith("count_tokens")) {
          sent.push(body);
          return new Response(stream.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
        }
        counted.push(body);
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "server tools" } }, { status: 400 });
      }) as typeof fetch,
    });
    const agent = await createAgent({
      model: request.model,
      models: { countTokens: "native" },
      packages: [
        definePackage({
          name: "@acme/anthropic",
          version: "1.0.0",
          requires: { api: 4 },
          capabilities: ["credentials"],
          setup: (prism) => void prism.providers.register(provider),
        }),
      ],
    });
    const session = await agent.session();
    const search = { type: "web_search_20250305", name: "web_search" };
    const result = await session.run("hi", { providerOptions: { extra: { tools: [search] } } });
    assert.equal(result.status, "completed");
    assert.deepEqual([counted.length, sent.length], [1, 1]);
    assert.deepEqual([counted[0]!.tools, sent[0]!.tools], [[search], [search]]);
    await agent.dispose();
  });
});
