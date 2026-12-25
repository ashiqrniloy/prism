import type { Database } from "bun:sqlite";
import { type AgentEventRecord, type RunRecord, type ToolCallRecord, type UsageRecord } from "@arnilo/prism";
import {
  type AgentEventRow,
  type ContentCodec,
  canonicalSessionTimestamp,
  encodeRow,
  PersistenceEncryptionError,
  plainRow,
  type RunRow,
  type ToolCallRow,
} from "@arnilo/prism-extensions/store-codecs";
import type { SqlitePersistence } from "./persistence.js";
import { SQLITE_ENSURE_SESSION_SQL, type SqliteStoreContext, sqliteRows } from "./store-context.js";

const { agentEventRecordToRow, runRecordToRow, toolCallRecordToRow, usageRecordToRow } = sqliteRows;

/** The run ledger: runs, events, tool calls and usage. Each write also records the session's last activity. */
export type SqliteLedger = Pick<SqlitePersistence, "appendRun" | "appendEvent" | "appendToolCall" | "appendUsage">;

/** The caller named a sequence that is not the next one of the run; the transaction was rolled back. */
export class SqliteEventSequenceError extends Error {}

/**
 * The one append of an event, for the run ledger and the event source. It answers the event's sequence; with a codec, a
 * promise of it, because the row is encrypted before the transaction starts.
 */
export function createSqliteEventAppend(
  db: Database,
  codec: ContentCodec | undefined,
): (record: AgentEventRecord, expected?: number) => number | Promise<number> {
  const insert = createSqliteEventInsert(db);
  return (record, expected) => {
    const row = agentEventRecordToRow(record, 0);
    return codec ? encodeRow(codec, "prism_agent_events", row).then((encoded) => insert(encoded, expected)) : insert(row, expected);
  };
}

/**
 * The session's activity, the run's next sequence, the next position and the row, in one immediate transaction. The
 * `sequence` in `row` is not used.
 */
function createSqliteEventInsert(db: Database): (row: AgentEventRow<number>, expected?: number) => number {
  const ensureSession = db.prepare(SQLITE_ENSURE_SESSION_SQL);
  const nextEventSequence = db.prepare(
    `INSERT INTO prism_agent_event_streams (session_id, run_id, next_sequence, updated_at)
     VALUES (?, ?, 2, ?)
     ON CONFLICT(session_id, run_id) DO UPDATE SET
       next_sequence = prism_agent_event_streams.next_sequence + 1,
       updated_at = excluded.updated_at
     RETURNING next_sequence - 1 AS sequence`,
  );
  // One counter for the whole file: `position` orders events across runs. The bump and the insert share a transaction.
  const nextEventPosition = db.prepare(
    "UPDATE prism_agent_event_position SET last_position = last_position + 1 WHERE id = 1 RETURNING last_position AS position",
  );
  const insertEvent = db.prepare(
    `INSERT INTO prism_agent_events (
      id, session_id, run_id, trace_id, entry_id, sequence, type, timestamp, event,
      redacted, tenant_id, account_id, user_id, metadata, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insert = db.transaction((row: AgentEventRow<number>, expected?: number): number => {
    const timestamp = canonicalSessionTimestamp(row.timestamp);
    ensureSession.run(row.session_id, timestamp, timestamp);
    const sequence = Number(
      (nextEventSequence.get(row.session_id, row.run_id ?? "", row.timestamp) as { sequence: number } | undefined)?.sequence ?? 1,
    );
    if (expected !== undefined && sequence !== expected) throw new SqliteEventSequenceError();
    // A tail never returns an event without a position, so a missing counter row fails the append.
    const next = nextEventPosition.get() as { position: number } | null;
    if (!next) throw new Error("prism_agent_event_position has no counter row");
    insertEvent.run(
      row.id,
      row.session_id,
      row.run_id,
      row.trace_id,
      row.entry_id,
      sequence,
      row.type,
      row.timestamp,
      row.event,
      row.redacted,
      row.tenant_id,
      row.account_id,
      row.user_id,
      row.metadata,
      next.position,
    );
    return sequence;
  });
  return insert.immediate;
}

export function createSqliteLedger(ctx: SqliteStoreContext): SqliteLedger {
  const { db, codec } = ctx;
  const ensureSession = db.prepare(SQLITE_ENSURE_SESSION_SQL);
  const upsertRun = db.prepare(
    `INSERT INTO prism_runs (
      id, session_id, trace_id, branch_id, agent_definition_id, agent_definition_version,
      status, started_at, finished_at, model, provider, idempotency_key,
      abort_reason, error, tenant_id, account_id, user_id, metadata, prompt_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      finished_at = excluded.finished_at,
      started_at = CASE WHEN prism_runs.started_at IS NOT NULL AND prism_runs.started_at != '' THEN prism_runs.started_at ELSE excluded.started_at END,
      model = excluded.model,
      provider = excluded.provider,
      abort_reason = excluded.abort_reason,
      error = excluded.error,
      metadata = excluded.metadata,
      prompt_version = excluded.prompt_version,
      trace_id = COALESCE(excluded.trace_id, prism_runs.trace_id)
    ${codec ? "WHERE prism_runs.tenant_id IS excluded.tenant_id" : ""}`,
  );
  const appendEventRecord = createSqliteEventAppend(db, codec);
  const insertToolCall = db.prepare(
    `INSERT INTO prism_tool_calls (
      id, session_id, run_id, trace_id, entry_id, tool_call_id, name, arguments, result,
      status, reason, progress, progress_metadata, progress_at, started_at,
      finished_at, redacted, tenant_id, account_id, user_id, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertUsage = db.prepare(
    `INSERT INTO prism_usage (
      id, session_id, run_id, trace_id, entry_id, scope, turn, attempt, usage, recorded_at,
      tenant_id, account_id, user_id, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  /** The session row for a write, with its last activity. */
  function touchSession(sessionId: string, at: string): void {
    const timestamp = canonicalSessionTimestamp(at);
    ensureSession.run(sessionId, timestamp, timestamp);
  }

  function writeRun(row: RunRow): void {
    touchSession(row.session_id, row.started_at);
    const { changes } = upsertRun.run(
      row.id,
      row.session_id,
      row.trace_id,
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
    // The row keeps its first tenant, so content encrypted for another one could never be read.
    if (codec && changes === 0)
      throw new PersistenceEncryptionError(`run ${row.id} belongs to another tenant`, "ERR_PRISM_PERSISTENCE_TENANT");
  }

  function writeToolCall(row: ToolCallRow<number>): void {
    touchSession(row.session_id, row.started_at);
    insertToolCall.run(
      row.id,
      row.session_id,
      row.run_id,
      row.trace_id,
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
  }

  // Each write is synchronous without a codec. With one it answers a promise: the row is encrypted first.
  return {
    appendRun(record: RunRecord): void | Promise<void> {
      const row = runRecordToRow(record);
      return codec ? encodeRow(codec, "prism_runs", row).then(writeRun) : writeRun(plainRow("prism_runs", row));
    },

    appendEvent(record: AgentEventRecord): void | Promise<void> {
      const appended = appendEventRecord(record);
      return typeof appended === "number" ? undefined : appended.then(() => undefined);
    },

    appendToolCall(record: ToolCallRecord): void | Promise<void> {
      const row = toolCallRecordToRow(record);
      return codec ? encodeRow(codec, "prism_tool_calls", row).then(writeToolCall) : writeToolCall(row);
    },

    appendUsage(record: UsageRecord): void {
      touchSession(record.sessionId, record.recordedAt);
      const row = usageRecordToRow(record);
      insertUsage.run(
        row.id,
        row.session_id,
        row.run_id,
        row.trace_id,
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
