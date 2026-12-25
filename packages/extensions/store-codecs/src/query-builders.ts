/**
 * Plan 261 Task 15: the query text the SQLite and Postgres stores share, written once over a {@link StoreDialect}.
 * Each builder answers bound SQL (`{ sql, params }`); the store runs it on its own driver and maps the rows.
 * Table names come from {@link storeTables} (the stores' constants, qualified by the store) and column names are
 * literals here; every value from a query object is a bound parameter.
 */
import {
  type AgentEventQuery,
  assertSessionLinkFilter,
  assertSessionMetadataKey,
  type EvaluationQuery,
  type ExperimentReportQuery,
  type MigrationQuery,
  type OwnershipScope,
  type PersistencePage,
  type ResolvedSessionQueryLimits,
  type ResolvedSessionSearchQuery,
  type RetentionPolicyQuery,
  type RunFeedbackQuery,
  type RunQuery,
  resolveSessionListLimit,
  SESSION_SEARCH_WORKSPACE_METADATA_KEY,
  type SessionEntryQuery,
  type SessionListQuery,
  type SessionQuery,
  type ToolCallQuery,
  type UsageQuery,
} from "@arnilo/prism";
import { type SqlParams, type StoreDialect, sqlParams } from "./dialect.js";
import { decodeKeysetCursor, encodeKeysetCursor } from "./entry-cursor.js";
import { EvaluationStoreError } from "./evaluations.js";
import { feedbackHoldKeys, heldSql, notHeldSql } from "./holds.js";
import { storePageLimit } from "./lifecycle.js";
import { ownershipColumns } from "./query-semantics.js";
import { runFeedbackPageLimit } from "./run-feedback.js";
import { SESSION_LINK_COLUMN_NAMES, sessionLinkFilterColumns } from "./search.js";

/** A statement and its positional parameters, in the dialect's placeholder style. */
export interface BoundSql {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * A keyset page query: `limit + 1` rows are requested, and `sortKey`/`idKey` name the row fields the next
 * cursor is read from (see {@link toKeysetPage}).
 */
export interface PageSql extends BoundSql {
  readonly limit: number;
  readonly sortKey: string;
  readonly idKey: string;
}

/** The store tables the shared builders read, by role. */
export interface StoreTables {
  readonly sessions: string;
  readonly entries: string;
  readonly runs: string;
  readonly events: string;
  readonly toolCalls: string;
  readonly toolResults: string;
  readonly usage: string;
  readonly feedback: string;
  readonly evaluations: string;
  readonly experiments: string;
  readonly retentionPolicies: string;
  /** What the hold checks read: the legal-hold table, or a view with its kind, id and end-date columns. */
  readonly holds: string;
  readonly migrations: string;
}

const STORE_TABLE_NAMES = {
  sessions: "prism_sessions",
  entries: "prism_session_entries",
  runs: "prism_runs",
  events: "prism_agent_events",
  toolCalls: "prism_tool_calls",
  toolResults: "prism_tool_results",
  usage: "prism_usage",
  feedback: "prism_run_feedback",
  evaluations: "prism_evaluations",
  experiments: "prism_experiment_reports",
  retentionPolicies: "prism_retention_policies",
  holds: "prism_legal_holds",
  migrations: "prism_migrations",
} as const satisfies StoreTables;

/** The store tables, each name passed through `qualify` (identity for SQLite, the schema-qualified name for Postgres). */
export function storeTables(qualify: (table: string) => string = (table) => table): StoreTables {
  return Object.freeze(
    Object.fromEntries(Object.entries(STORE_TABLE_NAMES).map(([role, table]) => [role, qualify(table)])) as unknown as StoreTables,
  );
}

type Order = "asc" | "desc" | undefined;

/** The paging and owner fields every keyset page query carries. */
export interface KeysetQuery extends OwnershipScope {
  readonly cursor?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
}

/** `column IN (…)` over bound values; an empty list matches nothing. */
function inList(params: SqlParams, column: string, values: readonly unknown[]): string {
  return values.length ? `${column} IN (${values.map((value) => params.bind(value)).join(", ")})` : "1 = 0";
}

/** Rows strictly after the cursor in `order`: `(sort > ? OR (sort = ? AND id > ?))`, so the `(sort, id)` index serves it. */
function keysetAfter(params: SqlParams, order: Order, sortColumn: string, idColumn: string, cursor: string): string {
  const { timestamp, id } = decodeKeysetCursor(cursor);
  const op = order === "desc" ? "<" : ">";
  return `(${sortColumn} ${op} ${params.bind(timestamp)} OR (${sortColumn} = ${params.bind(timestamp)} AND ${idColumn} ${op} ${params.bind(id)}))`;
}

/** `col = ?` for each named owner key (unnamed keys are unscoped). */
function ownerFilters(params: SqlParams, scope: OwnershipScope, alias = ""): string[] {
  return ownershipColumns(scope).map(([column, value]) => `${alias}${column} = ${params.bind(value)}`);
}

/** Exact owner match where an unnamed key means `NULL` (evaluations and experiment reports). */
function exactOwnerFilters(params: SqlParams, scope: OwnershipScope): string[] {
  return (
    [
      ["tenant_id", scope.tenantId],
      ["account_id", scope.accountId],
      ["user_id", scope.userId],
    ] as const
  ).map(([column, value]) => (value === undefined ? `${column} IS NULL` : `${column} = ${params.bind(value)}`));
}

/**
 * `SELECT * FROM table` with `filters`, the query's owner columns and its keyset cursor, ordered by
 * `(sortColumn, idColumn)` and limited to `limit + 1` rows. The limit is `storePageLimit(query.limit, maxPageSize)`
 * unless the caller already resolved one.
 */
export function tablePageQuery(
  params: SqlParams,
  table: string,
  query: KeysetQuery,
  filters: readonly string[],
  options: { readonly sortColumn: string; readonly idColumn?: string; readonly maxPageSize: number; readonly limit?: number },
): PageSql {
  const idColumn = options.idColumn ?? "id";
  const limit = options.limit ?? storePageLimit(query.limit, options.maxPageSize);
  const order = query.order === "desc" ? "DESC" : "ASC";
  const all = [...filters, ...ownerFilters(params, query)];
  if (query.cursor) all.push(keysetAfter(params, query.order, options.sortColumn, idColumn, query.cursor));
  const where = all.length ? `WHERE ${all.join(" AND ")}` : "";
  const sql = `SELECT * FROM ${table} ${where}
       ORDER BY ${options.sortColumn} ${order}, ${idColumn} ${order}
       LIMIT ${params.bind(limit + 1)}`;
  return { sql, params: params.values, limit, sortKey: options.sortColumn, idKey: idColumn };
}

/** The page for rows a {@link PageSql} returned: at most `limit` items and the cursor after the last one. */
export function toKeysetPage<R extends object, T>(page: PageSql, rows: readonly R[], mapRow: (row: R) => T): PersistencePage<T> {
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  const last = pageRows.at(-1) as Record<string, unknown> | undefined;
  return {
    items: pageRows.map(mapRow),
    nextCursor: hasMore && last ? encodeKeysetCursor(String(last[page.sortKey]), String(last[page.idKey])) : undefined,
  };
}

const MAX_EVALUATION_PAGE_SIZE = 1000;
const DEFAULT_EVALUATION_PAGE_SIZE = 100;

function evaluationPageLimit(query: { readonly limit?: number; readonly order?: string }): number {
  const limit = query.limit ?? DEFAULT_EVALUATION_PAGE_SIZE;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_EVALUATION_PAGE_SIZE ||
    (query.order !== undefined && query.order !== "asc" && query.order !== "desc")
  ) {
    throw new EvaluationStoreError("Invalid evaluation page limit or order");
  }
  return limit;
}

/** `EvaluationStore.query`: exact owner, the id filters, any of `status`; newest or oldest first by `created_at`. */
export function evaluationQuery(dialect: StoreDialect, tables: StoreTables, query: EvaluationQuery = {}): PageSql {
  const limit = evaluationPageLimit(query);
  const params = sqlParams(dialect);
  const filters = exactOwnerFilters(params, query);
  for (const [key, column] of [
    ["id", "id"],
    ["scorerId", "scorer_id"],
    ["sessionId", "session_id"],
    ["runId", "run_id"],
    ["experimentId", "experiment_id"],
    ["datasetId", "dataset_id"],
    ["itemId", "item_id"],
  ] as const) {
    if (query[key] !== undefined) filters.push(`${column} = ${params.bind(query[key])}`);
  }
  if (query.status !== undefined) filters.push(inList(params, "status", Array.isArray(query.status) ? query.status : [query.status]));
  return tablePageQuery(params, tables.evaluations, { cursor: query.cursor, order: query.order, limit }, filters, {
    sortColumn: "created_at",
    maxPageSize: MAX_EVALUATION_PAGE_SIZE,
    limit,
  });
}

/** `ExperimentReportStore.query`: exact owner, the dataset filters, and `manifestMatch` (an undefined value matches nothing). */
export function experimentReportQuery(dialect: StoreDialect, tables: StoreTables, query: ExperimentReportQuery = {}): PageSql {
  const limit = evaluationPageLimit(query);
  const params = sqlParams(dialect);
  const filters = exactOwnerFilters(params, query);
  for (const [key, column] of [
    ["id", "id"],
    ["datasetId", "dataset_id"],
    ["datasetVersion", "dataset_version"],
    ["datasetContentHash", "dataset_content_hash"],
  ] as const) {
    if (query[key] !== undefined) filters.push(`${column} = ${params.bind(query[key])}`);
  }
  for (const [key, value] of Object.entries(query.manifestMatch ?? {})) {
    filters.push(value === undefined ? "1 = 0" : dialect.jsonMemberEquals(params, "record", "manifest", key, value));
  }
  return tablePageQuery(params, tables.experiments, { cursor: query.cursor, order: query.order, limit }, filters, {
    sortColumn: "created_at",
    maxPageSize: MAX_EVALUATION_PAGE_SIZE,
    limit,
  });
}

/** `RunFeedbackStore.query` (ownership already required by the caller): an unnamed account or user is `NULL`. */
export function runFeedbackQuery(dialect: StoreDialect, tables: StoreTables, query: RunFeedbackQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.accountId === undefined) filters.push("account_id IS NULL");
  if (query.userId === undefined) filters.push("user_id IS NULL");
  if (query.runId) filters.push(`run_id = ${params.bind(query.runId)}`);
  if (query.sessionId) filters.push(`session_id = ${params.bind(query.sessionId)}`);
  if (query.traceId) filters.push(`trace_id = ${params.bind(query.traceId)}`);
  if (query.rating !== undefined) filters.push(`rating = ${params.bind(query.rating)}`);
  if (query.scorerId) filters.push(dialect.jsonArrayHas(params, "scorer_ids", query.scorerId));
  if (query.evaluationId) filters.push(dialect.jsonArrayHas(params, "evaluation_ids", query.evaluationId));
  if (query.tag) filters.push(dialect.jsonArrayHas(params, "tags", query.tag));
  if (query.fromCreatedAt) filters.push(`created_at >= ${params.bind(query.fromCreatedAt)}`);
  if (query.toCreatedAt) filters.push(`created_at <= ${params.bind(query.toCreatedAt)}`);
  const limit = runFeedbackPageLimit(query.limit, maxPageSize);
  return tablePageQuery(params, tables.feedback, { ...query, limit }, filters, { sortColumn: "created_at", maxPageSize, limit });
}

/** The run a feedback append points at, matched on its exact owner: parameters `[runId, tenantId, accountId|null, userId|null]`. */
export function runFeedbackRunSql(dialect: StoreDialect, tables: StoreTables): string {
  const p = dialect.param;
  return `SELECT id, session_id, trace_id, tenant_id, account_id, user_id FROM ${tables.runs} WHERE id = ${p(1)} AND tenant_id = ${p(2)} AND ${dialect.nullSafeEq("account_id", p(3))} AND ${dialect.nullSafeEq("user_id", p(4))} LIMIT 1`;
}

const feedbackOwnerWhere = ({ param: p, nullSafeEq }: StoreDialect) =>
  `id = ${p(1)} AND tenant_id = ${p(2)} AND ${nullSafeEq("account_id", p(3))} AND ${nullSafeEq("user_id", p(4))}`;

/**
 * Delete one feedback record on its exact owner, unless a legal hold covers it, its run or its session: parameters
 * `[id, tenantId, accountId|null, userId|null]`. When it removes no row, {@link runFeedbackHeldSql} (same
 * parameters) tells a held record from an absent one.
 */
export function runFeedbackDeleteSql(dialect: StoreDialect, tables: StoreTables): string {
  return `DELETE FROM ${tables.feedback} WHERE ${feedbackOwnerWhere(dialect)} AND ${notHeldSql(dialect, tables.holds, feedbackHoldKeys(tables.feedback))}`;
}

/** Selects one row when the feedback record exists on its exact owner and a legal hold covers it. */
export function runFeedbackHeldSql(dialect: StoreDialect, tables: StoreTables): string {
  return `SELECT 1 FROM ${tables.feedback} WHERE ${feedbackOwnerWhere(dialect)} AND ${heldSql(dialect, tables.holds, feedbackHoldKeys(tables.feedback))}`;
}

/** `querySessions`: session records by id and metadata key, oldest first by `created_at`. */
export function sessionRecordQuery(dialect: StoreDialect, tables: StoreTables, query: SessionQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.id) filters.push(`id = ${params.bind(query.id)}`);
  if (query.metadataKey !== undefined) filters.push(dialect.jsonHasKey(params, "metadata", assertSessionMetadataKey(query.metadataKey)));
  return tablePageQuery(params, tables.sessions, query, filters, { sortColumn: "created_at", maxPageSize });
}

/** `queryRuns`: by session, branch and any of `status`, by `started_at`. */
export function runQuery(dialect: StoreDialect, tables: StoreTables, query: RunQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.sessionId) filters.push(`session_id = ${params.bind(query.sessionId)}`);
  if (query.traceId) filters.push(`trace_id = ${params.bind(query.traceId)}`);
  if (query.branchId) filters.push(`branch_id = ${params.bind(query.branchId)}`);
  if (query.status) filters.push(inList(params, "status", Array.isArray(query.status) ? query.status : [query.status]));
  return tablePageQuery(params, tables.runs, query, filters, { sortColumn: "started_at", maxPageSize });
}

/** `queryEvents`: by session, run and any of `type`, by `timestamp`. */
export function agentEventQuery(dialect: StoreDialect, tables: StoreTables, query: AgentEventQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.sessionId) filters.push(`session_id = ${params.bind(query.sessionId)}`);
  if (query.runId) filters.push(`run_id = ${params.bind(query.runId)}`);
  if (query.type) filters.push(inList(params, "type", Array.isArray(query.type) ? query.type : [query.type]));
  return tablePageQuery(params, tables.events, query, filters, { sortColumn: "timestamp", maxPageSize });
}

/** `queryToolCalls`: by session, run and tool name, by `started_at`. */
export function toolCallQuery(dialect: StoreDialect, tables: StoreTables, query: ToolCallQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.sessionId) filters.push(`session_id = ${params.bind(query.sessionId)}`);
  if (query.runId) filters.push(`run_id = ${params.bind(query.runId)}`);
  if (query.name) filters.push(`name = ${params.bind(query.name)}`);
  return tablePageQuery(params, tables.toolCalls, query, filters, { sortColumn: "started_at", maxPageSize });
}

/** `queryUsage`: by session, run, scope, turn and attempt, by `recorded_at`. */
export function usageQuery(dialect: StoreDialect, tables: StoreTables, query: UsageQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.sessionId) filters.push(`session_id = ${params.bind(query.sessionId)}`);
  if (query.runId) filters.push(`run_id = ${params.bind(query.runId)}`);
  if (query.scope) filters.push(`scope = ${params.bind(query.scope)}`);
  if (query.turn !== undefined) filters.push(`turn = ${params.bind(query.turn)}`);
  if (query.attempt !== undefined) filters.push(`attempt = ${params.bind(query.attempt)}`);
  return tablePageQuery(params, tables.usage, query, filters, { sortColumn: "recorded_at", maxPageSize });
}

/** `queryRetentionPolicies`: by name, by `created_at`. */
export function retentionPolicyQuery(
  dialect: StoreDialect,
  tables: StoreTables,
  query: RetentionPolicyQuery,
  maxPageSize: number,
): PageSql {
  const params = sqlParams(dialect);
  const filters = query.name ? [`name = ${params.bind(query.name)}`] : [];
  return tablePageQuery(params, tables.retentionPolicies, query, filters, { sortColumn: "created_at", maxPageSize });
}

/** `queryMigrations`: by name and version, by `applied_at`. */
export function migrationQuery(dialect: StoreDialect, tables: StoreTables, query: MigrationQuery, maxPageSize: number): PageSql {
  const params = sqlParams(dialect);
  const filters: string[] = [];
  if (query.name) filters.push(`name = ${params.bind(query.name)}`);
  if (query.version) filters.push(`version = ${params.bind(query.version)}`);
  return tablePageQuery(params, tables.migrations, query, filters, { sortColumn: "applied_at", maxPageSize });
}

/** `EXISTS` over the session row that owns `sessionColumn`, on the named owner keys; empty when no key is named. */
function sessionOwnerExists(params: SqlParams, tables: StoreTables, scope: OwnershipScope, sessionColumn: string): string | undefined {
  const owner = ownerFilters(params, scope, "s.");
  return owner.length ? `EXISTS (SELECT 1 FROM ${tables.sessions} s WHERE s.id = ${sessionColumn} AND ${owner.join(" AND ")})` : undefined;
}

/**
 * `queryEntries`: entries by session, run, parent, kind and time, owner-scoped through the session row, by
 * `(timestamp, id)`. With `leafId`, only the leaf and its ancestors (the dialect's branch walk; the owner check
 * sits on the seed row).
 */
export function sessionEntryQuery(dialect: StoreDialect, tables: StoreTables, query: SessionEntryQuery, maxPageSize: number): PageSql {
  if (query.leafId !== undefined && !query.sessionId) throw new TypeError("leafId requires sessionId");
  const limit = storePageLimit(query.limit, maxPageSize);
  const params = sqlParams(dialect);
  let branchSql = "";
  if (query.leafId !== undefined) {
    const seed = `seed.id = ${params.bind(query.leafId)} AND seed.session_id = ${params.bind(query.sessionId)}`;
    const owner = sessionOwnerExists(params, tables, query, "seed.session_id");
    branchSql = dialect.ancestorsCte(tables.entries, owner ? `${seed} AND ${owner}` : seed, params.bind(query.sessionId));
  }
  const filters: string[] = [];
  if (query.sessionId) filters.push(`e.session_id = ${params.bind(query.sessionId)}`);
  if (query.runId) filters.push(`e.run_id = ${params.bind(query.runId)}`);
  if (query.parentId) filters.push(`e.parent_id = ${params.bind(query.parentId)}`);
  if (query.leafId === undefined) {
    const owner = sessionOwnerExists(params, tables, query, "e.session_id");
    if (owner) filters.push(owner);
  }
  if (query.kind) filters.push(Array.isArray(query.kind) ? inList(params, "e.kind", query.kind) : `e.kind = ${params.bind(query.kind)}`);
  if (query.fromTimestamp) filters.push(`e.timestamp >= ${params.bind(query.fromTimestamp)}`);
  if (query.toTimestamp) filters.push(`e.timestamp <= ${params.bind(query.toTimestamp)}`);
  if (query.cursor !== undefined) filters.push(keysetAfter(params, query.order, "e.timestamp", "e.id", query.cursor));
  const order = query.order === "desc" ? "DESC" : "ASC";
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const sql = `${branchSql} SELECT e.* FROM ${tables.entries} e ${query.leafId !== undefined ? "JOIN branch_path bp ON bp.id = e.id" : ""} ${where}
         ORDER BY e.timestamp ${order}, e.id ${order}
         LIMIT ${params.bind(limit + 1)}`;
  return { sql, params: params.values, limit, sortKey: "timestamp", idKey: "id" };
}

/**
 * `listSessions`: sessions with at least one entry, on the owner columns and the link filter, newest first by
 * `(updated_at, id)` unless `order` is `asc`. Rows carry `session_id`, `created_at`, `updated_at`, `metadata`
 * and the link columns; the leaf and message count are the store's per-page reads.
 */
export function sessionListQuery(
  dialect: StoreDialect,
  tables: StoreTables,
  query: SessionListQuery,
  limits: ResolvedSessionQueryLimits,
): PageSql {
  const limit = resolveSessionListLimit(query, limits);
  const order = query.order ?? "desc";
  if (order !== "asc" && order !== "desc") throw new TypeError('SessionListQuery.order must be "asc" or "desc"');
  assertSessionLinkFilter(query);
  const params = sqlParams(dialect);
  const filters = [
    `EXISTS (SELECT 1 FROM ${tables.entries} present WHERE present.session_id = s.id)`,
    ...ownerFilters(params, query, "s."),
  ];
  if (query.suspended === true) filters.push("s.suspended_at IS NOT NULL");
  for (const [column, value] of sessionLinkFilterColumns(query)) filters.push(`s.${column} = ${params.bind(value)}`);
  if (query.cursor !== undefined) filters.push(keysetAfter(params, order, "s.updated_at", "s.id", query.cursor));
  const direction = order === "asc" ? "ASC" : "DESC";
  const sql = `SELECT s.id AS session_id, s.created_at, s.updated_at, s.suspended_at, s.metadata, ${SESSION_LINK_COLUMN_NAMES.map((column) => `s.${column}`).join(", ")}
       FROM ${tables.sessions} s
       WHERE ${filters.join(" AND ")}
       ORDER BY s.updated_at ${direction}, s.id ${direction}
       LIMIT ${params.bind(limit + 1)}`;
  return { sql, params: params.values, limit, sortKey: "updated_at", idKey: "session_id" };
}

/**
 * The part of a `searchSessions` statement after its `FROM … JOIN` (alias `s` for the session row): the owner,
 * link, workspace, time, label, summary, provider, model and (with no text query) kind filters, the keyset
 * cursor, the order and `LIMIT limit + 1`. The text match itself (FTS5 / tsvector) and the select list stay per
 * dialect; bind their parameters into `params` first so the numbering follows the text.
 */
export function sessionSearchTail(params: SqlParams, tables: StoreTables, q: ResolvedSessionSearchQuery): string {
  const { dialect } = params;
  const filters = ownerFilters(params, q, "s.");
  for (const [column, value] of sessionLinkFilterColumns(q)) filters.push(`s.${column} = ${params.bind(value)}`);
  if (q.workspaceRoot) {
    filters.push(`${dialect.jsonText("s.metadata", SESSION_SEARCH_WORKSPACE_METADATA_KEY)} = ${params.bind(q.workspaceRoot)}`);
  }
  if (q.fromUpdatedAt) filters.push(`s.updated_at >= ${params.bind(q.fromUpdatedAt)}`);
  if (q.toUpdatedAt) filters.push(`s.updated_at <= ${params.bind(q.toUpdatedAt)}`);
  if (q.label) {
    filters.push(
      `EXISTS (SELECT 1 FROM ${tables.entries} e WHERE e.session_id = s.id AND ${dialect.contains(params, "e.label", q.label)})`,
    );
  }
  if (q.summary) {
    filters.push(
      `EXISTS (SELECT 1 FROM ${tables.entries} e WHERE e.session_id = s.id AND ${dialect.contains(params, "e.summary", q.summary)})`,
    );
  }
  if (q.provider)
    filters.push(`EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.session_id = s.id AND r.provider = ${params.bind(q.provider)})`);
  if (q.model) {
    filters.push(
      `EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.session_id = s.id AND ${dialect.jsonText("r.model", "model")} = ${params.bind(q.model)})`,
    );
  }
  if (!q.query && q.kind) {
    filters.push(`EXISTS (SELECT 1 FROM ${tables.entries} k WHERE k.session_id = s.id AND ${inList(params, "k.kind", q.kind)})`);
  }
  if (q.cursor) filters.push(keysetAfter(params, q.order, "s.updated_at", "s.id", q.cursor));
  const order = q.order === "asc" ? "ASC" : "DESC";
  return `${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
     ORDER BY s.updated_at ${order}, s.id ${order}
     LIMIT ${params.bind(q.limit + 1)}`;
}
