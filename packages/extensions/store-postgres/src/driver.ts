import { postgresDialect, type StoreDriver } from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolClient } from "pg";

/**
 * Plan 261 Task 16: the {@link StoreDriver} over a `pg` pool. Each statement takes a pooled connection;
 * `transaction` checks one out for `BEGIN`…`COMMIT` and gives `fn` a driver bound to it.
 */
export function createPostgresDriver(pool: Pool): StoreDriver {
  return {
    ...onQueryable(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const value = await fn(clientDriver(client));
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

function clientDriver(client: PoolClient): StoreDriver {
  const driver: StoreDriver = {
    ...onQueryable(client),
    // Already inside the caller's transaction: a nested call joins it.
    transaction: (fn) => fn(driver),
  };
  return driver;
}

function onQueryable(target: Pick<Pool, "query"> | PoolClient): Omit<StoreDriver, "transaction"> {
  const query = (sql: string, params: readonly unknown[] = []) => target.query(sql, [...params]);
  return {
    dialect: postgresDialect,
    async run(sql, params) {
      return { changes: (await query(sql, params)).rowCount ?? 0 };
    },
    async all<T>(sql: string, params?: readonly unknown[]) {
      return (await query(sql, params)).rows as T[];
    },
    async get<T>(sql: string, params?: readonly unknown[]) {
      return (await query(sql, params)).rows[0] as T | undefined;
    },
  };
}

/**
 * A standalone store's table setup, run once before its first statement. A failed setup is not cached: the next call
 * runs it again (plan 261 Task 4).
 */
export function retryingSetup(setup: () => Promise<unknown>): () => Promise<void> {
  let ready: Promise<void> | undefined;
  return () => {
    if (!ready) {
      const pending = setup()
        .then(() => undefined)
        .catch((error) => {
          if (ready === pending) ready = undefined;
          throw error;
        });
      ready = pending;
    }
    return ready;
  };
}
