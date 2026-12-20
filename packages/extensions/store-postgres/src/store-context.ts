import type { ResolvedSessionQueryLimits } from "@arnilo/prism";
import { createSessionRowMappers, type StoreDriver, type StoreTables } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import type { PostgresPersistenceOptions } from "./types.js";

/** Row mappers for Postgres, which stores `redacted` as a boolean. */
export const postgresRows = createSessionRowMappers<boolean>({
  encode: (redacted) => redacted,
  decode: (redacted) => redacted,
});

/** What each store module is built from: the pool, its {@link StoreDriver}, the schema's tables and the host's limits. */
export interface PostgresStoreContext {
  readonly pool: Pool;
  readonly driver: StoreDriver;
  readonly schema: string;
  readonly tables: StoreTables;
  readonly maxPageSize: number;
  readonly queryLimits: ResolvedSessionQueryLimits;
  readonly options: PostgresPersistenceOptions;
}
