import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Pool, QueryResult } from "pg";
import { createPostgresCheckpointStore } from "../checkpoints.js";
import { createPostgresLeaseStore } from "../leases.js";
import { createPostgresPersistence } from "../persistence.js";

function fakePool(handler: (sql: string, params?: readonly unknown[]) => Promise<Partial<QueryResult>>): {
  pool: Pool;
  queries: string[];
} {
  const queries: string[] = [];
  const emitter = new EventEmitter();
  const pool = Object.assign(emitter, {
    query: async (sql: string, params?: readonly unknown[]) => {
      queries.push(sql);
      const res = await handler(sql, params);
      return { rows: [], rowCount: 0, ...res } as QueryResult;
    },
    end: async () => undefined,
  });
  return { pool: pool as unknown as Pool, queries };
}

describe("postgres lease and checkpoint table setup (Phase 21 Part I Task 4)", () => {
  it("failed_lease_setup_is_retried", async () => {
    let setupAttempts = 0;
    const { pool, queries } = fakePool(async (sql) => {
      if (sql.includes("CREATE TABLE")) {
        setupAttempts += 1;
        if (setupAttempts === 1) throw new Error("transient pg_type race");
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });

    const leases = createPostgresLeaseStore(pool, "prism");
    await assert.rejects(() => leases.getLease({ namespace: "ns", key: "k" }), /transient pg_type race/);
    assert.equal(setupAttempts, 1);

    // Next call retries setup instead of replaying the rejected promise.
    const result = await leases.getLease({ namespace: "ns", key: "k" });
    assert.equal(result, null);
    assert.equal(setupAttempts, 2);

    // Once ready succeeds, subsequent calls reuse the resolved promise.
    await leases.getLease({ namespace: "ns", key: "k2" });
    assert.equal(setupAttempts, 2);
    assert.equal(queries.filter((q) => q.includes("CREATE TABLE")).length, 2);
  });

  it("failed_checkpoint_setup_is_retried", async () => {
    let setupAttempts = 0;
    const { pool, queries } = fakePool(async (sql) => {
      if (sql.includes("CREATE TABLE")) {
        setupAttempts += 1;
        if (setupAttempts === 1) throw new Error("transient checkpoint setup failure");
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });

    const checkpoints = createPostgresCheckpointStore(pool, "prism");
    await assert.rejects(() => checkpoints.loadCheckpoint({ namespace: "ns", key: "k" }), /transient checkpoint setup failure/);
    assert.equal(setupAttempts, 1);

    const result = await checkpoints.loadCheckpoint({ namespace: "ns", key: "k" });
    assert.equal(result, null);
    assert.equal(setupAttempts, 2);

    await checkpoints.loadCheckpoint({ namespace: "ns", key: "k2" });
    assert.equal(setupAttempts, 2);
    assert.equal(queries.filter((q) => q.includes("CREATE TABLE")).length, 2);
  });

  it("persistence_lease_store_skips_table_setup", async () => {
    const { pool, queries } = fakePool(async () => ({ rows: [], rowCount: 0 }));
    const persistence = await createPostgresPersistence({ pool, schema: "prism", skipMigrations: true });
    try {
      assert.equal(await persistence.leases.getLease({ namespace: "ns", key: "k" }), null);
      assert.equal(await persistence.checkpoints.loadCheckpoint({ namespace: "ns", key: "k" }), null);
      assert.deepEqual(
        queries.filter((sql) => /\b(CREATE|ALTER)\b/i.test(sql)),
        [],
        "persistence-owned lease and checkpoint stores must not issue DDL",
      );
      assert.equal(queries.length, 2);
    } finally {
      await persistence.close();
    }
  });
});
