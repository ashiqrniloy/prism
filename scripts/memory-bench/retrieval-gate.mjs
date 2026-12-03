#!/usr/bin/env bun
/**
 * Plan 219.1 Task 9: gate M-T (rows T1–T8, memory-model-criteria.json). Offline rows first: `RT` (the plan 219.1
 * product under `full-r`'s config) and its leave-one-outs are read by `retrieval-bench.mjs`, then paired item by item
 * with the Task 2 baseline (`P` and `full-r`, pinned to e3ddea00). T3 is this file's ranking property suite. T7 and
 * T8's cue share are live rows; they read `missing` until the paid screen runs on the owner's word.
 *
 *   PRISM_MEMORY_BENCH_SOURCE=<commit> bun scripts/memory-bench/retrieval-gate.mjs --offline
 *   bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-T --partition dev
 *
 * Evidence carries counts, ids and hashes only.
 */
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import {
  ACTIVATION_TERMS,
  activationOf,
  DEFAULT_ACTIVATION_CONFIG,
  MAX_PRIOR_BAND,
} from "../../packages/memory/system/src/ltm/retrieval/activation.ts";
import { MEMORY_NOTE_KINDS } from "../../packages/memory/system/src/ltm/types.ts";
import {
  armFabricConfig,
  auroc,
  CANDIDATE_TOP_K,
  factRecord,
  openFabric,
  PARITY_TENANT,
  RT_ARMS,
  runRetrievalBench,
  SET_FILES,
} from "./retrieval-bench.mjs";
import { frozenMemoryModelHash, MEMORY_MODEL_CRITERIA, memoryModelGateVerdict } from "./robustness.mjs";
import { pairedAnalysis } from "./stats.mjs";

const REPO = new URL("../../", import.meta.url);
const readRepoJson = (path) => JSON.parse(readFileSync(new URL(path, REPO), "utf8"));

export const MT_GATE_ID = "M-T";
export const MT_PLAN = "219.1";
export const MT_TASK = 9;
export const MT_PARTITION = "dev";
export const MT_EVIDENCE = "docs/_evidence/memory-bench/219.1";
export const MT_BASELINE = `${MT_EVIDENCE}/baseline.json`;
export const MT_OFFLINE = `${MT_EVIDENCE}/gates/offline-mt.json`;
export const MT_GATE = `${MT_EVIDENCE}/gates/owner-gate-mt.json`;
export const MT_DIR = "docs/_evidence/memory-bench/memory-model/M-T";
export const MT_EVIDENCE_FILE = `${MT_DIR}/evidence.json`;

/** The live arms (plan 219.1 Task 9): `RT`, its comparators and the seven leave-one-outs. */
export const MT_LIVE_ARMS = Object.freeze([
  "RT",
  "full-r",
  "P",
  "RT-cues",
  "RT-time",
  "RT-context",
  "RT-assoc",
  "RT-modes",
  "RT-meta",
  "RT-strength",
]);
/** The leave-one-outs and the stage (feature-ledger row) each one decides. `RT-scope` is offline only. */
export const MT_LEAVE_ONE_OUTS = Object.freeze({
  "RT-cues": "retrieval.fields (Rehearsal-written cue field)",
  "RT-time": "retrieval.query-cues (time)",
  "RT-context": "retrieval.query-cues (context)",
  "RT-assoc": "retrieval.association-index",
  "RT-modes": "retrieval.recall-modes",
  "RT-meta": "retrieval.metamemory",
  "RT-strength": "retrieval.strength-priors",
  "RT-scope": "retrieval.scope-priors",
});
/** Offline rows the leave-one-outs are read on (the same item-paired rows as T1/T2/T5/T6). */
export const MT_OFFLINE_ARMS = Object.freeze(Object.keys(RT_ARMS));

const round4 = (value) => Math.round(value * 10_000) / 10_000;
const round2 = (value) => Math.round(value * 100) / 100;

// --- T3: the ranking property suite (I13) -----------------------------------------------------------------------

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Synthetic: no prior leaves its band, the terms sum to the prior, and no prior overtakes a relevance gap wider than the band. */
export function bandPropertyViolations({ trials = 5_000, seed = 219_109 } = {}) {
  const random = rng(seed);
  let violations = 0;
  for (let trial = 0; trial < trials; trial += 1) {
    const config = {
      ...DEFAULT_ACTIVATION_CONFIG,
      priorBand: random() * MAX_PRIOR_BAND,
      terms: Object.fromEntries(ACTIVATION_TERMS.map((term) => [term, random() < 0.2 ? 0 : random() * 10])),
    };
    const values = () => Object.fromEntries(ACTIVATION_TERMS.filter(() => random() < 0.8).map((term) => [term, random()]));
    const a = activationOf(random(), values(), config);
    const b = activationOf(random(), values(), config);
    for (const one of [a, b]) {
      if (one.prior < 0 || one.prior > config.priorBand + 1e-12) violations += 1;
      const sum = Object.values(one.terms).reduce((total, value) => total + (value ?? 0), 0);
      if (Math.abs(sum - one.prior) > 1e-12) violations += 1;
    }
    const [high, low] = a.relevance >= b.relevance ? [a, b] : [b, a];
    if (high.relevance - low.relevance > config.priorBand && low.activation >= high.activation) violations += 1;
  }
  return { trials, violations };
}

/** Ordered pairs in one ranking where the lower-ranked hit's relevance beats the higher one's by more than the band. */
export function rankingBandViolations(hits, band) {
  let violations = 0;
  for (let i = 0; i < hits.length; i += 1)
    for (let j = i + 1; j < hits.length; j += 1) if ((hits[j].relevance ?? 0) - (hits[i].relevance ?? 0) > band + 1e-9) violations += 1;
  return violations;
}

const rankingOf = (hits) => hits.map((hit) => [hit.id, round4(hit.score)]);

/**
 * End to end on the frozen parity set, `RT`'s config: (a) every three-scope ranking keeps the band; (b) one scope's
 * notes rank the same whether the fabric binds that scope alone or all three scopes (the other two empty).
 */
export async function rankingPropertySuite({ arm = "RT" } = {}) {
  const set = readRepoJson(SET_FILES.parity);
  const scopes = set.scopes;
  const config = armFabricConfig(arm, "exchange");
  const band = config.retrieval?.priorBand ?? DEFAULT_ACTIVATION_CONFIG.priorBand;
  const byScope = new Map(scopes.map((scope) => [scope.level, scope.resourceId]));
  const records = (filter) =>
    set.notes.flatMap((note, index) => (filter(note) ? [factRecord(note, index, byScope.get(note.scope), PARITY_TENANT)] : []));
  const recallAll = async (fabric) => {
    const out = [];
    for (const query of set.queries)
      out.push((await fabric.recall(query.query, { kinds: MEMORY_NOTE_KINDS, topK: CANDIDATE_TOP_K, minSimilarity: 0 })).hits);
    return out;
  };
  const three = createMemoryVectorStore();
  await three.upsert(records(() => true));
  const threeHits = await recallAll(openFabric(three, config, { tenantId: PARITY_TENANT, bindings: scopes }).fabric);
  const bandViolations = threeHits.reduce((sum, hits) => sum + rankingBandViolations(hits, band), 0);
  let scopeDisagreements = 0;
  let scopeComparisons = 0;
  for (const scope of scopes) {
    const onlyThis = (note) => note.scope === scope.level;
    const single = createMemoryVectorStore();
    await single.upsert(records(onlyThis));
    const multi = createMemoryVectorStore();
    await multi.upsert(records(onlyThis));
    const one = await recallAll(openFabric(single, config, { tenantId: PARITY_TENANT, bindings: [scope] }).fabric);
    const all = await recallAll(openFabric(multi, config, { tenantId: PARITY_TENANT, bindings: scopes }).fabric);
    for (let index = 0; index < one.length; index += 1) {
      scopeComparisons += 1;
      if (JSON.stringify(rankingOf(one[index])) !== JSON.stringify(rankingOf(all[index]))) scopeDisagreements += 1;
    }
  }
  const synthetic = bandPropertyViolations();
  return {
    arm,
    priorBand: band,
    synthetic,
    parity: { queries: set.queries.length, bandViolations, scopeComparisons, scopeDisagreements },
    violations: synthetic.violations + bandViolations + scopeDisagreements,
  };
}

// --- pairing ---------------------------------------------------------------------------------------------------

/** The cluster an item belongs to: its LoCoMo conversation, its lifecycle seed, or its fixture language. */
export function clusterOf(id) {
  const parts = String(id).split(":");
  if (parts[0] === "lifecycle") return `lifecycle:${parts[1]}`;
  if (parts[0].startsWith("q-")) return parts[0].split("-").slice(0, 2).join("-");
  return parts[0];
}

/**
 * Pairs two arms' rows on identical items: same ids, same abilities. A missing or extra item on either side is refused
 * (`gate_mt_arms_paired_on_identical_items`), so no comparison silently drops an item.
 */
export function pairRows(baseRows, armRows, { block = "" } = {}) {
  const ids = (rows) => rows.map((row) => row.id).sort();
  if (JSON.stringify(ids(baseRows)) !== JSON.stringify(ids(armRows)))
    throw new Error(`GateMT: ${block || "rows"} are not paired on identical items`);
  const index = new Map(armRows.map((row) => [row.id, row]));
  return baseRows.map((base) => {
    const arm = index.get(base.id);
    if ((base.ability ?? null) !== (arm.ability ?? null)) throw new Error(`GateMT: ${block} item ${base.id} changed ability`);
    return { id: block ? `${block}/${base.id}` : base.id, cluster: `${block}/${clusterOf(base.id)}`, ability: base.ability, base, arm };
  });
}

/** One paired improvement in points (arm − base, oriented so positive is better), as a memory-model CI entry. */
export function pairedEntry(pairs, metric, { model = "offline", lowerIsBetter = false } = {}) {
  if (!pairs.length) return null;
  const orient = (value) => (lowerIsBetter ? -value : value);
  const rows = (side) =>
    pairs.map((pair) => ({ id: pair.id, cluster: pair.cluster, ability: pair.ability ?? "all", value: metric(pair[side]) }));
  const result = pairedAnalysis(rows("base"), rows("arm"), { metric: (row) => orient(row.value) });
  return {
    n: result.n,
    clusters: result.clusters,
    baseMean: round4(pairs.reduce((sum, pair) => sum + metric(pair.base), 0) / pairs.length),
    armMean: round4(pairs.reduce((sum, pair) => sum + metric(pair.arm), 0) / pairs.length),
    models: [
      {
        model,
        estimate: round2(result.diff * 100),
        ciLow: round2(result.ci95[0] * 100),
        ciHigh: round2(result.ci95[1] * 100),
        p: round4(result.p),
      },
    ],
  };
}

const scored = (rows) => rows.filter((row) => row.gold > 0);

/** T1/T2's paired rows: LoCoMo exchange ingest, the lifecycle snapshots and the LoCoMo snapshots (scored items only). */
export function coverageRows(baseArm, arm) {
  return [
    ...pairRows(scored(baseArm.rows.locomo), scored(arm.rows.locomo), { block: "locomo" }),
    ...pairRows(scored(baseArm.rows.lifecycle), scored(arm.rows.lifecycle), { block: "lifecycle" }),
    ...pairRows(scored(baseArm.rows.locomoSnapshots), scored(arm.rows.locomoSnapshots), { block: "locomo-snapshots" }),
  ];
}

const allRequired = (row) => Number(row.allRequired);
const candidate = (row) => Number(row.candidateGold > 0);
const hit5 = (row) => Number(row.hit5);

function byAbility(pairs, metric) {
  const groups = new Map();
  for (const pair of pairs) {
    const key = `${pair.id.split("/")[0]}:${pair.ability}`;
    groups.set(key, [...(groups.get(key) ?? []), pair]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ability, rows]) => ({
      ability,
      n: rows.length,
      estimate: round2((rows.reduce((sum, pair) => sum + metric(pair.arm) - metric(pair.base), 0) / rows.length) * 100),
    }));
}

/** T6's AUROC gain: a cluster bootstrap of (arm − base) AUROC over the paired abstention items. */
export function aurocEntry(baseRows, armRows, { iterations = 2_000, seed = 7 } = {}) {
  const pairs = pairRows(baseRows, armRows, { block: "abstention" });
  const clusters = new Map();
  for (const pair of pairs) clusters.set(pair.cluster, [...(clusters.get(pair.cluster) ?? []), pair]);
  const keys = [...clusters.keys()];
  const diff = (sample) => {
    const base = sample.map((pair) => pair.base);
    const arm = sample.map((pair) => pair.arm);
    if (!base.some((row) => row.answerable) || !base.some((row) => !row.answerable)) return null;
    return auroc(arm) - auroc(base);
  };
  const random = rng(seed);
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const sample = [];
    for (let j = 0; j < keys.length; j += 1) sample.push(...clusters.get(keys[Math.floor(random() * keys.length)]));
    const value = diff(sample);
    if (value !== null) samples.push(value);
  }
  samples.sort((a, b) => a - b);
  const quantile = (p) => samples[Math.min(samples.length - 1, Math.max(0, Math.round((samples.length - 1) * p)))];
  return {
    n: pairs.length,
    clusters: keys.length,
    baseAuroc: round4(auroc(pairs.map((pair) => pair.base))),
    armAuroc: round4(auroc(pairs.map((pair) => pair.arm))),
    models: [
      {
        model: "offline",
        estimate: round2(diff(pairs) * 100),
        ciLow: round2(quantile(0.025) * 100),
        ciHigh: round2(quantile(0.975) * 100),
      },
    ],
  };
}

/** T4: `identical` when every adapter (Postgres included) returns SQLite's ordered top 32 on every parity query. */
export function parityValue(t4) {
  if (t4?.postgres !== "measured") return null;
  return Object.values(t4.adapters).every((adapter) => adapter.identicalOrdered === t4.queries) ? "identical" : "differs";
}

/** The offline rows of one arm against one comparator arm of the baseline. */
export function offlineComparison(base, arm) {
  const coverage = coverageRows(base, arm);
  const paraphrase = pairRows(base.rows.paraphrase, arm.rows.paraphrase, { block: "paraphrase" });
  const answerable = pairRows(
    base.rows.abstention.filter((row) => row.answerable),
    arm.rows.abstention.filter((row) => row.answerable),
    { block: "abstention" },
  );
  return {
    allRequired: { pooled: pairedEntry(coverage, allRequired), abilities: byAbility(coverage, allRequired) },
    candidateRecall: pairedEntry(coverage, candidate),
    paraphraseHit5: pairedEntry(paraphrase, hit5),
    falseAbstentions: pairedEntry(answerable, (row) => Number(row.abstained), { lowerIsBetter: true }),
    auroc: aurocEntry(base.rows.abstention, arm.rows.abstention),
  };
}

/** The gate M-T evidence the offline reading supports. Live rows (T7, T8's cue share) stay absent: `missing`. */
export function buildOfflineEvidence({ baseline, bench, properties }) {
  const rt = bench.perArm.RT;
  if (!rt) throw new Error("GateMT: the offline reading has no RT arm");
  const vsP = offlineComparison(baseline.perArm.P, rt);
  const vsFullR = offlineComparison(baseline.perArm["full-r"], rt);
  const p95 = (arm, size) => arm.T8?.recall?.[size]?.p95Ms;
  const ratio = (size) => {
    const base = p95(baseline.perArm.P, size);
    const value = p95(rt, size);
    return typeof base === "number" && typeof value === "number" ? round4(value / base) : undefined;
  };
  return {
    schemaVersion: 1,
    kind: "219.1-mt-evidence",
    plan: MT_PLAN,
    task: MT_TASK,
    memoryModelCriteriaHash: frozenMemoryModelHash(),
    gate: MT_GATE_ID,
    partition: MT_PARTITION,
    sources: { baseline: baseline.sourceRevision, rt: bench.sourceRevision },
    reading:
      "offline: RT (plan 219.1 product, full-r config) paired item by item with the Task 2 baseline (e3ddea00). P and full-r recall with one config on every store, so vs-p and vs-full-r read one baseline number; only the snapshot blocks carry Rehearsal's notes. Compact-Bench retention is reported beside (the baseline kept no per-row record), never decisive.",
    rows: {
      T1: { tests: { "vs-full-r": vsFullR.allRequired, "vs-p": vsP.allRequired } },
      T2: { tests: { "vs-full-r": vsFullR.candidateRecall, "vs-p": vsP.candidateRecall } },
      T3: { tests: { violations: { value: properties.violations } } },
      T4: { tests: { parity: { value: parityValue(rt.T4) } } },
      T5: { tests: { paraphrase: vsP.paraphraseHit5, "non-english": { value: rt.T5.nonEnglishHit5 } } },
      T6: { tests: { auroc: vsP.auroc, "false-abstentions": vsP.falseAbstentions } },
      T8: {
        tests: {
          "p95-10k": ratio("10000") === undefined ? null : { value: ratio("10000") },
          "p95-100k": ratio("100000") === undefined ? null : { value: ratio("100000") },
        },
      },
    },
    detail: {
      properties,
      compactBench: {
        baseline: baseline.perArm.P.T1T2["exchange-ingest"]["compact-bench-retention"].pooled,
        RT: rt.T1T2["exchange-ingest"]["compact-bench-retention"].pooled,
      },
      T6: { P: baseline.perArm.P.T6.pooled, RT: rt.T6.pooled },
      T8: { P: baseline.perArm.P.T8, RT: rt.T8 },
      T4: rt.T4,
    },
  };
}

/**
 * A leave-one-out's offline reading, paired with `RT` on identical items. `RT` is the base, so each estimate is
 * (leave-one-out − RT) in points, oriented so positive is better: a negative estimate means the stage helps. The
 * removal is non-inferior on a row when that change's CI lower bound is at least −2 points.
 */
export function leaveOneOutReading(rt, loo) {
  const coverage = coverageRows(rt, loo);
  const paraphrase = pairRows(rt.rows.paraphrase, loo.rows.paraphrase, { block: "paraphrase" });
  const answerable = pairRows(
    rt.rows.abstention.filter((row) => row.answerable),
    loo.rows.abstention.filter((row) => row.answerable),
    { block: "abstention" },
  );
  return {
    allRequired: pairedEntry(coverage, allRequired),
    candidateRecall: pairedEntry(coverage, candidate),
    paraphraseHit5: pairedEntry(paraphrase, hit5),
    falseAbstentions: pairedEntry(answerable, (row) => Number(row.abstained), { lowerIsBetter: true }),
    auroc: aurocEntry(rt.rows.abstention, loo.rows.abstention),
    nonEnglishHit5: { RT: rt.T5.nonEnglishHit5, arm: loo.T5.nonEnglishHit5 },
    changedItems: coverage.filter(
      (pair) => pair.base.selectedGold !== pair.arm.selectedGold || pair.base.candidateGold !== pair.arm.candidateGold,
    ).length,
  };
}

/**
 * `leave_one_out_non_inferior_turns_stage_off_by_default`: a stage whose removal is non-inferior on every measured row
 * (CI lower bound of the removal's paired change ≥ −nonInferiorPoints) is turned off by default unless the owner
 * holds it; a missing row keeps the stage (never decided on absence).
 */
export function leaveOneOutDisposition(rows, { nonInferiorPoints = MEMORY_MODEL_CRITERIA.statistics.nonInferiorPoints, held } = {}) {
  const entries = Object.values(rows);
  if (!entries.length || entries.some((entry) => !entry?.models?.length)) return { default: "keep", reason: "a row is missing" };
  const nonInferior = entries.every((entry) => entry.models.every((model) => model.ciLow >= -nonInferiorPoints));
  if (!nonInferior) return { default: "keep", reason: "removing it is worse on at least one row" };
  if (held) return { default: "keep", reason: `held by the owner: ${held}` };
  return { default: "off", reason: "removing it is non-inferior on every row" };
}

/**
 * `gate_mt_offline_exact_rows_pass_before_paid_run`: the paid screen starts only when T3 and T4 are exact on the
 * committed offline evidence.
 */
export function assertOfflineExactRows(evidence) {
  const verdict = memoryModelGateVerdict(MT_GATE_ID, evidence, { partition: MT_PARTITION });
  for (const row of ["T3", "T4"]) {
    const status = verdict.rows.find((entry) => entry.row === row)?.status;
    if (status !== "pass") throw new Error(`GateMT: ${row} must be exact before any paid run (it reads ${status})`);
  }
  return verdict;
}

// --- CLI -------------------------------------------------------------------------------------------------------

async function writeAtomic(path, value) {
  const url = new URL(path, REPO);
  await mkdir(dirname(url.pathname), { recursive: true });
  const temp = `${url.pathname}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, url.pathname);
}

export async function runOffline({ arms = MT_OFFLINE_ARMS } = {}) {
  const baseline = readRepoJson(MT_BASELINE);
  const bench = await runRetrievalBench({ partition: MT_PARTITION, arms, task: MT_TASK });
  const properties = await rankingPropertySuite();
  const evidence = buildOfflineEvidence({ baseline, bench, properties });
  const leaveOneOuts = Object.fromEntries(
    arms
      .filter((arm) => arm !== "RT")
      .map((arm) => [arm, { stage: MT_LEAVE_ONE_OUTS[arm], ...leaveOneOutReading(bench.perArm.RT, bench.perArm[arm]) }]),
  );
  // The bench rows go to the gate folder; the leave-one-outs' offline readings sit beside the evidence, never decisive.
  await writeAtomic(MT_OFFLINE, bench);
  await writeAtomic(MT_EVIDENCE_FILE, { ...evidence, leaveOneOutsOffline: leaveOneOuts });
  return { evidence, leaveOneOuts, durationSeconds: bench.durationSeconds };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { offline: { type: "boolean" }, arm: { type: "string" }, properties: { type: "boolean" } } });
  if (values.properties) console.log(JSON.stringify(await rankingPropertySuite(), null, 2));
  else if (values.offline) {
    const arms = values.arm ? values.arm.split(",").map((arm) => arm.trim()) : undefined;
    const { evidence, durationSeconds } = await runOffline(arms ? { arms } : {});
    const verdict = memoryModelGateVerdict(MT_GATE_ID, evidence, { partition: MT_PARTITION });
    console.log(
      JSON.stringify(
        { durationSeconds, status: verdict.status, rows: Object.fromEntries(verdict.rows.map((row) => [row.row, row.status])) },
        null,
        2,
      ),
    );
  } else console.error("usage: retrieval-gate.mjs --offline [--arm RT,...] | --properties");
}
