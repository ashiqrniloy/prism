import { MediaContentError, type MediaHostnameResolver, type ToolExecutionContext } from "@arnilo/prism";
import { boundResponse, defaultResolver, pinnedFetch, requestPinned, resolvePinnedAddress } from "@arnilo/prism/net";
import { delay, ignore } from "@arnilo/prism/util";
import { readTokenEnv } from "./credentials.js";
import { WorkToolError } from "./errors.js";
import { type AgentIdentity } from "./identity.js";
import type { ResolvedWorkLimits, WorkTokenProvider } from "./types.js";

interface WorkHttpClientOptions {
  readonly identity: AgentIdentity;
  readonly tokenProvider: WorkTokenProvider;
  readonly accessEnvVar: string;
  readonly allowedOrigins: readonly string[];
  readonly limits: ResolvedWorkLimits;
  readonly fetch?: typeof globalThis.fetch;
  /** DNS resolver for requests that follow a redirect; defaults to the system resolver. */
  readonly resolver?: MediaHostnameResolver;
  /** Wait between read retries; tests inject it. Default: an abortable timer. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Jitter source for the read-retry backoff. Default `Math.random`. */
  readonly random?: () => number;
}

interface WorkHttpRequest {
  readonly url: URL;
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: string | Uint8Array;
  readonly responseType?: "bytes";
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  /** The request only reads although its method is `POST` (a search), so it is retried like a `GET`. */
  readonly readOnly?: boolean;
  /**
   * Follow one 3xx to an https URL whose hostname equals or ends with `.` + an entry of `hosts`,
   * without the `Authorization` header (Graph `/content` answers 302 to a pre-authenticated URL).
   */
  readonly followRedirect?: { readonly hosts: readonly string[] };
}

export type WorkHttpClient = (request: WorkHttpRequest) => Promise<unknown>;

/** Creates a bounded, pinned, token-at-the-edge HTTP client for work adapters. */
export function createWorkHttpClient(options: WorkHttpClientOptions): (caller?: ToolExecutionContext) => WorkHttpClient {
  const allowedOrigins = new Set(options.allowedOrigins);

  const send = async (request: WorkHttpRequest, resolveToken: (signal?: AbortSignal) => Promise<string | undefined>) => {
    if (!allowedOrigins.has(request.url.origin)) {
      throw new WorkToolError("ERR_PRISM_WORK_POLICY", `Connector request origin ${request.url.origin} is not allowed`);
    }
    const token = await resolveToken(request.signal);
    if (typeof token !== "string" || !token) {
      throw new WorkToolError("ERR_PRISM_WORK_CREDENTIAL", "Connector credential unavailable, expired, or revoked");
    }
    if (request.body !== undefined && bodyBytes(request.body) > options.limits.maxRequestBytes) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Request body exceeds byte limit");
    }
    const maxResponseBytes = request.maxResponseBytes ?? options.limits.maxResponseBytes;
    if (
      !Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes < 0 ||
      (request.responseType === "bytes" && maxResponseBytes > options.limits.maxFileBytes)
    ) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Response byte limit is invalid");
    }

    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", request.responseType === "bytes" ? "application/octet-stream" : "application/json");
    const init: RequestInit = {
      method: request.method ?? "GET",
      headers,
      ...(request.body === undefined ? {} : { body: request.body as unknown as BodyInit }),
      signal: request.signal,
    };
    let response: Response;
    try {
      response = request.followRedirect
        ? await fetchFollowingOneRedirect(request.url, init, request.followRedirect.hosts, maxResponseBytes, options)
        : await (
            options.fetch ??
            ((url: URL, init?: RequestInit) => pinnedFetch(url, init, { errorPrefix: "Work connector HTTP", maxResponseBytes }))
          )(request.url, init);
    } catch (error) {
      if (error instanceof WorkToolError) throw error;
      const code = error instanceof MediaContentError ? error.code : undefined;
      throw new WorkToolError(
        "ERR_PRISM_WORK_HTTP",
        code === "redirect" || code === "ssrf_denied" || code === "fetch_timeout"
          ? `Connector request failed (${code})`
          : "Connector request failed",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(ignore("cancelling a failed response body is best effort; the http error is thrown"));
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      throw new WorkToolError("ERR_PRISM_WORK_HTTP", `Connector request failed (${response.status})`, {
        status: response.status,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    if (request.responseType === "bytes") return readBytes(response, maxResponseBytes, request.signal);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
      // The provider answered OK: the status keeps a write's outcome from reading as "not sent".
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Response body exceeds byte limit", { status: response.status });
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new WorkToolError("ERR_PRISM_WORK_HTTP", "Connector response was not valid JSON");
    }
  };
  const sleep = options.sleep ?? delay;
  const random = options.random ?? Math.random;
  return (caller) => {
    // Page requests within one operation share its credential. The next operation resolves again.
    let token: Promise<string | undefined> | undefined;
    const resolveToken = (signal?: AbortSignal) => {
      token ??= readTokenEnv(options.tokenProvider, options.identity, signal, caller).then((env) => env?.[options.accessEnvVar]);
      return token;
    };
    return async (request) => {
      // A read retries on 429/503 up to `maxRetries`; a write never does (its retry is the next tool
      // call, through the idempotency claim).
      const reads = request.readOnly === true || (request.method ?? "GET").toUpperCase() === "GET";
      const retries = reads ? options.limits.maxRetries : 0;
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await send(request, resolveToken);
        } catch (error) {
          if (attempt >= retries || !(error instanceof WorkToolError) || !RETRYABLE_READ_STATUSES.has(error.status ?? 0)) {
            throw error;
          }
          request.signal?.throwIfAborted();
          await sleep(retryDelayMs(error.retryAfterMs, attempt, options.limits.timeoutMs, random), request.signal);
        }
      }
    };
  };
}

const RETRYABLE_READ_STATUSES: ReadonlySet<number> = new Set([429, 503]);
const RETRY_BASE_MS = 500;

/** `Retry-After` when the provider sent one, else 500 ms × 2^attempt with jitter; never over `timeoutMs`. */
function retryDelayMs(retryAfterMs: number | undefined, attempt: number, timeoutMs: number, random: () => number): number {
  const backoff = RETRY_BASE_MS * 2 ** attempt;
  const delay = retryAfterMs ?? Math.round(backoff / 2 + random() * (backoff / 2));
  return Math.max(0, Math.min(delay, timeoutMs));
}

/** `Retry-After` as milliseconds from now: delay-seconds or an HTTP date; undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined;
  }
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ERROR_PREFIX = "Work connector HTTP";

/**
 * One request that may follow a single redirect to an allow-listed download host. Both hops are
 * SSRF-checked and pinned (`resolvePinnedAddress` + `requestPinned`); the hop carries no
 * `Authorization` header and no body. With a host `fetch`, that fetch carries both hops
 * (`redirect: "manual"`); the hop's address is still checked first.
 */
async function fetchFollowingOneRedirect(
  url: URL,
  init: RequestInit,
  hosts: readonly string[],
  maxResponseBytes: number,
  options: WorkHttpClientOptions,
): Promise<Response> {
  const resolver = options.resolver ?? defaultResolver;
  const send = async (target: URL, targetInit: RequestInit, hop: boolean): Promise<Response> => {
    if (options.fetch) {
      if (hop) await resolvePinnedAddress(target, resolver, targetInit.signal, false, undefined, ERROR_PREFIX);
      return options.fetch(target, { ...targetInit, redirect: "manual" });
    }
    const address = await resolvePinnedAddress(target, resolver, targetInit.signal, false, undefined, ERROR_PREFIX);
    const response = await requestPinned(target, address, targetInit, ERROR_PREFIX);
    return REDIRECT_STATUSES.has(response.status) ? response : boundResponse(response, maxResponseBytes, ERROR_PREFIX);
  };
  const first = await send(url, init, false);
  if (!REDIRECT_STATUSES.has(first.status)) {
    if (first.status >= 300 && first.status < 400) {
      await first.body?.cancel().catch(ignore("cancelling a refused redirect body is best effort; the redirect error is thrown"));
      throw redirectRefused(`status ${first.status}`);
    }
    return first;
  }
  const location = first.headers.get("location");
  await first.body?.cancel().catch(ignore("draining the redirect response body is best effort before following it"));
  const target = downloadTarget(location, url, hosts);
  const headers = new Headers(init.headers);
  headers.delete("authorization");
  const second = await send(target, { method: "GET", headers, signal: init.signal }, true);
  if (second.status >= 300 && second.status < 400) {
    await second.body?.cancel().catch(ignore("cancelling a second-redirect body is best effort; the redirect error is thrown"));
    throw redirectRefused("a second redirect");
  }
  return second;
}

function downloadTarget(location: string | null, base: URL, hosts: readonly string[]): URL {
  if (!location) throw redirectRefused("no location");
  let target: URL;
  try {
    target = new URL(location, base);
  } catch {
    throw redirectRefused("invalid location");
  }
  if (target.protocol !== "https:") throw redirectRefused(`location must use https:, got ${target.protocol}`);
  if (target.username || target.password) throw redirectRefused("location embeds credentials");
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  const allowed = hosts.some((host) => {
    const entry = host.toLowerCase().replace(/^\.+|\.$/g, "");
    return entry.length > 0 && (hostname === entry || hostname.endsWith(`.${entry}`));
  });
  if (!allowed) throw redirectRefused(`host ${hostname} is not a download host`);
  target.hash = "";
  return target;
}

function redirectRefused(reason: string): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_HTTP", `Connector download redirect refused (${reason})`);
}

async function readBytes(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel().catch(ignore("cancelling an over-limit body is best effort; the limit error is thrown"));
    throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Response body exceeds byte limit");
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(ignore("cancelling an over-limit stream is best effort; the limit error is thrown"));
        throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Response body exceeds byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function bodyBytes(value: string | Uint8Array): number {
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : value.byteLength;
}
