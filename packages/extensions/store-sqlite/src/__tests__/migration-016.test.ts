import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  createPersistenceMigrationContract,
} from "@arnilo/prism-extensions/store-codecs";
import {
  ROLLBACK_016_STORE_SERVICES,
  ROLLBACK_017_DROP_UNWRITTEN_TABLES,
  ROLLBACK_018_SESSION_SEARCH_ROWID,
  ROLLBACK_019_RUN_TRACE_ID,
  ROLLBACK_020_SESSION_SUSPENDED_MARKER,
} from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Phase 21 Part I Task 4: migration 016 brings `prism_leases` and `prism_checkpoints` under the
// migration lock, deduplicates `prism_tenant_quotas` (backing up every row in each merged group),
// and enforces one quota row per coalesced owner and resource kind.

interface QuotaRow {
  id: string;
  tenant_id: string | null;
  account_id: string | null;
  user_id: string | null;
  resource_kind: string;
  limit_count: number;
  used_count: number;
  updated_at: string;
}

function open(db: Database) {
  return createSqlitePersistence({ filename: ":memory:", database: db });
}

function quotaRows(db: Database): QuotaRow[] {
  return db
    .prepare(
      "SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at FROM prism_tenant_quotas ORDER BY id",
    )
    .all() as QuotaRow[];
}

function objectExists(db: Database, type: string, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name));
}

describe("SQLite migration 016_store_services (Phase 21 Part I Task 4)", () => {
  it("migration_016_merges_duplicate_quota_rows", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      // Rewind to schema 15 so duplicate quota rows with NULL / empty owner keys can exist.
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
      db.exec(ROLLBACK_016_STORE_SERVICES);

      const insert = db.prepare(
        `INSERT INTO prism_tenant_quotas (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // Group 1: NULL + empty-string alias duplicates; oldest is q1-a, largest used is q1-b (9), latest limit is q1-c (30).
      insert.run("q1-a", "tenantA", null, null, "sessions", 10, 7, "2026-01-01T00:00:01.000Z");
      insert.run("q1-b", "tenantA", "", null, "sessions", 15, 9, "2026-01-01T00:00:02.000Z");
      insert.run("q1-c", "tenantA", null, null, "sessions", 30, 3, "2026-01-01T00:00:03.000Z");
      // Group 2: tie-breaking on equal updated_at — survivor is smallest id (q2-a), latest limit is largest id (q2-b).
      insert.run("q2-b", "tenantB", null, null, "runs", 40, 2, "2026-01-01T00:00:05.000Z");
      insert.run("q2-a", "tenantB", null, null, "runs", 20, 8, "2026-01-01T00:00:05.000Z");
      // Group 3: unique row — untouched and not backed up.
      insert.run("q3-solo", "tenantC", "acctC", "userC", "sessions", 50, 5, "2026-01-01T00:00:01.000Z");

      open(db);

      assert.deepEqual(quotaRows(db), [
        {
          id: "q1-a",
          tenant_id: "tenantA",
          account_id: null,
          user_id: null,
          resource_kind: "sessions",
          limit_count: 30,
          used_count: 9,
          updated_at: "2026-01-01T00:00:03.000Z",
        },
        {
          id: "q2-a",
          tenant_id: "tenantB",
          account_id: null,
          user_id: null,
          resource_kind: "runs",
          limit_count: 40,
          used_count: 8,
          updated_at: "2026-01-01T00:00:05.000Z",
        },
        {
          id: "q3-solo",
          tenant_id: "tenantC",
          account_id: "acctC",
          user_id: "userC",
          resource_kind: "sessions",
          limit_count: 50,
          used_count: 5,
          updated_at: "2026-01-01T00:00:01.000Z",
        },
      ]);

      // Every original row of every merged group is backed up (not solo rows).
      const backedUp = db.prepare("SELECT id, limit_count, used_count, updated_at FROM prism_tenant_quota_backup ORDER BY id").all();
      assert.deepEqual(backedUp, [
        { id: "q1-a", limit_count: 10, used_count: 7, updated_at: "2026-01-01T00:00:01.000Z" },
        { id: "q1-b", limit_count: 15, used_count: 9, updated_at: "2026-01-01T00:00:02.000Z" },
        { id: "q1-c", limit_count: 30, used_count: 3, updated_at: "2026-01-01T00:00:03.000Z" },
        { id: "q2-a", limit_count: 20, used_count: 8, updated_at: "2026-01-01T00:00:05.000Z" },
        { id: "q2-b", limit_count: 40, used_count: 2, updated_at: "2026-01-01T00:00:05.000Z" },
      ]);

      // Adapter-local expression index exists with the expected definition.
      const indexDef = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'prism_tenant_quotas_owner_kind_uidx'")
        .get() as { sql: string } | undefined;
      assert.ok(indexDef?.sql);
      assert.match(indexDef.sql, /CREATE UNIQUE INDEX prism_tenant_quotas_owner_kind_uidx/i);
      assert.match(indexDef.sql, /COALESCE\(tenant_id, ''\)/i);
      assert.match(indexDef.sql, /COALESCE\(account_id, ''\)/i);
      assert.match(indexDef.sql, /COALESCE\(user_id, ''\)/i);
    } finally {
      db.close();
    }
  });

  it("migration_016_rollback_restores_the_015_state", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
      db.exec(ROLLBACK_016_STORE_SERVICES);

      const insert = db.prepare(
        `INSERT INTO prism_tenant_quotas (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run("q-old", "tenantA", null, null, "sessions", 10, 7, "2026-01-01T00:00:01.000Z");
      insert.run("q-alias", "tenantA", "", null, "sessions", 12, 9, "2026-01-01T00:00:02.000Z");
      insert.run("q-new", "tenantA", null, null, "sessions", 25, 3, "2026-01-01T00:00:03.000Z");
      insert.run("q-solo", "tenantB", null, null, "sessions", 5, 1, "2026-01-01T00:00:01.000Z");
      const before = quotaRows(db);

      open(db);
      const migrated = quotaRows(db);
      assert.notDeepEqual(migrated, before);

      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);

      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
      db.exec(ROLLBACK_016_STORE_SERVICES);
      assert.deepEqual(quotaRows(db), before, "rollback restores every original quota row and counter");
      assert.equal(objectExists(db, "index", "prism_tenant_quotas_owner_kind_uidx"), false);
      assert.equal(objectExists(db, "table", "prism_tenant_quota_backup"), false);
      // Lease and checkpoint tables stay in place so 0.15.x stores keep opening the database.
      assert.equal(objectExists(db, "table", "prism_leases"), true);
      assert.equal(objectExists(db, "table", "prism_checkpoints"), true);

      const contract = createPersistenceMigrationContract();
      const applied = db
        .prepare("SELECT name, version, checksum FROM prism_migrations ORDER BY applied_at ASC, rowid ASC")
        .all() as AppliedPersistenceMigration[];
      assert.deepEqual(
        applied,
        contract.steps.slice(0, 15).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      );
      assert.doesNotThrow(() => assertAppliedPersistenceMigrations(contract, applied));

      open(db);
      assert.deepEqual(quotaRows(db), migrated, "re-applying 016 gives the same merged rows");
    } finally {
      db.close();
    }
  });

  it("migration_016_keeps_existing_lease_and_checkpoint_rows", async () => {
    const db = new Database(":memory:");
    try {
      open(db);
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
      db.exec(ROLLBACK_016_STORE_SERVICES);
      // Simulate a pre-fencing 0.15.x checkpoint table (has index, no `fencing_token` column) plus an existing lease row.
      db.exec(`
        DROP TABLE prism_checkpoints;
        CREATE TABLE prism_checkpoints (
          namespace TEXT NOT NULL,
          key TEXT NOT NULL,
          version INTEGER NOT NULL,
          category TEXT,
          tenant_id TEXT,
          account_id TEXT,
          user_id TEXT,
          value TEXT NOT NULL,
          metadata TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (namespace, key)
        );
        CREATE INDEX prism_checkpoints_list_idx
          ON prism_checkpoints (namespace, category, tenant_id, updated_at DESC, key);
      `);
      db.prepare(
        `INSERT INTO prism_checkpoints (namespace, key, version, category, tenant_id, value, created_at, updated_at)
         VALUES ('wf', 'cp-1', 2, 'state', 'tenantA', '{"step":2}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')`,
      ).run();
      const future = new Date(Date.now() + 60_000).toISOString();
      db.prepare(
        `INSERT INTO prism_leases (namespace, key, owner_id, token, fencing_token, tenant_id, acquired_at, expires_at, updated_at)
         VALUES ('wf', 'lock-1', 'worker-1', 'tok-1', 4, 'tenantA', '2026-01-01T00:00:00.000Z', ?, '2026-01-01T00:00:00.000Z')`,
      ).run(future);

      const persistence = open(db);
      const columns = (db.prepare("PRAGMA table_info(prism_checkpoints)").all() as { name: string }[]).map((c) => c.name);
      assert.ok(columns.includes("fencing_token"), "migration 016 must add missing fencing_token to legacy checkpoint table");

      const checkpoint = await persistence.checkpoints.loadCheckpoint({ namespace: "wf", key: "cp-1", tenantId: "tenantA" });
      assert.equal(checkpoint?.version, 2);
      assert.deepEqual(checkpoint?.value, { step: 2 });

      const lease = await persistence.leases.getLease({ namespace: "wf", key: "lock-1", tenantId: "tenantA" });
      assert.equal(lease?.ownerId, "worker-1");
      assert.equal(lease?.fencingToken, 4);
    } finally {
      db.close();
    }
  });

  it("persistence_lease_and_checkpoint_stores_skip_table_setup", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      const versionBefore = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
      open(db);
      const versionAfter = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
      assert.equal(versionAfter, versionBefore, "reopening migrated SQLite persistence must not bump schema_version");
    } finally {
      db.close();
    }
  });
});
