import type { Database } from "bun:sqlite";
import type { ChainedPolicyDecisionStore, PreparePolicyDecisionOptions } from "@arnilo/prism-extensions/governance";
import { createSqlPolicyDecisionStore, type PolicyDecisionAppend, type PolicyDecisionRow } from "@arnilo/prism-extensions/store-codecs";
import { MIGRATION_021_POLICY_DECISIONS } from "./ddl.js";
import { createSqliteDriver } from "./driver.js";

/** The governance ledger on a database handle of the host's own. Creates its table when it is missing. */
export function createSqlitePolicyDecisionStore(
  database: Database,
  options: PreparePolicyDecisionOptions = {},
): ChainedPolicyDecisionStore {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_policy_decisions'").get()) {
    database.transaction(() => database.exec(MIGRATION_021_POLICY_DECISIONS)).immediate();
  }
  return createSqlitePolicyDecisionStoreOnMigratedDb(database, options);
}

export function createSqlitePolicyDecisionStoreOnMigratedDb(
  database: Database,
  options: PreparePolicyDecisionOptions = {},
): ChainedPolicyDecisionStore {
  // `BEGIN IMMEDIATE` keeps every other writer of the file out between the tail read and the insert. It is one
  // synchronous transaction: other modules write on this connection, and an await would let them into it.
  const run = database.transaction((append: PolicyDecisionAppend) => {
    const tail = database.query(append.tail.sql).get(...(append.tail.params as string[])) as PolicyDecisionRow | null;
    const insert = append.insertAfter(tail ?? undefined);
    return { changes: database.query(insert.sql).run(...(insert.params as (string | number | null)[])).changes };
  });
  return createSqlPolicyDecisionStore(createSqliteDriver(database), {
    ...options,
    table: "prism_policy_decisions",
    append: (append) => run.immediate(append),
  });
}
