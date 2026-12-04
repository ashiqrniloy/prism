/**
 * Plan 219 Task 7 (gate M-3): the memory-system arms of the work-outcome runner.
 *
 * `work-outcome-criteria.json` is pinned by hash (plan 209), so its six arms stay as they are. The gate's arms are
 * declared here instead. Each one is a full `memorySystem({...})` config apart from the per-persona store, tools root and
 * scopes, which `runPersonaArm` adds the same way for every arm:
 * - `full-r`: the plan 219 product: STM, Rehearsal (episodes on) and LTM (`P`'s preset with exchange steps);
 * - `session`: STM and LTM, no Rehearsal and no exchange capture: LTM is written only by the agent's own `memory.*`
 *   tools (memory-model-criteria.json `arms.session`: "no LTM writes from the session");
 * - `full-r-noprobation`: `full-r` without the probation channel (plan 219 Task 5);
 * - `full-r-nosteps`: `full-r` without exchange step traces (`write.exchange-steps`, the leave-one-out of plan 210);
 * - `full-r-tiered`: `full-r` with Rehearsal on the gate's stronger worker route (`$rehearsal`);
 * - `fold`: plan 218.2 Task 8's observation-masking baseline (context-engineering fold, no memory package).
 *
 * `$worker` and `$rehearsal` are replaced by the job's worker routes. Rehearsal also runs on dispose: work-outcome
 * sessions end by dispose, never by an explicit episode end, so its dispose budget is a live one (5 minutes).
 */
export const M3_DISPOSE_TIMEOUT_MS = 300_000;

const ltmBase = Object.freeze({ preset: "conversational", exchanges: { steps: true } });
const fullR = Object.freeze({
  enabled: true,
  stm: { model: "$worker" },
  rehearsal: { model: "$worker", episodes: true, disposeTimeoutMs: M3_DISPOSE_TIMEOUT_MS },
  ltm: ltmBase,
});

/**
 * Plan 219.1 Task 9 (gate M-T): the retrieval stages' leave-one-outs, as `--ablate` specs on the `fabric` config (the
 * QA runners and `retrieval-bench.mjs`) and as LTM overlays (the work-outcome, lifecycle and AMA-Bench arms). `RT` is
 * `full-r` on the plan 219.1 product; each leave-one-out is `RT` less one stage. `RT-scope` is offline only.
 */
export const RT_ABLATIONS = Object.freeze({
  RT: Object.freeze([]),
  "RT-cues": Object.freeze(["fabric.retrieval.fields.cues=0"]),
  "RT-time": Object.freeze(["fabric.retrieval.terms.time=0"]),
  "RT-context": Object.freeze(["fabric.retrieval.context=false"]),
  "RT-assoc": Object.freeze(["fabric.retrieval.terms.association=0"]),
  "RT-modes": Object.freeze(["fabric.retrieval.modes=false"]),
  "RT-meta": Object.freeze(["fabric.retrieval.metamemory=false"]),
  "RT-strength": Object.freeze(["fabric.retrieval.terms.storage=0", "fabric.retrieval.terms.retrieval=0", "fabric.retrieval.terms.decay=0"]),
  "RT-scope": Object.freeze(["fabric.retrieval.terms.scope=0"]),
});
/** The live RT arms (every one but the offline-only `RT-scope`). */
export const RT_LIVE_ARM_IDS = Object.freeze(Object.keys(RT_ABLATIONS).filter((arm) => arm !== "RT-scope"));

/** An RT arm's ablations applied to an LTM config (a copy): `fabric.a.b=v` sets `ltm.a.b = v`. */
export function applyRtAblations(arm, ltm = {}) {
  if (!Object.hasOwn(RT_ABLATIONS, arm)) throw new Error(`MemoryBenchArguments: unknown RT arm ${arm}`);
  const config = structuredClone(ltm);
  for (const spec of RT_ABLATIONS[arm]) {
    const index = spec.indexOf("=");
    const keys = spec.slice("fabric.".length, index).split(".");
    let target = config;
    for (const key of keys.slice(0, -1)) {
      if (!target[key] || typeof target[key] !== "object") target[key] = {};
      target = target[key];
    }
    target[keys.at(-1)] = JSON.parse(spec.slice(index + 1));
  }
  return config;
}

export const M3_WORK_ARMS = Object.freeze({
  "full-r": fullR,
  session: { enabled: true, stm: { model: "$worker" }, rehearsal: false, ltm: { preset: "conversational", exchanges: false } },
  "full-r-noprobation": { ...fullR, ltm: { ...ltmBase, delivery: { probation: false } } },
  "full-r-nosteps": { ...fullR, ltm: { preset: "conversational", exchanges: {} } },
  "full-r-tiered": { ...fullR, rehearsal: { ...fullR.rehearsal, model: "$rehearsal" } },
  fold: { contextEngineering: { fold: { summarize: "truncate" } } },
  // Plan 219.1 Task 9: `full-r` on the plan 219.1 product, and its leave-one-outs (each an LTM overlay of `full-r`'s).
  ...Object.fromEntries(RT_LIVE_ARM_IDS.map((arm) => [arm, { ...fullR, ltm: applyRtAblations(arm, ltmBase) }])),
});
export const M3_WORK_ARM_IDS = Object.freeze(Object.keys(M3_WORK_ARMS));
export const isM3WorkArm = (arm) => Object.hasOwn(M3_WORK_ARMS, arm);

/** One arm's memory-system config with the worker routes filled in (a string `provider/model`). */
export function m3SystemConfig(arm, { worker, rehearsal } = {}) {
  if (!isM3WorkArm(arm)) throw new Error(`WorkOutcomeArguments: unknown M-3 arm ${arm}`);
  const config = structuredClone(M3_WORK_ARMS[arm]);
  if (config.contextEngineering) return config;
  const route = (value) => {
    if (value === "$worker") {
      if (!worker) throw new Error(`WorkOutcomeArguments: arm ${arm} needs a worker route`);
      return worker;
    }
    if (value === "$rehearsal") {
      if (!rehearsal) throw new Error(`WorkOutcomeArguments: arm ${arm} needs a Rehearsal route`);
      return rehearsal;
    }
    return value;
  };
  if (config.stm) config.stm.model = route(config.stm.model);
  if (config.rehearsal) config.rehearsal.model = route(config.rehearsal.model);
  return config;
}
