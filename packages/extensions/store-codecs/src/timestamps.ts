import type { StoreDialect } from "./dialect.js";

/**
 * The one text form of a stored timestamp (UTC, milliseconds), so columns compare as text. A time outside the years
 * 0000 to 9999 in UTC is refused: its text has a sign and would sort before every other time.
 */
export function canonicalSessionTimestamp(value: string): string {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(parsed)) {
    throw new RangeError("Invalid session activity timestamp");
  }
  const canonical = new Date(parsed).toISOString();
  if (canonical.length !== 24) throw new RangeError("Invalid session activity timestamp");
  return canonical;
}

/** `pg` answers `Date` for `timestamptz` (or text under a host type parser); SQLite keeps the stored ISO text. */
export function timestampDecoder(dialect: StoreDialect): (value: unknown) => string {
  return dialect.name === "postgres"
    ? (value) => (value instanceof Date ? value : new Date(String(value))).toISOString()
    : (value) => String(value);
}
