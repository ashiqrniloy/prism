import { it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type ModelProvider, type ProviderRequest } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { LIVE_WEATHER_TOOL, executeProviderLiveScenarios, runProviderLiveScenarios } from "@arnilo/prism/testing";
import { bedrock, bedrockModels, createBedrockProvider } from "../index.js";

const region = process.env.PRISM_LIVE_BEDROCK_REGION ?? process.env.AWS_REGION;

runProviderLiveScenarios({
  // Ergo implicit caching is checked separately with identical prompts; changing the final message can miss.
  // Ergo's native JSON format cannot be combined with required tool_choice; prompted mode is tested below.
  scenarios: ["text", "tool-loop", "structured-output", "abort", "error"],
  provider: (opts) => bedrock({ apiKey: "env:BEDROCK_API_KEY", ...(region ? { region } : {}), fetch: opts?.fetch }),
  routes: {
    openai: {
      model: process.env.PRISM_LIVE_BEDROCK_CHAT_MODEL ?? "global.amazon.ergo-1.0",
      errorModel: "openai.prism-no-such-model-1:0",
    },
    responses: {
      model: process.env.PRISM_LIVE_BEDROCK_RESPONSES_MODEL ?? "global.amazon.ergo-1.0",
      errorModel: "global.openai.prism-no-such-model-1:0",
    },
  },
  secretEnv: ["BEDROCK_API_KEY"],
  title: "@arnilo/prism-ai/bedrock runtime live tests",
});

it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
  "Ergo Responses rejects required tool choice with native structured output",
  async () => {
    const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
    const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
    const events = [];
    for await (const event of provider.generate({
      model: { ...model, compat: { ...model.compat, route: "responses" }, parameters: { maxTokens: 1024 } },
      messages: [{ role: "user", content: [{ type: "text", text: "Call get_weather for Tokyo." }] }],
      tools: [LIVE_WEATHER_TOOL],
      options: {
        extra: { tool_choice: "required" },
        structuredOutput: {
          name: "weather",
          schema: { type: "object", properties: { location: { type: "string" } }, required: ["location"], additionalProperties: false },
        },
      },
    }))
      events.push(event);
    const error = events.find((event) => event.type === "error");
    assert.ok(error, "Expected AWS to reject required tool choice with a response format");
    assert.match(error.error.message, /validation_error|not valid/i);
    assert.ok(!JSON.stringify(events).includes(process.env.BEDROCK_API_KEY!), "Credential leaked in error events");
  },
  60_000,
);

// Force only the first turn; persistent `required` would force another tool call after every result.
function requireFirstTool(provider: ModelProvider): ModelProvider {
  return {
    id: provider.id,
    generate(request: ProviderRequest) {
      if (request.messages.some((message) => message.role === "tool")) return provider.generate(request);
      return provider.generate({
        ...request,
        options: { ...request.options, extra: { ...request.options?.extra, tool_choice: "required" } },
      });
    },
  };
}

for (const route of ["openai", "responses"] as const) {
  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} combines prompted structured output with a required first tool call`,
    async () => {
      const provider = requireFirstTool(createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY }));
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const result = await executeProviderLiveScenarios({
        provider,
        scenarios: ["structured-tool-loop"],
        secrets: [process.env.BEDROCK_API_KEY!],
        routes: {
          [route]: { model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 2048 } }, structuredOutput: "reject" },
        },
      });
      assert.equal(result.ok, true);
    },
    120_000,
  );
  it.skipIf(
    process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" ||
      !process.env.BEDROCK_API_KEY ||
      !process.env.PRISM_LIVE_BEDROCK_GUARDRAIL_ID ||
      !process.env.PRISM_LIVE_BEDROCK_GUARDRAIL_VERSION,
  )(
    `Ergo ${route} accepts a configured guardrail`,
    async () => {
      const provider = createBedrockProvider({
        region,
        apiKey: async () => process.env.BEDROCK_API_KEY,
        guardrail: { identifier: process.env.PRISM_LIVE_BEDROCK_GUARDRAIL_ID!, version: process.env.PRISM_LIVE_BEDROCK_GUARDRAIL_VERSION! },
      });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      let done = false;
      for await (const event of provider.generate({
        model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
        messages: [{ role: "user", content: [{ type: "text", text: "Reply OK." }] }],
      })) {
        if (event.type === "error") throw new Error("Configured guardrail request failed");
        if (event.type === "done") done = true;
      }
      assert.ok(done, "Guardrail request did not complete");
    },
    60_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} rejects a nonexistent configured guardrail`,
    async () => {
      const provider = createBedrockProvider({
        region,
        apiKey: async () => process.env.BEDROCK_API_KEY,
        guardrail: { identifier: "000000000000", version: "1" },
      });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const events = [];
      for await (const event of provider.generate({
        model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
        messages: [{ role: "user", content: [{ type: "text", text: "Reply OK." }] }],
      }))
        events.push(event);
      const error = events.find((event) => event.type === "error");
      assert.ok(error, "A nonexistent guardrail must not produce an unguarded response");
      assert.match(error.error.message, /guardrail|access.?denied/i);
      assert.ok(!JSON.stringify(events).includes(process.env.BEDROCK_API_KEY!), "Credential leaked");
    },
    60_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} reads an explicit tools cache with changing system and user messages`,
    async () => {
      const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const description =
        `Tools cache probe ${crypto.randomUUID()}. ` +
        Array.from({ length: 200 }, (_, i) => `Entry ${i}: stable alpha bravo charlie delta echo foxtrot golf hotel india.`).join("\n");
      const tool = { ...LIVE_WEATHER_TOOL, description };
      let wrote = false;
      let hit = false;
      for (let attempt = 0; attempt < 5 && !hit; attempt++) {
        let done = false;
        for await (const event of provider.generate({
          model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
          messages: [
            { role: "system", content: [{ type: "text", text: `Instruction version ${attempt}: respond politely.` }] },
            { role: "user", content: [{ type: "text", text: `Reply OK ${attempt}.` }] },
          ],
          tools: [tool],
          options: { cache: { breakpoints: [{ location: "tools" }] } },
        })) {
          if (event.type === "error") throw new Error(`Ergo tools cache probe failed: ${event.error.message}`);
          if (event.type === "usage") {
            wrote ||= (event.usage.cacheWriteTokens ?? 0) >= 1024;
            hit ||= (event.usage.cacheReadTokens ?? 0) >= 1024;
          }
          if (event.type === "done") done = true;
        }
        assert.ok(done, "Ergo tools cache probe did not complete");
      }
      assert.ok(wrote, "No tools cache write reported");
      assert.ok(hit, "No tools cache hit reported after five attempts; AWS caching is best effort");
    },
    120_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} does not reuse a cache entry after tools change`,
    async () => {
      const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const prefix =
        `Tools change probe ${crypto.randomUUID()}. ` +
        Array.from({ length: 200 }, (_, i) => `Entry ${i}: stable alpha bravo charlie delta echo foxtrot golf hotel india.`).join("\n");
      for (let attempt = 0; attempt < 2; attempt++) {
        let done = false;
        let read: number | undefined;
        for await (const event of provider.generate({
          model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
          messages: [{ role: "user", content: [{ type: "text", text: "Reply OK." }] }],
          tools: [{ ...LIVE_WEATHER_TOOL, description: `${prefix} Version ${attempt}` }],
          options: { cache: { breakpoints: [{ location: "tools" }] } },
        })) {
          if (event.type === "error") throw new Error(`Ergo tools cache invalidation probe failed: ${event.error.message}`);
          if (event.type === "usage") read = event.usage.cacheReadTokens ?? 0;
          if (event.type === "done") done = true;
        }
        assert.ok(done, "Ergo tools cache invalidation probe did not complete");
        assert.equal(read, 0, "Changed tool definition reused a prior tools checkpoint");
      }
    },
    120_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} executes a tool with the tools cache checkpoint`,
    async () => {
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      let calls = 0;
      const tool = {
        ...LIVE_WEATHER_TOOL,
        execute: (...args: Parameters<typeof LIVE_WEATHER_TOOL.execute>) => {
          calls++;
          return LIVE_WEATHER_TOOL.execute(...args);
        },
      };
      const agent = await createAgent({
        model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 2048 } },
        packages: [
          providerPackage("bedrock-live-cache", [
            requireFirstTool(createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY })),
          ]),
        ],
        tools: { add: [tool] },
        slots: { store: createMemorySessionStore() },
      });
      try {
        const session = await agent.session({ id: `ergo-tools-${crypto.randomUUID()}`, create: true });
        const result = await session.run("Call get_weather for Tokyo and report the result.", {
          providerOptions: { cache: { breakpoints: [{ location: "tools" }] } },
        });
        assert.equal(result.status, "completed", "Tool loop failed");
        assert.ok(calls > 0, "Tool was not executed");
        assert.match(result.text, /Tokyo/i);
        assert.ok(!JSON.stringify(result).includes(process.env.BEDROCK_API_KEY!), "Credential leaked");
        await session.close();
      } finally {
        await agent.dispose();
      }
    },
    120_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} accepts combined tools and system cache checkpoints`,
    async () => {
      const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const prefix =
        `Combined cache probe ${crypto.randomUUID()}. ` +
        Array.from({ length: 120 }, (_, i) => `Entry ${i}: stable alpha bravo charlie delta echo foxtrot golf hotel india.`).join("\n");
      const tool = { ...LIVE_WEATHER_TOOL, description: prefix };
      let hit = false;
      let wrote = false;
      for (let attempt = 0; attempt < 5 && !hit; attempt++) {
        let done = false;
        for await (const event of provider.generate({
          model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
          messages: [
            { role: "system", content: [{ type: "text", text: prefix }] },
            { role: "user", content: [{ type: "text", text: `Reply OK ${attempt}.` }] },
          ],
          tools: [tool],
          options: { cache: { breakpoints: [{ location: "tools" }, { location: "system_prompt" }] } },
        })) {
          if (event.type === "error") throw new Error(`Ergo combined cache probe failed: ${event.error.message}`);
          if (event.type === "usage") {
            wrote ||= (event.usage.cacheWriteTokens ?? 0) >= 1024;
            hit ||= (event.usage.cacheReadTokens ?? 0) >= 1024;
          }
          if (event.type === "done") done = true;
        }
        assert.ok(done, "Ergo combined cache probe did not complete");
      }
      assert.ok(wrote, "No combined cache write reported");
      assert.ok(hit, "No combined cache hit reported after five attempts; AWS caching is best effort");
    },
    120_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} reads an explicit system cache with changing user messages`,
    async () => {
      const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const prefix =
        `Explicit cache probe ${crypto.randomUUID()}. ` +
        Array.from(
          { length: 200 },
          (_, i) => `Entry ${i}: The stable facts are alpha bravo charlie delta echo foxtrot golf hotel india.`,
        ).join("\n");
      let hit = false;
      let wrote = false;
      for (let attempt = 0; attempt < 5 && !hit; attempt++) {
        let done = false;
        for await (const event of provider.generate({
          model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
          messages: [
            { role: "system", content: [{ type: "text", text: prefix }] },
            { role: "user", content: [{ type: "text", text: `Reply OK ${attempt}.` }] },
          ],
          options: { cache: { breakpoints: [{ location: "system_prompt" }] } },
        })) {
          if (event.type === "error") throw new Error(`Ergo cache probe failed: ${event.error.message}`);
          if (event.type === "usage") {
            wrote ||= (event.usage.cacheWriteTokens ?? 0) > 0;
            hit ||= (event.usage.cacheReadTokens ?? 0) > 0;
          }
          if (event.type === "done") done = true;
        }
        assert.ok(done, "Ergo cache probe did not complete");
      }
      assert.ok(wrote, "No cache write reported");
      assert.ok(hit, "No cache hit reported after five attempts; AWS caching is best effort");
    },
    120_000,
  );

  it.skipIf(process.env.PRISM_LIVE_PROVIDER_TESTS !== "1" || !process.env.BEDROCK_API_KEY)(
    `Ergo ${route} reports an implicit cache hit on an identical prompt`,
    async () => {
      const provider = createBedrockProvider({ region, apiKey: async () => process.env.BEDROCK_API_KEY });
      const model = bedrockModels.find((item) => item.model === "global.amazon.ergo-1.0")!;
      const prefix =
        `Cache probe ${crypto.randomUUID()}. ` +
        Array.from(
          { length: 260 },
          (_, i) => `Entry ${i}: A reliable system preserves stable context. Alpha bravo charlie delta echo.`,
        ).join("\n");
      const request = {
        model: { ...model, compat: { ...model.compat, route }, parameters: { maxTokens: 256 } },
        messages: [
          { role: "system" as const, content: [{ type: "text" as const, text: prefix }] },
          { role: "user" as const, content: [{ type: "text" as const, text: "Reply OK." }] },
        ],
      };
      let hit = false;
      let wrote = false;
      for (let attempt = 0; attempt < 5 && !hit; attempt++) {
        let done = false;
        for await (const event of provider.generate(request)) {
          if (event.type === "error") throw new Error(`Ergo cache probe failed: ${event.error.message}`);
          if (event.type === "usage") {
            wrote ||= (event.usage.cacheWriteTokens ?? 0) > 0;
            hit ||= (event.usage.cacheReadTokens ?? 0) > 0;
          }
          if (event.type === "done") done = true;
        }
        assert.ok(done, "Ergo cache probe did not complete");
      }
      assert.ok(wrote, "No cache write reported");
      assert.ok(hit, "No cache hit reported after five attempts; AWS caching is best effort");
    },
    120_000,
  );
}

runProviderLiveScenarios({
  provider: (opts) => bedrock({ endpoint: "mantle", apiKey: "env:BEDROCK_API_KEY", ...(region ? { region } : {}), fetch: opts?.fetch }),
  routes: {
    openai: {
      model: process.env.PRISM_LIVE_BEDROCK_MANTLE_MODEL ?? "zai.glm-5",
      errorModel: "prism-no-such-model",
    },
    responses: {
      model: process.env.PRISM_LIVE_BEDROCK_MANTLE_RESPONSES_MODEL ?? "openai.gpt-oss-120b",
      errorModel: "prism-no-such-model",
    },
  },
  secretEnv: ["BEDROCK_API_KEY"],
  title: "@arnilo/prism-ai/bedrock mantle live tests",
});
