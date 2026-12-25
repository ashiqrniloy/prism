// Plan 236 Task 4: native-fetch Slack adapter on the shared channel runtime. Importing and
// constructing are inert; Socket Mode opens only in `start`, and the Events API handler is
// host-mounted. Both transports feed one payload parser and await `admit` before acknowledging.
import { createHmac } from "node:crypto";
import type { Agent } from "@arnilo/prism";
import { asRecord, ignore } from "@arnilo/prism/util";
import { BodyReadError, type HostLifecycle } from "@arnilo/prism-hosts/kit";
import {
  assertConnectionId,
  connectionStores,
  constantTimeEqual,
  createConnectionHandle,
  createConnectionHealth,
  createPreviewMessages,
  draftTail,
  type PreviewMessage,
  platformLimit,
  readBody,
  safeReport,
  sendWithRetry,
} from "./adapter-kit.js";
import { retryableAdmission } from "./admission.js";
import { sharedRuntimeOptions } from "./connect-options.js";
import { DEFAULT_CHANNEL_LIMITS, resolveChannelLimits } from "./limits.js";
import { deliverFiles } from "./outbound-files.js";
import { assertTextFormat, type ChannelTextFormat, escapeControls, renderCard, renderPieces } from "./render.js";
import { createChannelRuntime } from "./runtime.js";
import { type ChannelSecretSource, createChannelRedactor, resolveChannelSecretRef } from "./secret-ref.js";
import { sendSlackFile } from "./slack-files.js";
import { createSlackInstallations } from "./slack-installations.js";
import type { SlackConnectOptions, SlackSocket } from "./slack-options.js";
import {
  actionsBlock,
  asTs,
  chunkSlackText,
  destination,
  parsePayload,
  type SlackApi,
  SlackApiError,
  slackApi,
  slackBotUserId,
  textFailure,
} from "./slack-wire.js";
import type {
  ChannelAdapter,
  ChannelAssistantDelta,
  ChannelConnectionHandle,
  ChannelInboundEvent,
  ChannelReceive,
  ChannelReceiverReport,
  ChannelReply,
} from "./types.js";

export { createSlackInstaller, type SlackInstaller, type SlackInstallerOptions, type SlackInstallFailure } from "./slack-install.js";
export { createMemorySlackInstallationStore, type SlackInstallation, type SlackInstallationStore } from "./slack-installations.js";
export type { SlackConnectOptions, SlackSocket } from "./slack-options.js";
export { chunkSlackText, parseSlackBlockActions, parseSlackEventCallback } from "./slack-wire.js";
export type { ChannelConnectionHandle, ChannelSecretSource };

const limit = platformLimit("Slack");

/** `chat.postMessage` truncates `text` past 40,000 characters. */
const SLACK_TEXT_CODE_UNITS = 40_000;
/** A Block Kit `section` text object holds at most 3,000 characters; an approval card is one section. */
const SLACK_SECTION_CODE_UNITS = 3_000;
/** A preview shows the newest part of the answer; escaped it stays far below the text limit. */
const SLACK_DRAFT_CODE_UNITS = 4_000;
/** Slack's replay window for signed requests. */
const SIGNATURE_WINDOW_SECONDS = 300;
const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024;
const MAX_SEND_ATTEMPTS = 5;
const DEFAULT_DRAFT_INTERVAL_MS = 1_000;
const MAX_PREVIEWS = 256;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export interface SlackAdapterOptions {
  /** Stable host-selected connection id; it is never read from Slack input. */
  readonly connectionId: string;
  /** Bot token (`xoxb-`) of the team a Web API call is for; it never reaches events or errors. */
  readonly botToken: (teamId: string) => Promise<string>;
  /** App-level token (`xapp-`, `connections:write`). Required for Socket Mode `start`. */
  readonly appToken?: ChannelSecretSource;
  /** Opt-in preview message, updated at most once per `draftIntervalMs` and deleted after the reply. */
  readonly sendDrafts?: boolean;
  /** Minimum interval between preview writes (default 1,000 ms, 100–60,000). */
  readonly draftIntervalMs?: number;
  /** Bounds Socket Mode frames and Web API response bodies (default 128 KiB, hard 1 MiB). */
  readonly maxRequestBytes?: number;
  /** Trusted exact HTTPS API origin; defaults to `https://slack.com`. */
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Socket factory for Socket Mode; defaults to the global `WebSocket`. */
  readonly webSocket?: (url: string) => SlackSocket;
  /** Socket Mode state reports: `degraded` while a dropped socket reconnects, `running` when it is back. */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Shared host lifecycle: pauses Socket Mode and refuses new events while draining. */
  readonly lifecycle?: HostLifecycle;
  /**
   * Longest `Retry-After` a send waits out (default 60,000 ms, the channel `maxRetryAfterMs` limit). A longer
   * wait settles the reply `delivery_failed` (`slack_rate_limited:retry_after_<s>s`) at once.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * How a final reply's Markdown is sent (default `"markdown"`): rendered for Slack `mrkdwn`, or with `"plain"` as
   * written. Notices and previews are always plain; an approval card formats only its code blocks.
   */
  readonly format?: ChannelTextFormat;
  /**
   * The bot's user id. When set, a reply in a channel thread that does not mention the bot is handed on as a
   * `followUp` event, which the runtime admits only when the thread already has a conversation.
   */
  readonly followUpBotUserId?: string;
  /** Replaces the payload parser. A rejection leaves the event unacknowledged, so Slack sends it again. */
  readonly parse?: (body: unknown) => Promise<ChannelInboundEvent | undefined>;
}

/** Channel adapter with Slack's rate-bounded preview message. */
export interface SlackAdapter extends ChannelAdapter {
  /** Fire-and-forget preview of the answer being produced. No-op unless `sendDrafts` is on. */
  sendDraft(delta: ChannelAssistantDelta): void;
  /** Verified Events API / interactivity handler. Without a signing secret it answers 401. */
  handleRequest(request: Request, receive: ChannelReceive, signingSecret: ChannelSecretSource | undefined): Promise<Response>;
}

function slackDraft(text: string): string {
  return escapeControls(draftTail(text, SLACK_DRAFT_CODE_UNITS));
}

/** Text is raw: `slackDraft` escapes only the tail a write sends (plan 263 Task 9). */
interface Preview extends PreviewMessage {
  readonly api: SlackApi;
  readonly channel: string;
  readonly threadTs?: string;
  ts?: string;
}

function previewKey(conversationId: string, threadId: string | undefined): string {
  return `${conversationId}\u0000${threadId ?? ""}`;
}

/**
 * Creates the Slack adapter. `start` opens Socket Mode (it needs `appToken`); the Events API path is
 * `handleRequest`, which the host mounts. Neither path holds a receiver lease: Slack fans one event
 * to one acknowledged receiver, and the runtime deduplicates by event id.
 */
export function createSlackAdapter(options: SlackAdapterOptions): SlackAdapter {
  assertConnectionId(options.connectionId, "Slack");
  if (typeof options.botToken !== "function") throw new TypeError("Slack botToken must be a secret source, not a literal");
  if (options.appToken !== undefined && typeof options.appToken !== "function")
    throw new TypeError("Slack appToken must be a secret source, not a literal");
  assertTextFormat(options.format, "Slack");
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const draftIntervalMs = limit(options.draftIntervalMs, DEFAULT_DRAFT_INTERVAL_MS, 100, "draftIntervalMs");
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const reportState = safeReport(options.onReceiverState);
  const wire = { apiOrigin: options.apiOrigin, fetch: options.fetch, maxResponseBytes: maxRequestBytes };
  const appApi = slackApi({ ...wire, botToken: options.appToken });
  const teamApi = (teamId: string) => slackApi({ ...wire, botToken: () => options.botToken(teamId) });
  const openSocket = options.webSocket ?? ((url: string) => new WebSocket(url) as unknown as SlackSocket);
  const connectionId = options.connectionId;
  const sendDrafts = options.sendDrafts === true;
  let controller: AbortController | undefined;
  let socket: SlackSocket | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempts = 0;
  let started = false;
  let stopped = false;

  function signal(): AbortSignal {
    return controller?.signal ?? new AbortController().signal;
  }

  /** Waits out `Retry-After` (up to `maxRetryAfterMs`) and retries a send Slack refused before accepting it. */
  function withRetry<T>(send: () => Promise<T>, abort: AbortSignal): Promise<T> {
    return sendWithRetry(send, {
      maxAttempts: MAX_SEND_ATTEMPTS,
      maxRetryAfterMs,
      signal: abort,
      retryAfterMs: (error) => (error instanceof SlackApiError && error.retryAfter !== undefined ? error.retryAfter * 1000 : undefined),
    });
  }

  function postMessage(api: SlackApi, channel: string, threadTs: string | undefined, text: string, abort: AbortSignal, extra = {}) {
    const body = {
      channel,
      text,
      unfurl_links: false,
      unfurl_media: false,
      ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
      ...extra,
    };
    return withRetry(() => api.call("chat.postMessage", body, abort), abort);
  }

  function cardText(text: string): string {
    return options.format === "plain" ? escapeControls(text) : renderCard("slack", text).text;
  }

  /** A final reply rendered as `mrkdwn`; a notice, `format: "plain"`, or a reply with nothing to render is escaped text. */
  function textChunks(reply: ChannelReply, maxChars: number): readonly string[] {
    if (reply.card === true) return [cardText(reply.text)];
    const pieces = options.format === "plain" || reply.kind !== "final" ? [] : renderPieces("slack", reply.text, maxChars);
    return pieces.length > 0 ? pieces.map((piece) => piece.text) : chunkSlackText(reply.text, maxChars);
  }

  const previews = createPreviewMessages<Preview>({
    intervalMs: draftIntervalMs,
    maxPreviews: MAX_PREVIEWS,
    isStopped: () => stopped,
    render: slackDraft,
    async write(preview, text) {
      if (preview.ts === undefined) {
        const result = await preview.api.call(
          "chat.postMessage",
          {
            channel: preview.channel,
            text,
            unfurl_links: false,
            unfurl_media: false,
            ...(preview.threadTs === undefined ? {} : { thread_ts: preview.threadTs }),
          },
          signal(),
        );
        preview.ts = asTs(result.ts);
      } else {
        await preview.api.call("chat.update", { channel: preview.channel, ts: preview.ts, text }, signal());
      }
    },
    async remove(preview) {
      if (preview.ts !== undefined) await preview.api.call("chat.delete", { channel: preview.channel, ts: preview.ts }, signal());
    },
  });

  async function dispatch(receive: ChannelReceive, body: unknown): Promise<"ack" | "retry"> {
    const event = await (options.parse?.(body) ?? parsePayload(connectionId, body, options));
    if (event === undefined) return "ack";
    return retryableAdmission(await receive(event)) ? "retry" : "ack";
  }

  async function onSocketFrame(current: SlackSocket, receive: ChannelReceive, data: unknown): Promise<void> {
    const raw =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
          ? Buffer.from(data as ArrayBuffer).toString("utf8")
          : undefined;
    if (raw === undefined || Buffer.byteLength(raw, "utf8") > maxRequestBytes) return;
    if (options.lifecycle !== undefined && !options.lifecycle.admit()) {
      current.close(4000, "draining");
      return;
    }
    let frame: Record<string, unknown> | undefined;
    try {
      frame = asRecord(JSON.parse(raw));
    } catch {
      return;
    }
    if (frame?.type === "hello") {
      reconnectAttempts = 0;
      return;
    }
    if (frame?.type === "disconnect") {
      current.close(4000, "disconnect requested");
      return;
    }
    const envelopeId = typeof frame?.envelope_id === "string" && frame.envelope_id.length <= 128 ? frame.envelope_id : undefined;
    if (envelopeId === undefined) return;
    let outcome: "ack" | "retry" = "ack";
    try {
      if (frame?.type === "events_api" || frame?.type === "interactive") outcome = await dispatch(receive, frame.payload);
    } catch {
      outcome = "retry";
    }
    // An unacknowledged envelope is redelivered by Slack, so a retryable admission stays unacked.
    if (outcome === "ack" && !stopped) {
      try {
        current.send(JSON.stringify({ envelope_id: envelopeId }));
      } catch {
        // The socket closed under us; Slack redelivers the envelope on the next connection.
      }
    }
  }

  async function connectSocket(receive: ChannelReceive): Promise<void> {
    if (options.appToken === undefined) throw new Error("Slack Socket Mode needs an appToken");
    let url: string;
    try {
      const opened = await appApi.call("apps.connections.open", {}, signal());
      url = typeof opened.url === "string" ? opened.url : "";
    } catch {
      throw new Error("Slack Socket Mode connection failed");
    }
    if (!url.startsWith("wss://")) throw new Error("Slack Socket Mode connection failed");
    const current = openSocket(url);
    socket = current;
    let opened = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Slack Socket Mode connection failed"));
        if (!opened) current.close(4000, "open timeout");
      }, SOCKET_OPEN_TIMEOUT_MS);
      current.addEventListener("open", () => {
        clearTimeout(timer);
        opened = true;
        resolve();
      });
      current.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Slack Socket Mode connection failed"));
      });
      current.addEventListener("message", (event) => {
        void onSocketFrame(current, receive, event.data);
      });
      current.addEventListener("close", () => {
        clearTimeout(timer);
        reject(new Error("Slack Socket Mode connection failed"));
        if (socket === current) socket = undefined;
        // Only a connection that opened reconnects; a failed first `start` reports its error instead.
        if (opened && !stopped && socket === undefined && (options.lifecycle === undefined || options.lifecycle.admit())) {
          reportState("degraded", { code: "ERR_PRISM_CHANNEL_DISCONNECTED", message: "Slack Socket Mode connection closed; reconnecting" });
          scheduleReconnect(receive);
        }
      });
    });
  }

  function scheduleReconnect(receive: ChannelReceive): void {
    if (stopped || reconnectTimer !== undefined || (options.lifecycle !== undefined && !options.lifecycle.admit())) return;
    const wait = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** reconnectAttempts);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectSocket(receive).then(
        () => {
          if (!stopped) reportState("running");
        },
        () => scheduleReconnect(receive),
      );
    }, wait);
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "deadline",
      controls: "callback",
      maxTextCodeUnits: SLACK_TEXT_CODE_UNITS,
      maxCardCodeUnits: SLACK_SECTION_CODE_UNITS,
      cardCodeUnits: (text) => cardText(text).length,
    },
    async start(receive) {
      if (stopped) throw new Error("Slack adapter is stopped");
      if (started) throw new Error("Slack adapter is already started");
      started = true;
      controller = new AbortController();
      try {
        await connectSocket(receive);
      } catch (error) {
        started = false;
        throw error;
      }
    },
    async send(reply) {
      // Plan 263 Task 3: every final outcome (delivered, failed, unknown) closes the preview and frees its entry.
      try {
        const target = reply.connectionId === connectionId ? destination(reply.externalConversationId) : undefined;
        if (target === undefined) return { delivered: false, reason: "invalid_destination" };
        const threadTs = reply.threadId === undefined ? undefined : asTs(reply.threadId);
        if (reply.threadId !== undefined && threadTs === undefined) return { delivered: false, reason: "invalid_destination" };
        const actions = actionsBlock(reply.controls);
        if (actions === null) return { delivered: false, reason: "invalid_controls" };
        const chunks = textChunks(reply, actions === undefined ? SLACK_TEXT_CODE_UNITS : SLACK_SECTION_CODE_UNITS);
        if (chunks.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
        const abort = signal();
        const api = teamApi(target.teamId);
        let messageId: string | undefined;
        let sent = false;
        try {
          for (const [index, text] of chunks.entries()) {
            const last = index + 1 === chunks.length;
            const blocks = last && actions !== undefined ? { blocks: [{ type: "section", text: { type: "mrkdwn", text } }, actions] } : {};
            const result = await postMessage(api, target.channel, threadTs, text, abort, blocks);
            messageId = asTs(result.ts) ?? messageId;
            sent = true;
          }
        } catch (error) {
          return textFailure(error, sent);
        }
        const upload = {
          api,
          retry: <T>(send: () => Promise<T>) => withRetry(send, abort),
          channel: target.channel,
          signal: abort,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(threadTs === undefined ? {} : { threadTs }),
        };
        return await deliverFiles(
          reply.files,
          sent ? { messageId } : undefined,
          (file) => sendSlackFile(upload, file),
          (text) => postMessage(api, target.channel, threadTs, text, abort),
        );
      } finally {
        await previews.close(previewKey(reply.externalConversationId, reply.threadId));
      }
    },
    async stop() {
      stopped = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const current = socket;
      socket = undefined;
      try {
        current?.close(1000, "stopped");
      } catch (error) {
        ignore("the socket mode connection may already be closed")(error);
      }
      previews.stopAll();
      controller?.abort(new Error("Slack adapter stopped"));
    },
    sendDraft(delta) {
      if (!sendDrafts || stopped || delta.connectionId !== connectionId) return;
      const target = destination(delta.externalConversationId);
      const threadTs = delta.threadId === undefined ? undefined : asTs(delta.threadId);
      if (target === undefined || (delta.threadId !== undefined && threadTs === undefined)) return;
      // Raw text: only the tail a write sends is escaped, once per write (plan 263 Task 9).
      const text = delta.text;
      if (text.trim().length === 0) return;
      previews.update(
        previewKey(delta.externalConversationId, delta.threadId),
        () => ({
          api: teamApi(target.teamId),
          channel: target.channel,
          ...(threadTs === undefined ? {} : { threadTs }),
          lastAt: 0,
          closed: false,
        }),
        text,
      );
    },
    async handleRequest(request, receive, signingSecret) {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (signingSecret === undefined) return new Response("Unauthorized", { status: 401 });
      let raw: Buffer;
      try {
        raw = await readBody(request, maxRequestBytes);
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return new Response(tooLarge ? "Payload too large" : "Malformed request", { status: tooLarge ? 413 : 400 });
      }
      // Verify before parsing anything: the signature covers the timestamp and the raw body.
      const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
      if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) {
        return new Response("Unauthorized", { status: 401 });
      }
      let secret: string;
      try {
        secret = await signingSecret();
      } catch {
        return new Response("Unavailable", { status: 503 });
      }
      const expected = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:`).update(raw).digest("hex")}`;
      if (!constantTimeEqual(expected, request.headers.get("x-slack-signature"))) return new Response("Unauthorized", { status: 401 });
      let body: unknown;
      try {
        const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
        if (contentType.startsWith("application/x-www-form-urlencoded")) {
          const payload = new URLSearchParams(raw.toString("utf8")).get("payload");
          body = payload === null ? undefined : JSON.parse(payload);
        } else if (contentType.startsWith("application/json")) {
          body = JSON.parse(raw.toString("utf8"));
        } else {
          return new Response("Unsupported media type", { status: 415 });
        }
      } catch {
        return new Response("Malformed request", { status: 400 });
      }
      const record = asRecord(body);
      if (record?.type === "url_verification") {
        const challenge = typeof record.challenge === "string" && record.challenge.length <= 256 ? record.challenge : undefined;
        return challenge === undefined ? new Response("Malformed request", { status: 400 }) : Response.json({ challenge });
      }
      try {
        return (await dispatch(receive, body)) === "retry"
          ? new Response("Unavailable", { status: 503 })
          : new Response(null, { status: 200 });
      } catch {
        return new Response("Unavailable", { status: 503 });
      }
    },
  };
}

/** Binds one agent to a Slack app over the Events API, Socket Mode, or both. */
export async function connectSlack(agent: Agent, options: SlackConnectOptions): Promise<ChannelConnectionHandle> {
  if (options.signingSecret === undefined && options.appToken === undefined) {
    throw new TypeError("connectSlack needs signingSecret (Events API) or appToken (Socket Mode)");
  }
  const { token, installations } = options;
  if ((token === undefined) === (installations === undefined)) {
    throw new TypeError("connectSlack needs either token (one workspace) or installations (many), not both");
  }
  const resolvedToken = token === undefined ? undefined : await resolveChannelSecretRef(agent, token);
  const resolvedSigning = options.signingSecret === undefined ? undefined : await resolveChannelSecretRef(agent, options.signingSecret);
  const resolvedApp = options.appToken === undefined ? undefined : await resolveChannelSecretRef(agent, options.appToken);
  const secrets = [resolvedToken, resolvedSigning, resolvedApp].filter((value): value is string => value !== undefined);
  // The redactor reads this list on every call, so a workspace token added later is covered from its first use.
  const redactor = createChannelRedactor(secrets, agent.config?.redactor);
  const connectionId = options.connectionId ?? "slack-default";
  const { checkpoints, leases } = connectionStores(options);
  const signingSecret: ChannelSecretSource | undefined = resolvedSigning === undefined ? undefined : async () => resolvedSigning;
  const health = createConnectionHealth({ redactor, onStateChange: options.onStateChange });
  const teams =
    installations === undefined
      ? undefined
      : createSlackInstallations({
          agent,
          store: installations,
          credentials: options.credentials,
          cacheMs: options.installationCacheMs,
          onToken: (value) => {
            if (!secrets.includes(value)) secrets.push(value);
          },
        });
  const botToken = teams === undefined ? async () => resolvedToken as string : teams.token;
  const followUps = options.followUps === "thread";
  const followUpBotUserId =
    followUps && teams === undefined
      ? await slackBotUserId(
          slackApi({
            botToken: () => botToken(""),
            apiOrigin: options.apiOrigin,
            fetch: options.fetch,
            maxResponseBytes: options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
          }),
        )
      : undefined;

  const parse = async (body: unknown) =>
    teams === undefined ? parsePayload(connectionId, body, { followUpBotUserId }) : await teams.parse(connectionId, body, followUps);

  const adapter = createSlackAdapter({
    connectionId,
    botToken,
    ...(resolvedApp === undefined ? {} : { appToken: async () => resolvedApp }),
    format: options.format,
    sendDrafts: options.sendDrafts,
    draftIntervalMs: options.draftIntervalMs,
    maxRequestBytes: options.maxRequestBytes,
    apiOrigin: options.apiOrigin,
    fetch: options.fetch,
    webSocket: options.webSocket,
    onReceiverState: health.report,
    maxRetryAfterMs: resolveChannelLimits(options.limits).maxRetryAfterMs,
    parse,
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
  const receive: ChannelReceive = async (event) =>
    await runtime.admit(event, teams === undefined || (await teams.covers(event)) ? undefined : { refuse: "unknown_installation" });

  return createConnectionHandle({
    connectionId,
    runtime,
    health,
    adapter,
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
    handleRequest: (request) => adapter.handleRequest(request, receive, signingSecret),
    admit: receive,
    async parseVerified(update) {
      const event = await parse(update);
      return event === undefined ? undefined : await receive(event);
    },
    async start() {
      if (resolvedApp !== undefined) await adapter.start(receive);
    },
  });
}
