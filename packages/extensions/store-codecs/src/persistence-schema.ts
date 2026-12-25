import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PersistencePage, SessionEntry, SessionEntryQuery } from "@arnilo/prism";

// ponytail: dialect-neutral persistence schema model and migration contracts for
// SQLite/PostgreSQL adapter packages (Plan 056 Task 1). SQL stays package-local;
// this module defines the shared table/index/pagination/migration expectations
// adapter authors implement and test against before shipping dialect-specific DDL.

/** Current shared persistence schema version for production database adapters. */
export const PERSISTENCE_SCHEMA_VERSION = 25;

/** Thrown when a persistence migration refuses to proceed (for example, a table scheduled for drop holds rows). */
export class PersistenceMigrationError extends Error {
  constructor(
    message: string,
    readonly code = "ERR_PRISM_PERSISTENCE_MIGRATION",
  ) {
    super(message);
    this.name = "PersistenceMigrationError";
  }
}

export type PersistenceTableName =
  | "prism_sessions"
  | "prism_session_entries"
  | "prism_session_append_idempotency"
  | "prism_runs"
  | "prism_agent_events"
  | "prism_agent_event_streams"
  | "prism_tool_calls"
  | "prism_tool_results"
  | "prism_usage"
  | "prism_evaluations"
  | "prism_experiment_reports"
  | "prism_run_feedback"
  | "prism_retention_policies"
  | "prism_legal_holds"
  | "prism_tenant_quotas"
  | "prism_leases"
  | "prism_checkpoints"
  | "prism_policy_decisions"
  | "prism_data_keys"
  | "prism_migrations";

export type PersistenceColumnType = "text" | "integer" | "bigint" | "number" | "boolean" | "json" | "timestamp";

export interface PersistenceColumnDefinition {
  readonly name: string;
  readonly type: PersistenceColumnType;
  readonly nullable?: boolean;
  /** Portable SQL default literal, if the schema requires one. */
  readonly defaultValue?: string;
  /** Column participates in tenant isolation boundaries when true. */
  readonly tenantScoped?: boolean;
  /** Dialects that carry this column; omitted means every dialect. */
  readonly dialects?: readonly PersistenceSchemaDialect[];
}

export interface PersistenceForeignKeyDefinition {
  readonly columns: readonly string[];
  readonly referencesTable: PersistenceTableName;
  readonly referencesColumns: readonly string[];
  /** When true, tenant_id must participate in the FK boundary for scoped tables. */
  readonly tenantBound?: boolean;
}

export interface PersistenceTableDefinition {
  readonly name: PersistenceTableName;
  readonly columns: readonly PersistenceColumnDefinition[];
  readonly primaryKey: readonly string[];
  readonly uniqueKeys?: readonly (readonly string[])[];
  readonly foreignKeys?: readonly PersistenceForeignKeyDefinition[];
}

export interface PersistenceIndexDefinition {
  readonly name: string;
  readonly table: PersistenceTableName;
  readonly columns: readonly string[];
  readonly unique?: boolean;
  /** Human-readable query-plan purpose for adapter authors and tests. */
  readonly purpose: string;
  /** Dialects that carry this index; omitted means every dialect. */
  readonly dialects?: readonly PersistenceSchemaDialect[];
}

/** Dialect-neutral schema model shared by SQLite and PostgreSQL adapters. */
export interface PersistenceSchemaModel {
  readonly version: number;
  readonly tables: readonly PersistenceTableDefinition[];
  readonly indexes: readonly PersistenceIndexDefinition[];
}

export interface PersistenceMigrationStep {
  readonly version: number;
  readonly name: string;
  readonly description?: string;
  /** SHA-256 of the canonical checked-in migration schema content. */
  readonly checksum: string;
}

/** Versioned migration expectations shared by production database adapters. */
export interface PersistenceMigrationContract {
  readonly targetSchemaVersion: number;
  readonly appliedMigrationsTable: PersistenceTableName;
  readonly steps: readonly PersistenceMigrationStep[];
  /** Advisory-lock or equivalent guidance for concurrent migration setup. */
  readonly lockGuidance: string;
  /** Least-privilege role guidance for migration vs runtime credentials. */
  readonly leastPrivilegeGuidance: string;
}

/** Cursor key shapes adapters must index so pagination avoids full scans. */
export interface PersistencePaginationCursor {
  readonly table: PersistenceTableName;
  readonly columns: readonly string[];
  readonly supportsOrder: readonly ("asc" | "desc")[];
  readonly purpose: string;
}

/** Guidance adapters must follow: values are bound parameters, never interpolated. */
export const PARAMETERIZED_QUERY_GUIDANCE =
  "Bind every user-supplied value (session ids, idempotency keys, tenant ids, timestamps, JSON payloads) as a query parameter. Quote/validate schema and table identifiers only; never interpolate untrusted strings into SQL text.";

/** Nullable `prism_sessions` columns that index the session links entry (migration 010); `parent_session_id` predates them. */
const SESSION_LINK_COLUMNS: readonly PersistenceColumnDefinition[] = [
  { name: "agent_id", type: "text", nullable: true },
  { name: "workflow_run_id", type: "text", nullable: true },
  { name: "delegation_id", type: "text", nullable: true },
  { name: "actor_kind", type: "text", nullable: true },
  { name: "actor_agent", type: "text", nullable: true },
  { name: "actor_vendor", type: "text", nullable: true },
];

/** Partial unique index enforcing one linear (tip-checked) child per parent (plan 230 Task 2, migration 012). */
export const SESSION_ENTRIES_LINEAR_INDEX = "prism_session_entries_linear_parent_unique";

/** PostgreSQL-only `(session_id, seq)` index ordering entries by insertion (plan 230 Task 4, migration 013). */
export const SESSION_ENTRIES_SEQ_INDEX = "prism_session_entries_session_seq_idx";

/** Owner-free `(resource_kind, resource_id)` index: a delete checks holds placed under any scope (plan 241 Task 8, migration 014). */
export const LEGAL_HOLDS_RESOURCE_INDEX = "prism_legal_holds_resource_idx";

/** Owner-scoped `(tenant_id, account_id, user_id, updated_at, id)` index for scoped session list and search pages (plan 246 Task 2, migration 015). */
export const SESSIONS_OWNER_UPDATED_INDEX = "prism_sessions_owner_updated_idx";

/** `(tenant_id, trace_id)` run lookup index (plan 269 Task 2, migration 019). */
export const PRISM_RUNS_TRACE_INDEX = "prism_runs_tenant_trace_idx";

/** Owner-scoped partial index backing `listSessions({ suspended: true })` (plan 269 Task 5, migration 020). */
export const SESSIONS_SUSPENDED_INDEX = "prism_sessions_suspended_updated_idx";

/** Policy ledger page index `(tenant_id, created_at, id)` (plan 272 Task 4, migration 021). */
export const POLICY_DECISIONS_TENANT_CREATED_INDEX = "prism_policy_decisions_tenant_created_idx";

/** Partial index of the sessions assigned to a stored retention policy (plan 272 Task 7, migration 022). */
export const SESSIONS_RETENTION_POLICY_INDEX = "prism_sessions_retention_policy_idx";

/** Partial index of the entries of a run, for a legal hold on a run without a run record (plan 272 Task 6, migration 022). */
export const SESSION_ENTRIES_RUN_INDEX = "prism_session_entries_run_idx";

/** Partial `(tenant_id, position)` index of redacted events for the tenant-wide tail (plan 272 Task 16, migration 024). */
export const AGENT_EVENTS_POSITION_INDEX = "prism_agent_events_tenant_position_idx";

const SESSION_LINK_INDEXES = [
  {
    name: "prism_sessions_link_parent_idx",
    table: "prism_sessions",
    columns: ["parent_session_id", "updated_at"],
    purpose: "child-session listing",
  },
  {
    name: "prism_sessions_link_agent_idx",
    table: "prism_sessions",
    columns: ["agent_id", "updated_at"],
    purpose: "session listing by parent agent",
  },
  {
    name: "prism_sessions_link_workflow_idx",
    table: "prism_sessions",
    columns: ["workflow_run_id", "updated_at"],
    purpose: "session listing by workflow run",
  },
  {
    name: "prism_sessions_link_delegation_idx",
    table: "prism_sessions",
    columns: ["delegation_id", "updated_at"],
    purpose: "session listing by delegation",
  },
  {
    name: "prism_sessions_link_actor_idx",
    table: "prism_sessions",
    columns: ["actor_kind", "actor_agent", "updated_at"],
    purpose: "session listing by actor",
  },
] as const;

const TENANT_COLUMNS: readonly PersistenceColumnDefinition[] = [
  { name: "tenant_id", type: "text", nullable: true, tenantScoped: true },
  { name: "account_id", type: "text", nullable: true, tenantScoped: true },
  { name: "user_id", type: "text", nullable: true, tenantScoped: true },
];

/** Canonical shared schema model for Tasks 2–3 adapter packages. */
export function createPersistenceSchemaModel(): PersistenceSchemaModel {
  return {
    version: PERSISTENCE_SCHEMA_VERSION,
    tables: [
      {
        name: "prism_sessions",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "parent_session_id", type: "text", nullable: true },
          { name: "agent_definition_id", type: "text", nullable: true },
          { name: "agent_definition_version", type: "text", nullable: true },
          { name: "created_at", type: "timestamp" },
          { name: "updated_at", type: "timestamp" },
          { name: "expires_at", type: "timestamp", nullable: true },
          { name: "retention_policy_id", type: "text", nullable: true },
          { name: "metadata", type: "json", nullable: true },
          { name: "version", type: "integer", defaultValue: "0" },
          ...SESSION_LINK_COLUMNS,
          // Plan 269 Task 5: set while the branch tip is a suspended_run (package_state aside), else NULL.
          { name: "suspended_at", type: "timestamp", nullable: true },
        ],
      },
      {
        name: "prism_session_entries",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "parent_id", type: "text", nullable: true },
          { name: "run_id", type: "text", nullable: true },
          { name: "timestamp", type: "timestamp" },
          { name: "kind", type: "text" },
          { name: "schema_version", type: "integer", nullable: true },
          { name: "message", type: "json", nullable: true },
          { name: "event", type: "json", nullable: true },
          { name: "model", type: "json", nullable: true },
          { name: "previous_model", type: "json", nullable: true },
          { name: "label", type: "text", nullable: true },
          { name: "summary", type: "text", nullable: true },
          { name: "data", type: "json", nullable: true },
          { name: "metadata", type: "json", nullable: true },
          // Plan 230 Task 2: 1 for a tip-checked (linear) append; one linear child per parent.
          { name: "linear", type: "integer", defaultValue: "0" },
          // Plan 230 Task 4: PostgreSQL insertion order (identity). SQLite orders by its stable rowid instead.
          { name: "seq", type: "bigint", dialects: ["postgres"] },
        ],
        foreignKeys: [
          { columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] },
          { columns: ["parent_id"], referencesTable: "prism_session_entries", referencesColumns: ["id"] },
        ],
      },
      {
        name: "prism_session_append_idempotency",
        primaryKey: ["session_id", "expected_parent_id", "idempotency_key"],
        columns: [
          { name: "session_id", type: "text" },
          { name: "expected_parent_id", type: "text" },
          { name: "idempotency_key", type: "text" },
          { name: "entry_id", type: "text" },
          { name: "created_at", type: "timestamp" },
          ...TENANT_COLUMNS,
        ],
        uniqueKeys: [["session_id", "expected_parent_id", "idempotency_key"]],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_runs",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "trace_id", type: "text", nullable: true },
          { name: "branch_id", type: "text", nullable: true },
          { name: "agent_definition_id", type: "text", nullable: true },
          { name: "agent_definition_version", type: "text", nullable: true },
          { name: "status", type: "text", nullable: true },
          { name: "started_at", type: "timestamp" },
          { name: "finished_at", type: "timestamp", nullable: true },
          { name: "model", type: "json", nullable: true },
          { name: "provider", type: "text", nullable: true },
          { name: "idempotency_key", type: "text", nullable: true },
          { name: "abort_reason", type: "text", nullable: true },
          { name: "error", type: "json", nullable: true },
          ...TENANT_COLUMNS,
          { name: "metadata", type: "json", nullable: true },
          { name: "prompt_version", type: "json", nullable: true },
        ],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_agent_events",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "run_id", type: "text", nullable: true },
          { name: "trace_id", type: "text", nullable: true },
          { name: "entry_id", type: "text", nullable: true },
          { name: "sequence", type: "integer" },
          { name: "type", type: "text" },
          { name: "timestamp", type: "timestamp" },
          { name: "event", type: "json" },
          { name: "redacted", type: "boolean" },
          ...TENANT_COLUMNS,
          { name: "metadata", type: "json", nullable: true },
          // Append order across runs. PostgreSQL fills it with an identity. SQLite cannot add a NOT NULL column
          // without a default, so it stays nullable there; the ledger insert always writes it, and a tail
          // (`position > ?`) never returns a row without one.
          { name: "position", type: "bigint", dialects: ["postgres"] },
          { name: "position", type: "bigint", nullable: true, dialects: ["sqlite"] },
        ],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_agent_event_streams",
        primaryKey: ["session_id", "run_id"],
        columns: [
          { name: "session_id", type: "text" },
          { name: "run_id", type: "text" },
          { name: "next_sequence", type: "integer" },
          { name: "updated_at", type: "timestamp" },
        ],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_tool_calls",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "run_id", type: "text", nullable: true },
          { name: "trace_id", type: "text", nullable: true },
          { name: "entry_id", type: "text", nullable: true },
          { name: "tool_call_id", type: "text" },
          { name: "name", type: "text" },
          { name: "arguments", type: "json" },
          { name: "result", type: "json", nullable: true },
          { name: "status", type: "text", nullable: true },
          { name: "reason", type: "text", nullable: true },
          { name: "progress", type: "json", nullable: true },
          { name: "progress_metadata", type: "json", nullable: true },
          { name: "progress_at", type: "timestamp", nullable: true },
          { name: "started_at", type: "timestamp" },
          { name: "finished_at", type: "timestamp", nullable: true },
          { name: "redacted", type: "boolean" },
          ...TENANT_COLUMNS,
          { name: "metadata", type: "json", nullable: true },
        ],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_usage",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "run_id", type: "text", nullable: true },
          { name: "trace_id", type: "text", nullable: true },
          { name: "entry_id", type: "text", nullable: true },
          { name: "scope", type: "text", defaultValue: "'run_total'" },
          { name: "turn", type: "integer", nullable: true },
          { name: "attempt", type: "integer", nullable: true },
          { name: "usage", type: "json" },
          { name: "recorded_at", type: "timestamp" },
          ...TENANT_COLUMNS,
          { name: "metadata", type: "json", nullable: true },
        ],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_evaluations",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "scorer_id", type: "text" },
          { name: "session_id", type: "text", nullable: true },
          { name: "run_id", type: "text", nullable: true },
          { name: "experiment_id", type: "text", nullable: true },
          { name: "dataset_id", type: "text", nullable: true },
          { name: "item_id", type: "text", nullable: true },
          { name: "status", type: "text" },
          { name: "created_at", type: "timestamp" },
          { name: "record", type: "json" },
        ],
      },
      {
        name: "prism_experiment_reports",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "dataset_id", type: "text" },
          { name: "dataset_version", type: "text", nullable: true },
          { name: "dataset_content_hash", type: "text", nullable: true },
          { name: "created_at", type: "timestamp" },
          { name: "record", type: "json" },
        ],
      },
      {
        name: "prism_run_feedback",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "run_id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "trace_id", type: "text", nullable: true },
          { name: "rating", type: "number", nullable: true },
          { name: "comment", type: "text", nullable: true },
          { name: "tags", type: "json" },
          { name: "scorer_ids", type: "json" },
          { name: "evaluation_ids", type: "json" },
          { name: "created_at", type: "timestamp" },
          { name: "created_by", type: "text", nullable: true },
          { name: "tenant_id", type: "text", tenantScoped: true },
          { name: "account_id", type: "text", nullable: true, tenantScoped: true },
          { name: "user_id", type: "text", nullable: true, tenantScoped: true },
          { name: "metadata", type: "json", nullable: true },
        ],
        foreignKeys: [{ columns: ["run_id"], referencesTable: "prism_runs", referencesColumns: ["id"] }],
      },
      {
        name: "prism_retention_policies",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "name", type: "text", nullable: true },
          { name: "max_age_days", type: "integer", nullable: true },
          { name: "max_entries_per_session", type: "integer", nullable: true },
          { name: "max_total_bytes", type: "integer", nullable: true },
          { name: "archive_store", type: "text", nullable: true },
          { name: "applied_kinds", type: "json", nullable: true },
          { name: "created_at", type: "timestamp" },
          { name: "metadata", type: "json", nullable: true },
        ],
      },
      {
        name: "prism_legal_holds",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "resource_kind", type: "text" },
          { name: "resource_id", type: "text" },
          { name: "reason", type: "text" },
          { name: "created_at", type: "timestamp" },
          { name: "created_by", type: "text", nullable: true },
          { name: "metadata", type: "json", nullable: true },
          { name: "expires_at", type: "timestamp", nullable: true },
        ],
      },
      {
        name: "prism_tenant_quotas",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "resource_kind", type: "text" },
          { name: "limit_count", type: "integer" },
          { name: "used_count", type: "integer" },
          { name: "updated_at", type: "timestamp" },
        ],
        uniqueKeys: [["tenant_id", "account_id", "user_id", "resource_kind"]],
      },
      {
        name: "prism_leases",
        primaryKey: ["namespace", "key"],
        columns: [
          { name: "namespace", type: "text" },
          { name: "key", type: "text" },
          { name: "owner_id", type: "text" },
          { name: "token", type: "text" },
          { name: "fencing_token", type: "bigint" },
          ...TENANT_COLUMNS,
          { name: "acquired_at", type: "timestamp" },
          { name: "expires_at", type: "timestamp" },
          { name: "updated_at", type: "timestamp" },
        ],
      },
      {
        name: "prism_checkpoints",
        primaryKey: ["namespace", "key"],
        columns: [
          { name: "namespace", type: "text" },
          { name: "key", type: "text" },
          { name: "version", type: "integer" },
          { name: "fencing_token", type: "bigint", nullable: true },
          { name: "category", type: "text", nullable: true },
          ...TENANT_COLUMNS,
          { name: "value", type: "json" },
          { name: "metadata", type: "json", nullable: true },
          { name: "created_at", type: "timestamp" },
          { name: "updated_at", type: "timestamp" },
        ],
      },
      {
        // `record` is the exact canonical JSON the chain digest covers; the other columns only filter.
        name: "prism_policy_decisions",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "tenant_id", type: "text", tenantScoped: true },
          { name: "account_id", type: "text", nullable: true, tenantScoped: true },
          { name: "user_id", type: "text", nullable: true, tenantScoped: true },
          { name: "sequence", type: "bigint" },
          { name: "digest", type: "text" },
          { name: "policy_id", type: "text" },
          { name: "policy_version", type: "text" },
          { name: "outcome", type: "text" },
          { name: "created_at", type: "timestamp" },
          { name: "record", type: "text" },
        ],
        uniqueKeys: [["tenant_id", "sequence"]],
      },
      {
        // One active key per tenant: the partial unique expression index `prism_data_keys_active_tenant_uidx` is
        // adapter DDL, like the quota index of migration 016. `wrapped_dek` is NULL once the key is destroyed.
        name: "prism_data_keys",
        primaryKey: ["key_id"],
        columns: [
          { name: "key_id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "wrapped_dek", type: "text", nullable: true },
          { name: "created_at", type: "timestamp" },
          { name: "retired_at", type: "timestamp", nullable: true },
          { name: "destroyed_at", type: "timestamp", nullable: true },
        ],
      },
      {
        name: "prism_tool_results",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "session_id", type: "text" },
          { name: "ref", type: "text" },
          { name: "tool_call_id", type: "text" },
          ...TENANT_COLUMNS,
          { name: "content", type: "text" },
          { name: "created_at", type: "timestamp" },
        ],
        uniqueKeys: [["session_id", "ref"]],
        foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
      },
      {
        name: "prism_migrations",
        primaryKey: ["id"],
        columns: [
          { name: "id", type: "text" },
          { name: "name", type: "text" },
          { name: "version", type: "text" },
          { name: "applied_at", type: "timestamp" },
          { name: "applied_by", type: "text", nullable: true },
          { name: "checksum", type: "text", nullable: true },
          { name: "metadata", type: "json", nullable: true },
        ],
        uniqueKeys: [["name", "version"]],
      },
    ],
    indexes: [
      {
        name: "prism_evaluations_owner_created_idx",
        table: "prism_evaluations",
        columns: ["tenant_id", "account_id", "user_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_evaluations_run_created_idx",
        table: "prism_evaluations",
        columns: ["run_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_evaluations_experiment_created_idx",
        table: "prism_evaluations",
        columns: ["experiment_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_evaluations_dataset_created_idx",
        table: "prism_evaluations",
        columns: ["dataset_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_evaluations_session_created_idx",
        table: "prism_evaluations",
        columns: ["session_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_evaluations_scorer_created_idx",
        table: "prism_evaluations",
        columns: ["scorer_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_experiment_reports_owner_created_idx",
        table: "prism_experiment_reports",
        columns: ["tenant_id", "account_id", "user_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },
      {
        name: "prism_experiment_reports_dataset_created_idx",
        table: "prism_experiment_reports",
        columns: ["dataset_id", "created_at", "id"],
        purpose: "evaluation summary pagination",
      },

      {
        name: "prism_sessions_tenant_created_idx",
        table: "prism_sessions",
        columns: ["tenant_id", "account_id", "user_id", "created_at"],
        purpose: "tenant-scoped session listing",
      },
      {
        name: SESSIONS_OWNER_UPDATED_INDEX,
        table: "prism_sessions",
        columns: ["tenant_id", "account_id", "user_id", "updated_at", "id"],
        purpose: "owner-scoped session list and search pages",
      },
      {
        name: SESSIONS_SUSPENDED_INDEX,
        table: "prism_sessions",
        columns: ["tenant_id", "account_id", "user_id", "updated_at", "id"],
        purpose: "owner-scoped suspended session listing (partial index WHERE suspended_at IS NOT NULL)",
      },
      {
        name: SESSIONS_RETENTION_POLICY_INDEX,
        table: "prism_sessions",
        columns: ["retention_policy_id", "updated_at", "id"],
        purpose: "retention sweep over a policy's sessions (partial index WHERE retention_policy_id IS NOT NULL)",
      },
      { name: "prism_sessions_expires_idx", table: "prism_sessions", columns: ["expires_at"], purpose: "retention expiry scans" },
      ...SESSION_LINK_INDEXES,
      {
        name: "prism_session_entries_session_parent_idx",
        table: "prism_session_entries",
        columns: ["session_id", "parent_id"],
        purpose: "parent existence checks and child lookups",
      },
      {
        name: "prism_session_entries_session_kind_ts_idx",
        table: "prism_session_entries",
        columns: ["session_id", "kind", "timestamp"],
        purpose: "kind-filtered entry listing",
      },
      {
        name: "prism_session_entries_session_run_ts_idx",
        table: "prism_session_entries",
        columns: ["session_id", "run_id", "timestamp"],
        purpose: "run-scoped entry listing",
      },
      {
        name: SESSION_ENTRIES_RUN_INDEX,
        table: "prism_session_entries",
        columns: ["run_id"],
        purpose: "sessions with entries of a run on legal hold",
      },
      {
        name: "prism_session_entries_session_ts_id_idx",
        table: "prism_session_entries",
        columns: ["session_id", "timestamp", "id"],
        purpose: "cursor pagination without full scans",
      },
      {
        name: "prism_session_entries_session_id_idx",
        table: "prism_session_entries",
        columns: ["session_id", "id"],
        purpose: "append parent validation and recursive branch reads",
      },
      {
        name: SESSION_ENTRIES_LINEAR_INDEX,
        table: "prism_session_entries",
        columns: ["session_id", "parent_id"],
        unique: true,
        purpose: "tip check: one linear child per parent (partial index WHERE linear = 1)",
      },
      {
        name: SESSION_ENTRIES_SEQ_INDEX,
        table: "prism_session_entries",
        columns: ["session_id", "seq"],
        purpose: "insertion-ordered entry listing and latest-leaf lookup (SQLite uses rowid)",
        dialects: ["postgres"],
      },
      {
        name: "prism_session_append_idempotency_unique",
        table: "prism_session_append_idempotency",
        columns: ["session_id", "expected_parent_id", "idempotency_key"],
        purpose: "append retry deduplication (primary key enforces uniqueness)",
      },
      {
        name: "prism_runs_session_started_idx",
        table: "prism_runs",
        columns: ["session_id", "started_at", "id"],
        purpose: "run history pagination",
      },
      {
        name: "prism_runs_branch_started_idx",
        table: "prism_runs",
        columns: ["branch_id", "started_at", "id"],
        purpose: "branch-scoped runs",
      },
      {
        name: "prism_runs_tenant_idempotency_unique",
        table: "prism_runs",
        columns: ["tenant_id", "idempotency_key"],
        unique: true,
        purpose: "run-level idempotency deduplication per tenant",
      },
      {
        name: PRISM_RUNS_TRACE_INDEX,
        table: "prism_runs",
        columns: ["tenant_id", "trace_id"],
        purpose: "run lookup by trace id within a tenant",
      },
      {
        name: "prism_agent_events_run_sequence_idx",
        table: "prism_agent_events",
        columns: ["run_id", "sequence"],
        unique: true,
        purpose: "stable per-run event timeline pagination",
      },
      {
        name: "prism_agent_events_session_ts_id_idx",
        table: "prism_agent_events",
        columns: ["session_id", "timestamp", "id"],
        purpose: "event stream pagination",
      },
      {
        name: "prism_agent_events_owner_timestamp_sequence_idx",
        table: "prism_agent_events",
        columns: ["tenant_id", "account_id", "user_id", "timestamp", "sequence", "id"],
        purpose: "owned durable event retention cleanup",
      },
      {
        name: AGENT_EVENTS_POSITION_INDEX,
        table: "prism_agent_events",
        columns: ["tenant_id", "position"],
        purpose: "tenant-wide event tail in append order (partial index WHERE redacted)",
      },
      {
        name: "prism_tool_calls_session_name_started_idx",
        table: "prism_tool_calls",
        columns: ["session_id", "name", "started_at"],
        purpose: "tool usage by name",
      },
      {
        name: "prism_tool_calls_run_started_idx",
        table: "prism_tool_calls",
        columns: ["run_id", "started_at"],
        purpose: "run tool-call listing",
      },
      {
        name: "prism_usage_run_recorded_idx",
        table: "prism_usage",
        columns: ["run_id", "recorded_at", "id"],
        purpose: "run usage pagination",
      },
      {
        name: "prism_usage_session_recorded_idx",
        table: "prism_usage",
        columns: ["session_id", "recorded_at"],
        purpose: "usage aggregation",
      },
      {
        name: "prism_usage_session_scope_recorded_idx",
        table: "prism_usage",
        columns: ["session_id", "scope", "recorded_at"],
        purpose: "scope-safe usage aggregation",
      },
      {
        name: "prism_run_feedback_owner_created_idx",
        table: "prism_run_feedback",
        columns: ["tenant_id", "account_id", "user_id", "created_at", "id"],
        purpose: "ownership-scoped feedback pagination",
      },
      {
        name: "prism_run_feedback_run_created_idx",
        table: "prism_run_feedback",
        columns: ["run_id", "created_at", "id"],
        purpose: "run feedback lookup",
      },
      {
        name: "prism_run_feedback_trace_created_idx",
        table: "prism_run_feedback",
        columns: ["trace_id", "created_at", "id"],
        purpose: "trace feedback lookup",
      },
      {
        name: "prism_legal_holds_owner_resource_idx",
        table: "prism_legal_holds",
        columns: ["tenant_id", "account_id", "user_id", "resource_kind", "resource_id"],
        purpose: "hold lookup by owned resource",
      },
      {
        name: LEGAL_HOLDS_RESOURCE_INDEX,
        table: "prism_legal_holds",
        columns: ["resource_kind", "resource_id"],
        purpose: "hold check on delete, whatever scope placed the hold",
      },
      {
        name: "prism_legal_holds_created_id_idx",
        table: "prism_legal_holds",
        columns: ["created_at", "id"],
        purpose: "hold export pagination",
      },
      {
        name: "prism_tenant_quotas_owner_kind_idx",
        table: "prism_tenant_quotas",
        columns: ["tenant_id", "account_id", "user_id", "resource_kind"],
        purpose: "tenant quota lookup",
      },
      {
        name: "prism_leases_expiry_idx",
        table: "prism_leases",
        columns: ["namespace", "expires_at"],
        purpose: "lease expiry cleanup and lookup",
      },
      {
        name: "prism_checkpoints_list_idx",
        table: "prism_checkpoints",
        columns: ["namespace", "category", "tenant_id", "updated_at", "key"],
        purpose: "checkpoint listing pagination",
      },
      {
        name: POLICY_DECISIONS_TENANT_CREATED_INDEX,
        table: "prism_policy_decisions",
        columns: ["tenant_id", "created_at", "id"],
        purpose: "policy ledger pagination",
      },
      {
        name: "prism_migrations_name_version_idx",
        table: "prism_migrations",
        columns: ["name", "version"],
        purpose: "applied-migration lookup (table constraint enforces uniqueness)",
      },
    ],
  };
}

// Historical step 001 tables and indexes dropped by migration 017, kept solely so step 001's
// canonical checksum stays bit-identical across upgrades from shipped schemas.
const HISTORICAL_001_TABLES_BEFORE_SESSIONS = [
  {
    name: "prism_tenants",
    primaryKey: ["id"],
    columns: [
      { name: "id", type: "text" },
      { name: "name", type: "text" },
      { name: "created_at", type: "timestamp" },
      { name: "metadata", type: "json", nullable: true },
    ],
  },
  {
    name: "prism_accounts",
    primaryKey: ["id"],
    columns: [
      { name: "id", type: "text" },
      { name: "tenant_id", type: "text", tenantScoped: true },
      { name: "name", type: "text" },
      { name: "created_at", type: "timestamp" },
      { name: "metadata", type: "json", nullable: true },
    ],
    foreignKeys: [{ columns: ["tenant_id"], referencesTable: "prism_tenants", referencesColumns: ["id"], tenantBound: true }],
  },
  {
    name: "prism_users",
    primaryKey: ["id"],
    columns: [
      { name: "id", type: "text" },
      { name: "tenant_id", type: "text", tenantScoped: true },
      { name: "account_id", type: "text", nullable: true, tenantScoped: true },
      { name: "name", type: "text" },
      { name: "created_at", type: "timestamp" },
      { name: "metadata", type: "json", nullable: true },
    ],
  },
  {
    name: "prism_agent_definitions",
    primaryKey: ["id"],
    columns: [
      { name: "id", type: "text" },
      { name: "name", type: "text" },
      { name: "version", type: "text" },
      { name: "source", type: "text", nullable: true },
      { name: "agent_definition", type: "json" },
      ...TENANT_COLUMNS,
      { name: "created_at", type: "timestamp" },
      { name: "created_by", type: "text", nullable: true },
      { name: "metadata", type: "json", nullable: true },
    ],
    uniqueKeys: [["name", "version"]],
  },
] as const;

const HISTORICAL_001_BRANCHES_TABLE = {
  name: "prism_branches",
  primaryKey: ["id"],
  columns: [
    { name: "id", type: "text" },
    { name: "session_id", type: "text" },
    { name: "name", type: "text", nullable: true },
    { name: "root_entry_id", type: "text", nullable: true },
    { name: "parent_branch_id", type: "text", nullable: true },
    { name: "leaf_entry_id", type: "text", nullable: true },
    { name: "created_at", type: "timestamp" },
    { name: "metadata", type: "json", nullable: true },
  ],
  foreignKeys: [{ columns: ["session_id"], referencesTable: "prism_sessions", referencesColumns: ["id"] }],
} as const;

const HISTORICAL_001_BRANCH_INDEXES = [
  { name: "prism_branches_session_name_idx", table: "prism_branches", columns: ["session_id", "name"], purpose: "named branch lookup" },
  { name: "prism_branches_leaf_idx", table: "prism_branches", columns: ["leaf_entry_id"], purpose: "leaf-to-branch resolution" },
] as const;

const HISTORICAL_001_AGENT_DEFINITION_INDEX = {
  name: "prism_agent_definitions_name_version_idx",
  table: "prism_agent_definitions",
  columns: ["name", "version"],
  purpose: "definition lookup",
} as const;

const TRACE_COLUMN_TABLES = new Set(["prism_runs", "prism_agent_events", "prism_tool_calls", "prism_usage"]);

function historical001Content(model: PersistenceSchemaModel): { tables: unknown[]; indexes: unknown[] } {
  const baseTables = model.tables
    .filter(
      (table) =>
        table.name !== "prism_run_feedback" &&
        table.name !== "prism_agent_event_streams" &&
        table.name !== "prism_evaluations" &&
        table.name !== "prism_experiment_reports" &&
        table.name !== "prism_leases" &&
        table.name !== "prism_checkpoints" &&
        table.name !== "prism_policy_decisions" &&
        table.name !== "prism_data_keys" &&
        table.name !== "prism_tool_results",
    )
    .map((table) => {
      const withoutTrace = TRACE_COLUMN_TABLES.has(table.name)
        ? { ...table, columns: table.columns.filter((column) => column.name !== "trace_id" && column.name !== "position") }
        : table.name === "prism_legal_holds"
          ? { ...table, columns: table.columns.filter((column) => column.name !== "expires_at") }
          : table;
      return withoutTrace.name === "prism_usage"
        ? { ...withoutTrace, columns: withoutTrace.columns.filter((column) => !["scope", "turn", "attempt"].includes(column.name)) }
        : withoutTrace.name === "prism_sessions"
          ? {
              ...withoutTrace,
              columns: withoutTrace.columns.filter(
                (column) => column.name !== "suspended_at" && !SESSION_LINK_COLUMNS.some((link) => link.name === column.name),
              ),
            }
          : withoutTrace.name === "prism_session_entries"
            ? { ...withoutTrace, columns: withoutTrace.columns.filter((column) => column.name !== "linear" && column.name !== "seq") }
            : withoutTrace;
    });
  const sessionsIndex = baseTables.findIndex((table) => table.name === "prism_sessions");
  const tables: unknown[] = [
    ...HISTORICAL_001_TABLES_BEFORE_SESSIONS,
    ...baseTables.slice(0, sessionsIndex + 1),
    HISTORICAL_001_BRANCHES_TABLE,
    ...baseTables.slice(sessionsIndex + 1),
  ];

  const baseIndexes = model.indexes
    .filter(
      (index) =>
        !index.name.startsWith("prism_usage_session_scope_") &&
        !index.name.startsWith("prism_run_feedback_") &&
        !index.name.startsWith("prism_evaluations_") &&
        !index.name.startsWith("prism_experiment_reports_") &&
        !index.name.startsWith("prism_sessions_link_") &&
        !index.name.startsWith("prism_agent_event_streams_") &&
        !index.name.startsWith("prism_agent_events_owner_timestamp_") &&
        !index.name.startsWith("prism_leases_") &&
        !index.name.startsWith("prism_checkpoints_") &&
        index.name !== SESSION_ENTRIES_LINEAR_INDEX &&
        index.name !== SESSION_ENTRIES_SEQ_INDEX &&
        index.name !== LEGAL_HOLDS_RESOURCE_INDEX &&
        index.name !== SESSIONS_OWNER_UPDATED_INDEX &&
        index.name !== SESSIONS_SUSPENDED_INDEX &&
        index.name !== PRISM_RUNS_TRACE_INDEX &&
        index.name !== POLICY_DECISIONS_TENANT_CREATED_INDEX &&
        index.name !== SESSIONS_RETENTION_POLICY_INDEX &&
        index.name !== SESSION_ENTRIES_RUN_INDEX &&
        index.name !== AGENT_EVENTS_POSITION_INDEX,
    )
    .map((index) =>
      index.name === "prism_agent_events_run_sequence_idx"
        ? (() => {
            const { unique: _unique, ...legacy } = index;
            return legacy;
          })()
        : index,
    );
  const expiresIdx = baseIndexes.findIndex((index) => index.name === "prism_sessions_expires_idx");
  const legalHoldIdx = baseIndexes.findIndex((index) => index.name === "prism_legal_holds_owner_resource_idx");
  const indexes: unknown[] = [
    ...baseIndexes.slice(0, expiresIdx + 1),
    ...HISTORICAL_001_BRANCH_INDEXES,
    ...baseIndexes.slice(expiresIdx + 1, legalHoldIdx),
    HISTORICAL_001_AGENT_DEFINITION_INDEX,
    ...baseIndexes.slice(legalHoldIdx),
  ];
  return { tables, indexes };
}

/**
 * Canonical content of each step from 018 on, as literals: a checksum built from the live schema model would change
 * with the next column. A shipped entry never changes.
 */
const STEP_CONTENT: Readonly<Record<number, unknown>> = {
  // Adapter-local: SQLite maps each FTS5 row to its session so a session delete finds its rows by rowid.
  18: { search: ["prism_session_search"], tables: ["prism_session_search_rowid"], dialects: ["sqlite"] },
  19: {
    tables: ["prism_runs", "prism_agent_events", "prism_tool_calls", "prism_usage"],
    columns: ["trace_id"],
    indexes: [PRISM_RUNS_TRACE_INDEX],
  },
  20: { table: "prism_sessions", columns: ["suspended_at"], indexes: [SESSIONS_SUSPENDED_INDEX] },
  21: {
    tables: ["prism_policy_decisions"],
    columns: [
      "id",
      "tenant_id",
      "account_id",
      "user_id",
      "sequence",
      "digest",
      "policy_id",
      "policy_version",
      "outcome",
      "created_at",
      "record",
    ],
    uniqueKeys: [["tenant_id", "sequence"]],
    indexes: [POLICY_DECISIONS_TENANT_CREATED_INDEX],
  },
  22: {
    tables: ["prism_legal_holds"],
    columns: ["expires_at"],
    indexes: [SESSIONS_RETENTION_POLICY_INDEX, SESSION_ENTRIES_RUN_INDEX],
    canonicalTimestamps: ["prism_sessions.expires_at"],
  },
  23: {
    tables: ["prism_data_keys"],
    columns: ["key_id", "tenant_id", "account_id", "user_id", "wrapped_dek", "created_at", "retired_at", "destroyed_at"],
    activeKeyUniqueIndex: "prism_data_keys_active_tenant_uidx",
    restoresBackup: "prism_data_keys_backup",
  },
  24: {
    table: "prism_agent_events",
    columns: ["position"],
    backfill: "timestamp, session, run, sequence, id",
    sqliteCounter: "prism_agent_event_position",
    sqliteTrigger: "prism_agent_events_position_ai",
    indexes: [AGENT_EVENTS_POSITION_INDEX],
  },
  25: {
    tables: ["prism_tool_results"],
    columns: ["id", "session_id", "ref", "tool_call_id", "tenant_id", "account_id", "user_id", "content", "created_at"],
    uniqueKeys: [["session_id", "ref"]],
    cascadesFrom: "prism_sessions",
  },
};

function migrationStep(version: number, name: string, description: string): PersistenceMigrationStep {
  const model = createPersistenceSchemaModel();
  const content =
    STEP_CONTENT[version] ??
    (version === 17
      ? {
          droppedTables: ["prism_branches", "prism_agent_definitions", "prism_accounts", "prism_users", "prism_tenants"],
          droppedIndexes: ["prism_branches_session_name_idx", "prism_branches_leaf_idx", "prism_agent_definitions_name_version_idx"],
          requireEmptyBeforeDrop: true,
        }
      : version === 16
        ? {
            tables: model.tables.filter((table) => table.name === "prism_leases" || table.name === "prism_checkpoints"),
            indexes: model.indexes.filter((index) => index.table === "prism_leases" || index.table === "prism_checkpoints"),
            quotaUniqueIndex: "prism_tenant_quotas_owner_kind_uidx",
            quotaDeduplication: "coalesced owner and resource_kind with backup",
          }
        : version === 15
          ? {
              table: "prism_sessions",
              columns: ["tenant_id", "account_id", "user_id"],
              backfill: "owner columns from entry metadata stamps",
              indexes: [SESSIONS_OWNER_UPDATED_INDEX],
            }
          : version === 14
            ? { indexes: [LEGAL_HOLDS_RESOURCE_INDEX] }
            : version === 13
              ? { table: "prism_session_entries", columns: ["seq"], indexes: [SESSION_ENTRIES_SEQ_INDEX], dialects: ["postgres"] }
              : version === 12
                ? { table: "prism_session_entries", columns: ["linear"], indexes: [SESSION_ENTRIES_LINEAR_INDEX] }
                : version === 11
                  ? {
                      tables: model.tables.filter(
                        (table) => table.name === "prism_evaluations" || table.name === "prism_experiment_reports",
                      ),
                      indexes: model.indexes.filter(
                        (index) => index.table === "prism_evaluations" || index.table === "prism_experiment_reports",
                      ),
                    }
                  : version === 1
                    ? historical001Content(model)
                    : version === 7
                      ? { indexes: ["prism_agent_events_owner_timestamp_sequence_idx"] }
                      : version === 8
                        ? { table: "prism_sessions", columns: ["version"] }
                        : version === 10
                          ? {
                              table: "prism_sessions",
                              columns: SESSION_LINK_COLUMNS.map((column) => column.name),
                              indexes: SESSION_LINK_INDEXES.map((index) => index.name),
                            }
                          : version === 9
                            ? { table: "prism_runs", columns: ["prompt_version"] }
                            : version === 6
                              ? {
                                  tables: ["prism_agent_event_streams"],
                                  indexes: ["prism_agent_events_run_sequence_idx"],
                                }
                              : version === 2
                                ? {
                                    table: "prism_usage",
                                    columns: ["scope", "turn", "attempt"],
                                    indexes: ["prism_usage_session_scope_recorded_idx"],
                                  }
                                : version === 3
                                  ? {
                                      tables: ["prism_run_feedback"],
                                      indexes: model.indexes
                                        .filter((index) => index.name.startsWith("prism_run_feedback_"))
                                        .map((index) => index.name),
                                    }
                                  : version === 4
                                    ? // Adapter-local FTS objects (SQLite FTS5 / Postgres tsvector) map to this canonical name.
                                      { search: ["prism_session_search"], indexes: ["prism_sessions_updated_id_idx"] }
                                    : version === 5
                                      ? {
                                          tables: ["prism_legal_holds", "prism_tenant_quotas"],
                                          indexes: [
                                            "prism_legal_holds_owner_resource_idx",
                                            "prism_legal_holds_created_id_idx",
                                            "prism_tenant_quotas_owner_kind_idx",
                                          ],
                                        }
                                      : (() => {
                                          throw new Error(`Unknown migration version ${version}`);
                                        })());
  return {
    version,
    name,
    description,
    checksum: createHash("sha256").update(JSON.stringify({ version, name, content })).digest("hex"),
  };
}

/** Canonical migration contract for production adapters. */
export function createPersistenceMigrationContract(): PersistenceMigrationContract {
  return {
    targetSchemaVersion: PERSISTENCE_SCHEMA_VERSION,
    appliedMigrationsTable: "prism_migrations",
    steps: [
      migrationStep(1, "001_init", "Create core session, branch, entry, idempotency, run, ledger, and migration tables."),
      migrationStep(2, "002_usage_scope", "Distinguish provider-turn usage from aggregate run totals."),
      migrationStep(3, "003_run_feedback", "Add immutable ownership-scoped run/trace feedback and evaluation links."),
      migrationStep(4, "004_session_search", "Add bounded session search indexes and adapter-local FTS objects."),
      migrationStep(5, "005_lifecycle_hold_quota", "Add legal-hold and tenant-quota tables for retention lifecycle."),
      migrationStep(6, "006_agent_event_source", "Add transactional per-run event counters and unique durable event sequencing."),
      migrationStep(7, "007_agent_event_retention_index", "Add an exact-owner durable-event retention cleanup index."),
      migrationStep(8, "008_session_version", "Add a NOT NULL DEFAULT 0 version column to prism_sessions for appendSession metadata CAS."),
      migrationStep(9, "009_run_prompt_version", "Add a nullable prompt_version JSON provenance ref column to prism_runs."),
      migrationStep(10, "010_session_links", "Add nullable, indexed session link and actor columns to prism_sessions."),
      migrationStep(11, "011_evaluations", "Add bounded ownership-scoped evaluations and experiment summaries."),
      migrationStep(
        12,
        "012_session_entry_linear",
        "Add a NOT NULL DEFAULT 0 linear column to prism_session_entries and a partial unique index of one linear child per parent.",
      ),
      migrationStep(
        13,
        "013_session_entry_seq",
        "PostgreSQL: add a backfilled BIGINT identity seq column to prism_session_entries and a (session_id, seq) index. SQLite: no change (rowid).",
      ),
      migrationStep(
        14,
        "014_legal_hold_resource_index",
        "Add an owner-free (resource_kind, resource_id) index to prism_legal_holds so a delete checks every hold on the resource.",
      ),
      migrationStep(
        15,
        "015_session_owner_columns",
        "Backfill prism_sessions tenant/account/user from the entry stamps (backed up in prism_session_owner_backup) and add a (tenant_id, account_id, user_id, updated_at, id) index.",
      ),
      migrationStep(
        16,
        "016_store_services",
        "Create prism_leases and prism_checkpoints under the migration lock, deduplicate prism_tenant_quotas (backed up in prism_tenant_quota_backup), and enforce one quota row per owner and resource kind.",
      ),
      migrationStep(
        17,
        "017_drop_unwritten_tables",
        "Verify prism_branches, prism_agent_definitions, prism_tenants, prism_accounts, and prism_users are empty and drop them.",
      ),
      migrationStep(
        18,
        "018_session_search_rowid",
        "SQLite: add prism_session_search_rowid (session_id, fts_rowid), backfilled from prism_session_search_fts, so a session delete removes its search rows by rowid. PostgreSQL: no change.",
      ),
      migrationStep(
        19,
        "019_run_trace_id",
        "Add a nullable trace_id column to prism_runs, prism_agent_events, prism_tool_calls, and prism_usage, and a (tenant_id, trace_id) index on prism_runs.",
      ),
      migrationStep(
        20,
        "020_session_suspended_marker",
        "Add nullable suspended_at to prism_sessions, backfill it from each session's non-package_state tip, and add a partial owner-scoped suspended listing index.",
      ),
      migrationStep(
        21,
        "021_policy_decisions",
        "Create prism_policy_decisions, the per-tenant chained policy ledger, unique on (tenant_id, sequence), with a (tenant_id, created_at, id) index.",
      ),
      migrationStep(
        22,
        "022_legal_hold_expiry",
        "Add nullable expires_at to prism_legal_holds, a partial (retention_policy_id, updated_at, id) index to prism_sessions, and a partial (run_id) index to prism_session_entries. Rewrite prism_sessions.expires_at as UTC text with milliseconds; a value that is no time becomes NULL.",
      ),
      migrationStep(
        23,
        "023_data_keys",
        "Create prism_data_keys (wrapped per-tenant data keys, one active key per tenant), or restore it from prism_data_keys_backup after a rollback.",
      ),
      migrationStep(
        24,
        "024_event_position",
        "Add position (append order across runs) to prism_agent_events, backfill it by timestamp, session, run, sequence and id, and add a partial (tenant_id, position) index. PostgreSQL: a BIGINT identity. SQLite: a persisted one-row counter, and a trigger that numbers the events of an older store that still runs.",
      ),
      migrationStep(
        25,
        "025_tool_results",
        "Create prism_tool_results, the full tool results a session keeps, unique on (session_id, ref) and deleted with the session.",
      ),
    ],
    lockGuidance:
      "Acquire a dialect-specific migration lock before applying steps (PostgreSQL advisory lock; SQLite immediate transaction). Only one process should migrate at a time.",
    leastPrivilegeGuidance:
      "Run migrations with a DDL-capable role; use a separate least-privilege runtime role limited to INSERT/SELECT/UPDATE on adapter tables. Never grant migration credentials to the agent runtime.",
  };
}

/** Indexed cursor columns adapters must support for paginated reads. */
export function getPersistencePaginationCursors(): readonly PersistencePaginationCursor[] {
  return [
    {
      table: "prism_session_entries",
      columns: ["session_id", "timestamp", "id"],
      supportsOrder: ["asc", "desc"],
      purpose: "entry listing and branch paging",
    },
    { table: "prism_runs", columns: ["session_id", "started_at", "id"], supportsOrder: ["asc", "desc"], purpose: "run history" },
    {
      table: "prism_agent_events",
      columns: ["run_id", "sequence"],
      supportsOrder: ["asc", "desc"],
      purpose: "stable per-run event timeline",
    },
    {
      table: "prism_agent_events",
      columns: ["session_id", "timestamp", "id"],
      supportsOrder: ["asc", "desc"],
      purpose: "session event stream",
    },
    { table: "prism_usage", columns: ["run_id", "recorded_at", "id"], supportsOrder: ["asc", "desc"], purpose: "run usage totals" },
    { table: "prism_tool_calls", columns: ["run_id", "started_at"], supportsOrder: ["asc", "desc"], purpose: "run tool-call listing" },
    {
      table: "prism_run_feedback",
      columns: ["tenant_id", "account_id", "user_id", "created_at", "id"],
      supportsOrder: ["asc", "desc"],
      purpose: "owned feedback listing",
    },
  ];
}

/** Build a tenant-scoped unique key column list for adapter DDL. */
export function tenantScopedUniqueKey(
  baseColumns: readonly string[],
  tenantColumn: "tenant_id" | "account_id" | "user_id" = "tenant_id",
): readonly string[] {
  return [tenantColumn, ...baseColumns];
}

/** Assert a schema model includes required tables, tenant boundaries, and indexes. */
export function assertPersistenceSchemaModel(model: PersistenceSchemaModel): void {
  const canonical = createPersistenceSchemaModel();
  if (model.version !== canonical.version) {
    throw new Error(`Persistence schema version mismatch: expected ${canonical.version}, got ${model.version}`);
  }

  const tableNames = new Set(model.tables.map((table) => table.name));
  for (const required of canonical.tables.map((table) => table.name)) {
    if (!tableNames.has(required)) throw new Error(`Persistence schema missing required table: ${required}`);
  }

  const idempotency = model.tables.find((table) => table.name === "prism_session_append_idempotency");
  if (!idempotency) throw new Error("Persistence schema missing idempotency side table");
  if (!idempotency.columns.some((column) => column.name === "tenant_id" && column.tenantScoped)) {
    throw new Error("Idempotency table must include tenant-scoped tenant_id for isolation boundaries");
  }
  const hasIdempotencyUnique = (idempotency.uniqueKeys ?? []).some(
    (key) => key.includes("session_id") && key.includes("expected_parent_id") && key.includes("idempotency_key"),
  );
  if (!hasIdempotencyUnique) {
    throw new Error("Idempotency table must declare unique (session_id, expected_parent_id, idempotency_key)");
  }

  const runs = model.tables.find((table) => table.name === "prism_runs");
  if (!runs?.columns.some((column) => column.name === "tenant_id" && column.tenantScoped)) {
    throw new Error("Runs table must include tenant-scoped tenant_id");
  }

  const indexTables = new Set(model.indexes.map((index) => index.table));
  for (const requiredIndex of [
    "prism_session_append_idempotency",
    "prism_session_entries",
    "prism_agent_events",
    "prism_runs",
    "prism_run_feedback",
  ]) {
    if (!indexTables.has(requiredIndex as PersistenceTableName)) {
      throw new Error(`Persistence schema missing indexes for ${requiredIndex}`);
    }
  }

  const paginationTables = new Set(getPersistencePaginationCursors().map((cursor) => cursor.table));
  for (const table of paginationTables) {
    if (!tableNames.has(table)) throw new Error(`Pagination cursor references missing table: ${table}`);
  }
}

/** Assert migration steps are strictly increasing and end at the target schema version. */
export function assertPersistenceMigrationContract(contract: PersistenceMigrationContract): void {
  if (contract.targetSchemaVersion !== PERSISTENCE_SCHEMA_VERSION) {
    throw new Error(`Migration contract target version must be ${PERSISTENCE_SCHEMA_VERSION}`);
  }
  if (contract.appliedMigrationsTable !== "prism_migrations") {
    throw new Error("Migration contract must record applied steps in prism_migrations");
  }
  if (!contract.lockGuidance.trim() || !contract.leastPrivilegeGuidance.trim()) {
    throw new Error("Migration contract must document lock and least-privilege guidance");
  }
  if (contract.steps.length === 0) throw new Error("Migration contract must include at least one step");

  let previous = 0;
  const names = new Set<string>();
  for (const step of contract.steps) {
    if (step.version <= previous) throw new Error(`Migration steps must be strictly increasing; ${step.name} is out of order`);
    if (names.has(step.name)) throw new Error(`Duplicate migration step name: ${step.name}`);
    if (!/^[a-f0-9]{64}$/.test(step.checksum)) throw new Error(`Migration step ${step.name} must have a SHA-256 checksum`);
    names.add(step.name);
    previous = step.version;
  }
  if (previous !== contract.targetSchemaVersion) {
    throw new Error(`Last migration step version ${previous} must equal targetSchemaVersion ${contract.targetSchemaVersion}`);
  }
}

export type PersistenceSchemaDialect = "sqlite" | "postgres";

export interface PersistenceSchemaShapeColumn {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly defaultValue?: string;
}

export interface PersistenceSchemaShapeForeignKey {
  readonly columns: readonly string[];
  readonly referencesTable: string;
  readonly referencesColumns: readonly string[];
}

export interface PersistenceSchemaShapeTable {
  readonly name: string;
  readonly columns: readonly PersistenceSchemaShapeColumn[];
  readonly primaryKey: readonly string[];
  readonly uniqueKeys: readonly (readonly string[])[];
  readonly foreignKeys: readonly PersistenceSchemaShapeForeignKey[];
}

export interface PersistenceSchemaShapeIndex {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
}

export interface PersistenceSchemaShape {
  readonly tables: readonly PersistenceSchemaShapeTable[];
  readonly indexes: readonly PersistenceSchemaShapeIndex[];
}

function schemaKey(columns: readonly string[]): string {
  return columns.join("\u0000");
}

function normalizedDefault(value: string | undefined): string | undefined {
  return value
    ?.trim()
    .toLowerCase()
    .replace(/::[a-z_ ]+$/, "");
}

function inDialect(dialects: readonly PersistenceSchemaDialect[] | undefined, dialect: PersistenceSchemaDialect): boolean {
  return dialects === undefined || dialects.includes(dialect);
}

function compatibleColumnType(dialect: PersistenceSchemaDialect, actual: string, expected: PersistenceColumnType): boolean {
  const type = actual.trim().toUpperCase();
  if (dialect === "sqlite") {
    if (expected === "integer" || expected === "bigint" || expected === "boolean") return type === "INTEGER";
    if (expected === "number") return type === "REAL";
    return type === "TEXT";
  }
  if (expected === "integer") return type === "INTEGER";
  if (expected === "bigint") return type === "BIGINT";
  if (expected === "boolean") return type === "BOOLEAN";
  if (expected === "number") return type === "DOUBLE PRECISION";
  if (expected === "json") return type === "TEXT" || type === "JSONB";
  if (expected === "timestamp") return type === "TEXT" || type === "TIMESTAMP WITH TIME ZONE";
  return type === "TEXT";
}

/** Compare bounded dialect catalog output against every required schema-v3 detail. */
export function assertPersistenceSchemaShape(
  shape: PersistenceSchemaShape,
  dialect: PersistenceSchemaDialect,
  model: PersistenceSchemaModel = createPersistenceSchemaModel(),
): void {
  assertPersistenceSchemaModel(model);
  const actualTables = new Map(shape.tables.map((table) => [table.name, table]));
  for (const table of model.tables) {
    const expected = { ...table, columns: table.columns.filter((column) => inDialect(column.dialects, dialect)) };
    const actual = actualTables.get(expected.name);
    if (!actual) throw new Error(`Persistence schema missing table ${expected.name}`);
    if (actual.columns.length !== expected.columns.length)
      throw new Error(`Persistence schema table ${expected.name} has unexpected columns`);
    const actualColumns = new Map(actual.columns.map((column) => [column.name, column]));
    for (const column of expected.columns) {
      const found = actualColumns.get(column.name);
      if (!found) throw new Error(`Persistence schema table ${expected.name} missing column ${column.name}`);
      if (!compatibleColumnType(dialect, found.type, column.type)) {
        throw new Error(`Persistence schema column ${expected.name}.${column.name} has incompatible type`);
      }
      if (found.nullable !== (column.nullable === true)) {
        throw new Error(`Persistence schema column ${expected.name}.${column.name} has incompatible nullability`);
      }
      if (normalizedDefault(found.defaultValue) !== normalizedDefault(column.defaultValue)) {
        throw new Error(`Persistence schema column ${expected.name}.${column.name} has incompatible default`);
      }
    }
    if (schemaKey(actual.primaryKey) !== schemaKey(expected.primaryKey)) {
      throw new Error(`Persistence schema table ${expected.name} has incompatible primary key`);
    }
    const unique = new Set(actual.uniqueKeys.map(schemaKey));
    for (const key of expected.uniqueKeys ?? []) {
      if (!unique.has(schemaKey(key)) && schemaKey(actual.primaryKey) !== schemaKey(key)) {
        throw new Error(`Persistence schema table ${expected.name} missing unique key (${key.join(", ")})`);
      }
    }
    const foreign = new Set(
      actual.foreignKeys.map((key) => `${schemaKey(key.columns)}>${key.referencesTable}:${schemaKey(key.referencesColumns)}`),
    );
    for (const key of expected.foreignKeys ?? []) {
      if (!foreign.has(`${schemaKey(key.columns)}>${key.referencesTable}:${schemaKey(key.referencesColumns)}`)) {
        throw new Error(`Persistence schema table ${expected.name} missing foreign key (${key.columns.join(", ")})`);
      }
    }
  }
  const actualIndexes = new Map(shape.indexes.map((index) => [index.name, index]));
  for (const expected of model.indexes.filter((index) => inDialect(index.dialects, dialect))) {
    const actual = actualIndexes.get(expected.name);
    if (!actual) throw new Error(`Persistence schema missing required index ${expected.name}`);
    if (
      actual.table !== expected.table ||
      schemaKey(actual.columns) !== schemaKey(expected.columns) ||
      actual.unique !== (expected.unique === true)
    ) {
      throw new Error(`Persistence schema index ${expected.name} has incompatible definition`);
    }
  }
}

export interface AppliedPersistenceMigration {
  readonly name: string;
  readonly version: string;
  readonly checksum: string | null;
}

/** Reject altered migration history before any new DDL or runtime write. */
export function assertAppliedPersistenceMigrations(
  contract: PersistenceMigrationContract,
  applied: readonly AppliedPersistenceMigration[],
): { readonly legacyChecksums: boolean } {
  assertPersistenceMigrationContract(contract);
  if (applied.length > contract.steps.length) throw new Error("Migration history has unknown rows");
  const legacyChecksums = applied.some((row) => row.checksum === null);
  if (legacyChecksums && (applied.length !== contract.steps.length || !applied.every((row) => row.checksum === null))) {
    throw new Error("Migration history has incomplete legacy checksums");
  }
  for (let index = 0; index < applied.length; index++) {
    const row = applied[index]!;
    const expected = contract.steps[index]!;
    if (row.name !== expected.name || row.version !== String(expected.version)) {
      throw new Error(`Migration history row ${index} does not match ${expected.name}`);
    }
    if (!legacyChecksums && row.checksum !== expected.checksum) {
      throw new Error(`Migration history checksum mismatch for ${expected.name}`);
    }
  }
  return { legacyChecksums };
}

/**
 * Assert a dialect-local adapter exposes the canonical table and index names.
 * Adapters pass the table/index names their migration runner created.
 */
export function assertAdapterSchemaMatchesModel(
  adapterTables: readonly string[],
  adapterIndexes: readonly string[],
  model: PersistenceSchemaModel = createPersistenceSchemaModel(),
  dialect?: PersistenceSchemaDialect,
): void {
  assertPersistenceSchemaModel(model);
  const tables = new Set(adapterTables);
  for (const table of model.tables.map((item) => item.name)) {
    if (!tables.has(table)) throw new Error(`Adapter schema missing table ${table}`);
  }
  // A dialect-restricted index is required only when the caller names that dialect.
  for (const index of model.indexes.filter(
    (item) => item.dialects === undefined || (dialect !== undefined && item.dialects.includes(dialect)),
  )) {
    if (!adapterIndexes.includes(index.name)) {
      throw new Error(`Adapter schema missing required index ${index.name}`);
    }
  }
}

/** Guard adapter SQL tests: reject obvious value interpolation into statement text. */
export function assertParameterizedQuery(sql: string, boundValues: readonly unknown[]): void {
  for (const value of boundValues) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (sql.includes(value)) {
      throw new Error("SQL statement appears to interpolate a bound string value; use parameters instead");
    }
  }
}

/** Simulate migration up + reopen: applied steps must match the contract in order. */
export function assertMigrationUpAndReopen(
  contract: PersistenceMigrationContract,
  appliedAfterUp: readonly AppliedPersistenceMigration[],
  appliedAfterReopen: readonly AppliedPersistenceMigration[],
): void {
  const first = assertAppliedPersistenceMigrations(contract, appliedAfterUp);
  if (appliedAfterUp.length !== contract.steps.length || first.legacyChecksums) {
    throw new Error("Migration up did not apply every checksummed contract step");
  }
  const second = assertAppliedPersistenceMigrations(contract, appliedAfterReopen);
  if (second.legacyChecksums || appliedAfterReopen.length !== appliedAfterUp.length) {
    throw new Error("Reopened adapter migration history diverged");
  }
  for (let index = 0; index < appliedAfterUp.length; index++) {
    if (appliedAfterReopen[index]!.checksum !== appliedAfterUp[index]!.checksum) {
      throw new Error("Reopened adapter migration checksums diverged");
    }
  }
}

export interface PersistenceQueryConformanceFixture {
  readonly seedEntries: (entries: readonly SessionEntry[]) => Promise<void> | void;
  readonly queryEntries: (query: SessionEntryQuery) => Promise<PersistencePage<SessionEntry>>;
}

/** Assert cursor pagination returns stable pages without repeating rows. */
export async function assertPersistenceQueryPaginationConforms(
  fixture: PersistenceQueryConformanceFixture,
  sessionId = "pagination-conformance",
): Promise<void> {
  const entries: SessionEntry[] = [0, 1, 2, 3, 4].map((index) => ({
    id: `page-${index}`,
    sessionId,
    timestamp: `2026-01-01T00:00:0${index}.000Z`,
    kind: "label" as const,
    label: `e${index}`,
  }));
  await fixture.seedEntries(entries);

  const first = await fixture.queryEntries({ sessionId, limit: 2, order: "asc" });
  if (first.items.length !== 2) throw new Error("Pagination first page must honor limit");
  if (!first.nextCursor) throw new Error("Pagination must return nextCursor when more rows exist");

  const second = await fixture.queryEntries({ sessionId, limit: 2, order: "asc", cursor: first.nextCursor });
  const seen = new Set(first.items.map((row) => row.id));
  for (const row of second.items) {
    if (seen.has(row.id)) throw new Error("Pagination cursor returned overlapping rows");
    seen.add(row.id);
  }
  if (seen.size < 3) throw new Error("Pagination did not advance past the first page");
}

/** Assert branch entry queries use the same filters and keyset cursor as ordinary entry queries. */
export async function assertPersistenceBranchQueryConforms(
  fixture: PersistenceQueryConformanceFixture,
  sessionId = "branch-query-conformance",
): Promise<void> {
  const t0 = "2026-01-01T00:00:00.000Z";
  const t1 = "2026-01-01T00:00:01.000Z";
  await fixture.seedEntries([
    { id: "branch-a", sessionId, timestamp: t0, kind: "label", runId: "run-1" },
    { id: "branch-b", sessionId, parentId: "branch-a", timestamp: t0, kind: "message", runId: "run-2" },
    { id: "branch-c", sessionId, parentId: "branch-b", timestamp: t0, kind: "message", runId: "run-1" },
    { id: "branch-d", sessionId, parentId: "branch-c", timestamp: t1, kind: "label", runId: "run-2" },
    { id: "branch-e", sessionId, parentId: "branch-d", timestamp: t1, kind: "message", runId: "run-2" },
    { id: "branch-f", sessionId, parentId: "branch-a", timestamp: t1, kind: "message", runId: "run-1" },
    { id: "foreign-child", sessionId: `${sessionId}-other`, parentId: "branch-a", timestamp: t1, kind: "message" },
  ]);
  const branch = { sessionId, leafId: "branch-e" };
  const ids = async (query: SessionEntryQuery) => (await fixture.queryEntries(query)).items.map((entry) => entry.id);
  assert.deepEqual(await ids({ ...branch, kind: "message" }), ["branch-b", "branch-c", "branch-e"]);
  assert.deepEqual(await ids({ ...branch, kind: ["message", "label"], runId: "run-1" }), ["branch-a", "branch-c"]);
  assert.deepEqual(await ids({ ...branch, kind: [] }), []);
  assert.deepEqual(await ids({ ...branch, parentId: "branch-b" }), ["branch-c"]);
  assert.deepEqual(await ids({ ...branch, fromTimestamp: t1 }), ["branch-d", "branch-e"]);
  assert.deepEqual(await ids({ ...branch, toTimestamp: t0 }), ["branch-a", "branch-b", "branch-c"]);
  assert.deepEqual(await ids({ ...branch, runId: "run-2", kind: "message", fromTimestamp: t1 }), ["branch-e"]);
  assert.deepEqual(await ids({ sessionId, leafId: "foreign-child" }), []);
  assert.deepEqual(await ids({ sessionId: `${sessionId}-other`, leafId: "foreign-child" }), ["foreign-child"]);
  assert.deepEqual(await ids({ ...branch, leafId: "branch-f" }), ["branch-a", "branch-f"]);

  for (const [order, expected] of [
    ["asc", ["branch-a", "branch-b", "branch-c", "branch-d", "branch-e"]],
    ["desc", ["branch-e", "branch-d", "branch-c", "branch-b", "branch-a"]],
  ] as const) {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await fixture.queryEntries({ ...branch, order, limit: 2, ...(cursor ? { cursor } : {}) });
      assert.ok(page.items.length <= 2);
      found.push(...page.items.map((entry) => entry.id));
      cursor = page.nextCursor;
      assert.ok(found.length <= expected.length, "branch cursor must advance");
    } while (cursor);
    assert.deepEqual(found, expected);
  }
  const first = await fixture.queryEntries({ ...branch, kind: "message", limit: 1 });
  assert.deepEqual(
    first.items.map((entry) => entry.id),
    ["branch-b"],
  );
  assert.ok(first.nextCursor);
  assert.deepEqual(await ids({ ...branch, kind: "message", limit: 1, cursor: first.nextCursor }), ["branch-c"]);
  const ordinary = await fixture.queryEntries({ sessionId, limit: 1 });
  assert.deepEqual(await ids({ ...branch, cursor: ordinary.nextCursor }), ["branch-b", "branch-c", "branch-d", "branch-e"]);
  for (const cursor of ["not-a-cursor", "", "p2", "\u0000id", "time\u0000", "time\u0000id\u0000extra"]) {
    await assert.rejects(fixture.queryEntries({ ...branch, cursor }), /Invalid entry pagination cursor/);
  }
  for (const limit of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(fixture.queryEntries({ ...branch, limit }), {
      name: "RangeError",
      message: /^limit must be an integer from 1 to \d+$/,
    });
  }
  await assert.rejects(fixture.queryEntries({ leafId: "branch-e" }), /leafId requires sessionId/);
}

/** Assert tenant-filtered queries do not return rows from another tenant. */
export async function assertTenantScopedQueryIsolation(
  queryByTenant: (tenantId: string) => Promise<readonly { readonly tenantId?: string; readonly id: string }[]>,
): Promise<void> {
  const tenantA = await queryByTenant("tenant-a");
  const tenantB = await queryByTenant("tenant-b");
  if (tenantA.some((row) => row.tenantId === "tenant-b")) {
    throw new Error("Tenant-a query leaked tenant-b rows");
  }
  if (tenantB.some((row) => row.tenantId === "tenant-a")) {
    throw new Error("Tenant-b query leaked tenant-a rows");
  }
  const aIds = new Set(tenantA.map((row) => row.id));
  for (const row of tenantB) {
    if (aIds.has(row.id)) throw new Error("Tenant collision: the same primary id appeared in two tenant queries");
  }
}
