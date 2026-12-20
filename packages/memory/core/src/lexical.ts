import { createHash } from "node:crypto";
import type { JsonObject } from "@arnilo/prism";
import { MemoryValidationError } from "./errors.js";
import type { MemoryVectorRecord } from "./types.js";

/**
 * Shared lexical analysis for every lexical leg (I14): the index, the query and the scorer use the same terms, so
 * every store matches the same notes and `scoreLexical` ranks them identically. Stores keep pre-analyzed field
 * strings instead of letting FTS5 or PostgreSQL tokenize raw text.
 */

// Function words that carry no recall signal. Kept short: over-pruning hurts short notes more than a
// stray stopword hurts ranking.
const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its " +
    "me my of on or our she so than that the their them then there these they this those to was we were what when where " +
    "which who why will with would you your"
  ).split(" "),
);

/**
 * The analyzer's version. Stores keep analyzed fields, so a change to what {@link analyzeLexical} writes bumps this,
 * and each persistent store re-analyzes its rows when it opens one written by another version (SQLite at open,
 * PostgreSQL through the lexical backfill). 2: a final "e" folds (plan 221 Task 7 follow-up).
 */
export const LEXICAL_ANALYZER_VERSION = 2;

/**
 * Conservative English suffix stemming: plurals, `-ing`, `-ed`, `-ly`, and a final `e` by Porter's rules (steps 1b and
 * 5a). After `-ed`/`-ing` a short consonant-vowel-consonant stem gets its `e` back ("noted" → `note`, "making" →
 * `make`), and a final `e` goes only from a long stem ("generate", "generated" and "generating" are all `generat`) or a
 * short one that would not end consonant-vowel-consonant (`creat`). "plane", "stare" and "note" keep theirs, so they
 * never meet "plan", "star" and "not". It folds the tense and number variants that make two notes about one thing miss
 * each other, and nothing more aggressive.
 */
export function stemLexical(term: string): string {
  if (!/^[a-z]+$/.test(term) || term.length <= 3) return term;
  let stem = term;
  if (stem.endsWith("ies") && stem.length > 4) stem = `${stem.slice(0, -3)}y`;
  else if (/(?:ss|us|is)$/.test(stem)) return stem;
  else if (/(?:sses|xes|zes|ches|shes)$/.test(stem)) stem = stem.slice(0, -2);
  else if (stem.endsWith("s")) stem = stem.slice(0, -1);
  if (stem.endsWith("ing") && stem.length > 5) stem = afterSuffix(stem.slice(0, -3));
  else if (stem.endsWith("ed") && stem.length > 4) stem = afterSuffix(stem.slice(0, -2));
  else if (stem.endsWith("ly") && stem.length > 4) stem = stem.slice(0, -2);
  if (stem.endsWith("e")) {
    const base = stem.slice(0, -1);
    const m = measure(base);
    if (m > 1 || (m === 1 && !shortSyllable(base))) stem = base;
  }
  return stem;
}

function afterSuffix(stem: string): string {
  // "running" → "runn" → "run"; keep "ll"/"ss"/"zz" endings ("install", "pass"); "noted" → "not" → "note".
  if (/([b-df-hj-km-np-rtv-z])\1$/.test(stem) && !/(?:ll|ss|zz)$/.test(stem)) return stem.slice(0, -1);
  return measure(stem) === 1 && shortSyllable(stem) ? `${stem}e` : stem;
}

function consonant(word: string, index: number): boolean {
  const char = word[index]!;
  if ("aeiou".includes(char)) return false;
  return char === "y" ? index === 0 || !consonant(word, index - 1) : true;
}

/** Porter's measure: how many vowel-consonant sequences the stem holds ("tree" 0, "plan" 1, "generat" 3). */
function measure(stem: string): number {
  let m = 0;
  for (let index = 1; index < stem.length; index++) if (consonant(stem, index) && !consonant(stem, index - 1)) m++;
  return m;
}

/** Ends consonant-vowel-consonant, the last not w, x or y ("plan", "not"; not "fail", "show"). */
function shortSyllable(stem: string): boolean {
  const n = stem.length;
  return n >= 3 && consonant(stem, n - 1) && !consonant(stem, n - 2) && consonant(stem, n - 3) && !/[wxy]$/.test(stem);
}

// Word segmentation: Chinese, Japanese and Thai text has no spaces, so a letter-run regex makes a sentence one token.
const WORD_SEGMENTER: Intl.Segmenter | undefined =
  typeof Intl.Segmenter === "function" ? new Intl.Segmenter("und", { granularity: "word" }) : undefined;
const TOKEN = /[\p{L}\p{M}\p{N}]+/gu;
// Latin letters, digits and marks only: these tokens take the length floor, the stopwords and the stemmer.
const LATIN_TOKEN = /^[\p{Script=Latin}\p{N}\p{M}]+$/u;

// ASCII text: Unicode word segmentation never splits a run of ASCII letters and digits (UAX #29 WB5–WB10), so the
// regex alone yields the same tokens, without the segmenter's per-segment cost (gate M-T: recall rendering).
const ASCII = /^[\x00-\x7f]*$/;

function* wordsOf(text: string): Generator<string> {
  if (WORD_SEGMENTER === undefined || ASCII.test(text)) {
    yield* text.match(TOKEN) ?? [];
    return;
  }
  for (const segment of WORD_SEGMENTER.segment(text)) if (segment.isWordLike) yield* segment.segment.match(TOKEN) ?? [];
}

/**
 * The analyzed token stream of a text, in order and with repeats (term frequency reads it). Text is NFKC-normalised
 * and lowercased, then split into words (`Intl.Segmenter`, else the Unicode letter/number regex). A Latin-script token
 * needs 2+ characters, drops stopwords and is stemmed; any other script's word is kept whole, single characters too.
 */
export function analyzeLexicalTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of wordsOf(text.normalize("NFKC").toLowerCase())) {
    if (!LATIN_TOKEN.test(raw)) {
      out.push(raw);
      continue;
    }
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(stemLexical(raw));
  }
  return out;
}

/** The distinct analyzed terms of a text: the one analyzer behind every index, query and coverage. */
export function analyzeLexical(text: string): Set<string> {
  return new Set(analyzeLexicalTokens(text));
}

/** Share of the query's terms the document contains, in [0,1]; 0 for an empty query. */
export function lexicalCoverage(queryTerms: ReadonlySet<string>, docTerms: ReadonlySet<string>): number {
  if (queryTerms.size === 0) return 0;
  let matched = 0;
  for (const term of queryTerms) if (docTerms.has(term)) matched += 1;
  return matched / queryTerms.size;
}

/** Query terms the document contains, in query order. */
export function lexicalMatches(queryTerms: ReadonlySet<string>, docTerms: ReadonlySet<string>): string[] {
  return [...queryTerms].filter((term) => docTerms.has(term));
}

/** Dice coefficient of two term sets, in [0,1]: the note-to-note similarity of the lexical mode. */
export function lexicalDice(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/**
 * The record's index keys: the fabric note's keywords, tags, context, and path. These are written by
 * the agent or the promotion worker to name what the note is about, so the index weights them above
 * the body (write-time key expansion).
 */
export function lexicalKeys(record: Pick<MemoryVectorRecord, "metadata">): string {
  const note = record.metadata?.fabric;
  if (note === null || typeof note !== "object" || Array.isArray(note)) return "";
  const fields = note as JsonObject;
  const parts: string[] = [];
  for (const key of ["keywords", "tags"] as const) {
    const value = fields[key];
    if (Array.isArray(value)) for (const item of value) if (typeof item === "string") parts.push(item);
  }
  for (const key of ["context", "path", "key"] as const) if (typeof fields[key] === "string") parts.push(fields[key] as string);
  // The identifier term also works for short and stopword keys (e.g. "a" and "in").
  if (typeof fields.key === "string") parts.push(`prismnotekey${createHash("md5").update(fields.key).digest("hex")}`);
  // An episode is found by its title and the files it changed (plan 219 Task 1).
  const episode = fields.episode;
  if (episode !== null && typeof episode === "object" && !Array.isArray(episode)) {
    if (typeof episode.title === "string") parts.push(episode.title);
    if (Array.isArray(episode.files)) for (const file of episode.files) if (typeof file === "string") parts.push(file);
  }
  return parts.join("\n");
}

/** The record's retrieval cues (plan 219 Task 2): the entities, participants and questions its writer named. */
export function lexicalCues(record: Pick<MemoryVectorRecord, "metadata">): string {
  const note = record.metadata?.fabric;
  if (note === null || typeof note !== "object" || Array.isArray(note)) return "";
  const cues = (note as JsonObject).cues;
  const parts: string[] = [];
  if (cues !== null && typeof cues === "object" && !Array.isArray(cues)) {
    for (const key of ["entities", "participants", "questions"] as const) {
      const value = cues[key];
      if (Array.isArray(value)) for (const item of value) if (typeof item === "string") parts.push(item);
    }
  }
  return parts.join("\n");
}

/** The three BM25F fields of a note: each an analyzed token stream, space-joined (repeats kept for term frequency). */
export interface LexicalFields {
  readonly body: string;
  readonly keys: string;
  readonly cues: string;
}

export const LEXICAL_FIELD_NAMES = ["body", "keys", "cues"] as const;

/** Analyzed fields of one record: what every adapter stores or computes, and the scorer reads. */
export function lexicalFields(record: Pick<MemoryVectorRecord, "text" | "metadata">): LexicalFields {
  return {
    body: analyzeLexicalTokens(record.text).join(" "),
    keys: analyzeLexicalTokens(lexicalKeys(record)).join(" "),
    cues: analyzeLexicalTokens(lexicalCues(record)).join(" "),
  };
}

/** Distinct terms over all three fields of one record. */
export function lexicalFieldTerms(fields: LexicalFields): Set<string> {
  const terms = new Set<string>();
  for (const name of LEXICAL_FIELD_NAMES) for (const term of fields[name].split(" ")) if (term) terms.add(term);
  return terms;
}

/** Number of analyzed tokens in one stored field string. */
export function lexicalFieldLength(field: string): number {
  return field === "" ? 0 : field.split(" ").length;
}

/** Distinct analyzed query terms; a caller that sends raw text or a malformed term fails here, at the trust boundary. */
export function lexicalQueryTerms(terms: readonly string[]): string[] {
  if (!Array.isArray(terms)) throw new MemoryValidationError("lexical terms must be an array of analyzed terms");
  for (const term of terms)
    if (typeof term !== "string" || !/^[\p{L}\p{M}\p{N}]+$/u.test(term))
      throw new MemoryValidationError("lexical terms must be analyzed terms (letters, marks and digits only)");
  return [...new Set(terms)];
}
