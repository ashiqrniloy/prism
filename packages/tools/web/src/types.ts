import type { JsonObject, JsonValue, SessionContext, ToolArgumentValidator, ToolExecutionContext, Usage } from "@arnilo/prism";
import type { EgressPolicy } from "@arnilo/prism/net";

export type WebProvider = "brave" | "exa" | "firecrawl" | "native" | "obscura" | "searxng" | "tavily" | "kagi";
/** The backends that answer `web_search` (the others are fetch/extract only). */
export type WebSearchProvider = "brave" | "exa" | "searxng" | "tavily" | "kagi";
export interface WebRateMetadata {
  readonly limit?: number;
  readonly remaining?: number;
  readonly reset?: string;
  readonly retryAfterMs?: number;
}
export interface WebProviderMetadata {
  readonly requestId?: string;
  readonly cost?: JsonValue;
  readonly rate?: WebRateMetadata;
}
export interface WebCitation {
  readonly citationId: string;
  readonly provider: WebProvider;
  readonly sourceId?: string;
  readonly url: string;
}
export interface WebSearchResult extends WebCitation {
  readonly title?: string;
  readonly snippet?: string;
  readonly highlights?: readonly string[];
  readonly publishedAt?: string;
  readonly retrievedAt: string;
}
export interface WebSearchResponse {
  readonly provider: WebSearchProvider;
  readonly query: string;
  readonly results: readonly WebSearchResult[];
  /** Results dropped by the host egress policy. */
  readonly filtered?: number;
  /** Provider rows dropped because their URL was missing, invalid, non-HTTP(S), or credentialed. */
  readonly skipped?: number;
  readonly metadata?: WebProviderMetadata;
  /** The rows came from the session's search cache (`cache.searchTtlSeconds`), so no search was made. */
  readonly cached?: true;
  readonly untrusted: true;
}
export interface WebDocument extends WebCitation {
  readonly title?: string;
  readonly markdown: string;
  /** The page was longer than the fetch limit; `markdown` keeps its head only. */
  readonly sourceTruncated?: boolean;
  /** How an HTML page became `markdown` (native backend only): `"text"` is the plain-text fallback. */
  readonly conversion?: "markdown" | "text";
  /** Why the plain-text fallback ran: over `maxHtmlDepth` or `maxHtmlElements`, past `convertTimeoutMs`, or a failed worker. */
  readonly conversionReason?: "depth" | "elements" | "timeout" | "worker_error";
  /** Targets followed, in order; `url` is the final one. Only the `native` backend reports them. */
  readonly redirects?: readonly string[];
  /** HTTP status of the final answer (`native` backend only); always 2xx, since any other status fails with `ERR_PRISM_WEB_HTTP_STATUS`. */
  readonly status?: number;
  /** Size, type and hash of the body behind `markdown` (`native` backend only), for the audit entry. Not in the tool's `value`. */
  readonly evidence?: WebDocumentEvidence;
  /** What the origin gave to check this page again without downloading it (`native` backend only). Not in the tool's `value`. */
  readonly validators?: WebValidators;
  /** Links of an HTML page to its own site, for `web_crawl` (`native` backend with `fetch.crawl` only). Not in the tool's `value`. */
  readonly links?: WebPageLinks;
  readonly retrievedAt: string;
  /** Served from the session cache; `cachedAgeMs` is how old the stored copy is. Only with `cache` config. */
  readonly cached?: true;
  readonly cachedAgeMs?: number;
  /** The origin was asked and said that the cached page has not changed (HTTP 304). Only with `cache` config. */
  readonly revalidated?: true;
  readonly metadata?: WebProviderMetadata;
  readonly untrusted: true;
}
/** The `ETag` and `Last-Modified` of one URL's answer, as the server sent them. */
export interface WebValidators {
  /** The URL that sent them. They go back to this URL only, never to another hop of a redirect. */
  readonly url: string;
  readonly etag?: string;
  readonly lastModified?: string;
}
/** Same-origin links that a crawler may follow, in page order: absolute, without fragment, each once. */
export interface WebPageLinks {
  readonly urls: readonly string[];
  /** The page had more links than are kept. */
  readonly truncated?: true;
}
/** What was read, without its content. */
export interface WebDocumentEvidence {
  /** Bytes after content decoding. */
  readonly bytes: number;
  /** SHA-256 of those bytes, hex. */
  readonly sha256: string;
  readonly contentType?: string;
}
/** What a backend says about one fetch, with URLs as they were used. The tool layer cleans them before anything is recorded. */
export interface WebEgressReport extends Partial<WebDocumentEvidence> {
  /** The URL that was asked for. */
  readonly url: string;
  /** The last URL that was requested, when the backend knows it. */
  readonly finalUrl?: string;
  /** Redirect targets in order, a refused one included. */
  readonly redirects?: readonly string[];
  /** The last HTTP status, when an answer came. */
  readonly status?: number;
  /** This call sent no request of its own: the page came from the session cache, or from a fetch that another call had started. */
  readonly cached?: boolean;
  /** The origin answered 304, so the cached page was used again; size and hash are those of that page. */
  readonly revalidated?: boolean;
  /** The error code, when the fetch failed. */
  readonly error?: string;
}
/**
 * One audit entry: an item of a web tool result's `metadata.webEgress`, and the data of a `web.fetch` package event. Its
 * URLs have no credentials, no fragment and no credential-named query parameters. It never holds page content.
 */
export interface WebEgressEntry extends WebEgressReport {
  readonly backend: WebProvider;
  readonly cached: boolean;
  /** When the fetch settled. */
  readonly at: string;
}
/** The audit entries of one tool call. */
export interface WebEgressTrace {
  /**
   * Run a backend operation over `urls`. The operation may report entries itself; if it reports none, one entry per URL is
   * made from its result with `describe`, or from its error.
   */
  track<T>(
    backend: WebProvider,
    urls: readonly string[],
    operation: (report: (entry: WebEgressReport) => void) => Promise<T>,
    describe: (value: T, url: string, index: number) => Omit<WebEgressReport, "url">,
  ): Promise<T>;
  entries(): readonly WebEgressEntry[];
}
/** Audit entries by tool call. The package keeps one and emits the entries when a call settles. */
export interface WebEgressRecorder {
  open(sessionId: string, toolCallId: string): WebEgressTrace;
  /** The entries of a settled call, which is then forgotten. */
  settle(sessionId: string, toolCallId: string): readonly WebEgressEntry[];
  dropSession(sessionId: string): void;
}
export interface WebExtraction {
  readonly provider: "firecrawl";
  readonly urls: readonly string[];
  readonly data: JsonValue;
  readonly retrievedAt: string;
  readonly metadata?: WebProviderMetadata;
  readonly untrusted: true;
}

export interface WebLimits {
  readonly maxQueryBytes?: number;
  readonly maxResults?: number;
  readonly maxUrls?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxMarkdownBytes?: number;
  readonly maxExtractBytes?: number;
  readonly maxSchemaBytes?: number;
  readonly maxAggregateBytes?: number;
  readonly maxJsonDepth?: number;
  readonly maxJsonProperties?: number;
  readonly maxRetries?: number;
  readonly maxRateLimitDelayMs?: number;
  readonly maxConcurrency?: number;
  /** Calls waiting for a slot; only past this many does the transport refuse a new one. */
  readonly maxQueued?: number;
  readonly maxPollingAttempts?: number;
  readonly pollingDelayMs?: number;
  readonly timeoutMs?: number;
  /** HTML nesting depth past which a page is converted as plain text instead of Markdown; default 256. */
  readonly maxHtmlDepth?: number;
  /** HTML start tags past which a page is converted as plain text instead of Markdown; default 20,000. */
  readonly maxHtmlElements?: number;
  /** Deadline for one HTML-to-Markdown conversion in its worker; past it the worker is stopped and the page is plain text. Default 10,000. */
  readonly convertTimeoutMs?: number;
  /** Pages read from the start of a PDF; a longer one is cut there and flagged. Default 200. */
  readonly maxPdfPages?: number;
  /** Deadline for reading one PDF in its worker; past it the worker is stopped and the fetch fails. Default 20,000. */
  readonly pdfTimeoutMs?: number;
}
export type ResolvedWebLimits = Required<WebLimits>;
/** A lazily resolved key (the kit's `SecretSource` shape); the package builds it from an `env:`/`keyring:` ref. A literal string does not type-check. */
export type WebCredentialSource = () => Promise<string | undefined>;
export interface WebAdapterOptions {
  readonly credentials: WebCredentialSource;
  readonly allowedOrigins?: readonly string[];
  readonly fetch?: typeof globalThis.fetch;
  readonly limits?: WebLimits;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export type SearchFreshness = "day" | "week" | "month" | "year";
/** Structured search controls: the tool schema exposes only what a backend supports. */
export interface SearchControls {
  readonly freshness?: SearchFreshness;
  readonly includeDomains?: readonly string[];
  readonly excludeDomains?: readonly string[];
  readonly country?: string;
  readonly language?: string;
  readonly offset?: number;
}
export type SearchControl = keyof SearchControls;
/** Narrowed value sets for a control a backend supports only partly (the tool schema follows them). */
export interface WebSearchControlValues {
  readonly freshness?: readonly SearchFreshness[];
}
export interface WebSearchCall extends SearchControls {
  readonly count?: number;
  readonly signal?: AbortSignal;
}
export interface WebSearchAdapter {
  readonly provider: WebSearchProvider;
  /** Resolved limits, so `web_search` can state the real `count` maximum. */
  readonly limits?: WebLimits;
  /** One table per adapter, read by the tool builder and by the adapter's own validation. */
  readonly supports: ReadonlySet<SearchControl>;
  /** The values a backend accepts for a supported control, when it accepts only some (e.g. no `week`). */
  readonly controlValues?: WebSearchControlValues;
  search(query: string, options?: WebSearchCall): Promise<WebSearchResponse>;
}
/** One fetch request. `sessionId` opts into the per-session cache; `refresh` bypasses a cached page. */
export interface WebFetchOptions {
  readonly signal?: AbortSignal;
  /** Lowers the Markdown kept (`maxMarkdownBytes` is the ceiling) and flags the truncation. */
  readonly maxBytes?: number;
  /** The session the page belongs to. Without it the cache is not consulted and nothing is stored. */
  readonly sessionId?: string;
  /** Fetch again even when the session has a fresh cached page. */
  readonly refresh?: boolean;
  /**
   * The tool call the page is for. It selects the tenant's proxy and is the caller for the proxy credential, so pass the
   * context object itself: the kernel recognises it by identity. Without it the `default` proxy is used.
   */
  readonly caller?: ToolExecutionContext;
  /**
   * Called once when the fetch settles, also when it fails, and once more for a robots.txt that was read for it. An adapter
   * that never calls it is recorded from its result.
   */
  readonly onEgress?: (report: WebEgressReport) => void;
}
/** What the `web_fetch` tool offers, for an adapter that describes the tool itself. */
export interface WebFetchFeatures {
  /** The session cache is annotated, so the tool has a `refresh` argument. */
  readonly cached: boolean;
  /** `fetch.prompt` is configured, so the tool has a `prompt` argument. */
  readonly prompt: boolean;
  /** The `max_chars` ceiling. */
  readonly maxChars: number;
  /** URLs one call may name; the tool has a `urls` argument when it is more than 1. */
  readonly maxUrls: number;
}
export interface WebFetchAdapter {
  readonly provider: "firecrawl" | "native" | "obscura";
  fetch(url: string, options?: WebFetchOptions): Promise<WebDocument>;
  /**
   * Fetch `url` again unless the origin says that the page behind `validators` has not changed. Without this member the
   * session cache fetches a stale page in full.
   */
  revalidate?(url: string, validators: WebValidators, options?: WebFetchOptions): Promise<"not_modified" | WebDocument>;
  /** Replaces the `web_fetch` description when a backend must say more (Obscura's redirect limit). */
  describe?(features: WebFetchFeatures): string;
}
export interface WebExtractAdapter {
  readonly provider: "firecrawl";
  extract(urls: readonly string[], options?: { readonly signal?: AbortSignal }): Promise<WebExtraction>;
}
export interface FirecrawlTargetPolicy {
  /**
   * Host egress policy. Its address rules apply to the requested URL, and the whole policy to the URL that Firecrawl
   * reports it read (after its own redirects). Firecrawl resolves names itself, so ranges cover IP-literal URLs only.
   */
  readonly egress?: EgressPolicy;
  readonly validateUrl?: (url: URL, signal?: AbortSignal) => void | Promise<void>;
}
export interface FirecrawlExtractOptions extends WebAdapterOptions, FirecrawlTargetPolicy {
  readonly schema: JsonObject;
  readonly validator: ToolArgumentValidator;
}
export interface FirecrawlFetchOptions extends WebAdapterOptions, FirecrawlTargetPolicy {}
/** A page and how long ago it was fetched, as the cache returns it. */
export interface CachedPage {
  readonly document: WebDocument;
  readonly ageMs: number;
}
/** A search answer as the backend gave it, before the egress policy filtered it, and how old it is. */
export interface CachedSearch {
  readonly response: object;
  readonly ageMs: number;
}
/**
 * A session-scoped page cache. `annotated` marks entries with `cached`/`cachedAgeMs` and adds the
 * model's `refresh` argument; the fixed memo Prism keeps without `cache` config is anonymous.
 */
export interface FetchCache {
  readonly annotated: boolean;
  /** Keyed by session id plus canonical URL; `undefined` never matches and never stores. */
  read(sessionId: string | undefined, url: string, now?: number): CachedPage | undefined;
  write(sessionId: string | undefined, url: string, document: WebDocument): void;
  /** The stored page whatever its age, so that it can be revalidated. Without this member a stale page is fetched in full. */
  readAny?(sessionId: string | undefined, url: string): CachedPage | undefined;
  /** The session's search cache. Both members are absent when `cache.searchTtlSeconds` is not set. */
  readSearch?(sessionId: string, key: string): CachedSearch | undefined;
  writeSearch?(sessionId: string, key: string, response: object): void;
  /** Drops one session's pages and searches; called from the `session.closed` hook. */
  dropSession(sessionId: string): void;
}
/** The answer to a `web_fetch` question, plus what the sub-call cost (outside the run's budget). */
export interface PromptAnswer {
  readonly answer: string;
  readonly inputChars: number;
  readonly sourceTruncated: boolean;
  readonly usage?: Usage;
}
/** Opt-in `fetch.prompt` support: one bounded, tool-free model call over the page. */
export interface PromptFetch {
  /** `session` charges the answering model call to the run that fetched the page (plan 225 Task 5). */
  answer(
    page: WebDocument,
    question: string,
    options?: { readonly signal?: AbortSignal; readonly session?: SessionContext },
  ): Promise<PromptAnswer>;
}
export interface WebToolsOptions {
  readonly search?: WebSearchAdapter;
  readonly fetch?: WebFetchAdapter;
  readonly extract?: WebExtractAdapter;
  /** Host-owned permission: filters search rows and refuses non-permitted fetch/extract targets. */
  readonly egress?: EgressPolicy;
  /** Collects the audit entries of each call; without it they are only in the result's `metadata.webEgress`. */
  readonly audit?: WebEgressRecorder;
  /** Per-session page cache; without it `web_fetch` uses the short anonymous paging memo. */
  readonly cache?: FetchCache;
  /** Adds the `web_fetch` `prompt` argument: one model call answers a question from the page. */
  readonly prompt?: PromptFetch;
  /** Ceiling on the model's `web_fetch` `max_chars` (default 100,000; plan 239 Task 5). */
  readonly maxFetchChars?: number;
  /** URLs one `web_fetch` call may name in `urls` (default 5); 1 leaves the argument out. */
  readonly maxBatchUrls?: number;
  /** Fetches that one `urls` call runs at a time (default 3). */
  readonly batchConcurrency?: number;
}

/** The `web.fetch` service `@arnilo/prism-tools/web` provides when a fetch backend is configured. */
export interface WebFetchService {
  fetch(url: string, options?: WebFetchOptions): Promise<WebDocument>;
}
