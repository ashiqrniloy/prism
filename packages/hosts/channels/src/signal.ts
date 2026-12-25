// Plan 079 Task 7: experimental signal-cli v0.14.8 Unix-socket adapter. Importing and
// construction are inert: hosts run and supervise signal-cli; this code only connects on start().
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import type { Agent, OwnershipScope } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import { connectionStores, createConnectionHandle, createConnectionHealth, platformLimit, safeReport } from "./adapter-kit.js";
import { retryableAdmission } from "./admission.js";
import type { LeaseRecord } from "./checkpoint-contract.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "./connect-options.js";
import { deliverFiles } from "./outbound-files.js";
import { assertTextFormat } from "./render.js";
import { createChannelRuntime } from "./runtime.js";
import { ChannelAuthorizeRequiredError, createChannelRedactor, resolveChannelSecretRef } from "./secret-ref.js";
import {
  assertSignalPolicy,
  attachmentUri,
  integer,
  notificationEvent,
  receiverKey,
  replyMessages,
  rpcFailureReason,
  rpcId,
  SIGNAL_CLI_VERSION,
  SIGNAL_COMMANDS_CODE_UNITS,
  SIGNAL_TEXT_CODE_UNITS,
  type SignalAdapterHealth,
  type SignalAdapterOptions,
  SignalDeliveryUnknownError,
  SignalLineReader,
  type SignalPolicyGate,
  SignalRpcError,
  SignalTransportError,
  serviceId,
  validateSignalOptions,
} from "./signal-wire.js";
import { scopeOf } from "./state.js";
import type { ChannelAdapter, ChannelConnectionHandle, ChannelReceive, ChannelSendResult } from "./types.js";

export { CHANNEL_POLICY_REQUIRED_CODE, ChannelPolicyRequiredError } from "./secret-ref.js";
export { SIGNAL_CLI_VERSION, type SignalAdapterHealth, type SignalAdapterOptions, type SignalPolicyGate } from "./signal-wire.js";
export type { ChannelConnectionHandle };

const limit = platformLimit("Signal");

const DEFAULT_FRAME_BYTES = 128 * 1024;
const DEFAULT_PENDING_REQUESTS = 16;
const DEFAULT_PENDING_EVENTS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/** signal-cli answers a `send` only after it has uploaded the attachment. */
const FILE_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_LEASE_TTL_MS = 90_000;
const RECEIVER_LEASE_NAMESPACE = "prism.channels.v1.signal.receiver";
const RECEIVER_READY_NAMESPACE = "prism.channels.v1.signal.receiver";

/** Channel adapter plus bounded, payload-free bridge/subscription/account status. */
export type SignalAdapter = ChannelAdapter & { health(): SignalAdapterHealth };

type Pending = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

/**
 * Creates a Node-only adapter for an externally supervised, manual-receive signal-cli v0.14.8
 * Unix socket. It exposes only subscribe/unsubscribe/send JSON-RPC methods and never spawns,
 * registers, links, trusts identities, or opens a TCP/HTTP bridge.
 */
export function createSignalAdapter(options: SignalAdapterOptions): SignalAdapter {
  validateSignalOptions(options);
  assertTextFormat(options.format, "Signal");
  const maxFrameBytes = limit(options.maxFrameBytes, DEFAULT_FRAME_BYTES, 1024, "maxFrameBytes");
  const maxPendingRequests = limit(options.maxPendingRequests, DEFAULT_PENDING_REQUESTS, 1, "maxPendingRequests");
  const maxPendingEvents = limit(options.maxPendingEvents, DEFAULT_PENDING_EVENTS, 1, "maxPendingEvents");
  const requestTimeoutMs = limit(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 100, "requestTimeoutMs");
  const reconnectDelayMs = limit(options.reconnectDelayMs, DEFAULT_RECONNECT_DELAY_MS, 1, "reconnectDelayMs");
  const maxReconnectDelayMs = limit(options.maxReconnectDelayMs, DEFAULT_MAX_RECONNECT_DELAY_MS, reconnectDelayMs, "maxReconnectDelayMs");
  const leaseTtlMs = limit(options.leaseTtlMs, DEFAULT_LEASE_TTL_MS, 5_000, "leaseTtlMs");
  const ownerId = `signal-receiver-${randomUUID()}`;
  const connect = options.connect ?? ((socketPath: string) => createConnection(socketPath));
  const pending = new Map<string, Pending>();
  let health: SignalAdapterHealth = { bridge: "unavailable", subscription: "inactive", account: "unverified" };
  let socket: Socket | undefined;
  let lease: LeaseRecord | undefined;
  let controller: AbortController | undefined;
  let renewTimer: ReturnType<typeof setInterval> | undefined;
  let reconnecting: Promise<void> | undefined;
  let receive: ChannelReceive | undefined;
  let subscription: number | undefined;
  let accepting = false;
  let queuedEvents = 0;
  let nextRequestId = 0;
  let stopped = false;

  const reportState = safeReport(options.onReceiverState);

  function setHealth(next: Partial<SignalAdapterHealth>): void {
    health = { ...health, ...next };
  }

  function rejectPending(error: Error): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function rpcParams(params: Record<string, unknown>): Record<string, unknown> {
    return options.multiAccount ? { account: options.account, ...params } : params;
  }

  function write(payload: Record<string, unknown>, fileChars = 0): void {
    const current = socket;
    const frame = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
    if (current === undefined || current.destroyed || !current.writable) throw new SignalTransportError();
    if (frame.byteLength > maxFrameBytes + fileChars) throw new RangeError("Signal JSON-RPC request exceeds maxFrameBytes");
    try {
      current.write(frame);
    } catch {
      throw new SignalTransportError();
    }
  }

  function notify(method: "unsubscribeReceive", params: Record<string, unknown>): void {
    write({ jsonrpc: "2.0", method, params: rpcParams(params) });
  }

  /** `fileChars`: the size of an attachment in `params`, already bounded by the channel limits, on top of `maxFrameBytes`. */
  function request(
    method: "subscribeReceive" | "unsubscribeReceive" | "send",
    params: Record<string, unknown>,
    fileChars = 0,
  ): Promise<unknown> {
    if (pending.size >= maxPendingRequests)
      return Promise.reject(new RangeError("Signal pending JSON-RPC requests exceed maxPendingRequests"));
    const id = `p${++nextRequestId}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          pending.delete(id);
          reject(new SignalTransportError());
        },
        fileChars > 0 ? Math.max(requestTimeoutMs, FILE_REQUEST_TIMEOUT_MS) : requestTimeoutMs,
      );
      pending.set(id, { resolve, reject, timer });
      try {
        write({ jsonrpc: "2.0", id, method, params: rpcParams(params) }, fileChars);
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new SignalTransportError());
      }
    });
  }

  async function probeWriter(): Promise<void> {
    const current = await options.checkpoints.loadCheckpoint({
      namespace: RECEIVER_READY_NAMESPACE,
      key: receiverKey(options.connectionId),
      ...scopeOf(options.cursorOwnership),
    });
    await options.checkpoints.saveCheckpoint({
      namespace: RECEIVER_READY_NAMESPACE,
      key: receiverKey(options.connectionId),
      ...scopeOf(options.cursorOwnership),
      category: "channel-signal-receiver",
      expectedVersion: current?.version ?? 0,
      version: (current?.version ?? 0) + 1,
      value: { schema: 1, updatedAt: new Date().toISOString() },
    });
  }

  async function renew(): Promise<void> {
    const current = lease;
    const signal = controller?.signal;
    if (current === undefined || signal === undefined || signal.aborted) return;
    try {
      const renewed = await options.leases.renewLease({
        namespace: RECEIVER_LEASE_NAMESPACE,
        key: receiverKey(options.connectionId),
        ...scopeOf(options.cursorOwnership),
        ownerId,
        token: current.token,
        ttlMs: leaseTtlMs,
        signal,
      });
      if (renewed === null) throw new Error("lease lost");
      lease = renewed;
    } catch {
      accepting = false;
      setHealth({ bridge: "unavailable", subscription: "paused" });
      controller?.abort(new Error("Signal receiver lease lost"));
      reportState("stopped", { code: "ERR_PRISM_CHANNEL_LEASE", message: "Signal receiver lease was lost; receiving stopped" });
    }
  }

  async function release(): Promise<void> {
    const current = lease;
    lease = undefined;
    if (current === undefined) return;
    try {
      await options.leases.releaseLease({
        namespace: RECEIVER_LEASE_NAMESPACE,
        key: receiverKey(options.connectionId),
        ...scopeOf(options.cursorOwnership),
        ownerId,
        token: current.token,
      });
    } catch {
      // A lease expiry/release failure cannot make this process the receiver again.
    }
  }

  function pause(forAccountMismatch = false): void {
    if (!accepting && health.subscription === "paused") return;
    accepting = false;
    const currentSubscription = subscription;
    subscription = undefined;
    setHealth({ subscription: "paused", ...(forAccountMismatch ? { account: "mismatch" as const } : {}) });
    if (currentSubscription !== undefined) {
      try {
        notify("unsubscribeReceive", { subscription: currentSubscription });
      } catch {
        // Closing the socket removes this subscriber even when the unsubscribe write was ambiguous.
      }
    }
    socket?.destroy();
    if (!forAccountMismatch && receive !== undefined) startReconnect();
  }

  function enqueueNotification(message: unknown): void {
    if (options.lifecycle !== undefined && !options.lifecycle.admit()) return;
    const event = notificationEvent(message, options.connectionId, options.account, subscription);
    if (event === "account_mismatch") {
      pause(true);
      return;
    }
    if (event === undefined || !accepting || receive === undefined) return;
    if (queuedEvents >= maxPendingEvents) {
      pause();
      return;
    }
    const receiver = receive;
    queuedEvents += 1;
    void Promise.resolve()
      .then(async () => {
        if (!accepting) return;
        const admission = await receiver(event);
        if (retryableAdmission(admission)) pause();
      })
      .catch(() => pause())
      .finally(() => {
        queuedEvents -= 1;
      });
  }

  function handleMessage(message: unknown): void {
    const response = asRecord(message);
    if (response?.jsonrpc !== "2.0") throw new TypeError("Signal JSON-RPC response is malformed");
    const id = rpcId(response.id);
    if (id !== undefined) {
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      const error = asRecord(response.error);
      if (error !== undefined) {
        entry.reject(new SignalRpcError(typeof error.message === "string" ? error.message.slice(0, 256) : "rpc error"));
      } else {
        entry.resolve(response.result);
      }
      return;
    }
    if (response.method === "receive") enqueueNotification(response);
  }

  function startReconnect(): void {
    if (
      reconnecting !== undefined ||
      stopped ||
      controller?.signal.aborted ||
      (options.lifecycle !== undefined && !options.lifecycle.admit())
    )
      return;
    reconnecting = (async () => {
      let delayMs = reconnectDelayMs;
      while (!stopped && !controller?.signal.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        if (stopped || controller?.signal.aborted) return;
        try {
          await probeWriter();
          await open();
          reportState("running");
          return;
        } catch {
          delayMs = Math.min(maxReconnectDelayMs, delayMs * 2);
        }
      }
    })().finally(() => {
      reconnecting = undefined;
    });
  }

  async function open(): Promise<void> {
    const signal = controller?.signal;
    if (signal === undefined || signal.aborted) throw new SignalTransportError();
    const current = await new Promise<Socket>((resolve, reject) => {
      let candidate: Socket;
      try {
        candidate = connect(options.socketPath);
      } catch {
        reject(new SignalTransportError());
        return;
      }
      const cleanup = () => {
        candidate.removeListener("connect", onConnect);
        candidate.removeListener("error", onError);
      };
      const onConnect = () => {
        cleanup();
        resolve(candidate);
      };
      const onError = () => {
        cleanup();
        candidate.destroy();
        reject(new SignalTransportError());
      };
      candidate.once("connect", onConnect);
      candidate.once("error", onError);
      signal.addEventListener(
        "abort",
        () => {
          cleanup();
          candidate.destroy();
          reject(new SignalTransportError());
        },
        { once: true },
      );
    });
    if (signal.aborted) {
      current.destroy();
      throw new SignalTransportError();
    }
    const reader = new SignalLineReader(maxFrameBytes);
    socket = current;
    setHealth({ bridge: "connected", subscription: "inactive" });
    const disconnect = () => {
      if (socket !== current) return;
      const paused = health.subscription === "paused";
      const wasSubscribed = subscription !== undefined;
      socket = undefined;
      accepting = false;
      subscription = undefined;
      setHealth({ bridge: "unavailable", subscription: paused ? "paused" : "inactive" });
      rejectPending(new SignalTransportError());
      if (wasSubscribed && !paused && !stopped && !signal.aborted && receive !== undefined) {
        reportState("degraded", { code: "ERR_PRISM_CHANNEL_DISCONNECTED", message: "Signal daemon connection closed; reconnecting" });
        startReconnect();
      }
    };
    current.on("data", (chunk: Buffer) => {
      try {
        for (const message of reader.push(Buffer.from(chunk))) handleMessage(message);
      } catch {
        current.destroy();
      }
    });
    current.on("error", () => {
      current.destroy();
      disconnect();
    });
    current.on("close", disconnect);
    try {
      const subscribed = integer(await request("subscribeReceive", {}));
      if (subscribed === undefined) throw new TypeError("Signal subscription response is malformed");
      subscription = subscribed;
      accepting = true;
      setHealth({ subscription: "active", account: "ready" });
    } catch (error) {
      current.destroy();
      throw error;
    }
  }

  return {
    connectionId: options.connectionId,
    capabilities: {
      acknowledgement: "none",
      controls: "command",
      maxTextCodeUnits: SIGNAL_TEXT_CODE_UNITS,
      maxCardCodeUnits: SIGNAL_TEXT_CODE_UNITS,
      // The reply commands are part of the message.
      cardCodeUnits: (text) => text.length + SIGNAL_COMMANDS_CODE_UNITS,
    },
    health: () => ({ ...health }),
    async start(receiver) {
      if (stopped) throw new Error("Signal adapter is stopped");
      if (controller !== undefined) throw new Error("Signal adapter is already started");
      controller = new AbortController();
      receive = receiver;
      try {
        const acquired = await options.leases.tryAcquireLease({
          namespace: RECEIVER_LEASE_NAMESPACE,
          key: receiverKey(options.connectionId),
          ...scopeOf(options.cursorOwnership),
          ownerId,
          ttlMs: leaseTtlMs,
          signal: controller.signal,
        });
        if (acquired === null) throw new Error("Signal receiver is already active");
        lease = acquired;
        await probeWriter();
        await open();
        renewTimer = setInterval(() => void renew(), Math.max(1_000, Math.floor(leaseTtlMs / 2)));
        renewTimer.unref?.();
      } catch (error) {
        controller.abort();
        controller = undefined;
        receive = undefined;
        await release();
        throw error instanceof Error && error.message === "Signal receiver is already active"
          ? error
          : new Error("Signal adapter start failed");
      }
    },
    async send(reply): Promise<ChannelSendResult> {
      if (reply.connectionId !== options.connectionId || serviceId(reply.externalConversationId) === undefined) {
        return { delivered: false, reason: "invalid_destination" };
      }
      if (health.account === "mismatch") return { delivered: false, reason: "signal_account_mismatch" };
      if (health.account === "identity_changed") return { delivered: false, reason: "signal_identity_changed" };
      const chunks = replyMessages(reply, options.format);
      if (chunks === undefined) return { delivered: false, reason: "invalid_controls" };
      if (chunks.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
      if (socket === undefined) return { delivered: false, reason: "signal_unavailable" };
      const send = async (params: Record<string, unknown>, fileChars = 0): Promise<string | undefined> => {
        const result = asRecord(await request("send", { recipient: [reply.externalConversationId], ...params }, fileChars));
        const timestamp = integer(result?.timestamp);
        return timestamp === undefined ? undefined : String(timestamp);
      };
      let messageId: string | undefined;
      let sent = false;
      try {
        for (const params of chunks) {
          messageId = (await send(params)) ?? messageId;
          sent = true;
        }
        return await deliverFiles(
          reply.files,
          sent ? { messageId } : undefined,
          (file) => {
            const attachment = attachmentUri(file);
            return send({ message: "", attachment: [attachment] }, attachment.length);
          },
          (message) => send({ message }),
        );
      } catch (error) {
        if (error instanceof SignalRpcError && !sent) {
          const reason = rpcFailureReason(error);
          if (reason === "signal_identity_changed") setHealth({ account: "identity_changed" });
          return { delivered: false, reason };
        }
        throw new SignalDeliveryUnknownError();
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(renewTimer);
      renewTimer = undefined;
      accepting = false;
      const currentSubscription = subscription;
      subscription = undefined;
      if (currentSubscription !== undefined && socket !== undefined) {
        try {
          await request("unsubscribeReceive", { subscription: currentSubscription });
        } catch {
          // Socket closure makes an unconfirmed unsubscribe non-delivery explicit, not retried.
        }
      }
      controller?.abort(new Error("Signal adapter stopped"));
      socket?.destroy();
      socket = undefined;
      rejectPending(new SignalTransportError());
      await reconnecting;
      await release();
      setHealth({ bridge: "unavailable", subscription: "inactive" });
      reportState("stopped");
    },
  };
}

export interface SignalConnectOptions extends ChannelConnectOptions {
  /** Signal account credential reference (env: or keyring:). Literal string throws ChannelTokenLiteralError. */
  readonly account: string;
  readonly socketPath: string;
  readonly signalCliVersion?: typeof SIGNAL_CLI_VERSION;
  /**
   * Required: the operator's acceptable-use and GPL attestation. Missing or not `operator_approved` →
   * {@link ChannelPolicyRequiredError} (`ERR_PRISM_CHANNEL_POLICY_REQUIRED`); there is no default.
   */
  readonly policy: SignalPolicyGate;
  readonly cursorOwnership?: OwnershipScope;
  readonly connect?: (socketPath: string) => Socket;
  readonly multiAccount?: boolean;
}

export async function connectSignal(agent: Agent, options: SignalConnectOptions): Promise<ChannelConnectionHandle> {
  if (typeof options?.authorize !== "function") throw new ChannelAuthorizeRequiredError("connectSignal");
  assertSignalPolicy(options.policy);
  const resolvedAccount = await resolveChannelSecretRef(agent, options.account);
  const secretRedactor = createChannelRedactor(resolvedAccount, agent.config?.redactor);
  const connectionId = options.connectionId ?? "signal-default";
  const { checkpoints, leases, cursorOwnership } = connectionStores(options);
  const health = createConnectionHealth({ redactor: secretRedactor, onStateChange: options.onStateChange });

  const adapter = createSignalAdapter({
    connectionId,
    socketPath: options.socketPath,
    account: resolvedAccount,
    signalCliVersion: options.signalCliVersion ?? SIGNAL_CLI_VERSION,
    policy: options.policy,
    checkpoints,
    leases,
    cursorOwnership,
    multiAccount: options.multiAccount,
    connect: options.connect,
    format: options.format,
    onReceiverState: health.report,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
  });

  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    checkpoints,
    leases,
    redactor: secretRedactor,
    authorize: options.authorize,
    ...(await sharedRuntimeOptions(agent, options)),
  });

  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    // signal-cli speaks over a local socket; there is no HTTP entry to verify.
    handleRequest: async () => new Response(null, { status: 404 }),
    async parseVerified(update) {
      const event =
        notificationEvent(update, connectionId, resolvedAccount, undefined) ??
        notificationEvent(update, connectionId, resolvedAccount, (update as { params?: { subscription?: number } })?.params?.subscription);
      return event && event !== "account_mismatch" ? await runtime.admit(event) : undefined;
    },
    start: () => adapter.start((event) => runtime.admit(event)),
  });
}
