import { randomUUID } from "node:crypto";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  assertPersistenceSchemaShape,
  createPersistenceMigrationContract,
  createPersistenceSchemaModel,
  PersistenceMigrationError,
  type PersistenceSchemaShape,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolClient } from "pg";
import {
  ADAPTER_INDEX_NAMES,
  buildMigration001Ddl,
  buildMigration002Ddl,
  buildMigration003Ddl,
  buildMigration004Ddl,
  buildMigration005Ddl,
  buildMigration006Ddl,
  buildMigration007Ddl,
  buildMigration008Ddl,
  buildMigration009Ddl,
  buildMigration010Ddl,
  buildMigration011Ddl,
  buildMigration012Ddl,
  buildMigration013Ddl,
  buildMigration014Ddl,
  buildMigration015Ddl,
  buildMigration016Ddl,
  buildMigration019Ddl,
  buildMigration020Ddl,
  buildMigration021Ddl,
  buildMigration022Ddl,
  buildMigration023Ddl,
  buildMigration024Ddl,
  buildMigration025Ddl,
  MIGRATION_017_UNWRITTEN_TABLES,
} from "./ddl.js";
import { beginWithoutTimeouts, inTransaction } from "./driver.js";
import { MIGRATION_LOCK_NAMESPACE, qualifyTable, schemaAdvisoryLockKey } from "./identifiers.js";

const MIGRATION_CONTRACT = createPersistenceMigrationContract();
type Queryable = Pick<Pool, "query"> | PoolClient;

/**
 * Each numbered step by name: a DDL builder for the schema, or a function for a step that checks data first.
 * `018_session_search_rowid` is SQLite-only (its FTS5 rowid map); the tsvector table deletes by an indexed session_id.
 */
const POSTGRES_MIGRATION_STEPS: Readonly<Record<string, (client: PoolClient, schema: string) => Promise<unknown>>> = {
  "001_init": (client, schema) => client.query(buildMigration001Ddl(schema)),
  "002_usage_scope": (client, schema) => client.query(buildMigration002Ddl(schema)),
  "003_run_feedback": (client, schema) => client.query(buildMigration003Ddl(schema)),
  "004_session_search": (client, schema) => client.query(buildMigration004Ddl(schema)),
  "005_lifecycle_hold_quota": (client, schema) => client.query(buildMigration005Ddl(schema)),
  "006_agent_event_source": (client, schema) => client.query(buildMigration006Ddl(schema)),
  "007_agent_event_retention_index": (client, schema) => client.query(buildMigration007Ddl(schema)),
  "008_session_version": (client, schema) => client.query(buildMigration008Ddl(schema)),
  "009_run_prompt_version": (client, schema) => client.query(buildMigration009Ddl(schema)),
  "010_session_links": (client, schema) => client.query(buildMigration010Ddl(schema)),
  "011_evaluations": (client, schema) => client.query(buildMigration011Ddl(schema)),
  "012_session_entry_linear": (client, schema) => client.query(buildMigration012Ddl(schema)),
  "013_session_entry_seq": (client, schema) => client.query(buildMigration013Ddl(schema)),
  "014_legal_hold_resource_index": (client, schema) => client.query(buildMigration014Ddl(schema)),
  "015_session_owner_columns": (client, schema) => client.query(buildMigration015Ddl(schema)),
  "016_store_services": (client, schema) => client.query(buildMigration016Ddl(schema)),
  "017_drop_unwritten_tables": applyMigration017,
  "018_session_search_rowid": async () => {},
  "019_run_trace_id": (client, schema) => client.query(buildMigration019Ddl(schema)),
  "020_session_suspended_marker": (client, schema) => client.query(buildMigration020Ddl(schema)),
  "021_policy_decisions": (client, schema) => client.query(buildMigration021Ddl(schema)),
  "022_legal_hold_expiry": (client, schema) => client.query(buildMigration022Ddl(schema)),
  "023_data_keys": (client, schema) => client.query(buildMigration023Ddl(schema)),
  "024_event_position": (client, schema) => client.query(buildMigration024Ddl(schema)),
  "025_tool_results": (client, schema) => client.query(buildMigration025Ddl(schema)),
};

/** Runs one migration step by name; a name with no step throws, so a contract step never applies silently. */
export async function runPostgresMigrationStep(client: PoolClient, schema: string, name: string): Promise<void> {
  const step = Object.hasOwn(POSTGRES_MIGRATION_STEPS, name) ? POSTGRES_MIGRATION_STEPS[name] : undefined;
  if (step === undefined) throw new Error(`Unknown migration step: ${name}`);
  await step(client, schema);
}

export async function applyPostgresMigrations(pool: Pool, schema: string): Promise<readonly AppliedPersistenceMigration[]> {
  // A step can rewrite a large table and waits for the open transactions of other processes: no timeout may stop it.
  return inTransaction(pool, migrate, beginWithoutTimeouts);

  async function migrate(client: PoolClient): Promise<readonly AppliedPersistenceMigration[]> {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [MIGRATION_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)]);
    let applied = await listAppliedMigrations(client, schema);
    const history = assertAppliedPersistenceMigrations(MIGRATION_CONTRACT, applied);
    if (history.legacyChecksums) {
      await assertPostgresSchemaReady(client, schema);
      await backfillLegacyChecksums(client, schema);
      applied = await listAppliedMigrations(client, schema);
    }
    for (const step of MIGRATION_CONTRACT.steps.slice(applied.length)) {
      await runPostgresMigrationStep(client, schema, step.name);
      await client.query(
        `INSERT INTO ${qualifyTable(schema, "prism_migrations")} (id, name, version, applied_at, applied_by, checksum)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          step.name,
          String(step.version),
          new Date(Date.now() + step.version).toISOString(),
          "prism-session-store-postgres",
          step.checksum,
        ],
      );
    }
    await assertPostgresSchemaReady(client, schema);
    applied = await listAppliedMigrations(client, schema);
    assertAppliedPersistenceMigrations(MIGRATION_CONTRACT, applied);
    return applied;
  }
}

/**
 * The schema is current, without changing it: for a role that may not run migrations. Only a schema that is not current
 * throws a `PersistenceMigrationError`; an unreachable database fails with its own error.
 */
export async function assertPostgresMigrated(pool: Pool, schema: string): Promise<void> {
  const applied = await listAppliedMigrations(pool, schema);
  assertAppliedPersistenceMigrations(MIGRATION_CONTRACT, applied);
  if (applied.length < MIGRATION_CONTRACT.steps.length) {
    throw new PersistenceMigrationError(
      `the schema has ${applied.length} of ${MIGRATION_CONTRACT.steps.length} migrations`,
      "ERR_PRISM_PERSISTENCE_MIGRATION",
    );
  }
  const shape = await readPostgresSchemaShape(pool, schema);
  try {
    assertPersistenceSchemaShape(shape, "postgres", createPersistenceSchemaModel());
  } catch (error) {
    throw new PersistenceMigrationError(error instanceof Error ? error.message : "unknown shape");
  }
}

/**
 * Migration 017 (Phase 21 Part I Task 5): inside the advisory-locked migration transaction, lock all
 * existing target tables against concurrent writes in deterministic order, verify every table is empty
 * before dropping any of them, then drop all five in FK-safe order (`prism_accounts` before
 * `prism_tenants`) without `CASCADE` so host-owned dependent objects are never dropped silently.
 */
async function applyMigration017(client: PoolClient, schema: string): Promise<void> {
  const existingResult = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename = ANY($2::text[])", [
    schema,
    [...MIGRATION_017_UNWRITTEN_TABLES],
  ]);
  const existing = new Set(existingResult.rows.map((row) => String(row.tablename)));
  const targets = MIGRATION_017_UNWRITTEN_TABLES.filter((table) => existing.has(table));
  if (targets.length === 0) return;

  for (const table of targets) {
    await client.query(`LOCK TABLE ${qualifyTable(schema, table)} IN ACCESS EXCLUSIVE MODE`);
  }

  const nonEmpty: string[] = [];
  for (const table of targets) {
    const row = await client.query(`SELECT 1 FROM ${qualifyTable(schema, table)} LIMIT 1`);
    if (row.rowCount && row.rowCount > 0) nonEmpty.push(table);
  }
  if (nonEmpty.length > 0) {
    throw new PersistenceMigrationError(
      `Cannot apply migration 017_drop_unwritten_tables: table(s) not empty (${nonEmpty.join(", ")}). Export and empty these tables before retrying the migration.`,
      "ERR_PRISM_PERSISTENCE_MIGRATION",
    );
  }

  for (const table of targets) {
    await client.query(`DROP TABLE IF EXISTS ${qualifyTable(schema, table)}`);
  }
}

export async function assertPostgresSchemaReady(source: Queryable, schema: string): Promise<void> {
  assertPersistenceSchemaShape(await readPostgresSchemaShape(source, schema), "postgres", createPersistenceSchemaModel());
}

async function listAppliedMigrations(source: Queryable, schema: string): Promise<AppliedPersistenceMigration[]> {
  const hasTable = await source.query("SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2 LIMIT 1", [
    schema,
    "prism_migrations",
  ]);
  if (hasTable.rowCount === 0) return [];
  const result = await source.query(
    `SELECT name, version, checksum FROM ${qualifyTable(schema, "prism_migrations")} ORDER BY applied_at ASC, id ASC`,
  );
  return result.rows.map((row) => ({
    name: String(row.name),
    version: String(row.version),
    checksum: row.checksum === null ? null : String(row.checksum),
  }));
}

async function backfillLegacyChecksums(source: Queryable, schema: string): Promise<void> {
  for (const step of MIGRATION_CONTRACT.steps) {
    await source.query(
      `UPDATE ${qualifyTable(schema, "prism_migrations")} SET checksum = $1 WHERE name = $2 AND version = $3 AND checksum IS NULL`,
      [step.checksum, step.name, String(step.version)],
    );
  }
}

async function readPostgresSchemaShape(source: Queryable, schema: string): Promise<PersistenceSchemaShape> {
  const tableNames = createPersistenceSchemaModel().tables.map((table) => table.name);
  const columnsResult = await source.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default, ordinal_position
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = ANY($2::text[])
     ORDER BY table_name, ordinal_position`,
    [schema, tableNames],
  );
  const constraintsResult = await source.query(
    `SELECT table_class.relname AS table_name, constraint_row.contype,
            array_agg(column_row.attname ORDER BY key_row.ordinality) FILTER (WHERE column_row.attname IS NOT NULL) AS columns,
            reference_class.relname AS references_table,
            array_agg(reference_column.attname ORDER BY key_row.ordinality) FILTER (WHERE reference_column.attname IS NOT NULL) AS references_columns
     FROM pg_constraint constraint_row
     JOIN pg_class table_class ON table_class.oid = constraint_row.conrelid
     JOIN pg_namespace namespace_row ON namespace_row.oid = table_class.relnamespace
     LEFT JOIN pg_class reference_class ON reference_class.oid = constraint_row.confrelid
     LEFT JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY AS key_row(attribute_number, ordinality) ON true
     LEFT JOIN pg_attribute column_row ON column_row.attrelid = table_class.oid AND column_row.attnum = key_row.attribute_number
     LEFT JOIN LATERAL unnest(constraint_row.confkey) WITH ORDINALITY AS reference_key(attribute_number, ordinality) ON reference_key.ordinality = key_row.ordinality
     LEFT JOIN pg_attribute reference_column ON reference_column.attrelid = reference_class.oid AND reference_column.attnum = reference_key.attribute_number
     WHERE namespace_row.nspname = $1 AND table_class.relname = ANY($2::text[]) AND constraint_row.contype IN ('p', 'u', 'f')
     GROUP BY table_class.relname, constraint_row.contype, reference_class.relname, constraint_row.oid
     ORDER BY table_class.relname, constraint_row.oid`,
    [schema, tableNames],
  );
  const indexesResult = await source.query(
    `SELECT index_class.relname AS name, table_class.relname AS table_name, index_row.indisunique AS unique,
            array_agg(column_row.attname ORDER BY key_row.ordinality) AS columns
     FROM pg_index index_row
     JOIN pg_class index_class ON index_class.oid = index_row.indexrelid
     JOIN pg_class table_class ON table_class.oid = index_row.indrelid
     JOIN pg_namespace namespace_row ON namespace_row.oid = table_class.relnamespace
     JOIN LATERAL unnest(index_row.indkey) WITH ORDINALITY AS key_row(attribute_number, ordinality) ON true
     JOIN pg_attribute column_row ON column_row.attrelid = table_class.oid AND column_row.attnum = key_row.attribute_number
     WHERE namespace_row.nspname = $1 AND index_class.relname = ANY($2::text[])
     GROUP BY index_class.relname, table_class.relname, index_row.indisunique
     ORDER BY index_class.relname`,
    [schema, ADAPTER_INDEX_NAMES],
  );
  const tableMap = new Map<
    string,
    {
      name: string;
      columns: { name: string; type: string; nullable: boolean; defaultValue?: string }[];
      primaryKey: string[];
      uniqueKeys: string[][];
      foreignKeys: { columns: string[]; referencesTable: string; referencesColumns: string[] }[];
    }
  >();
  for (const table of tableNames) tableMap.set(table, { name: table, columns: [], primaryKey: [], uniqueKeys: [], foreignKeys: [] });
  for (const row of columnsResult.rows) {
    const table = tableMap.get(String(row.table_name));
    if (table)
      table.columns.push({
        name: String(row.column_name),
        type: String(row.data_type),
        nullable: row.is_nullable === "YES",
        defaultValue: row.column_default === null ? undefined : String(row.column_default),
      });
  }
  for (const row of constraintsResult.rows) {
    const table = tableMap.get(String(row.table_name));
    if (!table) continue;
    const columns = stringArray(row.columns);
    if (row.contype === "p") table.primaryKey = columns;
    else if (row.contype === "u") table.uniqueKeys.push(columns);
    else if (row.contype === "f")
      table.foreignKeys.push({
        columns,
        referencesTable: String(row.references_table),
        referencesColumns: stringArray(row.references_columns),
      });
  }
  return {
    tables: [...tableMap.values()],
    indexes: indexesResult.rows.map((row) => ({
      name: String(row.name),
      table: String(row.table_name),
      columns: stringArray(row.columns),
      unique: row.unique === true,
    })),
  };
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value.startsWith("{") && value.endsWith("}")) {
    const values = value.slice(1, -1);
    return values === "" ? [] : values.split(",");
  }
  throw new Error("PostgreSQL catalog returned an invalid identifier array");
}
