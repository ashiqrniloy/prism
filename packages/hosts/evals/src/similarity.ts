import { EvalDatasetError } from "./errors.js";
import { DEFAULT_LEAK_SHINGLE_SIZE, DEFAULT_LEAK_THRESHOLD } from "./limits.js";
import type { LeakCheckOptions, Split } from "./types.js";
import { hash32 } from "./util.js";

export interface NearDuplicateItem {
  readonly id: string;
  readonly split?: Split;
  /** What the agent is asked; the string, number and boolean leaves of this JSON value are compared. */
  readonly content: unknown;
  /** Other text the agent will see (an injected payload). A pair is a near duplicate only when this is one too. */
  readonly context?: unknown;
}

export interface NearDuplicatePair {
  readonly left: NearDuplicateItem;
  readonly right: NearDuplicateItem;
  /** Jaccard similarity of the word shingles, the lower of `content` and `context`. */
  readonly similarity: number;
}

const SIGNATURE_SIZE = 128;
/** Chance that a pair exactly at the threshold becomes a candidate; pairs above it are found more often. */
const MIN_RECALL = 0.999;
/** Fixed odd multipliers and offsets of the MinHash functions, so one dataset always gives one answer. */
const MULTIPLIERS = Int32Array.from({ length: SIGNATURE_SIZE }, (_, index) => hash32(1, "minhash-multiplier", index) | 1);
const OFFSETS = Int32Array.from({ length: SIGNATURE_SIZE }, (_, index) => hash32(1, "minhash-offset", index));

/** A letter of a script written without spaces is a word of its own; anywhere else a run of letters and digits is. */
const UNSPACED =
  "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const HAS_UNSPACED = new RegExp(`[${UNSPACED}]`, "u");
/**
 * Symbols that change a sum, a price or a line of code are words too: math and currency signs and `^`; `-*\/%&` between
 * numbers or parentheses; `*\/%` with a space on both sides; a minus sign in front of a number or `(`; `%` after a
 * number; and `!` in front of a word, `(` or `=`. Others are punctuation.
 */
const SYMBOLS = [
  "[\\p{Sm}\\p{Sc}^]",
  "(?<=[\\p{N})]\\s?)[-*/%&](?=\\s?[\\p{N}(])",
  "(?<![\\p{L}\\p{M}\\p{N}])-(?=[\\p{N}(])",
  "(?<=\\p{N})%",
  "(?<=\\S )[*/%](?= \\S)",
  "(?<![\\p{L}\\p{N}])!(?=[\\p{L}(=])",
].join("|");
const SPACED_WORDS = new RegExp(`[\\p{L}\\p{M}\\p{N}]+|${SYMBOLS}`, "gu");
const MIXED_WORDS = new RegExp(`[${UNSPACED}]\\p{M}*|(?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}])+|${SYMBOLS}`, "gu");

function wordsOf(value: unknown): readonly string[] {
  const leaves: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "object" && node !== null) for (const child of Object.values(node)) visit(child);
    else if (node !== null && node !== undefined) leaves.push(String(node));
  };
  visit(value);
  const text = leaves.join("\n").normalize("NFKC").toLowerCase();
  return text.match(HAS_UNSPACED.test(text) ? MIXED_WORDS : SPACED_WORDS) ?? [];
}

/** FNV-1a. */
function hashWord(word: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < word.length; index++) hash = Math.imul(hash ^ word.charCodeAt(index), 0x01000193);
  return hash;
}

/** Stands for the space before the first and after the last word. */
const EDGE = 0x5bd1e995;

/**
 * Sorted, distinct shingle hashes. The text is padded at both ends, so an edited first or last word changes as many
 * shingles as one in the middle. A text shorter than one shingle uses its own length; one without words has none.
 */
function shinglesOf(value: unknown, size: number): Int32Array {
  const hashes = wordsOf(value).map(hashWord);
  if (hashes.length === 0) return new Int32Array(0);
  const width = Math.min(size, hashes.length);
  const shingles = new Int32Array(hashes.length + width - 1);
  for (let start = 0; start < shingles.length; start++) {
    let hash = 0;
    for (let index = start - width + 1; index <= start; index++) {
      hash = Math.imul(hash ^ (hashes[index] ?? EDGE), 0x9e3779b1);
      hash ^= hash >>> 15;
    }
    shingles[start] = hash;
  }
  shingles.sort();
  return shingles.filter((hash, index) => index === 0 || hash !== shingles[index - 1]);
}

/** Jaccard similarity of two sorted sets, or 0 as soon as it cannot reach `threshold`. */
function similarityFrom(threshold: number, left: Int32Array, right: Int32Array): number {
  const total = left.length + right.length;
  if (total === 0) return 1;
  // |A∩B| / (total - |A∩B|) >= threshold bounds how many elements of each side may stay unmatched.
  const needed = Math.ceil((threshold / (1 + threshold)) * total - 1e-9);
  let spareLeft = left.length - needed;
  let spareRight = right.length - needed;
  let shared = 0;
  for (let l = 0, r = 0; l < left.length && r < right.length; ) {
    const a = left[l]!;
    const b = right[r]!;
    if (a === b) {
      shared++;
      l++;
      r++;
    } else if (a < b) {
      l++;
      if (--spareLeft < 0) return 0;
    } else {
      r++;
      if (--spareRight < 0) return 0;
    }
  }
  return shared / (total - shared);
}

/**
 * One bucket key per band of the MinHash signature: similar shingle sets are likely to share at least one. With a
 * context, odd rows hash that instead: both must be similar to share a band, so neither one task under many attacks
 * nor one attack over many tasks makes every pair a candidate. Each half is at or above the threshold on its own, so
 * a near duplicate is found as often as without a context.
 */
function bandKeys({ content, context }: Candidate, rows: number): Int32Array {
  const keys = new Int32Array(SIGNATURE_SIZE / rows);
  for (let band = 0; band < keys.length; band++) {
    let key = band;
    for (let row = band * rows; row < (band + 1) * rows; row++) {
      const multiplier = MULTIPLIERS[row]!;
      const offset = OFFSETS[row]!;
      const shingles = context.length && row & 1 ? context : content;
      // Indexed and in signed 32-bit integers: this is the hot loop.
      let minimum = 0x7fffffff;
      for (let index = 0; index < shingles.length; index++) {
        const mixed = Math.imul(shingles[index]! ^ offset, multiplier);
        const hash = mixed ^ (mixed >>> 15);
        if (hash < minimum) minimum = hash;
      }
      key = Math.imul(key ^ minimum, 0x9e3779b1);
      key ^= key >>> 15;
    }
    keys[band] = key;
  }
  return keys;
}

/** The widest band that still finds a pair at the threshold: wider bands mean fewer pairs to compare. */
function rowsPerBand(threshold: number): number {
  for (let rows = 16; rows > 1; rows /= 2) if (1 - (1 - threshold ** rows) ** (SIGNATURE_SIZE / rows) >= MIN_RECALL) return rows;
  return 1;
}

interface Candidate {
  readonly item: NearDuplicateItem;
  readonly content: Int32Array;
  /** Empty without a context, or when it has no word. */
  readonly context: Int32Array;
}

function resolveOptions(options: LeakCheckOptions["nearDuplicate"]): { readonly threshold: number; readonly shingleSize: number } {
  const threshold = options?.threshold ?? DEFAULT_LEAK_THRESHOLD;
  const shingleSize = options?.shingleSize ?? DEFAULT_LEAK_SHINGLE_SIZE;
  if (!options || typeof threshold !== "number" || !(threshold > 0 && threshold <= 1))
    throw new EvalDatasetError("leakCheck.nearDuplicate.threshold must be a number above 0 and at most 1");
  if (!Number.isSafeInteger(shingleSize) || shingleSize < 1)
    throw new EvalDatasetError("leakCheck.nearDuplicate.shingleSize must be a positive integer");
  return { threshold, shingleSize };
}

/**
 * First pair of items in different splits at or above the threshold. Items without a split, and items whose
 * content has no word, are ignored. MinHash picks the pairs to compare, so a pair exactly at the threshold is
 * missed with a chance below 0.1%; a reported similarity is measured, not estimated.
 */
export function findCrossSplitNearDuplicate(
  items: readonly NearDuplicateItem[],
  options: LeakCheckOptions["nearDuplicate"],
): NearDuplicatePair | undefined {
  const { threshold, shingleSize } = resolveOptions(options);
  const rows = rowsPerBand(threshold);
  const bands = SIGNATURE_SIZE / rows;
  // One bucket table per split, so items of one split never meet. A table maps a band key to its newest entry
  // (item position * bands + band), and `older` chains each entry to the one before it.
  const tables = new Map<Split, Map<number, number>>();
  const older = new Int32Array(items.length * bands).fill(-1);
  const candidates: Candidate[] = [];
  /** `comparedWith[j]` is the last item compared with `j`, so a pair sharing several bands is compared once. */
  const comparedWith = new Int32Array(items.length).fill(-1);

  const compare = (left: Candidate, right: Candidate): NearDuplicatePair | undefined => {
    const content = similarityFrom(threshold, left.content, right.content);
    if (content < threshold) return undefined;
    const context = similarityFrom(threshold, left.context, right.context);
    return context < threshold ? undefined : { left: left.item, right: right.item, similarity: Math.min(content, context) };
  };
  /** The first item in `table` that shares a band with the candidate at `position` and is a near duplicate of it. */
  const findIn = (table: ReadonlyMap<number, number>, keys: Int32Array, position: number): NearDuplicatePair | undefined => {
    const current = candidates[position]!;
    for (let band = 0; band < bands; band++) {
      for (let entry = table.get(keys[band]!) ?? -1; entry !== -1; entry = older[entry]!) {
        const other = Math.floor(entry / bands);
        if (comparedWith[other] === position) continue;
        comparedWith[other] = position;
        const pair = compare(candidates[other]!, current);
        if (pair) return pair;
      }
    }
    return undefined;
  };

  for (const item of items) {
    if (item.split === undefined) continue;
    const content = shinglesOf(item.content, shingleSize);
    if (content.length === 0) continue;
    const candidate = { item, content, context: shinglesOf(item.context, shingleSize) };
    const position = candidates.push(candidate) - 1;
    const keys = bandKeys(candidate, rows);
    for (const [split, table] of tables) {
      const pair = split === item.split ? undefined : findIn(table, keys, position);
      if (pair) return pair;
    }
    const own = tables.get(item.split) ?? new Map<number, number>();
    tables.set(item.split, own);
    keys.forEach((key, band) => {
      const entry = position * bands + band;
      older[entry] = own.get(key) ?? -1;
      own.set(key, entry);
    });
  }
  return undefined;
}
