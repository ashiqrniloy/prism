/**
 * DNS-pinned outbound fetch primitive (0.2.1 task 4).
 *
 * One resolve per request, bounded to 1..32 addresses, family-verified, and
 * every candidate checked against `assertSsrfAllowedUrl` BEFORE the connect —
 * the connect itself dials the pinned IP literal, so the socket cannot
 * re-resolve (DNS-rebinding defense) and the keep-alive pool key contains the
 * address: a pooled socket is only reused for the same pinned address. SNI, the
 * certificate check and the Host header keep the original hostname. Redirects
 * are rejected outright (3xx), and the response stream is byte-bounded.
 *
 * Throws `MediaContentError` (`ssrf_denied` for address violations, `redirect`
 * for 3xx). Error messages are parameterized by `errorPrefix` so each caller
 * (MCP, OIDC, OPA, content) keeps its own taxonomy and message text.
 *
 * The SSRF gate, `MediaContentError`, and the host/address types come from the leaf
 * module `./media-types.js` — shared with `content.ts`, which routes its default media
 * fetch through here. This module transitively imports nothing from `content.ts` (plan
 * 070 Task 10 broke the deliberate ESM cycle that used to sit between the two).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import {
  assertSsrfAllowedUrl,
  hasEmptyLabel,
  isDeniedByCidr,
  MediaContentError,
  type MediaHostAddress,
  type MediaHostnameResolver,
  normalizeHostname,
  type SsrfPolicy,
} from "./media-types.js";
import { openConnectTunnel, type PinnedProxy } from "./net/connect-tunnel.js";
import { raceAbort as raceAbortSignal } from "./provider-kit/abort-race.js";

export { normalizeHostname };

export interface PinnedFetchOptions {
  /** Prefix for request-level error messages ("redirects are not allowed", "response exceeds", ...). Default "Request". */
  readonly errorPrefix?: string;
  /** Prefix for hostname-resolution error messages. Default: `errorPrefix`. */
  readonly hostnameErrorPrefix?: string;
  /** Custom resolver; defaults to `node:dns/promises` lookup (all answers, verbatim). */
  readonly resolver?: MediaHostnameResolver;
  /** Allow loopback destinations only when the requested hostname is itself loopback AND this is true. */
  readonly allowLoopback?: boolean;
  /** SSRF policy applied to the URL precheck and to every resolved candidate. */
  readonly ssrf?: SsrfPolicy;
  /** Byte ceiling for the response stream (content-length precheck + streaming bound). */
  readonly maxResponseBytes?: number;
}

/** One DNS-pinned, redirect-free, byte-bounded fetch. See module comment. */
export async function pinnedFetch(url: URL, init: RequestInit | undefined, options?: PinnedFetchOptions): Promise<Response> {
  const errorPrefix = options?.errorPrefix ?? "Request";
  if (url.username || url.password) throw new MediaContentError("ssrf_denied", `${errorPrefix} URL must not embed credentials`);
  if (url.hash) throw new MediaContentError("ssrf_denied", `${errorPrefix} URL must not contain a fragment`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new MediaContentError("ssrf_denied", `${errorPrefix} URL must use https: (got ${url.protocol})`);
  }
  if (url.protocol === "http:" && !(options?.allowLoopback === true && isLoopbackHostname(url.hostname))) {
    throw new MediaContentError("ssrf_denied", `Plaintext ${errorPrefix} is allowed only for an explicitly enabled loopback endpoint`);
  }
  if (!(options?.allowLoopback === true && isLoopbackHostname(url.hostname))) {
    try {
      assertSsrfAllowedUrl(url.href, options?.ssrf);
    } catch (error) {
      if (error instanceof MediaContentError && error.code === "unsupported_url_scheme") throw error;
      throw new MediaContentError("ssrf_denied", `${errorPrefix} URL is not public`, { cause: error });
    }
  }
  const signal = init?.signal;
  const address = await resolvePinnedAddress(
    url,
    options?.resolver ?? defaultResolver,
    signal,
    options?.allowLoopback === true,
    options?.ssrf,
  );
  const response = await requestPinned(url, address, init, errorPrefix);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new MediaContentError("redirect", `${errorPrefix} redirects are not allowed (status ${response.status})`);
  }
  return options?.maxResponseBytes === undefined ? response : boundResponse(response, options.maxResponseBytes, errorPrefix);
}

export async function resolvePinnedAddress(
  url: URL,
  resolver: MediaHostnameResolver,
  signal: AbortSignal | null | undefined,
  allowLoopback: boolean,
  ssrf: SsrfPolicy | undefined,
  hostnameErrorPrefix = "Request",
): Promise<MediaHostAddress> {
  signal?.throwIfAborted();
  if (hasEmptyLabel(url.hostname)) throw new MediaContentError("ssrf_denied", `${hostnameErrorPrefix} hostname has an empty label`);
  const hostname = normalizeHostname(url.hostname);
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family: family as 4 | 6 }]
    : await raceAbort(resolver(hostname, signal ?? new AbortController().signal), signal);
  if (addresses.length < 1 || addresses.length > 32)
    throw new MediaContentError("fetch_failed", `${hostnameErrorPrefix} hostname returned an invalid address count`);

  for (const candidate of addresses) {
    const normalized = normalizeHostname(candidate.address);
    if (isIP(normalized) !== candidate.family)
      throw new MediaContentError("fetch_failed", `${hostnameErrorPrefix} hostname resolver returned an invalid address`);
    // Before the loopback opt-in and every allow rule: a denied range always wins.
    if (isDeniedByCidr(normalized, ssrf?.deniedCidrs))
      throw new MediaContentError("ssrf_denied", `${hostnameErrorPrefix} hostname resolved to a denied range`);
    if (allowLoopback && isLoopbackHostname(hostname)) {
      if (!isLoopbackAddress(normalized))
        throw new MediaContentError("ssrf_denied", `${hostnameErrorPrefix} loopback hostname resolved outside loopback`);
      continue;
    }
    const literal = candidate.family === 6 ? `[${normalized}]` : normalized;
    // Fail closed on resolved candidates: an explicit hostname allow-list is honored
    // for the URL itself, but every resolved address is still private-checked. An
    // CIDR is a range rule, so both CIDR lists do apply to resolved addresses.
    const candidatePolicy = ssrf?.allowedHostnames?.length ? { ...ssrf, allowedHostnames: undefined } : ssrf;
    try {
      assertSsrfAllowedUrl(`${url.protocol}//${literal}`, candidatePolicy);
    } catch (error) {
      throw new MediaContentError("ssrf_denied", `${hostnameErrorPrefix} hostname resolved to a private or non-public address`, {
        cause: error,
      });
    }
  }
  // ponytail: pin first validated address; add bounded public-address retry only if availability data requires it.
  const selected = addresses[0]!;
  return { address: normalizeHostname(selected.address), family: selected.family };
}

export async function defaultResolver(hostname: string): Promise<readonly MediaHostAddress[]> {
  return dnsLookup(hostname, { all: true, verbatim: true }) as Promise<readonly MediaHostAddress[]>;
}

export interface RequestPinnedOptions {
  /** Send the request through an HTTP `CONNECT` proxy. Only `https:` targets; the target stays pinned and checked. */
  readonly proxy?: PinnedProxy;
}

/**
 * One request to an address the caller already resolved and checked (`resolvePinnedAddress`). Redirects are
 * returned as they are, and the body is not bounded. With `options.proxy` the request goes through a `CONNECT`
 * tunnel on a socket of its own, which is never pooled or shared with another caller.
 */
export async function requestPinned(
  url: URL,
  address: MediaHostAddress,
  init: RequestInit | undefined,
  errorPrefix = "Request",
  options: RequestPinnedOptions = {},
): Promise<Response> {
  const body = await requestBody(init?.body, errorPrefix);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  if (!options.proxy) return sendPinned(url, init, headers, body, errorPrefix, directConnection(url, address));
  const tunnel = await openConnectTunnel(url, address, options.proxy, init?.signal, errorPrefix);
  try {
    // One request per tunnel. The `agent` key must stay absent: `agent: false` makes Node and Bun ignore `createConnection` and dial the
    // target directly, past the proxy.
    return await sendPinned(url, init, { ...headers, connection: "close" }, body, errorPrefix, { createConnection: () => tunnel });
  } catch (error) {
    tunnel.destroy();
    throw error;
  }
}

function sendPinned(
  url: URL,
  init: RequestInit | undefined,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array | undefined,
  errorPrefix: string,
  connection: RequestOptions,
): Promise<Response> {
  const method = init?.method ?? "GET";
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    const nodeRequest = request(
      url,
      {
        method,
        // The URL's own authority, set last: the connection names an IP, and a caller's Host header must not win.
        headers: { ...headers, host: url.host },
        // NOTE: the caller signal is NOT passed as the http.request `signal` option:
        // Node's internal abort wiring destroys the (possibly keep-alive, already
        // completed) socket with the abort reason, surfacing it as an unhandled
        // socket 'error' when the response resolved and nothing listens anymore.
        // Abort is handled manually below with a reason-less destroy.
        ...connection,
      },
      (incoming) => {
        // An error thrown here would leave the promise pending and crash the process: the server chooses these values.
        try {
          resolve(toResponse(incoming, method, errorPrefix));
        } catch (error) {
          reject(error);
          incoming.destroy();
        }
      },
    );
    nodeRequest.on("error", reject);
    // An `Upgrade` answer comes here and not to the callback above. With no listener the request may end without a word.
    nodeRequest.on("upgrade", (incoming, socket) => {
      reject(invalidStatus(incoming.statusCode ?? 0, errorPrefix));
      socket.destroy();
    });
    if (init?.signal) {
      const signal = init.signal;
      if (signal.aborted) {
        reject(abortReason(signal));
        nodeRequest.destroy();
      } else {
        const onAbort = () => {
          nodeRequest.destroy();
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        // The request closes after the body has ended or failed, so an abort still stops a slow body. A caller may use one
        // signal for a whole connection, where a listener left behind would keep every finished request in memory.
        nodeRequest.once("close", () => signal.removeEventListener("abort", onAbort));
      }
    }
    if (body) nodeRequest.end(body);
    else nodeRequest.end();
  });
}

/** The answer as a `Response`, its body read on demand. Throws for a status that a `Response` cannot carry. */
function toResponse(incoming: IncomingMessage, method: string, errorPrefix: string): Response {
  const status = incoming.statusCode ?? 0;
  // 1xx too: this transport never asks for a protocol switch, and `Response` accepts 101 in one runtime and not in another.
  if (status < 200 || status > 599) throw invalidStatus(status, errorPrefix);
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
  const response = new Response(noBody ? null : bodyStream(incoming), { status, statusText: incoming.statusMessage, headers });
  // Nothing reads this message, and its socket is only released once it has ended. A 205 must not have a body, but the
  // parser would read one that a server sends, for as long as it sends it.
  if (status === 205) incoming.destroy();
  else if (noBody) incoming.resume();
  return response;
}

function invalidStatus(status: number, errorPrefix: string): MediaContentError {
  return new MediaContentError("fetch_failed", `${errorPrefix} answer has an invalid status ${status}`);
}

function bodyStream(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  const iterator = incoming[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(new Uint8Array(next.value));
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      // Destroy WITHOUT the abort reason: once the response resolved, nothing listens on the socket, and
      // propagate-destroy(reason) surfaces the DOMException as an unhandled socket 'error' (SDK transports abort their
      // controller on close()). Readers that still pull observe EOF via the iterator.
      incoming.destroy();
    },
  });
}

/**
 * Connect to the pinned IP literal, with SNI for the original host. An IP-literal URL has no SNI, and its certificate
 * is checked against the IP.
 */
function directConnection(url: URL, address: MediaHostAddress): RequestOptions {
  const hostname = normalizeHostname(url.hostname);
  const servername = url.protocol === "https:" && isIP(hostname) === 0 ? { servername: hostname } : {};
  return { hostname: address.address, host: address.address, ...servername };
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

async function requestBody(body: BodyInit | null | undefined, errorPrefix: string): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new MediaContentError("ssrf_denied", `${errorPrefix} request body type is not supported by the pinned transport`);
}

export function boundResponse(response: Response, maxBytes: number, errorPrefix = "Request"): Response {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel();
    throw new MediaContentError("ssrf_denied", `${errorPrefix} response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytes = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        bytes += next.value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          reader.releaseLock();
          controller.error(new MediaContentError("ssrf_denied", `${errorPrefix} response exceeds ${maxBytes} bytes`));
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        try {
          reader.releaseLock();
        } catch {
          /* Already released after EOF/overflow. */
        }
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
      try {
        reader.releaseLock();
      } catch {
        /* Already released after EOF/overflow. */
      }
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Settles with `promise`, or rejects with the signal's reason as soon as it aborts. The work itself is not cancelled,
 * and its later rejection is handled here, also when the signal was already aborted.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  return raceAbortSignal(promise, signal ?? undefined);
}

export function isLoopbackHostname(value: string): boolean {
  const hostname = normalizeHostname(value);
  return hostname === "localhost" || hostname.endsWith(".localhost") || isLoopbackAddress(hostname);
}

export function isLoopbackAddress(value: string): boolean {
  const address = normalizeHostname(value);
  if (address === "::1") return true;
  if (isIP(address) !== 4) return false;
  return Number(address.split(".", 1)[0]) === 127;
}
