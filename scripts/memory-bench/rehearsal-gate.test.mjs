import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeRouteInterruption, permanentFailure, routeUnavailableFailure, runCampaign, transientFailure } from "./campaign.mjs";
import {
  assertGateRoutes,
  assertM3Gate,
  assertM3Paired,
  assertM3Partition,
  assertPairRoutes,
  buildM3Evidence,
  M3_COMPARATORS,
  M3_JUDGES,
  M3_MODEL,
  M3_ROUTES,
  M3_SUITE_ARMS,
  M3_TIERED_REHEARSAL,
  m3CarriedArms,
  m3Checkpoint,
  m3Jobs,
  m3PairedJobs,
  m3QaPair,
  m3WorkPair,
  preflightM3,
  probeOpenCodeGoRoute,
  tokensPerSuccess,
} from "./rehearsal-gate.mjs";
import { memoryModelGateVerdict } from "./robustness.mjs";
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
  const mixedWorker = jobs.map((job) => (job.id.endsWith("ama-bench.P") ? { ...job, worker: "opencode-go/hy4-flash-free" } : job));
  assert.throws(() => assertM3Paired(mixedWorker), /different worker routes/);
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

  // Plan 219.2 Task 17 re-pin (owner decision f4LegAmended, memory-model amendment 15): the leg from gate M-T on.
  // The cleanup criteria's rule, threshold and text stay as plan 210 closed them; the amendment reconciles its
  // "grouping" with the removed hint: grouping is the recall grouping the product always runs.
  const { MEMORY_MODEL_CRITERIA } = await import("./robustness.mjs");
  const { F4_LEG_ARMS, F4_LEG_SUITES, f4LegJobs } = await import("./rehearsal-gate.mjs");
  const decision = MEMORY_MODEL_CRITERIA.ownerDecisions.f4LegAmended;
  assert.match(leg.arms.readTime, /grouping/);
  assert.match(decision.arms.readTime, /grouping \(always on\); no supersession-hint control/);
  assert.deepEqual(F4_LEG_SUITES, ["beam-100k", "locomo"]);
  assert.deepEqual(decision.suites, ["beam-100k/dev", "locomo/dev"]);
  assert.deepEqual(Object.keys(F4_LEG_ARMS).sort(), ["f4-readtime", "full-r", "oracle"]);
  assert.deepEqual(F4_LEG_ARMS["f4-readtime"], M3_F4_ARMS["f4-readtime"], "the read-time arm is the one M-3 ran");
  assert.ok(!F4_LEG_ARMS["f4-readtime"].ablate.some((spec) => spec.includes("supersessionHint")));
  const next = f4LegJobs({ idPrefix: "t.hy4", gateId: "M-T", model: { key: "hy4", provider: "p", model: "m" }, worker: "p/w", cache: "c" });
  assert.equal(next.length, 6);
  for (const job of next) assert.equal(job.subset, "dev");
  assert.throws(() => f4LegJobs({ idPrefix: "t", model: {}, worker: "p/w", cache: "c", partition: "heldout-a" }), /development/);
});

test("f4_full_r_leg_uses_shared_ingest", async () => {
  const { f4LegJobs } = await import("./rehearsal-gate.mjs");
  const { writeSideSnapshotKey } = await import("./replay.mjs");
  const { runBench } = await import("./run.mjs");
  const jobs = f4LegJobs({ idPrefix: "t.hy4", gateId: "M-T", model: { key: "hy4", provider: "p", model: "m" }, worker: "p/w", cache: "c" });
  for (const suite of ["beam-100k", "locomo"]) {
    const fullR = jobs.find((job) => job.f4Suite === suite && job.arm === "full-r");
    assert.equal(fullR.config, "full-r");
    assert.equal(fullR.worker, "p/w");
    assert.equal(fullR.writeSnapshot, `c/f4/${suite}/full-r/snapshots`, "the job keeps its conversation snapshots");
    for (const arm of ["f4-readtime", "oracle"])
      assert.equal(jobs.find((job) => job.f4Suite === suite && job.arm === arm).writeSnapshot, undefined);
  }
  // The job's flags on the QA runner: two questions on one conversation pay one ingest.
  const sessions = [1, 2].map((n) => ({
    id: `s${n}`,
    date: `2024-01-0${n}T00:00:00.000Z`,
    messages: [
      { id: `s${n}-u`, role: "user", text: `Session ${n}: the build target is linux-${n}.` },
      { id: `s${n}-a`, role: "assistant", text: "Noted." },
    ],
  }));
  const ask = (id) => ({
    id,
    question: "Which build target?",
    answers: ["linux-2"],
    ability: "temporal",
    date: "2024-01-05T00:00:00.000Z",
    sessions,
    hasAnswer: true,
  });
  const questions = [ask("c1:1"), ask("c1:2")];
  assert.equal(writeSideSnapshotKey(questions[0], "full-r"), writeSideSnapshotKey(questions[1], "full-r"));
  const dir = await mkdtemp(join(tmpdir(), "f4-full-r-"));
  const fullR = jobs.find((job) => job.arm === "full-r");
  const report = await runBench({ offline: true, config: fullR.config, questions, maxQuestions: 2, writeSnapshot: dir });
  assert.equal((await readdir(dir)).length, 1, "one snapshot for the conversation");
  assert.deepEqual(
    report.results.map((row) => Boolean(row.ingest?.sharedIngest)),
    [false, true],
    "the second question restores the first one's ingest",
  );
});

test("task13_shared_entity_count_from_counts_only", async () => {
  const { sharedEntityCounts, entityTerms } = await import("./entity-overlap.mjs");
  const { task13SharedEntityRow, task13SharedEntityDisposition } = await import("./cleanup-campaign.mjs");
  const round = (id, text) => ({ id, messages: [{ role: "user", text }] });
  // Caroline speaks in every round: a near-universal name links nothing. Zephyr links r1 (hit) to r3 (gold).
  const rounds = [
    round("r0", "Caroline: I painted the fence today."),
    round("r1", "Caroline: My friend from Zephyr Labs called about the release."),
    round("r2", "Caroline: Lunch was good."),
    round("r3", "Caroline: Zephyr Labs moved the launch to March."),
    round("r4", "Caroline: The garden needs water."),
  ];
  assert.equal(entityTerms("Caroline met Zephyr").size, 1, "a sentence's first word is not an entity; Zephyr is");
  assert.equal(entityTerms("build linux-2 now").size, 1, "an identifier is");
  const counts = sharedEntityCounts({ query: "When does the launch happen?", rounds, goldIds: ["r3"], hitIds: ["r1"] });
  // r3 shares "launch" with the query: a query-term miss, not the Task 13 residual.
  assert.deepEqual([counts.goldMissed, counts.goldMissedNotInQuery, counts.goldMissedSharedEntityNotInQuery], [1, 0, 0]);
  const residual = sharedEntityCounts({ query: "What did the company decide?", rounds, goldIds: ["r3"], hitIds: ["r1"] });
  assert.deepEqual([residual.goldMissed, residual.goldMissedNotInQuery, residual.goldMissedSharedEntityNotInQuery], [1, 1, 1]);
  const viaSpeaker = sharedEntityCounts({ query: "What did the company decide?", rounds, goldIds: ["r3"], hitIds: ["r2"] });
  assert.equal(viaSpeaker.goldMissedSharedEntityNotInQuery, 0, "the speaker's name is on every round, so it links nothing");
  const found = sharedEntityCounts({ query: "What did the company decide?", rounds, goldIds: ["r3"], hitIds: ["r1", "r3"] });
  assert.equal(found.goldMissed, 0);
  // Counts only: no id or text leaves the function.
  assert.ok(Object.values(residual).every((value) => typeof value === "number"));

  // The gate reads the counts: 1 of 4 failures carries the residual (25% >= 5%) -> reconsider.
  const row = (id, correct, sharedEntity) => ({
    id,
    ability: "temporal",
    outcome: "scored",
    correct,
    evidenceCounts: sharedEntity === undefined ? { selectedGold: 0 } : { selectedGold: 0, sharedEntity },
  });
  const zero = { goldMissedSharedEntityNotInQuery: 0 };
  const one = { goldMissedSharedEntityNotInQuery: 1 };
  const arm = {
    status: "completed",
    results: [row("a", false, one), row("b", false, zero), row("c", false, zero), row("d", false, zero), row("e", true, zero)],
  };
  const oracle = { status: "completed", results: ["a", "b", "c", "d", "e"].map((id) => row(id, true, zero)) };
  const reconsider = task13SharedEntityRow({ suite: "locomo", model: "m", partition: "dev", arm, oracle });
  assert.deepEqual(
    [reconsider.paired, reconsider.failures, reconsider.sharedEntityNotInQuery, reconsider.share, reconsider.disposition],
    [5, 4, 1, 0.25, "reconsider"],
  );
  const closed = task13SharedEntityRow({
    suite: "locomo",
    model: "m",
    partition: "dev",
    arm: { ...arm, results: arm.results.map((r) => ({ ...r, evidenceCounts: { sharedEntity: zero } })) },
    oracle,
  });
  assert.equal(closed.disposition, "stays-closed");
  // A failure without the counts (a report from before Task 17) is incomplete attribution, never zero.
  const old = { ...arm, results: [...arm.results.slice(1), row("a", false)] };
  assert.equal(task13SharedEntityRow({ suite: "locomo", model: "m", partition: "dev", arm: old, oracle }).disposition, "unmeasured");
  assert.throws(() => task13SharedEntityRow({ suite: "locomo", model: "m", partition: "heldout-a", arm, oracle }), /development/);
  assert.equal(task13SharedEntityDisposition([reconsider, closed]), "reconsider");
  assert.equal(task13SharedEntityDisposition([closed, { disposition: "unmeasured" }]), "unmeasured");
});

test("f4_leg_evidence_reads_both_paths_and_task13", async () => {
  const { f4LegEvidence } = await import("./rehearsal-gate.mjs");
  const zero = { goldMissedSharedEntityNotInQuery: 0 };
  const report = (correct) => ({
    status: "completed",
    provider: "p",
    model: "m",
    results: Array.from({ length: 20 }, (_, k) => ({
      id: `q${k}`,
      ability: "temporal",
      outcome: "scored",
      correct: correct(k),
      evidenceCounts: { selectedGold: 1, candidateGold: 1, sharedEntity: zero },
    })),
  });
  const reports = new Map();
  for (const suite of ["beam-100k", "locomo"]) {
    reports.set(
      `${suite}.oracle`,
      report(() => true),
    );
    reports.set(
      `${suite}.f4-readtime`,
      report(() => true),
    );
    // full-r misses 2 of 20 delivered temporal questions the oracle answers: 10% >= 5% -> fix-and-measure.
    reports.set(
      `${suite}.full-r`,
      report((k) => k >= 2),
    );
  }
  const f4 = await f4LegEvidence({ report: (suite, arm) => reports.get(`${suite}.${arm}`), model: "p/m", partition: "dev" });
  assert.equal(f4["f4-readtime"].disposition, "not-needed");
  assert.equal(f4["full-r"].disposition, "fix-and-measure");
  assert.deepEqual(
    f4["full-r"].rows.map((row) => row.suite),
    ["beam-100k", "locomo"],
  );
  assert.equal(f4.task13SharedEntity["full-r"].disposition, "stays-closed");
  assert.equal(f4.task13SharedEntity.disposition, "stays-closed");
  // A missing full-r report keeps that path unmeasured; the read-time path still resolves.
  reports.delete("locomo.full-r");
  const partial = await f4LegEvidence({ report: (suite, arm) => reports.get(`${suite}.${arm}`), model: "p/m", partition: "dev" });
  assert.equal(partial["full-r"].disposition, "unmeasured");
  assert.equal(partial["f4-readtime"].disposition, "not-needed");
  assert.equal(partial.task13SharedEntity.disposition, "unmeasured");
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

test("cross_route_pair_refused", async () => {
  const freeRoute = "opencode-go/hy4-flash-free";
  const paidRoute = "opencode-go/hy4-flash";

  // 1. A gate manifest must name one answer route, one worker route and one simulator route, and every job must match.
  const validManifest = {
    models: { answer: paidRoute, worker: paidRoute, simulator: paidRoute, tieredRehearsal: M3_TIERED_REHEARSAL },
    jobs: m3Jobs(),
  };
  assert.deepEqual(assertGateRoutes(validManifest), { answer: paidRoute, worker: paidRoute, simulator: paidRoute });
  assert.throws(
    () => assertGateRoutes({ models: { answer: [freeRoute, paidRoute], worker: paidRoute, simulator: paidRoute }, jobs: [] }),
    /GateRoutes/,
  );
  assert.throws(
    () => assertGateRoutes({ models: { answer: paidRoute, worker: `${freeRoute},${paidRoute}`, simulator: paidRoute }, jobs: [] }),
    /GateRoutes/,
  );
  assert.throws(() => assertGateRoutes({ models: { answer: paidRoute, worker: paidRoute }, jobs: [] }), /one simulator route/);
  assert.throws(
    () =>
      assertGateRoutes({
        models: { answer: paidRoute, worker: paidRoute, simulator: paidRoute },
        jobs: [{ id: "j1", provider: "opencode-go", model: "hy4-flash-free" }],
      }),
    /differs from gate answer route/,
  );

  // 2. Pair-level checks refuse answer, worker, or simulator route mismatches unless owner-recorded.
  assert.throws(
    () =>
      assertPairRoutes({
        pair: "work-outcome.full-r:session",
        base: { answer: freeRoute, worker: freeRoute, simulator: freeRoute },
        arm: { answer: paidRoute, worker: paidRoute, simulator: paidRoute },
      }),
    /GateCrossRoute/,
  );
  assert.throws(
    () =>
      assertPairRoutes({
        pair: "work-outcome.full-r:session",
        base: { answer: paidRoute, worker: freeRoute, simulator: paidRoute },
        arm: { answer: paidRoute, worker: paidRoute, simulator: paidRoute },
      }),
    /GateCrossRoute.*worker/,
  );
  // A record not signed by the owner or lacking a reason is refused.
  assert.throws(
    () =>
      assertPairRoutes({
        pair: "work-outcome.full-r:session",
        base: { answer: freeRoute },
        arm: { answer: paidRoute },
        crossRoute: { recordedBy: "assistant", reason: "free route vanished" },
      }),
    /GateCrossRoute/,
  );

  // 3. Work-outcome and QA pairs refuse cross-route arms and item-level route pooling unless owner-recorded.
  const rows = (good) =>
    Array.from({ length: 24 }, (_, k) => ({
      id: `p${k % 6}-s${k}`,
      cluster: `p${k % 6}`,
      W1: good ? 0 : 1,
      W2: good ? 1 : 0,
      W3: good ? 0 : 1,
      W6: good ? 1 : 0,
    }));
  assert.throws(
    () =>
      m3WorkPair(rows(false), rows(true), "W2", comparePaired, {
        pair: "work-outcome.full-r:session",
        baseRoutes: { answer: freeRoute, worker: freeRoute, simulator: freeRoute },
        armRoutes: { answer: paidRoute, worker: paidRoute, simulator: paidRoute },
      }),
    /GateCrossRoute/,
  );
  const qaItems = (correct, route) =>
    Array.from({ length: 12 }, (_, k) => ({
      id: `locomo:q${k}`,
      cluster: `locomo:c${k % 4}`,
      ability: "temporal",
      correct,
      route: typeof route === "function" ? route(k) : route,
      evidenceAllRequired: true,
    }));
  assert.throws(
    () => m3QaPair(qaItems(false, freeRoute), qaItems(true, paidRoute), { pairedAnalysis, suite: "locomo", pair: "locomo.full-r:P" }),
    /GateCrossRoute/,
  );
  // Pooling items across two routes in one QA pair is refused unless owner-recorded.
  assert.throws(
    () =>
      m3QaPair(
        qaItems(false, (k) => (k < 6 ? freeRoute : paidRoute)),
        qaItems(true, (k) => (k < 6 ? freeRoute : paidRoute)),
        { pairedAnalysis, suite: "locomo", pair: "locomo.full-r:P" },
      ),
    /GateCrossRoute.*pooled multiple routes/,
  );

  // 4. Evidence builder refuses cross-route pairs, and when owner-recorded reports them as never decisive.
  const workReport = (arm, good, route) => ({
    status: "completed",
    worker: route,
    inputTokens: 1000,
    outputTokens: 200,
    report: {
      answerModel: route,
      simulatorModel: route,
      rows: { [arm]: rows(good) },
    },
  });
  const locomoReport = (correct, provider, model) => ({
    status: "completed",
    provider,
    model,
    results: Array.from({ length: 12 }, (_, k) => ({
      id: `q${k}`,
      cluster: `c${k % 4}`,
      ability: "temporal",
      outcome: "scored",
      correct,
      evidenceAllRequired: true,
    })),
  });
  const mixedReports = new Map([
    [`219-m3.${M3_MODEL.key}.work-outcome.session`, workReport("session", false, freeRoute)],
    [`219-m3.${M3_MODEL.key}.work-outcome.full-r`, workReport("full-r", true, paidRoute)],
    [`219-m3.${M3_MODEL.key}.locomo.P`, locomoReport(false, "opencode-go", "hy4-flash-free")],
    [`219-m3.${M3_MODEL.key}.locomo.full-r`, locomoReport(true, "opencode-go", "hy4-flash")],
  ]);
  await assert.rejects(() => buildM3Evidence({ reports: mixedReports }), /GateCrossRoute/);

  const ownerNote = { recordedBy: "owner", reason: "free route withdrawn mid-gate; reported only", recordedAt: "2026-12-01" };
  const evidence = await buildM3Evidence({
    reports: mixedReports,
    crossRoutePairs: {
      "work-outcome.full-r:session": ownerNote,
      "locomo.full-r:P": ownerNote,
    },
  });
  // Reported with full estimates and cross-route markers.
  assert.equal(evidence.detail.R2.W2.crossRoute, true);
  assert.equal(evidence.detail.R2.W2.decisive, false);
  assert.equal(evidence.detail.R2.W2.models[0].estimate, 100);
  assert.equal(evidence.detail.R6.crossRoute, true);
  assert.equal(evidence.detail.R6.decisive, false);
  assert.equal(evidence.detail.R6.models[0].estimate, 100);
  assert.equal(evidence.task17.bars["no-regression"].status, "unmeasured");
  // Never decisive: gate verdicts mark both cross-route rows `missing`, never `pass` or `miss`.
  const verdict = memoryModelGateVerdict("M-3", evidence, { partition: "dev" });
  assert.equal(verdict.rows.find((row) => row.row === "R2").status, "missing");
  assert.equal(verdict.rows.find((row) => row.row === "R6").status, "missing");

  // Same-route pair is decisive as normal.
  const sameRouteReports = new Map([
    [`219-m3.${M3_MODEL.key}.work-outcome.session`, workReport("session", false, paidRoute)],
    [`219-m3.${M3_MODEL.key}.work-outcome.full-r`, workReport("full-r", true, paidRoute)],
    [`219-m3.${M3_MODEL.key}.locomo.P`, locomoReport(false, "opencode-go", "hy4-flash")],
    [`219-m3.${M3_MODEL.key}.locomo.full-r`, locomoReport(true, "opencode-go", "hy4-flash")],
  ]);
  const sameEvidence = await buildM3Evidence({ reports: sameRouteReports });
  const sameVerdict = memoryModelGateVerdict("M-3", sameEvidence, { partition: "dev" });
  assert.equal(sameVerdict.rows.find((row) => row.row === "R2").status, "pass");
  assert.equal(sameVerdict.rows.find((row) => row.row === "R6").status, "pass");
});

test("disappeared_route_halts_campaign", async () => {
  // 1. Classifier matches OpenCode Go's 400 "isn't included" in both message and cause.message, and never treats it as retryable.
  const locomoWithdrawn = {
    status: "failed",
    failure: {
      code: "MemoryBenchAnswerError:400",
      message: "MemoryBenchAnswerError:400",
      cause: {
        code: "400",
        message: "opencode-go request failed: 400 error:type:server_error,message:Model hy4-flash-free isn't included in OpenCode Go.",
      },
    },
  };
  const lifecycleWithdrawn = {
    status: "failed",
    failure: {
      name: "Error",
      message: 'opencode-go request failed: 400 {"error":{"message":"Model hy4-flash-free isn\'t included in OpenCode Go."}}',
    },
  };
  for (const report of [locomoWithdrawn, lifecycleWithdrawn]) {
    assert.equal(permanentFailure(report), "model-unavailable");
    assert.equal(routeUnavailableFailure(report), true);
    assert.equal(transientFailure(report), false);
    assert.equal(freeRouteInterruption(report), false);
  }

  // 2. Preflight probes every unique route and refuses if a route fails its probe (offline mock probe + offline fetch).
  const probedRefs = [];
  const manifest = {
    fixtures: {},
    models: {
      answer: `${M3_MODEL.provider}/${M3_MODEL.model}`,
      worker: `${M3_MODEL.provider}/${M3_MODEL.model}`,
      simulator: `${M3_MODEL.provider}/${M3_MODEL.model}`,
    },
    jobs: [
      {
        id: "j1",
        provider: M3_MODEL.provider,
        model: M3_MODEL.model,
        worker: `${M3_MODEL.provider}/${M3_MODEL.model}`,
        simulator: `${M3_MODEL.provider}/${M3_MODEL.model}`,
      },
    ],
  };
  const catalog = [{ provider: M3_MODEL.provider, model: M3_MODEL.model, cost: { input: 1, output: 1 } }];
  const okRecord = await preflightM3(manifest, {
    apiKey: "unused-test-value",
    list: async () => catalog,
    probe: async (ref) => {
      probedRefs.push(ref);
      return { ok: true, ref };
    },
    dryRun: true,
  });
  assert.deepEqual(probedRefs, [`${M3_MODEL.provider}/${M3_MODEL.model}`]);
  assert.deepEqual(okRecord.probed, [`${M3_MODEL.provider}/${M3_MODEL.model}`]);
  await assert.rejects(
    () =>
      preflightM3(manifest, {
        apiKey: "unused-test-value",
        list: async () => catalog,
        probe: async () => {
          throw new Error("400 Model hy4-flash-free isn't included in OpenCode Go");
        },
        dryRun: true,
      }),
    /failed probe.*isn't included/,
  );
  // Real probe helper succeeds on 200 SSE and rejects an HTTP 400 withdrawn-route answer using an offline fetch stub.
  const okProbe = await probeOpenCodeGoRoute("opencode-go/hy4-flash", {
    apiKey: "unused-test-value",
    fetch: async () =>
      new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  assert.deepEqual(okProbe, { ok: true, ref: "opencode-go/hy4-flash" });
  await assert.rejects(
    () =>
      probeOpenCodeGoRoute("opencode-go/hy4-flash-free", {
        apiKey: "unused-test-value",
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: "Model hy4-flash-free isn't included in OpenCode Go." } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      }),
    /isn't included/,
  );

  // 3. End-to-end offline runCampaign: when job 1 hits a disappeared route, the campaign halts without retrying or running job 2.
  const dir = await mkdtemp(join(tmpdir(), "prism-route-halt-"));
  try {
    const job1Script = join(dir, "job1-withdrawn.mjs");
    const job2Script = join(dir, "job2-sentinel.mjs");
    const sentinel = join(dir, "job2-ran.txt");
    await writeFile(
      job1Script,
      `import { writeFileSync } from "node:fs";
const out = process.argv[process.argv.indexOf("--output") + 1];
writeFileSync(out, JSON.stringify({
  status: "failed",
  inputTokens: 0,
  outputTokens: 0,
  usageComplete: true,
  failure: {
    code: "MemoryBenchAnswerError:400",
    message: "MemoryBenchAnswerError:400",
    cause: { code: "400", message: "opencode-go request failed: 400 Model hy4-flash-free isn't included in OpenCode Go." }
  }
}));
process.exit(1);
`,
    );
    await writeFile(
      job2Script,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(sentinel)}, "ran");
process.exit(0);
`,
    );
    const journalPath = join(dir, "journal.json");
    const summaryPath = join(dir, "summary.json");
    const evidenceDir = join(dir, "runs");
    const logsDir = join(dir, "logs");
    const testManifest = {
      criteriaHash: "0".repeat(64),
      productHash: "1".repeat(64),
      ceiling: 10_000_000,
      provider: M3_MODEL.provider,
      model: "test-gate",
      journalPath,
      summaryPath,
      models: { answer: "opencode-go/hy4-flash-free", worker: "opencode-go/hy4-flash-free", simulator: "opencode-go/hy4-flash-free" },
      jobs: [
        {
          id: "test-gate.job1",
          kind: "m3-script",
          suite: "multi-session-lifecycle",
          arm: "full-r",
          role: "full-r",
          provider: M3_MODEL.provider,
          model: "hy4-flash-free",
          script: job1Script,
          args: [],
          maxInputTokens: 500_000,
        },
        {
          id: "test-gate.job2",
          kind: "m3-script",
          suite: "multi-session-lifecycle",
          arm: "full-r-noprobation",
          role: "full-r-noprobation",
          provider: M3_MODEL.provider,
          model: "hy4-flash-free",
          script: job2Script,
          args: [],
          maxInputTokens: 500_000,
        },
      ],
    };
    await runCampaign("gateM3", {
      spec: {
        evidence: evidenceDir,
        logs: logsDir,
        outputPrefix: "test-route-halt",
        summaryPath,
        journalPath,
        summaryKind: "test-route-halt-run",
        timeout: "60s",
        maxAttempts: 3,
        freeRouteRetries: true,
        haltOnQuotaWindow: true,
        haltOnRouteUnavailable: true,
        build: async () => testManifest,
        write: async () => {},
      },
    });
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    assert.equal(journal.status, "route-unavailable");
    assert.equal(journal.attempts.length, 1, "must not retry job 1 or launch job 2");
    assert.equal(journal.attempts[0].jobId, "test-gate.job1");
    assert.equal(journal.attempts[0].status, "failed-permanent");
    assert.equal(journal.attempts[0].cause, "model-unavailable");
    assert.equal(existsSync(sentinel), false, "job 2 must never launch after a route disappears");
    assert.equal(summary.results.length, 1);
    assert.equal(summary.results[0].cause, "model-unavailable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
