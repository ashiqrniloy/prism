/**
 * Forgotten text leaves the database file (plan 223.1): every test reads the raw bytes of the file and its log, and shows
 * first that it can see the text there.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdsStaleText } from "../sqlite/erase.js";
import { createSqliteMemoryStores, type SqliteMemoryStores } from "../sqlite/index.js";
import type { MemoryVectorRecord } from "../types.js";
import { downgradeToV7 } from "./sqlite-v7.js";

const dirs: string[] = [];
const opened: { close(): unknown }[] = [];
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function path(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-erase-"));
  dirs.push(dir);
  return join(dir, "memory.sqlite");
}
async function open(file: string): Promise<SqliteMemoryStores> {
  const stores = await createSqliteMemoryStores({ path: file });
  opened.push(stores);
  return stores;
}
function connect(file: string): Database {
  const db = new Database(file, { strict: true });
  opened.push(db);
  return db;
}
function wal(file: string): void {
  const db = new Database(file, { strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
}

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
/** The index stores a word without the letters it shares with the one before it, so what is looked for is this end. */
const tail = (i: number) => `${i.toString(36).padStart(3, "0")}row`;
const row = (i: number) => `${"qxzjvkwy"[i % 8]}${"bdfghlmnprst"[i % 12]}${tail(i)}`;
const person = (i: number) => `Zorblat${i}qv`;
const filler = "the owner asked for the harbour crane survey and the build ran green again ";
function note(i: number, over: Partial<MemoryVectorRecord> = {}): MemoryVectorRecord {
  return {
    ...scope,
    id: `n${i}`,
    text: `${row(i)} ${filler.repeat(1 + (i % 9))}${row(i)}`,
    embedding: [],
    sequence: i,
    createdAt: "2026-10-10T00:00:00.000Z",
    metadata: { fabric: { v: 1, kind: "fact", tags: [`tag${row(i)}`], cues: { entities: [person(i)] } } },
    ...over,
  };
}
/** The bytes on disk that belong to the database now. */
function bytes(file: string): Buffer {
  return Buffer.concat([file, `${file}-wal`, `${file}-journal`].filter(existsSync).map((name) => readFileSync(name)));
}
const holds = (file: string, text: string | Uint8Array): boolean => bytes(file).includes(text as string);
const inText = (file: string, i: number): boolean => holds(file, tail(i)) || holds(file, person(i)) || holds(file, person(i).toLowerCase());
function pending(file: string): number {
  const db = new Database(file, { readonly: true, strict: true });
  try {
    return db.query<{ erase: number }, []>("SELECT erase FROM memory_config").get()!.erase;
  } finally {
    db.close();
  }
}

for (const mode of ["delete", "wal"] as const) {
  test(`forgotten_text_leaves_the_file_${mode}`, async () => {
    const file = path();
    (await open(file)).close();
    if (mode === "wal") wal(file);
    const store = await open(file);
    const v = store.vectorStore;
    for (let i = 0; i < 60; i += 1) await v.upsert([note(i)]);
    for (const i of [7, 8, 30]) expect(inText(file, i)).toBe(true);
    expect(await v.delete({ ...scope, ids: ["n7", "n8", "n30"] })).toBe(3);
    for (const i of [7, 8, 30]) expect(inText(file, i)).toBe(false);
    expect(inText(file, 9)).toBe(true);
    expect(pending(file)).toBe(0);
    // By thread, everything.
    await v.delete(scope);
    for (let i = 0; i < 60; i += 1) expect(inText(file, i)).toBe(false);
    store.close();
    for (let i = 0; i < 60; i += 1) expect(inText(file, i)).toBe(false);
  });

  test(`packed_text_and_its_dictionary_leave_the_file_${mode}`, async () => {
    const file = path();
    (await open(file)).close();
    if (mode === "wal") wal(file);
    const v = (await open(file)).vectorStore;
    await v.upsert(Array.from({ length: 40 }, (_, i) => note(i)));
    await v.compact(scope);
    const db = connect(file);
    const packed = Buffer.from(db.query<{ packed: Uint8Array }, []>("SELECT packed FROM semantic_memory WHERE id='n39'").get()!.packed);
    const dictionary = Buffer.from(
      db.query<{ value: Uint8Array }, []>("SELECT value FROM memory_state WHERE kind='dictionary'").get()!.value,
    );
    // The bytes of a note alone, and the head and the tail of the dictionary that holds its text.
    const parts = [packed.subarray(0, 16), packed.subarray(-12), dictionary.subarray(0, 24), dictionary.subarray(-24)];
    for (const part of parts) expect(holds(file, part)).toBe(true);
    await v.delete({ ...scope, ids: ["n39"] });
    for (const part of parts) expect(holds(file, part)).toBe(false);
    expect(inText(file, 39)).toBe(false);
    expect((await v.getByThread(scope)).length).toBe(39);
  });
}

test("no_copy_of_a_forgotten_note_stays_in_a_page_that_was_rebuilt", async () => {
  // Rows of changing size move between pages, and SQLite leaves copies in the unused part of some, `secure_delete` or not.
  const run = async (rewrites: boolean): Promise<{ forgets: number; leaks: number; rewritten: number }> => {
    let seed = 7919;
    const random = (below: number): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % below;
    };
    const real = Database.prototype.exec;
    let rewritten = 0;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
      if (sql === "VACUUM") {
        if (!rewrites) return undefined as never;
        rewritten += 1;
      }
      return real.call(this, sql) as never;
    });
    try {
      const file = path();
      const v = (await open(file)).vectorStore;
      const uses = new Map<number, { s: number; at: string }[]>();
      const text = new Map<number, string>();
      const make = (i: number): MemoryVectorRecord =>
        note(i, {
          id: `n${(i * 7919) % 1000}`,
          text: text.get(i)!,
          metadata: {
            fabric: {
              v: 1,
              kind: "fact",
              uses: uses.get(i)!,
              cues: { entities: Array.from({ length: 12 }, (_, k) => `zorb${tail(i)}${k}`) },
            },
          },
        });
      const live = Array.from({ length: 200 }, (_, i) => i);
      for (const i of live) {
        uses.set(i, []);
        text.set(i, `qx${tail(i)} ${filler.repeat(random(6))}qx${tail(i)}`);
      }
      for (let at = 0; at < live.length; at += 50) await v.upsert(live.slice(at, at + 50).map(make));
      const gone: number[] = [];
      let leaks = 0;
      while (gone.length < 25) {
        for (let k = 0; k < 6; k += 1) {
          const i = live[random(live.length)]!;
          uses.get(i)!.push({ s: k, at: "2026-10-10T00:00" });
          await v.upsert([make(i)]);
        }
        const [i] = live.splice(random(live.length), 1);
        expect(inText(file, i!)).toBe(true);
        await v.delete({ ...scope, ids: [make(i!).id] });
        gone.push(i!);
        const image = bytes(file).toString("latin1");
        if (gone.some((g) => image.includes(tail(g)))) leaks += 1;
      }
      return { forgets: gone.length, leaks, rewritten };
    } finally {
      exec.mockRestore();
    }
  };
  // Without the rewrite the test does see the copies.
  expect((await run(false)).leaks).toBeGreaterThan(0);
  const { forgets, leaks, rewritten } = await run(true);
  expect(leaks).toBe(0);
  // And the rewrite is the exception, not the price of each forget.
  expect(rewritten).toBeGreaterThan(0);
  expect(rewritten).toBeLessThan(forgets / 2);
});

test("stale_text_is_told_from_stale_offsets", () => {
  const page = (kind: number, gap: Buffer): Buffer => {
    const first = Buffer.alloc(4096);
    first.writeUInt16BE(4096, 16);
    const image = Buffer.concat([first, Buffer.alloc(4096)]);
    image[4096] = kind;
    image.writeUInt16BE(4096, 4096 + 5);
    gap.copy(image, 4096 + 300);
    return image;
  };
  expect(holdsStaleText(page(13, Buffer.alloc(0)))).toBe(false);
  expect(holdsStaleText(page(13, Buffer.from([0x0b, 0xf4, 0x0b, 0xb0, 0x05, 0x40])))).toBe(false);
  expect(holdsStaleText(page(13, Buffer.from("harbour")))).toBe(true);
  // An index holds ids, but for the two that hold text; page 2 is one here.
  expect(holdsStaleText(page(10, Buffer.from("e:harbour master")))).toBe(false);
  expect(holdsStaleText(page(10, Buffer.from("e:harbour master")), [2])).toBe(true);
  // An index of three pages: page 3 lists page 2 as a child and page 4 as the last one.
  const parent = Buffer.alloc(4096);
  parent[0] = 2;
  parent.writeUInt16BE(1, 3);
  parent.writeUInt16BE(4000, 5);
  parent.writeUInt32BE(4, 8);
  parent.writeUInt16BE(4000, 12);
  parent.writeUInt32BE(2, 4000);
  const clean = page(10, Buffer.alloc(0));
  const stale = page(10, Buffer.from("e:harbour master"));
  const tree = (first: Buffer, last: Buffer) => Buffer.concat([first, parent, last.subarray(4096)]);
  expect(holdsStaleText(tree(clean, clean), [3])).toBe(false);
  expect(holdsStaleText(tree(stale, clean), [3])).toBe(true);
  expect(holdsStaleText(tree(clean, stale), [3])).toBe(true);
  // A page of a long text's continuation is not a page of rows.
  expect(holdsStaleText(page(0, Buffer.from("harbour")))).toBe(false);
});

test("a_name_an_ordinary_write_replaced_leaves_the_file_at_the_next_upkeep", async () => {
  // Found by a search: with this seed the index of the names is left with a copy, and no page of rows is.
  let seed = 6 * 7919;
  const random = (below: number): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % below;
  };
  let made = 0;
  const people = () =>
    Array.from({ length: 10 + random(20) }, () => `${random(1_000_000).toString(36)}q${(made++).toString(36).padStart(4, "0")}qzx`);
  const entry = (i: number, entities: string[]) => note(i, { text: "x", metadata: { fabric: { v: 1, kind: "fact", cues: { entities } } } });
  const file = path();
  const v = (await open(file)).vectorStore;
  const names = Array.from({ length: 40 }, people);
  await v.upsert(names.map((own, i) => entry(i, own)));
  const old: string[] = [];
  for (let k = 0; k < 9; k += 1) {
    const i = random(40);
    old.push(...names[i]!);
    names[i] = people();
    await v.upsert([entry(i, names[i]!)]);
  }
  // The end of a name, which no index shortens.
  const left = () => old.filter((name) => holds(file, name.slice(-8)));
  expect(left().length).toBeGreaterThan(0);
  await v.reclaimSpace();
  expect(left()).toEqual([]);
  expect(pending(file)).toBe(0);
});

test("a_rewrite_upkeep_could_not_do_stays_due", async () => {
  const file = path();
  const first = await open(file);
  await first.vectorStore.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  await first.vectorStore.upsert([note(1, { text: "newer" })]);
  first.close();
  // A copy in the unused part of a page of rows, as SQLite leaves one.
  const image = readFileSync(file);
  for (let page = 4096; page < image.length; page += 4096)
    if (image[page] === 13 && image.readUInt16BE(page + 5) - 8 - 2 * image.readUInt16BE(page + 3) > 64) {
      image.write("harbour", page + image.readUInt16BE(page + 5) - 16);
      break;
    }
  expect(holdsStaleText(image)).toBe(true);
  writeFileSync(file, image);
  const v = (await open(file)).vectorStore;
  const real = Database.prototype.exec;
  const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
    if (sql === "VACUUM") throw Object.assign(new Error("refused"), { code: "SQLITE_FULL" });
    return real.call(this, sql);
  });
  try {
    expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
  } finally {
    exec.mockRestore();
  }
  expect(pending(file)).not.toBe(0);
  await v.reclaimSpace();
  expect(pending(file)).toBe(0);
  expect(holdsStaleText(readFileSync(file))).toBe(false);
});

test("a_batch_pays_once_and_an_ordinary_write_pays_nothing", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  const exec = spyOn(Database.prototype, "exec");
  const merges = () => exec.mock.calls.filter(([sql]) => sql.includes("'optimize'")).length;
  try {
    await v.upsert([note(1, { text: "rewritten" })]);
    await v.delete({ ...scope, ids: ["no-such-note"] });
    expect(merges()).toBe(0);
    await v.delete({ ...scope, ids: ["n2", "n3", "n4"] });
    expect(merges()).toBe(1);
    await v.delete({ ...scope, ids: ["n5"] }, { erase: "later" });
    await v.upsert([note(6, { text: "rewritten" })], { erase: "later" });
    expect(merges()).toBe(1);
    // The last part finishes, even when it has nothing to delete itself.
    await v.delete({ ...scope, ids: ["n5"] });
    expect(merges()).toBe(2);
  } finally {
    exec.mockRestore();
  }
  for (const i of [2, 3, 4, 5]) expect(inText(file, i)).toBe(false);
  expect(holds(file, `tag${row(6)}`)).toBe(true); // its tag stays, its text is gone
  expect(holds(file, `${row(6)} the owner`)).toBe(false);
  expect(pending(file)).toBe(0);
});

test("a_stopped_deletion_is_finished_by_the_next_open", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  await v.delete({ ...scope, ids: ["n5"] }, { erase: "later" });
  // The words are still in the index, as a crash here leaves them; another store takes over.
  expect(holds(file, tail(5))).toBe(true);
  expect(pending(file)).not.toBe(0);
  await open(file);
  expect(inText(file, 5)).toBe(false);
  expect(pending(file)).toBe(0);
});

test("a_deletion_whose_last_part_never_came_is_finished_by_the_next_write", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  await v.delete({ ...scope, ids: ["n5"] }, { erase: "later" });
  expect(holds(file, tail(5))).toBe(true);
  // The caller was stopped here.
  await v.upsert([note(31)]);
  expect(inText(file, 5)).toBe(false);
  expect(pending(file)).toBe(0);
});

test("correcting_erases_at_once_and_an_ordinary_rewrite_at_the_next_upkeep", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i, { metadata: {} })));
  expect(holds(file, tail(3))).toBe(true);
  await v.upsert([note(3, { text: "corrected text", metadata: {} })], { erase: "now" });
  expect(holds(file, tail(3))).toBe(false);
  await v.upsert([note(4, { text: "newer text", metadata: {} })]);
  expect(holds(file, tail(4))).toBe(true); // a word in the index
  expect(holds(file, `${row(4)} the`)).toBe(false); // the text itself is gone
  // Far less than a fifth of the file is free, so nothing but the mark asks for it.
  await v.reclaimSpace();
  expect(holds(file, tail(4))).toBe(false);
  expect(pending(file)).toBe(0);
});

test("a_reader_of_the_log_delays_the_erase_and_not_the_forget", async () => {
  const file = path();
  (await open(file)).close();
  wal(file);
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  const reader = connect(file);
  reader.exec("BEGIN");
  reader.query("SELECT count(*) FROM semantic_memory").get();
  const started = performance.now();
  expect(await v.delete({ ...scope, ids: ["n5"] })).toBe(1);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect((await v.getByIds(scope, ["n5"])).length).toBe(0);
  expect(inText(file, 5)).toBe(true);
  expect(pending(file)).not.toBe(0);
  // Still reading: a write goes through, and the mark stays.
  await v.upsert([note(40)]);
  expect(pending(file)).not.toBe(0);
  reader.exec("ROLLBACK");
  // The next write finishes it; no other note is deleted for that.
  await v.upsert([note(41)]);
  expect(inText(file, 5)).toBe(false);
  expect(pending(file)).toBe(0);
});

for (const how of ["reclaimSpace", "open"] as const)
  test(`a_delayed_erase_is_finished_by_${how}`, async () => {
    const file = path();
    (await open(file)).close();
    wal(file);
    const store = await open(file);
    await store.vectorStore.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
    const reader = connect(file);
    reader.exec("BEGIN");
    reader.query("SELECT count(*) FROM semantic_memory").get();
    await store.vectorStore.delete({ ...scope, ids: ["n5"] });
    expect(await store.vectorStore.reclaimSpace()).toEqual({ freedBytes: 0 });
    expect(inText(file, 5)).toBe(true);
    reader.exec("ROLLBACK");
    if (how === "reclaimSpace") await store.vectorStore.reclaimSpace();
    else await open(file);
    expect(inText(file, 5)).toBe(false);
    expect(pending(file)).toBe(0);
  });

test("a_rolled_back_deletion_erases_and_marks_nothing", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 10 }, (_, i) => note(i)));
  const db = connect(file);
  db.exec("CREATE TRIGGER refuse BEFORE DELETE ON semantic_memory WHEN old.id='n5' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  const before = readFileSync(file);
  await expect(v.delete({ ...scope, ids: ["n4", "n5"] })).rejects.toThrow("refused");
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(await v.countByThread(scope)).toBe(10);
  expect((await v.lexicalMatch({ ...scope, terms: [row(4)], topK: 5 } as never)).length).toBe(1);
  db.exec("DROP TRIGGER refuse");
  await v.delete({ ...scope, ids: ["n4", "n5"] });
  for (const i of [4, 5]) expect(inText(file, i)).toBe(false);
});

test("a_full_disk_delays_the_erase_and_not_the_forget", async () => {
  const file = path();
  const v = (await open(file)).vectorStore;
  await v.upsert(Array.from({ length: 30 }, (_, i) => note(i)));
  const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
  const real = Database.prototype.exec;
  const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("'optimize'") || sql === "VACUUM") throw full;
    return real.call(this, sql);
  });
  try {
    expect(await v.delete({ ...scope, ids: ["n5"] })).toBe(1);
    expect(await v.countByThread(scope)).toBe(29);
    await v.upsert([note(31)]);
    expect(await v.reclaimSpace()).toEqual({ freedBytes: 0 });
    expect(pending(file)).not.toBe(0);
    // The file opens as before.
    (await open(file)).close();
  } finally {
    exec.mockRestore();
  }
  await v.upsert([note(32)]);
  expect(inText(file, 5)).toBe(false);
  expect(pending(file)).toBe(0);
});

/** A file as an older version leaves it: note 5 deleted, its text still in free room and its words in the index. */
async function unclean(version: 7 | 8): Promise<string> {
  const file = path();
  const store = await open(file);
  await store.vectorStore.upsert(Array.from({ length: 60 }, (_, i) => note(i)));
  store.close();
  const db = new Database(file, { strict: true });
  if (version === 7) downgradeToV7(db);
  db.exec("PRAGMA secure_delete = OFF");
  if (version === 7) db.exec("DELETE FROM semantic_memory_assoc WHERE id='n5'");
  else {
    db.exec("DELETE FROM semantic_memory_fts WHERE rowid=(SELECT row_key FROM semantic_memory WHERE id='n5')");
    db.exec("DELETE FROM semantic_memory_assoc WHERE k=(SELECT row_key FROM semantic_memory WHERE id='n5')");
    db.exec("DELETE FROM semantic_memory_node WHERE n NOT IN (SELECT n FROM semantic_memory_assoc)");
    db.exec("ALTER TABLE memory_config DROP COLUMN erase; ALTER TABLE memory_config DROP COLUMN erase_mark");
  }
  db.exec("DELETE FROM semantic_memory WHERE id='n5'");
  db.close();
  expect(inText(file, 5)).toBe(true);
  return file;
}

for (const version of [7, 8] as const) {
  test(`an_older_file_is_cleaned_once_v${version}`, async () => {
    const file = await unclean(version);
    const store = await open(file);
    expect(inText(file, 5)).toBe(false);
    expect(pending(file)).toBe(0);
    expect(await store.vectorStore.countByThread(scope)).toBe(59);
    store.close();
    const exec = spyOn(Database.prototype, "exec");
    try {
      await open(file);
      expect(exec.mock.calls.some(([sql]) => sql === "VACUUM")).toBe(false);
    } finally {
      exec.mockRestore();
    }
  });

  test(`a_busy_or_full_older_file_opens_and_is_cleaned_later_v${version}`, async () => {
    for (const code of ["SQLITE_BUSY", "SQLITE_FULL"]) {
      const file = await unclean(version);
      const real = Database.prototype.exec;
      const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
        if (sql === "VACUUM") throw Object.assign(new Error("refused"), { code });
        return real.call(this, sql);
      });
      let store: SqliteMemoryStores;
      try {
        store = await open(file);
        expect(await store.vectorStore.countByThread(scope)).toBe(59);
        expect(pending(file)).not.toBe(0);
      } finally {
        exec.mockRestore();
      }
      await store.vectorStore.reclaimSpace();
      expect(inText(file, 5)).toBe(false);
      expect(pending(file)).toBe(0);
    }
  });
}

test("a_large_file_waits_for_upkeep", async () => {
  const file = await unclean(8);
  // The file says it is larger than what an open or a forget rewrites.
  const real = Database.prototype.query;
  const query = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (sql === "PRAGMA page_count") return { get: () => ({ page_count: 20_000 }) } as never;
    return real.call(this, sql) as never;
  });
  const exec = spyOn(Database.prototype, "exec");
  try {
    const v = (await open(file)).vectorStore;
    await v.delete({ ...scope, ids: ["n6"] });
    expect(exec.mock.calls.some(([sql]) => sql === "VACUUM")).toBe(false);
    expect(inText(file, 6)).toBe(false);
    expect(pending(file)).not.toBe(0);
    await v.reclaimSpace();
    expect(exec.mock.calls.filter(([sql]) => sql === "VACUUM").length).toBe(1);
  } finally {
    query.mockRestore();
    exec.mockRestore();
  }
  expect(inText(file, 5)).toBe(false);
  expect(pending(file)).toBe(0);
});

test("a_store_in_memory_works_as_before", async () => {
  const v = (await open(":memory:")).vectorStore;
  await v.upsert([note(1), note(2)]);
  expect(await v.delete({ ...scope, ids: ["n1"] })).toBe(1);
  expect(await v.reclaimSpace()).toEqual({ freedBytes: expect.any(Number) });
  expect(await v.countByThread(scope)).toBe(1);
});
