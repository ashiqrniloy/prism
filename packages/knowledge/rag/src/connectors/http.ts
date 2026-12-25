/** Shared transport of the connectors that talk to a vendor's HTTP API: base URL rules, DNS-pinned requests, bounded bodies. */
import type { SsrfPolicy } from "@arnilo/prism";
import { pinnedFetch } from "@arnilo/prism/net";
import { parseRetryAfterMs } from "@arnilo/prism/provider-kit";
import { ignore } from "@arnilo/prism/util";
import { RagError, RagLimitError, RagSyncThrottleError, RagValidationError } from "../errors.js";
import { readCapped } from "../util.js";

/** Bytes one response may hold unless the host sets `maxResponseBytes`. */
export const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;
/** Time one request may take, its body included, unless the host sets `requestTimeoutMs`. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Wait before a throttled request is retried when the server names none. */
const FALLBACK_RETRY_MS = 250;

export interface ConnectorTransportOptions {
  /** Replaces the DNS-pinned transport. */
  readonly fetch?: typeof globalThis.fetch;
  readonly ssrf?: SsrfPolicy;
  readonly allowLoopback?: boolean;
  /** Milliseconds one request may take, from sending it to the last byte of its body. Default 30,000. */
  readonly requestTimeoutMs?: number;
}

/** The API root without a trailing slash: https (plain http only for an enabled loopback), no credentials, no query, no fragment. */
export function connectorRoot(label: string, raw: string, allowLoopback = false): string {
  if (!URL.canParse(raw)) throw new RagValidationError(`${label} baseUrl is not a valid URL`);
  const base = new URL(raw);
  if (base.protocol !== "https:" && !(allowLoopback && base.protocol === "http:")) {
    throw new RagValidationError(`${label} baseUrl must use https`);
  }
  if (base.username || base.password || base.hash)
    throw new RagValidationError(`${label} baseUrl must not embed credentials or a fragment`);
  if (base.search) throw new RagValidationError(`${label} baseUrl must not contain a query`);
  return base.href.replace(/\/+$/, "");
}

export function connectorMaxBytes(value: number | undefined): number {
  const maxBytes = value ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RagValidationError("maxResponseBytes must be a positive integer");
  return maxBytes;
}

/**
 * The host's `fetch`, or `pinnedFetch`, which refuses private addresses and redirects, so a token cannot follow one.
 * Either way a request and its body must finish within `requestTimeoutMs`: a server that stops answering would
 * otherwise hold every later index pass.
 */
export function connectorTransport(label: string, options: ConnectorTransportOptions): typeof globalThis.fetch {
  const send = options.fetch ?? pinnedTransport(label, options);
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RagValidationError("requestTimeoutMs must be a positive integer");
  const timed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const deadline = startDeadline(label, timeoutMs, init?.signal);
    try {
      const response = await deadline.race(send(input, { ...init, signal: deadline.signal }));
      if (!response.body) {
        deadline.settle();
        return response;
      }
      const { status, statusText, headers } = response;
      return new Response(timedBody(response.body, deadline), { status, statusText, headers });
    } catch (error) {
      deadline.settle();
      throw error;
    }
  };
  return timed as typeof globalThis.fetch;
}

interface Deadline {
  /** Aborts when the caller does or the time is up. A signal of its own, so nothing of a finished request stays on the caller's. */
  readonly signal: AbortSignal;
  /** `work`, or the abort's reason as soon as `signal` aborts, whether or not `work` watches the signal. */
  race<T>(work: Promise<T>): Promise<T>;
  /** Clears the timer and leaves the caller's signal. */
  settle(): void;
}

function startDeadline(label: string, timeoutMs: number, caller: AbortSignal | null | undefined): Deadline {
  const controller = new AbortController();
  const onAbort = () => controller.abort(caller?.reason);
  caller?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new RagError(`${label} request timed out after ${timeoutMs} ms`, "ERR_PRISM_RAG_TIMEOUT")),
    timeoutMs,
  );
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  aborted.catch(ignore("nobody may be waiting when the request is aborted; whoever waits sees the reason through race"));
  return {
    signal: controller.signal,
    race: (work) => Promise.race([work, aborted]),
    settle() {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}

function timedBody(body: ReadableStream<Uint8Array>, deadline: Deadline): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await deadline.race(reader.read());
          // A transport may end an aborted body as if it were complete.
          deadline.signal.throwIfAborted();
          if (next.done) {
            deadline.settle();
            controller.close();
          } else controller.enqueue(next.value);
        } catch (error) {
          deadline.settle();
          reader.cancel().catch(ignore("the body is abandoned; the error that ended it wins"));
          controller.error(error);
        }
      },
      cancel(reason) {
        deadline.settle();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

function pinnedTransport(label: string, options: ConnectorTransportOptions): typeof globalThis.fetch {
  const pinned = (input: RequestInfo | URL, init?: RequestInit) =>
    pinnedFetch(input instanceof URL ? input : new URL(String(input)), init, {
      errorPrefix: label,
      hostnameErrorPrefix: label,
      ...(options.ssrf ? { ssrf: options.ssrf } : {}),
      ...(options.allowLoopback === undefined ? {} : { allowLoopback: options.allowLoopback }),
      // No byte cap here: `readBody` caps every body, with an error that tells an oversized body from a refused address.
    });
  return pinned as typeof globalThis.fetch;
}

/** The error a throttled response becomes; `syncKnowledge` waits as long as it says and retries. */
export function throttleError(response: Response): RagSyncThrottleError {
  return new RagSyncThrottleError(parseRetryAfterMs(response.headers) || FALLBACK_RETRY_MS);
}

/**
 * A response body bounded before it is in memory: a `Content-Length` over `maxBytes` is refused without reading, and
 * the body is read through {@link readCapped}, which cancels it past the cap.
 */
export async function readBody(response: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(ignore("the oversized body is discarded; the limit error wins"));
    throw new RagLimitError(`${label} exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return new Uint8Array(0);
  return readCapped(response.body, maxBytes, label);
}

/** The body as one JSON object. */
export async function readJsonObject(response: Response, maxBytes: number, label: string): Promise<Record<string, unknown>> {
  const text = new TextDecoder().decode(await readBody(response, maxBytes, `${label} response`));
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message quotes the body, so it is dropped.
    throw new RagValidationError(`${label} response is not JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RagValidationError(`${label} JSON object expected`);
  return value as Record<string, unknown>;
}
