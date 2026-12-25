import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type ModelConfig, type ProviderEvent, type ProviderRequest } from "@arnilo/prism";
import { providerConformance } from "@arnilo/prism/provider-kit";
import { LIVE_WEATHER_TOOL, packageConformance } from "@arnilo/prism/testing";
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
  if (url.endsWith("/v1/responses")) return responsesStream();
  return chatStream();
}

interface Captured {
  url: string;
  headers: Headers;
  body: any;
  events: ProviderEvent[];
}

async function capture(
  target: ProviderRequest,
  options: {
    region?: string;
    baseUrl?: string;
    endpoint?: "runtime" | "mantle";
    mantlePathPrefix?: "/v1" | "/openai/v1";
    guardrail?: { identifier: string; version: string };
  } = {},
): Promise<Captured> {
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
  });

  it("bedrock_china_region_uses_the_cn_host", async () => {
    assert.equal(bedrockRuntimeBaseUrl("cn-north-1"), "https://bedrock-runtime.cn-north-1.amazonaws.com.cn");
    assert.equal(bedrockRuntimeBaseUrl("cn-northwest-1"), "https://bedrock-runtime.cn-northwest-1.amazonaws.com.cn");
    const { url } = await capture(requestFor(oss), { region: "cn-north-1" });
    assert.equal(url, "https://bedrock-runtime.cn-north-1.amazonaws.com.cn/openai/v1/chat/completions");
    for (const bad of ["evil.com/", "us-east-1.evil.com#", "US-EAST-1", ""]) {
      assert.throws(() => bedrockRuntimeBaseUrl(bad), /Invalid AWS Region/);
    }
  });
});

describe("@arnilo/prism-ai/bedrock wire", () => {
  it("guardrails_are_owned_and_sent_on_both_runtime_openai_routes", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    for (const route of ["openai", "responses"] as const) {
      const result = await capture(
        {
          ...requestFor({ ...ergo, compat: { ...ergo.compat, route } }),
          options: { headers: { "X-AMZN-BEDROCK-GUARDRAILIDENTIFIER": "attacker", "x-amzn-bedrock-guardrailversion": "DRAFT" } },
        },
        { guardrail: { identifier: "configured-id", version: "7" } },
      );
      assert.equal(result.headers.get("x-amzn-bedrock-guardrailidentifier"), "configured-id");
      assert.equal(result.headers.get("x-amzn-bedrock-guardrailversion"), "7");
      assert.ok(result.events.some((event) => event.type === "done"));
    }
  });

  it("guardrails_fail_closed_for_unsupported_routes_and_invalid_config", async () => {
    const result = await capture(requestFor(claude), { guardrail: { identifier: "configured-id", version: "1" } });
    assert.equal(result.url, "");
    assert.ok(result.events.some((event) => event.type === "error"));
    assert.throws(
      () => createBedrockProvider({ endpoint: "mantle", guardrail: { identifier: "configured-id", version: "1" } }),
      /`guardrail`.*`endpoint: "mantle"`/,
    );
    for (const guardrail of [
      null,
      { identifier: "", version: "1" },
      { identifier: "ok\nInjected: yes", version: "1" },
      { identifier: "ok", version: "" },
    ]) {
      assert.throws(() => createBedrockProvider({ guardrail: guardrail as any }), /guardrail/i);
    }
  });

  it("guardrail_configuration_is_snapshotted", async () => {
    const guardrail = { identifier: "configured-id", version: "1" };
    let headers = new Headers();
    const provider = createBedrockProvider({
      guardrail,
      apiKey: async () => KEY,
      fetch: (async (_input: RequestInfo | URL, init: RequestInit) => {
        headers = new Headers(init.headers);
        return chatStream();
      }) as typeof fetch,
    });
    guardrail.identifier = "changed";
    guardrail.version = "2";
    for await (const _event of provider.generate(requestFor(oss))) {
      /* drain */
    }
    assert.equal(headers.get("x-amzn-bedrock-guardrailidentifier"), "configured-id");
    assert.equal(headers.get("x-amzn-bedrock-guardrailversion"), "1");
  });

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

  it("mantle_uses_its_own_paths_and_regional_host", async () => {
    const model = { ...oss, model: "openai.gpt-oss-120b" };
    const chat = await capture(requestFor(model), { endpoint: "mantle", region: "us-west-2" });
    assert.equal(chat.url, "https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions");
    assert.equal(chat.headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(text(chat.events), "hello");
    const responses = await capture(requestFor({ ...model, compat: { ...model.compat, route: "responses" } }), { endpoint: "mantle" });
    assert.equal(responses.url, "https://bedrock-mantle.us-east-1.api.aws/v1/responses");
    assert.equal(text(responses.events), "hello");
    const prefixed = await capture(requestFor(model), { endpoint: "mantle", mantlePathPrefix: "/openai/v1" });
    assert.equal(prefixed.url, "https://bedrock-mantle.us-east-1.api.aws/openai/v1/chat/completions");
    const messages = await capture(requestFor(claude), { endpoint: "mantle", baseUrl: "https://example.com" });
    assert.equal(messages.url, "https://example.com/anthropic/v1/messages");
    assert.throws(() => createBedrockProvider({ endpoint: "mantle", region: "evil.com" }), /Invalid AWS Region/);
  });

  it("mantle_chat_accepts_final_usage_without_done_but_rejects_truncation", async () => {
    const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
    const finish = chunk({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "get_weather", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
    const usage = chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
    for (const [endpoint, frames, succeeds] of [
      ["mantle", [finish, usage], true],
      ["mantle", [finish], false],
      ["mantle", [usage], false],
      ["mantle", [usage, finish], false],
      ["mantle", [finish, chunk({ choices: [], usage: {} })], false],
      ["mantle", [finish, usage, chunk({ choices: [{ delta: { content: "late" } }] })], false],
      ["mantle", [finish, usage, chunk({ error: { message: "upstream failure" } })], false],
      ["runtime", [finish, usage], false],
    ] as const) {
      const provider = createBedrockProvider({ endpoint, apiKey: async () => KEY, fetch: (async () => sse([...frames])) as typeof fetch });
      const events: ProviderEvent[] = [];
      for await (const event of provider.generate(requestFor(oss))) events.push(event);
      assert.equal(
        events.some((event) => event.type === "done"),
        succeeds,
        `${endpoint}: ${frames.length} frames`,
      );
      assert.equal(
        events.some((event) => event.type === "error"),
        !succeeds,
      );
      assert.equal(
        events.some((event) => event.type === "tool_call"),
        succeeds,
      );
    }
  });

  it("ergo_is_available_in_the_runtime_catalog", () => {
    const ergo = byId("global.amazon.ergo-1.0");
    assert.ok(ergo);
    assert.equal(ergo.limits?.contextWindow, 1_000_000);
    assert.deepEqual(ergo.cache, { kind: "implicit" });
    assert.equal(routeForBedrockModel(ergo.model), "openai");
  });

  it("ergo_explicit_system_cache_breakpoint_is_sent_on_both_runtime_wires", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    for (const route of ["openai", "responses"] as const) {
      const { body } = await capture({
        ...requestFor({ ...ergo, compat: { ...ergo.compat, route } }),
        options: { cache: { breakpoints: [{ location: "system_prompt" }] } },
      });
      const system = route === "openai" ? body.messages[0] : body.input[0];
      assert.equal(system.role, "system");
      assert.equal(system.content[0].text, "instructions");
      assert.deepEqual(system.content[0].prompt_cache_breakpoint, { mode: "explicit" });
      assert.deepEqual(body.prompt_cache_options, { mode: "explicit" });
      if (route === "responses") assert.equal(body.instructions, undefined);
    }
  });

  it("ergo_explicit_tools_cache_precedes_system_on_both_runtime_wires", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    for (const route of ["openai", "responses"] as const) {
      for (const withSystemBreakpoint of [false, true]) {
        const { body, events } = await capture({
          ...requestFor({ ...ergo, compat: { ...ergo.compat, route } }),
          tools: [LIVE_WEATHER_TOOL],
          options: {
            cache: { breakpoints: [{ location: "tools" }, ...(withSystemBreakpoint ? [{ location: "system_prompt" as const }] : [])] },
          },
        });
        assert.ok(events.some((event) => event.type === "done"));
        const messages = route === "openai" ? body.messages : body.input;
        assert.equal(messages[0].role, "system");
        assert.equal(messages[0].content[0].text, " ");
        assert.deepEqual(messages[0].content[0].prompt_cache_breakpoint, { mode: "explicit" });
        assert.equal(messages[1].role, "system");
        const content = messages[1].content;
        assert.equal(typeof content === "string" ? content : content[0].text, "instructions");
        if (withSystemBreakpoint) assert.deepEqual(content[0].prompt_cache_breakpoint, { mode: "explicit" });
        else if (typeof content !== "string") assert.equal(content[0].prompt_cache_breakpoint, undefined);
        assert.equal(body.instructions, undefined);
        assert.equal(body.tools.length, 1);
        assert.deepEqual(body.prompt_cache_options, { mode: "explicit" });
      }
    }
  });

  it("ergo_tools_checkpoint_handles_absent_system_and_disabled_tools", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    for (const route of ["openai", "responses"] as const) {
      const model = { ...ergo, compat: { ...ergo.compat, route } };
      const base = {
        model,
        messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }],
        tools: [LIVE_WEATHER_TOOL],
      };
      const { body, events } = await capture({ ...base, options: { cache: { breakpoints: [{ location: "tools" }] } } });
      assert.ok(events.some((event) => event.type === "done"));
      assert.equal((route === "openai" ? body.messages : body.input)[0].content[0].text, " ");
      const disabled = await capture({
        ...base,
        options: { extra: { tool_choice: "none" }, cache: { breakpoints: [{ location: "tools" }] } },
      });
      assert.ok(disabled.events.some((event) => event.type === "done"));
      assert.equal(disabled.body.prompt_cache_options, undefined);
      assert.equal((route === "openai" ? disabled.body.messages : disabled.body.input)[0].role, "user");
      const off = await capture({ ...base, options: { cache: { mode: "off", breakpoints: [{ location: "tools" }] } } });
      assert.equal(off.body.prompt_cache_options, undefined);
      assert.equal((route === "openai" ? off.body.messages : off.body.input)[0].role, "user");
    }
  });

  it("bedrock_unsupported_breakpoint_is_dropped_with_a_note", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    for (const route of ["openai", "responses"] as const) {
      const notes: string[] = [];
      const bodies: any[] = [];
      const provider = createBedrockProvider({
        apiKey: async () => KEY,
        note: (_level, message) => notes.push(message),
        fetch: (async (input: RequestInfo | URL, init: RequestInit) => {
          bodies.push(JSON.parse(String(init.body)));
          return streamFor(String(input));
        }) as typeof fetch,
      });
      const model = { ...ergo, compat: { ...ergo.compat, route } };
      for (const breakpoints of [
        [{ location: "last_message" as const }],
        [{ location: "system_prompt" as const, ttl: "long" as const }],
        [{ location: "last_message" as const }, { location: "system_prompt" as const }],
        [{ location: "tools" as const }],
      ]) {
        const events: ProviderEvent[] = [];
        for await (const event of provider.generate({ ...requestFor(model), options: { cache: { breakpoints } } })) events.push(event);
        assert.ok(
          events.some((event) => event.type === "done"),
          JSON.stringify(events),
        );
      }
      // Nothing honorable: the body is unchanged. A supported system breakpoint next to a dropped one is kept.
      for (const index of [0, 1, 3]) assert.equal(bodies[index].prompt_cache_options, undefined);
      const kept = route === "openai" ? bodies[2].messages[0] : bodies[2].input[0];
      assert.deepEqual(kept.content[0].prompt_cache_breakpoint, { mode: "explicit" });
      // One note per reason per provider, not one per turn.
      assert.deepEqual(notes, [
        "bedrock: Ergo supports only tools and system_prompt cache breakpoints with its default TTL on this route; other breakpoints are dropped",
        "bedrock: Ergo tools cache breakpoint requires enabled tools; it is dropped",
      ]);
    }
  });

  it("bedrock_package_notes_a_dropped_breakpoint_once", async () => {
    const ergo = byId("global.amazon.ergo-1.0");
    const previous = process.env.PRISM_TEST_BEDROCK_KEY;
    process.env.PRISM_TEST_BEDROCK_KEY = KEY;
    const agent = await createAgent({
      model: ergo,
      packages: [
        bedrock({
          apiKey: "env:PRISM_TEST_BEDROCK_KEY",
          fetch: (async (input: RequestInfo | URL) => streamFor(String(input))) as typeof fetch,
        }),
      ],
    });
    try {
      const session = await agent.session();
      for (let turn = 0; turn < 2; turn += 1) {
        const result = await session.run("hi", { providerOptions: { cache: { breakpoints: [{ location: "last_message" }] } } } as never);
        assert.equal(result.status, "completed", JSON.stringify(result));
      }
      const notes = agent.inspect().statusNotes.filter((note) => note.message.includes("Ergo supports only"));
      assert.equal(notes.length, 1);
      assert.equal(notes[0]?.level, "warn");
    } finally {
      await agent.dispose();
      if (previous === undefined) delete process.env.PRISM_TEST_BEDROCK_KEY;
      else process.env.PRISM_TEST_BEDROCK_KEY = previous;
    }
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

describe("@arnilo/prism-ai/bedrock inline reasoning", () => {
  const stream = async (contents: string[]) => {
    const chunk = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
    const provider = createBedrockProvider({
      apiKey: async () => KEY,
      fetch: (async () =>
        sse([
          ...contents.map((content) => chunk({ choices: [{ index: 0, delta: { content } }] })),
          chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }),
          "data: [DONE]\n\n",
        ])) as unknown as typeof fetch,
    });
    const out = { text: "", thinking: "" };
    for await (const event of provider.generate(requestFor(byId("nvidia.nemotron-super-3-120b")))) {
      if (event.type === "error") throw new Error(event.error.message);
      if (event.type !== "content_delta") continue;
      if (event.content.type === "text" || event.content.type === "thinking") out[event.content.type] += event.content.text;
    }
    return out;
  };

  it("reads each wrapped delta as thinking and leaves the answer clean", async () => {
    assert.deepEqual(await stream(["<reasoning>17*20=340,</reasoning>", "<reasoning> plus 51\n</reasoning>", "391"]), {
      text: "391",
      thinking: "17*20=340, plus 51\n",
    });
  });

  it("keeps a tag the answer itself mentions as text", async () => {
    const answer = "Use a <reasoning>note</reasoning> tag.";
    assert.deepEqual(await stream([answer]), { text: answer, thinking: "" });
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

  it("bedrock_package_passes_mantle_endpoint_and_prefix_to_provider", async () => {
    const previous = process.env.PRISM_TEST_BEDROCK_KEY;
    process.env.PRISM_TEST_BEDROCK_KEY = KEY;
    let url = "";
    const agent = await createAgent({
      model: { provider: "bedrock", model: oss.model },
      packages: [
        bedrock({
          apiKey: "env:PRISM_TEST_BEDROCK_KEY",
          endpoint: "mantle",
          mantlePathPrefix: "/openai/v1",
          fetch: (async (input: RequestInfo | URL) => {
            url = String(input);
            return chatStream();
          }) as typeof fetch,
        }),
      ],
    });
    try {
      const session = await agent.session();
      const result = await session.run("hi");
      assert.equal(result.status, "completed");
      assert.equal(url, "https://bedrock-mantle.us-east-1.api.aws/openai/v1/chat/completions");
    } finally {
      await agent.dispose();
      if (previous === undefined) delete process.env.PRISM_TEST_BEDROCK_KEY;
      else process.env.PRISM_TEST_BEDROCK_KEY = previous;
    }
  });

  it("bedrock_package_applies_configured_guardrail", async () => {
    const previous = process.env.PRISM_TEST_BEDROCK_KEY;
    process.env.PRISM_TEST_BEDROCK_KEY = KEY;
    let headers = new Headers();
    const agent = await createAgent({
      model: { provider: "bedrock", model: oss.model },
      packages: [
        bedrock({
          apiKey: "env:PRISM_TEST_BEDROCK_KEY",
          guardrail: { identifier: "configured-id", version: "DRAFT" },
          fetch: (async (_input: RequestInfo | URL, init: RequestInit) => {
            headers = new Headers(init.headers);
            return chatStream();
          }) as typeof fetch,
        }),
      ],
    });
    try {
      const session = await agent.session();
      const result = await session.run("hi", { providerOptions: { headers: { "X-Amzn-Bedrock-GuardrailIdentifier": "override" } } });
      assert.equal(result.status, "completed");
      assert.equal(headers.get("x-amzn-bedrock-guardrailidentifier"), "configured-id");
      assert.equal(headers.get("x-amzn-bedrock-guardrailversion"), "DRAFT");
    } finally {
      await agent.dispose();
      if (previous === undefined) delete process.env.PRISM_TEST_BEDROCK_KEY;
      else process.env.PRISM_TEST_BEDROCK_KEY = previous;
    }
  });

  it("bedrock_guardrail_with_mantle_fails_at_setup", async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        createAgent({
          model: { provider: "bedrock", model: oss.model },
          packages: [
            bedrock({
              apiKey: UNSET_REF,
              endpoint: "mantle",
              guardrail: { identifier: "configured-id", version: "1" },
              fetch: (async () => {
                calls += 1;
                return chatStream();
              }) as typeof fetch,
            }),
          ],
        }),
      (error: { code?: string; message?: string }) =>
        error.code === "setup_failed" && /`guardrail`/.test(error.message ?? "") && /`endpoint: "mantle"`/.test(error.message ?? ""),
    );
    assert.equal(calls, 0);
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
