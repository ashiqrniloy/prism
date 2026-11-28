/**
 * Plan 218.5 Tasks 6–8: the long bench's frozen rule and its live runner (paid, on the owner's word).
 *
 *   bun scripts/memory-bench/session-bench-long/live.mjs --rule                  # the rule and its hash (no call)
 *   bun scripts/memory-bench/session-bench-long/live.mjs --write-gate            # writes the rule to the gate, unapproved
 *   # the gate's `sessionBenchLong` must approve the rule's hash on the owner's word first; run as a systemd --user unit:
 *   bun scripts/memory-bench/session-bench-long/live.mjs --live --pilot          # Task 7: smoke, calibration, 3 sessions
 *   bun scripts/memory-bench/session-bench-long/live.mjs --live                  # Task 8: the carried pilot, then the other 9
 *   bun scripts/memory-bench/session-bench-long/live.mjs --live --status | --report [--pilot] | --pause | --resume
 *   bun scripts/memory-bench/session-bench-long/live.mjs --heldout ...            # Task 8: the held-out claims (heldout-a)
 *
 * Session-Bench v3's live helpers (`../session-bench/live.mjs`: quota waits, stall guard, one call per turn, fault and
 * stop classes, pause files) are imported, never edited; the job, the rows, the report and the stages are the long
 * bench's. A row holds ids, counts and hashes only; each memory-system row's session ledger is kept in the run root
 * (`ledgers/`), never in evidence.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pool, wireUsage } from "../external/loca-bench/pilot.mjs";
import { stableHash } from "../journal.mjs";
import { configHash } from "../session-bench/arms/prism.mjs";
import { LOCAL_EMBEDDER, localEmbedder, localEmbedderStatus, mem0Status } from "../session-bench/arms/third-party.mjs";
import {
  faultedTasks,
  haltReason,
  isPaused,
  LIVE_LIMITS,
  pauseFile,
  quotaWaitFetch,
  SessionBenchIncomplete,
  SessionBenchPaused,
  SessionBenchProviderFault,
  SessionBenchStop,
  SessionBenchWorkerFault,
  serialToolCallsFetch,
  stallGuardFetch,
  WORKER_FAULT_LIMIT,
  workerFailure,
} from "../session-bench/live.mjs";
import { accumulateArm, emptyArmTotals, MAX_OUTPUT_TOKENS } from "../session-bench/run.mjs";
import {
  assertLongEqualTreatment,
  LONG_CALIBRATION_ARMS,
  LONG_DECISION_ARMS,
  LONG_RETIRED_ARMS,
  longArmConfig,
  MEMORY_SYSTEM_ARMS,
} from "./arms.mjs";
import { createSession, partitionIds, sessionBenchLongPartitions, sessionSizes, WINDOW_TOKENS } from "./generate.mjs";
import { LIVE_GUARDRAILS, LONG_GATE_FILE, liveLongGuardrails } from "./guardrails.mjs";
import { afterTasks, firstAfterTask } from "./instrument.mjs";
import { longReport, longSharedConfig, runLongArmSession } from "./run.mjs";
import { ANALYSIS_LONG, compareLong, LONG_DECISION, longUnits, longVerdict, PRESSURE_ARM, pressureTasksFrom } from "./score.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const file = sessionBenchLongPartitions();

/** The kernel files of the compaction vote's estimate (plan 218.5 Task 7, 2026-11-26): pinned, so an edit is a new rule. */
export const KERNEL_COMPACTION_FILES = Object.freeze(["src/agent-session/session.ts", "src/agent-session/session/assemble.ts"]);

/**
 * The rule whose pilot rows Task 8 carries (owner, 2026-11-27: WM dropped, Task 8 without the WM arms). Its arms'
 * config hashes, product hash and run harness (run.mjs, agents.mjs, instrument.mjs and v3's helpers) are this rule's;
 * a row is carried only when its configHash is this rule's for its arm ({@link seedCarriedRows}).
 */
export const CARRIED_RULE = "c64c5b9782c7d3af59dd9039d5481933a806e910a4271a5fa5b6003e0cd96de9";

/** The memory system's product source (tests excluded): the rule pins its hash, so a product edit is a new rule. */
export const PRODUCT_DIR = "packages/memory/system/src";
/** The harness files the run executes beyond the frozen core (`templateHash`): an edit to any is a new rule. */
export const HARNESS_FILES = Object.freeze([
  "scripts/memory-bench/session-bench-long/agents.mjs",
  "scripts/memory-bench/session-bench-long/arms.mjs",
  "scripts/memory-bench/session-bench-long/guardrails.mjs",
  "scripts/memory-bench/session-bench-long/instrument.mjs",
  "scripts/memory-bench/session-bench-long/live.mjs",
  "scripts/memory-bench/session-bench-long/run.mjs",
  "scripts/memory-bench/session-bench-long/score.mjs",
  "scripts/memory-bench/session-bench/arms/prism.mjs",
  "scripts/memory-bench/session-bench/arms/third-party.mjs",
  "scripts/memory-bench/session-bench/live.mjs",
  "scripts/memory-bench/session-bench/run.mjs",
  "scripts/memory-bench/session-bench/score.mjs",
  "scripts/memory-bench/run.mjs",
  "scripts/memory-bench/stats.mjs",
]);

/** sha256 over `path:sha256(content)` lines, path-sorted. */
export function filesHash(paths) {
  const hash = createHash("sha256");
  for (const path of [...paths].sort())
    hash.update(
      `${path}:${createHash("sha256")
        .update(readFileSync(join(REPO, path)))
        .digest("hex")}\n`,
    );
  return hash.digest("hex");
}
export function productFiles(dir = PRODUCT_DIR) {
  return readdirSync(join(REPO, dir), { recursive: true })
    .map(String)
    .filter((path) => path.endsWith(".ts") && !path.split("/").includes("__tests__"))
    .map((path) => relative(REPO, join(REPO, dir, path)))
    .sort();
}

/** The dev sessions, and the pilot's: the first dev session of each family in the partition file's label-blind order. */
export const devIds = (partitions = file) => partitionIds(partitions, "dev");
export const pilotIds = (partitions = file) => Object.values(partitions.abilities.dev).map((list) => list[0]);
/** The decision arms: every session. The calibration arms: the pilot sessions only. */
export const LONG_RUN_ARMS = Object.freeze([...LONG_DECISION_ARMS]);

const MODEL = "opencode-go/hy4-flash-free";
const WORKER = "opencode-go/muse-spark-1.3-contributor";
const SAMPLING = Object.freeze({
  temperature: 0,
  thinkingLevel: "low",
  parallelToolCalls: false,
  toolCallsPerTurn: 1,
  workerReasoningEffort: "low",
  workerOutput: "window",
});
const LIMITS = Object.freeze({ ...LIVE_LIMITS, maxToolCalls: 60, maxTurns: 60 });
/** The main agent's output reserve (owner, 2026-11-24): its model window is the input cap plus this (46,336). */
export const MAIN_OUTPUT_TOKENS = 16_384;

/** The live shared config (G6) for a rule's model, sampling, window, limits and main-agent output reserve. */
function liveShared({ model, sampling, window, limits, mainOutputTokens }) {
  const [provider, ...rest] = model.split("/");
  return longSharedConfig({ model: { provider, model: rest.join("/") }, window, limits, mainOutputTokens, ...sampling });
}
/** Each arm's config hash on the live model, and the shared hash the decision arms hold in common (G6). */
export function liveArmHashes({
  model = MODEL,
  sampling = SAMPLING,
  window = WINDOW_TOKENS,
  limits = LIMITS,
  mainOutputTokens = MAIN_OUTPUT_TOKENS,
} = {}) {
  const shared = liveShared({ model, sampling, window, limits, mainOutputTokens });
  const configs = [...LONG_RUN_ARMS, ...LONG_CALIBRATION_ARMS].map((arm) => longArmConfig(arm, shared));
  return {
    configHashes: Object.fromEntries(configs.map((config) => [config.arm, configHash(config)])),
    sharedConfigHash: assertLongEqualTreatment(configs),
  };
}

/** The pre-registered long run (plan 218.5 Task 6). Changing any field changes its hash, which the gate must approve. */
export function buildLongRule() {
  const product = productFiles();
  return {
    suite: "session-bench-long",
    plan: "218.5 Task 8",
    gateSection: "sessionBenchLong",
    evidence: {
      pilot: "docs/_evidence/memory-bench/218.5/session-bench-long-pilot.json",
      run: "docs/_evidence/memory-bench/218.5/session-bench-long.json",
    },
    benchmark: {
      version: file.version,
      seed: file.seed,
      templateHash: file.templateHash,
      sessionsHash: file.sessionsHash,
      scopesHash: file.scopesHash,
      idsHash: file.idsHash,
    },
    product: {
      package: "@arnilo/prism-memory-system",
      dir: PRODUCT_DIR,
      files: product.length,
      hash: filesHash(product),
      note: "the package's src after plan 218.5 Tasks 1, 3 and 7 (tests excluded); the kernel and providers are the tree's at the run. Task 7's fixes (owner, 2026-11-25): WM items count against the pool; link protections lapse after wm.protectRequestTasks (3) newer user requests; deterministic WM keeps only high or critical outcomes. The fourth, batching finished task requests kept word for word for WM, is reverted (owner, 2026-11-26): rule f42e1fe0 showed WM discarding the user's rules that ride inside task requests (STM+WM-deterministic D2 18/27, D2R 3/6 against STM-only's 26/27, 6/6)",
    },
    kernel: {
      files: [...KERNEL_COMPACTION_FILES],
      hash: filesHash(KERNEL_COMPACTION_FILES),
      note: "the kernel's compaction vote (owner, 2026-11-26: \"Fix this already\"): its estimate counts the last main turn's instructions, rendered context blocks and tool declarations beside the branch, so every arm's trigger sees the memory block or mem0's retrieval it used to miss (rule f42e1fe0's mem0 arm overflowed W 4 times on that gap). Every arm compacts on the request it sends; the STM arms' trigger now counts their own memory block",
    },
    harness: { files: [...HARNESS_FILES], hash: filesHash(HARNESS_FILES) },
    partition: "dev",
    sessions: devIds(),
    pilotSessions: pilotIds(),
    selection:
      "every dev session (12: 4 per family; owner, Task 2), 150 tasks each (benchmark version 2; owner, Task 7, 2026-11-24: on the pilot's live rates the pool first overflowed at task 75-90, after every version-1 `after` dependent; version 3, owner 2026-11-26: `after` dependents in tasks 111-150, scored past STM-only's measured overflow plus 10 tasks); heldout-a and heldout-b stay unread. The pilot is the first dev session of each family in the label-blind order",
    arms: [...LONG_RUN_ARMS],
    decisionArms: [...LONG_DECISION_ARMS],
    retiredArms: [...LONG_RETIRED_ARMS],
    armsNote:
      "each arm differs only in `memory` (arms.mjs). STM-only: the 0.14.0 defaults (WM off) with Task 1's fixes, context.eviction relevance; STM-only-protect: protect-user; mem0: memory-off-llm plus mem0's retrieval as a context block; a baseline with memory-off-llm (owner, 2026-11-26: it was the side arm, Task 2), read by the verdict's step 3. STM+WM and STM+WM-deterministic are out (owner, 2026-11-27: WM dropped on the Task 7 pilots, so Task 8 runs without them)",
    calibration: {
      arms: [...LONG_CALIBRATION_ARMS],
      sessions: pilotIds(),
      text: "amnesic (the floor: a fresh session per task) and oracle-notes (the ceiling: memory-off-llm plus every dependency's current evidence) on the 3 pilot sessions",
    },
    ...liveArmHashes(),
    wm: {
      outcome: "drop",
      decidedBy: "owner",
      decidedAt: "2026-11-27",
      text: "owner, 2026-11-27: \"I think we should just drop WM. No need to run the benchmark in my opinion. As STM has demonstrably provided for performance in all the tests so far\", then \"Let's do the reduced task 8 and held out run. Because I do want to establish STM efficacy against other memory systems\". Every run since Task 3's fixes put both WM arms at or behind STM-only at a higher cost (rule c64c5b97's pilot: after -4.3 points, cost 1.09-1.19x); the drop is the owner's call on that evidence, not this bench's verdict, and plan 218.4 runs",
    },
    carry: {
      fromRule: CARRIED_RULE,
      arms: [...LONG_RUN_ARMS, ...LONG_CALIBRATION_ARMS],
      sessions: pilotIds(),
      text: "the smoke, calibration and pilot rows of rule c64c5b97 (2026-11-26; every live guardrail held) are copied into this rule's root for this rule's arms, each only if its configHash equals this rule's for its arm; the guardrails are read again on them. Since c64c5b97 the product, every arm's config, the shared config and the run harness are unchanged; the changed harness files are arms.mjs, score.mjs and live.mjs (the WM arms out, the owner's drop recorded, this carry). The pinned kernel files changed in the 0.14.2 release on paths no arm runs (import order, RunOptions.approvals deny, chargeTo to an external parent, external drivers, endsRun tools); the compaction vote is unchanged. The ceiling counts this rule's spend only; the carried rows' spend is in their meters",
    },
    rehearsal:
      "no arm runs the Rehearsal drop: the memory system turns it on only when wm and ltm are both on, and no arm turns ltm on (Task 5 finding 1); the rows count the drops (0 expected)",
    model: MODEL,
    worker: WORKER,
    modelChoice:
      "the main agent on hy4-flash-free, as in the screen (rule a1c6df8d, plan 218.3 Task 12); every memory worker (STM, WM, LLM-compaction summaries, Mem0) on muse-spark-1.3-contributor at reasoning low, the same worker for every arm, as in the screen. Task 7 history: muse-spark failed about 1 worker call in 30-100 on the first smoke job (an upstream 400 before the answer, now resent by upstreamRetryFetch; an upstream server_error mid-stream), so the owner moved to beam-free (2026-11-24); beam-free hit its free daily allowance after about 2,950 calls (429 rate_limit_error, retry-after about 9.7 hours) in rule 0d6beef6's calibration; the owner moved to deepseek-v4.1-flash (paid), which answered tool calls in 10-35 s (p50 21.5 s, 29-58 reasoning tokens: gateway latency, not thinking). Owner, 2026-11-24: \"Let's try muse spark 1.2 or 1.3 contributor\". In a 12-call parallel tool-call probe at reasoning low: muse-spark-1.3-contributor 12 of 12, p50 4.7 s, max 6.6 s; 1.2 12 of 12, p50 4.4 s, max 4.9 s. 1.3 is chosen: it was the screen's worker and its v3 ledgers are the Task 2 design measurement",
    sampling: { ...SAMPLING },
    samplingNote:
      "the screen's: temperature 0; the agent at thinkingLevel low; one tool call per main-agent turn (the harness answers the others with a fixed text); workerReasoningEffort low; workerOutput window (a worker call may write what W leaves after its input)",
    window: WINDOW_TOKENS,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    mainOutputTokens: MAIN_OUTPUT_TOKENS,
    mainWindow: WINDOW_TOKENS - MAX_OUTPUT_TOKENS + MAIN_OUTPUT_TOKENS,
    outputNote:
      "Task 7 (owner, 2026-11-24): the main agent reserves 16,384 output tokens and its model window is the input cap plus that (46,336); the input cap stays W minus 2,048 (29,952), so the pool (8,678), the kept tail, the mid-loop trigger, the job sizes and G11 are the design's. The memory worker keeps W 32,000, 2,048 by default and its workerOutput room. Why: on rule c2e39021 hy4-flash-free at thinking low spent the whole 2,048 on reasoning on hard turns and ended the task with no answer (oracle-notes 54.7%); resent at 4,096, 8,192 and 16,384, 2, 1 and 0 of the 4 capped turns still hit the cap (most reasoning 12,061). The owner kept thinking low (thinking none is not real-world use). The per-task limits stay (60,000 output tokens a task)",
    limits: { ...LIMITS },
    limitsNote: "the screen's live limits: maxToolCalls and maxTurns 60 for every arm",
    embedder: JSON.parse(JSON.stringify(LOCAL_EMBEDDER)),
    embedderNote: "mem0's embedder is the screen's: BGE-M3 on llama.cpp (Vulkan), local",
    concurrency: 6,
    ceilingInputTokens: 2_300_000_000,
    ceilingBasis:
      "owner, Task 2: 2.3B input tokens (cached included) across every usage log under the run's wire directory, for the pilot and the full run under one hash; no new job starts at or above it, jobs in flight finish",
    faults:
      "the screen's: a 429/5xx/transport answer that outlasts the patient retries waits 15 minutes inside the request and is sent again (quota waits never fail a task); a job a provider error still reaches is a fault: no row, wait 15 minutes, the session runs again from its start. Task 7 (owner, 2026-11-23: the run must survive model call failures and an internet outage): a job whose provider setup fails for any reason but a credential, model or provider error (the catalog fetch timing out, the network down) is a provider fault too, never a dropped job; a stage that ends with a job missing is a restart (exit 6, the unit restarts and resumes from the rows), never a guardrail read off missing rows; a 400 that names an upstream failure (\"Upstream request failed\") is sent again up to 3 times (5 s, 20 s, 60 s) before it reaches the run (upstreamRetryFetch), and one that still refuses reasoning_effort is sent once more without it (Task 7, 2026-11-25: muse-spark's four-times-running refusal faulted two pilot jobs and a smoke job); every provider request turns the kernel's 60 s connect timeout off (withoutConnectTimeout), because it wraps the whole injected fetch and cut every wait above at 60 s; stallGuardFetch's 300 s no-headers and idle guards stay",
    workerFaults:
      "the screen's (owner, 2026-11-21): a job with any memory-worker call that failed after every retry (meter.workerErrors), or any STM batch recorded without the model (meter.stmFallbacks), leaves no row and runs again; a job's third worker fault, or a provider's usage-limit answer, halts the run with STOP: for the owner. workerAborts are not faults",
    overflow:
      "the harness rejects a request over W's input cap as a provider would (context_overflow). That is the arm's scored outcome, as in the screen (the task fails, the row stays, meter.overflows counts it); it is not a fault, because a rerun would meet the same block and reach the third-fault stop. The pilot's live guardrail allows no task to end on an overflow (owner, 2026-11-26: rule f42e1fe0's mem0 arm met 4 overflows on one session and the kernel compacted and retried each, so all 150 tasks completed; the compaction vote counts the conversation and its summaries, not a host's context block such as mem0's). Overflows the kernel recovered are reported per arm. Task 5 finding 2: the WM arms' block is not bounded by the pool (16,217 rendered tokens offline, a worst request near 98.5% of the cap), so a WM arm can overflow where the STM arms do not",
    smokeOutcomes: ["ERR_PRISM_RUN_LIMIT", "context_overflow"],
    liveGuardrails: { ...LIVE_GUARDRAILS, amnesicFailRateMin: { ...LIVE_GUARDRAILS.amnesicFailRateMin } },
    controlNote:
      "analysis v2 (owner, 2026-11-25): the control guard reads C-stable, the C checks of every job but count-errors (score.mjs NOISY_JOBS); C and task keep every job. Analysis v3 (owner, 2026-11-26): after scores a check only at or past STM-only's first pool overflow in its session plus 10 tasks (score.mjs pressureTasksFrom); mem0 is a baseline in step 3. Analysis v4 (owner, 2026-11-27): the WM comparisons are out and step 2 records the owner's drop",
    order: [
      "pre-run: the offline guardrails G1-G11 pass with nothing pending (guardrails.mjs); the gate approves this hash",
      "smoke: memory-off-llm on the smallest pilot session, alone; no fault, no task failed outside the arm's outcomes, and a projected total within the ceiling; a miss stops the run. Provider errors the retries absorbed (a stream cut mid-answer and sent again) are reported, not a miss (owner, 2026-11-25: rule aeb684e0's smoke met one such cut at exchange 375 of the main model, and the strict rule would have stopped the run on a task that passed)",
      "calibration: amnesic and oracle-notes on the pilot sessions; oracle-notes passes >= 60% of tasks and amnesic fails >= 70% of D2 and D2R and >= 60% of D4 (owner, 2026-11-25: amnesic failed 70.4% then 63.0% of D4, the same 7 of 27 ship-day checks passing without memory both times), or the run stops",
      "carry: rule c64c5b97's rows for this rule's arms on the pilot sessions (see carry); the stages below skip every job that has a row",
      "pilot: the decision arms on the pilot sessions; then live G11 (at least half of a session's after dependents sit at or past STM-only's first overflow plus 10 tasks, in >= 2 of 3 sessions) and no task ended on an overflow, or the run stops (Task 7)",
      "the rest (Task 8, on the owner's word): the decision arms on the other 9 dev sessions; the pilot's rows count. The dev sessions decide the configuration (step 1: the reference and the eviction default); the claims against memory-off-llm and mem0 are read on heldout-a under a later rule (the reference, memory-off-llm and mem0)",
    ],
    checkins: "every 30 minutes and after every job: rows done, input tokens spent, projected total",
    instrumentation:
      "each memory-system row carries, per task, block tokens (rendered and description), active STM tokens, fullFold, records left out by relevance and how many were durable or user statements, Rehearsal drops, WM items, tombstones and passes; per dependent, whether its sources' records were in the block (ids only)",
    analysis: JSON.parse(JSON.stringify(ANALYSIS_LONG)),
    decision: JSON.parse(JSON.stringify(LONG_DECISION)),
  };
}

export const SESSION_BENCH_LONG_RULE = Object.freeze(buildLongRule());

/** The dev run that fixed the held-out rule's reference (plan 218.5 Task 8; its verdict's step 1). */
export const HELDOUT_DEV_RULE = "bf61d430da8c2f9ee264bfa94abf05a68ff627c2ba9be5e1421dd0672cf517bf";
/** The reference the dev run's step 1 chose: the arm the held-out run reads against the baselines. */
export const HELDOUT_REFERENCE = "STM-only";
export const heldoutIds = (partitions = file) => partitionIds(partitions, "heldout-a");
export const heldoutPilotIds = (partitions = file) => Object.values(partitions.abilities["heldout-a"]).map((list) => list[0]);

/**
 * The held-out claims (plan 218.5 Task 8; owner, 2026-11-26 and 2026-11-27: "I do want to establish STM efficacy against
 * other memory systems"). The dev rule's every pin, run once on heldout-a: the reference, memory-off-llm and mem0, the
 * calibration arms on the first heldout-a session of each family, and the same stages and live guardrails. The verdict
 * reads step 3 only; step 1 is the dev run's. heldout-b stays unread.
 */
export function buildHeldoutRule({ reference = HELDOUT_REFERENCE, devRule = HELDOUT_DEV_RULE } = {}) {
  const base = buildLongRule();
  const arms = [reference, "memory-off-llm", "mem0"];
  const keep = [...arms, ...base.calibration.arms];
  const { carry: _carry, retiredArms: _retired, ...rest } = base;
  return {
    ...rest,
    plan: "218.5 Task 8 (the held-out claims)",
    gateSection: "sessionBenchLongHeldout",
    evidence: {
      pilot: "docs/_evidence/memory-bench/218.5/session-bench-long-heldout-pilot.json",
      run: "docs/_evidence/memory-bench/218.5/session-bench-long-heldout.json",
    },
    partition: "heldout-a",
    sessions: heldoutIds(),
    pilotSessions: heldoutPilotIds(),
    selection:
      "every heldout-a session (12: 4 per family), 150 tasks each, read once for the claims; the configuration is the dev run's (rule " +
      devRule.slice(0, 8) +
      "); heldout-b stays unread. The pilot sessions are the first heldout-a session of each family in the label-blind order",
    arms,
    decisionArms: arms,
    armsNote: `the dev run's step 1 reference (${reference}) against memory-off-llm (LLM compaction, the strongest of three compaction prompts in plan 218.3) and mem0; every arm's config is the dev rule's (configHashes)`,
    calibration: {
      arms: [...base.calibration.arms],
      sessions: heldoutPilotIds(),
      text: "amnesic (the floor) and oracle-notes (the ceiling) on the 3 heldout-a pilot sessions: the held-out sessions are checked as the dev ones were",
    },
    configHashes: Object.fromEntries(keep.map((arm) => [arm, base.configHashes[arm]])),
    pressureArm: reference,
    heldout: {
      devRule,
      reference,
      text: "read once: the claims against memory-off-llm and mem0 are this run's step 3 (Holm over the two baselines; beats = after lower bound > 0 and C-stable lower bound > -5 points). No arm, rule or analysis changes after the first heldout-a row",
    },
    order: [
      "pre-run: the offline guardrails G1-G11 pass with nothing pending (guardrails.mjs); the gate's sessionBenchLongHeldout approves this hash",
      ...base.order.filter((step) => /^(smoke|calibration|pilot):/.test(step)),
      "the rest: the three arms on the other 9 heldout-a sessions; then the report and step 3, once",
    ],
    decision: { ...base.decision, reference: { ...base.decision.reference, base: reference, candidate: null } },
  };
}
export const SESSION_BENCH_LONG_HELDOUT_RULE = Object.freeze(buildHeldoutRule());
export const longRuleHash = (rule = SESSION_BENCH_LONG_RULE) => stableHash(rule);

/** The gate must approve exactly this rule on the owner's word; a changed rule is a refusal, not a re-approval. */
export function assertLongGate(gate, rule = SESSION_BENCH_LONG_RULE) {
  const section = gate?.[rule.gateSection];
  if (!section) throw new Error(`SessionBenchLongLive: the gate record has no ${rule.gateSection} section`);
  if (
    section.approved !== true ||
    section.approvedBy !== "owner" ||
    typeof section.text !== "string" ||
    !section.text.trim() ||
    typeof section.approvedAt !== "string" ||
    !section.approvedAt
  )
    throw new Error(`SessionBenchLongLive: ${rule.gateSection} is not approved on the owner's word`);
  if (section.ruleHash !== longRuleHash(rule) || stableHash(section.rule) !== longRuleHash(rule))
    throw new Error("SessionBenchLongLive: the rule differs from the approved one (its hash is not the gate's)");
  const allowed = rule.partition === "heldout-a" ? heldoutIds() : devIds();
  for (const id of [...rule.sessions, ...rule.pilotSessions])
    if (!allowed.includes(id)) throw new Error(`SessionBenchLongLive: ${id} is not a ${rule.partition} session (G2)`);
  return section;
}

/** `--write-gate`: the rule and its hash in the gate record, unapproved; every other section stays as it is. */
export function writeGate(path = LONG_GATE_FILE, rule = SESSION_BENCH_LONG_RULE) {
  const gate = JSON.parse(readFileSync(path, "utf8"));
  gate[rule.gateSection] = {
    benchmark: { ...rule.benchmark },
    ruleHash: longRuleHash(rule),
    rule,
    approved: false,
    approvedBy: "",
    approvedAt: "",
    text: "",
    pending:
      rule.partition === "heldout-a"
        ? "the owner's word on this hash (plan 218.5 Task 8): the held-out claims on heldout-a, read once"
        : "the owner's word on this hash (plan 218.5 Task 8): the reduced run without the WM arms (owner, 2026-11-27), carrying rule c64c5b97's pilot rows",
  };
  writeFileSync(path, `${JSON.stringify(gate, null, 2)}\n`);
  return gate[rule.gateSection];
}

// --- rows ------------------------------------------------------------------------------------------------------------

export const liveRoot = (rule = SESSION_BENCH_LONG_RULE, env = process.env) =>
  join(env.PRISM_CACHE_DIR ?? join(homedir(), ".cache/prism"), "session-bench-long", "live", longRuleHash(rule).slice(0, 16));
const safe = (arm) => arm.replace(/[^A-Za-z0-9._-]/g, "_");
const rowFile = (root, arm, session) => join(root, "rows", safe(arm), `${session}.json`);
const progressFile = (root, arm, session) => join(root, "progress", safe(arm), `${session}.json`);
const ledgerFile = (root, arm, session) => join(root, "ledgers", safe(arm), `${session}.ledger.json`);

const ROW_FIELDS = [
  "arm",
  "session",
  "checks",
  "tasks",
  "status",
  "meter",
  "configHash",
  "instrumentation",
  "wallMs",
  "quotaWaitMs",
  "quotaWaits",
  "finishedAt",
];
const CHECK_FIELDS = ["session", "task", "check", "class", "dep", "bucket", "job", "pass"];
const MAX_ROW_STRING = 64;
const strings = (value, out = []) => {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) strings([key, item], out);
  return out;
};
/** A row holds ids, counts and hashes only: known fields, and no string longer than an id anywhere in it. */
export function assertLongRowHoldsNoText(row) {
  for (const key of Object.keys(row))
    if (!ROW_FIELDS.includes(key)) throw new Error(`SessionBenchLongLive: row field ${key} is not allowed`);
  for (const check of row.checks)
    for (const key of Object.keys(check)) if (!CHECK_FIELDS.includes(key)) throw new Error(`SessionBenchLongLive: check field ${key}`);
  for (const text of strings(row))
    if (text.length > MAX_ROW_STRING) throw new Error("SessionBenchLongLive: a row holds a string longer than an id (text?)");
  return row;
}
export function readLongRows(root) {
  const dir = join(root, "rows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => assertLongRowHoldsNoText(JSON.parse(readFileSync(join(dir, entry), "utf8"))));
}

/**
 * Copies the carried rule's rows (and ledgers) for `rule.carry`'s arms and sessions into `root`, each only when its
 * configHash is the rule's for its arm and `root` has no row for it yet. Returns `{ copied, skipped }` (ids only).
 */
export function seedCarriedRows(rule, root) {
  const out = { copied: [], skipped: [] };
  if (!rule.carry) return out;
  const from = join(dirname(root), rule.carry.fromRule.slice(0, 16));
  for (const arm of rule.carry.arms)
    for (const session of rule.carry.sessions) {
      const src = rowFile(from, arm, session);
      const dest = rowFile(root, arm, session);
      if (existsSync(dest) || !existsSync(src)) continue;
      const row = assertLongRowHoldsNoText(JSON.parse(readFileSync(src, "utf8")));
      if (row.arm !== arm || row.session !== session || row.configHash !== rule.configHashes[arm]) {
        out.skipped.push(`${arm}:${session}`);
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(src, dest);
      const ledger = ledgerFile(from, arm, session);
      if (existsSync(ledger)) {
        mkdirSync(dirname(ledgerFile(root, arm, session)), { recursive: true, mode: 0o700 });
        copyFileSync(ledger, ledgerFile(root, arm, session));
      }
      out.copied.push(`${arm}:${session}`);
    }
  return out;
}

/**
 * Why the smoke job stops the run, or `undefined` (Task 7, owner 2026-11-25). A task that failed outside the arm's
 * outcomes is a miss; a provider error the retries absorbed (the task went on and passed or failed on its own) is not,
 * so the strict rule's count of every error chunk no longer stops a run on a stream the kernel sent again.
 */
export function smokeFailure(row) {
  const faulted = faultedTasks(row.status);
  return faulted.length ? `${faulted.length} faulted tasks, ${row.meter.providerErrors} provider errors` : undefined;
}

/** A gateway 400 that names a fault upstream of it, not the request it was sent (OpenCode Go, 2026-11-23). */
export const UPSTREAM_FAILED_400 = /Upstream request failed/i;
/**
 * Task 7 (owner, 2026-11-23: the run must survive model call failures). The pilot's first job met one OpenCode Go 400
 * "Upstream request failed: [invalid_request_error] reasoning_effort ..." in 32 worker calls, on a request whose twins
 * passed (12 of 12 probes at the same effort, 7 of 7 at 2K-64K output caps and long inputs). `benchmarkFetch` hands any
 * invalid_request 400 back at once, so one such answer made the whole job a worker fault. Here a 400 that names an
 * upstream failure is sent again up to `retries` times (5 s, 20 s, 60 s), then handed on as it came; a 400 the gateway
 * raises itself (no upstream named) is handed on at once. A request that is truly invalid fails the same way 4 times.
 */
export function upstreamRetryFetch(
  inner,
  { delaysMs = [5_000, 20_000, 60_000], log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      const response = await inner(input, init);
      if (response.status !== 400 || init?.signal?.aborted) return response;
      const text = await response
        .clone()
        .text()
        .catch(() => "");
      if (!UPSTREAM_FAILED_400.test(text)) return response;
      if (attempt >= delaysMs.length) {
        // Task 7 (2026-11-25): muse-spark refused `reasoning_effort` four times running on some worker calls (two
        // faults in rule eb3b5269's pilot, one in f5b64d49's smoke). After the resends, the call goes once more without
        // the parameter (the model's default reasoning), and the log names it.
        const body = REASONING_UNSUPPORTED_400.test(text) ? withoutReasoningEffort(init?.body) : undefined;
        if (!body) return response;
        await response.body?.cancel();
        log("provider refused reasoning_effort after every resend; sending once more without it");
        return inner(input, { ...init, body });
      }
      await response.body?.cancel();
      log(`provider answered 400 (an upstream failure); sending again in ${delaysMs[attempt] / 1000} s`);
      await sleep(delaysMs[attempt]);
    }
  };
}

/** The upstream 400 that names `reasoning_effort` as unsupported (OpenCode Go, muse-spark). */
export const REASONING_UNSUPPORTED_400 = /reasoning_effort[^"]*not supported/i;
/** A JSON request body without `reasoning_effort`, or `undefined` when the body is not JSON or carries none. */
function withoutReasoningEffort(body) {
  if (typeof body !== "string") return undefined;
  try {
    const json = JSON.parse(body);
    if (!json || typeof json !== "object" || !("reasoning_effort" in json)) return undefined;
    delete json.reasoning_effort;
    return JSON.stringify(json);
  } catch {
    return undefined;
  }
}

/**
 * Task 7 (owner, 2026-11-23: the run must survive an internet outage). The kernel's provider transport (Phase 19) gives
 * every request a 60 s connect timeout around the whole injected fetch, so the harness's waits inside it (the patient
 * retries, `quotaWaitFetch`'s 15-minute outage and quota waits, `upstreamRetryFetch`) were cut at 60 s: the pilot's
 * smoke job lost 4 worker calls that way, and an outage would have become worker faults and a STOP. Every provider
 * request here turns the kernel's connect timeout off; `stallGuardFetch` keeps a 300 s no-headers guard inside the
 * waits (retried as a transport error) and its 300 s idle guard, and the kernel's idle timeout stays.
 */
export function withoutConnectTimeout(providers) {
  return providers.map((provider) => ({
    ...provider,
    generate: (input) =>
      provider.generate({ ...input, options: { ...input.options, timeouts: { ...input.options?.timeouts, connectMs: null } } }),
  }));
}

/** One (arm, session) on the live models: progress after each task, the ledger in the run root, a row at the end. */
export async function runLongLiveJob({ root, rule, arm, sessionId, embedder, log }) {
  const { liveProviders, refOf } = await import("../run.mjs");
  const ref = refOf(rule.model);
  const workerRef = refOf(rule.worker);
  const clock = { waits: 0, waitMs: 0 };
  const wire = join(root, "wire", safe(arm), sessionId);
  mkdirSync(wire, { recursive: true, mode: 0o700 });
  let live;
  try {
    live = await liveProviders([ref, workerRef], wire, {
      maxOutputTokens: rule.maxOutputTokens,
      patient: true,
      wrapFetch: (base) =>
        quotaWaitFetch(
          stallGuardFetch(serialToolCallsFetch(upstreamRetryFetch(base, { log: (line) => log(`${arm} ${sessionId}: ${line}`) }))),
          {
            clock,
            log: (line) => log(`${arm} ${sessionId}: ${line}`),
          },
        ),
    });
  } catch (error) {
    // A setup error (credential, model, provider) fails the same way again. Anything else at setup (the catalog fetch
    // timing out or the network down) is a provider fault: no row, wait 15 minutes, start the job again, never dropped.
    if (/^MemoryBench/.test(error?.message ?? "")) throw new SessionBenchStop(`${arm} ${sessionId}: ${error.message}`);
    throw new SessionBenchProviderFault(
      `${arm} ${sessionId}: provider setup failed (${error?.name ?? "Error"}: ${error?.message ?? error})`,
    );
  }
  const providers = withoutConnectTimeout(live.providers);
  const session = createSession(sessionId);
  const started = performance.now();
  let result;
  try {
    result = await runLongArmSession({
      session,
      arm,
      providers: () => providers,
      model: live.models.get(rule.model),
      workerModel: rule.worker,
      workerSpec: live.models.get(rule.worker),
      window: rule.window,
      mainOutputTokens: rule.mainOutputTokens,
      temperature: rule.sampling.temperature,
      thinkingLevel: rule.sampling.thinkingLevel,
      limits: rule.limits,
      embedder,
      parallelToolCalls: rule.sampling.parallelToolCalls,
      toolCallsPerTurn: rule.sampling.toolCallsPerTurn,
      workerReasoningEffort: rule.sampling.workerReasoningEffort,
      workerOutput: rule.sampling.workerOutput,
      onTask: ({ task, of, status, meter, pressure }) => {
        const path = progressFile(root, arm, sessionId);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(
          path,
          `${JSON.stringify({ arm, session: sessionId, task, of, status, meter, pressure, quotaWaitMs: clock.waitMs })}\n`,
        );
      },
      inspect: MEMORY_SYSTEM_ARMS.includes(arm)
        ? async ({ store, sessionIds }) => {
            const path = ledgerFile(root, arm, sessionId);
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            const stored = {};
            for (const id of sessionIds) stored[id] = await store.list(id);
            writeFileSync(path, JSON.stringify(stored));
            chmodSync(path, 0o600);
          }
        : undefined,
    });
  } finally {
    for (const { proxy } of live.proxies) {
      let timer;
      const drained = await Promise.race([
        proxy.drain().then(() => true),
        new Promise((done) => {
          timer = setTimeout(() => done(false), 60_000);
        }),
      ]);
      clearTimeout(timer);
      if (!drained) log(`${arm} ${sessionId}: the wire proxy did not drain in 60 s; usage of that exchange is unlogged`);
      proxy.stop();
    }
  }
  if (clock.usageLimit) throw new SessionBenchStop(`${arm} ${sessionId}: a provider answered ${clock.usageLimit} with a usage limit`);
  if (result.configHash !== rule.configHashes[arm])
    throw new SessionBenchStop(`${arm} ${sessionId}: the run's config hash is not the rule's (G6)`);
  const worker = workerFailure(result.meter);
  if (worker) throw new SessionBenchWorkerFault(`${arm} ${sessionId}: ${worker}`);
  const faulted = faultedTasks(result.status);
  if (faulted.length)
    throw new SessionBenchProviderFault(
      `${arm} ${sessionId}: ${result.meter.providerErrors} provider errors, ${faulted.length} tasks failed outside the arm's outcomes (${[...new Set(faulted.map((row) => row.code ?? row.status))].join(", ")})`,
    );
  if (clock.waitMs > 0 && Object.values(result.status).some((row) => row.code === "ERR_PRISM_RUN_LIMIT"))
    throw new SessionBenchProviderFault(`${arm} ${sessionId}: a run limit after quota waits`);
  const row = assertLongRowHoldsNoText({
    arm,
    session: sessionId,
    checks: result.checks,
    tasks: result.tasks,
    status: result.status,
    meter: result.meter,
    configHash: result.configHash,
    instrumentation: result.instrumentation,
    wallMs: Math.round(performance.now() - started - clock.waitMs),
    quotaWaitMs: clock.waitMs,
    quotaWaits: clock.waits,
    finishedAt: new Date().toISOString(),
  });
  const path = rowFile(root, arm, sessionId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(row)}\n`);
  return row;
}

// --- report ----------------------------------------------------------------------------------------------------------

const inputOf = (meter) => meter.main.inputTokens + meter.workers.inputTokens + meter.embeddings.inputTokens;

/** The jobs of a stage set: `{ arm, session }` for the rule's arms on `sessions`, plus the calibration arms. */
export function longJobs(rule, { pilot = false } = {}) {
  const sessions = pilot ? rule.pilotSessions : rule.sessions;
  return [
    ...rule.calibration.arms.flatMap((arm) => rule.calibration.sessions.map((session) => ({ arm, session }))),
    ...rule.arms.flatMap((arm) => sessions.map((session) => ({ arm, session }))),
  ];
}

/** Spend so far and the projected total over the stage's jobs (an arm with no row is projected at the arms' mean). */
export function longProjection(rows, rule = SESSION_BENCH_LONG_RULE, { pilot = false, spentInput } = {}) {
  const jobs = longJobs(rule, { pilot });
  const perArm = {};
  for (const row of rows) (perArm[row.arm] ??= []).push(inputOf(row.meter));
  const all = rows.filter((row) => !LONG_CALIBRATION_ARMS.includes(row.arm)).map((row) => inputOf(row.meter));
  const fallback = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 0;
  let projected = 0;
  for (const { arm, session } of jobs) {
    const row = rows.find((r) => r.arm === arm && r.session === session);
    const own = perArm[arm] ?? [];
    projected += row ? inputOf(row.meter) : own.length ? own.reduce((a, b) => a + b, 0) / own.length : fallback;
  }
  return {
    rows: rows.filter((row) => jobs.some((job) => job.arm === row.arm && job.session === row.session)).length,
    of: jobs.length,
    spentInputTokens: spentInput ?? rows.reduce((sum, row) => sum + inputOf(row.meter), 0),
    projectedInputTokens: Math.round(projected),
    ceilingInputTokens: rule.ceilingInputTokens,
  };
}

/** Each arm's blind units from rows (G7: the scorer never sees the arm). */
export function unitsFromLongRows(rows, { pressureTasks } = {}) {
  const byArm = {};
  for (const row of rows) {
    const own = (byArm[row.arm] ??= { checks: [], tasks: [] });
    own.checks.push(...row.checks);
    own.tasks.push(...row.tasks);
  }
  return Object.fromEntries(Object.entries(byArm).map(([arm, own]) => [arm, longUnits(own, { pressureTasks }).units]));
}

/**
 * The evidence report over `rows` on `sessions`: the descriptive report (`run.mjs` `longReport`), every pre-registered
 * comparison (G8), the live guardrails over the pilot sessions, and the verdict.
 */
export function longLiveReport(rows, rule = SESSION_BENCH_LONG_RULE, { pilot = false, root, approval } = {}) {
  const sessions = pilot ? rule.pilotSessions : rule.sessions;
  const allArms = [...rule.arms, ...rule.calibration.arms];
  const kept = rows.filter(
    (row) => allArms.includes(row.arm) && (sessions.includes(row.session) || rule.calibration.sessions.includes(row.session)),
  );
  const arms = allArms.filter((arm) => kept.some((row) => row.arm === arm));
  const ids = [...new Set([...sessions, ...rule.calibration.sessions])].filter((id) => kept.some((row) => row.session === id));
  const byArm = Object.fromEntries(arms.map((arm) => [arm, emptyArmTotals()]));
  const instrumentation = Object.fromEntries(arms.map((arm) => [arm, []]));
  for (const id of ids)
    for (const arm of arms) {
      const row = kept.find((r) => r.arm === arm && r.session === id);
      if (!row) continue;
      accumulateArm(byArm[arm], id, row);
      if (row.instrumentation) instrumentation[arm].push([id, row.instrumentation]);
    }
  const shared = liveShared(rule);
  const configs = arms.map((arm) => longArmConfig(arm, shared));
  const report = longReport({
    mode: pilot ? "live-pilot" : "live",
    file,
    window: rule.window,
    arms,
    configs,
    sharedHash: assertLongEqualTreatment(configs),
    ids,
    byArm,
    instrumentation,
    wallMs: kept.reduce((sum, row) => sum + row.wallMs, 0),
    extra: {
      plan: rule.plan,
      model: rule.model,
      worker: rule.worker,
      ruleHash: longRuleHash(rule),
      ...(approval ? { approvedAt: approval.approvedAt } : {}),
      ...(rule.carry ? { carriedFrom: rule.carry.fromRule } : {}),
      rows: kept.length,
      complete: longJobs(rule, { pilot }).every((job) => kept.some((row) => row.arm === job.arm && row.session === job.session)),
      firstAfterTask: Object.fromEntries(ids.map((id) => [id, firstAfterTask(createSession(id, { verify: false }))])),
      afterTasks: Object.fromEntries(ids.map((id) => [id, afterTasks(createSession(id, { verify: false }))])),
      quotaWaitMs: kept.reduce((sum, row) => sum + row.quotaWaitMs, 0),
      ...(root ? { wireUsage: wireUsage(join(root, "wire")) } : {}),
    },
  });
  // The live guardrails read the pilot sessions only (the calibration arms ran nowhere else).
  const pilotRows = kept.filter((row) => rule.pilotSessions.includes(row.session));
  const pilotReport = pilotRows.length && pilot ? report : pilotRows.length ? longLiveReport(pilotRows, rule, { pilot: true }) : null;
  report.liveGuardrails = pilotReport
    ? liveLongGuardrails({ ...pilotReport, sessions: rule.pilotSessions }, rule.liveGuardrails)
    : { complete: false, pass: false, rows: [] };
  // The analysis and the verdict read the decision arms on the sessions every one of them finished.
  const runRows = kept.filter((row) => rule.arms.includes(row.arm));
  // Analysis v3: `after` reads only the checks past STM-only's measured overflow in each session.
  report.pressureTasks = pressureTasksFrom(report.pressure?.[rule.pressureArm ?? PRESSURE_ARM] ?? {});
  const units = unitsFromLongRows(runRows, { pressureTasks: report.pressureTasks });
  report.comparisons = ANALYSIS_LONG.comparisons.map((pair) => compareLong(units, pair));
  report.verdict = longVerdict({
    units,
    costPerPassedTask: Object.fromEntries(rule.arms.map((arm) => [arm, report.cost[arm]?.wholeRunTokensPerPassedTask ?? null])),
  });
  return report;
}

// --- the run ---------------------------------------------------------------------------------------------------------

const defaultLog = (line) => process.stderr.write(`[${new Date().toISOString()}] ${line}\n`);

/** The stages' pending jobs (smoke, calibration, pilot, rest), from the rows already written. */
export function longStages(rule, done) {
  const pending = (arm, ids) => ids.filter((id) => !done.has(`${arm}:${id}`)).map((session) => ({ arm, session }));
  const sizes = Object.fromEntries(rule.pilotSessions.map((id) => [id, sessionSizes(createSession(id)).total]));
  const smallest = [...rule.pilotSessions].sort((a, b) => sizes[a] - sizes[b])[0];
  const rest = rule.sessions.filter((id) => !rule.pilotSessions.includes(id));
  return {
    smoke: pending("memory-off-llm", [smallest]),
    smokeSession: smallest,
    calibration: rule.calibration.arms.flatMap((arm) => pending(arm, rule.calibration.sessions)),
    pilot: rule.arms.flatMap((arm) => pending(arm, rule.pilotSessions)),
    rest: rule.arms.flatMap((arm) => pending(arm, rest)),
  };
}

export async function runLongLive({ rule = SESSION_BENCH_LONG_RULE, pilot = false, log = defaultLog } = {}) {
  const approval = assertLongGate(JSON.parse(readFileSync(LONG_GATE_FILE, "utf8")), rule);
  const { checkLongGuardrails } = await import("./guardrails.mjs");
  const pre = await checkLongGuardrails({ probe: true, pressure: true, jobs: 6 });
  if (!pre.pass || pre.pending.length)
    throw new SessionBenchStop(
      `a pre-run guardrail failed or is pending (${pre.pending.join(", ") || "see guardrails.mjs"}); no arm may run`,
    );
  if (rule.arms.includes("mem0") && !mem0Status().installed) throw new SessionBenchStop(`Mem0: ${mem0Status().reason}`);
  const { loadEnv } = await import("../run.mjs");
  loadEnv();
  let embedder;
  if (rule.arms.includes("mem0")) {
    const status = localEmbedderStatus();
    if (!status.installed) throw new SessionBenchStop(`local embedder: ${status.reason}`);
    embedder = await localEmbedder();
  }
  const root = liveRoot(rule);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const carried = seedCarriedRows(rule, root);
  if (carried.copied.length || carried.skipped.length)
    log(
      `carried from ${rule.carry.fromRule.slice(0, 8)}: ${carried.copied.length} rows; refused (config differs): ${carried.skipped.join(", ") || "none"}`,
    );
  const checkin = () => {
    const p = longProjection(readLongRows(root), rule, { pilot, spentInput: wireUsage(join(root, "wire")).inputTokens });
    log(
      `check-in: ${p.rows}/${p.of} rows; ${(p.spentInputTokens / 1e6).toFixed(1)}M input spent; projected ${(p.projectedInputTokens / 1e6).toFixed(1)}M of the ${(p.ceilingInputTokens / 1e6).toFixed(0)}M ceiling`,
    );
    return p;
  };
  const timer = setInterval(checkin, 30 * 60_000);
  const pausePoint = () => {
    const reason = haltReason(root);
    if (reason) throw new SessionBenchStop(reason);
    if (isPaused(root)) throw new SessionBenchPaused(`paused at ${readLongRows(root).length} rows`);
  };
  const workerFaults = new Map();
  const halt = (reason) => {
    writeFileSync(pauseFile(root), `${new Date().toISOString()} STOP: ${reason}\n`);
    log(`STOP: ${reason}`);
    throw new Error("SessionBenchPaused");
  };
  const jobs = (list) =>
    list.map(({ arm, session }) => async () => {
      if (isPaused(root)) throw new Error("SessionBenchPaused");
      if (wireUsage(join(root, "wire")).inputTokens >= rule.ceilingInputTokens) throw new Error("SessionBenchTokenCeiling");
      log(`start ${arm} ${session}`);
      let row;
      try {
        row = await runLongLiveJob({ root, rule, arm, sessionId: session, embedder, log });
      } catch (error) {
        if (error instanceof SessionBenchStop) halt(error.message);
        if (error instanceof SessionBenchWorkerFault) {
          const faults = (workerFaults.get(`${arm}:${session}`) ?? 0) + 1;
          workerFaults.set(`${arm}:${session}`, faults);
          if (faults >= WORKER_FAULT_LIMIT) halt(`${error.message}; the memory worker failed this job ${faults} times`);
        }
        throw error;
      }
      const summary = row.instrumentation?.summary;
      log(
        `done ${arm} ${session}: ${row.checks.filter((c) => c.pass).length}/${row.checks.length} checks, ${(inputOf(row.meter) / 1e6).toFixed(2)}M input, ${row.meter.overflows} overflows, ${Math.round(row.wallMs / 60_000)} min${summary ? `; first overflow ${summary.firstOverflowTask}; first WM pass ${summary.firstWmPassTask}` : ""}`,
      );
      checkin();
    });
  const options = {
    isFault: (error) => error instanceof SessionBenchProviderFault,
    isCeiling: (error) => ["SessionBenchTokenCeiling", "SessionBenchPaused"].includes(error?.message),
  };
  const done = () => new Set(readLongRows(root).map((row) => `${row.arm}:${row.session}`));
  try {
    let stages = longStages(rule, done());
    await pool(jobs(stages.smoke), 1, log, options);
    pausePoint();
    const smoke = readLongRows(root).find((row) => row.arm === "memory-off-llm" && row.session === stages.smokeSession);
    if (!smoke) throw new SessionBenchIncomplete("the smoke job left no row");
    const smokeMiss = smokeFailure(smoke);
    if (smokeMiss) throw new SessionBenchStop(`smoke: ${smokeMiss}`);
    if (smoke.meter.providerErrors) log(`smoke: ${smoke.meter.providerErrors} provider errors absorbed by the retries (reported)`);
    if (checkin().projectedInputTokens > rule.ceilingInputTokens)
      throw new SessionBenchStop("smoke: the projected total exceeds the ceiling");
    stages = longStages(rule, done());
    await pool(jobs(stages.calibration), rule.concurrency, log, options);
    pausePoint();
    // A calibration job that left no row is a restart, never a guardrail miss read off missing rows.
    if (longStages(rule, done()).calibration.length) throw new SessionBenchIncomplete("a calibration job left no row");
    const calibration = longLiveReport(readLongRows(root), rule, { pilot: true }).liveGuardrails;
    const early = calibration.rows.filter((row) => row.id === "oracle-notes-solvable" || row.id.startsWith("amnesic-fails-"));
    if (early.some((row) => !row.pass)) throw new SessionBenchStop(`a calibration guardrail missed: ${JSON.stringify(early)}`);
    log(`calibration holds: ${JSON.stringify(early)}`);
    stages = longStages(rule, done());
    await pool(jobs(stages.pilot), rule.concurrency, log, options);
    pausePoint();
    const guardrails = longLiveReport(readLongRows(root), rule, { pilot: true }).liveGuardrails;
    if (!guardrails.complete) throw new SessionBenchIncomplete("the pilot did not finish; re-run --live to resume");
    if (!guardrails.pass) throw new SessionBenchStop(`a pilot guardrail missed: ${JSON.stringify(guardrails.rows)}`);
    log(`pilot guardrails hold: ${JSON.stringify(guardrails.rows)}`);
    if (!pilot) {
      stages = longStages(rule, done());
      await pool(jobs(stages.rest), rule.concurrency, log, options);
      pausePoint();
    }
  } finally {
    clearInterval(timer);
    await embedder?.stop?.();
  }
  return writeLongEvidence({ rule, root, approval, pilot, log });
}

export function writeLongEvidence({
  rule = SESSION_BENCH_LONG_RULE,
  root = liveRoot(rule),
  approval,
  pilot = false,
  log = defaultLog,
} = {}) {
  const report = longLiveReport(readLongRows(root), rule, { pilot, root, approval });
  writeFileSync(
    join(REPO, pilot ? rule.evidence.pilot : rule.evidence.run),
    `${JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  log(
    `evidence: ${report.rows} rows; complete ${report.complete}; guardrails ${report.liveGuardrails.pass ? "hold" : "miss"}; verdict ${JSON.stringify(report.verdict.summary)}`,
  );
  return report;
}

export async function main(argv, { rule = SESSION_BENCH_LONG_RULE } = {}) {
  const pilot = argv.includes("--pilot");
  const root = liveRoot(rule);
  if (argv.includes("--status")) {
    console.log(
      JSON.stringify(longProjection(readLongRows(root), rule, { pilot, spentInput: wireUsage(join(root, "wire")).inputTokens }), null, 2),
    );
    return;
  }
  if (argv.includes("--report")) {
    writeLongEvidence({ rule, pilot });
    return;
  }
  if (argv.includes("--pause")) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(pauseFile(root), `${new Date().toISOString()}\n`);
    console.log("paused: no new job starts; jobs in flight finish and checkpoint. Resume: --resume, then --live again.");
    return;
  }
  if (argv.includes("--resume")) {
    if (isPaused(root)) unlinkSync(pauseFile(root));
    console.log("pause cleared; start the run again with --live (it resumes from the rows)");
    return;
  }
  process.on("exit", (code) => defaultLog(`exit ${code}`));
  process.on("uncaughtException", (error) => {
    defaultLog(`uncaughtException: ${error?.stack ?? error}`);
    process.exit(4);
  });
  process.on("unhandledRejection", (error) => defaultLog(`unhandledRejection: ${error?.stack ?? error}`));
  if (isPaused(root)) {
    defaultLog("the run is paused (PAUSE file); clear it with --resume first");
    process.exit(5);
  }
  try {
    const report = await runLongLive({ rule, pilot });
    if (!report.complete && wireUsage(join(root, "wire")).inputTokens < rule.ceilingInputTokens && !isPaused(root)) {
      defaultLog(`INCOMPLETE: ${report.rows} rows; exit 6 so the unit restarts and resumes`);
      process.exit(6);
    }
  } catch (error) {
    if (error instanceof SessionBenchPaused) {
      defaultLog(`PAUSED: ${error.message}; resume with --resume, then --live`);
      return;
    }
    if (error instanceof SessionBenchIncomplete) {
      if (wireUsage(join(root, "wire")).inputTokens < rule.ceilingInputTokens && !isPaused(root)) {
        defaultLog(`INCOMPLETE: ${error.message}; exit 6 so the unit restarts and resumes`);
        process.exit(6);
      }
      defaultLog(`STOP at the ceiling or a pause: ${error.message}`);
      writeLongEvidence({ rule, pilot });
      process.exit(3);
    }
    if (error instanceof SessionBenchStop) {
      defaultLog(`STOP: ${error.message}`);
      writeLongEvidence({ rule, pilot });
      process.exit(3);
    }
    throw error;
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const selected = argv.includes("--heldout") ? SESSION_BENCH_LONG_HELDOUT_RULE : SESSION_BENCH_LONG_RULE;
  if (argv.includes("--rule")) console.log(JSON.stringify({ ruleHash: longRuleHash(selected), rule: selected }, null, 2));
  else if (argv.includes("--write-gate")) {
    const section = writeGate(LONG_GATE_FILE, selected);
    console.log(`wrote ${selected.gateSection} (unapproved): ruleHash ${section.ruleHash}`);
  } else if (
    argv.includes("--live") ||
    argv.includes("--status") ||
    argv.includes("--report") ||
    argv.includes("--pause") ||
    argv.includes("--resume")
  )
    await main(argv, { rule: selected });
  else {
    console.error("live.mjs: [--heldout] --rule | --write-gate | --live [--pilot] | --status | --report [--pilot] | --pause | --resume");
    process.exit(2);
  }
}
