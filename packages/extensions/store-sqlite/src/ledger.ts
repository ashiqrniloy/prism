import { type AgentEventRecord, type RunRecord, type ToolCallRecord, type UsageRecord } from "@arnilo/prism";
import { canonicalSessionTimestamp } from "@arnilo/prism-extensions/store-codecs";
import type { SqlitePersistence } from "./persistence.js";
import { SQLITE_ENSURE_SESSION_SQL, type SqliteStoreContext, sqliteRows } from "./store-context.js";

const { agentEventRecordToRow, runRecordToRow, toolCallRecordToRow, usageRecordToRow } = sqliteRows;

/** The run ledger: runs, events, tool calls and usage. Each write also records the session's last activity. */
export type SqliteLedger = Pick<SqlitePersistence, "appendRun" | "appendEvent" | "appendToolCall" | "appendUsage">;

export function createSqliteLedger(ctx: SqliteStoreContext): SqliteLedger {
  const { db } = ctx;
  const ensureSession = db.prepare(SQLITE_ENSURE_SESSION_SQL);
  const upsertRun = db.prepare(
    `INSERT INTO prism_runs (
      id, session_id, branch_id, agent_definition_id, agent_definition_version,
      status, started_at, finished_at, model, provider, idempotency_key,
      abort_reason, error, tenant_id, account_id, user_id, metadata, prompt_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      finished_at = excluded.finished_at,
      started_at = CASE WHEN prism_runs.started_at IS NOT NULL AND prism_runs.started_at != '' THEN prism_runs.started_at ELSE excluded.started_at END,
      model = excluded.model,
      provider = excluded.provider,
      abort_reason = excluded.abort_reason,
      error = excluded.error,
      metadata = excluded.metadata,
      prompt_version = excluded.prompt_version`,
  );
  const nextEventSequence = db.prepare(
    `INSERT INTO prism_agent_event_streams (session_id, run_id, next_sequence, updated_at)
     VALUES (?, ?, 2, ?)
     ON CONFLICT(session_id, run_id) DO UPDATE SET
       next_sequence = prism_agent_event_streams.next_sequence + 1,
       updated_at = excluded.updated_at
     RETURNING next_sequence - 1 AS sequence`,
  );
  const insertEvent = db.prepare(
    `INSERT INTO prism_agent_events (
      id, session_id, run_id, entry_id, sequence, type, timestamp, event,
      redacted, tenant_id, account_id, user_id, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const appendEventRecord = db.transaction((record: AgentEventRecord) => {
    const timestamp = canonicalSessionTimestamp(record.timestamp);
    ensureSession.run(record.sessionId, timestamp, timestamp);
    const sequence = Number(
      (nextEventSequence.get(record.sessionId, record.runId ?? "", record.timestamp) as { sequence: number } | undefined)?.sequence ?? 1,
    );
    const row = agentEventRecordToRow(record, sequence);
    insertEvent.run(
      row.id,
      row.session_id,
      row.run_id,
      row.entry_id,
      row.sequence,
      row.type,
      row.timestamp,
      row.event,
      row.redacted,
      row.tenant_id,
      row.account_id,
      row.user_id,
      row.metadata,
    );
  });
  const insertToolCall = db.prepare(
    `INSERT INTO prism_tool_calls (
      id, session_id, run_id, entry_id, tool_call_id, name, arguments, result,
      status, reason, progress, progress_metadata, progress_at, started_at,
      finished_at, redacted, tenant_id, account_id, user_id, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertUsage = db.prepare(
    `INSERT INTO prism_usage (
      id, session_id, run_id, entry_id, scope, turn, attempt, usage, recorded_at,
      tenant_id, account_id, user_id, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  return {
    appendRun(record: RunRecord): void {
      const timestamp = canonicalSessionTimestamp(record.startedAt);
      ensureSession.run(record.sessionId, timestamp, timestamp);
      const row = runRecordToRow(record);
      upsertRun.run(
        row.id,
        row.session_id,
        row.branch_id,
        row.agent_definition_id,
        row.agent_definition_version,
        row.status,
        row.started_at,
        row.finished_at,
        row.model,
        row.provider,
        row.idempotency_key,
        row.abort_reason,
        row.error,
        row.tenant_id,
        row.account_id,
        row.user_id,
        row.metadata,
        row.prompt_version,
      );
    },

    appendEvent(record: AgentEventRecord): void {
      appendEventRecord(record);
    },

    appendToolCall(record: ToolCallRecord): void {
      const timestamp = canonicalSessionTimestamp(record.startedAt);
      ensureSession.run(record.sessionId, timestamp, timestamp);
      const row = toolCallRecordToRow(record);
      insertToolCall.run(
        row.id,
        row.session_id,
        row.run_id,
        row.entry_id,
        row.tool_call_id,
        row.name,
        row.arguments,
        row.result,
        row.status,
        row.reason,
        row.progress,
        row.progress_metadata,
        row.progress_at,
        row.started_at,
        row.finished_at,
        row.redacted,
        row.tenant_id,
        row.account_id,
        row.user_id,
        row.metadata,
      );
    },

    appendUsage(record: UsageRecord): void {
      const timestamp = canonicalSessionTimestamp(record.recordedAt);
      ensureSession.run(record.sessionId, timestamp, timestamp);
      const row = usageRecordToRow(record);
      insertUsage.run(
        row.id,
        row.session_id,
        row.run_id,
        row.entry_id,
        row.scope,
        row.turn,
        row.attempt,
        row.usage,
        row.recorded_at,
        row.tenant_id,
        row.account_id,
        row.user_id,
        row.metadata,
      );
    },
  };
}
