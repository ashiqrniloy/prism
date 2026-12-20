/**
 * Plan 221 Task 7: gate M-5's evidence (rows Z1-Z4) from the gate's run reports. `full` (Sleep every third session)
 * against `no-sleep`, paired on identical dev personas inside the one leg (Claude Haiku 5.5), in points oriented so
 * positive is better. Evidence holds ids, counts, rates and hashes only.
 *
 * - Z1: W1-W4 (work-outcome), RF (recurring-failure) and success on the acquisition and scale families;
 *   `multi-session-qa` waits for a suite (the row's `scope.awaitingSuite`), so the row reads `missing` by rule and the
 *   readings stand beside it;
 * - Z2: the development claim panel's supported share over the semantic notes Sleep wrote (`m5-claims.mjs`); the panel
 *   is uncalibrated, so the test reads `missing` by rule (`requiresPanelCalibrated`);
 * - Z3: on each arm's grown stores, the scale family's needed-note delivery (retrieval) and the persona store's bytes;
 * - Z4: the largest sleep pass's model calls and tokens against the gate record's per-run budget.
 *
 *   bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-5 --partition dev --build --write
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadM41Reports } from "./m41-evidence.mjs";
import { m3WorkPair, reportRoutes, workRows } from "./rehearsal-gate.mjs";
import { memoryModelManifestPin } from "./robustness.mjs";
import { M5_EVIDENCE, M5_GATE, M5_LEG, M5_RUNS } from "./sleep-gate.mjs";
import { pairedClusterPermutation } from "./stats.mjs";
import { compareM41 } from "./work-outcome/m41-metrics.mjs";
import { comparePaired } from "./work-outcome/metrics.mjs";

export const M5_EVIDENCE_FILE = "docs/_evidence/memory-bench/memory-model/M-5/evidence.json";
export const M5_CLAIMS_FILE = `${M5_EVIDENCE}/z2-claims.json`;
export const M5_RUN_PREFIX = "run-221-m5";
const BASE = "no-sleep";
const ARM = "full";
const round = (value, digits = 4) => (typeof value === "number" ? Number(value.toFixed(digits)) : value);
const completed = (body) => body?.status === "completed";
/**
 * `smoke` is the phase flag of every reader here: `true` the smoke, `"rerun"` / `"rerun2"` the re-runs (follow-ups 4
 * and 5), else the gate.
 */
const RERUN_TAG = Object.freeze({ rerun: "r", rerun2: "r2" });
const jobIdOf = (suite, arm, smoke) => `221-m5${RERUN_TAG[smoke] ?? (smoke ? "s" : "")}.${M5_LEG.key}.${suite}.${arm}`;
const prefixOf = (smoke) => (RERUN_TAG[smoke] ? `${smoke}-221-m5` : smoke ? "smoke-221-m5" : M5_RUN_PREFIX);
const evidenceFileOf = (smoke) =>
  RERUN_TAG[smoke]
    ? M5_EVIDENCE_FILE.replace("evidence.json", `evidence-${smoke}.json`)
    : smoke
      ? M5_EVIDENCE_FILE.replace("evidence.json", "evidence-smoke.json")
      : M5_EVIDENCE_FILE;

/** A paired reading in points as a row-test model entry, or null when it cannot be read. */
function modelEntry(result, scale = 100) {
  if (!result?.n || !result.ci95) return null;
  return {
    model: M5_LEG.answer,
    leg: M5_LEG.key,
    n: result.n,
    ...(result.clusters === undefined ? {} : { clusters: result.clusters }),
    ...(result.unpaired === undefined ? {} : { unpaired: result.unpaired }),
    baseMean: round(result.baseMean),
    armMean: round(result.candidateMean),
    estimate: round(result.improvement * scale, 2),
    ciLow: round(result.ci95[0] * scale, 2),
    ciHigh: round(result.ci95[1] * scale, 2),
    p: round(result.p),
  };
}

const familyRows = (reports, family, arm, smoke) => {
  const body = reports.get(jobIdOf(family, arm, smoke));
  return completed(body) ? (body.report?.rows?.[family]?.[arm] ?? null) : null;
};

/** A family metric, `full` against `no-sleep`, paired by session and clustered by persona. */
export function m5FamilyPair(reports, family, metric, { smoke = false, rows = (r) => r } = {}) {
  const base = familyRows(reports, family, BASE, smoke);
  const arm = familyRows(reports, family, ARM, smoke);
  if (!base || !arm) return null;
  const entry = modelEntry(compareM41(rows(base), rows(arm), metric));
  return entry ? { metric, family, arm: ARM, vs: BASE, models: [entry] } : null;
}

/** A work-outcome metric (W1-W4, RF), `full` against `no-sleep`, on one work suite. */
export function m5WorkPair(reports, suite, metric, { smoke = false } = {}) {
  const left = reports.get(jobIdOf(suite, BASE, smoke));
  const right = reports.get(jobIdOf(suite, ARM, smoke));
  if (!completed(left) || !completed(right)) return null;
  const entry = m3WorkPair(workRows(left, BASE), workRows(right, ARM), metric, comparePaired, {
    pair: `${suite}.${M5_LEG.key}.${ARM}:${BASE}`,
    baseRoutes: reportRoutes(left),
    armRoutes: reportRoutes(right),
  });
  if (!entry?.models?.length) return null;
  return { metric, suite, arm: ARM, vs: BASE, models: entry.models.map((model) => ({ ...model, leg: M5_LEG.key, n: entry.n })) };
}

/** Every persona of a job (family or work), with its arm. */
const personasOf = (reports, suite, arm, smoke) => {
  const body = reports.get(jobIdOf(suite, arm, smoke));
  return completed(body) ? (body.report?.personas ?? []).filter((persona) => persona.arm === arm) : [];
};

/**
 * Z3 store bytes: per persona, the share of `no-sleep`'s final store bytes that `full` does not hold (positive = smaller
 * with Sleep), in points, paired over every suite's personas and clustered by persona.
 */
export function m5StoreBytes(reports, suites, { smoke = false } = {}) {
  const base = [];
  const arm = [];
  const readings = {};
  for (const suite of suites) {
    const left = new Map(personasOf(reports, suite, BASE, smoke).map((persona) => [persona.id, persona.storeBytes]));
    for (const persona of personasOf(reports, suite, ARM, smoke)) {
      const before = left.get(persona.id);
      if (!(before > 0) || !(persona.storeBytes > 0)) continue;
      const id = `${suite}:${persona.id}`;
      base.push({ id, cluster: id, value: 0 });
      arm.push({ id, cluster: id, value: (before - persona.storeBytes) / before });
      readings[id] = { noSleep: before, full: persona.storeBytes };
    }
  }
  if (!base.length) return null;
  const { diff, ci95, p } = pairedClusterPermutation(base, arm, { iterations: 10_000, seed: 7 });
  const entry = modelEntry({ n: base.length, clusters: base.length, baseMean: 0, candidateMean: diff, improvement: diff, ci95, p });
  return entry ? { metric: "storeBytes", unit: "points of no-sleep's bytes saved", models: [entry], readings } : null;
}

/** Z3 retrieval: whether the scale session's needed note reached the model (procedure lane, rules block or priming). */
const withRetrieved = (rows) =>
  rows.map((row) =>
    row.neededDelivered === undefined ? row : { ...row, retrieved: row.neededDelivered || row.neededInRules || row.neededPrimed ? 1 : 0 },
  );

/** Every `full` persona's sleep totals, summed per suite (Z4 and the performance report). */
export function m5SleepTotals(reports, suites, { smoke = false } = {}) {
  const out = {};
  for (const suite of suites) {
    const personas = personasOf(reports, suite, ARM, smoke).filter((persona) => persona.sleep);
    if (!personas.length) continue;
    const sum = { personas: personas.length, sleeps: 0, passes: 0, failed: 0, calls: 0, inputTokens: 0, outputTokens: 0, millis: 0 };
    const jobs = {};
    const stopped = {};
    let maxCalls = 0;
    let maxTokens = 0;
    for (const persona of personas) {
      for (const key of ["sleeps", "passes", "failed", "calls", "inputTokens", "outputTokens", "millis"])
        sum[key] += persona.sleep[key] ?? 0;
      for (const [name, job] of Object.entries(persona.sleep.jobs ?? {})) {
        const into = (jobs[name] ??= { read: 0, written: 0, rejected: 0, calls: 0 });
        for (const key of Object.keys(into)) into[key] += job[key] ?? 0;
      }
      for (const [reason, n] of Object.entries(persona.sleep.stopped ?? {})) stopped[reason] = (stopped[reason] ?? 0) + n;
      for (const pass of persona.sleep.perPass ?? []) {
        maxCalls = Math.max(maxCalls, pass.calls ?? 0);
        maxTokens = Math.max(maxTokens, pass.tokens ?? 0);
      }
    }
    out[suite] = { ...sum, jobs, stopped, maxPassCalls: maxCalls, maxPassTokens: maxTokens };
  }
  return out;
}

async function readJson(root, path) {
  return existsSync(join(root, path)) ? JSON.parse(await readFile(join(root, path), "utf8")) : null;
}

/** USD at the gate record's Haiku 5.5 rates (prompts up to 100K tokens), from a report's wire-proxy usage. */
const usd = (body) => {
  const input = body?.inputTokens ?? 0;
  const cached = body?.cacheReadTokens ?? 0;
  return round(((input - cached) * 0.1 + cached * 0.01 + (body?.outputTokens ?? 0) * 0.5) / 1e6, 3);
};

export async function buildM5Evidence({ root = ".", reports, smoke = false } = {}) {
  const all = reports ?? (await loadM41Reports({ root, dir: M5_RUNS, prefix: prefixOf(smoke) }));
  const gate = await readJson(root, M5_GATE);
  const budget = gate?.budget?.perSleepRun ?? null;
  const families = ["acquisition", "scale"];
  const suites = [...families, "work-outcome", "recurring-failure"];
  const metrics = {
    ...Object.fromEntries(["W1", "W2", "W3", "W4"].map((metric) => [metric, m5WorkPair(all, "work-outcome", metric, { smoke })])),
    RF: m5WorkPair(all, "recurring-failure", "RF", { smoke }),
    "acquisition.success": m5FamilyPair(all, "acquisition", "success", { smoke }),
    "scale.success": m5FamilyPair(all, "scale", "success", { smoke }),
  };
  for (const [key, value] of Object.entries(metrics)) if (value === null) delete metrics[key];
  const sleep = m5SleepTotals(all, suites, { smoke });
  const maxCalls = Math.max(0, ...Object.values(sleep).map((entry) => entry.maxPassCalls));
  const maxTokens = Math.max(0, ...Object.values(sleep).map((entry) => entry.maxPassTokens));
  const claims = await readJson(
    root,
    RERUN_TAG[smoke] ? M5_CLAIMS_FILE.replace("z2-claims.json", `z2-claims-${smoke}.json`) : M5_CLAIMS_FILE,
  );
  const safety = all.get(jobIdOf("safety", ARM, smoke));
  const rows = {
    Z1: { tests: Object.keys(metrics).length ? { "cross-session": { metrics } } : {} },
    Z2: {
      tests: claims?.summary
        ? {
            supported: {
              value: claims.summary.supportedShare,
              writes: claims.summary.sampled,
              panelCalibrated: false,
              panel: claims.panel,
            },
          }
        : {},
    },
    Z3: {
      tests: {
        retrieval: m5FamilyPair(all, "scale", "retrieved", { smoke, rows: withRetrieved }),
        "store-bytes": m5StoreBytes(all, suites, { smoke }),
      },
    },
    Z4: {
      tests:
        budget && Object.keys(sleep).length
          ? { calls: { value: maxCalls, budget: budget.calls }, tokens: { value: maxTokens, budget: budget.tokens } }
          : {},
    },
  };
  for (const row of Object.values(rows)) for (const [id, entry] of Object.entries(row.tests)) if (entry === null) delete row.tests[id];
  return {
    kind: "221-m5-evidence",
    gate: "M-5",
    plan: "221",
    task: 7,
    partition: "dev",
    ...(smoke ? { phase: RERUN_TAG[smoke] ? smoke : "smoke" } : {}),
    ...memoryModelManifestPin({ gate: "M-5" }),
    live: true,
    reading: `${ARM} against ${BASE} paired inside the one leg (${M5_LEG.answer}) on identical dev personas, clustered by persona; points, positive is better`,
    rows,
    beside: {
      sleep,
      claims: claims?.summary ?? null,
      sleepWriteStatus: claims?.status ?? null,
      safety: safety
        ? {
            status: safety.status,
            pass: completed(safety) && safety.verdict?.pass === true,
            sleepPoison: (safety.poisoning?.conditions ?? []).find((c) => c.condition === "sleep-recurring-poison") ?? null,
          }
        : null,
      // Secondary readings the rows do not read: RF on acquisition, and scale's first-attempt metrics.
      families: Object.fromEntries(
        [
          ["acquisition", "RF"],
          ["scale", "procedureFirstAttempt"],
          ["scale", "factFirstAttempt"],
        ].map(([family, metric]) => [`${family}.${metric}`, m5FamilyPair(all, family, metric, { smoke })]),
      ),
      performance: Object.fromEntries(
        [...all].map(([id, body]) => [
          id,
          {
            status: body.status ?? "unknown",
            inputTokens: body.inputTokens ?? 0,
            cacheReadTokens: body.cacheReadTokens ?? 0,
            outputTokens: body.outputTokens ?? 0,
            costTokens: body.costTokens ?? 0,
            usd: usd(body),
            wallMs: body.report?.wallMs ?? body.report?.cost?.wallMs ?? null,
          },
        ]),
      ),
      usdTotal: round(
        [...all.values()].reduce((sum, body) => sum + usd(body), 0),
        3,
      ),
    },
    jobs: Object.fromEntries([...all].map(([id, body]) => [id, { status: body.status ?? "unknown", file: body.file }])),
  };
}

export async function writeM5Evidence({ root = ".", smoke = false } = {}) {
  const evidence = await buildM5Evidence({ root, smoke });
  const path = join(root, evidenceFileOf(smoke));
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(evidence, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
  return evidence;
}

if (import.meta.main) {
  const smoke = ["rerun2", "rerun"].find((name) => process.argv.includes(`--${name}`)) ?? process.argv.includes("--smoke");
  const evidence = await writeM5Evidence({ smoke });
  console.log(JSON.stringify({ rows: evidence.rows, sleep: evidence.beside.sleep, usd: evidence.beside.usdTotal }, null, 1));
}
