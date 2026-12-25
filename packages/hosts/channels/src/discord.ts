// Plan 236 Task 5: native-fetch Discord adapter on the shared channel runtime. Importing and
// constructing are inert; the Gateway opens only in `start`, and the optional Interactions endpoint
// is host-mounted. Messages and component clicks feed one parser and await `admit`.
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import type { Agent } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import { BodyReadError, type HostLifecycle } from "@arnilo/prism-hosts/kit";
import {
  assertConnectionId,
  chunkText,
  connectionStores,
  createConnectionHandle,
  createConnectionHealth,
  createPreviewMessages,
  draftTail,
  type PreviewMessage,
  platformLimit,
  RetryAfterCapError,
  readBody,
  sendWithRetry,
} from "./adapter-kit.js";
import { retryableAdmission } from "./admission.js";
import { type ChannelConnectOptions, sharedRuntimeOptions } from "./connect-options.js";
import { createDiscordGateway, DISCORD_GATEWAY_INTENTS, type DiscordGateway, type DiscordSocket } from "./discord-gateway.js";
import { createThreadLookup } from "./discord-threads.js";
import {
  asSnowflake,
  DiscordApiError,
  destination,
  discordApi,
  knownSendFailure,
  parseDiscordInteraction,
  parseDiscordMessage,
} from "./discord-wire.js";
import { DEFAULT_CHANNEL_LIMITS, resolveChannelLimits } from "./limits.js";
import { deliverFiles } from "./outbound-files.js";
import { assertTextFormat, type ChannelTextFormat } from "./render.js";
import { createChannelRuntime } from "./runtime.js";
import { type ChannelSecretSource, createChannelRedactor, resolveChannelSecretRef } from "./secret-ref.js";
import type { ChannelThreadSessions } from "./shared-thread.js";
import type {
  ChannelAdapter,
  ChannelAssistantDelta,
  ChannelAuthorization,
  ChannelAuthorizeInput,
  ChannelConnectionHandle,
  ChannelInboundEvent,
  ChannelReceive,
  ChannelReceiverReport,
  ChannelReplyControl,
  ChannelReplyFile,
} from "./types.js";

export { parseDiscordInteraction, parseDiscordMessage } from "./discord-wire.js";
export type { ChannelConnectionHandle, ChannelSecretSource, DiscordSocket };
export { DISCORD_GATEWAY_INTENTS };

const limit = platformLimit("Discord");

/** A message's `content` holds at most 2,000 characters. */
const DISCORD_TEXT_CODE_UNITS = 2_000;
/** Discord's replay window is not specified; signed interactions older than this are refused. */
const SIGNATURE_WINDOW_SECONDS = 300;
const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
/** Hello/READY deadline of every Gateway connection (the Gateway client's own default). */
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const MAX_SEND_ATTEMPTS = 5;
const DEFAULT_DRAFT_INTERVAL_MS = 1_000;
const MAX_PREVIEWS = 256;
const MAX_CONTROLS = 8;
const BUTTONS_PER_ROW = 5;
/** `SUPPRESS_EMBEDS`: model text never unfurls links. */
const SUPPRESS_EMBEDS = 1 << 2;
const INTERACTION_PING = 1;
const CALLBACK_PONG = 1;
const CALLBACK_DEFERRED_UPDATE = 6;

export interface DiscordAdapterOptions {
  /** Stable host-selected connection id; it is never read from Discord input. */
  readonly connectionId: string;
  /** Bot token, resolved only for REST calls and the Gateway handshake; it never reaches events or errors. */
  readonly botToken: ChannelSecretSource;
  /** Application id; it is also the bot user id until READY reports one. */
  readonly applicationId: string;
  /** Admit messages from other bots and webhooks. The bot's own messages are always ignored. */
  readonly allowBots?: boolean;
  /** Opt-in preview message, edited at most once per `draftIntervalMs` and deleted after the reply. */
  readonly sendDrafts?: boolean;
  /** Minimum interval between preview writes (default 1,000 ms, 100–60,000). */
  readonly draftIntervalMs?: number;
  /** Bounds Interactions endpoint bodies and REST response bodies (default 128 KiB, hard 1 MiB). */
  readonly maxRequestBytes?: number;
  /** Bounds one Gateway frame (default 1 MiB, hard 8 MiB). */
  readonly maxFrameBytes?: number;
  /** Trusted exact HTTPS API origin; defaults to `https://discord.com`. */
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Socket factory for the Gateway; defaults to the global `WebSocket`. */
  readonly webSocket?: (url: string) => DiscordSocket;
  /** First Gateway reconnect delay (default 1,000 ms, doubling to 30 s). */
  readonly reconnectBaseMs?: number;
  /** Heartbeat jitter source in [0, 1); defaults to `Math.random`. */
  readonly random?: () => number;
  /** How long every Gateway connection, first or reconnect, waits for Hello and READY (default 30,000 ms). */
  readonly readyTimeoutMs?: number;
  /** Receiver state reports from the Gateway (`degraded` while reconnecting, `stopped` on a fatal close). */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Shared host lifecycle: refuses Gateway dispatches and new interactions while draining. */
  readonly lifecycle?: HostLifecycle;
  /**
   * Longest rate-limit wait a send sits out (default 60,000 ms, the channel `maxRetryAfterMs` limit). A longer
   * bucket or `retry_after` wait settles the reply `delivery_failed` (`discord_rate_limited:retry_after_<s>s`) at once.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * Discord renders Markdown itself, so a reply is sent as written either way; the option exists so a host can
   * pass one value to every adapter.
   */
  readonly format?: ChannelTextFormat;
  /** `"thread"` hands on an unmentioned message in a thread as `followUp` (see `DiscordConnectOptions.followUps`). */
  readonly followUps?: "thread";
  /** Pass the runtime's value: `"shared"` sets `threadId` on events from a thread channel. */
  readonly threadSessions?: ChannelThreadSessions;
}

/** Channel adapter with Discord's rate-bounded preview message and Interactions endpoint. */
export interface DiscordAdapter extends ChannelAdapter {
  /** Fire-and-forget preview of the answer being produced. No-op unless `sendDrafts` is on. */
  sendDraft(delta: ChannelAssistantDelta): void;
  /** One Gateway dispatch (`MESSAGE_CREATE`, `INTERACTION_CREATE`); the Gateway and scripted hosts call it. */
  handleDispatch(type: string, data: unknown, receive: ChannelReceive): Promise<unknown>;
  /** Verified Interactions endpoint. Without a public key it answers 401. */
  handleRequest(request: Request, receive: ChannelReceive, publicKey: KeyObject | undefined): Promise<Response>;
  /** The Gateway's view of the bot (`botUserId` falls back to `applicationId`). */
  gatewayState(): {
    readonly botUserId: string;
    readonly sessionId?: string;
    readonly sequence: number | null;
    readonly connected: boolean;
  };
}

class DiscordDeliveryUnknownError extends Error {
  constructor() {
    super("Discord delivery outcome unknown");
    this.name = "DiscordDeliveryUnknownError";
  }
}

/**
 * Splits at paragraph, line and word boundaries, never inside a fenced code block that fits a message,
 * and never inside a code point; no chunk exceeds `limit`.
 */
export function chunkDiscordText(text: string, limit: number = DISCORD_TEXT_CODE_UNITS): readonly string[] {
  return chunkText(text, { maxChars: limit });
}

function actionRows(controls: readonly ChannelReplyControl[] | undefined): Record<string, unknown>[] | null | undefined {
  if (controls === undefined) return undefined;
  if (controls.length === 0 || controls.length > MAX_CONTROLS) return null;
  const rows: Array<{ type: 1; components: Record<string, unknown>[] }> = [];
  for (const [index, control] of controls.entries()) {
    if (
      typeof control?.label !== "string" ||
      typeof control.value !== "string" ||
      control.label.length === 0 ||
      control.label.length > 80 ||
      control.value.length > 100
    ) {
      return null;
    }
    if (index % BUTTONS_PER_ROW === 0) rows.push({ type: 1, components: [] });
    rows[rows.length - 1]?.components.push({ type: 2, style: index === 0 ? 1 : 2, label: control.label, custom_id: control.value });
  }
  return rows;
}

interface Preview extends PreviewMessage {
  readonly channel: string;
  messageId?: string;
}

/**
 * Creates the Discord adapter. `start` opens the Gateway (messages, and component interactions while no
 * Interactions endpoint is configured); `handleRequest` is the optional Interactions endpoint. Neither
 * holds a receiver lease: the runtime deduplicates by message and interaction id.
 */
export function createDiscordAdapter(options: DiscordAdapterOptions): DiscordAdapter {
  assertConnectionId(options.connectionId, "Discord");
  if (typeof options.botToken !== "function") throw new TypeError("Discord botToken must be a secret source, not a literal");
  const applicationId = asSnowflake(options.applicationId);
  if (applicationId === undefined) throw new TypeError("Discord applicationId must be a snowflake");
  assertTextFormat(options.format, "Discord");
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const maxFrameBytes = limit(options.maxFrameBytes, DEFAULT_MAX_FRAME_BYTES, 4096, "maxFrameBytes");
  const draftIntervalMs = limit(options.draftIntervalMs, DEFAULT_DRAFT_INTERVAL_MS, 100, "draftIntervalMs");
  const reconnectBaseMs = limit(options.reconnectBaseMs, 1_000, 1, "reconnectBaseMs");
  const readyTimeoutMs = limit(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS, 1, "readyTimeoutMs");
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const api = discordApi({
    botToken: options.botToken,
    apiOrigin: options.apiOrigin,
    fetch: options.fetch,
    maxResponseBytes: maxRequestBytes,
    maxRetryAfterMs,
  });
  const openSocket = options.webSocket ?? ((url: string) => new WebSocket(url) as unknown as DiscordSocket);
  const connectionId = options.connectionId;
  const sendDrafts = options.sendDrafts === true;
  let controller: AbortController | undefined;
  let gateway: DiscordGateway | undefined;
  let started = false;
  let stopped = false;

  function signal(): AbortSignal {
    return controller?.signal ?? new AbortController().signal;
  }

  const isThread = createThreadLookup(api, signal);

  /**
   * Applies what only the channel's type decides: a follow-up counts only in a thread, and shared sessions need
   * the thread id. When Discord cannot say, a follow-up is dropped and a mention stays in the sender's own session.
   */
  async function inThread(event: ChannelInboundEvent | undefined): Promise<ChannelInboundEvent | undefined> {
    if (event === undefined || event.claims?.guildId === undefined) return event;
    const shared = options.threadSessions === "shared";
    if (!shared && event.followUp !== true) return event;
    const channel = destination(event.externalConversationId);
    const thread = channel !== undefined && (await isThread(channel).catch(() => false));
    if (!thread) return event.followUp === true ? undefined : event;
    return shared ? { ...event, threadId: channel } : event;
  }

  function botUserId(): string {
    return gateway?.state().botUserId ?? (applicationId as string);
  }

  /**
   * Retries a send Discord refused with a 429 before accepting it: the route's bucket now blocks it, and the
   * next call waits that out. A wait past `maxRetryAfterMs` settles `delivery_failed` at once.
   */
  function createMessage(channel: string, body: Record<string, unknown> | FormData, abort: AbortSignal): Promise<Record<string, unknown>> {
    return sendWithRetry(() => api.call("POST", `/channels/${channel}/messages`, body, abort), {
      maxAttempts: MAX_SEND_ATTEMPTS,
      maxRetryAfterMs,
      signal: abort,
      retryAfterMs: (error) => (error instanceof DiscordApiError && error.status === 429 ? (error.retryAfter ?? 0) * 1000 : undefined),
      waitInCall: true,
    });
  }

  function sendText(channel: string, content: string, abort: AbortSignal, extra: Record<string, unknown> = {}) {
    return createMessage(channel, { content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, ...extra }, abort);
  }

  async function sendFile(channel: string, file: ChannelReplyFile, abort: AbortSignal): Promise<string | undefined> {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: file.fileName }] }));
    form.append("files[0]", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
    return asSnowflake((await createMessage(channel, form, abort)).id);
  }

  const previews = createPreviewMessages<Preview>({
    intervalMs: draftIntervalMs,
    maxPreviews: MAX_PREVIEWS,
    isStopped: () => stopped,
    render: (text) => draftTail(text, DISCORD_TEXT_CODE_UNITS),
    async write(preview, text) {
      if (preview.messageId === undefined) {
        const result = await api.call(
          "POST",
          `/channels/${preview.channel}/messages`,
          { content: text, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS },
          signal(),
        );
        preview.messageId = asSnowflake(result.id);
      } else {
        await api.call(
          "PATCH",
          `/channels/${preview.channel}/messages/${preview.messageId}`,
          { content: text, allowed_mentions: { parse: [] } },
          signal(),
        );
      }
    },
    async remove(preview) {
      if (preview.messageId === undefined) return;
      await api.call("DELETE", `/channels/${preview.channel}/messages/${preview.messageId}`, undefined, signal());
    },
  });

  async function acknowledge(id: string, token: string): Promise<void> {
    try {
      await api.call(
        "POST",
        `/interactions/${id}/${token}/callback`,
        { type: CALLBACK_DEFERRED_UPDATE },
        AbortSignal.any([signal(), AbortSignal.timeout(3_000)]),
        {
          auth: false,
        },
      );
    } catch {
      // A missed acknowledgement shows "interaction failed" to the user; the click itself was admitted.
    }
  }

  async function handleDispatch(type: string, data: unknown, receive: ChannelReceive): Promise<unknown> {
    if (options.lifecycle !== undefined && !options.lifecycle.admit()) return undefined;
    if (type === "MESSAGE_CREATE") {
      const event = await inThread(
        parseDiscordMessage(connectionId, data, {
          botUserId: botUserId(),
          allowBots: options.allowBots,
          followUps: options.followUps === "thread",
        }),
      );
      return event === undefined ? undefined : await receive(event);
    }
    if (type === "INTERACTION_CREATE") {
      const parsed = parseDiscordInteraction(connectionId, data);
      if (parsed === undefined) return undefined;
      // The 3-second deadline runs alongside admission, which settles before the run starts.
      const [admission] = await Promise.all([
        inThread(parsed.event).then((event) => (event === undefined ? undefined : receive(event))),
        acknowledge(parsed.id, parsed.token),
      ]);
      return admission;
    }
    return undefined;
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "deadline",
      controls: "callback",
      maxTextCodeUnits: DISCORD_TEXT_CODE_UNITS,
      maxCardCodeUnits: DISCORD_TEXT_CODE_UNITS,
    },
    async start(receive) {
      if (stopped) throw new Error("Discord adapter is stopped");
      if (started) throw new Error("Discord adapter is already started");
      started = true;
      controller = new AbortController();
      gateway = createDiscordGateway({
        token: options.botToken,
        intents: DISCORD_GATEWAY_INTENTS,
        gatewayUrl: async () => {
          const result = await api.call("GET", "/gateway/bot", undefined, signal());
          if (typeof result.url !== "string") throw new Error("Discord Gateway URL missing");
          return result.url;
        },
        webSocket: openSocket,
        onDispatch: (type, data) => handleDispatch(type, data, receive),
        maxFrameBytes,
        reconnectBaseMs,
        readyTimeoutMs,
        ...(options.random === undefined ? {} : { random: options.random }),
        ...(options.onReceiverState === undefined ? {} : { onStateChange: options.onReceiverState }),
      });
      try {
        await gateway.start();
      } catch (error) {
        started = false;
        gateway = undefined;
        throw error;
      }
    },
    async send(reply) {
      // Plan 263 Task 3: every final outcome (delivered, failed, unknown) closes the preview and frees its entry.
      try {
        const channel = reply.connectionId === connectionId ? destination(reply.externalConversationId) : undefined;
        // A thread is its own channel, so its id must be the conversation's channel.
        if (channel === undefined || (reply.threadId !== undefined && reply.threadId !== channel))
          return { delivered: false, reason: "invalid_destination" };
        const components = actionRows(reply.controls);
        if (components === null) return { delivered: false, reason: "invalid_controls" };
        const chunks = chunkDiscordText(reply.text);
        if (chunks.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
        const abort = signal();
        let messageId: string | undefined;
        let sent = false;
        try {
          for (const [index, content] of chunks.entries()) {
            const last = index + 1 === chunks.length;
            const result = await sendText(channel, content, abort, last && components !== undefined ? { components } : {});
            messageId = asSnowflake(result.id) ?? messageId;
            sent = true;
          }
        } catch (error) {
          if (!sent && error instanceof RetryAfterCapError) {
            return { delivered: false, reason: `discord_rate_limited:retry_after_${error.seconds}s` };
          }
          // A network or server error, or any failure after a chunk landed, cannot prove non-delivery.
          if (sent || !(error instanceof DiscordApiError) || error.kind === "network" || error.kind === "response")
            throw new DiscordDeliveryUnknownError();
          return { delivered: false, reason: knownSendFailure(error) };
        }
        return await deliverFiles(
          reply.files,
          sent ? { messageId } : undefined,
          (file) => sendFile(channel, file, abort),
          (text) => sendText(channel, text, abort),
        );
      } finally {
        await previews.close(reply.externalConversationId);
      }
    },
    async stop() {
      stopped = true;
      gateway?.stop();
      previews.stopAll();
      controller?.abort(new Error("Discord adapter stopped"));
    },
    sendDraft(delta) {
      if (!sendDrafts || stopped || delta.connectionId !== connectionId) return;
      const channel = destination(delta.externalConversationId);
      if (channel === undefined || (delta.threadId !== undefined && delta.threadId !== channel)) return;
      previews.update(delta.externalConversationId, () => ({ channel, lastAt: 0, closed: false }), delta.text);
    },
    handleDispatch,
    async handleRequest(request, receive, publicKey) {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (publicKey === undefined) return new Response("Unauthorized", { status: 401 });
      let raw: Buffer;
      try {
        raw = await readBody(request, maxRequestBytes);
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return new Response(tooLarge ? "Payload too large" : "Malformed request", { status: tooLarge ? 413 : 400 });
      }
      // Verify before parsing anything: the signature covers the timestamp and the raw body.
      const timestamp = request.headers.get("x-signature-timestamp") ?? "";
      const signatureHex = request.headers.get("x-signature-ed25519") ?? "";
      if (
        !/^\d{1,12}$/.test(timestamp) ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS ||
        !/^[0-9a-f]{128}$/i.test(signatureHex)
      ) {
        return new Response("Unauthorized", { status: 401 });
      }
      let valid = false;
      try {
        valid = verify(null, Buffer.concat([Buffer.from(timestamp, "utf8"), raw]), publicKey, Buffer.from(signatureHex, "hex"));
      } catch {
        valid = false;
      }
      if (!valid) return new Response("Unauthorized", { status: 401 });
      let body: Record<string, unknown> | undefined;
      try {
        body = asRecord(JSON.parse(raw.toString("utf8")));
      } catch {
        return new Response("Malformed request", { status: 400 });
      }
      if (body?.type === INTERACTION_PING) return Response.json({ type: CALLBACK_PONG });
      const parsed = parseDiscordInteraction(connectionId, body);
      if (parsed === undefined) return new Response("Unsupported interaction", { status: 400 });
      try {
        const event = await inThread(parsed.event);
        if (event !== undefined && retryableAdmission(await receive(event))) return new Response("Unavailable", { status: 503 });
      } catch {
        return new Response("Unavailable", { status: 503 });
      }
      // The HTTP response is the acknowledgement: no follow-up callback is sent.
      return Response.json({ type: CALLBACK_DEFERRED_UPDATE });
    },
    gatewayState() {
      const state = gateway?.state();
      return {
        botUserId: botUserId(),
        ...(state?.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        sequence: state?.sequence ?? null,
        connected: state?.connected ?? false,
      };
    },
  };
}

/** Parses a hex Ed25519 application public key (it is public, not a secret). */
function parsePublicKey(hex: string): KeyObject {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new TypeError("Discord publicKey must be the application's 64-character hex Ed25519 key");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(hex, "hex").toString("base64url") }, format: "jwk" });
}

export interface DiscordConnectOptions extends ChannelConnectOptions {
  /** Bot token reference (`env:` or `keyring:`). A literal fails with `ChannelTokenLiteralError`. */
  readonly token: string;
  /** The application id (a snowflake); the bot user id until READY reports one. */
  readonly applicationId: string;
  /**
   * Application public key (hex, or an `env:`/`keyring:` ref) for the Interactions endpoint. Needed only
   * when the host sets an Interactions Endpoint URL and mounts `handleRequest(request)`; otherwise component
   * clicks arrive over the Gateway.
   */
  readonly publicKey?: string;
  /**
   * Maps a sender (`externalActorId` = the Discord user id, `claims.guildId`) to a verified grant.
   * Without it, every event is denied: Discord never falls back to the runtime's open default.
   */
  readonly authorize: (
    input: ChannelAuthorizeInput,
  ) => ChannelAuthorization | false | undefined | Promise<ChannelAuthorization | false | undefined>;
  /** Admit messages from other bots and webhooks (default false). */
  readonly allowBots?: boolean;
  /**
   * `"thread"` admits an unmentioned message in a Discord thread that already has a conversation (default off).
   * The first message seen in each channel costs one `GET /channels/<id>`.
   */
  readonly followUps?: "thread";
  readonly sendDrafts?: boolean;
  readonly draftIntervalMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxFrameBytes?: number;
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly webSocket?: (url: string) => DiscordSocket;
  readonly reconnectBaseMs?: number;
  readonly random?: () => number;
  /** Hello/READY deadline of every Gateway connection (default 30,000 ms). */
  readonly readyTimeoutMs?: number;
}

/** Binds one agent to a Discord application over the Gateway, with an optional Interactions endpoint. */
export async function connectDiscord(agent: Agent, options: DiscordConnectOptions): Promise<ChannelConnectionHandle> {
  const resolvedToken = await resolveChannelSecretRef(agent, options.token);
  const publicKeyText =
    options.publicKey === undefined
      ? undefined
      : /^(env|keyring):/.test(options.publicKey)
        ? await resolveChannelSecretRef(agent, options.publicKey)
        : options.publicKey;
  const publicKey = publicKeyText === undefined ? undefined : parsePublicKey(publicKeyText);
  const redactor = createChannelRedactor([resolvedToken], agent.config?.redactor);
  const connectionId = options.connectionId ?? "discord-default";
  const { checkpoints, leases } = connectionStores(options);
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });

  const adapter = createDiscordAdapter({
    connectionId,
    botToken: async () => resolvedToken,
    applicationId: options.applicationId,
    allowBots: options.allowBots,
    format: options.format,
    sendDrafts: options.sendDrafts,
    draftIntervalMs: options.draftIntervalMs,
    maxRequestBytes: options.maxRequestBytes,
    maxFrameBytes: options.maxFrameBytes,
    apiOrigin: options.apiOrigin,
    fetch: options.fetch,
    webSocket: options.webSocket,
    reconnectBaseMs: options.reconnectBaseMs,
    random: options.random,
    readyTimeoutMs: options.readyTimeoutMs,
    onReceiverState: health.report,
    maxRetryAfterMs: resolveChannelLimits(options.limits).maxRetryAfterMs,
    followUps: options.followUps,
    threadSessions: options.threadSessions,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
  });
  const authorize = typeof options.authorize === "function" ? options.authorize : () => false as const;
  const runtime = createChannelRuntime(agent, {
    deliver: (reply) => adapter.send(reply),
    capabilities: adapter.capabilities,
    checkpoints,
    leases,
    redactor,
    authorize,
    onAssistantDelta: options.sendDrafts ? (delta) => adapter.sendDraft(delta) : undefined,
    ...(await sharedRuntimeOptions(agent, options)),
  });
  const receive: ChannelReceive = (event) => runtime.admit(event);

  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    handleRequest: (request) => adapter.handleRequest(request, receive, publicKey),
    async parseVerified(update) {
      // A scripted Gateway dispatch: `{ t: "MESSAGE_CREATE" | "INTERACTION_CREATE", d }`.
      const record = asRecord(update);
      return typeof record?.t === "string" ? await adapter.handleDispatch(record.t, record.d, receive) : undefined;
    },
    start: () => adapter.start(receive),
  });
}
