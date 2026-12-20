import type { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import type { JsonValue } from "@arnilo/prism";
import { assertAccessConstraint, assertAccessGrants, assertAuthorizationTenant, grantAllows, sourceIdFromRecord } from "../acl.js";
import { ASSOCIATION_INDEX_VERSION, associationNodes, associationNoteId, noteAssociationNode } from "../association.js";
import { resolveDirectoryAsOf, resolveDirectoryLimit } from "../directory.js";
import { MemoryValidationError } from "../errors.js";
import { LEXICAL_ANALYZER_VERSION, lexicalFields, lexicalQueryTerms } from "../lexical.js";
import { assertInvalidationBatch, assertShareGrant, HARD_LINEAGE_EDGES, recordBlocked } from "../lineage.js";
import {
  compareMemoryRecord,
  compareMemoryRecords,
  decodeMemoryCursor,
  decodeMetadataCursor,
  encodeMemoryCursor,
  encodeMetadataCursor,
} from "../pagination.js";
import { normalizeImportance } from "../scoring.js";
import type {
  AssociationNeighbours,
  LexicalStats,
  MemoryInvalidationRecord,
  MemoryLexicalCandidate,
  MemoryLexicalMatch,
  MemoryScope,
  MemoryShareGrant,
  MemoryVectorHit,
  MemoryVectorMetadataPage,
  MemoryVectorRecord,
  ScopeCounterKey,
  ScopeMarkKey,
  SourceAccessGrant,
  VectorLexicalQuery,
  VectorListResourcesQuery,
  VectorQuery,
  VectorScanMetadataQuery,
  VectorStore,
} from "../types.js";
import {
  assertFiniteVector,
  assertNotAborted,
  assertRecordEmbedding,
  assertTextLimit,
  cosineSimilarity,
  encodeScopeMark,
  requireNonEmptyString,
  requireScope,
  scopeMarkArgs,
} from "../util.js";
import {
  buildSqliteLexicalDdl,
  buildSqliteMemoryDdl,
  buildSqliteMemoryV3Migration,
  buildSqliteMemoryV5Migration,
  buildSqliteMemoryV6Migration,
  buildSqliteMemoryV7Migration,
  SQLITE_MEMORY_APPLICATION_ID,
  SQLITE_MEMORY_SCHEMA_VERSION,
} from "./ddl.js";

export { buildSqliteMemoryDdl } from "./ddl.js";

export interface SqliteMemoryStoresOptions {
  readonly path: string;
  readonly dimensions?: number;
  /**
   * Keep the association index (plan 219.1 Task 6); default true. `false` writes no edges and empties the index on
   * open, so `associations` answers empty; turning it back on rebuilds the index on the next open.
   */
  readonly associations?: boolean;
}

/** Replace one note's edges; runs inside the caller's write transaction. */
function writeAssociationRows(
  database: Database,
  scope: readonly [string, string, string],
  record: Pick<MemoryVectorRecord, "id" | "metadata">,
): number {
  database.query("DELETE FROM semantic_memory_assoc WHERE tenant_id=? AND resource_id=? AND thread_id=? AND id=?").run(...scope, record.id);
  const insert = database.query(
    "INSERT OR IGNORE INTO semantic_memory_assoc (tenant_id, resource_id, thread_id, id, node) VALUES (?, ?, ?, ?, ?)",
  );
  const nodes = associationNodes(record);
  for (const node of nodes) insert.run(...scope, record.id, node);
  return nodes.length;
}

/** Empty the association index and re-derive it from every stored note; runs inside the caller's transaction. */
/** Every row's analyzed fields, written again by this analyzer version. */
function reanalyzeLexicalRows(database: Database): void {
  const update = database.query("UPDATE semantic_memory SET lex_text=?, lex_keys=?, lex_cues=? WHERE rowid=?");
  for (const row of database.query<{ rowid: number; record: string }, []>("SELECT rowid, record FROM semantic_memory").all()) {
    const fields = lexicalFields(decode<MemoryVectorRecord>(row.record));
    update.run(fields.body, fields.keys, fields.cues, row.rowid);
  }
}

function rebuildAssociationRows(database: Database): number {
  database.exec("DELETE FROM semantic_memory_assoc");
  let written = 0;
  for (const row of database
    .query<{ tenant_id: string; resource_id: string; thread_id: string; record: string }, []>(
      "SELECT tenant_id, resource_id, thread_id, record FROM semantic_memory",
    )
    .all())
    written += writeAssociationRows(database, [row.tenant_id, row.resource_id, row.thread_id], decode<MemoryVectorRecord>(row.record));
  return written;
}
export interface SqliteMemoryStores {
  readonly vectorStore: Required<VectorStore>;
  close(): void;
}

/** The lifecycle columns the scan filters on, mirrored from the record at write time (plan 188.4 Task 2). */
function lifecycleColumns(
  record: MemoryVectorRecord,
  importance: number | undefined,
): { readonly status: string | null; readonly storage: number | null; readonly lastUseOrdinal: number | null } {
  const status = typeof record.metadata?.status === "string" ? record.metadata.status : null;
  const fabric = record.metadata?.fabric;
  const uses = fabric !== null && typeof fabric === "object" ? (fabric as { uses?: unknown }).uses : undefined;
  const last = Array.isArray(uses) ? (uses.at(-1) as { s?: unknown } | undefined)?.s : undefined;
  return {
    status,
    storage: importance ?? null,
    lastUseOrdinal: typeof last === "number" && Number.isSafeInteger(last) ? last : null,
  };
}

// Generations can exceed Number.MAX_SAFE_INTEGER; preserve their exact value and type.
function encode(value: unknown): string {
  return JSON.stringify(value, function (key, v) {
    return this === value && key === "generation" && typeof v === "bigint" ? { bigint: String(v) } : v;
  });
}
function decode<T>(value: string): T {
  const parsed = JSON.parse(value);
  if (parsed?.generation && typeof parsed.generation === "object" && typeof parsed.generation.bigint === "string") {
    parsed.generation = BigInt(parsed.generation.bigint);
  }
  return parsed as T;
}
function validGeneration(value: bigint | number): void {
  if (!(typeof value === "bigint" ? value >= 0n : Number.isSafeInteger(value) && value >= 0))
    throw new MemoryValidationError("generation must be a non-negative safe integer or bigint");
}

// The SQL form of `activeDirectoryNote`; julianday() is NULL for a malformed timestamp, which excludes the row (fail closed).
const FABRIC = "$.metadata.fabric";
/** The SQL form of `recordBlocked`: a self-invalidation other than `corrected`, or a derived row's blocked source. */
const NOT_BLOCKED = `NOT EXISTS (
    SELECT 1 FROM memory_state m
    WHERE m.tenant_id=s.tenant_id AND m.resource_id=s.resource_id AND m.thread_id=s.thread_id AND m.kind='invalidation'
      AND ((m.id=s.id AND json_extract(m.value,'$.reason') <> 'corrected')
        OR (m.id<>s.id AND EXISTS (SELECT 1 FROM json_each(s.record,'$.metadata._lineage.sourceIds') j WHERE j.value=m.id))))`;
const ACTIVE_NOTE = `s.tenant_id=? AND s.resource_id=? AND s.thread_id=?
  AND json_type(s.record,'${FABRIC}.kind')='text'
  AND COALESCE(json_extract(s.record,'$.consent.visible'),1) <> 0
  AND (COALESCE(json_extract(s.record,'$.metadata.status'),'') NOT IN ('candidate', 'archived') OR (json_extract(s.record,'$.metadata.status')='archived' AND json_extract(s.record,'${FABRIC}.archivedAt') IS NOT NULL AND julianday(json_extract(s.record,'${FABRIC}.archivedAt')) > julianday(?)))
  AND (json_type(s.record,'${FABRIC}.validFrom') IS NULL OR julianday(json_extract(s.record,'${FABRIC}.validFrom')) <= julianday(?))
  AND (json_type(s.record,'${FABRIC}.validTo') IS NULL OR julianday(json_extract(s.record,'${FABRIC}.validTo')) > julianday(?))
  AND ${NOT_BLOCKED}`;

/**
 * Opens a local SQLite file for a memory store: created mode 0600 when absent (`:memory:` creates no file), in strict
 * binding mode, with a 5 s busy timeout. The caller owns the schema and `close()`.
 */
export async function openSqliteDatabase(path: string): Promise<Database> {
  requireNonEmptyString(path, "path");
  if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
  const { Database } = await import("bun:sqlite");
  const db = new Database(path, { strict: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export async function createSqliteMemoryStores(options: SqliteMemoryStoresOptions): Promise<SqliteMemoryStores> {
  requireNonEmptyString(options.path, "path");
  if (options.dimensions !== undefined && (!Number.isInteger(options.dimensions) || options.dimensions < 1))
    throw new MemoryValidationError("dimensions must be a positive integer");
  let db: Database | undefined;
  let dimensions = options.dimensions;
  const associations = options.associations !== false;
  try {
    const openedDb = await openSqliteDatabase(options.path);
    db = openedDb;
    openedDb
      .transaction(() => {
        const app = openedDb.query<{ application_id: number }, []>("PRAGMA application_id").get()?.application_id;
        const version = openedDb.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
        const tables = openedDb.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
        if (app === 0 && version === 0 && tables.length === 0) {
          openedDb.exec(buildSqliteMemoryDdl());
          openedDb
            .query("INSERT INTO memory_config (id, dimensions, lexical_version) VALUES (1, ?, ?)")
            .run(dimensions ?? null, LEXICAL_ANALYZER_VERSION);
        } else if (app !== SQLITE_MEMORY_APPLICATION_ID) {
          throw new MemoryValidationError("Unknown SQLite memory schema");
        } else if (version === 2 || version === 3 || version === 4 || version === 5 || version === 6) {
          if (version === 2) openedDb.exec(buildSqliteMemoryV3Migration());
          // v5: drop the two-field index, re-analyze every row into the three fields, then build the new index once.
          const hasCues = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(semantic_memory)")
            .all()
            .some((column) => column.name === "lex_cues");
          if (version < 5) {
            openedDb.exec(buildSqliteMemoryV5Migration("semantic_memory", !hasCues));
            reanalyzeLexicalRows(openedDb);
            openedDb.exec(buildSqliteLexicalDdl());
            openedDb.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('rebuild')");
          }
          // v6: the association index arrives empty; the version check below fills it.
          const hasAssociationVersion = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(memory_config)")
            .all()
            .some((column) => column.name === "association_version");
          if (version < 6) openedDb.exec(buildSqliteMemoryV6Migration("semantic_memory", !hasAssociationVersion));
          // v7: the analyzer version column arrives NULL, so the check below re-analyzes every row once.
          const hasLexicalVersion = openedDb
            .query<{ name: string }, []>("PRAGMA table_info(memory_config)")
            .all()
            .some((column) => column.name === "lexical_version");
          if (!hasLexicalVersion) openedDb.exec(buildSqliteMemoryV7Migration());
          openedDb.exec(`PRAGMA user_version = ${SQLITE_MEMORY_SCHEMA_VERSION}`);
        } else if (version !== SQLITE_MEMORY_SCHEMA_VERSION) {
          throw new MemoryValidationError("Unknown SQLite memory schema");
        }
        openedDb.exec(
          "CREATE INDEX IF NOT EXISTS semantic_memory_session ON semantic_memory(tenant_id,resource_id,thread_id,json_extract(record,'$.metadata.fabric.session'),json_extract(record,'$.metadata.fabric.tRef'),id)",
        );
        const stored = openedDb
          .query<{ dimensions: number | null; association_version: number | null; lexical_version: number | null }, []>(
            "SELECT dimensions, association_version, lexical_version FROM memory_config WHERE id = 1",
          )
          .get();
        if (!stored) throw new MemoryValidationError("Missing SQLite memory configuration");
        // The analyzed fields are derived: written by another analyzer version, every row is analyzed again here (the
        // FTS triggers follow each update), in the open transaction.
        if (stored.lexical_version !== LEXICAL_ANALYZER_VERSION) {
          reanalyzeLexicalRows(openedDb);
          openedDb.query("UPDATE memory_config SET lexical_version = ? WHERE id = 1").run(LEXICAL_ANALYZER_VERSION);
        }
        // The association index is derived: built by another version, or with the setting flipped, it is rebuilt here.
        const associationVersion = associations ? ASSOCIATION_INDEX_VERSION : null;
        if (stored.association_version !== associationVersion) {
          if (associations) rebuildAssociationRows(openedDb);
          else openedDb.exec("DELETE FROM semantic_memory_assoc");
          openedDb.query("UPDATE memory_config SET association_version = ? WHERE id = 1").run(associationVersion);
        }
        if (dimensions !== undefined && stored.dimensions !== null && dimensions !== stored.dimensions)
          throw new MemoryValidationError("SQLite memory dimensions mismatch");
        dimensions ??= stored.dimensions ?? undefined;
        if (dimensions !== undefined && stored.dimensions === null) {
          const records = openedDb.query<{ record: string }, []>("SELECT record FROM semantic_memory").all();
          for (const row of records) {
            const embedding = decode<MemoryVectorRecord>(row.record).embedding;
            if (embedding.length) assertFiniteVector(embedding, "embedding", dimensions);
          }
          openedDb.query("UPDATE memory_config SET dimensions = ? WHERE id = 1").run(dimensions);
        }
        if (openedDb.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check !== "ok")
          throw new MemoryValidationError("Corrupt SQLite memory file");
        openedDb.query("SELECT record FROM semantic_memory LIMIT 0").all();
        openedDb.query("SELECT value FROM memory_state LIMIT 0").all();
        openedDb.query("SELECT value FROM memory_scope_counter LIMIT 0").all();
        openedDb.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts, rank) VALUES ('integrity-check', 1)");
      })
      .immediate();
  } catch {
    db?.close();
    throw new MemoryValidationError("Cannot open SQLite memory file: unknown, corrupt, or incompatible schema/configuration");
  }
  const database = db;
  // A scope with no generation pointer still reports the max generation of its records. Computing
  // that max is a full JSON scan, so cache it until a write can have changed it.
  const generationFallbacks = new Map<string, bigint | number | undefined>();
  const generationKey = (scope: MemoryScope): string => scopeArgs(scope).join("\0");
  // BM25F statistics per scope, valid for one write version: own writes clear it, and another connection's commit
  // changes `PRAGMA data_version`.
  const statsCache = new Map<string, { n: number; length: LexicalStats["length"]; df: Map<string, number> }>();
  let statsDataVersion: number | undefined;
  const writeVersionChanged = (): void => {
    statsCache.clear();
    generationFallbacks.clear();
  };
  function requireScanScope(query: VectorScanMetadataQuery): { readonly tenantId: string; readonly resourceId: string } {
    if (!Number.isInteger(query.limit) || query.limit < 1) throw new MemoryValidationError("scan limit must be a positive integer");
    return {
      tenantId: requireNonEmptyString(query.scope?.tenantId, "tenantId"),
      resourceId: requireNonEmptyString(query.scope?.resourceId, "resourceId"),
    };
  }
  function counterArgs(key: ScopeCounterKey): [string, string, string] {
    if (key.name !== "sessions" && key.name !== "changes") throw new MemoryValidationError("unknown scope counter name");
    return [requireNonEmptyString(key.tenantId, "tenantId"), requireNonEmptyString(key.resourceId, "resourceId"), key.name];
  }
  /** The change sequence (plan 221 Task 2): one tick per write call per resource, inside the write's transaction. */
  function bumpChanges(resources: Iterable<readonly [string, string]>): void {
    const seen = new Set<string>();
    for (const [tenantId, resourceId] of resources) {
      const key = `${tenantId}\u0000${resourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      database
        .query(
          `INSERT INTO memory_scope_counter (tenant_id, resource_id, name, value) VALUES (?, ?, 'changes', 1)
           ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = value + 1`,
        )
        .run(tenantId, resourceId);
    }
  }
  const scopeArgs = (scope: MemoryScope, thread = true): [string, string, string] => {
    const s = requireScope(scope, thread);
    return [s.tenantId, s.resourceId, s.threadId ?? ""];
  };
  function state<T>(scope: MemoryScope, kind: string, id: string): T | undefined {
    const row = database
      .query<{ value: string }, [string, string, string, string, string]>(
        "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind=? AND id=?",
      )
      .get(...scopeArgs(scope), kind, id);
    return row ? decode<T>(row.value) : undefined;
  }
  function putState(scope: MemoryScope, kind: string, id: string, value: unknown): void {
    database
      .query(
        "INSERT INTO memory_state VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id,resource_id,thread_id,kind,id) DO UPDATE SET value=excluded.value",
      )
      .run(...scopeArgs(scope), kind, id, encode(value));
  }
  function removeState(scope: MemoryScope, kind: string, id: string): void {
    database
      .query("DELETE FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind=? AND id=?")
      .run(...scopeArgs(scope), kind, id);
  }
  function rows(scope: MemoryScope): MemoryVectorRecord[] {
    return database
      .query<{ record: string }, [string, string, string]>(
        "SELECT record FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=?",
      )
      .all(...scopeArgs(scope))
      .map((row) => decode<MemoryVectorRecord>(row.record));
  }
  function invalidated(scope: MemoryScope): MemoryInvalidationRecord[] {
    return database
      .query<{ value: string }, [string, string, string]>(
        "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id=? AND kind='invalidation'",
      )
      .all(...scopeArgs(scope))
      .map((row) => decode<MemoryInvalidationRecord>(row.value));
  }
  function currentGeneration(scope: MemoryScope): bigint | number | undefined {
    const pointer = state<{ generation: bigint | number }>(scope, "generation", "");
    if (pointer) return pointer.generation;
    // Do not decode every record just to find a maximum; json_extract keeps this O(scope rows) in
    // SQLite rather than O(scope rows) JSON.parse in TypeScript on every lexical query.
    const key = generationKey(scope);
    if (generationFallbacks.has(key)) return generationFallbacks.get(key);
    const found = database
      .query<{ kind: string; value: string | number }, [string, string, string]>(
        "SELECT json_type(record,'$.generation') AS kind, CASE json_type(record,'$.generation') WHEN 'object' THEN json_extract(record,'$.generation.bigint') ELSE json_extract(record,'$.generation') END AS value FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=? AND json_extract(record,'$.generation') IS NOT NULL ORDER BY CAST(value AS NUMERIC) DESC LIMIT 1",
      )
      .get(...scopeArgs(scope));
    const max = found === null || found === undefined ? undefined : found.kind === "object" ? BigInt(found.value) : Number(found.value);
    generationFallbacks.set(key, max);
    return max;
  }
  function rank(query: VectorQuery, candidates: MemoryVectorHit[]): MemoryVectorHit[] {
    if (!Number.isInteger(query.topK) || query.topK < 1) throw new MemoryValidationError("topK must be a positive integer");
    const hits = visible(query, candidates);
    hits.sort((a, b) => b.score - a.score || a.sequence - b.sequence || a.id.localeCompare(b.id));
    return hits.slice(0, query.topK);
  }
  /**
   * Rows of the exact scope matching any analyzed term, in `query.ids` when given (bounded, applied in SQL). With `ids`
   * and `skipMatch` the ids are read by key and the full-text match is skipped: it would scan every posting of each term.
   */
  function lexicalRows<Row>(columns: string, query: VectorLexicalQuery, terms: readonly string[]): Row[] {
    if (query.ids && query.ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError("query ids exceed hard cap");
    const ids = query.ids ? ` AND m.id IN (${query.ids.map(() => "?").join(",")})` : "";
    if (query.ids && query.skipMatch)
      return database
        .query<Row, string[]>(`SELECT ${columns} FROM semantic_memory m WHERE m.tenant_id=? AND m.resource_id=? AND m.thread_id=?${ids}`)
        .all(...scopeArgs(query), ...query.ids);
    // Analyzed terms, each quoted: they are letters, marks and digits only, never FTS operators.
    const match = terms.map((term) => `"${term}"`).join(" OR ");
    return database
      .query<Row, string[]>(
        `SELECT ${columns} FROM semantic_memory_fts JOIN semantic_memory m ON m.rowid=semantic_memory_fts.rowid WHERE semantic_memory_fts MATCH ? AND m.tenant_id=? AND m.resource_id=? AND m.thread_id=?${ids}`,
      )
      .all(match, ...scopeArgs(query), ...(query.ids ?? []));
  }
  /** The predicates every leg shares: ids, generation, invalidation and ACL (with the opt-in denial report). */
  function visible<T extends MemoryVectorHit>(query: VectorQuery | VectorLexicalQuery, candidates: T[]): T[] {
    assertNotAborted(query.signal);
    scopeArgs(query);
    if (query.ids && query.ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError("query ids exceed hard cap");
    const auth = query.authorization ? assertAccessConstraint(query.authorization) : undefined;
    if (auth) assertAuthorizationTenant(auth, query.tenantId);
    const blocked = new Map(invalidated(query).map((x) => [x.id, x]));
    const generation = currentGeneration(query);
    const denied = new Map<string, "no_grant" | "version_mismatch">();
    const hits = candidates.filter((record) => {
      if (query.ids && !query.ids.includes(record.id)) return false;
      if (generation !== undefined && record.generation !== undefined && BigInt(record.generation) !== BigInt(generation)) return false;
      if (recordBlocked(record, blocked)) return false;
      if (auth) {
        const sourceId = sourceIdFromRecord(record);
        const grant = sourceId ? state<SourceAccessGrant>(query, "acl", sourceId) : undefined;
        if (!grant || !grantAllows({ ...grant, principalIds: grant.principalIds ?? [], groupIds: grant.groupIds ?? [] }, auth)) {
          if (sourceId)
            denied.set(
              sourceId,
              grant && auth.accessVersion !== undefined && grant.accessVersion !== auth.accessVersion ? "version_mismatch" : "no_grant",
            );
          return false;
        }
      }
      return true;
    });
    if (auth) query.onDeniedSources?.([...denied].map(([sourceId, reason]) => ({ sourceId, reason })));
    return hits;
  }
  const vectorStore: Required<VectorStore> = {
    authorization: "acl",
    lineage: "invalidation",
    lexicalModes: ["fts", "bm25"],
    async upsert(records, opts = {}) {
      assertNotAborted(opts.signal);
      database
        .transaction(() => {
          for (const record of records) {
            const scope = scopeArgs(record);
            requireNonEmptyString(record.id, "id");
            assertTextLimit(record.text, 64_384, "vector text");
            assertRecordEmbedding(record, dimensions);
            if (!Number.isInteger(record.sequence)) throw new MemoryValidationError("sequence must be an integer");
            if (record.generation !== undefined) validGeneration(record.generation);
            if (record.embedderId !== undefined && (!record.embedderId.length || record.embedderId.length > 256))
              throw new MemoryValidationError("Invalid embedderId");
            const importance = normalizeImportance(record.importance);
            const index = lifecycleColumns(record, importance);
            const fields = lexicalFields(record);
            database
              .query(
                `INSERT INTO semantic_memory
                   (tenant_id, resource_id, thread_id, id, text, record, lex_text, lex_keys, lex_cues, status, storage, last_use_ordinal)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(tenant_id,resource_id,thread_id,id) DO UPDATE SET
                   text=excluded.text, record=excluded.record, lex_text=excluded.lex_text, lex_keys=excluded.lex_keys,
                   lex_cues=excluded.lex_cues, status=excluded.status, storage=excluded.storage, last_use_ordinal=excluded.last_use_ordinal`,
              )
              .run(
                ...scope,
                record.id,
                record.text,
                encode({ ...record, ...(importance !== undefined ? { importance } : {}) }),
                fields.body,
                fields.keys,
                fields.cues,
                index.status,
                index.storage,
                index.lastUseOrdinal,
              );
            if (associations) writeAssociationRows(database, scope, record);
          }
          bumpChanges(records.map((record) => [record.tenantId, record.resourceId] as const));
        })
        .immediate();
      writeVersionChanged();
    },
    async query(query) {
      assertNotAborted(query.signal);
      // An embedding-less (lexical-only) memory has no vector leg.
      if (query.embedding.length === 0) return rank(query, []);
      assertFiniteVector(query.embedding, "query embedding", dimensions);
      return rank(
        query,
        rows(query)
          .filter((r) => r.embedding.length === query.embedding.length)
          .map((r) => ({ ...r, score: cosineSimilarity(query.embedding, r.embedding) })),
      );
    },
    async lexicalQuery(query) {
      assertNotAborted(query.signal);
      scopeArgs(query);
      const terms = lexicalQueryTerms(query.terms);
      if (terms.length === 0) return [];
      const matches = lexicalRows<{ record: string; lex_text: string; lex_keys: string; lex_cues: string }>(
        "m.record, m.lex_text, m.lex_keys, m.lex_cues",
        query,
        terms,
      ).map(
        (row): MemoryLexicalCandidate => ({
          ...decode<MemoryVectorRecord>(row.record),
          score: 0,
          fields: { body: row.lex_text, keys: row.lex_keys, cues: row.lex_cues },
        }),
      );
      return visible(query, matches);
    },
    async lexicalMatch(query) {
      assertNotAborted(query.signal);
      scopeArgs(query);
      const terms = lexicalQueryTerms(query.terms);
      if (terms.length === 0) return [];
      // No record JSON is read: visibility is applied by the by-id read of the hits (`queryLexical`).
      return lexicalRows<{ id: string; lex_text: string; lex_keys: string; lex_cues: string }>(
        "m.id, m.lex_text, m.lex_keys, m.lex_cues",
        query,
        terms,
      ).map((row): MemoryLexicalMatch => ({ id: row.id, fields: { body: row.lex_text, keys: row.lex_keys, cues: row.lex_cues } }));
    },
    async lexicalStats(scope, terms, options = {}) {
      assertNotAborted(options.signal);
      const args = scopeArgs(scope);
      const wanted = lexicalQueryTerms(terms);
      const dataVersion = database.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
      if (dataVersion !== statsDataVersion) {
        statsDataVersion = dataVersion;
        statsCache.clear();
      }
      const key = args.join("\0");
      let cached = statsCache.get(key);
      if (cached === undefined) {
        const tokens = (column: string) =>
          `COALESCE(SUM(CASE WHEN ${column}='' THEN 0 ELSE length(${column})-length(replace(${column},' ',''))+1 END),0)`;
        const row = database
          .query<{ n: number; body: number; keys: number; cues: number }, [string, string, string]>(
            `SELECT COUNT(*) AS n, ${tokens("lex_text")} AS body, ${tokens("lex_keys")} AS keys, ${tokens("lex_cues")} AS cues FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=?`,
          )
          .get(...args);
        cached = { n: row?.n ?? 0, length: { body: row?.body ?? 0, keys: row?.keys ?? 0, cues: row?.cues ?? 0 }, df: new Map() };
        statsCache.set(key, cached);
      }
      const missing = wanted.filter((term) => !cached.df.has(term));
      // One statement per 100 uncached terms (SQLite caps compound selects at 500): a count per term over this exact scope.
      for (let offset = 0; offset < missing.length; offset += 100) {
        const batch = missing.slice(offset, offset + 100);
        const sql = batch
          .map(
            () =>
              "SELECT ? AS term, COUNT(*) AS df FROM semantic_memory_fts JOIN semantic_memory m ON m.rowid=semantic_memory_fts.rowid WHERE semantic_memory_fts MATCH ? AND m.tenant_id=? AND m.resource_id=? AND m.thread_id=?",
          )
          .join(" UNION ALL ");
        const params = batch.flatMap((term) => [term, `"${term}"`, ...args]);
        for (const row of database.query<{ term: string; df: number }, string[]>(sql).all(...params)) cached.df.set(row.term, row.df);
      }
      return { n: cached.n, length: { ...cached.length }, df: Object.fromEntries(wanted.map((term) => [term, cached.df.get(term) ?? 0])) };
    },
    async associations(query) {
      assertNotAborted(query.signal);
      const args = scopeArgs(query);
      if (!Number.isSafeInteger(query.perNode) || query.perNode < 1)
        throw new MemoryValidationError("association perNode must be a positive integer");
      const nodes = [...new Set(query.nodes)];
      if (!associations || nodes.length === 0) return [];
      const ids = nodes.flatMap((node) => {
        const id = associationNoteId(node);
        return id === undefined ? [] : [id];
      });
      const marks = (values: readonly string[]) => values.map(() => "?").join(",");
      // A note node meets the nodes it wrote and the notes that wrote it; any node meets the notes that wrote it.
      const edges = `SELECT 'n:' || id AS node, node AS other FROM semantic_memory_assoc
          WHERE tenant_id=? AND resource_id=? AND thread_id=? AND id IN (${ids.length === 0 ? "NULL" : marks(ids)})
        UNION ALL
        SELECT node, 'n:' || id AS other FROM semantic_memory_assoc
          WHERE tenant_id=? AND resource_id=? AND thread_id=? AND node IN (${marks(nodes)})`;
      const rows = database
        .query<{ node: string; other: string; fan: number }, (string | number)[]>(
          `SELECT node, other, fan FROM (
             SELECT node, other, COUNT(*) OVER (PARTITION BY node) AS fan,
                    ROW_NUMBER() OVER (PARTITION BY node ORDER BY other) AS rn
             FROM (${edges})
           ) WHERE rn <= ? ORDER BY node, other`,
        )
        .all(...args, ...ids, ...args, ...nodes, query.perNode);
      const found = new Map<string, { fan: number; neighbours: string[] }>();
      for (const row of rows) {
        const entry = found.get(row.node) ?? { fan: row.fan, neighbours: [] };
        entry.neighbours.push(row.other);
        found.set(row.node, entry);
      }
      return nodes.flatMap((node): AssociationNeighbours[] => {
        const entry = found.get(node);
        return entry === undefined ? [] : [{ node, fan: entry.fan, neighbours: entry.neighbours }];
      });
    },
    async rebuildAssociations(options = {}) {
      assertNotAborted(options.signal);
      if (!associations) return 0;
      const written = database.transaction(() => rebuildAssociationRows(database)).immediate();
      return written;
    },
    async delete(filter, opts = {}) {
      assertNotAborted(opts.signal);
      const s = requireScope(filter);
      const deleted = database
        .transaction(() => {
          const candidates = database
            .query<{ id: string; thread_id: string }, [string, string]>(
              "SELECT id, thread_id FROM semantic_memory WHERE tenant_id=? AND resource_id=?",
            )
            .all(s.tenantId, s.resourceId);
          let deleted = 0;
          for (const row of candidates)
            if ((s.threadId === undefined || s.threadId === row.thread_id) && (!filter.ids || filter.ids.includes(row.id))) {
              const removed = database
                .query("DELETE FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=? AND id=? RETURNING id")
                .all(s.tenantId, s.resourceId, row.thread_id, row.id).length;
              // The note's edges and every edge naming it go in the same transaction (I15).
              database
                .query("DELETE FROM semantic_memory_assoc WHERE tenant_id=? AND resource_id=? AND thread_id=? AND (id=? OR node=?)")
                .run(s.tenantId, s.resourceId, row.thread_id, row.id, noteAssociationNode(row.id));
              deleted += removed;
            }
          if (deleted > 0) bumpChanges([[s.tenantId, s.resourceId]]);
          return deleted;
        })
        .immediate();
      writeVersionChanged();
      return deleted;
    },
    async getByIds(scope, ids, options = {}) {
      assertNotAborted(options.signal);
      const s = requireScope(scope, true);
      if (!ids.length) return [];
      return database
        .query<{ record: string }, string[]>(
          `SELECT record FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=? AND id IN (${ids.map(() => "?").join(",")})`,
        )
        .all(s.tenantId, s.resourceId, s.threadId!, ...ids)
        .map((row) => decode<MemoryVectorRecord>(row.record));
    },
    async getByThread(scope) {
      return rows(scope).sort((a, b) => compareMemoryRecords(a, b, "sequence"));
    },
    async listByThread(query) {
      assertNotAborted(query.signal);
      if (!Number.isInteger(query.limit) || query.limit < 1)
        throw new MemoryValidationError("memory page limit must be a positive integer");
      const order = query.order ?? "sequence";
      const cursor = decodeMemoryCursor(query.cursor, order);
      const all = rows(query)
        .filter((r) => compareMemoryRecord(r, cursor, order) > 0)
        .sort((a, b) => compareMemoryRecords(a, b, order));
      const records = all.slice(0, query.limit);
      const last = records.at(-1);
      return { records, ...(last && all.length > records.length ? { nextCursor: encodeMemoryCursor(last, order) } : {}) };
    },
    async countByThread(scope, opts = {}) {
      assertNotAborted(opts.signal);
      return (
        database
          .query<{ count: number }, [string, string, string]>(
            "SELECT count(*) AS count FROM semantic_memory WHERE tenant_id=? AND resource_id=? AND thread_id=?",
          )
          .get(...scopeArgs(scope))?.count ?? 0
      );
    },
    async countByKind(scope, query = {}) {
      assertNotAborted(query.signal);
      const asOf = resolveDirectoryAsOf(query.asOf);
      const found = database
        .query<{ kind: string; count: number }, [string, string, string, string, string, string]>(
          `SELECT json_extract(s.record,'${FABRIC}.kind') AS kind, count(*) AS count FROM semantic_memory s WHERE ${ACTIVE_NOTE} GROUP BY kind ORDER BY kind`,
        )
        .all(...scopeArgs(scope), asOf, asOf, asOf);
      return Object.fromEntries(found.map((row) => [row.kind, row.count]));
    },
    async topTags(scope, query = {}) {
      assertNotAborted(query.signal);
      const limit = resolveDirectoryLimit(query.limit);
      const asOf = resolveDirectoryAsOf(query.asOf);
      const leg = (field: string) =>
        `SELECT s.id AS id, j.value AS tag FROM semantic_memory s, json_each(s.record,'${FABRIC}.${field}') j WHERE j.type='text' AND j.value<>'' AND ${ACTIVE_NOTE}`;
      const args = [...scopeArgs(scope), asOf, asOf, asOf];
      return database
        .query<{ tag: string; count: number }, (string | number)[]>(
          `SELECT tag, count(*) AS count FROM (${leg("tags")} UNION ${leg("keywords")}) GROUP BY tag ORDER BY count DESC, tag ASC LIMIT ?`,
        )
        .all(...args, ...args, limit);
    },
    async getCurrentGeneration(scope) {
      return currentGeneration(scope);
    },
    async setCurrentGeneration(scope, generation) {
      validGeneration(generation);
      putState(scope, "generation", "", { generation });
    },
    async setSourceAccess(scope, grants, opts = {}) {
      assertNotAborted(opts.signal);
      database
        .transaction(() => {
          for (const grant of assertAccessGrants(grants)) putState(scope, "acl", grant.sourceId, grant);
        })
        .immediate();
    },
    async checkSourceAccess(scope, sourceId, authorization, opts = {}) {
      assertNotAborted(opts.signal);
      requireNonEmptyString(sourceId, "sourceId");
      const auth = assertAccessConstraint(authorization);
      assertAuthorizationTenant(auth, requireScope(scope, true).tenantId);
      const grant = state<SourceAccessGrant>(scope, "acl", sourceId);
      return !!grant && grantAllows({ ...grant, principalIds: grant.principalIds ?? [], groupIds: grant.groupIds ?? [] }, auth);
    },
    async invalidate(scope, entries, opts = {}) {
      assertNotAborted(opts.signal);
      database
        .transaction(() => {
          for (const entry of assertInvalidationBatch(entries)) {
            const prior = state<MemoryInvalidationRecord>(scope, "invalidation", entry.id);
            const hold = prior?.hold === true || prior?.reason === "legal_hold" || entry.hold === true || entry.reason === "legal_hold";
            putState(scope, "invalidation", entry.id, {
              ...entry,
              reason: prior?.hold || prior?.reason === "legal_hold" ? prior.reason : entry.reason,
              ...(hold ? { hold: true } : {}),
            });
          }
          const target = requireScope(scope, true);
          if (entries.length > 0) bumpChanges([[target.tenantId, target.resourceId]]);
        })
        .immediate();
    },
    async listInvalidated(scope, opts = {}) {
      assertNotAborted(opts.signal);
      return invalidated(scope);
    },
    async clearInvalidation(scope, ids, opts = {}) {
      assertNotAborted(opts.signal);
      database
        .transaction(() => {
          for (const id of ids) {
            const prior = state<MemoryInvalidationRecord>(scope, "invalidation", id);
            if (prior && !prior.hold && prior.reason !== "legal_hold") removeState(scope, "invalidation", id);
          }
          const target = requireScope(scope, true);
          if (ids.length > 0) bumpChanges([[target.tenantId, target.resourceId]]);
        })
        .immediate();
    },
    async setShareGrant(scope, input, opts = {}) {
      assertNotAborted(opts.signal);
      const s = requireScope(scope, true);
      const grant = assertShareGrant({ ...input, tenantId: s.tenantId, parentThreadId: scopeArgs(s)[2] });
      if (grant.sourceIds.length) putState(scope, "share", grant.childThreadId, grant);
      else removeState(scope, "share", grant.childThreadId);
    },
    async getShareGrant(scope, child, opts = {}) {
      assertNotAborted(opts.signal);
      return state<MemoryShareGrant>(scope, "share", requireNonEmptyString(child, "childThreadId"));
    },
    async listBySession(scope, session, opts = {}) {
      assertNotAborted(opts.signal);
      const exact = requireScope(scope, true);
      requireNonEmptyString(session, "session");
      return database
        .query<{ id: string; metadata: string; createdAt: string }, string[]>(
          `SELECT s.id, json_extract(s.record,'$.metadata') AS metadata,
         json_extract(s.record,'$.createdAt') AS createdAt FROM semantic_memory s WHERE s.tenant_id=? AND s.resource_id=? AND s.thread_id=?
         AND json_extract(s.record,'$.metadata.fabric.session')=?
         AND json_extract(s.record,'$.metadata.fabric.kind')='exchange'
         AND json_extract(s.record,'$.consent.visible')=1 AND ${NOT_BLOCKED}
         ORDER BY json_extract(s.record,'$.metadata.fabric.tRef'),s.id`,
        )
        .all(...scopeArgs(exact), session)
        .map((row) => ({ id: row.id, metadata: JSON.parse(row.metadata), createdAt: row.createdAt }));
    },
    async scanMetadata(query: VectorScanMetadataQuery): Promise<MemoryVectorMetadataPage> {
      assertNotAborted(query.signal);
      const { tenantId, resourceId } = requireScanScope(query);
      const cursor = decodeMetadataCursor(query.cursor);
      const params: (string | number)[] = [tenantId, resourceId];
      const after = cursor === undefined ? "" : ` AND (s.thread_id > ? OR (s.thread_id = ? AND s.id > ?))`;
      if (cursor !== undefined) params.push(cursor.threadId, cursor.threadId, cursor.id);
      params.push(query.limit + 1);
      const found = database
        .query<{ id: string; thread_id: string; record: string }, (string | number)[]>(
          `SELECT s.id, s.thread_id, s.record FROM semantic_memory s
           WHERE s.tenant_id=? AND s.resource_id=?${after}
             AND json_extract(s.record,'$.consent.visible')=1
             AND ${NOT_BLOCKED}
           ORDER BY s.thread_id ASC, s.id ASC LIMIT ?`,
        )
        .all(...params);
      const page = found.slice(0, query.limit).map((row) => {
        const record = decode<MemoryVectorRecord>(row.record);
        return Object.freeze({
          id: row.id,
          ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
          createdAt: record.createdAt,
          ...(record.lastAccessedAt === undefined ? {} : { lastAccessedAt: record.lastAccessedAt }),
        });
      });
      const last = found[query.limit - 1];
      return Object.freeze({
        rows: Object.freeze(page),
        ...(last && found.length > page.length ? { nextCursor: encodeMetadataCursor({ threadId: last.thread_id, id: last.id }) } : {}),
      });
    },
    async listResources(query: VectorListResourcesQuery) {
      assertNotAborted(query.signal);
      const tenantId = requireNonEmptyString(query.tenantId, "tenantId");
      const prefix = query.prefix ?? "";
      return Object.freeze(
        database
          .query<{ resource_id: string }, [string, string, string]>(
            "SELECT DISTINCT resource_id FROM semantic_memory WHERE tenant_id=? AND substr(resource_id,1,length(?))=? ORDER BY resource_id",
          )
          .all(tenantId, prefix, prefix)
          .map((row) => row.resource_id),
      );
    },
    // Marks live in `memory_state` under the resource (thread ""), kind `mark` (plan 221 Task 2).
    scopeMarks: {
      async get(key: ScopeMarkKey, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        const row = database
          .query<{ value: string }, [string, string, string]>(
            "SELECT value FROM memory_state WHERE tenant_id=? AND resource_id=? AND thread_id='' AND kind='mark' AND id=?",
          )
          .get(tenantId, resourceId, name);
        return row ? (JSON.parse(row.value) as JsonValue) : undefined;
      },
      async set(key: ScopeMarkKey, value: JsonValue, opts = {}) {
        assertNotAborted(opts.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        database
          .query(
            `INSERT INTO memory_state (tenant_id, resource_id, thread_id, kind, id, value) VALUES (?, ?, '', 'mark', ?, ?)
             ON CONFLICT (tenant_id, resource_id, thread_id, kind, id) DO UPDATE SET value = excluded.value`,
          )
          .run(tenantId, resourceId, name, encodeScopeMark(value));
      },
    },
    scopeCounter: {
      async get(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        const row = database
          .query<{ value: number }, [string, string, string]>(
            "SELECT value FROM memory_scope_counter WHERE tenant_id=? AND resource_id=? AND name=?",
          )
          .get(...counterArgs(key));
        return row?.value ?? 0;
      },
      async increment(key: ScopeCounterKey, opts = {}) {
        assertNotAborted(opts.signal);
        if (key.name === "changes") throw new MemoryValidationError("the changes counter is advanced by the store's writes only");
        const row = database
          .query<{ value: number }, [string, string, string]>(
            `INSERT INTO memory_scope_counter (tenant_id, resource_id, name, value) VALUES (?, ?, ?, 1)
             ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = value + 1
             RETURNING value`,
          )
          .get(...counterArgs(key));
        return Number(row?.value ?? 0);
      },
    },
  };
  let closed = false;
  return {
    vectorStore,
    close() {
      if (!closed) {
        database.close();
        closed = true;
      }
    },
  };
}
