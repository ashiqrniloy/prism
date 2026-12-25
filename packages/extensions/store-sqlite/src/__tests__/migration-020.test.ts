import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSessionEntry } from "@arnilo/prism";
import { ROLLBACK_020_SESSION_SUSPENDED_MARKER } from "../ddl.js";
import { createSqlitePersistence } from "../persistence.js";
import { rewindToSchema20 } from "./rewind.js";

const entry = (sessionId: string, id: string, kind: string, at: number) =>
  createSessionEntry({ id, sessionId, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(), kind });

describe("SQLite migration 020_session_suspended_marker (plan 269 Task 5)", () => {
  it("backfills suspended_at from each session's latest non-package_state entry and lists suspended sessions", async () => {
    const db = new Database(":memory:");
    try {
      const first = createSqlitePersistence({ filename: ":memory:", database: db });
      await first.append(entry("suspended", "s-1", "label", 1));
      await first.append(entry("suspended", "s-2", "suspended_run", 2));
      await first.append(entry("suspended", "s-3", "package_state", 3));
      await first.append(entry("cleared", "c-1", "suspended_run", 1));
      await first.append(entry("cleared", "c-2", "package_state", 2));
      await first.append(entry("cleared", "c-3", "label", 3));
      await first.append(entry("still", "t-1", "suspended_run", 1));

      assert.deepEqual((await first.listSessions({ suspended: true, limit: 100 })).items.map((item) => item.sessionId).sort(), [
        "still",
        "suspended",
      ]);
      first.close();

      // Rewind to schema 19 and reopen: migration 020 fills suspended_at from the stored entries.
      rewindToSchema20(db);
      db.exec(ROLLBACK_020_SESSION_SUSPENDED_MARKER);
      const columns = (db.prepare("PRAGMA table_info(prism_sessions)").all() as { name: string }[]).map((column) => column.name);
      assert.equal(columns.includes("suspended_at"), false);
      const reopened = createSqlitePersistence({ filename: ":memory:", database: db });
      assert.deepEqual((await reopened.listSessions({ suspended: true, limit: 100 })).items.map((item) => item.sessionId).sort(), [
        "still",
        "suspended",
      ]);
      assert.equal((await reopened.listSessions({ limit: 100 })).items.find((item) => item.sessionId === "suspended")?.suspended, true);
      assert.equal((await reopened.listSessions({ limit: 100 })).items.find((item) => item.sessionId === "cleared")?.suspended, undefined);

      await reopened.append(entry("cleared", "c-4", "suspended_run", 4));
      assert.ok((await reopened.listSessions({ suspended: true, limit: 100 })).items.some((item) => item.sessionId === "cleared"));
      await reopened.appendMany?.([entry("cleared", "c-5", "package_state", 5), entry("cleared", "c-6", "label", 6)]);
      assert.equal(
        (await reopened.listSessions({ suspended: true, limit: 100 })).items.some((item) => item.sessionId === "cleared"),
        false,
      );
      reopened.close();
    } finally {
      db.close();
    }
  });
});
