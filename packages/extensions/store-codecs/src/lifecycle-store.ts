import { randomUUID } from "node:crypto";
import type { OwnershipScope } from "@arnilo/prism";
import { type SqlParams, sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import {
  type ApplyRetentionInput,
  assertHoldReason,
  assertLifecycleOwnership as assertOwnership,
  assertSupportedRetentionPolicy,
  decodeRetentionCursor,
  encodeRetentionCursor,
  type LegalHoldExportItem,
  type LegalHoldRecord,
  lifecyclePageLimit,
  PersistenceLifecycleError,
  type PersistenceLifecycleStore,
  rowToTenantQuota,
} from "./lifecycle.js";
import { assertOwnershipScope } from "./ownership.js";

/** What one store-side session delete did; `"held"` and `"missing"` wrote nothing (plan 241 Task 8). */
export type SqlSessionDeleteOutcome = "deleted" | "missing" | "held";

/** Options of {@link createSqlLifecycleStore}: the tables and the two store-specific steps. */
export interface SqlLifecycleStoreOptions {
  readonly tables: { readonly sessions: string; readonly holds: string; readonly quotas: string };
  /** The largest listing page (default 500). */
  readonly maxPageSize?: number;
  /** The store's one session delete, which `deleteSession` also uses (scope check, hold check, row deletes). */
  deleteSession(
    sessionId: string,
    options: { readonly scope: OwnershipScope; readonly checkScope: boolean },
  ): Promise<SqlSessionDeleteOutcome>;
  /**
   * Takes the session row lock the store's delete takes, inside the hold insert's transaction, so a hold and a
   * delete of the same session serialize. A store whose writers are already serialized (SQLite) passes none,
   * and the hold is one autocommit insert.
   */
  lockSession?(tx: StoreDriver, sessionId: string): Promise<void>;
}

/**
 * Plan 261 Task 16: legal holds, retention and tenant quotas for both SQL stores, over their {@link StoreDriver}.
 * Every listing and discovery is owner-column-scoped; quota consumption is one conditional `UPDATE`.
 */
export function createSqlLifecycleStore(driver: StoreDriver, options: SqlLifecycleStoreOptions): PersistenceLifecycleStore {
  const { dialect } = driver;
  const { sessions, holds, quotas } = options.tables;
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
  const ownership = (input: OwnershipScope): OwnershipScope => ({
    ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
    ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
    ...(input.userId === undefined ? {} : { userId: input.userId }),
  });

  const store: PersistenceLifecycleStore = {
    async putLegalHold(input) {
      assertOwnership(input);
      const reason = assertHoldReason(input.reason);
      const id = input.id ?? randomUUID();
      const createdAt = new Date().toISOString();
      const params = sqlParams(dialect);
      const insert = `INSERT INTO ${holds} (id, tenant_id, account_id, user_id, resource_kind, resource_id, reason, created_at, created_by, metadata)
         VALUES (${[
           id,
           ...ownerParams(input),
           input.resourceKind,
           input.resourceId,
           reason,
           createdAt,
           input.createdBy ?? null,
           input.metadata ? JSON.stringify(input.metadata) : null,
         ]
           .map((value) => params.bind(value))
           .join(", ")})`;
      const lockSession = options.lockSession;
      if (input.resourceKind === "session" && lockSession) {
        // A session hold takes the session row lock a delete takes (plan 241 Task 8), so the two serialize.
        await driver.transaction(async (tx) => {
          await lockSession(tx, input.resourceId);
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
        `SELECT * FROM ${holds}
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

    async applyRetention(input) {
      assertOwnership(input);
      assertSupportedRetentionPolicy(input.policy);
      const limit = lifecyclePageLimit(input.limit, maxPageSize);
      const discovered = input.candidates ? undefined : await discoverSessions(input, limit);
      const page = input.candidates ? input.candidates.slice(0, limit) : (discovered?.items ?? []).map((row) => row.id);
      const deleted: string[] = [];
      const skippedHeld: string[] = [];
      // The delete `deleteSession` uses (plan 241 Task 8): caller-named candidates pass its entry-scope
      // check, and an out-of-scope or absent one lands in no output field; discovered ids are already
      // owner-column-scoped and exclude held sessions in SQL, while keeping the deletion-time hold check
      // for holds placed concurrently between discovery and delete.
      const scope = ownership(input);
      for (const id of page) {
        const outcome = await options.deleteSession(id, { scope, checkScope: input.candidates !== undefined });
        if (outcome === "deleted") deleted.push(id);
        else if (outcome === "held") skippedHeld.push(id);
      }
      const lastDiscovered = discovered?.hasMore ? discovered.items.at(-1) : undefined;
      const nextCursor = lastDiscovered ? encodeRetentionCursor(lastDiscovered.updatedAt, lastDiscovered.id) : undefined;
      return { deleted, skippedHeld, ...(nextCursor === undefined ? {} : { nextCursor }) };
    },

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

  /** Expired, unheld sessions of exactly the caller's owner columns, oldest activity first, after the keyset cursor. */
  async function discoverSessions(
    input: ApplyRetentionInput,
    limit: number,
  ): Promise<{ readonly items: readonly { readonly id: string; readonly updatedAt: string }[]; readonly hasMore: boolean }> {
    const cursor = input.cursor === undefined ? undefined : decodeRetentionCursor(input.cursor);
    const maxAgeDays = input.policy.maxAgeDays;
    if (maxAgeDays === undefined) return { items: [], hasMore: false };
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const params = sqlParams(dialect);
    const clauses: string[] = [];
    for (const [column, value] of [
      ["tenant_id", input.tenantId],
      ["account_id", input.accountId],
      ["user_id", input.userId],
    ] as const) {
      clauses.push(value === undefined ? `s.${column} IS NULL` : `s.${column} = ${params.bind(value)}`);
    }
    clauses.push(`((s.expires_at IS NOT NULL AND s.expires_at <= ${params.bind(cutoff)}) OR s.updated_at <= ${params.bind(cutoff)})`);
    clauses.push(`NOT EXISTS (SELECT 1 FROM ${holds} h WHERE h.resource_kind = 'session' AND h.resource_id = s.id)`);
    if (cursor) clauses.push(`(s.updated_at, s.id) > (${params.bind(cursor.updatedAt)}, ${params.bind(cursor.id)})`);
    const rows = await driver.all(
      `SELECT s.id, s.updated_at FROM ${sessions} s
       WHERE ${clauses.join(" AND ")}
       ORDER BY s.updated_at ASC, s.id ASC
       LIMIT ${params.bind(limit + 1)}`,
      params.values,
    );
    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({ id: String(row.id), updatedAt: String(row.updated_at) }));
    return { items, hasMore };
  }
}

function rowToHold(row: Record<string, unknown>): LegalHoldRecord {
  return {
    id: String(row.id),
    resourceKind: row.resource_kind as LegalHoldRecord["resourceKind"],
    resourceId: String(row.resource_id),
    reason: String(row.reason),
    createdAt: String(row.created_at),
    ...(row.created_by == null ? {} : { createdBy: String(row.created_by) }),
    ...(row.metadata == null ? {} : { metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : (row.metadata as object) }),
    ...(row.tenant_id == null ? {} : { tenantId: String(row.tenant_id) }),
    ...(row.account_id == null ? {} : { accountId: String(row.account_id) }),
    ...(row.user_id == null ? {} : { userId: String(row.user_id) }),
  };
}
