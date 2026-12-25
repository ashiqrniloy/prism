// The Google Chat adapter on the Chat REST API, without Google's SDK. Chat pushes every event to the
// host's endpoint, so there is no receiver to run: `start` only proves the service account.
import { randomUUID } from "node:crypto";
import { pinnedFetch } from "@arnilo/prism/net";
import { asRecord, ignore } from "@arnilo/prism/util";
import { BodyReadError } from "@arnilo/prism-hosts/kit";
import {
  assertConnectionId,
  backoffDelayMs,
  chunkText,
  platformLimit,
  RetryAfterCapError,
  readBody,
  safeReport,
  sendWithRetry,
} from "../adapter-kit.js";
import { retryableAdmission } from "../admission.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import { deliverFiles } from "../outbound-files.js";
import { JwtRefusedError, retryAfterMs } from "../platform-http.js";
import { assertTextFormat, type ChannelTextFormat, googleChatPlain, renderPieces } from "../render.js";
import type { ChannelSecretSource } from "../secret-ref.js";
import type { ChannelAdapter, ChannelReceive, ChannelReceiverReport, ChannelReply, ChannelReplyFile, ChannelSendResult } from "../types.js";
import {
  assertGoogleChatAudience,
  createGoogleChatToken,
  createGoogleChatVerifier,
  type GoogleChatAudience,
  GoogleChatCredentialError,
} from "./auth.js";
import { cardUnits, googleChatCard } from "./cards.js";
import { isThreadOf, parseGoogleChatEvent, SPACE_NAME } from "./events.js";

const limit = platformLimit("Google Chat");

const API_ORIGIN = "https://chat.googleapis.com";
/** Chat counts 32,000 bytes a message: this fits in any script, with every character escaped. */
const TEXT_CODE_UNITS = 4_000;
/** Leaves room for the buttons in a message of 32,000 bytes. */
const CARD_CODE_UNITS = 24_000;
const DEFAULT_MAX_REQUEST_BYTES = 256 * 1024;
const MAX_SEND_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 30_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 20_000;

class GoogleChatApiError extends Error {
  constructor(
    /** Absent when no answer arrived. */
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super("Google Chat API request failed");
    this.name = "GoogleChatApiError";
  }
}

export interface GoogleChatAdapterOptions extends GoogleChatAudience {
  /** Stable host-selected connection id; it is never read from Google Chat input. */
  readonly connectionId: string;
  /** The service account's JSON key file; it never reaches events or errors. */
  readonly serviceAccountKey: ChannelSecretSource;
  /** How a final reply's Markdown is sent (default `"markdown"`). Notices are always plain. */
  readonly format?: ChannelTextFormat;
  /** Largest event read (default 256 KiB). */
  readonly maxRequestBytes?: number;
  /** Longest `Retry-After` a send waits out (default 60,000 ms, the channel `maxRetryAfterMs` limit). */
  readonly maxRetryAfterMs?: number;
  /** Replaces the DNS-pinned client for every request to Google. */
  readonly fetch?: typeof globalThis.fetch;
  /** `degraded` with `ERR_PRISM_CHANNEL_AUTH` when Google refuses the service account, `running` when it takes it again. */
  readonly onReceiverState?: ChannelReceiverReport;
  /** Sees each access token before its first use, so the host can redact it. */
  readonly onToken?: (token: string) => void;
}

export interface GoogleChatAdapter extends ChannelAdapter {
  /** The app's HTTP endpoint: checks Google's token, then admits the event. */
  handleRequest(request: Request, receive: ChannelReceive): Promise<Response>;
  /** Admits an event the host has already verified, in either shape Chat sends. */
  receiveVerified(event: unknown, receive: ChannelReceive): Promise<unknown>;
}

/** The outcome of a failed send; throws when the message may have landed. */
function sendFailure(error: unknown, sent: boolean): ChannelSendResult {
  if (!sent) {
    if (error instanceof RetryAfterCapError) return { delivered: false, reason: `google_chat_rate_limited:retry_after_${error.seconds}s` };
    if (error instanceof GoogleChatCredentialError) {
      return { delivered: false, reason: error.refused ? "google_chat_unauthorized" : "google_chat_token_unavailable" };
    }
    if (error instanceof GoogleChatApiError && error.status !== undefined && error.status < 500) {
      const reasons: Readonly<Record<number, string>> = {
        401: "google_chat_unauthorized",
        403: "google_chat_forbidden",
        404: "google_chat_not_found",
        429: "google_chat_rate_limited",
      };
      return { delivered: false, reason: reasons[error.status] ?? "google_chat_api_error" };
    }
  }
  throw new Error("Google Chat delivery outcome unknown");
}

function answer(status: number, text: string): Response {
  return new Response(text, { status });
}

/** An empty JSON object acknowledges the event; the reply is sent through the API. */
const acknowledged = (): Response => Response.json({});

/** A `multipart/related` upload: the file's name as JSON, then its bytes. */
function uploadBody(file: ChannelReplyFile): { readonly type: string; readonly bytes: Uint8Array } {
  const boundary = `prism-${randomUUID()}`;
  const head =
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ filename: file.fileName })}\r\n` +
    `--${boundary}\r\ncontent-type: ${file.mimeType}\r\n\r\n`;
  return {
    type: `multipart/related; boundary=${boundary}`,
    bytes: Buffer.concat([Buffer.from(head), file.bytes, Buffer.from(`\r\n--${boundary}--`)]),
  };
}

/** Creates the Google Chat adapter. The host mounts `handleRequest` as the app's HTTP endpoint. */
export function createGoogleChatAdapter(options: GoogleChatAdapterOptions): GoogleChatAdapter {
  const { connectionId } = options;
  assertConnectionId(connectionId, "Google Chat");
  assertGoogleChatAudience(options);
  if (typeof options.serviceAccountKey !== "function") {
    throw new TypeError("Google Chat serviceAccountKey must be a secret source, not a literal");
  }
  assertTextFormat(options.format, "Google Chat");
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const report = safeReport(options.onReceiverState);
  const verify = createGoogleChatVerifier(options);
  const tokens = createGoogleChatToken(options);
  const controller = new AbortController();
  /** An add-on's button calls a URL; otherwise the name only comes back in the event. */
  const callback = options.addOn === true && options.endpointUrl !== undefined ? options.endpointUrl : "prism";
  let refused = false;

  async function accessToken(): Promise<string> {
    try {
      const token = await tokens.get();
      if (refused) report("running");
      refused = false;
      return token;
    } catch (error) {
      if (error instanceof GoogleChatCredentialError && error.refused) {
        refused = true;
        report("degraded", { code: "ERR_PRISM_CHANNEL_AUTH", message: error.message });
      }
      throw error;
    }
  }

  async function post(url: URL, type: string, body: string | Uint8Array): Promise<Record<string, unknown> | undefined> {
    const token = await accessToken();
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": type, authorization: `Bearer ${token}` },
      body: body as BodyInit,
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
    };
    let response: Response;
    try {
      response = await (options.fetch === undefined
        ? pinnedFetch(url, init, { errorPrefix: "Google Chat send", ssrf: { allowedHostnames: [url.hostname] } })
        : options.fetch(url, init));
    } catch {
      throw new GoogleChatApiError();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(ignore("the refused response body is discarded; its status is the error"));
      if (response.status === 401) tokens.drop(token);
      throw new GoogleChatApiError(response.status, retryAfterMs(response.headers.get("retry-after")));
    }
    try {
      return asRecord(JSON.parse((await readBody(response, maxRequestBytes)).toString("utf8")));
    } catch (error) {
      ignore("the request was accepted; only its answer is missing")(error);
      return undefined;
    }
  }

  /**
   * Retries a rate limit, a server error, a lost answer, a failed token request and, once, a refused token: `send` must
   * be safe to repeat.
   */
  async function repeat<T>(send: () => Promise<T>): Promise<T> {
    let attempt = 0;
    let uncertain = false;
    let renewed = false;
    try {
      return await sendWithRetry(send, {
        maxAttempts: MAX_SEND_ATTEMPTS,
        maxRetryAfterMs,
        signal: controller.signal,
        retryAfterMs(error) {
          const api = error instanceof GoogleChatApiError ? error : undefined;
          if (api?.status === 401 && !renewed) {
            renewed = true;
            return 0;
          }
          if (api === undefined) {
            // Nothing was sent without a token.
            if (!(error instanceof GoogleChatCredentialError) || error.refused) return undefined;
          } else if (api.status === undefined || api.status >= 500) uncertain = true;
          else if (api.status !== 429) return undefined;
          attempt += 1;
          return api?.retryAfterMs ?? backoffDelayMs(attempt, RETRY_BASE_MS, RETRY_MAX_MS);
        },
      });
    } catch (error) {
      // An earlier attempt may have landed, whatever the last one was refused for.
      throw uncertain ? new GoogleChatApiError() : error;
    }
  }

  async function sendMessage(space: string, threadId: string | undefined, message: Record<string, unknown>): Promise<string | undefined> {
    const url = new URL(`/v1/${space}/messages`, API_ORIGIN);
    // Chat creates one message per request id, so a repeated attempt never posts twice.
    url.searchParams.set("requestId", randomUUID());
    if (threadId !== undefined) url.searchParams.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    const body = JSON.stringify({ ...message, ...(threadId === undefined ? {} : { thread: { name: threadId } }) });
    const name = (await repeat(() => post(url, "application/json; charset=utf-8", body)))?.name;
    return typeof name === "string" ? name : undefined;
  }

  // The syntax is always named: without it, a setting of the app would decide how the text is read.
  const textMessage = (text: string) => ({ text, markupSyntax: "MARKUP_SYNTAX_MARKDOWN" });
  const plainMessage = (text: string) => textMessage(googleChatPlain(text));

  /** The messages of a reply: text, and for a reply with buttons a card last. `undefined` when the buttons do not fit. */
  function messages(reply: ChannelReply): Record<string, unknown>[] | undefined {
    if (reply.card === true || reply.controls !== undefined) {
      const chunks = reply.card === true ? [reply.text] : chunkText(reply.text, { maxChars: TEXT_CODE_UNITS });
      const card = googleChatCard(chunks.pop() ?? "", reply.controls ?? [], callback, reply.threadId);
      return card === undefined ? undefined : [...chunks.map(plainMessage), card];
    }
    const pieces = options.format === "plain" || reply.kind !== "final" ? [] : renderPieces("google-chat", reply.text, TEXT_CODE_UNITS);
    if (pieces.length > 0) return pieces.map((piece) => textMessage(piece.text));
    return chunkText(reply.text, { maxChars: TEXT_CODE_UNITS }).map(plainMessage);
  }

  async function sendFile(space: string, threadId: string | undefined, file: ChannelReplyFile): Promise<string | undefined> {
    const { type, bytes } = uploadBody(file);
    const url = new URL(`/upload/v1/${space}/attachments:upload?uploadType=multipart`, API_ORIGIN);
    const uploaded = await repeat(() => post(url, type, bytes));
    const attachmentDataRef = asRecord(uploaded?.attachmentDataRef);
    if (attachmentDataRef === undefined) throw new Error("Google Chat upload returned no attachment");
    return await sendMessage(space, threadId, { attachment: [{ attachmentDataRef }] });
  }

  async function receiveVerified(event: unknown, receive: ChannelReceive): Promise<unknown> {
    const parsed = parseGoogleChatEvent(connectionId, event);
    if (parsed === undefined) return undefined;
    // Known to the redactor before the run starts: the reply is redacted and journaled before it is sent.
    await accessToken();
    return await receive(parsed);
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "deadline",
      controls: "callback",
      maxTextCodeUnits: TEXT_CODE_UNITS,
      maxCardCodeUnits: CARD_CODE_UNITS,
      cardCodeUnits: cardUnits,
    },
    async start() {
      if (controller.signal.aborted) throw new Error("Google Chat adapter is stopped");
      await accessToken();
    },
    async send(reply) {
      const { externalConversationId: space, threadId } = reply;
      if (reply.connectionId !== connectionId || !SPACE_NAME.test(space) || (threadId !== undefined && !isThreadOf(space, threadId))) {
        return { delivered: false, reason: "invalid_destination" };
      }
      const outgoing = messages(reply);
      if (outgoing === undefined) return { delivered: false, reason: "invalid_controls" };
      if (outgoing.length === 0 && !reply.files?.length) return { delivered: false, reason: "empty_reply" };
      let messageId: string | undefined;
      let sent = false;
      try {
        for (const message of outgoing) {
          messageId = (await sendMessage(space, threadId, message)) ?? messageId;
          sent = true;
        }
      } catch (error) {
        return sendFailure(error, sent);
      }
      return await deliverFiles(
        reply.files,
        sent ? { messageId } : undefined,
        async (file) => await sendFile(space, threadId, file),
        (text) => sendMessage(space, threadId, plainMessage(text)),
      );
    },
    async stop() {
      controller.abort(new Error("Google Chat adapter stopped"));
    },
    receiveVerified,
    async handleRequest(request, receive) {
      if (request.method !== "POST") return answer(405, "Method not allowed");
      try {
        await verify(request.headers.get("authorization"));
      } catch (error) {
        return error instanceof JwtRefusedError ? answer(401, "Unauthorized") : answer(503, "Unavailable");
      }
      let event: Record<string, unknown> | undefined;
      try {
        event = asRecord(JSON.parse((await readBody(request, maxRequestBytes)).toString("utf8")));
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return tooLarge ? answer(413, "Payload too large") : answer(400, "Malformed request");
      }
      // The other shape means that `addOn` and the app's configuration disagree.
      if (event === undefined || (asRecord(event.chat) !== undefined) !== (options.addOn === true)) return answer(400, "Malformed request");
      try {
        return retryableAdmission(await receiveVerified(event, receive)) ? answer(503, "Unavailable") : acknowledged();
      } catch {
        return answer(503, "Unavailable");
      }
    },
  };
}
