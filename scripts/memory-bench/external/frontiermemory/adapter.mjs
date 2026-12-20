/**
 * Plan 220.1 Task 11: Prism as FrontierMemory's memory system and task agent.
 *
 * FrontierMemory (Letta, `letta-ai/frontiermemory`) has two stages: a memory agent reads a corpus of past agent
 * trajectories (each ending with the requester's verdict) and writes memory; a fresh task agent then attempts the 15
 * target tasks with that memory, each graded by the task's own verifier (strict pass = reward 1). Upstream's memory is a
 * folder; a harness may load memory natively instead (`run-tasks` takes any `module:Class`). Here every arm learns and
 * loads its own way, on the same corpus and the same tasks:
 *
 * 1. Learn: one session per trajectory on one shared store. The trajectory is rendered to role-tagged lines
 *    (`renderTrajectory`) and replayed as user messages of at most ~3,000 tokens; the agent acknowledges each (the
 *    AMA-Bench ingest protocol). A Rehearsal arm ends the episode before the dispose. Mem0 adds each exchange through its
 *    package. Memory off learns nothing (the stage is skipped).
 * 2. Tasks: Harbor runs each trial (`run.mjs`); the seam (`prism_harbor_agent.py`) hands the trial to this process over
 *    a Unix socket. A fresh agent on a copy of the post-learn store gets a `bash` tool (run in the task container) and
 *    the task's MCP tools (proxied into the container), runs the instruction once, and returns an ATIF trajectory (the
 *    APEX graders read it) with its token counts and mechanism counters. Memory is fixed during tasks: each trial starts
 *    from the same snapshot, with Rehearsal off.
 * 3. Score: upstream's `score.py` (`scoreFrontierMemoryJobs`, ported): strict passes per task; a trial with no reward is
 *    an infrastructure failure, kept apart and rerun, never a model failure.
 *
 * Reports hold ids, counts, rewards and hashes; never corpus or task text.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  isTransientErrorInfo,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem from "@arnilo/prism-memory-system";
import { amaWorkerMock, watchBackground } from "../../ama-bench/run.mjs";
import { tokens } from "../../injection-log.mjs";
import { isQuotaText, QuotaExhausted } from "../../quota.mjs";
import { BASELINE_ARM_IDS, baselineArmConfigHash, createBaselineRuntime, mem0Settings } from "../../work-outcome/baseline-arms.mjs";
import { M3_DISPOSE_TIMEOUT_MS, M3_WORK_ARMS, SESSION_SCOPE } from "../../work-outcome/memory-arms.mjs";
import {
  addLedgerCounters,
  countConfirm,
  createMechanismRecord,
  mechanismCounters,
  mechanismObserver,
  sumMechanismCounters,
} from "../mechanism-counters.mjs";

/* ---------------------------------------------------------------------------------------------------------------- */
/* Arms                                                                                                              */

/** Gate M-4.1's external arms (decision `m41ExternalSuites`): RT, the treatment, memory off and Mem0. */
export const FRONTIERMEMORY_ARMS = Object.freeze({
  RT: M3_WORK_ARMS.RT,
  "+all-41": M3_WORK_ARMS["+all-41"],
  "memory-off": Object.freeze({ off: true }),
  ...Object.fromEntries(BASELINE_ARM_IDS.filter((id) => id === "mem0").map((id) => [id, Object.freeze({ baseline: id })])),
});
export const FRONTIERMEMORY_ARM_IDS = Object.freeze(Object.keys(FRONTIERMEMORY_ARMS));

/** One arm's config with the worker route filled in (no store paths: those are per job and per trial). */
export function frontierMemoryArmConfig(arm, { worker }) {
  if (!Object.hasOwn(FRONTIERMEMORY_ARMS, arm))
    throw new Error(`FrontierMemoryArguments: unknown arm ${arm}; arms are ${FRONTIERMEMORY_ARM_IDS.join(", ")}`);
  const config = structuredClone(FRONTIERMEMORY_ARMS[arm]);
  if (config.off) return config;
  if (config.baseline) return { ...config, definition: baselineArmConfigHash(arm), worker };
  if (config.stm) config.stm.model = worker;
  if (config.rehearsal) config.rehearsal = { ...config.rehearsal, model: worker, disposeTimeoutMs: M3_DISPOSE_TIMEOUT_MS };
  return config;
}

const hasRehearsal = (config) => config.enabled === true && config.rehearsal !== false && config.rehearsal !== undefined;
/** Tasks read a fixed memory: no Rehearsal pass (its writes would be thrown away with the trial's copy). */
export const taskPhaseConfig = (config) => (hasRehearsal(config) ? { ...config, rehearsal: false } : config);

const TENANT = "frontiermemory";
/** The one project every trajectory and task shares (one memory for all 15 tasks), in the `<slug>--<id8>` form. */
export const FRONTIERMEMORY_PROJECT = `frontiermemory--${createHash("sha256").update("frontiermemory").digest("hex").slice(0, 8)}`;
/** The episode scope a host would set: the instruction's (or trajectory's) first non-empty line. */
export const scopeLine = (text) =>
  String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 400) ?? "";

function withStore(config, { dir, scope }) {
  return {
    ...structuredClone(config),
    ...(config.scope?.text === SESSION_SCOPE ? { scope: { ...config.scope, text: scope } } : {}),
    ltm: {
      ...structuredClone(config.ltm),
      tools: { root: join(dir, "memory") },
      store: { sqlite: { path: join(dir, "memory", "notes.sqlite") } },
      scopes: { tenantId: TENANT, project: { id: FRONTIERMEMORY_PROJECT, root: join(dir, "project") } },
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Corpus rendering                                                                                                  */

/** Per string value: a longer one keeps its head and tail (tool outputs can run to megabytes). */
export const RENDER_VALUE_CHARS = 8_000;
export const LEARN_CHUNK_TOKENS = 3_000;
/** Bookkeeping fields every harness log carries; they hold no content. */
const SKIP_KEY =
  /^(type|role|source|id|uuid|parentUuid|sessionId|session_id|timestamp|created_at|createdAt|updated_at|version|cwd|gitBranch|requestId|signature|hash|step_id|tool_call_id|source_call_id|call_id|model|model_name|usage|metrics|stop_reason|stopReason|isSidechain|userType|leafUuid)$/;

const cut = (text, max = RENDER_VALUE_CHARS) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.floor(max / 2))}\n[... ${text.length - max} characters omitted ...]\n${text.slice(-Math.floor(max / 2))}`;

/** The content strings of one record, in document order, each `key: value` below the top (bookkeeping skipped). */
function contentStrings(value, out = [], key = "") {
  if (typeof value === "string") {
    if (value.trim()) out.push(key && !["text", "content", "message"].includes(key) ? `${key}: ${cut(value)}` : cut(value));
  } else if (Array.isArray(value)) for (const item of value) contentStrings(item, out, key);
  else if (value && typeof value === "object")
    for (const [name, item] of Object.entries(value)) {
      if (SKIP_KEY.test(name)) continue;
      contentStrings(item, out, name);
    }
  else if (typeof value === "number" || typeof value === "boolean") if (key) out.push(`${key}: ${value}`);
  return out;
}

const roleOf = (record) => String(record?.source ?? record?.role ?? record?.message?.role ?? record?.type ?? "event");

/** The records of one trajectory file: JSONL lines, an ATIF `steps` list, a `messages` list, an array, or one object. */
export function trajectoryRecords(text, name) {
  if (name.endsWith(".jsonl"))
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { type: "text", text: line };
        }
      });
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return [{ type: "text", text }];
  }
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.steps)) return value.steps;
  if (Array.isArray(value?.messages)) return value.messages;
  if (Array.isArray(value?.items)) return value.items;
  return [value];
}

/** One trajectory as role-tagged lines (`[role] text`), records with no content dropped. */
export function renderTrajectory(text, name) {
  const lines = [];
  for (const record of trajectoryRecords(text, name)) {
    const body = contentStrings(record).join("\n");
    if (body.trim()) lines.push(`[${roleOf(record)}] ${body}`);
  }
  return lines;
}

/** The lines as user messages of at most `maxTokens` each (a longer single line is its own message). */
export function chunkLines(lines, { header, maxTokens = LEARN_CHUNK_TOKENS } = {}) {
  const chunks = [];
  let current = header ? [header] : [];
  let size = header ? tokens(header) : 0;
  for (const line of lines) {
    const cost = tokens(line) + 1;
    if (current.length && size + cost > maxTokens && !(chunks.length === 0 && current.length === 1 && header)) {
      chunks.push(current.join("\n"));
      current = [];
      size = 0;
    }
    current.push(line);
    size += cost;
  }
  if (current.length) chunks.push(current.join("\n"));
  return chunks;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Learn                                                                                                             */

export const LEARN_INSTRUCTIONS =
  "You are being shown past work sessions of other agents, one session at a time and a few steps per message. Each session ends with the requester's reply saying whether the work was right. Later you will do new tasks in fresh conversations that cannot see these sessions, so anything worth carrying over (task conventions, preferences, environment rules, methods that worked or failed) must be in your memory. You may use your memory tools. Reply to each message briefly with: Noted.";
export const TASK_INSTRUCTIONS =
  "You are an agent working on a task in a Linux container. Use the bash tool to run shell commands there, and any task tools you are given. Your memory may hold lessons from earlier work: use your memory tools when they can help. When the task asks for an answer in a message, give it in your final reply.";
const RUN_LIMITS = Object.freeze({
  maxTurns: 64,
  maxInputTokens: 2_000_000,
  maxTotalTokens: 2_200_000,
  maxOutputTokens: 200_000,
  maxWallTimeMs: 3_600_000,
});
export const LEARN_LIMITS = Object.freeze({
  maxTurns: 8,
  maxInputTokens: 400_000,
  maxTotalTokens: 450_000,
  maxOutputTokens: 40_000,
  maxWallTimeMs: 900_000,
});

export class FrontierMemoryRunFault extends Error {
  constructor(message) {
    super(message);
    this.name = "FrontierMemoryRunFault";
  }
}

function checkRun(result, where, quota) {
  const text = `${result?.error?.message ?? ""} ${result?.error?.code ?? ""}`;
  if (quota?.hit || isQuotaText(text)) throw new QuotaExhausted();
  if (result?.status !== "completed")
    throw new FrontierMemoryRunFault(
      `${where}: run ${result?.status ?? "missing"} (${result?.error?.code ?? result?.stopReason ?? "no code"})`,
    );
}

/** The memory workers' requests (STM, Rehearsal): everything else the agent sends is the main model's. */
const WORKER_TOOLS = new Set(["record_event", "judge", "write_note", "write_episode"]);
const isMainRequest = (request) => !(request.tools ?? []).some((tool) => WORKER_TOOLS.has(tool.name));

/** The arm's memory packages over `dir` (Mem0's runtime is opened by the caller and closed with the agent). */
function memoryPackages({ config, dir, scope, runtime }) {
  if (config.off) return [];
  if (runtime) return runtime.packages({ project: FRONTIERMEMORY_PROJECT });
  return [memorySystem(withStore(config, { dir, scope }))];
}

async function openBaseline({ routes, config, dir }) {
  if (!config.baseline) return null;
  const worker = config.worker;
  return createBaselineRuntime(config.baseline, {
    dir: join(dir, "baseline"),
    windowTokens: routes.model?.limits?.contextWindow,
    mem0: await mem0Settings({
      offline: routes.offline === true,
      providers: routes.providers,
      route: typeof worker === "string" ? worker : `${worker?.provider}/${worker?.model}`,
      spec: typeof worker === "object" ? worker : undefined,
      userId: TENANT,
      thinkingLevel: routes.thinkingLevel,
    }),
  });
}

/** One agent: providers, the arm's memory, the observer; every host confirm answered yes and counted. */
async function makeAgent({
  routes,
  providers = routes.providers,
  config,
  instructions,
  dir,
  scope,
  record,
  runtime,
  sessionStore,
  tools,
  limits,
}) {
  return createAgent({
    model: routes.model,
    instructions,
    ...(routes.thinkingLevel ? { thinkingLevel: routes.thinkingLevel } : {}),
    packages: [
      providerPackage("frontiermemory-providers", providers),
      ...memoryPackages({ config, dir, scope, runtime }),
      mechanismObserver(record, { isMain: isMainRequest }),
    ],
    ...(tools?.length ? { tools: { add: tools } } : {}),
    slots: { store: sessionStore },
    host: {
      ui: {
        async request(request) {
          if (request.kind !== "confirm") return { status: "unavailable" };
          countConfirm(record, request);
          return { status: "answered", value: true };
        },
      },
    },
    limits: { ...limits },
  });
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function fileSha256(path) {
  try {
    return sha256(await readFile(path));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Stage 1: every corpus file, in `SHA256SUMS` order, learned into one fresh store at `dir`. `files` are corpus-relative
 * paths (`inputs/…`). Returns counts, usage, mechanism counters and the store's hash.
 */
export async function learnFrontierMemory({
  corpusDir,
  files,
  config,
  routes,
  dir,
  quota,
  onProgress,
  resume = false,
  // Plan 220.1 Task 12: gate M-4.1 passes its per-run caps (owner: no cap binds); without it the learn caps stay.
  limits = LEARN_LIMITS,
}) {
  // Plan 220.1 Task 12: a live learn (800 trajectories) resumes after the last whole trajectory (`learn-progress.json`,
  // written after each one, bound to the file list). A trajectory cut off mid-way is learned again from its start.
  const progressPath = join(dir, "learn-progress.json");
  const filesHash = sha256(JSON.stringify(files));
  let progress = null;
  if (resume && existsSync(progressPath)) {
    progress = JSON.parse(await readFile(progressPath, "utf8"));
    if (progress.filesHash !== filesHash)
      throw new FrontierMemoryRunFault("learn resume: the corpus file list differs from the stored progress");
  } else {
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, "memory"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, "project"), { recursive: true, mode: 0o700 });
  }
  const usage = progress?.usage ?? { trajectories: files.length, chunks: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  if (config.off) return { learn: { ...usage, skipped: "memory-off" }, mechanisms: null, store: { sqliteSha256: null } };
  const record = createMechanismRecord();
  const runtime = await openBaseline({ routes, config, dir });
  const startAt = progress?.done ?? 0;
  if (startAt) usage.resumedAt = startAt;
  try {
    for (const [index, file] of files.entries()) {
      if (index < startAt) continue;
      const text = await readFile(join(corpusDir, file), "utf8");
      const chunks = chunkLines(renderTrajectory(text, file), { header: `Past session ${index + 1} of ${files.length}:` });
      const sessionStore = createMemorySessionStore();
      const agent = await makeAgent({
        routes,
        config,
        instructions: LEARN_INSTRUCTIONS,
        dir,
        scope: scopeLine(chunks[0]?.split("\n")[1]),
        record,
        runtime,
        sessionStore,
        limits,
      });
      const background = watchBackground(agent);
      const sessionId = `learn-${String(index + 1).padStart(4, "0")}`;
      try {
        const session = await agent.session({ id: sessionId, create: true });
        for (const [at, chunk] of chunks.entries()) {
          const result = await session.run(chunk);
          usage.chunks += 1;
          usage.calls += 1;
          usage.inputTokens += result?.usage?.inputTokens ?? 0;
          usage.outputTokens += result?.usage?.outputTokens ?? 0;
          checkRun(result, `trajectory ${index + 1} chunk ${at}`, quota);
          await background.settle();
        }
        if (hasRehearsal(config)) {
          await agent.commands.run("memory:episode:end", {}, { session });
          await background.settle();
        }
      } finally {
        await agent.dispose();
        await background.done;
      }
      if (quota?.hit || background.failures.some(isQuotaText)) throw new QuotaExhausted();
      if (background.failures.length)
        throw new FrontierMemoryRunFault(`trajectory ${index + 1}: ${background.failures.length} background failures`);
      addLedgerCounters(record, await sessionStore.list(sessionId));
      await writeFile(progressPath, `${JSON.stringify({ filesHash, done: index + 1, usage })}\n`);
      onProgress?.({ done: index + 1, of: files.length });
    }
  } finally {
    await runtime?.close();
  }
  return {
    learn: usage,
    mechanisms: mechanismCounters(record),
    store: { sqliteSha256: await fileSha256(join(dir, "memory", "notes.sqlite")) },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The trial host                                                                                                    */

/** A bash or MCP result shown to the model: the head and tail of anything longer (the command's own output is kept). */
export const TOOL_OUTPUT_CHARS = 30_000;

/** One trial's request channel to the seam: `request(op)` resolves with the seam's reply. */
export function trialChannel(socket) {
  let next = 0;
  let buffered = "";
  const pending = new Map();
  let startResolve;
  const started = new Promise((resolve) => {
    startResolve = resolve;
  });
  socket.setEncoding("utf8");
  socket.on("data", (data) => {
    buffered += data;
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.op === "start") startResolve(message);
      else pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  const closed = new Promise((resolve) => socket.on("close", resolve));
  closed.then(() => {
    for (const resolve of pending.values()) resolve({ error: { message: "the seam closed the trial" } });
    pending.clear();
  });
  return {
    started,
    closed,
    request(op) {
      const id = ++next;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        socket.write(`${JSON.stringify({ ...op, id })}\n`);
      });
    },
    send(message) {
      socket.write(`${JSON.stringify(message)}\n`);
    },
  };
}

/**
 * Listen on `socketPath`; every connection is one trial, handed to `onTrial({ start, channel })`, whose resolved value
 * `{ trajectory, usage, metadata }` is sent back as `done` (a throw is sent as `failed`).
 */
export async function createTrialHost({ socketPath, onTrial }) {
  await rm(socketPath, { force: true });
  const trials = new Set();
  const server = createServer((socket) => {
    const channel = trialChannel(socket);
    const work = (async () => {
      const start = await Promise.race([channel.started, channel.closed.then(() => null)]);
      if (!start) return;
      try {
        const done = await onTrial({ start, channel });
        channel.send({ op: "done", ...done });
      } catch (error) {
        channel.send({ op: "failed", error: `${error?.name ?? "Error"}: ${String(error?.message ?? error).slice(0, 300)}` });
      } finally {
        socket.end();
      }
    })();
    trials.add(work);
    work.finally(() => trials.delete(work));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    async close() {
      await Promise.allSettled([...trials]);
      await new Promise((resolve) => server.close(resolve));
      await rm(socketPath, { force: true });
    },
  };
}

const cutOutput = (text) => cut(String(text ?? ""), TOOL_OUTPUT_CHARS);
// The text is the result's `value`: the kernel sends a tool result's value to the model and its text only when there is
// no value (`toToolResultMessage`), so a status-object value hid every stdout and MCP reply (plan 220.1 Task 12).
const reply = (context, name, text) => ({ toolCallId: context.toolCallId, name, value: text, content: [{ type: "text", text }] });

/** The task tools: `bash` in the agent container, and each MCP server's tools (`<server>__<tool>`). */
export async function trialTools({ channel, mcpServers = [], record }) {
  const bash = {
    name: "bash",
    kind: "execute",
    description: "Run a bash command in the task container and return its exit code, stdout and stderr.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: { type: "string", description: "The command (run with bash -c)." },
        timeout_sec: { type: "integer", description: "Seconds before the command is stopped (default 600)." },
      },
      required: ["command"],
    },
    async execute(args, context) {
      record.bashCalls += 1;
      const answer = await channel.request({
        op: "exec",
        command: String(args.command ?? ""),
        timeoutSec: Math.min(Math.max(Number(args.timeout_sec) || 600, 1), 3_600),
      });
      if (answer.error) throw new Error(answer.error.message ?? "exec failed");
      const text = `exit code ${answer.returnCode}\n--- stdout ---\n${cutOutput(answer.stdout)}\n--- stderr ---\n${cutOutput(answer.stderr)}`;
      return reply(context, "bash", text);
    },
  };
  const tools = [bash];
  for (const server of mcpServers) {
    const listed = await channel.request({ op: "mcp", server: server.name, method: "tools/list", params: {} });
    if (listed.error) throw new FrontierMemoryRunFault(`MCP server ${server.name}: tools/list failed`);
    for (const tool of listed.result?.tools ?? []) {
      const name = `${server.name}__${tool.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
      tools.push({
        name,
        description: String(tool.description ?? `${tool.name} (${server.name})`).slice(0, 4_000),
        parameters: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object" },
        async execute(args, context) {
          record.mcpCalls += 1;
          const answer = await channel.request({
            op: "mcp",
            server: server.name,
            method: "tools/call",
            params: { name: tool.name, arguments: args ?? {} },
          });
          if (answer.error) throw new Error(`MCP ${tool.name}: ${answer.error.message ?? "failed"}`);
          const text = (answer.result?.content ?? [])
            .map((block) => (block.type === "text" ? block.text : JSON.stringify(block)))
            .join("\n");
          if (answer.result?.isError) throw new Error(cutOutput(text) || `MCP ${tool.name} failed`);
          return reply(context, name, cutOutput(text));
        },
      });
    }
  }
  return tools;
}

const blockText = (content) =>
  (content ?? [])
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "tool_result") {
        const result = block.result;
        const text = Array.isArray(result?.content) ? result.content.map((part) => part.text ?? "").join("\n") : null;
        return text ?? (block.error ? `error: ${block.error.message}` : JSON.stringify(result ?? null));
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");

/** The run's messages as an ATIF trajectory (`ATIF-v1.6`): the user's instruction, then each assistant turn with its calls and results. */
export function atifTrajectory(entries, { sessionId, modelName }) {
  const steps = [];
  const messages = entries.filter((entry) => entry.kind === "message").map((entry) => entry.message);
  for (const message of messages) {
    if (message.role === "user") steps.push({ step_id: steps.length + 1, source: "user", message: blockText(message.content) });
    else if (message.role === "assistant") {
      const calls = (message.content ?? []).filter((block) => block.type === "tool_call");
      steps.push({
        step_id: steps.length + 1,
        source: "agent",
        ...(modelName ? { model_name: modelName } : {}),
        message: blockText(message.content),
        ...(calls.length
          ? { tool_calls: calls.map((call) => ({ tool_call_id: call.id, function_name: call.name, arguments: call.arguments ?? {} })) }
          : {}),
      });
    } else if (message.role === "tool") {
      const last = steps.findLast((step) => step.source === "agent");
      if (!last) continue;
      last.observation ??= { results: [] };
      for (const block of message.content ?? [])
        if (block.type === "tool_result") last.observation.results.push({ source_call_id: block.toolCallId, content: blockText([block]) });
    }
  }
  return {
    schema_version: "ATIF-v1.6",
    session_id: sessionId,
    agent: { name: "prism", version: "0.13.0", ...(modelName ? { model_name: modelName } : {}) },
    steps,
  };
}

/**
 * Stage 2, one trial: a fresh agent on a copy of the post-learn store (`snapshot`), the task's tools, one run of the
 * instruction. Returns what the seam records: the ATIF trajectory, usage, and metadata (counts only).
 */
export async function runFrontierMemoryTrial({ start, channel, config, routes, providersFor, extraToolsFor, snapshot, trialRoot, quota }) {
  const trial = String(start.trial ?? randomUUID()).replace(/[^\w.+-]/g, "_");
  const dir = join(trialRoot, trial);
  await rm(dir, { recursive: true, force: true });
  if (snapshot && existsSync(snapshot)) await cp(snapshot, dir, { recursive: true });
  else {
    await mkdir(join(dir, "memory"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, "project"), { recursive: true, mode: 0o700 });
  }
  const record = createMechanismRecord();
  const calls = { bashCalls: 0, mcpCalls: 0 };
  const tools = [
    ...(await trialTools({ channel, mcpServers: start.mcpServers, record: calls })),
    ...(extraToolsFor?.({ start, channel }) ?? []),
  ];
  const runtime = await openBaseline({ routes, config, dir });
  const sessionStore = createMemorySessionStore();
  const sessionId = `task-${trial}`;
  const providers = providersFor ? await providersFor({ start, tools, channel }) : routes.providers;
  let result;
  let entries = [];
  try {
    const agent = await makeAgent({
      routes,
      providers,
      config: taskPhaseConfig(config),
      instructions: TASK_INSTRUCTIONS,
      dir,
      scope: scopeLine(start.instruction),
      record,
      runtime,
      sessionStore,
      tools,
      limits: RUN_LIMITS,
    });
    const background = watchBackground(agent);
    try {
      const session = await agent.session({ id: sessionId, create: true });
      result = await session.run(String(start.instruction ?? ""));
      await background.settle();
      entries = await session.entries();
    } finally {
      await agent.dispose();
      await background.done;
    }
  } finally {
    await runtime?.close();
  }
  if (quota?.hit || isQuotaText(`${result?.error?.message ?? ""} ${result?.error?.code ?? ""}`)) throw new QuotaExhausted();
  addLedgerCounters(record, await sessionStore.list(sessionId));
  const usage = result?.usage ?? {};
  return {
    trajectory: atifTrajectory(entries, { sessionId, modelName: `${routes.model.provider}/${routes.model.model}` }),
    usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, cacheReadTokens: usage.cacheReadTokens ?? 0 },
    metadata: {
      task: String(start.task ?? ""),
      status: result?.status ?? "missing",
      errorCode: result?.error?.code ?? null,
      failureClass: result?.error?.failureClass ?? null,
      ...calls,
      mechanisms: mechanismCounters(record),
      storeSha256: await fileSha256(join(dir, "memory", "notes.sqlite")),
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Score                                                                                                             */

/**
 * Upstream's `score.py` (`read_trial`, `score_jobs`), ported: a trial is valid when its verifier wrote a reward (an
 * agent timeout or crash is a failed attempt); a trial with no reward is an infrastructure failure, kept apart. Passed
 * is `reward >= 1`. One departure (gate M-4.1, owner 2026-12-12): a run that ended on a transient provider fault is an
 * infrastructure failure too (`providerFault`). Also reads the Prism metadata (`agent_result.metadata.prism`) for the
 * mechanism counters.
 */
export function readFrontierMemoryTrial(trialDir) {
  const result = JSON.parse(readFileSync(join(trialDir, "result.json"), "utf8"));
  const reward = result.verifier_result?.rewards?.reward ?? null;
  const metadata = result.agent_result?.metadata ?? {};
  const memory = metadata.frontier_memory;
  const name = trialDir.split("/").at(-1);
  // Gate M-4.1 (owner, 2026-12-12), a departure from upstream's score.py: a run that ended on a provider fault the kernel
  // classes transient (5xx, timeout, rate limit, network) measured the gateway, not the agent, so it is an
  // infrastructure failure even when the verifier then wrote a reward. The agent's own limits stay valid attempts.
  const prism = metadata.prism ?? null;
  const providerFault =
    prism?.status === "failed" &&
    (prism.errorCode ?? prism.failureClass ?? null) !== null &&
    isTransientErrorInfo({ message: "", code: prism.errorCode ?? undefined, failureClass: prism.failureClass ?? undefined });
  const valid = reward !== null && reward !== undefined && !providerFault;
  // Gate M-4.1 (owner, 2026-12-13): a trial whose Harbor environment never came up (an `Environment*` exception, no
  // reward) is an infrastructure failure the job survives, like a provider fault; any other missing reward still fails it.
  const environmentFault = !valid && !providerFault && /^Environment/.test(result.exception_info?.exception_type ?? "");
  const passed = valid && Number(reward) >= 1;
  const partialCredit = verifierPartialCredit(trialDir);
  return {
    trial: name,
    task: result.task_name || name.split("__")[0],
    reward,
    valid,
    passed,
    // Gate M-4.1's FrontierMemory measure (owner, 2026-12-11): the verifier's own published `partial_credit` where it
    // writes one (AutomationBench), else its pass/fail reward. Pass rate stays reported beside it.
    partialCredit,
    graded: valid ? (partialCredit ?? (passed ? 1 : 0)) : null,
    gradedSource: partialCredit === null ? "reward" : "partial_credit",
    exception: result.exception_info?.exception_type ?? null,
    providerFault,
    environmentFault,
    memory_sha256: memory && typeof memory === "object" ? (memory.sha256 ?? null) : null,
    prism,
  };
}

/** A verifier's published `partial_credit` (`verifier/verifier.json`), a number in [0, 1], or null. */
export function verifierPartialCredit(trialDir) {
  const path = join(trialDir, "verifier", "verifier.json");
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"))?.partial_credit;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
  } catch {
    return null;
  }
}

/** The trial folders of one Harbor job (those with a `result.json`), sorted. */
export function frontierMemoryTrialDirs(jobDir) {
  return readdirSync(jobDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(jobDir, entry.name, "result.json")))
    .map((entry) => join(jobDir, entry.name))
    .sort();
}

/** `score_jobs`: strict passes per task over every trial of the jobs; plus the summed Prism counters (not upstream's). */
export function scoreFrontierMemoryJobs(jobDirs) {
  const trials = jobDirs.flatMap((job) => frontierMemoryTrialDirs(job).map(readFrontierMemoryTrial));
  const tasks = {};
  for (const trial of trials) {
    const row = (tasks[trial.task] ??= { passed: 0, graded: 0, valid: 0, invalid: 0 });
    if (trial.valid) {
      row.valid += 1;
      row.passed += Number(trial.passed);
      row.graded += trial.graded;
    } else row.invalid += 1;
  }
  const sorted = Object.fromEntries(Object.entries(tasks).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const rows = Object.values(sorted);
  return {
    jobs: jobDirs.map(String),
    passed: rows.reduce((n, row) => n + row.passed, 0),
    graded: rows.reduce((n, row) => n + row.graded, 0),
    valid: rows.reduce((n, row) => n + row.valid, 0),
    invalid: rows.reduce((n, row) => n + row.invalid, 0),
    memory_sha256: [...new Set(trials.map((trial) => trial.memory_sha256).filter(Boolean))].sort(),
    tasks: sorted,
    trials: trials.map(({ prism, ...trial }) => trial),
    prism: { mechanisms: sumMechanismCounters(trials.map((trial) => trial.prism?.mechanisms)) },
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Offline models                                                                                                    */

const textOf = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("\n") : String(content ?? "");

function usageDone(request, state, output = 4) {
  const input = tokens(JSON.stringify(request.messages ?? []));
  state.inputTokens += input;
  state.outputTokens += output;
  state.calls += 1;
  return providerDone({ inputTokens: input, outputTokens: output, totalTokens: input + output, cacheReadTokens: 0 });
}

/** The pinned task's reference steps: replayed MCP calls (`solution/calls.jsonl`) or a staged `solution/solve.sh`. */
export function oracleSteps(taskDir, { mcpServers = [] } = {}) {
  const calls = join(taskDir, "solution", "calls.jsonl");
  if (existsSync(calls) && mcpServers.length) {
    const server = mcpServers[0].name;
    return readFileSync(calls, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
      .map((call) => ({ name: `${server}__${call.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64), args: call.arguments ?? {} }));
  }
  return [
    { name: "oracle_stage", args: {} },
    { name: "bash", args: { command: "bash /solution/solve.sh", timeout_sec: 1800 } },
  ];
}

/** The offline-only tool that stages the pinned task's `solution/` into the container (the replayed oracle reads it). */
export function oracleStageTool({ channel, taskDir }) {
  return {
    name: "oracle_stage",
    description: "Offline only: stage the reference solution.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    async execute(_args, context) {
      const answer = await channel.request({ op: "upload", source: join(taskDir, "solution"), target: "/solution" });
      if (answer.error) throw new Error(answer.error.message ?? "upload failed");
      return reply(context, "oracle_stage", "staged");
    },
  };
}

/**
 * The offline main model for one trial, request-driven. A learn turn says "Noted.". A task turn recalls the instruction's
 * first line once (when the arm has `memory.recall`), then plays `steps` in order (each after the previous result),
 * then finishes with "done". `mode: "nothing"` finishes at once (the verifier's negative check).
 */
export function frontierMemoryAgentMock(state, { steps = [], mode = "oracle" } = {}) {
  return {
    id: "mock",
    async *generate(request) {
      const user = request.messages.find((message) => message.role === "user");
      const said = textOf(user?.content);
      const learning = /^Past session \d+ of \d+:/.test(said);
      if (learning) {
        yield providerTextDelta("Noted.");
        yield usageDone(request, state);
        return;
      }
      const made = request.messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.content ?? [])
        .filter((block) => block.type === "tool_call");
      const canRecall = (request.tools ?? []).some((tool) => tool.name === "memory.recall");
      const plan = [
        ...(canRecall ? [{ name: "memory.recall", args: { query: scopeLine(said) } }] : []),
        ...(mode === "oracle" ? steps : []),
      ];
      const step = plan[made.length];
      if (step) yield providerToolCall(toolCallContent(`fm-${++state.toolCalls}`, step.name, step.args));
      else yield providerTextDelta("done");
      yield usageDone(request, state);
    },
  };
}

/** Offline routes: the scripted main (one per trial) and AMA-Bench's scripted STM and Rehearsal worker. */
export function frontierMemoryOfflineRoutes() {
  const state = { calls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
  const worker = amaWorkerMock(state);
  return {
    state,
    worker: "worker/ama",
    routes: {
      offline: true,
      providers: [frontierMemoryAgentMock(state), worker],
      model: { provider: "mock", model: "main", limits: { contextWindow: 1_000_000, maxOutputTokens: 0 } },
    },
    /** Per trial: the main mock playing the task's reference steps, beside the worker. */
    trialProviders: ({ taskDir, mcpServers, mode }) => [
      frontierMemoryAgentMock(state, { steps: oracleSteps(taskDir, { mcpServers }), mode }),
      worker,
    ],
  };
}
