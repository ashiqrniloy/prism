import type { StoreDialect } from "./dialect.js";

/** `pg` answers `Date` for `timestamptz` (or text under a host type parser); SQLite keeps the stored ISO text. */
export function timestampDecoder(dialect: StoreDialect): (value: unknown) => string {
  return dialect.name === "postgres"
    ? (value) => (value instanceof Date ? value : new Date(String(value))).toISOString()
    : (value) => String(value);
}
