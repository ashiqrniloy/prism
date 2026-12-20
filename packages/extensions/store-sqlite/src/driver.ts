import type { Database } from "bun:sqlite";
import { type StoreDriver, sqliteDialect } from "@arnilo/prism-extensions/store-codecs";

/**
 * Plan 261 Task 16: the {@link StoreDriver} over one `bun:sqlite` connection. Statements run synchronously and
 * `db.query` caches each text's prepared statement. `transaction` holds `BEGIN IMMEDIATE` for `fn` and queues any
 * other `transaction` on this driver behind it.
 */
export function createSqliteDriver(db: Database): StoreDriver {
  let tail: Promise<unknown> = Promise.resolve();
  const bind = (params: readonly unknown[] = []) => params as unknown[];
  const driver: StoreDriver = {
    dialect: sqliteDialect,
    async run(sql, params) {
      return { changes: db.query(sql).run(...bind(params)).changes };
    },
    async all<T>(sql: string, params?: readonly unknown[]) {
      return db.query(sql).all(...bind(params)) as T[];
    },
    async get<T>(sql: string, params?: readonly unknown[]) {
      return (db.query(sql).get(...bind(params)) ?? undefined) as T | undefined;
    },
    transaction(fn) {
      const result = tail.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = await fn(driver);
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      tail = result.catch(() => undefined);
      return result;
    },
  };
  return driver;
}
