import { postgresDialect, type StoreDriver } from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolClient } from "pg";
import { LONGEST_TIMEOUT_MS } from "./pools.js";

/** What a pool with row-level security adds to its transactions (`tenant-pool.ts`). */
export interface TransactionScope {
  /** Runs right after `BEGIN`. */
  begin(client: PoolClient): Promise<void>;
  /** The error a caller gets for one that ended the transaction. */
  error(error: unknown): unknown;
  /** The pool below, for the `LISTEN` connection, which reads no table. */
  readonly listenPool: Pool;
}

export const TRANSACTION_SCOPE = Symbol("prism.transactionScope");

/** The scope of a pool with row-level security; `undefined` for any other pool. */
export function transactionScope(pool: Pool): TransactionScope | undefined {
  return (pool as { [TRANSACTION_SCOPE]?: TransactionScope })[TRANSACTION_SCOPE];
}

/**
 * Plan 261 Task 16: the {@link StoreDriver} over a `pg` pool. Each statement takes a pooled connection;
 * `transaction` checks one out for `BEGIN`…`COMMIT` and gives `fn` a driver bound to it.
 */
export function createPostgresDriver(pool: Pool): StoreDriver {
  return {
    ...onQueryable(pool),
    transaction: (fn) => inTransaction(pool, (client) => fn(clientDriver(client))),
  };
}

/**
 * The {@link StoreDriver} for work that reads or deletes a lot on the host's request, which no timeout may stop half
 * way: every statement runs in a transaction of its own that switches the timeouts off ({@link beginWithoutTimeouts}).
 */
export function createUntimedPostgresDriver(pool: Pool): StoreDriver {
  const transaction: StoreDriver["transaction"] = (fn) => inTransaction(pool, (client) => fn(clientDriver(client)), beginWithoutTimeouts);
  return {
    dialect: postgresDialect,
    run: (sql, params) => transaction((tx) => tx.run(sql, params)),
    all: (sql, params) => transaction((tx) => tx.all(sql, params)),
    get: (sql, params) => transaction((tx) => tx.get(sql, params)),
    transaction,
  };
}

/**
 * Runs `fn` on one connection between `BEGIN` and `COMMIT`, or `ROLLBACK` when it throws. A connection that cannot roll
 * back is closed: back in the pool, the next caller's writes would join the open transaction.
 */
export async function inTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  begin: (client: PoolClient, pool: Pool) => Promise<PoolClient> = beginTransaction,
): Promise<T> {
  const scope = transactionScope(pool);
  const client = await pool.connect();
  let tx = client;
  let broken = false;
  try {
    tx = await begin(client, pool);
    await scope?.begin(tx);
    const value = await fn(tx);
    // Through `tx`: a commit can wait too (disk, a synchronous replica), and must not time out when its work may not.
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    await tx.query("ROLLBACK").catch(() => {
      broken = true;
    });
    throw scope ? scope.error(error) : error;
  } finally {
    client.release(broken);
  }
}

/**
 * Runs the reads of one call. With row-level security they share one transaction, because each statement of its own
 * would cost three more round trips; otherwise each is a statement on the pool.
 */
export function sharedReads<T>(pool: Pool, fn: (target: Pick<Pool, "query">) => Promise<T>): Promise<T> {
  return transactionScope(pool) ? inTransaction(pool, (client) => fn(client as unknown as Pick<Pool, "query">)) : fn(pool);
}

/**
 * In a stricter default level the snapshot is older than the wait for an advisory lock, so a delete would miss a hold
 * that was placed during the wait, and the policy ledger would read a stale tail.
 */
const BEGIN = "BEGIN ISOLATION LEVEL READ COMMITTED";

async function beginTransaction(client: PoolClient): Promise<PoolClient> {
  await client.query(BEGIN);
  return client;
}

/**
 * Begins a transaction with no statement and no lock timeout, whoever set them: this store, the host's pool or the
 * database role. `SET LOCAL` ends with the transaction. The client in the answer has no `pg` query timeout either.
 */
export async function beginWithoutTimeouts(client: PoolClient, pool: Pool): Promise<PoolClient> {
  await client.query(`${BEGIN}; SET LOCAL statement_timeout = 0; SET LOCAL lock_timeout = 0`);
  if (!pool.options?.query_timeout) return client;
  return {
    // `pg` takes the time limit of the query before the one of the client; its types do not list the field.
    query: (text: string, values?: unknown[]) => client.query({ text, values, query_timeout: LONGEST_TIMEOUT_MS } as never),
  } as unknown as PoolClient;
}

/** The {@link StoreDriver} of one checked-out client that is already inside a transaction. */
export function clientDriver(client: PoolClient): StoreDriver {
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
