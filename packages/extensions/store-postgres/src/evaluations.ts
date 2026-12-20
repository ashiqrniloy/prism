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
  evaluationQuery,
  experimentReportQuery,
  rowToRunFeedbackRecord as mapFeedbackRow,
  type PageSql,
  postgresDialect,
  prepareEvaluationRecord,
  prepareExperimentReportRecord,
  prepareRunFeedback,
  RunFeedbackError,
  requireRunFeedbackOwnership,
  runFeedbackDeleteSql,
  runFeedbackQuery,
  runFeedbackRunSql,
} from "@arnilo/prism-extensions/store-codecs";
import { qualifyTable } from "./identifiers.js";
import type { PostgresPersistence } from "./persistence.js";
import { readPageOn } from "./queries.js";
import { type PostgresStoreContext } from "./store-context.js";

/** Evaluations, experiment reports and run feedback. */
export type PostgresEvaluationStores = Pick<PostgresPersistence, "evaluations" | "experiments" | "feedback">;

export function createPostgresEvaluationStores(ctx: PostgresStoreContext): PostgresEvaluationStores {
  const { pool, schema, tables, maxPageSize, options } = ctx;
  const feedbackTable = tables.feedback;
  const readPage = <T>(page: PageSql, mapRow: (row: Record<string, unknown>) => T) => readPageOn(ctx.driver, page, mapRow);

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
      return await readPage(evaluationQuery(postgresDialect, tables, query), (row) =>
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
      return readPage(runFeedbackQuery(postgresDialect, tables, query, maxPageSize), mapFeedbackRow);
    },
    async delete(input) {
      input.signal?.throwIfAborted();
      const ownership = requireRunFeedbackOwnership(input);
      const result = await pool.query(runFeedbackDeleteSql(postgresDialect, tables), [
        input.id,
        ownership.tenantId,
        ownership.accountId ?? null,
        ownership.userId ?? null,
      ]);
      return Boolean(result.rowCount);
    },
  };

  return { evaluations, experiments, feedback };
}
