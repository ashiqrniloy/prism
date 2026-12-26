import type { Database } from "bun:sqlite";
import {
  type PersistencePage,
  type ResolvedSessionQueryLimits,
  type ResolvedSessionSearchQuery,
  resolveSessionSearchQuery,
  SESSION_SEARCH_WORKSPACE_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  type SessionListQuery,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionSummary,
} from "@arnilo/prism";
import {
  assertSearchable,
  clipSearchSnippet,
  parseSessionMetadata,
  type SessionSearchText,
  safeSearchMetadata,
  searchHitMetadata,
  searchHitSummary,
  sessionLinkSummaryFields,
  sessionListQuery,
  sessionSearchTail,
  sqliteDialect,
  sqlParams,
} from "@arnilo/prism-extensions/store-codecs";
import { sqliteBinds } from "./binds.js";
import { SQLITE_TABLES, sqliteRows } from "./store-context.js";

const { encodeEntryCursor } = sqliteRows;

export function findLatestLeafId(db: Database, sessionId: string): string | undefined {
  const row = db
    .query(
      `SELECT e.id FROM prism_session_entries e
       WHERE e.session_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM prism_session_entries child
           WHERE child.session_id = e.session_id AND child.parent_id = e.id
         )
       ORDER BY e.rowid DESC
       LIMIT 1`,
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id;
}

/**
 * The latest leaf of each listed session in one statement (a listing or search page). The ids travel as one
 * JSON parameter, so the SQL text is fixed and `db.query` prepares it once per connection.
 */
export function findLatestLeafIds(db: Database, sessionIds: readonly string[]): Map<string, string> {
  const leaves = new Map<string, string>();
  if (sessionIds.length === 0) return leaves;
  // Leaves order per session (newest insert first); the first row wins for each session.
  const rows = db
    .query(
      `SELECT e.session_id, e.id FROM prism_session_entries e
       WHERE e.session_id IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM prism_session_entries child WHERE child.session_id = e.session_id AND child.parent_id = e.id)
       ORDER BY e.session_id ASC, e.rowid DESC`,
    )
    .all(JSON.stringify(sessionIds)) as { session_id: string; id: string }[];
  for (const row of rows) {
    if (!leaves.has(row.session_id)) leaves.set(row.session_id, row.id);
  }
  return leaves;
}

/**
 * Bounded session listing: one indexed page query on `prism_sessions(updated_at, id)` (migration 004),
 * plus one leaf query and one message-count query for the page — never per row, and never the
 * transcript. The scope filter is the owner columns (`ownerScopeFilters`), and the cursor is the
 * `(updated_at, id)` keyset pair the other SQL pages use, so a page always resumes strictly after the
 * last served session.
 *
 * ponytail: the leaf and count queries touch only the entries of the page's sessions (measured 5.7 ms
 * for a 20-session page over a 10k-entry database), so a very long transcript makes a page cost linear
 * in that session's entries. Denormalize the leaf id and message count onto `prism_sessions` if a host
 * measures it.
 */
export function listSqliteSessions(
  db: Database,
  query: SessionListQuery,
  limits: ResolvedSessionQueryLimits,
): PersistencePage<SessionSummary> {
  query.signal?.throwIfAborted();
  const page = sessionListQuery(sqliteDialect, SQLITE_TABLES, query, limits);
  const limit = page.limit;
  const rows = db.prepare(page.sql).all(...sqliteBinds(page.params)) as {
    session_id: string;
    created_at: string;
    updated_at: string;
    suspended_at?: string | null;
    metadata: string | null;
    [column: string]: unknown;
  }[];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const sessionIds = pageRows.map((row) => row.session_id);
  const leafBySession = findLatestLeafIds(db, sessionIds);
  const messageCountBySession = new Map<string, number>();
  if (pageRows.length > 0) {
    const countRows = db
      .query(
        `SELECT session_id, COUNT(*) AS message_count FROM prism_session_entries
         WHERE session_id IN (SELECT value FROM json_each(?)) AND kind = 'message' GROUP BY session_id`,
      )
      .all(JSON.stringify(sessionIds)) as { session_id: string; message_count: number }[];
    for (const row of countRows) messageCountBySession.set(row.session_id, Number(row.message_count));
  }

  const items: SessionSummary[] = pageRows.map((row) => {
    const safe = safeSearchMetadata(parseSessionMetadata(row.metadata));
    const title = safe?.[SESSION_TITLE_METADATA_KEY];
    const workspaceRoot = safe?.[SESSION_SEARCH_WORKSPACE_METADATA_KEY];
    const leafId = leafBySession.get(row.session_id);
    return {
      sessionId: row.session_id,
      ...(leafId === undefined ? {} : { leafId }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: messageCountBySession.get(row.session_id) ?? 0,
      ...(row.suspended_at !== null && row.suspended_at !== undefined ? { suspended: true } : {}),
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof workspaceRoot === "string" ? { metadata: { [SESSION_SEARCH_WORKSPACE_METADATA_KEY]: workspaceRoot } } : {}),
      ...sessionLinkSummaryFields(row),
    };
  });
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeEntryCursor(last.updated_at, last.session_id) : undefined,
  };
}

export function searchSqliteSessions(
  db: Database,
  query: SessionSearchQuery,
  limits: ResolvedSessionQueryLimits,
  text: SessionSearchText,
): PersistencePage<SessionSearchHit> {
  const q = resolveSessionSearchQuery(query, limits);
  assertSearchable(q, text);
  q.signal?.throwIfAborted();

  const params = sqlParams(sqliteDialect, matchParams(q, text));
  // Display fields (latest label/summary, branch leaf, turn) are fetched per returned page row:
  // correlated subqueries in this SELECT are evaluated for every candidate session before LIMIT.
  const rows = db
    .prepare(
      `${buildSqliteSearchCte(q, limits.ftsCandidates)}
     SELECT s.id AS session_id, s.updated_at, s.metadata${
       q.query
         ? `,
       m.entry_id AS entry_id,
       m.score AS score,
       m.snippet AS match_snippet,
       me.run_id AS run_id,
       me.timestamp AS match_timestamp,
       me.id AS match_entry_id`
         : ""
     }
     FROM prism_sessions s${q.query ? "\n     JOIN best m ON m.session_id = s.id\n     JOIN prism_session_entries me ON me.id = m.entry_id" : ""}
     ${sessionSearchTail(params, SQLITE_TABLES, q)}`,
    )
    .all(...sqliteBinds(params.values)) as Array<{
    session_id: string;
    updated_at: string;
    metadata: string | null;
    entry_id?: string | null;
    score?: number | null;
    match_snippet?: string | null;
    run_id?: string | null;
    match_timestamp?: string | null;
    match_entry_id?: string | null;
  }>;

  q.signal?.throwIfAborted();
  const hasMore = rows.length > q.limit;
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows;
  // Plan 261 Task 10: the page's display fields and turn numbers in one statement and its leaves in one more,
  // never one read per hit. Both run only over the page rows the scope filter above already admitted.
  const displayBySession = readSqliteSearchDisplay(db, pageRows);
  const leafBySession = findLatestLeafIds(
    db,
    pageRows.map((row) => row.session_id),
  );
  const items: SessionSearchHit[] = pageRows.map((row) => {
    const display = displayBySession.get(row.session_id);
    if (!display) throw new Error(`Session search display row missing for ${row.session_id}`);
    const summary = searchHitSummary(row.session_id, display.summary, text);
    const turn = display.turn === null ? undefined : Number(display.turn);
    const hit: SessionSearchHit = {
      sessionId: row.session_id,
      leafId: leafBySession.get(row.session_id),
      updatedAt: row.updated_at,
      messageCount: Number(display.message_count),
      label: display.label ?? undefined,
      summary,
      snippet: clipSearchSnippet(row.match_snippet ?? display.label ?? summary, limits.searchSnippetBytes),
      metadata: searchHitMetadata(row.metadata, text),
      entryId: row.entry_id ?? undefined,
      runId: row.run_id ?? undefined,
      turn,
      score: row.score ?? undefined,
    };
    return hit;
  });
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeEntryCursor(last.updated_at, last.session_id) : undefined,
  };
}

interface SqliteSearchDisplayRow {
  readonly session_id: string;
  readonly label: string | null;
  readonly summary: string | null;
  readonly message_count: number;
  readonly turn: number | null;
}

/**
 * Latest label and summary, message count, and the matched entry's turn for each page row, in one statement.
 * The page travels as one JSON parameter (`s` session id, `t`/`i` matched entry timestamp and id, or null), so
 * the SQL text is fixed and prepared once per connection.
 */
function readSqliteSearchDisplay(
  db: Database,
  pageRows: readonly { session_id: string; match_timestamp?: string | null; match_entry_id?: string | null }[],
): Map<string, SqliteSearchDisplayRow> {
  const display = new Map<string, SqliteSearchDisplayRow>();
  if (pageRows.length === 0) return display;
  const page = pageRows.map((row) => ({ s: row.session_id, t: row.match_timestamp ?? null, i: row.match_entry_id ?? null }));
  const rows = db
    .query(
      `WITH page(session_id, match_timestamp, match_entry_id) AS (
         SELECT json_extract(value, '$.s'), json_extract(value, '$.t'), json_extract(value, '$.i') FROM json_each(?)
       )
       SELECT page.session_id,
         (SELECT e.label FROM prism_session_entries e
           WHERE e.session_id = page.session_id AND e.label IS NOT NULL
           ORDER BY e.rowid DESC LIMIT 1) AS label,
         (SELECT e.summary FROM prism_session_entries e
           WHERE e.session_id = page.session_id AND e.summary IS NOT NULL
           ORDER BY e.rowid DESC LIMIT 1) AS summary,
         (SELECT COUNT(*) FROM prism_session_entries e
           WHERE e.session_id = page.session_id AND e.kind = 'message') AS message_count,
         CASE WHEN page.match_timestamp IS NULL THEN NULL ELSE
           (SELECT COUNT(*) FROM prism_session_entries t
             WHERE t.session_id = page.session_id
               AND (t.timestamp < page.match_timestamp OR (t.timestamp = page.match_timestamp AND t.id <= page.match_entry_id)))
         END AS turn
       FROM page`,
    )
    .all(JSON.stringify(page)) as SqliteSearchDisplayRow[];
  for (const row of rows) display.set(row.session_id, row);
  return display;
}

function fts5Phrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

/** FTS5 snippet window (words of context around the match). */
const SESSION_SEARCH_SNIPPET_TOKENS = 12;

/**
 * Best-matching entry per session for a text query: bounded FTS candidate rows, ranked by
 * bm25 (lower = better), then one row per session. `kind` filters which entries may match.
 */
function buildSqliteSearchCte(q: ResolvedSessionSearchQuery, ftsCandidates: number): string {
  if (!q.query) return "";
  const kindFilter = q.kind
    ? `JOIN prism_session_entries matched ON matched.id = prism_session_search_fts.entry_id
       WHERE prism_session_search_fts MATCH ? AND matched.kind IN (${q.kind.map(() => "?").join(", ")})`
    : `WHERE prism_session_search_fts MATCH ?`;
  return `WITH ranked AS (
       SELECT prism_session_search_fts.session_id AS session_id,
              prism_session_search_fts.entry_id AS entry_id,
              bm25(prism_session_search_fts) AS rank,
              snippet(prism_session_search_fts, -1, '', '', '…', ${SESSION_SEARCH_SNIPPET_TOKENS}) AS snippet
       FROM prism_session_search_fts
       ${kindFilter}
       ORDER BY rank, prism_session_search_fts.entry_id
       LIMIT ${ftsCandidates}
     ),
     best AS (
       SELECT session_id, entry_id, score, snippet
       FROM (
         SELECT session_id, entry_id, -rank AS score, snippet,
                row_number() OVER (PARTITION BY session_id ORDER BY rank, entry_id) AS rn
         FROM ranked
       )
       WHERE rn = 1
     )`;
}

/**
 * Parameters consumed by `buildSqliteSearchCte`, in SQL text order. A labels search names the column: rows written
 * before the store was encrypted still hold a summary and a body.
 */
function matchParams(q: ResolvedSessionSearchQuery, text: SessionSearchText): unknown[] {
  if (!q.query) return [];
  const phrase = fts5Phrase(q.query);
  return [text === "full" ? phrase : `label : ${phrase}`, ...(q.kind ?? [])];
}
