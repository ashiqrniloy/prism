// Plan 263 Task 8: notify finds a stored route after a restart and refuses an ambiguous one.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, type ModelProvider, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { AgentIdentity } from "../identity.js";
import { createChannelRuntime } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import type { ChannelAuthorization, ChannelInboundEvent, ChannelReply, ChannelRuntime } from "../types.js";

const CONNECTION = "tg-1";
const CHAT = "chat-1";

function identity(userId = "user-1"): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId,
    principal: { kind: "user", id: userId },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

/** Every actor maps to `user-1`, as when one person reaches the bot from two accounts. */
const grant = (): ChannelAuthorization => ({ identity: identity(), grantRevision: "rev-1", notifications: true });

const provider: ModelProvider = {
  id: "mock",
  async *generate() {
    yield providerTextDelta("answer");
    yield providerDone();
  },
};

async function agent(): Promise<Agent> {
  return await createAgent({
    id: "notify-agent",
    model: { provider: "mock", model: "demo" },
    packages: [providerPackage("test-provider", [provider])],
    slots: { store: createMemorySessionStore() },
  });
}

function runtimeOn(
  target: Agent,
  checkpoints: ReturnType<typeof createMemoryCheckpointStore>,
): { runtime: ChannelRuntime; delivered: ChannelReply[] } {
  const delivered: ChannelReply[] = [];
  const runtime = createChannelRuntime(target, {
    authorize: grant,
    deliver: (reply) => {
      delivered.push(reply);
      return { delivered: true };
    },
    checkpoints,
  });
  return { runtime, delivered };
}

function message(externalActorId: string, eventId: string): ChannelInboundEvent {
  return { connectionId: CONNECTION, externalConversationId: CHAT, externalActorId, eventId, text: "hello" };
}

const notice = (notifyId: string) => ({
  identity: identity(),
  connectionId: CONNECTION,
  externalConversationId: CHAT,
  notifyId,
  text: "Build finished",
});

describe("plan 263 Task 8: notify routes", () => {
  it("notify_after_restart_finds_stored_route", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const target = await agent();
    const before = runtimeOn(target, checkpoints);
    assert.equal((await before.runtime.admit(message("actor-a", "1"))).status, "accepted");
    await before.runtime.drain();
    await before.runtime.stop();

    // A new process: nothing in memory, the binding only in the journal.
    const after = runtimeOn(target, checkpoints);
    const outcome = await after.runtime.notify(notice("job-1"));
    await after.runtime.drain();

    assert.equal(outcome.status, "accepted");
    assert.equal(after.delivered.length, 1);
    assert.equal(after.delivered[0]?.text, "Build finished");
    assert.equal(after.delivered[0]?.externalConversationId, CHAT);
    await after.runtime.stop();
  });

  it("notify_with_two_routes_is_refused_as_ambiguous", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const target = await agent();
    const live = runtimeOn(target, checkpoints);
    for (const [actor, id] of [
      ["actor-a", "1"],
      ["actor-b", "2"],
    ] as const) {
      assert.equal((await live.runtime.admit(message(actor, id))).status, "accepted");
      await live.runtime.drain();
    }
    const sent = live.delivered.length;

    assert.deepEqual(await live.runtime.notify(notice("job-2")), { status: "denied", reason: "ambiguous_route" });
    await live.runtime.drain();
    assert.equal(live.delivered.length, sent, "an ambiguous notice reaches nobody");
    await live.runtime.stop();

    // The same refusal from the journal alone, after a restart.
    const restarted = runtimeOn(target, checkpoints);
    assert.deepEqual(await restarted.runtime.notify(notice("job-3")), { status: "denied", reason: "ambiguous_route" });
    assert.equal(restarted.delivered.length, 0);
    await restarted.runtime.stop();
  });
});
