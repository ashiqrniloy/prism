/**
 * Recall modes and selection (plan 219.1 Task 7, design §5.11 stage 7).
 *
 * One selection does not fit every question. A lookup wants the few best hits; a counting or listing question needs
 * every instance; an ordering question needs them in time order; a "what changed" question needs both sides of each
 * change. `memory.recall` takes `mode`, and without one a deterministic keyword classifier picks it from the query:
 *
 * - `lookup` (default): the top hits by activation, a five-hit page in 1,200 tokens with query-centred excerpts.
 * - `gather`: recall over precision. Up to `gather.hits` (64) hits from a widened candidate window (`gather.window`,
 *   256), chosen by maximal marginal relevance over sessions and entities (λ 0.7), one compact line each within
 *   `gather.budget` (3,000 tokens).
 * - `chronology`: gather's selection, oldest first by note time.
 * - `history`: each top hit's lineage chain, newest first. Chains follow only real lineage: `supersedes`, an episode's
 *   `corrects`, a shared `key`, and links whose relation is `supersedes`, `corrects` or `contradicts` (the shape plan
 *   221's conflict job writes). A "superseded" or "conflicts with" label comes only from those; text similarity never
 *   sets one.
 *
 * Everything here is pure: it reorders and labels hits the recall already checked, with no store query and no model
 * call.
 */
import { analyzeLexical, lexicalDice, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import type { MemoryNoteHit } from "../types.js";

export type RecallMode = "lookup" | "gather" | "chronology" | "history";
export const RECALL_MODES: readonly RecallMode[] = Object.freeze(["lookup", "gather", "chronology", "history"]);

export function isRecallMode(value: unknown): value is RecallMode {
  return typeof value === "string" && (RECALL_MODES as readonly string[]).includes(value);
}

export interface GatherConfig {
  /** Candidates a gather or chronology recall ranks at most (one store query per scope). */
  readonly window: number;
  /** Hits a gather or chronology result holds at most. */
  readonly hits: number;
  /** Rendered tokens of one gather or chronology result. */
  readonly budget: number;
  /** MMR's relevance weight in [0,1]; the rest penalises a hit that shares sessions and entities with those chosen. */
  readonly lambda: number;
}

export interface RecallModesConfig {
  /** Off: `memory.recall` has no `mode` and infers none; every call is a lookup (the `RT-modes` leave-one-out). */
  readonly enabled: boolean;
  readonly gather: GatherConfig;
}

export type RecallModesConfigInput =
  | boolean
  | {
      readonly enabled?: boolean;
      readonly gather?: { readonly window?: number; readonly hits?: number; readonly budget?: number; readonly lambda?: number };
    };

export const DEFAULT_GATHER_WINDOW = 256;
export const DEFAULT_GATHER_HITS = 64;
export const DEFAULT_GATHER_BUDGET = 3000;
export const DEFAULT_GATHER_LAMBDA = 0.7;
/** Characters of a note one gather or chronology line shows. */
export const GATHER_EXCERPT_CHARS = 160;

export const DEFAULT_RECALL_MODES_CONFIG: RecallModesConfig = Object.freeze({
  enabled: true,
  gather: Object.freeze({
    window: DEFAULT_GATHER_WINDOW,
    hits: DEFAULT_GATHER_HITS,
    budget: DEFAULT_GATHER_BUDGET,
    lambda: DEFAULT_GATHER_LAMBDA,
  }),
});

function positiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new MemoryValidationError(`${label} must be a positive integer`);
  return value;
}

function unknownKeys(value: object, keys: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) throw new MemoryValidationError(`${label} has unknown field ${unknown.join(", ")}`);
}

/** `ltm.retrieval.modes`: a boolean or `{ enabled, gather: { window, hits, budget, lambda } }`. The host's value is the cap. */
export function resolveRecallModesConfig(value: unknown): RecallModesConfig {
  if (value === undefined || value === true) return DEFAULT_RECALL_MODES_CONFIG;
  if (value === false) return Object.freeze({ ...DEFAULT_RECALL_MODES_CONFIG, enabled: false });
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MemoryValidationError("retrieval.modes must be a boolean or an object");
  unknownKeys(value, ["enabled", "gather"], "retrieval.modes");
  const input = value as Record<string, unknown>;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new MemoryValidationError("retrieval.modes.enabled must be a boolean");
  const gather = input.gather;
  if (gather !== undefined && (typeof gather !== "object" || gather === null || Array.isArray(gather)))
    throw new MemoryValidationError("retrieval.modes.gather must be an object");
  const g = (gather ?? {}) as Record<string, unknown>;
  unknownKeys(g, ["window", "hits", "budget", "lambda"], "retrieval.modes.gather");
  const lambda = g.lambda ?? DEFAULT_GATHER_LAMBDA;
  if (typeof lambda !== "number" || !Number.isFinite(lambda) || lambda < 0 || lambda > 1)
    throw new MemoryValidationError("retrieval.modes.gather.lambda must be a number in [0,1]");
  return Object.freeze({
    enabled: input.enabled !== false,
    gather: Object.freeze({
      window: positiveInteger(g.window, "retrieval.modes.gather.window", DEFAULT_GATHER_WINDOW),
      hits: positiveInteger(g.hits, "retrieval.modes.gather.hits", DEFAULT_GATHER_HITS),
      budget: positiveInteger(g.budget, "retrieval.modes.gather.budget", DEFAULT_GATHER_BUDGET),
      lambda,
    }),
  });
}

/**
 * The classifier's cues, in the order they are tried: the first mode with a match wins. Whole words, any case. English
 * only: a query in another language is a lookup, and the agent can pass `mode`.
 */
const MODE_CUES: readonly (readonly [Exclude<RecallMode, "lookup">, RegExp])[] = [
  ["gather", /\b(?:how\s+many|list|all\s+the\s+times|every)\b/iu],
  // "first", "before" and "after" ask for an order only in a what/which question ("what did I do first", "what
  // happened before the release"); in a clause they only place the event ("how did she feel after the talk").
  ["chronology", /\bin\s+what\s+order\b|\b(?:what|which)\b(?:\s+[\p{L}\p{N}'-]+){0,4}?\s+(?:first|before|after)\b/iu],
  // "still" asks whether a state holds only in a present-tense yes/no question ("do I still use vim"), not after a
  // modal ("would she still want…"); "now" only closes a question ("where do I work now").
  ["history", /\b(?:changed|used\s+to)\b|^\s*(?:do|does|is|are|am|have|has)\b[^?]*\bstill\b|\bnow\s*\??\s*$/iu],
];

/** The mode a query implies; `lookup` when no cue matches. Several queries: the first that implies one decides. */
export function inferRecallMode(queries: readonly string[]): RecallMode {
  for (const query of queries) for (const [mode, cue] of MODE_CUES) if (cue.test(query)) return mode;
  return "lookup";
}

/** The question-form words of each mode: they say how to select, not what to find. */
const MODE_WORDS: Readonly<Record<Exclude<RecallMode, "lookup">, RegExp>> = {
  gather: /\b(?:how\s+many(?:\s+times)?|list|all\s+the\s+times|every(?:\s+times?)?)\b/giu,
  chronology: /\b(?:in\s+what\s+order|first|before|after)\b/giu,
  history: /\b(?:changed|still|now|used\s+to)\b/giu,
};

/**
 * The query without its mode's question-form words, the way the time cue leaves the query text: "how many times did
 * the deploy fail" searches "did the deploy fail", so a word that only picks the mode is never a missing query term.
 * Lookup and a query that would be left with nothing keep their text.
 */
export function stripModeWords(query: string, mode: RecallMode): string {
  if (mode === "lookup") return query;
  const stripped = query.replace(MODE_WORDS[mode], " ").replace(/\s+/gu, " ").trim();
  return analyzeLexical(stripped).size === 0 ? query : stripped;
}

/** A note's time for ordering: an episode's start, else its first resolved date, `tRef`, then ingestion. */
export function hitTime(hit: Pick<MemoryNoteHit, "episode" | "dates" | "tRef" | "ingestedAt">): number {
  const raw =
    hit.episode !== undefined
      ? hit.episode.startedAt
      : hit.dates !== undefined && hit.dates.length > 0
        ? hit.dates[0]!.resolved
        : (hit.tRef ?? hit.ingestedAt);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Date.parse(hit.ingestedAt) || 0;
}

/** Session and entity features for MMR: `s:<session>` plus each analyzed entity and participant term. */
function features(hit: MemoryNoteHit): ReadonlySet<string> {
  const out = new Set<string>();
  if (hit.session !== undefined) out.add(`s:${hit.session}`);
  const entities = [...(hit.cues?.entities ?? []), ...(hit.cues?.participants ?? [])];
  if (entities.length > 0) for (const term of analyzeLexical(entities.join(" "))) out.add(`e:${term}`);
  return out;
}

/**
 * Maximal marginal relevance (Carbonell & Goldstein 1998) over sessions and entities: each step takes the hit with the
 * best `λ·relevance − (1−λ)·max similarity to the chosen`, so one session or one entity cannot fill the result before
 * the others appear. Relevance is the hit's activation over the best one; similarity is the Dice overlap of features.
 * O(n·k), n candidates and k chosen; a tie keeps the ranked order.
 */
export function selectGather(hits: readonly MemoryNoteHit[], limit: number, lambda: number): MemoryNoteHit[] {
  if (hits.length <= 1 || limit <= 0) return hits.slice(0, Math.max(0, limit));
  const best = Math.max(...hits.map((hit) => hit.score), Number.MIN_VALUE);
  const feats = hits.map(features);
  const redundancy = new Array<number>(hits.length).fill(0);
  const taken = new Array<boolean>(hits.length).fill(false);
  const out: MemoryNoteHit[] = [];
  while (out.length < Math.min(limit, hits.length)) {
    let pick = -1;
    let pickValue = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < hits.length; index += 1) {
      if (taken[index]) continue;
      const value = lambda * (Math.max(0, hits[index]!.score) / best) - (1 - lambda) * redundancy[index]!;
      if (value > pickValue) {
        pick = index;
        pickValue = value;
      }
    }
    taken[pick] = true;
    out.push(hits[pick]!);
    const chosen = feats[pick]!;
    if (chosen.size === 0) continue;
    for (let index = 0; index < hits.length; index += 1) {
      if (taken[index] || feats[index]!.size === 0) continue;
      redundancy[index] = Math.max(redundancy[index]!, lexicalDice(chosen, feats[index]!));
    }
  }
  return out;
}

/** Oldest first by note time; equal times keep their incoming (relevance) order. */
export function orderChronology(hits: readonly MemoryNoteHit[]): MemoryNoteHit[] {
  return hits
    .map((hit, index) => ({ hit, index, time: hitTime(hit) }))
    .sort((a, b) => a.time - b.time || a.index - b.index)
    .map(({ hit }) => hit);
}

/** Link relations that make the linking note the newer side of a change. */
const SUPERSEDING_RELATIONS = new Set(["supersedes", "corrects"]);
const CONFLICT_RELATION = "contradicts";
/** Sleep's `both-valid` outcome (plan 221 Task 3): the two notes join one chain, each with its own condition. */
const BOTH_VALID_RELATION = "both-valid";

function statusClass(hit: MemoryNoteHit): "active" | "archived" {
  return hit.status === "archived" ? "archived" : "active";
}

/**
 * History (plan 219.1 Task 7): the hits joined into lineage chains. A chain holds the hits linked by `supersedes`, an
 * episode's `corrects`, a shared `key` (same kind, level and archive state), or a `supersedes`/`corrects`/`contradicts`/
 * `both-valid` link. Each chain takes the position of its best-ranked member and lists its members newest first, a corrected
 * episode after its correction. The older side of a superseding edge carries `supersededBy`; both sides of a
 * `contradicts` link carry `conflictsWith`. Nothing else sets either label, and no hit is removed.
 */
export function historyChains(hits: readonly MemoryNoteHit[]): MemoryNoteHit[] {
  if (hits.length === 0) return [];
  const byId = new Map(hits.map((hit, index) => [hit.id, index]));
  const parent = hits.map((_, index) => index);
  const find = (value: number): number => {
    while (parent[value] !== value) {
      parent[value] = parent[parent[value]!]!;
      value = parent[value]!;
    }
    return value;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  /** older index → the newer indices that supersede it directly. */
  const newerOf = new Map<number, number[]>();
  const conflicts = new Map<number, Set<string>>();
  const supersede = (newer: number, older: number): void => {
    if (newer === older) return;
    union(newer, older);
    newerOf.set(older, [...(newerOf.get(older) ?? []), newer]);
  };
  const byKey = new Map<string, number[]>();
  const standing = new Set<string>();
  const pairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (const [index, hit] of hits.entries()) {
    const target = (id: string | undefined) => (id === undefined ? undefined : byId.get(id));
    const superseded = target(hit.supersedes);
    if (superseded !== undefined && statusClass(hits[superseded]!) === statusClass(hit)) supersede(index, superseded);
    const corrected = target(hit.episode?.corrects);
    if (corrected !== undefined) supersede(index, corrected);
    for (const link of hit.links ?? []) {
      const other = target(link.id);
      if (other === undefined || other === index) continue;
      if (link.relation !== undefined && SUPERSEDING_RELATIONS.has(link.relation)) supersede(index, other);
      else if (link.relation === CONFLICT_RELATION) {
        union(index, other);
        conflicts.set(index, new Set([...(conflicts.get(index) ?? []), hits[other]!.id]));
        conflicts.set(other, new Set([...(conflicts.get(other) ?? []), hit.id]));
      } else if (link.relation === BOTH_VALID_RELATION) union(index, other);
      // Sleep judged these two as standing side by side: a shared key never labels one of them superseded.
      if (link.relation === CONFLICT_RELATION || link.relation === BOTH_VALID_RELATION) standing.add(pairKey(index, other));
    }
    if (hit.key !== undefined) {
      const identity = `${statusClass(hit)}|${hit.level ?? "project"}|${hit.kind}|${hit.key}`;
      byKey.set(identity, [...(byKey.get(identity) ?? []), index]);
    }
  }
  // A shared key: each note is superseded by the next newer note with the same key.
  for (const members of byKey.values()) {
    if (members.length < 2) continue;
    const ordered = [...members].sort((a, b) => hitTime(hits[a]!) - hitTime(hits[b]!) || b - a);
    for (let index = 1; index < ordered.length; index += 1) {
      if (standing.has(pairKey(ordered[index]!, ordered[index - 1]!))) union(ordered[index]!, ordered[index - 1]!);
      else supersede(ordered[index]!, ordered[index - 1]!);
    }
  }
  const groups = new Map<number, number[]>();
  for (let index = 0; index < hits.length; index += 1) {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), index]);
  }
  const corrected = new Set(hits.flatMap((hit) => (hit.episode?.corrects === undefined ? [] : [hit.episode.corrects])));
  const out: MemoryNoteHit[] = [];
  const emitted = new Set<number>();
  for (let index = 0; index < hits.length; index += 1) {
    const root = find(index);
    if (emitted.has(root)) continue;
    emitted.add(root);
    const members = [...groups.get(root)!].sort(
      (a, b) => Number(corrected.has(hits[a]!.id)) - Number(corrected.has(hits[b]!.id)) || hitTime(hits[b]!) - hitTime(hits[a]!) || a - b,
    );
    for (const member of members) {
      const hit = hits[member]!;
      const newer = newerOf.get(member);
      // The nearest newer side names the change: the oldest of the notes that supersede this one directly.
      const by = newer === undefined ? undefined : [...newer].sort((a, b) => hitTime(hits[a]!) - hitTime(hits[b]!) || a - b)[0];
      const conflict = conflicts.get(member);
      out.push({
        ...hit,
        ...(by === undefined ? {} : { supersededBy: { id: hits[by]!.id, at: new Date(hitTime(hits[by]!)).toISOString() } }),
        ...(conflict === undefined ? {} : { conflictsWith: [...conflict].sort() }),
      });
    }
  }
  return out;
}

/**
 * A mode's selection and order over hits already ranked by activation. `lookup` keeps the ranking; `gather` takes the
 * MMR selection; `chronology` orders it by time; `history` joins lineage chains. Idempotent, so the tool re-applies it
 * after fusing several queries.
 */
export function applyRecallMode(mode: RecallMode, hits: readonly MemoryNoteHit[], gather: GatherConfig, limit?: number): MemoryNoteHit[] {
  switch (mode) {
    case "lookup":
      return [...hits];
    case "gather":
      return selectGather(hits, Math.min(limit ?? gather.hits, gather.hits), gather.lambda);
    case "chronology":
      return orderChronology(selectGather(hits, Math.min(limit ?? gather.hits, gather.hits), gather.lambda));
    case "history":
      return historyChains(hits);
  }
}

/** Gather and chronology read the widened window; lookup and history keep the recall window. */
export function isWideMode(mode: RecallMode): boolean {
  return mode === "gather" || mode === "chronology";
}
