/**
 * Quotes of forgotten notes (plan 220.1 Task 9.1, finding F11). `memory.forget` removes a note, what derives from it
 * and the links to it, but a verbatim history row (an exchange or an episode) that quoted the note is a separate
 * note. The deleting session's own exchange is written after the forget, and the agent often names the value in its
 * recall query or its reply, so the "forgotten" value came back in the next session.
 *
 * A quote is a run of at least {@link QUOTE_RUN} consecutive words of the forgotten note (all of its words when it has
 * fewer). Words are letter and digit runs, case-folded, so `rotation-key = X-1` and `rotation key x 1` match. A quoted
 * run is replaced by {@link FORGOTTEN_QUOTE_MARK}.
 *
 * Two users:
 * - the forget cascade (`create.ts`) redacts quotes in the stored exchange and episode rows of every writable scope;
 * - the exchange archive redacts quotes in a turn it writes after the forget. For that it keeps a bounded registry of
 *   the forgotten notes' word runs, hashed and in process memory only: the forgotten text itself is never kept.
 */
import { createHash } from "node:crypto";

/** Consecutive words of a forgotten note that count as a quote of it. */
export const QUOTE_RUN = 3;
/** What replaces a quoted run. */
export const FORGOTTEN_QUOTE_MARK = "[forgotten]";
/** Forgotten notes the in-process registry remembers for the archive; the oldest drops first. */
export const FORGOTTEN_QUOTES_MAX = 256;

interface Word {
  readonly key: string;
  readonly start: number;
  readonly end: number;
}

function words(text: string): Word[] {
  const out: Word[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    out.push({ key: match[0].toLocaleLowerCase("en-US"), start: match.index, end: match.index + match[0].length });
  }
  return out;
}

function gramHash(keys: readonly string[]): string {
  return createHash("sha256").update(keys.join("\u0000")).digest("hex").slice(0, 32);
}

/** One forgotten note's quote fingerprint: the run length and the hashes of its word runs. */
export interface QuoteFingerprint {
  readonly run: number;
  readonly grams: ReadonlySet<string>;
}

/** The fingerprint of a forgotten note's text; undefined when it has no words. */
export function quoteFingerprint(text: string): QuoteFingerprint | undefined {
  const keys = words(text).map((word) => word.key);
  if (keys.length === 0) return undefined;
  const run = Math.min(QUOTE_RUN, keys.length);
  const grams = new Set<string>();
  for (let index = 0; index + run <= keys.length; index++) grams.add(gramHash(keys.slice(index, index + run)));
  return { run, grams };
}

/** `text` with every quote of a fingerprinted note replaced by the mark; the same string when nothing matched. */
export function redactQuotes(text: string, fingerprints: readonly QuoteFingerprint[]): string {
  if (fingerprints.length === 0 || text.length === 0) return text;
  const list = words(text);
  const marked = new Array<boolean>(list.length).fill(false);
  for (const { run, grams } of fingerprints) {
    for (let index = 0; index + run <= list.length; index++) {
      if (grams.has(gramHash(list.slice(index, index + run).map((word) => word.key))))
        for (let offset = 0; offset < run; offset++) marked[index + offset] = true;
    }
  }
  if (!marked.includes(true)) return text;
  let out = "";
  let cursor = 0;
  for (let index = 0; index < list.length; index++) {
    if (!marked[index]) continue;
    let last = index;
    while (last + 1 < list.length && marked[last + 1]) last += 1;
    out += `${text.slice(cursor, list[index]!.start)}${FORGOTTEN_QUOTE_MARK}`;
    cursor = list[last]!.end;
    index = last;
  }
  return out + text.slice(cursor);
}

/** The in-process registry the exchange archive reads: hashed word runs of recently forgotten notes. */
export interface ForgottenQuotes {
  add(text: string): void;
  redact(text: string): string;
  readonly size: number;
}

export function createForgottenQuotes(max = FORGOTTEN_QUOTES_MAX): ForgottenQuotes {
  const fingerprints: QuoteFingerprint[] = [];
  return {
    add(text) {
      const fingerprint = quoteFingerprint(text);
      if (fingerprint === undefined) return;
      fingerprints.push(fingerprint);
      if (fingerprints.length > max) fingerprints.splice(0, fingerprints.length - max);
    },
    redact: (text) => redactQuotes(text, fingerprints),
    get size() {
      return fingerprints.length;
    },
  };
}

// The package's archive reads the registry of the fabric it was built with; nothing outside the package sees it.
const registries = new WeakMap<object, ForgottenQuotes>();

export function bindForgottenQuotes(fabric: object, quotes: ForgottenQuotes): void {
  registries.set(fabric, quotes);
}

export function forgottenQuotesOf(fabric: object): ForgottenQuotes | undefined {
  return registries.get(fabric);
}
