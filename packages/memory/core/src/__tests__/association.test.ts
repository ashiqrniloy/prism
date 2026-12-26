/**
 * The association index in the stores (plan 219.1 Task 6, I15): derived from each note's cues, links and cited ids,
 * written with the note and dropped with it in the same transaction, ids and analyzed entity terms only.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { associationNeighbours, associationNodes } from "../association.js";
import { analyzeLexical, createMemoryVectorStore } from "../index.js";
import { createSqliteMemoryStores } from "../sqlite/index.js";
import type { MemoryVectorRecord, VectorStore } from "../types.js";
import { downgradeToV7 } from "./sqlite-v7.js";

const dirs: string[] = [];
const opened: { close(): void }[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-assoc-"));
  dirs.push(dir);
  return join(dir, "memory.sqlite");
}
async function sqlite(path = file(), associations?: boolean) {
  const stores = await createSqliteMemoryStores({ path, ...(associations === undefined ? {} : { associations }) });
  opened.push(stores);
  return stores;
}

/** The edges as names: the store keeps them as number pairs (plan 223.1 Task 4). */
const EDGES = `SELECT m.tenant_id, m.resource_id, m.thread_id, m.id, d.name AS node FROM semantic_memory_assoc a
  JOIN semantic_memory m ON m.row_key=a.k JOIN semantic_memory_node d ON d.n=a.n`;

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
function note(id: string, fabric: Record<string, unknown>, text = `secret body text of ${id}`): MemoryVectorRecord {
  return {
    ...scope,
    id,
    text,
    embedding: [],
    sequence: 1,
    createdAt: "2026-12-01T00:00:00Z",
    metadata: { fabric: { v: 1, kind: "fact", ...fabric } },
  };
}

/** A small graph: two notes share the entity Alice, one links a third, an episode and a fact cite one STM record. */
const NOTES = [
  note("aaaaaaaaaaaa", { cues: { entities: ["Alice Smith", "Billing service"] } }),
  note("bbbbbbbbbbbb", { cues: { participants: ["alice smith"] }, links: [{ id: "cccccccccccc" }] }),
  note("cccccccccccc", {}),
  note("dddddddddddd", { kind: "episode", sourceEntryIds: ["stm-1", "stm-2"] }),
  note("eeeeeeeeeeee", { sourceEntryIds: ["stm-1"] }),
];

async function neighbourhood(store: Pick<VectorStore, "associations">, nodes: readonly string[], perNode = 10) {
  return (await store.associations!({ ...scope, nodes, perNode })).map((entry) => ({ ...entry, neighbours: [...entry.neighbours] }));
}

describe("association index in the stores (plan 219.1 Task 6)", () => {
  it("derives_entities_links_and_cited_ids_and_never_the_note_itself", () => {
    expect(associationNodes(NOTES[0]!)).toEqual(["e:alic smith", "e:bill servic"]);
    expect(associationNodes(NOTES[1]!)).toEqual(["e:alic smith", "n:cccccccccccc"]);
    expect(associationNodes(NOTES[3]!)).toEqual(["n:stm-1", "n:stm-2"]);
    expect(
      associationNodes({
        id: "ffffffffffff",
        metadata: { fabric: { links: [{ id: "ffffffffffff" }, { id: "aaaaaaaaaaaa" }] }, _lineage: { v: 1, sourceIds: ["bbbbbbbbbbbb"] } },
      }),
    ).toEqual(["n:aaaaaaaaaaaa", "n:bbbbbbbbbbbb"]);
    expect(associationNodes({ id: "x", metadata: { fabric: { cues: { entities: ["the", ""] } } } })).toEqual([]);
  });

  it("association_index_holds_no_concept_or_text", async () => {
    const path = file();
    const stores = await sqlite(path);
    await stores.vectorStore.upsert(NOTES);
    const rows = new Database(path).query(EDGES).all() as Record<string, string>[];
    expect(rows.length).toBe(7);
    const ids = new Set(NOTES.map((n) => n.id));
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["id", "node", "resource_id", "tenant_id", "thread_id"]);
      expect(ids.has(row.id!)).toBe(true);
      // A node is a cited id or an entity written in analyzed terms: never body text, a concept, a claim or a schema.
      if (row.node!.startsWith("e:"))
        expect(
          row
            .node!.slice(2)
            .split(" ")
            .every((term) => analyzeLexical(term).has(term)),
        ).toBe(true);
      else expect(row.node!).toMatch(/^n:[\w-]+$/);
      expect(row.node!).not.toContain("secret");
    }
  });

  it("sqlite_and_in_memory_answer_neighbourhoods_identically", async () => {
    const memory = createMemoryVectorStore();
    const stores = await sqlite();
    for (const store of [memory, stores.vectorStore]) await store.upsert(NOTES);
    const nodes = ["e:alic smith", "n:aaaaaaaaaaaa", "n:cccccccccccc", "n:stm-1", "e:nobody"];
    const expected = [
      { node: "e:alic smith", fan: 2, neighbours: ["n:aaaaaaaaaaaa", "n:bbbbbbbbbbbb"] },
      { node: "n:aaaaaaaaaaaa", fan: 2, neighbours: ["e:alic smith", "e:bill servic"] },
      { node: "n:cccccccccccc", fan: 1, neighbours: ["n:bbbbbbbbbbbb"] },
      { node: "n:stm-1", fan: 2, neighbours: ["n:dddddddddddd", "n:eeeeeeeeeeee"] },
    ];
    expect(await neighbourhood(memory, nodes)).toEqual(expected);
    expect(await neighbourhood(stores.vectorStore, nodes)).toEqual(expected);
    // perNode caps the list, never the fan.
    expect(await neighbourhood(stores.vectorStore, ["n:stm-1"], 1)).toEqual([{ node: "n:stm-1", fan: 2, neighbours: ["n:dddddddddddd"] }]);
    // Another thread's index is invisible.
    expect(await stores.vectorStore.associations({ ...scope, threadId: "other", nodes, perNode: 10 })).toEqual([]);
    expect(associationNeighbours([], nodes, 10)).toEqual([]);
  });

  it("forget_removes_nodes_and_edges_transactionally", async () => {
    const path = file();
    const stores = await sqlite(path);
    await stores.vectorStore.upsert(NOTES);
    const named = (id: string) =>
      (new Database(path).query(`SELECT COUNT(*) AS n FROM (${EDGES}) WHERE id=? OR node=?`).get(id, `n:${id}`) as { n: number }).n;
    expect(named("cccccccccccc")).toBe(1);
    expect(await stores.vectorStore.delete({ ...scope, ids: ["cccccccccccc", "aaaaaaaaaaaa"] })).toBe(2);
    expect(named("cccccccccccc")).toBe(0);
    expect(named("aaaaaaaaaaaa")).toBe(0);
    // Names nothing uses go too: only the deleted note was about the billing service.
    const names = new Database(path).query<{ name: string }, []>("SELECT name FROM semantic_memory_node ORDER BY name").all();
    expect(names.map(({ name }) => name)).toEqual(["e:alic smith", "n:stm-1", "n:stm-2"]);
    expect(await neighbourhood(stores.vectorStore, ["e:alic smith"])).toEqual([
      { node: "e:alic smith", fan: 1, neighbours: ["n:bbbbbbbbbbbb"] },
    ]);

    // The edge delete runs in the store delete's transaction: when it fails, the note is not deleted either.
    const db = new Database(path);
    db.exec("CREATE TRIGGER fail_edges BEFORE DELETE ON semantic_memory_assoc BEGIN SELECT RAISE(ABORT, 'edges'); END");
    db.close();
    await expect(stores.vectorStore.delete({ ...scope, ids: ["bbbbbbbbbbbb"] })).rejects.toThrow();
    expect((await stores.vectorStore.getByIds(scope, ["bbbbbbbbbbbb"])).map((record) => record.id)).toEqual(["bbbbbbbbbbbb"]);

    // The in-memory store derives edges from the notes it holds, so a deleted note leaves none.
    const memory = createMemoryVectorStore();
    await memory.upsert(NOTES);
    await memory.delete({ ...scope, ids: ["cccccccccccc"] });
    expect(await neighbourhood(memory, ["n:cccccccccccc"])).toEqual([]);
  });

  it("association_false_builds_nothing_and_turning_it_on_rebuilds", async () => {
    const path = file();
    const off = await sqlite(path, false);
    await off.vectorStore.upsert(NOTES);
    const count = () => (new Database(path).query("SELECT COUNT(*) AS n FROM semantic_memory_assoc").get() as { n: number }).n;
    expect(count()).toBe(0);
    expect(await off.vectorStore.associations({ ...scope, nodes: ["e:alic smith"], perNode: 5 })).toEqual([]);
    expect(await off.vectorStore.rebuildAssociations()).toBe(0);
    off.close();
    opened.splice(opened.indexOf(off), 1);
    // The index is derived: opening with it on (a setting or version change) rebuilds it from the notes.
    const on = await sqlite(path);
    expect(count()).toBe(7);
    new Database(path).exec("DELETE FROM semantic_memory_assoc");
    expect(await on.vectorStore.rebuildAssociations()).toBe(7);
    expect(count()).toBe(7);
    expect(await createMemoryVectorStore({ associations: false }).associations!({ ...scope, nodes: ["x"], perNode: 1 })).toEqual([]);
  });

  it("a_v5_store_upgrades_to_v6_and_builds_the_index", async () => {
    const path = file();
    const first = await sqlite(path);
    await first.vectorStore.upsert(NOTES);
    first.close();
    opened.splice(opened.indexOf(first), 1);
    const old = new Database(path);
    downgradeToV7(old);
    old.exec(`DROP TABLE semantic_memory_assoc; ALTER TABLE memory_config DROP COLUMN association_version; PRAGMA user_version = 5;`);
    old.close();
    const upgraded = await sqlite(path);
    expect((new Database(path).query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(8);
    expect(await neighbourhood(upgraded.vectorStore, ["n:stm-1"])).toEqual([
      { node: "n:stm-1", fan: 2, neighbours: ["n:dddddddddddd", "n:eeeeeeeeeeee"] },
    ]);
  });
});
