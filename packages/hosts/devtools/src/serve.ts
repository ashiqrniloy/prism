/**
 * `serveDevtools(agent, options)`: the developer inspector over one `Agent`.
 *
 * Served on `Bun.serve`. Every route reads through the public `Agent`: `inspect()`, `sessions`,
 * `session({ id }).entries()`, and `subscribe()`. This module builds no agent and reaches no kernel
 * internal. JSON bodies and SSE events pass the agent's redactor on the way out. A bearer token ref
 * guards every route, the page included, when one is set. A non-loopback bind requires one. In token mode
 * a browser logs in with a one-time code (`loginUrl()`) traded for a session cookie, so the page's plain
 * `fetch` and `EventSource` calls work without the token in a URL.
 */
import { type Agent, type AgentEvent, isSessionNotFound, type SecretRedactor } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
import { messageWithoutWire } from "@arnilo/prism/provider-kit";
import { ignore } from "@arnilo/prism/util";
import {
  BodyReadError,
  bearerMatches,
  createSseWriter,
  type HostLifecycle,
  type HostOriginGate,
  hostOriginGate,
  readBoundedBody,
} from "@arnilo/prism-hosts/kit";
import { MAX_COMPARE_BYTES, parseInspectorCompareBody } from "./compare.js";
import { DevtoolsError } from "./errors.js";
import { DevtoolsLogin } from "./login.js";
import { REPLAY_MAX_LIMIT, replayPage } from "./replay.js";
import { hostOriginRefusalResponse, resolveDevtoolsToken } from "./security.js";
import { inspectorPageResponse, inspectorScriptResponse } from "./ui/assets.js";

export const DEVTOOLS_DEFAULT_PORT = 4311;
export const DEVTOOLS_DEFAULT_HOSTNAME = "127.0.0.1";
const SESSION_LIST_MAX_LIMIT = 200;

export interface DevtoolsOptions {
  /** Listen port. `0` picks a free one. Defaults to 4311. */
  readonly port?: number;
  /** Listen address. Defaults to `127.0.0.1`. A non-loopback address requires `token`. */
  readonly hostname?: string;
  /** Bearer token ref (`env:NAME`). Required for a non-loopback `hostname`. Checked on every route when set. */
  readonly token?: string;
  /** Allowed Host header values. Defaults to the bound loopback host:port pairs (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`). */
  readonly allowedHosts?: readonly string[];
  /** Allowed Origin header values. Defaults to the bound loopback origins (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`). */
  readonly allowedOrigins?: readonly string[];
  /** Idle milliseconds before an event stream sends a keep-alive comment. `0` sends none. Default 15,000. */
  readonly keepAliveMs?: number;
  /** An event stream whose client reads nothing for this long is closed. Default 30,000. */
  readonly maxStalledMs?: number;
  /** Largest page `/api/replay` and `/api/sessions/:id/entries` return. Default 500 (`REPLAY_MAX_LIMIT`). */
  readonly maxPageSize?: number;
  /** Optional process lifecycle: health/readiness probes and refusal of new requests while draining. */
  readonly lifecycle?: HostLifecycle;
}

export type ServeDevtoolsOptions = DevtoolsOptions;

export interface DevtoolsServer {
  /** The base URL the page is served from. */
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
  /**
   * Token mode only (`undefined` without a token): a page URL carrying a fresh one-time login code, valid
   * for 60 s and one use. Opening it sets an `HttpOnly; SameSite=Strict` session cookie. Call again for another.
   */
  loginUrl(): string | undefined;
  /** Closes live event streams and the listener. */
  close(): Promise<void>;
}

interface RouteContext {
  readonly agent: Agent;
  readonly redactor: SecretRedactor | undefined;
  /** Closers for open SSE feeds, so `close()` ends them without waiting for a client. */
  readonly feeds: Set<() => Promise<void>>;
  readonly keepAliveMs: number | undefined;
  readonly maxStalledMs: number | undefined;
  readonly maxPageSize: number;
  readonly lifecycle: HostLifecycle | undefined;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export function serveDevtools(agent: Agent, options: DevtoolsOptions = {}): DevtoolsServer {
  const hostname = options.hostname ?? DEVTOOLS_DEFAULT_HOSTNAME;
  const loopback = isLoopbackHostname(hostname);
  if (!loopback && options.token === undefined) {
    throw new DevtoolsError(
      `non-loopback hostname "${hostname}" requires a token ref (for example token: "env:PRISM_DEVTOOLS_TOKEN")`,
      "ERR_PRISM_DEVTOOLS_REMOTE_BIND",
    );
  }
  // Resolved before the listener exists, so an unset token ref fails without a socket.
  const token = resolveDevtoolsToken(options.token);
  const maxPageSize = options.maxPageSize ?? REPLAY_MAX_LIMIT;
  if (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1) {
    throw new DevtoolsError("maxPageSize must be a positive integer", "ERR_PRISM_DEVTOOLS_OPTIONS");
  }
  const login = token === undefined ? undefined : new DevtoolsLogin();
  const context: RouteContext = {
    agent,
    redactor: agent.config.redactor,
    feeds: new Set(),
    keepAliveMs: options.keepAliveMs,
    maxStalledMs: options.maxStalledMs,
    maxPageSize,
    lifecycle: options.lifecycle,
  };
  let gate: HostOriginGate;
  const server = Bun.serve({
    hostname,
    port: options.port ?? DEVTOOLS_DEFAULT_PORT,
    fetch: (request) => handle(request, context, token, login, gate),
  });
  // A unix-socket server reports no hostname/port; fall back to the requested values.
  const boundHostname = server.hostname ?? hostname;
  const boundPort = server.port ?? options.port ?? DEVTOOLS_DEFAULT_PORT;
  // An omitted list defaults to the bound loopback host:port pairs and origins; an empty list refuses everything.
  gate = hostOriginGate({
    ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
    loopback: { port: boundPort },
  });
  const displayHost = boundHostname.includes(":") ? `[${boundHostname}]` : boundHostname;
  const url = `http://${displayHost}:${boundPort}`;
  return {
    url,
    hostname: boundHostname,
    port: boundPort,
    loginUrl: () => (login ? `${url}/?code=${login.mintCode()}` : undefined),
    async close() {
      if (context.lifecycle) await context.lifecycle.drain();
      const closing = [...context.feeds].map((closeFeed) => closeFeed());
      context.feeds.clear();
      await Promise.all(closing);
      await server.stop(true);
    },
  };
}

async function handle(
  request: Request,
  context: RouteContext,
  token: string | undefined,
  login: DevtoolsLogin | undefined,
  gate: HostOriginGate,
): Promise<Response> {
  const probe = await context.lifecycle?.respond(request);
  if (probe) return probe;
  const refused = gate(request);
  if (refused) return hostOriginRefusalResponse(refused);
  const url = new URL(request.url);
  if (login && request.method === "GET" && url.pathname === "/" && url.searchParams.has("code")) {
    return exchangeCode(login, url.searchParams.get("code") ?? "");
  }
  if (
    token !== undefined &&
    !bearerMatches(request.headers.get("authorization"), token) &&
    !login?.accepts(request.headers.get("cookie"))
  ) {
    return unauthorized();
  }
  if (context.lifecycle && !context.lifecycle.admit()) {
    return errorResponse(503, "ERR_PRISM_DEVTOOLS_DRAINED", "Devtools server is draining", { "retry-after": "5" });
  }
  try {
    return await route(request, url, context);
  } catch (error) {
    if (isSessionNotFound(error)) return errorResponse(404, "ERR_PRISM_DEVTOOLS_NOT_FOUND", "Session not found");
    if (error instanceof DevtoolsError) return errorResponse(error.status, error.code, error.message);
    return errorResponse(500, "ERR_PRISM_DEVTOOLS", "Devtools request failed");
  }
}

/** Trades a one-time code for a session cookie, then redirects to `/` so the code leaves the address bar. */
function exchangeCode(login: DevtoolsLogin, code: string): Response {
  const id = login.exchange(code);
  if (id === undefined) return unauthorized();
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": DevtoolsLogin.cookie(id),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function unauthorized(): Response {
  return errorResponse(401, "ERR_PRISM_DEVTOOLS_UNAUTHORIZED", "Unauthorized: open a fresh login URL from the devtools host", {
    "www-authenticate": 'Bearer realm="prism-devtools"',
  });
}

async function route(request: Request, url: URL, context: RouteContext): Promise<Response> {
  const { method } = request;
  const path = url.pathname;
  if (method === "GET" && path === "/") return inspectorPageResponse();
  if (method === "GET" && path === "/assets/inspector.js") return inspectorScriptResponse();
  if (method === "GET" && path === "/api/inspect") return json(context, context.agent.inspect());
  if (method === "GET" && path === "/api/sessions") {
    return json(context, await context.agent.sessions.list(listQuery(url)));
  }
  if (method === "GET" && path === "/api/replay") {
    return json(context, await entriesPage(context, requiredParam(url, "session"), url));
  }
  if (method === "POST" && path === "/api/compare") {
    return json(context, parseInspectorCompareBody(await compareBody(request)));
  }
  if (method === "GET" && path === "/api/events") {
    return eventStream(context, url.searchParams.get("session"));
  }
  const match = /^\/api\/sessions\/([^/]+)(\/entries)?$/.exec(path);
  if (method === "GET" && match) {
    const id = decodeSegment(match[1]!);
    if (match[2]) {
      const page = await entriesPage(context, id, url, context.maxPageSize);
      return json(context, {
        sessionId: id,
        entries: page.items,
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      });
    }
    const summary = await context.agent.sessions.get(id);
    if (summary === undefined) return errorResponse(404, "ERR_PRISM_DEVTOOLS_NOT_FOUND", "Session not found");
    return json(context, summary);
  }
  return errorResponse(404, "ERR_PRISM_DEVTOOLS_NOT_FOUND", "Not found");
}

/**
 * One page of a session's entries, at most `maxPageSize`. A read opens its own handle and closes it; another
 * open handle of the id keeps its session state. The public `Agent` has no paged entry read, so the page is
 * cut from the branch the handle loads.
 */
async function entriesPage(context: RouteContext, id: string, url: URL, defaultLimit?: number) {
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const limit = limitParam(url, context.maxPageSize) ?? defaultLimit;
  const session = await context.agent.session({ id });
  try {
    const page = replayPage(await session.entries(), {
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
      maxLimit: context.maxPageSize,
    });
    // The raw vendor blocks (`wire`) serve the next model request only.
    return {
      ...page,
      items: page.items.map((entry) => (entry.message ? { ...entry, message: messageWithoutWire(entry.message) } : entry)),
    };
  } finally {
    await session.close();
  }
}

/** Every JSON body passes the agent's redactor, so no route can return a secret the agent holds. */
function json(context: RouteContext, body: unknown, status = 200): Response {
  const safe = context.redactor ? context.redactor.redact(body) : body;
  return new Response(JSON.stringify(safe), { status, headers: JSON_HEADERS });
}

function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

/**
 * Server-sent events: `agent` for `agent.subscribe()`, and `session` for the `?session=` session's
 * `subscribe()`. Both subscriptions open when the request arrives. A client disconnect or `close()`
 * ends them, and a failing source ends only its own feed.
 */
async function eventStream(context: RouteContext, sessionId: string | null): Promise<Response> {
  // Opens the session first, so an unknown id fails before any agent subscription exists.
  // The feed owns that handle and closes it when the feed ends.
  const session = sessionId === null ? undefined : await context.agent.session({ id: sessionId });
  const sources: Array<{ name: string; events: AsyncIterable<AgentEvent> }> = [{ name: "agent", events: context.agent.subscribe() }];
  // A Session's subscribers belong to that Session object. This feed sees runs started through the object
  // the route opened, and `acrossRuns` keeps it open across them. Runs on another instance of the same id are
  // not visible through the public API; the agent feed still carries `session.opened` / `session.closed`.
  if (session) sources.push({ name: "session", events: session.subscribe({ acrossRuns: true }) });
  const feeds = context.feeds;
  const iterators = sources.map(({ name, events }) => ({ name, iterator: events[Symbol.asyncIterator]() }));
  let released: Promise<void> | undefined;
  // One writer per stream: a slow client waits (up to maxStalledMs), and its own close ends only this feed.
  const writer = createSseWriter({
    openComment: "connected",
    ...(context.keepAliveMs !== undefined ? { keepAliveMs: context.keepAliveMs } : {}),
    ...(context.maxStalledMs !== undefined ? { maxStalledMs: context.maxStalledMs } : {}),
    onClose: () => {
      feeds.delete(close);
      for (const { iterator } of iterators) void iterator.return?.();
      released ??= session
        ? session.close().catch(ignore("the feed is closing; a session close failure has no reader"))
        : Promise.resolve();
      return released;
    },
  });
  const close = async (): Promise<void> => {
    await writer.close();
  };
  feeds.add(close);
  let live = iterators.length;
  for (const { name, iterator } of iterators) {
    void (async () => {
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done || writer.closed) break;
          const event = context.redactor ? context.redactor.redact(next.value) : next.value;
          if (!(await writer.write({ event: name, data: JSON.stringify(event) }))) break;
        }
      } catch {
        // A failed source ends its own feed; the others keep streaming.
      } finally {
        live -= 1;
        if (live === 0) void close();
      }
    })();
  }
  return writer.response();
}

/** The compare body, bounded before it is read: a declared or streamed body past the cap is refused with 413. */
async function compareBody(request: Request): Promise<string> {
  try {
    return new TextDecoder().decode(await readBoundedBody(request, MAX_COMPARE_BYTES, request.signal));
  } catch (error) {
    if (error instanceof BodyReadError && error.reason === "too_large")
      throw new DevtoolsError("compare body too large", "ERR_PRISM_DEVTOOLS_LIMIT", 413);
    if (error instanceof BodyReadError && error.reason === "missing") return "";
    throw error;
  }
}

function listQuery(url: URL): { cursor?: string; limit?: number } {
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const limit = limitParam(url, SESSION_LIST_MAX_LIMIT);
  return { ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) };
}

function limitParam(url: URL, max: number): number | undefined {
  const raw = url.searchParams.get("limit");
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new DevtoolsError(`limit must be an integer from 1 to ${max}`, "ERR_PRISM_DEVTOOLS_QUERY");
  }
  return value;
}

function requiredParam(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (!value) throw new DevtoolsError(`${name} query parameter is required`, "ERR_PRISM_DEVTOOLS_QUERY");
  return value;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new DevtoolsError("malformed path segment", "ERR_PRISM_DEVTOOLS_QUERY");
  }
}
