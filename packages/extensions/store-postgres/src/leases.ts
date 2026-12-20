import { createSqlLeaseStore } from "@arnilo/prism-extensions/store-codecs";
import type { LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { Pool } from "pg";
import { buildPostgresLeasesDdl } from "./ddl.js";
import { createPostgresDriver, retryingSetup } from "./driver.js";
import { qualifyTable } from "./identifiers.js";

export function createPostgresLeaseStore(pool: Pool, schema = "prism"): LeaseStore {
  return createPostgresLeaseStoreInternal(pool, schema, false);
}

export function createPostgresLeaseStoreOnMigratedDb(pool: Pool, schema = "prism"): LeaseStore {
  return createPostgresLeaseStoreInternal(pool, schema, true);
}

function createPostgresLeaseStoreInternal(pool: Pool, schema: string, skipSchemaSetup: boolean): LeaseStore {
  return createSqlLeaseStore(createPostgresDriver(pool), {
    table: qualifyTable(schema, "prism_leases"),
    ...(skipSchemaSetup ? {} : { ready: retryingSetup(() => pool.query(buildPostgresLeasesDdl(schema))) }),
  });
}
