import type { JsonObject, JsonValue } from "@arnilo/prism";
import type { Pool, PoolClient, PoolConfig } from "pg";
import { assertAccessConstraint, assertAccessGrants, assertAuthorizationTenant } from "../acl.js";
import { ASSOCIATION_INDEX_VERSION, associationNodes, associationNoteId } from "../association.js";
import { resolveDirectoryAsOf, resolveDirectoryLimit } from "../directory.js";
import { MemoryLexicalIndexRebuildingError, MemoryValidationError } from "../errors.js";
import { LEXICAL_ANALYZER_VERSION, lexicalFields, lexicalFieldTerms, lexicalQueryTerms } from "../lexical.js";
import { assertInvalidationBatch, assertShareGrant, HARD_LINEAGE_EDGES } from "../lineage.js";
import { decodeMemoryCursor, decodeMetadataCursor, encodeMemoryCursor, encodeMetadataCursor } from "../pagination.js";
import { normalizeImportance } from "../scoring.js";
import type {
  LexicalStats,
  MemoryConsent,
  MemoryInvalidationRecord,
  MemoryLexicalCandidate,
  MemoryLexicalMatch,
  MemoryScope,
  MemoryShareGrant,
  MemoryVectorHit,
  MemoryVectorMetadataPage,
  MemoryVectorOrder,
  MemoryVectorRecord,
  RagAccessConstraint,
  ScopeCounterKey,
  ScopeMarkKey,
  StoreDenial,
  VectorDeleteFilter,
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
  encodeScopeMark,
  requireNonEmptyString,
  requireScope,
  scopeMarkArgs,
} from "../util.js";
import { buildMemoryDdl, buildVectorSearchDdl, DEFAULT_MEMORY_SCHEMA, DEFAULT_VECTOR_TABLE } from "./postgres-ddl.js";
import { qualifyTable, quoteIdentifier, validateIdentifier } from "./postgres-identifiers.js";

const DEFAULT_MAX_ENTRY_TEXT_CHARS = 64_384;
const DEFAULT_POOL_MAX = 10;

export interface PostgresMemoryStoresOptions {
  readonly pool?: Pool;
  readonly connectionString?: string;
  readonly schema?: string;
  readonly poolMax?: number;
  readonly poolConfig?: Omit<PoolConfig, "connectionString" | "max">;
  readonly skipMigrations?: boolean;
  readonly maxEntryTextChars?: number;
  readonly dimensions?: number;
  /** Keep the association index (plan 219.1 Task 6); default true. `false` writes no edges and empties it on open. */
  readonly associations?: boolean;
}

export interface PostgresMemoryStores {
  readonly vectorStore: PostgresVectorStore;
  readonly pool: Pool;
  readonly schema: string;
  close(): Promise<void>;
}

type Queryable = Pick<Pool | PoolClient, "query">;

const VECTOR_COLUMNS =
  "tenant_id, resource_id, thread_id, id, text, embedding::text AS embedding, sequence, metadata, consent, created_at, embedder_id, generation, importance, last_accessed_at";
const VECTOR_INSERT_COLUMNS =
  "tenant_id, resource_id, thread_id, id, text, embedding, sequence, metadata, consent, created_at, embedder_id, generation, importance, last_accessed_at";

/** Non-transactional surface; every method issues plain statements against whatever Queryable it is bound to. */
export interface PostgresVectorSourceStore extends VectorStore {
  getByIds: NonNullable<VectorStore["getByIds"]>;
  getByThread(scope: { tenantId: string; resourceId: string; threadId: string }): Promise<readonly MemoryVectorRecord[]>;
  listByThread: NonNullable<VectorStore["listByThread"]>;
  countByThread: NonNullable<VectorStore["countByThread"]>;
  countByKind: NonNullable<VectorStore["countByKind"]>;
  topTags: NonNullable<VectorStore["topTags"]>;
  getBySource(
    scope: { tenantId: string; resourceId: string; threadId: string },
    sourceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly MemoryVectorRecord[]>;
}

export interface PostgresVectorStore extends PostgresVectorSourceStore {
  transaction<T>(operation: (store: PostgresVectorSourceStore) => Promise<T>, options?: { readonly signal?: AbortSignal }): Promise<T>;
}

export interface PostgresVectorStoreOptions {
  readonly pool?: Pool;
  readonly connectionString?: string;
  readonly schema?: string;
  readonly table?: string;
  /** Pin the embedding column to exactly this many dimensions (fail closed on drift). */
  readonly dimension?: number;
  readonly skipMigrations?: boolean;
  readonly poolMax?: number;
  readonly poolConfig?: Omit<PoolConfig, "connectionString" | "max">;
  readonly maxEntryTextChars?: number;
  /** Keep the association index (plan 219.1 Task 6); default true. `false` writes no edges and empties it on open. */
  readonly associations?: boolean;
}

export async function createPostgresMemoryStores(options: PostgresMemoryStoresOptions): Promise<PostgresMemoryStores> {
  const schema = validateIdentifier(options.schema ?? DEFAULT_MEMORY_SCHEMA, "schema");
  const maxEntryTextChars = options.maxEntryTextChars ?? DEFAULT_MAX_ENTRY_TEXT_CHARS;
  const dimensions = options.dimensions;
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions <= 0)) {
    throw new MemoryValidationError("dimensions must be a positive integer");
  }

  const { Pool: PgPool } = await import("pg");
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new PgPool({
      connectionString: requireNonEmptyString(options.connectionString, "connectionString"),
      max: options.poolMax ?? DEFAULT_POOL_MAX,
      ...(options.poolConfig ?? {}),
    });

  if (!options.skipMigrations) {
    await pool.query(buildMemoryDdl(schema));
    if (dimensions !== undefined) {
      // Pin embedding width first: pgvector can only build HNSW over vector(N) columns.
      await pool
        .query(
          `ALTER TABLE ${qualifyTable(schema, DEFAULT_VECTOR_TABLE)}
         ALTER COLUMN embedding TYPE vector(${dimensions})
         USING embedding::vector`,
        )
        .catch(() => undefined);
    }
    // Index-backed search is best-effort: old PostgreSQL versions stay correct via seq scan.
    await pool.query(buildVectorSearchDdl(schema, DEFAULT_VECTOR_TABLE, dimensions)).catch(() => undefined);
  }

  const semanticTable = qualifyTable(schema, DEFAULT_VECTOR_TABLE);
  const lexical = await lexicalIndex(pool, schema, DEFAULT_VECTOR_TABLE, !options.skipMigrations);
  const assocTable = await associationIndex(pool, schema, DEFAULT_VECTOR_TABLE, options.associations !== false, !options.skipMigrations);
  const deps: VectorTableDeps = {
    table: semanticTable,
    generationsTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_rag_scope_generations`)}`,
    aclTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_rag_source_acl`)}`,
    invalidationTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_invalidation`)}`,
    shareGrantTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_share_grant`)}`,
    scopeCounterTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_scope_counter`)}`,
    scopeMarkTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${DEFAULT_VECTOR_TABLE}_scope_mark`)}`,
    maxEntryTextChars,
    dimensions,
    ...lexical,
    ...(assocTable === undefined ? {} : { assocTable }),
  };
  const vectorStore = assembleVectorStore(pool, deps);
  // Rows from before the analyzed fields: backfilled in the background; lexical reads fail named until done.
  if (deps.lexicalState.pending) startLexicalBackfill(pool, deps, schema, DEFAULT_VECTOR_TABLE);

  return {
    vectorStore,
    pool,
    schema,
    async close() {
      await deps.lexicalState.running;
      if (ownsPool) await pool.end();
    },
  };
}

function mapVectorRow(row: Record<string, unknown>, score?: number): MemoryVectorRecord | MemoryVectorHit {
  const embedding = row.embedding == null ? [] : parseVectorLiteral(String(row.embedding));
  if (embedding.length) assertFiniteVector(embedding, "stored embedding");
  if (score !== undefined && !Number.isFinite(score)) throw new MemoryValidationError("stored vector score must be finite");
  const metadata =
    row.metadata == null ? undefined : ((typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata) as JsonObject);
  const consent =
    row.consent == null ? undefined : ((typeof row.consent === "string" ? JSON.parse(row.consent) : row.consent) as MemoryConsent);
  const base: MemoryVectorRecord = {
    tenantId: String(row.tenant_id),
    resourceId: String(row.resource_id),
    threadId: String(row.thread_id),
    id: String(row.id),
    text: String(row.text),
    embedding,
    sequence: Number(row.sequence),
    createdAt: new Date(String(row.created_at)).toISOString(),
    ...(row.last_accessed_at != null ? { lastAccessedAt: new Date(String(row.last_accessed_at)).toISOString() } : {}),
    ...(row.embedder_id ? { embedderId: String(row.embedder_id) } : {}),
    ...(row.generation !== null && row.generation !== undefined ? { generation: Number(row.generation) } : {}),
    ...(row.importance !== null && row.importance !== undefined ? { importance: Number(row.importance) } : {}),
    ...(metadata ? { metadata } : {}),
    ...(consent ? { consent } : {}),
  };
  return score === undefined ? base : { ...base, score };
}

function toVectorLiteral(values: readonly number[]): string {
  assertFiniteVector(values, "embedding");
  return `[${values.join(",")}]`;
}

function parseVectorLiteral(value: string): number[] {
  const trimmed = value.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!trimmed) return [];
  return trimmed.split(",").map((part) => Number(part.trim()));
}

/** Test helper: run arbitrary SQL against an open pool. */
export async function queryPostgres(pool: Queryable, sql: string, params: unknown[] = []) {
  return pool.query(sql, params);
}

interface VectorTableDeps {
  readonly table: string;
  /** Fully qualified scope-generation pointer table. */
  readonly generationsTable: string;
  /** Fully qualified per-source ACL table. */
  readonly aclTable: string;
  readonly invalidationTable: string;
  readonly shareGrantTable: string;
  readonly scopeCounterTable: string;
  /** Per-resource JSON marks (plan 221 Task 2). */
  readonly scopeMarkTable: string;
  readonly maxEntryTextChars: number;
  readonly dimensions?: number;
  /** True when the analyzed lexical columns exist, including on a store opened with migrations disabled. */
  readonly lexical: boolean;
  /** Backfill and BM25F statistics state, shared by the pool view and every transaction view. */
  readonly lexicalState: PostgresLexicalState;
  /** The association index table; undefined when `associations: false` or the table does not exist. */
  readonly assocTable?: string;
}

/** Notes read per statement while the association index is rebuilt. */
const ASSOCIATION_REBUILD_BATCH = 1000;

/** Replace one note's edges; runs on the caller's transaction client. */
async function writePostgresAssociations(q: Queryable, assocTable: string, record: MemoryVectorRecord): Promise<number> {
  const scope = [record.tenantId, record.resourceId, record.threadId, record.id];
  await q.query(`DELETE FROM ${assocTable} WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND id = $4`, scope);
  const nodes = associationNodes(record);
  if (nodes.length > 0)
    await q.query(
      `INSERT INTO ${assocTable} (tenant_id, resource_id, thread_id, id, node)
       SELECT $1, $2, $3, $4, unnest($5::text[]) ON CONFLICT DO NOTHING`,
      [...scope, nodes],
    );
  return nodes.length;
}

/** Empty the association index and re-derive it from every row, in keyset pages; runs on the caller's client. */
async function rebuildPostgresAssociations(q: Queryable, table: string, assocTable: string, signal?: AbortSignal): Promise<number> {
  await q.query(`DELETE FROM ${assocTable}`);
  let written = 0;
  let after: unknown[] | undefined;
  for (;;) {
    assertNotAborted(signal);
    const result = await q.query(
      `SELECT tenant_id, resource_id, thread_id, id, metadata FROM ${table}
       ${after === undefined ? "" : "WHERE (tenant_id, resource_id, thread_id, id) > ($2, $3, $4, $5)"}
       ORDER BY tenant_id, resource_id, thread_id, id LIMIT $1`,
      after === undefined ? [ASSOCIATION_REBUILD_BATCH] : [ASSOCIATION_REBUILD_BATCH, ...after],
    );
    for (const row of result.rows as Record<string, unknown>[]) {
      const metadata = row.metadata == null ? undefined : typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
      written += await writePostgresAssociations(q, assocTable, {
        tenantId: String(row.tenant_id),
        resourceId: String(row.resource_id),
        threadId: String(row.thread_id),
        id: String(row.id),
        metadata,
      } as MemoryVectorRecord);
    }
    if (result.rows.length < ASSOCIATION_REBUILD_BATCH) return written;
    const last = result.rows.at(-1) as Record<string, unknown>;
    after = [last.tenant_id, last.resource_id, last.thread_id, last.id];
  }
}

/**
 * The association table, when it exists and the store keeps it. With migrations, an index built by another version of
 * the derivation, or under the other setting, is rebuilt (or emptied) here in one transaction.
 */
async function associationIndex(
  pool: Pool,
  schema: string,
  table: string,
  enabled: boolean,
  migrate: boolean,
): Promise<string | undefined> {
  const assocTable = qualifyTable(schema, `${table}_assoc`);
  const stateTable = qualifyTable(schema, `${table}_assoc_state`);
  const exists = await pool
    .query("SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS ok", [assocTable, stateTable])
    .catch(() => ({ rows: [{ ok: false }] }));
  if (exists.rows[0]?.ok !== true) return undefined;
  if (migrate) {
    const want = enabled ? ASSOCIATION_INDEX_VERSION : null;
    const state = await pool.query(`SELECT version FROM ${stateTable} WHERE id = 1`);
    const have = state.rows.length === 0 ? null : (state.rows[0] as { version: number | null }).version;
    if (state.rows.length === 0 || have !== want) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (enabled) await rebuildPostgresAssociations(client, qualifyTable(schema, table), assocTable);
        else await client.query(`DELETE FROM ${assocTable}`);
        await client.query(
          `INSERT INTO ${stateTable} (id, version) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version`,
          [want],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
  }
  return enabled ? assocTable : undefined;
}

interface PostgresLexicalState {
  /** Rows without analyzed fields may remain: lexical reads re-check, and fail named while any does. */
  pending: boolean;
  /** The running background backfill, when this store owns migrations. */
  running?: Promise<void>;
  readonly autoBackfill: boolean;
  readonly batchSize: number;
  /** Per-scope statistics for this store's write version; every write through this store clears it. */
  readonly stats: Map<string, { n: number; length: LexicalStats["length"]; df: Map<string, number> }>;
}

/** Rows backfilled per statement: bounded, so a large table never holds one long transaction. */
export const POSTGRES_LEXICAL_BACKFILL_BATCH = 500;

function lexicalMatch(parameter: string): string {
  return `lex_terms && ${parameter}::text[]`;
}

function lexicalColumns(record: MemoryVectorRecord): [string, string, string, string[]] {
  const fields = lexicalFields(record);
  return [fields.body, fields.keys, fields.cues, [...lexicalFieldTerms(fields)]];
}

/**
 * Analyze up to `batchSize` rows that predate the lexical columns, per call; resumable, since it only reads rows still
 * without `lex_terms`. Returns how many rows it filled and whether any remain.
 */
export async function backfillPostgresLexicalIndex(
  q: Queryable,
  options: { readonly schema?: string; readonly table?: string; readonly batchSize?: number } = {},
): Promise<{ readonly updated: number; readonly remaining: boolean }> {
  const table = qualifyTable(
    validateIdentifier(options.schema ?? DEFAULT_MEMORY_SCHEMA, "schema"),
    validateIdentifier(options.table ?? DEFAULT_VECTOR_TABLE, "table"),
  );
  const batchSize = options.batchSize ?? POSTGRES_LEXICAL_BACKFILL_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new MemoryValidationError("batchSize must be a positive integer");
  const result = await q.query(
    `SELECT tenant_id, resource_id, thread_id, id, text, metadata FROM ${table} WHERE lex_terms IS NULL
     ORDER BY tenant_id, resource_id, thread_id, id LIMIT $1`,
    [batchSize + 1],
  );
  const rows = result.rows.slice(0, batchSize) as Record<string, unknown>[];
  if (rows.length > 0) {
    const columns: unknown[][] = Array.from({ length: 8 }, () => []);
    for (const row of rows) {
      const metadata = row.metadata == null ? undefined : typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
      const [body, keys, cues, terms] = lexicalColumns({ text: String(row.text), metadata } as MemoryVectorRecord);
      const values = [row.tenant_id, row.resource_id, row.thread_id, row.id, body, keys, cues, `{${terms.map((t) => `"${t}"`).join(",")}}`];
      for (const [index, value] of values.entries()) columns[index]?.push(value);
    }
    await q.query(
      `UPDATE ${table} t SET lex_body = u.body, lex_keys = u.keys, lex_cues = u.cues, lex_terms = u.terms::text[]
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
         AS u(tenant_id, resource_id, thread_id, id, body, keys, cues, terms)
       WHERE t.tenant_id = u.tenant_id AND t.resource_id = u.resource_id AND t.thread_id = u.thread_id AND t.id = u.id
         AND t.lex_terms IS NULL`,
      columns,
    );
  }
  return { updated: rows.length, remaining: result.rows.length > batchSize };
}

function startLexicalBackfill(pool: Pool, deps: VectorTableDeps, schema: string, table: string): void {
  const state = deps.lexicalState;
  if (!state.autoBackfill || state.running !== undefined) return;
  state.running = (async () => {
    for (;;) {
      const step = await backfillPostgresLexicalIndex(pool, { schema, table, batchSize: state.batchSize });
      if (!step.remaining) break;
    }
    state.pending = false;
    state.stats.clear();
  })()
    .catch(() => undefined)
    .finally(() => {
      state.running = undefined;
    });
}

/** Fail named while rows without analyzed fields remain; one indexed probe, then never again once complete. */
async function assertLexicalReady(q: Queryable, deps: VectorTableDeps): Promise<void> {
  const state = deps.lexicalState;
  if (!state.pending) return;
  const result = await q.query(`SELECT 1 FROM ${deps.table} WHERE lex_terms IS NULL LIMIT 1`);
  if (result.rows.length === 0) {
    state.pending = false;
    return;
  }
  throw new MemoryLexicalIndexRebuildingError();
}

/** The grant predicate itself, so the reporting statement can negate it without rewriting it. */
function authorizationExists(authorization: RagAccessConstraint, aclTable: string, tenantId: string, params: unknown[]): string {
  const auth = assertAccessConstraint(authorization);
  assertAuthorizationTenant(auth, tenantId);
  params.push(auth.principalId);
  const principal = params.length;
  params.push([...(auth.groupIds ?? [])]);
  const groups = params.length;
  params.push(auth.accessVersion ?? null);
  const version = params.length;
  return `EXISTS (
    SELECT 1 FROM ${aclTable} a
    WHERE a.tenant_id = t.tenant_id
      AND a.resource_id = t.resource_id
      AND a.thread_id = t.thread_id
      AND a.source_id = t.metadata->'_rag'->>'sourceId'
      AND (a.principal_id = $${principal} OR (cardinality($${groups}::text[]) > 0 AND a.group_id = ANY($${groups}::text[])))
      AND ($${version}::int IS NULL OR a.access_version = $${version})
  )`;
}

function authorizationPredicate(
  authorization: RagAccessConstraint | undefined,
  aclTable: string,
  tenantId: string,
  params: unknown[],
): string {
  if (!authorization) return "";
  return ` AND ${authorizationExists(authorization, aclTable, tenantId, params)}`;
}

function invalidationPredicate(invalidationTable: string): string {
  return ` AND NOT EXISTS (
    SELECT 1 FROM ${invalidationTable} i
    WHERE i.tenant_id = t.tenant_id
      AND i.resource_id = t.resource_id
      AND i.thread_id = t.thread_id
      AND (
        (i.id = t.id AND i.reason <> 'corrected')
        OR (
          i.id <> t.id
          AND COALESCE(t.metadata->'_lineage'->'sourceIds', '[]'::jsonb) ? i.id
        )
      )
  )`;
}

/** Active-note filter for the directory aggregates (`$1`-`$3` scope, `$4` asOf); mirrors `activeDirectoryNote`. */
function activeNotePredicate(invalidationTable: string): string {
  return `t.tenant_id = $1 AND t.resource_id = $2 AND t.thread_id = $3
    AND jsonb_typeof(t.metadata->'fabric'->'kind') = 'string'
    AND COALESCE((t.consent->>'visible')::boolean, TRUE)
    AND (COALESCE(t.metadata->>'status', '') NOT IN ('candidate', 'archived') OR (t.metadata->>'status' = 'archived' AND t.metadata->'fabric'->>'archivedAt' IS NOT NULL AND (t.metadata->'fabric'->>'archivedAt')::timestamptz > $4::timestamptz))
    AND (t.metadata->'fabric'->>'validFrom' IS NULL OR (t.metadata->'fabric'->>'validFrom')::timestamptz <= $4::timestamptz)
    AND (t.metadata->'fabric'->>'validTo' IS NULL OR (t.metadata->'fabric'->>'validTo')::timestamptz > $4::timestamptz)${invalidationPredicate(invalidationTable)}`;
}

function requireScanScope(query: VectorScanMetadataQuery): { readonly tenantId: string; readonly resourceId: string } {
  if (!Number.isInteger(query.limit) || query.limit < 1) throw new MemoryValidationError("scan limit must be a positive integer");
  return {
    tenantId: requireNonEmptyString(query.scope?.tenantId, "tenantId"),
    resourceId: requireNonEmptyString(query.scope?.resourceId, "resourceId"),
  };
}

function requireCounterKey(key: ScopeCounterKey): [string, string, string] {
  if (key.name !== "sessions" && key.name !== "changes") throw new MemoryValidationError("unknown scope counter name");
  return [requireNonEmptyString(key.tenantId, "tenantId"), requireNonEmptyString(key.resourceId, "resourceId"), key.name];
}

/**
 * The change sequence (plan 221 Task 2): one tick per write call per resource, after the write. A reader that sees the
 * counter before the tick sees the write again on its next pass, so the order never loses a change.
 */
async function bumpPostgresChanges(
  q: { query(sql: string, params?: unknown[]): Promise<unknown> },
  counterTable: string,
  resources: Iterable<readonly [string, string]>,
): Promise<void> {
  const seen = new Set<string>();
  for (const [tenantId, resourceId] of resources) {
    const key = `${tenantId}\u0000${resourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await q.query(
      `INSERT INTO ${counterTable} (tenant_id, resource_id, name, value) VALUES ($1, $2, 'changes', 1)
       ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = ${counterTable}.value + 1`,
      [tenantId, resourceId],
    );
  }
}

function idsPredicate(ids: readonly string[] | undefined, params: unknown[]): string {
  if (!ids) return "";
  if (ids.length === 0) return " AND FALSE";
  if (ids.length > HARD_LINEAGE_EDGES) throw new MemoryValidationError(`query ids exceed hard cap ${HARD_LINEAGE_EDGES}`);
  params.push([...ids]);
  return ` AND t.id = ANY($${params.length}::text[])`;
}

/** Grant lookup for the reporting statement's reason column, at any version or exactly one. */
function grantLookup(aclTable: string, principal: number, groups: number, version?: number): string {
  const atVersion = version === undefined ? "" : `\n           AND a.access_version = $${version}`;
  return `SELECT 1 FROM ${aclTable} a
         WHERE a.tenant_id = t.tenant_id
           AND a.resource_id = t.resource_id
           AND a.thread_id = t.thread_id
           AND a.source_id = t.metadata->'_rag'->>'sourceId'
           AND (a.principal_id = $${principal} OR (cardinality($${groups}::text[]) > 0 AND a.group_id = ANY($${groups}::text[])))${atVersion}`;
}

/** Mirrors the per-leg filters of `query`/`lexicalQuery`; the leg's own ACL predicate is the negated one. */
interface DeniedSourcesQuery {
  readonly q: Queryable;
  readonly deps: VectorTableDeps;
  readonly scope: { readonly tenantId: string; readonly resourceId: string; readonly threadId: string };
  readonly authorization: RagAccessConstraint;
  readonly ids: readonly string[] | undefined;
  /** Lexical leg only: the analyzed terms the main statement matches. */
  readonly terms?: readonly string[];
}

/**
 * Plan 102 Task 6: one grouped statement naming the sources the store's ACL predicate withheld for this
 * query, with the rule that withheld them. Runs only when the caller opted in through `onDeniedSources`:
 * the main leg keeps its predicate untouched, so a query without the callback is byte-identical and one
 * statement cheaper (pinned by `postgres-vector.integration.test.ts`).
 */
async function reportDeniedSources(options: DeniedSourcesQuery): Promise<readonly StoreDenial[]> {
  const { q, deps, scope, authorization, ids, terms } = options;
  const params: unknown[] = [scope.tenantId, scope.resourceId, scope.threadId];
  let search = "";
  if (terms !== undefined) {
    params.push([...terms]);
    search = `\n           AND ${lexicalMatch(`$${params.length}`)}`;
  }
  // `authorizationExists` pushed exactly [principal, groups, version] last, so the CASE reuses its indices.
  const acl = authorizationExists(authorization, deps.aclTable, scope.tenantId, params);
  const classPrincipal = params.length - 2;
  const classGroups = params.length - 1;
  const classVersion = params.length;
  const idsSql = idsPredicate(ids, params);
  const inv = invalidationPredicate(deps.invalidationTable);
  const source = "t.metadata->'_rag'->>'sourceId'";
  const result = await q.query(
    `SELECT ${source} AS source_id,
            CASE
              WHEN NOT EXISTS (
                ${grantLookup(deps.aclTable, classPrincipal, classGroups)}
              ) THEN 'no_grant'
              WHEN $${classVersion}::int IS NOT NULL AND NOT EXISTS (
                ${grantLookup(deps.aclTable, classPrincipal, classGroups, classVersion)}
              ) THEN 'version_mismatch'
              ELSE 'unknown'
            END AS reason
     FROM ${deps.table} t
     WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3
       AND (generation IS NULL OR generation = COALESCE(
             (SELECT current_generation FROM ${deps.generationsTable}
              WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3), generation))${search}
       AND ${source} IS NOT NULL AND ${source} <> ''
       AND NOT (${acl})${idsSql}${inv}
     GROUP BY 1, 2`,
    params,
  );
  return result.rows.map((row) =>
    Object.freeze({
      sourceId: String((row as { source_id: string }).source_id),
      reason: (row as { reason: StoreDenial["reason"] }).reason,
    }),
  );
}

/** All vector statements bound to one Queryable — pool for direct use, PoolClient inside transactions. */
function createVectorMethods(q: Queryable, deps: VectorTableDeps): PostgresVectorSourceStore {
  const { table } = deps;
  /** The lexical leg's one statement: exact scope, any term, generation, ACL, ids and invalidation, all in SQL. */
  async function lexicalSelect(
    columns: string,
    lexicalQuery: VectorLexicalQuery,
    scope: Required<MemoryScope>,
    terms: readonly string[],
  ): Promise<{ rows: Record<string, unknown>[] }> {
    await assertLexicalReady(q, deps);
    const params: unknown[] = [scope.tenantId, scope.resourceId, scope.threadId];
    // With ids and `skipMatch`, the ids are read by key: `lexicalMatch` already matched them.
    let search = "";
    if (!(lexicalQuery.ids && lexicalQuery.skipMatch)) {
      params.push(terms);
      search = `\n         AND ${lexicalMatch(`$${params.length}`)}`;
    }
    const acl = authorizationPredicate(lexicalQuery.authorization, deps.aclTable, scope.tenantId, params);
    const ids = idsPredicate(lexicalQuery.ids, params);
    const inv = invalidationPredicate(deps.invalidationTable);
    return q.query(
      `SELECT ${columns}
       FROM ${table} t
       WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3${search}
         AND (generation IS NULL OR generation = COALESCE(
               (SELECT current_generation FROM ${deps.generationsTable}
                WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3), generation))
         ${acl}${ids}${inv}`,
      params,
    );
  }
  const base: PostgresVectorSourceStore = {
    authorization: "acl",
    lineage: "invalidation",
    async upsert(records, upsertOptions = {}) {
      assertNotAborted(upsertOptions.signal);
      for (const record of records) {
        requireScope(record, true);
        requireNonEmptyString(record.id, "id");
        assertTextLimit(record.text, deps.maxEntryTextChars, "vector text");
        assertRecordEmbedding(record, deps.dimensions);
        if (
          record.embedderId !== undefined &&
          (typeof record.embedderId !== "string" || record.embedderId.length === 0 || record.embedderId.length > 256)
        ) {
          throw new MemoryValidationError("embedderId must be a non-empty string of at most 256 characters");
        }
        if (
          record.generation !== undefined &&
          !(
            (typeof record.generation === "number" && Number.isInteger(record.generation) && record.generation >= 0) ||
            (typeof record.generation === "bigint" && record.generation >= 0)
          )
        ) {
          throw new MemoryValidationError("generation must be a non-negative integer");
        }
        const importance = normalizeImportance(record.importance);
        // The analyzed fields are written with the row, so a new row is never pending a backfill.
        const lexical = deps.lexical
          ? {
              columns: ", lex_body, lex_keys, lex_cues, lex_terms",
              values: ", $15, $16, $17, $18::text[]",
              update:
                ", lex_body = EXCLUDED.lex_body, lex_keys = EXCLUDED.lex_keys, lex_cues = EXCLUDED.lex_cues, lex_terms = EXCLUDED.lex_terms",
              params: lexicalColumns(record),
            }
          : { columns: "", values: "", update: "", params: [] };
        await q.query(
          `INSERT INTO ${table}
            (${VECTOR_INSERT_COLUMNS}${lexical.columns})
           VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8::jsonb, $9::jsonb, $10::timestamptz, $11::text, $12, $13::real, $14::timestamptz${lexical.values})
           ON CONFLICT (tenant_id, resource_id, thread_id, id)
           DO UPDATE SET text = EXCLUDED.text, embedding = EXCLUDED.embedding, sequence = EXCLUDED.sequence,
                         metadata = EXCLUDED.metadata, consent = EXCLUDED.consent, created_at = EXCLUDED.created_at,
                         embedder_id = EXCLUDED.embedder_id, generation = EXCLUDED.generation, importance = EXCLUDED.importance, last_accessed_at = EXCLUDED.last_accessed_at${lexical.update}`,
          [
            record.tenantId,
            record.resourceId,
            record.threadId,
            record.id,
            record.text,
            record.embedding.length ? toVectorLiteral(record.embedding) : null,
            record.sequence,
            record.metadata ? JSON.stringify(record.metadata) : null,
            record.consent ? JSON.stringify(record.consent) : null,
            record.createdAt,
            record.embedderId ?? null,
            record.generation === undefined ? null : String(record.generation),
            importance ?? null,
            record.lastAccessedAt ?? null,
            ...lexical.params,
          ],
        );
        if (deps.assocTable !== undefined) await writePostgresAssociations(q, deps.assocTable, record);
      }
      deps.lexicalState.stats.clear();
      await bumpPostgresChanges(
        q,
        deps.scopeCounterTable,
        records.map((record) => [record.tenantId, record.resourceId] as const),
      );
    },

    async query(query: VectorQuery) {
      assertNotAborted(query.signal);
      const scope = requireScope(query, true) as Required<MemoryScope> & { threadId: string };
      // An embedding-less (lexical-only) memory has no vector leg.
      if (query.embedding.length === 0) {
        query.onDeniedSources?.([]);
        return [];
      }
      assertFiniteVector(query.embedding, "query embedding", deps.dimensions);
      const params: unknown[] = [scope.tenantId, scope.resourceId, scope.threadId, toVectorLiteral(query.embedding), query.topK];
      const acl = authorizationPredicate(query.authorization, deps.aclTable, scope.tenantId, params);
      const ids = idsPredicate(query.ids, params);
      const inv = invalidationPredicate(deps.invalidationTable);
      const result = await q.query(
        `SELECT ${VECTOR_COLUMNS},
                1 - (embedding <=> $4::vector) AS score
         FROM ${table} t
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND embedding IS NOT NULL
           AND (generation IS NULL OR generation = COALESCE(
                 (SELECT current_generation FROM ${deps.generationsTable}
                  WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3), generation))
           ${acl}${ids}${inv}
         ORDER BY embedding <=> $4::vector ASC, sequence ASC, id ASC
         LIMIT $5`,
        params,
      );
      if (query.onDeniedSources) {
        query.onDeniedSources(
          query.authorization ? await reportDeniedSources({ q, deps, scope, authorization: query.authorization, ids: query.ids }) : [],
        );
      }
      return result.rows.map((row) => mapVectorRow(row, Number(row.score))) as MemoryVectorHit[];
    },

    async delete(filter: VectorDeleteFilter, deleteOptions = {}) {
      assertNotAborted(deleteOptions.signal);
      const scope = requireScope(filter);
      const params: unknown[] = [scope.tenantId, scope.resourceId];
      let sql = `DELETE FROM ${table} WHERE tenant_id = $1 AND resource_id = $2`;
      if (scope.threadId !== undefined) {
        params.push(scope.threadId);
        sql += ` AND thread_id = $${params.length}`;
      }
      if (filter.ids !== undefined) {
        // An empty list names no record; leaving the condition out would delete the whole scope.
        if (filter.ids.length === 0) return 0;
        params.push(filter.ids);
        sql += ` AND id = ANY($${params.length})`;
      }
      if (deps.assocTable === undefined) {
        const result = await q.query(sql, params);
        deps.lexicalState.stats.clear();
        if ((result.rowCount ?? 0) > 0) await bumpPostgresChanges(q, deps.scopeCounterTable, [[scope.tenantId, scope.resourceId]]);
        return result.rowCount ?? 0;
      }
      // One statement, so one transaction: the rows go with their edges and every edge naming them (I15).
      const result = await q.query(
        `WITH gone AS (${sql} RETURNING tenant_id, resource_id, thread_id, id),
         edges AS (
           DELETE FROM ${deps.assocTable} a USING gone g
           WHERE a.tenant_id = g.tenant_id AND a.resource_id = g.resource_id AND a.thread_id = g.thread_id
             AND (a.id = g.id OR a.node = 'n:' || g.id)
         )
         SELECT count(*)::int AS n FROM gone`,
        params,
      );
      deps.lexicalState.stats.clear();
      const deleted = Number((result.rows[0] as { n: number } | undefined)?.n ?? 0);
      if (deleted > 0) await bumpPostgresChanges(q, deps.scopeCounterTable, [[scope.tenantId, scope.resourceId]]);
      return deleted;
    },

    async associations(query) {
      assertNotAborted(query.signal);
      const scope = requireScope(query, true) as Required<MemoryScope>;
      if (!Number.isSafeInteger(query.perNode) || query.perNode < 1)
        throw new MemoryValidationError("association perNode must be a positive integer");
      const nodes = [...new Set(query.nodes)];
      if (deps.assocTable === undefined || nodes.length === 0) return [];
      const ids = nodes.flatMap((node) => {
        const id = associationNoteId(node);
        return id === undefined ? [] : [id];
      });
      // A note node meets the nodes it wrote and the notes that wrote it; any node meets the notes that wrote it.
      const result = await q.query(
        `SELECT node, other, fan::int AS fan FROM (
           SELECT node, other, COUNT(*) OVER (PARTITION BY node) AS fan,
                  ROW_NUMBER() OVER (PARTITION BY node ORDER BY other) AS rn
           FROM (
             SELECT 'n:' || id AS node, node AS other FROM ${deps.assocTable}
               WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND id = ANY($4)
             UNION ALL
             SELECT node, 'n:' || id AS other FROM ${deps.assocTable}
               WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND node = ANY($5)
           ) edges
         ) ranked WHERE rn <= $6 ORDER BY node, other`,
        [scope.tenantId, scope.resourceId, scope.threadId, ids, nodes, query.perNode],
      );
      const found = new Map<string, { fan: number; neighbours: string[] }>();
      for (const row of result.rows as { node: string; other: string; fan: number }[]) {
        const entry = found.get(row.node) ?? { fan: Number(row.fan), neighbours: [] };
        entry.neighbours.push(row.other);
        found.set(row.node, entry);
      }
      return nodes.flatMap((node) => {
        const entry = found.get(node);
        return entry === undefined ? [] : [{ node, fan: entry.fan, neighbours: entry.neighbours }];
      });
    },

    async rebuildAssociations(options = {}) {
      assertNotAborted(options.signal);
      if (deps.assocTable === undefined) return 0;
      return rebuildPostgresAssociations(q, table, deps.assocTable, options.signal);
    },

    async getByIds(scope, ids, options = {}) {
      assertNotAborted(options.signal);
      const s = requireScope(scope, true);
      if (!ids.length) return [];
      const result = await q.query(
        `SELECT ${VECTOR_COLUMNS} FROM ${table}
        WHERE tenant_id=$1 AND resource_id=$2 AND thread_id=$3 AND id = ANY($4)`,
        [s.tenantId, s.resourceId, s.threadId, ids],
      );
      return result.rows.map((row) => mapVectorRow(row));
    },

    async getByThread(scope) {
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      const result = await q.query(
        `SELECT ${VECTOR_COLUMNS} FROM ${table}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3
         ORDER BY sequence ASC, id ASC`,
        [required.tenantId, required.resourceId, required.threadId],
      );
      return result.rows.map((row) => mapVectorRow(row));
    },

    async listByThread(query) {
      assertNotAborted(query.signal);
      const required = requireScope(query, true) as Required<MemoryVectorRecord>;
      if (!Number.isInteger(query.limit) || query.limit < 1)
        throw new MemoryValidationError("memory page limit must be a positive integer");
      const order: MemoryVectorOrder = query.order ?? "sequence";
      const cursor = decodeMemoryCursor(query.cursor, order);
      const params: unknown[] = [required.tenantId, required.resourceId, required.threadId];
      let where = "tenant_id = $1 AND resource_id = $2 AND thread_id = $3";
      let ordering = "sequence ASC, id ASC";
      if (cursor && order === "sequence") {
        params.push(cursor.value, cursor.id);
        where += ` AND (sequence, id) > ($${params.length - 1}, $${params.length})`;
      } else if (cursor) {
        params.push(new Date(cursor.value).toISOString(), cursor.sequence, cursor.id);
        where += ` AND (created_at, sequence, id) > ($${params.length - 2}::timestamptz, $${params.length - 1}, $${params.length})`;
      }
      if (order === "createdAt") ordering = "created_at ASC, sequence ASC, id ASC";
      params.push(query.limit + 1);
      const result = await q.query(
        `SELECT ${VECTOR_COLUMNS} FROM ${table} WHERE ${where} ORDER BY ${ordering} LIMIT $${params.length}`,
        params,
      );
      const records = result.rows.slice(0, query.limit).map((row) => mapVectorRow(row) as MemoryVectorRecord);
      const last = records.at(-1);
      return {
        records,
        ...(last && result.rows.length > records.length ? { nextCursor: encodeMemoryCursor(last, order) } : {}),
      };
    },

    async countByThread(scope, countOptions = {}) {
      assertNotAborted(countOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      const result = await q.query(
        `SELECT count(*)::integer AS count FROM ${table} WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3`,
        [required.tenantId, required.resourceId, required.threadId],
      );
      return Number(result.rows[0]?.count ?? 0);
    },

    async countByKind(scope, query = {}) {
      assertNotAborted(query.signal);
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      const result = await q.query(
        `SELECT t.metadata->'fabric'->>'kind' AS kind, count(*)::integer AS count FROM ${table} t
         WHERE ${activeNotePredicate(deps.invalidationTable)} GROUP BY 1 ORDER BY (t.metadata->'fabric'->>'kind') COLLATE "C"`,
        [required.tenantId, required.resourceId, required.threadId, resolveDirectoryAsOf(query.asOf)],
      );
      return Object.fromEntries(result.rows.map((row) => [String(row.kind), Number(row.count)]));
    },

    async topTags(scope, query = {}) {
      assertNotAborted(query.signal);
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      const limit = resolveDirectoryLimit(query.limit);
      const list = (field: string) =>
        `SELECT value AS tag FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(t.metadata->'fabric'->'${field}') = 'array' THEN t.metadata->'fabric'->'${field}' ELSE '[]'::jsonb END)`;
      const result = await q.query(
        `SELECT tag, count(*)::integer AS count FROM (
           SELECT DISTINCT t.id, j.tag FROM ${table} t, LATERAL (${list("tags")} UNION ${list("keywords")}) j
           WHERE j.tag <> '' AND ${activeNotePredicate(deps.invalidationTable)}
         ) x GROUP BY tag ORDER BY count DESC, tag COLLATE "C" ASC LIMIT $5`,
        [required.tenantId, required.resourceId, required.threadId, resolveDirectoryAsOf(query.asOf), limit],
      );
      return result.rows.map((row) => ({ tag: String(row.tag), count: Number(row.count) }));
    },

    async getBySource(scope, sourceId, sourceOptions = {}) {
      assertNotAborted(sourceOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryVectorRecord>;
      requireNonEmptyString(sourceId, "sourceId");
      const result = await q.query(
        `SELECT ${VECTOR_COLUMNS} FROM ${table}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND metadata->'_rag'->>'sourceId' = $4
         ORDER BY sequence ASC, id ASC`,
        [required.tenantId, required.resourceId, required.threadId, sourceId],
      );
      return result.rows.map((row) => mapVectorRow(row));
    },

    async getCurrentGeneration(scope) {
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const result = await q.query(
        `SELECT current_generation FROM ${deps.generationsTable}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3`,
        [required.tenantId, required.resourceId, required.threadId],
      );
      const value = result.rows[0]?.current_generation;
      return value === null || value === undefined ? undefined : Number(value);
    },

    async setCurrentGeneration(scope, generation) {
      if (
        !(
          (typeof generation === "number" && Number.isInteger(generation) && generation >= 0) ||
          (typeof generation === "bigint" && generation >= 0)
        )
      ) {
        throw new MemoryValidationError("generation must be a non-negative integer");
      }
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      await q.query(
        `INSERT INTO ${deps.generationsTable} (tenant_id, resource_id, thread_id, current_generation)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, resource_id, thread_id)
         DO UPDATE SET current_generation = EXCLUDED.current_generation`,
        [required.tenantId, required.resourceId, required.threadId, String(generation)],
      );
    },

    async setSourceAccess(scope, input, accessOptions = {}) {
      assertNotAborted(accessOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const grants = assertAccessGrants(input);
      if (grants.length === 0) return;
      const sourceIds = grants.map((grant) => grant.sourceId);
      await q.query(
        `DELETE FROM ${deps.aclTable}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND source_id = ANY($4)`,
        [required.tenantId, required.resourceId, required.threadId, sourceIds],
      );
      const rows: unknown[] = [];
      const values: string[] = [];
      let index = 1;
      for (const grant of grants) {
        for (const principalId of grant.principalIds ?? []) {
          values.push(`($${index++},$${index++},$${index++},$${index++},$${index++},'',$${index++})`);
          rows.push(required.tenantId, required.resourceId, required.threadId, grant.sourceId, principalId, grant.accessVersion);
        }
        for (const groupId of grant.groupIds ?? []) {
          values.push(`($${index++},$${index++},$${index++},$${index++},'',$${index++},$${index++})`);
          rows.push(required.tenantId, required.resourceId, required.threadId, grant.sourceId, groupId, grant.accessVersion);
        }
      }
      if (values.length === 0) return;
      await q.query(
        `INSERT INTO ${deps.aclTable}
           (tenant_id, resource_id, thread_id, source_id, principal_id, group_id, access_version)
         VALUES ${values.join(",")}`,
        rows,
      );
    },

    async checkSourceAccess(scope, sourceId, authorization, accessOptions = {}) {
      assertNotAborted(accessOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      requireNonEmptyString(sourceId, "sourceId");
      const auth = assertAccessConstraint(authorization);
      assertAuthorizationTenant(auth, required.tenantId);
      const result = await q.query(
        `SELECT 1 FROM ${deps.aclTable}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND source_id = $4
           AND (principal_id = $5 OR (cardinality($6::text[]) > 0 AND group_id = ANY($6::text[])))
           AND ($7::int IS NULL OR access_version = $7)
         LIMIT 1`,
        [
          required.tenantId,
          required.resourceId,
          required.threadId,
          sourceId,
          auth.principalId,
          [...(auth.groupIds ?? [])],
          auth.accessVersion ?? null,
        ],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async invalidate(scope, entries, invalidateOptions = {}) {
      assertNotAborted(invalidateOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const batch = assertInvalidationBatch(entries);
      if (batch.length === 0) return;
      const rows: unknown[] = [];
      const values: string[] = [];
      let index = 1;
      for (const entry of batch) {
        values.push(`($${index++},$${index++},$${index++},$${index++},$${index++},$${index++}::timestamptz,$${index++},$${index++})`);
        rows.push(
          required.tenantId,
          required.resourceId,
          required.threadId,
          entry.id,
          entry.reason,
          entry.at,
          entry.hold === true || entry.reason === "legal_hold",
          entry.supersedesId ?? null,
        );
      }
      await q.query(
        `INSERT INTO ${deps.invalidationTable}
           (tenant_id, resource_id, thread_id, id, reason, at, hold, supersedes_id)
         VALUES ${values.join(",")}
         ON CONFLICT (tenant_id, resource_id, thread_id, id)
         DO UPDATE SET
           hold = ${deps.invalidationTable}.hold OR EXCLUDED.hold,
           reason = CASE
             WHEN ${deps.invalidationTable}.hold OR ${deps.invalidationTable}.reason = 'legal_hold'
             THEN ${deps.invalidationTable}.reason
             ELSE EXCLUDED.reason
           END,
           at = EXCLUDED.at,
           supersedes_id = COALESCE(EXCLUDED.supersedes_id, ${deps.invalidationTable}.supersedes_id)`,
        rows,
      );
      await bumpPostgresChanges(q, deps.scopeCounterTable, [[required.tenantId, required.resourceId]]);
    },

    async listInvalidated(scope, listOptions = {}) {
      assertNotAborted(listOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const result = await q.query(
        `SELECT id, reason, at, hold, supersedes_id
         FROM ${deps.invalidationTable}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3`,
        [required.tenantId, required.resourceId, required.threadId],
      );
      return result.rows.map((row) => {
        const record: MemoryInvalidationRecord = {
          id: String(row.id),
          reason: row.reason as MemoryInvalidationRecord["reason"],
          at: new Date(row.at).toISOString(),
          ...(row.hold === true ? { hold: true } : {}),
          ...(row.supersedes_id ? { supersedesId: String(row.supersedes_id) } : {}),
        };
        return record;
      });
    },

    async clearInvalidation(scope, ids, clearOptions = {}) {
      assertNotAborted(clearOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      if (ids.length === 0) return;
      await q.query(
        `DELETE FROM ${deps.invalidationTable}
         WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3
           AND id = ANY($4::text[])
           AND hold = FALSE AND reason <> 'legal_hold'`,
        [required.tenantId, required.resourceId, required.threadId, [...ids]],
      );
      await bumpPostgresChanges(q, deps.scopeCounterTable, [[required.tenantId, required.resourceId]]);
    },

    async setShareGrant(scope, input, shareOptions = {}) {
      assertNotAborted(shareOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const grant = assertShareGrant({ ...input, tenantId: required.tenantId, parentThreadId: required.threadId });
      if (grant.sourceIds.length === 0) {
        await q.query(
          `DELETE FROM ${deps.shareGrantTable}
           WHERE tenant_id = $1 AND parent_thread_id = $2 AND child_thread_id = $3`,
          [grant.tenantId, grant.parentThreadId, grant.childThreadId],
        );
        return;
      }
      await q.query(
        `INSERT INTO ${deps.shareGrantTable}
           (tenant_id, parent_thread_id, child_thread_id, source_ids, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)
         ON CONFLICT (tenant_id, parent_thread_id, child_thread_id)
         DO UPDATE SET source_ids = EXCLUDED.source_ids, expires_at = EXCLUDED.expires_at`,
        [grant.tenantId, grant.parentThreadId, grant.childThreadId, JSON.stringify(grant.sourceIds), grant.expiresAt ?? null],
      );
    },

    async scanMetadata(query: VectorScanMetadataQuery): Promise<MemoryVectorMetadataPage> {
      assertNotAborted(query.signal);
      const { tenantId, resourceId } = requireScanScope(query);
      const cursor = decodeMetadataCursor(query.cursor);
      const params: unknown[] = [tenantId, resourceId];
      let after = "";
      if (cursor !== undefined) {
        params.push(cursor.threadId, cursor.id);
        after = ` AND (t.thread_id, t.id) > ($${params.length - 1}, $${params.length})`;
      }
      params.push(query.limit + 1);
      const inv = invalidationPredicate(deps.invalidationTable);
      const result = await q.query(
        `SELECT t.id, t.thread_id, t.metadata, t.created_at, t.last_accessed_at FROM ${table} t
         WHERE t.tenant_id = $1 AND t.resource_id = $2${after}
           AND t.consent->>'visible' = 'true'${inv}
         ORDER BY t.thread_id ASC, t.id ASC LIMIT $${params.length}`,
        params,
      );
      const found = result.rows.map((row) => ({
        id: String(row.id),
        threadId: String(row.thread_id),
        ...(row.metadata == null ? {} : { metadata: row.metadata as JsonObject }),
        createdAt: new Date(String(row.created_at)).toISOString(),
        ...(row.last_accessed_at != null ? { lastAccessedAt: new Date(String(row.last_accessed_at)).toISOString() } : {}),
      }));
      const page = found.slice(0, query.limit);
      const last = found[query.limit - 1];
      return {
        rows: page.map(({ threadId: _threadId, ...row }) => Object.freeze(row)),
        ...(last && found.length > page.length ? { nextCursor: encodeMetadataCursor({ threadId: last.threadId, id: last.id }) } : {}),
      };
    },

    async listResources(query: VectorListResourcesQuery) {
      assertNotAborted(query.signal);
      const tenantId = requireNonEmptyString(query.tenantId, "tenantId");
      const result = await q.query(
        `SELECT DISTINCT resource_id FROM ${table} WHERE tenant_id = $1 AND starts_with(resource_id, $2) ORDER BY resource_id`,
        [tenantId, query.prefix ?? ""],
      );
      return Object.freeze(result.rows.map((row) => String(row.resource_id)));
    },

    scopeMarks: {
      async get(key: ScopeMarkKey, markOptions = {}) {
        assertNotAborted(markOptions.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        const result = await q.query(`SELECT value FROM ${deps.scopeMarkTable} WHERE tenant_id = $1 AND resource_id = $2 AND name = $3`, [
          tenantId,
          resourceId,
          name,
        ]);
        const row = result.rows[0] as { value: string } | undefined;
        return row === undefined ? undefined : (JSON.parse(row.value) as JsonValue);
      },
      async set(key: ScopeMarkKey, value: JsonValue, markOptions = {}) {
        assertNotAborted(markOptions.signal);
        const [tenantId, resourceId, name] = scopeMarkArgs(key);
        await q.query(
          `INSERT INTO ${deps.scopeMarkTable} (tenant_id, resource_id, name, value) VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = EXCLUDED.value`,
          [tenantId, resourceId, name, encodeScopeMark(value)],
        );
      },
    },

    scopeCounter: {
      async get(key: ScopeCounterKey, counterOptions = {}) {
        assertNotAborted(counterOptions.signal);
        const [tenantId, resourceId, name] = requireCounterKey(key);
        const result = await q.query(
          `SELECT value FROM ${deps.scopeCounterTable} WHERE tenant_id = $1 AND resource_id = $2 AND name = $3`,
          [tenantId, resourceId, name],
        );
        return Number(result.rows[0]?.value ?? 0);
      },
      async increment(key: ScopeCounterKey, counterOptions = {}) {
        assertNotAborted(counterOptions.signal);
        if (key.name === "changes") throw new MemoryValidationError("the changes counter is advanced by the store's writes only");
        const [tenantId, resourceId, name] = requireCounterKey(key);
        const result = await q.query(
          `INSERT INTO ${deps.scopeCounterTable} (tenant_id, resource_id, name, value) VALUES ($1, $2, $3, 1)
           ON CONFLICT (tenant_id, resource_id, name) DO UPDATE SET value = ${deps.scopeCounterTable}.value + 1
           RETURNING value`,
          [tenantId, resourceId, name],
        );
        return Number(result.rows[0]?.value ?? 0);
      },
    },

    async getShareGrant(scope, childThreadId, shareOptions = {}) {
      assertNotAborted(shareOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const result = await q.query(
        `SELECT tenant_id, parent_thread_id, child_thread_id, source_ids, expires_at
         FROM ${deps.shareGrantTable}
         WHERE tenant_id = $1 AND parent_thread_id = $2 AND child_thread_id = $3`,
        [required.tenantId, required.threadId, requireNonEmptyString(childThreadId, "childThreadId")],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const grant: MemoryShareGrant = {
        tenantId: String(row.tenant_id),
        parentThreadId: String(row.parent_thread_id),
        childThreadId: String(row.child_thread_id),
        sourceIds: Array.isArray(row.source_ids) ? row.source_ids.map((id: unknown) => String(id)) : [],
        ...(row.expires_at ? { expiresAt: new Date(row.expires_at).toISOString() } : {}),
      };
      return grant;
    },
  };
  // Declared only when the analyzed lexical columns exist (buildVectorSearchDdl may have been skipped).
  // Explicit "fts" requests fail closed otherwise.
  if (!deps.lexical) return base;
  return {
    ...base,
    lexicalModes: ["fts", "bm25"],
    async lexicalQuery(lexicalQuery) {
      assertNotAborted(lexicalQuery.signal);
      const scope = requireScope(lexicalQuery, true) as Required<MemoryScope> & { threadId: string };
      // Analyzed terms only, bound as one text[] parameter: never raw user text, never a tsquery.
      const terms = lexicalQueryTerms(lexicalQuery.terms);
      if (terms.length === 0) {
        lexicalQuery.onDeniedSources?.([]);
        return [];
      }
      const result = await lexicalSelect(`${VECTOR_COLUMNS}, lex_body, lex_keys, lex_cues`, lexicalQuery, scope, terms);
      if (lexicalQuery.onDeniedSources) {
        lexicalQuery.onDeniedSources(
          lexicalQuery.authorization
            ? await reportDeniedSources({
                q,
                deps,
                scope,
                authorization: lexicalQuery.authorization,
                ids: lexicalQuery.ids,
                ...(lexicalQuery.ids && lexicalQuery.skipMatch ? {} : { terms }),
              })
            : [],
        );
      }
      return result.rows.map(
        (row): MemoryLexicalCandidate => ({
          ...(mapVectorRow(row, 0) as MemoryVectorHit),
          fields: { body: String(row.lex_body ?? ""), keys: String(row.lex_keys ?? ""), cues: String(row.lex_cues ?? "") },
        }),
      );
    },
    async lexicalMatch(lexicalQuery) {
      assertNotAborted(lexicalQuery.signal);
      const scope = requireScope(lexicalQuery, true) as Required<MemoryScope> & { threadId: string };
      const terms = lexicalQueryTerms(lexicalQuery.terms);
      if (terms.length === 0) return [];
      // The same predicates as `lexicalQuery`, without the record columns.
      const result = await lexicalSelect("id, lex_body, lex_keys, lex_cues", lexicalQuery, scope, terms);
      return result.rows.map(
        (row): MemoryLexicalMatch => ({
          id: String(row.id),
          fields: { body: String(row.lex_body ?? ""), keys: String(row.lex_keys ?? ""), cues: String(row.lex_cues ?? "") },
        }),
      );
    },
    async lexicalStats(scope, terms, statsOptions = {}) {
      assertNotAborted(statsOptions.signal);
      const required = requireScope(scope, true) as Required<MemoryScope> & { threadId: string };
      const wanted = lexicalQueryTerms(terms);
      await assertLexicalReady(q, deps);
      const key = `${required.tenantId}\0${required.resourceId}\0${required.threadId}`;
      let cached = deps.lexicalState.stats.get(key);
      const args = [required.tenantId, required.resourceId, required.threadId];
      if (cached === undefined) {
        const tokens = (column: string) =>
          `COALESCE(SUM(CASE WHEN COALESCE(${column}, '') = '' THEN 0 ELSE length(${column}) - length(replace(${column}, ' ', '')) + 1 END), 0)::bigint`;
        const row = (
          await q.query(
            `SELECT COUNT(*)::bigint AS n, ${tokens("lex_body")} AS body, ${tokens("lex_keys")} AS keys, ${tokens("lex_cues")} AS cues
             FROM ${table} WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3`,
            args,
          )
        ).rows[0] as Record<string, unknown> | undefined;
        cached = {
          n: Number(row?.n ?? 0),
          length: { body: Number(row?.body ?? 0), keys: Number(row?.keys ?? 0), cues: Number(row?.cues ?? 0) },
          df: new Map(),
        };
        deps.lexicalState.stats.set(key, cached);
      }
      const entry = cached;
      const missing = wanted.filter((term) => !entry.df.has(term));
      if (missing.length > 0) {
        // One statement: an indexed count per uncached term over this exact scope.
        const result = await q.query(
          `SELECT term, (SELECT COUNT(*) FROM ${table}
                          WHERE tenant_id = $1 AND resource_id = $2 AND thread_id = $3 AND lex_terms @> ARRAY[term])::bigint AS df
           FROM unnest($4::text[]) AS term`,
          [...args, missing],
        );
        for (const row of result.rows as { term: string; df: string | number }[]) entry.df.set(row.term, Number(row.df));
      }
      return { n: entry.n, length: { ...entry.length }, df: Object.fromEntries(wanted.map((term) => [term, entry.df.get(term) ?? 0])) };
    },
  };
}

async function runVectorTransaction<T>(
  pool: Pool,
  deps: VectorTableDeps,
  operation: (store: PostgresVectorSourceStore) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  assertNotAborted(signal);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(createVectorMethods(client, deps));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function assembleVectorStore(pool: Pool, deps: VectorTableDeps): PostgresVectorStore {
  const direct = createVectorMethods(pool, deps);
  return {
    ...direct,
    // Batch upserts are atomic as a unit; single-statement upserts inside transactions skip the nested BEGIN.
    async upsert(records, options = {}) {
      if (records.length === 0) return;
      return runVectorTransaction(pool, deps, (view) => view.upsert(records, options), options.signal);
    },
    async rebuildAssociations(options = {}) {
      return runVectorTransaction(pool, deps, (view) => view.rebuildAssociations!(options), options.signal);
    },
    async setSourceAccess(scope, grants, options = {}) {
      return runVectorTransaction(pool, deps, (view) => view.setSourceAccess!(scope, grants, options), options.signal);
    },
    async invalidate(scope, entries, options = {}) {
      return runVectorTransaction(pool, deps, (view) => view.invalidate!(scope, entries, options), options.signal);
    },
    async clearInvalidation(scope, ids, options = {}) {
      return runVectorTransaction(pool, deps, (view) => view.clearInvalidation!(scope, ids, options), options.signal);
    },
    async setShareGrant(scope, grant, options = {}) {
      return runVectorTransaction(pool, deps, (view) => view.setShareGrant!(scope, grant, options), options.signal);
    },
    async transaction(operation, options = {}) {
      return runVectorTransaction(pool, deps, operation, options.signal);
    },
  };
}

/** The lexical columns, and whether rows still wait for the backfill; a store without the columns has no lexical leg. */
async function lexicalIndex(
  pool: Pool,
  schema: string,
  table: string,
  autoBackfill: boolean,
): Promise<{ readonly lexical: boolean; readonly lexicalState: PostgresLexicalState }> {
  // `autoBackfill` is the store owning migrations: only then does it reset fields another analyzer version wrote.
  const state = (pending: boolean): PostgresLexicalState => ({
    pending,
    autoBackfill,
    batchSize: POSTGRES_LEXICAL_BACKFILL_BATCH,
    stats: new Map(),
  });
  const columns = await pool
    .query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('lex_body', 'lex_keys', 'lex_cues', 'lex_terms')",
      [schema, table],
    )
    .catch(() => ({ rows: [] as { column_name: string }[] }));
  if (columns.rows.length < 4) return { lexical: false, lexicalState: state(false) };
  if (autoBackfill) await resetStaleLexicalFields(pool, schema, table);
  const pending = await pool.query(`SELECT 1 FROM ${qualifyTable(schema, table)} WHERE lex_terms IS NULL LIMIT 1`);
  return { lexical: true, lexicalState: state(pending.rows.length > 0) };
}

/**
 * Fields written by another analyzer version (or before the version was recorded) are cleared in one transaction, so
 * the lexical backfill writes them again; lexical reads fail named (`MemoryLexicalIndexRebuildingError`) until it ends.
 */
async function resetStaleLexicalFields(pool: Pool, schema: string, table: string): Promise<void> {
  const stateTable = qualifyTable(schema, `${table}_lex_state`);
  const exists = await pool.query("SELECT to_regclass($1) IS NOT NULL AS ok", [stateTable]).catch(() => ({ rows: [{ ok: false }] }));
  if (exists.rows[0]?.ok !== true) return;
  const state = await pool.query(`SELECT version FROM ${stateTable} WHERE id = 1`);
  if (state.rows.length > 0 && (state.rows[0] as { version: number | null }).version === LEXICAL_ANALYZER_VERSION) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE ${qualifyTable(schema, table)} SET lex_terms = NULL WHERE lex_terms IS NOT NULL`);
    await client.query(`INSERT INTO ${stateTable} (id, version) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version`, [
      LEXICAL_ANALYZER_VERSION,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Standalone durable pgvector knowledge store over an existing (or newly created) pool. */
export async function createPostgresVectorStore(
  options: PostgresVectorStoreOptions,
): Promise<PostgresVectorStore & { readonly pool: Pool; readonly schema: string; close(): Promise<void> }> {
  const schema = validateIdentifier(options.schema ?? DEFAULT_MEMORY_SCHEMA, "schema");
  const table = validateIdentifier(options.table ?? DEFAULT_VECTOR_TABLE, "table");
  const maxEntryTextChars = options.maxEntryTextChars ?? DEFAULT_MAX_ENTRY_TEXT_CHARS;
  const dimension = options.dimension;
  if (dimension !== undefined && (!Number.isInteger(dimension) || dimension <= 0)) {
    throw new MemoryValidationError("dimension must be a positive integer");
  }

  const { Pool: PgPool } = await import("pg");
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new PgPool({
      connectionString: requireNonEmptyString(options.connectionString, "connectionString"),
      max: options.poolMax ?? DEFAULT_POOL_MAX,
      ...(options.poolConfig ?? {}),
    });

  const qualifiedTable = qualifyTable(schema, table);
  if (!options.skipMigrations) {
    await pool.query(buildMemoryDdl(schema, table));
    if (dimension !== undefined) {
      // Pin embedding width first: pgvector can only build HNSW over vector(N) columns.
      await pool
        .query(
          `ALTER TABLE ${qualifiedTable}
         ALTER COLUMN embedding TYPE vector(${dimension})
         USING embedding::vector`,
        )
        .catch(() => undefined);
    }
    await pool.query(buildVectorSearchDdl(schema, table, dimension)).catch(() => undefined);
  }

  const lexical = await lexicalIndex(pool, schema, table, !options.skipMigrations);
  const assocTable = await associationIndex(pool, schema, table, options.associations !== false, !options.skipMigrations);
  const deps: VectorTableDeps = {
    table: qualifiedTable,
    generationsTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_rag_scope_generations`)}`,
    aclTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_rag_source_acl`)}`,
    invalidationTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_invalidation`)}`,
    shareGrantTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_share_grant`)}`,
    scopeCounterTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_scope_counter`)}`,
    scopeMarkTable: `${quoteIdentifier(schema)}.${quoteIdentifier(`${table}_scope_mark`)}`,
    maxEntryTextChars,
    dimensions: dimension,
    ...lexical,
    ...(assocTable === undefined ? {} : { assocTable }),
  };
  if (deps.lexicalState.pending) startLexicalBackfill(pool, deps, schema, table);
  return Object.assign(assembleVectorStore(pool, deps), {
    pool,
    schema,
    async close() {
      await deps.lexicalState.running;
      if (ownsPool) await pool.end();
    },
  });
}

export { buildMemoryDdl, buildVectorSearchDdl, DEFAULT_MEMORY_SCHEMA, DEFAULT_VECTOR_TABLE } from "./postgres-ddl.js";
export { qualifyTable, quoteIdentifier } from "./postgres-identifiers.js";
