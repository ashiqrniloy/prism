import type { Database } from "bun:sqlite";
import { createSqlLifecycleStore, type PersistenceLifecycleStore } from "@arnilo/prism-extensions/store-codecs";
import { createSqliteDriver } from "./driver.js";
import { deleteSqliteSession } from "./session-delete.js";

/** Legal holds, retention and tenant quotas over the shared implementation; one connection serializes hold and delete. */
export function createSqlitePersistenceLifecycle(db: Database, maxPageSize?: number): PersistenceLifecycleStore {
  return createSqlLifecycleStore(createSqliteDriver(db), {
    tables: { sessions: "prism_sessions", holds: "prism_legal_holds", quotas: "prism_tenant_quotas" },
    maxPageSize,
    deleteSession: async (sessionId, options) => deleteSqliteSession(db, sessionId, options),
  });
}
