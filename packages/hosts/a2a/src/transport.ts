import type { Logger } from "@arnilo/prism";
import { BodyReadError, createSseWriter, hostErrorBody, readBoundedBody } from "@arnilo/prism-hosts/kit";
import {
  A2A_CARD_PATH,
  A2A_PROTOCOL_VERSION,
  type A2AStreamResponse,
  type JsonRpcId,
  type JsonRpcRequest,
  jsonRpcError,
  jsonRpcResult,
  parseJsonRpcRequest,
} from "./codec.js";
import { A2AError } from "./errors.js";
import type { ResolvedA2ALimits } from "./limits.js";
import { type Listener, serverClosed } from "./registry.js";

export const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "a2a-version": A2A_PROTOCOL_VERSION };
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  "a2a-version": A2A_PROTOCOL_VERSION,
};
const VERSION_PATTERN = /^1\.0(?:\.\d+)?$/;

export interface SseStream {
  readonly listener: Listener;
  /** Adds the listener to a task's set, refusing past `maxSubscribersPerTask`; it leaves the set when the stream ends. */
  attach(listeners: Set<Listener>): void;
  end(): void;
  discard(): void;
  response(id: JsonRpcId): Response;
}

/**
 * One SSE response fed by a task listener. It closes at a terminal or interrupted state, at a stream limit,
 * or when the client goes away; the task itself keeps running and can be resubscribed. Frames the client has
 * not read yet are bounded by `maxStreamEvents`; past it the stream ends with the stream-limit error.
 */
export function sseStream(limits: ResolvedA2ALimits): SseStream {
  const queue: { frame: A2AStreamResponse; end: boolean }[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let overflowed = false;
  let detached = false;
  let attachedTo: Set<Listener> | undefined;
  const detach = () => {
    detached = true;
    attachedTo?.delete(listener);
    attachedTo = undefined;
  };
  const listener: Listener = (frame, end) => {
    if (detached) return;
    if (queue.length >= limits.maxStreamEvents) {
      overflowed = true;
      detach();
    } else queue.push({ frame, end });
    wake?.();
  };
  return {
    listener,
    attach(listeners) {
      if (listeners.size >= limits.maxSubscribersPerTask) throw new A2AError("overloaded", "Too many subscribers for the task", 429);
      listeners.add(listener);
      attachedTo = listeners;
    },
    end() {
      ended = true;
      wake?.();
    },
    discard() {
      ended = true;
      queue.length = 0;
      detach();
    },
    response(id) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      async function* frames(): AsyncGenerator<string> {
        let count = 0;
        let bytes = 0;
        while (true) {
          while (queue.length === 0 && !ended && !timedOut && !overflowed) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
          const next = queue.shift();
          if (!next) {
            if (overflowed) yield jsonRpcError(id, new A2AError("internalError", "Stream limit exceeded"));
            return;
          }
          const data = jsonRpcResult(id, next.frame);
          count += 1;
          bytes += Buffer.byteLength(data) + 8; // "data: " + "\n\n"
          if (count > limits.maxStreamEvents || bytes > limits.maxStreamBytes) {
            yield jsonRpcError(id, new A2AError("internalError", "Stream limit exceeded"));
            return;
          }
          yield data;
          if (next.end) {
            ended = true;
            if (queue.length === 0) return;
          }
        }
      }
      const writer = createSseWriter({
        source: frames(),
        keepAliveMs: limits.keepAliveMs,
        onClose: () => {
          ended = true;
          detach();
          if (timer) clearTimeout(timer);
          wake?.();
        },
      });
      timer = setTimeout(() => {
        timedOut = true;
        detach();
        wake?.();
      }, limits.maxStreamMs);
      return writer.response({ headers: SSE_HEADERS });
    },
  };
}

export function jsonResponse(id: JsonRpcId, result: unknown, limits: ResolvedA2ALimits): Response {
  const body = jsonRpcResult(id, result);
  if (Buffer.byteLength(body) > limits.maxResponseBytes) {
    return new Response(jsonRpcError(id, new A2AError("internalError", "Response exceeds maxResponseBytes")), { headers: JSON_HEADERS });
  }
  return new Response(body, { headers: JSON_HEADERS });
}

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request, maxBytes, request.signal);
  } catch (error) {
    if (!(error instanceof BodyReadError)) throw error;
    if (error.reason === "too_large") throw new A2AError("invalidRequest", "Request exceeds maxRequestBytes", 413);
    if (error.reason === "missing") throw new A2AError("invalidRequest", "Request body is required");
    throw new A2AError("invalidRequest", "Request aborted");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new A2AError("parseError", "Invalid JSON");
  }
}

export interface HttpHandlerOptions {
  readonly endpointPath: string;
  readonly limits: ResolvedA2ALimits;
  readonly cardBody: () => Promise<string>;
  readonly isClosed: () => boolean;
  readonly logger: () => Logger | undefined;
  /** Answers one parsed JSON-RPC request. */
  readonly onRpc: (rpc: JsonRpcRequest, request: Request) => Promise<Response>;
}

/** The HTTP surface: the Agent Card, then version, content type and body checks before `onRpc`; every request after `close()` gets 503. */
export function createHttpHandler(options: HttpHandlerOptions): (request: Request) => Promise<Response> {
  const { endpointPath, limits } = options;
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === A2A_CARD_PATH) {
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      if (options.isClosed()) return new Response(null, { status: 503 });
      try {
        return new Response(await options.cardBody(), {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" },
        });
      } catch {
        return new Response(JSON.stringify({ error: "Agent Card unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
    }
    if (url.pathname !== endpointPath) return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    let rpcId: JsonRpcId | null = null;
    try {
      if (options.isClosed()) throw serverClosed();
      const version = request.headers.get("a2a-version") ?? url.searchParams.get("A2A-Version") ?? "";
      // An empty or missing version means 0.3 (spec §3.6.2), which this server does not serve.
      if (!VERSION_PATTERN.test(version.trim())) throw new A2AError("versionNotSupported", "A2A version not supported");
      const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== "application/json" && contentType !== "application/a2a+json") {
        throw new A2AError("invalidRequest", "Content-Type must be application/json", 415);
      }
      const rpc = parseJsonRpcRequest(await readJson(request, limits.maxRequestBytes));
      rpcId = rpc.id;
      return await options.onRpc(rpc, request);
    } catch (error) {
      if (error instanceof A2AError) return new Response(jsonRpcError(rpcId, error), { status: error.status, headers: JSON_HEADERS });
      // Anything else is logged under a correlation id the caller gets instead of the text (HP-S6).
      const logger = options.logger();
      const body = hostErrorBody(error, { ...(logger ? { logger } : {}), context: "a2a.request" });
      return new Response(jsonRpcError(rpcId, new A2AError("internalError", body.message), { correlationId: body.correlationId }), {
        headers: JSON_HEADERS,
      });
    }
  };
}
