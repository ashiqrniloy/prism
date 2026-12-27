#!/usr/bin/env bun
/**
 * Plan 223 Task 1 (gate A-dev): the two blocks whose own live entry cannot run this gate's arms.
 *
 * - `--block ama`: AMA-Bench's 144 development questions, `P` against `agent`. `ama-bench/run.mjs` has a fixed arm table;
 *   this entry gives its exported job (`runAmaJob`) gate A-dev's arm, and changes nothing else it does.
 * - `--block long`: one session-bench-long session, `STM-only` or `memory-off-llm`. That suite's `live.mjs` is bound to one
 *   approved rule (Hy4 Flash, Muse Spark, OpenCode Go's request fields); this entry runs its exported session runner on
 *   the leg's model. Development sessions only. It never writes to that suite's own run roots or evidence.
 *
 *   bun scripts/memory-bench/dev-check-jobs.mjs --block ama|long --offline --job <id> --arm <arm> --output <path>
 *
 * Live, it is a child of `campaign.mjs --gate A-dev` and spends only that campaign's reservation, behind the cash guard.
 * Reports carry ids, counts and scores only.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { memoryProductHash } from "./acceptance.mjs";
import {
  AMA_BENCH_REPORT_KIND,
  AMA_SAMPLING,
  amaArmConfig,
  amaProtocol,
  assertAmaPartition,
  assertAmaReportHasNoText,
  episodeCheckpoint,
  loadAmaDataset,
  loadAmaDraw,
  offlineRoutes,
  partitionEpisodeIds,
  runAmaJob,
  usageRows,
} from "./ama-bench/run.mjs";
import { requireAttemptReservation } from "./journal.mjs";
import { QUOTA_EXIT_CODE, QUOTA_FAILURE, QuotaExhausted } from "./quota.mjs";
import { liveProviders, loadEnv, refOf } from "./run.mjs";
import { missingUsageCount } from "./usage.mjs";
import { ADEV_WORK_ARMS, M3_DISPOSE_TIMEOUT_MS } from "./work-outcome/memory-arms.mjs";

export const ADEV_JOBS_CACHE = ".cache/memory-bench/223/a-dev";
export const ADEV_AMA_ARMS = Object.freeze(["P", "agent"]);
export const ADEV_LONG_ARMS = Object.freeze(["memory-off-llm", "STM-only"]);
export const ADEV_LONG_KIND = "223-adev-long-job";

/** `P` is AMA-Bench's own; `agent` is the work-outcome arm, so the two suites pair on one definition. */
export function adevAmaConfig(arm, { worker }) {
  if (!ADEV_AMA_ARMS.includes(arm)) throw new Error(`AdevJobArguments: AMA-Bench runs ${ADEV_AMA_ARMS.join(" and ")}, not ${arm}`);
  if (arm === "P") return amaArmConfig("P", { worker });
  const config = structuredClone(ADEV_WORK_ARMS[arm]);
  config.stm.model = worker;
  config.rehearsal = { ...config.rehearsal, model: worker, disposeTimeoutMs: M3_DISPOSE_TIMEOUT_MS };
  return config;
}

export function parseAdevJobArgs(argv) {
  const options = { concurrency: 1, partition: "dev" };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`AdevJobArguments: ${arg} needs a value`);
      return value;
    };
    if (arg === "--offline") options.offline = true;
    else if (["--block", "--job", "--arm", "--model", "--worker", "--partition", "--output", "--session"].includes(arg))
      options[arg.slice(2)] = next();
    else if (arg === "--judges") options.judges = next().split(",").filter(Boolean);
    else if (arg === "--episodes") options.episodes = next().split(",").filter(Boolean);
    else if (arg === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (arg === "--concurrency") options.concurrency = Number(next());
    // The leg's output limit (amendment 1); without it each block keeps its suite's own.
    else if (arg === "--max-output-tokens") options.maxOutputTokens = Number(next());
    else if (arg === "--max-tasks") options.maxTasks = Number(next());
    // The campaign names its previous attempt; these jobs resume from their own checkpoints.
    else if (arg === "--resume") next();
    else throw new Error(`AdevJobArguments: unknown flag ${arg}`);
  }
  if (options.partition !== "dev") throw new Error(`AdevJobArguments: gate A-dev reads the dev partition only, not ${options.partition}`);
  const arms = { ama: ADEV_AMA_ARMS, long: ADEV_LONG_ARMS }[options.block];
  if (!arms) throw new Error("AdevJobArguments: --block is ama or long");
  if (!arms.includes(options.arm)) throw new Error(`AdevJobArguments: --arm must be one of ${arms.join(", ")}`);
  for (const key of ["job", "output", ...(options.offline ? [] : ["model", "worker"]), ...(options.block === "long" ? ["session"] : [])])
    if (!options[key]) throw new Error(`AdevJobArguments: --${key} is required`);
  if (!options.offline && options.block === "ama" && options.judges?.length !== 2)
    throw new Error("AdevJobArguments: --judges takes two routes");
  for (const key of [
    "concurrency",
    ...(options.offline ? [] : ["maxInputTokens"]),
    ...["maxTasks", "maxOutputTokens"].filter((key) => options[key] !== undefined),
  ])
    if (!Number.isSafeInteger(options[key]) || options[key] < 1) throw new Error(`AdevJobArguments: ${key} must be a positive integer`);
  return options;
}

const safe = (id) => id.replace(/[^\w.+-]/g, "_");
const sumUsage = (rows) => ({
  inputTokens: rows.reduce((n, row) => n + (row.inputTokens ?? 0), 0),
  cacheReadTokens: rows.reduce((n, row) => n + (row.cacheReadTokens ?? 0), 0),
  outputTokens: rows.reduce((n, row) => n + (row.outputTokens ?? 0), 0),
  exchanges: rows.length,
  usageMissingExchanges: missingUsageCount(rows),
});

/** The live shell both blocks share: the campaign's reservation, usage per route, and one report whatever happens. */
async function liveShell(options, base, run) {
  const reserved = await requireAttemptReservation({
    journalPath: process.env.PRISM_MEMORY_BENCH_JOURNAL,
    attemptId: process.env.PRISM_MEMORY_BENCH_ATTEMPT,
    maxInputTokens: options.maxInputTokens,
  });
  if (resolve(reserved.attempt.output) !== resolve(options.output))
    throw new Error("AdevJobArguments: --output does not match the reserved attempt");
  if (!globalThis.fetch.cashGuard) throw new Error("AdevCash: this job runs only behind the cash guard (campaign.mjs --gate A-dev)");
  loadEnv();
  const wire = join(ADEV_JOBS_CACHE, "wire", basename(options.output, ".json"));
  const quota = { hit: false };
  const routes = {};
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usageComplete: true, usageMissingExchanges: 0, byRoute: {} };
  const account = async () => {
    for (const [name, route] of Object.entries(routes)) usage.byRoute[name] = sumUsage(await usageRows(route.proxies));
    for (const key of ["inputTokens", "cacheReadTokens", "outputTokens", "usageMissingExchanges"])
      usage[key] = Object.values(usage.byRoute).reduce((n, row) => n + row[key], 0);
    usage.usageComplete = usage.usageMissingExchanges === 0;
    if (usage.inputTokens >= options.maxInputTokens) throw new Error("AdevJobTokenCeiling");
  };
  const open = async (name, refs, fetchOptions) => {
    const dir = join(wire, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    routes[name] = await liveProviders(refs.map(refOf), dir, { quota, beforeAttempt: account, ...fetchOptions });
    return routes[name];
  };
  const head = {
    ...base,
    plan: "223",
    task: "1",
    gate: "A-dev",
    jobId: options.job,
    attemptId: reserved.attempt.attemptId,
    arm: options.arm,
    models: { answer: options.model, worker: options.worker },
    ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
    partition: options.partition,
    maxInputTokens: options.maxInputTokens,
    usageSource: "wire-proxy",
    productHash: await memoryProductHash(),
  };
  const write = (body) => writeFile(options.output, `${JSON.stringify(body, null, 2)}\n`);
  try {
    const body = await run({ open, quota, account, productHash: head.productHash });
    await account().catch((error) => {
      if (error.message !== "AdevJobTokenCeiling") throw error;
    });
    if (quota.hit) throw new QuotaExhausted();
    await write({ ...head, ...body, ...usage });
    return body.status === "completed" ? 0 : 1;
  } catch (error) {
    const quotaStop = quota.hit || error instanceof QuotaExhausted;
    const ceiling = !quotaStop && /AdevJobTokenCeiling|CampaignBudgetBlocked/.test(`${error.name} ${error.message}`);
    await account().catch(() => {});
    // Error names and codes only, and never a message that may quote the dataset.
    const failure = quotaStop ? QUOTA_FAILURE : { name: error.name, message: String(error.message).slice(0, 200) };
    await write({ ...head, status: ceiling ? "token-ceiling" : "failed", ...usage, failure });
    return quotaStop ? QUOTA_EXIT_CODE : 1;
  } finally {
    for (const route of Object.values(routes)) for (const { proxy } of route.proxies) proxy.stop();
  }
}

// --- AMA-Bench ------------------------------------------------------------------------------------------------------

async function amaEpisodes(options) {
  assertAmaPartition(options.partition);
  const [{ fileSha256, episodes: all }, { drawSha256, draw }] = [await loadAmaDataset(), await loadAmaDraw()];
  const byId = new Map(all.map((episode) => [String(episode.episode_id), episode]));
  const episodes = partitionEpisodeIds(draw, options.partition, options.episodes).map((id) => byId.get(id));
  if (episodes.some((episode) => !episode)) throw new Error("AmaBenchSource: an episode is not in the dataset");
  return { episodes, drawSha256, datasetSha256: fileSha256 };
}

const amaBody = (result, protocol, episodes) => {
  const body = {
    protocol,
    status: result.faults.length ? "failed" : "completed",
    ...(result.faults.length
      ? { failure: { name: "AmaBenchEpisodeFaults", message: `${result.faults.length} episodes failed`, episodes: result.faults } }
      : {}),
    episodes: result.episodes,
    summary: result.summary,
  };
  assertAmaReportHasNoText(body, episodes);
  return body;
};

const amaStores = (options, protocol) => join(ADEV_JOBS_CACHE, "ama-stores", safe(options.job), protocol.slice(0, 16));
const amaCheckpoint = (options, protocol) =>
  episodeCheckpoint({ job: options.job, protocol, root: join(ADEV_JOBS_CACHE, "ama-checkpoints") });

async function runAma(options) {
  const data = await amaEpisodes(options);
  const protocolOf = (productHash) =>
    amaProtocol({
      productHash,
      arm: options.arm,
      config: adevAmaConfig(options.arm, { worker: options.worker }),
      model: options.model,
      worker: options.worker,
      judges: options.judges,
      drawSha256: data.drawSha256,
      datasetSha256: data.datasetSha256,
    }).hash;
  return liveShell(options, { kind: AMA_BENCH_REPORT_KIND }, async ({ open, quota, account, productHash }) => {
    const protocol = protocolOf(productHash);
    const answer = await open("answer", [...new Set([options.model, options.worker])], {
      maxOutputTokens: options.maxOutputTokens ?? AMA_SAMPLING.mainOutputTokens,
    });
    const judges = await open("judges", options.judges, { maxOutputTokens: AMA_SAMPLING.judgeOutputTokens });
    const { thinkingLevel } = AMA_SAMPLING;
    const result = await runAmaJob({
      episodes: data.episodes,
      config: adevAmaConfig(options.arm, { worker: answer.models.get(options.worker) }),
      routes: { providers: answer.providers, model: answer.models.get(options.model), thinkingLevel },
      judges: options.judges.map((ref) => ({ id: ref, providers: judges.providers, model: judges.models.get(ref), thinkingLevel })),
      storeRoot: amaStores(options, protocol),
      checkpoint: amaCheckpoint(options, protocol),
      concurrency: options.concurrency,
      quota,
      account,
    });
    return amaBody(result, protocol, data.episodes);
  });
}

/** The same job on AMA-Bench's scripted routes; `data` may hold synthetic episodes (tests). */
export async function runAmaDevOffline(options, { data, root = join(ADEV_JOBS_CACHE, "offline") } = {}) {
  const { episodes } = data ?? (await amaEpisodes(options));
  const offline = offlineRoutes();
  const result = await runAmaJob({
    episodes,
    config: adevAmaConfig(options.arm, { worker: offline.worker }),
    routes: offline.routes,
    judges: offline.judges,
    storeRoot: join(root, safe(options.job)),
    concurrency: options.concurrency,
  });
  return { kind: AMA_BENCH_REPORT_KIND, offline: true, jobId: options.job, arm: options.arm, ...amaBody(result, "offline", episodes) };
}

// --- session-bench-long ---------------------------------------------------------------------------------------------

/**
 * One session on the leg's model. Kept from the suite's approved rule: the 32,000-token window, the 16,384-token output
 * reserve of the main agent (or the leg's smaller limit), 60 tool calls and turns a task, one tool call per turn,
 * temperature as the route allows. Changed: no `parallel_tool_calls` and no `reasoning_effort` on worker calls. Anthropic
 * refuses the fields, and the Bedrock legs do not send them; the runner itself keeps one call per turn.
 */
async function longSession(options, { providers, models, onTask }) {
  const { runLongArmSession } = await import("./session-bench-long/run.mjs");
  const { createSession, partitionIds, sessionBenchLongPartitions, WINDOW_TOKENS } = await import("./session-bench-long/generate.mjs");
  const { MAIN_OUTPUT_TOKENS, SESSION_BENCH_LONG_RULE } = await import("./session-bench-long/live.mjs");
  if (!partitionIds(sessionBenchLongPartitions(), "dev").includes(options.session))
    throw new Error(`AdevJobArguments: ${options.session} is not a development session`);
  const session = createSession(options.session);
  const live = models !== undefined;
  return runLongArmSession({
    session,
    arm: options.arm,
    providers,
    model: live ? models.get(options.model) : { provider: "mock", model: "main" },
    workerModel: live ? options.worker : "worker/session-bench",
    ...(live
      ? { workerSpec: models.get(options.worker), mainOutputTokens: options.maxOutputTokens ?? MAIN_OUTPUT_TOKENS, thinkingLevel: "low" }
      : {}),
    window: WINDOW_TOKENS,
    limits: SESSION_BENCH_LONG_RULE.limits,
    toolCallsPerTurn: 1,
    ...(live ? { workerOutput: "window" } : {}),
    ...(options.maxTasks ? { maxTasks: options.maxTasks } : {}),
    onTask,
  });
}

const longBody = (options, result) => ({
  session: options.session,
  tasksRun: result.tasks.length,
  ...(options.maxTasks ? { cutAt: options.maxTasks } : {}),
  checks: result.checks,
  tasks: result.tasks,
  taskStatus: result.status,
  meter: result.meter,
  configHash: result.configHash,
  instrumentation: result.instrumentation,
});

async function runLong(options) {
  return liveShell(options, { kind: ADEV_LONG_KIND }, async ({ open, quota }) => {
    const { assertLongRowHoldsNoText, withoutConnectTimeout } = await import("./session-bench-long/live.mjs");
    const { faultedTasks, stallGuardFetch, workerFailure } = await import("./session-bench/live.mjs");
    const answer = await open("answer", [...new Set([options.model, options.worker])], { patient: true, wrapFetch: stallGuardFetch });
    const providers = withoutConnectTimeout(answer.providers);
    const progress = join(ADEV_JOBS_CACHE, "long-progress", `${safe(options.job)}.json`);
    await mkdir(join(ADEV_JOBS_CACHE, "long-progress"), { recursive: true, mode: 0o700 });
    const result = await longSession(options, {
      providers: () => providers,
      models: answer.models,
      onTask: async ({ task, of }) => {
        if (quota.hit) throw new QuotaExhausted();
        await writeFile(progress, `${JSON.stringify({ job: options.job, task, of, at: new Date().toISOString() })}\n`);
      },
    });
    const { checks, tasks, status: row, meter, configHash, instrumentation } = result;
    assertLongRowHoldsNoText({
      arm: options.arm,
      session: options.session,
      checks,
      tasks,
      status: row,
      meter,
      configHash,
      instrumentation,
    });
    // The suite's own fault rule: a row scored on a failed worker or a failed request is no row.
    const faults = faultedTasks(result.status);
    const worker = workerFailure(result.meter);
    const failure = worker
      ? { name: "SessionBenchWorkerFault", message: worker }
      : faults.length
        ? { name: "SessionBenchProviderFault", message: `${faults.length} tasks failed outside the arm's outcomes` }
        : undefined;
    return { status: failure ? "failed" : "completed", ...(failure ? { failure } : {}), ...longBody(options, result) };
  });
}

export async function runLongDevOffline(options) {
  const { longAgentMock, longWorkerMock } = await import("./session-bench-long/run.mjs");
  const result = await longSession(options, { providers: (state) => [longAgentMock(state), longWorkerMock()], onTask: () => {} });
  return { kind: ADEV_LONG_KIND, offline: true, status: "completed", jobId: options.job, arm: options.arm, ...longBody(options, result) };
}

if (import.meta.main) {
  try {
    const options = parseAdevJobArgs(process.argv.slice(2));
    if (options.offline) {
      const report = options.block === "ama" ? await runAmaDevOffline(options) : await runLongDevOffline(options);
      await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
    } else process.exitCode = await (options.block === "ama" ? runAma(options) : runLong(options));
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
