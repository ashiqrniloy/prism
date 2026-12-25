import type { JsonObject, ModelProvider, ProviderEvent, ProviderRequest, Usage } from "../contracts.js";
import { providerError } from "../models/events.js";
import { trimTrailingSlashes } from "../trim-trailing-slashes.js";
import { raceAbort } from "./abort-race.js";
import { type AnthropicMessagesRouteHooks, anthropicMessagesBody, anthropicMessagesEvents } from "./codecs/anthropic-messages.js";
import { type OpenAIChatCodecOptions, openAIChatBody, openAIChatEvents } from "./codecs/openai-chat.js";
import { type OpenAIResponsesCodecOptions, openAIResponsesBody, openAIResponsesEvents } from "./codecs/openai-responses.js";
import { createProviderMediaCache } from "./media.js";
import { assembleProviderHeaders } from "./provider-headers.js";
import type { SecretSource } from "./provider-package.js";
import { ProviderRequirementError } from "./provider-request-policy.js";
import { readResponseMetadata, withResponseMetadata } from "./response-metadata.js";
import { SECRET_SOURCE_FOR_REQUEST } from "./secret-source.js";
import { createToolNameMap } from "./tool-names.js";
import {
  type BoundedStreamLimits,
  fetchWithStreamTimeouts,
  httpStatusError,
  readBoundedResponseJson,
  readBoundedResponseText,
} from "./transport.js";

/** Route definition for a multi-route or single-route provider. */
export type RoutedProviderFormat = "openai-chat" | "anthropic-messages" | "openai-responses";

export interface RoutedProviderRoute<TFormat extends RoutedProviderFormat = RoutedProviderFormat> {
  readonly format: TFormat;
  readonly path: string;
  /** `x-api-key` sends `x-api-key` + `anthropic-version` only (first-party Claude API); `x-api-key+bearer` adds `Authorization` for gateways. */
  readonly auth?: "bearer" | "x-api-key" | "x-api-key+bearer" | "api-key" | "none";
  readonly headers?: (request: ProviderRequest) => Record<string, string>;
  readonly affinity?: (request: ProviderRequest) => Record<string, string>;
  readonly codec?: TFormat extends "openai-chat"
    ? OpenAIChatCodecOptions
    : TFormat extends "openai-responses"
      ? OpenAIResponsesCodecOptions
      : AnthropicMessagesRouteHooks;
  readonly mapHttpError?: (response: Response, bodyText: string, secrets: readonly (string | undefined)[]) => Error;
  /** `response` is the bounded, redacted `onResponse` result of the same HTTP response. */
  readonly mapUsage?: (usage: unknown, chunk?: JsonObject, response?: JsonObject) => Usage | undefined;
  /** Custom URL builder overriding `${baseUrl}${path}`. */
  readonly url?: (request: ProviderRequest, baseUrl: string) => string;
  /** The vendor's token-counting endpoint for this route; it gives the provider a `countTokens`. */
  readonly countTokens?: RoutedProviderTokenCount;
}

/** How a route counts a request's input tokens: one POST with the key and headers of a turn. */
export interface RoutedProviderTokenCount {
  /** Path under the provider's `baseUrl`. */
  readonly path: string;
  /** Turns the body `generate` would send into the count request's body. */
  readonly body: (body: JsonObject) => JsonObject;
  /** Reads the total from the parsed response; `undefined` fails the count. */
  readonly tokens: (response: unknown) => number | undefined;
}

/** Options for configuring a routed provider. */
export interface RoutedProviderOptions {
  readonly id?: string;
  readonly baseUrl: string;
  readonly apiKey?: SecretSource;
  /** Resolves the credential per request. Takes precedence over `apiKey`. */
  readonly resolveApiKey?: (request: ProviderRequest) => string | undefined | Promise<string | undefined>;
  readonly fetch?: typeof fetch;
  readonly routes: Record<string, RoutedProviderRoute>;
  /** Selects route key for request. Defaults to `request.model.compat.route` falling back to first route. */
  readonly routeFor?: (request: ProviderRequest) => string;
  readonly require?: {
    /** Fail closed before any fetch if `request.options?.sessionId` is missing or empty. */
    readonly sessionId?: boolean;
  };
  readonly extraHeaders?: (request: ProviderRequest) => Record<string, string>;
  /** Resolves provider-owned headers after the API key and before route headers. */
  readonly resolveExtraHeaders?: (request: ProviderRequest) => Promise<Record<string, string>>;
  readonly requestFailedPrefix?: string;
  readonly mapHttpError?: (response: Response, bodyText: string, secrets: readonly (string | undefined)[]) => Error;
  readonly mapUsage?: (usage: unknown, chunk?: JsonObject, response?: JsonObject) => Usage | undefined;
  /**
   * Reads metadata from the response headers, once per HTTP response (error responses too) and before the body is read.
   * `headers` is a copy without credential and cookie headers. The result is redacted and must be a JSON object of at
   * most 4 KiB and 64 keys, else it is dropped whole; a throw is ignored. It reaches `turn.completed` as
   * `metadata.response`, and also `error.details.response` when the call failed.
   */
  readonly onResponse?: (
    response: { readonly status: number; readonly headers: Headers },
    request: ProviderRequest,
  ) => JsonObject | undefined;
  readonly secrets?: (request: ProviderRequest) => readonly (string | undefined)[];
  /**
   * SSE event, SSE buffer and response-body ceilings for this provider; each defaults to the transport's. The host
   * sets them (a provider package's `transport` config); a provider response never raises them.
   */
  readonly streamLimits?: BoundedStreamLimits;
}

/** A routed provider that can also show the request body it would send, without a key or a network call. */
export interface RoutedProvider extends ModelProvider {
  /**
   * Serialize `request` with the same route selection and codec `generate` uses, and return the JSON
   * body. No key is resolved and nothing is sent. Prefix-stability conformance (`encode` option)
   * compares these bodies segment by segment.
   */
  encode(request: ProviderRequest): Promise<JsonObject>;
}

/** Pre-flight check asserting that an abort signal is not aborted. */
export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
}

/**
 * Resolves an API key from the per-request resolver, else the `SecretSource`. With a `request.signal`, the
 * await is raced against it: an abort ends the call at once with the abort reason, while the resolution
 * itself (a shared refresh other turns may wait on) keeps running.
 */
export async function resolveProviderApiKey(
  source: SecretSource | undefined,
  resolveCustom?: (request: ProviderRequest) => string | undefined | Promise<string | undefined>,
  request?: ProviderRequest,
): Promise<string | undefined> {
  if (resolveCustom && request) {
    return raceAbort(resolveCustom(request), request.signal);
  }
  const forRequest =
    request && source
      ? (source as { readonly [SECRET_SOURCE_FOR_REQUEST]?: (request: ProviderRequest) => Promise<string | undefined> })[
          SECRET_SOURCE_FOR_REQUEST
        ]
      : undefined;
  return raceAbort(forRequest ? forRequest(request as ProviderRequest) : source?.(), request?.signal);
}

/**
 * Creates a ModelProvider that dispatches across protocol routes (OpenAI Chat,
 * Anthropic Messages, OpenAI Responses) based on model/request configuration.
 */
export function createRoutedProvider(options: RoutedProviderOptions): RoutedProvider {
  const providerId = options.id ?? "routed-provider";
  const baseUrl = trimTrailingSlashes(options.baseUrl);
  // Media resolutions for this instance's Messages route, shared by `generate` and `encode` (plan 257 Task 10).
  const mediaCache = createProviderMediaCache();

  /** Route selection shared by `generate` and `encode`. */
  const selectRoute = (request: ProviderRequest): { readonly routeKey: string; readonly route: RoutedProviderRoute } => {
    const routeKeys = Object.keys(options.routes);
    if (routeKeys.length === 0) {
      throw new ProviderRequirementError(`Provider '${providerId}' has no routes configured`, { providerId, requirement: "route" });
    }
    let routeKey: string;
    if (options.routeFor) {
      routeKey = options.routeFor(request);
    } else {
      const compatRoute = request.model.compat?.route;
      routeKey = typeof compatRoute === "string" && compatRoute.trim() ? compatRoute.trim() : routeKeys[0]!;
    }
    const route = options.routes[routeKey];
    if (!route) {
      throw new ProviderRequirementError(`Unknown route '${routeKey}' for provider '${providerId}'`, { providerId, requirement: "route" });
    }
    return { routeKey, route };
  };

  /** Codec body serialization shared by `generate` and `encode`. */
  const serializeBody = async (
    routeKey: string,
    route: RoutedProviderRoute,
    request: ProviderRequest,
    toolNames: ReturnType<typeof createToolNameMap>,
  ): Promise<JsonObject> => {
    if (route.format === "anthropic-messages") {
      return anthropicMessagesBody(request, { ...(route.codec as AnthropicMessagesRouteHooks | undefined), toolNames, mediaCache });
    }
    if (route.format === "openai-chat") {
      return openAIChatBody(request, { ...(route.codec as OpenAIChatCodecOptions | undefined), toolNames });
    }
    if (route.format === "openai-responses") {
      return openAIResponsesBody(request, { ...(route.codec as OpenAIResponsesCodecOptions | undefined), toolNames });
    }
    throw new ProviderRequirementError(`Unsupported route format '${(route as any).format}' for route '${routeKey}'`, {
      providerId,
      requirement: "route",
    });
  };

  /** Checks before any work, shared by `generate` and `countTokens`: the abort, the required session id, the route. */
  const admit = (request: ProviderRequest): ReturnType<typeof selectRoute> => {
    assertNotAborted(request.signal);
    if (options.require?.sessionId) {
      const sessionId = request.options?.sessionId;
      if (!sessionId || typeof sessionId !== "string" || !sessionId.trim()) {
        throw new ProviderRequirementError(`Provider '${providerId}' requires session correlation (options.sessionId)`, {
          providerId,
          requirement: "sessionId",
        });
      }
    }
    return selectRoute(request);
  };

  /** One request's key, body and headers. Each secret joins `secrets` as it is known, so a later failure is redacted. */
  const prepare = async (
    { routeKey, route }: ReturnType<typeof selectRoute>,
    request: ProviderRequest,
    secrets: (string | undefined)[],
  ): Promise<{
    readonly body: JsonObject;
    readonly headers: Record<string, string>;
    readonly toolNames: ReturnType<typeof createToolNameMap>;
  }> => {
    const apiKey = await resolveProviderApiKey(options.apiKey, options.resolveApiKey, request);
    secrets.push(apiKey, ...(options.secrets?.(request) ?? []));
    // One map serializes the tool list and decodes the reply, so dotted product names (`memory.recall`) become
    // wire-safe without ambiguity.
    const toolNames = createToolNameMap(request.tools);
    const body = await serializeBody(routeKey, route, request, toolNames);
    const resolvedExtraHeaders = options.resolveExtraHeaders
      ? await raceAbort(options.resolveExtraHeaders(request), request.signal)
      : undefined;
    return { body, headers: assembleProviderHeaders(request, route, options, apiKey, resolvedExtraHeaders), toolNames };
  };

  const post = (url: string, headers: Record<string, string>, body: JsonObject, request: ProviderRequest): Promise<Response> =>
    fetchWithStreamTimeouts(
      url,
      { method: "POST", headers, body: JSON.stringify(body), signal: request.signal },
      { fetch: options.fetch, timeouts: request.options?.timeouts },
    );

  const pathUrl = (path: string): string => `${baseUrl}${path.startsWith("/") ? "" : "/"}${path}`;

  const httpError = async (route: RoutedProviderRoute, response: Response, secrets: readonly (string | undefined)[]): Promise<Error> => {
    const bodyText = await readBoundedResponseText(response, { ...options.streamLimits, secrets });
    const mapHttpError = route.mapHttpError ?? options.mapHttpError;
    return mapHttpError
      ? mapHttpError(response, bodyText, secrets)
      : httpStatusError(options.requestFailedPrefix ?? `${providerId} request failed`, response, bodyText);
  };

  const countTokens = async (request: ProviderRequest): Promise<{ readonly inputTokens: number }> => {
    const selected = admit(request);
    const count = selected.route.countTokens;
    if (!count) {
      throw new ProviderRequirementError(`Route '${selected.routeKey}' of provider '${providerId}' has no token count endpoint`, {
        providerId,
        requirement: "route",
      });
    }
    const secrets: (string | undefined)[] = [];
    try {
      const { body, headers } = await prepare(selected, request, secrets);
      const response = await post(pathUrl(count.path), headers, count.body(body), request);
      if (!response.ok) throw await httpError(selected.route, response, secrets);
      const inputTokens = count.tokens(
        await readBoundedResponseJson(response, { ...options.streamLimits, secrets, signal: request.signal }),
      );
      if (inputTokens === undefined) throw new Error(`${providerId} token count response had no usable count`);
      return { inputTokens };
    } catch (error) {
      const { error: info } = providerError(error, secrets);
      throw Object.assign(new Error(info.message), info);
    }
  };

  return {
    id: providerId,
    // An own property, so a wrapper that spreads this provider keeps it.
    ...(Object.values(options.routes).some((route) => route.countTokens) ? { countTokens } : {}),
    async encode(request: ProviderRequest): Promise<JsonObject> {
      const { routeKey, route } = selectRoute(request);
      return serializeBody(routeKey, route, request, createToolNameMap(request.tools));
    },
    async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      const selected = admit(request);
      const { route } = selected;
      const secrets: (string | undefined)[] = [];
      let metadata: JsonObject | undefined;

      try {
        const { body, headers, toolNames } = await prepare(selected, request, secrets);
        const response = await post(route.url ? route.url(request, baseUrl) : pathUrl(route.path), headers, body, request);

        const { onResponse } = options;
        if (onResponse) metadata = readResponseMetadata((received) => onResponse(received, request), response, secrets);

        if (!response.ok) {
          yield withResponseMetadata(providerError(await httpError(route, response, secrets), secrets), metadata);
          return;
        }

        if (!response.body) {
          yield withResponseMetadata(providerError(new Error(`${providerId} response had no body`), secrets), metadata);
          return;
        }

        const mapRouteUsage = route.mapUsage ?? options.mapUsage;
        const mapUsage = mapRouteUsage && ((usage: unknown, chunk?: JsonObject) => mapRouteUsage(usage, chunk, metadata));
        let events: AsyncIterable<ProviderEvent>;
        if (route.format === "anthropic-messages") {
          events = anthropicMessagesEvents(response.body, {
            signal: request.signal,
            secrets,
            mapUsage,
            toolNames,
            ...(options.streamLimits === undefined ? {} : { streamLimits: options.streamLimits }),
          });
        } else if (route.format === "openai-responses") {
          const codec = route.codec as OpenAIResponsesCodecOptions | undefined;
          events = openAIResponsesEvents(response.body, {
            signal: request.signal,
            provider: providerId,
            strictCompletion: codec?.strictCompletion ?? true,
            mapUsage,
            secrets,
            toolNames,
            ...(options.streamLimits === undefined ? {} : { streamLimits: options.streamLimits }),
          });
        } else {
          const codec = route.codec as OpenAIChatCodecOptions | undefined;
          events = openAIChatEvents(response.body, {
            signal: request.signal,
            strictCompletion: codec?.strictCompletion ?? true,
            allowFinalUsageWithoutDone: codec?.allowFinalUsageWithoutDone,
            inlineReasoning: codec?.inlineReasoning,
            doneUsage: codec?.doneUsage,
            mapUsage,
            onComment: codec?.onComment,
            secrets,
            toolNames,
            ...(options.streamLimits === undefined ? {} : { streamLimits: options.streamLimits }),
          });
        }
        for await (const event of events) yield withResponseMetadata(event, metadata);
      } catch (error) {
        yield withResponseMetadata(providerError(error, secrets), metadata);
      }
    },
  };
}
