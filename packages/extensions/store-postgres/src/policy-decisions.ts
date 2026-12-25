import type { ChainedPolicyDecisionStore, PreparePolicyDecisionOptions } from "@arnilo/prism-extensions/governance";
import { createSqlPolicyDecisionStore, type PolicyDecisionRow, type StoreDriver } from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { buildMigration021Ddl } from "./ddl.js";
import { createPostgresDriver, inTransaction, retryingSetup } from "./driver.js";
import {
  MIGRATION_LOCK_NAMESPACE,
  POLICY_LEDGER_LOCK_NAMESPACE,
  policyLedgerAdvisoryLockKey,
  qualifyTable,
  schemaAdvisoryLockKey,
} from "./identifiers.js";

export interface PostgresPolicyDecisionStoreOptions extends PreparePolicyDecisionOptions {
  /** An existing schema that holds the ledger table. Default `prism`. */
  readonly schema?: string;
}

/** Sends DDL only when the table is missing: a role that may only insert and select cannot run it at all. */
async function createMissingTable(pool: Pool, schema: string): Promise<void> {
  const { rows } = await pool.query("SELECT to_regclass($1) IS NOT NULL AS present", [qualifyTable(schema, "prism_policy_decisions")]);
  if (rows[0]?.present) return;
  await inTransaction(pool, async (client) => {
    // `IF NOT EXISTS` fails when two sessions create the table together. The lock also keeps a migration out.
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [MIGRATION_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)]);
    await client.query(buildMigration021Ddl(schema));
  });
}

/** The governance ledger on a pool of the host's own. Creates its table when it is missing. */
export function createPostgresPolicyDecisionStore(
  pool: Pool,
  options: PostgresPolicyDecisionStoreOptions = {},
): ChainedPolicyDecisionStore {
  const { schema = "prism", ...prepareOptions } = options;
  const ready = retryingSetup(() => createMissingTable(pool, schema));
  return policyDecisionStore(createPostgresDriver(pool), schema, prepareOptions, ready);
}

/** The ledger of a store that has run its migrations, over that store's driver. */
export function createPostgresPolicyDecisionStoreOnMigratedDb(
  driver: StoreDriver,
  schema: string,
  options: PreparePolicyDecisionOptions = {},
): ChainedPolicyDecisionStore {
  return policyDecisionStore(driver, schema, options);
}

function policyDecisionStore(
  driver: StoreDriver,
  schema: string,
  options: PreparePolicyDecisionOptions,
  ready?: () => Promise<void>,
): ChainedPolicyDecisionStore {
  return createSqlPolicyDecisionStore(driver, {
    ...options,
    ...(ready ? { ready } : {}),
    table: qualifyTable(schema, "prism_policy_decisions"),
    append: (append) =>
      driver.transaction(async (tx) => {
        // The lock is held until the commit. The tail read is a later statement, so it sees what the last holder wrote.
        await tx.run("SELECT pg_advisory_xact_lock($1, $2)", [
          POLICY_LEDGER_LOCK_NAMESPACE,
          policyLedgerAdvisoryLockKey(schema, append.tenantId),
        ]);
        const insert = append.insertAfter(await tx.get<PolicyDecisionRow>(append.tail.sql, append.tail.params));
        return tx.run(insert.sql, insert.params);
      }),
  });
}
