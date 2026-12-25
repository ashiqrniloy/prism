// Plan 267 Task 6: a journal that throws is a storage failure, never a version conflict, an absent
// record or "nothing to do". Each case below used to be reported as one of those.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { type AgentIdentity, ownershipFromIdentity } from "../identity.js";
import { createChannelRuntime, createChannelStateStore } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { CHANNEL_JOURNAL_NAMESPACES } from "../state.js";
import type { ChannelInboundEvent, ChannelReply } from "../types.js";

const CONNECTION = "tg-1";

function identity(): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "user", id: "user-1" },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

function event(overrides: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent {
  return {
    connectionId: CONNECTION,
    externalConversationId: "chat-1",
    externalActorId: "user-1",
    eventId: "1",
    text: "hello",
    ...overrides,
  };
}

async function agent(): Promise<Agent> {
  return await createAgent({
    id: "channel-agent",
    model: { provider: "mock", model: "demo" },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("answer");
            yield providerDone();
          },
        },
      ]),
    ],
    slots: { store: createMemorySessionStore() },
  });
}

type Fault = { namespace: string; error: () => Error } | undefined;

/** A memory checkpoint store whose saves and lists in one namespace fail while `fault` is set. */
function faultyCheckpoints(): { checkpoints: CheckpointStore; setFault: (fault: Fault) => void } {
  const inner = createMemoryCheckpointStore();
  let fault: Fault;
  const checkpoints: CheckpointStore = {
    ...inner,
    loadCheckpoint: (input) => inner.loadCheckpoint(input),
    deleteCheckpoint: (input) => inner.deleteCheckpoint(input),
    async saveCheckpoint(input) {
      if (fault !== undefined && input.namespace === fault.namespace) throw fault.error();
      return inner.saveCheckpoint(input);
    },
    async listCheckpoints(input) {
      if (fault !== undefined && input?.namespace === fault.namespace) throw fault.error();
      return inner.listCheckpoints(input);
    },
  };
  return { checkpoints, setFault: (next) => (fault = next) };
}

function conflict(): Error {
  const error = new Error("version moved");
  error.name = "CheckpointConflictError";
  return error;
}

describe("channel journal errors are not conflicts", () => {
  it("runtime_admit_new_command_conflict_is_not_a_storage_failure", async () => {
    const { checkpoints, setFault } = faultyCheckpoints();
    const delivered: ChannelReply[] = [];
    const runtime = createChannelRuntime(await agent(), {
      authorize: () => ({ identity: identity(), grantRevision: "rev-1" }),
      deliver: (reply) => {
        delivered.push(reply);
        return { delivered: true };
      },
      checkpoints,
    });
    assert.equal((await runtime.admit(event())).status, "accepted");
    await runtime.drain();

    setFault({ namespace: CHANNEL_JOURNAL_NAMESPACES.binding, error: conflict });
    await runtime.admit(event({ eventId: "2", text: "/new" }));
    assert.equal(runtime.diagnostics().storageFailures, 0, "a lost compare-and-swap is not a storage failure");
    assert.ok(delivered.some((reply) => reply.text.includes("changed meanwhile")));

    setFault({ namespace: CHANNEL_JOURNAL_NAMESPACES.binding, error: () => new Error("disk full") });
    assert.deepEqual(await runtime.admit(event({ eventId: "3", text: "/new" })), { status: "denied", reason: "unavailable" });
    assert.equal(runtime.diagnostics().storageFailures, 1);
    setFault(undefined);
    await runtime.stop();
  });

  it("runtime_reconcile_store_outage_is_unavailable_not_conflict", async () => {
    const { checkpoints, setFault } = faultyCheckpoints();
    const journal = createChannelStateStore({ checkpoints, maxJournalRecordBytes: 64 * 1024 });
    const keyInput = { ownership: ownershipFromIdentity(identity()), connectionId: CONNECTION, operationId: "op-1" };
    const created = await journal.createOperation(keyInput, {
      operationId: "op-1",
      state: "accepted",
      updatedAt: new Date().toISOString(),
    } as never);
    assert.ok(created);
    const runtime = createChannelRuntime(await agent(), {
      authorize: () => ({ identity: identity(), grantRevision: "rev-1" }),
      deliver: () => ({ delivered: true }),
      checkpoints,
    });
    setFault({ namespace: CHANNEL_JOURNAL_NAMESPACES.operation, error: () => new Error("disk full") });
    const result = await runtime.reconcile({
      identity: identity(),
      connectionId: CONNECTION,
      operationId: "op-1",
      expectedVersion: created.version,
    });
    assert.equal(result.status, "unavailable");
    assert.equal(runtime.diagnostics().storageFailures, 1);

    // An unreadable operation list rejects instead of saying nothing needs attention.
    await assert.rejects(runtime.listUnresolved({ identity: identity() }), /disk full/);
    setFault(undefined);
    await runtime.stop();
  });
});
