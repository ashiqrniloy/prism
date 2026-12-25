import type { Database } from "bun:sqlite";
import type { ResolvedSessionQueryLimits } from "@arnilo/prism";
import {
  createSessionRowMappers,
  type StoreContentOptions,
  type StoreDriver,
  type StoreTables,
  storeTables,
} from "@arnilo/prism-extensions/store-codecs";
import type { SqlitePersistenceOptions } from "./types.js";

/** SQLite's table names: unqualified, one database per store. */
export const SQLITE_TABLES = storeTables();

/** Row mappers for SQLite, which stores `redacted` as `0`/`1`. */
export const sqliteRows = createSessionRowMappers<number>({
  encode: (redacted) => (redacted ? 1 : 0),
  decode: (redacted) => redacted === 1,
});

/** What each store module is built from: the connection, its {@link StoreDriver}, the tables and the host's limits. `codec` and `search` come from `encryption`. */
export interface SqliteStoreContext extends StoreContentOptions {
  readonly db: Database;
  readonly driver: StoreDriver;
  readonly tables: StoreTables;
  readonly maxPageSize: number;
  readonly queryLimits: ResolvedSessionQueryLimits;
  readonly options: SqlitePersistenceOptions;
}

/**
 * Creates the session row for a write or moves its last activity forward. Entry appends and every ledger write run it.
 * ponytail: julianday compares legacy offsets at millisecond precision; migrate legacy sub-ms rows if finer ordering is needed.
 */
export const SQLITE_ENSURE_SESSION_SQL = `INSERT INTO prism_sessions (id, created_at, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
     WHERE julianday(excluded.updated_at) > julianday(prism_sessions.updated_at)`;
