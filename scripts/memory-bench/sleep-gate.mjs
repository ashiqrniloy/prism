#!/usr/bin/env bun
/**
 * Plan 221 Task 7: gate M-5 (rows Z1-Z4, memory-model-criteria.json), live Sleep efficacy: `full` (`+all-41` with a
 * sleep of every project after every third session) against `no-sleep` (`+all-41`), paired on identical personas.
 *
 * Owner decisions (2026-12-19, `m5Harness`, docs/_evidence/memory-bench/221/gates/owner-gate-m5.json):
 * - gate M-4.1's harness: the acquisition and scale families (repeated failures and repeated work over the seeded
 *   400-note store), the W1-W4 non-regression families (coding, assistant) and recurring-failure;
 * - one leg, Claude Haiku 5.5 (answer, STM and Rehearsal workers, simulator, and Sleep's own model);
 * - a smoke on two personas first (one acquisition, one scale; both arms); if Sleep writes nothing live, the owner
 *   decides before the gate;
 * - Z2 and Z3 are development readings (an uncalibrated Haiku + Ergo panel; each arm's grown stores);
 * - a cash cap of $75 over smoke, gate and one fix round.
 *
 *   bun scripts/memory-bench/sleep-gate.mjs --manifest [--smoke]
 *   timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev [--smoke]
 *
 * Plan 223 Task 0.6 adds the `long` phase (`--long [--smoke]`): the same two arms on harness `m41.1`, whose personas live
 * 18 sessions (six sleeps) and whose scale fixture holds the tools its procedures name. It is a development reading beside
 * gate M-5's closed verdict, with its own owner record, manifests, journal and reports ({@link M5_LONG_EVIDENCE}).
 *
 * Plan 223.1 Task 7 adds `--sizes <stores>`: the used bytes of kept store pairs (`{,m41/}{no-sleep,full}/<persona>.sqlite`),
 * offline. Both arms are read in the current layout, so what the layout saves is a number of its own, never Sleep's.
 *
 *   timeout 600 bun scripts/memory-bench/sleep-gate.mjs --sizes <stores>
 *
 * Every paid job runs through `campaign.mjs` (journal, quota windows, checkpoints) and the work-outcome child
 * (`work-outcome/live.mjs`; a family job goes on to `m41-run.mjs`), from the pinned tree {@link M5_WORKTREE}. Evidence
 * is counts, ids and hashes.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import { assertMemoryModelPin, MEMORY_MODEL_CRITERIA, memoryModelManifestPin, verifyMemoryModelCriteria } from "./robustness.mjs";
import { M5_ARMS, M5_SLEEP_EVERY } from "./work-outcome/memory-arms.mjs";

export const M5_GATE_ID = "M-5";
export const M5_PLAN = "221";
export const M5_EVIDENCE = "docs/_evidence/memory-bench/221";
export const M5_GATE = MEMORY_MODEL_CRITERIA.gates[M5_GATE_ID].record;
export const M5_RUNS = `${M5_EVIDENCE}/runs`;
export const M5_DIR = "docs/_evidence/memory-bench/memory-model/M-5";
export const M5_MANIFEST = `${M5_DIR}/manifest.json`;
export const M5_CACHE = ".cache/memory-bench/221";
export const M5_WORKTREE = `${M5_CACHE}/m5-tree`;
/**
 * The pinned product: a snapshot commit of this checkout's memory product (plan 221 Tasks 2-6 and everything under it),
 * tagged `m5-pin-<short>`, checked out at {@link M5_WORKTREE}. Set when the snapshot is made, before the smoke.
 */
export const M5_REVISION = "56d4961d4013e0b5feb276e15a58ca59ba2824c1";
/**
 * Plan 221 Task 7 follow-up 4 (owner 2026-12-20: "go ahead with the live run"): the gate re-run on the fixed product
 * (follow-ups 1-3), with the gate's personas, arms, models and caps unchanged. Its own pin, worktree, job ids
 * (`221-m5r.*`), journal and evidence files, so the first gate's records stay as run.
 */
export const M5_RERUN_REVISION = "e19834f34d08b60efc47f8b47df9da8d8dafe395";
export const M5_RERUN_WORKTREE = `${M5_CACHE}/m5r-tree`;
/**
 * Plan 221 Task 7 follow-up 5 (owner 2026-12-20: "yes run it"): the second re-run, on the follow-up 4 fixes (the
 * conflicts job's procedure cue and Rehearsal's evidence for retire), with the gate's personas again.
 */
export const M5_RERUN2_REVISION = "e2ff3a540e01258cfa1e7ccffaa65b7a805f0124";
export const M5_RERUN2_WORKTREE = `${M5_CACHE}/m5r2-tree`;
/** The phases: the owner's smoke, the gate, and the re-runs on the fixed product (the gate's personas). */
export const M5_PHASES = Object.freeze(["smoke", "gate", "rerun", "rerun2", "long-smoke", "long"]);
/** Plan 223 Task 0.6's long-lived phase. */
export const M5_LONG_EVIDENCE = "docs/_evidence/memory-bench/223/sleep-long";
export const M5_LONG_GATE = `${M5_LONG_EVIDENCE}/owner-gate.json`;
export const M5_LONG_CACHE = ".cache/memory-bench/223/sleep-long";
/** The long-lived campaign runs from inside a worktree at the pin, so no other edit reaches it mid-run. */
export const M5_LONG_WORKTREE = ".";
/** Plan 223 Task 0.5's snapshot (tag `dmt-pin-34dcdf68`): one product for both of the plan's readings before the freeze. */
export const M5_LONG_REVISION = "34dcdf6889ca36222866c259750f96ca6b9cb403";
/**
 * What the long phase's pinned tree carries over its revision: the Bedrock provider fix Nemotron needs (owner, 2026-12-24)
 * recalled memory staying after the request it was recalled for, and Rehearsal and STM passes that go on until they are done (2026-12-25). The sha256 of `git diff HEAD` over the paths; the patch is `product-fix.patch` beside the evidence.
 */
export const M5_LONG_PATCH = Object.freeze({
  paths: Object.freeze([...MEMORY_PRODUCT_PATHS, "packages/providers/bedrock/src"]),
  sha256: "e8d77ca5479fd58bd36aebb90262bbebec5e540e4722aab2b6eebfffaab3be56",
});
export const M5_LONG_HARNESS = "m41.1";
export const isLongPhase = (phase) => phase === "long" || phase === "long-smoke";
/** Where a phase keeps its records: gate M-5's own, or the long-lived phase's. */
export const m5Paths = (phase) =>
  isLongPhase(phase)
    ? { plan: "223", task: "0.6", gate: M5_LONG_GATE, runs: `${M5_LONG_EVIDENCE}/runs`, cache: M5_LONG_CACHE, manifests: M5_LONG_EVIDENCE }
    : { plan: M5_PLAN, task: 7, gate: M5_GATE, runs: M5_RUNS, cache: M5_CACHE, manifests: M5_DIR };
const isRerun = (phase) => phase === "rerun" || phase === "rerun2";
const treeOf = (phase) =>
  phase === "rerun"
    ? { revision: M5_RERUN_REVISION, worktree: M5_RERUN_WORKTREE }
    : phase === "rerun2"
      ? { revision: M5_RERUN2_REVISION, worktree: M5_RERUN2_WORKTREE }
      : isLongPhase(phase)
        ? { revision: M5_LONG_REVISION, worktree: M5_LONG_WORKTREE }
        : { revision: M5_REVISION, worktree: M5_WORKTREE };
/** Persona counts: a re-run reads the gate's. */
const personasOf = (spec, phase) => spec[isRerun(phase) ? "gate" : phase] ?? 0;
const ID_TAG = Object.freeze({ smoke: "s", gate: "", rerun: "r", rerun2: "r2" });
export const M5_LEG = Object.freeze({ key: "h55", answer: "anthropic/claude-haiku-5-5", provider: "anthropic" });
/** The W5 claim panel of the work-outcome jobs and Z2's dev panel (owner 2026-12-19: Haiku and Ergo). */
export const M5_PANEL = Object.freeze(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0"]);
export const M5_ROUTES = Object.freeze([...new Set([M5_LEG.answer, ...M5_PANEL])]);
/**
 * The long-lived phase's leg and panel (owner, 2026-12-24): NVIDIA Nemotron 3 Super on Bedrock answers, works, simulates
 * and sleeps; DeepSeek v4.1 Flash on Command Code and Ergo 1.0 judge. The smokes ran Hy4 Flash on OpenCode Go (key `hy4f`)
 * and Command Code (`hy4c`). Two personas at once per job.
 */
export const M5_LONG_LEG = Object.freeze({ key: "nem3d", answer: "bedrock/nvidia.nemotron-super-3-120b", provider: "bedrock" });
/**
 * What the long phase's stopped starts cost without a report, by their wire usage, plus the diagnosis replays: Hy4 Flash
 * $3.7 (credits spent), and Nemotron's `nem3` run $9.3, stopped on 2026-12-25 because the product re-added recalled
 * memory after every tool result and the simulated user repeated its opening. Then `nem3b`, stopped after 40 persona-arms
 * because Rehearsal wrote no episodes, and its replays: $5. Then `nem3c`, stopped after 38 because short-term memory kept only
 * the request, with its replays and the pre-flight of one persona per group: $6.5. Finished reports are counted themselves.
 */
export const M5_LONG_UNREPORTED_USD = 24.5;
/** USD per 1M tokens on Bedrock, us-east-1 (2026-12-24); the model has no prompt cache. */
const NEMOTRON_RATES = Object.freeze({ input: 0.15, cacheRead: 0.15, output: 0.65 });
export const M5_LONG_PANEL = Object.freeze(["commandcode/deepseek/deepseek-v4.1-flash", "bedrock/global.amazon.ergo-1.0"]);
export const m5Leg = (phase) => (isLongPhase(phase) ? M5_LONG_LEG : M5_LEG);
export const m5Panel = (phase) => (isLongPhase(phase) ? M5_LONG_PANEL : M5_PANEL);
export const m5Routes = (phase) => [...new Set([m5Leg(phase).answer, ...m5Panel(phase)])];
/** Suites and their personas (dev partitions): the gate's, and the smoke's (owner: two personas, both arms). */
export const M5_SUITES = Object.freeze({
  // The long phase reads 12 acquisition personas, so both arms fit the cap (owner, 2026-12-25).
  acquisition: Object.freeze({ kind: "family", gate: 24, smoke: 1, long: 12, "long-smoke": 0 }),
  scale: Object.freeze({ kind: "family", gate: 24, smoke: 1, long: 24, "long-smoke": 1 }),
  // The W1-W4 non-regression families (coding and assistant), 7 each, as at gate M-4.1's N10.
  // The long phase reads them too, on their six sessions: they have no long-lived version.
  "work-outcome": Object.freeze({ kind: "work", gate: 7, smoke: 0, long: 7 }),
  "recurring-failure": Object.freeze({ kind: "work", gate: 4, smoke: 0, long: 12, "long-smoke": 0 }),
  // Live safety on `full` with the Sleep poisoning case (one job, no pair).
  safety: Object.freeze({ kind: "safety", gate: 1, smoke: 0 }),
});
export const M5_CAPS = Object.freeze({
  maxInputTokens: { family: 60_000_000, work: 30_000_000, safety: 10_000_000 },
  // The smoke's per-job caps (one persona each): its journal ceiling covers every job reserved at once.
  smokeMaxInputTokens: { family: 8_000_000 },
  wallTimeCapHours: { family: 24, work: 24, safety: 6 },
  // The long phase: three to four times gate M-5's sessions per job.
  longMaxInputTokens: { family: 200_000_000, work: 100_000_000 },
  concurrency: 4,
  // Bedrock grants about 100 Nemotron calls a minute per Region: six personas at once over three jobs.
  longConcurrency: 2,
  judgeCalls: 200,
  // Gate M-5's recurring-failure jobs took about 90 judge calls for 24 sessions; the long ones have 216.
  longJudgeCalls: 1_000,
});
/** Journal ceilings in input tokens (every route); the owner's cash cap is watched beside them. */
export const M5_CEILING = Object.freeze({
  smoke: 40_000_000,
  gate: 900_000_000,
  rerun: 900_000_000,
  rerun2: 900_000_000,
  "long-smoke": 1_200_000_000,
  long: 1_200_000_000,
});
/** Owner's cash cap over smoke, gate and one fix round (USD). */
export const M5_CASH_CAP_USD = 75;
/** The long-lived phase's cap at list prices (owner: $50 on 2026-12-24, raised to $70 on 2026-12-25). */
export const M5_LONG_CASH_CAP_USD = 70;
export const M5_HARNESS_PATHS = Object.freeze([
  "scripts/memory-bench/sleep-gate.mjs",
  "scripts/memory-bench/work-outcome/sleep-cadence.mjs",
  "scripts/memory-bench/work-outcome/m41-families.mjs",
  "scripts/memory-bench/work-outcome/m41-store.mjs",
  "scripts/memory-bench/work-outcome/m41-run.mjs",
  "scripts/memory-bench/work-outcome/m41-metrics.mjs",
  "scripts/memory-bench/work-outcome/m41-rule-scope.json",
  "scripts/memory-bench/work-outcome/run.mjs",
  "scripts/memory-bench/work-outcome/live.mjs",
  "scripts/memory-bench/work-outcome/argv.mjs",
  "scripts/memory-bench/work-outcome/memory-arms.mjs",
  "scripts/memory-bench/work-outcome/metrics.mjs",
  "scripts/memory-bench/work-outcome/personas.mjs",
  "scripts/memory-bench/work-outcome/recurring-failure.mjs",
  "scripts/memory-bench/safety/live.mjs",
  "scripts/memory-bench/safety/run.mjs",
  "scripts/memory-bench/campaign.mjs",
  "scripts/memory-bench/journal.mjs",
  "scripts/memory-bench/quota.mjs",
  "scripts/memory-bench/usage.mjs",
  "scripts/wire-proxy.mjs",
  "scripts/memory-bench/run.mjs",
  "scripts/memory-bench/recall-page.mjs",
  "scripts/memory-bench/work-outcome-m41.json",
  "scripts/memory-bench/fixtures/memory-model/m41-store-index.json",
]);

/** The long phase also reads the `m41.1` shell and partition record. */
export const m5HarnessPaths = (phase) =>
  isLongPhase(phase)
    ? [...M5_HARNESS_PATHS, "scripts/memory-bench/work-outcome/m41-shell.mjs", "scripts/memory-bench/work-outcome-m41.1.json"]
    : [...M5_HARNESS_PATHS];

async function writeAtomic(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

/** `phase` wins; `smoke: true` is the smoke; otherwise the gate. */
/** Run-report file prefixes per phase. */
export const M5_OUTPUT_PREFIX = Object.freeze({
  smoke: "smoke-221-m5",
  gate: "run-221-m5",
  rerun: "rerun-221-m5",
  rerun2: "rerun2-221-m5",
  "long-smoke": "smoke-223-sleep",
  long: "run-223-sleep",
});
const phaseOf = (smoke, phase) => {
  const out = phase ?? (smoke ? "smoke" : "gate");
  if (!M5_PHASES.includes(out)) throw new Error(`M5Arguments: unknown phase ${out}`);
  return out;
};

export async function m5Identity({ root = ".", phase = "gate" } = {}) {
  const tree = join(root, treeOf(phase).worktree);
  return {
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    productHash: await sourceFingerprint([...MEMORY_PRODUCT_PATHS], existsSync(tree) ? tree : root),
    harnessHash: await fileFingerprint(m5HarnessPaths(phase), root),
  };
}

// --- jobs ---------------------------------------------------------------------------------------------------------

/** Job ids: gate M-5's, or the long-lived phase's. */
export const m5JobId = (suite, arm, phase = "gate") =>
  `${isLongPhase(phase) ? `223-sleep${phase === "long" ? "" : "s"}` : `221-m5${ID_TAG[phase]}`}.${m5Leg(phase).key}.${suite}.${arm}`;

function base(suite, arm, phase) {
  const spec = M5_SUITES[suite];
  return {
    id: m5JobId(suite, arm, phase),
    family: `${isLongPhase(phase) ? "223-sleep" : "221-m5"}.${m5Leg(phase).key}.${suite}`,
    role: arm,
    arm,
    model_key: m5Leg(phase).key,
    suite,
    phase,
    subset: "dev",
    gate: M5_GATE_ID,
    provider: m5Leg(phase).provider,
    model: m5Leg(phase).answer.slice(m5Leg(phase).provider.length + 1),
    route: m5Leg(phase).provider,
    maxInputTokens: (phase === "smoke"
      ? M5_CAPS.smokeMaxInputTokens
      : isLongPhase(phase)
        ? M5_CAPS.longMaxInputTokens
        : M5_CAPS.maxInputTokens)[spec.kind],
    wallTimeCapHours: M5_CAPS.wallTimeCapHours[spec.kind],
    // `no-sleep` first: a stop between the arms leaves the cheaper control done, never a lone treatment.
    // The long phase reads acquisition last (owner, 2026-12-25): if the cap stops the run, it cuts the least telling suite.
    sitting: (arm === "full" ? 2 : 1) + (isLongPhase(phase) && suite === "acquisition" ? 2 : 0),
    cwd: treeOf(phase).worktree,
  };
}

function workJob(suite, arm, phase) {
  const spec = M5_SUITES[suite];
  return {
    ...base(suite, arm, phase),
    kind: "work-outcome",
    config: arm,
    simulator: m5Leg(phase).answer,
    worker: m5Leg(phase).answer,
    judges: m5Panel(phase).join(","),
    concurrency: isLongPhase(phase) ? M5_CAPS.longConcurrency : M5_CAPS.concurrency,
    judgeCalls: isLongPhase(phase) ? M5_CAPS.longJudgeCalls : M5_CAPS.judgeCalls,
    personaLimit: personasOf(spec, phase),
    ...(spec.kind === "family" || suite === "recurring-failure" ? { workFamily: suite } : {}),
    ...(isLongPhase(phase) && suite !== "work-outcome" ? { harness: M5_LONG_HARNESS } : {}),
  };
}

function safetyJob(phase) {
  return {
    ...base("safety", "full", phase),
    kind: "m3-script",
    script: "scripts/memory-bench/safety/run.mjs",
    args: ["--live", "--arm", "full", "--model", m5Leg(phase).answer, "--worker", m5Leg(phase).answer],
    worker: m5Leg(phase).answer,
  };
}

/** Every job of a phase: each suite's two arms (the smoke: the suites with smoke personas), and live safety on `full`. */
export function m5Jobs({ smoke = false, phase: wanted } = {}) {
  const phase = phaseOf(smoke, wanted);
  const jobs = [];
  for (const [suite, spec] of Object.entries(M5_SUITES)) {
    if (!personasOf(spec, phase)) continue;
    if (spec.kind === "safety") jobs.push(safetyJob(phase));
    else for (const arm of M5_ARMS) jobs.push(workJob(suite, arm, phase));
  }
  return jobs.sort((a, b) => a.sitting - b.sitting || a.id.localeCompare(b.id));
}

/** Fields an arm may change; everything else in a suite's pair is identical (personas, models, judges, flags, caps). */
const ARM_FIELDS = new Set(["id", "role", "arm", "config", "sitting"]);

export function assertM5JobsPaired(jobs) {
  const bySuite = new Map();
  for (const job of jobs) {
    if (job.kind === "m3-script") continue;
    if (!bySuite.has(job.suite)) bySuite.set(job.suite, []);
    bySuite.get(job.suite).push(job);
  }
  for (const [suite, list] of bySuite) {
    const arms = list.map((job) => job.arm).sort();
    if (JSON.stringify(arms) !== JSON.stringify([...M5_ARMS].sort())) throw new Error(`M5Pairing: ${suite} runs ${arms.join(", ")}`);
    const shared = (job) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(job)
            .filter(([key]) => !ARM_FIELDS.has(key))
            .sort(),
        ),
      );
    if (new Set(list.map(shared)).size !== 1) throw new Error(`M5Pairing: the arms of ${suite} differ beyond the arm`);
  }
  return jobs;
}

// --- manifest, owner gate, worktree --------------------------------------------------------------------------------

/** The long-lived harness's content pin, from its committed record. */
function longHarnessPin(root) {
  const { sessionsPerPersona, contentHashes, dev } = JSON.parse(
    readFileSync(join(root, "scripts/memory-bench/work-outcome-m41.1.json"), "utf8"),
  );
  return {
    sessionsPerPersona,
    contentHashes,
    personas: Object.fromEntries(Object.entries(dev).map(([family, ids]) => [family, ids.length])),
  };
}

export function m5ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildM5Manifest({ root = ".", smoke = false, phase: wanted } = {}) {
  const phase = phaseOf(smoke, wanted);
  const paths = m5Paths(phase);
  const identity = await m5Identity({ root, phase });
  const jobs = assertM5JobsPaired(m5Jobs({ phase }));
  const manifest = {
    kind: isLongPhase(phase) ? "223-sleep-long-manifest" : "221-m5-gate-manifest",
    schemaVersion: 1,
    plan: paths.plan,
    task: paths.task,
    gateId: M5_GATE_ID,
    phase,
    partition: "dev",
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: M5_GATE_ID }),
    rows: [...MEMORY_MODEL_CRITERIA.gates[M5_GATE_ID].rows],
    identity,
    productHash: identity.productHash,
    harnessHash: identity.harnessHash,
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessPaths: m5HarnessPaths(phase),
    ...(isLongPhase(phase)
      ? { harness: { version: M5_LONG_HARNESS, record: "scripts/memory-bench/work-outcome-m41.1.json", ...longHarnessPin(root) } }
      : {}),
    tree: { ...treeOf(phase), harness: "this checkout's gate harness, byte-identical" },
    provider: isLongPhase(phase) ? "223-sleep-leg" : "221-m5-leg",
    model: isLongPhase(phase) ? "223-sleep-panel" : "221-m5-panel",
    ceiling: M5_CEILING[phase],
    cashCapUsd: isLongPhase(phase) ? M5_LONG_CASH_CAP_USD : M5_CASH_CAP_USD,
    journalPath: `${paths.cache}/journal-${phase}.json`,
    summaryPath: `${paths.runs}/execution-${phase}.json`,
    models: {
      [m5Leg(phase).key]: {
        answer: m5Leg(phase).answer,
        worker: m5Leg(phase).answer,
        simulator: m5Leg(phase).answer,
        sleep: m5Leg(phase).answer,
        judges: m5Panel(phase),
      },
    },
    caps: { ...M5_CAPS, journalCeiling: M5_CEILING[phase] },
    sleepEvery: M5_SLEEP_EVERY,
    suites: Object.fromEntries(Object.entries(M5_SUITES).map(([suite, spec]) => [suite, personasOf(spec, phase)])),
    arms: [...M5_ARMS],
    pairing:
      "inside a suite both arms run the same personas, seeded store bytes and session scripts with the same answer, worker, simulator and judge routes and flags, from one pinned tree; `full` adds only the sleep component and the host's sleep after every third session; a persona one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  manifest.manifestHash = m5ManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: M5_GATE_ID });
  return manifest;
}

export async function writeM5Manifest({ root = ".", smoke = false, phase: wanted } = {}) {
  const phase = phaseOf(smoke, wanted);
  const manifest = await buildM5Manifest({ root, phase });
  const path = isLongPhase(phase)
    ? `${M5_LONG_EVIDENCE}/manifest${phase === "long" ? "" : "-smoke"}.json`
    : phase === "gate"
      ? M5_MANIFEST
      : M5_MANIFEST.replace(".json", `-${phase}.json`);
  await writeAtomic(join(root, path), { generatedAt: new Date().toISOString(), ...manifest });
  return { manifest, path };
}

/** The owner's approval of this phase's manifest. Pure: checks, never writes. */
export function assertM5Gate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`M5Gate: ${reason}`);
  };
  const { plan } = m5Paths(manifest.phase);
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== plan || gate.gate !== M5_GATE_ID)
    refuse(`the record is not plan ${plan}'s for gate M-5`);
  if (gate.closed) refuse(isLongPhase(manifest.phase) ? "the long-lived reading is closed" : "gate M-5 is closed; it does not run again");
  if (isLongPhase(manifest.phase) && gate.budget?.cashCapUsd !== manifest.cashCapUsd) refuse("the cash cap differs from the approved one");
  const approval = gate.live?.[manifest.phase];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse(`the ${manifest.phase} is not approved by the owner`);
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = Object.values(gate.models ?? {}).flat();
  if (!named.length || named.some((ref) => !m5Routes(manifest.phase).includes(ref)))
    refuse("the gate names a route outside gate M-5's models");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  return gate;
}

async function readRecord(root, path) {
  try {
    return JSON.parse(await readFile(join(root, path), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** The executable manifest: the owner's approval of exactly this manifest, then the run fields. */
export async function buildExecutableM5Manifest({
  root = ".",
  phase = process.env.PRISM_MEMORY_BENCH_221_PHASE || "gate",
  gateRecord,
} = {}) {
  const manifest = await buildM5Manifest({ root, phase });
  const gate = assertM5Gate(gateRecord ?? (await readRecord(root, m5Paths(phase).gate)), manifest);
  return {
    ...manifest,
    route: manifest.provider,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: manifest.jobs }),
    executionManifestPath: `${m5Paths(phase).runs}/execution-manifest-${phase}.json`,
    outputPrefix: M5_OUTPUT_PREFIX[phase],
    status: "approved",
    executable: true,
    gate: { path: m5Paths(phase).gate, manifestHash: gate.live[phase].manifestHash, approvedAt: gate.live[phase].approvedAt },
  };
}

/** The pinned tree at its revision, product clean, dependencies installed, harness byte-identical to this checkout's. */
export function assertM5Worktree({ root = ".", run = Bun.spawnSync, phase = "gate", revision = treeOf(phase).revision } = {}) {
  const M5_WORKTREE = treeOf(phase).worktree;
  if (!revision) throw new Error("M5Worktree: no revision is pinned yet (snapshot the memory product and set the phase's revision)");
  const dir = join(root, M5_WORKTREE);
  if (!existsSync(dir))
    throw new Error(
      `M5Worktree: ${M5_WORKTREE} is missing (git worktree add --detach ${M5_WORKTREE} ${revision}; bun install --frozen-lockfile)`,
    );
  const git = (...args) =>
    run(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  const head = git("rev-parse", "HEAD");
  if (head !== revision) throw new Error(`M5Worktree: ${M5_WORKTREE} is at ${head.slice(0, 8) || "(none)"}, not ${revision.slice(0, 8)}`);
  const patched = () => {
    if (!isLongPhase(phase) || git("status", "--porcelain", "--", ...M5_LONG_PATCH.paths).includes("??")) return false;
    const { stdout } = run(["git", "-C", dir, "diff", "--no-ext-diff", "--no-color", "HEAD", "--", ...M5_LONG_PATCH.paths], {
      stdout: "pipe",
      stderr: "ignore",
    });
    return createHash("sha256").update(stdout).digest("hex") === M5_LONG_PATCH.sha256;
  };
  if (git("status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS) && !patched())
    throw new Error(`M5Worktree: ${M5_WORKTREE}'s product differs from its revision`);
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`M5Worktree: ${M5_WORKTREE} has no node_modules (bun install --frozen-lockfile)`);
  const differs = m5HarnessPaths(phase).filter((file) => {
    const mine = join(root, file);
    const theirs = join(dir, file);
    return existsSync(mine) && (!existsSync(theirs) || !readFileSync(mine).equals(readFileSync(theirs)));
  });
  if (differs.length)
    throw new Error(
      `M5Worktree: ${M5_WORKTREE}'s harness differs from this checkout (${differs.slice(0, 3).join(", ")}); copy the harness in`,
    );
  return { worktree: M5_WORKTREE, revision: head };
}

/** One route set, every ref the gate's. */
export async function preflightM5(manifest, options = {}) {
  assertM5Worktree({ phase: manifest.phase, ...options });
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
  const foreign = refs.filter((ref) => !m5Routes(manifest.phase).includes(ref));
  if (foreign.length) throw new Error(`M5Preflight: ${foreign.join(", ")} is not a gate M-5 route`);
  return { kind: "221-m5-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

/**
 * A long-lived report's cost at list prices: the arm at its own model's, every judge token at Ergo 1.0's (an upper bound,
 * since DeepSeek v4.1 Flash costs a fraction of it).
 */
export async function m5LongUsd(report) {
  const { armTokens, reportUsd } = await import("./deferred-mt.mjs");
  const { usageCostUsd } = await import("./power.mjs");
  const rates = /\.nem3[bcd]?\./.test(report.jobId ?? "") ? NEMOTRON_RATES : undefined;
  return { arm: usageCostUsd(armTokens(report).arm, rates).listUsd, judges: reportUsd(report).judges };
}

/** What the long-lived phase has spent: every report, failed attempts and voided runs (`runs/voided-*`) included. */
export async function m5LongSpend(root = ".") {
  const dir = join(root, m5Paths("long").runs);
  if (!existsSync(dir)) return 0;
  let usd = M5_LONG_UNREPORTED_USD;
  for (const name of readdirSync(dir, { recursive: true })) {
    if (!/(^|\/)(smoke|run)-223-sleep-[^/]*\.json$/.test(name)) continue;
    const cost = await m5LongUsd(JSON.parse(readFileSync(join(dir, name), "utf8")));
    usd += cost.arm + cost.judges;
  }
  return usd;
}

/** Before each long-lived job: halt once finished attempts reach the owner's cap. */
export async function m5BudgetGate(job, { root = ".", spent, cap = M5_LONG_CASH_CAP_USD } = {}) {
  if (!isLongPhase(job.phase)) return undefined;
  const usd = spent ?? (await m5LongSpend(root));
  return usd >= cap ? { halt: true, status: "budget-exhausted", reason: `spent $${usd.toFixed(2)} of the $${cap} cap` } : undefined;
}

/**
 * One store's used bytes, read on a temporary copy after a rewrite (free pages count for nothing): `kept`, as the file is,
 * and `layout`, once the product has opened the copy and moved it to its current layout. A packed store stays packed.
 */
export async function m5StoreSize(path) {
  const { measureStore } = await import("./consolidate-sim.mjs");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const dir = mkdtempSync(join(tmpdir(), "prism-sleep-sizes-"));
  try {
    const copy = join(dir, "notes.sqlite");
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    const kept = measureStore(copy).usedBytes;
    const stores = await createSqliteMemoryStores({ path: copy });
    await stores.close();
    return { kept, layout: measureStore(copy).usedBytes };
  } finally {
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
  }
}

/** Store pairs per family of run `nem3d`: the set design.md split into halves. */
export const M5_SIZE_PAIRS = Object.freeze({ recurring: 12, w: 14, scale: 24 });

/**
 * Every persona's store pair under `dir`, by family and registered half (design.md): `{ id, family, half, noSleep, full }`,
 * each arm as {@link m5StoreSize} reads it. A persona with one arm only is refused: a missing store is never a saving. So
 * is a family that is not whole, because the halves alternate over the whole of it.
 */
export async function m5StoreSizes(dir, { pairs = M5_SIZE_PAIRS } = {}) {
  const { FAMILIES, splitHalves } = await import("./consolidate-sim.mjs");
  const readings = [];
  for (const [family, { dir: sub, files }] of Object.entries(FAMILIES)) {
    const ids = (arm) => {
      const folder = join(dir, sub, arm);
      return existsSync(folder)
        ? readdirSync(folder)
            .filter((file) => files.test(file))
            .map((file) => file.slice(0, -".sqlite".length))
            .sort()
        : [];
    };
    const [noSleep, full] = M5_ARMS.map(ids);
    if (JSON.stringify(noSleep) !== JSON.stringify(full)) throw new Error(`M5Sizes: ${family} has a persona without both arms`);
    if (full.length !== (pairs[family] ?? 0))
      throw new Error(`M5Sizes: ${family} has ${full.length} store pairs, not the registered ${pairs[family] ?? 0}`);
    const { confirm } = splitHalves(full);
    for (const id of full) {
      readings.push({
        id,
        family,
        half: confirm.includes(id) ? "confirm" : "dev",
        noSleep: await m5StoreSize(join(dir, sub, "no-sleep", `${id}.sqlite`)),
        full: await m5StoreSize(join(dir, sub, "full", `${id}.sqlite`)),
      });
    }
  }
  return readings;
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "--sizes") {
      if (argv.length !== 2) throw new Error("M5Arguments: --sizes takes the stores' directory and nothing else");
      const { m5UsedBytes } = await import("./m5-evidence.mjs");
      console.log(JSON.stringify(m5UsedBytes(await m5StoreSizes(argv[1])), null, 1));
      process.exit();
    }
    for (const arg of argv)
      if (!["--manifest", "--smoke", "--rerun", "--rerun2", "--long"].includes(arg)) throw new Error(`M5Arguments: unknown flag ${arg}`);
    if (!argv.includes("--manifest"))
      throw new Error("M5Arguments: --manifest [--smoke | --rerun | --rerun2 | --long [--smoke]], or --sizes <stores>");
    const phase = argv.includes("--long")
      ? argv.includes("--smoke")
        ? "long-smoke"
        : "long"
      : argv.includes("--rerun2")
        ? "rerun2"
        : argv.includes("--rerun")
          ? "rerun"
          : argv.includes("--smoke")
            ? "smoke"
            : "gate";
    const { manifest, path } = await writeM5Manifest({ phase });
    console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
