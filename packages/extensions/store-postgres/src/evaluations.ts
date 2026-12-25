import {
  type EvaluationQuery,
  type EvaluationStore,
  type ExperimentReportQuery,
  type ExperimentReportStore,
  type RunFeedbackQuery,
  type RunFeedbackStore,
} from "@arnilo/prism";
import {
  EvaluationStoreError,
  encodeRow,
  evaluationQuery,
  experimentReportQuery,
  heldError,
  rowToRunFeedbackRecord as mapFeedbackRow,
  type PageSql,
  plainRow,
  postgresDialect,
  prepareEvaluationRecord,
  prepareExperimentReportRecord,
  prepareRunFeedback,
  RunFeedbackError,
  requireRunFeedbackOwnership,
  runFeedbackDeleteSql,
  runFeedbackHeldSql,
  runFeedbackQuery,
  runFeedbackRunSql,
} from "@arnilo/prism-extensions/store-codecs";
import { lockPostgresHolds } from "./hold-lock.js";
import { qualifyTable } from "./identifiers.js";
import type { PostgresPersistence } from "./persistence.js";
import { readContentPageOn, readPageOn } from "./queries.js";
import { type PostgresStoreContext } from "./store-context.js";

/** Evaluations, experiment reports and run feedback. */
export type PostgresEvaluationStores = Pick<PostgresPersistence, "evaluations" | "experiments" | "feedback">;

export function createPostgresEvaluationStores(ctx: PostgresStoreContext): PostgresEvaluationStores {
  const { pool, schema, tables, maxPageSize, options, codec } = ctx;
  const feedbackTable = tables.feedback;
  const readPage = <T>(page: PageSql, mapRow: (row: Record<string, unknown>) => T) => readPageOn(ctx.driver, page, mapRow);

  const evaluations: EvaluationStore = {
    async append(input) {
      const record = prepareEvaluationRecord(input, { redactor: options.evaluationRedactor });
      const plain = { id: record.id, tenant_id: record.tenantId ?? null, record: JSON.stringify(record) };
      const row = codec ? await encodeRow(codec, "prism_evaluations", plain) : plain;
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
          row.record,
        ],
      );
    },
    async query(query: EvaluationQuery = {}) {
      query.signal?.throwIfAborted();
      return await readContentPageOn(ctx, "prism_evaluations", evaluationQuery(postgresDialect, tables, query), (row) =>
        prepareEvaluationRecord(JSON.parse(String(row.record))),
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
      return await readPage(experimentReportQuery(postgresDialect, tables, query), (row) =>
        prepareExperimentReportRecord(JSON.parse(String(row.record))),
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
          const result = await pool.query(runFeedbackRunSql(postgresDialect, tables), [
            runId,
            ownership.tenantId,
            ownership.accountId ?? null,
            ownership.userId ?? null,
          ]);
          const row = result.rows[0] as Record<string, unknown> | undefined;
          return row
            ? {
                runId: String(row.id),
                sessionId: String(row.session_id),
                ...(row.trace_id === null || row.trace_id === undefined ? {} : { traceId: String(row.trace_id) }),
                tenantId: String(row.tenant_id),
                accountId: row.account_id === null ? undefined : String(row.account_id),
                userId: row.user_id === null ? undefined : String(row.user_id),
              }
            : false;
        },
      });
      const plain = {
        id: record.id,
        tenant_id: record.tenantId ?? null,
        comment: record.comment ?? null,
        metadata: record.metadata === undefined ? null : JSON.stringify(record.metadata),
      };
      const content = codec ? await encodeRow(codec, "prism_run_feedback", plain) : plainRow("prism_run_feedback", plain);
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
          content.comment,
          JSON.stringify(record.tags),
          JSON.stringify(record.scorerIds),
          JSON.stringify(record.evaluationIds),
          record.createdAt,
          record.createdBy ?? null,
          record.tenantId,
          record.accountId ?? null,
          record.userId ?? null,
          content.metadata,
        ],
      );
      return record;
    },
    async query(query: RunFeedbackQuery) {
      requireRunFeedbackOwnership(query);
      query.signal?.throwIfAborted();
      return readContentPageOn(ctx, "prism_run_feedback", runFeedbackQuery(postgresDialect, tables, query, maxPageSize), mapFeedbackRow);
    },
    async delete(input) {
      input.signal?.throwIfAborted();
      const ownership = requireRunFeedbackOwnership(input);
      const params = [input.id, ownership.tenantId, ownership.accountId ?? null, ownership.userId ?? null];
      return ctx.driver.transaction(async (tx) => {
        await lockPostgresHolds(tx, schema, "shared");
        if ((await tx.run(runFeedbackDeleteSql(postgresDialect, tables), params)).changes > 0) return true;
        if (await tx.get(runFeedbackHeldSql(postgresDialect, tables), params)) throw heldError("feedback", input.id);
        return false;
      });
    },
  };

  return { evaluations, experiments, feedback };
}
