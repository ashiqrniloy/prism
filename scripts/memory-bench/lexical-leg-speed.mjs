#!/usr/bin/env bun
// Plan 219.3 Task 9: the lexical leg's full read against its slim read, timed in one run on the same stores.
//
//   bun scripts/memory-bench/lexical-leg-speed.mjs [--notes 10000,100000] [--queries 200] [--top-k 32]
//       [--postgres-url postgres://…] [--output docs/_evidence/memory-bench/219.3/lexical-leg-speed.json]
//
// Seeded synthetic notes (a Zipf-like vocabulary, fabric metadata of bench size) are written once per size. Each query
// runs through `queryLexical` twice, full (the store without `lexicalMatch`) and slim, alternating which goes first; the
// two results must be equal or the run fails. Reported: p50/p95 per read, the matched-row counts, and the gain.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { queryLexical } from "@arnilo/prism-memory-system/core";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";

const { values } = parseArgs({
  options: {
    notes: { type: "string", default: "10000,100000" },
    queries: { type: "string", default: "200" },
    "top-k": { type: "string", default: "32" },
    "postgres-url": { type: "string" },
    output: { type: "string" },
  },
});
const sizes = values.notes.split(",").map(Number);
const queryCount = Number(values.queries);
const topK = Number(values["top-k"]);
const scope = { tenantId: "t", resourceId: "speed", threadId: "bench" };

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const VOCABULARY = Array.from({ length: 8000 }, (_, index) => `term${index.toString(36)}`);
const wordOf = (next) => VOCABULARY[Math.floor(next() ** 2.2 * VOCABULARY.length)];

function* notes(count) {
  const next = seeded(7);
  for (let index = 0; index < count; index += 1) {
    const words = Array.from({ length: 40 + Math.floor(next() * 80) }, () => wordOf(next));
    yield {
      ...scope,
      id: `n${index}`,
      text: words.join(" "),
      embedding: [],
      sequence: index,
      createdAt: "2026-12-06T00:00:00.000Z",
      metadata: {
        status: "verified",
        fabric: {
          v: 1,
          kind: "fact",
          keywords: [wordOf(next), wordOf(next)],
          tags: [wordOf(next)],
          context: "operations",
          path: `notes/${index}.md`,
          uses: [{ s: index }],
        },
      },
    };
  }
}

function queries() {
  const next = seeded(11);
  return Array.from({ length: queryCount }, () => [...new Set(Array.from({ length: 3 + Math.floor(next() * 4) }, () => wordOf(next)))]);
}

const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.min(samples.length - 1, Math.ceil(samples.length * p) - 1)];
const round = (value) => Math.round(value * 100) / 100;

async function fill(store, count) {
  let batch = [];
  for (const record of notes(count)) {
    batch.push(record);
    if (batch.length === 1000) {
      await store.upsert(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await store.upsert(batch);
}

async function measure(name, store, count) {
  const full = { ...store, lexicalMatch: undefined };
  const list = queries();
  const matched = [];
  for (const terms of list) matched.push((await store.lexicalMatch({ ...scope, terms })).length);
  // One warm-up pass of each read.
  for (const terms of list) {
    await queryLexical(full, { ...scope, terms, topK });
    await queryLexical(store, { ...scope, terms, topK });
  }
  const times = { full: [], slim: [] };
  for (const [index, terms] of list.entries()) {
    const order = index % 2 === 0 ? ["full", "slim"] : ["slim", "full"];
    const results = {};
    for (const read of order) {
      const started = performance.now();
      results[read] = await queryLexical(read === "full" ? full : store, { ...scope, terms, topK });
      times[read].push(performance.now() - started);
    }
    assert.deepEqual(results.slim, results.full, `slim and full reads differ on [${terms.join(" ")}]`);
  }
  const row = {
    store: name,
    notes: count,
    queries: list.length,
    topK,
    matchedP50: percentile(matched, 0.5),
    matchedP95: percentile(matched, 0.95),
    fullP50Ms: round(percentile(times.full, 0.5)),
    fullP95Ms: round(percentile(times.full, 0.95)),
    slimP50Ms: round(percentile(times.slim, 0.5)),
    slimP95Ms: round(percentile(times.slim, 0.95)),
  };
  row.gainP50 = round(1 - row.slimP50Ms / row.fullP50Ms);
  row.gainP95 = round(1 - row.slimP95Ms / row.fullP95Ms);
  console.log(JSON.stringify(row));
  return row;
}

const rows = [];
for (const count of sizes) {
  const dir = mkdtempSync(join(tmpdir(), "prism-lexical-speed-"));
  const sqlite = await createSqliteMemoryStores({ path: join(dir, "memory.sqlite") });
  try {
    await fill(sqlite.vectorStore, count);
    rows.push(await measure("sqlite", sqlite.vectorStore, count));
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
  if (values["postgres-url"]) {
    const { Pool } = await import("pg");
    const { createPostgresVectorStore } = await import("@arnilo/prism-memory-system/core/postgres");
    const pool = new Pool({ connectionString: values["postgres-url"], max: 4 });
    const schema = `prism_speed_${Date.now().toString(36)}`;
    const store = await createPostgresVectorStore({ pool, schema });
    try {
      await fill(store, count);
      // Planner statistics, as autovacuum would have them on a live store: without them the by-id read scans the scope.
      await pool.query(`ANALYZE "${schema}"."semantic_memory"`);
      rows.push(await measure("postgres", store, count));
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }
}

const report = {
  kind: "memory-lexical-leg-speed",
  plan: "219.3 Task 9",
  machine: { platform: platform(), release: release(), cpu: cpus()[0]?.model, cores: cpus().length, bun: Bun.version },
  rows,
};
if (values.output) writeFileSync(values.output, `${JSON.stringify(report, null, 2)}\n`);
