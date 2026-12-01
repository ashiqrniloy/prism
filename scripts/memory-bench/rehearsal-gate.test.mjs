import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  assertM3Gate,
  assertM3Paired,
  assertM3Partition,
  M3_COMPARATORS,
  M3_JUDGES,
  M3_ROUTES,
  M3_SUITE_ARMS,
  M3_TIERED_REHEARSAL,
  m3CarriedArms,
  m3Checkpoint,
  m3Jobs,
  m3PairedJobs,
  m3QaPair,
  m3WorkPair,
  tokensPerSuccess,
} from "./rehearsal-gate.mjs";
import { pairedAnalysis } from "./stats.mjs";
import { comparePaired } from "./work-outcome/metrics.mjs";

const strip = (job) => {
  const {
    id: _i,
    role: _r,
    arm: _a,
    config: _c,
    worker: _w,
    rehearsalModel: _m,
    answersDir: _d,
    judgeCacheDir: _j,
    writeSnapshot: _s,
    sitting: _t,
    ...rest
  } = job;
  return rest;
};

test("gate_m3_arms_paired_on_identical_items", () => {
  const jobs = m3PairedJobs();
  assert.doesNotThrow(() => assertM3Paired(jobs));
  for (const [suite, arms] of Object.entries(M3_SUITE_ARMS)) {
    const group = jobs.filter((job) => job.suite === suite);
    // Each arm is a paid job or a whole carried free-phase report, never both.
    assert.deepEqual([...group.map((job) => job.arm), ...m3CarriedArms(suite)].sort(), [...arms].sort(), suite);
    for (const arm of m3CarriedArms(suite)) assert.ok(!group.some((job) => job.arm === arm), `${suite}.${arm} carried and run`);
    assert.ok(arms.includes(M3_COMPARATORS[suite]));
    for (const job of group) {
      assert.equal(job.subset, "dev", job.id);
      assert.equal(job.provider, "opencode-go");
      assert.equal(job.model, "hy4-flash");
    }
  }
  // The decision arms: R2 full-r vs session (carried from the free phase), R6 full-r vs P; AMA-Bench beside R5.
  assert.deepEqual(M3_SUITE_ARMS["work-outcome"].slice(0, 3), ["full-r", "session", "P"]);
  assert.deepEqual(m3CarriedArms("work-outcome").sort(), ["P", "full-r", "session"]);
  assert.equal(M3_COMPARATORS["work-outcome"], "session");
  assert.equal(M3_COMPARATORS.locomo, "P");
  // R6's paid jobs answer the same questions: the temporal dev ids the free full-r job did not score.
  const locomo = jobs.filter((job) => job.suite === "locomo");
  assert.deepEqual(locomo[0].questionIds, locomo[1].questionIds);
  // A job that differs in more than its arm is refused.
  const changed = jobs.map((job) => (job.id.endsWith("ama-bench.P") ? { ...job, judges: "opencode-go/other" } : job));
  assert.throws(() => assertM3Paired(changed), /differ in more than the arm/);
  assert.throws(() => assertM3Paired(jobs.filter((job) => !job.id.endsWith("locomo.P"))), /every arm once/);
  // Only dev: held-out partitions are gate A's.
  assert.throws(() => assertM3Partition("heldout-a"), /gate A/);
});

test("gate_m3_leave_one_out_arms_paired_on_identical_items", () => {
  const jobs = m3PairedJobs();
  const work = jobs.filter((job) => job.suite === "work-outcome");
  const first = strip(work[0]);
  for (const arm of ["full-r-noprobation", "full-r-nosteps", "full-r-tiered", "fold"])
    assert.deepEqual(strip(work.find((job) => job.arm === arm)), first, arm);
  // The tiered arm's Rehearsal route is the only route difference; the judges never answer.
  assert.equal(work.find((job) => job.arm === "full-r-tiered").rehearsalModel, M3_TIERED_REHEARSAL);
  for (const job of jobs) assert.ok(!M3_JUDGES.includes(`${job.provider}/${job.model}`));
  const lifecycle = jobs.filter((job) => job.suite === "multi-session-lifecycle");
  assert.deepEqual(lifecycle.map((job) => job.arm).sort(), ["full-r", "full-r-noprobation", "full-r-tiered"]);
  // Leave-one-out arms run after every decision row's jobs (a quota stop leaves the decision rows).
  const decisions = jobs.filter((job) => (job.suite === "multi-session-lifecycle" && job.arm === "full-r") || job.suite === "locomo");
  const last = Math.max(...decisions.map((job) => job.sitting));
  for (const job of jobs.filter((job) => !decisions.includes(job))) assert.ok(job.sitting > last, job.id);
});

test("gate_m3_owner_gate_binds_the_manifest", () => {
  const manifest = { manifestHash: "a".repeat(64), memoryModelCriteriaHash: "b".repeat(64), criteriaHash: "c".repeat(64) };
  const gate = {
    kind: "memory-model-owner-gate",
    plan: 219,
    gate: "M-3",
    approved: true,
    approvedBy: "owner",
    text: "owner words",
    manifestHash: manifest.manifestHash,
    memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
    criteriaHash: manifest.criteriaHash,
    partitions: ["dev"],
    budget: { provider: "opencode-go" },
    models: { answer: "opencode-go/hy4-flash-free", judges: [...M3_JUDGES] },
  };
  assert.equal(assertM3Gate(gate, manifest), gate);
  assert.throws(() => assertM3Gate({ ...gate, approved: false }, manifest), /owner's word/);
  assert.throws(() => assertM3Gate({ ...gate, manifestHash: "d".repeat(64) }, manifest), /differs from the approved/);
  assert.throws(() => assertM3Gate({ ...gate, partitions: ["dev", "heldout-a"] }, manifest), /dev partition only/);
  assert.throws(() => assertM3Gate({ ...gate, models: { answer: "openrouter/x:free" } }, manifest), /outside the gate M-3 models/);
  assert.ok(M3_ROUTES.every((ref) => ref.startsWith("opencode-go/")));
});

test("gate_m3_records_the_r1_checkpoint_for_plans_220_and_221", () => {
  assert.equal(m3Checkpoint("pass").plans220And221, "run as written");
  for (const status of ["fail", "missing"]) {
    const checkpoint = m3Checkpoint(status);
    assert.equal(checkpoint.r1, status);
    assert.match(checkpoint.plans220And221, /plan 220 Tasks 4 and 6/);
    assert.match(checkpoint.plans220And221, /plan 221 Task 5's trigger job/);
  }
});

test("gate_m3_pairs_work_rows_and_qa_items_on_identical_ids", () => {
  const rows = (offset) =>
    Array.from({ length: 24 }, (_, k) => ({ id: `p${k % 6}-s${k}`, cluster: `p${k % 6}`, W1: (k + offset) % 3 === 0 ? 1 : 0, W6: k % 2 }));
  const pair = m3WorkPair(rows(0), rows(1).slice(0, 20), "W1", comparePaired);
  assert.equal(pair.n, 20);
  assert.equal(pair.models.length, 1);
  assert.ok(pair.models[0].ciLow <= pair.models[0].estimate && pair.models[0].estimate <= pair.models[0].ciHigh);
  assert.equal(m3WorkPair(null, rows(0), "W1", comparePaired), null);
  const items = (flip) =>
    Array.from({ length: 12 }, (_, k) => ({
      id: `q${k}`,
      cluster: `c${k % 4}`,
      ability: "temporal",
      correct: (k + flip) % 2 === 0,
      evidenceAllRequired: k % 3 !== 0,
    }));
  const qa = m3QaPair(items(0), items(1), { pairedAnalysis, suite: "locomo" });
  assert.equal(qa.n, 12);
  assert.deepEqual(Object.keys(qa.coverage), ["locomo:temporal"]);
  const report = { status: "completed", inputTokens: 900, outputTokens: 100, report: { rows: { "full-r": rows(0) } } };
  assert.deepEqual(tokensPerSuccess(report, "full-r"), { sessions: 24, successes: 12, tokens: 1000, perSuccess: 83 });
});

test("f4_protocol_pinned_and_unchanged", async () => {
  const { CLEANUP_CRITERIA } = await import("./robustness.mjs");
  const { M3_F4_ARMS, M3_F4_NOT_RUN } = await import("./rehearsal-gate.mjs");
  const leg = CLEANUP_CRITERIA.preRegistered.f4DiagnosticLeg;
  // The protocol is used unchanged: C-1's pre-registered suites, threshold and read-time controls.
  assert.deepEqual(leg.suites, ["beam-100k/dev", "locomo/dev", "longmemeval-m/dev"]);
  assert.equal(leg.thresholdShare, 0.05);
  const c1 = await import("./cleanup-campaign.mjs");
  assert.equal(typeof c1.f4LegRow, "function");
  const f4 = m3Jobs().filter((job) => job.f4Suite);
  for (const suite of ["beam-100k", "locomo", "longmemeval-m"]) {
    const legs = f4.filter((job) => job.f4Suite === suite);
    assert.deepEqual(
      legs.find((job) => job.arm === "f4-readtime").ablate,
      // C-1's controls less the supersession hint, which plan 210 Task 7 removed from the product.
      ["fabric.recall.gather=true", "fabric.recall.expansion=true", "fabric.inject.cardExcerpt=query"],
    );
    assert.equal(legs.find((job) => job.arm === "oracle").config, "oracle");
    for (const job of legs) assert.equal(job.subset, "dev");
  }
  assert.deepEqual(Object.keys(M3_F4_ARMS).sort(), ["f4-readtime", "oracle"]);
  for (const suite of ["beam-100k", "locomo", "longmemeval-m"]) assert.ok(M3_F4_NOT_RUN[`${suite}.full-r`], suite);
});

test("task17_disposition_recorded_against_original_bars", async () => {
  const { m3Task17Disposition } = await import("./rehearsal-gate.mjs");
  const { C1_F4_ORIGINAL_BARS } = await import("./cleanup-campaign.mjs");
  // Nothing measured: unmeasured, and every original bar is named (plus F4 itself).
  const none = m3Task17Disposition({});
  assert.equal(none.disposition, "unmeasured");
  assert.equal(none.extractorBuilt, false);
  for (const bar of C1_F4_ORIGINAL_BARS) assert.ok(none.bars[bar], bar);
  assert.ok(none.openBars.includes("f4-resolved"));
  // Every bar met: not-needed.
  const ok = { models: [{ ciLow: 0 }] };
  const all = m3Task17Disposition({
    f4: { "f4-readtime": { disposition: "not-needed" }, "full-r": { disposition: "not-needed" } },
    lifecycle: {
      status: "completed",
      seeds: [{ sessions: 100 }],
      summary: { writes: 10, uncitedWrites: 0, failures: { sessions: 1 }, rehearsal: { calls: 1 } },
      usage: { free: { byRoute: { worker: {} } }, paid: null },
    },
    r2: { W1: ok, W2: ok, W3: ok },
  });
  assert.deepEqual(all.openBars, []);
  assert.equal(all.disposition, "not-needed");
  // One regression keeps it unmeasured with that bar named.
  const regress = m3Task17Disposition({ r2: { W1: { models: [{ ciLow: -5 }] } } });
  assert.equal(regress.bars["no-regression"].status, "failed");
});

test("full_r_snapshots_kept_and_hashed_without_text_in_evidence", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const path = "docs/_evidence/memory-bench/memory-model/M-3/evidence.json";
  if (!existsSync(path)) return; // built by acceptance-report.mjs --build after the gate run
  const evidence = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(evidence.snapshots.length, 7);
  for (const snapshot of evidence.snapshots) {
    assert.match(snapshot.sha256, /^[0-9a-f]{64}$/);
    assert.match(snapshot.path, /^\.cache\/memory-bench\/219\/full-r\//);
  }
  // Evidence is ids, counts and hashes: no field longer than a reason sentence, so no note or fixture text.
  const longest = (value) =>
    typeof value === "string" ? value.length : value && typeof value === "object" ? Math.max(0, ...Object.values(value).map(longest)) : 0;
  assert.ok(longest(evidence) < 600, "no long free text in the evidence");
});
