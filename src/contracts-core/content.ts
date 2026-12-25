/** Contracts-core content family (0.2.5 plan 025 Task 1 split).
 * Moved verbatim from contracts-core.ts; public surface unchanged behind the barrel. */
import type { AudioContent, DocumentContent, FileContent } from "../content.js";
import type { ModelCacheCapabilities } from "./provider.js";
import type { TokenEstimateConfidence } from "./usage.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export type ProviderFailureClass =
  | "quota"
  | "auth"
  | "rate_limited"
  | "transient"
  | "permanent"
  /** The request did not fit the model's context window; the session may compact and retry once. */
  | "context_overflow"
  | "unknown";

export interface ErrorInfo {
  readonly name?: string;
  readonly message: string;
  readonly code?: string | number;
  /** Classification stamped for provider failures. The default retry policy never retries `quota`,
   *  `auth`, `permanent` or `context_overflow`, and retries `transient` and `rate_limited`. */
  readonly failureClass?: ProviderFailureClass;
  /** Provider backpressure hint (e.g. from a `Retry-After` header); the default retry policy
   *  waits exactly this long when it is within `maxRetryAfterMs`, and stops retrying otherwise. */
  readonly retryAfterMs?: number;
  /** The package (or `host` / `kernel`) whose hook handler failed the run; present with `hook`. */
  readonly owner?: string;
  /** The hook a failing handler was registered on, e.g. `model.request`. */
  readonly hook?: string;
  /** Provider failures only: what `RoutedProviderOptions.onResponse` read from the failed response. Present on a provider's
   *  `error` event and `turn.completed.error`, not on `run.failed`. */
  readonly details?: { readonly response?: JsonObject };
  readonly cause?: unknown;
}

export type ContentBlock =
  | TextContent
  | ImageContent
  | AudioContent
  | FileContent
  | DocumentContent
  | VideoContent
  | ThinkingContent
  | ToolCallDeltaContent
  | ToolCallContent
  | ToolResultContent
  | ServerToolContent;

export interface TextContent {
  readonly type: "text";
  readonly text: string;
  /** The sources the provider named for parts of this text; at most 32. */
  readonly citations?: readonly TextCitation[];
}

/** A source for a span of assistant text. It is provider output: `url` is data and is never fetched. */
export interface TextCitation {
  readonly url?: string;
  readonly title?: string;
  /** A document title, file name or file id, for a source without a `url`. */
  readonly source?: string;
  /** The cited part of the source. */
  readonly quote?: string;
  /**
   * The span of this block's `text` the source supports, in UTF-16 units; `end` is exclusive. In a `message.delta` it
   * counts from the start of that delta, so it is negative for text that was already streamed.
   */
  readonly start?: number;
  readonly end?: number;
  /** The provider id of the call that produced the citation, set by the kernel when there is a `wire`. */
  readonly provider?: string;
  /** The raw citation, kept in the session entry only, to send back to the same provider. */
  readonly wire?: JsonObject;
}

/**
 * A step of a tool the provider ran itself, such as a web search. Model output only: the kernel never dispatches it and
 * no `tool.call` handler sees it. A Messages provider sends the call and its result as two blocks with one `id`; a
 * Responses provider sends one finished block.
 */
export interface ServerToolContent {
  readonly type: "server_tool";
  readonly id: string;
  readonly name: string;
  readonly input?: JsonObject;
  /** The readable result, at most about 16 KiB and without encrypted fields. Untrusted, like any tool result. */
  readonly result?: JsonValue;
  /** `running`: the call; its result is a later block with the same `id`. */
  readonly status: "running" | "completed" | "failed";
  /** The provider id (`ModelConfig.provider`) of the call that produced this block, set by the kernel. */
  readonly provider?: string;
  /** The raw provider block, kept in the session entry only. A codec sends the block back only from this. */
  readonly wire?: JsonObject;
}

export interface ImageContent {
  readonly type: "image";
  readonly mimeType?: string;
  readonly data?: string;
  readonly url?: string;
  readonly resourceUri?: string;
  readonly name?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface VideoContent {
  readonly type: "video";
  readonly mediaType?: string;
  readonly name?: string;
  /** Base64-encoded video bytes. */
  readonly data?: string;
  readonly url?: string;
  readonly resourceUri?: string;
  readonly durationMs?: number;
  /** Frame-sampling hint for providers that downsample (e.g. Qwen-VL defaults to 2.0). */
  readonly fps?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ThinkingContent {
  readonly type: "thinking";
  readonly text: string;
  readonly signature?: string;
  readonly redacted?: boolean;
  readonly data?: string;
  /**
   * The provider id (`ModelConfig.provider`) of the call that produced this block. The kernel sets it at its
   * provider call; codecs replay `signature`, `redacted` and `data` only to the same provider. Absent on blocks
   * recorded before 0.15.0 and on blocks a host builds itself.
   */
  readonly provider?: string;
}

export interface ToolCallDeltaContent {
  readonly type: "tool_call_delta";
  readonly index: number;
  /** The call's id; see {@link ToolCallContent.id}. */
  readonly id?: string;
  /** See {@link ToolCallContent.providerId}. */
  readonly providerId?: string;
  readonly name?: string;
  readonly argumentsText?: string;
  /** Who executes the call. `"provider-hosted"` = the provider runs it server-side;
   *  the host must NOT dispatch it or send a `tool_result`. Defaults to `"host"`. */
  readonly authority?: ToolCallAuthority;
}

export type ToolCallAuthority = "host" | "provider-hosted";

export interface ToolCallContent {
  readonly type: "tool_call";
  /**
   * Unique within the session; assigned by the kernel at ingestion. The provider's id is kept when it
   * is not already used in the run's session view, otherwise the kernel assigns `call_<uuid>`.
   */
  readonly id: string;
  /**
   * The id the provider issued, set only when it differs from `id`. Codecs send `providerId ?? id`
   * on the wire for the call and its results; it is never a kernel key.
   */
  readonly providerId?: string;
  readonly name: string;
  readonly arguments: JsonObject;
  /** Set when streamed arguments failed JSON parse; dispatch blocks without execute(). */
  readonly argumentsError?: ErrorInfo;
  /** Who executes the call. `"provider-hosted"` = the provider already ran it
   *  server-side; the host must NOT dispatch it or append a `tool_result`. The
   *  assistant response text already incorporates the call's effect. */
  readonly authority?: ToolCallAuthority;
}

export interface ToolResultContent {
  readonly type: "tool_result";
  readonly toolCallId: string;
  readonly name: string;
  readonly result?: unknown;
  readonly error?: ErrorInfo;
}

export interface Message {
  readonly id?: string;
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: readonly ContentBlock[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ModelConfig {
  readonly provider: string;
  readonly model: string;
  readonly displayName?: string;
  readonly capabilities?: ModelCapabilities;
  readonly limits?: ModelLimits;
  readonly cost?: ModelCost;
  readonly cache?: ModelCacheCapabilities;
  readonly compat?: JsonObject;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * A model with the endpoint and credential it needs. `credential` is a `SECRET_REF` (`env:NAME` /
 * `keyring:name`), never a value; `baseUrl` and `credential` are never listed by `agent.models.list()`.
 */
export interface ModelSpec extends ModelConfig {
  /** Provider-specific request options. */
  readonly options?: JsonObject;
  readonly baseUrl?: string;
  readonly credential?: string;
}

/** `"provider/model"` (split on the first `/`) or a `ModelSpec`. */
export type ModelRef = string | ModelSpec;

export interface ModelCapabilities {
  /** Known values include `text`, `image`, `audio`, `file`, and `document`. */
  readonly input?: readonly string[];
  readonly output?: readonly string[];
  readonly reasoning?: boolean;
  readonly tools?: boolean;
  /** Advisory, conformance-derived tool-call behavior. Absent means unknown; it never changes runtime tool validation. */
  readonly toolCallStrictness?: "strict" | "lenient";
  readonly streaming?: boolean;
  /** Native JSON-schema structured output support for this model. */
  readonly structuredOutput?: boolean | "json_schema";
  /** Provider-neutral embeddings generation support (plan 061). */
  readonly embeddings?: boolean;
  /** Provider-neutral typed decision calls over `prism.models.decisions(ref)` (plan 195). */
  readonly decisions?: boolean;
  /** Portable thinking/reasoning effort levels this model declares, ascending ladder order (`none` < `minimal` < `low` < `medium` < `high` < `xhigh` < `max`). Advisory legality metadata for hosts; absent means forward-compat passthrough (phase 65). */
  readonly thinkingLevels?: readonly string[];
}

export interface ModelLimits {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface ModelCost {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly currency?: string;
  readonly unit?: string;
}

/** Normalized model-list/capability discovery provenance (plan 062): where a
 *  listing came from, when, and how long hosts may cache it. */
export interface ModelDiscoveryProvenance {
  readonly provider: string;
  /** ISO-8601 timestamp of the fetch (or catalog snapshot) moment. */
  readonly fetchedAt: string;
  /** `"api"` = live provider listing; `"catalog"` = host/registry snapshot, no network. */
  readonly source: "api" | "catalog";
  /** Cache-TTL guidance in milliseconds; hosts may serve the result from cache this long. */
  readonly ttlMs?: number;
}

export interface ModelDiscoveryOptions {
  /** Cache window in ms; within TTL a cached result is returned without network.
   *  `0` forces a refresh. Defaults to the adapter's configured TTL. */
  readonly ttlMs?: number;
  readonly signal?: AbortSignal;
}

/** Normalized `listModels()` result: the existing `ModelConfig` contract verbatim
 *  (id = `model`, context window = `limits`, capabilities = `capabilities`, pricing
 *  hint = `cost`) plus provenance. No new model shape ships. */
export interface ModelDiscoveryResult {
  readonly models: readonly ModelConfig[];
  readonly provenance: ModelDiscoveryProvenance;
}

/** Model-list/capability discovery seam (plan 062). Adapter implementations
 *  normalize provider listings to `ModelConfig` and cache per provider within
 *  the configured TTL; hosts merge their own catalog overrides on top. */
export interface ModelDiscovery {
  listModels(options?: ModelDiscoveryOptions): Promise<ModelDiscoveryResult>;
}

/**
 * Token usage report for a provider turn or aggregated session/run.
 *
 * Invariants (plan 182 Task 4):
 * - `inputTokens`: Every prompt token sent to the model (inclusive of cached tokens).
 * - `cacheReadTokens` and `cacheWriteTokens`: Non-negative subsets of `inputTokens`
 *   (`cacheReadTokens + cacheWriteTokens <= inputTokens`).
 * - `totalTokens`: Total turn tokens. When omitted by the vendor, derived as
 *   `inputTokens + outputTokens`.
 */
export interface Usage {
  /** Total prompt tokens sent to the model (inclusive of cached tokens). */
  readonly inputTokens?: number;
  /** Tokens generated by the model. */
  readonly outputTokens?: number;
  /** Total turn tokens (`inputTokens + outputTokens` when vendor omits it). */
  readonly totalTokens?: number;
  /** Prompt tokens served from cache (subset of `inputTokens`). */
  readonly cacheReadTokens?: number;
  /** Prompt tokens written to cache (subset of `inputTokens`). */
  readonly cacheWriteTokens?: number;
  readonly cost?: number;
  readonly currency?: string;
  /**
   * True when these token counts are a harness estimate, never provider truth
   * (plan 091 T2). Estimated usage is never priced, and every accounting export
   * (ledger rows, run totals, turn events) keeps this flag so a billing surface
   * can always tell an estimate from a report. Absent means reported.
   */
  readonly estimated?: boolean;
  /** Confidence label of an estimated usage; absent on reported usage. */
  readonly confidence?: TokenEstimateConfidence;
  /** Provider-specific metadata or monetization telemetry (e.g. metadata.hyper). */
  readonly metadata?: JsonObject;
}

/**
 * Host-supplied pricing adapter: quotes cost rates per model, keyed by the model id
 * and `options.provider` (two providers can list the same id at different prices).
 * Core ships no pricing tables. `undefined` means "no quote here": the model's own
 * `cost`, then its provider's catalog, price the usage. Any quote it does return is
 * final, and a throw leaves the usage without a cost. Quotes follow the repo-wide
 * `per_million_tokens` unit convention (see {@link ModelCost}).
 */
export interface CostCatalog {
  /** `signal` ends the read after a fixed time. It is not the run's signal: an aborted run still owes its usage. */
  get(modelId: string, options?: { readonly provider?: string; readonly signal?: AbortSignal }): Promise<ModelCost | undefined>;
}
