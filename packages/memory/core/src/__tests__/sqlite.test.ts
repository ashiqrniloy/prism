import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMemoryConformance } from "../../../system/src/ltm/conformance.js";
import { analyzeLexical, createHashEmbedder, MemoryValidationError, queryLexical } from "../index.js";
import { createSqliteMemoryStores } from "../sqlite/index.js";
import type { MemoryVectorRecord } from "../types.js";
import { downgradeToV7 } from "./sqlite-v7.js";

const dirs: string[] = [];
const opened: { close(): void }[] = [];
function path() {
  const dir = mkdtempSync(join(tmpdir(), "prism-memory-"));
  dirs.push(dir);
  return join(dir, "memory.sqlite");
}
async function open(file = path(), dimensions?: number) {
  const stores = await createSqliteMemoryStores({ path: file, dimensions });
  opened.push(stores);
  return stores;
}
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
const record = (id: string, text = "coffee", embedding = [1, 0]) => ({
  ...scope,
  id,
  text,
  embedding,
  sequence: 1,
  createdAt: "2026-10-19T00:00:00Z",
});

test("sqlite_store_passes_memory_conformance", async () => {
  const stores = await open();
  await runMemoryConformance(() => ({ ...stores, embedder: createHashEmbedder({ dimensions: 64 }) }));
});
test("sqlite_store_survives_reopen", async () => {
  const file = path();
  const first = await open(file, 2);
  await first.vectorStore.upsert([{ ...record("one"), generation: 1n, metadata: { generation: { bigint: "12" } } }]);
  await first.vectorStore.invalidate(scope, [{ id: "blocked", reason: "legal_hold", at: "2026-10-19T00:00:00Z" }]);
  await first.vectorStore.setSourceAccess(scope, [{ sourceId: "source", principalIds: ["p"], accessVersion: 1 }]);
  await first.vectorStore.setShareGrant(scope, { tenantId: "t", parentThreadId: "a", childThreadId: "b", sourceIds: ["one"] });
  await first.vectorStore.setCurrentGeneration(scope, 9007199254740993n);
  first.close();
  const second = await open(file, 2);
  expect((await second.vectorStore.getByThread(scope))[0]?.text).toBe("coffee");
  expect((await second.vectorStore.getByThread(scope))[0]?.generation).toBe(1n);
  expect((await second.vectorStore.getByThread(scope))[0]?.metadata).toEqual({ generation: { bigint: "12" } });
  expect((await second.vectorStore.listInvalidated(scope))[0]?.hold).toBe(true);
  expect(await second.vectorStore.checkSourceAccess(scope, "source", { tenantId: "t", principalId: "p" })).toBe(true);
  expect((await second.vectorStore.getShareGrant(scope, "b"))?.sourceIds).toEqual(["one"]);
  expect(await second.vectorStore.getCurrentGeneration(scope)).toBe(9007199254740993n);
});
test("sqlite_lexical_query_ranks_bm25_and_updates_index", async () => {
  const { vectorStore: v } = await open();
  await v.upsert([record("short", "coffee"), record("long", "coffee tea water milk juice bread fruit")]);
  expect((await queryLexical(v, { ...scope, terms: [...analyzeLexical("coffee")], topK: 2 })).map((x) => x.id)).toEqual(["short", "long"]);
  await v.upsert([record("short", "almonds")]);
  expect((await queryLexical(v, { ...scope, terms: [...analyzeLexical('coffee " OR *')], topK: 2 })).map((x) => x.id)).toEqual(["long"]);
  await v.delete({ ...scope, ids: ["long"] });
  expect(await queryLexical(v, { ...scope, terms: [...analyzeLexical("coffee")], topK: 2 })).toEqual([]);
});
test("sqlite_generation_fallback_cache_invalidates_on_write", async () => {
  const { vectorStore: v } = await open(undefined, 2);
  await v.upsert([record("old", "old", [1, 0]), { ...record("new", "new", [1, 0]), generation: 2n }]);
  expect(await v.getCurrentGeneration(scope)).toBe(2n);
  await v.upsert([{ ...record("newer", "newer", [1, 0]), generation: 3n }]);
  expect(await v.getCurrentGeneration(scope)).toBe(3n);
  await v.delete({ ...scope, ids: ["newer"] });
  expect(await v.getCurrentGeneration(scope)).toBe(2n);
  await v.setCurrentGeneration(scope, 9007199254740993n);
  expect(await v.getCurrentGeneration(scope)).toBe(9007199254740993n);
});

test("sqlite_isolates_scope_and_filters_before_ranking", async () => {
  const { vectorStore: v } = await open();
  await v.upsert([
    record("hidden"),
    { ...record("derived"), metadata: { _lineage: { v: 1, sourceIds: ["hidden"] } } },
    { ...record("allowed"), metadata: { _rag: { sourceId: "s" } } },
    { ...record("foreign"), resourceId: "other" },
  ]);
  await v.invalidate(scope, [{ id: "hidden", reason: "revoked", at: "2026-10-19T00:00:00Z" }]);
  await v.setSourceAccess(scope, [{ sourceId: "s", principalIds: ["p"], accessVersion: 1 }]);
  const authorization = { tenantId: "t", principalId: "p", accessVersion: 1 };
  expect((await v.query({ ...scope, embedding: [1, 0], topK: 1, authorization })).map((x) => x.id)).toEqual(["allowed"]);
  expect((await queryLexical(v, { ...scope, terms: [...analyzeLexical("coffee")], topK: 1, authorization })).map((x) => x.id)).toEqual([
    "allowed",
  ]);
  expect(await v.query({ ...scope, embedding: [1, 0], topK: 5, ids: [] })).toEqual([]);
});
test("sqlite_batches_roll_back_atomically", async () => {
  const a = await open(path(), 2);
  await expect(a.vectorStore.upsert([record("valid"), record("invalid", "x", [1])])).rejects.toBeInstanceOf(MemoryValidationError);
  expect(await a.vectorStore.countByThread(scope)).toBe(0);
});
test("sqlite_legacy_working_memory_table_is_left_in_place_and_unread", async () => {
  // Plan 216 Task 7: working memory left long-term memory. A file written before keeps its table (no migration);
  // nothing reads it, so the store still opens and a fresh file no longer creates it.
  const file = path();
  const fresh = await open(file, 2);
  fresh.close();
  const db = new Database(file);
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'working_memory'").all()).toEqual([]);
  db.exec("CREATE TABLE working_memory (tenant_id TEXT, resource_id TEXT, thread_id TEXT, record TEXT)");
  db.query("INSERT INTO working_memory VALUES ('t', 'r', 'a', '{}')").run();
  db.close();
  const reopened = await open(file, 2);
  await reopened.vectorStore.upsert([record("after")]);
  expect(await reopened.vectorStore.countByThread(scope)).toBe(1);
  reopened.close();
});
test("sqlite_store_rejects_corrupt_and_unknown_file", async () => {
  const corrupt = path();
  writeFileSync(corrupt, "not sqlite");
  await expect(open(corrupt)).rejects.toBeInstanceOf(MemoryValidationError);
  const unknown = path();
  const db = new Database(unknown);
  db.exec("CREATE TABLE unrelated (id TEXT)");
  db.close();
  await expect(open(unknown)).rejects.toBeInstanceOf(MemoryValidationError);
});
test("sqlite_file_mode_is_0600", async () => {
  const file = path();
  await open(file);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
test("memory_core_root_does_not_load_bun_sqlite", () => {
  const probe = spawnSync(
    "bun",
    [
      "-e",
      `const { mock } = await import('bun:test'); mock.module('bun:sqlite', () => { throw new Error('sqlite loaded'); }); await import('@arnilo/prism-memory-system/core');`,
    ],
    { timeout: 10000 },
  );
  expect(probe.status).toBe(0);
});

test("sqlite_pagination_generations_holds_and_aborts", async () => {
  const { vectorStore: v } = await open();
  await v.upsert([record("legacy"), { ...record("old"), generation: 1n }, { ...record("new"), generation: 2n }]);
  expect((await v.query({ ...scope, embedding: [1, 0], topK: 5 })).map((x) => x.id).sort()).toEqual(["legacy", "new"]);
  await v.setCurrentGeneration(scope, 1n);
  expect((await queryLexical(v, { ...scope, terms: [...analyzeLexical("coffee")], topK: 5 })).map((x) => x.id).sort()).toEqual([
    "legacy",
    "old",
  ]);
  const first = await v.listByThread({ ...scope, limit: 1 });
  const second = await v.listByThread({ ...scope, limit: 1, cursor: first.nextCursor });
  expect(first.records[0]?.id).not.toBe(second.records[0]?.id);
  await v.invalidate(scope, [{ id: "legacy", reason: "legal_hold", at: "2026-10-19T00:00:00Z" }]);
  await v.invalidate(scope, [{ id: "legacy", reason: "corrected", at: "2026-10-19T00:00:00Z" }]);
  await v.clearInvalidation(scope, ["legacy"]);
  expect((await v.listInvalidated(scope))[0]?.hold).toBe(true);
  await v.setShareGrant(scope, { tenantId: "t", parentThreadId: "a", childThreadId: "child", sourceIds: ["legacy"] });
  expect((await v.getShareGrant(scope, "child"))?.sourceIds).toEqual(["legacy"]);
  expect(await v.getShareGrant({ ...scope, resourceId: "other" }, "child")).toBeUndefined();
  const controller = new AbortController();
  controller.abort();
  await expect(v.upsert([record("aborted")], { signal: controller.signal })).rejects.toThrow(/aborted/i);
  expect(await v.countByThread(scope)).toBe(3);
});
test("sqlite_dimensions_and_identifiers_fail_closed", async () => {
  const { buildSqliteMemoryDdl } = await import("../sqlite/ddl.js");
  expect(() => buildSqliteMemoryDdl("notes; DROP TABLE notes")).toThrow(MemoryValidationError);
  const file = path();
  const first = await open(file, 2);
  first.close();
  await expect(open(file, 3)).rejects.toBeInstanceOf(MemoryValidationError);
  await expect(open(path(), 0)).rejects.toBeInstanceOf(MemoryValidationError);
});

test("sqlite_reports_acl_denials", async () => {
  const { vectorStore: v } = await open();
  await v.upsert([{ ...record("note"), metadata: { _rag: { sourceId: "source" } } }]);
  await v.setSourceAccess(scope, [{ sourceId: "source", principalIds: ["p"], accessVersion: 1 }]);
  const denials: unknown[] = [];
  expect(
    await queryLexical(v, {
      ...scope,
      terms: [...analyzeLexical("coffee")],
      topK: 1,
      authorization: { tenantId: "t", principalId: "p", accessVersion: 2 },
      onDeniedSources: (items) => denials.push(items),
    }),
  ).toEqual([]);
  expect(denials).toEqual([[{ sourceId: "source", reason: "version_mismatch" }]]);
  await v.setSourceAccess(scope, [{ sourceId: "source", accessVersion: 2 }]);
  expect(await v.checkSourceAccess(scope, "source", { tenantId: "t", principalId: "p" })).toBe(false);
});

test("sqlite_bm25_weights_keys_above_body", async () => {
  const { vectorStore } = await open();
  await vectorStore.upsert([
    { ...record("body", "rollout notes mention kubernetes once", []), sequence: 1 },
    { ...record("keys", "rollout notes", []), sequence: 2, metadata: { fabric: { v: 1, kind: "fact", keywords: ["kubernetes"] } } },
  ]);
  const hits = await queryLexical(vectorStore, { ...scope, terms: [...analyzeLexical("kubernetes")], topK: 5 });
  expect(hits.map((hit) => hit.id)).toEqual(["keys", "body"]);
  expect(hits.every((hit) => hit.coverage === 1)).toBe(true);
});

test("sqlite_lexical_matches_stemmed_variants", async () => {
  const { vectorStore } = await open();
  await vectorStore.upsert([record("n", "We deployed the servers", [])]);
  const hits = await queryLexical(vectorStore, { ...scope, terms: [...analyzeLexical("deploying a server")], topK: 5 });
  expect(hits.map((hit) => [hit.id, hit.coverage])).toEqual([["n", 1]]);
  expect(await vectorStore.query({ ...scope, embedding: [], topK: 5 })).toEqual([]);
});

test("sqlite_lexical_treats_fts_operators_as_text", async () => {
  const { vectorStore } = await open();
  await vectorStore.upsert([record("n", "near column match", [])]);
  for (const text of ['"near" NEAR(a b) AND OR NOT *', "lex_keys: near", "^near -column"]) {
    const hits = await queryLexical(vectorStore, { ...scope, terms: [...analyzeLexical(text)], topK: 5 });
    expect(hits.map((hit) => hit.id)).toEqual(["n"]);
  }
});

test("sqlite_migrates_v2_index_and_refuses_unknown", async () => {
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert([
    {
      ...record("migrated"),
      metadata: {
        status: "candidate",
        fabric: { v: 1, kind: "fact", key: "routing-policy", uses: [{ s: 7, at: "2026-10-19T00:00:00Z" }] },
      },
      consent: { source: "user", scope: "thread", visible: true },
      importance: 0.25,
    },
  ]);
  first.vectorStore.scopeCounter;
  first.close();
  opened.splice(opened.indexOf(first), 1);

  // Downgrade to the v2 index, keeping the row so the backfill has something to fill.
  const old = new Database(file);
  downgradeToV7(old);
  old.exec(`UPDATE semantic_memory SET lex_keys='';
    DROP TABLE memory_scope_counter;
    ALTER TABLE semantic_memory DROP COLUMN status;
    ALTER TABLE semantic_memory DROP COLUMN storage;
    ALTER TABLE semantic_memory DROP COLUMN last_use_ordinal;
    PRAGMA user_version = 2;`);
  old.close();

  const migrated = await open(file);
  const columns = new Database(file).query("SELECT status, storage, last_use_ordinal FROM semantic_memory").get() as Record<
    string,
    unknown
  >;
  expect(columns).toEqual({ status: "candidate", storage: 0.25, last_use_ordinal: 7 });
  expect((await migrated.vectorStore.scanMetadata({ scope, limit: 5 })).rows.map((row) => row.id)).toEqual(["migrated"]);
  expect(await migrated.vectorStore.scopeCounter.increment({ tenantId: "t", resourceId: "r", name: "sessions" })).toBe(1);
  const version = new Database(file).query("PRAGMA user_version").get() as { user_version: number };
  expect(version.user_version).toBe(8);
  expect(
    (await queryLexical(migrated.vectorStore, { ...scope, terms: [...analyzeLexical("routing-policy")], topK: 5 })).map((hit) => hit.id),
  ).toEqual(["migrated"]);

  migrated.close();
  opened.splice(opened.indexOf(migrated), 1);
  const unknown = new Database(file);
  unknown.exec("PRAGMA user_version = 9");
  unknown.close();
  await expect(open(file)).rejects.toBeInstanceOf(MemoryValidationError);
});

test("sqlite_reanalyzes_fields_another_analyzer_version_wrote", async () => {
  // Plan 221 Task 7 follow-up: a v6 store holds fields from the analyzer that kept a final "e" ("generated" was
  // `generat`, "generate" stayed `generate`). Opened on v7, every row is analyzed again, so both forms meet.
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert([record("old", "generate the release notes")]);
  first.close();
  opened.splice(opened.indexOf(first), 1);
  const old = new Database(file);
  downgradeToV7(old);
  old.exec(`UPDATE semantic_memory SET lex_text='generate release notes';
    ALTER TABLE memory_config DROP COLUMN lexical_version;
    PRAGMA user_version = 6;`);
  old.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('rebuild')");
  old.close();

  const migrated = await open(file);
  const db = new Database(file);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(8);
  expect(db.query("SELECT lexical_version FROM memory_config").get()).toEqual({ lexical_version: 2 });
  expect(db.query("SELECT lex_text FROM semantic_memory").get()).toEqual({
    lex_text: [...analyzeLexical("generate the release notes")].join(" "),
  });
  db.close();
  for (const query of ["generated", "generating", "generate"])
    expect(
      (await queryLexical(migrated.vectorStore, { ...scope, terms: [...analyzeLexical(query)], topK: 5 })).map((hit) => hit.id),
    ).toEqual(["old"]);
});

test("sqlite_refuses_v1_schema", async () => {
  const file = path();
  const first = await open(file);
  first.close();
  opened.splice(opened.indexOf(first), 1);
  const db = new Database(file);
  db.exec("PRAGMA user_version = 1");
  db.close();
  await expect(open(file)).rejects.toBeInstanceOf(MemoryValidationError);
});

/** Notes with a hole in the row ids, a retired one, an invalidated one and cues, as a used store has. */
const usedNotes = (): MemoryVectorRecord[] =>
  Array.from({ length: 12 }, (_, i) => ({
    ...record(`n${i}`, `note ${i} about ${i % 2 ? "harbour" : "glacier"} number word${i}`, []),
    sequence: i,
    importance: i / 20,
    metadata: {
      status: i === 3 ? "retired" : "verified",
      fabric: {
        v: 1,
        kind: i % 3 ? "fact" : "exchange",
        session: "s1",
        tRef: `2026-10-${10 + i}`,
        keywords: [`key${i}`],
        uses: [{ s: i }],
        sourceEntryIds: [`entry-${i}`, "entry-shared"],
        cues: { entities: ["Pier Office", `person ${i % 3}`] },
      },
      // Most notes repeat their source ids here; one names others, one names none and one is not in the usual order.
      generated: {
        by: "host",
        ...(i === 4 ? {} : { sourceEntryIds: [`entry-${i}`, i === 6 ? "entry-other" : "entry-shared"] }),
        ...(i === 8 ? { at: "2026-10-19T00:00:00Z" } : {}),
      },
    },
    consent: { source: "user", scope: "thread", visible: true },
  }));

/** Everything a caller can read of the scope, with the lifecycle columns behind the scan. */
async function readAll(stores: Awaited<ReturnType<typeof open>>, file: string) {
  const v = stores.vectorStore;
  const terms = ["harbour", "glacier", "word7", "key4", "note"].map((text) => [...analyzeLexical(text)]);
  const db = new Database(file, { readonly: true });
  const columns = db
    .query("SELECT id, record, lex_text, lex_keys, lex_cues, status, storage, last_use_ordinal FROM semantic_memory ORDER BY id")
    .all();
  db.close();
  return {
    columns,
    records: await v.getByThread(scope),
    byId: await v.getByIds(scope, ["n2", "n7"]),
    page: await v.listByThread({ ...scope, limit: 4 }),
    scan: await v.scanMetadata({ scope, limit: 50 }),
    session: await v.listBySession(scope, "s1"),
    kinds: await v.countByKind(scope),
    tags: await v.topTags(scope),
    invalidated: await v.listInvalidated(scope),
    changes: await v.scopeCounter.get({ tenantId: "t", resourceId: "r", name: "changes" }),
    stats: await v.lexicalStats(scope, terms.flat()),
    edges: await v.associations({ ...scope, nodes: ["n:n4", "n:n7"], perNode: 5 }),
    hits: await Promise.all(terms.map((query) => queryLexical(v, { ...scope, terms: query, topK: 20 }))),
  };
}

async function fillUsedStore(file: string) {
  const stores = await open(file);
  await stores.vectorStore.upsert(usedNotes());
  await stores.vectorStore.delete({ ...scope, ids: ["n0", "n5"] });
  await stores.vectorStore.invalidate(scope, [{ id: "n9", reason: "revoked", at: "2026-10-19T00:00:00Z" }]);
  return stores;
}
const close = (stores: { close(): void }) => {
  stores.close();
  opened.splice(opened.indexOf(stores), 1);
};
const noteColumns = (file: string) => {
  const db = new Database(file, { readonly: true });
  const names = db
    .query<{ name: string }, []>("PRAGMA table_info(semantic_memory)")
    .all()
    .map((column) => column.name);
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  db.close();
  return { names, version };
};

test("v7_file_migrates_to_v8_and_answers_the_same", async () => {
  const file = path();
  const first = await fillUsedStore(file);
  const before = await readAll(first, file);
  expect(before.hits.map((hits) => hits.length)).toEqual([4, 5, 1, 1, 9]);
  close(first);
  const old = new Database(file);
  downgradeToV7(old);
  old.close();
  expect(noteColumns(file)).toMatchObject({ version: 7, names: expect.arrayContaining(["text"]) });

  const migrated = await open(file);
  expect(noteColumns(file).version).toBe(8);
  expect(noteColumns(file).names).not.toContain("text");
  expect(noteColumns(file).names[0]).toBe("row_key");
  expect(await readAll(migrated, file)).toEqual(before);
  // The migrated file has the schema of a new one: a write, an edit and a delete reach the index.
  await migrated.vectorStore.upsert([record("late", "saffron", []), { ...record("n1", "saffron too", []), sequence: 1 }]);
  await migrated.vectorStore.delete({ ...scope, ids: ["n7"] });
  const found = async (text: string) =>
    (await queryLexical(migrated.vectorStore, { ...scope, terms: [...analyzeLexical(text)], topK: 20 })).map((hit) => hit.id).sort();
  expect(await found("saffron")).toEqual(["late", "n1"]);
  expect(await found("word7")).toEqual([]);
  close(migrated);
  close(await open(file));
});

test("a_v7_record_without_an_embedding_migrates", async () => {
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert([record("bare", "saffron", []), record("kept", "saffron", [])]);
  close(first);
  const old = new Database(file);
  downgradeToV7(old);
  old.exec("UPDATE semantic_memory SET record=json_remove(record,'$.embedding') WHERE id='bare'");
  old.close();
  const migrated = await open(file);
  const read = async () => (await migrated.vectorStore.getByThread(scope)).map((row) => [row.id, row.text, row.embedding]).sort();
  const expected = [
    ["bare", "saffron", undefined],
    ["kept", "saffron", []],
  ];
  expect(await read()).toEqual(expected as never);
  await migrated.vectorStore.compact(scope);
  expect(await read()).toEqual(expected as never);
});

test("migration_gives_back_the_pages_the_text_copy_held", async () => {
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert(Array.from({ length: 60 }, (_, i) => record(`n${i}`, `${i} ${"filler ".repeat(500)}`, [])));
  close(first);
  const old = new Database(file);
  downgradeToV7(old);
  old.exec("VACUUM");
  old.close();
  const before = statSync(file).size;
  await open(file);
  expect(statSync(file).size).toBeLessThan(before * 0.8);
});

test("interrupted_v8_migration_leaves_v7_readable", async () => {
  const file = path();
  const first = await open(file, 2);
  await first.vectorStore.upsert([record("kept", "saffron")]);
  close(first);
  const old = new Database(file);
  downgradeToV7(old);
  old.close();
  const copy = path();
  copyFileSync(file, copy);
  // The dimensions check runs after the rebuild in the same transaction, so its failure stops a half-done open.
  await expect(open(file, 3)).rejects.toBeInstanceOf(MemoryValidationError);
  const dump = (at: string) => {
    const db = new Database(at, { readonly: true });
    const out = {
      version: db.query("PRAGMA user_version").get(),
      schema: db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
      rows: db.query("SELECT rowid, * FROM semantic_memory").all(),
      hits: db.query("SELECT rowid FROM semantic_memory_fts WHERE semantic_memory_fts MATCH '\"saffron\"'").all(),
    };
    db.close();
    return out;
  };
  expect(dump(file)).toEqual(dump(copy));
  expect(dump(file)).toMatchObject({ version: { user_version: 7 }, rows: [{ id: "kept", text: "saffron" }], hits: [{ rowid: 1 }] });
  const retried = await open(file, 2);
  expect((await retried.vectorStore.getByThread(scope)).map((row) => row.text)).toEqual(["saffron"]);
});

/** A store most of whose pages a delete freed. */
async function sparseStore(file: string) {
  const stores = await open(file);
  const notes = Array.from({ length: 200 }, (_, i) => record(`n${i}`, `word${i} ${"filler ".repeat(200)}`, []));
  await stores.vectorStore.upsert(notes);
  await stores.vectorStore.delete({ ...scope, ids: notes.filter((_, i) => i % 10 !== 7).map((note) => note.id) });
  return stores;
}

test("search_matches_the_right_note_after_reclaim", async () => {
  const file = path();
  const { vectorStore: v } = await sparseStore(file);
  const found = async (text: string) =>
    (await queryLexical(v, { ...scope, terms: [...analyzeLexical(text)], topK: 20 })).map((hit) => hit.id);
  expect((await v.reclaimSpace()).freedBytes).toBeGreaterThan(0);
  for (let i = 7; i < 200; i += 10) expect(await found(`word${i}`)).toEqual([`n${i}`]);
  await v.upsert([record("late", "saffron", [])]);
  await v.delete({ ...scope, ids: ["n17"] });
  expect(await found("saffron")).toEqual(["late"]);
  expect(await found("word17")).toEqual([]);
  // The index and the edges point at a declared key, which VACUUM keeps; it may renumber an implicit row id.
  const db = new Database(file, { readonly: true });
  expect(db.query("SELECT pk FROM pragma_table_info('semantic_memory') WHERE name='row_key' AND type='INTEGER'").get()).toEqual({ pk: 1 });
  db.close();
});

test("reclaim_returns_pages_to_the_file", async () => {
  const file = path();
  const { vectorStore: v } = await sparseStore(file);
  const before = statSync(file).size;
  const { freedBytes } = await v.reclaimSpace();
  expect(freedBytes).toBeGreaterThan(before / 2);
  expect(statSync(file).size).toBe(before - freedBytes);
  // Nothing left to give back, and fewer than a fifth of the pages free: the file is not rewritten.
  const { mtimeNs } = statSync(file, { bigint: true });
  expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
  await v.delete({ ...scope, ids: ["n7"] });
  const after = statSync(file, { bigint: true });
  expect(after.mtimeNs).not.toBe(mtimeNs);
  expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(after.mtimeNs);
});

test("reclaim_on_a_busy_file_frees_nothing_and_does_not_fail", async () => {
  const file = path();
  const { vectorStore: v } = await sparseStore(file);
  const before = statSync(file).size;
  for (const hold of ["BEGIN; SELECT count(*) FROM semantic_memory", "BEGIN IMMEDIATE", "BEGIN EXCLUSIVE"]) {
    const other = new Database(file);
    other.exec(hold);
    const started = performance.now();
    expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
    // It does not sit out the 5 s busy timeout, which would block every other caller of the process.
    expect(performance.now() - started).toBeLessThan(2_000);
    other.exec("ROLLBACK");
    other.close();
  }
  expect(statSync(file).size).toBe(before);
  expect((await v.reclaimSpace()).freedBytes).toBeGreaterThan(0);
  const controller = new AbortController();
  controller.abort();
  await expect(v.reclaimSpace({ signal: controller.signal })).rejects.toThrow(/aborted/i);
});

test("reclaim_drops_the_terms_of_deleted_notes_from_the_index", async () => {
  const file = path();
  const { vectorStore: v } = await sparseStore(file);
  expect((await v.reclaimSpace()).freedBytes).toBeGreaterThan(0);
  // The same notes in a file that never held the others: the deleted ones take no room, give or take page packing.
  const fresh = path();
  const kept = await open(fresh);
  await kept.vectorStore.upsert(await v.getByThread(scope));
  expect(statSync(file).size).toBeLessThanOrEqual(statSync(fresh).size + 2 * 4096);
  const db = new Database(file);
  db.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts, rank) VALUES ('integrity-check', 1)");
  db.close();
});

test("reclaim_shrinks_a_file_in_wal_mode", async () => {
  const file = path();
  const setup = await open(file);
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
  close(setup);
  const { vectorStore: v } = await sparseStore(file);
  const onDisk = () => statSync(file).size + statSync(`${file}-wal`).size;
  const before = onDisk();
  expect((await v.reclaimSpace()).freedBytes).toBeGreaterThan(0);
  expect(statSync(`${file}-wal`).size).toBe(0);
  expect(onDisk()).toBeLessThan(before / 2);
});
