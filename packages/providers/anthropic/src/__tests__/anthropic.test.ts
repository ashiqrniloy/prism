import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAgent, type ModelConfig, type ProviderEvent, type ProviderRequest } from "@arnilo/prism";
import { providerConformance, providerPackage } from "@arnilo/prism/provider-kit";
import { packageConformance } from "@arnilo/prism/testing";
import anthropicDefinition, {
  ANTHROPIC_DEFAULT_API_KEY_REF,
  ANTHROPIC_DEFAULT_THINKING_BUDGET,
  anthropic,
  anthropicModels,
  createAnthropicProvider,
  defineAnthropicModel,
  listAnthropicModels,
  mapAnthropicModel,
} from "../index.js";
import { ANTHROPIC_THINKING_BINDING_BETA } from "../provider.js";

const UNSET_REF = "env:PRISM_TEST_UNSET_ANTHROPIC_KEY";
const model = anthropicModels[0] as ModelConfig;
const legacy = defineAnthropicModel({ model: "claude-haiku-4-5-20251001", compat: { adaptiveThinking: false } });

const request: ProviderRequest = {
  model,
  messages: [
    { role: "system", content: [{ type: "text", text: "instructions" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ],
};

/** Documented `stream: true` event sequence (named events). */
function messageStream(): ReadableStream<Uint8Array> {
  const events: [string, object][] = [
    ["message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["ping", { type: "ping" }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

const ok = () => new Response(messageStream(), { status: 200, headers: { "content-type": "text/event-stream" } });

async function capture(target: ProviderRequest): Promise<{ url: string; headers: Headers; body: any; events: ProviderEvent[] }> {
  let url = "";
  let headers = new Headers();
  let body: any;
  const provider = createAnthropicProvider({
    apiKey: async () => "sk-ant-test",
    fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
      url = String(input);
      headers = new Headers(init.headers);
      body = JSON.parse(String(init.body));
      return ok();
    }) as typeof fetch,
  });
  const events: ProviderEvent[] = [];
  for await (const event of provider.generate(target)) events.push(event);
  return { url, headers, body, events };
}

function withEnv<T>(name: string, value: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env[name];
  process.env[name] = value;
  return run().finally(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

describe("@arnilo/prism-ai/anthropic wire", () => {
  it("anthropic_posts_messages_with_x_api_key_and_pinned_version", async () => {
    const { url, headers, body, events } = await capture(request);
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    assert.equal(headers.get("x-api-key"), "sk-ant-test");
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("authorization"), null, "first-party route sends no Bearer header");
    assert.equal(body.model, "claude-opus-5-5");
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 128_000);
    assert.equal(body.system, "instructions");
    assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    assert.equal(headers.get("anthropic-beta"), ANTHROPIC_THINKING_BINDING_BETA);
    const done = events.find((event) => event.type === "done") as any;
    assert.equal(done?.stopReason, "end_turn");
    assert.equal(
      events
        .filter((event: any) => event.type === "content_delta" && event.content.type === "text")
        .map((event: any) => event.content.text)
        .join(""),
      "hello",
    );
    assert.equal(done.usage.inputTokens, 15, "input is inclusive of cache reads");
    assert.equal(done.usage.cacheReadTokens, 5);
  });

  it("anthropic_sends_effort_and_native_structured_output", async () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
    const { body } = await capture({
      ...request,
      options: { compat: { reasoning_effort: "high" }, structuredOutput: { name: "out", schema } },
    });
    assert.deepEqual(body.output_config, { effort: "high", format: { type: "json_schema", schema } });
  });

  it("anthropic_thinking_drops_blocks_bound_to_another_system_prompt_and_keeps_caller_betas", async () => {
    const { headers, body } = await capture({ ...request, options: { headers: { "Anthropic-Beta": "files-api-2025-04-14" } } });
    assert.deepEqual(body.thinking.block_binding, { prefix_mismatch_behavior: "drop_block" });
    assert.equal(headers.get("anthropic-beta"), `files-api-2025-04-14,${ANTHROPIC_THINKING_BINDING_BETA}`);
    const again = await capture({ ...request, options: { headers: { "anthropic-beta": ANTHROPIC_THINKING_BINDING_BETA } } });
    assert.equal(again.headers.get("anthropic-beta"), ANTHROPIC_THINKING_BINDING_BETA, "never sent twice");
  });

  it("anthropic_legacy_model_gets_manual_thinking_with_a_budget", async () => {
    const off = await capture({ ...request, model: legacy });
    assert.equal(off.body.thinking, undefined, "4.5 models default to thinking off");
    const on = await capture({ ...request, model: legacy, options: { compat: { thinking: true } } });
    assert.deepEqual(on.body.thinking, {
      type: "enabled",
      budget_tokens: ANTHROPIC_DEFAULT_THINKING_BUDGET,
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    const adaptive = await capture({ ...request, options: { compat: { thinking: false } } });
    assert.deepEqual(adaptive.body.thinking, { type: "disabled" });
    assert.equal(adaptive.headers.get("anthropic-beta"), null, "thinking off: no block binding and no beta");
    assert.equal(off.headers.get("anthropic-beta"), null);
  });

  it("anthropic_cache_breakpoints_use_cache_control_with_1h_ttl", async () => {
    const { body } = await capture({
      ...request,
      options: { cacheRetention: "long", cache: { breakpoints: [{ location: "system_prompt" }] } },
    });
    assert.deepEqual(body.system[0].cache_control, { type: "ephemeral", ttl: "1h" });
  });

  it("anthropic_http_errors_are_classified_and_redacted", async () => {
    const provider = createAnthropicProvider({
      apiKey: async () => "sk-ant-secret",
      fetch: (async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded sk-ant-secret" } }), {
          status: 529,
        })) as typeof fetch,
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.generate(request)) events.push(event);
    const error = events.find((event) => event.type === "error") as any;
    assert.ok(error);
    assert.equal(JSON.stringify(error).includes("sk-ant-secret"), false);
    assert.match(JSON.stringify(error), /529/);
  });
});

describe("@arnilo/prism-ai/anthropic models", () => {
  it("anthropic_maps_models_api_capabilities", () => {
    const mapped = mapAnthropicModel({
      id: "claude-haiku-4-5-20251001",
      display_name: "Claude Haiku 4.5",
      max_input_tokens: 200_000,
      max_tokens: 64_000,
      capabilities: {
        image_input: { supported: true },
        pdf_input: { supported: false },
        structured_outputs: { supported: true },
        effort: { supported: false },
        thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } },
      },
    });
    assert.equal(mapped.provider, "anthropic");
    assert.deepEqual(mapped.limits, { contextWindow: 200_000, maxOutputTokens: 64_000 });
    assert.deepEqual(mapped.capabilities?.input, ["text", "image"]);
    assert.equal(mapped.capabilities?.structuredOutput, "json_schema");
    assert.equal(mapped.capabilities?.thinkingLevels, undefined);
    assert.equal(mapped.compat?.adaptiveThinking, false);
    assert.equal(mapped.compat?.thinkingFamily, "thinking_type");

    const current = mapAnthropicModel({
      id: "claude-opus-5-5",
      capabilities: {
        effort: {
          supported: true,
          low: { supported: true },
          medium: { supported: true },
          high: { supported: true },
          xhigh: null,
          max: { supported: true },
        },
        thinking: { supported: true, types: { adaptive: { supported: true } } },
      },
    });
    assert.deepEqual(current.capabilities?.thinkingLevels, ["low", "medium", "high", "max"]);
    assert.equal(current.compat?.thinkingFamily, "reasoning_effort");
  });

  it("anthropic_lists_models_across_pages_and_drops_retired", async () => {
    const urls: string[] = [];
    const headers: Headers[] = [];
    const pages = [
      { data: [{ id: "claude-opus-5-5", lifecycle: "active" }], has_more: true, last_id: "claude-opus-5-5" },
      {
        data: [
          { id: "claude-old", lifecycle: "retired" },
          { id: "claude-sonnet-4-6", lifecycle: "deprecated" },
        ],
        has_more: false,
      },
    ];
    const listed = await listAnthropicModels({
      apiKey: async () => "sk-ant-test",
      fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
        urls.push(String(input));
        headers.push(new Headers(init.headers));
        return new Response(JSON.stringify(pages[urls.length - 1]), { status: 200 });
      }) as typeof fetch,
    });
    assert.deepEqual(
      listed.map((entry) => entry.model),
      ["claude-opus-5-5", "claude-sonnet-4-6"],
    );
    assert.deepEqual(urls, [
      "https://api.anthropic.com/v1/models?limit=1000",
      "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-opus-5-5",
    ]);
    assert.equal(headers[0]?.get("x-api-key"), "sk-ant-test");
    assert.equal(headers[0]?.get("anthropic-version"), "2023-06-01");
  });
});

describe("@arnilo/prism-ai/anthropic package", () => {
  it("anthropic_passes_package_conformance", async () => {
    const result = await packageConformance(anthropicDefinition, { config: { apiKey: "env:PRISM_TEST_ANTHROPIC_CONFORMANCE" } });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
      JSON.stringify(result.checks),
    );
  });

  it("anthropic_passes_provider_conformance", async () => {
    const key = "sk-ant-canary-key-should-not-surface";
    let captured: Headers | undefined;
    const fetchImpl = (async (_input: unknown, init: RequestInit) => {
      captured = new Headers(init.headers);
      return ok();
    }) as typeof fetch;
    await providerConformance(() => createAnthropicProvider({ apiKey: async () => key, fetch: fetchImpl }), {
      request,
      secrets: [key],
      headers: {
        owned: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        caller: { "x-api-key": "hijack", "anthropic-version": "1999-01-01", "content-type": "text/plain", "x-trace": "1" },
        captured: () => captured,
      },
      expect: { text: "hello" },
    });
  });

  it("anthropic_passes_recorded_conformance", async () => {
    const key = "sk-ant-recorded-key-should-not-surface";
    const sent: { messages: { role: string; content: { type: string }[] }[] }[] = [];
    const recording = new URL("./wire/", import.meta.url);
    const result = await providerConformance(
      (fetchImpl) => {
        const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
          sent.push(JSON.parse(String(init?.body)));
          return fetchImpl!(input, init);
        }) as typeof fetch;
        return createAnthropicProvider({ apiKey: async () => key, fetch: spy });
      },
      { recordings: recording, models: anthropicModels, secrets: [key] },
    );
    assert.equal(result.ok, true);
    assert.equal(result.scenarios.length, 7);
    // The recorded search, its result and its citation go back exactly as they came.
    const search = JSON.parse(readFileSync(new URL("web-search.json", recording), "utf8"));
    const replayed = sent.find((body) => body.messages.some((message) => message.content[0]?.type === "server_tool_use"));
    assert.deepEqual(replayed?.messages, search[1].requestBody.messages);
  });

  it("anthropic_default_api_key_ref_is_the_vendor_env_var", () => {
    assert.equal(ANTHROPIC_DEFAULT_API_KEY_REF, "env:ANTHROPIC_API_KEY");
    assert.equal(anthropicDefinition.config?.properties?.apiKey?.default, ANTHROPIC_DEFAULT_API_KEY_REF);
    assert.equal(anthropicDefinition.config?.properties?.apiKey?.["x-prism-secret"], true);
  });

  it("anthropic_missing_key_notes_status_lists_offline_catalog_and_fails_runs", async () => {
    const agent = await createAgent({ model: { provider: "anthropic", model: model.model }, packages: [anthropic({ apiKey: UNSET_REF })] });
    try {
      const notes = agent.inspect().statusNotes.filter((note) => note.message === `anthropic: no API key at ${UNSET_REF}`);
      assert.equal(notes.length, 1);
      const listed = await agent.models.list();
      assert.ok(listed.some((entry) => entry.model === "claude-sonnet-5-5"));
      const session = await agent.session();
      const result = await session.run("hi");
      assert.equal(result.status, "failed");
      assert.equal((result as { error?: { code?: string } }).error?.code, "credential_unavailable");
    } finally {
      await agent.dispose();
    }
  });

  it("anthropic_discovery_failure_falls_back_to_offline_catalog", async () => {
    await withEnv("PRISM_TEST_ANTHROPIC_KEY", "sk-ant-discovery", async () => {
      const urls: string[] = [];
      const agent = await createAgent({
        model: { provider: "anthropic", model: model.model },
        packages: [
          anthropic({
            id: "claude-proxy",
            apiKey: "env:PRISM_TEST_ANTHROPIC_KEY",
            fetch: (async (input: RequestInfo | URL) => {
              urls.push(String(input));
              return new Response(JSON.stringify({ error: { type: "api_error", message: "down" } }), { status: 500 });
            }) as typeof fetch,
          }),
        ],
      });
      try {
        const listed = await agent.models.list();
        assert.ok(
          urls.some((url) => url.endsWith("/v1/models?limit=1000")),
          "discovery ran",
        );
        const sonnet = listed.find((entry) => entry.model === "claude-sonnet-5-5");
        assert.ok(sonnet, JSON.stringify(listed));
        assert.equal(sonnet.provider, "claude-proxy");
        assert.equal(sonnet.cache?.kind, "cache_control");
      } finally {
        await agent.dispose();
      }
    });
  });

  it("anthropic_max_catalog_bytes_bounds_discovery", async () => {
    const page = JSON.stringify({
      data: [{ id: "claude-live-only", lifecycle: "active", display_name: "x".repeat(4096) }],
      has_more: false,
    });
    const fetchImpl = (async () => new Response(page, { status: 200 })) as typeof fetch;
    // The bound is per page body: under it the live entry answers, over it discovery fails.
    const listed = await listAnthropicModels({ apiKey: async () => "sk-ant-test", fetch: fetchImpl, maxBodyBytes: 64 * 1024 });
    assert.deepEqual(
      listed.map((entry) => entry.model),
      ["claude-live-only"],
    );
    await assert.rejects(() => listAnthropicModels({ apiKey: async () => "sk-ant-test", fetch: fetchImpl, maxBodyBytes: 64 }));
    await withEnv("PRISM_TEST_ANTHROPIC_KEY", "sk-ant-bound", async () => {
      const agent = await createAgent({
        model: { provider: "anthropic", model: model.model },
        packages: [anthropic({ apiKey: "env:PRISM_TEST_ANTHROPIC_KEY", transport: { maxCatalogBytes: 64 }, fetch: fetchImpl })],
      });
      try {
        const models = (await agent.models.list()).map((entry) => entry.model);
        assert.equal(models.includes("claude-live-only"), false);
        assert.ok(models.includes("claude-sonnet-5-5"), "the offline catalog answers");
      } finally {
        await agent.dispose();
      }
    });
  });

  it("anthropic_literal_api_key_fails_config_validation", async () => {
    await assert.rejects(
      () => createAgent({ model: { provider: "anthropic", model: model.model }, packages: [anthropic({ apiKey: "sk-ant-literal" })] }),
      (error: { code?: string }) => error.code === "secret_literal",
    );
  });

  it("anthropic_runs_end_to_end_and_the_key_never_surfaces", async () => {
    const secret = "sk-ant-e2e-canary-should-not-surface";
    await withEnv("PRISM_TEST_ANTHROPIC_KEY", secret, async () => {
      const urls: string[] = [];
      const agent = await createAgent({
        model: { provider: "anthropic", model: model.model },
        packages: [
          anthropic({
            apiKey: "env:PRISM_TEST_ANTHROPIC_KEY",
            fetch: (async (input: RequestInfo | URL) => {
              urls.push(String(input));
              return ok();
            }) as typeof fetch,
          }),
        ],
      });
      try {
        assert.deepEqual(urls, [], "setup must not fetch");
        const session = await agent.session();
        const events: unknown[] = [];
        const reader = (async () => {
          for await (const event of session.subscribe()) events.push(event);
        })();
        const result = await session.run("hi");
        await reader;
        assert.equal(result.status, "completed", JSON.stringify(result));
        assert.equal(urls.at(-1), "https://api.anthropic.com/v1/messages");
        assert.equal((JSON.stringify(agent.inspect()) + JSON.stringify(events)).includes(secret), false);
      } finally {
        await agent.dispose();
      }
    });
  });

  it("a_run_that_compacts_between_turns_never_sends_a_body_without_messages", async () => {
    // A-dev smoke (plan 223): the newest tool result alone was over the kept tail, so only the summary was left. It is a
    // system message, the body had no `messages`, and the API answered 400.
    const bodies: { messages?: { role: string }[]; system?: unknown }[] = [];
    const toolUse = [
      { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "dump", input: {} } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    const agent = await createAgent({
      model: { ...model, limits: { contextWindow: 20_000, maxOutputTokens: 500 } },
      packages: [
        providerPackage("anthropic-under-test", [
          createAnthropicProvider({
            apiKey: async () => "sk-ant-test",
            fetch: (async (_input: unknown, init: RequestInit) => {
              bodies.push(JSON.parse(String(init.body)));
              if (bodies.length > 1) return ok();
              const text = toolUse.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
              return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
            }) as typeof fetch,
          }),
        ]),
      ],
      tools: {
        add: [
          {
            name: "dump",
            description: "Return a large log dump.",
            parameters: { type: "object", properties: {} },
            execute: (_args: unknown, context: { readonly toolCallId: string }) => ({
              toolCallId: context.toolCallId,
              name: "dump",
              value: "x".repeat(64_000),
            }),
          },
        ],
      },
    });
    const result = await (await agent.session()).run("read the dump");
    await agent.dispose();
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.equal(bodies.length, 2);
    assert.match(JSON.stringify(bodies[1]?.system), /Summary/i, "the compaction ran");
    assert.deepEqual(
      bodies[1]?.messages?.map((message) => message.role),
      ["user"],
    );
  });
});
