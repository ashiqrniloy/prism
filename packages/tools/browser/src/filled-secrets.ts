/**
 * The vault values filled into one session's pages, and the scrubber that keeps them out of what the model reads.
 *
 * The kernel's redactor replaces a value only in its exact form. A page and Playwright hand it back in others: quoted
 * and escaped in the accessibility snapshot, with its spaces collapsed, percent-encoded in a URL. So this matches
 * every such form, and it must run before a text is clipped: a clipped value would no longer match.
 */
import { isRecord } from "@arnilo/prism/util";

const REDACTED = "[REDACTED]";

/** Shorter values are replaced only as whole words: a two-digit code would otherwise break every number on the page. */
const MIN_SUBSTRING_CHARS = 4;

/**
 * Whitespace, control and invisible characters, which a snapshot collapses or drops and an input may strip.
 * Playwright's errors print a line break as U+21B5 and a tab as U+21C6.
 */
const GAP = /^[\s\p{Cc}\u200b\u00ad]$/u;
const GAP_FORM = String.raw`(?:[\s\p{Cc}\u200b\u00ad\u21b5\u21c6+]|%[0-9a-f]{2}|\\{1,3}(?:[nrtbfv]|x[0-9a-f]{2}|u[0-9a-f]{4}))`;

export interface FilledSecrets {
  /** How many different values this session's pages were given. */
  readonly size: number;
  /** The values themselves, to protect another context that starts with this one's stored state. */
  readonly values: Iterable<string>;
  add(value: string): void;
  /** `text` with every form of every filled value replaced. */
  scrub(text: string): string;
  /** The same for every string inside a plain JSON-like value; image data is left alone. */
  scrubValue<T>(value: T): T;
}

/** `known`: values that the context's stored state may already hold. */
export function createFilledSecrets(known: Iterable<string> = []): FilledSecrets {
  const values = new Set<string>();
  let matcher: RegExp | undefined;
  const scrub = (text: string) => (matcher === undefined ? text : text.replace(matcher, REDACTED));
  const add = (value: string) => {
    if (values.has(value)) return;
    values.add(value);
    // Longest first, so a value that contains another one is replaced whole.
    const patterns = [...values].sort((a, b) => b.length - a.length).map(patternOf);
    const usable = patterns.filter((pattern) => pattern !== undefined);
    matcher = usable.length > 0 ? new RegExp(usable.join("|"), "giu") : undefined;
  };
  for (const value of known) add(value);
  return {
    get size() {
      return values.size;
    },
    values,
    add,
    scrub,
    scrubValue: (value) => (matcher === undefined ? value : (mapStrings(value, scrub) as typeof value)),
  };
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (!isRecord(value) || value.type === "image") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)]));
}

/** One expression for all forms of `value`; undefined when nothing visible is left of it. */
function patternOf(value: string): string | undefined {
  const parts: string[] = [];
  const chars = [...value];
  let visible = 0;
  for (let index = 0; index < chars.length; ) {
    const char = chars[index] as string;
    const start = index;
    if (GAP.test(char)) {
      while (index < chars.length && GAP.test(chars[index] as string)) index += 1;
      // Spaces around the value are trimmed on most pages, and the rest of it still has to match.
      // The bound (one character is at most four percent codes) keeps the search linear on a hostile page.
      if (visible > 0 && index < chars.length) parts.push(`${GAP_FORM}{0,${(index - start) * 4}}`);
      continue;
    }
    while (index < chars.length && chars[index] === char) index += 1;
    visible += index - start;
    parts.push(runPattern(char, index - start));
  }
  if (parts.length === 0) return undefined;
  const body = parts.join("");
  // `%20` ends in a digit, so a percent code counts as a word boundary too.
  return visible >= MIN_SUBSTRING_CHARS ? body : `(?:(?<![a-z0-9])|(?<=%[0-9a-f]{2}))${body}(?![a-z0-9])`;
}

/** `count` equal characters in a row: literal, escaped once or twice, doubled (a quote in YAML), or percent-encoded. */
function runPattern(char: string, count: number): string {
  if (/^[a-z0-9]$/iu.test(char)) return char.repeat(count);
  const literal = /^[\\^$.*+?()[\]{}|/]$/u.test(char) ? `\\${char}` : char;
  const encoded = [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  // A backslash is its own escape character: one run, so that there is a single way to match it.
  if (char === "\\") return `(?:${literal}{${count},${count * 4}}|(?:${encoded}){${count}})`;
  if (char === "'") return `(?:'{${count},${count * 2}}|(?:${encoded}){${count}})`;
  return `(?:${String.raw`\\{0,3}`}${literal}|${encoded}){${count}}`;
}
