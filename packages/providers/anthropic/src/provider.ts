import type { JsonObject, ProviderRequest } from "@arnilo/prism";
import {
  anthropicAdaptiveThinking,
  createRoutedProvider,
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
  if (request.model.compat?.adaptiveThinking !== false) return anthropicAdaptiveThinking(request);
  const thinking = resolveThinkingObject(request);
  if (thinking?.type === "enabled" && typeof thinking.budget_tokens !== "number") {
    return { ...thinking, budget_tokens: ANTHROPIC_DEFAULT_THINKING_BUDGET };
  }
  return thinking;
}

export const ANTHROPIC_MESSAGES_ROUTE: RoutedProviderRoute<"anthropic-messages"> = {
  format: "anthropic-messages",
  path: "/messages",
  auth: "x-api-key",
  codec: { thinking: anthropicThinking, structuredOutput: true },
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
