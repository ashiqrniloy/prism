/**
 * Plan 219.3 Task 2: the dense leg's offline screen, as pure functions. The rules are pre-registered in
 * memory-model-criteria.json (`denseLeg`, amendment 22) before any reading, and {@link SCREEN_RULES} must equal them
 * (memory-model-criteria.test.mjs). Nothing here is product code: the fusions are harness-level, over the recall
 * tool's lexical window (RT) and an exact dense window over the same store's notes.
 */
import { createHash } from "node:crypto";
import { selectWithScopeReserve } from "../../../packages/memory/system/src/ltm/scope/recall.ts";
import { estimateNoteTokens, parseMemoryNoteMetadata } from "../../../packages/memory/system/src/ltm/types.ts";

/** The rules the criteria freeze (`denseLeg.screen`); the harness reads only these values. */
export const SCREEN_RULES = Object.freeze({
  lexicalWindow: 128,
  denseWindow: 128,
  rankingDepth: 32,
  hitDepth: 5,
  budgetTokens: 1200,
  convexGrid: Object.freeze([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]),
  mapPercentiles: Object.freeze([0.05, 0.95]),
  nonInferiorPoints: 2,
  signTestAlpha: 0.05,
  lexicalCaps: Object.freeze([256, 512, 1024]),
});

/** Fusions the screen may select (D7): `max` and the convex combination whose weight the fit split picks. */
export const DENSE_SCREEN_FUSIONS = Object.freeze(["max", "convex"]);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * The fit/read split of the original-question sets: a row whose id's sha256 starts with an even hex digit is fitted
 * on, the rest are read. Nothing is fitted on a set it is read on.
 */
export function splitOf(id) {
  return Number.parseInt(sha256(String(id))[0], 16) % 2 === 0 ? "fit" : "read";
}

/**
 * The text a note is embedded from: the product's `embeddingKey` (`ltm/memory.ts`), text, keywords, tags and context
 * joined by newlines. The bench's notes carry no secret, so the redactor is the identity here.
 */
export function denseText(record) {
  const note = parseMemoryNoteMetadata(record.metadata);
  return [record.text, ...(note?.keywords ?? []), ...(note?.tags ?? []), note?.context ?? ""].filter(Boolean).join("\n");
}

/** A note as the screen ranks it: id, embedding text, token estimate, scope level. */
export function screenNote(record, level = record.resourceId) {
  return { id: record.id, text: denseText(record), tokens: estimateNoteTokens(record.text), level };
}

// --- the similarity map and the fusions ------------------------------------------------------------------------------

const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))] : 0);

/**
 * The monotone similarity map, fitted once per embedder on the fit split: `c0` and `c1` are the 5th and 95th
 * percentiles of every dense-window cosine of the fit split's queries.
 */
export function fitSimilarityMap(cosines) {
  const sorted = Float64Array.from(cosines).sort();
  const [low, high] = SCREEN_RULES.mapPercentiles;
  const c0 = quantile(sorted, low);
  const c1 = quantile(sorted, high);
  if (!(c1 > c0)) throw new Error("DenseScreen: the similarity map needs a spread of fit cosines");
  return { c0: round6(c0), c1: round6(c1), n: sorted.length };
}

/** `m(c) = clamp((c - c0) / (c1 - c0), 0, 1)`. */
export function mapSimilarity(cosine, map) {
  return Math.min(1, Math.max(0, (cosine - map.c0) / (map.c1 - map.c0)));
}

/** One fused score from a lexical relevance (on [0,1]) and a mapped similarity. */
export function fuseScore(fusion, relevance, similarity, alpha) {
  if (fusion === "max") return Math.max(relevance, similarity);
  if (fusion === "convex") return alpha * relevance + (1 - alpha) * similarity;
  if (fusion === "dense-only") return similarity;
  throw new Error(`DenseScreen: unknown fusion ${fusion}`);
}

/**
 * Rank the union of the two windows. `lexical` is RT's window in its own order, each `{ id, relevance }`; `dense` is
 * `{ id, cosine }`. A candidate from one route reads 0 on the other. Order: fused score, then lexical rank (a dense-only
 * candidate after every lexical one), then id.
 */
export function fuseRanking({ lexical, dense, map, fusion, alpha }) {
  // The diagnostic arm: the dense window alone, in its own order.
  if (fusion === "dense-only") return dense.map((hit) => hit.id);
  const rows = new Map();
  for (const [index, hit] of lexical.entries())
    rows.set(hit.id, { id: hit.id, relevance: clamp01(hit.relevance ?? 0), similarity: 0, rank: index });
  for (const hit of dense) {
    const similarity = mapSimilarity(hit.cosine, map);
    const row = rows.get(hit.id);
    if (row) row.similarity = similarity;
    else rows.set(hit.id, { id: hit.id, relevance: 0, similarity, rank: Number.POSITIVE_INFINITY });
  }
  return [...rows.values()]
    .map((row) => ({ ...row, score: fuseScore(fusion, row.relevance, row.similarity, alpha) }))
    .sort((a, b) => b.score - a.score || a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row) => row.id);
}

/** The exact dense window: every note's cosine to the query, highest first, ties by id; the top `limit`. */
export function denseWindow(queryVector, notes, vectors, limit = SCREEN_RULES.denseWindow, cosine) {
  const rows = notes.map((note, index) => ({ id: note.id, cosine: cosine(queryVector, vectors[index]) }));
  rows.sort((a, b) => b.cosine - a.cosine || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows.slice(0, limit);
}

// --- metrics -----------------------------------------------------------------------------------------------------------

/**
 * Ranking-level T1/T2/T5 for one ranked id list, the same way for every arm: hit@5 and candidate recall@32 on the
 * ranking, and the notes a 1,200-token budget shows (`selectWithScopeReserve`, the recall budget rule) from its first
 * 32. `notesById` gives tokens and level; `roundsOf` maps a note to its gold units.
 */
export function rankingRow({ ranked, gold, notesById, roundsOf = (id) => [id] }) {
  const units = (ids) => new Set(ids.flatMap((id) => roundsOf(id)));
  const top = ranked.slice(0, SCREEN_RULES.rankingDepth);
  const shownIds = selectWithScopeReserve(top, {
    budget: SCREEN_RULES.budgetTokens,
    tokens: (id) => notesById.get(id)?.tokens ?? 0,
    level: (id) => notesById.get(id)?.level ?? "",
  });
  const candidate = units(top);
  const hit = units(ranked.slice(0, SCREEN_RULES.hitDepth));
  const shown = units(shownIds);
  const goldIds = [...gold];
  const selected = goldIds.filter((id) => shown.has(id)).length;
  return {
    gold: goldIds.length,
    hit5: goldIds.some((id) => hit.has(id)),
    candidateHit: goldIds.some((id) => candidate.has(id)),
    shownCoverage: goldIds.length ? selected / goldIds.length : 0,
    allRequired: goldIds.length > 0 && selected === goldIds.length,
  };
}

/** Shares over rows with gold, in points (x100), for the four D2 metrics. */
export function pointsOf(rows) {
  const scored = rows.filter((row) => row.gold > 0);
  const share = (pick) => (scored.length ? round4((100 * scored.filter(pick).length) / scored.length) : null);
  return {
    n: scored.length,
    hit5: share((row) => row.hit5),
    candidateRecall32: share((row) => row.candidateHit),
    shownCoverage: scored.length ? round4((100 * scored.reduce((sum, row) => sum + row.shownCoverage, 0)) / scored.length) : null,
    allRequired: share((row) => row.allRequired),
  };
}

export const D2_METRICS = Object.freeze(["hit5", "candidateRecall32", "shownCoverage", "allRequired"]);

/** Exact two-sided sign test on `b` candidate-only and `c` comparator-only discordant pairs. */
export function signTest(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += binomial(n, i);
  return Math.min(1, (2 * tail) / 2 ** n);
}

function binomial(n, k) {
  let value = 1;
  for (let i = 1; i <= k; i += 1) value = (value * (n - k + i)) / i;
  return value;
}

/** Paired discordance on a boolean metric between two arms' rows (same ids, same order). */
export function discordance(candidateRows, comparatorRows, pick = (row) => row.hit5) {
  let candidateOnly = 0;
  let comparatorOnly = 0;
  candidateRows.forEach((row, index) => {
    const a = pick(row);
    const b = pick(comparatorRows[index]);
    if (a && !b) candidateOnly += 1;
    if (b && !a) comparatorOnly += 1;
  });
  return { candidateOnly, comparatorOnly, p: round6(signTest(candidateOnly, comparatorOnly)) };
}

/**
 * The convex weight the fit split selects: the highest pooled hit@5 over the fit rows, then candidate recall@32, then
 * the larger weight (more lexical). `rowsByAlpha` maps each grid weight to the fit rows' ranking rows.
 */
export function fitConvexAlpha(rowsByAlpha) {
  let best = null;
  for (const alpha of SCREEN_RULES.convexGrid) {
    const points = pointsOf(rowsByAlpha.get(alpha) ?? []);
    const key = [points.hit5 ?? -1, points.candidateRecall32 ?? -1, alpha];
    if (
      !best ||
      key[0] > best.key[0] ||
      (key[0] === best.key[0] && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])))
    )
      best = { alpha, key, points };
  }
  return { alpha: best.alpha, fitPoints: best.points };
}

/**
 * The registered screen rule. For each embedder and fusion: the paraphrase set's hit@5 is a paired gain over RT (more
 * candidate-only than RT-only discordant pairs, exact sign test p < 0.05), and on the read half of every D2 set each
 * metric's point estimate is at most 2 points below RT. The screen passes when one embedder/fusion pair passes both.
 */
export function screenVerdict(cells) {
  const evaluated = cells.map((cell) => {
    const { candidateOnly, comparatorOnly, p } = cell.paraphrase;
    const gain = candidateOnly > comparatorOnly && p < SCREEN_RULES.signTestAlpha;
    const regressions = [];
    for (const [set, delta] of Object.entries(cell.d2Read))
      for (const metric of D2_METRICS)
        if (delta[metric] === null || delta[metric] < -SCREEN_RULES.nonInferiorPoints) regressions.push(`${set}.${metric}`);
    return {
      embedder: cell.embedder,
      fusion: cell.fusion,
      paraphraseGain: gain,
      d2NonInferior: regressions.length === 0,
      regressions,
      pass: gain && regressions.length === 0,
    };
  });
  const passing = evaluated.filter((cell) => cell.pass);
  return { pass: passing.length > 0, passing: passing.map(({ embedder, fusion }) => ({ embedder, fusion })), cells: evaluated };
}

/** Per-metric point differences (candidate - comparator) of two points blocks. */
export function deltaPoints(candidate, comparator) {
  return Object.fromEntries(
    D2_METRICS.map((metric) => [
      metric,
      candidate[metric] === null || comparator[metric] === null ? null : round4(candidate[metric] - comparator[metric]),
    ]),
  );
}

// --- the lexical candidate cap (a reading, never built) ------------------------------------------------------------

/**
 * A store-side cap a store could apply before scoring: keep the `cap` matched records with the most distinct matched
 * query terms (from the analyzed field strings), ties by the newer sequence, then id. Returns the kept candidates in
 * their original order.
 */
export function capCandidates(candidates, terms, cap) {
  if (candidates.length <= cap) return candidates;
  const wanted = new Set(terms);
  const matched = (candidate) => {
    const seen = new Set();
    for (const field of Object.values(candidate.fields ?? {}))
      for (const term of String(field).split(" ")) if (wanted.has(term)) seen.add(term);
    return seen.size;
  };
  const ranked = candidates
    .map((candidate, index) => ({ candidate, index, matched: matched(candidate) }))
    .sort(
      (a, b) =>
        b.matched - a.matched ||
        (b.candidate.sequence ?? 0) - (a.candidate.sequence ?? 0) ||
        (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0),
    )
    .slice(0, cap);
  return ranked.sort((a, b) => a.index - b.index).map((row) => row.candidate);
}

/** A vector store whose lexical query keeps only `cap` candidates ({@link capCandidates}); everything else delegates. */
export function cappedVectorStore(vectorStore, cap, counter = { capped: 0, maxMatched: 0 }) {
  return new Proxy(vectorStore, {
    get(target, property, receiver) {
      if (property !== "lexicalQuery") {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (query) => {
        const candidates = await target.lexicalQuery(query);
        counter.maxMatched = Math.max(counter.maxMatched, candidates.length);
        if (candidates.length > cap) counter.capped += 1;
        return capCandidates(candidates, query.terms ?? [], cap);
      };
    },
  });
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}
function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}
function round6(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}
