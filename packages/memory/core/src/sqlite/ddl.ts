import { quoteIdentifier, validateIdentifier } from "../postgres/postgres-identifiers.js";

/**
 * Schema v3 (plan 188.4 Task 2): the lifecycle scan reads `status`/`storage`/`last_use_ordinal` as
 * columns instead of parsing every record's JSON. Schema v4 backfilled lexical note keys. Schema v5 (plan 219.1
 * Task 3) splits the lexical index into the three BM25F fields (body, keys, cues) written by `analyzeLexical`. Schema v6
 * (plan 219.1 Task 6) adds the association index beside it and the version of the edges it holds. Schema v7 (plan 221
 * Task 7 follow-up) records the lexical analyzer's version: a store analyzed by another version is re-analyzed on open. Schema v8
 * (plan 223.1 Tasks 3 and 4) stores each thing once: no column of its own for the note text, no id or scope inside the
 * record, association edges as number pairs over one name table, and a lexical index without a copy of its input. It
 * names the integer key both indexes point at, because `VACUUM` may renumber the row ids of a table that declares none.
 * A note may be packed (`pack.ts`).
 */
export const SQLITE_MEMORY_SCHEMA_VERSION = 8;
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
 * The FTS5 index over the three pre-analyzed fields. The `ascii` tokenizer splits only on ASCII separators and folds only
 * ASCII case, so each stored analyzed term (letters, marks, digits) is one token exactly as `analyzeLexical` wrote it: the
 * index matches what the in-memory and PostgreSQL stores match (I14). It keeps no copy of the fields, and no positions or
 * columns, because it only answers which notes hold a term. The store writes it with the row, in one transaction.
 */
function buildSqliteLexicalDdl(table: string): string {
  return `CREATE VIRTUAL TABLE ${quoteIdentifier(`${table}_fts`)} USING fts5(lex_text, lex_keys, lex_cues, content='', contentless_delete=1, detail=none, tokenize='ascii');`;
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
 * The association index (plan 219.1 Task 6, I15): one row per edge between the note `k` (its `row_key`) and the node `n`,
 * derived by `associationNodes` at write time. The name table is shared by every scope of the file, so a query always
 * joins the note for its scope. Ids and analyzed entity terms only; dropping the tables changes ranking only.
 */
function buildSqliteAssociationDdl(table: string): string {
  const a = quoteIdentifier(`${table}_assoc`);
  return `
CREATE TABLE ${quoteIdentifier(`${table}_node`)} (n INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE ${a} (k INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (k, n)) WITHOUT ROWID;
CREATE INDEX ${quoteIdentifier(`${table}_assoc_node`)} ON ${a}(n);
`;
}

/** The v5 → v6 step: the association index as v6 had it and its version column; the store fills it on open. */
export function buildSqliteMemoryV6Migration(tableInput = "semantic_memory", addVersion = true): string {
  const table = validateIdentifier(tableInput, "table");
  const a = quoteIdentifier(`${table}_assoc`);
  return `
CREATE TABLE IF NOT EXISTS ${a} (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL, id TEXT NOT NULL, node TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id, node)
) WITHOUT ROWID;
${addVersion ? "ALTER TABLE memory_config ADD COLUMN association_version INTEGER;" : ""}
`;
}

/** The v6 → v7 step: the analyzer version column; NULL reads as "another version", so the store re-analyzes on open. */
export function buildSqliteMemoryV7Migration(): string {
  return "ALTER TABLE memory_config ADD COLUMN lexical_version INTEGER;";
}

/**
 * The note table. `row_key` is the row id under a declared name, which `VACUUM` never changes. The small columns come
 * first: a scan that needs only them never reads a long note's overflow pages. `lex_*_n` count the tokens of each field.
 * `elided`, `packed`, `dict` and `dict_member` are explained in `pack.ts`.
 */
function buildSqliteNoteTableDdl(t: string): string {
  return `
CREATE TABLE ${t} (
  row_key INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  id TEXT NOT NULL, status TEXT, storage REAL, last_use_ordinal INTEGER,
  lex_text_n INTEGER NOT NULL DEFAULT 0, lex_keys_n INTEGER NOT NULL DEFAULT 0, lex_cues_n INTEGER NOT NULL DEFAULT 0,
  elided INTEGER NOT NULL DEFAULT 0, dict INTEGER, dict_member INTEGER,
  record TEXT NOT NULL, packed BLOB,
  lex_text TEXT NOT NULL DEFAULT '', lex_keys TEXT NOT NULL DEFAULT '', lex_cues TEXT NOT NULL DEFAULT '',
  UNIQUE (tenant_id, resource_id, thread_id, id)
);`;
}

/**
 * The v7 → v8 step in two halves. `before` sets the old tables aside and creates the new ones; the store then writes each
 * note again under its old number and indexes it; `after` moves the association edges over and drops the old tables. All
 * in the open transaction.
 */
export function buildSqliteMemoryV8Migration(tableInput = "semantic_memory"): { readonly before: string; readonly after: string } {
  const table = validateIdentifier(tableInput, "table");
  const name = (suffix: string) => quoteIdentifier(`${table}${suffix}`);
  return {
    before: `
DROP TRIGGER IF EXISTS ${name("_insert")};
DROP TRIGGER IF EXISTS ${name("_delete")};
DROP TRIGGER IF EXISTS ${name("_update")};
DROP TABLE IF EXISTS ${name("_fts")};
DROP INDEX IF EXISTS ${name("_assoc_node")};
ALTER TABLE ${name("_assoc")} RENAME TO ${name("_assoc_v7")};
ALTER TABLE ${name("")} RENAME TO ${name("_v7")};
${buildSqliteNoteTableDdl(name(""))}
${buildSqliteLexicalDdl(table)}
${buildSqliteAssociationDdl(table)}
ALTER TABLE memory_config ADD COLUMN reclaimable INTEGER NOT NULL DEFAULT 0;
`,
    after: `
INSERT INTO ${name("_node")} (name) SELECT DISTINCT node FROM ${name("_assoc_v7")};
INSERT INTO ${name("_assoc")} (k, n) SELECT m.row_key, d.n FROM ${name("_assoc_v7")} a
  JOIN ${name("")} m ON m.tenant_id=a.tenant_id AND m.resource_id=a.resource_id AND m.thread_id=a.thread_id AND m.id=a.id
  JOIN ${name("_node")} d ON d.name=a.node;
DROP TABLE ${name("_assoc_v7")};
DROP TABLE ${name("_v7")};
`,
  };
}

/** The two columns `erase.ts` keeps its unfinished work in, for a file that has none. */
export const SQLITE_MEMORY_ERASE_COLUMNS = `
ALTER TABLE memory_config ADD COLUMN erase INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory_config ADD COLUMN erase_mark INTEGER NOT NULL DEFAULT 0;
`;

export function buildSqliteMemoryDdl(tableInput = "semantic_memory"): string {
  const table = validateIdentifier(tableInput, "table");
  const t = quoteIdentifier(table);
  return `${buildSqliteNoteTableDdl(t)}
-- The index holds pre-analyzed fields (lexical.ts); the shared scorer reads them from the row (scoring.ts).
${buildSqliteLexicalDdl(table)}
CREATE TABLE memory_state (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, kind, id)
);
${buildSqliteAssociationDdl(table)}
CREATE TABLE memory_config (id INTEGER PRIMARY KEY CHECK (id = 1), dimensions INTEGER, association_version INTEGER, lexical_version INTEGER, reclaimable INTEGER NOT NULL DEFAULT 0, erase INTEGER NOT NULL DEFAULT 0, erase_mark INTEGER NOT NULL DEFAULT 0);
CREATE TABLE memory_scope_counter (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, name)
);
PRAGMA application_id = ${SQLITE_MEMORY_APPLICATION_ID};
PRAGMA user_version = ${SQLITE_MEMORY_SCHEMA_VERSION};
`;
}
