import { randomUUID } from "node:crypto";
import { ignore } from "@arnilo/prism/util";
import {
  McpBridgeError,
  normalizeProtectedResource,
  protectedResourceMetadata,
  unauthorizedResponse,
  WELL_KNOWN_OAUTH_PROTECTED_RESOURCE,
} from "@arnilo/prism-extensions/mcp";
import {
  BodyReadError,
  createSessionRegistry,
  hostErrorBody,
  hostOriginGate,
  RegistryError,
  readBoundedBody as readKitBody,
  type SessionRegistry,
} from "@arnilo/prism-hosts/kit";
import type { AuthInfo, McpServerFactory } from "@modelcontextprotocol/server";
import { createMcpHandler, isLegacyRequest, McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { bounded } from "./bounds.js";
import type { CreatePrismMcpWebHandlerOptions, PrismMcpStdioHandle, PrismMcpWebHandler, ServePrismMcpStdioOptions } from "./types.js";

const DEFAULT_MAX_HTTP_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_SERVER_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;
const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_IDLE_SESSION_MS = 900_000;
const DEFAULT_MAX_SUBSCRIPTIONS = 1024;

/**
 * Dual-era web handler. Modern (2026-07-28) traffic is served by the SDK's
 * `createMcpHandler` — one fresh McpServer per request from the factory, with
 * `server/discover`, result metadata, cancellation and modern headers all
 * SDK-generated. With `sessionIdGenerator` configured, classified legacy
 * session traffic (2025-era) routes to one sessionful
 * `WebStandardStreamableHTTPServerTransport` and McpServer per session beside a
 * strict modern handler; the sessions live in the kit registry (idle expiry
 * after `idleSessionMs`, least recently used idle session evicted at
 * `maxSessions`). Without sessions the SDK's stateless legacy fallback serves
 * 2025 traffic.
 * Host/origin validation, auth, identity binding, bounded body parsing and
 * response bounding all run in front of the SDK entries because
 * `createMcpHandler` intentionally provides none of them.
 */
export async function createPrismMcpWebHandler(
  server: McpServer | McpServerFactory,
  options: CreatePrismMcpWebHandlerOptions = {},
): Promise<PrismMcpWebHandler> {
  const createServer: McpServerFactory = typeof server === "function" ? server : () => server;
  const maxRequestBytes = bounded(options.maxRequestBytes, DEFAULT_MAX_HTTP_REQUEST_BYTES, "maxRequestBytes");
  const maxResponseBytes = bounded(options.maxResponseBytes, DEFAULT_MAX_HTTP_RESPONSE_BYTES, "maxResponseBytes");
  const maxConcurrentRequests = bounded(options.maxConcurrentRequests, DEFAULT_MAX_CONCURRENT_REQUESTS, "maxConcurrentRequests");
  const requestTimeoutMs = bounded(options.requestTimeoutMs, DEFAULT_SERVER_CALL_TIMEOUT_MS, "requestTimeoutMs");
  const stateful = options.sessionIdGenerator !== undefined;
  if (stateful && (!options.resolveIdentity || !options.allowedOrigins?.length))
    throw new McpBridgeError("Stateful MCP sessions require resolveIdentity and exact allowedOrigins");
  const gate = hostOriginGate({
    ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
  });
  const protectedResource = options.protectedResource === undefined ? undefined : normalizeProtectedResource(options.protectedResource);
  const maxSessions = bounded(options.maxSessions, DEFAULT_MAX_SESSIONS, "maxSessions");
  const idleSessionMs = bounded(options.idleSessionMs, DEFAULT_IDLE_SESSION_MS, "idleSessionMs");
  const maxSubscriptions = bounded(options.maxSubscriptions, DEFAULT_MAX_SUBSCRIPTIONS, "maxSubscriptions");
  if (
    options.keepAliveMs !== undefined &&
    (!Number.isSafeInteger(options.keepAliveMs) || options.keepAliveMs < 0 || options.keepAliveMs > 300_000)
  )
    throw new McpBridgeError("keepAliveMs must be a safe integer between 0 and 300000");
  // Every leg needs a factory: one fresh McpServer per request (stateless) or
  // per session (legacy sessions). An McpServer serves one transport at a time.
  if (typeof server !== "function") {
    throw new McpBridgeError(
      "MCP web handlers require a server factory (() => McpServer): serving is one fresh McpServer per request or per session",
    );
  }
  const modern = createMcpHandler((ctx) => createServer(ctx), { legacy: stateful ? "reject" : "stateless", maxSubscriptions });

  // Legacy session leg: one transport and server per session, owned by the identity that opened it.
  // A held session (a request in flight) is never evicted; an evicted or expired one answers 404,
  // which tells the client to initialize again (Streamable HTTP session management).
  const sessions = stateful
    ? createSessionRegistry<string, LegacySession>({
        idleMs: idleSessionMs,
        maxOpen: maxSessions,
        close: async (session) => {
          await session.transport.close().catch(ignore("an evicted session transport may already be closed"));
          await session.server.close().catch(ignore("an evicted session server may already be closed"));
          await Promise.resolve()
            .then(() => options.onSessionEnd?.(session.id))
            .catch(ignore("a throwing onSessionEnd hook must not stop session eviction"));
        },
      })
    : undefined;
  let activeRequests = 0;

  async function close(): Promise<void> {
    if (options.lifecycle) await options.lifecycle.drain();
    await modern.close();
    await sessions?.closeAll();
  }

  /** A request without a session id: an `initialize` opens a new session; the SDK refuses anything else. */
  async function openSession(
    sessions: SessionRegistry<string, LegacySession>,
    request: Request,
    identityId: string,
    parsedBody: unknown,
    authInfo: AuthInfo | undefined,
  ): Promise<Response> {
    // Only an `initialize` makes room; the SDK answers anything else 400 without opening a session.
    if (isInitialize(parsedBody) && !sessions.makeRoom(identityId))
      return httpError(503, "ERR_PRISM_MCP_SESSION_LIMIT: MCP session limit reached");
    let created: string | undefined;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => {
        const id = options.sessionIdGenerator?.() ?? randomUUID();
        if (!validCapabilityId(id) || sessions.principalOf(id) !== undefined)
          throw new McpBridgeError("Invalid or duplicate MCP session id");
        created = id;
        return id;
      },
      enableJsonResponse: true,
    });
    const mcpServer = (await createServer({ era: "legacy" })) as McpServer;
    await mcpServer.connect(transport);
    const discard = async () => {
      await transport.close().catch(ignore("a discarded legacy transport may already be closed"));
      await mcpServer.close().catch(ignore("a discarded legacy server may already be closed"));
    };
    let response: Response;
    try {
      response = await transport.handleRequest(request, { parsedBody, authInfo });
    } catch (error) {
      await discard();
      throw error;
    }
    const id = created;
    if (id === undefined || response.status >= 400) {
      await discard();
      return response;
    }
    try {
      await sessions.acquire(id, identityId, () => ({ id, transport, server: mcpServer }), { hold: false });
    } catch (error) {
      await discard();
      if (!(error instanceof RegistryError)) throw error;
      if (error.reason === "full") return httpError(503, "ERR_PRISM_MCP_SESSION_LIMIT: MCP session limit reached");
      return httpError(404, "MCP session not found");
    }
    return response;
  }

  // A request holds its slot, timeout, client-abort listener and session hold until its response body ends or
  // is cancelled, so an open event stream counts against `maxConcurrentRequests` and ends at `requestTimeoutMs`.
  const handler = async (request: Request): Promise<Response> => {
    const probe = await options.lifecycle?.respond(request);
    if (probe) return probe;
    if (activeRequests >= maxConcurrentRequests) return httpError(503, "MCP server is busy");
    activeRequests += 1;
    const controller = linkedController(request.signal);
    const timeout = setTimeout(() => controller.controller.abort(new Error("MCP HTTP request timed out")), requestTimeoutMs);
    let resolveWork: (() => void) | undefined;
    const startTracking = () => {
      if (!options.lifecycle) return;
      const work = new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
      options.lifecycle.track(work, () => controller.controller.abort(hostDrainingError()));
    };
    let held: { readonly id: string; readonly session: LegacySession } | undefined;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      controller.dispose();
      if (held) sessions?.release(held.id, held.session);
      activeRequests -= 1;
      resolveWork?.();
    };
    let streaming = false;
    try {
      // Host/origin validation runs before parsing, auth, and dispatch —
      // the SDK serving entries intentionally perform none.
      const refused = gate(request);
      if (refused) return httpError(403, refused === "forbidden_host" ? "Invalid Host header" : "Invalid Origin header");
      if (protectedResource) {
        const pathname = new URL(request.url).pathname;
        if (pathname === WELL_KNOWN_OAUTH_PROTECTED_RESOURCE) {
          if (request.method !== "GET") return httpError(405, "Method not allowed");
          return Response.json(protectedResourceMetadata(protectedResource), {
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          });
        }
      }
      const authInfo = await awaitWithSignal(Promise.resolve(options.resolveAuthInfo?.(request)), controller.signal);
      const identity = options.resolveIdentity
        ? await awaitWithSignal(Promise.resolve(options.resolveIdentity(request, authInfo)), controller.signal)
        : undefined;
      if (options.resolveIdentity && !identity) return unauthorizedResponse(protectedResource, request);
      const identityId = identity ? identity.id : undefined;
      if (identityId !== undefined && (!validCapabilityId(identityId) || Buffer.byteLength(identityId, "utf8") > 256))
        return unauthorizedResponse(protectedResource, request);
      const requestedSession = request.headers.get("mcp-session-id") ?? undefined;
      if (requestedSession && sessions?.principalOf(requestedSession) !== identityId) return httpError(404, "MCP session not found");
      if (options.lifecycle && !options.lifecycle.admit()) return drainingResponse();
      startTracking();
      // Bounded body parsing; the raw bytes feed the rebuilt request and the
      // parsed value is handed to the era classifier and serving legs so
      // nothing re-reads the stream.
      const boundedBody = request.method === "POST" ? await readBoundedBody(request, maxRequestBytes, controller.signal) : undefined;
      const transportRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        signal: controller.signal,
        ...(boundedBody ? { body: boundedBody.bytes } : {}),
      });
      let response: Response;
      if (!sessions || !(await isLegacyRequest(transportRequest, boundedBody?.parsed))) {
        response = await awaitWithSignal(modern.fetch(transportRequest, { parsedBody: boundedBody?.parsed, authInfo }), controller.signal);
      } else if (identityId === undefined) {
        return unauthorizedResponse(protectedResource, request);
      } else if (!requestedSession) {
        response = await awaitWithSignal(
          openSession(sessions, transportRequest, identityId, boundedBody?.parsed, authInfo),
          controller.signal,
        );
      } else {
        // Shared hold: an MCP session serves concurrent requests; a held session is not evicted.
        const session = sessions.hold(requestedSession, identityId, "shared");
        if (!session) return httpError(404, "MCP session not found");
        held = { id: requestedSession, session };
        response = await awaitWithSignal(
          session.transport.handleRequest(transportRequest, { parsedBody: boundedBody?.parsed, authInfo }),
          controller.signal,
        );
        // The DELETE response waits for `onSessionEnd`.
        if (request.method === "DELETE" && response.status < 400) {
          sessions.release(requestedSession, session);
          held = undefined;
          await sessions.close(requestedSession, identityId);
        }
      }
      if (isEventStream(response)) {
        streaming = true;
        return relayUntilEnd(response, controller.signal, finish);
      }
      return await boundResponse(response, maxResponseBytes);
    } catch (error) {
      if (error instanceof McpHttpError) return httpError(error.status, error.message);
      if (controller.signal.aborted) {
        const code = (controller.signal.reason as { code?: unknown } | undefined)?.code;
        if (code === "host_draining") return drainingResponse();
        return httpError(408, "MCP request timed out");
      }
      // The cause stays in the host's log; the caller gets fixed text and the id to find it (HP-S6).
      const body = hostErrorBody(error, { ...(options.logger ? { logger: options.logger } : {}), context: "mcp.http" });
      return Response.json({ error: { message: "MCP request failed", correlationId: body.correlationId } }, { status: 500 });
    } finally {
      if (!streaming) finish();
    }
  };

  return Object.assign(handler, {
    fetch: handler,
    close,
    notify: modern.notify,
    bus: modern.bus,
  });
}

/** Thin dual-era stdio wrapper: the opening exchange pins the era; one factory instance serves the connection. */
export function servePrismMcpStdio(server: McpServer | McpServerFactory, options: ServePrismMcpStdioOptions = {}): PrismMcpStdioHandle {
  const factory: McpServerFactory = typeof server === "function" ? server : () => server;
  return serveStdio(factory, {
    legacy: options.legacy ?? "serve",
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.maxSubscriptions !== undefined
      ? { maxSubscriptions: bounded(options.maxSubscriptions, DEFAULT_MAX_SUBSCRIPTIONS, "maxSubscriptions") }
      : {}),
  });
}

function isInitialize(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(
    (message) => typeof message === "object" && message !== null && (message as { method?: unknown }).method === "initialize",
  );
}

function validCapabilityId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new McpBridgeError("MCP request aborted"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function linkedController(signal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return {
    controller,
    signal: controller.signal,
    dispose: () => signal.removeEventListener("abort", abort),
  };
}

async function readBoundedBody(
  request: Request,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly parsed: unknown }> {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new McpHttpError(415, "Content-Type must be application/json");
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readKitBody(request, maxBytes, signal);
  } catch (error) {
    if (!(error instanceof BodyReadError)) throw error;
    if (error.reason === "too_large") throw new McpHttpError(413, "MCP request body too large");
    if (error.reason === "missing") throw new McpHttpError(400, "MCP request body is required");
    throw new McpHttpError(408, "MCP request timed out");
  }
  try {
    return { bytes, parsed: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    throw new McpHttpError(400, "Invalid MCP JSON body");
  }
}

/** A server-sent-event response: long-lived and unbounded, so it is relayed (`relayUntilEnd`), never buffered. */
function isEventStream(response: Response): response is Response & { readonly body: ReadableStream<Uint8Array> } {
  return response.body !== null && (response.headers.get("content-type") ?? "").includes("text/event-stream");
}

/**
 * Relay an event stream chunk by chunk (pull-driven, so a slow client is not buffered for) and call `done` once,
 * when the stream ends, errors, or the client cancels it. `signal` (the request's timeout or client abort) ends
 * the relayed stream and cancels the source.
 */
function relayUntilEnd(
  response: Response & { readonly body: ReadableStream<Uint8Array> },
  signal: AbortSignal,
  done: () => void,
): Response {
  const reader = response.body.getReader();
  let ended = false;
  let stop: (() => void) | undefined;
  const end = () => {
    if (ended) return false;
    ended = true;
    if (stop) signal.removeEventListener("abort", stop);
    done();
    return true;
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = () => {
        if (!end()) return;
        void reader.cancel(signal.reason).catch(ignore("the aborted response stream may already be closed"));
        controller.close();
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    },
    async pull(controller) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        if (end()) controller.error(error);
        return;
      }
      if (ended) return;
      if (next.done) {
        end();
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    cancel(reason) {
      end();
      return reader.cancel(reason).catch(ignore("the cancelled response stream may already be closed"));
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function boundResponse(response: Response, maxBytes: number): Promise<Response> {
  if (!response.body) return response;
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readKitBody(response, maxBytes);
  } catch (error) {
    if (error instanceof BodyReadError && error.reason === "too_large") return httpError(507, "MCP response too large");
    throw error;
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function drainingResponse(): Response {
  return Response.json({ error: { message: "MCP server is draining" } }, { status: 503, headers: { "retry-after": "5" } });
}

function hostDrainingError(): Error & { code: string } {
  return Object.assign(new Error("host draining"), { code: "host_draining", name: "HostDrainingError" });
}

function httpError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { message } }, { status, headers });
}

/** One legacy (2025-era) MCP session: its own transport and server. */
interface LegacySession {
  readonly id: string;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly server: McpServer;
}

class McpHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
