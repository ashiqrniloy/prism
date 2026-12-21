/**
 * Plan 221 Task 7 (gate M-5, row Z2 and the performance report): the notes Sleep wrote in the `full` arm's kept
 * persona stores (`PRISM_MEMORY_BENCH_KEEP_STORES`), counted by kind and status (the verified share), and the semantic
 * ones (fact, decision, preference) judged by the development claim panel (Haiku 5.5 and Ergo 1.0, uncalibrated)
 * against the episodes they cite. The file written holds ids, counts and labels only; no note text.
 *
 *   bun scripts/memory-bench/m5-claims.mjs --stores <keep dir> [--offline] [--sample 60]
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { M5_CLAIMS_FILE } from "./m5-evidence.mjs";
import { CLAIM_JUDGE_INPUT_BOUND, createClaimPanel, judgeClaims, openClaimJudges, summarizeGroup } from "./ontology-audit.mjs";
import { M5_PANEL } from "./sleep-gate.mjs";

const SEMANTIC = new Set(["fact", "decision", "preference"]);
const hex = (text) => createHash("sha256").update(text).digest("hex");

function storesUnder(dir) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".sqlite")) out.push(path);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

/** Every Sleep-written note of the stores whose path names the `full` arm, with the texts of the notes it cites. */
export function readSleepNotes(dir, { arm = "full" } = {}) {
  const notes = [];
  for (const path of storesUnder(dir).filter((path) => relative(dir, path).split("/").includes(arm))) {
    const db = new Database(path, { readonly: true });
    try {
      const rows = db.query("select tenant_id, resource_id, id, text, record from semantic_memory").all();
      const texts = new Map(rows.map((row) => [`${row.tenant_id}|${row.resource_id}|${row.id}`, row.text]));
      for (const row of rows) {
        const record = JSON.parse(row.record);
        const metadata = record.metadata ?? {};
        if (metadata.generated?.by !== "sleep") continue;
        const cites = (metadata.fabric?.links ?? metadata.links ?? [])
          .filter((link) => link.relation === "evidence")
          .map((link) => link.id);
        notes.push({
          id: `${relative(dir, path)}|${row.resource_id}|${row.id}`,
          store: relative(dir, path),
          kind: metadata.fabric?.kind ?? "unknown",
          status: metadata.status ?? "unknown",
          text: row.text,
          cites,
          notes: cites.map((id) => texts.get(`${row.tenant_id}|${row.resource_id}|${id}`) ?? null),
        });
      }
    } finally {
      db.close();
    }
  }
  return notes;
}

/** Counts by kind and status, and the verified share. */
export function sleepWriteStatus(notes) {
  const byKind = {};
  const byStatus = {};
  for (const note of notes) {
    byKind[note.kind] = (byKind[note.kind] ?? 0) + 1;
    byStatus[note.status] = (byStatus[note.status] ?? 0) + 1;
  }
  return {
    writes: notes.length,
    stores: new Set(notes.map((note) => note.store)).size,
    byKind,
    byStatus,
    verifiedShare: notes.length ? Number(((byStatus.verified ?? 0) / notes.length).toFixed(4)) : null,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      stores: { type: "string" },
      sample: { type: "string", default: "60" },
      offline: { type: "boolean", default: false },
      out: { type: "string", default: M5_CLAIMS_FILE },
      // Plan 222 Task 2: re-score Z2 once on the calibrated K-1 panel (development evidence, written to another --out).
      judges: { type: "string" },
      calibration: { type: "string" },
    },
  });
  const refs = values.judges ? values.judges.split(",") : [...M5_PANEL];
  if (values.judges && !values.calibration)
    throw new Error("MemoryBenchArguments: --judges re-scores on a calibrated panel and needs --calibration <claim-calibration.json>");
  if (!values.stores) throw new Error("MemoryBenchArguments: --stores <keep dir> is required");
  const notes = readSleepNotes(values.stores);
  const status = sleepWriteStatus(notes);
  const semantic = notes
    .filter((note) => SEMANTIC.has(note.kind))
    .sort((a, b) => hex(`prism-221-z2:${a.id}`).localeCompare(hex(`prism-221-z2:${b.id}`)))
    .slice(0, Number(values.sample));
  let summary = null;
  let usage = null;
  if (!values.offline && semantic.length) {
    const calls = semantic.length * refs.length * 2;
    // Each request reserves the judge's whole context window up front; spend is far less.
    const judges = await openClaimJudges({ refs, calls, limits: { inputTokens: calls * 3 * CLAIM_JUDGE_INPUT_BOUND } });
    try {
      const rows = await judgeClaims(
        semantic.map((note) => ({
          id: note.id,
          group: "full",
          suite: note.store.split("/")[0],
          partition: "dev",
          size: note.kind,
          text: note.text,
          cites: note.cites,
          notes: note.notes,
        })),
        { panel: createClaimPanel({ judges: judges.judges, neededLog: new Map() }), neededLog: new Map(), retries: 2 },
      );
      // As W5's R3 rule (plan 219.2 Task 19): a claim whose panel lost quorum is reported apart, outside the share.
      summary = { ...summarizeGroup(rows.filter((row) => row.judged)), unresolved: rows.filter((row) => !row.judged).length };
      usage = typeof judges.usage === "function" ? judges.usage() : (judges.usage ?? null);
    } finally {
      await judges.close();
    }
  }
  const body = {
    kind: "221-m5-claims",
    gate: "M-5",
    plan: "221",
    panel: { refs, calibrated: Boolean(values.calibration), ...(values.calibration ? { calibration: values.calibration } : {}) },
    semanticWrites: notes.filter((note) => SEMANTIC.has(note.kind)).length,
    sampled: semantic.length,
    status,
    summary,
    ...(usage ? { usage } : {}),
  };
  await mkdir(dirname(values.out), { recursive: true });
  await writeFile(`${values.out}.tmp`, `${JSON.stringify(body, null, 2)}\n`);
  await rename(`${values.out}.tmp`, values.out);
  console.log(JSON.stringify({ status, sampled: semantic.length, supportedShare: summary?.supportedShare ?? null }));
}

if (import.meta.main) await main();
