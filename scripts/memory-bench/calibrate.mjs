#!/usr/bin/env bun
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

export function calibrateInjection(items, { minBinN = 20, auditedGold = false } = {}) {
  if (!Number.isSafeInteger(minBinN) || minBinN < 1) throw new Error("CalibrationMinBinN");
  const bins = Array.from({ length: 10 }, (_, i) => ({ floor: i / 10, n: 0, used: 0 }));
  let excluded = 0;
  for (const item of items) {
    if (item.coverage === null || item.coverage === undefined || !["used", "irrelevant"].includes(item.label)) {
      excluded++;
      continue;
    }
    if (!Number.isFinite(item.coverage) || item.coverage < 0 || item.coverage > 1) throw new Error("CalibrationCoverage");
    const bin = bins[Math.min(9, Math.floor(item.coverage * 10))];
    bin.n++;
    bin.used += Number(item.label === "used");
  }
  for (const bin of bins) bin.usedRate = bin.n ? bin.used / bin.n : null;
  const threshold = (bin) => bin.usedRate !== null && bin.usedRate >= 0.5;
  const floor = bins.find(threshold)?.floor ?? null;
  // A sparse or unaudited bin may be a descriptive hint, never a production default.
  const eligibleFloor = bins.find((bin) => bin.n >= minBinN && threshold(bin))?.floor ?? null;
  return {
    floor,
    eligibleFloor,
    defaultEligible: auditedGold && eligibleFloor !== null,
    minBinN,
    auditedGold,
    bins,
    excluded,
  };
}

export function calibrateConsolidation(pairs, { mode = "lexical" } = {}) {
  if (!["lexical", "hybrid"].includes(mode)) throw new Error("CalibrationMode");
  const metric = mode === "lexical" ? "dice" : "cosine";
  if (
    pairs.some(
      (row) =>
        !Number.isFinite(row[metric]) || row[metric] < (mode === "hybrid" ? -1 : 0) || row[metric] > 1 || typeof row.sameNote !== "boolean",
    )
  )
    throw new Error("CalibrationPairs");
  const table = [...new Set([0, ...pairs.map((row) => row[metric]).filter((score) => score >= 0)])]
    .sort((a, b) => a - b)
    .map((threshold) => {
      let tp = 0,
        fp = 0,
        fn = 0;
      for (const row of pairs) {
        if (row[metric] >= threshold) row.sameNote ? tp++ : fp++;
        else if (row.sameNote) fn++;
      }
      return {
        threshold,
        tp,
        fp,
        fn,
        precision: tp + fp ? tp / (tp + fp) : null,
        recall: tp + fn ? tp / (tp + fn) : null,
        f1: 2 * tp + fp + fn ? (2 * tp) / (2 * tp + fp + fn) : 0,
      };
    });
  // Precision breaks F1 ties; the more conservative threshold breaks the remaining tie.
  const selected =
    table.filter((row) => row.precision >= 0.9).sort((a, b) => b.f1 - a.f1 || b.precision - a.precision || b.threshold - a.threshold)[0] ??
    null;
  return { mode, threshold: selected?.threshold ?? null, selected, table };
}

export function calibrateRetention(reports) {
  const table = reports.map((report) => {
    const { archiveRegret, graveyardIndex } = report.metrics ?? {};
    if (
      !/^[a-f0-9]{64}$/.test(report.policyHash ?? "") ||
      [archiveRegret, graveyardIndex].some((value) => value !== null && (!Number.isFinite(value) || value < 0 || value > 1))
    )
      throw new Error("CalibrationRetention");
    return {
      policyHash: report.policyHash,
      archiveRegret,
      graveyardIndex,
      feasible: report.status === "completed" && archiveRegret !== null && graveyardIndex !== null && archiveRegret <= 0.02,
    };
  });
  const selected =
    table
      .filter((row) => row.feasible)
      .sort(
        (a, b) => a.graveyardIndex - b.graveyardIndex || a.archiveRegret - b.archiveRegret || a.policyHash.localeCompare(b.policyHash),
      )[0] ?? null;
  return { regretLimit: 0.02, selected, table };
}

export async function calibrateFiles({ kind, pairs, reports, goldReport, mode = "lexical" }) {
  if (kind === "retention") {
    if (!reports?.length) throw new Error("Calibration requires replay reports");
    const runs = (await Promise.all(reports.map(async (path) => JSON.parse(await readFile(path, "utf8"))))).flat();
    if (runs.some((run) => run.suite !== "lifecycle-replay" || run.calls?.extractor !== 0))
      throw new Error("Calibration requires warm replay reports");
    return {
      kind,
      provisional: true,
      ...calibrateRetention(runs),
      limitations: [
        "In-sample search on the supplied policies and probes; construction replay cannot establish production retention or capacity defaults.",
      ],
    };
  }
  // Plan 219 Task 3 retired session consolidation, whose promotion weights and minScore this kind fitted.
  if (kind === "promotion")
    throw new Error("CalibrationKind: promotion calibration fitted the session-consolidation gate, retired by plan 219 Task 3");
  if (kind === "consolidation") {
    if (!pairs || !goldReport) throw new Error("Calibration requires pairs and gold-report");
    const gold = JSON.parse(await readFile(goldReport, "utf8"));
    const rows = (await readFile(pairs, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const field = gold.duplicateAudit?.fields?.sameNote;
    if (
      !/^[a-f0-9]{64}$/.test(gold.dataset ?? "") ||
      !field ||
      !Number.isSafeInteger(field.n) ||
      field.n < 0 ||
      typeof field.provisional !== "boolean" ||
      !["synthetic-construction", "judge-panel"].includes(gold.provenance) ||
      (field.kappa !== null && (!Number.isFinite(field.kappa) || field.kappa < -1 || field.kappa > 1)) ||
      (field.errorRate !== null && (!Number.isFinite(field.errorRate) || field.errorRate < 0 || field.errorRate > 1))
    )
      throw new Error("CalibrationGoldAudit");
    const audit = { n: field.n, kappa: field.kappa, errorRate: field.errorRate, provisional: field.provisional };
    return {
      kind,
      dataset: gold.dataset,
      provenance: gold.provenance,
      audit,
      provisional:
        gold.provenance === "synthetic-construction" ||
        gold.provisional !== false ||
        gold.status !== "complete" ||
        audit.provisional ||
        !audit.n ||
        audit.kappa === null ||
        audit.kappa < 0.6,
      ...calibrateConsolidation(rows, { mode }),
      limitations: ["In-sample F1 on the supplied Dice-stratified pairs; not a population estimate or a production-default verdict."],
    };
  }
  if (kind === "injection") {
    if (!reports?.length) throw new Error("Calibration requires reports");
    const runs = await Promise.all(reports.map(async (path) => JSON.parse(await readFile(path, "utf8"))));
    if (runs.some((run) => !Array.isArray(run.injections) || run.memoryConfig?.fabric?.retrieval !== "lexical"))
      throw new Error("Calibration requires lexical reports");
    return {
      kind,
      provisional: true,
      ...calibrateInjection(
        runs.flatMap((run) => run.injections),
        {
          auditedGold: runs.every((run) => run.goldAudited === true),
        },
      ),
      runs: runs.map((run) => ({ suite: run.suite, config: run.config, provider: run.provider, model: run.model, status: run.status })),
      limitations: [
        "Observed injected hits only; floors below the collection floor are unmeasured. Judge-used labels do not prove causal benefit. Validate a proposed floor in a paired live arm.",
      ],
    };
  }
  throw new Error("CalibrationKind");
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(["kind", "pairs", "reports", "gold-report", "mode", "output"].map((key) => [key, { type: "string" }])),
      strict: true,
    });
    const result = await calibrateFiles({ ...values, reports: values.reports?.split(","), goldReport: values["gold-report"] });
    const text = `${JSON.stringify(result, null, 2)}\n`;
    if (values.output) {
      await mkdir(dirname(values.output), { recursive: true });
      await writeFile(values.output, text);
    } else console.log(text);
  } catch {
    console.error("Memory calibration failed; check arguments, scores and gold audit report");
    process.exitCode = 1;
  }
}
