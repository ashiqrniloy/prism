import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Decision,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  type SessionAppendOptions,
  type SessionEntry,
  type SessionStore,
  type ToolDefinition,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { storeConformance } from "../testing/store-conformance.js";

/** Plan 272 Task 15: `SessionAppendOptions.signal`, and which of the session's own appends carry the run's signal. */

const MODEL = { provider: "mock", model: "demo" } as const;
const OTHER_MODEL = { provider: "mock", model: "other" } as const;

interface AppendCall {
  readonly entry: SessionEntry;
  readonly signal?: AbortSignal;
}

/** A memory store that records each append and runs `before` right before the store sees it. */
function recordingStore(before?: (entry: SessionEntry) => void): { store: SessionStore; inner: SessionStore; calls: AppendCall[] } {
  const inner = createMemorySessionStore();
  const calls: AppendCall[] = [];
  const store: SessionStore = {
    ...inner,
    append: async (entry: SessionEntry, options?: SessionAppendOptions) => {
      calls.push({ entry, signal: options?.signal });
      before?.(entry);
      await inner.append(entry, options);
    },
  };
  return { store, inner, calls };
}

const textOf = (entry: SessionEntry): string =>
  (entry.message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** Tool calls `names` on the first turn (`call_0`, `call_1`, ...), then text. */
function toolThenText(...names: string[]): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn === 1) {
        for (const [index, name] of names.entries()) yield { type: "tool_call" as const, call: toolCallContent(`call_${index}`, name, {}) };
        yield providerDone();
        return;
      }
      yield providerTextDelta("finished");
      yield providerDone();
    },
  };
}

function tool(name: string, run: () => void | Promise<void>): ToolDefinition {
  return {
    name,
    execute: async (_args, context) => {
      await run();
      return { toolCallId: context.toolCallId, name, value: `${name} done` };
    },
  };
}

const toolResults = (entries: readonly SessionEntry[]) =>
  entries.flatMap((entry) => (entry.message?.content ?? []).flatMap((part) => (part.type === "tool_result" ? [part] : [])));

describe("append signal: store contract (plan 272 Task 15)", () => {
  it("aborted_append_writes_nothing: memory", async () => {
    const store = createMemorySessionStore();
    const entry: SessionEntry = { id: "e1", sessionId: "s", timestamp: "2026-01-01T00:00:00.000Z", kind: "label", label: "one" };
    const reason = new Error("stop");
    await assert.rejects(store.append(entry, { signal: AbortSignal.abort(reason), idempotencyKey: "k" }), (error) => error === reason);
    assert.deepEqual(await store.list("s"), []);
    // The rejection used neither the id nor the key.
    await store.append(entry, { signal: new AbortController().signal, idempotencyKey: "k" });
    assert.equal((await store.list("s")).length, 1);
  });

  it("store_conformance_append_signal: memory", async () => {
    await storeConformance(createMemorySessionStore);
    const ignoring = (): SessionStore => {
      const inner = createMemorySessionStore();
      return { ...inner, append: (entry, options) => inner.append(entry, options && { ...options, signal: undefined }) };
    };
    await assert.rejects(() => storeConformance(ignoring), /\[append-signal\]/);
  });
});

describe("append signal: the session's own appends (plan 272 Task 15)", () => {
  it("only_model_change_steered_input_and_compaction_carry_the_run_signal", async () => {
    const { store, calls } = recordingStore();
    let steer!: () => void;
    const agent = await createAgent({
      model: MODEL,
      packages: [providerPackage("p", [toolThenText("work")])],
      slots: { store },
      durability: "turn",
      compaction: { thresholdEntries: 1 },
      tools: { add: [tool("work", () => steer())] },
    });
    const session = await agent.session({ limits: { maxRuns: 5 } });
    steer = () => session.steer("steered");
    const result = await session.run("hello", { model: OTHER_MODEL });
    assert.equal(result.status, "completed");
    const signalled = new Set(
      calls.filter((call) => call.signal).map((call) => (textOf(call.entry) === "steered" ? "steered" : call.entry.kind)),
    );
    assert.deepEqual([...signalled].sort(), ["compaction", "model_change", "steered"]);
    const plain = new Set(calls.filter((call) => !call.signal).map((call) => call.entry.kind));
    for (const kind of ["message", "run_checkpoint", "session_limits"] as const) assert.ok(plain.has(kind), `${kind} must carry no signal`);
  });

  it("a_result_after_an_abort_is_stored_and_undispatched_calls_are_answered", async () => {
    let ran = 0;
    let abort!: () => void;
    // The abort lands after the first tool finished and right before its result is written.
    const { store } = recordingStore((entry) => {
      if (toolResults([entry]).some((part) => part.toolCallId === "call_0")) abort();
    });
    const agent = await createAgent({
      model: MODEL,
      packages: [providerPackage("p", [toolThenText("first", "second")])],
      slots: { store },
      tools: { add: [tool("first", () => {}), tool("second", () => void (ran += 1))] },
    });
    const session = await agent.session({ limits: { maxRuns: 5 } });
    abort = () => session.abort(new Error("stop"));
    const result = await session.run("hello");
    assert.equal(result.status, "aborted");
    assert.equal(ran, 0);
    const entries = await store.list(session.id);
    const results = toolResults(entries);
    assert.deepEqual(
      results.map((part) => part.toolCallId),
      ["call_0", "call_1"],
    );
    assert.match(JSON.stringify(results[0]), /first done/, "the tool ran, so its result is stored");
    assert.match(JSON.stringify(results[1]), /not dispatched/);
    assert.ok(
      entries.some((entry) => entry.kind === "session_limits"),
      "session_limits is stored after an abort",
    );
  });

  it("an_abort_at_the_model_change_still_stores_the_input", async () => {
    let abort!: () => void;
    const { store, inner } = recordingStore((entry) => {
      if (entry.kind === "model_change") abort();
    });
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("p", [toolThenText()])], slots: { store } });
    const session = await agent.session();
    abort = () => session.abort(new Error("stop"));
    const result = await session.run("hello", { model: OTHER_MODEL });
    assert.equal(result.status, "aborted");
    const entries = await inner.list(session.id);
    assert.equal(
      entries.some((entry) => entry.kind === "model_change"),
      false,
    );
    assert.deepEqual(entries.filter((entry) => entry.message?.role === "user").map(textOf), ["hello"]);
  });

  for (const [label, reason] of [
    ["an Error", new Error("stop")],
    ["a string", "stop"],
  ] as const) {
    it(`an_abort_before_a_steered_append_drops_it_and_the_next_run_works (${label} as reason)`, async () => {
      const controller = new AbortController();
      const { store, inner } = recordingStore((entry) => {
        if (textOf(entry) === "steered") controller.abort(reason);
      });
      let steer!: () => void;
      const agent = await createAgent({
        model: MODEL,
        packages: [providerPackage("p", [toolThenText("work")])],
        slots: { store },
        tools: { add: [tool("work", () => steer())] },
      });
      const session = await agent.session();
      steer = () => session.steer("steered");
      const result = await session.run("hello", { signal: controller.signal });
      assert.equal(result.status, "aborted");
      assert.equal(
        (await inner.list(session.id)).some((entry) => textOf(entry) === "steered"),
        false,
      );
      const next = await session.run("again");
      assert.equal(next.status, "completed");
      assert.deepEqual((await inner.list(session.id)).filter((entry) => entry.message?.role === "user").map(textOf), ["hello", "again"]);
      assert.equal(
        (await session.messages()).some((message) => JSON.stringify(message).includes("steered")),
        false,
      );
    });
  }

  it("an_abort_before_a_compaction_append_writes_no_compaction_entry", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const { store, inner } = recordingStore((entry) => {
      if (entry.kind === "compaction") controller.abort(reason);
    });
    const agent = await createAgent({ model: MODEL, packages: [providerPackage("p", [toolThenText()])], slots: { store } });
    const session = await agent.session();
    await session.run("hello");
    const before = (await inner.list(session.id)).length;
    await assert.rejects(session.compact({ signal: controller.signal }), (error) => error === reason);
    assert.equal((await inner.list(session.id)).length, before);
    assert.equal((await session.run("again")).status, "completed");
  });

  it("an_abort_before_the_resume_claim_leaves_the_suspension_resumable", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    let ran = 0;
    let armed = false;
    const { store, inner } = recordingStore((entry) => {
      if (armed && entry.kind === "run_checkpoint") controller.abort(reason);
    });
    const agent = await createAgent({
      model: MODEL,
      packages: [providerPackage("p", [toolThenText("work")])],
      slots: { store },
      hooks: (registrar) => {
        askEveryTool()(registrar);
      },
      tools: { add: [tool("work", () => void (ran += 1))] },
    });
    const session = await agent.session();
    const suspended = await session.run("hello");
    assert.equal(suspended.status, "suspended");
    const decisions: Decision[] = (suspended.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" }));
    armed = true;
    const drain = async (signal?: AbortSignal) => {
      let last: string | undefined;
      for await (const event of session.resume(decisions, signal ? { signal } : {})) last = event.type;
      return last;
    };
    const before = (await inner.list(session.id)).length;
    await assert.rejects(drain(controller.signal), (error) => error === reason);
    assert.equal((await inner.list(session.id)).length, before, "no claim was written");
    assert.equal(ran, 0);
    armed = false;
    assert.equal(await drain(), "run.completed");
    assert.equal(ran, 1);
  });
});
