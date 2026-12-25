import type { JsonObject, JsonValue } from "@arnilo/prism";
import { isPlainAddress, type Mailbox, parseMailboxes } from "./addresses.js";
import { asRecord, optString } from "./args.js";
import { CURRENT_GUESTS } from "./calendar-body.js";
import { WorkToolError } from "./errors.js";
import { gmailHeaders, normalizeCalendarEvent } from "./normalize.js";
import type { WorkProvider } from "./types.js";

// What a reply, an event update or an event delete acts on, read while the draft is made and stored in its
// payload. The recipient policy, the approval digest and the send all use the stored values.

/** Message ids kept in a reply's `References`, the newest ones. */
const MAX_REFERENCES = 50;
const GOOGLE_ROOM = "@resource.calendar.google.com";

/** The metadata headers a Gmail reply is built from. */
export const REPLY_HEADERS = ["From", "Reply-To", "Subject", "Message-ID", "References"] as const;
/** The event fields a Google Calendar update or delete is checked with. */
export const GOOGLE_EVENT_FIELDS = "id,summary,start,end,recurrence,organizer,attendees,attendeesOmitted";

/** Whether a calendar op is on the user's own calendar. */
export function isOwnCalendar(args: JsonObject): boolean {
  return (optString(args, "calendarId") ?? "primary") === "primary";
}

/** The Reply-To addresses when there are any, else the sender's; every one must be readable. */
function replyRecipients(replyTo: readonly Mailbox[], from: readonly Mailbox[]): string {
  const chosen = replyTo.length > 0 ? replyTo : from;
  const addresses = chosen.flatMap(({ address }) => (address === undefined ? [] : [address]));
  if (addresses.length === 0 || addresses.length !== chosen.length) {
    throw new WorkToolError("ERR_PRISM_WORK_INPUT", "The message has no readable address to reply to");
  }
  return [...new Set(addresses)].join(", ");
}

function replySubject(subject: string | undefined): string {
  const text = (subject ?? "").replace(/\s+/g, " ").trim();
  return /^re:/i.test(text) ? text : `Re: ${text}`.trim();
}

/** A reply's target from a Graph message. */
export function graphReplyTarget(raw: unknown): JsonObject {
  const message = asRecord(raw);
  const mailbox = (entry: unknown): Mailbox => {
    const address = asRecord(asRecord(entry)?.emailAddress)?.address;
    return { text: "", ...(typeof address === "string" && isPlainAddress(address) ? { address } : {}) };
  };
  const replyTo = Array.isArray(message?.replyTo) ? message.replyTo.map(mailbox) : [];
  const from = message?.from === undefined || message.from === null ? [] : [mailbox(message.from)];
  return {
    to: replyRecipients(replyTo, from),
    subject: replySubject(typeof message?.subject === "string" ? message.subject : undefined),
  };
}

/** A reply's target from a Gmail message with its metadata headers. */
export function gmailReplyTarget(raw: unknown): JsonObject {
  const message = asRecord(raw);
  const headers = gmailHeaders(asRecord(message?.payload));
  const [messageId] = messageIds(headers.get("message-id"));
  const references = [...messageIds(headers.get("references")), ...(messageId ? [messageId] : [])].slice(-MAX_REFERENCES);
  return {
    to: replyRecipients(parseMailboxes(headers.get("reply-to") ?? ""), parseMailboxes(headers.get("from") ?? "")),
    subject: replySubject(headers.get("subject")),
    ...(typeof message?.threadId === "string" ? { threadId: message.threadId } : {}),
    ...(messageId ? { inReplyTo: messageId } : {}),
    ...(references.length > 0 ? { references: references.join(" ") } : {}),
  };
}

function messageIds(header: string | undefined): readonly string[] {
  return header?.match(/<[\x21-\x3b\x3d\x3f-\x7e]{1,900}>/g) ?? [];
}

/** An event update's or delete's target from a Graph event. */
export function graphEventTarget(raw: unknown): JsonObject {
  const event = readEvent(raw);
  if (event.type === "seriesMaster") throw seriesRefused();
  // Graph always lists attendees; without the list the guests are not known.
  if (!Array.isArray(event.attendees)) throw guestsUnknown();
  const addressOf = (entry: unknown) => asRecord(asRecord(entry)?.emailAddress)?.address;
  // Only an event that says the user organizes it has no other organizer to tell.
  const organizer = event.isOrganizer !== true ? [addressOf(event.organizer)] : [];
  return eventTarget("microsoft365", event, event.attendees, [...event.attendees.map(addressOf), ...organizer]);
}

/**
 * An event update's or delete's target from a Google event. On the user's own calendar the user is not a
 * guest to check; on another calendar its owner is.
 */
export function googleEventTarget(raw: unknown, ownCalendar: boolean): JsonObject {
  const event = readEvent(raw);
  if (Array.isArray(event.recurrence) && event.recurrence.length > 0) throw seriesRefused();
  // Google leaves `attendees` out of an event without guests.
  const attendees = event.attendees ?? [];
  if (!Array.isArray(attendees) || event.attendeesOmitted === true) throw guestsUnknown();
  const people = [...attendees, ...(event.organizer === undefined ? [] : [event.organizer])].map(asRecord);
  const notified = people.filter((person) => !(ownCalendar && person?.self === true) && !isGoogleRoom(person));
  return eventTarget(
    "google-workspace",
    event,
    attendees,
    notified.map((person) => person?.email),
  );
}

function isGoogleRoom(person: Record<string, unknown> | undefined): boolean {
  return person?.resource === true && typeof person.email === "string" && person.email.toLowerCase().endsWith(GOOGLE_ROOM);
}

function readEvent(raw: unknown): Record<string, unknown> {
  const event = asRecord(raw);
  if (typeof event?.id !== "string") throw new WorkToolError("ERR_PRISM_WORK_HTTP", "The event could not be read");
  return event;
}

function guestsUnknown(): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_POLICY", "The event's guests could not all be read, so they cannot be checked");
}

/** A changed occurrence keeps its own guest list, which the series does not show. */
function seriesRefused(): WorkToolError {
  return new WorkToolError(
    "ERR_PRISM_WORK_POLICY",
    "The event is a recurring series, and its occurrences can have guests it does not list; use the id of one occurrence",
  );
}

/**
 * `guests`: everyone the provider may notify, sorted. `event`: what the event is now, for the approver.
 * {@link CURRENT_GUESTS}: the guest entries as the provider has them; {@link splitTarget} keeps them out of the draft.
 */
function eventTarget(provider: WorkProvider, raw: unknown, entries: readonly unknown[], addresses: readonly unknown[]): JsonObject {
  const guests = addresses.map((address) => {
    if (typeof address !== "string" || !address) throw guestsUnknown();
    return address.toLowerCase();
  });
  const { subject, start, end } = normalizeCalendarEvent(provider, raw);
  return {
    guests: [...new Set(guests)].sort(),
    event: {
      ...(subject === undefined ? {} : { subject }),
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
    },
    // JSON the provider sent.
    [CURRENT_GUESTS]: entries as JsonValue[],
  };
}

/** What `readTarget` returned: the part a draft stores and is approved with, and the part only a send uses. */
export function splitTarget(target: JsonObject): { readonly stored: JsonObject; readonly atSend: JsonObject } {
  const { [CURRENT_GUESTS]: current, ...stored } = target;
  return { stored, atSend: current === undefined ? {} : { [CURRENT_GUESTS]: current } };
}
