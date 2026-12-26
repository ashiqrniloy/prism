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
  readBranchTail,
  SESSION_LINK_COLUMN_NAMES,
  type SessionEntryRow,
  searchIndexFields,
  sessionLinkColumns,
  sqliteDialect,
  sqlParams,
} from "@arnilo/prism-extensions/store-codecs";
import { sqliteBinds } from "./binds.js";
import type { SqlitePersistence } from "./persistence.js";
import { deleteSqliteSession } from "./session-delete.js";
import { findLatestLeafId, listSqliteSessions, searchSqliteSessions } from "./session-search.js";
import { SQLITE_ENSURE_SESSION_SQL, type SqliteStoreContext, sqliteRows } from "./store-context.js";

const ENTRIES = "prism_session_entries";
const { parentKey, rowToSessionEntry, sessionEntryToRow } = sqliteRows;

/** The session half of the store: entry appends, transcript and branch reads, session records, listing and delete. */
export type SqliteSessionStore = Pick<
  SqlitePersistence,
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

export function createSqliteSessionStore(ctx: SqliteStoreContext): SqliteSessionStore {
  const { db, queryLimits, codec, search } = ctx;
  /** The row to store. Encrypted before the transaction: nothing may wait while one is open. */
  const toRow = (entry: SessionEntry): SessionEntryRow | Promise<SessionEntryRow> => {
    const row = sessionEntryToRow(entry);
    return codec ? encodeRow(codec, ENTRIES, row) : plainRow(ENTRIES, row);
  };
  const readPlain = (rows: readonly SessionEntryRow[]) => rows.map((row) => rowToSessionEntry(plainRow(ENTRIES, row)));
  const readRows = (rows: readonly SessionEntryRow[]): SessionEntry[] | Promise<SessionEntry[]> =>
    codec ? decodeRows(codec, ENTRIES, rows).then((decoded) => decoded.map(rowToSessionEntry)) : readPlain(rows);
  const ensureSession = db.prepare(SQLITE_ENSURE_SESSION_SQL);
  const upsertSessionRecord = db.prepare(
    `INSERT INTO prism_sessions (
      id, tenant_id, account_id, user_id, parent_session_id,
      agent_definition_id, agent_definition_version, created_at, updated_at,
      expires_at, retention_policy_id, metadata, version
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1
    WHERE ? IS NULL OR ? = 0 OR EXISTS (SELECT 1 FROM prism_sessions WHERE id = ?)
    ON CONFLICT(id) DO UPDATE SET
      updated_at = excluded.updated_at,
      metadata = excluded.metadata,
      version = prism_sessions.version + 1
    WHERE (? IS NULL)
       OR (? > 0 AND prism_sessions.version = ? AND tenant_id IS ? AND account_id IS ? AND user_id IS ?)
    RETURNING version`,
  );
  // Plan 246 Task 1: the owner columns index the entry stamps. Per key, an entry-less row with a NULL column
  // takes the stamp; otherwise the column stays when it equals the stamp and becomes NULL when it does not.
  // NULL absorbs: once entries disagree (or one is unstamped) the session is in no named scope for that key.
  // Runs before the entry insert, so the EXISTS sees the entries written before this one.
  const updateSessionOwner = db.prepare(
    `UPDATE prism_sessions SET
      ${(["tenant_id", "account_id", "user_id"] as const)
        .map(
          (column, index) =>
            `${column} = CASE WHEN ${column} IS NULL AND NOT EXISTS (SELECT 1 FROM prism_session_entries WHERE session_id = ?1) THEN ?${index + 2} WHEN ${column} IS ?${index + 2} THEN ${column} ELSE NULL END`,
        )
        .join(",\n      ")}
     WHERE id = ?1`,
  );
  const setSessionLinks = db.prepare(
    `UPDATE prism_sessions SET ${SESSION_LINK_COLUMN_NAMES.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`,
  );
  const setSuspendedAt = db.prepare(`UPDATE prism_sessions SET suspended_at = ? WHERE id = ?`);
  const selectSessionVersion = db.prepare(`SELECT version FROM prism_sessions WHERE id = ?`);
  const selectParent = db.prepare(`SELECT 1 FROM prism_session_entries WHERE id = ? AND session_id = ? LIMIT 1`);
  const selectIdempotency = db.prepare(
    `SELECT entry_id FROM prism_session_append_idempotency
     WHERE session_id = ? AND expected_parent_id = ? AND idempotency_key = ?`,
  );
  const selectEntryById = db.prepare(`SELECT * FROM prism_session_entries WHERE id = ? LIMIT 1`);
  const insertEntry = db.prepare(
    `INSERT INTO prism_session_entries (
      id, session_id, parent_id, run_id, timestamp, kind, schema_version,
      message, event, model, previous_model, label, summary, data, metadata, linear
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Plan 230 Task 2: the partial unique index on (session_id, parent_id) WHERE linear = 1 is the guard;
  // this lookup (same transaction, same index) only names the conflict before the insert would fail.
  const selectLinearChild = db.prepare(`SELECT 1 FROM prism_session_entries WHERE session_id = ? AND parent_id = ? AND linear = 1 LIMIT 1`);
  const insertSearchFts = db.prepare(
    `INSERT INTO prism_session_search_fts(session_id, entry_id, label, summary, body)
     VALUES (?, ?, ?, ?, ?)`,
  );
  // Migration 018: the session's FTS rowids, so a session delete removes its search rows without a scan.
  const insertSearchRowid = db.prepare(`INSERT INTO prism_session_search_rowid (session_id, fts_rowid) VALUES (?, ?)`);
  const insertIdempotency = db.prepare(
    `INSERT INTO prism_session_append_idempotency (
      session_id, expected_parent_id, idempotency_key, entry_id, created_at
    ) VALUES (?, ?, ?, ?, ?)`,
  );
  const listEntries = db.prepare(`SELECT * FROM prism_session_entries WHERE session_id = ? ORDER BY rowid ASC`);

  async function readEntryBranch(query: SessionBranchRead): Promise<PersistencePage<SessionEntry>> {
    const start = query.cursor === undefined ? 0 : decodeBranchCursor(query.cursor);
    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit >= Number.MAX_SAFE_INTEGER)) {
      throw new RangeError("Invalid branch pagination limit");
    }
    const leafId = query.leafId ?? findLatestLeafId(db, query.sessionId);
    if (!leafId) return { items: [] };

    if (query.from === "compaction") {
      // Plan 230 Task 3: the walk stops at the newest compaction's `throughEntryId`, so a long session's
      // compacted part is never read. Same primary-key walk as below, with a stop condition.
      const items = await readBranchTail(
        {
          async walk(seedId, stop) {
            const stopClause = stop === undefined ? "" : "id" in stop ? "AND bp.id <> ?" : "AND bp.kind <> 'compaction'";
            const rows = db
              .query(
                `WITH RECURSIVE branch_path(id, parent_id, kind, depth) AS (
                   SELECT seed.id, seed.parent_id, seed.kind, 0 FROM prism_session_entries seed
                   WHERE seed.id = ? AND seed.session_id = ?
                   UNION ALL
                   SELECT parent.id, parent.parent_id, parent.kind, bp.depth + 1
                   FROM branch_path bp
                   INNER JOIN prism_session_entries parent ON parent.id = bp.parent_id
                   WHERE +parent.session_id = ? ${stopClause}
                 )
                 SELECT e.* FROM branch_path bp
                 CROSS JOIN prism_session_entries e ON e.id = bp.id
                 ORDER BY bp.depth ASC`,
              )
              .all(seedId, query.sessionId, query.sessionId, ...(stop !== undefined && "id" in stop ? [stop.id] : [])) as SessionEntryRow[];
            return readRows(rows);
          },
          async byIds(ids) {
            const rows = db
              .query("SELECT * FROM prism_session_entries WHERE session_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
              .all(query.sessionId, JSON.stringify(ids)) as SessionEntryRow[];
            return readRows(rows);
          },
        },
        leafId,
      );
      const end = query.limit === undefined ? items.length : start + query.limit;
      return { items: items.slice(start, end), nextCursor: end < items.length ? encodeBranchCursor(end) : undefined };
    }

    // ponytail: no limit preserves full-chain reads; default paging needs the reader's 64-page cap revisited first.
    // Each ancestor is found by primary key: the CTE carries parent_id, `+parent.session_id` keeps the planner off the
    // (session_id, id) index, and CROSS JOIN drives the final select from the path. Otherwise each step scans the session.
    const page = sqlParams(sqliteDialect, [leafId, query.sessionId, query.sessionId]);
    const rows = db
      .query(
        `WITH RECURSIVE branch_path(id, parent_id, depth) AS (
           SELECT seed.id, seed.parent_id, 0 FROM prism_session_entries seed
           WHERE seed.id = ? AND seed.session_id = ?
           UNION ALL
           SELECT parent.id, parent.parent_id, bp.depth + 1
           FROM branch_path bp
           INNER JOIN prism_session_entries parent ON parent.id = bp.parent_id
           WHERE +parent.session_id = ?
         )
         SELECT e.* FROM branch_path bp
         CROSS JOIN prism_session_entries e ON e.id = bp.id
         ORDER BY bp.depth DESC, e.timestamp ASC, e.id ASC
         ${sqliteDialect.limitOffset(page, query.limit === undefined ? undefined : query.limit + 1, start)}`,
      )
      .all(...sqliteBinds(page.values)) as SessionEntryRow[];

    const pageRows = query.limit === undefined ? rows : rows.slice(0, query.limit);
    return {
      items: codec ? await readRows(pageRows) : readPlain(pageRows),
      nextCursor: query.limit !== undefined && rows.length > query.limit ? encodeBranchCursor(start + query.limit) : undefined,
    };
  }

  /** The rows one entry owns: the entry, its search row, and the session's link columns for the links entry. */
  function writeEntryRows(entry: SessionEntry, row: SessionEntryRow, linear: boolean): void {
    updateSessionOwner.run(entry.sessionId, ...ownerStamps(entry));
    insertEntry.run(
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
      linear ? 1 : 0,
    );
    const indexed = searchIndexFields(entry, search);
    if (indexed) {
      const ftsRowid = insertSearchFts.run(row.session_id, row.id, indexed.label, indexed.summary, indexed.body).lastInsertRowid;
      insertSearchRowid.run(row.session_id, ftsRowid);
    }
    // The links entry is the source of truth; the session row's columns only index it.
    const links = sessionLinkColumns(entry);
    if (links) setSessionLinks.run(...links, entry.sessionId);
    // The tip marker follows the append order: a suspended_run at the tip sets it, a later non-package_state
    // entry clears it, and package_state leaves the previous marker in place (the kernel tip rule).
    if (entry.kind === "suspended_run") setSuspendedAt.run(entry.timestamp, entry.sessionId);
    else if (entry.kind !== "package_state") setSuspendedAt.run(null, entry.sessionId);
  }

  return {
    async append(entry: SessionEntry, appendOptions?: SessionAppendOptions): Promise<void> {
      appendOptions?.signal?.throwIfAborted();
      const encoding = toRow(entry);
      const row = encoding instanceof Promise ? await encoding : encoding;
      // The last check before the write: encrypting can take a while.
      if (codec) appendOptions?.signal?.throwIfAborted();
      const now = new Date().toISOString();
      const appendTx = db.transaction(() => {
        ensureSession.run(entry.sessionId, now, now);

        if (appendOptions?.expectedParentId) {
          const parent = selectParent.get(appendOptions.expectedParentId, entry.sessionId);
          if (!parent) {
            throw new SessionAppendConflictError({
              code: "session_append_conflict",
              expectedParentId: appendOptions.expectedParentId,
            });
          }
        }

        const expectedParent = parentKey(appendOptions?.expectedParentId);
        if (appendOptions?.idempotencyKey) {
          const existing = selectIdempotency.get(entry.sessionId, expectedParent, appendOptions.idempotencyKey) as
            | { entry_id: string }
            | undefined;
          if (existing) {
            throw new SessionAppendConflictError({
              code: "session_append_conflict",
              idempotencyDuplicate: true,
            });
          }
        }

        const linearParent = appendOptions?.tip === true ? appendOptions.expectedParentId : undefined;
        const linear = linearParent !== undefined;
        if (linearParent !== undefined && selectLinearChild.get(entry.sessionId, linearParent)) {
          throw new SessionAppendConflictError({
            code: "session_append_conflict",
            expectedParentId: linearParent,
            currentLeafId: findLatestLeafId(db, entry.sessionId),
          });
        }

        if (selectEntryById.get(entry.id)) throw new Error(`Duplicate session entry id: ${entry.id}`);
        writeEntryRows(entry, row, linear);

        if (appendOptions?.idempotencyKey) {
          insertIdempotency.run(entry.sessionId, expectedParent, appendOptions.idempotencyKey, entry.id, now);
        }
      });

      try {
        appendTx();
      } catch (error) {
        // The index is the backstop when another connection inserted the linear child between the lookup and the insert.
        if (appendOptions?.tip === true && appendOptions.expectedParentId !== undefined && isLinearIndexViolation(error)) {
          throw new SessionAppendConflictError({
            code: "session_append_conflict",
            expectedParentId: appendOptions.expectedParentId,
            currentLeafId: findLatestLeafId(db, entry.sessionId),
          });
        }
        throw error;
      }
    },

    async appendMany(batchEntries: readonly SessionEntry[], manyOptions?: SessionAppendManyOptions): Promise<void> {
      manyOptions?.signal?.throwIfAborted();
      const batch = validateSessionAppendBatch(batchEntries);
      if (!batch) return;
      const rows: SessionEntryRow[] = [];
      for (const entry of batchEntries) {
        const encoding = toRow(entry);
        rows.push(encoding instanceof Promise ? await encoding : encoding);
      }
      if (codec) manyOptions?.signal?.throwIfAborted();
      const now = new Date().toISOString();
      // Plan 230 Task 5: one transaction, so a failed check or insert writes nothing. Copies are not linear.
      db.transaction(() => {
        ensureSession.run(batch.sessionId, now, now);
        for (const parentId of batch.externalParentIds) {
          if (!selectParent.get(parentId, batch.sessionId)) {
            throw new SessionAppendConflictError({ code: "session_append_conflict", expectedParentId: parentId });
          }
        }
        for (const [index, entry] of batchEntries.entries()) {
          if (selectEntryById.get(entry.id)) throw new Error(`Duplicate session entry id: ${entry.id}`);
          writeEntryRows(entry, rows[index] as SessionEntryRow, false);
        }
      })();
    },

    async list(sessionId: string): Promise<readonly SessionEntry[]> {
      return readRows(listEntries.all(sessionId) as SessionEntryRow[]);
    },

    async get(id: string): Promise<SessionEntry | undefined> {
      const row = selectEntryById.get(id) as SessionEntryRow | undefined;
      return row ? (codec ? await readRows([row]) : readPlain([row]))[0] : undefined;
    },

    async listSessions(query: SessionListQuery): Promise<PersistencePage<SessionSummary>> {
      return listSqliteSessions(db, query, queryLimits);
    },

    async deleteSession(sessionId: string, scope?: OwnershipScope): Promise<boolean> {
      // A refused delete writes nothing; a held session throws `ERR_PRISM_SESSION_HELD` (plan 241 Task 8).
      const outcome = deleteSqliteSession(db, sessionId, { scope });
      if (outcome === "held") {
        throw new PersistenceLifecycleError(`session ${sessionId} is under a legal hold`, "ERR_PRISM_SESSION_HELD");
      }
      return outcome === "deleted";
    },

    readBranchPath: readEntryBranch,
    tipCheck: true,
    listSuspended: true,
    async appendSession(record) {
      const row = upsertSessionRecord.get(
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
        record.metadata === undefined ? null : JSON.stringify(record.metadata),
        record.expectedVersion ?? null,
        record.expectedVersion ?? null,
        record.id,
        record.expectedVersion ?? null,
        record.expectedVersion ?? null,
        record.expectedVersion ?? null,
        record.tenantId ?? null,
        record.accountId ?? null,
        record.userId ?? null,
      ) as { version: number } | undefined;
      if (!row) {
        const current = selectSessionVersion.get(record.id) as { version: number } | undefined;
        throw new SessionMetadataConflictError({
          code: SESSION_METADATA_CONFLICT_CODE,
          id: record.id,
          expectedVersion: record.expectedVersion ?? 0,
          currentVersion: current?.version ?? 0,
        });
      }
      return { version: Number(row.version) };
    },

    mergeSessionMetadata(id, patch, options) {
      const keys = Object.keys(patch);
      if (keys.length === 0) throw new TypeError("mergeSessionMetadata requires at least one metadata key");
      const assignments: string[] = [];
      const params: string[] = [];
      for (const key of keys) {
        const safeKey = assertSessionMetadataKey(key);
        const value = JSON.stringify(patch[key]);
        if (value === undefined) throw new TypeError(`mergeSessionMetadata value for "${safeKey}" is not JSON-serializable`);
        assignments.push(`'$."${safeKey}"', json(?)`);
        params.push(value);
      }
      const missing = (options?.onlyIfMissing ?? []).map((key) => `json_extract(metadata, '$."${assertSessionMetadataKey(key)}"') IS NULL`);
      const where = missing.length > 0 ? `id = ? AND ${missing.join(" AND ")}` : "id = ?";
      const row = db
        .prepare(
          `UPDATE prism_sessions
           SET metadata = json_set(COALESCE(metadata, '{}'), ${assignments.join(", ")}), version = version + 1
           WHERE ${where}
           RETURNING version`,
        )
        .get(...params, id) as { version: number } | undefined;
      return row ? { version: Number(row.version) } : undefined;
    },

    ...createSqlToolResults(ctx.driver, ctx.tables, codec),

    // Absent without a search index: the kernel reads the capability from the method.
    ...(search === "off"
      ? {}
      : {
          async searchSessions(query: SessionSearchQuery): Promise<PersistencePage<SessionSearchHit>> {
            return searchSqliteSessions(db, query, queryLimits, search);
          },
        }),
  };
}

/** The only unique key over (session_id, parent_id) is the partial linear index (migration 012). */
function isLinearIndexViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("UNIQUE constraint failed") &&
    error.message.includes("prism_session_entries.session_id, prism_session_entries.parent_id")
  );
}

/** An entry's owner stamps in column order; a missing or non-string stamp is `NULL` (it matches no named scope). */
function ownerStamps(entry: SessionEntry): [string | null, string | null, string | null] {
  const stamp = (key: "tenantId" | "accountId" | "userId") => {
    const value = entry.metadata?.[key];
    return typeof value === "string" ? value : null;
  };
  return [stamp("tenantId"), stamp("accountId"), stamp("userId")];
}
