import { type AgentEventRecord, type RunRecord, type ToolCallRecord, type UsageRecord } from "@arnilo/prism";
import { canonicalSessionTimestamp, encodeRow, PersistenceEncryptionError, plainRow } from "@arnilo/prism-extensions/store-codecs";
import { transactionScope } from "./driver.js";
import { type ClosablePostgresAgentEventSource, sessionActivityCte } from "./event-source.js";
import type { PostgresPersistence } from "./persistence.js";
import { type PostgresStoreContext, postgresRows } from "./store-context.js";

const { runRecordToRow, toolCallRecordToRow, usageRecordToRow } = postgresRows;

/** The run ledger: runs, tool calls and usage are one statement each that also records the session's last activity. */
export type PostgresLedger = Pick<PostgresPersistence, "appendRun" | "appendEvent" | "appendToolCall" | "appendUsage">;

export function createPostgresLedger(ctx: PostgresStoreContext, eventSource: ClosablePostgresAgentEventSource): PostgresLedger {
  const { pool, tables, codec } = ctx;
  const scope = transactionScope(pool);
  const sessions = tables.sessions;
  const runs = tables.runs;
  const toolCalls = tables.toolCalls;
  const usage = tables.usage;
  const appendRunStatement = `${sessionActivityCte(sessions, 20, scope && [15, 16, 17])}
  INSERT INTO ${runs} (
    id, session_id, trace_id, branch_id, agent_definition_id, agent_definition_version,
    status, started_at, finished_at, model, provider, idempotency_key,
    abort_reason, error, tenant_id, account_id, user_id, metadata, prompt_version
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
  ON CONFLICT(id) DO UPDATE SET
    status = EXCLUDED.status,
    finished_at = EXCLUDED.finished_at,
    started_at = CASE
      WHEN ${runs}.started_at IS NOT NULL AND ${runs}.started_at != '' THEN ${runs}.started_at
      ELSE EXCLUDED.started_at
    END,
    model = EXCLUDED.model,
    provider = EXCLUDED.provider,
    abort_reason = EXCLUDED.abort_reason,
    error = EXCLUDED.error,
    metadata = EXCLUDED.metadata,
    prompt_version = EXCLUDED.prompt_version,
    trace_id = COALESCE(EXCLUDED.trace_id, ${runs}.trace_id)
  ${codec ? `WHERE ${runs}.tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id` : ""}`;
  const appendToolCallStatement = `${sessionActivityCte(sessions, 22, scope && [18, 19, 20])}
  INSERT INTO ${toolCalls} (
    id, session_id, run_id, trace_id, entry_id, tool_call_id, name, arguments, result,
    status, reason, progress, progress_metadata, progress_at, started_at,
    finished_at, redacted, tenant_id, account_id, user_id, metadata
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`;
  const appendUsageStatement = `${sessionActivityCte(sessions, 15, scope && [11, 12, 13])}
  INSERT INTO ${usage} (
    id, session_id, run_id, trace_id, entry_id, scope, turn, attempt, usage, recorded_at,
    tenant_id, account_id, user_id, metadata
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;

  return {
    async appendRun(record: RunRecord): Promise<void> {
      const plain = runRecordToRow(record);
      const row = codec ? await encodeRow(codec, "prism_runs", plain) : plainRow("prism_runs", plain);
      const { rowCount } = await pool.query(appendRunStatement, [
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
        canonicalSessionTimestamp(record.startedAt),
      ]);
      // The row keeps its first tenant, so content encrypted for another one could never be read.
      if (codec && rowCount === 0) {
        throw new PersistenceEncryptionError(`run ${row.id} belongs to another tenant`, "ERR_PRISM_PERSISTENCE_TENANT");
      }
    },

    async appendEvent(record: AgentEventRecord): Promise<void> {
      await eventSource.appendLedger(record);
    },

    async appendToolCall(record: ToolCallRecord): Promise<void> {
      const plain = toolCallRecordToRow(record);
      const row = codec ? await encodeRow(codec, "prism_tool_calls", plain) : plain;
      await pool.query(appendToolCallStatement, [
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
        canonicalSessionTimestamp(record.startedAt),
      ]);
    },

    async appendUsage(record: UsageRecord): Promise<void> {
      const row = usageRecordToRow(record);
      await pool.query(appendUsageStatement, [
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
        canonicalSessionTimestamp(record.recordedAt),
      ]);
    },
  };
}
