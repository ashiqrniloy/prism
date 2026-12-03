/**
 * The association index read: bounded spreading activation and episode completion (plan 219.1 Task 6, design §5.11
 * stages 5–6, I15).
 *
 * The index itself lives in the store beside the lexical index (memory-core `association.ts`): edges from a note to the
 * entities and participants its writer named, to its explicit links, and to the ids it cites (`sourceEntryIds`, lineage
 * sources). A cited id that is no long-term note (an STM record, a session entry) is a hub where an episode and the
 * notes written from the same records meet.
 *
 * From the top `seeds` hits, activation spreads at most `hops` hops (two by default): each hop carries the source's
 * activation (a seed starts at its relevance) times its fan strength, ACT-R's `S − ln(fan)` floored at 0 and divided
 * by `S` so a node of fan 1 passes everything and a node of fan ≥ e^S passes nothing. At most `maxNodes` nodes are
 * read, all from the index: no note is read while spreading. What a note receives, capped at 1, is its `association`
 * term, so a neighbour the query never matched (relevance 0) can enter the result only inside `priorBand`.
 */
import { associationNoteId, MemoryValidationError, noteAssociationNode } from "@arnilo/prism-memory-system/core";
import type { AssociationNeighbours } from "@arnilo/prism-memory-system/core";
import type { MemoryNoteMetadata } from "../types.js";

export interface AssociationConfig {
  readonly enabled: boolean;
  /** Top hits by relevance that activation spreads from. */
  readonly seeds: number;
  /** Hops from a seed, 1 or 2. */
  readonly hops: number;
  /** Index nodes read at most per recall, across every scope. */
  readonly maxNodes: number;
}

/** `true`/`false`, or an object (`enabled` defaults to true there, so a resolved config is a valid input). */
export type AssociationConfigInput =
  | boolean
  | { readonly enabled?: boolean; readonly seeds?: number; readonly hops?: number; readonly maxNodes?: number };

export const DEFAULT_ASSOCIATION_SEEDS = 5;
export const DEFAULT_ASSOCIATION_HOPS = 2;
/** Two hops is the design's bound (I15): past it, spreading becomes a graph walk with no fixed cost. */
export const MAX_ASSOCIATION_HOPS = 2;
export const DEFAULT_ASSOCIATION_MAX_NODES = 64;
/** ACT-R's maximum associative strength `S`: a node joined to e^S (64) or more others spreads nothing. */
export const ASSOCIATION_STRENGTH = Math.log(64);
/** Members an episode hit lists at most. */
export const MAX_EPISODE_MEMBERS = 16;

export const DEFAULT_ASSOCIATION_CONFIG: AssociationConfig = Object.freeze({
  enabled: true,
  seeds: DEFAULT_ASSOCIATION_SEEDS,
  hops: DEFAULT_ASSOCIATION_HOPS,
  maxNodes: DEFAULT_ASSOCIATION_MAX_NODES,
});

function positiveInteger(value: unknown, label: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new MemoryValidationError(`${label} must be an integer in [1,${max}]`);
  return value;
}

export function resolveAssociationConfig(value: unknown): AssociationConfig {
  if (value === undefined || value === true) return DEFAULT_ASSOCIATION_CONFIG;
  if (value === false) return Object.freeze({ ...DEFAULT_ASSOCIATION_CONFIG, enabled: false });
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MemoryValidationError("retrieval.association must be a boolean or an object");
  const keys = ["enabled", "seeds", "hops", "maxNodes"];
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) throw new MemoryValidationError(`retrieval.association has unknown field ${unknown.join(", ")}`);
  const input = value as Record<string, unknown>;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean")
    throw new MemoryValidationError("retrieval.association.enabled must be a boolean");
  // seeds and maxNodes: the host's value is the cap (plan 239). hops: two is the design bound.
  return Object.freeze({
    enabled: input.enabled !== false,
    seeds: positiveInteger(input.seeds, "retrieval.association.seeds", DEFAULT_ASSOCIATION_SEEDS),
    hops: positiveInteger(input.hops, "retrieval.association.hops", DEFAULT_ASSOCIATION_HOPS, MAX_ASSOCIATION_HOPS),
    maxNodes: positiveInteger(input.maxNodes, "retrieval.association.maxNodes", DEFAULT_ASSOCIATION_MAX_NODES),
  });
}

/** The share of activation a node passes on: `max(0, S − ln fan) / S`, in [0,1]. */
export function fanStrength(fan: number): number {
  if (!Number.isFinite(fan) || fan < 1) return 0;
  return Math.max(0, ASSOCIATION_STRENGTH - Math.log(fan)) / ASSOCIATION_STRENGTH;
}

/** One seed: a hit's note id and its relevance on the shared [0,1] scale. */
export interface AssociationSeed {
  readonly id: string;
  readonly relevance: number;
}

/** Reads the neighbours of index nodes; one call per hop. */
export type AssociationReader = (nodes: readonly string[], perNode: number) => Promise<readonly AssociationNeighbours[]>;

export interface SpreadResult {
  /** What each reached note received, in (0,1]; a note nothing reached is absent. */
  readonly values: ReadonlyMap<string, number>;
  /** Index nodes read. */
  readonly reads: number;
}

/**
 * Bounded spreading activation from `seeds` over one scope's index. `budget` is the number of nodes this call may
 * read; the frontier is expanded best-first, so a cut budget drops the weakest nodes.
 */
export async function spreadActivation(
  seeds: readonly AssociationSeed[],
  read: AssociationReader,
  options: { readonly hops: number; readonly budget: number; readonly perNode: number },
): Promise<SpreadResult> {
  const received = new Map<string, number>();
  let frontier = new Map<string, number>();
  for (const seed of seeds) {
    const node = noteAssociationNode(seed.id);
    const relevance = Number.isFinite(seed.relevance) ? Math.min(1, Math.max(0, seed.relevance)) : 0;
    if (relevance > 0) frontier.set(node, Math.max(frontier.get(node) ?? 0, relevance));
  }
  const visited = new Set(frontier.keys());
  let reads = 0;
  for (let hop = 0; hop < options.hops && frontier.size > 0; hop += 1) {
    const room = options.budget - reads;
    if (room <= 0) break;
    const nodes = [...frontier]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, room)
      .map(([node]) => node);
    const read_ = await read(nodes, options.perNode);
    reads += nodes.length;
    const next = new Map<string, number>();
    for (const { node, fan, neighbours } of read_) {
      const passed = (frontier.get(node) ?? 0) * fanStrength(fan);
      if (passed <= 0) continue;
      for (const neighbour of neighbours) {
        received.set(neighbour, (received.get(neighbour) ?? 0) + passed);
        if (!visited.has(neighbour)) next.set(neighbour, (next.get(neighbour) ?? 0) + passed);
      }
    }
    for (const node of next.keys()) visited.add(node);
    frontier = next;
  }
  const values = new Map<string, number>();
  for (const [node, value] of received) {
    const id = associationNoteId(node);
    if (id !== undefined && value > 0) values.set(id, Math.min(1, value));
  }
  return { values, reads };
}

// --- Episode completion ------------------------------------------------------------------------------------------

/** A note as episode completion sees it: its id and the fields that join it to an episode. */
export interface EpisodeCompletionNote {
  readonly id: string;
  readonly metadata: Pick<MemoryNoteMetadata, "kind" | "episode" | "sourceEntryIds" | "links">;
}

/** An episode pointer on a member hit, and the member list on an episode hit. */
export interface EpisodeCompletion {
  readonly episodeOf?: { readonly id: string; readonly title: string };
  readonly members?: readonly string[];
}

/** The ids a note cites or links: its own edges to other notes and to the records it was written from. */
function cited(note: EpisodeCompletionNote): Set<string> {
  return new Set([...(note.metadata.sourceEntryIds ?? []), ...(note.metadata.links ?? []).map((link) => link.id)]);
}

/**
 * Episode completion over what this recall already holds, in rank order: its candidates and the neighbours the spread
 * brought in, every one eligibility-checked, so no store query and no id the recall could not return. A note is an
 * episode's member when the episode cites it, it cites the episode, or both were written from one record. Each member
 * hit points to its best-placed episode; each episode hit lists up to {@link MAX_EPISODE_MEMBERS} member ids.
 */
export function completeEpisodes(notes: readonly EpisodeCompletionNote[]): Map<string, EpisodeCompletion> {
  const episodes = notes.filter((note) => note.metadata.kind === "episode" && note.metadata.episode !== undefined);
  const out = new Map<string, EpisodeCompletion>();
  if (episodes.length === 0) return out;
  const citedBy = new Map(notes.map((note) => [note.id, cited(note)]));
  for (const episode of episodes) {
    const sources = citedBy.get(episode.id)!;
    const members = new Set<string>();
    for (const note of notes) {
      if (note.id === episode.id || note.metadata.kind === "episode") continue;
      const own = citedBy.get(note.id)!;
      if (sources.has(note.id) || own.has(episode.id) || [...own].some((id) => sources.has(id))) members.add(note.id);
    }
    const ids = [...members].sort().slice(0, MAX_EPISODE_MEMBERS);
    if (ids.length > 0) out.set(episode.id, { ...(out.get(episode.id) ?? {}), members: ids });
    for (const id of members) {
      const entry = out.get(id) ?? {};
      if (entry.episodeOf === undefined) out.set(id, { ...entry, episodeOf: { id: episode.id, title: episode.metadata.episode!.title } });
    }
  }
  return out;
}
