#!/usr/bin/env bun
/**
 * Plan 223 Task 0.5: gate M-T's deferred agent-work rows. The owner cut 19 live jobs from gate M-T on 2026-12-04
 * (`owner-gate-mt.json` `live.deferred`): the retrieval leave-one-outs, `full-r-noprobation` and `full-r-tiered` on
 * work-outcome W1-W3 and on the live multi-session lifecycle, and the lifecycle `full-r` arm. They run here on the
 * product plan 223 is about to freeze, with one work-outcome comparator (`full-r`), which the deferred list lacks.
 *
 * On this product `RT` and `full-r` are one configuration (`memory-arms.mjs`), so `full-r` is every pair's comparator.
 * Gate M-T's own manifest, trees, journal and reports are not touched, and no row is added to the criteria.
 *
 * Owner decisions (2026-12-23, docs/_evidence/memory-bench/223/deferred-mt/owner-gate.json): Claude Haiku 5.5 answers,
 * works and simulates; gpt-6.1-terra and Amazon Ergo 1.0 judge (they never answer); the tiered arm's Rehearsal runs on
 * DeepSeek v4.1 Flash; a $75 cash cap; the product pinned as a local snapshot commit.
 *
 *   bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev --manifest [--smoke]
 *   timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev \
 *     --parallel-arms 5 [--smoke]
 *   bun scripts/memory-bench/deferred-mt.mjs --evidence [--smoke] | --spend
 *
 * Evidence carries counts, ids, rates and hashes only; development partitions only.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import {
  assertGateRoutes,
  loadM3Reports,
  M3_HARNESS_PATHS,
  m3WorkPair,
  reportRoutes,
  tokensPerSuccess,
  workRows,
} from "./rehearsal-gate.mjs";
import { MT_GATE, MT_LEAVE_ONE_OUTS } from "./retrieval-gate.mjs";
import {
  assertMemoryModelFixture,
  assertMemoryModelPin,
  MEMORY_MODEL_CRITERIA,
  memoryModelManifestPin,
  verifyMemoryModelCriteria,
} from "./robustness.mjs";
import { pairedClusterPermutation } from "./stats.mjs";
import { RT_LIVE_ARM_IDS } from "./work-outcome/memory-arms.mjs";
import { comparePaired } from "./work-outcome/metrics.mjs";

/** The child's `--gate`: gate M-T's rows, with the 16,384-token output reserve a reasoning Rehearsal route needs. */
export const DMT_JOB_GATE = "M-T.D";
export const DMT_PLAN = "223";
export const DMT_TASK = "0.5";
export const DMT_EVIDENCE = "docs/_evidence/memory-bench/223/deferred-mt";
export const DMT_GATE = `${DMT_EVIDENCE}/owner-gate.json`;
export const DMT_RUNS = `${DMT_EVIDENCE}/runs`;
export const DMT_EVIDENCE_FILE = `${DMT_EVIDENCE}/evidence.json`;
export const DMT_CACHE = ".cache/memory-bench/223/deferred-mt";
/**
 * The pinned product: a local snapshot commit of the working tree (tag `dmt-pin-34dcdf68`). The campaign runs from a
 * worktree at this commit, so every job reads the pinned product, and another session's edits cannot move it mid-run.
 */
export const DMT_REVISION = "34dcdf6889ca36222866c259750f96ca6b9cb403";
export const DMT_PHASES = Object.freeze(["smoke", "gate"]);
export const DMT_COMPARATOR = "full-r";
export const DMT_LEAVE_ONE_OUTS = Object.freeze(RT_LIVE_ARM_IDS.filter((arm) => arm !== "RT"));
export const DMT_ARMS = Object.freeze([DMT_COMPARATOR, ...DMT_LEAVE_ONE_OUTS, "full-r-noprobation", "full-r-tiered"]);
export const DMT_SUITES = Object.freeze(["work-outcome", "multi-session-lifecycle"]);
/** The smoke: the comparator, one leave-one-out and the tiered arm, on one persona and one seed. */
export const DMT_SMOKE_ARMS = Object.freeze([DMT_COMPARATOR, "RT-cues", "full-r-tiered"]);
/** The jobs gate M-T did not defer and this read needs: the work-outcome comparator on this product. */
export const DMT_ADDED_JOBS = Object.freeze([`work-outcome.${DMT_COMPARATOR}`]);
export const DMT_MODELS = Object.freeze({
  answer: "anthropic/claude-haiku-5-5",
  worker: "anthropic/claude-haiku-5-5",
  simulator: "anthropic/claude-haiku-5-5",
  tieredRehearsal: "opencode-go/deepseek-v4.1-flash",
  judges: Object.freeze(["openai-codex/gpt-6.1-terra", "bedrock/global.amazon.ergo-1.0"]),
  judgesDoNotAnswer: true,
});
export const DMT_ROUTES = Object.freeze([...new Set([DMT_MODELS.answer, DMT_MODELS.tieredRehearsal, ...DMT_MODELS.judges])]);
export const DMT_CASH_CAP_USD = 75;
export const DMT_CAPS = Object.freeze({
  // Gate M-T's Haiku jobs read 25M (work-outcome) and 8M (lifecycle) input tokens.
  maxInputTokens: { "work-outcome": 60_000_000, "multi-session-lifecycle": 30_000_000 },
  wallTimeCapHours: { "work-outcome": 12, "multi-session-lifecycle": 12 },
  concurrency: 4,
  judgeCalls: 200,
});
export const DMT_CEILING = Object.freeze({ smoke: 300_000_000, gate: 1_200_000_000 });
export const DMT_OUTPUT_PREFIX = Object.freeze({ smoke: "smoke-223-dmt", gate: "run-223-dmt" });
export const DMT_HARNESS_PATHS = Object.freeze([
  ...M3_HARNESS_PATHS,
  "scripts/memory-bench/deferred-mt.mjs",
  "scripts/memory-bench/retrieval-gate.mjs",
  "scripts/memory-bench/work-outcome/personas.mjs",
  "scripts/memory-bench/work-outcome/metrics.mjs",
  "scripts/wire-proxy.mjs",
]);
/** List prices (USD per million tokens), Claude Haiku 5.5: `packages/providers/anthropic/src/models.ts`. */
export const DMT_PRICE = Object.freeze({ input: 0.1, cacheRead: 0.01, output: 0.5 });
/** Amazon Ergo 1.0, global profile, from third-party price lists (2026-12-24); the Bedrock bill is authoritative. */
export const DMT_JUDGE_PRICE = Object.freeze({ input: 1, cacheRead: 0.03, output: 3 });

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}
const assertPhase = (phase) => {
  if (!DMT_PHASES.includes(phase)) throw new Error(`DeferredMT: unknown phase ${phase}`);
  return phase;
};
export const dmtManifestPath = (phase) => `${DMT_EVIDENCE}/manifest${phase === "smoke" ? "-smoke" : ""}.json`;
export const dmtJobId = (suite, arm, phase = "gate") => `223-dmt${phase === "smoke" ? "s" : ""}.h55.${suite}.${arm}`;

// --- jobs ---------------------------------------------------------------------------------------------------------

const splitRef = (ref) => ({ provider: ref.slice(0, ref.indexOf("/")), model: ref.slice(ref.indexOf("/") + 1) });

function base(suite, arm, phase) {
  return {
    id: dmtJobId(suite, arm, phase),
    family: `223-dmt.h55.${suite}`,
    role: arm,
    arm,
    model_key: "h55",
    suite,
    phase,
    subset: "dev",
    gate: DMT_JOB_GATE,
    ...splitRef(DMT_MODELS.answer),
    route: splitRef(DMT_MODELS.answer).provider,
    worker: DMT_MODELS.worker,
    ...(arm === "full-r-tiered" ? { rehearsalModel: DMT_MODELS.tieredRehearsal } : {}),
    maxInputTokens: DMT_CAPS.maxInputTokens[suite],
    wallTimeCapHours: DMT_CAPS.wallTimeCapHours[suite],
    // The comparator first: a stop leaves paired rows, never a lone treatment.
    sitting: arm === DMT_COMPARATOR ? 1 : DMT_LEAVE_ONE_OUTS.includes(arm) ? 2 : 3,
  };
}

const workJob = (arm, phase) => ({
  ...base("work-outcome", arm, phase),
  kind: "work-outcome",
  config: arm,
  simulator: DMT_MODELS.simulator,
  judges: DMT_MODELS.judges.join(","),
  concurrency: DMT_CAPS.concurrency,
  judgeCalls: DMT_CAPS.judgeCalls,
  ...(phase === "smoke" ? { personaLimit: 1 } : {}),
});

const lifecycleJob = (arm, phase) => ({
  ...base("multi-session-lifecycle", arm, phase),
  kind: "m3-script",
  script: "scripts/memory-bench/multi-session-live.mjs",
  args: [
    "--arm",
    arm,
    "--model",
    DMT_MODELS.answer,
    "--worker",
    DMT_MODELS.worker,
    ...(arm === "full-r-tiered" ? ["--rehearsal-model", DMT_MODELS.tieredRehearsal] : []),
    "--partition",
    "dev",
    ...(phase === "smoke" ? ["--seeds", "1"] : []),
  ],
});

export function dmtJobs({ phase = "gate" } = {}) {
  assertPhase(phase);
  const arms = phase === "smoke" ? DMT_SMOKE_ARMS : DMT_ARMS;
  return arms
    .flatMap((arm) => [workJob(arm, phase), lifecycleJob(arm, phase)])
    .sort((a, b) => a.sitting - b.sitting || a.id.localeCompare(b.id));
}

/** Only the jobs gate M-T's owner record deferred, plus the one named comparator; every deferred job is present. */
export function assertDeferredOnly(jobs, deferred) {
  const wanted = [...deferred, ...DMT_ADDED_JOBS].sort();
  const got = jobs.map((job) => `${job.suite}.${job.arm}`).sort();
  if (JSON.stringify(got) !== JSON.stringify(wanted)) {
    const extra = got.filter((name) => !wanted.includes(name));
    const lost = wanted.filter((name) => !got.includes(name));
    throw new Error(
      `DeferredMT: not gate M-T's deferred jobs (extra: ${extra.join(", ") || "none"}; missing: ${lost.join(", ") || "none"})`,
    );
  }
  return jobs;
}

const ARM_FIELDS = new Set(["id", "role", "arm", "config", "sitting", "rehearsalModel"]);
const ARM_FLAGS = new Set(["--arm", "--rehearsal-model"]);

/** A suite's jobs differ in the arm (and the tiered arm's Rehearsal route) only. */
export function assertDmtPaired(jobs) {
  for (const suite of DMT_SUITES) {
    const list = jobs.filter((job) => job.suite === suite);
    const arms = list.map((job) => job.arm);
    if (new Set(arms).size !== arms.length || !arms.includes(DMT_COMPARATOR))
      throw new Error(`DeferredMT: ${suite} needs each arm once, with ${DMT_COMPARATOR}`);
    const shape = (job) =>
      stableHash({
        ...Object.fromEntries(Object.entries(job).filter(([key]) => !ARM_FIELDS.has(key) && key !== "args")),
        args: (job.args ?? []).filter((arg, index, all) => !ARM_FLAGS.has(arg) && !ARM_FLAGS.has(all[index - 1])),
      });
    if (new Set(list.map(shape)).size !== 1) throw new Error(`DeferredMT: the arms of ${suite} differ in more than the arm`);
    for (const job of list)
      if (Boolean(job.rehearsalModel) !== (job.arm === "full-r-tiered"))
        throw new Error(`DeferredMT: only full-r-tiered may name a Rehearsal route (${job.id})`);
  }
  return jobs;
}

// --- manifest, owner gate, pinned tree -----------------------------------------------------------------------------

export function dmtManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildDmtManifest({ root = ".", phase = "gate" } = {}) {
  assertPhase(phase);
  const mtGate = await readJson(join(root, MT_GATE));
  const jobs = assertDmtPaired(dmtJobs({ phase }));
  if (phase === "gate") assertDeferredOnly(jobs, mtGate.live.deferred.jobs);
  verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA);
  const manifest = {
    kind: "223-deferred-mt-manifest",
    schemaVersion: 1,
    plan: DMT_PLAN,
    task: DMT_TASK,
    gateId: "M-T",
    phase,
    partition: "dev",
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: "M-T" }),
    rows: ["W1", "W2", "W3", "lifecycle.R1"],
    deferredFrom: { record: MT_GATE, jobs: [...mtGate.live.deferred.jobs].sort(), added: [...DMT_ADDED_JOBS] },
    fixtures: { "multi-session-lifecycle": assertMemoryModelFixture("multi-session-lifecycle") },
    productHash: await sourceFingerprint([...MEMORY_PRODUCT_PATHS], root),
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessHash: await fileFingerprint([...DMT_HARNESS_PATHS], root),
    harnessPaths: [...DMT_HARNESS_PATHS],
    tree: { revision: DMT_REVISION },
    provider: "223-dmt-leg",
    model: "223-dmt-panel",
    models: DMT_MODELS,
    ceiling: DMT_CEILING[phase],
    cashCapUsd: DMT_CASH_CAP_USD,
    caps: DMT_CAPS,
    journalPath: `${DMT_CACHE}/journal-${phase}.json`,
    summaryPath: `${DMT_RUNS}/execution-${phase}.json`,
    comparator: DMT_COMPARATOR,
    pairing:
      "inside a suite every arm runs the same personas or seeds with the same answer, worker, simulator and judge routes from one pinned tree; full-r-tiered changes only Rehearsal's route; an item one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  assertGateRoutes(manifest);
  manifest.manifestHash = dmtManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: "M-T" });
  return manifest;
}

export async function writeDmtManifest({ root = ".", phase = "gate" } = {}) {
  const manifest = await buildDmtManifest({ root, phase });
  const path = dmtManifestPath(phase);
  await writeAtomic(join(root, path), { generatedAt: new Date().toISOString(), ...manifest });
  return { manifest, path };
}

/** The owner's approval of exactly this phase's manifest. Pure: checks, never writes. */
export function assertDmtGate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`DeferredMTGate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== DMT_PLAN || gate.task !== DMT_TASK)
    refuse("the record is not plan 223 Task 0.5's");
  if (gate.closed) refuse("the deferred read is closed; it does not run again");
  const approval = gate.live?.[manifest.phase];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse(`the ${manifest.phase} is not approved by the owner`);
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  if (gate.budget?.cashCapUsd !== manifest.cashCapUsd) refuse("the cash cap differs from the approved one");
  const named = Object.values(gate.models ?? {}).flat();
  if (!named.length || named.some((ref) => !DMT_ROUTES.includes(ref))) refuse("the gate names a route outside the approved models");
  return gate;
}

export async function buildExecutableDmtManifest({
  root = ".",
  phase = process.env.PRISM_MEMORY_BENCH_223_PHASE || "gate",
  gateRecord,
} = {}) {
  const manifest = await buildDmtManifest({ root, phase });
  const gate = assertDmtGate(gateRecord ?? (existsSync(join(root, DMT_GATE)) ? await readJson(join(root, DMT_GATE)) : null), manifest);
  return {
    ...manifest,
    route: "223-dmt-leg",
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: manifest.jobs }),
    executionManifestPath: `${DMT_RUNS}/execution-manifest-${phase}.json`,
    outputPrefix: DMT_OUTPUT_PREFIX[phase],
    status: "approved",
    executable: true,
    gate: { path: DMT_GATE, manifestHash: manifest.manifestHash, approvedAt: gate.live[phase].approvedAt },
  };
}

/** The campaign runs only from a tree at the pinned revision, its product clean and its dependencies installed. */
export function assertDmtTree({ root = ".", run = Bun.spawnSync, revision = DMT_REVISION } = {}) {
  const git = (...args) =>
    run(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  if (git("rev-parse", "HEAD") !== revision)
    throw new Error(`DeferredMTTree: run from a worktree at ${revision.slice(0, 8)} (git worktree add --detach <dir> ${revision})`);
  if (git("status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS)) throw new Error("DeferredMTTree: the product differs from its revision");
  if (!existsSync(join(root, "node_modules"))) throw new Error("DeferredMTTree: no node_modules (bun install --frozen-lockfile)");
  return { revision };
}

export async function preflightDmt(manifest, options = {}) {
  assertDmtTree(options);
  assertGateRoutes(manifest);
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) =>
        [`${job.provider}/${job.model}`, job.worker, job.simulator, job.rehearsalModel, ...(job.judges?.split(",") ?? [])].filter(Boolean),
      ),
    ),
  ];
  const foreign = refs.filter((ref) => !DMT_ROUTES.includes(ref));
  if (foreign.length) throw new Error(`DeferredMTPreflight: ${foreign.join(", ")} is not an approved route`);
  return { kind: "223-dmt-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

// --- spend ---------------------------------------------------------------------------------------------------------

const usd = (row, price = DMT_PRICE) =>
  (Math.max(0, (row.inputTokens ?? 0) - (row.cacheReadTokens ?? 0)) * price.input +
    (row.cacheReadTokens ?? 0) * price.cacheRead +
    (row.outputTokens ?? 0) * price.output) /
  1e6;

const TOKEN_KEYS = ["inputTokens", "cacheReadTokens", "outputTokens"];
/** A report's tokens split into the arm's own and the judge panel's. */
export function armTokens(report) {
  const judges = report.byRoute?.judges ?? {};
  return {
    arm: Object.fromEntries(TOKEN_KEYS.map((key) => [key, (report[key] ?? 0) - (judges[key] ?? 0)])),
    judges: Object.fromEntries(TOKEN_KEYS.map((key) => [key, judges[key] ?? 0])),
  };
}
/** Judges cost ten times Haiku per input token and six times per output token, so they are priced apart. */
export function reportUsd(report) {
  const { arm, judges } = armTokens(report);
  return { arm: usd(arm), judges: usd(judges, DMT_JUDGE_PRICE) };
}

/**
 * Every report's cost (failed attempts included), an upper bound of the bill: the arm at Claude Haiku 5.5's list price
 * and the panel at Ergo 1.0's, though DeepSeek (the tiered Rehearsal) and gpt-6.1-terra run on subscriptions.
 */
export function dmtSpend(root = ".") {
  const dir = join(root, DMT_RUNS);
  const byJob = {};
  if (existsSync(dir))
    for (const name of readdirSync(dir)) {
      if (!Object.values(DMT_OUTPUT_PREFIX).some((prefix) => name.startsWith(`${prefix}-`)) || !name.endsWith(".json")) continue;
      const report = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (report.jobId) byJob[report.jobId] = (byJob[report.jobId] ?? 0) + reportUsd(report).arm + reportUsd(report).judges;
    }
  return { usd: Object.values(byJob).reduce((total, value) => total + value, 0), byJob };
}

/** Before each job: halt once finished attempts reach the owner's cash cap. */
export function dmtBudgetGate(_job, { root = ".", spent = dmtSpend(root).usd, cap = DMT_CASH_CAP_USD } = {}) {
  return spent >= cap ? { halt: true, status: "budget-exhausted", reason: `spent $${spent.toFixed(2)} of the $${cap} cap` } : undefined;
}

// --- evidence ------------------------------------------------------------------------------------------------------

const MARGIN = MEMORY_MODEL_CRITERIA.statistics.nonInferiorPoints;
const round = (value, digits = 2) => (typeof value === "number" ? Number(value.toFixed(digits)) : (value ?? null));
const completed = (report) => report?.status === "completed";
const models = (entry) => entry?.models ?? [];

/** Seed-paired difference of a per-seed share (points, arm minus base), clustered by seed. */
export function lifecyclePair(baseReport, armReport, pick, metric) {
  if (!completed(baseReport) || !completed(armReport)) return null;
  const rows = (report) =>
    report.seeds
      .filter((seed) => typeof pick(seed) === "number")
      .map((seed) => ({ id: `s${seed.seed}`, cluster: `s${seed.seed}`, value: pick(seed) }));
  const right = rows(armReport);
  const left = rows(baseReport).filter((row) => right.some((other) => other.id === row.id));
  const arm = right.filter((row) => left.some((other) => other.id === row.id));
  if (!left.length) return null;
  const { diff, ci95, p } = pairedClusterPermutation(left, arm, { iterations: 10_000, seed: 7 });
  const mean = (list) => list.reduce((total, row) => total + row.value, 0) / list.length;
  return {
    metric,
    n: left.length,
    baseMean: round(mean(left), 4),
    armMean: round(mean(arm), 4),
    models: [
      { model: DMT_MODELS.answer, estimate: round(diff * 100), ciLow: round(ci95[0] * 100), ciHigh: round(ci95[1] * 100), p: round(p, 4) },
    ],
  };
}

/**
 * The verdict of one stage from its removal's paired changes (positive: removing it is better). `rows` are this read's
 * W1-W3 and lifecycle rows, `mtRows` gate M-T's.
 * - A stage gate M-T switched off whose removal is worse here (CI entirely below 0) goes to the owner; otherwise it stays off.
 * - A stage gate M-T kept is off only if its removal is non-inferior on every row, gate M-T's included. If every row that
 *   was read is non-inferior but one was never read, the owner decides; absence alone never switches a stage.
 * - A kept stage whose removal is better on an agent-work row (CI entirely above 0) goes to the owner: the stage harms work.
 */
export function deferredDisposition({ mtDefault, rows, mtRows = {} }) {
  const read = Object.entries(rows).filter(([, entry]) => models(entry).length);
  const missing = [
    ...Object.entries(rows)
      .filter(([, entry]) => !models(entry).length)
      .map(([name]) => name),
    ...Object.entries(mtRows)
      .filter(([, entry]) => !models(entry).length)
      .map(([name]) => `M-T ${name}`),
  ];
  const worse = read.filter(([, entry]) => models(entry).some((model) => model.ciHigh < 0)).map(([name]) => name);
  const better = read.filter(([, entry]) => models(entry).some((model) => model.ciLow > 0)).map(([name]) => name);
  if (mtDefault === "off") {
    if (worse.length) return { default: "owner", reason: `gate M-T switched it off, and removing it is worse on ${worse.join(", ")}` };
    return {
      default: "off",
      reason: missing.length ? `not shown worse; not read: ${missing.join(", ")}` : "removing it is not worse on agent work",
    };
  }
  if (!read.length) return { default: "keep", reason: "no agent-work row was read" };
  const notShown = [
    ...read,
    ...Object.entries(mtRows)
      .filter(([, entry]) => models(entry).length)
      .map(([name, entry]) => [`M-T ${name}`, entry]),
  ]
    .filter(([, entry]) => models(entry).some((model) => model.ciLow < -MARGIN))
    .map(([name]) => name);
  if (better.length)
    return {
      default: "owner",
      reason: `removing it is better on ${better.join(", ")}${worse.length ? ` and worse on ${worse.join(", ")}` : ""}`,
    };
  if (worse.length) return { default: "keep", reason: `removing it is worse on ${worse.join(", ")}` };
  if (notShown.length) return { default: "keep", reason: `removal is not shown non-inferior on ${notShown.join(", ")}` };
  if (missing.length) return { default: "owner", reason: `non-inferior on every row read; not read: ${missing.join(", ")}` };
  return { default: "off", reason: "removing it is non-inferior on every row" };
}

export async function buildDmtEvidence({ root = ".", phase = "gate", reports, mtEvidence } = {}) {
  assertPhase(phase);
  const all = reports ?? (await loadM3Reports(join(root, DMT_RUNS), `${DMT_OUTPUT_PREFIX[phase]}-`));
  const mt = mtEvidence ?? (await readJson(join(root, "docs/_evidence/memory-bench/memory-model/M-T/evidence.json")));
  const get = (suite, arm) => all.get(dmtJobId(suite, arm, phase));
  const work = (arm) => {
    const [left, right] = [get("work-outcome", DMT_COMPARATOR), get("work-outcome", arm)];
    if (!completed(left) || !completed(right)) return null;
    return Object.fromEntries(
      ["W1", "W2", "W3", "W6", "D"].map((metric) => [
        metric,
        m3WorkPair(workRows(left, DMT_COMPARATOR), workRows(right, arm), metric, comparePaired, {
          pair: `work-outcome.${arm}:${DMT_COMPARATOR}`,
          baseRoutes: reportRoutes(left),
          armRoutes: reportRoutes(right),
        }),
      ]),
    );
  };
  const lifecycle = (arm) =>
    lifecyclePair(get("multi-session-lifecycle", DMT_COMPARATOR), get("multi-session-lifecycle", arm), (seed) => seed.verifiedShare, "R1");
  const arms = phase === "smoke" ? DMT_SMOKE_ARMS : DMT_ARMS;
  const pairOf = (arm) => {
    const pairs = work(arm);
    return { "work-outcome": pairs, "lifecycle.R1": lifecycle(arm) };
  };
  const leaveOneOut = {};
  for (const arm of DMT_LEAVE_ONE_OUTS.filter((id) => arms.includes(id))) {
    const { "work-outcome": pairs, "lifecycle.R1": r1 } = pairOf(arm);
    const prior = mt.beside?.leaveOneOut?.[arm];
    const rows = { "work-outcome.W1": pairs?.W1, "work-outcome.W2": pairs?.W2, "work-outcome.W3": pairs?.W3, "lifecycle.R1": r1 };
    leaveOneOut[arm] = {
      stage: MT_LEAVE_ONE_OUTS[arm] ?? null,
      rows,
      beside: { W6: pairs?.W6 ?? null, D: pairs?.D ?? null },
      mtRows: prior?.rows ?? {},
      disposition: deferredDisposition({ mtDefault: prior?.disposition?.default ?? "keep", rows, mtRows: prior?.rows ?? {} }),
    };
  }
  const summaryOf = (arm) => {
    const report = get("multi-session-lifecycle", arm);
    if (!completed(report)) return null;
    const s = report.summary;
    return {
      seeds: s.seeds,
      semanticWrites: s.semanticWrites,
      verifiedShare: s.verifiedShare,
      verifiedByKind: s.verifiedByKind,
      verifiedByChannel: s.verifiedByChannel ?? null,
      byChannel: s.byChannel,
      probation: s.probation,
      rejections: s.rejections,
      supersessions: s.supersessions,
      cueTokenShare: s.rehearsal?.cueTokenShare ?? null,
      snapshots: report.seeds.map((seed) => ({ seed: seed.seed, snapshot: seed.snapshot })),
    };
  };
  const cost = Object.fromEntries(
    arms.map((arm) => [
      arm,
      Object.fromEntries(
        DMT_SUITES.map((suite) => {
          const report = get(suite, arm);
          if (!completed(report)) return [suite, null];
          const { inputTokens, cacheReadTokens, outputTokens, usageComplete, byRoute } = report;
          return [
            suite,
            {
              inputTokens,
              cacheReadTokens,
              outputTokens,
              usageComplete,
              byRoute,
              usdArm: round(reportUsd(report).arm),
              usdJudges: round(reportUsd(report).judges),
              ...(suite === "work-outcome" ? { perSuccess: tokensPerSuccess({ ...report, ...armTokens(report).arm }, arm) } : {}),
            },
          ];
        }),
      ),
    ]),
  );
  const jobs = Object.fromEntries(
    arms.flatMap((arm) => DMT_SUITES.map((suite) => [dmtJobId(suite, arm, phase), get(suite, arm)?.status ?? "not-run"])),
  );
  return {
    kind: "223-deferred-mt-evidence",
    schemaVersion: 1,
    phase,
    partition: "dev",
    memoryModelCriteriaHash: memoryModelManifestPin({ gate: "M-T" }).memoryModelCriteriaHash,
    revision: DMT_REVISION,
    productHashes: [...new Set([...all.values()].filter(completed).map((report) => report.productHash))],
    models: DMT_MODELS,
    comparator: DMT_COMPARATOR,
    nonInferiorPoints: MARGIN,
    orientation: "points, arm minus full-r, positive is better for the arm; for a leave-one-out, positive means removing the stage helps",
    complete: Object.values(jobs).every((status) => status === "completed"),
    leaveOneOut,
    pairs: Object.fromEntries(["full-r-noprobation", "full-r-tiered"].filter((arm) => arms.includes(arm)).map((arm) => [arm, pairOf(arm)])),
    lifecycle: Object.fromEntries(arms.map((arm) => [arm, summaryOf(arm)])),
    cost,
    spendUsd: round(dmtSpend(root).usd),
    jobs,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const phase = argv.includes("--smoke") ? "smoke" : "gate";
  if (argv.some((arg) => !["--evidence", "--spend", "--smoke"].includes(arg)) || !argv.some((arg) => arg !== "--smoke")) {
    console.error("DeferredMTArguments: --evidence [--smoke] | --spend");
    process.exitCode = 1;
  } else if (argv.includes("--spend")) console.log(JSON.stringify(dmtSpend(), null, 2));
  else {
    const evidence = await buildDmtEvidence({ phase });
    const path = phase === "smoke" ? DMT_EVIDENCE_FILE.replace(".json", "-smoke.json") : DMT_EVIDENCE_FILE;
    await writeAtomic(path, evidence);
    console.log(
      JSON.stringify(
        {
          path,
          complete: evidence.complete,
          spendUsd: evidence.spendUsd,
          dispositions: Object.fromEntries(Object.entries(evidence.leaveOneOut).map(([arm, row]) => [arm, row.disposition])),
        },
        null,
        2,
      ),
    );
  }
}
