/** SQLite DDL for Plan 056 schema version 1. Values are always bound at runtime. */
export const MIGRATION_001_INIT = `
CREATE TABLE IF NOT EXISTS prism_tenants (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS prism_accounts (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (tenant_id) REFERENCES prism_tenants(id)
);

CREATE TABLE IF NOT EXISTS prism_users (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS prism_agent_definitions (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT,
  agent_definition TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  metadata TEXT,
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS prism_sessions (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  parent_session_id TEXT,
  agent_definition_id TEXT,
  agent_definition_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  retention_policy_id TEXT,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS prism_branches (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  name TEXT,
  root_entry_id TEXT,
  parent_branch_id TEXT,
  leaf_entry_id TEXT,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE TABLE IF NOT EXISTS prism_session_entries (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  parent_id TEXT,
  run_id TEXT,
  timestamp TEXT NOT NULL,
  kind TEXT NOT NULL,
  schema_version INTEGER,
  message TEXT,
  event TEXT,
  model TEXT,
  previous_model TEXT,
  label TEXT,
  summary TEXT,
  data TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id),
  FOREIGN KEY (parent_id) REFERENCES prism_session_entries(id)
);

CREATE TABLE IF NOT EXISTS prism_session_append_idempotency (
  session_id TEXT NOT NULL,
  expected_parent_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  PRIMARY KEY (session_id, expected_parent_id, idempotency_key),
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE TABLE IF NOT EXISTS prism_runs (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  branch_id TEXT,
  agent_definition_id TEXT,
  agent_definition_version TEXT,
  status TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  model TEXT,
  provider TEXT,
  idempotency_key TEXT,
  abort_reason TEXT,
  error TEXT,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS prism_runs_tenant_idempotency_unique
  ON prism_runs (tenant_id, idempotency_key)
  WHERE tenant_id IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS prism_agent_events (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  entry_id TEXT,
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  event TEXT NOT NULL,
  redacted INTEGER NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE TABLE IF NOT EXISTS prism_tool_calls (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  entry_id TEXT,
  tool_call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  result TEXT,
  status TEXT,
  reason TEXT,
  progress TEXT,
  progress_metadata TEXT,
  progress_at TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  redacted INTEGER NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE TABLE IF NOT EXISTS prism_usage (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  entry_id TEXT,
  usage TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);

CREATE TABLE IF NOT EXISTS prism_retention_policies (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  name TEXT,
  max_age_days INTEGER,
  max_entries_per_session INTEGER,
  max_total_bytes INTEGER,
  archive_store TEXT,
  applied_kinds TEXT,
  created_at TEXT NOT NULL,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS prism_migrations (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  applied_by TEXT,
  checksum TEXT,
  metadata TEXT,
  UNIQUE (name, version)
);

CREATE INDEX IF NOT EXISTS prism_sessions_tenant_created_idx
  ON prism_sessions (tenant_id, account_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS prism_sessions_expires_idx ON prism_sessions (expires_at);
CREATE INDEX IF NOT EXISTS prism_branches_session_name_idx ON prism_branches (session_id, name);
CREATE INDEX IF NOT EXISTS prism_branches_leaf_idx ON prism_branches (leaf_entry_id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_parent_idx
  ON prism_session_entries (session_id, parent_id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_kind_ts_idx
  ON prism_session_entries (session_id, kind, timestamp);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_run_ts_idx
  ON prism_session_entries (session_id, run_id, timestamp);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_ts_id_idx
  ON prism_session_entries (session_id, timestamp, id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_id_idx
  ON prism_session_entries (session_id, id);
CREATE INDEX IF NOT EXISTS prism_session_append_idempotency_unique
  ON prism_session_append_idempotency (session_id, expected_parent_id, idempotency_key);
CREATE INDEX IF NOT EXISTS prism_runs_session_started_idx
  ON prism_runs (session_id, started_at, id);
CREATE INDEX IF NOT EXISTS prism_runs_branch_started_idx
  ON prism_runs (branch_id, started_at, id);
CREATE INDEX IF NOT EXISTS prism_agent_events_run_sequence_idx
  ON prism_agent_events (run_id, sequence);
CREATE INDEX IF NOT EXISTS prism_agent_events_session_ts_id_idx
  ON prism_agent_events (session_id, timestamp, id);
CREATE INDEX IF NOT EXISTS prism_tool_calls_session_name_started_idx
  ON prism_tool_calls (session_id, name, started_at);
CREATE INDEX IF NOT EXISTS prism_tool_calls_run_started_idx
  ON prism_tool_calls (run_id, started_at);
CREATE INDEX IF NOT EXISTS prism_usage_run_recorded_idx
  ON prism_usage (run_id, recorded_at, id);
CREATE INDEX IF NOT EXISTS prism_usage_session_recorded_idx
  ON prism_usage (session_id, recorded_at);
CREATE INDEX IF NOT EXISTS prism_agent_definitions_name_version_idx
  ON prism_agent_definitions (name, version);
CREATE INDEX IF NOT EXISTS prism_migrations_name_version_idx
  ON prism_migrations (name, version);
`;

export const MIGRATION_002_USAGE_SCOPE = `
ALTER TABLE prism_usage ADD COLUMN scope TEXT NOT NULL DEFAULT 'run_total';
ALTER TABLE prism_usage ADD COLUMN turn INTEGER;
ALTER TABLE prism_usage ADD COLUMN attempt INTEGER;
CREATE INDEX IF NOT EXISTS prism_usage_session_scope_recorded_idx
  ON prism_usage (session_id, scope, recorded_at);
`;

export const MIGRATION_003_RUN_FEEDBACK = `
CREATE TABLE IF NOT EXISTS prism_run_feedback (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trace_id TEXT,
  rating REAL,
  comment TEXT,
  tags TEXT NOT NULL,
  scorer_ids TEXT NOT NULL,
  evaluation_ids TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (run_id) REFERENCES prism_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS prism_run_feedback_owner_created_idx
  ON prism_run_feedback (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_run_feedback_run_created_idx
  ON prism_run_feedback (run_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_run_feedback_trace_created_idx
  ON prism_run_feedback (trace_id, created_at, id);
`;

/** Adapter-local FTS + pagination index for SessionIndex search (schema v4). */
export const MIGRATION_004_SESSION_SEARCH = `
CREATE INDEX IF NOT EXISTS prism_sessions_updated_id_idx
  ON prism_sessions (updated_at, id);
CREATE VIRTUAL TABLE IF NOT EXISTS prism_session_search_fts USING fts5(
  session_id UNINDEXED,
  entry_id UNINDEXED,
  label,
  summary,
  body,
  tokenize = 'porter unicode61'
);
INSERT INTO prism_session_search_fts(session_id, entry_id, label, summary, body)
SELECT session_id, id, IFNULL(label, ''), IFNULL(summary, ''), IFNULL(message, '')
FROM prism_session_entries;
`;

/** Legal holds + tenant quotas (schema v5). */
export const MIGRATION_006_AGENT_EVENT_SOURCE = `
CREATE TABLE IF NOT EXISTS prism_agent_event_streams (
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  next_sequence INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, run_id),
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);
INSERT INTO prism_agent_event_streams (session_id, run_id, next_sequence, updated_at)
SELECT session_id, COALESCE(run_id, ''), MAX(sequence) + 1, MAX(timestamp)
FROM prism_agent_events
GROUP BY session_id, COALESCE(run_id, '')
ON CONFLICT(session_id, run_id) DO UPDATE SET
  next_sequence = MAX(prism_agent_event_streams.next_sequence, excluded.next_sequence),
  updated_at = MAX(prism_agent_event_streams.updated_at, excluded.updated_at);
DROP INDEX IF EXISTS prism_agent_events_run_sequence_idx;
CREATE UNIQUE INDEX IF NOT EXISTS prism_agent_events_run_sequence_idx
  ON prism_agent_events (run_id, sequence);
`;

export const MIGRATION_007_AGENT_EVENT_RETENTION_INDEX = `
CREATE INDEX IF NOT EXISTS prism_agent_events_owner_timestamp_sequence_idx
  ON prism_agent_events (tenant_id, account_id, user_id, timestamp, sequence, id)
  WHERE redacted = 1;
`;

export const MIGRATION_008_SESSION_VERSION = `
ALTER TABLE prism_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
UPDATE prism_sessions SET version = 1 WHERE version = 0;
`;

// Plan 042: nullable run provenance ref; legacy rows stay NULL and read as undefined.
export const MIGRATION_009_RUN_PROMPT_VERSION = `
ALTER TABLE prism_runs ADD COLUMN prompt_version TEXT;
`;

// Session links (K4): nullable columns mirror the session's links entry; legacy rows stay NULL and list with absent links.
export const MIGRATION_010_SESSION_LINKS = `
ALTER TABLE prism_sessions ADD COLUMN agent_id TEXT;
ALTER TABLE prism_sessions ADD COLUMN workflow_run_id TEXT;
ALTER TABLE prism_sessions ADD COLUMN delegation_id TEXT;
ALTER TABLE prism_sessions ADD COLUMN actor_kind TEXT;
ALTER TABLE prism_sessions ADD COLUMN actor_agent TEXT;
ALTER TABLE prism_sessions ADD COLUMN actor_vendor TEXT;
CREATE INDEX IF NOT EXISTS prism_sessions_link_parent_idx ON prism_sessions (parent_session_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_agent_idx ON prism_sessions (agent_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_workflow_idx ON prism_sessions (workflow_run_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_delegation_idx ON prism_sessions (delegation_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_actor_idx ON prism_sessions (actor_kind, actor_agent, updated_at);
`;

// Plan 230 Task 2: a constant default adds the column without rewriting rows. Every existing row is 0, so
// legacy sibling branches cannot violate the partial index, and only tip-checked appends write 1.
export const MIGRATION_012_SESSION_ENTRY_LINEAR = `
ALTER TABLE prism_session_entries ADD COLUMN linear INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS prism_session_entries_linear_parent_unique
  ON prism_session_entries (session_id, parent_id) WHERE linear = 1;
`;

/** Plan 241 Task 8: an owner-free hold lookup, so a delete sees a hold placed under any scope. */
export const MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX = `
CREATE INDEX IF NOT EXISTS prism_legal_holds_resource_idx
  ON prism_legal_holds (resource_kind, resource_id);
`;

/**
 * Plan 246 Task 2: the owner columns of a session with entries become the value every entry carries for that key
 * (a non-null pre-existing column counts as one more stamp), else NULL — the append-time rule of Task 1 applied to
 * all entries at once. A non-string stamp counts as missing. Entry-less rows are untouched. The previous values of
 * every row the backfill changes go to `prism_session_owner_backup` first; a re-run keeps the first backup.
 */
const OWNER_COLUMNS = ["tenant_id", "account_id", "user_id"] as const;
const OWNER_KEYS = ["tenantId", "accountId", "userId"] as const;
const SQLITE_OWNER_STAMPS = `(
  SELECT session_id,
    ${OWNER_COLUMNS.map(
      (column) => `CASE WHEN count(${column}) = count(*) AND min(${column}) = max(${column}) THEN min(${column}) END AS ${column}`,
    ).join(",\n    ")}
  FROM (
    SELECT session_id,
      ${OWNER_KEYS.map(
        (key, index) =>
          `CASE WHEN json_type(metadata, '$.${key}') = 'text' THEN json_extract(metadata, '$.${key}') END AS ${OWNER_COLUMNS[index]}`,
      ).join(",\n      ")}
    FROM prism_session_entries
  )
  GROUP BY session_id
)`;
const sqliteNextOwner = (column: string) => `CASE WHEN s.${column} IS NULL OR s.${column} = o.${column} THEN o.${column} END`;

export const MIGRATION_015_SESSION_OWNER_COLUMNS = `
CREATE TABLE IF NOT EXISTS prism_session_owner_backup (
  session_id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  migrated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO prism_session_owner_backup (session_id, tenant_id, account_id, user_id, migrated_at)
  SELECT s.id, s.tenant_id, s.account_id, s.user_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM prism_sessions AS s JOIN ${SQLITE_OWNER_STAMPS} AS o ON o.session_id = s.id
  WHERE ${OWNER_COLUMNS.map((column) => `(${sqliteNextOwner(column)}) IS NOT s.${column}`).join(" OR ")};
UPDATE prism_sessions AS s SET
  ${OWNER_COLUMNS.map((column) => `${column} = ${sqliteNextOwner(column)}`).join(",\n  ")}
  FROM ${SQLITE_OWNER_STAMPS} AS o
  WHERE o.session_id = s.id
    AND (${OWNER_COLUMNS.map((column) => `(${sqliteNextOwner(column)}) IS NOT s.${column}`).join(" OR ")});
CREATE INDEX IF NOT EXISTS prism_sessions_owner_updated_idx
  ON prism_sessions (tenant_id, account_id, user_id, updated_at, id);
`;

/**
 * Reverses migration 015 exactly: restores the backed-up owner values, drops the index and the backup table, and
 * deletes the 015 history row, so a 0.14.x store (schema 14) opens the file. Run it as is: it is one transaction.
 */
export const ROLLBACK_015_SESSION_OWNER_COLUMNS = `
BEGIN IMMEDIATE;
UPDATE prism_sessions SET
  tenant_id = b.tenant_id,
  account_id = b.account_id,
  user_id = b.user_id
  FROM prism_session_owner_backup AS b
  WHERE prism_sessions.id = b.session_id;
DROP INDEX IF EXISTS prism_sessions_owner_updated_idx;
DROP TABLE IF EXISTS prism_session_owner_backup;
DELETE FROM prism_migrations WHERE name = '015_session_owner_columns';
COMMIT;
`;

/** Shared lease table DDL used by both migration 016 and standalone `createSqliteLeaseStore`. */
export const SQLITE_LEASES_DDL = `
CREATE TABLE IF NOT EXISTS prism_leases (
  namespace TEXT NOT NULL, key TEXT NOT NULL, owner_id TEXT NOT NULL, token TEXT NOT NULL,
  fencing_token INTEGER NOT NULL, tenant_id TEXT, account_id TEXT, user_id TEXT,
  acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS prism_leases_expiry_idx ON prism_leases (namespace, expires_at);
`;

/** Shared checkpoint table DDL used by both migration 016 and standalone `createSqliteCheckpointStore`. */
export const SQLITE_CHECKPOINTS_DDL = `
CREATE TABLE IF NOT EXISTS prism_checkpoints (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  fencing_token INTEGER,
  category TEXT,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  value TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS prism_checkpoints_list_idx
  ON prism_checkpoints (namespace, category, tenant_id, updated_at DESC, key);
`;

/** Guarded column add for pre-fencing SQLite `prism_checkpoints` tables (SQLite has no `ADD COLUMN IF NOT EXISTS`). */
export const SQLITE_CHECKPOINTS_ADD_FENCING_TOKEN_DDL = "ALTER TABLE prism_checkpoints ADD COLUMN fencing_token INTEGER";

/** Backup table holding every original row of any duplicate quota group merged by migration 016. */
export const MIGRATION_016_QUOTA_BACKUP_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS prism_tenant_quota_backup (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  resource_kind TEXT NOT NULL,
  limit_count INTEGER NOT NULL,
  used_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  migrated_at TEXT NOT NULL
);
`;

/** Expression unique index enforcing one quota row per coalesced owner and resource kind (migration 016). */
export const MIGRATION_016_QUOTA_UNIQUE_INDEX_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS prism_tenant_quotas_owner_kind_uidx
  ON prism_tenant_quotas (COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind);
`;

/**
 * Reverses migration 016 before serving quota writes on schema 16: drops the coalesced unique index, restores
 * every backed-up quota row (survivor counters and merged-away duplicates), drops the backup table, and deletes
 * the 016 history row. `prism_leases` and `prism_checkpoints` remain in place so a 0.15.x store opens the file.
 */
export const ROLLBACK_016_STORE_SERVICES = `
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS prism_tenant_quotas_owner_kind_uidx;
UPDATE prism_tenant_quotas SET
  tenant_id = b.tenant_id,
  account_id = b.account_id,
  user_id = b.user_id,
  resource_kind = b.resource_kind,
  limit_count = b.limit_count,
  used_count = b.used_count,
  updated_at = b.updated_at
  FROM prism_tenant_quota_backup AS b
  WHERE prism_tenant_quotas.id = b.id;
INSERT OR IGNORE INTO prism_tenant_quotas (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at)
  SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at
  FROM prism_tenant_quota_backup;
DROP TABLE IF EXISTS prism_tenant_quota_backup;
DELETE FROM prism_migrations WHERE name = '016_store_services';
COMMIT;
`;

/**
 * Unwritten tables dropped by migration 017 in FK-safe drop order (`prism_accounts` before `prism_tenants`).
 */
export const MIGRATION_017_UNWRITTEN_TABLES = [
  "prism_branches",
  "prism_agent_definitions",
  "prism_accounts",
  "prism_users",
  "prism_tenants",
] as const;

/**
 * Reverses migration 017: recreates the five never-written tables and their three indexes empty (in FK-safe
 * order: `prism_tenants` before `prism_accounts`) and removes the 017 history row so a schema-16 store can
 * reopen the file.
 */
export const ROLLBACK_017_DROP_UNWRITTEN_TABLES = `
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS prism_tenants (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);
CREATE TABLE IF NOT EXISTS prism_accounts (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (tenant_id) REFERENCES prism_tenants(id)
);
CREATE TABLE IF NOT EXISTS prism_users (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);
CREATE TABLE IF NOT EXISTS prism_agent_definitions (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT,
  agent_definition TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  metadata TEXT,
  UNIQUE (name, version)
);
CREATE TABLE IF NOT EXISTS prism_branches (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  name TEXT,
  root_entry_id TEXT,
  parent_branch_id TEXT,
  leaf_entry_id TEXT,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES prism_sessions(id)
);
CREATE INDEX IF NOT EXISTS prism_branches_session_name_idx ON prism_branches (session_id, name);
CREATE INDEX IF NOT EXISTS prism_branches_leaf_idx ON prism_branches (leaf_entry_id);
CREATE INDEX IF NOT EXISTS prism_agent_definitions_name_version_idx
  ON prism_agent_definitions (name, version);
DELETE FROM prism_migrations WHERE name = '017_drop_unwritten_tables';
COMMIT;
`;

/**
 * Migration 018 (plan 261 Task 10): FTS5 cannot index `session_id`, so a `WHERE session_id = ?` delete scans every
 * search row. This map names each session's FTS rowids; a session delete reads it by primary key and deletes the
 * FTS rows by rowid. FTS5 keeps rowids in its own content table, so `VACUUM` does not renumber them.
 */
export const MIGRATION_018_SESSION_SEARCH_ROWID = `
CREATE TABLE IF NOT EXISTS prism_session_search_rowid (
  session_id TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL,
  PRIMARY KEY (session_id, fts_rowid)
) WITHOUT ROWID;
INSERT OR IGNORE INTO prism_session_search_rowid (session_id, fts_rowid)
  SELECT session_id, rowid FROM prism_session_search_fts;
`;

/**
 * Reverses migration 018: drops the rowid map and deletes the 018 history row, so a schema-17 store opens the
 * file (it deletes search rows by `session_id` again). Run it as is: it is one transaction.
 */
export const ROLLBACK_018_SESSION_SEARCH_ROWID = `
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS prism_session_search_rowid;
DELETE FROM prism_migrations WHERE name = '018_session_search_rowid';
COMMIT;
`;

export const MIGRATION_005_LIFECYCLE_HOLD_QUOTA = `
CREATE TABLE IF NOT EXISTS prism_legal_holds (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT,
  metadata TEXT
);
CREATE INDEX IF NOT EXISTS prism_legal_holds_owner_resource_idx
  ON prism_legal_holds (tenant_id, account_id, user_id, resource_kind, resource_id);
CREATE INDEX IF NOT EXISTS prism_legal_holds_created_id_idx
  ON prism_legal_holds (created_at, id);
CREATE TABLE IF NOT EXISTS prism_tenant_quotas (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  resource_kind TEXT NOT NULL,
  limit_count INTEGER NOT NULL,
  used_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, account_id, user_id, resource_kind)
);
CREATE INDEX IF NOT EXISTS prism_tenant_quotas_owner_kind_idx
  ON prism_tenant_quotas (tenant_id, account_id, user_id, resource_kind);
`;

/** Plan 269 Task 2: nullable trace ids on all four ledger tables, and the per-tenant run lookup index. */
export const MIGRATION_019_RUN_TRACE_ID = `
ALTER TABLE prism_runs ADD COLUMN trace_id TEXT;
ALTER TABLE prism_agent_events ADD COLUMN trace_id TEXT;
ALTER TABLE prism_tool_calls ADD COLUMN trace_id TEXT;
ALTER TABLE prism_usage ADD COLUMN trace_id TEXT;
CREATE INDEX IF NOT EXISTS prism_runs_tenant_trace_idx
  ON prism_runs (tenant_id, trace_id);
`;

/** Reverses migration 019: drops the trace columns and index, and the 019 history row, so a schema-18 store opens. */
export const ROLLBACK_019_RUN_TRACE_ID = `
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS prism_runs_tenant_trace_idx;
ALTER TABLE prism_runs DROP COLUMN trace_id;
ALTER TABLE prism_agent_events DROP COLUMN trace_id;
ALTER TABLE prism_tool_calls DROP COLUMN trace_id;
ALTER TABLE prism_usage DROP COLUMN trace_id;
DELETE FROM prism_migrations WHERE name = '019_run_trace_id';
COMMIT;
`;

/**
 * Plan 269 Task 5: a nullable marker on prism_sessions set while the session's branch tip is a
 * suspended_run (package_state aside), cleared by any later non-package_state entry. Existing rows are
 * backfilled from each session's latest non-package_state entry in append (rowid) order.
 */
export const MIGRATION_020_SESSION_SUSPENDED_MARKER = `
ALTER TABLE prism_sessions ADD COLUMN suspended_at TEXT;
UPDATE prism_sessions
SET suspended_at = (
  SELECT e.timestamp FROM prism_session_entries e
  WHERE e.session_id = prism_sessions.id AND e.kind <> 'package_state'
  ORDER BY e.rowid DESC LIMIT 1
)
WHERE (
  SELECT e.kind FROM prism_session_entries e
  WHERE e.session_id = prism_sessions.id AND e.kind <> 'package_state'
  ORDER BY e.rowid DESC LIMIT 1
) = 'suspended_run';
CREATE INDEX IF NOT EXISTS prism_sessions_suspended_updated_idx
  ON prism_sessions (tenant_id, account_id, user_id, updated_at, id)
  WHERE suspended_at IS NOT NULL;
`;

/** Reverses migration 020: drops the marker and its index, and the 020 history row, so a schema-19 store opens. */
export const ROLLBACK_020_SESSION_SUSPENDED_MARKER = `
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS prism_sessions_suspended_updated_idx;
ALTER TABLE prism_sessions DROP COLUMN suspended_at;
DELETE FROM prism_migrations WHERE name = '020_session_suspended_marker';
COMMIT;
`;

/**
 * Plan 272 Task 4: the chained policy ledger. `record` holds the exact canonical JSON of the chained record; the other
 * columns only filter. `UNIQUE (tenant_id, sequence)` stops two writers from forking a tenant's chain.
 */
export const MIGRATION_021_POLICY_DECISIONS = `
CREATE TABLE IF NOT EXISTS prism_policy_decisions (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  user_id TEXT,
  sequence INTEGER NOT NULL,
  digest TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  outcome TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record TEXT NOT NULL,
  UNIQUE (tenant_id, sequence)
);
CREATE INDEX IF NOT EXISTS prism_policy_decisions_tenant_created_idx
  ON prism_policy_decisions (tenant_id, created_at, id);
`;

/**
 * Reverses migration 021, so a schema-20 store opens the file. **It deletes every audit record in
 * `prism_policy_decisions`: export the ledger first.** Run it as is: it is one transaction.
 */
export const ROLLBACK_021_POLICY_DECISIONS = `
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS prism_policy_decisions;
DELETE FROM prism_migrations WHERE name = '021_policy_decisions';
COMMIT;
`;

/**
 * Plan 272 Tasks 6–7: an optional end for a legal hold, the index a retention sweep reads a policy's sessions by, and
 * the index a hold on a run finds entries by. The step also rewrites old `prism_sessions.expires_at` values
 * (`applyMigration022` in `migrations.ts`).
 */
export const MIGRATION_022_LEGAL_HOLD_EXPIRY = `
ALTER TABLE prism_legal_holds ADD COLUMN expires_at TEXT;
CREATE INDEX IF NOT EXISTS prism_sessions_retention_policy_idx
  ON prism_sessions (retention_policy_id, updated_at, id)
  WHERE retention_policy_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS prism_session_entries_run_idx
  ON prism_session_entries (run_id)
  WHERE run_id IS NOT NULL;
`;

/** Reverses migration 022, so a schema-21 store opens the file. Every hold then has no end date, also an expired one. */
export const ROLLBACK_022_LEGAL_HOLD_EXPIRY = `
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS prism_sessions_retention_policy_idx;
DROP INDEX IF EXISTS prism_session_entries_run_idx;
ALTER TABLE prism_legal_holds DROP COLUMN expires_at;
DELETE FROM prism_migrations WHERE name = '022_legal_hold_expiry';
COMMIT;
`;

/** Brings back the keys a 023 rollback kept. The step runs it only when the backup exists and the live table does not. */
export const MIGRATION_023_RESTORE_DATA_KEYS = "ALTER TABLE prism_data_keys_backup RENAME TO prism_data_keys";

/** Plan 272 Task 10: per-tenant data keys, wrapped by the host's KMS. The unique index allows one active key per tenant. */
export const MIGRATION_023_DATA_KEYS = `
CREATE TABLE IF NOT EXISTS prism_data_keys (
  key_id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  wrapped_dek TEXT,
  created_at TEXT NOT NULL,
  retired_at TEXT,
  destroyed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS prism_data_keys_active_tenant_uidx
  ON prism_data_keys (COALESCE(tenant_id, ''))
  WHERE retired_at IS NULL AND destroyed_at IS NULL;
`;

/**
 * Reverses migration 023, so a schema-22 store opens the file. The keys are renamed to `prism_data_keys_backup`, never
 * dropped: without them no encrypted value can be read again. Re-applying 023 renames the table back.
 */
export const ROLLBACK_023_DATA_KEYS = `
BEGIN IMMEDIATE;
ALTER TABLE prism_data_keys RENAME TO prism_data_keys_backup;
DELETE FROM prism_migrations WHERE name = '023_data_keys';
COMMIT;
`;

/**
 * Plan 272 Task 16: `position` orders events across runs (`sequence` restarts in each run). It comes from a persisted
 * one-row counter and not from `rowid`, because SQLite gives a deleted row's `rowid` to a later row. The trigger
 * numbers an event of an older store that still has the file open: a tail skips an event without a position.
 */
export const MIGRATION_024_EVENT_POSITION = `
ALTER TABLE prism_agent_events ADD COLUMN position INTEGER;
UPDATE prism_agent_events SET position = ordered.n
  FROM (
    SELECT id AS event_id,
      row_number() OVER (ORDER BY timestamp, session_id, COALESCE(run_id, ''), sequence, id) AS n
    FROM prism_agent_events
  ) AS ordered
  WHERE prism_agent_events.id = ordered.event_id;
CREATE TABLE IF NOT EXISTS prism_agent_event_position (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  last_position INTEGER NOT NULL
);
INSERT INTO prism_agent_event_position (id, last_position)
  SELECT 1, COALESCE(MAX(position), 0) FROM prism_agent_events;
CREATE INDEX IF NOT EXISTS prism_agent_events_tenant_position_idx
  ON prism_agent_events (tenant_id, position)
  WHERE redacted = 1;
CREATE TRIGGER IF NOT EXISTS prism_agent_events_position_ai
AFTER INSERT ON prism_agent_events WHEN NEW.position IS NULL
BEGIN
  UPDATE prism_agent_event_position SET last_position = last_position + 1 WHERE id = 1;
  SELECT RAISE(ABORT, 'prism_agent_event_position has no counter row')
    WHERE NOT EXISTS (SELECT 1 FROM prism_agent_event_position WHERE id = 1);
  UPDATE prism_agent_events
    SET position = (SELECT last_position FROM prism_agent_event_position WHERE id = 1)
    WHERE rowid = NEW.rowid;
END;
`;

/**
 * Reverses migration 024, so a schema-23 store opens the file. Re-applying 024 numbers the events again, so a tail
 * cursor saved before the rollback is no longer valid.
 */
export const ROLLBACK_024_EVENT_POSITION = `
BEGIN IMMEDIATE;
DROP TRIGGER IF EXISTS prism_agent_events_position_ai;
DROP INDEX IF EXISTS prism_agent_events_tenant_position_idx;
ALTER TABLE prism_agent_events DROP COLUMN position;
DROP TABLE IF EXISTS prism_agent_event_position;
DELETE FROM prism_migrations WHERE name = '024_event_position';
COMMIT;
`;

/** The full results of tool calls, one row each. They belong to a session and are deleted with it. */
export const MIGRATION_025_TOOL_RESULTS = `
CREATE TABLE IF NOT EXISTS prism_tool_results (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES prism_sessions(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, ref)
);
`;

/** Reverses migration 025, so a schema-24 store opens the file. It deletes every stored tool result. */
export const ROLLBACK_025_TOOL_RESULTS = `
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS prism_tool_results;
DELETE FROM prism_migrations WHERE name = '025_tool_results';
COMMIT;
`;

export const ADAPTER_TABLE_NAMES = [
  "prism_sessions",
  "prism_session_entries",
  "prism_session_append_idempotency",
  "prism_runs",
  "prism_agent_events",
  "prism_agent_event_streams",
  "prism_tool_calls",
  "prism_usage",
  "prism_run_feedback",
  "prism_evaluations",
  "prism_experiment_reports",
  "prism_retention_policies",
  "prism_legal_holds",
  "prism_tenant_quotas",
  "prism_leases",
  "prism_checkpoints",
  "prism_policy_decisions",
  "prism_data_keys",
  "prism_tool_results",
  "prism_migrations",
] as const;

export const ADAPTER_INDEX_NAMES = [
  "prism_sessions_tenant_created_idx",
  "prism_sessions_owner_updated_idx",
  "prism_sessions_suspended_updated_idx",
  "prism_sessions_retention_policy_idx",
  "prism_sessions_expires_idx",
  "prism_sessions_link_parent_idx",
  "prism_sessions_link_agent_idx",
  "prism_sessions_link_workflow_idx",
  "prism_sessions_link_delegation_idx",
  "prism_sessions_link_actor_idx",
  "prism_session_entries_session_parent_idx",
  "prism_session_entries_session_kind_ts_idx",
  "prism_session_entries_session_run_ts_idx",
  "prism_session_entries_run_idx",
  "prism_session_entries_session_ts_id_idx",
  "prism_session_entries_session_id_idx",
  "prism_session_entries_linear_parent_unique",
  "prism_session_append_idempotency_unique",
  "prism_runs_session_started_idx",
  "prism_runs_branch_started_idx",
  "prism_runs_tenant_idempotency_unique",
  "prism_runs_tenant_trace_idx",
  "prism_agent_events_run_sequence_idx",
  "prism_agent_events_session_ts_id_idx",
  "prism_agent_events_owner_timestamp_sequence_idx",
  "prism_agent_events_tenant_position_idx",
  "prism_tool_calls_session_name_started_idx",
  "prism_tool_calls_run_started_idx",
  "prism_usage_run_recorded_idx",
  "prism_usage_session_recorded_idx",
  "prism_usage_session_scope_recorded_idx",
  "prism_run_feedback_owner_created_idx",
  "prism_evaluations_owner_created_idx",
  "prism_evaluations_run_created_idx",
  "prism_evaluations_experiment_created_idx",
  "prism_evaluations_dataset_created_idx",
  "prism_evaluations_session_created_idx",
  "prism_evaluations_scorer_created_idx",
  "prism_experiment_reports_owner_created_idx",
  "prism_experiment_reports_dataset_created_idx",

  "prism_run_feedback_run_created_idx",
  "prism_run_feedback_trace_created_idx",
  "prism_legal_holds_owner_resource_idx",
  "prism_legal_holds_resource_idx",
  "prism_legal_holds_created_id_idx",
  "prism_tenant_quotas_owner_kind_idx",
  "prism_leases_expiry_idx",
  "prism_checkpoints_list_idx",
  "prism_policy_decisions_tenant_created_idx",
  "prism_migrations_name_version_idx",
] as const;

export const MIGRATION_011_EVALUATIONS = `
CREATE TABLE IF NOT EXISTS prism_evaluations (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT, account_id TEXT, user_id TEXT,
  scorer_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  experiment_id TEXT,
  dataset_id TEXT,
  item_id TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prism_evaluations_owner_created_idx ON prism_evaluations (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_run_created_idx ON prism_evaluations (run_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_experiment_created_idx ON prism_evaluations (experiment_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_dataset_created_idx ON prism_evaluations (dataset_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_session_created_idx ON prism_evaluations (session_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_scorer_created_idx ON prism_evaluations (scorer_id, created_at, id);
CREATE TABLE IF NOT EXISTS prism_experiment_reports (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT, account_id TEXT, user_id TEXT,
  dataset_id TEXT NOT NULL,
  dataset_version TEXT,
  dataset_content_hash TEXT,
  created_at TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prism_experiment_reports_owner_created_idx ON prism_experiment_reports (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_experiment_reports_dataset_created_idx ON prism_experiment_reports (dataset_id, created_at, id);
`;
