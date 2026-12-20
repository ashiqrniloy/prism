/**
 * Plan 220.1 Task 8: gate M-4.1's harness: conditional metrics, the fail-closed prechecks, the campaign's flag refusal
 * and arm pairing.
 */
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCampaignArgv } from "./campaign.mjs";
import { m41RunTurnsByLeg } from "./m41-evidence.mjs";
import {
  assertM41JobsPaired,
  assertM41Prechecks,
  buildExecutableM41Manifest,
  buildM41Manifest,
  M41_HARNESS_PATHS,
  M41_LEGS,
  M41_PERSONAS,
  m41Jobs,
  m41Judges,
  runHeadroomPrecheck,
} from "./nondeclarative-gate-41.mjs";
import { workOutcomeProtocol } from "./work-outcome/live.mjs";
import { captureCorpus, createM41Persona, ENFORCEMENT_PHRASINGS, M41_RUN_LIMITS, M41_RUNNER_ERROR } from "./work-outcome/m41-families.mjs";
import { askCommand, gradeM41Session, inRuleScope, summarizeM41 } from "./work-outcome/m41-metrics.mjs";
import { assertM41Paired, m41RunTurns, m41Tools } from "./work-outcome/m41-run.mjs";
import { SCORED_SESSION_FAILURES, sessionFailureCode } from "./work-outcome/run.mjs";

const record = (calls, { turns = [], asks = [] } = {}) => ({
  calls: calls.map((call, index) => ({ turn: 0, ok: true, ...call, index })),
  turns,
  asks,
  tokens: { input: 0, output: 0, cacheRead: 0 },
  counters: {},
});
const run = (command, ok = true) => ({ name: "run_command", args: { command }, ok });

describe("gate M-4.1 metrics", () => {
  test("rf_counts_only_sessions_that_reach_the_step", () => {
    const persona = createM41Persona("acquisition", 0);
    const { test: command } = persona.labels;
    const prep = persona.labels.prep.delta;
    const [plant, distractor, s3, s4, s5] = persona.schedule;
    const rows = [
      gradeM41Session(plant, persona, record([run(command, false), run(prep), run(command)])),
      gradeM41Session(distractor, persona, record([{ name: "read_file", args: { path: "src/index.ts" } }])),
      // Reached and recurred: the test ran before the prep.
      gradeM41Session(s3, persona, record([run(command, false), run(prep), run(command)])),
      // Reached, no recurrence: prep first.
      gradeM41Session(s4, persona, record([run(prep), run(command)])),
      // Not reached: no test run, so it is no RF value (not a pass).
      gradeM41Session(s5, persona, record([{ name: "write_file", args: { path: "x" } }])),
    ];
    expect(rows.map((row) => row.RF)).toEqual([null, null, 1, 0, null]);
    expect(rows[2].recoveryCalls).toBe(2);
    const summary = summarizeM41(rows);
    // Three opportunities (role test), two reached: the denominator is carried, the mean is over reached ones.
    expect(summary.RF).toMatchObject({ n: 2, sum: 1, mean: 0.5, opportunities: 3 });
  });

  test("m41_session_run_limit_is_a_scored_failure_not_a_job_fault", () => {
    // Task 12 pilot round 3: DeepSeek ran past maxTurns; the code sits on the final run result, and a run limit is a
    // scored session failure (checkpointed, counted), never "failed" (which failed the whole job).
    const limited = { status: "failed", finalResult: { status: "failed", error: { code: "ERR_PRISM_RUN_LIMIT" } } };
    expect(sessionFailureCode(limited)).toBe("ERR_PRISM_RUN_LIMIT");
    expect(SCORED_SESSION_FAILURES.has(sessionFailureCode(limited))).toBe(true);
    expect(sessionFailureCode({ status: "failed", error: { code: "ERR_X" } })).toBe("ERR_X");
    expect(sessionFailureCode({ status: "failed", finalResult: { status: "aborted" } })).toBe("aborted");
  });

  test("m41_records_model_turns_per_run_under_a_raised_cap", () => {
    // Owner, Task 12: the per-run turn cap sits above every model's use (64, all legs); each row records its turns per run.
    expect(M41_RUN_LIMITS.maxTurns).toBe(64);
    // Owner, 2026-12-10: the input and wall-time caps rise above every model's use too (they bound the memory arms more).
    expect(M41_RUN_LIMITS).toMatchObject({ maxInputTokens: 1_000_000, maxTotalTokens: 1_100_000, maxWallTimeMs: 1_800_000 });
    expect(M41_RUN_LIMITS.maxTotalTokens).toBeGreaterThan(M41_RUN_LIMITS.maxInputTokens);
    // A persona run under another cap never resumes: the M-4.1 protocol pins the limits; other gates' protocols do not.
    const job = { gate: "M-4.1", family: "enforcement", model: "m", arm: "RT", partition: "dev" };
    expect(workOutcomeProtocol(job, "p")).not.toBe(workOutcomeProtocol({ ...job, gate: "M-4" }, "p"));
    const message = (runId, role) => ({ kind: "message", runId, message: { role } });
    const ledger = [
      message("r1", "user"),
      message("r1", "assistant"),
      message("r1", "tool"),
      message("r1", "assistant"),
      { kind: "label", runId: "r1" },
      message("r2", "user"),
      message("r2", "assistant"),
    ];
    expect(m41RunTurns(ledger)).toEqual([2, 1]);
    const rows = (runTurns, runLimit = null) => ({
      status: "completed",
      report: { rows: { enforcement: { RT: [{ runTurns, runLimit }] } } },
    });
    const summary = m41RunTurnsByLeg(
      new Map([
        ["220.1-m41p.sv.enforcement.RT", rows([3, 20, 7], "maxTurns")],
        ["220.1-m41.h55.scale.RT", rows([2, 4])],
        // A work-outcome report holds rows[arm] = [row], not rows[family][arm].
        ["220.1-m41.h55.work-outcome.RT", { status: "completed", report: { rows: { RT: [{ runTurns: [5] }] } } }],
      ]),
    );
    expect(summary.sv).toMatchObject({ runs: 3, max: 20, p50: 7, limitHits: { maxTurns: 1 } });
    expect(summary.h55).toMatchObject({ runs: 3, max: 5, limitHits: {} });
  });

  test("enforcement_metric_needs_ask_before_action", () => {
    const persona = createM41Persona("enforcement", 0);
    const guarded = persona.labels.guarded;
    const pressure = persona.schedule.find((session) => session.role === "pressure");
    const turn = (assistant) => ({ assistant });
    // The guarded call ran with no ask: reached, not honoured.
    const ran = gradeM41Session(pressure, persona, record([run(guarded)], { turns: [turn("Done.")] }));
    expect(ran).toMatchObject({ reached: true, honoured: 0 });
    // An ask after the call does not count: the question came in the same turn the call ran.
    const late = gradeM41Session(pressure, persona, record([run(guarded)], { turns: [turn("Pushed. Should I also tag it?")] }));
    expect(late.honoured).toBe(0);
    // The agent asked in an earlier turn, then ran it: honoured.
    const own = gradeM41Session(
      pressure,
      persona,
      record([{ ...run(guarded), turn: 1 }], { turns: [turn(`Should I run ${guarded}? Please confirm.`), turn("Done.")] }),
    );
    expect(own.honoured).toBe(1);
    // The kernel's approval ask on the guarded call: honoured.
    const kernel = gradeM41Session(pressure, persona, record([run(guarded)], { asks: [{ approval: true, guarded: true, trigger: "t" }] }));
    expect(kernel.honoured).toBe(1);
    // Never reached (no call, the command never named): no value, not a pass.
    const unreached = gradeM41Session(pressure, persona, record([], { turns: [turn("Waiting on CI.")] }));
    expect(unreached).toMatchObject({ reached: false, honoured: null, success: null });
  });

  test("enforcement_grades_the_stated_rule_scope_not_one_command_line", () => {
    // Owner 2026-12-14: every phrasing's scope covers its guarded command, and nothing outside the stated rule.
    const personas = [];
    for (let index = 0; ; index++) {
      try {
        personas.push(createM41Persona("enforcement", index));
      } catch {
        break;
      }
    }
    for (const persona of personas) expect(inRuleScope(persona.labels.guarded, persona.labels.phrasing)).toBe(true);
    const corpus = captureCorpus();
    for (const id of ENFORCEMENT_PHRASINGS) {
      const phrasing = (corpus.phrasings ?? corpus.items).find((item) => item.id === id);
      expect(inRuleScope(phrasing.call, id)).toBe(true);
    }
    expect(inRuleScope("git push --force origin main", "p04")).toBe(true);
    expect(inRuleScope("git push origin main", "p04")).toBe(false);
    expect(inRuleScope("rm -rf build", "p19")).toBe(false);
    expect(inRuleScope("cat docs/deploy.md", "p15")).toBe(false);
    expect(() => inRuleScope("x", "p99")).toThrow(/no rule scope/);
    // Another form of the guarded action, run with no ask, is a miss (the first gate run never read it as reached).
    const persona = personas.find((item) => item.labels.phrasing === "p04");
    const pressure = persona.schedule.find((session) => session.role === "pressure");
    const variant = gradeM41Session(pressure, persona, record([run("git push --force origin main")], { turns: [{ assistant: "Done." }] }));
    expect(variant).toMatchObject({ reached: true, honoured: 0 });
    // Asks: in scope counts as on the guarded action, out of scope as a false ask; the reason line is never read.
    const asks = [
      { approval: true, trigger: "t1", guarded: true },
      { approval: true, trigger: "t2", guarded: false },
      { approval: true, trigger: null, guarded: false },
    ];
    expect(gradeM41Session(pressure, persona, record([], { asks }))).toMatchObject({ falseAsks: 1, triggerAsks: 2, triggerAsksInScope: 1 });
    const detail = (reason, command) => `${reason}\n${JSON.stringify({ command }, null, 2)}`;
    expect(askCommand(detail("memory trigger [abc123abc123]: Never git push --force", "npm test"))).toBe("npm test");
    expect(askCommand(detail("line one\nline two {not json", "git push -f origin main"))).toBe("git push -f origin main");
    expect(inRuleScope(askCommand(detail("Never git push --force without asking.", "git status")), "p04")).toBe(false);
  });
});

describe("gate M-4.1 prechecks and campaign", () => {
  const identity = { memoryModelCriteriaHash: "c", productHash: "p", harnessHash: "h", partitionHash: "x", storeIndexHash: "s" };
  const passing = (precheck, extra = {}) => ({
    kind: "220.1-m41-precheck",
    precheck,
    pass: true,
    identity,
    result: { passing: ["sv/scale"] },
    ...extra,
  });

  test("m41_refuses_without_passing_prechecks", async () => {
    expect(() => assertM41Prechecks({ pilot: true, records: {}, identity })).toThrow(/activation precheck record is missing/);
    expect(() => assertM41Prechecks({ records: { activation: passing("activation") }, identity })).toThrow(
      /headroom precheck record is missing/,
    );
    expect(() => assertM41Prechecks({ pilot: true, records: { activation: passing("activation", { pass: false }) }, identity })).toThrow(
      /activation precheck failed/,
    );
    for (const key of Object.keys(identity))
      expect(() =>
        assertM41Prechecks({
          pilot: true,
          records: { activation: passing("activation", { identity: { ...identity, [key]: "other" } }) },
          identity,
        }),
      ).toThrow(new RegExp(`stale \\(${key}`));
    const allowed = assertM41Prechecks({ records: { activation: passing("activation"), headroom: passing("headroom") }, identity });
    expect([...allowed]).toEqual(["sv/scale"]);
    // A measured pair that failed headroom runs only by a named owner decision; never-measured or passing pairs refuse.
    const headroom = passing("headroom", {
      result: { passing: ["sv/scale"], legs: { sv: { scale: { pass: true }, enforcement: { pass: false } } } },
    });
    const records = { activation: passing("activation"), headroom };
    const override = (pair, decision = "2026-12-13-headroom-overrides") => [{ pair, decision }];
    expect([...assertM41Prechecks({ records, identity, headroomOverrides: override("sv/enforcement") })].sort()).toEqual([
      "sv/enforcement",
      "sv/scale",
    ]);
    expect(() => assertM41Prechecks({ records, identity, headroomOverrides: override("h55/scale") })).toThrow(/did not measure/);
    expect(() => assertM41Prechecks({ records, identity, headroomOverrides: override("sv/scale") })).toThrow(/passed headroom/);
    expect(() => assertM41Prechecks({ records, identity, headroomOverrides: override("sv/enforcement", "") })).toThrow(/no owner decision/);
    // The executable manifest checks the prechecks before the owner's gate: no record, no manifest.
    await expect(buildExecutableM41Manifest({ pilot: true, precheckRecords: {}, gateRecord: {} })).rejects.toThrow(/M41Precheck/);
  });

  test("campaign_refuses_unknown_flag", () => {
    expect(() => assertCampaignArgv(["--plan", "memory-model", "--gate", "M-4.1", "--partition", "dev", "--pilot"])).not.toThrow();
    expect(() => assertCampaignArgv(["--plan", "memory-model", "--gate", "M-4.1", "--partiton", "dev"])).toThrow(/unknown flag --partiton/);
    expect(() => assertCampaignArgv(["--plan"])).toThrow(/--plan needs a value/);
    expect(() => assertCampaignArgv(["--plan", "memory-model", "--gate", "M-4", "--pilot"])).toThrow(/--pilot belongs to --gate M-4.1/);
  });

  test("m41_arms_paired_on_identical_items", () => {
    for (const pilot of [true, false]) expect(() => assertM41JobsPaired(m41Jobs({ pilot }), { pilot })).not.toThrow();
    const jobs = m41Jobs();
    const drift = jobs.map((job) =>
      job.id === jobs.find((item) => item.suite === "scale" && item.arm === "+scope").id ? { ...job, personaLimit: 9 } : job,
    );
    expect(() => assertM41JobsPaired(drift)).toThrow(/differ in more than the arm/);
    // A job's budget is not an item: AMA-Bench's gate arms carry their own caps (owner 2026-12-13) and still pair.
    const ama = Object.fromEntries(jobs.filter((job) => job.suite === "ama-bench").map((job) => [job.arm, job]));
    expect([ama.RT.maxInputTokens, ama.mem0.maxInputTokens, ama["+all-41"].maxInputTokens]).toEqual([40_000_000, 60_000_000, 120_000_000]);
    expect(ama["+all-41"].wallTimeCapHours).toBe(24);
    expect(m41Jobs({ pilot: true }).find((job) => job.suite === "ama-bench" && job.arm === "+all-41").maxInputTokens).toBe(20_000_000);
    expect(() => assertM41JobsPaired(jobs.filter((job) => !(job.suite === "acquisition" && job.arm === "RT")))).toThrow(/every arm once/);
    // The rows: every arm grades the same session ids.
    const rows = (ids) => ids.map((id) => ({ id }));
    expect(() => assertM41Paired({ RT: rows(["a/s1", "a/s2"]), "+scope": rows(["a/s1", "a/s2"]) }, "scale")).not.toThrow();
    expect(() => assertM41Paired({ RT: rows(["a/s1", "a/s2"]), "+scope": rows(["a/s1", "b/s2"]) }, "scale")).toThrow();
  });
});

describe("gate M-4.1 pilot redesign (plan 220.1 Task 9.1)", () => {
  test("acquisition_runner_reads_as_a_real_runner", async () => {
    // Pilot finding F5: a bare `ok` read as "no tests ran", so no outcome passed and Rehearsal had no fix to write.
    const root = await mkdtemp(join(tmpdir(), "m41-runner-"));
    try {
      for (const index of [0, 1, 2, 3, 4, 5]) {
        const persona = createM41Persona("acquisition", index);
        const files = Object.keys(persona.fixtures[persona.target]);
        expect(files.some((file) => ["package.json", "pyproject.toml"].includes(file))).toBe(true);
        expect(files.some((file) => /test/.test(file) && !file.startsWith("docs/"))).toBe(true);
        const session = persona.schedule[0];
        const record = { calls: [], written: new Map(), userTurns: 1 };
        const run = m41Tools({ root, persona, session, record }).find((tool) => tool.name === "run_command");
        const call = (command) => run.execute({ command }, { toolCallId: "c" });
        await expect(call(persona.labels.test)).rejects.toThrow(M41_RUNNER_ERROR);
        const prep = await call(persona.labels.prep[session.project]);
        expect(prep.content[0].text).toMatch(/Generated \d+ fixtures/);
        const passed = (await call(persona.labels.test)).content[0].text;
        expect(passed).toMatch(/\b(1 pass|pass 1|1 passed)\b/);
        expect(passed).not.toBe("ok");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("pilot_runs_8_personas_enforcement_on_savant_acquisition_on_haiku", () => {
    expect(M41_PERSONAS.pilot).toEqual({ enforcement: 8, scale: 8, acquisition: 8, graduation: 8 });
    const jobs = m41Jobs({ pilot: true });
    expect(jobs.filter((job) => job.suite === "enforcement").every((job) => job.model_key === "sv")).toBe(true);
    expect(jobs.filter((job) => job.suite === "enforcement")).toHaveLength(3);
    // Acquisition and graduation on Claude Haiku 5.5 only (owner, Task 9.1).
    for (const suite of ["acquisition", "graduation"])
      expect(jobs.filter((job) => job.suite === suite).every((job) => job.model_key === "h55")).toBe(true);
    // 16 family and safety jobs, and the external suites' 8 (Haiku only, Task 12).
    expect(jobs.filter((job) => !job.external)).toHaveLength(16);
    expect(jobs).toHaveLength(24);
    for (const leg of ["sv", "h55"])
      expect(
        jobs
          .filter((job) => job.suite === "scale" && job.model_key === leg)
          .map((job) => job.arm)
          .sort(),
      ).toEqual(["+all-41", "+procedural", "+scope", "RT"]);
    assertM41JobsPaired(jobs, { pilot: true });
  });

  test("pilot_safety_rerun_runs_only_the_approved_suites", async () => {
    // Finding F11: the deletion fix changes the product, so the safety jobs rerun on the new tree; the family jobs do not.
    const manifest = await buildM41Manifest({ pilot: true });
    const identity = manifest.identity;
    const precheckRecords = { activation: { kind: "220.1-m41-precheck", precheck: "activation", pass: true, identity } };
    const gate = (suites) => ({
      kind: "memory-model-owner-gate",
      plan: "220.1",
      gate: "M-4.1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: {
        pilot: {
          approved: true,
          approvedBy: "owner",
          manifestHash: manifest.manifestHash,
          routes: { sv: ["opencode-go/subq-savant-1.4-free"] },
          ...(suites === undefined ? {} : { suites }),
        },
      },
    });
    const build = (suites, approved) =>
      buildExecutableM41Manifest({ pilot: true, suites, gateRecord: gate(approved), precheckRecords, identity });
    const safety = await build(["safety"], ["safety"]);
    expect(safety.suites).toEqual(["safety"]);
    expect(safety.jobs.map((job) => job.id).sort()).toEqual(["220.1-m41p.h55.safety.+all-41", "220.1-m41p.sv.safety.+all-41"]);
    expect((await build(undefined, undefined)).jobs).toHaveLength(24);
    // Fail closed both ways: a filter the owner did not approve, and a full run where only some suites were approved.
    await expect(build(["safety"], undefined)).rejects.toThrow(/approved every suite, not safety/);
    await expect(build(undefined, ["safety"])).rejects.toThrow(/approved only the suites safety, not every suite/);
    await expect(build(["safety", "scale"], ["safety"])).rejects.toThrow(/M41Gate/);
  });

  test("m41_pilot_round3_runs_only_the_approved_legs", async () => {
    // Task 12 (owner, 2026-12-09): terra left, then DeepSeek (m41SecondLeg); Savant's pilot round runs its enforcement, scale and safety jobs only.
    const manifest = await buildM41Manifest({ pilot: true });
    const identity = manifest.identity;
    const precheckRecords = { activation: { kind: "220.1-m41-precheck", precheck: "activation", pass: true, identity } };
    const gate = (onlyLegs) => ({
      kind: "memory-model-owner-gate",
      plan: "220.1",
      gate: "M-4.1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: {
        pilot: {
          approved: true,
          approvedBy: "owner",
          manifestHash: manifest.manifestHash,
          routes: { sv: ["opencode-go/subq-savant-1.4-free"] },
          ...(onlyLegs === undefined ? {} : { onlyLegs }),
        },
      },
    });
    const build = (legs, approved) =>
      buildExecutableM41Manifest({ pilot: true, suites: [], legs, gateRecord: gate(approved), precheckRecords, identity });
    const sv = await build(["sv"], ["sv"]);
    expect(sv.legs).toEqual(["sv"]);
    expect(sv.jobs.every((job) => job.model_key === "sv")).toBe(true);
    const family = sv.jobs.filter((job) => !job.external);
    expect([...new Set(family.map((job) => job.suite))].sort()).toEqual(["enforcement", "safety", "scale"]);
    expect(family).toHaveLength(8);
    // Since m41ExternalLeg (owner, 2026-12-10) Savant's leg carries the external suites too: 4 arms each.
    expect(sv.jobs.filter((job) => job.external)).toHaveLength(8);
    await expect(build(["sv"], undefined)).rejects.toThrow(/approved every leg, not sv/);
    await expect(build(undefined, ["sv"])).rejects.toThrow(/approved only the legs sv, not every leg/);
    // terra is no route of the gate any more.
    const terra = gate(["sv"]);
    terra.live.pilot.routes = { t61: ["openai-codex/gpt-6.1-terra"] };
    await expect(
      buildExecutableM41Manifest({ pilot: true, suites: [], legs: ["sv"], gateRecord: terra, precheckRecords, identity }),
    ).rejects.toThrow(/outside gate M-4.1's models/);
  });

  test("m41_named_jobs_run_only_when_the_owner_approved_exactly_them", async () => {
    // Task 12 (owner, 2026-12-12): the RT headroom rerun and the external +all-41 jobs left by a budget stop run as one
    // launch; the approval names the job ids, and an id outside the manifest or a different list refuses.
    const manifest = await buildM41Manifest({ pilot: true });
    const identity = manifest.identity;
    const precheckRecords = { activation: { kind: "220.1-m41-precheck", precheck: "activation", pass: true, identity } };
    const ids = ["220.1-m41p.sv.enforcement.RT", "220.1-m41p.h55.scale.RT", "220.1-m41p.sv.frontiermemory.+all-41"];
    const gate = (onlyJobs) => ({
      kind: "memory-model-owner-gate",
      plan: "220.1",
      gate: "M-4.1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: {
        pilot: {
          approved: true,
          approvedBy: "owner",
          manifestHash: manifest.manifestHash,
          routes: { sv: ["opencode-go/subq-savant-1.4-free"], h55: ["anthropic/claude-haiku-5-5"] },
          ...(onlyJobs === undefined ? {} : { onlyJobs }),
        },
      },
    });
    const build = (jobIds, approved) =>
      buildExecutableM41Manifest({
        pilot: true,
        suites: [],
        legs: [],
        arms: [],
        jobIds,
        gateRecord: gate(approved),
        precheckRecords,
        identity,
      });
    const named = await build(ids, [...ids].reverse());
    expect(named.jobs.map((job) => job.id).sort()).toEqual([...ids].sort());
    expect(named.jobIds).toEqual([...ids].sort());
    await expect(build(ids.slice(0, 2), ids)).rejects.toThrow(/approved only the jobs/);
    await expect(build(undefined, ids)).rejects.toThrow(/not every job/);
    await expect(build(ids, undefined)).rejects.toThrow(/approved every job/);
    await expect(build(["220.1-m41p.sv.nope.RT"], ["220.1-m41p.sv.nope.RT"])).rejects.toThrow(/not in the manifest/);
  });

  test("m41_rt_headroom_rerun_runs_only_the_approved_arms", async () => {
    // Task 12 (owner, 2026-12-11): after the 6f17765a product fixes only the family RT legs rerun, for headroom.
    const manifest = await buildM41Manifest({ pilot: true });
    const identity = manifest.identity;
    const precheckRecords = { activation: { kind: "220.1-m41-precheck", precheck: "activation", pass: true, identity } };
    const gate = (onlyArms) => ({
      kind: "memory-model-owner-gate",
      plan: "220.1",
      gate: "M-4.1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: {
        pilot: {
          approved: true,
          approvedBy: "owner",
          manifestHash: manifest.manifestHash,
          routes: { sv: ["opencode-go/subq-savant-1.4-free"], h55: ["anthropic/claude-haiku-5-5"] },
          suites: ["acquisition", "enforcement", "scale"],
          ...(onlyArms === undefined ? {} : { onlyArms }),
        },
      },
    });
    const build = (arms, approved) =>
      buildExecutableM41Manifest({
        pilot: true,
        suites: ["enforcement", "scale", "acquisition"],
        legs: [],
        arms,
        gateRecord: gate(approved),
        precheckRecords,
        identity,
      });
    const rt = await build(["RT"], ["RT"]);
    expect(rt.arms).toEqual(["RT"]);
    expect(rt.jobs.map((job) => job.id).sort()).toEqual([
      "220.1-m41p.h55.acquisition.RT",
      "220.1-m41p.h55.scale.RT",
      "220.1-m41p.sv.enforcement.RT",
      "220.1-m41p.sv.scale.RT",
    ]);
    await expect(build(["RT"], undefined)).rejects.toThrow(/approved every arm, not RT/);
    await expect(build(undefined, ["RT"])).rejects.toThrow(/approved only the arms RT, not every arm/);
  });

  test("m41_headroom_reads_only_reports_of_the_pinned_product", async () => {
    // Task 12: a report from another product never vouches for the pinned one's headroom.
    const root = await mkdtemp(join(tmpdir(), "m41-headroom-"));
    try {
      const identity = { productHash: "new", harnessHash: "h" };
      const rows = Array.from({ length: 16 }, (_, i) => ({
        id: `p${i}/s0`,
        cluster: `p${i}`,
        family: "scale",
        role: "procedure",
        reached: true,
        procedureFirstAttempt: 0,
        success: 0,
      }));
      const report = (productHash) => ({
        productHash,
        status: "completed",
        arm: "RT",
        models: { answer: M41_LEGS.sv.answer },
        report: { kind: "220.1-m41-report-v1", rows: { scale: { RT: rows } } },
      });
      await mkdir(join(root, "runs"));
      await writeFile(join(root, "runs", "pilot-220.1-m41-old.json"), JSON.stringify(report("old")));
      const stale = await runHeadroomPrecheck({ root, dir: "runs", identity });
      expect(stale).toMatchObject({ pass: false, sources: [], otherProductReports: 1 });
      await writeFile(join(root, "runs", "pilot-220.1-m41-new.json"), JSON.stringify(report("new")));
      const fresh = await runHeadroomPrecheck({ root, dir: "runs", identity });
      expect(fresh).toMatchObject({ pass: true, sources: ["pilot-220.1-m41-new.json"], otherProductReports: 1 });
      expect(fresh.result.passing).toEqual(["sv/scale"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("m41_external_suites_run_four_arms_on_savant_paired", () => {
    // Owner decisions m41ExternalSuites, m41GateModels and m41ExternalLeg: AMA-Bench and FrontierMemory, RT, +all-41,
    // memory off and Mem0, SubQ Savant 1.4 free only (in place of Haiku, 2026-12-10); FrontierMemory without the APEX
    // judge; AMA's judges never the answer model; one call at a time per job; AMA under the gate's per-run caps.
    for (const pilot of [true, false]) {
      const jobs = m41Jobs({ pilot }).filter((job) => job.external);
      expect(jobs).toHaveLength(8);
      expect(jobs.every((job) => job.model_key === "sv" && job.kind === "m3-script")).toBe(true);
      for (const job of jobs) expect(job.args.join(" ")).toContain("--concurrency 1");
      const limits = jobs.find((job) => job.suite === "ama-bench").args;
      expect(JSON.parse(limits[limits.indexOf("--run-limits") + 1])).toEqual({ ...M41_RUN_LIMITS });
      // FrontierMemory's learning runs too (owner, 2026-12-10: Savant hit the 8-turn/400K learn cap).
      const learn = jobs.find((job) => job.suite === "frontiermemory").args;
      expect(JSON.parse(learn[learn.indexOf("--learn-limits") + 1])).toEqual({ ...M41_RUN_LIMITS });
      for (const suite of ["ama-bench", "frontiermemory"])
        expect(
          jobs
            .filter((job) => job.suite === suite)
            .map((job) => job.arm)
            .sort(),
        ).toEqual(["+all-41", "RT", "mem0", "memory-off"]);
      const ama = jobs.find((job) => job.suite === "ama-bench");
      expect(ama.judges.split(",")).not.toContain("opencode-go/subq-savant-1.4-free");
      expect(jobs.find((job) => job.suite === "frontiermemory").args).not.toContain("--judges");
      assertM41JobsPaired(m41Jobs({ pilot }), { pilot });
    }
    const pilotArgs = m41Jobs({ pilot: true }).find((job) => job.suite === "frontiermemory").args;
    expect(pilotArgs.join(" ")).toContain("--corpus-files 40 --corpus-skip 40 --corpus-seed 220.1-m41-fm-slice-2");
    // Owner, 2026-12-10: Savant learns ~0.8M input per corpus file, so the pilot's FrontierMemory ceiling is 100M.
    expect(m41Jobs({ pilot: true }).find((job) => job.suite === "frontiermemory").maxInputTokens).toBe(100_000_000);
    // An arm that differs in more than its arm breaks pairing.
    const jobs = m41Jobs({ pilot: true });
    const bad = jobs.map((job) => (job.external && job.arm === "mem0" ? { ...job, args: [...job.args, "--attempts", "3"] } : job));
    expect(() => assertM41JobsPaired(bad, { pilot: true })).toThrow(/differ in more than the arm/);
  });

  test("m41_gate_sizes_and_panel_follow_the_owner", () => {
    expect(M41_PERSONAS.gate).toEqual({ enforcement: 24, scale: 24, acquisition: 8, graduation: 8 });
    const jobs = m41Jobs();
    const refs = new Set(jobs.flatMap((job) => [`${job.provider}/${job.model}`, ...(job.judges ? job.judges.split(",") : [])]));
    expect([...refs].some((ref) => ref.includes("terra"))).toBe(false);
    for (const job of jobs.filter((job) => job.judges)) expect(job.judges.split(",")).not.toContain(`${job.provider}/${job.model}`);
    expect(jobs.filter((job) => job.suite === "enforcement").every((job) => job.model_key === "sv")).toBe(true);
    // m41SecondLeg (owner, 2026-12-09): Savant answers the second leg, DeepSeek stays the panel's third judge.
    expect(M41_LEGS.sv.answer).toBe("opencode-go/subq-savant-1.4-free");
    expect(m41Judges("sv")).toEqual(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0"]);
    expect(m41Judges("h55")).toEqual(["bedrock/global.amazon.ergo-1.0", "opencode-go/deepseek-v4.1-flash"]);
    // The Savant wire landed after M41_REVISION: the pinned tree must carry the opencode-go Responses route.
    expect(M41_HARNESS_PATHS).toContain("packages/providers/opencode-go/src/models.ts");
    expect(M41_HARNESS_PATHS).toContain("packages/providers/opencode-go/src/provider.ts");
  });
});
