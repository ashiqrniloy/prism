import { createSqlLifecycleStore, type PersistenceLifecycleStore } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { createPostgresDriver } from "./driver.js";
import { qualifyTable } from "./identifiers.js";
import { deletePostgresSession, lockPostgresSessionRow } from "./session-delete.js";

/** Legal holds, retention and tenant quotas over the shared implementation; a session hold takes the delete's row lock. */
export function createPostgresPersistenceLifecycle(pool: Pool, schema: string, maxPageSize?: number): PersistenceLifecycleStore {
  return createSqlLifecycleStore(createPostgresDriver(pool), {
    tables: {
      sessions: qualifyTable(schema, "prism_sessions"),
      holds: qualifyTable(schema, "prism_legal_holds"),
      quotas: qualifyTable(schema, "prism_tenant_quotas"),
    },
    maxPageSize,
    deleteSession: (sessionId, options) => deletePostgresSession(pool, schema, sessionId, options),
    lockSession: (tx, sessionId) => lockPostgresSessionRow(tx, schema, sessionId),
  });
}
