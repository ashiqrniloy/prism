import type { JsonObject, ProviderRequest } from "@arnilo/prism";
import {
  anthropicAdaptiveThinking,
  createRoutedProvider,
  isRecord,
  type ProviderTransportConfig,
  type RoutedProvider,
  type RoutedProviderRoute,
  resolveThinkingObject,
  type SecretSource,
} from "@arnilo/prism/provider-kit";
import { ANTHROPIC_DEFAULT_BASE_URL, ANTHROPIC_DEFAULT_THINKING_BUDGET } from "./models.js";

/**
 * Messages `thinking` object. Adaptive models (4.6 and later) get `{type: "adaptive", display: "summarized"}`
 * by default and on a bare enable; models marked `compat.adaptiveThinking: false` (4.5 generation) only
 * take manual thinking, so a bare enable gets a `budget_tokens`.
 * @see https://platform.claude.com/docs/en/build-with-claude/thinking
 */
export function anthropicThinking(request: ProviderRequest): JsonObject | undefined {
  return bindThinking(baseThinking(request));
}

function baseThinking(request: ProviderRequest): JsonObject | undefined {
  if (request.model.compat?.adaptiveThinking !== false) return anthropicAdaptiveThinking(request);
  const thinking = resolveThinkingObject(request);
  if (thinking?.type === "enabled" && typeof thinking.budget_tokens !== "number") {
    return { ...thinking, budget_tokens: ANTHROPIC_DEFAULT_THINKING_BUDGET };
  }
  return thinking;
}

/** Beta that enables `thinking.block_binding`. */
export const ANTHROPIC_THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

const thinkingOn = (thinking: JsonObject | undefined): thinking is JsonObject => thinking !== undefined && thinking.type !== "disabled";

/**
 * The API binds a replayed thinking block's signature to the system prompt it was made under, and refuses the whole
 * request when the prompt has changed since ("The `system` prompt differs from the one this block was created with").
 * Prism changes the system prompt between turns (memory, context files, skills), so with thinking on the request asks
 * the API to drop such a block instead (`block_binding.prefix_mismatch_behavior: "drop_block"`).
 * @see https://platform.claude.com/docs/en/build-with-claude/extended-thinking
 */
function bindThinking(thinking: JsonObject | undefined): JsonObject | undefined {
  return thinkingOn(thinking) ? { ...thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } } : thinking;
}

/** The beta header `block_binding` needs, appended to any `anthropic-beta` the caller sent. */
export function anthropicBetaHeaders(request: ProviderRequest): Record<string, string> {
  if (!thinkingOn(baseThinking(request))) return {};
  const sent = Object.entries(request.options?.headers ?? {}).find(([key]) => key.toLowerCase() === "anthropic-beta")?.[1];
  const values = (typeof sent === "string" ? sent.split(",") : []).map((value) => value.trim()).filter(Boolean);
  if (!values.includes(ANTHROPIC_THINKING_BINDING_BETA)) values.push(ANTHROPIC_THINKING_BINDING_BETA);
  return { "anthropic-beta": values.join(",") };
}

/**
 * The body fields `POST /v1/messages/count_tokens` documents, the beta ones that change the count included. The
 * others (`stream`, `max_tokens`, sampling, `metadata`) do not change it. A field the endpoint refuses, such as
 * `mcp_servers`, stays in: leaving it out would give a count that is too low instead of no count.
 * @see https://platform.claude.com/docs/en/api/beta/messages/count_tokens
 */
const COUNTED_FIELDS = [
  "model",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "thinking",
  "output_config",
  "cache_control",
  "speed",
  "context_management",
  "compaction",
  "mcp_servers",
] as const;

function countedBody(body: JsonObject): JsonObject {
  return Object.fromEntries(COUNTED_FIELDS.flatMap((field) => (body[field] === undefined ? [] : [[field, body[field]]]))) as JsonObject;
}

export const ANTHROPIC_MESSAGES_ROUTE: RoutedProviderRoute<"anthropic-messages"> = {
  format: "anthropic-messages",
  path: "/messages",
  auth: "x-api-key",
  headers: anthropicBetaHeaders,
  codec: { thinking: anthropicThinking, structuredOutput: true },
  countTokens: {
    path: "/messages/count_tokens",
    body: countedBody,
    tokens: (response) => (isRecord(response) && typeof response.input_tokens === "number" ? response.input_tokens : undefined),
  },
};

export interface AnthropicProviderOptions {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); the host sets them. */
  readonly transport?: ProviderTransportConfig;
  readonly id?: string;
  /** Defaults to {@link ANTHROPIC_DEFAULT_BASE_URL}. */
  readonly baseUrl?: string;
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
}

export function createAnthropicProvider(options: AnthropicProviderOptions = {}): RoutedProvider {
  return createRoutedProvider({
    ...(options.transport === undefined ? {} : { streamLimits: options.transport }),
    id: options.id ?? "anthropic",
    baseUrl: options.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL,
    apiKey: options.apiKey,
    fetch: options.fetch,
    requestFailedPrefix: "Anthropic request failed",
    routeFor: () => "messages",
    routes: { messages: ANTHROPIC_MESSAGES_ROUTE },
  });
}
