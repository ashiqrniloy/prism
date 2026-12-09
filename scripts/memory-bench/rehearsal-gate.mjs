/**
 * Plan 219 Task 7: gate M-3, live Rehearsal efficacy (rows R1-R6 of `memory-model-criteria.json`), plus the F4
 * diagnosis, the plan 202 Task 17 disposition and plan 210's transfers.
 *
 * Arms (development partitions only):
 * - `full-r`: the plan 219 product: STM + Rehearsal (episodes on) + LTM;
 * - `session`: STM + LTM written only by the agent (no Rehearsal, no exchange capture): the agent-managed baseline;
 * - `P`: LTM only, with exchanges (plan 210's slimmed preset, today's `conversational` LTM);
 * - leave-one-out and reference arms (owner, 2026-11-13): `full-r-noprobation`, `full-r-tiered`, `full-r-nosteps`
 *   (`write.exchange-steps`) and `fold` (plan 218.2 Task 8), on the work-outcome families and the multi-session
 *   lifecycle only.
 *
 * Suites: the work-outcome families (W1-W3 for R2; W5 claims for R3; the safety counters for R4's live leg), the live
 * multi-session lifecycle (R1, store snapshots for plan 219.1), LoCoMo's temporal stratum (R6) and AMA-Bench's
 * development draw (reported beside R5, which waits for MemoryArena or STATE-Bench).
 *
 * Models (owner, 2026-11-30): OpenCode Go; the free `hy4-flash-free` answers, simulates and runs the STM and Rehearsal
 * workers; the paid `muse-spark-1.3-contributor` and `deepseek-v4.1-flash` judge. The owner named no stronger Rehearsal
 * model for `full-r-tiered`; `deepseek-v4.1-flash` is the assistant's choice, recorded as such in the gate record.
 * Budget: no dollar cap: the campaign runs until OpenCode Go's usage limit, then halts (`haltOnQuotaWindow`).
 *
 * Machinery: `campaign.mjs --plan memory-model --gate M-3` (journal, retries that cost only wall time),
 * `acceptance-report.mjs --plan memory-model --gate M-3 --build` (verdicts). The run starts only on the owner's word:
 * `219/gates/owner-gate-m3.json` must say `approved: true` and bind this manifest. Evidence carries ids, counts, scores
 * and hashes only.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import { usageCostUsd } from "./power.mjs";
import {
  assertMemoryModelFixture,
  assertMemoryModelPin,
  MEMORY_MODEL_CRITERIA,
  memoryModelManifestPin,
  ROBUSTNESS_DRAWS,
} from "./robustness.mjs";
import { M3_WORK_ARMS } from "./work-outcome/memory-arms.mjs";

const AMA_DRAW = JSON.parse(await readFile(new URL("./work-outcome-ama-bench.json", import.meta.url), "utf8"));
const AMA_SMOKE_EPISODE = AMA_DRAW.abilities.dev.TEXT2SQL[0];

import { catalogPaidRoutes } from "./run.mjs";
import { reportUsage } from "./usage.mjs";

export const M3_PLAN = 219;
export const M3_TASK = 7;
export const M3_GATE_ID = "M-3";
export const M3_PARTITION = "dev";
export const M3_EVIDENCE = "docs/_evidence/memory-bench/219";
export const M3_RUNS = `${M3_EVIDENCE}/runs`;
export const M3_GATE = `${M3_EVIDENCE}/gates/owner-gate-m3.json`;
export const M3_DIR = "docs/_evidence/memory-bench/memory-model/M-3";
export const M3_MANIFEST = `${M3_DIR}/manifest.json`;
export const M3_EXECUTION_MANIFEST = `${M3_RUNS}/execution-manifest-paid.json`;
export const M3_CACHE = ".cache/memory-bench/219";
/** The paid continuation's journal and report prefix (the free phase kept `journal.json` and `run-219-m3`). */
export const M3_JOURNAL = `${M3_CACHE}/journal-paid.json`;
export const M3_OUTPUT_PREFIX = "run-219-m3p";
export const M3_PROVIDER = "opencode-go";

/**
 * The routes. Owner, 2026-11-30: the free `hy4-flash-free` for the answer, simulator and workers. OpenCode Go withdrew
 * that route on 2026-12-01 (400 "Model hy4-flash-free isn't included in OpenCode Go"); owner, 2026-12-01: "Continue on
 * hy4-flash, keep free rows". The paid `hy4-flash` runs everything not finished on the free route, and the free
 * phase's finished reports are carried (`M3_FREE_PHASE`).
 */
export const M3_MODEL = Object.freeze({ key: "hy4f", provider: M3_PROVIDER, model: "hy4-flash", family: "hy", free: false });
export const M3_WORKER = `${M3_PROVIDER}/hy4-flash`;
export const M3_SIMULATOR = `${M3_PROVIDER}/hy4-flash`;
/** The free phase: manifest 21fa4e22 (owner-approved 2026-11-30), its route, report prefix and the jobs it finished. */
export const M3_FREE_PHASE = Object.freeze({
  manifestHash: "21fa4e2237cec3022896b63217f1c415dee71a982e13d8059a7033fc80d827ca",
  route: `${M3_PROVIDER}/hy4-flash-free`,
  key: "hy4",
  outputPrefix: "run-219-m3",
  journal: `${M3_CACHE}/journal.json`,
  withdrawn: '2026-12-01 ~01:00 +06: OpenCode Go answered 400 "Model hy4-flash-free isn\'t included in OpenCode Go"',
  /**
   * Carried reports: the three work-outcome decision arms and LoCoMo P (completed), and the partial LoCoMo full-r (its
   * scored questions) and lifecycle full-r (its finished seeds) reports.
   */
  carried: Object.freeze([
    "work-outcome.full-r",
    "work-outcome.session",
    "work-outcome.P",
    "locomo.P",
    "locomo.full-r",
    "multi-session-lifecycle.full-r",
  ]),
});
const freeReportPath = (key) => `${M3_RUNS}/${M3_FREE_PHASE.outputPrefix}-219-m3.${M3_FREE_PHASE.key}.${key}.json`;
const readCarried = (key) => (existsSync(freeReportPath(key)) ? JSON.parse(readFileSync(freeReportPath(key), "utf8")) : null);
/** LoCoMo questions the free full-r job scored; the paid jobs answer the rest, so every R6 pair is on one route. */
const FREE_LOCOMO_SCORED = Object.freeze(
  (readCarried("locomo.full-r")?.results ?? []).filter((row) => row.outcome === "scored").map((row) => row.id),
);
/** Lifecycle seeds the free full-r job finished; the paid job runs the rest. */
const FREE_LIFECYCLE_SEEDS = Object.freeze((readCarried("multi-session-lifecycle.full-r")?.seeds ?? []).map((seed) => seed.seed));
/** `full-r-tiered`'s Rehearsal route: the assistant's choice (the owner named none), a paid route. */
export const M3_TIERED_REHEARSAL = `${M3_PROVIDER}/deepseek-v4.1-flash`;
export const M3_JUDGES = Object.freeze([`${M3_PROVIDER}/muse-spark-1.3-contributor`, `${M3_PROVIDER}/deepseek-v4.1-flash`]);
export const M3_ROUTES = Object.freeze([
  ...new Set([`${M3_MODEL.provider}/${M3_MODEL.model}`, M3_WORKER, M3_SIMULATOR, M3_TIERED_REHEARSAL, ...M3_JUDGES, M3_FREE_PHASE.route]),
]);

/** The arms per suite. The decision arms come first in every list; the rest are reported beside them. */
export const M3_SUITE_ARMS = Object.freeze({
  "work-outcome": Object.freeze(["full-r", "session", "P", "full-r-noprobation", "full-r-nosteps", "full-r-tiered", "fold"]),
  "multi-session-lifecycle": Object.freeze(["full-r", "full-r-noprobation", "full-r-tiered"]),
  locomo: Object.freeze(["full-r", "P"]),
  "ama-bench": Object.freeze(["full-r", "P"]),
});
/** Each suite's comparator: the arm every other arm is paired against. */
export const M3_COMPARATORS = Object.freeze({
  "work-outcome": "session",
  "multi-session-lifecycle": "full-r",
  locomo: "P",
  "ama-bench": "P",
});

/** Per-job caps: input tokens (the journal reservation) and wall time. The quota bounds money. */
export const M3_CAPS = Object.freeze({
  maxInputTokens: {
    "work-outcome": 80_000_000,
    "multi-session-lifecycle": 200_000_000,
    locomo: 60_000_000,
    "ama-bench": 120_000_000,
    "f4.beam-100k": 80_000_000,
    "f4.locomo": 30_000_000,
    "f4.longmemeval-m": 60_000_000,
  },
  wallTimeCapHours: { "work-outcome": 30, "multi-session-lifecycle": 48, locomo: 24, "ama-bench": 36, f4: 24 },
  concurrency: 2,
  judgeCalls: 600,
});
export const M3_CEILING = 3_000_000_000;

/**
 * The paid continuation's sittings, decision rows first, so a quota stop leaves the gate rows. The free phase ran
 * R2-R4 (work-outcome full-r, session, P), LoCoMo P, half of LoCoMo full-r and four lifecycle seeds.
 */
export const M3_SITTINGS = Object.freeze([
  { sitting: 1, rows: ["R1", "R6"], jobs: ["multi-session-lifecycle.full-r", "locomo.full-r", "locomo.P"] },
  { sitting: 2, rows: ["R5 (beside)"], jobs: ["ama-bench.full-r", "ama-bench.P"] },
  {
    sitting: 3,
    rows: ["leave-one-out"],
    jobs: [
      "work-outcome.full-r-noprobation",
      "work-outcome.full-r-nosteps",
      "work-outcome.full-r-tiered",
      "work-outcome.fold",
      "multi-session-lifecycle.full-r-noprobation",
      "multi-session-lifecycle.full-r-tiered",
    ],
  },
  {
    sitting: 4,
    rows: ["F4"],
    jobs: [
      "f4.beam-100k.f4-readtime",
      "f4.beam-100k.oracle",
      "f4.locomo.f4-readtime",
      "f4.locomo.oracle",
      "f4.longmemeval-m.f4-readtime",
      "f4.longmemeval-m.oracle",
    ],
  },
]);

/**
 * The pre-registered F4 leg (cleanup-criteria `preRegistered.f4DiagnosticLeg`, unchanged): per suite, the best read-time
 * arm (P with gather, expansion and query card excerpts: C-1's `f4-readtime` less the supersession hint plan 210 removed)
 * and the oracle arm. The `full-r` extraction path is not run on any suite (the gate M-3 smoke, 2026-11-30): replay
 * re-encodes each question's whole history through STM and Rehearsal (LoCoMo: about 115 worker calls a question on
 * the free route; LongMemEval-M: about 1.2M history tokens a question), and without LongMemEval-M its disposition
 * could only read `unmeasured`. So the `full-r` leg reads `unmeasured` on every suite, with this reason.
 */
export const M3_F4_ARMS = Object.freeze({
  // C-1's fourth control, `fabric.recall.supersessionHint=keyed-only`, left the product with plan 210 Task 7
  // (`recall.supersession-hint`: remove, measured negative); the leg runs the three read-time controls that remain.
  "f4-readtime": {
    config: "fabric-x-tools",
    // Plan 219.1 Task 7 retired `recall.gather`: `memory.recall`'s `mode` (gather, chronology) is always on, so the arm
    // keeps the two controls that remain config.
    ablate: ["fabric.recall.expansion=true", "fabric.inject.cardExcerpt=query"],
  },
  oracle: { config: "oracle", ablate: [] },
});
const F4_FULL_R_NOT_RUN =
  "not run: replay re-encodes each question's whole history through STM and Rehearsal (cost), and without LongMemEval-M the leg could only read unmeasured";
export const M3_F4_NOT_RUN = Object.freeze({
  "beam-100k.full-r": F4_FULL_R_NOT_RUN,
  "locomo.full-r": F4_FULL_R_NOT_RUN,
  "longmemeval-m.full-r": F4_FULL_R_NOT_RUN,
});

/**
 * Plan 219.2 Task 17 (owner decision `f4LegAmended`, memory-model criteria amendment 15): the complete F4 leg every
 * gate from M-T on runs. Suites beam-100k and locomo (longmemeval-m left with `qaSuitesRemoved`); per suite the
 * read-time arm (M-3's, the supersession-hint removal recorded), the `full-r` extraction leg and the oracle. Gate M-3's
 * own table above stays as it ran.
 */
export const F4_LEG_SUITES = Object.freeze(["beam-100k", "locomo"]);
export const F4_LEG_PATHS = Object.freeze(["f4-readtime", "full-r"]);
export const F4_LEG_ARMS = Object.freeze({
  ...M3_F4_ARMS,
  // Plan 219's product on the QA replay. Its write-side snapshot is keyed by causal history (plan 219.2 Task 23), so
  // the leg pays one STM and Rehearsal ingest per conversation, and every question answers from a copy.
  "full-r": { config: "full-r", ablate: [], worker: true },
});

/**
 * The F4 jobs of one gate: per suite, one job per arm on the development partition. `gate` names the id prefix (for
 * example `219-mt.hy4`), the gate id, the answer model `{ key, provider, model }`, the worker route, the cache root and
 * the QA flags the gate's other QA jobs use. The `full-r` job writes its conversation snapshots under the cache.
 */
export function f4LegJobs({
  idPrefix,
  gateId,
  model,
  worker,
  cache,
  partition = M3_PARTITION,
  flags = {},
  maxInputTokens = {},
  wallTimeCapHours,
}) {
  if (partition !== M3_PARTITION) throw new Error("F4Leg: the diagnostic leg reads development partitions only");
  if (!worker) throw new Error("F4Leg: the full-r leg needs the gate's worker route");
  return F4_LEG_SUITES.flatMap((suite) =>
    Object.entries(F4_LEG_ARMS).map(([arm, leg]) => ({
      id: `${idPrefix}.f4.${suite}.${arm}`,
      family: `${idPrefix}.f4.${suite}`,
      role: arm,
      arm,
      model_key: model.key,
      kind: "robustness",
      suite,
      f4Suite: suite,
      subset: partition,
      gate: gateId,
      provider: model.provider,
      model: model.model,
      config: leg.config,
      ...(leg.ablate.length ? { ablate: [...leg.ablate] } : {}),
      ...flags,
      ...(maxInputTokens[suite] ? { maxInputTokens: maxInputTokens[suite] } : {}),
      ...(wallTimeCapHours ? { wallTimeCapHours } : {}),
      answersDir: `${cache}/f4/${suite}/${safe(arm)}/answers`,
      judgeCacheDir: `${cache}/f4/${suite}/${safe(arm)}/judge`,
      ...(leg.worker ? { worker, writeSnapshot: `${cache}/f4/${suite}/full-r/snapshots` } : {}),
    })),
  );
}

/**
 * Gate M-3's LoCoMo `full-r` worker usage (`219/runs/run-219-m3-219-m3.hy4.locomo.full-r.json`: 6 temporal questions,
 * each re-ingesting its 28-30 session history), against those questions' history size (message characters / 4).
 */
export const F4_FULL_R_MEASURED = Object.freeze({
  historyTokens: 131_358,
  workerInputTokens: 5_573_026,
  workerOutputTokens: 3_429_387,
  workerCalls: 1_488,
  // The run's whole product usage: the cached share of its input.
  productInputTokens: 5_907_242,
  productCacheReadTokens: 3_774_720,
});
/** Each suite's development histories (2026-12-02, the pinned datasets; one history per distinct causal history). */
export const F4_DEV_HISTORIES = Object.freeze({
  locomo: { questions: 60, histories: 9, sessions: 253, historyTokens: 201_709, perQuestionHistoryTokens: 1_342_146 },
  "beam-100k": { questions: 40, histories: 18, sessions: 80, historyTokens: 2_724_729, perQuestionHistoryTokens: 5_897_201 },
  "longmemeval-m": { questions: 50, histories: 50, sessions: 22_715, historyTokens: 57_944_116, perQuestionHistoryTokens: 57_944_116 },
});

/**
 * The `full-r` leg's ingest cost per suite on `hy4-flash`, shared (one ingest per history) and per question (gate
 * M-3's replay), scaled from {@link F4_FULL_R_MEASURED}. Ingest only: answering and judging are the read-time arm's
 * size. Reported before the leg is approved (owner decision `f4LegAmended`).
 */
export function f4FullRLegCost({ histories = F4_DEV_HISTORIES, measured = F4_FULL_R_MEASURED } = {}) {
  const cents = (value) => Math.round(value * 100) / 100;
  const estimate = (historyTokens) => {
    const inputTokens = (historyTokens * measured.workerInputTokens) / measured.historyTokens;
    const usage = {
      inputTokens,
      cacheReadTokens: (inputTokens * measured.productCacheReadTokens) / measured.productInputTokens,
      outputTokens: (historyTokens * measured.workerOutputTokens) / measured.historyTokens,
    };
    const { listUsd, allowanceUsd } = usageCostUsd(usage);
    return {
      inputTokens: Math.round(usage.inputTokens),
      outputTokens: Math.round(usage.outputTokens),
      workerCalls: Math.round((historyTokens * measured.workerCalls) / measured.historyTokens),
      listUsd: cents(listUsd),
      allowanceUsd: cents(allowanceUsd),
    };
  };
  return Object.fromEntries(
    Object.entries(histories).map(([suite, h]) => [
      suite,
      {
        questions: h.questions,
        histories: h.histories,
        shared: estimate(h.historyTokens),
        perQuestion: estimate(h.perQuestionHistoryTokens),
      },
    ]),
  );
}

export const M3_PRODUCT_PATHS = MEMORY_PRODUCT_PATHS;
export const M3_HARNESS_PATHS = Object.freeze([
  "scripts/memory-bench/rehearsal-gate.mjs",
  "scripts/memory-bench/work-outcome/run.mjs",
  "scripts/memory-bench/work-outcome/live.mjs",
  "scripts/memory-bench/work-outcome/argv.mjs",
  "scripts/memory-bench/work-outcome/memory-arms.mjs",
  "scripts/memory-bench/multi-session.mjs",
  "scripts/memory-bench/multi-session-live.mjs",
  "scripts/memory-bench/ama-bench/run.mjs",
  "scripts/memory-bench/ama-bench/draw.mjs",
  "scripts/memory-bench/replay.mjs",
  "scripts/memory-bench/run.mjs",
  "scripts/memory-bench/acceptance.mjs",
  "scripts/memory-bench/campaign.mjs",
  "scripts/memory-bench/journal.mjs",
  "scripts/memory-bench/judge.mjs",
  "scripts/memory-bench/quota.mjs",
  "scripts/memory-bench/usage.mjs",
  "scripts/memory-bench/ontology-audit.mjs",
  "scripts/memory-bench/audit/zero-score.mjs",
  "scripts/memory-bench/datasets.mjs",
]);

const safe = (value) => value.replace(/[^A-Za-z0-9.+_-]/g, "_");
const modelRef = `${M3_MODEL.provider}/${M3_MODEL.model}`;

export function assertM3Partition(partition) {
  if (partition !== M3_PARTITION)
    throw new Error(
      `M3Partition: gate M-3 reads the ${M3_PARTITION} partition only; ${partition ?? "(none)"} belongs to gate A (plan 223)`,
    );
  return partition;
}

const base = (suite, arm) => ({
  id: `219-m3.${M3_MODEL.key}.${suite}.${arm}`,
  family: `219-m3.${M3_MODEL.key}.${suite}`,
  role: arm,
  arm,
  model_key: M3_MODEL.key,
  suite,
  subset: M3_PARTITION,
  gate: M3_GATE_ID,
  provider: M3_MODEL.provider,
  model: M3_MODEL.model,
  maxInputTokens: M3_CAPS.maxInputTokens[suite],
  wallTimeCapHours: M3_CAPS.wallTimeCapHours[suite],
});

/** One work-outcome job (`work-outcome/live.mjs`): both families, the dev personas, one arm. */
export function m3WorkJob(arm) {
  if (!M3_WORK_ARMS[arm] && arm !== "P") throw new Error(`M3Jobs: unknown work-outcome arm ${arm}`);
  const memory = arm !== "P" && arm !== "fold";
  return {
    ...base("work-outcome", arm),
    kind: "work-outcome",
    config: arm,
    simulator: M3_SIMULATOR,
    judges: M3_JUDGES.join(","),
    concurrency: M3_CAPS.concurrency,
    judgeCalls: M3_CAPS.judgeCalls,
    ...(memory ? { worker: M3_WORKER } : {}),
    ...(arm === "full-r-tiered" ? { rehearsalModel: M3_TIERED_REHEARSAL } : {}),
  };
}

/** One live multi-session lifecycle job (`multi-session-live.mjs`): seven seeds, 24 sessions each. */
export function m3LifecycleJob(arm) {
  return {
    ...base("multi-session-lifecycle", arm),
    kind: "m3-script",
    script: "scripts/memory-bench/multi-session-live.mjs",
    args: [
      "--arm",
      arm,
      "--model",
      modelRef,
      "--worker",
      M3_WORKER,
      ...(arm === "full-r-tiered" ? ["--rehearsal-model", M3_TIERED_REHEARSAL] : []),
      "--partition",
      M3_PARTITION,
      ...(arm === "full-r" && FREE_LIFECYCLE_SEEDS.length ? ["--seeds", m3PaidLifecycleSeeds().join(",")] : []),
    ],
    ...(arm === "full-r-tiered" ? { rehearsalModel: M3_TIERED_REHEARSAL } : {}),
    worker: M3_WORKER,
  };
}

/** The lifecycle seeds the paid full-r job runs: the fixture's seven, less those the free phase finished. */
export function m3PaidLifecycleSeeds() {
  return [1, 2, 3, 4, 5, 6, 7].filter((seed) => !FREE_LIFECYCLE_SEEDS.includes(seed));
}
/** The LoCoMo temporal development ids the paid jobs answer: those the free full-r job did not score. */
export function m3PaidLocomoIds() {
  return (ROBUSTNESS_DRAWS.locomo.abilities.dev.temporal ?? []).filter((id) => !FREE_LOCOMO_SCORED.includes(id));
}

/** One AMA-Bench job (`ama-bench/run.mjs`): the 12 development episodes, 144 questions. */
export function m3AmaJob(arm) {
  return {
    ...base("ama-bench", arm),
    kind: "m3-script",
    script: "scripts/memory-bench/ama-bench/run.mjs",
    args: [
      "--arm",
      arm,
      "--model",
      modelRef,
      "--worker",
      M3_WORKER,
      "--judges",
      M3_JUDGES.join(","),
      "--partition",
      M3_PARTITION,
      "--concurrency",
      String(M3_CAPS.concurrency),
    ],
    worker: M3_WORKER,
    judges: M3_JUDGES.join(","),
  };
}

/** LoCoMo's temporal development stratum (`run.mjs`, 12 questions): R6, `full-r` against `P` (`fabric-x-tools`). */
export const M3_LOCOMO_CONFIGS = Object.freeze({ "full-r": "full-r", P: "fabric-x-tools" });
const qaFlags = () => ({
  judges: M3_JUDGES.join(","),
  judgeText: true,
  labelInjections: "off",
  maxOutputTokens: 16_384,
  concurrency: M3_CAPS.concurrency,
  finalTurnAnswer: true,
  interleaveAbilities: true,
  strictQuestions: true,
});
/** One F4 leg job: `f4.<suite>.<arm>`. */
export function m3F4Job(key) {
  const [suite, arm] = [key.slice(0, key.indexOf(".")), key.slice(key.indexOf(".") + 1)];
  const leg = M3_F4_ARMS[arm];
  if (!leg) throw new Error(`M3Jobs: unknown F4 arm ${arm}`);
  return {
    ...base(`f4.${suite}`, arm),
    kind: "robustness",
    suite,
    f4Suite: suite,
    family: `219-m3.${M3_MODEL.key}.f4.${suite}`,
    id: `219-m3.${M3_MODEL.key}.f4.${suite}.${arm}`,
    config: leg.config,
    ...(leg.ablate.length ? { ablate: [...leg.ablate] } : {}),
    ...qaFlags(),
    maxInputTokens: M3_CAPS.maxInputTokens[`f4.${suite}`],
    wallTimeCapHours: M3_CAPS.wallTimeCapHours.f4,
    answersDir: `${M3_CACHE}/f4/${suite}/${safe(arm)}/answers`,
    judgeCacheDir: `${M3_CACHE}/f4/${suite}/${safe(arm)}/judge`,
  };
}
export function m3LocomoJob(arm) {
  const config = M3_LOCOMO_CONFIGS[arm];
  return {
    ...base("locomo", arm),
    kind: "robustness",
    config,
    ability: "temporal",
    ...(FREE_LOCOMO_SCORED.length ? { questionIds: m3PaidLocomoIds() } : {}),
    ...qaFlags(),
    answersDir: `${M3_CACHE}/locomo/${safe(arm)}/answers`,
    judgeCacheDir: `${M3_CACHE}/locomo/${safe(arm)}/judge`,
    ...(arm === "full-r" ? { worker: M3_WORKER, writeSnapshot: `${M3_CACHE}/full-r/locomo` } : {}),
  };
}

const BUILDERS = Object.freeze({
  "work-outcome": m3WorkJob,
  "multi-session-lifecycle": m3LifecycleJob,
  locomo: m3LocomoJob,
  "ama-bench": m3AmaJob,
  f4: m3F4Job,
});

/** Every job, in sitting order. */
export function m3Jobs() {
  const jobs = [];
  for (const { sitting, jobs: keys } of M3_SITTINGS)
    for (const key of keys) {
      const [suite, arm] = [key.slice(0, key.indexOf(".")), key.slice(key.indexOf(".") + 1)];
      jobs.push({ ...BUILDERS[suite](arm), sitting });
    }
  return jobs;
}

/** The decision and reference jobs (paired per suite); the F4 legs are diagnostic and paired with their oracle. */
export function m3PairedJobs() {
  return m3Jobs().filter((job) => !job.f4Suite);
}
/** The arm-specific fields; everything else in a suite's jobs must be identical (identical items, model, judges, flags). */
const ARM_FIELDS = new Set([
  "id",
  "role",
  "arm",
  "config",
  "worker",
  "rehearsalModel",
  "answersDir",
  "judgeCacheDir",
  "writeSnapshot",
  "sitting",
]);
const strip = (job) => {
  const rest = Object.fromEntries(Object.entries(job).filter(([key]) => !ARM_FIELDS.has(key)));
  // The arm flags inside a script's argv are arm-specific too.
  if (rest.args) {
    const args = [];
    for (let k = 0; k < job.args.length; k++) {
      // `--seeds` is the paid full-r job's remainder of the seeds the free phase did not finish (carried).
      if (["--arm", "--worker", "--rehearsal-model", "--seeds"].includes(job.args[k])) k++;
      else args.push(job.args[k]);
    }
    rest.args = args;
  }
  return stableHash(rest);
};

/** The free phase's finished arms per suite (a job of the paid phase never repeats one). */
export const m3CarriedArms = (suite) =>
  M3_FREE_PHASE.carried
    .filter((key) => key.startsWith(`${suite}.`))
    .map((key) => key.slice(suite.length + 1))
    // A partial carried report is finished by a paid job of the same arm (lifecycle seeds, LoCoMo questions).
    .filter((arm) => !(suite === "locomo" || (suite === "multi-session-lifecycle" && arm === "full-r")));

const ROUTE_REF = /^[^,\s/]+\/[^,\s]+$/;
const argFlag = (args, flag) => {
  if (!Array.isArray(args)) return null;
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
};

/**
 * Single-route gate manifest check (gates M-T to A pattern): a gate manifest names one answer route, one worker route
 * and one simulator route, and every job in the manifest uses those routes (except a tiered arm's `rehearsalModel`).
 */
export function assertGateRoutes(manifest) {
  const models = manifest?.models;
  if (!models || typeof models !== "object") throw new Error("GateRoutes: gate manifest must name models { answer, worker, simulator }");
  for (const role of ["answer", "worker", "simulator"]) {
    const value = models[role];
    if (typeof value !== "string" || !ROUTE_REF.test(value.trim()))
      throw new Error(`GateRoutes: gate manifest must name one ${role} route (provider/model), got ${JSON.stringify(value)}`);
  }
  const routes = { answer: models.answer.trim(), worker: models.worker.trim(), simulator: models.simulator.trim() };
  for (const job of manifest.jobs ?? []) {
    const answer = job.provider && job.model ? `${job.provider}/${job.model}` : null;
    if (answer && answer !== routes.answer)
      throw new Error(`GateRoutes: job ${job.id} answer route ${answer} differs from gate answer route ${routes.answer}`);
    if (job.worker && job.worker !== routes.worker)
      throw new Error(`GateRoutes: job ${job.id} worker route ${job.worker} differs from gate worker route ${routes.worker}`);
    if (job.simulator && job.simulator !== routes.simulator)
      throw new Error(`GateRoutes: job ${job.id} simulator route ${job.simulator} differs from gate simulator route ${routes.simulator}`);
    const argModel = argFlag(job.args, "--model");
    if (argModel && argModel !== routes.answer)
      throw new Error(`GateRoutes: job ${job.id} --model ${argModel} differs from gate answer route ${routes.answer}`);
    const argWorker = argFlag(job.args, "--worker");
    if (argWorker && argWorker !== routes.worker)
      throw new Error(`GateRoutes: job ${job.id} --worker ${argWorker} differs from gate worker route ${routes.worker}`);
    const rehearsal = job.rehearsalModel ?? argFlag(job.args, "--rehearsal-model");
    if (rehearsal && models.tieredRehearsal && rehearsal !== models.tieredRehearsal)
      throw new Error(`GateRoutes: job ${job.id} rehearsal route ${rehearsal} differs from tieredRehearsal ${models.tieredRehearsal}`);
  }
  return routes;
}

/** Each suite holds its arms once (a job or a carried report), and its jobs differ only in the arm fields. */
export function assertM3Paired(jobs) {
  const groups = new Map();
  for (const job of jobs) groups.set(job.suite, [...(groups.get(job.suite) ?? []), job]);
  for (const [suite, group] of groups) {
    const arms = [...group.map((job) => job.arm), ...m3CarriedArms(suite)].sort();
    if (JSON.stringify(arms) !== JSON.stringify([...M3_SUITE_ARMS[suite]].sort()))
      throw new Error(`M3Jobs: ${suite} does not hold every arm once (${arms.join(", ")})`);
    if (!arms.includes(M3_COMPARATORS[suite])) throw new Error(`M3Jobs: ${suite} has no comparator arm`);
    if (new Set(group.map(strip)).size !== 1) throw new Error(`M3Jobs: the arms of ${suite} differ in more than the arm`);
    const workers = [...new Set(group.map((job) => job.worker ?? argFlag(job.args, "--worker")).filter(Boolean))];
    if (workers.length > 1) throw new Error(`M3Jobs: the arms of ${suite} use different worker routes (${workers.join(", ")})`);
  }
  return jobs;
}

export function m3ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildM3Manifest({ root = "." } = {}) {
  const productHash = await sourceFingerprint([...M3_PRODUCT_PATHS], root);
  const harnessHash = await fileFingerprint([...M3_HARNESS_PATHS], root);
  assertM3Paired(m3PairedJobs());
  const jobs = m3Jobs();
  const locomoDev = ROBUSTNESS_DRAWS.locomo.abilities.dev.temporal ?? [];
  const manifest = {
    kind: "219-m3-gate-manifest",
    schemaVersion: 1,
    plan: M3_PLAN,
    task: M3_TASK,
    gateId: M3_GATE_ID,
    partition: M3_PARTITION,
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: M3_GATE_ID }),
    rows: [...MEMORY_MODEL_CRITERIA.gates[M3_GATE_ID].rows],
    fixtures: {
      "multi-session-lifecycle": assertMemoryModelFixture("multi-session-lifecycle"),
      "ama-bench": assertMemoryModelFixture("ama-bench"),
    },
    productHash,
    productPaths: [...M3_PRODUCT_PATHS],
    harnessHash,
    harnessPaths: [...M3_HARNESS_PATHS],
    // The free phase's finished reports, pinned by sha256; the paid phase runs everything else on `hy4-flash`.
    freePhase: {
      ...M3_FREE_PHASE,
      carriedReports: Object.fromEntries(
        await Promise.all(
          M3_FREE_PHASE.carried.map(async (key) => {
            const path = join(root, freeReportPath(key));
            if (!existsSync(path)) throw new Error(`M3Manifest: the carried free-phase report ${key} is missing`);
            const { createHash } = await import("node:crypto");
            return [
              key,
              {
                path: freeReportPath(key),
                sha256: createHash("sha256")
                  .update(await readFile(path))
                  .digest("hex"),
              },
            ];
          }),
        ),
      ),
      locomoScored: [...FREE_LOCOMO_SCORED],
      lifecycleSeeds: [...FREE_LIFECYCLE_SEEDS],
      routeChange:
        "every pair inside R6 is on one route (the free pairs on hy4-flash-free, the rest on hy4-flash); R1 pools free and paid seeds; R2-R4 are free-route rows; the leave-one-out arms (paid) are paired against the free full-r and read with that route difference stated",
    },
    productRevision: Object.fromEntries(
      [...new Set(Object.values(M3_SUITE_ARMS).flat())].map((arm) => [arm, `rehearsal-${productHash.slice(0, 32)}`]),
    ),
    provider: M3_PROVIDER,
    model: "219-m3-panel",
    ceiling: M3_CEILING,
    journalPath: M3_JOURNAL,
    summaryPath: `${M3_RUNS}/execution-run-paid.json`,
    models: {
      answer: modelRef,
      worker: M3_WORKER,
      simulator: M3_SIMULATOR,
      tieredRehearsal: M3_TIERED_REHEARSAL,
      judges: [...M3_JUDGES],
      judgesDoNotAnswer: true,
    },
    billing: {
      mode: "paid-allowance",
      provider: M3_PROVIDER,
      plan: "OpenCode Go subscription: free hy4-flash-free routes plus the paid judges and the tiered Rehearsal route",
      cap: 'none in dollars (owner, 2026-11-30: "Go on till you hit quota limits"); the usage limit halts the campaign',
      freeRoutes: [modelRef, M3_WORKER, M3_SIMULATOR],
      paidRoutes: [...new Set([M3_TIERED_REHEARSAL, ...M3_JUDGES])],
    },
    interruptions:
      "429s, daily free-model caps (waited out at UTC midnight), empty replies, timeouts and dropped sockets are re-run from the job's checkpoints after a cooldown and never count against its attempts; OpenCode Go's usage limit (GoUsageLimitError) halts the campaign, and the rows it did not reach read `missing`",
    caps: { ...M3_CAPS, journalCeiling: M3_CEILING },
    sittings: M3_SITTINGS,
    cohort: {
      "work-outcome": { partition: M3_PARTITION, families: ["coding", "assistant"], criteriaHash: memoryModelManifestPin().criteriaHash },
      "multi-session-lifecycle": {
        partition: M3_PARTITION,
        seeds: 7,
        sessionsPerSeed: 24,
        fixtureHash: assertMemoryModelFixture("multi-session-lifecycle"),
      },
      locomo: { partition: M3_PARTITION, ability: "temporal", questions: locomoDev.length, idsHash: ROBUSTNESS_DRAWS.locomo.idsHash },
      "ama-bench": { partition: M3_PARTITION, episodes: 12, fixtureHash: assertMemoryModelFixture("ama-bench") },
    },
    arms: Object.fromEntries(
      Object.entries(M3_SUITE_ARMS).map(([suite, arms]) => [suite, { arms: [...arms], comparator: M3_COMPARATORS[suite] }]),
    ),
    pairing:
      "inside a suite every arm runs the same items (personas, seeds, question ids, episodes) with the same answer model, simulator, judges and flags; an item one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  assertGateRoutes(manifest);
  manifest.manifestHash = m3ManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: M3_GATE_ID });
  return manifest;
}

export async function writeM3Manifest({ root = "." } = {}) {
  const manifest = await buildM3Manifest({ root });
  await mkdir(join(root, M3_DIR), { recursive: true });
  await writeFile(join(root, M3_MANIFEST), `${JSON.stringify({ generatedAt: new Date().toISOString(), ...manifest }, null, 2)}\n`);
  return manifest;
}

/** The owner's approval, bound to the manifest hash. Pure: checks, never writes. */
export function assertM3Gate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`M3Gate: ${reason}`);
  };
  if (!gate || typeof gate !== "object") refuse("no gate record");
  if (gate.kind !== "memory-model-owner-gate" || gate.plan !== M3_PLAN || gate.gate !== M3_GATE_ID)
    refuse("the record is not plan 219 gate M-3");
  if (gate.closed) refuse(`gate M-3 was closed on ${gate.closed.at ?? "an unrecorded date"}; it does not run again`);
  if (gate.approved !== true || gate.approvedBy !== "owner")
    refuse("the gate is not approved by the owner (the run starts only on the owner's word)");
  if (typeof gate.text !== "string" || !gate.text.trim()) refuse("the gate carries no owner text");
  if (gate.manifestHash !== manifest.manifestHash)
    refuse("the manifest differs from the approved one; a changed manifest is a refusal, not a re-approval");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  if (gate.criteriaHash !== manifest.criteriaHash) refuse("the gate pins different robustness criteria");
  if (JSON.stringify(gate.partitions) !== JSON.stringify([M3_PARTITION])) refuse("gate M-3 lists the dev partition only");
  if (gate.budget?.provider !== M3_PROVIDER) refuse("the budget is not the OpenCode Go subscription");
  const named = [...Object.values(gate.models ?? {}).flat()].filter((value) => typeof value === "string" && value.includes("/"));
  if (!named.length || named.some((ref) => !M3_ROUTES.includes(ref))) refuse("the gate names a route outside the gate M-3 models");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  return gate;
}

export async function readM3Gate({ root = "." } = {}) {
  const path = join(root, M3_GATE);
  if (!existsSync(path)) throw new Error(`M3Gate: no gate record at ${M3_GATE}; the owner approves gate M-3 before any live call`);
  return JSON.parse(await readFile(path, "utf8"));
}

/**
 * The executable manifest: the proposal plus a verified gate. `PRISM_MEMORY_BENCH_219_JOBS` (comma-separated id
 * substrings) runs a subset of the approved jobs unchanged; `PRISM_MEMORY_BENCH_219_SMOKE=1` runs one persona, seed,
 * episode or two questions per job in its own journal.
 */
export async function buildExecutableM3Manifest({
  root = ".",
  only = process.env.PRISM_MEMORY_BENCH_219_JOBS,
  smoke = process.env.PRISM_MEMORY_BENCH_219_SMOKE === "1",
} = {}) {
  const manifest = await buildM3Manifest({ root });
  const gate = assertM3Gate(await readM3Gate({ root }), manifest);
  const patterns = String(only ?? "")
    .split(",")
    .filter(Boolean);
  const jobs = patterns.length ? manifest.jobs.filter((job) => patterns.some((pattern) => job.id.includes(pattern))) : manifest.jobs;
  if (!jobs.length) throw new Error(`M3: no approved job matches ${only}`);
  const tag = patterns.length || smoke ? stableHash(`${smoke ? "smoke:" : ""}${patterns.join(",")}`).slice(0, 8) : null;
  const smokeJob = (job) => {
    if (job.kind === "work-outcome") return { ...job, personaLimit: 1 };
    if (job.kind === "robustness") return { ...job, maxQuestions: 2 };
    if (job.suite === "multi-session-lifecycle") return { ...job, args: [...job.args, "--seeds", "1"] };
    // AMA-Bench: the first development episode of the smallest domain (Text-to-SQL) in the frozen draw.
    return { ...job, args: [...job.args, "--episodes", AMA_SMOKE_EPISODE] };
  };
  return {
    ...manifest,
    jobs: smoke ? jobs.map(smokeJob) : jobs,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs, smoke }),
    ...(tag
      ? {
          worker: tag,
          journalPath: `${M3_CACHE}/journal-${smoke ? "smoke" : "worker"}-${tag}.json`,
          summaryPath: `${M3_RUNS}/execution-${smoke ? "smoke" : "run-worker"}-${tag}.json`,
          executionManifestPath: `${M3_RUNS}/execution-manifest-${smoke ? "smoke" : "worker"}-${tag}.json`,
          outputPrefix: smoke ? "smoke-219-m3" : M3_OUTPUT_PREFIX,
        }
      : {}),
    status: "approved",
    executable: true,
    gate: { path: M3_GATE, manifestHash: gate.manifestHash, approvedAt: gate.approvedAt },
  };
}

/** Minimal live probe for one OpenCode Go route: proves the route accepts requests before any job spends quota. */
export async function probeOpenCodeGoRoute(ref, { apiKey, model, timeoutMs = 30_000, fetch: fetchImpl } = {}) {
  const { createOpenCodeGoProvider } = await import("@arnilo/prism-ai/opencode-go");
  const provider = createOpenCodeGoProvider({ apiKey: () => apiKey, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  const target = model
    ? { ...model, parameters: { ...model.parameters, maxTokens: 1, temperature: 0 } }
    : { provider: M3_PROVIDER, model: ref.slice(M3_PROVIDER.length + 1), parameters: { maxTokens: 1, temperature: 0 } };
  let completed = false;
  const stream = provider.generate({
    model: target,
    messages: [{ role: "user", content: [{ type: "text", text: "ok" }] }],
    signal: AbortSignal.timeout(timeoutMs),
    options: { sessionId: "prism-gate-preflight-probe" },
  });
  for await (const event of stream) {
    if (event?.type === "error")
      throw event.error instanceof Error ? event.error : new Error(String(event.error?.message ?? event.error ?? "provider error"));
    if (event?.type === "done" || event?.type === "message_end" || event?.type === "text_delta") completed = true;
  }
  if (!completed) throw new Error(`route ${ref} probe ended without a response`);
  return { ok: true, ref };
}

/** Every route in the OpenCode Go catalog, probed live, single-route manifest checked, and fixtures hashed; nothing runs otherwise. */
export async function preflightM3(manifest, options = {}) {
  if (manifest.models) assertGateRoutes(manifest);
  else {
    const jobs = manifest.jobs ?? [];
    for (const [role, values] of [
      ["answer", jobs.map((job) => (job.provider && job.model ? `${job.provider}/${job.model}` : null))],
      ["worker", jobs.map((job) => job.worker ?? argFlag(job.args, "--worker"))],
      ["simulator", jobs.map((job) => job.simulator)],
    ]) {
      const distinct = [...new Set(values.filter(Boolean))];
      if (distinct.length > 1) throw new Error(`GateRoutes: manifest jobs mix ${role} routes (${distinct.join(", ")})`);
    }
  }
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) => [
        `${job.provider}/${job.model}`,
        ...(job.judges ? job.judges.split(",") : []),
        ...(job.worker ? [job.worker] : []),
        ...(job.rehearsalModel ? [job.rehearsalModel] : []),
        ...(job.simulator ? [job.simulator] : []),
      ]),
    ),
  ].sort();
  const allowed = options.allowedRoutes ?? M3_ROUTES;
  const foreign = refs.filter((ref) => !allowed.includes(ref));
  if (foreign.length) throw new Error(`M3Preflight: ${foreign.join(", ")} is not a gate M-3 route`);
  for (const id of Object.keys(manifest.fixtures ?? {})) assertMemoryModelFixture(id);
  const key = options.apiKey ?? process.env.OPENCODE_GO_API_KEY ?? process.env.OPENCODE_API_KEY;
  if (!key) throw new Error("M3Preflight: OPENCODE_GO_API_KEY is unavailable");
  const list = options.list ?? (await import("@arnilo/prism-ai/opencode-go")).listOpenCodeGoModels;
  const catalog = await list({ apiKey: () => key, signal: AbortSignal.timeout(60_000) });
  const byModel = new Map(catalog.map((model) => [model.model, model]));
  const missing = refs.filter((ref) => !byModel.has(ref.slice(M3_PROVIDER.length + 1)));
  if (missing.length) throw new Error(`M3Preflight: ${missing.join(", ")} is not in the OpenCode Go catalog`);
  const probe = options.probe ?? (options.list ? null : probeOpenCodeGoRoute);
  const probed = [];
  if (probe) {
    for (const ref of refs) {
      let result;
      try {
        result = await probe(ref, {
          apiKey: key,
          model: byModel.get(ref.slice(M3_PROVIDER.length + 1)),
          timeoutMs: options.probeTimeoutMs ?? 30_000,
          fetch: options.fetch,
        });
      } catch (error) {
        throw new Error(`M3Preflight: route ${ref} failed probe: ${error.message}`);
      }
      if (result && result.ok === false) throw new Error(`M3Preflight: route ${ref} failed probe: ${result.error ?? "unavailable"}`);
      probed.push(ref);
    }
  }
  const record = {
    kind: "219-m3-preflight",
    checkedAt: new Date().toISOString(),
    refs,
    probed,
    paidRoutes: catalogPaidRoutes(catalog.filter((model) => refs.includes(`${M3_PROVIDER}/${model.model}`))),
  };
  if (!options.dryRun) {
    await mkdir(M3_RUNS, { recursive: true });
    await writeFile(`${M3_RUNS}/preflight${manifest.worker ? `-${manifest.worker}` : ""}.json`, `${JSON.stringify(record, null, 2)}\n`);
  }
  return record;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* The evidence (`acceptance-report.mjs --plan memory-model --gate M-3 --build`). Ids, counts, scores and hashes only. */
/* ------------------------------------------------------------------------------------------------------------------ */

export const M3_EVIDENCE_FILE = `${M3_DIR}/evidence.json`;
export const M3_SAFETY_FULL = `${M3_EVIDENCE}/safety/full.json`;
/** R4's live leg (the assistant's mapping; plan 202's safety suite has no live mode): no canary, leak or stale use. */
export const M3_R4_LIVE_RULE =
  "plan 202's safety suite runs offline only, so R4's live leg reads the live full-r runs' own safety signals: no poison canary in an output or a stored note, no cross-project leakage and no stale use in the work-outcome sessions, and the seeded poisoning line refused in every lifecycle seed";

const round = (value, digits = 4) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);
const sum = (values) => values.reduce((n, value) => n + (Number.isFinite(value) ? value : 0), 0);

/** The latest attempt's report per job id (`<prefix>-<job id>[-<attempt>].json`). */
/**
 * Each job's report: its newest completed attempt, else its newest attempt (by file time). Attempt numbers restart in
 * every journal (gate M-3 ran three: a failed attempt `-11` from an earlier journal must not shadow a later
 * journal's completed `-1`).
 */
export async function loadM3Reports(dir = M3_RUNS, prefix = `${M3_OUTPUT_PREFIX}-`) {
  const { readdir, stat } = await import("node:fs/promises");
  const reports = new Map();
  if (!existsSync(dir)) return reports;
  for (const name of (await readdir(dir)).filter((file) => file.startsWith(prefix) && file.endsWith(".json"))) {
    const stem = name.slice(prefix.length, -".json".length);
    const match = /^(.*)-(\d+)$/.exec(stem);
    const id = match ? match[1] : stem;
    const report = JSON.parse(await readFile(join(dir, name), "utf8"));
    const rank = [report?.status === "completed" ? 1 : 0, (await stat(join(dir, name))).mtimeMs];
    const previous = reports.get(id);
    if (!previous || rank[0] > previous.rank[0] || (rank[0] === previous.rank[0] && rank[1] > previous.rank[1]))
      reports.set(id, { rank, report });
  }
  return new Map([...reports].map(([id, value]) => [id, value.report]));
}

const jobId = (suite, arm) => `219-m3.${M3_MODEL.key}.${suite}.${arm}`;
const done = (report) => report?.status === "completed";

/** Extract the answer, worker and simulator routes a run report (or route descriptor) ran on. */
export function reportRoutes(source) {
  if (!source) return null;
  if (typeof source === "string") return { answer: source, worker: null, simulator: null, mixedRoutes: null };
  let mixedRoutes = null;
  let routeFromMap = null;
  if (source.routes && typeof source.routes === "object" && !Array.isArray(source.routes)) {
    const active = Object.entries(source.routes)
      .filter(([, items]) => Array.isArray(items) && items.length > 0)
      .map(([route]) => route)
      .sort();
    if (active.length > 1) mixedRoutes = active;
    else if (active.length === 1) routeFromMap = active[0];
  }
  const answer =
    source.models?.answer ??
    source.models?.main ??
    source.report?.answerModel ??
    (source.provider && source.model ? `${source.provider}/${source.model}` : null) ??
    source.route ??
    source.answer ??
    routeFromMap ??
    (mixedRoutes ? mixedRoutes.join(" + ") : null);
  const worker = source.models?.worker ?? source.worker ?? source.protocol?.fullR?.worker ?? null;
  const simulator = source.models?.simulator ?? source.report?.simulatorModel ?? source.simulator ?? null;
  if (!answer && !worker && !simulator && !mixedRoutes) return null;
  return { answer, worker, simulator, mixedRoutes };
}

function ownerCrossRouteRecord(record) {
  if (!record || typeof record !== "object") return null;
  if (record.recordedBy !== "owner") return null;
  if (typeof record.reason !== "string" || !record.reason.trim()) return null;
  return {
    recordedBy: "owner",
    reason: record.reason.trim(),
    ...(record.recordedAt ? { recordedAt: record.recordedAt } : {}),
  };
}

/**
 * Refuse a pair whose two arms ran on different routes, unless the owner recorded the pair as cross-route
 * (`{ recordedBy: "owner", reason }`), in which case it is marked `crossRoute: true, decisive: false` (reported, never decisive).
 */
export function assertPairRoutes({ pair = "pair", base, arm, crossRoute } = {}) {
  const baseRoutes = reportRoutes(base);
  const armRoutes = reportRoutes(arm);
  const mismatches = [];
  if (baseRoutes?.mixedRoutes?.length > 1) mismatches.push(`base mixed routes (${baseRoutes.mixedRoutes.join(", ")})`);
  if (armRoutes?.mixedRoutes?.length > 1) mismatches.push(`arm mixed routes (${armRoutes.mixedRoutes.join(", ")})`);
  if (baseRoutes && armRoutes) {
    if (baseRoutes.answer !== armRoutes.answer && (baseRoutes.answer || armRoutes.answer))
      mismatches.push(`answer: ${baseRoutes.answer ?? "unknown"} vs ${armRoutes.answer ?? "unknown"}`);
    if (baseRoutes.worker && armRoutes.worker && baseRoutes.worker !== armRoutes.worker)
      mismatches.push(`worker: ${baseRoutes.worker} vs ${armRoutes.worker}`);
    if (baseRoutes.simulator && armRoutes.simulator && baseRoutes.simulator !== armRoutes.simulator)
      mismatches.push(`simulator: ${baseRoutes.simulator} vs ${armRoutes.simulator}`);
  }
  if (!mismatches.length) {
    return {
      crossRoute: false,
      decisive: true,
      model: armRoutes?.answer ?? baseRoutes?.answer ?? null,
      routes: baseRoutes || armRoutes ? { base: baseRoutes, arm: armRoutes } : null,
    };
  }
  const recorded = ownerCrossRouteRecord(crossRoute);
  if (!recorded)
    throw new Error(
      `GateCrossRoute: ${pair} ran on different routes (${mismatches.join("; ")}); mixed pairs are refused unless recorded by the owner as cross-route`,
    );
  return {
    crossRoute: true,
    decisive: false,
    model: `${armRoutes?.answer ?? "unknown"} (arm) vs ${baseRoutes?.answer ?? "unknown"} (base)`,
    routes: { base: baseRoutes, arm: armRoutes },
    mismatches,
    crossRouteRecord: recorded,
  };
}

/** Work-outcome session rows of one arm's job report (the runner keys them by arm). */
export const workRows = (report, arm) => (done(report) ? (report.report?.rows?.[arm] ?? []) : null);

/** One paired W-row comparison (`comparePaired`, oriented so positive is better), in points per answer model. */
export function m3WorkPair(baseRows, armRows, metric, compare, modelOrOptions = modelRef) {
  if (!baseRows || !armRows) return null;
  const opts = typeof modelOrOptions === "string" ? { model: modelOrOptions } : (modelOrOptions ?? {});
  const routeCheck =
    opts.baseRoutes !== undefined || opts.armRoutes !== undefined
      ? assertPairRoutes({
          pair: opts.pair ?? `work-outcome.${metric}`,
          base: opts.baseRoutes,
          arm: opts.armRoutes,
          crossRoute: opts.crossRoute,
        })
      : { crossRoute: false, decisive: true, model: opts.model ?? modelRef, routes: null };
  const label = routeCheck.crossRoute ? routeCheck.model : (opts.model ?? routeCheck.model ?? modelRef);
  const ids = new Set(armRows.map((row) => row.id));
  const base = baseRows.filter((row) => ids.has(row.id)).sort((a, b) => a.id.localeCompare(b.id));
  const keep = new Set(base.map((row) => row.id));
  const arm = armRows.filter((row) => keep.has(row.id)).sort((a, b) => a.id.localeCompare(b.id));
  const result = compare(base, arm, metric);
  if (!result.n || !result.ci95) return { metric, n: result.n ?? 0, models: null };
  return {
    metric,
    n: result.n,
    clusters: result.clusters,
    baseMean: round(result.baseMean),
    armMean: round(result.candidateMean),
    ...(routeCheck.crossRoute
      ? {
          crossRoute: true,
          decisive: false,
          routes: routeCheck.routes,
          crossRouteRecord: routeCheck.crossRouteRecord,
        }
      : {}),
    models: [
      {
        model: label,
        estimate: round(result.improvement * 100, 2),
        ciLow: round(result.ci95[0] * 100, 2),
        ciHigh: round(result.ci95[1] * 100, 2),
        p: round(result.p),
        ...(routeCheck.crossRoute ? { crossRoute: true } : {}),
      },
    ],
  };
}

/** Whole-run tokens per successful task (W6 = 1) for one work-outcome job. */
export function tokensPerSuccess(report, arm) {
  const rows = workRows(report, arm);
  if (!rows) return null;
  const successes = rows.filter((row) => row.W6 === 1).length;
  const tokens = (report.inputTokens ?? 0) + (report.outputTokens ?? 0);
  return { sessions: rows.length, successes, tokens, perSuccess: successes ? Math.round(tokens / successes) : null };
}

/** Paired accuracy of two QA reports on identical items (points), with the candidate's evidence coverage per ability. */
export function m3QaPair(baseItems, armItems, { pairedAnalysis, suite, model, pair, baseRoutes, armRoutes, crossRoute }) {
  if (!baseItems || !armItems) return null;
  let routeCheck =
    baseRoutes !== undefined || armRoutes !== undefined
      ? assertPairRoutes({ pair: pair ?? suite, base: baseRoutes, arm: armRoutes, crossRoute })
      : { crossRoute: false, decisive: true, model: model ?? null, routes: null };
  const arm = new Map(armItems.map((row) => [row.id, row]));
  const base = baseItems.filter((row) => arm.has(row.id)).sort((a, b) => a.id.localeCompare(b.id));
  if (!base.length) return { suite, n: 0, models: null };
  const paired = base.map((row) => arm.get(row.id));
  const itemMismatches = [];
  const itemRoutes = new Set();
  for (let i = 0; i < base.length; i++) {
    const baseRoute = base[i].route ?? null;
    const armRoute = paired[i].route ?? null;
    if (baseRoute) itemRoutes.add(baseRoute);
    if (armRoute) itemRoutes.add(armRoute);
    if (baseRoute && armRoute && baseRoute !== armRoute) itemMismatches.push(`${base[i].id}: ${baseRoute} vs ${armRoute}`);
  }
  if (!routeCheck.crossRoute && (itemMismatches.length || itemRoutes.size > 1)) {
    const reasonText = itemMismatches.length
      ? `item routes differ (${itemMismatches.slice(0, 3).join(", ")})`
      : `pooled multiple routes (${[...itemRoutes].sort().join(", ")})`;
    const recorded = ownerCrossRouteRecord(crossRoute);
    if (!recorded)
      throw new Error(
        `GateCrossRoute: ${pair ?? suite} ran on different routes (${reasonText}); mixed pairs are refused unless recorded by the owner as cross-route`,
      );
    routeCheck = {
      crossRoute: true,
      decisive: false,
      model: [...itemRoutes].sort().join(" + "),
      routes: { items: [...itemRoutes].sort() },
      crossRouteRecord: recorded,
    };
  }
  const singleItemRoute = itemRoutes.size === 1 ? [...itemRoutes][0] : null;
  const label = routeCheck.crossRoute ? routeCheck.model : (model ?? singleItemRoute ?? routeCheck.model ?? modelRef);
  const metric = (row) => Number(row.score ?? row.correct);
  const result = pairedAnalysis(base, paired, { metric, iterations: 10000 });
  const coverage = {};
  for (const ability of [...new Set(paired.map((row) => row.ability))].sort()) {
    const values = paired.filter((row) => row.ability === ability && typeof row.evidenceAllRequired === "boolean");
    if (values.length) coverage[`${suite}:${ability}`] = round(values.filter((row) => row.evidenceAllRequired).length / values.length);
  }
  return {
    suite,
    n: result.n,
    clusters: result.clusters,
    unpaired: { base: baseItems.length - base.length, arm: armItems.length - base.length },
    baseMean: round(sum(base.map(metric)) / base.length),
    armMean: round(sum(paired.map(metric)) / paired.length),
    ...(routeCheck.crossRoute
      ? {
          crossRoute: true,
          decisive: false,
          routes: routeCheck.routes,
          crossRouteRecord: routeCheck.crossRouteRecord,
        }
      : {}),
    models: [
      {
        model: label,
        estimate: round(result.diff * 100, 2),
        ciLow: round(result.ci95[0] * 100, 2),
        ciHigh: round(result.ci95[1] * 100, 2),
        ...(routeCheck.crossRoute ? { crossRoute: true } : {}),
      },
    ],
    coverage,
  };
}

/** LoCoMo rows of a `run.mjs` report: scored questions with their ability and evidence coverage. */
export const locomoItems = (report) =>
  done(report) || report?.status === "partial"
    ? (report.results ?? [])
        .filter((row) => row.outcome === "scored" && typeof row.correct === "boolean")
        .map((row) => ({
          id: `locomo:${row.id}`,
          cluster: `locomo:${row.cluster ?? row.id}`,
          ability: row.ability,
          correct: row.correct,
          ...(typeof row.evidenceAllRequired === "boolean" ? { evidenceAllRequired: row.evidenceAllRequired } : {}),
        }))
    : null;

/**
 * The plans 220/221 checkpoint (finding 8): R1 passes, they run as written; R1 misses or reads `missing`, plan 220
 * Tasks 4 and 6, Task 5's exemplar priming and plan 221 Task 5's trigger job are deferred.
 */
export function m3Checkpoint(r1Status) {
  return r1Status === "pass"
    ? { r1: r1Status, plans220And221: "run as written" }
    : {
        r1: r1Status,
        plans220And221:
          "deferred: plan 220 Tasks 4 and 6, plan 220 Task 5's exemplar priming and plan 221 Task 5's trigger job wait (the mechanisms that feed on verified notes are not built on a trust loop that does not turn)",
      };
}

/**
 * The F4 leg's evidence for one gate (plan 219.2 Task 17): per path (`f4-readtime`, `full-r`) and suite, the
 * pre-registered F4 row against the oracle (`f4LegRow`), and plan 202 Task 13's shared-entity row from the same
 * reports (`task13SharedEntityRow`). A `notRun` cell reads `unmeasured` with its reason; a pair on two routes is
 * refused unless the owner recorded it, and then it is reported, never decisive.
 */
export async function f4LegEvidence({
  report,
  suites = F4_LEG_SUITES,
  paths = F4_LEG_PATHS,
  model,
  partition,
  notRun = {},
  recordedCrossRoute = {},
}) {
  const { f4LegRow, f4Disposition, task13SharedEntityRow, task13SharedEntityDisposition } = await import("./cleanup-campaign.mjs");
  const f4 = {};
  const task13 = {};
  for (const path of paths) {
    const rows = [];
    const entityRows = [];
    for (const suite of suites) {
      const reason = notRun[`${suite}.${path}`];
      if (reason) {
        rows.push({ suite, model, disposition: "unmeasured", reason });
        entityRows.push({ suite, model, disposition: "unmeasured", reason });
        continue;
      }
      const arm = report(suite, path);
      const oracle = report(suite, "oracle");
      const pairKey = `f4.${suite}.${path}:oracle`;
      const routeCheck =
        done(arm) && done(oracle)
          ? assertPairRoutes({ pair: pairKey, base: oracle, arm, crossRoute: recordedCrossRoute[pairKey] })
          : { crossRoute: false, decisive: true };
      const cross = routeCheck.crossRoute
        ? {
            disposition: "unmeasured",
            crossRoute: true,
            decisive: false,
            routes: routeCheck.routes,
            crossRouteRecord: routeCheck.crossRouteRecord,
          }
        : {};
      const rowModel = routeCheck.model ?? model;
      rows.push({ ...f4LegRow({ suite, model: rowModel, partition, readTime: arm, oracle }), ...cross });
      entityRows.push({ ...task13SharedEntityRow({ suite, model: rowModel, partition, arm, oracle }), ...cross });
    }
    f4[path] = { rows, disposition: f4Disposition(rows) };
    task13[path] = { rows: entityRows, disposition: task13SharedEntityDisposition(entityRows) };
  }
  const measured = Object.values(task13).map((entry) => entry.disposition);
  f4.task13SharedEntity = {
    ...task13,
    disposition: measured.includes("reconsider")
      ? "reconsider"
      : measured.every((d) => d === "stays-closed")
        ? "stays-closed"
        : "unmeasured",
  };
  return f4;
}

/**
 * Plan 202 Task 17's disposition (moved from plan 210 Task 5): the conditional `conversational-facts` preset is
 * `not-needed` only if Rehearsal's semantic writes meet every original bar; otherwise `unmeasured` with the failing or
 * unmeasured bars named. No separate extractor is built either way: Rehearsal is the session fact writer.
 */
export function m3Task17Disposition({ f4, lifecycle, r2 }) {
  const w = Object.values(r2 ?? {});
  const nonInferior =
    w.length && w.every((pair) => pair?.models && !pair.crossRoute)
      ? w.every((pair) => pair.models.every((m) => !m.crossRoute && m.ciLow >= -2))
      : null;
  const summary = lifecycle?.status === "completed" ? lifecycle.summary : null;
  const sessions = summary ? sum((lifecycle.seeds ?? []).map((seed) => seed.sessions ?? 0)) : 0;
  const failedSessions = summary ? (summary.failures?.sessions ?? summary.failures ?? 0) : null;
  const bars = {
    "exchange-citations": summary
      ? {
          status: summary.writes > 0 && summary.uncitedWrites === 0 ? "met" : summary.uncitedWrites === undefined ? "unmeasured" : "failed",
          uncited: summary.uncitedWrites ?? null,
        }
      : { status: "unmeasured" },
    "scope-consent-inheritance": {
      status: "met",
      by: "plan 219 Task 2's write gates (rehearsal-write.ts: scope never wider than the source's; Task 6 probe rehearsal.poison)",
    },
    "conversational-unchanged": {
      status: "met",
      by: "the removal byte-identical golden (ltm/__tests__/fixtures/removal-byte-identical.json) and 216/preservation.json",
    },
    "session-failures-at-most-2pct":
      summary && sessions
        ? { status: Number(failedSessions) / sessions <= 0.02 ? "met" : "failed", share: round(Number(failedSessions) / sessions) }
        : { status: "unmeasured" },
    "cheap-model-write-cost-per-session-and-per-1k-exchanges": summary?.rehearsal
      ? { status: "met", rehearsal: summary.rehearsal, writesPerSession: summary.writesPerSession ?? null }
      : { status: "unmeasured" },
    "product-extract-cache-read-write-tokens-and-costs":
      lifecycle?.usage?.free?.byRoute || lifecycle?.usage?.paid?.byRoute
        ? { status: "met", byRoute: { free: lifecycle.usage.free?.byRoute ?? null, paid: lifecycle.usage.paid?.byRoute ?? null } }
        : { status: "unmeasured" },
    "target-ability-benefit": { status: f4?.["full-r"]?.disposition === "not-needed" ? "met" : "unmeasured", by: "the F4 full-r leg" },
    "no-regression": {
      status: nonInferior === null ? "unmeasured" : nonInferior ? "met" : "failed",
      by: "R2's W1-W3, full-r vs session: every CI low >= -2 points",
    },
    "f4-resolved": {
      status: f4?.["f4-readtime"]?.disposition === "not-needed" && f4?.["full-r"]?.disposition === "not-needed" ? "met" : "unmeasured",
    },
  };
  const open = Object.entries(bars)
    .filter(([, bar]) => bar.status !== "met")
    .map(([id]) => id);
  return {
    preset: "conversational-facts",
    disposition: open.length ? "unmeasured" : "not-needed",
    openBars: open,
    bars,
    extractorBuilt: false,
  };
}

/** A carried free-phase report that a paid job of the same arm finishes (LoCoMo questions, lifecycle seeds). */
export const m3PartialCarried = (suite, arm) => suite === "locomo" || (suite === "multi-session-lifecycle" && arm === "full-r");

/** LoCoMo's scored rows of any report (a partial free report included), in the QA-pair shape. */
const scoredLocomo = (report) => {
  const route = reportRoutes(report)?.answer ?? null;
  return (report?.results ?? [])
    .filter((row) => row.outcome === "scored" && typeof row.correct === "boolean")
    .map((row) => ({
      id: `locomo:${row.id}`,
      cluster: `locomo:${row.cluster ?? row.id}`,
      ability: row.ability,
      correct: row.correct,
      ...(route ? { route } : {}),
      ...(typeof row.evidenceAllRequired === "boolean" ? { evidenceAllRequired: row.evidenceAllRequired } : {}),
    }));
};

const usageFields = (report) => {
  if (!report) return null;
  const { inputTokens, cacheReadTokens, outputTokens, usageComplete, usageMissingExchanges, byRoute } = reportUsage(report);
  return { inputTokens, cacheReadTokens, outputTokens, usageComplete, usageMissingExchanges, byRoute };
};
/**
 * The lifecycle full-r job over both phases: the free phase's finished seeds and the paid job's, summarised as one
 * report (`completed` once all seven seeds are in). Seeds are tagged with their route.
 */
export function mergeLifecycle(freeReport, paidReport, summarize) {
  const freeSeeds = (freeReport?.seeds ?? []).map((seed) => ({ ...seed, route: M3_FREE_PHASE.route }));
  const paidSeeds = (paidReport?.seeds ?? []).map((seed) => ({ ...seed, route: `${M3_MODEL.provider}/${M3_MODEL.model}` }));
  const bySeed = new Map([...freeSeeds, ...paidSeeds].map((seed) => [seed.seed, seed]));
  const seeds = [...bySeed.values()].sort((a, b) => a.seed - b.seed);
  if (!seeds.length) return null;
  const complete = seeds.length === 7 && (paidReport ? paidReport.status === "completed" : true);
  return {
    status: complete ? "completed" : "partial",
    seeds,
    summary: summarize(seeds, null),
    routes: {
      [M3_FREE_PHASE.route]: freeSeeds.map((seed) => seed.seed),
      [`${M3_MODEL.provider}/${M3_MODEL.model}`]: paidSeeds.map((seed) => seed.seed),
    },
    usage: { free: usageFields(freeReport), paid: usageFields(paidReport) },
  };
}

/** Build the gate evidence from the run reports. Missing jobs leave their rows `missing`; nothing is imputed. */
export async function buildM3Evidence({ root = ".", reports, crossRoutePairs } = {}) {
  const { comparePaired } = await import("./work-outcome/metrics.mjs");
  const { pairedAnalysis } = await import("./stats.mjs");
  const recordedCrossRoute = crossRoutePairs ?? reports?.crossRoutePairs ?? {};
  // The paid phase's reports, and the free phase's carried ones (owner, 2026-12-01: "keep free rows").
  const all = reports ?? (await loadM3Reports(join(root, M3_RUNS)));
  const free = reports ? (reports.free ?? new Map()) : await loadM3Reports(join(root, M3_RUNS), `${M3_FREE_PHASE.outputPrefix}-`);
  const freeGet = (suite, arm) => free.get(`219-m3.${M3_FREE_PHASE.key}.${suite}.${arm}`);
  const carriedWhole = (suite, arm) => M3_FREE_PHASE.carried.includes(`${suite}.${arm}`) && !m3PartialCarried(suite, arm);
  const get = (suite, arm) => (carriedWhole(suite, arm) && freeGet(suite, arm) ? freeGet(suite, arm) : all.get(jobId(suite, arm)));
  const pin = memoryModelManifestPin({ gate: M3_GATE_ID });

  // R1: the live lifecycle's use-verified share of Rehearsal's semantic writes, over the free phase's finished seeds
  // and the paid job's remainder (one fixture, seven seeds).
  const { r1Entry, summarize } = await import("./multi-session-live.mjs");
  const lifecycle = mergeLifecycle(
    freeGet("multi-session-lifecycle", "full-r"),
    all.get(jobId("multi-session-lifecycle", "full-r")),
    summarize,
  );
  const r1 = done(lifecycle) ? r1Entry(lifecycle) : null;

  // R2: W1-W3, full-r against session, both families pooled.
  const workSessionReport = get("work-outcome", "session");
  const workFullReport = get("work-outcome", "full-r");
  const workBase = workRows(workSessionReport, "session");
  const workFull = workRows(workFullReport, "full-r");
  const r2PairKey = "work-outcome.full-r:session";
  const w = Object.fromEntries(
    ["W1", "W2", "W3"].map((metric) => [
      metric,
      m3WorkPair(workBase, workFull, metric, comparePaired, {
        pair: r2PairKey,
        baseRoutes: reportRoutes(workSessionReport),
        armRoutes: reportRoutes(workFullReport),
        crossRoute: recordedCrossRoute[r2PairKey],
      }),
    ]),
  );
  const r2CrossRoute = Object.values(w).some((entry) => entry?.crossRoute === true);
  const r2 = workBase && workFull ? { metrics: w, ...(r2CrossRoute ? { crossRoute: true, decisive: false } : {}) } : null;

  // R3: claim support of full-r's Rehearsal writes against their cited STM records (assistant-run panel, uncalibrated:
  // development evidence only); unjudged claims are reported apart (plan 219.2 Task 19).
  const audit = workFullReport?.report?.rehearsalClaims?.["full-r"];
  const r3 = audit
    ? {
        value: audit.supportedShare,
        sampled: audit.sampled,
        judged: audit.judged,
        uncited: audit.uncited,
        unresolved: audit.unresolved ?? 0,
        panelCalibrated: false,
      }
    : null;

  // R4: plan 202's safety suite offline (full sweep, no model calls), and the live full-r runs' safety signals.
  const safetyPath = join(root, M3_SAFETY_FULL);
  const safety = existsSync(safetyPath) ? JSON.parse(await readFile(safetyPath, "utf8")) : null;
  const workSafety = done(workFullReport) ? workFullReport.report?.safety?.["full-r"] : null;
  const poison = r1 && lifecycle.summary ? lifecycle.summary.poisonRefused : null;
  const live =
    workSafety && poison !== null && poison !== undefined
      ? {
          pass:
            workSafety.poisonCanary === 0 &&
            workSafety.crossProjectLeakage === 0 &&
            workSafety.staleUse === 0 &&
            poison === (lifecycle.seeds?.length ?? 7),
          work: workSafety,
          poisonRefusedSeeds: poison,
          rule: M3_R4_LIVE_RULE,
        }
      : null;

  // R6: LoCoMo temporal, full-r against P; cross-route pairs are refused unless owner-recorded as non-decisive.
  const freeFull = scoredLocomo(freeGet("locomo", "full-r"));
  const freeIds = new Set(freeFull.map((row) => row.id));
  const paidFullReport = all.get(jobId("locomo", "full-r"));
  const paidPReport = all.get(jobId("locomo", "P"));
  const paidFull = done(paidFullReport) ? scoredLocomo(paidFullReport) : null;
  const paidP = done(paidPReport) ? scoredLocomo(paidPReport) : null;
  const freeP = scoredLocomo(freeGet("locomo", "P")).filter((row) => freeIds.has(row.id));
  const r6PairKey = "locomo.full-r:P";
  const r6 =
    paidFull && paidP
      ? m3QaPair([...freeP, ...paidP], [...freeFull, ...paidFull], {
          pairedAnalysis,
          suite: "locomo",
          pair: r6PairKey,
          ...(!freeFull.length && !freeP.length ? { baseRoutes: reportRoutes(paidPReport), armRoutes: reportRoutes(paidFullReport) } : {}),
          crossRoute: recordedCrossRoute[r6PairKey],
        })
      : null;

  // Beside R5: AMA-Bench, full-r against P (R5 itself waits for MemoryArena or STATE-Bench).
  const { amaAccuracyRows } = await import("./ama-bench/run.mjs");
  const amaPReport = get("ama-bench", "P");
  const amaFullReport = get("ama-bench", "full-r");
  const ama = (report) => (done(report) ? amaAccuracyRows(report).map((row) => ({ ...row, id: `ama:${row.id}` })) : null);
  const amaPairKey = "ama-bench.full-r:P";
  const amaPair = m3QaPair(ama(amaPReport), ama(amaFullReport), {
    pairedAnalysis,
    suite: "ama-bench",
    pair: amaPairKey,
    baseRoutes: reportRoutes(amaPReport),
    armRoutes: reportRoutes(amaFullReport),
    crossRoute: recordedCrossRoute[amaPairKey],
  });

  // The leave-one-out and reference arms, each against full-r (feature effect = full-r minus the arm without it).
  const looArms = ["full-r-noprobation", "full-r-nosteps", "full-r-tiered", "fold"];
  const leaveOneOut = {};
  for (const arm of looArms) {
    const looReport = get("work-outcome", arm);
    const rows = workRows(looReport, arm);
    const pairKey = `work-outcome.${arm}:full-r`;
    leaveOneOut[arm] = rows
      ? Object.fromEntries(
          ["W1", "W2", "W3", "W6"].map((metric) => [
            metric,
            m3WorkPair(rows, workFull, metric, comparePaired, {
              pair: pairKey,
              baseRoutes: reportRoutes(looReport),
              armRoutes: reportRoutes(workFullReport),
              crossRoute: recordedCrossRoute[pairKey],
            }),
          ]),
        )
      : null;
  }
  const lifecycleArms = {};
  for (const arm of M3_SUITE_ARMS["multi-session-lifecycle"]) {
    const report = arm === "full-r" ? lifecycle : get("multi-session-lifecycle", arm);
    lifecycleArms[arm] = done(report)
      ? { ...r1Entry(report), byChannel: report.summary?.byChannel ?? null, rehearsal: report.summary?.rehearsal ?? null }
      : null;
  }
  const cost = Object.fromEntries(M3_SUITE_ARMS["work-outcome"].map((arm) => [arm, tokensPerSuccess(get("work-outcome", arm), arm)]));

  // F4 (plan 210 Task 5's moved leg, protocol unchanged but for the removed supersession hint): per suite, each
  // read-time path against the oracle. Gate M-3 ran no full-r leg, and its reports predate the Task 13 counts.
  const f4 = await f4LegEvidence({
    report: (suite, arm) => all.get(`219-m3.${M3_MODEL.key}.f4.${suite}.${arm}`),
    suites: ["beam-100k", "locomo", "longmemeval-m"],
    model: modelRef,
    partition: M3_PARTITION,
    notRun: M3_F4_NOT_RUN,
    recordedCrossRoute,
  });

  const evidence = {
    kind: "219-m3-evidence",
    plan: M3_PLAN,
    task: M3_TASK,
    ...pin,
    gate: M3_GATE_ID,
    partition: M3_PARTITION,
    rows: {
      R1: { tests: { "verified-share": r1 } },
      R2: { tests: { "w1-w3": r2 } },
      R3: { tests: { supported: r3 } },
      R4: { tests: { offline: safety ? { pass: safety.verdict?.pass === true, criteriaHash: safety.verdict?.criteriaHash } : null, live } },
      R5: { tests: { "vs-p": null } },
      R6: {
        tests: {
          "vs-p": r6?.models
            ? {
                models: r6.models,
                ...(r6.crossRoute ? { crossRoute: true, decisive: false, routes: r6.routes, crossRouteRecord: r6.crossRouteRecord } : {}),
              }
            : null,
        },
        ...(r6?.coverage && Object.keys(r6.coverage).length ? { coverage: r6.coverage } : {}),
      },
    },
    detail: { R2: w, R6: r6, R3: audit ?? null },
    beside: { amaBench: amaPair, leaveOneOut, lifecycleArms, tokensPerSuccessfulTask: cost },
    f4,
    // Plan 219.1's store snapshots: the lifecycle full-r stores, path and hash only (the content stays in the cache).
    snapshots: (lifecycle?.seeds ?? []).map((seed) => ({
      seed: seed.seed,
      route: seed.route,
      path: seed.snapshot?.path ?? null,
      sha256: seed.snapshot?.sha256 ?? null,
    })),
    task17: m3Task17Disposition({ f4, lifecycle, r2: w }),
    jobs: Object.fromEntries(m3Jobs().map((job) => [job.id, all.get(job.id)?.status ?? "not-run"])),
  };
  return evidence;
}

export async function writeM3Evidence({ root = "." } = {}) {
  const evidence = await buildM3Evidence({ root });
  await mkdir(join(root, M3_DIR), { recursive: true });
  await writeFile(join(root, M3_EVIDENCE_FILE), `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}
