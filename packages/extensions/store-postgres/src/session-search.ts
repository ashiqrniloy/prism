import {
  type PersistencePage,
  type ResolvedSessionQueryLimits,
  resolveSessionSearchQuery,
  SESSION_SEARCH_WORKSPACE_METADATA_KEY,
  SESSION_TITLE_METADATA_KEY,
  type SessionListQuery,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionSummary,
} from "@arnilo/prism";
import {
  clipSearchSnippet,
  parseSessionMetadata,
  postgresDialect,
  type StoreTables,
  safeSearchMetadata,
  sessionLinkSummaryFields,
  sessionListQuery,
  sessionSearchTail,
  sqlParams,
} from "@arnilo/prism-extensions/store-codecs";
import type { Pool } from "pg";
import { postgresRows } from "./store-context.js";

const { encodeEntryCursor } = postgresRows;

export async function findLatestLeafId(pool: Pool, entriesTable: string, sessionId: string): Promise<string | undefined> {
  const result = await pool.query(
    `SELECT e.id FROM ${entriesTable} e
     WHERE e.session_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM ${entriesTable} child
         WHERE child.session_id = e.session_id AND child.parent_id = e.id
       )
     ORDER BY e.seq DESC
     LIMIT 1`,
    [sessionId],
  );
  return result.rows[0]?.id as string | undefined;
}

/** The latest leaf of each listed session in one query (a listing or search page): `DISTINCT ON` keeps the newest per session. */
export async function findLatestLeafIds(pool: Pool, entriesTable: string, sessionIds: readonly string[]): Promise<Map<string, string>> {
  const leaves = new Map<string, string>();
  if (sessionIds.length === 0) return leaves;
  const result = await pool.query(
    `SELECT DISTINCT ON (e.session_id) e.session_id, e.id FROM ${entriesTable} e
     WHERE e.session_id = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM ${entriesTable} child WHERE child.session_id = e.session_id AND child.parent_id = e.id)
     ORDER BY e.session_id, e.seq DESC`,
    [sessionIds],
  );
  for (const row of result.rows as Array<{ session_id: string; id: string }>) leaves.set(row.session_id, row.id);
  return leaves;
}

/**
 * Bounded session listing: one indexed page query on `prism_sessions(updated_at, id)` (migration 004),
 * plus one leaf query and one message-count query for the page — never per row, and never the
 * transcript. The scope filter is the owner columns (`sessionListQuery`), and the cursor is the
 * `(updated_at, id)` keyset pair `queryTable` and the search page already emit, so a page always
 * resumes strictly after the last served session.
 *
 * ponytail: the leaf and count queries touch only the entries of the page's sessions, so a very long
 * transcript makes a page cost linear in that session's entries. Denormalize the leaf id and message
 * count onto `prism_sessions` if a host measures it.
 */
export async function listPostgresSessions(
  pool: Pool,
  tables: StoreTables,
  query: SessionListQuery,
  limits: ResolvedSessionQueryLimits,
): Promise<PersistencePage<SessionSummary>> {
  query.signal?.throwIfAborted();
  const page = sessionListQuery(postgresDialect, tables, query, limits);
  const limit = page.limit;
  const result = await pool.query(page.sql, [...page.params]);
  query.signal?.throwIfAborted();

  const rows = result.rows as Array<{
    session_id: string;
    created_at: string;
    updated_at: string;
    metadata: string | null;
    [column: string]: unknown;
  }>;
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const sessionIds = pageRows.map((row) => row.session_id);
  const leafBySession = await findLatestLeafIds(pool, tables.entries, sessionIds);
  const messageCountBySession = new Map<string, number>();
  if (pageRows.length > 0) {
    const countRows = await pool.query(
      `SELECT session_id, COUNT(*) AS message_count FROM ${tables.entries}
       WHERE session_id = ANY($1::text[]) AND kind = 'message' GROUP BY session_id`,
      [sessionIds],
    );
    for (const row of countRows.rows as Array<{ session_id: string; message_count: string | number }>) {
      messageCountBySession.set(row.session_id, Number(row.message_count));
    }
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

export async function searchPostgresSessions(
  pool: Pool,
  tables: StoreTables,
  searchTable: string,
  query: SessionSearchQuery,
  limits: ResolvedSessionQueryLimits,
): Promise<PersistencePage<SessionSearchHit>> {
  const q = resolveSessionSearchQuery(query, limits);
  q.signal?.throwIfAborted();

  // Text-query parameters come first: the match CTE is written ahead of the WHERE clause.
  const params = sqlParams(postgresDialect);
  let ftsParam: string | undefined;
  let kindFilter = "";
  if (q.query) {
    ftsParam = params.bind(q.query);
    if (q.kind) kindFilter = `AND e.kind IN (${q.kind.map((kind) => params.bind(kind)).join(", ")})`;
  }
  const cte = buildPostgresSearchCte(tables.entries, searchTable, ftsParam, kindFilter, limits.ftsCandidates);
  const select = `SELECT s.id AS session_id, s.updated_at, s.metadata,
       (
         SELECT e.label FROM ${tables.entries} e
         WHERE e.session_id = s.id AND e.label IS NOT NULL
         ORDER BY e.seq DESC LIMIT 1
       ) AS label,
       (
         SELECT e.summary FROM ${tables.entries} e
         WHERE e.session_id = s.id AND e.summary IS NOT NULL
         ORDER BY e.seq DESC LIMIT 1
       ) AS summary${
         q.query
           ? `,
       m.entry_id AS entry_id,
       m.score AS score,
       m.snippet AS match_snippet,
       me.run_id AS run_id,
       (
         SELECT COUNT(*) FROM ${tables.entries} t
         WHERE t.session_id = s.id AND (t.timestamp, t.id) <= (me.timestamp, me.id)
       ) AS turn`
           : ""
       }
     FROM ${tables.sessions} s${
       q.query
         ? `
     JOIN best m ON m.session_id = s.id
     JOIN ${tables.entries} me ON me.id = m.entry_id`
         : ""
     }`;
  const result = await pool.query(
    `${cte}
     ${select}
     ${sessionSearchTail(params, tables, q)}`,
    params.values,
  );
  q.signal?.throwIfAborted();

  const rows = result.rows as Array<{
    session_id: string;
    updated_at: string;
    metadata: string | null;
    label: string | null;
    summary: string | null;
    entry_id?: string | null;
    score?: number | string | null;
    match_snippet?: string | null;
    run_id?: string | null;
    turn?: number | string | null;
  }>;
  const hasMore = rows.length > q.limit;
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows;
  // Plan 261 Task 10: one leaf query for the whole page, after the scope filter admitted its rows.
  const leafBySession = await findLatestLeafIds(
    pool,
    tables.entries,
    pageRows.map((row) => row.session_id),
  );
  const items: SessionSearchHit[] = [];
  for (const row of pageRows) {
    items.push({
      sessionId: row.session_id,
      leafId: leafBySession.get(row.session_id),
      updatedAt: row.updated_at,
      label: row.label ?? undefined,
      summary: row.summary ?? undefined,
      snippet: clipSearchSnippet(row.match_snippet ?? row.label ?? row.summary ?? undefined, limits.searchSnippetBytes),
      metadata: safeSearchMetadata(parseSessionMetadata(row.metadata)),
      entryId: row.entry_id ?? undefined,
      runId: row.run_id ?? undefined,
      turn: row.turn === null || row.turn === undefined ? undefined : Number(row.turn),
      score: row.score === null || row.score === undefined ? undefined : Number(row.score),
    });
  }
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeEntryCursor(last.updated_at, last.session_id) : undefined,
  };
}

function buildPostgresSearchCte(
  entries: string,
  searchTable: string,
  ftsParam: string | undefined,
  kindFilter: string,
  ftsCandidates: number,
): string {
  if (ftsParam === undefined) return "";
  return `WITH ranked AS (
       SELECT sr.session_id AS session_id, sr.entry_id AS entry_id,
              ts_rank_cd(sr.search_vector, plainto_tsquery('english', ${ftsParam})) AS score,
              ts_headline('english',
                CASE
                  WHEN to_tsvector('english', coalesce(sr.label, '')) @@ plainto_tsquery('english', ${ftsParam}) THEN sr.label
                  WHEN to_tsvector('english', coalesce(sr.summary, '')) @@ plainto_tsquery('english', ${ftsParam}) THEN sr.summary
                  ELSE sr.body
                END,
                plainto_tsquery('english', ${ftsParam}),
                'StartSel="", StopSel="", MaxWords=12, MinWords=6') AS snippet
       FROM ${searchTable} sr
       JOIN ${entries} e ON e.id = sr.entry_id
       WHERE sr.search_vector @@ plainto_tsquery('english', ${ftsParam}) ${kindFilter}
       ORDER BY score DESC, sr.entry_id
       LIMIT ${ftsCandidates}
     ),
     best AS (
       SELECT DISTINCT ON (session_id) session_id, entry_id, score, snippet
       FROM ranked
       ORDER BY session_id, score DESC, entry_id
     )`;
}
