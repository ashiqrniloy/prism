import type { AgentEventSourceOptions, Logger, SecretRedactor, SessionQueryLimits } from "@arnilo/prism";
import type { RetentionArchives, RunFeedbackLimits, StoreEncryptionOptions } from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolConfig } from "pg";

/** Default PostgreSQL schema for Prism tables. */
export const DEFAULT_SCHEMA = "prism";

/** Default maximum pool size when the adapter creates its own pool. */
export const DEFAULT_POOL_MAX = 10;

export interface PostgresPersistenceOptions {
  /** Existing `pg` pool (advanced). Caller owns lifecycle when set. */
  readonly pool?: Pool;
  /** Connection string used when `pool` is omitted. */
  readonly connectionString?: string;
  /** PostgreSQL schema for Prism tables. Defaults to {@link DEFAULT_SCHEMA}. */
  readonly schema?: string;
  /** Maximum pool size when creating a pool from `connectionString`. Defaults to {@link DEFAULT_POOL_MAX}. */
  readonly poolMax?: number;
  /** Additional pool options when creating a pool from `connectionString`. */
  readonly poolConfig?: Omit<PoolConfig, "connectionString" | "max">;
  /**
   * `statement_timeout` of every connection the store opens: PostgreSQL cancels a statement that runs longer. Default:
   * none of the store's own (the server's setting applies). Refused with a `pool` of your own, as are the next three.
   * Migrations, retention sweeps and the table scans of `dataKeys` run without it.
   */
  readonly statementTimeoutMs?: number;
  /** `lock_timeout` of every connection the store opens. It also bounds the wait of a policy ledger append. Default: none. */
  readonly lockTimeoutMs?: number;
  /**
   * How long `pg` waits for one answer before it gives up on the connection. It does not cancel the statement, so
   * `statementTimeoutMs` must be set too, and be lower. Default: no limit.
   */
  readonly queryTimeoutMs?: number;
  /**
   * A second pool, usually to a replica, for `listSessions` (not `suspended: true`), `searchSessions`, `queryEvents`,
   * `queryToolCalls` and `queryUsage`. Their answers are as old as the replica. Every other statement uses the primary.
   */
  readonly readConnectionString?: string;
  /**
   * Lets PostgreSQL itself separate tenants: every statement runs in a transaction that names one tenant, and the
   * policies of `postgresRowLevelSecurityDdl` hide the rows of all others. The store does not open when they are not in
   * force. It costs three round trips more per statement. Default: off.
   */
  readonly rowLevelSecurity?: {
    /** The tenant of the current work, asked at every call, for example from an `AsyncLocalStorage`. */
    readonly tenant: () => string | undefined;
  };
  /**
   * With `rowLevelSecurity`: a connection string with a `BYPASSRLS` role, for migrations, both sweeps, `dataKeys`
   * re-encryption and destruction, and holds outside the current tenant. Without it these fail.
   */
  readonly adminConnectionString?: string;
  /** Redacts feedback comments/tags/metadata before durable storage. */
  readonly feedbackRedactor?: SecretRedactor;
  /** Redacts evaluation reasons/errors/metadata and experiment metadata before storage. */
  readonly evaluationRedactor?: SecretRedactor;
  /** Bounds durable event pages, subscriptions, polling, and retention operations. */
  readonly eventSource?: AgentEventSourceOptions;
  /** Stable HMAC secret shared by replicas that resume durable event cursors. */
  readonly eventCursorSecret?: string | Uint8Array;
  /**
   * Store query limits (plan 239 Task 5): the largest list and search page, the search text, cursor and snippet
   * bytes, and the full-text candidate rows ranked per search. Host-only; each defaults to the kernel's value.
   */
  readonly queryLimits?: SessionQueryLimits;
  /** Largest page of a checkpoint, lifecycle, feedback or ledger listing. Default 500 (`DEFAULT_MAX_STORE_PAGE_SIZE`). */
  readonly maxPageSize?: number;
  /** Bounds of one run-feedback record: comment and metadata bytes, tags, links. Defaults from `@arnilo/prism-extensions/store-codecs`. */
  readonly feedbackLimits?: Omit<RunFeedbackLimits, "maxPageSize">;
  /**
   * Receives pool warnings: an idle connection of an owned pool that fails (logged, then `pg` replaces it), and a
   * caller-owned `pool` with no `error` listener. The package entry passes its own logger. Never sees the connection string.
   */
  readonly logger?: Pick<Logger, "warn">;
  /**
   * The host's archives by name. A retention policy with `archiveStore` has each session written to that archive
   * before it is deleted. A function is asked at each use, for archives that are registered later.
   */
  readonly archives?: RetentionArchives;
  /**
   * Encrypts the content columns before they are written and decrypts them after they are read: `{ kms }` with one data
   * key per tenant that the host's key service wraps, or `{ codec }` with the host's own codec. Rows written before
   * stay readable. Text search is off unless `search` is `"labels"`. Without it, encrypted rows are refused.
   */
  readonly encryption?: StoreEncryptionOptions;
  /** Skip automatic migration on open (tests only). */
  readonly skipMigrations?: boolean;
}
