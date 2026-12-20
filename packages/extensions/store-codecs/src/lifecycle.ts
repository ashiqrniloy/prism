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
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PutLegalHoldInput extends OwnershipScope {
  readonly resourceKind: PersistenceResourceKind;
  readonly resourceId: string;
  readonly reason: string;
  readonly id?: string;
  readonly createdBy?: string;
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

export interface ApplyRetentionInput extends OwnershipScope {
  readonly policy: RetentionPolicy;
  readonly candidates?: readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface ApplyRetentionResult {
  readonly deleted: readonly string[];
  readonly skippedHeld: readonly string[];
  readonly nextCursor?: string;
}

export interface LegalHoldExportItem {
  readonly holdId: string;
  readonly resourceKind: PersistenceResourceKind;
  readonly resourceId: string;
  readonly reason: string;
  readonly createdAt: string;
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
  applyRetention(input: ApplyRetentionInput): Promise<ApplyRetentionResult>;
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

const UNSUPPORTED_RETENTION_POLICY_FIELDS = ["maxEntriesPerSession", "maxTotalBytes", "archiveStore", "appliedKinds"] as const;

/**
 * Fails closed when a `RetentionPolicy` sets any field that `applyRetention` does not enforce
 * (`maxEntriesPerSession`, `maxTotalBytes`, `archiveStore`, or `appliedKinds`).
 */
export function assertSupportedRetentionPolicy(policy: RetentionPolicy): void {
  for (const field of UNSUPPORTED_RETENTION_POLICY_FIELDS) {
    if (policy[field] !== undefined) {
      throw new PersistenceLifecycleError(`retention policy field "${field}" is not supported`, "ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED");
    }
  }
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
