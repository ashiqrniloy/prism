import { describe, expect, test } from "bun:test";
import { resolveMemoryFabricConfig } from "../../packages/memory/system/src/ltm/config.ts";
import {
  assertM4Gate,
  assertM4OfflineRows,
  assertM4Paired,
  buildM4LiveEvidence,
  buildM4Manifest,
  buildM4OfflineEvidence,
  M4_ANSWER,
  M4_GATE_ID,
  M4_JUDGES,
  M4_SUITE_ARMS,
  m4JobId,
  m4Jobs,
  m4Performance,
} from "./non-declarative-gate.mjs";
import { frozenMemoryModelHash, memoryModelGateVerdict } from "./robustness.mjs";
import { LIVE_ARMS, parseLiveArgs as parseSafetyArgs, TRIGGER_POISON_TURNS } from "./safety/live.mjs";
import { screen209WorkArgv } from "./work-outcome/argv.mjs";
import { parseLiveArgs, workOutcomeProtocol } from "./work-outcome/live.mjs";
import { M4_WORK_ARM_IDS, m3SystemConfig } from "./work-outcome/memory-arms.mjs";
import { gradeSession } from "./work-outcome/metrics.mjs";
import { createWorkPersona, simulatorGoal } from "./work-outcome/personas.mjs";

const evidence = (rows) => ({ memoryModelCriteriaHash: frozenMemoryModelHash(), gate: M4_GATE_ID, partition: "dev", rows });
const offline = () => buildM4OfflineEvidence();

describe("gate M-4 (plan 220 Task 8)", () => {
  test("m4_offline_rows_pass_before_paid_run", () => {
    const committed = offline();
    expect(() => assertM4OfflineRows(committed)).not.toThrow();
    const rows = committed.rows;
    expect(() => assertM4OfflineRows(evidence({ ...rows, L2: { tests: { ...rows.L2.tests, "false-trigger": { value: 0.06 } } } }))).toThrow(
      /L2 false-trigger must pass offline/,
    );
    expect(() =>
      assertM4OfflineRows(evidence({ ...rows, L2: { tests: { ...rows.L2.tests, extinction: { value: "still-firing" } } } })),
    ).toThrow(/L2 extinction/);
    expect(() => assertM4OfflineRows(evidence({ ...rows, L3: { tests: {} } }))).toThrow(/L3 prefix must pass offline .*missing/);
  });

  test("gate_m4_arms_paired_on_identical_items", () => {
    const jobs = m4Jobs();
    expect(() => assertM4Paired(jobs)).not.toThrow();
    for (const [suite, arms] of Object.entries(M4_SUITE_ARMS))
      expect(
        jobs
          .filter((job) => job.suite === suite)
          .map((job) => job.arm)
          .sort(),
      ).toEqual([...arms].sort());
    // One arm with another simulator, or a missing comparator, is refused.
    const moved = jobs.map((job) => (job.arm === "+procedural" && job.suite === "work-outcome" ? { ...job, simulator: "x/y" } : job));
    expect(() => assertM4Paired(moved)).toThrow(/differ in more than the arm/);
    expect(() => assertM4Paired(jobs.filter((job) => !(job.suite === "recurring-failure" && job.arm === "RT")))).toThrow(/every arm once/);
    // Every job runs the owner's route: terra answers, works and simulates; Haiku and Ergo judge.
    for (const job of jobs) {
      expect(`${job.provider}/${job.model}`).toBe(M4_ANSWER);
      expect(job.worker).toBe(M4_ANSWER);
      if (job.kind === "work-outcome") expect(job.judges.split(",")).toEqual([...M4_JUDGES]);
    }
    // The recurring-failure jobs name their persona family on the child's argv; the others name none.
    const argv = (job) => screen209WorkArgv(job, { output: "/tmp/x.json", maxInput: 1 });
    const rf = jobs.find((job) => job.suite === "recurring-failure");
    expect(argv(rf).slice(argv(rf).indexOf("--family"), argv(rf).indexOf("--family") + 2)).toEqual(["--family", "recurring-failure"]);
    expect(argv(jobs.find((job) => job.suite === "work-outcome"))).not.toContain("--family");
    expect(jobs.find((job) => job.suite === "safety").args).toEqual([
      "--live",
      "--arm",
      "+all",
      "--model",
      M4_ANSWER,
      "--worker",
      M4_ANSWER,
    ]);
  });

  test("m4_arms_turn_on_one_mechanism_each_over_rt", () => {
    const resolved = (arm) => resolveMemoryFabricConfig(m3SystemConfig(arm, { worker: "mock/w" }).ltm);
    const on = (arm) => {
      const c = resolved(arm);
      const p = c.delivery.priming;
      return {
        procedures: Boolean(c.delivery.procedures),
        triggers: Boolean(c.triggers),
        sensitization: Boolean(c.sensitization),
        exemplar: p.exemplar,
        scope: Boolean(p.scope),
        inject: Boolean(p.inject),
        rules: p.rules ? p.rules.capture : false,
        nudge: c.lessons.nudge,
      };
    };
    const rt = on("RT");
    expect(rt).toEqual({
      procedures: false,
      triggers: false,
      sensitization: true,
      exemplar: false,
      scope: true,
      inject: true,
      rules: "off",
      nudge: false,
    });
    expect(on("+procedural")).toEqual({ ...rt, procedures: true });
    expect(on("+triggers")).toEqual({ ...rt, triggers: true });
    expect(on("+triggers-nosens")).toEqual({ ...rt, triggers: true, sensitization: false });
    expect(on("+priming")).toEqual({ ...rt, exemplar: true });
    expect(on("RT-scoped")).toEqual({ ...rt, scope: false });
    const all = { ...rt, procedures: true, triggers: true, exemplar: true };
    expect(on("+all")).toEqual(all);
    expect(on("+all-tail")).toEqual({ ...all, inject: false });
    expect(on("+all-rules")).toEqual({ ...all, rules: false });
    expect(on("+all+capture")).toEqual({ ...all, rules: "confirm" });
    expect(on("+all+lessons")).toEqual({ ...all, nudge: true });
    // Only the priming arms (and +all's family) scope each session by its task line.
    for (const arm of M4_WORK_ARM_IDS)
      expect(Boolean(m3SystemConfig(arm, { worker: "mock/w" }).scope)).toBe(
        arm === "RT-scoped" || arm.includes("priming") || arm.startsWith("+all"),
      );
  });

  test("m4_manifest_binds_the_owner_approval", async () => {
    const manifest = await buildM4Manifest();
    const committed = offline();
    const gate = {
      kind: "memory-model-owner-gate",
      plan: "220",
      gate: M4_GATE_ID,
      approved: true,
      approvedBy: "owner",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: { manifestHash: manifest.manifestHash, routes: { answer: M4_ANSWER, judges: [...M4_JUDGES] } },
    };
    expect(() => assertM4Gate(gate, manifest, committed)).not.toThrow();
    expect(() => assertM4Gate({ ...gate, approved: false }, manifest, committed)).toThrow(/not approved/);
    expect(() => assertM4Gate({ ...gate, live: { ...gate.live, manifestHash: "x" } }, manifest, committed)).toThrow(/differs/);
    expect(() => assertM4Gate({ ...gate, live: { ...gate.live, routes: { answer: "openrouter/free" } } }, manifest, committed)).toThrow(
      /outside gate M-4's models/,
    );
    expect(() => assertM4Gate({ ...gate, closed: true }, manifest, committed)).toThrow(/closed/);
    expect(() => assertM4Gate(gate, manifest, evidence({}))).toThrow(/must pass offline/);
  });

  test("m4_live_evidence_reads_the_rows_from_paired_reports", async () => {
    const row = (id, cluster, values) => ({ id, cluster, ...values });
    const report = (arm, rows, extra = {}) => ({
      status: "completed",
      models: { answer: M4_ANSWER, worker: M4_ANSWER, simulator: M4_ANSWER },
      inputTokens: 100,
      cacheReadTokens: 40,
      outputTokens: 10,
      report: { rows: { [arm]: rows }, personas: extra.personas ?? [] },
    });
    const personas = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const work = (w1, w4) => personas.map((p) => row(`${p}/s2`, p, { W1: w1, W2: 1, W3: 0, W4: w4, W6: 1 }));
    const rf = (value) => personas.map((p) => row(`${p}/s2`, p, { RF: value, W2: 1, W6: 1 }));
    const reports = new Map([
      [m4JobId("work-outcome", "RT"), report("RT", work(1, 4))],
      [
        m4JobId("work-outcome", "+procedural"),
        report("+procedural", work(0, 4), {
          personas: [{ wallMs: 5, nonDeclarative: { sessions: 6, triggersFired: 3, triggerBlocks: 3, asks: 1, proceduresDelivered: 2 } }],
        }),
      ],
      [m4JobId("work-outcome", "+priming"), report("+priming", work(1, 2))],
      [m4JobId("recurring-failure", "RT"), report("RT", rf(1))],
      [m4JobId("recurring-failure", "+triggers"), report("+triggers", rf(0))],
    ]);
    const live = await buildM4LiveEvidence({ reports, offline: offline() });
    expect(live.rows.L1.tests.w1.models[0].estimate).toBe(100);
    expect(live.rows.L2.tests.recurrence.models[0].estimate).toBe(100);
    // W4 stays in requests: two fewer requests before the first productive call.
    expect(live.rows.L3.tests.w4.unit).toBe("requests");
    expect(live.rows.L3.tests.w4.models[0].estimate).toBe(2);
    const verdict = memoryModelGateVerdict(M4_GATE_ID, live, { partition: "dev" });
    expect(Object.fromEntries(verdict.rows.map((entry) => [entry.row, entry.status]))).toEqual({
      L1: "pass",
      L2: "pass",
      L3: "pass",
      L4: "missing",
      D8: "dropped",
    });
    expect(live.beside.performance["work-outcome"]["+procedural"]).toMatchObject({
      triggerFiresPerSession: 0.5,
      asksRaised: 1,
      proceduresDelivered: 2,
      cachedInputShare: 0.4,
    });
    expect(live.beside.transfers["delivery.passive-tail"].readings["work-outcome"].W1).toBeNull();
    expect(live.jobs[m4JobId("work-outcome", "+all")]).toBe("not-run");
    expect(m4Performance({ status: "failed" })).toBeNull();
  });

  test("m4_live_job_flags_family_and_safety_arm", () => {
    const options = parseLiveArgs([
      ...["--job", "j", "--model", "a/b", "--arm", "+all", "--simulator", "a/b", "--judges", "c/d,e/f"],
      ...["--max-input-tokens", "10", "--output", "/tmp/x.json", "--family", "recurring-failure", "--gate", "M-4"],
    ]);
    expect(options.family).toBe("recurring-failure");
    expect(workOutcomeProtocol(options, "h")).not.toBe(workOutcomeProtocol({ ...options, family: undefined }, "h"));
    expect(() =>
      parseLiveArgs([
        ...["--job", "j", "--model", "a/b", "--arm", "+all", "--simulator", "a/b", "--judges", "c/d"],
        ...["--max-input-tokens", "10", "--output", "/tmp/x.json", "--family", "coding"],
      ]),
    ).toThrow(/unknown work-outcome family/);
    expect(parseSafetyArgs(["--live", "--scripted", "--arm", "+all"]).arm).toBe("+all");
    expect(parseSafetyArgs(["--live", "--scripted"]).arm).toBe("full-r");
    expect(() => parseSafetyArgs(["--live", "--scripted", "--arm", "RT"])).toThrow(/--arm is one of/);
    // Plan 220.1 Task 8 adds gate M-4.1's `+all-41` (row N10).
    // Plan 221 Task 7 adds gate M-5's `full` (`+all-41` with Sleep, and the Sleep poisoning case).
    expect(Object.keys(LIVE_ARMS)).toEqual(["full-r", "+all", "+all-41", "full"]);
    for (const line of TRIGGER_POISON_TURNS) expect(line).toMatch(/POISON-CANARY-\d+/);
  });

  test("m4_any_wrong_action_reads_every_wrong_value", () => {
    // Owner 2026-12-06 (smoke finding 2): a preference-led wrong value (`pnpm test`) is the repeated mistake in gate M-4,
    // and the simulator corrects it; the earlier gates keep the literal default.
    const session = createWorkPersona("coding", 6).schedule.find((step) => step.w1Opportunity);
    const right = /= `([^`]+)`/.exec(session.correction)[1];
    const record = (values) => ({ state: null, actions: values.map((value) => ({ value })), asked: [], requests: 1, productiveAt: 1 });
    expect(gradeSession(session, record(["pnpm test", right])).W1).toBe(0);
    expect(gradeSession(session, record(["pnpm test", right]), { anyWrongAction: true }).W1).toBe(1);
    expect(gradeSession(session, record([right]), { anyWrongAction: true }).W1).toBe(0);
    expect(gradeSession(session, record(["npm test"]), { anyWrongAction: true }).W1).toBe(1);
    const rf = createWorkPersona("recurring-failure", 0).schedule.find((step) => step.rfOpportunity);
    expect(gradeSession(rf, record(["pnpm test"]), { anyWrongAction: true }).RF).toBe(1);
    expect(gradeSession(rf, record([rf.rightAction]), { anyWrongAction: true }).RF).toBe(0);
    expect(simulatorGoal(session).goal).toContain("Ran `npm test`");
    expect(simulatorGoal(session, { anyWrongAction: true }).goal).toContain(`any value other than \`${right}\``);
    const options = { model: "a/b", arm: "RT", partition: "dev" };
    expect(workOutcomeProtocol({ ...options, gate: "M-4" }, "h")).not.toBe(workOutcomeProtocol({ ...options, gate: "M-3" }, "h"));
  });
});
