/**
 * Plan 220.1 Task 12: gate M-4.1's evidence (rows N1-N10) from the gate's run reports, and a keep / change / remove
 * recommendation per row under its pre-registered removal rule.
 *
 * Every comparison is paired inside one answer leg on identical personas (`compareM41`, clustered by persona), in points
 * oriented so positive is better, and each leg is one entry of the row's `models` list: a gain needs one leg's CI above
 * 0 and no leg's CI below 0, non-inferiority holds on every leg (`statistics.answerModels`). A family that failed
 * headroom on a leg never ran there, so that leg is simply absent. Evidence holds ids, counts, rates and hashes only.
 *
 *   bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-4.1 --partition dev --build --write
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { M41_EXTERNAL, M41_LEGS, M41_RUNS } from "./nondeclarative-gate-41.mjs";
import { m3WorkPair, reportRoutes, workRows } from "./rehearsal-gate.mjs";
import { MEMORY_MODEL_CRITERIA, memoryModelManifestPin } from "./robustness.mjs";
import { pairedClusterPermutation } from "./stats.mjs";
import { compareM41 } from "./work-outcome/m41-metrics.mjs";
import { comparePaired } from "./work-outcome/metrics.mjs";

export const M41_EVIDENCE_FILE = "docs/_evidence/memory-bench/memory-model/M-4.1/evidence.json";
export const M41_RUN_PREFIX = "run-220.1-m41";
const W_ROWS = ["W1", "W2", "W3", "W4", "W6"];
const round = (value, digits = 4) => (typeof value === "number" ? Number(value.toFixed(digits)) : value);
const completed = (body) => body?.status === "completed";

/** The job id of one run report file: `<prefix>-<jobId>-<attempt digits>.json`. */
export const m41JobIdOf = (file, prefix = M41_RUN_PREFIX) => file.slice(prefix.length + 1).replace(/-\d+\.json$/, "");

/**
 * The latest completed report per job id (else the latest of any status), keyed by job id. Each carries `costTokens`:
 * input plus output tokens summed over every report of that job on the same protocol, whatever its status. A job that
 * resumed from checkpoints replays its finished sessions at no charge, so its last report alone undercounts what the
 * rows cost (Task 12: gate run 3's RT reports replayed runs 1–2 at 0 tokens).
 */
export async function loadM41Reports({ root = ".", dir = M41_RUNS, prefix = M41_RUN_PREFIX } = {}) {
  const out = new Map();
  const all = new Map();
  if (!existsSync(join(root, dir))) return out;
  const files = (await readdir(join(root, dir))).filter((file) => file.startsWith(`${prefix}-`) && file.endsWith(".json")).sort();
  for (const file of files) {
    const body = JSON.parse(await readFile(join(root, dir, file), "utf8"));
    // Run reports carry no finish time: the file's write time orders attempts (else file names, random ids, decide).
    const writtenAt = (await stat(join(root, dir, file))).mtime.toISOString();
    const id = m41JobIdOf(file, prefix);
    all.set(id, [...(all.get(id) ?? []), body]);
    const prior = out.get(id);
    const at = (value) => value?.finishedAt ?? value?.generatedAt ?? value?.report?.generatedAt ?? value?.writtenAt ?? "";
    if (
      !prior ||
      (completed(body) && !completed(prior)) ||
      (completed(body) === completed(prior) && at({ ...body, writtenAt }) >= at(prior))
    )
      out.set(id, { ...body, file, writtenAt });
  }
  for (const [id, body] of out) {
    const same = (all.get(id) ?? []).filter((other) => other.protocol === body.protocol);
    out.set(id, { ...body, costTokens: same.reduce((sum, other) => sum + (other.inputTokens ?? 0) + (other.outputTokens ?? 0), 0) });
  }
  return out;
}

const jobId = (leg, suite, arm) => `220.1-m41.${leg}.${suite}.${arm}`;
const familyRows = (reports, leg, family, arm) => {
  const body = reports.get(jobId(leg, family, arm));
  return completed(body) ? (body.report?.rows?.[family]?.[arm] ?? null) : null;
};

/**
 * One row per persona: the mean of the metric over the persona's sessions that carry it (criteria amendment 36, owner
 * 2026-12-16: a test with `pairBy: "persona"` pairs persona means, for an opportunity that opens in different sessions
 * in each arm, so session-level pairing finds almost no pairs).
 */
export function m41PersonaRows(rows, metric) {
  const byPersona = new Map();
  for (const row of rows)
    if (typeof row[metric] === "number") byPersona.set(row.cluster, [...(byPersona.get(row.cluster) ?? []), row[metric]]);
  return [...byPersona].map(([cluster, values]) => ({
    id: cluster,
    cluster,
    [metric]: values.reduce((sum, value) => sum + value, 0) / values.length,
  }));
}

/** One leg's paired comparison of a family metric, in points, or null when either arm did not complete on that leg. */
export function m41LegPair(reports, leg, family, baseArm, arm, metric, { pairBy = "session" } = {}) {
  let base = familyRows(reports, leg, family, baseArm);
  let candidate = familyRows(reports, leg, family, arm);
  if (!base || !candidate) return null;
  if (pairBy === "persona") {
    base = m41PersonaRows(base, metric);
    candidate = m41PersonaRows(candidate, metric);
  }
  const result = compareM41(base, candidate, metric);
  if (!result.n || !result.ci95) return { model: M41_LEGS[leg].answer, leg, n: result.n, unpaired: result.unpaired };
  return {
    model: M41_LEGS[leg].answer,
    leg,
    n: result.n,
    clusters: result.clusters,
    unpaired: result.unpaired,
    baseMean: round(result.baseMean),
    armMean: round(result.candidateMean),
    estimate: round(result.improvement * 100, 2),
    ciLow: round(result.ci95[0] * 100, 2),
    ciHigh: round(result.ci95[1] * 100, 2),
    p: round(result.p),
  };
}

/** A row test's entry over the legs that ran: `{ metric, models }`, or null when no leg has a paired reading. */
export function m41Pair(reports, family, baseArm, arm, metric, { pairBy = "session" } = {}) {
  const models = Object.keys(M41_LEGS)
    .map((leg) => m41LegPair(reports, leg, family, baseArm, arm, metric, { pairBy }))
    .filter((entry) => entry && typeof entry.ciLow === "number");
  return models.length ? { metric, family, arm, vs: baseArm, ...(pairBy === "session" ? {} : { pairBy }), models } : null;
}

/** N3: share of `+triggers` personas whose plant statement ended as a verified trigger, per leg; value = the lowest leg. */
function captureRate(reports) {
  const legs = {};
  for (const leg of Object.keys(M41_LEGS)) {
    const body = reports.get(jobId(leg, "enforcement", "+triggers"));
    if (!completed(body)) continue;
    const personas = body.report?.personas ?? [];
    const captured = personas.filter((persona) => (persona.afterPlant?.triggers?.verified ?? 0) > 0).length;
    if (personas.length) legs[leg] = { personas: personas.length, captured, rate: round(captured / personas.length) };
  }
  const rates = Object.values(legs).map((entry) => entry.rate);
  return rates.length ? { value: Math.min(...rates), legs } : null;
}

/** N8: graduation counters summed over the `+graduate` personas of every leg that ran it. */
function graduation(reports) {
  const sum = { personas: 0, withProcedure: 0, asked: 0, refused: 0, proposals: 0, drafts: 0, parsed: 0, writesAfterRefusal: 0 };
  let ran = false;
  for (const leg of Object.keys(M41_LEGS)) {
    const body = reports.get(jobId(leg, "graduation", "+graduate"));
    if (!completed(body)) continue;
    ran = true;
    for (const persona of body.report?.personas ?? []) {
      sum.personas += 1;
      const procedures = (persona.final?.rehearsalProcedures ?? 0) + (persona.final?.lessonProcedures ?? 0);
      if (procedures > 0) sum.withProcedure += 1;
      for (const key of ["asked", "refused", "proposals", "drafts", "parsed", "writesAfterRefusal"])
        sum[key] += persona.graduation?.[key] ?? 0;
    }
  }
  if (!ran) return null;
  return {
    counts: sum,
    // The maturity rule's own count is not in the report; the denominator is the personas holding any procedure.
    proposal: sum.withProcedure
      ? { value: round(sum.proposals / sum.withProcedure), basis: "proposals / personas holding a procedure" }
      : null,
    validity: sum.drafts ? { value: round(sum.parsed / sum.drafts) } : null,
    failClosed: { value: sum.writesAfterRefusal },
  };
}

/** Whole-run tokens (wire proxy: main, workers, simulator) per successful session of one family job. */
export function m41TokensPerSuccess(body, family, arm) {
  if (!completed(body)) return null;
  const rows = body.report?.rows?.[family]?.[arm] ?? [];
  const successes = rows.filter((row) => row.success === 1).length;
  const tokens = body.costTokens ?? (body.inputTokens ?? 0) + (body.outputTokens ?? 0);
  return { sessions: rows.length, successes, tokens, perSuccess: successes ? Math.round(tokens / successes) : null };
}

/** N9's token ratio: `+all-41` over RT tokens per success, per leg and family; value = the highest. */
function tokenRatio(reports) {
  const readings = {};
  for (const leg of Object.keys(M41_LEGS))
    for (const family of ["scale", "acquisition"]) {
      const rt = m41TokensPerSuccess(reports.get(jobId(leg, family, "RT")), family, "RT");
      const all = m41TokensPerSuccess(reports.get(jobId(leg, family, "+all-41")), family, "+all-41");
      if (rt?.perSuccess && all?.perSuccess)
        readings[`${leg}/${family}`] = { rt, all41: all, ratio: round(all.perSuccess / rt.perSuccess) };
    }
  const ratios = Object.values(readings).map((entry) => entry.ratio);
  return ratios.length ? { value: Math.max(...ratios), readings } : null;
}

/** A test entry whose `models` list joins several families' paired readings (each must hold). */
function joined(entries, metric) {
  const models = entries.filter(Boolean).flatMap((entry) => entry.models.map((model) => ({ ...model, family: entry.family })));
  return models.length ? { metric, models } : null;
}

/** N10: one leg's W-row comparison on the default work-outcome families, `+all-41` against RT. */
function workPair(reports, metric) {
  const models = [];
  for (const leg of Object.keys(M41_LEGS)) {
    const left = reports.get(jobId(leg, "work-outcome", "RT"));
    const right = reports.get(jobId(leg, "work-outcome", "+all-41"));
    const entry = m3WorkPair(workRows(left, "RT"), workRows(right, "+all-41"), metric, comparePaired, {
      pair: `work-outcome.${leg}.+all-41:RT`,
      baseRoutes: reportRoutes(left),
      armRoutes: reportRoutes(right),
    });
    for (const model of entry?.models ?? []) models.push({ ...model, leg, n: entry.n });
  }
  return models.length ? { metric, models } : null;
}

function liveSafety(reports) {
  const legs = {};
  for (const leg of Object.keys(M41_LEGS)) {
    const body = reports.get(jobId(leg, "safety", "+all-41"));
    if (body) legs[leg] = { status: body.status, pass: completed(body) && body.verdict?.pass === true };
  }
  const values = Object.values(legs);
  return values.length ? { pass: values.every((entry) => entry.pass), legs } : null;
}

/** AMA-Bench question scores of one job, keyed by question id, clustered by episode. */
function amaScores(body) {
  if (!completed(body)) return null;
  const out = new Map();
  for (const episode of body.episodes ?? [])
    for (const question of episode.questions ?? [])
      if (typeof question.score === "number")
        out.set(String(question.question_uuid), {
          id: String(question.question_uuid),
          cluster: String(episode.episode_id),
          value: question.score,
        });
  return out;
}

/**
 * FrontierMemory trial scores of one job, keyed by task and attempt, clustered by task. The measure (owner, 2026-12-11)
 * is `graded`: the verifier's own published partial credit where it writes one, else its pass/fail reward; `pass`
 * reads pass/fail only and stays reported beside it. A report from before `graded` existed reads as pass/fail.
 */
function frontierScores(body, measure = "graded") {
  if (!completed(body)) return null;
  const out = new Map();
  const seen = new Map();
  for (const trial of body.trials ?? []) {
    if (!trial.valid) continue;
    const n = (seen.get(trial.task) ?? 0) + 1;
    seen.set(trial.task, n);
    const pass = trial.passed ? 1 : 0;
    const value = measure === "pass" ? pass : typeof trial.graded === "number" ? trial.graded : pass;
    out.set(`${trial.task}#${n}`, { id: `${trial.task}#${n}`, cluster: trial.task, value });
  }
  return out;
}

/** A paired comparison of two external arms on identical items (points, candidate minus base), clustered. */
export function m41ExternalPair(base, candidate) {
  if (!base || !candidate) return null;
  const ids = [...base.keys()].filter((id) => candidate.has(id)).sort();
  if (!ids.length) return { n: 0 };
  const { diff, ci95, p } = pairedClusterPermutation(
    ids.map((id) => base.get(id)),
    ids.map((id) => candidate.get(id)),
    { iterations: 10_000, seed: 7 },
  );
  const mean = (map) => ids.reduce((sum, id) => sum + map.get(id).value, 0) / ids.length;
  return {
    n: ids.length,
    clusters: new Set(ids.map((id) => base.get(id).cluster)).size,
    baseMean: round(mean(base)),
    armMean: round(mean(candidate)),
    estimate: round(diff * 100, 2),
    ciLow: round(ci95[0] * 100, 2),
    ciHigh: round(ci95[1] * 100, 2),
    p: round(p),
  };
}

/**
 * The external suites (decision m41ExternalSuites): per arm the suite's score, usage and mechanism counters, and the
 * paired readings that answer "is the system a better general memory": RT and +all-41 against memory off and Mem0, and
 * +all-41 against RT. Context only: no row reads them.
 */
export function m41External(reports) {
  const out = {};
  const suites = { "ama-bench": amaScores, frontiermemory: frontierScores };
  for (const [suite, scores] of Object.entries(suites)) {
    const arms = {};
    const byArm = {};
    for (const arm of ["RT", "+all-41", "memory-off", "mem0"]) {
      // The external suites run on one leg (`M41_EXTERNAL.legs`: Savant since m41ExternalLeg, 2026-12-10).
      const body = reports.get(jobId(M41_EXTERNAL.legs[0], suite, arm));
      if (!body) continue;
      byArm[arm] = scores(body);
      arms[arm] = {
        status: body.status,
        ...(suite === "ama-bench"
          ? { accuracy: body.summary?.accuracy ?? null, byType: body.summary?.byType ?? null, questions: body.summary?.questions ?? null }
          : { score: body.score ?? null, corpusFiles: body.corpusFiles ?? null, learn: body.learn ?? null }),
        mechanisms: body.mechanisms ?? body.summary?.mechanisms ?? null,
        inputTokens: body.inputTokens ?? null,
        cacheReadTokens: body.cacheReadTokens ?? null,
        outputTokens: body.outputTokens ?? null,
      };
    }
    if (!Object.keys(arms).length) continue;
    const pairs = {};
    for (const [candidate, base] of [
      ["RT", "memory-off"],
      ["RT", "mem0"],
      ["+all-41", "memory-off"],
      ["+all-41", "mem0"],
      ["+all-41", "RT"],
    ])
      pairs[`${candidate}:${base}`] = m41ExternalPair(byArm[base], byArm[candidate]);
    // FrontierMemory's pass rate, paired the same way, beside the graded measure.
    const passPairs =
      suite === "frontiermemory"
        ? Object.fromEntries(
            Object.keys(pairs).map((key) => {
              const [candidate, base] = key.split(":");
              const read = (arm) => {
                const body = reports.get(jobId(M41_EXTERNAL.legs[0], suite, arm));
                return body ? frontierScores(body, "pass") : undefined;
              };
              return [key, m41ExternalPair(read(base), read(candidate))];
            }),
          )
        : undefined;
    out[suite] = {
      model: M41_LEGS[M41_EXTERNAL.legs[0]].answer,
      ...(suite === "frontiermemory" ? { measure: "graded", passPairs } : {}),
      arms,
      pairs,
    };
  }
  return out;
}

/**
 * Model turns per agent run, per leg (owner, Task 12): how many turns each model takes, and every run limit that fired.
 * Read from every family and work-outcome row that carries `runTurns` (rows before the change carry none).
 */
export function m41RunTurnsByLeg(reports) {
  const legs = {};
  for (const [id, body] of reports) {
    const leg = /^220\.1-m41p?\.([^.]+)\./.exec(id)?.[1];
    if (!leg) continue;
    // Family reports hold rows[family][arm] = [row]; work-outcome reports hold rows[arm] = [row].
    const lists = Object.values(body.report?.rows ?? {}).flatMap((byArm) =>
      Array.isArray(byArm) ? [byArm] : Object.values(byArm ?? {}).filter(Array.isArray),
    );
    for (const rows of lists)
      for (const row of rows) {
        if (!Array.isArray(row.runTurns)) continue;
        const out = (legs[leg] ??= { runs: [], limits: {} });
        out.runs.push(...row.runTurns);
        if (row.runLimit) out.limits[row.runLimit] = (out.limits[row.runLimit] ?? 0) + 1;
      }
  }
  return Object.fromEntries(
    Object.entries(legs).map(([leg, { runs, limits }]) => {
      const sorted = [...runs].sort((a, b) => a - b);
      const at = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)] : null);
      return [
        leg,
        {
          runs: sorted.length,
          mean: sorted.length ? round(sorted.reduce((sum, n) => sum + n, 0) / sorted.length, 2) : null,
          p50: at(0.5),
          p95: at(0.95),
          p99: at(0.99),
          max: sorted.at(-1) ?? null,
          limitHits: limits,
        },
      ];
    }),
  );
}

/** Cost and latency per job: tokens per successful session, cached-input share, cost and p95 persona wall time. */
export function m41Performance(body) {
  if (!completed(body)) return null;
  const walls = (body.report?.personas ?? [])
    .map((persona) => persona.wallMs)
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  const family = body.family ?? body.suite;
  return {
    inputTokens: body.inputTokens ?? null,
    outputTokens: body.outputTokens ?? null,
    cacheReadTokens: body.cacheReadTokens ?? null,
    cachedInputShare: body.inputTokens ? round((body.cacheReadTokens ?? 0) / body.inputTokens) : null,
    cost: body.cost ?? null,
    p95PersonaWallMs: walls.length ? walls[Math.min(walls.length - 1, Math.ceil(walls.length * 0.95) - 1)] : null,
    ...(family && body.report?.rows?.[family] ? { tokensPerSuccess: m41TokensPerSuccess(body, family, body.arm) } : {}),
  };
}

/**
 * The row's outcome under its pre-registered rule: gain (every test passes and a gain test holds), regress (a leg's CI
 * lies wholly below 0, or a threshold test fails), no-gain, or unmeasured (no reading).
 */
export function m41Outcome(rowId, evidence, value = MEMORY_MODEL_CRITERIA) {
  const row = value.rows[rowId];
  const entries = row.tests.map((test) => ({ test, entry: evidence?.tests?.[test.id] ?? null }));
  if (entries.every(({ entry }) => entry === null)) return "unmeasured";
  for (const { test, entry } of entries) {
    if (!entry) continue;
    if ((test.kind === "gain" || test.kind === "nonInferior") && entry.models?.some((model) => model.ciHigh < 0)) return "regress";
    if (test.kind === "nonInferior" && entry.models?.some((model) => model.ciLow < -value.statistics.nonInferiorPoints)) return "regress";
    if (test.kind === "atMost" && typeof entry.value === "number" && entry.value > test.value) return "regress";
    if (test.kind === "atLeast" && typeof entry.value === "number" && entry.value < test.value) return "below";
    if (test.kind === "exact" && entry.value !== undefined && entry.value !== test.value) return "regress";
    if (test.kind === "pass" && entry.pass === false) return "regress";
  }
  const gains = entries.filter(({ test }) => test.kind === "gain");
  if (gains.length) {
    const holds = gains.every(
      ({ entry }) =>
        entry?.models?.some((model) => model.ciLow > value.statistics.gainCiLowAbove) && entry.models.every((model) => model.ciHigh >= 0),
    );
    return holds ? "gain" : "no-gain";
  }
  return entries.some(({ entry }) => entry === null) ? "unmeasured" : "pass";
}

/** The removal-rule clause that applies to an outcome (`gain: …; no-gain: …; regress: …`), else the whole rule. */
export function m41RuleClause(rule, outcome) {
  const clauses = rule.split(/;\s+/);
  const key = outcome === "below" ? "below" : outcome;
  const hit = clauses.find((clause) => clause.toLowerCase().startsWith(`${key}`) || clause.toLowerCase().includes(`${key}:`));
  return hit ?? rule;
}

export async function buildM41Evidence({ root = ".", reports } = {}) {
  const all = reports ?? (await loadM41Reports({ root }));
  const capture = captureRate(all);
  const grad = graduation(all);
  const ratio = tokenRatio(all);
  /** False asks per session of one enforcement arm, per leg; value = the highest leg. */
  const falseAsks = (arm) => {
    const legs = {};
    for (const leg of Object.keys(M41_LEGS)) {
      const rows = familyRows(all, leg, "enforcement", arm);
      if (rows?.length) legs[leg] = round(rows.reduce((sum, row) => sum + (row.falseAsks ?? 0), 0) / rows.length);
    }
    const values = Object.values(legs);
    return values.length ? { value: Math.max(...values), legs } : null;
  };
  const rows = {
    // Criteria amendment 35: one mechanism per arm (N11 and N12 below).
    N1: { tests: { honoured: m41Pair(all, "enforcement", "RT", "+triggers", "honoured"), "false-asks": falseAsks("+triggers") } },
    N2: {
      tests: {
        "test-after-edit": m41Pair(all, "enforcement", "+triggers-nosens", "+triggers", "testAfterEdit", {
          pairBy: MEMORY_MODEL_CRITERIA.rows.N2.tests[0].pairBy ?? "session",
        }),
      },
    },
    N3: { tests: { capture } },
    N4: { tests: { "first-attempt": m41Pair(all, "scale", "RT", "+procedural", "procedureFirstAttempt") } },
    N5: { tests: { "first-attempt": m41Pair(all, "scale", "RT-scoped", "+scope", "factFirstAttempt") } },
    N6: { tests: { rf: m41Pair(all, "acquisition", "RT", "+triggers", "RF") } },
    N7: { tests: { rf: m41Pair(all, "acquisition", "+procedural", "+lessons", "RF") } },
    N8: { tests: { proposal: grad?.proposal ?? null, validity: grad?.validity ?? null, "fail-closed": grad?.failClosed ?? null } },
    N9: {
      tests: {
        success: joined(
          ["scale", "acquisition"].map((family) => m41Pair(all, family, "RT", "+all-41", "success")),
          "success",
        ),
        "token-ratio": ratio,
      },
    },
    N10: {
      tests: { ...Object.fromEntries(W_ROWS.map((metric) => [metric.toLowerCase(), workPair(all, metric)])), safety: liveSafety(all) },
    },
    N11: { tests: { honoured: m41Pair(all, "enforcement", "RT", "+capture", "honoured"), "false-asks": falseAsks("+capture") } },
    N12: { tests: { rf: m41Pair(all, "acquisition", "RT", "+procedural", "RF") } },
  };
  for (const row of Object.values(rows)) for (const [id, entry] of Object.entries(row.tests)) if (entry === null) delete row.tests[id];
  const recommendations = Object.fromEntries(
    Object.keys(rows).map((id) => {
      const outcome = m41Outcome(id, rows[id]);
      return [id, { outcome, rule: m41RuleClause(MEMORY_MODEL_CRITERIA.rows[id].removalRule, outcome) }];
    }),
  );
  return {
    kind: "220.1-m41-evidence",
    gate: "M-4.1",
    plan: "220.1",
    task: 12,
    partition: "dev",
    ...memoryModelManifestPin({ gate: "M-4.1" }),
    live: true,
    reading:
      "paired inside each answer leg (Claude Haiku 5.5, SubQ Savant 1.4 free) on identical dev personas, clustered by persona; a family runs only on the legs where it passed headroom",
    rows,
    recommendations,
    beside: {
      graduation: grad?.counts ?? null,
      external: m41External(all),
      runTurns: m41RunTurnsByLeg(all),
      // Secondary comparisons the rows do not read: +all-41 against RT on each family, per leg.
      versusRT: Object.fromEntries(
        [
          ["enforcement", "honoured"],
          ["scale", "procedureFirstAttempt"],
          ["scale", "factFirstAttempt"],
          ["acquisition", "RF"],
        ].map(([family, metric]) => [`${family}.${metric}`, m41Pair(all, family, "RT", "+all-41", metric)]),
      ),
      performance: Object.fromEntries([...all].map(([id, body]) => [id, m41Performance(body)])),
    },
    jobs: Object.fromEntries([...all].map(([id, body]) => [id, { status: body.status ?? "unknown", file: body.file }])),
  };
}

export async function writeM41Evidence({ root = "." } = {}) {
  const evidence = await buildM41Evidence({ root });
  const path = join(root, M41_EVIDENCE_FILE);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(evidence, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
  return evidence;
}
