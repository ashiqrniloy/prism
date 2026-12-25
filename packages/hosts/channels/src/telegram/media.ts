// Plan 263 Task 10 (split from telegram.ts): Telegram update parsing and the one inbound media pipeline
// shared by the poller, the mounted webhook and `handleVerified(update)`.

import { asRecord } from "@arnilo/prism/util";
import type { ChannelAdmitOptions, ChannelAttachmentRef, ChannelInboundEvent } from "../types.js";
import { asId, asPositiveInteger, type TelegramApi, updateId } from "./api.js";

/** One event references at most this many attachments (a photo album collapses to its largest size). */
const MAX_ATTACHMENT_REFS = 8;
const MAX_ATTACHMENT_META_BYTES = 256;

/** Host-wrapped `TranscriptionProvider.transcribe` for inbound voice notes. */
export type TelegramTranscribe = (audio: Uint8Array, format: string | undefined, signal?: AbortSignal) => Promise<string>;
/** Host-wrapped document-text extraction for inbound documents. */
export type TelegramExtractDocumentText = (bytes: Uint8Array, mimeType: string | undefined, signal?: AbortSignal) => Promise<string>;

/** Telegram `chat.id` is a signed int64: group/supergroup ids are negative, user ids are not. */
function asChatId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 128) return value;
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : undefined;
}

/** Telegram `file_path` values are relative `segments/file_name`; anything else is refused. */
function safeFilePath(value: string): boolean {
  if (value.length === 0 || Buffer.byteLength(value, "utf8") > 256) return false;
  const segments = value.split("/");
  if (segments.length > 4) return false;
  return segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..");
}

function boundedMeta(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_ATTACHMENT_META_BYTES ? value : undefined;
}

type TelegramChatKind = "private" | "group" | "supergroup";

function chatKind(chat: Record<string, unknown> | undefined): TelegramChatKind | undefined {
  const type = chat?.type;
  return type === "private" || type === "group" || type === "supergroup" ? type : undefined;
}

/** Group text is opt-in; `sender_chat` (channel/anonymous admin) is rejected before this is used. */
function admittedChatKind(chat: Record<string, unknown> | undefined, allowGroups: boolean): TelegramChatKind | undefined {
  const kind = chatKind(chat);
  if (kind === undefined || (kind !== "private" && !allowGroups)) return undefined;
  return kind;
}

/** Forum topics and group reply threads are isolated by `message_thread_id`; it is never model-selected. */
function messageThreadId(message: Record<string, unknown>): string | undefined {
  return asPositiveInteger(message.message_thread_id)?.toString();
}

/** Modality refs for one message: identifiers only, bounded, largest photo size only. */
function attachmentRefs(message: Record<string, unknown>): ChannelAttachmentRef[] | undefined {
  const refs: ChannelAttachmentRef[] = [];
  const photo = message.photo;
  if (Array.isArray(photo)) {
    let best: { readonly id: string; readonly size?: number } | undefined;
    for (const raw of photo) {
      const size = asRecord(raw);
      const id = asId(size?.file_id);
      if (id === undefined) continue;
      const bytes = asPositiveInteger(size?.file_size);
      if (best === undefined || (bytes ?? 0) > (best.size ?? 0)) best = { id, ...(bytes === undefined ? {} : { size: bytes }) };
    }
    if (best !== undefined) {
      refs.push({ kind: "image", transportFileId: best.id, ...(best.size === undefined ? {} : { byteLength: best.size }) });
    }
  }
  const voice = asRecord(message.voice);
  const voiceId = asId(voice?.file_id);
  if (voiceId !== undefined) {
    const mimeType = boundedMeta(voice?.mime_type);
    const byteLength = asPositiveInteger(voice?.file_size);
    refs.push({
      kind: "voice",
      transportFileId: voiceId,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(byteLength === undefined ? {} : { byteLength }),
    });
  }
  const document = asRecord(message.document);
  const documentId = asId(document?.file_id);
  if (documentId !== undefined) {
    const mimeType = boundedMeta(document?.mime_type);
    const byteLength = asPositiveInteger(document?.file_size);
    const fileName = boundedMeta(document?.file_name);
    refs.push({
      kind: "document",
      transportFileId: documentId,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(byteLength === undefined ? {} : { byteLength }),
      ...(fileName === undefined ? {} : { fileName }),
    });
  }
  return refs.length === 0 ? undefined : refs.slice(0, MAX_ATTACHMENT_REFS);
}

function parseMessageUpdate(connectionId: string, update: Record<string, unknown>, allowGroups: boolean): ChannelInboundEvent | undefined {
  const id = updateId(update);
  const message = asRecord(update.message);
  if (id === undefined || message === undefined) return undefined;
  const chat = asRecord(message.chat);
  const from = asRecord(message.from);
  const kind = admittedChatKind(chat, allowGroups);
  if (kind === undefined || from === undefined || from.is_bot === true || asRecord(message.sender_chat) !== undefined) {
    return undefined;
  }
  const chatId = asChatId(chat?.id);
  const actorId = asId(from.id);
  if (chatId === undefined || actorId === undefined) return undefined;
  const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";
  const attachments = attachmentRefs(message);
  if (text.length === 0 && attachments === undefined) return undefined;
  const threadId = messageThreadId(message);
  const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
  return {
    connectionId,
    externalConversationId: chatId,
    externalActorId: actorId,
    eventId: String(id),
    text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(threadId === undefined ? {} : { threadId }),
    receivedAt: new Date().toISOString(),
    claims: {
      platform: "telegram",
      chatType: kind,
      ...(chat?.is_forum === true ? { isForum: true } : {}),
      ...(forwarded ? { forwarded: true } : {}),
    },
  };
}

function parseCallbackUpdate(connectionId: string, update: Record<string, unknown>, allowGroups: boolean): ChannelInboundEvent | undefined {
  const id = updateId(update);
  const callback = asRecord(update.callback_query);
  const message = callback === undefined ? undefined : asRecord(callback.message);
  const chat = message === undefined ? undefined : asRecord(message.chat);
  const from = callback === undefined ? undefined : asRecord(callback.from);
  const data = callback?.data;
  const uiMatch = typeof data === "string" ? /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(data) : null;
  const match = typeof data === "string" ? /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(data) : null;
  const kind = admittedChatKind(chat, allowGroups);
  if (
    id === undefined ||
    callback === undefined ||
    kind === undefined ||
    from === undefined ||
    from.is_bot === true ||
    (match === null && uiMatch === null)
  ) {
    return undefined;
  }
  const chatId = asChatId(chat?.id);
  const actorId = asId(from.id);
  const token = uiMatch?.[1] ?? match?.[2];
  if (chatId === undefined || actorId === undefined || token === undefined) return undefined;
  const threadId = messageThreadId(message ?? {});
  return {
    connectionId,
    externalConversationId: chatId,
    externalActorId: actorId,
    eventId: String(id),
    text: uiMatch ? `/answer ${token} ${uiMatch[2]}` : "",
    ...(!uiMatch ? { approval: { token, outcome: match?.[1] === "a" ? ("allow_once" as const) : ("reject_once" as const) } } : {}),
    ...(threadId === undefined ? {} : { threadId }),
    receivedAt: new Date().toISOString(),
    claims: { platform: "telegram", chatType: kind, control: "approval" },
  };
}

export type TelegramInboundMedia = ReturnType<typeof createInboundMedia>;

export interface TelegramInboundMediaConfig {
  readonly connectionId: string;
  readonly allowGroups: boolean;
  readonly api: TelegramApi;
  readonly maxAttachmentBytes: number;
  readonly transcribe?: TelegramTranscribe;
  readonly extractDocumentText?: TelegramExtractDocumentText;
  readonly isStopped?: () => boolean;
}

/**
 * Shared inbound pipeline for every ingress path (poller, mounted webhook, `handleVerified(update)`): parse
 * the update, and — only when admission calls `prepareEvent` after authorization — resolve
 * voice/document text through host hooks, downloading one bounded body per ref. Bytes never leave
 * this scope: they are not put on the event, journaled, logged or written to disk.
 */
export function createInboundMedia(config: TelegramInboundMediaConfig) {
  function validAttachmentRef(ref: ChannelAttachmentRef | undefined): ref is ChannelAttachmentRef {
    if (ref === null || typeof ref !== "object") return false;
    if (ref.kind !== "image" && ref.kind !== "document" && ref.kind !== "voice") return false;
    if (typeof ref.transportFileId !== "string" || ref.transportFileId.length === 0) return false;
    if (Buffer.byteLength(ref.transportFileId, "utf8") > 256) return false;
    if (ref.mimeType !== undefined && boundedMeta(ref.mimeType) === undefined) return false;
    if (ref.fileName !== undefined && boundedMeta(ref.fileName) === undefined) return false;
    return ref.byteLength === undefined || (Number.isSafeInteger(ref.byteLength) && ref.byteLength >= 0);
  }

  /** One `getFile` plus one bounded download for a ref that came from a parsed update. */
  async function fetchAttachment(ref: ChannelAttachmentRef, signal: AbortSignal): Promise<Uint8Array | undefined> {
    if (config.isStopped?.() === true || !validAttachmentRef(ref)) return undefined;
    try {
      const file = asRecord(await config.api.call<unknown>("getFile", { file_id: ref.transportFileId }, signal));
      const path = typeof file?.file_path === "string" ? file.file_path : undefined;
      if (path === undefined || !safeFilePath(path)) return undefined;
      const declared = asPositiveInteger(file?.file_size) ?? ref.byteLength;
      if (declared !== undefined && declared > config.maxAttachmentBytes) return undefined;
      return await config.api.download(path, config.maxAttachmentBytes, signal);
    } catch {
      // Fail closed: oversize, network, credential and API failures all yield no bytes.
      return undefined;
    }
  }

  /** Voice/document become ordinary turn text; images stay refs for the runtime's model-input gate. */
  async function attachmentText(ref: ChannelAttachmentRef, signal: AbortSignal): Promise<string | undefined> {
    const hook = ref.kind === "voice" ? config.transcribe : ref.kind === "document" ? config.extractDocumentText : undefined;
    if (hook === undefined) return undefined;
    const bytes = await fetchAttachment(ref, signal);
    if (bytes === undefined) return undefined;
    try {
      const text = await hook(bytes, ref.mimeType, signal);
      return typeof text === "string" && text.trim().length > 0 ? text : undefined;
    } catch {
      return undefined;
    }
  }

  /** Parse one update; no network and no host hook runs here. */
  function parseUpdate(update: Record<string, unknown>): ChannelInboundEvent | undefined {
    return (
      parseMessageUpdate(config.connectionId, update, config.allowGroups) ??
      parseCallbackUpdate(config.connectionId, update, config.allowGroups)
    );
  }

  /** Resolve attachment text for an admitted event (`ChannelAdmitOptions.prepare`). */
  async function prepareEvent(event: ChannelInboundEvent, signal: AbortSignal): Promise<ChannelInboundEvent> {
    const refs = event.attachments;
    if (refs === undefined) return event;
    const parts = [event.text];
    for (const ref of refs) {
      const text = await attachmentText(ref, signal);
      if (text !== undefined) parts.push(text);
    }
    const text = parts.filter((part) => part.length > 0).join("\n\n");
    return text === event.text ? event : { ...event, text };
  }

  /** Admission options whose `prepare` runs at most once, however often the event is re-admitted. */
  function admitOptions(event: ChannelInboundEvent, signal: AbortSignal): ChannelAdmitOptions {
    if (event.attachments === undefined) return {};
    let prepared: Promise<ChannelInboundEvent> | undefined;
    return { prepare: () => (prepared ??= prepareEvent(event, signal)) };
  }

  return { fetchAttachment, parseUpdate, admitOptions };
}
