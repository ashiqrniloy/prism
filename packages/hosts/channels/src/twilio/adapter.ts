// WhatsApp and SMS through Twilio's REST API, without its SDK. Twilio posts every message to the host's webhook, so there
// is no receiver to run: `start` only proves the credentials.
import { pinnedFetch } from "@arnilo/prism/net";
import { asRecord, ignore } from "@arnilo/prism/util";
import { BodyReadError } from "@arnilo/prism-hosts/kit";
import {
  assertConnectionId,
  backoffDelayMs,
  delay,
  platformLimit,
  RetryAfterCapError,
  readBody,
  safeReport,
  sendWithRetry,
} from "../adapter-kit.js";
import { retryableAdmission } from "../admission.js";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { deliverFiles } from "../outbound-files.js";
import { retryAfterMs } from "../platform-http.js";
import { assertTextFormat, type ChannelTextFormat } from "../render.js";
import type { ChannelSecretSource } from "../secret-ref.js";
import type {
  ChannelAdapter,
  ChannelAttachmentBytes,
  ChannelAttachmentRef,
  ChannelInboundEvent,
  ChannelReceive,
  ChannelReceiverReport,
  ChannelReply,
  ChannelSendResult,
} from "../types.js";
import { joinMessageSids, markReplyFailed } from "./delivery-report.js";
import { fetchTwilioMedia } from "./media.js";
import { cardUnits, messageBodies, TWILIO_TEXT_CODE_UNITS } from "./messages.js";
import { createTwilioWindows } from "./session-window.js";
import { verifyTwilioSignature } from "./signature.js";
import {
  ACCOUNT_SID,
  conversationAddress,
  isStatusReport,
  MESSAGE_SID,
  parseTwilioWebhook,
  reportedFailure,
  TWILIO_API_HOST,
  type TwilioAddress,
  type TwilioChannel,
  type TwilioFailure,
  twilioAddress,
  twilioNumber,
} from "./webhook.js";

const limit = platformLimit("Twilio");

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_MAX_MESSAGES_PER_REPLY = 10;
const MAX_API_RESPONSE_BYTES = 256 * 1024;
const MAX_SEND_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRY_BASE_MS = 1_000;
/** A delivery report can come before its reply is journaled; Twilio waits up to 15 s for the answer. */
const REPORT_WAITS_MS = [0, 250, 1_000, 3_000];
const SHORT_CODE_DIGITS = 6;
const API_KEY_SID = /^SK[0-9a-f]{32}$/i;
const CONTENT_SID = /^HX[0-9a-f]{32}$/i;
/** Twilio's code for a free-form WhatsApp message outside the 24-hour window. */
const OUTSIDE_WINDOW_CODE = 63_016;

class TwilioApiError extends Error {
  constructor(
    /** Absent when no answer arrived. */
    readonly status?: number,
    /** Twilio's numeric error code. */
    readonly code?: number,
    readonly retryAfter?: number,
  ) {
    super("Twilio API request failed");
    this.name = "TwilioApiError";
  }
}

/** An approved WhatsApp template for notices outside the 24-hour window. */
export interface TwilioNotifyTemplate {
  /** The template's Content SID (`HX…`). */
  readonly contentSid: string;
  /** The template's variables for a notice, for example `(text) => ({ "1": text })`. */
  readonly variables: (text: string) => Readonly<Record<string, string>>;
}

export interface TwilioAdapterOptions {
  /** Stable host-selected connection id; it is never read from Twilio input. */
  readonly connectionId: string;
  readonly accountSid: string;
  /** The account's auth token. It checks every webhook, and signs in to the API when there is no `apiKey`. */
  readonly authToken: ChannelSecretSource;
  /** Signs in to the API instead of the auth token. */
  readonly apiKey?: { readonly sid: string; readonly secret: ChannelSecretSource };
  /** The Twilio sender of each channel: `whatsapp:+15551234567` for WhatsApp, a bare number for SMS. */
  readonly from: string | readonly string[];
  /** The channels to serve (default: one per `from`). Messages of any other are ignored. */
  readonly channels?: readonly TwilioChannel[];
  /** The public `https:` URL Twilio posts to, exactly as configured there. Signatures are checked against it. */
  readonly webhookUrl: string;
  /** Without it, a WhatsApp notice outside the 24-hour window is refused (`outside_session_window`). */
  readonly notifyTemplate?: TwilioNotifyTemplate;
  /** Keeps the 24-hour windows, and is searched for the reply of a delivery report: pass the runtime's store (default: in memory). */
  readonly checkpoints?: CheckpointStore;
  /** How a final reply's Markdown is sent (default `"markdown"`). Notices are always plain. */
  readonly format?: ChannelTextFormat;
  /** Most messages one reply is split into; the rest is left out (default 10). */
  readonly maxMessagesPerReply?: number;
  /** Largest webhook read (default 64 KiB). */
  readonly maxRequestBytes?: number;
  /** Largest picture read (default 1 MiB, the channel `maxAttachmentBytes` limit). */
  readonly maxAttachmentBytes?: number;
  /** Longest wait between two attempts of a send (default 60,000 ms, the channel `maxRetryAfterMs` limit). */
  readonly maxRetryAfterMs?: number;
  /** The runtime's record bound, for rewriting a reply record (default 128 KiB, the channel `maxJournalRecordBytes` limit). */
  readonly maxJournalRecordBytes?: number;
  /** Replaces the DNS-pinned client for every request. */
  readonly fetch?: typeof globalThis.fetch;
  /** `degraded` with `ERR_PRISM_CHANNEL_AUTH` when Twilio refuses the credentials, `running` when it takes them again. */
  readonly onReceiverState?: ChannelReceiverReport;
}

export interface TwilioAdapter extends ChannelAdapter {
  /** The webhook for incoming messages and delivery reports: checks the signature, then admits the message. */
  handleRequest(request: Request, receive: ChannelReceive): Promise<Response>;
  /** Admits the parameters of a webhook the host has already verified. */
  receiveVerified(params: URLSearchParams, receive: ChannelReceive): Promise<unknown>;
  /** Admits an event built with `parseTwilioWebhook`. Use it instead of the runtime's `admit`: it opens WhatsApp's 24-hour window. */
  receiveEvent(event: ChannelInboundEvent, receive: ChannelReceive): Promise<unknown>;
  /** Reads a picture of an admitted event; the runtime's `fetchAttachment`. */
  fetchAttachment(ref: ChannelAttachmentRef): Promise<ChannelAttachmentBytes | undefined>;
  /** Whether a notice can be sent to this conversation now: always for SMS, and for WhatsApp in the 24-hour window or with a template. */
  canNotify(externalConversationId: string): Promise<boolean>;
}

function sendersOf(options: TwilioAdapterOptions): ReadonlyMap<TwilioChannel, TwilioAddress> {
  const senders = new Map<TwilioChannel, TwilioAddress>();
  for (const value of typeof options.from === "string" ? [options.from] : options.from) {
    const sender = twilioAddress(value);
    if (sender === undefined) throw new TypeError('Twilio from must be a phone number, with "whatsapp:" before it for WhatsApp');
    // Twilio writes a sender in E.164 form, so a number without the plus sign would match no message.
    if (!sender.address.startsWith("+") && (sender.channel === "whatsapp" || sender.address.length > SHORT_CODE_DIGITS)) {
      throw new TypeError("Twilio from must start its number with + and the country code; only an SMS short code goes without");
    }
    if (senders.has(sender.channel)) throw new TypeError(`Twilio from has more than one ${sender.channel} sender`);
    senders.set(sender.channel, sender);
  }
  const channels = options.channels ?? [...senders.keys()];
  if (channels.length === 0) throw new TypeError("Twilio needs at least one channel");
  return new Map(
    channels.map((channel) => {
      const sender = senders.get(channel);
      if (sender === undefined) throw new TypeError(`Twilio channel ${channel} has no sender in from`);
      return [channel, sender];
    }),
  );
}

function assertOptions(options: TwilioAdapterOptions): void {
  assertConnectionId(options.connectionId, "Twilio");
  assertTextFormat(options.format, "Twilio");
  if (!ACCOUNT_SID.test(options.accountSid)) throw new TypeError("Twilio accountSid must be an account SID (AC…)");
  if (typeof options.authToken !== "function") throw new TypeError("Twilio authToken must be a secret source, not a literal");
  if (options.apiKey !== undefined) {
    if (!API_KEY_SID.test(options.apiKey.sid)) throw new TypeError("Twilio apiKey.sid must be an API key SID (SK…)");
    if (typeof options.apiKey.secret !== "function") throw new TypeError("Twilio apiKey.secret must be a secret source, not a literal");
  }
  const url = URL.canParse(options.webhookUrl) ? new URL(options.webhookUrl) : undefined;
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new TypeError("Twilio webhookUrl must be the public https: URL of the webhook, without credentials");
  }
  const template = options.notifyTemplate;
  if (template !== undefined && (!CONTENT_SID.test(template.contentSid) || typeof template.variables !== "function")) {
    throw new TypeError("Twilio notifyTemplate needs a contentSid (HX…) and a variables function");
  }
}

/** The reason of a send that Twilio refused; throws when the message may have landed. */
function sendFailure(error: unknown, sent: boolean): ChannelSendResult {
  if (!sent) {
    if (error instanceof RetryAfterCapError) return { delivered: false, reason: `twilio_rate_limited:retry_after_${error.seconds}s` };
    if (error instanceof TwilioApiError && error.status !== undefined && error.status < 500) {
      if (error.code === OUTSIDE_WINDOW_CODE) return { delivered: false, reason: "outside_session_window" };
      if (error.status === 401) return { delivered: false, reason: "twilio_unauthorized" };
      if (error.status === 429) return { delivered: false, reason: "twilio_rate_limited" };
      return { delivered: false, reason: error.code === undefined ? "twilio_api_error" : `twilio_api_error:${error.code}` };
    }
  }
  throw new Error("Twilio delivery outcome unknown");
}

function answer(status: number, text: string): Response {
  return new Response(text, { status });
}

/** An empty TwiML document: the reply is sent through the API, not in this answer. */
function accepted(): Response {
  return new Response("<Response></Response>", { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
}

/** Creates the Twilio adapter. The host mounts `handleRequest` at `webhookUrl`. */
export function createTwilioAdapter(options: TwilioAdapterOptions): TwilioAdapter {
  assertOptions(options);
  const { accountSid, connectionId, notifyTemplate } = options;
  const senders = sendersOf(options);
  const maxMessages = limit(options.maxMessagesPerReply, DEFAULT_MAX_MESSAGES_PER_REPLY, 1, "maxMessagesPerReply");
  const maxRequestBytes = limit(options.maxRequestBytes, DEFAULT_MAX_REQUEST_BYTES, 1024, "maxRequestBytes");
  const maxAttachmentBytes = limit(options.maxAttachmentBytes, DEFAULT_CHANNEL_LIMITS.maxAttachmentBytes, 1, "maxAttachmentBytes");
  const maxRetryAfterMs = limit(options.maxRetryAfterMs, DEFAULT_CHANNEL_LIMITS.maxRetryAfterMs, 1, "maxRetryAfterMs");
  const maxRecordBytes = limit(options.maxJournalRecordBytes, DEFAULT_CHANNEL_LIMITS.maxJournalRecordBytes, 1, "maxJournalRecordBytes");
  const checkpoints = options.checkpoints ?? createMemoryCheckpointStore();
  const windows = createTwilioWindows(connectionId, checkpoints);
  const report = safeReport(options.onReceiverState);
  const messagesUrl = `https://${TWILIO_API_HOST}/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const controller = new AbortController();
  /** Message ids of the replies being sent now, each with the end of its send: only then is the reply journaled. */
  const sending = new Map<string, Promise<void>>();
  let refused = false;

  async function authorization(): Promise<string> {
    const { apiKey } = options;
    const pair = apiKey === undefined ? `${accountSid}:${await options.authToken()}` : `${apiKey.sid}:${await apiKey.secret()}`;
    return `Basic ${Buffer.from(pair).toString("base64")}`;
  }

  /** One request to Twilio's API; a refused credential shows in the connection's health. */
  async function call(url: string, body?: URLSearchParams): Promise<Response> {
    const init: RequestInit = {
      headers: {
        authorization: await authorization(),
        ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
      },
      ...(body === undefined ? {} : { method: "POST", body: body.toString() }),
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    };
    const send = async (): Promise<Response> => {
      if (options.fetch !== undefined) return await options.fetch(url, init);
      return await pinnedFetch(new URL(url), init, { errorPrefix: "Twilio API", ssrf: { allowedHostnames: [TWILIO_API_HOST] } });
    };
    const response = await send().catch(() => {
      throw new TwilioApiError();
    });
    if (response.status === 401 || response.status === 403) {
      refused = true;
      report("degraded", { code: "ERR_PRISM_CHANNEL_AUTH", message: "Twilio refused the credentials" });
    } else if (response.ok && refused) {
      refused = false;
      report("running");
    }
    return response;
  }

  async function answerOf(response: Response): Promise<Record<string, unknown> | undefined> {
    try {
      return asRecord(JSON.parse((await readBody(response, MAX_API_RESPONSE_BYTES)).toString("utf8")));
    } catch (error) {
      ignore("the status already says whether the message was taken")(error);
      return undefined;
    }
  }

  async function post(fields: Record<string, string>): Promise<string | undefined> {
    const response = await call(messagesUrl, new URLSearchParams({ ...fields, StatusCallback: options.webhookUrl }));
    const result = await answerOf(response);
    if (!response.ok) {
      const code = typeof result?.code === "number" ? result.code : undefined;
      throw new TwilioApiError(response.status, code, retryAfterMs(response.headers.get("retry-after")));
    }
    return typeof result?.sid === "string" && MESSAGE_SID.test(result.sid) ? result.sid : undefined;
  }

  function postWithRetry(fields: Record<string, string>): Promise<string | undefined> {
    let attempt = 0;
    return sendWithRetry(() => post(fields), {
      maxAttempts: MAX_SEND_ATTEMPTS,
      maxRetryAfterMs,
      signal: controller.signal,
      retryAfterMs(error) {
        if (!(error instanceof TwilioApiError) || error.status === undefined) return undefined;
        if (error.status !== 429 && error.status < 500) return undefined;
        attempt += 1;
        return error.retryAfter ?? Math.min(maxRetryAfterMs, backoffDelayMs(attempt, RETRY_BASE_MS, maxRetryAfterMs));
      },
    });
  }

  function templateFields(text: string): Record<string, string> | undefined {
    if (notifyTemplate === undefined) return undefined;
    return { ContentSid: notifyTemplate.contentSid, ContentVariables: JSON.stringify(notifyTemplate.variables(text)) };
  }

  /** The content of each message; a string says why the reply cannot be sent. */
  async function contents(reply: ChannelReply, to: TwilioAddress): Promise<readonly Record<string, string>[] | string> {
    if (to.channel === "whatsapp" && !(await windows.isOpen(reply.externalConversationId))) {
      const isNotice = reply.kind === "notice" && reply.controls === undefined && reply.card !== true;
      const template = isNotice ? templateFields(reply.text) : undefined;
      return template === undefined ? "outside_session_window" : [template];
    }
    const bodies = messageBodies(reply, to.channel, options.format, maxMessages);
    if (bodies === undefined) return "invalid_controls";
    if (bodies.length === 0 && !reply.files?.length) return "empty_reply";
    return bodies.map((Body) => ({ Body }));
  }

  /**
   * Writes a failed delivery into the reply journal; `false` when no reply of the last two days holds the message. A
   * reply with messages still to send is written when they are done, which can take longer than Twilio waits.
   */
  async function recordFailure(failure: TwilioFailure): Promise<boolean> {
    for (const wait of REPORT_WAITS_MS) {
      await delay(wait, controller.signal);
      const sent = sending.get(failure.messageSid);
      if (sent !== undefined) {
        void sent.then(() => recordFailure(failure));
        return true;
      }
      const marked = await markReplyFailed(checkpoints, connectionId, maxRecordBytes, failure).catch(
        ignore("a store failure counts as not found: it is tried again, then the report is answered 503"),
      );
      if (marked === true) return true;
      if (controller.signal.aborted) return false;
    }
    return false;
  }

  async function receiveVerified(params: URLSearchParams, receive: ChannelReceive): Promise<unknown> {
    if (isStatusReport(params)) {
      const failure = reportedFailure(params);
      return failure === undefined ? undefined : { recorded: await recordFailure(failure) };
    }
    const event = parseTwilioWebhook(connectionId, params);
    const from = twilioAddress(params.get("From"));
    const to = twilioAddress(params.get("To"));
    const sender = from === undefined ? undefined : senders.get(from.channel);
    // A message to another number of the account is not for this connection.
    if (event === undefined || sender === undefined || to?.channel !== sender.channel || to.address !== sender.address) return undefined;
    return await receiveEvent(event, receive);
  }

  async function receiveEvent(event: ChannelInboundEvent, receive: ChannelReceive): Promise<unknown> {
    const id = event.externalConversationId;
    if (conversationAddress(id)?.channel !== "whatsapp") return await receive(event);
    windows.remember(id);
    const admission = await receive(event);
    // Only a sender the host admitted makes it write.
    if (asRecord(admission)?.status === "accepted") await windows.save(id);
    return admission;
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "deadline",
      controls: "command",
      maxTextCodeUnits: TWILIO_TEXT_CODE_UNITS,
      maxCardCodeUnits: TWILIO_TEXT_CODE_UNITS,
      cardCodeUnits: cardUnits,
    },
    async start() {
      if (controller.signal.aborted) throw new Error("Twilio adapter is stopped");
      const response = await call(`${messagesUrl}?PageSize=1`);
      await response.body?.cancel().catch(ignore("only the status matters"));
      if (response.status === 401 || response.status === 403) throw new Error("Twilio refused the credentials");
      if (!response.ok) throw new Error(`Twilio answered the credential check with HTTP ${response.status}`);
    },
    async send(reply) {
      const to = conversationAddress(reply.externalConversationId);
      const sender = to === undefined ? undefined : senders.get(to.channel);
      if (reply.connectionId !== connectionId || to === undefined || sender === undefined) {
        return { delivered: false, reason: "invalid_destination" };
      }
      const messages = await contents(reply, to);
      if (typeof messages === "string") return { delivered: false, reason: messages };
      const send = (content: Record<string, string>) => postWithRetry({ From: twilioNumber(sender), To: twilioNumber(to), ...content });
      const sids: string[] = [];
      let finish = () => {};
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let sent = false;
      try {
        for (const content of messages) {
          const sid = await send(content);
          sent = true;
          if (sid === undefined) continue;
          sids.push(sid);
          sending.set(sid, done);
        }
      } catch (error) {
        return sendFailure(error, sent);
      } finally {
        for (const sid of sids) sending.delete(sid);
        finish();
      }
      return await deliverFiles(
        reply.files,
        sent ? { messageId: sids.length === 0 ? undefined : joinMessageSids(sids) } : undefined,
        async () => {
          throw new Error("Twilio takes a file only as a public URL");
        },
        (text) => send({ Body: text }),
      );
    },
    async stop() {
      controller.abort(new Error("Twilio adapter stopped"));
    },
    receiveVerified,
    receiveEvent,
    async fetchAttachment(ref) {
      return await fetchTwilioMedia(ref, {
        accountSid,
        authorization,
        maxBytes: maxAttachmentBytes,
        signal: controller.signal,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
    },
    async canNotify(id) {
      return conversationAddress(id)?.channel !== "whatsapp" || notifyTemplate !== undefined || (await windows.isOpen(id));
    },
    async handleRequest(request, receive) {
      if (request.method !== "POST") return answer(405, "Method not allowed");
      const signature = request.headers.get("x-twilio-signature");
      if (signature === null) return answer(403, "Forbidden");
      let params: URLSearchParams;
      try {
        params = new URLSearchParams((await readBody(request, maxRequestBytes)).toString("utf8"));
      } catch (error) {
        const tooLarge = error instanceof BodyReadError && error.reason === "too_large";
        return tooLarge ? answer(413, "Payload too large") : answer(400, "Malformed request");
      }
      try {
        const verified = verifyTwilioSignature(await options.authToken(), options.webhookUrl, params, signature);
        if (!verified || params.get("AccountSid") !== accountSid) return answer(403, "Forbidden");
        const result = await receiveVerified(params, receive);
        const isUnmatched = asRecord(result)?.recorded === false;
        return isUnmatched || retryableAdmission(result) ? answer(503, "Unavailable") : accepted();
      } catch {
        return answer(503, "Unavailable");
      }
    },
  };
}
