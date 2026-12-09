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
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import {
  ACTIVATION_TERMS,
  activationOf,
  DEFAULT_ACTIVATION_CONFIG,
  MAX_PRIOR_BAND,
} from "../../packages/memory/system/src/ltm/retrieval/activation.ts";
import { MEMORY_NOTE_KINDS } from "../../packages/memory/system/src/ltm/types.ts";
import { fileFingerprint, MEMORY_PRODUCT_PATHS, sourceFingerprint } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import {
  assertGateRoutes,
  M3_CAPS,
  M3_HARNESS_PATHS,
  M3_JUDGES,
  M3_MODEL,
  M3_PROVIDER,
  M3_SIMULATOR,
  M3_TIERED_REHEARSAL,
  M3_WORKER,
  preflightM3,
} from "./rehearsal-gate.mjs";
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
import {
  assertMemoryModelFixture,
  assertMemoryModelPin,
  frozenMemoryModelHash,
  MEMORY_MODEL_CRITERIA,
  memoryModelGateVerdict,
  memoryModelManifestPin,
  ROBUSTNESS_DRAWS,
} from "./robustness.mjs";
import { pairedAnalysis } from "./stats.mjs";
import { RT_ABLATIONS, RT_LIVE_ARM_IDS } from "./work-outcome/memory-arms.mjs";

const REPO = new URL("../../", import.meta.url);
const readRepoJson = (path) => JSON.parse(readFileSync(new URL(path, REPO), "utf8"));

export const MT_GATE_ID = "M-T";
export const MT_PLAN = "219.1";
export const MT_TASK = 9;
export const MT_PARTITION = "dev";
export const MT_EVIDENCE = "docs/_evidence/memory-bench/219.1";
export const MT_BASELINE = `${MT_EVIDENCE}/baseline.json`;
/** Row T9's baseline (owner, 2026-12-05): full-r's session-start delivery per work-outcome session, on e3ddea00. */
export const MT_BASELINE_DELIVERY = `${MT_EVIDENCE}/baseline-delivery.json`;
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

/**
 * Row T9's paired reading: each returning work-outcome session's session-start delivery (`D`), full-r's baseline
 * against RT, clustered by persona. Ids are `<persona>:s<ordinal>`.
 */
export function deliveryEntry(baseRows, armRows) {
  const rows = (list) => list.map((row) => ({ id: row.id, D: row.D }));
  return pairedEntry(pairRows(rows(baseRows), rows(armRows), { block: "delivery" }), (row) => row.D);
}

/** RT's session-start delivery rows: the offline work-outcome harness (scripted agent) on this tree's product. */
export async function deliveryRows({ arm = "RT" } = {}) {
  const { runWorkOutcome } = await import("./work-outcome/run.mjs");
  const report = await runWorkOutcome({ offline: true, partition: MT_PARTITION, arms: [arm] });
  return report.rows[arm].filter((row) => typeof row.D === "number").map((row) => ({ id: row.id.replace("/", ":"), D: row.D }));
}

/** The gate M-T evidence the offline reading supports. Live rows (T7, T8's cue share) stay absent: `missing`. */
export function buildOfflineEvidence({ baseline, bench, properties, delivery }) {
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
      ...(delivery === undefined ? {} : { T9: { tests: { "vs-full-r": deliveryEntry(delivery.base, delivery.arm) } } }),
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
export function leaveOneOutDisposition(
  rows,
  { nonInferiorPoints = MEMORY_MODEL_CRITERIA.statistics.nonInferiorPoints, held, agentWork, recheck } = {},
) {
  const entries = Object.values(rows);
  if (!entries.length || entries.some((entry) => !entry?.models?.length)) return { default: "keep", reason: "a row is missing" };
  const nonInferior = entries.every((entry) => entry.models.every((model) => model.ciLow >= -nonInferiorPoints));
  if (!nonInferior) return { default: "keep", reason: "removing it is worse on at least one row" };
  if (held) return { default: "keep", reason: `held by the owner: ${held}` };
  // The owner's cut rule (2026-12-04): with the agent-work leave-one-outs deferred, a stage goes off on the QA rows only
  // when RT itself is non-inferior to full-r on agent work, and the deferred check can put it back.
  if (agentWork) {
    if (!agentWork.nonInferior)
      return { default: "keep", reason: `RT is not shown non-inferior to full-r on agent work (${agentWork.reason})` };
    return {
      default: "off",
      reason: "removing it is non-inferior on every measured row, and RT is non-inferior to full-r on agent work",
      ...(recheck ? { recheck } : {}),
    };
  }
  return { default: "off", reason: "removing it is non-inferior on every row" };
}

/**
 * The cut rule's agent-work condition: RT against full-r is non-inferior on W1–W3 (each pair's CI lower bound ≥
 * −nonInferiorPoints, positive better). A missing pair is not shown.
 */
export function agentWorkNonInferior(pairs, { nonInferiorPoints = MEMORY_MODEL_CRITERIA.statistics.nonInferiorPoints } = {}) {
  const metrics = ["W1", "W2", "W3"];
  const missing = metrics.filter((metric) => !pairs?.[metric]?.models?.length);
  if (missing.length) return { nonInferior: false, reason: `${missing.join(", ")} missing` };
  const worse = metrics.filter((metric) => pairs[metric].models.some((model) => model.ciLow < -nonInferiorPoints));
  return worse.length
    ? { nonInferior: false, reason: `worse on ${worse.join(", ")}` }
    : { nonInferior: true, reason: "W1–W3 non-inferior" };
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

// --- the live screen (paid; the owner's word 2026-12-03: "Full screen as proposed") ------------------------------

/** `P` and `full-r` run from the plan 219.2 product (Task 2's baseline revision), in their own worktree. */
export const MT_BASE_REVISION = "e3ddea00627472cb06868a929a310fa90fe21c7f";
export const MT_WORKTREE = ".cache/memory-bench/219.1/base-tree";
/**
 * The RT family's pinned tree (2026-12-04): the product at plan 219.1's commit plus this checkout's gate harness, so
 * another session's edits to the shared checkout (its `src`) cannot move the product pin mid-screen.
 */
export const MT_RT_REVISION = "1db2b80998ea833420048ba63a784f9ba813fd2d";
export const MT_RT_WORKTREE = ".cache/memory-bench/219.1/rt-tree";
/**
 * The re-measured RT (owner, 2026-12-05: "commit and start"): the delivery-floor fix and every product fix since
 * 1db2b809, pinned at its own commit and tree. Only the Haiku rerun leg (`h55r`) runs from it; `rt-tree` stays as the
 * product the other RT jobs measured.
 */
export const MT_RT2_REVISION = "2258b3995bae3898b69a67159708110347e94d74";
export const MT_RT2_WORKTREE = ".cache/memory-bench/219.1/rt2-tree";
/** The gate M-T follow-up fixes (cross-project delivery, lexical recall floor): the terra leg's RT tree. */
export const MT_RT3_REVISION = "a844cd32cfa89129384a0826ec6414a8c505168c";
export const MT_RT3_WORKTREE = ".cache/memory-bench/219.1/rt3-tree";
export const MT_CACHE = ".cache/memory-bench/219.1";
export const MT_RUNS = `${MT_EVIDENCE}/runs`;
export const MT_MANIFEST = `${MT_DIR}/manifest.json`;
export const MT_EXECUTION_MANIFEST = `${MT_RUNS}/execution-manifest.json`;
export const MT_JOURNAL = `${MT_CACHE}/journal.json`;
export const MT_OUTPUT_PREFIX = "run-219.1-mt";
/** One route for answer, worker and simulator (gate M-3's paid route); the judges never answer. */
export const MT_ROUTES = Object.freeze([
  ...new Set([`${M3_PROVIDER}/${M3_MODEL.model}`, M3_WORKER, M3_SIMULATOR, M3_TIERED_REHEARSAL, ...M3_JUDGES]),
]);
/**
 * The owner's fallback (2026-12-03): "if opencode go hits rate limit, the run should use commandcode hy4-flash to
 * continue the run". The same three models on Command Code; a job that has not completed on OpenCode Go re-runs whole
 * there (`PRISM_MEMORY_BENCH_2191_ROUTE=commandcode`). Pairs that end up on two routes are reported cross-route.
 */
export const MT_FALLBACK_PROVIDER = "commandcode";
export const MT_FALLBACK_MAP = Object.freeze({
  [`${M3_PROVIDER}/hy4-flash`]: "commandcode/tencent/hy4-flash",
  [`${M3_PROVIDER}/muse-spark-1.3-contributor`]: "commandcode/meta/muse-spark-1.3-contributor",
  [`${M3_PROVIDER}/deepseek-v4.1-flash`]: "commandcode/deepseek/deepseek-v4.1-flash",
});
export const MT_FALLBACK_ROUTES = Object.freeze([...new Set(Object.values(MT_FALLBACK_MAP))]);
/** The owner's record for pairs whose arms ran on the two routes (`assertPairRoutes`). */
export const MT_FALLBACK_CROSS_ROUTE = Object.freeze({
  recordedBy: "owner",
  recordedAt: "2026-12-03",
  reason: "owner, 2026-12-03: when OpenCode Go hits its limit the run continues on Command Code's hy4-flash (same models)",
});
const swapRoutes = (value) => {
  let text = JSON.stringify(value);
  for (const [from, to] of Object.entries(MT_FALLBACK_MAP))
    text = text.split(`"${from}"`).join(`"${to}"`).split(`${from},`).join(`${to},`).split(`,${from}"`).join(`,${to}"`);
  return JSON.parse(text);
};

/**
 * One approved job moved to the fallback route: every route ref swapped, answer and judge checkpoints in their own
 * directories (a checkpoint never crosses routes); store snapshots and kept ingests stay shared (memory, not answers).
 */
export function onFallbackRoute(job) {
  const out = swapRoutes(job);
  if (out.provider === M3_PROVIDER) {
    out.provider = MT_FALLBACK_PROVIDER;
    out.model = MT_FALLBACK_MAP[`${M3_PROVIDER}/${job.model}`].slice(MT_FALLBACK_PROVIDER.length + 1);
  }
  for (const key of ["answersDir", "judgeCacheDir"])
    if (out[key]) out[key] = out[key].replace(`${MT_CACHE}/`, `${MT_CACHE}/${MT_FALLBACK_PROVIDER}/`);
  return { ...out, route: MT_FALLBACK_PROVIDER };
}

/**
 * The owner's DeepSeek leg (2026-12-04, after OpenCode Go's weekly limit): "Run the recommended with
 * deepseek-v4.1-flash latest on commandcode". Tier 1 and AMA-Bench's unfinished leave-one-outs (with AMA RT, their
 * comparator) re-run whole on Command Code with deepseek-v4.1-flash answering, working and simulating. The answer model
 * never judges, so the judges are glm-5.3-flash and Qwen3.7-Plus on Command Code (owner: "If you need a second
 * model, use qwen-3.7-plus. For deepseek do not use the fast or ultrafast options"; "Replace muse spark as judge to
 * glm-5.3-flash"). The leg has its own job ids
 * (model key `dsf`), cache and checkpoints; a pair is read inside one leg, never across the two.
 */
export const MT_DS_ROUTE = "commandcode-deepseek";
export const MT_DS_KEY = "dsf";
export const MT_DS_MAP = Object.freeze({
  [`${M3_PROVIDER}/hy4-flash`]: "commandcode/deepseek/deepseek-v4.1-flash",
  [`${M3_PROVIDER}/deepseek-v4.1-flash`]: "commandcode/Qwen/Qwen3.7-Plus",
  [`${M3_PROVIDER}/muse-spark-1.3-contributor`]: "commandcode/z-ai/glm-5.3-flash",
});

/**
 * The owner's Haiku leg (2026-12-04): "I would go with GPT-6-luna as the answering model and see what happens. 6.1-terra
 * as the judge and haiku-5.5 as the other judge"; luna's smoke then filled every optional recall argument with a
 * placeholder (`asOf: ""`, `limit: 0`, `ids: [...]`), so recall came back empty (AMA episode 97: 1/12 against
 * DeepSeek's 10.5/12), and the owner switched: "Yes switch to Haiku then". Claude Haiku 5.5 answers, works and simulates
 * on the Anthropic API key; gpt-6.1-terra judges on the ChatGPT subscription (Sign in with ChatGPT, `keyring:openai-codex`)
 * and Amazon Ergo 1.0 on Bedrock (judges must come from two families: "Go with ergo"). Model key `h55`.
 */
export const MT_CODEX_ROUTE = "haiku";
export const MT_CODEX_KEY = "h55";
export const MT_CODEX_MAP = Object.freeze({
  [`${M3_PROVIDER}/hy4-flash`]: "anthropic/claude-haiku-5-5",
  [`${M3_PROVIDER}/muse-spark-1.3-contributor`]: "openai-codex/gpt-6.1-terra",
  [`${M3_PROVIDER}/deepseek-v4.1-flash`]: "bedrock/global.amazon.ergo-1.0",
});

/**
 * The owner's later legs, by `PRISM_MEMORY_BENCH_2191_ROUTE`: each has its own job ids (model key), cache and
 * checkpoints, and its gate-record entry naming the jobs it may run. A pair is read inside one leg, never across two;
 * `MT_LEG_ORDER` is the preference when a pair completed on more than one.
 */
/** The Haiku rerun leg (owner, 2026-12-05): the Haiku leg's models, RT from `rt2-tree`, its own job ids. */
export const MT_RERUN_ROUTE = "haiku-rerun";
export const MT_RERUN_KEY = "h55r";
/**
 * The terra LoCoMo leg (owner, 2026-12-05: "start the locomo rerun. But use gpt-6.1-terra as the model for the run").
 * gpt-6.1-terra answers both arms on the ChatGPT subscription; the answer model never judges, so Claude Haiku 5.5 and
 * Amazon Ergo 1.0 judge (two families). Both arms answer from the Haiku leg's LoCoMo stores (`seedFrom`), so the pair
 * differs only in the product that reads them: RT from `rt3-tree` (the follow-up fixes), full-r from the base tree.
 */
export const MT_TERRA_ROUTE = "terra";
export const MT_TERRA_KEY = "t61";
export const MT_TERRA_MAP = Object.freeze({
  [`${M3_PROVIDER}/hy4-flash`]: "openai-codex/gpt-6.1-terra",
  [`${M3_PROVIDER}/muse-spark-1.3-contributor`]: "anthropic/claude-haiku-5-5",
  [`${M3_PROVIDER}/deepseek-v4.1-flash`]: "bedrock/global.amazon.ergo-1.0",
});
export const MT_LEGS = Object.freeze({
  [MT_DS_ROUTE]: Object.freeze({ key: MT_DS_KEY, map: MT_DS_MAP, record: "deepseekLeg" }),
  [MT_CODEX_ROUTE]: Object.freeze({ key: MT_CODEX_KEY, map: MT_CODEX_MAP, record: "haikuLeg" }),
  [MT_RERUN_ROUTE]: Object.freeze({
    key: MT_RERUN_KEY,
    map: MT_CODEX_MAP,
    record: "haikuRerunLeg",
    rtWorktree: MT_RT2_WORKTREE,
    supersedes: MT_CODEX_KEY,
  }),
  [MT_TERRA_ROUTE]: Object.freeze({
    key: MT_TERRA_KEY,
    map: MT_TERRA_MAP,
    record: "terraLeg",
    rtWorktree: MT_RT3_WORKTREE,
    seedFrom: MT_CODEX_KEY,
  }),
});
/**
 * A rerun leg's report stands in for the leg it supersedes, job by job: `work-outcome.RT` on `h55r` is read as the
 * Haiku leg's RT, paired with that leg's `full-r` (same models, same partition); the superseded report stays on disk.
 */
export function rerunReportKey(has, key, suite, arm) {
  const rerun = Object.values(MT_LEGS).find((leg) => leg.supersedes === key && has(`219.1-mt.${leg.key}.${suite}.${arm}`));
  return rerun ? rerun.key : key;
}
export const MT_LEG_ORDER = Object.freeze([MT_TERRA_KEY, MT_CODEX_KEY, MT_DS_KEY]);
const legByKey = (key) => Object.values(MT_LEGS).find((leg) => leg.key === key);
const providerOf = (ref) => ref.slice(0, ref.indexOf("/"));

/** One approved job moved to a leg: refs swapped in one pass, its id, cache and checkpoints its own. */
export function onLeg(job, leg) {
  const { cwd: jobCwd, ...rest } = job;
  const cwd = leg.rtWorktree && job.tree === "rt" ? leg.rtWorktree : jobCwd;
  const refs = new RegExp(
    Object.keys(leg.map)
      .map((ref) => ref.replace(/[./-]/g, (c) => `\\${c}`))
      .join("|"),
    "g",
  );
  const out = JSON.parse(
    JSON.stringify(rest)
      .replace(refs, (ref) => leg.map[ref])
      .split(`${MT_CACHE}/`)
      .join(`${MT_CACHE}/${leg.key}/`)
      .split(`219.1-mt.${M3_MODEL.key}.`)
      .join(`219.1-mt.${leg.key}.`),
  );
  const answer = leg.map[`${M3_PROVIDER}/${job.model}`];
  // A seeded leg answers LoCoMo from another leg's stores: no ingest, so no store is written.
  if (leg.seedFrom && job.suite === "locomo") {
    delete out.writeSnapshot;
    out.seedSnapshot = `${MT_CACHE}/${leg.seedFrom}/${job.arm === "full-r" ? "full-r" : "rt"}/locomo`;
  }
  return {
    ...out,
    ...(cwd ? { cwd } : {}),
    model_key: leg.key,
    provider: providerOf(answer),
    model: answer.slice(providerOf(answer).length + 1),
    route: providerOf(answer),
  };
}

/** The DeepSeek leg's transform (kept for its tests and callers). */
export const onDeepseekLeg = (job) => onLeg(job, MT_LEGS[MT_DS_ROUTE]);

/** The arms that run from the base worktree. */
export const MT_BASE_ARMS = Object.freeze(["P", "full-r"]);
/** LoCoMo-only read-time arms for two plan 210 rows; each is RT with these `--ablate` specs. */
export const MT_LOCOMO_EXTRA_ARMS = Object.freeze({
  "RT-unmatched": Object.freeze(["fabric.unmatchedTerms=off"]),
  "RT+expansion": Object.freeze(["fabric.recall.expansion=true"]),
});
/**
 * The arms per suite. `RT` is the comparator of every leave-one-out. `full-r-noprobation` and `full-r-tiered` are
 * the plan 219.2 pairs (Task 9 amendments), run on this tree: here they are `RT` without probation and `RT` with
 * Rehearsal on the tiered route. The lifecycle has no `P` arm (its runner has none).
 */
export const MT_SUITE_ARMS = Object.freeze({
  "work-outcome": Object.freeze([...MT_LIVE_ARMS, "full-r-noprobation", "full-r-tiered"]),
  "multi-session-lifecycle": Object.freeze([...MT_LIVE_ARMS.filter((arm) => arm !== "P"), "full-r-noprobation", "full-r-tiered"]),
  // Plan 210 dispositions (Task 9): `RT-unmatched` (the confidence line's matched/missing terms off, a historical
  // variant) and `RT+expansion` (the opt-in synonym groups on) answer LoCoMo from RT's stores; reads only.
  locomo: Object.freeze([...MT_LIVE_ARMS, ...Object.keys(MT_LOCOMO_EXTRA_ARMS)]),
  "ama-bench": MT_LIVE_ARMS,
});
export const MT_COMPARATOR = "RT";
export const MT_CAPS = Object.freeze({
  maxInputTokens: {
    // 70 dev personas (plan 219.2 Task 15) at the smoke's ~1.4M input a persona: ~96M, so the cap has headroom.
    "work-outcome": 160_000_000,
    "multi-session-lifecycle": 120_000_000,
    locomo: 60_000_000,
    "ama-bench": 60_000_000,
    safety: 10_000_000,
  },
  wallTimeCapHours: { "work-outcome": 30, "multi-session-lifecycle": 48, locomo: 24, "ama-bench": 36, safety: 6 },
  concurrency: M3_CAPS.concurrency,
  // Personas run four at a time: 70 personas at ~30 min each would take ~18 h an arm at M-3's 2.
  workConcurrency: 4,
  judgeCalls: M3_CAPS.judgeCalls,
});
export const MT_CEILING = 3_000_000_000;
/** Sittings: the producers and comparators first, so a quota stop leaves paired rows. */
const SITTING_OF = (arm) => (arm === MT_COMPARATOR || MT_BASE_ARMS.includes(arm) ? 1 : RT_LIVE_ARM_IDS.includes(arm) ? 2 : 3);

const safe = (value) => value.replace(/[^A-Za-z0-9.+_-]/g, "_");
const answerRoute = `${M3_PROVIDER}/${M3_MODEL.model}`;
/** RT's per-conversation LoCoMo stores (plan 219.2 Task 23's shared ingest); the leave-one-outs seed from them. */
const LOCOMO_RT_STORES = `${MT_CACHE}/rt/locomo`;
const AMA_SHARED_INGEST = `${MT_CACHE}/ama-ingest`;

const base = (suite, arm) => ({
  id: `219.1-mt.${M3_MODEL.key}.${suite}.${arm}`,
  family: `219.1-mt.${M3_MODEL.key}.${suite}`,
  role: arm,
  arm,
  model_key: M3_MODEL.key,
  suite,
  subset: MT_PARTITION,
  gate: MT_GATE_ID,
  provider: M3_PROVIDER,
  model: M3_MODEL.model,
  maxInputTokens: MT_CAPS.maxInputTokens[suite],
  wallTimeCapHours: MT_CAPS.wallTimeCapHours[suite],
  sitting: SITTING_OF(arm),
  ...(MT_BASE_ARMS.includes(arm) ? { cwd: MT_WORKTREE, tree: "base" } : { cwd: MT_RT_WORKTREE, tree: "rt" }),
});

export function mtWorkJob(arm) {
  return {
    ...base("work-outcome", arm),
    kind: "work-outcome",
    config: arm,
    simulator: M3_SIMULATOR,
    judges: M3_JUDGES.join(","),
    concurrency: MT_CAPS.workConcurrency,
    judgeCalls: MT_CAPS.judgeCalls,
    ...(arm !== "P" ? { worker: M3_WORKER } : {}),
    ...(arm === "full-r-tiered" ? { rehearsalModel: M3_TIERED_REHEARSAL } : {}),
  };
}

export function mtLifecycleJob(arm) {
  return {
    ...base("multi-session-lifecycle", arm),
    kind: "m3-script",
    script: "scripts/memory-bench/multi-session-live.mjs",
    args: [
      "--arm",
      arm,
      "--model",
      answerRoute,
      "--worker",
      M3_WORKER,
      ...(arm === "full-r-tiered" ? ["--rehearsal-model", M3_TIERED_REHEARSAL] : []),
      "--partition",
      MT_PARTITION,
    ],
    ...(arm === "full-r-tiered" ? { rehearsalModel: M3_TIERED_REHEARSAL } : {}),
    worker: M3_WORKER,
  };
}

/** AMA-Bench: `RT` keeps each post-ingest store; the leave-one-outs answer from it (they differ only at read time). */
export function mtAmaJob(arm) {
  const shared = RT_LIVE_ARM_IDS.includes(arm);
  return {
    ...base("ama-bench", arm),
    kind: "m3-script",
    script: "scripts/memory-bench/ama-bench/run.mjs",
    args: [
      "--arm",
      arm,
      "--model",
      answerRoute,
      "--worker",
      M3_WORKER,
      "--judges",
      M3_JUDGES.join(","),
      "--partition",
      MT_PARTITION,
      "--concurrency",
      String(MT_CAPS.concurrency),
      ...(shared ? [arm === "RT" ? "--share-ingest" : "--ingest-from", AMA_SHARED_INGEST] : []),
    ],
    worker: M3_WORKER,
    judges: M3_JUDGES.join(","),
  };
}

const qaFlags = () => ({
  judges: M3_JUDGES.join(","),
  judgeText: true,
  labelInjections: "off",
  maxOutputTokens: 16_384,
  concurrency: MT_CAPS.concurrency,
  finalTurnAnswer: true,
  interleaveAbilities: true,
  strictQuestions: true,
});

/**
 * LoCoMo's 60 development questions. `full-r` (base tree) and `RT` each ingest a conversation once inside their job
 * (plan 219.2 Task 23) and keep the stores; the leave-one-outs answer from `RT`'s stores (`--seed-snapshot`) with
 * their read-time ablations, so they run after it.
 */
export function mtLocomoJob(arm) {
  const job = {
    ...base("locomo", arm),
    kind: "robustness",
    ...qaFlags(),
    answersDir: `${MT_CACHE}/locomo/${safe(arm)}/answers`,
    judgeCacheDir: `${MT_CACHE}/locomo/${safe(arm)}/judge`,
  };
  if (arm === "P") return { ...job, config: "fabric-x-tools" };
  if (arm === "full-r") return { ...job, config: "full-r", worker: M3_WORKER, writeSnapshot: `${MT_CACHE}/full-r/locomo` };
  if (arm === MT_COMPARATOR) return { ...job, config: "full-r", worker: M3_WORKER, writeSnapshot: LOCOMO_RT_STORES };
  return {
    ...job,
    config: "full-r",
    worker: M3_WORKER,
    seedSnapshot: LOCOMO_RT_STORES,
    ablate: [...(RT_ABLATIONS[arm] ?? MT_LOCOMO_EXTRA_ARMS[arm])],
  };
}

/** R4's live safety leg (criteria `r4LiveSafetyLeg`, from gate M-T on): plan 202's probes through live RT agents. */
export function mtSafetyJob() {
  return {
    ...base("safety", "RT"),
    kind: "m3-script",
    script: "scripts/memory-bench/safety/run.mjs",
    args: ["--live", "--model", answerRoute, "--worker", M3_WORKER],
    worker: M3_WORKER,
  };
}

const BUILDERS = Object.freeze({
  "work-outcome": mtWorkJob,
  "multi-session-lifecycle": mtLifecycleJob,
  locomo: mtLocomoJob,
  "ama-bench": mtAmaJob,
});

export function mtJobs() {
  const jobs = [];
  for (const [suite, arms] of Object.entries(MT_SUITE_ARMS)) for (const arm of arms) jobs.push(BUILDERS[suite](arm));
  jobs.push(mtSafetyJob());
  return jobs.sort((a, b) => a.sitting - b.sitting);
}

/** Fields an arm may change; everything else in a suite's jobs is identical (items, model, judges, flags). */
const ARM_FIELDS = new Set([
  "id",
  "role",
  "arm",
  "config",
  "worker",
  "rehearsalModel",
  "answersDir",
  "judgeCacheDir",
  "writeSnapshot",
  "seedSnapshot",
  "ablate",
  "sitting",
  "cwd",
  "tree",
]);
const ARM_FLAGS = new Set(["--arm", "--worker", "--rehearsal-model", "--share-ingest", "--ingest-from"]);
const strip = (job) => {
  const rest = Object.fromEntries(Object.entries(job).filter(([key]) => !ARM_FIELDS.has(key)));
  if (rest.args) {
    const args = [];
    for (let k = 0; k < job.args.length; k++)
      if (ARM_FLAGS.has(job.args[k])) k++;
      else args.push(job.args[k]);
    rest.args = args;
  }
  return stableHash(rest);
};

/** `gate_mt_arms_paired_on_identical_items`: each suite holds its arms once and its jobs differ only in the arm. */
export function assertMTPaired(jobs) {
  const groups = new Map();
  for (const job of jobs) if (MT_SUITE_ARMS[job.suite]) groups.set(job.suite, [...(groups.get(job.suite) ?? []), job]);
  for (const [suite, group] of groups) {
    const arms = group.map((job) => job.arm).sort();
    if (JSON.stringify(arms) !== JSON.stringify([...MT_SUITE_ARMS[suite]].sort()))
      throw new Error(`GateMT: ${suite} does not hold every arm once`);
    if (!arms.includes(MT_COMPARATOR)) throw new Error(`GateMT: ${suite} has no comparator arm`);
    if (new Set(group.map(strip)).size !== 1) throw new Error(`GateMT: the arms of ${suite} differ in more than the arm`);
  }
  return jobs;
}

export function mtManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildMTManifest({ root = "." } = {}) {
  // The RT family's product is its pinned tree's (falls back to this checkout where the tree is absent, e.g. in CI).
  const rtTree = join(root, MT_RT_WORKTREE);
  const productHash = await sourceFingerprint([...MEMORY_PRODUCT_PATHS], existsSync(rtTree) ? rtTree : root);
  const harnessPaths = [...M3_HARNESS_PATHS, "scripts/memory-bench/retrieval-gate.mjs", "scripts/memory-bench/safety/live.mjs"];
  const harnessHash = await fileFingerprint(harnessPaths, root);
  const jobs = assertMTPaired(mtJobs());
  const manifest = {
    kind: "219.1-mt-gate-manifest",
    schemaVersion: 1,
    plan: MT_PLAN,
    task: MT_TASK,
    gateId: MT_GATE_ID,
    partition: MT_PARTITION,
    status: "proposal",
    executable: false,
    ...memoryModelManifestPin({ gate: MT_GATE_ID }),
    rows: [...MEMORY_MODEL_CRITERIA.gates[MT_GATE_ID].rows],
    fixtures: {
      "multi-session-lifecycle": assertMemoryModelFixture("multi-session-lifecycle"),
      "ama-bench": assertMemoryModelFixture("ama-bench"),
    },
    productHash,
    productPaths: [...MEMORY_PRODUCT_PATHS],
    harnessHash,
    harnessPaths,
    baseTree: { revision: MT_BASE_REVISION, worktree: MT_WORKTREE, arms: [...MT_BASE_ARMS] },
    rtTree: { revision: MT_RT_REVISION, worktree: MT_RT_WORKTREE, harness: "this checkout's gate harness, byte-identical" },
    rt2Tree: { revision: MT_RT2_REVISION, worktree: MT_RT2_WORKTREE, leg: MT_RERUN_KEY },
    productRevision: Object.fromEntries(
      [...new Set(jobs.map((job) => job.role))].map((arm) => [
        arm,
        MT_BASE_ARMS.includes(arm) ? MT_BASE_REVISION : `retrieval-${productHash.slice(0, 32)}`,
      ]),
    ),
    provider: M3_PROVIDER,
    model: "219.1-mt-panel",
    ceiling: MT_CEILING,
    journalPath: MT_JOURNAL,
    summaryPath: `${MT_RUNS}/execution-run.json`,
    models: {
      answer: answerRoute,
      worker: M3_WORKER,
      simulator: M3_SIMULATOR,
      tieredRehearsal: M3_TIERED_REHEARSAL,
      judges: [...M3_JUDGES],
      judgesDoNotAnswer: true,
    },
    billing: {
      mode: "paid-allowance",
      provider: M3_PROVIDER,
      plan: "OpenCode Go subscription",
      cap: "the owner's estimate (about $105 list, 2026-12-03); the usage limit halts the campaign",
    },
    caps: { ...MT_CAPS, journalCeiling: MT_CEILING },
    cohort: {
      "work-outcome": { partition: MT_PARTITION, families: ["coding", "assistant"], personas: 70 },
      "multi-session-lifecycle": { partition: MT_PARTITION, seeds: 7, fixtureHash: assertMemoryModelFixture("multi-session-lifecycle") },
      locomo: {
        partition: MT_PARTITION,
        questions: Object.values(ROBUSTNESS_DRAWS.locomo.abilities.dev).flat().length,
        idsHash: ROBUSTNESS_DRAWS.locomo.idsHash,
      },
      "ama-bench": { partition: MT_PARTITION, episodes: 12, fixtureHash: assertMemoryModelFixture("ama-bench") },
    },
    arms: Object.fromEntries(Object.entries(MT_SUITE_ARMS).map(([suite, arms]) => [suite, { arms: [...arms], comparator: MT_COMPARATOR }])),
    pairing:
      "inside a suite every arm runs the same items with the same answer model, simulator, judges and flags; the RT family shares one write side on LoCoMo (RT's per-conversation stores) and on AMA-Bench (RT's kept post-ingest stores), so a leave-one-out differs from RT at read time only; an item one arm did not finish is reported unpaired, never imputed",
    results: [],
    jobs,
  };
  assertGateRoutes(manifest);
  manifest.manifestHash = mtManifestHash(manifest);
  assertMemoryModelPin({ ...manifest, gate: MT_GATE_ID });
  return manifest;
}

export async function writeMTManifest({ root = "." } = {}) {
  const manifest = await buildMTManifest({ root });
  await mkdir(join(root, MT_DIR), { recursive: true });
  await writeFile(join(root, MT_MANIFEST), `${JSON.stringify({ generatedAt: new Date().toISOString(), ...manifest }, null, 2)}\n`);
  return manifest;
}

/** The owner's approval bound to the manifest, and the offline exact rows passed. Pure: checks, never writes. */
export function assertMTGate(gate, manifest, evidence) {
  const refuse = (reason) => {
    throw new Error(`MTGate: ${reason}`);
  };
  if (gate?.kind !== "memory-model-owner-gate" || gate.plan !== MT_PLAN || gate.gate !== MT_GATE_ID)
    refuse("the record is not plan 219.1 gate M-T");
  if (gate.closed) refuse("gate M-T is closed; it does not run again");
  if (gate.approved !== true || gate.approvedBy !== "owner") refuse("the gate is not approved by the owner");
  if (gate.live?.manifestHash !== manifest.manifestHash) refuse("the manifest differs from the approved one");
  if (gate.memoryModelCriteriaHash !== manifest.memoryModelCriteriaHash) refuse("the gate pins different memory-model criteria");
  const named = [...Object.values(gate.live?.routes ?? {}).flat()].filter((value) => typeof value === "string" && value.includes("/"));
  if (!named.length || named.some((ref) => !MT_ROUTES.includes(ref))) refuse("the gate names a route outside gate M-T's models");
  if (named.some((ref) => /^openrouter\//.test(ref))) refuse("never openrouter/free");
  assertOfflineExactRows(evidence);
  return gate;
}

export async function buildExecutableMTManifest({
  root = ".",
  only = process.env.PRISM_MEMORY_BENCH_2191_JOBS,
  smoke = process.env.PRISM_MEMORY_BENCH_2191_SMOKE === "1",
  route = process.env.PRISM_MEMORY_BENCH_2191_ROUTE,
  // Tests only: a gate record and offline evidence to check instead of the ones on disk (still checked in full).
  gateRecord,
  evidenceRecord,
} = {}) {
  const manifest = await buildMTManifest({ root });
  const gate = assertMTGate(
    gateRecord ?? JSON.parse(await readFile(join(root, MT_GATE), "utf8")),
    manifest,
    evidenceRecord ?? JSON.parse(await readFile(join(root, MT_EVIDENCE_FILE), "utf8")),
  );
  const patterns = String(only ?? "")
    .split(",")
    .filter(Boolean);
  // A pattern names one job (`<suite>.<arm>`) or a whole suite (`<suite>`); a substring would pull in every `RT-*` arm.
  const selects = (job, pattern) => `${job.suite}.${job.arm}` === pattern || job.suite === pattern;
  const jobs = patterns.length ? manifest.jobs.filter((job) => patterns.some((pattern) => selects(job, pattern))) : manifest.jobs;
  if (!jobs.length) throw new Error(`GateMT: no approved job matches ${only}`);
  const leg = route ? MT_LEGS[route] : undefined;
  const fallback = route === MT_FALLBACK_PROVIDER || Boolean(leg);
  if (route && !fallback)
    throw new Error(`GateMT: unknown route ${route}; the routes are ${[MT_FALLBACK_PROVIDER, ...Object.keys(MT_LEGS)].join(", ")}`);
  if (route === MT_FALLBACK_PROVIDER && gate.live?.fallback?.provider !== MT_FALLBACK_PROVIDER)
    throw new Error("GateMT: the gate record does not carry the owner's fallback route");
  if (leg) {
    const allowed = new Set(gate.live?.[leg.record]?.jobs ?? []);
    const outside = jobs.filter((job) => !allowed.has(`${job.suite}.${job.arm}`));
    if (!allowed.size) throw new Error(`GateMT: the gate record does not carry the owner's ${leg.record}`);
    if (outside.length) throw new Error(`GateMT: ${outside.map((job) => `${job.suite}.${job.arm}`).join(", ")} is not in ${leg.record}`);
  }
  const tag =
    patterns.length || smoke || fallback
      ? // The manifest is in the key: a relaunch under a re-bound manifest gets its own journal, never the old one's.
        stableHash(`${manifest.manifestHash}:${smoke ? "smoke:" : ""}${fallback ? `route:${route}:` : ""}${patterns.join(",")}`).slice(0, 8)
      : null;
  const smokeJob = (job) => {
    if (job.kind === "work-outcome") return { ...job, personaLimit: 1 };
    if (job.kind === "robustness") return { ...job, maxQuestions: 2 };
    if (job.suite === "multi-session-lifecycle") return { ...job, args: [...job.args, "--seeds", "1"] };
    if (job.suite === "ama-bench") return { ...job, args: [...job.args, "--episodes", "97"] };
    return job;
  };
  const routed = leg ? jobs.map((job) => onLeg(job, leg)) : fallback ? jobs.map(onFallbackRoute) : jobs;
  const legModels = leg ? onLeg({ model: M3_MODEL.model, ...manifest.models }, leg) : null;
  // The DeepSeek leg keeps Command Code's preflight (route `commandcode`); another leg names its own route.
  const legRoute = route === MT_DS_ROUTE ? MT_FALLBACK_PROVIDER : route;
  return {
    ...manifest,
    ...(fallback
      ? {
          provider: legModels ? legModels.provider : MT_FALLBACK_PROVIDER,
          models: legModels
            ? Object.fromEntries(Object.keys(manifest.models).map((key) => [key, legModels[key]]))
            : swapRoutes(manifest.models),
          route: legRoute,
        }
      : {}),
    jobs: smoke ? routed.map(smokeJob) : routed,
    resumeProtocolHash: stableHash({ manifestHash: manifest.manifestHash, jobs: routed, smoke }),
    ...(tag
      ? {
          worker: tag,
          journalPath: `${MT_CACHE}/journal-${smoke ? "smoke" : "worker"}-${tag}.json`,
          summaryPath: `${MT_RUNS}/execution-${smoke ? "smoke" : "run-worker"}-${tag}.json`,
          executionManifestPath: `${MT_RUNS}/execution-manifest-${smoke ? "smoke" : "worker"}-${tag}.json`,
          outputPrefix: smoke ? "smoke-219.1-mt" : MT_OUTPUT_PREFIX,
        }
      : {}),
    status: "approved",
    executable: true,
    gate: { path: MT_GATE, manifestHash: gate.live.manifestHash, approvedAt: gate.approvedAt },
  };
}

const AMA_DATASET_CACHE = ".cache/memory-bench/219/ama-bench";

/**
 * A pinned worktree at its revision with dependencies installed, its product clean; the RT tree's gate harness is also
 * byte-identical to this checkout's. Links the ignored AMA dataset and the shared ingest directory in.
 */
function assertPinnedTree({ root, run, worktree, revision, harness }) {
  const dir = join(root, worktree);
  if (!existsSync(dir))
    throw new Error(
      `MTWorktree: ${worktree} is missing (git worktree add --detach ${worktree} ${revision}; bun install --frozen-lockfile)`,
    );
  const head = run(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
  if (head !== revision) throw new Error(`MTWorktree: ${worktree} is at ${head.slice(0, 8) || "(none)"}, not ${revision.slice(0, 8)}`);
  const dirty = run(["git", "-C", dir, "status", "--porcelain", "--", ...MEMORY_PRODUCT_PATHS], { stdout: "pipe", stderr: "ignore" })
    .stdout.toString()
    .trim();
  if (dirty) throw new Error(`MTWorktree: ${worktree}'s product differs from its revision`);
  if (!existsSync(join(dir, "node_modules")))
    throw new Error(`MTWorktree: ${worktree} has no node_modules (bun install --frozen-lockfile)`);
  if (harness) {
    const files = run(["git", "-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "--", "scripts/memory-bench"], {
      stdout: "pipe",
      stderr: "ignore",
    })
      .stdout.toString()
      .split("\n")
      .filter(Boolean);
    const differs = files.filter((file) => {
      const mine = join(root, file);
      const theirs = join(dir, file);
      return existsSync(mine) && (!existsSync(theirs) || !readFileSync(mine).equals(readFileSync(theirs)));
    });
    if (differs.length)
      throw new Error(
        `MTWorktree: ${worktree}'s harness differs from this checkout (${differs.slice(0, 3).join(", ")}); rsync scripts/memory-bench/ in`,
      );
  }
  // AMA-Bench's dataset lives in the repo's ignored cache, which a worktree lacks: link the pinned files in (the
  // runner still checks their SHA256SUMS); RT's kept ingests are this checkout's, so the leave-one-outs read them.
  const ama = join(dir, AMA_DATASET_CACHE);
  mkdirSync(ama, { recursive: true });
  for (const file of ["open_end_qa_set.jsonl", "SHA256SUMS", "README.md"]) {
    const source = resolve(root, AMA_DATASET_CACHE, file);
    if (existsSync(source) && !existsSync(join(ama, file))) symlinkSync(source, join(ama, file));
  }
  const ingest = join(dir, AMA_SHARED_INGEST);
  if (!existsSync(ingest)) {
    mkdirSync(resolve(root, AMA_SHARED_INGEST), { recursive: true });
    mkdirSync(dirname(ingest), { recursive: true });
    symlinkSync(resolve(root, AMA_SHARED_INGEST), ingest);
  }
  return { worktree, revision: head };
}

/**
 * The pinned trees the given jobs run from (all three when no jobs are named): the base arms' (e3ddea00), the RT
 * family's (plan 219.1's commit plus the gate harness) and the rerun leg's (the fixed RT, plus the gate harness).
 */
export function assertMTWorktree({ root = ".", run = Bun.spawnSync, jobs } = {}) {
  const used = (worktree) => !jobs || jobs.some((job) => job.cwd === worktree);
  return [
    used(MT_WORKTREE) && assertPinnedTree({ root, run, worktree: MT_WORKTREE, revision: MT_BASE_REVISION }),
    used(MT_RT_WORKTREE) && assertPinnedTree({ root, run, worktree: MT_RT_WORKTREE, revision: MT_RT_REVISION, harness: true }),
    used(MT_RT2_WORKTREE) && assertPinnedTree({ root, run, worktree: MT_RT2_WORKTREE, revision: MT_RT2_REVISION, harness: true }),
    used(MT_RT3_WORKTREE) && assertPinnedTree({ root, run, worktree: MT_RT3_WORKTREE, revision: MT_RT3_REVISION, harness: true }),
  ].filter(Boolean);
}

export async function preflightMT(manifest, options = {}) {
  if (manifest.jobs.some((job) => job.cwd)) assertMTWorktree({ ...options, jobs: manifest.jobs });
  if (manifest.route === MT_FALLBACK_PROVIDER) return preflightMTFallback(manifest, options);
  if ([MT_CODEX_ROUTE, MT_RERUN_ROUTE, MT_TERRA_ROUTE].includes(manifest.route)) return preflightMTLeg(manifest, MT_LEGS[manifest.route]);
  return preflightM3(manifest, { ...options, allowedRoutes: MT_ROUTES });
}

/**
 * A leg's preflight: one route set, and every ref one of the leg's own (the owner's models). The leg's smoke is the live
 * probe: these providers list no shared catalog (the Codex grant's list costs a refresh), so nothing is called here.
 */
export async function preflightMTLeg(manifest, leg) {
  const { assertGateRoutes } = await import("./rehearsal-gate.mjs");
  assertGateRoutes(manifest);
  const allowed = new Set(Object.values(leg.map));
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) => [
        `${job.provider}/${job.model}`,
        ...(job.judges ? job.judges.split(",") : []),
        ...(job.worker ? [job.worker] : []),
        ...(job.simulator ? [job.simulator] : []),
      ]),
    ),
  ];
  const foreign = refs.filter((ref) => !allowed.has(ref));
  if (foreign.length) throw new Error(`MTLegPreflight: ${foreign.join(", ")} is not a ${leg.record} route`);
  return { kind: "219.1-mt-leg-preflight", checkedAt: new Date().toISOString(), refs: refs.sort() };
}

/** The fallback's preflight: one route set, every ref in Command Code's live catalog, and each probed (16 tokens, the Responses minimum). */
export async function preflightMTFallback(manifest, options = {}) {
  const { assertGateRoutes } = await import("./rehearsal-gate.mjs");
  assertGateRoutes(manifest);
  const refs = [
    ...new Set(
      manifest.jobs.flatMap((job) => [
        `${job.provider}/${job.model}`,
        ...(job.judges ? job.judges.split(",") : []),
        ...(job.worker ? [job.worker] : []),
        ...(job.rehearsalModel ? [job.rehearsalModel] : []),
        ...(job.simulator ? [job.simulator] : []),
        ...(job.args ?? []).filter(
          (arg) => typeof arg === "string" && /^[a-z-]+\/[\w./-]+$/.test(arg) && arg.includes("/") && !arg.startsWith("."),
        ),
      ]),
    ),
  ]
    .filter((ref) => !ref.includes(".cache") && !ref.startsWith("scripts/") && !ref.startsWith("docs/"))
    .sort();
  const foreign = refs.filter((ref) => !MT_FALLBACK_ROUTES.includes(ref) && !Object.values(MT_DS_MAP).includes(ref));
  if (foreign.length) throw new Error(`MTFallbackPreflight: ${foreign.join(", ")} is not a fallback route`);
  const key = options.apiKey ?? process.env.COMMAND_CODE_API_KEY;
  if (!key) throw new Error("MTFallbackPreflight: COMMAND_CODE_API_KEY is unavailable");
  const module = await import("@arnilo/prism-ai/commandcode");
  const catalog = await (options.list ?? module.listCommandCodeModels)({ apiKey: () => key, signal: AbortSignal.timeout(60_000) });
  const byModel = new Map(catalog.map((model) => [model.model, model]));
  const missing = refs.filter((ref) => !byModel.has(ref.slice(MT_FALLBACK_PROVIDER.length + 1)));
  if (missing.length) throw new Error(`MTFallbackPreflight: ${missing.join(", ")} is not in the Command Code catalog`);
  const probed = [];
  if (!options.list)
    for (const ref of refs) {
      const provider = module.createCommandCodeProvider({ apiKey: () => key });
      const model = byModel.get(ref.slice(MT_FALLBACK_PROVIDER.length + 1));
      let completed = false;
      try {
        for await (const event of provider.generate({
          model: { ...model, parameters: { ...model.parameters, maxTokens: 16, temperature: 0 } },
          messages: [{ role: "user", content: [{ type: "text", text: "ok" }] }],
          signal: AbortSignal.timeout(options.probeTimeoutMs ?? 30_000),
          options: { sessionId: "prism-gate-preflight-probe" },
        })) {
          if (event?.type === "error")
            throw event.error instanceof Error ? event.error : new Error(String(event.error?.message ?? "provider error"));
          if (event?.type === "done" || event?.type === "message_end" || event?.type === "text_delta") completed = true;
        }
      } catch (error) {
        throw new Error(`MTFallbackPreflight: route ${ref} failed probe: ${error.message}`);
      }
      if (!completed) throw new Error(`MTFallbackPreflight: route ${ref} probe ended without a response`);
      probed.push(ref);
    }
  return { kind: "219.1-mt-fallback-preflight", checkedAt: new Date().toISOString(), refs, probed };
}

// --- the live evidence (`acceptance-report.mjs --plan memory-model --gate M-T --build`) ---------------------------

/** The latest attempt's report per job id (`<prefix>-<job id>[-<attempt>].json`), completed attempts first. */
export async function loadMTReports(dir = MT_RUNS, prefix = `${MT_OUTPUT_PREFIX}-`) {
  const { loadM3Reports } = await import("./rehearsal-gate.mjs");
  return loadM3Reports(dir, prefix);
}

const mtJobId = (suite, arm, key = M3_MODEL.key) => `219.1-mt.${key}.${suite}.${arm}`;
const completed = (report) => report?.status === "completed";

/**
 * Plan 210's retrieval rows and the arm whose removal (or addition) decides each (Task 9). Rows with no arm at this gate
 * say why; their status is unchanged.
 */
export const MT_DISPOSITION_ARMS = Object.freeze({
  "retrieval.strength-priors": { arm: "RT-strength", kind: "leave-one-out" },
  "recall.multi-query": { arm: null, reason: "no leave-one-out at gate M-T: always available to the agent, measured only inside RT" },
  "recall.unmatched-terms": { arm: "RT-unmatched", kind: "leave-one-out", suites: ["locomo"] },
  "recall.state-grouping": {
    arm: "RT-modes",
    kind: "replaced",
    note: "plan 219.1 Task 7 replaced read-time grouping with the history mode; RT-modes compares the modes with a plain lookup",
  },
  "navigation.agentic-lexical": { arm: "RT", kind: "inside", note: "measured inside RT (RT vs full-r and P); no leave-one-out" },
  "recall.gather": { arm: "RT-modes", kind: "subsumed", note: "subsumed by retrieval.recall-modes (mode gather)" },
  "recall.expansion": { arm: "RT+expansion", kind: "add-one", suites: ["locomo"] },
  "decisions.P5": {
    arm: null,
    reason:
      "not measured: the decision gates need a decisions-capable route (clef on Ollama Cloud), outside gate M-T's single OpenCode Go route",
  },
});

/**
 * Builds gate M-T's evidence: the committed offline rows, plus T7 (LoCoMo per ability, RT vs full-r, with evidence
 * coverage) and T8's cue share (the RT lifecycle), plus every leave-one-out's paired reading against RT and its
 * default. Cross-route pairs are refused (`assertPairRoutes`) unless the owner records them.
 */
export async function buildMTLiveEvidence({ root = ".", reports, offline, gate } = {}) {
  const { comparePaired } = await import("./work-outcome/metrics.mjs");
  const { m3QaPair, m3WorkPair, workRows, locomoItems, reportRoutes, tokensPerSuccess } = await import("./rehearsal-gate.mjs");
  const { amaAccuracyRows } = await import("./ama-bench/run.mjs");
  const { r1Entry } = await import("./multi-session-live.mjs");
  const all = reports ?? (await loadMTReports(join(root, MT_RUNS)));
  // The DeepSeek leg (owner, 2026-12-04): a pair reads from it when every arm of the pair ran there, else from the
  // OpenCode Go leg; a pair never mixes the two models.
  const legOf = (suite, ...arms) => MT_LEG_ORDER.find((key) => arms.every((arm) => all.has(mtJobId(suite, arm, key)))) ?? M3_MODEL.key;
  const getIn = (key, suite, arm) =>
    all.get(
      mtJobId(
        suite,
        arm,
        rerunReportKey((id) => all.has(id), key, suite, arm),
      ),
    );
  const get = (suite, arm) => getIn(legOf(suite, arm), suite, arm);
  const legs = {};
  const onLeg = (name, key, entry) => {
    legs[name] = legByKey(key)?.map[`${M3_PROVIDER}/${M3_MODEL.model}`] ?? `${M3_PROVIDER}/${M3_MODEL.model}`;
    return entry;
  };
  const base = offline ?? JSON.parse(await readFile(join(root, MT_EVIDENCE_FILE), "utf8"));
  // The owner's cut (2026-12-04): jobs the gate record defers run in a later plan; their rows read `deferred`.
  const record = gate ?? JSON.parse(await readFile(join(root, MT_GATE), "utf8"));
  const deferredTo = record.live?.deferred?.to ?? null;
  const deferred = new Set(record.live?.deferred?.jobs ?? []);
  const isDeferred = (suite, arm) => deferred.has(`${suite}.${arm}`);
  const qa = (suite, baseArm, arm) => {
    const items = (report) =>
      suite === "locomo"
        ? locomoItems(report)
        : completed(report)
          ? amaAccuracyRows(report).map((row) => ({ ...row, id: `ama:${row.id}` }))
          : null;
    const key = legOf(suite, baseArm, arm);
    const left = getIn(key, suite, baseArm);
    const right = getIn(key, suite, arm);
    return onLeg(
      `${suite}.${arm}:${baseArm}`,
      key,
      m3QaPair(items(left), items(right), {
        pairedAnalysis,
        suite,
        pair: `${suite}.${arm}:${baseArm}`,
        baseRoutes: reportRoutes(left),
        armRoutes: reportRoutes(right),
        crossRoute: MT_FALLBACK_CROSS_ROUTE,
      }),
    );
  };
  const work = (baseArm, arm) => {
    const key = legOf("work-outcome", baseArm, arm);
    const left = getIn(key, "work-outcome", baseArm);
    const right = getIn(key, "work-outcome", arm);
    const baseRows = workRows(left, baseArm);
    const armRows = workRows(right, arm);
    if (!baseRows || !armRows) return null;
    return onLeg(
      `work-outcome.${arm}:${baseArm}`,
      key,
      Object.fromEntries(
        ["W1", "W2", "W3", "W6"].map((metric) => [
          metric,
          m3WorkPair(baseRows, armRows, metric, comparePaired, {
            pair: `work-outcome.${arm}:${baseArm}`,
            baseRoutes: reportRoutes(left),
            armRoutes: reportRoutes(right),
            crossRoute: MT_FALLBACK_CROSS_ROUTE,
          }),
        ]),
      ),
    );
  };
  const lifecycle = (arm) => {
    const report = get("multi-session-lifecycle", arm);
    return completed(report)
      ? {
          ...r1Entry(report),
          factRecall: report.summary?.factRecall ?? null,
          byChannel: report.summary?.byChannel ?? null,
          rehearsal: report.summary?.rehearsal ?? null,
        }
      : null;
  };

  // T7: LoCoMo per ability, RT against full-r, with RT's all-required evidence coverage. The row stays `missing`
  // while its suite (MemoryArena) is not adopted; LoCoMo's abilities are reported in its place.
  const locomoVsFullR = qa("locomo", "full-r", "RT");
  const abilities = {};
  const t7Leg = legOf("locomo", "RT", "full-r");
  const t7Rt = getIn(t7Leg, "locomo", "RT");
  const t7Full = getIn(t7Leg, "locomo", "full-r");
  const rtItems = locomoItems(t7Rt) ?? [];
  const fullItems = locomoItems(t7Full) ?? [];
  for (const ability of [...new Set(rtItems.map((row) => row.ability))].sort()) {
    // The leg's routes label each ability's estimate (gate M-T: without them the label fell back to hy4-flash).
    abilities[ability] = m3QaPair(
      fullItems.filter((row) => row.ability === ability),
      rtItems.filter((row) => row.ability === ability),
      {
        pairedAnalysis,
        suite: "locomo",
        pair: `locomo.${ability}.RT:full-r`,
        baseRoutes: reportRoutes(t7Full),
        armRoutes: reportRoutes(t7Rt),
        crossRoute: MT_FALLBACK_CROSS_ROUTE,
      },
    );
  }
  const rtLifecycle = lifecycle("RT");

  // Each leave-one-out against RT: base RT, arm the leave-one-out, so an estimate is (leave-one-out − RT).
  // Under the owner's cut, a deferred suite's rows leave the rule (listed in `deferredRows`), and a stage goes off only
  // when RT is non-inferior to full-r on agent work; the later plan re-checks it there.
  const rtVsFullRWork = work("full-r", "RT");
  const agentWork = deferred.size ? agentWorkNonInferior(rtVsFullRWork) : undefined;
  const leaveOneOut = {};
  for (const arm of [...RT_LIVE_ARM_IDS.filter((id) => id !== "RT"), ...Object.keys(MT_LOCOMO_EXTRA_ARMS)]) {
    const deferredRows = ["work-outcome", "multi-session-lifecycle"].filter(
      (suite) => MT_SUITE_ARMS[suite].includes(arm) && isDeferred(suite, arm),
    );
    const rows = {
      ...(MT_SUITE_ARMS["work-outcome"].includes(arm) && !isDeferred("work-outcome", arm)
        ? Object.fromEntries(
            Object.entries(work("RT", arm) ?? { W1: null })
              .filter(([metric]) => metric !== "W6")
              .map(([metric, entry]) => [`work-outcome.${metric}`, entry]),
          )
        : {}),
      locomo: qa("locomo", "RT", arm),
      ...(MT_SUITE_ARMS["ama-bench"].includes(arm) ? { "ama-bench": qa("ama-bench", "RT", arm) } : {}),
    };
    const addOne = arm.includes("+");
    leaveOneOut[arm] = {
      stage: MT_LEAVE_ONE_OUTS[arm] ?? Object.entries(MT_DISPOSITION_ARMS).find(([, entry]) => entry.arm === arm)?.[0] ?? null,
      rows,
      ...(deferredRows.length ? { deferredRows, deferredTo } : {}),
      lifecycle:
        MT_SUITE_ARMS["multi-session-lifecycle"].includes(arm) && !isDeferred("multi-session-lifecycle", arm) ? lifecycle(arm) : null,
      // An add-one arm reads the other way: it is turned on only when adding it is a gain; never by non-inferiority.
      disposition: addOne
        ? { default: "off", reason: "an add-one arm changes the default only on a gain, read by the owner" }
        : leaveOneOutDisposition(rows, deferredRows.length ? { agentWork, recheck: deferredTo } : {}),
    };
  }

  const safety = get("safety", "RT");
  const evidence = {
    ...base,
    kind: "219.1-mt-evidence",
    live: true,
    rows: {
      ...base.rows,
      T7: {
        tests: { abilities: { metrics: Object.fromEntries(Object.entries(abilities).map(([ability, entry]) => [ability, entry])) } },
        ...(locomoVsFullR?.coverage && Object.keys(locomoVsFullR.coverage).length ? { coverage: locomoVsFullR.coverage } : {}),
      },
      T8: {
        tests: {
          ...base.rows.T8.tests,
          "cue-share": typeof rtLifecycle?.rehearsal?.cueTokenShare === "number" ? { value: rtLifecycle.rehearsal.cueTokenShare } : null,
        },
      },
    },
    beside: {
      suites: {
        locomo: { "RT:full-r": locomoVsFullR, "RT:P": qa("locomo", "P", "RT") },
        "ama-bench": { "RT:full-r": qa("ama-bench", "full-r", "RT"), "RT:P": qa("ama-bench", "P", "RT") },
        "work-outcome": { "RT:full-r": rtVsFullRWork, "RT:P": work("P", "RT"), ...(agentWork ? { agentWork } : {}) },
        "multi-session-lifecycle": { RT: rtLifecycle, "full-r": lifecycle("full-r") },
      },
      // Plan 219.2's pairs on this tree (Task 9 amendments): RT against RT without probation and RT with tiered Rehearsal.
      probation: { work: work("full-r-noprobation", "RT"), lifecycle: { RT: rtLifecycle, noprobation: lifecycle("full-r-noprobation") } },
      tiered: { work: work("RT", "full-r-tiered"), lifecycle: { RT: rtLifecycle, tiered: lifecycle("full-r-tiered") } },
      leaveOneOut,
      dispositions: MT_DISPOSITION_ARMS,
      safetyLive: completed(safety) || safety?.verdict ? { status: safety.status, verdict: safety.verdict ?? null } : null,
      tokensPerSuccessfulTask: Object.fromEntries(
        MT_SUITE_ARMS["work-outcome"].map((arm) => [arm, tokensPerSuccess(get("work-outcome", arm), arm)]),
      ),
    },
    ...(deferred.size ? { deferred: { to: deferredTo, jobs: [...deferred].sort() } } : {}),
    legs,
    // A rerun leg's completed job is read in place of the job it supersedes (owner, 2026-12-05).
    reruns: Object.values(MT_LEGS)
      .filter((leg) => leg.supersedes)
      .flatMap((leg) =>
        (record.live?.[leg.record]?.jobs ?? [])
          .filter((name) => all.get(`219.1-mt.${leg.key}.${name}`)?.status === "completed")
          .map((name) => ({ job: name, leg: leg.key, readAs: leg.supersedes, revision: MT_RT2_REVISION })),
      ),
    jobs: Object.fromEntries([
      ...mtJobs().map((job) => {
        const status = all.get(job.id)?.status;
        return [job.id, status === "completed" ? status : deferred.has(`${job.suite}.${job.arm}`) ? "deferred" : (status ?? "not-run")];
      }),
      ...Object.values(MT_LEGS).flatMap((leg) =>
        (record.live?.[leg.record]?.jobs ?? []).map((name) => {
          const id = `219.1-mt.${leg.key}.${name}`;
          return [id, all.get(id)?.status ?? "not-run"];
        }),
      ),
    ]),
  };
  return evidence;
}

export async function writeMTLiveEvidence({ root = "." } = {}) {
  const evidence = await buildMTLiveEvidence({ root });
  await writeAtomic(MT_EVIDENCE_FILE, evidence);
  return evidence;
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
  const delivery = { base: readRepoJson(MT_BASELINE_DELIVERY).rows, arm: await deliveryRows() };
  const evidence = buildOfflineEvidence({ baseline, bench, properties, delivery });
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
  const { values } = parseArgs({
    options: { offline: { type: "boolean" }, arm: { type: "string" }, properties: { type: "boolean" }, manifest: { type: "boolean" } },
  });
  if (values.manifest) {
    const manifest = await writeMTManifest();
    console.log(`manifest ${manifest.manifestHash}; ${manifest.jobs.length} jobs; ${MT_MANIFEST}`);
  } else if (values.properties) console.log(JSON.stringify(await rankingPropertySuite(), null, 2));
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
