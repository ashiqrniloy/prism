import type { OwnershipScope } from "@arnilo/prism";
import {
  heldSessionsSql,
  ownershipColumns,
  postgresDialect,
  rowToSessionState,
  type SqlSessionDeleteOutcome,
  type StoredSessionState,
  sameSessionState,
  sessionEvaluationsWhere,
  sessionRunsSql,
  sessionStateSql,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool, PoolClient } from "pg";
import { beginWithoutTimeouts, clientDriver, inTransaction } from "./driver.js";
import { lockPostgresHolds } from "./hold-lock.js";
import { qualifyTable } from "./identifiers.js";
import { postgresTables } from "./store-context.js";

/**
 * The one session delete both `deleteSession` and `applyRetention` use (plan 241 Task 8), in one
 * transaction that starts with the shared hold lock ({@link lockPostgresHolds}), so a hold placed during a
 * delete either blocks it or waits for it, and then locks the session row (`FOR UPDATE`) against other deletes.
 *
 * 1. the owner-column scope check (`checkScope`, default on): an absent, entry-less or foreign session is
 *    `"missing"`, and nothing tells the caller whether it exists; retention discovery skips it, since its
 *    ids are already owner-column-scoped and an entry-less session must still expire;
 * 2. the hold check by resource alone, with no owner filter, so a hold placed under any scope blocks the
 *    delete, whether it is on the session or on a row the delete would remove
 *    (`"held"`; `deleteSession` turns it into `ERR_PRISM_SESSION_HELD`, retention into `skippedHeld`);
 * 3. with `expected`, the session's state as retention saw it: any difference is `"changed"`, and the session
 *    stays for the next retention call. The row lock keeps appends out until the delete commits, and a lock on
 *    the session's runs keeps feedback out, whose foreign key is on the run;
 * 4. the row deletes, child rows first, the session record last.
 *
 * `untimed` is for retention: no statement or lock timeout applies.
 */
export async function deletePostgresSession(
  pool: Pool,
  schema: string,
  sessionId: string,
  options: {
    readonly scope?: OwnershipScope;
    readonly checkScope?: boolean;
    readonly expected?: StoredSessionState;
    readonly untimed?: boolean;
  } = {},
): Promise<SqlSessionDeleteOutcome> {
  const sessions = qualifyTable(schema, "prism_sessions");
  const entries = qualifyTable(schema, "prism_session_entries");
  // Every outcome but "deleted" wrote nothing, so its commit only releases the locks.
  return inTransaction(pool, deleteInTransaction, options.untimed ? beginWithoutTimeouts : undefined);

  async function deleteInTransaction(client: PoolClient): Promise<SqlSessionDeleteOutcome> {
    await lockPostgresHolds(clientDriver(client), schema, "shared");
    const locked = await client.query(`SELECT 1 FROM ${sessions} WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (locked.rowCount !== 1) return "missing";
    if (options.checkScope !== false && !(await postgresSessionInScope(client, { sessions, entries }, sessionId, options.scope))) {
      return "missing";
    }
    const tables = postgresTables(pool, schema);
    const held = await client.query(`${heldSessionsSql(postgresDialect, tables, "$1")} LIMIT 1`, [sessionId]);
    if (held.rowCount) return "held";
    const evaluations = `DELETE FROM ${tables.evaluations} WHERE (${sessionEvaluationsWhere(tables, "$1")})`;
    if (options.expected) {
      const runs = await client.query(`${sessionRunsSql(tables, "$1")} FOR UPDATE`, [sessionId]);
      const { rows } = await client.query(sessionStateSql(tables, "$1"), [sessionId]);
      if (!sameSessionState(options.expected, rowToSessionState(rows[0]), () => runs.rows)) return "changed";
      // Nothing locks out an evaluation. One statement counts and deletes, so one that came after the check above is
      // never deleted: it stops the delete, or stays like one that is appended later when there was none before.
      const { evaluationCount } = options.expected;
      const { rowCount } = await client.query(
        `${evaluations} AND (SELECT count(*) FROM ${tables.evaluations} WHERE ${sessionEvaluationsWhere(tables, "$1")}) = $2`,
        [sessionId, evaluationCount],
      );
      if (evaluationCount > 0 && rowCount === 0) return "changed";
    } else await client.query(evaluations, [sessionId]);
    for (const statement of [
      `DELETE FROM ${qualifyTable(schema, "prism_session_search")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_session_append_idempotency")} WHERE session_id = $1`,
      `DELETE FROM ${entries} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_agent_events")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_agent_event_streams")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_tool_calls")} WHERE session_id = $1`,
      `DELETE FROM ${qualifyTable(schema, "prism_usage")} WHERE session_id = $1`,
      `DELETE FROM ${tables.runs} WHERE session_id = $1`,
      `DELETE FROM ${sessions} WHERE id = $1`,
    ]) {
      await client.query(statement, [sessionId]);
    }
    return "deleted";
  }
}

/**
 * The scope filter every session read uses (plan 246 Task 1): one equality per named key on the session
 * row's owner columns. `append` keeps those columns as an index of the entry stamps (a column holds the
 * value every entry carries, or `NULL`), so this is the kernel's `entriesInScope` rule without a per-entry
 * scan. `alias` is the `prism_sessions` alias; params are appended to `params` and numbered after it.
 */
export function pushOwnerScopeFilters(filters: string[], params: unknown[], scope: OwnershipScope, alias: string): void {
  for (const [column, value] of ownershipColumns(scope)) {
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
