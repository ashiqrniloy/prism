#!/usr/bin/env bun
/**
 * Plan 223.1 Task 8: the built `pack` job read offline on copies of the 50 kept persona pairs, under the decision rules of
 * `docs/_evidence/memory-bench/223.1/design-2.md`. The real Sleep job packs the Sleep store's copy; the no-Sleep copy is
 * only opened, so both have the current layout. No model call, no network. Kept stores are read and copied, and their
 * hashes are checked before and after. Evidence holds ids, counts and hashes, no text.
 *
 *   timeout 1800 bun scripts/memory-bench/pack-check.mjs --write            # product.{json,md}, the growth stream included
 *   timeout 120 bun scripts/memory-bench/pack-check.mjs --personas rf3,ns1  # a look, writes nothing
 *   timeout 600 bun scripts/memory-bench/pack-check.mjs --live-clock        # answers under the real clock, writes nothing
 *
 * - **Size.** `used`: used pages after a rewrite of the copy (`measureStore`), which decides. `file`: the bytes of the file as the
 *   product left it, with no rewrite of ours.
 * - **Answers.** Each query runs through the real `memory.recall` tool on the packed copy and on its unpacked twin, and the
 *   whole returned text is compared. `P2` and `P3` are `consolidate-sim.mjs`'s probes, `note` is each note's first line. Two more
 *   sets are not registered but count as well: `archived` (the note's first line with `includeArchived`) and `read` (`memory.read`
 *   of the note). The only thing held still is the clock: `Date` answers one fixed time on both copies, because
 *   recall's recency term and validity window read it. Nothing in a returned text is normalised.
 * - **Speed.** After the pool is done, one store at a time in this process, the two copies in turn, on the largest quarter
 *   of the scale stores by notes, with 60 of each store's registered queries picked by hash.
 * - **Growth** (beside the rules). `growth.mjs`'s twelve-month stream on SQLite: the monthly `forget` alone, a full Sleep every night
 *   without `pack`, and with it. Then the unpacked store is packed once and read against itself, as the personas are.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createLongTermMemory, createMemory } from "@arnilo/prism-memory-system";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { SLEEP_JOBS } from "../../packages/memory/system/src/sleep/jobs.ts";
import { SLEEP_PACK_MARK } from "../../packages/memory/system/src/sleep/pack.ts";
import { noteOf } from "./consolidate-rules.mjs";
import { buildProbes, FAMILIES, keptPersona, measureStore, splitHalves } from "./consolidate-sim.mjs";
import { loadDataset, normalizeDataset } from "./datasets.mjs";
import { runGrowth } from "./growth.mjs";
import { m5PackEvidence, m5UsedBytes } from "./m5-evidence.mjs";
import { openFabric } from "./retrieval-bench.mjs";
import { pairedClusterPermutation } from "./stats.mjs";
import { m3SystemConfig } from "./work-outcome/memory-arms.mjs";

const REPO = new URL("../../", import.meta.url).pathname;
const KEPT = join(REPO, ".cache/memory-bench/223/sleep-long/tree/.cache/memory-bench/223/sleep-long/keep-nem3d");
const WORK = join(REPO, ".cache/memory-bench/223.1");
const EVIDENCE = join(REPO, "docs/_evidence/memory-bench/223.1");
const PAIRS = 50;
const WORKERS = 8;
const THREAD = "default";
/** Later than every kept note, so the validity window cuts none of them off. */
export const FIXED_NOW = Date.parse("2026-12-26T12:00:00.000Z");
export const ANSWER_SETS = Object.freeze(["P2", "P3", "note", "archived", "read"]);
/** design-2.md: recall may be this much slower on the packed copy, whichever is larger. */
const SLOWER = Object.freeze({ share: 0.2, ms: 2 });
const ROUNDS = 5;
/** Registered queries timed per store, picked by hash. */
const TIMED_QUERIES = 60;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const fileHash = (path) => sha256(readFileSync(path));
const round = (value, digits = 2) => (typeof value === "number" ? Number(value.toFixed(digits)) : value);
export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Runs `work` with `Date` standing still at `at`; `undefined` leaves the clock alone. */
export async function withFixedClock(at, work) {
  if (at === undefined) return work();
  const Real = globalThis.Date;
  globalThis.Date = class extends Real {
    constructor(...args) {
      super(...(args.length ? args : [at]));
    }
    static now() {
      return at;
    }
  };
  try {
    return await work();
  } finally {
    globalThis.Date = Real;
  }
}

// --- one store ------------------------------------------------------------------------------------------------------------

const bindingsOf = (project) => [
  { level: "project", resourceId: project },
  { level: "agent", resourceId: "agent" },
  { level: "user", resourceId: "user" },
];

/** The real Sleep `pack` job, once per project with the bindings the personas ran with, as a host would sleep. */
export async function packStore(path, tenantId) {
  const stores = await createSqliteMemoryStores({ path });
  const jobs = [];
  try {
    const resources = await stores.vectorStore.listResources({ tenantId, prefix: "" });
    for (const project of resources.filter((id) => id.startsWith("projects/"))) {
      const scopes = bindingsOf(project).map(({ level, resourceId }) => ({
        level,
        memory: createMemory({ tenantId, resourceId, threadId: THREAD, vectorStore: stores.vectorStore }),
      }));
      const fabric = createLongTermMemory({
        memory: scopes[0].memory,
        scopes,
        vectorStore: stores.vectorStore,
        consolidate: false,
        sleep: {},
      });
      const report = await fabric.sleep({ jobs: ["pack"] });
      const pack = report.jobs.pack;
      if (report.calls !== 0 || report.stoppedBy !== undefined || pack === undefined || pack.detail?.skipped !== undefined)
        throw new Error(`PackCheck: the pack job did not finish on ${tenantId} ${project}: ${JSON.stringify(report)}`);
      jobs.push({ packed: pack.written, freedBytes: pack.detail?.freedBytes ?? 0 });
    }
  } finally {
    stores.close();
  }
  return jobs;
}

/** Opens and closes a copy: opening moves it to the current layout. */
export const migrateStore = async (path) => (await createSqliteMemoryStores({ path })).close();

/** Notes stored plain and packed, read behind the store's back. */
export function formsOf(path) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT COUNT(*) AS notes, COUNT(packed) AS packed FROM semantic_memory").get();
  } finally {
    db.close();
  }
}

/**
 * All a store holds that the product can hand out: every record as `exportMemory` exports it, and per scope the counters,
 * invalidations and named marks. The mark `pack` leaves for `memory:status` is the one expected difference.
 */
export async function exportStore(path, tenantId) {
  const stores = await createSqliteMemoryStores({ path });
  const records = new Map();
  const scopes = {};
  try {
    const store = stores.vectorStore;
    for (const resourceId of await store.listResources({ tenantId, prefix: "" })) {
      const identity = { tenantId, resourceId, threadId: THREAD };
      const memory = createMemory({ ...identity, vectorStore: store });
      let cursor;
      do {
        const page = await memory.exportMemory({ identity, ...(cursor ? { cursor } : {}) });
        for (const record of page.entries) records.set(`${resourceId}\n${record.id}`, record);
        cursor = page.nextCursor;
      } while (cursor);
      scopes[resourceId] = {
        sessions: await store.scopeCounter.get({ tenantId, resourceId, name: "sessions" }),
        changes: await store.scopeCounter.get({ tenantId, resourceId, name: "changes" }),
        invalidated: await store.listInvalidated(identity),
      };
    }
  } finally {
    stores.close();
  }
  const db = new Database(path, { readonly: true });
  try {
    const total = db.query("SELECT COUNT(*) AS n FROM semantic_memory").get().n;
    if (total !== records.size) throw new Error(`PackCheck: ${tenantId} exports ${records.size} of ${total} notes`);
    const marks = db
      .query("SELECT resource_id, thread_id, kind, id, value FROM memory_state WHERE kind <> 'dictionary' ORDER BY 1, 2, 3, 4")
      .all()
      .filter(({ id }) => id !== SLEEP_PACK_MARK);
    const edges = db
      .query(
        "SELECT m.resource_id, m.id, n.name FROM semantic_memory_assoc a JOIN semantic_memory m ON m.row_key = a.k JOIN semantic_memory_node n ON n.n = a.n ORDER BY 1, 2, 3",
      )
      .all();
    return { records, state: { scopes, marks, edges } };
  } finally {
    db.close();
  }
}

/** Records that differ or are on one side only, and whether everything else agrees. */
export function compareExports(packed, plain) {
  const ids = [...new Set([...packed.records.keys(), ...plain.records.keys()])];
  const text = (record) => (record === undefined ? undefined : JSON.stringify(record));
  const differing = ids.filter((id) => text(packed.records.get(id)) !== text(plain.records.get(id)));
  return {
    compared: ids.length,
    differing: differing.map((id) => id.replaceAll("\n", " ")),
    stateEqual: JSON.stringify(packed.state) === JSON.stringify(plain.state),
  };
}

// --- answers --------------------------------------------------------------------------------------------------------------

const firstLine = (text) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";

/** Every query of a persona: `{ set, key, resource, tool, args }`. */
export function queriesOf(persona, records) {
  const scopes = [...Map.groupBy(records.values(), (record) => record.resourceId)].map(([resourceId, own]) => ({
    resourceId,
    notes: own.map(noteOf),
  }));
  // P3 asks only about scopes something was folded in. Nothing is folded here, so each scope names a fold of no note at all.
  const decisions = scopes.map(() => ({ folds: [{ sourceId: "none" }], purges: [], carried: new Map() }));
  const { P2, P3 } = buildProbes(persona, scopes, decisions);
  const fallback = scopes.find(({ resourceId }) => resourceId.startsWith("projects/")).resourceId;
  const probes = [
    ["P2", P2],
    ["P3", P3],
  ].flatMap(([set, items]) => items.map(({ key, resource, query }) => ({ set, key, resource, tool: "memory.recall", args: { query } })));
  const notes = [...records.values()].flatMap(({ id, resourceId, text }) => {
    const resource = resourceId.startsWith("projects/") ? resourceId : fallback;
    const query = firstLine(text);
    if (query === "") throw new Error(`PackCheck: note ${id} has no text`);
    return [
      { set: "note", key: id, resource, tool: "memory.recall", args: { query } },
      { set: "archived", key: id, resource, tool: "memory.recall", args: { query, includeArchived: true } },
      { set: "read", key: id, resource, tool: "memory.read", args: { id } },
    ];
  });
  return [...probes, ...notes];
}

/** A store's tools with the arm's own long-term memory config. */
export async function openReader(path, tenantId) {
  const stores = await createSqliteMemoryStores({ path });
  const { ltm } = m3SystemConfig("full", { worker: "none/none", rehearsal: "none/none" });
  const tools = new Map();
  let calls = 0;
  return {
    /** The whole returned text. Equal call numbers on two copies give equal run ids. */
    async ask({ resource, tool: name, args }) {
      if (!tools.has(resource)) {
        const { fabric } = openFabric(stores.vectorStore, ltm, { tenantId, bindings: bindingsOf(resource) });
        tools.set(resource, new Map(fabric.tools().map((tool) => [tool.name, tool])));
      }
      const id = `pack-check-${++calls}`;
      const result = await tools.get(resource).get(name).execute(args, { sessionId: "pack-check", runId: id, toolCallId: id });
      return {
        text: (result.content ?? []).map((block) => block.text ?? "").join("\n"),
        value: JSON.stringify(result.value),
        failed: result.error !== undefined,
        found: (result.value?.hits?.length ?? 0) > 0 || result.value?.found === true,
      };
    },
    close: () => stores.close(),
  };
}

/** Every query on both copies. A difference is reported by hash and length. */
export async function compareAnswers(paths, tenantId, queries, { clock = FIXED_NOW } = {}) {
  const [packed, plain] = [await openReader(paths.packed, tenantId), await openReader(paths.plain, tenantId)];
  const sets = Object.fromEntries(ANSWER_SETS.map((set) => [set, { compared: 0, found: 0, failed: 0, valuesDiffering: 0, differing: [] }]));
  try {
    await withFixedClock(clock, async () => {
      for (const query of queries) {
        const [now, twin] = [await packed.ask(query), await plain.ask(query)];
        const set = sets[query.set];
        set.compared += 1;
        if (twin.found) set.found += 1;
        if (twin.failed || now.failed) set.failed += 1;
        if (now.value !== twin.value) set.valuesDiffering += 1;
        if (now.text !== twin.text || now.failed !== twin.failed)
          set.differing.push({
            persona: tenantId,
            key: query.key,
            packed: { sha256: sha256(now.text), chars: now.text.length },
            plain: { sha256: sha256(twin.text), chars: twin.text.length },
          });
      }
    });
  } finally {
    packed.close();
    plain.close();
  }
  return sets;
}

// --- one persona ------------------------------------------------------------------------------------------------------------

/** Copies a persona's pair into `root` and reads it. The packed copy and its twin stay there for the speed reading. */
export async function checkPersona(persona, root, options = {}) {
  mkdirSync(root, { recursive: true });
  const at = (name) => join(root, `${persona.id}-${name}.sqlite`);
  const copy = (name, path) => {
    copyFileSync(path, at(name));
    return at(name);
  };
  const { full, noSleep } = persona.paths;
  copy("packed", full);
  copy("plain", full);
  copy("nosleep", noSleep);
  await migrateStore(at("plain"));
  await migrateStore(at("nosleep"));
  const jobs = await packStore(at("packed"), persona.id);
  const forms = { packed: formsOf(at("packed")), plain: formsOf(at("plain")) };
  if (forms.plain.packed !== 0) throw new Error(`PackCheck: the twin of ${persona.id} holds packed notes`);

  const bytes = (path) => statSync(path).size;
  const file = {
    noSleep: { kept: bytes(noSleep), layout: bytes(at("nosleep")) },
    full: { kept: bytes(full), layout: bytes(at("plain")), packed: bytes(at("packed")) },
  };
  // Measuring rewrites the file, so it reads copies of what the product left.
  const used = (name, path) => measureStore(copy(`${name}-used`, path)).usedBytes;
  const size = {
    noSleep: { kept: used("nosleep-kept", noSleep), layout: used("nosleep", at("nosleep")) },
    full: { kept: used("full-kept", full), plain: used("plain", at("plain")), layout: used("packed", at("packed")) },
  };

  const [packed, plain] = [await exportStore(at("packed"), persona.id), await exportStore(at("plain"), persona.id)];
  const records = compareExports(packed, plain);
  const queries = queriesOf(persona, plain.records);
  const answers = await compareAnswers({ packed: at("packed"), plain: at("plain") }, persona.id, queries, options);
  return {
    id: persona.id,
    family: persona.family,
    half: persona.half,
    notes: forms.packed.notes,
    leftPlain: forms.packed.notes - forms.packed.packed,
    jobs,
    size,
    file,
    records,
    answers,
  };
}

// --- speed ------------------------------------------------------------------------------------------------------------------

/** Milliseconds of open, of a store's first recall, of every query after a fresh open, and of the same queries again. */
async function timeStore(path, tenantId, queries) {
  const started = performance.now();
  const reader = await openReader(path, tenantId);
  const open = performance.now() - started;
  const pass = async () => {
    const times = [];
    for (const query of queries) {
      const from = performance.now();
      await reader.ask(query);
      times.push(performance.now() - from);
    }
    return times;
  };
  try {
    const fresh = await pass();
    return { open: [open], first: [fresh[0]], fresh, again: await pass() };
  } finally {
    reader.close();
  }
}

/** Both copies of each store in turn; the one that goes first changes every round. The registered queries only. */
export async function timeStores(personas, root, { rounds = ROUNDS } = {}) {
  const all = { packed: {}, plain: {} };
  const pack = [];
  const own = {};
  for (const persona of personas) {
    const paths = { packed: join(root, `${persona.id}-packed.sqlite`), plain: join(root, `${persona.id}-plain.sqlite`) };
    const { records } = await exportStore(paths.plain, persona.id);
    const queries = queriesOf(persona, records)
      .filter(({ set }) => ["P2", "P3", "note"].includes(set))
      .map((query) => [sha256(`prism-223.1:${persona.id}:${query.set}:${query.key}`), query])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(0, TIMED_QUERIES)
      .map(([, query]) => query);
    const mine = { packed: [], plain: [] };
    // One unread round first: the process compiles the code on whichever copy goes first.
    for (let at = -1; at < rounds; at++) {
      const order = at % 2 === 0 ? ["packed", "plain"] : ["plain", "packed"];
      for (const form of order) {
        const times = await timeStore(paths[form], persona.id, queries);
        if (at < 0) continue;
        for (const [name, values] of Object.entries(times)) (all[form][name] ??= []).push(...values);
        mine[form].push(...times.fresh);
      }
      if (at < 0) continue;
      const again = join(root, `${persona.id}-timed.sqlite`);
      copyFileSync(paths.plain, again);
      const from = performance.now();
      await packStore(again, persona.id);
      pack.push(performance.now() - from);
    }
    own[persona.id] = {
      queries: queries.length,
      notes: records.size,
      packed: round(median(mine.packed), 3),
      plain: round(median(mine.plain), 3),
    };
  }
  const read = (name) => {
    const [packed, plain] = [median(all.packed[name]), median(all.plain[name])];
    const allowed = plain + Math.max(plain * SLOWER.share, SLOWER.ms);
    return {
      n: all.packed[name].length,
      packedMs: round(packed, 3),
      plainMs: round(plain, 3),
      changePercent: round(100 * (packed / plain - 1), 1),
      changeMs: round(packed - plain, 3),
      ...(name === "open" ? {} : { allowedMs: round(allowed, 3), within: packed <= allowed }),
    };
  };
  return {
    rounds,
    stores: own,
    recall: { fresh: read("fresh"), again: read("again"), first: read("first") },
    open: read("open"),
    packRun: { n: pack.length, medianMs: round(median(pack), 1), maxMs: round(Math.max(...pack), 1) },
  };
}

// --- growth -----------------------------------------------------------------------------------------------------------------

const GROWTH_SCOPE = Object.freeze({ tenantId: "growth", resourceId: "projects/growth", threadId: THREAD });
const GROWTH_SUITE = "longmemeval-m";
/** Notes of the grown store asked about, picked by hash: each recall reads one scope of 1,427 notes. */
const GROWTH_NOTES = 200;

/** The dated stream on SQLite, three ways. `rows` are normalised histories; the store files stay in `root`. */
export async function readGrowth(rows, root, options = {}) {
  mkdirSync(root, { recursive: true });
  const at = (name) => join(root, `growth-${name}.sqlite`);
  const arms = {
    base: { arm: "base" },
    plain: { arm: "sleep", sleepJobs: SLEEP_JOBS.filter((job) => job !== "pack") },
    nightly: { arm: "sleep" },
  };
  const out = { arms: {} };
  for (const [name, arm] of Object.entries(arms)) {
    const stores = await createSqliteMemoryStores({ path: at(name) });
    let report;
    try {
      report = await runGrowth({ ...options, ...arm, rows, vectorStore: stores.vectorStore, scope: GROWTH_SCOPE, detail: true });
    } finally {
      stores.close();
    }
    out.exchanges = report.exchanges;
    const file = statSync(at(name)).size;
    copyFileSync(at(name), at(`${name}-used`));
    out.arms[name] = {
      forms: formsOf(at(name)),
      fileBytes: file,
      usedBytes: measureStore(at(`${name}-used`)).usedBytes,
      months: Object.fromEntries(
        Object.entries(report.snapshots).map(([month, { accuracy, archivedInclusiveAccuracy, retrieval, questions }]) => [
          month,
          { accuracy, archivedInclusiveAccuracy, ...retrieval, questions },
        ]),
      ),
      ...(report.sleep ? { sleeps: report.sleep.sleeps, sleepMs: report.sleep.millis, packed: report.sleep.written.pack ?? 0 } : {}),
    };
  }
  // Month 12, a full Sleep every night against the monthly `forget`: what Z3's retrieval test reads.
  const paired = (metric) => {
    const values = (name) =>
      out.arms[name].months[12].questions.map((question, index) => ({
        id: `${index}:${question.id}`,
        cluster: `${index}:${question.id}`,
        value: Number(question[metric]),
      }));
    const { diff, ci95 } = pairedClusterPermutation(values("base"), values("nightly"), { iterations: 10_000, seed: 7 });
    return {
      model: "offline",
      n: values("base").length,
      estimate: round(100 * diff),
      ciLow: round(100 * ci95[0]),
      ciHigh: round(100 * ci95[1]),
    };
  };
  out.retrieval = { metric: "allRequired", models: [paired("allRequired")] };
  out.sameWithAndWithoutPack = JSON.stringify(out.arms.plain.months) === JSON.stringify(out.arms.nightly.months);

  // The same store packed once, against itself: every record, and a sample of its notes.
  copyFileSync(at("plain"), at("packed"));
  await packStore(at("packed"), GROWTH_SCOPE.tenantId);
  const [packed, plain] = [await exportStore(at("packed"), "growth"), await exportStore(at("plain"), "growth")];
  const { differing, ...records } = compareExports(packed, plain);
  const asked = new Set(
    [...plain.records.values()]
      .map(({ id }) => [sha256(`prism-223.1:growth:${id}`), id])
      .sort()
      .slice(0, GROWTH_NOTES)
      .map(([, id]) => id),
  );
  const persona = { id: "growth", sessions: [] };
  const queries = queriesOf(persona, plain.records).filter(({ set, key }) => set === "read" || asked.has(key));
  const answers = await compareAnswers({ packed: at("packed"), plain: at("plain") }, "growth", queries);
  copyFileSync(at("packed"), at("packed-used"));
  out.once = {
    fileBytes: statSync(at("packed")).size,
    usedBytes: measureStore(at("packed-used")).usedBytes,
    records: { ...records, differing: differing.length },
    answers: Object.fromEntries(Object.entries(answers).map(([set, one]) => [set, { ...one, differing: one.differing.length }])),
  };
  out.speed = await timeStores([persona], root, { rounds: 3 });
  for (const arm of Object.values(out.arms)) for (const month of Object.values(arm.months)) delete month.questions;
  return out;
}

async function loadGrowthRows() {
  const raw = await loadDataset(GROWTH_SUITE, {
    fetch: () => {
      throw new Error(`PackCheck: ${GROWTH_SUITE} is not cached`);
    },
  });
  return normalizeDataset(raw, GROWTH_SUITE).slice(0, 3);
}

// --- summary ----------------------------------------------------------------------------------------------------------------

const saved = (from, to) => round(100 * (1 - to / from));

/** Bytes per family and half, summed over its stores. Percentages are what is saved: positive is smaller. */
export function sizeTable(results) {
  const table = {};
  for (const family of Object.keys(FAMILIES))
    for (const half of ["dev", "confirm", "both"]) {
      const rows = results.filter((row) => row.family === family && (half === "both" || row.half === half));
      if (!rows.length) continue;
      const sum = (kind, arm, form) => rows.reduce((total, row) => total + row[kind][arm][form], 0);
      const used = {
        noSleepKept: sum("size", "noSleep", "kept"),
        noSleep: sum("size", "noSleep", "layout"),
        sleepKept: sum("size", "full", "kept"),
        sleepPlain: sum("size", "full", "plain"),
        sleepPacked: sum("size", "full", "layout"),
      };
      const file = {
        noSleepKept: sum("file", "noSleep", "kept"),
        noSleep: sum("file", "noSleep", "layout"),
        sleepKept: sum("file", "full", "kept"),
        sleepPlain: sum("file", "full", "layout"),
        sleepPacked: sum("file", "full", "packed"),
      };
      (table[family] ??= {})[half] = {
        pairs: rows.length,
        notes: rows.reduce((total, row) => total + row.notes, 0),
        used,
        file,
        savedVsNoSleep: saved(used.noSleep, used.sleepPacked),
        savedVsUnpacked: saved(used.sleepPlain, used.sleepPacked),
        layoutSavedNoSleep: saved(used.noSleepKept, used.noSleep),
        layoutSavedSleep: saved(used.sleepKept, used.sleepPlain),
        fileSavedVsNoSleep: saved(file.noSleep, file.sleepPacked),
        fileSavedVsKept: saved(file.sleepKept, file.sleepPacked),
        storesLargerThanNoSleep: rows.filter((row) => row.size.full.layout > row.size.noSleep.layout).length,
      };
    }
  return table;
}

/** All answers and records, and the decision rules of design-2.md read literally. */
export function summarize(results, speed, retrieval) {
  const answers = Object.fromEntries(
    ANSWER_SETS.map((set) => {
      const rows = results.map((result) => result.answers[set]);
      const total = (key) => rows.reduce((sum, row) => sum + row[key], 0);
      const differing = rows.flatMap((row) => row.differing);
      return [
        set,
        {
          compared: total("compared"),
          found: total("found"),
          failed: total("failed"),
          differing: differing.length,
          valuesDiffering: total("valuesDiffering"),
          examples: differing.slice(0, 20),
        },
      ];
    }),
  );
  const count = (key) => Object.values(answers).reduce((sum, set) => sum + set[key], 0);
  const records = {
    compared: results.reduce((sum, { records: one }) => sum + one.compared, 0),
    differing: results.reduce((sum, { records: one }) => sum + one.differing.length, 0),
    storesWithOtherState: results.filter(({ records: one }) => !one.stateEqual).map(({ id }) => id),
  };
  const sizes = results.map(({ id, family, half, size }) => ({ id, family, half, noSleep: size.noSleep, full: size.full }));
  const criteria = m5PackEvidence({
    sizes,
    retrieval,
    answers: { compared: count("compared"), differing: count("differing") },
    records: { compared: records.compared, differing: records.differing },
  });
  const used = m5UsedBytes(sizes);
  const floors = { recurring: 10, w: 10, scale: 0 };
  const rules = {
    size: Object.fromEntries(
      Object.entries(floors).map(([family, floor]) => [
        family,
        { floor, worseHalf: round(used[family]?.value), pass: used[family]?.value >= floor },
      ]),
    ),
    answers: { ...{ compared: count("compared"), differing: count("differing") }, pass: count("compared") > 0 && count("differing") === 0 },
    records: { compared: records.compared, differing: records.differing, pass: records.compared > 0 && records.differing === 0 },
    ...(speed ? { speed: { ...speed.recall.fresh, pass: speed.recall.fresh.within && speed.recall.again.within } } : {}),
  };
  const pass = [...Object.values(rules.size), rules.answers, rules.records, ...(speed ? [rules.speed] : [])].every((rule) => rule.pass);
  const whole = speed !== undefined && results.length === PAIRS;
  return {
    result: whole ? (pass ? "pass" : "miss") : "incomplete",
    rules,
    sizes: sizeTable(results),
    answers,
    records,
    criteria: criteria.verdicts,
  };
}

const FAMILY_NAME = { recurring: "Recurring", w: "W1-W4", scale: "Scale" };
const HALF_NAME = { dev: "development", confirm: "confirmation", both: "both" };
const kib = (bytes) => Math.round(bytes / 1024).toLocaleString("en-US");

function renderGrowth(growth, speedRow) {
  const label = { base: "Monthly `forget` only", plain: "Sleep every night, no `pack`", nightly: "Sleep every night, with `pack`" };
  const { once, speed } = growth;
  const total = (key) => Object.values(once.answers).reduce((sum, set) => sum + set[key], 0);
  return `
## Growth stream on SQLite: ${growth.exchanges} exchanges in one scope, twelve months

| Arm | File, KiB | Used, KiB | Month 1 all-required | Month 6 | Month 12 | Month 12 recall@32 | Sleeps | Sleep time, s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${Object.entries(growth.arms)
  .map(
    ([name, arm]) =>
      `| ${label[name]} | ${kib(arm.fileBytes)} | ${kib(arm.usedBytes)} | ${[1, 6, 12].map((month) => arm.months[month].allRequired).join(" | ")} | ${arm.months[12].candidateRecall32} | ${arm.sleeps ?? 12} | ${arm.sleepMs === undefined ? "not timed" : round(arm.sleepMs / 1000, 1)} |`,
  )
  .join("\n")}
| The unpacked store, packed once at the end | ${kib(once.fileBytes)} | ${kib(once.usedBytes)} | | | | | | |

Every question's reading is ${growth.sameWithAndWithoutPack ? "the same" : "**not the same**"} with and without \`pack\` at months 1, 6 and 12. Packed once against unpacked: ${once.records.differing} of ${once.records.compared} records and
${total("differing")} of ${total("compared")} answers differ.

| One scope of ${growth.exchanges} notes, median ms | Reads | Unpacked | Packed | Change | Limit, for scale only |
| --- | ---: | ---: | ---: | ---: | --- |
${speedRow("`memory.recall`, every query once after opening", speed.recall.fresh)}
${speedRow("`memory.recall`, the same queries again", speed.recall.again)}
${speedRow("The first recall after opening", speed.recall.first)}
${speedRow("Opening the store", speed.open)}
`;
}

export function renderMarkdown(out) {
  const { summary, speed, growth } = out;
  const rows = Object.entries(summary.sizes).flatMap(([family, halves]) =>
    Object.entries(halves).map(([half, row]) => ({ family, half, row })),
  );
  const name = ({ family, half }) => `${FAMILY_NAME[family]}, ${HALF_NAME[half]}`;
  const verdict = (pass) => (pass ? "pass" : "**miss**");
  const speedRow = (label, read) =>
    `| ${label} | ${read.n} | ${read.plainMs} | ${read.packedMs} | ${read.changePercent}% (${read.changeMs} ms) | ${read.allowedMs === undefined ? "none" : `${read.allowedMs}: ${verdict(read.within)}`} |`;
  return `# The built pack job, read offline (plan 223.1 Task 8)

Written by \`scripts/memory-bench/pack-check.mjs --write\`. ${out.personas} store pairs of run \`nem3d\`, copies only, kept files unchanged. No
model call. Result against \`design-2.md\`: **${summary.result}**.

| Rule | Limit | Read | |
| --- | --- | --- | --- |
${Object.entries(summary.rules.size)
  .map(
    ([family, rule]) =>
      `| Size, ${FAMILY_NAME[family]}, worse half | at least ${rule.floor}% saved | ${rule.worseHalf}% | ${verdict(rule.pass)} |`,
  )
  .join("\n")}
| Answers that differ | 0 | ${summary.rules.answers.differing} of ${summary.rules.answers.compared} | ${verdict(summary.rules.answers.pass)} |
| Exported records that differ | 0 | ${summary.rules.records.differing} of ${summary.rules.records.compared} | ${verdict(summary.rules.records.pass)} |
${summary.rules.speed ? `| Median \`memory.recall\`, largest scale stores | ${summary.rules.speed.allowedMs} ms | ${summary.rules.speed.packedMs} ms | ${verdict(summary.rules.speed.pass)} |` : ""}

## Size: used pages after a rewrite, KiB

"Saved" is the packed Sleep store against the paired no-Sleep store, both in the new layout.

| Stores | Pairs | No-Sleep | Sleep, unpacked | Sleep, packed | **Saved** | Saved by packing alone | Pairs where Sleep is larger |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (entry) =>
      `| ${name(entry)} | ${entry.row.pairs} | ${kib(entry.row.used.noSleep)} | ${kib(entry.row.used.sleepPlain)} | ${kib(entry.row.used.sleepPacked)} | **${entry.row.savedVsNoSleep}%** | ${entry.row.savedVsUnpacked}% | ${entry.row.storesLargerThanNoSleep} |`,
  )
  .join("\n")}

## The layout alone: schema 7 to schema 8, used pages, KiB. Not credited to Sleep

| Stores | No-Sleep, schema 7 | No-Sleep, schema 8 | Saved | Sleep, schema 7 | Sleep, schema 8 | Saved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (entry) =>
      `| ${name(entry)} | ${kib(entry.row.used.noSleepKept)} | ${kib(entry.row.used.noSleep)} | ${entry.row.layoutSavedNoSleep}% | ${kib(entry.row.used.sleepKept)} | ${kib(entry.row.used.sleepPlain)} | ${entry.row.layoutSavedSleep}% |`,
  )
  .join("\n")}

## The file as the product leaves it, KiB, with no rewrite of ours

| Stores | Sleep, as kept (schema 7) | No-Sleep, opened | Sleep, opened | Sleep, packed | Saved vs no-Sleep | Saved vs the kept file |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows
  .map(
    (entry) =>
      `| ${name(entry)} | ${kib(entry.row.file.sleepKept)} | ${kib(entry.row.file.noSleep)} | ${kib(entry.row.file.sleepPlain)} | ${kib(entry.row.file.sleepPacked)} | ${entry.row.fileSavedVsNoSleep}% | ${entry.row.fileSavedVsKept}% |`,
  )
  .join("\n")}

## Answers, packed against unpacked

The whole returned text, character for character. \`Date\` stood still at ${out.clock} for both copies; nothing else was
frozen or normalised. "Structured" is the tool's JSON value beside the text; it does not decide.

| Set | Compared | Found something | Tool errors | Text differs | Structured differs |
| --- | ---: | ---: | ---: | ---: | ---: |
${Object.entries(summary.answers)
  .map(([set, row]) => `| ${set} | ${row.compared} | ${row.found} | ${row.failed} | ${row.differing} | ${row.valuesDiffering} |`)
  .join("\n")}

\`archived\` (first line with \`includeArchived\`) and \`read\` (\`memory.read\`) are beyond the registered sets. Stores whose counters, invalidations,
marks or association edges differ: ${summary.records.storesWithOtherState.length ? summary.records.storesWithOtherState.join(", ") : "none"} (the job's own status mark apart). Notes left plain by the job: ${out.leftPlain}.
${
  speed
    ? `
## Speed, median ms

${Object.keys(speed.stores).length} scale stores with the most notes (${Object.entries(speed.stores)
        .map(([id, own]) => `${id}: ${own.notes}`)
        .join(
          ", ",
        )}), ${speed.rounds} rounds of up to 60 registered queries a store, the copies in turn, load average ${out.load.join(" / ")} on ${out.cores} cores.

| | Reads | Unpacked | Packed | Change | Limit |
| --- | ---: | ---: | ---: | ---: | --- |
${speedRow("`memory.recall`, every query once after opening", speed.recall.fresh)}
${speedRow("`memory.recall`, the same queries again", speed.recall.again)}
${speedRow("The first recall after opening (reported apart)", speed.recall.first)}
${speedRow("Opening the store", speed.open)}

One pack of a whole store: median ${speed.packRun.medianMs} ms, at most ${speed.packRun.maxMs} ms (${speed.packRun.n} runs).
`
    : ""
}${growth ? renderGrowth(growth, speedRow) : ""}
## Criteria rows

${Object.values(summary.criteria)
  .map(
    (row) =>
      `- ${row.row}: \`${row.status}\` (${row.tests.map((test) => `${test.id} ${test.pass === null ? "not read" : test.pass ? "pass" : "miss"}`).join(", ")})`,
  )
  .join("\n")}

Z3's retrieval test reads the growth stream's 16 questions at month 12, nightly Sleep against the monthly \`forget\`. It is not one of design-2's rules.
`;
}

// --- running -----------------------------------------------------------------------------------------------------------------

/** The registered design, its hash checked. */
export function checkDesign(dir = EVIDENCE) {
  const [expected] = readFileSync(join(dir, "design-2.sha256"), "utf8").split(/\s+/);
  if (fileHash(join(dir, "design-2.md")) !== expected) throw new Error("PackCheck: design-2.md no longer matches design-2.sha256");
  return expected;
}

/** All kept personas with their registered half. */
function keptPersonas() {
  return Object.entries(FAMILIES).flatMap(([family, { dir, files }]) => {
    const ids = readdirSync(join(KEPT, dir, "full"))
      .filter((file) => files.test(file))
      .map((file) => file.slice(0, -".sqlite".length));
    return Object.entries(splitHalves(ids)).flatMap(([half, own]) => own.map((id) => ({ id, family, half })));
  });
}
const personaOf = ({ half, ...own }) => ({ ...keptPersona(own), half });

function inPool(personas, root, options) {
  const queue = [...personas];
  const results = [];
  return new Promise((resolve, reject) => {
    const workers = Array.from(
      { length: Math.min(WORKERS, personas.length) },
      () => new Worker(new URL(import.meta.url), { workerData: { root, options } }),
    );
    const stop = (settle, value) => {
      for (const worker of workers) worker.terminate();
      settle(value);
    };
    for (const worker of workers) {
      const next = () => queue.length && worker.postMessage(queue.shift());
      worker.on("error", (error) => stop(reject, error));
      worker.on("message", ({ error, result }) => {
        if (error) return stop(reject, new Error(error));
        results.push(result);
        if (results.length === personas.length) stop(resolve, results);
        else next();
      });
      next();
    }
  });
}

function serve() {
  // consolidate-sim.mjs, imported here, listens in every worker for its own messages.
  parentPort.removeAllListeners("message");
  parentPort.on("message", async (persona) => {
    try {
      parentPort.postMessage({ result: await checkPersona(personaOf(persona), workerData.root, workerData.options) });
    } catch (error) {
      parentPort.postMessage({ error: `${persona.id}: ${error.stack}` });
    }
  });
}

async function main() {
  const { values: args } = parseArgs({
    options: { write: { type: "boolean" }, personas: { type: "string" }, "live-clock": { type: "boolean" } },
  });
  const design = checkDesign();
  let personas = keptPersonas();
  if (personas.length !== PAIRS) throw new Error(`PackCheck: ${personas.length} kept pairs, not the registered ${PAIRS}`);
  if (args.write && (args.personas || args["live-clock"])) throw new Error("PackCheck: --write takes every persona under the fixed clock");
  if (args.personas) {
    const only = args.personas.split(",");
    personas = personas.filter(({ id }) => only.includes(id));
    if (personas.length !== only.length) throw new Error("PackCheck: an unknown persona");
  }
  const paths = personas.flatMap((persona) => Object.values(personaOf(persona).paths));
  const stores = paths.map((path) => [path, fileHash(path)]);
  const root = join(WORK, `pack-check-${process.pid}`);
  const started = performance.now();
  const results = await inPool(personas, root, args["live-clock"] ? { clock: undefined, live: true } : {});
  const order = new Map(personas.map(({ id }, at) => [id, at]));
  results.sort((a, b) => order.get(a.id) - order.get(b.id));

  const scale = results.filter(({ family }) => family === "scale").sort((a, b) => b.notes - a.notes || (a.id < b.id ? -1 : 1));
  const timed = scale.slice(0, Math.ceil(scale.length / 4)).map(({ id }) => personaOf(personas.find((persona) => persona.id === id)));
  const { availableParallelism, loadavg } = await import("node:os");
  const load = loadavg().map((value) => round(value, 1));
  const speed = timed.length && !args["live-clock"] ? await timeStores(timed, root) : undefined;
  const growth = args.write ? await readGrowth(await loadGrowthRows(), root) : undefined;
  for (const [path, hash] of stores)
    if (fileHash(path) !== hash) throw new Error(`PackCheck: a kept store changed during the run: ${path}`);

  const out = {
    plan: "223.1",
    task: 8,
    design,
    checker: fileHash(new URL(import.meta.url).pathname),
    stores: sha256(JSON.stringify(stores.map(([, hash]) => hash))),
    storesUnchanged: true,
    clock: args["live-clock"] ? "live" : new Date(FIXED_NOW).toISOString(),
    personas: results.length,
    leftPlain: results.reduce((sum, { leftPlain }) => sum + leftPlain, 0),
    load,
    cores: availableParallelism(),
    summary: summarize(results, speed, growth?.retrieval),
    ...(speed ? { speed } : {}),
    ...(growth ? { growth } : {}),
    perPersona: results.map(({ answers, records, ...row }) => ({
      ...row,
      records: { ...records, differing: records.differing.length },
      answers: Object.fromEntries(Object.entries(answers).map(([set, one]) => [set, [one.compared, one.differing.length]])),
    })),
  };
  console.error(
    `${results.length} personas in ${round((performance.now() - started) / 1000, 1)} s; kept stores unchanged; copies in ${root}`,
  );
  if (args.write) {
    writeFileSync(join(EVIDENCE, "product.json"), `${JSON.stringify(out, null, 2)}\n`);
    writeFileSync(join(EVIDENCE, "product.md"), renderMarkdown(out));
  }
  console.log(renderMarkdown(out));
  if (out.summary.result === "miss") process.exitCode = 1;
}

if (!isMainThread && parentPort && workerData?.root) serve();
else if (import.meta.main) await main();
