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
import type { ChainedPolicyDecisionStore } from "@arnilo/prism-extensions/governance";
import {
  createStoreCallCounter,
  DEFAULT_MAX_STORE_PAGE_SIZE,
  resolveStoreEncryption,
  type StoreMetrics,
  storePageLimit,
  type TenantDataKeys,
} from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import { BunSqlite } from "./bun-runtime.js";
import { createSqliteCheckpointStoreOnMigratedDb } from "./checkpoints.js";
import { createSqliteDataKeys } from "./data-keys.js";
import { createSqliteDriver } from "./driver.js";
import { createSqliteEvaluationStores } from "./evaluations.js";
import { createSqliteAgentEventSource, type SqliteAgentEventSource } from "./event-source.js";
import { createSqliteLeaseStoreOnMigratedDb } from "./leases.js";
import { createSqliteLedger } from "./ledger.js";
import { createSqlitePersistenceLifecycle } from "./lifecycle.js";
import { applySqliteMigrations, assertSqliteSchemaReady, configureSqliteDatabase, maybeRestrictFileMode } from "./migrations.js";
import { createSqlitePolicyDecisionStoreOnMigratedDb } from "./policy-decisions.js";
import { createSqliteQueries } from "./queries.js";
import { createSqliteSessionStore } from "./session-store.js";
import { SQLITE_TABLES, type SqliteStoreContext } from "./store-context.js";
import type { SqlitePersistenceOptions } from "./types.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "./types.js";

export interface SqlitePersistence extends SessionStore, RunLedger, ProductionPersistenceStore {
  readonly name: "sqlite";
  readonly checkpoints: CheckpointStore;
  /** The durable event source over the run ledger's event table, with the tenant tail and event retention. */
  readonly events: SqliteAgentEventSource;
  readonly leases: LeaseStore;
  readonly feedback: RunFeedbackStore;
  readonly evaluations: EvaluationStore;
  readonly experiments: ExperimentReportStore;
  readonly lifecycle: import("@arnilo/prism-extensions/store-codecs").PersistenceLifecycleStore;
  /** The governance ledger (`prism_policy_decisions`): one hash chain per tenant, safe for several processes. */
  readonly policyDecisions: ChainedPolicyDecisionStore;
  /** The data keys of the tenants: rotation, re-encryption and destruction. Only with `encryption: { kms }`. */
  readonly dataKeys?: TenantDataKeys;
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
  /** The calls, errors and times of every method since the store was opened. Reads no database. */
  metrics(): StoreMetrics;
  close(): void;
}

/**
 * Plan 261 Task 16: the store is a composition of its modules over one connection: sessions (`session-store.ts`,
 * `session-search.ts`), the run ledger (`ledger.ts`), evaluations and feedback (`evaluations.ts`), the `query*`
 * pages (`queries.ts`), and the lease, checkpoint and lifecycle stores shared with Postgres (`store-codecs`).
 */
export function createSqlitePersistence(options: SqlitePersistenceOptions): SqlitePersistence {
  if (options.database) return composePersistence(options.database, options);
  if (options.filename !== ":memory:") mkdirSync(dirname(options.filename), { recursive: true });
  const db = new BunSqlite(options.filename);
  try {
    configureSqliteDatabase(db, options);
    maybeRestrictFileMode(options.filename, options.fileMode);
    return composePersistence(db, options);
  } catch (error) {
    // Nobody else has this handle, and an open one can keep the file locked.
    db.close();
    throw error;
  }
}

function composePersistence(db: Database, options: SqlitePersistenceOptions): SqlitePersistence {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_STORE_PAGE_SIZE;
  storePageLimit(1, maxPageSize);
  const { keys, ...encryption } = resolveStoreEncryption(options.encryption);

  if (!options.skipMigrations) {
    applySqliteMigrations(db);
    assertSqliteSchemaReady(db);
  }

  const dataKeys = keys && createSqliteDataKeys(db, keys, encryption.search);
  const content = dataKeys ? { ...encryption, codec: dataKeys.codec } : encryption;
  const ctx: SqliteStoreContext = {
    db,
    driver: createSqliteDriver(db),
    tables: SQLITE_TABLES,
    maxPageSize,
    queryLimits,
    options,
    ...content,
  };
  const events = createSqliteAgentEventSource(db, {
    limits: options.eventSource,
    cursorSecret: options.eventCursorSecret,
    codec: content.codec,
  });
  const calls = createStoreCallCounter();
  const store: Omit<SqlitePersistence, "metrics" | "close"> = {
    name: "sqlite",
    checkpoints: createSqliteCheckpointStoreOnMigratedDb(db, maxPageSize, content.codec),
    events,
    leases: createSqliteLeaseStoreOnMigratedDb(db),
    ...createSqliteEvaluationStores(ctx),
    lifecycle: createSqlitePersistenceLifecycle(db, maxPageSize, options.archives),
    policyDecisions: createSqlitePolicyDecisionStoreOnMigratedDb(db),
    ...(dataKeys && { dataKeys }),
    metadata: { kind: "sqlite", multiProcess: true, driver: "bun:sqlite" },
    ...createSqliteSessionStore(ctx),
    ...createSqliteLedger(ctx),
    ...createSqliteQueries(ctx),
  };
  return {
    ...calls.wrap(store),
    metrics: () => ({ queries: calls.read() }),
    close(): void {
      events.close();
      dataKeys?.evict();
      if (!options.database) {
        db.close();
      }
    },
  };
}

export function reopenSqlitePersistence(options: SqlitePersistenceOptions): SqlitePersistence {
  return createSqlitePersistence(options);
}

export { DEFAULT_BUSY_TIMEOUT_MS };
