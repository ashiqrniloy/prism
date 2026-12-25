import type { JsonObject, ModelProvider, ProviderEvent, ProviderRequest, Usage } from "@arnilo/prism";
import {
  createRoutedProvider,
  mapOpenAIChatUsage,
  type ProviderTransportConfig,
  providerHttpErrorMapper,
  type RoutedProviderRoute,
  type SecretSource,
  standardResponseMetadata,
} from "@arnilo/prism/provider-kit";
import { LITELLM_CALL_ID_HEADER, liteLLMUsageMetadata, readLiteLLMHeaders } from "./headers.js";
import { LITELLM_DEFAULT_BASE_URL } from "./models.js";

/** `request.metadata` key carrying the minted call id from the `generate` wrapper to the route header. */
export const LITELLM_CALL_ID_METADATA = "litellmCallId";

export interface LiteLLMProviderOptions {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); the host sets them. */
  readonly transport?: ProviderTransportConfig;
  readonly id?: string;
  readonly baseUrl?: string;
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
}

/**
 * Chat usage is the OpenAI shape. LiteLLM passes through the backend's own fields, so a
 * Messages-family backend reports the Anthropic cache fields at the top level of `usage`.
 */
export function mapLiteLLMUsage(raw: unknown, chunk?: JsonObject): Usage | undefined {
  const base = mapOpenAIChatUsage(raw);
  if (!base) return undefined;
  const wire = (raw ?? {}) as JsonObject;
  const details = (chunk ?? {}) as JsonObject;
  const cacheRead = typeof wire.cache_read_input_tokens === "number" ? wire.cache_read_input_tokens : undefined;
  const cacheWrite = typeof wire.cache_creation_input_tokens === "number" ? wire.cache_creation_input_tokens : undefined;
  // A backend that reports only the Anthropic top-level fields still counts them as cache, not fresh
  // input; the guard keeps the shared invariant cacheRead + cacheWrite <= input.
  const budget = (base.inputTokens ?? 0) - (base.cacheReadTokens ?? 0) - (base.cacheWriteTokens ?? 0);
  const read = base.cacheReadTokens ?? (cacheRead !== undefined && cacheRead <= budget ? cacheRead : undefined);
  const write = base.cacheWriteTokens ?? (cacheWrite !== undefined && cacheWrite <= budget - (read ?? 0) ? cacheWrite : undefined);
  const usage: Usage = {
    ...base,
    ...(read !== undefined ? { cacheReadTokens: read } : {}),
    ...(write !== undefined ? { cacheWriteTokens: write } : {}),
  };
  const reasoning = (details.completion_tokens_details as JsonObject | undefined)?.reasoning_tokens;
  return typeof reasoning === "number" && reasoning > 0
    ? { ...usage, metadata: { ...(usage.metadata ?? {}), litellm: { reasoningTokens: reasoning } } }
    : usage;
}

/** Body fields Prism never forwards: LiteLLM accepts them, the backends behind it mostly do not. */
function stripCacheParams(body: JsonObject): JsonObject {
  const { prompt_cache_key: _key, prompt_cache_retention: _retention, ...rest } = body;
  return rest;
}

/**
 * LiteLLM's error surface, mapped to the classes the kernel already understands (plan 214 Task 1b
 * recorded every status and body). Always through `providerHttpError` so the class comes from
 * `classifyProviderFailure`.
 */
const LITELLM_HTTP_ERROR = providerHttpErrorMapper({
  name: "LiteLLM",
  hints: {
    401: "Check the LITELLM_API_KEY ref; the proxy rejected the key or has no master key. ",
    400: (body) =>
      /invalid model name/i.test(body) ? "The model group is not configured in the proxy; see /model/info for the groups it serves. " : "",
    422: (body) => (/budget/i.test(body) ? "The LiteLLM key's budget is spent. " : ""),
    403: "The proxy key may not use this model group, or the backend plan does not include it. ",
    429: "The proxy is out of deployments or the key hit its rate limit. ",
  },
  // The proxy relays the backend's phrase verbatim. `context window limit` is the Workers AI wording
  // (Task 1b measured it on a 413); normalizing it here lets the shared classifier see an overflow
  // without a provider-kit change.
  // The proxy prints key fingerprints (`sk-...c0de`), including on a 429; they never reach a caller.
  body: (bodyText) => {
    const redacted = bodyText
      .replace(/\b(sk|pk|ak)-[A-Za-z0-9._*-]{3,}/g, "$1-[redacted]")
      .replace(/(Key Hash \(Token\)\s*=)\s*[A-Za-z0-9]+/gi, "$1[redacted]");
    return /context window limit/i.test(redacted) ? redacted.replace(/context window limit/gi, "maximum context length") : redacted;
  },
});

export function litellmHttpError(response: Response, bodyText: string, secrets: readonly (string | undefined)[]): Error {
  return LITELLM_HTTP_ERROR(response, bodyText, secrets);
}

function callIdOf(request: ProviderRequest): string | undefined {
  const value = request.metadata?.[LITELLM_CALL_ID_METADATA];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * One Chat route, plus the opt-in Anthropic-marker route. No body carries `cache_control` unless the
 * model says `compat.cacheControl: "anthropic-blocks"`; cache parity per backend is post-0.13.0.
 */
function chatRoute(cacheBlocks: boolean): RoutedProviderRoute<"openai-chat"> {
  return {
    format: "openai-chat",
    path: "/chat/completions",
    auth: "bearer",
    // Provider-owned: a caller cannot supply or override this header.
    headers: (request): Record<string, string> => {
      const callId = callIdOf(request);
      return callId ? { [LITELLM_CALL_ID_HEADER]: callId } : {};
    },
    mapUsage: (raw, chunk, response) => withTelemetry(mapLiteLLMUsage(raw, chunk), response),
    mapHttpError: litellmHttpError,
    codec: {
      reasoningReplay: "reasoning_content",
      imageInput: "capability-gated",
      ...(cacheBlocks ? ({ cacheControl: "anthropic-blocks", cacheControlOnTools: true } as const) : {}),
      transformBody: stripCacheParams,
    },
  };
}

/** `response` is what `onResponse` read from the same response; its `litellm` record goes on the usage. */
function withTelemetry(usage: Usage | undefined, response: JsonObject | undefined): Usage | undefined {
  const found = response?.litellm as JsonObject | undefined;
  if (!usage || !found) return usage;
  const cost = found.responseCost;
  return {
    ...usage,
    // The header is the proxy's own accounting. `0` is a real cost and is kept; absent means the
    // kernel prices from the catalog (streams carry no total cost header).
    ...(usage.cost === undefined && typeof cost === "number" ? { cost, currency: "USD" } : {}),
    metadata: {
      ...(usage.metadata ?? {}),
      litellm: { ...((usage.metadata?.litellm as JsonObject | undefined) ?? {}), ...found },
    },
  };
}

/** One Chat provider. The `generate` wrapper mints the call id, which the route sends and an error message names. */
export function createLiteLLMProvider(options: LiteLLMProviderOptions = {}): ModelProvider {
  const provider = createRoutedProvider({
    ...(options.transport === undefined ? {} : { streamLimits: options.transport }),
    id: options.id ?? "litellm",
    baseUrl: options.baseUrl ?? LITELLM_DEFAULT_BASE_URL,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    fetch: options.fetch,
    onResponse: ({ headers }, request) => {
      const callId = callIdOf(request);
      return {
        ...standardResponseMetadata(headers),
        ...(callId ? { litellm: liteLLMUsageMetadata(readLiteLLMHeaders(headers, callId)) } : {}),
      };
    },
    routeFor: (request) => (request.model.compat?.cacheControl === "anthropic-blocks" ? "blocks" : "chat"),
    routes: { chat: chatRoute(false), blocks: chatRoute(true) },
  });

  return {
    ...provider,
    async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      const callId = crypto.randomUUID();
      const tagged: ProviderRequest = {
        ...request,
        metadata: { ...(request.metadata ?? {}), [LITELLM_CALL_ID_METADATA]: callId },
      };
      for await (const event of provider.generate(tagged)) {
        // The id is the only handle a failed call leaves: the proxy writes its spend row under it.
        yield event.type === "error"
          ? { type: "error", error: { ...event.error, message: `${event.error.message} (litellm call id ${callId})` } }
          : event;
      }
    },
  };
}
