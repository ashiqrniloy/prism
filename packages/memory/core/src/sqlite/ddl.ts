import { quoteIdentifier, validateIdentifier } from "../postgres/postgres-identifiers.js";

/**
 * Schema v3 (plan 188.4 Task 2): the lifecycle scan reads `status`/`storage`/`last_use_ordinal` as
 * columns instead of parsing every record's JSON. Schema v4 backfilled lexical note keys. Schema v5 (plan 219.1
 * Task 3) splits the lexical index into the three BM25F fields (body, keys, cues) written by `analyzeLexical`. Schema v6
 * (plan 219.1 Task 6) adds the association index beside it and the version of the edges it holds. Schema v7 (plan 221
 * Task 7 follow-up) records the lexical analyzer's version: a store analyzed by another version is re-analyzed on open.
 */
export const SQLITE_MEMORY_SCHEMA_VERSION = 7;
export const SQLITE_MEMORY_APPLICATION_ID = 1347571021;

/** Applied verbatim to a v2 index; idempotent except for the ALTERs, which the version gate runs once. */
export function buildSqliteMemoryV3Migration(): string {
  return `
ALTER TABLE semantic_memory ADD COLUMN status TEXT;
ALTER TABLE semantic_memory ADD COLUMN storage REAL;
ALTER TABLE semantic_memory ADD COLUMN last_use_ordinal INTEGER;
-- Backfill from the records already indexed, so old notes are visible to the scan too.
UPDATE semantic_memory SET
  status = json_extract(record,'$.metadata.status'),
  storage = json_extract(record,'$.importance'),
  last_use_ordinal = CASE WHEN json_type(record,'$.metadata.fabric.uses')='array'
    THEN json_extract(record,'$.metadata.fabric.uses[#-1].s') END
WHERE json_valid(record);
CREATE TABLE ${quoteIdentifier("memory_scope_counter")} (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, name)
);
PRAGMA user_version = 3;
`;
}

/**
 * The FTS5 index over the three pre-analyzed fields and its sync triggers. The `ascii` tokenizer splits only on
 * ASCII separators and folds only ASCII case, so each stored analyzed term (letters, marks, digits) is one token
 * exactly as `analyzeLexical` wrote it: the index matches what the in-memory and PostgreSQL stores match (I14).
 */
export function buildSqliteLexicalDdl(tableInput = "semantic_memory"): string {
  const table = validateIdentifier(tableInput, "table");
  const t = quoteIdentifier(table);
  const f = quoteIdentifier(`${table}_fts`);
  return `
CREATE VIRTUAL TABLE ${f} USING fts5(lex_text, lex_keys, lex_cues, content='${table}', content_rowid='rowid', tokenize='ascii');
CREATE TRIGGER ${quoteIdentifier(`${table}_insert`)} AFTER INSERT ON ${t} BEGIN
  INSERT INTO ${f}(rowid, lex_text, lex_keys, lex_cues) VALUES (new.rowid, new.lex_text, new.lex_keys, new.lex_cues);
END;
CREATE TRIGGER ${quoteIdentifier(`${table}_delete`)} AFTER DELETE ON ${t} BEGIN
  INSERT INTO ${f}(${f}, rowid, lex_text, lex_keys, lex_cues) VALUES ('delete', old.rowid, old.lex_text, old.lex_keys, old.lex_cues);
END;
CREATE TRIGGER ${quoteIdentifier(`${table}_update`)} AFTER UPDATE ON ${t} BEGIN
  INSERT INTO ${f}(${f}, rowid, lex_text, lex_keys, lex_cues) VALUES ('delete', old.rowid, old.lex_text, old.lex_keys, old.lex_cues);
  INSERT INTO ${f}(rowid, lex_text, lex_keys, lex_cues) VALUES (new.rowid, new.lex_text, new.lex_keys, new.lex_cues);
END;
`;
}

/** The v4 → v5 step before the rows are re-analyzed: the old two-field index and its triggers go, `lex_cues` arrives. */
export function buildSqliteMemoryV5Migration(tableInput = "semantic_memory", addCues = true): string {
  const table = validateIdentifier(tableInput, "table");
  return `
DROP TRIGGER IF EXISTS ${quoteIdentifier(`${table}_insert`)};
DROP TRIGGER IF EXISTS ${quoteIdentifier(`${table}_delete`)};
DROP TRIGGER IF EXISTS ${quoteIdentifier(`${table}_update`)};
DROP TABLE IF EXISTS ${quoteIdentifier(`${table}_fts`)};
${addCues ? `ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN lex_cues TEXT NOT NULL DEFAULT '';` : ""}
`;
}

/**
 * The association index (plan 219.1 Task 6, I15): one row per edge between note `id` and `node`, derived by
 * `associationNodes` at write time. Ids and analyzed entity terms only; dropping the table changes ranking only.
 */
export function buildSqliteAssociationDdl(tableInput = "semantic_memory"): string {
  const table = validateIdentifier(tableInput, "table");
  const a = quoteIdentifier(`${table}_assoc`);
  return `
CREATE TABLE IF NOT EXISTS ${a} (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL, id TEXT NOT NULL, node TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id, node)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${table}_assoc_node`)} ON ${a}(tenant_id, resource_id, thread_id, node);
`;
}

/** The v5 → v6 step: the association index and its version column; the store fills it on open. */
export function buildSqliteMemoryV6Migration(tableInput = "semantic_memory", addVersion = true): string {
  return `
${buildSqliteAssociationDdl(tableInput)}
${addVersion ? "ALTER TABLE memory_config ADD COLUMN association_version INTEGER;" : ""}
`;
}

/** The v6 → v7 step: the analyzer version column; NULL reads as "another version", so the store re-analyzes on open. */
export function buildSqliteMemoryV7Migration(): string {
  return "ALTER TABLE memory_config ADD COLUMN lexical_version INTEGER;";
}

export function buildSqliteMemoryDdl(tableInput = "semantic_memory"): string {
  const table = validateIdentifier(tableInput, "table");
  const t = quoteIdentifier(table);
  return `
CREATE TABLE ${t} (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  id TEXT NOT NULL, text TEXT NOT NULL, record TEXT NOT NULL,
  lex_text TEXT NOT NULL DEFAULT '', lex_keys TEXT NOT NULL DEFAULT '', lex_cues TEXT NOT NULL DEFAULT '',
  status TEXT, storage REAL, last_use_ordinal INTEGER,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id)
);
-- The index holds pre-analyzed fields (lexical.ts); the shared scorer reads them back (scoring.ts).
${buildSqliteLexicalDdl(table)}
CREATE TABLE memory_state (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, kind, id)
);
${buildSqliteAssociationDdl(table)}
CREATE TABLE memory_config (id INTEGER PRIMARY KEY CHECK (id = 1), dimensions INTEGER, association_version INTEGER, lexical_version INTEGER);
CREATE TABLE memory_scope_counter (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, name)
);
PRAGMA application_id = ${SQLITE_MEMORY_APPLICATION_ID};
PRAGMA user_version = ${SQLITE_MEMORY_SCHEMA_VERSION};
`;
}
