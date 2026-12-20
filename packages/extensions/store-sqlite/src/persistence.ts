import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type EvaluationStore,
  type ExperimentReportStore,
  type OwnershipScope,
  type PersistencePage,
  type ProductionPersistenceStore,
  type RunFeedbackStore,
  type RunLedger,
  resolveSessionQueryLimits,
  type SessionListQuery,
  type SessionStore,
  type SessionSummary,
} from "@arnilo/prism";
import { DEFAULT_MAX_STORE_PAGE_SIZE, storePageLimit } from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import { BunSqlite } from "./bun-runtime.js";
import { createSqliteCheckpointStoreOnMigratedDb } from "./checkpoints.js";
import { createSqliteDriver } from "./driver.js";
import { createSqliteEvaluationStores } from "./evaluations.js";
import { createSqliteLeaseStoreOnMigratedDb } from "./leases.js";
import { createSqliteLedger } from "./ledger.js";
import { createSqlitePersistenceLifecycle } from "./lifecycle.js";
import {
  applySqliteMigrations,
  assertSqliteSchemaReady,
  configureSqliteDatabase,
  maybeRestrictFileMode,
  verifyMigrationIdempotency,
} from "./migrations.js";
import { createSqliteQueries } from "./queries.js";
import { createSqliteSessionStore } from "./session-store.js";
import { SQLITE_TABLES, type SqliteStoreContext } from "./store-context.js";
import type { SqlitePersistenceOptions } from "./types.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "./types.js";

export interface SqlitePersistence extends SessionStore, RunLedger, ProductionPersistenceStore {
  readonly name: "sqlite";
  readonly checkpoints: CheckpointStore;
  readonly leases: LeaseStore;
  readonly feedback: RunFeedbackStore;
  readonly evaluations: EvaluationStore;
  readonly experiments: ExperimentReportStore;
  readonly lifecycle: import("@arnilo/prism-extensions/store-codecs").PersistenceLifecycleStore;
  readonly metadata: Readonly<{
    readonly kind: "sqlite";
    readonly multiProcess: true;
    readonly driver: "bun:sqlite";
  }>;
  /** Bounded session listing: entry-metadata ownership scope, newest-first by `updated_at`/`id`, keyset cursor. */
  listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>>;
  /** Removes every row the session owns in one transaction; resolves `false` for an absent, entry-less, or foreign-scope session. */
  deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean>;
  /**
   * Merge `patch` into the stored session metadata and bump `version`; never rewrites
   * keys outside `patch`, and never touches `updated_at` (last activity stays entry-driven).
   * `options.onlyIfMissing` skips the write when any named key is already present.
   * Returns `undefined` when the session row does not exist.
   */
  mergeSessionMetadata(
    id: string,
    patch: Readonly<Record<string, unknown>>,
    options?: { readonly onlyIfMissing?: readonly string[] },
  ): { readonly version: number } | undefined;
  close(): void;
}

/**
 * Plan 261 Task 16: the store is a composition of its modules over one connection: sessions (`session-store.ts`,
 * `session-search.ts`), the run ledger (`ledger.ts`), evaluations and feedback (`evaluations.ts`), the `query*`
 * pages (`queries.ts`), and the lease, checkpoint and lifecycle stores shared with Postgres (`store-codecs`).
 */
export function createSqlitePersistence(options: SqlitePersistenceOptions): SqlitePersistence {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_STORE_PAGE_SIZE;
  storePageLimit(1, maxPageSize);
  const ownsDatabase = !options.database;
  const db = options.database ?? openDatabase(options);

  if (!options.skipMigrations) {
    applySqliteMigrations(db);
    assertSqliteSchemaReady(db);
    verifyMigrationIdempotency(db);
  }

  const ctx: SqliteStoreContext = { db, driver: createSqliteDriver(db), tables: SQLITE_TABLES, maxPageSize, queryLimits, options };
  return {
    name: "sqlite",
    checkpoints: createSqliteCheckpointStoreOnMigratedDb(db, maxPageSize),
    leases: createSqliteLeaseStoreOnMigratedDb(db),
    ...createSqliteEvaluationStores(ctx),
    lifecycle: createSqlitePersistenceLifecycle(db, maxPageSize),
    metadata: { kind: "sqlite", multiProcess: true, driver: "bun:sqlite" },
    ...createSqliteSessionStore(ctx),
    ...createSqliteLedger(ctx),
    ...createSqliteQueries(ctx),
    close(): void {
      if (ownsDatabase) {
        db.close();
      }
    },
  };
}

export function reopenSqlitePersistence(options: SqlitePersistenceOptions): SqlitePersistence {
  return createSqlitePersistence(options);
}

function openDatabase(options: SqlitePersistenceOptions): Database {
  if (options.filename !== ":memory:") {
    mkdirSync(dirname(options.filename), { recursive: true });
  }
  const db = new BunSqlite(options.filename);
  configureSqliteDatabase(db, options);
  maybeRestrictFileMode(options.filename, options.fileMode);
  return db;
}

export { DEFAULT_BUSY_TIMEOUT_MS };
