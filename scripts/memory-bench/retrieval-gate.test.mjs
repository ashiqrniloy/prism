import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { armFabricConfig, armRecallConfigHash, RT_ARMS } from "./retrieval-bench.mjs";
import {
  agentWorkNonInferior,
  assertMTPaired,
  assertOfflineExactRows,
  bandPropertyViolations,
  buildExecutableMTManifest,
  buildMTLiveEvidence,
  buildMTManifest,
  clusterOf,
  deliveryEntry,
  leaveOneOutDisposition,
  MT_BASE_ARMS,
  MT_DS_KEY,
  MT_EVIDENCE_FILE,
  MT_FALLBACK_ROUTES,
  MT_GATE,
  MT_GATE_ID,
  MT_LEAVE_ONE_OUTS,
  MT_LEGS,
  MT_LIVE_ARMS,
  MT_LOCOMO_EXTRA_ARMS,
  MT_RERUN_ROUTE,
  MT_RT_WORKTREE,
  MT_RT2_WORKTREE,
  MT_RT3_WORKTREE,
  MT_SUITE_ARMS,
  MT_TERRA_ROUTE,
  MT_WORKTREE,
  mtJobs,
  onDeepseekLeg,
  onFallbackRoute,
  onLeg,
  pairedEntry,
  pairRows,
  rankingBandViolations,
  rerunReportKey,
} from "./retrieval-gate.mjs";
import { frozenMemoryModelHash } from "./robustness.mjs";

const evidence = (rows) => ({ memoryModelCriteriaHash: frozenMemoryModelHash(), gate: MT_GATE_ID, partition: "dev", rows });

describe("gate M-T (plan 219.1 Task 9)", () => {
  test("gate_mt_offline_exact_rows_pass_before_paid_run", () => {
    const exact = { T3: { tests: { violations: { value: 0 } } }, T4: { tests: { parity: { value: "identical" } } } };
    expect(() => assertOfflineExactRows(evidence(exact))).not.toThrow();
    expect(() => assertOfflineExactRows(evidence({ ...exact, T3: { tests: { violations: { value: 1 } } } }))).toThrow(/T3 must be exact/);
    expect(() => assertOfflineExactRows(evidence({ ...exact, T4: { tests: { parity: { value: "differs" } } } }))).toThrow(
      /T4 must be exact/,
    );
    expect(() => assertOfflineExactRows(evidence({ T3: exact.T3 }))).toThrow(/T4 must be exact/);
  });

  test("gate_mt_arms_paired_on_identical_items", () => {
    const rows = (ids, ability = "a") => ids.map((id) => ({ id, ability, allRequired: true }));
    const pairs = pairRows(rows(["conv-1:1", "conv-2:1"]), rows(["conv-2:1", "conv-1:1"]), { block: "locomo" });
    expect(pairs.map((pair) => pair.cluster)).toEqual(["locomo/conv-1", "locomo/conv-2"]);
    expect(() => pairRows(rows(["conv-1:1", "conv-2:1"]), rows(["conv-1:1"]), { block: "locomo" })).toThrow(/identical items/);
    expect(() => pairRows(rows(["conv-1:1"]), rows(["conv-1:2"]))).toThrow(/identical items/);
    expect(() => pairRows(rows(["conv-1:1"]), rows(["conv-1:1"], "b"))).toThrow(/changed ability/);
    expect(clusterOf("lifecycle:3:alpha:cache")).toBe("lifecycle:3");
    expect(clusterOf("q-zh-2")).toBe("q-zh");
  });

  test("leave_one_out_non_inferior_turns_stage_off_by_default", () => {
    const entry = (ciLow) => ({ models: [{ model: "m", estimate: 0, ciLow, ciHigh: 3 }] });
    expect(leaveOneOutDisposition({ t1: entry(-1), w1: entry(-2) }).default).toBe("off");
    expect(leaveOneOutDisposition({ t1: entry(-1), w1: entry(-2.5) }).default).toBe("keep");
    expect(leaveOneOutDisposition({ t1: entry(-1), w1: null }).default).toBe("keep");
    expect(leaveOneOutDisposition({ t1: entry(0) }, { held: "owner reason" })).toEqual({
      default: "keep",
      reason: "held by the owner: owner reason",
    });
  });

  test("under the owner's cut a stage goes off on the QA rows only when RT holds on agent work", () => {
    const entry = (ciLow) => ({ models: [{ model: "m", estimate: 0, ciLow, ciHigh: 3 }] });
    const qaRows = { locomo: entry(-1), "ama-bench": entry(-1.5) };
    const held = agentWorkNonInferior({ W1: entry(-1), W2: entry(0), W3: entry(-2) });
    expect(held).toEqual({ nonInferior: true, reason: "W1–W3 non-inferior" });
    expect(leaveOneOutDisposition(qaRows, { agentWork: held, recheck: "plan 223 Task 0.5" })).toMatchObject({
      default: "off",
      recheck: "plan 223 Task 0.5",
    });
    const worse = agentWorkNonInferior({ W1: entry(-1), W2: entry(-3), W3: entry(0) });
    expect(worse).toEqual({ nonInferior: false, reason: "worse on W2" });
    expect(leaveOneOutDisposition(qaRows, { agentWork: worse }).default).toBe("keep");
    expect(agentWorkNonInferior({ W1: entry(0) })).toEqual({ nonInferior: false, reason: "W2, W3 missing" });
    // The QA rows still decide first: a removal that is worse there keeps the stage.
    expect(leaveOneOutDisposition({ locomo: entry(-3) }, { agentWork: held }).default).toBe("keep");
  });

  test("deferred jobs read `deferred`, and their rows leave the leave-one-out rule", async () => {
    const offline = evidence({ T3: { tests: { violations: { value: 0 } } }, T8: { tests: { p95: { value: 0.6 } } } });
    const gate = { live: { deferred: { to: "plan 223 Task 0.5", jobs: ["work-outcome.RT-cues", "multi-session-lifecycle.RT-cues"] } } };
    const built = await buildMTLiveEvidence({ reports: new Map(), offline, gate });
    expect(built.jobs["219.1-mt.hy4f.work-outcome.RT-cues"]).toBe("deferred");
    expect(built.jobs["219.1-mt.hy4f.work-outcome.RT-time"]).toBe("not-run");
    const cues = built.beside.leaveOneOut["RT-cues"];
    expect(cues.deferredRows).toEqual(["work-outcome", "multi-session-lifecycle"]);
    expect(cues.deferredTo).toBe("plan 223 Task 0.5");
    expect(Object.keys(cues.rows).some((row) => row.startsWith("work-outcome."))).toBe(false);
    expect(cues.lifecycle).toBeNull();
    expect(Object.keys(built.beside.leaveOneOut["RT-time"].rows).some((row) => row.startsWith("work-outcome."))).toBe(true);
    expect(built.deferred).toEqual({ to: "plan 223 Task 0.5", jobs: gate.live.deferred.jobs.slice().sort() });
  });

  test("paired entries are points, oriented so positive is better", () => {
    const pairs = [1, 2, 3, 4].map((n) => ({ id: `x${n}`, cluster: `c${n}`, ability: "a", base: { v: 0 }, arm: { v: n % 2 } }));
    expect(pairedEntry(pairs, (row) => row.v).models[0].estimate).toBe(50);
    expect(pairedEntry(pairs, (row) => row.v, { lowerIsBetter: true }).models[0].estimate).toBe(-50);
  });

  test("the T3 suite counts a prior that overtakes beyond the band", () => {
    expect(rankingBandViolations([{ relevance: 0.5 }, { relevance: 0.55 }], 0.1)).toBe(0);
    expect(rankingBandViolations([{ relevance: 0.3 }, { relevance: 0.5 }, { relevance: 0.45 }], 0.1)).toBe(2);
    expect(bandPropertyViolations({ trials: 500 }).violations).toBe(0);
  });

  test("every live leave-one-out is an RT arm with its own recall config", () => {
    const loos = MT_LIVE_ARMS.filter((arm) => arm.startsWith("RT-"));
    expect(loos).toHaveLength(7);
    for (const arm of Object.keys(MT_LEAVE_ONE_OUTS)) expect(RT_ARMS[arm]?.length).toBeGreaterThan(0);
    const hashes = Object.keys(RT_ARMS).map((arm) => armRecallConfigHash(armFabricConfig(arm, "lifecycle")));
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(armRecallConfigHash(armFabricConfig("RT", "exchange"))).toBe(armRecallConfigHash(armFabricConfig("full-r", "exchange")));
  });

  test("the live manifest pairs every suite on identical items, the base arms in the pinned worktree", () => {
    const jobs = assertMTPaired(mtJobs());
    expect(jobs).toHaveLength(Object.values(MT_SUITE_ARMS).flat().length + 1);
    // The base arms run in the e3ddea00 tree, the RT family in its own pinned tree (never the shared checkout).
    for (const job of jobs) expect(job.cwd).toBe(MT_BASE_ARMS.includes(job.arm) ? MT_WORKTREE : MT_RT_WORKTREE);
    const locomo = jobs.filter((job) => job.suite === "locomo" && job.arm.startsWith("RT-"));
    const rt = jobs.find((job) => job.id.endsWith("locomo.RT"));
    expect(new Set(locomo.map((job) => job.seedSnapshot))).toEqual(new Set([rt.writeSnapshot]));
    const ama = jobs.filter((job) => job.suite === "ama-bench" && job.arm.startsWith("RT-"));
    for (const job of ama) expect(job.args).toContain("--ingest-from");
    const broken = mtJobs().map((job) => (job.id.endsWith("locomo.RT-time") ? { ...job, maxOutputTokens: 1 } : job));
    expect(() => assertMTPaired(broken)).toThrow(/differ in more than the arm/);
    expect(() => assertMTPaired(mtJobs().filter((job) => !job.id.endsWith("ama-bench.RT")))).toThrow(/every arm once/);
    expect(jobs.indexOf(rt)).toBeLessThan(jobs.findIndex((job) => job.id.endsWith("locomo.RT-time")));
  });

  test("the live evidence keeps the offline rows and reads every leave-one-out against RT", async () => {
    const offline = evidence({ T3: { tests: { violations: { value: 0 } } }, T8: { tests: { p95: { value: 0.6 } } } });
    const built = await buildMTLiveEvidence({ reports: new Map(), offline, gate: { live: {} } });
    expect(built.rows.T3).toEqual(offline.rows.T3);
    expect(built.rows.T8.tests.p95).toEqual({ value: 0.6 });
    expect(built.rows.T8.tests["cue-share"]).toBeNull();
    for (const arm of [...MT_LIVE_ARMS.filter((id) => id.startsWith("RT-")), ...Object.keys(MT_LOCOMO_EXTRA_ARMS)])
      expect(built.beside.leaveOneOut[arm].disposition.default).toBe(arm.includes("+") ? "off" : "keep");
    expect(Object.values(built.jobs).every((status) => status === "not-run")).toBe(true);
  });

  test("a job filter names whole jobs or suites, never every RT-* arm by substring", async () => {
    // The real approved record, re-bound to this tree's manifest: a later criteria or harness change (plan 219.3's
    // amendment 22) moves the manifest hash, and the filter is what this test reads, not the approval.
    const manifest = await buildMTManifest();
    const record = JSON.parse(readFileSync(MT_GATE, "utf8"));
    const gateRecord = {
      ...record,
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      live: { ...record.live, manifestHash: manifest.manifestHash },
    };
    const offline = JSON.parse(readFileSync(MT_EVIDENCE_FILE, "utf8"));
    const evidenceRecord = { ...offline, memoryModelCriteriaHash: manifest.memoryModelCriteriaHash };
    const pick = async (only) =>
      (await buildExecutableMTManifest({ only, gateRecord, evidenceRecord })).jobs.map((job) => `${job.suite}.${job.arm}`);
    expect(await pick("work-outcome.RT")).toEqual(["work-outcome.RT"]);
    expect((await pick("ama-bench")).every((id) => id.startsWith("ama-bench."))).toBe(true);
    expect((await pick("ama-bench")).length).toBe(MT_SUITE_ARMS["ama-bench"].length);
  });

  test("the DeepSeek leg answers with deepseek-v4.1-flash, never judges with it, and keeps its own ids and cache", () => {
    for (const job of mtJobs()) {
      const moved = onDeepseekLeg(job);
      const text = JSON.stringify(moved);
      expect(text).not.toContain("opencode-go");
      expect(moved.id).toBe(job.id.replace(".hy4f.", `.${MT_DS_KEY}.`));
      expect(moved.model).toBe("deepseek/deepseek-v4.1-flash");
      expect(text).not.toMatch(/deepseek-v4\.1-flash-(fast|ultrafast)|hy4|muse/);
      expect(moved.cwd).toBe(job.cwd);
      if (moved.judges) expect(moved.judges).toBe("commandcode/z-ai/glm-5.3-flash,commandcode/Qwen/Qwen3.7-Plus");
      if (moved.worker) expect(moved.worker).toBe("commandcode/deepseek/deepseek-v4.1-flash");
      for (const key of ["answersDir", "judgeCacheDir", "writeSnapshot", "seedSnapshot"])
        if (job[key]) expect(moved[key]).toBe(job[key].replace(".cache/memory-bench/219.1/", `.cache/memory-bench/219.1/${MT_DS_KEY}/`));
      const ingest = (args) => args?.find((_arg, i) => /^--(share-ingest|ingest-from)$/.test(args[i - 1] ?? ""));
      if (ingest(job.args)) expect(ingest(moved.args)).toContain(`/${MT_DS_KEY}/`);
    }
  });

  test("the Haiku leg answers with Claude Haiku 5.5 and judges on the Codex grant, never with the answer model", () => {
    for (const job of mtJobs()) {
      const moved = onLeg(job, MT_LEGS.haiku);
      expect(JSON.stringify(moved)).not.toContain("opencode-go");
      expect(moved.id).toBe(job.id.replace(".hy4f.", ".h55."));
      expect(`${moved.provider}/${moved.model}`).toBe("anthropic/claude-haiku-5-5");
      if (moved.judges) expect(moved.judges).toBe("openai-codex/gpt-6.1-terra,bedrock/global.amazon.ergo-1.0");
      if (moved.worker) expect(moved.worker).toBe("anthropic/claude-haiku-5-5");
      expect(moved.cwd).toBe(job.cwd);
    }
  });

  test("a pair reads inside one leg: DeepSeek when both arms ran there, else OpenCode Go", async () => {
    const offline = evidence({ T3: { tests: { violations: { value: 0 } } }, T8: { tests: { p95: { value: 0.6 } } } });
    const ama = (id) => ({ id, status: "failed" });
    const reports = new Map([
      ["219.1-mt.dsf.ama-bench.RT", ama("ds-rt")],
      ["219.1-mt.dsf.ama-bench.RT-context", ama("ds-ctx")],
      ["219.1-mt.hy4f.ama-bench.RT", ama("go-rt")],
      ["219.1-mt.hy4f.ama-bench.RT-cues", ama("go-cues")],
    ]);
    const gate = { live: { deepseekLeg: { jobs: ["ama-bench.RT", "ama-bench.RT-context"] } } };
    const built = await buildMTLiveEvidence({ reports, offline, gate });
    expect(built.legs["ama-bench.RT-context:RT"]).toBe("commandcode/deepseek/deepseek-v4.1-flash");
    expect(built.legs["ama-bench.RT-cues:RT"]).toBe("opencode-go/hy4-flash");
    expect(built.legs["ama-bench.RT:full-r"]).toBe("opencode-go/hy4-flash");
    expect(built.jobs["219.1-mt.dsf.ama-bench.RT"]).toBe("failed");
    expect(built.jobs["219.1-mt.dsf.ama-bench.RT-context"]).toBe("failed");
  });

  test("the fallback moves every route of a job to Command Code and keeps the shared stores", () => {
    for (const job of mtJobs()) {
      const moved = onFallbackRoute(job);
      const text = JSON.stringify(moved);
      expect(text).not.toContain("opencode-go");
      const refs = text.match(/(?<![\w./])commandcode\/[\w.-]+\/[\w.-]+/g) ?? [];
      for (const ref of refs) expect(MT_FALLBACK_ROUTES).toContain(ref);
      expect(moved.id).toBe(job.id);
      expect(moved.seedSnapshot).toBe(job.seedSnapshot);
      expect(moved.writeSnapshot).toBe(job.writeSnapshot);
      if (job.answersDir) expect(moved.answersDir).not.toBe(job.answersDir);
    }
  });
});

describe("gate M-T row T9 (owner, 2026-12-05)", () => {
  // Two sessions per persona; RT shows less of what the returning session needs in two personas.
  const base = ["wa1:s2", "wa1:s3", "wa2:s2", "wa2:s3", "wa3:s2", "wa3:s3"].map((id) => ({ id, D: 1 }));
  test("session-start delivery is paired per session, clustered by persona, in points", () => {
    const entry = deliveryEntry(base, base);
    expect([entry.n, entry.clusters, entry.models[0].estimate]).toEqual([6, 3, 0]);
  });
  test("a small-store delivery loss reads below the non-inferiority margin", () => {
    const worse = base.map((row) => (row.id.endsWith("s3") ? { ...row, D: 0.5 } : row));
    const entry = deliveryEntry(base, worse);
    expect(entry.models[0].estimate).toBe(-25);
    expect(entry.models[0].ciLow).toBeLessThan(-2);
  });
});

describe("gate M-T Haiku rerun leg (owner, 2026-12-05)", () => {
  test("RT jobs on the rerun leg run from rt2-tree; base arms keep the base tree", () => {
    const leg = MT_LEGS[MT_RERUN_ROUTE];
    const jobs = mtJobs().filter((job) => job.suite === "work-outcome" && ["RT", "full-r"].includes(job.arm));
    const moved = Object.fromEntries(jobs.map((job) => [job.arm, onLeg(job, leg)]));
    expect(moved.RT.cwd).toBe(MT_RT2_WORKTREE);
    expect(moved["full-r"].cwd).toBe(MT_WORKTREE);
    expect(moved.RT.id).toContain(".h55r.");
    expect(moved.RT.provider).toBe("anthropic");
  });
  test("a completed rerun job is read in place of the job it supersedes, and only that job", () => {
    const has = (id) => id === "219.1-mt.h55r.work-outcome.RT";
    expect(rerunReportKey(has, "h55", "work-outcome", "RT")).toBe("h55r");
    expect(rerunReportKey(has, "h55", "work-outcome", "full-r")).toBe("h55");
    expect(rerunReportKey(has, "dsf", "work-outcome", "RT")).toBe("dsf");
  });
});

describe("gate M-T terra LoCoMo leg (owner, 2026-12-05)", () => {
  test("both arms answer on terra from the Haiku leg's stores; RT from rt3-tree; terra never judges", () => {
    const leg = MT_LEGS[MT_TERRA_ROUTE];
    const jobs = mtJobs().filter((job) => job.suite === "locomo" && ["RT", "full-r"].includes(job.arm));
    const moved = Object.fromEntries(jobs.map((job) => [job.arm, onLeg(job, leg)]));
    expect(moved.RT.cwd).toBe(MT_RT3_WORKTREE);
    expect(moved["full-r"].cwd).toBe(MT_WORKTREE);
    for (const arm of ["RT", "full-r"]) {
      expect(moved[arm].id).toBe(`219.1-mt.t61.locomo.${arm}`);
      expect(`${moved[arm].provider}/${moved[arm].model}`).toBe("openai-codex/gpt-6.1-terra");
      expect(moved[arm].judges.split(",")).toEqual(["anthropic/claude-haiku-5-5", "bedrock/global.amazon.ergo-1.0"]);
      expect(moved[arm].writeSnapshot).toBeUndefined();
    }
    expect(moved.RT.seedSnapshot).toBe(".cache/memory-bench/219.1/h55/rt/locomo");
    expect(moved["full-r"].seedSnapshot).toBe(".cache/memory-bench/219.1/h55/full-r/locomo");
  });
});
