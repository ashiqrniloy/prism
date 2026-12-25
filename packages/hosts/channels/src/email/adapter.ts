// The email adapter. The host hands over each raw mail with its mail server's verdict; there is no mailbox reader and
// no HTTP entry here. A reply is one mail to the proven sender, never to a `Reply-To`.
import { ignore } from "@arnilo/prism/util";
import { assertConnectionId, platformLimit, safeReport } from "../adapter-kit.js";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { assertTextFormat, type ChannelTextFormat, escapeControls, renderCard, renderPieces } from "../render.js";
import type {
  ChannelAdapter,
  ChannelAdmission,
  ChannelAttachmentBytes,
  ChannelAttachmentRef,
  ChannelReceive,
  ChannelReceiverReport,
  ChannelReply,
  ChannelReplyControl,
  ChannelSendResult,
} from "../types.js";
import { isEmailAddress } from "./address.js";
import { authenticates, type EmailAuthentication, type EmailRequireAuth, readAuthenticationResults } from "./auth.js";
import { type EmailContent, type EmailMessage, replyMessage } from "./mime.js";
import { bytesOf, type EmailHead, type ParsedEmail, parseBody, parseHead, type RawEmail } from "./parse.js";
import { createEmailThreads } from "./threads.js";
import { EmailNotSentError, type EmailTransport } from "./transport.js";

const limit = platformLimit("Email");

const EMAIL_TEXT_CODE_UNITS = 100_000;
const DEFAULT_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_REPLIES_PER_SENDER_PER_HOUR = 20;
/** Pictures kept for turns that have not read them yet, in mails of `maxMessageBytes`; past it the oldest go first. */
const HELD_MAILS = 4;
const HOUR_MS = 60 * 60_000;
/** Senders whose reply times are kept before the ones without a recent reply are dropped. */
const RATE_SWEEP_SENDERS = 1_000;
const MAX_CONTROLS = 8;

/** One received mail and what the host's mail server found out about its sender. */
export interface VerifiedEmail {
  readonly raw: RawEmail;
  /** The verdict. Left out, it is read from the header of `trustedAuthservId`; without that nothing is admitted. */
  readonly authenticated?: EmailAuthentication;
}

export interface EmailAdapterOptions {
  /** Stable host-selected connection id. */
  readonly connectionId: string;
  /** The agent's own address: the `From` of every reply. Mail from it is dropped. */
  readonly address: string;
  readonly transport: EmailTransport;
  /** What proves a sender (default `"dmarc"`). */
  readonly requireAuth?: EmailRequireAuth;
  /**
   * The id your own mail server writes into `Authentication-Results`. Set it only when that server removes headers
   * with its id from incoming mail (RFC 8601, section 5).
   */
  readonly trustedAuthservId?: string;
  /** Keeps where each conversation is answered (default: in memory, so nothing can be sent after a restart until a mail arrives). */
  readonly checkpoints?: CheckpointStore;
  /** `"markdown"` (default) adds an HTML part to a final reply; `"plain"` sends text only. */
  readonly format?: ChannelTextFormat;
  /** Largest raw mail read, attachments included (default 10 MiB). */
  readonly maxMessageBytes?: number;
  /** The runtime's `limits.maxInputBytes` (default 32 KiB); 8 times as many characters of a body are read. */
  readonly maxInputBytes?: number;
  /** Mails sent to one address in any hour (default 20), counted in memory by this process. */
  readonly maxRepliesPerSenderPerHour?: number;
  /** `degraded` with `ERR_PRISM_CHANNEL_AUTH` when the transport's credentials are refused, `running` when a mail goes out again. */
  readonly onReceiverState?: ChannelReceiverReport;
}

export interface EmailAdapter extends ChannelAdapter {
  /** Admits one received mail. Resolves `undefined` for a mail that is dropped (automatic, or without new text). */
  receiveVerified(mail: VerifiedEmail, receive: ChannelReceive): Promise<unknown>;
  /** The bytes of an attachment of an admitted mail, once. */
  fetchAttachment(ref: ChannelAttachmentRef): Promise<ChannelAttachmentBytes | undefined>;
}

/** The typed commands that stand in for buttons; `undefined` when a control has no command. */
function commands(controls: readonly ChannelReplyControl[]): string | undefined {
  if (controls.length === 0 || controls.length > MAX_CONTROLS) return undefined;
  const lines = controls.map(({ label, value }) => {
    const decision = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(value);
    if (decision !== null) return `/${decision[1] === "a" ? "approve" : "deny"} ${decision[2]}`;
    const answer = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(value);
    return answer === null ? undefined : `${label.replace(/\s+/g, " ")}:\n/answer ${answer[1]} ${answer[2]}`;
  });
  if (lines.includes(undefined)) return undefined;
  return `To answer, reply to this mail with one of these as the first line:\n\n${lines.join("\n")}`;
}

function page(html: string): string {
  return `<!DOCTYPE html>\n<html><body>${html}</body></html>\n`;
}

/** Counts the mails to each address over the last hour. */
function createReplyRate(max: number) {
  const sent = new Map<string, number[]>();
  const recent = (times: readonly number[], now: number) => times.filter((time) => now - time < HOUR_MS);
  return {
    take(address: string): boolean {
      const now = Date.now();
      if (sent.size > RATE_SWEEP_SENDERS) {
        for (const [key, times] of sent) if (recent(times, now).length === 0) sent.delete(key);
      }
      const times = recent(sent.get(address) ?? [], now);
      if (times.length >= max) return false;
      sent.set(address, [...times, now]);
      return true;
    },
  };
}

/** Pictures of admitted mails, from admission until the turn reads them. */
function createHeldAttachments(maxBytes: number) {
  const held = new Map<string, ChannelAttachmentBytes>();
  let total = 0;
  const drop = (id: string): ChannelAttachmentBytes | undefined => {
    const content = held.get(id);
    if (content !== undefined && held.delete(id)) total -= content.bytes.byteLength;
    return content;
  };
  return {
    drop,
    hold(attachments: ParsedEmail["attachments"]): void {
      for (const { ref, content } of attachments) {
        if (ref.kind !== "image") continue; // nothing else is ever read
        drop(ref.transportFileId);
        held.set(ref.transportFileId, content);
        total += content.bytes.byteLength;
      }
      for (const id of held.keys()) {
        if (total <= maxBytes) break;
        drop(id);
      }
    },
  };
}

/** Creates the email adapter. The host calls `receiveVerified` for every mail that reaches the agent's address. */
export function createEmailAdapter(options: EmailAdapterOptions): EmailAdapter {
  const { connectionId, transport, requireAuth = "dmarc", trustedAuthservId } = options;
  assertConnectionId(connectionId, "Email");
  if (!isEmailAddress(options.address)) throw new TypeError("Email address must be a plain local@domain address");
  if (typeof transport?.send !== "function") throw new TypeError("Email transport must have a send function");
  if (requireAuth !== "dmarc" && requireAuth !== "dkim_or_spf_aligned") {
    throw new TypeError('Email requireAuth must be "dmarc" or "dkim_or_spf_aligned"');
  }
  if (trustedAuthservId !== undefined && (typeof trustedAuthservId !== "string" || trustedAuthservId.length === 0)) {
    throw new TypeError("Email trustedAuthservId must be a non-empty string");
  }
  assertTextFormat(options.format, "Email");
  const maxMessageBytes = limit(options.maxMessageBytes, DEFAULT_MAX_MESSAGE_BYTES, 1024, "maxMessageBytes");
  const maxInputBytes = limit(options.maxInputBytes, DEFAULT_CHANNEL_LIMITS.maxInputBytes, 1, "maxInputBytes");
  const rate = createReplyRate(
    limit(options.maxRepliesPerSenderPerHour, DEFAULT_MAX_REPLIES_PER_SENDER_PER_HOUR, 1, "maxRepliesPerSenderPerHour"),
  );
  const report = safeReport(options.onReceiverState);
  const threads = createEmailThreads(connectionId, options.checkpoints ?? createMemoryCheckpointStore());
  const held = createHeldAttachments(HELD_MAILS * maxMessageBytes);
  const controller = new AbortController();
  const ownAddress = options.address.toLowerCase();
  let refused = false;

  function verdictOf(mail: VerifiedEmail, head: EmailHead): EmailAuthentication | undefined {
    if (mail.authenticated !== undefined || trustedAuthservId === undefined) return mail.authenticated;
    return readAuthenticationResults(head.authenticationResults, trustedAuthservId, head.fromDomain);
  }

  function contentOf(reply: ChannelReply): EmailContent | undefined {
    const controls = reply.controls === undefined ? "" : commands(reply.controls);
    if (controls === undefined) return undefined;
    const files = reply.files === undefined ? {} : { files: reply.files };
    const text = controls.length === 0 ? reply.text : `${reply.text}\n\n${controls}`;
    if (options.format === "plain") return { text, ...files };
    if (reply.card === true) {
      return { text, html: page(`${renderCard("email", reply.text).text}<pre>${escapeControls(controls)}</pre>`) };
    }
    if (reply.kind !== "final" || reply.controls !== undefined) return { text, ...files };
    const html = renderPieces("email", reply.text, Number.MAX_SAFE_INTEGER).map((piece) => piece.text);
    return html.length === 0 ? { text, ...files } : { text, html: page(html.join("")), ...files };
  }

  async function transmit(message: EmailMessage, to: string): Promise<ChannelSendResult> {
    try {
      await transport.send(message.mime, { from: options.address, to: [to] }, { signal: controller.signal });
    } catch (error) {
      if (!(error instanceof EmailNotSentError)) throw new Error("Email delivery outcome unknown");
      if (error.credentialsRefused) {
        refused = true;
        report("degraded", { code: "ERR_PRISM_CHANNEL_AUTH", message: error.message });
      }
      return { delivered: false, reason: error.reason };
    }
    if (refused) report("running");
    refused = false;
    return { delivered: true, messageId: message.messageId };
  }

  return {
    connectionId,
    capabilities: {
      acknowledgement: "none",
      controls: "command",
      maxTextCodeUnits: EMAIL_TEXT_CODE_UNITS,
      maxCardCodeUnits: EMAIL_TEXT_CODE_UNITS,
    },
    async start() {
      if (controller.signal.aborted) throw new Error("Email adapter is stopped");
    },
    async stop() {
      controller.abort(new Error("Email adapter stopped"));
    },
    async fetchAttachment(ref) {
      return held.drop(ref.transportFileId);
    },
    async receiveVerified(mail, receive) {
      const denied = (reason: "oversized" | "malformed"): ChannelAdmission => ({ status: "denied", reason });
      const { raw } = mail;
      if (typeof raw !== "string" && !(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer)) return denied("malformed");
      if (Buffer.byteLength(raw) > maxMessageBytes) return denied("oversized");
      const bytes = bytesOf(raw);
      // The body of a mail that nobody proved is never read: that work is what an attacker would ask for.
      const head = await parseHead(connectionId, bytes);
      if (head === undefined) return denied("malformed");
      if (head.automatic || head.event.externalActorId === ownAddress) return undefined;
      if (!authenticates(verdictOf(mail, head), head.fromDomain, requireAuth)) {
        return await receive(head.event, { refuse: "unauthenticated_sender" });
      }
      const parsed = await parseBody(head, bytes, maxInputBytes);
      if (parsed === undefined) return denied("malformed");
      const { event, thread, attachments } = parsed;
      if (event.text.length === 0 && event.attachments === undefined) return undefined;
      threads.remember(event.externalConversationId, event.eventId, thread);
      let holding = false;
      const admission = (await receive(event, {
        // Runs only for an authorized turn: a stranger's mail cannot push out what another turn still needs.
        async prepare(admitted) {
          held.hold(attachments);
          holding = true;
          return admitted;
        },
      })) as ChannelAdmission | undefined;
      if (admission?.status === "accepted") await threads.save(event.externalConversationId);
      else if (holding) for (const { ref } of attachments) held.drop(ref.transportFileId);
      return admission;
    },
    async send(reply) {
      if (reply.connectionId !== connectionId || reply.threadId !== undefined) return { delivered: false, reason: "invalid_destination" };
      const thread = await threads
        .find(reply.externalConversationId, reply.inReplyTo)
        .catch(ignore("an unreadable thread is an unknown one"));
      if (!thread) return { delivered: false, reason: "unknown_conversation" };
      const content = contentOf(reply);
      if (content === undefined) return { delivered: false, reason: "invalid_controls" };
      if (content.text.length === 0 && !content.files?.length) return { delivered: false, reason: "empty_reply" };
      if (!rate.take(thread.to)) return { delivered: false, reason: "email_reply_rate_limited" };
      return await transmit(replyMessage(options.address, thread, content), thread.to);
    },
  };
}
