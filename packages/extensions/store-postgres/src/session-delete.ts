import type { OwnershipScope } from "@arnilo/prism";
import type { Pool, PoolClient } from "pg";
import { qualifyTable } from "./identifiers.js";

/** What one {@link deletePostgresSession} call did; `"held"` and `"missing"` wrote nothing. */
type PostgresSessionDeleteOutcome = "deleted" | "missing" | "held";

/**
 * The one session delete both `deleteSession` and `applyRetention` use (plan 241 Task 8), in one
 * transaction that starts by locking the session row (`FOR UPDATE`). `putLegalHold` on a session takes
 * the same row lock before its insert, so a hold placed during a delete either blocks it or waits for it.
 *
 * 1. the owner-column scope check (`checkScope`, default on): an absent, entry-less or foreign session is
 *    `"missing"`, and nothing tells the caller whether it exists; retention discovery skips it, since its
 *    ids are already owner-column-scoped and an entry-less session must still expire;
 * 2. the hold check by resource alone, with no owner filter, so a hold placed under any scope blocks the
 *    delete (`"held"`; `deleteSession` turns it into `ERR_PRISM_SESSION_HELD`, retention into `skippedHeld`);
 * 3. the row deletes, child rows first, the session record last.
 */
export async function deletePostgresSession(
  pool: Pool,
  schema: string,
  sessionId: string,
  options: { readonly scope?: OwnershipScope; readonly checkScope?: boolean } = {},
): Promise<PostgresSessionDeleteOutcome> {
  const sessions = qualifyTable(schema, "prism_sessions");
  const entries = qualifyTable(schema, "prism_session_entries");
  const runs = qualifyTable(schema, "prism_runs");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const outcome = await deleteInTransaction();
    await client.query(outcome === "deleted" ? "COMMIT" : "ROLLBACK");
    return outcome;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  async function deleteInTransaction(): Promise<PostgresSessionDeleteOutcome> {
    const locked = await client.query(`SELECT 1 FROM ${sessions} WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (locked.rowCount !== 1) return "missing";
    if (options.checkScope !== false && !(await postgresSessionInScope(client, { sessions, entries }, sessionId, options.scope))) {
      return "missing";
    }
    const held = await client.query(
      `SELECT 1 FROM ${qualifyTable(schema, "prism_legal_holds")} WHERE resource_kind = 'session' AND resource_id = $1 LIMIT 1`,
      [sessionId],
    );
    if (held.rowCount) return "held";
    for (const statement of [
      `DELETE FROM ${qualifyTable(schema, "prism_session_search")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_session_append_idempotency")} WHERE session_id = $1`,
      `DELETE FROM ${entries} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_branches")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_agent_events")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_agent_event_streams")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_tool_calls")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_usage")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_evaluations")} WHERE session_id = $1 OR run_id IN (SELECT id FROM ${runs} WHERE session_id = $1)`,
      `DELETE FROM ${runs} WHERE session_id = $1`,
      `DELETE FROM ${sessions} WHERE id = $1`,
    ]) {
      await client.query(statement, [sessionId]);
    }
    return "deleted";
  }
}

/**
 * Takes the session row lock {@link deletePostgresSession} takes, inside the caller's transaction, so a
 * hold insert and a delete of the same session serialize. An absent session takes no lock.
 */
export async function lockPostgresSessionRow(client: PoolClient, schema: string, sessionId: string): Promise<void> {
  await client.query(`SELECT 1 FROM ${qualifyTable(schema, "prism_sessions")} WHERE id = $1 FOR UPDATE`, [sessionId]);
}

const OWNER_COLUMNS = [
  ["tenantId", "tenant_id"],
  ["accountId", "account_id"],
  ["userId", "user_id"],
] as const;

/**
 * The scope filter every session read uses (plan 246 Task 1): one equality per named key on the session
 * row's owner columns. `append` keeps those columns as an index of the entry stamps (a column holds the
 * value every entry carries, or `NULL`), so this is the kernel's `entriesInScope` rule without a per-entry
 * scan. `alias` is the `prism_sessions` alias; params are appended to `params` and numbered after it.
 */
export function pushOwnerScopeFilters(filters: string[], params: unknown[], scope: OwnershipScope, alias: string): void {
  for (const [key, column] of OWNER_COLUMNS) {
    const value = scope[key];
    if (value === undefined) continue;
    params.push(value);
    filters.push(`${alias}.${column} = $${params.length}`);
  }
}

/** Fail-closed, non-enumerating scope check for `deleteSession`: an absent, entry-less, or foreign-scope session is a miss. */
async function postgresSessionInScope(
  client: PoolClient,
  tables: { sessions: string; entries: string },
  sessionId: string,
  scope: OwnershipScope | undefined,
): Promise<boolean> {
  const filters = [`EXISTS (SELECT 1 FROM ${tables.entries} present WHERE present.session_id = s.id)`];
  const params: unknown[] = [sessionId];
  if (scope) pushOwnerScopeFilters(filters, params, scope, "s");
  const result = await client.query(`SELECT 1 FROM ${tables.sessions} s WHERE s.id = $1 AND ${filters.join(" AND ")} LIMIT 1`, params);
  return result.rowCount === 1;
}
