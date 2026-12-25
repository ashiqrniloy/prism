import type { JsonObject, JsonValue, Logger } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { hostErrorBody } from "@arnilo/prism-hosts/kit";
import { isRemoteErrorCode, jsonRpcCodeOf, RemoteError, type RemoteErrorCode } from "./errors.js";
import { MIN_FRAME_BYTES, type RemoteLimitOptions, resolveRemoteLimits } from "./limits.js";
import {
  type InitializeParams,
  type InitializeResult,
  isSupportedProtocol,
  knownCapabilities,
  REMOTE_PROTOCOL,
  type RemoteCapabilities,
} from "./protocol.js";
import type { RemoteTransport } from "./transport.js";

export type RemoteHandler = (params: JsonObject, context: DispatcherContext) => Promise<JsonValue | undefined> | JsonValue | undefined;

export type RemoteNotificationHandler = (params: JsonObject) => void;

export interface DispatcherContext {
  /** Capabilities both sides declared and this protocol knows. Empty before `initialize`. */
  readonly capabilities: RemoteCapabilities;
}

export interface DispatcherOptions {
  readonly transport: RemoteTransport;
  /** A server refuses every request except `initialize` until one succeeds. */
  readonly role: "client" | "server";
  /** Capabilities this side offers. */
  readonly capabilities?: RemoteCapabilities;
  readonly limits?: RemoteLimitOptions;
  /** Server only: builds the `initialize` result (the dispatcher adds `protocol` and `capabilities`). */
  readonly onInitialize?: (
    params: InitializeParams,
    negotiated: RemoteCapabilities,
  ) => Promise<Omit<InitializeResult, "protocol" | "capabilities">> | Omit<InitializeResult, "protocol" | "capabilities">;
  readonly requests?: Readonly<Record<string, RemoteHandler>>;
  readonly notifications?: Readonly<Record<string, RemoteNotificationHandler>>;
  /** Receives the text of an error the peer is not sent (the peer gets `Internal error` and a correlation id). */
  readonly logger?: Logger;
}

export interface Dispatcher {
  /** Sends a request and resolves with its result. Rejects with `RemoteError`. */
  request(method: string, params?: JsonObject): Promise<JsonValue>;
  notify(method: string, params?: JsonObject): Promise<void>;
  /** Client side: negotiates `prism.remote/1` and returns the server's result. */
  initialize(): Promise<InitializeResult>;
  readonly capabilities: RemoteCapabilities;
  readonly initialized: boolean;
  close(reason?: string): Promise<void>;
  readonly closed: Promise<void>;
}

/** A frame over the connection's outbound bound, refused before it reaches the transport (plan 247 Task 6). */
export class FrameTooLargeError extends RemoteError {
  readonly bytes: number;

  constructor(bytes: number, bound: number) {
    super("frame_too_large", `outbound frame of ${bytes} bytes exceeds ${bound}`);
    this.bytes = bytes;
  }
}

interface Pending {
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (error: Error) => void;
}

export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { transport, role } = options;
  const limits = resolveRemoteLimits(options.limits);
  const offered = knownCapabilities(options.capabilities);
  const requests = options.requests ?? {};
  const notifications = options.notifications ?? {};
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let inFlight = 0;
  let negotiated: RemoteCapabilities = {};
  let initialized = false;
  /** Server: set from the first `initialize` that passes validation until it fails, so a second one is refused even mid-flight (HP-04). */
  let initializing = false;
  let ended = false;
  /** Every outbound frame fits this: the own `maxFrameBytes`, lowered by a server to the client's announced inbound limit at `initialize`. */
  let outboundBytes = limits.maxFrameBytes;

  const failPending = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const send = async (frame: JsonObject): Promise<void> => {
    // Measured here, so every transport refuses an oversized frame the same way (WebSocket and SSE do not check).
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (bytes > outboundBytes) throw new FrameTooLargeError(bytes, outboundBytes);
    try {
      await transport.send(frame);
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError("disconnected", "transport send failed");
    }
  };

  const sendError = async (id: JsonValue, code: RemoteErrorCode, message: string, data?: JsonObject) => {
    await send({ jsonrpc: "2.0", id, error: { code: jsonRpcCodeOf(code), message, data: { code, ...data } } });
  };

  const context = (): DispatcherContext => ({ capabilities: negotiated });

  async function handleRequest(id: JsonValue, method: string, params: JsonObject): Promise<void> {
    if (inFlight >= limits.maxConcurrentRequests) {
      await sendError(id, "busy", `more than ${limits.maxConcurrentRequests} concurrent requests`).catch(
        ignore("a busy reply on a closed transport has no reader"),
      );
      return;
    }
    inFlight++;
    try {
      if (method === "initialize" && role === "server") {
        await handleInitialize(id, params);
        return;
      }
      if (role === "server" && !initialized) {
        await sendError(id, "not_initialized", "initialize must succeed before other calls");
        return;
      }
      const handler = Object.hasOwn(requests, method) ? requests[method] : undefined;
      if (!handler) {
        await sendError(id, "method_not_found", "unknown method");
        return;
      }
      const result = await handler(params, context());
      await send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      await respondError(id, error);
    } finally {
      inFlight--;
    }
  }

  async function handleInitialize(id: JsonValue, params: JsonObject): Promise<void> {
    // One `initialize` per connection: a repeat would rebind host UI, agent events and re-run `authorize` (HP-04).
    if (initialized || initializing) {
      await sendError(id, "invalid_request", "already initialized");
      return;
    }
    if (!isSupportedProtocol(params.protocol)) {
      await sendError(id, "protocol_unsupported", `supported protocol: ${REMOTE_PROTOCOL}`, { supported: REMOTE_PROTOCOL });
      return;
    }
    const announced = params.maxFrameBytes;
    if (announced !== undefined && (typeof announced !== "number" || !Number.isSafeInteger(announced) || announced < MIN_FRAME_BYTES)) {
      await sendError(id, "invalid_params", `maxFrameBytes must be a safe integer of at least ${MIN_FRAME_BYTES}`);
      return;
    }
    const peer = knownCapabilities(params.capabilities);
    const agreed: Record<string, boolean> = {};
    for (const name of Object.keys(peer)) if ((offered as Record<string, boolean | undefined>)[name]) agreed[name] = true;
    initializing = true;
    let body: Omit<InitializeResult, "protocol" | "capabilities"> | undefined;
    try {
      body = await options.onInitialize?.(params as unknown as InitializeParams, agreed as RemoteCapabilities);
    } finally {
      initializing = false;
    }
    // The client's limit can only lower the server's bound.
    if (typeof announced === "number") outboundBytes = Math.min(outboundBytes, announced);
    negotiated = agreed as RemoteCapabilities;
    initialized = true;
    await send({
      jsonrpc: "2.0",
      id,
      result: { ...(body as unknown as JsonObject | undefined), protocol: REMOTE_PROTOCOL, capabilities: agreed },
    });
  }

  async function respondError(id: JsonValue, error: unknown): Promise<void> {
    try {
      // A RemoteError carries caller text; anything else (a store, a hook, a bug) is logged, not sent (HP-S6).
      const body = hostErrorBody(error, {
        ...(options.logger ? { logger: options.logger } : {}),
        context: "remote.request",
        expose: (value) => (value instanceof RemoteError ? { code: value.code, message: value.message } : undefined),
      });
      const code = isRemoteErrorCode(body.code) ? body.code : "internal_error";
      await sendError(id, code, body.message, body.correlationId ? { correlationId: body.correlationId } : undefined);
    } catch {
      // The transport is gone; the peer sees the disconnect.
    }
  }

  function handleResponse(frame: JsonObject): void {
    const id = frame.id;
    if (typeof id !== "number") return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    const failure = frame.error;
    if (failure !== undefined && failure !== null && typeof failure === "object" && !Array.isArray(failure)) {
      const body = failure as JsonObject;
      const data = body.data;
      const code = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as JsonObject).code : undefined;
      entry.reject(
        new RemoteError(
          isRemoteErrorCode(code) ? code : "internal_error",
          typeof body.message === "string" ? body.message : "remote error",
        ),
      );
      return;
    }
    entry.resolve((frame.result ?? null) as JsonValue);
  }

  const reject = (id: JsonValue, code: RemoteErrorCode, message: string, data?: JsonObject) =>
    sendError(id, code, message, data).catch(ignore("an error reply on a closed transport has no reader"));

  async function onFrame(text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > limits.maxFrameBytes) {
      await reject(null, "frame_too_large", `frame exceeds ${limits.maxFrameBytes} bytes`, { bytes });
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      await send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error", data: { code: "invalid_frame", bytes } },
      }).catch(ignore("a parse-error reply on a closed transport has no reader"));
      return;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value) || (value as JsonObject).jsonrpc !== "2.0") {
      await reject(null, "invalid_frame", "frame is not a JSON-RPC 2.0 object", { bytes });
      return;
    }
    const frame = value as JsonObject;
    const params = frame.params;
    const isObject = params !== null && typeof params === "object" && !Array.isArray(params);
    const object: JsonObject = isObject ? (params as JsonObject) : {};
    if (typeof frame.method === "string") {
      if (frame.id === undefined || frame.id === null) {
        if ((params === undefined || isObject) && Object.hasOwn(notifications, frame.method)) notifications[frame.method]?.(object);
        return;
      }
      if (typeof frame.id !== "string" && typeof frame.id !== "number") {
        await reject(null, "invalid_frame", "request id must be a string or number");
        return;
      }
      if (params !== undefined && !isObject) {
        await reject(frame.id, "invalid_params", "params must be an object");
        return;
      }
      // Handlers run concurrently; the read loop never waits on one.
      void handleRequest(frame.id, frame.method, object);
      return;
    }
    if (frame.result !== undefined || frame.error !== undefined) {
      handleResponse(frame);
      return;
    }
    await reject(null, "invalid_frame", "frame has no method, result, or error", { bytes });
  }

  async function loop(): Promise<void> {
    try {
      for await (const item of transport.frames()) {
        if (typeof item === "string") await onFrame(item);
        else await reject(null, "frame_too_large", `frame exceeds ${limits.maxFrameBytes} bytes`);
      }
    } catch {
      // A broken transport ends the loop like a clean close.
    } finally {
      ended = true;
      failPending(new RemoteError("disconnected", "connection closed"));
      await transport.close().catch(ignore("the ended transport may already be closed"));
    }
  }
  void loop();

  const request = async (method: string, params: JsonObject = {}): Promise<JsonValue> => {
    if (ended) throw new RemoteError("disconnected", "connection closed");
    if (pending.size >= limits.maxPendingRequests) throw new RemoteError("busy", `more than ${limits.maxPendingRequests} pending requests`);
    const id = nextId++;
    const result = new Promise<JsonValue>((resolve, rejectPending) => pending.set(id, { resolve, reject: rejectPending }));
    try {
      await send({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      pending.delete(id);
      throw error;
    }
    return result;
  };

  return {
    request,
    async notify(method, params = {}) {
      if (ended) throw new RemoteError("disconnected", "connection closed");
      await send({ jsonrpc: "2.0", method, params });
    },
    async initialize() {
      const result = (await request("initialize", {
        protocol: REMOTE_PROTOCOL,
        capabilities: offered as JsonObject,
        maxFrameBytes: limits.maxFrameBytes,
      })) as unknown as InitializeResult;
      if (!isSupportedProtocol(result?.protocol)) throw new RemoteError("protocol_unsupported", `supported protocol: ${REMOTE_PROTOCOL}`);
      negotiated = knownCapabilities(result.capabilities);
      initialized = true;
      return result;
    },
    get capabilities() {
      return negotiated;
    },
    get initialized() {
      return initialized;
    },
    async close(reason) {
      ended = true;
      failPending(new RemoteError("disconnected", "connection closed"));
      await transport.close(reason);
    },
    closed: transport.closed,
  };
}
