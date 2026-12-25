import type { OwnershipScope } from "@arnilo/prism";
import { asRecord } from "@arnilo/prism/util";
import type { HostLifecycle } from "@arnilo/prism-hosts/kit";
import { assertConnectionId, chunkText, draftTail, platformLimit, RetryAfterCapError, safeReport, sendWithRetry } from "../adapter-kit.js";
import type { CheckpointStore, LeaseStore } from "../checkpoint-contract.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import { deliverFiles } from "../outbound-files.js";
import { assertTextFormat, type ChannelTextFormat, type RenderedPiece, renderCard, renderPieces } from "../render.js";
import type { ChannelSecretSource } from "../secret-ref.js";
import type {
  ChannelAdapter,
  ChannelAssistantDelta,
  ChannelAttachmentBytes,
  ChannelAttachmentRef,
  ChannelReceiverReport,
  ChannelReply,
  ChannelReplyControl,
  ChannelReplyFile,
  ChannelSendResult,
} from "../types.js";
import { asId, DEFAULT_MAX_REQUEST_BYTES, TELEGRAM_TEXT_CODE_UNITS, TelegramApiError, telegramApi } from "./api.js";
import { createInboundMedia, type TelegramInboundMedia } from "./media.js";
import { createTelegramPoller } from "./poller.js";

const limit = platformLimit("Telegram");
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_POLL_LIMIT = 100;
const DEFAULT_LEASE_TTL_MS = 90_000;
/** Telegram Bot API `getUpdates` maxima. */
const TELEGRAM_MAX_POLL_TIMEOUT_SECONDS = 50;
const TELEGRAM_MAX_POLL_LIMIT = 100;
const MAX_SEND_ATTEMPTS = 5;
/** One preview slot per chat: repeated updates with the same id replace that draft; a new id would create a second one. */
const DRAFT_ID = 1;
/** `sendPhoto` limits; any other image goes as a document. */
const PHOTO_MIME = /^image\/(?:jpeg|png|webp)$/;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** Bot API `sendVoice` accepts OGG/OPUS, MP3 and M4A; anything else stays text-only. */
const VOICE_FORMATS: ReadonlyMap<string, string> = new Map([
  ["ogg", "audio/ogg"],
  ["oga", "audio/ogg"],
  ["opus", "audio/ogg"],
  ["mp3", "audio/mpeg"],
  ["m4a", "audio/mp4"],
]);

export interface TelegramAdapterOptions {
  /** Stable host-selected connection id; it is never read from Telegram input. */
  readonly connectionId: string;
  /** Resolved only immediately before a Bot API request; the adapter never reads environment variables. */
  readonly botToken: ChannelSecretSource;
  /** Durable service-owned polling cursor. Required: memory-only polling is not restart-safe. */
  readonly checkpoints: CheckpointStore;
  /** One receiver per connection. Required to fence concurrent pollers and webhook workers. */
  readonly leases: LeaseStore;
  /** Service ownership for the connection cursor/receiver lease, separate from user bindings. */
  readonly cursorOwnership: OwnershipScope;
  /**
   * Opt-in text admission from `group`/`supergroup` chats (forum topics keep their topic id as
   * `threadId`). Defaults to `false`, so only private text DMs are parsed. Host `authorize`
   * remains the only admission gate and is still deny-by-default per chat/thread/sender.
   */
  readonly allowGroups?: boolean;
  /**
   * Opt-in ephemeral previews of the answer being produced (Bot API `sendMessageDraft`), sent by
   * `TelegramAdapter.sendDraft`. Defaults to `false`, so nothing streams unless the host also wires
   * `ChannelRuntimeOptions.onAssistantDelta` to `sendDraft`. Previews are never journaled, never
   * carry controls, and are skipped for group chats (Bot API drafts are private-chat only).
   */
  readonly sendDrafts?: boolean;
  /**
   * Per-attachment byte ceiling for one `getFile` download (default 1 MiB, hard 4 MiB). Oversize
   * fails closed before the body is buffered; bytes are never journaled, logged or written to disk.
   */
  readonly maxAttachmentBytes?: number;
  /**
   * Host-wrapped `TranscriptionProvider.transcribe` for inbound voice notes. Only the current
   * event's file id is fetched (bounded by `maxAttachmentBytes`), the transcript becomes ordinary
   * turn text, and the audio is discarded. Without it a voice-only message is unsupported.
   */
  readonly transcribe?: (audio: Uint8Array, format: string | undefined, signal?: AbortSignal) => Promise<string>;
  /**
   * Host-wrapped `SpeechProvider` synthesis for outbound text. Runs only for `final` replies and
   * only alongside the text message (a voice failure never fails the reply). The destination is
   * always the bound chat/thread; a caller can never select a `file_id` or URL.
   */
  readonly synthesize?: (text: string, signal?: AbortSignal) => Promise<{ readonly audio: Uint8Array; readonly format: string }>;
  /**
   * Host-wrapped document-text extraction for inbound documents. Only with it does a document
   * become turn text; documents are never silently dumped into the model context.
   */
  readonly extractDocumentText?: (bytes: Uint8Array, mimeType: string | undefined, signal?: AbortSignal) => Promise<string>;
  /** Trusted exact HTTPS Bot API origin; defaults to the official API. */
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly pollTimeoutSeconds?: number;
  readonly pollLimit?: number;
  /**
   * Chats whose updates one poll batch admits at the same time (default 4, the runtime's default
   * `maxActiveSessions`). Updates of one chat are always admitted in order.
   */
  readonly maxConcurrentAdmissions?: number;
  /**
   * Longest `retry_after` a send waits out (default 60,000 ms, the channel `maxRetryAfterMs` limit). A longer
   * flood-control wait settles the reply `delivery_failed` (`telegram_rate_limited:retry_after_<s>s`) at once.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * How a final reply's Markdown is sent (default `"markdown"`): rendered for Telegram HTML, or with `"plain"` as
   * written. Notices and previews are always plain; an approval card formats only its code blocks.
   */
  readonly format?: ChannelTextFormat;
  readonly leaseTtlMs?: number;
  /** Bounds webhook/admin response bodies read by the adapter. */
  readonly maxResponseBytes?: number;
  /** Shared host lifecycle: polling pauses and new updates are refused while draining. */
  readonly lifecycle?: HostLifecycle;
  /**
   * Receiver state reports: `degraded` while a failed lease renewal is retried, `running` when it
   * recovers, `stopped` on a refused token (`ERR_PRISM_CHANNEL_AUTH`) or a failed loop. `connectTelegram`
   * turns them into `health()` and `onStateChange`.
   */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Jitter source in [0, 1) for the lease retry backoff; defaults to `Math.random`. */
  readonly random?: () => number;
}

/** Channel adapter with Telegram's ephemeral draft preview (Bot API `sendMessageDraft`). */
export interface TelegramAdapter extends ChannelAdapter {
  /**
   * Fire-and-forget preview of the answer being produced for one bound conversation. No-op unless
   * `sendDrafts` is enabled, the delta names this connection, and the chat is private. Previews are
   * coalesced (one request in flight, latest text wins), capped to the tail of the outbound budget,
   * and silently dropped on failure — the terminal `send` is unaffected.
   */
  sendDraft(delta: ChannelAssistantDelta): void;
  /**
   * Bounded bytes for one inbound attachment ref (Bot API `getFile` + file download), or `undefined`
   * when the ref is malformed, oversize, unavailable, or the adapter is stopped. Wire it as
   * `ChannelRuntimeOptions.fetchAttachment` so a model that declares `image` input can receive the
   * image; the runtime only ever passes refs of the event it is running, never model output.
   */
  fetchAttachment(ref: ChannelAttachmentRef): Promise<ChannelAttachmentBytes | undefined>;
}

class TelegramDeliveryUnknownError extends Error {
  constructor() {
    super("Telegram delivery outcome unknown");
    this.name = "TelegramDeliveryUnknownError";
  }
}

function inlineKeyboard(controls: readonly ChannelReplyControl[] | undefined) {
  if (controls === undefined) return undefined;
  if (controls.length === 0 || controls.length > 8) return null;
  const buttons: Array<{ text: string; callback_data: string }> = [];
  for (const control of controls) {
    if (
      typeof control?.label !== "string" ||
      typeof control.value !== "string" ||
      control.label.length === 0 ||
      Buffer.byteLength(control.label, "utf8") > 64 ||
      Buffer.byteLength(control.value, "utf8") > 64
    ) {
      return null;
    }
    buttons.push({ text: control.label, callback_data: control.value });
  }
  return { inline_keyboard: [buttons] };
}

function knownSendFailure(error: unknown): string {
  if (!(error instanceof TelegramApiError)) return "telegram_api_error";
  if (error.status === 401) return "telegram_unauthorized";
  if (error.status === 403) return "telegram_forbidden";
  if (error.status === 429) return "telegram_rate_limited";
  if (error.kind === "credential") return "telegram_credential";
  return "telegram_api_error";
}

/** The outcome of a failed text send; throws when the text may have landed. */
function textFailure(error: unknown, sent: boolean): ChannelSendResult {
  // Telegram refused this chunk before accepting it: nothing of the reply was sent.
  if (!sent && error instanceof RetryAfterCapError) {
    return { delivered: false, reason: `telegram_rate_limited:retry_after_${error.seconds}s` };
  }
  // A network error after any chunk (or before its response) cannot prove non-delivery.
  if (sent || !(error instanceof TelegramApiError) || error.kind === "network") throw new TelegramDeliveryUnknownError();
  return { delivered: false, reason: knownSendFailure(error) };
}

/**
 * Creates an explicit long-polling adapter. It refuses to start when Telegram reports an active
 * webhook and holds a service-owned lease for its full receive loop.
 */
export function createTelegramAdapter(options: TelegramAdapterOptions): TelegramAdapter {
  return buildTelegramAdapter(options, undefined);
}

export function buildTelegramAdapter(options: TelegramAdapterOptions, shared: TelegramInboundMedia | undefined): TelegramAdapter {
  assertConnectionId(options.connectionId, "Telegram");
  assertTextFormat(options.format, "Telegram");
  const pollTimeoutSeconds = limit(options.pollTimeoutSeconds, DEFAULT_POLL_TIMEOUT_SECONDS, 1, "pollTimeoutSeconds");
  const pollLimit = limit(options.pollLimit, DEFAULT_POLL_LIMIT, 1, "pollLimit");
  // Telegram's own getUpdates ranges (wire format, not work limits).
  if (pollTimeoutSeconds > TELEGRAM_MAX_POLL_TIMEOUT_SECONDS)
    throw new TypeError(`Telegram pollTimeoutSeconds must be at most ${TELEGRAM_MAX_POLL_TIMEOUT_SECONDS}`);
  if (pollLimit > TELEGRAM_MAX_POLL_LIMIT) throw new TypeError(`Telegram pollLimit must be at most ${TELEGRAM_MAX_POLL_LIMIT}`);
  const leaseTtlMs = limit(options.leaseTtlMs, DEFAULT_LEASE_TTL_MS, pollTimeoutSeconds * 1000 + 10_000, "leaseTtlMs");
  const maxResponseBytes = limit(options.maxResponseBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxResponseBytes");
  const maxAttachmentBytes = limit(options.maxAttachmentBytes, DEFAULT_CHANNEL_LIMITS.maxAttachmentBytes, 1, "maxAttachmentBytes");
  const maxConcurrentAdmissions = limit(
    options.maxConcurrentAdmissions,
    DEFAULT_CHANNEL_LIMITS.maxActiveSessions,
    1,
    "maxConcurrentAdmissions",
  );
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const api = telegramApi({ ...options, maxResponseBytes });
  const allowGroups = options.allowGroups === true;
  const sendDrafts = options.sendDrafts === true;
  const media =
    shared ??
    createInboundMedia({
      connectionId: options.connectionId,
      allowGroups,
      api,
      maxAttachmentBytes,
      ...(options.transcribe === undefined ? {} : { transcribe: options.transcribe }),
      ...(options.extractDocumentText === undefined ? {} : { extractDocumentText: options.extractDocumentText }),
      isStopped: () => stopped,
    });
  const reportState = safeReport(options.onReceiverState);
  const poller = createTelegramPoller({
    connectionId: options.connectionId,
    checkpoints: options.checkpoints,
    leases: options.leases,
    cursorOwnership: options.cursorOwnership,
    api,
    media,
    pollTimeoutSeconds,
    pollLimit,
    leaseTtlMs,
    maxConcurrentAdmissions,
    reportState,
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
  });
  let controller: AbortController | undefined;
  let polling: Promise<void> | undefined;
  let stopped = false;
  /** Latest partial per chat (and thread): concurrent chats never overwrite each other's preview (plan 263 Task 3). */
  const pendingDrafts = new Map<string, { readonly chatId: string; readonly threadId?: string; readonly text: string }>();
  let draftsInFlight: Promise<void> | undefined;

  /** One request in flight, latest partial per chat wins: a token stream never floods the Bot API. */
  function flushDrafts(): void {
    if (draftsInFlight !== undefined) return;
    draftsInFlight = (async () => {
      try {
        for (;;) {
          const next = pendingDrafts.entries().next();
          if (next.done === true || stopped) return;
          const [key, draft] = next.value;
          pendingDrafts.delete(key);
          try {
            await api.call<Record<string, unknown>>(
              "sendMessageDraft",
              {
                chat_id: draft.chatId,
                draft_id: DRAFT_ID,
                text: draft.text,
                ...(draft.threadId === undefined ? {} : { message_thread_id: draft.threadId }),
              },
              controller?.signal ?? new AbortController().signal,
            );
          } catch {
            // Ephemeral preview only: a failed draft never affects the turn or its terminal send.
          }
        }
      } finally {
        draftsInFlight = undefined;
      }
    })();
  }

  /** A wait past the cap would hold the route for minutes: it settles `delivery_failed` instead (plan 263 Task 3). */
  function withRetry<T>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return sendWithRetry(send, {
      maxAttempts: MAX_SEND_ATTEMPTS,
      maxRetryAfterMs,
      signal,
      retryAfterMs: (error) => (error instanceof TelegramApiError && error.retryAfter !== undefined ? error.retryAfter * 1000 : undefined),
    });
  }

  function sendCall(body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    return withRetry(() => api.call<Record<string, unknown>>("sendMessage", body, signal), signal);
  }

  /** One HTML message, or `undefined` when Telegram could not parse it: the caller then sends the plain text once. */
  async function sendHtml(body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    try {
      return await sendCall({ ...body, parse_mode: "HTML" }, signal);
    } catch (error) {
      if (error instanceof TelegramApiError && error.reason === "parse_entities") return undefined;
      throw error;
    }
  }

  function cardChunk(text: string): { readonly plain: string; readonly html: string } {
    return { plain: text, html: renderCard("telegram", text).text };
  }

  /** A final reply rendered as HTML; `html` is absent when there is nothing to parse: a notice, `format: "plain"`, or unformatted text. */
  function textChunks(reply: ChannelReply): ReadonlyArray<{ readonly plain: string; readonly html?: string }> {
    if (reply.card === true) return [options.format === "plain" ? { plain: reply.text } : cardChunk(reply.text)];
    const pieces: readonly RenderedPiece[] =
      options.format === "plain" || reply.kind !== "final" ? [] : renderPieces("telegram", reply.text, TELEGRAM_TEXT_CODE_UNITS);
    if (pieces.length > 0) return pieces.map(({ plain, text }) => (text === plain ? { plain } : { plain, html: text }));
    return chunkText(reply.text, { maxChars: TELEGRAM_TEXT_CODE_UNITS }).map((plain) => ({ plain }));
  }

  async function sendFile(target: Record<string, string>, file: ChannelReplyFile, signal: AbortSignal): Promise<string | undefined> {
    const upload = async (method: "sendPhoto" | "sendDocument", field: "photo" | "document"): Promise<string | undefined> => {
      const form = new FormData();
      for (const [name, value] of Object.entries(target)) form.append(name, value);
      form.append(field, new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
      const result = await withRetry(() => api.upload<Record<string, unknown>>(method, form, signal), signal);
      return asId(asRecord(result)?.message_id);
    };
    if (file.kind !== "image" || !PHOTO_MIME.test(file.mimeType) || file.bytes.byteLength > MAX_PHOTO_BYTES)
      return await upload("sendDocument", "document");
    try {
      return await upload("sendPhoto", "photo");
    } catch (error) {
      // Telegram refuses photos over its dimension limits; as a document the same image is accepted.
      if (error instanceof TelegramApiError && error.kind === "api" && error.status === 400)
        return await upload("sendDocument", "document");
      throw error;
    }
  }

  /**
   * Optional host synthesis for `final` replies: a voice note next to the text, never instead of
   * it. Best effort — synthesis or upload failures are swallowed so an already-delivered text
   * message is never reported as failed, and nothing here can be steered by model output.
   */
  async function sendVoice(reply: ChannelReply, signal: AbortSignal): Promise<void> {
    const synthesize = options.synthesize;
    if (synthesize === undefined || reply.kind !== "final" || stopped) return;
    const text = reply.text.trim();
    if (text.length === 0) return;
    try {
      const audio = await synthesize(text, signal);
      const format =
        typeof audio?.format === "string"
          ? audio.format
              .toLowerCase()
              .replace(/^audio\//, "")
              .replace(/^\./, "")
          : "";
      const mimeType = VOICE_FORMATS.get(format);
      if (mimeType === undefined || !(audio?.audio instanceof Uint8Array) || audio.audio.byteLength === 0) return;
      const copy = new Uint8Array(audio.audio.byteLength);
      copy.set(audio.audio);
      const form = new FormData();
      form.append("chat_id", reply.externalConversationId);
      if (typeof reply.threadId === "string" && reply.threadId.length > 0) form.append("message_thread_id", reply.threadId);
      form.append("voice", new Blob([copy], { type: mimeType }), `reply.${format === "oga" ? "ogg" : format}`);
      await api.upload<Record<string, unknown>>("sendVoice", form, signal);
    } catch {
      // Voice is additive: the text reply already settled.
    }
  }

  return {
    connectionId: options.connectionId,
    capabilities: {
      acknowledgement: "telegram_offset",
      controls: "callback",
      maxTextCodeUnits: TELEGRAM_TEXT_CODE_UNITS,
      maxCardCodeUnits: TELEGRAM_TEXT_CODE_UNITS,
    },
    async start(receive) {
      if (stopped) throw new Error("Telegram adapter is stopped");
      if (polling !== undefined) throw new Error("Telegram adapter is already started");
      controller = new AbortController();
      try {
        polling = (await poller.start(receive, controller.signal, () => stopped)).loop;
      } catch (error) {
        controller = undefined;
        throw error instanceof TelegramApiError ? new Error("Telegram adapter start failed") : error;
      }
    },
    async send(reply) {
      if (
        reply.connectionId !== options.connectionId ||
        typeof reply.externalConversationId !== "string" ||
        reply.externalConversationId.length === 0
      ) {
        return { delivered: false, reason: "invalid_destination" };
      }
      const chunks = textChunks(reply);
      if (chunks.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
      const keyboard = inlineKeyboard(reply.controls);
      if (keyboard === null) return { delivered: false, reason: "invalid_controls" };
      const signal = controller?.signal ?? new AbortController().signal;
      let messageId: string | undefined;
      let sent = false;
      let renderFallbacks = 0;
      const target = {
        chat_id: reply.externalConversationId,
        ...(typeof reply.threadId === "string" && reply.threadId.length > 0 ? { message_thread_id: reply.threadId } : {}),
      };
      try {
        for (const [index, { plain, html }] of chunks.entries()) {
          const markup = index + 1 === chunks.length && keyboard !== undefined ? { reply_markup: keyboard } : {};
          let result = html === undefined ? undefined : await sendHtml({ ...target, text: html, ...markup }, signal);
          if (html !== undefined && result === undefined) renderFallbacks += 1;
          result ??= await sendCall({ ...target, text: plain, ...markup }, signal);
          const id = asId(asRecord(result)?.message_id);
          if (id !== undefined) messageId = id;
          sent = true;
        }
        await sendVoice(reply, signal);
        return await deliverFiles(
          reply.files,
          sent ? { messageId, renderFallbacks } : undefined,
          (file) => sendFile(target, file, signal),
          (text) => sendCall({ ...target, text }, signal),
        );
      } catch (error) {
        return textFailure(error, sent);
      }
    },
    async stop() {
      stopped = true;
      controller?.abort(new Error("Telegram adapter stopped"));
      await polling;
      await poller.release();
      reportState("stopped");
    },
    sendDraft(delta) {
      if (!sendDrafts || stopped) return;
      if (delta.connectionId !== options.connectionId) return;
      // Bot API has no group drafts: group/supergroup chat ids are negative, private ids are not.
      if (delta.externalConversationId.startsWith("-")) return;
      const text = draftTail(delta.text, TELEGRAM_TEXT_CODE_UNITS);
      if (text.length === 0) return;
      // Re-inserted at the end, so a busy chat cannot starve the others.
      const key = `${delta.externalConversationId}\u0000${delta.threadId ?? ""}`;
      pendingDrafts.delete(key);
      pendingDrafts.set(key, {
        chatId: delta.externalConversationId,
        ...(delta.threadId === undefined ? {} : { threadId: delta.threadId }),
        text,
      });
      flushDrafts();
    },
    fetchAttachment(ref) {
      return media.fetchAttachment(ref, controller?.signal ?? new AbortController().signal).then((bytes) =>
        bytes === undefined
          ? undefined
          : {
              bytes,
              ...(ref.mimeType === undefined ? {} : { mimeType: ref.mimeType }),
              ...(ref.fileName === undefined ? {} : { fileName: ref.fileName }),
            },
      );
    },
  };
}
