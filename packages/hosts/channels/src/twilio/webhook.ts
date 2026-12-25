// Twilio webhook parameters as channel events. Nothing here checks a signature: `handleRequest` verifies it first, and
// `handleVerified` leaves that to the host.
import { MAX_ATTACHMENT_REFS } from "../runtime-types.js";
import type { ChannelAttachmentRef, ChannelInboundEvent } from "../types.js";

export type TwilioChannel = "whatsapp" | "sms";

export const ACCOUNT_SID = /^AC[0-9a-f]{32}$/i;
export const MESSAGE_SID = /^(?:SM|MM)[0-9a-f]{32}$/i;
const MEDIA_PATH = /^\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/Messages\/((?:SM|MM)[0-9a-f]{32})\/Media\/(ME[0-9a-f]{32})$/i;
export const TWILIO_API_HOST = "api.twilio.com";
const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
/** A phone number, or for SMS a short code. */
const PHONE = /^\+?[0-9]{3,15}$/;
/** WhatsApp's id for a person who hides the number behind a username: country code, a dot, up to 128 characters. */
const WHATSAPP_USER_ID = /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/;
const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "undelivered"]);

export interface TwilioAddress {
  readonly channel: TwilioChannel;
  /** The address without its channel prefix. */
  readonly address: string;
}

/** A `From` or `To` value: `whatsapp:+15551234567`, or a bare number for SMS. */
export function twilioAddress(value: string | null): TwilioAddress | undefined {
  if (value === null) return undefined;
  if (value.startsWith("whatsapp:")) {
    const address = value.slice("whatsapp:".length);
    return PHONE.test(address) || WHATSAPP_USER_ID.test(address) ? { channel: "whatsapp", address } : undefined;
  }
  return PHONE.test(value) ? { channel: "sms", address: value } : undefined;
}

/** The address as Twilio's API takes it. */
export function twilioNumber({ channel, address }: TwilioAddress): string {
  return channel === "whatsapp" ? `whatsapp:${address}` : address;
}

/** The address behind an event's conversation id (`whatsapp:+15551234567`, `sms:+15551234567`). */
export function conversationAddress(externalConversationId: string): TwilioAddress | undefined {
  return twilioAddress(externalConversationId.startsWith("sms:") ? externalConversationId.slice(4) : asWhatsApp(externalConversationId));
}

function asWhatsApp(id: string): string | null {
  return id.startsWith("whatsapp:") ? id : null;
}

/** Where a delivery report says that a message did not arrive. */
export interface TwilioFailure {
  readonly messageSid: string;
  readonly reason: string;
}

/** Delivery reports carry `MessageStatus`; an inbound message does not, or says it was received. */
export function isStatusReport(params: URLSearchParams): boolean {
  const status = params.get("MessageStatus");
  return status !== null && status !== "received" && status !== "receiving";
}

export function reportedFailure(params: URLSearchParams): TwilioFailure | undefined {
  const messageSid = params.get("MessageSid");
  const status = params.get("MessageStatus") ?? "";
  if (messageSid === null || !MESSAGE_SID.test(messageSid) || !FAILED_STATUSES.has(status)) return undefined;
  const code = params.get("ErrorCode") ?? "";
  return { messageSid, reason: /^\d{1,6}$/.test(code) ? `twilio_${status}:${code}` : `twilio_${status}` };
}

/** `NumMedia` items as references: the ids in each `MediaUrl`, never the URL. One outside this account's messages is dropped. */
function attachments(params: URLSearchParams): ChannelAttachmentRef[] {
  const refs: ChannelAttachmentRef[] = [];
  const count = Math.min(Number(params.get("NumMedia") ?? 0) || 0, MAX_ATTACHMENT_REFS);
  for (let index = 0; index < count; index += 1) {
    const value = params.get(`MediaUrl${index}`) ?? "";
    const url = URL.canParse(value) ? new URL(value) : undefined;
    const path = url?.origin === `https://${TWILIO_API_HOST}` ? MEDIA_PATH.exec(url.pathname) : null;
    if (path === null || path[1] !== params.get("AccountSid")) continue;
    const declared = (params.get(`MediaContentType${index}`) ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const kind = declared.startsWith("image/") ? "image" : declared.startsWith("audio/") ? "voice" : "document";
    refs.push({
      kind,
      transportFileId: `${path[2]}/${path[3]}`,
      ...(MIME_TYPE.test(declared) && declared.length <= 128 ? { mimeType: declared } : {}),
    });
  }
  return refs;
}

/**
 * An inbound WhatsApp or SMS webhook as an event, or `undefined` for anything else (a delivery report, a location, an
 * alphanumeric sender). It checks no signature.
 */
export function parseTwilioWebhook(connectionId: string, params: URLSearchParams): ChannelInboundEvent | undefined {
  if (isStatusReport(params)) return undefined;
  const from = twilioAddress(params.get("From"));
  const messageSid = params.get("MessageSid");
  if (from === undefined || messageSid === null || !MESSAGE_SID.test(messageSid)) return undefined;
  const text = params.get("Body") ?? "";
  const refs = attachments(params);
  if (text.length === 0 && refs.length === 0) return undefined;
  const id = `${from.channel}:${from.address}`;
  const waId = params.get("WaId") ?? "";
  const userId = twilioAddress(params.get("ExternalUserId"));
  return {
    connectionId,
    externalConversationId: id,
    externalActorId: id,
    eventId: messageSid,
    text,
    ...(refs.length === 0 ? {} : { attachments: refs }),
    receivedAt: new Date().toISOString(),
    claims: {
      platform: "twilio",
      channel: from.channel,
      ...(/^\d{3,20}$/.test(waId) ? { waId } : {}),
      ...(userId?.channel === "whatsapp" ? { externalUserId: userId.address } : {}),
    },
  };
}
