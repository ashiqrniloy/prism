import {
  type AgentEventQuery,
  type MigrationQuery,
  type PersistencePage,
  type RetentionPolicyQuery,
  type RunQuery,
  type RunRecord,
  type SessionEntry,
  type SessionEntryQuery,
  type SessionQuery,
  type ToolCallQuery,
  type UsageQuery,
} from "@arnilo/prism";
import {
  agentEventQuery,
  migrationQuery,
  type PageSql,
  retentionPolicyQuery,
  runQuery,
  type SessionEntryRow,
  type StoreDriver,
  sessionEntryQuery,
  sessionRecordQuery,
  sqliteDialect,
  toKeysetPage,
  toolCallQuery,
  usageQuery,
} from "@arnilo/prism-extensions/store-codecs";
import type { SqlitePersistence } from "./persistence.js";
import { type SqliteStoreContext, sqliteRows } from "./store-context.js";

const {
  rowToAgentEventRecord,
  rowToMigrationRecord,
  rowToRetentionPolicy,
  rowToRunRecord,
  rowToSessionEntry,
  rowToSessionRecord,
  rowToToolCallRecord,
  rowToUsageRecord,
} = sqliteRows;

/** The ledger and session-record queries: each is one shared builder (`store-codecs`) run through the driver. */
export type SqliteQueries = Pick<
  SqlitePersistence,
  | "querySessions"
  | "queryEntries"
  | "queryRuns"
  | "queryEvents"
  | "queryToolCalls"
  | "queryUsage"
  | "queryRetentionPolicies"
  | "queryMigrations"
>;

export function createSqliteQueries(ctx: SqliteStoreContext): SqliteQueries {
  const { db, tables, maxPageSize } = ctx;
  const readPage = <T>(page: PageSql, mapRow: (row: Record<string, unknown>) => T) => readPageOn(ctx.driver, page, mapRow);
  return {
    async querySessions(query: SessionQuery): Promise<PersistencePage<ReturnType<typeof rowToSessionRecord>>> {
      return readPage(sessionRecordQuery(sqliteDialect, tables, query, maxPageSize), rowToSessionRecord);
    },

    async queryEntries(query: SessionEntryQuery): Promise<PersistencePage<SessionEntry>> {
      // Entry pages vary their text with the filter, so they are prepared per call rather than cached by `db.query`.
      const page = sessionEntryQuery(sqliteDialect, tables, query, maxPageSize);
      return toKeysetPage(page, db.prepare(page.sql).all(...page.params) as Record<string, unknown>[], (row) =>
        rowToSessionEntry(row as unknown as SessionEntryRow),
      );
    },

    async queryRuns(query: RunQuery): Promise<PersistencePage<RunRecord>> {
      return readPage(runQuery(sqliteDialect, tables, query, maxPageSize), mapRunRow);
    },

    async queryEvents(query: AgentEventQuery): Promise<PersistencePage<ReturnType<typeof rowToAgentEventRecord>>> {
      return readPage(agentEventQuery(sqliteDialect, tables, query, maxPageSize), mapEventRow);
    },

    async queryToolCalls(query: ToolCallQuery): Promise<PersistencePage<ReturnType<typeof rowToToolCallRecord>>> {
      return readPage(toolCallQuery(sqliteDialect, tables, query, maxPageSize), mapToolCallRow);
    },

    async queryUsage(query: UsageQuery): Promise<PersistencePage<ReturnType<typeof rowToUsageRecord>>> {
      return readPage(usageQuery(sqliteDialect, tables, query, maxPageSize), mapUsageRow);
    },

    async queryRetentionPolicies(query: RetentionPolicyQuery) {
      return readPage(retentionPolicyQuery(sqliteDialect, tables, query, maxPageSize), rowToRetentionPolicy);
    },

    async queryMigrations(query: MigrationQuery) {
      return readPage(migrationQuery(sqliteDialect, tables, query, maxPageSize), rowToMigrationRecord);
    },
  };
}

/** Runs a shared keyset page query through the driver (`db.query` caches the statement per text). */
export async function readPageOn<T>(
  driver: StoreDriver,
  page: PageSql,
  mapRow: (row: Record<string, unknown>) => T,
): Promise<PersistencePage<T>> {
  return toKeysetPage(page, await driver.all(page.sql, page.params), mapRow);
}

const mapRunRow = (row: Record<string, unknown>) => rowToRunRecord(row as never);
const mapEventRow = (row: Record<string, unknown>) => rowToAgentEventRecord(row as never);
const mapToolCallRow = (row: Record<string, unknown>) => rowToToolCallRecord(row as never);
const mapUsageRow = (row: Record<string, unknown>) => rowToUsageRecord(row as never);
