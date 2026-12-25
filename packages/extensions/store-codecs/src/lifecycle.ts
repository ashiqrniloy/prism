import type { OwnershipScope, PersistencePage, PersistenceQuery, RetentionPolicy } from "@arnilo/prism";
import { assertOwnershipRequired } from "./ownership.js";

/** Resource classes covered by holds, quotas, and retention sweeps. */
export type PersistenceResourceKind =
  | "session"
  | "entry"
  | "run"
  | "event"
  | "tool_call"
  | "usage"
  | "checkpoint"
  | "feedback"
  | "audit"
  | "work_artifact"
  | "connector_operation";

export const DEFAULT_LIFECYCLE_PAGE_SIZE = 100;
/**
 * Default largest page of a checkpoint, lifecycle, feedback or ledger listing in the SQL stores; the host sets
 * `createSqlitePersistence({ maxPageSize })` / `createPostgresPersistence({ maxPageSize })`.
 */
export const DEFAULT_MAX_STORE_PAGE_SIZE = 500;
/** The largest legal-hold `reason`, in UTF-8 bytes; `assertHoldReason` refuses a longer one. */
export const HARD_MAX_HOLD_REASON_BYTES = 8 * 1024;
/** Most sessions one `sweep` call deletes when the caller names no `limit`. */
export const DEFAULT_RETENTION_SWEEP_LIMIT = 500;
/** Most failures of one stored policy (and of the sessions without one) before `sweep` leaves it, when the caller names no `maxFailures`. */
export const DEFAULT_RETENTION_SWEEP_MAX_FAILURES = 100;

export class PersistenceLifecycleError extends Error {
  constructor(
    message: string,
    readonly code = "ERR_PRISM_PERSISTENCE_LIFECYCLE",
  ) {
    super(message);
    this.name = "PersistenceLifecycleError";
  }
}

export interface LegalHoldRecord extends OwnershipScope {
  readonly id: string;
  readonly resourceKind: PersistenceResourceKind;
  readonly resourceId: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly createdBy?: string;
  /** When the hold ends (UTC). Absent means it lasts until `releaseLegalHold`. */
  readonly expiresAt?: string;
  /** Set when `expiresAt` has passed: the hold is still listed and no longer blocks a delete. */
  readonly expired?: true;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PutLegalHoldInput extends OwnershipScope {
  readonly resourceKind: PersistenceResourceKind;
  /** The row id; for a checkpoint, `checkpointResourceId({ namespace, key })`. */
  readonly resourceId: string;
  readonly reason: string;
  readonly id?: string;
  readonly createdBy?: string;
  /** A future ISO 8601 timestamp with a time zone, after which the hold no longer blocks. */
  readonly expiresAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface ReleaseLegalHoldInput extends OwnershipScope {
  readonly id: string;
  readonly signal?: AbortSignal;
}

export interface LegalHoldQuery extends PersistenceQuery, OwnershipScope {
  readonly resourceKind?: PersistenceResourceKind;
  readonly resourceId?: string;
  readonly holdId?: string;
  readonly signal?: AbortSignal;
}

/** A policy to store. An existing `id` with the same owner is replaced; `createdAt` stays. */
export interface PutRetentionPolicyInput extends Omit<RetentionPolicy, "id" | "createdAt"> {
  readonly id?: string;
  readonly signal?: AbortSignal;
}

export interface DeleteRetentionPolicyInput extends OwnershipScope {
  readonly id: string;
  readonly signal?: AbortSignal;
}

export interface AssignRetentionPolicyInput extends OwnershipScope {
  readonly sessionId: string;
  /** `null` removes the assignment. */
  readonly policyId: string | null;
  readonly signal?: AbortSignal;
}

export interface SetSessionExpiryInput extends OwnershipScope {
  readonly sessionId: string;
  /** An ISO 8601 timestamp with a time zone; `null` clears it. */
  readonly expiresAt: string | null;
  readonly signal?: AbortSignal;
}

/** Takes exactly one of `policy` (inline) and `policyId` (stored). */
export interface ApplyRetentionInput extends OwnershipScope {
  /** Applies to the sessions of exactly this owner. */
  readonly policy?: RetentionPolicy;
  /** A stored policy of exactly this owner. It applies to the sessions it governs, and takes no `candidates`. */
  readonly policyId?: string;
  readonly candidates?: readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ApplyRetentionResult {
  readonly deleted: readonly string[];
  readonly skippedHeld: readonly string[];
  /** Sessions that changed after they were found due, or while they were archived; they stay. Absent when there are none. */
  readonly skippedChanged?: readonly string[];
  /** Sessions whose archive failed; they stay. Absent when there are none. */
  readonly failed?: readonly RetentionFailure[];
  readonly nextCursor?: string;
}

/** One session, or one whole policy, that retention could not handle. Never a message: a host's error can hold a secret. */
export interface RetentionFailure {
  readonly sessionId?: string;
  readonly policyId?: string;
  /** For example `ERR_PRISM_LIFECYCLE_ARCHIVE_FAILED`, or the database driver's own code. */
  readonly code: string;
}

export interface RetentionSweepInput {
  /** The most sessions to delete (default 500). */
  readonly limit?: number;
  /** The most failures of one policy before the sweep leaves its other sessions and goes on (default 100). */
  readonly maxFailures?: number;
  /** Stops the sweep between two sessions; the result then counts what was done. */
  readonly signal?: AbortSignal;
  /** The time that ages and expiries are compared with (default: now). */
  readonly now?: Date;
}

/** What one `sweep` did, in sessions. */
export interface RetentionSweepResult {
  readonly deleted: number;
  /** How many of the deleted sessions were archived first. */
  readonly archived: number;
  /** Due sessions that a legal hold keeps, for the policies the sweep reached. */
  readonly skippedHeld: number;
  /** Sessions that changed between the check and the delete; the next sweep looks at them again. */
  readonly skippedChanged: number;
  readonly failed: number;
  /** The first `maxFailures` failures. */
  readonly failures: readonly RetentionFailure[];
}

export interface LegalHoldExportItem {
  readonly holdId: string;
  readonly resourceKind: PersistenceResourceKind;
  readonly resourceId: string;
  readonly reason: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly expired?: true;
  readonly redacted: true;
}

export interface ExportUnderHoldInput extends OwnershipScope {
  readonly holdId?: string;
  readonly resourceKind?: PersistenceResourceKind;
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface TenantQuota extends OwnershipScope {
  readonly resourceKind: PersistenceResourceKind;
  readonly limit: number;
  readonly used: number;
  readonly updatedAt: string;
}

export interface SetTenantQuotaInput extends OwnershipScope {
  readonly resourceKind: PersistenceResourceKind;
  readonly limit: number;
  readonly signal?: AbortSignal;
}

export interface ConsumeTenantQuotaInput extends OwnershipScope {
  readonly resourceKind: PersistenceResourceKind;
  readonly delta?: number;
  readonly signal?: AbortSignal;
}

/** Optional persistence lifecycle capability (retention / hold / export / quota). */
export interface PersistenceLifecycleStore {
  putLegalHold(input: PutLegalHoldInput): Promise<LegalHoldRecord>;
  releaseLegalHold(input: ReleaseLegalHoldInput): Promise<boolean>;
  listLegalHolds(query: LegalHoldQuery): Promise<PersistencePage<LegalHoldRecord>>;
  /** Stores a policy. A field that nothing enforces is refused with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED`. */
  putRetentionPolicy(input: PutRetentionPolicyInput): Promise<RetentionPolicy>;
  /** Removes a stored policy of exactly this owner. Sessions assigned to it then keep only their own expiry. */
  deleteRetentionPolicy(input: DeleteRetentionPolicyInput): Promise<boolean>;
  /** Assigns a policy to a session; `false` when the session or a policy that covers it is not in scope. */
  assignRetentionPolicy(input: AssignRetentionPolicyInput): Promise<boolean>;
  /** Sets when a session expires; `false` when the session is not in scope. */
  setSessionExpiry(input: SetSessionExpiryInput): Promise<boolean>;
  applyRetention(input: ApplyRetentionInput): Promise<ApplyRetentionResult>;
  /**
   * Applies every stored policy and every session expiry, across all owners, up to `limit` deletes. Only the host
   * calls it: the store starts no timer, and no tool or remote method reaches it.
   */
  sweep(input?: RetentionSweepInput): Promise<RetentionSweepResult>;
  exportUnderHold(input: ExportUnderHoldInput): Promise<PersistencePage<LegalHoldExportItem>>;
  setTenantQuota(input: SetTenantQuotaInput): Promise<TenantQuota>;
  getTenantQuota(
    input: OwnershipScope & { readonly resourceKind: PersistenceResourceKind; readonly signal?: AbortSignal },
  ): Promise<TenantQuota | null>;
  consumeTenantQuota(input: ConsumeTenantQuotaInput): Promise<TenantQuota>;
}

export function assertLifecycleOwnership(input: OwnershipScope): void {
  assertOwnershipRequired(input, () => new PersistenceLifecycleError("ownership required", "ERR_PRISM_LIFECYCLE_OWNERSHIP"));
}

export function rowToTenantQuota(row: Record<string, unknown>): TenantQuota {
  return {
    resourceKind: row.resource_kind as TenantQuota["resourceKind"],
    limit: Number(row.limit_count),
    used: Number(row.used_count),
    updatedAt: String(row.updated_at),
    ...(row.tenant_id == null ? {} : { tenantId: String(row.tenant_id) }),
    ...(row.account_id == null ? {} : { accountId: String(row.account_id) }),
    ...(row.user_id == null ? {} : { userId: String(row.user_id) }),
  };
}

export function assertHoldReason(reason: string): string {
  if (typeof reason !== "string" || !reason.trim()) throw new PersistenceLifecycleError("reason is required", "ERR_PRISM_LIFECYCLE_HOLD");
  if (Buffer.byteLength(reason, "utf8") > HARD_MAX_HOLD_REASON_BYTES) {
    throw new PersistenceLifecycleError("reason exceeds limit", "ERR_PRISM_LIFECYCLE_HOLD");
  }
  return reason;
}

/** A lifecycle listing's page size: the caller's `limit`, at most the store's `maxPageSize` (default 500). */
export function lifecyclePageLimit(limit?: number, maxPageSize: number = DEFAULT_MAX_STORE_PAGE_SIZE): number {
  const resolved = limit ?? Math.min(DEFAULT_LIFECYCLE_PAGE_SIZE, maxPageSize);
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maxPageSize) {
    throw new PersistenceLifecycleError(`limit must be 1..${maxPageSize}`, "ERR_PRISM_LIFECYCLE_LIMITS");
  }
  return resolved;
}

/** Policy fields that nothing enforces; a policy that sets one is neither stored nor applied. */
const UNENFORCED_POLICY_FIELDS = ["maxEntriesPerSession", "maxTotalBytes", "appliedKinds"] as const;
/** `prism_retention_policies.max_age_days` is a 32-bit integer on Postgres. */
const INT4_MAX = 2_147_483_647;
/** Half of a surrogate pair, for example from an emoji that was cut. */
const LONE_SURROGATE = /\p{Surrogate}/u;

function refusePolicyFields(policy: Partial<RetentionPolicy>): void {
  for (const field of UNENFORCED_POLICY_FIELDS) {
    if (policy[field] !== undefined) {
      throw new PersistenceLifecycleError(`retention policy field "${field}" is not supported`, "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED");
    }
  }
}

/**
 * What `putRetentionPolicy` accepts: `maxAgeDays` as a whole number of days, `archiveStore` as a name, and metadata
 * that a query can read.
 */
export function assertStorableRetentionPolicy(policy: Partial<RetentionPolicy>): void {
  refusePolicyFields(policy);
  if (policy.archiveStore !== undefined && (typeof policy.archiveStore !== "string" || policy.archiveStore === "")) {
    throw new PersistenceLifecycleError("archiveStore must be a non-empty name", "ERR_PRISM_LIFECYCLE_LIMITS");
  }
  // Postgres cannot read either as `jsonb`, and one such row would stop every policy lookup.
  const unreadable = (text: unknown) => typeof text === "string" && (text.includes("\0") || LONE_SURROGATE.test(text));
  JSON.stringify(policy.metadata, (key, value) => {
    if (unreadable(key) || unreadable(value)) {
      throw new PersistenceLifecycleError(
        "policy metadata must not contain a NUL or half of a surrogate pair",
        "ERR_PRISM_LIFECYCLE_LIMITS",
      );
    }
    return value;
  });
  const days = policy.maxAgeDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 0 || days > INT4_MAX)) {
    throw new PersistenceLifecycleError(`maxAgeDays must be a whole number from 0 to ${INT4_MAX}`, "ERR_PRISM_LIFECYCLE_LIMITS");
  }
}

/**
 * Fails closed when a `RetentionPolicy` sets any field that `applyRetention` does not enforce
 * (`maxEntriesPerSession`, `maxTotalBytes`, or `appliedKinds`).
 */
export function assertSupportedRetentionPolicy(policy: RetentionPolicy): void {
  refusePolicyFields(policy);
  if (policy.maxAgeDays !== undefined && (!Number.isFinite(policy.maxAgeDays) || policy.maxAgeDays < 0)) {
    throw new PersistenceLifecycleError("maxAgeDays must be a non-negative finite number", "ERR_PRISM_LIFECYCLE_LIMITS");
  }
}

/** Keyset cursor position for retention discovery ordered by `(updated_at, id)`. */
export interface RetentionCursor {
  readonly updatedAt: string;
  readonly id: string;
}

const RETENTION_CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_RETENTION_CURSOR_BYTES = 4096;

/** Encodes a retention discovery keyset cursor `(updatedAt, id)`. */
export function encodeRetentionCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ updatedAt, id }), "utf8").toString("base64url");
}

/** Decodes and validates a retention discovery keyset cursor `(updatedAt, id)`. */
export function decodeRetentionCursor(cursor: string): RetentionCursor {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > MAX_RETENTION_CURSOR_BYTES ||
    !RETENTION_CURSOR_PATTERN.test(cursor)
  ) {
    throw new PersistenceLifecycleError("invalid retention cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new PersistenceLifecycleError("invalid retention cursor");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersistenceLifecycleError("invalid retention cursor");
  }
  const record = parsed as Record<string, unknown>;
  if (
    Object.keys(record).length !== 2 ||
    typeof record.updatedAt !== "string" ||
    record.updatedAt.length === 0 ||
    typeof record.id !== "string" ||
    record.id.length === 0
  ) {
    throw new PersistenceLifecycleError("invalid retention cursor");
  }
  return { updatedAt: record.updatedAt, id: record.id };
}

/**
 * A SQL ledger query's page size: `limit` (default 100, capped at `maxPageSize`), required to be a safe integer
 * from 1 to `maxPageSize` (default 500).
 */
export function storePageLimit(limit?: number, maxPageSize: number = DEFAULT_MAX_STORE_PAGE_SIZE): number {
  if (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1 || maxPageSize >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError("maxPageSize must be a positive safe integer");
  }
  const resolved = limit ?? Math.min(DEFAULT_LIFECYCLE_PAGE_SIZE, maxPageSize);
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maxPageSize) {
    throw new RangeError(`limit must be an integer from 1 to ${maxPageSize}`);
  }
  return resolved;
}
