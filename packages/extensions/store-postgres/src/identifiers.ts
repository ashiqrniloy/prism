const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Validate a PostgreSQL identifier (schema/table/column name supplied by the host). */
export function validateIdentifier(name: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid PostgreSQL identifier: ${name}`);
  }
}

/** Double-quote a validated PostgreSQL identifier. */
export function quoteIdentifier(name: string): string {
  validateIdentifier(name);
  return `"${name}"`;
}

/** Return `schema.table` with both identifiers quoted and validated. */
export function qualifyTable(schema: string, table: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
}

/** Stable 32-bit advisory-lock key derived from the schema name. */
export function schemaAdvisoryLockKey(schema: string): number {
  validateIdentifier(schema);
  return hash32(schema);
}

/** Stable 32-bit advisory-lock key of one tenant's policy ledger. Two tenants with one key only wait for each other. */
export function policyLedgerAdvisoryLockKey(schema: string, tenantId: string): number {
  validateIdentifier(schema);
  return hash32(`${schema}:${tenantId}`);
}

/** Stable 32-bit advisory-lock key of one tenant's event tail. Two tenants with one key only wait for each other. */
export function eventTailAdvisoryLockKey(schema: string, tenantId: string): number {
  validateIdentifier(schema);
  return hash32(`${schema}:${tenantId}`);
}

/** Stable 32-bit advisory-lock key of one tenant's data keys. Two tenants with one key only wait for each other. */
export function dataKeyAdvisoryLockKey(schema: string, tenantId: string): number {
  validateIdentifier(schema);
  return hash32(`${schema}:${tenantId}`);
}

function hash32(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/** Namespace constant for `pg_advisory_xact_lock(key1, key2)` migration locks. */
export const MIGRATION_LOCK_NAMESPACE = 0x70726973;

/** Namespace constant for the advisory lock between legal holds and deletes. */
export const HOLD_LOCK_NAMESPACE = 0x70726968;

/** Namespace constant for `pg_advisory_xact_lock(key1, key2)` policy ledger append locks. */
export const POLICY_LEDGER_LOCK_NAMESPACE = 0x70726c67;

/** Namespace constant for the advisory lock between event appends (shared) and tenant tails (exclusive). */
export const EVENT_TAIL_LOCK_NAMESPACE = 0x70726576;

/** Namespace constant for the advisory lock between changes of one tenant's data keys. */
export const DATA_KEY_LOCK_NAMESPACE = 0x7072646b;
