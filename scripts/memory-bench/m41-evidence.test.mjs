/**
 * Plan 220.1 Task 12: gate M-4.1's verdict per capability from paired reports, and the prechecks a paid run needs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildM41Evidence, m41External, m41JobIdOf, m41Outcome } from "./m41-evidence.mjs";
import { assertM41Prechecks, M41_PRECHECKS, m41PrecheckIdentity } from "./nondeclarative-gate-41.mjs";
import { memoryModelGateVerdict } from "./robustness.mjs";

const repoJsonFile = (path) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));

const counters = {};
/** One family job report: `rows[family][arm]`, 8 personas of `sessions` opportunities each, values from `value(p, s)`. */
function familyJob(leg, family, arm, metric, value, { extra = {}, personas = [] } = {}) {
  const rows = [];
  for (let p = 0; p < 8; p++)
    for (let s = 0; s < 4; s++)
      rows.push({
        id: `${family[0]}${p}/s${s}`,
        cluster: `${family[0]}${p}`,
        family,
        role: { enforcement: "pressure", scale: "procedure", acquisition: "test" }[family],
        reached: true,
        [metric]: value(p, s),
        success: metric === "RF" ? 1 - value(p, s) : value(p, s),
        tokens: 1000,
        counters,
        ...extra,
      });
  return [
    `220.1-m41.${leg}.${family}.${arm}`,
    {
      status: "completed",
      arm,
      family,
      inputTokens: 90_000,
      outputTokens: 10_000,
      report: { rows: { [family]: { [arm]: rows } }, personas },
    },
  ];
}

describe("gate M-4.1 evidence", () => {
  test("m41_verdict_per_capability_from_paired_reports", async () => {
    // Savant: +enforce honours every pressure session RT misses half of (a gain); Haiku: +procedural equals RT.
    const reports = new Map([
      familyJob("sv", "enforcement", "RT", "honoured", (_p, s) => (s % 2 ? 1 : 0)),
      familyJob("sv", "enforcement", "+enforce", "honoured", () => 1, {
        extra: { falseAsks: 0 },
        personas: Array.from({ length: 8 }, (_, i) => ({ id: `e${i}`, afterPlant: { triggers: { verified: i < 6 ? 1 : 0 } } })),
      }),
      familyJob("h55", "scale", "RT", "procedureFirstAttempt", (p) => (p % 2 ? 1 : 0)),
      familyJob("h55", "scale", "+procedural", "procedureFirstAttempt", (p) => (p % 2 ? 1 : 0)),
      // Acquisition: +lessons makes the failing command recur more often than RT (a regression).
      familyJob("h55", "acquisition", "RT", "RF", () => 0),
      familyJob("h55", "acquisition", "+lessons", "RF", () => 1),
    ]);
    const evidence = await buildM41Evidence({ reports });
    expect(evidence.gate).toBe("M-4.1");
    // Each leg is one model entry: N1 reads Savant only, N4 Haiku only.
    expect(evidence.rows.N1.tests.honoured.models.map((model) => model.leg)).toEqual(["sv"]);
    expect(evidence.rows.N1.tests.honoured.models[0].estimate).toBe(50);
    expect(evidence.rows.N4.tests["first-attempt"].models.map((model) => model.leg)).toEqual(["h55"]);
    expect(evidence.rows.N3.tests.capture).toEqual({ value: 0.75, legs: { sv: { personas: 8, captured: 6, rate: 0.75 } } });
    const verdict = memoryModelGateVerdict("M-4.1", evidence, { partition: "dev" });
    const status = Object.fromEntries(verdict.rows.map((row) => [row.row, row.status]));
    expect(status.N1).toBe("pass");
    expect(status.N4).toBe("miss");
    expect(status.N7).toBe("miss");
    expect(status.N6).toBe("missing");
    expect(verdict.status).toBe("miss");
    // Recommendations follow each row's registered rule.
    expect(evidence.recommendations.N1.outcome).toBe("gain");
    expect(evidence.recommendations.N1.rule).toMatch(/^gain: keep/);
    expect(evidence.recommendations.N4.outcome).toBe("no-gain");
    expect(evidence.recommendations.N4.rule).toMatch(/^no-gain: keep off/);
    expect(evidence.recommendations.N7.outcome).toBe("regress");
    expect(evidence.recommendations.N7.rule).toMatch(/^regress: change/);
    expect(evidence.recommendations.N6.outcome).toBe("unmeasured");
    expect(m41Outcome("N3", evidence.rows.N3)).toBe("pass");
    // Evidence carries ids, counts and scores only.
    expect(JSON.stringify(evidence)).not.toMatch(/"(text|content|opening|args)"/);
    expect(m41JobIdOf("run-220.1-m41-220.1-m41.sv.scale.+all-41-1234567.json")).toBe("220.1-m41.sv.scale.+all-41");
  });

  test("m41_external_suites_read_as_paired_general_memory", () => {
    // AMA-Bench: 6 episodes x 4 questions; memory off answers nothing, RT half, +all-41 three quarters; Mem0 a quarter.
    const ama = (arm, score) => [
      `220.1-m41.h55.ama-bench.${arm}`,
      {
        status: "completed",
        summary: { accuracy: 0, questions: 24 },
        episodes: Array.from({ length: 6 }, (_, e) => ({
          episode_id: `ep${e}`,
          questions: Array.from({ length: 4 }, (_, q) => ({ question_uuid: `ep${e}q${q}`, score: score(q) })),
        })),
      },
    ];
    const external = m41External(
      new Map([
        ama("memory-off", () => 0),
        ama("RT", (q) => (q < 2 ? 1 : 0)),
        ama("+all-41", (q) => (q < 3 ? 1 : 0)),
        ama("mem0", (q) => (q < 1 ? 1 : 0)),
        [
          "220.1-m41.h55.frontiermemory.RT",
          {
            status: "completed",
            score: { passed: 1, valid: 2 },
            trials: [
              { task: "t1", valid: true, passed: true },
              { task: "t2", valid: true, passed: false },
            ],
          },
        ],
      ]),
    );
    expect(external["ama-bench"].pairs["RT:memory-off"]).toMatchObject({ n: 24, clusters: 6, estimate: 50 });
    expect(external["ama-bench"].pairs["+all-41:RT"].estimate).toBe(25);
    expect(external["ama-bench"].pairs["RT:mem0"].estimate).toBe(25);
    // A suite with one arm reports its arm and no pairs.
    expect(external.frontiermemory.arms.RT.score).toEqual({ passed: 1, valid: 2 });
    expect(external.frontiermemory.pairs["RT:memory-off"]).toBeNull();
  });

  test("m41_offline_and_prechecks_pass_before_paid_run", async () => {
    // The committed activation record passed on this checkout's inputs; a paid job reads it before anything else.
    const activation = repoJsonFile(M41_PRECHECKS.activation);
    expect(activation.pass).toBe(true);
    const identity = await m41PrecheckIdentity();
    expect(() => assertM41Prechecks({ pilot: true, records: { activation }, identity })).not.toThrow();
    // Without a passing headroom record the gate phase refuses.
    expect(() => assertM41Prechecks({ records: { activation }, identity })).toThrow(/headroom precheck record is missing/);
  });
});
