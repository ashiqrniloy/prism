/** Plan 223 Task 1: the pooled agent-work score and the three-way report (docs/_evidence/memory-bench/223/final/design.md, sections 2 and 3). */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fullProductReport, POOLED_ROWS, POOLED_SEED, pairedWorkRows, pooledAgentWork } from "./pooled-work.mjs";
import { comparePaired, partitionPersonas } from "./work-outcome/metrics.mjs";

const RUNS = new URL("../../docs/_evidence/memory-bench/223/deferred-mt/runs/", import.meta.url);
const DEV = [...partitionPersonas("coding", "dev"), ...partitionPersonas("assistant", "dev")];
const NAMED = ["W1", "W2", "W3", "W4", "W6", "QA"];
const PERSONAS = Array.from({ length: 20 }, (_, i) => `p${i}`);

/** Two scored sessions per persona. `edit(row, personaIndex, session)` changes one arm. */
const work = (edit = () => {}, personas = PERSONAS) =>
  personas.flatMap((cluster, i) =>
    [0, 1].map((session) => {
      const row = {
        id: `${cluster}/s${session}`,
        cluster,
        failureCode: null,
        W1: (i + session) % 2,
        W2: 0.5,
        W3: 0.5,
        W4: 2,
        W6: (i + session) % 2,
      };
      edit(row, i, session);
      return row;
    }),
  );
const qa = (value) => Array.from({ length: 24 }, (_, i) => ({ id: `q${i}`, cluster: `c${i % 12}`, value: value(i) }));
const suite = (candidate = (i) => i % 2) => ({
  base: qa((i) => i % 2),
  candidate: qa(candidate),
  expectedIds: qa(() => 0).map((row) => row.id),
});
const report = (over = {}) =>
  fullProductReport({
    base: work(),
    candidate: work(),
    expectedPersonas: PERSONAS,
    suites: { QA: suite() },
    namedRows: NAMED,
    marginPoints: 2,
    iterations: 1000,
    ...over,
  });
/** Every persona moves by the same amount on every pooled row: W1 and W3 are lower-is-better. */
const shift = (points) => (row) => {
  row.W1 -= points / 100;
  row.W2 += points / 100;
  row.W3 -= points / 100;
  row.W6 += points / 100;
};
const run = (arm) => {
  const file = readdirSync(RUNS).filter((name) => new RegExp(`^run-.*work-outcome\\.${arm}-\\d+\\.json$`).test(name));
  expect(file).toHaveLength(1);
  return JSON.parse(readFileSync(new URL(file[0], RUNS), "utf8"));
};

describe("full product report", () => {
  test("full_product_non_inferior_report_rows", () => {
    const equal = report();
    expect(equal.outcome).toBe("pass");
    expect(equal.pooled.estimate).toBe(0);
    expect(equal.rows.map((row) => row.row)).toEqual(NAMED);
    for (const row of equal.rows) {
      expect(row).toMatchObject({ worse: false, pHolm: 1 });
      expect(row.nonInferiorRegistered).toBe(row.row === "W4" ? null : true);
    }
    expect(equal.rows.find((row) => row.row === "W4")).toMatchObject({ unit: "requests", withinRelativeIncrease: true });
    expect(equal).toMatchObject({ marginPoints: 2, registeredPoints: 2, seed: POOLED_SEED });

    // Better on every row, with the lower-is-better rows oriented the right way round.
    const better = report({ candidate: work(shift(4)) });
    expect(better.outcome).toBe("pass");
    expect(better.pooled.estimate).toBeCloseTo(4, 9);
    // A certain loss is harm.
    const worse = report({ candidate: work(shift(-4)) });
    expect(worse.outcome).toBe("harm");
    expect(worse.pooled.ci95[1]).toBeLessThan(0);
    expect(worse.reasons).toContain("pooled-score-below-zero");
  });

  test("a_noisy_equal_product_is_not_decided_at_a_tight_margin_and_passes_a_wide_one", () => {
    const noisy = work((row, i) => {
      row.W6 += i % 2 ? 0.2 : -0.2;
    });
    const tight = report({ candidate: noisy, marginPoints: 1 });
    expect(tight.pooled.estimate).toBeCloseTo(0, 9);
    expect(tight).toMatchObject({ outcome: "not-decided", reasons: ["pooled-lower-bound-under-margin"] });
    expect(report({ candidate: noisy, marginPoints: 10 }).outcome).toBe("pass");
  });

  test("one_worse_row_is_harm_even_when_the_pooled_score_gains", () => {
    const mixed = report({
      candidate: work((row) => {
        row.W2 += 0.5;
        row.W3 += 0.2;
      }),
    });
    expect(mixed.pooled.ci95[0]).toBeGreaterThan(0);
    expect(mixed).toMatchObject({ outcome: "harm", reasons: ["row-worse:W3"] });
    expect(mixed.rows.find((row) => row.row === "W3").nonInferiorRegistered).toBe(false);
    const lost = suite(() => 0);
    expect(report({ suites: { QA: lost } }).outcome).toBe("pass");
    // The line above is a limit of the rule, kept visible: 6 of 12 clusters move, so p cannot go below 2/64 and Holm over six
    // rows never calls a 50-point loss worse. The registered 2-point reading beside it does show it.
    expect(report({ suites: { QA: lost } }).rows.at(-1)).toMatchObject({ estimate: -50, nonInferiorRegistered: false, worse: false });
    const wide = (rows) => rows.map((row) => ({ ...row, cluster: row.id }));
    expect(report({ suites: { QA: { ...lost, base: wide(lost.base), candidate: wide(lost.candidate) } } })).toMatchObject({
      outcome: "harm",
      reasons: ["row-worse:QA"],
    });
    // W4 is outside the pooled score and still guarded.
    expect(report({ candidate: work((row) => void (row.W4 = 3)) })).toMatchObject({ outcome: "harm", reasons: ["row-worse:W4"] });
  });

  test("worse_is_read_after_holm_over_the_named_rows", () => {
    // 6 of 20 personas lose on W3: raw p = 2/64 = 0.03 is under 0.05, and 0.19 after Holm over six rows is not.
    const candidate = work((row, i) => {
      if (i < 6) row.W3 += 0.1;
    });
    const six = report({ candidate });
    const row = six.rows.find((entry) => entry.row === "W3");
    expect(row.p).toBeCloseTo(0.03125, 9);
    expect(row.pHolm).toBeCloseTo(6 * 0.03125, 9);
    expect(row.worse).toBe(false);
    const alone = report({ candidate, namedRows: ["W3"], suites: {} });
    expect(alone.rows[0].worse).toBe(true);
  });

  test("a_sure_loss_inside_the_margin_is_harm_not_pass", () => {
    const small = report({ candidate: work(shift(-1)), marginPoints: 5 });
    expect(small.pooled.ci95[0]).toBeGreaterThan(-5);
    expect(small).toMatchObject({ outcome: "harm", withinMargin: true });
  });

  test("rounding_residue_is_neither_harm_nor_a_miss_of_the_margin", () => {
    // +10, -30 and +20 points cancel; in floating point the sum is -1.8e-15.
    const zero = report({
      namedRows: ["W1"],
      suites: {},
      candidate: work((row) => {
        row.W2 += 0.1;
        row.W3 += 0.3;
        row.W1 -= 0.2;
      }),
    });
    expect(zero.pooled).toMatchObject({ estimate: 0, ci95: [0, 0] });
    expect(zero.outcome).toBe("pass");
    // A loss of exactly the margin is within it.
    const edge = report({ namedRows: ["W1"], suites: {}, candidate: work((row) => void (row.W6 -= 0.08)) });
    expect(edge).toMatchObject({ outcome: "harm", withinMargin: true });
  });

  test("a_pooled_row_outside_the_guard_and_a_row_with_too_few_clusters_are_marked", () => {
    const hidden = report({
      namedRows: ["W1"],
      suites: {},
      candidate: work((row) => {
        row.W2 += 0.5;
        row.W3 += 0.3;
      }),
    });
    expect(hidden).toMatchObject({ outcome: "pass", unguardedPooledRows: ["W2", "W3", "W6"] });
    expect(report().unguardedPooledRows).toEqual([]);
    const few = suite(() => 0);
    const three = (rows) => rows.map((row, i) => ({ ...row, cluster: `c${i % 3}` }));
    const blind = report({ suites: { QA: { ...few, base: three(few.base), candidate: three(few.candidate) } } }).rows.at(-1);
    expect(blind).toMatchObject({ row: "QA", estimate: -50, worse: false, canReadWorse: false });
    expect(report().rows.every((row) => row.canReadWorse)).toBe(true);
  });

  test("ties_between_fractional_scores_are_counted", () => {
    // Per-cluster changes, in thirds: +1 four times, -2 seven times. Every sign pattern with an equal sum is a tie.
    const thirds = [1, 1, 1, 1, -2, -2, -2, -2, -2, -2, -2];
    const items = (value) => thirds.map((d, i) => ({ id: `q${i}`, cluster: `c${i}`, value: value(d) }));
    const base = items((d) => (d < 0 ? 2 / 3 : 1 / 3));
    const candidate = items((d) => (d < 0 ? 2 / 3 : 1 / 3) + d / 3);
    let extreme = 0;
    for (let i = 0; i < 2 ** thirds.length; i++)
      if (Math.abs(thirds.reduce((sum, d, j) => sum + ((i >> j) & 1 ? d : -d), 0)) >= 10) extreme++;
    const row = report({ namedRows: ["QA"], suites: { QA: { base, candidate, expectedIds: base.map((item) => item.id) } } }).rows[0];
    expect(row.p).toBe(extreme / 2 ** thirds.length);
    expect(row.estimate).toBeCloseTo(-1000 / 33, 9);
  });

  test("the_margin_and_named_rows_have_no_default", () => {
    for (const marginPoints of [undefined, null, 0, -2, Number.NaN, "2", 101]) expect(() => report({ marginPoints })).toThrow(/margin/);
    for (const namedRows of [undefined, [], ["W1", "W1"]]) expect(() => report({ namedRows })).toThrow(/named rows/);
    // A row that is named and not measured, or measured and not named, is refused, never skipped.
    expect(() => report({ suites: {} })).toThrow(/QA/);
    expect(() => report({ namedRows: ["W1", "W2"] })).toThrow(/QA/);
  });
});

describe("missing data fails closed", () => {
  const refuse = (over, message) => expect(() => report(over)).toThrow(message);
  test("a_persona_or_session_missing_from_one_arm_or_both_is_refused", () => {
    const short = work().filter((row) => row.cluster !== "p3");
    refuse({ candidate: short }, /p3/);
    refuse({ base: short, candidate: short }, /p3/);
    refuse({ expectedPersonas: undefined }, /expected personas/);
    refuse({ expectedPersonas: PERSONAS.slice(1) }, /p0/);
    // A persona listed twice would count twice.
    refuse({ expectedPersonas: [...PERSONAS, "p0"] }, /twice/);
    const other = { p0: "p1", p1: "p0" };
    const swapped = work((row) => void (row.cluster = other[row.cluster] ?? row.cluster));
    expect(() => pooledAgentWork(work(), swapped, { expectedPersonas: PERSONAS })).toThrow(/different personas/);
    refuse({ iterations: 1 }, /draws/);
    const lostSession = work().filter((row) => row.id !== "p3/s1");
    refuse({ candidate: lostSession }, /p3/);
    refuse({ base: lostSession, candidate: lostSession }, /unequal|sessions/);
    refuse({ candidate: [...work(), work()[0]] }, /twice|sessions/);
    const twice = work((row, _i, session) => {
      if (session === 1) row.id = `${row.cluster}/s0`;
    });
    expect(() => pooledAgentWork(twice, twice, { expectedPersonas: PERSONAS })).toThrow(/twice/);
  });
  test("a_persona_without_a_pooled_row_is_refused", () => {
    const gone = work((row) => {
      if (row.cluster === "p3") row.W1 = null;
    });
    refuse({ candidate: gone }, /W1/);
    refuse({ base: gone, candidate: gone }, /p3.*W1/);
  });
  test("a_broken_value_or_a_harness_failure_is_refused", () => {
    for (const value of [undefined, Number.NaN, "1", true])
      refuse({ candidate: work((row, i, s) => void (i === 3 && s === 0 && (row.W6 = value))) }, /W6/);
    refuse({ candidate: work((row, i) => void (i === 3 && (row.failureCode = "provider_error"))) }, /provider_error/);
    // The run-limit failure is a scored result of the arm, not a hole in the data.
    expect(report({ candidate: work((row, i) => void (i === 3 && (row.failureCode = "ERR_PRISM_RUN_LIMIT"))) }).outcome).toBe("pass");
  });
  test("a_question_missing_from_both_arms_is_refused", () => {
    const cut = suite();
    refuse({ suites: { QA: { ...cut, base: cut.base.slice(1), candidate: cut.candidate.slice(1) } } }, /q0/);
    refuse({ suites: { QA: { ...cut, candidate: cut.candidate.slice(1) } } }, /q0/);
    refuse({ suites: { QA: { ...cut, expectedIds: undefined } } }, /expected ids/);
    refuse({ suites: { QA: { ...suite(() => 90) } } }, /from 0 to 1/);
  });
});

describe("recorded rows of Task 0.5", () => {
  test("pooled_score_is_the_mean_of_the_published_rows_and_repeats_exactly", () => {
    const { base, candidate } = pairedWorkRows(run("full-r"), run("RT-assoc"));
    const options = { expectedPersonas: DEV };
    const pooled = pooledAgentWork(base, candidate, options);
    const rows = POOLED_ROWS.map((metric) => 100 * comparePaired(base, candidate, metric).improvement);
    expect(pooled.estimate).toBeCloseTo(rows.reduce((sum, value) => sum + value, 0) / 4, 9);
    expect(pooled.personas).toBe(70);
    expect(pooledAgentWork(base, candidate, options)).toEqual(pooled);
    expect(pooledAgentWork([...base].reverse(), [...candidate].reverse(), options)).toEqual(pooled);
    // The draft's own figure for this pair: -1.8 [-5.2, 1.5].
    expect(pooled.estimate).toBeCloseTo(-1.8, 1);
    expect(pooled.halfWidth).toBeGreaterThan(3);
    expect(pooled.halfWidth).toBeLessThan(4);
    const swapped = pooledAgentWork(candidate, base, options);
    expect(swapped.estimate).toBeCloseTo(-pooled.estimate, 9);
  });
  test("runs_of_different_products_models_or_partitions_are_not_paired", () => {
    const base = run("full-r");
    const other = run("RT-assoc");
    const changed = (edit) => {
      const copy = structuredClone(other);
      edit(copy);
      return () => pairedWorkRows(base, copy);
    };
    expect(() => pairedWorkRows(base, base)).toThrow(/two different runs/);
    const unnamed = [base, other].map((r) => ({ ...r, productHash: null }));
    expect(() => pairedWorkRows(...unnamed)).toThrow(/productHash/);
    expect(changed((r) => void (r.productHash = "0"))).toThrow(/productHash/);
    expect(changed((r) => void (r.models.answer = "x"))).toThrow(/answer/);
    expect(changed((r) => void (r.partition = "heldout-a"))).toThrow(/partition/);
    expect(changed((r) => void (r.status = "stopped"))).toThrow(/completed/);
    expect(changed((r) => void (r.report.workOutcomeCriteriaHash = "0"))).toThrow(/workOutcomeCriteriaHash/);
  });
});
