import type { Database } from "bun:sqlite";
import {
  type BoundSql,
  createSqlDataKeys,
  type DataKeyOptions,
  type SessionSearchText,
  type TenantDataKeys,
} from "@arnilo/prism-extensions/store-codecs";
import { createSqliteDriver } from "./driver.js";
import { SQLITE_TABLES } from "./store-context.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "./types.js";

/** The per-tenant data keys of an encrypted store. `search` decides whether a re-encrypted entry keeps its label searchable. */
export function createSqliteDataKeys(db: Database, options: DataKeyOptions, search: SessionSearchText): TenantDataKeys {
  const run = ({ sql, params }: BoundSql) => db.query(sql).run(...(params as (string | number | null)[])).changes;
  const write = db.transaction((guard: BoundSql, also: readonly BoundSql[]): number => {
    const changes = run(guard);
    if (changes > 0) for (const statement of also) run(statement);
    return changes;
  });
  return createSqlDataKeys(
    {
      driver: createSqliteDriver(db),
      tables: SQLITE_TABLES,
      checkpointsTable: "prism_checkpoints",
      keysTable: "prism_data_keys",
      async write({ guard, also = [] }) {
        // A key that is written inside another module's open transaction is lost when that one rolls back, and then so is
        // everything that was encrypted with it. No `await` may stand between the last check and the write.
        const end = Date.now() + DEFAULT_BUSY_TIMEOUT_MS;
        while (db.inTransaction) {
          if (Date.now() >= end) throw new Error("another transaction is open on the connection of the store");
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return write.immediate(guard, also);
      },
      async clearSearch(entries) {
        const statements = new Map<string, BoundSql[]>();
        // FTS5 cannot index an entry id, so the search rows are found once per session of the batch.
        for (const sessionId of new Set(entries.map((entry) => entry.session_id))) {
          const rows = db
            .query(
              `SELECT rowid, entry_id, label FROM prism_session_search_fts
               WHERE rowid IN (SELECT fts_rowid FROM prism_session_search_rowid WHERE session_id = ?)`,
            )
            .all(sessionId) as { rowid: number; entry_id: string; label: string }[];
          for (const { rowid, entry_id, label } of rows) {
            const params = [rowid, entry_id];
            const clear: BoundSql[] =
              search === "labels" && label
                ? [{ sql: "UPDATE prism_session_search_fts SET summary = '', body = '' WHERE rowid = ? AND entry_id = ?", params }]
                : [
                    { sql: "DELETE FROM prism_session_search_fts WHERE rowid = ? AND entry_id = ?", params },
                    { sql: "DELETE FROM prism_session_search_rowid WHERE session_id = ? AND fts_rowid = ?", params: [sessionId, rowid] },
                  ];
            statements.set(entry_id, [...(statements.get(entry_id) ?? []), ...clear]);
          }
        }
        return (id) => statements.get(id) ?? [];
      },
    },
    options,
  );
}
