/**
 * Union recall across the active memory scopes (plan 188.2 Task 4; one activation score since plan 219.1 Task 4).
 *
 * Each scope keeps its own `Memory` (and therefore its own tenant/resource/thread isolation), so the union is built by
 * querying every scope with the union lexical statistics, which puts every scope's relevance on one [0,1] scale (I14).
 * Key shadowing drops a wider scope's note when a narrower scope holds the same key. Then one `activate()` ranks the
 * rest: relevance plus a prior bounded to `ltm.retrieval.priorBand` (scope level, strengths and decay). One scope and
 * several scopes run the same code (D1, D2).
 *
 * Before ranking, activation spreads from the best hits over each scope's association index (plan 219.1 Task 6). A
 * note it reaches that the query did not match is read through the scope's own `Memory` and checked like any hit
 * (kind, validity, status, invalidation and consent), then ranked with relevance 0: it can enter only inside the band.
 */
import { type LexicalStats, mergeLexicalStats, type RecallScoringOptions } from "@arnilo/prism-memory-system/core";
import { isActiveNote } from "../lifecycle/index.js";
import type { FabricCandidate } from "../recall.js";
import { type ActivationConfig, type ActivationContext, activate, relevanceOf } from "../retrieval/activation.js";
import { completeEpisodes, spreadActivation } from "../retrieval/association.js";
import { type AppliedTimeCue, type QueryTimeCue, resolveTimeCue } from "../retrieval/cues.js";
import {
  type FabricScopeLevel,
  isMemoryNoteValidAt,
  type MemoryFabricExplainEntry,
  type MemoryNoteMetadata,
  type MemoryNoteScope,
  parseMemoryNoteMetadata,
} from "../types.js";

/** Narrowest first: a lower index wins key shadowing. A private project note beats a shared team note. */
export const SCOPE_DEPTH: readonly MemoryNoteScope[] = ["path", "project", "team", "agent", "user"];

export function scopeOf(candidate: FabricCandidate): MemoryNoteScope {
  return candidate.metadata.scope ?? "project";
}

/** What shadows what: a note's `key`. */
function shadowKey(metadata: MemoryNoteMetadata): string | undefined {
  return metadata.key;
}

/** One hit dropped because a narrower scope holds the same `key`. */
export interface ShadowedCandidate {
  readonly candidate: FabricCandidate;
  readonly byId: string;
}

export interface ScopeRecallResult {
  readonly candidates: readonly FabricCandidate[];
  readonly shadowed: readonly ShadowedCandidate[];
  /** The interval the time cue applied, when it resolved and `ltm.retrieval.time` is on. */
  readonly time?: AppliedTimeCue;
}

/** The query cues one recall ranks with (plan 219.1 Task 5); each enters only as an activation term. */
export interface RecallCues {
  readonly time?: QueryTimeCue;
  /** The session clock an anchor's "after" interval runs to (ms). */
  readonly reference?: number;
  readonly context?: readonly string[];
  /** The note ids the session's episode primed (plan 220 Task 5), for the `priming` activation term. */
  readonly primed?: readonly string[];
}

/** Lexical recall inputs the loader passes to every scope: union statistics and the caller's synonym groups. */
export interface ScopeLexicalRecall {
  readonly stats?: import("@arnilo/prism-memory-system/core").LexicalStats;
  readonly groups?: readonly (readonly string[])[];
}

/** A scope loader: one `Memory` per active storage level. */
export type ScopeCandidateLoader = (
  query: string,
  kinds: ReadonlySet<import("../types.js").MemoryNoteKind>,
  asOfMs: number,
  limit: number,
  signal?: AbortSignal,
  scoring?: RecallScoringOptions,
  minSimilarity?: number,
  touchedPaths?: readonly string[],
  allowArchived?: boolean,
  window?: { readonly from?: number; readonly to?: number },
  preferSemantic?: boolean,
  lexical?: ScopeLexicalRecall,
  cues?: RecallCues,
) => Promise<ScopeRecallResult>;

export interface ScopeRecallScope {
  readonly level: FabricScopeLevel;
  readonly memory: import("@arnilo/prism-memory-system/core").Memory;
}

/** A checked-in team note may carry no scope of its own: the store it lives in is the level. */
function levelledCandidate(level: FabricScopeLevel, candidate: FabricCandidate): FabricCandidate {
  return level === "team" && candidate.metadata.scope === undefined
    ? { ...candidate, metadata: { ...candidate.metadata, scope: "team" as const } }
    : candidate;
}

export function createScopeRecall(deps: {
  readonly scopes: readonly ScopeRecallScope[];
  readonly recallCandidates: (
    query: string,
    kinds: ReadonlySet<import("../types.js").MemoryNoteKind>,
    asOfMs: number,
    limit: number,
    signal?: AbortSignal,
    scoring?: RecallScoringOptions,
    minSimilarity?: number,
    source?: import("@arnilo/prism-memory-system/core").Memory,
    allowArchived?: boolean,
    window?: { readonly from?: number; readonly to?: number },
    preferSemantic?: boolean,
    lexical?: ScopeLexicalRecall,
  ) => Promise<FabricCandidate[]>;
  /** `ltm.retrieval`'s band, term weights and scope level values. */
  readonly activation: ActivationConfig;
  /** The strength terms' inputs, read once per recall; absent (no lifecycle) leaves those terms inactive. */
  readonly strength?: () => ActivationContext["strength"];
}): ScopeCandidateLoader {
  const { scopes, recallCandidates, activation, strength } = deps;

  return async function load(
    query,
    kinds,
    asOfMs,
    limit,
    signal,
    scoring,
    minSimilarity,
    touchedPaths = [],
    allowArchived = false,
    window,
    preferSemantic,
    lexical,
    cues,
  ) {
    // Several scopes score lexical hits with IDF over their union (I14), so a scope's scores share one scale.
    const stats =
      scopes.length > 1 && scopes.every((scope) => scope.memory.lexicalStats !== undefined)
        ? await Promise.all(scopes.map((scope) => scope.memory.lexicalStats!(query, signal === undefined ? {} : { signal })))
        : undefined;
    const merged = stats?.every((one) => one !== undefined) ? mergeLexicalStats(stats as LexicalStats[]) : undefined;
    const scopeLexical: ScopeLexicalRecall | undefined =
      merged === undefined && lexical === undefined
        ? undefined
        : { ...(lexical ?? {}), ...(merged === undefined ? {} : { stats: merged }) };
    const perScope = await Promise.all(
      scopes.map(async (scope) => ({
        level: scope.level,
        memory: scope.memory,
        candidates: (
          await recallCandidates(
            query,
            kinds,
            asOfMs,
            limit,
            signal,
            scoring,
            minSimilarity,
            scope.memory,
            allowArchived,
            window,
            preferSemantic,
            scopeLexical,
          )
        ).map((candidate) => levelledCandidate(scope.level, candidate)),
      })),
    );
    const all = perScope.flatMap((scope) =>
      scope.candidates.map((candidate) => ({ candidate, retrieval: scope.memory.retrieval ?? "lexical" })),
    );
    // Spreading activation (plan 219.1 Task 6): the active recall only; an archive search ranks by its own match.
    const association = new Map<string, number>();
    if (activation.association.enabled && !allowArchived) {
      const seeds = all
        .map(({ candidate, retrieval }, index) => ({ candidate, relevance: relevanceOf(candidate.hit, retrieval), index }))
        .sort((a, b) => b.relevance - a.relevance || a.index - b.index)
        .slice(0, activation.association.seeds);
      const known = new Set(all.map(({ candidate }) => candidate.hit.id));
      let budget = activation.association.maxNodes;
      for (const scope of perScope) {
        const read = scope.memory.associations;
        const own = seeds.filter(({ candidate }) => scope.candidates.includes(candidate));
        if (read === undefined || own.length === 0 || budget <= 0) continue;
        const spread = await spreadActivation(
          own.map(({ candidate, relevance }) => ({ id: candidate.hit.id, relevance })),
          async (nodes, perNode) => (await read.call(scope.memory, nodes, { perNode, ...(signal === undefined ? {} : { signal }) })) ?? [],
          { hops: activation.association.hops, budget, perNode: activation.association.maxNodes },
        );
        budget -= spread.reads;
        for (const [id, value] of spread.values) association.set(id, Math.min(1, (association.get(id) ?? 0) + value));
        // Neighbours the query did not match: read through the scope's Memory and checked like any hit.
        const missing = [...spread.values]
          .filter(([id]) => !known.has(id))
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .slice(0, limit)
          .map(([id]) => id);
        if (missing.length === 0) continue;
        for (const record of await scope.memory.get(missing, signal === undefined ? {} : { signal })) {
          const metadata = parseMemoryNoteMetadata(record.metadata);
          if (
            metadata === undefined ||
            known.has(record.id) ||
            !kinds.has(metadata.kind) ||
            !isMemoryNoteValidAt(metadata, asOfMs) ||
            !isActiveNote(metadata, { asOfMs, allowCandidate: true })
          )
            continue;
          known.add(record.id);
          all.push({
            candidate: levelledCandidate(scope.level, { hit: { ...record, score: 0 }, metadata, associated: true }),
            retrieval: scope.memory.retrieval ?? "lexical",
          });
        }
      }
    }
    const strengthTerms = strength?.();
    // An episode anchor resolves against the episodes this recall already loaded: no store query (plan 219.1 Task 5).
    const time =
      cues?.time === undefined
        ? undefined
        : resolveTimeCue(
            cues.time,
            all.flatMap(({ candidate, retrieval }) =>
              candidate.metadata.episode === undefined
                ? []
                : [
                    {
                      id: candidate.hit.id,
                      title: candidate.metadata.episode.title,
                      startedAt: candidate.metadata.episode.startedAt,
                      endedAt: candidate.metadata.episode.endedAt,
                      relevance: relevanceOf(candidate.hit, retrieval),
                    },
                  ],
            ),
            cues.reference ?? Date.now(),
            activation.time,
          );
    const contextTerms = activation.context.enabled ? (cues?.context ?? []) : [];
    const ranked = activate(all, {
      config: activation,
      touchedPaths,
      ...(strengthTerms === undefined ? {} : { strength: strengthTerms }),
      ...(time === undefined ? {} : { time }),
      ...(contextTerms.length === 0 ? {} : { contextTerms }),
      ...(association.size === 0 ? {} : { association }),
      ...(cues?.primed === undefined || cues.primed.length === 0 ? {} : { primed: new Set(cues.primed) }),
    });
    // Key shadowing: the narrowest scope wins, regardless of rank. A note without a key never shadows.
    const winners = new Map<string, FabricCandidate>();
    const shadowed: ShadowedCandidate[] = [];
    for (const level of SCOPE_DEPTH) {
      for (const candidate of ranked.filter((item) => scopeOf(item) === level)) {
        const key = shadowKey(candidate.metadata);
        if (key === undefined) continue;
        const winner = winners.get(key);
        if (winner === undefined) {
          winners.set(key, candidate);
          continue;
        }
        // Only a wider scope loses to the winner; two notes in one scope with the same key both stay.
        if (SCOPE_DEPTH.indexOf(scopeOf(winner)) < SCOPE_DEPTH.indexOf(level)) {
          shadowed.push({ candidate, byId: winner.hit.id });
        }
      }
    }
    const dropped = new Set(shadowed.map(({ candidate }) => candidate));
    const kept = ranked.filter((candidate) => !dropped.has(candidate));
    // Episode completion over what this recall holds (plan 219.1 Task 6): no store query.
    const completion = completeEpisodes(kept.map((candidate) => ({ id: candidate.hit.id, metadata: candidate.metadata })));
    const candidates =
      completion.size === 0
        ? kept
        : kept.map((candidate) => {
            const found = completion.get(candidate.hit.id);
            return found === undefined ? candidate : { ...candidate, completion: found };
          });
    return { candidates, shadowed, ...(time === undefined ? {} : { time }) };
  };
}

/**
 * Two-pass budget selection: the best hit of every scope that has one is reserved first, then the
 * rest fill by rank. The best overall hit is always returned, even when it alone exceeds the budget.
 */
export function selectWithScopeReserve<T>(
  ranked: readonly T[],
  options: {
    readonly budget?: number;
    readonly limit?: number;
    readonly tokens: (item: T) => number;
    readonly level: (item: T) => string;
  },
): T[] {
  const pool = options.limit === undefined ? ranked : ranked.slice(0, options.limit);
  if (pool.length === 0) return [];
  if (options.budget === undefined) return [...pool];
  const picked = new Set<T>();
  const levels = new Set<string>();
  let used = 0;
  const add = (item: T): void => {
    picked.add(item);
    used += options.tokens(item);
  };
  // Reserve one slot per scope, in rank order; a scope whose best hit does not fit is skipped.
  for (const item of pool) {
    const level = options.level(item);
    if (levels.has(level)) continue;
    levels.add(level);
    if (picked.size > 0 && used + options.tokens(item) > options.budget) continue;
    add(item);
  }
  // Fill the rest by rank; the first hit that does not fit ends the prefix (the old budget rule).
  for (const item of pool) {
    if (picked.has(item)) continue;
    if (used + options.tokens(item) > options.budget) break;
    add(item);
  }
  return pool.filter((item) => picked.has(item));
}

/** Explain rows for hits that lost to a narrower scope's key; kept for diagnosis, never returned as hits. */
export function shadowedExplain(shadowed: readonly ShadowedCandidate[]): MemoryFabricExplainEntry[] {
  return shadowed.map(({ candidate, byId }) => ({
    id: candidate.hit.id,
    score: candidate.hit.score,
    ...activationExplain(candidate),
    link: false,
    valid: true,
    shadowedBy: byId,
  }));
}

/** The explain fields of an activated candidate: relevance, confidence and each term's contribution to the prior. */
export function activationExplain(
  candidate: Pick<FabricCandidate, "hit" | "activation">,
): Pick<MemoryFabricExplainEntry, "relevance" | "confidence" | "terms"> {
  return {
    ...(candidate.activation === undefined ? {} : { relevance: candidate.activation.relevance, terms: candidate.activation.terms }),
    ...(candidate.hit.coverage === undefined ? {} : { confidence: candidate.hit.coverage }),
  };
}
