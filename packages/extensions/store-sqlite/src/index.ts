/// <reference path="./bun-sqlite.d.ts" />
import type { SessionQueryLimits } from "@arnilo/prism";
/**
 * `@arnilo/prism-extensions/store-sqlite` — the SQLite session store (with its leases, lifecycle, and schema
 * migrations) as the `store` slot. `bun:sqlite` is built in; the module fails closed with a
 * runtime-naming error when it is imported outside Bun.
 *
 * ```ts
 * import sqliteStore from "@arnilo/prism-extensions/store-sqlite";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model,
 *   packages: [sqliteStore({ path: ".prism/sessions.db" })],
 * });
 * ```
 */

import { definePackage, type JsonSchema, type PackageInstance } from "@arnilo/prism";
import {
  configuredEncryption,
  type RetentionArchive,
  STORE_ENCRYPTION_CONFIG_SCHEMA,
  type StoreEncryptionConfig,
} from "@arnilo/prism-extensions/store-codecs";
import manifest from "../../package.json" with { type: "json" };

import { LONGEST_BUSY_TIMEOUT_MS } from "./migrations.js";
import { createSqlitePersistence } from "./persistence.js";

export { createSqliteCheckpointStore } from "./checkpoints.js";
export {
  ADAPTER_INDEX_NAMES,
  ADAPTER_TABLE_NAMES,
  MIGRATION_001_INIT,
  MIGRATION_002_USAGE_SCOPE,
  MIGRATION_003_RUN_FEEDBACK,
  MIGRATION_004_SESSION_SEARCH,
  MIGRATION_005_LIFECYCLE_HOLD_QUOTA,
  MIGRATION_006_AGENT_EVENT_SOURCE,
  MIGRATION_007_AGENT_EVENT_RETENTION_INDEX,
  MIGRATION_008_SESSION_VERSION,
  MIGRATION_009_RUN_PROMPT_VERSION,
  MIGRATION_010_SESSION_LINKS,
  MIGRATION_011_EVALUATIONS,
  ROLLBACK_015_SESSION_OWNER_COLUMNS,
  ROLLBACK_016_STORE_SERVICES,
  ROLLBACK_017_DROP_UNWRITTEN_TABLES,
  ROLLBACK_018_SESSION_SEARCH_ROWID,
  ROLLBACK_019_RUN_TRACE_ID,
  ROLLBACK_020_SESSION_SUSPENDED_MARKER,
  ROLLBACK_021_POLICY_DECISIONS,
  ROLLBACK_022_LEGAL_HOLD_EXPIRY,
  ROLLBACK_023_DATA_KEYS,
  ROLLBACK_024_EVENT_POSITION,
  ROLLBACK_025_TOOL_RESULTS,
} from "./ddl.js";
export {
  createSqliteAgentEventSource,
  type SqliteAgentEventSource,
  type SqliteAgentEventSourceOptions,
} from "./event-source.js";
export { createSqliteLeaseStore } from "./leases.js";
export { createSqlitePersistenceLifecycle } from "./lifecycle.js";
export {
  applySqliteMigrations,
  assertSqliteSchemaReady,
  configureSqliteDatabase,
  maybeRestrictFileMode,
} from "./migrations.js";
export type { SqlitePersistence } from "./persistence.js";
export { createSqlitePersistence, DEFAULT_BUSY_TIMEOUT_MS, reopenSqlitePersistence } from "./persistence.js";
export { createSqlitePolicyDecisionStore } from "./policy-decisions.js";
export type { SqlitePersistenceOptions } from "./types.js";

/** Validated `packageConfig` for this package. The host resolves `path` against the process cwd. */
export interface SqliteStoreConfig {
  readonly path: string;
  readonly busyTimeoutMs?: number;
  /** Store query limits (plan 239 Task 5); each defaults to the kernel's value. */
  readonly queryLimits?: SessionQueryLimits;
  /** Largest checkpoint, lifecycle or feedback page. Default 500. */
  readonly maxPageSize?: number;
  /** Provide the store's policy ledger as the `governance.ledger` service. Default `false`. */
  readonly ledger?: boolean;
  /** Encrypt stored content with one data key per tenant, wrapped by the `persistence.kms` service. Default off. */
  readonly encryption?: StoreEncryptionConfig;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    path: { "x-prism-authority": true, examples: ["/var/lib/prism/sessions.db"], type: "string", minLength: 1, maxLength: 4096 },
    busyTimeoutMs: { type: "integer", minimum: 0, maximum: LONGEST_BUSY_TIMEOUT_MS },
    queryLimits: {
      type: "object",
      description: "Store query limits: largest list and search page, search text, cursor and snippet bytes, full-text candidates.",
      properties: Object.fromEntries(
        ["maxListLimit", "maxSearchLimit", "maxSearchQueryBytes", "maxSearchCursorBytes", "searchSnippetBytes", "ftsCandidates"].map(
          (key) => [key, { type: "integer", minimum: 1 }],
        ),
      ),
      additionalProperties: false,
    },
    maxPageSize: { type: "integer", minimum: 1 },
    ledger: {
      type: "boolean",
      description: 'Provide the store\'s policy ledger as the "governance.ledger" service, for governance `audit.store: "service"`.',
    },
    encryption: STORE_ENCRYPTION_CONFIG_SCHEMA,
  },
  // `path` is checked in setup rather than declared required: a config schema whose defaults cannot
  // validate would fail package conformance, and the setup error names the field (plan 152 Task 6).
  additionalProperties: false,
};

const definition = definePackage<SqliteStoreConfig>({
  name: "@arnilo/prism-extensions/store-sqlite",
  version: manifest.version,
  description: "SQLite session store with leases, lifecycle, and schema migrations.",
  requires: { api: 2 },
  capabilities: ["slot:store"],
  config: configSchema,
  setup: (prism) => {
    const path = prism.config.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new Error("prism-store-sqlite: config needs path (the SQLite database file; use :memory: for tests)");
    }
    const persistence = createSqlitePersistence({
      encryption: configuredEncryption(prism.config.encryption, prism.services),
      filename: path,
      busyTimeoutMs: prism.config.busyTimeoutMs,
      // Looked up when a policy is stored or applied, so the package that provides the archive can load later.
      archives: (name) => prism.services.consume<RetentionArchive>(`retention.archive.${name}`),
      ...(prism.config.queryLimits === undefined ? {} : { queryLimits: prism.config.queryLimits }),
      ...(prism.config.maxPageSize === undefined ? {} : { maxPageSize: prism.config.maxPageSize }),
    });
    prism.slots.store.provide(persistence);
    const { dataKeys } = persistence;
    if (dataKeys) prism.onDispose(() => dataKeys.evict());
    // The workflows service names are the cross-package contract (plan 168 Task 4); both stores share the
    // one open `Database` above, so providing them opens no second handle.
    prism.services.provide("checkpoints", persistence.checkpoints);
    prism.services.provide("leases", persistence.leases);
    if (prism.config.ledger) prism.services.provide("governance.ledger", persistence.policyDecisions);
  },
});

/** The package definition. Pass `path` through `packageConfig` or use {@link sqliteStore}. */
export default definition;

/** The package with `path` baked in, for `packages: [sqliteStore({ path })]`. */
export function sqliteStore(config: SqliteStoreConfig): PackageInstance {
  return definition(config);
}
