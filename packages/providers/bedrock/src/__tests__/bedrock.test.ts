import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type ModelConfig, type ProviderEvent, type ProviderRequest } from "@arnilo/prism";
import { providerConformance } from "@arnilo/prism/provider-kit";
import { packageConformance } from "@arnilo/prism/testing";
import bedrockDefinition, {
  BEDROCK_DEFAULT_API_KEY_REF,
  bedrock,
  bedrockModels,
  bedrockRuntimeBaseUrl,
  createBedrockProvider,
  routeForBedrockModel,
} from "../index.js";

const KEY = "ABSKtest-bedrock-key-should-not-surface";
const UNSET_REF = "env:PRISM_TEST_UNSET_BEDROCK_KEY";
const byId = (id: string) => bedrockModels.find((model) => model.model === id) as ModelConfig;
const claude = byId("global.anthropic.claude-haiku-5-5");
const gpt = byId("global.openai.gpt-6-luna");
const oss = byId("openai.gpt-oss-120b-1:0");

const requestFor = (model: ModelConfig): ProviderRequest => ({
  model,
  messages: [
    { role: "system", content: [{ type: "text", text: "instructions" }] },
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ],
});

function sse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames.join("")));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const named = (events: [string, object][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function messagesStream(): Response {
  return sse(
    named([
      ["message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
      ["message_stop", { type: "message_stop" }],
    ]),
  );
}

function chatStream(): Response {
  const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return sse([
    chunk({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }] }),
    chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    chunk({ id: "c1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }),
    "data: [DONE]\n\n",
  ]);
}

function responsesStream(): Response {
  return sse(
    named([
      ["response.created", { type: "response.created", response: { id: "r1", status: "in_progress" } }],
      [
        "response.output_text.delta",
        { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "hello" },
      ],
      [
        "response.completed",
        {
          type: "response.completed",
          response: { id: "r1", status: "completed", usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } },
        },
      ],
    ]),
  );
}

function streamFor(url: string): Response {
  if (url.endsWith("/anthropic/v1/messages")) return messagesStream();
  if (url.endsWith("/openai/v1/responses")) return responsesStream();
  return chatStream();
}

interface Captured {
  url: string;
  headers: Headers;
  body: any;
  events: ProviderEvent[];
}

async function capture(target: ProviderRequest, options: { region?: string; baseUrl?: string } = {}): Promise<Captured> {
  const seen: Omit<Captured, "events"> = { url: "", headers: new Headers(), body: undefined };
  const provider = createBedrockProvider({
    ...options,
    apiKey: async () => KEY,
    fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
      seen.url = String(input);
      seen.headers = new Headers(init.headers);
      seen.body = JSON.parse(String(init.body));
      return streamFor(seen.url);
    }) as typeof fetch,
  });
  const events: ProviderEvent[] = [];
  for await (const event of provider.generate(target)) events.push(event);
  return { ...seen, events };
}

const text = (events: ProviderEvent[]) =>
  events
    .filter((event: any) => event.type === "content_delta" && event.content.type === "text")
    .map((event: any) => event.content.text)
    .join("");

describe("@arnilo/prism-ai/bedrock routing", () => {
  it("bedrock_routes_claude_to_messages_closed_gpt_to_responses_and_the_rest_to_chat", () => {
    assert.equal(routeForBedrockModel("global.anthropic.claude-sonnet-5-5"), "anthropic");
    assert.equal(routeForBedrockModel("anthropic.claude-haiku-4-5-20251001-v1:0"), "anthropic");
    assert.equal(routeForBedrockModel("us.openai.gpt-5.6-sol"), "responses");
    assert.equal(routeForBedrockModel("openai.gpt-oss-120b-1:0"), "openai");
    assert.equal(routeForBedrockModel("moonshotai.kimi-k3"), "openai");
    assert.equal(routeForBedrockModel("deepseek.v3.2"), "openai");
  });

  it("bedrock_region_builds_the_runtime_host_and_rejects_host_injection", () => {
    assert.equal(bedrockRuntimeBaseUrl(), "https://bedrock-runtime.us-east-1.amazonaws.com");
    assert.equal(bedrockRuntimeBaseUrl("us-gov-west-1"), "https://bedrock-runtime.us-gov-west-1.amazonaws.com");
    for (const bad of ["evil.com/", "us-east-1.evil.com#", "US-EAST-1", ""]) {
      assert.throws(() => bedrockRuntimeBaseUrl(bad), /Invalid AWS Region/);
    }
  });
});

describe("@arnilo/prism-ai/bedrock wire", () => {
  it("bedrock_messages_posts_x_api_key_with_version_and_no_bearer", async () => {
    const { url, headers, body, events } = await capture(requestFor(claude), { region: "eu-west-1" });
    assert.equal(url, "https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1/messages");
    assert.equal(headers.get("x-api-key"), KEY);
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    assert.equal(headers.get("authorization"), null);
    assert.equal(body.model, "global.anthropic.claude-haiku-5-5");
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 128_000);
    assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(text(events), "hello");
    assert.equal((events.find((event) => event.type === "done") as any)?.stopReason, "end_turn");
  });

  it("bedrock_messages_sends_effort_and_native_structured_output", async () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
    const { body } = await capture({
      ...requestFor(claude),
      options: { compat: { reasoning_effort: "high" }, structuredOutput: { name: "out", schema } },
    });
    assert.deepEqual(body.output_config, { effort: "high", format: { type: "json_schema", schema } });
  });

  it("bedrock_responses_posts_bearer_and_stores_nothing", async () => {
    const { url, headers, body, events } = await capture(requestFor(gpt));
    assert.equal(url, "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses");
    assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(body.model, "global.openai.gpt-6-luna");
    assert.equal(body.store, false);
    assert.equal(body.previous_response_id, undefined);
    assert.equal(text(events), "hello");
  });

  it("bedrock_chat_posts_bearer_to_openai_v1", async () => {
    const { url, headers, body, events } = await capture(requestFor(oss), {
      baseUrl: "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com/",
    });
    assert.equal(url, "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com/openai/v1/chat/completions");
    assert.equal(headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(body.model, "openai.gpt-oss-120b-1:0");
    assert.equal(body.stream, true);
    assert.equal(text(events), "hello");
  });

  it("bedrock_compat_route_overrides_the_default_wire", async () => {
    const { url } = await capture(requestFor({ ...gpt, compat: { ...gpt.compat, route: "openai" } }));
    assert.match(url, /\/openai\/v1\/chat\/completions$/);
  });

  it("bedrock_http_errors_are_classified_and_redacted", async () => {
    const provider = createBedrockProvider({
      apiKey: async () => KEY,
      fetch: (async () =>
        new Response(JSON.stringify({ message: `Too many requests ${KEY}` }), {
          status: 429,
          headers: { "x-amzn-errortype": "ThrottlingException" },
        })) as typeof fetch,
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.generate(requestFor(oss))) events.push(event);
    const error = events.find((event) => event.type === "error") as any;
    assert.ok(error);
    assert.equal(JSON.stringify(error).includes(KEY), false);
    assert.match(JSON.stringify(error), /429/);
  });
});

describe("@arnilo/prism-ai/bedrock package", () => {
  it("bedrock_passes_package_conformance", async () => {
    const result = await packageConformance(bedrockDefinition, { config: { apiKey: "env:PRISM_TEST_BEDROCK_CONFORMANCE" } });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
      JSON.stringify(result.checks),
    );
  });

  it("bedrock_passes_provider_conformance_with_owned_headers", async () => {
    let captured: Headers | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit) => {
      captured = new Headers(init.headers);
      return streamFor(String(input));
    }) as typeof fetch;
    await providerConformance(() => createBedrockProvider({ apiKey: async () => KEY, fetch: fetchImpl }), {
      request: requestFor(oss),
      secrets: [KEY],
      headers: {
        owned: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
        caller: { authorization: "Bearer hijack", "content-type": "text/plain", "x-trace": "1" },
        captured: () => captured,
      },
      expect: { text: "hello" },
    });
  });

  it("bedrock_passes_recorded_conformance_on_all_three_wires", async () => {
    const result = await providerConformance((fetchImpl) => createBedrockProvider({ apiKey: async () => KEY, fetch: fetchImpl }), {
      recordings: new URL("./wire/", import.meta.url),
      models: bedrockModels,
      secrets: [KEY],
    });
    assert.equal(result.ok, true, JSON.stringify(result.scenarios.filter((scenario) => !scenario.ok)));
    assert.equal(result.scenarios.length, 7);
  });

  it("bedrock_default_api_key_ref_is_bedrock_api_key", () => {
    assert.equal(BEDROCK_DEFAULT_API_KEY_REF, "env:BEDROCK_API_KEY");
    assert.equal(bedrockDefinition.config?.properties?.apiKey?.default, BEDROCK_DEFAULT_API_KEY_REF);
    assert.equal(bedrockDefinition.config?.properties?.apiKey?.["x-prism-secret"], true);
  });

  it("bedrock_missing_key_notes_status_lists_catalog_and_fails_runs", async () => {
    const agent = await createAgent({ model: { provider: "bedrock", model: claude.model }, packages: [bedrock({ apiKey: UNSET_REF })] });
    try {
      assert.equal(agent.inspect().statusNotes.filter((note) => note.message === `bedrock: no API key at ${UNSET_REF}`).length, 1);
      const listed = await agent.models.list();
      assert.ok(listed.some((entry) => entry.model === "global.openai.gpt-6-luna"));
      const session = await agent.session();
      const result = await session.run("hi");
      assert.equal(result.status, "failed");
      assert.equal((result as { error?: { code?: string } }).error?.code, "credential_unavailable");
    } finally {
      await agent.dispose();
    }
  });

  it("bedrock_literal_api_key_fails_config_validation", async () => {
    await assert.rejects(
      () => createAgent({ model: { provider: "bedrock", model: claude.model }, packages: [bedrock({ apiKey: "ABSKliteral" })] }),
      (error: { code?: string }) => error.code === "secret_literal",
    );
  });

  it("bedrock_runs_end_to_end_in_the_configured_region_and_the_key_never_surfaces", async () => {
    const previous = process.env.PRISM_TEST_BEDROCK_KEY;
    process.env.PRISM_TEST_BEDROCK_KEY = KEY;
    const urls: string[] = [];
    const agent = await createAgent({
      model: { provider: "bedrock", model: oss.model },
      packages: [
        bedrock({
          apiKey: "env:PRISM_TEST_BEDROCK_KEY",
          region: "us-west-2",
          fetch: (async (input: RequestInfo | URL) => {
            urls.push(String(input));
            return streamFor(String(input));
          }) as typeof fetch,
        }),
      ],
    });
    try {
      assert.deepEqual(urls, [], "setup must not fetch");
      const session = await agent.session();
      const result = await session.run("hi");
      assert.equal(result.status, "completed", JSON.stringify(result));
      assert.equal(urls.at(-1), "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/chat/completions");
      assert.equal(JSON.stringify(agent.inspect()).includes(KEY), false);
    } finally {
      await agent.dispose();
      if (previous === undefined) delete process.env.PRISM_TEST_BEDROCK_KEY;
      else process.env.PRISM_TEST_BEDROCK_KEY = previous;
    }
  });
});
