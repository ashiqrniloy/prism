/**
 * Plan 241 Task 9: one approval is one execution, and one suspension resumes once.
 * S1: a resumed `allow_once` answers its pending entry once; a later call that repeats the id and arguments asks again.
 * K1: a resume claims the suspension with a tip-checked `run_checkpoint`; a second resumer fails `ERR_PRISM_DECISION_STALE`.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  AgentDecisionError,
  type AgentEvent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type Decision,
  type HookRegistrar,
  type JsonObject,
  type LoopStrategy,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  type RunResult,
  type SessionEntry,
  type SessionStore,
  type ToolCallContent,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

const decide = (result: RunResult, outcome: Decision["outcome"] = "allow_once"): Decision[] =>
  (result.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome }));

/** Drains a stream; the events seen before a rejection stay in `events`. */
async function drain(stream: AsyncIterable<AgentEvent>, events: AgentEvent[] = []): Promise<AgentEvent[]> {
  for await (const event of stream) events.push(event);
  return events;
}

/** Emits `call_0 write {value:"ok"}` for the first `repeats` turns, then text. Shared across agents ("processes"). */
function repeatingProvider(repeats: number, id = "call_0"): ModelProvider {
  let turn = 0;
  return {
    id: "mock",
    async *generate() {
      turn += 1;
      if (turn <= repeats) {
        yield { type: "tool_call" as const, call: toolCallContent(id, "write", { value: "ok" }) };
        yield providerDone();
        return;
      }
      yield providerTextDelta("finished");
      yield providerDone();
    },
  };
}

function harness(
  options: {
    readonly provider?: ModelProvider;
    readonly store?: SessionStore;
    readonly loop?: LoopStrategy;
    readonly hooks?: (registrar: HookRegistrar) => void;
    readonly durability?: "turn";
    readonly toolDelayMs?: number;
    /** Declared effects let a round of `write` calls run in parallel (plan 226 Task 4). */
    readonly parallel?: boolean;
  } = {},
) {
  const executed: JsonObject[] = [];
  const store = options.store ?? createMemorySessionStore();
  const provider = options.provider ?? repeatingProvider(1);
  const build = () =>
    createAgent({
      id: "resume-once",
      model: MODEL,
      slots: { store, ...(options.loop ? { loop: options.loop } : {}) },
      ...(options.durability ? { durability: options.durability } : {}),
      hooks: (registrar) => {
        askEveryTool()(registrar);
        options.hooks?.(registrar);
      },
      packages: [providerPackage("p", [provider])],
      tools: {
        add: [
          {
            name: "write",
            ...(options.parallel ? { effects: ["write" as const] } : {}),
            parameters: { type: "object", properties: { value: { type: "string" } } },
            execute: async (args: JsonObject, context: { readonly toolCallId: string }) => {
              executed.push(args);
              if (options.toolDelayMs) await new Promise((resolve) => setTimeout(resolve, options.toolDelayMs));
              return { toolCallId: context.toolCallId, name: "write", value: "done" };
            },
          },
        ],
      },
    });
  return { build, store, executed };
}

/** A custom per-run loop that reaches tools only through `executeTools`. */
const executeToolsLoop: LoopStrategy = {
  name: "execute-tools",
  revision: "1",
  state: "run",
  async run(run) {
    for (;;) {
      const turn = await run.turn();
      if (turn.toolCalls.length === 0) return;
      const results = await run.executeTools(turn.toolCalls);
      if (results.some((result) => result.error?.code === "approval_pending")) return;
    }
  },
};

const isStale = (error: unknown): boolean => error instanceof AgentDecisionError && error.code === "ERR_PRISM_DECISION_STALE";

describe("one approval is one execution (plan 241 Task 9, S1)", () => {
  for (const [label, loop] of [
    ["default loop", undefined],
    ["custom loop calling executeTools", executeToolsLoop],
  ] as const) {
    it(`allow_once_runs_once_when_the_provider_repeats_the_call_id (${label})`, async () => {
      const { build, executed } = harness({ provider: repeatingProvider(3), ...(loop ? { loop } : {}) });
      const session = await (await build()).session({ id: "s", create: true });
      const first = await session.run("go");
      assert.equal(first.status, "suspended");
      const events = await drain(session.resume(decide(first)));
      assert.equal(executed.length, 1, "one allow_once, one execution");
      assert.equal(events.at(-1)?.type, "run.suspended", "the repeated call asks again");
      assert.equal(events.filter((event) => event.type === "decision.pending").length, 1);
    });
  }

  it("parallel_approved_calls_still_execute_once_each", async () => {
    // Plan 255 Task 8: three approved calls of one parallel-capable round each spend their own entry in
    // the consumed-approval set when they execute; the provider then repeats all three ids, which ask again.
    let turn = 0;
    const ids = ["p1", "p2", "p3"];
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn <= 2) {
          for (const id of ids) yield { type: "tool_call" as const, call: toolCallContent(id, "write", { value: id }) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("finished");
        yield providerDone();
      },
    };
    const { build, executed } = harness({ provider, parallel: true });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    assert.equal(first.pending?.length, 3);
    const events = await drain(session.resume(decide(first)));
    assert.deepEqual(executed.map((args) => args.value).sort(), ["p1", "p2", "p3"], "each approved call runs once");
    assert.equal(events.at(-1)?.type, "run.suspended", "the repeated calls ask again");
    // The re-suspension holds only the new asks: resuming it runs each repeated call once more, never the first three again.
    const asked = events.filter((event) => event.type === "decision.pending").at(-1);
    assert.equal(asked?.type === "decision.pending" ? asked.decisions.length : 0, 3);
    const again =
      asked?.type === "decision.pending"
        ? asked.decisions.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const }))
        : [];
    const final = await drain(session.resume(again));
    assert.equal(final.at(-1)?.type, "run.completed");
    assert.equal(executed.length, 6);
  });

  it("a_loop_that_re_executes_the_replayed_call_asks_again", async () => {
    // Plan 255 Task 8: executing a resumed entry spends it (`beforeExecute`). A custom loop that hands the
    // replayed call to `executeTools` again is a fresh call: it asks, it does not reuse the `allow_once`.
    let firstCalls: readonly ToolCallContent[] = [];
    const replayingLoop: LoopStrategy = {
      name: "re-execute",
      revision: "1",
      state: "run",
      async run(run) {
        if (firstCalls.length > 0) {
          await run.executeTools(firstCalls);
          return;
        }
        const turn = await run.turn();
        firstCalls = turn.toolCalls;
        await run.executeTools(turn.toolCalls);
      },
    };
    const { build, executed } = harness({ loop: replayingLoop });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    const events = await drain(session.resume(decide(first)));
    assert.equal(executed.length, 1, "one allow_once, one execution");
    assert.equal(events.at(-1)?.type, "run.suspended", "the re-executed call asks again");
  });

  it("legacy_pending_runs_once_and_does_not_ride_a_re_suspension", async () => {
    // Plan 255 Task 8: a pre-0.0.25 suspension holds one `pending` call. Its replay spends it in the
    // consumed-approval set; the next suspension stores only the new asks, never the legacy call.
    const store = createMemorySessionStore();
    const append = store.append.bind(store);
    let legacyCallId: string | undefined;
    store.append = async (entry: SessionEntry, options) => {
      if (entry.kind === "suspended_run" && legacyCallId === undefined) {
        const data = entry.data as { state: { pendingCalls?: { call: { id: string } }[]; interruption?: object } };
        const call = data.state.pendingCalls![0]!.call;
        legacyCallId = call.id;
        // The legacy shape: one `pending` call, its approval id is the call id, no stored decision list.
        const interruption = { ...data.state.interruption, pendingDecisions: undefined };
        const state = { ...data.state, interruption, pendingCalls: undefined, pending: { call, status: "ready" } };
        return append({ ...entry, data: { ...data, state } } as SessionEntry, options);
      }
      return append(entry, options);
    };
    const { build, executed } = harness({ store, provider: repeatingProvider(2) });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    const events = await drain(session.resume([{ approvalId: legacyCallId!, outcome: "allow_once" }]));
    assert.equal(executed.length, 1, "the legacy call runs once");
    assert.equal(events.at(-1)?.type, "run.suspended", "the repeated call asks again");
    const suspensions = (await store.list("s")).filter((entry) => entry.kind === "suspended_run");
    const latest = suspensions.at(-1)?.data as { state: { pending?: unknown; pendingCalls?: unknown[] } };
    assert.equal(latest.state.pending, undefined, "the spent legacy call is not carried forward");
    assert.equal(latest.state.pendingCalls?.length, 1);
  });

  it("rewrite_in_round_two_still_matches_the_resumed_decision", async () => {
    // A `tool.call` handler that always moves the call: the pending entry holds the rewritten call, and the
    // replay's gate rewrites again, so the resumed decision still matches inside the replay.
    const { build, executed } = harness({
      hooks: (registrar) => registrar.on("tool.call", () => ({ rewrite: { value: "moved" } })),
    });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    const events = await drain(session.resume(decide(first)));
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.deepEqual(executed, [{ value: "moved" }]);
  });

  it("sticky_allow_for_run_still_applies_after_replay", async () => {
    const { build, executed } = harness({ provider: repeatingProvider(3) });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    const events = await drain(session.resume(decide(first, "allow_for_run")));
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.equal(executed.length, 3, "allow_for_run stays sticky for the run");
  });
});

describe("one suspension resumes once (plan 241 Task 9, K1)", () => {
  it("two_handles_resume_once", async () => {
    const { build, executed } = harness({ toolDelayMs: 20 });
    const first = await (await (await build()).session({ id: "s", create: true })).run("go");
    const a = await (await build()).session({ id: "s" });
    const b = await (await build()).session({ id: "s" });
    const seen: [AgentEvent[], AgentEvent[]] = [[], []];
    const outcomes = await Promise.allSettled([drain(a.resume(decide(first)), seen[0]), drain(b.resume(decide(first)), seen[1])]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.flatMap((outcome, index) => (outcome.status === "rejected" ? [{ reason: outcome.reason, index }] : []));
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const [loser] = rejected;
    assert.ok(loser && isStale(loser.reason), String(loser?.reason));
    assert.deepEqual(seen[loser.index], [], "the loser emits nothing, not even decision.resolved");
    assert.equal(executed.length, 1);
    const winner = (fulfilled[0] as PromiseFulfilledResult<AgentEvent[]>).value;
    assert.equal(winner.at(-1)?.type, "run.completed");
  });

  it("same_handle_concurrent_resume_is_refused", async () => {
    const { build, executed } = harness({ toolDelayMs: 20 });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    const seen: [AgentEvent[], AgentEvent[]] = [[], []];
    const outcomes = await Promise.allSettled([
      drain(session.resume(decide(first)), seen[0]),
      drain(session.resume(decide(first)), seen[1]),
    ]);
    assert.deepEqual(
      outcomes.map((outcome) => outcome.status),
      ["fulfilled", "rejected"],
    );
    assert.ok(isStale((outcomes[1] as PromiseRejectedResult).reason));
    assert.deepEqual(seen[1], []);
    assert.equal(executed.length, 1);
  });

  it("checkout_to_a_resumed_suspension_cannot_resume_it_again", async () => {
    const { build, executed } = harness();
    const agent = await build();
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    await drain(session.resume(decide(first)));
    assert.equal(executed.length, 1);
    const suspension = (await session.entries()).find((entry) => entry.kind === "suspended_run");
    assert.ok(suspension);
    // A handle on the old leaf sees the suspension as its tip; the claim is still a tip append, so it conflicts.
    const old = await agent.session({ id: "s", leafId: suspension.id });
    await assert.rejects(drain(old.resume(decide(first))), isStale);
    assert.equal(executed.length, 1);
  });

  it("the_claim_is_a_running_checkpoint_on_the_branch", async () => {
    const { build } = harness();
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    await drain(session.resume(decide(first)));
    const entries = await session.entries();
    const suspension = entries.findIndex((entry) => entry.kind === "suspended_run");
    const claim = entries[suspension + 1];
    assert.ok(claim);
    assert.equal(claim.kind, "run_checkpoint");
    assert.equal(claim.runId, first.runId);
    assert.equal(claim.parentId, entries[suspension]?.id);
    const data = claim.data as { readonly status?: string; readonly pendingCalls?: unknown };
    assert.equal(data.status, "running");
    assert.equal(data.pendingCalls, undefined, "the claim carries no pending calls");
  });

  it("crash_after_claim_continues_not_resumes", async () => {
    const store = createMemorySessionStore();
    const { build, executed } = harness({ store, durability: "turn" });
    const first = await (await (await build()).session({ id: "s", create: true })).run("go");
    assert.equal(first.status, "suspended");

    // The process "dies" after the tool ran, before its result row lands: the claim is the tip.
    const append = store.append.bind(store);
    let dead = false;
    store.append = async (entry: SessionEntry, options) => {
      if (dead || (entry.kind === "message" && entry.message?.role === "tool")) {
        dead = true;
        throw new Error("process died");
      }
      return append(entry, options);
    };
    const crashed = await (await build()).session({ id: "s" });
    await drain(crashed.resume(decide(first))).catch(() => undefined);
    assert.equal(executed.length, 1);
    assert.equal((await store.list("s")).at(-1)?.kind, "run_checkpoint", "the claim is the tip");
    store.append = append;

    const reopened = await (await build()).session({ id: "s" });
    await assert.rejects(drain(reopened.resume(decide(first))), isStale);
    const continued = await reopened.continue();
    assert.equal(continued.status, "completed");
    assert.equal(continued.runId, first.runId, "continue restores the claim under the suspended run's id");
    assert.equal(executed.length, 1, "the approved call is never re-executed");
    const toolRow = (await reopened.entries()).find((entry) => entry.kind === "message" && entry.message?.role === "tool");
    const result = toolRow?.kind === "message" ? toolRow.message?.content[0] : undefined;
    assert.ok(result?.type === "tool_result");
    assert.match(
      String((result as { readonly error?: { readonly code?: string } }).error?.code),
      /tool_call_(interrupted|outcome_unknown)/,
    );
  });

  it("a_recovered_store_keeps_the_result_of_a_call_that_ran", async () => {
    // The store fails one append (the tool row) and recovers: the run fails, but the row it writes for the call
    // that ran is the call's real result, not `tool_call_not_dispatched`, and `continue()` never re-runs it.
    const store = createMemorySessionStore();
    const { build, executed } = harness({ store });
    const session = await (await build()).session({ id: "s", create: true });
    const first = await session.run("go");
    const append = store.append.bind(store);
    let fail = true;
    store.append = async (entry: SessionEntry, options) => {
      if (fail && entry.kind === "message" && entry.message?.role === "tool") {
        fail = false;
        throw new Error("store blip");
      }
      return append(entry, options);
    };
    await drain(session.resume(decide(first))).catch(() => undefined);
    assert.equal(executed.length, 1);
    const toolRows = (await store.list("s")).filter((entry) => entry.kind === "message" && entry.message?.role === "tool");
    assert.equal(toolRows.length, 1);
    const block = toolRows[0]?.kind === "message" ? toolRows[0].message?.content[0] : undefined;
    assert.ok(block?.type === "tool_result");
    assert.equal((block as { readonly error?: unknown }).error, undefined, "the real result, not a synthetic failure");
    const reopened = await (await build()).session({ id: "s" });
    const continued = await reopened.continue();
    assert.equal(continued.status, "completed");
    assert.equal(executed.length, 1);
  });
});
