import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { createAgent } from "@arnilo/prism";
// Loaded before a test replaces `pg.Pool`: the module copies its exports at the first import, for every later test file.
import "pg";
import type { Pool, PoolConfig } from "pg";
import { inTransaction } from "../driver.js";
import { createPostgresPersistence, type PostgresPersistenceOptions, type PostgresStoreConfig, postgresStore } from "../index.js";

const pg = createRequire(import.meta.url)("pg") as { Pool: unknown };
const PRIMARY = "postgres://prism@primary/db";
const REPLICA = "postgres://prism:r3plica@replica/db";

class FakePool extends EventEmitter {
  readonly statements: string[] = [];
  totalCount = 3;
  idleCount = 2;
  waitingCount = 1;
  ends = 0;
  constructor(readonly config: PoolConfig) {
    super();
  }
  async query(sql: string) {
    this.statements.push(sql);
    return { rows: [], rowCount: 0 };
  }
  async connect() {
    return { query: (sql: string) => this.query(sql), release() {} };
  }
  async end() {
    this.ends += 1;
  }
}

/** Runs `fn` with every pool the store creates replaced by a fake one. */
async function withFakePools(fn: (created: FakePool[]) => Promise<void>): Promise<void> {
  const real = pg.Pool;
  const created: FakePool[] = [];
  pg.Pool = class extends FakePool {
    constructor(config: PoolConfig) {
      super(config);
      created.push(this);
    }
  };
  try {
    await fn(created);
  } finally {
    pg.Pool = real;
  }
}

const open = (options: Partial<PostgresPersistenceOptions>) =>
  createPostgresPersistence({ connectionString: PRIMARY, skipMigrations: true, ...options });

describe("postgres store pools", () => {
  it("read_pool_serves_list_and_search_only", () =>
    withFakePools(async (created) => {
      const store = await open({ readConnectionString: REPLICA });
      const [primary, replica] = created as [FakePool, FakePool];
      assert.equal(created.length, 2);
      assert.equal(replica.config.connectionString, REPLICA);

      const page = { limit: 5 };
      const fromReplica: [string, () => Promise<unknown>][] = [
        ["listSessions", () => store.listSessions(page)],
        ["searchSessions", () => (store.searchSessions as NonNullable<typeof store.searchSessions>)({ query: "word", limit: 5 })],
        ["queryEvents", () => store.queryEvents(page)],
        ["queryToolCalls", () => store.queryToolCalls(page)],
        ["queryUsage", () => store.queryUsage(page)],
      ];
      const fromPrimary: [string, () => Promise<unknown>][] = [
        ["listSessions suspended", () => store.listSessions({ limit: 5, suspended: true })],
        ["list", () => store.list("s1")],
        ["get", () => (store.get as NonNullable<typeof store.get>)("e1")],
        ["readBranchPath", () => (store.readBranchPath as NonNullable<typeof store.readBranchPath>)({ sessionId: "s1" })],
        ["queryRuns", () => store.queryRuns({ status: "running" })],
        ["querySessions", () => store.querySessions(page)],
        ["queryEntries", () => store.queryEntries(page)],
        ["queryRetentionPolicies", () => store.queryRetentionPolicies(page)],
        ["queryMigrations", () => store.queryMigrations(page)],
        ["policyDecisions.query", () => store.policyDecisions.query({ tenantId: "t", userId: "u" })],
        ["feedback.query", () => store.feedback.query({ tenantId: "t", accountId: "a", userId: "u" })],
        ["lifecycle.listLegalHolds", () => store.lifecycle.listLegalHolds({ tenantId: "t" })],
        ["deleteSession", () => store.deleteSession("s1")],
      ];
      for (const [expected, other, reads] of [
        [replica, primary, fromReplica],
        [primary, replica, fromPrimary],
      ] as const) {
        for (const [name, read] of reads) {
          expected.statements.length = 0;
          other.statements.length = 0;
          await read();
          assert.ok(expected.statements.length > 0, `${name} reads somewhere`);
          assert.deepEqual(other.statements, [], `${name} uses one pool`);
        }
      }

      assert.deepEqual(store.metrics().pool, { total: 3, idle: 2, waiting: 1 });
      assert.deepEqual(store.metrics().readPool, { total: 3, idle: 2, waiting: 1 });
      await store.close();
      assert.deepEqual([primary.ends, replica.ends], [1, 1]);
    }));

  it("without_a_read_pool_there_is_one_pool", () =>
    withFakePools(async (created) => {
      const store = await open({});
      await store.listSessions({ limit: 5 });
      assert.equal(created.length, 1);
      assert.equal(created[0]?.statements.length, 1);
      assert.equal("readPool" in store.metrics(), false);
      assert.equal(created[0]?.config.onConnect, undefined);
      assert.equal(created[0]?.config.query_timeout, undefined);
      await store.close();
    }));

  it("read_pool_failure_is_logged_without_its_password_and_does_not_throw", () =>
    withFakePools(async (created) => {
      const warnings: unknown[] = [];
      const store = await open({ readConnectionString: REPLICA, logger: { warn: (...args) => void warnings.push(args) } });
      const replica = created[1] as FakePool;
      assert.doesNotThrow(() => replica.emit("error", new Error(`lost ${REPLICA} r3plica`)));
      assert.equal(warnings.length, 1);
      assert.equal(JSON.stringify(warnings).includes("r3plica"), false);
      await store.close();
      assert.equal(replica.listenerCount("error"), 0);
    }));

  it("timeouts_are_set_before_the_pool_hands_out_a_client_and_after_the_hosts_own_hook", () =>
    withFakePools(async (created) => {
      const seen: string[] = [];
      const store = await open({
        readConnectionString: REPLICA,
        statementTimeoutMs: 5000,
        lockTimeoutMs: 1000,
        queryTimeoutMs: 10_000,
        poolConfig: {
          onConnect: async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            seen.push("host");
          },
        },
      });
      for (const { config } of created) {
        seen.length = 0;
        assert.equal(config.query_timeout, 10_000);
        await config.onConnect?.({ query: async (sql: string) => void seen.push(sql) } as never);
        assert.deepEqual(seen, ["host", "SET statement_timeout = 5000; SET lock_timeout = 1000"]);
      }
      await store.close();
    }));

  it("settings_that_would_not_work_are_refused_before_a_pool_exists", () =>
    withFakePools(async (created) => {
      for (const value of [0, -1, 1.5, Number.NaN, 2 ** 31, "5000; DROP TABLE x"]) {
        await assert.rejects(open({ statementTimeoutMs: value as number }), /statementTimeoutMs must be an integer/);
        await assert.rejects(open({ lockTimeoutMs: value as number }), /lockTimeoutMs must be an integer/);
      }
      await assert.rejects(open({ queryTimeoutMs: 1000 }), /needs a statementTimeoutMs/);
      await assert.rejects(open({ queryTimeoutMs: 1000, statementTimeoutMs: 1000 }), /lower/);
      const pool = new FakePool({}) as unknown as Pool;
      for (const setting of [{ statementTimeoutMs: 1 }, { lockTimeoutMs: 1 }, { queryTimeoutMs: 1 }, { readConnectionString: REPLICA }]) {
        await assert.rejects(createPostgresPersistence({ pool, skipMigrations: true, ...setting }), /only to pools the store creates/);
      }
      assert.equal(created.length, 0);
    }));

  it("package_config_reaches_the_pools", () =>
    withFakePools(async (created) => {
      const names = ["PRISM_TEST_POOLS_URL", "PRISM_TEST_POOLS_READ_URL"] as const;
      process.env[names[0]] = PRIMARY;
      process.env[names[1]] = REPLICA;
      try {
        // The fake database answers no schema, so the package stops at its schema check, after the pools are open.
        const config: PostgresStoreConfig = { url: `env:${names[0]}`, readUrl: `env:${names[1]}`, statementTimeoutMs: 5000 };
        const create = (value: PostgresStoreConfig) =>
          createAgent({ model: { provider: "mock", model: "m" }, packages: [postgresStore(value)] });
        await assert.rejects(create(config));
        assert.deepEqual(
          created.map((pool) => [pool.config.connectionString, typeof pool.config.onConnect, pool.ends]),
          [
            [PRIMARY, "function", 1],
            [REPLICA, "function", 1],
          ],
        );
        await assert.rejects(create({ ...config, readUrl: "env:PRISM_TEST_POOLS_ABSENT" }), /readUrl ref env:PRISM_TEST_POOLS_ABSENT/);
        await assert.rejects(create({ ...config, readUrl: REPLICA }), (error: Error) => !error.message.includes("r3plica"));
        await assert.rejects(create({ ...config, statementTimeoutMs: 0 }));
        assert.equal(created.length, 2);
      } finally {
        for (const name of names) delete process.env[name];
      }
    }));

  it("a_connection_that_cannot_roll_back_is_closed_and_the_first_error_is_kept", async () => {
    const released: unknown[] = [];
    let rollbackFails = true;
    const client = {
      async query(sql: string) {
        if (sql === "ROLLBACK" && rollbackFails) throw new Error("Query read timeout");
      },
      release: (destroy: unknown) => void released.push(destroy),
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const run = () =>
      inTransaction(pool, async () => {
        throw new Error("statement failed");
      });
    await assert.rejects(run(), /statement failed/);
    rollbackFails = false;
    await assert.rejects(run(), /statement failed/);
    assert.deepEqual(released, [true, false]);
  });
});
