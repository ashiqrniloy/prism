/**
 * Plan 225 Task 4: a branch that already holds unanswered tool calls (written by 0.13.0, or by a process
 * that died) reaches the provider with a synthetic result after each such call. The store is not rewritten.
 */
import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { buildHistoryRepair, extendHistoryRepair, repairUnansweredToolCalls } from "../agent-session/history-repair.js";
import {
  type AgentEvent,
  type Message,
  type ModelProvider,
  type ProviderRequest,
  type SessionEntry,
  type SessionStore,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const model = { provider: "mock", model: "demo" } as const;

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistantCalls = (...ids: string[]): Message => ({
  role: "assistant",
  content: ids.map((id) => toolCallContent(id, "echo", {})),
});
const toolResult = (id: string, value = "ok"): Message => ({
  role: "tool",
  content: [{ type: "tool_result", toolCallId: id, name: "echo", result: value }],
});

/** Every request the provider saw, and a text answer for each turn. */
function recordingProvider(requests: ProviderRequest[], firstTurn?: readonly string[]): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate(request) {
      turn += 1;
      requests.push(request);
      if (firstTurn && turn === 1) {
        for (const id of firstTurn) yield { type: "tool_call" as const, call: toolCallContent(id, "echo", {}) };
        yield providerDone();
        return;
      }
      yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

const echo = {
  name: "echo",
  parameters: {},
  execute: (_args: unknown, context: { readonly toolCallId: string }) => ({ toolCallId: context.toolCallId, name: "echo", value: "done" }),
};

function toolRows(request: ProviderRequest | undefined): { readonly id: string; readonly code: string | number | undefined }[] {
  return (request?.messages ?? []).flatMap((message) =>
    message.content.flatMap((block) => (block.type === "tool_result" ? [{ id: block.toolCallId, code: block.error?.code }] : [])),
  );
}

/** Seed `store` with a branch shaped like probe `p2-orphan`: three calls, one result, then more turns. */
async function seed(store: SessionStore, sessionId: string): Promise<readonly SessionEntry[]> {
  const messages: Message[] = [
    user("first"),
    assistantCalls("c1", "c2", "c3"),
    toolResult("c1"),
    user("second"),
    {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    },
  ];
  const entries: SessionEntry[] = [];
  let parentId: string | undefined;
  for (const message of messages) {
    const entry = createSessionEntry({ sessionId, parentId, kind: "message", message });
    entries.push(entry);
    parentId = entry.id;
    await store.append(entry);
  }
  return entries;
}

describe("history repair (plan 225 Task 4)", () => {
  it("legacy_unanswered_calls_are_repaired_in_provider_view", async () => {
    const store = createMemorySessionStore();
    const seeded = await seed(store, "s");
    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model,
      packages: [providerPackage("p", [recordingProvider(requests)])],
      slots: { store },
      tools: { add: [echo] },
    });
    const session = await agent.session({ id: "s" });
    const before = (await store.list("s")).length;
    assert.equal(before, seeded.length);
    const result = await session.run("third");
    assert.equal(result.status, "completed");
    // The provider view answers c2 and c3 right after the call, after c1's real row.
    const messages = requests[0]!.messages;
    const callAt = messages.findIndex((message) => message.role === "assistant" && message.content.some((b) => b.type === "tool_call"));
    assert.deepEqual(
      messages.slice(callAt + 1, callAt + 4).map((message) => message.role),
      ["tool", "tool", "tool"],
    );
    assert.deepEqual(toolRows(requests[0]), [
      { id: "c1", code: undefined },
      { id: "c2", code: "tool_call_interrupted" },
      { id: "c3", code: "tool_call_interrupted" },
    ]);
    // The store gained the new run's entries only, and `messages()` keeps the stored branch.
    const stored = await store.list("s");
    assert.equal(JSON.stringify(stored.slice(0, before)), JSON.stringify(seeded));
    assert.equal(JSON.stringify(stored).includes("tool_call_interrupted"), false);
    assert.equal((await session.messages()).flatMap((m) => m.content).filter((b) => b.type === "tool_result").length, 1);
    await agent.dispose();
  });

  it("history_repaired_event_is_emitted_once_with_ids_only", async () => {
    const store = createMemorySessionStore();
    await seed(store, "s");
    const agent = await createAgent({
      model,
      packages: [providerPackage("p", [recordingProvider([])])],
      slots: { store },
      tools: { add: [echo] },
    });
    const session = await agent.session({ id: "s" });
    const events: AgentEvent[] = [];
    const stream = session.subscribe();
    const pump = (async () => {
      for await (const event of stream) events.push(event);
    })();
    await session.run("third");
    await pump;
    const repaired = events.filter((event) => event.type === "package.event" && event.name === "history.repaired");
    assert.equal(repaired.length, 1);
    const [event] = repaired;
    assert.ok(event?.type === "package.event");
    assert.deepEqual(event.data, { count: 2, callIds: ["c2", "c3"] });
    assert.equal(event.package, "kernel");
    // `run.started` precedes it.
    assert.ok(events.findIndex((e) => e.type === "run.started") < events.indexOf(repaired[0]!));
    await agent.dispose();
  });

  it("repair_is_deterministic_and_prefix_stable", () => {
    const branch = [user("a"), assistantCalls("c1", "c2"), toolResult("c1"), user("b")];
    const first = repairUnansweredToolCalls(branch);
    const second = repairUnansweredToolCalls(branch);
    assert.equal(JSON.stringify(first.messages), JSON.stringify(second.messages));
    assert.deepEqual(first.repaired, ["c2"]);
    // A longer branch keeps the repaired prefix byte for byte.
    const longer = repairUnansweredToolCalls([...branch, { role: "assistant", content: [{ type: "text", text: "x" }] }, user("c")]);
    const prefix = JSON.stringify(first.messages);
    assert.equal(JSON.stringify(longer.messages).startsWith(prefix.slice(0, -1)), true);
  });

  it("answers_a_call_by_any_later_result_and_allocates_nothing_when_clean", () => {
    const clean = [user("a"), assistantCalls("c1"), user("note"), toolResult("c1")];
    const repaired = repairUnansweredToolCalls(clean);
    assert.equal(repaired.messages, clean, "the same array comes back when nothing needs repair");
    assert.deepEqual(repaired.repaired, []);
  });

  it("provider_hosted_calls_are_untouched", () => {
    const hosted: Message = {
      role: "assistant",
      content: [{ ...toolCallContent("h1", "web_search", {}), authority: "provider-hosted" }],
    };
    const branch = [user("a"), hosted, user("b")];
    const repaired = repairUnansweredToolCalls(branch);
    assert.equal(repaired.messages, branch);
    assert.deepEqual(repaired.repaired, []);
  });

  it("resume_does_not_repair_calls_a_suspension_owns", async () => {
    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model,
      packages: [providerPackage("p", [recordingProvider(requests, ["call-1"])])],
      slots: { store: createMemorySessionStore() },
      hooks: askEveryTool(),
      tools: { add: [echo] },
    });
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    for await (const _ of session.resume(first.pending!.map((p) => ({ approvalId: p.approvalId, outcome: "allow_once" as const })))) {
      // drain
    }
    // The only provider request after the resume carries the real result, never a synthetic one.
    assert.deepEqual(toolRows(requests.at(-1)), [{ id: "call-1", code: undefined }]);
    await agent.dispose();
  });

  it("fresh_run_repairs_calls_of_a_pending_suspension", async () => {
    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model,
      packages: [providerPackage("p", [recordingProvider(requests, ["call-1"])])],
      slots: { store: createMemorySessionStore() },
      hooks: askEveryTool(),
      tools: { add: [echo] },
    });
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    // Starting a fresh run abandons the suspension, so its call is answered in the provider view.
    const second = await session.run("never mind");
    assert.equal(second.status, "completed");
    assert.deepEqual(toolRows(requests.at(-1)), [{ id: "call-1", code: "tool_call_interrupted" }]);
    // The abandoned suspension can no longer be resumed.
    let stale: unknown;
    try {
      for await (const _ of session.resume(first.pending!.map((p) => ({ approvalId: p.approvalId, outcome: "allow_once" as const })))) {
        // drain
      }
    } catch (error) {
      stale = error;
    }
    assert.equal((stale as { code?: string } | undefined)?.code, "ERR_PRISM_DECISION_STALE");
    await agent.dispose();
  });
});

describe("incremental history repair (plan 255 Task 11)", () => {
  /** A seeded generator, so a failure names a reproducible seed. */
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };

  it("incremental_repair_equals_full_repair", () => {
    let extended = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = random(seed);
      const entries: { id: string; kind: string; message?: Message }[] = [];
      const calls: string[] = [];
      let state: ReturnType<typeof buildHistoryRepair>["state"] | undefined;
      let counter = 0;
      for (let step = 0; step < 60; step += 1) {
        const roll = next();
        const id = `e${seed}-${step}`;
        if (roll < 0.25) entries.push({ id, kind: "message", message: user(`u${step}`) });
        else if (roll < 0.5) {
          const ids = Array.from({ length: 1 + Math.floor(next() * 3) }, () => `c${seed}-${counter++}`);
          calls.push(...ids);
          const message = assistantCalls(...ids);
          // Now and then a provider-hosted call, which is never repaired.
          if (next() < 0.1) (message.content[0] as { authority?: string }).authority = "provider-hosted";
          entries.push({ id, kind: "message", message });
        } else if (roll < 0.85 && calls.length > 0) {
          // A result for a random earlier call: often the newest (the usual case), sometimes a far older one.
          const target = (next() < 0.7 ? calls.at(-1) : calls[Math.floor(next() * calls.length)]) ?? "";
          entries.push({ id, kind: "message", message: toolResult(target) });
        } else entries.push({ id, kind: "package_state" });

        // Each step is a run start: extend the kept state, or repair whole when it does not extend.
        if (next() < 0.4) continue;
        const messages = entries.flatMap((entry) => (entry.message ? [entry.message] : []));
        const full = repairUnansweredToolCalls(messages);
        let incremental = state && extendHistoryRepair(state, entries, messages);
        if (incremental) extended += 1;
        else {
          const built = buildHistoryRepair(entries, messages);
          state = built.state;
          incremental = built.repair;
        }
        assert.deepEqual(incremental.messages, full.messages, `seed ${seed} step ${step}: provider view`);
        assert.deepEqual(incremental.repaired, full.repaired, `seed ${seed} step ${step}: repaired ids`);
        const seen = new Set<string>();
        repairUnansweredToolCalls(messages, undefined, seen);
        assert.deepEqual([...(state?.callIds ?? [])].sort(), [...seen].sort(), `seed ${seed} step ${step}: call ids`);
      }
    }
    assert.ok(extended > 2_000, `the extension path ran (${extended} times), not only whole repairs`);
  });

  it("a_branch_that_does_not_extend_the_kept_one_is_refused", () => {
    const entries = [
      { id: "a", kind: "message", message: user("one") },
      { id: "b", kind: "message", message: assistantCalls("x") },
    ];
    const { state } = buildHistoryRepair(
      entries,
      entries.map((entry) => entry.message),
    );
    const other = [...entries.slice(0, 1), { id: "c", kind: "message", message: user("sibling") }];
    assert.equal(
      extendHistoryRepair(
        state,
        other,
        other.map((entry) => entry.message),
      ),
      undefined,
      "a checkout to a sibling",
    );
    const compacted = [...entries, { id: "d", kind: "compaction" }];
    assert.equal(
      extendHistoryRepair(
        state,
        compacted,
        entries.map((entry) => entry.message),
      ),
      undefined,
      "a new compaction",
    );
    const answered = [...entries, { id: "e", kind: "message", message: toolResult("x") }];
    assert.equal(
      extendHistoryRepair(
        state,
        answered,
        answered.map((entry) => entry.message),
      ),
      undefined,
      "a result for a repaired call",
    );
    assert.equal(state.entryCount, 2, "a refused extension leaves the state as it was");
  });
});
