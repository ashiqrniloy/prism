import type { Database } from "bun:sqlite";
import { createSqlLifecycleStore, type PersistenceLifecycleStore, type RetentionArchives } from "@arnilo/prism-extensions/store-codecs";
import { createSqliteDriver } from "./driver.js";
import { deleteSqliteSession } from "./session-delete.js";
import { SQLITE_TABLES } from "./store-context.js";

/** Legal holds, retention and tenant quotas over the shared implementation; one connection serializes hold and delete. */
export function createSqlitePersistenceLifecycle(
  db: Database,
  maxPageSize?: number,
  archives?: RetentionArchives,
): PersistenceLifecycleStore {
  return createSqlLifecycleStore(createSqliteDriver(db), {
    tables: SQLITE_TABLES,
    holdsTable: "prism_legal_holds",
    quotasTable: "prism_tenant_quotas",
    maxPageSize,
    archives,
    deleteSession: async (sessionId, options) => deleteSqliteSession(db, sessionId, options),
  });
}
