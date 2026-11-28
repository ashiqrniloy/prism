/**
 * Plan 218.5 Task 6: the long bench's verdict (`score.mjs` `longVerdict`) on synthetic units for every branch, and the
 * live runner's refusals (`live.mjs`). No call.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertLongGate,
  assertLongRowHoldsNoText,
  CARRIED_RULE,
  heldoutIds,
  heldoutPilotIds,
  liveArmHashes,
  longJobs,
  longRuleHash,
  pilotIds,
  SESSION_BENCH_LONG_HELDOUT_RULE,
  SESSION_BENCH_LONG_RULE,
  seedCarriedRows,
  writeGate,
} from "./live.mjs";
import { ANALYSIS_LONG, clusterInterval, longUnits, longVerdict, POOLED_CLASSES } from "./score.mjs";

const SESSIONS = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, "0")}`);
const FAST = { iterations: 2_000, seed: 7 };

/**
 * One arm's blind rows. `after(i)` / `before(i)` / `control(i)`: how many checks pass in session `i` (of 16 after, 8
 * before and 10 control). Classes follow the bench's 1 : 3 : 1 : 3 mix; every check is its own task.
 */
function armRows({ after = () => 8, before = () => 4, control = () => 10 }) {
  const checks = [];
  SESSIONS.forEach((session, i) => {
    let task = 0;
    const add = (cls, bucket, pass) =>
      checks.push({ session, task: ++task, check: `c${task}`, class: cls, ...(bucket ? { bucket } : {}), pass });
    const mix = (n) => Array.from({ length: n }, (_, k) => POOLED_CLASSES[[0, 1, 1, 1, 2, 3, 3, 3][k % 8]]);
    for (const [k, cls] of mix(8).entries()) add(cls, "before", k < before(i));
    for (const [k, cls] of mix(16).entries()) add(cls, "after", k < after(i));
    add("D2R", "after", true);
    for (let k = 0; k < 10; k++) add("C", undefined, k < control(i));
  });
  return longUnits({ checks }).units;
}

const base = () => armRows({});
const better = (extra = 6) => armRows({ after: () => 8 + extra });
const cost = (overrides = {}) => ({
  "memory-off-llm": 100,
  "STM-only": 100,
  "STM-only-protect": 100,
  mem0: 100,
  ...overrides,
});
const verdictOf = (units, costs = cost()) => longVerdict({ units, costPerPassedTask: costs }, FAST);
const allBase = (overrides = {}) => ({
  "memory-off-llm": base(),
  "STM-only": base(),
  "STM-only-protect": base(),
  mem0: base(),
  ...overrides,
});

describe("longVerdict", () => {
  test("protect_becomes_reference_only_on_gain", () => {
    expect(verdictOf(allBase({ "STM-only-protect": better() })).step1.reference).toBe("STM-only-protect");
    expect(verdictOf(allBase({ "STM-only-protect": better() })).step1.evictionDefault).toBe("protect-user");
    expect(verdictOf(allBase()).step1.reference).toBe("STM-only");
    // A gain on after with a control loss below -5 points keeps STM-only.
    const lossy = armRows({ after: () => 14, control: () => 7 });
    expect(verdictOf(allBase({ "STM-only-protect": lossy })).step1.reference).toBe("STM-only");
  });

  test("step 2 records the owner's WM drop (2026-11-27); no WM arm is read", () => {
    const v = verdictOf(allBase());
    expect(v.step2).toMatchObject({ reference: "STM-only", outcome: "drop", decidedBy: "owner", decidedAt: "2026-11-27" });
    expect(v.summary.wm).toBe("drop");
    expect(verdictOf(allBase({ "STM-only-protect": better() })).step2.reference).toBe("STM-only-protect");
  });

  test("holm_adjusts_over_the_two_baselines", () => {
    // One beaten baseline, one level: the smaller p reads 97.5%; it is rejected, so the other reads 95%.
    const weak = () => armRows({ after: () => 2 });
    const strong = verdictOf(allBase({ "memory-off-llm": weak() }));
    const level = (v, arm) => v.step3.baselines.find((row) => row.baseline === arm).level;
    expect(level(strong, "memory-off-llm")).toBe(0.975);
    expect(level(strong, "mem0")).toBe(0.95);
    expect(strong.step3.baselines.find((row) => row.baseline === "memory-off-llm").adjustedP).toBeLessThan(0.05);
    // Neither rejected: both read 97.5%.
    const none = verdictOf(allBase());
    expect(level(none, "memory-off-llm")).toBe(0.975);
    expect(level(none, "mem0")).toBe(0.975);
    // A 97.5% interval is at least as wide as the 95% one on the same differences.
    const rows = SESSIONS.map((cluster, i) => ({ cluster, value: (i % 3) - 1 }));
    const [l95, u95] = clusterInterval(rows, { level: 0.95, ...FAST });
    const [l975, u975] = clusterInterval(rows, { level: 0.975, ...FAST });
    expect(l975).toBeLessThanOrEqual(l95);
    expect(u975).toBeGreaterThanOrEqual(u95);
  });

  test("stm_at_length_finding_fires", () => {
    // memory-off-llm equal to STM after the overflow, worse before it: the P1 STM finding.
    const offLate = armRows({ before: () => 1 });
    const fired = verdictOf(allBase({ "memory-off-llm": offLate }));
    expect(fired.stmAtLength.finding?.finding).toBe("P1");
    expect(fired.summary.stmAtLengthFinding).toBe(true);
    // STM ahead in both buckets: no finding.
    const offBoth = armRows({ before: () => 1, after: () => 2 });
    expect(verdictOf(allBase({ "memory-off-llm": offBoth })).stmAtLength.finding).toBeNull();
  });

  test("an arm that did not run leaves the verdict incomplete", () => {
    const units = allBase();
    delete units["STM-only-protect"];
    expect(verdictOf(units).step1.status).not.toBe("compared");
    expect(verdictOf(units).step1.reference).toBe("STM-only");
  });

  test("step_3_reads_the_reference_against_each_baseline (owner, 2026-11-26)", () => {
    // STM-only ahead of both baselines on after: beats both.
    const weak = () => armRows({ after: () => 2 });
    const ahead = verdictOf(allBase({ "memory-off-llm": weak(), mem0: weak() }));
    expect(ahead.summary.baselines).toEqual({ "memory-off-llm": "beats", mem0: "beats" });
    expect(ahead.step3.baselines.every((row) => row.after.diff > 0)).toBe(true);
    // Level with mem0: not shown for mem0 only.
    expect(verdictOf(allBase({ "memory-off-llm": weak() })).summary.baselines).toEqual({ "memory-off-llm": "beats", mem0: "not-shown" });
    // A control loss below -5 points is no claim, whatever after says.
    const lossyRef = armRows({ control: () => 7 });
    expect(verdictOf(allBase({ "memory-off-llm": weak(), mem0: weak(), "STM-only": lossyRef })).summary.baselines.mem0).toBe("not-shown");
    // A baseline that did not run: incomplete.
    const units = allBase();
    delete units.mem0;
    expect(verdictOf(units).summary.baselines.mem0).toBe("incomplete");
  });

  test("the analysis covers every decision arm, every class and both buckets (G8)", () => {
    for (const metric of ["task", "C", "D2R", "before", "after", "after:D4"]) expect(ANALYSIS_LONG.metrics).toContain(metric);
    for (const arm of ["memory-off-llm", "mem0", "STM-only", "STM-only-protect"]) expect(ANALYSIS_LONG.comparisons.flat()).toContain(arm);
    // Analysis v4 (owner, 2026-11-27): no WM comparison.
    expect(ANALYSIS_LONG.version).toBe("session-bench-long-analysis-v4");
    expect(ANALYSIS_LONG.comparisons.flat().some((arm) => arm.includes("WM"))).toBe(false);
  });
});

describe("the pressure-relative after bucket (analysis v3, owner 2026-11-26)", () => {
  test("after scores a check only at or past its session's pressure task; before is unchanged", async () => {
    const { pressureTasksFrom } = await import("./score.mjs");
    expect(pressureTasksFrom({ a: { firstOverflowTask: 95 }, b: { firstOverflowTask: null }, c: {} })).toEqual({
      a: 105,
      b: null,
      c: null,
    });
    const row = (session, task, cls, bucket) => ({ session, task, check: `t${task}`, class: cls, bucket, pass: true });
    const checks = [
      row("a", 30, "D2", "before"),
      row("a", 104, "D2", "after"),
      row("a", 105, "D4", "after"),
      row("a", 140, "D2R", "after"),
      row("b", 30, "D2", "before"),
      row("b", 140, "D2", "after"),
    ];
    const { units } = longUnits({ checks }, { pressureTasks: { a: 105, b: null } });
    expect(units.after.map((unit) => unit.id)).toEqual(["a:t105"]);
    expect(units["after:D2"]).toEqual([]);
    expect(units.D2R.map((unit) => unit.id)).toEqual(["a:t140"]);
    expect(units.before.map((unit) => unit.id)).toEqual(["a:t30", "b:t30"]);
    // D2 as a class keeps every check; only the after metrics and D2R read the pressure.
    expect(units.D2.length).toBe(4);
    // Without pressure tasks (offline), after is the generator's bucket.
    expect(longUnits({ checks }).units.after.length).toBe(3);
  });
});

describe("live.mjs", () => {
  const rule = SESSION_BENCH_LONG_RULE;
  const approved = (overrides = {}) => ({
    sessionBenchLong: {
      ruleHash: longRuleHash(rule),
      rule: JSON.parse(JSON.stringify(rule)),
      approved: true,
      approvedBy: "owner",
      approvedAt: "2026-11-24",
      text: "yes",
      ...overrides,
    },
  });

  test("live_refuses_an_unapproved_rule_hash", () => {
    expect(assertLongGate(approved())).toBeTruthy();
    expect(() => assertLongGate({})).toThrow(/no sessionBenchLong/);
    expect(() => assertLongGate(approved({ approved: false }))).toThrow(/owner's word/);
    expect(() => assertLongGate(approved({ approvedAt: "" }))).toThrow(/owner's word/);
    expect(() => assertLongGate(approved({ ruleHash: "0".repeat(64) }))).toThrow(/differs/);
    expect(() => assertLongGate(approved({ rule: { ...rule, ceilingInputTokens: 1 } }))).toThrow(/differs/);
    expect(() => assertLongGate(approved(), { ...rule, concurrency: 7 })).toThrow(/differs/);
    // `--write-gate` writes the rule unapproved, and the live run refuses it until the owner's word.
    const dir = mkdtempSync(join(tmpdir(), "sbl-gate-"));
    const path = join(dir, "gate.json");
    writeFileSync(path, JSON.stringify({ design: { kept: true } }));
    writeGate(path);
    const gate = JSON.parse(readFileSync(path, "utf8"));
    expect(gate.design).toEqual({ kept: true });
    expect(gate.sessionBenchLong.ruleHash).toBe(longRuleHash(rule));
    expect(() => assertLongGate(gate)).toThrow(/owner's word/);
  });

  test("the rule pins the benchmark, the product, the arms and the owner's decisions", () => {
    expect(rule.sessions).toHaveLength(12);
    expect(rule.pilotSessions).toEqual(pilotIds());
    expect(rule.pilotSessions.map((id) => id.slice(0, 6))).toEqual(["sbl-sc", "sbl-id", "sbl-rt"]);
    expect(rule.window).toBe(32_000);
    expect(rule.concurrency).toBe(6);
    expect(rule.ceilingInputTokens).toBe(2_300_000_000);
    expect(rule.worker).toBe("opencode-go/muse-spark-1.3-contributor");
    expect(rule.sampling).toMatchObject({ workerReasoningEffort: "low", workerOutput: "window" });
    expect(rule.wm).toMatchObject({ outcome: "drop", decidedBy: "owner" });
    expect(rule.arms).toEqual(["memory-off-llm", "mem0", "STM-only", "STM-only-protect"]);
    expect(rule.carry.fromRule).toBe(CARRIED_RULE);
    expect(rule.product.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rule.configHashes).toEqual(liveArmHashes().configHashes);
    expect(Object.keys(rule.configHashes).sort()).toEqual([...rule.arms, ...rule.calibration.arms].sort());
    // 4 arms x 12 sessions + 2 calibration arms x 3 pilot sessions; the pilot is 4 x 3 + 6. mem0 is a decision arm.
    expect(rule.decisionArms).toContain("mem0");
    expect(longJobs(rule)).toHaveLength(54);
    expect(longJobs(rule, { pilot: true })).toHaveLength(18);
  });

  test("the carry copies a pilot row only when its arm's config hash is this rule's (owner, 2026-11-27)", () => {
    const live = mkdtempSync(join(tmpdir(), "sbl-carry-"));
    const from = join(live, CARRIED_RULE.slice(0, 16));
    const root = join(live, longRuleHash(rule).slice(0, 16));
    const [s1, s2] = rule.carry.sessions;
    const put = (arm, session, configHash) => {
      mkdirSync(join(from, "rows", arm), { recursive: true });
      const row = { arm, session, checks: [], tasks: [], status: {}, meter: {}, configHash, wallMs: 0, quotaWaitMs: 0 };
      writeFileSync(join(from, "rows", arm, `${session}.json`), JSON.stringify(row));
    };
    put("STM-only", s1, rule.configHashes["STM-only"]);
    put("mem0", s1, "0".repeat(64));
    put("STM_WM", s1, "1".repeat(64));
    put("STM-only", s2, rule.configHashes["STM-only"]);
    mkdirSync(join(root, "rows", "STM-only"), { recursive: true });
    writeFileSync(join(root, "rows", "STM-only", `${s2}.json`), "{}");
    const out = seedCarriedRows(rule, root);
    expect(out.copied).toEqual([`STM-only:${s1}`]);
    expect(out.skipped).toEqual([`mem0:${s1}`]);
    expect(existsSync(join(root, "rows", "mem0", `${s1}.json`))).toBe(false);
    // A row the root already holds is never overwritten; a retired WM arm's row is never read.
    expect(readFileSync(join(root, "rows", "STM-only", `${s2}.json`), "utf8")).toBe("{}");
  });

  test("the held-out rule reads heldout-a once with the dev run's pins (owner, 2026-11-27)", () => {
    const h = SESSION_BENCH_LONG_HELDOUT_RULE;
    expect(h.gateSection).toBe("sessionBenchLongHeldout");
    expect(h.partition).toBe("heldout-a");
    expect(h.sessions).toEqual(heldoutIds());
    expect(h.sessions.some((id) => rule.sessions.includes(id))).toBe(false);
    expect(h.arms).toEqual(["STM-only", "memory-off-llm", "mem0"]);
    expect(h.calibration.sessions).toEqual(heldoutPilotIds());
    for (const arm of [...h.arms, ...h.calibration.arms]) expect(h.configHashes[arm]).toBe(rule.configHashes[arm]);
    for (const key of ["product", "kernel", "benchmark", "sharedConfigHash", "sampling", "liveGuardrails", "analysis"])
      expect(h[key]).toEqual(rule[key]);
    expect(h.carry).toBeUndefined();
    expect(longJobs(h)).toHaveLength(42);
    // The gate takes heldout-a ids for this rule only; the dev rule still refuses them.
    const gate = {
      sessionBenchLongHeldout: {
        ruleHash: longRuleHash(h),
        rule: JSON.parse(JSON.stringify(h)),
        approved: true,
        approvedBy: "owner",
        approvedAt: "x",
        text: "yes",
      },
    };
    expect(assertLongGate(gate, h)).toBeTruthy();
    expect(() => assertLongGate({ sessionBenchLong: gate.sessionBenchLongHeldout }, { ...rule, sessions: h.sessions })).toThrow();
  });

  test("a live row holds ids and counts only", () => {
    const row = {
      arm: "STM-only",
      session: "sbl-sc-05",
      checks: [{ session: "sbl-sc-05", task: 1, check: "t1.0.0", class: "C", bucket: "after", pass: true }],
      tasks: [],
      status: { 1: { status: "completed" } },
      meter: { main: { inputTokens: 1 } },
      configHash: "a".repeat(64),
      instrumentation: { summary: { firstOverflowTask: 57 }, dependents: [{ dep: "d1", sourceRecords: ["r1"] }] },
    };
    expect(assertLongRowHoldsNoText(row)).toBe(row);
    expect(() => assertLongRowHoldsNoText({ ...row, prompt: "x" })).toThrow(/row field prompt/);
    expect(() => assertLongRowHoldsNoText({ ...row, instrumentation: { note: "x".repeat(65) } })).toThrow(/longer than an id/);
  });
});

describe("the control guard leaves out count-errors (plan 218.5 Task 7, owner 2026-11-25)", () => {
  test("C-stable holds the C checks of every job but count-errors; C and task keep them all", async () => {
    const { CONTROL_METRIC, longUnits, NOISY_JOBS } = await import("./score.mjs");
    expect(CONTROL_METRIC).toBe("C-stable");
    expect([...NOISY_JOBS]).toEqual(["count-errors"]);
    const row = (task, job, pass) => ({ session: "s1", task, check: `t${task}.0.0`, class: "C", job, pass });
    const checks = [row(1, "count-errors", false), row(2, "close-resolved", true), row(3, "owner-assign", true)];
    const { units } = longUnits({ checks });
    expect(units.C.length).toBe(3);
    expect(units[CONTROL_METRIC].map((unit) => unit.id)).toEqual(["s1:t2.0.0", "s1:t3.0.0"]);
    expect(units.task.length).toBe(3);
  });
});
