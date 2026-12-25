// Plan 079 Task 5 (split by plan 263 Task 10): the host-mounted Telegram webhook handler.

import { asRecord } from "@arnilo/prism/util";
import { BodyReadError } from "@arnilo/prism-hosts/kit";
import { assertConnectionId, constantTimeEqual, platformLimit } from "../adapter-kit.js";
import { retryableAdmission } from "../admission.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import type { ChannelSecretSource } from "../secret-ref.js";
import type { ChannelReceive } from "../types.js";
import { callbackId, DEFAULT_MAX_REQUEST_BYTES, readRequestJson, telegramApi, updateId } from "./api.js";
import { createInboundMedia, type TelegramInboundMedia } from "./media.js";

const limit = platformLimit("Telegram");

function validWebhookSecret(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

export interface TelegramWebhookHandlerOptions {
  readonly connectionId: string;
  readonly botToken: ChannelSecretSource;
  /** Resolved once on the first request; must yield 1-256 URL-safe characters or every request fails closed. */
  readonly webhookSecret: ChannelSecretSource;
  /**
   * Admission seam, normally the channel runtime's `admit`. It receives `options.prepare` for an
   * update with attachments and must call it only after authorizing the sender.
   */
  readonly admit: ChannelReceive;
  /** Same contract as `TelegramAdapterOptions.allowGroups`; parsed updates match the poller exactly. */
  readonly allowGroups?: boolean;
  /** Same contract as `TelegramAdapterOptions.maxAttachmentBytes`. */
  readonly maxAttachmentBytes?: number;
  /** Same contract as `TelegramAdapterOptions.transcribe`; voice text is resolved only through `admit`'s `prepare`. */
  readonly transcribe?: (audio: Uint8Array, format: string | undefined, signal?: AbortSignal) => Promise<string>;
  /** Same contract as `TelegramAdapterOptions.extractDocumentText`. */
  readonly extractDocumentText?: (bytes: Uint8Array, mimeType: string | undefined, signal?: AbortSignal) => Promise<string>;
  readonly apiOrigin?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
}

/** A separately mountable Web-standard Telegram webhook handler. */
export type TelegramWebhookHandler = (request: Request) => Promise<Response>;

/**
 * Creates a host-mounted Web Request/Response handler. It neither configures a webhook nor
 * starts a listener; operators deliberately call Telegram's `setWebhook` themselves. Requests run
 * concurrently (Telegram's `max_connections`) and take no receiver lease: admission deduplicates by
 * `update_id`, and the poller refuses to start while a webhook is set.
 */
export function createTelegramWebhookHandler(options: TelegramWebhookHandlerOptions): TelegramWebhookHandler {
  return buildTelegramWebhookHandler(options, undefined);
}

export function buildTelegramWebhookHandler(
  options: TelegramWebhookHandlerOptions,
  shared: TelegramInboundMedia | undefined,
): TelegramWebhookHandler {
  assertConnectionId(options.connectionId, "Telegram");
  if (typeof options.webhookSecret !== "function") throw new TypeError("Telegram webhookSecret must be a secret source, not a literal");
  let webhookSecret: Promise<string> | undefined;
  const expectedSecret = (): Promise<string> =>
    (webhookSecret ??= options.webhookSecret().then((value) => {
      if (!validWebhookSecret(value)) throw new TypeError("Telegram webhookSecret must be 1-256 URL-safe characters");
      return value;
    }));
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const maxResponseBytes = limit(options.maxResponseBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxResponseBytes");
  const api = telegramApi({ ...options, maxResponseBytes });
  const allowGroups = options.allowGroups === true;
  const maxAttachmentBytes = limit(options.maxAttachmentBytes, DEFAULT_CHANNEL_LIMITS.maxAttachmentBytes, 1, "maxAttachmentBytes");
  const media =
    shared ??
    createInboundMedia({
      connectionId: options.connectionId,
      allowGroups,
      api,
      maxAttachmentBytes,
      ...(options.transcribe === undefined ? {} : { transcribe: options.transcribe }),
      ...(options.extractDocumentText === undefined ? {} : { extractDocumentText: options.extractDocumentText }),
    });

  return async (request) => {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return new Response("Unsupported media type", { status: 415 });
    }
    if (!constantTimeEqual(await expectedSecret(), request.headers.get("x-telegram-bot-api-secret-token"))) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      let update: Record<string, unknown> | undefined;
      try {
        update = asRecord(await readRequestJson(request, maxRequestBytes));
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return new Response(tooLarge ? "Payload too large" : "Malformed request", { status: tooLarge ? 413 : 400 });
      }
      if (update === undefined || updateId(update) === undefined) return new Response("Malformed request", { status: 400 });
      const callback = callbackId(update);
      if (callback !== undefined) {
        try {
          await api.call<boolean>("answerCallbackQuery", { callback_query_id: callback }, request.signal);
        } catch {
          return new Response("Unavailable", { status: 503 });
        }
      }
      const event = media.parseUpdate(update);
      if (event === undefined) return new Response(null, { status: 204 });
      const admission = await options.admit(event, media.admitOptions(event, request.signal));
      if (retryableAdmission(admission)) return new Response("Unavailable", { status: 503 });
      return new Response(null, { status: 204 });
    } catch {
      return new Response("Unavailable", { status: 503 });
    }
  };
}
