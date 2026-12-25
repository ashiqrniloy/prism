import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { ROLLBACK_018_SESSION_SEARCH_ROWID, ROLLBACK_019_RUN_TRACE_ID, ROLLBACK_020_SESSION_SUSPENDED_MARKER } from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

// Plan 261 Task 10: migration 018 maps each FTS5 search row to its session, so a session delete removes its
// search rows by rowid instead of scanning the table (FTS5 cannot index `session_id`).

function open(db: Database) {
  return createSqlitePersistence({ filename: ":memory:", database: db });
}

function count(db: Database, sql: string, ...params: string[]): number {
  return (db.prepare(sql).get(...params) as { n: number }).n;
}

async function seed(persistence: ReturnType<typeof open>, sessionId: string, entries: number): Promise<void> {
  let parentId: string | undefined;
  for (let i = 0; i < entries; i++) {
    const id = `${sessionId}-${i}`;
    await persistence.append({
      id,
      sessionId,
      parentId,
      timestamp: `2026-01-01T00:00:0${i}.000Z`,
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: `budget note ${sessionId} ${i}` }] },
    });
    parentId = id;
  }
}

describe("SQLite migration 018_session_search_rowid (plan 261 Task 10)", () => {
  it("migration_018_backfills_the_map_from_existing_search_rows", async () => {
    const db = new Database(":memory:");
    try {
      const persistence = open(db);
      await seed(persistence, "kept", 2);
      // Schema 17: no map. A 0.15.x store keeps writing FTS rows without one.
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      assert.equal(count(db, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'prism_session_search_rowid'"), 0);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_migrations WHERE name = '018_session_search_rowid'"), 0);
      db.prepare(
        "INSERT INTO prism_session_search_fts(session_id, entry_id, label, summary, body) VALUES ('legacy', 'legacy-0', '', '', 'budget legacy')",
      ).run();
      db.prepare(
        "INSERT INTO prism_sessions (id, created_at, updated_at) VALUES ('legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO prism_session_entries (id, session_id, timestamp, kind, schema_version, label) VALUES ('legacy-0', 'legacy', '2026-01-01T00:00:00.000Z', 'label', 1, 'legacy')",
      ).run();

      const upgraded = open(db);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_migrations WHERE name = '018_session_search_rowid'"), 1);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_rowid"), 3, "every existing FTS row is mapped");

      assert.equal(await upgraded.deleteSession("legacy"), true);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_fts WHERE session_id = 'legacy'"), 0);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_fts WHERE session_id = 'kept'"), 2);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_rowid WHERE session_id = 'legacy'"), 0);
    } finally {
      db.close();
    }
  });

  it("migration_018_rollback_returns_to_schema_17_and_reapplies", async () => {
    const db = new Database(":memory:");
    try {
      await seed(open(db), "s", 2);
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      db.exec(ROLLBACK_019_RUN_TRACE_ID);
      db.exec(ROLLBACK_018_SESSION_SEARCH_ROWID);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_migrations"), 17);
      const reopened = open(db);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_migrations"), 25);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_rowid WHERE session_id = 's'"), 2);
      assert.equal((await reopened.searchSessions?.({ query: "budget", limit: 10 }))?.items[0]?.sessionId, "s");
    } finally {
      db.close();
    }
  });

  it("session_delete_removes_its_search_rows_without_a_scan", async () => {
    const db = new Database(":memory:");
    const statements: string[] = [];
    const query = db.query.bind(db);
    db.query = ((text: string) => {
      statements.push(text);
      return query(text);
    }) as typeof db.query;
    try {
      const persistence = open(db);
      await seed(persistence, "gone", 3);
      await seed(persistence, "kept", 2);
      assert.equal(await persistence.deleteSession("gone"), true);
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_fts"), 2, "only the kept session's rows remain");
      assert.equal(count(db, "SELECT count(*) AS n FROM prism_session_search_rowid"), 2);

      const ftsDelete = statements.find((text) => text.startsWith("DELETE FROM prism_session_search_fts"));
      assert.ok(ftsDelete, "the delete must remove the session's search rows");
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${ftsDelete}`).all("kept") as { detail: string }[]).map((row) => row.detail);
      // FTS5 reports every access as a SCAN of the virtual table; idxStr "=" is its rowid lookup, an empty one a full scan.
      const fts = plan.filter((line) => line.includes("prism_session_search_fts"));
      assert.deepEqual(fts, ["SCAN prism_session_search_fts VIRTUAL TABLE INDEX 0:="], plan.join("\n"));
      assert.ok(
        plan.some((line) => /^SEARCH prism_session_search_rowid USING PRIMARY KEY \(session_id=\?\)$/.test(line)),
        plan.join("\n"),
      );
    } finally {
      db.close();
    }
  });
});
