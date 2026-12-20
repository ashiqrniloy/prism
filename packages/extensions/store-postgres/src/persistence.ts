import { createRequire } from "node:module";
import {
  type EvaluationStore,
  type ExperimentReportStore,
  type OwnershipScope,
  type PersistencePage,
  type ProductionPersistenceStore,
  type RunFeedbackStore,
  type RunLedger,
  redactSecrets,
  resolveSessionQueryLimits,
  type SessionListQuery,
  type SessionStore,
  type SessionSummary,
} from "@arnilo/prism";
import { DEFAULT_MAX_STORE_PAGE_SIZE, storePageLimit, storeTables } from "@arnilo/prism-extensions/store-codecs";
import type { CheckpointStore, LeaseStore } from "@arnilo/prism-extensions/workflows";
import type { Pool, PoolConfig } from "pg";
import { createPostgresCheckpointStoreOnMigratedDb } from "./checkpoints.js";
import { createPostgresDriver } from "./driver.js";
import { createPostgresEvaluationStores } from "./evaluations.js";
import { createPostgresAgentEventSource, type PostgresAgentEventSource } from "./event-source.js";
import { qualifyTable } from "./identifiers.js";
import { createPostgresLeaseStoreOnMigratedDb } from "./leases.js";
import { createPostgresLedger } from "./ledger.js";
import { createPostgresPersistenceLifecycle } from "./lifecycle.js";
import { applyPostgresMigrations, assertPostgresSchemaReady, verifyMigrationIdempotency } from "./migrations.js";
import { createPostgresQueries } from "./queries.js";
import { createPostgresSessionStore } from "./session-store.js";
import type { PostgresStoreContext } from "./store-context.js";
import { DEFAULT_POOL_MAX, DEFAULT_SCHEMA, type PostgresPersistenceOptions } from "./types.js";

const require = createRequire(import.meta.url);

function getPgPoolConstructor(): new (config?: PoolConfig) => Pool {
  try {
    const mod = require("pg");
    return mod.Pool ?? (mod.default ? mod.default.Pool : undefined);
  } catch (error) {
    throw new Error(
      "@arnilo/prism-extensions/store-postgres: dependency 'pg' is not installed. " +
        "Install it (npm i pg) to use PostgreSQL persistence.",
      { cause: error },
    );
  }
}

export interface PostgresPersistence extends SessionStore, RunLedger, ProductionPersistenceStore {
  readonly name: "postgres";
  readonly checkpoints: CheckpointStore;
  readonly events: PostgresAgentEventSource;
  readonly leases: LeaseStore;
  readonly feedback: RunFeedbackStore;
  readonly evaluations: EvaluationStore;
  readonly experiments: ExperimentReportStore;
  readonly lifecycle: import("@arnilo/prism-extensions/store-codecs").PersistenceLifecycleStore;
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
  close(): Promise<void>;
}

/**
 * The owned pool's `error` listener: one `warn` with the error code and a message with the connection string and
 * password replaced. It does nothing else; `pg` removes the failed client and opens a new one on the next query.
 */
export function poolErrorLogger(
  options: Pick<PostgresPersistenceOptions, "connectionString" | "poolConfig" | "logger">,
): (error: Error) => void {
  const secrets: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) secrets.push(value);
  };
  add(options.connectionString);
  add(options.poolConfig?.password);
  if (options.connectionString) {
    try {
      const url = new URL(options.connectionString);
      add(url.password);
      add(decodeURIComponent(url.password));
    } catch {
      // Not a URL (key=value form): the whole string is still replaced.
    }
  }
  return function onPostgresPoolError(error: Error): void {
    // The kernel rule: longest secret first, short secrets only as whole tokens.
    const message = redactSecrets(typeof error?.message === "string" ? error.message : String(error), secrets);
    const code = (error as { code?: unknown } | undefined)?.code;
    options.logger?.warn("store-postgres: an idle pool connection failed; pg replaces it", {
      ...(typeof code === "string" ? { code } : {}),
      message,
    });
  };
}

/**
 * Plan 261 Task 16: the store is a composition of its modules over one pool: sessions (`session-store.ts`,
 * `session-search.ts`, `append-statements.ts`), the run ledger (`ledger.ts`, `event-source.ts`), evaluations and
 * feedback (`evaluations.ts`), the `query*` pages (`queries.ts`), and the lease, checkpoint and lifecycle stores
 * shared with SQLite (`store-codecs`).
 */
export async function createPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  const queryLimits = resolveSessionQueryLimits(options.queryLimits);
  const maxPageSize = options.maxPageSize ?? DEFAULT_MAX_STORE_PAGE_SIZE;
  storePageLimit(1, maxPageSize);
  if (!options.pool && !options.connectionString) {
    throw new Error("PostgresPersistenceOptions requires pool or connectionString");
  }
  const schema = options.schema ?? DEFAULT_SCHEMA;
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new (getPgPoolConstructor())({
      connectionString: options.connectionString,
      max: options.poolMax ?? DEFAULT_POOL_MAX,
      ...options.poolConfig,
    });
  // An idle client that loses its backend emits `error` through the pool; with no listener the process crashes.
  // `pg` drops the dead client itself, so an owned pool only logs. A caller's pool is the caller's to handle.
  const onPoolError = ownsPool ? poolErrorLogger(options) : undefined;
  if (onPoolError) {
    pool.on("error", onPoolError);
  } else if (pool.listenerCount("error") === 0) {
    options.logger?.warn(
      "store-postgres: the caller-owned pool has no 'error' listener; an idle connection failure will crash the process",
      {},
    );
  }

  async function closeOwnedPool(): Promise<void> {
    if (!onPoolError) return;
    pool.off("error", onPoolError);
    await pool.end();
  }

  let eventSource: ReturnType<typeof createPostgresAgentEventSource>;
  try {
    if (!options.skipMigrations) {
      await applyPostgresMigrations(pool, schema);
      await assertPostgresSchemaReady(pool, schema);
      await verifyMigrationIdempotency(pool, schema);
    }

    eventSource = createPostgresAgentEventSource({
      pool,
      schema,
      limits: options.eventSource,
      cursorSecret: options.eventCursorSecret,
    });
  } catch (error) {
    await closeOwnedPool();
    throw error;
  }

  const ctx: PostgresStoreContext = {
    pool,
    driver: createPostgresDriver(pool),
    schema,
    tables: storeTables((table) => qualifyTable(schema, table)),
    maxPageSize,
    queryLimits,
    options,
  };
  return {
    name: "postgres",
    checkpoints: createPostgresCheckpointStoreOnMigratedDb(pool, schema, maxPageSize),
    events: eventSource,
    leases: createPostgresLeaseStoreOnMigratedDb(pool, schema),
    ...createPostgresEvaluationStores(ctx),
    lifecycle: createPostgresPersistenceLifecycle(pool, schema, maxPageSize),
    metadata: { kind: "postgres", multiProcess: true, driver: "pg", schema },
    ...createPostgresSessionStore(ctx),
    ...createPostgresLedger(ctx, eventSource),
    ...createPostgresQueries(ctx),
    async close(): Promise<void> {
      await eventSource.close();
      await closeOwnedPool();
    },
  };
}

export async function reopenPostgresPersistence(options: PostgresPersistenceOptions): Promise<PostgresPersistence> {
  return createPostgresPersistence(options);
}

export { DEFAULT_POOL_MAX, DEFAULT_SCHEMA };
