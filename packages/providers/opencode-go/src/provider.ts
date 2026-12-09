import type { ProviderRequest } from "@arnilo/prism";
import {
  createRoutedProvider,
  type ProviderTransportConfig,
  type RoutedProvider,
  type RoutedProviderRoute,
  type SecretSource,
  sanitizeCacheKey,
} from "@arnilo/prism/provider-kit";
import { OPENCODE_GO_DEFAULT_BASE_URL, type OpenCodeGoRoute, routeForOpenCodeGoModel } from "./models.js";

/** `x-opencode-session` accepted length cap (OpenCode server session id). */
export const OPENCODE_SESSION_ID_MAX_LENGTH = 128;

/**
 * Derives the `x-opencode-session` affinity header from the request's sanitized cacheKey or sessionId.
 */
export function opencodeSession(request: ProviderRequest): Record<string, string> {
  const session = sanitizeCacheKey(request.options?.cacheKey ?? request.options?.sessionId, OPENCODE_SESSION_ID_MAX_LENGTH);
  return session ? { "x-opencode-session": session } : {};
}

export const OPENCODE_GO_CHAT_ROUTE: RoutedProviderRoute<"openai-chat"> = {
  format: "openai-chat",
  path: "/chat/completions",
  auth: "bearer",
  affinity: opencodeSession,
  codec: {
    reasoningReplay: "reasoning_content",
    imageInput: "capability-gated",
  },
};

export const OPENCODE_GO_MESSAGES_ROUTE: RoutedProviderRoute<"anthropic-messages"> = {
  format: "anthropic-messages",
  path: "/messages",
  auth: "x-api-key+bearer",
  affinity: opencodeSession,
};

/** OpenAI Responses models on Go (`routeForOpenCodeGoModel` → `"responses"`); stateless, as OpenCode's own client sends. */
export const OPENCODE_GO_RESPONSES_ROUTE: RoutedProviderRoute<"openai-responses"> = {
  format: "openai-responses",
  path: "/responses",
  auth: "bearer",
  affinity: opencodeSession,
  codec: { store: false },
};

export interface OpenCodeGoProviderOptions {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); the host sets them. */
  readonly transport?: ProviderTransportConfig;
  readonly id?: string;
  /** Defaults to official `https://opencode.ai/zen/go/v1`. */
  readonly baseUrl?: string;
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
}

export function createOpenCodeGoProvider(options: OpenCodeGoProviderOptions = {}): RoutedProvider {
  return createRoutedProvider({
    ...(options.transport === undefined ? {} : { streamLimits: options.transport }),
    id: options.id ?? "opencode-go",
    baseUrl: options.baseUrl ?? OPENCODE_GO_DEFAULT_BASE_URL,
    apiKey: options.apiKey,
    fetch: options.fetch,
    require: { sessionId: true },
    routeFor: (r) => (r.model.compat?.route as OpenCodeGoRoute | undefined) ?? routeForOpenCodeGoModel(r.model.model),
    routes: {
      openai: OPENCODE_GO_CHAT_ROUTE,
      anthropic: OPENCODE_GO_MESSAGES_ROUTE,
      responses: OPENCODE_GO_RESPONSES_ROUTE,
    },
  });
}
