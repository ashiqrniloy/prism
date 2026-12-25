// Plan 263 Task 6: journals are bounded. Before: every admitted event wrote an operation record, a reply
// record (up to 64 KiB of text) and control tokens; `prune` read one page of 100 (newest first, so older
// rows were never reached) and was unreachable from `connect*`; the memory checkpoint store ignored
// ownership, limit and order, so `listUnresolved` on the default store returned other owners' ids.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type OwnershipScope, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { checkpointResourceId } from "@arnilo/prism-extensions/store-codecs";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import type { CheckpointStore } from "../checkpoint-contract.js";
import { createChannelDeliveryJournal } from "../delivery.js";
import { type AgentIdentity, ownershipFromIdentity } from "../identity.js";
import { connectSlack, createChannelRuntime } from "../index.js";
import { createMemoryCheckpointStore } from "../memory-stores.js";
import { createChannelStateStore } from "../state.js";
import type { ChannelLimits, ChannelOperationRecord, ChannelOperationState } from "../types.js";

const CONNECTION = "conn-1";
const OLD = "2020-01-01T00:00:00.000Z";

function identity(userId: string, tenantId = "tenant-1"): AgentIdentity {
  return {
    tenantId,
    userId,
    principal: { kind: "user", id: userId },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

async function textAgent() {
  return await createAgent({
    id: "retention-agent",
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerTextDelta("ok");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

async function runtimeOn(checkpoints: CheckpointStore, limits?: ChannelLimits) {
  return createChannelRuntime(await textAgent(), {
    deliver: () => ({ delivered: true }),
    checkpoints,
    ...(limits === undefined ? {} : { limits }),
  });
}

function journalOn(checkpoints: CheckpointStore) {
  return {
    state: createChannelStateStore({ checkpoints, maxJournalRecordBytes: 128 * 1024 }),
    replies: createChannelDeliveryJournal({ checkpoints, maxJournalRecordBytes: 128 * 1024 }),
  };
}

function operation(operationId: string, state: ChannelOperationState, at = OLD): ChannelOperationRecord {
  return {
    operationId,
    eventId: operationId,
    kind: "message",
    connectionId: CONNECTION,
    externalConversationId: "chat-1",
    externalActorId: "actor-1",
    state,
    replyStaged: false,
    attempts: 1,
    createdAt: at,
    updatedAt: at,
  };
}

async function seedOperation(
  checkpoints: CheckpointStore,
  ownership: OwnershipScope,
  operationId: string,
  state: ChannelOperationState,
  at = OLD,
): Promise<void> {
  const created = await journalOn(checkpoints).state.createOperation(
    { ownership, connectionId: CONNECTION, operationId },
    operation(operationId, state, at),
  );
  assert.ok(created !== null);
}

async function countAll(checkpoints: CheckpointStore): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await checkpoints.listCheckpoints({ limit: 1_000, ...(cursor === undefined ? {} : { cursor }) });
    total += page.items.length;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return total;
}

describe("channel journal retention", () => {
  it("sweep_deletes_settled_records_across_scopes_in_pages", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const scopes = ["user-1", "user-2", "user-3", "user-4"].map((user) => ownershipFromIdentity(identity(user)));
    for (let index = 0; index < 10_000; index += 1) {
      await seedOperation(checkpoints, scopes[index % scopes.length] as OwnershipScope, `op-${index}`, "succeeded");
    }
    assert.equal(await countAll(checkpoints), 10_000);

    // Reached from the connect handle: no runtime of its own, no network at connect.
    process.env.TEST_SLACK_BOT_T6 = "xoxb-t6";
    process.env.TEST_SLACK_SIGNING_T6 = "signing-t6";
    const handle = await connectSlack(await textAgent(), {
      token: "env:TEST_SLACK_BOT_T6",
      signingSecret: "env:TEST_SLACK_SIGNING_T6",
      authorize: () => false,
      checkpoints,
      fetch: async () => {
        throw new Error("no network in this test");
      },
    });
    assert.deepEqual(Object.keys(handle.runtime).sort(), ["diagnostics", "listUnresolved", "notify", "prune", "reconcile", "sweep"]);
    const result = await handle.runtime.sweep({ limit: 500 });
    assert.equal(result.deleted, 10_000, "every settled record past retention, in every scope");
    assert.equal(result.retained, 0);
    assert.equal(result.complete, true);
    assert.ok(result.pages >= 20, `read in pages of 500 (${result.pages} pages)`);
    assert.equal(await countAll(checkpoints), 0);
    await handle.close();
  });

  it("sweep_pages_a_durable_store_across_scopes", async () => {
    // The SQLite/Postgres checkpoint stores treat an omitted ownership field as a wildcard and page by
    // offset cursor; the sweep re-reads a page it deleted from, so no row is skipped.
    const persistence = createSqlitePersistence({ filename: ":memory:" });
    try {
      const scopes = ["a", "b", "c"].map((user) => ownershipFromIdentity(identity(user)));
      for (let index = 0; index < 1_200; index += 1) {
        await seedOperation(persistence.checkpoints, scopes[index % 3] as OwnershipScope, `op-${index}`, "succeeded");
      }
      await seedOperation(persistence.checkpoints, scopes[0] as OwnershipScope, "open", "executing");
      const runtime = await runtimeOn(persistence.checkpoints);
      const result = await runtime.sweep({ limit: 250 });
      assert.equal(result.deleted, 1_200);
      assert.equal(result.complete, true);
      assert.equal(await countAll(persistence.checkpoints), 1, "only the unresolved operation is left");
      await runtime.stop();
    } finally {
      persistence.close();
    }
  });

  it("sweep_keeps_a_record_under_a_legal_hold_and_goes_on", async () => {
    const persistence = createSqlitePersistence({ filename: ":memory:" });
    try {
      const { checkpoints, lifecycle } = persistence;
      const ownership = ownershipFromIdentity(identity("a"));
      for (const id of ["op-1", "op-2", "op-3"]) await seedOperation(checkpoints, ownership, id, "succeeded");
      const rows = (await checkpoints.listCheckpoints({ limit: 10 })).items;
      const held = rows[0] as (typeof rows)[number];
      await lifecycle.putLegalHold({ tenantId: "legal", resourceKind: "checkpoint", resourceId: checkpointResourceId(held), reason: "r" });
      const runtime = await runtimeOn(checkpoints);
      const result = await runtime.sweep();
      assert.deepEqual([result.deleted, result.retained, result.complete], [2, 1, true]);
      assert.equal(runtime.diagnostics().storageFailures, 0, "a hold is not a storage failure");
      assert.deepEqual(
        (await checkpoints.listCheckpoints({ limit: 10 })).items.map((row) => row.key),
        [held.key],
      );
      await runtime.stop();
    } finally {
      persistence.close();
    }
  });

  it("sweep_never_deletes_unresolved_work", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { state, replies } = journalOn(checkpoints);
    const alice = ownershipFromIdentity(identity("alice"));
    const bob = ownershipFromIdentity(identity("bob", "tenant-2"));
    await seedOperation(checkpoints, alice, "executing", "executing");
    await seedOperation(checkpoints, bob, "accepted", "accepted");
    await seedOperation(checkpoints, bob, "recent", "succeeded", new Date().toISOString());
    await seedOperation(checkpoints, alice, "settled", "succeeded");
    await seedOperation(checkpoints, alice, "unconfirmed", "succeeded");
    const reply = {
      operationId: "unconfirmed",
      connectionId: CONNECTION,
      externalConversationId: "chat-1",
      kind: "final" as const,
      text: "maybe sent",
      state: "delivery_unknown" as const,
      attempts: 1,
      createdAt: OLD,
      updatedAt: OLD,
    };
    assert.ok((await replies.stage({ ownership: alice, connectionId: CONNECTION, operationId: "unconfirmed" }, reply)) !== null);
    const bindingKey = {
      ownership: bob,
      connectionId: CONNECTION,
      externalConversationId: "chat-2",
      externalActorId: "actor-2",
    };
    assert.ok((await state.createBinding(bindingKey, { sessionId: "s-1", generation: 0, suspended: true, updatedAt: OLD })) !== null);

    const runtime = await runtimeOn(checkpoints);
    const result = await runtime.sweep();
    assert.equal(result.deleted, 1, "only the old settled operation with no reply work");
    assert.equal(await state.loadOperation({ ownership: alice, connectionId: CONNECTION, operationId: "settled" }), null);
    assert.equal(
      (await state.loadOperation({ ownership: alice, connectionId: CONNECTION, operationId: "executing" }))?.record.state,
      "executing",
    );
    assert.equal(
      (await state.loadOperation({ ownership: bob, connectionId: CONNECTION, operationId: "accepted" }))?.record.state,
      "accepted",
    );
    assert.ok((await state.loadOperation({ ownership: bob, connectionId: CONNECTION, operationId: "recent" })) !== null);
    assert.equal(
      (await replies.load({ ownership: alice, connectionId: CONNECTION, operationId: "unconfirmed" }))?.record.state,
      "delivery_unknown",
      "an unconfirmed reply is kept",
    );
    assert.ok(
      (await state.loadOperation({ ownership: alice, connectionId: CONNECTION, operationId: "unconfirmed" })) !== null,
      "and so is its settled operation, so listUnresolved and reconcile still reach it",
    );
    assert.equal(
      (await runtime.listUnresolved({ identity: identity("alice") })).items.find((item) => item.operationId === "unconfirmed")?.replyState,
      "delivery_unknown",
    );
    assert.equal((await state.loadBinding(bindingKey))?.record.suspended, true, "a suspended binding is kept");
    await runtime.stop();
  });

  it("prune_and_list_unresolved_page_by_cursor", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const me = identity("user-1");
    const ownership = ownershipFromIdentity(me);
    // Saved first, so the newest-first listing reaches them only after the 150 recent ones.
    for (let index = 0; index < 120; index += 1) await seedOperation(checkpoints, ownership, `old-${index}`, "succeeded");
    await new Promise((resolve) => setTimeout(resolve, 5)); // store stamps are ms: no tie across the groups
    for (let index = 0; index < 150; index += 1) {
      await seedOperation(checkpoints, ownership, `open-${index}`, "executing", new Date().toISOString());
    }
    const runtime = await runtimeOn(checkpoints, { maxJournalPage: 100 });

    const seen = new Set<string>();
    let pages = 0;
    let cursor: string | undefined;
    do {
      const page = await runtime.listUnresolved({ identity: me, ...(cursor === undefined ? {} : { cursor }) });
      for (const item of page.items) seen.add(item.operationId);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== undefined);
    assert.equal(seen.size, 150, "every unresolved operation, not just the first page");
    assert.equal(pages, 3);

    const first = await runtime.prune({ identity: me });
    assert.equal(first.deleted, 0, "the first page holds only recent, unresolved work");
    assert.ok(first.nextCursor !== undefined, "older rows are reachable by cursor");
    let deleted = first.deleted;
    let next: string | undefined = first.nextCursor;
    let calls = 1;
    while (next !== undefined) {
      const page = await runtime.prune({ identity: me, cursor: next });
      deleted += page.deleted;
      next = page.nextCursor;
      calls += 1;
      assert.ok(calls < 20, "prune terminates");
    }
    assert.equal(deleted, 120, "every old settled operation was reached");
    assert.equal(await countAll(checkpoints), 150);
    await assert.rejects(runtime.prune({ identity: me, cursor: "not-a-cursor" }), RangeError);
    await runtime.stop();
  });

  it("memory_list_checkpoints_honors_ownership_limit_and_order", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const save = (key: string, userId: string) =>
      checkpoints.saveCheckpoint({ namespace: "ns", key, tenantId: "t", userId, version: 1, expectedVersion: 0, value: { key } });
    await save("a", "alice");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await save("b", "alice");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await save("c", "bob");

    const alice = await checkpoints.listCheckpoints({ namespace: "ns", tenantId: "t", userId: "alice" });
    assert.deepEqual(
      alice.items.map((item) => item.key),
      ["b", "a"],
      "only the owner's records, newest first",
    );
    const asc = await checkpoints.listCheckpoints({ namespace: "ns", tenantId: "t", order: "asc" });
    assert.deepEqual(
      asc.items.map((item) => item.key),
      ["a", "b", "c"],
    );
    const first = await checkpoints.listCheckpoints({ namespace: "ns", limit: 2 });
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor !== undefined);
    const second = await checkpoints.listCheckpoints({ namespace: "ns", limit: 2, cursor: first.nextCursor });
    assert.deepEqual(
      second.items.map((item) => item.key),
      ["a"],
    );
    assert.equal(second.nextCursor, undefined);

    // The leak it caused: `listUnresolved` on the default store returned other owners' ids.
    const store = createMemoryCheckpointStore();
    await seedOperation(store, ownershipFromIdentity(identity("bob")), "bobs-op", "executing");
    const runtime = await runtimeOn(store);
    assert.deepEqual((await runtime.listUnresolved({ identity: identity("alice") })).items, []);
    assert.equal((await runtime.listUnresolved({ identity: identity("bob") })).items.length, 1);
    await runtime.stop();
  });

  it("retention_sweep_timer_is_off_by_default_and_runs_when_set", async () => {
    const quiet = createMemoryCheckpointStore();
    await seedOperation(quiet, ownershipFromIdentity(identity("u")), "old", "succeeded");
    const off = await runtimeOn(quiet);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await countAll(quiet), 1, "nothing is deleted unless the host asks");
    await off.stop();

    const swept = createMemoryCheckpointStore();
    await seedOperation(swept, ownershipFromIdentity(identity("u")), "old", "succeeded");
    const on = await runtimeOn(swept, { retentionSweepMs: 10 });
    const deadline = Date.now() + 5_000;
    while ((await countAll(swept)) > 0) {
      assert.ok(Date.now() < deadline, "the timer sweeps");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await on.stop();
    assert.throws(() => createChannelRuntime({} as never, { deliver: () => ({ delivered: true }), limits: { retentionSweepMs: 0 } }));
  });
});
