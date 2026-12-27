/**
 * Plan 221 Task 7: gate M-5's pairing, its offline readiness, and the evidence builder's readings on synthetic reports.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { assertM5NotRescored, buildM5Evidence, m5FamilyPair, m5PackEvidence, m5StoreBytes, m5UsedBytes } from "./m5-evidence.mjs";
import { assertM5JobsPaired, M5_GATE, M5_LONG_GATE, m5Jobs, m5StoreSizes } from "./sleep-gate.mjs";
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

describe("the amended Sleep rows (plan 223.1 Task 7)", () => {
  /** One pair per half and family; `full` maps a family to the packed store's bytes, no-Sleep's are 1200 before the layout and 1000 after. */
  const sizesOf = (full, confirm = full) =>
    ["recurring", "w", "scale"].flatMap((family) =>
      [
        ["dev", full],
        ["confirm", confirm],
      ].map(([half, bytes]) => ({
        id: `${family}-${half}`,
        family,
        half,
        noSleep: { kept: 1200, layout: 1000 },
        full: { kept: bytes[family], layout: bytes[family] },
      })),
    );
  const passing = {
    sizes: sizesOf({ recurring: 700, w: 900, scale: 1000 }),
    retrieval: { models: [{ ciLow: 0, ciHigh: 0 }] },
    answers: { compared: 40, differing: 0 },
    records: { compared: 200, differing: 0 },
  };
  const statusOf = (change, row) => m5PackEvidence({ ...passing, ...change }).verdicts[row].status;

  test("z3_fails_a_store_that_only_stays_the_same_size", () => {
    expect(statusOf({}, "Z3")).toBe("pass");
    // The old row passed equal bytes as non-inferior; the amended one does not, on either family that must shrink.
    expect(statusOf({ sizes: sizesOf({ recurring: 1000, w: 1000, scale: 1000 }) }, "Z3")).toBe("miss");
    expect(statusOf({ sizes: sizesOf({ recurring: 700, w: 901, scale: 1000 }) }, "Z3")).toBe("miss");
    expect(statusOf({ sizes: sizesOf({ recurring: 700, w: 900, scale: 1001 }) }, "Z3")).toBe("miss");
    // Each registered half counts: a good half does not carry a bad one, and one half alone is not a reading.
    expect(statusOf({ sizes: sizesOf({ recurring: 500, w: 500, scale: 500 }, { recurring: 950, w: 900, scale: 900 }) }, "Z3")).toBe("miss");
    expect(statusOf({ sizes: passing.sizes.filter((pair) => pair.half === "dev") }, "Z3")).toBe("missing");
    // Retrieval still has to hold at 2 points.
    expect(statusOf({ retrieval: { models: [{ ciLow: -2.1, ciHigh: 0 }] } }, "Z3")).toBe("miss");
    expect(statusOf({ retrieval: undefined }, "Z3")).toBe("missing");
  });

  test("the_layout_saving_stands_apart_from_sleeps", () => {
    const { recurring } = m5UsedBytes(sizesOf({ recurring: 1000, w: 1000, scale: 1000 }));
    expect(recurring.value).toBe(0);
    expect(recurring.halves.dev.layoutSaved).toBeCloseTo(16.67, 2);
  });

  test("z5_fails_on_one_different_answer", () => {
    expect(statusOf({}, "Z5")).toBe("pass");
    expect(statusOf({ answers: { compared: 40, differing: 1 } }, "Z5")).toBe("miss");
    expect(statusOf({ records: { compared: 200, differing: 1 } }, "Z5")).toBe("miss");
    // Comparing nothing finds no difference; that is not a pass.
    expect(statusOf({ answers: { compared: 0, differing: 0 } }, "Z5")).toBe("missing");
    expect(statusOf({ records: undefined }, "Z5")).toBe("missing");
  });

  test("a_phase_run_on_earlier_criteria_is_not_scored_again", () => {
    for (const gate of [M5_GATE, M5_LONG_GATE]) expect(() => assertM5NotRescored(repoJson(gate))).toThrow(/not scored again/);
    expect(() => assertM5NotRescored({ memoryModelCriteriaHash: "a" }, "a")).not.toThrow();
  });

  test("sleep_gate_reads_used_bytes_of_store_pairs_without_touching_them", async () => {
    const root = mkdtempSync(join(tmpdir(), "prism-m5-sizes-"));
    const dirs = ["no-sleep", "full"].map((arm) => join(root, arm));
    try {
      for (const [at, dir] of dirs.entries()) {
        mkdirSync(dir);
        const stores = await createSqliteMemoryStores({ path: join(dir, "rf3.sqlite") });
        const scope = { tenantId: "t", resourceId: "r", threadId: "default" };
        await stores.vectorStore.upsert(
          Array.from({ length: at === 0 ? 40 : 1 }, (_, sequence) => ({
            ...scope,
            id: `n${sequence}`,
            text: `note ${sequence} ${"word ".repeat(400)}`,
            embedding: [],
            sequence,
            createdAt: "2026-12-01T00:00:00.000Z",
          })),
        );
        await stores.close();
      }
      const bytes = () => dirs.map((dir) => Bun.hash(readFileSync(join(dir, "rf3.sqlite"))));
      const before = bytes();
      const pairs = { recurring: 1 };
      const [pair, ...rest] = await m5StoreSizes(root, { pairs });
      expect(rest).toEqual([]);
      expect([pair.id, pair.family]).toEqual(["rf3", "recurring"]);
      expect(pair.full.layout).toBeLessThan(pair.noSleep.layout);
      expect(bytes()).toEqual(before);
      // The registered halves need the whole family.
      await expect(m5StoreSizes(root)).rejects.toThrow(/1 store pairs, not the registered 12/);
      // A persona with one arm is refused, never read as a saving.
      unlinkSync(join(dirs[1], "rf3.sqlite"));
      await expect(m5StoreSizes(root, { pairs })).rejects.toThrow(/without both arms/);
    } finally {
      for (const dir of dirs) {
        for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
        rmdirSync(dir);
      }
      rmdirSync(root);
    }
  });
});
