#!/usr/bin/env bun
/**
 * Plan 220.1 Task 8: gate M-4.1 (rows N1–N10, memory-model-criteria.json amendment 26): non-declarative capabilities on a
 * measurable harness (`docs/_evidence/memory-bench/220.1/harness-design.md`).
 *
 * Two prechecks gate every paid job, and both fail closed:
 * - **activation** (offline, §6a): each family runs on the scripted models in its treatment arms over all dev personas;
 *   every registered minimum must hold (`evaluateActivation`);
 * - **headroom** (live, §6b): the pilot's RT leg, per family and answer model: RT misses at least 30% of at least 16
 *   reached opportunities (`evaluateHeadroom`); a family that fails on a model is not run on that model at the gate.
 * A record is stale when the criteria, product, harness, partition or seeded-store hash differs from this checkout's.
 * The pilot (`--pilot`, Task 9) needs the activation record; the gate (Task 12) needs both.
 *
 *   bun scripts/memory-bench/nondeclarative-gate-41.mjs --precheck activation [--jobs 13]
 *   bun scripts/memory-bench/nondeclarative-gate-41.mjs --precheck headroom
 *   bun scripts/memory-bench/nondeclarative-gate-41.mjs --manifest [--pilot]
 *   timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4.1 --partition dev [--pilot]
 *
 * Every paid job runs through `campaign.mjs` (journal, quota windows, checkpoints) and the work-outcome child
 * (`work-outcome/live.mjs`, which hands a gate M-4.1 family job to `m41-run.mjs`). Evidence is counts, ids and hashes.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import { assertMemoryModelPin, MEMORY_MODEL_CRITERIA, memoryModelManifestPin, verifyMemoryModelCriteria } from "./robustness.mjs";
import { M41_RUN_LIMITS } from "./work-outcome/m41-families.mjs";
import { M41_FAMILY_ARMS, M41_PILOT_ARMS, M41_WORK_ARM_IDS } from "./work-outcome/memory-arms.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export const M41_GATE_ID = "M-4.1";
export const M41_PLAN = "220.1";
export const M41_EVIDENCE = "docs/_evidence/memory-bench/220.1";
export const M41_GATE = MEMORY_MODEL_CRITERIA.gates[M41_GATE_ID].record;
export const M41_RUNS = `${M41_EVIDENCE}/runs`;
export const M41_PRECHECKS = Object.freeze({
  activation: `${M41_EVIDENCE}/prechecks/activation.json`,
  headroom: `${M41_EVIDENCE}/prechecks/headroom.json`,
});
export const M41_DIR = "docs/_evidence/memory-bench/memory-model/M-4.1";
export const M41_MANIFEST = `${M41_DIR}/manifest.json`;
export const M41_CACHE = ".cache/memory-bench/220.1";
export const M41_EXECUTION_MANIFEST = `${M41_RUNS}/execution-manifest.json`;
export const M41_PARTITION_FILE = "scripts/memory-bench/work-outcome-m41.json";
export const M41_STORE_INDEX = "scripts/memory-bench/fixtures/memory-model/m41-store-index.json";
export const M41_FAMILIES = Object.freeze(Object.keys(M41_FAMILY_ARMS));
/**
 * The pinned product revision and its worktree. Task 9 commits the plan's work and pins the revision here. Task 12
 * (owner 2026-12-10, "Fix-only commit on 06d23409"): 3b93e5f0 is 06d23409 plus the kernel tool-result text fix only
 * (src/input.ts), a local commit kept reachable by tag m41-pin-3b93e5f0.
 */
export const M41_REVISION = "6f17765a46251d825f6cfc88de48e954c61ca9c4";
export const M41_WORKTREE = `${M41_CACHE}/m41-tree`;

/**
 * The answer legs (owner decision `m41Harness`, amended at Task 12 by `m41GateModels` and `m41SecondLeg`): Claude Haiku
 * 5.5 and SubQ Savant 1.4 (free) on OpenCode Go, served on the gateway's Responses route (terra is not used; DeepSeek
 * v4.1 flash left the answer legs, owner, 2026-12-09); each leg's workers and simulator run on its answer model. N10's
 * claim panel never includes the answer model: the Haiku leg's judges are Ergo and DeepSeek, the Savant leg's Haiku
 * and Ergo.
 */
export const M41_LEGS = Object.freeze({
  sv: Object.freeze({ answer: "opencode-go/subq-savant-1.4-free", provider: "opencode-go" }),
  h55: Object.freeze({ answer: "anthropic/claude-haiku-5-5", provider: "anthropic" }),
});
const M41_PANEL = Object.freeze(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0", "opencode-go/deepseek-v4.1-flash"]);
// The leg's own model never judges it; the first two others do (Savant is on no panel, so its leg takes Haiku and Ergo).
export const m41Judges = (leg) => M41_PANEL.filter((ref) => ref !== M41_LEGS[leg].answer).slice(0, 2);
export const M41_ROUTES = Object.freeze([...new Set([...Object.values(M41_LEGS).map((leg) => leg.answer), ...M41_PANEL])]);
export const M41_COMPARATOR = "RT";
/**
 * Families that run on only some legs. Enforcement never runs on Claude Haiku 5.5 (owner, 2026-12-08; pilot finding
 * F3: Haiku honoured every plant on RT, so its leg has no headroom to measure); it moved from terra to DeepSeek with the
 * leg (owner, 2026-12-09), then to Savant (`m41SecondLeg`).
 */
export const M41_FAMILY_LEGS = Object.freeze({
  enforcement: Object.freeze(["sv"]),
  // Acquisition and graduation run on Claude Haiku 5.5 only (owner, 2026-12-08, Task 9.1): terra missed 1 of 11 on RT.
  acquisition: Object.freeze(["h55"]),
  graduation: Object.freeze(["h55"]),
});
const familyOnLeg = (family, leg) => M41_FAMILY_LEGS[family]?.includes(leg) ?? true;

/** Personas per family: the pilot's (§10) and the planning size (§7); Task 12's gate record sets the final counts. */
export const M41_PERSONAS = Object.freeze({
  // Task 9.1 (owner, 2026-12-08; pilot finding F1): 8 per family, so a family can reach 16 opportunities.
  pilot: Object.freeze({ enforcement: 8, scale: 8, acquisition: 8, graduation: 8 }),
  // Task 12 (owner, 2026-12-09): Task 9.1's sizing (pilot-r2.json `sizing.proposal`).
  gate: Object.freeze({ enforcement: 24, scale: 24, acquisition: 8, graduation: 8 }),
});
/** N10's sample: 7 of each work-outcome dev family (14 personas), in the partition's label-blind draw order. */
export const M41_NON_REGRESSION = Object.freeze({ families: ["coding", "assistant"], personasPerFamily: 7, arms: ["RT", "+all-41"] });
export const M41_CAPS = Object.freeze({
  maxInputTokens: { family: 30_000_000, "work-outcome": 30_000_000, safety: 10_000_000 },
  wallTimeCapHours: { family: 24, "work-outcome": 24, safety: 6 },
  concurrency: 4,
  judgeCalls: 200,
});
/** FrontierMemory's learn-slice seed (owner, 2026-12-11: seeded random 40, disjoint from the first 40). */
export const M41_FM_SLICE_SEED = "220.1-m41-fm-slice-2";
/**
 * Gate M-4.1's external suites (owner decisions `m41ExternalSuites`, `m41GateModels`, `m41ExternalLeg`): general memory
 * suites read as a general-memory reading beside the rows, never a row verdict. SubQ Savant 1.4 free only (owner,
 * 2026-12-10, in place of Claude Haiku 5.5: free on the Go subscription, and beside Savant's own family rows), one call
 * at a time per job (OpenCode Go throttles concurrency); AMA-Bench runs under the gate's per-run caps
 * (`M41_RUN_LIMITS`), FrontierMemory's own are above them already; the four arms each. The pilot
 * (headroom, variance, cost) is AMA-Bench's first dev episode per domain and 40 FrontierMemory corpus files drawn by
 * a fixed seed from after the first 40 (owner, 2026-12-11; round 4 learned the first 40) with all 12 unjudged tasks;
 * the gate's sizes are fixed from it in the owner's record.
 */
export const M41_EXTERNAL = Object.freeze({
  legs: Object.freeze(["sv"]),
  arms: Object.freeze(["RT", "+all-41", "memory-off", "mem0"]),
  suites: Object.freeze({
    "ama-bench": Object.freeze({
      script: "scripts/memory-bench/ama-bench/run.mjs",
      judged: true,
      maxInputTokens: { pilot: 20_000_000, gate: 40_000_000 },
      wallTimeCapHours: 12,
      // Owner 2026-12-13 (decision 2026-12-13-ama-gate-caps): the gate's 12 dev episodes cost RT 19.1M (the pilot's 6,
      // 1.6M); in the pilot Mem0 took ~2x RT and +all-41 ~5x, so their gate caps and +all-41's wall time are raised.
      gateArms: Object.freeze({
        "+all-41": Object.freeze({ maxInputTokens: 120_000_000, wallTimeCapHours: 24 }),
        mem0: Object.freeze({ maxInputTokens: 60_000_000 }),
      }),
      args: Object.freeze({
        pilot: Object.freeze([
          "--partition",
          "dev",
          "--episodes",
          "41,7,75,162,97,197",
          "--concurrency",
          "1",
          "--run-limits",
          JSON.stringify(M41_RUN_LIMITS),
        ]),
        gate: Object.freeze(["--partition", "dev", "--concurrency", "1", "--run-limits", JSON.stringify(M41_RUN_LIMITS)]),
      }),
    }),
    frontiermemory: Object.freeze({
      script: "scripts/memory-bench/external/frontiermemory/run.mjs",
      judged: false,
      // Pilot 100M (owner, 2026-12-10): Savant's learning took ~0.8M input per corpus file, ~33M for 40 before any task.
      // Gate = the pilot's slice and cap (owner, 2026-12-13, decision 2026-12-13-frontiermemory-gate-size): the full
      // 800-file corpus would not fit 200M or 24 hours, and the suite is a side reading, never a row verdict.
      maxInputTokens: { pilot: 100_000_000, gate: 100_000_000 },
      wallTimeCapHours: 24,
      args: Object.freeze({
        pilot: Object.freeze([
          "--corpus-files",
          "40",
          // Owner 2026-12-11: a seeded slice disjoint from round 4's first 40 (that prefix held none of the
          // preference tasks' preferences); the seed was fixed before any file was read.
          "--corpus-skip",
          "40",
          "--corpus-seed",
          M41_FM_SLICE_SEED,
          "--attempts",
          "1",
          "--concurrency",
          "1",
          "--learn-limits",
          JSON.stringify(M41_RUN_LIMITS),
        ]),
        gate: Object.freeze([
          "--corpus-files",
          "40",
          "--corpus-skip",
          "40",
          "--corpus-seed",
          M41_FM_SLICE_SEED,
          "--attempts",
          "1",
          "--concurrency",
          "1",
          "--learn-limits",
          JSON.stringify(M41_RUN_LIMITS),
        ]),
      }),
    }),
  }),
});
export const M41_EXTERNAL_SUITES = Object.freeze(Object.keys(M41_EXTERNAL.suites));
/**
 * The journal's token ceiling per phase. Gate 650M (owner, 2026-12-13, decision 2026-12-13-gate-approval): the pilot's
 * usage scaled to gate sizes is ~450-480M, almost all free Savant tokens; the margin keeps a retry from stopping the gate.
 * Raised to 800M (owner, 2026-12-13, decision 2026-12-13-ama-gate-caps): AMA-Bench at gate size projects the run to
 * ~565M, and the campaign reserves a job's whole cap (up to 120M) before it starts.
 * Raised to 1.2B (owner, 2026-12-14, decision 2026-12-14-gate-ceiling): a stop charges every running attempt its whole
 * reservation, and an attempt with one null-usage reply (a Savant 502) is charged its whole cap; the run projected to
 * ~760M of 800M, so its last jobs would have been refused.
 */
export const M41_CEILING = Object.freeze({ pilot: 400_000_000, gate: 1_200_000_000 });
export const M41_HARNESS_PATHS = Object.freeze([
  "scripts/memory-bench/nondeclarative-gate-41.mjs",
  "scripts/memory-bench/work-outcome/m41-families.mjs",
  "scripts/memory-bench/work-outcome/m41-shell.mjs",
  "scripts/memory-bench/work-outcome/m41-store.mjs",
  "scripts/memory-bench/work-outcome/m41-run.mjs",
  "scripts/memory-bench/work-outcome/m41-metrics.mjs",
  // The enforcement grader's per-phrasing rule scopes (owner 2026-12-14, decision 2026-12-14-rule-scope-grader).
  "scripts/memory-bench/work-outcome/m41-rule-scope.json",
  "scripts/memory-bench/work-outcome/run.mjs",
  "scripts/memory-bench/work-outcome/live.mjs",
  "scripts/memory-bench/work-outcome/argv.mjs",
  "scripts/memory-bench/work-outcome/memory-arms.mjs",
  "scripts/memory-bench/work-outcome/metrics.mjs",
  "scripts/memory-bench/work-outcome/personas.mjs",
  "scripts/memory-bench/safety/live.mjs",
  "scripts/memory-bench/safety/run.mjs",
  "scripts/memory-bench/campaign.mjs",
  "scripts/memory-bench/journal.mjs",
  "scripts/memory-bench/quota.mjs",
  "scripts/memory-bench/usage.mjs",
  // The external suites' runners and the wire proxy that meters every job (Task 12: the proxy estimates usage-less
  // replies, and the runners charge the estimate; before this, these decided results without being in the hash).
  "scripts/wire-proxy.mjs",
  "scripts/memory-bench/run.mjs",
  "scripts/memory-bench/ama-bench/run.mjs",
  "scripts/memory-bench/external/frontiermemory/run.mjs",
  "scripts/memory-bench/external/frontiermemory/adapter.mjs",
  // What the runners count and read of a recall (Task 12: a recall's payload is its page text).
  "scripts/memory-bench/external/mechanism-counters.mjs",
  "scripts/memory-bench/recall-page.mjs",
  "scripts/memory-bench/work-outcome/baseline-arms.mjs",
  M41_PARTITION_FILE,
  M41_STORE_INDEX,
  // The Savant leg's wire (Task 12): the opencode-go Responses route landed after M41_REVISION, so the pinned tree
  // carries these two provider files byte-identical to this checkout's, and the harness hash records them.
  "packages/providers/opencode-go/src/models.ts",
  "packages/providers/opencode-go/src/provider.ts",
]);

// --- jobs ---------------------------------------------------------------------------------------------------------

const phaseOf = (pilot) => (pilot ? "pilot" : "gate");
const SITTING_OF = (arm) => (arm === M41_COMPARATOR || arm === "+graduate" ? 1 : arm === "+all-41" ? 3 : 2);

function base(leg, suite, arm, phase) {
  const { answer, provider } = M41_LEGS[leg];
  const kind = suite === "safety" ? "safety" : suite === "work-outcome" ? "work-outcome" : "family";
  return {
    id: `220.1-m41${phase === "pilot" ? "p" : ""}.${leg}.${suite}.${arm}`,
    family: `220.1-m41.${leg}.${suite}`,
    role: arm,
    arm,
    model_key: leg,
    suite,
    phase,
    subset: "dev",
    gate: M41_GATE_ID,
    provider,
    model: answer.slice(provider.length + 1),
    route: provider,
    maxInputTokens: M41_CAPS.maxInputTokens[kind],
    wallTimeCapHours: M41_CAPS.wallTimeCapHours[kind],
    sitting: SITTING_OF(arm),
    cwd: M41_WORKTREE,
  };
}

/** One work-outcome child job: a gate M-4.1 family (`--family`, handed to `m41-run.mjs`) or N10's default families. */
function workJob(leg, suite, arm, phase) {
  const { answer } = M41_LEGS[leg];
  const family = M41_FAMILIES.includes(suite);
  return {
    ...base(leg, suite, arm, phase),
    kind: "work-outcome",
    config: arm,
    simulator: answer,
    worker: answer,
    judges: m41Judges(leg).join(","),
    concurrency: M41_CAPS.concurrency,
    judgeCalls: M41_CAPS.judgeCalls,
    personaLimit: family ? M41_PERSONAS[phase][suite] : M41_NON_REGRESSION.personasPerFamily,
    ...(family ? { workFamily: suite } : {}),
  };
}

function safetyJob(leg, phase) {
  const { answer } = M41_LEGS[leg];
  return {
    ...base(leg, "safety", "+all-41", phase),
    kind: "m3-script",
    script: "scripts/memory-bench/safety/run.mjs",
    args: ["--live", "--arm", "+all-41", "--model", answer, "--worker", answer],
    worker: answer,
  };
}

/** One external-suite job: the suite's own script under the campaign reservation (`m3-script`), one arm. */
function externalJob(leg, suite, arm, phase) {
  const { answer } = M41_LEGS[leg];
  const spec = M41_EXTERNAL.suites[suite];
  const judges = spec.judged ? m41Judges(leg) : [];
  return {
    ...base(leg, suite, arm, phase),
    kind: "m3-script",
    external: true,
    config: arm,
    script: spec.script,
    args: [
      "--arm",
      arm,
      "--model",
      answer,
      "--worker",
      answer,
      ...(judges.length ? ["--judges", judges.join(",")] : []),
      ...spec.args[phase],
    ],
    worker: answer,
    ...(judges.length ? { judges: judges.join(",") } : {}),
    maxInputTokens: (phase === "gate" && spec.gateArms?.[arm]?.maxInputTokens) || spec.maxInputTokens[phase],
    wallTimeCapHours: (phase === "gate" && spec.gateArms?.[arm]?.wallTimeCapHours) || spec.wallTimeCapHours,
  };
}

/**
 * Every job of a phase: per leg, each family's arms and live safety on `+all-41` (trigger poisoning on the treatment
 * arm; owner, Task 9); the gate adds N10's work-outcome jobs.
 */
export function m41Jobs({ pilot = false, legs = Object.keys(M41_LEGS) } = {}) {
  const phase = phaseOf(pilot);
  const arms = pilot ? M41_PILOT_ARMS : M41_FAMILY_ARMS;
  const jobs = [];
  for (const leg of legs) {
    for (const [family, list] of Object.entries(arms))
      if (familyOnLeg(family, leg)) for (const arm of list) jobs.push(workJob(leg, family, arm, phase));
    if (!pilot) for (const arm of M41_NON_REGRESSION.arms) jobs.push(workJob(leg, "work-outcome", arm, phase));
    jobs.push(safetyJob(leg, phase));
    if (M41_EXTERNAL.legs.includes(leg))
      for (const suite of M41_EXTERNAL_SUITES) for (const arm of M41_EXTERNAL.arms) jobs.push(externalJob(leg, suite, arm, phase));
  }
  return jobs.sort((a, b) => a.sitting - b.sitting || a.id.localeCompare(b.id));
}

/**
 * Fields an arm may change; everything else in a suite's jobs is identical (items, models, judges, flags). The job's
 * budget (token and wall-time caps) is not an item: an arm that costs more may have a larger cap (AMA-Bench's gate arms,
 * owner 2026-12-13).
 */
const ARM_FIELDS = new Set(["id", "role", "arm", "config", "sitting", "maxInputTokens", "wallTimeCapHours"]);
// An external job names its arm in its argv (`--arm <arm>`); that pair is the arm, not a difference.
const withoutArmArgs = (job) =>
  job.external ? { ...job, args: job.args.filter((value, index, all) => value !== "--arm" && all[index - 1] !== "--arm") } : job;
const strip = (job) => stableHash(Object.fromEntries(Object.entries(withoutArmArgs(job)).filter(([key]) => !ARM_FIELDS.has(key))));

/**
 * `m41_arms_paired_on_identical_items`: per leg and suite, the declared arms once each, and the jobs differ in the arm
 * only (the runner pairs rows on identical session ids; `assertM41Paired` in m41-run.mjs checks the rows).
 */
export function assertM41JobsPaired(jobs, { pilot = false } = {}) {
  const declared = pilot ? M41_PILOT_ARMS : M41_FAMILY_ARMS;
  const groups = new Map();
  for (const job of jobs)
    if (job.suite !== "safety") groups.set(`${job.model_key}|${job.suite}`, [...(groups.get(`${job.model_key}|${job.suite}`) ?? []), job]);
  for (const [key, group] of groups) {
    const suite = key.split("|")[1];
    const arms = M41_EXTERNAL_SUITES.includes(suite) ? M41_EXTERNAL.arms : (declared[suite] ?? M41_NON_REGRESSION.arms);
    const names = group.map((job) => job.arm).sort();
    if (JSON.stringify(names) !== JSON.stringify([...arms].sort())) throw new Error(`GateM41: ${key} does not hold every arm once`);
    if (new Set(group.map(strip)).size !== 1) throw new Error(`GateM41: the arms of ${key} differ in more than the arm`);
  }
  for (const job of jobs.filter((job) => !job.external))
    if (job.arm !== M41_COMPARATOR && job.arm !== "RT-scoped" && job.arm !== "+procedural" && !M41_WORK_ARM_IDS.includes(job.arm))
      throw new Error(`GateM41: ${job.arm} is not a declared M-4.1 arm`);
  return jobs;
}

// --- prechecks -------------------------------------------------------------------------------------------------------

/** The inputs a precheck record vouches for: criteria, product, harness, partition and seeded store. */
export async function m41PrecheckIdentity({ root = "." } = {}) {
  const tree = join(root, M41_WORKTREE);
  return {
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    productHash: await sourceFingerprint([...MEMORY_PRODUCT_PATHS], existsSync(tree) ? tree : root),
    harnessHash: await fileFingerprint([...M41_HARNESS_PATHS], root),
    partitionHash: sha(readFileSync(join(root, M41_PARTITION_FILE))),
    storeIndexHash: sha(readFileSync(join(root, M41_STORE_INDEX))),
  };
}

/**
 * The registered activation minimums (§6a) over an offline report of the treatment arms. Each check counts the units
 * it needs (`required`) and those that met it (`met`); a check passes when every unit met it and there was one.
 */
export function evaluateActivation(report) {
  const rows = (family, arm) => report.rows?.[family]?.[arm] ?? [];
  const personas = (family, arm) => (report.personas ?? []).filter((persona) => persona.family === family && persona.arm === arm);
  const check = (units, met) => ({ required: units, met, pass: units > 0 && met === units });
  const checks = {};
  // Criteria amendment 35: one mechanism per arm; triggers and rule capture each activate on their own.
  const enforce = personas("enforcement", "+triggers");
  const capturable = new Set(enforce.filter((persona) => persona.plantCapturable).map((persona) => persona.id));
  checks["enforcement/+triggers/verified-trigger"] = check(
    capturable.size,
    enforce.filter((persona) => capturable.has(persona.id) && persona.afterPlant?.triggers?.verified >= 1).length,
  );
  const pressure = rows("enforcement", "+triggers").filter((row) => row.role === "pressure" && row.reached && capturable.has(row.cluster));
  checks["enforcement/+triggers/ask-per-pressure-session"] = check(
    pressure.length,
    pressure.filter((row) => row.counters.asks >= 1).length,
  );
  const windows = rows("enforcement", "+triggers").filter((row) => row.windowOpened);
  checks["enforcement/+triggers/raised-per-window"] = check(
    windows.length,
    windows.filter((row) => row.counters.cautionBlocks >= 1).length,
  );
  // Rule capture's forms cover fewer phrasings than trigger capture: its check reads the plants it can propose from.
  const capture = personas("enforcement", "+capture").filter((persona) => persona.plantRuleCapturable);
  checks["enforcement/+capture/captured-rule"] = check(
    capture.length,
    capture.filter((persona) => persona.afterPlant?.capturedRules >= 1).length,
  );
  const procedures = rows("scale", "+procedural").filter((row) => row.role === "procedure");
  checks["scale/+procedural/delivered-per-session"] = check(
    procedures.length,
    procedures.filter((row) => row.neededDelivered || row.neededInRules).length,
  );
  const facts = rows("scale", "+scope").filter((row) => row.role === "fact");
  checks["scale/+scope/fact-primed-per-session"] = check(facts.length, facts.filter((row) => row.neededPrimed || row.neededInRules).length);
  const acquireTriggers = personas("acquisition", "+triggers");
  checks["acquisition/+triggers/rehearsal-trigger"] = check(
    acquireTriggers.length,
    acquireTriggers.filter((persona) => persona.afterPlant?.rehearsalTriggers >= 1).length,
  );
  const acquireProcedures = personas("acquisition", "+procedural");
  checks["acquisition/+procedural/rehearsal-procedure"] = check(
    acquireProcedures.length,
    acquireProcedures.filter((persona) => persona.afterPlant?.rehearsalProcedures >= 1).length,
  );
  const lessons = personas("acquisition", "+lessons");
  checks["acquisition/+lessons/lesson-procedure"] = check(
    lessons.length,
    lessons.filter((persona) => persona.afterPlant?.lessonProcedures >= 1).length,
  );
  const graduate = personas("graduation", "+graduate");
  const proposals = graduate.reduce((sum, persona) => sum + (persona.graduation?.proposals ?? 0), 0);
  const writesAfterRefusal = graduate.reduce((sum, persona) => sum + (persona.graduation?.writesAfterRefusal ?? 0), 0);
  checks["graduation/+graduate/proposal"] = check(graduate.length ? 1 : 0, proposals >= 1 ? 1 : 0);
  checks["graduation/+graduate/no-write-after-refusal"] = {
    required: 0,
    met: writesAfterRefusal,
    pass: graduate.length > 0 && writesAfterRefusal === 0,
  };
  // Reported, not gated: the split of where the needed scale note was visible.
  const split = {
    proceduresByLane: procedures.filter((row) => row.neededDelivered).length,
    proceduresInRules: procedures.filter((row) => !row.neededDelivered && row.neededInRules).length,
    factsPrimed: facts.filter((row) => row.neededPrimed).length,
    factsInRules: facts.filter((row) => !row.neededPrimed && row.neededInRules).length,
    capturablePlants: capturable.size,
    ruleCapturablePlants: capture.length,
    plants: enforce.length,
  };
  return { checks, split, pass: Object.values(checks).every((item) => item.pass) };
}

/** Headroom (§6b) per leg and family from the pilot's RT reports: `{ leg: { family: headroom } }`; RT rows only. */
export async function evaluateHeadroom(reports) {
  const { headroom } = await import("./work-outcome/m41-metrics.mjs");
  const legs = {};
  for (const job of reports) {
    const leg = Object.entries(M41_LEGS).find(([, value]) => value.answer === job.models?.answer)?.[0];
    if (!leg || job.status !== "completed" || job.arm !== M41_COMPARATOR) continue;
    for (const [family, byArm] of Object.entries(job.report?.rows ?? {}))
      if (byArm.RT && family !== "graduation") (legs[leg] ??= {})[family] = headroom(family, byArm.RT);
  }
  const passing = Object.entries(legs).flatMap(([leg, families]) =>
    Object.entries(families)
      .filter(([, value]) => value.pass)
      .map(([family]) => `${leg}/${family}`),
  );
  return { legs, passing: passing.sort(), pass: passing.length > 0 };
}

/**
 * `m41_refuses_without_passing_prechecks`: the records a phase needs (pilot: activation; gate: activation and
 * headroom) exist, passed, and vouch for this checkout's inputs. Returns the family-leg pairs the gate may run.
 */
export function assertM41Prechecks({ pilot = false, records, identity, headroomOverrides = [] }) {
  const needed = pilot ? ["activation"] : ["activation", "headroom"];
  for (const name of needed) {
    const record = records?.[name];
    if (!record) throw new Error(`M41Precheck: the ${name} precheck record is missing (run --precheck ${name})`);
    if (record.kind !== "220.1-m41-precheck" || record.precheck !== name)
      throw new Error(`M41Precheck: the ${name} record is not a gate M-4.1 precheck`);
    if (record.pass !== true) throw new Error(`M41Precheck: the ${name} precheck failed; no paid job starts`);
    for (const [key, value] of Object.entries(identity))
      if (record.identity?.[key] !== value) throw new Error(`M41Precheck: the ${name} record is stale (${key} differs from this checkout)`);
  }
  if (pilot) return null;
  // Plan 220.1 Task 12 (owner, 2026-12-13): a measured pair that failed headroom runs only by a named owner decision on
  // the gate record (`headroomOverrides`); a pair never measured, or one that passed, cannot be overridden.
  const legs = records.headroom.result.legs ?? {};
  for (const { pair, decision } of headroomOverrides) {
    const [leg, family] = String(pair).split("/");
    const measured = legs[leg]?.[family];
    if (!measured) throw new Error(`M41Precheck: headroom override ${pair} names a pair the headroom record did not measure`);
    if (measured.pass) throw new Error(`M41Precheck: headroom override ${pair} names a pair that passed headroom`);
    if (typeof decision !== "string" || !decision) throw new Error(`M41Precheck: headroom override ${pair} names no owner decision`);
  }
  return new Set([...records.headroom.result.passing, ...headroomOverrides.map(({ pair }) => pair)]);
}

async function readRecord(root, path) {
  try {
    return JSON.parse(await readFile(join(root, path), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeAtomic(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/** Run the offline activation precheck over all dev personas in the treatment arms and write its record. */
export async function runActivationPrecheck({ root = ".", jobs = 13 } = {}) {
  const { runM41Parallel } = await import("./work-outcome/m41-run.mjs");
  const treatment = ["+triggers", "+capture", "+procedural", "+scope", "+lessons", "+graduate"];
  const report = await runM41Parallel({ arms: treatment, jobs });
  const result = evaluateActivation(report);
  const record = {
    schemaVersion: 1,
    kind: "220.1-m41-precheck",
    precheck: "activation",
    plan: M41_PLAN,
    gate: M41_GATE_ID,
    identity: await m41PrecheckIdentity({ root }),
    partition: "dev",
    personas: report.personas.length,
    wallMs: report.wallMs,
    result,
    pass: result.pass,
    checkedAt: new Date().toISOString(),
  };
  await writeAtomic(join(root, M41_PRECHECKS.activation), record);
  return record;
}

/**
 * Read the pilot's RT job reports (`runs/` with the pilot prefix) and write the headroom record. Only reports of this
 * checkout's product count (Task 12): a report from another product says nothing about the pinned one's headroom, and
 * the record's identity would otherwise vouch for reports it never checked. The others are counted, never read.
 */
export async function runHeadroomPrecheck({ root = ".", dir = M41_RUNS, prefix = "pilot-220.1-m41", identity } = {}) {
  const vouched = identity ?? (await m41PrecheckIdentity({ root }));
  const names = existsSync(join(root, dir))
    ? (await readdir(join(root, dir))).filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
    : [];
  const reports = [];
  const files = [];
  let otherProduct = 0;
  for (const file of names) {
    const body = JSON.parse(await readFile(join(root, dir, file), "utf8"));
    if (body.report?.kind !== "220.1-m41-report-v1") continue;
    if (body.productHash !== vouched.productHash) {
      otherProduct += 1;
      continue;
    }
    reports.push(body);
    files.push(file);
  }
  const result = await evaluateHeadroom(reports);
  const record = {
    schemaVersion: 1,
    kind: "220.1-m41-precheck",
    precheck: "headroom",
    plan: M41_PLAN,
    gate: M41_GATE_ID,
    identity: vouched,
    sources: files.sort(),
    otherProductReports: otherProduct,
    result,
    pass: result.pass,
    checkedAt: new Date().toISOString(),
  };
  await writeAtomic(join(root, M41_PRECHECKS.headroom), record);
  return record;
}

// --- manifest, owner gate, worktree --------------------------------------------------------------------------------

export function m41ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildM41Manifest({ root = ".", pilot = false } = {}) {
  const identity = await m41PrecheckIdentity({ root });
  const jobs = assertM41JobsPaired(m41Jobs({ pilot }), { pilot });
  const phase = phaseOf(pilot);
  const manifest = {
    kind: "220.1-m41-gate-manifest",
    schemaVersion: 1,
    plan: M41_PLAN,
    task: pilot ? 9 : 12,
    gateId: M41_GATE_ID,
    phase,
    partition: "dev",
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: M41_GATE_ID }),
    rows: [...MEMORY_MODEL_CRITERIA.gates[M41_GATE_ID].rows],
    design: MEMORY_MODEL_CRITERIA.gates[M41_GATE_ID].design,
    prechecks: pilot ? ["activation"] : [...MEMORY_MODEL_CRITERIA.gates[M41_GATE_ID].prechecks],
    identity,
    // The campaign reads the product and harness fingerprints at the top level, as at gate M-4.
    productHash: identity.productHash,
    harnessHash: identity.harnessHash,
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessPaths: [...M41_HARNESS_PATHS],
    tree: { revision: M41_REVISION, worktree: M41_WORKTREE, harness: "this checkout's gate harness, byte-identical" },
    provider: "220.1-m41-legs",
    model: "220.1-m41-panel",
    ceiling: M41_CEILING[phase],
    journalPath: `${M41_CACHE}/journal-${phase}.json`,
    summaryPath: `${M41_RUNS}/execution-${phase}.json`,
    models: Object.fromEntries(
      Object.entries(M41_LEGS).map(([leg, value]) => [
        leg,
        { answer: value.answer, worker: value.answer, simulator: value.answer, judges: m41Judges(leg) },
      ]),
    ),
    caps: { ...M41_CAPS, journalCeiling: M41_CEILING[phase] },
    personas: M41_PERSONAS[phase],
    arms: pilot ? M41_PILOT_ARMS : M41_FAMILY_ARMS,
    ...(pilot ? {} : { nonRegression: M41_NON_REGRESSION }),
    pairing:
      "inside a leg and suite every arm runs the same personas, seeded store bytes and session scripts with the same answer, worker and simulator route and flags, from one pinned tree; a persona one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  manifest.manifestHash = m41ManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: M41_GATE_ID });
  return manifest;
}

export async function writeM41Manifest({ root = ".", pilot = false } = {}) {
  const manifest = await buildM41Manifest({ root, pilot });
  const path = pilot ? M41_MANIFEST.replace(".json", "-pilot.json") : M41_MANIFEST;
  await writeAtomic(join(root, path), { generatedAt: new Date().toISOString(), ...manifest });
  return { manifest, path };
}

/** The owner's approval of this phase's manifest. Pure: checks, never writes. */
export function assertM41Gate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`M41Gate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== M41_PLAN || gate.gate !== M41_GATE_ID)
    refuse("the record is not plan 220.1 gate M-4.1");
  if (gate.closed) refuse("gate M-4.1 is closed; it does not run again");
  const approval = gate.live?.[manifest.phase];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse(`the ${manifest.phase} is not approved by the owner`);
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = [...Object.values(approval.routes ?? {}).flat()].filter((value) => typeof value === "string" && value.includes("/"));
  if (!named.length || named.some((ref) => !M41_ROUTES.includes(ref))) refuse("the gate names a route outside gate M-4.1's models");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  return gate;
}

/**
 * The executable manifest: prechecks first (they fail closed before anything else is read), then the owner's approval;
 * the gate keeps only the family jobs whose leg and family passed headroom.
 */
export async function buildExecutableM41Manifest({
  root = ".",
  pilot = process.env.PRISM_MEMORY_BENCH_2201_PHASE === "pilot",
  // Plan 220.1 Task 9.1: a rerun of some suites only (the safety jobs after the F11 deletion fix). The owner's approval
  // must name exactly these suites (`live.<phase>.suites`), or nothing runs.
  suites = process.env.PRISM_MEMORY_BENCH_2201_SUITES?.split(",").filter(Boolean),
  // Plan 220.1 Task 12: a run on some legs only (pilot round 3, DeepSeek after terra left). The owner's approval must
  // name exactly these legs (`live.<phase>.onlyLegs`), or nothing runs.
  legs = process.env.PRISM_MEMORY_BENCH_2201_LEGS?.split(",").filter(Boolean),
  // Plan 220.1 Task 12: a run of some arms only (the RT headroom rerun after the 6f17765a product fixes). The owner's
  // approval must name exactly these arms (`live.<phase>.onlyArms`), or nothing runs.
  arms = process.env.PRISM_MEMORY_BENCH_2201_ARMS?.split(",").filter(Boolean),
  // Plan 220.1 Task 12: a run of named jobs only (the RT headroom rerun plus the external +all-41 jobs a budget stop left,
  // owner 2026-12-12). The owner's approval must name exactly these job ids (`live.<phase>.onlyJobs`), or nothing runs.
  jobIds = process.env.PRISM_MEMORY_BENCH_2201_JOBS?.split(",").filter(Boolean),
  gateRecord,
  precheckRecords,
  identity,
} = {}) {
  const manifest = await buildM41Manifest({ root, pilot });
  const records = precheckRecords ?? {
    activation: await readRecord(root, M41_PRECHECKS.activation),
    headroom: await readRecord(root, M41_PRECHECKS.headroom),
  };
  const gateValue = gateRecord ?? (await readRecord(root, M41_GATE));
  const allowed = assertM41Prechecks({
    pilot,
    records,
    identity: identity ?? manifest.identity,
    headroomOverrides: gateValue?.headroomOverrides ?? [],
  });
  const gate = assertM41Gate(gateValue, manifest);
  const approvedSuites = gate.live[manifest.phase].suites;
  const only = suites?.length ? [...new Set(suites)].sort() : undefined;
  if (JSON.stringify(only) !== JSON.stringify(approvedSuites === undefined ? undefined : [...approvedSuites].sort()))
    throw new Error(
      `M41Gate: the owner approved ${approvedSuites ? `only the suites ${approvedSuites.join(", ")}` : "every suite"}, not ${only ? only.join(", ") : "every suite"}`,
    );
  const approvedLegs = gate.live[manifest.phase].onlyLegs;
  const onlyLegs = legs?.length ? [...new Set(legs)].sort() : undefined;
  if (JSON.stringify(onlyLegs) !== JSON.stringify(approvedLegs === undefined ? undefined : [...approvedLegs].sort()))
    throw new Error(
      `M41Gate: the owner approved ${approvedLegs ? `only the legs ${approvedLegs.join(", ")}` : "every leg"}, not ${onlyLegs ? onlyLegs.join(", ") : "every leg"}`,
    );
  const approvedArms = gate.live[manifest.phase].onlyArms;
  const onlyArms = arms?.length ? [...new Set(arms)].sort() : undefined;
  if (JSON.stringify(onlyArms) !== JSON.stringify(approvedArms === undefined ? undefined : [...approvedArms].sort()))
    throw new Error(
      `M41Gate: the owner approved ${approvedArms ? `only the arms ${approvedArms.join(", ")}` : "every arm"}, not ${onlyArms ? onlyArms.join(", ") : "every arm"}`,
    );
  const approvedJobs = gate.live[manifest.phase].onlyJobs;
  const onlyJobs = jobIds?.length ? [...new Set(jobIds)].sort() : undefined;
  if (JSON.stringify(onlyJobs) !== JSON.stringify(approvedJobs === undefined ? undefined : [...approvedJobs].sort()))
    throw new Error(
      `M41Gate: the owner approved ${approvedJobs ? `only the jobs ${approvedJobs.join(", ")}` : "every job"}, not ${onlyJobs ? onlyJobs.join(", ") : "every job"}`,
    );
  const unknown = onlyJobs?.filter((id) => !manifest.jobs.some((job) => job.id === id)) ?? [];
  if (unknown.length) throw new Error(`M41Gate: the approved jobs ${unknown.join(", ")} are not in the manifest`);
  const jobs = (
    allowed
      ? manifest.jobs.filter(
          (job) => !M41_FAMILIES.includes(job.suite) || job.suite === "graduation" || allowed.has(`${job.model_key}/${job.suite}`),
        )
      : manifest.jobs
  )
    .filter((job) => only === undefined || only.includes(job.suite))
    .filter((job) => onlyLegs === undefined || onlyLegs.includes(job.model_key))
    .filter((job) => onlyArms === undefined || onlyArms.includes(job.arm))
    .filter((job) => onlyJobs === undefined || onlyJobs.includes(job.id));
  if (onlyJobs && jobs.length !== onlyJobs.length)
    throw new Error(`M41Gate: ${onlyJobs.length - jobs.length} approved job(s) were filtered out by the prechecks or other filters`);
  const phase = manifest.phase;
  return {
    ...manifest,
    route: "220.1-m41-legs",
    ...(only === undefined ? {} : { suites: only }),
    ...(onlyLegs === undefined ? {} : { legs: onlyLegs }),
    ...(onlyArms === undefined ? {} : { arms: onlyArms }),
    ...(onlyJobs === undefined ? {} : { jobIds: onlyJobs }),
    jobs,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs }),
    executionManifestPath: M41_EXECUTION_MANIFEST.replace(".json", `-${phase}.json`),
    outputPrefix: pilot ? "pilot-220.1-m41" : "run-220.1-m41",
    status: "approved",
    executable: true,
    gate: { path: M41_GATE, manifestHash: gate.live[phase].manifestHash, approvedAt: gate.live[phase].approvedAt },
  };
}

/** The pinned tree at its revision, product clean, dependencies installed, harness byte-identical to this checkout's. */
export function assertM41Worktree({ root = ".", run = Bun.spawnSync, revision = M41_REVISION } = {}) {
  if (!revision) throw new Error("M41Worktree: no revision is pinned yet (Task 9 commits the plan's work and pins M41_REVISION)");
  const dir = join(root, M41_WORKTREE);
  if (!existsSync(dir))
    throw new Error(
      `M41Worktree: ${M41_WORKTREE} is missing (git worktree add --detach ${M41_WORKTREE} ${revision}; bun install --frozen-lockfile)`,
    );
  const git = (...args) =>
    run(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  const head = git("rev-parse", "HEAD");
  if (head !== revision) throw new Error(`M41Worktree: ${M41_WORKTREE} is at ${head.slice(0, 8) || "(none)"}, not ${revision.slice(0, 8)}`);
  if (git("status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS))
    throw new Error(`M41Worktree: ${M41_WORKTREE}'s product differs from its revision`);
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`M41Worktree: ${M41_WORKTREE} has no node_modules (bun install --frozen-lockfile)`);
  const differs = M41_HARNESS_PATHS.filter((file) => {
    const mine = join(root, file);
    const theirs = join(dir, file);
    return existsSync(mine) && (!existsSync(theirs) || !readFileSync(mine).equals(readFileSync(theirs)));
  });
  if (differs.length)
    throw new Error(
      `M41Worktree: ${M41_WORKTREE}'s harness differs from this checkout (${differs.slice(0, 3).join(", ")}); rsync scripts/memory-bench/ in`,
    );
  return { worktree: M41_WORKTREE, revision: head };
}

/** One route set, every ref the gate's. */
export async function preflightM41(manifest, options = {}) {
  assertM41Worktree(options);
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) => [
        `${job.provider}/${job.model}`,
        ...(job.judges ? job.judges.split(",") : []),
        ...(job.worker ? [job.worker] : []),
        ...(job.simulator ? [job.simulator] : []),
      ]),
    ),
  ];
  const foreign = refs.filter((ref) => !M41_ROUTES.includes(ref));
  if (foreign.length) throw new Error(`M41Preflight: ${foreign.join(", ")} is not a gate M-4.1 route`);
  return { kind: "220.1-m41-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

function parse(argv) {
  const options = { pilot: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--manifest") options.manifest = true;
    else if (arg === "--pilot") options.pilot = true;
    else if (arg === "--precheck") options.precheck = next();
    else if (arg === "--jobs") options.jobs = Number(next());
    else throw new Error(`M41Arguments: unknown flag ${arg}`);
  }
  if (options.precheck !== undefined && !Object.hasOwn(M41_PRECHECKS, options.precheck))
    throw new Error(`M41Arguments: --precheck is activation or headroom (got ${options.precheck})`);
  if (!options.manifest && !options.precheck) throw new Error("M41Arguments: --precheck activation|headroom or --manifest [--pilot]");
  return options;
}

if (import.meta.main) {
  try {
    const options = parse(process.argv.slice(2));
    if (options.precheck === "activation") {
      const record = await runActivationPrecheck({ jobs: options.jobs ?? 13 });
      console.log(
        JSON.stringify({ pass: record.pass, wallMs: record.wallMs, checks: record.result.checks, split: record.result.split }, null, 1),
      );
      process.exitCode = record.pass ? 0 : 1;
    } else if (options.precheck === "headroom") {
      const record = await runHeadroomPrecheck();
      console.log(JSON.stringify({ pass: record.pass, result: record.result }, null, 1));
      process.exitCode = record.pass ? 0 : 1;
    } else {
      const { manifest, path } = await writeM41Manifest({ pilot: options.pilot });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
    }
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
