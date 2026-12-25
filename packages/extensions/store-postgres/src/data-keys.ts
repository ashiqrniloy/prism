import {
  type BoundSql,
  createSqlDataKeys,
  type DataKeyOptions,
  type SessionSearchText,
  type StoreDriver,
  type TenantDataKeys,
} from "@arnilo/prism-extensions/store-codecs";
import { createUntimedPostgresDriver } from "./driver.js";
import { lockPostgresHolds } from "./hold-lock.js";
import { DATA_KEY_LOCK_NAMESPACE, dataKeyAdvisoryLockKey, qualifyTable } from "./identifiers.js";
import type { PostgresStoreContext } from "./store-context.js";

/** The per-tenant data keys of an encrypted store. `search` decides whether a re-encrypted entry keeps its label searchable. */
export function createPostgresDataKeys(
  { pool, driver, tables, schema }: Pick<PostgresStoreContext, "pool" | "driver" | "tables" | "schema">,
  options: DataKeyOptions,
  search: SessionSearchText,
): TenantDataKeys {
  const searchTable = qualifyTable(schema, "prism_session_search");
  // A tenant with more rows than a timeout allows could never be re-encrypted or destroyed otherwise.
  const scanDriver = createUntimedPostgresDriver(pool);
  const run = async (tx: StoreDriver, { sql, params }: BoundSql) => (await tx.run(sql, params)).changes;
  return createSqlDataKeys(
    {
      driver,
      scanDriver,
      tables,
      checkpointsTable: qualifyTable(schema, "prism_checkpoints"),
      keysTable: qualifyTable(schema, "prism_data_keys"),
      write: ({ guard, also = [], lock }) =>
        // `holds` marks a destruction: its statement looks for holds on every row of the tenant.
        (lock?.holds ? scanDriver : driver).transaction(async (tx) => {
          // The locks come first: each later statement then sees everything the transactions before it wrote.
          if (lock?.holds) await lockPostgresHolds(tx, schema, "shared");
          if (lock) {
            await tx.run("SELECT pg_advisory_xact_lock($1, $2)", [DATA_KEY_LOCK_NAMESPACE, dataKeyAdvisoryLockKey(schema, lock.tenantId)]);
          }
          const changes = await run(tx, guard);
          if (changes > 0) for (const statement of also) await run(tx, statement);
          return changes;
        }),
      clearSearch: async () => (id) => {
        const unlabeled = search === "labels" ? " AND COALESCE(label, '') = ''" : "";
        return [
          { sql: `DELETE FROM ${searchTable} WHERE entry_id = $1${unlabeled}`, params: [id] },
          ...(search === "labels" ? [{ sql: `UPDATE ${searchTable} SET summary = '', body = '' WHERE entry_id = $1`, params: [id] }] : []),
        ];
      },
    },
    options,
  );
}
