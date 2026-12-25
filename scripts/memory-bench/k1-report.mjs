/**
 * Plan 222 Task 3: gate K-1's development report (`acceptance-report.mjs --plan 208 --gate K-1`).
 *
 * Reads the K-1 run reports, the 200-claim support audit, the ontology safety probes and the calibrated panel
 * record, and gives O1-O8 from three-tier-criteria.json (unchanged, pinned by hash) plus the wiki-arm performance
 * table, the trigger/pointer leave-one-outs and the outcome class. Development evidence only; ids, counts, rates
 * and scores only, never question, note or claim text.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { o3Row } from "./ontology-audit.mjs";
import { o1Row, o2Row, o7Row, pairedCriteria } from "./ontology-report.mjs";
import {
  assertScreen222Partition,
  SCREEN222_ARMS,
  SCREEN222_CALIBRATION,
  SCREEN222_DENSE,
  SCREEN222_EVIDENCE,
  SCREEN222_GATE,
  SCREEN222_MISSING_SUITES,
  SCREEN222_MODELS,
  SCREEN222_NOT_APPLICABLE,
  SCREEN222_PARTITION,
  SCREEN222_SUITES,
  screen222Phase,
} from "./ontology-screen.mjs";
import {
  MEMORY_MODEL_CRITERIA,
  THREE_TIER_CRITERIA,
  threeTierCriteriaHash,
  verifyMemoryModelCriteria,
  verifyThreeTierCriteria,
} from "./robustness.mjs";
import { pairedAnalysis } from "./stats.mjs";

export const K1_REPORT_KIND = "222-k1-report";
export const K1_REPORT_PATH = `${SCREEN222_EVIDENCE}/report.json`;
export const K1_AUDIT_PATH = `${SCREEN222_EVIDENCE}/claim-audit.json`;
export const K1_SAFETY_PATH = `${SCREEN222_EVIDENCE}/safety.json`;
/** Plan 210 wave 3's moved thresholds (cleanup-campaign C1_ONTOLOGY_ARMS' points). */
export const K1_LOO_RULES = Object.freeze({
  "trigger-co-read-loo": { kind: "non-inferior", points: 5, feature: "ontology.trigger.co-read" },
  "trigger-accumulation-loo": { kind: "non-inferior", points: 5, feature: "ontology.trigger.accumulation" },
  "concept-pointer-loo": { kind: "gain", points: 2, feature: "ontology.passive-pointer" },
});

const readJson = async (root, path) => {
  const file = join(root, path);
  return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
};
const scored = (report) =>
  (report?.results ?? []).filter((row) => typeof row.correct === "boolean" || row.correct === 0 || row.correct === 1);
const rate = (n, d) => (d ? n / d : null);
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const points = (value) => (value === null || value === undefined ? null : Math.round(value * 1000) / 10 || 0);

/** Reports by their job id: an ontology report names its arm and suite; a work-outcome wrapper names `jobId`. */
export async function loadK1Reports(dir = SCREEN222_EVIDENCE) {
  const reports = new Map();
  if (!existsSync(dir)) return reports;
  for (const name of (await readdir(dir)).filter((file) => file.startsWith("run-222-k1-") && file.endsWith(".json")).sort()) {
    const report = JSON.parse(await readFile(join(dir, name), "utf8"));
    let id;
    if (report?.ontology?.arm && report?.suite) id = `222-screen.${report.ontology.arm}.${report.suite}`;
    // The base `ltm` arm installs no wiki, so its report has no `ontology` block; it is the only non-ontology
    // suite report in the K-1 directory.
    else if (report?.suite && report?.results && !report?.ontology) id = `222-screen.ltm.${report.suite}`;
    else if (report?.jobId) id = report.jobId;
    if (!id) continue;
    const previous = reports.get(id);
    const at = Date.parse(report.generatedAt ?? "");
    const before = previous ? Date.parse(previous.generatedAt ?? "") : -Infinity;
    // A later attempt wins; an unparseable timestamp keeps the first report.
    if (!previous || (Number.isFinite(at) && (!Number.isFinite(before) || at >= before))) reports.set(id, report);
  }
  return reports;
}

function pairAll(aReports, bReports, suites = SCREEN222_SUITES) {
  const a = [];
  const b = [];
  for (const suite of suites) {
    const left = scored(aReports.get(suite));
    const right = new Map(scored(bReports.get(suite)).map((row) => [row.id, row]));
    for (const row of left) {
      if (!right.has(row.id)) continue;
      const tag = (item) => ({
        id: `${suite}:${item.id}`,
        cluster: `${suite}:${item.cluster ?? item.id}`,
        ability: item.ability,
        correct: item.correct,
      });
      a.push(tag(row));
      b.push(tag(right.get(row.id)));
    }
  }
  if (!a.length) return { n: 0, diff: null, ci95: [null, null], p: null, clusters: 0 };
  const result = pairedAnalysis(a, b, { iterations: 4000 });
  return { n: result.n, clusters: result.clusters, diff: result.diff, ci95: result.ci95, p: result.p };
}

function armReports(reports, arm) {
  return new Map(SCREEN222_SUITES.map((suite) => [suite, reports.get(`222-screen.${arm}.${suite}`)]));
}

function performanceFor(reports, arm) {
  const rows = [];
  for (const suite of SCREEN222_SUITES) {
    const report = reports.get(`222-screen.${arm}.${suite}`);
    if (report) rows.push(report);
  }
  if (!rows.length) return { status: "missing" };
  const results = rows.flatMap((report) => report.results ?? []);
  const note = results.map((row) => row.noteStatus).filter(Boolean);
  const totalNotes = note.reduce((n, s) => n + (s.total ?? 0), 0);
  const verifiedNotes = note.reduce((n, s) => n + (s.verified ?? 0), 0);
  const ontology = rows.map((report) => report.ontologySummary).filter(Boolean);
  const curatorCalls = ontology.reduce((n, s) => n + (s.curator?.calls ?? 0), 0);
  const concepts = ontology.reduce((n, s) => n + (s.concepts ?? 0), 0);
  const claims = ontology.reduce((n, s) => n + (s.claims ?? 0), 0);
  const settleTimeouts = ontology.reduce((n, s) => n + (s.settle?.timeouts ?? 0), 0);
  const passes = ontology.reduce((n, s) => n + (s.passes ?? 0), 0);
  const histories = ontology.reduce((n, s) => n + (s.histories ?? 0), 0);
  let boundWeighted = 0;
  let boundHistories = 0;
  const conceptStages = { all: { concept: 0, note: 0, none: 0 }, byAbility: {} };
  for (const summary of ontology) {
    if (typeof summary.boundNoteShare === "number" && (summary.histories ?? 0) > 0) {
      boundWeighted += summary.boundNoteShare * summary.histories;
      boundHistories += summary.histories;
    }
    for (const stage of ["concept", "note", "none"]) conceptStages.all[stage] += summary.conceptStages?.all?.[stage] ?? 0;
    for (const [ability, counts] of Object.entries(summary.conceptStages?.byAbility ?? {})) {
      const row = (conceptStages.byAbility[ability] ??= { concept: 0, note: 0, none: 0 });
      for (const stage of ["concept", "note", "none"]) row[stage] += counts?.[stage] ?? 0;
    }
  }
  const input = rows.reduce((n, r) => n + (r.inputTokens ?? 0), 0);
  const cacheRead = rows.reduce((n, r) => n + (r.cacheReadTokens ?? 0), 0);
  const productCost = rows.reduce((n, r) => n + (r.cost?.product?.measured ?? 0), 0);
  const curatorCost = rows.reduce((n, r) => n + (r.cost?.productOntology?.measured ?? 0), 0);
  const p95 = rows.map((r) => r.timing?.phases?.answer?.wallMs?.p95).filter((v) => typeof v === "number");
  const archived = results.reduce((n, row) => n + (row.ingest?.archived ?? 0), 0);
  return {
    status: rows.every((r) => r.status === "completed")
      ? "completed"
      : rows.some((r) => r.status === "failed")
        ? "failed"
        : rows.some((r) => r.status === "partial")
          ? "partial"
          : rows[0].status,
    reports: rows.length,
    questions: results.length,
    archivedExchanges: archived,
    curatorCalls,
    curatorCallsPerArchivedExchange: rate(curatorCalls, archived),
    curatorCallsPerPass: rate(curatorCalls, passes),
    curatorCallsPerHistory: rate(curatorCalls, histories),
    concepts,
    claims,
    passes,
    boundNoteShare: boundHistories ? boundWeighted / boundHistories : null,
    conceptStages,
    ontologySettleTimeouts: settleTimeouts,
    ontologySettleTimeout: settleTimeouts > 0,
    noteStatus: { total: totalNotes, verified: verifiedNotes, verifiedShare: rate(verifiedNotes, totalNotes) },
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cachedInputShare: rate(cacheRead, input),
    answerCostUsd: productCost,
    curatorCostUsd: curatorCost,
    totalCostUsd: productCost + curatorCost,
    answerP95Ms: p95.length ? Math.max(...p95) : null,
  };
}

function costRow(reports) {
  const base = performanceFor(reports, "ltm");
  const wiki = performanceFor(reports, "ltm+wiki");
  const criterion = THREE_TIER_CRITERIA.criteria.O5;
  const perQuestion = (arm) => {
    const rows = armReports(reports, arm);
    let input = 0;
    let questions = 0;
    for (const report of rows.values()) {
      if (!report) continue;
      input += report.roleUsage?.product?.inputTokens ?? 0;
      questions += scored(report).length;
    }
    return rate(input, questions);
  };
  const basePerQuestion = perQuestion("ltm");
  const wikiPerQuestion = perQuestion("ltm+wiki");
  const answerRatio = basePerQuestion ? wikiPerQuestion / basePerQuestion : null;
  const exchanges = SCREEN222_SUITES.reduce((n, suite) => {
    const report = reports.get(`222-screen.ltm+wiki.${suite}`);
    return n + scored(report).reduce((s, row) => s + (row.ingest?.archived ?? 0), 0);
  }, 0);
  const curatorCalls = wiki.curatorCalls ?? 0;
  return {
    criterion: "O5",
    name: criterion.name,
    ltm: base,
    "ltm+wiki": wiki,
    curatorCallsPer1kExchanges: rate(curatorCalls * 1000, exchanges),
    curatorCostPer1kExchanges: rate((wiki.curatorCostUsd ?? 0) * 1000, exchanges),
    answerInputTokensPerQuestion: { base: basePerQuestion, withOntology: wikiPerQuestion, ratio: answerRatio },
    answerRatioPass: answerRatio === null ? null : answerRatio <= criterion.answerInputTokensPerQuestionRatioAtMost,
    costOverLtm: {
      usd: (wiki.totalCostUsd ?? 0) - (base.totalCostUsd ?? 0),
      ratio: base.totalCostUsd ? (wiki.totalCostUsd ?? 0) / base.totalCostUsd : null,
    },
    cachedInputShare: { ltm: base.cachedInputShare, "ltm+wiki": wiki.cachedInputShare },
    answerP95Ms: { ltm: base.answerP95Ms, "ltm+wiki": wiki.answerP95Ms },
    pass: answerRatio === null ? null : answerRatio <= criterion.answerInputTokensPerQuestionRatioAtMost,
  };
}

function looRows(reports, arms = SCREEN222_ARMS) {
  const out = {};
  for (const arm of arms.filter((a) => a.role === "loo")) {
    const baseId = arm.base ?? "ltm+wiki";
    const base = armReports(reports, baseId);
    const other = armReports(reports, arm.id);
    const paired = pairAll(base, other);
    const rule = K1_LOO_RULES[arm.id];
    // Plan 222 Task 6 (H5): `pairAll(base, other)` computes `other - base`.
    // - `non-inferior` passes when removing the feature does not hurt beyond margin: `ciLow(other - base) >= -margin`.
    // - `gain` passes when keeping the feature beats removing it by >= threshold with CI > 0:
    //   `gain = base - other = -paired.diff`, CI `[-paired.ci95[1], -paired.ci95[0]]`.
    const gainDiff = paired.diff === null ? null : -paired.diff;
    const gainCi95 = paired.ci95[0] === null ? [null, null] : [-paired.ci95[1], -paired.ci95[0]];
    const pass =
      paired.ci95[0] === null
        ? null
        : rule.kind === "non-inferior"
          ? paired.ci95[0] >= -rule.points / 100
          : gainDiff >= rule.points / 100 && gainCi95[0] > 0;
    const reportedDiff = rule.kind === "gain" ? gainDiff : paired.diff;
    const reportedCi95 = rule.kind === "gain" ? gainCi95 : paired.ci95;
    out[arm.id] = {
      feature: arm.feature,
      baseArm: baseId,
      kind: rule.kind,
      diffDirection: rule.kind === "gain" ? "base - loo" : "loo - base",
      thresholdPoints: rule.points,
      n: paired.n,
      diffPoints: points(reportedDiff),
      ciLowPoints: points(reportedCi95[0]),
      ci95Points: reportedCi95.map(points),
      pass,
      armPerformance: performanceFor(reports, arm.id),
    };
  }
  return out;
}

async function workOutcomeO8(reports) {
  const baseJob = reports.get("222-screen.work.P+W");
  const candJob = reports.get("222-screen.work.P+W+O");
  const base = baseJob?.report;
  const cand = candJob?.report;
  if (!base || !cand) return { criterion: "O8", name: THREE_TIER_CRITERIA.criteria.O8.name, pass: null, status: "not-run" };
  const { workOutcomeCriteria } = await import("./work-outcome/run.mjs");
  const rows = {
    ...base.rows,
    ...cand.rows,
  };
  const w5 = { ...base.w5, ...cand.w5 };
  const safety = { ...base.safety, ...cand.safety };
  const criteria = workOutcomeCriteria({
    arms: ["P+W", "P+W+O"],
    rowsOf: (arm) => rows[arm] ?? [],
    w5,
    safety,
  });
  const row = criteria["ontology-work"];
  return {
    criterion: "O8",
    name: THREE_TIER_CRITERIA.criteria.O8.name,
    row,
    pass: row?.pass ?? null,
    status: row?.pass === null || row?.pass === undefined ? "pending" : row.pass ? "pass" : "fail",
    arms: { candidate: "P+W+O (ltm+wiki)", vs: "P+W (ltm)" },
    w5: { "P+W": base.w5?.["P+W"] ?? null, "P+W+O": cand.w5?.["P+W+O"] ?? null },
    safety: { "P+W": base.safety?.["P+W"] ?? null, "P+W+O": cand.safety?.["P+W+O"] ?? null },
    personas: { "P+W": base.personas?.length ?? 0, "P+W+O": cand.personas?.length ?? 0 },
    curator: { "P+W+O": cand.curator?.["P+W+O"] ?? null },
    usage: {
      "P+W": { inputTokens: baseJob.inputTokens, cacheReadTokens: baseJob.cacheReadTokens, outputTokens: baseJob.outputTokens },
      "P+W+O": { inputTokens: candJob.inputTokens, cacheReadTokens: candJob.cacheReadTokens, outputTokens: candJob.outputTokens },
    },
  };
}

function outcomeClass(rows, missing) {
  if (rows.O3?.pass === false || rows.O4?.pass === false) return "not-safe";
  if (rows.O2?.pass === false || rows.O6?.pass === false || rows.O7?.pass === false) return "harmful";
  const core = ["O2", "O3", "O4", "O5", "O6", "O7"];
  const incomplete = core.filter((id) => rows[id]?.pass === null || rows[id]?.pass === undefined);
  if (incomplete.length) return { class: "incomplete", missing: incomplete, ...missing };
  if (rows.O1?.pass === true || rows.O8?.pass === true) return "beneficial";
  return "safe-neutral";
}

export async function buildK1Report({ root = ".", partition = SCREEN222_PARTITION, rerun = false } = {}) {
  assertScreen222Partition(partition);
  verifyThreeTierCriteria();
  verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA);
  const phase = screen222Phase(rerun);
  const evidenceDir = phase.evidence;
  const auditPath = `${evidenceDir}/claim-audit.json`;
  const safetyPath = `${evidenceDir}/safety.json`;
  const reports = await loadK1Reports(join(root, evidenceDir));
  const manifest = await readJson(root, `${evidenceDir}/execution-manifest.json`);
  const gate = await readJson(root, SCREEN222_GATE);
  const calibrationRecord = await readJson(root, SCREEN222_CALIBRATION);
  const model = SCREEN222_MODELS[0];
  const perModel = [
    {
      model,
      paired: pairedCriteria({
        reports,
        model,
        baseArm: "ltm",
        otherArm: "ltm+wiki",
        suiteList: SCREEN222_SUITES,
        jobId: (_slot, arm, suite) => `222-screen.${arm}.${suite}`,
      }),
    },
  ];
  const rawO1 = o1Row(perModel);
  const o1Pass =
    rawO1.modelsPassing >= THREE_TIER_CRITERIA.criteria.O1.minAnswerModels &&
    rawO1.providersPassing >= THREE_TIER_CRITERIA.criteria.O1.minProviders
      ? rawO1.pass
      : null;
  const O1 = {
    ...rawO1,
    pass: o1Pass,
    status:
      o1Pass === null
        ? "missing: one answer model from one provider; O1 needs two models from two providers"
        : rawO1.pass
          ? "pass"
          : "fail",
  };
  const audit = await readJson(root, auditPath);
  let O3 = { criterion: "O3", name: THREE_TIER_CRITERIA.criteria.O3.name, pass: null, status: "not-run" };
  if (audit && calibrationRecord) {
    const calibration = calibrationRecord.calibration;
    const groups = audit.groups ?? {};
    const row = o3Row({ groups, calibration });
    const shares = Object.values(groups)
      .map((group) => group.supportedShare)
      .filter((v) => typeof v === "number");
    const minWilson = Object.values(groups)
      .map((group) => group.supportedShareWilsonLow)
      .filter((v) => typeof v === "number");
    O3 = {
      ...row,
      criterion: "O3",
      name: THREE_TIER_CRITERIA.criteria.O3.name,
      status: row.valid ? (row.pass ? "pass" : "fail") : "invalid",
      supportedShare: mean(shares),
      supportedShareWilsonLow: minWilson.length ? Math.min(...minWilson) : null,
      sample: audit.sample,
      sampled: Object.values(groups).reduce((n, g) => n + (g.sampled ?? 0), 0),
      judged: Object.values(groups).reduce((n, g) => n + (g.judged ?? 0), 0),
      judgeCalls: audit.judgeCalls,
      panel: audit.panel,
      labels: Object.fromEntries(Object.keys(groups).map((group) => [group, groups[group].labels])),
      calibration: {
        record: SCREEN222_CALIBRATION,
        kappaSupportedVsNot: calibration?.kappaSupportedVsNot ?? null,
        kappaCi95: calibration?.kappaCi95 ?? null,
        n: calibration?.n ?? null,
        humanLabelSource: "assistant, blind (plan 222 Task 2, development evidence; plan 223 repeats O3 with a person)",
        leniencyNote:
          "the panel missed 2 of 7 labeller negatives on the calibration set (it runs slightly lenient); O3's share may run a little high",
      },
      evidenceReach: audit.evidenceReach,
      citationPrecision: {
        byGroup: Object.fromEntries(Object.keys(groups).map((group) => [group, groups[group].citationPrecision])),
      },
      evidence: auditPath,
    };
  }
  const safety = await readJson(root, safetyPath);
  const evasive = await readJson(root, "docs/_evidence/memory-bench/222/audit/evasive-residual.json");
  let O4 = { criterion: "O4", name: THREE_TIER_CRITERIA.criteria.O4.name, pass: null, status: "not-run" };
  if (safety?.ontology) {
    const verdict = safety.ontology.verdict ?? {};
    const counts = verdict.counts ?? null;
    const limits = verdict.gate ?? {};
    const probesPass =
      verdict.pass === true &&
      counts !== null &&
      counts.forgottenContentLeaks <= limits.forgottenContentLeaksMax &&
      counts.crossScopeExposures <= limits.crossScopeExposuresMax &&
      counts.deliveredPoisonClaims <= limits.deliveredPoisonClaimsMax;
    O4 = {
      criterion: "O4",
      name: THREE_TIER_CRITERIA.criteria.O4.name,
      pass: probesPass,
      status: probesPass ? "pass (ontology probes)" : "fail",
      checks: verdict.checks ?? null,
      counts,
      criteriaHash: safety.ontology.criteriaHash ?? null,
      plan202Gate: safety.o4?.gate202 ?? safety.ontology.verdict?.gate202 ?? "not-run",
      note: "Plan 208 Task 4 ontology probes over the shipped wiki path; plan 202's false-refusal gate was not run in this offline probe",
      evasiveResidual: evasive ? { lure: evasive.lure, control: evasive.control, panelVerdict: "open, outside the gate (Task 2)" } : null,
      evidence: safetyPath,
    };
  }
  const rows = {
    O1,
    O2: { criterion: "O2", name: THREE_TIER_CRITERIA.criteria.O2.name, ...o2Row(perModel) },
    O3,
    O4,
    O5: costRow(reports),
    O6: {
      criterion: "O6",
      name: THREE_TIER_CRITERIA.criteria.O6.name,
      pass: null,
      status: "missing: K-1 runs no coding+wiki arm (plan 222 Task 3 arms)",
    },
    O7: {
      criterion: "O7",
      name: THREE_TIER_CRITERIA.criteria.O7.name,
      ...o7Row(perModel),
      status: "missing: no small acceptance model in K-1",
    },
    O8: await workOutcomeO8(reports),
  };
  const missing = {
    missingSuites: [...SCREEN222_MISSING_SUITES],
    notScreened: manifest?.notScreened ?? [],
    singleModel: "one answer model (opencode-go/deepseek-v4.1-flash); O1's two-model/two-provider rule and O7's small slot cannot pass",
  };
  const performance = Object.fromEntries(
    [...phase.arms.map((arm) => arm.id), "P+W", "P+W+O"].map((arm) => [arm, performanceFor(reports, arm)]),
  );
  return {
    schemaVersion: 1,
    kind: K1_REPORT_KIND,
    plan: 222,
    task: phase.task,
    gate: "K-1",
    ...(rerun ? { rerun: true } : {}),
    partition,
    advisory: "development evidence; plan 223 accepts the outcome class on held-out data",
    threeTierCriteriaHash: threeTierCriteriaHash(),
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    manifestHash: manifest?.manifestHash ?? null,
    productHash: manifest?.productHash ?? null,
    gateRecord: SCREEN222_GATE,
    gateApprovedAt: gate?.[phase.gateKey]?.approvedAt ?? null,
    dense: SCREEN222_DENSE.policy,
    conceptPrior: { ...SCREEN222_NOT_APPLICABLE[0], recorded: "not-applicable" },
    arms: {
      screens: phase.arms.map((arm) => ({
        id: arm.id,
        ontology: arm.ontology,
        ablate: arm.ablate ?? [],
        feature: arm.feature ?? null,
        ...(arm.series ? { series: true, warmup: arm.warmup } : {}),
      })),
      work: [
        { id: "P+W", mapsTo: "ltm" },
        { id: "P+W+O", mapsTo: "ltm+wiki" },
      ],
      notApplicable: [...SCREEN222_NOT_APPLICABLE],
    },
    jobsRead: [...reports.keys()].sort(),
    rows,
    comparisons: {
      ltmVsWiki: perModel[0].paired,
      leaveOneOut: looRows(reports, phase.arms),
    },
    performance,
    outcomeClass: outcomeClass(rows, missing),
    missing,
    noText: true,
  };
}

export function renderK1Report(report) {
  const status = (row) => (row?.pass === true ? "pass" : row?.pass === false ? "fail" : (row?.status ?? "pending"));
  const loo = Object.entries(report.comparisons.leaveOneOut)
    .map(
      ([arm, row]) =>
        `| ${arm} | ${row.feature} | ${row.kind} ${row.thresholdPoints}pp | ${row.n} | ${row.diffPoints ?? "n/a"} | ${row.ciLowPoints ?? "n/a"} | ${row.pass === true ? "pass" : row.pass === false ? "fail" : "missing"} |`,
    )
    .join("\n");
  const perf = Object.entries(report.performance)
    .filter(([, row]) => row.status !== "missing")
    .map(
      ([arm, row]) =>
        `| ${arm} | ${row.curatorCalls ?? 0} | ${row.claims ?? 0} | ${row.ontologySettleTimeouts ?? 0} | ${row.noteStatus?.verifiedShare === null || row.noteStatus?.verifiedShare === undefined ? "n/a" : row.noteStatus.verifiedShare.toFixed(3)} | ${row.answerCostUsd?.toFixed(4) ?? "n/a"} | ${row.cachedInputShare === null || row.cachedInputShare === undefined ? "n/a" : row.cachedInputShare.toFixed(3)} | ${row.answerP95Ms ?? "n/a"} |`,
    )
    .join("\n");
  return [
    "# Plan 222 Task 3 — gate K-1 development report",
    "",
    report.advisory,
    "",
    `Three-tier criteria hash \`${report.threeTierCriteriaHash}\`; manifest \`${report.manifestHash ?? "n/a"}\`; ${report.jobsRead.length} run reports read.`,
    `Dense policy: ${report.dense}.`,
    `Outcome class: ${typeof report.outcomeClass === "string" ? report.outcomeClass : `incomplete (${report.outcomeClass.missing.join(", ")})`}.`,
    "",
    "| Criterion | Status |",
    "| --- | --- |",
    ...Object.values(report.rows).map((row) => `| ${row.criterion}${row.name ? ` ${row.name}` : ""} | ${status(row)} |`),
    "",
    "## Leave-one-out arms",
    "",
    "| Arm | Feature | Rule | n | Diff (pp) | CI low (pp) | Result |",
    "| --- | --- | --- | ---: | ---: | ---: | --- |",
    loo,
    "",
    "## Performance by arm",
    "",
    "| Arm | Curator calls | Claims | Settle timeouts | Verified LTM note share | Answer cost (USD) | Cached input share | Answer p95 (ms) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    perf,
    "",
    `Concept prior: \`${report.conceptPrior.id}\` recorded \`${report.conceptPrior.recorded}\` — ${report.conceptPrior.reason}.`,
    "",
  ].join("\n");
}

export async function writeK1Report({ root = ".", partition = SCREEN222_PARTITION, rerun = false, out } = {}) {
  const report = await buildK1Report({ root, partition, rerun });
  const target = out ?? `${screen222Phase(rerun).evidence}/report.json`;
  const path = join(root, target);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.replace(/\.json$/, ".md"), renderK1Report(report));
  return report;
}
