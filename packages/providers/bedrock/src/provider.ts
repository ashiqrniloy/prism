import type { JsonObject, ProviderRequest } from "@arnilo/prism";
import {
  anthropicAdaptiveThinking,
  createRoutedProvider,
  type ProviderTransportConfig,
  type RoutedProvider,
  type RoutedProviderRoute,
  type SecretSource,
} from "@arnilo/prism/provider-kit";
import { type BedrockRoute, bedrockRuntimeBaseUrl, routeForBedrockModel } from "./models.js";

function ergoSystemCache(body: JsonObject, request: ProviderRequest, route: "chat" | "responses"): JsonObject {
  if (!/(?:^|\.)amazon\.ergo-1\.0$/i.test(request.model.model)) return body;
  const cache = request.options?.cache;
  if (cache?.mode === "off" || !cache?.breakpoints?.length) return body;
  if (cache.breakpoints.some((point) => !["system_prompt", "tools"].includes(point.location) || point.ttl === "long")) {
    throw new Error("Ergo supports only tools and system_prompt cache breakpoints with its default TTL on this route");
  }
  const tools = cache.breakpoints.some((point) => point.location === "tools");
  const system = cache.breakpoints.some((point) => point.location === "system_prompt");
  if (tools && (!Array.isArray(body.tools) || !body.tools.length || body.tool_choice === "none")) {
    throw new Error("Ergo tools cache breakpoint requires enabled tools");
  }
  const marker = { mode: "explicit" };
  // shortcut: OpenAI-compatible tool objects lack a documented checkpoint; a whitespace system block marks the tool prefix until AWS provides one.
  const toolBoundary = {
    role: "system",
    content: [{ type: route === "chat" ? "text" : "input_text", text: " ", prompt_cache_breakpoint: marker }],
  };
  if (route === "responses") {
    if (system && (typeof body.instructions !== "string" || !body.instructions))
      throw new Error("Ergo system cache breakpoint requires a system prompt");
    const { instructions, ...rest } = body;
    const systemItem =
      typeof instructions === "string" && instructions
        ? [
            {
              role: "system",
              content: [{ type: "input_text", text: instructions, ...(system ? { prompt_cache_breakpoint: marker } : {}) }],
            },
          ]
        : [];
    return {
      ...rest,
      prompt_cache_options: { mode: "explicit" },
      input: [...(tools ? [toolBoundary] : []), ...systemItem, ...((body.input as JsonObject[]) ?? [])],
    };
  }
  let messages = (body.messages as JsonObject[]) ?? [];
  if (system) {
    const index = messages.map((message) => message.role).lastIndexOf("system");
    if (index < 0) throw new Error("Ergo system cache breakpoint requires a system prompt");
    const message = messages[index]!;
    const content =
      typeof message.content === "string" ? [{ type: "text", text: message.content }] : [...((message.content as JsonObject[]) ?? [])];
    const last = content.length - 1;
    if (last < 0 || content[last]?.type !== "text") throw new Error("Ergo system cache breakpoint requires text content");
    content[last] = { ...content[last], prompt_cache_breakpoint: marker };
    messages = messages.map((item, i) => (i === index ? { ...item, content } : item));
  }
  return { ...body, messages: [...(tools ? [toolBoundary] : []), ...messages], prompt_cache_options: { mode: "explicit" } };
}

/**
 * OpenAI Chat Completions on `bedrock-runtime`. The Bedrock API key goes as `Authorization: Bearer`.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 */
export const BEDROCK_CHAT_ROUTE: RoutedProviderRoute<"openai-chat"> = {
  format: "openai-chat",
  path: "/openai/v1/chat/completions",
  auth: "bearer",
  codec: { transformBody: (body, request) => ergoSystemCache(body, request, "chat") },
};

/**
 * OpenAI Responses on `bedrock-runtime`. `store: false` (codec default): Bedrock otherwise keeps every
 * request and response for 30 days, and this route never continues a stored response.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html
 */
export const BEDROCK_RESPONSES_ROUTE: RoutedProviderRoute<"openai-responses"> = {
  format: "openai-responses",
  path: "/openai/v1/responses",
  auth: "bearer",
  codec: { store: false, transformBody: (body, request) => ergoSystemCache(body, request, "responses") },
};

/**
 * Anthropic Messages on `bedrock-runtime`: the documented API-key form is `x-api-key` plus
 * `anthropic-version: 2023-06-01` as a header (no `anthropic_version` body field on this path).
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html
 */
export const BEDROCK_MESSAGES_ROUTE: RoutedProviderRoute<"anthropic-messages"> = {
  format: "anthropic-messages",
  path: "/anthropic/v1/messages",
  auth: "x-api-key",
  codec: { thinking: anthropicAdaptiveThinking, structuredOutput: true },
};

/** Guardrail applied to every supported request; AWS requires both values. */
export interface BedrockGuardrail {
  readonly identifier: string;
  readonly version: string;
}

export interface BedrockProviderOptions {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); the host sets them. */
  readonly transport?: ProviderTransportConfig;
  readonly id?: string;
  /** AWS Region of the `bedrock-runtime` endpoint; ignored when `baseUrl` is set. Defaults to `us-east-1`. */
  readonly region?: string;
  /** Endpoint family; defaults to runtime. */
  readonly endpoint?: "runtime" | "mantle";
  /** Mantle OpenAI API prefix. */
  readonly mantlePathPrefix?: "/v1" | "/openai/v1";
  /** Endpoint root (e.g. a VPC endpoint); defaults to `https://bedrock-runtime.{region}.amazonaws.com`. */
  readonly baseUrl?: string;
  /** Apply this guardrail to runtime Chat and Responses; unsupported routes fail closed. */
  readonly guardrail?: BedrockGuardrail;
  /** Bedrock API key (short- or long-term bearer token). */
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
}

export function createBedrockProvider(options: BedrockProviderOptions = {}): RoutedProvider {
  const configuredGuardrail = options.guardrail;
  if (
    configuredGuardrail !== undefined &&
    (!configuredGuardrail ||
      typeof configuredGuardrail.identifier !== "string" ||
      !/^[!-~]+$/.test(configuredGuardrail.identifier) ||
      typeof configuredGuardrail.version !== "string" ||
      !/^(?:DRAFT|[1-9][0-9]{0,7})$/.test(configuredGuardrail.version))
  ) {
    throw new Error("Invalid Bedrock guardrail identifier or version");
  }
  const guardrail = configuredGuardrail && { identifier: configuredGuardrail.identifier, version: configuredGuardrail.version };
  const runtimeBaseUrl = options.baseUrl ?? bedrockRuntimeBaseUrl(options.region);
  const mantle = options.endpoint === "mantle";
  const prefix = options.mantlePathPrefix ?? "/v1";
  const baseUrl =
    options.baseUrl ??
    (mantle ? runtimeBaseUrl.replace("bedrock-runtime.", "bedrock-mantle.").replace(".amazonaws.com", ".api.aws") : runtimeBaseUrl);
  return createRoutedProvider({
    ...(options.transport === undefined ? {} : { streamLimits: options.transport }),
    id: options.id ?? "bedrock",
    baseUrl,
    apiKey: options.apiKey,
    fetch: options.fetch,
    requestFailedPrefix: "Amazon Bedrock request failed",
    ...(guardrail
      ? {
          extraHeaders: (request: ProviderRequest) => {
            const route = (request.model.compat?.route as BedrockRoute | undefined) ?? routeForBedrockModel(request.model.model);
            if (mantle || (route !== "openai" && route !== "responses")) {
              throw new Error("Configured Bedrock guardrails require a runtime Chat or Responses route");
            }
            return { "x-amzn-bedrock-guardrailidentifier": guardrail.identifier, "x-amzn-bedrock-guardrailversion": guardrail.version };
          },
        }
      : {}),
    routeFor: (request) => (request.model.compat?.route as BedrockRoute | undefined) ?? routeForBedrockModel(request.model.model),
    routes: {
      openai: mantle
        ? {
            ...BEDROCK_CHAT_ROUTE,
            path: `${prefix}/chat/completions`,
            codec: { ...BEDROCK_CHAT_ROUTE.codec, allowFinalUsageWithoutDone: true },
          }
        : BEDROCK_CHAT_ROUTE,
      anthropic: BEDROCK_MESSAGES_ROUTE,
      responses: mantle ? { ...BEDROCK_RESPONSES_ROUTE, path: `${prefix}/responses` } : BEDROCK_RESPONSES_ROUTE,
    },
  });
}
