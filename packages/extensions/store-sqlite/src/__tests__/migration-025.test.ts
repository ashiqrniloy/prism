import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { ROLLBACK_025_TOOL_RESULTS } from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";

// The stored tool results (025).

const open = (db: Database) => createSqlitePersistence({ filename: ":memory:", database: db });
const entry = (sessionId: string) => ({ id: `${sessionId}-e`, sessionId, timestamp: "2026-01-01T00:00:00.000Z", kind: "label" as const });
const result = (sessionId: string) => ({ ref: `prism-result:${"a".repeat(32)}`, sessionId, toolCallId: "call", body: '"big"' });
const count = (db: Database) => (db.query("SELECT COUNT(*) AS n FROM prism_tool_results").get() as { n: number }).n;

describe("SQLite migration 025", () => {
  it("rolls_back_to_schema_24_and_reapplies_with_the_sessions_kept", async () => {
    const db = new Database(":memory:");
    try {
      const store = open(db);
      await store.append(entry("s"));
      await store.putToolResult?.(result("s"));
      assert.equal(await store.readToolResult?.(result("s")), '"big"');
      db.exec(ROLLBACK_025_TOOL_RESULTS);
      assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE name = 'prism_tool_results'").get(), null);
      const again = open(db);
      assert.equal((await again.list("s")).length, 1);
      assert.equal(await again.readToolResult?.(result("s")), undefined);
      await again.putToolResult?.(result("s"));
      // The step can run again over its own table.
      db.exec("DELETE FROM prism_migrations WHERE name = '025_tool_results'");
      open(db);
      assert.equal(count(db), 1);
    } finally {
      db.close();
    }
  });

  it("results_go_with_their_session_whether_foreign_keys_are_on_or_off", async () => {
    for (const mode of ["ON", "OFF"]) {
      const db = new Database(":memory:");
      try {
        db.exec(`PRAGMA foreign_keys = ${mode}`);
        const store = open(db);
        for (const id of ["s", "kept"]) {
          await store.append(entry(id));
          await store.putToolResult?.(result(id));
        }
        assert.equal(await store.deleteSession("s"), true);
        assert.equal(count(db), 1, mode);
        assert.equal(await store.readToolResult?.(result("kept")), '"big"');
      } finally {
        db.close();
      }
    }
  });

  it("a_read_and_a_delete_find_the_rows_of_a_session_by_index", () => {
    const db = new Database(":memory:");
    try {
      open(db);
      for (const sql of [
        "SELECT content FROM prism_tool_results WHERE session_id = 's' AND ref = 'r'",
        "DELETE FROM prism_tool_results WHERE session_id = 's'",
      ]) {
        const [step] = db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
        assert.match(String(step?.detail), /^SEARCH prism_tool_results USING .*INDEX .*\(session_id=\?/);
      }
    } finally {
      db.close();
    }
  });
});
