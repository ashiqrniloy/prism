import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  assertMigrationUpAndReopen,
  assertPersistenceSchemaShape,
  createPersistenceMigrationContract,
  createPersistenceSchemaModel,
  type PersistenceSchemaShape,
  type PersistenceSchemaShapeForeignKey,
} from "@arnilo/prism-extensions/store-codecs";
import {
  ADAPTER_INDEX_NAMES,
  MIGRATION_001_INIT,
  MIGRATION_002_USAGE_SCOPE,
  MIGRATION_003_RUN_FEEDBACK,
  MIGRATION_004_SESSION_SEARCH,
  MIGRATION_005_LIFECYCLE_HOLD_QUOTA,
  MIGRATION_006_AGENT_EVENT_SOURCE,
  MIGRATION_007_AGENT_EVENT_RETENTION_INDEX,
  MIGRATION_008_SESSION_VERSION,
  MIGRATION_009_RUN_PROMPT_VERSION,
  MIGRATION_010_SESSION_LINKS,
  MIGRATION_011_EVALUATIONS,
  MIGRATION_012_SESSION_ENTRY_LINEAR,
  MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX,
  MIGRATION_015_SESSION_OWNER_COLUMNS,
} from "./ddl.js";
import type { SqlitePersistenceOptions } from "./types.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "./types.js";

const MIGRATION_CONTRACT = createPersistenceMigrationContract();

export function configureSqliteDatabase(db: Database, options: Pick<SqlitePersistenceOptions, "wal" | "busyTimeoutMs">): void {
  // The busy timeout comes first: two connections opening the same file at once race on the journal
  // mode (and on `foreign_keys`), and with no timeout yet the loser fails with "database is locked".
  db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys = ON");
  if (options.wal !== false) setWalJournalMode(db);
}

/** Back-off before each retry of the WAL pragma (plan 246 Task 3). */
const WAL_PRAGMA_RETRY_DELAYS_MS = [25, 50, 100] as const;

/**
 * Switching a new file to WAL can return SQLITE_BUSY at once, without the busy handler, while another
 * connection is converting the same file. A short bounded retry rides out that window; any other
 * error, or a fourth SQLITE_BUSY, is thrown.
 */
function setWalJournalMode(db: Database): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const delay = WAL_PRAGMA_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || (error as { code?: unknown }).code !== "SQLITE_BUSY") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

export function applySqliteMigrations(db: Database): readonly AppliedPersistenceMigration[] {
  // `BEGIN IMMEDIATE` takes the write lock at BEGIN, where `busy_timeout` applies. A deferred BEGIN
  // reads `prism_migrations` first and upgrades later; when another opener committed in between,
  // SQLite returns SQLITE_BUSY at once without calling the busy handler.
  return db
    .transaction(() => {
      let applied = listAppliedMigrations(db);
      const history = assertAppliedPersistenceMigrations(MIGRATION_CONTRACT, applied);
      if (history.legacyChecksums) {
        assertSqliteSchemaReady(db);
        backfillLegacyChecksums(db);
        applied = listAppliedMigrations(db);
      }
      for (const step of MIGRATION_CONTRACT.steps.slice(applied.length)) {
        if (step.name === "001_init") db.exec(MIGRATION_001_INIT);
        else if (step.name === "002_usage_scope") db.exec(MIGRATION_002_USAGE_SCOPE);
        else if (step.name === "003_run_feedback") db.exec(MIGRATION_003_RUN_FEEDBACK);
        else if (step.name === "004_session_search") db.exec(MIGRATION_004_SESSION_SEARCH);
        else if (step.name === "005_lifecycle_hold_quota") db.exec(MIGRATION_005_LIFECYCLE_HOLD_QUOTA);
        else if (step.name === "006_agent_event_source") db.exec(MIGRATION_006_AGENT_EVENT_SOURCE);
        else if (step.name === "007_agent_event_retention_index") db.exec(MIGRATION_007_AGENT_EVENT_RETENTION_INDEX);
        else if (step.name === "008_session_version") db.exec(MIGRATION_008_SESSION_VERSION);
        else if (step.name === "009_run_prompt_version") db.exec(MIGRATION_009_RUN_PROMPT_VERSION);
        else if (step.name === "010_session_links") db.exec(MIGRATION_010_SESSION_LINKS);
        else if (step.name === "011_evaluations") db.exec(MIGRATION_011_EVALUATIONS);
        else if (step.name === "012_session_entry_linear") db.exec(MIGRATION_012_SESSION_ENTRY_LINEAR);
        else if (step.name === "013_session_entry_seq") {
          // Plan 230 Task 4: PostgreSQL-only `seq`; SQLite already orders entries by its stable rowid.
        } else if (step.name === "014_legal_hold_resource_index") db.exec(MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX);
        else if (step.name === "015_session_owner_columns") db.exec(MIGRATION_015_SESSION_OWNER_COLUMNS);
        else throw new Error(`Unknown migration step: ${step.name}`);
        db.prepare(
          `INSERT INTO prism_migrations (id, name, version, applied_at, applied_by, checksum)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(),
          step.name,
          String(step.version),
          new Date(Date.now() + step.version).toISOString(),
          "prism-session-store-sqlite",
          step.checksum,
        );
      }
      ensureAuxiliaryTables(db);
      assertSqliteSchemaReady(db);
      applied = listAppliedMigrations(db);
      assertAppliedPersistenceMigrations(MIGRATION_CONTRACT, applied);
      return applied;
    })
    .immediate();
}

export function assertSqliteSchemaReady(db: Database): void {
  assertPersistenceSchemaShape(readSqliteSchemaShape(db), "sqlite", createPersistenceSchemaModel());
}

export function verifyMigrationIdempotency(db: Database): void {
  const first = listAppliedMigrations(db);
  const second = listAppliedMigrations(db);
  assertMigrationUpAndReopen(MIGRATION_CONTRACT, first, second);
}

/**
 * Create the auxiliary checkpoint and lease tables inside the migration `BEGIN IMMEDIATE`
 * transaction so concurrent first opens never bump SQLite's schema cookie while another opener
 * connects the FTS5 virtual table (`SQLITE_SCHEMA: vtable constructor failed`).
 */
function ensureAuxiliaryTables(db: Database): void {
  const checkpointColumns = db.prepare("PRAGMA table_info(prism_checkpoints)").all() as { name: string }[];
  const hasCheckpointIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'prism_checkpoints_list_idx'").get();
  if (checkpointColumns.length === 0 || !hasCheckpointIndex) {
    db.exec(`
CREATE TABLE IF NOT EXISTS prism_checkpoints (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  fencing_token INTEGER,
  category TEXT,
  tenant_id TEXT,
  account_id TEXT,
  user_id TEXT,
  value TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS prism_checkpoints_list_idx
  ON prism_checkpoints (namespace, category, tenant_id, updated_at DESC, key);
`);
    const after = db.prepare("PRAGMA table_info(prism_checkpoints)").all() as { name: string }[];
    if (!after.some((column) => column.name === "fencing_token")) {
      db.exec("ALTER TABLE prism_checkpoints ADD COLUMN fencing_token INTEGER");
    }
  } else if (!checkpointColumns.some((column) => column.name === "fencing_token")) {
    db.exec("ALTER TABLE prism_checkpoints ADD COLUMN fencing_token INTEGER");
  }
  const hasLeases = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_leases'").get();
  const hasLeasesIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'prism_leases_expiry_idx'").get();
  if (!hasLeases || !hasLeasesIndex) {
    db.exec(`
CREATE TABLE IF NOT EXISTS prism_leases (
  namespace TEXT NOT NULL, key TEXT NOT NULL, owner_id TEXT NOT NULL, token TEXT NOT NULL,
  fencing_token INTEGER NOT NULL, tenant_id TEXT, account_id TEXT, user_id TEXT,
  acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS prism_leases_expiry_idx ON prism_leases (namespace, expires_at);
`);
  }
}

function listAppliedMigrations(db: Database): AppliedPersistenceMigration[] {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_migrations'").get();
  if (!hasTable) return [];
  return db
    .prepare("SELECT name, version, checksum FROM prism_migrations ORDER BY applied_at ASC, rowid ASC")
    .all() as AppliedPersistenceMigration[];
}

function backfillLegacyChecksums(db: Database): void {
  const update = db.prepare("UPDATE prism_migrations SET checksum = ? WHERE name = ? AND version = ? AND checksum IS NULL");
  for (const step of MIGRATION_CONTRACT.steps) update.run(step.checksum, step.name, String(step.version));
}

function readSqliteSchemaShape(db: Database): PersistenceSchemaShape {
  const model = createPersistenceSchemaModel();
  const tables = model.tables.map((table) => {
    const columns = db.prepare(`PRAGMA table_info(${quote(table.name)})`).all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }[];
    const indexRows = db.prepare(`PRAGMA index_list(${quote(table.name)})`).all() as { name: string; unique: number; origin: string }[];
    const primaryKey = columns
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    const uniqueKeys = indexRows.filter((index) => index.unique === 1 && index.origin !== "p").map((index) => indexColumns(db, index.name));
    const foreignKeys = new Map<number, PersistenceSchemaShapeForeignKey>();
    for (const row of db.prepare(`PRAGMA foreign_key_list(${quote(table.name)})`).all() as {
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string;
    }[]) {
      const current = foreignKeys.get(row.id) ?? { columns: [], referencesTable: row.table, referencesColumns: [] };
      (current.columns as string[])[row.seq] = row.from;
      (current.referencesColumns as string[])[row.seq] = row.to;
      foreignKeys.set(row.id, current);
    }
    return {
      name: table.name,
      columns: columns.map((column) => ({
        name: column.name,
        type: column.type,
        nullable: column.notnull === 0,
        defaultValue: column.dflt_value ?? undefined,
      })),
      primaryKey,
      uniqueKeys,
      foreignKeys: [...foreignKeys.values()],
    };
  });
  const indexes = (
    db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as {
      name: string;
      tbl_name: string;
    }[]
  )
    .filter((index) => ADAPTER_INDEX_NAMES.includes(index.name as (typeof ADAPTER_INDEX_NAMES)[number]))
    .map((index) => ({
      name: index.name,
      table: index.tbl_name,
      columns: indexColumns(db, index.name),
      unique:
        ((db.prepare(`PRAGMA index_list(${quote(index.tbl_name)})`).all() as { name: string; unique: number }[]).find(
          (row) => row.name === index.name,
        )?.unique ?? 0) === 1,
    }));
  return { tables, indexes };
}

function indexColumns(db: Database, index: string): string[] {
  return (db.prepare(`PRAGMA index_info(${quote(index)})`).all() as { seqno: number; name: string }[])
    .sort((a, b) => a.seqno - b.seqno)
    .map((column) => column.name);
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function maybeRestrictFileMode(filename: string, fileMode: number | undefined): void {
  if (filename === ":memory:" || !existsSync(filename) || process.platform === "win32") return;
  chmodSync(filename, fileMode ?? 0o600);
}
