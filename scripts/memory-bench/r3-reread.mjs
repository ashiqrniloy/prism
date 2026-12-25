#!/usr/bin/env bun
/**
 * Plan 222 Task 2.1: row R3 (claim support of Rehearsal's LTM writes, memory-model-criteria.json) re-read once on the
 * claim panel plan 222 Task 2 calibrated (`audit/claim-calibration.json`, kappa >= 0.8). One `full-r` work-outcome job
 * on gate M-3's seven development personas, measured as plan 219.2 Task 19 fixed it: each Rehearsal write is judged
 * against the STM records it cites, a claim whose panel lost quorum is re-judged once, then reported apart.
 *
 * Owner decisions (2026-12-21, `task2_1` in docs/_evidence/memory-bench/222/gates/owner-gate-k1.json):
 * - one route, `opencode-go/deepseek-v4.1-flash` (answer, simulator, STM and Rehearsal workers);
 * - the calibrated panel (Claude Sonnet 5.5 and Amazon Ergo 1.0);
 * - inside gate K-1's $75 cash cap, a $5 share.
 *
 *   bun scripts/memory-bench/r3-reread.mjs --manifest
 *   timeout 14400 bun scripts/memory-bench/campaign.mjs --plan 222 --gate R3 --partition dev
 *   bun scripts/memory-bench/r3-reread.mjs --evidence
 *
 * The run goes through `campaign.mjs` (journal, quota windows, persona checkpoints) and `work-outcome/live.mjs`.
 * Evidence is ids, counts, scores and hashes; claim and record text stay in the run's memory.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, memoryProductHash } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import { MEMORY_MODEL_CRITERIA, verifyMemoryModelCriteria } from "./robustness.mjs";

export const R3_PLAN = "222";
export const R3_TASK = "2.1";
export const R3_ROW = "R3";
export const R3_EVIDENCE = "docs/_evidence/memory-bench/222";
export const R3_GATE = `${R3_EVIDENCE}/gates/owner-gate-k1.json`;
export const R3_CALIBRATION = `${R3_EVIDENCE}/audit/claim-calibration.json`;
export const R3_RUNS = `${R3_EVIDENCE}/r3/runs`;
export const R3_MANIFEST = `${R3_EVIDENCE}/r3/manifest.json`;
export const R3_EVIDENCE_FILE = `${R3_EVIDENCE}/r3/r3-reread.json`;
export const R3_CACHE = ".cache/memory-bench/222/r3";
export const R3_OUTPUT_PREFIX = "run-222-r3";
/** The owner's route (2026-12-21): one model for every role but the panel. */
export const R3_ROUTE = "opencode-go/deepseek-v4.1-flash";
/** Gate M-3's seven development personas (its `work-outcome.full-r` report); the dev partition has grown since. */
export const R3_PERSONAS = Object.freeze(["wc6", "wc10", "wc1", "wc4", "wa5", "wa3", "wa7"]);
export const R3_CAPS = Object.freeze({ maxInputTokens: 30_000_000, wallTimeCapHours: 6, concurrency: 2, judgeCalls: 600 });
export const R3_CEILING = 40_000_000;
/** Gate K-1's budget: this task's share of its cash cap (USD). */
export const R3_CASH_SHARE_USD = 5;
/**
 * Plan 222 Task 2.1 rerun (owner, 2026-12-21, after the miss-investigation fixes): 40 dev personas (23 coding + 17
 * assistant, in the frozen seed order of `work-outcome-{coding,assistant}.json`, starting with gate M-3's seven).
 * W5's `maxClaimsPerArm` (200) caps the sample; `judgeCalls: 600` covers 3 attempts per claim.
 */
export const R3_RERUN_PERSONAS = Object.freeze([
  "wc6",
  "wc10",
  "wc1",
  "wc4",
  "wc37",
  "wc27",
  "wc36",
  "wc31",
  "wc35",
  "wc16",
  "wc24",
  "wc44",
  "wc17",
  "wc15",
  "wc47",
  "wc39",
  "wc25",
  "wc18",
  "wc21",
  "wc34",
  "wc13",
  "wc46",
  "wc23",
  "wa5",
  "wa3",
  "wa7",
  "wa18",
  "wa9",
  "wa33",
  "wa19",
  "wa15",
  "wa23",
  "wa34",
  "wa17",
  "wa22",
  "wa26",
  "wa28",
  "wa35",
  "wa12",
  "wa16",
]);
export const R3_RERUN_CAPS = Object.freeze({ maxInputTokens: 30_000_000, wallTimeCapHours: 12, concurrency: 4, judgeCalls: 600 });
export const R3_RERUN_CASH_SHARE_USD = 15;
export const R3_RERUN_RUNS = `${R3_EVIDENCE}/r3/runs-rerun`;
export const R3_RERUN_MANIFEST = `${R3_EVIDENCE}/r3/manifest-rerun.json`;
export const R3_RERUN_EVIDENCE_FILE = `${R3_EVIDENCE}/r3/r3-reread-rerun.json`;
export const R3_RERUN_CACHE = ".cache/memory-bench/222/r3-rerun";
export const R3_RERUN_OUTPUT_PREFIX = "run-222-r3-rerun";

export function r3Phase(rerun = false) {
  if (rerun) {
    return {
      gateKey: "task2_1_rerun",
      manifestPath: R3_RERUN_MANIFEST,
      runsDir: R3_RERUN_RUNS,
      evidencePath: R3_RERUN_EVIDENCE_FILE,
      cacheDir: R3_RERUN_CACHE,
      outputPrefix: R3_RERUN_OUTPUT_PREFIX,
      route: "222-r3-rerun",
      jobId: "222-r3-rerun.dsf.work-outcome.full-r",
      family: "222-r3-rerun.dsf.work-outcome",
      personas: R3_RERUN_PERSONAS,
      caps: R3_RERUN_CAPS,
      cashShareUsd: R3_RERUN_CASH_SHARE_USD,
      measurement:
        "plan 219.2 Task 19 + plan 222 Task 2.1 fixes: each Rehearsal write's claim is judged against the STM records and offered LTM notes it cites; a claim whose panel lost quorum is re-judged up to twice, then reported apart (unresolved), outside the supported share",
    };
  }
  return {
    gateKey: "task2_1",
    manifestPath: R3_MANIFEST,
    runsDir: R3_RUNS,
    evidencePath: R3_EVIDENCE_FILE,
    cacheDir: R3_CACHE,
    outputPrefix: R3_OUTPUT_PREFIX,
    route: "222-r3",
    jobId: "222-r3.dsf.work-outcome.full-r",
    family: "222-r3.dsf.work-outcome",
    personas: R3_PERSONAS,
    caps: R3_CAPS,
    cashShareUsd: R3_CASH_SHARE_USD,
    measurement:
      "plan 219.2 Task 19: each Rehearsal write's claim is judged against the STM records it cites; a claim whose panel lost quorum is re-judged once, then reported apart (unresolved), outside the supported share",
  };
}
/** Claude Sonnet 5.5's list price (USD per MTok), gate K-1's record; Ergo is read from the Bedrock bill. */
const SONNET_PRICE = Object.freeze({ input: 2, output: 10, cacheRead: 0.2 });
export const R3_HARNESS_PATHS = Object.freeze([
  "scripts/memory-bench/r3-reread.mjs",
  "scripts/memory-bench/work-outcome/run.mjs",
  "scripts/memory-bench/work-outcome/live.mjs",
  "scripts/memory-bench/work-outcome/argv.mjs",
  "scripts/memory-bench/work-outcome/memory-arms.mjs",
  "scripts/memory-bench/work-outcome/metrics.mjs",
  "scripts/memory-bench/work-outcome/personas.mjs",
  "scripts/memory-bench/ontology-audit.mjs",
  "scripts/memory-bench/campaign.mjs",
  "scripts/memory-bench/journal.mjs",
  "scripts/memory-bench/quota.mjs",
  "scripts/memory-bench/usage.mjs",
  "scripts/wire-proxy.mjs",
  "scripts/memory-bench/run.mjs",
]);

async function writeAtomic(path, value) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

const readJson = (root, path) => (existsSync(join(root, path)) ? JSON.parse(readFileSync(join(root, path), "utf8")) : null);

/**
 * The calibrated panel: plan 222 Task 2's record, read only if it passed its threshold (R3's
 * `requiresPanelCalibrated`). Any other panel is refused, so R3 never reads an uncalibrated one.
 */
export function calibratedPanel(record) {
  if (record?.kind !== "claim-calibration-v1" || String(record.plan) !== R3_PLAN)
    throw new Error("R3Panel: no plan 222 claim-calibration record");
  const kappa = record.calibration?.kappaSupportedVsNot;
  if (record.passesThreshold !== true || !Number.isFinite(kappa) || kappa < record.threshold)
    throw new Error(`R3Panel: the panel is not calibrated (kappa ${kappa ?? "missing"} against ${record.threshold ?? "no threshold"})`);
  const judges = (record.panel ?? []).map((judge) => judge.ref);
  if (judges.length < 2) throw new Error("R3Panel: the calibrated panel names fewer than two judges");
  return { judges, kappa, labelsSha256: record.labelsSha256, templateVersion: record.templateVersion };
}

/** R3 reads only a report judged by exactly the calibrated panel. */
export function assertCalibratedJudges(reportJudges, panel) {
  const got = [...(reportJudges ?? [])].sort();
  const want = [...panel.judges].sort();
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(`R3Panel: the run was judged by ${got.join(", ") || "nobody"}, not the calibrated panel (${want.join(", ")})`);
  return true;
}

export function r3Job(panel, { rerun = false } = {}) {
  const phase = r3Phase(rerun);
  return {
    id: phase.jobId,
    family: phase.family,
    role: "full-r",
    arm: "full-r",
    model_key: "dsf",
    suite: "work-outcome",
    subset: "dev",
    gate: R3_ROW,
    provider: "opencode-go",
    model: R3_ROUTE.slice("opencode-go/".length),
    kind: "work-outcome",
    config: "full-r",
    simulator: R3_ROUTE,
    worker: R3_ROUTE,
    judges: panel.judges.join(","),
    personaIds: [...phase.personas],
    concurrency: phase.caps.concurrency,
    judgeCalls: phase.caps.judgeCalls,
    maxInputTokens: phase.caps.maxInputTokens,
    wallTimeCapHours: phase.caps.wallTimeCapHours,
  };
}

export function r3ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildR3Manifest({ root = ".", rerun = false } = {}) {
  const phase = r3Phase(rerun);
  const panel = calibratedPanel(readJson(root, R3_CALIBRATION));
  const row = MEMORY_MODEL_CRITERIA.rows[R3_ROW];
  const manifest = {
    kind: "222-r3-manifest",
    schemaVersion: 1,
    plan: R3_PLAN,
    task: R3_TASK,
    row: R3_ROW,
    partition: "dev",
    status: "proposal",
    executable: false,
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    rowTests: row.tests,
    productHash: await memoryProductHash(root),
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessHash: await fileFingerprint([...R3_HARNESS_PATHS], root),
    harnessPaths: [...R3_HARNESS_PATHS],
    panel: { judges: panel.judges, kappa: panel.kappa, labelsSha256: panel.labelsSha256, record: R3_CALIBRATION },
    provider: "opencode-go",
    model: "222-r3-panel",
    ceiling: R3_CEILING,
    cashShareUsd: phase.cashShareUsd,
    journalPath: `${phase.cacheDir}/journal.json`,
    summaryPath: `${phase.runsDir}/execution-run.json`,
    models: { answer: R3_ROUTE, simulator: R3_ROUTE, worker: R3_ROUTE, rehearsal: R3_ROUTE, judges: panel.judges },
    caps: { ...phase.caps, journalCeiling: R3_CEILING },
    personas: [...phase.personas],
    measurement: phase.measurement,
    results: [],
    jobs: [r3Job(panel, { rerun })],
  };
  manifest.manifestHash = r3ManifestHash(manifest);
  return manifest;
}

export async function writeR3Manifest({ root = ".", rerun = false } = {}) {
  const phase = r3Phase(rerun);
  const manifest = await buildR3Manifest({ root, rerun });
  await writeAtomic(join(root, phase.manifestPath), { generatedAt: new Date().toISOString(), ...manifest });
  return manifest;
}

/** The owner's approval of exactly this manifest (gate K-1's `task2_1` or `task2_1_rerun`). Pure: checks, never writes. */
export function assertR3Gate(gate, manifest, { rerun = false } = {}) {
  const phase = r3Phase(rerun);
  const refuse = (reason) => {
    throw new Error(`R3Gate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== R3_PLAN || gate.gate !== "K-1")
    refuse("the record is not plan 222 gate K-1");
  const approval = gate[phase.gateKey];
  if (approval?.approved !== true || approval.approvedBy !== "owner") refuse("Task 2.1 is not approved by the owner");
  if (approval.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = [approval.models?.route, ...(approval.models?.judges ?? [])];
  if (named.some((ref) => typeof ref !== "string")) refuse("the approval names no route or panel");
  if (approval.models.route !== R3_ROUTE) refuse(`the approved route is ${approval.models.route}, not ${R3_ROUTE}`);
  if (JSON.stringify([...approval.models.judges].sort()) !== JSON.stringify([...manifest.panel.judges].sort()))
    refuse("the approved panel is not the calibrated one");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  return gate;
}

export async function buildExecutableR3Manifest({ root = ".", gateRecord, rerun = false } = {}) {
  const phase = r3Phase(rerun);
  const manifest = await buildR3Manifest({ root, rerun });
  const gate = assertR3Gate(gateRecord ?? readJson(root, R3_GATE), manifest, { rerun });
  return {
    ...manifest,
    route: phase.route,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: manifest.jobs }),
    executionManifestPath: `${phase.runsDir}/execution-manifest.json`,
    outputPrefix: phase.outputPrefix,
    status: "approved",
    executable: true,
    gate: { path: R3_GATE, manifestHash: gate[phase.gateKey].manifestHash, approvedAt: gate[phase.gateKey].approvedAt },
  };
}

/** Every ref the job names is the owner's route or the calibrated panel. */
export function preflightR3(manifest) {
  const allowed = new Set([R3_ROUTE, ...manifest.panel.judges]);
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) => [`${job.provider}/${job.model}`, job.simulator, job.worker, ...job.judges.split(",")].filter(Boolean)),
    ),
  ].sort();
  const foreign = refs.filter((ref) => !allowed.has(ref));
  if (foreign.length) throw new Error(`R3Preflight: ${foreign.join(", ")} is neither the R3 route nor the calibrated panel`);
  return { kind: "222-r3-preflight", checkedAt: new Date().toISOString(), refs };
}

// --- evidence -------------------------------------------------------------------------------------------------------

const wilsonLow = (k, n, z = 1.959964) => {
  if (!n) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
};

/**
 * R3's reading from one completed run report: the supported share over judged claims, its Wilson bound, and the
 * test's verdict, only on the calibrated panel. Counts only.
 */
export function r3Reading(run, panel) {
  if (run?.status !== "completed") throw new Error(`R3Evidence: the run is ${run?.status ?? "missing"}, not completed`);
  assertCalibratedJudges(run.report?.judges, panel);
  const audit = run.report?.rehearsalClaims?.["full-r"];
  if (!audit) throw new Error("R3Evidence: the run carries no full-r Rehearsal claims");
  const test = MEMORY_MODEL_CRITERIA.rows[R3_ROW].tests.find((item) => item.id === "supported");
  const supported = audit.labels?.supported ?? 0;
  const value = audit.judged ? supported / audit.judged : null;
  return {
    value,
    wilsonLow95: wilsonLow(supported, audit.judged),
    sampled: audit.sampled,
    judged: audit.judged,
    unresolved: audit.unresolved ?? 0,
    uncited: audit.uncited ?? 0,
    labels: audit.labels ?? null,
    test: { id: test.id, kind: test.kind, value: test.value },
    pass: value === null ? null : value >= test.value,
    panelCalibrated: true,
    // Plan 222 Task 2.1 (miss investigation): where the support was lost, and why judges gave no verdict. Ids and codes.
    ...(audit.byType ? { byType: audit.byType } : {}),
    ...(audit.judgeFailures ? { judgeFailures: audit.judgeFailures } : {}),
    ...(audit.citedNotes !== undefined ? { citedNotes: audit.citedNotes } : {}),
    ...(audit.droppedCites !== undefined ? { droppedCites: audit.droppedCites } : {}),
    ...(audit.claims ? { claims: audit.claims } : {}),
  };
}

/**
 * The run's cost: the OpenCode Go plan's tokens per route, and the panel's tokens. The panel's usage has no per-judge
 * split, so its USD is an upper bound with every judge token at Sonnet's list price (Ergo is billed on Bedrock).
 */
export function r3Cost(run) {
  const judges = run.byRoute?.judges ?? run.judgeUsage ?? {};
  const input = judges.inputTokens ?? 0;
  const cached = judges.cacheReadTokens ?? 0;
  const panelUsdUpperBound =
    (input - cached) * (SONNET_PRICE.input / 1e6) +
    cached * (SONNET_PRICE.cacheRead / 1e6) +
    (judges.outputTokens ?? 0) * (SONNET_PRICE.output / 1e6);
  return {
    answer: run.byRoute?.answer ?? null,
    simulator: run.byRoute?.simulator ?? null,
    judges,
    panelUsdUpperBound: Math.round(panelUsdUpperBound * 1000) / 1000,
    note: "deepseek-v4.1-flash rides the OpenCode Go plan; the panel bound prices every judge token as Claude Sonnet 5.5",
  };
}

export async function buildR3Evidence({ root = ".", rerun = false } = {}) {
  const phase = r3Phase(rerun);
  const panel = calibratedPanel(readJson(root, R3_CALIBRATION));
  const dir = join(root, phase.runsDir);
  const runs = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.startsWith(`${phase.outputPrefix}-`) && name.endsWith(".json"))
        .map((name) => ({ name, run: JSON.parse(readFileSync(join(dir, name), "utf8")) }))
        .filter(({ run }) => run.status === "completed")
    : [];
  if (runs.length !== 1) throw new Error(`R3Evidence: expected one completed run, found ${runs.length}`);
  const [{ name, run }] = runs;
  return {
    kind: "222-r3-reread",
    plan: R3_PLAN,
    task: R3_TASK,
    row: R3_ROW,
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    productHash: run.productHash,
    protocol: run.protocol,
    run: `${phase.runsDir}/${name}`,
    route: R3_ROUTE,
    panel: { judges: panel.judges, kappa: panel.kappa, record: R3_CALIBRATION },
    personas: run.report.personas.map((persona) => persona.id).sort(),
    reading: r3Reading(run, panel),
    cost: r3Cost(run),
  };
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const rerun = argv.includes("--rerun");
    const rest = argv.filter((arg) => arg !== "--rerun");
    if (rest.length !== 1 || !["--manifest", "--evidence"].includes(rest[0]))
      throw new Error("R3Arguments: --manifest | --evidence [--rerun]");
    const phase = r3Phase(rerun);
    if (rest[0] === "--manifest") {
      const manifest = await writeR3Manifest({ rerun });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} job; ${phase.manifestPath}`);
    } else {
      const evidence = await buildR3Evidence({ rerun });
      await writeAtomic(phase.evidencePath, { generatedAt: new Date().toISOString(), ...evidence });
      console.log(JSON.stringify(evidence.reading));
    }
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
