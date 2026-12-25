/**
 * Entropy detectors (plan 271 Task 11): generated keys with no known prefix. A candidate is a run of
 * 24-256 token characters with optional `=` padding; `score` then asks how random it looks. Opt-in:
 * paths, hashes, and generated ids look like keys too, so no pack turns these on by itself.
 *
 * Linear time: the token lookbehind gives one start per run, and the 24-character lookahead runs
 * before the longer lookbehinds, so those are tried at most once per 24 characters.
 */
import type { ContentDetector } from "./types.js";

const TOKEN = "[A-Za-z0-9+/_-]";
const MIN_CHARS = 24;
/** A run longer than this is an attachment or an image, not a key. */
const MAX_CHARS = 256;

/** Bits per character a mixed-class token needs, without and with a cue word before it. */
const PLAIN_BITS = 4.2;
const CUED_BITS = 3.5;
/** Hex tops out at 4 bits, so a cued hex token has its own floor and no class test. */
const CUED_HEX_BITS = 3;
const MIN_CLASSES = 3;

const START = `(?<!${TOKEN})(?=${TOKEN}{${MIN_CHARS}})`;
/** `=` is padding only: in `token=<value>` it separates the name from the value. */
const RUN = `${TOKEN}{${MIN_CHARS},${MAX_CHARS}}={0,2}(?![A-Za-z0-9+/=_-])`;
/** A URL path (up to a query, a space, or a character that ends a URL) and a `data:` URI body. */
const NOT_URL_PATH = String.raw`(?<!:\/\/[^\s?&="'<>${"`"}]{0,512})`;
const NOT_DATA_URI = "(?<!;base64,)";
/** An optional quote, which JSON inside a string escapes. */
const QUOTE = String.raw`\\?["'${"`"}]?`;
/** `api_key = "`, `token:`, `password `: the cue ends at a non-letter, so `author` and `keyboard` are none. */
const CUE = String.raw`(?<=(?:key|token|secret|password|passwd|credential|auth)s?(?![A-Za-z])${QUOTE}[ \t]{0,8}(?:=>|[:=])?[ \t]{0,8}${QUOTE})`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A git object id or a SHA-256 digest. */
const DIGEST = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const CUED_HEX = /^[0-9a-f]{32,64}$/i;

/** Shannon entropy of `text`, in bits per character. */
export function shannonEntropy(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}

/** How many of upper, lower, digit, and symbol `text` holds. */
function classCount(text: string): number {
  return [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((kind) => kind.test(text)).length;
}

/** The entropy of a mixed-class token at or above `minBits`; `undefined` when it does not read as a key. */
function mixedClassBits(token: string, minBits: number): number | undefined {
  if (UUID.test(token) || classCount(token) < MIN_CLASSES) return undefined;
  const bits = shannonEntropy(token);
  return bits >= minBits ? bits : undefined;
}

const unpadded = (match: string): string => match.replace(/=+$/, "");

/** `/` is a base64 character and a path separator: with one, a single segment must read as a key by itself. */
function plainBits(match: string): number | undefined {
  let best: number | undefined;
  for (const segment of unpadded(match).split("/")) {
    if (segment.length < MIN_CHARS || DIGEST.test(segment)) continue;
    const bits = mixedClassBits(segment, PLAIN_BITS);
    if (bits !== undefined && bits > (best ?? 0)) best = bits;
  }
  return best;
}

function cuedBits(match: string): number | undefined {
  const token = unpadded(match);
  if (!CUED_HEX.test(token)) return mixedClassBits(token, CUED_BITS);
  const bits = shannonEntropy(token);
  return bits >= CUED_HEX_BITS ? bits : undefined;
}

function entropyDetector(
  id: string,
  pattern: RegExp,
  maxLookbehind: number,
  entropy: (match: string) => number | undefined,
): ContentDetector {
  // Padding adds two characters, and no match holds a space.
  const bounds = { maxMatchChars: MAX_CHARS + 2, maxSpacedPrefix: 0, maxLookbehind };
  return { id, pattern, accept: (match) => entropy(match) !== undefined, entropy, ...bounds };
}

// Lookbehinds: `://` and 512 path characters; the longest cue with its quotes, spaces, and separator.
export const ENTROPY_DETECTORS: readonly ContentDetector[] = [
  entropyDetector("secret-entropy", new RegExp(`${START}${NOT_URL_PATH}${NOT_DATA_URI}${RUN}`, "g"), 515, plainBits),
  entropyDetector("secret-entropy-cued", new RegExp(`${START}${CUE}${RUN}`, "gi"), 33, cuedBits),
];
