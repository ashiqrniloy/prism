/**
 * Plan 223 Task 1: the pooled agent-work score and the three-way report of the combined development check
 * (docs/_evidence/memory-bench/223/final/design.md, sections 2 and 3). Nothing here is registered: the margin,
 * the rows, the arms and the models are the caller's, and none has a default.
 *
 * **Pooled score.** The equal-weight mean of the paired W1, W2, W3 and W6 differences, in points, positive when the
 * candidate is better, with a 95% interval over personas. The point estimate is exactly the mean of the four published
 * rows. Those rows weigh sessions, not personas, and a persona has 3 or 4 W3 sessions, so each persona enters the
 * bootstrap as its first-order share of the score (score + its distance from each row's mean, by its session count).
 *
 * **Outcome.** `harm`: the score's interval is below 0, or a named row is worse (below 0, two-sided sign-flip p < 0.05
 * after Holm over the named rows). `pass`: no harm, and the lower bound is at least -margin. `not-decided`: the rest.
 * Harm is read first: a sure loss inside the margin is harm with `withinMargin: true`.
 *
 * **Missing data** throws; no persona, session, question or row is dropped or filled in. One report is one answer model.
 */
import { MEMORY_MODEL_CRITERIA } from "./robustness.mjs";
import { clusterBootstrap, holm, pairedClusterPermutation } from "./stats.mjs";
import { comparePaired, W_METRICS, WORK_OUTCOME_CRITERIA } from "./work-outcome/metrics.mjs";
import { SCORED_SESSION_FAILURES } from "./work-outcome/run.mjs";

export const POOLED_ROWS = Object.freeze(["W1", "W2", "W3", "W6"]);
export const POOLED_SEED = 7;
const ITERATIONS = WORK_OUTCOME_CRITERIA.statistics.iterations;
const MIN_ITERATIONS = 1000;
const ALPHA = 0.05;
/** Suite values are paired in this many parts, so thirds, fifths and the like add up as whole numbers. */
const GRAIN = 2520;

const fail = (message) => {
  throw new Error(`PooledWork: ${message}`);
};
/** Drops floating-point residue, so a true 0 is not "below 0" and a loss of exactly the margin is within it. */
const clean = (points) => Math.round(points * 1e9) / 1e9 + 0;
const half = (ci95) => (ci95[1] - ci95[0]) / 2;

/** The rows of two recorded work-outcome runs, refused unless both finished on one product, model set, partition and criteria. */
export function pairedWorkRows(baseRun, candidateRun) {
  const same = (name, pick) => {
    const [a, b] = [baseRun, candidateRun].map((run) => JSON.stringify(pick(run)));
    if (a === undefined || a === "null" || a !== b) fail(`the runs differ in ${name}, or do not record it`);
  };
  for (const run of [baseRun, candidateRun]) if (run?.status !== "completed") fail(`run ${run?.jobId ?? "?"} is not completed`);
  // A run paired with itself differs nowhere and would read as a sure pass.
  if (baseRun.jobId === candidateRun.jobId) fail(`both runs are ${baseRun.jobId ?? "unnamed"}: a pair needs two different runs`);
  same("productHash", (run) => run.productHash);
  same("partition", (run) => run.partition);
  same("answer model", (run) => run.models?.answer);
  same("simulator model", (run) => run.models?.simulator);
  same("workOutcomeCriteriaHash", (run) => run.report?.workOutcomeCriteriaHash);
  same("partitionIdsHash", (run) => run.report?.partitionIdsHash);
  const rowsOf = (run) => {
    const arms = Object.values(run.report.rows ?? {});
    if (arms.length !== 1) fail(`run ${run.jobId} holds ${arms.length} arms, not one`);
    return arms[0];
  };
  return { base: rowsOf(baseRun), candidate: rowsOf(candidateRun) };
}

function sameIds(label, found, expected) {
  const have = new Set(found);
  const want = new Set(expected);
  if (want.size !== expected.length) fail(`${label}: an expected id appears twice`);
  if (have.size !== found.length) fail(`${label}: an id appears twice`);
  const missing = [...want].filter((id) => !have.has(id));
  const extra = [...have].filter((id) => !want.has(id));
  if (missing.length || extra.length) fail(`${label}: missing [${missing}], unexpected [${extra}]`);
}

/** Both arms hold the same sessions of exactly the expected personas, equally many each, every value a number or `null` (no opportunity). */
function checkWork(base, candidate, expectedPersonas) {
  if (!Array.isArray(expectedPersonas) || !expectedPersonas.length) fail("the expected personas are required");
  for (const [arm, rows] of Object.entries({ base, candidate })) {
    const sessions = Map.groupBy(rows, (row) => row.cluster);
    sameIds(`${arm} personas`, [...sessions.keys()], expectedPersonas);
    const counts = new Set([...sessions.values()].map((list) => list.length));
    if (counts.size !== 1) fail(`${arm}: personas have unequal sessions (${[...sessions].map(([id, list]) => `${id}:${list.length}`)})`);
    for (const row of rows) {
      if (row.failureCode && !SCORED_SESSION_FAILURES.has(row.failureCode)) fail(`${arm} ${row.id}: unscored session (${row.failureCode})`);
      for (const metric of W_METRICS)
        if (row[metric] !== null && !Number.isFinite(row[metric])) fail(`${arm} ${row.id}: ${metric} is not a number`);
    }
    for (const metric of W_METRICS)
      for (const [persona, list] of sessions)
        if (list.every((row) => row[metric] === null)) fail(`${arm} persona ${persona} has no ${metric} row`);
  }
  const ids = (rows) => rows.map((row) => row.id);
  sameIds("base sessions", ids(base), ids(base));
  sameIds("candidate sessions", ids(candidate), ids(base));
  const other = new Map(candidate.map((row) => [row.id, row]));
  for (const row of base) {
    if (other.get(row.id).cluster !== row.cluster) fail(`${row.id}: the arms name different personas`);
    for (const metric of W_METRICS)
      if ((row[metric] === null) !== (other.get(row.id)[metric] === null)) fail(`${row.id}: ${metric} is scored in one arm only`);
  }
}

/** The pooled score of one pair. `expectedPersonas` is the partition's list, so a persona both arms lost is seen. */
export function pooledAgentWork(base, candidate, { expectedPersonas, iterations = ITERATIONS, seed = POOLED_SEED } = {}) {
  if (!(iterations >= MIN_ITERATIONS)) fail(`an interval needs at least ${MIN_ITERATIONS} draws`);
  checkWork(base, candidate, expectedPersonas);
  const other = new Map(candidate.map((row) => [row.id, row]));
  const personas = [...expectedPersonas].sort();
  const parts = Object.fromEntries(
    POOLED_ROWS.map((metric) => {
      const sign = WORK_OUTCOME_CRITERIA.metrics[metric].direction === "lower" ? -1 : 1;
      const items = base.filter((row) => row[metric] !== null);
      const byPersona = Map.groupBy(items, (row) => row.cluster);
      const sums = personas.map((id) => {
        const list = byPersona.get(id);
        return { sum: list.reduce((sum, row) => sum + 100 * sign * (other.get(row.id)[metric] - row[metric]), 0), n: list.length };
      });
      return [metric, { sums, n: items.length, mean: sums.reduce((sum, entry) => sum + entry.sum, 0) / items.length }];
    }),
  );
  const estimate = Object.values(parts).reduce((sum, part) => sum + part.mean, 0) / POOLED_ROWS.length;
  const shares = personas.map((cluster, i) => ({
    cluster,
    value:
      estimate +
      Object.values(parts).reduce((sum, { sums, n, mean }) => sum + ((sums[i].sum - sums[i].n * mean) * personas.length) / n, 0) /
        POOLED_ROWS.length,
  }));
  const ci95 = clusterBootstrap(shares, { metric: (row) => row.value, iterations, seed }).ci95.map(clean);
  return {
    rows: Object.fromEntries(Object.entries(parts).map(([metric, part]) => [metric, part.mean])),
    unit: "points",
    personas: personas.length,
    estimate: clean(estimate),
    ci95,
    halfWidth: half(ci95),
  };
}

function suiteRow(name, { base, candidate, expectedIds }, options) {
  if (!Array.isArray(expectedIds) || !expectedIds.length) fail(`${name}: the expected ids are required`);
  for (const [arm, rows] of Object.entries({ base, candidate })) {
    sameIds(
      `${name} ${arm}`,
      rows.map((row) => row.id),
      expectedIds,
    );
    for (const row of rows)
      if (!(Number.isFinite(row.value) && row.value >= 0 && row.value <= 1))
        fail(`${name} ${arm} ${row.id}: value is not a number from 0 to 1`);
  }
  // The exact sign-flip test counts ties. Fractions such as 1/3 lose ties to rounding, which makes p too small.
  const parts = (rows) =>
    rows.map((row) => {
      const whole = Math.round(row.value * GRAIN);
      return { ...row, value: Math.abs(row.value * GRAIN - whole) < 1e-6 ? whole : row.value * GRAIN };
    });
  const { diff, ci95, p } = pairedClusterPermutation(parts(base), parts(candidate), options);
  return {
    n: base.length,
    clusters: new Set(base.map((row) => row.cluster)).size,
    improvement: diff / GRAIN,
    ci95: ci95.map((value) => value / GRAIN),
    p,
  };
}

/**
 * The three-way report of one pair on one answer model.
 * `suites[<row>]`: `{ base, candidate, expectedIds }`, items `{ id, cluster, value }` with value 0 to 1, higher is better.
 * `namedRows`: the rows the "no row worse" guard reads; W rows come from the work arms, the others from `suites`.
 */
export function fullProductReport({
  base,
  candidate,
  expectedPersonas,
  suites = {},
  namedRows,
  marginPoints,
  iterations = ITERATIONS,
  seed = POOLED_SEED,
}) {
  if (!Number.isFinite(marginPoints) || marginPoints <= 0 || marginPoints > 100)
    fail("the margin, in points, is required (above 0, at most 100)");
  if (!Array.isArray(namedRows) || !namedRows.length || new Set(namedRows).size !== namedRows.length)
    fail("the named rows are required, each once");
  for (const row of namedRows) if (!W_METRICS.includes(row) && !suites[row]) fail(`named row ${row} was not measured`);
  for (const row of Object.keys(suites)) if (W_METRICS.includes(row) || !namedRows.includes(row)) fail(`suite ${row} is not a named row`);

  const options = { iterations, seed };
  const pooled = pooledAgentWork(base, candidate, { expectedPersonas, ...options });
  const registeredPoints = MEMORY_MODEL_CRITERIA.statistics.nonInferiorPoints;
  const relative = WORK_OUTCOME_CRITERIA.rows.work.nonInferior.W4.relativeIncreaseAtMost;
  const measured = namedRows.map((row) =>
    suites[row] ? suiteRow(row, suites[row], options) : comparePaired(base, candidate, row, options),
  );
  const adjusted = holm(measured.map((entry) => entry.p));
  const rows = measured.map(({ n, clusters, improvement, ci95: ci, p, baseMean }, i) => {
    // W4 counts requests: it has no reading in points, so its own registered relative rule stands beside it.
    const requests = namedRows[i] === "W4";
    const scale = requests ? 1 : 100;
    const ci95 = ci.map((value) => value * scale);
    return {
      row: namedRows[i],
      unit: requests ? "requests" : "points",
      n,
      clusters,
      estimate: improvement * scale,
      ci95,
      halfWidth: half(ci95),
      p,
      pHolm: adjusted[i],
      worse: improvement < 0 && adjusted[i] < ALPHA,
      // False: with this few clusters the row cannot read worse on its own, whatever it loses. A pass says nothing about it.
      canReadWorse: (2 / 2 ** clusters) * namedRows.length < ALPHA,
      nonInferiorRegistered: requests ? null : ci95[0] >= -registeredPoints,
      ...(requests ? { withinRelativeIncrease: ci95[0] >= -relative * baseMean } : {}),
    };
  });

  const withinMargin = pooled.ci95[0] >= -marginPoints;
  const harm = [
    ...(pooled.ci95[1] < 0 ? ["pooled-score-below-zero"] : []),
    ...rows.filter((row) => row.worse).map((row) => `row-worse:${row.row}`),
  ];
  return {
    kind: "full-product-report-v1",
    orientation: "candidate minus base, positive is better for the candidate",
    marginPoints,
    registeredPoints,
    seed,
    iterations,
    outcome: harm.length ? "harm" : withinMargin ? "pass" : "not-decided",
    reasons: harm.length ? harm : withinMargin ? [] : ["pooled-lower-bound-under-margin"],
    withinMargin,
    pooled,
    // Pooled rows the guard does not read: a loss on one of them can hide behind a gain on another.
    unguardedPooledRows: POOLED_ROWS.filter((row) => !namedRows.includes(row)),
    rows,
  };
}
