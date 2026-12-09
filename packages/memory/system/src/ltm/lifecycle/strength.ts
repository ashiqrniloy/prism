/**
 * The two strengths of a note (plan 188.4 Task 3, Bjork & Bjork 1992).
 *
 * Storage strength S only accumulates evidence of value — being explicit, used across sessions,
 * helpful, outcome-tagged — and a user correction is the only thing that lowers it. Retrieval
 * strength R is ACT-R base-level activation over the use log, measured in scope sessions since each
 * use, so a project left alone does not decay while another project runs (D7). Recall reads them as the
 * `storage`, `retrieval` and `decay` terms of one bounded activation score (`retrieval/activation.ts`, plan 219.1
 * Task 4); none can override relevance on its own (D8).
 */
import type { MemoryNoteKind, MemoryNoteMetadata, MemoryNoteUseEvent } from "../types.js";

/** How much each kind of note is expected to be needed again; a lower `d` forgets slower. */
export type MemoryNoteDecay = Readonly<Record<MemoryNoteKind, number>>;

/** Coefficients of `S = explicit + sessions·log(1+useSessions) + helpful − harmful + outcome`. */
export interface StorageWeights {
  readonly explicit: number;
  readonly sessions: number;
  readonly helpful: number;
  readonly harmful: number;
  readonly outcome: number;
}

/** The positive term of S is bounded in practice; the cap keeps a hostile counter from inflating it. */
export const MAX_STORAGE_WEIGHT = 10;

/**
 * Provisional per-kind decay (plan 188.6 fits these): episodes are one-off, a preference outlives
 * both; `file` takes the fact value because the plan does not name it.
 */
export const DEFAULT_DECAY: MemoryNoteDecay = Object.freeze({
  episode: 0.8,
  fact: 0.4,
  preference: 0.2,
  procedure: 0.4,
  // A standing decision outlives a fact, like a preference.
  decision: 0.2,
  file: 0.4,
  // Verbatim history is detail, not a lesson: it fades faster than a fact but slower than an episode.
  exchange: 0.5,
  // A trigger's strength is its pairings and misses (plan 220 Task 4); decay only paces its recall rank, as a procedure's.
  trigger: 0.4,
});

export const DEFAULT_STORAGE_WEIGHTS: StorageWeights = Object.freeze({
  explicit: 1,
  sessions: 0.5,
  helpful: 0.5,
  harmful: 1,
  outcome: 0.5,
});

/** The logistic function: every prior lands in (0,1) whatever the strength is. */
export function logistic(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function term(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/**
 * `S = a·explicit + b·log(1+useSessions) + c·helpful − d·harmful + e·outcome`, clamped at 0. A procedure's
 * `successes` add to `helpful` and its `failures` to `harmful`.
 * `explicit` and `outcome` are the two `prism.promotion` signals the consolidation pass records.
 */
export function storageStrength(
  metadata: Pick<MemoryNoteMetadata, "useSessions" | "helpful" | "harmful" | "promotion"> & Pick<Partial<MemoryNoteMetadata>, "procedure">,
  weights: StorageWeights = DEFAULT_STORAGE_WEIGHTS,
): number {
  const signals = metadata.promotion?.signals;
  // A procedure's outcomes are its helpful and harmful evidence (plan 220 Task 2): a pass after use, a failure after use.
  const procedure = metadata.procedure;
  const strength =
    weights.explicit * term(signals?.explicit) +
    weights.sessions * Math.log(1 + count(metadata.useSessions)) +
    weights.helpful * (count(metadata.helpful) + count(procedure?.successes)) -
    weights.harmful * (count(metadata.harmful) + count(procedure?.failures)) +
    weights.outcome * term(signals?.outcome);
  return Math.max(0, strength);
}

/** The use log plus the counter: the terms { age, weight } of the activation sum. */
function activationAges(uses: readonly MemoryNoteUseEvent[] | undefined, clock: number): number[] {
  const now = Number.isFinite(clock) && clock > 0 ? Math.floor(clock) : 0;
  return (uses ?? []).map((use) => Math.max(1, now - (Number.isFinite(use.s) ? use.s : 0) + 1));
}

/**
 * Uses older than the 32-event log, approximated by Petrov (2006): `n` events evenly spaced between
 * the oldest logged age and the note's creation ordinal (0), summed as an integral of `t^-d`.
 */
function unloggedActivation(missing: number, ages: readonly number[], clock: number, d: number): number {
  const now = Number.isFinite(clock) && clock > 0 ? Math.floor(clock) : 0;
  const oldest = now + 1;
  const newest = ages.length === 0 ? oldest : Math.max(...ages);
  if (oldest <= newest) return missing * oldest ** -d;
  if (d === 1) return (missing / (oldest - newest)) * Math.log(oldest / newest);
  return (missing / (oldest - newest)) * ((oldest ** (1 - d) - newest ** (1 - d)) / (1 - d));
}

/**
 * `R = ln Σ (clock − s + 1)^(−d)` over the use log, with `clock` the scope-session ordinal (Task 2).
 * A note with no use counts one use at its creation ordinal (0 for a note written before the clock
 * existed), so an unused note still has a floor to fall from.
 */
export function retrievalStrength(
  metadata: Pick<MemoryNoteMetadata, "uses" | "useSessions" | "created">,
  clock: number,
  d: number,
): number {
  const decay = Number.isFinite(d) && d > 0 && d < 1 ? d : DEFAULT_DECAY.fact;
  const ages = activationAges(metadata.uses, clock);
  let total = ages.reduce((sum, age) => sum + age ** -decay, 0);
  const missing = Math.max(0, count(metadata.useSessions) - ages.length);
  if (missing > 0) total += unloggedActivation(missing, ages, clock, decay);
  // No use at all: one use at the creation ordinal, so a newly written note starts recent.
  if (ages.length === 0 && missing === 0) total += Math.max(1, Math.floor(clock) - (metadata.created ?? 0) + 1) ** -decay;
  return Math.log(total);
}

/**
 * S normalised to [0,1) for the core `importance` column (D14): a note with no evidence scores 0,
 * an explicit note 0.5, and each extra session or helpful turn adds less than the one before.
 */
export function noteImportance(strength: number): number {
  const value = Number.isFinite(strength) && strength > 0 ? strength : 0;
  return value / (1 + value);
}
