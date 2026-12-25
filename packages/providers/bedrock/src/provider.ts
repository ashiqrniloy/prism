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

/** Receives why an Ergo cache breakpoint was dropped; {@link createBedrockProvider} turns it into one `warn` note per reason. */
type ErgoDrop = (reason: string) => void;

const dropSilently: ErgoDrop = () => {};

/**
 * Ergo's explicit cache checkpoints on the runtime Chat and Responses wires. A breakpoint this route cannot honor
 * (another location, the long TTL, a tools breakpoint without enabled tools, a system breakpoint without a system
 * text block) is dropped and reported through `drop`; the request is still sent. With nothing left to mark, the body
 * is unchanged (Ergo's implicit cache).
 */
function ergoSystemCache(body: JsonObject, request: ProviderRequest, route: "chat" | "responses", drop: ErgoDrop): JsonObject {
  if (!/(?:^|\.)amazon\.ergo-1\.0$/i.test(request.model.model)) return body;
  const cache = request.options?.cache;
  if (cache?.mode === "off" || !cache?.breakpoints?.length) return body;
  const supported = cache.breakpoints.filter((point) => ["system_prompt", "tools"].includes(point.location) && point.ttl !== "long");
  if (supported.length < cache.breakpoints.length) {
    drop("Ergo supports only tools and system_prompt cache breakpoints with its default TTL on this route; other breakpoints are dropped");
  }
  let tools = supported.some((point) => point.location === "tools");
  let system = supported.some((point) => point.location === "system_prompt");
  if (tools && (!Array.isArray(body.tools) || !body.tools.length || body.tool_choice === "none")) {
    drop("Ergo tools cache breakpoint requires enabled tools; it is dropped");
    tools = false;
  }
  let messages = route === "chat" ? ((body.messages as JsonObject[]) ?? []) : [];
  const systemIndex = messages.map((message) => message.role).lastIndexOf("system");
  if (system) {
    const missing =
      route === "responses"
        ? typeof body.instructions !== "string" || !body.instructions
        : systemIndex < 0 || !systemTextTail(messages[systemIndex]!);
    if (missing) {
      drop("Ergo system cache breakpoint requires a system prompt ending in text; it is dropped");
      system = false;
    }
  }
  if (!tools && !system) return body;
  const marker = { mode: "explicit" };
  // shortcut: OpenAI-compatible tool objects lack a documented checkpoint; a whitespace system block marks the tool prefix until AWS provides one.
  const toolBoundary = {
    role: "system",
    content: [{ type: route === "chat" ? "text" : "input_text", text: " ", prompt_cache_breakpoint: marker }],
  };
  if (route === "responses") {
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
  if (system) {
    const content = systemTextTail(messages[systemIndex]!)!;
    const last = content.length - 1;
    content[last] = { ...content[last], prompt_cache_breakpoint: marker };
    messages = messages.map((item, i) => (i === systemIndex ? { ...item, content } : item));
  }
  return { ...body, messages: [...(tools ? [toolBoundary] : []), ...messages], prompt_cache_options: { mode: "explicit" } };
}

/** A copy of a system message's content blocks when the last one is text; `undefined` otherwise. */
function systemTextTail(message: JsonObject): JsonObject[] | undefined {
  const content =
    typeof message.content === "string" ? [{ type: "text", text: message.content }] : [...((message.content as JsonObject[]) ?? [])];
  return content.length > 0 && content[content.length - 1]?.type === "text" ? content : undefined;
}

/**
 * OpenAI Chat Completions on `bedrock-runtime`. The Bedrock API key goes as `Authorization: Bearer`. Used on its
 * own, an Ergo breakpoint it cannot honor is dropped without a note; {@link createBedrockProvider} adds the note.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 */
export const BEDROCK_CHAT_ROUTE: RoutedProviderRoute<"openai-chat"> = {
  format: "openai-chat",
  path: "/openai/v1/chat/completions",
  auth: "bearer",
  codec: { inlineReasoning: true, transformBody: (body, request) => ergoSystemCache(body, request, "chat", dropSilently) },
};

/**
 * OpenAI Responses on `bedrock-runtime`. `store: false` (codec default): Bedrock otherwise keeps every
 * request and response for 30 days, and this route never continues a stored response. Ergo breakpoints as
 * {@link BEDROCK_CHAT_ROUTE}.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html
 */
export const BEDROCK_RESPONSES_ROUTE: RoutedProviderRoute<"openai-responses"> = {
  format: "openai-responses",
  path: "/openai/v1/responses",
  auth: "bearer",
  codec: { store: false, transformBody: (body, request) => ergoSystemCache(body, request, "responses", dropSilently) },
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
  /**
   * Apply this guardrail to runtime Chat and Responses. With `endpoint: "mantle"` the factory throws; a Messages
   * (Claude) request fails closed.
   */
  readonly guardrail?: BedrockGuardrail;
  /** Receives one `warn` per reason when an Ergo cache breakpoint is dropped (the package passes `prism.status.note`). */
  readonly note?: (level: "warn", message: string) => void;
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
  const mantle = options.endpoint === "mantle";
  if (guardrail && mantle) {
    throw new Error('Bedrock `guardrail` requires `endpoint: "runtime"`: `endpoint: "mantle"` does not apply guardrails');
  }
  const runtimeBaseUrl = options.baseUrl ?? bedrockRuntimeBaseUrl(options.region);
  const noted = new Set<string>();
  const drop: ErgoDrop = (reason) => {
    if (noted.has(reason)) return;
    noted.add(reason);
    options.note?.("warn", `${options.id ?? "bedrock"}: ${reason}`);
  };
  const chat: RoutedProviderRoute<"openai-chat"> = {
    ...BEDROCK_CHAT_ROUTE,
    codec: { ...BEDROCK_CHAT_ROUTE.codec, transformBody: (body, request) => ergoSystemCache(body, request, "chat", drop) },
  };
  const responses: RoutedProviderRoute<"openai-responses"> = {
    ...BEDROCK_RESPONSES_ROUTE,
    codec: { ...BEDROCK_RESPONSES_ROUTE.codec, transformBody: (body, request) => ergoSystemCache(body, request, "responses", drop) },
  };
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
            if (route !== "openai" && route !== "responses") {
              throw new Error("Configured Bedrock guardrails require a runtime Chat or Responses route");
            }
            return { "x-amzn-bedrock-guardrailidentifier": guardrail.identifier, "x-amzn-bedrock-guardrailversion": guardrail.version };
          },
        }
      : {}),
    routeFor: (request) => (request.model.compat?.route as BedrockRoute | undefined) ?? routeForBedrockModel(request.model.model),
    routes: {
      openai: mantle ? { ...chat, path: `${prefix}/chat/completions`, codec: { ...chat.codec, allowFinalUsageWithoutDone: true } } : chat,
      anthropic: BEDROCK_MESSAGES_ROUTE,
      responses: mantle ? { ...responses, path: `${prefix}/responses` } : responses,
    },
  });
}
