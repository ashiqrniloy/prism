/**
 * Packed notes in the SQLite store (plan 223.1 Task 4): `compact` makes a scope's notes smaller and changes no answer,
 * the dictionary never keeps text its note gave up, and damage fails by name.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { createMarkdownMemoryStores } from "../fabric/index.js";
import { analyzeLexical, lexicalFields, MemoryValidationError, queryLexical } from "../index.js";
import { createSqliteMemoryStores, type SqliteMemoryStores } from "../sqlite/index.js";
import { createNoteCodec, DICTIONARY_MAX_NOTES } from "../sqlite/pack.js";
import type { MemoryVectorRecord, VectorStore } from "../types.js";

const dirs: string[] = [];
const opened: { close(): unknown }[] = [];
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function path(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-pack-"));
  dirs.push(dir);
  return join(dir, "memory.sqlite");
}
async function open(file = path()): Promise<SqliteMemoryStores> {
  const stores = await createSqliteMemoryStores({ path: file });
  opened.push(stores);
  return stores;
}

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
const other = { ...scope, threadId: "b" };
const changes = { tenantId: "t", resourceId: "r", name: "changes" as const };
const topics = ["harbour crane", "glacier survey", "billing réseau", "東京の会議", "deploy 🚢 runbook"];

function note(i: number, over: Partial<MemoryVectorRecord> = {}): MemoryVectorRecord {
  return {
    ...scope,
    id: `n${String(i).padStart(3, "0")}`,
    text: `Note ${i} on the ${topics[i % topics.length]}: the owner asked for marker${i}, twice marker${i}.\nSteps ran at ${i}:00 "ok".`,
    embedding: [],
    sequence: 1000 - i,
    createdAt: `2026-10-${10 + (i % 18)}T00:00:00.000Z`,
    ...(i % 4 === 0 ? { importance: i / 100 } : {}),
    ...(i % 7 === 0 ? { generation: 2 } : {}),
    consent: { source: "user", scope: "thread", visible: i !== 11 },
    metadata: {
      status: i % 5 === 3 ? "retired" : i % 5 === 4 ? "candidate" : "verified",
      fabric: {
        v: 1,
        kind: i % 3 === 0 ? "exchange" : i % 3 === 1 ? "fact" : "episode",
        session: `s${i % 2}`,
        tRef: `2026-10-${10 + (i % 18)}`,
        tags: [`tag${i % 4}`],
        keywords: [`key${i}`],
        uses: [{ s: i }],
        links: [{ id: `n${String((i + 1) % 30).padStart(3, "0")}` }],
        sourceEntryIds: [`entry-${i}`, "entry-shared"],
        cues: { entities: [`Person ${i % 3}`], questions: [`who owns marker${i}?`] },
      },
      ...(i === 9 ? { _lineage: { v: 1, sourceIds: ["n004"] } } : {}),
      ...(i === 10 ? { _rag: { sourceId: "doc" } } : {}),
      generated: { by: "host", at: "2026-10-19T00:00:00.000Z", sourceEntryIds: [`entry-${i}`, "entry-shared"] },
    },
    ...over,
  };
}
const notes = (count: number, over: Partial<MemoryVectorRecord> = {}) => Array.from({ length: count }, (_, i) => note(i, over));

/** Every read of the store, as the JSON a caller would see: key order counts too. */
async function answers(v: Required<VectorStore>): Promise<Record<string, string>> {
  const out: Record<string, unknown> = {};
  const pages = async <T>(read: (cursor?: string) => Promise<{ nextCursor?: string } & T>) => {
    const all: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor);
      all.push(page);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return all;
  };
  const words = ["harbour", "glacier", "réseau", "東京", "marker7", "key4", "deploying runbooks", "person 1", "ok", "absent"];
  for (const [name, at] of Object.entries({ scope, other })) {
    out[`${name}.thread`] = await v.getByThread(at);
    out[`${name}.ids`] = await v.getByIds(at, ["n007", "n002", "missing"]);
    for (const order of ["sequence", "createdAt"] as const)
      out[`${name}.pages.${order}`] = await pages((cursor) => v.listByThread({ ...at, limit: 7, order, ...(cursor ? { cursor } : {}) }));
    out[`${name}.count`] = await v.countByThread(at);
    out[`${name}.kinds`] = await v.countByKind(at, { asOf: "2026-12-01T00:00:00.000Z" });
    out[`${name}.tags`] = await v.topTags(at, { asOf: "2026-12-01T00:00:00.000Z" });
    out[`${name}.sessions`] = [await v.listBySession(at, "s0"), await v.listBySession(at, "s1")];
    out[`${name}.generation`] = await v.getCurrentGeneration(at);
    out[`${name}.invalidated`] = await v.listInvalidated(at);
    const nodes = ["e:person 1", "n:n004", "n:entry-3", "n:entry-shared", "e:nobody"];
    out[`${name}.edges`] = [await v.associations({ ...at, nodes, perNode: 3 }), await v.associations({ ...at, nodes, perNode: 100 })];
    for (const text of words) {
      const terms = [...analyzeLexical(text)];
      const denied: unknown[] = [];
      out[`${name}.hits.${text}`] = await queryLexical(v, { ...at, terms, topK: 8 });
      out[`${name}.match.${text}`] = await v.lexicalMatch({ ...at, terms });
      out[`${name}.stats.${text}`] = await v.lexicalStats(at, terms);
      out[`${name}.query.${text}`] = await v.lexicalQuery({
        ...at,
        terms,
        authorization: { tenantId: "t", principalId: "p", accessVersion: 1 },
        onDeniedSources: (items) => denied.push(items),
      });
      out[`${name}.denied.${text}`] = denied;
    }
    out[`${name}.vector`] = await v.query({ ...at, embedding: [1, 0], topK: 5 });
  }
  out.scan = await pages((cursor) => v.scanMetadata({ scope, limit: 6, ...(cursor ? { cursor } : {}) }));
  out.resources = await v.listResources({ tenantId: "t" });
  out.changes = await v.scopeCounter.get(changes);
  out.marks = await v.scopeMarks.get({ ...changes, name: "cursor" });
  return Object.fromEntries(Object.entries(out).map(([key, value]) => [key, JSON.stringify(value)]));
}

/** A used store: two threads, holds, grants, vectors in one thread, a rewritten and a deleted note. */
async function used(file: string): Promise<SqliteMemoryStores> {
  const stores = await open(file);
  const v = stores.vectorStore;
  await v.upsert(notes(30));
  await v.upsert(notes(12, other).map((record, i) => ({ ...record, embedding: [i, 1], text: `${record.text} In the other thread.` })));
  await v.delete({ ...scope, ids: ["n005"] });
  await v.upsert([note(6, { text: "rewritten marker6 about the glacier" })]);
  await v.invalidate(scope, [{ id: "n004", reason: "revoked", at: "2026-10-19T00:00:00Z" }]);
  await v.setSourceAccess(scope, [{ sourceId: "doc", principalIds: ["p"], accessVersion: 1 }]);
  await v.scopeMarks.set({ ...changes, name: "cursor" }, { at: 1 });
  return stores;
}
const raw = <T>(file: string, sql: string): T[] => {
  const db = new Database(file, { readonly: true });
  try {
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
};
const packedIds = (file: string, thread = "a") =>
  raw<{ id: string }>(file, `SELECT id FROM semantic_memory WHERE packed IS NOT NULL AND thread_id='${thread}' ORDER BY id`).map(
    (row) => row.id,
  );
const dictionaries = (file: string) =>
  raw<{ thread_id: string; id: string; value: Uint8Array }>(
    file,
    "SELECT thread_id, id, value FROM memory_state WHERE kind='dictionary'",
  ).map((row) => ({ thread: row.thread_id, id: row.id, text: inflateRawSync(Buffer.from(row.value).subarray(4)).toString() }));

test("packed_store_answers_like_a_plain_one", async () => {
  const file = path();
  (await used(file)).close();
  const copy = path();
  copyFileSync(file, copy);
  const plain = (await open(file)).vectorStore;
  const packed = (await open(copy)).vectorStore;
  const before = await answers(plain);
  // The two answer alike before anything is packed, so a difference below is the packing's.
  expect(await answers(packed)).toEqual(before);
  const result = await packed.compact({ tenantId: "t", resourceId: "r" });
  expect(result.packed).toBe(29 + 12);
  expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
  expect(packedIds(copy)).toHaveLength(29);
  expect(await answers(packed)).toEqual(before);
  await packed.reclaimSpace();
  expect(await answers(packed)).toEqual(before);
  // Every write, on both: metadata only, new text, a new note, deletes, holds, a generation, the derived index again.
  const writes = async (v: Required<VectorStore>) => {
    const [seven] = await v.getByIds(scope, ["n007"]);
    await v.upsert([{ ...seven!, lastAccessedAt: "2026-11-01T00:00:00.000Z", importance: 0.9 }]);
    await v.upsert([note(8, { text: "marker8 was corrected near the harbour" }), note(40), note(3, { ...other, embedding: [2, 2] })]);
    const deleted = [await v.delete({ ...scope, ids: ["n001", "n029", "missing"] }), await v.delete({ ...other, ids: ["n002"] })];
    await v.invalidate(scope, [{ id: "n012", reason: "corrected", at: "2026-10-20T00:00:00Z" }]);
    await v.clearInvalidation(scope, ["n004"]);
    await v.setCurrentGeneration(scope, 2);
    return [...deleted, await v.rebuildAssociations()];
  };
  expect(await writes(packed)).toEqual(await writes(plain));
  const after = await answers(plain);
  expect(await answers(packed)).toEqual(after);
  await packed.compact({ tenantId: "t", resourceId: "r" });
  expect(await answers(packed)).toEqual(after);
  // A process that never saw the plain notes reads the same.
  const reopened = await open(copy);
  expect(await answers(reopened.vectorStore)).toEqual(after);
});

test("writing_a_packed_note_stores_it_plain", async () => {
  const file = path();
  const { vectorStore: v } = await used(file);
  await v.compact(scope);
  const [record] = await v.getByIds(scope, ["n007"]);
  await v.upsert([{ ...record!, importance: 0.5 }]);
  expect(packedIds(file)).toHaveLength(28);
  const row = raw<{ text: string; lex_text: string; dict: number | null }>(
    file,
    "SELECT json_extract(record,'$.text') AS text, lex_text, dict FROM semantic_memory WHERE id='n007' AND thread_id='a'",
  )[0]!;
  expect(row).toEqual({ text: record!.text, lex_text: lexicalFields(record!).body, dict: null });
  expect((await v.compact(scope)).packed).toBe(1);
  expect(await v.getByIds(scope, ["n007"])).toEqual([{ ...record!, importance: 0.5 }]);
});

test("a_second_compact_packs_nothing_and_no_counter_or_sequence_moves", async () => {
  const file = path();
  const { vectorStore: v } = await used(file);
  const before = await v.scopeCounter.get(changes);
  const sequences = (await v.getByThread(scope)).map((record) => [record.id, record.sequence]);
  await v.compact(scope);
  // Only the thread that was asked for.
  expect(packedIds(file, "b")).toEqual([]);
  const { mtimeNs } = statSync(file, { bigint: true });
  const again = await v.compact(scope);
  expect(again.packed).toBe(0);
  expect(again.bytesAfter).toBe(again.bytesBefore);
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(mtimeNs);
  expect(await v.scopeCounter.get(changes)).toBe(before);
  expect((await v.getByThread(scope)).map((record) => [record.id, record.sequence])).toEqual(sequences);
  expect(await v.compact({ ...scope, resourceId: "none" })).toEqual({ packed: 0, bytesBefore: 0, bytesAfter: 0 });
});

test("forgotten_text_is_not_in_the_dictionary", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert([...notes(8), ...notes(4, other)]);
  await v.upsert([note(2, { text: "the password hint is zanzibarquux" }), note(4, { text: "ask about vexilloquint" })]);
  await v.compact({ tenantId: "t", resourceId: "r" });
  const text = (thread = "a") => dictionaries(file).find((entry) => entry.thread === thread)?.text ?? "";
  // The dictionary of one thread never holds another's text.
  expect(text("b")).not.toContain("zanzibarquux");
  expect(text()).toContain("zanzibarquux");
  expect(text()).toContain("vexilloquint");
  // A change that keeps the text keeps the dictionary.
  const id = dictionaries(file).find((entry) => entry.thread === "a")!.id;
  const [record] = await v.getByIds(scope, ["n002"]);
  await v.upsert([{ ...record!, importance: 1 }]);
  expect(dictionaries(file).find((entry) => entry.thread === "a")!.id).toBe(id);
  // Deleted, even while it is plain again; rewritten.
  await v.delete({ ...scope, ids: ["n002"] });
  expect(text()).not.toContain("zanzibarquux");
  expect(text()).toContain("vexilloquint");
  await v.upsert([note(4, { text: "nothing to see" })]);
  expect(text()).not.toContain("vexilloquint");
  expect((await v.getByThread(scope)).map((entry) => entry.text).sort()).toEqual(
    [0, 1, 3, 5, 6, 7]
      .map((i) => note(i).text)
      .concat("nothing to see")
      .sort(),
  );
  // Nor is it anywhere in the file once that is rewritten: the index terms went too.
  const db = new Database(file);
  db.exec("INSERT INTO semantic_memory_fts(semantic_memory_fts) VALUES ('optimize'); VACUUM");
  db.close();
  const bytes = readFileSync(file, "latin1");
  expect(bytes).not.toContain("zanzibarquux");
  expect(bytes).not.toContain("vexilloquint");
  // The last notes take their dictionary with them.
  await v.delete(scope);
  expect(dictionaries(file).map((entry) => entry.thread)).toEqual(["b"]);
});

test("threads_with_the_same_texts_each_drop_a_forgotten_one", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert([...notes(8), ...notes(8, other)]);
  await v.compact({ tenantId: "t", resourceId: "r" });
  // The same content has the same id, in both threads.
  expect(new Set(dictionaries(file).map((entry) => entry.id)).size).toBe(1);
  await v.delete({ tenantId: "t", resourceId: "r", ids: ["n004"] });
  expect(dictionaries(file).map((entry) => entry.text.includes("marker4"))).toEqual([false, false]);
  expect(await v.getByThread(other)).toHaveLength(7);
});

test("another_connection_never_reads_a_note_with_a_wrong_dictionary", async () => {
  const file = path();
  const reader = (await used(file)).vectorStore;
  const writer = (await open(file)).vectorStore;
  await reader.compact(scope);
  // The reader now holds the dictionary the writer is about to replace.
  const texts = new Map((await reader.getByThread(scope)).map((record) => [record.id, record.text]));
  for (const id of ["n028", "n027", "n026"]) {
    await writer.delete({ ...scope, ids: [id] });
    texts.delete(id);
    expect(new Map((await reader.getByThread(scope)).map((record) => [record.id, record.text]))).toEqual(texts);
  }
});

test("corrupt_pack_fails_by_name", async () => {
  const source = path();
  const stores = await open(source);
  await stores.vectorStore.upsert(notes(8));
  await stores.vectorStore.compact(scope);
  const terms = [...analyzeLexical("marker3")];
  const other = deflateRawSync(Buffer.from("some other dictionary ".repeat(20)));
  const blob = raw<{ packed: Uint8Array }>(source, "SELECT packed FROM semantic_memory WHERE id='n003'")[0]!.packed;
  const flipped = Buffer.from(blob);
  flipped[flipped.length - 3]! ^= 0x55;
  const damage: Record<string, [string, (Uint8Array | string)[]]> = {
    flipped: ["UPDATE semantic_memory SET packed=? WHERE id='n003'", [flipped]],
    truncated: ["UPDATE semantic_memory SET packed=? WHERE id='n003'", [blob.slice(0, blob.length - 2)]],
    empty: ["UPDATE semantic_memory SET packed=? WHERE id='n003'", [new Uint8Array()]],
    "wrong checksum": ["UPDATE semantic_memory SET packed=? WHERE id='n003'", [Buffer.concat([Buffer.from([1, 2, 3, 4]), blob.slice(4)])]],
    "not bytes": ["UPDATE semantic_memory SET packed=? WHERE id='n003'", ["junk"]],
    "no dictionary": ["DELETE FROM memory_state WHERE kind='dictionary'", []],
    "another dictionary": ["UPDATE memory_state SET value=? WHERE kind='dictionary'", [Buffer.concat([Buffer.alloc(4), other])]],
    "damaged dictionary": ["UPDATE memory_state SET value=? WHERE kind='dictionary'", [Buffer.from("junk")]],
    "dictionary not named": ["UPDATE semantic_memory SET dict=NULL WHERE id='n003'", []],
  };
  for (const [name, [sql, args]] of Object.entries(damage)) {
    const file = path();
    copyFileSync(source, file);
    const db = new Database(file);
    db.query(sql).run(...args);
    db.close();
    const { vectorStore: v } = await open(file);
    const reads = {
      ids: () => v.getByIds(scope, ["n003"]),
      thread: () => v.getByThread(scope),
      page: () => v.listByThread({ ...scope, limit: 50 }),
      match: () => v.lexicalMatch({ ...scope, terms }),
      query: () => v.lexicalQuery({ ...scope, terms }),
    };
    for (const [read, run] of Object.entries(reads)) {
      const error = await run().then(
        () => undefined,
        (thrown) => thrown,
      );
      expect([name, read, error instanceof MemoryValidationError && error.code]).toEqual([name, read, "packed_text_corrupt"]);
      expect(error.message).toContain("Memory note n00");
      // The error names the note, never what it says.
      expect(error.message).not.toContain("marker");
    }
    // What does not need the text still answers, and the damaged note can be deleted when only it is damaged.
    expect((await v.scanMetadata({ scope, limit: 50 })).rows).toHaveLength(8);
    if (!name.includes("dictionary")) expect(await v.getByIds(scope, ["n004"])).toHaveLength(1);
    // A damaged note never stops the user from forgetting it or another, and is repaired by writing it again.
    expect(await v.delete({ ...scope, ids: ["n004"] })).toBe(1);
    expect(dictionaries(file).some((entry) => entry.text.includes("marker4"))).toBe(false);
    if (!name.includes("dictionary")) await expect(v.getByIds(scope, ["n003"])).rejects.toMatchObject({ code: "packed_text_corrupt" });
    await v.upsert([note(3)]);
    expect((await v.getByIds(scope, ["n003"])).map((record) => record.text)).toEqual([note(3).text]);
    // Nor does it stop the upkeep: the notes that can be read are packed.
    await v.upsert([note(20), note(21)]);
    expect((await v.compact(scope)).packed).toBeGreaterThanOrEqual(2);
    expect(await v.getByIds(scope, ["n003", "n020", "n021"])).toHaveLength(3);
  }
});

test("inflate_is_bounded", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert(notes(4));
  await v.compact(scope);
  const bomb = Buffer.alloc(50_000_000, "a");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(crc32(bomb));
  const db = new Database(file);
  db.query("UPDATE semantic_memory SET dict=NULL, packed=? WHERE id='n001'").run(
    Buffer.concat([head, deflateRawSync(bomb, { level: constants.Z_BEST_COMPRESSION })]),
  );
  db.close();
  await expect(v.getByIds(scope, ["n001"])).rejects.toMatchObject({ code: "packed_text_corrupt" });
  await v.delete({ ...scope, ids: ["n001"] });
  // The longest text a note can have, in the widest characters, does pass.
  const longest = "東".repeat(64_384);
  await v.upsert([note(2, { text: longest })]);
  await v.compact(scope);
  expect(packedIds(file)).toContain("n002");
  expect((await v.getByIds(scope, ["n002"]))[0]!.text === longest).toBe(true);
});

test("a_text_utf8_cannot_carry_stays_plain", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  const text = "half a pair \ud83d and a NUL \u0000 and a mark \ufeff";
  await v.upsert([...notes(4), note(9, { text }), note(10, { text: "\ufeffwhole \u0000 pair 🚢" })]);
  expect((await v.compact(scope)).packed).toBe(5);
  expect(packedIds(file)).not.toContain("n009");
  expect((await v.getByIds(scope, ["n009", "n010"])).map((record) => record.text)).toEqual([text, "\ufeffwhole \u0000 pair 🚢"]);
  expect((await v.compact(scope)).packed).toBe(0);
});

test("another_analyzer_version_reanalyzes_packed_notes", async () => {
  const file = path();
  const first = await used(file);
  await first.vectorStore.compact({ tenantId: "t", resourceId: "r" });
  const before = await answers(first.vectorStore);
  first.close();
  // What an older analyzer left: other terms in the index, other lengths, its version.
  const db = new Database(file);
  db.exec(`DELETE FROM semantic_memory_fts;
    INSERT INTO semantic_memory_fts(rowid, lex_text, lex_keys, lex_cues) SELECT row_key, 'outdated', '', '' FROM semantic_memory;
    UPDATE semantic_memory SET lex_text_n=1, lex_keys_n=0, lex_cues_n=0;
    UPDATE memory_config SET lexical_version=1`);
  db.close();
  const { vectorStore: v } = await open(file);
  expect(await answers(v)).toEqual(before);
  expect(await v.lexicalMatch({ ...scope, terms: ["outdated"] })).toEqual([]);
  expect(packedIds(file)).toHaveLength(29);
});

test("the_file_shrinks_after_a_compact_and_is_rewritten_once", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  const long = (i: number) => note(i, { text: `marker${i} ${topics.join(" ")} step ${i % 7} of the usual release routine `.repeat(12) });
  await v.upsert(Array.from({ length: 300 }, (_, i) => long(i)));
  const before = statSync(file).size;
  const { bytesBefore, bytesAfter } = await v.compact(scope);
  // Packing leaves room inside the pages, not whole pages: by the free pages alone the file would keep its size.
  const free = raw<{ freelist_count: number }>(file, "PRAGMA freelist_count")[0]!.freelist_count;
  expect(free).toBeLessThan(raw<{ page_count: number }>(file, "PRAGMA page_count")[0]!.page_count * 0.2);
  const { freedBytes } = await v.reclaimSpace();
  expect(statSync(file).size).toBe(before - freedBytes);
  expect(freedBytes).toBeGreaterThan((bytesBefore - bytesAfter) * 0.7);
  const { mtimeNs } = statSync(file, { bigint: true });
  expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(mtimeNs);
  // One new note is not worth a rewrite of the file.
  await v.upsert([long(300)]);
  await v.compact(scope);
  expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
});

test("compact_stops_between_batches_and_resumes", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert(notes(700));
  const controller = new AbortController();
  const running = v.compact(scope, { signal: controller.signal });
  controller.abort();
  const { packed } = await running;
  expect(packed).toBeGreaterThan(0);
  expect(packed).toBeLessThan(700);
  expect(packedIds(file)).toHaveLength(packed);
  await expect(v.compact(scope, { signal: controller.signal })).rejects.toThrow(/aborted/i);
  expect((await v.compact(scope)).packed).toBe(700 - packed);
  expect((await v.getByThread(scope)).map((record) => record.text).sort()).toEqual(
    notes(700)
      .map((record) => record.text)
      .sort(),
  );
});

test("a_write_between_two_batches_is_kept", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert(notes(700));
  const running = v.compact(scope);
  // Runs before the second batch: a rewritten dictionary source, a deleted one, and a note still waiting to be packed.
  await v.upsert([note(699, { text: "rewritten while packing" }), note(650, { text: "also rewritten" })]);
  await v.delete({ ...scope, ids: ["n698", "n400"] });
  await running;
  const texts = new Map((await v.getByThread(scope)).map((record) => [record.id, record.text]));
  expect(texts.size).toBe(698);
  expect([texts.get("n699"), texts.get("n650"), texts.get("n010")]).toEqual(["rewritten while packing", "also rewritten", note(10).text]);
  expect(dictionaries(file).some((entry) => entry.text.includes("marker698"))).toBe(false);
});

test("a_note_that_took_a_deleted_notes_number_is_not_packed_with_the_other_thread", async () => {
  // SQLite gives the number of a deleted newest note to the next note, whichever thread that is in.
  const file = path();
  const first = await open(file);
  const v = first.vectorStore;
  const count = 600;
  await v.upsert(notes(count));
  const running = v.compact(scope);
  // Before the second batch: the thread's other notes and its dictionary go, and their numbers go to another thread.
  await v.delete({ ...scope, ids: notes(count).flatMap((record, i) => (i === 0 ? [] : [record.id])) });
  await v.upsert(notes(count, other).map((record) => ({ ...record, text: `${record.text} private to the other thread` })));
  await running;
  expect(packedIds(file, "b")).toEqual([]);
  expect(dictionaries(file).filter((entry) => entry.text.includes("private"))).toEqual([]);
  first.close();
  // A process with nothing cached reads every note.
  const reopened = (await open(file)).vectorStore;
  expect((await reopened.getByThread(other)).every((record) => record.text.endsWith("private to the other thread"))).toBe(true);
  expect(await reopened.getByThread(other)).toHaveLength(count);
});

test("notes_that_all_say_the_same_get_a_dictionary_each_time", async () => {
  // Two dictionaries of one thread with the same content would have the same id.
  const file = path();
  const { vectorStore: v } = await open(file);
  const total = DICTIONARY_MAX_NOTES + 600;
  const same = (i: number) => ({ ...note(i), id: `n${i}`, text: "the same reminder every morning, nothing else", metadata: {} });
  await v.upsert(Array.from({ length: total }, (_, i) => same(i)));
  expect((await v.compact(scope)).packed).toBe(total);
  expect(new Set(dictionaries(file).map((entry) => entry.id)).size).toBe(2);
  expect(await v.delete({ ...scope, ids: [`n${total - 1}`, `n${DICTIONARY_MAX_NOTES - 1}`] })).toBe(2);
  expect((await v.getByThread(scope)).every((record) => record.text === same(0).text)).toBe(true);
});

test("a_text_longer_than_a_dictionary_is_packed_without_one", async () => {
  // Forgetting a note packs the notes on its dictionary again at once: long texts would make that slow for no gain.
  const file = path();
  const { vectorStore: v } = await open(file);
  const long = (i: number) => note(i, { text: `marker${i} ${topics.join(" ")} `.repeat(400) });
  await v.upsert([...notes(6), ...[6, 7, 8].map(long)]);
  expect((await v.compact(scope)).packed).toBe(9);
  const onDictionary = () =>
    raw<{ id: string }>(file, "SELECT id FROM semantic_memory WHERE dict IS NOT NULL ORDER BY id").map((row) => row.id);
  expect(onDictionary()).toEqual(notes(6).map((record) => record.id));
  // Its text may still be in the dictionary, and leaves it with the note.
  expect(dictionaries(file)[0]!.text).toContain("marker8");
  await v.delete({ ...scope, ids: ["n008"] });
  expect(dictionaries(file).some((entry) => entry.text.includes("marker8"))).toBe(false);
  expect(onDictionary()).toHaveLength(6);
  expect((await v.getByThread(scope)).map((record) => record.text).sort()).toEqual(
    [...notes(6), long(6), long(7)].map((record) => record.text).sort(),
  );
});

test("each_batch_counts_what_it_saved", async () => {
  // A process that dies between two batches must not leave a half-empty file that no later reclaim rewrites.
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert(notes(700));
  const running = v.compact(scope);
  // The first batch is committed; the run is not over.
  const packed = packedIds(file).length;
  const counted = raw<{ reclaimable: number }>(file, "SELECT reclaimable FROM memory_config")[0]!.reclaimable;
  expect(packed).toBeGreaterThan(0);
  expect(packed).toBeLessThan(700);
  expect(counted).toBeGreaterThan(0);
  await running;
});

test("one_dictionary_serves_a_bounded_number_of_notes", () => {
  // Forgetting a note packs every note of its dictionary again in one transaction, so that number has a limit.
  const file = path();
  return open(file).then(async ({ vectorStore: v }) => {
    const total = DICTIONARY_MAX_NOTES + 300;
    await v.upsert(Array.from({ length: total }, (_, i) => ({ ...note(i), id: `n${i}`, metadata: { status: "verified" } })));
    await v.compact(scope);
    const served = raw<{ n: number }>(file, "SELECT COUNT(*) AS n FROM semantic_memory GROUP BY dict");
    expect(served.length).toBe(2);
    expect(Math.max(...served.map((row) => row.n))).toBeLessThanOrEqual(DICTIONARY_MAX_NOTES + 256);
    await v.delete({ ...scope, ids: [`n${total - 1}`, "n4095"] });
    expect(dictionaries(file).some((entry) => entry.text.includes(`marker${total - 1}`))).toBe(false);
    expect((await v.getByThread(scope)).every((record) => record.text === note(Number(record.id.slice(1))).text)).toBe(true);
  });
});

test("recomputed_terms_are_right_after_a_change_by_another_connection", async () => {
  const file = path();
  const a = (await open(file)).vectorStore;
  const b = (await open(file)).vectorStore;
  await a.upsert(notes(6));
  await a.compact(scope);
  const match = async () => (await a.lexicalMatch({ ...scope, terms: ["marker3", "key3", "swapped"] })).map((row) => row.fields);
  expect(await match()).toEqual([lexicalFields(note(3))]);
  // The same text with other keywords, packed again: the remembered fields no longer fit.
  const changed = note(3, { metadata: { fabric: { v: 1, kind: "fact", keywords: ["swapped"] } } });
  await b.upsert([changed]);
  await b.compact(scope);
  expect(packedIds(file)).toContain("n003");
  expect(await match()).toEqual([lexicalFields(changed)]);
});

test("recomputed_terms_are_right_after_only_the_text_changed_by_another_connection", async () => {
  const file = path();
  const a = (await open(file)).vectorStore;
  const b = (await open(file)).vectorStore;
  await a.upsert(notes(6));
  await a.compact(scope);
  const match = async () => (await a.lexicalMatch({ ...scope, terms: ["marker3", "glacier"] })).find((row) => row.id === "n003")?.fields;
  expect(await match()).toEqual(lexicalFields(note(3)));
  // The stored record is the same, byte for byte: only the packed text tells the two apart.
  const changed = note(3, { text: "glacier marker3 changed" });
  await b.upsert([changed]);
  await b.compact(scope);
  expect(packedIds(file)).toContain("n003");
  expect(await match()).toEqual(lexicalFields(changed));
});

test("two_threads_whose_dictionaries_have_one_id_are_kept_apart", async () => {
  // Found by search: the latest texts of these two threads have one CRC-32, which is a dictionary's id.
  const texts = (name: string, i: number) => [
    `the deploy of ${name} runs on tuesday after the smoke tests pass`,
    `owner of ${name} wants a changelog entry for each public change`,
    `ticket ${name} ${((i * 2654435761) >>> 0).toString(36)} was closed by the release team`,
  ];
  const threads = { a: texts("alpha", 126_622), b: texts("beta", 21_671) };
  const file = path();
  const first = await open(file);
  for (const [threadId, own] of Object.entries(threads))
    await first.vectorStore.upsert(own.map((text, i) => note(i, { threadId, text, sequence: i, metadata: {} })));
  expect((await first.vectorStore.compact({ tenantId: "t", resourceId: "r" })).packed).toBe(6);
  const ids = dictionaries(file).map((entry) => entry.id);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  first.close();
  const { vectorStore: v } = await open(file);
  const textsOf = async (at: typeof scope) => (await v.getByThread(at)).map((record) => record.text);
  expect(await textsOf(other)).toEqual(threads.b);
  expect(await textsOf(scope)).toEqual(threads.a);
  // Forgetting builds one of the two again; the other thread's stays.
  await v.delete({ ...other, ids: ["n000"] });
  expect(await textsOf(other)).toEqual(threads.b.slice(1));
  expect(await textsOf(scope)).toEqual(threads.a);
});

test("a_read_sees_one_state_of_a_note_and_its_dictionary", async () => {
  const file = path();
  await (await open(file)).vectorStore.upsert(notes(6));
  await (await open(file)).vectorStore.compact(scope);
  const { vectorStore: v } = await open(file);
  const writer = new Database(file);
  opened.push(writer);
  // Another process takes the dictionary away between the read of the note and the read of its dictionary.
  let interfered: unknown;
  const query = Database.prototype.query;
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (interfered === undefined && this !== writer && sql.includes("SELECT value FROM memory_state") && sql.includes("dictionary")) {
      interfered = "wrote";
      try {
        writer.exec("DELETE FROM memory_state WHERE kind='dictionary'");
      } catch (error) {
        interfered = (error as { code?: string }).code;
      }
    }
    return query.call(this, sql);
  } as typeof query);
  try {
    expect((await v.getByIds(scope, ["n003"]))[0]?.text).toBe(note(3).text);
  } finally {
    spy.mockRestore();
  }
  expect(interfered).toBe("SQLITE_BUSY");
});

test("a_read_that_asks_for_no_text_does_not_fail_on_a_damaged_one", async () => {
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert(notes(6));
  await v.compact(scope);
  const db = new Database(file);
  db.exec("UPDATE semantic_memory SET packed=x'0102030405' WHERE id='n003'");
  db.close();
  await expect(v.getByThread(scope)).rejects.toMatchObject({ code: "packed_text_corrupt" });
  const expected = notes(6)
    .reverse()
    .map((record) => ({ ...record, text: "" }));
  expect(await v.getByThread(scope, { text: false })).toEqual(expected);
  expect((await v.listByThread({ ...scope, limit: 10, text: false })).records).toEqual(expected);
});

test("a_note_missing_from_the_text_index_fails_the_open", async () => {
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert(notes(3));
  first.close();
  const db = new Database(file);
  db.exec("DELETE FROM semantic_memory_fts WHERE rowid=(SELECT row_key FROM semantic_memory WHERE id='n001')");
  db.close();
  await expect(open(file)).rejects.toThrow(/corrupt/);
});

test("a_codec_reads_nothing_it_was_not_given", async () => {
  // The dictionary is looked up in the note's own thread only: a row naming another thread's fails instead of using it.
  const file = path();
  const { vectorStore: v } = await open(file);
  await v.upsert([...notes(6), ...notes(6, other).map((record) => ({ ...record, text: `${record.text} elsewhere` }))]);
  await v.compact({ tenantId: "t", resourceId: "r" });
  const db = new Database(file);
  const row = db.query("SELECT s.* FROM semantic_memory s WHERE id='n001' AND thread_id='a'").get() as Parameters<
    ReturnType<typeof createNoteCodec>["read"]
  >[0];
  expect(createNoteCodec(db).read(row).text).toBe(note(1).text);
  expect(() => createNoteCodec(db).read({ ...row, thread_id: "b" })).toThrow(/dictionary of its packed text is missing/);
  db.close();
});

test("markdown_store_packs_its_index_and_keeps_its_files", async () => {
  const root = mkdtempSync(join(tmpdir(), "prism-pack-md-"));
  dirs.push(root);
  const stores = await createMarkdownMemoryStores({ root });
  opened.push(stores);
  const v = stores.vectorStore;
  await v.upsert(notes(6).map((record, i) => ({ ...record, id: `aaaaaaaaaaa${i}`, metadata: { fabric: { v: 1, kind: "fact" } } })));
  const before = JSON.stringify(await v.getByThread(scope));
  expect((await v.compact(scope)).packed).toBe(6);
  expect(packedIds(join(root, ".index.sqlite"))).toHaveLength(6);
  expect(JSON.stringify(await v.getByThread(scope))).toBe(before);
  expect(await v.reclaimSpace()).toEqual({ freedBytes: expect.any(Number) });
});
