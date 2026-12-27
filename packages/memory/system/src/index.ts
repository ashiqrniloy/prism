/**
 * `@arnilo/prism-memory-system` — the memory system as one package (roadmap Phase 11, memory model of
 * 2026-11-08, amended 2026-11-29 by plan 218.4: STM → Rehearsal → LTM, plus Sleep).
 *
 * Components (plan 216 Task 6): `stm`, `rehearsal`, `ltm` and `sleep`, each an object or `false`. The session tiers
 * (`src/session`) are `stm` (the per-session toggle, the background pass, the ledger, `memory.recall`'s session tier, the context
 * block and the compaction slot) and `rehearsal` (plan 219: the only door into long-term memory). Long-term memory (`src/ltm`, the former fabric package) is `ltm`; `sleep`
 * (plan 221, `src/sleep`) is offline consolidation over it, run by `memory:sleep`, `memory.system.sleep()` or a host
 * scheduler. A component that is off loads and registers nothing, and declares no capability; a configured
 * component whose dependency is off fails the load with `memory_system_component_missing`. The host imports nothing and
 * wires nothing: installing the package is the opt-in, and `memory:session` turns the session tiers on per session.
 *
 * Cost: the session tiers are off by default. With the toggle off, `context.build`, `turn.completed`,
 * and `compaction.when` each return after one synchronous state read — no model call, no store write,
 * no branch read. With it on, one pass per threshold reads the branch once and appends one ledger
 * record per recorded batch; each worker makes its own model call. Long-term memory retrieval is
 * lexical and makes no model call.
 *
 * ```ts
 * import memorySystem from "@arnilo/prism-memory-system";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model: "anthropic/claude-sonnet-4-5",
 *   packages: [memorySystem({ stm: { triggerTokens: 4_000 }, ltm: { preset: "conversational", tools: { root: "./memory" } } })],
 * });
 * const session = await agent.session();
 * await agent.commands.run("memory:session", {}, { session });
 * ```
 */

import { definePackage } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };

import { memorySystemCapabilities, resolveMemorySystemComponents } from "./components.js";
import { type MemorySystemConfig, memorySystemConfigSchema } from "./config.js";
import type { SessionRecall } from "./recall-surface.js";
import { createMemorySystemService, MEMORY_SYSTEM_SERVICE } from "./service.js";
import type { SessionTiers } from "./session/setup.js";
import type { SleepOptions, SleepReport } from "./sleep/index.js";

// The library surface: the components, the `memory.system` service, the session tiers (ledger, render, config) and
// long-term memory (notes, stores, recall, lifecycle, OKF bundles, the `memory.ltm` port).
export {
  MEMORY_SYSTEM_COMPONENTS,
  type MemorySystemComponent,
  type MemorySystemComponents,
  MemorySystemError,
  type MemorySystemErrorCode,
  resolveMemorySystemComponents,
} from "./components.js";
export {
  type MemorySleepConfig,
  type MemorySleepProceduresConfig,
  type MemorySleepSemanticizeConfig,
  type MemorySleepTriggersConfig,
  type MemorySystemComponentConfig,
  type MemorySystemConfig,
  memorySystemConfigSchema,
} from "./config.js";
export * from "./ltm/public.js";
export {
  MEMORY_SYSTEM_SERVICE,
  type MemorySystemScopeResult,
  type MemorySystemService,
  type MemorySystemStatus,
} from "./service.js";
export * from "./session/exports.js";
export type {
  SleepJobName,
  SleepJobReport,
  SleepOptions,
  SleepReport,
  SleepStop,
} from "./sleep/index.js";

const definition = definePackage<MemorySystemConfig>({
  name: "@arnilo/prism-memory-system",
  version: manifest.version,
  description:
    "The memory system: session tiers (STM, rehearsal) with a source-backed ledger, recall, and ledger-driven compaction, plus long-term memory (ltm).",
  requires: { api: 4 },
  // The union every component may use; `capabilitiesFor` narrows it to the enabled components'.
  capabilities: ["models", "session-state", "background", "slot:compaction", "credentials", "host-ui"],
  capabilitiesFor(config) {
    // A config with a missing dependency holds nothing; `setup` then fails with the named error.
    try {
      return memorySystemCapabilities(resolveMemorySystemComponents(config), { compaction: config.context?.compaction !== false });
    } catch {
      return [];
    }
  },
  config: memorySystemConfigSchema,
  async setup(prism) {
    // Composition first: a missing dependency fails before anything registers.
    const config = prism.config ?? {};
    const components = resolveMemorySystemComponents(config);
    let tiers: SessionTiers | undefined;
    let sleep: ((options?: SleepOptions) => Promise<SleepReport>) | undefined;
    prism.services.provide(
      MEMORY_SYSTEM_SERVICE,
      createMemorySystemService(
        components,
        () => tiers,
        () => sleep,
      ),
    );
    // Each component's code loads only when it is on. Long-term memory first: its hooks ran before the session tiers'
    // when the two were separate packages listed fabric-first, and the provider requests stay byte-identical (Task 5).
    let ltm: Awaited<ReturnType<typeof import("./ltm/index.js").setupLongTermMemory>>;
    if (components.ltm && typeof config.ltm === "object" && config.ltm !== null) {
      const { setupLongTermMemory } = await import("./ltm/index.js");
      // One recall surface (plan 219 Task 4): long-term memory's `memory.recall` reads the session tier, which sets up
      // after it, so the port is bound late. Every call runs after setup.
      ltm = await setupLongTermMemory(
        prism,
        config.ltm,
        components.stm ? lateSessionRecall(() => tiers?.recall) : undefined,
        components.sleep && typeof config.sleep === "object" && config.sleep !== null
          ? {
              config: config.sleep,
              bind: (run) => {
                sleep = run;
              },
            }
          : undefined,
      );
    }
    if (components.stm) {
      const { setupSessionTiers } = await import("./session/setup.js");
      // Rehearsal writes through long-term memory's port (plan 219 Task 2): the only door into LTM. Without long-term
      // memory's tools (`ltm: false`, or a store that did not open), the session tier registers `memory.recall` itself.
      tiers = setupSessionTiers(prism, components, components.rehearsal ? ltm : undefined, { recallTool: ltm === undefined });
    }
  },
});

/** A session recall port bound after setup: it answers nothing until the session tiers exist. */
function lateSessionRecall(get: () => SessionRecall | undefined): SessionRecall {
  const bound = (): SessionRecall => {
    const recall = get();
    if (recall === undefined) throw new Error("memory-system: the session tier of memory.recall is not set up");
    return recall;
  };
  return {
    enabled: (session) => get()?.enabled(session) ?? false,
    ids: (session, ids, detail) => bound().ids(session, ids, detail),
    query: (session, query, limit) => bound().query(session, query, limit),
    page: (session, args) => bound().page(session, args),
    recordNotes: async (session, via, noteIds) => get()?.recordNotes?.(session, via, noteIds),
    defersCandidateUse: (session) => get()?.defersCandidateUse?.(session) ?? false,
    scope: (session) => get()?.scope?.(session),
    refusedSource: async (session) => get()?.refusedSource?.(session),
  };
}

export default definition;
