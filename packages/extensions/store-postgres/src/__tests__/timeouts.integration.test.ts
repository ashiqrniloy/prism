import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createSessionEntry } from "@arnilo/prism";
import { createMemoryHostKms } from "@arnilo/prism-extensions/keyring";
import { Pool } from "pg";
import { DATA_KEY_LOCK_NAMESPACE, dataKeyAdvisoryLockKey, HOLD_LOCK_NAMESPACE } from "../identifiers.js";
import {
  createPostgresPersistence,
  MIGRATION_LOCK_NAMESPACE,
  type PostgresPersistence,
  type PostgresPersistenceOptions,
  qualifyTable,
  schemaAdvisoryLockKey,
} from "../index.js";

const url = process.env.PRISM_TEST_POSTGRES_URL as string;
const describeLive = url ? describe : describe.skip;
const pg = createRequire(import.meta.url)("pg") as { Pool: typeof Pool };

/** Longer than every timeout under test. The timeouts leave a busy machine room for the statements that must pass. */
const BLOCKED_MS = 3_500;
const TIMEOUTS = { statementTimeoutMs: 2_000, lockTimeoutMs: 500, queryTimeoutMs: 3_000 };

interface Live {
  readonly schema: string;
  /** A pool of the test's own, without timeouts. */
  readonly admin: Pool;
  /** Opens a store and answers the pools it created. */
  open(options?: Partial<PostgresPersistenceOptions>): Promise<{ store: PostgresPersistence; pools: Pool[] }>;
  /** Holds an advisory lock for {@link BLOCKED_MS} while `run` runs. */
  whileLocked(lock: readonly [number, number], run: () => Promise<void>): Promise<void>;
}

async function withLive(run: (live: Live) => Promise<void>): Promise<void> {
  const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
  const admin = new Pool({ connectionString: url, max: 4 });
  const stores: PostgresPersistence[] = [];
  try {
    await run({
      schema,
      admin,
      async open(options = {}) {
        const pools: Pool[] = [];
        const real = pg.Pool;
        pg.Pool = class extends real {
          constructor(config?: ConstructorParameters<typeof Pool>[0]) {
            super(config);
            pools.push(this);
          }
        };
        try {
          const store = await createPostgresPersistence({ connectionString: url, schema, ...options });
          stores.push(store);
          return { store, pools };
        } finally {
          pg.Pool = real;
        }
      },
      async whileLocked(lock, work) {
        const client = await admin.connect();
        try {
          await client.query("SELECT pg_advisory_lock($1, $2)", [...lock]);
          const unlock = new Promise((resolve) => setTimeout(resolve, BLOCKED_MS)).then(() =>
            client.query("SELECT pg_advisory_unlock($1, $2)", [...lock]),
          );
          await Promise.all([work(), unlock]);
        } finally {
          client.release(true);
        }
      },
    });
  } finally {
    for (const store of stores) await store.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
}

const entry = (id: string, sessionId: string, timestamp?: string) =>
  createSessionEntry({ id, sessionId, kind: "label", label: id, metadata: { tenantId: "t1" }, ...(timestamp && { timestamp }) });

describeLive("postgres store timeouts", () => {
  it("statement_timeout_applies_to_new_clients", () =>
    withLive(async ({ open }) => {
      const { store, pools } = await open({ ...TIMEOUTS, readConnectionString: url, poolMax: 3 });
      assert.equal(pools.length, 2);
      for (const pool of pools) {
        const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
        try {
          for (const client of clients) {
            assert.equal((await client.query("SHOW statement_timeout")).rows[0].statement_timeout, "2s");
            assert.equal((await client.query("SHOW lock_timeout")).rows[0].lock_timeout, "500ms");
          }
        } finally {
          for (const client of clients) client.release();
        }
        await assert.rejects(pool.query("SELECT pg_sleep(10)"), { code: "57014" });
      }
      assert.ok((store.metrics().pool?.total ?? 0) >= 2);
    }));

  it("lock_timeout_bounds_a_blocked_append_and_the_store_works_afterwards", () =>
    withLive(async ({ open, admin, schema }) => {
      const { store } = await open(TIMEOUTS);
      await store.append(entry("e1", "s1"));
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT 1 FROM ${qualifyTable(schema, "prism_sessions")} WHERE id = 's1' FOR UPDATE`);
        await assert.rejects(store.append(entry("e2", "s1")), { code: "55P03" });
        // A transaction of several statements: rolled back, and its connection is usable again.
        await assert.rejects(store.deleteSession("s1"), { code: "55P03" });
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      await store.append(entry("e3", "s1"));
      assert.deepEqual(
        (await store.list("s1")).map(({ id }) => id),
        ["e1", "e3"],
      );
      const { append, deleteSession } = store.metrics().queries;
      assert.deepEqual([append?.count, append?.errors, deleteSession?.errors], [3, 1, 1]);
    }));

  it("migrations_are_not_stopped_by_the_timeouts", () =>
    withLive(async ({ open, whileLocked, schema }) => {
      await whileLocked([MIGRATION_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)], async () => {
        const { store } = await open(TIMEOUTS);
        await store.append(entry("e1", "s1"));
      });
    }));

  it("retention_and_key_destruction_are_not_stopped_by_the_timeouts", () =>
    withLive(async ({ open, whileLocked, schema }) => {
      const { store } = await open({ ...TIMEOUTS, encryption: { kms: createMemoryHostKms() } });
      const holdLock = [HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)] as const;
      const seed = async (id: string) => {
        await store.append(entry(`e-${id}`, id, "2020-01-01T00:00:00.000Z"));
        await store.lifecycle.setSessionExpiry({ tenantId: "t1", sessionId: id, expiresAt: "2020-01-02T00:00:00.000Z" });
      };
      await seed("swept");
      await whileLocked(holdLock, async () => {
        // The same delete for one request does have the timeout.
        await assert.rejects(store.deleteSession("swept"), { code: "55P03" });
        const result = await store.lifecycle.sweep();
        assert.deepEqual([result.deleted, result.failed], [1, 0], JSON.stringify(result.failures));
      });

      await seed("applied");
      await whileLocked(holdLock, async () => {
        const policy = { id: "p1", tenantId: "t1", maxAgeDays: 1, createdAt: "2020-01-01T00:00:00.000Z" };
        assert.deepEqual((await store.lifecycle.applyRetention({ tenantId: "t1", policy })).deleted, ["applied"]);
      });

      const oldEvent = (id: string) =>
        store.appendEvent({
          id,
          sessionId: "s1",
          runId: "r1",
          type: "turn.started",
          timestamp: "2020-01-01T00:00:00.000Z",
          event: { type: "turn.started", sessionId: "s1", runId: "r1" } as never,
          redacted: true,
          tenantId: "t1",
        });
      await oldEvent("event-1");
      await whileLocked(holdLock, async () => {
        const cleaned = await store.events.cleanup({ before: "2021-01-01T00:00:00.000Z", ownership: { tenantId: "t1" } });
        assert.equal(cleaned.deleted, 1);
      });
      await oldEvent("event-2");
      await whileLocked(holdLock, async () => {
        assert.equal((await store.events.sweep()).deleted, 1);
      });

      const { dataKeys } = store;
      assert.ok(dataKeys);
      await store.append(entry("e-key", "s2"));
      await whileLocked([DATA_KEY_LOCK_NAMESPACE, dataKeyAdvisoryLockKey(schema, "t1")], async () => {
        assert.equal((await dataKeys.destroyTenantKeys({ tenantId: "t1" })).destroyed, 1);
      });
    }));

  it("the_commit_of_untimed_work_has_no_time_limit_either", () =>
    withLive(async ({ open, admin, schema }) => {
      const { store } = await open(TIMEOUTS);
      await store.append(entry("e1", "slow", "2020-01-01T00:00:00.000Z"));
      await store.lifecycle.setSessionExpiry({ tenantId: "t1", sessionId: "slow", expiresAt: "2020-01-02T00:00:00.000Z" });
      // A deferred trigger runs in the commit, as a slow disk or a synchronous replica would.
      const sleep = qualifyTable(schema, "slow_commit");
      await admin.query(
        `CREATE FUNCTION ${sleep}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${BLOCKED_MS / 1000}); RETURN NULL; END $$`,
      );
      await admin.query(
        `CREATE CONSTRAINT TRIGGER slow_commit AFTER DELETE ON ${qualifyTable(schema, "prism_sessions")}
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${sleep}()`,
      );
      const swept = await store.lifecycle.sweep();
      assert.deepEqual([swept.deleted, swept.failed], [1, 0], JSON.stringify(swept.failures));
    }));

  it("the_timeouts_of_a_connection_return_after_untimed_work", () =>
    withLive(async ({ open }) => {
      const { store, pools } = await open({ ...TIMEOUTS, poolMax: 1 });
      await store.lifecycle.sweep();
      await store.events.sweep();
      assert.equal((await (pools[0] as Pool).query("SHOW statement_timeout")).rows[0].statement_timeout, "2s");
    }));
});
