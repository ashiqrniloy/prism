import { assertSsrfAllowedUrl, type JsonObject, type JsonValue } from "@arnilo/prism";
import type { EgressPolicy } from "@arnilo/prism/net";
import { delay } from "@arnilo/prism/util";
import { assertEgress } from "./egress.js";
import { canonicalUrl, citation, object, providerFacts, text } from "./normalize.js";
import { truncateUtf8Bytes } from "./slice.js";
import { assertBoundedJson, boundedJson, createWebTransport, WebToolError } from "./transport.js";
import type {
  FirecrawlExtractOptions,
  FirecrawlFetchOptions,
  FirecrawlTargetPolicy,
  WebDocument,
  WebExtractAdapter,
  WebExtraction,
  WebFetchAdapter,
} from "./types.js";

const ORIGIN = "https://api.firecrawl.dev";
export function createFirecrawlFetch(options: FirecrawlFetchOptions): WebFetchAdapter {
  const transport = createWebTransport("firecrawl", ORIGIN, options);
  return {
    provider: "firecrawl",
    async fetch(input, call = {}) {
      return transport.run(call.signal, async (signal) => {
        const url = await target(input, options, signal);
        const response = await transport.json(
          "firecrawl",
          "api_key",
          new URL("/v2/scrape", ORIGIN),
          { method: "POST", body: JSON.stringify({ url: url.toString(), formats: ["markdown"] }) },
          signal,
          // A scrape is billed per page, but a 429 means it was refused, not billed: retry only that.
          { retry: "safe-post" },
        );
        const root = object(response.value),
          data = object(root.data),
          markdown = text(data.markdown);
        if (root.success !== true || markdown === undefined)
          throw new WebToolError("ERR_PRISM_WEB_RESPONSE", "Firecrawl scrape returned no Markdown");
        // A page over the fetch limit is kept up to it and flagged, never failed: the caller pages
        // through what was kept. `maxBytes` never lifts the limit, it only lowers it.
        const limit = Math.min(call.maxBytes ?? transport.limits.maxMarkdownBytes, transport.limits.maxMarkdownBytes);
        const sourceTruncated = Buffer.byteLength(markdown, "utf8") > limit;
        const providerMetadata = providerFacts(response.value, response.metadata),
          metadata = typeof data.metadata === "object" && data.metadata ? (data.metadata as Record<string, unknown>) : {};
        // Firecrawl follows redirects on its side: `metadata.url` is where it landed (`sourceURL` is
        // what was asked for), so that is the URL the egress policy and the citation must cover.
        const finalUrl = reportedUrl(text(metadata.url) ?? text(metadata.sourceURL) ?? url.toString(), options.egress);
        return boundedJson<WebDocument>(
          {
            ...citation("firecrawl", finalUrl),
            title: text(metadata.title),
            markdown: sourceTruncated ? truncateUtf8Bytes(markdown, limit) : markdown,
            ...(sourceTruncated ? { sourceTruncated: true } : {}),
            retrievedAt: new Date().toISOString(),
            metadata: providerMetadata,
            untrusted: true,
          },
          transport.limits.maxJsonDepth,
          transport.limits.maxJsonProperties,
          transport.limits.maxAggregateBytes,
        );
      });
    },
  };
}

export function createFirecrawlExtractor(options: FirecrawlExtractOptions): WebExtractAdapter {
  const transport = createWebTransport("firecrawl", ORIGIN, options);
  assertSchema(options.schema, transport.limits.maxSchemaBytes, transport.limits.maxJsonDepth, transport.limits.maxJsonProperties);
  return {
    provider: "firecrawl",
    async extract(inputs, call = {}) {
      return transport.run(call.signal, async (signal) => {
        if (!inputs.length || inputs.length > transport.limits.maxUrls)
          throw new WebToolError("ERR_PRISM_WEB_INPUT", "Firecrawl URL count is invalid");
        const urls: string[] = [];
        for (const input of inputs) urls.push((await target(input, options, signal)).toString());
        let response = await transport.json(
          "firecrawl",
          "api_key",
          new URL("/v2/extract", ORIGIN),
          // With an egress policy, ask for the pages the data came from so each can be checked.
          {
            method: "POST",
            body: JSON.stringify({ urls, schema: options.schema, ...(options.egress === undefined ? {} : { showSources: true }) }),
          },
          signal,
          // Creating an extract job is billed work: never submit it twice.
          { retry: "never" },
        );
        let root = object(response.value),
          metadata = providerFacts(response.value, response.metadata);
        if (root.data === undefined) {
          const id = text(root.id);
          if (!id || !/^[A-Za-z0-9_-]{1,256}$/u.test(id))
            throw new WebToolError("ERR_PRISM_WEB_RESPONSE", "Firecrawl extract returned no data or job id");
          for (let poll = 0; poll < transport.limits.maxPollingAttempts; poll++) {
            if (transport.limits.pollingDelayMs) await (options.sleep ?? delay)(transport.limits.pollingDelayMs, signal);
            // Polling a job by id is a GET: safe to retry.
            response = await transport.json("firecrawl", "api_key", new URL(`/v2/extract/${id}`, ORIGIN), { method: "GET" }, signal, {
              retry: "idempotent",
            });
            root = object(response.value);
            metadata = providerFacts(response.value, response.metadata) ?? metadata;
            if (root.status === "failed") throw new WebToolError("ERR_PRISM_WEB_RESPONSE", "Firecrawl extraction failed");
            if (root.data !== undefined || root.status === "completed") break;
          }
        }
        if (root.data === undefined) throw new WebToolError("ERR_PRISM_WEB_LIMIT", "Firecrawl extraction polling limit reached");
        if (options.egress !== undefined) assertSources(root.sources, options.egress);
        assertBoundedJson(root.data, transport.limits.maxJsonDepth, transport.limits.maxJsonProperties, transport.limits.maxExtractBytes);
        let checked: ReturnType<typeof options.validator.validate>;
        try {
          checked = options.validator.validate(options.schema, root.data);
        } catch {
          throw new WebToolError("ERR_PRISM_WEB_SCHEMA", "Firecrawl extraction validation failed");
        }
        if (!checked.ok) throw new WebToolError("ERR_PRISM_WEB_SCHEMA", "Firecrawl extraction did not match host schema");
        return boundedJson<WebExtraction>(
          { provider: "firecrawl", urls, data: root.data as JsonValue, retrievedAt: new Date().toISOString(), metadata, untrusted: true },
          transport.limits.maxJsonDepth,
          transport.limits.maxJsonProperties,
          transport.limits.maxAggregateBytes,
        );
      });
    },
  };
}

/** A URL Firecrawl reports back, canonical and permitted by the host's egress policy. */
function reportedUrl(url: string, egress: EgressPolicy | undefined): string {
  const canonical = canonicalUrl(url);
  assertEgress(egress, canonical);
  return canonical;
}

/**
 * Every source URL an extract reports must pass the egress policy. The shape of `sources` is not
 * pinned by Firecrawl (a list, or lists keyed by field), so every string in it is a URL to check;
 * no source at all fails closed, since the policy then covers nothing Firecrawl actually read.
 */
function assertSources(sources: unknown, egress: EgressPolicy): void {
  let seen = 0;
  const stack: unknown[] = [sources];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string") {
      reportedUrl(value, egress);
      seen++;
    } else if (value && typeof value === "object") stack.push(...Object.values(value));
  }
  if (seen === 0)
    throw new WebToolError(
      "ERR_PRISM_WEB_DOMAIN",
      "Firecrawl extract reported no source URLs, so the host egress policy cannot be checked",
    );
}

async function target(input: string, policy: FirecrawlTargetPolicy, signal: AbortSignal): Promise<URL> {
  assertSsrfAllowedUrl(input, policy.egress?.ssrf());
  const url = new URL(input);
  await policy.validateUrl?.(url, signal);
  return url;
}
function assertSchema(schema: JsonObject, bytes: number, depth: number, properties: number): void {
  assertBoundedJson(schema, depth, properties, bytes);
  const stack: unknown[] = [schema];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && (typeof child !== "string" || !child.startsWith("#")))
        throw new WebToolError("ERR_PRISM_WEB_SCHEMA", "Remote JSON Schema references are not allowed");
      stack.push(child);
    }
  }
}
