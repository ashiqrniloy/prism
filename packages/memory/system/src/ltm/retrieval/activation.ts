/**
 * One bounded activation score (plan 219.1 Task 4, design §5.11 I13).
 *
 * `activation = relevance + min(priorBand, prior)`. Relevance is the store's own score on one [0,1] scale: BM25F over
 * the union statistics of the active scopes (Task 3) for a lexical store, the normalised RRF of its two legs for a
 * hybrid one. Every other signal is a term with a value in [0,1] and a non-negative weight. The prior is the
 * weight-averaged term values times `priorBand`, so it never leaves `[0, priorBand]`: a hit whose relevance is more
 * than `priorBand` below another's can never outrank it.
 *
 * One scope and several scopes run this same function (fixes D1 and D2). Eligibility (status, validity, ACL,
 * generation) is decided before a candidate reaches here, so no term can lift an ineligible note.
 */
import { MemoryValidationError, type MemoryVectorHit } from "@arnilo/prism-memory-system/core";
import {
  DEFAULT_DECAY,
  DEFAULT_STORAGE_WEIGHTS,
  type MemoryNoteDecay,
  noteImportance,
  type StorageWeights,
  storageStrength,
} from "../lifecycle/strength.js";
import { globMatches } from "../scope/glob.js";
import type { MemoryNoteMetadata, MemoryNoteScope } from "../types.js";
import {
  type AssociationConfig,
  type AssociationConfigInput,
  DEFAULT_ASSOCIATION_CONFIG,
  resolveAssociationConfig,
} from "./association.js";
import { DEFAULT_METAMEMORY_CONFIG, type MetamemoryConfig, type MetamemoryConfigInput, resolveMetamemoryConfig } from "./confidence.js";
import {
  type AppliedTimeCue,
  type ContextCueConfig,
  type ContextCueConfigInput,
  contextValue,
  DEFAULT_CONTEXT_CUE_CONFIG,
  DEFAULT_TIME_CUE_CONFIG,
  noteTimeSpan,
  resolveContextCueConfig,
  resolveTimeCueConfig,
  type TimeCueConfig,
  type TimeCueConfigInput,
  timeProximity,
} from "./cues.js";
import { DEFAULT_RECALL_MODES_CONFIG, type RecallModesConfig, type RecallModesConfigInput, resolveRecallModesConfig } from "./modes.js";

/**
 * Every activation term, in explain order. `time` and `context` are the query cues (plan 219.1 Task 5); `association`
 * is spreading activation over the association index (Task 6); `priming` is plan 220 Task 5's episode priming.
 */
export const ACTIVATION_TERMS = ["scope", "storage", "retrieval", "decay", "time", "context", "association", "priming"] as const;
export type ActivationTerm = (typeof ACTIVATION_TERMS)[number];

/** One non-negative weight per term. Weights are relative shares of the band: the prior is their weighted mean. */
export type ActivationWeights = Readonly<Record<ActivationTerm, number>>;
/** The `scope` term's value per level, in [0,1]. `path` applies only on a touched-path glob match. */
export type ScopeLevelValues = Readonly<Record<MemoryNoteScope, number>>;

export const DEFAULT_ACTIVATION_WEIGHTS: ActivationWeights = Object.freeze({
  scope: 1,
  storage: 0.5,
  retrieval: 0.5,
  decay: 0.5,
  time: 1,
  context: 0.3,
  association: 1,
  priming: 1,
});
/** The pre-219.1 scope priors (path 0.15, project 0.1, team 0.075, agent 0.05, user 0) rescaled into [0,1]. */
export const DEFAULT_SCOPE_LEVELS: ScopeLevelValues = Object.freeze({ path: 1, project: 2 / 3, team: 0.5, agent: 1 / 3, user: 0 });
export const DEFAULT_PRIOR_BAND = 0.1;
/** The band's ceiling: past it, priors start to decide what relevance should. */
export const MAX_PRIOR_BAND = 0.25;

export interface ActivationConfig {
  readonly priorBand: number;
  readonly terms: ActivationWeights;
  readonly levels: ScopeLevelValues;
  /** The time cue (`ltm.retrieval.time`): parse time expressions into the `time` term. */
  readonly time: TimeCueConfig;
  /** The context cue (`ltm.retrieval.context`): episode scope and touched-path terms into the `context` term. */
  readonly context: ContextCueConfig;
  /** Spreading activation (`ltm.retrieval.association`) into the `association` term. */
  readonly association: AssociationConfig;
  /** Recall modes (`ltm.retrieval.modes`, plan 219.1 Task 7): `mode` on `memory.recall` and its inference. */
  readonly modes: RecallModesConfig;
  /** Metamemory (`ltm.retrieval.metamemory`, plan 219.1 Task 8): the `answer`/`partial`/`none` thresholds. */
  readonly metamemory: MetamemoryConfig;
}

export const DEFAULT_ACTIVATION_CONFIG: ActivationConfig = Object.freeze({
  priorBand: DEFAULT_PRIOR_BAND,
  terms: DEFAULT_ACTIVATION_WEIGHTS,
  levels: DEFAULT_SCOPE_LEVELS,
  time: DEFAULT_TIME_CUE_CONFIG,
  context: DEFAULT_CONTEXT_CUE_CONFIG,
  association: DEFAULT_ASSOCIATION_CONFIG,
  modes: DEFAULT_RECALL_MODES_CONFIG,
  metamemory: DEFAULT_METAMEMORY_CONFIG,
});

/** The host's `ltm.retrieval` ranking keys before defaults. */
export interface ActivationConfigInput {
  readonly priorBand?: number;
  readonly terms?: Partial<Record<ActivationTerm, number>>;
  readonly levels?: Partial<Record<MemoryNoteScope, number>>;
  readonly time?: TimeCueConfigInput;
  readonly context?: ContextCueConfigInput;
  readonly association?: AssociationConfigInput;
  readonly modes?: RecallModesConfigInput;
  readonly metamemory?: MetamemoryConfigInput;
}

const SCOPE_LEVELS: readonly MemoryNoteScope[] = ["path", "project", "team", "agent", "user"];

function plainObject(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MemoryValidationError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function number(value: unknown, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    throw new MemoryValidationError(`${label} must be a number in [0,${max}]`);
  return value;
}

export function resolveActivationConfig(input: ActivationConfigInput | undefined): ActivationConfig {
  if (input === undefined) return DEFAULT_ACTIVATION_CONFIG;
  const priorBand = input.priorBand === undefined ? DEFAULT_PRIOR_BAND : number(input.priorBand, "retrieval.priorBand", MAX_PRIOR_BAND);
  const terms: Record<ActivationTerm, number> = { ...DEFAULT_ACTIVATION_WEIGHTS };
  const termInput = plainObject(input.terms, "retrieval.terms");
  for (const [name, value] of Object.entries(termInput ?? {})) {
    if (!(ACTIVATION_TERMS as readonly string[]).includes(name))
      throw new MemoryValidationError(`retrieval.terms has unknown term ${name}`);
    terms[name as ActivationTerm] = number(value, `retrieval.terms.${name}`, Number.MAX_VALUE);
  }
  const levels: Record<MemoryNoteScope, number> = { ...DEFAULT_SCOPE_LEVELS };
  const levelInput = plainObject(input.levels, "retrieval.levels");
  for (const [name, value] of Object.entries(levelInput ?? {})) {
    if (!(SCOPE_LEVELS as readonly string[]).includes(name)) throw new MemoryValidationError(`retrieval.levels has unknown level ${name}`);
    levels[name as MemoryNoteScope] = number(value, `retrieval.levels.${name}`, 1);
  }
  return {
    priorBand,
    terms: Object.freeze(terms),
    levels: Object.freeze(levels),
    time: resolveTimeCueConfig(input.time),
    context: resolveContextCueConfig(input.context),
    association: resolveAssociationConfig(input.association),
    modes: resolveRecallModesConfig(input.modes),
    metamemory: resolveMetamemoryConfig(input.metamemory),
  };
}

/**
 * `ltm.scopes.priors` and `ltm.lifecycle.recall` moved into `ltm.retrieval` (plan 219.1 Task 4). Named, so a host
 * config written for 0.14 fails with the new path instead of an unknown-key error.
 */
export function recallPriorsMovedError(path: "scopes.priors" | "lifecycle.recall"): MemoryValidationError {
  const target =
    path === "scopes.priors"
      ? "ltm.retrieval.levels (per-level values in [0,1]; the old priors divided by 0.15) and the ltm.retrieval.terms.scope weight"
      : "the ltm.retrieval.terms storage, retrieval and decay weights";
  return new MemoryValidationError(
    `recall_priors_moved: ltm.${path} moved into one bounded activation score (plan 219.1); use ${target}, bounded by ltm.retrieval.priorBand`,
    "recall_priors_moved",
  );
}

// --- Term values -------------------------------------------------------------------------------------------------

/** The `scope` term: a `path` note earns the path value only on a touched-path glob match, otherwise the project's. */
export function scopeTerm(metadata: MemoryNoteMetadata, levels: ScopeLevelValues, touchedPaths: readonly string[]): number {
  const level = metadata.scope ?? "project";
  if (level !== "path") return levels[level];
  const globs = metadata.appliesTo ?? [];
  return globs.some((glob) => touchedPaths.some((path) => globMatches(glob, path))) ? levels.path : levels.project;
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The `storage` term: Bjork storage strength S normalised to [0,1) (`S/(1+S)`). */
export function storageTerm(
  metadata: Pick<MemoryNoteMetadata, "useSessions" | "helpful" | "harmful" | "promotion">,
  weights: StorageWeights = DEFAULT_STORAGE_WEIGHTS,
): number {
  return noteImportance(storageStrength(metadata, weights));
}

/**
 * The `retrieval` term: ACT-R base-level activation without its decay, `σ(ln n) = n/(1+n)` over the note's `n` uses.
 * Decay is the `decay` term's alone, so it is counted once.
 */
export function retrievalTerm(metadata: Pick<MemoryNoteMetadata, "uses" | "useSessions">): number {
  const uses = Math.max(metadata.uses?.length ?? 0, count(metadata.useSessions));
  return uses / (1 + uses);
}

/**
 * The `decay` term: `(clock − last + 1)^(−d)` with `d` the note kind's decay and `last` the scope-session ordinal of
 * its latest use (else its creation). A note used this session scores 1; an episode left alone fades fastest.
 */
export function decayTerm(
  metadata: Pick<MemoryNoteMetadata, "kind" | "uses" | "created">,
  clock: number,
  decay: MemoryNoteDecay = DEFAULT_DECAY,
): number {
  const d = decay[metadata.kind] ?? DEFAULT_DECAY.fact;
  const now = Number.isFinite(clock) && clock > 0 ? Math.floor(clock) : 0;
  const last = Math.max(count(metadata.created), ...(metadata.uses ?? []).map((use) => count(use.s)));
  return Math.max(1, now - last + 1) ** -d;
}

// --- Activation --------------------------------------------------------------------------------------------------

/** What one recall ranks with: the resolved config, the session's touched paths and, when strengths are on, the clock. */
export interface ActivationContext {
  readonly config: ActivationConfig;
  readonly touchedPaths: readonly string[];
  /**
   * The strength terms (`storage`, `retrieval`, `decay`) are active only with a lifecycle: a scope-session clock
   * and its decay and storage weights. Absent, the band is shared by the other active terms.
   */
  readonly strength?: {
    readonly clock: number;
    readonly decay?: MemoryNoteDecay;
    readonly storageWeights?: StorageWeights;
  };
  /** The interval the query's time cue resolved to; absent, the `time` term is inactive. */
  readonly time?: AppliedTimeCue;
  /** The context cue's terms; empty or absent, the `context` term is inactive. */
  readonly contextTerms?: readonly string[];
  /**
   * What spreading activation delivered to each reached note id (Task 6). Absent or empty, the `association` term is
   * inactive, so a recall the spread reached nothing from ranks exactly as without the index.
   */
  readonly association?: ReadonlyMap<string, number>;
  /**
   * The note ids this session's episode primed (plan 220 Task 5): the scope pre-activation block and the exemplar
   * episode. Empty or absent, the `priming` term is inactive; a primed note gets 1, every other candidate 0.
   */
  readonly primed?: ReadonlySet<string>;
}

/** One candidate's score breakdown, for ranking and for `explain`. */
export interface Activation {
  readonly relevance: number;
  /** The bounded prior actually added: `min(priorBand, Σ contributions)`. */
  readonly prior: number;
  readonly activation: number;
  /** Each active term's contribution to the prior. */
  readonly terms: Readonly<Partial<Record<ActivationTerm, number>>>;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/**
 * Relevance on the shared [0,1] scale. A lexical store's score is BM25F relevance already; a hybrid store's score is
 * the RRF of its vector and lexical legs (`k` 60), whose best possible value `2/61` maps to 1.
 */
export function relevanceOf(hit: Pick<MemoryVectorHit, "score">, retrieval: "lexical" | "hybrid" = "lexical"): number {
  return clamp01(retrieval === "hybrid" ? (hit.score * 61) / 2 : hit.score);
}

/**
 * The active terms' values for one note. Terms without a provider yet, or without a cue this recall, are absent and take
 * no share of the band. `record` (the note's text and stored metadata) feeds the cue terms.
 */
export function termValues(
  metadata: MemoryNoteMetadata,
  context: ActivationContext,
  record?: Pick<MemoryVectorHit, "text" | "metadata" | "createdAt"> & { readonly id?: string },
): Partial<Record<ActivationTerm, number>> {
  const values: Partial<Record<ActivationTerm, number>> = {
    scope: scopeTerm(metadata, context.config.levels, context.touchedPaths),
  };
  if (context.strength !== undefined) {
    values.storage = storageTerm(metadata, context.strength.storageWeights);
    values.retrieval = retrievalTerm(metadata);
    values.decay = decayTerm(metadata, context.strength.clock, context.strength.decay);
  }
  if (context.time !== undefined && record !== undefined)
    values.time = timeProximity(noteTimeSpan(metadata, record.createdAt), context.time);
  if (context.contextTerms !== undefined && context.contextTerms.length > 0 && record !== undefined)
    values.context = contextValue(record, context.contextTerms);
  if (context.association !== undefined && context.association.size > 0 && record?.id !== undefined)
    values.association = context.association.get(record.id) ?? 0;
  if (context.primed !== undefined && context.primed.size > 0 && record?.id !== undefined)
    values.priming = context.primed.has(record.id) ? 1 : 0;
  return values;
}

/** `relevance + min(priorBand, Σ w·v / Σ w)·…`: the weighted mean of the active terms, scaled into the band. */
export function activationOf(relevance: number, values: Partial<Record<ActivationTerm, number>>, config: ActivationConfig): Activation {
  const band = Math.min(MAX_PRIOR_BAND, Math.max(0, config.priorBand));
  const active = ACTIVATION_TERMS.filter((term) => values[term] !== undefined && config.terms[term] > 0);
  const total = active.reduce((sum, term) => sum + config.terms[term], 0);
  const terms: Partial<Record<ActivationTerm, number>> = {};
  let sum = 0;
  for (const term of active) {
    const contribution = (band * config.terms[term] * clamp01(values[term]!)) / total;
    terms[term] = contribution;
    sum += contribution;
  }
  const prior = Math.min(band, sum);
  const base = clamp01(relevance);
  return { relevance: base, prior, activation: base + prior, terms };
}

/**
 * Score and order candidates by activation, best first. The sort is stable: a tie keeps the input order, which is the
 * store's own (relevance, then write sequence, then id) and then scope order, so equal notes never reorder by their
 * random ids. Pure: no store query, linear in the candidates (at most `recall.window` × active scopes).
 */
export function activate<T extends { readonly hit: MemoryVectorHit; readonly metadata: MemoryNoteMetadata }>(
  candidates: readonly { readonly candidate: T; readonly retrieval?: "lexical" | "hybrid" }[],
  context: ActivationContext,
): (T & { readonly activation: Activation })[] {
  return candidates
    .map(({ candidate, retrieval }) => {
      const activation = activationOf(
        relevanceOf(candidate.hit, retrieval),
        termValues(candidate.metadata, context, candidate.hit),
        context.config,
      );
      return { ...candidate, hit: { ...candidate.hit, score: activation.activation }, activation };
    })
    .sort((a, b) => b.activation.activation - a.activation.activation);
}
