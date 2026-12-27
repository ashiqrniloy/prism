#!/usr/bin/env bun
/**
 * Plan 209 Task 6: one live work-outcome job (one answer model, one arm, the `dev` partition), run as a child of
 * `campaign.mjs --plan 209`. It spends only the reservation its journal already holds
 * (`PRISM_MEMORY_BENCH_JOURNAL` / `PRISM_MEMORY_BENCH_ATTEMPT`), so it cannot be started outside an approved campaign.
 *
 * Usage is the wire proxy's (answer and simulator routes; the claim panel accounts its own), the job resumes per
 * persona-arm from `.cache/memory-bench/209/checkpoints/`, and the report it writes carries ids, counts and scores
 * only. Keys stay refs: the providers read them from the live env file and the proxy strips them from every log.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { memoryProductHash } from "../acceptance.mjs";
import { requireAttemptReservation, stableHash } from "../journal.mjs";
import { CLAIM_JUDGE_INPUT_BOUND, judgeFailureCode, openClaimJudges } from "../ontology-audit.mjs";
import { QUOTA_EXIT_CODE, QUOTA_FAILURE, QuotaExhausted } from "../quota.mjs";
import { liveProviders, loadEnv, refOf } from "../run.mjs";
import { missingUsageCount } from "../usage.mjs";
import { M41_FAMILIES, M41_HARNESSES, M41_RUN_LIMITS, readM411Partitions } from "./m41-families.mjs";
import { M41_ENFORCEMENT_GRADER } from "./m41-metrics.mjs";
import { ADEV_AUDIT_ARM, ADEV_GATE, M5_SLEEP_EVERY } from "./memory-arms.mjs";
import { workOutcomeManifestPin } from "./metrics.mjs";
import { runWorkOutcome, SCORED_SESSION_FAILURES as SCORED_FAILURES } from "./run.mjs";
import { assertScreen209Partition, SCREEN209_CHECKPOINTS, SCREEN209_WIRE } from "./screen.mjs";

/**
 * Gate M-3's output reserve on every route (answer, STM and Rehearsal workers, simulator): hy4-flash-free at thinking
 * low spends 4,096 tokens on reasoning before a tool call (the gate M-3 smoke: Rehearsal capped with no write); plan
 * 218.5 settled on 16,384 for this model. Nemotron on Bedrock takes 4,096: AWS reserves the whole output limit against the
 * per-minute quota at the start of a call, and its answers stay under 2,900 (plan 223 Task 0.6).
 */
export const workOutcomeOutputTokens = ({ gate, model }) =>
  /nemotron/.test(model ?? "")
    ? 4096
    : gate === "M-3" || gate === "M-T.D" || gate === ADEV_GATE || gate === "R3" || gate === "M-4" || gate === "M-4.1" || gate === "M-5"
      ? 16_384
      : gate === "K-1"
        ? 8192
        : 4096;
/**
 * The persona families a live job may name: gate M-4's recurring-failure family (plan 220 Task 8), and gate M-4.1's four
 * (plan 220.1 Task 8), which only a `--gate M-4.1` job runs (`m41-run.mjs`).
 */
export const LIVE_WORK_FAMILIES = Object.freeze(["recurring-failure", ...M41_FAMILIES]);
// Plan 221 Task 7: gate M-5 runs gate M-4.1's families too (`full` against `no-sleep`).
const isM41Job = (options) => (options.gate === "M-4.1" || options.gate === "M-5") && M41_FAMILIES.includes(options.family);
const isM5Job = (options) => options.gate === "M-5";
/** Plan 223 Task 1: gate A-dev (`../dev-check.mjs`); only its full arm's claims go to the judges (W5, design section 3). */
const isADev = (options) => options.gate === ADEV_GATE;
export const auditsClaims = (options) => !isADev(options) || (options.arm === ADEV_AUDIT_ARM && options.claimAudit !== false);

const tally = (codes) =>
  Object.entries(codes)
    .map(([code, count]) => `${code} x${count}`)
    .join(", ");
/** One judge route gave nothing usable too many times running. `codes` counts the failures of that run by code. */
export class JudgeRouteDown extends Error {
  constructor(ref, failures, codes = {}) {
    super(`judge ${ref} failed ${failures} calls in a row (${tally(codes)}); the job stops before the other judges are paid for nothing`);
    this.name = "JudgeRouteDown";
  }
}
/** The harness's own bound on judge calls ran out. No route failed, and nothing more is sent. */
export class JudgeBudgetSpent extends Error {
  constructor() {
    super(
      "the claim audit reached its own judge budget (wire attempts, tokens or time) before every claim was judged; raise --judge-calls",
    );
    this.name = "JudgeBudgetSpent";
  }
}
export const JUDGE_BREAKER_LIMIT = 6;
/**
 * Replies in a row that hold no verdict. A hard claim is asked three times and four claims run side by side, so twelve in a
 * row can be four hard claims (plan 222 Task 2.1: Ergo gave no verdict on 13 of 45). Twice that is a judge that cannot do it.
 */
export const JUDGE_UNREADABLE_LIMIT = 24;
/**
 * Stops a claim audit whose judge route is down. In plan 223 Task 0.5 one judge failed before any call left, twice, and
 * every claim was re-judged two more times by the judge that worked: $6.90 for an audit that could not finish. After
 * `limit` route failures in a row no judge is called again, and `check()` fails the job. Persona checkpoints are kept.
 *
 * A reply that cannot be read as a verdict is no route failure: it clears that count and has its own, larger one. The
 * harness's own judge budget (`judge_budget`) is neither: it stops the audit at once, under its own name. The A-dev smoke
 * booked 30 attempts for 28 claims and two judges, and the refusals after the 30th read as "Ergo is down".
 *
 * `failures()` counts every failure per judge and code, for the report. `verdicts` (see {@link judgeVerdictCache}) keeps each
 * judge's answer, so a claim asked again for one judge's sake does not pay the other.
 */
export function judgeBreaker(judges, { limit = JUDGE_BREAKER_LIMIT, unreadable = JUDGE_UNREADABLE_LIMIT, verdicts } = {}) {
  let down;
  const failures = {};
  const count = (into, code) => {
    into[code] = (into[code] ?? 0) + 1;
  };
  return {
    check() {
      if (down) throw down;
    },
    failures: () => structuredClone(failures),
    judges: judges.map((judge) => {
      const streak = { route: {}, verdict: {} };
      const total = (codes) => Object.values(codes).reduce((sum, n) => sum + n, 0);
      return {
        ...judge,
        generate: async (...args) => {
          if (down) throw down;
          const saved = verdicts?.get(judge.ref, args);
          if (saved) return saved;
          try {
            const reply = await judge.generate(...args);
            streak.route = {};
            streak.verdict = {};
            await verdicts?.set(judge.ref, args, reply);
            return reply;
          } catch (error) {
            const code = judgeFailureCode(error);
            failures[judge.ref] ??= {};
            count(failures[judge.ref], code);
            if (code === "judge_budget") down ??= new JudgeBudgetSpent();
            else {
              const kind = code.startsWith("verdict_") ? "verdict" : "route";
              if (kind === "verdict") streak.route = {};
              count(streak[kind], code);
              const inRow = total(streak[kind]);
              if (inRow >= (kind === "verdict" ? unreadable : limit)) down ??= new JudgeRouteDown(judge.ref, inRow, streak[kind]);
            }
            throw error;
          }
        },
      };
    }),
  };
}

/**
 * Each judge's verdicts of one job, kept beside its persona checkpoints: an audit that stops halfway pays only for the
 * claims it had not read. One line per verdict: a hash of the judge and its prompt, the label and the note numbers.
 */
export async function judgeVerdictCache(path) {
  const saved = new Map();
  const text = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  for (const line of text.split("\n").filter(Boolean)) {
    try {
      const { key, label, needed } = JSON.parse(line);
      saved.set(key, { label, needed });
    } catch {
      // The last line of a job that was killed while it wrote.
    }
  }
  const keyOf = (ref, [prompt, options]) => stableHash({ ref, prompt, instruction: options?.instruction ?? null });
  return {
    get: (ref, args) => saved.get(keyOf(ref, args)),
    async set(ref, args, { label, needed }) {
      const key = keyOf(ref, args);
      saved.set(key, { label, needed });
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, `\n${JSON.stringify({ key, label, needed })}`);
    },
  };
}

export function workOutcomeProtocol(options, productHash) {
  return stableHash({
    productHash,
    pin: workOutcomeManifestPin(),
    model: options.model,
    simulator: options.simulator,
    judges: options.judges,
    partition: options.partition,
    maxOutputTokens: workOutcomeOutputTokens(options),
    arm: options.arm,
    fabricOverlay: options.fabricOverlay,
    worker: options.worker,
    rehearsalModel: options.rehearsalModel,
    // Plan 220 Task 8: only a job that names a family hashes it, so every earlier protocol (and checkpoint) is unchanged.
    ...(options.family ? { family: options.family } : {}),
    // Gate M-4 (owner, 2026-12-06): its correction and W1/RF read any wrong value; earlier protocols are unchanged.
    // Gate M-4.1's N10 jobs read the same way (plan 220.1 Task 8).
    ...(options.gate === "M-4" || options.gate === "M-4.1" || options.gate === "M-5" ? { anyWrongAction: true } : {}),
    // Plan 222 Task 2.1: the R3 re-read pins its gate and its named personas; every earlier protocol is unchanged.
    ...(options.gate === "R3" ? { gate: options.gate, personaIds: options.personaIds ?? null } : {}),
    // Plan 223 Task 0.5: gate M-T's deferred jobs pin their gate and persona cap.
    ...(options.gate === "M-T.D" ? { gate: options.gate, personaLimit: options.personaLimit ?? null } : {}),
    // Plan 223 Task 1: a gate A-dev job pins its gate, its persona cap and the sleep cadence.
    ...(isADev(options) ? { gate: options.gate, personaLimit: options.personaLimit ?? null, sleepEvery: M5_SLEEP_EVERY } : {}),
    // Plan 222 Task 3: gate K-1 work-outcome jobs pin the gate and their persona cap.
    ...(options.gate === "K-1"
      ? { gate: options.gate, personaLimit: options.personaLimit ?? null, personaIds: options.personaIds ?? null }
      : {}),
    // Plan 221 Task 7: a gate M-5 job pins the gate, its personas count, the per-run ceilings and the sleep cadence.
    ...(options.gate === "M-5"
      ? { gate: options.gate, personaLimit: options.personaLimit ?? null, runLimits: M41_RUN_LIMITS, sleepEvery: M5_SLEEP_EVERY }
      : {}),
    // Plan 223 Task 0.6: a long-lived job pins its harness version and that harness's content.
    ...(options.harness ? { harness: options.harness, contentHashes: readM411Partitions().contentHashes } : {}),
    // A gate M-4.1 family job also pins its personas count and the gate (its metric version is in the product of the run).
    // Its per-run ceilings too (Task 12, maxTurns 16 → 64): a persona run under the old cap never resumes.
    ...(options.gate === "M-4.1" ? { gate: options.gate, personaLimit: options.personaLimit ?? null, runLimits: M41_RUN_LIMITS } : {}),
    // Owner 2026-12-14: an enforcement persona graded on one command line never resumes under the rule-scope grader
    // (its checkpointed rows hold the old honoured and false-ask counts).
    ...(options.gate === "M-4.1" && options.family === "enforcement" ? { enforcementGrader: M41_ENFORCEMENT_GRADER } : {}),
  });
}

export function parseLiveArgs(argv) {
  const options = { partition: "dev", concurrency: 2, answerFreeOnly: false, judgeCalls: 400 };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--job") options.job = next();
    else if (arg === "--model") options.model = next();
    else if (arg === "--arm") options.arm = next();
    else if (arg === "--simulator") options.simulator = next();
    else if (arg === "--judges") options.judges = next().split(",");
    else if (arg === "--partition") options.partition = next();
    else if (arg === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (arg === "--concurrency") options.concurrency = Number(next());
    else if (arg === "--judge-calls") options.judgeCalls = Number(next());
    else if (arg === "--output") options.output = next();
    else if (arg === "--free-only") options.answerFreeOnly = true;
    // Plan 223 Task 1, amendment 1: gate A-dev only (`auditsClaims`).
    else if (arg === "--no-claim-audit") options.claimAudit = false;
    else if (arg === "--personas") options.personaLimit = Number(next());
    // Plan 222 Task 2.1: the personas by id (gate M-3's seven for the R3 re-read).
    else if (arg === "--persona-ids") options.personaIds = next().split(",").filter(Boolean);
    // Plan 210 Task 5: a JSON fabric overlay on the arm (leave-one-out or add-one), part of the protocol hash.
    else if (arg === "--fabric-overlay") options.fabricOverlay = JSON.parse(next());
    // Plan 219 Task 7 (gate M-3): the STM/Rehearsal worker route and the tiered arm's Rehearsal route (paid allowed).
    else if (arg === "--worker") options.worker = next();
    else if (arg === "--rehearsal-model") options.rehearsalModel = next();
    else if (arg === "--gate") options.gate = next();
    else if (arg === "--family") options.family = next();
    else if (arg === "--harness") options.harness = next();
    // The campaign passes its previous attempt's report; this job resumes from its persona checkpoints instead.
    else if (arg === "--resume") next();
    else throw new Error(`MemoryBenchArguments: unknown flag ${arg}`);
  }
  for (const key of ["job", "model", "arm", "simulator", "judges", "output"])
    if (!options[key]) throw new Error(`MemoryBenchArguments: --${key} is required`);
  if (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens < 1)
    throw new Error("MemoryBenchArguments: --max-input-tokens must be a positive integer");
  assertScreen209Partition(options.partition);
  if (options.family !== undefined && !LIVE_WORK_FAMILIES.includes(options.family))
    throw new Error(`MemoryBenchArguments: unknown work-outcome family ${options.family}`);
  if (options.harness !== undefined && (options.gate !== "M-5" || !M41_HARNESSES.includes(options.harness) || !options.family))
    throw new Error("MemoryBenchArguments: --harness names a persona harness of a --gate M-5 family job");
  if (M41_FAMILIES.includes(options.family) && options.gate !== "M-4.1" && options.gate !== "M-5")
    throw new Error(`MemoryBenchArguments: the ${options.family} family belongs to --gate M-4.1 or --gate M-5`);
  return options;
}

async function usageRows(proxies) {
  const rows = [];
  for (const { proxy, usageLog } of proxies) {
    await proxy.drain();
    try {
      rows.push(
        ...(await readFile(usageLog, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return rows;
}

/**
 * Persona-arm checkpoints, keyed by the protocol (criteria pin, model, simulator, arm): a changed protocol never resumes.
 * `carry` (`{ job, model }`, the owner's word only) also reads the finished persona-arms of an earlier job on another
 * model, and marks each with the model that ran it.
 */
export function personaCheckpoint({ job, protocol, root = SCREEN209_CHECKPOINTS }) {
  const dir = join(root, job.replace(/[^\w.+-]/g, "_"), protocol.slice(0, 16));
  const path = (key) => join(dir, `${stableHash(key).slice(0, 24)}.json`);
  return {
    dir,
    async load(key) {
      try {
        return JSON.parse(await readFile(path(key), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return undefined;
    },
    async save(key, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path(key), JSON.stringify(value));
    },
  };
}

/**
 * Nemotron simulates the user with thinking on: without it, it repeated the session's opening on 14 of 16 replayed turns
 * where Ergo 1.0, DeepSeek v4.1 Flash and Nemotron thinking all ended the session (plan 223 Task 0.6).
 */
export const simulatorModel = (model) =>
  /nemotron/.test(model?.model ?? "")
    ? { ...model, compat: { ...model.compat, thinkingFamily: "openai_reasoning", reasoning_effort: "high" } }
    : model;

export async function runLiveJob(options) {
  const reserved = await requireAttemptReservation({
    journalPath: process.env.PRISM_MEMORY_BENCH_JOURNAL,
    attemptId: process.env.PRISM_MEMORY_BENCH_ATTEMPT,
    maxInputTokens: options.maxInputTokens,
  });
  if (resolve(reserved.attempt.output) !== resolve(options.output))
    throw new Error("WorkOutcomeArguments: --output does not match the reserved attempt");
  loadEnv();
  const wire = join(SCREEN209_WIRE, basename(options.output, ".json"));
  await mkdir(join(wire, "answer"), { recursive: true, mode: 0o700 });
  await mkdir(join(wire, "simulator"), { recursive: true, mode: 0o700 });
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usageComplete: true, usageMissingExchanges: 0, byRoute: {} };
  let answer, simulator, panel, breaker;
  const sum = (rows) => ({
    inputTokens: rows.reduce((n, row) => n + (row.inputTokens ?? 0), 0),
    cacheReadTokens: rows.reduce((n, row) => n + (row.cacheReadTokens ?? 0), 0),
    outputTokens: rows.reduce((n, row) => n + (row.outputTokens ?? 0), 0),
    exchanges: rows.length,
    usageMissingExchanges: missingUsageCount(rows),
  });
  const account = async () => {
    // Per route, so the paid answer model's USD is read from its own rows, never the free simulator's.
    const answerRows = await usageRows(answer?.proxies ?? []);
    const simulatorRows = await usageRows(simulator?.proxies ?? []);
    await panel?.account();
    const judgeUsage = panel?.usage();
    usage.byRoute = { answer: sum(answerRows), simulator: sum(simulatorRows), ...(judgeUsage ? { judges: judgeUsage } : {}) };
    const rows = Object.values(usage.byRoute);
    const all = sum(rows);
    all.usageMissingExchanges = rows.reduce((n, row) => n + row.usageMissingExchanges, 0);
    usage.inputTokens = all.inputTokens;
    usage.cacheReadTokens = all.cacheReadTokens;
    usage.outputTokens = all.outputTokens;
    usage.usageMissingExchanges = all.usageMissingExchanges;
    usage.usageComplete = all.usageMissingExchanges === 0;
    if (usage.inputTokens >= options.maxInputTokens) throw new Error("WorkOutcomeTokenCeiling");
  };
  const m3 = options.gate === "M-3";
  const r3 = options.gate === "R3";
  const k1 = options.gate === "K-1";
  const dmt = options.gate === "M-T.D";
  const productHash = await memoryProductHash();
  const protocol = workOutcomeProtocol(options, productHash);
  const quota = {};
  const base = {
    productHash,
    protocol,
    kind: isADev(options)
      ? "223-adev-job"
      : r3 || k1
        ? "222-k1-job"
        : isM5Job(options)
          ? "221-m5-job"
          : isM41Job(options)
            ? "220.1-m41-job"
            : dmt
              ? "223-deferred-mt-job"
              : m3
                ? "219-work-outcome-job"
                : "209-work-outcome-job",
    plan: isADev(options)
      ? "223"
      : r3 || k1
        ? "222"
        : options.harness
          ? "223"
          : isM5Job(options)
            ? "221"
            : isM41Job(options)
              ? "220.1"
              : dmt
                ? "223"
                : m3
                  ? 219
                  : 209,
    task: isADev(options)
      ? "1"
      : r3
        ? "2.1"
        : k1
          ? 3
          : options.harness
            ? "0.6"
            : isM5Job(options)
              ? 7
              : isM41Job(options)
                ? 8
                : dmt
                  ? "0.5"
                  : m3
                    ? 7
                    : 6,
    jobId: options.job,
    attemptId: reserved.attempt.attemptId,
    arm: options.arm,
    ...(options.family ? { family: options.family } : {}),
    ...(options.harness ? { harness: options.harness } : {}),
    models: {
      answer: options.model,
      simulator: options.simulator,
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.rehearsalModel ? { rehearsal: options.rehearsalModel } : {}),
    },
    ...(options.fabricOverlay ? { fabricOverlay: options.fabricOverlay } : {}),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.rehearsalModel ? { rehearsalModel: options.rehearsalModel } : {}),
    partition: options.partition,
    maxInputTokens: options.maxInputTokens,
    usageSource: "wire-proxy",
  };
  // Why judges gave no verdict, per judge and code (never a reply): an audit that ends well can still have had failures.
  const judgeFailures = () => (breaker ? { judgeFailures: breaker.failures() } : {});
  const write = (body) => writeFile(options.output, `${JSON.stringify({ ...body, ...judgeFailures() }, null, 2)}\n`);
  try {
    // The worker routes ride the answer proxy (one provider per id); a paid tiered Rehearsal route lifts free-only.
    const answerRefs = [...new Set([options.model, options.worker, options.rehearsalModel].filter(Boolean))].map(refOf);
    answer = await liveProviders(answerRefs, join(wire, "answer"), {
      freeOnly: options.answerFreeOnly,
      catalogPacing: true,
      quota,
      beforeAttempt: account,
      maxOutputTokens: workOutcomeOutputTokens(options),
    });
    // 4096, the evals simulator's own output bound: a reasoning model thinks first, and a 1024 cap left it no room for
    // the reply (plan 209 Task 6: every failed simulator turn stopped on max_output_tokens with empty text).
    simulator = await liveProviders([refOf(options.simulator)], join(wire, "simulator"), {
      catalogPacing: true,
      quota,
      beforeAttempt: account,
      maxOutputTokens: workOutcomeOutputTokens(options),
    });
    // Gate M-4.1's family jobs score deterministic actions only (no claim panel, plan 220.1 harness design §9).
    if (!isM41Job(options) && auditsClaims(options))
      panel = await openClaimJudges({
        refs: options.judges,
        calls: options.judgeCalls,
        root: join(wire, "judges"),
        quota,
        beforeAttempt: account,
        // The wrapper books each attempt's whole context window (plan 221 Task 7 follow-up: under the 8K-per-call default
        // Claude Haiku 5.5 judged no W5 claim at gates M-4.1 and M-5). The journal reservation still bounds spend.
        // Raise wallMs to 12 hours so long multi-persona runs (e.g. 40-persona R3 rerun) do not trip the 4h default before judging.
        // Raise retries429 to 6 for transient rate-limit bursts in W5/R3 (plan 222 Task 6, H5).
        limits: { inputTokens: options.judgeCalls * 3 * CLAIM_JUDGE_INPUT_BOUND, wallMs: 43_200_000, retries429: 6 },
      });
    const checkpoint = personaCheckpoint({ job: options.job, protocol });
    if (panel && isADev(options))
      breaker = judgeBreaker(panel.judges, { verdicts: await judgeVerdictCache(join(checkpoint.dir, "judge-verdicts.jsonl")) });
    const workers = options.worker
      ? { workers: { worker: options.worker, rehearsal: options.rehearsalModel, workerSpec: answer.models.get(options.worker) } }
      : {};
    const report = isM41Job(options)
      ? await (await import("./m41-run.mjs")).runM41({
          offline: false,
          partition: options.partition,
          families: [options.family],
          arms: [options.arm],
          providers: answer.providers,
          model: answer.models.get(options.model),
          simulatorProviders: simulator.providers,
          simulatorModel: simulatorModel(simulator.models.get(options.simulator)),
          concurrency: options.concurrency,
          ...(options.harness ? { harness: options.harness } : {}),
          ...(options.personaLimit ? { personaLimit: options.personaLimit } : {}),
          checkpoint,
          shouldStop: () => quota.hit === true,
          ...workers,
        })
      : await runWorkOutcome({
          offline: false,
          partition: options.partition,
          arms: [options.arm],
          ...(options.family ? { families: [options.family] } : {}),
          // Gate M-4 (owner, 2026-12-06): the correction and W1/RF read any wrong value of the action; gate M-4.1's N10 too.
          ...(options.gate === "M-4" || options.gate === "M-4.1" || options.gate === "M-5" ? { anyWrongAction: true } : {}),
          providers: answer.providers,
          model: answer.models.get(options.model),
          simulatorProviders: simulator.providers,
          simulatorModel: simulatorModel(simulator.models.get(options.simulator)),
          judges: breaker?.judges ?? panel?.judges ?? [],
          ...(isADev(options) ? { activity: true, auditArms: auditsClaims(options) ? [options.arm] : [] } : {}),
          concurrency: options.concurrency,
          ...(options.personaLimit ? { personaLimit: options.personaLimit } : {}),
          ...(options.personaIds ? { onlyPersonas: options.personaIds } : {}),
          ...(options.harness ? { harness: options.harness } : {}),
          checkpoint,
          shouldStop: () => quota.hit === true,
          ...(options.fabricOverlay ? { fabricOverlay: options.fabricOverlay } : {}),
          // `workerSpec` is the worker's catalog model: the mem0 baseline's extraction calls go to it directly (plan 219.2 Task 16).
          ...(options.worker
            ? { workers: { worker: options.worker, rehearsal: options.rehearsalModel, workerSpec: answer.models.get(options.worker) } }
            : {}),
        });
    await account().catch((error) => {
      if (error.message !== "WorkOutcomeTokenCeiling") throw error;
    });
    if (quota.hit) throw new QuotaExhausted();
    breaker?.check();
    // A failed session is a provider or harness fault, never a score: the job fails and the campaign re-runs it from
    // the persona checkpoints (failed persona-arms are not checkpointed). Codes only.
    // The agent exhausting its own run limits is a scored outcome (W6 0), not a fault; everything else is a fault.
    // A gate M-4.1 report nests its rows by family, then arm.
    const allRows = isM41Job(options)
      ? Object.values(report.rows).flatMap((byArm) => Object.values(byArm).flat())
      : Object.values(report.rows).flat();
    const faults = allRows.filter((row) => row.failureCode && !SCORED_FAILURES.has(row.failureCode));
    const failed = report.personas.filter((persona) => faults.some((row) => row.cluster === persona.id));
    const codes = [...new Set(faults.map((row) => row.failureCode))].sort();
    await write({
      ...base,
      status: failed.length ? "failed" : "completed",
      ...(failed.length
        ? {
            failure: {
              name: "WorkOutcomeSessionFailures",
              message: `failed sessions in ${failed.length} persona-arms: ${codes.join(", ")}`,
            },
          }
        : {}),
      ...usage,
      report,
    });
    return failed.length ? 1 : 0;
  } catch (error) {
    const quotaStop = quota.hit || error instanceof QuotaExhausted;
    const ceiling = !quotaStop && /WorkOutcomeTokenCeiling|CampaignBudgetBlocked/.test(`${error.name} ${error.message}`);
    await account().catch(() => {});
    await write({
      ...base,
      status: ceiling ? "token-ceiling" : "failed",
      ...usage,
      // Error names and messages only; they carry no persona text.
      failure: quotaStop
        ? QUOTA_FAILURE
        : {
            name: error.name,
            message: String(error.message).slice(0, 500),
            cause: error.cause ? { message: String(error.cause.message ?? error.cause).slice(0, 500) } : undefined,
          },
    });
    return quotaStop ? QUOTA_EXIT_CODE : 1;
  } finally {
    for (const { proxy } of [...(answer?.proxies ?? []), ...(simulator?.proxies ?? [])]) proxy.stop();
    await panel?.close();
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runLiveJob(parseLiveArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
