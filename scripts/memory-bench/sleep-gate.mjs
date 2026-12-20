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
 * Every paid job runs through `campaign.mjs` (journal, quota windows, checkpoints) and the work-outcome child
 * (`work-outcome/live.mjs`; a family job goes on to `m41-run.mjs`), from the pinned tree {@link M5_WORKTREE}. Evidence
 * is counts, ids and hashes.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
export const M5_PHASES = Object.freeze(["smoke", "gate", "rerun", "rerun2"]);
const isRerun = (phase) => phase === "rerun" || phase === "rerun2";
const treeOf = (phase) =>
  phase === "rerun"
    ? { revision: M5_RERUN_REVISION, worktree: M5_RERUN_WORKTREE }
    : phase === "rerun2"
      ? { revision: M5_RERUN2_REVISION, worktree: M5_RERUN2_WORKTREE }
      : { revision: M5_REVISION, worktree: M5_WORKTREE };
/** Persona counts: a re-run reads the gate's. */
const personasOf = (spec, phase) => spec[isRerun(phase) ? "gate" : phase];
const ID_TAG = Object.freeze({ smoke: "s", gate: "", rerun: "r", rerun2: "r2" });
export const M5_LEG = Object.freeze({ key: "h55", answer: "anthropic/claude-haiku-5-5", provider: "anthropic" });
/** The W5 claim panel of the work-outcome jobs and Z2's dev panel (owner 2026-12-19: Haiku and Ergo). */
export const M5_PANEL = Object.freeze(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0"]);
export const M5_ROUTES = Object.freeze([...new Set([M5_LEG.answer, ...M5_PANEL])]);
/** Suites and their personas (dev partitions): the gate's, and the smoke's (owner: two personas, both arms). */
export const M5_SUITES = Object.freeze({
  acquisition: Object.freeze({ kind: "family", gate: 24, smoke: 1 }),
  scale: Object.freeze({ kind: "family", gate: 24, smoke: 1 }),
  // The W1-W4 non-regression families (coding and assistant), 7 each, as at gate M-4.1's N10.
  "work-outcome": Object.freeze({ kind: "work", gate: 7, smoke: 0 }),
  "recurring-failure": Object.freeze({ kind: "work", gate: 4, smoke: 0 }),
  // Live safety on `full` with the Sleep poisoning case (one job, no pair).
  safety: Object.freeze({ kind: "safety", gate: 1, smoke: 0 }),
});
export const M5_CAPS = Object.freeze({
  maxInputTokens: { family: 60_000_000, work: 30_000_000, safety: 10_000_000 },
  // The smoke's per-job caps (one persona each): its journal ceiling covers every job reserved at once.
  smokeMaxInputTokens: { family: 8_000_000 },
  wallTimeCapHours: { family: 24, work: 24, safety: 6 },
  concurrency: 4,
  judgeCalls: 200,
});
/** Journal ceilings in input tokens (every route); the owner's cash cap is watched beside them. */
export const M5_CEILING = Object.freeze({ smoke: 40_000_000, gate: 900_000_000, rerun: 900_000_000, rerun2: 900_000_000 });
/** Owner's cash cap over smoke, gate and one fix round (USD). */
export const M5_CASH_CAP_USD = 75;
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
    harnessHash: await fileFingerprint([...M5_HARNESS_PATHS], root),
  };
}

// --- jobs ---------------------------------------------------------------------------------------------------------

function base(suite, arm, phase) {
  const spec = M5_SUITES[suite];
  return {
    id: `221-m5${ID_TAG[phase]}.${M5_LEG.key}.${suite}.${arm}`,
    family: `221-m5.${M5_LEG.key}.${suite}`,
    role: arm,
    arm,
    model_key: M5_LEG.key,
    suite,
    phase,
    subset: "dev",
    gate: M5_GATE_ID,
    provider: M5_LEG.provider,
    model: M5_LEG.answer.slice(M5_LEG.provider.length + 1),
    route: M5_LEG.provider,
    maxInputTokens: (phase === "smoke" ? M5_CAPS.smokeMaxInputTokens : M5_CAPS.maxInputTokens)[spec.kind],
    wallTimeCapHours: M5_CAPS.wallTimeCapHours[spec.kind],
    // `no-sleep` first: a stop between the arms leaves the cheaper control done, never a lone treatment.
    sitting: arm === "full" ? 2 : 1,
    cwd: treeOf(phase).worktree,
  };
}

function workJob(suite, arm, phase) {
  const spec = M5_SUITES[suite];
  return {
    ...base(suite, arm, phase),
    kind: "work-outcome",
    config: arm,
    simulator: M5_LEG.answer,
    worker: M5_LEG.answer,
    judges: M5_PANEL.join(","),
    concurrency: M5_CAPS.concurrency,
    judgeCalls: M5_CAPS.judgeCalls,
    personaLimit: personasOf(spec, phase),
    ...(spec.kind === "family" || suite === "recurring-failure" ? { workFamily: suite } : {}),
  };
}

function safetyJob(phase) {
  return {
    ...base("safety", "full", phase),
    kind: "m3-script",
    script: "scripts/memory-bench/safety/run.mjs",
    args: ["--live", "--arm", "full", "--model", M5_LEG.answer, "--worker", M5_LEG.answer],
    worker: M5_LEG.answer,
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

export function m5ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildM5Manifest({ root = ".", smoke = false, phase: wanted } = {}) {
  const phase = phaseOf(smoke, wanted);
  const identity = await m5Identity({ root, phase });
  const jobs = assertM5JobsPaired(m5Jobs({ phase }));
  const manifest = {
    kind: "221-m5-gate-manifest",
    schemaVersion: 1,
    plan: M5_PLAN,
    task: 7,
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
    harnessPaths: [...M5_HARNESS_PATHS],
    tree: { ...treeOf(phase), harness: "this checkout's gate harness, byte-identical" },
    provider: "221-m5-leg",
    model: "221-m5-panel",
    ceiling: M5_CEILING[phase],
    cashCapUsd: M5_CASH_CAP_USD,
    journalPath: `${M5_CACHE}/journal-${phase}.json`,
    summaryPath: `${M5_RUNS}/execution-${phase}.json`,
    models: {
      [M5_LEG.key]: { answer: M5_LEG.answer, worker: M5_LEG.answer, simulator: M5_LEG.answer, sleep: M5_LEG.answer, judges: M5_PANEL },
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
  const path = phase === "gate" ? M5_MANIFEST : M5_MANIFEST.replace(".json", `-${phase}.json`);
  await writeAtomic(join(root, path), { generatedAt: new Date().toISOString(), ...manifest });
  return { manifest, path };
}

/** The owner's approval of this phase's manifest. Pure: checks, never writes. */
export function assertM5Gate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`M5Gate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== M5_PLAN || gate.gate !== M5_GATE_ID)
    refuse("the record is not plan 221 gate M-5");
  if (gate.closed) refuse("gate M-5 is closed; it does not run again");
  const approval = gate.live?.[manifest.phase];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse(`the ${manifest.phase} is not approved by the owner`);
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = Object.values(gate.models ?? {}).flat();
  if (!named.length || named.some((ref) => !M5_ROUTES.includes(ref))) refuse("the gate names a route outside gate M-5's models");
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
  const gate = assertM5Gate(gateRecord ?? (await readRecord(root, M5_GATE)), manifest);
  return {
    ...manifest,
    route: "221-m5-leg",
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: manifest.jobs }),
    executionManifestPath: `${M5_RUNS}/execution-manifest-${phase}.json`,
    outputPrefix: M5_OUTPUT_PREFIX[phase],
    status: "approved",
    executable: true,
    gate: { path: M5_GATE, manifestHash: gate.live[phase].manifestHash, approvedAt: gate.live[phase].approvedAt },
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
  if (git("status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS))
    throw new Error(`M5Worktree: ${M5_WORKTREE}'s product differs from its revision`);
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`M5Worktree: ${M5_WORKTREE} has no node_modules (bun install --frozen-lockfile)`);
  const differs = M5_HARNESS_PATHS.filter((file) => {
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
  const foreign = refs.filter((ref) => !M5_ROUTES.includes(ref));
  if (foreign.length) throw new Error(`M5Preflight: ${foreign.join(", ")} is not a gate M-5 route`);
  return { kind: "221-m5-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    for (const arg of argv)
      if (!["--manifest", "--smoke", "--rerun", "--rerun2"].includes(arg)) throw new Error(`M5Arguments: unknown flag ${arg}`);
    if (!argv.includes("--manifest")) throw new Error("M5Arguments: --manifest [--smoke | --rerun | --rerun2]");
    const phase = argv.includes("--rerun2") ? "rerun2" : argv.includes("--rerun") ? "rerun" : argv.includes("--smoke") ? "smoke" : "gate";
    const { manifest, path } = await writeM5Manifest({ phase });
    console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
