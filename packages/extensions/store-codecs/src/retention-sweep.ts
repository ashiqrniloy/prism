/**
 * The host-called retention sweep: every stored policy, then every session whose own expiry has passed, across all
 * owners. Each session is archived when its policy says so and deleted by the store's one hold-checked delete.
 */
import type { OwnershipScope, RetentionPolicy } from "@arnilo/prism";
import type { createArchivingDelete } from "./archive.js";
import { type SqlParams, sqlParams } from "./dialect.js";
import type { StoreDriver } from "./driver.js";
import { anyHoldSql, heldSessionsSql } from "./holds.js";
import {
  assertSupportedRetentionPolicy,
  DEFAULT_LIFECYCLE_PAGE_SIZE,
  DEFAULT_MAX_STORE_PAGE_SIZE,
  DEFAULT_RETENTION_SWEEP_LIMIT,
  DEFAULT_RETENTION_SWEEP_MAX_FAILURES,
  PersistenceLifecycleError,
  type PersistenceLifecycleStore,
  type RetentionFailure,
} from "./lifecycle.js";
import type { SqlLifecycleStoreOptions } from "./lifecycle-store.js";
import { ownershipColumns } from "./query-semantics.js";
import {
  assignedPolicyIdSql,
  effectivePolicyIdSql,
  retentionCutoff,
  rowToRetentionPolicy,
  sessionExpiredSql,
  sessionPageSql,
} from "./retention.js";
import { rowToSessionState } from "./session-state.js";

/** The hold kinds that can keep a session ({@link heldSessionsSql}). */
const SESSION_HOLD_KINDS = ["session", "entry", "run", "event", "tool_call", "usage", "feedback"] as const;

/** One set of due sessions, read page by page in the order of `order`. */
interface SweepPass {
  readonly order: "updated_at" | "expires_at";
  /** The due sessions, held ones included, as conditions on alias `s`. */
  due(params: SqlParams): string[];
  /** More conditions for the held count, so no session is counted in two passes. */
  heldOnly?(params: SqlParams): string[];
  /** The policy of these sessions; absent when each session brings its own. */
  readonly policy?: RetentionPolicy;
}

export function createRetentionSweep(
  driver: StoreDriver,
  options: SqlLifecycleStoreOptions,
  archiveAndDelete: ReturnType<typeof createArchivingDelete>,
): PersistenceLifecycleStore["sweep"] {
  const { dialect } = driver;
  const { tables } = options;
  const effective = effectivePolicyIdSql(dialect, tables);
  const assigned = assignedPolicyIdSql(tables);
  const pageSize = Math.min(DEFAULT_LIFECYCLE_PAGE_SIZE, options.maxPageSize ?? DEFAULT_MAX_STORE_PAGE_SIZE);

  return async function sweep(input = {}) {
    const limit = positive(input.limit ?? DEFAULT_RETENTION_SWEEP_LIMIT, "limit");
    const maxFailures = positive(input.maxFailures ?? DEFAULT_RETENTION_SWEEP_MAX_FAILURES, "maxFailures");
    const now = sweepTime(input.now);
    const { signal } = input;
    const nowText = new Date(now).toISOString();

    const counts = { deleted: 0, archived: 0, skippedHeld: 0, skippedChanged: 0, failed: 0 };
    const failures: RetentionFailure[] = [];
    // Sessions this sweep already gave up on: the expiry pass can meet them again.
    const left = new Set<string>();
    const stopped = () => counts.deleted >= limit || signal?.aborted === true;
    // Failures by policy id, `""` for the sessions without a policy: a broken archive ends only its own policy.
    const failedBy = new Map<string, number>();
    const exhausted = (policyId = "") => (failedBy.get(policyId) ?? 0) >= maxFailures;
    const fail = (failure: RetentionFailure) => {
      counts.failed++;
      failedBy.set(failure.policyId ?? "", (failedBy.get(failure.policyId ?? "") ?? 0) + 1);
      if (failures.length < maxFailures) failures.push(failure);
    };

    // Held sessions never appear in a page, so they are counted apart, and only when there is a hold at all.
    const anyHold = !stopped() && (await driver.get(anyHoldSql(dialect, tables.holds, SESSION_HOLD_KINDS))) !== undefined;

    let afterPolicy = "";
    for (let more = true; more && !stopped(); ) {
      const params = sqlParams(dialect);
      const rows = await driver.all(
        `SELECT * FROM ${tables.retentionPolicies} WHERE id > ${params.bind(afterPolicy)} ORDER BY id ASC LIMIT ${params.bind(pageSize)}`,
        params.values,
      );
      more = rows.length === pageSize;
      for (const row of rows) {
        if (stopped()) break;
        const policy = rowToRetentionPolicy(row);
        afterPolicy = policy.id;
        const code = unsupported(policy);
        if (code !== undefined) fail({ policyId: policy.id, code });
        else if (policy.maxAgeDays !== undefined) await sweepPolicy(policy, policy.maxAgeDays);
      }
    }
    if (!stopped()) {
      await sweepPass({ order: "expires_at", due: (params) => [sessionExpiredSql(params, nowText)] });
    }
    return { ...counts, failures };

    /** The sessions assigned to the policy, then the unassigned ones it is the default of. */
    async function sweepPolicy(policy: RetentionPolicy, maxAgeDays: number): Promise<void> {
      const covered = (params: SqlParams) => [
        `s.updated_at <= ${params.bind(retentionCutoff(maxAgeDays, now))}`,
        `${effective} = ${params.bind(policy.id)}`,
      ];
      // The expiry pass counts a held session that has also expired.
      const heldOnly = (params: SqlParams) => [`(s.expires_at IS NULL OR NOT ${sessionExpiredSql(params, nowText)})`];
      await sweepPass({
        order: "updated_at",
        policy,
        heldOnly,
        due: (params) => [`s.retention_policy_id = ${params.bind(policy.id)}`, ...covered(params)],
      });
      if (policy.metadata?.default !== true || stopped() || exhausted(policy.id)) return;
      await sweepPass({
        order: "updated_at",
        policy,
        heldOnly,
        due: (params) => [
          "s.retention_policy_id IS NULL",
          // For the index; the rule itself is in `covered`.
          ...ownershipColumns(policy as OwnershipScope).map(([column, value]) => `s.${column} = ${params.bind(value)}`),
          ...covered(params),
        ],
      });
    }

    async function sweepPass(pass: SweepPass): Promise<void> {
      if (anyHold) counts.skippedHeld += await countHeld(pass);
      let after: { readonly value: string; readonly id: string } | undefined;
      for (;;) {
        const params = sqlParams(dialect);
        const clauses = [
          ...pass.due(params),
          `s.id NOT IN (${heldSessionsSql(dialect, tables)})`,
          ...notGovernedBy(params, pass.policy ? [] : [...failedBy.keys()].filter(exhausted)),
        ];
        if (after) clauses.push(`(s.${pass.order}, s.id) > (${params.bind(after.value)}, ${params.bind(after.id)})`);
        const size = Math.min(pageSize, limit - counts.deleted);
        const more = pass.policy ? "" : `, ${effective} AS policy_id, ${assigned} AS assigned_id`;
        const rows = await driver.all(sessionPageSql(tables, clauses, pass.order, params.bind(size), more), params.values);
        for (const row of rows) {
          after = { value: String(row[pass.order]), id: String(row.id) };
          if (!left.has(after.id)) await sweepSession(row, pass.policy);
          if (stopped() || (pass.policy && exhausted(pass.policy.id))) return;
        }
        if (rows.length < size) return;
      }
    }

    async function sweepSession(row: Record<string, unknown>, passPolicy: RetentionPolicy | undefined): Promise<void> {
      const session = rowToSessionState(row);
      const id = passPolicy?.id ?? row.policy_id ?? row.assigned_id;
      const policyId = id == null ? undefined : String(id);
      if (exhausted(policyId)) return;
      try {
        // Its policy is there and may name an archive, but belongs to another owner: deleting without it is not safe.
        if (!passPolicy && row.policy_id == null && policyId !== undefined) {
          throw new PersistenceLifecycleError("the assigned policy belongs to another owner", "ERR_PRISM_LIFECYCLE_OWNERSHIP");
        }
        const policy = passPolicy ?? (policyId === undefined ? undefined : await loadPolicy(policyId));
        const { outcome, archived } = await archiveAndDelete(session, policy, { signal });
        if (outcome === "deleted") {
          counts.deleted++;
          if (archived) counts.archived++;
        } else if (outcome === "held") {
          counts.skippedHeld++;
          left.add(session.id);
        } else if (outcome === "changed") {
          counts.skippedChanged++;
          left.add(session.id);
        }
      } catch (error) {
        // An archive that stops on the caller's signal did not fail.
        if (signal?.aborted) return;
        left.add(session.id);
        fail({ sessionId: session.id, ...(policyId === undefined ? {} : { policyId }), code: failureCode(error) });
      }
    }
  };

  /** Leaves out the sessions of the policies that already had too many failures. */
  function notGovernedBy(params: SqlParams, ended: readonly string[]): string[] {
    if (ended.length === 0) return [];
    return [`COALESCE(${effective}, ${assigned}, '') NOT IN (${ended.map((id) => params.bind(id)).join(", ")})`];
  }

  async function countHeld(pass: SweepPass): Promise<number> {
    const params = sqlParams(dialect);
    const clauses = [...pass.due(params), ...(pass.heldOnly?.(params) ?? []), `s.id IN (${heldSessionsSql(dialect, tables)})`];
    const row = await driver.get(`SELECT COUNT(*) AS held FROM ${tables.sessions} s WHERE ${clauses.join(" AND ")}`, params.values);
    return Number(row?.held ?? 0);
  }

  /** The policy that governs an expired session. When it was deleted a moment ago, its archive is not known: refuse. */
  async function loadPolicy(id: string): Promise<RetentionPolicy> {
    const params = sqlParams(dialect);
    const row = await driver.get(`SELECT * FROM ${tables.retentionPolicies} WHERE id = ${params.bind(id)}`, params.values);
    if (!row) throw new PersistenceLifecycleError("retention policy not found", "ERR_PRISM_LIFECYCLE_POLICY_NOT_FOUND");
    const policy = rowToRetentionPolicy(row);
    assertSupportedRetentionPolicy(policy);
    return policy;
  }
}

function unsupported(policy: RetentionPolicy): string | undefined {
  try {
    assertSupportedRetentionPolicy(policy);
    return undefined;
  } catch (error) {
    return failureCode(error);
  }
}

/** A code only: a database or archive error message can hold a value or a connection string. */
function failureCode(error: unknown): string {
  const code = (error as { readonly code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : "ERR_PRISM_PERSISTENCE_LIFECYCLE";
}

function sweepTime(value: Date | undefined): number {
  const now = value === undefined ? Date.now() : value.getTime();
  if (!Number.isFinite(now)) throw new PersistenceLifecycleError("now must be a valid Date", "ERR_PRISM_LIFECYCLE_LIMITS");
  return now;
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PersistenceLifecycleError(`${name} must be a positive integer`, "ERR_PRISM_LIFECYCLE_LIMITS");
  }
  return value;
}
