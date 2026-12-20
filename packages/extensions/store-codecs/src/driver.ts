import type { StoreDialect } from "./dialect.js";

/**
 * Plan 261 Task 16: the few calls a SQL store's shared modules make, for both drivers. `bun:sqlite` binds `?`
 * by position and `pg` binds `$n`; the statement text comes from the same code through the driver's
 * {@link StoreDialect}. Every value is a bound parameter.
 */
export interface StoreDriver {
  readonly dialect: StoreDialect;
  /** Runs a statement and answers the number of rows it changed. */
  run(sql: string, params?: readonly unknown[]): Promise<{ readonly changes: number }>;
  /** Every row the statement returns. */
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** The first row the statement returns, or `undefined`. */
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  /**
   * Runs `fn` in one transaction on one connection: commit when it resolves, roll back when it throws.
   * `fn` issues its statements through `tx` only.
   */
  transaction<T>(fn: (tx: StoreDriver) => Promise<T>): Promise<T>;
}
