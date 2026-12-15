/**
 * Plan 255 Task 6 (kernel-run K9, K13, K14): a refused operation changes nothing. `checkout()` during a run throws,
 * a refused concurrent `run()` emits no event into the live run, and a refused `resume()` writes no claim entry,
 * leaves its suspension resumable and leaves the loaded skills as they were.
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
  SessionClosedError,
  type SessionEntry,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

const allow = (result: RunResult): Decision[] =>
  (result.pending ?? []).map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const }));

async function drain(stream: AsyncIterable<AgentEvent>): Promise<void> {
  for await (const _event of stream) {
    // drain
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Turn 1 answers; turn 2 calls `hold`, whose execution waits for `release()`; turn 3 answers. */
function heldToolAgent() {
  let turn = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const executing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const agent = createAgent({
    model: MODEL,
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn === 2) {
              yield { type: "tool_call" as const, call: toolCallContent("call-hold", "hold", {}) };
              yield providerDone();
              return;
            }
            yield providerTextDelta(`answer ${turn}`);
            yield providerDone();
          },
        },
      ]),
    ],
    tools: {
      add: [
        {
          name: "hold",
          parameters: { type: "object", properties: {} },
          execute: async (_args: JsonObject, context: { toolCallId: string }) => {
            started();
            await held;
            return { toolCallId: context.toolCallId, name: "hold", value: "held" };
          },
        },
      ],
    },
  });
  return { agent, release, executing };
}

/** One gated tool call per run pair (suspends), text after; skill `b` is in the registry. */
function gated(store: ReturnType<typeof createMemorySessionStore>) {
  let turn = 0;
  return createAgent({
    id: "guard-agent",
    model: MODEL,
    slots: { store },
    hooks: askEveryTool(),
    skills: { add: [{ name: "b", description: "Skill b", instructions: "Do b." }] },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            turn += 1;
            if (turn % 2 === 1) {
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
          execute: async (_args: JsonObject, context: { toolCallId: string }) => ({
            toolCallId: context.toolCallId,
            name: "write",
            value: "done",
          }),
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

/** The stored suspension says it had loaded skill `b`. */
const withSkillB = (state: JsonObject): JsonObject => ({
  ...state,
  sessionState: { ...((state.sessionState as JsonObject | undefined) ?? {}), loadedSkillNames: ["b"] },
});

const claims = async (store: ReturnType<typeof createMemorySessionStore>) =>
  (await store.list("s")).filter((entry) => entry.kind === "run_checkpoint").length;

describe("session run guards (plan 255 Task 6)", () => {
  // Probe p5 (g): today the checkout lands and the branch ends `user, tool, assistant`.
  it("checkout_during_run_is_refused", async () => {
    const { agent, release, executing } = heldToolAgent();
    const session = await (await agent).session();
    await session.run("first");
    const firstUser = (await session.entries()).find((entry) => entry.kind === "message" && entry.message?.role === "user");
    assert.ok(firstUser);

    const second = session.run("second");
    await executing;
    await delay(30);
    const leafBefore = session.leafId;
    await assert.rejects(session.checkout(firstUser.id), /already has an active run/);
    assert.equal(session.leafId, leafBefore, "the leaf is unchanged");
    release();
    const result = await second;
    assert.equal(result.status, "completed");
    const roles = (await session.messages()).map((message) => message.role);
    assert.deepEqual(roles, ["user", "assistant", "user", "assistant", "tool", "assistant"]);
    await (await agent).dispose();
  });

  it("refused_concurrent_run_emits_no_event", async () => {
    const { agent, release, executing } = heldToolAgent();
    const session = await (await agent).session();
    await session.run("first");
    const events: AgentEvent[] = [];
    const subscription = session.subscribe({ acrossRuns: true });
    const collecting = (async () => {
      for await (const event of subscription) events.push(event);
    })();

    const live = session.run("second");
    await executing;
    await assert.rejects(session.run("concurrent"), /already has an active run/);
    release();
    const result = await live;
    assert.equal(result.status, "completed");
    await session.close();
    await collecting;
    const foreign = events.filter((event) => "runId" in event && event.runId !== result.runId);
    assert.deepEqual(
      foreign.map((event) => event.type),
      [],
      "no event under the refused run's id",
    );
    assert.equal(events.filter((event) => event.type === "run.failed").length, 0);
    await (await agent).dispose();
  });

  it("refused_resume_leaves_loaded_skills_and_suspension", async () => {
    const store = tamperingStore(withSkillB);
    const writer = await (await gated(store)).session({ id: "s", create: true });
    const first = await writer.run("go");
    assert.equal(first.status, "suspended");
    const agent = await gated(store);
    const session = await agent.session({ id: "s" });
    const skillsBefore = session.getLoadedSkillNames?.() ?? [];
    assert.ok(!skillsBefore.includes("b"));
    const entriesBefore = (await store.list("s")).length;

    // `RunOptions.model` on a durable run was refused inside `executeRun`, after the claim and the restore.
    await assert.rejects(drain(session.resume(allow(first), { model: MODEL })), AgentRunStateError);
    assert.deepEqual(session.getLoadedSkillNames?.() ?? [], skillsBefore, "loaded skills unchanged");
    assert.equal((await store.list("s")).length, entriesBefore, "no claim entry");
    assert.equal(await claims(store), 0);
    assert.equal((session as unknown as { hasActiveRun(): boolean }).hasActiveRun(), false);

    await drain(session.resume(allow(first)));
    assert.ok(session.getLoadedSkillNames?.().includes("b"), "the valid resume restores the stored skills");
    assert.equal(await claims(store), 1);
    await agent.dispose();
  });

  it("concurrent_run_cannot_claim_between_resume_check_and_start", async () => {
    const store = createMemorySessionStore();
    const agent = await gated(store);
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");

    const resuming = drain(session.resume(allow(first)));
    await assert.rejects(session.run("concurrent"), /already has an active run/);
    await assert.rejects(session.checkout(undefined), /already has an active run/);
    await resuming;
    assert.equal(await claims(store), 1);
    const next = await session.run("after");
    assert.equal(next.status, "suspended", "the session takes the next run");
    await agent.dispose();
  });

  it("refused_resume_on_fingerprint_drift_leaves_state", async () => {
    const store = tamperingStore((state) => withSkillB({ ...state, fingerprint: "drifted" }));
    const writer = await (await gated(store)).session({ id: "s", create: true });
    const first = await writer.run("go");
    const agent = await gated(store);
    const session = await agent.session({ id: "s" });
    const skillsBefore = session.getLoadedSkillNames?.() ?? [];
    const entriesBefore = (await store.list("s")).length;

    await assert.rejects(drain(session.resume(allow(first))), /fingerprint mismatch/);
    assert.deepEqual(session.getLoadedSkillNames?.() ?? [], skillsBefore);
    assert.equal((await store.list("s")).length, entriesBefore);
    const next = await session.run("another");
    assert.notEqual(next.status, "failed", "the session is not held");
    await agent.dispose();
  });

  // Amended by Task 4: a `close()` that begins while `prepareResume` awaits is refused before the claim.
  it("close_during_resume_prepare_writes_no_claim", async () => {
    const store = createMemorySessionStore();
    const agent = await gated(store);
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    const entriesBefore = (await store.list("s")).length;

    const resuming = drain(session.resume(allow(first)));
    const closing = session.close();
    await assert.rejects(resuming, SessionClosedError);
    await closing;
    assert.equal((await store.list("s")).length, entriesBefore, "no claim entry");
    await agent.dispose();
  });
});
