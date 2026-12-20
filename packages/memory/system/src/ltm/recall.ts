import type { MemoryVectorHit, MemoryVectorRecord, RecallScoringOptions } from "@arnilo/prism-memory-system/core";
import { type MemoryLimits, MemoryValidationError, RECALL_OVERSAMPLE, resolveMemoryLimits } from "@arnilo/prism-memory-system/core";
import { expandLexicalGroups, expandLexicalQuery } from "./lexical-expansion.js";
import { MAX_ARCHIVED_HITS } from "./lifecycle/index.js";
import { type ConfidenceCandidate, DEFAULT_METAMEMORY_CONFIG, type MetamemoryConfig, readConfidence } from "./retrieval/confidence.js";
import { intervalCue } from "./retrieval/cues.js";
import {
  applyRecallMode,
  DEFAULT_RECALL_MODES_CONFIG,
  type GatherConfig,
  isRecallMode,
  isWideMode,
  orderChronology,
  type RecallMode,
} from "./retrieval/modes.js";
import {
  activationExplain,
  type RecallCues,
  type ScopeCandidateLoader,
  scopeOf,
  selectWithScopeReserve,
  shadowedExplain,
} from "./scope/recall.js";
import {
  type CreateMemoryFabricOptions,
  DEFAULT_RECALL_KINDS,
  estimateNoteTokens,
  isMemoryNoteKind,
  MEMORY_NOTE_KINDS,
  type MemoryFabric,
  type MemoryFabricExplainEntry,
  type MemoryFabricRecallOptions,
  type MemoryFabricRecallResult,
  type MemoryNoteHit,
  type MemoryNoteKind,
  type MemoryNoteMetadata,
  noteFields,
  parseMemoryNoteMetadata,
} from "./types.js";

/** A recalled row plus its parsed fabric metadata (kind and validity already checked). */
export interface FabricCandidate {
  readonly hit: MemoryVectorHit;
  readonly metadata: MemoryNoteMetadata;
  /** Set by the scope loader's `activate()`: `hit.score` is then the activation, and this is its breakdown. */
  readonly activation?: import("./retrieval/activation.js").Activation;
  /** True when spreading activation brought the note in and the query did not match it (plan 219.1 Task 6). */
  readonly associated?: boolean;
  /** Episode completion: the episode this note belongs to, or an episode's members, among this recall's notes. */
  readonly completion?: import("./retrieval/association.js").EpisodeCompletion;
}

/** Bounded candidate loader shared by recall and the write path — one store query per call. */
export type FabricCandidateLoader = (
  query: string,
  kinds: ReadonlySet<MemoryNoteKind>,
  asOfMs: number,
  limit: number,
  signal?: AbortSignal,
  scoring?: RecallScoringOptions,
  minSimilarity?: number,
) => Promise<FabricCandidate[]>;

/** A hit's match confidence: IDF-weighted lexical confidence, else vector similarity, else its score. */
export function hitConfidence(hit: Pick<MemoryNoteHit, "coverage" | "similarity" | "score">): number {
  return hit.coverage ?? hit.similarity ?? hit.score ?? 0;
}

/**
 * Hits one recall ranks at most (`recall.window`). The `memory.recall` tool pages over this window with the model's
 * `topK` and `page`, so it is a ceiling the host sets; the model's arguments never raise it.
 */
export const DEFAULT_RECALL_WINDOW = 32;

/**
 * Predecessors one `history` recall reads by id at most, and the lineage steps it follows (plan 219.1 Task 7). A
 * correction retires the note it supersedes, so the older side of a change is not in the ranked candidates; history
 * reads it through the scopes' own `Memory.get` (consent, hold and invalidation apply).
 */
export const MAX_HISTORY_PREDECESSORS = 16;
export const MAX_HISTORY_DEPTH = 4;

/** Ids a note names as the older side of a change: `supersedes`, an episode's `corrects`, superseding links. */
function predecessorIds(metadata: MemoryNoteMetadata): string[] {
  return [
    ...(metadata.supersedes === undefined ? [] : [metadata.supersedes]),
    ...(metadata.episode?.corrects === undefined ? [] : [metadata.episode.corrects]),
    ...(metadata.links ?? []).filter((link) => link.relation === "supersedes" || link.relation === "corrects").map((link) => link.id),
  ];
}

/** Window one recall may inspect: the `topK` hits plus the oversampled rows ranking chooses among. */
export function resolveCandidateLimit(topK: number, window: number = DEFAULT_RECALL_WINDOW): number {
  return Math.min(window, topK * RECALL_OVERSAMPLE);
}

/**
 * One spelling for "every note kind" in every recall surface: `kinds: ["all"]` means
 * {@link MEMORY_NOTE_KINDS}, so recalling an episode or a procedure does not need the list.
 */
export function parseRecallKinds(value: unknown): readonly MemoryNoteKind[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new MemoryValidationError("kinds must be a non-empty array");
  const kinds = new Set<MemoryNoteKind>();
  for (const kind of value) {
    if (kind === "all") {
      for (const every of MEMORY_NOTE_KINDS) kinds.add(every);
    } else if (isMemoryNoteKind(kind)) kinds.add(kind);
    else throw new MemoryValidationError(`Unknown memory note kind: ${String(kind)}`);
  }
  return [...kinds];
}

function resolveRecallKinds(kinds: readonly (MemoryNoteKind | "all")[] | undefined): ReadonlySet<MemoryNoteKind> {
  return new Set(parseRecallKinds(kinds) ?? DEFAULT_RECALL_KINDS);
}

/** Break relevance ties without changing the slots assigned by scope priors or rank fusion. */
export function preferSemanticNotes<T>(
  ranked: T[],
  noteOf: (item: T) => Pick<MemoryNoteHit, "kind" | "status" | "score" | "similarity" | "coverage">,
): T[] {
  const ties = new Map<string, { positions: number[]; semantic: T[]; episodes: T[] }>();
  for (const [index, item] of ranked.entries()) {
    const note = noteOf(item);
    if (note.kind === "exchange" || note.kind === "file") continue;
    const key = `${note.status === "archived"}:${note.similarity ?? note.coverage ?? note.score}`;
    const tie = ties.get(key) ?? { positions: [], semantic: [], episodes: [] };
    tie.positions.push(index);
    (note.kind === "episode" ? tie.episodes : tie.semantic).push(item);
    ties.set(key, tie);
  }
  for (const { positions, semantic, episodes } of ties.values()) {
    if (semantic.length === 0 || episodes.length === 0) continue;
    [...semantic, ...episodes].forEach((item, index) => {
      ranked[positions[index]!] = item;
    });
  }
  return ranked;
}

export function preferSemanticCandidates(candidates: FabricCandidate[]): FabricCandidate[] {
  return preferSemanticNotes(candidates, ({ hit, metadata }) => ({ ...hit, kind: metadata.kind, status: metadata.status }));
}

/**
 * One end of a time-scoped recall window. A date-only bound (`2026-03-01`) covers that whole UTC
 * day, so `to: "2026-05-31"` includes 31 May; a full timestamp is compared as given, inclusive.
 */
function resolveDateBound(value: string | undefined, name: "from" | "to"): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T${name === "to" ? "23:59:59.999" : "00:00:00.000"}Z` : value);
  if (!Number.isFinite(ms)) throw new MemoryValidationError(`${name} must be a valid ISO date`);
  return ms;
}

/** Exchanges carry resolved event dates, an episode its start; everything else falls back to `tRef` or write time. */
export function noteTime(metadata: Pick<MemoryNoteMetadata, "dates" | "tRef" | "episode">, createdAt: string): number {
  if (metadata.episode !== undefined) return Date.parse(metadata.episode.startedAt);
  const dates = metadata.dates;
  if (dates !== undefined && dates.length > 0) return Date.parse(dates[0]!.resolved);
  return Date.parse(metadata.tRef ?? createdAt);
}

/**
 * Time-window membership: an episode overlaps the window with its own `startedAt`..`endedAt` (plan 219 Task 1);
 * any other note needs a resolved event date, else its own reference time, inside it.
 */
export function noteInWindow(
  metadata: Pick<MemoryNoteMetadata, "dates" | "tRef" | "episode">,
  createdAt: string,
  from?: number,
  to?: number,
): boolean {
  if (from === undefined && to === undefined) return true;
  if (metadata.episode !== undefined)
    return (
      (from === undefined || Date.parse(metadata.episode.endedAt) >= from) &&
      (to === undefined || Date.parse(metadata.episode.startedAt) <= to)
    );
  const inside = (ms: number) => (from === undefined || ms >= from) && (to === undefined || ms <= to);
  const dates = metadata.dates;
  if (dates !== undefined && dates.length > 0) return dates.some((date) => inside(Date.parse(date.resolved)));
  return inside(Date.parse(metadata.tRef ?? createdAt));
}

function inWindow(candidate: FabricCandidate, from?: number, to?: number): boolean {
  return noteInWindow(candidate.metadata, candidate.hit.createdAt, from, to);
}

function resolveRecallAsOf(asOf: string | Date | undefined): number {
  if (asOf === undefined) return Date.now();
  const ms = asOf instanceof Date ? asOf.getTime() : Date.parse(asOf);
  if (!Number.isFinite(ms)) throw new MemoryValidationError("asOf must be a valid Date or ISO timestamp");
  return ms;
}

/** Ceiling on the summed note tokens of one result; `undefined` = no ceiling beyond `topK`. */
function resolveBudget(budget: number | undefined): number | undefined {
  if (budget === undefined) return undefined;
  if (!Number.isSafeInteger(budget) || budget < 1) throw new MemoryValidationError("budget must be a positive safe integer");
  return budget;
}

interface ChosenHit {
  readonly candidate: FabricCandidate;
  /** True when the hit came in through the association index, not from the query match. */
  readonly link: boolean;
}

/** Within a run of equal scores, a verified note comes before a candidate; the ranked order is otherwise kept. */
function verifiedFirst(chosen: readonly ChosenHit[]): ChosenHit[] {
  const out: ChosenHit[] = [];
  for (let start = 0; start < chosen.length; ) {
    let end = start + 1;
    while (end < chosen.length && chosen[end]!.candidate.hit.score === chosen[start]!.candidate.hit.score) end += 1;
    const run = chosen.slice(start, end);
    out.push(
      ...run.filter(({ candidate }) => candidate.metadata.status !== "candidate"),
      ...run.filter(({ candidate }) => candidate.metadata.status === "candidate"),
    );
    start = end;
  }
  return out;
}

/** A ranked candidate as confidence reads it: a neighbour the association index brought in carries no match. */
function confidenceCandidate(candidate: FabricCandidate): ConfidenceCandidate {
  const { hit } = candidate;
  const match = candidate.associated === true ? undefined : (hit.coverage ?? hit.similarity);
  return {
    id: hit.id,
    activation: hit.score,
    ...(match === undefined ? {} : { confidence: match }),
    ...(match === undefined || hit.distinctive === undefined ? {} : { distinctive: hit.distinctive }),
    ...(candidate.associated === true ? { link: true } : {}),
    ...(candidate.activation === undefined ? {} : { relevance: candidate.activation.relevance, terms: candidate.activation.terms }),
  };
}

export function createFabricRecall(deps: {
  readonly onRecall?: CreateMemoryFabricOptions["onRecall"];
  readonly loadCandidates: ScopeCandidateLoader;
  readonly limits: MemoryLimits;
  /** `recall.expansion` (plan 210 Task 3.1); absent means off. */
  readonly queryExpansion?: boolean;
  /** `recall.window`; default {@link DEFAULT_RECALL_WINDOW}. */
  readonly recallWindow?: number;
  /** `retrieval.modes.gather`: the gather and chronology window, hit cap and MMR weight (plan 219.1 Task 7). */
  readonly gather?: GatherConfig;
  /** Notes by id across the active scopes; `history` reads superseded and corrected predecessors through it. */
  readonly readNotes?: (ids: readonly string[], signal?: AbortSignal) => Promise<readonly MemoryVectorRecord[]>;
  /** `retrieval.metamemory`: the confidence thresholds (plan 219.1 Task 8). */
  readonly metamemory?: MetamemoryConfig;
}): MemoryFabric["recall"] {
  const { loadCandidates, limits } = deps;
  const gather = deps.gather ?? DEFAULT_RECALL_MODES_CONFIG.gather;
  const metamemory = deps.metamemory ?? DEFAULT_METAMEMORY_CONFIG;

  function toHit({ hit, metadata, completion }: FabricCandidate): MemoryNoteHit {
    return {
      ...noteFields(metadata),
      id: hit.id,
      kind: metadata.kind,
      content: hit.text,
      ingestedAt: hit.createdAt,
      tokenCount: estimateNoteTokens(hit.text),
      ...(hit.importance === undefined ? {} : { importance: hit.importance }),
      ...(hit.consent === undefined ? {} : { consent: hit.consent }),
      scope: { tenantId: hit.tenantId, resourceId: hit.resourceId, threadId: hit.threadId },
      score: hit.score,
      ...(hit.coverage === undefined ? {} : { coverage: hit.coverage }),
      ...(hit.termShare === undefined ? {} : { termShare: hit.termShare }),
      ...(hit.distinctive === undefined ? {} : { distinctive: hit.distinctive }),
      ...(hit.retrieval === undefined ? {} : { retrieval: hit.retrieval }),
      ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }),
      ...(hit.recency === undefined ? {} : { recency: hit.recency }),
      ...(completion?.episodeOf === undefined ? {} : { episodeOf: completion.episodeOf }),
      ...(completion?.members === undefined ? {} : { episodeMembers: completion.members }),
    };
  }

  function toExplain(candidate: FabricCandidate, link: boolean): MemoryFabricExplainEntry {
    const { hit } = candidate;
    return {
      id: hit.id,
      score: hit.score,
      ...activationExplain(candidate),
      ...(hit.retrieval === undefined ? {} : { retrieval: hit.retrieval }),
      ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }),
      ...(hit.recency === undefined ? {} : { recency: hit.recency }),
      ...(hit.importance === undefined ? {} : { importance: hit.importance }),
      link,
      // Every returned hit passed the validity filter for this `asOf`; the flag is here so a
      // caller can record why a hit was admitted without re-deriving the window.
      valid: true,
    };
  }

  return async function recall(query: string, recallOptions: MemoryFabricRecallOptions = {}): Promise<MemoryFabricRecallResult> {
    // The time cue is a prior, never a filter (plan 219.1 Task 5): a bare interval is validated into a cue here.
    const timeCue =
      recallOptions.time === undefined ? undefined : "kind" in recallOptions.time ? recallOptions.time : intervalCue(recallOptions.time);
    const from = resolveDateBound(recallOptions.from, "from");
    const to = resolveDateBound(recallOptions.to, "to");
    if (from !== undefined && to !== undefined && from > to) throw new MemoryValidationError("from must not be after to");
    if (recallOptions.mode !== undefined && !isRecallMode(recallOptions.mode))
      throw new MemoryValidationError('mode must be "lookup", "gather", "chronology" or "history"');
    const mode: RecallMode = recallOptions.mode ?? "lookup";
    const wide = isWideMode(mode);
    const kinds = resolveRecallKinds(recallOptions.kinds);
    const preferSemantic =
      kinds.has("episode") && kinds.size > 1 && mode !== "chronology" && from === undefined && to === undefined && timeCue === undefined;
    const asOfMs = resolveRecallAsOf(recallOptions.asOf);
    const cues: RecallCues | undefined =
      timeCue === undefined && (recallOptions.context?.length ?? 0) === 0 && (recallOptions.primed?.length ?? 0) === 0
        ? undefined
        : {
            ...(timeCue === undefined ? {} : { time: timeCue, reference: asOfMs }),
            ...(recallOptions.context === undefined ? {} : { context: recallOptions.context }),
            ...(recallOptions.primed === undefined || recallOptions.primed.length === 0 ? {} : { primed: recallOptions.primed }),
          };
    const topK = resolveMemoryLimits({ topK: recallOptions.topK ?? (wide ? gather.hits : limits.topK) }).topK;
    // Gather and chronology rank a widened window (`gather.window`) and keep up to `gather.hits` of it by MMR.
    const candidateLimit = wide ? gather.window : resolveCandidateLimit(topK, deps.recallWindow);
    const budget = resolveBudget(recallOptions.budget);
    const searchQuery = deps.queryExpansion === true ? expandLexicalQuery(query) : query;
    // Alternates add query terms. Confidence is counted over the caller's own terms, each matched directly or through
    // one of its alternates, so the floor and `memory.recall`'s no-match confidence keep their meaning (plan 210 Task 2).
    const lexical = searchQuery === query ? undefined : { groups: expandLexicalGroups(query) };
    const loaded = await loadCandidates(
      searchQuery,
      kinds,
      asOfMs,
      candidateLimit,
      recallOptions.signal,
      recallOptions.scoring,
      // Unset: the store's mode picks the default (`DEFAULT_RECALL_FLOOR` on vector or hybrid, none on lexical).
      recallOptions.minSimilarity,
      recallOptions.touchedPaths,
      false,
      undefined,
      preferSemantic,
      lexical,
      cues,
    );
    const candidates = loaded.candidates;

    const eligible = candidates.filter((candidate) => inWindow(candidate, from, to));
    if (preferSemantic) preferSemanticCandidates(eligible);
    // Linked and associated notes are ranked with the rest (plan 219.1 Task 6): no expansion outside the ranking.
    const chosen = new Map<string, ChosenHit>();
    for (const candidate of eligible.slice(0, wide ? candidateLimit : topK))
      chosen.set(candidate.hit.id, { candidate, link: candidate.associated === true });

    // Archive search (plan 188.4 Task 4): an explicit flag, or an active result short of an `answer` (plan 219.1 Task 8),
    // also looks at archived notes. They never mix into the active ranking: they are appended after it.
    const active = readConfidence(eligible.map(confidenceCandidate), metamemory);
    const archivedCap = recallOptions.includeArchived === true ? topK : MAX_ARCHIVED_HITS;
    const searchArchives = recallOptions.includeArchived === true || (recallOptions.archiveSearch !== false && active.outcome !== "answer");
    const archivedChosen: ChosenHit[] = [];
    if (searchArchives) {
      const archivedLoaded = await loadCandidates(
        searchQuery,
        kinds,
        asOfMs,
        resolveCandidateLimit(archivedCap, deps.recallWindow),
        recallOptions.signal,
        recallOptions.scoring,
        // The active floor is what made this result weak; an archived note is judged by rank only.
        0,
        recallOptions.touchedPaths,
        true,
        from === undefined && to === undefined ? undefined : { from, to },
        preferSemantic,
        lexical,
        cues,
      );
      const archived = archivedLoaded.candidates.filter(
        (candidate) => candidate.metadata.status === "archived" && inWindow(candidate, from, to),
      );
      if (preferSemantic) preferSemanticCandidates(archived);
      for (const candidate of archived.slice(0, archivedCap)) {
        archivedChosen.push({ candidate, link: false });
      }
    }

    // The mode selects and orders the ranked active hits (plan 219.1 Task 7); archived hits stay appended after them.
    const activeItems = verifiedFirst([...chosen.values()]);
    // History reads the older side of each change by id (retired by the correction, so not ranked): bounded steps.
    if (mode === "history" && deps.readNotes !== undefined) {
      const seen = new Set([...chosen.keys(), ...archivedChosen.map((item) => item.candidate.hit.id)]);
      let frontier = activeItems.map((item) => item.candidate.metadata);
      let budgetLeft = MAX_HISTORY_PREDECESSORS;
      for (let depth = 0; depth < MAX_HISTORY_DEPTH && budgetLeft > 0 && frontier.length > 0; depth += 1) {
        const wanted = [...new Set(frontier.flatMap(predecessorIds))].filter((id) => !seen.has(id)).slice(0, budgetLeft);
        if (wanted.length === 0) break;
        for (const id of wanted) seen.add(id);
        budgetLeft -= wanted.length;
        const next: MemoryNoteMetadata[] = [];
        for (const record of await deps.readNotes(wanted, recallOptions.signal)) {
          const metadata = parseMemoryNoteMetadata(record.metadata);
          if (metadata === undefined || !kinds.has(metadata.kind)) continue;
          activeItems.push({ candidate: { hit: { ...record, score: 0 }, metadata }, link: false });
          next.push(metadata);
        }
        frontier = next;
      }
    }
    const ranked = [...activeItems, ...archivedChosen];
    const rankedById = new Map(ranked.map((item) => [item.candidate.hit.id, item]));
    const activeHits = activeItems.map((item) => toHit(item.candidate));
    if (preferSemantic) preferSemanticNotes(activeHits, (hit) => hit);
    const archivedHits = archivedChosen.map((item) => toHit(item.candidate));
    const moded =
      mode === "history"
        ? applyRecallMode(mode, [...activeHits, ...archivedHits], gather)
        : [
            ...applyRecallMode(mode, activeHits, gather, wide ? topK : undefined),
            ...(mode === "chronology" ? orderChronology(archivedHits) : archivedHits),
          ];
    // History labels live on the moded hits; every other field is the candidate's own.
    const labelled = new Map(moded.map((hit) => [hit.id, hit]));
    const ordered = moded.map((hit) => rankedById.get(hit.id)!);
    const picked = new Set(
      selectWithScopeReserve(ordered, {
        ...(budget === undefined ? {} : { budget }),
        tokens: (item) => toHit(item.candidate).tokenCount,
        level: (item) => scopeOf(item.candidate),
      }),
    );
    const hits: MemoryNoteHit[] = [];
    const explain: MemoryFabricExplainEntry[] = [];
    for (const item of ordered) {
      if (!picked.has(item)) continue;
      const { candidate, link } = item;
      hits.push(labelled.get(candidate.hit.id) ?? toHit(candidate));
      explain.push({
        ...toExplain(candidate, link),
        ...(candidate.metadata.links === undefined ? {} : { links: candidate.metadata.links }),
      });
    }
    explain.push(...shadowedExplain(loaded.shadowed));
    // Observers are diagnostic only: a broken observer must not break a recall.
    try {
      deps.onRecall?.({
        query,
        options: recallOptions,
        candidates: [
          ...new Map(
            [...eligible, ...ranked.map((item) => item.candidate)].map(
              (candidate) => [candidate.hit.id, { id: candidate.hit.id, score: candidate.hit.score }] as const,
            ),
          ).values(),
        ],
        returnedIds: hits.map((hit) => hit.id),
      });
    } catch {
      /* Diagnostic observers cannot affect retrieval. */
    }
    // The result's confidence reads the active window and the archived hits it appended (plan 219.1 Task 8).
    const confidence =
      archivedChosen.length === 0
        ? active
        : readConfidence([...eligible, ...archivedChosen.map((item) => item.candidate)].map(confidenceCandidate), metamemory);
    return {
      hits,
      explain,
      confidence,
      archiveSearched: searchArchives,
      ...(loaded.time === undefined ? {} : { time: loaded.time }),
    };
  };
}
