import { describe, expect, test } from "bun:test";
import {
  assertCalibratedJudges,
  assertR3Gate,
  buildR3Manifest,
  calibratedPanel,
  preflightR3,
  R3_PERSONAS,
  R3_RERUN_PERSONAS,
  R3_ROUTE,
  r3Reading,
} from "./r3-reread.mjs";
import { screen209WorkArgv } from "./work-outcome/argv.mjs";
import { parseLiveArgs, workOutcomeOutputTokens, workOutcomeProtocol } from "./work-outcome/live.mjs";
import { runWorkOutcome } from "./work-outcome/run.mjs";

const PANEL = ["anthropic/claude-sonnet-5-5", "bedrock/global.amazon.ergo-1.0"];
const record = (kappa, passes = kappa >= 0.8) => ({
  kind: "claim-calibration-v1",
  plan: 222,
  panel: PANEL.map((ref) => ({ ref })),
  calibration: { kappaSupportedVsNot: kappa },
  threshold: 0.8,
  passesThreshold: passes,
});
const run = (judges, labels = { supported: 19, "partially-supported": 1, unsupported: 0, contradicted: 0 }) => ({
  status: "completed",
  report: {
    judges,
    rehearsalClaims: { "full-r": { sampled: 22, judged: 20, labels, unresolved: 2, uncited: 0 } },
  },
});

describe("plan 222 Task 2.1: R3 re-read", () => {
  test("r3_reads_calibrated_panel_only", () => {
    expect(() => calibratedPanel(record(0.651))).toThrow(/not calibrated/);
    expect(() => calibratedPanel({ ...record(0.9), passesThreshold: false })).toThrow(/not calibrated/);
    expect(() => calibratedPanel({ ...record(0.9), plan: 221 })).toThrow(/plan 222/);
    const panel = calibratedPanel(record(0.815));
    expect(panel.judges).toEqual(PANEL);
    // Gate M-3's uncalibrated panel is refused; the calibrated one reads, in any order.
    expect(() => r3Reading(run(["opencode-go/muse-spark-1.3-contributor", "opencode-go/deepseek-v4.1-flash"]), panel)).toThrow(
      /not the calibrated panel/,
    );
    expect(() => assertCalibratedJudges([PANEL[0]], panel)).toThrow(/not the calibrated panel/);
    const reading = r3Reading(run([...PANEL].reverse()), panel);
    expect(reading).toMatchObject({ judged: 20, unresolved: 2, panelCalibrated: true, pass: true });
    expect(reading.value).toBeCloseTo(0.95);
    expect(reading.wilsonLow95).toBeGreaterThan(0.75);
    expect(r3Reading(run(PANEL, { supported: 17, "partially-supported": 3 }), panel).pass).toBe(false);
    expect(() => r3Reading({ ...run(PANEL), status: "failed" }, panel)).toThrow(/not completed/);
  });

  test("r3_manifest_runs_gate_m3_personas_on_one_route_and_the_owner_gate_binds_it", async () => {
    const manifest = await buildR3Manifest();
    expect(manifest.jobs).toHaveLength(1);
    const [job] = manifest.jobs;
    expect(job).toMatchObject({ arm: "full-r", gate: "R3", subset: "dev", simulator: R3_ROUTE, worker: R3_ROUTE });
    expect(`${job.provider}/${job.model}`).toBe(R3_ROUTE);
    expect(job.judges.split(",")).toEqual(PANEL);
    expect([...job.personaIds].sort()).toEqual(["wa3", "wa5", "wa7", "wc1", "wc10", "wc4", "wc6"]);
    expect(preflightR3(manifest).refs).toEqual([...PANEL, R3_ROUTE].sort());
    expect(() => preflightR3({ ...manifest, jobs: [{ ...job, worker: "opencode-go/hy4-flash" }] })).toThrow(/R3Preflight/);
    const argv = screen209WorkArgv(job, { output: "out.json", maxInput: 1000 });
    expect(argv).toContain("--persona-ids");
    const options = parseLiveArgs(argv.slice(1));
    expect(options).toMatchObject({ gate: "R3", personaIds: [...R3_PERSONAS], worker: R3_ROUTE });
    expect(workOutcomeOutputTokens(options)).toBe(16_384);
    expect(workOutcomeProtocol(options, "p")).not.toBe(workOutcomeProtocol({ ...options, personaIds: ["wc6"] }, "p"));
    const gate = {
      kind: "memory-model-owner-gate",
      plan: "222",
      gate: "K-1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      task2_1: { approved: true, approvedBy: "owner", manifestHash: manifest.manifestHash, models: { route: R3_ROUTE, judges: PANEL } },
    };
    expect(assertR3Gate(gate, manifest)).toBe(gate);
    expect(() => assertR3Gate({ ...gate, task2_1: { ...gate.task2_1, manifestHash: "x" } }, manifest)).toThrow(/differs/);
    expect(() => assertR3Gate({ ...gate, task2_1: undefined }, manifest)).toThrow(/not approved/);
    expect(() =>
      assertR3Gate({ ...gate, task2_1: { ...gate.task2_1, models: { route: R3_ROUTE, judges: [PANEL[0], "opencode-go/x"] } } }, manifest),
    ).toThrow(/calibrated/);
  });

  test("only_personas_selects_the_named_personas", async () => {
    const report = await runWorkOutcome({ offline: true, arms: ["P"], onlyPersonas: ["wc6", "wa3"] });
    expect(report.personas.map((persona) => persona.id).sort()).toEqual(["wa3", "wc6"]);
    await expect(runWorkOutcome({ offline: true, arms: ["P"], onlyPersonas: ["wc6", "zz9"] })).rejects.toThrow(/--persona-ids/);
  });

  test("r3_rerun_manifest_runs_40_dev_personas_bound_to_task2_1_rerun_and_keeps_per_claim_verdicts", async () => {
    const manifest = await buildR3Manifest({ rerun: true });
    expect(manifest.personas).toHaveLength(40);
    expect(new Set(manifest.personas).size).toBe(40);
    expect(manifest.personas.filter((id) => id.startsWith("wc"))).toHaveLength(23);
    expect(manifest.personas.filter((id) => id.startsWith("wa"))).toHaveLength(17);
    expect(manifest.personas).toEqual([...R3_RERUN_PERSONAS]);
    expect(manifest.caps).toMatchObject({ concurrency: 4, wallTimeCapHours: 12, judgeCalls: 600 });
    expect(manifest.cashShareUsd).toBe(15);
    expect(manifest.summaryPath).toContain("runs-rerun");
    expect(manifest.journalPath).toContain("r3-rerun");

    const baseGate = {
      kind: "memory-model-owner-gate",
      plan: "222",
      gate: "K-1",
      memoryModelCriteriaHash: manifest.memoryModelCriteriaHash,
      task2_1: { approved: true, approvedBy: "owner", manifestHash: manifest.manifestHash, models: { route: R3_ROUTE, judges: PANEL } },
    };
    expect(() => assertR3Gate(baseGate, manifest, { rerun: true })).toThrow(/not approved/);
    const rerunGate = {
      ...baseGate,
      task2_1_rerun: {
        approved: true,
        approvedBy: "owner",
        manifestHash: manifest.manifestHash,
        models: { route: R3_ROUTE, judges: PANEL },
      },
    };
    expect(assertR3Gate(rerunGate, manifest, { rerun: true })).toBe(rerunGate);

    const panel = calibratedPanel(record(0.815));
    const claims = [{ id: "c1", persona: "wc6", type: "episode", cited: 2, citedNotes: 1, dropped: 0, label: "supported", verdicts: {} }];
    const reading = r3Reading(
      {
        status: "completed",
        report: {
          judges: PANEL,
          rehearsalClaims: {
            "full-r": {
              sampled: 1,
              judged: 1,
              unresolved: 0,
              uncited: 0,
              labels: { supported: 1, "partially-supported": 0, unsupported: 0, contradicted: 0 },
              byType: { episode: { sampled: 1, judged: 1, supported: 1 } },
              judgeFailures: { [PANEL[1]]: { verdict_needed: 1 } },
              citedNotes: 1,
              droppedCites: 0,
              claims,
            },
          },
        },
      },
      panel,
    );
    expect(reading.byType).toEqual({ episode: { sampled: 1, judged: 1, supported: 1 } });
    expect(reading.judgeFailures).toEqual({ [PANEL[1]]: { verdict_needed: 1 } });
    expect(reading.citedNotes).toBe(1);
    expect(reading.droppedCites).toBe(0);
    expect(reading.claims).toEqual(claims);
  });
});
