/**
 * The `@arnilo/prism-memory-system` config (plan 216 Task 6): one schema over the components `stm`, `rehearsal`, `ltm`
 * and `sleep` (each an object, or `false` to turn it off) plus the shared `context`, `worker`, `recall` and
 * `enabled` fields. `ltm` carries the former fabric package's config, same fields. Which components an omitted value
 * turns on, and which dependency a configured one needs, is `resolveMemorySystemComponents` (`components.ts`).
 */
import type { JsonSchema, ModelRef } from "@arnilo/prism";
import { type MemoryFabricConfig, memoryFabricConfigSchema } from "./ltm/config.js";
import { type MemorySessionConfig, memorySessionConfigSchema } from "./session/config.js";

/** A component's config: an object turns it on, `false` turns it off, omitted (or `null`) resolves the default. */
export type MemorySystemComponentConfig<T> = T | false | null;

/**
 * `sleep` (plan 221 Task 2): offline consolidation, run by `memory:sleep`, `memory.system.sleep()` or a host scheduler.
 * `{}` turns it on with every job and the default caps.
 */
export interface MemorySleepConfig {
  /**
   * The model Sleep's model-calling jobs use: `"provider/model"` or a model object, its own setting apart from the
   * session workers'. Default: the agent's model. The `forget` job makes no model call; `conflicts` calls it per batch of conflicting pairs;
   * `semanticize` calls it once per cluster of recurring episodes.
   */
  readonly model?: ModelRef;
  /** Model calls one run may make, across jobs and scopes. Default 40. A run's `maxModelCalls` only narrows it. */
  readonly maxModelCalls?: number;
  /** Wall time one run may take, in milliseconds. Default 600,000 (10 minutes). A run's `maxMillis` only narrows it. */
  readonly maxMillis?: number;
  /**
   * The enabled jobs, from `["forget", "conflicts", "semanticize", "procedures", "triggers", "skills", "pack"]`. Default
   * every job.
   */
  readonly jobs?: readonly ("forget" | "conflicts" | "semanticize" | "procedures" | "triggers" | "skills" | "pack")[];
  /** The `semanticize` job (plan 221 Task 4): claims that recur across episodes become candidate notes. */
  readonly semanticize?: MemorySleepSemanticizeConfig;
  /** The `procedures` job (plan 221 Task 5): a way of doing a task that repeats across successful episodes. */
  readonly procedures?: MemorySleepProceduresConfig;
  /** The `triggers` job (plan 221 Task 5): failures that recur after the same call become candidate triggers. */
  readonly triggers?: MemorySleepTriggersConfig;
}

/** `sleep.procedures`: when repeated successful episodes yield a procedure, and how many clusters one sleep asks about. */
export interface MemorySleepProceduresConfig {
  /** Successful episodes, from at least 2 sessions, a procedure must repeat in. Default 3; 2 to 8. */
  readonly minEpisodes?: number;
  /** Clusters, one model call each, per scope in one sleep. Default 8. The rest wait for the next sleep. */
  readonly maxClustersPerRun?: number;
}

/** `sleep.triggers`: when a recurring failure becomes a candidate trigger. The job runs only with `ltm.triggers` on. */
export interface MemorySleepTriggersConfig {
  /** Sessions in which the same call must have failed the same way. Default 2; 2 to 8. */
  readonly minPairings?: number;
}

/** `sleep.semanticize`: when a recurring claim is a candidate, and how many clusters one sleep asks about. */
export interface MemorySleepSemanticizeConfig {
  /** Episodes, from at least 2 sessions, a claim must recur in. Default 3; 2 to 8 (a note cites at most 8 ids). */
  readonly minEpisodes?: number;
  /** Clusters, one model call each, per scope in one sleep. Default 8. The rest wait for the next sleep. */
  readonly maxClustersPerRun?: number;
}

/** Validated `packageConfig` for `@arnilo/prism-memory-system`. Every key is optional. */
export interface MemorySystemConfig extends Omit<MemorySessionConfig, "stm" | "rehearsal"> {
  /** Short-term memory: the observer, ledger, `recall` tool, context block and compaction slot. Omitted, it is on. */
  readonly stm?: MemorySystemComponentConfig<NonNullable<MemorySessionConfig["stm"]>>;
  /** Rehearsal: judges STM records into long-term memory. Needs `stm` and `ltm`. Omitted, it is on only when both are. */
  readonly rehearsal?: MemorySystemComponentConfig<NonNullable<MemorySessionConfig["rehearsal"]>>;
  /** Long-term memory: typed notes, scopes, recall and lifecycle behind the `memory.*` tools. Omitted, it is off. */
  readonly ltm?: MemorySystemComponentConfig<MemoryFabricConfig>;
  /** Offline consolidation (plan 221). Needs `ltm`. Omitted, it is off. */
  readonly sleep?: MemorySystemComponentConfig<MemorySleepConfig>;
}

/** `null` (the default: resolve from the other components), `false` (off) or an object (on, with the node's fields). */
const COMPONENT_SHAPES: JsonSchema["anyOf"] = [{ const: null }, { const: false }, { type: "object", additionalProperties: true }];

/**
 * A component node. It keeps the object's own `properties` (so an unknown or retired key keeps its named
 * `/<component>/<key>` error) without `type`, so `false` validates. `default: null` stops the kernel from materialising
 * the object from its fields' defaults, which would turn the component on whenever it is omitted.
 */
function componentNode(node: JsonSchema, description: string): JsonSchema {
  const { type: _object, ...shape } = node;
  return { ...shape, description, anyOf: COMPONENT_SHAPES, default: null, "x-prism-stability": "contract" };
}

const session = memorySessionConfigSchema.properties ?? {};

/**
 * Config sections outside the stability promise (plan 240 Task 4): every path under them is documented
 * `experimental` in the README's config stability table and may change or be removed in any release. The session
 * tier (`enabled`, `stm`, `context`, `worker`, `recall`, `recallLimits`) is under the promise.
 */
export const MEMORY_SYSTEM_EXPERIMENTAL_SECTIONS: ReadonlySet<string> = new Set(["rehearsal", "scope", "ltm", "sleep"]);

export const memorySystemConfigSchema: JsonSchema = {
  ...memorySessionConfigSchema,
  properties: {
    ...session,
    stm: componentNode(
      session.stm as JsonSchema,
      "Short-term memory (today's observer): an object turns it on, false turns it off. Omitted, it is on.",
    ),
    rehearsal: componentNode(
      session.rehearsal as JsonSchema,
      "Rehearsal: judges STM records into long-term memory at an episode end. Needs stm and ltm. Omitted, it is on only when both are; false turns it off.",
    ),
    // Authority (plan 253 Task 9): ltm holds its store root, tool root and trigger allow-list; provenance is per top-level key.
    ltm: {
      ...componentNode(
        memoryFabricConfigSchema,
        "Long-term memory: typed notes, scopes, recall and lifecycle behind the memory.* tools. Omitted, it is off.",
      ),
      "x-prism-authority": true,
    },
    sleep: componentNode(
      {
        type: "object",
        additionalProperties: false,
        properties: {
          model: {
            description: 'Sleep model: "provider/model" or a model object, apart from the session workers\'. Defaults to the agent model.',
            additionalProperties: true,
            anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }],
            "x-prism-stability": "contract",
          },
          maxModelCalls: {
            type: "integer",
            minimum: 0,
            description: "Model calls one sleep run may make, across jobs and scopes. Default 40.",
            "x-prism-stability": "tuning",
          },
          maxMillis: {
            type: "integer",
            minimum: 1,
            description: "Wall time one sleep run may take, in milliseconds. Default 600000.",
            "x-prism-stability": "tuning",
          },
          jobs: {
            type: "array",
            items: { type: "string", enum: ["forget", "conflicts", "semanticize", "procedures", "triggers", "skills", "pack"] },
            description:
              'The enabled Sleep jobs. Default every job: ["forget", "conflicts", "semanticize", "procedures", "triggers", "skills", "pack"].',
            "x-prism-stability": "contract",
          },
          semanticize: {
            type: "object",
            additionalProperties: false,
            description: "The semanticize job: claims that recur across episodes become candidate notes.",
            "x-prism-stability": "tuning",
            properties: {
              minEpisodes: {
                type: "integer",
                minimum: 2,
                maximum: 8,
                description: "Episodes, from at least 2 sessions, a claim must recur in. Default 3.",
                "x-prism-stability": "tuning",
              },
              maxClustersPerRun: {
                type: "integer",
                minimum: 1,
                description: "Clusters (one model call each) per scope in one sleep. Default 8.",
                "x-prism-stability": "tuning",
              },
            },
          },
          procedures: {
            type: "object",
            additionalProperties: false,
            description: "The procedures job: a way of doing a task that repeats across successful episodes becomes a candidate procedure.",
            "x-prism-stability": "tuning",
            properties: {
              minEpisodes: {
                type: "integer",
                minimum: 2,
                maximum: 8,
                description: "Successful episodes, from at least 2 sessions, a procedure must repeat in. Default 3.",
                "x-prism-stability": "tuning",
              },
              maxClustersPerRun: {
                type: "integer",
                minimum: 1,
                description: "Clusters (one model call each) per scope in one sleep. Default 8.",
                "x-prism-stability": "tuning",
              },
            },
          },
          triggers: {
            type: "object",
            additionalProperties: false,
            description:
              "The triggers job: a failure that recurs after the same call becomes a candidate remind trigger (needs ltm.triggers).",
            "x-prism-stability": "tuning",
            properties: {
              minPairings: {
                type: "integer",
                minimum: 2,
                maximum: 8,
                description: "Sessions in which the same call must have failed the same way. Default 2.",
                "x-prism-stability": "tuning",
              },
            },
          },
        },
      },
      "Offline consolidation: memory:sleep, memory.system.sleep() or a host scheduler runs it. Needs ltm. Omitted, it is off.",
    ),
  },
};
