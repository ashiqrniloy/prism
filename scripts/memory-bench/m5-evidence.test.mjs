/**
 * Plan 221 Task 7: gate M-5's pairing, its offline readiness, and the evidence builder's readings on synthetic reports.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildM5Evidence, m5FamilyPair, m5StoreBytes } from "./m5-evidence.mjs";
import { assertM5JobsPaired, M5_GATE, m5Jobs } from "./sleep-gate.mjs";
import { runM41 } from "./work-outcome/m41-run.mjs";
import { M5_ARMS, M5_WORK_ARMS } from "./work-outcome/memory-arms.mjs";

const repoJson = (path) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));

describe("gate M-5 (plan 221 Task 7)", () => {
  test("gate_m5_arms_paired_on_identical_items", () => {
    for (const phase of ["smoke", "gate", "rerun", "rerun2"]) {
      const jobs = m5Jobs({ phase });
      expect(() => assertM5JobsPaired(jobs)).not.toThrow();
      const suites = new Set(jobs.filter((job) => job.kind !== "m3-script").map((job) => job.suite));
      for (const suite of suites)
        expect(
          jobs
            .filter((job) => job.suite === suite)
            .map((job) => job.arm)
            .sort(),
        ).toEqual([...M5_ARMS].sort());
    }
    // The re-run (follow-up 4) is the gate's jobs on its own tree and ids: nothing else differs.
    const strip = ({ id: _id, cwd: _cwd, phase: _phase, ...rest }) => rest;
    expect(m5Jobs({ phase: "rerun" }).map(strip)).toEqual(m5Jobs({ phase: "gate" }).map(strip));
    expect(m5Jobs({ phase: "rerun2" }).map(strip)).toEqual(m5Jobs({ phase: "gate" }).map(strip));
    expect(m5Jobs({ phase: "rerun2" }).every((job) => job.id.startsWith("221-m5r2.") && job.cwd.endsWith("/m5r2-tree"))).toBe(true);
    expect(m5Jobs({ phase: "rerun" }).every((job) => job.id.startsWith("221-m5r.") && job.cwd.endsWith("/m5r-tree"))).toBe(true);
    // An arm that changes anything beyond the arm (here the personas) is refused.
    const jobs = m5Jobs();
    const tampered = jobs.map((job) => (job.arm === "full" && job.suite === "acquisition" ? { ...job, personaLimit: 1 } : job));
    expect(() => assertM5JobsPaired(tampered)).toThrow(/M5Pairing/);
    // The arms differ only by Sleep: `full` is `no-sleep` plus the sleep component.
    const { sleep, ...rest } = M5_WORK_ARMS.full;
    expect(sleep).toEqual({ model: "$worker" });
    expect(rest).toEqual({ ...M5_WORK_ARMS["no-sleep"] });

    // The readers pair on identical ids only: an id one arm lacks is reported unpaired, never compared.
    const rows = (values) => values.map((value, index) => ({ id: `s${index}`, cluster: `p${index % 3}`, success: value }));
    const reports = new Map([
      ["221-m5.h55.scale.no-sleep", { status: "completed", report: { rows: { scale: { "no-sleep": rows([0, 1, 0, 1, 0, 1]) } } } }],
      [
        "221-m5.h55.scale.full",
        {
          status: "completed",
          report: { rows: { scale: { full: [...rows([1, 1, 1, 1, 0, 1]), { id: "extra", cluster: "p9", success: 1 }] } } },
        },
      ],
    ]);
    const pair = m5FamilyPair(reports, "scale", "success");
    expect(pair.models[0].n).toBe(6);
    expect(pair.models[0].estimate).toBeCloseTo((5 / 6 - 3 / 6) * 100, 1);
  });

  test("m5_offline_rows_pass_before_paid_run", async () => {
    // Task 6's offline Sleep probes passed on this checkout's fixtures.
    const probes = repoJson("docs/_evidence/memory-bench/221/sleep-probes.json");
    expect(probes.summary.errors).toBe(0);
    expect(probes.summary.verdicts.works).toBe(probes.summary.probes);
    // The owner's gate record names the per-run Sleep budget Z4 reads.
    const gate = repoJson(M5_GATE);
    expect(gate.budget.perSleepRun.calls).toBeGreaterThan(0);

    // Offline (scripted models), one acquisition persona: `full` sleeps every third session, `no-sleep` never does.
    const result = await runM41({ families: ["acquisition"], arms: ["no-sleep", "full"], personaLimit: 1 });
    const full = result.personas.find((persona) => persona.arm === "full");
    const off = result.personas.find((persona) => persona.arm === "no-sleep");
    expect(off.sleep).toBeUndefined();
    expect(full.sleep.sleeps).toBe(2);
    expect(full.sleep.failed).toBe(0);
    expect(full.sleep.passes).toBeGreaterThan(0);
    expect(full.storeBytes).toBeGreaterThan(0);
    expect(off.storeBytes).toBeGreaterThan(0);
    // The report carries counts only: no note text, no reason that is not a short code.
    for (const pass of full.sleep.perPass)
      expect(Object.keys(pass).every((key) => typeof pass[key] !== "string" || /^[\w.:-]{1,60}$/.test(pass[key]))).toBe(true);

    // The evidence builder reads Z3 and Z4 from those reports.
    const body = (arm) => ({
      status: "completed",
      report: { rows: { acquisition: { [arm]: result.rows.acquisition[arm] } }, personas: result.personas.filter((p) => p.arm === arm) },
    });
    const reports = new Map([
      ["221-m5.h55.acquisition.no-sleep", body("no-sleep")],
      ["221-m5.h55.acquisition.full", body("full")],
    ]);
    const evidence = await buildM5Evidence({ reports });
    expect(evidence.rows.Z4.tests.calls.value).toBeLessThanOrEqual(evidence.rows.Z4.tests.calls.budget);
    expect(evidence.rows.Z1.tests["cross-session"].metrics["acquisition.success"]).toBeDefined();
    expect(m5StoreBytes(reports, ["acquisition"]).models[0].n).toBe(1);
    expect(JSON.stringify(evidence)).not.toMatch(/"text"/);
  }, 300_000);
});
