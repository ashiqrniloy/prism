/**
 * Every way a note's text is taken away through `Memory` and the long-term memory (plan 223.1), checked in the raw bytes
 * of the SQLite file and of every file of the markdown store. Each test shows first that it can see the text there.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeletionPropagator, type VectorStore } from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { createLongTermMemory, createMemory } from "../../index.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const identity = { tenantId: "t", resourceId: "r", threadId: "default" };

async function opened(kind: "sqlite" | "markdown") {
  const dir = mkdtempSync(join(tmpdir(), "prism-erase-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stores =
    kind === "sqlite"
      ? await createSqliteMemoryStores({ path: join(dir, "memory.sqlite") })
      : await createMarkdownMemoryStores({ root: dir, indexWrite: { coalesceMs: 10_000 } });
  cleanups.push(() => stores.close());
  const vectorStore = stores.vectorStore as VectorStore;
  /** The files that hold the text, by name, whatever its letter case; a file's own name counts too. */
  const holding = (text: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => {
      const path = join(dir, name);
      const own = name.toLowerCase().includes(text.toLowerCase());
      return own || (statSync(path).isFile() && readFileSync(path).toString("latin1").toLowerCase().includes(text.toLowerCase()));
    });
  return { dir, vectorStore, holding, memory: createMemory({ ...identity, vectorStore }) };
}

for (const kind of ["sqlite", "markdown"] as const) {
  test(`forget_and_correct_leave_no_text_${kind}`, async () => {
    const { memory, holding, vectorStore } = await opened(kind);
    const entries = Array.from({ length: 30 }, (_, i) => ({
      id: `n${i}`,
      text: `Wq${100 + i}zebu keeps the harbour crane survey`,
      sequence: i,
    }));
    await memory.remember({ entries }, { wait: true });
    for (const text of ["108zebu", "109zebu"]) expect(holding(text).length).toBeGreaterThan(0);
    await vectorStore.compact!(identity);
    expect(await memory.forget({ ids: ["n9"] })).toBe(1);
    expect(holding("109zebu")).toEqual([]);
    expect((await memory.get(["n8"]))[0]?.text).toContain("108zebu");
    await memory.correct("n8", "nothing of note");
    expect(holding("108zebu")).toEqual([]);
    expect((await memory.get(["n8"]))[0]?.text).toBe("nothing of note");
  });

  test(`retention_and_forget_all_leave_no_text_${kind}`, async () => {
    const { memory, holding } = await opened(kind);
    const entries = Array.from({ length: 150 }, (_, i) => ({ id: `n${i}`, text: `Wq${100 + i}zebu keeps the crane`, sequence: i }));
    await memory.remember({ entries }, { wait: true });
    expect(holding("100zebu").length).toBeGreaterThan(0);
    expect((await memory.applyRetention({ maxEntries: 149 })).deleted).toBe(1);
    expect(holding("100zebu")).toEqual([]);
    const exec = spyOn(Database.prototype, "exec");
    try {
      expect(await memory.forget()).toBe(149);
      // Three batches of deletions, one pass over the index.
      expect(exec.mock.calls.filter(([sql]) => sql.includes("'optimize'")).length).toBeLessThanOrEqual(2);
    } finally {
      exec.mockRestore();
    }
    expect(holding("zebu")).toEqual([]);
  });

  test(`forget_reaches_quotes_and_names_${kind}`, async () => {
    const { memory, vectorStore, holding } = await opened(kind);
    const fabric = createLongTermMemory({ memory, vectorStore, consolidate: false });
    const secret = "vellumquark-77 rotates at midnight";
    const target = await fabric.remember({
      kind: "fact",
      content: secret,
      tags: ["ferrotag"],
      cues: { entities: ["Zubrowkin Office"], questions: ["when does zubrowkin rotate it?"] },
    } as never);
    for (let i = 0; i < 4; i += 1)
      await fabric.remember({ kind: "exchange", content: `user: note ${i}\n\nassistant: ${secret} again ${i}`, session: "s1" });
    for (const word of ["vellumquark", "ferrotag", "zubrowkin"]) expect(holding(word).length).toBeGreaterThan(0);
    await fabric.forget({ id: target.id });
    for (const word of ["vellumquark", "ferrotag", "zubrowkin"]) expect(holding(word)).toEqual([]);
    expect(await vectorStore.countByThread!(identity)).toBe(4);
  });
}

for (const stopAfter of [1, 2]) {
  test(`a_forget_stopped_after_batch_${stopAfter}_erases_what_it_deleted`, async () => {
    const { dir, vectorStore, holding } = await opened("sqlite");
    const stop = new AbortController();
    let calls = 0;
    const stopping: VectorStore = {
      ...vectorStore,
      async delete(filter, options) {
        const deleted = await vectorStore.delete(filter, options);
        calls += 1;
        if (calls === stopAfter) stop.abort();
        return deleted;
      },
    };
    const memory = createMemory({ ...identity, vectorStore: stopping });
    // Three batches. The search index cuts the start a word shares with the one before it, so only the end is looked for.
    const word = (i: number) => `w${createHash("sha256").update(String(i)).digest("hex").slice(0, 16)}`;
    const ending = (i: number) => word(i).slice(6);
    const entries = Array.from({ length: 150 }, (_, i) => ({ id: `n${i}`, text: `${word(i)} keeps the crane`, sequence: i }));
    await memory.remember({ entries }, { wait: true });
    expect(holding(ending(0)).length).toBeGreaterThan(0);
    await expect(memory.forget(undefined, { signal: stop.signal })).rejects.toThrow();
    // The stop is kept: no further batch is deleted.
    expect(await vectorStore.countByThread!(identity)).toBe(150 - 64 * stopAfter);
    for (let i = 0; i < 64 * stopAfter; i += 1) expect(holding(ending(i))).toEqual([]);
    // Nothing is left for a later write to finish.
    const file = new Database(join(dir, "memory.sqlite"), { readonly: true });
    cleanups.push(() => file.close());
    expect(file.query("SELECT erase FROM memory_config").get()).toEqual({ erase: 0 });
  });
}

test("hiding_a_note_keeps_its_text_until_it_is_forgotten", async () => {
  const { memory, vectorStore, holding } = await opened("sqlite");
  const entries = ["one", "two"].map((id, i) => ({ id, text: `Wq${id}zebu keeps the crane`, sequence: i }));
  await memory.remember({ entries }, { wait: true });
  // Consent can be given again, and a tombstone is not a deletion: both only hide the note.
  await memory.setConsent("one", { visible: false });
  await createDeletionPropagator({
    scope: identity,
    vectorStore: { ...vectorStore, authorization: undefined } as never,
    authorization: { tenantId: "t", principalId: "host" } as never,
  }).propagate("two");
  expect(holding("onezebu").length).toBeGreaterThan(0);
  expect(holding("twozebu").length).toBeGreaterThan(0);
  expect(await memory.forget({ ids: ["one", "two"] })).toBe(2);
  expect(holding("zebu")).toEqual([]);
});
