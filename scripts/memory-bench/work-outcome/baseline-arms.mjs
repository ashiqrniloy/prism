/**
 * Plan 219.2 Task 16 (T3): the external baselines, the memory systems a user meets before Prism's.
 *
 * `session` measures a small model's own note-taking and no outside system was ever compared, so gate M-T to A gets
 * three arms every suite can run beside `full-r`:
 * - `mem0`: the Mem0 open-source library at the Session-Bench pin (`session-bench/arms/third-party.mjs`), at its
 *   documented defaults and in its documented pattern: after every exchange `add(user prompt, final answer)`, before
 *   every run `search(the user's message)`, the results in one context block. Its model calls go to the run's worker
 *   model, its embeddings to the named embedder ({@link MEM0_BASELINE_EMBEDDER}); both through the local endpoint
 *   `startModelEndpoint` serves, so every call is metered and nothing reaches the network by itself.
 * - `memory-file`: one always-loaded markdown file per project (the pattern of `CLAUDE.md` / `MEMORY.md`), which the
 *   agent edits through one write tool. No retrieval, no worker, no extraction: the agent's own notes, loaded whole.
 * - `full-history`: every earlier session's transcript, newest kept and oldest whole exchanges dropped until it fits
 *   the window (the policy of `run.mjs`'s `full-truncated` for LoCoMo and BEAM).
 *
 * Each arm is a set of kernel hooks (`context.build`, `run.end`) and at most one tool, so a runner needs only the
 * agent's packages: `createBaselineRuntime(arm, { dir, ... }).packages({ project })`. State lives in `dir` (the bench
 * cache, never the persona's workspace): `<project>/MEMORY.md`, `history.jsonl`, `mem0/`; a runner that snapshots and
 * restores `dir` (AMA) restores the arm's memory with it.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { definePackage } from "@arnilo/prism";
import { applyDefaultProviderRequestOptions } from "@arnilo/prism/provider-kit";
import {
  createMem0Session,
  GEMINI_EMBEDDER,
  hashEmbedder,
  LOCAL_EMBEDDER,
  localEmbedder,
  MEM0_ARM_CONFIG,
  startModelEndpoint,
} from "../session-bench/arms/third-party.mjs";

/** The arm ids, in the order a report lists them. */
export const BASELINE_ARM_IDS = Object.freeze(["mem0", "memory-file", "full-history"]);
export const isBaselineArm = (arm) => BASELINE_ARM_IDS.includes(arm);

/**
 * The LoCoMo and BEAM runner's (`run.mjs` / `replay.mjs`) config for each arm. `full-history` is the runner's existing
 * `full-truncated` comparator (oldest complete turns dropped to fit the input cap): there is one implementation, so the
 * arm id is an alias there (`ablations.mjs` `ARM_ALIASES`), not a second copy.
 */
export const QA_BASELINE_CONFIGS = Object.freeze({ mem0: "mem0", "memory-file": "memory-file", "full-history": "full-truncated" });

/** `memory-file`: one file per project, capped so "always loaded" stays a bounded cost. */
export const MEMORY_FILE = Object.freeze({
  name: "MEMORY.md",
  tool: "memory_file_write",
  maxChars: 8_000,
  block: "memory-file",
});

/**
 * `full-history`: the window and what share of it the transcript may fill. The rest is the system prompt, the tools, the
 * task and the tool loop. `run.mjs`'s `full-truncated` cuts at the model's effective input cap with 1,024 tokens of
 * headroom; a runner that knows the model's window passes it as `windowTokens`.
 */
export const FULL_HISTORY = Object.freeze({
  policy: "oldest-complete-exchanges",
  defaultWindowTokens: 128_000,
  share: 0.75,
  tokenMeasure: "estimated-chars-div-4",
  block: "full-history",
});
export const historyBudgetTokens = (windowTokens = FULL_HISTORY.defaultWindowTokens) => Math.floor(windowTokens * FULL_HISTORY.share);

/**
 * The two agent-managed baselines (owner, 2026-12-02, plan 219.2 Task 16): `session` keeps its gate M-3 definition
 * (`memory-arms.mjs`: STM on, long-term memory written only by the agent's own `memory.*` tools, no exchange capture, no
 * Rehearsal), so the M-3 pairs stay comparable, and every report that lists one lists the other beside it: `session` is
 * the agent writing notes into a store it searches, `memory-file` the agent writing one file that is always loaded.
 */
export const AGENT_MANAGED_ARMS = Object.freeze({
  arms: Object.freeze(["session", "memory-file"]),
  decision: "owner, 2026-12-02: keep `session` as defined and report it beside `memory-file`",
});

/** The embedder the live `mem0` arm names (plan 218.3 Task 12 / plan 218.5: BGE-M3 on llama.cpp, a recorded G10 deviation). */
export const MEM0_BASELINE_EMBEDDER = LOCAL_EMBEDDER;

/** Each arm's definition as the gate record states it (data only; `armConfigHash` pins it). */
export const BASELINE_ARMS = Object.freeze({
  mem0: Object.freeze({
    id: "mem0",
    system: "mem0ai (npm), documented defaults",
    config: MEM0_ARM_CONFIG,
    embedder: Object.freeze({ live: `${MEM0_BASELINE_EMBEDDER.provider}/${MEM0_BASELINE_EMBEDDER.model}`, offline: "hashed bag of words" }),
    scope: "one Mem0 user per persona / seed / episode; its SQLite files live in the arm's directory",
  }),
  "memory-file": Object.freeze({
    id: "memory-file",
    system: "one always-loaded markdown file per project, edited by the agent",
    config: Object.freeze({ file: MEMORY_FILE.name, tool: MEMORY_FILE.tool, maxChars: MEMORY_FILE.maxChars, modes: ["append", "replace"] }),
    scope: "one file per project; the current project's file is loaded whole into every request",
  }),
  "full-history": Object.freeze({
    id: "full-history",
    system: "every earlier session's transcript, truncated to the window",
    config: Object.freeze({ ...FULL_HISTORY }),
    scope: "all earlier sessions of the persona / seed / episode, the current session excluded (it is already in the request)",
  }),
});

export function baselineArmConfigHash(arm) {
  if (!isBaselineArm(arm)) throw new Error(`BaselineArms: unknown arm ${arm}; arms are ${BASELINE_ARM_IDS.join(", ")}`);
  return createHash("sha256").update(JSON.stringify(BASELINE_ARMS[arm])).digest("hex");
}

/** Counters every arm keeps (counts only, never text). */
export const emptyBaselineStats = () => ({
  contextBlocks: 0,
  contextChars: 0,
  adds: 0,
  addErrors: 0,
  retrievals: 0,
  retrievalErrors: 0,
  memoryFileWrites: 0,
  memoryFileRefusals: 0,
  historyEntries: 0,
  historyDropped: 0,
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* Message helpers                                                                                                   */

const textOf = (content) =>
  Array.isArray(content) ? content.map((block) => (block?.type === "text" ? block.text : "")).join("") : String(content ?? "");
const isContextMessage = (message) => Array.isArray(message.metadata?.contextBlocks);
const estimateTokens = (text) => Math.ceil(String(text).length / 4);

/** The latest user message that is not a context block (`index` is its place in `messages`). */
export function lastUserMessage(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !isContextMessage(message)) return { index, text: textOf(message.content) };
  }
  return undefined;
}

/** The exchange a finished run left: the run's own user message and the final assistant text after it. */
export function lastExchange(history) {
  const user = lastUserMessage(history);
  if (!user) return undefined;
  const assistant = history
    .slice(user.index + 1)
    .filter((message) => message.role === "assistant")
    .map((message) => textOf(message.content))
    .filter((text) => text.trim())
    .at(-1);
  return { user: user.text, assistant: assistant ?? "" };
}

const withBlock = (draft, block) => ({ ...draft, context: [...(draft.context ?? []), block] });

/* ---------------------------------------------------------------------------------------------------------------- */
/* memory-file                                                                                                       */

export const memoryFilePath = (dir, project) => join(dir, String(project).replace(/[^\w.+-]/g, "_"), MEMORY_FILE.name);

/**
 * The always-loaded file and its write tool. `append` adds a line; `replace` rewrites the whole file (the way to
 * condense). A write that would pass `maxChars` is refused with the sizes, so the agent condenses and retries; the file
 * is never cut silently. The file is read afresh for every request, so a write is visible to the next turn.
 */
export function memoryFilePackage({ path, maxChars = MEMORY_FILE.maxChars, stats = emptyBaselineStats() }) {
  const read = async () => (existsSync(path) ? await readFile(path, "utf8") : "");
  const tool = {
    name: MEMORY_FILE.tool,
    description: `Edit the project's memory file (${MEMORY_FILE.name}), which is loaded into every request of every later session of this project. Use it for what you will need again: user preferences, project facts, decisions and corrections. mode "append" adds the text as new lines; mode "replace" rewrites the whole file (use it to correct or condense). The file holds at most ${maxChars} characters.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: { type: "string", description: "The text to add, or the whole new file with mode replace." },
        mode: { type: "string", enum: ["append", "replace"], description: "append (default) or replace." },
      },
      required: ["text"],
    },
    async execute(args, context) {
      const mode = args.mode === "replace" ? "replace" : "append";
      const text = String(args.text ?? "");
      const current = await read();
      const next =
        mode === "replace" ? text : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${text}${text.endsWith("\n") ? "" : "\n"}`;
      if (next.length > maxChars) {
        stats.memoryFileRefusals += 1;
        throw new Error(
          `MemoryFileTooLong: the file would hold ${next.length} characters, over the ${maxChars} limit (it holds ${current.length}). Condense it with mode "replace".`,
        );
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, next);
      stats.memoryFileWrites += 1;
      return {
        toolCallId: context.toolCallId,
        name: MEMORY_FILE.tool,
        value: { chars: next.length, mode },
        content: [{ type: "text", text: `${MEMORY_FILE.name} now holds ${next.length} characters.` }],
      };
    },
  };
  return definePackage({
    name: "memory-bench-memory-file",
    version: "0.0.0",
    requires: { api: 4 },
    setup(prism) {
      prism.tools.register(tool);
      prism.hooks.on("context.build", async (draft) => {
        const text = await read();
        if (!text.trim()) return undefined;
        stats.contextBlocks += 1;
        stats.contextChars += text.length;
        return withBlock(draft, { id: MEMORY_FILE.block, title: `Project memory file (${MEMORY_FILE.name})`, content: text });
      });
    },
  });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* full-history                                                                                                      */

/**
 * The transcript log: one JSON line per exchange (`instance` is the package instance that wrote it, so an agent never
 * sees its own session twice: its messages are already in the request).
 */
export function historyLog({ path }) {
  return {
    path,
    async append(entry) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, `${JSON.stringify(entry)}\n`);
    },
    async entries() {
      if (!existsSync(path)) return [];
      return (await readFile(path, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

/** The newest whole exchanges that fit `budgetTokens`, oldest first; `dropped` counts the older ones that did not. */
export function truncateHistory(entries, budgetTokens) {
  const kept = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const cost = estimateTokens(entries[index].text);
    if (used + cost > budgetTokens) return { kept, dropped: index + 1, tokens: used };
    kept.unshift(entries[index]);
    used += cost;
  }
  return { kept, dropped: 0, tokens: used };
}

export const exchangeText = ({ user, assistant }) => `USER: ${user}\nASSISTANT: ${assistant}`;

export function fullHistoryPackage({ log, budgetTokens, instance = randomUUID(), stats = emptyBaselineStats() }) {
  return definePackage({
    name: "memory-bench-full-history",
    version: "0.0.0",
    requires: { api: 4 },
    setup(prism) {
      prism.hooks.on("context.build", async (draft) => {
        const earlier = (await log.entries()).filter((entry) => entry.instance !== instance);
        if (!earlier.length) return undefined;
        const { kept, dropped } = truncateHistory(earlier, budgetTokens);
        if (!kept.length) return undefined;
        const header = dropped ? `[${dropped} earlier exchanges omitted to fit the window]\n\n` : "";
        const content = `${header}${kept.map((entry) => entry.text).join("\n\n")}`;
        stats.contextBlocks += 1;
        stats.contextChars += content.length;
        stats.historyDropped = Math.max(stats.historyDropped, dropped);
        return withBlock(draft, { id: FULL_HISTORY.block, title: "Earlier conversations", content });
      });
      prism.hooks.on("run.end", async ({ history }) => {
        const exchange = lastExchange(history);
        if (!exchange) return undefined;
        await log.append({ instance, text: exchangeText(exchange) });
        stats.historyEntries += 1;
        return undefined;
      });
    },
  });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* mem0                                                                                                              */

/**
 * Mem0's documented chat pattern as a package. The search runs once per run (keyed by the user message's place and
 * text), so the block stays fixed through that run's tool loop; the add runs when the run ends. A failed call is
 * counted and the run goes on without that memory, as in production.
 */
export function mem0Package({ client, stats = emptyBaselineStats() }) {
  return definePackage({
    name: "memory-bench-mem0",
    version: "0.0.0",
    requires: { api: 4 },
    setup(prism) {
      let key;
      let block = null;
      prism.hooks.on("context.build", async (draft) => {
        const user = lastUserMessage(draft.messages);
        if (!user?.text.trim()) return undefined;
        const at = `${user.index}:${user.text}`;
        if (at !== key) {
          key = at;
          stats.retrievals += 1;
          try {
            block = await client.retrieve(user.text);
          } catch {
            stats.retrievalErrors += 1;
            block = null;
          }
        }
        if (!block) return undefined;
        stats.contextBlocks += 1;
        stats.contextChars += block.length;
        return withBlock(draft, { id: "mem0", title: "Memory", content: block });
      });
      prism.hooks.on("run.end", async ({ history }) => {
        const exchange = lastExchange(history);
        if (!exchange) return undefined;
        stats.adds += 1;
        try {
          await client.add([
            { role: "user", content: exchange.user },
            { role: "assistant", content: exchange.assistant },
          ]);
        } catch {
          stats.addErrors += 1;
        }
        return undefined;
      });
    },
  });
}

/**
 * A `chat` for `startModelEndpoint` that sends Mem0's calls to a Prism provider (the run's worker model): live, the
 * wrapped provider and the catalog model; offline, a mock provider and a bare spec.
 */
export function providerChat({ provider, model, sessionId = "memory-bench-mem0", thinkingLevel }) {
  return async ({ messages }) => {
    const request = applyDefaultProviderRequestOptions(
      {
        model,
        messages: messages.map((message) => ({
          role: message.role === "system" ? "system" : message.role === "assistant" ? "assistant" : "user",
          content: [{ type: "text", text: typeof message.content === "string" ? message.content : JSON.stringify(message.content) }],
        })),
      },
      { sessionId, ...(thinkingLevel ? { thinkingLevel } : {}) },
    );
    let text = "";
    let usage;
    for await (const chunk of provider.generate(request)) {
      if (chunk.type === "error") throw new Error(chunk.error?.message ?? "provider error");
      if (chunk.type === "content_delta" && chunk.content?.type === "text") text += chunk.content.text;
      else if (chunk.type === "usage" || chunk.type === "done") usage = chunk.usage ?? usage;
    }
    return { text, usage };
  };
}

/**
 * The offline Mem0 model: its extraction call (`ADDITIVE_EXTRACTION_PROMPT`) answers one memory per line of the new
 * messages (the user line, attributed to the user), every other call `{}`. Deterministic and local.
 */
export function offlineMem0Chat() {
  return async ({ messages }) => {
    const system = messages.find((message) => message.role === "system")?.content;
    if (!String(system ?? "").includes("You are a Memory Extractor")) return { text: "{}", usage: { inputTokens: 1, outputTokens: 1 } };
    const prompt = String(messages.at(-1)?.content ?? "");
    const fresh = /## New Messages\n([\s\S]*?)\n\n## Observation Date/.exec(prompt)?.[1] ?? "";
    const lines = fresh
      .split("\n")
      .map((line) => line.replace(/^(user|assistant)\s*:\s*/i, "").trim())
      .filter((line) => line.length > 2);
    return {
      text: JSON.stringify({ memory: lines.map((text, id) => ({ id: String(id), text, attributed_to: "user" })) }),
      usage: { inputTokens: Math.ceil(prompt.length / 4), outputTokens: Math.ceil(lines.join("").length / 4) },
    };
  };
}

let liveEmbedder;
/** The live embedder, started once per process (one llama-server) and shared by every unit of the run. */
export const liveMem0Embedder = (start = localEmbedder) => (liveEmbedder ??= start());
/**
 * Stops the live embedder if this process started one. Its llama-server child keeps the event loop alive, and its own
 * stop runs only on process `exit`, which never comes while the child lives: a live runner calls this when it finishes,
 * or the process hangs after writing its report (gate M-4.1 external pilot, AMA-Bench mem0, 2026-12-10).
 */
export async function stopLiveMem0Embedder() {
  const pending = liveEmbedder;
  liveEmbedder = undefined;
  const embedder = await pending?.catch(() => undefined);
  embedder?.stop?.();
}

/**
 * Mem0's model and embedder settings for one unit. Offline: the deterministic mocks. Live: the run's worker route
 * (`route` = `provider/model`, `spec` its catalog model) through its provider, and {@link MEM0_BASELINE_EMBEDDER}.
 */
export async function mem0Settings({ offline, providers, route, spec, userId, thinkingLevel }) {
  if (offline) return { chat: offlineMem0Chat(), embedder: hashEmbedder(), workerModel: "mock/worker", userId };
  if (!route) throw new Error("BaselineArms: the mem0 arm needs the run's worker route (--worker)");
  const [providerId, ...rest] = String(route).split("/");
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (!provider) throw new Error(`BaselineArms: the mem0 arm needs the worker provider ${providerId}`);
  const model = { ...(spec ?? {}), provider: providerId, model: rest.join("/") };
  return {
    chat: providerChat({ provider, model, sessionId: `${userId}-mem0`, thinkingLevel }),
    embedder: await liveMem0Embedder(),
    workerModel: model.model,
    userId,
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The runtime                                                                                                       */

/**
 * One arm's memory for one unit (a persona, a seed, an episode). `dir` holds all its state. `mem0` is
 * `{ chat, embedder, workerModel }` (`chat` for `startModelEndpoint`); offline callers pass `offlineMem0Chat()`,
 * `hashEmbedder()` and a name. `packages({ project })` returns fresh packages for one agent (one session); the Mem0
 * client and the history log are shared by every agent of the unit, so memory carries across sessions.
 */
export async function createBaselineRuntime(arm, { dir, windowTokens, mem0, meter, stats = emptyBaselineStats(), mem0Dir } = {}) {
  if (!isBaselineArm(arm)) throw new Error(`BaselineArms: unknown arm ${arm}; arms are ${BASELINE_ARM_IDS.join(", ")}`);
  if (!dir) throw new Error("BaselineArms: dir is required");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const closers = [];
  const runtime = { arm, dir, stats, meter, close: async () => Promise.all(closers.map((close) => close())).then(() => undefined) };
  if (arm === "memory-file") {
    runtime.packages = ({ project = "project" } = {}) => [memoryFilePackage({ path: memoryFilePath(dir, project), stats })];
  } else if (arm === "full-history") {
    const log = historyLog({ path: join(dir, "history.jsonl") });
    const budgetTokens = historyBudgetTokens(windowTokens);
    runtime.packages = () => [fullHistoryPackage({ log, budgetTokens, stats })];
    runtime.ingest = async (pairs) => {
      for (const pair of pairs) {
        await log.append({ instance: "ingest", text: exchangeText(pair) });
        stats.historyEntries += 1;
      }
    };
  } else {
    if (!mem0?.chat || !mem0?.embedder || !mem0?.workerModel) throw new Error("BaselineArms: mem0 needs { chat, embedder, workerModel }");
    runtime.meter ??= { embeddings: { calls: 0, inputTokens: 0 }, thirdPartyErrors: 0 };
    const endpoint = startModelEndpoint({ chat: mem0.chat, embed: (texts) => mem0.embedder.embed(texts), meter: runtime.meter });
    closers.push(() => endpoint.stop());
    let client;
    try {
      client = await createMem0Session({
        sessionId: mem0.userId ?? "baseline",
        baseURL: endpoint.baseURL,
        dims: mem0.embedder.dims,
        workerModel: mem0.workerModel,
        home: join(dir, "mem0"),
        ...(mem0Dir ? { dir: mem0Dir } : {}),
      });
    } catch (error) {
      endpoint.stop();
      throw error;
    }
    closers.push(() => client.close());
    runtime.packages = () => [mem0Package({ client, stats })];
    // Imported history (a QA haystack): Mem0's documented `add` for each earlier exchange, in order.
    runtime.ingest = async (pairs) => {
      for (const pair of pairs) {
        stats.adds += 1;
        try {
          await client.add([
            { role: "user", content: pair.user },
            { role: "assistant", content: pair.assistant },
          ]);
        } catch {
          stats.addErrors += 1;
        }
      }
    };
  }
  return runtime;
}

/**
 * Offline runs refuse the network (`mechanism-probes/harness.mjs` `withProbeEnv`); Mem0 reaches its model and embedder
 * through a local endpoint over `fetch`, so a baseline job runs under this guard instead: loopback only, anything else
 * throws. The clock stays real (a baseline has no decay or grace window to freeze).
 */
export async function withLoopbackOnlyNetwork(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error(`offline baseline runs forbid network access (${url.hostname})`);
    return real(input, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/** Remove an arm's state directory (a runner's cleanup after the unit's report is written). */
export const removeBaselineState = (dir) => rm(dir, { recursive: true, force: true });

export { GEMINI_EMBEDDER, hashEmbedder };
