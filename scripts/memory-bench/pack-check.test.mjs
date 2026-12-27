import { Database } from "bun:sqlite";
import { afterAll, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import {
  checkDesign,
  compareAnswers,
  compareExports,
  exportStore,
  formsOf,
  median,
  packStore,
  queriesOf,
  readGrowth,
  sizeTable,
  summarize,
  withFixedClock,
} from "./pack-check.mjs";
import { openFabric } from "./retrieval-bench.mjs";
import { m3SystemConfig } from "./work-outcome/memory-arms.mjs";

const TENANT = "p1";
const PROJECT = "projects/alpha--1";
const SESSIONS = [{ id: "s1", resource: PROJECT, request: "How is the harbour crane deployed?", needs: ["crane-7"] }];
const PERSONA = { id: TENANT, sessions: SESSIONS };
const roots = [];
afterAll(() => {
  for (const root of roots) {
    for (const file of readdirSync(root)) unlinkSync(join(root, file));
    rmdirSync(root);
  }
});

/** A store of twelve notes, as a packed copy and its unpacked twin. */
async function twins() {
  const root = mkdtempSync(join(tmpdir(), "prism-pack-check-"));
  roots.push(root);
  const paths = { packed: join(root, "packed.sqlite"), plain: join(root, "plain.sqlite") };
  const stores = await createSqliteMemoryStores({ path: paths.plain });
  const { ltm } = m3SystemConfig("full", { worker: "none/none", rehearsal: "none/none" });
  const { fabric } = openFabric(stores.vectorStore, ltm, { tenantId: TENANT, bindings: [{ level: "project", resourceId: PROJECT }] });
  for (let at = 0; at < 12; at++)
    await fabric.remember({
      kind: "fact",
      key: `crane.${at}`,
      content: `Deploy step ${at} of the harbour crane service drains crane-${at}, waits ${at * 7} seconds and restarts worker-${at}.`,
    });
  stores.close();
  copyFileSync(paths.plain, paths.packed);
  const jobs = await packStore(paths.packed, TENANT);
  return { paths, jobs };
}

/** Rewrites one note's text on a copy through the real store, behind the check's back. */
async function changeOneNote(path) {
  const stores = await createSqliteMemoryStores({ path });
  const identity = { tenantId: TENANT, resourceId: PROJECT, threadId: "default" };
  const [record] = await stores.vectorStore.getByThread(identity);
  await stores.vectorStore.upsert([{ ...record, text: record.text.replace("seconds", "minutes") }]);
  stores.close();
  return record.id;
}

describe("the built pack job, read offline (plan 223.1 Task 8)", () => {
  test("a packed store and its twin answer alike, and nothing exported differs", async () => {
    const { paths, jobs } = await twins();
    assert.deepEqual(
      jobs.map(({ packed }) => packed),
      [12],
    );
    assert.deepEqual(formsOf(paths.packed), { notes: 12, packed: 12 });
    assert.deepEqual(formsOf(paths.plain), { notes: 12, packed: 0 });
    const [packed, plain] = [await exportStore(paths.packed, TENANT), await exportStore(paths.plain, TENANT)];
    assert.deepEqual(compareExports(packed, plain), { compared: 12, differing: [], stateEqual: true });
    const queries = queriesOf(PERSONA, plain.records);
    const answers = await compareAnswers(paths, TENANT, queries);
    for (const [set, compared] of Object.entries({ P2: 1, P3: 12, note: 12, archived: 12, read: 12 })) {
      const read = answers[set];
      assert.deepEqual([read.compared, read.found, read.failed, read.differing, read.valuesDiffering], [compared, compared, 0, [], 0], set);
    }
  });

  test("pack_check_reports_a_changed_answer", async () => {
    const { paths } = await twins();
    const { records } = await exportStore(paths.plain, TENANT);
    const id = await changeOneNote(paths.packed);
    const packed = await exportStore(paths.packed, TENANT);
    const compared = compareExports(packed, await exportStore(paths.plain, TENANT));
    assert.deepEqual(compared.differing, [`${PROJECT} ${id}`]);
    assert.equal(compared.stateEqual, false, "the change counter moved");
    const answers = await compareAnswers(paths, TENANT, queriesOf(PERSONA, records));
    assert.ok(answers.note.differing.some(({ key }) => key === id));
    assert.deepEqual(
      answers.read.differing.map(({ key }) => key),
      [id],
    );

    const row = { id: "x", family: "recurring", half: "dev", notes: 12, size: SIZE, file: FILE, records: compared, answers };
    const { rules, criteria } = summarize([row]);
    assert.equal(rules.answers.pass, false);
    assert.equal(rules.records.pass, false);
    assert.equal(criteria.Z5.status, "miss");
    assert.ok(!JSON.stringify(answers).includes("crane"), "evidence holds no text");
  });

  test("a damaged packed text is a difference, never an equal answer", async () => {
    const { paths } = await twins();
    const { records } = await exportStore(paths.plain, TENANT);
    const db = new Database(paths.packed);
    db.exec("UPDATE semantic_memory SET packed = zeroblob(8) WHERE row_key = 1");
    db.close();
    const reads = queriesOf(PERSONA, records).filter(({ set }) => set === "read");
    await assert.rejects(async () => {
      const answers = await compareAnswers(paths, TENANT, reads);
      assert.deepEqual(answers.read.differing, []);
    });
    await assert.rejects(exportStore(paths.packed, TENANT));
  });

  test("the clock stands still inside the comparison only", async () => {
    const at = Date.parse("2026-01-01T00:00:00.000Z");
    await withFixedClock(at, async () => {
      assert.equal(Date.now(), at);
      assert.equal(new Date().toISOString(), "2026-01-01T00:00:00.000Z");
      assert.equal(new Date("2025-05-05T00:00:00.000Z").getUTCFullYear(), 2025);
    });
    assert.ok(Date.now() > at + 1);
  });

  test("the size rules read the worse half and keep the layout's saving apart", () => {
    const row = (family, half, noSleep, packed) => ({
      id: `${family}-${half}`,
      family,
      half,
      notes: 1,
      size: { noSleep: { kept: 2000, layout: noSleep }, full: { kept: 2000, plain: 1000, layout: packed } },
      file: FILE,
      records: { compared: 1, differing: [], stateEqual: true },
      answers: Object.fromEntries(
        ["P2", "P3", "note", "archived", "read"].map((set) => [
          set,
          { compared: 1, found: 1, failed: 0, valuesDiffering: 0, differing: [] },
        ]),
      ),
    });
    const rows = [
      row("recurring", "dev", 1000, 700),
      row("recurring", "confirm", 1000, 910),
      row("w", "dev", 1000, 900),
      row("w", "confirm", 1000, 800),
      row("scale", "dev", 1000, 1000),
      row("scale", "confirm", 1000, 990),
    ];
    const { result, rules, sizes } = summarize(rows);
    assert.equal(result, "incomplete", "no speed and not every pair");
    assert.deepEqual(rules.size.recurring, { floor: 10, worseHalf: 9, pass: false });
    assert.equal(rules.size.w.pass, true);
    assert.equal(rules.size.scale.pass, true);
    assert.equal(sizes.recurring.dev.savedVsNoSleep, 30);
    assert.equal(sizes.recurring.dev.layoutSavedNoSleep, 50);
    assert.equal(sizeTable(rows.slice(0, 1)).recurring.both.pairs, 1);
  });

  test("the growth stream answers the same with and without pack, and its packed file is smaller", async () => {
    const root = mkdtempSync(join(tmpdir(), "prism-pack-growth-"));
    roots.push(root);
    const sessions = Array.from({ length: 36 }, (_, at) => ({
      id: `s${at}`,
      messages: [
        { role: "user", text: `Please check the harbour crane number ${at} and note that its brake pressure is ${100 + at} bar.` },
        {
          role: "assistant",
          text: `Crane ${at} was checked, its brake pressure is ${100 + at} bar and the drain hose was replaced. `.repeat(6),
        },
      ],
    }));
    const row = { id: "row", question: "Which crane was first?", answerSessionIds: ["s0"], sessions };
    const growth = await readGrowth([row], root, { maxQuestions: 1 });
    assert.equal(growth.sameWithAndWithoutPack, true);
    assert.deepEqual(growth.arms.plain.forms, { notes: 36, packed: 0 });
    assert.deepEqual(growth.arms.nightly.forms, { notes: 36, packed: 36 });
    assert.ok(growth.arms.nightly.usedBytes < growth.arms.plain.usedBytes);
    assert.deepEqual(growth.once.records, { compared: 36, stateEqual: true, differing: 0 });
    for (const set of Object.values(growth.once.answers)) assert.equal(set.differing, 0);
    assert.equal(typeof growth.retrieval.models[0].ciLow, "number");
  });

  test("median; the registered design is unchanged", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 2.5);
    checkDesign();
  });
});

const SIZE = { noSleep: { kept: 100, layout: 100 }, full: { kept: 100, plain: 100, layout: 80 } };
const FILE = { noSleep: { kept: 100, layout: 100 }, full: { kept: 100, layout: 100, packed: 80 } };
