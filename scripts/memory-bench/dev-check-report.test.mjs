import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAmaDraw, partitionEpisodeIds } from "./ama-bench/run.mjs";
import { freezeBlockers } from "./audit/readiness.mjs";
import { ADEV_LONG_SESSIONS, adevJobId, adevJobs } from "./dev-check.mjs";
import { ADEV_FIRST_LEG, isCoreJob, legModels } from "./dev-check-legs.mjs";
import { applyQaFloor, buildAdevReport } from "./dev-check-report.mjs";

/** Task 0.5's recorded full-r personas stand in for every work-outcome arm: a known, complete 70-persona run. */
const RUNS = "docs/_evidence/memory-bench/223/deferred-mt/runs";
const recorded = (() => {
  const files = readdirSync(RUNS).filter((name) => /^run-.*work-outcome\.full-r-\d+\.json$/.test(name));
  return files.map((name) => JSON.parse(readFileSync(join(RUNS, name), "utf8"))).find((report) => report.status === "completed");
})();
const ADEV_MODELS = legModels(ADEV_FIRST_LEG);
const manifest = {
  leg: ADEV_FIRST_LEG,
  productHash: "p".repeat(64),
  frozenProductHash: "f".repeat(64),
  manifestHash: "m".repeat(64),
  tree: { commit: "c".repeat(40) },
  design: { sha256: "d" },
  models: ADEV_MODELS,
  cashCapUsd: 45,
  sleepEverySessions: 3,
};
const locomoIds = Object.values(JSON.parse(readFileSync("scripts/memory-bench/robustness-locomo.json", "utf8")).abilities.dev).flat();
const [provider, model] = ADEV_MODELS.answer.split("/");
const head = { status: "completed", productHash: manifest.productHash, partition: "dev", models: { ...ADEV_MODELS } };

/** `edit(row)` changes the arm's scored sessions. */
function work(arm, edit = () => {}) {
  const run = structuredClone(recorded);
  const rows = Object.values(run.report.rows)[0];
  rows.forEach(edit);
  const claims = { sampled: 40, judged: 40, supportedShare: 0.97 };
  return {
    ...run,
    ...head,
    arm,
    jobId: adevJobId("work-outcome", arm),
    report: {
      ...run.report,
      rows: { [arm]: rows },
      personas: run.report.personas.map((row) => ({ ...row, arm, storeBytes: arm === "agent-sleep" ? 80_000 : 95_000 })),
      w5: arm === "agent-sleep" ? { [arm]: { sampled: 0, supportedShare: null } } : {},
      rehearsalClaims: arm === "agent-sleep" ? { [arm]: claims } : {},
    },
  };
}
const locomo = (correct, config = "full-r") => ({
  suite: "locomo",
  config,
  status: "completed",
  productHash: manifest.productHash,
  subset: "dev",
  provider,
  model,
  results: locomoIds.map((id, index) => ({
    id,
    cluster: `locomo-${id.split(":")[0]}`,
    outcome: "scored",
    correct: correct(index),
    evidenceAllRequired: index % 4 !== 0,
  })),
});
let episodes;
const ama = (score = () => 1, arm = "agent") => ({
  ...head,
  arm,
  jobId: adevJobId("ama-bench", arm),
  episodes: episodes.map((episode_id) => ({
    episode_id,
    questions: Array.from({ length: 12 }, (_, i) => ({
      question_uuid: `${episode_id}-${i}`,
      type: "A",
      score: score(i),
      recall: { goldTerms: 2, goldTermsRecalled: i % 2 ? 2 : 1 },
    })),
  })),
});
const long = (session, arm, pass) => ({
  ...head,
  jobId: adevJobId(`long.${session}`, arm),
  session,
  arm,
  checks: Array.from({ length: 20 }, (_, i) => ({
    session,
    task: 60 + i,
    check: `c${i}`,
    class: "D1",
    bucket: "after",
    pass: pass(i),
    job: "x",
  })),
  tasks: Array.from({ length: 20 }, (_, i) => ({ session, task: 60 + i, rederivations: 0, toolCalls: 1 })),
  instrumentation: { summary: { firstOverflowTask: 20 } },
});
const lifecycle = {
  ...head,
  arm: "full-r",
  jobId: adevJobId("lifecycle", "full-r"),
  summary: { verifiedShare: 0.3, semanticWrites: 100 },
};
/** A finished gate; `over` replaces reports by job id, `null` removes one. */
function reports(over = {}) {
  const all = {
    [adevJobId("work-outcome", "P")]: work("P"),
    [adevJobId("work-outcome", "agent")]: work("agent"),
    [adevJobId("work-outcome", "agent-sleep")]: work("agent-sleep"),
    [adevJobId("locomo", "P")]: locomo((i) => i % 3 !== 0, "fabric-x-tools"),
    [adevJobId("locomo", "full-r")]: locomo((i) => i % 3 !== 0),
    [adevJobId("ama-bench", "P")]: ama(undefined, "P"),
    [adevJobId("ama-bench", "agent")]: ama(),
    [adevJobId("lifecycle", "full-r")]: lifecycle,
    ...Object.fromEntries(
      ADEV_LONG_SESSIONS.flatMap((session) => [
        [adevJobId(`long.${session}`, "STM-only"), long(session, "STM-only", () => true)],
        [adevJobId(`long.${session}`, "memory-off-llm"), long(session, "memory-off-llm", (i) => i % 2 === 0)],
      ]),
    ),
    ...over,
  };
  return new Map(Object.entries(all).filter(([, report]) => report));
}
const build = (over, rest = {}) => buildAdevReport({ manifest, reports: reports(over), ...rest });
beforeAll(async () => {
  episodes = partitionEpisodeIds((await loadAmaDraw()).draw, "dev");
});

describe("the three-way verdict", () => {
  test("equal_arms_pass_only_when_every_block_is_there", async () => {
    const report = await build();
    expect(report.reasons).toEqual([]);
    expect([report.status, report.outcome, report.verdict]).toEqual(["complete", "pass", "pass"]);
    expect(report.decision.rows.map((row) => row.row)).toEqual(["W1", "W2", "W3", "W4", "W6", "LoCoMo", "AMA-Bench"]);
    expect(report.sleepAlone.rows).toHaveLength(5);
    expect(report.decision.marginPoints).toBe(2);
    expect(report.decision.rows.filter((row) => row.row !== "W4").every((row) => row.nonInferiorRegistered === true)).toBe(true);
  }, 60_000);
  test("partial_data_never_passes", async () => {
    for (const job of adevJobs()) {
      const gone = await build({ [job.id]: null });
      expect([job.id, gone.verdict, gone.missing]).toEqual([job.id, "incomplete", [{ job: job.id, block: job.block, why: "not-run" }]]);
      const whole = reports().get(job.id);
      const failed = await build({ [job.id]: { ...whole, status: "failed" } });
      expect([job.id, failed.verdict, failed.missing[0].why]).toEqual([job.id, "incomplete", "failed"]);
      // Amendment 1: the cash may leave a job unread that the verdict does not need, and no other.
      const cut = await build({ [job.id]: { ...whole, status: "failed" } }, { stopped: { [job.id]: "cap" } });
      const { why } = [...cut.missing, ...cut.notRead][0];
      expect([job.id, cut.verdict, why]).toEqual([
        job.id,
        ...(isCoreJob(job) ? ["incomplete", "stopped-by-cash-cap"] : ["pass", "cash-ceiling"]),
      ]);
    }
    const old = await build({ [adevJobId("lifecycle", "full-r")]: { ...lifecycle, productHash: "x" } });
    expect([old.verdict, old.missing[0].why]).toEqual(["incomplete", "another-product"]);
  }, 200_000);
  test("a_gate_whose_cash_ends_after_the_decision_jobs_still_decides", async () => {
    const extra = adevJobs().filter((job) => !isCoreJob(job));
    const none = Object.fromEntries(extra.map((job) => [job.id, null]));
    const stopped = Object.fromEntries(extra.map((job) => [job.id, "ceiling"]));
    const report = await build(none, { stopped });
    expect([report.verdict, report.status, report.missing, report.notRead.length]).toEqual(["pass", "complete", [], 8]);
    expect([report.sleepAlone, report.sessionBenchLong, report.leg]).toEqual([null, null, ADEV_FIRST_LEG]);
    expect(report.limitations.join()).toContain("8 job(s) outside the verdict unread");
    // One arm of a session missing: that session is not read, the others are.
    const [one] = ADEV_LONG_SESSIONS;
    const id = adevJobId(`long.${one}`, "STM-only");
    expect((await build({ [id]: null }, { stopped: { [id]: "ceiling" } })).sessionBenchLong.sessions).toBe(2);
    // Not run for another reason than cash is still a gap.
    expect((await build(none)).verdict).toBe("incomplete");
  });
  test("a_lost_question_persona_or_foreign_route_is_no_pass", async () => {
    const short = locomo(() => true);
    short.results.pop();
    const lost = await build({ [adevJobId("locomo", "full-r")]: short });
    expect(lost.verdict).toBe("incomplete");
    expect(lost.reasons.join()).toContain("LoCoMo");
    const episode = ama();
    episode.episodes[0].questions.pop();
    expect((await build({ [adevJobId("ama-bench", "agent")]: episode })).verdict).toBe("incomplete");
    const foreign = ama();
    foreign.models = { ...foreign.models, answer: "x/y" };
    expect((await build({ [adevJobId("ama-bench", "agent")]: foreign })).verdict).toBe("incomplete");
  });
  test("dead_arms_are_equal_and_still_no_pass", async () => {
    const dead = (arm) => work(arm, (row) => void (row.W6 !== null && (row.W6 = 0)));
    const work0 = await build(Object.fromEntries(["P", "agent", "agent-sleep"].map((arm) => [adevJobId("work-outcome", arm), dead(arm)])));
    expect([work0.decision.outcome, work0.verdict]).toEqual(["pass", "incomplete"]);
    expect(work0.reasons.join()).toContain("agent-sleep: no session succeeded");
    const none = (config) => locomo(() => false, config);
    const wrong = await build({ [adevJobId("locomo", "P")]: none("fabric-x-tools"), [adevJobId("locomo", "full-r")]: none("full-r") });
    expect([wrong.verdict, wrong.missing]).toEqual(["incomplete", []]);
    const quiet = `${adevJobId("work-outcome", "agent-sleep")}: zero memory activity: Sleep never ran`;
    expect((await build({}, { warnings: [quiet] })).verdict).toBe("incomplete");
    expect((await build({}, { warnings: [`${adevJobId("locomo", "P")}: cost $0.26 is over 1.5 times the expected $0.15`] })).verdict).toBe(
      "pass",
    );
  });
  test("swapped_arms_are_no_report_and_no_verdict", async () => {
    // A clear loss, filed under the other arm's name, would read as a gain; a gain as harm.
    const worse = work("agent-sleep", (row) => void (row.W2 !== null && (row.W2 = 0)));
    for (const [block, a, b, first, second] of [
      ["work-outcome", "P", "agent-sleep", work("P"), worse],
      ["locomo", "P", "full-r", locomo(() => true, "fabric-x-tools"), locomo((i) => i > 40)],
      ["ama-bench", "P", "agent", ama(undefined, "P"), ama((i) => Number(i > 6))],
    ]) {
      const ids = [adevJobId(block, a), adevJobId(block, b)];
      const straight = await build({ [ids[0]]: first, [ids[1]]: second });
      const crossed = await build({ [ids[0]]: second, [ids[1]]: first });
      expect([block, straight.verdict]).toEqual([block, "harm"]);
      expect([block, crossed.verdict, crossed.missing.map((row) => row.why)]).toEqual([
        block,
        "incomplete",
        ["another-arm", "another-arm"],
      ]);
    }
    const [one, two] = ADEV_LONG_SESSIONS;
    const other = await build({ [adevJobId(`long.${one}`, "STM-only")]: long(two, "STM-only", () => true) });
    expect(other.missing.map((row) => row.why)).toEqual(["another-arm"]);
  });
  test("harm_is_read_first_even_if_another_block_is_missing", async () => {
    const id = adevJobId("work-outcome", "agent-sleep");
    const worse = work("agent-sleep", (row) => void (row.W2 !== null && (row.W2 = 0)));
    const harm = await build({ [id]: worse });
    expect([harm.verdict, harm.status]).toEqual(["harm", "complete"]);
    expect(harm.reasons).toContain("row-worse:W2");
    const partial = await build({ [id]: worse, [adevJobId("lifecycle", "full-r")]: null });
    expect([partial.verdict, partial.status]).toEqual(["harm", "incomplete"]);
  });
  test("a_qa_estimate_more_than_10_points_worse_blocks_a_pass", async () => {
    // Seven of sixty answers lost, one in each of seven conversations: -11.7 points, and not worse by the test.
    const right = locomo(() => true, "fabric-x-tools");
    const seen = new Set();
    const fewer = locomo(() => true);
    for (const row of fewer.results) if (seen.size < 5 && !seen.has(row.cluster) && seen.add(row.cluster)) row.correct = false;
    let extra = 2;
    for (const row of fewer.results) if (extra && row.correct && seen.has(row.cluster)) extra -= Number(!(row.correct = false));
    const report = await build({ [adevJobId("locomo", "P")]: right, [adevJobId("locomo", "full-r")]: fewer });
    const row = report.decision.rows.find((entry) => entry.row === "LoCoMo");
    expect(row.estimate).toBeCloseTo((-7 / 60) * 100, 6);
    expect(row.worse).toBe(false);
    expect([report.verdict, report.reasons]).toEqual(["not-decided", ["qa-floor:LoCoMo"]]);
  });
  test("the_floor_is_strict_and_only_blocks_a_pass", () => {
    const read = (outcome, estimate) =>
      applyQaFloor({
        outcome,
        reasons: [],
        rows: [
          { row: "AMA-Bench", estimate },
          { row: "W2", estimate: -30 },
        ],
      }).outcome;
    expect(read("pass", -10)).toBe("pass");
    expect(read("pass", -10.01)).toBe("not-decided");
    expect(read("harm", -50)).toBe("harm");
    expect(read("not-decided", -50)).toBe("not-decided");
  });
});

describe("what stands beside the verdict", () => {
  test("directions_claims_coverage_and_cost", async () => {
    const call = (arm, ref, usd) => ({ job: adevJobId("work-outcome", arm), ref, usd, input: 1000, output: 100 });
    const summary = [call("agent-sleep", ADEV_MODELS.answer, 3), call("agent-sleep", ADEV_MODELS.judges[1], 2)];
    const report = await build({}, { summary, spentUsd: 12 });
    expect(report.W5).toMatchObject({ status: "no-claims", threshold: 0.95, rehearsalClaims: { supportedShare: 0.97 } });
    const cost = report.costPerSuccess["agent-sleep"];
    expect([cost.usd, cost.judgesUsd, cost.tokens]).toEqual([3, 2, 1100]);
    expect(cost.usdPerSuccess).toBeCloseTo(3 / cost.successes, 5);
    expect(report.evidenceCoverage["AMA-Bench"].agent).toEqual({ questions: 144, allRequired: 72, share: 0.5 });
    expect(report.evidenceCoverage.LoCoMo["full-r"].share).toBe(0.75);
    const gates = report.gateDirections;
    expect(gates["M-3"].R1.task05).toMatchObject({ verifiedShare: 0.241, semanticWrites: 112 });
    expect(gates["M-5"].stores).toBe("smaller");
    expect(gates["1651acc7"].direction).toBe("reproduced");
    for (const gate of ["M-1", "M-T", "M-4", "M-4.1", "K-1", "1651acc7 (held-out)"])
      expect(gates.quoted[gate].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(gates.quoted["K-1"].reads).toBe("harmful");
    expect(report.limitations[0]).toContain("No QA row runs Sleep");
  });
  test("the_freeze_reads_the_verdict_and_the_frozen_hash", async () => {
    const pass = await build();
    const blockers = (aDev, frozenHash = manifest.frozenProductHash) =>
      freezeBlockers({ aDev, frozenHash }).filter((name) => name.startsWith("a-dev"));
    expect(blockers(pass)).toEqual([]);
    expect(blockers(pass, "other")).toEqual(["a-dev-report-of-another-product"]);
    expect(blockers(await build({ [adevJobId("locomo", "P")]: null }))).toEqual(["a-dev-report-not-accepted"]);
  });
});
