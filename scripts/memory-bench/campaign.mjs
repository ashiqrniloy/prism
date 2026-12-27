#!/usr/bin/env bun
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { historicalVariants } from "./ablations.mjs";
import {
  ACCEPTANCE_1888_EVIDENCE,
  ACCEPTANCE_1888_JOURNAL,
  ACCEPTANCE_1888_LOGS,
  ACCEPTANCE_1888_MANIFEST,
  ACCEPTANCE_1888_SUMMARY,
  ACCEPTANCE_1889_EVIDENCE,
  ACCEPTANCE_1889_FULL_REPORT,
  ACCEPTANCE_1889_JOURNAL,
  ACCEPTANCE_1889_LOGS,
  ACCEPTANCE_1889_MANIFEST,
  ACCEPTANCE_1889_PROBE_JOURNAL,
  ACCEPTANCE_1889_PROBE_MANIFEST,
  ACCEPTANCE_1889_PROBE_REPORT,
  ACCEPTANCE_1889_SCREEN_EVIDENCE,
  ACCEPTANCE_1889_SCREEN_JOURNAL,
  ACCEPTANCE_1889_SCREEN_MANIFEST,
  ACCEPTANCE_1889_SCREEN_SUMMARY,
  ACCEPTANCE_1889_SCREEN_VERDICT,
  ACCEPTANCE_1889_SUMMARY,
  ACCEPTANCE_18810_ACCEPTANCE_EVIDENCE,
  ACCEPTANCE_18810_JOURNAL,
  ACCEPTANCE_18810_LOGS,
  ACCEPTANCE_18810_MANIFEST,
  ACCEPTANCE_18810_SUMMARY,
  ACCEPTANCE_EVIDENCE,
  ACCEPTANCE_JOURNAL,
  ACCEPTANCE_MANIFEST,
  ACCEPTANCE_SUMMARY,
  assertAcceptance1888Manifest,
  assertAcceptance1889Manifest,
  assertAcceptance1889ProbeManifest,
  assertAcceptance1889ScreenManifest,
  assertAcceptance18810Manifest,
  assertAcceptanceManifest,
  assertJobDependencies,
  assertScreenAManifest,
  assertScreenProfile,
  buildAcceptance1888Manifest,
  buildAcceptance1889Manifest,
  buildAcceptance1889ProbeManifest,
  buildAcceptance1889ScreenManifest,
  buildAcceptance18810Manifest,
  buildAcceptanceManifest,
  buildScreenAManifest,
  chooseConcurrency,
  frozenProduct,
  fullReferenceReuse1889,
  HARNESS_PATHS,
  heldout1888,
  memoryProductHash,
  PREFIX_PRODUCT_PATHS,
  PREFIX_WORKTREE,
  prefixArmAudit,
  SCREEN_1889_ARM_IDS,
  SCREEN_A_ARM_IDS,
  SCREEN_A_CEILING,
  SCREEN_A_EVIDENCE,
  SCREEN_A_JOURNAL,
  SCREEN_A_LOGS,
  SCREEN_A_MANIFEST,
  SCREEN_A_SUMMARY,
  SCREEN_A_VERDICT,
  screenAVerdict,
  screenVerdict,
  sourceFingerprint,
  stageASelection,
  WRITE_SIDE_CACHE,
  WRITE_SIDE_PATHS,
  writeSideCacheDir,
} from "./acceptance.mjs";
import {
  assertBaselineContinuation,
  assertBaselineReadiness,
  assertCacheStabilityPin,
  ontologyManifestPins,
  recordBaselineQuota,
  writeReadiness,
} from "./audit/readiness.mjs";
import { rateLimitDisposition } from "./audit/zero-score.mjs";
import { BASELINE_EVIDENCE, BASELINE_JOURNAL, BASELINE_LOGS, BASELINE_SUMMARY } from "./baseline.mjs";
import {
  abandonUnfinished,
  acquireCampaignLock,
  attemptCharge,
  availableTokens,
  campaignLockPath,
  journalSpend,
  latestAttempt,
  MAX_ATTEMPTS_PER_JOB,
  openJournal,
  reconcileAttempt,
  releaseCampaignLock,
  reserveAttempt,
  saveJournal,
} from "./journal.mjs";
import { preflightLocomoF1 } from "./judge.mjs";
import { isQuotaText, QUOTA_FAILURE } from "./quota.mjs";
import { robustnessCriteriaHash } from "./robustness.mjs";
import { assertComparableServedDeployments } from "./served-model.mjs";
import subsets from "./subsets.json" with { type: "json" };
import { TASK5_EVIDENCE, TASK5_JOURNAL, writeTask5ComparisonManifest, writeTask5ScreenManifest } from "./task5-comparison.mjs";
import {
  buildTask5CampaignManifest,
  postflightTask5,
  preflightTask5,
  TASK5_LOGS,
  TASK5_SMOKE_JOURNAL,
  TASK5_SMOKE_SUMMARY,
  TASK5_SUMMARY,
} from "./task5-execute.mjs";
import { reportUsage } from "./usage.mjs";
import { variantProvenance } from "./variants.mjs";
import { screen209WorkArgv as workOutcomeArgv } from "./work-outcome/argv.mjs";

const evidence = "docs/_evidence/memory-bench/task6";
const logs = ".cache/memory-bench/task6-resume";
const ACCEPTANCE_LOGS = ".cache/memory-bench/188.7";

/**
 * A closed subscription window is not an arm failure: the gateway says the plan is spent and will
 * reopen. The campaign pauses and re-runs the cell afterwards, and the attempt does not count
 * against the job's attempt budget.
 */
export function quotaWindowFailure(report) {
  if (!report || report.status === "completed") return false;
  return report.failure?.name === QUOTA_FAILURE.name || isQuotaText(failureText(report));
}

/** Every message a failed report carries, in the order a provider put it. */
function failureText(report) {
  return [
    report?.failure?.message,
    report?.failure?.cause?.message,
    ...(report?.errors ?? []).map((error) => error?.cause?.message ?? error?.message),
  ]
    .filter(Boolean)
    .join("\n");
}

/** The HTTP status a failed report carries; provider errors are wrapped with `...:<status>`. */
export function failureHttpStatus(report) {
  const text = String(report?.failure?.code ?? report?.failure?.cause?.code ?? "");
  const match = text.match(/\b(4\d{2}|5\d{2})\b/);
  return match ? Number(match[1]) : null;
}

/**
 * Plan 202 Task 5.4.3: the free-model daily cap (`free-models-per-day*`) is an account budget that
 * reopens, not an arm failure. It is classified with the same `rateLimitDisposition` the diagnostic
 * harness uses, so there is one 429 classifier in the tree.
 */
export function dailyFreeQuotaFailure(report) {
  if (!report || report.status === "completed" || report.status === "token-ceiling") return null;
  const status = failureHttpStatus(report);
  if (status === null) return null;
  return rateLimitDisposition(status, failureText(report)) === "stop" ? { status, body: failureText(report) } : null;
}

/** When the daily free quota reopens: the next UTC midnight, or an owner-set reset hour. */
export function nextDailyReset(now = new Date()) {
  const hour = Number(process.env.PRISM_MEMORY_BENCH_DAILY_RESET_HOUR_UTC ?? "0");
  const at = new Date(now);
  at.setUTCHours(Number.isFinite(hour) ? hour : 0, 0, 0, 0);
  if (at <= now) at.setUTCDate(at.getUTCDate() + 1);
  return at;
}

/** Attempts that spent no arm budget: a spent quota window, a spent daily cap, or a transient provider fault. */
export function isBudgetQuotaCause(cause) {
  return cause === "quota-window" || cause === "quota-daily" || cause === "transient";
}

/**
 * A provider or transport fault that says nothing about the arm (plan 208 Task 5, 2026-11-04): an hourly 429, a 5xx,
 * a dropped socket, a gateway timeout, or a gateway 400 that names its upstream. The campaign waits a cooldown and
 * re-runs the job from its checkpoint; the attempt does not count against the job's attempt budget.
 */
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_TEXT =
  /ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|EPIPE|ENOTFOUND|socket hang up|fetch failed|connection was closed|timed out|TimeoutError|overloaded|rate.?limit|MemoryBenchWorkerTimeout/i;
export function transientFailure(report) {
  if (!report || report.status === "completed" || report.status === "token-ceiling") return false;
  if (permanentFailure(report) || dailyFreeQuotaFailure(report)) return false;
  const status = failureHttpStatus(report);
  const text = failureText(report);
  // An upstream content filter that fires on some attempts and not others (Command Code's Qwen route, plan 208 Task 5,
  // 2026-11-04: the same question passed on both reruns) is not a deterministic refusal of the input.
  if (/DataInspectionFailed|may contain inappropriate content/i.test(text)) return true;
  if (status !== null && TRANSIENT_STATUSES.has(status)) return true;
  // A 400 the gateway attributes to the request itself (`invalid_request_error`, a validation message, a failure the
  // provider classed `permanent`) fails the same way on every re-run, so it is never transient.
  if (status === 400 && /invalid_request_error|invalid_value|Validation:|"failureClass":"permanent"/i.test(text)) return false;
  if (status === 400 && /Provider returned error|upstream (request failed|error|validation error)/i.test(text)) return true;
  return TRANSIENT_TEXT.test(text);
}

/** Cooldown before the n-th transient re-run of one job (1-based), and how many re-runs a job gets. */
export const TRANSIENT_COOLDOWN_MS = Object.freeze([300_000, 600_000, 1_200_000, 1_800_000]);
export function transientCooldownMs(count) {
  const override = Number(process.env.PRISM_MEMORY_BENCH_TRANSIENT_COOLDOWN_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  return TRANSIENT_COOLDOWN_MS[Math.min(Math.max(count, 1), TRANSIENT_COOLDOWN_MS.length) - 1];
}
export function transientRetryLimit() {
  const value = Number(process.env.PRISM_MEMORY_BENCH_TRANSIENT_RETRIES ?? 24);
  return Number.isSafeInteger(value) && value >= 0 ? value : 24;
}

/**
 * Plan 210 Task 5 (owner, 2026-11-07: "interruptions are expected; handle and retry them, with no impact other than
 * wall time"). On the C-1 campaign, a failed report that is not a classified permanent refusal is an interruption: the
 * job re-runs from its answer/judge checkpoints after a cooldown, and the attempt never counts against its budget.
 */
export const FREE_ROUTE_RETRY_LIMIT = 200;
/** The reports of a job's earlier attempts, oldest first (for the stall guard). */
async function priorReports(journal, jobId, currentAttemptId) {
  const rows = [];
  for (const attempt of journal.attempts.filter((item) => item.jobId === jobId && item.attemptId !== currentAttemptId)) {
    if (attempt.output && existsSync(attempt.output)) rows.push(JSON.parse(await readFile(attempt.output, "utf8")));
  }
  return rows;
}
export const SETUP_RETRIES = 3;
export function freeRouteInterruption(report) {
  if (!report || ["completed", "token-ceiling", "partial"].includes(report.status)) return false;
  return !permanentFailure(report) && !dailyFreeQuotaFailure(report) && !deterministicFailure(report);
}

/**
 * A harness or configuration fault fails the same way on every re-run (a package that refuses its config, a model
 * without a capability the arm needs, a refused ablation or variant): it stops the job instead of looping.
 */
const DETERMINISTIC_TEXT =
  /setup failed|does not declare the \w+ capability|MemoryBench(Arguments|Ablation|Variant|WriteSideMismatch|IngestUnsupported|Archive|Maintain)|MemoryValidationError|is not a function|Cannot find (module|package)|SyntaxError|ReferenceError|TypeError:/;
export function deterministicFailure(report) {
  if (!report || ["completed", "token-ceiling", "partial"].includes(report.status)) return null;
  return DETERMINISTIC_TEXT.test(failureText(report)) ? "deterministic-harness-or-config" : null;
}

/**
 * The stall guard: the last `window` attempts of a job all failed with the same failure text and the report never
 * gained a scored question. Free-route waits stay unbounded; a job that makes no progress at all does not.
 */
export const STALL_WINDOW = 6;
export function stalledJob(reports, window = STALL_WINDOW) {
  if (reports.length < window) return false;
  const last = reports.slice(-window);
  const text = new Set(last.map((report) => failureText(report)));
  const scored = new Set(last.map((report) => (report?.results ?? []).length));
  return text.size === 1 && scored.size === 1 && last.every((report) => report?.status !== "completed");
}
export function freeRouteRetryCause(attempt) {
  return attempt?.cause === "transient" || attempt?.cause === "quota-window" || attempt?.cause === "quota-daily";
}

/** Plan 210: on retrying routes an attempt abandoned by an interruption (host kill, owner stop) costs only wall time,
 * so it never counts toward `maxAttempts`; the supervisor's own run limit bounds a job that keeps killing its host. */
export function retryUncounted(spec, attempt) {
  return Boolean(spec.freeRouteRetries) && (freeRouteRetryCause(attempt) || attempt?.status === "abandoned");
}

const ROUTE_UNAVAILABLE_TEXT =
  /model_not_found|does not exist|unknown model|isn't included|is not included|not included in|no longer available|\bmodel\b[^\n]*(?:withdrawn|removed|unavailable|deprecated)/i;

/** A 4xx that names an input problem or a withdrawn route is deterministic: the same arm will be
 * refused again, so the campaign records it once and stops. `429` and transport errors stay retryable.
 */
export function permanentFailure(report) {
  if (!report || report.status === "completed" || report.status === "token-ceiling") return null;
  const allText = failureText(report);
  if (/context (length|window)|too many tokens|maximum context/i.test(allText)) return "context-exceeds-model";
  if (ROUTE_UNAVAILABLE_TEXT.test(allText)) return "model-unavailable";
  const message = String(report.failure?.message ?? "");
  if (/unsupported|invalid_request|not supported|does not support/i.test(message)) return "unsupported-by-provider";
  return null;
}

/** True when a provider reports that a model route disappeared or is not included in the subscription. */
export function routeUnavailableFailure(report) {
  return permanentFailure(report) === "model-unavailable";
}

/**
 * Plan 202 Task 4.15: informational `cacheStability` rows. A live cache probe written as
 * `cache-probe.<route>.json` beside a campaign's evidence is listed next to its verdict, never counted in it.
 */
export async function cacheProbeRows(evidence) {
  const names = (await readdir(evidence).catch(() => [])).filter((name) => /^cache-probe\..+\.json$/.test(name)).sort();
  return Promise.all(
    names.map(async (file) => {
      const probe = JSON.parse(await readFile(join(evidence, file), "utf8"));
      return {
        file,
        route: probe.route,
        status: probe.status,
        requests: probe.requests,
        requestsReadingCache: probe.requestsReadingCache,
        expectedBreakRequest: probe.expectedBreakRequest,
        breakReadsLess: probe.breakReadsLess,
        unexpectedMisses: probe.unexpectedMisses,
        informational: true,
      };
    }),
  );
}

/** Finished QA reports survive journal rollover. The child still validates the complete protocol. */
export async function checkpointReports(directory, stem, productHash) {
  const names = await readdir(directory);
  const candidates = [];
  for (const name of names) {
    const suffix = name.slice(stem.length);
    if (!name.startsWith(stem) || !/^(?:-\d+)?\.json$/.test(suffix)) continue;
    const path = resolve(directory, name);
    const report = JSON.parse(await readFile(path, "utf8"));
    if (report.status === "completed" && report.productHash === productHash && report.protocolHash && Array.isArray(report.results))
      candidates.push({ path, modified: (await stat(path)).mtimeMs });
  }
  return candidates.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path)).map(({ path }) => path);
}

/** A resumed report includes prior usage already charged to a previous held attempt/campaign. */
export function incrementalAttemptUsage(report, previousReport) {
  const usage = reportUsage(report);
  const prior = reportUsage(previousReport);
  const fullyMeasured =
    prior && report.resumedFrom?.newUsageComplete !== undefined
      ? report.resumedFrom.newUsageComplete === true
      : usage.usageComplete === true && (!prior || prior.usageComplete === true);
  const usageComplete = fullyMeasured && Number.isSafeInteger(usage.inputTokens) && (!prior || Number.isSafeInteger(prior.inputTokens));
  const result = { usageComplete };
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"]) {
    const value = usage[key] ?? 0;
    const previous = prior?.[key] ?? 0;
    if (usageComplete && (!Number.isSafeInteger(value) || !Number.isSafeInteger(previous) || previous < 0 || value < previous))
      throw new Error("Invalid cumulative usage in resumed report");
    result[key] = usageComplete ? value - previous : value;
  }
  // Plan 219.2 Task 22: incomplete usage the report bounds is charged at that bound, not the whole reservation.
  const accounted = report?.accountedInputTokens;
  const priorAccounted = previousReport ? (previousReport.accountedInputTokens ?? prior?.inputTokens ?? 0) : 0;
  if (!usageComplete && Number.isSafeInteger(accounted) && Number.isSafeInteger(priorAccounted) && accounted >= priorAccounted)
    result.accountedInputTokens = accounted - priorAccounted;
  return result;
}

/** Gate M-2 left with working memory (plan 218.4): selecting it is refused by name. */
export class GateM2Dropped extends Error {
  constructor() {
    super(
      "gate M-2 was dropped (plan 218.4): working memory was removed; its evidence under docs/_evidence/memory-bench/218 stays as written",
    );
    this.name = "GateM2Dropped";
  }
}
const gateM2Dropped = () => new GateM2Dropped();

/** Per-mode evidence, journal, manifest and gate rules. 188.8 reuses 188.7's journal machinery. */
/** The owner-gated development screens: free routes plus named paid models, re-run from checkpoint on transient faults. */
const SCREEN_MODES = new Set([
  "screen208",
  "screen222",
  "screen209",
  "campaign210",
  "gateM1",
  "gateM2",
  "gateM3",
  "gateMT",
  "gateMTD",
  "gateM4",
  "gateM41",
  "gateM5",
  "read222R3",
]);

function runSpec(mode) {
  // Plan 218 Task 6: gate M-2 (WM against STM-only and the pinned pre-redesign observer) was dropped with working memory
  // (plan 218.4, owner 2026-11-21); its runs and evidence (`218/runs`) stay as written, and no campaign runs it again.
  if (mode === "gateM2") throw gateM2Dropped();
  // Plan 219 Task 7: gate M-3 (Rehearsal), OpenCode Go until its usage limit (owner, 2026-11-30), which halts the run.
  if (mode === "gateM3") {
    let built;
    const m3 = () => import("./rehearsal-gate.mjs");
    return {
      // The paid continuation (owner, 2026-12-01): its own journal and prefix; the free phase's stay as written.
      evidence: "docs/_evidence/memory-bench/219/runs",
      logs: ".cache/memory-bench/219/logs",
      outputPrefix: process.env.PRISM_MEMORY_BENCH_219_SMOKE === "1" ? "smoke-219-m3p" : "run-219-m3p",
      summaryPath: "docs/_evidence/memory-bench/219/runs/execution-run-paid.json",
      journalPath: ".cache/memory-bench/219/journal-paid.json",
      summaryKind: "219-m3-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await m3()).buildExecutableM3Manifest();
        return built;
      },
      preflight: async (manifest) => (await m3()).preflightM3(manifest),
      write: async () => {
        const { M3_EXECUTION_MANIFEST, M3_RUNS } = await m3();
        await mkdir(M3_RUNS, { recursive: true });
        await writeFile(
          built.executionManifestPath ?? M3_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 219.1 Task 9: gate M-T (retrieval), OpenCode Go's paid hy4-flash route on the owner's word (2026-12-03).
  if (mode === "gateMT") {
    let built;
    const mt = () => import("./retrieval-gate.mjs");
    const smoke = process.env.PRISM_MEMORY_BENCH_2191_SMOKE === "1";
    return {
      evidence: "docs/_evidence/memory-bench/219.1/runs",
      logs: ".cache/memory-bench/219.1/logs",
      outputPrefix: smoke ? "smoke-219.1-mt" : "run-219.1-mt",
      summaryPath: "docs/_evidence/memory-bench/219.1/runs/execution-run.json",
      journalPath: ".cache/memory-bench/219.1/journal.json",
      summaryKind: "219.1-mt-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await mt()).buildExecutableMTManifest();
        return built;
      },
      preflight: async (manifest) => (await mt()).preflightMT(manifest),
      write: async () => {
        const { MT_EXECUTION_MANIFEST, MT_RUNS } = await mt();
        await mkdir(MT_RUNS, { recursive: true });
        await writeFile(
          built.executionManifestPath ?? MT_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 223 Task 1: gate A-dev, the paired development check of the whole product (dev-check.mjs).
  if (mode === "gateADev") return import("./dev-check.mjs").then((module) => module.adevSpec());
  // Plan 223 Task 0.5: gate M-T's deferred agent-work rows (deferred-mt.mjs) on the product about to be frozen.
  if (mode === "gateMTD") {
    let built;
    const dmt = () => import("./deferred-mt.mjs");
    const phase = process.env.PRISM_MEMORY_BENCH_223_PHASE || "gate";
    const evidence = "docs/_evidence/memory-bench/223/deferred-mt/runs";
    return {
      evidence,
      logs: ".cache/memory-bench/223/deferred-mt/logs",
      outputPrefix: phase === "smoke" ? "smoke-223-dmt" : "run-223-dmt",
      summaryPath: `${evidence}/execution-${phase}.json`,
      journalPath: `.cache/memory-bench/223/deferred-mt/journal-${phase}.json`,
      summaryKind: "223-deferred-mt-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await dmt()).buildExecutableDmtManifest({ phase });
        return built;
      },
      preflight: async (manifest) => (await dmt()).preflightDmt(manifest),
      beforeJob: async (job) => (await dmt()).dmtBudgetGate(job),
      write: async () => {
        await mkdir(evidence, { recursive: true });
        await writeFile(
          built.executionManifestPath,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 220 Task 8: gate M-4 (non-declarative), gpt-6.1-terra on the ChatGPT subscription on the owner's word (2026-12-06).
  if (mode === "gateM4") {
    let built;
    const m4 = () => import("./non-declarative-gate.mjs");
    const smoke = process.env.PRISM_MEMORY_BENCH_220_SMOKE === "1";
    return {
      evidence: "docs/_evidence/memory-bench/220/runs",
      logs: ".cache/memory-bench/220/logs",
      outputPrefix: smoke ? "smoke-220-m4" : "run-220-m4",
      summaryPath: "docs/_evidence/memory-bench/220/runs/execution-run.json",
      journalPath: ".cache/memory-bench/220/journal.json",
      summaryKind: "220-m4-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await m4()).buildExecutableM4Manifest();
        return built;
      },
      preflight: async (manifest) => (await m4()).preflightM4(manifest),
      write: async () => {
        const { M4_EXECUTION_MANIFEST, M4_RUNS } = await m4();
        await mkdir(M4_RUNS, { recursive: true });
        await writeFile(
          built.executionManifestPath ?? M4_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 220.1 Task 8: gate M-4.1 (non-declarative, measurable harness). The pilot (`--pilot`, Task 9) needs the
  // activation precheck record; the gate (Task 12) needs activation and headroom. Both fail closed in `build`.
  if (mode === "gateM41") {
    let built;
    const m41 = () => import("./nondeclarative-gate-41.mjs");
    const pilot = process.env.PRISM_MEMORY_BENCH_2201_PHASE === "pilot";
    const phase = pilot ? "pilot" : "gate";
    return {
      evidence: "docs/_evidence/memory-bench/220.1/runs",
      logs: ".cache/memory-bench/220.1/logs",
      outputPrefix: pilot ? "pilot-220.1-m41" : "run-220.1-m41",
      summaryPath: `docs/_evidence/memory-bench/220.1/runs/execution-${phase}.json`,
      journalPath: `.cache/memory-bench/220.1/journal-${phase}.json`,
      summaryKind: "220.1-m41-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await m41()).buildExecutableM41Manifest({ pilot });
        return built;
      },
      preflight: async (manifest) => (await m41()).preflightM41(manifest),
      write: async () => {
        const { M41_RUNS } = await m41();
        await mkdir(M41_RUNS, { recursive: true });
        await writeFile(
          built.executionManifestPath,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 222 Task 2.1: the R3 re-read on the calibrated panel (r3-reread.mjs), one full-r work-outcome job.
  if (mode === "read222R3") {
    let built;
    const r3 = () => import("./r3-reread.mjs");
    const rerun = process.env.PRISM_MEMORY_BENCH_222_R3_RERUN === "1";
    const evidence = rerun ? "docs/_evidence/memory-bench/222/r3/runs-rerun" : "docs/_evidence/memory-bench/222/r3/runs";
    const cacheDir = rerun ? ".cache/memory-bench/222/r3-rerun" : ".cache/memory-bench/222/r3";
    return {
      evidence,
      logs: `${cacheDir}/logs`,
      outputPrefix: rerun ? "run-222-r3-rerun" : "run-222-r3",
      summaryPath: `${evidence}/execution-run.json`,
      journalPath: `${cacheDir}/journal.json`,
      summaryKind: "222-r3-run",
      timeout: rerun ? "43200s" : "28800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await r3()).buildExecutableR3Manifest({ rerun });
        return built;
      },
      preflight: async (manifest) => (await r3()).preflightR3(manifest),
      write: async () => {
        await mkdir(evidence, { recursive: true });
        await writeFile(
          built.executionManifestPath,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 221 Task 7: gate M-5 (Sleep against no Sleep, sleep-gate.mjs). `--smoke` runs the owner's two-persona smoke.
  if (mode === "gateM5") {
    let built;
    const m5 = () => import("./sleep-gate.mjs");
    // `--rerun`: the gate's personas on the fixed product (plan 221 Task 7 follow-up 4), its own pin and files.
    const phase = process.env.PRISM_MEMORY_BENCH_221_PHASE || "gate";
    const prefixes = { smoke: "smoke-221-m5", gate: "run-221-m5", rerun: "rerun-221-m5", rerun2: "rerun2-221-m5" };
    // Plan 223 Task 0.6: the long-lived personas, with their own records.
    if (phase === "long" || phase === "long-smoke") prefixes[phase] = phase === "long" ? "run-223-sleep" : "smoke-223-sleep";
    const long = phase.startsWith("long");
    const evidence = long ? "docs/_evidence/memory-bench/223/sleep-long/runs" : "docs/_evidence/memory-bench/221/runs";
    const cache = long ? ".cache/memory-bench/223/sleep-long" : ".cache/memory-bench/221";
    if (!prefixes[phase]) throw new Error(`M5Arguments: unknown phase ${phase}`);
    return {
      evidence,
      logs: `${cache}/logs${phase.startsWith("rerun") ? `-${phase}` : ""}`,
      outputPrefix: prefixes[phase],
      summaryPath: `${evidence}/execution-${phase}.json`,
      journalPath: `${cache}/journal-${phase}.json`,
      summaryKind: long ? "223-sleep-long-run" : "221-m5-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      haltOnQuotaWindow: true,
      haltOnRouteUnavailable: true,
      build: async () => {
        built = await (await m5()).buildExecutableM5Manifest({ phase });
        return built;
      },
      preflight: async (manifest) => (await m5()).preflightM5(manifest),
      beforeJob: async (job) => (await m5()).m5BudgetGate(job),
      write: async () => {
        await mkdir(evidence, { recursive: true });
        await writeFile(
          built.executionManifestPath,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 217 Task 6: gate M-1 (STM against the pinned pre-redesign observer), paid Ollama Cloud under the allowance.
  if (mode === "gateM1") {
    let built;
    const m1 = () => import("./stm-gate.mjs");
    return {
      evidence: "docs/_evidence/memory-bench/217/runs",
      logs: ".cache/memory-bench/217/logs",
      outputPrefix: process.env.PRISM_MEMORY_BENCH_217_SMOKE === "1" ? "smoke-217-m1" : "run-217-m1",
      summaryPath: "docs/_evidence/memory-bench/217/runs/execution-run.json",
      journalPath: ".cache/memory-bench/217/journal.json",
      summaryKind: "217-m1-run",
      timeout: "432000s",
      maxAttempts: 3,
      freeRouteRetries: true,
      build: async () => {
        built = await (await m1()).buildExecutableM1Manifest();
        return built;
      },
      preflight: async (manifest) => (await m1()).preflightM1(manifest),
      beforeJob: async (job) => (await m1()).m1BudgetGate(job),
      write: async () => {
        const { M1_EXECUTION_MANIFEST, M1_RUNS } = await m1();
        await mkdir(M1_RUNS, { recursive: true });
        await writeFile(
          built.executionManifestPath ?? M1_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 210 Task 5: the ablation campaign (gate C-1), free routes only. Loaded lazily, like plans 208 and 209.
  if (mode === "campaign210") {
    let built;
    const c1 = () => import("./cleanup-campaign.mjs");
    return {
      evidence: "docs/_evidence/memory-bench/210/ablations",
      logs: ".cache/memory-bench/210/logs",
      outputPrefix: process.env.PRISM_MEMORY_BENCH_210_SMOKE === "1" ? "smoke-210-c1" : "run-210-c1",
      summaryPath: "docs/_evidence/memory-bench/210/ablations/execution-run.json",
      journalPath: ".cache/memory-bench/210/journal.json",
      summaryKind: "210-c1-ablation-run",
      timeout: "172800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      build: async () => {
        built = await (await c1()).buildExecutableC1Manifest();
        return built;
      },
      preflight: async (manifest) => (await c1()).preflightC1(manifest),
      deferJob: async (job) => (await c1()).c1Deferred(built, job),
      beforeJob: async (job) => (await c1()).c1BudgetGate(job),
      write: async () => {
        const { C1_EXECUTION_MANIFEST } = await c1();
        await mkdir("docs/_evidence/memory-bench/210/ablations", { recursive: true });
        await writeFile(
          built.executionManifestPath ?? C1_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 222 Task 3 & Task 7 rerun: gate K-1, the wiki's development screen over the final long-term memory (dev only).
  if (mode === "screen222") {
    let built;
    const rerun = process.env.PRISM_MEMORY_BENCH_222_K1_RERUN === "1";
    const evidence = rerun ? "docs/_evidence/memory-bench/222/screen-rerun" : "docs/_evidence/memory-bench/222/screen";
    const cacheDir = rerun ? ".cache/memory-bench/222/k1-rerun" : ".cache/memory-bench/222/screen";
    return {
      evidence,
      logs: `${cacheDir}/logs`,
      outputPrefix: rerun ? "run-222-k1-rerun" : "run-222-k1",
      summaryPath: `${evidence}/execution-run.json`,
      journalPath: `${cacheDir}/journal.json`,
      summaryKind: rerun ? "222-k1-rerun-development-run" : "222-k1-development-run",
      timeout: "28800s",
      maxAttempts: 3,
      freeRouteRetries: true,
      build: async () => {
        built = await (await import("./ontology-screen.mjs")).buildExecutableScreen222Manifest({ rerun });
        return built;
      },
      preflight: async (manifest) => {
        const screen = await import("./ontology-screen.mjs");
        const record = await screen.preflightScreen222(manifest);
        await mkdir(evidence, { recursive: true });
        await writeFile(`${evidence}/preflight.json`, `${JSON.stringify(record, null, 2)}\n`);
      },
      write: async () => {
        await mkdir(evidence, { recursive: true });
        await writeFile(
          `${evidence}/execution-manifest.json`,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 209 Task 6: the work-outcome development screen (gate W-1). Loaded lazily, like plan 208's.
  if (mode === "screen209") {
    let built;
    const screen = () => import("./work-outcome/screen.mjs");
    return {
      evidence: "docs/_evidence/memory-bench/209/screen",
      logs: ".cache/memory-bench/209/logs",
      outputPrefix: process.env.PRISM_MEMORY_BENCH_209_SMOKE === "1" ? "smoke-209-task6" : "run-209-task6",
      summaryPath: "docs/_evidence/memory-bench/209/screen/execution-run.json",
      journalPath: ".cache/memory-bench/209/journal.json",
      summaryKind: "209-development-screen-run",
      timeout: "86400s",
      maxAttempts: 2,
      // The gate is verified here, before any evidence file or journal is written.
      build: async () => {
        built = await (await screen()).buildExecutableScreen209Manifest();
        return built;
      },
      write: async () => {
        const { SCREEN209_EXECUTION_MANIFEST } = await screen();
        await mkdir("docs/_evidence/memory-bench/209/screen", { recursive: true });
        await writeFile(
          built.executionManifestPath ?? SCREEN209_EXECUTION_MANIFEST,
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  // Plan 208 Task 5: the ontology development screen. Loaded lazily, since the module builds on this one.
  if (mode === "screen208") {
    let built;
    return {
      evidence: "docs/_evidence/memory-bench/208/screen",
      logs: ".cache/memory-bench/208/logs",
      outputPrefix: process.env.PRISM_MEMORY_BENCH_208_SMOKE
        ? "smoke-208-task5"
        : process.env.PRISM_MEMORY_BENCH_208_QUICK === "1"
          ? "quick-208-task5"
          : "run-208-task5",
      summaryPath: process.env.PRISM_MEMORY_BENCH_208_SMOKE
        ? "docs/_evidence/memory-bench/208/screen/execution-smoke.json"
        : "docs/_evidence/memory-bench/208/screen/execution-run.json",
      journalPath: process.env.PRISM_MEMORY_BENCH_208_SMOKE
        ? ".cache/memory-bench/208/journal-smoke.json"
        : ".cache/memory-bench/208/journal.json",
      summaryKind: "208-development-screen-run",
      timeout: "172800s",
      maxAttempts: 2,
      // The gate is verified here, before any evidence file or journal is written.
      build: async () => {
        built = await (await import("./ontology-screen.mjs")).buildExecutableScreen208Manifest();
        return built;
      },
      // The Kilo catalog is checked at $0 before the first job; a stale row is refused.
      preflight: async (manifest) => {
        const screen = await import("./ontology-screen.mjs");
        const tier = await screen.preflightScreen208(manifest);
        await mkdir(manifest.summaryPath ? dirname(manifest.summaryPath) : "docs/_evidence/memory-bench/208/screen", { recursive: true });
        await writeFile(
          `docs/_evidence/memory-bench/208/screen/free-panel${manifest.worker ? `-worker-${manifest.worker}` : ""}.json`,
          `${JSON.stringify(tier, null, 2)}\n`,
        );
      },
      // The executable record: the proposal plus the verified gate binding.
      write: async () => {
        await mkdir("docs/_evidence/memory-bench/208/screen", { recursive: true });
        await writeFile(
          built.executionManifestPath ?? "docs/_evidence/memory-bench/208/screen/execution-manifest.json",
          `${JSON.stringify({ generatedAt: new Date().toISOString(), ...built, results: [] }, null, 2)}\n`,
        );
      },
    };
  }
  if (mode === "baseline202")
    return {
      evidence: `${BASELINE_EVIDENCE}/muse13-screen`,
      logs: BASELINE_LOGS,
      outputPrefix: "report",
      summaryPath: BASELINE_SUMMARY,
      journalPath: BASELINE_JOURNAL,
      summaryKind: "202-baseline-run",
      timeout: "518400s",
      // One bounded infrastructure retry; quota exhaustion stops this free campaign.
      maxAttempts: 2,
      build: () => assertBaselineReadiness(),
      write: async (manifest) => writeFile(`${BASELINE_EVIDENCE}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`),
    };
  if (mode === "probe1889")
    return {
      evidence: ACCEPTANCE_1889_SCREEN_EVIDENCE,
      logs: ".cache/memory-bench/188.9/probe",
      outputPrefix: "probe",
      summaryPath: null,
      journalPath: ACCEPTANCE_1889_PROBE_JOURNAL,
      summaryKind: null,
      timeout: "1200s",
      maxAttempts: 2,
      build: async () => assertAcceptance1889ProbeManifest(buildAcceptance1889ProbeManifest()),
      write: () => writeProbeManifest1889(),
    };
  if (mode === "acceptance18810")
    return {
      evidence: ACCEPTANCE_18810_ACCEPTANCE_EVIDENCE,
      logs: ACCEPTANCE_18810_LOGS,
      summaryPath: ACCEPTANCE_18810_SUMMARY,
      journalPath: ACCEPTANCE_18810_JOURNAL,
      summaryKind: "188.10-heldout-acceptance-run",
      timeout: "14400s",
      maxAttempts: 3,
      build: () => buildAcceptance18810(),
      write: () => writeAcceptance18810Manifest(),
    };
  if (mode === "screenA18810")
    return {
      evidence: SCREEN_A_EVIDENCE,
      logs: SCREEN_A_LOGS,
      outputPrefix: "screen-a",
      summaryPath: SCREEN_A_SUMMARY,
      journalPath: SCREEN_A_JOURNAL,
      summaryKind: "188.10-stage-a-run",
      timeout: "7200s",
      maxAttempts: 2,
      build: () => buildScreenA(),
      write: () => writeScreenAManifest(),
    };
  if (mode === "screen1889")
    return {
      evidence: ACCEPTANCE_1889_SCREEN_EVIDENCE,
      logs: ".cache/memory-bench/188.9/screen",
      outputPrefix: "screen",
      summaryPath: ACCEPTANCE_1889_SCREEN_SUMMARY,
      journalPath: ACCEPTANCE_1889_SCREEN_JOURNAL,
      summaryKind: "188.9-development-screen-run",
      timeout: "14400s",
      maxAttempts: 2,
      build: () => buildScreen1889(),
      write: () => writeScreenManifest1889(),
    };
  if (mode === "acceptance1889")
    return {
      evidence: ACCEPTANCE_1889_EVIDENCE,
      logs: ACCEPTANCE_1889_LOGS,
      summaryPath: ACCEPTANCE_1889_SUMMARY,
      journalPath: ACCEPTANCE_1889_JOURNAL,
      summaryKind: "188.9-heldout-acceptance-run",
      timeout: "14400s",
      maxAttempts: 3,
      build: () => buildAcceptance1889(),
      write: () => writeAcceptance1889Manifest(),
    };
  if (mode === "acceptance1888")
    return {
      evidence: ACCEPTANCE_1888_EVIDENCE,
      logs: ACCEPTANCE_1888_LOGS,
      summaryPath: ACCEPTANCE_1888_SUMMARY,
      journalPath: ACCEPTANCE_1888_JOURNAL,
      summaryKind: "188.8-heldout-acceptance-run",
      timeout: "14400s",
      maxAttempts: 3,
      build: () => buildAcceptance1888(),
      write: () => writeAcceptance1888Manifest(),
      preflight: (manifest) => prefixArmAudit(manifest),
    };
  if (mode === "acceptance")
    return {
      evidence: ACCEPTANCE_EVIDENCE,
      logs: ACCEPTANCE_LOGS,
      summaryPath: ACCEPTANCE_SUMMARY,
      journalPath: ACCEPTANCE_JOURNAL,
      summaryKind: "188.7-final-acceptance-run",
      timeout: "10800s",
      maxAttempts: 3,
      build: async () => assertAcceptanceManifest(buildAcceptanceManifest()),
      write: () => writeAcceptanceManifest(),
    };
  if (mode === "task5" || mode === "task5-smoke") {
    const smoke = mode === "task5-smoke";
    return {
      evidence: TASK5_EVIDENCE,
      logs: TASK5_LOGS,
      outputPrefix: smoke ? "smoke" : "run",
      summaryPath: smoke ? TASK5_SMOKE_SUMMARY : TASK5_SUMMARY,
      journalPath: smoke ? TASK5_SMOKE_JOURNAL : TASK5_JOURNAL,
      summaryKind: smoke ? "202-task5-smoke-run" : "202-task5-execution-run",
      timeout: "518400s",
      maxAttempts: 2,
      build: () => buildTask5CampaignManifest({ smoke }),
      write: async () => {},
      preflight: (manifest) => preflightTask5(manifest),
      postflight: (manifest, journal) => postflightTask5(manifest, journal),
    };
  }
  return {
    evidence,
    logs,
    manifestPath: `${evidence}/campaign-v2.json`,
    journalPath: JOURNAL_PATH,
    summaryKind: null,
    timeout: "7200s",
    maxAttempts: MAX_ATTEMPTS_PER_JOB,
    build: async () => buildManifest(),
    write: () => writeManifest(),
  };
}

export const JOURNAL_PATH = `${evidence}/campaign-journal.json`;
export const TOKEN_CEILING = 90_000_000;
// Reserve the entire failed first full-context allocation: its wire usage was incomplete.
export const PRIOR_RESERVATION = 10_358_372;
export function campaignJobs() {
  const jobs = [];
  const add = (family, suite, config, ablate = [], ability) => {
    const id = [family, suite, config, ability, ...ablate]
      .filter(Boolean)
      .join("-")
      .replace(/[^\w.=-]/g, "_");
    jobs.push({ id, family, suite, config, ablate, ...(ability ? { ability, subset: "targeted" } : {}) });
  };
  // LoCoMo is comparison-only: one full-context arm is enough to report a comparison.
  for (const config of ["full", "fabric", "fabric-agentic", "om", "om+fabric"])
    for (const suite of ["longmemeval-s", "locomo", "memoryagentbench-cr", "lifecycle"])
      if (suite !== "locomo" || config === "full") add("rerun", suite, config);
  for (const ability of Object.keys(subsets.longmemeval.targeted)) {
    for (const config of ["fabric", "fabric-agentic"]) add("retrieval", "longmemeval-s", config, [], ability);
    for (const spec of ["fabric.stem=off", "fabric.keyWeight=off", "fabric.multiQuery=off"])
      add("retrieval", "longmemeval-s", "fabric-agentic", [spec], ability);
    for (const budget of [600, 1200, 2400])
      add("retrieval", "longmemeval-s", "fabric-agentic", [`fabric.snippetBudget=${budget}`], ability);
  }
  for (const spec of ["om.dates=off", "om.replaceOnReflect=off", "om.taskState=off"]) add("om", "longmemeval-s", "om", [spec]);
  for (const budget of [5000, 10000, 20000])
    add("om", "longmemeval-s", "om", [`om.reflector.observationTokens=${budget}`, `om.dropper.targetTokens=${budget}`]);
  for (const specs of [
    ["fabric.inject=off"],
    ["fabric.inject.query=user"],
    ["fabric.inject=off", "fabric.directory=off"],
    ["fabric.inject=off", "fabric.directory={}"],
    ["fabric.crossSourceDedup=off"],
  ])
    add("fabric", "memoryagentbench-cr", "fabric", specs);
  for (const specs of [
    ["fabric.promote=off"],
    ["lifecycle.clock=calendar"],
    ["lifecycle.decayMode=exponential"],
    ["lifecycle.capacity=off"],
    ["lifecycle.merge=off"],
    ["fabric.cues=off"],
    ["fabric.rules=off"],
    ...["explicit", "correction", "outcome", "recurrence", "generality", "ephemerality", "derivability"].map((signal) => [
      `promote.signal.${signal}=off`,
    ]),
  ])
    add("lifecycle", "lifecycle", "om+fabric", specs);
  for (const notes of [2, 5, 10, 20, 50, 100, 200, 500])
    add(
      "capacity",
      "lifecycle",
      "om+fabric",
      ["user", "agent", "project"].map((scope) => `fabric.lifecycle.capacity.${scope}.notes=${notes}`),
    );
  return jobs;
}
export { reservation } from "./journal.mjs";

export function buildManifest() {
  return {
    criteriaHash: robustnessCriteriaHash(),
    ceiling: TOKEN_CEILING,
    priorReservation: PRIOR_RESERVATION,
    provider: "opencode-go",
    model: "mimo-v2.5",
    results: [],
    jobs: campaignJobs(),
    unavailable: [{ arm: "fabric-hybrid", reason: "No live embeddings model configured; hash embeddings are not a substitute." }],
    limitations: [
      "OM 5k/10k dropper arms jointly lower the reflector to satisfy the shipped invariant; these are coupled arms.",
      "LoCoMo is comparison-only; only the full-context arm is measured.",
    ],
  };
}

/** Dry run: write the manifest only. It never creates, rewrites or spends from the journal. */
export async function writeManifest(path = `${evidence}/campaign-v2.json`) {
  await mkdir(evidence, { recursive: true });
  const manifest = buildManifest();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Screening jobs may skip injection labels to save judge calls; an acceptance manifest may not,
 * because `injectionPrecision` is part of its evidence (plan 188.9 Task 3).
 */
export function labelInjectionsArg(job, { acceptance = false } = {}) {
  if (job?.labelInjections === undefined) return [];
  if (!["on", "off"].includes(job.labelInjections)) throw new Error("MemoryBenchArguments: labelInjections must be on or off");
  if (job.labelInjections === "off" && acceptance)
    throw new Error("MemoryBenchArguments: --label-injections off is refused in an acceptance manifest");
  return ["--label-injections", job.labelInjections];
}

/**
 * Plan 208 Task 3: the CLI flags an ontology job adds. The job carries `ontology: true` and the arm label
 * (`conversational+O`); claim bundles go to `<claimsDir>/<arm>/`, which `ontology-audit.mjs --campaign` reads as
 * `<campaign>/ontology-claims/<arm>`. An ontology arm builds its concepts on the product path, so it can neither seed
 * from a write-side snapshot nor reuse another arm's answers.
 */
export function ontologyJobArgs(job, { claimsDir = ".cache/memory-bench/ontology-claims" } = {}) {
  if (!job?.ontology) return [];
  if (job.writeSide || job.reuse)
    throw new Error("MemoryBenchArguments: an ontology job takes no write-side snapshot or reuse; it ingests on the product path");
  if (typeof job.ontologyArm !== "string" || !job.ontologyArm)
    throw new Error("MemoryBenchArguments: an ontology job names its arm (for example conversational+O)");
  return [
    "--ontology",
    "--ontology-arm",
    job.ontologyArm,
    "--ontology-claims-dir",
    resolve(job.ontologyClaimsDir ?? claimsDir),
    // Series mode (plan 208 Task 5): the unscored warm-up questions per cluster.
    ...(job.warmup ? ["--warmup", String(job.warmup)] : []),
    // A slow model's per-model settle bound (plan 208 gate amendment 12); absent keeps the pre-registered default.
    ...(job.ontologySettleMs ? ["--ontology-settle-ms", String(job.ontologySettleMs)] : []),
  ];
}

/**
 * The `+O` twin of a base job: the same suite, config, models, judges and subset, with the ontology tier installed.
 * Its answers and judge verdicts live apart from the base arm's, since the pair is compared and must not share them.
 */
export function ontologyTwin(job, { arm }) {
  const { writeSide: _writeSide, reuse: _reuse, ...rest } = job;
  const root = `.cache/memory-bench/ontology/${arm}`;
  return {
    ...rest,
    id: `${job.id}+O`,
    family: `${job.family}+O`,
    ontology: true,
    ontologyArm: arm,
    answersDir: `${root}/answers`,
    judgeCacheDir: `${root}/judge`,
  };
}

/**
 * Plan 208 Task 3: an ontology manifest pins Task 1's criteria hash, the ontology product (fabric plus wiki) and plan
 * 207's prefix-probe record. `assertOntologyManifestPin` refuses one that does not; Task 5 builds its screen with this.
 */
export async function buildOntologyManifest({ jobs, root = ".", ...rest } = {}) {
  const pins = await ontologyManifestPins({ root });
  const twins = jobs.filter((job) => job.ontology);
  if (twins.length === 0) throw new Error("MemoryBenchArguments: an ontology manifest needs at least one ontology job");
  for (const job of twins) ontologyJobArgs(job);
  return { kind: "208-ontology-manifest", ...pins, ...rest, jobs };
}

/** Frozen owner-approved 106M acceptance manifest; dry-run only on --manifest. */
export async function writeAcceptanceManifest(path = ACCEPTANCE_MANIFEST) {
  await mkdir(ACCEPTANCE_EVIDENCE, { recursive: true });
  const manifest = assertAcceptanceManifest(buildAcceptanceManifest());
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Hash the harness and both product trees. The pre-fix worktree must exist for a campaign;
 * a missing worktree leaves its hash null so the validator refuses the manifest.
 */
async function buildAcceptance1888() {
  const prefixProductHash = await sourceFingerprint(PREFIX_PRODUCT_PATHS, PREFIX_WORKTREE).catch(() => null);
  return assertAcceptance1888Manifest(
    buildAcceptance1888Manifest({
      harnessHash: await sourceFingerprint(HARNESS_PATHS),
      productHash: prefixProductHash,
      postfixProductHash: await sourceFingerprint(PREFIX_PRODUCT_PATHS),
    }),
  );
}

/** Plan 188.9 Task 11: held-out acceptance for the screened-in arms, `fabric-xc` out of scope. */
async function buildAcceptance1889() {
  const fullReference = await fullReferenceReuse1889(JSON.parse(await readFile(ACCEPTANCE_1889_FULL_REPORT, "utf8")), heldout1888());
  return assertAcceptance1889Manifest(
    buildAcceptance1889Manifest({
      harnessHash: await sourceFingerprint(HARNESS_PATHS),
      productHash: await sourceFingerprint(WRITE_SIDE_PATHS),
      writeSideKey: await writeSideCacheDir({ config: "fabric-x" }),
      fullReference,
    }),
  );
}

/** Frozen owner-approved 188.9 held-out manifest; dry-run only on --manifest. */
export async function writeAcceptance1889Manifest(path = ACCEPTANCE_1889_MANIFEST) {
  await mkdir(ACCEPTANCE_1889_EVIDENCE, { recursive: true });
  const manifest = await buildAcceptance1889();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Frozen owner-approved 188.8 held-out acceptance manifest; dry-run only on --manifest. */
export async function writeAcceptance1888Manifest(path = ACCEPTANCE_1888_MANIFEST) {
  await mkdir(ACCEPTANCE_1888_EVIDENCE, { recursive: true });
  const manifest = await buildAcceptance1888();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The probe's own verdict: the concurrency the screen must use, or null before it ran. */
async function probedConcurrency() {
  if (!existsSync(ACCEPTANCE_1889_PROBE_REPORT)) return null;
  const report = JSON.parse(await readFile(ACCEPTANCE_1889_PROBE_REPORT, "utf8"));
  return chooseConcurrency(report.steps);
}

/** Plan 188.9 Task 10 screen: four development arms plus the paid `xc` write side they reuse. */
async function buildScreen1889() {
  return assertAcceptance1889ScreenManifest(
    buildAcceptance1889ScreenManifest({
      harnessHash: await sourceFingerprint(HARNESS_PATHS),
      productHash: await sourceFingerprint(WRITE_SIDE_PATHS),
      writeSideKeys: {
        x: await writeSideCacheDir({ config: "fabric-x" }),
        xc: await writeSideCacheDir({ config: "fabric-xc" }),
      },
      concurrency: await probedConcurrency(),
    }),
  );
}

/** Frozen owner-approved screen manifest; dry-run only on --manifest. */
export async function writeScreenManifest1889(path = ACCEPTANCE_1889_SCREEN_MANIFEST) {
  await mkdir(ACCEPTANCE_1889_SCREEN_EVIDENCE, { recursive: true });
  const manifest = await buildScreen1889();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Plan 188.10 Task 7: the gate-1 Stage A manifest; refused until the owner approves the cap. */
async function buildScreenA() {
  return assertScreenAManifest(
    buildScreenAManifest({
      harnessHash: await sourceFingerprint(HARNESS_PATHS),
      productHash: await sourceFingerprint(WRITE_SIDE_PATHS),
      writeSideKeys: { "write-x": await writeSideCacheDir({ config: "fabric-x" }) },
    }),
  );
}

/** Stage A dry run: write the manifest only. It never creates, rewrites or spends from the journal. */
export async function writeScreenAManifest(path = SCREEN_A_MANIFEST) {
  await mkdir(SCREEN_A_EVIDENCE, { recursive: true });
  const manifest = await buildScreenA();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Task 7's verdict, computed from the pre-registered `T_dev` and the two reports. Task 3's text-free
 * multi-session diagnostic over the reference snapshot runs separately, so Task 8 starts from stages.
 */
export async function writeScreenAVerdict(journal, manifest, path = SCREEN_A_VERDICT) {
  const reports = {};
  const sources = {};
  for (const [arm, id] of Object.entries(SCREEN_A_ARM_IDS)) {
    const attempt = latestAttempt(journal, id);
    if (!attempt?.output || !existsSync(attempt.output)) continue;
    reports[arm] = JSON.parse(await readFile(attempt.output, "utf8"));
    sources[arm] = { jobId: id, attemptId: attempt.attemptId };
  }
  // Plan 214 Task 5b: two arms that a gateway served from different deployments are not a pair.
  if (reports.x && reports["x-tools"]) assertComparableServedDeployments(reports["x-tools"], reports.x, { label: "stage-a" });
  const verdict = reports.x
    ? screenAVerdict({ reference: reports.x, arms: reports["x-tools"] ? { "x-tools": reports["x-tools"] } : {} })
    : { kind: "188.10-stage-a-verdict", incomplete: ["x"], arms: {}, selected: null, next: "stage-b" };
  const payload = { ...verdict, sources, ceiling: manifest?.ceiling ?? SCREEN_A_CEILING };
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

/**
 * Task 9: held-out v3 for Stage A's selected arm. The selection comes from the committed verdict and
 * the product must still hash to Stage A's value, so neither can drift into this run.
 */
async function buildAcceptance18810() {
  const verdictBytes = await readFile(SCREEN_A_VERDICT, "utf8");
  const stageAManifest = JSON.parse(await readFile(SCREEN_A_MANIFEST, "utf8"));
  return assertAcceptance18810Manifest(
    buildAcceptance18810Manifest({
      harnessHash: await sourceFingerprint(HARNESS_PATHS),
      product: frozenProduct({ productHash: await sourceFingerprint(WRITE_SIDE_PATHS), stageAManifest }),
      selection: stageASelection(JSON.parse(verdictBytes), {
        fileHash: createHash("sha256").update(verdictBytes).digest("hex"),
      }),
      writeSideKey: await writeSideCacheDir({ config: "fabric-x" }),
    }),
  );
}

/** Held-out dry run: write the manifest only. It never creates, rewrites or spends from the journal. */
export async function writeAcceptance18810Manifest(path = ACCEPTANCE_18810_MANIFEST) {
  await mkdir(ACCEPTANCE_18810_ACCEPTANCE_EVIDENCE, { recursive: true });
  const manifest = await buildAcceptance18810();
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Frozen probe manifest; dry-run only on --manifest. */
export async function writeProbeManifest1889(path = ACCEPTANCE_1889_PROBE_MANIFEST) {
  await mkdir(ACCEPTANCE_1889_SCREEN_EVIDENCE, { recursive: true });
  const manifest = assertAcceptance1889ProbeManifest(buildAcceptance1889ProbeManifest());
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Plan 188.9 Task 10 probe evidence: latency and overloads per step, and the step chosen for the
 * screen. Only numbers and statuses: no prompt, answer or note text.
 */
export async function writeProbeReport1889(journal, manifest) {
  const steps = [];
  for (const job of manifest?.jobs ?? []) {
    // Use the run that measured something: a later rerun that hits the answer cache charges
    // nothing and reports sub-millisecond latency, which would make the probe meaningless.
    const attempts = (journal.attempts ?? []).filter((attempt) => attempt.jobId === job.id);
    const rows = [];
    for (const attempt of attempts) {
      if (!attempt.output || !existsSync(attempt.output)) continue;
      const report = JSON.parse(await readFile(attempt.output, "utf8"));
      rows.push({
        concurrency: job.concurrency,
        jobId: job.id,
        attemptId: attempt.attemptId,
        status: report.status ?? attempt.status,
        inputTokens: attemptCharge(attempt),
        p50Ms: report.timing?.questions?.wallMs?.p50 ?? null,
        p95Ms: report.timing?.questions?.wallMs?.p95 ?? null,
        wallMs: report.timing?.wallMs ?? null,
        answers: report.results?.length ?? 0,
        overloads: report.calls?.overloads ?? 0,
        concurrencyHalvings: report.calls?.concurrencyHalvings ?? 0,
      });
    }
    const measured = rows.filter((item) => item.inputTokens > 0 && item.answers > 0).at(-1);
    const row = measured ??
      rows.at(-1) ?? { concurrency: job.concurrency, jobId: job.id, attemptId: null, status: "missing", inputTokens: 0 };
    steps.push(row);
  }
  const chosen = chooseConcurrency(steps);
  await writeFile(ACCEPTANCE_1889_PROBE_REPORT, `${JSON.stringify({ kind: "188.9-concurrency-probe", steps, chosen }, null, 2)}\n`);
  return { steps, chosen };
}

/**
 * Plan 188.9 Task 10 verdict: apply the pre-registered rule to the screen reports and record what
 * proceeds. A failed arm is dropped here, never tuned.
 */
export async function writeScreenVerdict1889(journal, manifest, path = ACCEPTANCE_1889_SCREEN_VERDICT) {
  const reports = {};
  const sources = {};
  for (const [arm, id] of Object.entries(SCREEN_1889_ARM_IDS)) {
    const attempt = latestAttempt(journal, id);
    if (!attempt?.output || !existsSync(attempt.output)) continue;
    reports[arm] = JSON.parse(await readFile(attempt.output, "utf8"));
    sources[arm] = { jobId: id, attemptId: attempt.attemptId };
  }
  const excluded = (manifest?.excluded ?? []).map((item) => item.arm);
  const scored = Object.fromEntries(
    Object.entries({ x: reports.x, xc: reports.xc, "xc-agentic": reports["xc-agentic"] }).filter(([, report]) => report),
  );
  const verdict = reports.baseline
    ? screenVerdict({ baseline: reports.baseline, arms: scored })
    : { incomplete: ["baseline"], arms: {}, proceed: [] };
  // An excluded arm is not a failed arm: it was never measured, and the reason is on the record.
  for (const arm of excluded) {
    const reason = manifest.excluded.find((item) => item.arm === arm)?.reason;
    if (arm.startsWith("write-") || verdict.arms[arm]) continue;
    verdict.arms[arm] = { proceed: false, missing: true, reason: `excluded: ${reason}` };
  }
  const payload = { kind: "188.9-screen-verdict", screen: manifest?.screen ?? null, ...verdict, sources };
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

/**
 * Run up to `limit` jobs at once. A failing job stops new launches but never cancels a sibling:
 * each sibling still reconciles its own reservation before the pool drains (plan 188.9 Task 4).
 */
export async function runArmPool(jobs, limit, run) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("MemoryBenchArguments: parallel-arms must be positive");
  const queue = [...jobs];
  const running = new Map();
  let halted = false;
  while (queue.length || running.size) {
    while (!halted && queue.length && running.size < limit) {
      const job = queue.shift();
      running.set(
        job.id,
        Promise.resolve()
          .then(() => run(job))
          .then(
            (outcome) => ({ job, outcome: outcome ?? {} }),
            (error) => ({ job, outcome: { error } }),
          ),
      );
    }
    if (!running.size) break;
    const settled = await Promise.race(running.values());
    running.delete(settled.job.id);
    if (settled.outcome.error) {
      console.error(`job ${settled.job.id} failed: ${settled.outcome.error.message}`);
      halted = true;
    }
    if (settled.outcome.halt) halted = true;
  }
  return { halted };
}

/** A read-side arm runs only when its producer finished and its snapshot is cached locally. */
export function writeSideUnavailable(job, { producer, snapshotPresent }) {
  if (!job.writeSide) return false;
  return producer?.status !== "completed" || !snapshotPresent;
}

/** Write side before read side; everything else keeps manifest order. */
export function orderJobs(jobs) {
  const producers = new Set(jobs.map((job) => job.writeSide).filter(Boolean));
  return [...jobs.filter((job) => producers.has(job.id)), ...jobs.filter((job) => !producers.has(job.id))];
}

function maxInputFor(job, available) {
  const suiteCap =
    job.maxInputTokens ?? (job.suite === "lifecycle" ? 2_000_000 : job.suite === "longmemeval-s" && !job.ability ? 10_000_000 : 5_000_000);
  return Math.floor(Math.min(available, suiteCap));
}

export async function runCampaign(mode = "task6", { parallelArms = 1, screen = false, spec: specOverride } = {}) {
  if (!Number.isSafeInteger(parallelArms) || parallelArms < 1 || parallelArms > 8)
    throw new Error("MemoryBenchArguments: --parallel-arms must be 1-8");
  if (mode === "baseline202" && parallelArms !== 1) throw new Error("BaselineReadiness: serial arms required");
  const spec = specOverride ?? (await runSpec(mode));
  await mkdir(spec.logs, { recursive: true });
  await mkdir(spec.evidence, { recursive: true });
  const manifest = await spec.build();
  // Plan 202 Task 4.15: no paid campaign runs a product without a passing cache-stability record.
  // The ontology screen runs on the $0 Kilo gateway and is advisory: its cost rows are not the cache-adjusted ones plan
  // 202 pins. Plan 210 Task 9 pins the cache-stability record again before the paid held-out read.
  // Plan 209's screen is advisory on the same terms (free routes plus one cheap named paid model, gate W-1).
  // Plan 223 Task 1: gate A-dev's own pin holds the cache-stability check and the frozen product beside it.
  if (spec.assertPin) await spec.assertPin(manifest);
  else if (!SCREEN_MODES.has(mode)) await assertCacheStabilityPin(manifest);
  const frozenBaseline = mode === "baseline202" ? structuredClone(manifest) : undefined;
  const jobLimit = Number(process.env.PRISM_MEMORY_BENCH_MAX_JOBS ?? 0);
  if (Number.isSafeInteger(jobLimit) && jobLimit > 0) manifest.jobs = manifest.jobs.slice(0, jobLimit);
  manifest.results ??= [];
  if (manifest.jobs.some((job) => job.suite === "locomo")) {
    preflightLocomoF1(resolve(process.env.PRISM_MEMORY_BENCH_PYTHON ?? ".cache/memory-bench/python/bin/python3"));
  }
  if (spec.preflight) await spec.preflight(manifest);
  // Validate the screen profile and the declared dependencies before any evidence file is written.
  const profile = screen ? assertScreenProfile(mode, manifest) : null;
  assertJobDependencies(manifest.jobs);
  await spec.write(frozenBaseline);
  // Absolute: a worktree child inherits this and would otherwise resolve it against its own cwd.
  const journalPath = resolve(process.env.PRISM_MEMORY_BENCH_JOURNAL ?? manifest.journalPath ?? spec.journalPath);
  const lockPath = campaignLockPath(journalPath);
  await mkdir(dirname(journalPath), { recursive: true });
  await acquireCampaignLock(lockPath);
  const children = new Set();
  const stopChildren = () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        // The owned child already exited.
      }
    }
    children.clear();
  };
  const onSignal = () => {
    stopChildren();
    void releaseCampaignLock(lockPath).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const journal = await openJournal({
      path: journalPath,
      manifest,
      legacyDirectory: mode === "task6" ? evidence : undefined,
    });
    abandonUnfinished(journal);
    // Plan 210 waves: reopening a finished journal is a new wave, so it is active until this run ends.
    if (mode === "campaign210" && journal.status === "finished") journal.status = "active";
    await saveJournal(journalPath, journal);
    // Plan 188.9 Task 4: parallel arms and the paid-write-side dependency.
    const producers = new Set(manifest.jobs.map((job) => job.writeSide).filter(Boolean));
    // Absolute: a worktree child would otherwise resolve the cache path against its own cwd. The
    // directory is keyed by the producer's config, because `fabric-x` and `fabric-xc` store
    // different notes for the same ids.
    const writeSideDirs = new Map();
    for (const job of manifest.jobs)
      if (producers.has(job.id))
        // Plan 210: a producer may name its own key (suite, config, write-side switches, product bytes).
        writeSideDirs.set(job.id, resolve(`${WRITE_SIDE_CACHE}/${job.snapshotKey ?? (await writeSideCacheDir({ config: job.config }))}`));
    const writeSideDir = (jobId) => writeSideDirs.get(jobId) ?? null;
    const pushResult = (row) => manifest.results.push(row);
    const productHashes = new Map();
    const productHashFor = (cwd) => {
      const root = resolve(cwd ?? ".");
      if (!productHashes.has(root))
        productHashes.set(
          root,
          !cwd && (mode === "gateM3" || mode === "gateMT" || mode === "gateM4" || mode === "gateM41" || mode === "gateM5")
            ? manifest.productHash
            : memoryProductHash(root, null),
        );
      return productHashes.get(root);
    };
    const jobArgv = (job, attempt, maxInput) => {
      // Plan 217 Task 6: a live long-session job (gate M-1), from this tree or the pinned OM-before worktree (`job.cwd`).
      if (job.kind === "long-session")
        return [
          "timeout",
          job.wallTimeCapHours ? `${Math.ceil(job.wallTimeCapHours * 3600)}s` : spec.timeout,
          "bun",
          "scripts/memory-bench/work-outcome/long-session-live.mjs",
          "--job",
          job.id,
          "--model",
          `${job.provider}/${job.model}`,
          "--arm",
          job.arm,
          "--partition",
          job.subset,
          "--max-input-tokens",
          String(maxInput),
          "--output",
          attempt.output,
          "--state-dir",
          resolve(job.stateDir),
          ...(job.personaLimit ? ["--personas", String(job.personaLimit)] : []),
          // Plan 218 Task 6 (gate M-2): the family, the gate and the repeat; gate M-1's jobs pass none of them.
          ...(job.gate && job.gate !== "M-1"
            ? [
                "--gate",
                job.gate,
                "--family",
                job.workFamily ?? job.suite,
                "--repeat",
                String(job.repeat ?? 1),
                ...(job.maxOutputTokens ? ["--max-output-tokens", String(job.maxOutputTokens)] : []),
              ]
            : []),
        ];
      // Plan 219 Task 7: a gate M-3 script job (the live multi-session lifecycle, AMA-Bench) with its own fixed argv.
      if (job.kind === "m3-script")
        return [
          "timeout",
          job.wallTimeCapHours ? `${Math.ceil(job.wallTimeCapHours * 3600)}s` : spec.timeout,
          "bun",
          job.script,
          "--job",
          job.id,
          ...job.args,
          "--max-input-tokens",
          String(maxInput),
          "--output",
          attempt.output,
        ];
      // Plan 209 Task 6: a work-outcome job is its own child (`work-outcome/live.mjs`), under the same journal.
      if (job.kind === "work-outcome")
        return [
          "timeout",
          job.wallTimeCapHours ? `${Math.ceil(job.wallTimeCapHours * 3600)}s` : spec.timeout,
          "bun",
          ...workOutcomeArgv(job, { output: attempt.output, maxInput }),
        ];
      const argv = [
        "timeout",
        job.wallTimeCapHours ? `${Math.ceil(job.wallTimeCapHours * 3600)}s` : spec.timeout,
        "bun",
        "--preload",
        "./scripts/memory-bench/variants.mjs",
        "scripts/memory-bench/run.mjs",
        "--suite",
        job.suite,
        "--config",
        job.config,
        "--provider",
        job.provider ?? "opencode-go",
        "--model",
        job.model ?? "mimo-v2.5",
        "--judges",
        job.judges ?? "opencode-go/mimo-v2.5,hyper/deepseek-v4-flash",
        "--max-input-tokens",
        String(maxInput),
        "--output",
        attempt.output,
      ];
      // A paired comparison must never share answer/judge checkpoints between its arms.
      if (job.answersDir) argv.push("--answers-dir", resolve(job.answersDir));
      if (job.judgeCacheDir) argv.push("--judge-cache-dir", resolve(job.judgeCacheDir));
      if (job.judgeText) argv.push("--judge-text");
      if (job.interleaveAbilities) argv.push("--interleave-abilities");
      if (job.finalTurnAnswer) argv.push("--final-turn-answer");
      if (job.maintainBeforeAnswer) argv.push("--maintain-before-answer");
      if (job.strictQuestions) argv.push("--strict-questions");
      const writeOnly = producers.has(job.id);
      if (profile && !writeOnly) {
        argv.push(
          "--subset",
          profile.subset,
          "--phase",
          profile.phase,
          "--label-injections",
          profile.labelInjections,
          "--concurrency",
          String(manifest.concurrency?.concurrency ?? profile.concurrency),
        );
      } else {
        argv.push(...labelInjectionsArg(job, { acceptance: mode.startsWith("acceptance") }));
        if (job.subset) argv.push("--subset", job.subset);
      }
      // A `writeSide` producer builds the store and stops: its answers are never scored, and the
      // read arm that names it pays for the answers once (plan 188.9 Task 9).
      if (writeOnly) argv.push("--phase", "write");
      if (job.freeOnly) argv.push("--free-only");
      // A bounded smoke is a question filter on the approved job, not a different job.
      if (job.maxQuestions) argv.push("--max-questions", String(job.maxQuestions));
      if (job.boundedWire) argv.push("--bounded-wire");
      if (job.freeProductOnly) argv.push("--free-product-only");
      if (job.maxOutputTokens) argv.push("--max-output-tokens", String(job.maxOutputTokens));
      if (job.maxQuestions) argv.push("--max-questions", String(job.maxQuestions));
      if (job.concurrency) argv.push("--concurrency", String(job.concurrency));
      if (job.ability) argv.push("--ability", job.ability);
      // Plan 219 Task 7: the STM/Rehearsal worker route of a `full-r` job, and its store snapshots for plan 219.1.
      if (job.worker) argv.push("--worker", job.worker);
      if (job.questionIds) argv.push("--question-ids", job.questionIds.join(","));
      if (job.writeSnapshot) argv.push("--write-snapshot", resolve(adevStoreDir(job, manifest)));
      // Plan 219.1 Task 9: a read-time arm answers from another full-r job's per-conversation stores (shared ingest).
      if (job.seedSnapshot) argv.push("--seed-snapshot", resolve(job.seedSnapshot));
      if (job.seed) argv.push("--seed", String(job.seed));
      for (const spec of job.ablate ?? []) argv.push("--ablate", spec);
      argv.push(...ontologyJobArgs(job));
      if (job.reuse) {
        argv.push("--reuse-from", job.reuse.from);
        if (job.reuse.fallback === "run") argv.push("--reuse-fallback", "run");
      }
      if (producers.has(job.id)) argv.push("--write-snapshot", writeSideDir(job.id));
      if (job.writeSide) argv.push("--seed-snapshot", writeSideDir(job.writeSide));
      return argv;
    };
    let quotaHalted = false;
    let routeHalted = false;
    const runJob = async (job) => {
      if (quotaHalted || routeHalted) return { halt: true };
      const retained = mode === "baseline202" ? await assertBaselineContinuation(job) : null;
      if (job.retainedCompletion) {
        pushResult({
          id: job.id,
          status: "completed",
          reused: true,
          source: job.retainedCompletion.path,
          usageComplete: retained.usageComplete !== false,
          charged: 0,
          chargedInPriorCampaign: true,
        });
        return;
      }
      // Plan 210 waves: a job outside the active waves stays in the journal untouched and is reported deferred.
      if (spec.deferJob && (await spec.deferJob(job))) {
        pushResult({ id: job.id, status: "deferred", wave: job.wave });
        return;
      }
      const productHash = await productHashFor(job.cwd);
      const latest = latestAttempt(journal, job.id);
      if (latest?.status === "completed" && latest.output && existsSync(latest.output)) {
        const completed = JSON.parse(await readFile(latest.output, "utf8"));
        if (completed.productHash !== productHash && !(job.cwd && !completed.productHash))
          throw new Error("MemoryBenchProduct: completed attempt uses a different product; start a new journal");
        pushResult({
          id: job.id,
          attemptId: latest.attemptId,
          status: "completed",
          usageComplete: latest.usageComplete === true,
          reused: true,
          charged: attemptCharge(latest),
        });
        return;
      }
      // Plan 223 Task 1: a job this phase finished under an earlier manifest (a harness-only commit) is not paid again.
      const earlier = await spec.finishedJob?.(job);
      if (earlier) {
        pushResult({
          id: job.id,
          attemptId: earlier.attemptId,
          status: "completed",
          reused: true,
          source: earlier.output,
          charged: 0,
          chargedInPriorCampaign: true,
        });
        return;
      }
      if (mode !== "task6" && latest?.status === "token-ceiling") {
        pushResult({ id: job.id, attemptId: latest.attemptId, status: "token-ceiling", reused: true });
        return;
      }
      if (latest?.status === "failed-permanent") {
        // The refusal is in the attempt's report; rerunning it would only spend quota again.
        pushResult({ id: job.id, attemptId: latest.attemptId, status: "unsupported", cause: latest.cause ?? null, reused: true });
        return;
      }
      // A spent quota window says nothing about the arm; those attempts are re-run, not counted.
      if (
        journal.attempts.filter(
          (attempt) => attempt.jobId === job.id && !isBudgetQuotaCause(attempt.cause) && !retryUncounted(spec, attempt),
        ).length >= spec.maxAttempts
      ) {
        pushResult({ id: job.id, status: "attempts-exhausted" });
        return;
      }
      // A read-side arm never runs without its write side; the snapshot is never rebuilt silently.
      if (job.writeSide) {
        const producer = latestAttempt(journal, job.writeSide);
        const directory = writeSideDir(job.writeSide);
        const snapshotPresent = Boolean(directory) && existsSync(directory) && (await readdir(directory)).length > 0;
        // Plan 210: a reader started beside its producer waits for it (the producer is queued first) instead of skipping.
        if (spec.freeRouteRetries && writeSideUnavailable(job, { producer, snapshotPresent })) {
          const final =
            producer?.status === "failed-permanent" ||
            manifest.results.some(
              (row) =>
                row.id === job.writeSide &&
                ["completed", "attempts-exhausted", "unsupported", "transient-exhausted", "setup-failure", "token-ceiling"].includes(
                  row.status,
                ),
            );
          if (!final) {
            await new Promise((resolve) => setTimeout(resolve, Number(process.env.PRISM_MEMORY_BENCH_WRITE_SIDE_POLL_MS ?? 60_000)));
            return runJob(job);
          }
        }
        if (writeSideUnavailable(job, { producer, snapshotPresent })) {
          pushResult({ id: job.id, status: "write-side-missing", writeSide: job.writeSide });
          console.error(`skip ${job.id}: write side ${job.writeSide} is not completed or not cached`);
          return;
        }
      }
      // Plan 210 (paid C-1): the account balance gate. It waits out a closed usage window and halts on a spent allowance.
      if (spec.beforeJob) {
        const gate = await spec.beforeJob(job);
        if (gate?.halt) {
          journal.status = gate.status ?? "budget-exhausted";
          await saveJournal(journalPath, journal);
          console.error(`halt ${job.id}: ${gate.reason}`);
          return { halt: true };
        }
      }
      const available = availableTokens(journal);
      const maxInput = maxInputFor(job, available);
      if (maxInput < 100_000) {
        journal.status = "token-ceiling";
        await saveJournal(journalPath, journal);
        return { halt: true };
      }
      const armRevision = manifest.productRevision?.[job.role] ?? process.env.PRISM_MEMORY_BENCH_SOURCE ?? productHash;
      const stem = `${spec.outputPrefix ?? (mode === "task6" ? "v2" : "final")}-${job.id.replace(/[\\/]/g, "-")}`;
      const scriptJob = ["long-session", "m3-script", "work-outcome"].includes(job.kind);
      const qaJob = !scriptJob && job.suite !== "lifecycle" && !producers.has(job.id);
      const priorPath = latest?.output && existsSync(latest.output) ? latest.output : job.resumeCheckpoint?.path;
      const resumeCandidates = qaJob
        ? [...new Set([...(priorPath ? [resolve(priorPath)] : []), ...(await checkpointReports(spec.evidence, stem, productHash))])]
        : [];
      const attemptNumber = journal.attempts.filter((item) => item.jobId === job.id).length;
      let output = resolve(spec.evidence, `${stem}${attemptNumber > 0 ? `-${attemptNumber + 1}` : ""}.json`);
      // A new journal restarts attempt numbering. Preserve the earlier report and its billing evidence.
      if (
        mode === "gateM3" ||
        mode === "gateMT" ||
        mode === "gateMTD" ||
        mode === "gateADev" ||
        mode === "gateM4" ||
        mode === "gateM41" ||
        mode === "gateM5" ||
        mode === "read222R3" ||
        existsSync(output)
      )
        output = resolve(spec.evidence, `${stem}-${BigInt(`0x${randomBytes(8).toString("hex")}`)}.json`);
      const variants = historicalVariants(job.ablate ?? []);
      await variantProvenance(variants);
      const attempt = reserveAttempt(journal, { jobId: job.id, output, maxInputTokens: maxInput });
      await saveJournal(journalPath, journal);
      const ownAttempt = () => journal.attempts.find((item) => item.attemptId === attempt.attemptId);
      const argv = jobArgv(job, attempt, maxInput);
      for (const path of resumeCandidates) argv.push("--resume-candidate", path);
      const log = openSync(join(spec.logs, `${basename(output, ".json")}.log`), "w");
      const child = Bun.spawn(argv, {
        cwd: job.cwd ?? process.cwd(),
        env: {
          ...process.env,
          PRISM_MEMORY_BENCH_VARIANTS: JSON.stringify(variants),
          // The report's revision is the product bytes, so a harness commit cannot orphan a checkpoint.
          PRISM_MEMORY_BENCH_SOURCE: armRevision,
          PRISM_MEMORY_BENCH_PRODUCT_HASH: productHash,
          PRISM_MEMORY_BENCH_HALT_ON_QUOTA: spec.haltOnQuotaWindow ? "1" : "0",
          PRISM_MEMORY_BENCH_PYTHON: resolve(process.env.PRISM_MEMORY_BENCH_PYTHON ?? ".cache/memory-bench/python/bin/python3"),
          PRISM_MEMORY_BENCH_JOURNAL: journalPath,
          PRISM_MEMORY_BENCH_ATTEMPT: attempt.attemptId,
          ...spec.childEnv?.(job),
        },
        stdout: log,
        stderr: log,
      });
      children.add(child);
      console.log(`start ${attempt.attemptId}; cap=${maxInput}; remaining=${availableTokens(journal)}`);
      const exit = await child.exited;
      children.delete(child);
      closeSync(log);
      if (spec.afterJob) await spec.afterJob(job);
      if (existsSync(attempt.output)) {
        const report = JSON.parse(await readFile(attempt.output, "utf8"));
        // Plan 223 Task 1: a job stopped by its own cash cap is done; it is no quota window and stops no other job.
        const ownStop = report.status === "completed" ? null : (spec.jobFailure?.(job) ?? null);
        const permanent =
          ownStop ??
          permanentFailure(report) ??
          (spec.freeRouteRetries
            ? (deterministicFailure(report) ??
              (stalledJob([...(await priorReports(journal, job.id, attempt.attemptId)), report]) ? "stalled-no-progress" : null))
            : null);
        const dailyQuota = dailyFreeQuotaFailure(report);
        const resumedPath = resumeCandidates[report.resumedFrom?.candidate];
        const attemptUsage = incrementalAttemptUsage(report, resumedPath ? JSON.parse(await readFile(resumedPath, "utf8")) : null);
        const quotaWindow =
          !dailyQuota &&
          !ownStop &&
          (quotaWindowFailure(report) ||
            (mode === "baseline202" && /429|402|quota|free.models.per.day/i.test(report.failure?.message ?? "")));
        // Plan 210 (free routes, owner 2026-11-07): any non-deterministic failure is an interruption, retried from the
        // checkpoint; only a classified permanent refusal stops a job.
        const transient =
          (SCREEN_MODES.has(mode) || spec.retryTransient !== undefined) &&
          !ownStop &&
          !dailyQuota &&
          !quotaWindow &&
          (transientFailure(report) || (spec.freeRouteRetries === true && freeRouteInterruption(report)));
        reconcileAttempt(journal, attempt.attemptId, {
          status: dailyQuota
            ? "quota-daily"
            : quotaWindow || transient
              ? "abandoned"
              : permanent
                ? "failed-permanent"
                : report.status === "completed" ||
                    (mode === "probe1889" && report.status === "partial") ||
                    // The quick first read stops at its slice on purpose: a slice answered in full is done.
                    (mode === "screen208" && process.env.PRISM_MEMORY_BENCH_208_QUICK === "1" && report.status === "partial") ||
                    // A capped plan 210 job (a smoke or a bounded slice) that answered its cap is done.
                    (spec.freeRouteRetries === true && Boolean(job.maxQuestions) && report.status === "partial")
                  ? "completed"
                  : report.status === "token-ceiling"
                    ? "token-ceiling"
                    : "failed",
          cause: dailyQuota ? "quota-daily" : quotaWindow ? "quota-window" : transient ? "transient" : (permanent ?? undefined),
          ...attemptUsage,
        });
        pushResult({
          id: job.id,
          attemptId: attempt.attemptId,
          answersDir: job.answersDir,
          status: dailyQuota
            ? "quota-daily"
            : quotaWindow
              ? "quota-pause"
              : transient
                ? "transient-retry"
                : permanent
                  ? "unsupported"
                  : report.status,
          cause: dailyQuota
            ? "quota-daily"
            : quotaWindow
              ? "quota-window"
              : transient
                ? "transient"
                : (permanent ?? report.failure?.message ?? null),
          usageComplete: attemptUsage.usageComplete,
          charged: attemptCharge(ownAttempt()),
        });
      } else {
        // Reserve, do not refund: a child can spend before it writes any report.
        reconcileAttempt(journal, attempt.attemptId, {
          status: "setup-failure",
          inputTokens: attempt.reservedInputTokens,
          usageComplete: false,
        });
        pushResult({ id: job.id, attemptId: attempt.attemptId, status: "setup-failure", exit, usageComplete: false });
        console.error(`failed ${attempt.attemptId}; no report (exit ${exit}); reserved ${attempt.reservedInputTokens}`);
        // Plan 210: a child killed by the host (OOM, signal) before its first report write is retried a bounded number
        // of times; repeated setup failures mean broken arguments and halt as before.
        if (quotaHalted || routeHalted) {
          await saveJournal(journalPath, journal);
          return { halt: true };
        }
        if (spec.freeRouteRetries) {
          const setups = journal.attempts.filter((item) => item.jobId === job.id && item.status === "setup-failure").length;
          if (setups <= SETUP_RETRIES) {
            await saveJournal(journalPath, journal);
            await new Promise((resolve) => setTimeout(resolve, transientCooldownMs(setups)));
            return runJob(job);
          }
        }
        // No report means the harness or arguments are broken, not the arm: stop launching new
        // arms, but let the running siblings reconcile. A rerun resumes from the journal.
        journal.status = "setup-failure";
        await saveJournal(journalPath, journal);
        return { halt: true };
      }
      if (quotaHalted || routeHalted) {
        await saveJournal(journalPath, journal);
        return { halt: true };
      }
      if (ownAttempt()?.cause === "model-unavailable" && spec.haltOnRouteUnavailable) {
        routeHalted = true;
        journal.status = "route-unavailable";
        await saveJournal(journalPath, journal);
        console.error(`halt ${attempt.attemptId}: route disappeared mid-gate; owner must choose to re-run on one route or stop`);
        return { halt: true };
      }
      if (ownAttempt()?.cause === "quota-daily") {
        // A daily cap reopens once: halt, keep the attempt out of the attempt budget, and let a
        // rerun continue from the answers/judge checkpoints the finished questions already wrote.
        journal.status = "quota-daily";
        journal.resumeAfter = nextDailyReset().toISOString();
        await saveJournal(journalPath, journal);
        // Plan 210 (free routes): wait for the reset in place and continue, so an unattended campaign loses wall time only.
        if (spec.freeRouteRetries) {
          const waitMs = Math.max(60_000, Date.parse(journal.resumeAfter) - Date.now() + 120_000);
          console.error(`pause ${attempt.attemptId}: daily free-model cap; resuming after ${journal.resumeAfter}`);
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.PRISM_MEMORY_BENCH_DAILY_PAUSE_MS ?? waitMs)));
          journal.status = "active";
          await saveJournal(journalPath, journal);
          return runJob(job);
        }
        console.error(`halt ${attempt.attemptId}: daily free-model cap reached; resume after ${journal.resumeAfter}`);
        return { halt: true };
      }
      if (ownAttempt()?.cause === "quota-window") {
        // Plan 219 Task 7 (owner, 2026-11-30: "Go on till you hit quota limits"): a usage limit ends the campaign.
        if (spec.haltOnQuotaWindow) {
          quotaHalted = true;
          journal.status = "quota-exhausted";
          await saveJournal(journalPath, journal);
          console.error(`halt ${attempt.attemptId}: provider usage limit reached; the jobs not run read missing`);
          return { halt: true };
        }
        if (mode === "baseline202") {
          journal.status = "quota-unavailable";
          await recordBaselineQuota(attempt.attemptId);
          await saveJournal(journalPath, journal);
          return { halt: true };
        }
        const pauseMs = Number(process.env.PRISM_MEMORY_BENCH_QUOTA_PAUSE_MS ?? 900_000);
        journal.status = "quota-pause";
        await saveJournal(journalPath, journal);
        console.error(`pause ${attempt.attemptId}: quota window closed; waiting ${Math.round(pauseMs / 60000)} min`);
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        // The plan 208 and 209 screens re-run the same job from its checkpoint instead of leaving it for a later campaign.
        if (SCREEN_MODES.has(mode)) {
          journal.status = "active";
          await saveJournal(journalPath, journal);
          return runJob(job);
        }
        return;
      }
      if (ownAttempt()?.cause === "transient") {
        const count = journal.attempts.filter((item) => item.jobId === job.id && item.cause === "transient").length;
        if (count > (spec.freeRouteRetries ? FREE_ROUTE_RETRY_LIMIT : (spec.retryTransient ?? transientRetryLimit()))) {
          console.error(`give up ${attempt.attemptId}: ${count} transient failures`);
          pushResult({ id: job.id, attemptId: attempt.attemptId, status: "transient-exhausted" });
          await saveJournal(journalPath, journal);
          return;
        }
        const waitMs = transientCooldownMs(count);
        console.error(
          `retry ${attempt.attemptId}: transient provider fault (${count}); re-running from checkpoint in ${Math.round(waitMs / 60000)} min`,
        );
        await saveJournal(journalPath, journal);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return runJob(job);
      }
      console.log(`end ${attempt.attemptId}; charged=${attemptCharge(ownAttempt())}; remaining=${availableTokens(journal)}`);
      await saveJournal(journalPath, journal);
    };
    await runArmPool(orderJobs(manifest.jobs), parallelArms, runJob);
    if (mode === "probe1889") await writeProbeReport1889(journal, manifest);
    if (mode === "screen1889") await writeScreenVerdict1889(journal, manifest);
    if (mode === "screenA18810") await writeScreenAVerdict(journal, manifest);
    if (journal.status === "active") journal.status = "finished";
    await saveJournal(journalPath, journal);
    if (spec.postflight) await spec.postflight(manifest, journal);
    if (spec.summaryKind) {
      const cacheStability = await cacheProbeRows(spec.evidence);
      const summary = {
        kind: spec.summaryKind,
        journal: {
          campaignId: journal.campaignId,
          status: journal.status,
          ceiling: journal.ceiling,
          spend: journalSpend(journal),
          attempts: journal.attempts.map(({ attemptId, jobId, status, usageComplete, reservedInputTokens, confirmedInputTokens }) => ({
            attemptId,
            jobId,
            status,
            usageComplete: usageComplete === true,
            reservedInputTokens,
            confirmedInputTokens: confirmedInputTokens ?? null,
          })),
        },
        ...(cacheStability.length ? { cacheStability } : {}),
        results: manifest.results,
      };
      await writeFile(manifest.summaryPath ?? spec.summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
    }
  } finally {
    stopChildren();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await releaseCampaignLock(lockPath);
  }
}

/**
 * Where a job keeps its ingested stores. Gate A-dev keys them by the build, as it keys its answers: after a product fix an
 * older ingest must not be read (the second smoke answered from the first one's store). Other gates' paths are unchanged.
 */
export const adevStoreDir = (job, manifest) =>
  job.gate === "A-dev" ? join(job.writeSnapshot, manifest.productRevision[job.role].slice(0, 16)) : job.writeSnapshot;

/**
 * Plan 220.1 Task 8: the flags this entry reads, and the ones that take a value. Anything else is refused before any
 * manifest is read or job reserved (`campaign_refuses_unknown_flag`): a misspelt flag never silently runs the default.
 */
export const CAMPAIGN_FLAGS = Object.freeze({
  valued: Object.freeze(["--plan", "--gate", "--partition", "--parallel-arms", "--leg"]),
  switches: Object.freeze([
    "--manifest",
    "--pilot",
    "--smoke",
    "--deferred",
    "--long",
    "--rerun",
    "--rerun2",
    "--screen",
    "--baseline-202",
    "--task5",
    "--task5-smoke",
    "--acceptance",
    "--acceptance-188.8",
    "--acceptance-188.9",
    "--acceptance-188.9-probe",
    "--acceptance-188.9-screen",
    "--acceptance-188.10",
    "--acceptance-188.10-screen-a",
  ]),
});
export function assertCampaignArgv(argv) {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (CAMPAIGN_FLAGS.valued.includes(arg)) {
      if (argv[index + 1] === undefined || argv[index + 1].startsWith("--")) throw new Error(`MemoryBenchArguments: ${arg} needs a value`);
      index += 1;
    } else if (!CAMPAIGN_FLAGS.switches.includes(arg)) throw new Error(`MemoryBenchArguments: unknown flag ${arg}`);
  }
  if (argv.includes("--pilot") && !(argv.includes("--gate") && argv[argv.indexOf("--gate") + 1] === "M-4.1"))
    throw new Error("MemoryBenchArguments: --pilot belongs to --gate M-4.1");
  if (argv.includes("--leg") && !(argv.includes("--gate") && argv[argv.indexOf("--gate") + 1] === "A-dev"))
    throw new Error("MemoryBenchArguments: --leg belongs to --gate A-dev");
  if (argv.includes("--deferred") && !(argv.includes("--gate") && argv[argv.indexOf("--gate") + 1] === "M-T"))
    throw new Error("MemoryBenchArguments: --deferred belongs to --gate M-T");
  if (argv.includes("--long") && !(argv.includes("--gate") && argv[argv.indexOf("--gate") + 1] === "M-5"))
    throw new Error("MemoryBenchArguments: --long belongs to --gate M-5");
  if (argv.includes("--long") && (argv.includes("--rerun") || argv.includes("--rerun2")))
    throw new Error("MemoryBenchArguments: --long takes only --smoke beside it");
  if (
    argv.includes("--smoke") &&
    !argv.includes("--deferred") &&
    !(argv.includes("--gate") && ["M-5", "A-dev"].includes(argv[argv.indexOf("--gate") + 1]))
  )
    throw new Error("MemoryBenchArguments: --smoke belongs to --gate M-5, --gate A-dev or --gate M-T --deferred");
  for (const flag of ["--rerun", "--rerun2"]) {
    const gate = argv.includes("--gate") ? argv[argv.indexOf("--gate") + 1] : undefined;
    const allowed = flag === "--rerun" ? gate === "M-5" || gate === "R3" || gate === "K-1" : gate === "M-5";
    if (argv.includes(flag) && !allowed)
      throw new Error(
        `MemoryBenchArguments: ${flag} belongs to ${flag === "--rerun" ? "--gate M-5, --gate R3 or --gate K-1" : "--gate M-5"}`,
      );
  }
  if (["--smoke", "--rerun", "--rerun2"].filter((flag) => argv.includes(flag)).length > 1)
    throw new Error("MemoryBenchArguments: --smoke, --rerun and --rerun2 are separate phases");
  return argv;
}

if (import.meta.main) {
  try {
    assertCampaignArgv(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exit(1);
  }
  const planArg = process.argv.includes("--plan") ? process.argv[process.argv.indexOf("--plan") + 1] : undefined;
  const gateArg = process.argv.includes("--gate") ? process.argv[process.argv.indexOf("--gate") + 1] : undefined;
  if (planArg === "memory-model" && !["M-1", "M-2", "M-3", "M-T", "M-4", "M-4.1", "M-5", "A-dev"].includes(gateArg)) {
    console.error(
      `MemoryBenchArguments: --plan memory-model supports --gate M-1, M-2, M-3, M-T, M-4, M-4.1, M-5 or A-dev (got ${gateArg ?? "none"})`,
    );
    process.exit(1);
  }
  const mode =
    planArg === "memory-model"
      ? gateArg === "A-dev"
        ? "gateADev"
        : gateArg === "M-5"
          ? "gateM5"
          : gateArg === "M-4.1"
            ? "gateM41"
            : gateArg === "M-4"
              ? "gateM4"
              : gateArg === "M-T"
                ? process.argv.includes("--deferred")
                  ? "gateMTD"
                  : "gateMT"
                : gateArg === "M-3"
                  ? "gateM3"
                  : gateArg === "M-2"
                    ? "gateM2"
                    : "gateM1"
      : (planArg === "222" || planArg === "208") && gateArg === "K-1"
        ? "screen222"
        : planArg === "222" && gateArg === "R3"
          ? "read222R3"
          : planArg === "210"
            ? "campaign210"
            : planArg === "208"
              ? "screen208"
              : planArg === "209"
                ? "screen209"
                : process.argv.includes("--baseline-202")
                  ? "baseline202"
                  : process.argv.includes("--task5")
                    ? "task5"
                    : process.argv.includes("--task5-smoke")
                      ? "task5-smoke"
                      : process.argv.includes("--acceptance-188.10-screen-a")
                        ? "screenA18810"
                        : process.argv.includes("--acceptance-188.10")
                          ? "acceptance18810"
                          : process.argv.includes("--acceptance-188.9-probe")
                            ? "probe1889"
                            : process.argv.includes("--acceptance-188.9-screen")
                              ? "screen1889"
                              : process.argv.includes("--acceptance-188.9")
                                ? "acceptance1889"
                                : process.argv.includes("--acceptance-188.8")
                                  ? "acceptance1888"
                                  : process.argv.includes("--acceptance")
                                    ? "acceptance"
                                    : "task6";
  if (mode === "screen222") {
    // Plan 222 Tasks 3 & 7 read the development partition only; held-out reads belong to gate A (plan 223).
    const rerun = process.argv.includes("--rerun");
    if (rerun) process.env.PRISM_MEMORY_BENCH_222_K1_RERUN = "1";
    const { assertScreen222Partition, screen222Phase, writeScreen222Manifest } = await import("./ontology-screen.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertScreen222Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeScreen222Manifest({ rerun });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${screen222Phase(rerun).manifestPath}`);
      process.exit(0);
    }
  }
  if (mode === "screen208") {
    // Plan 208 reads the development partition only; held-out reads belong to plan 210 Task 9's manifest.
    const { assertScreen208Partition, writeScreen208Manifest } = await import("./ontology-screen.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertScreen208Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeScreen208Manifest();
      console.log(
        `manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; docs/_evidence/memory-bench/208/screen/development-screen-manifest.json`,
      );
      process.exit(0);
    }
  }
  if (mode === "screen209") {
    // Plan 209 reads the work-outcome and plan 202 development partitions only; held-out reads are plan 210 Task 9's.
    const { assertScreen209Partition, writeScreen209Manifest, SCREEN209_MANIFEST } = await import("./work-outcome/screen.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertScreen209Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeScreen209Manifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${SCREEN209_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "campaign210") {
    // Plan 210 reads the development partitions only; held-out reads are Task 9's.
    const { assertC1Partition, writeC1Manifest, C1_MANIFEST } = await import("./cleanup-campaign.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertC1Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeC1Manifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${C1_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateM1") {
    // Plan 217 Task 6: gate M-1 reads the development partition only; held-out reads are gate A's (plan 223).
    const { assertM1Partition, writeM1Manifest, M1_MANIFEST } = await import("./stm-gate.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertM1Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeM1Manifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${M1_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateM3") {
    // Plan 219 Task 7: gate M-3 reads the development partition only; held-out reads are gate A's (plan 223).
    const { assertM3Partition, writeM3Manifest, M3_MANIFEST } = await import("./rehearsal-gate.mjs");
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    try {
      assertM3Partition(partition);
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const manifest = await writeM3Manifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${M3_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateMT") {
    // Plan 219.1 Task 9: gate M-T reads the development partition only.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`MTPartition: gate M-T reads the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const { writeMTManifest, MT_MANIFEST } = await import("./retrieval-gate.mjs");
      const manifest = await writeMTManifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${MT_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateMTD") {
    // Plan 223 Task 0.5: the deferred rows read the development partition only; `--smoke` runs one persona and one seed.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`DeferredMTPartition: the deferred rows read the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    const phase = process.argv.includes("--smoke") ? "smoke" : "gate";
    process.env.PRISM_MEMORY_BENCH_223_PHASE = phase;
    if (process.argv.includes("--manifest")) {
      const { manifest, path } = await (await import("./deferred-mt.mjs")).writeDmtManifest({ phase });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
      process.exit(0);
    }
  }
  if (mode === "gateADev") {
    // Plan 223 Task 1: gate A-dev reads the development partition only; at most five jobs side by side.
    const { assertAdevArgv, writeAdevManifest } = await import("./dev-check.mjs");
    try {
      const { phase, leg } = assertAdevArgv(process.argv.slice(2));
      process.env.PRISM_MEMORY_BENCH_223_PHASE = phase;
      process.env.PRISM_MEMORY_BENCH_223_LEG = leg;
      if (process.argv.includes("--manifest")) {
        const { manifest, path } = await writeAdevManifest({ phase, leg });
        console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; expected $${manifest.expectedUsd}; ${path}`);
        process.exit(0);
      }
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exit(1);
    }
  }
  if (mode === "gateM4") {
    // Plan 220 Task 8: gate M-4 reads the development partition only.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`M4Partition: gate M-4 reads the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    if (process.argv.includes("--manifest")) {
      const { writeM4Manifest, M4_MANIFEST } = await import("./non-declarative-gate.mjs");
      const manifest = await writeM4Manifest();
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${M4_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateM41") {
    // Plan 220.1 Task 8: gate M-4.1 reads the development partition only; `--pilot` runs Task 9's pilot phase.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`M41Partition: gate M-4.1 reads the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    const pilot = process.argv.includes("--pilot");
    if (pilot) process.env.PRISM_MEMORY_BENCH_2201_PHASE = "pilot";
    if (process.argv.includes("--manifest")) {
      const { writeM41Manifest } = await import("./nondeclarative-gate-41.mjs");
      const { manifest, path } = await writeM41Manifest({ pilot });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
      process.exit(0);
    }
  }
  if (mode === "gateM5") {
    // Plan 221 Task 7: gate M-5 reads the development partition only; `--smoke` runs the owner's smoke first.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`M5Partition: gate M-5 reads the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    const named = ["rerun2", "rerun", "smoke"].find((name) => process.argv.includes(`--${name}`)) ?? "gate";
    const phase = process.argv.includes("--long") ? (named === "smoke" ? "long-smoke" : "long") : named;
    process.env.PRISM_MEMORY_BENCH_221_PHASE = phase;
    if (process.argv.includes("--manifest")) {
      const { writeM5Manifest } = await import("./sleep-gate.mjs");
      const { manifest, path } = await writeM5Manifest({ phase });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${path}`);
      process.exit(0);
    }
  }
  if (mode === "read222R3") {
    // Plan 222 Task 2.1: the R3 re-read reads the development partition only.
    const partition = process.argv.includes("--partition") ? process.argv[process.argv.indexOf("--partition") + 1] : undefined;
    if (partition !== "dev") {
      console.error(`R3Partition: the R3 re-read reads the dev partition only, not ${partition ?? "(none)"}`);
      process.exit(1);
    }
    const rerun = process.argv.includes("--rerun");
    if (rerun) process.env.PRISM_MEMORY_BENCH_222_R3_RERUN = "1";
    if (process.argv.includes("--manifest")) {
      const { writeR3Manifest, R3_MANIFEST, R3_RERUN_MANIFEST } = await import("./r3-reread.mjs");
      const manifest = await writeR3Manifest({ rerun });
      console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} job; ${rerun ? R3_RERUN_MANIFEST : R3_MANIFEST}`);
      process.exit(0);
    }
  }
  if (mode === "gateM2") {
    const error = gateM2Dropped();
    console.error(`${error.name}: ${error.message}`);
    process.exit(1);
  }
  if (process.argv.includes("--manifest") && process.argv.includes("--plan")) {
    const plan = process.argv[process.argv.indexOf("--plan") + 1];
    if (plan !== "202-baseline") throw new Error(`CampaignPlan: unsupported plan ${plan}`);
    await writeReadiness();
    process.exit(0);
  }
  if (process.argv.includes("--manifest")) {
    if (mode === "baseline202") await writeReadiness();
    else if (mode === "screenA18810") await writeScreenAManifest();
    else if (mode === "acceptance18810") await writeAcceptance18810Manifest();
    else if (mode === "probe1889") await writeProbeManifest1889();
    else if (mode === "screen1889") await writeScreenManifest1889();
    else if (mode === "acceptance1889") await writeAcceptance1889Manifest();
    else if (mode === "acceptance1888") await writeAcceptance1888Manifest();
    else if (mode === "acceptance") await writeAcceptanceManifest();
    else if (mode === "task5") await (process.argv.includes("--screen") ? writeTask5ScreenManifest() : writeTask5ComparisonManifest());
    else await writeManifest();
    process.exit(0);
  }
  try {
    const parallelArms = process.argv.includes("--parallel-arms")
      ? Number(process.argv[process.argv.indexOf("--parallel-arms") + 1] ?? NaN)
      : 1;
    await runCampaign(mode, { parallelArms, screen: process.argv.includes("--screen") });
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
