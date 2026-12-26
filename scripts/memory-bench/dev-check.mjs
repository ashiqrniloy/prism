#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
/**
 * Plan 223 Task 1: gate A-dev, the paired development check of the whole product, as registered in
 * `docs/_evidence/memory-bench/223/final/design.md` (approved by the owner, 2026-12-26). Development partitions only.
 *
 * Phases: `smoke` (one or two items of every block, and the one-history probes of BEAM-100K and MemoryAgentBench-CR),
 * then `gate` (every pair in full). One $45 cap covers both, and anything run later under the same ledger.
 *
 *   bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A-dev --partition dev --manifest [--smoke]
 *   bun scripts/memory-bench/dev-check.mjs --bind            (writes both manifest hashes into the owner gate record)
 *   timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A-dev --partition dev \
 *     --parallel-arms 5 [--smoke]
 *   bun scripts/memory-bench/dev-check.mjs --health | --spend | --estimate | --preflight [--smoke] | --report
 *
 * What the paid run rests on: a clean committed tree, a manifest that pins it, the owner's approval, the freeze pin, and the
 * cash guard (`dev-check-cash.mjs`) loaded in every child. Keys stay refs; evidence carries ids, counts, rates and hashes.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { loadAmaDataset } from "./ama-bench/run.mjs";
import { assertFreezePin, freezeTree } from "./audit/readiness.mjs";
import { ADEV_CASH_CAP_USD, ADEV_PRICES, jobJournalPath, openCashLedger } from "./dev-check-cash.mjs";
import { ADEV_AMA_ARMS, ADEV_JOBS_CACHE, ADEV_LONG_ARMS } from "./dev-check-jobs.mjs";
import { stableHash } from "./journal.mjs";
import { frozenProductFingerprint, isProductTestPath } from "./product-fingerprint.mjs";
import { assertGateRoutes, loadM3Reports } from "./rehearsal-gate.mjs";
import { memoryModelManifestPin, verifyMemoryModelCriteria } from "./robustness.mjs";
import { ADEV_AUDIT_ARM, ADEV_GATE, M5_SLEEP_EVERY } from "./work-outcome/memory-arms.mjs";
import { WORK_OUTCOME_CRITERIA } from "./work-outcome/metrics.mjs";
import { REHEARSAL_CLAIM_SAMPLE } from "./work-outcome/run.mjs";

export const ADEV_EVIDENCE = "docs/_evidence/memory-bench/223/final";
export const ADEV_DESIGN = `${ADEV_EVIDENCE}/design.md`;
export const ADEV_OWNER_GATE = `${ADEV_EVIDENCE}/owner-gate.json`;
export const ADEV_RUNS = `${ADEV_EVIDENCE}/runs`;
export const ADEV_REPORT = `${ADEV_EVIDENCE}/report.json`;
export const ADEV_CACHE = ADEV_JOBS_CACHE;
export const ADEV_LEDGER = `${ADEV_CACHE}/cash.sqlite`;
export const ADEV_PHASES = Object.freeze(["smoke", "gate"]);
export const ADEV_OUTPUT_PREFIX = Object.freeze({ smoke: "smoke-223-adev", gate: "run-223-adev" });
const CASH_GUARD = resolve(import.meta.dir, "dev-check-cash.mjs");
const HAIKU = "anthropic/claude-haiku-5-5";
/** The routes of plan 223 Task 0.5 (`223/deferred-mt/{owner-gate,manifest}.json`); judges never answer. */
export const ADEV_MODELS = Object.freeze({
  answer: HAIKU,
  worker: HAIKU,
  simulator: HAIKU,
  judges: Object.freeze(["openai-codex/gpt-6.1-terra", "bedrock/global.amazon.ergo-1.0"]),
});
/** The first development session of each session-bench-long family (`session-bench-long` `pilotIds()`; a test compares). */
export const ADEV_LONG_SESSIONS = Object.freeze(["sbl-sc-05", "sbl-id-08", "sbl-rt-07"]);
/** One history each, the one with the most development questions among those of a middle size. */
export const ADEV_PROBES = Object.freeze({
  "beam-100k": Object.freeze([
    "9:abstention:1",
    "9:contradiction_resolution:0",
    "9:information_extraction:0",
    "9:instruction_following:1",
    "9:multi_session_reasoning:1",
  ]),
  "memoryagentbench-cr": Object.freeze(["5:25", "5:67", "5:69", "5:72"]),
});
const SMOKE_LOCOMO = Object.freeze(["conv-41:21", "conv-41:4"]);
const SMOKE_EPISODE = "41";

const fail = (area, message) => {
  throw new Error(`Adev${area}: ${message}`);
};
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}
const assertPhase = (phase) => (ADEV_PHASES.includes(phase) ? phase : fail("Arguments", `unknown phase ${phase}`));
export const adevManifestPath = (phase) => `${ADEV_EVIDENCE}/manifest${phase === "smoke" ? "-smoke" : ""}.json`;
const executionManifestPath = (phase) => `${ADEV_RUNS}/execution-manifest-${phase}.json`;
export const adevJobId = (block, arm, phase = "gate") => `223-adev${phase === "smoke" ? "s" : ""}.${block}.${arm}`;

// --- jobs ---------------------------------------------------------------------------------------------------------------

/**
 * Raise a block's number when a harness change alters what the block measures. Its finished jobs of an earlier manifest are
 * then run again. Nothing else tells a new grader from a new comment.
 */
const BLOCK_REVISION = Object.freeze({});
/** Ceilings and prices: they can stop a job, never change one that completed. */
const LIMIT_FIELDS = new Set(["maxInputTokens", "wallTimeCapHours", "expectedUsd", "capUsd", "judgeCalls", "sitting"]);
/** One job's identity over manifests: everything it runs with, its limits left out. */
export const adevJobHash = (job) => stableHash(Object.fromEntries(Object.entries(job).filter(([key]) => !LIMIT_FIELDS.has(key))));

const splitRef = (ref) => ({ provider: ref.slice(0, ref.indexOf("/")), model: ref.slice(ref.indexOf("/") + 1) });
const JUDGES = ADEV_MODELS.judges.join(",");
/**
 * What each job should cost, USD at the registered prices (README, "Gate A-dev"). Admission books these; the health
 * monitor warns past 1.5 times. A smoke job or a probe also has a hard cap of its own (`capUsd`), enforced per call.
 */
export const ADEV_EXPECTED_USD = Object.freeze({
  gate: Object.freeze({
    "work-outcome.P": 2.2,
    "work-outcome.agent": 3.1,
    "work-outcome.agent-sleep": 6.1,
    "locomo.P": 0.15,
    "locomo.full-r": 1.2,
    "ama-bench.P": 1.35,
    "ama-bench.agent": 2.75,
    "lifecycle.full-r": 1,
    "long.memory-off-llm": 1.5,
    "long.STM-only": 2.3,
  }),
  smoke: Object.freeze({
    "work-outcome.P": 0.07,
    "work-outcome.agent": 0.1,
    "work-outcome.agent-sleep": 0.5,
    "locomo.P": 0.02,
    "locomo.full-r": 0.15,
    "ama-bench.P": 0.12,
    "ama-bench.agent": 0.25,
    "lifecycle.full-r": 0.15,
    "long.memory-off-llm": 0.1,
    "long.STM-only": 0.12,
    "probe-beam-100k.full-r": 0.8,
    "probe-memoryagentbench-cr.full-r": 0.5,
  }),
});
const PROBE_CAP_USD = 2.5;
const SMOKE_CAP_USD = 2;
const LIMITS = Object.freeze({
  "work-outcome": { maxInputTokens: 60_000_000, wallTimeCapHours: 12 },
  locomo: { maxInputTokens: 30_000_000, wallTimeCapHours: 8 },
  "ama-bench": { maxInputTokens: 40_000_000, wallTimeCapHours: 8 },
  lifecycle: { maxInputTokens: 30_000_000, wallTimeCapHours: 12 },
  long: { maxInputTokens: 60_000_000, wallTimeCapHours: 10 },
  probe: { maxInputTokens: 20_000_000, wallTimeCapHours: 6 },
});

function base(block, arm, phase, sitting) {
  const probe = block.startsWith("probe-");
  const priced = block.startsWith("long.") ? "long" : block;
  return {
    ...(BLOCK_REVISION[priced] ? { revision: BLOCK_REVISION[priced] } : {}),
    id: adevJobId(block, arm, phase),
    block,
    role: arm,
    arm,
    phase,
    subset: "dev",
    gate: ADEV_GATE,
    ...splitRef(ADEV_MODELS.answer),
    route: splitRef(ADEV_MODELS.answer).provider,
    ...LIMITS[probe ? "probe" : priced],
    expectedUsd: ADEV_EXPECTED_USD[phase][`${priced}.${arm}`],
    ...(phase === "smoke" ? { capUsd: probe ? PROBE_CAP_USD : SMOKE_CAP_USD } : {}),
    sitting,
  };
}

/**
 * The most judge calls one claim audit can need: every sampled claim (W5 and R3), once per judge. A judge call may take
 * three attempts. The smoke first booked 10 calls for an audit that needed 56: it stopped halfway and blamed a judge.
 */
export const ADEV_JUDGE_CALLS =
  ADEV_MODELS.judges.length * (WORK_OUTCOME_CRITERIA.metrics.W5.sample.maxClaimsPerArm + REHEARSAL_CLAIM_SAMPLE);

const workJob = (arm, phase) => ({
  ...base("work-outcome", arm, phase, 1),
  kind: "work-outcome",
  suite: "work-outcome",
  config: arm,
  ...(arm === "P" ? {} : { worker: ADEV_MODELS.worker }),
  simulator: ADEV_MODELS.simulator,
  judges: JUDGES,
  concurrency: 4,
  judgeCalls: ADEV_JUDGE_CALLS,
  // One persona of each family.
  ...(phase === "smoke" ? { personaLimit: 1 } : {}),
});

/** A `run.mjs` job, with gate M-T's LoCoMo flags. Every job answers into its own folders and keeps its own stores. */
function qaJob(block, suite, arm, phase, sitting, questionIds) {
  const own = `${ADEV_CACHE}/${block}/${phase}/${arm}`;
  return {
    ...base(block, arm, phase, sitting),
    kind: "robustness",
    suite,
    judges: JUDGES,
    judgeText: true,
    labelInjections: "off",
    maxOutputTokens: 16_384,
    concurrency: 4,
    finalTurnAnswer: true,
    interleaveAbilities: true,
    strictQuestions: true,
    answersDir: `${own}/answers`,
    judgeCacheDir: `${own}/judge`,
    ...(questionIds ? { questionIds: [...questionIds] } : {}),
    ...(arm === "P"
      ? { config: "fabric-x-tools" }
      : { config: "full-r", worker: ADEV_MODELS.worker, writeSnapshot: `${ADEV_CACHE}/${block}/${phase}/stores/${arm}` }),
  };
}

const script = (block, suite, arm, phase, sitting, path, args) => ({
  ...base(block, arm, phase, sitting),
  kind: "m3-script",
  suite,
  script: path,
  worker: ADEV_MODELS.worker,
  args: [...args, "--arm", arm, "--model", ADEV_MODELS.answer, "--worker", ADEV_MODELS.worker, "--partition", "dev"],
});
const amaJob = (arm, phase) =>
  script("ama-bench", "ama-bench", arm, phase, 2, "scripts/memory-bench/dev-check-jobs.mjs", [
    "--block",
    "ama",
    "--judges",
    JUDGES,
    "--concurrency",
    "4",
    ...(phase === "smoke" ? ["--episodes", SMOKE_EPISODE] : []),
  ]);
const lifecycleJob = (phase) =>
  script(
    "lifecycle",
    "multi-session-lifecycle",
    "full-r",
    phase,
    2,
    "scripts/memory-bench/multi-session-live.mjs",
    phase === "smoke" ? ["--seeds", "1"] : [],
  );
const longJob = (session, arm, phase, sitting) =>
  script(`long.${session}`, "session-bench-long", arm, phase, sitting, "scripts/memory-bench/dev-check-jobs.mjs", [
    "--block",
    "long",
    "--session",
    session,
    ...(phase === "smoke" ? ["--max-tasks", "10"] : []),
  ]);

/**
 * The jobs in run order: both arms of a pair side by side, session-bench-long last and session by session, so a stop
 * leaves whole pairs.
 */
export function adevJobs({ phase = "gate" } = {}) {
  assertPhase(phase);
  const sessions = phase === "smoke" ? ADEV_LONG_SESSIONS.slice(0, 1) : ADEV_LONG_SESSIONS;
  return [
    ...["P", "agent-sleep", "agent"].map((arm) => workJob(arm, phase)),
    ...["P", "full-r"].map((arm) => qaJob("locomo", "locomo", arm, phase, 2, phase === "smoke" ? SMOKE_LOCOMO : undefined)),
    ...ADEV_AMA_ARMS.map((arm) => amaJob(arm, phase)),
    lifecycleJob(phase),
    ...sessions.flatMap((session, index) => ADEV_LONG_ARMS.map((arm) => longJob(session, arm, phase, 3 + index))),
    ...(phase === "smoke"
      ? Object.entries(ADEV_PROBES).map(([suite, ids]) => qaJob(`probe-${suite}`, suite, "full-r", phase, 4, ids))
      : []),
  ];
}

/** What an arm may change: its name, its configuration, the worker a memory arm needs, its own folders and its price. */
const ARM_FIELDS = new Set(["id", "role", "arm", "config", "worker", "answersDir", "judgeCacheDir", "writeSnapshot", "expectedUsd"]);
export const ADEV_BLOCK_ARMS = Object.freeze({
  "work-outcome": Object.freeze(["P", "agent", "agent-sleep"]),
  locomo: Object.freeze(["P", "full-r"]),
  "ama-bench": ADEV_AMA_ARMS,
  lifecycle: Object.freeze(["full-r"]),
});
/** Refuses jobs whose arms differ in more than the arm, a missing or extra arm, and two jobs that would share a folder. */
export function assertAdevPaired(jobs) {
  const blocks = Map.groupBy(jobs, (job) => job.block);
  for (const block of Object.keys(ADEV_BLOCK_ARMS)) if (!blocks.has(block)) fail("Pairing", `${block} is missing`);
  for (const [block, list] of blocks) {
    const want = ADEV_BLOCK_ARMS[block] ?? (block.startsWith("long.") ? ADEV_LONG_ARMS : ["full-r"]);
    const arms = list.map((job) => job.arm);
    if (JSON.stringify([...arms].sort()) !== JSON.stringify([...want].sort())) fail("Pairing", `${block} runs ${arms}, not ${want}`);
    const shape = (job) =>
      stableHash({
        ...Object.fromEntries(Object.entries(job).filter(([key]) => !ARM_FIELDS.has(key) && key !== "args")),
        args: (job.args ?? []).filter((arg, index, all) => arg !== "--arm" && all[index - 1] !== "--arm"),
      });
    if (new Set(list.map(shape)).size !== 1) fail("Pairing", `the arms of ${block} differ in more than the arm`);
  }
  const folders = jobs.flatMap((job) => [job.answersDir, job.judgeCacheDir, job.writeSnapshot].filter(Boolean));
  if (new Set(folders).size !== folders.length || new Set(jobs.map((job) => job.id)).size !== jobs.length)
    fail("Pairing", "two jobs share a folder or an id");
  for (const job of jobs) if (job.subset !== "dev") fail("Partition", `${job.id} does not read the dev partition`);
  return jobs;
}

// --- the committed tree -----------------------------------------------------------------------------------------------

/** What this gate itself writes. Nothing else may differ from the commit, and none of it can move an answer. */
const isOwnOutput = (path) =>
  [ADEV_OWNER_GATE, ADEV_REPORT, ...ADEV_PHASES.map(adevManifestPath)].some((file) => path === file || path === `${file}.tmp`) ||
  path.startsWith(`${ADEV_RUNS}/`);
/** Commits that touch only these move no pin: the gate's own outputs, and plan text. */
const PIN_EXCLUDES = [ADEV_OWNER_GATE, ADEV_REPORT, ADEV_RUNS, ...ADEV_PHASES.map(adevManifestPath), "plans"];

/**
 * The commit a run is bound to: the last one that changed anything but this gate's outputs and plan text, so committing the
 * owner gate record or finished runs does not move it. Refuses a tree that differs from HEAD, and a
 * `PRISM_MEMORY_BENCH_SOURCE` that names another commit.
 */
export function assertAdevTree({ root = ".", source = process.env.PRISM_MEMORY_BENCH_SOURCE } = {}) {
  const tree = freezeTree(root);
  const changed = tree.changed.filter((path) => !isOwnOutput(path));
  if (changed.length)
    fail("Tree", `the tree is dirty: ${changed.length} file(s) differ from ${tree.commit.slice(0, 8)} (${changed.slice(0, 3).join(", ")})`);
  if (tree.ignored.length) fail("Tree", `${tree.ignored.length} git-ignored file(s) lie inside the frozen product`);
  const commit = execFileSync("git", ["log", "-1", "--format=%H", "HEAD", "--", ".", ...PIN_EXCLUDES.map((path) => `:(exclude)${path}`)], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) fail("Tree", "no commit to pin");
  if (source && source !== commit && source !== tree.commit)
    fail("Tree", `PRISM_MEMORY_BENCH_SOURCE names ${source.slice(0, 8)}, the tree is ${commit.slice(0, 8)}`);
  return { commit };
}

/** What a job executes. Children load it from this checkout when they start, hours after the manifest was checked. */
const RUN_PATHS = ["packages", "src", "scripts", "package.json", "bun.lock"];
/** The files the next job would run that differ from the pinned commit, committed since or not. */
export function movedSincePin(commit, { root = "." } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64_000_000 }).split("\0").filter(Boolean);
  return [
    ...git("diff", "--name-only", "-z", commit, "--", ...RUN_PATHS),
    ...git("ls-files", "-z", "--others", "--exclude-standard", "--", ...RUN_PATHS),
  ];
}

// --- manifest and owner gate ------------------------------------------------------------------------------------------

export function adevManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

/**
 * What a job runs on outside `productHash`: the provider packages and the LLM compactor the `memory-off-llm` arm uses.
 * Sources only, tests left out. It sits beside the product hashes, whose paths recorded evidence pins.
 */
export const ADEV_DEPENDENCY_PATHS = Object.freeze(["packages/extensions/compaction", "packages/providers"]);
export const adevDependencyHash = (root = ".") =>
  sourceFingerprint([...ADEV_DEPENDENCY_PATHS], root, {
    exclude: (path, directory) =>
      isProductTestPath(path, directory) || (directory ? path.split("/").includes("node_modules") : !path.includes("/src/")),
  });

/** The approved design, by its committed hash: an edited design is another experiment. */
async function designPin(root) {
  const text = await readFile(join(root, ADEV_DESIGN), "utf8");
  const pinned = (await readFile(join(root, `${ADEV_EVIDENCE}/design.sha256`), "utf8")).trim().split(/\s+/)[0];
  if (sha256(text) !== pinned) fail("Design", "design.md differs from its registered sha256");
  return { path: ADEV_DESIGN, sha256: pinned };
}

export async function buildAdevManifest({ root = ".", phase = "gate", tree } = {}) {
  assertPhase(phase);
  const jobs = assertAdevPaired(adevJobs({ phase }));
  verifyMemoryModelCriteria();
  const manifest = {
    kind: "223-adev-manifest",
    schemaVersion: 1,
    plan: "223",
    task: "1",
    gateId: ADEV_GATE,
    phase,
    partition: "dev",
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: "A" }),
    design: await designPin(root),
    tree: tree ?? assertAdevTree({ root }),
    productHash: await sourceFingerprint([...MEMORY_PRODUCT_PATHS], root),
    frozenProductHash: await frozenProductFingerprint(root),
    dependencyHash: await adevDependencyHash(root),
    provider: "223-adev-leg",
    model: "223-adev-panel",
    models: ADEV_MODELS,
    prices: ADEV_PRICES,
    cashCapUsd: ADEV_CASH_CAP_USD,
    expectedUsd: Number(jobs.reduce((sum, job) => sum + job.expectedUsd, 0).toFixed(2)),
    sleepEverySessions: M5_SLEEP_EVERY,
    claimsAuditedOn: ADEV_AUDIT_ARM,
    ceiling: 2_000_000_000,
    results: [],
    jobs,
  };
  assertGateRoutes(manifest);
  manifest.manifestHash = adevManifestHash(manifest);
  return manifest;
}

export async function writeAdevManifest({ root = ".", phase = "gate" } = {}) {
  const manifest = await buildAdevManifest({ root, phase });
  const path = adevManifestPath(phase);
  await writeAtomic(join(root, path), { generatedAt: new Date().toISOString(), ...manifest });
  return { manifest, path };
}

/** The owner's approval, bound to exactly this manifest. Pure: checks, never writes. */
export function assertAdevGate(gate, manifest) {
  const refuse = (reason) => fail("Gate", reason);
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== "223" || gate.task !== "1" || gate.gate !== ADEV_GATE)
    refuse("the record is not gate A-dev's");
  if (gate.closed) refuse("gate A-dev is closed");
  const approval = gate.live?.[manifest.phase];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse(`the ${manifest.phase} is not approved by the owner`);
  if (!approval.manifestHash) refuse(`no manifest is bound for the ${manifest.phase}: run dev-check.mjs --bind on the committed tree`);
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the bound one");
  if (gate.designSha256 !== manifest.design.sha256) refuse("the gate approves another design");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  if (gate.budget?.cashCapUsd !== manifest.cashCapUsd) refuse("the cash cap differs from the approved one");
  if (stableHash(gate.models) !== stableHash(manifest.models)) refuse("the gate names other models");
  return gate;
}

/**
 * Fills the hashes the owner's record leaves empty, from manifests built on the committed tree. The owner approved the
 * design, the cap and the models, not a hash; an earlier hash is kept in `superseded`.
 */
export async function bindAdevGate({ root = ".", now = new Date().toISOString(), write = writeAdevManifest } = {}) {
  const path = join(root, ADEV_OWNER_GATE);
  const gate = await readJson(path);
  const bound = {};
  for (const phase of ADEV_PHASES) {
    const { manifest } = await write({ root, phase });
    const live = gate.live[phase];
    if (live.manifestHash && live.manifestHash !== manifest.manifestHash)
      live.superseded = [...(live.superseded ?? []), { manifestHash: live.manifestHash, commit: live.commit, replacedAt: now }];
    Object.assign(live, { manifestHash: manifest.manifestHash, commit: manifest.tree.commit, jobs: manifest.jobs.length, boundAt: now });
    assertAdevGate(gate, manifest);
    bound[phase] = manifest.manifestHash;
  }
  await writeAtomic(path, gate);
  return bound;
}

export async function buildExecutableAdevManifest({ root = ".", phase = "gate", gateRecord } = {}) {
  const manifest = await buildAdevManifest({ root, phase });
  const path = join(root, ADEV_OWNER_GATE);
  assertAdevGate(gateRecord ?? (existsSync(path) ? await readJson(path) : null), manifest);
  const short = manifest.manifestHash.slice(0, 12);
  return {
    ...manifest,
    route: manifest.provider,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: manifest.jobs }),
    // One journal per manifest: a later commit starts a new one, and finished jobs, personas, episodes and answers still count.
    // The answer caches are keyed by this revision: the bytes a job runs on, so a harness commit does not orphan them.
    productRevision: Object.fromEntries(
      manifest.jobs.map((job) => [job.role, stableHash({ product: manifest.productHash, dependencies: manifest.dependencyHash })]),
    ),
    journalPath: `${ADEV_CACHE}/journal-${phase}-${short}.json`,
    summaryPath: `${ADEV_RUNS}/execution-${phase}.json`,
    executionManifestPath: executionManifestPath(phase),
    outputPrefix: ADEV_OUTPUT_PREFIX[phase],
    status: "approved",
    executable: true,
    gate: { path: ADEV_OWNER_GATE, manifestHash: manifest.manifestHash },
  };
}

/** Gate A-dev's campaign flags: the dev partition by name, one or both phases, at most five jobs side by side. */
export function assertAdevArgv(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  if (value("--partition") !== "dev") fail("Partition", `gate A-dev reads the dev partition only, not ${value("--partition") ?? "(none)"}`);
  if (Number(value("--parallel-arms") ?? 1) > 5) fail("Arguments", "at most 5 parallel jobs");
  return argv.includes("--smoke") ? "smoke" : "gate";
}

// --- running ----------------------------------------------------------------------------------------------------------

/** The environment that puts the cash guard in front of every `fetch` of one job, nested bun processes included. */
export function adevChildEnv(job, { root = ".", ledger = ADEV_LEDGER } = {}) {
  return {
    PRISM_ADEV_CASH: resolve(root, ledger),
    PRISM_ADEV_JOB: job.id,
    PRISM_ADEV_PHASE: job.phase,
    // The process `admit` books the job for: a child it left behind may not spend once another campaign takes the job.
    PRISM_ADEV_CAMPAIGN: String(process.pid),
    BUN_OPTIONS: [process.env.BUN_OPTIONS, `--preload=${CASH_GUARD}`].filter(Boolean).join(" "),
  };
}

/** The judges after a one-call check (design section 7, decision 3): each must have given a non-empty reply in the smoke. */
export function judgesAnswered(summary, judges = ADEV_MODELS.judges) {
  return judges.filter((ref) => summary.some((row) => row.phase === "smoke" && row.ref === ref && row.ok - row.empty > 0));
}

/** The smoke jobs that did not run end to end on this product and these packages. A probe may end at its own cap. */
export function smokeMissing(manifest, { reports, finished }) {
  return adevJobs({ phase: "smoke" })
    .filter((row) => !row.block.startsWith("probe-"))
    .filter(({ id }) => {
      const report = reports.get(id);
      return !(
        report?.status === "completed" &&
        report.productHash === manifest.productHash &&
        finished.some((row) => row.id === id && sameBuild(row, manifest))
      );
    })
    .map((row) => row.id);
}

export async function preflightAdev(manifest, { root = ".", ledgerPath = ADEV_LEDGER } = {}) {
  const job = manifest.jobs[0];
  const probe = Bun.spawnSync(["timeout", "60s", "bun", "-e", "process.exit(globalThis.fetch.cashGuard ? 0 : 3)"], {
    cwd: root,
    env: { ...process.env, ...adevChildEnv(job, { root, ledger: ledgerPath }) },
    stdout: "ignore",
    stderr: "pipe",
  });
  if (probe.exitCode !== 0) fail("Preflight", `the cash guard is not active in a child (exit ${probe.exitCode})`);
  // The dataset lives in this checkout's cache; without it AMA-Bench would fail as a setup error and halt the campaign.
  if (manifest.jobs.some((row) => row.block === "ama-bench")) await loadAmaDataset();
  if (manifest.phase === "smoke") return;
  const ledger = openCashLedger(resolve(root, ledgerPath));
  try {
    const down = manifest.models.judges.filter((ref) => !judgesAnswered(ledger.summary(), manifest.models.judges).includes(ref));
    if (down.length) fail("Preflight", `no usable reply from ${down.join(", ")} in the smoke`);
  } finally {
    ledger.close();
  }
  const missing = smokeMissing(manifest, {
    reports: await loadM3Reports(join(root, ADEV_RUNS), `${ADEV_OUTPUT_PREFIX.smoke}-`),
    finished: await finishedJobs(join(root, executionManifestPath("smoke")), { root }),
  });
  if (missing.length) fail("Preflight", `the smoke did not complete on this product: ${missing.join(", ")}`);
}

/**
 * The jobs earlier manifests of this phase completed, newest first, read from the last execution manifest and its journal.
 * Every new execution manifest carries the list on, so a commit after another one loses nothing. Ids, paths and hashes only.
 */
export async function finishedJobs(manifestPath, { root = "." } = {}) {
  if (!existsSync(manifestPath)) return [];
  const last = await readJson(manifestPath);
  const journalPath = resolve(root, last.journalPath ?? "");
  const attempts = last.journalPath && existsSync(journalPath) ? (await readJson(journalPath)).attempts : [];
  const rows = [];
  for (const job of last.jobs ?? []) {
    const done = attempts.findLast((attempt) => attempt.jobId === job.id && attempt.status === "completed");
    if (done)
      rows.push({
        id: job.id,
        jobHash: adevJobHash(job),
        productHash: last.productHash,
        dependencyHash: last.dependencyHash,
        manifestHash: last.manifestHash,
        attemptId: done.attemptId,
        output: done.output,
      });
  }
  const seen = new Set();
  return [...rows, ...(last.finished ?? [])].filter((row) => {
    const key = `${row.id}|${row.jobHash}|${row.productHash}|${row.dependencyHash}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}
/** Whether a finished run and a manifest ran on the same product, providers and compactor. */
const sameBuild = (row, manifest) => row.productHash === manifest.productHash && row.dependencyHash === manifest.dependencyHash;
/** The finished run that stands for `job` on this manifest's build: same job, same bytes, and a report that still says so. */
export async function finishedJob(finished, job, manifest) {
  const row = finished.find((item) => item.id === job.id && sameBuild(item, manifest) && item.jobHash === adevJobHash(job));
  if (!row || !existsSync(row.output)) return null;
  const report = await readJson(row.output);
  return report.status === "completed" && report.productHash === manifest.productHash ? row : null;
}

/** The campaign's settings for one phase (`campaign.mjs` `runSpec`). */
export function adevSpec({ phase = process.env.PRISM_MEMORY_BENCH_223_PHASE || "gate", root = ".", ledgerPath = ADEV_LEDGER } = {}) {
  assertPhase(phase);
  let built;
  let finished = [];
  let open;
  const ledger = () => {
    open ??= openCashLedger(resolve(root, ledgerPath));
    return open;
  };
  return {
    evidence: ADEV_RUNS,
    logs: `${ADEV_CACHE}/logs`,
    outputPrefix: ADEV_OUTPUT_PREFIX[phase],
    summaryKind: "223-adev-run",
    timeout: "43200s",
    maxAttempts: 3,
    // A provider fault re-runs the job from its checkpoint, few times: each re-run of a long session is paid again.
    retryTransient: 4,
    haltOnQuotaWindow: true,
    haltOnRouteUnavailable: true,
    build: async () => {
      built = await buildExecutableAdevManifest({ root, phase });
      process.env.PRISM_MEMORY_BENCH_SOURCE = built.tree.commit;
      return built;
    },
    assertPin: (manifest) => assertFreezePin(manifest, { gate: ADEV_GATE, root }),
    preflight: (manifest) => preflightAdev(manifest, { root, ledgerPath }),
    childEnv: (job) => adevChildEnv(job, { root, ledger: ledgerPath }),
    beforeJob: async (job) => {
      const moved = built ? movedSincePin(built.tree.commit, { root }) : [];
      if (moved.length)
        return {
          halt: true,
          status: "tree-changed",
          reason: `${moved.length} file(s) changed since the pinned commit (${moved.slice(0, 3).join(", ")})`,
        };
      const {
        admitted,
        committed,
        open: booked,
        need,
      } = ledger().admit({
        phase,
        job: job.id,
        expected: job.expectedUsd,
        cap: job.capUsd ?? null,
      });
      if (admitted) return undefined;
      const reason = `$${committed.toFixed(2)} spent, $${booked.toFixed(2)} expected by running jobs, $${need.toFixed(2)} for this one: over the $${ADEV_CASH_CAP_USD} cap`;
      return { halt: true, status: "budget-exhausted", reason };
    },
    finishedJob: (job) => (built ? finishedJob(finished, job, built) : null),
    afterJob: async (job) => ledger().finish(job.id),
    // A probe that reached its own cap is done; it does not stop the others.
    jobFailure: (job) => (ledger().stoppedBy(job.id) === "job-cap" ? "job-cash-cap" : null),
    write: async () => {
      await mkdir(ADEV_RUNS, { recursive: true });
      finished = await finishedJobs(resolve(root, built.executionManifestPath), { root });
      await writeAtomic(built.executionManifestPath, { generatedAt: new Date().toISOString(), ...built, finished, results: [] });
    },
  };
}

// --- health -----------------------------------------------------------------------------------------------------------

const readLines = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return []; // The last line of a job that is writing now.
          }
        })
    : [];

/** Saved items of a job that has written no report yet. */
function savedItems(root, job) {
  const count = (dir) =>
    existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((name) => String(name).endsWith(".json")).length : 0;
  const safe = job.id.replace(/[^\w.+-]/g, "_");
  if (job.block === "work-outcome") return count(join(root, ".cache/memory-bench/209/checkpoints", safe));
  if (job.block === "ama-bench") return count(join(root, ADEV_CACHE, "ama-checkpoints", safe));
  if (job.block === "lifecycle") return count(join(root, ".cache/memory-bench/219/multi-session/checkpoints", safe));
  if (job.block.startsWith("long.")) {
    const path = join(root, ADEV_CACHE, "long-progress", `${safe}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).task : 0;
  }
  return count(join(root, job.answersDir));
}

const MEMORY_ARMS = new Set(["agent", "agent-sleep", "full-r", "STM-only"]);
/** Agent calls after which a memory arm without one STM call is a fault of the harness, not a quiet memory. */
const QUIET_AFTER_CALLS = 40;

/** The faults a job shows, from its ledger rows, its journal and its report. */
export function jobWarnings(job, { calls, notes, report }) {
  const sum = (key, rows = calls) => rows.reduce((total, row) => total + row[key], 0);
  const role = (name) => calls.filter((row) => row.role === name);
  const warnings = [];
  const usd = sum("usd");
  if (usd > 1.5 * job.expectedUsd) warnings.push(`cost $${usd.toFixed(2)} is over 1.5 times the expected $${job.expectedUsd}`);
  if (MEMORY_ARMS.has(job.arm) && sum("calls", role("agent")) >= QUIET_AFTER_CALLS && !sum("calls", role("stm")))
    warnings.push("zero memory activity: no STM call yet");
  if (report?.status === "completed") {
    const stores = new Set(notes.filter((row) => row.type === "store").map((row) => row.path));
    if (job.arm !== "memory-off-llm" && job.arm !== "STM-only" && !stores.size) warnings.push("zero memory activity: no store was opened");
    const personas = report.report?.personas ?? [];
    if (job.arm === "agent-sleep" && !personas.some((row) => row.sleep?.passes > 0)) warnings.push("zero memory activity: Sleep never ran");
    if (job.block === "work-outcome" && !personas.some((row) => row.notes > 0)) warnings.push("zero memory activity: no note was kept");
    if (["agent", "agent-sleep"].includes(job.arm) && job.block === "work-outcome" && !personas.some((row) => row.rehearsal?.passes > 0))
      warnings.push("zero memory activity: Rehearsal never ran");
    // A pass that calls no model or keeps nothing counts as a pass. Over 70 personas that is a dead worker, not a quiet one.
    if (job.phase === "gate" && ["agent", "agent-sleep"].includes(job.arm) && job.block === "work-outcome") {
      if (!personas.some((row) => Object.values(row.rehearsal?.written ?? {}).some((n) => n > 0)))
        warnings.push("zero memory activity: Rehearsal wrote nothing");
      if (job.arm === "agent-sleep" && !personas.some((row) => row.sleep?.calls > 0))
        warnings.push("zero memory activity: Sleep never called its model");
    }
  }
  for (const ref of new Set(calls.map((row) => row.ref))) {
    const rows = calls.filter((row) => row.ref === ref);
    const [all, bad] = [sum("calls", rows), sum("empty", rows) + sum("refused", rows) + sum("httpErrors", rows)];
    if (all >= 10 && bad / all > 0.1) warnings.push(`${ref}: ${bad} of ${all} calls empty, refused or failed`);
  }
  const refused = notes
    .filter((row) => row.type === "error")
    .map((row) => `${row.ref}: http ${row.status} ${row.errorType}: ${row.message}`);
  for (const line of [...new Set(refused)].slice(0, 5)) warnings.push(line);
  for (const reason of new Set(notes.filter((row) => row.type === "guard").map((row) => row.reason)))
    warnings.push(`cash guard refused calls: ${reason}`);
  return warnings;
}

export async function adevHealth({ root = "." } = {}) {
  const path = resolve(root, ADEV_LEDGER);
  if (!existsSync(path)) return { spentUsd: 0, capUsd: ADEV_CASH_CAP_USD, jobs: [] };
  const ledger = openCashLedger(path);
  const [summary, booked, spentUsd] = [ledger.summary(), ledger.jobs(), ledger.total()];
  ledger.close();
  const jobs = [];
  for (const phase of ADEV_PHASES) {
    const reports = await loadM3Reports(join(root, ADEV_RUNS), `${ADEV_OUTPUT_PREFIX[phase]}-`);
    for (const job of adevJobs({ phase })) {
      const calls = summary.filter((row) => row.job === job.id);
      const state = booked.find((row) => row.job === job.id);
      if (!calls.length && !state) continue;
      const report = reports.get(job.id);
      const notes = readLines(jobJournalPath(dirname(path), job.id));
      const sum = (key) => calls.reduce((total, row) => total + row[key], 0);
      const failedItems =
        report?.report?.failures?.length ??
        report?.failure?.episodes?.length ??
        report?.results?.filter((row) => row.outcome !== "scored").length ??
        0;
      jobs.push({
        job: job.id,
        status: state?.running ? "running" : (report?.status ?? "stopped"),
        ...(state?.stoppedBy ? { stoppedBy: state.stoppedBy } : {}),
        done: savedItems(root, job),
        failed: failedItems,
        usd: Number(sum("usd").toFixed(3)),
        expectedUsd: job.expectedUsd,
        calls: sum("calls"),
        inFlight: sum("open"),
        refusals: sum("refused"),
        emptyReplies: sum("empty"),
        httpErrors: sum("httpErrors"),
        largestPrompt: Math.max(0, ...calls.map((row) => row.largestPrompt)),
        lastCallAt:
          calls
            .map((row) => row.lastAt)
            .sort()
            .at(-1) ?? null,
        stores: [...new Set(notes.filter((row) => row.type === "store").map((row) => row.path))],
        warnings: jobWarnings(job, { calls, notes, report }),
      });
    }
  }
  return { spentUsd: Number(spentUsd.toFixed(3)), capUsd: ADEV_CASH_CAP_USD, jobs };
}

function printHealth({ spentUsd, capUsd, jobs }) {
  console.log(`$${spentUsd.toFixed(2)} of $${capUsd} (calls in flight at their reservation)`);
  for (const job of jobs) {
    console.log(
      `${job.job}: ${job.status}; done ${job.done}, failed ${job.failed}; $${job.usd} of ~$${job.expectedUsd}; calls ${job.calls}, refused ${job.refusals}, empty ${job.emptyReplies}, http errors ${job.httpErrors}; largest prompt ${job.largestPrompt}; last call ${job.lastCallAt}`,
    );
    const [first, ...more] = job.stores;
    if (first) console.log(`  stores: ${job.stores.length}, first ${first}${more.length ? `, last ${more.at(-1)}` : ""}`);
    for (const warning of job.warnings) console.log(`  WARNING ${warning}`);
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const phase = argv.includes("--smoke") ? "smoke" : "gate";
  const command = argv.filter((arg) => arg !== "--smoke" && arg !== "--json");
  try {
    if (command.length !== 1) fail("Arguments", "one of --bind, --preflight [--smoke], --health [--json], --spend, --estimate, --report");
    if (command[0] === "--bind") console.log(JSON.stringify(await bindAdevGate(), null, 2));
    else if (command[0] === "--preflight") {
      const manifest = await buildExecutableAdevManifest({ phase });
      await assertFreezePin(manifest, { gate: ADEV_GATE });
      await preflightAdev(manifest);
      console.log(`${phase}: ready; manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; expected $${manifest.expectedUsd}`);
    } else if (command[0] === "--health") {
      const health = await adevHealth();
      if (argv.includes("--json")) console.log(JSON.stringify(health, null, 2));
      else printHealth(health);
    } else if (command[0] === "--spend") {
      const { spentUsd, capUsd, jobs } = await adevHealth();
      console.log(JSON.stringify({ spentUsd, capUsd, byJob: Object.fromEntries(jobs.map((job) => [job.job, job.usd])) }, null, 2));
    } else if (command[0] === "--estimate") {
      for (const name of ADEV_PHASES) {
        const jobs = adevJobs({ phase: name });
        for (const job of jobs) console.log(`${job.id}\t$${job.expectedUsd}${job.capUsd ? `\tcap $${job.capUsd}` : ""}`);
        console.log(`${name}\t$${jobs.reduce((sum, job) => sum + job.expectedUsd, 0).toFixed(2)}`);
      }
    } else if (command[0] === "--report") {
      const { writeAdevReport } = await import("./dev-check-report.mjs");
      const report = await writeAdevReport();
      console.log(
        JSON.stringify({ path: ADEV_REPORT, verdict: report.verdict, reasons: report.reasons, missing: report.missing }, null, 2),
      );
    } else fail("Arguments", `unknown command ${command[0]}`);
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
