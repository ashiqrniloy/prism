/**
 * Plan 223 Task 1 (A-dev smoke): a compaction inside a run may drop every message, because the newest tool round alone
 * is over the kept tail's bound. The summary is a system message, so the next request had no conversation and Anthropic
 * refused it (400, `messages: Field required`). The run's input stays then, for every compactor and store.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createDefaultCompactor, resolveKeptStartIndex } from "../compaction.js";
import {
  type AgentInput,
  type CompactionEntryData,
  type Compactor,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  type Message,
  type ModelConfig,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionEntry,
  type SessionStore,
  type ToolDefinition,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { mockProvider } from "../testing/index.js";

const model: ModelConfig = { provider: "mock", model: "m", limits: { contextWindow: 20_000, maxOutputTokens: 500 } };
const overflow: ProviderEvent = { type: "error", error: { name: "E", message: "too long", failureClass: "context_overflow" } };
const call = (chars: number) => ({ chars });
type Step = ReturnType<typeof call> | "ok" | "overflow" | "fail";

const big: ToolDefinition = {
  name: "big",
  description: "Returns `chars` characters.",
  parameters: { type: "object", properties: { chars: { type: "number" } } },
  execute: (args, context) => ({ toolCallId: context.toolCallId, name: "big", value: "x".repeat((args as { chars: number }).chars) }),
};

/** Everything a request says besides system text: what a provider with a separate system field gets as messages. */
const conversation = (request: ProviderRequest | undefined): string[] =>
  (request?.messages ?? [])
    .filter((message) => message.role !== "system")
    .map((message) => {
      const [block] = message.content;
      return `${message.role}:${block?.type === "text" ? block.text : block?.type}`;
    });

/** A compactor that summarizes everything it reads, whatever is newest. */
const dropAll: Compactor = {
  name: "drop-all",
  compact: (context) => ({
    summary: "summary",
    entries: [
      createSessionEntry({
        sessionId: context.sessionId,
        kind: "compaction",
        summary: "summary",
        data: { throughEntryId: context.entries.at(-1)?.id, keepEntryIds: [] },
      }),
    ],
  }),
};

interface Options {
  readonly compactor?: Compactor;
  readonly store?: SessionStore;
  /** Compact before every turn past the first. */
  readonly everyTurn?: boolean;
  /** Compact when this says so: the turn (`undefined` at a run's start) and the requests sent so far. */
  readonly compactWhen?: (turn: number | undefined, requests: number) => boolean;
  /** Every tool call asks a person first. */
  readonly ask?: boolean;
  readonly onRequest?: (n: number) => void;
  readonly keepRecentEntries?: number;
  /** The first compaction is {@link dropAll}'s, the later ones the kernel's. */
  readonly dropFirst?: boolean;
}

/** A session whose model plays `steps`, one per request. */
async function scripted(steps: readonly Step[], options: Options = {}) {
  const requests: ProviderRequest[] = [];
  const kernel = createDefaultCompactor();
  let compactions = 0;
  const dropThenKernel: Compactor = { name: "drop-first", compact: (context) => (compactions++ ? kernel : dropAll).compact(context) };
  const compactor = options.dropFirst ? dropThenKernel : options.compactor;
  const agent = await createAgent({
    model,
    ...(options.keepRecentEntries === undefined ? {} : { compaction: { keepRecentEntries: options.keepRecentEntries } }),
    packages: [
      providerPackage("p", [
        {
          id: "mock",
          async *generate(request) {
            requests.push(request);
            const step = steps[requests.length - 1] ?? "ok";
            options.onRequest?.(requests.length);
            if (step === "overflow") yield overflow;
            else if (step === "fail") yield { type: "error", error: { name: "E", message: "bad request", failureClass: "permanent" } };
            else {
              if (step === "ok") yield providerTextDelta("ok");
              else yield providerToolCall(toolCallContent(`c${requests.length}`, "big", { chars: step.chars }));
              yield providerDone();
            }
          },
        },
      ]),
    ],
    tools: { add: [big] },
    ...(compactor || options.store ? { slots: { compaction: compactor, store: options.store } } : {}),
    hooks: (hooks) => {
      const when = options.compactWhen ?? (options.everyTurn ? (turn = 1) => turn > 1 : undefined);
      if (when) hooks.on("compaction.when", (payload) => ({ compact: when(payload.turn, requests.length) }));
      if (options.ask) hooks.on("tool.call", () => ({ ask: "run it?" }));
    },
  });
  const session = await agent.session({ id: "s", create: true });
  return { agent, session, requests };
}

describe("a compaction inside a run keeps the conversation (plan 223 Task 1)", () => {
  it("automatic: the newest result alone is over the default compactor's tail", async () => {
    const { agent, session, requests } = await scripted([call(64_000), "ok"]);
    assert.equal((await session.run("the task")).status, "completed");
    assert.deepEqual(conversation(requests[1]), ["user:the task"]);
    await agent.dispose();
  });

  it("automatic: the second run of a session keeps its own prompt, not the first run's", async () => {
    const { agent, session, requests } = await scripted(["ok", call(64_000), "ok"]);
    await session.run("first prompt");
    assert.equal((await session.run("second prompt")).status, "completed");
    assert.deepEqual(conversation(requests[2]), ["user:second prompt"]);
    await agent.dispose();
  });

  it("a child session keeps its prompt and its links", async () => {
    const { agent, session, requests } = await scripted([call(10), "ok"], { compactor: dropAll, everyTurn: true });
    const child = await agent.session({ id: "child", create: true, parent: { sessionId: session.id } });
    assert.equal((await child.run("the child's task")).status, "completed");
    assert.deepEqual(conversation(requests[1]), ["user:the child's task"]);
    await agent.dispose();
  });

  it("overflow on turn 2 retries with the prompt", async () => {
    const { agent, session, requests } = await scripted([call(30_000), "overflow", "ok"]);
    assert.equal((await session.run("the task")).status, "completed");
    assert.deepEqual(conversation(requests[2]), ["user:the task"]);
    await agent.dispose();
  });

  it("overflow on turn 1 sends the input once", async () => {
    const { agent, session, requests } = await scripted(["overflow", "ok"], { compactor: dropAll });
    assert.equal((await session.run("the task")).status, "completed");
    assert.deepEqual(conversation(requests[1]), ["user:the task"]);
    await agent.dispose();
  });

  it("every turn of a long run, though the prompt left the compacted tail long ago", async () => {
    // Turn 2's compaction keeps the small round and drops the prompt; turn 3's drops the large round too. The prompt is
    // then in no entry a tail read returns.
    const steps = [call(200), call(64_000), call(64_000), "ok"] as const;
    const { agent, session, requests } = await scripted(steps, { everyTurn: true });
    assert.equal((await session.run("the task")).status, "completed");
    for (const [index, request] of requests.entries()) {
      assert.ok(conversation(request).length > 0, `request ${index + 1} has a conversation message`);
    }
    assert.deepEqual(conversation(requests[2]), ["user:the task"]);
    assert.deepEqual(conversation(requests[3]), ["user:the task"]);
    await agent.dispose();
  });

  it("a prompt an earlier compaction dropped is read back from the whole branch", async () => {
    let round = 0;
    const roundThenNothing: Compactor = {
      name: "round-then-nothing",
      compact(context) {
        round += 1;
        const last = context.entries.length - 1;
        const throughEntryId = round === 1 ? context.entries[last - 2]?.id : context.entries[last]?.id;
        const data: CompactionEntryData = { throughEntryId, keepEntryIds: round === 1 ? context.entries.slice(-2).map((e) => e.id) : [] };
        return { summary: "s", entries: [createSessionEntry({ sessionId: context.sessionId, kind: "compaction", summary: "s", data })] };
      },
    };
    const store = createMemorySessionStore();
    const { agent, session, requests } = await scripted([call(10), call(10), "ok"], {
      compactor: roundThenNothing,
      store,
      everyTurn: true,
    });
    assert.equal((await session.run("the task")).status, "completed");
    assert.deepEqual(conversation(requests[1]), ["assistant:tool_call", "tool:tool_result"], "a kept round needs no prompt");
    assert.deepEqual(conversation(requests[2]), ["user:the task"]);
    // The compaction's checkpoint names it, so a tail read of the stored branch replays it.
    await agent.dispose();
    const reader = await createAgent({ model, packages: [mockProvider([])], slots: { store } });
    const messages = await (await reader.session({ id: "s" })).messages();
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "assistant"],
    );
    await reader.dispose();
  });

  it("a steered message is the newest input, and stays with nothing else", async () => {
    let steer = () => {};
    const { agent, session, requests } = await scripted([call(10), "ok"], {
      compactor: dropAll,
      everyTurn: true,
      onRequest: (n) => n === 1 && steer(),
    });
    steer = () => void session.steer("also check the logs");
    assert.equal((await session.run("the task")).status, "completed");
    assert.deepEqual(conversation(requests[1]), ["user:also check the logs"]);
    await agent.dispose();
  });

  it("every message of a run's input stays, and an earlier unanswered run's does not", async () => {
    const { agent, session, requests } = await scripted(["overflow", "overflow", call(10), "ok"], {
      compactor: dropAll,
      everyTurn: true,
    });
    assert.equal((await session.run("never answered")).status, "failed");
    const input: AgentInput = ["part one", "part two"].map((text): Message => ({ role: "user", content: [{ type: "text", text }] }));
    assert.equal((await session.run(input)).status, "completed");
    assert.deepEqual(conversation(requests[3]), ["user:part one", "user:part two"]);
    await agent.dispose();
  });

  it("a run picked up by continue() keeps the prompt of the run that stopped", async () => {
    const { agent, session, requests } = await scripted([call(10), "fail", call(10), "ok"], {
      compactor: dropAll,
      compactWhen: (turn, n) => n >= 2 && turn !== undefined,
    });
    assert.equal((await session.run("the task")).status, "failed");
    assert.equal((await session.continue()).status, "completed");
    for (const request of requests.slice(3)) assert.deepEqual(conversation(request), ["user:the task"]);
    assert.equal(requests.length, 4);
    await agent.dispose();
  });

  it("a compaction at a resume's start keeps the prompt and the call that waits for its result", async () => {
    const { agent, session, requests } = await scripted([call(10), "ok"], {
      compactor: dropAll,
      ask: true,
      compactWhen: (turn, n) => n === 1 && turn === undefined,
    });
    const paused = await session.run("the task");
    assert.equal(paused.status, "suspended");
    const [pending] = paused.pending ?? [];
    const events: string[] = [];
    for await (const event of session.resume([
      { approvalId: pending?.approvalId ?? assert.fail("no pending call"), outcome: "allow_once" },
    ]))
      events.push(event.type);
    assert.equal(events.at(-1), "run.completed");
    assert.deepEqual(conversation(requests[1]), ["user:the task", "assistant:tool_call", "tool:tool_result"]);
    await agent.dispose();
  });
});

describe("a compaction at the resume of a partly answered round (plan 223 Task 1)", () => {
  it("keeps the round whole, so the last result has its call", async () => {
    const requests: ProviderRequest[] = [];
    const gated: ToolDefinition = { ...big, name: "gated" };
    const agent = await createAgent({
      model,
      packages: [
        providerPackage("p", [
          {
            id: "mock",
            async *generate(request) {
              requests.push(request);
              if (requests.length === 1) {
                yield providerToolCall(toolCallContent("c1", "big", { chars: 10 }));
                yield providerToolCall(toolCallContent("c2", "gated", { chars: 10 }));
              } else yield providerTextDelta("ok");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: { add: [big, gated] },
      slots: { compaction: dropAll },
      hooks: (hooks) => {
        hooks.on("tool.call", (payload) => (payload.name === "gated" ? { ask: "run it?" } : undefined));
        hooks.on("compaction.when", (payload) => ({ compact: requests.length === 1 && payload.turn === undefined }));
      },
    });
    const session = await agent.session({ id: "s", create: true });
    const paused = await session.run("the task");
    assert.equal(paused.status, "suspended");
    const approvalId = paused.pending?.[0]?.approvalId ?? assert.fail("no pending call");
    for await (const _event of session.resume([{ approvalId, outcome: "allow_once" }]));
    assert.deepEqual(conversation(requests[1]), ["user:the task", "assistant:tool_call", "tool:tool_result", "tool:tool_result"]);
    await agent.dispose();
  });
});

/**
 * Compacts a stored branch through its last entry, and returns what it replays: at the start of `continue()`, or between
 * runs with `manual`.
 */
async function compacted(
  specs: readonly Omit<SessionEntry, "id" | "sessionId" | "parentId" | "timestamp">[],
  keep: number[] = [],
  store: SessionStore = createMemorySessionStore(),
  manual = false,
) {
  const entries: SessionEntry[] = [];
  for (const spec of specs) {
    const entry = createSessionEntry({ ...spec, sessionId: "s", parentId: entries.at(-1)?.id } as Parameters<typeof createSessionEntry>[0]);
    await store.append(entry);
    entries.push(entry);
  }
  const compactor: Compactor = {
    ...dropAll,
    compact: async (context) => {
      const result = await dropAll.compact(context);
      const entry = result.entries?.[0] ?? assert.fail("no compaction entry");
      const keepEntryIds = keep.flatMap((index) => entries[index]?.id ?? []);
      return {
        ...result,
        entries: [{ ...entry, data: { throughEntryId: entries.at(-1)?.id, keepEntryIds } }],
      };
    },
  };
  const agent = await createAgent({
    model,
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    slots: { store, compaction: compactor },
    hooks: (hooks) => hooks.on("compaction.when", (payload) => ({ compact: payload.turn === undefined })),
  });
  const session = await agent.session({ id: "s" });
  if (manual) await session.compact();
  else assert.equal((await session.continue()).status, "completed");
  await agent.dispose();
  // A fresh agent reads the store alone, from the compaction on.
  const reader = await createAgent({ model, packages: [mockProvider([])], slots: { store } });
  const replayed = await (await reader.session({ id: "s" })).messages();
  const messages = manual ? replayed : replayed.slice(0, -1);
  await reader.dispose();
  const listed = await store.list("s");
  return {
    roles: messages.map((message) => message.role),
    texts: messages.map((message) => (message.content[0]?.type === "text" ? message.content[0].text : "")),
    data: listed.filter((entry) => entry.kind === "compaction").at(-1)?.data as CompactionEntryData,
    ids: entries.map((entry) => entry.id),
  };
}

const text = (role: "user" | "assistant", value: string) => ({
  kind: "message" as const,
  message: { role, content: [{ type: "text" as const, text: value }] },
});
const asks = { kind: "message" as const, message: { role: "assistant" as const, content: [toolCallContent("c1", "big", {})] } };
const answers = {
  kind: "message" as const,
  message: { role: "tool" as const, content: [{ type: "tool_result" as const, toolCallId: "c1", name: "big", result: "r" }] },
};

describe("which branches keep their input (plan 223 Task 1)", () => {
  it("one that ends on a tool result keeps its prompt, pinned in the checkpoint", async () => {
    const { roles, data, ids } = await compacted([text("user", "old"), text("assistant", "a"), text("user", "task"), asks, answers]);
    assert.deepEqual(roles, ["user"]);
    assert.equal(data.throughEntryId, ids[4]);
    assert.deepEqual(data.keepEntryIds, [ids[2]]);
    assert.deepEqual(data.checkpoint?.pinnedEntryIds, [ids[2]]);
  });

  it("one that ends on a user message ends the cut before it: the entry at throughEntryId is never replayed", async () => {
    const { texts, data, ids } = await compacted([text("user", "old"), text("assistant", "a"), text("user", "task")]);
    assert.deepEqual(texts, ["task"]);
    assert.equal(data.throughEntryId, ids[1]);
  });

  it("a store that only lists its entries (JSONL) replays the same messages", async () => {
    const listOnly = (): SessionStore => {
      const memory = createMemorySessionStore();
      return { append: (entry, options) => memory.append(entry, options), list: (id) => memory.list(id) };
    };
    const branch = [text("user", "old"), text("assistant", "a"), text("user", "task"), asks, answers];
    assert.deepEqual((await compacted(branch, [], listOnly())).texts, ["task"]);
    assert.deepEqual((await compacted(branch.slice(0, 3), [], listOnly())).texts, ["task"]);
  });

  it("one that is a single user message is replayed whole", async () => {
    const { texts, data } = await compacted([text("user", "task")]);
    assert.deepEqual(texts, ["task"]);
    assert.equal(data.throughEntryId, undefined);
  });

  it("a branch with a kept message is left as the compactor cut it", async () => {
    assert.deepEqual((await compacted([text("user", "one"), text("user", "two"), asks, answers], [0])).texts, ["one"]);
  });

  it("a compaction between runs keeps what the compactor kept: the next run brings its own input", async () => {
    const manual = (branch: Parameters<typeof compacted>[0]) => compacted(branch, [], undefined, true);
    assert.deepEqual((await manual([text("user", "task"), text("assistant", "done")])).roles, []);
    assert.deepEqual((await manual([text("user", "task"), text("assistant", "a"), text("user", "failed run")])).roles, []);
    assert.deepEqual((await manual([text("user", "task"), asks, answers])).roles, []);
  });

  it("a compaction between runs keeps a call that still waits for its result", async () => {
    assert.deepEqual((await compacted([text("user", "task"), asks], [], undefined, true)).roles, ["user", "assistant"]);
  });
});

describe("a compaction after one that kept only the prompt (plan 223 Task 1)", () => {
  it("never replays what the earlier one removed, whatever count or budget the default compactor keeps", async () => {
    for (const keepRecentEntries of [undefined, 1, 2, 3]) {
      const { agent, session, requests } = await scripted([call(200), call(64_000), "overflow", "ok"], {
        // The first compaction drops everything, so the prompt alone is pinned; the overflow's one then reads that tail.
        compactWhen: (turn, n) => n === 2 && turn === 3,
        ...(keepRecentEntries === undefined ? {} : { keepRecentEntries }),
        dropFirst: true,
      });
      assert.equal((await session.run("the task")).status, "completed");
      assert.deepEqual(conversation(requests[2]), ["user:the task"]);
      assert.deepEqual(conversation(requests[3]), ["user:the task"], `keepRecentEntries ${keepRecentEntries}`);
      await agent.dispose();
    }
  });
});

describe("the default cut and a run's own entries (plan 223 Task 1)", () => {
  it("never starts the kept tail on a tool result, whatever entry sits between it and its call", () => {
    const entry = (spec: object) => createSessionEntry({ sessionId: "s", ...spec } as Parameters<typeof createSessionEntry>[0]);
    const entries = [
      entry(text("user", "task")),
      entry(asks),
      entry({ kind: "label", label: "suspended" }),
      entry(answers),
      entry(text("assistant", "ok")),
    ];
    assert.equal(resolveKeptStartIndex(entries, { keepRecentEntries: 2 }), 1);
    assert.equal(resolveKeptStartIndex(entries, { keepRecentEntries: 1 }), 4);
  });
});
