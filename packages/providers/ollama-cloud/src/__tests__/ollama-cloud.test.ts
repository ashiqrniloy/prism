import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createAgent,
  createDefaultRetryPolicy,
  errorToErrorInfo,
  type JsonObject,
  type ModelConfig,
  type ProviderEvent,
  type ProviderRequest,
} from "@arnilo/prism";
import {
  assertNoSecretLeak,
  assertRecordedStreamConforms,
  collectProviderEvents,
  providerPackage,
  type RecordedExchange,
  replayFetch,
} from "@arnilo/prism/provider-kit";
import {
  createOllamaCloudProvider,
  listOllamaCloudModels,
  mapOllamaCloudModel,
  ollamaCloudBalance,
  ollamaCloudModels,
  ollamaCloudNativeBody,
  stripJsonFence,
} from "../index.js";

const secret = "sk-ollama-cloud-canary-should-not-surface";
const gemma = ollamaCloudModels.find((model) => model.model === "gemma4:31b")!;
const gptOss = ollamaCloudModels.find((model) => model.model === "gpt-oss:20b")!;
const kimi = ollamaCloudModels.find((model) => model.model === "kimi-k3")!;

function fixture(path: string): RecordedExchange | RecordedExchange[] {
  return JSON.parse(readFileSync(new URL(`./wire/${path}`, import.meta.url), "utf8")) as RecordedExchange | RecordedExchange[];
}

function request(model: ModelConfig = gemma, extra: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    options: { sessionId: "session-1" },
    ...extra,
  };
}

function ndjson(frames: readonly object[], close = true): ReadableStream<Uint8Array> {
  const body = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      if (close) controller.close();
    },
  });
}

function ok(body: ReadableStream<Uint8Array>, contentType = "application/x-ndjson"): Response {
  return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

async function capture(model: ModelConfig, extra: Partial<ProviderRequest> = {}, config = {}) {
  let body: JsonObject = {};
  let captured: Headers | undefined;
  let url = "";
  const provider = createOllamaCloudProvider({
    apiKey: async () => secret,
    ...config,
    fetch: (async (input, init) => {
      url = String(input);
      captured = new Headers(init?.headers);
      body = JSON.parse(String(init?.body)) as JsonObject;
      return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  const events = await collectProviderEvents(provider, request(model, extra));
  return { body, headers: captured, url, events };
}

function terminalError(events: readonly ProviderEvent[]) {
  const terminal = events.at(-1);
  assert.equal(terminal?.type, "error");
  if (terminal?.type !== "error") throw new Error("missing error event");
  return terminal.error as { message: string; failureClass?: string };
}

describe("@arnilo/prism-ai/ollama-cloud native route", () => {
  it("ollama_cloud_native_conformance", async () => {
    const recording = fixture("native/text.json") as RecordedExchange;
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: replayFetch(recording) });
    const events = await assertRecordedStreamConforms({
      provider,
      request: request(),
      recording,
      expect: { text: "Hello from Ollama Cloud.", usage: { inputTokens: 18, outputTokens: 6, totalTokens: 24, cacheReadTokens: 0 } },
    });
    assertNoSecretLeak(events, [secret]);
    assert.equal(events.find((event) => event.type === "usage")?.type, "usage");
  });

  it("ollama_native_usage_maps_cached_count", async () => {
    const recording = fixture("native/cache.json") as RecordedExchange[];
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: replayFetch(recording) });
    const events = await collectProviderEvents(provider, request());
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type !== "done") return;
    assert.equal(done.usage?.inputTokens, 7_338);
    assert.equal(done.usage?.outputTokens, 2);
    assert.equal(done.usage?.cacheReadTokens, 0);
    assert.equal(done.usage?.totalTokens, 7_340);
    assert.deepEqual(done.usage?.metadata, { ollama: { totalDurationNs: 250_000_000 } });
  });

  it("ollama_native_tool_calls_get_stable_ids_and_replay", async () => {
    const recording = fixture("native/tool-loop.json") as RecordedExchange[];
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: replayFetch(recording[0]!) });
    const events = await collectProviderEvents(provider, request(gemma, { tools: [weatherTool()] }));
    const call = events.find((event) => event.type === "tool_call");
    assert.equal(call?.type, "tool_call");
    if (call?.type !== "tool_call") return;
    assert.equal(call.call.id, "call_tn83v5zc");
    assert.equal(call.call.name, "get_weather");
    assert.deepEqual(call.call.arguments, { city: "Paris" });

    const replay = await capture(gemma, {
      tools: [weatherTool()],
      messages: [
        { role: "user", content: [{ type: "text", text: "Call get_weather for Paris." }] },
        { role: "assistant", content: [call.call] },
        {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "call_tn83v5zc", name: "get_weather", result: { tempC: 18, sky: "clear" } }],
        },
      ],
    });
    const messages = replay.body.messages as JsonObject[];
    const replayedAssistant = messages[1];
    assert.ok(replayedAssistant);
    const replayedCall = (replayedAssistant.tool_calls as JsonObject[])[0];
    assert.equal(replayedCall?.id, undefined, "native replay omits the server id, as measured");
    assert.deepEqual(replayedCall?.function, {
      name: "get_weather",
      arguments: { city: "Paris" },
    });
    assert.equal(messages[2]?.role, "tool");
    assert.equal(messages[2]?.tool_name, "get_weather");
    assert.equal(messages[2]?.tool_call_id, undefined);
  });

  it("ollama_native_replay_uses_wire_tool_names", async () => {
    const tool = { ...weatherTool(), name: "weather.lookup" };
    const { body } = await capture(gemma, {
      tools: [tool],
      messages: [
        { role: "assistant", content: [{ type: "tool_call", id: "call_1", name: tool.name, arguments: {} }] },
        { role: "tool", content: [{ type: "tool_result", toolCallId: "call_1", name: tool.name, result: "sunny" }] },
      ],
    });
    const wireName = ((body.tools as JsonObject[])[0]!.function as JsonObject).name;
    assert.notEqual(wireName, tool.name);
    const messages = body.messages as JsonObject[];
    assert.equal(((messages[0]!.tool_calls as JsonObject[])[0]!.function as JsonObject).name, wireName);
    assert.equal(messages[1]?.tool_name, wireName);
  });

  it("ollama_native_early_done_cancels_stream", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"done":true}\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: (async () => ok(body)) as typeof fetch });
    await collectProviderEvents(provider, request());
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it("ollama_native_missing_done_is_error", async () => {
    const body = ndjson([{ model: gemma.model, message: { role: "assistant", content: "partial" }, done: false }]);
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: (async () => ok(body)) as typeof fetch });
    const error = terminalError(await collectProviderEvents(provider, request()));
    assert.match(error.message, /without a done frame/);
  });

  it("ollama_native_line_bound_enforced", async () => {
    const huge = JSON.stringify({ model: gemma.model, message: { content: "x".repeat(1_048_600) }, done: false });
    const provider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () => new Response(`${huge}\n`, { status: 200, headers: { "content-type": "application/x-ndjson" } })) as typeof fetch,
    });
    const error = terminalError(await collectProviderEvents(provider, request()));
    assert.match(error.message, /NDJSON line exceeded/);
  });

  it("ollama_native_structured_output_buffer_is_bounded", async () => {
    const body = ndjson(Array.from({ length: 3 }, () => ({ message: { content: "x".repeat(262_144) }, done: false })));
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: (async () => ok(body)) as typeof fetch });
    const error = terminalError(
      await collectProviderEvents(
        provider,
        request(gemma, {
          options: { structuredOutput: { name: "bounded", schema: { type: "object" } } },
        }),
      ),
    );
    assert.match(error.message, /structured output exceeded/);
  });

  it("ollama_native_structured_output_strips_measured_fence", async () => {
    const recording = fixture("native/structured-output.json") as RecordedExchange;
    const structured = { ...gemma, capabilities: { ...gemma.capabilities, structuredOutput: "json_schema" as const } };
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: replayFetch(recording) });
    const events = await collectProviderEvents(
      provider,
      request(structured, {
        options: {
          sessionId: "session-1",
          structuredOutput: { name: "city", schema: { type: "object", properties: { city: { type: "string" } } } },
        },
      }),
    );
    const text = events
      .map((event) => (event.type === "content_delta" && event.content.type === "text" ? event.content.text : ""))
      .join("");
    assert.deepEqual(JSON.parse(text), { city: "Tokyo", population: 37_435_191 });
    assert.equal(stripJsonFence('```json\n{"ok":true}\n```'), '{"ok":true}');
    assert.equal(stripJsonFence('```\n{"ok":true}\n```'), '{"ok":true}');
    assert.equal(stripJsonFence('```json {"ok":true}```'), '{"ok":true}');
    assert.equal(stripJsonFence('{"ok":true}'), '{"ok":true}');
  });

  it("ollama_native_images_are_base64_only", async () => {
    const recording = fixture("native/image.json") as RecordedExchange;
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: replayFetch(recording) });
    const events = await collectProviderEvents(
      provider,
      request(gemma, {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe the image in one word." },
              { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            ],
          },
        ],
      }),
    );
    assert.equal(events.at(-1)?.type, "done");
  });
});

describe("@arnilo/prism-ai/ollama-cloud routes and options", () => {
  it("ollama_compat_omits_tool_choice_and_cache_fields", async () => {
    const compat: ModelConfig = { ...gemma, compat: { ...gemma.compat, route: "openai" } };
    const result = await capture(compat, {
      tools: [weatherTool()],
      options: {
        sessionId: "session-1",
        cacheKey: "cache-key-1",
        cache: { breakpoints: [{ location: "system_prompt" }] },
        compat: { reasoning_effort: "high" },
      },
    });
    assert.match(result.url, /\/v1\/chat\/completions$/);
    assert.equal(result.body.tool_choice, undefined);
    assert.equal(result.body.cache_control, undefined);
    assert.equal(result.body.prompt_cache_key, undefined);
    assert.equal(result.body.reasoning_effort, "high");
    assert.equal(result.headers?.get("authorization"), `Bearer ${secret}`);
  });

  it("ollama_openai_route_strips_json_fence_for_structured_output", async () => {
    const compat: ModelConfig = { ...gemma, compat: { ...gemma.compat, route: "openai" } };
    const sse = (chunks: readonly string[]) =>
      new Response(`${chunks.map((chunk) => `data: ${chunk}\n\n`).join("")}data: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    const frame = (content: string) => JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] });
    const provider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () =>
        sse([
          frame("```json\n"),
          frame('{"ok":true}'),
          frame("\n```"),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
        ])) as typeof fetch,
    });
    const events = await collectProviderEvents(
      provider,
      request(compat, { options: { sessionId: "s", structuredOutput: { name: "probe", schema: { type: "object" } } } }),
    );
    const text = events
      .map((event) => (event.type === "content_delta" && event.content.type === "text" ? event.content.text : ""))
      .join("");
    assert.equal(text, '{"ok":true}', "structured text must arrive without the fence");
    assert.equal(events.at(-1)?.type, "done");
  });

  it("ollama_thinking_map", async () => {
    const gemmaLow = await capture(gemma, { options: { sessionId: "s", compat: { reasoning_effort: "low" } } });
    assert.equal(gemmaLow.body.think, true);
    const gemmaNone = await capture(gemma, { options: { sessionId: "s", compat: { reasoning_effort: "none" } } });
    assert.equal(gemmaNone.body.think, false);
    const gptLow = await capture(gptOss, { options: { sessionId: "s", compat: { reasoning_effort: "low" } } });
    assert.equal(gptLow.body.think, "low");
    const gptMax = await capture(gptOss, { options: { sessionId: "s", compat: { reasoning_effort: "max" } } });
    assert.equal(gptMax.body.think, "high", "undeclared max snaps to the highest named level");
    const kimiMax = await capture(kimi, { options: { sessionId: "s", compat: { reasoning_effort: "max" } } });
    assert.equal(kimiMax.body.think, "max");
    const unset = await capture(gptOss);
    assert.equal(unset.body.think, undefined, "no request leaves the model default alone");
  });

  it("ollama_429_retry_after_is_honored", async () => {
    // Plan 245 Task 2 (providers P1): the hint reaches the policy as a property, not only as message text.
    const provider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () =>
        new Response('{"error":{"message":"rate limit exceeded"}}', {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "30" },
        })) as typeof fetch,
    });
    const info = errorToErrorInfo(terminalError(await collectProviderEvents(provider, request())));
    assert.equal(info.retryAfterMs, 30_000);
    const decision = createDefaultRetryPolicy({ random: () => 0.5 }).decide({ sessionId: "s", runId: "r", attempt: 1, error: info });
    assert.deepEqual(decision, { retry: true, delayMs: 30_000 });
  });

  it("ollama_error_mapping", async () => {
    const cases: readonly [number, string, string][] = [
      [401, '{"error":"Unauthorized"}', "auth"],
      [404, '{"error":"model \'gone\' not found"}', "permanent"],
      [429, '{"error":"slow down"}', "rate_limited"],
      [429, '{"error":"weekly limit reached for this plan"}', "quota"],
    ];
    for (const [status, bodyText, expected] of cases) {
      const provider = createOllamaCloudProvider({
        apiKey: async () => secret,
        fetch: (async () => new Response(bodyText, { status, headers: { "content-type": "application/json" } })) as typeof fetch,
      });
      const error = terminalError(await collectProviderEvents(provider, request()));
      assert.equal(error.failureClass, expected, `${status} ${bodyText}`);
      assert.equal(error.message.includes(secret), false);
    }
    const notFoundProvider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () => new Response('{"error":"model \'gone\' not found"}', { status: 404 })) as typeof fetch,
    });
    assert.match(terminalError(await collectProviderEvents(notFoundProvider, request())).message, /\/api\/tags/);
  });

  it("ollama_cloud_overflow_classified_and_recovered", async () => {
    const overflow: RecordedExchange = {
      path: "/api/chat",
      status: 400,
      contentType: "application/json",
      responseBody: '{"error":"prompt too long; exceeded max context length by 28996 tokens (ref: 2497bd9e-fdfc-4b65-b909-0e9b8d0d5b5c)"}',
    };
    const provider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () =>
        new Response(overflow.responseBody, { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch,
    });
    assert.equal(terminalError(await collectProviderEvents(provider, request())).failureClass, "context_overflow");

    let calls = 0;
    const replay = replayFetch([
      overflow,
      {
        path: "/api/chat",
        status: 200,
        contentType: "application/x-ndjson",
        responseBody: `${JSON.stringify({
          model: gemma.model,
          message: { role: "assistant", content: "ok" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 100,
          eval_count: 2,
        })}\n`,
      },
    ]);
    const recovering = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async (input, init) => {
        calls++;
        return replay(input, init);
      }) as typeof fetch,
    });
    const agent = await createAgent({
      model: { provider: "ollama-cloud", model: gemma.model, limits: { contextWindow: 2_000, maxOutputTokens: 100 } },
      packages: [providerPackage("test-ollama-cloud", [recovering])],
      compaction: { keepRecentEntries: 1 },
    });
    try {
      const session = await agent.session();
      const result = await session.run("a long request");
      assert.equal(result.status, "completed");
      assert.equal(calls, 2);
      assert.equal((await session.entries()).filter((entry) => entry.kind === "compaction").length, 1);
    } finally {
      await agent.dispose();
    }
  });
});

describe("@arnilo/prism-ai/ollama-cloud discovery and balance", () => {
  it("ollama_cloud_catalog_declares_context_windows", () => {
    assert.ok(ollamaCloudModels.every((model) => typeof model.limits?.contextWindow === "number"));
    assert.equal(gemma.limits?.contextWindow, 262_144);
    assert.equal(mapOllamaCloudModel({ model: "no-window", capabilities: ["completion"] }).limits?.contextWindow, undefined);
    const mapped = mapOllamaCloudModel(
      { model: "mapped", capabilities: ["completion", "vision", "tools", "thinking"] },
      { model_info: { "family.context_length": 123_456 }, thinking: { values: ["low", "high"] } },
    );
    assert.equal(mapped.limits?.contextWindow, 123_456);
    assert.deepEqual(mapped.capabilities?.input, ["text", "image"]);
    assert.deepEqual(mapped.capabilities?.thinkingLevels, ["none", "low", "high"]);
    assert.equal(mapped.capabilities?.structuredOutput, "json_schema");
  });

  it("ollama_cloud_offline_models_carry_the_published_price", () => {
    for (const model of ollamaCloudModels) {
      assert.ok((model.cost?.input ?? 0) > 0 && (model.cost?.output ?? 0) > 0 && (model.cost?.cacheRead ?? 0) > 0, model.model);
      assert.equal(model.cost?.currency, "USD");
      assert.equal(model.cost?.unit, "per_million_tokens");
    }
    // The weekday daytime rate, not the off-peak half: a spend cap must not under-count.
    assert.equal(ollamaCloudModels.find((model) => model.model === "deepseek-v4.1-flash")?.cost?.input, 0.3);
  });

  it("list_ollama_cloud_models_bounded_concurrency", async () => {
    let active = 0;
    let maxActive = 0;
    const urls: string[] = [];
    const entries = Array.from({ length: 10 }, (_, index) => ({ model: `model-${index}`, capabilities: ["completion"] }));
    const models = await listOllamaCloudModels({
      apiKey: async () => "test-key",
      fetch: (async (input) => {
        urls.push(String(input));
        if (String(input).endsWith("/api/tags")) return new Response(JSON.stringify({ models: entries }));
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return new Response(JSON.stringify({ model_info: { "x.context_length": 4096 }, capabilities: ["completion"] }), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    assert.equal(models.length, 10);
    assert.equal(urls.filter((url) => url.endsWith("/api/tags")).length, 1);
    assert.equal(urls.filter((url) => url.endsWith("/api/show")).length, 10);
    assert.ok(maxActive <= 4, `max concurrent show requests was ${maxActive}`);
  });

  // Plan 257 Task 6: one failing `/api/show` keeps that model (tags fields, no limits) instead of rejecting the list.
  it("one_failing_api_show_keeps_the_other_models", async () => {
    const entries = [
      { model: "good", capabilities: ["completion"] },
      { model: "broken", capabilities: ["completion", "vision"] },
    ];
    const models = await listOllamaCloudModels({
      apiKey: async () => "test-key",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/api/tags")) return new Response(JSON.stringify({ models: entries }));
        if (String(init?.body).includes("broken")) return new Response("upstream error", { status: 500 });
        return new Response(JSON.stringify({ model_info: { "x.context_length": 4096 }, capabilities: ["completion"] }));
      }) as typeof fetch,
    });
    assert.deepEqual(
      models.map((model) => [model.model, model.limits?.contextWindow]),
      [
        ["good", 4096],
        ["broken", undefined],
      ],
    );
    assert.deepEqual(models[1]!.capabilities?.input, ["text", "image"]);
  });

  it("ollama_cloud_balance_parses_and_hides_key", async () => {
    const balance = await ollamaCloudBalance({
      apiKey: async () => secret,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            included: {
              session: { remaining_percent: 97.08, resets_at: "2026-11-01T08:00:00Z" },
              weekly: { remaining_percent: 98.92, resets_at: "2026-11-02T00:00:00Z" },
            },
            purchased: { balance_usd: 0 },
          }),
          { headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    assert.deepEqual(balance, {
      session: { remainingPercent: 97.08, resetsAt: "2026-11-01T08:00:00Z" },
      weekly: { remainingPercent: 98.92, resetsAt: "2026-11-02T00:00:00Z" },
      purchasedUsd: 0,
    });
    await assert.rejects(
      () =>
        ollamaCloudBalance({
          apiKey: async () => secret,
          fetch: (async () => new Response(`{"error":"bad key ${secret}"}`, { status: 401 })) as typeof fetch,
        }),
      (error: Error) => !error.message.includes(secret),
    );
  });

  it("ollama_cloud_balance_reads_current_plan_included_credit", async () => {
    const balance = await ollamaCloudBalance({
      apiKey: async () => secret,
      fetch: (async () =>
        Response.json({
          included: {
            balance_usd: 59.58,
            allowance_usd: 60,
            period: { from: "2026-11-07T20:57:27Z", until: "2026-12-07T20:57:27Z" },
          },
          purchased: { balance_usd: 0 },
        })) as typeof fetch,
    });
    assert.deepEqual(balance, {
      included: { balanceUsd: 59.58, allowanceUsd: 60, periodFrom: "2026-11-07T20:57:27Z", periodUntil: "2026-12-07T20:57:27Z" },
      purchasedUsd: 0,
    });
  });
});

describe("@arnilo/prism-ai/ollama-cloud decision models", () => {
  const clef = mapOllamaCloudModel(
    { model: "clef:27b", capabilities: ["decision", "vision"] },
    { capabilities: ["decision", "vision"], model_info: { "qwen35.context_length": 65_536 } },
  );

  it("ollama_cloud_decision_capability_maps_to_decisions", () => {
    assert.equal(clef.capabilities?.decisions, true);
    assert.equal(clef.capabilities?.tools, false);
    assert.equal(clef.capabilities?.streaming, false);
    assert.deepEqual(clef.capabilities?.input, ["text", "image"]);
    assert.equal(clef.limits?.contextWindow, 65_536);
    // A chat model never declares decisions.
    assert.notEqual(mapOllamaCloudModel({ model: "gpt-oss:20b", capabilities: ["completion", "tools"] }).capabilities?.decisions, true);
  });

  it("ollama_cloud_decisions_post_systemone_with_bearer_and_hide_key", async () => {
    const calls: { url: string; auth: string | null; body: JsonObject }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)) as JsonObject,
      });
      return Response.json({
        model: "clef:27b",
        answers: { refund: { type: "noul", noul: 0.9948 } },
        usage: { input_tokens: 155, output_tokens: 0 },
      });
    }) as typeof fetch;
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: fetchImpl });
    const result = await provider.decisions!().decide({
      model: "clef:27b",
      state: { ticket: "I was charged twice." },
      questions: { refund: { type: "noul", instructions: "Is the customer requesting a refund?" } },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://ollama.com/v1/systemone");
    assert.equal(calls[0]!.auth, `Bearer ${secret}`);
    assert.equal(calls[0]!.body.model, "clef:27b");
    assert.deepEqual(result.answers.refund, { type: "noul", noul: 0.9948 });
    assert.equal(result.usage?.inputTokens, 155);
    await assert.rejects(
      () =>
        createOllamaCloudProvider({
          apiKey: async () => secret,
          fetch: (async () => new Response(`{"error":"bad key ${secret}"}`, { status: 401 })) as typeof fetch,
        }).decisions!().decide({ model: "clef:27b", questions: { q: { type: "noul", instructions: "x?" } } }),
      (error: Error) => !error.message.includes(secret),
    );
  });

  it("ollama_cloud_decision_model_generate_routes_structured_output_to_systemone", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return Response.json({ model: "clef:27b", answers: { refund: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 40 } });
    }) as typeof fetch;
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: fetchImpl });
    const events = await collectProviderEvents(provider, {
      model: clef,
      messages: [{ role: "user", content: [{ type: "text", text: "I was charged twice." }] }],
      options: {
        structuredOutput: {
          name: "verdict",
          schema: {
            type: "object",
            properties: { refund: { type: "boolean", description: "Is a refund requested?" } },
            required: ["refund"],
          },
        },
      },
    } as ProviderRequest);
    assert.deepEqual(urls, ["https://ollama.com/v1/systemone"]);
    const text = events
      .flatMap((event) => (event.type === "content_delta" && event.content.type === "text" ? [event.content.text] : []))
      .join("");
    assert.deepEqual(JSON.parse(text), { refund: true });
  });
});

function weatherTool() {
  return {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: { type: "object" as const, properties: { city: { type: "string" } }, required: ["city"] },
    execute: () => ({ toolCallId: "call_1", name: "get_weather", content: [] }),
  };
}

describe("@arnilo/prism-ai/ollama-cloud native media budget (plan 245 Task 4)", () => {
  it("ollama_native_body_applies_the_budget", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const messages: ProviderRequest["messages"] = Array.from({ length: 33 }, (_, i) => ({
      role: "user" as const,
      content: [
        { type: "text" as const, text: `shot ${i}` },
        { type: "image" as const, data: png, mimeType: "image/png" },
      ],
    }));
    const { body } = await ollamaCloudNativeBody({ model: gemma, messages });
    const wire = body.messages as { content: string; images?: string[] }[];
    assert.equal(wire.filter((message) => message.images?.length).length, 25);
    assert.ok(wire[0]!.content.includes("[image omitted: older than this request's media budget]"));
    assert.equal(wire[0]!.images, undefined);
    assert.equal(messages.filter((message) => message.content.some((block) => block.type === "image")).length, 33);
  });
});

describe("@arnilo/prism-ai/ollama-cloud history from another provider", () => {
  it("a_server_tool_of_another_provider_becomes_a_note", async () => {
    const { body } = await ollamaCloudNativeBody({
      model: gemma,
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "server_tool",
              id: "s1",
              name: "web_search",
              status: "completed",
              provider: "anthropic",
              wire: { type: "web_search_tool_result" },
            },
            { type: "text", text: "answer" },
          ],
        },
      ],
    });
    const [, assistant] = body.messages as { content: string }[];
    assert.equal(assistant!.content, "[web_search result omitted: it cannot be sent to this provider]\nanswer");
  });
});

describe("@arnilo/prism-ai/ollama-cloud credential abort (plan 257 Task 4)", () => {
  it("ollama_native_stalled_key_is_aborted", async () => {
    let fetched = 0;
    const provider = createOllamaCloudProvider({
      apiKey: () => new Promise<string>(() => {}),
      fetch: (async () => {
        fetched += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("native turn aborted")), 10);
    const events = await collectProviderEvents(provider, request(gemma, { signal: controller.signal }));
    assert.ok(Date.now() - started < 60, "abort must end the stalled key read at once");
    const error = events.find((event) => event.type === "error");
    assert.ok(error && error.type === "error");
    assert.match(error.error.message, /native turn aborted/);
    assert.equal(fetched, 0);
  });
});

describe("@arnilo/prism-ai/ollama-cloud native tool-call ids (plan 257 Task 8)", () => {
  it("ollama_calls_without_id_are_numbered_per_response", async () => {
    const frame = (name: string, args: JsonObject) => ({
      message: { role: "assistant", content: "", tool_calls: [{ function: { name, arguments: args } }] },
      done: false,
    });
    const provider = createOllamaCloudProvider({
      apiKey: async () => secret,
      fetch: (async () =>
        ok(
          ndjson([
            frame("get_weather", { city: "Paris" }),
            frame("get_weather", { city: "Rome" }),
            { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
          ]),
        )) as unknown as typeof fetch,
    });
    const events = await collectProviderEvents(provider, request(gemma, { tools: [weatherTool()] }));
    const calls = events.flatMap((event) => (event.type === "tool_call" ? [event.call] : []));
    assert.deepEqual(
      calls.map((call) => [call.id, call.arguments]),
      [
        ["call_0", { city: "Paris" }],
        ["call_1", { city: "Rome" }],
      ],
    );
  });
});

describe("@arnilo/prism-ai/ollama-cloud native byte bounds (plan 257 Task 11)", () => {
  const structuredOptions = { options: { structuredOutput: { name: "bounded", schema: { type: "object" } } } };
  const done = { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 };

  async function structuredRun(deltas: readonly string[]) {
    const frames = [...deltas.map((content) => ({ message: { content }, done: false })), done];
    const provider = createOllamaCloudProvider({ apiKey: async () => secret, fetch: (async () => ok(ndjson(frames))) as typeof fetch });
    return collectProviderEvents(provider, request(gemma, structuredOptions));
  }

  it("structured_output_overflow_fires_at_the_same_byte_count", async () => {
    // 4 × 65,536 two-byte characters = 524,288 bytes (DEFAULT_MAX_BUFFER_BYTES), half that many UTF-16 units.
    const deltas = Array.from({ length: 4 }, () => "é".repeat(65_536));
    const atBound = await structuredRun(deltas);
    assert.equal(atBound.at(-1)?.type, "done");
    const text = atBound
      .flatMap((event) => (event.type === "content_delta" && event.content.type === "text" ? [event.content.text] : []))
      .join("");
    assert.equal(new TextEncoder().encode(text).byteLength, 524_288);

    const error = terminalError(await structuredRun([...deltas, "x"]));
    assert.equal(error.message, "Ollama Cloud native structured output exceeded 524288 bytes");
  });

  it("ndjson_line_bound_fires_at_the_same_byte_count", async () => {
    const maxEventBytes = 160;
    const lineOf = (bytes: number) => {
      const base = JSON.stringify({ ...done, message: { role: "assistant", content: "" } });
      const room = bytes - new TextEncoder().encode(base).byteLength;
      const content = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
      const line = JSON.stringify({ ...done, message: { role: "assistant", content } });
      assert.equal(new TextEncoder().encode(line).byteLength, bytes);
      return line;
    };
    // One byte per chunk splits every two-byte character across reads.
    const byteStream = (text: string) => {
      const bytes = new TextEncoder().encode(text);
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < bytes.length) controller.enqueue(bytes.slice(index, ++index));
          else controller.close();
        },
      });
    };
    const run = (text: string) =>
      collectProviderEvents(
        createOllamaCloudProvider({
          apiKey: async () => secret,
          transport: { maxEventBytes },
          fetch: (async () => ok(byteStream(text))) as typeof fetch,
        }),
        request(),
      );

    assert.equal((await run(`${lineOf(maxEventBytes)}\n`)).at(-1)?.type, "done");
    assert.equal((await run(lineOf(maxEventBytes))).at(-1)?.type, "done");
    for (const text of [`${lineOf(maxEventBytes + 1)}\n`, lineOf(maxEventBytes + 1), `${lineOf(maxEventBytes + 1)}\r\n`]) {
      const error = terminalError(await run(text));
      assert.equal(error.message, `Ollama Cloud native NDJSON line exceeded ${maxEventBytes} bytes`);
    }
  });
});
