import type { JsonObject, JsonValue } from "@arnilo/prism";
import { readAttendees } from "./addresses.js";
import { asRecord, optString } from "./args.js";
import { WorkToolError } from "./errors.js";

// The event fields of a create or an update, as each provider takes them. A field that is absent is not
// sent; `attendees`, when sent, replaces the event's whole guest list on both providers.

/**
 * The payload key of the provider's own guest entries, read just before an update is sent. It is not part of the
 * draft, so a guest who answers meanwhile does not change what was approved.
 */
export const CURRENT_GUESTS = "currentGuests";

/** What the model reads about `start` and `end`. */
export const EVENT_TIME: JsonObject = {
  type: "string",
  description: "Date and time with its UTC offset or Z, such as 2026-10-01T09:00:00+02:00",
};

const TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d{1,9})?)?(z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i;

/**
 * The `start` or `end` of an event as `YYYY-MM-DDTHH:MM:SS` with its offset. One without an offset is refused: it
 * does not say which moment it is, and guests would be told a wrong one.
 */
export function readEventTime(args: JsonObject, key: string): string | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  const [, date = "", hour, minute, second = "00", offset = ""] = TIME.exec(value.trim()) ?? [];
  const day = Date.parse(`${date}T00:00:00Z`);
  // A day that does not exist, such as February 30, reads as another date or none.
  if (Number.isNaN(day) || !new Date(day).toISOString().startsWith(date)) {
    throw new WorkToolError(
      "ERR_PRISM_WORK_INPUT",
      `${key} must be a date and time with its UTC offset, such as 2026-10-01T09:00:00+02:00 or 2026-10-01T07:00:00Z`,
    );
  }
  return `${date}T${hour}:${minute}:${second}${offset.toUpperCase()}`;
}

/** An event time as Microsoft takes it: the UTC date and time without an offset, sent with the zone `UTC`. */
export function utcEventTime(args: JsonObject, key: string): string | undefined {
  const time = readEventTime(args, key);
  return time === undefined ? undefined : new Date(time).toISOString().slice(0, 19);
}

/** The guests to send: the provider's own entry for one already on the event, so an answer or a room stays what it is. */
function guestList(
  args: JsonObject,
  addressOf: (entry: Record<string, unknown>) => unknown,
  toEntry: (guest: JsonObject, current: Record<string, unknown> | undefined) => JsonObject,
): JsonObject[] | undefined {
  const known = new Map<string, Record<string, unknown>>();
  const current = args[CURRENT_GUESTS];
  for (const value of Array.isArray(current) ? current : []) {
    const entry = asRecord(value);
    const address = entry && addressOf(entry);
    if (entry && typeof address === "string") known.set(address.toLowerCase(), entry);
  }
  return readAttendees(args)?.map((guest) => toEntry(guest, known.get(String(guest.email).toLowerCase())));
}

function graphGuest({ email = "", optional }: JsonObject, current: Record<string, unknown> | undefined): JsonObject {
  if (!current) return { emailAddress: { address: email }, type: optional ? "optional" : "required" };
  // A room is a `resource`, never a required or an optional person.
  const fixed = optional === undefined || current.type === "resource";
  return { ...(current as JsonObject), ...(fixed ? {} : { type: optional ? "optional" : "required" }) };
}

/** A Microsoft Graph event body. */
export function graphEventBody(args: JsonObject): JsonObject {
  const subject = optString(args, "subject");
  const start = utcEventTime(args, "start");
  const end = utcEventTime(args, "end");
  const attendees = guestList(args, ({ emailAddress }) => asRecord(emailAddress)?.address, graphGuest);
  return {
    ...(subject === undefined ? {} : { subject }),
    ...(start === undefined ? {} : { start: { dateTime: start, timeZone: "UTC" } }),
    ...(end === undefined ? {} : { end: { dateTime: end, timeZone: "UTC" } }),
    ...(attendees === undefined ? {} : { attendees }),
  };
}

/** A Google Calendar event body. */
export function googleEventBody(args: JsonObject): JsonObject {
  const summary = optString(args, "summary");
  const start = readEventTime(args, "start");
  const end = readEventTime(args, "end");
  const attendees = guestList(
    args,
    ({ email }) => email,
    (guest, current) => ({
      ...(current as Record<string, JsonValue> | undefined),
      ...guest,
      email: (current?.email as string) ?? guest.email,
    }),
  );
  return {
    ...(summary === undefined ? {} : { summary }),
    ...(start === undefined ? {} : { start: { dateTime: start } }),
    ...(end === undefined ? {} : { end: { dateTime: end } }),
    ...(attendees === undefined ? {} : { attendees }),
  };
}
