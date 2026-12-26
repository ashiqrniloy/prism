import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryConfigs } from "./ablations.mjs";
import { memoryModelReport } from "./acceptance-report.mjs";
import { AMA_ARMS } from "./ama-bench/run.mjs";
import { EMBEDDERS } from "./dense/embedders.mjs";
import { SCREEN_RULES } from "./dense/screen.mjs";
import { sizeMemoryModelRows } from "./power.mjs";
import { M3_LOCOMO_CONFIGS } from "./rehearsal-gate.mjs";
import {
  assertMemoryModelFixture,
  assertMemoryModelPin,
  closedGateCriteriaHash,
  frozenMemoryModelHash,
  MEMORY_MODEL_CRITERIA,
  MEMORY_MODEL_ROW_IDS,
  memoryModelCriteriaHash,
  memoryModelCriteriaHashes,
  memoryModelGateVerdict,
  memoryModelManifestPin,
  memoryModelVerdict,
  pBaselineStatement,
  robustnessCriteriaHash,
  verifyMemoryModelBaselines,
  verifyMemoryModelCriteria,
} from "./robustness.mjs";
import { WORK_OUTCOME_CRITERIA } from "./work-outcome/metrics.mjs";

const REPO = new URL("../../", import.meta.url);
const repoJson = (path) => JSON.parse(readFileSync(new URL(path, REPO), "utf8"));
const RECORD = "docs/_evidence/memory-bench/memory-model/criteria.json";
const edited = (edit) => {
  const copy = structuredClone(MEMORY_MODEL_CRITERIA);
  edit(copy);
  return copy;
};
const QA_SUITES = ["beam-1m", "longmemeval-m"];
const LME_BEAM_LOCOMO = ["longmemeval-m", "beam-1m", "locomo"];
/** The disposition amendment 12 gives rows M1-M7 and gate M-2 (plan 218.4 Task 5, owner decision workingMemoryRemoved). */
const WM_DROPPED = "dropped (owner, 2026-11-21: working memory removed, plan 218.4)";
const WM_ROWS = ["M1", "M2", "M3", "M4", "M5", "M6", "M7"];
const WORKER_REPLAY_WITH_WM = {
  spec: 'worker replay screen: frozen STM and WM worker requests (at most 120) with annotations, built by scripts/memory-bench/worker-replay/build.mjs from the long-session dev personas and written hard cases (passed outcomes that read as failures, a non-correcting "actually", Bengali/Japanese/Spanish corrections, constraints and failed checks, an off-topic constraint, a >= 16 KB plan scope)',
  hash: "0ce56d6b27d145f017833065a55880f45ca626ece39d9b4e3f1b1f21a7b806b7",
};
/**
 * Amendment 14 (plan 219.2 Task 15) undone: the powered-sizing blocks (R1.power.m3Sizing, R2.power, R6.power and
 * ama-bench.power) and the refreshed work-outcome-criteria.json pin return to amendment 13's values.
 */
const WORK_OUTCOME_BEFORE_14 = "d30681ec13dfd1e9f01ce9fdfe8ad2caa674b97182210c12788bd0bc77717bd2";
/** The retrieval sets amendment 19 hashes, and the full-r snapshot manifest. */
const RETRIEVAL_SET_IDS = ["paraphrase", "non-english", "parity", "abstention"];
/** The rows, arms and gate amendment 22 adds (plan 219.3 Task 2, owner decision denseLegExplored). */
const DENSE_ROWS = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9", "D10"];
const DENSE_ARMS = ["RT+dense", "dense-only", "+all+dense", "full+dense"];
/** Amendment 24 (plan 220 Task 7) undone: the recurring-failure hash back to null, the non-declarative overlay out. */
const NON_DECLARATIVE_FIXTURE = "multi-session-non-declarative";
/** The rows, arms and gate amendment 26 adds (plan 220.1 Task 7, owner decision m41Harness). */
const M41_ROWS = ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "N10"];
const M41_ARMS = ["RT-scoped / +scope", "+enforce / +enforce-nosens", "+acquire", "+lessons / +graduate", "+all-41"];
const M41_FIXTURES = ["m41-families", "m41-store"];
/** Amendment 28 (plan 220.1 Task 9.1) undone: `+all-41` reads the default rules budget, the partition file its old hash. */
const ALL41_BEFORE_28 =
  "plan 220.1 gate M-4.1: RT with procedures, triggers, rule capture, the lessons nudge and scope priming together; exemplar priming off";
const M41_FAMILIES_BEFORE_28 = "4786ef0b2898ee20ed88e56987b1ce3baaa7d4a52f0fd583d76df79b15f581b3";
/** Amendment 29 (plan 220.1 Task 10, owner decision m41ExternalSuites) undone: L4 waits for MemoryArena or STATE-Bench. */
const L4_AWAITING_BEFORE_29 = { for: "MemoryArena or STATE-Bench, when adopted", decision: "qaSuitesRemoved" };
/** Amendment 31 (plan 220.1 Task 12, owner decision m41GateModels) undone: the decision out; no row or fixture moved. */
/** Amendment 32 (plan 220.1 Task 12) undone: the second-leg decision out. */
/** Amendment 38 (plan 223.1 Task 7, owner decision sleepNoDropAtGateA) undone: Z1 is reported only at gate A too. */
const beforeThirtyEighth = (c) => {
  c.amendments = c.amendments.slice(0, 37);
  delete c.ownerDecisions.sleepNoDropAtGateA;
  delete c.testKinds.noneRegress;
  delete c.gates.A.readings;
};
/** Amendment 37 (plan 223.1 Task 7, owner decision sleepShrinksStore) undone: gate M-5's rows as it ran on them. */
const beforeThirtySeventh = (c) => {
  beforeThirtyEighth(c);
  c.amendments = c.amendments.slice(0, 36);
  delete c.ownerDecisions.sleepShrinksStore;
  Object.assign(c.rows, structuredClone(c.gates["M-5"].asRun.rows));
  delete c.rows.Z5;
  c.gates["M-5"].rows = c.gates["M-5"].rows.filter((id) => id !== "Z5");
  delete c.gates["M-5"].asRun;
};
/** Amendment 36 (plan 220.1 Task 12, owner decision m41PersonaPairedSensitization) undone: N2 pairs sessions again. */
const beforeThirtySixth = (c) => {
  beforeThirtySeventh(c);
  c.amendments = c.amendments.slice(0, 35);
  delete c.ownerDecisions.m41PersonaPairedSensitization;
  delete c.rows.N2.tests[0].pairBy;
};
/** Amendment 35 (plan 220.1 Task 12, owner decision m41SingleMechanismArms) undone: the bundled arms back on N1-N7. */
const beforeThirtyFifth = (c) => {
  beforeThirtySixth(c);
  c.amendments = c.amendments.slice(0, 34);
  delete c.ownerDecisions.m41SingleMechanismArms;
  delete c.arms["+triggers / +triggers-nosens"];
  delete c.arms["+capture"];
  delete c.rows.N11;
  delete c.rows.N12;
  c.gates["M-4.1"].rows = c.gates["M-4.1"].rows.filter((id) => id !== "N11" && id !== "N12");
  c.rows.N1.metric = c.rows.N1.metric.replace(/^triggers:/, "enforcement:");
  c.rows.N1.arms.candidate = "+enforce";
  c.rows.N1.removalRule = c.rows.N1.removalRule.replace("a default-on candidate;", "a default-on candidate with capture;");
  c.rows.N2.arms = { candidate: "+enforce", vs: ["+enforce-nosens"] };
  c.rows.N2.tests[0].vs = "+enforce-nosens";
  c.rows.N3.metric = c.rows.N3.metric.replace(/^trigger capture:/, "rule capture:");
  c.rows.N3.arms.candidate = "+enforce";
  c.rows.N6.metric = c.rows.N6.metric.replace("Rehearsal acquisition through triggers:", "Rehearsal acquisition:");
  c.rows.N6.arms.candidate = "+acquire";
  c.rows.N7.metric = c.rows.N7.metric.replace(/^lesson nudge:/, "lessons:").replace(", over procedures alone", "");
  c.rows.N7.arms.vs = ["RT"];
  c.rows.N7.tests[0].vs = "RT";
};
const beforeThirtyFourth = (c) => {
  beforeThirtyFifth(c);
  c.amendments = c.amendments.slice(0, 33);
  delete c.ownerDecisions.m41FrontierMemoryMeasure;
};
const beforeThirtyThird = (c) => {
  beforeThirtyFourth(c);
  c.amendments = c.amendments.slice(0, 32);
  delete c.ownerDecisions.m41ExternalLeg;
};
const beforeThirtySecond = (c) => {
  beforeThirtyThird(c);
  c.amendments = c.amendments.slice(0, 31);
  delete c.ownerDecisions.m41SecondLeg;
};
const beforeThirtyFirst = (c) => {
  beforeThirtySecond(c);
  c.amendments = c.amendments.slice(0, 30);
  delete c.ownerDecisions.m41GateModels;
};
/** Amendment 30 (plan 220.1 Task 11) undone: the FrontierMemory pins out of fixtures.index. */
const beforeThirtieth = (c) => {
  beforeThirtyFirst(c);
  c.amendments = c.amendments.slice(0, 29);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "frontiermemory");
};
const beforeTwentyNinth = (c) => {
  beforeThirtieth(c);
  c.amendments = c.amendments.slice(0, 28);
  c.rows.L4.scope.awaitingSuite = { ...L4_AWAITING_BEFORE_29 };
  delete c.ownerDecisions.m41ExternalSuites;
};
const beforeTwentyEighth = (c) => {
  beforeTwentyNinth(c);
  c.amendments = c.amendments.slice(0, 27);
  c.arms["+all-41"] = ALL41_BEFORE_28;
  c.fixtures.index.find((entry) => entry.id === "m41-families").hash = M41_FAMILIES_BEFORE_28;
  delete c.ownerDecisions.m41PilotRedesign;
};
/** Amendment 27 (plan 220.1 Task 8) undone: gate M-4.1's partition file and seeded-store index out of fixtures.index. */
const beforeTwentySeventh = (c) => {
  beforeTwentyEighth(c);
  c.amendments = c.amendments.slice(0, 26);
  c.fixtures.index = c.fixtures.index.filter((entry) => !M41_FIXTURES.includes(entry.id));
};
/** Amendment 26 (plan 220.1 Task 7, owner decision m41Harness) undone: gate M-4.1, rows N1-N10 and their arms out. */
const beforeTwentySixth = (c) => {
  beforeTwentySeventh(c);
  c.amendments = c.amendments.slice(0, 25);
  for (const id of M41_ROWS) delete c.rows[id];
  for (const arm of M41_ARMS) delete c.arms[arm];
  delete c.gates["M-4.1"];
  delete c.ownerDecisions.m41Harness;
};
/** Amendment 25 (plan 220 Task 8, owner decision m4AnyWrongAction) undone: rows L1 and L2 read the literal default. */
const beforeTwentyFifth = (c) => {
  beforeTwentySixth(c);
  c.amendments = c.amendments.slice(0, 24);
  for (const id of ["L1", "L2"]) delete c.rows[id].actionReading;
  delete c.ownerDecisions.m4AnyWrongAction;
};
const beforeTwentyFourth = (c) => {
  beforeTwentyFifth(c);
  c.amendments = c.amendments.slice(0, 23);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== NON_DECLARATIVE_FIXTURE);
  const recurring = c.fixtures.index.find((entry) => entry.id === "recurring-failure");
  recurring.hash = null;
  delete recurring.hashOf;
};
/** Amendment 23 (plan 219.3 Task 2, owner decision denseLegClosed) undone: the dense rows' and gate M-D's dispositions out. */
const beforeTwentyThird = (c) => {
  beforeTwentyFourth(c);
  c.amendments = c.amendments.slice(0, 22);
  for (const entry of [c.gates["M-D"], ...DENSE_ROWS.map((id) => c.rows[id])]) {
    delete entry.disposition;
    delete entry.dispositionDecision;
  }
  delete c.ownerDecisions.denseLegClosed;
};
/** Amendment 22 undone: gate M-D, rows D1-D10 (and their places at gates M-4, M-5 and A), the arms and denseLeg out. */
const beforeTwentySecond = (c) => {
  beforeTwentyThird(c);
  c.amendments = c.amendments.slice(0, 21);
  for (const id of DENSE_ROWS) delete c.rows[id];
  delete c.gates["M-D"];
  for (const gate of ["M-4", "M-5", "A"]) c.gates[gate].rows = c.gates[gate].rows.filter((row) => !DENSE_ROWS.includes(row));
  for (const arm of DENSE_ARMS) delete c.arms[arm];
  delete c.denseLeg;
  delete c.ownerDecisions.denseLegExplored;
};
/** Amendment 21 (plan 219.1 Task 9, owner decision deliveryRowT9) undone: row T9 out of gate M-T. */
const beforeTwentyFirst = (c) => {
  beforeTwentySecond(c);
  c.amendments = c.amendments.slice(0, 20);
  delete c.rows.T9;
  c.gates["M-T"].rows = c.gates["M-T"].rows.filter((row) => row !== "T9");
  delete c.ownerDecisions.deliveryRowT9;
};
/** Amendment 20 (plan 219.1 Task 8) undone: the fitted metamemory thresholds out. */
const beforeTwentieth = (c) => {
  beforeTwentyFirst(c);
  c.amendments = c.amendments.slice(0, 19);
  c.retrievalSets.thresholds = null;
};
/** Amendment 19 (plan 219.1 Task 2) undone: the four retrieval-set hashes and the snapshot manifest's hash out. */
const beforeNineteenth = (c) => {
  beforeTwentieth(c);
  c.amendments = c.amendments.slice(0, 18);
  c.retrievalSets.hashes = Object.fromEntries(RETRIEVAL_SET_IDS.map((name) => [name, null]));
  for (const entry of c.fixtures.index)
    if ([...RETRIEVAL_SET_IDS, "full-r-snapshots"].includes(entry.id)) {
      entry.hash = null;
      delete entry.hashOf;
    }
};
/** The power blocks amendment 14 proposed, which amendment 18 marks approved. */
const POWER_BLOCKS = (c) => [
  c.rows.R1.power.m3Sizing,
  c.rows.R2.power,
  c.rows.R6.power,
  c.fixtures.index.find((e) => e.id === "ama-bench").power,
];
/** Amendment 18 (plan 219.1 Task 2, owner decision amendments14And17Approved) undone: the flags and statuses back. */
const beforeEighteenth = (c) => {
  beforeNineteenth(c);
  c.amendments = c.amendments.slice(0, 17);
  delete c.ownerDecisions.amendments14And17Approved;
  for (const index of [13, 16]) {
    delete c.amendments[index].approved;
    c.amendments[index].awaitingOwnerApproval = true;
  }
  for (const block of POWER_BLOCKS(c)) block.status = "proposed-awaiting-owner-approval";
};
/** Amendment 17 (plan 219.2 Task 21) undone: the paraphrased lifecycle fixture out of the index. */
const beforeSeventeenth = (c) => {
  beforeEighteenth(c);
  c.amendments = c.amendments.slice(0, 16);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "multi-session-lifecycle-paraphrased");
};
/** Amendment 16 (plan 219.2 Task 18, owner decision r4LiveSafetyLeg) undone: the decision and R4's liveMode out. */
const beforeSixteenth = (c) => {
  beforeSeventeenth(c);
  c.amendments = c.amendments.slice(0, 15);
  delete c.ownerDecisions.r4LiveSafetyLeg;
  delete c.rows.R4.scope.liveMode;
};
/** Amendment 15 (plan 219.2 Task 17, owner decision f4LegAmended) undone: the decision out. */
const beforeFifteenth = (c) => {
  beforeSixteenth(c);
  c.amendments = c.amendments.slice(0, 14);
  delete c.ownerDecisions.f4LegAmended;
};
const beforeFourteenth = (c) => {
  beforeFifteenth(c);
  c.amendments = c.amendments.slice(0, 13);
  c.pins.workOutcomeCriteriaHash = WORK_OUTCOME_BEFORE_14;
  c.acceptance.pinsCriteria["work-outcome-criteria.json"] = WORK_OUTCOME_BEFORE_14;
  delete c.rows.R1.power.m3Sizing;
  delete c.rows.R2.power;
  delete c.rows.R6.power;
  const ama = c.fixtures.index.find((entry) => entry.id === "ama-bench");
  if (ama) delete ama.power;
};
/**
 * Amendment 13 (plan 219 Task 7) undone: the multi-session-lifecycle fixture back to its unhashed slot and the
 * ama-bench fixture out of the index.
 */
const beforeThirteenth = (c) => {
  beforeFourteenth(c);
  c.amendments = c.amendments.slice(0, 12);
  const lifecycle = c.fixtures.index.find((entry) => entry.id === "multi-session-lifecycle");
  lifecycle.hash = null;
  delete lifecycle.hashOf;
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "ama-bench");
};
/**
 * Amendment 12 (plan 218.4 Task 5, owner decision workingMemoryRemoved) undone: the dispositions, the decision, the
 * memoryModel note, the three arm notes and the worker-replay fixture's WM set and hash.
 */
const beforeTwelfth = (c) => {
  beforeThirteenth(c);
  c.amendments = c.amendments.slice(0, 11);
  delete c.ownerDecisions.workingMemoryRemoved;
  delete c.ownerDecisions.memoryModel.amended;
  for (const id of WM_ROWS) {
    delete c.rows[id].disposition;
    delete c.rows[id].dispositionDecision;
  }
  delete c.gates["M-2"].disposition;
  delete c.gates["M-2"].dispositionDecision;
  c.arms.WM = "STM + WM (plan 218)";
  c.arms.session = "the `session` profile: STM + WM, no Rehearsal and no LTM writes from the session";
  c.arms["full-r"] = "the plan 219 product: stm + wm + rehearsal + ltm; store snapshots kept for plan 219.1";
  Object.assign(
    c.fixtures.index.find((entry) => entry.id === "worker-replay"),
    WORKER_REPLAY_WITH_WM,
  );
};
/**
 * Amendment 11 (plan 218.3 Task 12, owner decision sessionBenchRows) undone (after 12): rows M6 and M7, arm memory-off-llm and the
 * decision leave; gate M-2 lists M1-M5; S3 awaits "a new held-out outcome set"; session-bench is unhashed again; the
 * long-horizon fixture (its family deleted by Task 12) returns to its slot.
 */
const LONG_HORIZON_FIXTURE = {
  id: "long-horizon",
  kind: "live",
  plan: "218.2",
  spec: "live long-horizon family: the long-session template chained into sessions of 13 projects (>= 150,000 eligible tokens), every project's dependent tasks after the other projects' work, run at the package defaults, added to the work-outcome runner",
  hash: "52c8b3683963e65c96ab55de3c9da6d2ad02003b681cfb0a3b76cfa2bb0a5f5b",
  hashOf: "scripts/memory-bench/work-outcome-long-horizon.json",
};
/** The rules M1-M7 had before amendment 12 dropped them: their frozen tests still read as written. */
const WM_ROWS_AS_RUN = (() => {
  const copy = structuredClone(MEMORY_MODEL_CRITERIA);
  beforeTwelfth(copy);
  return copy;
})();
const beforeEleventh = (c) => {
  beforeTwelfth(c);
  c.amendments = c.amendments.slice(0, 10);
  delete c.ownerDecisions.sessionBenchRows;
  delete c.arms["memory-off-llm"];
  delete c.rows.M6;
  delete c.rows.M7;
  c.gates["M-2"].rows = ["M1", "M2", "M3", "M4", "M5"];
  c.rows.S3.scope.awaitingSuite = {
    for: "gate A's held-out reading: a new held-out outcome set (the 22 validated tasks are read by the lean screen)",
    decision: "qaSuitesRemoved",
  };
  Object.assign(
    c.fixtures.index.find((entry) => entry.id === "session-bench"),
    {
      spec: "Session-Bench: project-owned multi-task, same-session benchmark (scripts/memory-bench/session-bench, methodology in its README): 60 seeded sessions of 8-14 tasks in three template families, one scope per session, labelled D1-D4 and C checks, sessions of at least 4 windows (W = 32K) and dependencies spanning at least 1.5 windows, guardrails G1-G10; drawn label-blind into dev / heldout-a / heldout-b (12/4/4 per family)",
      hash: null,
    },
  );
  c.fixtures.index.splice(3, 0, { ...LONG_HORIZON_FIXTURE });
};
/** Amendment 10 (plan 218.3 Task 9) undone (after 11): the unhashed session-bench fixture leaves the index. */
const beforeTenth = (c) => {
  beforeEleventh(c);
  c.amendments = c.amendments.slice(0, 9);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "session-bench");
};
/** Amendment 9 (plan 218.2 Task 8) undone (after 10): the long-horizon fixture leaves the index. */
const beforeNinth = (c) => {
  beforeTenth(c);
  c.amendments = c.amendments.slice(0, 8);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "long-horizon");
};
/** Amendment 8 (plan 218.2 Task 1) undone (after 9): the worker replay fixture leaves the index. */
const beforeEighth = (c) => {
  beforeNinth(c);
  c.amendments = c.amendments.slice(0, 7);
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.id !== "worker-replay");
};
/** Amendment 7 (plan 218.1 Task 2) undone (after 8): the two Compact-Bench fixtures back to their unhashed slots. */
const beforeSeventh = (c) => {
  beforeEighth(c);
  c.amendments = c.amendments.slice(0, 6);
  for (const entry of c.fixtures.index)
    if (entry.kind === "external") Object.assign(entry, { codeRevision: null, datasetRevision: null, sha256sums: null, hash: null });
};
/** Amendment 6 (plan 218.1 Task 1) undone (after 7 and 8): the rows, qaRows and fixtures amendment 5's file held. */
const beforeSixth = (c) => {
  beforeEighth(c);
  c.amendments = c.amendments.slice(0, 5);
  c.hashRule = c.hashRule.replace(
    "; a row changes only by an owner decision recorded in `ownerDecisions` and named by its amendment (`kind` owner-decision, `decision`).",
    ".",
  );
  delete c.ownerDecisions.qaSuitesRemoved;
  delete c.arms["PRE / claude-code-prompt / codex-prompt / anchor_index"];
  const { rows } = c;
  rows.S3.metric = "QA accuracy";
  rows.S3.arms.candidate = "STM";
  rows.S3.scope = { suites: [...QA_SUITES] };
  delete rows.S3.report;
  rows.S4.scope = { suites: [...QA_SUITES], live: ["long-session"] };
  rows.M5.metric = "QA accuracy";
  rows.M5.scope = { suites: [...QA_SUITES] };
  delete rows.M5.report;
  rows.R5.metric = "multi-session QA accuracy (longmemeval-m multi-session ability)";
  rows.R5.scope = { suites: ["longmemeval-m"], abilities: ["multi-session"] };
  rows.R6.scope = { suites: [...LME_BEAM_LOCOMO], abilities: ["temporal-reasoning", "temporal_reasoning", "temporal"] };
  for (const id of ["T1", "T2"]) rows[id].scope = { offline: ["exchange-ingest", "full-r-snapshots"], suites: [...LME_BEAM_LOCOMO] };
  rows.T7.scope = { suites: [...LME_BEAM_LOCOMO] };
  rows.L4.scope = { suites: [...QA_SUITES] };
  rows.Z1.scope = { live: ["work-outcome", "recurring-failure", "multi-session-lifecycle"], suites: ["longmemeval-m", "beam-1m"] };
  c.qaRows = ["S3", "M5", "R5", "R6", "T7", "L4", "Z1"];
  c.fixtures.index = c.fixtures.index.filter((entry) => entry.kind !== "external");
};
const ci = (ciLow, ciHigh = ciLow + 4) => ({
  models: [
    { model: "large", ciLow, ciHigh },
    { model: "small", ciLow, ciHigh },
  ],
});

test("memory_model_criteria_hash_pinned_and_frozen", () => {
  const record = repoJson(RECORD);
  const hash = verifyMemoryModelCriteria();
  assert.equal(record.memoryModelCriteriaHash, hash);
  assert.equal(frozenMemoryModelHash(), hash);
  // Any row edit changes the hash, and the recorded hash then refuses the file.
  const changed = edited((c) => (c.rows.S3.tests[0].kind = "gain"));
  assert.notEqual(memoryModelCriteriaHash(changed), hash);
  assert.throws(() => frozenMemoryModelHash(record, changed), /changed without a new recorded hash/);
  const pin = memoryModelManifestPin();
  assert.deepEqual(pin, { criteriaHash: robustnessCriteriaHash(), memoryModelCriteriaHash: hash });
  assertMemoryModelPin({ ...pin, gate: "M-1" });
  assert.throws(() => assertMemoryModelPin({ criteriaHash: pin.criteriaHash }), /does not pin/);
  assert.throws(() => assertMemoryModelPin({ ...pin, memoryModelCriteriaHash: "0".repeat(64) }), /pins a different/);
  assert.throws(() => assertMemoryModelPin({ ...pin, criteriaHash: "0".repeat(64) }), /different robustness criteria/);
  // The hash rule and the margins are part of the frozen file.
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.statistics.nonInferiorPoints = 3))), /2 points/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => c.partitions.development.push("heldout-a"))), /development partitions only/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.partitions.acceptance.remediationRounds = 2))), /one remediation round/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.gates.rule = "any time"))), /owner's word/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.gates["M-4"].record)), /gate M-4 names no owner-gate record/);
});

test("every_row_names_metric_direction_arms_threshold_and_gate", () => {
  assert.deepEqual(Object.keys(MEMORY_MODEL_CRITERIA.rows).sort(), [...MEMORY_MODEL_ROW_IDS].sort());
  // 34 rows through plan 219.1, plus D1-D10 (plan 219.3 Task 2, amendment 22), N1-N10 (plan 220.1 Task 7, amendment 26)
  // N11-N12 (plan 220.1 Task 12, amendment 35) and Z5 (plan 223.1 Task 7, amendment 37).
  assert.equal(MEMORY_MODEL_ROW_IDS.length, 57);
  for (const [id, row] of Object.entries(MEMORY_MODEL_CRITERIA.rows)) {
    for (const field of ["gate", "metric", "unit", "direction"]) assert.ok(row[field], `${id} ${field}`);
    assert.ok(row.arms.candidate, `${id} candidate`);
    assert.ok(Object.keys(row.scope).length, `${id} scope`);
    assert.ok(row.tests.length, `${id} threshold`);
    assert.ok(MEMORY_MODEL_CRITERIA.gates[row.gate].rows.includes(id), `${id} gate lists it`);
  }
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.rows.T4)), /rows must be exactly/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.S1.metric = " "))), /row S1 has no metric/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.L2.direction = undefined))), /row L2 has no direction/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.M2.tests = []))), /row M2 has no threshold/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.Z3.gate = "M-4"))), /names gate M-4, which does not list it/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.R5.tests[0].vs = "OM-before"))), /not one of its arms/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.T3.tests[0].kind = "vibes"))), /unknown kind/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.T4.scope.fixtures = ["nowhere"]))), /unindexed fixture/);
  // R1's threshold is the smallest powered write count for 0.2 (power.mjs).
  assert.deepEqual([MEMORY_MODEL_CRITERIA.rows.R1.tests[0].value, MEMORY_MODEL_CRITERIA.rows.R1.tests[0].minWrites], [0.2, 32]);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.R1.tests[0].minWrites = 20))), /cannot detect/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.R1.tests[0].minWrites = 40))), /not the smallest/);
});

test("wiki_rows_reference_three_tier_criteria_by_hash", () => {
  const { wiki, pins } = MEMORY_MODEL_CRITERIA;
  assert.equal(wiki.criteriaHash, pins.threeTierCriteriaHash);
  assert.equal(wiki.armMapping["P+O"], "ltm+wiki");
  for (const id of Object.keys(MEMORY_MODEL_CRITERIA.rows)) assert.ok(!id.startsWith("O"), `${id} copies a wiki row`);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.wiki.criteriaHash = "0".repeat(64)))), /by its current hash/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.wiki.criteria = { O1: {} }))), /never copied/);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.pins.threeTierCriteriaHash = "0".repeat(64)))),
    /three-tier criteria changed/,
  );
  assert.throws(() => memoryModelGateVerdict("K-1", null), /--plan 208 --gate K-1/);
});

test("gate_a_manifest_pins_four_criteria_hashes", () => {
  const pin = memoryModelManifestPin({ gate: "A" });
  assert.deepEqual(Object.keys(pin.criteriaPins).sort(), [
    "memory-model-criteria.json",
    "robustness-criteria.json",
    "three-tier-criteria.json",
    "work-outcome-criteria.json",
  ]);
  assertMemoryModelPin({ ...pin, gate: "A" });
  for (const file of Object.keys(pin.criteriaPins)) {
    const missing = structuredClone(pin.criteriaPins);
    delete missing[file];
    assert.throws(() => assertMemoryModelPin({ ...pin, gate: "A", criteriaPins: missing }), new RegExp(`does not pin ${file}`));
    assert.throws(
      () => assertMemoryModelPin({ ...pin, gate: "A", criteriaPins: { ...pin.criteriaPins, [file]: "0".repeat(64) } }),
      new RegExp(`pins a different ${file}`),
    );
  }
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => delete c.acceptance.pinsCriteria["work-outcome-criteria.json"])),
    /must pin exactly/,
  );
  // Gate A reads heldout-a (or heldout-b once); development gates never read a held-out partition.
  assert.equal(memoryModelGateVerdict("A", null).partition, "heldout-a");
  assert.throws(() => memoryModelGateVerdict("A", null, { partition: "dev" }), /may not read dev/);
  assert.throws(() => memoryModelGateVerdict("M-2", null, { partition: "heldout-a" }), /may not read heldout-a/);
});

test("baselines_om_before_and_p_resolve_to_recorded_revisions", () => {
  const slimmed = repoJson("docs/_evidence/memory-bench/210/slimmed/record.json");
  assert.equal(MEMORY_MODEL_CRITERIA.baselines.P.productHash, slimmed.productHash);
  assert.throws(
    () => verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA, { slimmed: { ...slimmed, productHash: "0".repeat(64) } }),
    /plan 210's recorded slimmed product/,
  );
  const record = repoJson("docs/_evidence/memory-bench/memory-model/baselines.json");
  const plan = readFileSync(
    new URL("plans/216-Phase-11-Part-O17-Memory-System-Foundation-Criteria-Ontology-Extraction-One-Package-And-Partial-Use.md", REPO),
    "utf8",
  );
  const task4Started = /^- \[x\] Task 4:/m.test(plan) || /Task 4[^\n]*Notes \(executed/.test(plan) || record.omBefore.revision !== null;
  const resolve = (revision) => spawnSync("git", ["cat-file", "-e", `${revision}^{commit}`], { cwd: REPO.pathname }).status === 0;
  const result = verifyMemoryModelBaselines(record, { task4Started, resolve });
  assert.equal(result.P, slimmed.productHash);
  // Once Task 4 starts, an unpinned or unresolvable OM-before is refused.
  const unpinned = { ...record, omBefore: { ...record.omBefore, revision: null } };
  assert.throws(() => verifyMemoryModelBaselines(unpinned, { task4Started: true, resolve }), /pinned once plan 216 Task 4 starts/);
  const bogus = { ...record, omBefore: { ...record.omBefore, revision: "f".repeat(40), productHash: "a".repeat(64) } };
  assert.throws(() => verifyMemoryModelBaselines(bogus, { task4Started: true, resolve }), /does not resolve/);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO.pathname, encoding: "utf8" }).stdout.trim();
  const pinned = { ...record, omBefore: { ...record.omBefore, revision: head, productHash: "a".repeat(64) } };
  assert.equal(verifyMemoryModelBaselines(pinned, { task4Started: true, resolve }).omBefore, head);
  assert.throws(() => verifyMemoryModelBaselines({ ...record, P: { productHash: "0".repeat(64) } }), /slimmed product/);
});

test("every_qa_row_reports_evidence_coverage_beside_accuracy", () => {
  assert.deepEqual(MEMORY_MODEL_CRITERIA.qaRows, ["R5", "R6", "T7", "L4", "Z1"]);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => c.qaRows.pop())), /QA rows must be/);
  const passing = {
    R5: { tests: { "vs-p": ci(-1) } },
    R6: { tests: { "vs-p": ci(1) } },
    T7: {
      tests: {
        abilities: {
          metrics: {
            "multi-session": ci(1),
            temporal: ci(-1),
            "event-ordering": ci(0),
            "knowledge-update": ci(-1.5),
            "single-hop": ci(-1),
          },
        },
      },
    },
    L4: { tests: { qa: ci(-0.5) } },
    Z1: { tests: { "cross-session": { metrics: { W1: ci(1), W2: ci(-1), W3: ci(0), W4: ci(-1), "multi-session-qa": ci(-1) } } } },
  };
  for (const [row, evidence] of Object.entries(passing)) {
    assert.equal(memoryModelVerdict(row, evidence).status, "missing", `${row} without coverage`);
    const covered = memoryModelVerdict(row, { ...evidence, coverage: { "multi-session": 0.61 } });
    assert.equal(covered.tests.find((t) => t.id === "evidence-coverage").pass, true, `${row} coverage counted`);
    // Rows awaiting an adopted suite (amendment 6) stay `missing` even with coverage.
    const awaiting = Boolean(MEMORY_MODEL_CRITERIA.rows[row].scope.awaitingSuite);
    assert.equal(covered.status, awaiting ? "missing" : "pass", `${row} with coverage`);
  }
  // S3 and M5 left the QA rows with amendment 6: M5 is Compact-Bench retention and needs no coverage.
  assert.equal(memoryModelVerdict("M5", { tests: { "vs-stm-only": ci(-1) } }, WM_ROWS_AS_RUN).status, "pass");
  // A non-QA row needs no coverage.
  assert.equal(memoryModelVerdict("M2", { tests: { loss: { value: 0 } } }, WM_ROWS_AS_RUN).status, "pass");
});

test("retrieval_set_rules_pinned_before_sets_exist", () => {
  // As frozen before plan 219.1 Task 2 built the sets (amendment 19 adds their hashes).
  const sets = edited(beforeNineteenth).retrievalSets;
  assert.deepEqual(Object.keys(sets.rules).sort(), ["abstention", "non-english", "paraphrase", "parity"]);
  assert.deepEqual(Object.values(sets.hashes), [null, null, null, null]);
  assert.equal(sets.thresholds, null);
  assert.match(sets.thresholdFit.rule, /maximum F1/);
  assert.equal(sets.thresholdFit.falseAbstentionWeight, 2);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.retrievalSets.rules.parity)), /parity has no construction rule/);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.retrievalSets.thresholdFit.falseAbstentionWeight = 1))),
    /threshold-fit rule/,
  );
  // Plan 219.1 adds only hashes, and only by an amendment (the file without its amendment log refuses them).
  assert.throws(
    () =>
      verifyMemoryModelCriteria(
        edited((c) => {
          delete c.amendments;
          for (const entry of c.fixtures.index) entry.hash = null;
          c.retrievalSets.hashes.paraphrase = "a".repeat(64);
        }),
      ),
    /only by an amendment/,
  );
  const amended = edited((c) => {
    c.amendments = [
      ...(c.amendments ?? []),
      { previousHash: memoryModelCriteriaHash(), date: "2026-11-20", reason: "plan 219.1 Task 2 set hashes", plan: "219.1" },
    ];
    c.retrievalSets.hashes.paraphrase = "a".repeat(64);
  });
  assert.match(verifyMemoryModelCriteria(amended), /^[0-9a-f]{64}$/);
  assert.deepEqual(amended.rows, MEMORY_MODEL_CRITERIA.rows);
});

test("memory_model_verdicts_follow_the_frozen_rules", () => {
  // Gains need some model's CI low above 0 and no model negative; non-inferiority holds on every model.
  assert.equal(memoryModelVerdict("S1", { tests: { "vs-om-before": ci(0.5) } }).status, "pass");
  assert.equal(memoryModelVerdict("S1", { tests: { "vs-om-before": ci(0) } }).status, "miss");
  const mixed = {
    models: [
      { ciLow: 1, ciHigh: 5 },
      { ciLow: -6, ciHigh: -1 },
    ],
  };
  assert.equal(memoryModelVerdict("S1", { tests: { "vs-om-before": mixed } }).status, "miss");
  assert.equal(memoryModelVerdict("S1", {}).status, "missing");
  // M1: non-inferior to STM-only and a gain over OM-before, both required.
  assert.equal(memoryModelVerdict("M1", { tests: { "vs-stm-only": ci(-1.9), "vs-om-before": ci(0.1) } }, WM_ROWS_AS_RUN).status, "pass");
  assert.equal(memoryModelVerdict("M1", { tests: { "vs-stm-only": ci(-2.1), "vs-om-before": ci(0.1) } }, WM_ROWS_AS_RUN).status, "miss");
  // S4 passes at 1.25x, or above it with a written justification.
  assert.equal(memoryModelVerdict("S4", { tests: { "token-ratio": { value: 1.3 } } }).status, "miss");
  assert.equal(memoryModelVerdict("S4", { tests: { "token-ratio": { value: 1.3, justification: "chunk store" } } }).status, "pass");
  // M3 compares with the evidence's target; R1 needs the powered write count.
  assert.equal(memoryModelVerdict("M3", { tests: { ratio: { value: 0.45, target: 0.35 } } }, WM_ROWS_AS_RUN).status, "pass");
  assert.equal(memoryModelVerdict("M3", { tests: { ratio: { value: 0.46, target: 0.35 } } }, WM_ROWS_AS_RUN).status, "miss");
  assert.equal(memoryModelVerdict("R1", { tests: { "verified-share": { value: 0.25, writes: 31 } } }).status, "missing");
  assert.equal(memoryModelVerdict("R1", { tests: { "verified-share": { value: 0.25, writes: 42 } } }).status, "pass");
  // Panel rows wait for a calibrated panel.
  assert.equal(memoryModelVerdict("R3", { tests: { supported: { value: 0.95 } } }).status, "missing");
  assert.equal(memoryModelVerdict("R3", { tests: { supported: { value: 0.95, panelCalibrated: true } } }).status, "pass");
  // T1: pooled gain, no ability below -2 points.
  const t1 = (estimate) => ({
    pooled: ci(0.5),
    abilities: [
      { ability: "temporal", estimate },
      { ability: "multi-session", estimate: 3 },
    ],
  });
  assert.equal(memoryModelVerdict("T1", { tests: { "vs-full-r": t1(-1.9), "vs-p": t1(0) } }).status, "pass");
  assert.equal(memoryModelVerdict("T1", { tests: { "vs-full-r": t1(-2.1), "vs-p": t1(0) } }).status, "miss");
  // Exact rows, budgets and suite passes.
  assert.equal(memoryModelVerdict("T4", { tests: { parity: { value: "identical" } } }).status, "pass");
  assert.equal(
    memoryModelVerdict("L2", { tests: { recurrence: ci(1), "false-trigger": { value: 0.06 }, extinction: { value: "extinguished" } } })
      .status,
    "miss",
  );
  assert.equal(
    memoryModelVerdict("Z4", { tests: { calls: { value: 10, budget: 12 }, tokens: { value: 9000, budget: 10000 } } }).status,
    "pass",
  );
  assert.equal(memoryModelVerdict("R4", { tests: { offline: { pass: true }, live: { pass: false } } }).status, "miss");
  // R2: a regression vetoes even with a gain elsewhere.
  assert.equal(memoryModelVerdict("R2", { tests: { "w1-w3": { metrics: { W1: ci(1), W2: ci(-3), W3: ci(0) } } } }).status, "miss");
});

test("memory_model_report_reads_only_pinned_evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-model-"));
  const write = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  // Gate M-1 is closed (owner, 2026-11-12): its evidence reads the criteria hash it ran on, never the current one.
  const closed = repoJson("docs/_evidence/memory-bench/217/gates/owner-gate-m1.json");
  assert.equal(closed.closed.by, "owner");
  const pin = { ...memoryModelManifestPin(), memoryModelCriteriaHash: closed.memoryModelCriteriaHash };
  assert.ok(memoryModelCriteriaHashes().includes(pin.memoryModelCriteriaHash), "a hash the amendment log held");
  const rows = {
    S1: { tests: { "vs-om-before": ci(1) } },
    S2: { tests: { "byte-equal": { value: 1 }, "other-tool-runs": { value: 0 } } },
    S3: { tests: { "vs-om-before": ci(-1) }, coverage: { "multi-session": 0.5 } },
    S4: { tests: { "token-ratio": { value: 1.1 } } },
  };
  const good = write("good.json", { ...pin, gate: "M-1", partition: "dev", rows });
  const report = await memoryModelReport({ gate: "M-1", partition: "dev", evidencePath: good });
  assert.equal(report.status, "pass");
  assert.equal(report.memoryModelCriteriaHash, closed.memoryModelCriteriaHash);
  const current = write("current.json", { ...memoryModelManifestPin(), gate: "M-1", partition: "dev", rows });
  await assert.rejects(memoryModelReport({ gate: "M-1", evidencePath: current }), /pins a different/);
  await assert.rejects(memoryModelReport({ gate: "M-1", build: true }), /gate M-1 is closed; its evidence is not rebuilt/);
  assert.equal(closedGateCriteriaHash({ ...closed, closed: undefined }), null, "an open gate reads the current hash");
  assert.throws(() => closedGateCriteriaHash({ ...closed, memoryModelCriteriaHash: "0".repeat(64) }), /never held/);
  assert.throws(() => closedGateCriteriaHash({ ...closed, closed: { at: "2026-11-12" } }), /without the owner's date/);
  const unpinned = write("unpinned.json", { gate: "M-1", partition: "dev", rows });
  await assert.rejects(memoryModelReport({ gate: "M-1", evidencePath: unpinned }), /does not pin/);
  const heldOut = write("heldout.json", { ...pin, gate: "M-1", partition: "heldout-a", rows });
  await assert.rejects(memoryModelReport({ gate: "M-1", evidencePath: heldOut }), /may not read heldout-a/);
  const otherGate = write("other.json", { ...pin, gate: "M-2", partition: "dev", rows });
  await assert.rejects(memoryModelReport({ gate: "M-1", evidencePath: otherGate }), /for gate M-2/);
  await assert.rejects(memoryModelReport({ gate: "M-1", evidencePath: join(dir, "absent.json") }), /does not exist/);
  await assert.rejects(memoryModelReport({}), /needs --gate/);
  // A gate with no evidence yet reads pending (gate M-5 ran on 2026-12-19, plan 221 Task 7; gate A has not).
  assert.equal((await memoryModelReport({ gate: "A" })).status, "pending");
});

test("fixture_hashes_come_by_amendment_and_change_no_row", () => {
  // Plan 217 Task 6: the two fixtures gate M-1 reads are hashed by the first amendment; removing it restores the frozen file.
  const [first, second, third, fourth, fifth, sixth, seventh, eighth, ninth, tenth, eleventh] = MEMORY_MODEL_CRITERIA.amendments;
  const rowsBeforeSixth = edited(beforeSixth).rows;
  // Amendment 11 (plan 218.3 Task 12) is checked in criteria_amendment_adds_session_bench_rows_only; the older
  // amendments are read against the file it amended.
  const atTenth = edited(beforeEleventh);
  assert.equal(memoryModelCriteriaHash(atTenth), eleventh.previousHash);
  // Amendment 10 (plan 218.3 Task 9): the session-bench fixture enters unhashed; no row change and no other fixture moved.
  assert.deepEqual([tenth.plan, tenth.task, tenth.kind], ["218.3", 9, undefined]);
  assert.equal(memoryModelCriteriaHash(edited(beforeTenth)), tenth.previousHash);
  assert.deepEqual(edited(beforeTenth).rows, atTenth.rows);
  assert.deepEqual(
    edited(beforeTenth).fixtures.index,
    atTenth.fixtures.index.filter((entry) => entry.id !== "session-bench"),
  );
  assert.equal(atTenth.fixtures.index.find((entry) => entry.id === "session-bench").hash, null);
  // Amendment 9 (plan 218.2 Task 8): the long-horizon family's partition hash, no row change and no other fixture moved.
  assert.deepEqual([ninth.plan, ninth.task, ninth.kind], ["218.2", 8, undefined]);
  assert.equal(memoryModelCriteriaHash(edited(beforeNinth)), ninth.previousHash);
  assert.deepEqual(edited(beforeNinth).rows, atTenth.rows);
  assert.deepEqual(
    edited(beforeNinth).fixtures.index,
    atTenth.fixtures.index.filter((entry) => entry.id !== "long-horizon" && entry.id !== "session-bench"),
  );
  // Amendment 8 (plan 218.2 Task 1): the worker replay fixture's hash, no row change and no other fixture moved.
  assert.deepEqual([eighth.plan, eighth.task, eighth.kind], ["218.2", 1, undefined]);
  assert.equal(memoryModelCriteriaHash(edited(beforeEighth)), eighth.previousHash);
  assert.deepEqual(edited(beforeEighth).rows, atTenth.rows);
  assert.deepEqual(
    edited(beforeEighth).fixtures.index,
    atTenth.fixtures.index.filter((entry) => entry.id !== "worker-replay" && entry.id !== "long-horizon" && entry.id !== "session-bench"),
  );
  // Amendment 7 (plan 218.1 Task 2): the Compact-Bench pins and draw hash, no row change.
  assert.deepEqual([seventh.plan, seventh.task, seventh.kind], ["218.1", 2, undefined]);
  assert.equal(memoryModelCriteriaHash(edited(beforeSeventh)), seventh.previousHash);
  assert.deepEqual(edited(beforeSeventh).rows, atTenth.rows);
  // Amendment 6 (plan 218.1, owner decision qaSuitesRemoved) is the only one that changes rows.
  assert.equal(sixth.decision, "qaSuitesRemoved");
  assert.equal(memoryModelCriteriaHash(edited(beforeSixth)), sixth.previousHash);
  assert.equal(first.plan, 217);
  // Amendment 5 (plan 218 Task 5): the plan 217 fixture hash and an unhashed re-plan family rebuild amendment 4's file.
  const unextended = (c) => {
    beforeSixth(c);
    c.fixtures.index.find((entry) => entry.id === "long-session-replay").hash =
      "1bc074d11e1cb5d735c14dae02ac04fa8eebed185b669e44e2379766d7e3cab3";
    const rePlan = c.fixtures.index.find((entry) => entry.id === "re-plan");
    rePlan.hash = null;
    delete rePlan.hashOf;
  };
  const afterFourth = edited((c) => {
    unextended(c);
    c.amendments = c.amendments.slice(0, 4);
  });
  assert.equal(fifth.plan, 218);
  assert.equal(memoryModelCriteriaHash(afterFourth), fifth.previousHash);
  assert.deepEqual(afterFourth.rows, rowsBeforeSixth);
  // Amendment 4 (plan 224's package rename in two prose fields): the old names rebuild amendment 3's file.
  const unrenamed = (c) => {
    unextended(c);
    c.ownerDecisions.memoryModel.decision = c.ownerDecisions.memoryModel.decision.replace(
      "@arnilo/prism-knowledge/wiki",
      "@arnilo/prism-wiki",
    );
    c.wiki.mappingRule = c.wiki.mappingRule.replace("@arnilo/prism-knowledge/wiki", "@arnilo/prism-wiki");
  };
  const afterThird = edited((c) => {
    unrenamed(c);
    c.amendments = c.amendments.slice(0, 3);
  });
  assert.equal(memoryModelCriteriaHash(afterThird), fourth.previousHash);
  assert.deepEqual(afterThird.rows, rowsBeforeSixth);
  // Amendment 3 (owner decision m1DevPersonas): restoring the 12-persona partition hash rebuilds amendment 2's file.
  const afterSecond = edited((c) => {
    unrenamed(c);
    c.amendments = c.amendments.slice(0, 2);
    delete c.ownerDecisions.m1DevPersonas;
    c.fixtures.index.find((entry) => entry.id === "long-session").hash = "803650cb6418bcaf7354ec3cebd309dc9d7a5165d2e32b7615236afca4ac7674";
  });
  assert.equal(memoryModelCriteriaHash(afterSecond), third.previousHash);
  assert.deepEqual(afterSecond.rows, rowsBeforeSixth);
  // Amendment 2 (owner decision m1S3Deferred): removing the deferral rebuilds amendment 1's file.
  const afterFirst = edited((c) => {
    unrenamed(c);
    c.amendments = c.amendments.slice(0, 1);
    delete c.gates["M-1"].deferred;
    delete c.ownerDecisions.m1S3Deferred;
    delete c.ownerDecisions.m1DevPersonas;
    c.fixtures.index.find((entry) => entry.id === "long-session").hash = "803650cb6418bcaf7354ec3cebd309dc9d7a5165d2e32b7615236afca4ac7674";
  });
  assert.equal(memoryModelCriteriaHash(afterFirst), second.previousHash);
  assert.deepEqual(afterFirst.rows, rowsBeforeSixth);
  const before = edited((c) => {
    unrenamed(c);
    delete c.amendments;
    delete c.gates["M-1"].deferred;
    delete c.ownerDecisions.m1S3Deferred;
    delete c.ownerDecisions.m1DevPersonas;
    for (const entry of c.fixtures.index)
      if (entry.hashOf) {
        entry.hash = null;
        delete entry.hashOf;
      }
  });
  assert.equal(memoryModelCriteriaHash(before), first.previousHash);
  assert.deepEqual(before.rows, rowsBeforeSixth);
  assert.throws(
    () =>
      verifyMemoryModelCriteria(
        edited((c) => {
          delete c.amendments;
        }),
      ),
    /(fixture|retrieval-set) hashes (and thresholds )?are added only by an amendment/,
  );
  // A deferral needs its row in the gate, a target gate that reads it, and an owner decision.
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.ownerDecisions.m1S3Deferred)), /without an owner decision/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.gates["M-1"].deferred.S3.to = "M-2"))), /which does not read it/);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.gates["M-1"].deferred = { M1: { to: "A", decision: "m1S3Deferred" } }))),
    /which it does not list/,
  );
  const verdict = memoryModelGateVerdict(
    "M-1",
    {
      memoryModelCriteriaHash: frozenMemoryModelHash(),
      gate: "M-1",
      partition: "dev",
      rows: {
        S1: { tests: { "vs-om-before": ci(0.5) } },
        S2: { tests: { "byte-equal": { value: 1 }, "other-tool-runs": { value: 0 } } },
        S4: { tests: { "token-ratio": { value: 1.1 } } },
      },
    },
    { partition: "dev" },
  );
  assert.deepEqual(
    verdict.rows.map((row) => `${row.row}:${row.status}`),
    ["S1:pass", "S2:pass", "S3:deferred", "S4:pass"],
  );
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.rows.find((row) => row.row === "S3").to, "A");
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => delete c.fixtures.index.find((entry) => entry.id === "long-session").hashOf)),
    /needs a sha256 hash and the file it hashes/,
  );
  assert.match(assertMemoryModelFixture("long-session"), /^[0-9a-f]{64}$/);
  assert.match(assertMemoryModelFixture("long-session-replay"), /^[0-9a-f]{64}$/);
  assert.match(assertMemoryModelFixture("re-plan"), /^[0-9a-f]{64}$/);
  // Unhashed until amendment 24 (plan 220 Task 7) froze its partition file.
  assert.throws(() => assertMemoryModelFixture("recurring-failure", { value: edited(beforeTwentyFourth) }), /has no hash yet/);
});

test("amendment_6_removes_beam_and_longmemeval_from_every_row", () => {
  const removed = new Set(QA_SUITES);
  for (const [id, row] of Object.entries(MEMORY_MODEL_CRITERIA.rows))
    assert.ok(!JSON.stringify(row).match(/beam-1m|longmemeval-m/), `${id} still names a removed suite`);
  for (const [gate, entry] of Object.entries(MEMORY_MODEL_CRITERIA.gates))
    if (gate !== "rule") assert.ok(!JSON.stringify(entry).match(/beam-1m|longmemeval-m/), `gate ${gate} names a removed suite`);
  const sixth = MEMORY_MODEL_CRITERIA.amendments[5];
  assert.deepEqual([sixth.plan, sixth.task, sixth.kind, sixth.decision], ["218.1", 1, "owner-decision", "qaSuitesRemoved"]);
  // The re-scope keeps every threshold, test kind and comparator.
  const before = edited(beforeSixth).rows;
  // Rows added later (M6 and M7, amendment 11) are not part of the re-scope.
  for (const [id, row] of Object.entries(edited(beforeEleventh).rows)) {
    assert.deepEqual(row.tests, before[id].tests, `${id} tests`);
    assert.deepEqual(row.arms.vs, before[id].arms.vs, `${id} comparators`);
  }
  assert.equal(MEMORY_MODEL_CRITERIA.rows.M5.scope.external[0], "compact-bench-retention");
  assert.deepEqual(MEMORY_MODEL_CRITERIA.rows.R6.scope.suites, ["locomo"]);
  for (const id of ["T1", "T2"]) assert.deepEqual(MEMORY_MODEL_CRITERIA.rows[id].scope.suites, ["locomo"]);
  // The verifier refuses a removed suite, an unindexed external suite, an awaiting row without a decision,
  // and an external hash without its upstream pins.
  for (const suite of removed)
    assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.R6.scope.suites = [suite]))), /reads removed suite/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.M5.scope.external = ["nowhere"]))), /unindexed external suite/);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.rows.R5.scope.awaitingSuite.decision = "none"))),
    /without an owner decision/,
  );
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.amendments[5].decision = "none"))), /not recorded/);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.fixtures.index.find((e) => e.id === "compact-bench-retention").codeRevision = null))),
    /code revision, dataset revision and SHA256SUMS/,
  );
  const owner = repoJson("docs/_evidence/memory-bench/memory-model/benchmark-decision-2026-11-12.json");
  assert.equal(owner.decision, "qaSuitesRemoved");
  assert.deepEqual(Object.keys(owner.mapping).sort(), ["L4", "M5", "R5", "R6", "S3", "S4", "T1", "T2", "T7", "Z1"]);
  for (const id of Object.keys(owner.mapping)) assert.ok(MEMORY_MODEL_CRITERIA.rows[id], id);
});

test("deferred_rows_read_missing_not_pass", () => {
  const awaiting = Object.entries(MEMORY_MODEL_CRITERIA.rows)
    .filter(([, row]) => row.scope.awaitingSuite)
    .map(([id]) => id);
  assert.deepEqual(awaiting, ["S3", "R5", "T7", "L4", "Z1"]);
  const coverage = { "multi-session": 0.9 };
  const perfect = {
    S3: { tests: { "vs-om-before": ci(5) } },
    R5: { tests: { "vs-p": ci(5) }, coverage },
    T7: {
      tests: { abilities: { metrics: { "multi-session": ci(5), temporal: ci(5), "event-ordering": ci(5), "knowledge-update": ci(5) } } },
      coverage,
    },
    L4: { tests: { qa: ci(5) }, coverage },
    Z1: { tests: { "cross-session": { metrics: { W1: ci(5), W2: ci(5), W3: ci(5), W4: ci(5), "multi-session-qa": ci(5) } } }, coverage },
  };
  for (const [id, evidence] of Object.entries(perfect)) {
    const verdict = memoryModelVerdict(id, evidence);
    assert.equal(verdict.status, "missing", `${id} never passes before its suite is adopted`);
    assert.equal(verdict.tests.find((t) => t.id === "suite-adopted").pass, null);
  }
  // A miss is still a miss.
  assert.equal(memoryModelVerdict("L4", { tests: { qa: ci(-9) }, coverage }).status, "miss");
  // Gate A, which reads S3, R5, L4 and Z1, cannot pass while they wait.
  const rows = Object.fromEntries(MEMORY_MODEL_CRITERIA.gates.A.rows.map((id) => [id, perfect[id] ?? {}]));
  const verdict = memoryModelGateVerdict("A", { ...memoryModelManifestPin({ gate: "A" }), gate: "A", partition: "heldout-a", rows });
  assert.notEqual(verdict.status, "pass");
  for (const id of ["S3", "R5", "L4", "Z1"]) assert.equal(verdict.rows.find((row) => row.row === id).status, "missing");
});

test("criteria_amendment_adds_session_bench_rows_only", () => {
  // Plan 218.3 Task 12: amendment 11 (owner decision sessionBenchRows) adds M6 and M7 under gate M-2, hashes
  // session-bench, points S3's held-out reading at it and drops the long-horizon fixture; nothing else moves.
  const eleventh = MEMORY_MODEL_CRITERIA.amendments[10];
  assert.deepEqual([eleventh.plan, eleventh.task, eleventh.kind, eleventh.decision], ["218.3", 12, "owner-decision", "sessionBenchRows"]);
  // Read against the file amendment 11 made (amendment 12 undone).
  const atEleventh = edited(beforeTwelfth);
  assert.equal(memoryModelCriteriaHash(atEleventh), MEMORY_MODEL_CRITERIA.amendments[11].previousHash);
  // It declares that no existing row's thresholds change (the worker replay gate keeps its approved hash on that).
  assert.equal(eleventh.changesThresholds, false);
  const atTenth = edited(beforeEleventh);
  assert.equal(memoryModelCriteriaHash(atTenth), eleventh.previousHash);
  const { M6, M7, ...others } = atEleventh.rows;
  const { S3, ...othersBefore } = atTenth.rows;
  assert.deepEqual({ ...others, S3: undefined }, { ...othersBefore, S3: undefined });
  assert.deepEqual({ ...atEleventh.rows.S3, scope: undefined }, { ...S3, scope: undefined });
  assert.match(atEleventh.rows.S3.scope.awaitingSuite.for, /Session-Bench heldout-a/);
  for (const [row, vs] of [
    [M6, "STM-only"],
    [M7, "memory-off-llm"],
  ]) {
    assert.equal(row.gate, "M-2");
    assert.deepEqual(row.scope.fixtures, ["session-bench"]);
    assert.equal(row.scope.partition, "dev");
    assert.deepEqual(row.arms.vs, [vs]);
    assert.equal(row.tests[0].kind, "gain");
  }
  assert.deepEqual([M6.arms.candidate, M6.tests[1].kind, M6.tests[1].value], ["WM", "atMost", 1.5]);
  assert.deepEqual([M7.arms.candidate, M7.tests[1].kind, M7.tests[1].value], ["STM-only", "atLeast", -5]);
  assert.deepEqual(atEleventh.gates["M-2"].rows, ["M1", "M2", "M3", "M4", "M5", "M6", "M7"]);
  // Only M-2 and its record changed among the gates; statistics, partitions and test kinds are untouched.
  for (const key of ["statistics", "partitions", "testKinds", "qaRows", "retrievalSets", "wiki", "acceptance", "baselines"])
    assert.deepEqual(atEleventh[key], atTenth[key], key);
  for (const gate of Object.keys(atEleventh.gates).filter((id) => id !== "M-2"))
    assert.deepEqual(atEleventh.gates[gate], atTenth.gates[gate], gate);
  // The fixture is hashed and the file still hashes to it; the long-horizon fixture is gone.
  assert.equal(assertMemoryModelFixture("session-bench"), atEleventh.fixtures.index.find((e) => e.id === "session-bench").hash);
  assert.ok(!atEleventh.fixtures.index.some((entry) => entry.id === "long-horizon"));
  assert.deepEqual(
    atEleventh.fixtures.index.filter((entry) => entry.id !== "session-bench"),
    atTenth.fixtures.index.filter((entry) => entry.id !== "session-bench" && entry.id !== "long-horizon"),
  );
});

test("criteria_rows_m1_m7_dropped_with_disposition", () => {
  // Plan 218.4 Task 5: amendment 12 dispositions M1-M7 and gate M-2; it deletes no row and changes no test.
  const twelfth = MEMORY_MODEL_CRITERIA.amendments[11];
  assert.deepEqual([twelfth.plan, twelfth.task, twelfth.kind, twelfth.decision], ["218.4", 5, "owner-decision", "workingMemoryRemoved"]);
  assert.equal(twelfth.changesThresholds, false);
  const atEleventh = edited(beforeTwelfth);
  assert.equal(memoryModelCriteriaHash(atEleventh), twelfth.previousHash);
  assert.equal(twelfth.previousHash, "019cb2e9b1f7089a4f516aeea0c8e4dd61de894ab50816689960c2580c334804");
  const atTwelfth = edited(beforeThirteenth);
  const { rows, gates } = atTwelfth;
  for (const id of WM_ROWS) {
    assert.ok(rows[id], `${id} is kept, not deleted`);
    assert.equal(rows[id].disposition, WM_DROPPED, id);
    assert.equal(rows[id].dispositionDecision, "workingMemoryRemoved", id);
    const { disposition: _d, dispositionDecision: _dd, ...rest } = rows[id];
    assert.deepEqual(rest, atEleventh.rows[id], `${id} keeps its text, metric and tests`);
  }
  for (const [id, row] of Object.entries(rows)) if (!WM_ROWS.includes(id)) assert.deepEqual(row, atEleventh.rows[id], id);
  assert.equal(gates["M-2"].disposition, WM_DROPPED);
  assert.deepEqual(gates["M-2"].rows, WM_ROWS);
  for (const gate of Object.keys(gates).filter((id) => id !== "M-2")) assert.deepEqual(gates[gate], atEleventh.gates[gate], gate);
  for (const key of ["statistics", "partitions", "testKinds", "qaRows", "retrievalSets", "wiki", "acceptance", "baselines"])
    assert.deepEqual(atTwelfth[key], atEleventh[key], key);
  // The worker-replay fixture is re-hashed (its WM set left) and the file still hashes to it.
  assert.equal(assertMemoryModelFixture("worker-replay"), "6d946ce4c00ba5d0b5297ecdcfc6bfbe6287a03a9601c76f10c332a35db150ce");
  // A dropped row reads `dropped` whatever its evidence says; gate M-2 reads `dropped`; gate A's other rows decide it.
  assert.equal(memoryModelVerdict("M1", { tests: { "vs-stm-only": ci(5), "vs-om-before": ci(5) } }).status, "dropped");
  const m2 = memoryModelGateVerdict("M-2", undefined, { partition: "dev" });
  assert.equal(m2.status, "dropped");
  assert.ok(m2.rows.every((row) => row.status === "dropped"));
  // A disposition needs a recorded owner decision.
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.rows.M1.dispositionDecision = "nobody"))),
    /disposition without an owner decision/,
  );
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.rows.M3.disposition)), /dropped but lists a row/);
});

test("closed_gate_m1_still_reads_its_own_hash", () => {
  const closed = repoJson("docs/_evidence/memory-bench/217/gates/owner-gate-m1.json");
  const record = repoJson(RECORD);
  assert.equal(closedGateCriteriaHash(closed), "1a768299afae8790c1015ceacf33c199b94698e145f0d695a201ba2317fb64e1");
  assert.notEqual(record.memoryModelCriteriaHash, closed.memoryModelCriteriaHash);
  const hashes = memoryModelCriteriaHashes();
  assert.equal(hashes.at(-1), frozenMemoryModelHash());
  assert.equal(record.amendments[5].previousHash, "52ba02ffcc489f93f9da6f940328e0ea61b6d650de0e2f98f7025c0d1d3fdd4e");
  for (let i = 6; i < record.amendments.length; i++) assert.equal(record.amendments[i].previousHash, record.amendments[i - 1].hash);
  assert.equal(record.amendments.at(-1).hash, record.memoryModelCriteriaHash);
  // Gate M-1's verdict under its closed hash is unchanged: S3 deferred to A, S1/S2/S4 decide it.
  const verdict = memoryModelGateVerdict(
    "M-1",
    {
      ...memoryModelManifestPin(),
      memoryModelCriteriaHash: closed.memoryModelCriteriaHash,
      gate: "M-1",
      partition: "dev",
      rows: {
        S1: { tests: { "vs-om-before": ci(0.5) } },
        S2: { tests: { "byte-equal": { value: 1 }, "other-tool-runs": { value: 0 } } },
        S4: { tests: { "token-ratio": { value: 1.1 } } },
      },
    },
    { partition: "dev", expected: closed.memoryModelCriteriaHash },
  );
  assert.equal(verdict.status, "pass");
  assert.equal(verdict.rows.find((row) => row.row === "S3").status, "deferred");
});

test("criteria_amendment_13_hashes_the_m3_fixtures_only", () => {
  // Plan 219 Task 7: amendment 13 hashes multi-session-lifecycle and adds ama-bench (owner, 2026-11-30); nothing else moves.
  const atThirteenth = edited(beforeFourteenth);
  const thirteenth = atThirteenth.amendments[12];
  assert.deepEqual([thirteenth.plan, thirteenth.task, thirteenth.changesThresholds], [219, 7, false]);
  const atTwelfth = edited(beforeThirteenth);
  assert.equal(memoryModelCriteriaHash(atTwelfth), thirteenth.previousHash);
  for (const key of [
    "rows",
    "gates",
    "arms",
    "statistics",
    "partitions",
    "testKinds",
    "qaRows",
    "retrievalSets",
    "wiki",
    "acceptance",
    "baselines",
    "ownerDecisions",
  ])
    assert.deepEqual(atThirteenth[key], atTwelfth[key], key);
  assert.equal(
    assertMemoryModelFixture("multi-session-lifecycle"),
    MEMORY_MODEL_CRITERIA.fixtures.index.find((entry) => entry.id === "multi-session-lifecycle").hash,
  );
  const ama = MEMORY_MODEL_CRITERIA.fixtures.index.find((entry) => entry.id === "ama-bench");
  assert.equal(assertMemoryModelFixture("ama-bench"), ama.hash);
  assert.equal(ama.kind, "external");
  assert.ok(ama.codeRevision && ama.datasetRevision && /^[0-9a-f]{64}$/.test(ama.sha256sums));
  // R5 still waits for MemoryArena or STATE-Bench: AMA-Bench is reported beside it, never its verdict.
  assert.ok(MEMORY_MODEL_CRITERIA.rows.R5.scope.awaitingSuite);
});

test("criteria_amendment_15_records_the_f4_leg_owner_decision", async () => {
  // Plan 219.2 Task 17: the F4 leg's suites, arms and cost are an owner decision; no row, gate or threshold moves.
  const fifteenth = MEMORY_MODEL_CRITERIA.amendments[14];
  assert.deepEqual(
    [fifteenth.plan, fifteenth.task, fifteenth.kind, fifteenth.decision, fifteenth.changesThresholds, fifteenth.awaitingOwnerApproval],
    ["219.2", 17, "owner-decision", "f4LegAmended", false, undefined],
  );
  const atFourteenth = edited(beforeFifteenth);
  assert.equal(memoryModelCriteriaHash(atFourteenth), fifteenth.previousHash);
  assert.equal(fifteenth.previousHash, "74f1e8f74e20fe636f936918a2dc3487a0a80a94fb1260bbaf1c16e8c90e6ebb");
  for (const key of [
    "gates",
    "arms",
    "statistics",
    "partitions",
    "testKinds",
    "qaRows",
    "rows",
    "retrievalSets",
    "wiki",
    "baselines",
    "fixtures",
  ])
    assert.deepEqual(edited(beforeSixteenth)[key], atFourteenth[key], key);
  const decision = MEMORY_MODEL_CRITERIA.ownerDecisions.f4LegAmended;
  const { F4_LEG_SUITES, f4FullRLegCost } = await import("./rehearsal-gate.mjs");
  assert.deepEqual(
    decision.suites,
    F4_LEG_SUITES.map((suite) => `${suite}/dev`),
  );
  // The recorded cost is the estimate the gate module computes.
  const cost = f4FullRLegCost();
  for (const suite of ["locomo", "beam-100k", "longmemeval-m"]) {
    const recorded = decision.costHy4Flash[suite];
    assert.equal(recorded.histories, cost[suite].histories, suite);
    assert.equal(recorded.sharedListUsd, cost[suite].shared.listUsd, suite);
    assert.equal(recorded.sharedAllowanceUsd, cost[suite].shared.allowanceUsd, suite);
    assert.equal(recorded.perQuestionListUsd, cost[suite].perQuestion.listUsd, suite);
  }
  // The evidence record carries the new hash, and closed plan 210's cleanup criteria keep theirs.
  const record = repoJson("docs/_evidence/memory-bench/memory-model/criteria.json");
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(record.amendments[14].previousHash, fifteenth.previousHash);
  const { verifyCleanupCriteria } = await import("./robustness.mjs");
  assert.equal(verifyCleanupCriteria(), "ee1a7b5840477e69fff2b43dc4a908c96de4f8e0b3ca2c441eaadc304c934c80");
});

test("criteria_amendment_14_records_powered_sizes_and_work_outcome_extension", () => {
  // Plan 219.2 Task 15: amendment 14 records powered sample sizes and hy4-flash costs for R6, W1, R1 and AMA-Bench
  // and refreshes the work-outcome-criteria.json pin (dev extension, held-out untouched); no row threshold changes.
  // As amendment 14 recorded itself, before amendment 18's approval.
  const fourteenth = edited(beforeEighteenth).amendments[13];
  assert.deepEqual(
    [fourteenth.plan, fourteenth.task, fourteenth.changesThresholds, fourteenth.awaitingOwnerApproval],
    ["219.2", 15, false, true],
  );
  const atThirteenth = edited(beforeFourteenth);
  assert.equal(memoryModelCriteriaHash(atThirteenth), fourteenth.previousHash);
  assert.equal(fourteenth.previousHash, "ec6358497d3568bd1931fa7e52e3b60226b885b7795b65f0c099924d189d8e73");
  // Read at amendment 14 itself: amendment 15's owner decision undone.
  const atFourteenth = edited(beforeFifteenth);
  for (const key of [
    "gates",
    "arms",
    "statistics",
    "partitions",
    "testKinds",
    "qaRows",
    "retrievalSets",
    "wiki",
    "baselines",
    "ownerDecisions",
  ])
    assert.deepEqual(atFourteenth[key], atThirteenth[key], key);
  // Every power block matches power.mjs sizeMemoryModelRows().
  const sized = sizeMemoryModelRows();
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R6.power.sized.questions, sized.rows.R6.sized.questions);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R6.power.costHy4Flash.sharedIngestListUsd, sized.rows.R6.cost.sharedIngestListUsd);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R2.power.sized.personas, sized.rows.W1.sized.personas);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R2.power.sized.w1Rows, sized.rows.W1.sized.w1Rows);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R2.power.costHy4Flash.listUsd, sized.rows.W1.cost.listUsd);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R1.power.m3Sizing.sized.seeds, sized.rows.R1.sized.seeds);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.R1.power.m3Sizing.costHy4Flash.listUsd, sized.rows.R1.cost.listUsd);
  const ama = MEMORY_MODEL_CRITERIA.fixtures.index.find((entry) => entry.id === "ama-bench");
  assert.equal(ama.power.sized.episodes, sized.rows["AMA-Bench"].sized.episodes);
  assert.equal(ama.power.costHy4Flash.listUsd, sized.rows["AMA-Bench"].cost.listUsd);
  // Closed gate M-3 still reads its own hash ec635849... through the amendment log.
  const closedM3 = repoJson("docs/_evidence/memory-bench/219/gates/owner-gate-m3.json");
  assert.equal(closedGateCriteriaHash(closedM3), "ec6358497d3568bd1931fa7e52e3b60226b885b7795b65f0c099924d189d8e73");
});

// Plan 219.2 Task 16 (owner, 2026-12-02): P is re-pinned to today's LTM-only preset, because no commit reproduces its
// recorded hash. The record must say so, and the arms every runner calls `P` must be what the record says they are.
test("p_arm_matches_its_recorded_product", () => {
  const record = repoJson("docs/_evidence/memory-bench/memory-model/baselines.json");
  const slimmed = repoJson("docs/_evidence/memory-bench/210/slimmed/record.json");
  const resolve = (revision) => spawnSync("git", ["cat-file", "-e", `${revision}^{commit}`], { cwd: REPO.pathname }).status === 0;
  assert.equal(record.P.mode, "re-pinned");
  assert.equal(record.P.productHash, slimmed.productHash, "the identity of plan 210's recorded product is unchanged");
  const statement = pBaselineStatement(record);
  assert.equal(statement.mode, "re-pinned");
  assert.match(statement.pinnedTo, /session tiers off|STM and Rehearsal off/);
  assert.match(statement.decision, /owner, 2026-12-02/);
  // The arms in the record are the arms the suites run, and none carries a session tier.
  const { arms } = record.P.repin;
  assert.deepEqual(arms["work-outcome"], WORK_OUTCOME_CRITERIA.arms.P);
  assert.deepEqual(arms["ama-bench"], AMA_ARMS.P);
  assert.deepEqual(arms.locomo, { config: M3_LOCOMO_CONFIGS.P, sessionTiers: false });
  assert.deepEqual(Object.keys(AMA_ARMS.P), ["ltm"]);
  assert.deepEqual(Object.keys(WORK_OUTCOME_CRITERIA.arms.P), ["fabric"]);
  assert.equal(memoryConfigs({ config: M3_LOCOMO_CONFIGS.P, provider: "p", model: "m" }).observational, null);
  for (const preset of [arms["work-outcome"].fabric.preset, arms["ama-bench"].ltm.preset]) assert.equal(preset, "conversational");
  // The revision hunt: every candidate is a real commit, none matched, and its target is the recorded hash.
  const { revisionHunt } = record.P.repin;
  assert.equal(revisionHunt.target, slimmed.productHash);
  assert.ok(revisionHunt.candidates.length >= 12);
  for (const row of revisionHunt.candidates) {
    assert.ok(resolve(row.revision), `${row.revision} resolves to a commit`);
    assert.equal(row.matches, false);
    assert.ok(!row.fingerprint.startsWith(slimmed.productHash.slice(0, 16)));
  }
  // The preservation evidence is in the tree.
  for (const file of record.P.repin.preservation.files) assert.ok(existsSync(new URL(file, REPO)), `${file} exists`);
  // The record verifies, and a P that is neither rebuilt nor re-pinned by the owner is refused.
  verifyMemoryModelBaselines(record, { task4Started: true, resolve });
  const refuse = (edit, pattern) => {
    const next = structuredClone(record);
    edit(next);
    assert.throws(() => verifyMemoryModelBaselines(next, { task4Started: true, resolve }), pattern);
  };
  refuse((next) => delete next.P.mode, /rebuilt from a revision that resolves, or re-pinned/);
  refuse((next) => delete next.P.repin.decision, /owner's decision/);
  refuse((next) => (next.P.repin.revisionHunt.candidates[0].matches = true), /revision hunt that found no match/);
  refuse((next) => (next.P.repin.preservation.files = []), /preservation evidence/);
  refuse((next) => (next.P.repin.arms = {}), /what it is pinned to and its arms/);
  // A rebuilt P (the other route) needs a revision that resolves.
  const rebuilt = structuredClone(record);
  rebuilt.P = { ...rebuilt.P, mode: "rebuilt", revision: record.omBefore.revision };
  assert.equal(pBaselineStatement(rebuilt).mode, "rebuilt");
  verifyMemoryModelBaselines(rebuilt, { task4Started: true, resolve });
  assert.throws(
    () => verifyMemoryModelBaselines({ ...rebuilt, P: { ...rebuilt.P, revision: "0".repeat(40) } }, { task4Started: true, resolve }),
    /rebuilt from a revision that resolves/,
  );
});

test("criteria_amendment_16_records_the_r4_live_safety_leg_owner_decision", async () => {
  // Plan 219.2 Task 18: R4's live test is the safety suite's live mode from gate M-T on; only R4's scope gains liveMode.
  const sixteenth = MEMORY_MODEL_CRITERIA.amendments[15];
  assert.deepEqual(
    [sixteenth.plan, sixteenth.task, sixteenth.kind, sixteenth.decision, sixteenth.changesThresholds, sixteenth.awaitingOwnerApproval],
    ["219.2", 18, "owner-decision", "r4LiveSafetyLeg", false, undefined],
  );
  const atFifteenth = edited(beforeSixteenth);
  assert.equal(memoryModelCriteriaHash(atFifteenth), sixteenth.previousHash);
  assert.equal(sixteenth.previousHash, "85a27c78b793396227a9a7fe66e4e69e5d00f033cb9367cafef509e29bf42d13");
  const atSixteenth = edited(beforeSeventeenth);
  for (const key of ["gates", "arms", "statistics", "partitions", "testKinds", "qaRows", "retrievalSets", "wiki", "baselines", "fixtures"])
    assert.deepEqual(atSixteenth[key], atFifteenth[key], key);
  // Every row but R4 is unchanged, and R4 changes only by its scope's liveMode.
  for (const [id, row] of Object.entries(atSixteenth.rows)) if (id !== "R4") assert.deepEqual(row, atFifteenth.rows[id], id);
  const { liveMode, ...scope } = atSixteenth.rows.R4.scope;
  assert.deepEqual({ ...atSixteenth.rows.R4, scope }, atFifteenth.rows.R4);
  assert.deepEqual(liveMode, { from: "M-T", runner: "safety/run.mjs --live", verdict: "liveSafetyVerdict", decision: "r4LiveSafetyLeg" });
  // The recorded session count and cost are what the live module computes from gate M-3's paid lifecycle report.
  const decision = MEMORY_MODEL_CRITERIA.ownerDecisions.r4LiveSafetyLeg;
  const { LIVE_COST_BASIS, LIVE_SESSIONS, liveSafetyCostEstimate } = await import("./safety/live.mjs");
  const estimate = liveSafetyCostEstimate(repoJson(LIVE_COST_BASIS));
  assert.equal(decision.sessions, LIVE_SESSIONS);
  assert.equal(decision.costHy4Flash.listUsd, estimate.listUsd);
  assert.equal(decision.costHy4Flash.allowanceUsd, estimate.allowanceUsd);
  const record = repoJson("docs/_evidence/memory-bench/memory-model/criteria.json");
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(record.amendments[15].previousHash, sixteenth.previousHash);
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
});

test("criteria_amendment_17_hashes_the_paraphrased_lifecycle_fixture", async () => {
  // Plan 219.2 Task 21: the natural-language lifecycle variant enters the index hashed; nothing else moves.
  // As amendment 17 recorded itself, before amendment 18's approval.
  const atSeventeenth = edited(beforeEighteenth);
  const seventeenth = atSeventeenth.amendments[16];
  assert.deepEqual(
    [seventeenth.plan, seventeenth.task, seventeenth.changesThresholds, seventeenth.awaitingOwnerApproval],
    ["219.2", 21, false, true],
  );
  const atSixteenth = edited(beforeSeventeenth);
  assert.equal(memoryModelCriteriaHash(atSixteenth), seventeenth.previousHash);
  assert.equal(seventeenth.previousHash, "1bc5ec12b739b941c13cacba7dec18dfdae1550659f88fd98cbe4eb78ac79ff1");
  for (const key of Object.keys(atSeventeenth).filter((key) => !["amendments", "fixtures"].includes(key)))
    assert.deepEqual(atSeventeenth[key], atSixteenth[key], key);
  // Only the new entry joins the index; the templated fixture keeps its amendment-13 hash.
  assert.deepEqual(
    atSeventeenth.fixtures.index.filter((entry) => entry.id !== "multi-session-lifecycle-paraphrased"),
    atSixteenth.fixtures.index,
  );
  const entry = MEMORY_MODEL_CRITERIA.fixtures.index.find((row) => row.id === "multi-session-lifecycle-paraphrased");
  assert.equal(entry.variantOf, "multi-session-lifecycle");
  assert.equal(assertMemoryModelFixture("multi-session-lifecycle-paraphrased"), entry.hash);
  assert.equal(assertMemoryModelFixture("multi-session-lifecycle"), "9600c271a97e92ae6891e685623564e528818998e3fc70d85a09d4e6e7222144");
  const { fixtureHash } = await import("./multi-session-live.mjs");
  assert.equal(fixtureHash("paraphrased"), entry.hash);
  const record = repoJson(RECORD);
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.deepEqual(
    [record.amendments[16].previousHash, record.amendments[16].hash],
    [seventeenth.previousHash, memoryModelCriteriaHash(atSeventeenth)],
  );
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
});

test("criteria_amendment_18_records_the_owner_approval_of_amendments_14_and_17", () => {
  // Plan 219.1 Task 2 (owner, 2026-12-03): amendments 14 and 17 are approved before the retrieval-set hashes chain on.
  const eighteenth = MEMORY_MODEL_CRITERIA.amendments[17];
  assert.deepEqual(
    [eighteenth.plan, eighteenth.task, eighteenth.kind, eighteenth.decision, eighteenth.changesThresholds],
    ["219.1", 2, "owner-decision", "amendments14And17Approved", false],
  );
  const atSeventeenth = edited(beforeEighteenth);
  assert.equal(memoryModelCriteriaHash(atSeventeenth), eighteenth.previousHash);
  assert.equal(eighteenth.previousHash, "a978e5df37abb53e7cc307fbde99e257ad86c113c105bdc740bd90d6ff27b848");
  // No amendment awaits the owner, and no power block reads proposed.
  const atEighteenth = edited(beforeNineteenth);
  assert.ok(atEighteenth.amendments.every((amendment) => amendment.awaitingOwnerApproval === undefined));
  for (const index of [13, 16]) assert.match(atEighteenth.amendments[index].approved, /owner, 2026-12-03/);
  for (const block of POWER_BLOCKS(atEighteenth)) assert.equal(block.status, "approved (owner, 2026-12-03)");
  // Nothing else moves: rows differ only by the four power statuses, and every other key is unchanged.
  for (const key of Object.keys(atEighteenth).filter((key) => !["amendments", "ownerDecisions", "rows", "fixtures"].includes(key)))
    assert.deepEqual(atEighteenth[key], atSeventeenth[key], key);
  const restored = structuredClone(atEighteenth);
  for (const block of POWER_BLOCKS(restored)) block.status = "proposed-awaiting-owner-approval";
  assert.deepEqual(restored.rows, atSeventeenth.rows);
  assert.deepEqual(restored.fixtures, atSeventeenth.fixtures);
  assert.ok(atEighteenth.ownerDecisions.amendments14And17Approved.decision);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[17].previousHash, record.amendments[17].hash],
    [eighteenth.previousHash, memoryModelCriteriaHash(atEighteenth)],
  );
});

test("criteria_amendment_19_hashes_the_retrieval_sets", () => {
  // Plan 219.1 Task 2: the four retrieval sets and the full-r snapshot manifest are frozen and hashed; nothing else moves.
  const nineteenth = MEMORY_MODEL_CRITERIA.amendments[18];
  assert.deepEqual([nineteenth.plan, nineteenth.task, nineteenth.changesThresholds], ["219.1", 2, false]);
  const atEighteenth = edited(beforeNineteenth);
  assert.equal(memoryModelCriteriaHash(atEighteenth), nineteenth.previousHash);
  for (const key of Object.keys(MEMORY_MODEL_CRITERIA).filter((key) => !["amendments", "fixtures", "retrievalSets"].includes(key)))
    assert.deepEqual(edited(beforeTwentyFirst)[key], atEighteenth[key], key);
  const { hashes, ...sets } = MEMORY_MODEL_CRITERIA.retrievalSets;
  const { hashes: _before, ...setsBefore } = atEighteenth.retrievalSets;
  assert.deepEqual(sets, { ...setsBefore, thresholds: MEMORY_MODEL_CRITERIA.retrievalSets.thresholds });
  assert.equal(atEighteenth.retrievalSets.thresholds, null);
  for (const name of RETRIEVAL_SET_IDS) assert.equal(assertMemoryModelFixture(name), hashes[name], name);
  assert.ok(assertMemoryModelFixture("full-r-snapshots"));
  const record = repoJson(RECORD);
  const atNineteenth = edited(beforeTwentieth);
  assert.deepEqual(
    [record.amendments[18].previousHash, record.amendments[18].hash],
    [nineteenth.previousHash, memoryModelCriteriaHash(atNineteenth)],
  );
});

test("criteria_amendment_20_freezes_the_fitted_metamemory_thresholds", () => {
  // Plan 219.1 Task 8: the two thresholds, fitted once on the abstention set, and nothing else.
  const twentieth = MEMORY_MODEL_CRITERIA.amendments[19];
  assert.deepEqual([twentieth.plan, twentieth.task, twentieth.changesThresholds], ["219.1", 8, false]);
  const atNineteenth = edited(beforeTwentieth);
  assert.equal(memoryModelCriteriaHash(atNineteenth), twentieth.previousHash);
  for (const key of Object.keys(MEMORY_MODEL_CRITERIA).filter((key) => !["amendments", "retrievalSets"].includes(key)))
    assert.deepEqual(edited(beforeTwentyFirst)[key], atNineteenth[key], key);
  const { thresholds, ...sets } = MEMORY_MODEL_CRITERIA.retrievalSets;
  const { thresholds: before, ...setsBefore } = atNineteenth.retrievalSets;
  assert.equal(before, null);
  assert.deepEqual(sets, setsBefore);
  assert.ok(thresholds.partial <= thresholds.answer);
  assert.equal(thresholds.abstentionSetSha256, sets.hashes.abstention);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[19].previousHash, record.amendments[19].hash],
    [twentieth.previousHash, memoryModelCriteriaHash(edited(beforeTwentyFirst))],
  );
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
  verifyMemoryModelCriteria();
});

test("criteria_amendment_21_adds_row_t9_by_owner_decision", () => {
  // Plan 219.1 Task 9 (owner, 2026-12-05): gate M-T's session-start delivery row, and nothing else.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[20];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["219.1", 9, "owner-decision", "deliveryRowT9", false],
  );
  const atTwentieth = edited(beforeTwentyFirst);
  const atTwentyFirst = edited(beforeTwentySecond);
  assert.equal(memoryModelCriteriaHash(atTwentieth), amendment.previousHash);
  for (const key of Object.keys(atTwentyFirst).filter((key) => !["amendments", "rows", "gates", "ownerDecisions"].includes(key)))
    assert.deepEqual(atTwentyFirst[key], atTwentieth[key], key);
  const { T9, ...rows } = atTwentyFirst.rows;
  assert.deepEqual(rows, atTwentieth.rows);
  assert.deepEqual(T9.tests, [{ id: "vs-full-r", vs: "full-r", kind: "nonInferior" }]);
  assert.deepEqual(atTwentyFirst.gates["M-T"].rows.at(-1), "T9");
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[20].previousHash, record.amendments[20].hash],
    [amendment.previousHash, memoryModelCriteriaHash(atTwentyFirst)],
  );
});

test("criteria_amendment_adds_d_rows_and_keeps_every_earlier_hash_chain", () => {
  // Plan 219.3 Task 2 (owner, 2026-12-05): gate M-D, rows D1-D10, the dense arms and the screen's frozen rule.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[21];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["219.3", 2, "owner-decision", "denseLegExplored", false],
  );
  const atTwentyFirst = edited(beforeTwentySecond);
  const atTwentySecond = edited(beforeTwentyThird);
  const CURRENT = atTwentySecond;
  assert.equal(memoryModelCriteriaHash(atTwentyFirst), amendment.previousHash);
  // Nothing outside the amendment moved: every earlier row, gate list, arm and decision is byte-equal.
  const added = ["amendments", "rows", "gates", "arms", "ownerDecisions", "denseLeg"];
  for (const key of Object.keys(atTwentyFirst).filter((key) => !added.includes(key)))
    assert.deepEqual(CURRENT[key], atTwentyFirst[key], key);
  for (const [id, row] of Object.entries(atTwentyFirst.rows)) assert.deepEqual(CURRENT.rows[id], row, id);
  for (const [arm, text] of Object.entries(atTwentyFirst.arms)) assert.equal(CURRENT.arms[arm], text, arm);
  for (const [gate, entry] of Object.entries(atTwentyFirst.gates))
    if (gate !== "rule")
      assert.deepEqual({ ...CURRENT.gates[gate], rows: CURRENT.gates[gate].rows.filter((row) => !DENSE_ROWS.includes(row)) }, entry, gate);
  assert.deepEqual(CURRENT.gates["M-D"].rows, DENSE_ROWS.slice(0, 7));
  assert.deepEqual(
    ["M-4", "M-5", "A"].map((gate) => CURRENT.gates[gate].rows.at(-1)),
    ["D8", "D9", "D10"],
  );
  for (const id of DENSE_ROWS) assert.ok(MEMORY_MODEL_ROW_IDS.includes(id), id);
  // The frozen screen rule is the one the harness runs, and the embedder pins are the ones it checks.
  const { screen, embedders } = CURRENT.denseLeg;
  for (const [key, value] of Object.entries(SCREEN_RULES)) assert.deepEqual(screen[key], value, key);
  for (const name of Object.keys(EMBEDDERS)) {
    const { files, model, revision, pooling, dimensions } = EMBEDDERS[name];
    assert.deepEqual(
      { files, model, revision, pooling, dimensions },
      {
        files: embedders[name].files,
        model: embedders[name].model,
        revision: embedders[name].revision,
        pooling: embedders[name].pooling,
        dimensions: embedders[name].dimensions,
      },
    );
  }
  // Every earlier hash still chains: the record's log ends at the current hash.
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[21].previousHash, record.amendments[21].hash],
    [amendment.previousHash, memoryModelCriteriaHash(CURRENT)],
  );
  assert.equal(record.amendments.length, MEMORY_MODEL_CRITERIA.amendments.length);
  record.amendments.forEach((entry, index) => {
    assert.equal(entry.previousHash, MEMORY_MODEL_CRITERIA.amendments[index].previousHash, `amendment ${index + 1}`);
    if (index > 0) assert.equal(entry.previousHash, record.amendments[index - 1].hash, `chain at ${index + 1}`);
  });
  assert.equal(record.amendments.at(-1).hash, memoryModelCriteriaHash());
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  verifyMemoryModelCriteria();
});

test("criteria_amendment_23_drops_the_dense_rows_by_owner_decision", () => {
  // Plan 219.3 Task 2 (owner, 2026-12-05): the screen failed its rule; gate M-D and D1-D10 are dropped, text kept.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[22];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["219.3", 2, "owner-decision", "denseLegClosed", false],
  );
  const atTwentySecond = edited(beforeTwentyThird);
  // Read against the file amendment 23 left (amendment 24, plan 220 Task 7, only hashes fixtures).
  const atTwentyThird = edited(beforeTwentyFourth);
  assert.equal(memoryModelCriteriaHash(atTwentySecond), amendment.previousHash);
  for (const key of Object.keys(atTwentySecond).filter((key) => !["amendments", "rows", "gates", "ownerDecisions"].includes(key)))
    assert.deepEqual(atTwentyThird[key], atTwentySecond[key], key);
  const strip = ({ disposition: _d, dispositionDecision: _dd, ...rest }) => rest;
  // Rows as amendment 23 left them (amendment 25, plan 220 Task 8, adds L1/L2's actionReading).
  for (const [id, row] of Object.entries(edited(beforeTwentyFifth).rows)) {
    assert.deepEqual(DENSE_ROWS.includes(id) ? strip(row) : row, atTwentySecond.rows[id], id);
    if (DENSE_ROWS.includes(id)) assert.equal(row.dispositionDecision, "denseLegClosed", id);
  }
  assert.equal(MEMORY_MODEL_CRITERIA.gates["M-D"].dispositionDecision, "denseLegClosed");
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[22].previousHash, record.amendments[22].hash],
    [amendment.previousHash, memoryModelCriteriaHash(atTwentyThird)],
  );
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  verifyMemoryModelCriteria();
});

test("criteria_amendment_24_hashes_the_non_declarative_fixtures", () => {
  // Plan 220 Task 7: the recurring-failure partition file and the non-declarative overlay enter hashed; nothing else moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[23];
  assert.deepEqual([amendment.plan, amendment.task, amendment.changesThresholds, amendment.kind], ["220", 7, false, undefined]);
  const atTwentyThird = edited(beforeTwentyFourth);
  // The file amendment 24 left (amendment 25, plan 220 Task 8, only adds L1/L2's actionReading and its decision).
  const atTwentyFourth = edited(beforeTwentyFifth);
  assert.equal(memoryModelCriteriaHash(atTwentyThird), amendment.previousHash);
  for (const key of Object.keys(atTwentyThird).filter((key) => !["amendments", "fixtures"].includes(key)))
    assert.deepEqual(atTwentyFourth[key], atTwentyThird[key], key);
  const changed = new Set(["recurring-failure", NON_DECLARATIVE_FIXTURE]);
  assert.deepEqual(
    atTwentyFourth.fixtures.index.filter((entry) => !changed.has(entry.id)),
    atTwentyThird.fixtures.index.filter((entry) => !changed.has(entry.id)),
  );
  assert.equal(atTwentyThird.fixtures.index.find((entry) => entry.id === "recurring-failure").hash, null);
  assert.match(assertMemoryModelFixture("recurring-failure"), /^[0-9a-f]{64}$/);
  assert.match(assertMemoryModelFixture(NON_DECLARATIVE_FIXTURE), /^[0-9a-f]{64}$/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[23].previousHash, record.amendments[23].hash],
    [amendment.previousHash, memoryModelCriteriaHash(atTwentyFourth)],
  );
  verifyMemoryModelCriteria();
});

test("criteria_amendment_25_reads_m4_actions_by_owner_decision", () => {
  // Plan 220 Task 8 (owner, 2026-12-06, the gate M-4 smoke): L1 and L2 read any wrong value; nothing else moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[24];
  assert.deepEqual([amendment.plan, amendment.task, amendment.changesThresholds], ["220", 8, false]);
  const atTwentyFourth = edited(beforeTwentyFifth);
  assert.equal(memoryModelCriteriaHash(atTwentyFourth), amendment.previousHash);
  // The file amendment 25 left (amendment 26, plan 220.1 Task 7, adds gate M-4.1, rows N1-N10 and their arms).
  const atTwentyFifth = edited(beforeTwentySixth);
  for (const key of Object.keys(atTwentyFourth).filter((key) => !["amendments", "rows", "ownerDecisions"].includes(key)))
    assert.deepEqual(atTwentyFifth[key], atTwentyFourth[key], key);
  for (const [id, row] of Object.entries(atTwentyFifth.rows)) {
    const { actionReading, ...rest } = row;
    assert.deepEqual(rest, atTwentyFourth.rows[id], id);
    assert.deepEqual(actionReading, ["L1", "L2"].includes(id) ? { value: "anyWrongValue", decision: "m4AnyWrongAction" } : undefined, id);
  }
  assert.ok(MEMORY_MODEL_CRITERIA.ownerDecisions.m4AnyWrongAction.decision);
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => delete c.ownerDecisions.m4AnyWrongAction)),
    /reads its action without an owner decision/,
  );
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[24].previousHash, record.amendments[24].hash, record.amendments[24].decision],
    [amendment.previousHash, memoryModelCriteriaHash(atTwentyFifth), "m4AnyWrongAction"],
  );
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
  verifyMemoryModelCriteria();
});

test("criteria_amendment_adds_gate_m4_1_rows_by_owner_decision", () => {
  // Plan 220.1 Task 7 (owner, 2026-12-07): gate M-4.1, rows N1-N10 and their arms, registered before any data.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[25];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 7, "owner-decision", "m41Harness", false],
  );
  const atTwentyFifth = edited(beforeTwentySixth);
  assert.equal(memoryModelCriteriaHash(atTwentyFifth), amendment.previousHash);
  // Nothing outside the amendment moved: every earlier row, gate, arm and decision is byte-equal.
  // (Compared with the file amendment 26 left: amendment 27 adds fixtures after it.)
  const atTwentySixth = edited(beforeTwentySeventh);
  const added = ["amendments", "rows", "gates", "arms", "ownerDecisions"];
  for (const key of Object.keys(atTwentyFifth).filter((key) => !added.includes(key)))
    assert.deepEqual(atTwentySixth[key], atTwentyFifth[key], key);
  // Rows read at the file amendment 29 started from (it restates only why L4 waits).
  const atTwentyEighth = edited(beforeTwentyNinth);
  for (const [id, row] of Object.entries(atTwentyFifth.rows)) assert.deepEqual(atTwentyEighth.rows[id], row, id);
  // Gate M-5 is read at the file amendment 37 started from.
  const { gates } = edited(beforeThirtySeventh);
  for (const [gate, entry] of Object.entries(atTwentyFifth.gates)) assert.deepEqual(gates[gate], entry, gate);
  for (const [arm, text] of Object.entries(atTwentyFifth.arms)) assert.equal(MEMORY_MODEL_CRITERIA.arms[arm], text, arm);
  for (const [name, decision] of Object.entries(atTwentyFifth.ownerDecisions))
    assert.deepEqual(MEMORY_MODEL_CRITERIA.ownerDecisions[name], decision, name);
  // Gate M-4.1 reads N1-N10 (and, from amendment 35, N11-N12) behind both prechecks, on its own owner-gate record and the
  // registered design.
  const gate = MEMORY_MODEL_CRITERIA.gates["M-4.1"];
  assert.deepEqual(gate.rows, [...M41_ROWS, "N11", "N12"]);
  assert.deepEqual(gate.prechecks, ["activation", "headroom"]);
  assert.equal(gate.record, "docs/_evidence/memory-bench/220.1/gates/owner-gate-m41.json");
  assert.ok(existsSync(new URL(gate.design, REPO)), gate.design);
  for (const id of [...M41_ROWS, "N11", "N12"]) {
    const row = MEMORY_MODEL_CRITERIA.rows[id];
    assert.equal(row.gate, "M-4.1", id);
    assert.ok(MEMORY_MODEL_ROW_IDS.includes(id), id);
    assert.ok(row.removalRule?.trim(), `${id} registers a removal rule`);
    for (const arm of [row.arms.candidate, ...(row.arms.vs ?? [])])
      assert.ok(
        Object.keys(MEMORY_MODEL_CRITERIA.arms).some((name) => name.split(" / ").includes(arm)),
        `${id} arm ${arm} is declared`,
      );
    // A comparison against RT (or its scoped control) reads only reached opportunities and needs both prechecks.
    if (row.tests.some((test) => test.kind === "gain"))
      assert.deepEqual([row.scope.conditionalOn, row.scope.prechecks], ["reach", ["activation", "headroom"]], id);
  }
  // Exemplar priming is left out (owner, V-1): no M-4.1 arm turns it on.
  for (const arm of M41_ARMS) assert.doesNotMatch(MEMORY_MODEL_CRITERIA.arms[arm], /exemplar priming on/, arm);
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41Harness.decision, /Claude Haiku 5\.5/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.rows.N4.gate = "M-4"))), /names gate M-4, which does not list it/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.rows.N10)), /rows must be exactly/);
  // The chain: the record logs amendment 26 at the file amendment 27 started from.
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[25].previousHash, record.amendments[25].hash, record.amendments[25].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeTwentySeventh)), "m41Harness"],
  );
  assert.equal(record.amendments.length, MEMORY_MODEL_CRITERIA.amendments.length);
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
  verifyMemoryModelCriteria();
});

test("criteria_amendment_pins_gate_m4_1_fixtures", () => {
  // Plan 220.1 Task 8: the families' partition file and the seeded-store index, hashed before any gate M-4.1 run.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[26];
  assert.deepEqual([amendment.plan, amendment.task, amendment.changesThresholds], ["220.1", 8, false]);
  const atTwentySixth = edited(beforeTwentySeventh);
  assert.equal(memoryModelCriteriaHash(atTwentySixth), amendment.previousHash);
  // Only fixtures.index grew: every other key, and every earlier fixture entry, is byte-equal (read at the file
  // amendment 28 started from).
  const atTwentySeventh = edited(beforeTwentyEighth);
  for (const key of Object.keys(atTwentySixth).filter((key) => !["amendments", "fixtures"].includes(key)))
    assert.deepEqual(atTwentySeventh[key], atTwentySixth[key], key);
  assert.deepEqual(
    atTwentySeventh.fixtures.index.filter((entry) => !M41_FIXTURES.includes(entry.id)),
    atTwentySixth.fixtures.index,
  );
  const pinned = MEMORY_MODEL_CRITERIA.fixtures.index.filter((entry) => M41_FIXTURES.includes(entry.id));
  assert.deepEqual(
    pinned.map((entry) => entry.hashOf),
    ["scripts/memory-bench/work-outcome-m41.json", "scripts/memory-bench/fixtures/memory-model/m41-store-index.json"],
  );
  for (const entry of pinned) assertMemoryModelFixture(entry.id);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[26].previousHash, record.amendments[26].hash, record.amendments[26].task],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeTwentyEighth)), 8],
  );
  assert.equal(record.amendments.length, MEMORY_MODEL_CRITERIA.amendments.length);
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
});

test("criteria_amendment_pins_all41_rules_budget", async () => {
  // Plan 220.1 Task 9.1 (owner, 2026-12-08): `+all-41`'s rules block pinned to 600 tokens (pilot finding F2), and the
  // acquisition and graduation fixtures re-pinned after the runner fix (F5). No row, gate, threshold or statistic moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[27];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", "9.1", "owner-decision", "m41PilotRedesign", false],
  );
  const atTwentySeventh = edited(beforeTwentyEighth);
  assert.equal(memoryModelCriteriaHash(atTwentySeventh), amendment.previousHash);
  // Read at the file amendment 29 started from.
  const atTwentyEighth = edited(beforeTwentyNinth);
  for (const key of Object.keys(atTwentySeventh).filter((key) => !["amendments", "arms", "fixtures", "ownerDecisions"].includes(key)))
    assert.deepEqual(atTwentyEighth[key], atTwentySeventh[key], key);
  for (const [arm, text] of Object.entries(atTwentySeventh.arms)) if (arm !== "+all-41") assert.equal(atTwentyEighth.arms[arm], text, arm);
  assert.match(atTwentyEighth.arms["+all-41"], /rules block capped at 600 tokens/);
  // The arm the runner builds says what the criteria say.
  const { M41_WORK_ARMS, M41_ALL_RULES_TOKENS } = await import("./work-outcome/memory-arms.mjs");
  assert.equal(M41_ALL_RULES_TOKENS, 600);
  assert.equal(M41_WORK_ARMS["+all-41"].ltm.delivery.priming.rules.maxTokens, 600);
  // Only m41-families' hash moved, and the generator reads its file again.
  for (const entry of atTwentySeventh.fixtures.index)
    if (entry.id !== "m41-families")
      assert.deepEqual(
        MEMORY_MODEL_CRITERIA.fixtures.index.find((other) => other.id === entry.id),
        entry,
        entry.id,
      );
  assertMemoryModelFixture("m41-families");
  const { readM41Partitions } = await import("./work-outcome/m41-families.mjs");
  readM41Partitions();
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41PilotRedesign.decision, /8 personas per family/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[27].previousHash, record.amendments[27].hash, record.amendments[27].task],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeTwentyNinth)), "9.1"],
  );
  assert.equal(record.amendments.length, MEMORY_MODEL_CRITERIA.amendments.length);
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
});

test("m4_frozen_record_keeps_its_hash", () => {
  // Gate M-4 closed on amendment 25's hash; amendment 26 leaves rows L1-L4 and gate M-4 as that record read them.
  const closed = repoJson("docs/_evidence/memory-bench/220/gates/owner-gate-m4.json");
  const M4_HASH = "08aa24656d183ea98958e1536ddac8cf63a1df1c246e3f847d70efa025f18a18";
  assert.equal(closed.status, "closed");
  assert.equal(closed.memoryModelCriteriaHash, M4_HASH);
  assert.equal(closedGateCriteriaHash(closed), M4_HASH);
  assert.equal(memoryModelCriteriaHash(edited(beforeTwentySixth)), M4_HASH);
  assert.notEqual(memoryModelCriteriaHash(), M4_HASH);
  assert.ok(memoryModelCriteriaHashes().includes(M4_HASH));
  const atM4 = edited(beforeTwentySixth);
  assert.deepEqual(MEMORY_MODEL_CRITERIA.gates["M-4"], atM4.gates["M-4"]);
  for (const id of ["L1", "L2", "L3"]) assert.deepEqual(MEMORY_MODEL_CRITERIA.rows[id], atM4.rows[id], id);
  // Amendment 29 only restates why L4 waits; L4 still reads missing, as the closed record read it.
  assert.deepEqual(edited(beforeTwentyNinth).rows.L4, atM4.rows.L4);
  // The M-4 evidence stays pinned to the closed hash.
  for (const file of ["manifest", "evidence", "verdicts"])
    assert.equal(repoJson(`docs/_evidence/memory-bench/memory-model/M-4/${file}.json`).memoryModelCriteriaHash, M4_HASH, file);
});

test("criteria_amendment_adopts_m41_external_suites", () => {
  // Plan 220.1 Task 10 (owner, 2026-12-08): general memory suites (AMA-Bench, FrontierMemory); MemoryArena chosen,
  // then dropped, so L4 stays missing explicitly. Nothing else moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[28];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 10, "owner-decision", "m41ExternalSuites", false],
  );
  const atTwentyEighth = edited(beforeTwentyNinth);
  // (Compared with the file amendment 29 left: amendment 30 adds a fixture after it.)
  const atTwentyNinth = edited(beforeThirtieth);
  assert.equal(memoryModelCriteriaHash(atTwentyEighth), amendment.previousHash);
  for (const key of Object.keys(atTwentyEighth).filter((key) => !["amendments", "rows", "ownerDecisions"].includes(key)))
    assert.deepEqual(atTwentyNinth[key], atTwentyEighth[key], key);
  for (const [id, row] of Object.entries(atTwentyEighth.rows))
    if (id !== "L4") assert.deepEqual(edited(beforeThirtyFifth).rows[id], row, id);
  const { awaitingSuite, ...scope } = MEMORY_MODEL_CRITERIA.rows.L4.scope;
  const { awaitingSuite: _before, ...scopeBefore } = atTwentyEighth.rows.L4.scope;
  assert.deepEqual(scope, scopeBefore);
  assert.match(awaitingSuite.for, /no suite: MemoryArena was adopted, then dropped/);
  assert.equal(awaitingSuite.decision, "m41ExternalSuites");
  assert.equal(memoryModelVerdict("L4", { tests: { qa: ci(5) } }).status, "missing");
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41ExternalSuites.decision, /FrontierMemory/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[28].previousHash, record.amendments[28].hash, record.amendments[28].task],
    [amendment.previousHash, memoryModelCriteriaHash(atTwentyNinth), 10],
  );
});

test("criteria_amendment_pins_frontiermemory", () => {
  // Plan 220.1 Task 11: the FrontierMemory pins join fixtures.index before any run reads them. Nothing else moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[29];
  assert.deepEqual([amendment.plan, amendment.task, amendment.changesThresholds, amendment.kind], ["220.1", 11, false, undefined]);
  const atTwentyNinth = edited(beforeThirtieth);
  assert.equal(memoryModelCriteriaHash(atTwentyNinth), amendment.previousHash);
  // (Compared with the file amendment 30 left: amendment 31 adds an owner decision after it.)
  const atThirtieth = edited(beforeThirtyFirst);
  for (const key of Object.keys(atTwentyNinth).filter((key) => !["amendments", "fixtures"].includes(key)))
    assert.deepEqual(atThirtieth[key], atTwentyNinth[key], key);
  const added = MEMORY_MODEL_CRITERIA.fixtures.index.filter(
    (entry) => !atTwentyNinth.fixtures.index.some((before) => before.id === entry.id),
  );
  assert.deepEqual(
    added.map((entry) => entry.id),
    ["frontiermemory"],
  );
  for (const entry of atTwentyNinth.fixtures.index)
    assert.deepEqual(
      MEMORY_MODEL_CRITERIA.fixtures.index.find((now) => now.id === entry.id),
      entry,
      entry.id,
    );
  // The fixture hashes the committed pin manifest, whose pins are fetch.mjs's (frontiermemory.test.mjs checks that).
  assert.equal(assertMemoryModelFixture("frontiermemory"), added[0].hash);
  const manifest = repoJson(added[0].hashOf);
  assert.deepEqual(
    [manifest.pin.code.commit, manifest.pin.tasks.dataset, manifest.pin.corpus.digest],
    [added[0].codeRevision, added[0].tasksDataset, added[0].sha256sums],
  );
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[29].previousHash, record.amendments[29].hash, record.amendments[29].task],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtyFirst)), 11],
  );
});

test("criteria_amendment_records_m41_external_leg", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-10): the external suites answer on Savant in place of Haiku. Only the decision is
  // added: no row, gate, arm or fixture moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[32];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41ExternalLeg", false],
  );
  const atThirtySecond = edited(beforeThirtyThird);
  assert.equal(memoryModelCriteriaHash(atThirtySecond), amendment.previousHash);
  for (const key of Object.keys(atThirtySecond).filter((key) => !["amendments", "ownerDecisions"].includes(key)))
    assert.deepEqual(edited(beforeThirtyFifth)[key], atThirtySecond[key], key);
  assert.deepEqual(
    Object.keys(edited(beforeThirtyFourth).ownerDecisions).filter((key) => !(key in atThirtySecond.ownerDecisions)),
    ["m41ExternalLeg"],
  );
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41ExternalLeg.decision, /opencode-go\/subq-savant-1\.4-free/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[32].previousHash, record.amendments[32].hash, record.amendments[32].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtyFourth)), "m41ExternalLeg"],
  );
});

test("criteria_amendment_records_m41_frontiermemory_measure", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-11): FrontierMemory pairs on the verifier's published partial credit, else its
  // reward, pass rate beside it. Only the decision is added: no row, gate, arm or fixture moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[33];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41FrontierMemoryMeasure", false],
  );
  const atThirtyThird = edited(beforeThirtyFourth);
  assert.equal(memoryModelCriteriaHash(atThirtyThird), amendment.previousHash);
  for (const key of Object.keys(atThirtyThird).filter((key) => !["amendments", "ownerDecisions"].includes(key)))
    assert.deepEqual(edited(beforeThirtyFifth)[key], atThirtyThird[key], key);
  assert.deepEqual(
    Object.keys(edited(beforeThirtyFifth).ownerDecisions).filter((key) => !(key in atThirtyThird.ownerDecisions)),
    ["m41FrontierMemoryMeasure"],
  );
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41FrontierMemoryMeasure.decision, /partial_credit/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[33].previousHash, record.amendments[33].hash, record.amendments[33].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtyFifth)), "m41FrontierMemoryMeasure"],
  );
});

test("criteria_amendment_records_m41_single_mechanism_arms", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-13): one mechanism per arm. N1-N3 and N6 read +triggers, N7 reads +lessons over
  // +procedural, N11 (+capture) and N12 (+procedural on acquisition) copy their old rows' metric, tests and thresholds.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[34];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41SingleMechanismArms", false],
  );
  const atThirtyFourth = edited(beforeThirtyFifth);
  assert.equal(memoryModelCriteriaHash(atThirtyFourth), amendment.previousHash);
  const rows = MEMORY_MODEL_CRITERIA.rows;
  assert.deepEqual(
    ["N1", "N2", "N3", "N6", "N7", "N11", "N12"].map((id) => [id, rows[id].arms.candidate, rows[id].arms.vs ?? []]),
    [
      ["N1", "+triggers", ["RT"]],
      ["N2", "+triggers", ["+triggers-nosens"]],
      ["N3", "+triggers", []],
      ["N6", "+triggers", ["RT"]],
      ["N7", "+lessons", ["+procedural"]],
      ["N11", "+capture", ["RT"]],
      ["N12", "+procedural", ["RT"]],
    ],
  );
  // The new rows read their old rows' tests: kinds and thresholds unchanged.
  assert.deepEqual(rows.N11.tests, atThirtyFourth.rows.N1.tests);
  assert.deepEqual(rows.N12.tests, atThirtyFourth.rows.N6.tests);
  for (const id of ["N4", "N5", "N8", "N9", "N10"]) assert.deepEqual(rows[id], atThirtyFourth.rows[id], id);
  assert.deepEqual(MEMORY_MODEL_CRITERIA.gates["M-4.1"].rows.slice(-2), ["N11", "N12"]);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[34].previousHash, record.amendments[34].hash, record.amendments[34].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtySixth)), "m41SingleMechanismArms"],
  );
});

test("criteria_amendment_records_m41_persona_paired_sensitization", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-16): N2 pairs persona means; run 1 had 1 session pair. Only N2's pairing moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[35];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41PersonaPairedSensitization", false],
  );
  const atThirtyFifth = edited(beforeThirtySixth);
  assert.equal(memoryModelCriteriaHash(atThirtyFifth), amendment.previousHash);
  assert.equal(MEMORY_MODEL_CRITERIA.rows.N2.tests[0].pairBy, "persona");
  const { pairBy, ...rest } = MEMORY_MODEL_CRITERIA.rows.N2.tests[0];
  assert.deepEqual(rest, atThirtyFifth.rows.N2.tests[0]);
  const atThirtySixth = edited(beforeThirtySeventh);
  for (const id of Object.keys(atThirtySixth.rows)) if (id !== "N2") assert.deepEqual(atThirtySixth.rows[id], atThirtyFifth.rows[id], id);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[35].previousHash, record.amendments[35].hash, record.amendments[35].decision],
    [amendment.previousHash, memoryModelCriteriaHash(atThirtySixth), "m41PersonaPairedSensitization"],
  );
});

test("criteria_amendment_records_m41_second_leg", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-09): Savant answers the second leg in place of DeepSeek, which stays the panel's
  // third judge. Only the decision is added: no row, gate, arm or fixture moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[31];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41SecondLeg", false],
  );
  const atThirtyFirst = edited(beforeThirtySecond);
  assert.equal(memoryModelCriteriaHash(atThirtyFirst), amendment.previousHash);
  for (const key of Object.keys(atThirtyFirst).filter((key) => !["amendments", "ownerDecisions"].includes(key)))
    assert.deepEqual(edited(beforeThirtyFifth)[key], atThirtyFirst[key], key);
  assert.deepEqual(
    Object.keys(edited(beforeThirtyThird).ownerDecisions).filter((key) => !(key in atThirtyFirst.ownerDecisions)),
    ["m41SecondLeg"],
  );
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41SecondLeg.decision, /opencode-go\/subq-savant-1\.4-free/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[31].previousHash, record.amendments[31].hash, record.amendments[31].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtyThird)), "m41SecondLeg"],
  );
});

test("criteria_amendment_records_m41_gate_models", () => {
  // Plan 220.1 Task 12 (owner, 2026-12-09): terra out; DeepSeek v4.1 flash and Claude Haiku 5.5 answer, the panel is
  // Haiku, Ergo and DeepSeek, the gate sizes are Task 9.1's. Only the decision is added: no row, gate, arm or fixture moves.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[30];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["220.1", 12, "owner-decision", "m41GateModels", false],
  );
  const atThirtieth = edited(beforeThirtyFirst);
  assert.equal(memoryModelCriteriaHash(atThirtieth), amendment.previousHash);
  for (const key of Object.keys(atThirtieth).filter((key) => !["amendments", "ownerDecisions"].includes(key)))
    assert.deepEqual(edited(beforeThirtyFifth)[key], atThirtieth[key], key);
  assert.deepEqual(
    Object.keys(edited(beforeThirtySecond).ownerDecisions).filter((key) => !(key in atThirtieth.ownerDecisions)),
    ["m41GateModels"],
  );
  assert.match(MEMORY_MODEL_CRITERIA.ownerDecisions.m41GateModels.decision, /opencode-go\/deepseek-v4\.1-flash/);
  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[30].previousHash, record.amendments[30].hash, record.amendments[30].decision],
    [amendment.previousHash, memoryModelCriteriaHash(edited(beforeThirtySecond)), "m41GateModels"],
  );
  assert.equal(record.amendments.length, MEMORY_MODEL_CRITERIA.amendments.length);
  assert.equal(record.memoryModelCriteriaHash, memoryModelCriteriaHash());
  // Gate M-4.1 ran on amendment 36's file; amendment 37 changes none of its rows.
  assert.equal(
    repoJson("docs/_evidence/memory-bench/220.1/gates/owner-gate-m41.json").memoryModelCriteriaHash,
    memoryModelCriteriaHash(edited(beforeThirtySeventh)),
  );
});

test("criteria_amendment_37_asks_sleep_to_shrink_the_store", async () => {
  // Plan 223.1 Task 7 (owner, 2026-12-26): Z3 asks for saved bytes, Z5 for identical answers; Z1 and Z2 are reported only.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[36];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds],
    ["223.1", 7, "owner-decision", "sleepShrinksStore", true],
  );
  const before = edited(beforeThirtySeventh);
  assert.equal(memoryModelCriteriaHash(before), amendment.previousHash);
  const after = edited(beforeThirtyEighth);
  const { rows, gates } = after;
  // Exactly the rows the amendment names changed, and nothing outside rows, gate M-5 and the decision.
  const changed = Object.keys(rows).filter((id) => JSON.stringify(rows[id]) !== JSON.stringify(before.rows[id]));
  assert.deepEqual(changed, amendment.changedRows);
  for (const key of Object.keys(before).filter((key) => !["amendments", "ownerDecisions", "rows", "gates"].includes(key)))
    assert.deepEqual(after[key], before[key], key);
  for (const gate of Object.keys(before.gates).filter((gate) => gate !== "M-5")) assert.deepEqual(gates[gate], before.gates[gate], gate);
  assert.deepEqual(rows.Z3.tests[0], before.rows.Z3.tests[0]);
  assert.deepEqual(
    rows.Z3.tests.slice(1).map(({ family, kind, value }) => [family, kind, value]),
    [
      ["recurring", "atLeast", 10],
      ["w", "atLeast", 10],
      ["scale", "atLeast", 0],
    ],
  );
  // A size measured another way (file bytes, or stores in different layouts) is no reading.
  const sizes = (measure) =>
    Object.fromEntries(
      rows.Z3.tests.map((test) => [test.id, test.measure ? { value: 30, measure } : { models: [{ ciLow: 0, ciHigh: 0 }] }]),
    );
  assert.equal(memoryModelVerdict("Z3", { tests: sizes("used-bytes-same-layout") }).status, "pass");
  assert.equal(memoryModelVerdict("Z3", { tests: sizes(undefined) }).status, "missing");

  // Z1 and Z2 keep their readings and do not decide the gate; Z3 and Z5 do.
  const z = (differing) => ({
    Z3: { tests: sizes("used-bytes-same-layout") },
    Z4: { tests: { calls: { value: 1, budget: 2 }, tokens: { value: 1, budget: 2 } } },
    Z5: { tests: { answers: { value: differing, compared: 9 }, records: { value: 0, compared: 9 } } },
  });
  const pin = { ...memoryModelManifestPin(), gate: "M-5", partition: "dev" };
  const verdict = memoryModelGateVerdict("M-5", { ...pin, rows: z(0) });
  assert.equal(verdict.status, "pass");
  for (const id of ["Z1", "Z2"]) {
    const row = verdict.rows.find((row) => row.row === id);
    assert.deepEqual([row.status, row.required], ["missing", false], id);
  }
  assert.equal(memoryModelGateVerdict("M-5", { ...pin, rows: z(1) }).status, "miss");
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => delete c.rows.Z1.requiredDecision)),
    /not required without an owner decision/,
  );

  // The closed gate is still read by the rows it ran on: its verdict is the recorded one, Z3's miss included.
  const closed = await memoryModelReport({ gate: "M-5" });
  assert.deepEqual(closed, repoJson("docs/_evidence/memory-bench/memory-model/M-5/verdicts.json"));
  assert.equal(closed.rows.find((row) => row.row === "Z3").status, "miss");
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => (c.gates["M-5"].asRun.criteriaHash = "0".repeat(64)))),
    /criteria hash no amendment replaced/,
  );

  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[36].previousHash, record.amendments[36].hash, record.amendments[36].decision],
    [amendment.previousHash, memoryModelCriteriaHash(after), "sleepShrinksStore"],
  );
});

test("criteria_amendment_38_blocks_gate_a_on_a_z1_drop", async () => {
  // Plan 223.1 Task 7 (owner, 2026-12-26): at gate A a drop in Z1 blocks again; a gain is not required.
  const amendment = MEMORY_MODEL_CRITERIA.amendments[37];
  assert.deepEqual(
    [amendment.plan, amendment.task, amendment.kind, amendment.decision, amendment.changesThresholds, amendment.changedRows],
    ["223.1", 7, "owner-decision", "sleepNoDropAtGateA", true, ["Z1"]],
  );
  const before = edited(beforeThirtyEighth);
  assert.equal(memoryModelCriteriaHash(before), amendment.previousHash);
  // Only gate A's reading of Z1, the test kind and the decision are new: every row, gate M-5 included, is byte-equal.
  for (const key of Object.keys(before).filter((key) => !["amendments", "ownerDecisions", "testKinds", "gates"].includes(key)))
    assert.deepEqual(MEMORY_MODEL_CRITERIA[key], before[key], key);
  const { readings, ...gateA } = MEMORY_MODEL_CRITERIA.gates.A;
  assert.deepEqual({ ...MEMORY_MODEL_CRITERIA.gates, A: gateA }, before.gates);
  // The same comparator and metrics as the row; only the need for a gain is gone.
  assert.deepEqual(Object.keys(readings), ["Z1"]);
  assert.deepEqual(readings.Z1.tests, [{ ...MEMORY_MODEL_CRITERIA.rows.Z1.tests[0], kind: "noneRegress" }]);

  // Gate A with every other row passing, so Z1 decides. `adopted`: multi-session QA's suite exists.
  const metrics = (over = {}) => {
    const flat = { models: [{ ciLow: -2, ciHigh: 1 }] };
    const all = { W1: flat, W2: flat, W3: flat, W4: flat, "multi-session-qa": flat, ...over };
    return Object.fromEntries(Object.entries(all).filter(([, metric]) => metric));
  };
  const onlyZ1 = (c) => {
    c.gates.A.rows = ["Z1"];
  };
  const adopted = edited((c) => {
    onlyZ1(c);
    delete c.rows.Z1.scope.awaitingSuite;
  });
  const gateAStatus = (evidence, value = adopted) => {
    const expected = memoryModelCriteriaHash(value);
    const pin = memoryModelManifestPin({ gate: "A" });
    pin.memoryModelCriteriaHash = expected;
    pin.criteriaPins["memory-model-criteria.json"] = expected;
    const verdict = memoryModelGateVerdict("A", { ...pin, gate: "A", partition: "heldout-a", rows: { Z1: evidence } }, { value, expected });
    assert.equal(verdict.rows[0].required, undefined);
    assert.equal(verdict.rows[0].status, verdict.status);
    return verdict.status;
  };
  const z1 = (over) => ({ tests: { "cross-session": { metrics: metrics(over) } }, coverage: { "multi-session-qa": 0.9 } });
  const drop = { models: [{ ciLow: -9, ciHigh: -3 }] };
  // No difference, measured closely enough, passes without a gain; the row's own test would not.
  assert.equal(gateAStatus(z1()), "pass");
  assert.equal(memoryModelVerdict("Z1", z1(), adopted).status, "miss");
  // A drop on any metric or answer model blocks, a gain elsewhere or a missing metric notwithstanding.
  assert.equal(gateAStatus(z1({ W2: drop })), "miss");
  assert.equal(gateAStatus(z1({ W2: { models: [{ ciLow: 0, ciHigh: 1 }, drop.models[0]] } })), "miss");
  assert.equal(gateAStatus(z1({ W1: { models: [{ ciLow: 5, ciHigh: 9 }] }, RF: drop })), "miss");
  assert.equal(gateAStatus(z1({ W2: drop, W3: null })), "miss");
  // An interval too wide to exclude a loss beyond the margin is a miss, as in every non-inferiority row.
  assert.equal(gateAStatus(z1({ W4: { models: [{ ciLow: -40, ciHigh: 40 }] } })), "miss");
  // Missing evidence never passes: no evidence, one metric, a cross-route pair, no coverage, or a suite not adopted.
  assert.equal(gateAStatus(undefined), "missing");
  assert.equal(gateAStatus(z1({ W3: null })), "missing");
  assert.equal(gateAStatus(z1({ W3: { crossRoute: true, models: [{ ciLow: 1, ciHigh: 2 }] } })), "missing");
  assert.equal(gateAStatus({ tests: z1().tests }), "missing");
  assert.equal(gateAStatus({ tests: { "cross-session": { metrics: {} } }, coverage: { "multi-session-qa": 0.9 } }), "missing");
  assert.equal(gateAStatus(z1({ W3: { models: [] } })), "missing");
  // An answer model measured on the other metrics and not on one leaves the row missing.
  const on = (...models) => ({ models: models.map((model) => ({ model, ciLow: -1, ciHigh: 1 })) });
  const both = Object.fromEntries(["W1", "W2", "W3", "W4", "multi-session-qa"].map((name) => [name, on("a", "b")]));
  assert.equal(gateAStatus(z1(both)), "pass");
  assert.equal(gateAStatus(z1({ ...both, W4: on("a") })), "missing");
  assert.equal(gateAStatus(z1({ ...both, W4: on("a"), W2: drop })), "miss");
  assert.equal(gateAStatus(z1(), edited(onlyZ1)), "missing");
  assert.equal(gateAStatus(z1({ W2: drop }), edited(onlyZ1)), "miss");

  // A gate's own reading needs an owner decision, a row the gate lists and a well-formed test.
  assert.throws(
    () => verifyMemoryModelCriteria(edited((c) => delete c.gates.A.readings.Z1.decision)),
    /its own way without an owner decision/,
  );
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => (c.gates.A.readings.Z2 = c.gates.A.readings.Z1))), /does not list/);
  assert.throws(() => verifyMemoryModelCriteria(edited((c) => delete c.gates.A.readings.Z1.tests[0].metrics)), /names no metrics/);

  // Gate M-5 does not move: reported only on the current rows, and the closed run reads its recorded verdict.
  const pin = { ...memoryModelManifestPin(), gate: "M-5", partition: "dev" };
  const m5 = memoryModelGateVerdict("M-5", { ...pin, rows: { Z1: z1({ W2: drop }) } });
  assert.deepEqual([m5.rows[0].row, m5.rows[0].required, m5.rows[1].row, m5.rows[1].required], ["Z1", false, "Z2", false]);
  assert.equal(m5.status, "missing");
  assert.deepEqual(await memoryModelReport({ gate: "M-5" }), repoJson("docs/_evidence/memory-bench/memory-model/M-5/verdicts.json"));

  const record = repoJson(RECORD);
  assert.deepEqual(
    [record.amendments[37].previousHash, record.amendments[37].hash, record.amendments[37].decision],
    [amendment.previousHash, memoryModelCriteriaHash(), "sleepNoDropAtGateA"],
  );
  assert.equal(repoJson("docs/_evidence/memory-bench/memory-model/baselines.json").memoryModelCriteriaHash, memoryModelCriteriaHash());
});
