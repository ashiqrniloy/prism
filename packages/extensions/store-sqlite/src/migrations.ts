import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import {
  type AppliedPersistenceMigration,
  assertAppliedPersistenceMigrations,
  assertPersistenceSchemaShape,
  createPersistenceMigrationContract,
  createPersistenceSchemaModel,
  PersistenceMigrationError,
  type PersistenceSchemaShape,
  type PersistenceSchemaShapeForeignKey,
} from "@arnilo/prism-extensions/store-codecs";
import { ensureSqliteCheckpointsSchema } from "./checkpoints.js";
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
  MIGRATION_016_QUOTA_BACKUP_TABLE_DDL,
  MIGRATION_016_QUOTA_UNIQUE_INDEX_DDL,
  MIGRATION_017_UNWRITTEN_TABLES,
  MIGRATION_018_SESSION_SEARCH_ROWID,
  MIGRATION_019_RUN_TRACE_ID,
  MIGRATION_020_SESSION_SUSPENDED_MARKER,
  MIGRATION_021_POLICY_DECISIONS,
  MIGRATION_022_LEGAL_HOLD_EXPIRY,
  MIGRATION_023_DATA_KEYS,
  MIGRATION_023_RESTORE_DATA_KEYS,
  MIGRATION_024_EVENT_POSITION,
  MIGRATION_025_TOOL_RESULTS,
} from "./ddl.js";
import { ensureSqliteLeasesSchema } from "./leases.js";
import type { SqlitePersistenceOptions } from "./types.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "./types.js";

const MIGRATION_CONTRACT = createPersistenceMigrationContract();

/** SQLite keeps the busy timeout in 32 bits: a larger one becomes 0, which is no wait at all. */
export const LONGEST_BUSY_TIMEOUT_MS = 2_147_483_647;

export function configureSqliteDatabase(db: Database, options: Pick<SqlitePersistenceOptions, "wal" | "busyTimeoutMs">): void {
  const { busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS } = options;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > LONGEST_BUSY_TIMEOUT_MS) {
    throw new RangeError(`busyTimeoutMs must be an integer between 0 and ${LONGEST_BUSY_TIMEOUT_MS}`);
  }
  // The busy timeout comes first: two connections opening the same file at once race on the journal
  // mode (and on `foreign_keys`), and with no timeout yet the loser fails with "database is locked".
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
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

/**
 * Each numbered step by name: DDL text, or a function for a step that checks or copies data. `013_session_entry_seq`
 * is PostgreSQL-only (`seq`); SQLite already orders entries by its stable rowid.
 */
const SQLITE_MIGRATION_STEPS: Readonly<Record<string, string | ((db: Database) => void)>> = {
  "001_init": MIGRATION_001_INIT,
  "002_usage_scope": MIGRATION_002_USAGE_SCOPE,
  "003_run_feedback": MIGRATION_003_RUN_FEEDBACK,
  "004_session_search": MIGRATION_004_SESSION_SEARCH,
  "005_lifecycle_hold_quota": MIGRATION_005_LIFECYCLE_HOLD_QUOTA,
  "006_agent_event_source": MIGRATION_006_AGENT_EVENT_SOURCE,
  "007_agent_event_retention_index": MIGRATION_007_AGENT_EVENT_RETENTION_INDEX,
  "008_session_version": MIGRATION_008_SESSION_VERSION,
  "009_run_prompt_version": MIGRATION_009_RUN_PROMPT_VERSION,
  "010_session_links": MIGRATION_010_SESSION_LINKS,
  "011_evaluations": MIGRATION_011_EVALUATIONS,
  "012_session_entry_linear": MIGRATION_012_SESSION_ENTRY_LINEAR,
  "013_session_entry_seq": () => {},
  "014_legal_hold_resource_index": MIGRATION_014_LEGAL_HOLD_RESOURCE_INDEX,
  "015_session_owner_columns": MIGRATION_015_SESSION_OWNER_COLUMNS,
  "016_store_services": (db) => applyMigration016(db),
  "017_drop_unwritten_tables": (db) => applyMigration017(db),
  "018_session_search_rowid": MIGRATION_018_SESSION_SEARCH_ROWID,
  "019_run_trace_id": MIGRATION_019_RUN_TRACE_ID,
  "020_session_suspended_marker": MIGRATION_020_SESSION_SUSPENDED_MARKER,
  "021_policy_decisions": MIGRATION_021_POLICY_DECISIONS,
  "022_legal_hold_expiry": (db) => applyMigration022(db),
  "023_data_keys": (db) => applyMigration023(db),
  "024_event_position": MIGRATION_024_EVENT_POSITION,
  "025_tool_results": MIGRATION_025_TOOL_RESULTS,
};

/**
 * The sweep compares `prism_sessions.expires_at` as text, so a value an older store took in another form is rewritten.
 * One that is no time, or is after the year 9999, becomes NULL: that session does not expire. This is not SQL, because
 * SQLite reads no offset without a colon (`-0800`), which Postgres and JavaScript do read.
 */
function applyMigration022(db: Database): void {
  db.exec(MIGRATION_022_LEGAL_HOLD_EXPIRY);
  const update = db.prepare("UPDATE prism_sessions SET expires_at = ? WHERE id = ?");
  const rows = db.prepare(
    "SELECT id, expires_at FROM prism_sessions WHERE expires_at IS NOT NULL AND expires_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'",
  );
  for (const row of rows.all() as { id: string; expires_at: unknown }[]) update.run(oldExpiry(String(row.expires_at)), row.id);
}

/** An old expiry as canonical UTC text; a time without a zone is UTC. */
function oldExpiry(text: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(?:[Zz]|([+-]\d{2}):?(\d{2})?)?)?$/.exec(text.trim());
  if (!match) return null;
  const [, date, time = "00:00", hours, minutes = "00"] = match;
  const parsed = Date.parse(`${date}T${time}${hours === undefined ? "Z" : `${hours}:${minutes}`}`);
  const canonical = Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
  return canonical.length === 24 ? canonical : null;
}

/** Runs one migration step by name; a name with no step throws, so a contract step never applies silently. */
export function runSqliteMigrationStep(db: Database, name: string): void {
  const step = Object.hasOwn(SQLITE_MIGRATION_STEPS, name) ? SQLITE_MIGRATION_STEPS[name] : undefined;
  if (step === undefined) throw new Error(`Unknown migration step: ${name}`);
  if (typeof step === "string") db.exec(step);
  else step(db);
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
        runSqliteMigrationStep(db, step.name);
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

interface QuotaRow {
  id: string;
  tenant_id: string | null;
  account_id: string | null;
  user_id: string | null;
  resource_kind: string;
  limit_count: number;
  used_count: number;
  updated_at: string;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Migration 016 (Phase 21 Part I Task 4): create `prism_leases` and `prism_checkpoints` inside the
 * migration `BEGIN IMMEDIATE` transaction (shared with standalone setup), deduplicate any
 * coalesced-owner duplicate rows in `prism_tenant_quotas` (reading the table once and backing up
 * every row in every merged group), and enforce one quota row per coalesced owner and resource kind.
 */
function applyMigration016(db: Database): void {
  ensureSqliteLeasesSchema(db);
  ensureSqliteCheckpointsSchema(db);
  db.exec(MIGRATION_016_QUOTA_BACKUP_TABLE_DDL);
  const rows = db
    .prepare("SELECT id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at FROM prism_tenant_quotas")
    .all() as QuotaRow[];
  const groups = new Map<string, QuotaRow[]>();
  for (const row of rows) {
    const key = `${row.tenant_id ?? ""}\0${row.account_id ?? ""}\0${row.user_id ?? ""}\0${row.resource_kind}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(row);
    else groups.set(key, [row]);
  }
  const hasDuplicates = [...groups.values()].some((bucket) => bucket.length > 1);
  if (hasDuplicates) {
    const migratedAt = new Date().toISOString();
    const insertBackup = db.prepare(
      `INSERT OR IGNORE INTO prism_tenant_quota_backup
        (id, tenant_id, account_id, user_id, resource_kind, limit_count, used_count, updated_at, migrated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateSurvivor = db.prepare("UPDATE prism_tenant_quotas SET used_count = ?, limit_count = ?, updated_at = ? WHERE id = ?");
    const deleteDuplicate = db.prepare("DELETE FROM prism_tenant_quotas WHERE id = ?");
    for (const bucket of groups.values()) {
      if (bucket.length <= 1) continue;
      for (const row of bucket) {
        insertBackup.run(
          row.id,
          row.tenant_id,
          row.account_id,
          row.user_id,
          row.resource_kind,
          row.limit_count,
          row.used_count,
          row.updated_at,
          migratedAt,
        );
      }
      const byOldest = [...bucket].sort((a, b) => compareCodePoint(a.updated_at, b.updated_at) || compareCodePoint(a.id, b.id));
      const [survivor] = byOldest;
      const [latest] = [...bucket].sort((a, b) => compareCodePoint(b.updated_at, a.updated_at) || compareCodePoint(b.id, a.id));
      if (survivor === undefined || latest === undefined) continue;
      const maxUsed = bucket.reduce((max, row) => Math.max(max, Number(row.used_count)), Number(survivor.used_count));
      updateSurvivor.run(maxUsed, latest.limit_count, latest.updated_at, survivor.id);
      for (const duplicate of byOldest.slice(1)) {
        deleteDuplicate.run(duplicate.id);
      }
    }
  }
  db.exec(MIGRATION_016_QUOTA_UNIQUE_INDEX_DDL);
}

/**
 * Migration 017 (Phase 21 Part I Task 5): inside the `BEGIN IMMEDIATE` transaction, verify every
 * unwritten table is empty before dropping any of them, then drop all five in FK-safe order
 * (`prism_accounts` before `prism_tenants`). A non-empty table aborts with
 * `ERR_PRISM_PERSISTENCE_MIGRATION` naming the table(s) and leaves all five tables intact.
 */
function applyMigration017(db: Database): void {
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const nonEmpty: string[] = [];
  for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
    if (!tableExists.get(table)) continue;
    const hasRow = db.prepare(`SELECT 1 FROM ${quote(table)} LIMIT 1`).get();
    if (hasRow) nonEmpty.push(table);
  }
  if (nonEmpty.length > 0) {
    throw new PersistenceMigrationError(
      `Cannot apply migration 017_drop_unwritten_tables: table(s) not empty (${nonEmpty.join(", ")}). Export and empty these tables before retrying the migration.`,
      "ERR_PRISM_PERSISTENCE_MIGRATION",
    );
  }
  for (const table of MIGRATION_017_UNWRITTEN_TABLES) {
    db.exec(`DROP TABLE IF EXISTS ${quote(table)}`);
  }
}

/** Migration 023: takes back the data keys a rollback renamed to the backup table, else creates an empty table. */
function applyMigration023(db: Database): void {
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  if (!tableExists.get("prism_data_keys") && tableExists.get("prism_data_keys_backup")) db.exec(MIGRATION_023_RESTORE_DATA_KEYS);
  db.exec(MIGRATION_023_DATA_KEYS);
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
  return (db.prepare(`PRAGMA index_info(${quote(index)})`).all() as { seqno: number; name: string | null }[])
    .sort((a, b) => a.seqno - b.seqno)
    .filter((column): column is { seqno: number; name: string } => typeof column.name === "string")
    .map((column) => column.name);
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function maybeRestrictFileMode(filename: string, fileMode: number | undefined): void {
  if (filename === ":memory:" || !existsSync(filename) || process.platform === "win32") return;
  chmodSync(filename, fileMode ?? 0o600);
}
