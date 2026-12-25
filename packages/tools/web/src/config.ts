import type { JsonObject, JsonSchema, ModelRef } from "@arnilo/prism";
import { type EgressPolicyConfig, egressPolicyConfigSchema } from "@arnilo/prism/net";

import type { ObscuraWebLimits } from "./obscura/limits.js";
import type { WebLimits } from "./types.js";

/** The search/fetch backend the package operates as. `native` is fetch-only and needs no key. */
export type ToolsWebBackend = "brave" | "exa" | "firecrawl" | "native" | "obscura" | "searxng" | "tavily" | "kagi";

/** The optional second backend used for `web_fetch` when the search backend cannot fetch. */
export interface ToolsWebFetchConfig {
  /** `"native"` (default, keyless), `"firecrawl"`, or `"off"` to register no fetch tool. */
  readonly backend?: "native" | "firecrawl" | "off";
  /** `env:NAME` or `keyring:NAME`; a literal fails config validation. Required when `backend` is `"firecrawl"`. */
  readonly apiKey?: string;
  /** Replaces the native backend's `user-agent`; it still identifies Prism unless a host opts out. */
  readonly userAgent?: string;
  /** Adds the `prompt` argument: one model call answers a question from the fetched page. */
  readonly prompt?: ToolsWebPromptConfig;
  /** Ceiling on the model's `web_fetch` `max_chars`. Default 100,000. */
  readonly maxChars?: number;
  /** URLs one `web_fetch` call may name in `urls`. Default 5; 1 leaves the argument out. */
  readonly maxBatchUrls?: number;
  /** Fetches that one `urls` call runs at a time. Default 3. */
  readonly batchConcurrency?: number;
  /** `"respect"`: the native backend obeys robots.txt and `Crawl-delay`. Default `"ignore"`: it does not read the file. */
  readonly robots?: "ignore" | "respect";
  /** How long a robots.txt is used before it is read again. Default 3,600. */
  readonly robotsTtlSeconds?: number;
  /** The longest `Crawl-delay` that is honoured; a longer one is cut to this. Default 10,000. */
  readonly maxCrawlDelayMs?: number;
  /** Registers `web_crawl`; `{}` takes every default. Needs the native fetch backend. */
  readonly crawl?: ToolsWebCrawlConfig;
  /** How long one `web_crawl` may take; it then returns the pages it has. Default 120,000. */
  readonly crawlTimeoutMs?: number;
}

/** Bounds of `web_crawl`. The model may ask for fewer pages, never for more. */
export interface ToolsWebCrawlConfig {
  /** Pages one call may request. Default 20. */
  readonly maxPages?: number;
  /** Links followed from the start page, when no sitemap is used. Default 2; 0 reads the start page only. */
  readonly maxDepth?: number;
  /** Pages one call requests at a time. Default 2. */
  readonly concurrency?: number;
}

/** Opt-in `web_fetch` question answering: the host picks the model, the model only asks the question. */
export interface ToolsWebPromptConfig {
  /** The model that reads the page; resolved once at setup. */
  readonly model: ModelRef;
  /** Characters of page Markdown sent to it. Default 100 000. */
  readonly maxInputChars?: number;
  /** Output token budget for the answer. Default 1 024. */
  readonly maxOutputTokens?: number;
}

/** Obscura backend settings. `obscura` needs no key. */
export interface ToolsWebObscuraConfig {
  /** Absolute path or a bare name resolved on `PATH`. Default `"obscura"`. */
  readonly binary?: string;
  /** Register the native `obscura_fetch`/`obscura_scrape` tools. Default `true`. */
  readonly nativeTools?: boolean;
  /** Bounds for the CLI-backed search/fetch/scrape children; out-of-range values fail setup. */
  readonly limits?: Partial<ObscuraWebLimits>;
}

/** A self-hosted SearXNG instance: no key, no vendor, but an exact origin the host names. */
export interface ToolsWebSearxngConfig {
  /** Exact origin, e.g. `https://search.example.org`; `http://` only for a loopback hostname. */
  readonly origin: string;
  /** Accept a plaintext origin when its hostname is loopback. Default `false`. */
  readonly allowLoopback?: boolean;
}

/** Per-session page cache, and optionally a search cache in the same store. Off unless configured; `ttlSeconds` is required when the object is present. */
export interface ToolsWebCacheConfig {
  /** How long a page stays fresh, 1–86 400 seconds. */
  readonly ttlSeconds: number;
  /** How long a `web_search` answer is reused within its session, at least 1 second. Absent: searches are not cached. */
  readonly searchTtlSeconds?: number;
  /** Maximum pages and search answers kept across sessions. Default 64. */
  readonly maxEntries?: number;
  /** Maximum bytes of Markdown and search answers kept across sessions. Default 16 MiB. */
  readonly maxBytes?: number;
}

/** Schema that `web_extract` asks the extract backend to fill; validated at setup, not first use. */
export interface ToolsWebExtractConfig {
  readonly schema: JsonObject;
}

/** Validated `packageConfig` for `@arnilo/prism-tools/web`. */
export interface ToolsWebConfig {
  /** Required; checked in `setup` with a naming error. */
  readonly backend: ToolsWebBackend;
  /** `env:NAME` or `keyring:NAME`; a literal fails config validation. Required for `brave`, `exa`, and `firecrawl`; `native` and `obscura` need none. */
  readonly apiKey?: string;
  /** Optional second backend for `web_fetch` when `backend` is `brave` or `exa`. */
  readonly fetch?: ToolsWebFetchConfig;
  /** Obscura binary settings; only read when `backend` is `"obscura"`. */
  readonly obscura?: ToolsWebObscuraConfig;
  /** SearXNG instance settings; only read when `backend` is `"searxng"`. */
  readonly searxng?: ToolsWebSearxngConfig;
  /** Register `web_extract` over this schema (needs a Firecrawl key: `apiKey`, or `fetch.apiKey`). */
  readonly extract?: ToolsWebExtractConfig;
  /** Host-owned egress policy: which hosts and addresses search results and fetches may reach, and through which proxy. */
  readonly egress?: EgressPolicyConfig;
  /** Per-session page cache for `web_fetch` and `web.fetch`; absent means the short paging memo. */
  readonly cache?: ToolsWebCacheConfig;
  /** Byte, retry, concurrency, and timeout bounds for the HTTP adapters. */
  readonly limits?: WebLimits;
}

const limitProperties: Readonly<Record<string, JsonSchema>> = {
  maxQueryBytes: { type: "number", minimum: 1 },
  maxResults: { type: "number", minimum: 1 },
  maxUrls: { type: "number", minimum: 1 },
  maxRequestBytes: { type: "number", minimum: 1 },
  maxResponseBytes: { type: "number", minimum: 1 },
  maxMarkdownBytes: { type: "number", minimum: 1 },
  maxExtractBytes: { type: "number", minimum: 1 },
  maxSchemaBytes: { type: "number", minimum: 1 },
  maxAggregateBytes: { type: "number", minimum: 1 },
  maxJsonDepth: { type: "number", minimum: 1 },
  maxJsonProperties: { type: "number", minimum: 1 },
  maxRetries: { type: "number", minimum: 0 },
  maxRateLimitDelayMs: { type: "number", minimum: 1 },
  maxConcurrency: { type: "number", minimum: 1 },
  maxQueued: { type: "number", minimum: 1 },
  maxPollingAttempts: { type: "number", minimum: 1 },
  pollingDelayMs: { type: "number", minimum: 0 },
  timeoutMs: { type: "number", minimum: 1 },
  maxHtmlDepth: { type: "number", minimum: 1 },
  maxHtmlElements: { type: "number", minimum: 1 },
  convertTimeoutMs: { type: "number", minimum: 1 },
  maxPdfPages: { type: "number", minimum: 1 },
  pdfTimeoutMs: { type: "number", minimum: 1 },
};

const obscuraLimitProperties: Readonly<Record<string, JsonSchema>> = {
  maxQueryBytes: { type: "number", minimum: 1 },
  maxResults: { type: "number", minimum: 1 },
  maxUrls: { type: "number", minimum: 1 },
  maxConcurrency: { type: "number", minimum: 1 },
  maxOutputBytes: { type: "number", minimum: 1 },
  maxStderrBytes: { type: "number", minimum: 1 },
  timeoutMs: { type: "number", minimum: 1 },
  maxEvalBytes: { type: "number", minimum: 1 },
};

const secretString: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  pattern: "^(env|keyring):",
  "x-prism-secret": true,
};

/**
 * The config schema. `backend` is deliberately not declared `required`: a required field with no
 * default would fail package conformance, so `setup` checks it and names the field instead.
 * `apiKey` (and `fetch.apiKey`) are ref-only secret fields; a literal fails validation.
 */
export const toolsWebConfigSchema: JsonSchema = {
  type: "object",
  properties: {
    backend: { type: "string", enum: ["brave", "exa", "firecrawl", "native", "obscura", "searxng", "tavily", "kagi"] },
    apiKey: secretString,
    fetch: {
      "x-prism-authority": true,
      type: "object",
      properties: {
        backend: { type: "string", enum: ["native", "firecrawl", "off"], default: "native" },
        apiKey: secretString,
        userAgent: { type: "string", minLength: 1, maxLength: 512 },
        maxChars: { type: "integer", minimum: 1 },
        maxBatchUrls: { type: "integer", minimum: 1 },
        batchConcurrency: { type: "integer", minimum: 1 },
        robots: { type: "string", enum: ["ignore", "respect"] },
        robotsTtlSeconds: { type: "integer", minimum: 1 },
        maxCrawlDelayMs: { type: "integer", minimum: 0 },
        // No `default` in here either: it would register `web_crawl` in every config that has `fetch`.
        crawl: {
          type: "object",
          properties: {
            maxPages: { type: "integer", minimum: 1 },
            maxDepth: { type: "integer", minimum: 0 },
            concurrency: { type: "integer", minimum: 1 },
          },
        },
        crawlTimeoutMs: { type: "integer", minimum: 1 },
        prompt: {
          type: "object",
          properties: {
            model: {
              anyOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: { provider: { type: "string" }, model: { type: "string" } },
                  required: ["provider", "model"],
                },
              ],
            },
            // No `default`: a nested default would materialize `fetch.prompt` and fail its required model.
            maxInputChars: { type: "integer", minimum: 1 },
            maxOutputTokens: { type: "integer", minimum: 1 },
          },
          required: ["model"],
        },
      },
    },
    obscura: {
      "x-prism-authority": true,
      type: "object",
      properties: {
        binary: { type: "string", minLength: 1, maxLength: 4096 },
        nativeTools: { type: "boolean", default: true },
        limits: { type: "object", properties: obscuraLimitProperties },
      },
    },
    searxng: {
      "x-prism-authority": true,
      examples: [{ origin: "http://localhost:8080" }],
      type: "object",
      properties: {
        origin: { type: "string", minLength: 1, maxLength: 4096 },
        allowLoopback: { type: "boolean" },
      },
      required: ["origin"],
    },
    egress: { ...egressPolicyConfigSchema, "x-prism-authority": true, examples: [{}] },
    cache: {
      type: "object",
      properties: {
        ttlSeconds: { type: "integer", minimum: 1 },
        searchTtlSeconds: { type: "integer", minimum: 1 },
        maxEntries: { type: "integer", minimum: 1 },
        maxBytes: { type: "integer", minimum: 1 },
      },
      required: ["ttlSeconds"],
    },
    extract: {
      type: "object",
      // Free-form JSON Schema: the kernel subset is checked in setup, naming `extract.schema`.
      properties: { schema: { type: "object", additionalProperties: true } },
      required: ["schema"],
    },
    limits: { type: "object", properties: limitProperties },
  },
};
