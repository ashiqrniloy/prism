#!/usr/bin/env bun
/**
 * Plan 219 Task 7 (gate M-3): one AMA-Bench job (arXiv 2602.22769; dataset AMA-bench/AMA-bench, MIT) — one memory arm
 * over the episodes of one partition of the frozen draw (`draw.mjs`, `../work-outcome-ama-bench.json`). Only `dev`
 * runs here; the held-out partitions belong to gate A and stay unread.
 *
 * The upstream protocol: the whole trajectory is ingested once into memory, then every question is answered on its own
 * against that fixed memory.
 * 1. Ingestion: a fresh store per episode-arm. One session replays the trajectory as consecutive user messages of at
 *    most ~3,000 tokens (`Trajectory step <i>: ACTION: ... OBSERVATION: ...`, the task once in front); the agent
 *    acknowledges each. A Rehearsal arm then ends the episode (`memory:episode:end`) before the dispose.
 * 2. Answering: per question a new agent on the same store (no STM carried over). The store is restored from the
 *    post-ingest snapshot before every question, so memory is fixed (LTM read-only in effect). The final assistant
 *    text is the predicted answer (upstream's `Answer[1]:` slot when the model fills it).
 * 3. Judging: two judges, each with upstream's prompt and yes/no parse; a question's score is the mean of the two.
 *
 *   # offline (scripted models; the real dataset, verified against the pinned sha256)
 *   timeout 1800 bun scripts/memory-bench/ama-bench/run.mjs --offline --job smoke --arm P --output /tmp/ama.json
 *   # live: a child of an approved campaign attempt (PRISM_MEMORY_BENCH_JOURNAL / PRISM_MEMORY_BENCH_ATTEMPT)
 *   bun scripts/memory-bench/ama-bench/run.mjs --job <id> --arm full-r --model opencode-go/hy4-flash-free \
 *     --worker opencode-go/muse-spark-1.3-contributor \
 *     --judges opencode-go/muse-spark-1.3-contributor,opencode-go/deepseek-v4.1-flash \
 *     --partition dev --max-input-tokens <n> --output <reserved path> [--episodes <id,id>] [--concurrency n]
 *
 * The report carries ids, types, domains, counts, scores, hashes, recalled note ids and kinds, a count-only diagnosis
 * per question, and tool names for run-limit questions.
 * Exit codes: 0 completed, 1 failed or token ceiling, 5 provider usage limit (QuotaExhausted; the campaign waits).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem from "@arnilo/prism-memory-system";
import { memoryProductHash } from "../acceptance.mjs";
import {
  addLedgerCounters,
  countConfirm,
  createMechanismRecord,
  mechanismCounters,
  mechanismObserver,
  sumMechanismCounters,
} from "../external/mechanism-counters.mjs";
import { tokens } from "../injection-log.mjs";
import { requireAttemptReservation, stableHash } from "../journal.mjs";
import { isQuotaText, QUOTA_EXIT_CODE, QUOTA_FAILURE, QuotaExhausted } from "../quota.mjs";
import { estimatedUsage, isRetryableJudgeFailure, liveProviders, loadEnv, missingUsageCount, refOf } from "../run.mjs";
import {
  BASELINE_ARM_IDS,
  baselineArmConfigHash,
  createBaselineRuntime,
  mem0Settings,
  stopLiveMem0Embedder,
} from "../work-outcome/baseline-arms.mjs";
import { M3_DISPOSE_TIMEOUT_MS, M3_WORK_ARMS, RT_LIVE_ARM_IDS, SESSION_SCOPE } from "../work-outcome/memory-arms.mjs";
import { AMA_BENCH_DRAW_FILE, AMA_BENCH_PARTITIONS, AMA_BENCH_UPSTREAM } from "./draw.mjs";

export const AMA_BENCH_REPORT_KIND = "219-ama-bench-job";
export const AMA_BENCH_CACHE = ".cache/memory-bench/219/ama-bench";
export const AMA_BENCH_DATASET = join(AMA_BENCH_CACHE, "open_end_qa_set.jsonl");
export const AMA_BENCH_CHECKPOINTS = join(AMA_BENCH_CACHE, "checkpoints");
export const AMA_BENCH_STORES = join(AMA_BENCH_CACHE, "stores");
export const AMA_BENCH_WIRE = join(AMA_BENCH_CACHE, "wire");
export const AMA_CHUNK_TOKENS = 3_000;
export const AMA_QUESTION_TYPES = Object.freeze(["A", "B", "C", "D"]);
export const AMA_QUOTA_EXIT_CODE = QUOTA_EXIT_CODE;
/** Sampling: temperature 0 everywhere, thinking low; the main agent reserves 16,384 output tokens (hy4 reasons long). */
export const AMA_SAMPLING = Object.freeze({ temperature: 0, thinkingLevel: "low", mainOutputTokens: 16_384, judgeOutputTokens: 4_096 });
const RUN_LIMITS = Object.freeze({
  maxTurns: 16,
  maxInputTokens: 400_000,
  maxTotalTokens: 450_000,
  maxOutputTokens: 40_000,
  maxWallTimeMs: 900_000,
});
const TENANT = "ama-bench";
const REHEARSAL_RECORDED = "memory.session.rehearsal.recorded";
const SETTLE_TIMEOUT_MS = 1_800_000;

/*
 * AMA_JUDGE_PROMPT reproduces the judge prompt of AMA-Hub `utils/evaluation_metrics.py` (`compute_llm_as_judge`, lines
 * 153-169 at revision ddfd319e0be33424288c13806f1eafc63e625b59) verbatim, with Python's f-string fields as `{name}`.
 *
 * MIT License. Copyright (c) 2026 AMA-Bench Team. Permission is hereby granted, free of charge, to any person obtaining
 * a copy of this software and associated documentation files (the "Software"), to deal in the Software without
 * restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
 * and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
export const AMA_JUDGE_PROMPT = `You are an expert evaluator. You will be given a question, a reference answer, and a predicted answer.
Your task is to determine if the predicted answer is correct based on:
1. Factual correctness compared to the reference
2. Completeness of the answer
3. Relevance to the question

{context_str}

Question: {question}

Reference Answer: {golden_answer}

Predicted Answer: {predicted_answer}

Is the predicted answer correct? Respond with ONLY "yes" or "no". Do not include any thinking process, explanation, or additional text.

Answer:<think></think>`;

/** Upstream's context block (`Task Type`, `Episode ID`, `Task Context`, each only when present), as `src/evaluate.py` fills it. */
export function amaJudgePrompt({ question, answer, predicted, taskType = "", episodeId = "", task = "" }) {
  const context = [
    ...(taskType ? [`Task Type: ${taskType}`] : []),
    ...(episodeId !== "" ? [`Episode ID: ${episodeId}`] : []),
    ...(task ? [`Task Context: ${task}`] : []),
  ].join("\n");
  const fields = { context_str: context, question, golden_answer: answer, predicted_answer: predicted };
  return AMA_JUDGE_PROMPT.replace(/\{(context_str|question|golden_answer|predicted_answer)\}/g, (_, name) => String(fields[name]));
}

/** Upstream's parse: drop `<think>…</think>`, then the last whole-word `yes` or `no` wins; neither is `null` (F1 fallback). */
export function parseJudgeVerdict(text) {
  const cleaned = String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .toLowerCase();
  const last = (word) => {
    let at = -1;
    for (const match of cleaned.matchAll(new RegExp(`\\b${word}\\b`, "g"))) at = match.index;
    return at;
  };
  const yes = last("yes");
  const no = last("no");
  if (yes > no) return "yes";
  if (no > yes) return "no";
  return null;
}

const normalize = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s]/gu, " ")
    .replace(/\b(a|an|the)\b/g, " ")
    .split(/\s+/)
    .filter(Boolean);
/** Upstream's token F1 (`compute_f1_score`), the judge's fallback when its reply holds neither yes nor no. */
export function f1Score(predicted, golden) {
  const p = normalize(predicted);
  const g = normalize(golden);
  if (!p.length && !g.length) return 1;
  if (!p.length || !g.length) return 0;
  const counts = new Map();
  for (const token of g) counts.set(token, (counts.get(token) ?? 0) + 1);
  let common = 0;
  for (const token of p) {
    const left = counts.get(token) ?? 0;
    if (left > 0) {
      common += 1;
      counts.set(token, left - 1);
    }
  }
  if (!common) return 0;
  const precision = common / p.length;
  const recall = common / g.length;
  return (2 * precision * recall) / (precision + recall);
}

/** One judge's verdict and score for one question. */
export function judgeScore(text, { predicted, answer }) {
  const verdict = parseJudgeVerdict(text);
  if (verdict === "yes") return { verdict, score: 1 };
  if (verdict === "no") return { verdict, score: 0 };
  return { verdict: "unparsed", score: f1Score(predicted, answer) };
}

/** Upstream's answer slot (`memory_interface.py` `answer_question`): the text after `Answer[1]:`, else the whole reply. */
export function extractAnswer(text) {
  const match = /Answer\[1\]:\s*([\s\S]+?)$/.exec(String(text ?? ""));
  return (match ? match[1] : String(text ?? "")).trim();
}

export const AMA_INGEST_INSTRUCTIONS =
  "You are being shown the full trajectory of an agent working on a task, a few steps per message. Questions about this trajectory will come later, in new conversations that cannot see this one, so anything you need then must be in your memory. You may use your memory tools. Reply to each message briefly with: Noted.";
export const AMA_ANSWER_INSTRUCTIONS =
  "You answer questions about an agent trajectory you were shown in earlier conversations. The trajectory is not in this conversation: use your memory tools (memory.recall and the others you have) to find what you need, then answer.";
export const amaQuestionMessage = (question) =>
  `## Questions\nQuestion 1: ${question}\n\n## Instructions\nProvide a direct and concise answer.\n\nAnswer[1]: [your answer here]`;

/** The trajectory as user messages of at most `maxTokens` each (a longer single step is its own message). */
export function chunkTrajectory(episode, { maxTokens = AMA_CHUNK_TOKENS } = {}) {
  const steps = (episode.trajectory ?? []).map(
    (step, index) => `Trajectory step ${step.turn_idx ?? index}: ACTION: ${step.action ?? ""} OBSERVATION: ${step.observation ?? ""}`,
  );
  const chunks = [];
  let current = [`Task: ${episode.task ?? ""}`];
  let size = tokens(current[0]);
  for (const step of steps) {
    const cost = tokens(step) + 1;
    if (current.length && size + cost > maxTokens && !(chunks.length === 0 && current.length === 1)) {
      chunks.push(current.join("\n"));
      current = [];
      size = 0;
    }
    current.push(step);
    size += cost;
  }
  if (current.length) chunks.push(current.join("\n"));
  return { steps: steps.length, chunks };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Arms                                                                                                              */

/**
 * The arms. `full-r` and `session` are gate M-3's work-outcome arms (`../work-outcome/memory-arms.mjs`), so the suites
 * pair on one definition (`session`: LTM written only by the agent, no exchange capture); `P` is LTM only with the
 * conversational preset's exchanges, session tiers off.
 */
export const AMA_ARMS = Object.freeze({
  "full-r": M3_WORK_ARMS["full-r"],
  session: M3_WORK_ARMS.session,
  P: Object.freeze({ ltm: Object.freeze({ preset: "conversational" }) }),
  // Plan 219.1 Task 9 (gate M-T): `RT` and the retrieval leave-one-outs (`full-r` with one stage dropped).
  ...Object.fromEntries(RT_LIVE_ARM_IDS.map((id) => [id, M3_WORK_ARMS[id]])),
  // Plan 219.2 Task 16: the external baselines (`work-outcome/baseline-arms.mjs`): no memory system, their own packages.
  ...Object.fromEntries(BASELINE_ARM_IDS.map((id) => [id, Object.freeze({ baseline: id })])),
  // Plan 220.1 Task 11 (decision `m41ExternalSuites`): gate M-4.1's treatment arm, each episode scoped by its task line;
  // and memory off: no memory package at all, so the ingest is skipped (nothing could keep it).
  "+all-41": M3_WORK_ARMS["+all-41"],
  "memory-off": Object.freeze({ off: true }),
});
export const AMA_ARM_IDS = Object.freeze(Object.keys(AMA_ARMS));
const hasRehearsal = (config) => config.enabled === true && config.rehearsal !== false && config.rehearsal !== undefined;

/** The arm's memorySystem config with the worker route filled in (no store paths: those are per episode). */
export function amaArmConfig(arm, { worker }) {
  if (!Object.hasOwn(AMA_ARMS, arm)) throw new Error(`AmaBenchArguments: unknown arm ${arm}; arms are ${AMA_ARM_IDS.join(", ")}`);
  const config = structuredClone(AMA_ARMS[arm]);
  if (config.off) return config;
  if (config.baseline) return { ...config, definition: baselineArmConfigHash(arm), worker };
  if (config.stm) config.stm.model = worker;
  if (config.rehearsal) config.rehearsal = { ...config.rehearsal, model: worker, disposeTimeoutMs: M3_DISPOSE_TIMEOUT_MS };
  return config;
}

/** Answering adds no Rehearsal pass: memory is restored before every question, so a pass would only cost calls. */
export function answerPhaseConfig(config) {
  return hasRehearsal(config) ? { ...config, rehearsal: false } : config;
}

/** The episode's project id, in the `<slug>--<id8>` form the LTM scopes require (any other form disables the project scope). */
export const amaProjectId = (episodeId) =>
  `ama-${String(episodeId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")}--${createHash("sha256").update(String(episodeId)).digest("hex").slice(0, 8)}`;

/** The episode scope a host would set: the task's first line (`$session` arms only). */
export const amaScopeText = (task) =>
  String(task ?? "")
    .split("\n")[0]
    .trim();

function withStore(config, { dir, episodeId, task }) {
  return {
    ...structuredClone(config),
    ...(config.scope?.text === SESSION_SCOPE ? { scope: { ...config.scope, text: amaScopeText(task) } } : {}),
    ltm: {
      ...structuredClone(config.ltm),
      tools: { root: join(dir, "memory") },
      store: { sqlite: { path: join(dir, "memory", "notes.sqlite") } },
      scopes: { tenantId: TENANT, project: { id: amaProjectId(episodeId), root: join(dir, "project") } },
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Dataset and partitions                                                                                            */

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** The dataset rows, after the file matches the draw's pinned sha256. */
export async function loadAmaDataset(path = AMA_BENCH_DATASET) {
  const text = await readFile(path, "utf8");
  const fileSha256 = sha256(text);
  if (fileSha256 !== AMA_BENCH_UPSTREAM.fileSha256) throw new Error("AmaBenchSource: the dataset file does not match the pinned sha256");
  return {
    fileSha256,
    episodes: text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

export async function loadAmaDraw(path = AMA_BENCH_DRAW_FILE) {
  const text = await readFile(path, "utf8");
  return { drawSha256: sha256(text), draw: JSON.parse(text) };
}

/** Only `dev` runs here: heldout-a and heldout-b belong to gate A and stay unread. */
export function assertAmaPartition(partition) {
  if (!AMA_BENCH_PARTITIONS.includes(partition)) throw new Error(`AmaBenchArguments: unknown partition ${partition}`);
  if (partition !== "dev") throw new Error(`AmaBenchHeldOut: partition ${partition} belongs to gate A; this job runs dev only`);
}

/** The partition's episode ids (strings), domain by domain in the draw's order, optionally narrowed to `only`. */
export function partitionEpisodeIds(draw, partition, only) {
  assertAmaPartition(partition);
  const ids = Object.keys(draw.abilities[partition] ?? {})
    .sort()
    .flatMap((domain) => draw.abilities[partition][domain].map(String));
  if (!only) return ids;
  const unknown = only.filter((id) => !ids.includes(String(id)));
  if (unknown.length) throw new Error(`AmaBenchArguments: episodes ${unknown.join(", ")} are not in partition ${partition}`);
  return ids.filter((id) => only.map(String).includes(id));
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Faults                                                                                                            */

class AmaRunFault extends Error {
  /** `runError` is the run's own error, for the retry decision only; a report keeps the name and the message. */
  constructor(message, runError) {
    super(message);
    this.name = "AmaBenchRunFault";
    this.runError = runError;
  }
}

/** Waits between the three tries of a judge call, and of one question's answer run. */
export const AMA_RETRY_DELAYS_MS = Object.freeze([5_000, 20_000]);
/**
 * Runs `work` again when its run failed on a transient provider fault (an overload, a 5xx, a dropped stream), by the bench
 * judges' own rule (`isRetryableJudgeFailure`); a usage limit, a ceiling and any other fault pass through at once. In the
 * A-dev smoke one `server_is_overloaded` from one judge threw away a whole paid episode.
 */
async function retryTransient(work, { delaysMs = AMA_RETRY_DELAYS_MS, account }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AmaRunFault) || !error.runError || attempt >= delaysMs.length) throw error;
      const { runError } = error;
      if (!isRetryableJudgeFailure(new Error(`MemoryBenchJudgeError:${runError.code ?? "failed"}`, { cause: runError }))) throw error;
      await new Promise((done) => setTimeout(done, delaysMs[attempt]));
      await account?.();
    }
  }
}

/** A run that did not complete: a usage limit stops the job, anything else faults the episode (codes only). */
export function checkRun(result, where, quota) {
  const text = `${result?.error?.message ?? ""} ${result?.error?.code ?? ""}`;
  if (quota?.hit || isQuotaText(text)) throw new QuotaExhausted();
  if (result?.status !== "completed")
    throw new AmaRunFault(
      `${where}: run ${result?.status ?? "missing"} (${result?.error?.code ?? result?.stopReason ?? "no code"})`,
      result?.error,
    );
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Agents                                                                                                            */

/** Background tasks (STM, Rehearsal) of one agent, so a phase waits for them before the next. */
export function watchBackground(agent) {
  const active = new Set();
  const failures = [];
  const stream = agent.subscribe();
  const done = (async () => {
    for await (const event of stream) {
      if (event.type === "background.started") active.add(event.taskId);
      if (event.type === "background.completed" || event.type === "background.failed") {
        active.delete(event.taskId);
        if (event.type === "background.failed") failures.push(String(event.reason?.message ?? event.reason).slice(0, 300));
      }
    }
  })();
  const settle = async () => {
    const until = Date.now() + SETTLE_TIMEOUT_MS;
    while (Date.now() < until) {
      await new Promise((tick) => setTimeout(tick, 0));
      if (!active.size) {
        await new Promise((tick) => setTimeout(tick, 2));
        if (!active.size) return;
      }
      await new Promise((tick) => setTimeout(tick, 5));
    }
    throw new AmaRunFault("background tasks did not settle");
  };
  return { settle, failures, done };
}

const findTyped = (value, type, out = []) => {
  if (Array.isArray(value)) for (const item of value) findTyped(item, type, out);
  else if (value && typeof value === "object") {
    if (value.type === type) out.push(value);
    for (const item of Object.values(value)) findTyped(item, type, out);
  }
  return out;
};
const sumValues = (record) => Object.values(record ?? {}).reduce((n, value) => n + (Number(value) || 0), 0);

/** Rehearsal's ledger counts across the ingest passes. */
export function rehearsalStats(entries) {
  const reports = findTyped(entries, REHEARSAL_RECORDED).map((record) => record.report ?? {});
  const tally = (field) => {
    const out = {};
    for (const report of reports) for (const [key, count] of Object.entries(report[field] ?? {})) out[key] = (out[key] ?? 0) + count;
    return out;
  };
  const writtenByKind = tally("written");
  const rejectedByReason = tally("rejected");
  const count = (field) => reports.reduce((n, report) => n + (report[field] ?? 0), 0);
  return {
    passes: reports.length,
    writes: sumValues(writtenByKind),
    writtenByKind,
    judged: count("judged"),
    retained: count("retained"),
    released: count("released"),
    durableSkipped: count("durableSkipped"),
    durableSkippedByReason: tally("durableSkippedByReason"),
    durableUndecided: count("durableUndecided"),
    rejected: sumValues(rejectedByReason),
    rejectedByReason,
    invalidByCause: tally("invalidByCause"),
    modelCalls: count("modelCalls"),
  };
}

async function fileSha256(path) {
  try {
    return sha256(await readFile(path));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** The external baselines' runtimes, by the agent that uses them (closed with it). */
const BASELINE_RUNTIMES = new WeakMap();

/** Dispose an agent and, for an external baseline, close its runtime (Mem0's endpoint and files). */
async function disposeAgent(agent) {
  try {
    await agent.dispose();
  } finally {
    await BASELINE_RUNTIMES.get(agent)?.close();
  }
}

/** The baseline's runtime over the episode directory: its state sits in `<dir>/baseline`, so a snapshot carries it. */
async function openBaseline({ routes, config, dir, episodeId }) {
  const worker = config.worker;
  return createBaselineRuntime(config.baseline, {
    dir: join(dir, "baseline"),
    windowTokens: routes.model?.limits?.contextWindow,
    ...(config.baseline === "mem0"
      ? {
          mem0: await mem0Settings({
            offline: routes.offline === true,
            providers: routes.providers,
            route: typeof worker === "string" ? worker : `${worker?.provider}/${worker?.model}`,
            spec: typeof worker === "object" ? worker : undefined,
            userId: `ama-${episodeId}`,
            thinkingLevel: routes.thinkingLevel,
          }),
        }
      : {}),
  });
}

/** The memory workers' requests (STM, Rehearsal): everything else the agent sends is the main model's. */
const WORKER_TOOLS = new Set(["record_event", "judge", "write_note", "write_episode"]);
const isMainRequest = (request) => !(request.tools ?? []).some((tool) => WORKER_TOOLS.has(tool.name));

/**
 * One agent on the episode's store. `record` (plan 220.1 Task 11) observes the mechanisms; every host confirm (rule
 * capture's activation, a trigger's approval ask) is answered yes and counted, as gate M-4.1's host does.
 */
async function makeAgent({ routes, config, instructions, dir, episodeId, task, record = createMechanismRecord(), sessionStore }) {
  const runtime = config.baseline ? await openBaseline({ routes, config, dir, episodeId }) : null;
  const memory = config.off
    ? []
    : runtime
      ? runtime.packages({ project: episodeId })
      : [memorySystem(withStore(config, { dir, episodeId, task }))];
  try {
    const agent = await createAgent({
      model: routes.model,
      instructions,
      ...(routes.thinkingLevel ? { thinkingLevel: routes.thinkingLevel } : {}),
      packages: [providerPackage("ama-bench-providers", routes.providers), ...memory, mechanismObserver(record, { isMain: isMainRequest })],
      slots: { store: sessionStore ?? createMemorySessionStore() },
      host: {
        ui: {
          async request(request) {
            if (request.kind !== "confirm") return { status: "unavailable" };
            countConfirm(record, request);
            return { status: "answered", value: true };
          },
        },
      },
      limits: { ...(routes.runLimits ?? RUN_LIMITS) },
    });
    if (runtime) BASELINE_RUNTIMES.set(agent, runtime);
    return agent;
  } catch (error) {
    await runtime?.close();
    throw error;
  }
}

/** Phase 1: replay the trajectory into a fresh store; a Rehearsal arm ends the episode before the dispose. */
async function ingestEpisode({ episode, config, routes, dir, quota }) {
  const episodeId = String(episode.episode_id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, "memory"), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, "project"), { recursive: true, mode: 0o700 });
  const { steps, chunks } = chunkTrajectory(episode);
  // Memory off keeps nothing, so replaying the trajectory could not change an answer: the ingest is skipped.
  if (config.off)
    return {
      ingest: { steps, chunks: 0, skipped: "memory-off", calls: 0, inputTokens: 0, outputTokens: 0 },
      rehearsal: null,
      store: { sqliteSha256: null },
    };
  const record = createMechanismRecord();
  const agent = await makeAgent({ routes, config, instructions: AMA_INGEST_INSTRUCTIONS, dir, episodeId, task: episode.task, record });
  const background = watchBackground(agent);
  const sessionId = `ama-${episodeId}-ingest`;
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  let entries = [];
  try {
    const session = await agent.session({ id: sessionId, create: true });
    for (const [index, chunk] of chunks.entries()) {
      const result = await session.run(chunk);
      usage.calls += 1;
      usage.inputTokens += result?.usage?.inputTokens ?? 0;
      usage.outputTokens += result?.usage?.outputTokens ?? 0;
      checkRun(result, `episode ${episodeId} ingest chunk ${index}`, quota);
      await background.settle();
    }
    if (hasRehearsal(config)) {
      await agent.commands.run("memory:episode:end", {}, { session });
      await background.settle();
    }
    entries = await session.entries();
  } finally {
    await disposeAgent(agent);
    await background.done;
  }
  if (quota?.hit || background.failures.some(isQuotaText)) throw new QuotaExhausted();
  if (background.failures.length) throw new AmaRunFault(`episode ${episodeId} ingest: ${background.failures.length} background failures`);
  addLedgerCounters(record, entries);
  return {
    ingest: { steps, chunks: chunks.length, ...usage, mechanisms: mechanismCounters(record) },
    rehearsal: hasRehearsal(config) ? rehearsalStats(entries) : null,
    store: { sqliteSha256: await fileSha256(join(dir, "memory", "notes.sqlite")) },
  };
}

/** Phase 2: one question on a new agent over the post-ingest store (restored first). */
async function answerQuestion({ episode, qa, config, routes, dir, snapshot, quota }) {
  const episodeId = String(episode.episode_id);
  await rm(dir, { recursive: true, force: true });
  await cp(snapshot, dir, { recursive: true });
  const record = createMechanismRecord();
  const agent = await makeAgent({
    routes,
    config: answerPhaseConfig(config),
    instructions: AMA_ANSWER_INSTRUCTIONS,
    dir,
    episodeId,
    task: episode.task,
    record,
  });
  const background = watchBackground(agent);
  try {
    const session = await agent.session({ id: `ama-${episodeId}-q-${qa.question_uuid}`, create: true });
    const result = await session.run(amaQuestionMessage(qa.question));
    // An answer run that exhausts its limits is a scored outcome (the agent did not answer), as in the work-outcome
    // and lifecycle suites: its text so far, usually none, goes to the judges (plan 219 Task 7, gate M-3 run).
    const runLimit = result?.status !== "completed" && result?.error?.code === "ERR_PRISM_RUN_LIMIT";
    if (!runLimit) checkRun(result, `episode ${episodeId} question ${qa.question_uuid}`, quota);
    await background.settle();
    const usage = result.usage ?? {};
    const entries = await session.entries();
    const blocks = (role, type) =>
      entries.flatMap((entry) =>
        entry.kind === "message" && entry.message.role === role ? entry.message.content.filter((block) => block.type === type) : [],
      );
    const toolNames = runLimit ? blocks("assistant", "tool_call").map((block) => block.name) : undefined;
    addLedgerCounters(record, entries);
    return {
      mechanisms: mechanismCounters(record),
      predicted: extractAnswer(result.text ?? ""),
      answerTokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
      toolResults: blocks("tool", "tool_result").map((block) => block.result ?? block.value ?? block.content),
      ...(runLimit ? { runLimit: true, toolNames } : {}),
    };
  } finally {
    await disposeAgent(agent);
    await background.done;
  }
}

/**
 * The notes an answer run's tool results carry: every `{ id, kind }` object, and every `<id> <level> [<kind>]` line of a
 * recall page (a recall's payload is its page text, plan 220.1 Task 12), deduplicated by id.
 */
const collectNotes = (value, out = new Map()) => {
  if (Array.isArray(value)) for (const item of value) collectNotes(item, out);
  else if (typeof value === "string")
    for (const match of value.matchAll(/(?:^|\n)([^\s"[\]]+) (?:project|user|path|agent|team|global) \[(\w+)\]/g))
      out.set(match[1], match[2]);
  else if (value && typeof value === "object") {
    if (typeof value.id === "string" && typeof value.kind === "string") out.set(value.id, value.kind);
    for (const item of Object.values(value)) collectNotes(item, out);
  }
  return out;
};

/**
 * Plan 219.2 Task 20: what the answer run recalled and a count-only diagnosis (AMA-Bench has no gold evidence ids).
 * `goldTerms` are the reference answer's distinct normalized words; `goldTermsRecalled` those the run's tool results
 * hold; `goldTermsAnswered` those the predicted answer names. A judge split is `judge-split`; a scored miss is
 * `retrieval` when the tool results hold under half the gold terms, else `answer`; a full score is no diagnosis.
 * shortcut: only tool results count as recalled, so the context-block baselines read as retrieval misses; add their
 * shown blocks if those arms need the split.
 */
export function amaDiagnosis({ answer, predicted, toolResults = [], verdicts }) {
  const notes = collectNotes(toolResults);
  const byKind = {};
  for (const kind of notes.values()) byKind[kind] = (byKind[kind] ?? 0) + 1;
  const gold = [...new Set(normalize(answer))];
  const has = (text) => {
    const words = new Set(normalize(text));
    return gold.filter((word) => words.has(word)).length;
  };
  const recall = {
    toolResults: toolResults.length,
    notes: notes.size,
    ids: [...notes.keys()],
    byKind,
    goldTerms: gold.length,
    goldTermsRecalled: has(toolResults.map((value) => (typeof value === "string" ? value : JSON.stringify(value ?? ""))).join("\n")),
    goldTermsAnswered: has(predicted),
  };
  const score = mean(verdicts.map((verdict) => verdict.score));
  const diagnosis =
    new Set(verdicts.map((verdict) => verdict.verdict)).size > 1
      ? "judge-split"
      : score === 1
        ? null
        : recall.goldTermsRecalled * 2 < recall.goldTerms
          ? "retrieval"
          : "answer";
  return { recall, diagnosis };
}

/** Phase 3: one judge, upstream's prompt, a fresh session per verdict. */
async function judgeOnce({ judge, prompt, quota, where }) {
  const session = await judge.agent.session();
  try {
    const result = await session.run(prompt);
    checkRun(result, where, quota);
    return result.text;
  } finally {
    await session.close();
  }
}

/** Judge agents: no memory, no tools; the provider route only. */
export async function openJudges(judges) {
  return Promise.all(
    judges.map(async (judge) => ({
      id: judge.id,
      agent: await createAgent({
        model: judge.model,
        ...(judge.thinkingLevel ? { thinkingLevel: judge.thinkingLevel } : {}),
        packages: [providerPackage(`ama-bench-judge-${judge.id.replace(/[^\w-]/g, "-").toLowerCase()}`, judge.providers)],
        slots: { store: createMemorySessionStore() },
        limits: { ...RUN_LIMITS, maxTurns: 2 },
      }),
    })),
  );
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The job                                                                                                           */

const mean = (values) => (values.length ? values.reduce((n, value) => n + value, 0) / values.length : null);
const round = (value) => (value === null ? null : Math.round(value * 1e6) / 1e6);

/** Accuracy overall, per type (A-D), per domain, and the two judges' agreement. */
export function summarizeAma(episodes) {
  const questions = episodes.flatMap((episode) => episode.questions.map((q) => ({ ...q, domain: episode.domain })));
  const group = (key) => {
    const out = {};
    for (const q of questions) (out[q[key]] ??= []).push(q.score);
    return Object.fromEntries(Object.entries(out).map(([name, scores]) => [name, { n: scores.length, accuracy: round(mean(scores)) }]));
  };
  const byType = group("type");
  for (const type of AMA_QUESTION_TYPES) byType[type] ??= { n: 0, accuracy: null };
  const paired = questions.filter((q) => q.judges.length === 2);
  const diagnoses = { retrieval: 0, answer: 0, "judge-split": 0 };
  for (const q of questions) if (q.diagnosis) diagnoses[q.diagnosis] += 1;
  return {
    accuracy: round(mean(questions.map((q) => q.score))),
    byType,
    byDomain: group("domain"),
    judgeAgreement: round(mean(paired.map((q) => (q.judges[0].verdict === q.judges[1].verdict ? 1 : 0)))),
    judgeDisagreements: paired.filter((q) => q.judges[0].verdict !== q.judges[1].verdict).length,
    diagnoses,
    questions: questions.length,
    episodes: episodes.length,
    // Plan 220.1 Task 11: whether the arm's mechanisms showed, over the ingests and the answers (counts only).
    mechanisms: {
      ingest: sumMechanismCounters(episodes.map((episode) => episode.ingest?.mechanisms)),
      answer: sumMechanismCounters(questions.map((q) => q.mechanisms)),
    },
  };
}

/** Rows for the gate builder: one per question, so arms pair on identical items (id) within episodes (cluster). */
export function amaAccuracyRows(report) {
  return (report.episodes ?? []).flatMap((episode) =>
    episode.questions.map((q) => ({ id: q.question_uuid, cluster: String(episode.episode_id), ability: q.type, score: q.score })),
  );
}

/** Refuse a report that carries any dataset text (task, step, question or answer; 16-character windows). */
export function assertAmaReportHasNoText(report, episodes) {
  const json = JSON.stringify(report);
  const texts = episodes.flatMap((episode) => [
    episode.task,
    ...(episode.trajectory ?? []).flatMap((step) => [step.action, step.observation]),
    ...(episode.qa_pairs ?? []).flatMap((qa) => [qa.question, qa.answer]),
  ]);
  for (const text of texts) {
    const value = String(text ?? "").trim();
    if (value.length < 16) continue;
    for (let at = 0; at + 16 <= value.length; at += 16)
      if (json.includes(JSON.stringify(value.slice(at, at + 16)).slice(1, -1)))
        throw new Error("AmaBenchReport: the report carries dataset text");
  }
  return true;
}

/** Per-episode checkpoints, keyed by the protocol hash: a changed protocol never resumes. */
export function episodeCheckpoint({ job, protocol, root = AMA_BENCH_CHECKPOINTS }) {
  const dir = join(root, job.replace(/[^\w.+-]/g, "_"), protocol.slice(0, 16));
  const path = (episodeId) => join(dir, `${String(episodeId).replace(/[^\w.+-]/g, "_")}.json`);
  return {
    dir,
    async load(episodeId) {
      try {
        return JSON.parse(await readFile(path(episodeId), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async save(episodeId, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path(episodeId), JSON.stringify(value));
    },
  };
}

/** Everything that makes two jobs comparable; a changed value starts the episodes over. */
export function amaProtocol({ arm, config, model, worker, judges, drawSha256, datasetSha256, productHash, ingestFrom, runLimits }) {
  const body = {
    // Plan 219.1 Task 9: an arm answering from a shared ingest is a different protocol (its ingest is the producer's).
    ...(ingestFrom ? { ingest: "shared" } : {}),
    benchmark: "ama-bench",
    productHash,
    revision: 5, // Mechanism counters and the yes-answering host confirm (plan 220.1 Task 11).
    arm,
    config,
    answerConfig: answerPhaseConfig(config),
    model,
    worker,
    judges,
    drawSha256,
    datasetSha256,
    sampling: AMA_SAMPLING,
    chunkTokens: AMA_CHUNK_TOKENS,
    prompts: sha256(
      [AMA_INGEST_INSTRUCTIONS, AMA_ANSWER_INSTRUCTIONS, amaQuestionMessage("{question}"), AMA_JUDGE_PROMPT].join("\n\u0000\n"),
    ),
    runLimits: runLimits ?? RUN_LIMITS,
  };
  return { hash: stableHash(body), body };
}

async function pool(items, concurrency, run) {
  let next = 0;
  let stop;
  const worker = async () => {
    while (next < items.length && !stop) {
      const item = items[next++];
      try {
        await run(item);
      } catch (error) {
        stop ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  if (stop) throw stop;
}

const episodeDir = (root, episodeId) => join(root, episodeId.replace(/[^\w.+-]/g, "_"));

/** Keep a post-ingest store (and its ingest record) for the arms that read it (`--share-ingest`). */
async function keepIngest(root, episodeId, dir, ingested) {
  if (!ingested.store?.sqliteSha256) throw new AmaRunFault(`episode ${episodeId}: the ingest left no store to share`);
  const target = episodeDir(root, episodeId);
  await rm(target, { recursive: true, force: true });
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await cp(dir, target, { recursive: true });
  await writeFile(`${target}.ingest.json`, `${JSON.stringify(ingested)}\n`);
}

/** Restore a kept post-ingest store; its ingest is reported as shared, with the producer's store hash. */
async function restoreIngest(root, episodeId, dir) {
  const source = episodeDir(root, episodeId);
  if (!existsSync(source) || !existsSync(`${source}.ingest.json`))
    throw new AmaRunFault(`episode ${episodeId}: no shared ingest at ${source}`);
  await rm(dir, { recursive: true, force: true });
  await cp(source, dir, { recursive: true });
  const kept = JSON.parse(await readFile(`${source}.ingest.json`, "utf8"));
  const sqliteSha256 = await fileSha256(join(dir, "memory", "notes.sqlite"));
  if (!sqliteSha256 || !kept.store?.sqliteSha256) throw new AmaRunFault(`episode ${episodeId}: the shared ingest kept no store`);
  if (sqliteSha256 !== kept.store.sqliteSha256) throw new AmaRunFault(`episode ${episodeId}: the shared ingest changed after it was kept`);
  return { ...kept, ingest: { ...kept.ingest, shared: true, calls: 0, inputTokens: 0, outputTokens: 0 } };
}

/**
 * Run one arm over `episodes` (dataset rows). `routes` = { providers, model, worker, thinkingLevel } for the answer
 * agent and its memory worker; `judges` = two { id, providers, model }. Resumes finished episodes from `checkpoint`.
 * A usage limit or token ceiling propagates (the caller writes the report); any other fault fails only its episode.
 */
export async function runAmaJob({
  episodes,
  config,
  routes,
  judges,
  storeRoot,
  checkpoint,
  concurrency = 1,
  quota,
  account,
  shareIngest,
  ingestFrom,
  retryDelaysMs = AMA_RETRY_DELAYS_MS,
}) {
  const retry = (work) => retryTransient(work, { delaysMs: retryDelaysMs, account });
  if (shareIngest && ingestFrom) throw new Error("AmaBenchArguments: --share-ingest and --ingest-from are exclusive");
  if (judges.length !== 2) throw new Error("AmaBenchArguments: two judges are required");
  const panel = await openJudges(judges);
  const done = new Map();
  const faults = [];
  try {
    await pool(episodes, concurrency, async (episode) => {
      const episodeId = String(episode.episode_id);
      const saved = await checkpoint?.load(episodeId);
      if (saved) {
        done.set(episodeId, saved);
        return;
      }
      // Absolute: a relative root nests the SQLite file under the tools root at a path naming the job, so a kept store
      // restored into another job opened an empty one (plan 219.1 Task 9 smoke).
      const dir = resolve(storeRoot, episodeId.replace(/[^\w.+-]/g, "_"));
      const snapshot = `${dir}.ingested`;
      try {
        await account?.();
        // Plan 219.1 Task 9: arms that differ only at read time answer from one ingested store (`--ingest-from`), the
        // one their producer kept (`--share-ingest`); a missing source fails the episode (unpaired, never re-ingested).
        const ingested = ingestFrom
          ? await restoreIngest(ingestFrom, episodeId, dir)
          : await ingestEpisode({ episode, config, routes, dir, quota });
        if (shareIngest) await keepIngest(shareIngest, episodeId, dir, ingested);
        await rm(snapshot, { recursive: true, force: true });
        await cp(dir, snapshot, { recursive: true });
        const questions = [];
        for (const qa of episode.qa_pairs ?? []) {
          await account?.();
          const { predicted, answerTokens, toolResults, ...diagnostics } = await retry(() =>
            answerQuestion({ episode, qa, config, routes, dir, snapshot, quota }),
          );
          const prompt = amaJudgePrompt({
            question: qa.question,
            answer: qa.answer,
            predicted,
            taskType: episode.task_type ?? "",
            episodeId,
            task: episode.task ?? "",
          });
          const verdicts = [];
          for (const judge of panel) {
            await account?.();
            const text = await retry(() => judgeOnce({ judge, prompt, quota, where: `episode ${episodeId} judge ${judge.id}` }));
            verdicts.push({ judge: judge.id, ...judgeScore(text, { predicted, answer: qa.answer }) });
          }
          questions.push({
            question_uuid: String(qa.question_uuid),
            type: qa.type,
            score: round(mean(verdicts.map((verdict) => verdict.score))),
            judges: verdicts,
            agree: verdicts[0].verdict === verdicts[1].verdict,
            answerTokens,
            ...amaDiagnosis({ answer: qa.answer, predicted, toolResults, verdicts }),
            ...diagnostics,
          });
        }
        // The kept store is the post-ingest one (plan 219.1 opens it with --store-from).
        await rm(dir, { recursive: true, force: true });
        await cp(snapshot, dir, { recursive: true });
        await rm(snapshot, { recursive: true, force: true });
        const row = { episode_id: episodeId, domain: episode.domain, ...ingested, questions };
        await checkpoint?.save(episodeId, row);
        done.set(episodeId, row);
      } catch (error) {
        if (error instanceof QuotaExhausted || /TokenCeiling|CampaignBudgetBlocked/.test(`${error.name} ${error.message}`)) throw error;
        faults.push({ episode_id: episodeId, name: error.name, message: String(error.message).slice(0, 300) });
      }
    });
  } finally {
    await Promise.all(panel.map((judge) => judge.agent.dispose()));
  }
  const rows = episodes.map((episode) => done.get(String(episode.episode_id))).filter(Boolean);
  return { episodes: rows, faults, summary: summarizeAma(rows) };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Offline models                                                                                                    */

const textOf = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("\n") : String(content ?? "");
const toolText = (message) =>
  (message.content ?? [])
    .map((block) => {
      if (block.type === "text") return block.text;
      const value = block.result ?? block.value ?? block.output ?? block.content;
      return typeof value === "string" ? value : JSON.stringify(value ?? "");
    })
    .join("\n");

function mockUsage(request, state, output = 4) {
  const input = tokens(JSON.stringify(request.messages ?? []));
  state.inputTokens += input;
  state.outputTokens += output;
  state.calls += 1;
  return providerDone({ inputTokens: input, outputTokens: output, totalTokens: input + output, cacheReadTokens: 0 });
}

/**
 * The offline answer model, request-driven: an ingest turn says "Noted."; a question turn recalls the question once,
 * then answers with the recall text it got back (so the score reflects what memory returned).
 */
export function amaAgentMock(state, id = "mock") {
  return {
    id,
    async *generate(request) {
      // Memory context arrives as system messages, possibly after the tool result: the last non-system message decides.
      const last = request.messages.findLast((message) => message.role !== "system");
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      const question = /Question 1: ([\s\S]*?)\n\n## Instructions/.exec(textOf(user?.content))?.[1];
      const canRecall = (request.tools ?? []).some((tool) => tool.name === "memory.recall");
      // The external baselines (plan 219.2 Task 16) show memory as context blocks; the memory-file agent writes its own notes.
      const shown = (request.context ?? []).map((block) => String(block.content ?? "")).join("\n");
      const canWrite = (request.tools ?? []).some((tool) => tool.name === "memory_file_write");
      if (question && last?.role !== "tool" && canRecall)
        yield providerToolCall(toolCallContent(`ama-${++state.toolCalls}`, "memory.recall", { query: question }));
      else if (question && !canRecall && shown) yield providerTextDelta(`Answer[1]: ${shown.slice(0, 4000)}`);
      else if (question) yield providerTextDelta(`Answer[1]: ${last?.role === "tool" ? toolText(last).slice(0, 4000) : "unknown"}`);
      else if (canWrite && last?.role === "user")
        yield providerToolCall(
          toolCallContent(`ama-${++state.toolCalls}`, "memory_file_write", { text: textOf(last.content).slice(0, 1500) }),
        );
      else yield providerTextDelta("Noted.");
      yield mockUsage(request, state);
    },
  };
}

/** The offline STM and Rehearsal worker, routed by tool name (`record_event` STM, `judge` Rehearsal). */
export function amaWorkerMock(state, id = "worker") {
  return {
    id,
    async *generate(request) {
      const names = new Set((request.tools ?? []).map((tool) => tool.name));
      const text = request.messages
        .filter((message) => message.role === "user")
        .map((message) => textOf(message.content))
        .join("\n");
      const toolTurn = request.messages.some((message) => message.role === "tool");
      const system = request.messages
        .filter((message) => message.role === "system")
        .map((message) => textOf(message.content))
        .join("\n");
      const call = (name, args) => providerToolCall(toolCallContent(`amaw-${++state.toolCalls}`, name, args));
      if (!toolTurn && names.has("record_event")) {
        for (const [, entryId, serialized] of text.matchAll(/^\[[^\]]+\] \[([^\]]+)\] user: (.*)$/gm)) {
          const said = textOf(JSON.parse(serialized).content);
          const observations = [...said.matchAll(/^Trajectory step \d+: ACTION: .*? OBSERVATION: (.*)$/gm)];
          if (observations.length && system.includes("record each consequential outcome or change separately")) {
            for (const [, observation] of observations) {
              const change = /\b\w+ changed from \w+ to \w+\.$/.exec(observation)?.[0];
              yield call("record_event", {
                kind: change ? "change" : "result",
                description: change ?? observation.slice(0, 400),
                sourceEntryIds: [entryId],
                relevance: "high",
              });
            }
          } else {
            yield call("record_event", {
              kind: "statement",
              description: said.slice(0, 400),
              sourceEntryIds: [entryId],
              relevance: "high",
            });
          }
        }
      } else if (!toolTurn && names.has("judge")) {
        const records = [...text.matchAll(/^\[(\d+)\] (\w+) [^\n]*? tok: (.*)$/gm)].map(([, n, kind, description]) => ({
          n: Number(n),
          kind,
          description,
        }));
        for (const record of records.slice(0, 8)) {
          if (record.kind === "change" && !system.includes("keep consequential state changes and outcomes")) continue;
          yield call("write_note", {
            kind: "fact",
            text: record.description.slice(0, 400),
            scope: "project",
            relevance: "high",
            sources: [record.n],
          });
        }
        if (names.has("write_episode") && records.length)
          yield call("write_episode", {
            title: "Trajectory replay",
            narrative: `${records.length} records judged; outcome done.`,
            outcome: "done",
            sources: [records[0].n],
          });
        yield call("judge", { retain: [], release: records.map((record) => ({ n: record.n, reason: "written" })) });
      }
      yield mockUsage(request, state);
    },
  };
}

/**
 * Offline judges. `strict` says yes when the reference answer's words all appear in the prediction; `thinking` wraps
 * its verdict in a `<think>` block that says the opposite first (exercising upstream's parse).
 */
export function amaJudgeMock(state, id, { thinking = false } = {}) {
  return {
    id,
    async *generate(request) {
      const prompt = textOf(request.messages.at(-1)?.content);
      const reference = /Reference Answer: ([\s\S]*?)\n\nPredicted Answer: /.exec(prompt)?.[1] ?? "";
      const predicted = /Predicted Answer: ([\s\S]*?)\n\nIs the predicted answer correct\?/.exec(prompt)?.[1] ?? "";
      const words = normalize(reference);
      const have = new Set(normalize(predicted));
      const yes = words.length > 0 && words.every((word) => have.has(word));
      const verdict = yes ? "yes" : "no";
      yield providerTextDelta(thinking ? `<think>${yes ? "no" : "yes"}</think>${verdict}` : verdict);
      yield mockUsage(request, state, 1);
    },
  };
}

/** Offline routes: scripted main, worker and two judges; usage from the mocks' own counters. */
export function offlineRoutes() {
  const state = { calls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
  const judgeState = { calls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
  return {
    state,
    judgeState,
    worker: "worker/ama",
    routes: {
      offline: true,
      providers: [amaAgentMock(state), amaWorkerMock(state)],
      model: { provider: "mock", model: "main", limits: { contextWindow: 1_000_000, maxOutputTokens: 0 } },
    },
    judges: [
      { id: "judge-a/strict", providers: [amaJudgeMock(judgeState, "judge-a")], model: "judge-a/strict" },
      { id: "judge-b/thinking", providers: [amaJudgeMock(judgeState, "judge-b", { thinking: true })], model: "judge-b/thinking" },
    ],
  };
}

/** One offline job over given dataset rows (the tests' synthetic episodes, or the verified dataset from the CLI). */
export async function runAmaOffline({
  episodes,
  arm,
  jobId = "offline",
  partition = "dev",
  storeRoot,
  checkpointRoot,
  concurrency = 1,
  drawSha256 = null,
  datasetSha256 = null,
  shareIngest,
  ingestFrom,
}) {
  assertAmaPartition(partition);
  const offline = offlineRoutes();
  const config = amaArmConfig(arm, { worker: offline.worker });
  const productHash = await memoryProductHash();
  const protocol = amaProtocol({
    productHash,
    arm,
    config,
    model: "mock/main",
    worker: offline.worker,
    judges: offline.judges.map((judge) => judge.id),
    drawSha256,
    datasetSha256,
    ingestFrom,
  });
  const result = await runAmaJob({
    episodes,
    arm,
    config,
    routes: offline.routes,
    judges: offline.judges,
    storeRoot: join(storeRoot, jobId.replace(/[^\w.+-]/g, "_"), protocol.hash.slice(0, 16)),
    checkpoint: checkpointRoot ? episodeCheckpoint({ job: jobId, protocol: protocol.hash, root: checkpointRoot }) : undefined,
    concurrency,
    shareIngest,
    ingestFrom,
  });
  const route = (s) => ({
    inputTokens: s.inputTokens,
    cacheReadTokens: 0,
    outputTokens: s.outputTokens,
    exchanges: s.calls,
    usageMissingExchanges: 0,
  });
  const report = {
    kind: AMA_BENCH_REPORT_KIND,
    plan: 219,
    task: 7,
    jobId,
    attemptId: null,
    arm,
    partition,
    protocol: protocol.hash,
    productHash,
    offline: true,
    status: result.faults.length ? "failed" : "completed",
    ...(result.faults.length
      ? { failure: { name: "AmaBenchEpisodeFaults", message: `${result.faults.length} episodes failed`, episodes: result.faults } }
      : {}),
    inputTokens: offline.state.inputTokens + offline.judgeState.inputTokens,
    cacheReadTokens: 0,
    outputTokens: offline.state.outputTokens + offline.judgeState.outputTokens,
    usageComplete: true,
    usageSource: "mock",
    byRoute: { answer: route(offline.state), judges: route(offline.judgeState) },
    episodes: result.episodes,
    summary: result.summary,
  };
  assertAmaReportHasNoText(report, episodes);
  return report;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* CLI and live                                                                                                      */

const RUN_LIMIT_KEYS = Object.freeze(Object.keys(RUN_LIMITS));
function parseRunLimits(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("AmaBenchArguments: --run-limits must be a JSON object");
  }
  const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
  if (
    JSON.stringify(keys) !== JSON.stringify([...RUN_LIMIT_KEYS].sort()) ||
    keys.some((key) => !Number.isSafeInteger(value[key]) || value[key] < 1)
  )
    throw new Error(`AmaBenchArguments: --run-limits needs exactly ${RUN_LIMIT_KEYS.join(", ")}, each a positive integer`);
  return Object.freeze(Object.fromEntries(RUN_LIMIT_KEYS.map((key) => [key, value[key]])));
}

export function parseAmaArgs(argv) {
  const options = { partition: "dev", concurrency: 1, offline: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`AmaBenchArguments: ${arg} needs a value`);
      return value;
    };
    if (arg === "--job") options.job = next();
    else if (arg === "--arm") options.arm = next();
    else if (arg === "--model") options.model = next();
    else if (arg === "--worker") options.worker = next();
    else if (arg === "--judges") options.judges = next().split(",").filter(Boolean);
    else if (arg === "--partition") options.partition = next();
    else if (arg === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (arg === "--output") options.output = next();
    else if (arg === "--episodes") options.episodes = next().split(",").filter(Boolean);
    else if (arg === "--concurrency") options.concurrency = Number(next());
    // Plan 220.1 Task 12: gate M-4.1 raises the per-run caps above any model's use (owner, 2026-12-10); a JSON object of
    // the five run limits, each a positive integer. Without it the gate M-3 caps stay (and so its protocol hash).
    else if (arg === "--run-limits") options.runLimits = parseRunLimits(next());
    // Plan 219.1 Task 9: keep each post-ingest store for read-time arms (`--share-ingest`), or answer from one (`--ingest-from`).
    else if (arg === "--share-ingest") options.shareIngest = resolve(next());
    else if (arg === "--ingest-from") options.ingestFrom = resolve(next());
    else if (arg === "--offline") options.offline = true;
    // The campaign passes its previous attempt's report; this job resumes from its episode checkpoints instead.
    else if (arg === "--resume") next();
    else throw new Error(`AmaBenchArguments: unknown flag ${arg}`);
  }
  assertAmaPartition(options.partition);
  if (!Object.hasOwn(AMA_ARMS, options.arm ?? "")) throw new Error(`AmaBenchArguments: --arm must be one of ${AMA_ARM_IDS.join(", ")}`);
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1)
    throw new Error("AmaBenchArguments: --concurrency must be a positive integer");
  const required = options.offline ? ["job", "output"] : ["job", "model", "worker", "judges", "output"];
  for (const key of required) if (!options[key]) throw new Error(`AmaBenchArguments: --${key} is required`);
  if (!options.offline) {
    if (options.judges.length !== 2) throw new Error("AmaBenchArguments: --judges takes exactly two routes");
    for (const ref of [options.model, options.worker, ...options.judges]) refOf(ref);
    if (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens < 1)
      throw new Error("AmaBenchArguments: --max-input-tokens must be a positive integer");
  }
  return options;
}

export async function usageRows(proxies) {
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

/** Marks a provider 429 that names a usage limit, so the job stops instead of retrying (exit 5). */
/** One live job inside an approved campaign attempt: the work-outcome live job's reservation and usage accounting. */
export async function runAmaLive(options) {
  const reserved = await requireAttemptReservation({
    journalPath: process.env.PRISM_MEMORY_BENCH_JOURNAL,
    attemptId: process.env.PRISM_MEMORY_BENCH_ATTEMPT,
    maxInputTokens: options.maxInputTokens,
  });
  if (resolve(reserved.attempt.output) !== resolve(options.output))
    throw new Error("AmaBenchArguments: --output does not match the reserved attempt");
  loadEnv();
  const wire = join(AMA_BENCH_WIRE, basename(options.output, ".json"));
  await mkdir(join(wire, "answer"), { recursive: true, mode: 0o700 });
  await mkdir(join(wire, "judges"), { recursive: true, mode: 0o700 });
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usageComplete: true, usageMissingExchanges: 0, byRoute: {} };
  const quota = { hit: false };
  let answer,
    judges,
    datasetEpisodes = [];
  // An exchange that reported no usage but carries the proxy's estimate is charged at the estimate (plan 220.1 Task 12).
  const sum = (rows) => {
    const estimated = estimatedUsage(rows);
    return {
      inputTokens: rows.reduce((n, row) => n + (row.inputTokens ?? 0), 0) + estimated.inputTokens,
      cacheReadTokens: rows.reduce((n, row) => n + (row.cacheReadTokens ?? 0), 0),
      outputTokens: rows.reduce((n, row) => n + (row.outputTokens ?? 0), 0) + estimated.outputTokens,
      exchanges: rows.length,
      usageMissingExchanges: missingUsageCount(rows) - estimated.exchanges,
      usageEstimatedExchanges: estimated.exchanges,
    };
  };
  const account = async () => {
    // Per route, so each paid route's spend is read from its own rows.
    const answerRows = await usageRows(answer?.proxies ?? []);
    const judgeRows = await usageRows(judges?.proxies ?? []);
    usage.byRoute = { answer: sum(answerRows), judges: sum(judgeRows) };
    const all = sum([...answerRows, ...judgeRows]);
    usage.inputTokens = all.inputTokens;
    usage.cacheReadTokens = all.cacheReadTokens;
    usage.outputTokens = all.outputTokens;
    usage.usageMissingExchanges = all.usageMissingExchanges;
    usage.usageEstimatedExchanges = all.usageEstimatedExchanges;
    usage.usageComplete = all.usageMissingExchanges === 0;
    if (usage.inputTokens >= options.maxInputTokens) throw new Error("AmaBenchTokenCeiling");
  };
  const base = {
    kind: AMA_BENCH_REPORT_KIND,
    plan: 219,
    task: 7,
    jobId: options.job,
    attemptId: reserved.attempt.attemptId,
    arm: options.arm,
    models: {
      answer: options.model,
      ...(options.worker ? { worker: options.worker } : {}),
    },
    partition: options.partition,
    maxInputTokens: options.maxInputTokens,
    usageSource: "wire-proxy",
    ...(options.shareIngest ? { ingest: "producer" } : options.ingestFrom ? { ingest: "shared" } : {}),
  };
  const write = (body) => writeFile(options.output, `${JSON.stringify(body, null, 2)}\n`);
  const productHash = await memoryProductHash();
  let protocol;
  try {
    const { fileSha256, episodes: all } = await loadAmaDataset();
    const { drawSha256, draw } = await loadAmaDraw();
    const ids = partitionEpisodeIds(draw, options.partition, options.episodes);
    const byId = new Map(all.map((episode) => [String(episode.episode_id), episode]));
    datasetEpisodes = ids.map((id) => {
      const episode = byId.get(id);
      if (!episode) throw new Error(`AmaBenchSource: episode ${id} is not in the dataset`);
      return episode;
    });
    const config = amaArmConfig(options.arm, { worker: options.worker });
    protocol = amaProtocol({
      productHash,
      arm: options.arm,
      config,
      model: options.model,
      worker: options.worker,
      judges: options.judges,
      drawSha256,
      datasetSha256: fileSha256,
      ingestFrom: options.ingestFrom,
      runLimits: options.runLimits,
    });
    answer = await liveProviders([refOf(options.model), refOf(options.worker)], join(wire, "answer"), {
      freeOnly: false,
      beforeAttempt: account,
      maxOutputTokens: AMA_SAMPLING.mainOutputTokens,
      quota,
    });
    // Judges are paid routes (gate M-3): freeOnly false.
    judges = await liveProviders(options.judges.map(refOf), join(wire, "judges"), {
      freeOnly: false,
      beforeAttempt: account,
      maxOutputTokens: AMA_SAMPLING.judgeOutputTokens,
      quota,
    });
    const workerModel = answer.models.get(options.worker);
    const result = await runAmaJob({
      episodes: datasetEpisodes,
      arm: options.arm,
      config: amaArmConfig(options.arm, { worker: workerModel }),
      routes: {
        providers: answer.providers,
        model: answer.models.get(options.model),
        thinkingLevel: AMA_SAMPLING.thinkingLevel,
        ...(options.runLimits ? { runLimits: options.runLimits } : {}),
      },
      judges: options.judges.map((ref) => ({
        id: ref,
        providers: judges.providers,
        model: judges.models.get(ref),
        thinkingLevel: AMA_SAMPLING.thinkingLevel,
      })),
      storeRoot: join(AMA_BENCH_STORES, options.job.replace(/[^\w.+-]/g, "_"), protocol.hash.slice(0, 16)),
      checkpoint: episodeCheckpoint({ job: options.job, protocol: protocol.hash }),
      concurrency: options.concurrency,
      quota,
      account,
      shareIngest: options.shareIngest,
      ingestFrom: options.ingestFrom,
    });
    await account().catch((error) => {
      if (error.message !== "AmaBenchTokenCeiling") throw error;
    });
    const report = {
      ...base,
      protocol: protocol.hash,
      productHash,
      status: result.faults.length ? "failed" : "completed",
      ...(result.faults.length
        ? { failure: { name: "AmaBenchEpisodeFaults", message: `${result.faults.length} episodes failed`, episodes: result.faults } }
        : {}),
      ...usage,
      episodes: result.episodes,
      summary: result.summary,
    };
    assertAmaReportHasNoText(report, datasetEpisodes);
    await write(report);
    return result.faults.length ? 1 : 0;
  } catch (error) {
    const quotaStop = error instanceof QuotaExhausted || quota.hit;
    const ceiling = !quotaStop && /AmaBenchTokenCeiling|CampaignBudgetBlocked/.test(`${error.name} ${error.message}`);
    await account().catch(() => {});
    // Error names and messages only; a provider message never quotes the dataset, but it is bounded all the same.
    const failure = quotaStop
      ? QUOTA_FAILURE
      : {
          name: error.name,
          message: String(error.message).slice(0, 500),
          cause: error.cause ? { message: String(error.cause.message ?? error.cause).slice(0, 500) } : undefined,
        };
    const report = {
      ...base,
      ...(protocol ? { protocol: protocol.hash } : {}),
      productHash,
      status: ceiling ? "token-ceiling" : "failed",
      ...usage,
      failure,
    };
    try {
      assertAmaReportHasNoText(report, datasetEpisodes);
    } catch {
      report.failure = { name: failure.name, message: "(withheld: the message quoted dataset text)" };
    }
    await write(report);
    return quotaStop ? AMA_QUOTA_EXIT_CODE : 1;
  } finally {
    for (const { proxy } of [...(answer?.proxies ?? []), ...(judges?.proxies ?? [])]) proxy.stop();
  }
}

async function runAmaOfflineCli(options) {
  const { fileSha256, episodes: all } = await loadAmaDataset();
  const { drawSha256, draw } = await loadAmaDraw();
  const ids = new Set(partitionEpisodeIds(draw, options.partition, options.episodes));
  const report = await runAmaOffline({
    episodes: all.filter((episode) => ids.has(String(episode.episode_id))),
    arm: options.arm,
    jobId: options.job,
    partition: options.partition,
    storeRoot: join(AMA_BENCH_CACHE, "offline-stores"),
    concurrency: options.concurrency,
    drawSha256,
    datasetSha256: fileSha256,
    shareIngest: options.shareIngest,
    ingestFrom: options.ingestFrom,
  });
  await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
  return report.status === "completed" ? 0 : 1;
}

if (import.meta.main) {
  try {
    const options = parseAmaArgs(process.argv.slice(2));
    process.exitCode = options.offline ? await runAmaOfflineCli(options) : await runAmaLive(options);
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  } finally {
    // The mem0 arm's llama-server child would keep this process alive after the report (gate M-4.1, 2026-12-10).
    await stopLiveMem0Embedder();
  }
}
