import { createSqlLifecycleStore, type PersistenceLifecycleStore, type RetentionArchives } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { createPostgresDriver, createUntimedPostgresDriver } from "./driver.js";
import { lockPostgresHolds } from "./hold-lock.js";
import { qualifyTable } from "./identifiers.js";
import { deletePostgresSession } from "./session-delete.js";
import { postgresTables } from "./store-context.js";

/**
 * Legal holds, retention and tenant quotas over the shared implementation; a hold insert waits for deletes in progress.
 * `sweep` and `applyRetention` run without the statement and lock timeouts.
 */
export function createPostgresPersistenceLifecycle(
  pool: Pool,
  schema: string,
  maxPageSize?: number,
  archives?: RetentionArchives,
): PersistenceLifecycleStore {
  const lifecycle = (untimed: boolean) =>
    createSqlLifecycleStore(untimed ? createUntimedPostgresDriver(pool) : createPostgresDriver(pool), {
      tables: postgresTables(pool, schema),
      holdsTable: qualifyTable(schema, "prism_legal_holds"),
      quotasTable: qualifyTable(schema, "prism_tenant_quotas"),
      maxPageSize,
      archives,
      deleteSession: (sessionId, options) => deletePostgresSession(pool, schema, sessionId, { ...options, untimed }),
      lockHolds: (tx) => lockPostgresHolds(tx, schema, "exclusive"),
    });
  const { sweep, applyRetention } = lifecycle(true);
  return { ...lifecycle(false), sweep, applyRetention };
}
