import type { JsonObject } from "@arnilo/prism";
import { asRecord } from "./args.js";
import { WorkToolError } from "./errors.js";

/** Guests one call may invite. */
export const MAX_ATTENDEES = 200;

/** One address and nothing else: no display name, quotes, brackets, separators, spaces, control characters or encoded word (`=?`). */
const PLAIN_ADDRESS = /^[^\s\p{C}@<>()[\]\\,;:"]{1,64}@[^\s\p{C}@<>()[\]\\,;:"]{1,255}$/u;

export function isPlainAddress(value: string): boolean {
  return PLAIN_ADDRESS.test(value) && !value.includes("=?");
}

/** One entry of an address header. */
export interface Mailbox {
  /** The entry as written, such as `"Doe, Jo" <jo@corp.example>`. */
  readonly text: string;
  /** Its bare address; absent when the entry does not hold exactly one readable address. */
  readonly address?: string;
}

/** The index after the quoted string that opens at `start`; the end of the text when it is not closed. */
function afterQuoted(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return text.length;
}

/** The index after the comment, which may nest, that opens at `start`; the end of the text when it is not closed. */
function afterComment(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/**
 * The entries of a `From`, `To` or `Reply-To` header. A comma inside a quoted name, a comment or angle
 * brackets does not split; a group's name (`Team: a@x, b@x;`) is dropped. Linear in the header's length.
 */
export function parseMailboxes(header: string): Mailbox[] {
  const out: Mailbox[] = [];
  let start = 0;
  let plain = "";
  let angles: string[] = [];
  const flush = (end: number) => {
    const text = header.slice(start, end).trim();
    const address = (angles.length > 0 ? (angles.length === 1 ? angles[0] : undefined) : plain)?.trim();
    if (text) out.push({ text, ...(address !== undefined && isPlainAddress(address) ? { address } : {}) });
    start = end + 1;
    plain = "";
    angles = [];
  };
  let i = 0;
  while (i < header.length) {
    const char = header[i] as string;
    if (char === '"') {
      // The quote stays in `plain`, so a quoted local part never reads as a shorter address.
      plain += char;
      i = afterQuoted(header, i);
    } else if (char === "(") {
      i = afterComment(header, i);
    } else if (char === "<") {
      const close = header.indexOf(">", i);
      const end = close < 0 ? header.length : close;
      angles.push(header.slice(i + 1, end));
      i = end + 1;
    } else {
      if (char === "," || char === ";") flush(i);
      else if (char === ":" && angles.length === 0) {
        start = i + 1;
        plain = "";
      } else plain += char;
      i += 1;
    }
  }
  flush(header.length);
  return out;
}

/**
 * The `attendees` argument, checked: `{ email, optional? }` entries with plain addresses, so no value is a
 * list, a display name or a CLI token such as `@meusername`. Undefined when it is absent.
 */
export function readAttendees(args: JsonObject): JsonObject[] | undefined {
  const value = args.attendees;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new WorkToolError("ERR_PRISM_WORK_INPUT", "attendees must be an array of { email, optional? }");
  if (value.length > MAX_ATTENDEES) throw new WorkToolError("ERR_PRISM_WORK_INPUT", `attendees must name at most ${MAX_ATTENDEES} guests`);
  return value.map((entry) => {
    const { email, optional, ...rest } = asRecord(entry) ?? {};
    if (typeof email !== "string" || !isPlainAddress(email)) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "each attendee needs an email that is one plain address");
    }
    if ((optional !== undefined && typeof optional !== "boolean") || Object.keys(rest).length > 0) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "an attendee has only email and optional (true or false)");
    }
    return { email, ...(typeof optional === "boolean" ? { optional } : {}) };
  });
}
