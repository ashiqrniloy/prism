// Google Chat events as channel events, in both shapes Chat sends: the interaction event of a plain
// Chat app, and the event object of an app built as a Workspace add-on. Nothing here checks a token.
import { createHash } from "node:crypto";
import { asRecord } from "@arnilo/prism/util";
import { MAX_ATTACHMENT_META_BYTES, MAX_ATTACHMENT_REFS, MAX_ID_BYTES } from "../runtime-types.js";
import type { ChannelAttachmentRef, ChannelInboundEvent } from "../types.js";
import { CONTROL_FIELD, THREAD_FIELD } from "./cards.js";

export const SPACE_NAME = /^spaces\/[A-Za-z0-9_-]{1,100}$/;
const USER_NAME = /^users\/[A-Za-z0-9_-]{1,128}$/;
const CHILD_ID = /^[A-Za-z0-9._-]{1,128}$/;
const BANG_COMMAND = /^!(help|status|new|cancel|approve|deny|answer)(?=\s|$)/i;

type Json = Record<string, unknown>;

/** Whether `name` is a thread of `space`. */
export function isThreadOf(space: string, name: string): boolean {
  const prefix = `${space}/threads/`;
  return name.startsWith(prefix) && CHILD_ID.test(name.slice(prefix.length));
}

interface Interaction {
  readonly click: boolean;
  readonly user: Json | undefined;
  readonly space: Json | undefined;
  readonly message: Json | undefined;
  readonly control?: unknown;
  /** The thread the clicked card was sent to, as its button says. */
  readonly cardThread?: unknown;
  readonly time?: unknown;
}

function addOnInteraction(event: Json, chat: Json): Interaction | undefined {
  const command = asRecord(chat.appCommandPayload);
  // A message action names somebody else's message; only a slash command carries the user's own.
  const slash = asRecord(command?.appCommandMetadata)?.appCommandType === "SLASH_COMMAND" ? command : undefined;
  const clicked = asRecord(chat.buttonClickedPayload);
  const payload = asRecord(chat.messagePayload) ?? slash ?? clicked;
  if (payload === undefined) return undefined;
  const parameters = asRecord(asRecord(event.commonEventObject)?.parameters);
  return {
    click: payload === clicked,
    user: asRecord(chat.user),
    space: asRecord(payload.space) ?? asRecord(chat.space),
    message: asRecord(payload.message),
    control: parameters?.[CONTROL_FIELD],
    cardThread: parameters?.[THREAD_FIELD],
    time: chat.eventTime,
  };
}

function chatInteraction(event: Json): Interaction | undefined {
  if (event.type !== "MESSAGE" && event.type !== "CARD_CLICKED") return undefined;
  const listed = asRecord(event.action)?.parameters;
  const common = asRecord(asRecord(event.common)?.parameters);
  const parameter = (key: string) =>
    common?.[key] ?? (Array.isArray(listed) ? listed : []).map(asRecord).find((entry) => entry?.key === key)?.value;
  return {
    click: event.type === "CARD_CLICKED",
    user: asRecord(event.user),
    space: asRecord(event.space),
    message: asRecord(event.message),
    control: parameter(CONTROL_FIELD),
    cardThread: parameter(THREAD_FIELD),
    time: event.eventTime,
  };
}

function spaceTypeOf(space: Json): string {
  if (space.spaceType === "SPACE" || space.spaceType === "GROUP_CHAT" || space.spaceType === "DIRECT_MESSAGE") return space.spaceType;
  return space.type === "DM" ? "DIRECT_MESSAGE" : "SPACE";
}

/**
 * The thread a reply belongs to. In a named space that is always the message's own. Elsewhere every message of the flat
 * chat has a thread of its own too, so only a reply inside a thread, or a session, counts as one.
 */
function threadOf(space: Json, spaceName: string, spaceType: string, message: Json): string | undefined {
  const name = asRecord(message.thread)?.name;
  if (typeof name !== "string" || !isThreadOf(spaceName, name)) return undefined;
  return spaceType === "SPACE" || message.threadReply === true || space.sessionState === "THREAD" ? name : undefined;
}

function mentionsApp(message: Json): boolean {
  return (Array.isArray(message.annotations) ? message.annotations : []).some(
    (annotation) => asRecord(asRecord(asRecord(annotation)?.userMention)?.user)?.type === "BOT",
  );
}

/** The text without mentions of Chat apps. A slash command keeps its name, which `argumentText` leaves out. */
function textOf(message: Json): string {
  const raw = message.slashCommand !== undefined || (message.argumentText === undefined && !mentionsApp(message)) ? "text" : "argumentText";
  const value = message[raw];
  const text = typeof value === "string" ? value.trim() : "";
  return BANG_COMMAND.test(text) ? `/${text.slice(1)}` : text;
}

function meta(value: unknown, maxBytes = MAX_ATTACHMENT_META_BYTES): string | undefined {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= maxBytes ? value : undefined;
}

function attachmentRefs(message: Json): ChannelAttachmentRef[] {
  const refs: ChannelAttachmentRef[] = [];
  for (const raw of Array.isArray(message.attachment) ? message.attachment : []) {
    if (refs.length >= MAX_ATTACHMENT_REFS) break;
    const attachment = asRecord(raw);
    const transportFileId = meta(attachment?.name, MAX_ID_BYTES);
    if (transportFileId === undefined) continue;
    const mimeType = meta(attachment?.contentType)?.toLowerCase();
    const fileName = meta(attachment?.contentName);
    refs.push({
      kind: mimeType?.startsWith("image/") === true ? "image" : "document",
      transportFileId,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(fileName === undefined ? {} : { fileName }),
    });
  }
  return refs;
}

/** The control a card button sent back; `undefined` for data that is not Prism's. */
function controlOf(control: unknown): Pick<ChannelInboundEvent, "text" | "approval"> | undefined {
  if (typeof control !== "string") return undefined;
  const answer = /^q:([A-Za-z0-9_-]{43}):([0-7])$/.exec(control);
  if (answer !== null) return { text: `/answer ${answer[1]} ${answer[2]}` };
  const decision = /^p:([ad]):([A-Za-z0-9_-]{32,64})$/.exec(control);
  if (decision === null) return undefined;
  return { text: "", approval: { token: decision[2] as string, outcome: decision[1] === "a" ? "allow_once" : "reject_once" } };
}

/** What a message says, or `undefined` when it is not for the agent. */
function contentOf(message: Json, userName: string, spaceType: string): Pick<ChannelInboundEvent, "text" | "attachments"> | undefined {
  const sender = asRecord(message.sender)?.name;
  if (sender !== undefined && sender !== userName) return undefined;
  // A link that matches the app's preview pattern sends the message without anyone addressing the app.
  if (message.matchedUrl !== undefined && spaceType !== "DIRECT_MESSAGE" && !mentionsApp(message)) return undefined;
  const text = textOf(message);
  const attachments = attachmentRefs(message);
  if (text.length === 0 && attachments.length === 0) return undefined;
  return { text, ...(attachments.length === 0 ? {} : { attachments }) };
}

/**
 * Parses one Google Chat event: a message to the app, or a click on one of its cards. Everything else, and anything a
 * person did not send, gives `undefined`. It verifies nothing.
 */
export function parseGoogleChatEvent(connectionId: string, event: unknown): ChannelInboundEvent | undefined {
  const record = asRecord(event);
  if (record === undefined) return undefined;
  const chat = asRecord(record.chat);
  const found = chat === undefined ? chatInteraction(record) : addOnInteraction(record, chat);
  const { user, space, message } = found ?? {};
  if (found === undefined || user === undefined || space === undefined || message === undefined) return undefined;
  const userName = user.name;
  const spaceName = space.name;
  const messageName = message.name;
  if (user.type !== "HUMAN" || typeof userName !== "string" || !USER_NAME.test(userName)) return undefined;
  if (typeof spaceName !== "string" || !SPACE_NAME.test(spaceName)) return undefined;
  const messagePrefix = `${spaceName}/messages/`;
  if (typeof messageName !== "string" || !messageName.startsWith(messagePrefix)) return undefined;
  if (!CHILD_ID.test(messageName.slice(messagePrefix.length))) return undefined;
  const spaceType = spaceTypeOf(space);
  const content = found.click ? controlOf(found.control) : contentOf(message, userName, spaceType);
  if (content === undefined) return undefined;
  // A click has no id of its own; its time tells a second click from a redelivery.
  const clickId = () => createHash("sha256").update(JSON.stringify([messageName, userName, found.control, found.time]));
  // A click belongs to the thread its card was sent to, which need not be the one Chat put the card in.
  const { cardThread } = found;
  const sentTo = typeof cardThread === "string" && isThreadOf(spaceName, cardThread) ? cardThread : undefined;
  const threadId = found.click && cardThread !== undefined ? sentTo : threadOf(space, spaceName, spaceType, message);
  return {
    connectionId,
    externalConversationId: spaceName,
    externalActorId: userName,
    eventId: found.click ? `click:${clickId().digest("hex")}` : messageName,
    ...content,
    ...(threadId === undefined ? {} : { threadId }),
    receivedAt: new Date().toISOString(),
    claims: {
      platform: "google-chat",
      spaceType,
      ...(typeof user.domainId === "string" ? { domainId: user.domainId } : {}),
      ...(found.click ? { control: "approval" } : {}),
    },
  };
}
