import { type JsonObject, type Principal } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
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
import { serve } from "bun";
import { resolveToken } from "../auth.js";
import { createChannel } from "../channel.js";
import { jsonRpcCodeOf, RemoteError } from "../errors.js";
import { closeServerSessions, type ServedAgent, type ServerState, serveConnection } from "../serve.js";
import type { RemoteTransport } from "../transport.js";

export interface NetworkTransport {
  readonly kind: "websocket" | "http";
  readonly hostname?: string;
  readonly port?: number;
  readonly allowedHosts?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly maxRequestBytes?: number;
  readonly token?: string;
  /** Optional process lifecycle: health/readiness probes, new-run refusal while draining, and tracked run drain. */
  readonly lifecycle?: HostLifecycle;
}
const rejection = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: code }, { status, headers });

/**
 * Authenticates one request. `expiresAt` (ISO time) is when the credential stops being valid: the connection gets
 * `reauth_required` shortly before, then closes. An unreadable or past `expiresAt` refuses the request.
 */
export type Authenticate = (
  request: Request,
) => { principal: Principal; expiresAt?: string } | undefined | Promise<{ principal: Principal; expiresAt?: string } | undefined>;

/** An accepted credential: its principal and, in epoch ms, when it expires. */
interface Identity {
  readonly principal: Principal;
  readonly expiresAt?: number;
}

/** What a connection keeps of its credential, so `auth.refresh` can run `authenticate` again. */
export interface ConnectionCredential {
  readonly expiresAt?: number;
  /** `authenticate` on the connection's opening request with `token` as its bearer value; `undefined` when refused. */
  refresh(token: string): Promise<Identity | undefined>;
}

/** `authenticate`, failing closed: no usable principal or an unreadable or past expiry is `undefined`. A throw propagates. */
async function identify(authenticate: Authenticate, request: Request): Promise<Identity | undefined> {
  const identity = await authenticate(request);
  const principal = identity?.principal;
  if (!principal || typeof principal.id !== "string" || !principal.id || typeof principal.kind !== "string" || !principal.kind)
    return undefined;
  if (identity.expiresAt === undefined) return { principal };
  const expiresAt = typeof identity.expiresAt === "string" ? Date.parse(identity.expiresAt) : Number.NaN;
  return expiresAt > Date.now() ? { principal, expiresAt } : undefined;
}

/** The opening request with another bearer value. Its cookies are dropped, so the old session cannot answer for the new token. */
function credentialOf(authenticate: Authenticate, request: Request, identity: Identity): ConnectionCredential {
  const { url } = request;
  const opening = new Headers(request.headers);
  return {
    ...(identity.expiresAt !== undefined ? { expiresAt: identity.expiresAt } : {}),
    async refresh(token) {
      const headers = new Headers(opening);
      headers.delete("cookie");
      try {
        headers.set("authorization", `Bearer ${token}`);
        return await identify(authenticate, new Request(url, { headers }));
      } catch {
        return undefined;
      }
    },
  };
}

export function serveNetwork(state: ServerState, options: NetworkTransport, authenticate?: Authenticate): ServedAgent {
  const hostname = options.hostname ?? "127.0.0.1";
  if (!isLoopbackHostname(hostname) && !authenticate)
    throw new RemoteError("unauthenticated_bind", "unauthenticated_bind: public binds require authenticate");
  const cap = options.maxRequestBytes ?? state.limits.maxFrameBytes;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > state.limits.maxFrameBytes) throw new RemoteError("limit", "invalid maxRequestBytes");
  const resolved = authenticate ? undefined : resolveToken(options.token);
  let token: string | undefined = typeof resolved === "string" ? resolved : undefined;
  const ready = Promise.resolve(resolved).then((value) => {
    token = value;
    if (!server && !stopped) server = start();
  });
  void ready.catch(ignore("unhandled-rejection guard: keyring resolution finishes before the listener is created"));
  type Connection = {
    transport: RemoteTransport;
    push(text: string): void;
    principal?: Principal;
    credential?: ConnectionCredential;
    pending: Map<string | number, (response: Response) => void>;
    /** WebSocket: Bun wrote out the buffered data. */
    drain?: () => void;
  };
  const connections = new Map<string, Connection>();
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let stopped = false;
  const make = (
    send: (frame: JsonObject) => void | Promise<void>,
    shutdown: () => void,
    principal?: Principal,
    credential?: ConnectionCredential,
  ): Connection => {
    let end!: () => void;
    const gone = new Promise<void>((resolve) => {
      end = resolve;
    });
    const queue = createChannel<string>(state.limits.maxQueuedEvents);
    let ended = false;
    const pending = new Map<string | number, (response: Response) => void>();
    const transport: RemoteTransport = {
      closed: gone,
      frames: () => queue,
      async send(frame) {
        if (ended) throw new RemoteError("disconnected", "connection closed");
        if ("id" in frame && !("method" in frame) && (typeof frame.id === "string" || typeof frame.id === "number")) {
          const reply = pending.get(frame.id);
          if (reply) {
            pending.delete(frame.id);
            reply(Response.json(frame));
            return;
          }
        }
        await send(frame);
      },
      async close() {
        if (ended) return;
        ended = true;
        queue.end();
        for (const reply of pending.values()) reply(rejection(410, "disconnected"));
        pending.clear();
        shutdown();
        end();
      },
    };
    return {
      transport,
      pending,
      ...(principal ? { principal } : {}),
      ...(credential ? { credential } : {}),
      push(text) {
        queue.push(text);
        if (queue.ended) void transport.close();
      },
    };
  };
  const attach = (id: string, connection: Connection) => {
    connections.set(id, connection);
    serveConnection(state, connection.transport, {
      ...(connection.principal ? { principal: connection.principal } : {}),
      ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
      ...(connection.credential ? { credential: connection.credential } : {}),
    });
    void connection.transport.closed.then(() => connections.delete(id));
  };
  let upgrades = 0;
  // Built on the first request, once the bound port is known: an omitted list defaults to loopback on that port.
  let gate: HostOriginGate | undefined;
  const start = () =>
    serve({
      hostname,
      port: options.port ?? 0,
      maxRequestBodySize: 16 * 1024 * 1024,
      async fetch(request, server) {
        const probe = await options.lifecycle?.respond(request);
        if (probe) return probe;
        gate ??= hostOriginGate({
          ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
          ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
          loopback: { port: server.port ?? 0 },
        });
        const refused = gate(request);
        if (refused) return rejection(403, refused);
        let identity: Identity | undefined;
        try {
          await ready;
          if (authenticate) {
            identity = await identify(authenticate, request);
            if (!identity) return rejection(401, "unauthorized");
          } else if (!token || !bearerMatches(request.headers.get("authorization"), token)) return rejection(401, "unauthorized");
        } catch {
          return rejection(401, "unauthorized");
        }
        if (options.lifecycle && !options.lifecycle.admit()) return rejection(503, "busy", { "retry-after": "5" });
        if (stopped) return rejection(503, "disconnected");
        const url = new URL(request.url);
        const credential = authenticate && identity ? credentialOf(authenticate, request, identity) : undefined;
        if (options.kind === "websocket") {
          if (connections.size + upgrades >= state.limits.maxConnections) return rejection(503, "busy");
          const id = crypto.randomUUID();
          upgrades++;
          if (server.upgrade(request, { data: { id, principal: identity?.principal, credential } })) return;
          upgrades--;
          return rejection(400, "invalid_frame");
        }
        if (request.method === "GET" && url.pathname === "/events") {
          if (connections.size >= state.limits.maxConnections) return rejection(503, "busy");
          const id = crypto.randomUUID();
          let connection: Connection;
          // Backpressure waits for the client; a client that reads nothing for maxStalledMs is closed.
          const writer = createSseWriter({
            highWaterMark: state.limits.maxQueuedEvents,
            keepAliveMs: state.limits.keepAliveMs,
            maxStalledMs: state.limits.maxStalledMs,
            openComment: "connected",
            signal: request.signal,
            onClose: () => connection?.transport.close(),
          });
          connection = make(
            async (frame) => {
              if (!(await writer.write(JSON.stringify(frame)))) throw new RemoteError("disconnected", "connection closed");
            },
            () => void writer.close(),
            identity?.principal,
            credential,
          );
          attach(id, connection);
          const body = writer.stream;
          return new Response(body, {
            headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-prism-connection": id },
          });
        }
        if (request.method === "POST" && url.pathname === "/rpc") {
          let text: string;
          try {
            text = new TextDecoder().decode(await readBoundedBody(request, cap, request.signal));
          } catch (error) {
            if (error instanceof BodyReadError && error.reason === "missing") text = "";
            else return rejection(413, "body_too_large");
          }
          const connection = connections.get(url.searchParams.get("connection") ?? "");
          if (!connection) return rejection(404, "disconnected");
          // A connection id is not authentication: every POST must have the same principal.
          if (connection.principal?.id !== identity?.principal.id || connection.principal?.kind !== identity?.principal.kind)
            return rejection(401, "unauthorized");
          let frame: JsonObject;
          try {
            frame = JSON.parse(text);
          } catch {
            connection.push(text);
            return new Response(null, { status: 202 });
          }
          // Checked before routing: a request the dispatcher would answer with id `null` must not wait on its own id (HP-15).
          if (frame === null || typeof frame !== "object" || Array.isArray(frame) || frame.jsonrpc !== "2.0") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: jsonRpcCodeOf("invalid_frame"),
                  message: "frame is not a JSON-RPC 2.0 object",
                  data: { code: "invalid_frame" },
                },
              },
              { status: 400 },
            );
          }
          if (typeof frame.method === "string" && (typeof frame.id === "string" || typeof frame.id === "number")) {
            if (connection.pending.has(frame.id) || connection.pending.size >= state.limits.maxPendingRequests)
              return rejection(409, "busy");
            return new Promise<Response>((resolve) => {
              connection.pending.set(frame.id as string | number, resolve);
              connection.push(text);
            });
          }
          connection.push(text);
          return new Response(null, { status: 202 });
        }
        return rejection(404, "not_found");
      },
      websocket: {
        data: {} as { id: string; principal: Principal | undefined; credential: ConnectionCredential | undefined },
        maxPayloadLength: state.limits.maxFrameBytes,
        backpressureLimit: state.limits.maxFrameBytes,
        closeOnBackpressureLimit: true,
        idleTimeout: Math.max(1, Math.ceil(state.limits.keepAliveMs / 1000)),
        open(ws) {
          upgrades--;
          // `-1`: enqueued under backpressure, so the next frame waits for `drain`; `0`: dropped, the connection is unusable.
          let backlog: Promise<void> | undefined;
          let drained: (() => void) | undefined;
          const drain = () => {
            const wake = drained;
            backlog = undefined;
            drained = undefined;
            wake?.();
          };
          const connection = make(
            async (frame) => {
              while (backlog) await backlog;
              const sent = ws.send(JSON.stringify(frame));
              if (sent === 0) {
                void connection.transport.close();
                throw new RemoteError("disconnected", "connection closed");
              }
              if (sent === -1)
                backlog = new Promise<void>((resolve) => {
                  drained = resolve;
                });
            },
            () => {
              drain();
              ws.close();
            },
            ws.data.principal,
            ws.data.credential,
          );
          connection.drain = drain;
          attach(ws.data.id, connection);
        },
        message(ws, message) {
          connections.get(ws.data.id)?.push(typeof message === "string" ? message : message.toString());
        },
        drain(ws) {
          connections.get(ws.data.id)?.drain?.();
        },
        close(ws) {
          void connections.get(ws.data.id)?.transport.close();
        },
      },
    });
  let server: ReturnType<typeof start> | undefined = resolved instanceof Promise ? undefined : start();
  return {
    endpointId: state.endpointId,
    closed,
    ready,
    get token() {
      return token;
    },
    get url() {
      return server
        ? `${options.kind === "websocket" ? "ws" : "http"}://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`
        : undefined;
    },
    async close() {
      stopped = true;
      if (options.lifecycle) await options.lifecycle.drain();
      await Promise.all([...connections.values()].map((c) => c.transport.close()));
      await server?.stop(true);
      await closeServerSessions(state);
      finish();
    },
  };
}
