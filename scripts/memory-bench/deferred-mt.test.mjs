/** Plan 223 Task 0.5: gate M-T's deferred rows — the manifest's jobs, the disposition rule, and the evidence builder. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  assertDeferredOnly,
  assertDmtGate,
  assertDmtPaired,
  assertDmtTree,
  buildDmtEvidence,
  buildDmtManifest,
  DMT_CASH_CAP_USD,
  DMT_LEAVE_ONE_OUTS,
  DMT_MODELS,
  deferredDisposition,
  dmtBudgetGate,
  dmtJobId,
  dmtJobs,
  reportUsd,
} from "./deferred-mt.mjs";
import { verifiedByChannel } from "./multi-session-live.mjs";
import { MT_GATE } from "./retrieval-gate.mjs";
import { screen209WorkArgv } from "./work-outcome/argv.mjs";
import { parseLiveArgs, workOutcomeOutputTokens } from "./work-outcome/live.mjs";
import { M3_WORK_ARMS } from "./work-outcome/memory-arms.mjs";

const deferred = JSON.parse(readFileSync(new URL(`../../${MT_GATE}`, import.meta.url), "utf8")).live.deferred.jobs;
const row = (estimate, ciLow, ciHigh) => ({ models: [{ estimate, ciLow, ciHigh }] });
const even = row(0, -1, 1);
const agentRows = (over = {}) => ({
  "work-outcome.W1": even,
  "work-outcome.W2": even,
  "work-outcome.W3": even,
  "lifecycle.R1": even,
  ...over,
});

describe("plan 223 Task 0.5", () => {
  test("deferred_mt_manifest_holds_only_the_deferred_rows", async () => {
    const manifest = await buildDmtManifest({ root: new URL("../../", import.meta.url).pathname });
    const names = manifest.jobs.map((job) => `${job.suite}.${job.arm}`);
    expect(names.sort()).toEqual([...deferred, "work-outcome.full-r"].sort());
    expect(names).toHaveLength(20);
    expect(manifest.jobs.every((job) => job.subset === "dev")).toBe(true);
    expect(() => assertDeferredOnly(dmtJobs().slice(1), deferred)).toThrow(/missing/);
    expect(() => assertDeferredOnly([...dmtJobs(), { suite: "locomo", arm: "RT-cues" }], deferred)).toThrow(/extra: locomo.RT-cues/);
    // One route everywhere; only the tiered arm names another Rehearsal route, and no judge answers.
    const tampered = dmtJobs().map((job) => (job.arm === "RT-time" ? { ...job, worker: DMT_MODELS.tieredRehearsal } : job));
    expect(() => assertDmtPaired(tampered)).toThrow(/differ in more than the arm/);
    expect(DMT_MODELS.judges).not.toContain(DMT_MODELS.answer);
    // The gate's comparator RT and full-r are one configuration on this product, so full-r stands in for it.
    expect({ ...M3_WORK_ARMS.RT }).toEqual({ ...M3_WORK_ARMS["full-r"] });
  });

  test("deferred_mt_runs_only_on_the_owner_approved_manifest", async () => {
    const manifest = { phase: "gate", manifestHash: "a", memoryModelCriteriaHash: "c", cashCapUsd: DMT_CASH_CAP_USD };
    const gate = {
      kind: "memory-model-owner-gate",
      plan: "223",
      task: "0.5",
      memoryModelCriteriaHash: "c",
      models: { answer: DMT_MODELS.answer },
      budget: { cashCapUsd: DMT_CASH_CAP_USD },
      live: { gate: { approved: true, approvedBy: "owner", manifestHash: "a" } },
    };
    expect(assertDmtGate(gate, manifest)).toBe(gate);
    expect(() => assertDmtGate(gate, { ...manifest, manifestHash: "b" })).toThrow(/differs from the approved/);
    expect(() => assertDmtGate(gate, { ...manifest, phase: "smoke" })).toThrow(/not approved/);
    expect(() => assertDmtGate({ ...gate, models: { answer: "openrouter/free" } }, manifest)).toThrow(/outside the approved/);
    expect(dmtBudgetGate({}, { spent: DMT_CASH_CAP_USD })).toMatchObject({ halt: true });
    expect(dmtBudgetGate({}, { spent: 1 })).toBeUndefined();
    // Judges are priced at their own rate, not the arm's: 1M arm output is $0.50, 1M judge output $3.
    const cost = reportUsd({ inputTokens: 0, outputTokens: 2_000_000, byRoute: { judges: { outputTokens: 1_000_000 } } });
    expect(cost).toEqual({ arm: 0.5, judges: 3 });
    // Only a tree at the pinned commit, with a clean product, runs.
    const git = (head, dirty) => (args) => ({ stdout: Buffer.from(args.includes("rev-parse") ? head : dirty) });
    expect(() => assertDmtTree({ revision: "abc", run: git("other", "") })).toThrow(/run from a worktree/);
    expect(() => assertDmtTree({ revision: "abc", run: git("abc", " M src/agent.ts") })).toThrow(/product differs/);
  });

  test("deferred_mt_work_jobs_reach_the_child_with_the_reasoning_output_reserve", () => {
    for (const job of dmtJobs().filter((entry) => entry.kind === "work-outcome")) {
      const options = parseLiveArgs(screen209WorkArgv(job, { output: "x.json", maxInput: 10 }).slice(1));
      expect(options).toMatchObject({ arm: job.arm, worker: DMT_MODELS.worker, gate: "M-T.D" });
      expect(options.rehearsalModel).toBe(job.arm === "full-r-tiered" ? DMT_MODELS.tieredRehearsal : undefined);
      expect(workOutcomeOutputTokens(options)).toBe(16_384);
    }
  });

  test("switched_off_stage_inferior_on_agent_work_returns_to_owner", () => {
    const worse = agentRows({ "work-outcome.W2": row(-6, -10, -2) });
    expect(deferredDisposition({ mtDefault: "off", rows: worse })).toMatchObject({
      default: "owner",
      reason: expect.stringContaining("W2"),
    });
    const lifecycle = agentRows({ "lifecycle.R1": row(-6, -10, -2) });
    expect(deferredDisposition({ mtDefault: "off", rows: lifecycle }).default).toBe("owner");
    expect(deferredDisposition({ mtDefault: "off", rows: agentRows() }).default).toBe("off");
  });

  test("kept_stage_goes_off_only_when_every_row_is_non_inferior", () => {
    const mtRows = { "ama-bench": row(1, -1, 3), locomo: even };
    expect(deferredDisposition({ mtDefault: "keep", rows: agentRows(), mtRows }).default).toBe("off");
    expect(deferredDisposition({ mtDefault: "keep", rows: agentRows(), mtRows: { ...mtRows, "ama-bench": row(0, -5, 5) } }).default).toBe(
      "keep",
    );
    // A row nobody read never switches a stage off; the owner decides.
    expect(deferredDisposition({ mtDefault: "keep", rows: agentRows(), mtRows: { ...mtRows, locomo: null } }).default).toBe("owner");
    // A stage whose removal helps agent work goes to the owner even when gate M-T kept it.
    const better = agentRows({ "work-outcome.W1": row(8, 3, 12) });
    expect(deferredDisposition({ mtDefault: "keep", rows: better, mtRows: { "ama-bench": row(0, -5, 5) } })).toMatchObject({
      default: "owner",
      reason: expect.stringContaining("better on work-outcome.W1"),
    });
    expect(deferredDisposition({ mtDefault: "keep", rows: { "work-outcome.W1": null }, mtRows }).default).toBe("keep");
  });

  test("deferred_mt_evidence_pairs_each_arm_with_full_r_and_never_imputes", async () => {
    const routes = { answer: DMT_MODELS.answer, worker: DMT_MODELS.worker, simulator: DMT_MODELS.simulator };
    const work = (arm, value, ids = 12) => ({
      status: "completed",
      models: routes,
      inputTokens: 10,
      cacheReadTokens: 0,
      outputTokens: 1,
      report: {
        rows: {
          [arm]: Array.from({ length: ids }, (_, i) => ({ id: `p${i}/s1`, cluster: `p${i}`, W1: value, W2: 1, W3: 1, W6: 1, D: 1 })),
        },
      },
    });
    const life = (share) => ({
      status: "completed",
      models: { main: DMT_MODELS.answer, worker: DMT_MODELS.worker },
      inputTokens: 1,
      outputTokens: 1,
      seeds: [1, 2, 3].map((seed) => ({ seed, verifiedShare: share, snapshot: null })),
      summary: { seeds: 3, verifiedShare: share },
    });
    const reports = new Map([
      [dmtJobId("work-outcome", "full-r"), work("full-r", 0)],
      [dmtJobId("work-outcome", "RT-cues"), work("RT-cues", 1, 10)],
      [dmtJobId("multi-session-lifecycle", "full-r"), life(0.4)],
      [dmtJobId("multi-session-lifecycle", "RT-cues"), life(0.1)],
    ]);
    const mtEvidence = { beside: { leaveOneOut: { "RT-cues": { disposition: { default: "off" }, rows: {} } } } };
    const evidence = await buildDmtEvidence({ root: "/nonexistent", reports, mtEvidence });
    const cues = evidence.leaveOneOut["RT-cues"];
    expect(cues.rows["work-outcome.W1"].n).toBe(10);
    // W1 is a repeat-error rate: more of it without the cues is worse, so the estimate is negative.
    expect(cues.rows["work-outcome.W1"].models[0].estimate).toBe(-100);
    expect(cues.rows["lifecycle.R1"].models[0].estimate).toBeCloseTo(-30, 5);
    expect(cues.disposition.default).toBe("owner");
    expect(evidence.complete).toBe(false);
    for (const arm of DMT_LEAVE_ONE_OUTS.filter((id) => id !== "RT-cues"))
      expect(evidence.leaveOneOut[arm].disposition).toEqual({ default: "keep", reason: "no agent-work row was read" });
  });

  test("verified_share_reads_by_kind_and_delivery_channel", () => {
    const note = (id, status, kind = "fact") => ({ id, status, kind, generatedBy: "rehearsal", session: "s1" });
    const sessions = [
      { id: "s1", shown: new Set(["d"]), blocks: {} },
      { id: "s2", shown: new Set(["a", "b"]), blocks: { "fabric-probation": new Set(["a"]) } },
    ];
    const notes = [
      note("a", "verified"),
      note("b", "candidate"),
      note("c", "candidate"),
      note("d", "candidate"),
      note("e", "verified", "episode"),
    ];
    expect(verifiedByChannel(notes, sessions)).toEqual({
      fact: { probation: { writes: 1, verified: 1 }, recalled: { writes: 1, verified: 0 }, undelivered: { writes: 2, verified: 0 } },
    });
  });
});
