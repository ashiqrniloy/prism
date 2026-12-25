// One raw mail as an inbound event. MIME, encodings and charsets are postal-mime's work; this file decides who sent
// the mail, which conversation it belongs to and which part of its text is new.
import { createHash } from "node:crypto";
import { ignore } from "@arnilo/prism/util";
import PostalMime, { type Attachment, type Email } from "postal-mime";
import { DEFAULT_CHANNEL_LIMITS } from "../limits.js";
import type { ChannelAttachmentBytes, ChannelAttachmentRef, ChannelInboundEvent } from "../types.js";
import { domainOfAddress, singleMailbox } from "./address.js";
import { htmlToText, stripReply } from "./strip.js";
import type { EmailThread } from "./threads.js";

/** One message as the mail server received it. */
export type RawEmail = string | Uint8Array | ArrayBuffer;

export interface ParsedEmailAttachment {
  readonly ref: ChannelAttachmentRef;
  readonly content: ChannelAttachmentBytes;
}

/** What the headers alone say: enough to decide whether the sender is proven before the body is read. */
export interface EmailHead {
  /** What `admit` takes. Nothing in it is proven: the sender's address is as written until a verdict confirms it. */
  readonly event: ChannelInboundEvent;
  /** The domain a verdict has to be about. */
  readonly fromDomain: string;
  /** Sent by a program or to a list (`Auto-Submitted`, `Precedence`, `List-Id`, an empty `Return-Path`). */
  readonly automatic: boolean;
  /** Where a reply goes and what it answers. */
  readonly thread: EmailThread;
  /** Every `Authentication-Results` header, the topmost first. */
  readonly authenticationResults: readonly string[];
}

export interface ParsedEmail extends EmailHead {
  /** Every attached file. `event.attachments` names only the ones a turn can use. */
  readonly attachments: readonly ParsedEmailAttachment[];
}

/** What one message may make the parser hold; a mail over a limit is unreadable. */
const PARSE_LIMITS = { maxNestingDepth: 32, maxHeadersSize: 512 * 1024, maxPartCount: 1_000, maxRfc822NestingDepth: 3 };
const MESSAGE_ID = /<[\x21-\x3b\x3d\x3f-\x7e]{1,900}>/g;
/** Ids kept of a long thread: its first one, which names the conversation, and the latest. */
const MAX_THREAD_IDS = 20;
const MAX_SUBJECT_CHARS = 200;
const MAX_FILE_NAME_BYTES = 256;
/** Times the input limit that is read of a body: room for markup and quoted history, which are taken off. */
const BODY_READ_FACTOR = 8;
const CUT_NOTE = "[The rest of this mail was too long and was not read.]";
const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,126}$/;

function digest(...parts: readonly string[]): string {
  return `sha256:${createHash("sha256").update(parts.join("\u0000")).digest("hex")}`;
}

function messageIds(value: string | undefined): string[] {
  return value?.match(MESSAGE_ID) ?? [];
}

function isAutomatic(values: (name: string) => string[]): boolean {
  const word = (value: string) => (/^[a-z-]+/.exec(value.trim().toLowerCase()) ?? [""])[0];
  return (
    values("auto-submitted").some((value) => word(value) !== "no") ||
    values("precedence").some((value) => ["bulk", "list", "junk"].includes(word(value))) ||
    values("list-id").length > 0 ||
    values("return-path").some((value) => value.trim() === "<>")
  );
}

/** The subject as one line, cut on a code point. */
function subjectOf(email: Email): string {
  const line = (email.subject ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return Array.from(line.slice(0, MAX_SUBJECT_CHARS * 2))
    .slice(0, MAX_SUBJECT_CHARS)
    .join("");
}

/**
 * Whether `email.text` is what the sender's program wrote. For a part that came only as HTML the parser fills it with
 * its own conversion, which loses the quote marks. The map is the parser's private state: without it the HTML is read.
 */
function plainAsSent(parser: PostalMime): boolean {
  const { textMap } = parser as unknown as { readonly textMap?: unknown };
  return textMap instanceof Map && [...textMap.values()].every((entry) => entry?.plain !== undefined);
}

/** The first `max` characters, without a character or a tag that the cut went through. */
function cut(source: string, max: number, html: boolean): string {
  if (source.length <= max) return source;
  const start = source.slice(0, max).replace(/[\ud800-\udbff]$/, "");
  const open = html ? start.lastIndexOf("<") : -1;
  return open > start.lastIndexOf(">") ? start.slice(0, open) : start;
}

/** What the sender wrote, without quotes and signature. */
function newText(email: Email, plain: boolean, maxChars: number): string {
  const written = email.text ?? "";
  const html = email.html ?? "";
  const usePlain = html.length === 0 || (plain && written.trim().length > 0);
  const source = usePlain ? written : html;
  const start = cut(source, maxChars, !usePlain);
  const stripped = stripReply(usePlain ? start : htmlToText(start));
  const isCut = source.length > maxChars && !stripped.startsWith("/");
  const text = isCut ? `${stripped}\n\n${CUT_NOTE}`.trim() : stripped;
  // A decision counts only as the first line: below it a mail program puts whatever it likes.
  const first = text.split("\n", 1)[0]?.trim() ?? "";
  return /^\/(?:approve|deny|answer)\s/i.test(first) ? first : text;
}

/** The first mail of a thread asks its question with the subject too. */
function withSubject(text: string, subject: string): string {
  if (subject.length === 0 || text.startsWith("/")) return text;
  return text.length === 0 ? `Subject: ${subject}` : `Subject: ${subject}\n\n${text}`;
}

function attachmentOf(part: Attachment, eventId: string, index: number): ParsedEmailAttachment | undefined {
  // Pictures inside the HTML are mostly logos in signatures.
  if (part.related === true || typeof part.content === "string" || part.content.byteLength === 0) return undefined;
  const bytes = new Uint8Array(part.content);
  const mimeType = MIME_TYPE.test(part.mimeType) ? { mimeType: part.mimeType } : {};
  const name = (part.filename ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const fileName = name.length > 0 && Buffer.byteLength(name) <= MAX_FILE_NAME_BYTES ? { fileName: name } : {};
  const kind = part.mimeType.startsWith("image/") ? "image" : part.mimeType.startsWith("audio/") ? "voice" : "document";
  return {
    ref: { kind, transportFileId: `${eventId}:${index}`, byteLength: bytes.byteLength, ...mimeType, ...fileName },
    content: { bytes, ...mimeType, ...fileName },
  };
}

/** The bytes up to the empty line that ends the headers; `undefined` when there is none within the header limit. */
function headerBlock(bytes: Uint8Array): Uint8Array | undefined {
  let empty = true;
  for (let at = 0; at < bytes.length && at < PARSE_LIMITS.maxHeadersSize; at += 1) {
    const byte = bytes[at];
    if (byte === 0x0a) {
      if (empty) return bytes.subarray(0, at + 1);
      empty = true;
    } else if (byte !== 0x0d) empty = false;
  }
  return bytes.length <= PARSE_LIMITS.maxHeadersSize ? bytes : undefined;
}

/**
 * Reads the headers only. `undefined` when they cannot be read, have no `Message-ID`, or do not name exactly one
 * sender: a second `From` header or address would let a verdict on one stand for the other.
 */
export async function parseHead(connectionId: string, raw: Uint8Array): Promise<EmailHead | undefined> {
  const block = headerBlock(raw);
  const email = block && (await PostalMime.parse(block, PARSE_LIMITS).catch(ignore("a mail over a limit is unreadable")));
  if (!email) return undefined;
  const values = (name: string) => email.headers.filter((header) => header.key === name).map((header) => header.value);
  const [from, ...otherFrom] = values("from");
  const [ownId, ...otherIds] = messageIds(values("message-id").join(" "));
  const sender = from === undefined || otherFrom.length > 0 ? undefined : singleMailbox(from);
  if (sender === undefined || ownId === undefined || otherIds.length > 0) return undefined;

  const references = messageIds(values("references").join(" "));
  const earlier = references.length > 0 ? references : messageIds(values("in-reply-to").join(" ")).slice(0, 1);
  const root = earlier[0] ?? ownId;
  const subject = subjectOf(email);
  return {
    event: {
      connectionId,
      // The sender is part of both ids: a `Message-ID` is no secret, and naming another person's must neither join
      // their conversation nor pass for a mail that was already handled.
      externalConversationId: digest(sender, root),
      externalActorId: sender,
      eventId: digest(sender, ownId),
      text: "",
      claims: { platform: "email", fromDomain: domainOfAddress(sender), ...(subject.length === 0 ? {} : { subject }) },
    },
    fromDomain: domainOfAddress(sender),
    automatic: isAutomatic(values),
    thread: { to: sender, subject, ids: [root, ...[...earlier.slice(1), ownId].slice(1 - MAX_THREAD_IDS)].filter(unique) },
    authenticationResults: values("authentication-results"),
  };
}

/**
 * The refs a turn can use: the pictures. Any other file is never read, so it must not count against the attachment
 * limits; one stands for all of them when the mail holds nothing else, so that the sender is told.
 */
function usableRefs(attachments: readonly ParsedEmailAttachment[], text: string): ChannelAttachmentRef[] {
  const refs = attachments.map(({ ref }) => ref);
  const images = refs.filter(({ kind }) => kind === "image");
  if (images.length > 0 || text.length > 0) return images;
  return refs.slice(0, 1).map(({ byteLength: _unread, ...ref }) => ref);
}

/** Adds the new text and the attachments. `undefined` when the body cannot be read. */
export async function parseBody(head: EmailHead, raw: Uint8Array, maxInputBytes: number): Promise<ParsedEmail | undefined> {
  const parser = new PostalMime(PARSE_LIMITS);
  const email = await parser.parse(raw).catch(ignore("a mail over a limit is unreadable"));
  if (!email) return undefined;
  const { event, thread } = head;
  const written = newText(email, plainAsSent(parser), maxInputBytes * BODY_READ_FACTOR);
  const attachments = email.attachments.flatMap((part, index) => attachmentOf(part, event.eventId, index) ?? []);
  const refs = usableRefs(attachments, written);
  // A mail that names no earlier one is the first of its thread. One that holds only an unread file stays without text,
  // so that it is answered as such and not run on its subject alone.
  const unread = written.length === 0 && refs.length > 0 && refs[0]?.kind !== "image";
  const text = thread.ids.length === 1 && !unread ? withSubject(written, thread.subject) : written;
  return { ...head, event: { ...event, text, ...(refs.length === 0 ? {} : { attachments: refs }) }, attachments };
}

export function bytesOf(raw: RawEmail): Uint8Array {
  if (typeof raw === "string") return Buffer.from(raw);
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

/**
 * Parses one whole mail. `undefined` when it cannot be read, has no `Message-ID`, or does not name exactly one sender.
 * Of the body, 8 times `maxInputBytes` (default 32 KiB) characters are read.
 */
export async function parseEmail(
  connectionId: string,
  raw: RawEmail,
  options: { readonly maxInputBytes?: number } = {},
): Promise<ParsedEmail | undefined> {
  const bytes = bytesOf(raw);
  const head = await parseHead(connectionId, bytes);
  return head && (await parseBody(head, bytes, options.maxInputBytes ?? DEFAULT_CHANNEL_LIMITS.maxInputBytes));
}

function unique(id: string, index: number, ids: readonly string[]): boolean {
  return ids.indexOf(id) === index;
}
