import type { Database } from "bun:sqlite";

/**
 * Turns a current SQLite memory file into the one schema v7 wrote (plan 223.1 Task 3): its DDL verbatim, the note text
 * in a column of its own beside the record, and the full-text index on the implicit row id. A test that needs an older
 * file goes on from here. Kept apart from `ddl.ts`, which must not change what an old file looked like.
 */
export function downgradeToV7(db: Database): void {
  db.exec(`
DROP TABLE semantic_memory_fts;
DROP INDEX semantic_memory_session;
ALTER TABLE semantic_memory RENAME TO current_notes;
CREATE TABLE "semantic_memory" (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  id TEXT NOT NULL, text TEXT NOT NULL, record TEXT NOT NULL,
  lex_text TEXT NOT NULL DEFAULT '', lex_keys TEXT NOT NULL DEFAULT '', lex_cues TEXT NOT NULL DEFAULT '',
  status TEXT, storage REAL, last_use_ordinal INTEGER,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id)
);
ALTER TABLE semantic_memory_assoc RENAME TO current_edges;
DROP INDEX semantic_memory_assoc_node;
CREATE TABLE "semantic_memory_assoc" (
  tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, thread_id TEXT NOT NULL, id TEXT NOT NULL, node TEXT NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, thread_id, id, node)
) WITHOUT ROWID;
CREATE INDEX "semantic_memory_assoc_node" ON "semantic_memory_assoc"(tenant_id, resource_id, thread_id, node);
INSERT INTO semantic_memory_assoc
  SELECT m.tenant_id, m.resource_id, m.thread_id, m.id, d.name
  FROM current_edges a JOIN current_notes m ON m.row_key=a.k JOIN semantic_memory_node d ON d.n=a.n;
DROP TABLE current_edges;
DROP TABLE semantic_memory_node;`);
  const insert = db.query(
    "INSERT INTO semantic_memory (rowid, tenant_id, resource_id, thread_id, id, text, record, lex_text, lex_keys, lex_cues, status, storage, last_use_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const row of db.query<Record<string, string & number>, []>("SELECT * FROM current_notes ORDER BY row_key").all()) {
    if (row.packed !== null) throw new Error("downgradeToV7 takes plain notes only");
    // v7 kept the whole record: the id and scope first, an embedding always, the source ids in both places.
    const { text, ...rest } = JSON.parse(row.record!);
    const { fabric, generated } = rest.metadata ?? {};
    if (row.elided! & 2) generated.sourceEntryIds = fabric.sourceEntryIds;
    const own = { id: row.id, tenantId: row.tenant_id, resourceId: row.resource_id, threadId: row.thread_id };
    const record = JSON.stringify({ ...own, text, ...(row.elided! & 1 ? { embedding: [] } : {}), ...rest });
    insert.run(
      ...[row.row_key, row.tenant_id, row.resource_id, row.thread_id, row.id, text, record].map((value) => value!),
      ...[row.lex_text, row.lex_keys, row.lex_cues, row.status, row.storage, row.last_use_ordinal].map((value) => value!),
    );
  }
  db.exec(`
DROP TABLE current_notes;
CREATE INDEX semantic_memory_session ON semantic_memory(tenant_id,resource_id,thread_id,json_extract(record,'$.metadata.fabric.session'),json_extract(record,'$.metadata.fabric.tRef'),id);
CREATE VIRTUAL TABLE "semantic_memory_fts" USING fts5(lex_text, lex_keys, lex_cues, content='semantic_memory', content_rowid='rowid', tokenize='ascii');
CREATE TRIGGER "semantic_memory_insert" AFTER INSERT ON "semantic_memory" BEGIN
  INSERT INTO "semantic_memory_fts"(rowid, lex_text, lex_keys, lex_cues) VALUES (new.rowid, new.lex_text, new.lex_keys, new.lex_cues);
END;
CREATE TRIGGER "semantic_memory_delete" AFTER DELETE ON "semantic_memory" BEGIN
  INSERT INTO "semantic_memory_fts"("semantic_memory_fts", rowid, lex_text, lex_keys, lex_cues) VALUES ('delete', old.rowid, old.lex_text, old.lex_keys, old.lex_cues);
END;
CREATE TRIGGER "semantic_memory_update" AFTER UPDATE ON "semantic_memory" BEGIN
  INSERT INTO "semantic_memory_fts"("semantic_memory_fts", rowid, lex_text, lex_keys, lex_cues) VALUES ('delete', old.rowid, old.lex_text, old.lex_keys, old.lex_cues);
  INSERT INTO "semantic_memory_fts"(rowid, lex_text, lex_keys, lex_cues) VALUES (new.rowid, new.lex_text, new.lex_keys, new.lex_cues);
END;
INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('rebuild');
ALTER TABLE memory_config DROP COLUMN reclaimable;
PRAGMA user_version = 7;`);
}
