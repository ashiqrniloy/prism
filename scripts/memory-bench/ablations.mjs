import { validateJsonSchema } from "@arnilo/prism";
import {
  memoryFabricConfigSchema,
  memorySystemConfigSchema,
  resolveMemoryFabricConfig,
  resolveMemorySystemConfig,
} from "@arnilo/prism-memory-system";
import { presetFields } from "../../packages/memory/system/src/ltm/config.ts";
import { BENCH_SCOPES } from "./bench-scope.mjs";
import { presetField, withPrimingFields } from "./priming-config.mjs";
import { parseVariantSpecs, VARIANT_PATHS } from "./variants.mjs";

export function historicalVariants(specs = []) {
  return parseVariantSpecs(
    specs.filter((spec) => typeof spec === "string" && Object.keys(VARIANT_PATHS).some((key) => key.split("=")[0] === spec.split("=")[0])),
  );
}

/**
 * Plan 216 Task 4: the session tiers moved into `@arnilo/prism-memory-system` with renamed config
 * (`observer` → `stm`, `messageTokens` → `triggerTokens`, `dropper` → `rehearsal`; `reflector` became `wm`, which plan
 * 218.4 removed with working memory, so its `om.reflector.*` and `session.wm.*` paths are no ablation any more).
 * `session` is the arm's current name; `om` stays the arm id of finished plan 202/210 evidence and the
 * frozen OM-before row, and its `om.*` ablation paths translate onto the renamed fields.
 */
/** Historical `om.*` keys → session-tier keys. */
export const SESSION_ARM_KEYS = {
  observer: "stm",
  messageTokens: "triggerTokens",
  dropper: "rehearsal",
};

/**
 * Plan 216 Task 5: long-term memory (the fabric) is the memory system's `ltm` component. The arms take the component
 * names at the entry point: `session` → `om`, `session+ltm` → `om+fabric`, `ltm…` → `fabric…`. Internally, and in every
 * report, the arm keeps its historical id, so a new run compares like with like against plan 202/210 evidence, the
 * frozen criteria and resume fingerprints.
 */
export const ARM_ALIASES = Object.freeze({
  session: "om",
  "session+ltm": "om+fabric",
  ltm: "fabric",
  "ltm-agentic": "fabric-agentic",
  "ltm-x": "fabric-x",
  "ltm-x-tools": "fabric-x-tools",
  // Plan 219.2 Task 16: the external `full-history` baseline is the existing comparator (one implementation).
  "full-history": "full-truncated",
});

/** The historical arm id for a component-named arm; any other id is returned unchanged. */
export function canonicalArm(config) {
  return typeof config === "string" && Object.hasOwn(ARM_ALIASES, config) ? ARM_ALIASES[config] : config;
}

/** True for an arm that installs the session tiers: `session…`, or the historical `om…` ids. */
export function isSessionConfig(config) {
  return typeof config === "string" && (config.startsWith("session") || config.includes("om"));
}

const paths = new Set([
  "om.observer.messageTokens",
  "session.stm.triggerTokens",
  // Plan 219 Task 2: Rehearsal's backstop trigger and compression ratio replace its token target
  // (`om.dropper.targetTokens` / `session.rehearsal.targetTokens`, retired with no alias).
  "session.rehearsal.triggerTokens",
  "session.rehearsal.targetRatio",
  "session.rehearsal.episodes",
  "session.rehearsal.policy",
  "fabric.inject",
  "fabric.inject.query",
  "fabric.inject.budgetTokens",
  "fabric.inject.minSimilarity",
  "fabric.inject.topK",
  "fabric.directory",
  "fabric.consolidate",
  "fabric.consolidate.threshold",
  "fabric.exchanges",
  "fabric.lifecycle.verifyAfterSessions",
  "fabric.lifecycle.archive.retrievalBelow",
  "fabric.lifecycle.archive.storageBelow",
  "fabric.lifecycle.archive.graceSessions",
  "fabric.lifecycle.exchangeCapacity.hotTokens",
  "fabric.lifecycle.merge.duplicateDice",
  "fabric.rules",
  // Plan 209 Task 6: the `P+W` no-harm arm on plan 202's suites (tool steps, confirmed rule capture, the lesson nudge).
  "fabric.exchanges.steps",
  "fabric.rules.capture",
  "fabric.lessons.nudge",
  "fabric.cues",
  // Plan 210 Task 5 (gate C-1): the tuning-tier fields its arms set. Each is an existing product field.
  // Plan 219.1 Task 4: the activation score's band and term weights (gate M-T's leave-one-out arms).
  "fabric.retrieval.priorBand",
  "fabric.retrieval.terms.scope",
  // Plan 219.1 Task 9: `RT-cues` drops the Rehearsal-written cue field from the lexical match (field weight 0).
  "fabric.retrieval.fields.cues",
  "fabric.retrieval.terms.storage",
  "fabric.retrieval.terms.retrieval",
  "fabric.retrieval.terms.decay",
  // Plan 219.1 Task 5: the query cues' leave-one-out arms (`RT-time`: terms.time=0; `RT-context`: retrieval.context=false).
  "fabric.retrieval.terms.time",
  "fabric.retrieval.terms.context",
  "fabric.retrieval.time",
  "fabric.retrieval.context",
  // Plan 219.1 Task 6: spreading activation's leave-one-out (`RT-association`: terms.association=0, or association=false,
  // which also keeps no index) and its bounds.
  "fabric.retrieval.terms.association",
  "fabric.retrieval.association",
  "fabric.retrieval.association.seeds",
  "fabric.retrieval.association.hops",
  "fabric.retrieval.association.maxNodes",
  // Plan 219.1 Task 7: the recall modes' leave-one-out (`RT-modes`: retrieval.modes=false) and the gather bounds.
  // `fabric.recall.gather` left with the plan 210 flag (`mode: "gather"` replaces it).
  "fabric.retrieval.modes",
  "fabric.retrieval.modes.enabled",
  "fabric.retrieval.modes.gather.window",
  "fabric.retrieval.modes.gather.hits",
  "fabric.retrieval.modes.gather.budget",
  "fabric.retrieval.modes.gather.lambda",
  // Plan 219.1 Task 8: metamemory's leave-one-out (`RT-meta`: retrieval.metamemory=false) and its fitted thresholds.
  "fabric.retrieval.metamemory",
  "fabric.retrieval.metamemory.enabled",
  "fabric.retrieval.metamemory.answer",
  "fabric.retrieval.metamemory.partial",
  "fabric.recall.expansion",
  "fabric.inject.cardExcerpt",
  "fabric.inject.minScore",
  "fabric.decisions",
  "fabric.ontology.conceptPrior",
  "om.dropper.policy",
  // Plan 208 Task 3: the ontology arm's tuning, so Task 5 compares trigger policies without a code change.
  "wiki.consolidate.triggers",
  "wiki.consolidate.minNotes",
  "wiki.consolidate.minCoReads",
  "wiki.consolidate.minIntervalTurns",
  "wiki.consolidate.maxSubjectsPerPass",
  "wiki.consolidate.maxClaimsPerConcept",
  "wiki.consolidate.model",
  ...["episode", "fact", "preference", "procedure", "exchange"].map((k) => `fabric.lifecycle.decay.${k}`),
  ...["user", "agent", "project"].flatMap((scope) => ["notes", "tokens"].map((k) => `fabric.lifecycle.capacity.${scope}.${k}`)),
]);

/**
 * Plan 188.10 Task 4: the arms that ship passive injection *and* the memory tools. `agentic` means
 * tools with injection off; `-tools` means the product's shape, both on.
 */
export function isToolsConfig(config) {
  return typeof config === "string" && (config.includes("agentic") || config.endsWith("-tools") || isFullRConfig(config));
}

/**
 * Plan 219 Task 7 (gate M-3, row R6): `full-r` is the plan 219 product on the QA replay: STM and Rehearsal (episodes
 * on) on the worker route, and `P`'s long-term memory (`fabric-x-tools`, the conversational preset with the tools on)
 * with exchange step traces. The replay ends one episode per haystack session (`replay.mjs`).
 */
export const FULL_R_CONFIG = "full-r";
/**
 * The replay semantics of `full-r` (one episode per session, settled before the next); a change is a new protocol.
 * 2 (plan 219.2 Task 23): a producer ingests each conversation once and its questions answer from a copy.
 */
export const FULL_R_REPLAY_VERSION = 2;
/** Rehearsal's dispose budget on a live arm (the work-outcome arms' `M3_DISPOSE_TIMEOUT_MS`). */
export const FULL_R_DISPOSE_TIMEOUT_MS = 300_000;
export function isFullRConfig(config) {
  return config === FULL_R_CONFIG;
}
/** The STM/Rehearsal route of a `full-r` arm: `--worker`, else the answer model's route. */
export function fullRWorker(options = {}) {
  if (options.worker !== undefined) {
    if (typeof options.worker !== "string" || !/^[^/\s]+\/[^\s]+$/.test(options.worker))
      throw new Error("MemoryBenchArguments: --worker is provider/model");
    return options.worker;
  }
  return options.offline || !options.provider || !options.model ? "mock/synthetic" : `${options.provider}/${options.model}`;
}

/**
 * The manifest's write-side generation, recorded separately from `generation`. Plan 219 Task 3 retired the extractor
 * whose budget (`--write-output-tokens`, `--write-thinking`) it carried, so a live write side records the default.
 */
export function writeGeneration(options = {}) {
  if (options.offline) return null;
  return { temperature: 0, maxTokens: 4096 };
}

/** Plan 219 Task 3: the `fabric-xc` arms ran session consolidation (`ltm.promote`), retired with no alias. */
export const RETIRED_XC_ARMS = Object.freeze(["fabric-xc", "fabric-xc-agentic", "fabric-xc-tools"]);
export const XC_RETIRED =
  "the fabric-xc arms ran session consolidation, retired by plan 219 Task 3; Rehearsal is the one door into long-term memory";

/** Only shipped settings: unsupported historical mechanisms fail before any paid call. */
export function memoryConfigs(options, { lifecycle = false, policy = {} } = {}) {
  // Plan 210 Task 7 removed `retrieval: "hybrid"`: the fabric package is lexical and has no embeddings arm.
  if (options.config === "fabric-hybrid")
    throw new Error("MemoryBenchAblation: fabric-hybrid was removed with retrieval hybrid (plan 210 Task 7)");
  if (RETIRED_XC_ARMS.includes(options.config)) throw new Error(`MemoryBenchAblation: ${XC_RETIRED}`);
  const fullR = isFullRConfig(options.config);
  const baselineArm = options.config === "mem0" || options.config === "memory-file";
  if (options.worker !== undefined && !fullR && !baselineArm)
    throw new Error("MemoryBenchArguments: --worker sets the full-r arm's STM/Rehearsal route (or the mem0 baseline's model)");
  // `full-r`'s long-term memory is `P`'s: it takes the `fabric-x-tools` shape below, then adds exchange step traces.
  const shape = fullR ? "fabric-x-tools" : options.config;
  const worker = fullR ? fullRWorker(options) : undefined;
  const observational = fullR
    ? {
        enabled: true,
        stm: { model: worker },
        rehearsal: { model: worker, episodes: true, disposeTimeoutMs: FULL_R_DISPOSE_TIMEOUT_MS },
      }
    : isSessionConfig(options.config)
      ? {
          enabled: true,
          ...(options.offline || lifecycle ? { stm: { triggerTokens: options.offline ? 1 : 1000 } } : {}),
        }
      : null;
  const fabric = shape?.includes("fabric")
    ? {
        ...structuredClone(policy),
        inject:
          options.config === "fabric-agentic"
            ? false
            : (structuredClone(policy.inject) ?? {
                query: "task",
                kinds: lifecycle ? ["fact", "procedure", "episode", "file"] : ["episode", "fact", "file"],
              }),
        ...(!lifecycle ? { scopes: BENCH_SCOPES } : {}),
      }
    : null;
  // Plan 188.9 Task 9: the product-ingestion arms. `fabric-x` archives exchanges and delivers them
  // with Task 5's evidence-sized renderer, LLM-free write side. Plan 188.10 Task 4: `fabric-x-tools` is the
  // product's shipping shape — passive injection with the same kinds and defaults, and the memory tools left on.
  // Plan 188.11 Task 3: both are the conversational preset. Only what the arm adds to it is explicit; `inject`
  // stays the preset's unless a policy replaces it. (The `fabric-xc` arms, which also consolidated facts, are retired.)
  if (shape?.startsWith("fabric-x") && fabric) {
    fabric.preset = "conversational";
    delete fabric.inject;
    if (policy.inject !== undefined) fabric.inject = structuredClone(policy.inject);
  }
  // The preset's `exchanges` is `{}`; an explicit field replaces it whole, so this is the preset's value with steps on.
  if (fullR && fabric) fabric.exchanges = { ...structuredClone(presetFields(fabric.preset).exchanges ?? {}), steps: true };
  // MAB supplies raw fact lists, not conversations. Record this explicit corpus adapter override.
  if (fabric && options.suite === "memoryagentbench-cr" && fabric.inject !== false) {
    fabric.inject = { ...(fabric.inject ?? presetField(fabric.preset, "inject")), kinds: ["fact"] };
  }
  // Plan 208 Task 3: `--ontology` installs `@arnilo/prism-knowledge/wiki` next to the fabric. The key exists only on
  // an ontology arm, so every other arm's resolved config (and its protocol hash) is unchanged.
  if (options.ontology && !fabric) throw new Error("MemoryBenchArguments: --ontology needs a fabric arm");
  // The offline fixture holds a handful of notes, so its accumulation threshold is two, the smallest cluster the curator accepts (the OM arm does the same with messageTokens).
  const wiki = options.ontology ? { consolidate: options.offline ? { minNotes: 2 } : {} } : null;
  const configs = { om: observational, session: observational, fabric, ...(wiki ? { wiki } : {}) };
  const seen = new Set();
  if (options.ablate !== undefined && !Array.isArray(options.ablate)) throw new Error("MemoryBenchAblation: expected array");
  const historical = historicalVariants(options.ablate);
  const preloaded = process.execArgv.some((arg) => arg.endsWith("/variants.mjs"));
  const matching = JSON.stringify(historical) === JSON.stringify(JSON.parse(process.env.PRISM_MEMORY_BENCH_VARIANTS ?? "[]"));
  if (historical.length && (!preloaded || !matching))
    throw new Error("MemoryBenchAblation: historical variants require matching process preload");
  for (const spec of options.ablate ?? []) {
    if (typeof spec !== "string") throw new Error("MemoryBenchAblation: expected path=value");
    if (historical.includes(spec)) {
      const sessionSpec = spec.startsWith("om.") || spec.startsWith("session.");
      if ((sessionSpec && !observational) || (!sessionSpec && !fabric)) throw new Error("MemoryBenchAblation: inactive historical arm");
      continue;
    }
    const index = spec.indexOf("="),
      path = spec.slice(0, index),
      raw = spec.slice(index + 1);
    if (
      index < 1 ||
      !raw ||
      !paths.has(path) ||
      [...seen].some((key) => key === path || key.startsWith(`${path}.`) || path.startsWith(`${key}.`))
    )
      throw new Error("MemoryBenchAblation: unsupported or conflicting setting");
    seen.add(path);
    const [arm, ...rawKeys] = path.split(".");
    const keys = arm === "om" ? rawKeys.map((key) => SESSION_ARM_KEYS[key] ?? key) : rawKeys;
    let target = configs[arm];
    if (!target) throw new Error("MemoryBenchAblation: setting does not belong to selected arm");
    // An explicit field replaces the preset's whole value, so an ablation of one nested key starts from the preset's field.
    if (arm === "fabric" && fabric.preset !== undefined && fabric[keys[0]] === undefined) {
      const inherited = presetField(fabric.preset, keys[0]);
      if (inherited !== undefined) fabric[keys[0]] = inherited;
    }
    if (options.config === "fabric-agentic" && path.startsWith("fabric.inject"))
      throw new Error("MemoryBenchAblation: agentic arm fixes injection off");
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    if (raw === "on") value = true;
    if (raw === "off") value = false;
    if (path === "fabric.inject" && value === true) value = {};
    for (const key of keys.slice(0, -1)) {
      if (!target[key] || typeof target[key] !== "object") target[key] = {};
      target = target[key];
    }
    target[keys.at(-1)] = value;
  }
  if (observational) {
    if (!validateJsonSchema(memorySystemConfigSchema, observational).ok)
      throw new Error("MemoryBenchAblation: invalid session-memory settings");
    resolveMemorySystemConfig(observational);
  }
  // The arm is written in the bench's vocabulary; the product reads the priming fields under `delivery.priming`.
  const product = withPrimingFields(fabric);
  if (product) {
    if (!validateJsonSchema(memoryFabricConfigSchema, product).ok) throw new Error("MemoryBenchAblation: invalid fabric settings");
    resolveMemoryFabricConfig(product);
  }
  return { observational, fabric: product, ...(wiki ? { wiki } : {}) };
}

export function resolvedMemoryConfigs(configs) {
  const resolved = {
    observational: configs.observational ? resolveMemorySystemConfig(configs.observational) : null,
    fabric: configs.fabric ? resolveMemoryFabricConfig(configs.fabric) : null,
    // Explicit settings only: the package's defaults move its product hash, which every ontology manifest pins.
    ...(configs.wiki ? { wiki: structuredClone(configs.wiki) } : {}),
  };
  // Host filesystem identity is unnecessary in public measurement artifacts.
  if (resolved.fabric?.scopes.project) {
    delete resolved.fabric.scopes.project.root;
    delete resolved.fabric.scopes.project.roots;
  }
  return resolved;
}

export function defaultSnapshot() {
  const { scopes, tools, store, ...fabric } = resolveMemoryFabricConfig();
  return { observational: resolveMemorySystemConfig(), fabric };
}
