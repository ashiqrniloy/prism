import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, ErrorInfo, JsonObject, ProviderEvent, ProviderRequest, Usage } from "../index.js";
import { createAgent, errorToErrorInfo } from "../index.js";
import {
  collectProviderEvents,
  createOpenAICompatibleProvider,
  createRoutedProvider,
  providerPackage,
  type RoutedProviderFormat,
  type RoutedProviderOptions,
  standardResponseMetadata,
} from "../provider-kit/index.js";

const API_KEY = "sk-on-response-canary";

const sse = (...frames: readonly unknown[]) => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const CHAT_OK = `${sse(
  { model: "", choices: [] },
  { model: "gpt-served-1", choices: [{ delta: { content: "hello" } }] },
  { model: "gpt-served-1", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
)}data: [DONE]\n\n`;

const MESSAGES_OK = sse(
  { type: "message_start", message: { model: "messages-served-1", usage: { input_tokens: 3 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
);

const RESPONSES_OK = sse(
  { type: "response.output_text.delta", output_index: 0, delta: "hello" },
  {
    type: "response.completed",
    response: { status: "completed", model: "responses-served-1", usage: { input_tokens: 3, output_tokens: 1 } },
  },
);

const request: ProviderRequest = {
  model: { provider: "gw", model: "asked" },
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

interface Reply {
  readonly status?: number;
  readonly headers?: HeadersInit;
  readonly body?: string;
}

/** A routed provider whose fetch answers with `replies` in order; the last one repeats. */
function routed(replies: readonly Reply[], options: Partial<RoutedProviderOptions> = {}, format: RoutedProviderFormat = "openai-chat") {
  let index = 0;
  return createRoutedProvider({
    id: "gw",
    baseUrl: "https://provider.test/v1",
    apiKey: async () => API_KEY,
    fetch: (async () => {
      const reply = replies[Math.min(index++, replies.length - 1)]!;
      return new Response(reply.body ?? CHAT_OK, { status: reply.status ?? 200, headers: reply.headers });
    }) as unknown as typeof fetch,
    routes: { main: { format, path: "/x" } },
    ...options,
  });
}

const terminal = (events: readonly ProviderEvent[]) => events.at(-1) as Extract<ProviderEvent, { type: "done" | "error" }>;

async function metadataOf(onResponse: NonNullable<RoutedProviderOptions["onResponse"]>, headers?: HeadersInit) {
  const last = terminal(await collectProviderEvents(routed([{ headers }], { onResponse }), request));
  assert.equal(last.type, "done");
  return last.type === "done" ? last.response : undefined;
}

/** Runs one prompt on a session over `provider` and returns its result and events. */
async function runTurn(provider: ReturnType<typeof routed>, limits?: { maxOutputTokens: number }) {
  const agent = await createAgent({
    model: { provider: "gw", model: "asked" },
    packages: [providerPackage("test-provider", [provider])],
    retry: { baseDelayMs: 0 },
  });
  const session = await agent.session();
  const events: AgentEvent[] = [];
  const reader = (async () => {
    for await (const event of session.subscribe()) events.push(event);
  })();
  const result = await session.run("Hi", limits ? { limits } : undefined);
  await reader;
  const turns = events.filter((event): event is Extract<AgentEvent, { type: "turn.completed" }> => event.type === "turn.completed");
  return { result, turns, events };
}

describe("RoutedProviderOptions.onResponse", () => {
  it("on_response_metadata_reaches_turn_completed", async () => {
    const provider = routed([{ headers: { "x-request-id": "req-1" } }], {
      onResponse: ({ headers }) => standardResponseMetadata(headers),
    });
    const { result, turns } = await runTurn(provider);
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.deepEqual(turns[0]?.metadata.response, { requestId: "req-1" });
    assert.equal(turns[0]?.metadata.responseModel, "gpt-served-1");
    assert.equal(turns[0]?.metadata.model.model, "asked");
  });

  it("on_response_runs_on_http_errors", async () => {
    const seen: number[] = [];
    const provider = routed([{ status: 400, headers: { "x-request-id": "req-bad" }, body: '{"error":{"message":"bad"}}' }], {
      onResponse: ({ status, headers }) => {
        seen.push(status);
        return standardResponseMetadata(headers);
      },
    });
    const { result, turns } = await runTurn(provider);
    assert.equal(result.status, "failed");
    assert.deepEqual(seen, [400]);
    assert.deepEqual(turns[0]?.metadata.response, { requestId: "req-bad" });
    assert.deepEqual(turns[0]?.error?.details, { response: { requestId: "req-bad" } });
    assert.equal(turns[0]?.error?.code, 400, "the error keeps its other fields");
  });

  it("on_response_runs_once_per_attempt", async () => {
    let calls = 0;
    const provider = routed(
      [{ status: 503, headers: { "x-request-id": "req-1" }, body: "busy" }, { headers: { "x-request-id": "req-2" } }],
      {
        onResponse: ({ headers }) => {
          calls += 1;
          return standardResponseMetadata(headers);
        },
      },
    );
    const { result, turns } = await runTurn(provider);
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.equal(calls, 2);
    assert.deepEqual(
      turns.map((turn) => turn.metadata.response),
      [{ requestId: "req-1" }, { requestId: "req-2" }],
    );
  });

  it("breaching_turn_keeps_response_metadata", async () => {
    const provider = routed([{ headers: { "x-request-id": "req-1" } }], {
      onResponse: ({ headers }) => standardResponseMetadata(headers),
      mapUsage: (usage) => (usage ? { inputTokens: 3, outputTokens: 50, totalTokens: 53 } : undefined),
    });
    const { result, turns } = await runTurn(provider, { maxOutputTokens: 10 });
    assert.equal(result.status, "failed");
    assert.deepEqual(turns[0]?.metadata.response, { requestId: "req-1" });
    assert.equal(turns[0]?.metadata.responseModel, "gpt-served-1");
  });

  it("authorization_headers_are_never_passed", async () => {
    const denied = [
      "authorization",
      "proxy-authorization",
      "www-authenticate",
      "proxy-authenticate",
      "authentication-info",
      "proxy-authentication-info",
      "cookie",
      "set-cookie",
      "set-cookie2",
      "x-api-key",
      "api-key",
      "x-amz-security-token",
    ];
    let names: string[] = [];
    let keys: string[] = [];
    await metadataOf(
      (response) => {
        names = [...response.headers.keys()];
        keys = Object.keys(response);
        return undefined;
      },
      { ...Object.fromEntries(denied.map((name) => [name, "value"])), "x-request-id": "req-1" },
    );
    assert.ok(names.includes("x-request-id"));
    assert.deepEqual(
      denied.filter((name) => names.includes(name)),
      [],
    );
    assert.deepEqual(keys.sort(), ["headers", "status"], "the callback never sees the body");
  });

  it("metadata_is_bounded", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]));
    // `{"a":""}` is 8 bytes; "é" is 2.
    assert.deepEqual(await metadataOf(() => ({ a: "é".repeat(2_044) })), { a: "é".repeat(2_044) });
    assert.equal(await metadataOf(() => ({ a: "é".repeat(2_045) })), undefined);
    assert.deepEqual(await metadataOf(() => keys(64)), keys(64));
    for (const bad of [keys(65), cyclic, {}, [1], "text", 1n, null]) {
      assert.equal(await metadataOf(() => bad as JsonObject), undefined);
    }
  });

  it("metadata_is_redacted", async () => {
    let usageMetadata: JsonObject | undefined;
    const provider = routed([{ headers: { "x-echo": `key=${API_KEY}` } }], {
      onResponse: ({ headers }) => ({ echo: headers.get("x-echo")! }),
      mapUsage: (_usage, _chunk, response) => {
        usageMetadata = response;
        return undefined;
      },
    });
    const last = terminal(await collectProviderEvents(provider, request));
    assert.ok(last.type === "done");
    assert.deepEqual(last.response, { echo: "key=[REDACTED]" });
    assert.deepEqual(usageMetadata, last.response);
  });

  it("on_response_throw_does_not_fail_the_turn", async () => {
    const response = await metadataOf(() => {
      throw new Error("broken extractor");
    });
    assert.equal(response, undefined);
  });

  it("mid_stream_error_carries_response_metadata", async () => {
    const onResponse = () => ({ requestId: "req-1" });
    const yielded = terminal(
      await collectProviderEvents(routed([{ body: sse({ error: { message: "backend died" } }) }], { onResponse }), request),
    );
    const truncated = terminal(await collectProviderEvents(routed([{ body: sse({ choices: [] }) }], { onResponse }), request));
    for (const event of [yielded, truncated]) {
      assert.ok(event.type === "error");
      assert.deepEqual(event.error.details, { response: { requestId: "req-1" } });
    }
  });

  it("map_usage_receives_the_response_metadata_on_every_route", async () => {
    const wires: readonly (readonly [RoutedProviderFormat, string])[] = [
      ["openai-chat", CHAT_OK],
      ["anthropic-messages", MESSAGES_OK],
      ["openai-responses", RESPONSES_OK],
    ];
    for (const [format, body] of wires) {
      const mapUsage = (usage: unknown, _chunk?: JsonObject, response?: JsonObject): Usage | undefined =>
        usage ? { inputTokens: 1, metadata: { seen: response ?? null } } : undefined;
      const events = await collectProviderEvents(routed([{ body }], { mapUsage, onResponse: () => ({ id: format }) }, format), request);
      const usage = events.find((event) => event.type === "usage");
      assert.ok(usage?.type === "usage", format);
      assert.deepEqual(usage.usage.metadata, { seen: { id: format } });
      const last = terminal(events);
      assert.ok(last.type === "done");
      assert.deepEqual(last.usage?.metadata, { seen: { id: format } });
    }
  });

  it("no_on_response_leaves_events_unchanged", async () => {
    const ok = terminal(await collectProviderEvents(routed([{}]), request));
    assert.equal("response" in ok, false);
    const failed = terminal(await collectProviderEvents(routed([{ status: 400, body: "bad" }]), request));
    assert.ok(failed.type === "error");
    assert.equal("details" in failed.error, false);
    const { turns } = await runTurn(routed([{}]));
    assert.equal("response" in turns[0]!.metadata, false);
  });

  it("openai_compatible_provider_forwards_on_response", async () => {
    const provider = createOpenAICompatibleProvider({
      baseUrl: "https://provider.test/v1",
      fetch: (async () => new Response(CHAT_OK, { headers: { "x-request-id": "req-1" } })) as unknown as typeof fetch,
      onResponse: ({ headers }) => standardResponseMetadata(headers),
    });
    const last = terminal(await collectProviderEvents(provider, request));
    assert.ok(last.type === "done");
    assert.deepEqual(last.response, { requestId: "req-1" });
  });

  it("error_info_ignores_details_on_an_arbitrary_error", () => {
    const error = Object.assign(new Error("boom"), { details: { response: { secret: "x" } } });
    assert.equal((errorToErrorInfo(error) as ErrorInfo).details, undefined);
  });
});

describe("response model", () => {
  it("done_carries_the_model_the_body_names", async () => {
    const cases: readonly (readonly [RoutedProviderFormat, string, string])[] = [
      ["openai-chat", CHAT_OK, "gpt-served-1"],
      ["anthropic-messages", MESSAGES_OK, "messages-served-1"],
      ["openai-responses", RESPONSES_OK, "responses-served-1"],
    ];
    for (const [format, body, expected] of cases) {
      const last = terminal(await collectProviderEvents(routed([{ body }], {}, format), request));
      assert.ok(last.type === "done", format);
      assert.equal(last.responseModel, expected);
    }
  });

  it("response_model_is_absent_without_one_and_never_the_requested_model", async () => {
    for (const model of [undefined, "", 7, "m".repeat(257)]) {
      const body = `${sse({ model, choices: [{ delta: { content: "x" }, finish_reason: "stop" }] })}data: [DONE]\n\n`;
      const { turns } = await runTurn(routed([{ body }]));
      assert.equal("responseModel" in turns[0]!.metadata, false, String(model).slice(0, 10));
    }
  });

  it("response_model_is_redacted", async () => {
    const body = `${sse({ model: API_KEY, choices: [{ delta: { content: "x" }, finish_reason: "stop" }] })}data: [DONE]\n\n`;
    const last = terminal(await collectProviderEvents(routed([{ body }]), request));
    assert.ok(last.type === "done");
    assert.equal(last.responseModel, "[REDACTED]");
  });
});

describe("standardResponseMetadata", () => {
  it("reads_the_x_ratelimit_family", () => {
    const headers = new Headers({
      "x-request-id": "req-1",
      "request-id": "other",
      "x-ratelimit-remaining-requests": "59",
      "x-ratelimit-remaining-tokens": "0",
      "x-ratelimit-reset-requests": "1s",
      "x-ratelimit-reset-tokens": "6m0s",
    });
    assert.deepEqual(standardResponseMetadata(headers), {
      requestId: "req-1",
      rateLimit: { remainingRequests: 59, remainingTokens: 0, resetRequests: "1s", resetTokens: "6m0s" },
    });
  });

  it("reads_the_anthropic_ratelimit_family", () => {
    const headers = new Headers({
      "request-id": "req_2",
      "anthropic-ratelimit-requests-remaining": "10",
      "anthropic-ratelimit-tokens-remaining": "2000",
      "anthropic-ratelimit-requests-reset": "2026-12-24T10:00:00Z",
      "anthropic-ratelimit-tokens-reset": "2026-12-24T10:00:01Z",
    });
    assert.deepEqual(standardResponseMetadata(headers), {
      requestId: "req_2",
      rateLimit: {
        remainingRequests: 10,
        remainingTokens: 2000,
        resetRequests: "2026-12-24T10:00:00Z",
        resetTokens: "2026-12-24T10:00:01Z",
      },
    });
  });

  it("drops_malformed_and_oversized_values", () => {
    const headers = new Headers({
      "x-request-id": "r".repeat(257),
      "x-ratelimit-remaining-requests": "many",
      "x-ratelimit-remaining-tokens": "-1",
      "x-ratelimit-reset-requests": "",
    });
    assert.equal(standardResponseMetadata(headers), undefined);
    assert.equal(standardResponseMetadata(new Headers()), undefined);
  });
});
