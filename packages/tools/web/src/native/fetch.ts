/**
 * The keyless `native` fetch backend: `pinnedFetch`'s DNS pinning and SSRF gate, with redirects
 * followed by hand so every hop is checked again.
 *
 * `pinnedFetch` itself refuses 3xx responses, so the loop here reuses its pieces instead: validate
 * the URL, resolve and pin one address, request it, and repeat for `Location`. A hop to a private
 * address, a loopback or plaintext `http:` URL (unless the egress policy allows loopback), or a
 * non-http(s) scheme fails before any socket is opened. HTML becomes Markdown in a worker through `./convert.ts` (deep or huge pages, and slow ones, become plain text), PDF
 * becomes text per page through `./pdf.ts`, and any other text passes through, fenced when it is code
 * (`./content-type.ts`). A final answer that is not 2xx fails with `ERR_PRISM_WEB_HTTP_STATUS`; a gzip,
 * deflate or br body is decoded as a stream under `maxResponseBytes` (counted on decoded bytes), and any
 * other `content-encoding` fails with `ERR_PRISM_WEB_CONTENT_ENCODING`. A page read before can be checked with a
 * conditional request (`./validators.ts`), which a server answers with 304 and no body when nothing changed.
 *
 * With a robots store (`../robots.ts`) every hop must also be allowed by the robots.txt of its origin, and waits for its turn
 * under `Crawl-delay`, before it is requested. robots.txt itself and sitemaps are read on the same path.
 */
import { Readable, type Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from "node:zlib";
import { assertSsrfAllowedUrl, MediaContentError, type MediaHostnameResolver, type ToolExecutionContext } from "@arnilo/prism";
import {
  defaultResolver,
  type EgressPolicy,
  isLoopbackHostname,
  type PinnedProxy,
  type ProxyConfig,
  requestPinned,
  resolvePinnedAddress,
  resolvePinnedProxy,
} from "@arnilo/prism/net";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { assertEgress } from "../egress.js";
import { bodyEvidence, documentReport } from "../egress-audit.js";
import { concatBytes, readBoundedBytes } from "../io.js";
import { resolveWebLimits } from "../limits.js";
import { citation } from "../normalize.js";
import { ROBOTS_ERROR, ROBOTS_MAX_BYTES, type RobotsLoader, type RobotsStore } from "../robots.js";
import { truncateUtf8Bytes } from "../slice.js";
import { WebToolError } from "../transport.js";
import type {
  ResolvedWebLimits,
  WebDocument,
  WebEgressReport,
  WebFetchAdapter,
  WebFetchOptions,
  WebLimits,
  WebValidators,
} from "../types.js";
import { classifyContentType, codeLanguage, fenceText, isJsonType, sniffContent } from "./content-type.js";
import { createHtmlConverter, decodeBody, decodeText, type HtmlConverter, type PageLinkReader } from "./convert.js";
import { createPdfReader, type PdfReader } from "./pdf.js";
import { conditionalHeaders, validatorsOf } from "./validators.js";

export {
  type ConversionReason,
  createHtmlConverter,
  type HtmlConversion,
  type HtmlConversionLimits,
  type HtmlConverter,
} from "./convert.js";
export type { PdfReader, PdfText } from "./pdf.js";

export const DEFAULT_MAX_REDIRECTS = 5;
/** One pinned, redirect-free request. Injected in tests; the default is the kernel's primitive. */
export type NativeFetchRequest = (url: URL, init: RequestInit) => Promise<Response>;

/** What this backend reads, HTML and Markdown first. */
const ACCEPT = [
  "text/html",
  "text/markdown;q=0.9",
  "text/plain;q=0.8",
  "application/json;q=0.7",
  "application/xml;q=0.7",
  "application/yaml;q=0.7",
  "application/javascript;q=0.6",
  "text/*;q=0.6",
  "application/pdf;q=0.5",
  "*/*;q=0.1",
].join(", ");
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
  /** Custom DNS resolver, as `pinnedFetch` takes; defaults to `node:dns/promises`. */
  readonly resolver?: MediaHostnameResolver;
  /** Replaces the pinned request, and with it the proxy, in tests; the URL checks still run. */
  readonly request?: NativeFetchRequest;
  /**
   * Host egress policy: checked on the first URL and every redirect hop, applied to every resolved address, and the source
   * of the caller's proxy. Without it any public `https:` address is allowed and no proxy is used.
   */
  readonly egress?: EgressPolicy;
  /** Resolves the `auth` ref of the caller's proxy to `user:password`. Required when a configured proxy has `auth`. */
  readonly proxyCredential?: (ref: string, caller?: ToolExecutionContext) => Promise<string | undefined>;
  /** HTML conversion workers; the package shares one and closes it on dispose. Default: a converter of this adapter's own (idle workers exit after 30 s). */
  readonly converter?: HtmlConverter;
  /** Reads PDF text; the package shares one and closes it on dispose. Default: a reader of this adapter's own over the optional `pdf-parse` peer. */
  readonly pdfReader?: PdfReader;
}

/** Refuses a hop by throwing; asked for the first URL and every redirect target before anything else happens to it. */
export type HopGate = (url: URL) => void;

/** What the package adds to a native fetch. Not part of the public options. */
export interface NativeInternals {
  /** Honour robots.txt and `Crawl-delay`. Absent: robots.txt is never read. */
  readonly robots?: RobotsStore;
  readonly gate?: HopGate;
  /** Reads the links of HTML pages, which are then kept on the document for `web_crawl`. */
  readonly links?: PageLinkReader;
}

/** What turns a body into Markdown. */
interface Readers {
  readonly converter: HtmlConverter;
  readonly pdfReader: PdfReader;
  readonly links: PageLinkReader | undefined;
}

export function createNativeFetch(options: NativeFetchOptions): WebFetchAdapter {
  return createNativeFetcher(options, {});
}

export function createNativeFetcher(options: NativeFetchOptions, internals: NativeInternals): WebFetchAdapter {
  if (typeof options.userAgent !== "string" || options.userAgent.length === 0)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "native fetch needs a userAgent");
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0)
    throw new WebToolError("ERR_PRISM_WEB_INPUT", "maxRedirects must be a non-negative integer");
  const limits = resolveWebLimits(options.limits);
  const readers: Readers = {
    converter: options.converter ?? createHtmlConverter(limits),
    pdfReader: options.pdfReader ?? createPdfReader(limits),
    links: internals.links,
  };
  const headers = requestHeaders(options, ACCEPT);
  /** One fetch, conditional when `validators` are given; `undefined` when their URL answered 304. */
  const read = async (input: string, call: WebFetchOptions, validators?: WebValidators): Promise<WebDocument | undefined> => {
    const signal = withTimeout(call.signal, limits.timeoutMs);
    const request = options.request ?? pinnedRequest(options, limits.maxResponseBytes, call.caller);
    const hops: Hops = { redirects: [] };
    let page: WebDocument | undefined;
    try {
      const admit = admission(internals, limits, signal, call);
      const answer = await follow(input, request, { egress: options.egress, maxRedirects, signal, headers, validators, admit }, hops);
      page = answer.notModified ? undefined : await readPage(answer, limits, readers, signal, call.maxBytes);
    } catch (error) {
      throw reportFailure(webError(error, signal, call.signal), input, hops, call);
    }
    call.onEgress?.(page === undefined ? { ...hopReport(input, hops), revalidated: true } : documentReport(input, page));
    return page;
  };
  return {
    provider: "native",
    async fetch(input, call = {}) {
      const page = await read(input, call);
      // Without validators no hop is conditional, so `follow` refuses a 304 itself.
      if (page === undefined) throw new WebToolError("ERR_PRISM_WEB_REDIRECT", "native fetch got status 304 for an unconditional request");
      return page;
    },
    revalidate: async (input, validators, call = {}) => (await read(input, call, validators)) ?? "not_modified",
  };
}

/** The body of `url` as text, or `undefined` when the site has no such file (404, 410). */
export type NativeTextReader = (
  url: string,
  call: Pick<WebFetchOptions, "signal" | "caller" | "onEgress"> & { readonly maxBytes: number },
) => Promise<string | undefined>;

/** Reads a file for the package itself, such as a sitemap, with every check of a page fetch. Its text is never shown to a model. */
export function createTextReader(options: NativeFetchOptions, internals: NativeInternals): NativeTextReader {
  const limits = resolveWebLimits(options.limits);
  return async (input, call) => {
    const signal = withTimeout(call.signal, limits.timeoutMs);
    const request = options.request ?? pinnedRequest(options, call.maxBytes, call.caller);
    const hops: Hops = { redirects: [] };
    try {
      const admit = admission(internals, limits, signal, call);
      const answer = await follow(
        input,
        request,
        {
          egress: options.egress,
          maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
          signal,
          headers: requestHeaders(options, "application/xml, text/xml;q=0.9, */*;q=0.1"),
          admit,
        },
        hops,
      );
      if (answer.response.status === 404 || answer.response.status === 410) {
        await answer.response.body?.cancel().catch(ignore("cancelling the body of a missing file is best effort"));
        call.onEgress?.(hopReport(input, hops));
        return undefined;
      }
      const { bytes, type } = await readAnswer(answer, call.maxBytes, signal);
      call.onEgress?.({ ...hopReport(input, hops), ...bodyEvidence("native", input, bytes, type) });
      return new TextDecoder().decode(bytes);
    } catch (error) {
      throw reportFailure(webError(error, signal, call.signal), input, hops, call);
    }
  };
}

/** Redirects of a robots.txt that are followed, all within its site. */
const ROBOTS_MAX_REDIRECTS = 2;
const ROBOTS_TIMEOUT_MS = 10_000;

/**
 * Reads robots.txt for the store in `../robots.ts`: the same pinned, egress-checked requests as a page, and nothing of it
 * but its rules goes further. It gets at most half of `timeoutMs`, so that the page behind it can still be read.
 */
export function robotsLoader(options: NativeFetchOptions): RobotsLoader {
  const { timeoutMs } = resolveWebLimits(options.limits);
  const headers = requestHeaders(options, "text/plain, */*;q=0.1");
  return async (origin, call) => {
    const input = `${origin}/robots.txt`;
    const signal = withTimeout(call.signal, Math.min(ROBOTS_TIMEOUT_MS, Math.ceil(timeoutMs / 2)));
    // A longer file is cut, not refused, so its declared length does not matter.
    const request = options.request ?? pinnedRequest(options, Number.POSITIVE_INFINITY, call.caller);
    const hops: Hops = { redirects: [] };
    const report = (facts: Partial<WebEgressReport>) => call.onEgress?.({ ...hopReport(input, hops), ...facts });
    try {
      const admit = async (url: URL) => assertSameSite(url, input);
      const { response } = await follow(
        input,
        request,
        { egress: options.egress, maxRedirects: ROBOTS_MAX_REDIRECTS, signal, headers, admit },
        hops,
      );
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(ignore("cancelling a non-2xx robots.txt body is best effort"));
        report({});
        return response.status < 500 ? { text: undefined } : { unavailable: `HTTP ${response.status}` };
      }
      const bytes = await readBody(response, ROBOTS_MAX_BYTES, signal, true);
      report(bodyEvidence("native", input, bytes));
      return { text: wholeLines(bytes) };
    } catch (error) {
      call.signal.throwIfAborted();
      const { code } = webError(error, signal, undefined);
      report({ error: code });
      return { unavailable: signal.aborted ? "timed out" : code };
    }
  };
}

/** The same host, with or without `www.`; the scheme may differ, since a plain `http:` hop is refused anyway. */
function assertSameSite(url: URL, input: string): void {
  const start = new URL(input);
  const site = ({ hostname, port }: URL) => `${hostname.replace(/^www\./u, "")}:${port}`;
  if (site(url) !== site(start)) throw new WebToolError("ERR_PRISM_WEB_REDIRECT", "robots.txt redirects to another site");
}

/** A cut file ends in the middle of a line, which would then mean something else, so that line is dropped. */
function wholeLines(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  return bytes.byteLength < ROBOTS_MAX_BYTES ? text : text.slice(0, Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1);
}

function requestHeaders({ userAgent }: NativeFetchOptions, accept: string): Record<string, string> {
  return { "user-agent": userAgent, accept, "accept-encoding": ACCEPT_ENCODING };
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(ms)]);
}

/** What a hop must pass before it is requested, or `undefined` when there is nothing to ask. */
function admission(
  { gate, robots }: NativeInternals,
  limits: ResolvedWebLimits,
  signal: AbortSignal,
  { caller, onEgress }: Pick<WebFetchOptions, "caller" | "onEgress">,
): FollowOptions["admit"] {
  if (gate === undefined && robots === undefined) return undefined;
  const deadline = performance.now() + limits.timeoutMs;
  return async (url) => {
    gate?.(url);
    await robots?.admit(url, { signal, caller, onEgress }, () => deadline - performance.now());
  };
}

/** The error, after its audit entry. A first URL that was refused before any request is recorded by the caller. */
function reportFailure(failure: WebToolError, input: string, hops: Hops, call: Pick<WebFetchOptions, "onEgress">): WebToolError {
  // A robots refusal can follow the report of its robots.txt, which would otherwise be the only entry of the fetch.
  if (hops.requested !== undefined || failure.code === ROBOTS_ERROR) call.onEgress?.({ ...hopReport(input, hops), error: failure.code });
  return failure;
}

/** What the hops of a fetch say about it when there is no page to report. */
function hopReport(input: string, hops: Hops): WebEgressReport {
  return {
    url: input,
    ...(hops.requested === undefined ? {} : { finalUrl: hops.requested }),
    redirects: hops.redirects,
    ...(hops.status === undefined ? {} : { status: hops.status }),
  };
}

/** The final answer as a document: read with `readAnswer`, then presented as Markdown. */
async function readPage(
  answer: Answer,
  limits: ResolvedWebLimits,
  readers: Readers,
  signal: AbortSignal,
  maxBytes: number | undefined,
): Promise<WebDocument> {
  const body = await readAnswer(answer, limits.maxResponseBytes, signal);
  const url = answer.url.toString();
  // `maxBytes` never lifts the limit, it only lowers it; an over-long page is cut and flagged.
  const limit = Math.min(maxBytes ?? limits.maxMarkdownBytes, limits.maxMarkdownBytes);
  const presented = await present(body, url, limit, readers, signal);
  // A 304 would keep a page that was only read in part for as long as the site does not change it.
  const validators = isMakeshift(presented) ? undefined : validatorsOf(answer.url, answer.response.headers);
  return {
    ...citation("native", url),
    ...presented,
    ...(answer.redirects.length === 0 ? {} : { redirects: answer.redirects }),
    status: answer.response.status,
    evidence: bodyEvidence("native", url, body.bytes, body.type),
    ...(validators === undefined ? {} : { validators }),
    retrievedAt: new Date().toISOString(),
    untrusted: true,
  };
}

/** The worker failed or ran out of time, for the text or for the links. The next try can go better, unlike with a page that is too deep. */
function isMakeshift({ conversionReason, links }: Presented): boolean {
  return conversionReason === "timeout" || conversionReason === "worker_error" || (links?.truncated === true && links.urls.length === 0);
}

/** A body as the server sent it, content decoding undone. */
interface AnswerBody {
  readonly bytes: Uint8Array;
  /** The `content-type` header, for its charset. */
  readonly header: string | null;
  /** The type in lower case without parameters; empty when the server stated none. */
  readonly type: string;
}

/** 2xx only, and at most `maxBytes`. A type that is never read is refused before its body is downloaded. */
async function readAnswer({ response, url }: Answer, maxBytes: number, signal: AbortSignal): Promise<AnswerBody> {
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(ignore("cancelling a non-2xx body is best effort; the status error is thrown"));
    // Status and origin only: the error page's text never reaches the message.
    throw new WebToolError("ERR_PRISM_WEB_HTTP_STATUS", `native fetch got HTTP ${response.status} from ${url.origin}`);
  }
  const header = response.headers.get("content-type");
  const type = header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type !== "" && classifyContentType(type) === "refused") {
    await response.body?.cancel().catch(ignore("cancelling a refused body is best effort; the type error is thrown"));
    throw refusedType(type);
  }
  return { bytes: await readBody(response, maxBytes, signal), header, type };
}

type Presented = Pick<WebDocument, "markdown" | "title" | "sourceTruncated" | "conversion" | "conversionReason" | "links">;

/** The body as Markdown of at most `limit` bytes. */
async function present(body: AnswerBody, url: string, limit: number, readers: Readers, signal: AbortSignal): Promise<Presented> {
  switch (body.type === "" ? sniffContent(body.bytes) : classifyContentType(body.type)) {
    case "html": {
      const html = decodeBody(body.bytes, body.header);
      const { markdown, ...facts } = await readers.converter.convert(html, url, signal);
      const links = await readers.links?.(html, url, signal);
      return { ...bounded(markdown, limit), ...facts, ...(links === undefined ? {} : { links }) };
    }
    case "pdf": {
      const { markdown, title, truncated } = await readers.pdfReader.read(body.bytes, { maxTextBytes: limit, signal });
      return { ...bounded(markdown, limit, truncated), ...(title === undefined ? {} : { title }) };
    }
    case "text":
      return presentText(body, limit);
    case "refused":
      throw refusedType(body.type);
  }
}

/** Code-like text is one fenced block, closed within the limit; other text is shown as it is. */
function presentText({ bytes, header, type }: AnswerBody, limit: number): Presented {
  const text = decodeText(bytes, header);
  const language = codeLanguage(type);
  if (language === undefined) return bounded(text, limit);
  const code = isJsonType(type) && bytes.byteLength <= JSON_PRETTY_BYTES ? prettyJson(text) : text;
  const { markdown, truncated } = fenceText(code, language, limit);
  return { markdown, ...(truncated ? { sourceTruncated: true } : {}) };
}

function bounded(markdown: string, limit: number, alreadyCut = false): Pick<WebDocument, "markdown" | "sourceTruncated"> {
  const over = Buffer.byteLength(markdown, "utf8") > limit;
  return { markdown: over ? truncateUtf8Bytes(markdown, limit) : markdown, ...(over || alreadyCut ? { sourceTruncated: true } : {}) };
}

function refusedType(type: string): WebToolError {
  return new WebToolError("ERR_PRISM_WEB_CONTENT_TYPE", `native fetch does not read ${type || "an unstated content type"}`);
}

/**
 * The default request: one DNS resolve, every candidate checked, the socket pinned to one address. With a proxy for the
 * caller's tenant it goes through a `CONNECT` tunnel to that same address.
 */
function pinnedRequest(options: NativeFetchOptions, maxBytes: number, caller: ToolExecutionContext | undefined): NativeFetchRequest {
  const resolver = options.resolver ?? defaultResolver;
  const { egress } = options;
  const configured = egress?.proxyFor(caller?.session?.ownership);
  // Resolved at the first request that passed the policy, then used for every hop of this fetch.
  let proxy: Promise<PinnedProxy> | undefined;
  return async (url, init) => {
    const address = await resolvePinnedAddress(url, resolver, init.signal, egress?.allowLoopback === true, egress?.ssrf(), "Web fetch");
    if (configured !== undefined) proxy ??= openProxy(configured, options, caller, init.signal);
    const response = await requestPinned(url, address, init, "Web fetch", proxy === undefined ? {} : { proxy: await proxy });
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new WebToolError("ERR_PRISM_WEB_LIMIT", `web response exceeds ${maxBytes} bytes`);
    }
    return response;
  };
}

/** The credential is resolved for each fetch, with the tool call as the caller. An unresolved one fails the fetch. */
async function openProxy(
  proxy: ProxyConfig,
  options: NativeFetchOptions,
  caller: ToolExecutionContext | undefined,
  signal: AbortSignal | null | undefined,
): Promise<PinnedProxy> {
  const credential = proxy.auth === undefined ? undefined : await options.proxyCredential?.(proxy.auth, caller);
  return resolvePinnedProxy(proxy, {
    signal,
    ...(credential === undefined ? {} : { credential }),
    ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
  });
}

interface FollowOptions {
  readonly egress: EgressPolicy | undefined;
  readonly maxRedirects: number;
  readonly signal: AbortSignal;
  readonly headers: Record<string, string>;
  /** Of the page that is being checked; sent only on the hop whose URL they came from. */
  readonly validators?: WebValidators | undefined;
  /** Asked for every hop that passed the URL checks, before it is requested. */
  readonly admit?: ((url: URL) => Promise<void>) | undefined;
}

interface Answer {
  readonly response: Response;
  readonly url: URL;
  readonly redirects: readonly string[];
  /** The hop was conditional and the server answered 304. */
  readonly notModified: boolean;
}

/** How far a fetch got, kept outside `follow` so that a failed one can be reported. */
interface Hops {
  /** The last URL that was requested. */
  requested?: string;
  /** The status of its answer. */
  status?: number;
  readonly redirects: string[];
}

/** At most `maxRedirects` hops, each target resolved against the current URL and gated again. */
async function follow(input: string, request: NativeFetchRequest, options: FollowOptions, hops: Hops): Promise<Answer> {
  const start = parseTarget(input);
  if (start === undefined) throw new WebToolError("ERR_PRISM_WEB_INPUT", "url must be an absolute http(s) URL");
  let url: URL = start;
  const seen = new Set<string>([url.toString()]);
  const { redirects } = hops;
  for (;;) {
    // Host policy first: a redirect is a new target and is gated exactly like the first URL.
    assertEgress(options.egress, url.toString());
    assertTarget(url, options.egress);
    await options.admit?.(url);
    hops.requested = url.toString();
    hops.status = undefined;
    const conditions = conditionalHeaders(url, options.validators);
    const response = await request(url, { headers: { ...options.headers, ...conditions }, signal: options.signal, redirect: "manual" });
    hops.status = response.status;
    if (response.status < 300 || response.status >= 400) return { response, url, redirects, notModified: false };
    await response.body?.cancel();
    // A 304 answers only a hop that was asked conditionally; any other one falls through and fails without a Location.
    if (response.status === 304 && Object.keys(conditions).length > 0) return { response, url, redirects, notModified: true };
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

/** No embedded credentials, `https:` and a permitted address; a loopback host only with `egress.allowLoopback`, and then also over `http:`. */
export function assertTarget(url: URL, egress: EgressPolicy | undefined): void {
  const loopback = egress?.allowLoopback === true && isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !loopback)
    throw new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch requires https: (got ${url.protocol})`);
  if (url.username || url.password) throw new WebToolError("ERR_PRISM_WEB_INPUT", "url must not embed credentials");
  url.hash = "";
  // The policy has checked a loopback URL already, and the media classifier below refuses every one of them.
  if (loopback) return;
  try {
    assertSsrfAllowedUrl(url.toString(), egress?.ssrf());
  } catch (error) {
    throw new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch refused ${url.hostname}: ${errorMessage(error)}`);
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

/** Reads at most `maxBytes` decoded bytes; a larger body fails instead of filling memory, or with `cut` is read up to there. */
async function readBody(response: Response, maxBytes: number, signal: AbortSignal, cut = false): Promise<Uint8Array> {
  const encoding = bodyEncoding(response.headers.get("content-encoding"));
  if (response.body === null) return new Uint8Array();
  if (encoding !== undefined) {
    // The status and headers were read; refuse before reading any body bytes.
    if (encoding === "refused") {
      await response.body.cancel().catch(ignore("cancelling a refused-encoding body is best effort; the encoding error is thrown"));
      throw new WebToolError("ERR_PRISM_WEB_CONTENT_ENCODING", "native fetch cannot decode this content-encoding");
    }
    return readDecoded(response.body, encoding, maxBytes, signal, cut);
  }
  return readBoundedBytes(response.body, maxBytes, signal, cut);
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
  cut: boolean,
): Promise<Uint8Array> {
  const input = Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>);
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
      if (total > maxBytes && cut) return concatBytes([...chunks, chunk.subarray(0, chunk.byteLength - (total - maxBytes))], maxBytes);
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

/** One error type for callers: the package's own, an abort or timeout, or a failed request. */
function webError(error: unknown, signal: AbortSignal, caller: AbortSignal | undefined): WebToolError {
  if (error instanceof WebToolError) return error;
  if (signal.aborted)
    return new WebToolError("ERR_PRISM_WEB_ABORTED", caller?.aborted === true ? "web fetch aborted" : "web fetch timed out");
  if (error instanceof MediaContentError && error.code === "redirect")
    return new WebToolError("ERR_PRISM_WEB_REDIRECT", "native fetch redirects are followed by the caller");
  return new WebToolError("ERR_PRISM_WEB_REQUEST", `native fetch failed: ${errorMessage(error)}`);
}
