// Plan 270 Task 7: Bot Framework activities as channel events. Nothing here checks a signature: `handleRequest`
// verifies the token first, and `handleVerified` leaves that to the host.
import { createHash } from "node:crypto";
import { asRecord } from "@arnilo/prism/util";
import { MAX_ATTACHMENT_META_BYTES, MAX_ATTACHMENT_REFS, MAX_ID_BYTES } from "../runtime-types.js";
import type { ChannelAttachmentRef, ChannelInboundEvent } from "../types.js";
import type { TeamsAddress } from "./addresses.js";
import { CONTROL_FIELD, THREAD_FIELD } from "./cards.js";

export const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const THREAD_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** A channel message's conversation id names the thread it is in. */
const REPLY_CHAIN = /^(.+);messageid=([A-Za-z0-9._-]{1,128})$/;
const MAX_ACTIVITY_ID_CHARS = 180;
const MAX_CONVERSATION_ID_CHARS = 2_048;
const BANG_COMMAND = /^!(help|status|new|cancel|approve|deny|answer)(?=\s|$)/i;
const FILE_CARD = "application/vnd.microsoft.teams.file.download.info";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** An `https:` base URL without credentials, query or fragment. */
export function validServiceUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "";
}

interface Conversation {
  readonly tenantId: string;
  /** The platform's id without its thread part. */
  readonly id: string;
  readonly threadId?: string;
  /** The id events carry: `<tenant>:<id>`, or a digest when that is longer than an event id may be. */
  readonly externalId: string;
  readonly type: string;
}

/** The tenant an activity's conversation belongs to. */
export function teamsTenant(activity: Record<string, unknown>): string | undefined {
  const tenant = asRecord(activity.conversation)?.tenantId ?? asRecord(asRecord(activity.channelData)?.tenant)?.id;
  return typeof tenant === "string" && GUID.test(tenant) ? tenant.toLowerCase() : undefined;
}

function conversationOf(activity: Record<string, unknown>): Conversation | undefined {
  const raw = asRecord(activity.conversation);
  const tenantId = teamsTenant(activity);
  if (tenantId === undefined || typeof raw?.id !== "string" || raw.id.length === 0 || raw.id.length > MAX_CONVERSATION_ID_CHARS) {
    return undefined;
  }
  const [, id = raw.id, threadId] = REPLY_CHAIN.exec(raw.id) ?? [];
  const full = `${tenantId}:${id}`;
  return {
    tenantId,
    id,
    ...(threadId === undefined ? {} : { threadId }),
    externalId: Buffer.byteLength(full, "utf8") <= MAX_ID_BYTES ? full : `${tenantId}:sha256:${sha256(id)}`,
    type: raw.conversationType === "personal" || raw.conversationType === "groupChat" ? raw.conversationType : "channel",
  };
}

/** Where replies to this activity's conversation go. */
export function teamsAddress(activity: unknown): (TeamsAddress & { readonly externalConversationId: string }) | undefined {
  const record = asRecord(activity);
  const conversation = record === undefined ? undefined : conversationOf(record);
  if (conversation === undefined || !validServiceUrl(record?.serviceUrl)) return undefined;
  return { externalConversationId: conversation.externalId, serviceUrl: record.serviceUrl, conversationId: conversation.id };
}

/** The text without the bot's own mention, and whether there was one. Mentions of others stay. */
function addressed(activity: Record<string, unknown>): { readonly text: string; readonly mentioned: boolean } {
  let text = typeof activity.text === "string" ? activity.text : "";
  let mentioned = false;
  const botId = asRecord(activity.recipient)?.id;
  for (const raw of Array.isArray(activity.entities) ? activity.entities : []) {
    const entity = asRecord(raw);
    if (entity?.type !== "mention" || typeof botId !== "string" || asRecord(entity.mentioned)?.id !== botId) continue;
    mentioned = true;
    if (typeof entity.text === "string" && entity.text.length > 0) text = text.replaceAll(entity.text, "");
  }
  text = text.replaceAll("&nbsp;", " ").trim();
  return { text: BANG_COMMAND.test(text) ? `/${text.slice(1)}` : text, mentioned };
}

function meta(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= MAX_ATTACHMENT_META_BYTES ? value : undefined;
}

/** Pictures and files of a message, named by position. Teams also attaches an HTML copy of the text: that is no file. */
function attachmentRefs(activity: Record<string, unknown>, activityId: string): ChannelAttachmentRef[] {
  const refs: ChannelAttachmentRef[] = [];
  for (const [index, raw] of (Array.isArray(activity.attachments) ? activity.attachments : []).entries()) {
    if (refs.length >= MAX_ATTACHMENT_REFS) break;
    const attachment = asRecord(raw);
    const type = meta(attachment?.contentType)?.toLowerCase();
    const image = type?.startsWith("image/") === true;
    if (!image && type !== FILE_CARD) continue;
    const fileName = meta(attachment?.name);
    refs.push({
      kind: image ? "image" : "document",
      transportFileId: `${activityId}:${index}`,
      ...(image && type !== undefined && type !== "image/*" ? { mimeType: type } : {}),
      ...(fileName === undefined ? {} : { fileName }),
    });
  }
  return refs;
}

/** The thread of an event: for a click, the one its card was sent to, as the button says; else the message's own. */
function threadOf(conversation: Conversation, value: unknown): string | undefined {
  const sentTo = asRecord(value)?.[THREAD_FIELD];
  if (sentTo === undefined) return conversation.threadId;
  return typeof sentTo === "string" && sentTo !== "none" && THREAD_ID.test(sentTo) ? sentTo : undefined;
}

/** The control a card button sent back; `undefined` for data that is not Prism's. */
function controlOf(value: unknown): Pick<ChannelInboundEvent, "text" | "approval"> | undefined {
  const control = asRecord(value)?.[CONTROL_FIELD];
  if (typeof control !== "string") return undefined;
  const answer = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(control);
  if (answer !== null) return { text: `/answer ${answer[1]} ${answer[2]}` };
  const decision = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(control);
  if (decision === null) return undefined;
  return { text: "", approval: { token: decision[2] as string, outcome: decision[1] === "a" ? "allow_once" : "reject_once" } };
}

export interface TeamsParseOptions {
  /** `"thread"`: a channel message in a thread that does not mention the bot becomes a `followUp` event. */
  readonly followUps?: "thread";
}

/**
 * Parses one Teams `message` activity: a message to the bot (every message of a personal chat; elsewhere one that
 * mentions it), or a click on one of its cards. Everything else gives `undefined`. It verifies nothing.
 */
export function parseTeamsActivity(
  connectionId: string,
  activity: unknown,
  options: TeamsParseOptions = {},
): ChannelInboundEvent | undefined {
  const record = asRecord(activity);
  if (record?.type !== "message" || record.channelId !== "msteams") return undefined;
  const conversation = conversationOf(record);
  const sender = asRecord(record.from);
  const userId = sender?.aadObjectId;
  const activityId = record.id;
  // The Entra object id is the only identity; a sender without one (another bot, a webhook) is nobody.
  if (conversation === undefined || typeof userId !== "string" || !GUID.test(userId)) return undefined;
  if (typeof activityId !== "string" || activityId.length === 0 || activityId.length > MAX_ACTIVITY_ID_CHARS) return undefined;
  const isControl = asRecord(record.value)?.[CONTROL_FIELD] !== undefined;
  const control = isControl ? controlOf(record.value) : undefined;
  if (isControl && control === undefined) return undefined;
  const { text, mentioned } = addressed(record);
  const direct = conversation.type === "personal" || mentioned;
  const followUp = control === undefined && !direct;
  if (followUp && (options.followUps !== "thread" || conversation.threadId === undefined)) return undefined;
  const threadId = isControl ? threadOf(conversation, record.value) : conversation.threadId;
  const attachments = control === undefined ? attachmentRefs(record, activityId) : [];
  if (control === undefined && text.length === 0 && attachments.length === 0) return undefined;
  // Message ids are times: two conversations can share one, so the conversation is part of the event id.
  const scope = sha256(
    `${conversation.externalId}\u0000${conversation.threadId ?? ""}\u0000${isControl ? JSON.stringify(record.value) : ""}`,
  );
  return {
    connectionId,
    externalConversationId: conversation.externalId,
    externalActorId: `${conversation.tenantId}:${userId.toLowerCase()}`,
    eventId: `${activityId}:${scope.slice(0, 32)}`,
    ...(control ?? { text }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(followUp ? { followUp } : {}),
    ...(attachments.length === 0 ? {} : { attachments }),
    receivedAt: new Date().toISOString(),
    claims: {
      platform: "teams",
      tenantId: conversation.tenantId,
      conversationType: conversation.type,
      ...(control === undefined ? {} : { control: "approval" }),
    },
  };
}
