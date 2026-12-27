/**
 * The `ltm` section of `@arnilo/prism-memory-system`'s `packageConfig` (plan 158 Task 4; moved by plan 216 Task 5).
 *
 * Every secret field is a ref (`env:` / `keyring:`) and fails validation as a literal. The schema
 * declares no `required` key: a required field with no default would fail package conformance, so
 * `setup` checks what it needs and notes the reason instead of throwing.
 */
import { isAbsolute, relative, resolve } from "node:path";
import type { JsonSchema } from "@arnilo/prism";
import type { LexicalFieldWeights, MemoryWorkerLimitOptions } from "@arnilo/prism-memory-system/core";
import { DEFAULT_LEXICAL_FIELD_WEIGHTS, MemoryValidationError, resolveLexicalFieldWeights } from "@arnilo/prism-memory-system/core";
import type { MemoryFabricCuesConfig, ResolvedFabricCuesOptions } from "./delivery/cues.js";
import {
  type MemoryFabricPrimingConfig,
  type MemoryFabricPrimingScopeConfig,
  PRIMING_MOVED_FIELDS,
  primingFieldsMovedError,
  type ResolvedFabricPrimingOptions,
  resolveFabricPrimingOptions,
} from "./delivery/priming.js";
import {
  type MemoryFabricProbationConfig,
  type ResolvedFabricProbationOptions,
  resolveFabricProbationOptions,
} from "./delivery/probation.js";
import {
  type MemoryFabricProceduresConfig,
  type ResolvedFabricProceduresOptions,
  resolveFabricProceduresOptions,
} from "./delivery/procedures.js";
import type { MemoryFabricRulesConfig, ResolvedFabricRulesOptions } from "./delivery/rules.js";
import { DEFAULT_LESSON_ARCHIVE_SESSIONS, DEFAULT_LESSON_NUDGE_TURNS } from "./lessons.js";
import { DEFAULT_EPISODE_CAPACITY } from "./lifecycle/capacity.js";
import { DEFAULT_RECALL_WINDOW } from "./recall.js";
import { type MemorySensitizationConfig, type ResolvedSensitizationOptions, resolveSensitizationOptions } from "./sensitization.js";
import { type MemoryFabricSkillsConfig, type ResolvedFabricSkillsOptions, resolveFabricSkillsOptions } from "./skills.js";
import {
  MEMORY_TRIGGER_RESPONSES,
  type MemoryFabricTriggersConfig,
  type ResolvedFabricTriggersOptions,
  resolveFabricTriggersOptions,
} from "./triggers.js";

export type {
  MemoryFabricCuesConfig,
  MemoryFabricPrimingConfig,
  MemoryFabricPrimingScopeConfig,
  MemoryFabricProbationConfig,
  MemoryFabricProceduresConfig,
  MemoryFabricRulesConfig,
  MemoryFabricSkillsConfig,
  MemoryFabricTeamConfig,
  MemoryFabricTriggersConfig,
  MemorySensitizationConfig,
  ResolvedFabricCuesOptions,
  ResolvedFabricPrimingOptions,
  ResolvedFabricProbationOptions,
  ResolvedFabricProceduresOptions,
  ResolvedFabricRulesOptions,
  ResolvedFabricSkillsOptions,
  ResolvedFabricTeamOptions,
  ResolvedFabricTriggersOptions,
};

import { DECISION_POINTS, type MemoryFabricDecisionsConfig, type ResolvedDecisionsConfig, resolveDecisionsConfig } from "./decisions.js";
import { type MemoryFabricTeamConfig, type ResolvedFabricTeamOptions, resolveFabricTeamOptions } from "./delivery/team.js";
import {
  type ArchiveConfig,
  type CapacityLimits,
  DEFAULT_ARCHIVE_CONFIG,
  DEFAULT_CAPACITY,
  DEFAULT_DECAY,
  DEFAULT_DUPLICATE_DICE,
  DEFAULT_EXCHANGE_CAPACITY,
  DEFAULT_STORAGE_WEIGHTS,
  DEFAULT_VERIFY_AFTER_SESSIONS,
  type ExchangeCapacityLimits,
  MAX_ARCHIVE_BELOW,
  MAX_DUPLICATE_DICE,
  MAX_STORAGE_WEIGHT,
  type MemoryNoteDecay,
  MIN_DUPLICATE_DICE,
  type StorageWeights,
} from "./lifecycle/index.js";
import {
  ACTIVATION_TERMS,
  type ActivationConfig,
  type ActivationConfigInput,
  DEFAULT_ACTIVATION_WEIGHTS,
  DEFAULT_PRIOR_BAND,
  DEFAULT_SCOPE_LEVELS,
  MAX_PRIOR_BAND,
  recallPriorsMovedError,
  resolveActivationConfig,
} from "./retrieval/activation.js";
import {
  DEFAULT_ASSOCIATION_HOPS,
  DEFAULT_ASSOCIATION_MAX_NODES,
  DEFAULT_ASSOCIATION_SEEDS,
  MAX_ASSOCIATION_HOPS,
} from "./retrieval/association.js";
import { DEFAULT_CONFIDENCE_ANSWER, DEFAULT_CONFIDENCE_PARTIAL } from "./retrieval/confidence.js";
import { DEFAULT_CONTEXT_CUE_TERMS } from "./retrieval/cues.js";
import { DEFAULT_GATHER_BUDGET, DEFAULT_GATHER_HITS, DEFAULT_GATHER_LAMBDA, DEFAULT_GATHER_WINDOW } from "./retrieval/modes.js";

import { projectResourceId, resolveProjectIdentity } from "./scope/identity.js";
import {
  DEFAULT_EPISODE_MAX_EXCERPT_BYTES,
  type FabricScopeLevel,
  type MemoryFabricConsolidationOptions,
  type MemoryNoteKind,
} from "./types.js";

/** `project.id` must be `<slug>--<id8>`: the resource suffix the identity resolver produces. */
const PROJECT_ID = /^[a-z0-9-]{1,40}--[0-9a-f]{8}$/;

/** One enabled scope level and the resource it resolves to. */
export interface ResolvedFabricScope {
  readonly level: FabricScopeLevel;
  readonly resourceId: string;
}

/** The scope levels this fabric instance reads and writes, narrowest first. */
export interface MemoryFabricScopesConfig {
  readonly tenantId?: string;
  /** Retired (plan 219.1 Task 4): any value fails with `recall_priors_moved`; use `retrieval.levels` and `retrieval.terms.scope`. */
  readonly priors?: unknown;
  /** User-wide preferences. Default `true`. */
  readonly user?: boolean;
  /** Lessons proven across projects. Default `true`. */
  readonly agent?: boolean;
  /**
   * The project scope: a stable identity from the git remote, else the real path. Default on.
   * Pass `false` to turn it off, or an `id` for a server whose project is not a git checkout.
   */
  readonly project?: false | MemoryFabricProjectScopeConfig;
}

export interface MemoryFabricProjectScopeConfig {
  /** Workspace root used for detection; the host passes it. Default `process.cwd()`. */
  readonly root?: string;
  /** Overrides detection; must match `^[a-z0-9-]{1,40}--[0-9a-f]{8}$`. */
  readonly id?: string;
}

/** The markdown (OKF) store: canonical note files with a derived SQLite index, under `tools.root`. */
export interface MemoryFabricMarkdownStoreConfig {
  /** Directory under `tools.root`; default `notes`. */
  readonly dir?: string;
  /**
   * When `index.md` is written: `"each-batch"` (default) after every write, or `{ coalesceMs }` at most once per
   * interval and always on close (plan 219.3 Task 10). The store holds its lock until the deferred write.
   */
  readonly indexWrite?: "each-batch" | { readonly coalesceMs: number };
}

/** The Postgres vector store. `connection` is a ref; a literal fails validation. */
export interface MemoryFabricPostgresStoreConfig {
  /** `env:NAME` or `keyring:NAME`. */
  readonly connection?: string;
  readonly schema?: string;
  readonly table?: string;
}

/** File tools are jailed to `root`; without it they fail closed. */
export interface MemoryFabricToolsConfig {
  readonly root?: string;
  /** Per-file read/append ceiling; default 50 KiB. */
  readonly maxFileBytes?: number;
  /** Entries one `memory.view` lists; default 200. */
  readonly maxViewEntries?: number;
}

export interface MemoryFabricInjectConfig {
  /**
   * Relevance floor for a passively injected hit. Default `0.2`, chosen by the plan 188.9 Task 5
   * rule (cheapest cell at the evidence-sized cost whose per-ability answer visibility does not
   * fall below the 600/3/0.35 control).
   */
  readonly minSimilarity?: number;
  /** Minimum confidence for any passively injected hit. Default `0.2`; below it only the cue is shown. */
  readonly minScore?: number;
  /** At or above this confidence a hit renders full text; below it renders a pointer card. Default `0.35`. */
  readonly fullTextScore?: number;
  /**
   * What a pointer card shows (plan 210 Task 3.1). `head` (default): the first 120 characters of the user half.
   * `query`: the same width, centred on the query terms across both halves of the exchange.
   */
  readonly cardExcerpt?: "head" | "query";
  /** Whole notes delivered per turn, best first. Default `12`. */
  readonly topK?: number;
  /**
   * Rendered-token ceiling for the injected block, about 4k tokens per user turn when opted in.
   * Default `4000`. Delivery fills by rank with whole notes and skips a note that does not fit, so
   * the block never exceeds this budget.
   */
  readonly budgetTokens?: number;
  readonly query?: "task" | "user";
  readonly kinds?: readonly import("./types.js").MemoryNoteKind[];
}

/**
 * The note lifecycle (plan 188.4). Verification is by use across separate sessions; a candidate is
 * confirmed when `verifyAfterSessions` distinct sessions cite it with no harmful evidence.
 */
export interface MemoryFabricLifecycleConfig {
  /** Distinct sessions a candidate must be used in before it is verified. Default 2. */
  readonly verifyAfterSessions?: number;
  /**
   * Retrieval-strength decay per kind, in (0,1): higher forgets faster. `file` follows `fact`.
   * Provisional until plan 188.6.
   */
  readonly decay?: Partial<Record<Exclude<MemoryNoteKind, "file">, number>>;
  /** Storage-strength coefficients. Default `{explicit:1, sessions:0.5, helpful:0.5, harmful:1, outcome:0.5}`. */
  readonly storageWeights?: Partial<StorageWeights>;
  /** Retired (plan 219.1 Task 4): any value fails with `recall_priors_moved`; use the `retrieval.terms` strength weights. */
  readonly recall?: unknown;
  /**
   * Archive thresholds: a note archives only when both strengths are below them and it is past the
   * grace window. Provisional until plan 188.6.
   */
  readonly archive?: {
    readonly retrievalBelow?: number;
    readonly storageBelow?: number;
    readonly graceSessions?: number;
  };
  /**
   * Per-scope budgets: notes and estimated tokens, `user`/`agent`/`project`. A `path` note spends the
   * project budget. Defaults 200/20k for profiles and 500/60k for a project.
   */
  readonly capacity?: Partial<Record<"user" | "agent" | "project", { readonly notes?: number; readonly tokens?: number }>>;
  /** Active episode budget per scope, default 200 notes and 60,000 estimated tokens. */
  readonly episodeCapacity?: { readonly notes?: number; readonly tokens?: number };
  /**
   * The raw-history tier, separate from fact/preference/procedure capacity: exchanges above
   * `hotTokens` are demoted to the searchable archive, never deleted. Default 200,000 tokens.
   */
  readonly exchangeCapacity?: { readonly hotTokens?: number };
  /** Merging: duplicates fold deterministically, with no model call. */
  readonly merge?: {
    readonly duplicateDice?: number;
  };
}

export interface ResolvedMergeConfig {
  readonly duplicateDice: number;
}

export interface ResolvedLifecycleConfig {
  readonly verifyAfterSessions: number;
  readonly decay: MemoryNoteDecay;
  readonly storageWeights: StorageWeights;
  readonly archive: ArchiveConfig;
  readonly capacity: Readonly<Record<"user" | "agent" | "project", CapacityLimits>>;
  readonly episodeCapacity: CapacityLimits;
  readonly exchangeCapacity: ExchangeCapacityLimits;
  readonly merge: ResolvedMergeConfig;
}

const DECAY_KINDS = ["episode", "fact", "preference", "procedure", "decision", "exchange"] as const;
const CAPACITY_LEVELS = ["user", "agent", "project"] as const;
const STORAGE_TERMS = ["explicit", "sessions", "helpful", "harmful", "outcome"] as const;

export const memoryFabricLifecycleSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    verifyAfterSessions: { type: "integer", minimum: 1 },
    decay: {
      type: "object",
      additionalProperties: false,
      properties: {
        episode: { type: "number", minimum: 0, maximum: 1 },
        fact: { type: "number", minimum: 0, maximum: 1 },
        preference: { type: "number", minimum: 0, maximum: 1 },
        procedure: { type: "number", minimum: 0, maximum: 1 },
        exchange: { type: "number", minimum: 0, maximum: 1 },
      },
    },
    storageWeights: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(STORAGE_TERMS.map((term) => [term, { type: "number", minimum: 0, maximum: MAX_STORAGE_WEIGHT }])),
    },
    // Retired (plan 219.1 Task 4): any value reaches the resolver, which fails with `recall_priors_moved`.
    recall: { description: "Retired: moved to ltm.retrieval.terms. Any value fails with recall_priors_moved." },
    archive: {
      type: "object",
      additionalProperties: false,
      properties: {
        retrievalBelow: { type: "number", minimum: -MAX_ARCHIVE_BELOW, maximum: 0 },
        storageBelow: { type: "number", minimum: 0, maximum: MAX_ARCHIVE_BELOW },
        graceSessions: { type: "integer", minimum: 0 },
      },
    },
    capacity: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(
        CAPACITY_LEVELS.map((level) => [
          level,
          {
            type: "object",
            additionalProperties: false,
            properties: {
              notes: { type: "integer", minimum: 1 },
              tokens: { type: "integer", minimum: 1 },
            },
          },
        ]),
      ),
    },
    episodeCapacity: {
      type: "object",
      additionalProperties: false,
      properties: {
        notes: { type: "integer", minimum: 1 },
        tokens: { type: "integer", minimum: 1 },
      },
    },
    exchangeCapacity: {
      type: "object",
      additionalProperties: false,
      properties: {
        hotTokens: { type: "integer", minimum: 1 },
      },
    },
    merge: {
      type: "object",
      additionalProperties: false,
      properties: {
        duplicateDice: { type: "number", minimum: MIN_DUPLICATE_DICE, maximum: MAX_DUPLICATE_DICE },
      },
    },
  },
} as const;

function bounded(label: string, value: number, min: number, max: number, exclusive = false): number {
  const ok = Number.isFinite(value) && (exclusive ? value > min && value < max : value >= min && value <= max);
  if (!ok) throw new MemoryValidationError(`${label} must be a number in ${exclusive ? `(${min},${max})` : `[${min},${max}]`}`);
  return value;
}

export function resolveLifecycleConfig(value: MemoryFabricLifecycleConfig | undefined): ResolvedLifecycleConfig {
  const verifyAfterSessions = value?.verifyAfterSessions ?? DEFAULT_VERIFY_AFTER_SESSIONS;
  if (!Number.isSafeInteger(verifyAfterSessions) || verifyAfterSessions < 1) {
    throw new MemoryValidationError("lifecycle.verifyAfterSessions must be a positive integer");
  }
  const decay: Record<MemoryNoteKind, number> = { ...DEFAULT_DECAY };
  for (const kind of DECAY_KINDS) {
    const input = value?.decay?.[kind];
    if (input !== undefined) decay[kind] = bounded(`lifecycle.decay.${kind}`, input, 0, 1, true);
  }
  const storageWeights: Record<keyof StorageWeights, number> = { ...DEFAULT_STORAGE_WEIGHTS };
  for (const term of STORAGE_TERMS) {
    const input = value?.storageWeights?.[term];
    if (input !== undefined) storageWeights[term] = bounded(`lifecycle.storageWeights.${term}`, input, 0, MAX_STORAGE_WEIGHT);
  }
  if (value?.recall !== undefined) throw recallPriorsMovedError("lifecycle.recall");
  const archive = {
    retrievalBelow: bounded(
      "lifecycle.archive.retrievalBelow",
      value?.archive?.retrievalBelow ?? DEFAULT_ARCHIVE_CONFIG.retrievalBelow,
      -MAX_ARCHIVE_BELOW,
      0,
    ),
    storageBelow: bounded(
      "lifecycle.archive.storageBelow",
      value?.archive?.storageBelow ?? DEFAULT_ARCHIVE_CONFIG.storageBelow,
      0,
      MAX_ARCHIVE_BELOW,
    ),
    graceSessions: value?.archive?.graceSessions ?? DEFAULT_ARCHIVE_CONFIG.graceSessions,
  };
  if (!Number.isSafeInteger(archive.graceSessions) || archive.graceSessions < 0) {
    throw new MemoryValidationError("lifecycle.archive.graceSessions must be a non-negative integer");
  }
  const capacity: Record<string, CapacityLimits> = { ...DEFAULT_CAPACITY };
  const capacityFor = (level: string): CapacityLimits => capacity[level]!;
  for (const level of CAPACITY_LEVELS) {
    const input = value?.capacity?.[level];
    if (input?.notes !== undefined) {
      if (!Number.isSafeInteger(input.notes) || input.notes < 1) {
        throw new MemoryValidationError(`lifecycle.capacity.${level}.notes must be a positive integer`);
      }
      capacity[level] = { ...capacityFor(level), notes: input.notes };
    }
    if (input?.tokens !== undefined) {
      if (!Number.isSafeInteger(input.tokens) || input.tokens < 1) {
        throw new MemoryValidationError(`lifecycle.capacity.${level}.tokens must be a positive integer`);
      }
      capacity[level] = { ...capacityFor(level), tokens: input.tokens };
    }
  }
  const episodeCapacity = {
    notes: value?.episodeCapacity?.notes ?? DEFAULT_EPISODE_CAPACITY.notes,
    tokens: value?.episodeCapacity?.tokens ?? DEFAULT_EPISODE_CAPACITY.tokens,
  };
  for (const [key, limit] of Object.entries(episodeCapacity)) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new MemoryValidationError(`lifecycle.episodeCapacity.${key} must be a positive integer`);
    }
  }
  const exchangeCapacity = {
    hotTokens: value?.exchangeCapacity?.hotTokens ?? DEFAULT_EXCHANGE_CAPACITY.hotTokens,
  };
  if (!Number.isSafeInteger(exchangeCapacity.hotTokens) || exchangeCapacity.hotTokens < 1) {
    throw new MemoryValidationError("lifecycle.exchangeCapacity.hotTokens must be a positive integer");
  }
  const merge = resolveMergeConfig(value?.merge);
  return {
    verifyAfterSessions,
    decay,
    storageWeights,
    archive,
    capacity: capacity as unknown as Readonly<Record<"user" | "agent" | "project", CapacityLimits>>,
    episodeCapacity,
    exchangeCapacity,
    merge,
  };
}

function resolveMergeConfig(value: MemoryFabricLifecycleConfig["merge"]): ResolvedMergeConfig {
  const duplicateDice = value?.duplicateDice ?? DEFAULT_DUPLICATE_DICE;
  if (!Number.isFinite(duplicateDice) || duplicateDice < MIN_DUPLICATE_DICE || duplicateDice > MAX_DUPLICATE_DICE) {
    throw new MemoryValidationError(`lifecycle.merge.duplicateDice must be a number in [${MIN_DUPLICATE_DICE},${MAX_DUPLICATE_DICE}]`);
  }
  return { duplicateDice };
}

/** The exchange archive knobs (plan 188.9 Task 7). */
export interface MemoryFabricExchangesConfig {
  /** `false` keeps the archive off; absent in an object means on. Default off. */
  readonly enabled?: boolean;
  /**
   * Add a condensed `## Steps` trace of each turn's tool rounds to its exchange (plan 209 Task 2): tool,
   * argument summary, outcome, first error line, result entry id; never result bodies. Default off.
   */
  readonly steps?: boolean;
  /** Most tool rounds listed per exchange. Default 24. */
  readonly maxSteps?: number;
}

/** The cited lesson notebook (plan 209 Task 4). */
export interface MemoryFabricLessonsConfig {
  /**
   * After a turn with a lesson signal (a correction, an explicit "remember", a failed-then-fixed command,
   * an approval denial), the next request's tail carries one line asking the agent to record a cited
   * lesson. Ids and fixed text only, never in the prefix, no model call. Needs the exchange archive. Default off.
   */
  readonly nudge?: boolean;
  /** Turns a nudge waits after the last one in the same session. Default 5. */
  readonly minTurnsBetweenNudges?: number;
  /** Scope sessions without a use after which a lesson leaves default recall (archived, never deleted). Default 20. */
  readonly archiveAfterSessions?: number;
}

export interface ResolvedFabricLessonsOptions {
  readonly nudge: boolean;
  readonly minTurnsBetweenNudges: number;
  readonly archiveAfterSessions: number;
}

export const DEFAULT_EXCHANGE_STEPS = 24;

function resolveEpisodeExcerptBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_EPISODE_MAX_EXCERPT_BYTES;
  if (!Number.isSafeInteger(value) || value < 0) throw new MemoryValidationError("episodes.maxExcerptBytes must be a non-negative integer");
  return value;
}

/** {@link MemoryFabricExchangesConfig} with the write scope the archive resolved. */
export interface ResolvedFabricExchangesOptions {
  readonly enabled: boolean;
  /** The scope an exchange is written to; never `path`. */
  readonly scope: "user" | "agent" | "project";
  /** The step trace; `false` (the default) stores dialogue only. */
  readonly steps: false | { readonly maxSteps: number };
}

/** The preset names. A later name is additive; each one is a written contract (README `## Conversational preset`). */
export type MemoryFabricPresetName = "conversational" | "coding" | "agent";

/**
 * Bumped when a preset's contents change inside its contract (ranking, budgets, delivery, read path).
 * `memory:status` and the setup status note report it, so a measurement is attributable to a revision.
 */
export const CONVERSATIONAL_PRESET_REVISION = 2;
export const CODING_PRESET_REVISION = 3;
export const AGENT_PRESET_REVISION = 1;

/** The `ltm` section of `@arnilo/prism-memory-system`'s `packageConfig`, validated. */
export interface MemoryFabricConfig {
  /**
   * A named, measured configuration (plan 188.11 Task 3). It expands before any other resolution; an
   * explicitly given top-level field replaces the preset's value for that field (no deep merge).
   * Default none: the fields below keep their own defaults.
   */
  readonly preset?: MemoryFabricPresetName;
  /** Whether the fabric's tools are enabled for a session. Default `true` (installing is the opt-in). */
  readonly enabled?: boolean;
  /** Whether indexed notes (`fact`/`procedure`/`file`) are available. Default `true`. */
  readonly semantic?: boolean;
  /**
   * Passive delivery. `priming` (plan 220 Task 5) gathers every priming mechanism: `directory` (the long-term memory
   * index in the prefix), `rules` (standing rules), `cues` (path cues), `inject` (the passive tail), `scope` (the scope
   * pre-activation block, default off, `maxTokens` 400 when on) and `exemplar` (one past successful episode as a pointer line,
   * default off). `priming: false` turns all of them off and sets the `priming` activation term to 0. The old top-level
   * `ltm.directory`, `ltm.rules`, `ltm.cues` and `ltm.inject` fail with `priming_fields_moved`.
   * `probation`: at most `maxNotes` (2)
   * unverified Rehearsal candidates relevant to the opening turn, once per session in the tail, within `budgetTokens`
   * (200), so a candidate can earn trust by use. Default on; `false` delivers no candidate passively and makes no query.
   * `procedures` (plan 220 Task 2): a verified procedure whose `when` matches the context (a touched path, a tool's
   * first call, a task or scope phrase) is shown once per session in the tail, at most `maxPerTurn` (1) per turn within
   * `budgetTokens` (300); a matching candidate is a pointer line inside the probation allowance. Default off: `false`
   * scans nothing and adds no line.
   */
  readonly delivery?: {
    readonly priming?: false | MemoryFabricPrimingConfig;
    readonly probation?: boolean | MemoryFabricProbationConfig;
    readonly procedures?: boolean | MemoryFabricProceduresConfig;
  };
  /**
   * The team store: a checked-in directory under the project root that the fabric recalls as scope
   * `team`. Off by default; needs a project scope and `tools.root` (the index lives there).
   */
  readonly team?: false | MemoryFabricTeamConfig;
  /** The scope levels this fabric reads and writes, narrowest first. */
  readonly scopes?: MemoryFabricScopesConfig;
  readonly store?:
    | "memory"
    | "markdown"
    | { readonly markdown: MemoryFabricMarkdownStoreConfig }
    | { readonly sqlite: { readonly path: string } }
    | { readonly postgres: MemoryFabricPostgresStoreConfig };
  readonly tools?: MemoryFabricToolsConfig;
  readonly limits?: {
    readonly maxEntryTextChars?: number;
    readonly rebuildBatchSize?: number;
    readonly rebuildMs?: number;
  };
  readonly consolidate?: boolean | MemoryFabricConsolidationOptions;
  /**
   * The exchange archive: one verbatim note per completed user turn (user text plus the assistant
   * reply), written in the background after the reply is stored. Off by default. The scope is the
   * project only when the project scope is active and a root was declared; otherwise the user scope,
   * then the agent scope (plan 188.9 Task 1c).
   */
  readonly exchanges?: boolean | MemoryFabricExchangesConfig;
  /** The cited lesson notebook: the opt-in nudge and the lesson archive rule (plan 209 Task 4). */
  readonly lessons?: MemoryFabricLessonsConfig;
  /** Stored episodes (plan 219 Task 1): `maxExcerptBytes` caps the verbatim evidence one episode keeps (16 KB). */
  readonly episodes?: { readonly maxExcerptBytes?: number };
  /**
   * Skill graduation (plan 220 Task 3): `memory:skills:propose` proposes a verified procedure with at least
   * `minSuccesses` (5) successes, used in at least `minSessions` (3) sessions and failing at most one use in five, as a
   * skill. A person confirms each through `host.ui`; the host's `memory.system.onSkillAccepted` service writes it.
   */
  readonly skills?: MemoryFabricSkillsConfig;
  /**
   * Conditioned responses (plan 220 Task 4): learned cue → response triggers, off by default. `true` or an object turns
   * them on: `maxPerTurn` (2) fires per turn, strongest first; `allow` (all three) caps the responses, so
   * `["remind", "suggest"]` turns every approval trigger into a suggestion; `extinctAfter` (5) misses in a row
   * extinguish a trigger; `window` (3) tool calls after a fire decide its pairing or miss; `startPairings`
   * (`false`), set to a number, also shows a call's reminder from the start of each session after that many pairings.
   * A `require-approval` trigger asks through the kernel: on a run with no `HostUi`, or with `interactive: false`, the
   * call is staged and the run suspends, or the call is denied under `approvals: "deny"`.
   */
  readonly triggers?: boolean | MemoryFabricTriggersConfig;
  /**
   * Sensitization (plan 220 Task 6): after a severe failure (a refused or denied tool call, a failed destructive
   * operation, tests failing after an edit, a negative correction), for `turns` (10) user turns the verified triggers
   * whose cue matches the failed call or its paths fire one level higher, capped by `triggers.allow`, and one tail line
   * names the failure; the caution decays linearly and ends with the session. On by default, but it acts only through
   * conditioned responses, so it does nothing while `triggers` is off. `false` turns it off.
   */
  readonly sensitization?: boolean | MemorySensitizationConfig;
  /** The note lifecycle: verification by use across sessions. */
  readonly lifecycle?: MemoryFabricLifecycleConfig;
  /** Opt-in recall variants (plan 210 Task 3.1); unset, recall is unchanged. */
  readonly recall?: MemoryFabricRecallConfig;
  /**
   * Lexical retrieval (plan 219.1 Task 3): `fields` weighs a note's three analyzed BM25F fields: `body` (the text),
   * `keys` (keywords, tags, context, path, key) and `cues` (entities, participants, questions). Default body 1, keys 3,
   * cues 2; a tuning field.
   */
  readonly retrieval?: { readonly fields?: Partial<LexicalFieldWeights> } & ActivationConfigInput;
  /**
   * Opt-in decision-model gates. Absent keeps every incumbent path and makes no decision call. The
   * model must declare the `decisions` capability; only already-scoped text is sent.
   */
  readonly decisions?: false | MemoryFabricDecisionsConfig;
  readonly workerLimits?: MemoryWorkerLimitOptions;
}

/** {@link MemoryFabricConfig["store"]} with paths resolved and the string defaults expanded. */
export type ResolvedMemoryFabricStore =
  | "memory"
  | { readonly markdown: { readonly dir: string; readonly indexWrite?: MemoryFabricMarkdownStoreConfig["indexWrite"] } }
  | { readonly sqlite: { readonly path: string } }
  | { readonly postgres: MemoryFabricPostgresStoreConfig };

/** {@link MemoryFabricConfig} with every default applied, so `setup` reads one shape. */
/** Recall variants under audit (plan 210 Task 3.1). Each is off by default and measured once before it can ship. */
export interface MemoryFabricRecallConfig {
  /**
   * Expand the lexical query with the informal and formal forms of its words ("girlfriend" also asks for "gf"), from a
   * small fixed English table: no model call, no embeddings. Default `false`; a query with no table term is unchanged.
   */
  readonly expansion?: boolean;
  /**
   * Hits one recall ranks at most: the window `memory.recall` pages over with the model's `topK` and `page`, and the
   * candidates `inject` picks from. Default 32. The model's arguments never raise it.
   */
  readonly window?: number;
}

export interface ResolvedMemoryFabricConfig {
  /** The preset this config expanded, with its revision; absent when none was named. */
  readonly preset?: { readonly name: MemoryFabricPresetName; readonly revision: number; readonly overridden: readonly string[] };
  readonly enabled: boolean;
  readonly semantic: boolean;
  readonly delivery: {
    readonly priming: ResolvedFabricPrimingOptions;
    readonly probation: false | ResolvedFabricProbationOptions;
    readonly procedures: false | ResolvedFabricProceduresOptions;
  };
  /** The team store, when configured and its directory exists on this checkout. */
  readonly team: false | ResolvedFabricTeamOptions;
  readonly scopes: {
    readonly tenantId: string;
    /** One explicit thread id per memory instance; the session id is provenance, not a scope. */
    readonly threadId: string;
    /** Enabled levels, narrowest first. Never empty. */
    readonly active: readonly ResolvedFabricScope[];
    /** The project details, when the project scope is active. */
    readonly project?: {
      readonly resourceId: string;
      readonly source: "remote" | "path";
      readonly roots: readonly string[];
      /** Absolute workspace root `applies_to` globs and touched paths are relative to. */
      readonly root: string;
    };
  };
  /** Why a scope level was disabled, for one `status.note("warn")` at setup. */
  readonly scopeWarning?: string;
  readonly store: ResolvedMemoryFabricStore;
  readonly tools: MemoryFabricToolsConfig;
  readonly limits?: MemoryFabricConfig["limits"];
  readonly consolidate?: MemoryFabricConfig["consolidate"];
  /** The exchange archive, with its write scope resolved from the raw config. */
  readonly exchanges: ResolvedFabricExchangesOptions;
  readonly lessons: ResolvedFabricLessonsOptions;
  readonly episodes: { readonly maxExcerptBytes: number };
  readonly skills: ResolvedFabricSkillsOptions;
  /** Conditioned responses; `false` (the default) registers no trigger hook. */
  readonly triggers: false | ResolvedFabricTriggersOptions;
  /** Sensitization; acts only while `triggers` is on. */
  readonly sensitization: false | ResolvedSensitizationOptions;
  readonly lifecycle: ResolvedLifecycleConfig;
  readonly recall: {
    readonly expansion: boolean;
    readonly window: number;
  };
  /** Lexical field weights and the activation score's band, term weights and scope level values. */
  readonly retrieval: { readonly fields: LexicalFieldWeights } & ActivationConfig;
  /** Opt-in decision gates; `false` keeps every incumbent path. */
  readonly decisions: false | ResolvedDecisionsConfig;
  readonly workerLimits?: MemoryWorkerLimitOptions;
}

const DEFAULT_TENANT = "prism";
const DEFAULT_THREAD = "default";

const secretString: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  pattern: "^(env|keyring):",
  "x-prism-secret": true,
};

const flagOrObject = (properties: Readonly<Record<string, JsonSchema>>): JsonSchema => ({
  anyOf: [{ type: "boolean" }, { type: "object", additionalProperties: false, properties }],
});

/** The config schema. A literal secret fails validation; the `x-prism-secret` marker is enforced by the loader. */
const fabricConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    preset: { enum: ["conversational", "coding", "agent"] },
    enabled: { type: "boolean", default: true },
    semantic: { type: "boolean", default: true },
    // Moved (plan 220 Task 5): any value reaches the resolver, which fails with `priming_fields_moved`.
    inject: { description: "Moved to ltm.delivery.priming.inject. Any value fails with priming_fields_moved." },
    directory: { description: "Moved to ltm.delivery.priming.directory. Any value fails with priming_fields_moved." },
    rules: { description: "Moved to ltm.delivery.priming.rules. Any value fails with priming_fields_moved." },
    cues: { description: "Moved to ltm.delivery.priming.cues. Any value fails with priming_fields_moved." },
    delivery: {
      type: "object",
      additionalProperties: false,
      properties: {
        priming: {
          anyOf: [
            { const: false },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                inject: {
                  anyOf: [
                    { const: false },
                    {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        minSimilarity: { type: "number", minimum: -1, maximum: 1, default: 0.2 },
                        minScore: { type: "number", minimum: 0, maximum: 1, default: 0.2 },
                        fullTextScore: { type: "number", minimum: 0, maximum: 1, default: 0.35 },
                        cardExcerpt: { enum: ["head", "query"], default: "head" },
                        topK: { type: "integer", minimum: 1, default: 12 },
                        budgetTokens: { type: "integer", minimum: 1, default: 4000 },
                        query: { enum: ["task", "user"] },
                        kinds: {
                          type: "array",
                          minItems: 1,
                          items: { enum: ["fact", "file", "procedure", "episode", "decision", "exchange"] },
                        },
                      },
                    },
                  ],
                },
                directory: flagOrObject({
                  maxTopics: { type: "integer", minimum: 1 },
                  maxFiles: { type: "integer", minimum: 1 },
                  maxTokens: { type: "integer", minimum: 1 },
                  stopWords: { type: "boolean", default: false },
                }),
                rules: flagOrObject({
                  capture: { enum: ["off", "confirm"] },
                  maxTokens: { type: "integer", minimum: 1 },
                  scopes: { type: "array", minItems: 1, maxItems: 2, items: { enum: ["user", "project"] } },
                  kinds: {
                    type: "array",
                    minItems: 1,
                    maxItems: 4,
                    items: { enum: ["fact", "preference", "procedure", "decision"] },
                  },
                }),
                cues: flagOrObject({
                  budgetTokens: { type: "integer", minimum: 1 },
                  maxPerTurn: { type: "integer", minimum: 1 },
                }),
                scope: flagOrObject({ maxTokens: { type: "integer", minimum: 1 } }),
                exemplar: { type: "boolean" },
              },
            },
          ],
        },
        probation: flagOrObject({
          maxNotes: { type: "integer", minimum: 1 },
          budgetTokens: { type: "integer", minimum: 1 },
        }),
        procedures: flagOrObject({
          maxPerTurn: { type: "integer", minimum: 1 },
          budgetTokens: { type: "integer", minimum: 1 },
        }),
      },
    },
    team: flagOrObject({
      dir: { type: "string", minLength: 1, maxLength: 4096 },
      write: { enum: ["ask", "off"] },
    }),
    scopes: {
      type: "object",
      additionalProperties: false,
      properties: {
        tenantId: { type: "string", minLength: 1, maxLength: 256 },
        // Retired (plan 219.1 Task 4): any value reaches the resolver, which fails with `recall_priors_moved`.
        priors: {
          description: "Retired: moved to ltm.retrieval.levels and ltm.retrieval.terms.scope. Any value fails with recall_priors_moved.",
        },
        user: { type: "boolean", default: true },
        agent: { type: "boolean", default: true },
        project: {
          anyOf: [
            { const: false },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                root: { type: "string", minLength: 1, maxLength: 4096 },
                id: { type: "string", minLength: 1, maxLength: 64 },
              },
            },
          ],
        },
      },
    },
    store: {
      oneOf: [
        { const: "memory" },
        { const: "markdown" },
        {
          type: "object",
          additionalProperties: false,
          required: ["markdown"],
          properties: {
            markdown: {
              type: "object",
              additionalProperties: false,
              properties: {
                dir: { type: "string", minLength: 1, maxLength: 4096 },
                indexWrite: {
                  oneOf: [
                    { const: "each-batch" },
                    {
                      type: "object",
                      additionalProperties: false,
                      required: ["coalesceMs"],
                      properties: { coalesceMs: { type: "integer", minimum: 1 } },
                    },
                  ],
                },
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["sqlite"],
          properties: {
            sqlite: {
              type: "object",
              additionalProperties: false,
              required: ["path"],
              properties: { path: { type: "string", minLength: 1, maxLength: 4096 } },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["postgres"],
          properties: {
            postgres: {
              type: "object",
              additionalProperties: false,
              properties: {
                connection: secretString,
                schema: { type: "string", minLength: 1, maxLength: 128 },
                table: { type: "string", minLength: 1, maxLength: 128 },
              },
            },
          },
        },
      ],
    },
    tools: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: { type: "string", minLength: 1, maxLength: 4096 },
        maxFileBytes: { type: "integer", minimum: 1 },
        maxViewEntries: { type: "integer", minimum: 1 },
      },
    },
    limits: {
      type: "object",
      additionalProperties: false,
      properties: {
        maxEntryTextChars: { type: "integer", minimum: 1 },
        rebuildBatchSize: { type: "integer", minimum: 1 },
        rebuildMs: { type: "integer", minimum: 1 },
      },
    },
    consolidate: flagOrObject({
      threshold: { type: "number", minimum: 0, maximum: 1 },
    }),
    exchanges: flagOrObject({
      enabled: { type: "boolean" },
      steps: { type: "boolean" },
      maxSteps: { type: "integer", minimum: 1 },
    }),
    episodes: {
      type: "object",
      additionalProperties: false,
      properties: {
        maxExcerptBytes: { type: "integer", minimum: 0 },
      },
    },
    skills: {
      type: "object",
      additionalProperties: false,
      properties: {
        minSuccesses: { type: "integer", minimum: 1 },
        minSessions: { type: "integer", minimum: 1 },
      },
    },
    triggers: flagOrObject({
      maxPerTurn: { type: "integer", minimum: 1 },
      allow: { type: "array", minItems: 1, items: { enum: [...MEMORY_TRIGGER_RESPONSES] } },
      extinctAfter: { type: "integer", minimum: 1 },
      window: { type: "integer", minimum: 1 },
      startPairings: { anyOf: [{ const: false }, { type: "integer", minimum: 1 }] },
    }),
    sensitization: flagOrObject({
      turns: { type: "integer", minimum: 1, maximum: 100 },
      operations: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 200 } },
      tests: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 200 } },
    }),
    lessons: {
      type: "object",
      additionalProperties: false,
      properties: {
        nudge: { type: "boolean" },
        minTurnsBetweenNudges: { type: "integer", minimum: 1 },
        archiveAfterSessions: { type: "integer", minimum: 1 },
      },
    },
    recall: {
      type: "object",
      additionalProperties: false,
      properties: {
        expansion: { type: "boolean", default: false },
        window: { type: "integer", minimum: 1, default: DEFAULT_RECALL_WINDOW },
      },
    },
    retrieval: {
      type: "object",
      additionalProperties: false,
      properties: {
        fields: {
          type: "object",
          additionalProperties: false,
          properties: {
            body: { type: "number", minimum: 0, default: DEFAULT_LEXICAL_FIELD_WEIGHTS.body },
            keys: { type: "number", minimum: 0, default: DEFAULT_LEXICAL_FIELD_WEIGHTS.keys },
            cues: { type: "number", minimum: 0, default: DEFAULT_LEXICAL_FIELD_WEIGHTS.cues },
          },
        },
        priorBand: { type: "number", minimum: 0, maximum: MAX_PRIOR_BAND, default: DEFAULT_PRIOR_BAND },
        terms: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            ACTIVATION_TERMS.map((term) => [term, { type: "number", minimum: 0, default: DEFAULT_ACTIVATION_WEIGHTS[term] }]),
          ),
        },
        levels: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            Object.entries(DEFAULT_SCOPE_LEVELS).map(([level, value]) => [
              level,
              { type: "number", minimum: 0, maximum: 1, default: value },
            ]),
          ),
        },
        // Query cues (plan 219.1 Task 5): each a boolean or an object; both default on and rank only inside the band.
        time: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              additionalProperties: false,
              properties: { enabled: { type: "boolean", default: true }, episodes: { type: "boolean", default: true } },
            },
          ],
        },
        context: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                scope: { type: "boolean", default: true },
                paths: { type: "boolean", default: true },
                maxTerms: { type: "integer", minimum: 1, default: DEFAULT_CONTEXT_CUE_TERMS },
              },
            },
          ],
        },
        // Spreading activation over the association index (plan 219.1 Task 6); `false` also keeps no index.
        association: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                seeds: { type: "integer", minimum: 1, default: DEFAULT_ASSOCIATION_SEEDS },
                hops: { type: "integer", minimum: 1, maximum: MAX_ASSOCIATION_HOPS, default: DEFAULT_ASSOCIATION_HOPS },
                maxNodes: { type: "integer", minimum: 1, default: DEFAULT_ASSOCIATION_MAX_NODES },
              },
            },
          ],
        },
        // Recall modes (plan 219.1 Task 7): `mode` on memory.recall and its inference; `false` makes every call a lookup.
        modes: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                gather: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    window: { type: "integer", minimum: 1, default: DEFAULT_GATHER_WINDOW },
                    hits: { type: "integer", minimum: 1, default: DEFAULT_GATHER_HITS },
                    budget: { type: "integer", minimum: 1, default: DEFAULT_GATHER_BUDGET },
                    lambda: { type: "number", minimum: 0, maximum: 1, default: DEFAULT_GATHER_LAMBDA },
                  },
                },
              },
            },
          ],
        },
        // Metamemory (plan 219.1 Task 8): answer/partial/none thresholds fitted on the development abstention set; `false`
        // keeps no partial outcome (a result is shown at or above `partial`).
        metamemory: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                enabled: { type: "boolean", default: true },
                answer: { type: "number", minimum: 0, maximum: 1, default: DEFAULT_CONFIDENCE_ANSWER },
                partial: { type: "number", minimum: 0, maximum: 1, default: DEFAULT_CONFIDENCE_PARTIAL },
              },
            },
          ],
        },
      },
    },
    lifecycle: memoryFabricLifecycleSchema,
    // Retired (plan 219 Task 3): any value reaches the resolver, which fails with `promote_retired` and the Rehearsal hint.
    promote: { description: "Retired: session consolidation is replaced by Rehearsal. Any value fails with promote_retired." },
    decisions: {
      anyOf: [
        { const: false },
        {
          type: "object",
          additionalProperties: false,
          required: ["model"],
          properties: {
            model: { type: "string", minLength: 1, maxLength: 4096 },
            points: { type: "array", minItems: 1, maxItems: DECISION_POINTS.length, items: { enum: [...DECISION_POINTS] } },
          },
        },
      ],
    },
    workerLimits: { type: "object", additionalProperties: true },
  },
};

/**
 * Config fields of an experimental feature (plan 210 Task 7: an owner hold). They are outside the API level 1 promise
 * and can change or go in a minor version (README `## Compatibility`). The kernel's schema vocabulary has two tiers, so
 * the schema annotates these `tuning`; the README table and `stability.test.ts` carry the `experimental` tier.
 */
export const EXPERIMENTAL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "delivery.priming.directory",
  "delivery.priming.directory.maxTopics",
  "delivery.priming.directory.maxFiles",
  "delivery.priming.directory.maxTokens",
  "delivery.priming.directory.stopWords",
  "delivery.priming.scope",
  "delivery.priming.scope.maxTokens",
  "delivery.priming.exemplar",
]);

/**
 * Config fields whose value is a tuning default: ranking, scoring, budgets, caps, thresholds and
 * weights. Their value may change in a minor version. Every other field is `contract` — its shape
 * and meaning are frozen at API level 1 (README `## Compatibility`) — unless it is experimental.
 */
const TUNING_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "delivery.priming.inject.minSimilarity",
  "delivery.priming.inject.minScore",
  "delivery.priming.inject.fullTextScore",
  "delivery.priming.inject.cardExcerpt",
  "delivery.priming.inject.topK",
  "delivery.priming.inject.budgetTokens",
  "recall.expansion",
  "recall.window",
  "retrieval.fields",
  "retrieval.priorBand",
  "retrieval.terms",
  ...ACTIVATION_TERMS.map((term) => `retrieval.terms.${term}`),
  "retrieval.levels",
  ...Object.keys(DEFAULT_SCOPE_LEVELS).map((level) => `retrieval.levels.${level}`),
  "retrieval.time",
  "retrieval.time.enabled",
  "retrieval.time.episodes",
  "retrieval.context",
  "retrieval.context.enabled",
  "retrieval.context.scope",
  "retrieval.context.paths",
  "retrieval.context.maxTerms",
  "retrieval.association",
  "retrieval.association.enabled",
  "retrieval.association.seeds",
  "retrieval.association.hops",
  "retrieval.association.maxNodes",
  "retrieval.modes",
  "retrieval.modes.enabled",
  "retrieval.modes.gather",
  "retrieval.modes.gather.window",
  "retrieval.modes.gather.hits",
  "retrieval.modes.gather.budget",
  "retrieval.modes.gather.lambda",
  "retrieval.metamemory",
  "retrieval.metamemory.enabled",
  "retrieval.metamemory.answer",
  "retrieval.metamemory.partial",
  "delivery.priming.rules.maxTokens",
  "exchanges.maxSteps",
  "lessons.minTurnsBetweenNudges",
  "lessons.archiveAfterSessions",
  "episodes.maxExcerptBytes",
  "skills.minSuccesses",
  "skills.minSessions",
  "triggers.maxPerTurn",
  "triggers.extinctAfter",
  "triggers.window",
  "triggers.startPairings",
  "sensitization.turns",
  "delivery.priming.cues.budgetTokens",
  "delivery.priming.cues.maxPerTurn",
  "delivery.probation.maxNotes",
  "delivery.probation.budgetTokens",
  "delivery.procedures.maxPerTurn",
  "delivery.procedures.budgetTokens",
  "tools.maxFileBytes",
  "tools.maxViewEntries",
  "limits.maxEntryTextChars",
  "limits.rebuildBatchSize",
  "limits.rebuildMs",
  "consolidate.threshold",
  "lifecycle.verifyAfterSessions",
  "lifecycle.decay.episode",
  "lifecycle.decay.fact",
  "lifecycle.decay.preference",
  "lifecycle.decay.procedure",
  "lifecycle.decay.exchange",
  "lifecycle.storageWeights.explicit",
  "lifecycle.storageWeights.sessions",
  "lifecycle.storageWeights.helpful",
  "lifecycle.storageWeights.harmful",
  "lifecycle.storageWeights.outcome",
  "lifecycle.archive.retrievalBelow",
  "lifecycle.archive.storageBelow",
  "lifecycle.archive.graceSessions",
  "lifecycle.capacity.user.notes",
  "lifecycle.capacity.user.tokens",
  "lifecycle.capacity.agent.notes",
  "lifecycle.capacity.agent.tokens",
  "lifecycle.capacity.project.notes",
  "lifecycle.capacity.project.tokens",
  "lifecycle.episodeCapacity.notes",
  "lifecycle.episodeCapacity.tokens",
  "lifecycle.exchangeCapacity.hotTokens",
  "lifecycle.merge.duplicateDice",
  "workerLimits",
]);

/** Tag every field with its stability tier; `validateJsonSchema` ignores the extension keyword. */
function withStability(schema: JsonSchema, tuning: ReadonlySet<string>, path = ""): JsonSchema {
  const tierOf = (field: string): "tuning" | "contract" =>
    EXPERIMENTAL_CONFIG_FIELDS.has(field) || tuning.has(field) ? "tuning" : "contract";
  const properties = schema.properties;
  const tagged: JsonSchema = properties
    ? {
        ...schema,
        properties: Object.fromEntries(
          Object.entries(properties).map(([key, child]) => {
            const childPath = path ? `${path}.${key}` : key;
            return [key, { ...withStability(child, tuning, childPath), "x-prism-stability": tierOf(childPath) }];
          }),
        ),
      }
    : schema;
  if (schema.anyOf) return { ...tagged, anyOf: schema.anyOf.map((branch) => withStability(branch, tuning, path)) };
  if (schema.oneOf) return { ...tagged, oneOf: schema.oneOf.map((branch) => withStability(branch, tuning, path)) };
  return tagged;
}

/** The config schema. A literal secret fails validation; the `x-prism-secret` marker is enforced by the loader. */
export const memoryFabricConfigSchema: JsonSchema = withStability(fabricConfigSchema, TUNING_CONFIG_FIELDS);

/**
 * The presets, frozen. `conversational` is exactly the 188.10 Task 9 `x-tools` arm: verbatim exchanges,
 * passive delivery of exchanges only, no consolidation. Top-level keys only; see {@link expandPreset}.
 */
const PRESETS: Readonly<Record<MemoryFabricPresetName, Readonly<MemoryFabricConfig>>> = Object.freeze({
  conversational: Object.freeze({
    exchanges: Object.freeze({}),
    delivery: Object.freeze({
      priming: Object.freeze({ inject: Object.freeze({ query: "task", kinds: Object.freeze(["exchange"] as const) }) }),
    }),
    semantic: true,
  }),
  // Conversational history plus standing coding rules: confirmed capture, decisions first in the rules block, path rules as cues.
  coding: Object.freeze({
    exchanges: Object.freeze({}),
    delivery: Object.freeze({
      priming: Object.freeze({
        inject: Object.freeze({ query: "task", kinds: Object.freeze(["exchange"] as const) }),
        rules: Object.freeze({ kinds: Object.freeze(["decision", "preference", "procedure"] as const), capture: "confirm" as const }),
        cues: Object.freeze({ budgetTokens: 300, maxPerTurn: 3 }),
      }),
    }),
    semantic: true,
  }),
  // The setup gate M-4.1 measured (plan 220.1 Task 12.2, owner decision 2026-12-17-ltm-default-setup): the arms' common
  // base (conversational history with step traces) plus the two lanes that gained over it, conditioned responses
  // (row N1, sensitization as shipped) and cue-delivered procedures (row N4). Opt-in until plan 223's leave-one-out round.
  agent: Object.freeze({
    exchanges: Object.freeze({ steps: true }),
    delivery: Object.freeze({
      priming: Object.freeze({ inject: Object.freeze({ query: "task", kinds: Object.freeze(["exchange"] as const) }) }),
      procedures: true,
    }),
    triggers: true,
    semantic: true,
  }),
});

const PRESET_REVISIONS: Readonly<Record<MemoryFabricPresetName, number>> = {
  conversational: CONVERSATIONAL_PRESET_REVISION,
  coding: CODING_PRESET_REVISION,
  agent: AGENT_PRESET_REVISION,
};

/** The preset's own fields, cloned so a caller may mutate them (the bench ablations do). */
export function presetFields(name: MemoryFabricPresetName): MemoryFabricConfig {
  return structuredClone(PRESETS[name]);
}

/**
 * Replace every top-level preset field the host did not give. A field given explicitly wins whole: `exchanges` is not
 * deep-merged. `delivery` is the one exception: it groups independent mechanisms, so each `delivery.priming.<field>`
 * and each other `delivery.<field>` is the unit a host replaces, and `delivery.priming: false` replaces every priming
 * field. Returns the merged config and the preset fields the host changed.
 */
function expandPreset(config: MemoryFabricConfig): {
  config: MemoryFabricConfig;
  preset?: NonNullable<ResolvedMemoryFabricConfig["preset"]>;
} {
  if (config.preset === undefined) return { config };
  const name = config.preset;
  if (!Object.hasOwn(PRESETS, name)) throw new MemoryValidationError(`preset must be one of ${Object.keys(PRESETS).join(", ")}`);
  const fields = presetFields(name);
  // The loader applies schema defaults before this runs, so a given value equal to the preset's is not an override.
  const given = config as Record<string, unknown>;
  const differs = (a: unknown, b: unknown): boolean => a !== undefined && JSON.stringify(a) !== JSON.stringify(b);
  const overridden = Object.entries(fields)
    .filter(([key, value]) => key !== "delivery" && differs(given[key], value))
    .map(([key]) => key);
  const presetPriming = fields.delivery?.priming || {};
  const givenPriming = config.delivery?.priming;
  if (givenPriming === false) overridden.push("delivery.priming");
  else
    for (const [key, value] of Object.entries(presetPriming))
      if (differs((givenPriming as Record<string, unknown> | undefined)?.[key], value)) overridden.push(`delivery.priming.${key}`);
  const delivery =
    config.delivery === undefined
      ? fields.delivery
      : {
          ...fields.delivery,
          ...config.delivery,
          ...(fields.delivery?.priming === undefined || givenPriming === false
            ? {}
            : { priming: { ...presetPriming, ...(givenPriming ?? {}) } }),
        };
  return {
    config: { ...fields, ...config, ...(delivery === undefined ? {} : { delivery }) },
    preset: { name, revision: PRESET_REVISIONS[name], overridden },
  };
}

function resolveRecallWindow(value: unknown): number {
  if (value === undefined) return DEFAULT_RECALL_WINDOW;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  throw new MemoryValidationError("recall.window must be a positive integer");
}

function resolveRetrievalFields(value: unknown): LexicalFieldWeights {
  if (value === undefined) return DEFAULT_LEXICAL_FIELD_WEIGHTS;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new MemoryValidationError("retrieval.fields must be an object of body, keys and cues weights");
  const unknown = Object.keys(value).filter((name) => !Object.hasOwn(DEFAULT_LEXICAL_FIELD_WEIGHTS, name));
  if (unknown.length) throw new MemoryValidationError(`retrieval.fields has unknown field ${unknown.join(", ")}`);
  return resolveLexicalFieldWeights(value as Partial<LexicalFieldWeights>);
}

/** The activation keys of `retrieval`, without the lexical `fields`. */
function activationInput(value: MemoryFabricConfig["retrieval"]): ActivationConfigInput | undefined {
  if (value === undefined) return undefined;
  const { fields: _fields, ...rest } = value;
  return rest;
}

function resolveExpansion(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  throw new MemoryValidationError("recall.expansion must be a boolean");
}

export function resolveMemoryFabricConfig(config: MemoryFabricConfig = {}): ResolvedMemoryFabricConfig {
  const expanded = expandPreset(config);
  return resolveExpandedConfig(expanded.config, expanded.preset);
}

function resolveExpandedConfig(config: MemoryFabricConfig, preset: ResolvedMemoryFabricConfig["preset"]): ResolvedMemoryFabricConfig {
  if ("promote" in config) throw promoteRetiredError();
  for (const field of PRIMING_MOVED_FIELDS) if (field in config) throw primingFieldsMovedError(field);
  const input = config.store ?? (config.tools?.root ? "markdown" : "memory");
  const insideRoot = (value: string, label: string): string => {
    if (!config.tools?.root) throw new MemoryValidationError(`${label} requires tools.root`);
    const root = resolve(config.tools.root);
    const resolved = resolve(root, value);
    const rel = relative(root, resolved);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel))
      throw new MemoryValidationError(`${label} must stay inside tools.root`);
    return resolved;
  };
  let store: ResolvedMemoryFabricStore;
  if (input === "memory") store = "memory";
  else if (input === "markdown") store = { markdown: { dir: insideRoot("notes", "store.markdown.dir") } };
  else if ("markdown" in input) {
    const dir = insideRoot(input.markdown.dir ?? "notes", "store.markdown.dir");
    store = { markdown: input.markdown.indexWrite === undefined ? { dir } : { dir, indexWrite: input.markdown.indexWrite } };
  } else if ("sqlite" in input) store = { sqlite: { path: insideRoot(input.sqlite.path, "store.sqlite.path") } };
  else store = input;
  const resolvedScopes = resolveScopes(config);
  const exchanges = resolveExchangesConfig(config, resolvedScopes.scopes.active);
  const lessons = resolveLessonsConfig(config.lessons, exchanges);
  const lifecycle = resolveLifecycleConfig(config.lifecycle);
  // Every priming mechanism under one section (plan 220 Task 5); `priming: false` also zeroes the `priming` term.
  const priming = resolveFabricPrimingOptions(config.delivery?.priming, config.semantic !== false || Boolean(config.tools?.root));
  const activation = resolveActivationConfig(activationInput(config.retrieval));
  const retrieval = priming.enabled ? activation : { ...activation, terms: { ...activation.terms, priming: 0 } };
  return {
    ...(preset === undefined ? {} : { preset }),
    enabled: config.enabled !== false,
    semantic: config.semantic !== false,
    // Probation is on by default (plan 219 Task 5): one bounded query per session, and no block when no candidate qualifies.
    // Procedure delivery is off by default (plan 220 Task 2): one metadata scan per write version when on.
    delivery: {
      priming,
      probation: resolveFabricProbationOptions(config.delivery?.probation),
      procedures: resolveFabricProceduresOptions(config.delivery?.procedures),
    },
    // The team store is opt-in per checkout: its directory is a repository artefact, not a config default.
    team: resolveFabricTeamOptions(config.team, resolvedScopes.scopes.project?.root),
    scopes: resolvedScopes.scopes,
    ...(resolvedScopes.warning === undefined ? {} : { scopeWarning: resolvedScopes.warning }),
    store,
    tools: config.tools ?? {},
    ...(config.limits === undefined ? {} : { limits: config.limits }),
    ...(config.consolidate === undefined ? {} : { consolidate: config.consolidate }),
    exchanges,
    lessons,
    episodes: { maxExcerptBytes: resolveEpisodeExcerptBytes(config.episodes?.maxExcerptBytes) },
    skills: resolveFabricSkillsOptions(config.skills),
    triggers: resolveFabricTriggersOptions(config.triggers),
    sensitization: resolveSensitizationOptions(config.sensitization),
    lifecycle: { ...lifecycle, archive: { ...lifecycle.archive, lessonSessions: lessons.archiveAfterSessions } },
    recall: {
      expansion: resolveExpansion(config.recall?.expansion),
      window: resolveRecallWindow(config.recall?.window),
    },
    retrieval: { fields: resolveRetrievalFields(config.retrieval?.fields), ...retrieval },
    decisions: resolveDecisionsConfig(config.decisions),
    ...(config.workerLimits === undefined ? {} : { workerLimits: config.workerLimits }),
  };
}

/** `promote` (session consolidation) was retired by plan 219 Task 3; Rehearsal is the one door into long-term memory. */
export function promoteRetiredError(): MemoryValidationError {
  return new MemoryValidationError(
    'promote_retired: "promote" was retired (plan 219): session consolidation is replaced by Rehearsal, the one door into long-term memory; remove ltm.promote and turn on the rehearsal component (memory-system config "rehearsal")',
    "promote_retired",
  );
}

/** The lesson knobs. A nudge cites the turn's exchange, so it needs the exchange archive. */
function resolveLessonsConfig(
  input: MemoryFabricLessonsConfig | undefined,
  exchanges: ResolvedFabricExchangesOptions,
): ResolvedFabricLessonsOptions {
  const nudge = input?.nudge === true;
  if (nudge && !exchanges.enabled) throw new MemoryValidationError("lessons.nudge requires the exchange archive (exchanges)");
  const minTurnsBetweenNudges = input?.minTurnsBetweenNudges ?? DEFAULT_LESSON_NUDGE_TURNS;
  if (!Number.isSafeInteger(minTurnsBetweenNudges) || minTurnsBetweenNudges < 1)
    throw new MemoryValidationError("lessons.minTurnsBetweenNudges must be a positive integer");
  const archiveAfterSessions = input?.archiveAfterSessions ?? DEFAULT_LESSON_ARCHIVE_SESSIONS;
  if (!Number.isSafeInteger(archiveAfterSessions) || archiveAfterSessions < 1)
    throw new MemoryValidationError("lessons.archiveAfterSessions must be a positive integer");
  return { nudge, minTurnsBetweenNudges, archiveAfterSessions };
}

/**
 * The exchange archive's write scope (plan 188.9 Task 1c): `project` only when the project scope is
 * active *and* a root was declared (`scopes.project.root` or `tools.root`) — otherwise a conversational
 * host with no declared root would file history under whatever directory the process started in. Then
 * `user`, then `agent`, then the cwd-derived project, which is the only active scope left.
 */
function resolveExchangesConfig(config: MemoryFabricConfig, active: readonly ResolvedFabricScope[]): ResolvedFabricExchangesOptions {
  const input = config.exchanges;
  const enabled = input === true || (typeof input === "object" && input.enabled !== false);
  const declaredRoot = config.scopes?.project !== false && (config.scopes?.project?.root !== undefined || config.tools?.root !== undefined);
  const activeLevels = new Set(active.map((scope) => scope.level));
  const scope =
    declaredRoot && activeLevels.has("project")
      ? "project"
      : activeLevels.has("user")
        ? "user"
        : activeLevels.has("agent")
          ? "agent"
          : "project";
  const steps =
    typeof input === "object" && input.steps === true ? { maxSteps: input.maxSteps ?? DEFAULT_EXCHANGE_STEPS } : (false as const);
  return { enabled, scope, steps };
}

/**
 * Resolve the enabled levels. An invalid `project.id` or an unresolvable root disables the project
 * scope with a warning; enabling no level at all is a config error.
 */
function resolveScopes(config: MemoryFabricConfig): { scopes: ResolvedMemoryFabricConfig["scopes"]; warning?: string } {
  const tenantId = config.scopes?.tenantId ?? DEFAULT_TENANT;
  if (config.scopes?.priors !== undefined) throw recallPriorsMovedError("scopes.priors");
  const configuredRoot = resolve(config.scopes?.project === false ? process.cwd() : (config.scopes?.project?.root ?? process.cwd()));
  const user = config.scopes?.user !== false;
  const agent = config.scopes?.agent !== false;
  const projectConfig = config.scopes?.project;
  let project: ResolvedMemoryFabricConfig["scopes"]["project"];
  let scopeWarning: string | undefined;
  if (projectConfig !== false) {
    const id = projectConfig?.id;
    if (id !== undefined) {
      if (!PROJECT_ID.test(id)) {
        scopeWarning = `memory-fabric: scopes.project.id ${JSON.stringify(id)} is not <slug>--<id8>; project scope disabled`;
      } else {
        const split = id.indexOf("--");
        project = {
          resourceId: projectResourceId({ slug: id.slice(0, split), id8: id.slice(split + 2) }),
          source: "path",
          roots: [],
          root: configuredRoot,
        };
      }
    } else {
      try {
        const identity = resolveProjectIdentity(configuredRoot);
        project = { resourceId: projectResourceId(identity), source: identity.source, roots: identity.roots, root: configuredRoot };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unresolvable";
        scopeWarning = `memory-fabric: ${reason}; project scope disabled`;
      }
    }
  }
  const active: ResolvedFabricScope[] = [];
  if (project !== undefined) active.push({ level: "project", resourceId: project.resourceId });
  if (agent) active.push({ level: "agent", resourceId: "agent" });
  if (user) active.push({ level: "user", resourceId: "user" });
  if (active.length === 0) {
    throw new MemoryValidationError("scopes must enable at least one of user, agent, or project");
  }
  return {
    scopes: {
      tenantId,
      threadId: DEFAULT_THREAD,
      active,
      ...(project === undefined ? {} : { project }),
    },
    ...(scopeWarning === undefined ? {} : { warning: scopeWarning }),
  };
}
