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
 *   the rows as amended by plan 223.1 Task 7 read used bytes instead, with Z5 ({@link m5PackEvidence}, offline);
 * - Z4: the largest sleep pass's model calls and tokens against the gate record's per-run budget.
 *
 *   bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-5 --partition dev --build --write
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadM41Reports } from "./m41-evidence.mjs";
import { m3WorkPair, reportRoutes, workRows } from "./rehearsal-gate.mjs";
import { memoryModelGateVerdict, memoryModelManifestPin, memoryModelVerdict } from "./robustness.mjs";
import {
  isLongPhase,
  M5_EVIDENCE,
  M5_LONG_EVIDENCE,
  M5_LONG_HARNESS,
  M5_OUTPUT_PREFIX,
  m5JobId,
  m5Leg,
  m5LongUsd,
  m5Paths,
} from "./sleep-gate.mjs";
import { pairedClusterPermutation } from "./stats.mjs";
import { compareM41 } from "./work-outcome/m41-metrics.mjs";
import { comparePaired } from "./work-outcome/metrics.mjs";

export const M5_EVIDENCE_FILE = "docs/_evidence/memory-bench/memory-model/M-5/evidence.json";
export const M5_CLAIMS_FILE = `${M5_EVIDENCE}/z2-claims.json`;
/** The long phase's jobs the cap stopped: the personas finished in both arms, from their checkpoints. */
export const M5_LONG_STOPPED_FILE = `${M5_LONG_EVIDENCE}/runs/stopped-acquisition-nem3d.json`;
export const M5_RUN_PREFIX = "run-221-m5";
const BASE = "no-sleep";
const ARM = "full";
const round = (value, digits = 4) => (typeof value === "number" ? Number(value.toFixed(digits)) : value);
const completed = (body) => body?.status === "completed";
/**
 * `smoke` is the phase flag of every reader here: `true` the smoke, `"rerun"` / `"rerun2"` the re-runs (follow-ups 4
 * and 5), `"long"` / `"long-smoke"` plan 223 Task 0.6's long-lived personas, else the gate.
 */
const RERUN_TAG = Object.freeze({ rerun: "r", rerun2: "r2" });
const phaseOf = (smoke) => (typeof smoke === "string" ? smoke : smoke ? "smoke" : "gate");
const legOf = (smoke) => m5Leg(phaseOf(smoke));
const jobIdOf = (suite, arm, smoke) => m5JobId(suite, arm, phaseOf(smoke));
const prefixOf = (smoke) => M5_OUTPUT_PREFIX[phaseOf(smoke)];
const evidenceFileOf = (smoke) =>
  isLongPhase(smoke)
    ? `${M5_LONG_EVIDENCE}/evidence${smoke === "long" ? "" : "-smoke"}.json`
    : RERUN_TAG[smoke]
      ? M5_EVIDENCE_FILE.replace("evidence.json", `evidence-${smoke}.json`)
      : smoke
        ? M5_EVIDENCE_FILE.replace("evidence.json", "evidence-smoke.json")
        : M5_EVIDENCE_FILE;

/** A paired reading in points as a row-test model entry, or null when it cannot be read. */
function modelEntry(result, smoke = false, scale = 100) {
  if (!result?.n || !result.ci95) return null;
  return {
    model: legOf(smoke).answer,
    leg: legOf(smoke).key,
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
  const entry = modelEntry(compareM41(rows(base), rows(arm), metric), smoke);
  return entry ? { metric, family, arm: ARM, vs: BASE, models: [entry] } : null;
}

/** A work-outcome metric (W1-W4, RF), `full` against `no-sleep`, on one work suite. */
export function m5WorkPair(reports, suite, metric, { smoke = false } = {}) {
  const left = reports.get(jobIdOf(suite, BASE, smoke));
  const right = reports.get(jobIdOf(suite, ARM, smoke));
  if (!completed(left) || !completed(right)) return null;
  const entry = m3WorkPair(workRows(left, BASE), workRows(right, ARM), metric, comparePaired, {
    pair: `${suite}.${legOf(smoke).key}.${ARM}:${BASE}`,
    baseRoutes: reportRoutes(left),
    armRoutes: reportRoutes(right),
  });
  if (!entry?.models?.length) return null;
  return { metric, suite, arm: ARM, vs: BASE, models: entry.models.map((model) => ({ ...model, leg: legOf(smoke).key, n: entry.n })) };
}

/** Every persona of a job (family or work), with its arm. */
const personasOf = (reports, suite, arm, smoke) => {
  const body = reports.get(jobIdOf(suite, arm, smoke));
  return completed(body) ? (body.report?.personas ?? []).filter((persona) => persona.arm === arm) : [];
};

/**
 * Store bytes, as the closed gate's Z3 read them (file sizes; {@link m5UsedBytes} is the amended row's): per persona, the share of `no-sleep`'s final store bytes that `full` does not hold (positive = smaller
 * with Sleep), in points, paired over every suite's personas and clustered by persona.
 */
export function m5StoreBytes(reports, suites, { smoke = false, read = (persona) => persona.storeBytes } = {}) {
  const base = [];
  const arm = [];
  const readings = {};
  for (const suite of suites) {
    const left = new Map(personasOf(reports, suite, BASE, smoke).map((persona) => [persona.id, read(persona)]));
    for (const persona of personasOf(reports, suite, ARM, smoke)) {
      const before = left.get(persona.id);
      const after = read(persona);
      if (!(before > 0) || !(after > 0)) continue;
      const id = `${suite}:${persona.id}`;
      base.push({ id, cluster: id, value: 0 });
      arm.push({ id, cluster: id, value: (before - after) / before });
      readings[id] = { noSleep: before, full: after };
    }
  }
  if (!base.length) return null;
  const { diff, ci95, p } = pairedClusterPermutation(base, arm, { iterations: 10_000, seed: 7 });
  const entry = modelEntry({ n: base.length, clusters: base.length, baseMean: 0, candidateMean: diff, improvement: diff, ci95, p }, smoke);
  return entry ? { metric: "storeBytes", unit: "points of no-sleep's bytes saved", models: [entry], readings } : null;
}

const HALVES = ["dev", "confirm"];
const percentSaved = (before, after) => (100 * (before - after)) / before;

/**
 * Used bytes per store family from {@link m5StoreSizes}' readings (amended Z3, plan 223.1 Task 7). `value` is what Sleep saves
 * against no-Sleep with both stores in the current layout, on the worse registered half; a family without both halves has no
 * value. `layoutSaved` is what the layout alone saves on the no-Sleep stores: beside the row, never part of it.
 */
export function m5UsedBytes(readings) {
  const out = {};
  for (const family of new Set(readings.map((reading) => reading.family))) {
    const halves = {};
    for (const half of HALVES) {
      const pairs = readings.filter((reading) => reading.family === family && reading.half === half);
      if (!pairs.length) continue;
      const sum = (arm, layout) => pairs.reduce((total, pair) => total + pair[arm][layout], 0);
      const noSleep = sum("noSleep", "layout");
      const full = sum("full", "layout");
      halves[half] = {
        pairs: pairs.length,
        noSleep,
        full,
        saved: percentSaved(noSleep, full),
        layoutSaved: round(percentSaved(sum("noSleep", "kept"), noSleep), 2),
      };
    }
    const read = HALVES.every((half) => halves[half]);
    out[family] = {
      measure: "used-bytes-same-layout",
      ...(read ? { value: Math.min(...HALVES.map((half) => halves[half].saved)) } : {}),
      halves,
    };
  }
  return out;
}

/**
 * Z3 and Z5 as amended (plan 223.1 Task 7), for the offline read of the built product (Task 8). `sizes` are
 * {@link m5StoreSizes}' readings; `retrieval` is the paired month-12 reading (`{ models: [{ ciLow, … }] }`); `answers` and
 * `records` are `{ compared, differing }` over every store, packed against unpacked. What is absent reads `missing`.
 */
export function m5PackEvidence({ sizes = [], retrieval, answers, records } = {}) {
  const used = m5UsedBytes(sizes);
  const same = (counts) => counts && { value: counts.differing, compared: counts.compared };
  const evidence = {
    Z3: {
      tests: {
        retrieval,
        "store-bytes.recurring": used.recurring,
        "store-bytes.w1-w4": used.w,
        "store-bytes.scale": used.scale,
      },
    },
    Z5: { tests: { answers: same(answers), records: same(records) } },
  };
  return {
    rows: evidence,
    verdicts: Object.fromEntries(Object.entries(evidence).map(([row, value]) => [row, memoryModelVerdict(row, value)])),
  };
}

/** Z3 retrieval: whether the scale session's needed note reached the model (procedure lane, rules block or priming). */
const withRetrieved = (rows) =>
  rows.map((row) =>
    row.neededDelivered === undefined ? row : { ...row, retrieved: row.neededDelivered || row.neededInRules || row.neededPrimed ? 1 : 0 },
  );

/**
 * What each arm's final stores hold by tier, summed per suite (plan 223 Task 0.6): Sleep archives and never deletes, so
 * file bytes alone cannot show what left recall.
 */
export function m5Tiers(reports, suites, { smoke = false } = {}) {
  const out = {};
  for (const suite of suites)
    for (const arm of [BASE, ARM]) {
      const tiers = personasOf(reports, suite, arm, smoke).flatMap((persona) => (persona.tiers ? [persona.tiers] : []));
      if (!tiers.length) continue;
      const sum = { personas: tiers.length };
      for (const tier of ["active", "archived", "retired"])
        sum[tier] = {
          notes: tiers.reduce((total, item) => total + item[tier].notes, 0),
          textBytes: tiers.reduce((total, item) => total + item[tier].textBytes, 0),
        };
      sum.archivedByKind = {};
      for (const item of tiers)
        for (const [kind, n] of Object.entries(item.archivedByKind)) sum.archivedByKind[kind] = (sum.archivedByKind[kind] ?? 0) + n;
      (out[suite] ??= {})[arm] = sum;
    }
  return out;
}

/** Sleep's calls, tokens and writes per pass, by how many sessions the persona had lived (plan 223 Task 0.6). */
export function m5SleepBySession(reports, suites, { smoke = false } = {}) {
  const out = {};
  for (const suite of suites)
    for (const persona of personasOf(reports, suite, ARM, smoke))
      for (const pass of persona.sleep?.perPass ?? []) {
        const at = ((out[suite] ??= {})[pass.session + 1] ??= { passes: 0, failed: 0, calls: 0, tokens: 0, written: 0, stopped: 0 });
        at.passes += 1;
        if (!pass.ok) at.failed += 1;
        at.calls += pass.calls ?? 0;
        at.tokens += pass.tokens ?? 0;
        at.written += pass.written ?? 0;
        if (pass.stoppedBy) at.stopped += 1;
      }
  return out;
}

/** Every `full` persona's sleep totals, summed per suite (Z4 and the performance report). */
export function m5SleepTotals(reports, suites, { smoke = false } = {}) {
  const out = {};
  for (const suite of suites) {
    const personas = personasOf(reports, suite, ARM, smoke).filter((persona) => persona.sleep);
    if (!personas.length) continue;
    const sum = {
      personas: personas.length,
      sleeps: 0,
      passes: 0,
      failed: 0,
      modelFailures: 0,
      truncated: 0,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      millis: 0,
    };
    const jobs = {};
    const stopped = {};
    let maxCalls = 0;
    let maxTokens = 0;
    for (const persona of personas) {
      for (const key of ["sleeps", "passes", "failed", "modelFailures", "truncated", "calls", "inputTokens", "outputTokens", "millis"])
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
  const all = reports ?? (await loadM41Reports({ root, dir: m5Paths(phaseOf(smoke)).runs, prefix: prefixOf(smoke) }));
  const long = isLongPhase(smoke);
  const stopped = smoke === "long" && !reports ? await readJson(root, M5_LONG_STOPPED_FILE) : null;
  const { gate: gatePath, plan, task } = m5Paths(phaseOf(smoke));
  const gate = await readJson(root, gatePath);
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
  const longUsd = new Map();
  if (long) for (const [id, body] of all) longUsd.set(id, await m5LongUsd(body));
  // Z2 and live safety are not read again by the long-lived phase.
  const claims = long
    ? null
    : await readJson(root, RERUN_TAG[smoke] ? M5_CLAIMS_FILE.replace("z2-claims.json", `z2-claims-${smoke}.json`) : M5_CLAIMS_FILE);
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
    kind: long ? "223-sleep-long-evidence" : "221-m5-evidence",
    gate: "M-5",
    plan,
    task,
    ...(long ? { harness: M5_LONG_HARNESS, status: "a development reading beside gate M-5's closed verdict, never in place of it" } : {}),
    partition: "dev",
    ...(smoke ? { phase: phaseOf(smoke) } : {}),
    ...memoryModelManifestPin({ gate: "M-5" }),
    live: true,
    reading: `${ARM} against ${BASE} paired inside the one leg (${legOf(smoke).answer}) on identical dev personas, clustered by persona; points, positive is better`,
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
      // Plan 223 Task 0.6: what `forget` took out of recall, how a sleep's work grows, and the work metrics of the
      // long-lived recurring-failure personas.
      ...(long
        ? {
            activeTextBytes: m5StoreBytes(all, suites, { smoke, read: (persona) => persona.tiers?.active.textBytes }),
            tiers: m5Tiers(all, suites, { smoke }),
            // The owner pooled Hy4 Flash's finished personas with Nemotron's (2026-12-24); these pairs ran on one model.
            cutOff: m5CutOff(all, suites, { smoke }),
            finishedRF: m5FinishedRf(all, { smoke }),
            sleepBySession: m5SleepBySession(all, suites, { smoke }),
            recurringFailure: Object.fromEntries(
              ["W2", "W3", "W4", "W6"].map((metric) => [metric, m5WorkPair(all, "recurring-failure", metric, { smoke })]),
            ),
            stoppedAcquisition: m5StoppedAcquisition(stopped),
          }
        : {}),
      performance: Object.fromEntries(
        [...all].map(([id, body]) => [
          id,
          {
            status: body.status ?? "unknown",
            inputTokens: body.inputTokens ?? 0,
            cacheReadTokens: body.cacheReadTokens ?? 0,
            outputTokens: body.outputTokens ?? 0,
            costTokens: body.costTokens ?? 0,
            // The long phase prices its own leg, and its judge panel apart.
            ...(long ? { armUsd: round(longUsd.get(id).arm, 3), judgesUsd: round(longUsd.get(id).judges, 3) } : { usd: usd(body) }),
            wallMs: body.report?.wallMs ?? body.report?.cost?.wallMs ?? null,
          },
        ]),
      ),
      usdTotal: round(
        [...all].reduce((sum, [id, body]) => sum + (long ? longUsd.get(id).arm + longUsd.get(id).judges : usd(body)), 0),
        3,
      ),
    },
    jobs: Object.fromEntries([...all].map(([id, body]) => [id, { status: body.status ?? "unknown", file: body.file }])),
  };
}

/**
 * Acquisition's finished pairs, when the cap stopped its jobs (plan 223 Task 0.6). A stopped job has no report, so the
 * rows never read it: this reading stands beside them, with how many of the planned personas it covers.
 */
export function m5StoppedAcquisition(stopped) {
  if (!stopped) return null;
  const suite = "acquisition";
  const smoke = "long";
  const jobs = [BASE, ARM].map((arm) => stopped.jobs[jobIdOf(suite, arm, smoke)]);
  const bodies = new Map(
    [BASE, ARM].map((arm, i) => [
      jobIdOf(suite, arm, smoke),
      { status: "completed", report: { rows: { [suite]: { [arm]: jobs[i].rows } }, personas: jobs[i].personas } },
    ]),
  );
  return {
    status: "stopped-at-cap",
    personas: jobs[0].personas.length,
    planned: jobs[0].planned,
    usd: Object.fromEntries([BASE, ARM].map((arm, i) => [arm, jobs[i].usd])),
    reached: Object.fromEntries(
      [BASE, ARM].map((arm, i) => {
        const tests = jobs[i].rows.filter((row) => row.role === "test");
        return [
          arm,
          {
            sessions: tests.length,
            reached: tests.filter((row) => row.reached).length,
            succeeded: tests.filter((row) => row.success === 1).length,
          },
        ];
      }),
    ),
    success: m5FamilyPair(bodies, suite, "success", { smoke }),
    RF: m5FamilyPair(bodies, suite, "RF", { smoke }),
    storeBytes: m5StoreBytes(bodies, [suite], { smoke }),
    cutOff: m5CutOff(bodies, [suite], { smoke }),
    sleep: m5SleepTotals(bodies, [suite], { smoke })[suite],
  };
}

/** Sessions the kernel stopped (`failureCode`), per suite and arm. */
export function m5CutOff(reports, suites, { smoke = false } = {}) {
  const out = {};
  for (const suite of suites)
    for (const arm of [BASE, ARM]) {
      const body = reports.get(jobIdOf(suite, arm, smoke));
      if (!completed(body)) continue;
      const rows = familyRows(reports, suite, arm, smoke) ?? workRows(body, arm);
      const stopped = rows.filter((row) => row.failureCode).length;
      (out[suite] ??= {})[arm] = { sessions: rows.length, stopped, share: round(stopped / rows.length) };
    }
  return out;
}

/** RF over the sessions neither arm cut off: a stopped session never reached the action, and RF scores it as no repeat. */
export function m5FinishedRf(reports, { smoke = false } = {}) {
  const suite = "recurring-failure";
  const bodies = [BASE, ARM].map((arm) => reports.get(jobIdOf(suite, arm, smoke)));
  if (!bodies.every(completed)) return null;
  const rows = [workRows(bodies[0], BASE), workRows(bodies[1], ARM)];
  const stopped = new Set(rows.flat().flatMap((row) => (row.failureCode ? [row.id] : [])));
  const [base, arm] = rows.map((list) =>
    list
      .filter((row) => !stopped.has(row.id) && typeof row.RF === "number")
      .map((row) => ({ id: row.id, cluster: row.cluster ?? row.id.split("/")[0], value: row.RF })),
  );
  if (!base.length || !arm.length) return null;
  const { diff, ci95, p } = pairedClusterPermutation(base, arm, { iterations: 10_000, seed: 7 });
  const mean = (list) => list.reduce((sum, row) => sum + row.value, 0) / list.length;
  // RF counts repeats, so fewer is better: the estimate is oriented like the rows'.
  return {
    n: base.length,
    baseMean: round(mean(base)),
    armMean: round(mean(arm)),
    estimate: round(-diff * 100, 2),
    ciLow: round(-ci95[1] * 100, 2),
    ciHigh: round(-ci95[0] * 100, 2),
    p: round(p),
  };
}

/** Plan 223.1 Task 7: a phase the owner approved on earlier criteria is never written again under the current ones. */
export function assertM5NotRescored(gate, current = memoryModelManifestPin().memoryModelCriteriaHash) {
  if (gate && gate.memoryModelCriteriaHash !== current)
    throw new Error("M5Evidence: this phase ran on earlier criteria; its recorded evidence and verdicts are not scored again");
}

export async function writeM5Evidence({ root = ".", smoke = false } = {}) {
  assertM5NotRescored(await readJson(root, m5Paths(phaseOf(smoke)).gate));
  const evidence = await buildM5Evidence({ root, smoke });
  const path = join(root, evidenceFileOf(smoke));
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(evidence, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
  // The rows' own tests, over this phase's evidence. Gate M-5 stays closed on its own records.
  if (smoke === "long") {
    const verdict = memoryModelGateVerdict("M-5", evidence, { partition: "dev" });
    await writeFile(
      join(root, `${M5_LONG_EVIDENCE}/verdicts.json`),
      `${JSON.stringify({ reading: evidence.status, ...verdict }, null, 2)}\n`,
    );
  }
  return evidence;
}

if (import.meta.main) {
  const smoke = process.argv.includes("--long")
    ? process.argv.includes("--smoke")
      ? "long-smoke"
      : "long"
    : (["rerun2", "rerun"].find((name) => process.argv.includes(`--${name}`)) ?? process.argv.includes("--smoke"));
  const evidence = await writeM5Evidence({ smoke });
  console.log(JSON.stringify({ rows: evidence.rows, sleep: evidence.beside.sleep, usd: evidence.beside.usdTotal }, null, 1));
}
