/**
 * Plan 260.2 Task 3: the 0.16.0 goldens. A fixed transcript on a scripted provider (main model and STM worker) records,
 * under the 0.16.0 code, the ledger, `memory:session:view`, `memory:session:status`, the pinned context block, the
 * compaction result and cut point, `memory.recall` answers (ids summary and full, query, cursor, entry) and the SHA-256
 * of every STM worker request. Every later 0.16.1 task keeps them byte-identical for a session with no links and no
 * recorded events (Clay's "No links" test).
 *
 * Entry, call and message ids are random and memory ids hash them, so each is replaced by a stable placeholder in order
 * of first appearance; the clock is fixed. Capture (0.16.0 code only): `PRISM_CAPTURE_016_GOLDENS=1`.
 */
import { afterAll, beforeAll, describe, it, setSystemTime } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  type Agent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionEntry,
  type ToolDefinition,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem, { foldObservationalMemoryLedger } from "../../index.js";
import { recordData } from "../ledger.js";
import { STM_CLOSING_RULE } from "../workers/stm.js";

const FIXTURES = new URL("./fixtures/no-sources-016/", import.meta.url);
const CAPTURE = process.env.PRISM_CAPTURE_016_GOLDENS === "1";
const CLOCK = new Date("2026-12-01T10:00:00.000Z");
const MODEL = { provider: "main", model: "main-model", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const BUILD_OUTPUT = `BUILD-OK 35 tests across 3 files\n0 fail\n${"log line ".repeat(120)}`;
const DEPLOY_OUTPUT = "DEPLOY-OK release 7 is live";
/**
 * What changed on purpose in the STM worker's requests since 0.16.0. Each change is asserted, then undone before hashing,
 * so the 0.16.0 hashes still prove that nothing else changed:
 *
 * - the identifier rule names recalled note ids (plan 222 Task 2.1): mapped back to the 0.16.0 wording;
 * - the request ends with {@link STM_CLOSING_RULE} (plan 223 Task 0.6): that one line is cut;
 * - a reply with a single call no longer ends the pass (plan 223 Task 0.6): the follow-up requests are kept apart, and
 *   `stm_requests_since_016_add_one_line_and_one_follow_up` asserts what they are.
 */
const STM_IDENTIFIER_RULE = {
  now: "Keep identifiers, recalled note ids, paths, commands, errors and numbers exact; leave out tool-call ids and other hashes unless",
  v016: "Keep identifiers, paths, commands, errors and numbers exact; leave out tool-call ids and hashes unless",
};

/** One STM pass: its first request as 0.16.0 sent it, the calls the worker replied with, and the requests that followed. */
interface StmPass {
  readonly messages: ProviderRequest["messages"];
  readonly request: string;
  calls: number;
  readonly followUps: ProviderRequest["messages"][];
}

/** The messages without {@link STM_CLOSING_RULE}, which must be the last line of the user message and nowhere else. */
function withoutClosingRule(messages: ProviderRequest["messages"]): ProviderRequest["messages"] {
  assert.equal(JSON.stringify(messages).split(STM_CLOSING_RULE).length, 2, "the closing rule is there once");
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const [part, ...rest] = message.content;
    assert.ok(part?.type === "text" && rest.length === 0, "the STM user message is one text");
    assert.ok(part.text.endsWith(`\n${STM_CLOSING_RULE}`), "the closing rule is the last line");
    return { ...message, content: [{ ...part, text: part.text.slice(0, -(STM_CLOSING_RULE.length + 1)) }] };
  });
}

const userLines = (request: ProviderRequest): string =>
  request.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");

/** The scenario's outputs before canonicalisation. */
interface Capture {
  ledger: unknown;
  view: unknown;
  status: unknown;
  context: unknown;
  recall: Record<string, unknown>;
  compaction: unknown;
  contextAfterCompaction: unknown;
  stmRequests: string[];
  stmPasses: StmPass[];
}

/**
 * The main model calls `run_build` on "build it", `run_deploy` on "deploy it", and `memory.recall` with the arguments
 * the test set on "recall"; otherwise it answers text. The STM worker records one `result` per batch citing every entry
 * of it, and the task state on the batch that holds "build it".
 */
function scriptedProvider(state: { recallArgs?: JsonObject; mainRequests: ProviderRequest[]; stmPasses: StmPass[] }): ModelProvider {
  let calls = 0;
  return {
    id: "main",
    async *generate(request) {
      const followUp = request.messages.some((message) => message.role === "tool") && request.tools?.some((t) => t.name === "record_event");
      // Call ids are transcript text a later STM request carries, so a follow-up 0.16.0 never sent must not shift them.
      if (!followUp) calls += 1;
      const names = new Set(request.tools?.map((tool) => tool.name) ?? []);
      if (names.has("record_event")) {
        if (followUp) {
          state.stmPasses.at(-1)?.followUps.push([...request.messages]);
        } else {
          const messages = withoutClosingRule(request.messages);
          const sent = JSON.stringify({ messages, tools: request.tools, options: request.options });
          assert.ok(sent.includes(STM_IDENTIFIER_RULE.now), "the STM request carries the identifier rule");
          const pass: StmPass = {
            messages: [...request.messages],
            request: sent.replace(STM_IDENTIFIER_RULE.now, STM_IDENTIFIER_RULE.v016),
            calls: 1,
            followUps: [],
          };
          state.stmPasses.push(pass);
          const batch = userLines(request);
          const ids = [...batch.matchAll(/^\[[^\]]+\] \[([^\]]+)\]/gm)].map((match) => match[1] ?? "");
          const description = batch.includes("DEPLOY-OK")
            ? "Deploy of release 7 passed"
            : batch.includes("BUILD-OK")
              ? "Build passed with 35 tests"
              : "Recall exchange";
          yield providerToolCall(
            toolCallContent(`o${calls}`, "record_event", { kind: "result", description, sourceEntryIds: ids } as never),
          );
          if (batch.includes("build it")) {
            pass.calls += 1;
            yield providerToolCall(
              toolCallContent(`t${calls}`, "record_task_state", { goal: "Ship release 7", nextSteps: ["Deploy release 7"] } as never),
            );
          }
        }
        yield providerDone();
        return;
      }
      state.mainRequests.push(request);
      const answered = request.messages.at(-1)?.role === "tool";
      const last = userLines(request).split("\n").at(-1) ?? "";
      if (!answered && last.includes("build it")) yield providerToolCall(toolCallContent(`b${calls}`, "run_build", {}));
      else if (!answered && last.includes("deploy it")) yield providerToolCall(toolCallContent(`d${calls}`, "run_deploy", {}));
      else if (!answered && last.startsWith("recall") && state.recallArgs)
        yield providerToolCall(toolCallContent(`r${calls}`, "memory.recall", state.recallArgs));
      else yield providerTextDelta("ok");
      yield providerDone();
    },
  };
}

const tool = (name: string, output: string): ToolDefinition => ({
  name,
  description: `Runs ${name}.`,
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: (_args, context) => ({ toolCallId: context.toolCallId, name, value: output, content: [{ type: "text", text: output }] }),
});

const tools = definePackage({
  name: "@test/golden-tools",
  version: "0.0.0",
  requires: { api: 3 },
  setup(prism) {
    prism.tools.register(tool("run_build", BUILD_OUTPUT));
    prism.tools.register(tool("run_deploy", DEPLOY_OUTPUT));
  },
})();

async function settle(agent: Agent, session: Awaited<ReturnType<Agent["session"]>>): Promise<void> {
  let idle = 0;
  for (let attempt = 0; attempt < 500 && idle < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const status = (await agent.commands.run("memory:session:status", {}, { session })) as { inFlight?: boolean };
    idle = status.inFlight ? 0 : idle + 1;
  }
  assert.equal(idle, 3, "the background pass settled");
}

/** The tool result of the newest `memory.recall` call on the branch. */
function lastRecallResult(entries: readonly SessionEntry[]): unknown {
  for (const entry of [...entries].reverse()) {
    if (entry.kind !== "message") continue;
    const message = (entry as { message?: { role?: string; content?: { type: string; name?: string; result?: unknown }[] } }).message;
    const part = message?.role === "tool" ? message.content?.find((item) => item.type === "tool_result") : undefined;
    if (part?.name === "memory.recall") return part.result;
  }
  throw new Error("no memory.recall result on the branch");
}

/** A main-model request's messages: the pinned memory block rides them after a compaction. */
const requestMessages = (request: ProviderRequest | undefined) => request?.messages ?? [];

async function runScenario(): Promise<Capture> {
  const state: { recallArgs?: JsonObject; mainRequests: ProviderRequest[]; stmPasses: StmPass[] } = {
    mainRequests: [],
    stmPasses: [],
  };
  const agent = await createAgent({
    model: MODEL,
    packages: [
      providerPackage("main-provider", [scriptedProvider(state)]),
      tools,
      memorySystem({ enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, context: { keepRecentTokens: 1 } }),
    ],
    slots: { store: createMemorySessionStore() },
  });
  try {
    const session = await agent.session({ id: "golden", create: true });
    const run = async (input: string) => {
      await session.run(input);
      await settle(agent, session);
    };
    await run("build it");
    await run("deploy it");
    const ledgerNow = foldObservationalMemoryLedger(await session.entries());
    const build = ledgerNow.observations.find((item) => item.description.startsWith("Build"));
    assert.ok(build, "the build record exists");
    const entries = await session.entries();
    const toolEntry = entries.find(
      (entry) => entry.kind === "message" && (entry as { message?: { role?: string } }).message?.role === "tool",
    );
    assert.ok(toolEntry, "a tool entry exists");

    const recall: Record<string, unknown> = {};
    const recallRun = async (name: string, args: JsonObject) => {
      state.recallArgs = args;
      const before = state.mainRequests.length;
      await run(`recall ${name}`);
      if (name === "ids-summary") recall.contextRequest = requestMessages(state.mainRequests[before]);
      recall[name] = lastRecallResult(await session.entries());
    };
    await recallRun("ids-summary", { ids: [build.id] });
    await recallRun("ids-full", { ids: [build.id], detail: "full" });
    await recallRun("query", { query: "deploy release" });
    await recallRun("cursor", { cursor: toolEntry.id, limit: 4 });
    await recallRun("entry", { entry: toolEntry.id, offset: 0, limit: 256 });
    const context = recall.contextRequest;
    delete recall.contextRequest;

    const view = await agent.commands.run("memory:session:view", {}, { session });
    const status = await agent.commands.run("memory:session:status", {}, { session });

    const compactResult = await session.compact();
    await settle(agent, session);
    const afterCompact = await session.entries();
    const compactionEntry = afterCompact.filter((entry) => entry.kind === "compaction").at(-1);
    assert.ok(compactionEntry, "a compaction entry exists");
    const before = state.mainRequests.length;
    await run("hello");
    const contextAfterCompaction = requestMessages(state.mainRequests[before]);

    const ledger = (await session.entries()).filter((entry) => entry.kind === "package_state").map((entry) => recordData(entry));
    return {
      ledger,
      view,
      status,
      context,
      recall,
      compaction: { result: compactResult, entry: compactionEntry },
      contextAfterCompaction,
      stmRequests: state.stmPasses.map((pass) => pass.request),
      stmPasses: state.stmPasses,
    };
  } finally {
    await agent.dispose();
  }
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Replaces random ids with placeholders in order of first appearance: `<prefix>_<uuid>` ids, and the 12-hex memory ids
 * the ledger holds (they hash entry ids).
 */
function canonical({ stmPasses: _passes, ...capture }: Capture): Record<string, string> {
  const raw = JSON.stringify(capture);
  const memoryIds = new Set<string>();
  const fold = foldObservationalMemoryLedger(capture.ledger as readonly unknown[]);
  for (const observation of fold.observations) memoryIds.add(observation.id);
  // Every task state the ledger recorded, not only the newest: each id hashes its source entry ids.
  for (const record of capture.ledger as readonly { taskState?: { id?: string } }[])
    if (typeof record.taskState?.id === "string") memoryIds.add(record.taskState.id);
  const names = new Map<string, string>();
  const counters = new Map<string, number>();
  const label = (value: string, kind: string): string => {
    let name = names.get(value);
    if (!name) {
      const next = (counters.get(kind) ?? 0) + 1;
      counters.set(kind, next);
      name = `<${kind}#${next}>`;
      names.set(value, name);
    }
    return name;
  };
  const text = raw.replace(new RegExp(`\\b([a-z]+)_${UUID}\\b|\\b[a-f0-9]{12}\\b`, "g"), (match, prefix?: string) =>
    prefix ? label(match, prefix) : memoryIds.has(match) ? label(match, "mem") : match,
  );
  const parsed = JSON.parse(text) as Omit<Capture, "stmPasses">;
  const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return {
    "ledger.json": pretty(parsed.ledger),
    "view.json": pretty(parsed.view),
    "status.json": pretty(parsed.status),
    "context.json": pretty(parsed.context),
    "recall.json": pretty(parsed.recall),
    "compaction.json": pretty(parsed.compaction),
    "context-after-compaction.json": pretty(parsed.contextAfterCompaction),
    "stm-requests.sha256.json": pretty(parsed.stmRequests.map((request) => createHash("sha256").update(request).digest("hex"))),
  };
}

describe("no links, no recorded events: byte-identical to 0.16.0 (plan 260.2 Task 3)", () => {
  let files: Record<string, string>;
  let passes: readonly StmPass[];
  beforeAll(async () => {
    setSystemTime(CLOCK);
    const capture = await runScenario();
    passes = capture.stmPasses;
    files = canonical(capture);
    if (CAPTURE) {
      mkdirSync(FIXTURES, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(new URL(name, FIXTURES), text);
    }
  });
  afterAll(() => setSystemTime());

  const fixture = (name: string): string => {
    const url = new URL(name, FIXTURES);
    assert.ok(existsSync(url), `fixture ${name} exists (capture with PRISM_CAPTURE_016_GOLDENS=1 on 0.16.0 code)`);
    return readFileSync(url, "utf8");
  };

  it("no_sources_ledger_render_compaction_identical_to_016", () => {
    for (const name of [
      "ledger.json",
      "view.json",
      "status.json",
      "context.json",
      "recall.json",
      "compaction.json",
      "context-after-compaction.json",
    ])
      assert.equal(files[name], fixture(name), `${name} matches the 0.16.0 fixture`);
  });

  it("no_sources_worker_requests_identical_to_016", () => {
    assert.equal(files["stm-requests.sha256.json"], fixture("stm-requests.sha256.json"));
  });

  it("stm_requests_since_016_add_one_line_and_one_follow_up", () => {
    // The closing line itself is checked where each request is captured (`withoutClosingRule`).
    assert.equal(passes.length, JSON.parse(fixture("stm-requests.sha256.json")).length, "as many passes as 0.16.0 sent requests");
    assert.ok(passes.some((pass) => pass.calls > 1) && passes.some((pass) => pass.calls === 1), "both kinds of reply are exercised");
    for (const [index, pass] of passes.entries()) {
      // A reply of several calls ends the pass as in 0.16.0; a single call is followed by exactly one more request.
      assert.equal(pass.followUps.length, pass.calls === 1 ? 1 : 0, `pass ${index}: ${pass.calls} call(s)`);
      for (const messages of pass.followUps) {
        assert.deepEqual(messages.slice(0, pass.messages.length), pass.messages, "the first request is sent again unchanged");
        assert.deepEqual(
          messages.slice(pass.messages.length).map((message) => message.role),
          ["assistant", "tool"],
          "then the one call and its result",
        );
      }
    }
  });

  it("the_transcript_exercises_every_surface", () => {
    const recall = JSON.parse(String(files["recall.json"])) as Record<string, { found?: boolean; records?: unknown[]; hits?: unknown[] }>;
    assert.ok((recall["ids-full"]?.records?.length ?? 0) > 0, "ids full resolved a record");
    assert.ok(JSON.parse(String(files["stm-requests.sha256.json"])).length >= 3, "several STM requests");
    assert.match(String(files["view.json"]), /Build passed/);
    assert.doesNotMatch(String(files["context.json"]), /# Session Memory/, "no pinned block before a compaction (0.16.0)");
    assert.match(String(files["context-after-compaction.json"]), /# Session Memory[^"]*Build passed/);
    assert.match(String(files["compaction.json"]), /entry#/);
  });
});
