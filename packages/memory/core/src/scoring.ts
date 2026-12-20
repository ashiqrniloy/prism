import type { JsonObject, SecretRedactor } from "@arnilo/prism";
import { MemoryValidationError } from "./errors.js";
import { LEXICAL_FIELD_NAMES } from "./lexical.js";
import { HARD_LINEAGE_EDGES } from "./lineage.js";
import type {
  LexicalFieldWeights,
  LexicalStats,
  MemoryEntryInput,
  MemoryLexicalCandidate,
  MemoryLexicalMatch,
  MemoryScope,
  MemoryVectorHit,
  RecallScoringOptions,
  VectorLexicalQuery,
  VectorStore,
} from "./types.js";
import { redactJson } from "./util.js";

// # ponytail: fixed oversample factor 4 for the re-rank candidate batch; adaptive fetch if recall quality measurably drops
export const RECALL_OVERSAMPLE = 4;

/** Midpoint importance applied to records without a stored value. */
export const NEUTRAL_IMPORTANCE = 0.5;

/** Weight vector after resolver validation and sum-normalization. */
export interface ResolvedRecallScoring {
  readonly similarity: number;
  readonly recency: number;
  readonly importance: number;
  readonly halfLifeMs: number;
  readonly recencyBasis: "created" | "accessed";
}

/** Clamp host-trusted importance into [0,1]; absent/non-finite → neutral. */
export function clampImportance(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return NEUTRAL_IMPORTANCE;
  return Math.min(1, Math.max(0, value));
}

/** Store trust boundary: importance must be a finite number when present; out-of-range clamps. */
export function normalizeImportance(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new MemoryValidationError("importance must be a finite number");
  return clampImportance(value);
}

/**
 * Host-owned importance derivation from a reflection record (e.g. a serialized
 * observational-memory reflection): runs at write time only, receives the reflection
 * after secret redaction, and its returned weight is clamped to [0,1]. No default
 * implementation ships — hosts own the heuristic (see docs for the frequency/prominence
 * recipe example); importance is never LLM-derived in the write path.
 */
export type ImportanceFromReflection = (reflection: JsonObject) => number;

/**
 * Write-time importance: an explicit `entry.importance` wins; otherwise the host hook
 * runs once over the redacted `entry.reflection`. Returns undefined (neutral at scoring)
 * when neither yields a value. Never called at recall.
 */
export function deriveEntryImportance(
  entry: Pick<MemoryEntryInput, "importance" | "reflection">,
  hook: ImportanceFromReflection | undefined,
  redactor?: SecretRedactor,
): number | undefined {
  if (entry.importance !== undefined) return normalizeImportance(entry.importance);
  if (entry.reflection === undefined || hook === undefined) return undefined;
  return normalizeImportance(hook(redactJson(entry.reflection, redactor)));
}

/**
 * Validate weights (finite, in [0,1]) and sum-normalize. Similarity keeps the remainder of 1;
 * weights overshooting 1 normalize down to similarity 0. Returns undefined when no composite
 * weight is set — recall then behaves exactly as before (unblended, unchanged ordering).
 */
export function resolveRecallScoring(options: RecallScoringOptions | undefined): ResolvedRecallScoring | undefined {
  const recencyBasis = options?.recencyBasis ?? "accessed";
  if (recencyBasis !== "created" && recencyBasis !== "accessed") {
    throw new MemoryValidationError('recencyBasis must be "created" or "accessed"');
  }
  const recencyWeight = options?.recencyWeight ?? 0;
  const importanceWeight = options?.importanceWeight ?? 0;
  if (recencyWeight === 0 && importanceWeight === 0) return undefined;
  for (const [label, value] of [
    ["recencyWeight", recencyWeight],
    ["importanceWeight", importanceWeight],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new MemoryValidationError(`${label} must be a finite number in [0,1]`);
    }
  }
  const halfLifeMs = options?.halfLifeMs;
  if (recencyWeight > 0 && (halfLifeMs === undefined || !Number.isFinite(halfLifeMs) || halfLifeMs <= 0)) {
    throw new MemoryValidationError("halfLifeMs must be a positive finite number when recencyWeight > 0");
  }
  const total = Math.max(1, recencyWeight + importanceWeight);
  return {
    similarity: 1 - (recencyWeight + importanceWeight) / total,
    recency: recencyWeight / total,
    importance: importanceWeight / total,
    halfLifeMs: halfLifeMs ?? Number.POSITIVE_INFINITY,
    recencyBasis,
  };
}

/** Exponential half-life decay from the record timestamp; 1 (neutral) when missing/ill-dated. */
export function recencyOf(createdAt: string, halfLifeMs: number, now: number): number {
  if (!Number.isFinite(halfLifeMs)) return 1;
  const ageMs = now - Date.parse(createdAt);
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1;
  return 2 ** (-ageMs / halfLifeMs);
}

/**
 * Pure composite re-rank over one candidate batch: blends similarity, recency, and importance
 * per hit and exposes the components. Tie-break matches store ordering (score desc, sequence asc, id asc).
 */
export function rerankRecallHits(
  hits: readonly MemoryVectorHit[],
  scoring: ResolvedRecallScoring,
  now: number = Date.now(),
): MemoryVectorHit[] {
  return hits
    .map((hit) => {
      // Prefer the pre-fusion similarity when present (hybrid): the fused `score` is an RRF rank.
      const similarity = hit.similarity ?? hit.score;
      const recency = recencyOf(
        scoring.recencyBasis === "accessed" ? (hit.lastAccessedAt ?? hit.createdAt) : hit.createdAt,
        scoring.halfLifeMs,
        now,
      );
      const importance = clampImportance(hit.importance);
      const score = similarity * scoring.similarity + recency * scoring.recency + importance * scoring.importance;
      return { ...hit, score, similarity, recency, importance };
    })
    .sort((a, b) => b.score - a.score || a.sequence - b.sequence || a.id.localeCompare(b.id));
}

/** BM25F saturation and length normalisation (Robertson & Zaragoza 2009). */
export const BM25F_K1 = 1.2;
export const BM25F_B = 0.75;

/** Field weights: keys (keywords, tags, context, path) 3, cues 2, body 1; tuned on the dev bench, frozen before gate M-T. */
export const DEFAULT_LEXICAL_FIELD_WEIGHTS: LexicalFieldWeights = Object.freeze({ body: 1, keys: 3, cues: 2 });

/** Validate host field weights: finite, non-negative, at least one positive. */
export function resolveLexicalFieldWeights(weights: Partial<LexicalFieldWeights> | undefined): LexicalFieldWeights {
  const resolved = { ...DEFAULT_LEXICAL_FIELD_WEIGHTS, ...(weights ?? {}) };
  for (const name of LEXICAL_FIELD_NAMES) {
    const value = resolved[name];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new MemoryValidationError(`lexical field weight ${name} must be a finite non-negative number`);
  }
  if (LEXICAL_FIELD_NAMES.every((name) => resolved[name] === 0))
    throw new MemoryValidationError("one lexical field weight must be positive");
  return Object.freeze(resolved);
}

/** Empty statistics: no records. */
export const EMPTY_LEXICAL_STATS: LexicalStats = Object.freeze({
  n: 0,
  length: Object.freeze({ body: 0, keys: 0, cues: 0 }),
  df: Object.freeze({}),
});

/** Sum the statistics of several scopes: the union collection whose IDF puts every scope's scores on one scale. */
export function mergeLexicalStats(stats: readonly LexicalStats[]): LexicalStats {
  const df: Record<string, number> = {};
  const length = { body: 0, keys: 0, cues: 0 };
  let n = 0;
  for (const one of stats) {
    n += one.n;
    for (const name of LEXICAL_FIELD_NAMES) length[name] += one.length[name];
    for (const [term, count] of Object.entries(one.df)) df[term] = (df[term] ?? 0) + count;
  }
  return { n, length, df };
}

/** BM25 IDF, never negative: `ln(1 + (n − df + 0.5) / (df + 0.5))`. */
export function lexicalIdf(n: number, df: number): number {
  return Math.max(0, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
}

/**
 * A field's length and how often each query term occurs in it, without splitting it: the field is a space-joined term
 * stream, so a term occurs where it sits between spaces (or the ends), and the length is the space count plus one.
 */
function fieldCounts(field: string, query: readonly string[]): { length: number; counts: number[] } {
  const counts = new Array<number>(query.length).fill(0);
  if (field === "") return { length: 0, counts };
  let length = 1;
  for (let at = field.indexOf(" "); at !== -1; at = field.indexOf(" ", at + 1)) length += 1;
  for (const [index, term] of query.entries()) {
    let count = 0;
    for (let at = field.indexOf(term); at !== -1; at = field.indexOf(term, at + 1)) {
      const end = at + term.length;
      if ((at === 0 || field.charCodeAt(at - 1) === 32) && (end === field.length || field.charCodeAt(end) === 32)) count += 1;
    }
    counts[index] = count;
  }
  return { length, counts };
}

/** One scored candidate before it becomes a hit: the candidate is copied only if it is returned. */
interface ScoredCandidate<T extends MemoryLexicalMatch = MemoryLexicalCandidate> {
  readonly candidate: T;
  readonly score: number;
  readonly coverage: number;
  readonly termShare: number;
  readonly distinctive: boolean;
}

/** Relevance, then sequence, then id: the order every store's lexical leg returns. */
function byLexicalRank(a: ScoredCandidate, b: ScoredCandidate): number {
  return b.score - a.score || a.candidate.sequence - b.candidate.sequence || a.candidate.id.localeCompare(b.candidate.id);
}

function toLexicalHit({ candidate, score, coverage, termShare, distinctive }: ScoredCandidate): MemoryVectorHit {
  const { fields: _fields, ...record } = candidate;
  return { ...record, score, coverage, termShare, distinctive, retrieval: "lexical" };
}

/** BM25F relevance and confidence of each candidate that matches a term, unsorted. A candidate's score depends on the statistics alone, never on the other candidates. */
function scoreCandidates<T extends MemoryLexicalMatch>(
  candidates: readonly T[],
  terms: readonly string[],
  stats: LexicalStats,
  weights: LexicalFieldWeights,
  groups: readonly (readonly string[])[] | undefined,
): ScoredCandidate<T>[] {
  const query = [...new Set(terms)];
  const idf = query.map((term) => lexicalIdf(stats.n, stats.df[term] ?? 0));
  const idfSum = idf.reduce((sum, value) => sum + value, 0);
  const bound = idfSum * (BM25F_K1 + 1);
  // Confidence groups: each term alone, or the caller's synonym groups restricted to the query's terms.
  const position = new Map(query.map((term, index) => [term, index]));
  const confidenceGroups = (groups ?? query.map((term) => [term]))
    .map((group) => group.filter((term) => position.has(term)))
    .filter((group) => group.length > 0)
    .map((group) => {
      const members = group.flatMap((term) => position.get(term) ?? []);
      return { members, weight: idf[members[0] ?? -1] ?? 0 };
    });
  const groupWeight = confidenceGroups.reduce((sum, group) => sum + group.weight, 0);
  // The most distinctive groups: the highest IDF weight (a term the store never saw has the highest of all).
  const topWeight = confidenceGroups.reduce((top, group) => Math.max(top, group.weight), 0);
  const distinctiveGroups = confidenceGroups.filter((group) => group.weight >= topWeight - 1e-12);
  const mean = Object.fromEntries(LEXICAL_FIELD_NAMES.map((name) => [name, stats.n > 0 ? stats.length[name] / stats.n : 0])) as Record<
    (typeof LEXICAL_FIELD_NAMES)[number],
    number
  >;
  const scored: ScoredCandidate<T>[] = [];
  for (const candidate of candidates) {
    const fields = LEXICAL_FIELD_NAMES.map((name) => {
      const { length, counts } = fieldCounts(candidate.fields[name], query);
      const norm = mean[name] > 0 ? 1 - BM25F_B + (BM25F_B * length) / mean[name] : 1;
      return { name, counts, norm };
    });
    let relevance = 0;
    const hit = new Array<boolean>(query.length).fill(false);
    for (const index of query.keys()) {
      let tf = 0;
      for (const field of fields) {
        const count = field.counts[index] ?? 0;
        if (count > 0) tf += (weights[field.name] * count) / field.norm;
      }
      if (tf <= 0) continue;
      hit[index] = true;
      relevance += ((idf[index] ?? 0) * tf * (BM25F_K1 + 1)) / (BM25F_K1 + tf);
    }
    if (!hit.includes(true)) continue;
    const matchedGroups = confidenceGroups.filter((group) => group.members.some((member) => hit[member]));
    const matchedWeight = matchedGroups.reduce((sum, group) => sum + group.weight, 0);
    const termShare = confidenceGroups.length > 0 ? matchedGroups.length / confidenceGroups.length : 0;
    scored.push({
      candidate,
      score: bound > 0 ? relevance / bound : 0,
      coverage: groupWeight > 0 ? matchedWeight / groupWeight : termShare,
      termShare,
      distinctive: distinctiveGroups.some((group) => group.members.some((member) => hit[member])),
    });
  }
  return scored;
}

/**
 * The one lexical scorer (I14): BM25F over the three fields with IDF from `stats`. Each hit gets `score` = BM25F
 * relevance divided by the query's saturation bound Σ idf·(k1+1), in [0,1), `coverage` = confidence, the
 * IDF-weighted share of query terms matched, and `termShare` = the unweighted share, which recall floors read (an
 * IDF weight depends on the store, so a fixed floor on it moves with store size). Order and confidence come from the
 * same terms; a candidate matching no term is dropped. Sorted by relevance, then sequence, then id: every store ranks
 * identically.
 */
export function scoreLexical(
  candidates: readonly MemoryLexicalCandidate[],
  terms: readonly string[],
  stats: LexicalStats,
  weights: LexicalFieldWeights = DEFAULT_LEXICAL_FIELD_WEIGHTS,
  groups?: readonly (readonly string[])[],
): MemoryVectorHit[] {
  return scoreCandidates(candidates, terms, stats, weights, groups).sort(byLexicalRank).map(toLexicalHit);
}

/** A ranked lexical query: the store matches and counts, `scoreLexical` ranks, the top `topK` are kept. */
export interface RankedLexicalQuery extends Omit<VectorLexicalQuery, "terms"> {
  readonly terms: Iterable<string>;
  readonly topK: number;
  /** Merged statistics of every active scope; absent reads this scope's own. */
  readonly stats?: LexicalStats;
  readonly weights?: LexicalFieldWeights;
  /** Confidence synonym groups (`RecallOptions.lexicalGroups`). */
  readonly groups?: readonly (readonly string[])[];
}

/**
 * The first fetch leaves a query's lowest-IDF terms out when together they hold less than this share of the score
 * range. Tuned on the retrieval bench's parity set and the LoCoMo development questions; it changes cost, never results.
 */
const FIRST_FETCH_REST_SHARE = 0.25;
/** Relative float margin on the bound comparison, far above summation error. */
const BOUND_MARGIN = 1e-9;

/** A lexical query without its terms: each fetch names its own. */
type LexicalScopeQuery = Omit<VectorLexicalQuery, "terms">;

/** How a lexical leg reads: what one fetch returns, and the exact visible top `topK` of what was scored. */
interface LexicalReader<T extends MemoryLexicalMatch> {
  fetch(terms: readonly string[]): Promise<readonly T[]>;
  top(scored: readonly ScoredCandidate<T>[]): Promise<ScoredCandidate[]>;
}

/** Today's read: whole visible candidates from `lexicalQuery`, ranked and cut. */
function fullReader(store: VectorStore, match: LexicalScopeQuery, topK: number): LexicalReader<MemoryLexicalCandidate> {
  return {
    fetch: (terms) => store.lexicalQuery!({ ...match, terms }),
    top: async (scored) => [...scored].sort(byLexicalRank).slice(0, topK),
  };
}

/**
 * The slim read (plan 219.3 Task 9): `lexicalMatch` returns ids and fields, and only the records that can reach the top
 * `topK` are read whole, by id, through `lexicalQuery`, which applies generation, invalidation and access. Slim rows are
 * walked by score; a hidden record is skipped, and the walk stops once `topK` visible records are held and the next score
 * is below the `topK`-th, so every tie at the cut is read and the sequence order is exact. The result equals the full read's.
 */
function slimReader(
  store: VectorStore,
  match: LexicalScopeQuery,
  terms: readonly string[],
  topK: number,
): LexicalReader<MemoryLexicalMatch> {
  const records = new Map<string, MemoryLexicalCandidate | null>();
  const allowed = match.ids === undefined ? undefined : new Set(match.ids);
  const read = async (ids: readonly string[]): Promise<void> => {
    for (const record of await store.lexicalQuery!({ ...match, terms, ids, skipMatch: true })) records.set(record.id, record);
    for (const id of ids) if (!records.has(id)) records.set(id, null);
  };
  return {
    fetch: (fetched) => store.lexicalMatch!({ ...match, terms: fetched }),
    async top(scored) {
      const order = [...scored].sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id));
      const held: ScoredCandidate[] = [];
      for (let index = 0; index < order.length; ) {
        const next = order[index]!;
        if (held.length >= topK && next.score < held[topK - 1]!.score) break;
        if (!records.has(next.candidate.id)) {
          const batch: string[] = [];
          const size = Math.min(HARD_LINEAGE_EDGES, Math.max(8, topK - held.length));
          for (let at = index; at < order.length && batch.length < size; at += 1) {
            const id = order[at]!.candidate.id;
            if (!records.has(id) && (allowed === undefined || allowed.has(id))) batch.push(id);
          }
          if (batch.length > 0) await read(batch);
          if (!records.has(next.candidate.id)) records.set(next.candidate.id, null);
        }
        const record = records.get(next.candidate.id);
        if (record) held.push({ ...next, candidate: record });
        index += 1;
      }
      return held.sort(byLexicalRank).slice(0, topK);
    },
  };
}

/**
 * Match, count and score one scope's lexical leg. Empty when the store has no lexical leg or the query no terms.
 *
 * The result is the top `topK` of every record holding any term, but not every such record is fetched. One term adds
 * less than `idf / Σ idf` to a score, so a record holding only the terms left out of a fetch scores below their summed
 * share. The highest-IDF terms are fetched first; when the `topK`-th score already beats the share of the rest, the
 * rest cannot change the top `topK`. Otherwise one more fetch adds just the terms that score still allows. A query
 * that asks for a denial report is fetched whole: the report covers every matching record. A store with `lexicalMatch`
 * is read slim, and only the records that can be returned are decoded (plan 219.3 Task 9).
 */
export async function queryLexical(store: VectorStore, query: RankedLexicalQuery): Promise<MemoryVectorHit[]> {
  const { topK, stats, weights = DEFAULT_LEXICAL_FIELD_WEIGHTS, groups, terms: input, ...match } = query;
  const terms = [...new Set(input)];
  if (!store.lexicalQuery || !store.lexicalStats || terms.length === 0 || topK < 1) return [];
  return store.lexicalMatch && match.onDeniedSources === undefined
    ? rankLexical(store, match, terms, topK, stats, weights, groups, slimReader(store, match, terms, topK))
    : rankLexical(store, match, terms, topK, stats, weights, groups, fullReader(store, match, topK));
}

async function rankLexical<T extends MemoryLexicalMatch>(
  store: VectorStore,
  match: LexicalScopeQuery,
  terms: readonly string[],
  topK: number,
  stats: LexicalStats | undefined,
  weights: LexicalFieldWeights,
  groups: readonly (readonly string[])[] | undefined,
  reader: LexicalReader<T>,
): Promise<MemoryVectorHit[]> {
  const scope: Required<MemoryScope> = { tenantId: match.tenantId, resourceId: match.resourceId, threadId: match.threadId };
  const readStats = (): LexicalStats | Promise<LexicalStats> =>
    stats ?? store.lexicalStats!(scope, terms, match.signal === undefined ? {} : { signal: match.signal });
  const hits = (top: ScoredCandidate[]): MemoryVectorHit[] => top.map(toLexicalHit);

  if (terms.length === 1 || match.onDeniedSources !== undefined) {
    const candidates = await reader.fetch(terms);
    if (candidates.length === 0) return [];
    return hits(await reader.top(scoreCandidates(candidates, terms, await readStats(), weights, groups)));
  }

  const collection = await readStats();
  const ranked = terms
    .map((term) => ({ term, idf: lexicalIdf(collection.n, collection.df[term] ?? 0), df: collection.df[term] ?? 0 }))
    .sort((a, b) => b.idf - a.idf);
  const idfSum = ranked.reduce((sum, term) => sum + term.idf, 0);
  // restShare[k]: the share of the score range held by every term after the first k.
  const restShare = new Array<number>(ranked.length + 1).fill(0);
  if (idfSum > 0) for (let k = ranked.length - 1; k >= 0; k -= 1) restShare[k] = (restShare[k + 1] ?? 0) + (ranked[k]?.idf ?? 0) / idfSum;
  /** The fewest leading terms, at least `from`, whose rest holds less than `limit`; every term when none does. */
  const leading = (from: number, limit: number): number => {
    if (idfSum > 0) for (let k = from; k < ranked.length; k += 1) if ((restShare[k] ?? 0) * (1 + BOUND_MARGIN) < limit) return k;
    return ranked.length;
  };
  const fetch = (from: number, to: number): Promise<readonly T[]> => reader.fetch(ranked.slice(from, to).map((term) => term.term));

  let first = leading(1, FIRST_FETCH_REST_SHARE);
  // Fewer matching records than `topK` can never settle the top `topK`: widen until the terms can hold that many.
  for (let held = ranked.slice(0, first).reduce((sum, term) => sum + term.df, 0); first < ranked.length && held < topK; first += 1)
    held += ranked[first]?.df ?? 0;
  const candidates = await fetch(0, first);
  const scored = scoreCandidates(candidates, terms, collection, weights, groups);
  const best = await reader.top(scored);
  if (first === ranked.length) return hits(best);
  // The floor is the `topK`-th visible score: a hidden record never raises it.
  const floor = best.length >= topK ? (best[topK - 1]?.score ?? 0) : 0;
  if ((restShare[first] ?? 0) * (1 + BOUND_MARGIN) < floor) return hits(best);
  // The floor only rises as records are added, so the terms it rules out now stay ruled out.
  const wider = floor > 0 ? leading(first + 1, floor) : ranked.length;
  const seen = new Set(candidates.map((candidate) => candidate.id));
  const added = (await fetch(first, wider)).filter((candidate) => !seen.has(candidate.id));
  return hits(await reader.top([...scored, ...scoreCandidates(added, terms, collection, weights, groups)]));
}
