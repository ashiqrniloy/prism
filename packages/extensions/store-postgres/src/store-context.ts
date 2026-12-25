import type { ResolvedSessionQueryLimits } from "@arnilo/prism";
import {
  createSessionRowMappers,
  type StoreContentOptions,
  type StoreDriver,
  type StoreTables,
  storeTables,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { transactionScope } from "./driver.js";
import { qualifyTable } from "./identifiers.js";
import { ACTIVE_HOLDS_VIEW } from "./rls.js";
import type { PostgresPersistenceOptions } from "./types.js";

/** Row mappers for Postgres, which stores `redacted` as a boolean. */
export const postgresRows = createSessionRowMappers<boolean>({
  encode: (redacted) => redacted,
  decode: (redacted) => redacted,
});

/**
 * The schema's tables as the statements over `pool` see them. Under row-level security `holds`, which the deletes check,
 * is the view of every scope's holds: the table shows a tenant only its own.
 */
export function postgresTables(pool: Pool, schema: string): StoreTables {
  const tables = storeTables((table) => qualifyTable(schema, table));
  return transactionScope(pool) ? { ...tables, holds: qualifyTable(schema, ACTIVE_HOLDS_VIEW) } : tables;
}

/** What each store module is built from: the pool, its {@link StoreDriver}, the schema's tables and the host's limits. `codec` and `search` come from `encryption`. */
export interface PostgresStoreContext extends StoreContentOptions {
  readonly pool: Pool;
  readonly driver: StoreDriver;
  /** Where the reads go that may be a little old: the host's read pool, or `pool` without one. */
  readonly readPool: Pool;
  readonly readDriver: StoreDriver;
  readonly schema: string;
  readonly tables: StoreTables;
  readonly maxPageSize: number;
  readonly queryLimits: ResolvedSessionQueryLimits;
  readonly options: PostgresPersistenceOptions;
}
