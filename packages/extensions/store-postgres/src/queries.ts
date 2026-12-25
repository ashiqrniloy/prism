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
  type ContentTable,
  contentPage,
  migrationQuery,
  type PageSql,
  postgresDialect,
  retentionPolicyQuery,
  runQuery,
  type SessionEntryRow,
  type StoreDriver,
  sessionEntryQuery,
  sessionRecordQuery,
  toKeysetPage,
  toolCallQuery,
  usageQuery,
} from "@arnilo/prism-extensions/store-codecs";
import type { PostgresPersistence } from "./persistence.js";
import { type PostgresStoreContext, postgresRows } from "./store-context.js";

const {
  rowToAgentEventRecord,
  rowToMigrationRecord,
  rowToRetentionPolicy,
  rowToRunRecord,
  rowToSessionEntry,
  rowToSessionRecord,
  rowToToolCallRecord,
  rowToUsageRecord,
} = postgresRows;

/** The ledger and session-record queries: each is one shared builder (`store-codecs`) run through the driver. */
export type PostgresQueries = Pick<
  PostgresPersistence,
  | "querySessions"
  | "queryEntries"
  | "queryRuns"
  | "queryEvents"
  | "queryToolCalls"
  | "queryUsage"
  | "queryRetentionPolicies"
  | "queryMigrations"
>;

export function createPostgresQueries(ctx: PostgresStoreContext): PostgresQueries {
  const { tables, maxPageSize } = ctx;
  // The reads that may be a little old. Runs, entries and sessions stay on the primary: crash recovery reads them.
  const replica = { driver: ctx.readDriver, codec: ctx.codec };
  const readPage = <T>(page: PageSql, mapRow: (row: Record<string, unknown>) => T) => readPageOn(ctx.driver, page, mapRow);
  const readContent = <T>(table: ContentTable, page: PageSql, mapRow: (row: Record<string, unknown>) => T) =>
    readContentPageOn(ctx, table, page, mapRow);
  return {
    async querySessions(query: SessionQuery) {
      return readPage(sessionRecordQuery(postgresDialect, tables, query, maxPageSize), rowToSessionRecord);
    },

    async queryEntries(query: SessionEntryQuery): Promise<PersistencePage<SessionEntry>> {
      return readContent("prism_session_entries", sessionEntryQuery(postgresDialect, tables, query, maxPageSize), (row) =>
        rowToSessionEntry(row as unknown as SessionEntryRow),
      );
    },

    async queryRuns(query: RunQuery): Promise<PersistencePage<RunRecord>> {
      return readContent("prism_runs", runQuery(postgresDialect, tables, query, maxPageSize), mapRunRow);
    },

    async queryEvents(query: AgentEventQuery) {
      return readContentPageOn(replica, "prism_agent_events", agentEventQuery(postgresDialect, tables, query, maxPageSize), mapEventRow);
    },

    async queryToolCalls(query: ToolCallQuery) {
      return readContentPageOn(replica, "prism_tool_calls", toolCallQuery(postgresDialect, tables, query, maxPageSize), mapToolCallRow);
    },

    async queryUsage(query: UsageQuery) {
      return readPageOn(ctx.readDriver, usageQuery(postgresDialect, tables, query, maxPageSize), mapUsageRow);
    },

    async queryRetentionPolicies(query: RetentionPolicyQuery) {
      return readPage(retentionPolicyQuery(postgresDialect, tables, query, maxPageSize), rowToRetentionPolicy);
    },

    async queryMigrations(query: MigrationQuery) {
      return readPage(migrationQuery(postgresDialect, tables, query, maxPageSize), rowToMigrationRecord);
    },
  };
}

/** Runs a shared keyset page query through the driver. */
export async function readPageOn<T>(
  driver: StoreDriver,
  page: PageSql,
  mapRow: (row: Record<string, unknown>) => T,
): Promise<PersistencePage<T>> {
  return toKeysetPage(page, await driver.all(page.sql, page.params), mapRow);
}

/** {@link readPageOn} for a table with encrypted columns. */
export async function readContentPageOn<T>(
  { driver, codec }: Pick<PostgresStoreContext, "driver" | "codec">,
  table: ContentTable,
  page: PageSql,
  mapRow: (row: Record<string, unknown>) => T,
): Promise<PersistencePage<T>> {
  return contentPage(codec, table, page, await driver.all(page.sql, page.params), mapRow);
}

const mapRunRow = (row: Record<string, unknown>) => rowToRunRecord(row as never);
const mapEventRow = (row: Record<string, unknown>) => rowToAgentEventRecord(row as never);
const mapToolCallRow = (row: Record<string, unknown>) => rowToToolCallRecord(row as never);
const mapUsageRow = (row: Record<string, unknown>) => rowToUsageRecord(row as never);
