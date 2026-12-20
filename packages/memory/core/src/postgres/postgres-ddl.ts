import { MemoryValidationError } from "../errors.js";
import { quoteIdentifier, validateIdentifier } from "./postgres-identifiers.js";

export const DEFAULT_MEMORY_SCHEMA = "prism_memory";
export const DEFAULT_VECTOR_TABLE = "semantic_memory";

export function buildMemoryDdl(schemaInput = DEFAULT_MEMORY_SCHEMA, tableInput = DEFAULT_VECTOR_TABLE): string {
  const schema = validateIdentifier(schemaInput, "schema");
  const table = validateIdentifier(tableInput, "table");
  const q = quoteIdentifier(schema);
  const t = `${q}.${quoteIdentifier(table)}`;
  return `
CREATE SCHEMA IF NOT EXISTS ${q};
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS ${t} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  embedding vector NOT NULL,
  sequence INTEGER NOT NULL,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id)
);
CREATE INDEX IF NOT EXISTS ${table}_scope_seq_idx
  ON ${t} (tenant_id, resource_id, thread_id, sequence);
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS consent JSONB;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS embedder_id TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS content_hash TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS generation INTEGER;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS importance REAL;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ;
-- Lexical-only memories store no embedding.
ALTER TABLE ${t} ALTER COLUMN embedding DROP NOT NULL;
-- Current-generation pointer per exact scope — the postgres analog of an ES alias.
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_rag_scope_generations`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  current_generation INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id)
);
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_rag_source_acl`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  principal_id TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  access_version INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, source_id, principal_id, group_id)
);
CREATE INDEX IF NOT EXISTS ${table}_rag_source_acl_principal_idx
  ON ${q}.${quoteIdentifier(`${table}_rag_source_acl`)} (tenant_id, resource_id, thread_id, principal_id);
CREATE INDEX IF NOT EXISTS ${table}_rag_source_acl_group_idx
  ON ${q}.${quoteIdentifier(`${table}_rag_source_acl`)} (tenant_id, resource_id, thread_id, group_id);
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_invalidation`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  hold BOOLEAN NOT NULL DEFAULT FALSE,
  supersedes_id TEXT,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id)
);
CREATE INDEX IF NOT EXISTS ${table}_invalidation_reason_idx
  ON ${q}.${quoteIdentifier(`${table}_invalidation`)} (tenant_id, resource_id, thread_id, reason);
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_share_grant`)} (
  tenant_id TEXT NOT NULL,
  parent_thread_id TEXT NOT NULL,
  child_thread_id TEXT NOT NULL,
  source_ids JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, parent_thread_id, child_thread_id)
);
-- The association index (plan 219.1 Task 6, I15): edges derived from each note's cues, links and cited ids; ids and
-- analyzed entity terms only. The state row records which version of the derivation built it.
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_assoc`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  id TEXT NOT NULL,
  node TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id, node)
);
CREATE INDEX IF NOT EXISTS ${table}_assoc_node_idx
  ON ${q}.${quoteIdentifier(`${table}_assoc`)} (tenant_id, resource_id, thread_id, node);
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_assoc_state`)} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER
);
-- The scope clock (plan 188.4 Task 2): one atomic counter per resource.
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_scope_counter`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, name)
);
-- Per-resource JSON marks (plan 221 Task 2: Sleep's cursor). Never a note: recall does not read them.
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_scope_mark`)} (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, name)
);
`;
}

/**
 * Index-backed lexical structures plus, when the host declares a fixed dimension, the HNSW
 * cosine index (pgvector can only build HNSW over vector(N) columns). The lexical index is the analyzed
 * fields (`lex_body`, `lex_keys`, `lex_cues`) and their distinct terms (`lex_terms`, a GIN-indexed text array):
 * terms are matched exactly as `analyzeLexical` wrote them, so PostgreSQL matches what every other store matches.
 * # ponytail: silent degradation to seq scan on old extensions; fail loudly once min versions are pinned
 */
export function buildVectorSearchDdl(schemaInput = DEFAULT_MEMORY_SCHEMA, tableInput = DEFAULT_VECTOR_TABLE, dimension?: number): string {
  const schema = validateIdentifier(schemaInput, "schema");
  const table = validateIdentifier(tableInput, "table");
  if (dimension !== undefined && (!Number.isInteger(dimension) || dimension <= 0)) {
    throw new MemoryValidationError("dimension must be a positive integer");
  }
  const q = quoteIdentifier(schema);
  const t = `${q}.${quoteIdentifier(table)}`;
  return `
${
  dimension === undefined
    ? ""
    : `CREATE INDEX IF NOT EXISTS ${table}_embedding_hnsw ON ${t} USING hnsw (embedding vector_cosine_ops);
`
}-- Plan 219.1 Task 3: the lexical index holds analyzed fields (lexical.ts), never PostgreSQL's own parse of raw text.
DROP INDEX IF EXISTS ${q}.${quoteIdentifier(`${table}_text_tsv_idx`)};
DROP INDEX IF EXISTS ${q}.${quoteIdentifier(`${table}_note_subject_tsv_idx`)};
ALTER TABLE ${t} DROP COLUMN IF EXISTS text_tsv;
ALTER TABLE ${t} DROP COLUMN IF EXISTS note_subject_tsv;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS lex_body TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS lex_keys TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS lex_cues TEXT;
ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS lex_terms TEXT[];
CREATE INDEX IF NOT EXISTS ${table}_lex_terms_idx ON ${t} USING gin (lex_terms);
-- Rows written before the analyzed fields existed: the backfill walks this partial index in bounded batches.
CREATE INDEX IF NOT EXISTS ${table}_lex_pending_idx ON ${t} (tenant_id, resource_id, thread_id, id) WHERE lex_terms IS NULL;
-- The analyzer version the fields were written by (plan 221 Task 7 follow-up): another version re-analyzes every row.
CREATE TABLE IF NOT EXISTS ${q}.${quoteIdentifier(`${table}_lex_state`)} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER
);
CREATE INDEX IF NOT EXISTS ${table}_lineage_source_idx ON ${t} USING gin ((metadata -> '_lineage' -> 'sourceIds'));
`;
}
