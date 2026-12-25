import {
  assertSessionMetadataKey,
  type OwnershipScope,
  type PersistencePage,
  SESSION_METADATA_CONFLICT_CODE,
  SessionAppendConflictError,
  type SessionAppendManyOptions,
  type SessionAppendOptions,
  type SessionBranchRead,
  type SessionEntry,
  type SessionListQuery,
  SessionMetadataConflictError,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionSummary,
  validateSessionAppendBatch,
} from "@arnilo/prism";
import {
  canonicalSessionTimestamp,
  createSqlToolResults,
  decodeBranchCursor,
  decodeRows,
  encodeBranchCursor,
  encodeRow,
  PersistenceLifecycleError,
  plainRow,
  postgresDialect,
  readBranchTail,
  SESSION_ENTRIES_LINEAR_INDEX,
  SESSION_LINK_COLUMN_NAMES,
  type SessionEntryRow,
  searchIndexFields,
  sessionLinkColumns,
  sqlParams,
} from "@arnilo/prism-extensions/store-codecs";
import {
  APPEND_MANY_COLUMNS,
  type AppendManyStatementRow,
  type AppendStatementRow,
  buildAppendManyStatement,
  buildAppendStatement,
  commonOwner,
  entriesPrimaryKey,
  idempotencyPrimaryKey,
  insertAfterSession,
  isUniqueViolation,
  ownerStamps,
} from "./append-statements.js";
import { sharedReads, transactionScope } from "./driver.js";
import { qualifyTable } from "./identifiers.js";
import type { PostgresPersistence } from "./persistence.js";
import { deletePostgresSession } from "./session-delete.js";
import { findLatestLeafId, listPostgresSessions, searchPostgresSessions } from "./session-search.js";
import { type PostgresStoreContext, postgresRows } from "./store-context.js";

const ENTRIES = "prism_session_entries";
const { parentKey, rowToSessionEntry, sessionEntryToRow } = postgresRows;

/** The session half of the store: entry appends, transcript and branch reads, session records, listing and delete. */
export type PostgresSessionStore = Pick<
  PostgresPersistence,
  | "append"
  | "appendMany"
  | "list"
  | "get"
  | "listSessions"
  | "searchSessions"
  | "deleteSession"
  | "readBranchPath"
  | "tipCheck"
  | "listSuspended"
  | "appendSession"
  | "mergeSessionMetadata"
  | "putToolResult"
  | "readToolResult"
>;

export function createPostgresSessionStore(ctx: PostgresStoreContext): PostgresSessionStore {
  const { pool, readPool, schema, tables, queryLimits, codec, search } = ctx;
  const readPlain = (rows: readonly SessionEntryRow[]) => rows.map((row) => rowToSessionEntry(plainRow(ENTRIES, row)));
  const readRows = (rows: readonly SessionEntryRow[]): SessionEntry[] | Promise<SessionEntry[]> =>
    codec ? decodeRows(codec, ENTRIES, rows).then((decoded) => decoded.map(rowToSessionEntry)) : readPlain(rows);
  const sessions = tables.sessions;
  const entries = tables.entries;
  const searchTable = qualifyTable(schema, "prism_session_search");
  const idempotency = qualifyTable(schema, "prism_session_append_idempotency");
  const appendStatement = buildAppendStatement(sessions, entries, idempotency, searchTable, transactionScope(pool) !== undefined);
  const appendManyStatement = buildAppendManyStatement(sessions, entries, searchTable);

  async function readEntryBranch(query: SessionBranchRead): Promise<PersistencePage<SessionEntry>> {
    const start = query.cursor === undefined ? 0 : decodeBranchCursor(query.cursor);
    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit >= Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("Invalid branch pagination limit");
    }
    const leafId = query.leafId ?? (await findLatestLeafId(pool, entries, query.sessionId));
    if (!leafId) return { items: [] };

    if (query.from === "compaction") {
      // Plan 230 Task 3: the walk stops at the newest compaction's `throughEntryId`, so a long session's
      // compacted part is never read: two walks and, when the compaction pins older entries, one read by id.
      const items = await readBranchTail(
        {
          async walk(seedId, stop) {
            const stopClause = stop === undefined ? "" : "id" in stop ? "WHERE bp.id <> $4" : "WHERE bp.kind <> 'compaction'";
            const walked = await pool.query(
              `WITH RECURSIVE branch_path(id, parent_id, kind, depth) AS (
                 SELECT seed.id, seed.parent_id, seed.kind, 0 FROM ${entries} seed
                 WHERE seed.id = $1 AND seed.session_id = $2
                 UNION ALL
                 SELECT parent.id, parent.parent_id, parent.kind, bp.depth + 1
                 FROM branch_path bp
                 INNER JOIN ${entries} parent ON parent.id = bp.parent_id AND parent.session_id = $3
                 ${stopClause}
               )
               SELECT e.* FROM ${entries} e
               INNER JOIN branch_path bp ON e.id = bp.id
               ORDER BY bp.depth ASC`,
              [seedId, query.sessionId, query.sessionId, ...(stop !== undefined && "id" in stop ? [stop.id] : [])],
            );
            return readRows(walked.rows as SessionEntryRow[]);
          },
          async byIds(ids) {
            const found = await pool.query(`SELECT * FROM ${entries} WHERE session_id = $1 AND id = ANY($2::text[])`, [
              query.sessionId,
              [...ids],
            ]);
            return readRows(found.rows as SessionEntryRow[]);
          },
        },
        leafId,
      );
      const end = query.limit === undefined ? items.length : start + query.limit;
      return { items: items.slice(start, end), nextCursor: end < items.length ? encodeBranchCursor(end) : undefined };
    }

    // ponytail: no limit preserves full-chain reads; default paging needs the reader's 64-page cap revisited first.
    const page = sqlParams(postgresDialect, [leafId, query.sessionId, query.sessionId]);
    const result = await pool.query(
      `WITH RECURSIVE branch_path(id, depth) AS (
         SELECT seed.id, 0 FROM ${entries} seed
         WHERE seed.id = $1 AND seed.session_id = $2
         UNION ALL
         SELECT parent.id, bp.depth + 1
         FROM branch_path bp
         INNER JOIN ${entries} current ON current.id = bp.id
         INNER JOIN ${entries} parent ON parent.id = current.parent_id AND parent.session_id = current.session_id
         WHERE current.session_id = $3
       )
       SELECT e.* FROM ${entries} e
       INNER JOIN branch_path bp ON e.id = bp.id
       ORDER BY bp.depth DESC, e.timestamp ASC, e.id ASC
       ${postgresDialect.limitOffset(page, query.limit === undefined ? undefined : query.limit + 1, start)}`,
      page.values,
    );
    const rows = result.rows as SessionEntryRow[];
    const pageRows = query.limit === undefined ? rows : rows.slice(0, query.limit);
    return {
      items: codec ? await readRows(pageRows) : readPlain(pageRows),
      nextCursor: query.limit !== undefined && rows.length > query.limit ? encodeBranchCursor(start + query.limit) : undefined,
    };
  }

  return {
    async append(entry: SessionEntry, appendOptions?: SessionAppendOptions): Promise<void> {
      appendOptions?.signal?.throwIfAborted();
      const now = new Date().toISOString();
      const linearParent = appendOptions?.tip === true ? appendOptions.expectedParentId : undefined;
      const plain = sessionEntryToRow(entry);
      const row = codec ? await encodeRow(codec, ENTRIES, plain) : plainRow(ENTRIES, plain);
      // The last check before the write: encrypting can take a while.
      if (codec) appendOptions?.signal?.throwIfAborted();
      const indexed = searchIndexFields(entry, search);
      const links = sessionLinkColumns(entry);
      const owner = ownerStamps(entry);
      let rows: readonly AppendStatementRow[];
      try {
        // Plan 230 Task 4: one autocommit statement, so there is no transaction to roll back and a failure is
        // always the original error. (Row-level security needs a transaction.)
        const params = [
          row.id,
          row.session_id,
          row.parent_id,
          row.run_id,
          row.timestamp,
          row.kind,
          row.schema_version,
          row.message,
          row.event,
          row.model,
          row.previous_model,
          row.label,
          row.summary,
          row.data,
          row.metadata,
          linearParent !== undefined ? 1 : 0,
          now,
          appendOptions?.expectedParentId ?? null,
          parentKey(appendOptions?.expectedParentId),
          appendOptions?.idempotencyKey ?? null,
          links !== undefined,
          ...(links ?? SESSION_LINK_COLUMN_NAMES.map(() => null)),
          indexed?.label ?? null,
          indexed?.summary ?? null,
          indexed?.body ?? null,
          ...owner,
        ];
        rows = await insertAfterSession(
          pool,
          sessions,
          [row.session_id, now, ...owner],
          appendStatement,
          params,
          ([r]) => r?.inserted === true,
        );
      } catch (error) {
        // Every CTE reads one snapshot, so a concurrent writer surfaces as a unique violation, not an empty CTE.
        if (linearParent !== undefined && isUniqueViolation(error, SESSION_ENTRIES_LINEAR_INDEX)) {
          // Failure path only: the current leaf of the caller's own session.
          throw new SessionAppendConflictError({
            code: "session_append_conflict",
            expectedParentId: linearParent,
            currentLeafId: await findLatestLeafId(pool, entries, entry.sessionId),
          });
        }
        if (appendOptions?.idempotencyKey && isUniqueViolation(error, idempotencyPrimaryKey)) {
          throw new SessionAppendConflictError({ code: "session_append_conflict", idempotencyDuplicate: true });
        }
        if (isUniqueViolation(error, entriesPrimaryKey)) throw new Error(`Duplicate session entry id: ${entry.id}`);
        throw error;
      }
      const outcome = rows[0];
      if (outcome?.inserted) return;
      // Nothing was written; report the first failed check in today's order.
      if (appendOptions?.expectedParentId && !outcome?.parent_found) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: appendOptions.expectedParentId });
      }
      if (outcome?.key_found) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", idempotencyDuplicate: true });
      }
      if (row.parent_id !== null && outcome?.entry_parent_found === false) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: row.parent_id });
      }
      throw new Error(`Duplicate session entry id: ${entry.id}`);
    },

    tipCheck: true,
    listSuspended: true,

    async appendMany(batchEntries: readonly SessionEntry[], manyOptions?: SessionAppendManyOptions): Promise<void> {
      manyOptions?.signal?.throwIfAborted();
      const batch = validateSessionAppendBatch(batchEntries);
      if (!batch) return;
      const columns: unknown[][] = APPEND_MANY_COLUMNS.map(() => []);
      let links: readonly (string | null)[] | undefined;
      for (const entry of batchEntries) {
        const plain = sessionEntryToRow(entry);
        const row = codec ? await encodeRow(codec, ENTRIES, plain) : plainRow(ENTRIES, plain);
        const indexed = searchIndexFields(entry, search);
        const values = [
          row.id,
          row.parent_id,
          row.run_id,
          row.timestamp,
          row.kind,
          row.schema_version,
          row.message,
          row.event,
          row.model,
          row.previous_model,
          row.label,
          row.summary,
          row.data,
          row.metadata,
          indexed?.label ?? null,
          indexed?.summary ?? null,
          indexed?.body ?? null,
        ];
        for (const [index, value] of values.entries()) columns[index]?.push(value);
        links = sessionLinkColumns(entry) ?? links;
      }
      if (codec) manyOptions?.signal?.throwIfAborted();
      const owner = commonOwner(batchEntries);
      const now = new Date().toISOString();
      let rows: readonly AppendManyStatementRow[];
      try {
        const params = [
          ...columns,
          batch.sessionId,
          now,
          batch.externalParentIds,
          links !== undefined,
          ...(links ?? SESSION_LINK_COLUMN_NAMES.map(() => null)),
          ...owner.stamps,
          ...owner.agree,
        ];
        const wrote = ([r]: readonly AppendManyStatementRow[]) => r?.inserted === batchEntries.length;
        rows = await insertAfterSession(pool, sessions, [batch.sessionId, now, ...owner.stamps], appendManyStatement, params, wrote);
      } catch (error) {
        // A concurrent writer that took a batch id between the check and the insert.
        if (isUniqueViolation(error, entriesPrimaryKey))
          throw new Error(`Duplicate session entry id in batch for session ${batch.sessionId}`);
        throw error;
      }
      const outcome = rows[0];
      if (outcome && outcome.inserted === batchEntries.length) return;
      if (outcome?.missing_parent) {
        throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: outcome.missing_parent });
      }
      throw new Error(`Duplicate session entry id: ${outcome?.taken_id ?? "unknown"}`);
    },

    async list(sessionId: string): Promise<readonly SessionEntry[]> {
      const result = await pool.query(`SELECT * FROM ${entries} WHERE session_id = $1 ORDER BY seq ASC`, [sessionId]);
      return readRows(result.rows as SessionEntryRow[]);
    },

    async get(id: string): Promise<SessionEntry | undefined> {
      const result = await pool.query(`SELECT * FROM ${entries} WHERE id = $1 LIMIT 1`, [id]);
      const row = result.rows[0] as SessionEntryRow | undefined;
      return row ? (codec ? await readRows([row]) : readPlain([row]))[0] : undefined;
    },

    readBranchPath: readEntryBranch,

    async appendSession(record) {
      const result = await pool.query(
        `INSERT INTO ${sessions} (
          id, tenant_id, account_id, user_id, parent_session_id,
          agent_definition_id, agent_definition_version, created_at, updated_at,
          expires_at, retention_policy_id, metadata, version
        ) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1
        WHERE $13::bigint IS NULL OR $13::bigint = 0
           OR EXISTS (SELECT 1 FROM ${sessions} WHERE id = $1)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = EXCLUDED.updated_at,
          metadata = EXCLUDED.metadata,
          version = ${sessions}.version + 1
        WHERE ($13::bigint IS NULL)
           OR ($13::bigint > 0 AND ${sessions}.version = $13
               AND ${sessions}.tenant_id IS NOT DISTINCT FROM $2
               AND ${sessions}.account_id IS NOT DISTINCT FROM $3
               AND ${sessions}.user_id IS NOT DISTINCT FROM $4)
        RETURNING version`,
        [
          record.id,
          record.tenantId ?? null,
          record.accountId ?? null,
          record.userId ?? null,
          record.parentSessionId ?? null,
          record.agentDefinitionId ?? null,
          record.agentDefinitionVersion ?? null,
          record.createdAt,
          canonicalSessionTimestamp(record.updatedAt),
          record.expiresAt === undefined ? null : canonicalSessionTimestamp(record.expiresAt),
          record.retentionPolicyId ?? null,
          record.metadata === undefined ? null : sessionMetadataJson(record.metadata),
          record.expectedVersion ?? null,
        ],
      );
      const row = result.rows[0] as { version: number } | undefined;
      if (!row) {
        const current = await pool.query(`SELECT version FROM ${sessions} WHERE id = $1`, [record.id]);
        throw new SessionMetadataConflictError({
          code: SESSION_METADATA_CONFLICT_CODE,
          id: record.id,
          expectedVersion: record.expectedVersion ?? 0,
          currentVersion: (current.rows[0] as { version: number } | undefined)?.version ?? 0,
        });
      }
      return { version: Number(row.version) };
    },

    // Absent without a search index: the kernel reads the capability from the method.
    ...(search === "off"
      ? {}
      : {
          async searchSessions(query: SessionSearchQuery): Promise<PersistencePage<SessionSearchHit>> {
            return sharedReads(readPool, (target) => searchPostgresSessions(target, tables, searchTable, query, queryLimits, search));
          },
        }),

    async listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>> {
      // A pending suspension decides whether a session may be resumed, so that listing is never a stale read.
      return sharedReads(query.suspended === true ? pool : readPool, (target) => listPostgresSessions(target, tables, query, queryLimits));
    },

    ...createSqlToolResults(ctx.driver, tables, codec),

    async deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean> {
      // A refused delete writes nothing; a held session throws `ERR_PRISM_SESSION_HELD` (plan 241 Task 8).
      const outcome = await deletePostgresSession(pool, schema, sessionId, { scope });
      if (outcome === "held") {
        throw new PersistenceLifecycleError(`session ${sessionId} is under a legal hold`, "ERR_PRISM_SESSION_HELD");
      }
      return outcome === "deleted";
    },

    /**
     * The record-path merge the kernel's title handling uses: `metadata` is TEXT, so the patch is one
     * jsonb `||` (a shallow merge, right side wins) behind the `onlyIfMissing` guards, and `version`
     * bumps in the same statement.
     */
    async mergeSessionMetadata(id, patch, options) {
      const keys = Object.keys(patch);
      if (keys.length === 0) throw new TypeError("mergeSessionMetadata requires at least one metadata key");
      for (const key of keys) assertSessionMetadataKey(key);
      const patchJson = sessionMetadataJson(patch);
      const params: unknown[] = [patchJson, id];
      const guards = (options?.onlyIfMissing ?? []).map((key) => {
        params.push(assertSessionMetadataKey(key));
        return `(metadata::jsonb ->> $${params.length}) IS NULL`;
      });
      const result = await pool.query(
        `UPDATE ${sessions}
         SET metadata = (COALESCE(metadata, '{}')::jsonb || $1::jsonb)::text, version = version + 1
         WHERE id = $2${guards.length > 0 ? ` AND ${guards.join(" AND ")}` : ""}
         RETURNING version`,
        params,
      );
      const row = result.rows[0] as { version: number } | undefined;
      return row ? { version: Number(row.version) } : undefined;
    },
  };
}

// Session filters and merges cast to jsonb. Never collapse distinct keys by stripping NUL from a key.
function sessionMetadataJson(value: unknown): string {
  const json = JSON.stringify(value, (key, item) => {
    if (key.includes("\0")) throw new TypeError("Session metadata keys cannot contain NUL");
    return typeof item === "string" ? item.replaceAll("\0", "") : item;
  });
  if (json === undefined) throw new TypeError("Session metadata is not JSON-serializable");
  return json;
}
