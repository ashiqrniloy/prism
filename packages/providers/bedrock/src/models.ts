import type { JsonObject, ModelConfig } from "@arnilo/prism";

/** Region used when config names none. */
export const BEDROCK_DEFAULT_REGION = "us-east-1";

/**
 * Wire selector. `anthropic` → Anthropic Messages (`/anthropic/v1/messages`), `responses` → OpenAI Responses
 * (`/openai/v1/responses`), `openai` → OpenAI Chat Completions (`/openai/v1/chat/completions`).
 */
export type BedrockRoute = "openai" | "anthropic" | "responses";

// Commercial (`us-east-1`), GovCloud (`us-gov-west-1`), China (`cn-north-1`) and ISO-style ids; the value lands in a host name.
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;

/**
 * `bedrock-runtime` root for a Region: `amazonaws.com`, or `amazonaws.com.cn` for the China Regions (`cn-*`). Every wire hangs off it: `/anthropic/v1/messages`,
 * `/openai/v1/chat/completions`, `/openai/v1/responses`.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html
 */
export function bedrockRuntimeBaseUrl(region: string = BEDROCK_DEFAULT_REGION): string {
  if (!REGION.test(region)) throw new Error(`Invalid AWS Region for Bedrock: ${JSON.stringify(region)}`);
  return `https://bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
}

/**
 * Default wire for a model id or inference profile id (`global.`/`us.`/`eu.`… prefixes are ignored):
 * Claude takes the Messages API (Bedrock serves no Chat/Responses for it); the closed OpenAI GPT models take
 * Responses; everything else (gpt-oss, Kimi, DeepSeek, Qwen, MiniMax, Mistral…) takes Chat Completions, the
 * widest-supported OpenAI-compatible wire on `bedrock-runtime`. `compat.route` overrides it per model.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/models-endpoint-availability.html
 */
export function routeForBedrockModel(modelId: string): BedrockRoute {
  const id = modelId.toLowerCase();
  if (/(?:^|\.)anthropic\.claude/.test(id)) return "anthropic";
  if (/(?:^|\.)openai\.gpt-(?!oss)/.test(id)) return "responses";
  return "openai";
}

export interface BedrockModelConfig extends Omit<ModelConfig, "provider" | "compat"> {
  readonly provider?: "bedrock";
  readonly compat?: JsonObject & {
    /** Wire override; default from {@link routeForBedrockModel}. */
    readonly route?: BedrockRoute;
    readonly preserveThinking?: boolean;
    readonly thinking?: boolean | JsonObject;
    readonly reasoning_effort?: string;
  };
}

/** Fills route-appropriate defaults (Claude: Messages caching and effort family). */
export function defineBedrockModel(config: BedrockModelConfig): ModelConfig {
  const route = config.compat?.route ?? routeForBedrockModel(config.model);
  const claude = route === "anthropic";
  return {
    ...config,
    provider: "bedrock",
    capabilities: {
      input: ["text"],
      output: ["text"],
      tools: true,
      streaming: true,
      ...config.capabilities,
    },
    ...(claude ? { cache: config.cache ?? { kind: "cache_control", longRetention: true, maxBreakpoints: 4 } } : {}),
    compat: {
      // Claude takes a level as `output_config.effort`; the OpenAI-compatible wires as `reasoning_effort`/`reasoning.effort`.
      ...(claude ? { thinkingFamily: "reasoning_effort", preserveThinking: true } : { thinkingFamily: "openai_reasoning" }),
      ...config.compat,
    },
  };
}

const CLAUDE_EFFORT = ["low", "medium", "high", "xhigh", "max"];

/**
 * Offline catalog, read from the Bedrock model cards (2026-12). Claude and the closed GPT models have no
 * in-Region endpoint on `bedrock-runtime`, so they are listed by their global cross-Region inference profile;
 * use a geographic one (`us.`, `eu.`, …) for data residency. Prices vary by Region and are not listed.
 * Any other model or profile id works through `models` config or a `{provider: "bedrock", model}` ref.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html
 */
export const bedrockModels: readonly ModelConfig[] = [
  defineBedrockModel({
    model: "global.amazon.ergo-1.0",
    displayName: "Amazon Ergo 1.0",
    cache: { kind: "implicit" },
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    capabilities: { reasoning: true, structuredOutput: "json_schema" },
  }),
  defineBedrockModel({
    model: "global.anthropic.claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    capabilities: { input: ["text", "image"], reasoning: true, structuredOutput: "json_schema", thinkingLevels: CLAUDE_EFFORT },
  }),
  defineBedrockModel({
    model: "global.anthropic.claude-haiku-5-5",
    displayName: "Claude Haiku 5.5",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    capabilities: { input: ["text", "image"], reasoning: true, structuredOutput: "json_schema", thinkingLevels: CLAUDE_EFFORT },
  }),
  defineBedrockModel({
    model: "global.openai.gpt-6-luna",
    displayName: "GPT-6 Luna",
    limits: { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
    capabilities: {
      input: ["text", "image"],
      reasoning: true,
      structuredOutput: "json_schema",
      thinkingLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
  }),
  defineBedrockModel({
    model: "nvidia.nemotron-super-3-120b",
    displayName: "NVIDIA Nemotron 3 Super 120B",
    limits: { contextWindow: 256_000, maxOutputTokens: 32_000 },
    capabilities: { reasoning: true, structuredOutput: false, thinkingLevels: ["none", "low", "medium", "high"] },
  }),
  defineBedrockModel({
    model: "openai.gpt-oss-120b-1:0",
    displayName: "gpt-oss-120b",
    limits: { contextWindow: 128_000, maxOutputTokens: 16_000 },
    capabilities: { reasoning: true, structuredOutput: false, thinkingLevels: ["low", "medium", "high"] },
  }),
];
