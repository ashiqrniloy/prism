/**
 * The keyless `native` fetch backend: `pinnedFetch`'s DNS pinning and SSRF gate, with redirects
 * followed by hand so every hop is checked again.
 *
 * `pinnedFetch` itself refuses 3xx responses, so the loop here reuses its pieces instead: validate
 * the URL, resolve and pin one address, request it, and repeat for `Location`. A hop to a private
 * address, a loopback, a plaintext `http:` URL, or a non-http(s) scheme fails before any socket is
 * opened. HTML becomes Markdown in a worker through `./convert.ts` (deep or huge pages, and slow ones, become plain text); text, JSON,
 * and XML pass through. A final answer that is not 2xx fails with `ERR_PRISM_WEB_HTTP_STATUS`; a gzip,
 * deflate or br body is decoded as a stream under `maxResponseBytes` (counted on decoded bytes), and any
 * other `content-encoding` fails with `ERR_PRISM_WEB_CONTENT_ENCODING`.
 */
import { Readable, type Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from "node:zlib";
import { assertSsrfAllowedUrl, MediaContentError, type MediaHostnameResolver, type SsrfPolicy } from "@arnilo/prism";
import { defaultResolver, requestPinned, resolvePinnedAddress } from "@arnilo/prism/net";
import type { DomainPolicy } from "../domains.js";
import { concatBytes, readBoundedBytes } from "../io.js";
import { resolveWebLimits } from "../limits.js";
import { citation } from "../normalize.js";
import { truncateUtf8Bytes } from "../slice.js";
import { WebToolError } from "../transport.js";
import type { ResolvedWebLimits, WebDocument, WebFetchAdapter, WebLimits } from "../types.js";
import { createHtmlConverter, decodeBody, type HtmlConverter } from "./convert.js";

export {
  type ConversionReason,
  createHtmlConverter,
  type HtmlConversion,
  type HtmlConversionLimits,
  type HtmlConverter,
} from "./convert.js";

export const DEFAULT_MAX_REDIRECTS = 5;
/** One pinned, redirect-free request. Injected in tests; the default is the kernel's primitive. */
export type NativeFetchRequest = (url: URL, init: RequestInit) => Promise<Response>;

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "application/json", "application/xml", "text/xml"]);
const JSON_PRETTY_BYTES = 1024 * 1024;
/** The encodings `readBody` decodes; sent as `accept-encoding` so a server can pick one. */
const ACCEPT_ENCODING = "gzip, deflate, br";
type BodyEncoding = "gzip" | "deflate" | "br";

export interface NativeFetchOptions {
  /** Sent as `user-agent` on every request. The package passes its own name and version. */
  readonly userAgent: string;
  /** Redirects followed before `ERR_PRISM_WEB_REDIRECT`; default 5, hard maximum 10. */
  readonly maxRedirects?: number;
  readonly limits?: WebLimits;
  readonly ssrf?: SsrfPolicy;
  /** Custom DNS resolver, as `pinnedFetch` takes; defaults to `node:dns/promises`. */
  readonly resolver?: MediaHostnameResolver;
  /** Replaces the pinned request in tests; the SSRF gate still runs on the URL. */
  readonly request?: NativeFetchRequest;
  /** Host domain policy; the first URL and every redirect hop must be permitted. */
  readonly domains?: DomainPolicy;
  /** HTML conversion workers; the package shares one and closes it on dispose. Default: a converter of this adapter's own (idle workers exit after 30 s). */
  readonly converter?: HtmlConverter;
}

export function createNativeFetch(options: NativeFetchOptions): WebFetchAdapter {
  if (typeof options.userAgent !== "string" || options.userAgent.length === 0)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "native fetch needs a userAgent");
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "maxRedirects must be a non-negative integer");
  const limits = resolveWebLimits(options.limits);
  const request = options.request ?? pinnedRequest(options, limits);
  const converter = options.converter ?? createHtmlConverter(limits);
  return {
    provider: "native",
    async fetch(input, call = {}) {
      const headers = {
        "user-agent": options.userAgent,
        accept: "text/html, text/markdown;q=0.9, text/plain;q=0.8, */*;q=0.1",
        "accept-encoding": ACCEPT_ENCODING,
      };
      const signal = AbortSignal.any([...(call.signal === undefined ? [] : [call.signal]), AbortSignal.timeout(limits.timeoutMs)]);
      try {
        const { response, url, redirects } = await follow(input, request, {
          ssrf: options.ssrf,
          maxRedirects,
          signal,
          headers,
          ...(options.domains === undefined ? {} : { domains: options.domains }),
        });
        if (response.status < 200 || response.status >= 300) {
          await response.body?.cancel().catch(() => undefined);
          // Status and origin only: the error page's text never reaches the message.
          throw new WebToolError("ERR_PRISM_WEB_HTTP_STATUS", `native fetch got HTTP ${response.status} from ${url.origin}`);
        }
        const body = await readBody(response, limits.maxResponseBytes, signal);
        const header = response.headers.get("content-type");
        const type = header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        let markdown: string;
        let title: string | undefined;
        let conversion: Pick<WebDocument, "conversion" | "conversionReason"> = {};
        if (HTML_TYPES.has(type)) {
          const converted = await converter.convert(decodeBody(body, header), url.toString(), signal);
          markdown = converted.markdown;
          title = converted.title;
          conversion = {
            conversion: converted.conversion,
            ...(converted.conversionReason === undefined ? {} : { conversionReason: converted.conversionReason }),
          };
        } else if (TEXT_TYPES.has(type)) {
          markdown = decodeBody(body, header);
          if (type === "application/json" && body.byteLength <= JSON_PRETTY_BYTES) markdown = prettyJson(markdown);
        } else {
          throw new WebToolError("ERR_PRISM_WEB_CONTENT_TYPE", `native fetch does not read ${type || "an unstated content type"}`);
        }
        // `maxBytes` never lifts the limit, it only lowers it; an over-long page is cut and flagged.
        const limit = Math.min(call.maxBytes ?? limits.maxMarkdownBytes, limits.maxMarkdownBytes);
        const sourceTruncated = Buffer.byteLength(markdown, "utf8") > limit;
        return {
          ...citation("native", url.toString()),
          ...(title === undefined ? {} : { title }),
          markdown: sourceTruncated ? truncateUtf8Bytes(markdown, limit) : markdown,
          ...(sourceTruncated ? { sourceTruncated: true } : {}),
          ...conversion,
          ...(redirects.length === 0 ? {} : { redirects }),
          status: response.status,
          retrievedAt: new Date().toISOString(),
          untrusted: true,
        };
      } catch (error) {
        if (error instanceof WebToolError) throw error;
        if (signal.aborted)
          throw new WebToolError("ERR_PRISM_WEB_ABORTED", call.signal?.aborted === true ? "web fetch aborted" : "web fetch timed out");
        if (error instanceof MediaContentError) throw translate(error);
        throw new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** The default request: one DNS resolve, every candidate checked, the socket pinned to one address. */
function pinnedRequest(options: NativeFetchOptions, limits: ResolvedWebLimits): NativeFetchRequest {
  const resolver = options.resolver ?? defaultResolver;
  return async (url, init) => {
    const address = await resolvePinnedAddress(url, resolver, init.signal, false, options.ssrf, "Web fetch");
    const response = await requestPinned(url, address, init, "Web fetch");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limits.maxResponseBytes) {
      await response.body?.cancel();
      throw new WebToolError("ERR_PRISM_WEB_LIMIT", `web response exceeds ${limits.maxResponseBytes} bytes`);
    }
    return response;
  };
}

interface FollowOptions {
  readonly ssrf: SsrfPolicy | undefined;
  readonly maxRedirects: number;
  readonly signal: AbortSignal;
  readonly headers: Record<string, string>;
  readonly domains?: DomainPolicy;
}

/** At most `maxRedirects` hops, each target resolved against the current URL and gated again. */
async function follow(
  input: string,
  request: NativeFetchRequest,
  options: FollowOptions,
): Promise<{ response: Response; url: URL; redirects: readonly string[] }> {
  const start = parseTarget(input);
  if (start === undefined) throw new WebToolError("ERR_PRISM_WEB_INPUT", "url must be an absolute http(s) URL");
  let url: URL = start;
  const seen = new Set<string>([url.toString()]);
  const redirects: string[] = [];
  for (;;) {
    // Host policy first: a redirect is a new target and is gated exactly like the first URL.
    options.domains?.assert(url.toString());
    assertPublicTarget(url, options.ssrf);
    const response = await request(url, { headers: options.headers, signal: options.signal, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return { response, url, redirects };
    await response.body?.cancel();
    const location = response.headers.get("location");
    const next: URL | undefined = location === null ? undefined : parseTarget(location, url);
    if (next === undefined)
      throw new WebToolError("ERR_PRISM_WEB_REDIRECT", `native fetch got status ${response.status} without a usable Location`);
    if (redirects.length >= options.maxRedirects)
      throw new WebToolError("ERR_PRISM_WEB_REDIRECT", `native fetch stopped after ${options.maxRedirects} redirects`);
    if (seen.has(next.toString())) throw new WebToolError("ERR_PRISM_WEB_REDIRECT", "native fetch redirect loop");
    seen.add(next.toString());
    redirects.push(next.toString());
    url = next;
  }
}

/** https only (no loopback option here), no embedded credentials, and a public address. */
function assertPublicTarget(url: URL, ssrf: SsrfPolicy | undefined): void {
  if (url.protocol !== "https:") throw new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch requires https: (got ${url.protocol})`);
  if (url.username || url.password) throw new WebToolError("ERR_PRISM_WEB_INPUT", "url must not embed credentials");
  url.hash = "";
  try {
    assertSsrfAllowedUrl(url.toString(), ssrf);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch refused ${url.hostname}: ${reason}`);
  }
}

function parseTarget(input: string, base?: URL): URL | undefined {
  let url: URL;
  try {
    url = base === undefined ? new URL(input) : new URL(input, base);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
}

/** Reads at most `maxBytes` decoded bytes; a larger body fails instead of filling memory. */
async function readBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const encoding = bodyEncoding(response.headers.get("content-encoding"));
  if (response.body === null) return new Uint8Array();
  if (encoding !== undefined) {
    // The status and headers were read; refuse before reading any body bytes.
    if (encoding === "refused") {
      await response.body.cancel().catch(() => undefined);
      throw new WebToolError("ERR_PRISM_WEB_CONTENT_ENCODING", "native fetch cannot decode this content-encoding");
    }
    return readDecoded(response.body, encoding, maxBytes, signal);
  }
  return readBoundedBytes(response.body, maxBytes, signal);
}

/** `undefined` for identity (or no header); `"refused"` for anything not decoded here, including stacked encodings. */
function bodyEncoding(header: string | null): BodyEncoding | "refused" | undefined {
  const value = header?.trim().toLowerCase() ?? "";
  if (value === "" || value === "identity") return undefined;
  if (value === "gzip" || value === "x-gzip") return "gzip";
  if (value === "deflate" || value === "br") return value;
  return "refused";
}

/**
 * Streams the body through `node:zlib`; the cap counts decoded bytes, so a decompression bomb stops at
 * `maxBytes` like a large page. Iteration pulls one chunk at a time, so zlib never runs ahead of the cap.
 */
async function readDecoded(
  body: ReadableStream<Uint8Array>,
  encoding: BodyEncoding,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const input = Readable.fromWeb(body as NodeReadableStream<Uint8Array>);
  let decoder: Transform | undefined;
  let inputError: unknown;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    decoder = await createDecoder(input, encoding);
    if (decoder === undefined) return new Uint8Array();
    const active = decoder;
    input.on("error", (error) => {
      inputError = error;
      active.destroy(error);
    });
    input.pipe(active);
    for await (const chunk of active as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      total += chunk.byteLength;
      if (total > maxBytes) throw new WebToolError("ERR_PRISM_WEB_LIMIT", `web response exceeds ${maxBytes} bytes`);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof WebToolError || signal.aborted) throw error;
    if (inputError !== undefined) throw inputError;
    throw new WebToolError("ERR_PRISM_WEB_CONTENT_ENCODING", `native fetch could not decode the ${encoding} body`);
  } finally {
    decoder?.destroy();
    input.destroy();
  }
  return concatBytes(chunks, total);
}

/**
 * Peeks the first chunk: an empty body has nothing to decode (`undefined`). `deflate` is the zlib format
 * (RFC 9110), but some servers send raw DEFLATE; the first byte tells them apart (a zlib header has
 * compression method 8 in its low nibble).
 */
async function createDecoder(input: Readable, encoding: BodyEncoding): Promise<Transform | undefined> {
  const first = await new Promise<Buffer | null>((resolve, reject) => {
    const onReadable = () => {
      cleanup();
      const chunk = input.read() as Buffer | null;
      if (chunk !== null) input.unshift(chunk);
      resolve(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      input.off("readable", onReadable);
      input.off("end", onEnd);
      input.off("error", onError);
    };
    input.once("readable", onReadable);
    input.once("end", onEnd);
    input.once("error", onError);
  });
  if (first === null || first.byteLength === 0) return undefined;
  if (encoding === "gzip") return createGunzip();
  if (encoding === "br") return createBrotliDecompress();
  return (first[0]! & 0x0f) === 8 ? createInflate() : createInflateRaw();
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function translate(error: MediaContentError): WebToolError {
  if (error.code === "redirect") return new WebToolError("ERR_PRISM_WEB_REDIRECT", "native fetch redirects are followed by the caller");
  return new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch failed: ${error.message}`);
}
