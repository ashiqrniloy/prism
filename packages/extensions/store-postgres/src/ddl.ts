import { qualifyTable, quoteIdentifier } from "./identifiers.js";

/** Build PostgreSQL DDL for Plan 056 schema version 1. Values are always bound at runtime. */
export function buildMigration001Ddl(schema: string): string {
  const schemaQuoted = quoteIdentifier(schema);
  const t = (table: string) => qualifyTable(schema, table);

  return `
CREATE SCHEMA IF NOT EXISTS ${schemaQuoted};

CREATE TABLE IF NOT EXISTS ${t("prism_tenants")} (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS ${t("prism_accounts")} (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (tenant_id) REFERENCES ${t("prism_tenants")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_users")} (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS ${t("prism_agent_definitions")} (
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

CREATE TABLE IF NOT EXISTS ${t("prism_sessions")} (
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

CREATE TABLE IF NOT EXISTS ${t("prism_branches")} (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  name TEXT,
  root_entry_id TEXT,
  parent_branch_id TEXT,
  leaf_entry_id TEXT,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_session_entries")} (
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
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id),
  FOREIGN KEY (parent_id) REFERENCES ${t("prism_session_entries")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_session_append_idempotency")} (
  session_id TEXT NOT NULL,
  expected_parent_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  PRIMARY KEY (session_id, expected_parent_id, idempotency_key),
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_runs")} (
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
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS prism_runs_tenant_idempotency_unique
  ON ${t("prism_runs")} (tenant_id, idempotency_key)
  WHERE tenant_id IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${t("prism_agent_events")} (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  entry_id TEXT,
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  event TEXT NOT NULL,
  redacted BOOLEAN NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_tool_calls")} (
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
  redacted BOOLEAN NOT NULL,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_usage")} (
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
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);

CREATE TABLE IF NOT EXISTS ${t("prism_retention_policies")} (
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

CREATE TABLE IF NOT EXISTS ${t("prism_migrations")} (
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
  ON ${t("prism_sessions")} (tenant_id, account_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS prism_sessions_expires_idx ON ${t("prism_sessions")} (expires_at);
CREATE INDEX IF NOT EXISTS prism_branches_session_name_idx ON ${t("prism_branches")} (session_id, name);
CREATE INDEX IF NOT EXISTS prism_branches_leaf_idx ON ${t("prism_branches")} (leaf_entry_id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_parent_idx
  ON ${t("prism_session_entries")} (session_id, parent_id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_kind_ts_idx
  ON ${t("prism_session_entries")} (session_id, kind, timestamp);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_run_ts_idx
  ON ${t("prism_session_entries")} (session_id, run_id, timestamp);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_ts_id_idx
  ON ${t("prism_session_entries")} (session_id, timestamp, id);
CREATE INDEX IF NOT EXISTS prism_session_entries_session_id_idx
  ON ${t("prism_session_entries")} (session_id, id);
CREATE INDEX IF NOT EXISTS prism_session_append_idempotency_unique
  ON ${t("prism_session_append_idempotency")} (session_id, expected_parent_id, idempotency_key);
CREATE INDEX IF NOT EXISTS prism_runs_session_started_idx
  ON ${t("prism_runs")} (session_id, started_at, id);
CREATE INDEX IF NOT EXISTS prism_runs_branch_started_idx
  ON ${t("prism_runs")} (branch_id, started_at, id);
CREATE INDEX IF NOT EXISTS prism_agent_events_run_sequence_idx
  ON ${t("prism_agent_events")} (run_id, sequence);
CREATE INDEX IF NOT EXISTS prism_agent_events_session_ts_id_idx
  ON ${t("prism_agent_events")} (session_id, timestamp, id);
CREATE INDEX IF NOT EXISTS prism_tool_calls_session_name_started_idx
  ON ${t("prism_tool_calls")} (session_id, name, started_at);
CREATE INDEX IF NOT EXISTS prism_tool_calls_run_started_idx
  ON ${t("prism_tool_calls")} (run_id, started_at);
CREATE INDEX IF NOT EXISTS prism_usage_run_recorded_idx
  ON ${t("prism_usage")} (run_id, recorded_at, id);
CREATE INDEX IF NOT EXISTS prism_usage_session_recorded_idx
  ON ${t("prism_usage")} (session_id, recorded_at);
CREATE INDEX IF NOT EXISTS prism_agent_definitions_name_version_idx
  ON ${t("prism_agent_definitions")} (name, version);
CREATE INDEX IF NOT EXISTS prism_migrations_name_version_idx
  ON ${t("prism_migrations")} (name, version);
`;
}

export function buildMigration002Ddl(schema: string): string {
  const usage = qualifyTable(schema, "prism_usage");
  return `
ALTER TABLE ${usage} ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'run_total';
ALTER TABLE ${usage} ADD COLUMN IF NOT EXISTS turn INTEGER;
ALTER TABLE ${usage} ADD COLUMN IF NOT EXISTS attempt INTEGER;
CREATE INDEX IF NOT EXISTS prism_usage_session_scope_recorded_idx
  ON ${usage} (session_id, scope, recorded_at);
`;
}

export function buildMigration003Ddl(schema: string): string {
  const feedback = qualifyTable(schema, "prism_run_feedback");
  return `
CREATE TABLE IF NOT EXISTS ${feedback} (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trace_id TEXT,
  rating DOUBLE PRECISION,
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
  FOREIGN KEY (run_id) REFERENCES ${qualifyTable(schema, "prism_runs")}(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS prism_run_feedback_owner_created_idx
  ON ${feedback} (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_run_feedback_run_created_idx
  ON ${feedback} (run_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_run_feedback_trace_created_idx
  ON ${feedback} (trace_id, created_at, id);
`;
}

/** Adapter-local tsvector search table + session pagination index (schema v4). */
export function buildMigration004Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  const entries = qualifyTable(schema, "prism_session_entries");
  const search = qualifyTable(schema, "prism_session_search");
  return `
CREATE INDEX IF NOT EXISTS prism_sessions_updated_id_idx
  ON ${sessions} (updated_at, id);
CREATE TABLE IF NOT EXISTS ${search} (
  entry_id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  label TEXT,
  summary TEXT,
  body TEXT,
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(label, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(summary, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'C')
  ) STORED,
  FOREIGN KEY (session_id) REFERENCES ${sessions}(id),
  FOREIGN KEY (entry_id) REFERENCES ${entries}(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS prism_session_search_vector_idx
  ON ${search} USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS prism_session_search_session_idx
  ON ${search} (session_id);
INSERT INTO ${search} (entry_id, session_id, label, summary, body)
SELECT id, session_id, label, summary, message
FROM ${entries}
ON CONFLICT (entry_id) DO NOTHING;
`;
}

export function buildMigration006Ddl(schema: string): string {
  const events = qualifyTable(schema, "prism_agent_events");
  const streams = qualifyTable(schema, "prism_agent_event_streams");
  const index = qualifyTable(schema, "prism_agent_events_run_sequence_idx");
  return `
CREATE TABLE IF NOT EXISTS ${streams} (
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  next_sequence INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, run_id),
  FOREIGN KEY (session_id) REFERENCES ${qualifyTable(schema, "prism_sessions")}(id)
);
INSERT INTO ${streams} (session_id, run_id, next_sequence, updated_at)
SELECT session_id, COALESCE(run_id, ''), MAX(sequence) + 1, MAX(timestamp)
FROM ${events}
GROUP BY session_id, COALESCE(run_id, '')
ON CONFLICT (session_id, run_id) DO UPDATE SET
  next_sequence = GREATEST(${streams}.next_sequence, EXCLUDED.next_sequence),
  updated_at = GREATEST(${streams}.updated_at, EXCLUDED.updated_at);
DROP INDEX IF EXISTS ${index};
CREATE UNIQUE INDEX IF NOT EXISTS prism_agent_events_run_sequence_idx
  ON ${events} (run_id, sequence);
`;
}

export function buildMigration005Ddl(schema: string): string {
  const holds = qualifyTable(schema, "prism_legal_holds");
  const quotas = qualifyTable(schema, "prism_tenant_quotas");
  return `
CREATE TABLE IF NOT EXISTS ${holds} (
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
  ON ${holds} (tenant_id, account_id, user_id, resource_kind, resource_id);
CREATE INDEX IF NOT EXISTS prism_legal_holds_created_id_idx
  ON ${holds} (created_at, id);
CREATE TABLE IF NOT EXISTS ${quotas} (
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
  ON ${quotas} (tenant_id, account_id, user_id, resource_kind);
`;
}

/** Exact owner/time prefix keeps bounded durable-event retention cleanup indexed. */
export function buildMigration007Ddl(schema: string): string {
  const events = qualifyTable(schema, "prism_agent_events");
  return `
CREATE INDEX IF NOT EXISTS prism_agent_events_owner_timestamp_sequence_idx
  ON ${events} (tenant_id, account_id, user_id, timestamp, sequence, id)
  WHERE redacted = TRUE;
`;
}

/** Additive appendSession metadata CAS column; legacy rows backfill to 1 (0 is the create-only sentinel). */
export function buildMigration008Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  return `
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0;
UPDATE ${sessions} SET version = 1 WHERE version = 0;
`;
}

// Plan 042: nullable run provenance ref; legacy rows stay NULL and read as undefined.
export function buildMigration009Ddl(schema: string): string {
  const runs = qualifyTable(schema, "prism_runs");
  return `
ALTER TABLE ${runs} ADD COLUMN IF NOT EXISTS prompt_version TEXT;
`;
}

// Session links (K4): nullable columns mirror the session's links entry; legacy rows stay NULL and list with absent links.
export function buildMigration010Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  return `
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS workflow_run_id TEXT;
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS delegation_id TEXT;
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS actor_kind TEXT;
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS actor_agent TEXT;
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS actor_vendor TEXT;
CREATE INDEX IF NOT EXISTS prism_sessions_link_parent_idx ON ${sessions} (parent_session_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_agent_idx ON ${sessions} (agent_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_workflow_idx ON ${sessions} (workflow_run_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_delegation_idx ON ${sessions} (delegation_id, updated_at);
CREATE INDEX IF NOT EXISTS prism_sessions_link_actor_idx ON ${sessions} (actor_kind, actor_agent, updated_at);
`;
}

/** Plan 269 Task 2: nullable trace ids on all four ledger tables, and the per-tenant run lookup index. */
export function buildMigration019Ddl(schema: string): string {
  const runs = qualifyTable(schema, "prism_runs");
  const events = qualifyTable(schema, "prism_agent_events");
  const toolCalls = qualifyTable(schema, "prism_tool_calls");
  const usage = qualifyTable(schema, "prism_usage");
  return `
ALTER TABLE ${runs} ADD COLUMN IF NOT EXISTS trace_id TEXT;
ALTER TABLE ${events} ADD COLUMN IF NOT EXISTS trace_id TEXT;
ALTER TABLE ${toolCalls} ADD COLUMN IF NOT EXISTS trace_id TEXT;
ALTER TABLE ${usage} ADD COLUMN IF NOT EXISTS trace_id TEXT;
CREATE INDEX IF NOT EXISTS prism_runs_tenant_trace_idx
  ON ${runs} (tenant_id, trace_id);
`;
}

/** Reverses migration 019: drops the trace columns and index, and the 019 history row, so a schema-18 store opens. */
export function buildRollback019Ddl(schema: string): string {
  const runs = qualifyTable(schema, "prism_runs");
  const events = qualifyTable(schema, "prism_agent_events");
  const toolCalls = qualifyTable(schema, "prism_tool_calls");
  const usage = qualifyTable(schema, "prism_usage");
  return `BEGIN;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_runs_tenant_trace_idx;
ALTER TABLE ${runs} DROP COLUMN IF EXISTS trace_id;
ALTER TABLE ${events} DROP COLUMN IF EXISTS trace_id;
ALTER TABLE ${toolCalls} DROP COLUMN IF EXISTS trace_id;
ALTER TABLE ${usage} DROP COLUMN IF EXISTS trace_id;
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '019_run_trace_id';
COMMIT;
`;
}

/**
 * Plan 269 Task 5: a nullable suspended marker on prism_sessions, backfilled from each session's latest
 * non-package_state entry (in `seq` order), plus a partial owner-scoped listing index.
 */
export function buildMigration020Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  const entries = qualifyTable(schema, "prism_session_entries");
  return `
ALTER TABLE ${sessions} ADD COLUMN IF NOT EXISTS suspended_at TEXT;
WITH latest AS (
  SELECT DISTINCT ON (e.session_id) e.session_id, e.kind, e.timestamp
  FROM ${entries} e
  WHERE e.kind <> 'package_state'
  ORDER BY e.session_id, e.seq DESC
)
UPDATE ${sessions} s SET suspended_at = l.timestamp
FROM latest l
WHERE l.session_id = s.id AND l.kind = 'suspended_run';
CREATE INDEX IF NOT EXISTS prism_sessions_suspended_updated_idx
  ON ${sessions} (tenant_id, account_id, user_id, updated_at, id)
  WHERE suspended_at IS NOT NULL;
`;
}

/** Reverses migration 020: drops the marker and its index, and the 020 history row, so a schema-19 store opens. */
export function buildRollback020Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  return `BEGIN;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_sessions_suspended_updated_idx;
ALTER TABLE ${sessions} DROP COLUMN IF EXISTS suspended_at;
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '020_session_suspended_marker';
COMMIT;
`;
}

/**
 * Plan 272 Task 4: the chained policy ledger. `record` holds the exact canonical JSON of the chained record; the other
 * columns only filter. `UNIQUE (tenant_id, sequence)` stops two writers from forking a tenant's chain. `created_at` and
 * `id` compare byte by byte (`COLLATE "C"`), so a page has the same order in every database.
 */
export function buildMigration021Ddl(schema: string): string {
  const decisions = qualifyTable(schema, "prism_policy_decisions");
  return `
CREATE TABLE IF NOT EXISTS ${decisions} (
  id TEXT COLLATE "C" NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  user_id TEXT,
  sequence BIGINT NOT NULL,
  digest TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  outcome TEXT NOT NULL,
  created_at TEXT COLLATE "C" NOT NULL,
  record TEXT NOT NULL,
  UNIQUE (tenant_id, sequence)
);
CREATE INDEX IF NOT EXISTS prism_policy_decisions_tenant_created_idx
  ON ${decisions} (tenant_id, created_at, id);
`;
}

/**
 * Reverses migration 021, so a schema-20 store opens the schema. **It deletes every audit record in
 * `prism_policy_decisions`: export the ledger first.** The text is one transaction.
 */
export function buildRollback021Ddl(schema: string): string {
  return `BEGIN;
DROP TABLE IF EXISTS ${qualifyTable(schema, "prism_policy_decisions")};
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '021_policy_decisions';
COMMIT;
`;
}

/**
 * Plan 272 Tasks 6–7: an optional end for a legal hold, the index a retention sweep reads a policy's sessions by, and
 * the index a hold on a run finds entries by. The sweep compares `prism_sessions.expires_at` as text, so a value an
 * older store took in another form is rewritten. One that is no time, or is after the year 9999, becomes NULL: that
 * session does not expire.
 */
export function buildMigration022Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  return `
ALTER TABLE ${qualifyTable(schema, "prism_legal_holds")} ADD COLUMN IF NOT EXISTS expires_at TEXT;
CREATE INDEX IF NOT EXISTS prism_sessions_retention_policy_idx
  ON ${sessions} (retention_policy_id, updated_at, id)
  WHERE retention_policy_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS prism_session_entries_run_idx
  ON ${qualifyTable(schema, "prism_session_entries")} (run_id)
  WHERE run_id IS NOT NULL;
DO $$
DECLARE
  session RECORD;
  canonical TEXT;
  zone TEXT := current_setting('TimeZone');
BEGIN
  -- A time without a zone is UTC, whatever the database is set to.
  PERFORM set_config('TimeZone', 'UTC', true);
  FOR session IN
    SELECT id, expires_at FROM ${sessions}
    WHERE expires_at !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
  LOOP
    canonical := NULL;
    IF session.expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN
      BEGIN
        canonical := to_char(session.expires_at::timestamptz, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
      EXCEPTION WHEN data_exception THEN
        canonical := NULL;
      END;
    END IF;
    UPDATE ${sessions} SET expires_at = CASE WHEN length(canonical) = 24 THEN canonical END WHERE id = session.id;
  END LOOP;
  PERFORM set_config('TimeZone', zone, true);
END $$;
`;
}

/** Reverses migration 022, so a schema-21 store opens the schema. Every hold then has no end date, also an expired one. */
export function buildRollback022Ddl(schema: string): string {
  return `BEGIN;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_sessions_retention_policy_idx;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_session_entries_run_idx;
ALTER TABLE ${qualifyTable(schema, "prism_legal_holds")} DROP COLUMN IF EXISTS expires_at;
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '022_legal_hold_expiry';
COMMIT;
`;
}

/**
 * Plan 272 Task 10: per-tenant data keys, wrapped by the host's KMS. The unique index allows one active key per tenant.
 * Keys that a 023 rollback renamed to `prism_data_keys_backup` come back first.
 */
export function buildMigration023Ddl(schema: string): string {
  const keys = qualifyTable(schema, "prism_data_keys");
  const backup = qualifyTable(schema, "prism_data_keys_backup");
  return `
DO $$
BEGIN
  IF to_regclass('${keys}') IS NULL AND to_regclass('${backup}') IS NOT NULL THEN
    ALTER TABLE ${backup} RENAME TO prism_data_keys;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS ${keys} (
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
  ON ${keys} (COALESCE(tenant_id, ''))
  WHERE retired_at IS NULL AND destroyed_at IS NULL;
`;
}

/**
 * Reverses migration 023, so a schema-22 store opens the schema. The keys are renamed to `prism_data_keys_backup`, never
 * dropped: without them no encrypted value can be read again. Re-applying 023 renames the table back.
 */
export function buildRollback023Ddl(schema: string): string {
  return `BEGIN;
ALTER TABLE ${qualifyTable(schema, "prism_data_keys")} RENAME TO prism_data_keys_backup;
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '023_data_keys';
COMMIT;
`;
}

/**
 * Plan 272 Task 16: `position` orders events across runs (`sequence` restarts in each run). Existing rows are numbered
 * before the identity is attached, and it continues after the highest one. A re-run keeps an attached identity as is.
 */
export function buildMigration024Ddl(schema: string): string {
  const events = qualifyTable(schema, "prism_agent_events");
  return `
ALTER TABLE ${events} ADD COLUMN IF NOT EXISTS position BIGINT;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = '${events}'::regclass AND attname = 'position' AND attidentity <> ''
  ) THEN
    UPDATE ${events} AS target SET position = ordered.n
      FROM (
        SELECT ctid AS row_ctid, row_number() OVER (
          ORDER BY timestamp COLLATE "C", session_id COLLATE "C", COALESCE(run_id, '') COLLATE "C", sequence, id COLLATE "C"
        ) AS n FROM ${events}
      ) AS ordered
      WHERE target.ctid = ordered.row_ctid;
    ALTER TABLE ${events} ALTER COLUMN position SET NOT NULL;
    ALTER TABLE ${events} ALTER COLUMN position ADD GENERATED BY DEFAULT AS IDENTITY;
    PERFORM setval(pg_get_serial_sequence('${events}', 'position'), COALESCE((SELECT max(position) FROM ${events}), 0) + 1, false);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS prism_agent_events_tenant_position_idx
  ON ${events} (tenant_id, position)
  WHERE redacted = TRUE;
`;
}

/**
 * Reverses migration 024, so a schema-23 store opens the schema. Re-applying 024 numbers the events again, so a tail
 * cursor saved before the rollback is no longer valid.
 */
export function buildRollback024Ddl(schema: string): string {
  return `BEGIN;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_agent_events_tenant_position_idx;
ALTER TABLE ${qualifyTable(schema, "prism_agent_events")} DROP COLUMN IF EXISTS position;
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '024_event_position';
COMMIT;
`;
}

/** The full results of tool calls, one row each. They belong to a session and are deleted with it. */
export function buildMigration025Ddl(schema: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${qualifyTable(schema, "prism_tool_results")} (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ${qualifyTable(schema, "prism_sessions")}(id) ON DELETE CASCADE,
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
}

/** Reverses migration 025, so a schema-24 store opens the schema. It deletes every stored tool result. */
export function buildRollback025Ddl(schema: string): string {
  return `BEGIN;
DROP TABLE IF EXISTS ${qualifyTable(schema, "prism_tool_results")};
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '025_tool_results';
COMMIT;
`;
}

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

/**
 * Plan 230 Task 2. A constant default is a catalog-only change (no table rewrite); every existing row is 0,
 * so legacy sibling branches cannot violate the partial index, and only tip-checked appends write 1.
 */
export function buildMigration012Ddl(schema: string): string {
  const entries = qualifyTable(schema, "prism_session_entries");
  return `
ALTER TABLE ${entries} ADD COLUMN IF NOT EXISTS linear INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS prism_session_entries_linear_parent_unique
  ON ${entries} (session_id, parent_id) WHERE linear = 1;
`;
}

/**
 * Plan 230 Task 4. `seq` replaces `timestamp, ctid` ordering: `ctid` is a physical position that `VACUUM FULL`
 * and `CLUSTER` rewrite. Existing rows are numbered in today's `list()` order before the identity is attached,
 * and the identity continues after the highest backfilled value. A re-run keeps an attached identity as is.
 */
export function buildMigration013Ddl(schema: string): string {
  const entries = qualifyTable(schema, "prism_session_entries");
  return `
ALTER TABLE ${entries} ADD COLUMN IF NOT EXISTS seq BIGINT;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = '${entries}'::regclass AND attname = 'seq' AND attidentity <> ''
  ) THEN
    UPDATE ${entries} AS target SET seq = ordered.n
      FROM (SELECT ctid AS row_ctid, row_number() OVER (ORDER BY timestamp ASC, ctid ASC) AS n FROM ${entries}) AS ordered
      WHERE target.ctid = ordered.row_ctid;
    ALTER TABLE ${entries} ALTER COLUMN seq SET NOT NULL;
    ALTER TABLE ${entries} ALTER COLUMN seq ADD GENERATED BY DEFAULT AS IDENTITY;
    PERFORM setval(pg_get_serial_sequence('${entries}', 'seq'), COALESCE((SELECT max(seq) FROM ${entries}), 0) + 1, false);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS prism_session_entries_session_seq_idx ON ${entries} (session_id, seq);
`;
}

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
  "prism_session_entries_session_seq_idx",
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

/** Plan 241 Task 8: an owner-free hold lookup, so a delete sees a hold placed under any scope. */
export function buildMigration014Ddl(schema: string): string {
  return `
CREATE INDEX IF NOT EXISTS prism_legal_holds_resource_idx
  ON ${qualifyTable(schema, "prism_legal_holds")} (resource_kind, resource_id);
`;
}

const OWNER_COLUMNS = ["tenant_id", "account_id", "user_id"] as const;
const OWNER_KEYS = ["tenantId", "accountId", "userId"] as const;

/**
 * Plan 246 Task 2: the owner columns of a session with entries become the value every entry carries for that key
 * (a non-null pre-existing column counts as one more stamp), else NULL — the append-time rule of Task 1 applied to
 * all entries at once. A non-string stamp counts as missing. Entry-less rows are untouched. The previous values of
 * every row the backfill changes go to `prism_session_owner_backup` first; a re-run keeps the first backup.
 */
export function buildMigration015Ddl(schema: string): string {
  const sessions = qualifyTable(schema, "prism_sessions");
  const backup = qualifyTable(schema, "prism_session_owner_backup");
  const stamps = `(
  SELECT session_id,
    ${OWNER_COLUMNS.map(
      (column) => `CASE WHEN count(${column}) = count(*) AND min(${column}) = max(${column}) THEN min(${column}) END AS ${column}`,
    ).join(",\n    ")}
  FROM (
    SELECT session_id,
      ${OWNER_KEYS.map(
        (key, index) => `CASE WHEN jsonb_typeof(m -> '${key}') = 'string' THEN m ->> '${key}' END AS ${OWNER_COLUMNS[index]}`,
      ).join(",\n      ")}
    FROM (SELECT session_id, metadata::jsonb AS m FROM ${qualifyTable(schema, "prism_session_entries")}) AS e
  ) AS stamped
  GROUP BY session_id
)`;
  const next = (column: string) => `CASE WHEN s.${column} IS NULL OR s.${column} = o.${column} THEN o.${column} END`;
  const changed = OWNER_COLUMNS.map((column) => `(${next(column)}) IS DISTINCT FROM s.${column}`).join(" OR ");
  return `
CREATE TABLE IF NOT EXISTS ${backup} (
  session_id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  migrated_at TEXT NOT NULL
);
INSERT INTO ${backup} (session_id, tenant_id, account_id, user_id, migrated_at)
  SELECT s.id, s.tenant_id, s.account_id, s.user_id, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM ${sessions} AS s JOIN ${stamps} AS o ON o.session_id = s.id
  WHERE ${changed}
  ON CONFLICT (session_id) DO NOTHING;
UPDATE ${sessions} AS s SET
  ${OWNER_COLUMNS.map((column) => `${column} = ${next(column)}`).join(",\n  ")}
  FROM ${stamps} AS o
  WHERE o.session_id = s.id AND (${changed});
CREATE INDEX IF NOT EXISTS prism_sessions_owner_updated_idx
  ON ${sessions} (tenant_id, account_id, user_id, updated_at, id);
`;
}

/**
 * Reverses migration 015 exactly: restores the backed-up owner values, drops the index and the backup table, and
 * deletes the 015 history row, so a 0.14.x store (schema 14) opens the schema. The text is one transaction.
 */
export function buildRollback015Ddl(schema: string): string {
  const backup = qualifyTable(schema, "prism_session_owner_backup");
  return `
BEGIN;
UPDATE ${qualifyTable(schema, "prism_sessions")} AS s SET
  tenant_id = b.tenant_id,
  account_id = b.account_id,
  user_id = b.user_id
  FROM ${backup} AS b
  WHERE s.id = b.session_id;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_sessions_owner_updated_idx;
DROP TABLE IF EXISTS ${backup};
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '015_session_owner_columns';
COMMIT;
`;
}

/** Shared lease table DDL used by both migration 016 and standalone `createPostgresLeaseStore`. */
export function buildPostgresLeasesDdl(schema: string): string {
  const table = qualifyTable(schema, "prism_leases");
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  namespace TEXT NOT NULL, key TEXT NOT NULL, owner_id TEXT NOT NULL, token TEXT NOT NULL,
  fencing_token BIGINT NOT NULL, tenant_id TEXT, account_id TEXT, user_id TEXT,
  acquired_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS prism_leases_expiry_idx ON ${table} (namespace, expires_at);
`;
}

/** Shared checkpoint table DDL used by both migration 016 and standalone `createPostgresCheckpointStore`. */
export function buildPostgresCheckpointsDdl(schema: string): string {
  const table = qualifyTable(schema, "prism_checkpoints");
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  namespace TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL,
  fencing_token BIGINT, category TEXT, tenant_id TEXT, account_id TEXT, user_id TEXT,
  value JSONB NOT NULL, metadata JSONB, created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (namespace, key)
);
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS fencing_token BIGINT;
CREATE INDEX IF NOT EXISTS prism_checkpoints_list_idx ON ${table} (namespace, category, tenant_id, updated_at DESC, key);
`;
}

/**
 * Migration 016 (Phase 21 Part I Task 4): creates `prism_leases` and `prism_checkpoints` under the
 * migration advisory lock, deduplicates any coalesced-owner duplicate rows in `prism_tenant_quotas`
 * in a single scan (backing up every original row of every merged group to `prism_tenant_quota_backup`),
 * and creates `prism_tenant_quotas_owner_kind_uidx`.
 */
export function buildMigration016Ddl(schema: string): string {
  const quotas = qualifyTable(schema, "prism_tenant_quotas");
  const backup = qualifyTable(schema, "prism_tenant_quota_backup");
  return `${buildPostgresLeasesDdl(schema)}${buildPostgresCheckpointsDdl(schema)}
CREATE TABLE IF NOT EXISTS ${backup} (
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
WITH ranked AS (
  SELECT
    id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at,
    count(*) OVER (PARTITION BY COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind) AS group_size,
    row_number() OVER (PARTITION BY COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind ORDER BY updated_at COLLATE "C" ASC, id COLLATE "C" ASC) AS oldest_rank,
    first_value(limit_count) OVER (PARTITION BY COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind ORDER BY updated_at COLLATE "C" DESC, id COLLATE "C" DESC) AS latest_limit,
    max(used_count) OVER (PARTITION BY COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind) AS max_used,
    max(updated_at COLLATE "C") OVER (PARTITION BY COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind) AS latest_updated_at
  FROM ${quotas}
),
backed_up AS (
  INSERT INTO ${backup} (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at, migrated_at)
  SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at,
         to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM ranked
  WHERE group_size > 1
  ON CONFLICT (id) DO NOTHING
),
updated AS (
  UPDATE ${quotas} AS q
  SET used_count = r.max_used,
      limit_count = r.latest_limit,
      updated_at = r.latest_updated_at
  FROM ranked AS r
  WHERE q.id = r.id AND r.group_size > 1 AND r.oldest_rank = 1
)
DELETE FROM ${quotas}
WHERE id IN (SELECT id FROM ranked WHERE group_size > 1 AND oldest_rank > 1);
CREATE UNIQUE INDEX IF NOT EXISTS prism_tenant_quotas_owner_kind_uidx
  ON ${quotas} (COALESCE(tenant_id, ''), COALESCE(account_id, ''), COALESCE(user_id, ''), resource_kind);
`;
}

/**
 * Reverses migration 016 before serving quota writes on schema 16: drops the coalesced unique index,
 * restores every backed-up quota row (survivor counters and merged-away duplicates), drops the backup
 * table, and deletes the 016 history row. `prism_leases` and `prism_checkpoints` remain in place so
 * a 0.15.x store opens the schema.
 */
export function buildRollback016Ddl(schema: string): string {
  const quotas = qualifyTable(schema, "prism_tenant_quotas");
  const backup = qualifyTable(schema, "prism_tenant_quota_backup");
  return `
BEGIN;
DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.prism_tenant_quotas_owner_kind_uidx;
UPDATE ${quotas} AS q SET
  tenant_id = b.tenant_id,
  account_id = b.account_id,
  user_id = b.user_id,
  resource_kind = b.resource_kind,
  limit_count = b.limit_count,
  used_count = b.used_count,
  updated_at = b.updated_at
  FROM ${backup} AS b
  WHERE q.id = b.id;
INSERT INTO ${quotas} (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at)
  SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at
  FROM ${backup}
  ON CONFLICT (id) DO NOTHING;
DROP TABLE IF EXISTS ${backup};
DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '016_store_services';
COMMIT;
`;
}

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
 * Reverses migration 018 on PostgreSQL: the step changed no Postgres object (its rowid map is SQLite-only), so the
 * rollback deletes the 018 history row and a schema-17 store opens the schema.
 */
export function buildRollback018Ddl(schema: string): string {
  return `DELETE FROM ${qualifyTable(schema, "prism_migrations")} WHERE name = '018_session_search_rowid';`;
}

/**
 * Reverses migration 017: recreates the five never-written tables and their three indexes empty (in FK-safe
 * order: `prism_tenants` before `prism_accounts`) and removes the 017 history row so a schema-16 store can
 * reopen the schema.
 */
export function buildRollback017Ddl(schema: string): string {
  const t = (table: string) => qualifyTable(schema, table);
  return `
BEGIN;
CREATE TABLE IF NOT EXISTS ${t("prism_tenants")} (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);
CREATE TABLE IF NOT EXISTS ${t("prism_accounts")} (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (tenant_id) REFERENCES ${t("prism_tenants")}(id)
);
CREATE TABLE IF NOT EXISTS ${t("prism_users")} (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  metadata TEXT
);
CREATE TABLE IF NOT EXISTS ${t("prism_agent_definitions")} (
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
CREATE TABLE IF NOT EXISTS ${t("prism_branches")} (
  id TEXT NOT NULL PRIMARY KEY,
  session_id TEXT NOT NULL,
  name TEXT,
  root_entry_id TEXT,
  parent_branch_id TEXT,
  leaf_entry_id TEXT,
  created_at TEXT NOT NULL,
  metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES ${t("prism_sessions")}(id)
);
CREATE INDEX IF NOT EXISTS prism_branches_session_name_idx ON ${t("prism_branches")} (session_id, name);
CREATE INDEX IF NOT EXISTS prism_branches_leaf_idx ON ${t("prism_branches")} (leaf_entry_id);
CREATE INDEX IF NOT EXISTS prism_agent_definitions_name_version_idx
  ON ${t("prism_agent_definitions")} (name, version);
DELETE FROM ${t("prism_migrations")} WHERE name = '017_drop_unwritten_tables';
COMMIT;
`;
}

export function buildMigration011Ddl(schema: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${qualifyTable(schema, "prism_evaluations")} (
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
CREATE INDEX IF NOT EXISTS prism_evaluations_owner_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_run_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (run_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_experiment_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (experiment_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_dataset_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (dataset_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_session_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (session_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_evaluations_scorer_created_idx ON ${qualifyTable(schema, "prism_evaluations")} (scorer_id, created_at, id);
CREATE TABLE IF NOT EXISTS ${qualifyTable(schema, "prism_experiment_reports")} (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT, account_id TEXT, user_id TEXT,
  dataset_id TEXT NOT NULL,
  dataset_version TEXT,
  dataset_content_hash TEXT,
  created_at TEXT NOT NULL,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prism_experiment_reports_owner_created_idx ON ${qualifyTable(schema, "prism_experiment_reports")} (tenant_id, account_id, user_id, created_at, id);
CREATE INDEX IF NOT EXISTS prism_experiment_reports_dataset_created_idx ON ${qualifyTable(schema, "prism_experiment_reports")} (dataset_id, created_at, id);
`;
}
