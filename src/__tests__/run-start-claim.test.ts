/**
 * Plan 255 Task 3 (kernel-run K5, K15): a run claims the session only after every step that can throw,
 * a corrupt stored state fails `resume()` before any state changes, and a resumed run's wall counter
 * continues from the stored value.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  AgentRunStateError,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Decision,
  type JsonObject,
  providerDone,
  providerTextDelta,
  type RunResult,
  type SessionEntry,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

interface Internals {
  hasActiveRun(): boolean;
  runScope?: { limits: { snapshot(): { wallTimeMs: number } } };
  resolvedSessionLimits: Record<string, unknown>;
}
const internals = (session: object) => session as unknown as Internals;

const allow = (result: RunResult): Decision[] =>
  (result.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const }));

async function drain(stream: AsyncIterable<AgentEvent>): Promise<void> {
  for await (const _event of stream) {
    // drain
  }
}

/** One gated tool call on the first turn of each run pair, text after. `firstTurnDelayMs` delays the asking turn. */
function gated(options: { firstTurnDelayMs?: number; onExecute?: () => void } = {}) {
  let turn = 0;
  return (store: ReturnType<typeof createMemorySessionStore>) =>
    createAgent({
      id: "claim-agent",
      model: MODEL,
      slots: { store },
      hooks: askEveryTool(),
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (turn % 2 === 1) {
                if (options.firstTurnDelayMs) await new Promise((resolve) => setTimeout(resolve, options.firstTurnDelayMs));
                yield { type: "tool_call" as const, call: toolCallContent(`call-${turn}`, "write", { value: "ok" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("finished");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: {
        add: [
          {
            name: "write",
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: async (_args: JsonObject, context: { toolCallId: string }) => {
              options.onExecute?.();
              return { toolCallId: context.toolCallId, name: "write", value: "done" };
            },
          },
        ],
      },
    });
}

/** A memory store that rewrites the state of every `suspended_run` entry it is given. */
function tamperingStore(rewrite: (state: JsonObject) => JsonObject) {
  const store = createMemorySessionStore();
  const append = store.append.bind(store);
  store.append = (entry: SessionEntry) => {
    if (entry.kind !== "suspended_run") return append(entry);
    const data = entry.data as JsonObject;
    return append({ ...entry, data: { ...data, state: rewrite(data.state as JsonObject) } } as SessionEntry);
  };
  return store;
}

describe("run start claim (plan 255 Task 3)", () => {
  // Probe p4 (c). The handle is open before the corrupt suspension lands, so the open's own parse cannot
  // catch it: `resume()` is the first reader.
  it("malformed_deadline_does_not_wedge_the_session", async () => {
    const make = gated();
    const store = tamperingStore((state) => ({ ...state, deadlineAt: "not-a-date" }));
    const writer = await (await make(store)).session({ id: "s", create: true });
    const agent = await make(store);
    const session = await agent.session({ id: "s", create: true });
    const first = await writer.run("go");
    assert.equal(first.status, "suspended");

    const before = (await store.list("s")).length;
    await assert.rejects(drain(session.resume(allow(first))), (error: unknown) => {
      assert.ok(error instanceof AgentRunStateError);
      assert.match((error as Error).message, /Malformed agent run deadline/);
      return true;
    });
    assert.equal(internals(session).hasActiveRun(), false);
    assert.equal((await store.list("s")).length, before, "a refused resume writes no claim");
    const next = await session.run("another");
    assert.notEqual(next.status, "failed");
    await agent.dispose();
  });

  it("negative_counter_fails_resume_before_any_claim", async () => {
    const make = gated();
    const store = tamperingStore((state) => ({ ...state, counters: { ...(state.counters as JsonObject), turns: -1 } }));
    const writer = await (await make(store)).session({ id: "s", create: true });
    const agent = await make(store);
    const session = await agent.session({ id: "s", create: true });
    const first = await writer.run("go");
    const before = (await store.list("s")).length;
    await assert.rejects(drain(session.resume(allow(first))), /Malformed agent run counters/);
    assert.equal(internals(session).hasActiveRun(), false);
    assert.equal((await store.list("s")).length, before);
    await agent.dispose();
  });

  it("corrupt_suspension_fails_the_open", async () => {
    const make = gated();
    const store = tamperingStore((state) => ({ ...state, deadlineAt: "not-a-date" }));
    const first = await (await (await make(store)).session({ id: "s", create: true })).run("go");
    assert.equal(first.status, "suspended");
    await assert.rejects((await make(store)).session({ id: "s" }), AgentRunStateError);
  });

  it("tracker_throw_leaves_no_active_run_or_listener", async () => {
    const agent = await gated()(createMemorySessionStore());
    const session = await agent.session();
    // Force `new RunLimitTracker` to throw after every refusal has passed: an invalid session deadline.
    const runtime = internals(session);
    const original = runtime.resolvedSessionLimits;
    runtime.resolvedSessionLimits = { ...original, deadline: "not-a-date" };

    const caller = new AbortController();
    let listeners = 0;
    const add = caller.signal.addEventListener.bind(caller.signal);
    const remove = caller.signal.removeEventListener.bind(caller.signal);
    caller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      listeners += 1;
      add(...args);
    }) as AbortSignal["addEventListener"];
    caller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      listeners -= 1;
      remove(...args);
    }) as AbortSignal["removeEventListener"];

    await assert.rejects(session.run("go", { signal: caller.signal }), /Session limit deadline is invalid/);
    assert.equal(runtime.hasActiveRun(), false);
    assert.equal(listeners, 0, "no abort listener left on the caller's signal");

    runtime.resolvedSessionLimits = original;
    const next = await session.run("again");
    assert.equal(next.status, "suspended", "the session takes the next run");
    await agent.dispose();
  });

  it("resumed_run_wall_counter_continues", async () => {
    let session: object | undefined;
    let observed: number | undefined;
    const make = gated({
      firstTurnDelayMs: 60,
      onExecute: () => {
        observed = internals(session!).runScope?.limits.snapshot().wallTimeMs;
      },
    });
    const store = createMemorySessionStore();
    const agent = await make(store);
    session = await agent.session({ id: "s", create: true });
    const first = await (session as Awaited<ReturnType<typeof agent.session>>).run("go");
    assert.equal(first.status, "suspended");
    const suspended = [...(await store.list("s"))].reverse().find((entry) => entry.kind === "suspended_run");
    assert.ok(suspended, "the run stored its suspension");
    const stored = ((suspended.data as JsonObject).state as { counters: { wallTimeMs: number } }).counters.wallTimeMs;
    assert.ok(stored >= 50, `stored wall counter ${stored}`);

    await drain((session as Awaited<ReturnType<typeof agent.session>>).resume(allow(first)));
    assert.ok(observed !== undefined && observed >= stored, `resumed wall counter ${observed} starts at ${stored}`);
    await agent.dispose();
  });
});
