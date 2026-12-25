import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  createPersistenceMigrationContract,
  PersistenceMigrationError,
} from "@arnilo/prism-extensions/store-codecs";
import {
  MIGRATION_017_UNWRITTEN_TABLES,
  ROLLBACK_017_DROP_UNWRITTEN_TABLES,
  ROLLBACK_018_SESSION_SEARCH_ROWID,
  ROLLBACK_019_RUN_TRACE_ID,
  ROLLBACK_020_SESSION_SUSPENDED_MARKER,
} from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Phase 21 Part I Task 5: migration 017 verifies the five never-written tables are empty and drops them.

const DROPPED_INDEXES = ["prism_branches_session_name_idx", "prism_branches_leaf_idx", "prism_agent_definitions_name_version_idx"] as const;

function open(db: Database) {
  return createSqlitePersistence({ filename: ":memory:", database: db });
}

function objectExists(db: Database, type: "table" | "index", name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name));
}

describe("SQLite migration 017_drop_unwritten_tables (Phase 21 Part I Task 5)", () => {
  it("migration_017_drops_empty_unwritten_tables", () => {
    const db = new Database(":memory:");
    try {
      // Fresh install applies 001..017 and ends with none of the five tables or their three indexes.
      open(db);
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), false, `${table} must be dropped on fresh install`);
      }
      for (const index of DROPPED_INDEXES) {
        assert.equal(objectExists(db, "index", index), false, `${index} must be dropped on fresh install`);
      }
      assert.equal(objectExists(db, "table", "prism_retention_policies"), true, "prism_retention_policies stays for plan 272");

      // Upgrade from schema 16 drops all five tables and their indexes cleanly.
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), true, `${table} exists on schema 16`);
      }
      open(db);
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), false, `${table} must be dropped on upgrade`);
      }
      for (const index of DROPPED_INDEXES) {
        assert.equal(objectExists(db, "index", index), false, `${index} must be dropped on upgrade`);
      }
    } finally {
      db.close();
    }
  });

  it("migration_017_refuses_a_non_empty_table", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);

      // Host wrote a row outside Prism to prism_agent_definitions (and one to prism_tenants).
      db.prepare(
        `INSERT INTO prism_agent_definitions (id, name, version, agent_definition, created_at)
         VALUES ('def-1', 'custom', '1.0.0', '{}', '2026-01-01T00:00:00.000Z')`,
      ).run();

      assert.throws(
        () => open(db),
        (error: unknown) =>
          error instanceof PersistenceMigrationError &&
          error.code === "ERR_PRISM_PERSISTENCE_MIGRATION" &&
          error.message.includes("prism_agent_definitions"),
      );

      // Nothing was dropped and 017 was not recorded.
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), true, `${table} must stay intact when migration 017 refuses`);
      }
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM prism_migrations WHERE name = '017_drop_unwritten_tables'").get() as { n: number }).n,
        0,
      );
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM prism_agent_definitions").get() as { n: number }).n, 1);

      // Emptying the table lets the migration succeed.
      db.exec("DELETE FROM prism_agent_definitions");
      open(db);
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), false, `${table} must drop once emptied`);
      }
    } finally {
      db.close();
    }
  });

  it("migration_017_rollback_recreates_the_tables", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);

      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), true, `${table} recreated by rollback`);
      }
      for (const index of DROPPED_INDEXES) {
        assert.equal(objectExists(db, "index", index), true, `${index} recreated by rollback`);
      }
      const contract = createPersistenceMigrationContract();
      const applied = db
        .prepare("SELECT name, version, checksum FROM prism_migrations ORDER BY applied_at ASC, rowid ASC")
        .all() as AppliedPersistenceMigration[];
      assert.deepEqual(
        applied,
        contract.steps.slice(0, 16).map((step) => ({ name: step.name, version: String(step.version), checksum: step.checksum })),
      );
      assert.doesNotThrow(() => assertAppliedPersistenceMigrations(contract, applied));

      // Re-opening re-applies 017 cleanly.
      open(db);
      for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
        assert.equal(objectExists(db, "table", table), false);
      }
    } finally {
      db.close();
    }
  });

  it("delete_session_no_longer_touches_prism_branches", async () => {
    const db = new Database(":memory:");
    try {
      const store = open(db);
      assert.equal(objectExists(db, "table", "prism_branches"), false);

      await store.append({
        id: "e-del",
        sessionId: "s-del",
        timestamp: "2026-01-01T00:00:00.000Z",
        kind: "label",
        label: "delete-me",
        metadata: { tenantId: "t1" },
      });
      await store.append({
        id: "e-ret",
        sessionId: "s-ret",
        timestamp: "2020-01-01T00:00:00.000Z",
        kind: "label",
        label: "expire-me",
        metadata: { tenantId: "t1" },
      });

      assert.equal(await store.deleteSession("s-del", { tenantId: "t1" }), true);
      assert.equal((await store.list("s-del")).length, 0);

      const retention = await store.lifecycle.applyRetention({
        tenantId: "t1",
        policy: { id: "p1", createdAt: "2026-01-01T00:00:00.000Z", maxAgeDays: 0 },
      });
      assert.deepEqual(retention.deleted, ["s-ret"]);
    } finally {
      db.close();
    }
  });
});
