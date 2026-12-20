#!/usr/bin/env bun
/**
 * Plan 220.1 Task 11: one FrontierMemory job: per arm, learn from the corpus, then run the tasks through Harbor with the
 * Prism agent, then score with upstream's rule (`adapter.mjs`).
 *
 *   # offline: scripted models; the checkout's smoke corpus; the reference steps replayed through the Prism agent
 *   timeout 1800 bun scripts/memory-bench/external/frontiermemory/run.mjs --offline --arms RT,+all-41 \
 *     [--tasks dapt-intrusion-detection-workflow-learning,automationbench-marketing-content-gap-analysis] [--mode oracle|nothing] \
 *     [--output <report.json>]
 *
 * Harbor runs with a scrubbed environment (no provider keys: several task compose files forward them into the
 * containers) on rootless Podman (`-e podman`, `podman-compose` from the locked environment). The Prism agent runs in
 * this process; Harbor's seam reaches it over a Unix socket. Datasets and jobs stay under the cache root; the report
 * holds ids, counts, rewards and hashes only.
 *
 *   # live (plan 220.1 Task 12): one arm, a child of an approved campaign attempt (PRISM_MEMORY_BENCH_JOURNAL /
 *   # PRISM_MEMORY_BENCH_ATTEMPT); the gated corpus fetched first (fetch.mjs --corpus)
 *   bun scripts/memory-bench/external/frontiermemory/run.mjs --job <id> --arm RT --model anthropic/claude-haiku-5-5 \
 *     --worker anthropic/claude-haiku-5-5 --max-input-tokens <n> --output <reserved path> [--corpus-files <n>] [--tasks …]
 *
 * The live run leaves out the three APEX tasks (their verifiers call an OpenAI judge; owner decision m41GateModels,
 * 2026-12-09) and learns resumably: a rerun of the same job and protocol continues after the last whole trajectory.
 * `--corpus-files n` learns the first n corpus files in SHA256SUMS order (the pilot's cost sample only).
 * Exit codes: 0 completed, 1 failed or token ceiling, 5 provider usage limit (the campaign waits).
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { memoryProductHash } from "../../acceptance.mjs";
import { usageRows } from "../../ama-bench/run.mjs";
import { requireAttemptReservation, stableHash } from "../../journal.mjs";
import { QUOTA_EXIT_CODE, QUOTA_FAILURE, QuotaExhausted } from "../../quota.mjs";
import { estimatedUsage, liveProviders, loadEnv, missingUsageCount, refOf } from "../../run.mjs";
import { baselineArmConfigHash, stopLiveMem0Embedder, withLoopbackOnlyNetwork } from "../../work-outcome/baseline-arms.mjs";
import {
  createTrialHost,
  FRONTIERMEMORY_ARM_IDS,
  frontierMemoryArmConfig,
  frontierMemoryOfflineRoutes,
  LEARN_LIMITS,
  learnFrontierMemory,
  oracleStageTool,
  runFrontierMemoryTrial,
  scoreFrontierMemoryJobs,
} from "./adapter.mjs";
import {
  FRONTIERMEMORY_PIN,
  FRONTIERMEMORY_TASK_IDS,
  frontierMemoryPaths,
  frontierMemorySmokeCorpus,
  verifyFrontierMemoryCode,
  verifyFrontierMemoryCorpus,
  verifyFrontierMemoryEnv,
  verifyFrontierMemoryTasks,
} from "./fetch.mjs";

export const FRONTIERMEMORY_REPORT_KIND = "220.1-frontiermemory-job";
/**
 * The offline sample: one shell task (its reference is `solve.sh`) and one MCP task (its reference replays MCP calls).
 * Both build from pinned images and pinned packages. `build-word2vec-pipeline` was the first shell sample; its image
 * (r-base, every NLTK corpus, an unpinned requirements file from bigcodebench `main`) did not finish building in 50
 * minutes, so it is not reproducible offline.
 */
export const FRONTIERMEMORY_OFFLINE_TASKS = Object.freeze([
  "dapt-intrusion-detection-workflow-learning",
  "automationbench-marketing-content-gap-analysis",
]);
/** The three tasks whose verifiers grade with an LLM judge (upstream pins `openai/gpt-5.6-sol`): never offline. */
export const FRONTIERMEMORY_JUDGED_TASKS = Object.freeze(FRONTIERMEMORY_TASK_IDS.filter((id) => id.startsWith("apex-")));
/** The live tasks: all but the judged APEX three (no OpenAI key funds their judge; owner, 2026-12-09). */
export const FRONTIERMEMORY_LIVE_TASKS = Object.freeze(FRONTIERMEMORY_TASK_IDS.filter((id) => !FRONTIERMEMORY_JUDGED_TASKS.includes(id)));
/** Sampling as AMA-Bench's: thinking low, 16,384 output tokens reserved for the main agent. */
export const FRONTIERMEMORY_SAMPLING = Object.freeze({ thinkingLevel: "low", mainOutputTokens: 16_384 });
const ADAPTER_DIR = new URL(".", import.meta.url).pathname;
/** A cold image build can outrun a task's 600 s build timeout. */
const BUILD_TIMEOUT_MULTIPLIER = 6;

const LEARN_LIMIT_KEYS = Object.freeze(Object.keys(LEARN_LIMITS));
function parseLearnLimits(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("FrontierMemoryArguments: --learn-limits must be a JSON object");
  }
  const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
  if (
    JSON.stringify(keys) !== JSON.stringify([...LEARN_LIMIT_KEYS].sort()) ||
    keys.some((key) => !Number.isSafeInteger(value[key]) || value[key] < 1)
  )
    throw new Error(`FrontierMemoryArguments: --learn-limits needs exactly ${LEARN_LIMIT_KEYS.join(", ")}, each a positive integer`);
  return Object.freeze(Object.fromEntries(LEARN_LIMIT_KEYS.map((key) => [key, value[key]])));
}

export function parseFrontierMemoryArgs(argv) {
  const options = {
    arms: ["RT", "+all-41"],
    tasks: [...FRONTIERMEMORY_OFFLINE_TASKS],
    mode: "oracle",
    attempts: 1,
    concurrency: 2,
    offline: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`FrontierMemoryArguments: ${arg} needs a value`);
      return value;
    };
    if (arg === "--offline") options.offline = true;
    else if (arg === "--arms") options.arms = next().split(",").filter(Boolean);
    else if (arg === "--tasks") options.tasks = next().split(",").filter(Boolean);
    else if (arg === "--mode") options.mode = next();
    else if (arg === "--attempts") options.attempts = Number(next());
    else if (arg === "--concurrency") options.concurrency = Number(next());
    else if (arg === "--output") options.output = resolve(next());
    else if (arg === "--job") options.job = next();
    else if (arg === "--arm") options.arm = next();
    else if (arg === "--model") options.model = next();
    else if (arg === "--worker") options.worker = next();
    else if (arg === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (arg === "--corpus-files") options.corpusFiles = Number(next());
    // Plan 220.1 Task 12 (owner, 2026-12-11): a content-blind seeded draw in place of the first N files, from the files
    // after the first `--corpus-skip` (so a new slice can be disjoint from an earlier prefix slice).
    else if (arg === "--corpus-seed") options.corpusSeed = next();
    else if (arg === "--corpus-skip") options.corpusSkip = Number(next());
    // Plan 220.1 Task 12: the learning runs' caps, a JSON object of the five run limits (gate M-4.1 passes its own, owner
    // 2026-12-10: no cap binds; Savant's trajectory 34 hit the 8-turn/400K learn cap at chunk 38). Absent: LEARN_LIMITS.
    else if (arg === "--learn-limits") options.learnLimits = parseLearnLimits(next());
    else throw new Error(`FrontierMemoryArguments: unknown flag ${arg}`);
  }
  if (!options.offline) return parseLive(options, argv);
  for (const arm of options.arms)
    if (!FRONTIERMEMORY_ARM_IDS.includes(arm))
      throw new Error(`FrontierMemoryArguments: unknown arm ${arm}; arms are ${FRONTIERMEMORY_ARM_IDS.join(", ")}`);
  for (const task of options.tasks)
    if (!FRONTIERMEMORY_TASK_IDS.includes(task)) throw new Error(`FrontierMemoryArguments: unknown task ${task}`);
  const judged = options.tasks.filter((task) => FRONTIERMEMORY_JUDGED_TASKS.includes(task));
  if (judged.length)
    throw new Error(`FrontierMemoryArguments: ${judged.join(", ")} grade with an LLM judge; an offline run cannot score them`);
  if (!["oracle", "nothing"].includes(options.mode)) throw new Error("FrontierMemoryArguments: --mode is oracle or nothing");
  for (const key of ["attempts", "concurrency"])
    if (!Number.isSafeInteger(options[key]) || options[key] < 1)
      throw new Error(`FrontierMemoryArguments: --${key} must be a positive integer`);
  options.job ??= `offline-${options.mode}`;
  return options;
}

function parseLive(options, argv) {
  const named = (flag) => argv.includes(flag);
  if (!options.job || !options.arm || !options.model || !options.worker || !options.output)
    throw new Error("FrontierMemoryArguments: a live run needs --job, --arm, --model, --worker and --output");
  if (!FRONTIERMEMORY_ARM_IDS.includes(options.arm))
    throw new Error(`FrontierMemoryArguments: unknown arm ${options.arm}; arms are ${FRONTIERMEMORY_ARM_IDS.join(", ")}`);
  if (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens < 1)
    throw new Error("FrontierMemoryArguments: --max-input-tokens must be a positive integer");
  if (options.corpusFiles !== undefined && (!Number.isSafeInteger(options.corpusFiles) || options.corpusFiles < 1))
    throw new Error("FrontierMemoryArguments: --corpus-files must be a positive integer");
  if ((options.corpusSeed !== undefined || options.corpusSkip !== undefined) && options.corpusFiles === undefined)
    throw new Error("FrontierMemoryArguments: --corpus-seed and --corpus-skip need --corpus-files");
  if (options.corpusSeed !== undefined && !options.corpusSeed.trim())
    throw new Error("FrontierMemoryArguments: --corpus-seed must not be empty");
  if (options.corpusSkip !== undefined && (!Number.isSafeInteger(options.corpusSkip) || options.corpusSkip < 0))
    throw new Error("FrontierMemoryArguments: --corpus-skip must be a non-negative integer");
  if (named("--mode")) throw new Error("FrontierMemoryArguments: --mode is offline only");
  if (!named("--tasks")) options.tasks = [...FRONTIERMEMORY_LIVE_TASKS];
  for (const task of options.tasks)
    if (!FRONTIERMEMORY_LIVE_TASKS.includes(task))
      throw new Error(`FrontierMemoryArguments: ${task} is not a live task (the APEX tasks need an OpenAI judge)`);
  for (const key of ["attempts", "concurrency"])
    if (!Number.isSafeInteger(options[key]) || options[key] < 1)
      throw new Error(`FrontierMemoryArguments: --${key} must be a positive integer`);
  delete options.arms;
  return options;
}

/** Harbor's environment: the locked venv first on PATH, the seam importable, no credential of any kind. */
export function harborEnv(paths, env = process.env) {
  return {
    // shim/podman-compose first: Harbor merges a task's compose file twice and podman-compose would double its lists.
    PATH: `${join(ADAPTER_DIR, "shim")}:${paths.bin}:/usr/bin:/bin`,
    PRISM_FRONTIERMEMORY_PYTHON: paths.python,
    HOME: env.HOME,
    LANG: "C.UTF-8",
    ...(env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR } : {}),
    PYTHONPATH: ADAPTER_DIR,
    // Podman's own `compose` would hand off to the first provider on PATH (podman-compose, which lacks `ls`), and
    // Harbor's probe fails; with no provider it falls back to podman-compose directly.
    PODMAN_COMPOSE_PROVIDER: "/nonexistent",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

/** The `harbor run` arguments for one arm's job. */
export function harborArgs({ paths, tasks, jobsDir, jobName, socketPath, attempts, concurrency, model }) {
  return [
    "run",
    "-p",
    paths.tasks,
    ...tasks.flatMap((task) => ["-i", task]),
    "-a",
    "prism_harbor_agent:PrismTaskAgent",
    "-m",
    model,
    "-e",
    "podman",
    "-k",
    String(attempts),
    "-n",
    String(concurrency),
    "--jobs-dir",
    jobsDir,
    "--job-name",
    jobName,
    "--environment-build-timeout-multiplier",
    String(BUILD_TIMEOUT_MULTIPLIER),
    "--ak",
    `socket=${socketPath}`,
    "-y",
    "-q",
  ];
}

function runHarbor(paths, args, { log }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(`${paths.bin}/harbor`, args, { cwd: paths.root, env: harborEnv(paths), stdio: ["ignore", "pipe", "pipe"] });
    const lines = [];
    const keep = (data) => {
      lines.push(String(data));
      if (lines.length > 200) lines.splice(0, lines.length - 200);
      log?.(String(data));
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, tail: lines.join("").slice(-4_000) }));
  });
}

/**
 * The offline job: every arm learns from the smoke corpus with scripted models, then plays each sample task's reference
 * steps through the Prism agent (or, `mode: "nothing"`, finishes at once), graded by the task's own verifier in Harbor.
 */
export async function runFrontierMemoryOffline({ arms, tasks, mode = "oracle", attempts = 1, concurrency = 2, job = "offline", log } = {}) {
  const pin = FRONTIERMEMORY_PIN;
  const paths = frontierMemoryPaths(pin);
  verifyFrontierMemoryCode({ pin, dir: paths.code });
  verifyFrontierMemoryEnv({ pin, paths });
  if (!existsSync(paths.tasks)) throw new Error("FrontierMemorySource: no tasks; run fetch.mjs first");
  const corpus = frontierMemorySmokeCorpus({ pin, paths });
  const jobRoot = join(paths.root, "jobs", job.replace(/[^\w.+-]/g, "_"), randomUUID().slice(0, 8));
  await mkdir(jobRoot, { recursive: true, mode: 0o700 });
  const productHash = await memoryProductHash();
  const started = performance.now();
  // Learning runs arm by arm (it fences the network process-wide); the arms' Harbor jobs then run together.
  const learnedArms = [];
  for (const arm of arms) {
    const armStarted = performance.now();
    const offline = frontierMemoryOfflineRoutes();
    const config = frontierMemoryArmConfig(arm, { worker: offline.worker });
    const armDir = join(jobRoot, arm.replace(/[^\w.+-]/g, "_"));
    const learned = await withLoopbackOnlyNetwork(() =>
      learnFrontierMemory({ corpusDir: corpus.dir, files: corpus.files, config, routes: offline.routes, dir: join(armDir, "learned") }),
    );
    learnedArms.push({ arm, armStarted, offline, config, armDir, learned });
  }
  const rows = {};
  const runArm = async ({ armStarted, offline, config, armDir, learned }) => {
    const socketPath = join(tmpdir(), `prism-fm-${randomUUID().slice(0, 8)}.sock`);
    const host = await createTrialHost({
      socketPath,
      onTrial: ({ start, channel }) =>
        runFrontierMemoryTrial({
          start,
          channel,
          config,
          routes: offline.routes,
          providersFor: () => offline.trialProviders({ taskDir: join(paths.tasks, start.task), mcpServers: start.mcpServers, mode }),
          extraToolsFor: () => (mode === "oracle" ? [oracleStageTool({ channel, taskDir: join(paths.tasks, start.task) })] : []),
          snapshot: config.off ? null : join(armDir, "learned"),
          trialRoot: join(armDir, "trials"),
        }),
    });
    let harbor;
    try {
      harbor = await runHarbor(
        paths,
        harborArgs({
          paths,
          tasks,
          jobsDir: join(armDir, "harbor"),
          jobName: "tasks",
          socketPath,
          attempts,
          concurrency,
          model: "prism/mock",
        }),
        { log },
      );
    } finally {
      await host.close();
    }
    const score = scoreFrontierMemoryJobs([join(armDir, "harbor", "tasks")]);
    return {
      harborExit: harbor.code,
      learn: learned.learn,
      learnMechanisms: learned.mechanisms,
      store: learned.store,
      score: { passed: score.passed, graded: score.graded, valid: score.valid, invalid: score.invalid, tasks: score.tasks },
      trials: score.trials.map(
        ({ trial, task, reward, valid, passed, partialCredit, graded, gradedSource, exception, providerFault, environmentFault }) => ({
          trial,
          task,
          reward,
          valid,
          passed,
          partialCredit,
          graded,
          gradedSource,
          exception,
          providerFault,
          environmentFault,
        }),
      ),
      mechanisms: score.prism.mechanisms,
      seconds: Math.round((performance.now() - armStarted) / 1000),
    };
  };
  const results = await Promise.all(learnedArms.map(runArm));
  learnedArms.forEach(({ arm }, index) => {
    rows[arm] = results[index];
  });
  return {
    kind: FRONTIERMEMORY_REPORT_KIND,
    plan: "220.1",
    task: 11,
    offline: true,
    mode,
    pin: { commit: pin.code.commit, tasks: pin.tasks.dataset, corpus: "smoke", corpusDigest: corpus.digest },
    productHash,
    tasks,
    attempts,
    arms: rows,
    seconds: Math.round((performance.now() - started) / 1000),
    jobRoot,
  };
}

/** The job's protocol: what a resumed learn and the report are bound to. */
/**
 * The corpus files a job learns. Without `seed`, the first `count` by name (the round-4 pilot's slice). With `seed`, a
 * content-blind draw: the files after the first `skip` ordered by sha256(`<seed>\0<name>`), the first `count` taken, then
 * learned in name order. Only names and the seed decide it, never what a file holds (picking by content would leak the
 * tasks' answers into the slice).
 */
export function frontierMemorySlice(files, { count, seed, skip = 0 } = {}) {
  if (!count) return [...files];
  if (seed === undefined) return files.slice(0, count);
  const key = (name) => createHash("sha256").update(`${seed}\0${name}`).digest("hex");
  return files
    .slice(skip)
    .map((name) => [key(name), name])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, count)
    .map(([, name]) => name)
    .sort();
}

/** What a report and the protocol record of the slice: the rule and a hash of the names (ids only). */
const corpusSliceOf = (files, options) => ({
  rule: options.corpusSeed === undefined ? "prefix" : "seeded",
  ...(options.corpusSeed === undefined ? {} : { seed: options.corpusSeed, skip: options.corpusSkip ?? 0 }),
  hash: stableHash(files),
});

export function frontierMemoryProtocol({ productHash, arm, model, worker, tasks, corpusDigest, corpusFiles, corpusSlice, attempts }) {
  const definition = FRONTIERMEMORY_ARMS_DEFINITION(arm);
  const body = {
    productHash,
    arm,
    definition,
    model,
    worker,
    tasks: [...tasks].sort(),
    corpusDigest,
    corpusFiles,
    ...(corpusSlice === undefined ? {} : { corpusSlice }),
    attempts,
    sampling: FRONTIERMEMORY_SAMPLING,
  };
  return { hash: stableHash(body), body };
}
const FRONTIERMEMORY_ARMS_DEFINITION = (arm) =>
  arm === "mem0" ? baselineArmConfigHash(arm) : stableHash(frontierMemoryArmConfig(arm, { worker: "worker" }));

/**
 * One live arm inside an approved campaign attempt: learn the corpus (resumable), run the tasks through Harbor, score.
 * Usage is the wire proxy's (main agent, STM and Rehearsal workers, Mem0's model); the job stops at its reservation.
 */
export async function runFrontierMemoryLive(options, { log } = {}) {
  const reserved = await requireAttemptReservation({
    journalPath: process.env.PRISM_MEMORY_BENCH_JOURNAL,
    attemptId: process.env.PRISM_MEMORY_BENCH_ATTEMPT,
    maxInputTokens: options.maxInputTokens,
  });
  if (resolve(reserved.attempt.output) !== resolve(options.output))
    throw new Error("FrontierMemoryArguments: --output does not match the reserved attempt");
  loadEnv();
  const pin = FRONTIERMEMORY_PIN;
  const paths = frontierMemoryPaths(pin);
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usageComplete: true, usageMissingExchanges: 0 };
  const quota = { hit: false };
  const base = {
    kind: FRONTIERMEMORY_REPORT_KIND,
    plan: "220.1",
    task: 12,
    offline: false,
    jobId: options.job,
    attemptId: reserved.attempt.attemptId,
    arm: options.arm,
    models: { answer: options.model, worker: options.worker },
    maxInputTokens: options.maxInputTokens,
    usageSource: "wire-proxy",
  };
  let answer;
  const account = async () => {
    const rows = await usageRows(answer?.proxies ?? []);
    // An exchange that reported no usage but carries the proxy's estimate is charged at the estimate (plan 220.1 Task 12).
    const estimated = estimatedUsage(rows);
    usage.inputTokens = rows.reduce((n, row) => n + (row.inputTokens ?? 0), 0) + estimated.inputTokens;
    usage.cacheReadTokens = rows.reduce((n, row) => n + (row.cacheReadTokens ?? 0), 0);
    usage.outputTokens = rows.reduce((n, row) => n + (row.outputTokens ?? 0), 0) + estimated.outputTokens;
    usage.usageMissingExchanges = missingUsageCount(rows) - estimated.exchanges;
    usage.usageEstimatedExchanges = estimated.exchanges;
    usage.usageComplete = usage.usageMissingExchanges === 0;
    if (usage.inputTokens >= options.maxInputTokens) throw new Error("FrontierMemoryTokenCeiling");
  };
  const write = (body) => writeFile(options.output, `${JSON.stringify(body, null, 2)}\n`);
  const productHash = await memoryProductHash();
  let protocol;
  const started = performance.now();
  try {
    verifyFrontierMemoryCode({ pin, dir: paths.code });
    verifyFrontierMemoryEnv({ pin, paths });
    verifyFrontierMemoryTasks({ pin, dir: paths.tasks });
    if (!existsSync(join(paths.corpus, "SHA256SUMS"))) throw new Error("FrontierMemorySource: no corpus; run fetch.mjs --corpus first");
    const corpus = verifyFrontierMemoryCorpus({ dir: paths.corpus, digest: pin.corpus.digest });
    const files = frontierMemorySlice(corpus.files, { count: options.corpusFiles, seed: options.corpusSeed, skip: options.corpusSkip });
    protocol = frontierMemoryProtocol({
      productHash,
      arm: options.arm,
      model: options.model,
      worker: options.worker,
      tasks: options.tasks,
      corpusDigest: corpus.digest,
      corpusFiles: files.length,
      corpusSlice: corpusSliceOf(files, options),
      attempts: options.attempts,
    });
    const wire = join(paths.root, "wire", basename(options.output, ".json"));
    await mkdir(wire, { recursive: true, mode: 0o700 });
    answer = await liveProviders([refOf(options.model), refOf(options.worker)], wire, {
      freeOnly: false,
      beforeAttempt: account,
      maxOutputTokens: FRONTIERMEMORY_SAMPLING.mainOutputTokens,
      quota,
    });
    const routes = {
      providers: answer.providers,
      model: answer.models.get(options.model),
      thinkingLevel: FRONTIERMEMORY_SAMPLING.thinkingLevel,
    };
    const config = frontierMemoryArmConfig(options.arm, { worker: answer.models.get(options.worker) });
    const armDir = join(paths.root, "jobs", options.job.replace(/[^\w.+-]/g, "_"), protocol.hash.slice(0, 16));
    await mkdir(armDir, { recursive: true, mode: 0o700 });
    const learned = await learnFrontierMemory({
      corpusDir: paths.corpus,
      files,
      config,
      routes,
      dir: join(armDir, "learned"),
      quota,
      resume: true,
      ...(options.learnLimits ? { limits: options.learnLimits } : {}),
      onProgress: ({ done, of }) => log?.(`learn ${done}/${of}\n`),
    });
    await account();
    const socketPath = join(tmpdir(), `prism-fm-${randomUUID().slice(0, 8)}.sock`);
    const host = await createTrialHost({
      socketPath,
      onTrial: ({ start, channel }) =>
        runFrontierMemoryTrial({
          start,
          channel,
          config,
          routes,
          snapshot: config.off ? null : join(armDir, "learned"),
          trialRoot: join(armDir, "trials"),
          quota,
        }),
    });
    const jobName = `tasks-${reserved.attempt.attemptId}`.replace(/[^\w.+-]/g, "_");
    let harbor;
    try {
      harbor = await runHarbor(
        paths,
        harborArgs({
          paths,
          tasks: options.tasks,
          jobsDir: join(armDir, "harbor"),
          jobName,
          socketPath,
          attempts: options.attempts,
          concurrency: options.concurrency,
          model: options.model,
        }),
        { log },
      );
    } finally {
      await host.close();
    }
    if (quota.hit) throw new QuotaExhausted();
    await account().catch((error) => {
      if (error.message !== "FrontierMemoryTokenCeiling") throw error;
    });
    const score = scoreFrontierMemoryJobs([join(armDir, "harbor", jobName)]);
    const report = {
      ...base,
      protocol: protocol.hash,
      productHash,
      pin: { commit: pin.code.commit, tasks: pin.tasks.dataset, corpus: pin.corpus.revision ?? "v1.2", corpusDigest: corpus.digest },
      corpusFiles: files.length,
      corpusSlice: corpusSliceOf(files, options),
      tasks: options.tasks,
      attempts: options.attempts,
      // A provider-faulted trial (owner, 2026-12-12) or one whose environment never started (owner, 2026-12-13) is missing
      // from the score, not a failed job: rerunning every task to replace one outage would cost the whole task phase again.
      status:
        score.trials.every((trial) => trial.valid || trial.providerFault || trial.environmentFault) && harbor.code === 0
          ? "completed"
          : "failed",
      ...(harbor.code === 0 ? {} : { failure: { name: "FrontierMemoryHarbor", message: `harbor exit ${harbor.code}` } }),
      ...usage,
      learn: learned.learn,
      learnMechanisms: learned.mechanisms,
      store: learned.store,
      score: { passed: score.passed, graded: score.graded, valid: score.valid, invalid: score.invalid, tasks: score.tasks },
      trials: score.trials.map(
        ({ trial, task, reward, valid, passed, partialCredit, graded, gradedSource, exception, providerFault, environmentFault }) => ({
          trial,
          task,
          reward,
          valid,
          passed,
          partialCredit,
          graded,
          gradedSource,
          exception,
          providerFault,
          environmentFault,
        }),
      ),
      mechanisms: score.prism.mechanisms,
      seconds: Math.round((performance.now() - started) / 1000),
    };
    await write(report);
    return report.status === "completed" ? 0 : 1;
  } catch (error) {
    const quotaStop = error instanceof QuotaExhausted || quota.hit;
    const ceiling = !quotaStop && /FrontierMemoryTokenCeiling|CampaignBudgetBlocked/.test(`${error.name} ${error.message}`);
    await account().catch(() => {});
    await write({
      ...base,
      ...(protocol ? { protocol: protocol.hash } : {}),
      productHash,
      status: ceiling ? "token-ceiling" : "failed",
      ...usage,
      failure: quotaStop ? QUOTA_FAILURE : { name: error.name, message: String(error.message).slice(0, 500) },
      seconds: Math.round((performance.now() - started) / 1000),
    });
    return quotaStop ? QUOTA_EXIT_CODE : 1;
  } finally {
    for (const { proxy } of answer?.proxies ?? []) proxy.stop();
  }
}

if (import.meta.main && !process.argv.includes("--offline")) {
  try {
    const options = parseFrontierMemoryArgs(process.argv.slice(2));
    process.exitCode = await runFrontierMemoryLive(options, {
      log: process.env.FRONTIERMEMORY_VERBOSE ? (line) => process.stderr.write(line) : undefined,
    });
  } catch (error) {
    process.stderr.write(`${error.name}: ${error.message}\n`);
    process.exitCode = 2;
  } finally {
    // The mem0 arm's llama-server child would keep this process alive after the report (gate M-4.1, 2026-12-10).
    await stopLiveMem0Embedder();
  }
} else if (import.meta.main) {
  try {
    const options = parseFrontierMemoryArgs(process.argv.slice(2));
    const report = await runFrontierMemoryOffline({
      ...options,
      log: process.env.FRONTIERMEMORY_VERBOSE ? (line) => process.stderr.write(line) : undefined,
    });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.output) await writeFile(options.output, json);
    process.stdout.write(json);
    const expected = options.mode === "oracle" ? 1 : 0;
    const ok = Object.values(report.arms).every(
      (row) => row.score.invalid === 0 && row.trials.every((trial) => trial.valid && Number(trial.reward) === expected),
    );
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.name}: ${error.message}\n`);
    process.exitCode = 2;
  }
}
