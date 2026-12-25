import { test } from "bun:test";
import { evaluationStoreConformance } from "@arnilo/prism-extensions/store-codecs";
import { createSqlitePersistence } from "../persistence.js";

test("sqlite_evaluation_store_conformance", async () => {
  const store = createSqlitePersistence({ filename: ":memory:" });
  try {
    await evaluationStoreConformance(() => store);
  } finally {
    store.close();
  }
});

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { createSecretRedactor } from "@arnilo/prism";
import {
  ROLLBACK_015_SESSION_OWNER_COLUMNS,
  ROLLBACK_016_STORE_SERVICES,
  ROLLBACK_017_DROP_UNWRITTEN_TABLES,
  ROLLBACK_018_SESSION_SEARCH_ROWID,
  ROLLBACK_019_RUN_TRACE_ID,
  ROLLBACK_020_SESSION_SUSPENDED_MARKER,
} from "../ddl.js";
import { applySqliteMigrations } from "../migrations.js";
import { rewindToSchema20 } from "./rewind.js";

test("migration_upgrades_existing_database_and_reopens_evaluations", async () => {
  const db = new Database(":memory:");
  applySqliteMigrations(db);
  // Rewind to schema 10: undo 017, 016, 015 (their published rollbacks), 014 (plan 241 Task 8), 013 (a SQLite no-op), 012 (plan 230 Task 2), and 011.
  rewindToSchema20(db);
  db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
  db.exec(ROLLBACK_019_RUN_TRACE_ID);
  db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
  db.exec(ROLLBACK_017_DROP_UNWRITTEN_TABLES);
  db.exec(ROLLBACK_016_STORE_SERVICES);
  db.exec(ROLLBACK_015_SESSION_OWNER_COLUMNS);
  db.exec("DROP INDEX prism_legal_holds_resource_idx");
  db.exec("DROP INDEX prism_session_entries_linear_parent_unique; ALTER TABLE prism_session_entries DROP COLUMN linear");
  db.exec(
    "DROP TABLE prism_evaluations; DROP TABLE prism_experiment_reports; DELETE FROM prism_migrations WHERE name IN ('011_evaluations', '012_session_entry_linear', '013_session_entry_seq', '014_legal_hold_resource_index')",
  );
  db.exec("INSERT INTO prism_sessions (id, created_at, updated_at) VALUES ('old', '2026-01-01', '2026-01-01')");
  const history = db.prepare("SELECT name, checksum FROM prism_migrations ORDER BY version").all();
  const store = createSqlitePersistence({ database: db, filename: ":memory:", evaluationRedactor: createSecretRedactor(["eval-secret"]) });
  await store.evaluations.append({
    id: "eval",
    scorerId: "quality",
    status: "scored",
    score: 1,
    sampled: true,
    sessionId: "old",
    reason: "eval-secret",
    metadata: { text: "eval-secret" },
    createdAt: "2026-10-27T00:00:00Z",
  });
  const reopened = createSqlitePersistence({ database: db, filename: ":memory:" });
  assert.ok(db.prepare("SELECT id FROM prism_sessions WHERE id = 'old'").get());
  assert.deepEqual(
    db
      .prepare(
        "SELECT name, checksum FROM prism_migrations WHERE name NOT IN ('011_evaluations', '012_session_entry_linear', '013_session_entry_seq', '014_legal_hold_resource_index', '015_session_owner_columns', '016_store_services', '017_drop_unwritten_tables', '018_session_search_rowid', '019_run_trace_id', '020_session_suspended_marker', '021_policy_decisions', '022_legal_hold_expiry', '023_data_keys', '024_event_position', '025_tool_results') ORDER BY version",
      )
      .all(),
    history,
  );
  assert.equal((await reopened.evaluations.query()).items.length, 1);
  assert.ok(!JSON.stringify(db.prepare("SELECT record FROM prism_evaluations").get()).includes("eval-secret"));
  db.exec("INSERT INTO prism_session_entries (id, session_id, timestamp, kind) VALUES ('entry', 'old', '2026-01-01', 'label')");
  assert.equal(await reopened.deleteSession("old"), true);
  assert.deepEqual((await reopened.evaluations.query()).items, []);
  db.close();
});
