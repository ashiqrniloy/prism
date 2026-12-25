import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type ModelProvider } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { createChannelRuntime } from "../index.js";
import type { ChannelAuthorization, ChannelAuthorizeInput, ChannelReply } from "../types.js";

function authorize(input: ChannelAuthorizeInput): ChannelAuthorization {
  return {
    identity: {
      tenantId: "acme",
      userId: input.externalActorId,
      principal: { kind: "user", id: input.externalActorId },
      scopes: ["chat"],
      issuedAt: new Date(0).toISOString(),
      verified: true,
    },
    grantRevision: "1",
  };
}

async function slowAgent(started: () => void) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      started();
      await Promise.race([
        released,
        new Promise<void>((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      ]);
      yield providerTextDelta("finished");
      yield providerDone();
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("slow-channel", [provider])],
  });
  return { agent, release };
}

describe("channel host lifecycle", () => {
  it("channel_stops_receiving_while_draining", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { agent, release } = await slowAgent(started);
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 100 });
    const replies: ChannelReply[] = [];
    const runtime = createChannelRuntime(agent, {
      authorize,
      deliver: (reply) => {
        replies.push(reply);
        return { delivered: true };
      },
      lifecycle,
    });
    const event = (id: string) => ({
      connectionId: "slack-1",
      externalConversationId: "T1:D1",
      externalActorId: "U1",
      eventId: id,
      text: "hi",
    });
    assert.equal((await runtime.admit(event("one"))).status, "accepted");
    await running;
    const draining = lifecycle.drain();
    const refused = await runtime.admit(event("two"));
    assert.deepEqual(refused, { status: "denied", reason: "stopped" });
    release();
    const result = await draining;
    assert.equal(result.aborted, 0);
    assert.equal(result.finished, 1);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.text, "finished");
    await runtime.stop();
    await agent.dispose();
  });
});
