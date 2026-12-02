import {
  anthropicAdaptiveThinking,
  createRoutedProvider,
  type ProviderTransportConfig,
  type RoutedProvider,
  type RoutedProviderRoute,
  type SecretSource,
} from "@arnilo/prism/provider-kit";
import { type BedrockRoute, bedrockRuntimeBaseUrl, routeForBedrockModel } from "./models.js";

/**
 * OpenAI Chat Completions on `bedrock-runtime`. The Bedrock API key goes as `Authorization: Bearer`.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html
 */
export const BEDROCK_CHAT_ROUTE: RoutedProviderRoute<"openai-chat"> = {
  format: "openai-chat",
  path: "/openai/v1/chat/completions",
  auth: "bearer",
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
  codec: { store: false },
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

export interface BedrockProviderOptions {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); the host sets them. */
  readonly transport?: ProviderTransportConfig;
  readonly id?: string;
  /** AWS Region of the `bedrock-runtime` endpoint; ignored when `baseUrl` is set. Defaults to `us-east-1`. */
  readonly region?: string;
  /** Endpoint root (e.g. a VPC endpoint); defaults to `https://bedrock-runtime.{region}.amazonaws.com`. */
  readonly baseUrl?: string;
  /** Bedrock API key (short- or long-term bearer token). */
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
}

export function createBedrockProvider(options: BedrockProviderOptions = {}): RoutedProvider {
  return createRoutedProvider({
    ...(options.transport === undefined ? {} : { streamLimits: options.transport }),
    id: options.id ?? "bedrock",
    baseUrl: options.baseUrl ?? bedrockRuntimeBaseUrl(options.region),
    apiKey: options.apiKey,
    fetch: options.fetch,
    requestFailedPrefix: "Amazon Bedrock request failed",
    routeFor: (request) => (request.model.compat?.route as BedrockRoute | undefined) ?? routeForBedrockModel(request.model.model),
    routes: { openai: BEDROCK_CHAT_ROUTE, anthropic: BEDROCK_MESSAGES_ROUTE, responses: BEDROCK_RESPONSES_ROUTE },
  });
}
