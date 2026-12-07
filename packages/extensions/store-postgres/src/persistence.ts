import { createRequire } from "node:module";
import {
  type EvaluationQuery,
  type EvaluationStore,
  type ExperimentReportQuery,
  type ExperimentReportStore,
  type AgentDefinitionQuery,
  type AgentEventQuery,
  type AgentEventRecord,
  type AgentEventSource,
  assertSessionLinkFilter,
  assertSessionMetadataKey,
  type BranchQuery,
  type MigrationQuery,
  type OwnershipScope,
  type PersistencePage,
  type ProductionPersistenceStore,
  type RetentionPolicyQuery,
  type RunFeedbackQuery,
  type RunFeedbackStore,
  type RunLedger,
  type RunQuery,
  type RunRecord,
  type ResolvedSessionQueryLimits,
  resolveSessionListLimit,
  resolveSessionQueryLimits,
  resolveSessionSearchQuery,
  SESSION_METADATA_CONFLICT_CODE,
  SESSION_SEARCH_WORKSPACE_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  SessionAppendConflictError,
  type SessionAppendManyOptions,
  type SessionAppendOptions,
  type SessionBranchRead,
  type SessionEntry,
  type SessionEntryQuery,
  type SessionListQuery,
  SessionMetadataConflictError,
  type SessionQuery,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionStore,
  type SessionSummary,
  type ToolCallQuery,
  type ToolCallRecord,
  type UsageQuery,
  type UsageRecord,
  validateSessionAppendBatch,
} from "@arnilo/prism";
import {
  prepareEvaluationRecord,
  prepareExperimentReportRecord,
  EvaluationStoreError,
  canonicalSessionTimestamp,
  clipSearchSnippet,
  createSessionRowMappers,
  decodeBranchCursor,
  encodeBranchCursor,
  entrySearchFields,
  rowToRunFeedbackRecord as mapFeedbackRow,
  ownershipColumns,
  PersistenceLifecycleError,
  parseSessionMetadata,
  prepareRunFeedback,
  readBranchTail,
  RunFeedbackError,
  requireRunFeedbackOwnership,
  runFeedbackPageLimit,
  SESSION_ENTRIES_LINEAR_INDEX,
  SESSION_LINK_COLUMN_NAMES,
  type SessionEntryRow,
  safeSearchMetadata,
  sessionLinkColumns,
  sessionLinkFilterColumns,
  sessionLinkSummaryFields,
} from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { Pool, PoolConfig } from "pg";
import { createPostgresCheckpointStore } from "./checkpoints.js";
import { createPostgresAgentEventSource } from "./event-source.js";
import { qualifyTable } from "./identifiers.js";
import { createPostgresLeaseStore } from "./leases.js";
import { createPostgresPersistenceLifecycle } from "./lifecycle.js";
import { applyPostgresMigrations, assertPostgresSchemaReady, verifyMigrationIdempotency } from "./migrations.js";
import { deletePostgresSession, pushOwnerScopeFilters } from "./session-delete.js";

const require = createRequire(import.meta.url);

function getPgPoolConstructor(): new (config?: PoolConfig) => Pool {
  try {
    const mod = require("pg");
    return mod.Pool ?? (mod.default ? mod.default.Pool : undefined);
  } catch (error) {
    throw new Error(
      "@arnilo/prism-extensions/store-postgres: dependency 'pg' is not installed. " +
        "Install it (npm i pg) to use PostgreSQL persistence.",
      { cause: error },
    );
  }
}

const {
  decodeEntryCursor,
  encodeEntryCursor,
  parentKey,
  rowToAgentDefinitionRecord,
  rowToAgentEventRecord,
  rowToBranchRecord,
  rowToMigrationRecord,
  rowToRetentionPolicy,
  rowToRunRecord,
  rowToSessionEntry,
  rowToSessionRecord,
  rowToToolCallRecord,
  rowToUsageRecord,
  runRecordToRow,
  sessionEntryToRow,
  toolCallRecordToRow,
  usageRecordToRow,
} = createSessionRowMappers<boolean>({
  encode: (redacted) => redacted,
  decode: (redacted) => redacted,
});

import { DEFAULT_POOL_MAX, DEFAULT_SCHEMA, type PostgresPersistenceOptions } from "./types.js";

const DEFAULT_QUERY_LIMIT = 100;

export interface PostgresPersistence extends SessionStore, RunLedger, ProductionPersistenceStore {
  readonly name: "postgres";
  readonly checkpoints: CheckpointStore;
  readonly events: AgentEventSource;
  readonly leases: LeaseStore;
  readonly feedback: RunFeedbackStore;
  readonly evaluations: EvaluationStore;
  readonly experiments: ExperimentReportStore;
  readonly lifecycle: import("@arnilo/prism-extensions/store-codecs").PersistenceLifecycleStore;
  readonly metadata: Readonly<{
    readonly kind: "postgres";
    readonly multiProcess: true;
    readonly driver: "pg";
    readonly schema: string;
  }>;
  listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>>;
  deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean>;
  /**
   * Merges `patch` into the session record's `metadata`, bumping the record version. `onlyIfMissing`
   * keys must be absent for the update to apply (`undefined` when the guard fails), which is what the
   * kernel's title path uses to keep a user-set title.
   */
  mergeSessionMetadata(
    id: string,
    patch: Readonly<Record<string, unknown>>,
    options?: { readonly onlyIfMissing?: readonly string[] },
  ): Promise<{ readonly version: number } | undefined>;
  close(): Promise<void>;
}

/**
 * The owned pool's `error` listener: one `warn` with the error code and a message with the connection string and
 * password replaced. It does nothing else; `pg` removes the failed client and opens a new one on the next query.
 */
export function poolErrorLogger(
  options: Pick<PostgresPersistenceOptions, "connectionString" | "poolConfig" | "logger">,
): (error: Error) => void {
  const secrets: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) secrets.push(value);
  };
  add(options.connectionString);
  add(options.poolConfig?.password);
  if (options.connectionString) {
    try {
      const url = new URL(options.connectionString);
      add(url.password);
      add(decodeURIComponent(url.password));
    } catch {
      // Not a URL (key=value form): the whole string is still replaced.
    }
  }
  secrets.sort((a, b) => b.length - a.length);
  return function onPostgresPoolError(error: Error): void {
    let message = typeof error?.message === "string" ? error.message : String(error);
    for (const secret of secrets) message = message.split(secret).join("[redacted]");
    const code = (error as { code?: unknown } | undefined)?.code;
    options.logger?.warn("store-postgres: an idle pool connection failed; pg replaces it", {
      ...(typeof code === "string" ? { code } : {}),
      message,
    });
  };
}

export async function createPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new (getPgPoolConstructor())({
      connectionString: options.connectionString,
      max: options.poolMax ?? DEFAULT_POOL_MAX,
      ...options.poolConfig,
    });
  if (!options.pool && !options.connectionString) {
    throw new Error("PostgresPersistenceOptions requires pool or connectionString");
  }
  // An idle client that loses its backend emits `error` through the pool; with no listener the process crashes.
  // `pg` drops the dead client itself, so an owned pool only logs. A caller's pool is the caller's to handle.
  const onPoolError = ownsPool ? poolErrorLogger(options) : undefined;
  if (onPoolError) {
    pool.on("error", onPoolError);
  } else if (pool.listenerCount("error") === 0) {
    options.logger?.warn(
      "store-postgres: the caller-owned pool has no 'error' listener; an idle connection failure will crash the process",
      {},
    );
  }

  const schema = options.schema ?? DEFAULT_SCHEMA;
  const sessions = qualifyTable(schema, "prism_sessions");
  const entries = qualifyTable(schema, "prism_session_entries");
  const idempotency = qualifyTable(schema, "prism_session_append_idempotency");
  const runs = qualifyTable(schema, "prism_runs");
  const events = qualifyTable(schema, "prism_agent_events");
  const toolCalls = qualifyTable(schema, "prism_tool_calls");
  const usage = qualifyTable(schema, "prism_usage");
  const feedbackTable = qualifyTable(schema, "prism_run_feedback");
  const searchTable = qualifyTable(schema, "prism_session_search");
  const appendStatement = buildAppendStatement(sessions, entries, idempotency, searchTable);
  const appendManyStatement = buildAppendManyStatement(sessions, entries, searchTable);

  if (!options.skipMigrations) {
    await applyPostgresMigrations(pool, schema);
    await assertPostgresSchemaReady(pool, schema);
    await verifyMigrationIdempotency(pool, schema);
  }

  const eventSource = createPostgresAgentEventSource({
    pool,
    schema,
    limits: options.eventSource,
    cursorSecret: options.eventCursorSecret,
  });

  async function ensureSession(sessionId: string, timestamp: string): Promise<void> {
    const activityAt = canonicalSessionTimestamp(timestamp);
    await pool.query(
      `INSERT INTO ${sessions} (id, created_at, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT(id) DO UPDATE SET updated_at = EXCLUDED.updated_at
       WHERE EXCLUDED.updated_at::timestamptz > ${sessions}.updated_at::timestamptz`,
      [sessionId, activityAt, activityAt],
    );
  }

  const evaluations: EvaluationStore = {
    async append(input) {
      const record = prepareEvaluationRecord(input, { redactor: options.evaluationRedactor });
      await pool.query(
        `INSERT INTO ${qualifyTable(schema, "prism_evaluations")} (id, tenant_id, account_id, user_id, scorer_id, session_id, run_id, experiment_id, dataset_id, item_id, status, created_at, record) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          record.id,
          record.tenantId ?? null,
          record.accountId ?? null,
          record.userId ?? null,
          record.scorerId ?? null,
          record.sessionId ?? null,
          record.runId ?? null,
          record.experimentId ?? null,
          record.datasetId ?? null,
          record.itemId ?? null,
          record.status,
          new Date(record.createdAt).toISOString(),
          JSON.stringify(record),
        ],
      );
    },
    async query(query: EvaluationQuery = {}) {
      query.signal?.throwIfAborted();
      const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        (query.order !== undefined && query.order !== "asc" && query.order !== "desc")
      ) {
        throw new EvaluationStoreError("Invalid evaluation page limit or order");
      }
      const filters: string[] = [];
      const params: unknown[] = [];
      for (const [column, value] of [
        ["tenant_id", query.tenantId],
        ["account_id", query.accountId],
        ["user_id", query.userId],
      ] as const) {
        if (value === undefined) filters.push(`${column} IS NULL`);
        else {
          params.push(value);
          filters.push(`${column} = $${params.length}`);
        }
      }
      for (const [key, column] of [
        ["id", "id"],
        ["scorerId", "scorer_id"],
        ["sessionId", "session_id"],
        ["runId", "run_id"],
        ["experimentId", "experiment_id"],
        ["datasetId", "dataset_id"],
        ["itemId", "item_id"],
      ] as const) {
        if (query[key] !== undefined) {
          params.push(query[key]);
          filters.push(`${column} = $${params.length}`);
        }
      }
      if (query.status !== undefined) {
        const statuses = Array.isArray(query.status) ? query.status : [query.status];
        if (!statuses.length) filters.push("1 = 0");
        else {
          const placeholders = statuses.map((status) => {
            params.push(status);
            return `$${params.length}`;
          });
          filters.push(`status IN (${placeholders.join(", ")})`);
        }
      }
      return await queryTable(
        pool,
        qualifyTable(schema, "prism_evaluations"),
        { cursor: query.cursor, order: query.order, limit },
        filters,
        (row) => prepareEvaluationRecord(JSON.parse(String(row.record))),
        params,
      );
    },
  };

  const experiments: ExperimentReportStore = {
    async append(input) {
      const record = prepareExperimentReportRecord(input, { redactor: options.evaluationRedactor });
      await pool.query(
        `INSERT INTO ${qualifyTable(schema, "prism_experiment_reports")} (id, tenant_id, account_id, user_id, dataset_id, dataset_version, dataset_content_hash, created_at, record) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          record.id,
          record.tenantId ?? null,
          record.accountId ?? null,
          record.userId ?? null,
          record.datasetId ?? null,
          record.datasetVersion ?? null,
          record.datasetContentHash ?? null,
          new Date(record.createdAt).toISOString(),
          JSON.stringify(record),
        ],
      );
    },
    async query(query: ExperimentReportQuery = {}) {
      query.signal?.throwIfAborted();
      const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        (query.order !== undefined && query.order !== "asc" && query.order !== "desc")
      ) {
        throw new EvaluationStoreError("Invalid evaluation page limit or order");
      }
      const filters: string[] = [];
      const params: unknown[] = [];
      for (const [column, value] of [
        ["tenant_id", query.tenantId],
        ["account_id", query.accountId],
        ["user_id", query.userId],
      ] as const) {
        if (value === undefined) filters.push(`${column} IS NULL`);
        else {
          params.push(value);
          filters.push(`${column} = $${params.length}`);
        }
      }
      for (const [key, column] of [
        ["id", "id"],
        ["datasetId", "dataset_id"],
        ["datasetVersion", "dataset_version"],
        ["datasetContentHash", "dataset_content_hash"],
      ] as const) {
        if (query[key] !== undefined) {
          params.push(query[key]);
          filters.push(`${column} = $${params.length}`);
        }
      }
      for (const [key, value] of Object.entries(query.manifestMatch ?? {})) {
        if (value === undefined) {
          filters.push("1 = 0");
          continue;
        }
        params.push(key, value);
        filters.push(`record::jsonb->'manifest'->>$${params.length - 1} = $${params.length}`);
      }
      return await queryTable(
        pool,
        qualifyTable(schema, "prism_experiment_reports"),
        { cursor: query.cursor, order: query.order, limit },
        filters,
        (row) => prepareExperimentReportRecord(JSON.parse(String(row.record))),
        params,
      );
    },
    async latest(query) {
      if (typeof query.datasetId !== "string" || !query.datasetId.trim()) throw new EvaluationStoreError("Dataset id required");
      return (await experiments.query({ ...query, cursor: undefined, order: "desc", limit: 1 })).items[0];
    },
  };

  const feedback: RunFeedbackStore = {
    async append(input) {
      const duplicate = await pool.query(`SELECT 1 FROM ${feedbackTable} WHERE id = $1 LIMIT 1`, [input.id]);
      if (duplicate.rowCount) throw new RunFeedbackError("Duplicate feedback id", "ERR_PRISM_RUN_FEEDBACK_DUPLICATE");
      const record = await prepareRunFeedback(input, {
        ...options.feedbackLimits,
        redactor: options.feedbackRedactor,
        resolveRun: async ({ runId, ownership }) => {
          const result = await pool.query(
            `SELECT id, session_id, tenant_id, account_id, user_id FROM ${runs}
             WHERE id = $1 AND tenant_id = $2 AND account_id IS NOT DISTINCT FROM $3 AND user_id IS NOT DISTINCT FROM $4 LIMIT 1`,
            [runId, ownership.tenantId, ownership.accountId ?? null, ownership.userId ?? null],
          );
          const row = result.rows[0] as Record<string, unknown> | undefined;
          return row
            ? {
                runId: String(row.id),
                sessionId: String(row.session_id),
                tenantId: String(row.tenant_id),
                accountId: row.account_id === null ? undefined : String(row.account_id),
                userId: row.user_id === null ? undefined : String(row.user_id),
              }
            : false;
        },
      });
      await pool.query(
        `INSERT INTO ${feedbackTable} (
          id, run_id, session_id, trace_id, rating, comment, tags, scorer_ids, evaluation_ids,
          created_at, created_by, tenant_id, account_id, user_id, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          record.id,
          record.runId,
          record.sessionId,
          record.traceId ?? null,
          record.rating ?? null,
          record.comment ?? null,
          JSON.stringify(record.tags),
          JSON.stringify(record.scorerIds),
          JSON.stringify(record.evaluationIds),
          record.createdAt,
          record.createdBy ?? null,
          record.tenantId,
          record.accountId ?? null,
          record.userId ?? null,
          record.metadata === undefined ? null : JSON.stringify(record.metadata),
        ],
      );
      return record;
    },
    async query(query: RunFeedbackQuery) {
      requireRunFeedbackOwnership(query);
      query.signal?.throwIfAborted();
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.accountId === undefined) filters.push("account_id IS NULL");
      if (query.userId === undefined) filters.push("user_id IS NULL");
      const add = (filter: (index: number) => string, value: unknown) => {
        params.push(value);
        filters.push(filter(params.length));
      };
      if (query.runId) add((i) => `run_id = $${i}`, query.runId);
      if (query.sessionId) add((i) => `session_id = $${i}`, query.sessionId);
      if (query.traceId) add((i) => `trace_id = $${i}`, query.traceId);
      if (query.rating !== undefined) add((i) => `rating = $${i}`, query.rating);
      if (query.scorerId) add((i) => `scorer_ids::jsonb @> $${i}::jsonb`, JSON.stringify([query.scorerId]));
      if (query.evaluationId) add((i) => `evaluation_ids::jsonb @> $${i}::jsonb`, JSON.stringify([query.evaluationId]));
      if (query.tag) add((i) => `tags::jsonb @> $${i}::jsonb`, JSON.stringify([query.tag]));
      if (query.fromCreatedAt) add((i) => `created_at >= $${i}`, query.fromCreatedAt);
      if (query.toCreatedAt) add((i) => `created_at <= $${i}`, query.toCreatedAt);
      return queryTable(
        pool,
        feedbackTable,
        { ...query, limit: runFeedbackPageLimit(query.limit, options.maxPageSize) },
        filters,
        mapFeedbackRow,
        params,
        "created_at",
        "id",
      );
    },
    async delete(input) {
      input.signal?.throwIfAborted();
      const ownership = requireRunFeedbackOwnership(input);
      const result = await pool.query(
        `DELETE FROM ${feedbackTable} WHERE id = $1 AND tenant_id = $2 AND account_id IS NOT DISTINCT FROM $3 AND user_id IS NOT DISTINCT FROM $4`,
        [input.id, ownership.tenantId, ownership.accountId ?? null, ownership.userId ?? null],
      );
      return Boolean(result.rowCount);
    },
  };

  async function readEntryBranch(query: SessionBranchRead, scope?: OwnershipScope): Promise<PersistencePage<SessionEntry>> {
    const start = query.cursor === undefined ? 0 : decodeBranchCursor(query.cursor);
    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit >= Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("Invalid branch pagination limit");
    }
    const leafId = query.leafId ?? (await findLatestLeafId(pool, entries, query.sessionId));
    if (!leafId) return { items: [] };
    const ownership = buildOwnershipFilters(scope ?? {}, 3);
    const ownerClause = ownership.filters.length
      ? `AND EXISTS (SELECT 1 FROM ${sessions} s WHERE s.id = seed.session_id AND ${ownership.filters.map((filter) => `s.${filter}`).join(" AND ")})`
      : "";

    if (query.from === "compaction") {
      // Plan 230 Task 3: the walk stops at the newest compaction's `throughEntryId`, so a long session's
      // compacted part is never read: two walks and, when the compaction pins older entries, one read by id.
      const items = await readBranchTail(
        {
          async walk(seedId, stop, seed) {
            const ownerParams = seed ? ownership.params : [];
            const clause = seed ? ownerClause : "";
            const sessionParam = 3 + ownerParams.length;
            const stopClause =
              stop === undefined ? "" : "id" in stop ? `WHERE bp.id <> $${sessionParam + 1}` : "WHERE bp.kind <> 'compaction'";
            const walked = await pool.query(
              `WITH RECURSIVE branch_path(id, parent_id, kind, depth) AS (
                 SELECT seed.id, seed.parent_id, seed.kind, 0 FROM ${entries} seed
                 WHERE seed.id = $1 AND seed.session_id = $2 ${clause}
                 UNION ALL
                 SELECT parent.id, parent.parent_id, parent.kind, bp.depth + 1
                 FROM branch_path bp
                 INNER JOIN ${entries} parent ON parent.id = bp.parent_id AND parent.session_id = $${sessionParam}
                 ${stopClause}
               )
               SELECT e.* FROM ${entries} e
               INNER JOIN branch_path bp ON e.id = bp.id
               ORDER BY bp.depth ASC`,
              [seedId, query.sessionId, ...ownerParams, query.sessionId, ...(stop !== undefined && "id" in stop ? [stop.id] : [])],
            );
            return (walked.rows as SessionEntryRow[]).map(rowToSessionEntry);
          },
          async byIds(ids) {
            const found = await pool.query(`SELECT * FROM ${entries} WHERE session_id = $1 AND id = ANY($2::text[])`, [
              query.sessionId,
              [...ids],
            ]);
            return (found.rows as SessionEntryRow[]).map(rowToSessionEntry);
          },
        },
        leafId,
      );
      const end = query.limit === undefined ? items.length : start + query.limit;
      return { items: items.slice(start, end), nextCursor: end < items.length ? encodeBranchCursor(end) : undefined };
    }

    // ponytail: no limit preserves full-chain reads; default paging needs the reader's 64-page cap revisited first.
    const result = await pool.query(
      `WITH RECURSIVE branch_path(id, depth) AS (
         SELECT seed.id, 0 FROM ${entries} seed
         WHERE seed.id = $1 AND seed.session_id = $2 ${ownerClause}
         UNION ALL
         SELECT parent.id, bp.depth + 1
         FROM branch_path bp
         INNER JOIN ${entries} current ON current.id = bp.id
         INNER JOIN ${entries} parent ON parent.id = current.parent_id AND parent.session_id = current.session_id
         WHERE current.session_id = $${3 + ownership.params.length}
       )
       SELECT e.* FROM ${entries} e
       INNER JOIN branch_path bp ON e.id = bp.id
       ORDER BY bp.depth DESC, e.timestamp ASC, e.id ASC
       LIMIT $${4 + ownership.params.length} OFFSET $${5 + ownership.params.length}`,
      [leafId, query.sessionId, ...ownership.params, query.sessionId, query.limit === undefined ? null : query.limit + 1, start],
    );
    const rows = result.rows as SessionEntryRow[];
    return {
      items: (query.limit === undefined ? rows : rows.slice(0, query.limit)).map(rowToSessionEntry),
      nextCursor: query.limit !== undefined && rows.length > query.limit ? encodeBranchCursor(start + query.limit) : undefined,
    };
  }

  const persistence: PostgresPersistence = {
    name: "postgres",
    checkpoints: createPostgresCheckpointStore(pool, schema, options.maxPageSize),
    events: eventSource,
    leases: createPostgresLeaseStore(pool, schema),
    feedback,
    evaluations,
    experiments,
    lifecycle: createPostgresPersistenceLifecycle(pool, schema, options.maxPageSize),
    metadata: { kind: "postgres", multiProcess: true, driver: "pg", schema },

    async append(entry: SessionEntry, appendOptions?: SessionAppendOptions): Promise<void> {
      const now = new Date().toISOString();
      const linearParent = appendOptions?.tip === true ? appendOptions.expectedParentId : undefined;
      const row = sessionEntryToRow(entry);
      const search = entrySearchFields(entry);
      const links = sessionLinkColumns(entry);
      let result: { rows: AppendStatementRow[] };
      try {
        // Plan 230 Task 4: one autocommit statement, so there is no transaction to roll back and a failure is
        // always the original error.
        result = await pool.query(appendStatement, [
          row.id,
          row.session_id,
          row.parent_id,
          row.run_id,
          row.timestamp,
          row.kind,
          row.schema_version,
          row.message,
          row.event,
          row.model,
          row.previous_model,
          row.label,
          row.summary,
          row.data,
          row.metadata,
          linearParent !== undefined ? 1 : 0,
          now,
          appendOptions?.expectedParentId ?? null,
          parentKey(appendOptions?.expectedParentId),
          appendOptions?.idempotencyKey ?? null,
          links !== undefined,
          ...(links ?? SESSION_LINK_COLUMN_NAMES.map(() => null)),
          search.label,
          search.summary,
          search.body,
          ...ownerStamps(entry),
        ]);
      } catch (error) {
        // Every CTE reads one snapshot, so a concurrent writer surfaces as a unique violation, not an empty CTE.
        if (linearParent !== undefined && isUniqueViolation(error, SESSION_ENTRIES_LINEAR_INDEX)) {
          // Failure path only: the current leaf of the caller's own session.
          throw new SessionAppendConflictError({
            code: "session_append_conflict",
            expectedParentId: linearParent,
            currentLeafId: await findLatestLeafId(pool, entries, entry.sessionId),
          });
        }
        if (appendOptions?.idempotencyKey && isUniqueViolation(error, idempotencyPrimaryKey)) {
          throw new SessionAppendConflictError({ code: "session_append_conflict", idempotencyDuplicate: true });
        }
        if (isUniqueViolation(error, entriesPrimaryKey)) throw new Error(`Duplicate session entry id: ${entry.id}`);
        throw error;
      }
      const outcome = result.rows[0];
      if (outcome?.inserted) return;
      // Nothing was written; report the first failed check in today's order.
      if (appendOptions?.expectedParentId && !outcome?.parent_found) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: appendOptions.expectedParentId });
      }
      if (outcome?.key_found) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", idempotencyDuplicate: true });
      }
      throw new Error(`Duplicate session entry id: ${entry.id}`);
    },

    tipCheck: true,

    async appendMany(batchEntries: readonly SessionEntry[], manyOptions?: SessionAppendManyOptions): Promise<void> {
      manyOptions?.signal?.throwIfAborted();
      const batch = validateSessionAppendBatch(batchEntries);
      if (!batch) return;
      const columns: unknown[][] = APPEND_MANY_COLUMNS.map(() => []);
      let links: readonly (string | null)[] | undefined;
      for (const entry of batchEntries) {
        const row = sessionEntryToRow(entry);
        const search = entrySearchFields(entry);
        const values = [
          row.id,
          row.parent_id,
          row.run_id,
          row.timestamp,
          row.kind,
          row.schema_version,
          row.message,
          row.event,
          row.model,
          row.previous_model,
          row.label,
          row.summary,
          row.data,
          row.metadata,
          search.label,
          search.summary,
          search.body,
        ];
        for (const [index, value] of values.entries()) columns[index]?.push(value);
        links = sessionLinkColumns(entry) ?? links;
      }
      const owner = commonOwner(batchEntries);
      let result: { rows: AppendManyStatementRow[] };
      try {
        result = await pool.query(appendManyStatement, [
          ...columns,
          batch.sessionId,
          new Date().toISOString(),
          batch.externalParentIds,
          links !== undefined,
          ...(links ?? SESSION_LINK_COLUMN_NAMES.map(() => null)),
          ...owner.stamps,
          ...owner.agree,
        ]);
      } catch (error) {
        // A concurrent writer that took a batch id between the check and the insert.
        if (isUniqueViolation(error, entriesPrimaryKey))
          throw new Error(`Duplicate session entry id in batch for session ${batch.sessionId}`);
        throw error;
      }
      const outcome = result.rows[0];
      if (outcome && outcome.inserted === batchEntries.length) return;
      if (outcome?.missing_parent) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: outcome.missing_parent });
      }
      throw new Error(`Duplicate session entry id: ${outcome?.taken_id ?? "unknown"}`);
    },

    async list(sessionId: string): Promise<readonly SessionEntry[]> {
      const result = await pool.query(`SELECT * FROM ${entries} WHERE session_id = $1 ORDER BY seq ASC`, [sessionId]);
      return (result.rows as SessionEntryRow[]).map(rowToSessionEntry);
    },

    async get(id: string): Promise<SessionEntry | undefined> {
      const result = await pool.query(`SELECT * FROM ${entries} WHERE id = $1 LIMIT 1`, [id]);
      const row = result.rows[0] as SessionEntryRow | undefined;
      return row ? rowToSessionEntry(row) : undefined;
    },

    readBranchPath: readEntryBranch,

    async appendRun(record: RunRecord): Promise<void> {
      await ensureSession(record.sessionId, record.startedAt);
      const row = runRecordToRow(record);
      await pool.query(
        `INSERT INTO ${runs} (
          id, session_id, branch_id, agent_definition_id, agent_definition_version,
          status, started_at, finished_at, model, provider, idempotency_key,
          abort_reason, error, tenant_id, account_id, user_id, metadata, prompt_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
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
          prompt_version = EXCLUDED.prompt_version`,
        [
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
        ],
      );
    },

    async appendEvent(record: AgentEventRecord): Promise<void> {
      await eventSource.appendLedger(record);
    },

    async appendToolCall(record: ToolCallRecord): Promise<void> {
      await ensureSession(record.sessionId, record.startedAt);
      const row = toolCallRecordToRow(record);
      await pool.query(
        `INSERT INTO ${toolCalls} (
          id, session_id, run_id, entry_id, tool_call_id, name, arguments, result,
          status, reason, progress, progress_metadata, progress_at, started_at,
          finished_at, redacted, tenant_id, account_id, user_id, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
        [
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
        ],
      );
    },

    async appendUsage(record: UsageRecord): Promise<void> {
      await ensureSession(record.sessionId, record.recordedAt);
      const row = usageRecordToRow(record);
      await pool.query(
        `INSERT INTO ${usage} (
          id, session_id, run_id, entry_id, scope, turn, attempt, usage, recorded_at,
          tenant_id, account_id, user_id, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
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
        ],
      );
    },

    async querySessions(query: SessionQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.id) {
        filters.push(`id = $${params.length + 1}`);
        params.push(query.id);
      }
      if (query.metadataKey !== undefined) {
        filters.push(`(metadata IS NOT NULL AND (metadata::jsonb) ? $${params.length + 1})`);
        params.push(assertSessionMetadataKey(query.metadataKey));
      }
      return queryTable(pool, qualifyTable(schema, "prism_sessions"), query, filters, mapSessionRow, params);
    },

    async appendSession(record) {
      const result = await pool.query(
        `INSERT INTO ${sessions} (
          id, tenant_id, account_id, user_id, parent_session_id,
          agent_definition_id, agent_definition_version, created_at, updated_at,
          expires_at, retention_policy_id, metadata, version
        ) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1
        WHERE $13::bigint IS NULL OR $13::bigint = 0
           OR EXISTS (SELECT 1 FROM ${sessions} WHERE id = $1)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = EXCLUDED.updated_at,
          metadata = EXCLUDED.metadata,
          version = ${sessions}.version + 1
        WHERE ($13::bigint IS NULL)
           OR ($13::bigint > 0 AND ${sessions}.version = $13
               AND ${sessions}.tenant_id IS NOT DISTINCT FROM $2
               AND ${sessions}.account_id IS NOT DISTINCT FROM $3
               AND ${sessions}.user_id IS NOT DISTINCT FROM $4)
        RETURNING version`,
        [
          record.id,
          record.tenantId ?? null,
          record.accountId ?? null,
          record.userId ?? null,
          record.parentSessionId ?? null,
          record.agentDefinitionId ?? null,
          record.agentDefinitionVersion ?? null,
          record.createdAt,
          canonicalSessionTimestamp(record.updatedAt),
          record.expiresAt ?? null,
          record.retentionPolicyId ?? null,
          record.metadata === undefined ? null : JSON.stringify(record.metadata),
          record.expectedVersion ?? null,
        ],
      );
      const row = result.rows[0] as { version: number } | undefined;
      if (!row) {
        const current = await pool.query(`SELECT version FROM ${sessions} WHERE id = $1`, [record.id]);
        throw new SessionMetadataConflictError({
          code: SESSION_METADATA_CONFLICT_CODE,
          id: record.id,
          expectedVersion: record.expectedVersion ?? 0,
          currentVersion: (current.rows[0] as { version: number } | undefined)?.version ?? 0,
        });
      }
      return { version: Number(row.version) };
    },

    async searchSessions(query: SessionSearchQuery): Promise<PersistencePage<SessionSearchHit>> {
      return searchPostgresSessions(
        pool,
        {
          sessions,
          entries,
          runs,
          searchTable,
        },
        query,
        queryLimits,
      );
    },

    async listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>> {
      return listPostgresSessions(pool, { sessions, entries }, query, queryLimits);
    },

    async deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean> {
      // A refused delete writes nothing; a held session throws `ERR_PRISM_SESSION_HELD` (plan 241 Task 8).
      const outcome = await deletePostgresSession(pool, schema, sessionId, { scope });
      if (outcome === "held") {
        throw new PersistenceLifecycleError(`session ${sessionId} is under a legal hold`, "ERR_PRISM_SESSION_HELD");
      }
      return outcome === "deleted";
    },

    /**
     * The record-path merge the kernel's title handling uses: `metadata` is TEXT, so the patch is one
     * jsonb `||` (a shallow merge, right side wins) behind the `onlyIfMissing` guards, and `version`
     * bumps in the same statement.
     */
    async mergeSessionMetadata(id, patch, options) {
      const keys = Object.keys(patch);
      if (keys.length === 0) throw new TypeError("mergeSessionMetadata requires at least one metadata key");
      for (const key of keys) assertSessionMetadataKey(key);
      const patchJson = JSON.stringify(patch);
      if (patchJson === undefined) throw new TypeError("mergeSessionMetadata patch is not JSON-serializable");
      const params: unknown[] = [patchJson, id];
      const guards = (options?.onlyIfMissing ?? []).map((key) => {
        params.push(assertSessionMetadataKey(key));
        return `(metadata::jsonb ->> $${params.length}) IS NULL`;
      });
      const result = await pool.query(
        `UPDATE ${sessions}
         SET metadata = (COALESCE(metadata, '{}')::jsonb || $1::jsonb)::text, version = version + 1
         WHERE id = $2${guards.length > 0 ? ` AND ${guards.join(" AND ")}` : ""}
         RETURNING version`,
        params,
      );
      const row = result.rows[0] as { version: number } | undefined;
      return row ? { version: Number(row.version) } : undefined;
    },

    async queryBranches(query: BranchQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        filters.push(`session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.name) {
        filters.push(`name = $${params.length + 1}`);
        params.push(query.name);
      }
      if (query.parentBranchId) {
        filters.push(`parent_branch_id = $${params.length + 1}`);
        params.push(query.parentBranchId);
      }
      if (query.hasLeaf === true) filters.push("leaf_entry_id IS NOT NULL");
      if (query.hasLeaf === false) filters.push("leaf_entry_id IS NULL");
      return queryTable(pool, qualifyTable(schema, "prism_branches"), query, filters, mapBranchRow, params, "created_at", "id");
    },

    async queryEntries(query: SessionEntryQuery): Promise<PersistencePage<SessionEntry>> {
      if (query.leafId !== undefined && !query.sessionId) throw new TypeError("leafId requires sessionId");
      if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) {
        throw new RangeError("Entry query limit must be a positive safe integer");
      }
      const filters: string[] = [];
      const params: unknown[] = [];
      let branchSql = "";
      if (query.leafId !== undefined) {
        const ownership = buildOwnershipFilters(query, 3);
        const ownerClause = ownership.filters.length
          ? `AND EXISTS (SELECT 1 FROM ${sessions} s WHERE s.id = seed.session_id AND ${ownership.filters.map((filter) => `s.${filter}`).join(" AND ")})`
          : "";
        branchSql = `WITH RECURSIVE branch_path(id) AS (
          SELECT seed.id FROM ${entries} seed WHERE seed.id = $1 AND seed.session_id = $2 ${ownerClause}
          UNION ALL
          SELECT parent.id FROM branch_path bp
          JOIN ${entries} current ON current.id = bp.id
          JOIN ${entries} parent ON parent.id = current.parent_id AND parent.session_id = current.session_id
          WHERE current.session_id = $${3 + ownership.params.length}
        )`;
        params.push(query.leafId, query.sessionId, ...ownership.params, query.sessionId);
      }
      if (query.sessionId) {
        filters.push(`e.session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.runId) {
        filters.push(`e.run_id = $${params.length + 1}`);
        params.push(query.runId);
      }
      if (query.parentId) {
        filters.push(`e.parent_id = $${params.length + 1}`);
        params.push(query.parentId);
      }
      if (query.leafId === undefined) {
        const ownership = buildOwnershipFilters(query, params.length + 1);
        if (ownership.filters.length) {
          filters.push(
            `EXISTS (SELECT 1 FROM ${sessions} s WHERE s.id = e.session_id AND ${ownership.filters.map((filter) => `s.${filter}`).join(" AND ")})`,
          );
          params.push(...ownership.params);
        }
      }
      if (query.kind) {
        if (Array.isArray(query.kind)) {
          const placeholders = query.kind.map((_, index) => `$${params.length + index + 1}`).join(", ");
          filters.push(query.kind.length ? `e.kind IN (${placeholders})` : "1 = 0");
          params.push(...query.kind);
        } else {
          filters.push(`e.kind = $${params.length + 1}`);
          params.push(query.kind);
        }
      }
      if (query.fromTimestamp) {
        filters.push(`e.timestamp >= $${params.length + 1}`);
        params.push(query.fromTimestamp);
      }
      if (query.toTimestamp) {
        filters.push(`e.timestamp <= $${params.length + 1}`);
        params.push(query.toTimestamp);
      }
      const order = query.order === "desc" ? "DESC" : "ASC";
      if (query.cursor !== undefined) {
        const cursor = decodeEntryCursor(query.cursor);
        const tsParam = params.length + 1;
        const idParam = params.length + 3;
        if (order === "ASC") {
          filters.push(`(e.timestamp > $${tsParam} OR (e.timestamp = $${tsParam + 1} AND e.id > $${idParam}))`);
          params.push(cursor.timestamp, cursor.timestamp, cursor.id);
        } else {
          filters.push(`(e.timestamp < $${tsParam} OR (e.timestamp = $${tsParam + 1} AND e.id < $${idParam}))`);
          params.push(cursor.timestamp, cursor.timestamp, cursor.id);
        }
      }

      const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
      const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const limitParam = params.length + 1;
      const result = await pool.query(
        `${branchSql} SELECT e.* FROM ${entries} e ${query.leafId !== undefined ? "JOIN branch_path bp ON bp.id = e.id" : ""} ${where}
         ORDER BY e.timestamp ${order}, e.id ${order}
         LIMIT $${limitParam}`,
        [...params, limit + 1],
      );
      const rows = result.rows as SessionEntryRow[];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      return {
        items: pageRows.map(rowToSessionEntry),
        nextCursor: hasMore && last ? encodeEntryCursor(last.timestamp, last.id) : undefined,
      };
    },

    async queryRuns(query: RunQuery): Promise<PersistencePage<RunRecord>> {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        filters.push(`session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.branchId) {
        filters.push(`branch_id = $${params.length + 1}`);
        params.push(query.branchId);
      }
      if (query.status) {
        const statuses = Array.isArray(query.status) ? query.status : [query.status];
        const placeholders = statuses.map((_, index) => `$${params.length + index + 1}`).join(", ");
        filters.push(`status IN (${placeholders})`);
        params.push(...statuses);
      }
      return queryTable(pool, runs, query, filters, mapRunRow, params, "started_at", "id");
    },

    async queryEvents(query: AgentEventQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        filters.push(`session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.runId) {
        filters.push(`run_id = $${params.length + 1}`);
        params.push(query.runId);
      }
      if (query.type) {
        const types = Array.isArray(query.type) ? query.type : [query.type];
        const placeholders = types.map((_, index) => `$${params.length + index + 1}`).join(", ");
        filters.push(`type IN (${placeholders})`);
        params.push(...types);
      }
      return queryTable(pool, events, query, filters, mapEventRow, params, "timestamp", "id");
    },

    async queryToolCalls(query: ToolCallQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        filters.push(`session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.runId) {
        filters.push(`run_id = $${params.length + 1}`);
        params.push(query.runId);
      }
      if (query.name) {
        filters.push(`name = $${params.length + 1}`);
        params.push(query.name);
      }
      return queryTable(pool, toolCalls, query, filters, mapToolCallRow, params, "started_at", "id");
    },

    async queryUsage(query: UsageQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        filters.push(`session_id = $${params.length + 1}`);
        params.push(query.sessionId);
      }
      if (query.runId) {
        filters.push(`run_id = $${params.length + 1}`);
        params.push(query.runId);
      }
      if (query.scope) {
        filters.push(`scope = $${params.length + 1}`);
        params.push(query.scope);
      }
      if (query.turn !== undefined) {
        filters.push(`turn = $${params.length + 1}`);
        params.push(query.turn);
      }
      if (query.attempt !== undefined) {
        filters.push(`attempt = $${params.length + 1}`);
        params.push(query.attempt);
      }
      return queryTable(pool, usage, query, filters, mapUsageRow, params, "recorded_at", "id");
    },

    async queryAgentDefinitions(query: AgentDefinitionQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.name) {
        filters.push(`name = $${params.length + 1}`);
        params.push(query.name);
      }
      if (query.version) {
        filters.push(`version = $${params.length + 1}`);
        params.push(query.version);
      }
      return queryTable(
        pool,
        qualifyTable(schema, "prism_agent_definitions"),
        query,
        filters,
        mapAgentDefinitionRow,
        params,
        "created_at",
        "id",
      );
    },

    async queryRetentionPolicies(query: RetentionPolicyQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.name) {
        filters.push(`name = $${params.length + 1}`);
        params.push(query.name);
      }
      return queryTable(
        pool,
        qualifyTable(schema, "prism_retention_policies"),
        query,
        filters,
        mapRetentionRow,
        params,
        "created_at",
        "id",
      );
    },

    async queryMigrations(query: MigrationQuery) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (query.name) {
        filters.push(`name = $${params.length + 1}`);
        params.push(query.name);
      }
      if (query.version) {
        filters.push(`version = $${params.length + 1}`);
        params.push(query.version);
      }
      return queryTable(pool, qualifyTable(schema, "prism_migrations"), query, filters, mapMigrationRow, params, "applied_at", "id");
    },

    async close(): Promise<void> {
      await eventSource.close();
      if (ownsPool) {
        if (onPoolError) pool.off("error", onPoolError);
        await pool.end();
      }
    },
  };

  return persistence;
}

export async function reopenPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  return createPostgresPersistence(options);
}

/** A `pg` unique violation (`23505`) on the named constraint or index. */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505" &&
    (error as { constraint?: unknown }).constraint === constraint
  );
}

interface AppendStatementRow {
  readonly inserted: boolean;
  readonly parent_found: boolean;
  readonly key_found: boolean;
}

/** Default PostgreSQL primary-key constraint names (`<table>_pkey`); the append maps their violations. */
const entriesPrimaryKey = "prism_session_entries_pkey";
const idempotencyPrimaryKey = "prism_session_append_idempotency_pkey";

/**
 * Plan 230 Task 4: the whole append as one statement of data-modifying CTEs. `ok` holds a row only when the
 * parent exists (if one is expected), the idempotency key is unused, and the entry id is new; every write
 * selects from it, so a failed check writes nothing. All CTEs share one snapshot, so a concurrent writer that
 * passes the same checks surfaces as a unique violation (primary key or the linear index) and aborts the
 * statement. Foreign keys are checked at the end of the statement, after the session row exists.
 *
 * Parameters: $1-$15 entry columns, $16 linear, $17 now, $18 expected parent (or null), $19 idempotency
 * parent key, $20 idempotency key (or null), $21 links present, $22-$28 link columns, $29-$31 search fields,
 * $32-$34 the entry's owner stamps (tenant, account, user; see {@link ownerColumnUpdates}).
 */
function buildAppendStatement(sessions: string, entries: string, idempotency: string, searchTable: string): string {
  const linkParams = SESSION_LINK_COLUMN_NAMES.map((_, index) => `$${22 + index}::text`);
  const owner = ownerColumnUpdates(entries, "$2::text", (index) => `$${32 + index}::text`);
  return `WITH
  parent AS (
    SELECT 1 FROM ${entries} WHERE $18::text IS NOT NULL AND id = $18::text AND session_id = $2::text LIMIT 1
  ),
  prior_key AS (
    SELECT 1 FROM ${idempotency}
    WHERE $20::text IS NOT NULL AND session_id = $2::text AND expected_parent_id = $19::text AND idempotency_key = $20::text
  ),
  ok AS (
    SELECT 1 WHERE ($18::text IS NULL OR EXISTS (SELECT 1 FROM parent))
      AND NOT EXISTS (SELECT 1 FROM prior_key)
      AND NOT EXISTS (SELECT 1 FROM ${entries} WHERE id = $1::text)
  ),
  session_row AS (
    INSERT INTO ${sessions} AS s (id, created_at, updated_at, ${SESSION_LINK_COLUMN_NAMES.join(", ")}, ${OWNER_COLUMN_NAMES.join(", ")})
    SELECT $2::text, $17::text, $17::text, ${linkParams.join(", ")}, ${owner.map(({ initial }) => initial).join(", ")} FROM ok
    ON CONFLICT (id) DO UPDATE SET
      updated_at = CASE WHEN EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz THEN EXCLUDED.updated_at ELSE s.updated_at END,
      ${owner.map(({ column, next }) => `${column} = ${next}`).join(",\n      ")},
      ${SESSION_LINK_COLUMN_NAMES.map((column) => `${column} = CASE WHEN $21::boolean THEN EXCLUDED.${column} ELSE s.${column} END`).join(",\n      ")}
    WHERE EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz OR $21::boolean
      ${owner.map(({ column, next }) => `OR (${next}) IS DISTINCT FROM s.${column}`).join("\n      ")}
    RETURNING s.id
  ),
  entry AS (
    INSERT INTO ${entries} (
      id, session_id, parent_id, run_id, timestamp, kind, schema_version,
      message, event, model, previous_model, label, summary, data, metadata, linear
    )
    SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::integer,
      $8::text, $9::text, $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::integer
    FROM ok
    RETURNING id
  ),
  search AS (
    INSERT INTO ${searchTable} (entry_id, session_id, label, summary, body)
    SELECT entry.id, $2::text, $29::text, $30::text, $31::text FROM entry
    ON CONFLICT (entry_id) DO UPDATE SET label = EXCLUDED.label, summary = EXCLUDED.summary, body = EXCLUDED.body
    RETURNING entry_id
  ),
  recorded_key AS (
    INSERT INTO ${idempotency} (session_id, expected_parent_id, idempotency_key, entry_id, created_at)
    SELECT $2::text, $19::text, $20::text, entry.id, $17::text FROM entry WHERE $20::text IS NOT NULL
    RETURNING entry_id
  )
SELECT EXISTS (SELECT 1 FROM entry) AS inserted,
  EXISTS (SELECT 1 FROM parent) AS parent_found,
  EXISTS (SELECT 1 FROM prior_key) AS key_found`;
}

interface AppendManyStatementRow {
  readonly inserted: number;
  readonly missing_parent: string | null;
  readonly taken_id: string | null;
}

/** Entry columns `appendMany` passes as arrays, in `unnest` order; `schema_version` is the one integer array. */
const APPEND_MANY_COLUMNS = [
  "id",
  "parent_id",
  "run_id",
  "timestamp",
  "kind",
  "schema_version",
  "message",
  "event",
  "model",
  "previous_model",
  "label",
  "summary",
  "data",
  "metadata",
  "search_label",
  "search_summary",
  "search_body",
] as const;

/**
 * Plan 230 Task 5: a whole `appendMany` batch as one statement. Each column is one array parameter (`unnest
 * … WITH ORDINALITY`), so the parameter count does not grow with the batch. `ok` holds a row only when every
 * parent outside the batch is in the session and no batch id is taken; every write selects from it. Rows are
 * inserted in batch order, so `seq` follows branch order. Copies are not linear.
 *
 * Parameters: $1-$17 column arrays ({@link APPEND_MANY_COLUMNS}), $18 session id, $19 now, $20 external parent
 * ids, $21 links present, $22-$28 link columns, $29-$31 the batch's common owner stamps, $32-$34 whether the
 * batch agrees on each key ({@link commonOwner}).
 */
function buildAppendManyStatement(sessions: string, entries: string, searchTable: string): string {
  const arrays = APPEND_MANY_COLUMNS.map((column, index) => `$${index + 1}::${column === "schema_version" ? "integer" : "text"}[]`);
  const linkParams = SESSION_LINK_COLUMN_NAMES.map((_, index) => `$${22 + index}::text`);
  const owner = ownerColumnUpdates(
    entries,
    "$18::text",
    (index) => `$${29 + index}::text`,
    (index) => `$${32 + index}::boolean`,
  );
  return `WITH
  input AS (
    SELECT * FROM unnest(${arrays.join(", ")}) WITH ORDINALITY AS t(${APPEND_MANY_COLUMNS.join(", ")}, ord)
  ),
  missing_parent AS (
    SELECT p.id FROM unnest($20::text[]) AS p(id)
    WHERE NOT EXISTS (SELECT 1 FROM ${entries} e WHERE e.id = p.id AND e.session_id = $18::text)
    LIMIT 1
  ),
  taken AS (
    SELECT e.id FROM ${entries} e JOIN input i ON i.id = e.id LIMIT 1
  ),
  ok AS (
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM missing_parent) AND NOT EXISTS (SELECT 1 FROM taken)
  ),
  session_row AS (
    INSERT INTO ${sessions} AS s (id, created_at, updated_at, ${SESSION_LINK_COLUMN_NAMES.join(", ")}, ${OWNER_COLUMN_NAMES.join(", ")})
    SELECT $18::text, $19::text, $19::text, ${linkParams.join(", ")}, ${owner.map(({ initial }) => initial).join(", ")} FROM ok
    ON CONFLICT (id) DO UPDATE SET
      updated_at = CASE WHEN EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz THEN EXCLUDED.updated_at ELSE s.updated_at END,
      ${owner.map(({ column, next }) => `${column} = ${next}`).join(",\n      ")},
      ${SESSION_LINK_COLUMN_NAMES.map((column) => `${column} = CASE WHEN $21::boolean THEN EXCLUDED.${column} ELSE s.${column} END`).join(",\n      ")}
    WHERE EXCLUDED.updated_at::timestamptz > s.updated_at::timestamptz OR $21::boolean
      ${owner.map(({ column, next }) => `OR (${next}) IS DISTINCT FROM s.${column}`).join("\n      ")}
    RETURNING s.id
  ),
  entry AS (
    INSERT INTO ${entries} (
      id, session_id, parent_id, run_id, timestamp, kind, schema_version,
      message, event, model, previous_model, label, summary, data, metadata, linear
    )
    SELECT i.id, $18::text, i.parent_id, i.run_id, i.timestamp, i.kind, i.schema_version,
      i.message, i.event, i.model, i.previous_model, i.label, i.summary, i.data, i.metadata, 0
    FROM input i CROSS JOIN ok
    ORDER BY i.ord
    RETURNING id
  ),
  search AS (
    INSERT INTO ${searchTable} (entry_id, session_id, label, summary, body)
    SELECT i.id, $18::text, i.search_label, i.search_summary, i.search_body FROM input i JOIN entry ON entry.id = i.id
    ON CONFLICT (entry_id) DO UPDATE SET label = EXCLUDED.label, summary = EXCLUDED.summary, body = EXCLUDED.body
    RETURNING entry_id
  )
SELECT (SELECT count(*) FROM entry)::integer AS inserted,
  (SELECT id FROM missing_parent) AS missing_parent,
  (SELECT id FROM taken) AS taken_id`;
}

const OWNER_KEYS = ["tenantId", "accountId", "userId"] as const;
const OWNER_COLUMN_NAMES = ["tenant_id", "account_id", "user_id"] as const;

/** An entry's owner stamps in column order; a missing or non-string stamp is `NULL` (it matches no named scope). */
function ownerStamps(entry: SessionEntry): (string | null)[] {
  return OWNER_KEYS.map((key) => {
    const value = entry.metadata?.[key];
    return typeof value === "string" ? value : null;
  });
}

/**
 * Per owner key, what a batch's entries share: `stamps[i]` is the common stamp (or `NULL`) and `agree[i]` is
 * false when two entries differ, in which case the column becomes `NULL` whatever it held.
 */
function commonOwner(entries: readonly SessionEntry[]): { stamps: (string | null)[]; agree: boolean[] } {
  const all = entries.map(ownerStamps);
  const first = all[0] ?? OWNER_KEYS.map(() => null);
  const agree = OWNER_KEYS.map((_, index) => all.every((stamps) => stamps[index] === first[index]));
  return { stamps: first.map((stamp, index) => (agree[index] ? stamp : null)), agree };
}

/**
 * Plan 246 Task 1: the owner columns index the entry stamps. Per key, an entry-less row with a `NULL` column
 * takes the stamp; otherwise the column stays when it equals the stamp and becomes `NULL` when it does not, so
 * `NULL` absorbs and a session whose entries disagree is in no named scope for that key (the kernel's
 * `entriesInScope`). The `NOT EXISTS` reads the statement's snapshot, before this statement's entries.
 * `initial` is the value a new row takes; `next` the `DO UPDATE` value. `agree` (appendMany) forces `NULL`.
 */
function ownerColumnUpdates(
  entries: string,
  sessionId: string,
  stamp: (index: number) => string,
  agree?: (index: number) => string,
): { column: string; initial: string; next: string }[] {
  return OWNER_COLUMN_NAMES.map((column, index) => {
    const value = stamp(index);
    const disagree = agree ? `WHEN NOT ${agree(index)} THEN NULL ` : "";
    return {
      column,
      initial: agree ? `CASE WHEN ${agree(index)} THEN ${value} END` : value,
      next: `CASE ${disagree}WHEN s.${column} IS NULL AND NOT EXISTS (SELECT 1 FROM ${entries} owned WHERE owned.session_id = ${sessionId}) THEN ${value} WHEN s.${column} IS NOT DISTINCT FROM ${value} THEN s.${column} ELSE NULL END`,
    };
  });
}

async function findLatestLeafId(pool: Pool, entriesTable: string, sessionId: string): Promise<string | undefined> {
  const result = await pool.query(
    `SELECT e.id FROM ${entriesTable} e
     WHERE e.session_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM ${entriesTable} child
         WHERE child.session_id = e.session_id AND child.parent_id = e.id
       )
     ORDER BY e.seq DESC
     LIMIT 1`,
    [sessionId],
  );
  return result.rows[0]?.id as string | undefined;
}

/**
 * Bounded session listing: one indexed page query on `prism_sessions(updated_at, id)` (migration 004),
 * plus one leaf query and one message-count query for the page — never per row, and never the
 * transcript. The scope filter is the owner columns (`pushOwnerScopeFilters`), and the cursor is the
 * `(updated_at, id)` keyset pair `queryTable` and the search page already emit, so a page always
 * resumes strictly after the last served session.
 *
 * ponytail: the leaf and count queries touch only the entries of the page's sessions, so a very long
 * transcript makes a page cost linear in that session's entries. Denormalize the leaf id and message
 * count onto `prism_sessions` if a host measures it.
 */
async function listPostgresSessions(
  pool: Pool,
  tables: { sessions: string; entries: string },
  query: SessionListQuery,
  limits: ResolvedSessionQueryLimits,
): Promise<PersistencePage<SessionSummary>> {
  query.signal?.throwIfAborted();
  const limit = resolveSessionListLimit(query, limits);
  const order = query.order ?? "desc";
  if (order !== "asc" && order !== "desc") throw new TypeError('SessionListQuery.order must be "asc" or "desc"');

  const filters = [`EXISTS (SELECT 1 FROM ${tables.entries} present WHERE present.session_id = s.id)`];
  const params: unknown[] = [];
  pushOwnerScopeFilters(filters, params, query, "s");
  assertSessionLinkFilter(query);
  for (const [column, value] of sessionLinkFilterColumns(query)) {
    params.push(value);
    filters.push(`s.${column} = $${params.length}`);
  }
  const direction = order === "asc" ? "ASC" : "DESC";
  if (query.cursor !== undefined) {
    const cursor = decodeEntryCursor(query.cursor);
    params.push(cursor.timestamp, cursor.timestamp, cursor.id);
    const first = params.length - 2;
    filters.push(
      order === "asc"
        ? `(s.updated_at > $${first} OR (s.updated_at = $${first + 1} AND s.id > $${first + 2}))`
        : `(s.updated_at < $${first} OR (s.updated_at = $${first + 1} AND s.id < $${first + 2}))`,
    );
  }
  params.push(limit + 1);
  const result = await pool.query(
    `SELECT s.id AS session_id, s.created_at, s.updated_at, s.metadata, ${SESSION_LINK_COLUMN_NAMES.map((column) => `s.${column}`).join(", ")}
     FROM ${tables.sessions} s
     WHERE ${filters.join(" AND ")}
     ORDER BY s.updated_at ${direction}, s.id ${direction}
     LIMIT $${params.length}`,
    params,
  );
  query.signal?.throwIfAborted();

  const rows = result.rows as Array<{
    session_id: string;
    created_at: string;
    updated_at: string;
    metadata: string | null;
    [column: string]: unknown;
  }>;
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const leafBySession = new Map<string, string>();
  const messageCountBySession = new Map<string, number>();
  if (pageRows.length > 0) {
    const sessionIds = pageRows.map((row) => row.session_id);
    // Leaves order per session (newest insert first); the first row wins for each session.
    const leafRows = await pool.query(
      `SELECT e.session_id, e.id FROM ${tables.entries} e
       WHERE e.session_id = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM ${tables.entries} child WHERE child.session_id = e.session_id AND child.parent_id = e.id)
       ORDER BY e.session_id ASC, e.seq DESC`,
      [sessionIds],
    );
    for (const row of leafRows.rows as Array<{ session_id: string; id: string }>) {
      if (!leafBySession.has(row.session_id)) leafBySession.set(row.session_id, row.id);
    }
    const countRows = await pool.query(
      `SELECT session_id, COUNT(*) AS message_count FROM ${tables.entries}
       WHERE session_id = ANY($1::text[]) AND kind = 'message' GROUP BY session_id`,
      [sessionIds],
    );
    for (const row of countRows.rows as Array<{ session_id: string; message_count: string | number }>) {
      messageCountBySession.set(row.session_id, Number(row.message_count));
    }
  }

  const items: SessionSummary[] = pageRows.map((row) => {
    const safe = safeSearchMetadata(parseSessionMetadata(row.metadata));
    const title = safe?.[SESSION_TITLE_METADATA_KEY];
    const workspaceRoot = safe?.[SESSION_SEARCH_WORKSPACE_METADATA_KEY];
    const leafId = leafBySession.get(row.session_id);
    return {
      sessionId: row.session_id,
      ...(leafId === undefined ? {} : { leafId }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: messageCountBySession.get(row.session_id) ?? 0,
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof workspaceRoot === "string" ? { metadata: { [SESSION_SEARCH_WORKSPACE_METADATA_KEY]: workspaceRoot } } : {}),
      ...sessionLinkSummaryFields(row),
    };
  });
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeEntryCursor(last.updated_at, last.session_id) : undefined,
  };
}

async function searchPostgresSessions(
  pool: Pool,
  tables: { sessions: string; entries: string; runs: string; searchTable: string },
  query: SessionSearchQuery,
  limits: ResolvedSessionQueryLimits,
): Promise<PersistencePage<SessionSearchHit>> {
  const q = resolveSessionSearchQuery(query, limits);
  q.signal?.throwIfAborted();

  const filters: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    filters.push(sql.replace("?", `$${params.length}`));
  };

  // Full-text match plus kind filter, if any; text-query params come first (the CTE is emitted
  // ahead of the WHERE clause), so ownership/date/filter params keep positional numbering.
  let ftsParam: string | undefined;
  let kindFilter = "";
  if (q.query) {
    params.push(q.query);
    ftsParam = `$${params.length}`;
    if (q.kind) {
      const first = params.length + 1;
      params.push(...q.kind);
      kindFilter = `AND e.kind IN (${q.kind.map((_, index) => `$${first + index}`).join(", ")})`;
    }
  }

  if (q.tenantId !== undefined) add("s.tenant_id = ?", q.tenantId);
  if (q.accountId !== undefined) add("s.account_id = ?", q.accountId);
  if (q.userId !== undefined) add("s.user_id = ?", q.userId);
  for (const [column, value] of sessionLinkFilterColumns(q)) add(`s.${column} = ?`, value);
  if (q.workspaceRoot) {
    add(`s.metadata::jsonb ->> '${SESSION_SEARCH_WORKSPACE_METADATA_KEY}' = ?`, q.workspaceRoot);
  }
  if (q.fromUpdatedAt) add("s.updated_at >= ?", q.fromUpdatedAt);
  if (q.toUpdatedAt) add("s.updated_at <= ?", q.toUpdatedAt);
  if (q.label) {
    add(`EXISTS (SELECT 1 FROM ${tables.entries} e WHERE e.session_id = s.id AND position(? in e.label) > 0)`, q.label);
  }
  if (q.summary) {
    add(`EXISTS (SELECT 1 FROM ${tables.entries} e WHERE e.session_id = s.id AND position(? in e.summary) > 0)`, q.summary);
  }
  if (q.provider) {
    add(`EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.session_id = s.id AND r.provider = ?)`, q.provider);
  }
  if (q.model) {
    add(`EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.session_id = s.id AND r.model::jsonb ->> 'model' = ?)`, q.model);
  }
  if (!q.query && q.kind) {
    add(`EXISTS (SELECT 1 FROM ${tables.entries} k WHERE k.session_id = s.id AND k.kind = ANY(?::text[]))`, q.kind);
  }

  const order = q.order === "asc" ? "ASC" : "DESC";
  if (q.cursor) {
    const cursor = decodeEntryCursor(q.cursor);
    params.push(cursor.timestamp, cursor.timestamp, cursor.id);
    const a = `$${params.length - 2}`;
    const b = `$${params.length - 1}`;
    const c = `$${params.length}`;
    if (order === "ASC") {
      filters.push(`(s.updated_at > ${a} OR (s.updated_at = ${b} AND s.id > ${c}))`);
    } else {
      filters.push(`(s.updated_at < ${a} OR (s.updated_at = ${b} AND s.id < ${c}))`);
    }
  }

  params.push(q.limit + 1);
  const limitParam = `$${params.length}`;
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const result = await pool.query(
    `${buildPostgresSearchCte(tables, ftsParam, kindFilter, limits.ftsCandidates)}
     SELECT s.id AS session_id, s.updated_at, s.metadata,
       (
         SELECT e.label FROM ${tables.entries} e
         WHERE e.session_id = s.id AND e.label IS NOT NULL
         ORDER BY e.seq DESC LIMIT 1
       ) AS label,
       (
         SELECT e.summary FROM ${tables.entries} e
         WHERE e.session_id = s.id AND e.summary IS NOT NULL
         ORDER BY e.seq DESC LIMIT 1
       ) AS summary${
         q.query
           ? `,
       m.entry_id AS entry_id,
       m.score AS score,
       m.snippet AS match_snippet,
       me.run_id AS run_id,
       (
         SELECT COUNT(*) FROM ${tables.entries} t
         WHERE t.session_id = s.id AND (t.timestamp, t.id) <= (me.timestamp, me.id)
       ) AS turn`
           : ""
       }
     FROM ${tables.sessions} s${
       q.query
         ? `
     JOIN best m ON m.session_id = s.id
     JOIN ${tables.entries} me ON me.id = m.entry_id`
         : ""
     }
     ${where}
     ORDER BY s.updated_at ${order}, s.id ${order}
     LIMIT ${limitParam}`,
    params,
  );
  q.signal?.throwIfAborted();

  const rows = result.rows as Array<{
    session_id: string;
    updated_at: string;
    metadata: string | null;
    label: string | null;
    summary: string | null;
    entry_id?: string | null;
    score?: number | string | null;
    match_snippet?: string | null;
    run_id?: string | null;
    turn?: number | string | null;
  }>;
  const hasMore = rows.length > q.limit;
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows;
  const items: SessionSearchHit[] = [];
  for (const row of pageRows) {
    items.push({
      sessionId: row.session_id,
      leafId: await findLatestLeafId(pool, tables.entries, row.session_id),
      updatedAt: row.updated_at,
      label: row.label ?? undefined,
      summary: row.summary ?? undefined,
      snippet: clipSearchSnippet(row.match_snippet ?? row.label ?? row.summary ?? undefined, limits.searchSnippetBytes),
      metadata: safeSearchMetadata(parseSessionMetadata(row.metadata)),
      entryId: row.entry_id ?? undefined,
      runId: row.run_id ?? undefined,
      turn: row.turn === null || row.turn === undefined ? undefined : Number(row.turn),
      score: row.score === null || row.score === undefined ? undefined : Number(row.score),
    });
  }
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeEntryCursor(last.updated_at, last.session_id) : undefined,
  };
}

function buildPostgresSearchCte(
  tables: { entries: string; searchTable: string },
  ftsParam: string | undefined,
  kindFilter: string,
  ftsCandidates: number,
): string {
  if (ftsParam === undefined) return "";
  return `WITH ranked AS (
       SELECT sr.session_id AS session_id, sr.entry_id AS entry_id,
              ts_rank_cd(sr.search_vector, plainto_tsquery('english', ${ftsParam})) AS score,
              ts_headline('english',
                CASE
                  WHEN to_tsvector('english', coalesce(sr.label, '')) @@ plainto_tsquery('english', ${ftsParam}) THEN sr.label
                  WHEN to_tsvector('english', coalesce(sr.summary, '')) @@ plainto_tsquery('english', ${ftsParam}) THEN sr.summary
                  ELSE sr.body
                END,
                plainto_tsquery('english', ${ftsParam}),
                'StartSel="", StopSel="", MaxWords=12, MinWords=6') AS snippet
       FROM ${tables.searchTable} sr
       JOIN ${tables.entries} e ON e.id = sr.entry_id
       WHERE sr.search_vector @@ plainto_tsquery('english', ${ftsParam}) ${kindFilter}
       ORDER BY score DESC, sr.entry_id
       LIMIT ${ftsCandidates}
     ),
     best AS (
       SELECT DISTINCT ON (session_id) session_id, entry_id, score, snippet
       FROM ranked
       ORDER BY session_id, score DESC, entry_id
     )`;
}

function buildOwnershipFilters(scope: OwnershipScope, startIndex: number): { filters: string[]; params: string[] } {
  const columns = ownershipColumns(scope);
  return {
    filters: columns.map(([column], index) => `${column} = $${startIndex + index}`),
    params: columns.map(([, value]) => value),
  };
}

async function queryTable<T>(
  pool: Pool,
  table: string,
  query: {
    cursor?: string;
    limit?: number;
    order?: "asc" | "desc";
    tenantId?: string;
    accountId?: string;
    userId?: string;
  },
  filters: string[],
  mapRow: (row: Record<string, unknown>) => T,
  baseParams: unknown[] = [],
  sortColumn = "created_at",
  idColumn = "id",
): Promise<PersistencePage<T>> {
  const order = query.order === "desc" ? "DESC" : "ASC";
  const allFilters = [...filters];
  const allParams = [...baseParams];
  const ownership = buildOwnershipFilters(query, allParams.length + 1);
  allFilters.push(...ownership.filters);
  allParams.push(...ownership.params);

  if (query.cursor) {
    const cursor = decodeEntryCursor(query.cursor);
    const tsParam = allParams.length + 1;
    const idParam = allParams.length + 3;
    if (order === "ASC") {
      allFilters.push(`(${sortColumn} > $${tsParam} OR (${sortColumn} = $${tsParam + 1} AND ${idColumn} > $${idParam}))`);
      allParams.push(cursor.timestamp, cursor.timestamp, cursor.id);
    } else {
      allFilters.push(`(${sortColumn} < $${tsParam} OR (${sortColumn} = $${tsParam + 1} AND ${idColumn} < $${idParam}))`);
      allParams.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
  }

  const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
  const where = allFilters.length ? `WHERE ${allFilters.join(" AND ")}` : "";
  const limitParam = allParams.length + 1;
  const result = await pool.query(
    `SELECT * FROM ${table} ${where}
     ORDER BY ${sortColumn} ${order}, ${idColumn} ${order}
     LIMIT $${limitParam}`,
    [...allParams, limit + 1],
  );
  const rows = result.rows as Record<string, unknown>[];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    items: pageRows.map(mapRow),
    nextCursor: hasMore && last ? encodeEntryCursor(String(last[sortColumn]), String(last[idColumn])) : undefined,
  };
}

const mapSessionRow = rowToSessionRecord;
const mapBranchRow = rowToBranchRecord;
const mapRunRow = (row: Record<string, unknown>) => rowToRunRecord(row as never);
const mapEventRow = (row: Record<string, unknown>) => rowToAgentEventRecord(row as never);
const mapToolCallRow = (row: Record<string, unknown>) => rowToToolCallRecord(row as never);
const mapUsageRow = (row: Record<string, unknown>) => rowToUsageRecord(row as never);
const mapAgentDefinitionRow = rowToAgentDefinitionRecord;
const mapRetentionRow = rowToRetentionPolicy;
const mapMigrationRow = rowToMigrationRecord;

export { DEFAULT_POOL_MAX, DEFAULT_SCHEMA };
