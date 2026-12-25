import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { assertAdapterSchemaMatchesModel, createPersistenceSchemaModel } from "@arnilo/prism-extensions/store-codecs";
// Loaded before a test replaces `pg.Pool`: the module copies its exports at the first import, for every later test file.
import "pg";
import type { Pool } from "pg";
import {
  ADAPTER_INDEX_NAMES,
  ADAPTER_TABLE_NAMES,
  buildMigration001Ddl,
  buildMigration002Ddl,
  buildMigration003Ddl,
  buildMigration004Ddl,
  buildMigration005Ddl,
  buildMigration006Ddl,
  buildMigration007Ddl,
  buildMigration008Ddl,
  buildMigration009Ddl,
  buildMigration010Ddl,
  buildMigration011Ddl,
  buildMigration012Ddl,
  buildMigration013Ddl,
  buildMigration014Ddl,
  buildMigration015Ddl,
  buildMigration016Ddl,
  buildMigration019Ddl,
  buildMigration020Ddl,
  buildMigration021Ddl,
  buildMigration022Ddl,
  buildMigration023Ddl,
  buildMigration024Ddl,
  buildMigration025Ddl,
} from "../ddl.js";
import { MIGRATION_LOCK_NAMESPACE, quoteIdentifier, schemaAdvisoryLockKey, validateIdentifier } from "../identifiers.js";
import { createPostgresPersistence } from "../persistence.js";

describe("postgres identifiers", () => {
  it("accepts safe schema names and rejects injection-like identifiers", () => {
    assert.doesNotThrow(() => validateIdentifier("prism"));
    assert.doesNotThrow(() => validateIdentifier("prism_test_1"));
    assert.throws(() => validateIdentifier("prism;drop"), /Invalid PostgreSQL identifier/);
    assert.throws(() => validateIdentifier(`prism"`), /Invalid PostgreSQL identifier/);
    assert.throws(() => validateIdentifier(""), /Invalid PostgreSQL identifier/);
  });

  it("quotes validated identifiers without escaping user content into SQL text", () => {
    assert.equal(quoteIdentifier("prism"), '"prism"');
    assert.throws(() => quoteIdentifier(`prism"`), /Invalid PostgreSQL identifier/);
  });

  it("derives stable advisory-lock keys per schema", () => {
    const first = schemaAdvisoryLockKey("prism");
    const second = schemaAdvisoryLockKey("prism");
    const other = schemaAdvisoryLockKey("prism_alt");
    assert.equal(first, second);
    assert.notEqual(first, other);
    assert.equal(typeof first, "number");
    assert.equal(MIGRATION_LOCK_NAMESPACE, 0x70726973);
  });
});

describe("postgres ddl", () => {
  it("declares every adapter table and index from the shared schema model", () => {
    const ddl =
      buildMigration001Ddl("prism") +
      buildMigration002Ddl("prism") +
      buildMigration003Ddl("prism") +
      buildMigration004Ddl("prism") +
      buildMigration005Ddl("prism") +
      buildMigration006Ddl("prism") +
      buildMigration007Ddl("prism") +
      buildMigration008Ddl("prism") +
      buildMigration009Ddl("prism") +
      buildMigration010Ddl("prism") +
      buildMigration011Ddl("prism") +
      buildMigration012Ddl("prism") +
      buildMigration013Ddl("prism") +
      buildMigration014Ddl("prism") +
      buildMigration015Ddl("prism") +
      buildMigration016Ddl("prism") +
      buildMigration019Ddl("prism") +
      buildMigration020Ddl("prism") +
      buildMigration021Ddl("prism") +
      buildMigration022Ddl("prism") +
      buildMigration023Ddl("prism") +
      buildMigration024Ddl("prism") +
      buildMigration025Ddl("prism");
    for (const table of ADAPTER_TABLE_NAMES) {
      assert.match(ddl, new RegExp(`CREATE TABLE IF NOT EXISTS "prism"."${table}"`, "m"));
    }
    for (const index of ADAPTER_INDEX_NAMES) {
      assert.match(ddl, new RegExp(`CREATE (UNIQUE )?INDEX IF NOT EXISTS ${index}`, "m"));
    }
    assert.match(ddl, /CREATE TABLE IF NOT EXISTS "prism"\."prism_session_search"/);
    assert.match(ddl, /prism_sessions_updated_id_idx/);
    assert.match(ddl, /CREATE UNIQUE INDEX IF NOT EXISTS prism_agent_events_run_sequence_idx/);
    assert.match(
      ddl,
      /CREATE UNIQUE INDEX IF NOT EXISTS prism_tenant_quotas_owner_kind_uidx\s+ON "prism"\."prism_tenant_quotas" \(COALESCE\(tenant_id, ''\), COALESCE\(account_id, ''\), COALESCE\(user_id, ''\), resource_kind\)/,
    );
    assert.match(ddl, /prism_agent_event_streams/);
    assertAdapterSchemaMatchesModel([...ADAPTER_TABLE_NAMES], [...ADAPTER_INDEX_NAMES], createPersistenceSchemaModel(), "postgres");
  });

  it("creates the schema before tables", () => {
    const ddl = buildMigration001Ddl("prism_custom");
    assert.match(ddl, /CREATE SCHEMA IF NOT EXISTS "prism_custom"/);
    const schemaPos = ddl.indexOf('CREATE SCHEMA IF NOT EXISTS "prism_custom"');
    const tablePos = ddl.indexOf('CREATE TABLE IF NOT EXISTS "prism_custom"."prism_tenants"');
    assert.ok(schemaPos >= 0 && tablePos > schemaPos);
  });
});

describe("postgres integration helpers", () => {
  it("builds unique per-run schema names for isolated live tests", () => {
    const schema = `prism_t_${randomUUID().replace(/-/g, "")}`;
    assert.doesNotThrow(() => validateIdentifier(schema));
  });
});

describe("postgres pool error listener (plan 246 Task 5)", () => {
  const pg = createRequire(import.meta.url)("pg") as { Pool: unknown };

  class FakePool extends EventEmitter {
    ends = 0;
    async connect(): Promise<never> {
      throw new Error("migration connection failed");
    }
    async end(): Promise<void> {
      this.ends++;
    }
  }

  it("failed_migration_ends_the_owned_pool", async () => {
    const realPool = pg.Pool;
    const pool = new FakePool();
    pg.Pool = class {
      constructor() {
        // biome-ignore lint/correctness/noConstructorReturn: the fake replaces pg.Pool, so `new pg.Pool()` must yield it.
        return pool;
      }
    };
    try {
      await assert.rejects(createPostgresPersistence({ connectionString: "postgres://localhost/test" }), /migration connection failed/);
      assert.equal(pool.ends, 1);
      assert.equal(pool.listenerCount("error"), 0);
    } finally {
      pg.Pool = realPool;
    }
  });

  it("caller_pool_is_not_ended_on_failure", async () => {
    const pool = new FakePool();
    await assert.rejects(createPostgresPersistence({ pool: pool as unknown as Pool }), /migration connection failed/);
    assert.equal(pool.ends, 0);
  });

  it("missing_pool_and_connection_string_constructs_no_pool", async () => {
    const realPool = pg.Pool;
    pg.Pool = class {
      constructor() {
        assert.fail("unexpected pool construction");
      }
    };
    try {
      await assert.rejects(createPostgresPersistence({}), /requires pool or connectionString/);
    } finally {
      pg.Pool = realPool;
    }
  });

  function recordingLogger() {
    const warnings: { message: string; data?: Readonly<Record<string, unknown>> }[] = [];
    return { warnings, logger: { warn: (message: string, data?: Readonly<Record<string, unknown>>) => warnings.push({ message, data }) } };
  }

  it("a bare EventEmitter throws on an unhandled error (the crash the listener prevents)", () => {
    assert.throws(() => new FakePool().emit("error", new Error("boom")), /boom/);
  });

  it("owned_pool_error_does_not_throw", async () => {
    const realPool = pg.Pool;
    let created: FakePool | undefined;
    pg.Pool = class extends FakePool {
      constructor() {
        super();
        created = this;
      }
    };
    try {
      const { warnings, logger } = recordingLogger();
      const connectionString = "postgres://prism:s3cr%40t@db.internal:5432/prism";
      const store = await createPostgresPersistence({ connectionString, skipMigrations: true, logger });
      assert.ok(created);
      assert.equal(created.listenerCount("error"), 1);
      const error = Object.assign(new Error(`terminating connection to ${connectionString} (password s3cr@t)`), { code: "57P01" });
      assert.doesNotThrow(() => created?.emit("error", error));
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0]?.data?.code, "57P01");
      const logged = JSON.stringify(warnings);
      assert.ok(!logged.includes("s3cr"), logged);
      assert.ok(!logged.includes("db.internal"), logged);
      await store.close();
      assert.equal(created.listenerCount("error"), 0);
      assert.equal(created.ends, 1);
    } finally {
      pg.Pool = realPool;
    }
  });

  it("caller_pool_without_listener_is_warned", async () => {
    const { warnings, logger } = recordingLogger();
    const pool = new FakePool();
    const store = await createPostgresPersistence({ pool: pool as unknown as Pool, skipMigrations: true, logger });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]?.message ?? "", /no 'error' listener/);
    assert.equal(pool.listenerCount("error"), 0);
    await store.close();
    assert.equal(pool.ends, 0);

    const guarded = new FakePool();
    guarded.on("error", () => {});
    const quiet = recordingLogger();
    const second = await createPostgresPersistence({ pool: guarded as unknown as Pool, skipMigrations: true, logger: quiet.logger });
    assert.equal(quiet.warnings.length, 0);
    assert.equal(guarded.listenerCount("error"), 1);
    await second.close();
  });
});
