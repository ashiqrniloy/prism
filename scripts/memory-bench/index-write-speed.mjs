#!/usr/bin/env bun
// Plan 219.3 Task 10: a single-note markdown-store write with `index.md` written each batch against the coalesced
// write (`indexWrite: { coalesceMs }`), timed in one run on two copies of the same tree.
//
//   bun scripts/memory-bench/index-write-speed.mjs [--notes 5000,20000,50000] [--writes 200] [--coalesce-ms 1000]
//       [--output docs/_evidence/memory-bench/219.3/index-write-speed.json]
//
// Notes are seeded once per size with the production codec, the tree is copied, and both stores are opened. Each write
// upserts one existing note, alternating which store goes first. A deferred index write that the interval releases
// mid-run is paid by the next write and is counted. After `flush()` the two `index.md` files must be byte-equal, or the
// run fails.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { noteRelPath } from "../../packages/memory/core/src/fabric/layout.ts";
import { renderNoteFile } from "../../packages/memory/core/src/fabric/okf.ts";

const { values } = parseArgs({
  options: {
    notes: { type: "string", default: "5000,20000,50000" },
    writes: { type: "string", default: "200" },
    "coalesce-ms": { type: "string", default: "1000" },
    output: { type: "string" },
  },
});
const sizes = values.notes.split(",").map(Number);
const writeCount = Number(values.writes);
const coalesceMs = Number(values["coalesce-ms"]);
const scope = { tenantId: "synthetic", resourceId: "scale", threadId: "bench" };
const record = (i, revision = 0) => ({
  ...scope,
  id: `n${String(i).padStart(11, "0")}`,
  sequence: i + 1,
  createdAt: "2026-10-19T00:00:00.000Z",
  embedding: [],
  text: `Synthetic project ${i} uses protocol${i % 100} for deployment. Revision ${revision} keeps a weekly release schedule.`,
  metadata: { fabric: { v: 1, kind: "fact", tags: [`protocol${i % 100}`] } },
});
const percentile = (samples, p) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];
const round = (value) => Math.round(value * 100) / 100;

const results = [];
for (const notes of sizes) {
  const base = mkdtempSync(join(tmpdir(), "prism-index-write-"));
  try {
    const eachRoot = join(base, "each");
    for (let i = 0; i < notes; i++) {
      const path = join(eachRoot, noteRelPath({ ...record(i), kind: "fact", archived: false }));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, renderNoteFile(record(i)));
    }
    const coalescedRoot = join(base, "coalesced");
    cpSync(eachRoot, coalescedRoot, { recursive: true });
    // The open's reconcile is bounded (`limits.rebuildMs`): pass again until every seeded note is indexed.
    const openFull = async (options) => {
      const store = await createMarkdownMemoryStores(options);
      for (let pass = 0; (await store.vectorStore.countByThread(scope)) !== notes; pass++) {
        assert.ok(pass < notes, "reconcile made no progress");
        await store.reconcile();
      }
      return store;
    };
    const each = await openFull({ root: eachRoot });
    const coalesced = await openFull({ root: coalescedRoot, indexWrite: { coalesceMs } });
    const samples = { each: [], coalesced: [] };
    const totals = { each: 0, coalesced: 0 };
    const time = async (name, store, note) => {
      const start = performance.now();
      await store.vectorStore.upsert([note]);
      const elapsed = performance.now() - start;
      samples[name].push(elapsed);
      totals[name] += elapsed;
    };
    for (let write = 0; write < writeCount; write++) {
      const note = record((write * 7919) % notes, write + 1);
      if (write % 2 === 0) {
        await time("each", each, note);
        await time("coalesced", coalesced, note);
      } else {
        await time("coalesced", coalesced, note);
        await time("each", each, note);
      }
    }
    const flushStart = performance.now();
    await coalesced.flush();
    const flushMs = performance.now() - flushStart;
    totals.coalesced += flushMs;
    await each.close();
    await coalesced.close();
    const equal = readFileSync(join(eachRoot, "index.md"), "utf8") === readFileSync(join(coalescedRoot, "index.md"), "utf8");
    if (!equal) {
      // Keep both files for a diff; the assertion below fails the run.
      const keep = mkdtempSync(join(tmpdir(), "prism-index-diff-"));
      cpSync(join(eachRoot, "index.md"), join(keep, "each.md"));
      cpSync(join(coalescedRoot, "index.md"), join(keep, "coalesced.md"));
      console.error(`index.md files kept in ${keep}`);
    }
    assert.ok(equal, `index.md differs between modes at ${notes} notes`);
    const row = {
      notes,
      writes: writeCount,
      eachBatch: { p50Ms: round(percentile(samples.each, 0.5)), p95Ms: round(percentile(samples.each, 0.95)), totalMs: round(totals.each) },
      coalesced: {
        p50Ms: round(percentile(samples.coalesced, 0.5)),
        p95Ms: round(percentile(samples.coalesced, 0.95)),
        totalMs: round(totals.coalesced),
        finalFlushMs: round(flushMs),
      },
      indexBytes: readFileSync(join(eachRoot, "index.md")).length,
      indexMdEqual: equal,
    };
    results.push(row);
    console.log(JSON.stringify(row));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const report = {
  plan: "219.3",
  task: 10,
  measuredAt: new Date().toISOString(),
  runtime: { bun: Bun.version, platform: platform(), release: release(), cpu: cpus()[0]?.model, tmpdir: tmpdir() },
  coalesceMs,
  results,
};
if (values.output) writeFileSync(values.output, `${JSON.stringify(report, null, 2)}\n`);
