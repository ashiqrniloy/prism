import { randomUUID } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import { createArchivingDelete, type RetentionArchives } from "./archive.js";
import { type SqlParams, sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { activeHoldSql, assertHoldResourceId } from "./holds.js";
import {
  assertHoldReason,
  assertLifecycleOwnership as assertOwnership,
  type LegalHoldExportItem,
  type LegalHoldRecord,
  lifecyclePageLimit,
  PersistenceLifecycleError,
  type PersistenceLifecycleStore,
  rowToTenantQuota,
} from "./lifecycle.js";
import { assertOwnershipScope, ownershipScope as ownership } from "./ownership.js";
import type { StoreTables } from "./query-builders.js";
import { createSqlRetention } from "./retention.js";
import { createRetentionSweep } from "./retention-sweep.js";
import type { StoredSessionState } from "./session-state.js";
import { canonicalSessionTimestamp } from "./timestamps.js";

/** What one store-side session delete did; every outcome but `"deleted"` wrote nothing (plan 241 Task 8). */
export type SqlSessionDeleteOutcome = "deleted" | "missing" | "held" | "changed";

/** Options of {@link createSqlLifecycleStore}: the tables and the two store-specific steps. */
export interface SqlLifecycleStoreOptions {
  /** `tables.holds` is what the hold checks read. */
  readonly tables: StoreTables;
  /** The legal-hold table `putLegalHold`, `releaseLegalHold` and the listings use. */
  readonly holdsTable: string;
  readonly quotasTable: string;
  /** The largest listing page (default 500). */
  readonly maxPageSize?: number;
  /** The host's archives. A policy that names one that is not here deletes nothing. */
  readonly archives?: RetentionArchives;
  /**
   * The store's one session delete, which `deleteSession` also uses (scope check, hold check, row deletes). With
   * `expected`, it compares the session's state in the same transaction and answers `"changed"` when it differs.
   */
  deleteSession(
    sessionId: string,
    options: { readonly scope: OwnershipScope; readonly checkScope: boolean; readonly expected?: StoredSessionState },
  ): Promise<SqlSessionDeleteOutcome>;
  /**
   * Runs first in the hold insert's transaction and waits for every delete in progress, whatever it deletes, so a
   * hold either blocks a delete or is placed after it. A store whose writers are already serialized (SQLite)
   * passes none, and the hold is one autocommit insert.
   */
  lockHolds?(tx: StoreDriver): Promise<void>;
}

/**
 * Plan 261 Task 16: legal holds, retention and tenant quotas for both SQL stores, over their {@link StoreDriver}.
 * Every listing and discovery is owner-column-scoped; quota consumption is one conditional `UPDATE`.
 */
export function createSqlLifecycleStore(driver: StoreDriver, options: SqlLifecycleStoreOptions): PersistenceLifecycleStore {
  const { dialect } = driver;
  const { holdsTable: holds, quotasTable: quotas } = options;
  const maxPageSize = options.maxPageSize;
  const postgres = dialect.name === "postgres";
  // `pg` cannot infer a type for a parameter that appears only in `$n IS NULL`.
  const text = (param: string) => (postgres ? `${param}::text` : param);
  const ownerParams = (input: OwnershipScope) => [input.tenantId ?? null, input.accountId ?? null, input.userId ?? null];
  /** The quota row of one owner and resource kind: the coalesced owner key of `prism_tenant_quotas_owner_kind_uidx`. */
  const quotaKey = (params: SqlParams, input: OwnershipScope & { readonly resourceKind: string }) =>
    `COALESCE(tenant_id, '') = COALESCE(${text(params.bind(input.tenantId ?? null))}, '')
     AND COALESCE(account_id, '') = COALESCE(${text(params.bind(input.accountId ?? null))}, '')
     AND COALESCE(user_id, '') = COALESCE(${text(params.bind(input.userId ?? null))}, '')
     AND resource_kind = ${params.bind(input.resourceKind)}`;

  const archiveAndDelete = createArchivingDelete(driver, options);
  const store: PersistenceLifecycleStore = {
    async putLegalHold(input) {
      assertOwnership(input);
      const reason = assertHoldReason(input.reason);
      assertHoldResourceId(input.resourceKind, input.resourceId);
      const expiresAt = input.expiresAt === undefined ? undefined : holdEnd(input.expiresAt);
      const id = input.id ?? randomUUID();
      const createdAt = new Date().toISOString();
      const params = sqlParams(dialect);
      const insert = `INSERT INTO ${holds} (id, tenant_id, account_id, user_id, resource_kind, resource_id, reason, created_at, created_by, metadata, expires_at)
         VALUES (${[
           id,
           ...ownerParams(input),
           input.resourceKind,
           input.resourceId,
           reason,
           createdAt,
           input.createdBy ?? null,
           input.metadata ? JSON.stringify(input.metadata) : null,
           expiresAt ?? null,
         ]
           .map((value) => params.bind(value))
           .join(", ")})`;
      const { lockHolds } = options;
      if (lockHolds) {
        await driver.transaction(async (tx) => {
          await lockHolds(tx);
          await tx.run(insert, params.values);
        });
      } else {
        await driver.run(insert, params.values);
      }
      return {
        id,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        reason,
        createdAt,
        ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        ...ownership(input),
      };
    },

    async releaseLegalHold(input) {
      assertOwnership(input);
      const select = sqlParams(dialect);
      const row = await driver.get(
        `SELECT tenant_id, account_id, user_id FROM ${holds} WHERE id = ${select.bind(input.id)}`,
        select.values,
      );
      if (!row) return false;
      assertOwnershipScope(
        input,
        {
          tenantId: (row.tenant_id as string | null) ?? undefined,
          accountId: (row.account_id as string | null) ?? undefined,
          userId: (row.user_id as string | null) ?? undefined,
        },
        () => new PersistenceLifecycleError("ownership mismatch", "ERR_PRISM_LIFECYCLE_OWNERSHIP"),
      );
      const remove = sqlParams(dialect);
      return (await driver.run(`DELETE FROM ${holds} WHERE id = ${remove.bind(input.id)}`, remove.values)).changes > 0;
    },

    async listLegalHolds(query) {
      assertOwnership(query);
      const limit = lifecyclePageLimit(query.limit, maxPageSize);
      const params = sqlParams(dialect);
      const optional = (column: string, value: string | undefined) => {
        const param = text(params.bind(value ?? null));
        return `(${param} IS NULL OR ${column} = ${postgres ? param : params.bind(value ?? null)})`;
      };
      const rows = await driver.all(
        `SELECT h.*, ${activeHoldSql(dialect, "h")} AS active FROM ${holds} h
         WHERE COALESCE(tenant_id,'') = COALESCE(${text(params.bind(query.tenantId ?? null))}, '')
           AND COALESCE(account_id,'') = COALESCE(${text(params.bind(query.accountId ?? null))}, '')
           AND COALESCE(user_id,'') = COALESCE(${text(params.bind(query.userId ?? null))}, '')
           AND ${optional("id", query.holdId)}
           AND ${optional("resource_kind", query.resourceKind)}
           AND ${optional("resource_id", query.resourceId)}
         ORDER BY created_at ASC, id ASC`,
        params.values,
      );
      const start = query.cursor ? rows.findIndex((row) => String(row.id) === query.cursor) + 1 : 0;
      const slice = rows.slice(Math.max(0, start), Math.max(0, start) + limit).map(rowToHold);
      const next = start + limit < rows.length ? slice.at(-1)?.id : undefined;
      return { items: slice, ...(next === undefined ? {} : { nextCursor: next }) };
    },

    ...createSqlRetention(driver, options, archiveAndDelete),
    sweep: createRetentionSweep(driver, options, archiveAndDelete),

    async exportUnderHold(input) {
      const page = await store.listLegalHolds({
        ...ownership(input),
        holdId: input.holdId,
        resourceKind: input.resourceKind,
        cursor: input.cursor,
        limit: input.limit,
        signal: input.signal,
      });
      return {
        items: page.items.map(
          (hold): LegalHoldExportItem => ({
            holdId: hold.id,
            resourceKind: hold.resourceKind,
            resourceId: hold.resourceId,
            reason: hold.reason,
            createdAt: hold.createdAt,
            ...(hold.expiresAt === undefined ? {} : { expiresAt: hold.expiresAt }),
            ...(hold.expired === undefined ? {} : { expired: hold.expired }),
            redacted: true,
          }),
        ),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      };
    },

    async setTenantQuota(input) {
      assertOwnership(input);
      if (!Number.isSafeInteger(input.limit) || input.limit < 0) {
        throw new PersistenceLifecycleError("limit must be a non-negative safe integer", "ERR_PRISM_LIFECYCLE_QUOTA");
      }
      const updatedAt = new Date().toISOString();
      const params = sqlParams(dialect);
      // Postgres names an expression in a conflict target only in parentheses; SQLite takes the bare expression.
      const target = postgres
        ? "(COALESCE(tenant_id, '')), (COALESCE(account_id, '')), (COALESCE(user_id, '')), resource_kind"
        : "COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind";
      const row = await driver.get(
        `INSERT INTO ${quotas} (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at)
         VALUES (${[randomUUID(), ...ownerParams(input), input.resourceKind, input.limit].map((value) => params.bind(value)).join(", ")}, 0, ${params.bind(updatedAt)})
         ON CONFLICT (${target})
         DO UPDATE SET limit_count = excluded.limit_count, updated_at = excluded.updated_at
         WHERE ${quotas}.used_count <= excluded.limit_count
         RETURNING limit_count, used_count, updated_at`,
        params.values,
      );
      if (!row) throw new PersistenceLifecycleError("quota already exceeded", "ERR_PRISM_LIFECYCLE_QUOTA");
      return {
        ...ownership(input),
        resourceKind: input.resourceKind,
        limit: Number(row.limit_count),
        used: Number(row.used_count),
        updatedAt: String(row.updated_at),
      };
    },

    async getTenantQuota(input) {
      assertOwnership(input);
      const params = sqlParams(dialect);
      const row = await driver.get(`SELECT * FROM ${quotas} WHERE ${quotaKey(params, input)}`, params.values);
      return row ? rowToTenantQuota(row) : null;
    },

    async consumeTenantQuota(input) {
      assertOwnership(input);
      const delta = input.delta ?? 1;
      if (!Number.isSafeInteger(delta) || delta < 1) {
        throw new PersistenceLifecycleError("delta must be a positive safe integer", "ERR_PRISM_LIFECYCLE_QUOTA");
      }
      const updatedAt = new Date().toISOString();
      const params = sqlParams(dialect);
      const deltaParam = params.bind(delta);
      const updatedParam = params.bind(updatedAt);
      // Postgres adds in bigint, so a near-limit `integer` column cannot overflow before the check.
      const set = postgres ? `(used_count + ${deltaParam}::bigint)::integer` : `used_count + ${deltaParam}`;
      // Bound in text order: SQLite's `?` is positional, so the owner key comes before the second `delta`.
      const key = quotaKey(params, input);
      const fits = postgres
        ? `used_count::bigint + ${deltaParam}::bigint <= limit_count::bigint`
        : `used_count <= limit_count - ${params.bind(delta)}`;
      const updated = await driver.get(
        `UPDATE ${quotas}
         SET used_count = ${set}, updated_at = ${updatedParam}
         WHERE ${key} AND ${fits}
         RETURNING limit_count, used_count`,
        params.values,
      );
      if (updated) {
        return {
          ...ownership(input),
          resourceKind: input.resourceKind,
          limit: Number(updated.limit_count),
          used: Number(updated.used_count),
          updatedAt,
        };
      }
      const exists = sqlParams(dialect);
      if (!(await driver.get(`SELECT 1 FROM ${quotas} WHERE ${quotaKey(exists, input)}`, exists.values))) {
        throw new PersistenceLifecycleError("tenant quota not configured", "ERR_PRISM_LIFECYCLE_QUOTA");
      }
      throw new PersistenceLifecycleError(`tenant quota exhausted for ${input.resourceKind}`, "ERR_PRISM_LIFECYCLE_QUOTA_EXHAUSTED");
    },
  };
  return store;
}

function rowToHold(row: Record<string, unknown>): LegalHoldRecord {
  return {
    id: String(row.id),
    resourceKind: row.resource_kind as LegalHoldRecord["resourceKind"],
    resourceId: String(row.resource_id),
    reason: String(row.reason),
    createdAt: String(row.created_at),
    ...(row.created_by == null ? {} : { createdBy: String(row.created_by) }),
    ...(row.expires_at == null ? {} : { expiresAt: String(row.expires_at) }),
    // SQLite answers 0 or 1, Postgres a boolean.
    ...(row.active ? {} : { expired: true as const }),
    ...(row.metadata == null ? {} : { metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata as object) }),
    ...(row.tenant_id == null ? {} : { tenantId: String(row.tenant_id) }),
    ...(row.account_id == null ? {} : { accountId: String(row.account_id) }),
    ...(row.user_id == null ? {} : { userId: String(row.user_id) }),
  };
}

/** The canonical end date of a hold. A past date is refused: the hold would protect nothing. */
function holdEnd(value: string): string {
  let end: string | undefined;
  try {
    end = canonicalSessionTimestamp(value);
  } catch {
    end = undefined;
  }
  if (end === undefined || Date.parse(end) <= Date.now()) {
    throw new PersistenceLifecycleError("expiresAt must be a future ISO 8601 timestamp with a time zone", "ERR_PRISM_LIFECYCLE_HOLD");
  }
  return end;
}
