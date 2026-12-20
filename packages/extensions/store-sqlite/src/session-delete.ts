import type { Database } from "bun:sqlite";
import type { OwnershipScope } from "@arnilo/prism";

/** What one {@link deleteSqliteSession} call did; `"held"` and `"missing"` wrote nothing. */
type SqliteSessionDeleteOutcome = "deleted" | "missing" | "held";

/**
 * The one session delete both `deleteSession` and `applyRetention` use (plan 241 Task 8), in one
 * immediate transaction so a hold placed by another connection cannot land between check and delete:
 *
 * 1. the owner-column scope check (`checkScope`, default on): an absent, entry-less or foreign session is
 *    `"missing"`, and nothing tells the caller whether it exists; retention discovery skips it, since its
 *    ids are already owner-column-scoped and an entry-less session must still expire;
 * 2. the hold check by resource alone, with no owner filter, so a hold placed under any scope blocks the
 *    delete (`"held"`; `deleteSession` turns it into `ERR_PRISM_SESSION_HELD`, retention into `skippedHeld`);
 * 3. the row deletes.
 */
export function deleteSqliteSession(
  db: Database,
  sessionId: string,
  options: { readonly scope?: OwnershipScope; readonly checkScope?: boolean } = {},
): SqliteSessionDeleteOutcome {
  return db
    .transaction((): SqliteSessionDeleteOutcome => {
      if (options.checkScope !== false && !sqliteSessionInScope(db, sessionId, options.scope)) return "missing";
      if (sqliteSessionHeld(db, sessionId)) return "held";
      return deleteSqliteSessionRows(db, sessionId) ? "deleted" : "missing";
    })
    .immediate();
}

/** Any hold on the session, whatever scope placed it (index `prism_legal_holds_resource_idx`, migration 014). */
function sqliteSessionHeld(db: Database, sessionId: string): boolean {
  return Boolean(db.query("SELECT 1 FROM prism_legal_holds WHERE resource_kind = 'session' AND resource_id = ? LIMIT 1").get(sessionId));
}

const OWNER_COLUMNS = [
  ["tenantId", "tenant_id"],
  ["accountId", "account_id"],
  ["userId", "user_id"],
] as const;

/**
 * The scope filter every session read uses (plan 246 Task 1): one equality per named key on the
 * session row's owner columns. `append` keeps those columns as an index of the entry stamps (a column
 * holds the value every entry carries, or `NULL`), so this is the kernel's `entriesInScope` rule
 * without a per-entry scan. `alias` is the `prism_sessions` alias of the query.
 */
export function ownerScopeFilters(scope: OwnershipScope, alias: string): { readonly clauses: string[]; readonly params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const [key, column] of OWNER_COLUMNS) {
    const value = scope[key];
    if (value === undefined) continue;
    clauses.push(`${alias}.${column} = ?`);
    params.push(value);
  }
  return { clauses, params };
}

/** Fail-closed, non-enumerating scope check for `deleteSession`: an absent, entry-less, or foreign-scope session is a miss. */
function sqliteSessionInScope(db: Database, sessionId: string, scope: OwnershipScope | undefined): boolean {
  const owner = ownerScopeFilters(scope ?? {}, "s");
  const clauses = ["EXISTS (SELECT 1 FROM prism_session_entries present WHERE present.session_id = s.id)", ...owner.clauses];
  // bun:sqlite's get() answers null (not undefined) on a miss, so the check is truthiness, not a nullish comparison.
  return Boolean(db.query(`SELECT 1 FROM prism_sessions s WHERE s.id = ? AND ${clauses.join(" AND ")}`).get(sessionId, ...owner.params));
}

/**
 * Child rows first, inside {@link deleteSqliteSession}'s transaction: the session's entries (and their FTS
 * rows and idempotency keys), runs (feedback cascades from `prism_runs` by foreign key), events,
 * tool calls, usage, and finally the session record; answers whether that record existed. The ownership
 * and hold decisions happen before this runs, never inside it.
 */
function deleteSqliteSessionRows(db: Database, sessionId: string): boolean {
  // `db.query` caches each prepared statement on the connection, so a delete prepares nothing after the first.
  // FTS5 cannot index `session_id`: the search rows go by rowid through the migration 018 map (no table scan).
  for (const statement of [
    "DELETE FROM prism_session_search_fts WHERE rowid IN (SELECT fts_rowid FROM prism_session_search_rowid WHERE session_id = ?)",
    "DELETE FROM prism_session_search_rowid WHERE session_id = ?",
    "DELETE FROM prism_session_append_idempotency WHERE session_id = ?",
    "DELETE FROM prism_session_entries WHERE session_id = ?",
    "DELETE FROM prism_agent_events WHERE session_id = ?",
    "DELETE FROM prism_agent_event_streams WHERE session_id = ?",
    "DELETE FROM prism_tool_calls WHERE session_id = ?",
    "DELETE FROM prism_usage WHERE session_id = ?",
    "DELETE FROM prism_evaluations WHERE session_id = ? OR run_id IN (SELECT id FROM prism_runs WHERE session_id = ?1)",
    "DELETE FROM prism_runs WHERE session_id = ?",
  ]) {
    db.query(statement).run(sessionId);
  }
  return db.query("DELETE FROM prism_sessions WHERE id = ?").run(sessionId).changes > 0;
}
