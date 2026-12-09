/**
 * Query cues: time and context reinstatement (plan 219.1 Task 5, design §5.11 stage 2).
 *
 * Both cues are deterministic, pure and bounded, and both enter ranking only as activation terms inside
 * `ltm.retrieval.priorBand`: a wrong cue costs rank, never recall.
 *
 * - **Time.** `parseTimeCue` turns a time expression in the query ("last spring", "in March", "two weeks ago",
 *   "before the migration") into an interval relative to the session clock. The `time` term is a proximity prior over
 *   the note's own time: an episode's `startedAt..endedAt`, the note's `when` cue, its `tRef`, else its ingest time.
 *   An expression naming an episode ("before the migration") is an anchor, resolved against the episodes among the
 *   recall's own candidates, so it adds no store query.
 * - **Context.** The session's episode scope text and the touched paths' segments become a low-weight query field:
 *   the `context` term (default weight 0.3) is the share of those terms a note contains, saturating at
 *   {@link CONTEXT_CUE_SATURATION}. Scope text is data (I11): its terms enter ranking only, never an instruction.
 */
import { analyzeLexical, lexicalFields, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import type { MemoryNoteMetadata } from "../types.js";

const DAY = 86_400_000;
const MONTHS = "january february march april may june july august september october november december".split(" ");
const NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};
/** Meteorological seasons (northern hemisphere): start month index and length in months. */
const SEASONS: Readonly<Record<string, readonly [number, number]>> = {
  spring: [2, 3],
  summer: [5, 3],
  autumn: [8, 3],
  fall: [8, 3],
  winter: [11, 3],
};
/** Words an episode anchor takes after "before the" / "after the" / "since the". */
const MAX_ANCHOR_WORDS = 6;
/** Default cap on the context cue's distinct terms. */
export const DEFAULT_CONTEXT_CUE_TERMS = 64;
/** Matched context terms at which the `context` term reaches 1. */
export const CONTEXT_CUE_SATURATION = 4;

// --- Config ------------------------------------------------------------------------------------------------------

export interface TimeCueConfig {
  readonly enabled: boolean;
  /** Resolve "before/after/since the <episode title>" against the recall's episode candidates. */
  readonly episodes: boolean;
}

export interface ContextCueConfig {
  readonly enabled: boolean;
  /** Use the session's episode scope text. */
  readonly scope: boolean;
  /** Use the touched paths' segments. */
  readonly paths: boolean;
  /** Cap on distinct context terms. */
  readonly maxTerms: number;
}

/** `true`/`false`, or an object (`enabled` defaults to true there, so a resolved config is a valid input). */
export type TimeCueConfigInput = boolean | { readonly enabled?: boolean; readonly episodes?: boolean };
export type ContextCueConfigInput =
  | boolean
  | { readonly enabled?: boolean; readonly scope?: boolean; readonly paths?: boolean; readonly maxTerms?: number };

export const DEFAULT_TIME_CUE_CONFIG: TimeCueConfig = Object.freeze({ enabled: true, episodes: true });
export const DEFAULT_CONTEXT_CUE_CONFIG: ContextCueConfig = Object.freeze({
  enabled: true,
  scope: true,
  paths: true,
  maxTerms: DEFAULT_CONTEXT_CUE_TERMS,
});

function cueObject(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MemoryValidationError(`${label} must be a boolean or an object`);
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) throw new MemoryValidationError(`${label} has unknown field ${unknown.join(", ")}`);
  return value as Record<string, unknown>;
}

function flag(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new MemoryValidationError(`${label} must be a boolean`);
  return value;
}

export function resolveTimeCueConfig(value: unknown): TimeCueConfig {
  if (value === undefined || value === true) return DEFAULT_TIME_CUE_CONFIG;
  if (value === false) return Object.freeze({ ...DEFAULT_TIME_CUE_CONFIG, enabled: false });
  const input = cueObject(value, "retrieval.time", ["enabled", "episodes"]);
  return Object.freeze({
    enabled: flag(input.enabled, "retrieval.time.enabled", true),
    episodes: flag(input.episodes, "retrieval.time.episodes", true),
  });
}

export function resolveContextCueConfig(value: unknown): ContextCueConfig {
  if (value === undefined || value === true) return DEFAULT_CONTEXT_CUE_CONFIG;
  if (value === false) return Object.freeze({ ...DEFAULT_CONTEXT_CUE_CONFIG, enabled: false });
  const input = cueObject(value, "retrieval.context", ["enabled", "scope", "paths", "maxTerms"]);
  const maxTerms = input.maxTerms ?? DEFAULT_CONTEXT_CUE_TERMS;
  // The host's value is the cap (plan 239): the terms come from the host's own scope text and touched paths.
  if (typeof maxTerms !== "number" || !Number.isSafeInteger(maxTerms) || maxTerms < 1)
    throw new MemoryValidationError("retrieval.context.maxTerms must be a positive integer");
  return Object.freeze({
    enabled: flag(input.enabled, "retrieval.context.enabled", true),
    scope: flag(input.scope, "retrieval.context.scope", true),
    paths: flag(input.paths, "retrieval.context.paths", true),
    maxTerms,
  });
}

// --- Time cue ----------------------------------------------------------------------------------------------------

/** A half-open interval `[from, to)` as ISO timestamps; `from` absent is open to the past. */
export interface TimeInterval {
  readonly from?: string;
  readonly to: string;
}

/** What a query's time expression means: an interval now, or an episode anchor resolved at recall. */
export type QueryTimeCue =
  | { readonly kind: "interval"; readonly expression: string; readonly from: string; readonly to: string }
  | { readonly kind: "anchor"; readonly expression: string; readonly relation: "before" | "after"; readonly terms: readonly string[] };

/** The interval a recall applied, for the output line. */
export interface AppliedTimeCue extends TimeInterval {
  readonly expression: string;
  /** The episode an anchor resolved to. */
  readonly episode?: string;
}

const utc = (year: number, month: number, day = 1) => new Date(Date.UTC(year, month, day));

function startOfDay(ms: number): Date {
  const date = new Date(ms);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

/** Monday of the week holding `ms`, UTC. */
function startOfWeek(ms: number): Date {
  const date = startOfDay(ms);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date;
}

function interval(expression: string, from: Date, to: Date): QueryTimeCue | undefined {
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) return undefined;
  return { kind: "interval", expression, from: from.toISOString(), to: to.toISOString() };
}

function count(word: string): number | undefined {
  const lower = word.toLowerCase();
  if (/^\d{1,3}$/.test(lower)) return Number(lower);
  return NUMBER_WORDS[lower];
}

/** The season occurrence starting in `year`: [start, end). */
function season(name: string, year: number): [Date, Date] {
  const [month, length] = SEASONS[name]!;
  return [utc(year, month), utc(year, month + length)];
}

function parseSeason(match: RegExpMatchArray, ref: number): QueryTimeCue | undefined {
  const [expression, which, name, yearText] = match as unknown as [string, string, string, string | undefined];
  const key = name.toLowerCase();
  const refYear = new Date(ref).getUTCFullYear();
  if (yearText !== undefined) {
    const [from, to] = season(key, Number(yearText));
    return interval(expression, from, to);
  }
  // The occurrences around the reference year, newest first.
  const occurrences = [refYear, refYear - 1, refYear - 2].map((year) => season(key, year));
  const lower = which.toLowerCase();
  const pick =
    lower === "last"
      ? occurrences.find(([, to]) => to.getTime() <= ref)
      : lower === "this"
        ? (occurrences.find(([from, to]) => from.getTime() <= ref && ref < to.getTime()) ?? occurrences[0])
        : occurrences.find(([from]) => from.getTime() <= ref);
  return pick === undefined ? undefined : interval(expression, pick[0], pick[1]);
}

/** `n` units back from the reference, as that calendar day, Monday week, month or year. */
function parseAgo(match: RegExpMatchArray, ref: number): QueryTimeCue | undefined {
  const [expression, amount, unit] = match as unknown as [string, string, string];
  const n = count(amount);
  if (n === undefined || n < 1) return undefined;
  const now = new Date(ref);
  switch (unit.toLowerCase().replace(/s$/, "")) {
    case "day": {
      const from = startOfDay(ref - n * DAY);
      return interval(expression, from, new Date(from.getTime() + DAY));
    }
    case "week": {
      const from = startOfWeek(ref);
      from.setUTCDate(from.getUTCDate() - 7 * n);
      return interval(expression, from, new Date(from.getTime() + 7 * DAY));
    }
    case "month":
      return interval(expression, utc(now.getUTCFullYear(), now.getUTCMonth() - n), utc(now.getUTCFullYear(), now.getUTCMonth() - n + 1));
    case "year":
      return interval(expression, utc(now.getUTCFullYear() - n, 0), utc(now.getUTCFullYear() - n + 1, 0));
    default:
      return undefined;
  }
}

function parseRelative(match: RegExpMatchArray, ref: number): QueryTimeCue | undefined {
  const [expression, which, unit] = match as unknown as [string, string, string];
  const lower = which.toLowerCase();
  const now = new Date(ref);
  const back = lower === "last" ? 1 : 0;
  if (lower === "past") {
    const days = unit.toLowerCase() === "week" ? 7 : unit.toLowerCase() === "month" ? 30 : 365;
    return interval(expression, new Date(ref - days * DAY), new Date(ref + 1));
  }
  switch (unit.toLowerCase()) {
    case "week": {
      const from = startOfWeek(ref);
      from.setUTCDate(from.getUTCDate() - 7 * back);
      return interval(expression, from, new Date(from.getTime() + 7 * DAY));
    }
    case "month":
      return interval(
        expression,
        utc(now.getUTCFullYear(), now.getUTCMonth() - back),
        utc(now.getUTCFullYear(), now.getUTCMonth() - back + 1),
      );
    default:
      return interval(expression, utc(now.getUTCFullYear() - back, 0), utc(now.getUTCFullYear() - back + 1, 0));
  }
}

function parseMonth(match: RegExpMatchArray, ref: number): QueryTimeCue | undefined {
  const [expression, name, yearText] = match as unknown as [string, string, string | undefined];
  const month = MONTHS.indexOf(name.toLowerCase());
  const now = new Date(ref);
  const year = yearText ? Number(yearText) : now.getUTCFullYear() - (month > now.getUTCMonth() ? 1 : 0);
  return interval(expression, utc(year, month), utc(year, month + 1));
}

const MONTH_PATTERN = MONTHS.join("|");
const NUMBER_PATTERN = `\\d{1,3}|${Object.keys(NUMBER_WORDS).join("|")}`;

/** Parsers in priority order: the first expression that matches wins. */
const PARSERS: readonly { readonly pattern: RegExp; readonly parse: (match: RegExpMatchArray, ref: number) => QueryTimeCue | undefined }[] =
  [
    {
      // A date, never the date part of a timestamp (`2026-03-01T…` is no period).
      pattern: /\b(\d{4})-(\d{2})-(\d{2})\b(?![T:\d])/,
      parse: (match) => {
        const from = new Date(`${match[0]}T00:00:00.000Z`);
        return interval(match[0], from, new Date(from.getTime() + DAY));
      },
    },
    {
      pattern: /\b(today|yesterday)\b/i,
      parse: (match, ref) => {
        const from = startOfDay(ref - (match[1]!.toLowerCase() === "yesterday" ? DAY : 0));
        return interval(match[0], from, new Date(from.getTime() + DAY));
      },
    },
    { pattern: new RegExp(`\\b(${NUMBER_PATTERN}) (days?|weeks?|months?|years?) ago\\b`, "i"), parse: parseAgo },
    { pattern: /\b(last|this|past) (week|month|year)\b/i, parse: parseRelative },
    {
      pattern: /\b(last|this|in(?: the)?|during(?: the)?) (spring|summer|autumn|fall|winter)(?: (?:of )?((?:19|20)\d{2}))?\b/i,
      parse: parseSeason,
    },
    { pattern: new RegExp(`\\b(?:in|last|during) (${MONTH_PATTERN})(?: ((?:19|20)\\d{2}))?\\b`, "i"), parse: parseMonth },
    {
      pattern: /\b(?:in|during) ((?:19|20)\d{2})\b/i,
      parse: (match) => interval(match[0], utc(Number(match[1]), 0), utc(Number(match[1]) + 1, 0)),
    },
  ];

const ANCHOR = new RegExp(`\\b(before|after|since) the ((?:[\\p{L}\\p{N}][\\p{L}\\p{N}'_-]*\\s*){1,${MAX_ANCHOR_WORDS}})`, "iu");

/**
 * Parse the query's first time expression relative to `reference` (the session clock). An interval expression is
 * removed from the returned text so its words ("last", "month") do not count as topic terms; an episode anchor stays,
 * because its words name the topic. Pure, linear in the query, no store read.
 */
export function parseTimeCue(text: string, reference: string | Date | number): { readonly text: string; readonly cue?: QueryTimeCue } {
  const ref = reference instanceof Date ? reference.getTime() : typeof reference === "number" ? reference : Date.parse(reference);
  if (!Number.isFinite(ref)) return { text };
  for (const { pattern, parse } of PARSERS) {
    const match = text.match(pattern);
    if (match === null) continue;
    const cue = parse(match, ref);
    if (cue === undefined) continue;
    const stripped = text
      .replace(match[0], " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    return { text: stripped || text, cue };
  }
  const anchor = text.match(ANCHOR);
  if (anchor !== null) {
    const terms = [...analyzeLexical(anchor[2]!)];
    if (terms.length > 0)
      return {
        text,
        cue: {
          kind: "anchor",
          expression: anchor[0].trim(),
          relation: anchor[1]!.toLowerCase() === "before" ? "before" : "after",
          terms,
        },
      };
  }
  return { text };
}

/** An explicit `{ from, to }` interval as a cue (the recall option form). Rejects an empty or invalid interval. */
export function intervalCue(value: { readonly from: string; readonly to: string }, expression = "interval"): QueryTimeCue {
  const from = Date.parse(value.from);
  const to = Date.parse(value.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
    throw new MemoryValidationError("time must be a valid increasing timestamp interval");
  return { kind: "interval", expression, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

/** An episode candidate an anchor can resolve to. */
export interface AnchorEpisode {
  readonly id: string;
  readonly title: string;
  readonly startedAt: string;
  readonly endedAt: string;
  /** The candidate's relevance; the best-matching, then most relevant, episode wins. */
  readonly relevance: number;
}

/**
 * The interval a cue applies. An anchor needs an episode at least half of whose title terms (and at least one) are in
 * the anchor phrase; the best share wins, then the most shared terms, then the most relevant. "before" is open to the
 * past up to the episode's start; "after" and "since" run from its end to the reference. No match: no time term.
 */
export function resolveTimeCue(
  cue: QueryTimeCue,
  episodes: readonly AnchorEpisode[],
  reference: number,
  config: TimeCueConfig = DEFAULT_TIME_CUE_CONFIG,
): AppliedTimeCue | undefined {
  if (!config.enabled) return undefined;
  if (cue.kind === "interval") return { expression: cue.expression, from: cue.from, to: cue.to };
  if (!config.episodes) return undefined;
  const phrase = new Set(cue.terms);
  let best: { readonly episode: AnchorEpisode; readonly share: number; readonly shared: number } | undefined;
  for (const episode of episodes) {
    const title = [...analyzeLexical(episode.title)];
    const shared = title.filter((term) => phrase.has(term)).length;
    if (shared === 0 || shared * 2 < title.length) continue;
    const share = shared / title.length;
    if (
      best === undefined ||
      share > best.share ||
      (share === best.share && (shared > best.shared || (shared === best.shared && episode.relevance > best.episode.relevance)))
    )
      best = { episode, share, shared };
  }
  if (best === undefined) return undefined;
  const { episode } = best;
  if (cue.relation === "before") return { expression: cue.expression, to: episode.startedAt, episode: episode.id };
  const from = Date.parse(episode.endedAt);
  const to = Math.max(reference, from) + 1;
  return { expression: cue.expression, from: episode.endedAt, to: new Date(to).toISOString(), episode: episode.id };
}

/** The note's own time span in ms: an episode's run, its `when` cue, its `tRef`, else its ingest time. */
export function noteTimeSpan(
  metadata: Pick<MemoryNoteMetadata, "episode" | "cues" | "tRef">,
  createdAt: string,
): readonly [number, number] | undefined {
  if (metadata.episode !== undefined) {
    const from = Date.parse(metadata.episode.startedAt);
    const to = Date.parse(metadata.episode.endedAt);
    if (Number.isFinite(from)) return [from, Number.isFinite(to) ? Math.max(from, to) : from];
  }
  const when = metadata.cues?.when;
  if (when !== undefined) {
    const from = Date.parse(when.from);
    const to = when.to === undefined ? from : Date.parse(when.to);
    if (Number.isFinite(from)) return [from, Number.isFinite(to) ? Math.max(from, to) : from];
  }
  const at = Date.parse(metadata.tRef ?? createdAt);
  return Number.isFinite(at) ? [at, at] : undefined;
}

/**
 * The `time` term: 1 when the note's span overlaps the interval, else halving with every interval width (at least a
 * day, at most a year) of distance. A note with no readable time scores 0.
 */
export function timeProximity(span: readonly [number, number] | undefined, applied: TimeInterval): number {
  if (span === undefined) return 0;
  const to = Date.parse(applied.to);
  const from = applied.from === undefined ? Number.NEGATIVE_INFINITY : Date.parse(applied.from);
  const [start, end] = span;
  if (start < to && end >= from) return 1;
  const width = Math.min(365 * DAY, Math.max(DAY, Number.isFinite(from) ? to - from : DAY));
  const distance = start >= to ? start - to : from - end;
  return 2 ** (-distance / width);
}

// --- Context cue -------------------------------------------------------------------------------------------------

/**
 * The context cue's terms: touched path segments first (most specific), then the episode scope text, analyzed,
 * deduplicated, without the query's own terms (relevance already counts those), capped at `maxTerms`.
 */
export function contextCueTerms(
  input: { readonly scope?: string; readonly paths?: readonly string[]; readonly query?: readonly string[] },
  config: ContextCueConfig = DEFAULT_CONTEXT_CUE_CONFIG,
): readonly string[] {
  if (!config.enabled) return [];
  const exclude = new Set((input.query ?? []).flatMap((query) => [...analyzeLexical(query)]));
  const terms = new Set<string>();
  const add = (text: string) => {
    for (const term of analyzeLexical(text)) {
      if (terms.size >= config.maxTerms) return;
      if (!exclude.has(term)) terms.add(term);
    }
  };
  if (config.paths) for (const path of input.paths ?? []) add(path.replace(/[/\\._-]+/g, " "));
  if (config.scope && input.scope !== undefined) add(input.scope);
  return [...terms];
}

/** The `context` term: matched distinct context terms over {@link CONTEXT_CUE_SATURATION}, at most 1. */
export function contextValue(record: { readonly text: string; readonly metadata?: unknown }, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const fields = lexicalFields(record as Parameters<typeof lexicalFields>[0]);
  const noteTerms = new Set(`${fields.body} ${fields.keys} ${fields.cues}`.split(" "));
  let matched = 0;
  for (const term of terms) if (noteTerms.has(term)) matched += 1;
  return Math.min(1, matched / Math.min(terms.length, CONTEXT_CUE_SATURATION));
}
