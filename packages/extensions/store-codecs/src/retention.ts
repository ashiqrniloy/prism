import { randomUUID } from "node:crypto";
import type { OwnershipScope, RetentionPolicy } from "@arnilo/prism";
import { type createArchivingDelete, resolveRetentionArchive } from "./archive.js";
import { type SqlParams, type StoreDialect, sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { heldSessionsSql } from "./holds.js";
import {
  type ApplyRetentionInput,
  assertLifecycleOwnership,
  assertStorableRetentionPolicy,
  assertSupportedRetentionPolicy,
  decodeRetentionCursor,
  encodeRetentionCursor,
  lifecyclePageLimit,
  PersistenceLifecycleError,
  type PersistenceLifecycleStore,
  type RetentionFailure,
} from "./lifecycle.js";
import type { SqlLifecycleStoreOptions } from "./lifecycle-store.js";
import { ownershipScope } from "./ownership.js";
import type { StoreTables } from "./query-builders.js";
import { ownershipColumns } from "./query-semantics.js";
import { rowToSessionState, type StoredSessionState, sessionStateColumns } from "./session-state.js";
import { canonicalSessionTimestamp } from "./timestamps.js";

const DAY_MS = 86_400_000;

const optionalText = (value: unknown) => (value ? String(value) : undefined);
const optionalNumber = (value: unknown) => (value == null ? undefined : Number(value));
const optionalJson = <T>(value: unknown) => (value == null ? undefined : (JSON.parse(String(value)) as T));

/** A `prism_retention_policies` row as the kernel's {@link RetentionPolicy}. */
export function rowToRetentionPolicy(row: Record<string, unknown>): RetentionPolicy {
  return {
    id: String(row.id),
    tenantId: optionalText(row.tenant_id),
    accountId: optionalText(row.account_id),
    userId: optionalText(row.user_id),
    name: optionalText(row.name),
    maxAgeDays: optionalNumber(row.max_age_days),
    maxEntriesPerSession: optionalNumber(row.max_entries_per_session),
    maxTotalBytes: optionalNumber(row.max_total_bytes),
    // An empty name stays a name: it matches no archive, so the policy deletes nothing.
    archiveStore: row.archive_store == null ? undefined : String(row.archive_store),
    appliedKinds: optionalJson(row.applied_kinds),
    createdAt: String(row.created_at),
    metadata: optionalJson(row.metadata),
  };
}

/** Policy `p` may govern session `s`: every owner key the policy names is the session's. */
export const POLICY_COVERS_SESSION = ["tenant_id", "account_id", "user_id"]
  .map((column) => `(p.${column} IS NULL OR p.${column} = s.${column})`)
  .join(" AND ");

/**
 * An assigned policy was checked with {@link POLICY_COVERS_SESSION} when it was assigned. A later entry without the
 * owner's stamp clears an owner column of the session, which takes no policy away; another owner in it does.
 */
const ASSIGNED_POLICY_COVERS_SESSION = ["tenant_id", "account_id", "user_id"]
  .map((column) => `(p.${column} IS NULL OR s.${column} IS NULL OR p.${column} = s.${column})`)
  .join(" AND ");

/** The id of the stored policy that is assigned to session `s`, whether it covers the session or not. */
export const assignedPolicyIdSql = (tables: StoreTables) =>
  `(SELECT p.id FROM ${tables.retentionPolicies} p WHERE p.id = s.retention_policy_id)`;

/**
 * The id of the one stored policy that governs session `s`, or NULL, as a scalar subquery. A session with an
 * assigned policy has that policy, and none when the policy is gone or belongs to another owner than the session.
 * Any other session has a default policy (`metadata: { default: true }`): the one that names the most of its owner
 * keys, then the newest, then the greatest id.
 */
export function effectivePolicyIdSql(dialect: StoreDialect, tables: StoreTables): string {
  const isDefault =
    dialect.name === "sqlite" ? "json_type(p.metadata, '$.default') = 'true'" : "p.metadata::jsonb -> 'default' = 'true'::jsonb";
  const named = ["tenant_id", "account_id", "user_id"].map((column) => `CASE WHEN p.${column} IS NULL THEN 0 ELSE 1 END`).join(" + ");
  return `(SELECT p.id FROM ${tables.retentionPolicies} p
         WHERE (p.id = s.retention_policy_id AND ${ASSIGNED_POLICY_COVERS_SESSION})
            OR (s.retention_policy_id IS NULL AND ${isDefault} AND ${POLICY_COVERS_SESSION})
         ORDER BY ${named} DESC, p.created_at DESC, p.id DESC LIMIT 1)`;
}

/**
 * Session `s` has passed its own `expires_at`. The comparison is on text, so only a value in the store's one form
 * counts: an older version that still runs can write another form, which could sort as past hours early.
 */
export const sessionExpiredSql = (params: SqlParams, nowText: string) =>
  `(s.expires_at <= ${params.bind(nowText)} AND s.expires_at LIKE '____-__-__T__:__:__.___Z')`;

/**
 * Session `s` is due: its own `expires_at` has passed (whatever the policy says), or its last activity is older
 * than the policy's `maxAgeDays`.
 */
export function retentionDueSql(params: SqlParams, policy: Pick<RetentionPolicy, "maxAgeDays">, now = Date.now()): string {
  const expired = sessionExpiredSql(params, new Date(now).toISOString());
  if (policy.maxAgeDays === undefined) return expired;
  return `(${expired} OR s.updated_at <= ${params.bind(retentionCutoff(policy.maxAgeDays, now))})`;
}

/** The newest last activity that is `maxAgeDays` old at `now`. */
export function retentionCutoff(maxAgeDays: number, now: number): string {
  // An age beyond the epoch matches no session; a Date cannot hold every storable day count.
  return new Date(Math.max(0, now - maxAgeDays * DAY_MS)).toISOString();
}

type RetentionMethods = Pick<
  PersistenceLifecycleStore,
  "putRetentionPolicy" | "deleteRetentionPolicy" | "assignRetentionPolicy" | "setSessionExpiry" | "applyRetention"
>;

/**
 * Stored retention policies, their assignment, session expiry and `applyRetention`, for both SQL stores. Every
 * write is one conditional statement, so it needs no transaction on either store.
 */
export function createSqlRetention(
  driver: StoreDriver,
  options: SqlLifecycleStoreOptions,
  archiveAndDelete: ReturnType<typeof createArchivingDelete>,
): RetentionMethods {
  const { dialect } = driver;
  const { tables, maxPageSize } = options;
  const policies = tables.retentionPolicies;

  return {
    async putRetentionPolicy(input) {
      input.signal?.throwIfAborted();
      assertLifecycleOwnership(input);
      assertStorableRetentionPolicy(input);
      // A store without archives still stores the name: another process with the archive can run the sweep.
      if (input.archiveStore !== undefined && options.archives) resolveRetentionArchive(options.archives, input.archiveStore);
      const params = sqlParams(dialect);
      const values = [
        input.id ?? randomUUID(),
        input.tenantId ?? null,
        input.accountId ?? null,
        input.userId ?? null,
        input.name ?? null,
        input.maxAgeDays ?? null,
        input.archiveStore ?? null,
        new Date().toISOString(),
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
      ].map((value) => params.bind(value));
      const row = await driver.get(
        `INSERT INTO ${policies} (id, tenant_id, account_id, user_id, name, max_age_days, archive_store, created_at, metadata)
         VALUES (${values.join(", ")})
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, max_age_days = excluded.max_age_days, archive_store = excluded.archive_store, metadata = excluded.metadata
         WHERE ${["tenant_id", "account_id", "user_id"].map((column) => dialect.nullSafeEq(`${policies}.${column}`, `excluded.${column}`)).join(" AND ")}
         RETURNING *`,
        params.values,
      );
      if (!row) throw new PersistenceLifecycleError("ownership mismatch", "ERR_PRISM_LIFECYCLE_OWNERSHIP");
      return rowToRetentionPolicy(row);
    },

    async deleteRetentionPolicy(input) {
      input.signal?.throwIfAborted();
      assertLifecycleOwnership(input);
      const params = sqlParams(dialect);
      const sql = `DELETE FROM ${policies} WHERE id = ${params.bind(input.id)} AND ${exactOwner(params, dialect, input)}`;
      return (await driver.run(sql, params.values)).changes > 0;
    },

    async assignRetentionPolicy(input) {
      input.signal?.throwIfAborted();
      const params = sqlParams(dialect);
      const set = `retention_policy_id = ${params.bind(input.policyId)}`;
      return updateSession(input, params, set, () =>
        input.policyId === null
          ? []
          : [`EXISTS (SELECT 1 FROM ${policies} p WHERE p.id = ${params.bind(input.policyId)} AND ${POLICY_COVERS_SESSION})`],
      );
    },

    async setSessionExpiry(input) {
      input.signal?.throwIfAborted();
      const params = sqlParams(dialect);
      return updateSession(
        input,
        params,
        `expires_at = ${params.bind(input.expiresAt === null ? null : canonicalExpiry(input.expiresAt))}`,
      );
    },

    async applyRetention(input) {
      input.signal?.throwIfAborted();
      assertRetentionInput(input);
      const limit = lifecyclePageLimit(input.limit, maxPageSize);
      const policy = input.policy ?? (await storedPolicy(input.policyId as string, input));
      if (policy.archiveStore !== undefined) resolveRetentionArchive(options.archives, policy.archiveStore);
      const discovered = input.candidates ? undefined : await discoverSessions(input, policy, limit);
      const deleted: string[] = [];
      const skippedHeld: string[] = [];
      const skippedChanged: string[] = [];
      const failed: RetentionFailure[] = [];
      // The delete `deleteSession` uses: caller-named candidates pass its entry-scope check, and an out-of-scope or
      // absent one lands in no output field; discovered ids are already owner-column-scoped and exclude held
      // sessions in SQL, while keeping the deletion-time hold check for holds placed between discovery and delete.
      const scope = ownershipScope(input);
      const checkScope = input.candidates !== undefined;
      for (const item of discovered?.items ?? input.candidates?.slice(0, limit) ?? []) {
        const id = typeof item === "string" ? item : item.id;
        try {
          const outcome = await removeOne(item);
          if (outcome === "deleted") deleted.push(id);
          else if (outcome === "held") skippedHeld.push(id);
          else if (outcome === "changed") skippedChanged.push(id);
        } catch (error) {
          if (!(error instanceof PersistenceLifecycleError)) throw error;
          input.signal?.throwIfAborted();
          failed.push({ sessionId: id, policyId: policy.id, code: error.code });
        }
      }
      const lastDiscovered = discovered?.hasMore ? discovered.items.at(-1) : undefined;
      const nextCursor = lastDiscovered ? encodeRetentionCursor(lastDiscovered.updatedAt, lastDiscovered.id) : undefined;
      return {
        deleted,
        skippedHeld,
        ...(skippedChanged.length === 0 ? {} : { skippedChanged }),
        ...(failed.length === 0 ? {} : { failed }),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };

      async function removeOne(item: StoredSessionState | string) {
        // A caller-named candidate without an archive has no earlier state to compare: the caller chose it.
        if (typeof item === "string" && policy.archiveStore === undefined) return options.deleteSession(item, { scope, checkScope });
        const session = typeof item === "string" ? await sessionInScope(item, scope) : item;
        if (!session) return "missing";
        return (await archiveAndDelete(session, policy, { scope, checkScope, signal: input.signal })).outcome;
      }
    },
  };

  /** A caller-named session, by the rule of `deleteSession`: every named owner key matches and it has an entry. */
  async function sessionInScope(id: string, scope: OwnershipScope): Promise<StoredSessionState | undefined> {
    const params = sqlParams(dialect);
    const where = [
      `s.id = ${params.bind(id)}`,
      `EXISTS (SELECT 1 FROM ${tables.entries} present WHERE present.session_id = s.id)`,
      ...ownershipColumns(scope).map(([column, value]) => `s.${column} = ${params.bind(value)}`),
    ];
    const row = await driver.get(
      `SELECT ${sessionStateColumns(tables)} FROM ${tables.sessions} s WHERE ${where.join(" AND ")}`,
      params.values,
    );
    return row && rowToSessionState(row);
  }

  /**
   * One conditional `UPDATE` of a session on the named owner keys; `false` on a miss, whatever the reason. It never
   * moves `updated_at` or `version`: a retention setting is not session activity. `params` holds the SET values.
   */
  async function updateSession(
    input: OwnershipScope & { readonly sessionId: string },
    params: SqlParams,
    set: string,
    more: () => string[] = () => [],
  ): Promise<boolean> {
    assertLifecycleOwnership(input);
    const where = [
      `s.id = ${params.bind(input.sessionId)}`,
      ...ownershipColumns(input).map(([column, value]) => `s.${column} = ${params.bind(value)}`),
      ...more(),
    ];
    return (await driver.run(`UPDATE ${tables.sessions} AS s SET ${set} WHERE ${where.join(" AND ")}`, params.values)).changes > 0;
  }

  async function storedPolicy(id: string, scope: OwnershipScope): Promise<RetentionPolicy> {
    const params = sqlParams(dialect);
    const row = await driver.get(
      `SELECT * FROM ${policies} WHERE id = ${params.bind(id)} AND ${exactOwner(params, dialect, scope)}`,
      params.values,
    );
    if (!row) throw new PersistenceLifecycleError("retention policy not found", "ERR_PRISM_LIFECYCLE_POLICY_NOT_FOUND");
    const policy = rowToRetentionPolicy(row);
    assertSupportedRetentionPolicy(policy);
    return policy;
  }

  /**
   * Due, unheld sessions, oldest activity first, after the keyset cursor. An inline policy takes the sessions of
   * exactly the caller's owner columns; a stored one takes the sessions it governs ({@link effectivePolicyIdSql}).
   */
  async function discoverSessions(
    input: ApplyRetentionInput,
    policy: RetentionPolicy,
    limit: number,
  ): Promise<{ readonly items: readonly StoredSessionState[]; readonly hasMore: boolean }> {
    const cursor = input.cursor === undefined ? undefined : decodeRetentionCursor(input.cursor);
    const params = sqlParams(dialect);
    const clauses: string[] = [];
    if (input.policy) {
      for (const [column, value] of [
        ["tenant_id", input.tenantId],
        ["account_id", input.accountId],
        ["user_id", input.userId],
      ] as const) {
        clauses.push(value === undefined ? `s.${column} IS NULL` : `s.${column} = ${params.bind(value)}`);
      }
    } else {
      for (const [column, value] of ownershipColumns(input)) clauses.push(`s.${column} = ${params.bind(value)}`);
      clauses.push(`${effectivePolicyIdSql(dialect, tables)} = ${params.bind(policy.id)}`);
    }
    clauses.push(retentionDueSql(params, policy));
    clauses.push(`s.id NOT IN (${heldSessionsSql(dialect, tables)})`);
    if (cursor) clauses.push(`(s.updated_at, s.id) > (${params.bind(cursor.updatedAt)}, ${params.bind(cursor.id)})`);
    const rows = await driver.all(sessionPageSql(tables, clauses, "updated_at", params.bind(limit + 1)), params.values);
    const hasMore = rows.length > limit;
    return { items: (hasMore ? rows.slice(0, limit) : rows).map(rowToSessionState), hasMore };
  }
}

/** A page of session states, oldest `order` first. The rows are counted only for the sessions of the page. */
export function sessionPageSql(
  tables: StoreTables,
  clauses: readonly string[],
  order: "updated_at" | "expires_at",
  limit: string,
  more = "",
): string {
  return `SELECT ${sessionStateColumns(tables)}${more} FROM (
         SELECT * FROM ${tables.sessions} s WHERE ${clauses.join(" AND ")} ORDER BY s.${order} ASC, s.id ASC LIMIT ${limit}
       ) s ORDER BY s.${order} ASC, s.id ASC`;
}

/** The row belongs to exactly this owner: an unnamed key means `NULL`. */
function exactOwner(params: SqlParams, dialect: StoreDialect, scope: OwnershipScope): string {
  return (
    [
      ["tenant_id", scope.tenantId],
      ["account_id", scope.accountId],
      ["user_id", scope.userId],
    ] as const
  )
    .map(([column, value]) => dialect.nullSafeEq(column, params.bind(value ?? null)))
    .join(" AND ");
}

function assertRetentionInput(input: ApplyRetentionInput): void {
  assertLifecycleOwnership(input);
  if ((input.policy === undefined) === (input.policyId === undefined)) {
    throw new PersistenceLifecycleError("applyRetention takes exactly one of policy and policyId", "ERR_PRISM_LIFECYCLE_LIMITS");
  }
  if (input.policyId !== undefined && input.candidates !== undefined) {
    throw new PersistenceLifecycleError("candidates cannot be used with policyId", "ERR_PRISM_LIFECYCLE_LIMITS");
  }
  if (input.policy) assertSupportedRetentionPolicy(input.policy);
}

function canonicalExpiry(value: string): string {
  try {
    return canonicalSessionTimestamp(value);
  } catch {
    throw new PersistenceLifecycleError(
      "expiresAt must be an ISO 8601 timestamp with a time zone, or null to clear it",
      "ERR_PRISM_LIFECYCLE_LIMITS",
    );
  }
}
