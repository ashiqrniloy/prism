/**
 * Plan 223.1 Task 5: Sleep's last job, `pack`. It stores the scope's notes in fewer bytes and gives the file's space
 * back; it changes no note, no answer and no other job's cursor, and it stops between batches when the time is up.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type JsonObject, providerToolCall, toolCallContent } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import {
  createMemoryVectorStore,
  type MemoryVectorMetadataRow,
  type MemoryVectorRecord,
  type VectorStore,
} from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { createSqliteMemoryStores, type SqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import memorySystem from "../../index.js";
import { createLongTermMemory } from "../../ltm/create.js";
import { createMemory } from "../../ltm/memory.js";
import { readSleepCursor } from "../cursor.js";
import { SLEEP_JOBS, type SleepJob, type SleepJobName } from "../jobs.js";
import { createPackJob, readPackSummary } from "../pack.js";
import { createSleepRunner, type SleepReport } from "../runner.js";

/** The `pack` part of a report, with its counts typed. */
function packOf(report: SleepReport) {
  const job = report.jobs.pack;
  assert.ok(job, "the pack job reported");
  const detail = (job.detail ?? {}) as { packed: number; bytesBefore: number; bytesAfter: number; freedBytes: number };
  return { ...job, detail };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SCOPE = { tenantId: "t", resourceId: "r" };
const SLEEP_SCOPE = { ...SCOPE, index: 0 };

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-sleep-pack-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type SqliteStore = SqliteMemoryStores["vectorStore"];

async function sqliteStore() {
  const path = join(await tempDir(), "memory.sqlite");
  const stores = await createSqliteMemoryStores({ path });
  cleanups.push(() => stores.close());
  return { path, store: stores.vectorStore };
}

function fabricOn(store: VectorStore, sleep: { jobs?: readonly SleepJobName[]; now?: () => number } = {}, resourceId = "r") {
  const memory = createMemory({ tenantId: "t", resourceId, threadId: "s", vectorStore: store });
  return createLongTermMemory({ memory, vectorStore: store, consolidate: false, clock: () => 0, sleep });
}

const FACTS = Array.from(
  { length: 40 },
  (_, i) =>
    `Deploy step ${i} of the harbour crane service drains the canary pool, waits ${i * 7} seconds, then restarts worker-${i} from /srv/crane/release-${i}.`,
);

let keys = 0;
async function remember(fabric: ReturnType<typeof fabricOn>, facts: readonly string[] = FACTS) {
  for (const content of facts) await fabric.remember({ kind: "fact", content, key: `k.${++keys}` });
}

/** How many of the file's notes are packed and how many plain, read behind the store's back. */
function forms(path: string): { packed: number; plain: number } {
  const database = new Database(path, { readonly: true });
  try {
    const row = database
      .query<{ packed: number; plain: number }, []>(
        "SELECT COUNT(packed) AS packed, COUNT(*) - COUNT(packed) AS plain FROM semantic_memory",
      )
      .get();
    assert.ok(row);
    return row;
  } finally {
    database.close();
  }
}

async function records(store: SqliteStore) {
  const rows: MemoryVectorMetadataRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.scanMetadata({ scope: SCOPE, limit: 500, ...(cursor === undefined ? {} : { cursor }) });
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return rows;
}

/** `memory.recall`'s answers, as the model reads them. */
async function answers(store: VectorStore, queries: readonly string[]) {
  // A new instance each time: one answers a repeated query with "already searched".
  const recall = fabricOn(store)
    .tools()
    .find((tool) => tool.name === "memory.recall");
  assert.ok(recall);
  const out: string[] = [];
  for (const query of queries) {
    const result = await recall.execute({ query }, { signal: new AbortController().signal } as never);
    out.push(JSON.stringify(result));
  }
  return out;
}

const changesOf = (store: SqliteStore) => store.scopeCounter.get({ ...SCOPE, name: "changes" });

function manyNotes(count: number, resourceId = "r"): MemoryVectorRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    ...SCOPE,
    resourceId,
    threadId: "s",
    id: `n${String(i).padStart(5, "0")}`,
    text: `Note ${i}: the glacier survey team recorded marker ${i} near camp ${i % 9} and asked for a second reading.`,
    embedding: [],
    sequence: i,
    createdAt: "2026-10-10T00:00:00.000Z",
    metadata: { status: "verified", fabric: { v: 1, kind: "fact" } },
  }));
}

function packRunner(store: VectorStore, options: { now?: () => number; scopes?: readonly string[] } = {}) {
  return createSleepRunner({
    store,
    scopes: (options.scopes ?? ["r"]).map((resourceId, index) => ({ tenantId: "t", resourceId, index })),
    jobs: [createPackJob({ store }) as SleepJob<unknown>],
    maxMillis: 1_000,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

describe("Sleep's pack job (plan 223.1 Task 5)", () => {
  it("sleep_packs_and_recall_is_unchanged", async () => {
    const { path, store } = await sqliteStore();
    const fabric = fabricOn(store);
    await remember(fabric);
    // Two twins: one sleeps with every job but `pack`, so what differs below is `pack` alone.
    const plain = await fabric.sleep({ jobs: SLEEP_JOBS.filter((job) => job !== "pack") });
    assert.deepEqual(forms(path), { packed: 0, plain: 40 });
    assert.equal(plain.jobs.pack, undefined);
    const queries = ["harbour crane canary pool", "worker-17", "/srv/crane/release-31", ...FACTS.slice(0, 12)];
    const before = { answers: await answers(store, queries), records: await records(store), changes: await changesOf(store) };
    const memory = createMemory({ ...SCOPE, threadId: "s", vectorStore: store });
    const texts = async () => (await memory.get(before.records.map((row) => row.id))).map((row) => [row.id, row.text]);
    const textsBefore = await texts();
    const cursor = await readSleepCursor(store, SLEEP_SCOPE);

    const report = await fabric.sleep();
    const pack = packOf(report);
    assert.deepEqual(Object.keys(report.jobs).at(-1), "pack");
    assert.deepEqual([pack.read, pack.written, pack.rejected, pack.calls, report.calls], [40, 40, 0, 0, 0]);
    const { detail } = pack;
    assert.equal(detail.packed, 40);
    assert.ok(detail.bytesAfter < detail.bytesBefore * 0.7, JSON.stringify(detail));
    assert.deepEqual(forms(path), { packed: 40, plain: 0 });

    assert.deepEqual(await answers(store, queries), before.answers);
    assert.deepEqual(await records(store), before.records);
    assert.deepEqual(await texts(), textsBefore);
    // No other job sees a change: the sequence stands still, and their cursors are where they were.
    assert.equal(await changesOf(store), before.changes);
    const after = await readSleepCursor(store, SLEEP_SCOPE);
    for (const job of SLEEP_JOBS) if (job !== "pack") assert.deepEqual(after[job], cursor[job], job);
  });

  it("the_file_gets_smaller", async () => {
    const { path, store } = await sqliteStore();
    await store.upsert(manyNotes(1_500));
    const before = (await stat(path)).size;
    const report = await packRunner(store).run();
    const freed = packOf(report).detail.freedBytes;
    assert.ok(freed > 0);
    assert.equal((await stat(path)).size, before - freed);
  });

  it("second_sleep_packs_nothing", async () => {
    const { path, store } = await sqliteStore();
    const fabric = fabricOn(store);
    await remember(fabric);
    await fabric.sleep();
    const quiet = await fabric.sleep();
    const pack = packOf(quiet);
    assert.deepEqual([pack.read, pack.written, pack.calls], [0, 0, 0]);
    const { detail } = pack;
    assert.equal(detail.packed, 0);
    assert.equal(detail.bytesBefore, detail.bytesAfter);
    assert.equal(quiet.stoppedBy, undefined);

    // One note written: the next sleep packs that one, and whatever another job rewrote.
    await remember(fabric, ["The glacier survey starts at dawn."]);
    assert.deepEqual(forms(path), { packed: 40, plain: 1 });
    assert.equal((await fabric.sleep({ jobs: ["pack"] })).jobs.pack?.written, 1);
    assert.deepEqual(forms(path), { packed: 41, plain: 0 });
  });

  it("notes_plain_again_without_a_change_are_packed", async () => {
    // A markdown store's index built again from the files holds plain notes, and its change sequence starts over, so a
    // cursor could call the scope unchanged. The job asks the store instead.
    const root = await tempDir();
    const first = await createMarkdownMemoryStores({ root });
    await remember(fabricOn(first.vectorStore), FACTS.slice(0, 5));
    assert.equal((await fabricOn(first.vectorStore).sleep({ jobs: ["pack"] })).jobs.pack?.written, 5);
    await first.close();
    await rm(join(root, ".index.sqlite"));
    const again = await createMarkdownMemoryStores({ root });
    cleanups.push(() => again.close());
    assert.equal((await fabricOn(again.vectorStore).sleep({ jobs: ["pack"] })).jobs.pack?.written, 5);
  });

  it("pack_off_leaves_notes_plain", async () => {
    const { path, store } = await sqliteStore();
    const fabric = fabricOn(store, { jobs: ["forget", "conflicts"] });
    await remember(fabric);
    const report = await fabric.sleep();
    assert.equal(report.jobs.pack, undefined);
    assert.deepEqual(forms(path), { packed: 0, plain: 40 });
    await assert.rejects(fabric.sleep({ jobs: ["pack"] }), { code: "sleep_job_unknown" });
  });

  it("pack_skips_a_store_without_compact", async () => {
    const store = createMemoryVectorStore();
    const fabric = fabricOn(store);
    await remember(fabric, FACTS.slice(0, 3));
    for (const _ of [1, 2]) {
      const report = await fabric.sleep();
      assert.equal(report.stoppedBy, undefined);
      assert.deepEqual(report.jobs.pack, {
        read: 0,
        written: 0,
        rejected: 0,
        calls: 0,
        detail: { skipped: "store_without_compact" },
      });
    }
    assert.equal(await readPackSummary(store, [SLEEP_SCOPE]), undefined);

    // A store that packs but cannot shrink its file is packed.
    const { path, store: sqlite } = await sqliteStore();
    const { reclaimSpace: _none, ...kept } = sqlite;
    await sqlite.upsert(manyNotes(10));
    const report = await packRunner(kept as VectorStore).run();
    assert.deepEqual(forms(path), { packed: 10, plain: 0 });
    assert.equal(packOf(report).detail.freedBytes, 0);
  });

  it("a_store_another_process_holds_does_not_fail_the_sleep", async () => {
    const { path, store } = await sqliteStore();
    await store.upsert([...manyNotes(5), ...manyNotes(5, "other")]);
    const refusal = (code: string) => Object.assign(new Error("refused"), { code });
    const refusing = (code: string, resourceId = "r"): VectorStore => ({
      ...store,
      compact: async (scope, options) => {
        if (scope.resourceId === resourceId) throw refusal(code);
        return store.compact(scope, options);
      },
      // Held for as long: a write of the cursor would wait for the file once more, and then fail the sleep.
      scopeMarks: {
        ...store.scopeMarks,
        set: async (key, value, options) => {
          if (key.resourceId === resourceId) throw refusal(code);
          await store.scopeMarks.set(key, value, options);
        },
      },
    });
    const report = await packRunner(refusing("SQLITE_BUSY"), { scopes: ["r", "other"] }).run();
    assert.equal(report.stoppedBy, undefined);
    assert.deepEqual(report.scopes, ["r", "other"]);
    assert.equal(report.jobs.pack?.detail?.skipped, "store_busy");
    assert.equal(packOf(report).detail.packed, 5, "the next scope is packed");
    assert.deepEqual(forms(path), { packed: 5, plain: 5 });
    const full = await packRunner(refusing("SQLITE_FULL")).run();
    assert.equal(full.jobs.pack?.detail?.skipped, "disk_full");
    // Anything else is a fault, and is not hidden.
    await assert.rejects(packRunner(refusing("SQLITE_CORRUPT")).run(), { code: "SQLITE_CORRUPT" });
    assert.equal((await packRunner(store).run()).jobs.pack?.written, 5);
  });

  it("pack_stops_at_the_deadline_and_resumes", async () => {
    const { path, store } = await sqliteStore();
    await store.upsert(manyNotes(3_000));
    let now = 0;
    let reclaims = 0;
    const timed: VectorStore = {
      ...store,
      // The clock passes the deadline as the first batch starts.
      compact(scope, options) {
        const run = store.compact(scope, options);
        now = 5_000;
        return run;
      },
      reclaimSpace(options) {
        reclaims += 1;
        return store.reclaimSpace(options);
      },
    };
    const stopped = await packRunner(timed, { now: () => now }).run();
    assert.equal(stopped.stoppedBy, "maxMillis");
    const first = forms(path);
    assert.ok(first.packed > 0 && first.plain > 0, JSON.stringify(first));
    assert.equal(stopped.jobs.pack?.written, first.packed);
    assert.equal(reclaims, 0, "no rewrite of the file once the time is up");
    assert.equal((await readSleepCursor(store, SLEEP_SCOPE)).pack, undefined);

    const resumed = await packRunner(store).run();
    assert.equal(resumed.stoppedBy, undefined);
    assert.equal(resumed.jobs.pack?.written, first.plain);
    assert.deepEqual(forms(path), { packed: 3_000, plain: 0 });
  });

  it("an_aborted_run_keeps_what_it_packed", async () => {
    const { path, store } = await sqliteStore();
    await store.upsert(manyNotes(3_000));
    const controller = new AbortController();
    const timed: VectorStore = {
      ...store,
      compact(scope, options) {
        const run = store.compact(scope, options);
        controller.abort();
        return run;
      },
    };
    const stopped = await packRunner(timed).run({ signal: controller.signal });
    assert.equal(stopped.stoppedBy, "aborted");
    const held = forms(path);
    assert.ok(held.packed > 0 && held.plain > 0, JSON.stringify(held));
    assert.equal(stopped.jobs.pack?.written, held.packed);
  });

  it("sums_scopes_and_leaves_other_scopes_plain", async () => {
    const { path, store } = await sqliteStore();
    for (const resourceId of ["a", "b", "c"]) await store.upsert(manyNotes(20, resourceId));
    const report = await packRunner(store, { scopes: ["a", "b", "c"] }).run({ scopes: ["a", "b"] });
    assert.equal(report.jobs.pack?.written, 40);
    assert.equal(packOf(report).detail.packed, 40);
    assert.deepEqual(forms(path), { packed: 40, plain: 20 });
    const scopes = ["a", "b", "c"].map((resourceId, index) => ({ tenantId: "t", resourceId, index }));
    const summary = await readPackSummary(store, scopes);
    assert.equal(summary?.packed, 40);
    assert.equal(summary?.bytesBefore, packOf(report).detail.bytesBefore);
  });

  it("command_status_and_event_report_the_pack", async () => {
    const root = await tempDir();
    const events: JsonObject[] = [];
    const probe = definePackage({
      name: "pack-probe",
      version: "0.0.0",
      requires: { api: 3 },
      setup(prism) {
        prism.hooks.on("package.event", (event) => {
          if (String((event as { name?: unknown }).name).endsWith("memory.sleep.completed"))
            events.push((event as { data: JsonObject }).data);
        });
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([
          [
            providerToolCall(
              toolCallContent("insert-1", "memory.insert", {
                text: "Deploys drain the canary pool first.",
                kind: "fact",
                scope: "project",
              }),
            ),
            providerDone(),
          ],
          [providerTextDelta("ok"), providerDone()],
        ]),
        memorySystem({ stm: false, ltm: { tools: { root }, consolidate: false }, sleep: {} }),
        probe(),
      ],
    });
    try {
      const session = await agent.session({ id: "pack", create: true });
      const status = async () => (await agent.commands.run("memory:status", {}, { session })) as JsonObject;
      assert.equal((await status()).packed, undefined, "nothing was packed yet");
      await session.run("Remember this: deploys drain the canary pool first.");

      const slept = (await agent.commands.run("memory:sleep", {})) as JsonObject;
      assert.equal(slept.ok, true, JSON.stringify(slept));
      const pack = (slept.jobs as Record<string, JsonObject>).pack ?? {};
      const detail = pack.detail as { packed: number; bytesBefore: number; bytesAfter: number };
      assert.ok(detail.packed > 0);
      assert.match(
        String(slept.text),
        new RegExp(`pack: packed ${detail.packed} note\\(s\\), ${detail.bytesBefore} to ${detail.bytesAfter} bytes`),
      );
      assert.deepEqual((events.at(-1)?.jobs as JsonObject | undefined)?.pack, pack);

      // A quiet sleep does not hide what the last pack did.
      await agent.commands.run("memory:sleep", {});
      const after = await status();
      const { at, ...packed } = after.packed as JsonObject;
      assert.deepEqual(packed, { notes: detail.packed, bytesBefore: detail.bytesBefore, bytesAfter: detail.bytesAfter });
      assert.ok(Number.isFinite(Date.parse(String(at))));
      assert.match(String(after.text), /Last packed by Sleep: \d+ note\(s\)/);
      const only = (await agent.commands.run("memory:sleep", { jobs: ["pack"] })) as JsonObject;
      assert.deepEqual(Object.keys(only.jobs as JsonObject), ["pack"]);
    } finally {
      await agent.dispose();
    }
  });
});
