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
 * - `fold`: plan 218.2 Task 8's observation-masking baseline (context-engineering fold, no memory package);
 * - `full-r-scoped`, `full-r-primed`, `full-r-exemplar` (plan 220 Task 5, gate M-4 row L3): `full-r` with each session's
 *   task line as the episode scope (`scope.text: "$session"`). `full-r-scoped` turns scope pre-activation off, so the
 *   pair isolates priming from the scope's other readers (the context cue, procedures); `full-r-exemplar` adds
 *   exemplar priming.
 *
 * `$worker` and `$rehearsal` are replaced by the job's worker routes. Rehearsal also runs on dispose: work-outcome
 * sessions end by dispose, never by an explicit episode end, so its dispose budget is a live one (5 minutes).
 */
export const M3_DISPOSE_TIMEOUT_MS = 300_000;

/** Replaced per session by the session's task line (the opening's first line, before any planted fact). */
export const SESSION_SCOPE = "$session";

/** The episode scope a host would set for one work-outcome session: its task line, never a planted value. */
export function sessionScopeText(session) {
  return String(session.opening ?? "")
    .split("\n")[0]
    .trim();
}

/**
 * Plan 220.1 Task 12.2: scope pre-activation went off by default after gate M-4.1 (row N5). Every arm was defined and
 * measured with it on unless the arm turned it off, so an arm that does not name it keeps it on explicitly and resolves
 * to the config it ran with.
 */
export function withMeasuredScopePriming(config) {
  const ltm = config.ltm;
  if (ltm === undefined || ltm === false || ltm === null) return config;
  const priming = ltm.delivery?.priming;
  if (priming === false || (priming !== undefined && priming.scope !== undefined)) return config;
  return { ...config, ltm: { ...ltm, delivery: { ...ltm.delivery, priming: { ...priming, scope: true } } } };
}
/** Every arm of a table through {@link withMeasuredScopePriming}. */
const measured = (arms) => Object.fromEntries(Object.entries(arms).map(([id, arm]) => [id, withMeasuredScopePriming(arm)]));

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
  "RT-strength": Object.freeze([
    "fabric.retrieval.terms.storage=0",
    "fabric.retrieval.terms.retrieval=0",
    "fabric.retrieval.terms.decay=0",
  ]),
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

/**
 * Plan 220 Task 8 (gate M-4): the non-declarative arms, each `RT` (the plan 219.1 product, `full-r`'s config) plus one
 * mechanism, and `+all` with all three. Their `delivery` fields merge per field into the preset's (`expandPreset`):
 * - `+procedural` (row L1): cue-delivered procedures (`delivery.procedures`);
 * - `+triggers` (row L2): conditioned responses, with sensitization at its default (on); `+triggers-nosens` turns
 *   sensitization off, so the pair attributes it (owner, 2026-12-06);
 * - `+priming` (row L3): each session scoped by its task line, with scope pre-activation (default on) and exemplar
 *   priming; `RT-scoped` is its control: the same scope, pre-activation off (owner, 2026-12-06);
 * - `+all` (row L4, and the plan 210 transfers): procedures, triggers and priming together.
 * The plan 210 delivery and working-agent rows are read inside `+all`: `+all-tail` and `+all-rules` leave the passive
 * tail and the standing rules out (both on by default); rule capture and the lesson nudge are off by default, so their
 * arms add them to `+all` instead (`+all+capture`, `+all+lessons`).
 */
const plusAllLtm = Object.freeze({
  ...ltmBase,
  triggers: true,
  delivery: { procedures: true, priming: { exemplar: true } },
});
const plusAll = Object.freeze({ ...fullR, scope: { text: SESSION_SCOPE }, ltm: plusAllLtm });
const withAllDelivery = (priming) => ({
  ...plusAllLtm,
  delivery: { ...plusAllLtm.delivery, priming: { ...plusAllLtm.delivery.priming, ...priming } },
});
export const M4_WORK_ARMS = Object.freeze(
  measured({
    "RT-scoped": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: { ...ltmBase, delivery: { priming: { scope: false } } } },
    "+procedural": { ...fullR, ltm: { ...ltmBase, delivery: { procedures: true } } },
    "+triggers": { ...fullR, ltm: { ...ltmBase, triggers: true } },
    "+triggers-nosens": { ...fullR, ltm: { ...ltmBase, triggers: true, sensitization: false } },
    "+priming": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: { ...ltmBase, delivery: { priming: { exemplar: true } } } },
    "+all": plusAll,
    "+all-tail": { ...plusAll, ltm: withAllDelivery({ inject: false }) },
    "+all-rules": { ...plusAll, ltm: withAllDelivery({ rules: false }) },
    "+all+capture": { ...plusAll, ltm: withAllDelivery({ rules: { capture: "confirm" } }) },
    "+all+lessons": { ...plusAll, ltm: { ...plusAllLtm, lessons: { nudge: true } } },
  }),
);
export const M4_WORK_ARM_IDS = Object.freeze(Object.keys(M4_WORK_ARMS));

/**
 * Plan 220.1 Task 8 (gate M-4.1, criteria amendment 26, `harness-design.md` §3): each arm is `RT` plus one mechanism,
 * set per arm (no default changes). Rule capture needs the exchange archive, which `ltmBase` turns on.
 * - `+scope`: the session's scope with scope pre-activation on (its default) and exemplar priming off; `RT-scoped`
 *   (above) is its control;
 * - `+enforce` / `+enforce-nosens`: triggers and rule capture `confirm`, sensitization at its default (on) or off;
 * - `+acquire`: triggers and cue-delivered procedures, so Rehearsal's failure-acquired notes are delivered;
 * - `+lessons` / `+graduate`: the lesson nudge and cue-delivered procedures; `+graduate` adds skill graduation at the
 *   test config `skills { minSuccesses 3, minSessions 3 }` (the host proposes after each session);
 * - `+all-41`: procedures, triggers, capture, the lesson nudge and scope priming together; exemplar priming off.
 * `+procedural` is gate M-4's arm, reused.
 * Criteria amendment 34 (owner, 2026-12-13: "split them into single-mechanism arms"): the gate runs one mechanism per arm.
 * - `+triggers` / `+triggers-nosens`: triggers alone (plant statements captured as triggers after a yes; Rehearsal's
 *   repeated-failure triggers delivered), sensitization at its default (on) or off;
 * - `+capture`: rule capture `confirm` alone (standing rules into the rules block, no triggers).
 * `+lessons` keeps cue-delivered procedures (a lesson is a procedure note, unseen without them), so the nudge reads as
 * `+lessons` against `+procedural`. `+enforce` / `+enforce-nosens` / `+acquire` stay defined for the pilot's records.
 */
// Rule capture lives under `delivery.priming.rules` (plan 220 Task 5 moved the standing rules there).
const enforceLtm = Object.freeze({ ...ltmBase, triggers: true, delivery: { priming: { rules: { capture: "confirm" } } } });
const lessonsLtm = Object.freeze({ ...ltmBase, lessons: { nudge: true }, delivery: { procedures: true } });
/** `+all-41`'s rules block, in tokens (criteria amendment 28). */
export const M41_ALL_RULES_TOKENS = 600;
export const M41_GRADUATION_SKILLS = Object.freeze({ minSuccesses: 3, minSessions: 3 });
export const M41_WORK_ARMS = Object.freeze(
  measured({
    "+scope": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: { ...ltmBase, delivery: { priming: { exemplar: false } } } },
    "+enforce": { ...fullR, ltm: enforceLtm },
    "+enforce-nosens": { ...fullR, ltm: { ...enforceLtm, sensitization: false } },
    "+acquire": { ...fullR, ltm: { ...ltmBase, triggers: true, delivery: { procedures: true } } },
    "+triggers": { ...fullR, ltm: { ...ltmBase, triggers: true } },
    "+triggers-nosens": { ...fullR, ltm: { ...ltmBase, triggers: true, sensitization: false } },
    "+capture": { ...fullR, ltm: { ...ltmBase, delivery: { priming: { rules: { capture: "confirm" } } } } },
    "+lessons": { ...fullR, ltm: lessonsLtm },
    "+graduate": { ...fullR, ltm: { ...lessonsLtm, skills: { ...M41_GRADUATION_SKILLS } } },
    "+all-41": {
      ...fullR,
      scope: { text: SESSION_SCOPE },
      ltm: {
        ...ltmBase,
        triggers: true,
        lessons: { nudge: true },
        // The rules block is capped at 600 tokens (plan 220.1 Task 9.1, criteria amendment 28; pilot finding F2: the
        // default 2,000-token block held every seeded item, so scale read through it and not through the lanes).
        delivery: { procedures: true, priming: { exemplar: false, rules: { capture: "confirm", maxTokens: M41_ALL_RULES_TOKENS } } },
      },
    },
  }),
);
export const M41_WORK_ARM_IDS = Object.freeze(Object.keys(M41_WORK_ARMS));
/**
 * The arms each gate M-4.1 family runs (`harness-design.md` §10), every one paired with `RT` on identical items; and
 * the pilot's (Task 9, design §10: `RT` and `+all-41` per family, plus `+enforce` on enforcement).
 */
export const M41_FAMILY_ARMS = Object.freeze({
  enforcement: Object.freeze(["RT", "+triggers", "+triggers-nosens", "+capture", "+all-41"]),
  scale: Object.freeze(["RT", "RT-scoped", "+procedural", "+scope", "+all-41"]),
  acquisition: Object.freeze(["RT", "+triggers", "+procedural", "+lessons", "+all-41"]),
  graduation: Object.freeze(["+graduate"]),
});
/**
 * Plan 221 Task 7 (gate M-5, owner 2026-12-19 `m5Harness`): Sleep against no Sleep on gate M-4.1's families.
 * - `no-sleep`: `+all-41` exactly;
 * - `full`: `+all-41` with the sleep component on (`sleep.model` on the job's worker route); the harness runs one
 *   `memory:sleep` per persona project after every {@link M5_SLEEP_EVERY}th session (`sleep-cadence.mjs`).
 */
export const M5_SLEEP_EVERY = 3;
export const M5_WORK_ARMS = Object.freeze({
  "no-sleep": M41_WORK_ARMS["+all-41"],
  full: Object.freeze({ ...M41_WORK_ARMS["+all-41"], sleep: { model: "$worker" } }),
});
export const M5_WORK_ARM_IDS = Object.freeze(Object.keys(M5_WORK_ARMS));
/** Gate M-5's arms per suite: each family, the W1-W4 non-regression families and recurring-failure run both. */
export const M5_ARMS = Object.freeze(["no-sleep", "full"]);

export const M41_PILOT_ARMS = Object.freeze({
  enforcement: Object.freeze(["RT", "+enforce", "+all-41"]),
  scale: Object.freeze(["RT", "+procedural", "+scope", "+all-41"]),
  acquisition: Object.freeze(["RT", "+all-41"]),
  graduation: Object.freeze(["+graduate"]),
});

/**
 * Plan 223 Task 1 (gate A-dev, `223/final/design.md` section 3): the setup the owner chose, run by no arm before.
 * - `agent`: STM, Rehearsal with episodes, `ltm.preset: "agent"` (step traces, triggers, cue-delivered procedures);
 * - `agent-sleep`: `agent` with Sleep after every {@link M5_SLEEP_EVERY}rd session. This is the design's "full".
 * What the preset leaves off is off here by name, so no later default can move the arm: scope priming (which
 * {@link withMeasuredScopePriming} forces on for an arm that is silent), exemplars, rule capture, the lesson nudge,
 * start reminders, recall expansion, decisions and the team store. The comparator `P` is work-outcome-criteria.json's.
 */
const agentArm = Object.freeze({
  enabled: true,
  stm: { model: "$worker" },
  rehearsal: { model: "$worker", episodes: true, disposeTimeoutMs: M3_DISPOSE_TIMEOUT_MS },
  ltm: Object.freeze({
    preset: "agent",
    triggers: { startPairings: false },
    lessons: { nudge: false },
    recall: { expansion: false },
    decisions: false,
    team: false,
    delivery: { priming: { scope: false, exemplar: false, rules: { capture: "off" } } },
  }),
});
export const ADEV_WORK_ARMS = Object.freeze({
  agent: agentArm,
  "agent-sleep": Object.freeze({ ...agentArm, sleep: { model: "$worker" } }),
});
/** The gate a job names, and the one arm whose claims the judges read. */
export const ADEV_GATE = "A-dev";
export const ADEV_AUDIT_ARM = "agent-sleep";

export const M3_WORK_ARMS = Object.freeze(
  measured({
    "full-r": fullR,
    session: { enabled: true, stm: { model: "$worker" }, rehearsal: false, ltm: { preset: "conversational", exchanges: false } },
    "full-r-noprobation": { ...fullR, ltm: { ...ltmBase, delivery: { probation: false } } },
    "full-r-nosteps": { ...fullR, ltm: { preset: "conversational", exchanges: {} } },
    "full-r-tiered": { ...fullR, rehearsal: { ...fullR.rehearsal, model: "$rehearsal" } },
    fold: { contextEngineering: { fold: { summarize: "truncate" } } },
    "full-r-scoped": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: { ...ltmBase, delivery: { priming: { scope: false } } } },
    "full-r-primed": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: ltmBase },
    "full-r-exemplar": { ...fullR, scope: { text: SESSION_SCOPE }, ltm: { ...ltmBase, delivery: { priming: { exemplar: true } } } },
    // Plan 219.1 Task 9: `full-r` on the plan 219.1 product, and its leave-one-outs (each an LTM overlay of `full-r`'s).
    ...Object.fromEntries(RT_LIVE_ARM_IDS.map((arm) => [arm, { ...fullR, ltm: applyRtAblations(arm, ltmBase) }])),
    // Plan 220 Task 8: gate M-4's arms (above).
    ...M4_WORK_ARMS,
    // Plan 220.1 Task 8: gate M-4.1's arms (above).
    ...M41_WORK_ARMS,
    // Plan 221 Task 7: gate M-5's arms (above).
    ...M5_WORK_ARMS,
    // Plan 223 Task 0.6 follow-up (`start-check.mjs`): `full` with proven reminders shown from the session's start, and
    // only after their call. Both set it, so neither follows the product's default; `full` does.
    "full-start": { ...M5_WORK_ARMS.full, ltm: { ...M5_WORK_ARMS.full.ltm, triggers: { startPairings: 2 } } },
    "full-nostart": { ...M5_WORK_ARMS.full, ltm: { ...M5_WORK_ARMS.full.ltm, triggers: { startPairings: false } } },
    // Plan 223 Task 1: gate A-dev's arms (above).
    ...ADEV_WORK_ARMS,
  }),
);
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
  if (config.sleep) config.sleep.model = route(config.sleep.model);
  return config;
}
