import type { StoreDriver } from "@arnilo/prism-extensions/store-codecs";
import { HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey } from "./identifiers.js";

/**
 * The one lock between legal holds and deletes, for the whole schema and every resource kind, held to the end of
 * the caller's transaction. A hold insert takes it `"exclusive"`; a delete takes it `"shared"` as its first
 * statement and checks holds in a later statement, whose snapshot then includes every hold placed before it.
 * Deletes never wait for each other here, only for a hold insert (and it for them).
 */
export async function lockPostgresHolds(tx: Pick<StoreDriver, "run">, schema: string, mode: "exclusive" | "shared"): Promise<void> {
  const lock = mode === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await tx.run(`SELECT ${lock}($1, $2)`, [HOLD_LOCK_NAMESPACE, schemaAdvisoryLockKey(schema)]);
}
