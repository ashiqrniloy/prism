import type { MemoryVectorHit, MemoryVectorRecord, RecallScoringOptions } from "@arnilo/prism-memory-system/core";
import {
  lexicalDice,
  lexicalTerms,
  type Memory,
  type MemoryLimits,
  MemoryValidationError,
  RECALL_OVERSAMPLE,
  resolveMemoryLimits,
} from "@arnilo/prism-memory-system/core";
import { expandLexicalQuery } from "./lexical-expansion.js";
import { ARCHIVE_SEARCH_COVERAGE, isActiveNote, MAX_ARCHIVED_HITS } from "./lifecycle/index.js";
import {
  baseScore,
  DEFAULT_SCOPE_PRIORS,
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
  isMemoryNoteValidAt,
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

/**
 * Hits one recall ranks at most (`recall.window`). The `memory.recall` tool pages over this window with the model's
 * `topK` and `page`, so it is a ceiling the host sets; the model's arguments never raise it.
 */
/** Below this best confidence a recall is treated as no match, so the agent abstains instead of guessing. */
export const RECALL_NO_MATCH_CONFIDENCE = 0.34;

/** Confidence the abstention floor reads: active mode similarity, else coverage/score. */
export function hitConfidence(hit: Pick<MemoryNoteHit, "coverage" | "similarity" | "score">): number {
  return hit.coverage ?? hit.similarity ?? hit.score ?? 0;
}

export const DEFAULT_RECALL_WINDOW = 32;

/**
 * Window one recall may inspect: the `topK` hits plus the oversampled rows a linked neighbor can
 * be promoted from. `topK` at the hard cap leaves no room to expand, which is what asking for
 * every recallable note already means.
 */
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

/**
 * Exchange subject overlap: Task 5 keywords with value-like numeric terms removed, so two budget
 * turns share `budget`/`finance` even when the amounts differ. Provisional until the Task 7 screen;
 * the read-time marker is a hint, never a write.
 */
export const DEFAULT_SUBJECT_DICE = 0.5;

function subjectTerms(hit: MemoryNoteHit): ReadonlySet<string> {
  return lexicalTerms((hit.keywords ?? []).filter((term) => !/^\p{N}/u.test(term)).join(" "));
}

function subjectClass(hit: MemoryNoteHit): "active" | "archived" {
  return hit.status === "archived" ? "archived" : "active";
}

/**
 * A term carried by nearly every exchange in one result (a speaker's name, the conversation's standing topic) names
 * the conversation, not a subject. Counted only over a result of at least `COMMON_SUBJECT_MIN_HITS` exchanges, so a
 * small same-subject history keeps every term it shares.
 */
const COMMON_SUBJECT_SHARE = 0.8;
const COMMON_SUBJECT_MIN_HITS = 5;

function resultSubjectTerms(hits: readonly MemoryNoteHit[]): (hit: MemoryNoteHit) => ReadonlySet<string> {
  const exchanges = hits.filter((hit) => hit.kind === "exchange");
  const own = new Map(exchanges.map((hit) => [hit.id, subjectTerms(hit)]));
  if (exchanges.length < COMMON_SUBJECT_MIN_HITS) return (hit) => own.get(hit.id) ?? subjectTerms(hit);
  const frequency = new Map<string, number>();
  for (const terms of own.values()) for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const common = new Set([...frequency].filter(([, count]) => count >= exchanges.length * COMMON_SUBJECT_SHARE).map(([term]) => term));
  const distinct = new Map([...own].map(([id, terms]) => [id, new Set([...terms].filter((term) => !common.has(term)))]));
  return (hit) => distinct.get(hit.id) ?? subjectTerms(hit);
}

function sameSubject(left: MemoryNoteHit, right: MemoryNoteHit, termsOf: (hit: MemoryNoteHit) => ReadonlySet<string>): boolean {
  if (left.kind !== "exchange" || right.kind !== "exchange") return false;
  if ((left.level ?? "project") !== (right.level ?? "project") || subjectClass(left) !== subjectClass(right)) return false;
  const a = termsOf(left);
  const b = termsOf(right);
  return a.size > 0 && b.size > 0 && lexicalDice(a, b) >= DEFAULT_SUBJECT_DICE;
}

function hitTime(hit: MemoryNoteHit): number {
  const ms = noteTime(hit, hit.ingestedAt);
  return Number.isFinite(ms) ? ms : Date.parse(hit.ingestedAt) || 0;
}

/**
 * Read-time grouping (plan 202 Task 7): same key, an explicit `supersedes` edge, or exchange subject
 * terms shared with the group's best-ranked seed put hits in one group (terms common to nearly every
 * hit of the result do not count). Each group keeps the position of its best-ranked member and is
 * ordered newest-first; every earlier member gets a `supersededBy` hint. No hit is removed.
 */
export function groupRecallHits(hits: readonly MemoryNoteHit[]): MemoryNoteHit[] {
  if (hits.length < 2) return [...hits];
  const parent = Array.from({ length: hits.length }, (_, index) => index);
  const find = (value: number): number => {
    let root = value;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[value] !== value) {
      const next = parent[value]!;
      parent[value] = root;
      value = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  const byKey = new Map<string, number>();
  const byId = new Map(hits.map((hit, index) => [hit.id, index]));
  for (const [index, hit] of hits.entries()) {
    if (hit.key !== undefined) {
      const identity = `${subjectClass(hit)}|${hit.level ?? "project"}|${hit.kind}|${hit.key}`;
      const first = byKey.get(identity);
      if (first === undefined) byKey.set(identity, index);
      else {
        union(index, first);
      }
    }
    // A correcting episode joins the episode it corrects (plan 219 Task 1); both stay, the correction ranks first.
    const corrected = hit.episode?.corrects === undefined ? undefined : byId.get(hit.episode.corrects);
    if (corrected !== undefined && hits[corrected]!.kind === "episode" && subjectClass(hits[corrected]!) === subjectClass(hit))
      union(index, corrected);
    if (hit.supersedes !== undefined) {
      const older = byId.get(hit.supersedes);
      if (
        older !== undefined &&
        (hits[older]!.level ?? "project") === (hit.level ?? "project") &&
        subjectClass(hits[older]!) === subjectClass(hit)
      ) {
        union(index, older);
      }
    }
  }
  // Subject similarity is not transitive: a hit joins the group of the best-ranked seed it is itself similar to, so
  // a chain of loosely related turns cannot merge a whole conversation into one group and bury its best match.
  const termsOf = resultSubjectTerms(hits);
  const seeds: number[] = [];
  for (let index = 0; index < hits.length; index += 1) {
    const seed = seeds.find((candidate) => sameSubject(hits[candidate]!, hits[index]!, termsOf));
    if (seed === undefined) seeds.push(index);
    else union(seed, index);
  }

  const groups = new Map<number, { readonly index: number; readonly hit: MemoryNoteHit }[]>();
  for (const [index, hit] of hits.entries()) {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), { index, hit }]);
  }
  const roots: number[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < hits.length; index += 1) {
    const root = find(index);
    if (seen.has(root)) continue;
    seen.add(root);
    roots.push(root);
  }
  const out: MemoryNoteHit[] = [];
  for (const root of roots) {
    const members = groups.get(root)!;
    if (members.length === 1) {
      out.push(members[0]!.hit);
      continue;
    }
    const correctedIds = new Set(members.flatMap(({ hit }) => (hit.episode?.corrects === undefined ? [] : [hit.episode.corrects])));
    members.sort(
      (left, right) =>
        Number(correctedIds.has(left.hit.id)) - Number(correctedIds.has(right.hit.id)) ||
        hitTime(right.hit) - hitTime(left.hit) ||
        right.hit.score - left.hit.score ||
        left.hit.id.localeCompare(right.hit.id),
    );
    for (const [index, member] of members.entries()) {
      if (index === 0) {
        out.push(member.hit);
        continue;
      }
      const newer = members[index - 1]!;
      out.push({
        ...member.hit,
        supersededBy: { id: newer.hit.id, at: new Date(hitTime(newer.hit)).toISOString() },
      });
    }
  }
  return out;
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
  /** True when the hit came in through a link from a seed hit, not from the query ranking. */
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

export function createFabricRecall(deps: {
  readonly onRecall?: CreateMemoryFabricOptions["onRecall"];
  readonly loadCandidates: ScopeCandidateLoader;
  readonly limits: MemoryLimits;
  readonly memory: Memory;
  readonly getNotes?: (ids: readonly string[], signal?: AbortSignal) => Promise<readonly MemoryVectorRecord[]>;
  /** Additive priors applied by the scope loader; used here only for shadowed explain rows. */
  readonly priors?: import("./scope/recall.js").ScopePriors;
  /** `recall.expansion` (plan 210 Task 3.1); absent means off. */
  readonly queryExpansion?: boolean;
  /** `recall.window`; default {@link DEFAULT_RECALL_WINDOW}. */
  readonly recallWindow?: number;
}): MemoryFabric["recall"] {
  const { loadCandidates, limits } = deps;

  function toHit({ hit, metadata }: FabricCandidate): MemoryNoteHit {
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
      ...(hit.retrieval === undefined ? {} : { retrieval: hit.retrieval }),
      ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }),
      ...(hit.recency === undefined ? {} : { recency: hit.recency }),
    };
  }

  function toExplain(hit: MemoryVectorHit, link: boolean): MemoryFabricExplainEntry {
    return {
      id: hit.id,
      score: hit.score,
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
    if (
      recallOptions.tRef &&
      (!Number.isFinite(Date.parse(recallOptions.tRef.from)) ||
        !Number.isFinite(Date.parse(recallOptions.tRef.to)) ||
        Date.parse(recallOptions.tRef.from) >= Date.parse(recallOptions.tRef.to))
    ) {
      throw new MemoryValidationError("tRef must be a valid increasing timestamp interval");
    }
    const from = resolveDateBound(recallOptions.from, "from");
    const to = resolveDateBound(recallOptions.to, "to");
    if (from !== undefined && to !== undefined && from > to) throw new MemoryValidationError("from must not be after to");
    const timeOrder = recallOptions.order === "time";
    if (recallOptions.order !== undefined && !timeOrder && recallOptions.order !== "relevance")
      throw new MemoryValidationError('order must be "relevance" or "time"');
    const kinds = resolveRecallKinds(recallOptions.kinds);
    const preferSemantic =
      kinds.has("episode") && kinds.size > 1 && !timeOrder && from === undefined && to === undefined && !recallOptions.tRef;
    const asOfMs = resolveRecallAsOf(recallOptions.asOf);
    const topK = resolveMemoryLimits({ topK: recallOptions.topK ?? limits.topK }).topK;
    const budget = resolveBudget(recallOptions.budget);
    const searchQuery = deps.queryExpansion === true ? expandLexicalQuery(query) : query;
    // Alternates add query terms, and the store's coverage is matched terms over query terms. Scale the floor by the
    // share of terms that are the caller's own, so the same threshold keeps its meaning ("how much of the question").
    const floorScale = searchQuery === query ? 1 : lexicalTerms(query).size / Math.max(1, lexicalTerms(searchQuery).size);
    const loaded = await loadCandidates(
      searchQuery,
      kinds,
      asOfMs,
      resolveCandidateLimit(topK, deps.recallWindow),
      recallOptions.signal,
      recallOptions.scoring,
      (recallOptions.minSimilarity ?? 0.35) * floorScale,
      recallOptions.touchedPaths,
      false,
      undefined,
      preferSemantic,
    );
    // Coverage is matched terms over the expanded query; report it over the caller's own terms, the scale the floor
    // above already uses. Unscaled, a match found only through an alternate fell under `memory.recall`'s no-match
    // confidence and the tool abstained, so expansion never reached the agent (plan 210 Task 2).
    const candidates =
      floorScale === 1
        ? loaded.candidates
        : loaded.candidates.map((candidate) =>
            candidate.hit.coverage === undefined
              ? candidate
              : { ...candidate, hit: { ...candidate.hit, coverage: Math.min(1, candidate.hit.coverage / floorScale) } },
          );

    const eligible = candidates.filter((candidate) => {
      if (!inWindow(candidate, from, to)) return false;
      if (!recallOptions.tRef) return true;
      const time = candidate.metadata.tRef ?? candidate.hit.createdAt;
      return Date.parse(time) >= Date.parse(recallOptions.tRef.from) && Date.parse(time) < Date.parse(recallOptions.tRef.to);
    });
    if (preferSemantic) preferSemanticCandidates(eligible);
    const chosen = new Map<string, ChosenHit>();
    for (const candidate of eligible.slice(0, topK)) chosen.set(candidate.hit.id, { candidate, link: false });

    const ids = [...new Set([...chosen.values()].flatMap(({ candidate }) => (candidate.metadata.links ?? []).map((link) => link.id)))]
      .filter((id) => !chosen.has(id))
      .slice(0, topK);
    const linked = ids.length
      ? deps.getNotes === undefined
        ? await deps.memory.get(ids, { signal: recallOptions.signal })
        : await deps.getNotes(ids, recallOptions.signal)
      : [];
    const byId = new Map<string, FabricCandidate>();
    for (const record of linked) {
      const metadata = parseMemoryNoteMetadata(record.metadata);
      if (
        !metadata ||
        !kinds.has(metadata.kind) ||
        !isMemoryNoteValidAt(metadata, asOfMs) ||
        !isActiveNote(metadata, { asOfMs, allowCandidate: true })
      )
        continue;
      if (!inWindow({ hit: { ...record, score: 0 }, metadata }, from, to)) continue;
      if (recallOptions.tRef) {
        const time = metadata.tRef ?? record.createdAt;
        if (Date.parse(time) < Date.parse(recallOptions.tRef.from) || Date.parse(time) >= Date.parse(recallOptions.tRef.to)) continue;
      }
      byId.set(record.id, { hit: { ...record, score: 0 }, metadata });
    }
    let expansions = 0;
    for (const { candidate } of [...chosen.values()]) {
      if (expansions >= topK) break;
      for (const link of candidate.metadata.links ?? []) {
        if (expansions >= topK) break;
        if (chosen.has(link.id)) continue;
        const target = byId.get(link.id);
        if (target === undefined) continue;
        chosen.set(link.id, { candidate: target, link: true });
        expansions += 1;
      }
    }

    // Archive search (plan 188.4 Task 4): an explicit flag, or a weak active result, also looks at
    // archived notes. They never mix into the active ranking: they are appended after it.
    const bestActive = candidates.length === 0 ? 0 : baseScore(candidates[0]!.hit);
    const archivedCap = recallOptions.includeArchived === true ? topK : MAX_ARCHIVED_HITS;
    const searchArchives =
      recallOptions.includeArchived === true || (recallOptions.archiveSearch !== false && bestActive < ARCHIVE_SEARCH_COVERAGE);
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
      );
      const archived = archivedLoaded.candidates.filter(
        (candidate) => candidate.metadata.status === "archived" && inWindow(candidate, from, to),
      );
      if (preferSemantic) preferSemanticCandidates(archived);
      for (const candidate of archived.slice(0, archivedCap)) {
        archivedChosen.push({ candidate, link: false });
      }
    }

    // Time order is by resolved event date, oldest first; the relevance tie-break keeps it stable.
    const byTime = (a: ChosenHit, b: ChosenHit) =>
      noteTime(a.candidate.metadata, a.candidate.hit.createdAt) - noteTime(b.candidate.metadata, b.candidate.hit.createdAt) ||
      b.candidate.hit.score - a.candidate.hit.score;
    const ranked = timeOrder
      ? [[...chosen.values()].sort(byTime), [...archivedChosen].sort(byTime)].flat()
      : [...verifiedFirst([...chosen.values()]), ...archivedChosen];
    // Group before selection so a same-subject history competes for the budget as one unit, not as
    // unrelated hits. An explicit time order keeps its chronological contract and is not regrouped.
    const rankedById = new Map(ranked.map((item) => [item.candidate.hit.id, item]));
    const rankedHits = timeOrder ? [] : ranked.map((item) => toHit(item.candidate));
    if (preferSemantic) preferSemanticNotes(rankedHits, (hit) => hit);
    const ordered = timeOrder ? ranked : groupRecallHits(rankedHits).map((hit) => rankedById.get(hit.id)!);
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
      const hit = toHit(candidate);
      hits.push(hit);
      explain.push({
        ...toExplain(candidate.hit, link),
        ...(candidate.metadata.links === undefined ? {} : { links: candidate.metadata.links }),
      });
    }
    explain.push(...shadowedExplain(loaded.shadowed, deps.priors ?? DEFAULT_SCOPE_PRIORS, recallOptions.touchedPaths ?? []));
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
    return { hits: timeOrder ? hits : groupRecallHits(hits), explain };
  };
}
