import { createRequire } from "node:module";
import { redactSecrets } from "@arnilo/prism";
import type { Pool, PoolConfig } from "pg";
import { DEFAULT_POOL_MAX, type PostgresPersistenceOptions } from "./types.js";

const require = createRequire(import.meta.url);

/** The most a PostgreSQL timeout setting and a JavaScript timer can hold. */
export const LONGEST_TIMEOUT_MS = 2_147_483_647;

const TIMEOUTS = ["statementTimeoutMs", "lockTimeoutMs", "queryTimeoutMs"] as const;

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

/** Refuses pool settings that would not do what they say. Runs before any pool is created. */
export function assertPoolOptions(options: PostgresPersistenceOptions): void {
  if (!options.pool && !options.connectionString) {
    throw new Error("PostgresPersistenceOptions requires pool or connectionString");
  }
  if (options.rowLevelSecurity !== undefined && typeof options.rowLevelSecurity?.tenant !== "function") {
    throw new TypeError("store-postgres: rowLevelSecurity needs a tenant function");
  }
  if (options.adminConnectionString !== undefined && !options.rowLevelSecurity) {
    throw new TypeError("store-postgres: adminConnectionString applies only with rowLevelSecurity");
  }
  for (const key of TIMEOUTS) {
    const value = options[key];
    if (value !== undefined && !(Number.isSafeInteger(value) && value >= 1 && value <= LONGEST_TIMEOUT_MS)) {
      throw new RangeError(`store-postgres: ${key} must be an integer from 1 to ${LONGEST_TIMEOUT_MS}`);
    }
  }
  if (options.pool) {
    const refused = [...TIMEOUTS, "readConnectionString" as const].find((key) => options[key] !== undefined);
    if (refused) {
      throw new TypeError(
        `store-postgres: ${refused === "readConnectionString" ? "a read pool (readUrl, readConnectionString)" : refused} applies only to pools the store creates; with your own pool, set timeouts on that pool`,
      );
    }
  }
  // pg stops waiting but does not cancel, so without the server's own limit the statement would go on and commit later.
  const { queryTimeoutMs, statementTimeoutMs } = options;
  if (queryTimeoutMs !== undefined && !(statementTimeoutMs !== undefined && statementTimeoutMs < queryTimeoutMs)) {
    throw new RangeError("store-postgres: queryTimeoutMs needs a statementTimeoutMs that is lower than it");
  }
}

export interface OwnedPool {
  readonly pool: Pool;
  close(): Promise<void>;
}

/** A pool of the store's own: its limits, its timeouts on every new client, and an `error` listener until `close`. */
export function openOwnedPool(options: PostgresPersistenceOptions, connectionString: string | undefined): OwnedPool {
  const { statementTimeoutMs, lockTimeoutMs, queryTimeoutMs, poolConfig } = options;
  const settings = [
    ...(statementTimeoutMs === undefined ? [] : [`SET statement_timeout = ${statementTimeoutMs}`]),
    ...(lockTimeoutMs === undefined ? [] : [`SET lock_timeout = ${lockTimeoutMs}`]),
  ];
  const pool = new (getPgPoolConstructor())({
    connectionString,
    max: options.poolMax ?? DEFAULT_POOL_MAX,
    ...poolConfig,
    ...(queryTimeoutMs === undefined ? {} : { query_timeout: queryTimeoutMs }),
    ...(settings.length === 0
      ? {}
      : {
          // The pool waits for this before it hands the client out, and drops the client when it fails.
          onConnect: async (client) => {
            await poolConfig?.onConnect?.(client);
            await client.query(settings.join("; "));
          },
        }),
  });
  // An idle client that loses its backend emits `error` through the pool; with no listener the process crashes.
  // `pg` drops the dead client itself, so an owned pool only logs.
  const onPoolError = poolErrorLogger({ connectionString, poolConfig, logger: options.logger });
  pool.on("error", onPoolError);
  return {
    pool,
    async close() {
      pool.off("error", onPoolError);
      await pool.end();
    },
  };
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
