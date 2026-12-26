import type { SessionQueryLimits } from "@arnilo/prism";
/**
 * `@arnilo/prism-extensions/store-postgres` — the PostgreSQL session store (with its leases, lifecycle, run
 * ledger, event source, and schema migrations) as the `store` slot, over `pg`.
 *
 * `pg` is a dependency of this package alone and loads lazily: importing this module (or running an
 * agent that does not list it) never loads the driver.
 *
 * ```ts
 * import postgresStore from "@arnilo/prism-extensions/store-postgres";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model,
 *   packages: [postgresStore({ url: "env:PRISM_DATABASE_URL" })],
 * });
 * ```
 */

import { type AgentEventSourceOptions, definePackage, type JsonSchema, type PackageInstance, type SecretRedactor } from "@arnilo/prism";
import {
  configuredEncryption,
  type RetentionArchive,
  STORE_ENCRYPTION_CONFIG_SCHEMA,
  type StoreEncryptionConfig,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolConfig } from "pg";
import manifest from "../../package.json" with { type: "json" };

import { createPostgresPersistence } from "./persistence.js";
import { LONGEST_TIMEOUT_MS } from "./pools.js";

export { createPostgresCheckpointStore } from "./checkpoints.js";
export {
  ADAPTER_INDEX_NAMES,
  ADAPTER_TABLE_NAMES,
  buildMigration001Ddl,
  buildMigration002Ddl,
  buildMigration003Ddl,
  buildMigration004Ddl,
  buildMigration005Ddl,
  buildMigration006Ddl,
  buildMigration007Ddl,
  buildMigration008Ddl,
  buildMigration009Ddl,
  buildMigration010Ddl,
  buildMigration019Ddl,
  buildMigration020Ddl,
  buildMigration021Ddl,
  buildMigration022Ddl,
  buildMigration023Ddl,
  buildMigration024Ddl,
  buildMigration025Ddl,
  buildRollback015Ddl,
  buildRollback016Ddl,
  buildRollback017Ddl,
  buildRollback018Ddl,
  buildRollback019Ddl,
  buildRollback020Ddl,
  buildRollback021Ddl,
  buildRollback022Ddl,
  buildRollback023Ddl,
  buildRollback024Ddl,
  buildRollback025Ddl,
} from "./ddl.js";
export {
  type ClosablePostgresAgentEventSource,
  createPostgresAgentEventSource,
  type HeldEventDeletion,
  type PostgresAgentEventSource,
  type PostgresAgentEventSourceOptions,
} from "./event-source.js";
export { MIGRATION_LOCK_NAMESPACE, qualifyTable, quoteIdentifier, schemaAdvisoryLockKey, validateIdentifier } from "./identifiers.js";
export { createPostgresLeaseStore } from "./leases.js";
export { createPostgresPersistenceLifecycle } from "./lifecycle.js";
export { applyPostgresMigrations, assertPostgresSchemaReady } from "./migrations.js";
export type { PostgresPersistence, PostgresTenantPersistence } from "./persistence.js";
export { createPostgresPersistence, DEFAULT_POOL_MAX, DEFAULT_SCHEMA, reopenPostgresPersistence } from "./persistence.js";
export type { PostgresPolicyDecisionStoreOptions } from "./policy-decisions.js";
export { createPostgresPolicyDecisionStore } from "./policy-decisions.js";
export {
  type PostgresRowLevelSecurityDdlOptions,
  PostgresRowLevelSecurityError,
  type PostgresRowLevelSecurityErrorCode,
  postgresRowLevelSecurityDdl,
} from "./rls.js";
export type { PostgresPersistenceOptions } from "./types.js";

/** The service that answers the current tenant, for `rowLevelSecurity` in the config: a `() => string | undefined`. */
export const PERSISTENCE_TENANT_SERVICE = "persistence.tenant";

/** Pool tuning a JSON config may carry. A live `Pool` or `ssl` options stay code-only. */
export interface PostgresStorePoolConfig {
  readonly max?: number;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
}

/** Validated `packageConfig` for this package. `url` is a ref, never a connection string. */
export interface PostgresStoreConfig {
  readonly url?: string;
  readonly schema?: string;
  readonly pool?: PostgresStorePoolConfig;
  /** A ref to a second connection string, usually a replica, for listing, search and event, tool call and usage queries. */
  readonly readUrl?: string;
  /** PostgreSQL cancels a statement that runs longer. Default: the server's setting. */
  readonly statementTimeoutMs?: number;
  /** PostgreSQL cancels a statement that waits longer for a lock. Default: the server's setting. */
  readonly lockTimeoutMs?: number;
  /** `pg` closes a connection that does not answer in time. Needs a lower `statementTimeoutMs`. Default: no limit. */
  readonly queryTimeoutMs?: number;
  /** Store query limits (plan 239 Task 5); each defaults to the kernel's value. */
  readonly queryLimits?: SessionQueryLimits;
  /** Largest checkpoint, lifecycle or feedback page. Default 500. */
  readonly maxPageSize?: number;
  /** Provide the store's policy ledger as the `governance.ledger` service. Default `false`. */
  readonly ledger?: boolean;
  /** Encrypt stored content with one data key per tenant, wrapped by the `persistence.kms` service. Default off. */
  readonly encryption?: StoreEncryptionConfig;
  /** Let PostgreSQL separate tenants. The `persistence.tenant` service answers the current tenant. Default off. */
  readonly rowLevelSecurity?: {
    readonly enabled: boolean;
    /** A ref to a connection string with a `BYPASSRLS` role, for migrations and work across tenants. */
    readonly adminUrl?: string;
  };
}

/** Code-only factory options, for hosts that own a pool or want the store without a config ref. */
export interface PostgresStoreOptions {
  readonly pool?: Pool;
  readonly poolConfig?: Omit<PoolConfig, "connectionString" | "max">;
  readonly skipMigrations?: boolean;
  readonly feedbackRedactor?: SecretRedactor;
  readonly evaluationRedactor?: SecretRedactor;
  readonly eventSource?: AgentEventSourceOptions;
  readonly eventCursorSecret?: string | Uint8Array;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    // Ref only: the kernel refuses a literal in an `x-prism-secret` field before load.
    url: { type: "string", "x-prism-secret": true },
    schema: { type: "string", minLength: 1, maxLength: 63 },
    pool: {
      type: "object",
      properties: {
        max: { type: "number", minimum: 1 },
        connectionTimeoutMillis: { type: "number", minimum: 0 },
        idleTimeoutMillis: { type: "number", minimum: 0 },
      },
      additionalProperties: false,
    },
    readUrl: {
      type: "string",
      "x-prism-secret": true,
      description: "A second connection, usually a replica, for listing, search and event, tool call and usage queries.",
    },
    statementTimeoutMs: { type: "integer", minimum: 1, maximum: LONGEST_TIMEOUT_MS },
    lockTimeoutMs: { type: "integer", minimum: 1, maximum: LONGEST_TIMEOUT_MS },
    queryTimeoutMs: {
      type: "integer",
      minimum: 1,
      maximum: LONGEST_TIMEOUT_MS,
      description: "Needs a statementTimeoutMs that is lower.",
    },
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
    rowLevelSecurity: {
      // A project manifest cannot turn it off.
      "x-prism-authority": true,
      // Documentation only, and what `packageConformance` loads: it has no tenant service.
      examples: [{ enabled: false }],
      type: "object",
      description: `Lets PostgreSQL separate tenants. The "${PERSISTENCE_TENANT_SERVICE}" service answers the current tenant: list the package that provides it before the store.`,
      properties: {
        enabled: { type: "boolean" },
        adminUrl: {
          type: "string",
          "x-prism-secret": true,
          description: "A connection with a BYPASSRLS role, for migrations and work across tenants.",
        },
      },
      required: ["enabled"],
      additionalProperties: false,
    },
  },
  // `url` is checked in setup rather than declared required: a config schema whose required fields
  // cannot validate would fail package conformance, and the setup error names the field (plan 152).
  additionalProperties: false,
};

function definitionFor(options: PostgresStoreOptions) {
  return definePackage<PostgresStoreConfig>({
    name: "@arnilo/prism-extensions/store-postgres",
    version: manifest.version,
    description: "PostgreSQL session store with leases, lifecycle, event source, and schema migrations.",
    requires: { api: 3 },
    capabilities: ["slot:store", "credentials"],
    config: configSchema,
    setup: async (prism) => {
      if (!options.pool) {
        try {
          await import("pg");
        } catch {
          prism.status.note("warn", "Install pg to use store-postgres; no store registered.");
          return;
        }
      }
      const config = prism.config;
      const encryption = configuredEncryption(config.encryption, prism.services);
      const rowLevelSecurity = config.rowLevelSecurity?.enabled ? config.rowLevelSecurity : undefined;
      // Without the service it throws `missing_service`, before any connection.
      const tenant = rowLevelSecurity && prism.services.require<() => string | undefined>(PERSISTENCE_TENANT_SERVICE);
      const resolveUrl = async (key: "url" | "readUrl" | "rowLevelSecurity.adminUrl", ref: string) => {
        const secret = await prism.credentials.resolve(ref);
        if (!secret) {
          throw new Error(`prism-store-postgres: could not resolve the ${key} ref ${ref} through the credentials slot`);
        }
        return secret.value;
      };
      let connectionString: string | undefined;
      if (!options.pool) {
        const ref = config.url;
        if (typeof ref !== "string" || ref.length === 0) {
          throw new Error("prism-store-postgres: config needs url (an env: or keyring: ref for the PostgreSQL connection string)");
        }
        connectionString = await resolveUrl("url", ref);
      }
      const persistence = await createPostgresPersistence({
        ...options,
        ...(connectionString === undefined ? {} : { connectionString }),
        encryption,
        logger: prism.log,
        // Looked up when a policy is stored or applied, so the package that provides the archive can load later.
        archives: (name) => prism.services.consume<RetentionArchive>(`retention.archive.${name}`),
        schema: config.schema,
        poolMax: config.pool?.max,
        ...(config.readUrl === undefined ? {} : { readConnectionString: await resolveUrl("readUrl", config.readUrl) }),
        ...(tenant === undefined ? {} : { rowLevelSecurity: { tenant } }),
        ...(rowLevelSecurity?.adminUrl === undefined
          ? {}
          : { adminConnectionString: await resolveUrl("rowLevelSecurity.adminUrl", rowLevelSecurity.adminUrl) }),
        statementTimeoutMs: config.statementTimeoutMs,
        lockTimeoutMs: config.lockTimeoutMs,
        queryTimeoutMs: config.queryTimeoutMs,
        ...(config.queryLimits === undefined ? {} : { queryLimits: config.queryLimits }),
        ...(config.maxPageSize === undefined ? {} : { maxPageSize: config.maxPageSize }),
        poolConfig: {
          ...options.poolConfig,
          ...(config.pool?.connectionTimeoutMillis === undefined ? {} : { connectionTimeoutMillis: config.pool.connectionTimeoutMillis }),
          ...(config.pool?.idleTimeoutMillis === undefined ? {} : { idleTimeoutMillis: config.pool.idleTimeoutMillis }),
        },
      });
      prism.slots.store.provide(persistence);
      const { dataKeys } = persistence;
      if (dataKeys) prism.onDispose(() => dataKeys.evict());
      // The workflows service names are the cross-package contract (plan 168 Task 4); both stores share
      // the one pool above, so providing them opens no second connection.
      prism.services.provide("checkpoints", persistence.checkpoints);
      prism.services.provide("leases", persistence.leases);
      if (prism.config.ledger) prism.services.provide("governance.ledger", persistence.policyDecisions);
    },
  });
}

const definition = definitionFor({});

/** The package definition. Pass config through `packageConfig` or use {@link postgresStore}. */
export default definition;

/**
 * The package with `url` (and pool tuning) baked in, for `packages: [postgresStore({ url })]`. Code
 * options carry what a JSON config cannot: a caller-owned `Pool`, a redactor, or an event source
 * policy. A pool supplied here replaces the `url` ref.
 */
export function postgresStore(config: PostgresStoreConfig = {}, options: PostgresStoreOptions = {}): PackageInstance {
  return definitionFor(options)(config);
}
