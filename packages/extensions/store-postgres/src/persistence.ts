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
  PersistenceMigrationError,
  resolveStoreEncryption,
  type StoreMetrics,
  storePageLimit,
  storeTables,
  type TenantDataKeys,
} from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { Pool } from "pg";
import { createPostgresCheckpointStoreOnMigratedDb } from "./checkpoints.js";
import { createPostgresDataKeys } from "./data-keys.js";
import { createPostgresDriver } from "./driver.js";
import { createPostgresEvaluationStores } from "./evaluations.js";
import { createPostgresAgentEventSource, type PostgresAgentEventSource } from "./event-source.js";
import { qualifyTable } from "./identifiers.js";
import { createPostgresLeaseStoreOnMigratedDb } from "./leases.js";
import { createPostgresLedger } from "./ledger.js";
import { createPostgresPersistenceLifecycle } from "./lifecycle.js";
import { applyPostgresMigrations, assertPostgresMigrated, assertPostgresSchemaReady } from "./migrations.js";
import { createPostgresPolicyDecisionStoreOnMigratedDb } from "./policy-decisions.js";
import { assertPoolOptions, openOwnedPool } from "./pools.js";
import { createPostgresQueries } from "./queries.js";
import { assertAdminRole, assertRowLevelSecurity, PostgresRowLevelSecurityError } from "./rls.js";
import { createPostgresSessionStore } from "./session-store.js";
import { type PostgresStoreContext, postgresTables } from "./store-context.js";
import { createTenantAccess } from "./tenant-pool.js";
import { DEFAULT_POOL_MAX, DEFAULT_SCHEMA, type PostgresPersistenceOptions } from "./types.js";

export interface PostgresPersistence extends SessionStore, RunLedger, ProductionPersistenceStore {
  readonly name: "postgres";
  readonly checkpoints: CheckpointStore;
  readonly events: PostgresAgentEventSource;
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
    readonly kind: "postgres";
    readonly multiProcess: true;
    readonly driver: "pg";
    readonly schema: string;
  }>;
  listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>>;
  deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean>;
  /**
   * Merges `patch` into the session record's `metadata`, bumping the record version. `onlyIfMissing`
   * keys must be absent for the update to apply (`undefined` when the guard fails), which is what the
   * kernel's title path uses to keep a user-set title.
   */
  mergeSessionMetadata(
    id: string,
    patch: Readonly<Record<string, unknown>>,
    options?: { readonly onlyIfMissing?: readonly string[] },
  ): Promise<{ readonly version: number } | undefined>;
  /**
   * This store for one tenant, whatever the current tenant of the host is: the store to give to one agent. Calls that
   * cross tenants are refused. It shares the connections, so close only the store it came from. Only with
   * `rowLevelSecurity`.
   */
  scoped?(input: { readonly tenantId: string }): PostgresTenantPersistence;
  /** Pool sizes now, and the calls, errors and times of every method since the store was opened. Reads no database. */
  metrics(): StoreMetrics;
  close(): Promise<void>;
}

/** A {@link PostgresPersistence} that is bound to one tenant. */
export type PostgresTenantPersistence = Omit<PostgresPersistence, "scoped" | "metrics" | "close">;

/**
 * Plan 261 Task 16: the store is a composition of its modules over one pool (and an optional read pool): sessions (`session-store.ts`,
 * `session-search.ts`, `append-statements.ts`), the run ledger (`ledger.ts`, `event-source.ts`), evaluations and
 * feedback (`evaluations.ts`), the `query*` pages (`queries.ts`), and the lease, checkpoint and lifecycle stores
 * shared with SQLite (`store-codecs`).
 */
export async function createPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_STORE_PAGE_SIZE;
  storePageLimit(1, maxPageSize);
  const { keys, ...encryption } = resolveStoreEncryption(options.encryption);
  assertPoolOptions(options);
  const schema = options.schema ?? DEFAULT_SCHEMA;
  const { pool: basePool, close: closePool }: { pool: Pool; close?: () => Promise<void> } = options.pool
    ? { pool: options.pool }
    : openOwnedPool(options, options.connectionString);
  const readOnly = options.readConnectionString === undefined ? undefined : openOwnedPool(options, options.readConnectionString);
  const admin = options.adminConnectionString === undefined ? undefined : openOwnedPool(options, options.adminConnectionString);
  const tenants = options.rowLevelSecurity && createTenantAccess(options.rowLevelSecurity.tenant, admin?.pool);
  // The modules below know one pool. With row-level security it is the one that sets the tenant.
  const pool = tenants?.pool(basePool) ?? basePool;
  const readPool = readOnly ? (tenants?.pool(readOnly.pool) ?? readOnly.pool) : pool;
  const tables = postgresTables(pool, schema);
  // A caller's pool is the caller's to guard.
  if (!closePool && basePool.listenerCount("error") === 0) {
    options.logger?.warn(
      "store-postgres: the caller-owned pool has no 'error' listener; an idle connection failure will crash the process",
      {},
    );
  }

  async function closeOwnedPools(): Promise<void> {
    await Promise.all([closePool?.(), readOnly?.close(), admin?.close()]);
  }

  const driver = createPostgresDriver(pool);
  // Nothing reads the key table before the first encode or decode, so this can come before the migrations.
  // Key destruction asks for the tenant of a hold, which only the table itself has.
  const ownTables = storeTables((table) => qualifyTable(schema, table));
  const dataKeys = keys && createPostgresDataKeys({ pool, driver, tables: ownTables, schema }, keys, encryption.search);
  const content = dataKeys ? { ...encryption, codec: dataKeys.codec } : encryption;
  let eventSource: ReturnType<typeof createPostgresAgentEventSource>;
  try {
    if (admin) await assertAdminRole(admin.pool);
    if (!options.skipMigrations) {
      if (tenants && !admin) await assertMigratedByAdmin(basePool, schema);
      else await applyPostgresMigrations(admin?.pool ?? basePool, schema);
      await assertPostgresSchemaReady(basePool, schema);
    }
    if (tenants) await Promise.all([basePool, ...(readOnly ? [readOnly.pool] : [])].map((each) => assertRowLevelSecurity(each, schema)));

    eventSource = createPostgresAgentEventSource({
      pool,
      schema,
      limits: options.eventSource,
      cursorSecret: options.eventCursorSecret,
      codec: content.codec,
    });
  } catch (error) {
    await closeOwnedPools();
    throw error;
  }

  const ctx: PostgresStoreContext = {
    pool,
    driver,
    readPool,
    readDriver: readOnly ? createPostgresDriver(readPool) : driver,
    schema,
    tables,
    maxPageSize,
    queryLimits,
    options,
    ...content,
  };
  // Closing the source ends the events of every tenant, so it stays in here.
  const { close: closeEvents, appendLedger: _ledger, ...events } = eventSource;
  const calls = createStoreCallCounter();
  const store: PostgresTenantPersistence = {
    name: "postgres",
    checkpoints: createPostgresCheckpointStoreOnMigratedDb(pool, schema, maxPageSize, content.codec),
    events,
    leases: createPostgresLeaseStoreOnMigratedDb(pool, schema),
    ...createPostgresEvaluationStores(ctx),
    lifecycle: createPostgresPersistenceLifecycle(pool, schema, maxPageSize, options.archives),
    policyDecisions: createPostgresPolicyDecisionStoreOnMigratedDb(ctx.driver, schema),
    ...(dataKeys && { dataKeys }),
    metadata: { kind: "postgres", multiProcess: true, driver: "pg", schema },
    ...createPostgresSessionStore(ctx),
    ...createPostgresLedger(ctx, eventSource),
    ...createPostgresQueries(ctx),
  };
  return {
    ...calls.wrap(tenants?.guard(store) ?? store),
    ...(tenants && { scoped: ({ tenantId }) => calls.wrap(tenants.scoped(store, tenantId)) }),
    metrics: () => ({
      pool: poolMetrics(basePool),
      ...(readOnly && { readPool: poolMetrics(readOnly.pool) }),
      queries: calls.read(),
    }),
    async close(): Promise<void> {
      await closeEvents();
      dataKeys?.evict();
      await closeOwnedPools();
    },
  };
}

/** Without an admin connection the store may not migrate: it opens only on a current schema. */
async function assertMigratedByAdmin(pool: Pool, schema: string): Promise<void> {
  try {
    await assertPostgresMigrated(pool, schema);
  } catch (error) {
    // An unreachable database or a missing right is not an old schema.
    if (!(error instanceof PersistenceMigrationError)) throw error;
    throw new PostgresRowLevelSecurityError(
      `the schema is not current and migrations need adminConnectionString (${error.message})`,
      "ERR_PRISM_PERSISTENCE_RLS_ADMIN",
    );
  }
}

function poolMetrics(pool: Pool): StoreMetrics["pool"] {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

export async function reopenPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  return createPostgresPersistence(options);
}

export { DEFAULT_POOL_MAX, DEFAULT_SCHEMA };
