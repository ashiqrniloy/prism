import { parseMailboxes } from "./addresses.js";
import { asRecord } from "./args.js";
import { gmailAttachments } from "./gmail-attachments.js";
import { DEFAULT_WORK_LIMITS } from "./limits.js";
import type {
  WorkCalendarEvent,
  WorkEventAttendee,
  WorkFileItem,
  WorkMailAttachment,
  WorkMailMessage,
  WorkPage,
  WorkProvider,
  WorkTaskItem,
} from "./types.js";

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface NormalizeMailOptions {
  /** Include the body (default true). List results pass false so a page stays small. */
  readonly body?: boolean;
  /** UTF-8 byte cap on the returned body (default 65,536, the `maxMailBodyBytes` default). */
  readonly maxBodyBytes?: number;
}

function addresses(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry) out.push(entry);
      continue;
    }
    const rec = asRecord(entry);
    const addr = str(asRecord(rec?.emailAddress)?.address) ?? str(rec?.email) ?? str(rec?.address);
    if (addr) out.push(addr);
  }
  return out;
}

function headerList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const parts = parseMailboxes(value).map(({ text }) => text);
  return parts.length > 0 ? parts : undefined;
}

/** A Gmail payload's headers by lower-cased name; the first of a repeated header counts. */
export function gmailHeaders(payload: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!payload || !Array.isArray(payload.headers)) return out;
  for (const header of payload.headers) {
    const rec = asRecord(header);
    const name = str(rec?.name)?.toLowerCase();
    const value = typeof rec?.value === "string" ? rec.value : undefined;
    if (name && value !== undefined && !out.has(name)) out.set(name, value);
  }
  return out;
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

/** Depth-first search for the first part of `mimeType` with inline data (iterative; no recursion depth). */
function findGmailPart(payload: Record<string, unknown>, mimeType: string): string | undefined {
  const stack: Record<string, unknown>[] = [payload];
  while (stack.length > 0) {
    const part = stack.pop() as Record<string, unknown>;
    const type = str(part.mimeType)?.toLowerCase();
    const data = str(asRecord(part.body)?.data);
    if (data && (type === mimeType || (type === undefined && mimeType === "text/plain" && !Array.isArray(part.parts)))) {
      return decodeBase64Url(data);
    }
    if (Array.isArray(part.parts)) {
      for (let i = part.parts.length - 1; i >= 0; i -= 1) {
        const child = asRecord(part.parts[i]);
        if (child) stack.push(child);
      }
    }
  }
  return undefined;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (match, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? match;
  });
}

const BREAK_TAGS = new Set(["br", "p", "div", "li", "tr"]);
/** Elements whose content is never shown as mail text. */
const DROP_CONTENT_TAGS = new Set(["script", "style", "head", "title", "template"]);

/**
 * Linear HTML-to-text: tags removed, `<br>` and the closing `p`/`div`/`li`/`tr` tags become line breaks,
 * `<script>`/`<style>`/`<head>`/`<title>`/`<template>` content and comments dropped, entities decoded, whitespace collapsed.
 */
export function htmlToText(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) break;
    const tag = /^<\s*(\/?)\s*([a-z0-9]+)/i.exec(html.slice(lt, Math.min(gt + 1, lt + 32)));
    i = gt + 1;
    if (!tag) continue;
    const closing = tag[1] === "/";
    const name = (tag[2] as string).toLowerCase();
    if (!closing && DROP_CONTENT_TAGS.has(name)) {
      const closer = new RegExp(`</${name}`, "gi");
      closer.lastIndex = i;
      const end = closer.exec(html)?.index ?? -1;
      if (end < 0) {
        i = html.length;
        break;
      }
      const endGt = html.indexOf(">", end);
      i = endGt < 0 ? html.length : endGt + 1;
      continue;
    }
    if (BREAK_TAGS.has(name) && (name === "br" ? !closing : closing)) out += "\n";
  }
  return decodeEntities(out)
    .replace(/[ \t\f\v\r\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function mailBody(obj: Record<string, unknown>): string | undefined {
  const graphBody = asRecord(obj.body);
  if (graphBody && typeof graphBody.content === "string") {
    const type = str(graphBody.contentType)?.toLowerCase();
    return type === "html" ? htmlToText(graphBody.content) : graphBody.content;
  }
  const payload = asRecord(obj.payload);
  if (payload) {
    const plain = findGmailPart(payload, "text/plain");
    if (plain !== undefined) return plain;
    const html = findGmailPart(payload, "text/html");
    if (html !== undefined) return htmlToText(html);
  }
  return typeof obj.body === "string" ? obj.body : undefined;
}

function internalDateIso(value: unknown): string | undefined {
  const text = str(value);
  if (!text || !/^\d{1,15}$/.test(text)) return text;
  return new Date(Number(text)).toISOString();
}

/** The attached files of a Graph `attachments` list, or of a Gmail payload. */
function mailAttachments(obj: Record<string, unknown>): WorkMailAttachment[] | undefined {
  if (Array.isArray(obj.attachments)) {
    return obj.attachments.flatMap((entry) => {
      const file = asRecord(entry);
      const id = str(file?.id);
      return id === undefined
        ? []
        : [{ id, ...defined({ name: str(file?.name), mimeType: str(file?.contentType), size: num(file?.size) }) }];
    });
  }
  const payload = asRecord(obj.payload);
  if (!payload) return undefined;
  return gmailAttachments(payload).map(({ id, name, mimeType, size }) => ({ id, ...defined({ name, mimeType, size }) }));
}

/** `fields` without the undefined ones. */
function defined<T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** The fields only a single message has: its attached files. */
function attachmentFields(obj: Record<string, unknown>): Pick<WorkMailMessage, "hasAttachments" | "attachments" | "attachmentsTruncated"> {
  const attachments = mailAttachments(obj);
  return {
    hasAttachments: typeof obj.hasAttachments === "boolean" ? obj.hasAttachments : attachments && attachments.length > 0,
    ...(attachments ? { attachments } : {}),
    ...(obj.attachmentsTruncated === true ? { attachmentsTruncated: true } : {}),
  };
}

/** Map provider-specific mail payloads onto the shared WorkMailMessage shape. */
export function normalizeMailMessage(
  provider: WorkProvider,
  raw: unknown,
  citationId?: string,
  options: NormalizeMailOptions = {},
): WorkMailMessage {
  const obj = asRecord(raw) ?? {};
  const headers = gmailHeaders(asRecord(obj.payload));
  const resourceId = str(obj.id) ?? str(obj.messageId) ?? citationId;
  const rawBody = options.body === false ? undefined : mailBody(obj);
  const body = rawBody === undefined ? undefined : truncateUtf8(rawBody, options.maxBodyBytes ?? DEFAULT_WORK_LIMITS.maxMailBodyBytes);
  return {
    citationId: citationId ?? resourceId ?? `${provider}:mail`,
    provider,
    resourceId,
    subject: str(obj.subject) ?? str(obj.Subject) ?? str(headers.get("subject")),
    preview: str(obj.preview) ?? str(obj.snippet) ?? str(obj.bodyPreview),
    from: (() => {
      const direct = str(obj.from);
      if (direct) return direct;
      const nested = asRecord(obj.from);
      const addr = asRecord(nested?.emailAddress);
      return str(addr?.address) ?? str(nested?.email) ?? str(headers.get("from"));
    })(),
    to: addresses(obj.to) ?? addresses(obj.toRecipients) ?? headerList(headers.get("to")),
    replyTo: addresses(obj.replyTo) ?? headerList(headers.get("reply-to")),
    threadId: str(obj.threadId) ?? str(obj.conversationId),
    messageIdHeader: str(obj.internetMessageId) ?? str(headers.get("message-id")),
    cc: addresses(obj.cc) ?? addresses(obj.ccRecipients) ?? headerList(headers.get("cc")),
    receivedAt: str(obj.receivedAt) ?? str(obj.receivedDateTime) ?? str(headers.get("date")) ?? internalDateIso(obj.internalDate),
    ...(body ? { body: body.text, ...(body.truncated ? { bodyTruncated: true } : {}) } : {}),
    ...(options.body === false ? {} : attachmentFields(obj)),
    isDraft: typeof obj.isDraft === "boolean" ? obj.isDraft : undefined,
    changeKey: str(obj.changeKey) ?? str(obj.etag) ?? str(obj.historyId),
    untrusted: true,
  };
}

function eventAttendee(entry: unknown): WorkEventAttendee | undefined {
  const guest = asRecord(entry);
  const mailbox = asRecord(guest?.emailAddress);
  const email = str(mailbox?.address) ?? str(guest?.email);
  if (email === undefined) return undefined;
  return {
    email,
    ...defined({
      name: str(mailbox?.name) ?? str(guest?.displayName),
      optional: guest?.type === "optional" || guest?.optional === true || undefined,
      resource: guest?.type === "resource" || guest?.resource === true || undefined,
      response: str(asRecord(guest?.status)?.response) ?? str(guest?.responseStatus),
    }),
  };
}

/** Who an event names: its organizer and guests, from a Graph or a Google event. */
function eventPeople(obj: Record<string, unknown>): Pick<WorkCalendarEvent, "organizer" | "attendees"> {
  const attendees = Array.isArray(obj.attendees) ? obj.attendees.flatMap((entry) => eventAttendee(entry) ?? []) : undefined;
  return defined({ organizer: eventAttendee(obj.organizer)?.email, attendees });
}

const NAIVE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** An event's start or end. Graph gives a time without an offset and names its zone beside it: UTC becomes `Z`. */
function eventTime(raw: unknown): { readonly time?: string; readonly timeZone?: string } {
  const at = asRecord(raw);
  const time = str(raw) ?? str(at?.dateTime) ?? str(at?.date);
  const timeZone = str(at?.timeZone);
  if (time === undefined || timeZone === undefined || !NAIVE_TIME.test(time)) return { time };
  return timeZone === "UTC" ? { time: `${time.replace(/\.0+$/, "")}Z` } : { time, timeZone };
}

/** Map provider-specific calendar payloads onto WorkCalendarEvent. */
export function normalizeCalendarEvent(provider: WorkProvider, raw: unknown, citationId?: string): WorkCalendarEvent {
  const obj = asRecord(raw) ?? {};
  const start = eventTime(obj.start);
  const end = eventTime(obj.end);
  const resourceId = str(obj.id) ?? citationId;
  return {
    citationId: citationId ?? resourceId ?? `${provider}:event`,
    provider,
    resourceId,
    subject: str(obj.subject) ?? str(obj.summary),
    start: start.time,
    end: end.time,
    ...defined({ timeZone: start.timeZone ?? end.timeZone }),
    ...eventPeople(obj),
    changeKey: str(obj.changeKey) ?? str(obj.etag),
    untrusted: true,
  };
}

/** Map provider-specific file payloads onto WorkFileItem. */
export function normalizeFileItem(provider: WorkProvider, raw: unknown, citationId?: string): WorkFileItem {
  const obj = asRecord(raw) ?? {};
  const resourceId = str(obj.id) ?? citationId;
  return {
    citationId: citationId ?? resourceId ?? `${provider}:file`,
    provider,
    resourceId,
    name: str(obj.name) ?? str(obj.Name),
    size: num(obj.size) ?? num(obj.Size),
    eTag: str(obj.eTag) ?? str(obj.etag),
    ...defined({ url: str(obj.webUrl), driveId: str(asRecord(obj.parentReference)?.driveId) }),
    mimeType: str(obj.mimeType) ?? str(obj.MimeType),
    untrusted: true,
  };
}

/** Map provider-specific task payloads onto WorkTaskItem. */
export function normalizeTaskItem(provider: WorkProvider, raw: unknown, citationId?: string): WorkTaskItem {
  const obj = asRecord(raw) ?? {};
  const resourceId = str(obj.id) ?? citationId;
  return {
    citationId: citationId ?? resourceId ?? `${provider}:task`,
    provider,
    resourceId,
    title: str(obj.title) ?? str(obj.Title),
    status: str(obj.status) ?? str(obj.Status),
    changeKey: str(obj.changeKey) ?? str(obj.etag),
    untrusted: true,
  };
}

function extractArray(raw: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const obj = asRecord(raw);
  if (!obj) return [];
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

/** Paging fields a list result carries (plan 265 Task 6). */
export interface WorkPageInfo {
  /** Pass back as `cursor` to get the next page. */
  readonly nextCursor?: string;
  /** The result was cut by a cap: items past the cap are not in this page. */
  readonly truncated?: boolean;
}

function page<T>(items: readonly T[], info: WorkPageInfo): WorkPage<T> {
  return {
    items,
    ...(info.nextCursor ? { nextCursor: info.nextCursor } : {}),
    ...(info.truncated ? { truncated: true } : {}),
    untrusted: true,
  };
}

export function normalizeMailPage(provider: WorkProvider, raw: unknown, info: WorkPageInfo = {}): WorkPage<WorkMailMessage> {
  const items = extractArray(raw, ["messages", "value", "items"]).map((item, i) =>
    normalizeMailMessage(provider, item, `${provider}:mail:${i}`, { body: false }),
  );
  return page(items, info);
}

export function normalizeCalendarPage(provider: WorkProvider, raw: unknown, info: WorkPageInfo = {}): WorkPage<WorkCalendarEvent> {
  const items = extractArray(raw, ["items", "value"]).map((item, i) => normalizeCalendarEvent(provider, item, `${provider}:event:${i}`));
  return page(items, info);
}

export function normalizeFilePage(provider: WorkProvider, raw: unknown, info: WorkPageInfo = {}): WorkPage<WorkFileItem> {
  const items = extractArray(raw, ["files", "value", "items"]).map((item, i) => normalizeFileItem(provider, item, `${provider}:file:${i}`));
  return page(items, info);
}

export function normalizeTaskPage(provider: WorkProvider, raw: unknown, info: WorkPageInfo = {}): WorkPage<WorkTaskItem> {
  const items = extractArray(raw, ["items", "value"]).map((item, i) => normalizeTaskItem(provider, item, `${provider}:task:${i}`));
  return page(items, info);
}
