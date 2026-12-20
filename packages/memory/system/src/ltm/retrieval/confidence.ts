/**
 * Metamemory: calibrated confidence and partial results (plan 219.1 Task 8, design §5.11 stage 8).
 *
 * A recall states what it knows about its own result, the feeling of knowing (Nelson & Narens 1990; Koriat 1993):
 *
 * - `answer`: the best lexical match clears {@link MetamemoryConfig.answer}, and the routes agree on the top hit;
 * - `partial`: the best match clears {@link MetamemoryConfig.partial} only, or the routes disagree, or no match holds
 *   the query's most distinctive (highest-IDF) term ({@link missesDistinctive}). The hits are shown
 *   with the matched and missing query terms and up to three cue terms to try, so the agent rephrases rather than
 *   concludes;
 * - `none`: nothing clears `partial`. Nothing is shown, and the line names the scopes searched and the archive state.
 *
 * Confidence is the IDF-weighted lexical confidence of Task 3 (`coverage`), read from the lexical hits only: a neighbour
 * the association index brought in and a predecessor `history` read by id carry no match, so neither lifts `answer`.
 * The routes are the lexical rank (the hit ranked first is the most relevant match), the association index and the time
 * cue; a cue route that is active this recall agrees when its own pick (the matched hit its term favours most) is the top
 * hit. The two thresholds are fitted once
 * on the development abstention set ({@link fitConfidenceThresholds}) and frozen in memory-model-criteria.json.
 *
 * Everything here is pure: no store query and no model call.
 */
import { analyzeLexical, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import type { MemoryNoteHit } from "../types.js";
import type { ActivationTerm } from "./activation.js";

export type RecallConfidence = "answer" | "partial" | "none";

export interface MetamemoryConfig {
  /**
   * Off (the `RT-meta` leave-one-out): no `partial` outcome and no suggested terms. A result is `answer` at or above
   * `partial`, else `none`.
   */
  readonly enabled: boolean;
  /** Best lexical confidence at or above which, with every route agreeing, a result is an `answer`. */
  readonly answer: number;
  /** Best lexical confidence below which a result is `none`: nothing is shown and the archive is searched. */
  readonly partial: number;
}

export type MetamemoryConfigInput = boolean | { readonly enabled?: boolean; readonly answer?: number; readonly partial?: number };

/**
 * The thresholds fitted on the development abstention set (plan 219.1 Task 8, memory-model-criteria.json
 * `retrievalSets.thresholds`): `partial` by maximum F1 of answerable versus unanswerable with a false abstention
 * weighted ×2, `answer` by maximum F1 of an `answer` outcome on answerable items.
 */
export const DEFAULT_CONFIDENCE_ANSWER = 0.2779;
export const DEFAULT_CONFIDENCE_PARTIAL = 0.0006;
/** Cue terms a partial result suggests at most. */
export const MAX_SUGGESTED_TERMS = 3;
/** Top hits whose cue terms a partial result reads. */
const SUGGESTION_HITS = 3;

export const DEFAULT_METAMEMORY_CONFIG: MetamemoryConfig = Object.freeze({
  enabled: true,
  answer: DEFAULT_CONFIDENCE_ANSWER,
  partial: DEFAULT_CONFIDENCE_PARTIAL,
});

function threshold(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
    throw new MemoryValidationError(`${label} must be a number in [0,1]`);
  return value;
}

/** `ltm.retrieval.metamemory`: a boolean or `{ enabled, answer, partial }`, with `partial` at most `answer`. */
export function resolveMetamemoryConfig(value: unknown): MetamemoryConfig {
  if (value === undefined || value === true) return DEFAULT_METAMEMORY_CONFIG;
  if (value === false) return Object.freeze({ ...DEFAULT_METAMEMORY_CONFIG, enabled: false });
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MemoryValidationError("retrieval.metamemory must be a boolean or an object");
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !["enabled", "answer", "partial"].includes(key));
  if (unknown.length) throw new MemoryValidationError(`retrieval.metamemory has unknown field ${unknown.join(", ")}`);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new MemoryValidationError("retrieval.metamemory.enabled must be a boolean");
  const answer = threshold(input.answer, "retrieval.metamemory.answer", DEFAULT_CONFIDENCE_ANSWER);
  const partial = threshold(input.partial, "retrieval.metamemory.partial", DEFAULT_CONFIDENCE_PARTIAL);
  if (partial > answer) throw new MemoryValidationError("retrieval.metamemory.partial must not exceed retrieval.metamemory.answer");
  return Object.freeze({ enabled: input.enabled !== false, answer, partial });
}

/** One ranked candidate as confidence reads it. */
export interface ConfidenceCandidate {
  readonly id: string;
  /** IDF-weighted lexical confidence (or vector similarity); absent on a note no query term matched. */
  readonly confidence?: number;
  /** The activation it ranked by. */
  readonly activation: number;
  /** Relevance before any prior (the lexical route's own rank); absent, the lexical confidence stands in. */
  readonly relevance?: number;
  /** True for a neighbour the association index brought in: never a match. */
  readonly link?: boolean;
  /** Whether the candidate holds the query's most distinctive (highest-IDF) term; absent when unknown (vector hits). */
  readonly distinctive?: boolean;
  readonly terms?: Readonly<Partial<Record<ActivationTerm, number>>>;
}

/** Whether each route agrees on the top hit; a cue route is present only when it was active this recall. */
export interface RouteAgreement {
  readonly lexical: boolean;
  readonly association?: boolean;
  readonly time?: boolean;
}

export interface ConfidenceReading {
  readonly outcome: RecallConfidence;
  /** The best lexical confidence among the candidates, in [0,1]. */
  readonly score: number;
  /** The candidate ranked first by activation. */
  readonly top?: string;
  readonly agreement: RouteAgreement;
}

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
const matched = (candidate: ConfidenceCandidate): boolean =>
  candidate.link !== true && candidate.confidence !== undefined && Number.isFinite(candidate.confidence);

/** The best lexical confidence and the routes' agreement on the top hit, before any threshold. */
export function readRoutes(candidates: readonly ConfidenceCandidate[]): Omit<ConfidenceReading, "outcome"> {
  let score = 0;
  for (const candidate of candidates) if (matched(candidate)) score = Math.max(score, clamp01(candidate.confidence!));
  // The first of equal activations keeps its rank: the caller's order is the ranking's.
  let top: ConfidenceCandidate | undefined;
  for (const candidate of candidates) if (top === undefined || candidate.activation > top.activation) top = candidate;
  if (top === undefined) return { score: 0, agreement: { lexical: false } };
  // The lexical route agrees when its own best (by relevance, before any prior) is the top hit.
  const relevance = (candidate: ConfidenceCandidate): number => candidate.relevance ?? clamp01(candidate.confidence!);
  let best = -1;
  for (const candidate of candidates) if (matched(candidate)) best = Math.max(best, relevance(candidate));
  const lexical = matched(top) && relevance(top) >= best - 1e-9;
  const routeActive = (term: ActivationTerm): boolean => candidates.some((candidate) => (candidate.terms?.[term] ?? 0) > 0);
  // A cue route's own pick is the matched hit its term favours most; it agrees when the top hit is that pick (or ties it).
  const supports = (term: ActivationTerm): boolean => {
    let pick = 0;
    for (const candidate of candidates) if (matched(candidate)) pick = Math.max(pick, candidate.terms?.[term] ?? 0);
    return (top.terms?.[term] ?? 0) >= pick - 1e-9;
  };
  return {
    score,
    top: top.id,
    agreement: {
      lexical,
      ...(routeActive("association") ? { association: supports("association") } : {}),
      ...(routeActive("time") ? { time: supports("time") } : {}),
    },
  };
}

/**
 * Whether the routes active this recall agree on the top hit: a majority of them, a tie going to the lexical rank. The
 * cue routes are priors spread from or added to the lexical match, so one of them alone never overturns it; the
 * association index and the time cue together do.
 */
export function routesAgree(agreement: RouteAgreement): boolean {
  const votes = [agreement.lexical, agreement.association, agreement.time].filter((vote): vote is boolean => vote !== undefined);
  const yes = votes.filter(Boolean).length;
  const no = votes.length - yes;
  return yes === no ? agreement.lexical : yes > no;
}

/** The outcome of a routes reading under the thresholds. */
export function confidenceOutcome(score: number, agree: boolean, config: MetamemoryConfig = DEFAULT_METAMEMORY_CONFIG): RecallConfidence {
  if (score < config.partial) return "none";
  if (!config.enabled) return "answer";
  return score >= config.answer && agree ? "answer" : "partial";
}

/** Confidence of one recall over its ranked candidates (archived ones included, association neighbours ignored). */
export function readConfidence(
  candidates: readonly ConfidenceCandidate[],
  config: MetamemoryConfig = DEFAULT_METAMEMORY_CONFIG,
): ConfidenceReading {
  const routes = readRoutes(candidates);
  const outcome = confidenceOutcome(routes.score, routesAgree(routes.agreement), config);
  // A query whose most distinctive term no match holds asks about something the store may not know: the best match
  // shares only the query's commoner words, so it is shown as partial, with the missing terms named (gate M-4.1:
  // "Word2Vec NLTK Gensim preprocessing" read as an answer from notes about OCR preprocessing).
  return { ...routes, outcome: outcome === "answer" && config.enabled && missesDistinctive(candidates) ? "partial" : outcome };
}

/** True when the matches report the distinctive term and none of them holds it. */
function missesDistinctive(candidates: readonly ConfidenceCandidate[]): boolean {
  const reported = candidates.filter((candidate) => matched(candidate) && candidate.distinctive !== undefined);
  return reported.length > 0 && reported.every((candidate) => candidate.distinctive === false);
}

/** The better of two outcomes: several queries' recalls are one result, as confident as its best query. */
export function bestConfidence(outcomes: readonly RecallConfidence[]): RecallConfidence {
  return outcomes.includes("answer") ? "answer" : outcomes.includes("partial") ? "partial" : "none";
}

/**
 * Up to {@link MAX_SUGGESTED_TERMS} cue terms to try: the entities and participants the top hits' writers named (the
 * nodes adjacent to them in the association index), then their keywords, most shared first, in the writer's spelling.
 * A term whose analyzed words are all in the query is skipped. The hits are ones the recall already returned, so each
 * term comes from a note the caller may read.
 */
export function suggestCueTerms(
  hits: readonly Pick<MemoryNoteHit, "cues" | "keywords">[],
  queryTerms: ReadonlySet<string>,
  max: number = MAX_SUGGESTED_TERMS,
): string[] {
  const counts = new Map<string, { term: string; count: number; order: number }>();
  let order = 0;
  for (const hit of hits.slice(0, SUGGESTION_HITS)) {
    const seen = new Set<string>();
    for (const term of [...(hit.cues?.entities ?? []), ...(hit.cues?.participants ?? []), ...(hit.keywords ?? [])]) {
      const words = [...analyzeLexical(term)].sort();
      if (words.length === 0 || words.every((word) => queryTerms.has(word))) continue;
      const key = words.join(" ");
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key);
      if (entry === undefined) counts.set(key, { term: term.trim(), count: 1, order: order++ });
      else entry.count += 1;
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.order - b.order)
    .slice(0, max)
    .map((entry) => entry.term);
}

/** One development row of the threshold fit: answerable or not, its confidence and whether the routes agreed. */
export interface ConfidenceFitRow {
  readonly answerable: boolean;
  readonly score: number;
  readonly agree: boolean;
}

export interface ConfidenceFit {
  readonly answer: number;
  readonly partial: number;
  /** Weighted F1 of shown (`partial` or `answer`) versus unanswerable at `partial`. */
  readonly partialF1: number;
  /** F1 of `answer` on answerable items at `answer`. */
  readonly answerF1: number;
}

/** F1 with false negatives weighted: `2TP / (2TP + FP + w·FN)`. */
function weightedF1(rows: readonly ConfidenceFitRow[], positive: (row: ConfidenceFitRow) => boolean, weight: number): number {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const row of rows) {
    const predicted = positive(row);
    if (predicted && row.answerable) tp += 1;
    else if (predicted) fp += 1;
    else if (row.answerable) fn += 1;
  }
  return tp === 0 ? 0 : (2 * tp) / (2 * tp + fp + weight * fn);
}

/**
 * The cut points between the distinct scores (and 0), each rounded to 4 decimals, so a frozen threshold keeps every
 * row on the side it was fitted on.
 */
function cutPoints(scores: readonly number[], floor: number): number[] {
  const distinct = [...new Set(scores.map(clamp01))].sort((a, b) => a - b);
  const cuts = new Set<number>([floor]);
  for (let index = 0; index < distinct.length; index += 1) {
    const value = distinct[index]!;
    const below = index === 0 ? floor : distinct[index - 1]!;
    if (value <= floor) continue;
    cuts.add(Math.round(((Math.max(below, floor) + value) / 2) * 10_000) / 10_000);
  }
  return [...cuts].sort((a, b) => a - b);
}

/**
 * The threshold fit (memory-model-criteria.json `retrievalSets.thresholdFit`). `partial` maximises F1 of answerable
 * versus unanswerable where a row is shown when its score clears it, with a false abstention weighted
 * `falseAbstentionWeight` (2); `answer`, at or above `partial`, maximises F1 of an `answer` outcome (the score clears it
 * and the routes agree) on answerable items, unweighted because a `partial` row is still shown. Ties keep the lower
 * threshold. Deterministic: the same rows give the same thresholds.
 */
export function fitConfidenceThresholds(rows: readonly ConfidenceFitRow[], falseAbstentionWeight = 2): ConfidenceFit {
  if (!rows.some((row) => row.answerable) || !rows.some((row) => !row.answerable))
    throw new MemoryValidationError("the threshold fit needs answerable and unanswerable rows");
  const scores = rows.map((row) => row.score);
  let partial = 0;
  let partialF1 = -1;
  for (const cut of cutPoints(scores, 0)) {
    const f1 = weightedF1(rows, (row) => row.score >= cut, falseAbstentionWeight);
    if (f1 > partialF1 + 1e-12) [partial, partialF1] = [cut, f1];
  }
  let answer = partial;
  let answerF1 = -1;
  for (const cut of cutPoints(scores, partial)) {
    const f1 = weightedF1(rows, (row) => row.score >= cut && row.agree, 1);
    if (f1 > answerF1 + 1e-12) [answer, answerF1] = [cut, f1];
  }
  const round = (value: number): number => Math.round(value * 10_000) / 10_000;
  return { answer, partial, partialF1: round(partialF1), answerF1: round(answerF1) };
}
