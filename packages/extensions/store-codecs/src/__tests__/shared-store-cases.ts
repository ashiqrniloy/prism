// Plan 261 Task 16: one suite over the lease, checkpoint and lifecycle stores both SQL stores now build from the
// shared implementation (`lease-store.ts`, `checkpoint-store.ts`, `lifecycle-store.ts`). The SQLite leg runs in
// parity.test.ts and the live Postgres leg in store-postgres/src/__tests__/postgres-integration.test.ts. Every
// answer must be the same on both stores, so an expected value here is the contract, not one store's output.
import assert from "node:assert/strict";
import type { ProductionPersistenceStore, SessionEntry, SessionStore } from "@arnilo/prism";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import { CHECKPOINT_CONFLICT_CODE } from "../checkpoint.js";
import { LEASE_CONFLICT_CODE } from "../lease.js";
import type { PersistenceLifecycleStore } from "../lifecycle.js";

export interface SharedStoreUnderTest extends SessionStore {
  readonly appendSession: NonNullable<ProductionPersistenceStore["appendSession"]>;
  readonly leases: LeaseStore;
  readonly checkpoints: CheckpointStore;
  readonly lifecycle: PersistenceLifecycleStore;
}

const A = { tenantId: "tenant-a", userId: "user-a" } as const;
const B = { tenantId: "tenant-b", userId: "user-b" } as const;
const OLD = "2020-01-01T00:00:00.000Z";
const POLICY = { id: "p", createdAt: OLD } as const;

const rejectsWithCode = async (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => (error as { code?: unknown }).code === code);

function sessionEntry(id: string, sessionId: string, owner: typeof A | typeof B): SessionEntry {
  return {
    id,
    sessionId,
    timestamp: OLD,
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: id }] },
    metadata: { ...owner },
  } as SessionEntry;
}

async function leases(store: SharedStoreUnderTest): Promise<void> {
  const lease = await store.leases.tryAcquireLease({ namespace: "jobs", key: "k", ownerId: "w1", ttlMs: 60_000, ...A });
  assert.ok(lease);
  assert.equal(lease.fencingToken, 1);
  assert.equal(lease.tenantId, A.tenantId);
  assert.ok(Date.parse(lease.expiresAt) > Date.parse(lease.acquiredAt));
  // Held by w1: a second owner in the same scope gets no lease; another scope fails closed.
  assert.equal(await store.leases.tryAcquireLease({ namespace: "jobs", key: "k", ownerId: "w2", ttlMs: 60_000, ...A }), null);
  await rejectsWithCode(
    store.leases.tryAcquireLease({ namespace: "jobs", key: "k", ownerId: "w2", ttlMs: 60_000, ...B }),
    LEASE_CONFLICT_CODE,
  );
  await rejectsWithCode(store.leases.getLease({ namespace: "jobs", key: "k", ...B }), LEASE_CONFLICT_CODE);
  const renewed = await store.leases.renewLease({ namespace: "jobs", key: "k", ownerId: "w1", token: lease.token, ttlMs: 120_000, ...A });
  assert.ok(renewed);
  assert.equal(renewed.fencingToken, 1);
  assert.equal(await store.leases.renewLease({ namespace: "jobs", key: "k", ownerId: "w1", token: "wrong", ttlMs: 1_000, ...A }), null);
  assert.equal((await store.leases.getLease({ namespace: "jobs", key: "k", ...A }))?.ownerId, "w1");
  assert.equal(await store.leases.releaseLease({ namespace: "jobs", key: "k", ownerId: "w1", token: lease.token, ...A }), true);
  assert.equal(await store.leases.getLease({ namespace: "jobs", key: "k", ...A }), null);
  // A released lease is taken again with the next fencing token.
  const next = await store.leases.tryAcquireLease({ namespace: "jobs", key: "k", ownerId: "w2", ttlMs: 60_000, ...A });
  assert.equal(next?.fencingToken, 2);
}

async function checkpoints(store: SharedStoreUnderTest): Promise<void> {
  const saved = await store.checkpoints.saveCheckpoint({
    namespace: "wf",
    key: "run-1",
    version: 1,
    fencingToken: 3,
    category: "workflow",
    value: { step: 1, note: "text" },
    metadata: { source: "suite" },
    ...A,
  });
  assert.deepEqual(
    { ...saved, createdAt: typeof saved.createdAt, updatedAt: typeof saved.updatedAt },
    {
      namespace: "wf",
      key: "run-1",
      version: 1,
      fencingToken: 3,
      value: { step: 1, note: "text" },
      category: "workflow",
      tenantId: A.tenantId,
      userId: A.userId,
      createdAt: "string",
      updatedAt: "string",
      metadata: { source: "suite" },
    },
  );
  // A JSON string value round-trips as a string on both stores.
  await store.checkpoints.saveCheckpoint({ namespace: "wf", key: "run-2", version: 1, value: "plain", category: "other", ...A });
  assert.equal((await store.checkpoints.loadCheckpoint({ namespace: "wf", key: "run-2", ...A }))?.value, "plain");
  await rejectsWithCode(
    store.checkpoints.saveCheckpoint({ namespace: "wf", key: "run-1", version: 1, fencingToken: 3, value: {}, ...A }),
    CHECKPOINT_CONFLICT_CODE,
  );
  await rejectsWithCode(
    store.checkpoints.saveCheckpoint({ namespace: "wf", key: "run-1", version: 2, fencingToken: 2, value: {}, ...A }),
    CHECKPOINT_CONFLICT_CODE,
  );
  await rejectsWithCode(
    store.checkpoints.saveCheckpoint({ namespace: "wf", key: "run-1", version: 2, expectedVersion: 5, fencingToken: 3, value: {}, ...A }),
    CHECKPOINT_CONFLICT_CODE,
  );
  // A foreign scope is a CAS miss on save and a miss on load and delete.
  await rejectsWithCode(
    store.checkpoints.saveCheckpoint({ namespace: "wf", key: "run-1", version: 9, fencingToken: 9, value: {}, ...B }),
    CHECKPOINT_CONFLICT_CODE,
  );
  assert.equal(await store.checkpoints.loadCheckpoint({ namespace: "wf", key: "run-1", ...B }), null);
  assert.equal(await store.checkpoints.deleteCheckpoint({ namespace: "wf", key: "run-1", ...B }), false);
  const updated = await store.checkpoints.saveCheckpoint({
    namespace: "wf",
    key: "run-1",
    version: 2,
    expectedVersion: 1,
    fencingToken: 3,
    category: "workflow",
    value: { step: 2 },
    ...A,
  });
  assert.equal(updated.createdAt, saved.createdAt);
  assert.equal(updated.version, 2);
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await store.checkpoints.listCheckpoints({ namespace: "wf", keyPrefix: "run-", limit: 1, cursor, ...A });
    pages.push(page.items.map((item) => item.key));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(pages.flat().sort(), ["run-1", "run-2"]);
  assert.deepEqual(
    (await store.checkpoints.listCheckpoints({ category: ["workflow"], ...A })).items.map((item) => item.key),
    ["run-1"],
  );
  assert.equal(await store.checkpoints.deleteCheckpoint({ namespace: "wf", key: "run-1", ...A }), true);
  assert.equal(await store.checkpoints.loadCheckpoint({ namespace: "wf", key: "run-1", ...A }), null);
}

async function lifecycle(store: SharedStoreUnderTest): Promise<void> {
  for (const [id, sessionId, owner] of [
    ["a-1", "sess-a1", A],
    ["a-2", "sess-a2", A],
    ["a-3", "sess-a3", A],
    ["b-1", "sess-b1", B],
  ] as const) {
    await store.append(sessionEntry(id, sessionId, owner));
    // Last activity in the past, so retention discovery sees the session as expired.
    await store.appendSession({ id: sessionId, createdAt: OLD, updatedAt: OLD });
  }
  const hold = await store.lifecycle.putLegalHold({
    ...A,
    resourceKind: "session",
    resourceId: "sess-a2",
    reason: "litigation",
    createdBy: "ops",
    metadata: { ticket: "T-1" },
  });
  assert.deepEqual((await store.lifecycle.listLegalHolds({ ...A })).items, [hold]);
  assert.deepEqual((await store.lifecycle.listLegalHolds({ ...B })).items, []);
  assert.deepEqual((await store.lifecycle.listLegalHolds({ ...A, resourceKind: "session", resourceId: "sess-a2" })).items, [hold]);
  assert.deepEqual((await store.lifecycle.listLegalHolds({ ...A, resourceId: "sess-a1" })).items, []);
  assert.deepEqual((await store.lifecycle.exportUnderHold({ ...A })).items, [
    { holdId: hold.id, resourceKind: "session", resourceId: "sess-a2", reason: "litigation", createdAt: hold.createdAt, redacted: true },
  ]);
  await rejectsWithCode(store.lifecycle.releaseLegalHold({ ...B, id: hold.id }), "ERR_PRISM_LIFECYCLE_OWNERSHIP");

  // Discovery: scope A only, the held session skipped in SQL, one session per page.
  const deleted: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.lifecycle.applyRetention({ ...A, policy: { ...POLICY, maxAgeDays: 1 }, limit: 1, cursor });
    deleted.push(...page.deleted);
    assert.deepEqual(page.skippedHeld, []);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(deleted.sort(), ["sess-a1", "sess-a3"]);
  // Named candidates: the held one is reported, a foreign one is in no field.
  assert.deepEqual(await store.lifecycle.applyRetention({ ...A, policy: POLICY, candidates: ["sess-a2", "sess-b1"] }), {
    deleted: [],
    skippedHeld: ["sess-a2"],
  });
  assert.equal(await store.lifecycle.releaseLegalHold({ ...A, id: hold.id }), true);
  assert.equal(await store.lifecycle.releaseLegalHold({ ...A, id: hold.id }), false);
  assert.deepEqual((await store.lifecycle.applyRetention({ ...A, policy: POLICY, candidates: ["sess-a2"] })).deleted, ["sess-a2"]);

  // Quotas: one row per owner and kind, atomic consume, fail closed past the limit.
  await rejectsWithCode(store.lifecycle.consumeTenantQuota({ ...A, resourceKind: "run" }), "ERR_PRISM_LIFECYCLE_QUOTA");
  assert.equal((await store.lifecycle.setTenantQuota({ ...A, resourceKind: "run", limit: 3 })).limit, 3);
  assert.equal((await store.lifecycle.consumeTenantQuota({ ...A, resourceKind: "run", delta: 2 })).used, 2);
  await rejectsWithCode(store.lifecycle.consumeTenantQuota({ ...A, resourceKind: "run", delta: 2 }), "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED");
  await rejectsWithCode(store.lifecycle.setTenantQuota({ ...A, resourceKind: "run", limit: 1 }), "ERR_PRISM_LIFECYCLE_QUOTA");
  const quota = await store.lifecycle.getTenantQuota({ ...A, resourceKind: "run" });
  assert.deepEqual({ ...quota, updatedAt: typeof quota?.updatedAt }, { ...A, resourceKind: "run", limit: 3, used: 2, updatedAt: "string" });
  assert.equal(await store.lifecycle.getTenantQuota({ ...B, resourceKind: "run" }), null);
}

/** `lifecycle_suite_passes_on_both_stores_through_shared_implementation`: leases, checkpoints, holds, retention, quotas. */
export async function assertSharedStoresConform(store: SharedStoreUnderTest): Promise<void> {
  await leases(store);
  await checkpoints(store);
  await lifecycle(store);
}
