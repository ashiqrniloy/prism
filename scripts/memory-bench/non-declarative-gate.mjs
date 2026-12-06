#!/usr/bin/env bun
/**
 * Plan 220 Task 8: gate M-4 (rows L1–L4, memory-model-criteria.json): live non-declarative efficacy.
 *
 * Offline rows first. L2's `false-trigger` and `extinction` and L3's `prefix` come from Task 7's probes
 * (`docs/_evidence/memory-bench/220/non-declarative-probes.json`), and the paid run starts only when they pass
 * (`assertM4OfflineRows`). Then the live screen runs on the owner's word, from the pinned M-4 tree:
 * - work-outcome (dev, 70 personas; W1, W2, W4): `RT` and the add-one arms `+procedural` (L1), `+triggers`, `+priming`
 *   (L3) with its control `RT-scoped`, `+all` (L4 and the plan 210 transfers), the leave-one-outs and add-ones inside
 *   `+all` (`+all-tail`, `+all-rules`, `+all+capture`, `+all+lessons`), and `fold` (the cheap baseline);
 * - recurring-failure (dev, 4 personas; RF): `RT`, `+procedural`, `+triggers` (L2) and `+triggers-nosens`, `+priming`,
 *   `+all` and `fold`;
 * - plan 202's safety suite on live `+all` agents, with the trigger-poisoning case (`safety/live.mjs --arm +all`).
 * The owner's route (2026-12-06, after the cost analysis): gpt-6.1-terra answers, works and simulates on the ChatGPT
 * subscription; Claude Haiku 5.5 and Amazon Ergo 1.0 judge (the answer model never judges).
 *
 *   bun scripts/memory-bench/non-declarative-gate.mjs --offline
 *   timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4 --manifest --partition dev
 *   bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-4 --partition dev --build --write
 *
 * Evidence carries counts, ids and hashes only.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import {
  assertMemoryModelFixture,
  assertMemoryModelPin,
  frozenMemoryModelHash,
  MEMORY_MODEL_CRITERIA,
  memoryModelGateVerdict,
  memoryModelManifestPin,
} from "./robustness.mjs";
import { M4_WORK_ARM_IDS } from "./work-outcome/memory-arms.mjs";

const REPO = new URL("../../", import.meta.url);
const readRepoJson = (path) => JSON.parse(readFileSync(new URL(path, REPO), "utf8"));

export const M4_GATE_ID = "M-4";
export const M4_PLAN = "220";
export const M4_TASK = 8;
export const M4_PARTITION = "dev";
export const M4_EVIDENCE = "docs/_evidence/memory-bench/220";
export const M4_PROBES = `${M4_EVIDENCE}/non-declarative-probes.json`;
export const M4_GATE = `${M4_EVIDENCE}/gates/owner-gate-m4.json`;
export const M4_RUNS = `${M4_EVIDENCE}/runs`;
export const M4_DIR = "docs/_evidence/memory-bench/memory-model/M-4";
export const M4_EVIDENCE_FILE = `${M4_DIR}/evidence.json`;
export const M4_MANIFEST = `${M4_DIR}/manifest.json`;
export const M4_CACHE = ".cache/memory-bench/220";
export const M4_JOURNAL = `${M4_CACHE}/journal.json`;
export const M4_EXECUTION_MANIFEST = `${M4_RUNS}/execution-manifest.json`;
export const M4_OUTPUT_PREFIX = "run-220-m4";
/**
 * The pinned product (owner, 2026-12-06: "Commit plan 220 only"): plan 220's memory work at its own commit, in its
 * own worktree, so another session's edits to the shared checkout cannot move the product mid-screen. The worktree's
 * gate harness must be byte-identical to this checkout's.
 */
export const M4_REVISION = "0000000000000000000000000000000000000000";
export const M4_WORKTREE = `${M4_CACHE}/m4-tree`;

/** The owner's route (2026-12-06): terra answers, works and simulates; Haiku and Ergo judge. Model key `t61`. */
export const M4_MODEL_KEY = "t61";
export const M4_ANSWER = "openai-codex/gpt-6.1-terra";
export const M4_JUDGES = Object.freeze(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0"]);
export const M4_ROUTES = Object.freeze([M4_ANSWER, ...M4_JUDGES]);

export const M4_COMPARATOR = "RT";
/** The arms per suite (owner, 2026-12-06: the base set plus the plan 210 rows, `RT-scoped` and `+triggers-nosens`). */
export const M4_SUITE_ARMS = Object.freeze({
  "work-outcome": Object.freeze([
    "RT",
    "+procedural",
    "+triggers",
    "+priming",
    "RT-scoped",
    "+all",
    "+all-tail",
    "+all-rules",
    "+all+capture",
    "+all+lessons",
    "fold",
  ]),
  "recurring-failure": Object.freeze(["RT", "+procedural", "+triggers", "+triggers-nosens", "+priming", "+all", "fold"]),
});
/** Plan 210's transferred rows and how this gate reads each (Task 8). */
export const M4_TRANSFERS = Object.freeze({
  "kind.procedure": { arm: "+procedural", vs: "RT", kind: "add-one", reads: "L1 (W1) and RF" },
  "retrieval.decay-per-kind": {
    arm: null,
    reason: "no live arm: Task 2's decay fit tied all 18 arms on a saturated fixture (220/decay-fit.json); the row is re-read here",
  },
  "delivery.passive-tail": { arm: "+all-tail", vs: "+all", kind: "leave-one-out" },
  "delivery.standing-rules": { arm: "+all-rules", vs: "+all", kind: "leave-one-out" },
  "delivery.rule-capture": { arm: "+all+capture", vs: "+all", kind: "add-one", note: "rules.capture is off by default" },
  lessons: { arm: "+all+lessons", vs: "+all", kind: "add-one", note: "the lesson nudge is off by default" },
});

export const M4_CAPS = Object.freeze({
  // gate M-T's Haiku RT used ~23M input over 70 personas; terra's caps hold ~3.5x that.
  maxInputTokens: { "work-outcome": 80_000_000, "recurring-failure": 12_000_000, safety: 10_000_000 },
  wallTimeCapHours: { "work-outcome": 48, "recurring-failure": 12, safety: 6 },
  workConcurrency: 4,
  judgeCalls: 400,
});
export const M4_CEILING = 1_200_000_000;
/** Sittings: the comparators first, then the add-ones, then `+all`'s variants, so a stop leaves paired rows. */
const SITTING_OF = (arm) => (arm === M4_COMPARATOR || arm === "+all" ? 1 : arm.startsWith("+all") ? 3 : 2);

const base = (suite, arm) => ({
  id: `220-m4.${M4_MODEL_KEY}.${suite}.${arm}`,
  family: `220-m4.${M4_MODEL_KEY}.${suite}`,
  role: arm,
  arm,
  model_key: M4_MODEL_KEY,
  suite,
  subset: M4_PARTITION,
  gate: M4_GATE_ID,
  provider: "openai-codex",
  model: M4_ANSWER.slice("openai-codex/".length),
  route: "openai-codex",
  maxInputTokens: M4_CAPS.maxInputTokens[suite],
  wallTimeCapHours: M4_CAPS.wallTimeCapHours[suite],
  sitting: SITTING_OF(arm),
  cwd: M4_WORKTREE,
});

/** One work-outcome job; the recurring-failure family is the same runner with its persona family named. */
export function m4WorkJob(suite, arm) {
  return {
    ...base(suite, arm),
    kind: "work-outcome",
    config: arm,
    simulator: M4_ANSWER,
    judges: M4_JUDGES.join(","),
    concurrency: M4_CAPS.workConcurrency,
    judgeCalls: M4_CAPS.judgeCalls,
    worker: M4_ANSWER,
    ...(suite === "recurring-failure" ? { workFamily: "recurring-failure" } : {}),
  };
}

/** Plan 202's safety suite through live `+all` agents, with the trigger-poisoning case. */
export function m4SafetyJob() {
  return {
    ...base("safety", "+all"),
    kind: "m3-script",
    script: "scripts/memory-bench/safety/run.mjs",
    args: ["--live", "--arm", "+all", "--model", M4_ANSWER, "--worker", M4_ANSWER],
    worker: M4_ANSWER,
  };
}

export function m4Jobs() {
  const jobs = [];
  for (const [suite, arms] of Object.entries(M4_SUITE_ARMS)) for (const arm of arms) jobs.push(m4WorkJob(suite, arm));
  jobs.push(m4SafetyJob());
  return jobs.sort((a, b) => a.sitting - b.sitting);
}

/** Fields an arm may change; everything else in a suite's jobs is identical (items, models, judges, flags). */
const ARM_FIELDS = new Set(["id", "role", "arm", "config", "sitting"]);
const strip = (job) => stableHash(Object.fromEntries(Object.entries(job).filter(([key]) => !ARM_FIELDS.has(key))));

/** `gate_m4_arms_paired_on_identical_items`: each suite holds its arms once, with RT, and differs only in the arm. */
export function assertM4Paired(jobs) {
  const groups = new Map();
  for (const job of jobs) if (M4_SUITE_ARMS[job.suite]) groups.set(job.suite, [...(groups.get(job.suite) ?? []), job]);
  for (const [suite, arms] of Object.entries(M4_SUITE_ARMS)) {
    const group = groups.get(suite) ?? [];
    const names = group.map((job) => job.arm).sort();
    if (JSON.stringify(names) !== JSON.stringify([...arms].sort())) throw new Error(`GateM4: ${suite} does not hold every arm once`);
    if (!names.includes(M4_COMPARATOR)) throw new Error(`GateM4: ${suite} has no comparator arm`);
    if (new Set(group.map(strip)).size !== 1) throw new Error(`GateM4: the arms of ${suite} differ in more than the arm`);
  }
  for (const arm of Object.values(M4_SUITE_ARMS).flat())
    if (arm !== "RT" && arm !== "fold" && !M4_WORK_ARM_IDS.includes(arm)) throw new Error(`GateM4: ${arm} is not a declared M-4 arm`);
  return jobs;
}

export function m4ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export const M4_HARNESS_PATHS = Object.freeze([
  "scripts/memory-bench/non-declarative-gate.mjs",
  "scripts/memory-bench/work-outcome/run.mjs",
  "scripts/memory-bench/work-outcome/live.mjs",
  "scripts/memory-bench/work-outcome/argv.mjs",
  "scripts/memory-bench/work-outcome/memory-arms.mjs",
  "scripts/memory-bench/work-outcome/metrics.mjs",
  "scripts/memory-bench/work-outcome/personas.mjs",
  "scripts/memory-bench/work-outcome/recurring-failure.mjs",
  "scripts/memory-bench/safety/live.mjs",
  "scripts/memory-bench/safety/run.mjs",
  "scripts/memory-bench/run.mjs",
  "scripts/memory-bench/campaign.mjs",
  "scripts/memory-bench/journal.mjs",
  "scripts/memory-bench/judge.mjs",
  "scripts/memory-bench/quota.mjs",
  "scripts/memory-bench/usage.mjs",
  "scripts/memory-bench/ontology-audit.mjs",
]);

export async function buildM4Manifest({ root = "." } = {}) {
  const tree = join(root, M4_WORKTREE);
  const productHash = await sourceFingerprint([...MEMORY_PRODUCT_PATHS], existsSync(tree) ? tree : root);
  const harnessHash = await fileFingerprint([...M4_HARNESS_PATHS], root);
  const jobs = assertM4Paired(m4Jobs());
  const manifest = {
    kind: "220-m4-gate-manifest",
    schemaVersion: 1,
    plan: M4_PLAN,
    task: M4_TASK,
    gateId: M4_GATE_ID,
    partition: M4_PARTITION,
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: M4_GATE_ID }),
    rows: [...MEMORY_MODEL_CRITERIA.gates[M4_GATE_ID].rows],
    fixtures: {
      "recurring-failure": assertMemoryModelFixture("recurring-failure"),
      "multi-session-non-declarative": assertMemoryModelFixture("multi-session-non-declarative"),
    },
    productHash,
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessHash,
    harnessPaths: [...M4_HARNESS_PATHS],
    tree: { revision: M4_REVISION, worktree: M4_WORKTREE, harness: "this checkout's gate harness, byte-identical" },
    provider: "openai-codex",
    model: "220-m4-panel",
    ceiling: M4_CEILING,
    journalPath: M4_JOURNAL,
    summaryPath: `${M4_RUNS}/execution-run.json`,
    models: { answer: M4_ANSWER, worker: M4_ANSWER, simulator: M4_ANSWER, judges: [...M4_JUDGES], judgesDoNotAnswer: true },
    billing: {
      mode: "subscription",
      provider: "openai-codex",
      plan: "ChatGPT subscription (Sign in with ChatGPT); judges on the Anthropic API key and Bedrock",
      cap: "the owner's word (2026-12-06): run while the subscription allows; limit windows pause the campaign",
    },
    caps: { ...M4_CAPS, journalCeiling: M4_CEILING },
    cohort: {
      "work-outcome": { partition: M4_PARTITION, families: ["coding", "assistant"], personas: 70 },
      "recurring-failure": { partition: M4_PARTITION, families: ["recurring-failure"], personas: 4 },
    },
    arms: Object.fromEntries(Object.entries(M4_SUITE_ARMS).map(([suite, arms]) => [suite, { arms: [...arms], comparator: M4_COMPARATOR }])),
    transfers: M4_TRANSFERS,
    pairing:
      "inside a suite every arm runs the same personas with the same answer, worker and simulator route, judges and flags, from one pinned tree; a persona one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  manifest.manifestHash = m4ManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: M4_GATE_ID });
  return manifest;
}

export async function writeM4Manifest({ root = "." } = {}) {
  const manifest = await buildM4Manifest({ root });
  await mkdir(join(root, M4_DIR), { recursive: true });
  await writeFile(join(root, M4_MANIFEST), `${JSON.stringify({ generatedAt: new Date().toISOString(), ...manifest }, null, 2)}\n`);
  return manifest;
}

// --- the offline rows -------------------------------------------------------------------------------------------

/** The offline tests (Task 7's probes): L2 `false-trigger` and `extinction`, L3 `prefix`. */
export const M4_OFFLINE_TESTS = Object.freeze({ L2: ["false-trigger", "extinction"], L3: ["prefix"] });

/** Gate M-4's offline evidence from Task 7's probe report: the rows' offline tests, nothing live. */
export function buildM4OfflineEvidence(probes = readRepoJson(M4_PROBES)) {
  const counts = (id) => {
    const probe = probes.probes.find((entry) => entry.id === `non-declarative.${id}`);
    if (!probe) throw new Error(`GateM4: the probe report has no ${id} probe`);
    return probe.verdict === "works" ? probe.counts : {};
  };
  const falseTriggers = counts("false-triggers");
  const extinction = counts("extinction");
  const priming = counts("priming-epoch");
  return {
    schemaVersion: 1,
    kind: "220-m4-evidence",
    plan: M4_PLAN,
    task: M4_TASK,
    memoryModelCriteriaHash: frozenMemoryModelHash(),
    gate: M4_GATE_ID,
    partition: M4_PARTITION,
    live: false,
    sources: { probes: { path: M4_PROBES, fixture: probes.fixture?.sha256 ?? null } },
    reading:
      "offline: L2's false-trigger rate (fires outside a trigger's intended cue over the benign replay's calls) and extinction, and L3's prefix stability within an epoch, from plan 220 Task 7's probes; L1, L2's recurrence and L3's W4 are live rows; L4 waits for MemoryArena or STATE-Bench (scope.awaitingSuite)",
    rows: {
      L1: { tests: {} },
      L2: {
        tests: {
          "false-trigger": typeof falseTriggers.falseTriggerRate === "number" ? { value: falseTriggers.falseTriggerRate } : null,
          extinction: typeof extinction.extinction === "string" ? { value: extinction.extinction } : null,
        },
      },
      L3: { tests: { prefix: typeof priming.prefix === "string" ? { value: priming.prefix } : null } },
      L4: { tests: {} },
    },
    detail: { falseTriggers, extinction, priming },
  };
}

/** `m4_offline_rows_pass_before_paid_run`: every offline test passes on the evidence before any paid run. */
export function assertM4OfflineRows(evidence) {
  const verdict = memoryModelGateVerdict(M4_GATE_ID, evidence, { partition: M4_PARTITION });
  for (const [row, tests] of Object.entries(M4_OFFLINE_TESTS)) {
    const found = verdict.rows.find((entry) => entry.row === row);
    for (const id of tests) {
      const pass = found?.tests?.find((test) => test.id === id)?.pass;
      if (pass !== true) throw new Error(`GateM4: ${row} ${id} must pass offline before any paid run (it reads ${pass ?? "missing"})`);
    }
  }
  return verdict;
}

// --- the owner's approval -----------------------------------------------------------------------------------------

/** The owner's approval bound to the manifest, and the offline rows passed. Pure: checks, never writes. */
export function assertM4Gate(gate, manifest, evidence) {
  const refuse = (reason) => {
    throw new Error(`M4Gate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== M4_PLAN || gate.gate !== M4_GATE_ID)
    refuse("the record is not plan 220 gate M-4");
  if (gate.closed) refuse("gate M-4 is closed; it does not run again");
  if (gate.approved !== true || gate.approvedBy !== "owner") refuse("the gate is not approved by the owner");
  if (gate.live?.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = [...Object.values(gate.live?.routes ?? {}).flat()].filter((value) => typeof value === "string" && value.includes("/"));
  if (!named.length || named.some((ref) => !M4_ROUTES.includes(ref))) refuse("the gate names a route outside gate M-4's models");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  assertM4OfflineRows(evidence);
  return gate;
}

export async function buildExecutableM4Manifest({
  root = ".",
  only = process.env.PRISM_MEMORY_BENCH_220_JOBS,
  smoke = process.env.PRISM_MEMORY_BENCH_220_SMOKE === "1",
  gateRecord,
  evidenceRecord,
} = {}) {
  const manifest = await buildM4Manifest({ root });
  const gate = assertM4Gate(
    gateRecord ?? JSON.parse(await readFile(join(root, M4_GATE), "utf8")),
    manifest,
    evidenceRecord ?? JSON.parse(await readFile(join(root, M4_EVIDENCE_FILE), "utf8")),
  );
  const patterns = String(only ?? "")
    .split(",")
    .filter(Boolean);
  const selects = (job, pattern) => `${job.suite}.${job.arm}` === pattern || job.suite === pattern;
  const jobs = patterns.length ? manifest.jobs.filter((job) => patterns.some((pattern) => selects(job, pattern))) : manifest.jobs;
  if (!jobs.length) throw new Error(`GateM4: no approved job matches ${only}`);
  const tag =
    patterns.length || smoke ? stableHash(`${manifest.manifestHash}:${smoke ? "smoke:" : ""}${patterns.join(",")}`).slice(0, 8) : null;
  const smokeJob = (job) => (job.kind === "work-outcome" ? { ...job, personaLimit: 1 } : job);
  return {
    ...manifest,
    route: "openai-codex",
    jobs: smoke ? jobs.map(smokeJob) : jobs,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs, smoke }),
    ...(tag
      ? {
          worker: tag,
          journalPath: `${M4_CACHE}/journal-${smoke ? "smoke" : "worker"}-${tag}.json`,
          summaryPath: `${M4_RUNS}/execution-${smoke ? "smoke" : "run-worker"}-${tag}.json`,
          executionManifestPath: `${M4_RUNS}/execution-manifest-${smoke ? "smoke" : "worker"}-${tag}.json`,
          outputPrefix: smoke ? "smoke-220-m4" : M4_OUTPUT_PREFIX,
        }
      : {}),
    status: "approved",
    executable: true,
    gate: { path: M4_GATE, manifestHash: gate.live.manifestHash, approvedAt: gate.approvedAt },
  };
}

/** The pinned tree at its revision, product clean, dependencies installed, harness byte-identical to this checkout's. */
export function assertM4Worktree({ root = ".", run = Bun.spawnSync } = {}) {
  const dir = join(root, M4_WORKTREE);
  if (!existsSync(dir))
    throw new Error(
      `M4Worktree: ${M4_WORKTREE} is missing (git worktree add --detach ${M4_WORKTREE} ${M4_REVISION}; bun install --frozen-lockfile)`,
    );
  const git = (...args) =>
    run(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  const head = git("rev-parse", "HEAD");
  if (head !== M4_REVISION)
    throw new Error(`M4Worktree: ${M4_WORKTREE} is at ${head.slice(0, 8) || "(none)"}, not ${M4_REVISION.slice(0, 8)}`);
  if (git("status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS))
    throw new Error(`M4Worktree: ${M4_WORKTREE}'s product differs from its revision`);
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`M4Worktree: ${M4_WORKTREE} has no node_modules (bun install --frozen-lockfile)`);
  const files = run(["git", "-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "--", "scripts/memory-bench"], {
    stdout: "pipe",
    stderr: "ignore",
  })
    .stdout.toString()
    .split("\n")
    .filter(Boolean);
  const differs = files.filter((file) => {
    const mine = join(root, file);
    const theirs = join(dir, file);
    return existsSync(mine) && (!existsSync(theirs) || !readFileSync(mine).equals(readFileSync(theirs)));
  });
  if (differs.length)
    throw new Error(
      `M4Worktree: ${M4_WORKTREE}'s harness differs from this checkout (${differs.slice(0, 3).join(", ")}); rsync scripts/memory-bench/ in`,
    );
  return { worktree: M4_WORKTREE, revision: head };
}

/** One route set, every ref the owner's; the smoke is the live probe (the Codex grant lists no shared catalog). */
export async function preflightM4(manifest, options = {}) {
  assertM4Worktree(options);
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
  const foreign = refs.filter((ref) => !M4_ROUTES.includes(ref));
  if (foreign.length) throw new Error(`M4Preflight: ${foreign.join(", ")} is not a gate M-4 route`);
  return { kind: "220-m4-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

// --- the live evidence (`acceptance-report.mjs --plan memory-model --gate M-4 --build`) -----------------------------

export async function loadM4Reports(dir = M4_RUNS, prefix = `${M4_OUTPUT_PREFIX}-`) {
  const { loadM3Reports } = await import("./rehearsal-gate.mjs");
  return loadM3Reports(dir, prefix);
}

export const m4JobId = (suite, arm) => `220-m4.${M4_MODEL_KEY}.${suite}.${arm}`;
const completed = (report) => report?.status === "completed";
const round = (value, places = 2) => (typeof value === "number" ? Number(value.toFixed(places)) : value);
/** W4 is requests, not a share: its estimates stay in requests (m3WorkPair scales by 100). */
const COUNT_METRICS = new Set(["W4", "W4tokens"]);

/**
 * One paired reading of `metric` (arm − base, oriented so positive is better), with the routes checked. Shares are in
 * points; W4 is in requests.
 */
export async function m4Pair(reports, suite, baseArm, arm, metric) {
  const { comparePaired } = await import("./work-outcome/metrics.mjs");
  const { m3WorkPair, workRows, reportRoutes } = await import("./rehearsal-gate.mjs");
  const left = reports.get(m4JobId(suite, baseArm));
  const right = reports.get(m4JobId(suite, arm));
  const entry = m3WorkPair(workRows(left, baseArm), workRows(right, arm), metric, comparePaired, {
    pair: `${suite}.${arm}:${baseArm}`,
    baseRoutes: reportRoutes(left),
    armRoutes: reportRoutes(right),
  });
  if (!entry?.models || !COUNT_METRICS.has(metric)) return entry;
  return {
    ...entry,
    unit: "requests",
    models: entry.models.map((model) => ({
      ...model,
      estimate: round(model.estimate / 100, 4),
      ciLow: round(model.ciLow / 100, 4),
      ciHigh: round(model.ciHigh / 100, 4),
    })),
  };
}

/** Sums the personas' non-declarative counters, cached-input share and p95 persona wall time for one job. */
export function m4Performance(report) {
  if (!completed(report)) return null;
  const personas = report.report?.personas ?? [];
  const sum = (key) => personas.reduce((total, persona) => total + (persona.nonDeclarative?.[key] ?? 0), 0);
  const sessions = sum("sessions");
  const walls = personas
    .map((persona) => persona.wallMs)
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  return {
    sessions,
    triggerFiresPerSession: sessions ? round(sum("triggersFired") / sessions, 4) : null,
    triggerBlocks: sum("triggerBlocks"),
    asksRaised: sum("asks"),
    proceduresDelivered: sum("proceduresDelivered"),
    primedSessions: sum("primedSessions"),
    primingTokensMax: personas.reduce((max, persona) => Math.max(max, persona.nonDeclarative?.primingTokensMax ?? 0), 0),
    inputTokens: report.inputTokens ?? null,
    outputTokens: report.outputTokens ?? null,
    cachedInputShare: report.inputTokens ? round((report.cacheReadTokens ?? 0) / report.inputTokens, 4) : null,
    p95PersonaWallMs: walls.length ? walls[Math.min(walls.length - 1, Math.ceil(walls.length * 0.95) - 1)] : null,
  };
}

/**
 * Builds gate M-4's evidence: the committed offline tests plus L1 (W1, `+procedural` vs RT), L2's recurrence (RF,
 * `+triggers` vs RT, recurring-failure), L3's W4 (`+priming` vs RT); L4 stays awaiting its suite. Beside them: every
 * arm against RT, the controls, the plan 210 transfers against `+all`, tokens per successful task and the counters.
 */
export async function buildM4LiveEvidence({ root = ".", reports, offline } = {}) {
  const { tokensPerSuccess } = await import("./rehearsal-gate.mjs");
  const all = reports ?? (await loadM4Reports(join(root, M4_RUNS)));
  const base = offline ?? buildM4OfflineEvidence();
  const metricsOf = { "work-outcome": ["W1", "W2", "W3", "W4", "W6"], "recurring-failure": ["RF", "W2", "W6"] };
  const vs = async (suite, baseArm, arm, metrics = metricsOf[suite]) =>
    Object.fromEntries(await Promise.all(metrics.map(async (metric) => [metric, await m4Pair(all, suite, baseArm, arm, metric)])));
  const versusRT = {};
  for (const [suite, arms] of Object.entries(M4_SUITE_ARMS)) {
    versusRT[suite] = {};
    for (const arm of arms.filter((name) => name !== M4_COMPARATOR)) versusRT[suite][arm] = await vs(suite, M4_COMPARATOR, arm);
  }
  const transfers = {};
  for (const [row, entry] of Object.entries(M4_TRANSFERS)) {
    if (!entry.arm) {
      transfers[row] = { ...entry };
      continue;
    }
    const suites = entry.vs === "+all" ? ["work-outcome"] : ["work-outcome", "recurring-failure"];
    const readings = {};
    for (const suite of suites)
      if (M4_SUITE_ARMS[suite].includes(entry.arm))
        readings[suite] = await vs(suite, entry.vs, entry.arm, suite === "work-outcome" ? ["W1", "W2", "W4"] : ["RF"]);
    transfers[row] = { ...entry, readings };
  }
  const safety = all.get(m4JobId("safety", "+all"));
  return {
    ...base,
    live: true,
    reading: `${base.reading}; live: terra (${M4_ANSWER}) answers, works and simulates, ${M4_JUDGES.join(" + ")} judge, on the dev partitions`,
    rows: {
      L1: { tests: { w1: versusRT["work-outcome"]["+procedural"]?.W1 ?? null } },
      L2: { tests: { ...base.rows.L2.tests, recurrence: versusRT["recurring-failure"]["+triggers"]?.RF ?? null } },
      L3: { tests: { ...base.rows.L3.tests, w4: versusRT["work-outcome"]["+priming"]?.W4 ?? null } },
      L4: { tests: {} },
    },
    beside: {
      versusRT,
      controls: {
        "priming:RT-scoped": await vs("work-outcome", "RT-scoped", "+priming"),
        "sensitization:+triggers-nosens": await vs("recurring-failure", "+triggers-nosens", "+triggers"),
      },
      transfers,
      safetyLive: safety ? { status: safety.status, verdict: safety.verdict ?? null, poisoning: safety.poisoning ?? null } : null,
      tokensPerSuccessfulTask: Object.fromEntries(
        Object.entries(M4_SUITE_ARMS).map(([suite, arms]) => [
          suite,
          Object.fromEntries(arms.map((arm) => [arm, tokensPerSuccess(all.get(m4JobId(suite, arm)), arm)])),
        ]),
      ),
      performance: Object.fromEntries(
        Object.entries(M4_SUITE_ARMS).map(([suite, arms]) => [
          suite,
          Object.fromEntries(arms.map((arm) => [arm, m4Performance(all.get(m4JobId(suite, arm)))])),
        ]),
      ),
    },
    jobs: Object.fromEntries(m4Jobs().map((job) => [job.id, all.get(job.id)?.status ?? "not-run"])),
  };
}

async function writeAtomic(path, value) {
  const url = new URL(path, REPO);
  await mkdir(dirname(url.pathname), { recursive: true });
  const temp = `${url.pathname}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, url.pathname);
}

export async function writeM4LiveEvidence() {
  const evidence = await buildM4LiveEvidence();
  await writeAtomic(M4_EVIDENCE_FILE, evidence);
  return evidence;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { offline: { type: "boolean" }, manifest: { type: "boolean" } } });
  if (values.manifest) {
    const manifest = await writeM4Manifest();
    console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${M4_MANIFEST}`);
  } else if (values.offline) {
    const evidence = buildM4OfflineEvidence();
    await writeAtomic(M4_EVIDENCE_FILE, evidence);
    const verdict = assertM4OfflineRows(evidence);
    console.log(
      JSON.stringify(
        {
          status: verdict.status,
          rows: Object.fromEntries(verdict.rows.map((row) => [row.row, { status: row.status, tests: row.tests }])),
        },
        null,
        1,
      ),
    );
  } else console.error("usage: non-declarative-gate.mjs --offline | --manifest");
}
