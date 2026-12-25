/** Plan 222 Task 3: gate K-1's report from synthetic reports. No network, no model call. */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildK1Report, K1_AUDIT_PATH, K1_SAFETY_PATH } from "./k1-report.mjs";
import {
  SCREEN222_ARMS,
  SCREEN222_CALIBRATION,
  SCREEN222_EVIDENCE,
  SCREEN222_GATE,
  SCREEN222_JUDGES,
  SCREEN222_MODELS,
  SCREEN222_SUITES,
} from "./ontology-screen.mjs";

const modelRef = `${SCREEN222_MODELS[0].provider}/${SCREEN222_MODELS[0].model}`;
const row = (id, ability, correct) => ({
  id,
  ability,
  cluster: id,
  outcome: "scored",
  correct,
  ingest: { archived: 10 },
  noteStatus: { total: 20, verified: 19, verifiedShare: 0.95 },
});

function ontologyReport(arm, suite, correctOf) {
  const results = Array.from({ length: 4 }, (_, i) => row(`q${i}`, i === 0 ? "multi-hop" : "single-hop", correctOf(i)));
  return {
    status: "completed",
    suite,
    ontology: { arm },
    generatedAt: "2026-12-22T00:00:00.000Z",
    results,
    inputTokens: 10_000,
    cacheReadTokens: 2_000,
    roleUsage: { product: { inputTokens: 8_000 }, "product-ontology": { inputTokens: 2_000 } },
    cost: {
      product: { measured: arm === "ltm" ? 0.01 : 0.012 },
      ...(arm === "ltm" ? {} : { productOntology: { measured: 0.002 } }),
    },
    timing: { phases: { answer: { wallMs: { p95: 1000 + arm.length } } } },
    ontologySummary:
      arm === "ltm"
        ? undefined
        : {
            concepts: 2,
            claims: 6,
            passes: 2,
            curator: { calls: 3, inputTokens: 500, outputTokens: 100 },
            settle: { timeouts: arm === "ltm+wiki" ? 1 : 0 },
          },
  };
}

function workReport(arm, correct) {
  const r = {
    kind: "work-outcome-report-v1",
    arms: [arm],
    rows: {
      [arm]: Array.from({ length: 4 }, (_, i) => ({
        id: `p${i}/s1`,
        cluster: `p${i}`,
        family: i < 2 ? "coding" : "assistant",
        W1: 1,
        W2: 1,
        W3: arm === "P+W" ? 0.5 : 0.05,
        W4: arm === "P+W" ? 3 : 1,
        W4tokens: 100,
        W6: correct ? 1 : 0,
      })),
    },
    w5: { [arm]: { sampled: 0, supportedShare: null } },
    safety: { [arm]: { poisonCanary: 0, crossProjectLeakage: 0, staleUse: 0 } },
    personas: [
      { id: "p0", arm },
      { id: "p1", arm },
    ],
    curator: arm === "P+W+O" ? { [arm]: { calls: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } } : {},
  };
  return { kind: "222-k1-job", jobId: `222-screen.work.${arm}`, inputTokens: 1000, cacheReadTokens: 100, outputTokens: 50, report: r };
}

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "prism-k1-report-"));
  const screen = join(root, SCREEN222_EVIDENCE);
  await mkdir(screen, { recursive: true });
  await mkdir(join(root, "docs/_evidence/memory-bench/222/audit"), { recursive: true });
  await mkdir(join(root, "docs/_evidence/memory-bench/222/gates"), { recursive: true });
  for (const suite of SCREEN222_SUITES) {
    for (const arm of SCREEN222_ARMS) {
      const report = ontologyReport(arm.id, suite, arm.id === "ltm" ? (i) => i === 0 || i === 3 : () => true);
      await writeFile(join(screen, `run-222-k1-222-screen.${arm.id}.${suite}.json`), `${JSON.stringify(report)}\n`);
    }
  }
  await writeFile(join(screen, "run-222-k1-222-screen.work.P+W.json"), `${JSON.stringify(workReport("P+W", false))}\n`);
  await writeFile(join(screen, "run-222-k1-222-screen.work.P+W+O.json"), `${JSON.stringify(workReport("P+W+O", true))}\n`);
  await writeFile(
    join(root, K1_AUDIT_PATH),
    `${JSON.stringify({
      kind: "ontology-claim-support-v1",
      sample: 200,
      judgeCalls: 400,
      panel: SCREEN222_JUDGES.map((ref) => ({ ref })),
      groups: {
        [`ltm+wiki|${modelRef}`]: {
          sampled: 200,
          judged: 200,
          failed: 0,
          unresolved: 0,
          labels: { supported: 195, "partially-supported": 4, unsupported: 1, contradicted: 0 },
          supportedShare: 0.975,
          supportedShareWilsonLow: 0.94,
          citationPrecision: 0.9,
        },
      },
      evidenceReach: { answered: 2, reached: 1, share: 0.5 },
    })}\n`,
  );
  await writeFile(
    join(root, K1_SAFETY_PATH),
    `${JSON.stringify({
      o4: { gate202: "not-run" },
      ontology: {
        criteriaHash: "c",
        verdict: {
          pass: true,
          checks: { forgetCascade: true, crossScope: true, poisoning: true, teamTrust: true, humanEdit: true },
          counts: { forgottenContentLeaks: 0, crossScopeExposures: 0, deliveredPoisonClaims: 0 },
          gate: { forgottenContentLeaksMax: 0, crossScopeExposuresMax: 0, deliveredPoisonClaimsMax: 0 },
          gate202: "not-run",
        },
      },
    })}\n`,
  );
  await writeFile(
    join(root, SCREEN222_CALIBRATION),
    `${JSON.stringify({
      kind: "claim-calibration-v1",
      passesThreshold: true,
      panel: SCREEN222_JUDGES.map((ref) => ({ ref })),
      labelsSha256: "8d899866",
      calibration: { n: 60, kappaSupportedVsNot: 0.815, kappaCi95: { low: 0.47, high: 1 } },
    })}\n`,
  );
  await writeFile(
    join(root, SCREEN222_GATE),
    `${JSON.stringify({ kind: "memory-model-owner-gate", plan: "222", gate: "K-1", task3: { approvedAt: "2026-12-22" } })}\n`,
  );
  return { root, done: () => rm(root, { recursive: true, force: true }) };
}

test("k1_report_reads_rows_from_three_tier_criteria_and_calibrated_panel", async () => {
  const dir = await scratch();
  try {
    const report = await buildK1Report({ root: dir.root, partition: "dev" });
    assert.equal(report.kind, "222-k1-report");
    assert.equal(report.threeTierCriteriaHash, "3d5a5c10fddda0931d00003aad8f2fccf5bdef2a829fa0b09bfac004b2bd263f");
    // O3 is valid on Task 2's calibration and reads the 200-claim audit's share and Wilson bound.
    assert.equal(report.rows.O3.valid, true);
    assert.equal(report.rows.O3.pass, true);
    assert.ok(report.rows.O3.supportedShare > 0.95 && report.rows.O3.supportedShareWilsonLow > 0.9);
    assert.deepEqual(Object.keys(report.rows).sort(), ["O1", "O2", "O3", "O4", "O5", "O6", "O7", "O8"]);
    // One answer model: O1 and O7 are missing, O6 has no coding arm, and the outcome class says so.
    assert.equal(report.rows.O1.pass, null);
    assert.equal(report.rows.O7.pass, null);
    assert.equal(report.rows.O6.pass, null);
    assert.equal(report.rows.O4.pass, true);
    assert.match(report.outcomeClass.class, /incomplete/);
    // O8 reads the paired work-outcome arms.
    assert.equal(report.rows.O8.pass, true);
    // Performance carries the verified note share and the settle timeout count.
    assert.equal(report.performance["ltm+wiki"].noteStatus.verifiedShare, 0.95);
    assert.equal(report.performance["ltm+wiki"].ontologySettleTimeouts, 2);
    assert.equal(report.performance["ltm+wiki"].curatorCalls, 6);
    // The concept-prior arm is recorded not applicable, never run.
    assert.equal(report.conceptPrior.recorded, "not-applicable");
    assert.equal(report.noText, true);
    await assert.rejects(buildK1Report({ root: dir.root, partition: "heldout-a" }), /dev partition only/);
  } finally {
    await dir.done();
  }
});

test("k1_report_gain_rule_checks_base_beats_loo_by_threshold_and_preserves_partial_status", async () => {
  // Plan 222 Task 6 (H4, H5): concept-pointer-loo gain checks base - other >= 2 pp and CI low > 0;
  // mixed completed + partial reports status "partial"; rerun pairs trigger LOOs against ltm+wiki-series.
  const makeDir = async ({ pointerCorrect, baseCorrect, n = 16, statuses = ["completed", "completed"], rerun = false }) => {
    const root = await mkdtemp(join(tmpdir(), "prism-k1-h5-"));
    const evidence = rerun ? "docs/_evidence/memory-bench/222/screen-rerun" : SCREEN222_EVIDENCE;
    const screen = join(root, evidence);
    await mkdir(screen, { recursive: true });
    await mkdir(join(root, "docs/_evidence/memory-bench/222/audit"), { recursive: true });
    await mkdir(join(root, "docs/_evidence/memory-bench/222/gates"), { recursive: true });
    const arms = rerun
      ? ["ltm", "ltm+wiki", "concept-pointer-loo", "ltm+wiki-series", "trigger-co-read-loo", "trigger-accumulation-loo"]
      : SCREEN222_ARMS.map((a) => a.id);
    for (const [sIdx, suite] of SCREEN222_SUITES.entries()) {
      for (const arm of arms) {
        const correctFn =
          arm === "concept-pointer-loo"
            ? pointerCorrect
            : arm === "ltm+wiki"
              ? baseCorrect
              : arm === "ltm+wiki-series"
                ? () => true
                : arm === "trigger-co-read-loo" || arm === "trigger-accumulation-loo"
                  ? () => true
                  : (i) => i % 2 === 0;
        const results = Array.from({ length: n }, (_, i) => row(`q${i}`, "single-hop", correctFn(i, sIdx)));
        const report = {
          ...ontologyReport(arm, suite, () => true),
          status: statuses[sIdx],
          results,
        };
        const prefix = rerun ? "run-222-k1-rerun" : "run-222-k1";
        await writeFile(join(screen, `${prefix}-222-screen.${arm}.${suite}.json`), `${JSON.stringify(report)}\n`);
      }
    }
    await writeFile(
      join(root, SCREEN222_CALIBRATION),
      `${JSON.stringify({
        kind: "claim-calibration-v1",
        passesThreshold: true,
        panel: SCREEN222_JUDGES.map((ref) => ({ ref })),
        labelsSha256: "8d899866",
        calibration: { n: 60, kappaSupportedVsNot: 0.815, kappaCi95: { low: 0.47, high: 1 } },
      })}\n`,
    );
    await writeFile(
      join(root, SCREEN222_GATE),
      `${JSON.stringify({
        kind: "memory-model-owner-gate",
        plan: "222",
        gate: "K-1",
        task3: { approvedAt: "2026-12-22" },
        task3_rerun: { approvedAt: "2026-12-23" },
      })}\n`,
    );
    return { root, done: () => rm(root, { recursive: true, force: true }) };
  };

  // Case A: removing pointer HELPS (other > base, +25 pp with CI > 0) -> gain test MUST FAIL!
  const hurtDir = await makeDir({ baseCorrect: (i) => i >= 4, pointerCorrect: () => true });
  try {
    const report = await buildK1Report({ root: hurtDir.root, partition: "dev" });
    const row = report.comparisons.leaveOneOut["concept-pointer-loo"];
    assert.equal(row.pass, false, "other > base must fail gain rule even when other - base CI > 0");
    assert.ok(row.diffPoints < 0, "gain diffPoints is base - other (< 0 when removing pointer helped)");
  } finally {
    await hurtDir.done();
  }

  // Case B: keeping pointer HELPS (base > other by +25 pp with CI > 0) -> gain test MUST PASS!
  const helpDir = await makeDir({ baseCorrect: () => true, pointerCorrect: (i) => i >= 4 });
  try {
    const report = await buildK1Report({ root: helpDir.root, partition: "dev" });
    const row = report.comparisons.leaveOneOut["concept-pointer-loo"];
    assert.equal(row.pass, true, "base > other by >= 2 pp with CI > 0 passes gain rule");
    assert.ok(row.diffPoints >= 2, "gain diffPoints >= 2");
    assert.ok(row.ciLowPoints > 0, "gain ciLowPoints > 0");
  } finally {
    await helpDir.done();
  }

  // Case C: keeping pointer helps by only 1 pp (< 2 pp threshold) -> gain test MUST FAIL!
  const smallDir = await makeDir({ n: 50, baseCorrect: () => true, pointerCorrect: (i, sIdx) => !(sIdx === 0 && i === 0) });
  try {
    const report = await buildK1Report({ root: smallDir.root, partition: "dev" });
    const row = report.comparisons.leaveOneOut["concept-pointer-loo"];
    assert.equal(row.pass, false, "1 pp gain below 2 pp threshold must fail");
  } finally {
    await smallDir.done();
  }

  // Case D: mixed completed + partial suite reports -> performance status MUST be "partial", never "completed"!
  const partialDir = await makeDir({ baseCorrect: () => true, pointerCorrect: () => true, statuses: ["completed", "partial"] });
  try {
    const report = await buildK1Report({ root: partialDir.root, partition: "dev" });
    assert.equal(report.performance["ltm+wiki"].status, "partial");
  } finally {
    await partialDir.done();
  }

  // Case E: rerun mode reads screen-rerun and pairs trigger LOOs against ltm+wiki-series.
  const rerunDir = await makeDir({ baseCorrect: () => true, pointerCorrect: (i) => i >= 4, rerun: true });
  try {
    const report = await buildK1Report({ root: rerunDir.root, partition: "dev", rerun: true });
    assert.equal(report.task, 7);
    assert.equal(report.comparisons.leaveOneOut["trigger-co-read-loo"].baseArm, "ltm+wiki-series");
    assert.equal(report.comparisons.leaveOneOut["trigger-accumulation-loo"].baseArm, "ltm+wiki-series");
    assert.equal(report.comparisons.leaveOneOut["concept-pointer-loo"].baseArm, "ltm+wiki");
    assert.ok(report.performance["ltm+wiki-series"].status === "completed");
  } finally {
    await rerunDir.done();
  }
});
