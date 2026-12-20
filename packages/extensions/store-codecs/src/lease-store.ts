import type { LeaseRecord, LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { StoreDialect } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { assertLeaseInput, LeaseConflictError } from "./lease.js";
import { assertOwnershipScope } from "./ownership.js";
import { timestampDecoder } from "./timestamps.js";

/** Options of {@link createSqlLeaseStore}. */
export interface SqlLeaseStoreOptions {
  /** The leases table name, already qualified (Postgres) and taken from the store's constants. */
  readonly table: string;
  /** Awaited before every statement: a standalone store's table setup. A migrated database passes none. */
  readonly ready?: () => Promise<void>;
}

/**
 * Plan 261 Task 16: the lease store both SQL stores run, over their {@link StoreDriver}. The clock is the
 * database's, so the expiry check and the new expiry agree across processes. Parameters are numbered
 * (`?n` / `$n`) and bound in one order for both dialects.
 */
export function createSqlLeaseStore(driver: StoreDriver, options: SqlLeaseStoreOptions): LeaseStore {
  const sql = leaseStatements(driver.dialect, options.table);
  const ready = options.ready ?? (() => Promise.resolve());
  const decode = timestampDecoder(driver.dialect);
  const toRecord = (row: Record<string, unknown>): LeaseRecord => ({
    namespace: String(row.namespace),
    key: String(row.key),
    ownerId: String(row.owner_id),
    token: String(row.token),
    fencingToken: Number(row.fencing_token),
    acquiredAt: decode(row.acquired_at),
    expiresAt: decode(row.expires_at),
    updatedAt: decode(row.updated_at),
    ...(row.tenant_id == null ? {} : { tenantId: String(row.tenant_id) }),
    ...(row.account_id == null ? {} : { accountId: String(row.account_id) }),
    ...(row.user_id == null ? {} : { userId: String(row.user_id) }),
  });
  const load = async (namespace: string, key: string, activeOnly = false): Promise<LeaseRecord | null> => {
    await ready();
    const row = await driver.get(activeOnly ? sql.selectActive : sql.select, [namespace, key]);
    return row ? toRecord(row) : null;
  };
  /** A miss on a lease held under another owner scope fails closed; a miss on an absent or expired one is `null`. */
  const assertSameOwner = async (input: Parameters<LeaseStore["getLease"]>[0]): Promise<void> => {
    const current = await load(input.namespace, input.key);
    if (current) assertOwnershipScope(input, current, () => new LeaseConflictError("Lease ownership mismatch"));
  };
  const owner = (input: { tenantId?: string; accountId?: string; userId?: string }) => [
    input.tenantId ?? null,
    input.accountId ?? null,
    input.userId ?? null,
  ];

  return {
    async tryAcquireLease(input) {
      assertLeaseInput(input.namespace, input.key, input.ownerId, input.ttlMs, input.signal);
      await ready();
      const row = await driver.get(sql.acquire, [
        input.namespace,
        input.key,
        input.ownerId,
        crypto.randomUUID(),
        sql.ttl(input.ttlMs),
        ...owner(input),
      ]);
      if (row) return toRecord(row);
      await assertSameOwner(input);
      return null;
    },
    async renewLease(input) {
      assertLeaseInput(input.namespace, input.key, input.ownerId, input.ttlMs, input.signal, input.token);
      await ready();
      const row = await driver.get(sql.renew, [
        input.namespace,
        input.key,
        input.ownerId,
        input.token,
        sql.ttl(input.ttlMs),
        ...owner(input),
      ]);
      if (row) return toRecord(row);
      await assertSameOwner(input);
      return null;
    },
    async releaseLease(input) {
      assertLeaseInput(input.namespace, input.key, input.ownerId, undefined, input.signal, input.token);
      await ready();
      const result = await driver.run(sql.release, [input.namespace, input.key, input.ownerId, input.token, ...owner(input)]);
      if (result.changes > 0) return true;
      await assertSameOwner(input);
      return false;
    },
    async getLease(input) {
      if (input.signal?.aborted) throw input.signal.reason ?? new DOMException("Aborted", "AbortError");
      const current = await load(input.namespace, input.key, true);
      if (current) assertOwnershipScope(input, current, () => new LeaseConflictError("Lease ownership mismatch"));
      return current;
    },
  };
}

/**
 * Parameters: `select`/`selectActive` 1 namespace, 2 key. `acquire` 1 namespace, 2 key, 3 owner, 4 token, 5 ttl,
 * 6-8 tenant/account/user. `renew` 1-4 namespace, key, owner, token, 5 ttl, 6-8 owner columns. `release` 1-4 as
 * renew, 5-7 owner columns.
 */
function leaseStatements(dialect: StoreDialect, table: string) {
  if (dialect.name === "sqlite") {
    const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    return {
      ttl: (ms: number): unknown => `+${ms / 1000} seconds`,
      select: `SELECT * FROM ${table} WHERE namespace = ?1 AND key = ?2`,
      selectActive: `SELECT * FROM ${table} WHERE namespace = ?1 AND key = ?2 AND julianday(expires_at) > julianday('now')`,
      acquire: `
INSERT INTO ${table} (
  namespace, key, owner_id, token, fencing_token, tenant_id, account_id, user_id,
  acquired_at, expires_at, updated_at
) VALUES (?1, ?2, ?3, ?4, 1, ?6, ?7, ?8, ${now}, strftime('%Y-%m-%dT%H:%M:%fZ','now', ?5), ${now})
ON CONFLICT(namespace, key) DO UPDATE SET
  owner_id=excluded.owner_id, token=excluded.token, fencing_token=${table}.fencing_token + 1,
  acquired_at=excluded.acquired_at, expires_at=excluded.expires_at, updated_at=excluded.updated_at
WHERE julianday(${table}.expires_at) <= julianday('now')
  AND ${table}.tenant_id IS excluded.tenant_id
  AND ${table}.account_id IS excluded.account_id
  AND ${table}.user_id IS excluded.user_id
RETURNING *`,
      renew: `UPDATE ${table} SET
    expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now', ?5), updated_at=${now}
    WHERE namespace=?1 AND key=?2 AND owner_id=?3 AND token=?4
      AND julianday(expires_at) > julianday('now')
      AND tenant_id IS ?6 AND account_id IS ?7 AND user_id IS ?8 RETURNING *`,
      release: `UPDATE ${table} SET
    expires_at=${now}, updated_at=${now}
    WHERE namespace=?1 AND key=?2 AND owner_id=?3 AND token=?4
      AND tenant_id IS ?5 AND account_id IS ?6 AND user_id IS ?7`,
    };
  }
  return {
    ttl: (ms: number): unknown => ms,
    select: `SELECT * FROM ${table} WHERE namespace=$1 AND key=$2`,
    selectActive: `SELECT * FROM ${table} WHERE namespace=$1 AND key=$2 AND expires_at > CURRENT_TIMESTAMP`,
    acquire: `
INSERT INTO ${table} AS current_lease (namespace,key,owner_id,token,fencing_token,tenant_id,account_id,user_id,acquired_at,expires_at,updated_at)
VALUES ($1,$2,$3,$4,1,$6,$7,$8,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP + $5 * INTERVAL '1 millisecond',CURRENT_TIMESTAMP)
ON CONFLICT(namespace,key) DO UPDATE SET
  owner_id=EXCLUDED.owner_id, token=EXCLUDED.token, fencing_token=current_lease.fencing_token + 1,
  acquired_at=EXCLUDED.acquired_at, expires_at=EXCLUDED.expires_at, updated_at=EXCLUDED.updated_at
WHERE current_lease.expires_at <= CURRENT_TIMESTAMP
  AND current_lease.tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id
  AND current_lease.account_id IS NOT DISTINCT FROM EXCLUDED.account_id
  AND current_lease.user_id IS NOT DISTINCT FROM EXCLUDED.user_id
RETURNING *`,
    renew: `UPDATE ${table} SET expires_at=CURRENT_TIMESTAMP + $5 * INTERVAL '1 millisecond', updated_at=CURRENT_TIMESTAMP
WHERE namespace=$1 AND key=$2 AND owner_id=$3 AND token=$4 AND expires_at > CURRENT_TIMESTAMP
  AND tenant_id IS NOT DISTINCT FROM $6 AND account_id IS NOT DISTINCT FROM $7 AND user_id IS NOT DISTINCT FROM $8
RETURNING *`,
    release: `UPDATE ${table} SET expires_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
WHERE namespace=$1 AND key=$2 AND owner_id=$3 AND token=$4
  AND tenant_id IS NOT DISTINCT FROM $5 AND account_id IS NOT DISTINCT FROM $6 AND user_id IS NOT DISTINCT FROM $7`,
  };
}
