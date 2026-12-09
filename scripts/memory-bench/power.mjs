#!/usr/bin/env bun
/**
 * Paired-design power check (plan 210 Task 3.1) and prospective gate sizing (plan 219.2 Task 15).
 *
 * A development screen that compares two arms on the same questions can only see a difference larger than its noise.
 * For `n` question pairs of which a share `discordance` are answered differently by the two arms, the smallest true
 * difference in accuracy seen with the given power at the two-sided level `alpha` is (normal approximation to the
 * paired difference, the McNemar variance `(d - delta^2) / n`):
 *
 *   delta = (z(1 - alpha / 2) + z(power)) * sqrt(d / (n + (z(1 - alpha / 2) + z(power))^2))
 *
 * Solving for `n` gives the exact prospective pair count `requiredPairedSample`, scaled by the cluster design effect
 * `1 + (clusterSize - 1) * icc`. Continuous cluster-mean designs use `requiredClusterSample`, and single-arm share
 * checks use `requiredProportionSample`. `sizeMemoryModelRows` sizes the four gate M-3 live rows (R6, W1, R1 and
 * AMA-Bench) for the effects gate M-3 measured, with per-row costs at `opencode-go/hy4-flash` prices.
 *
 * Offline; prints numbers only.
 *   bun scripts/memory-bench/power.mjs --n 60 --discordance 0.1
 *   bun scripts/memory-bench/power.mjs --size-m3 [--markdown]
 */
import { parseArgs } from "node:util";

const round = (value, digits = 4) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/**
 * Paid `opencode-go/hy4-flash` token rates (USD per 1M tokens), verified against gate M-3 wire logs
 * (`rawUsage.opencode.list_cost` and `allowance`, max error <= 5e-9 across 1,005 exchanges).
 * OpenCode Go subscription allowance bills at 60% of list cost (`allowanceFactor: 0.6`).
 */
export const HY4_FLASH_RATES = Object.freeze({
  model: "opencode-go/hy4-flash",
  input: 0.07,
  cacheRead: 0.003,
  output: 0.281,
  allowanceFactor: 0.6,
  currency: "USD",
  unit: "per_million_tokens",
  source: "gate M-3 paid opencode-go/hy4-flash wire logs (rawUsage.opencode.list_cost and allowance)",
});

/** List and OpenCode Go allowance USD cost for token usage `{ inputTokens, cacheReadTokens, outputTokens }`. */
export function usageCostUsd(usage, rates = HY4_FLASH_RATES) {
  if (!usage || !rates) return { listUsd: 0, allowanceUsd: 0 };
  const input = Math.max(0, usage.inputTokens ?? 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const uncached = Math.max(0, input - cacheRead);
  const listUsd = (uncached * rates.input + cacheRead * rates.cacheRead + output * rates.output) / 1e6;
  const allowanceUsd = listUsd * (rates.allowanceFactor ?? 1);
  return { listUsd, allowanceUsd };
}

/** Inverse of the standard normal CDF (Acklam's rational approximation, relative error below 1.2e-9). */
export function normalQuantile(p) {
  if (!(p > 0 && p < 1)) throw new RangeError("normalQuantile: p must be in (0, 1)");
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - low) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/** The smallest difference in accuracy (a fraction) a paired design of `n` pairs can show. */
export function minDetectableDifference({ n, discordance, alpha = 0.05, power = 0.8 }) {
  if (!Number.isSafeInteger(n) || n < 2) throw new RangeError("power: n must be an integer of at least 2");
  if (!(discordance > 0 && discordance <= 1)) throw new RangeError("power: discordance is a share in (0, 1]");
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1)) throw new RangeError("power: alpha and power are in (0, 1)");
  const z = normalQuantile(1 - alpha / 2) + normalQuantile(power);
  return z * Math.sqrt(discordance / (n + z * z));
}

/**
 * Prospective paired binary sample size (the inverse of {@link minDetectableDifference}), scaled for clustering by
 * `deff = 1 + (clusterSize - 1) * icc`. Guarantees `minDetectableDifference` at the resulting effective pair count is
 * at most `|effect|`.
 */
export function requiredPairedSample({ effect, discordance = Math.abs(effect), alpha = 0.05, power = 0.8, clusterSize = 1, icc = 0 }) {
  const delta = Math.abs(effect);
  if (!(delta > 0 && delta <= 1)) throw new RangeError("power: effect must be a non-zero fraction in (0, 1]");
  if (!(discordance > 0 && discordance <= 1) || discordance < delta - 1e-12)
    throw new RangeError("power: discordance must be in [|effect|, 1]");
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1)) throw new RangeError("power: alpha and power are in (0, 1)");
  if (!(clusterSize >= 1) || !Number.isFinite(clusterSize)) throw new RangeError("power: clusterSize must be >= 1");
  if (!(icc >= 0 && icc <= 1) || !Number.isFinite(icc)) throw new RangeError("power: icc must be in [0, 1]");
  const z = normalQuantile(1 - alpha / 2) + normalQuantile(power);
  const variance = Math.max(0, discordance - delta * delta);
  let effectivePairs = Math.max(2, Math.ceil((z * z * variance) / (delta * delta)));
  while (minDetectableDifference({ n: effectivePairs, discordance, alpha, power }) > delta) effectivePairs += 1;
  const deff = 1 + (clusterSize - 1) * icc;
  let pairs = Math.max(2, Math.ceil(effectivePairs * deff));
  let clusters = Math.ceil(pairs / clusterSize);
  while (Math.floor((clusters * clusterSize) / deff) < effectivePairs) clusters += 1;
  pairs = Math.max(pairs, Math.ceil(clusters * clusterSize));
  const achievedEffectivePairs = Math.max(2, Math.floor(pairs / deff));
  const minDetectable = minDetectableDifference({ n: achievedEffectivePairs, discordance, alpha, power });
  return {
    effect: delta,
    discordance,
    alpha,
    power,
    clusterSize,
    icc,
    deff: round(deff, 4),
    requiredEffectivePairs: effectivePairs,
    pairs,
    clusters,
    achievedEffectivePairs,
    minDetectable: round(minDetectable, 4),
  };
}

/**
 * Prospective cluster count for a continuous paired or one-sample cluster-mean metric with observed between-cluster SD
 * `clusterSd`. Guarantees `z * clusterSd / sqrt(clusters) <= |effect|`.
 */
export function requiredClusterSample({ effect, clusterSd, alpha = 0.05, power = 0.8, oneSided = false }) {
  const delta = Math.abs(effect);
  if (!(delta > 0) || !Number.isFinite(delta)) throw new RangeError("power: effect must be positive");
  if (!(clusterSd > 0) || !Number.isFinite(clusterSd)) throw new RangeError("power: clusterSd must be positive");
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1)) throw new RangeError("power: alpha and power are in (0, 1)");
  const z = normalQuantile(oneSided ? 1 - alpha : 1 - alpha / 2) + normalQuantile(power);
  const clusters = Math.max(2, Math.ceil(((z * clusterSd) / delta) ** 2));
  const minDetectable = (z * clusterSd) / Math.sqrt(clusters);
  return {
    effect: delta,
    clusterSd,
    alpha,
    power,
    oneSided,
    clusters,
    minDetectable: round(minDetectable, 4),
  };
}

/**
 * Prospective sample size for a single-arm share test `H0: p = nullShare` vs `H1: p = trueShare` (normal
 * approximation), plus the point-estimate clearance count `P(p_hat >= nullShare) >= power` when `trueShare > nullShare`.
 */
export function requiredProportionSample({ nullShare, trueShare, alpha = 0.05, power = 0.8, oneSided = false }) {
  if (!(nullShare >= 0 && nullShare <= 1) || !(trueShare > 0 && trueShare < 1))
    throw new RangeError("power: shares must lie in [0, 1] with trueShare in (0, 1)");
  if (Math.abs(trueShare - nullShare) === 0) throw new RangeError("power: trueShare must differ from nullShare");
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1)) throw new RangeError("power: alpha and power are in (0, 1)");
  const zAlpha = normalQuantile(oneSided ? 1 - alpha : 1 - alpha / 2);
  const zPower = normalQuantile(power);
  const gap = Math.abs(trueShare - nullShare);
  const n = Math.max(
    2,
    Math.ceil(((zAlpha * Math.sqrt(nullShare * (1 - nullShare)) + zPower * Math.sqrt(trueShare * (1 - trueShare))) / gap) ** 2),
  );
  const pointEstimateN = Math.max(2, Math.ceil((zPower * zPower * trueShare * (1 - trueShare)) / (gap * gap)));
  return { nullShare, trueShare, alpha, power, oneSided, n, pointEstimateN };
}

/**
 * Gate M-3 measured effects, unit counts and per-unit `hy4-flash` token usage (from
 * `docs/_evidence/memory-bench/memory-model/M-3/evidence.json` and `docs/_evidence/memory-bench/219/runs/`).
 */
export const M3_MEASURED_ROWS = Object.freeze({
  R6: Object.freeze({
    row: "R6",
    suite: "locomo",
    ability: "temporal",
    arms: Object.freeze(["full-r", "P"]),
    testKind: "gain",
    m3: Object.freeze({
      n: 12,
      clusters: 7,
      baseMean: 10 / 12,
      armMean: 12 / 12,
      effect: 2 / 12,
      discordance: 2 / 12,
      ci95Points: Object.freeze([0, 36.36]),
      verdict: "miss",
    }),
    supply: Object.freeze({
      totalConversations: 10,
      devCurrent: 12,
      heldoutA: 6,
      heldoutB: 6,
      residualPool: 297,
    }),
    usagePerUnit: Object.freeze({
      // 12 full-r questions (10,557,466 in / 6,712,064 cache / 6,240,277 out) + 18 P questions (419,012 / 162,560 / 28,898).
      fullRPerQuestion: Object.freeze({ inputTokens: 879_789, cacheReadTokens: 559_339, outputTokens: 520_023 }),
      pPerQuestion: Object.freeze({ inputTokens: 23_278, cacheReadTokens: 9_031, outputTokens: 1_605 }),
      // Task 23 shared ingest: one full-r ingest per conversation (~fullR - P) + two answer passes per question (~2 * P).
      sharedIngestPerConversation: Object.freeze({ inputTokens: 856_511, cacheReadTokens: 550_308, outputTokens: 518_418 }),
      sharedAnswerPairPerQuestion: Object.freeze({ inputTokens: 46_556, cacheReadTokens: 18_062, outputTokens: 3_210 }),
    }),
  }),
  W1: Object.freeze({
    row: "W1",
    gateRow: "R2",
    alsoRows: Object.freeze(["L1", "Z1"]),
    suite: "work-outcome",
    arms: Object.freeze(["full-r", "session"]),
    testKind: "gain",
    m3: Object.freeze({
      n: 14,
      clusters: 7,
      codingPersonas: 4,
      assistantPersonas: 3,
      opportunitiesPerPersona: 2,
      baseMean: 1 / 14,
      armMean: 0,
      effect: 1 / 14,
      discordance: 1 / 14,
      ci95Points: Object.freeze([0, 21.43]),
      p: 1,
    }),
    usagePerUnit: Object.freeze({
      // 7 dev personas (answer + simulator): full-r (4,121,627 / 2,323,072 / 1,133,181) + session (4,318,849 / 3,187,968 / 636,402).
      pairPerPersona: Object.freeze({ inputTokens: 1_205_782, cacheReadTokens: 787_291, outputTokens: 252_798 }),
    }),
  }),
  R1: Object.freeze({
    row: "R1",
    suite: "multi-session-lifecycle",
    arms: Object.freeze(["full-r"]),
    testKind: "atLeast",
    threshold: 0.2,
    minWritesCurrent: 32,
    m3: Object.freeze({
      seeds: 7,
      sessionsPerSeed: 24,
      writes: 115,
      verified: 27,
      writesPerSeed: 115 / 7,
      pooledShare: 27 / 115,
      perSeedShares: Object.freeze([5 / 16, 3 / 15, 3 / 13, 3 / 15, 5 / 17, 4 / 22, 4 / 17]),
      seedMean: 0.2364,
      seedSd: 0.0493,
      verdict: "pass",
    }),
    usagePerUnit: Object.freeze({
      // 7 seeds total (free 4 + paid 3): 26,115,831 in / 16,892,416 cache / 5,992,767 out.
      perSeed: Object.freeze({ inputTokens: 3_730_833, cacheReadTokens: 2_413_202, outputTokens: 856_110 }),
    }),
  }),
  "AMA-Bench": Object.freeze({
    row: "AMA-Bench",
    besideRow: "R5",
    suite: "ama-bench",
    arms: Object.freeze(["full-r", "P"]),
    testKind: "gain",
    m3: Object.freeze({
      episodes: 12,
      questions: 144,
      questionsPerEpisode: 12,
      baseMean: 0.75,
      armMean: 0.78125,
      effect: 0.03125,
      discordance: 26 / 144,
      itemSd: 0.3509,
      clusterSd: 0.1125,
      empiricalIcc: 0.0211,
      ci95Points: Object.freeze([-3.12, 9.03]),
    }),
    supply: Object.freeze({
      eligibleTotal: 184,
      heldoutReserved: 24,
      devAvailable: 160,
      minDomainEligible: 7,
      minDomainName: "OPENWORLD_QA",
    }),
    usagePerUnit: Object.freeze({
      // 12 episodes on hy4-flash (answer + workers, excluding separate judge routes): full-r + P.
      pairPerEpisode: Object.freeze({ inputTokens: 3_671_428, cacheReadTokens: 2_314_176, outputTokens: 134_605 }),
    }),
  }),
});

/**
 * Size the four gate M-3 live rows (R6, W1, R1, AMA-Bench) for the effects gate M-3 measured, with `hy4-flash` costs
 * per row and sensitivity bands. Returned object carries counts, rates and costs only.
 */
export function sizeMemoryModelRows({ alpha = 0.05, power = 0.8, rates = HY4_FLASH_RATES } = {}) {
  // 1. R6: LoCoMo temporal (full-r vs P).
  const r6 = M3_MEASURED_ROWS.R6;
  const r6Icc0 = requiredPairedSample({ effect: r6.m3.effect, discordance: r6.m3.discordance, alpha, power, clusterSize: 1, icc: 0 });
  const r6Icc10 = requiredPairedSample({ effect: r6.m3.effect, discordance: r6.m3.discordance, alpha, power, clusterSize: 6, icc: 0.1 });
  const r6RecommendedQuestions = r6Icc10.pairs; // 60 questions across 10 conversations (6/conv, effectivePairs = 40 at ICC=0.10).
  const r6UnsharedPerQ =
    usageCostUsd(r6.usagePerUnit.fullRPerQuestion, rates).listUsd + usageCostUsd(r6.usagePerUnit.pPerQuestion, rates).listUsd;
  const r6SharedPerConv = usageCostUsd(r6.usagePerUnit.sharedIngestPerConversation, rates).listUsd;
  const r6SharedPerQ = usageCostUsd(r6.usagePerUnit.sharedAnswerPairPerQuestion, rates).listUsd;
  const r6SharedListUsd = r6.supply.totalConversations * r6SharedPerConv + r6RecommendedQuestions * r6SharedPerQ;
  const r6UnsharedListUsd = r6RecommendedQuestions * r6UnsharedPerQ;
  const r6Row = {
    row: "R6",
    suite: r6.suite,
    ability: r6.ability,
    arms: [...r6.arms],
    measuredEffect: round(r6.m3.effect, 4),
    measuredDiscordance: round(r6.m3.discordance, 4),
    current: {
      questions: r6.m3.n,
      clusters: r6.m3.clusters,
      mdd: round(minDetectableDifference({ n: r6.m3.n, discordance: r6.m3.discordance, alpha, power }), 4),
    },
    sized: {
      questions: r6RecommendedQuestions,
      clusters: r6.supply.totalConversations,
      effectivePairsAtIcc0: r6RecommendedQuestions,
      effectivePairsAtIcc10: r6Icc10.achievedEffectivePairs,
      requiredEffectivePairs: r6Icc0.requiredEffectivePairs,
      mddAtIcc0: round(minDetectableDifference({ n: r6RecommendedQuestions, discordance: r6.m3.discordance, alpha, power }), 4),
      mddAtIcc10: r6Icc10.minDetectable,
      feasibleInPool: r6RecommendedQuestions <= r6.supply.devCurrent + r6.supply.residualPool,
      heldoutUntouched: true,
      caveat:
        "LoCoMo10 has 10 conversations total; at ICC >= 0.25 effective pairs asymptote at K/ICC <= 40. Heldout-a (6 questions) stays untouched until gate A is amended.",
    },
    cost: {
      model: rates.model,
      sharedIngestListUsd: round(r6SharedListUsd, 2),
      sharedIngestAllowanceUsd: round(r6SharedListUsd * rates.allowanceFactor, 2),
      unsharedListUsd: round(r6UnsharedListUsd, 2),
      unsharedAllowanceUsd: round(r6UnsharedListUsd * rates.allowanceFactor, 2),
      perQuestionUnsharedListUsd: round(r6UnsharedPerQ, 4),
      perConversationSharedIngestListUsd: round(r6SharedPerConv, 4),
    },
  };

  // 2. W1: Work-outcome corrected-mistake repeats (full-r vs session; also L1/Z1).
  const w1 = M3_MEASURED_ROWS.W1;
  const w1Icc0 = requiredPairedSample({
    effect: w1.m3.effect,
    discordance: w1.m3.discordance,
    alpha,
    power,
    clusterSize: w1.m3.opportunitiesPerPersona,
    icc: 0,
  });
  const w1Icc25 = requiredPairedSample({
    effect: w1.m3.effect,
    discordance: w1.m3.discordance,
    alpha,
    power,
    clusterSize: w1.m3.opportunitiesPerPersona,
    icc: 0.25,
  });
  // Preserve the exact 4:3 coding:assistant family ratio of the original dev draw (smallest multiple >= w1Icc25.clusters).
  const ratioScale = Math.ceil(w1Icc25.clusters / (w1.m3.codingPersonas + w1.m3.assistantPersonas));
  const w1CodingDev = w1.m3.codingPersonas * ratioScale;
  const w1AssistantDev = w1.m3.assistantPersonas * ratioScale;
  const w1Personas = w1CodingDev + w1AssistantDev;
  const w1Rows = w1Personas * w1.m3.opportunitiesPerPersona;
  const w1EffIcc25 = Math.floor(w1Rows / (1 + (w1.m3.opportunitiesPerPersona - 1) * 0.25));
  const w1PairPerPersona = usageCostUsd(w1.usagePerUnit.pairPerPersona, rates);
  const w1ListUsd = w1Personas * w1PairPerPersona.listUsd;
  const w1Row = {
    row: "W1",
    gateRow: w1.gateRow,
    alsoRows: [...w1.alsoRows],
    suite: w1.suite,
    arms: [...w1.arms],
    measuredEffect: round(w1.m3.effect, 4),
    measuredDiscordance: round(w1.m3.discordance, 4),
    current: {
      personas: w1.m3.clusters,
      codingPersonas: w1.m3.codingPersonas,
      assistantPersonas: w1.m3.assistantPersonas,
      w1Rows: w1.m3.n,
      mdd: round(minDetectableDifference({ n: w1.m3.n, discordance: w1.m3.discordance, alpha, power }), 4),
    },
    sized: {
      personas: w1Personas,
      codingPersonas: w1CodingDev,
      assistantPersonas: w1AssistantDev,
      addedCodingPersonas: w1CodingDev - w1.m3.codingPersonas,
      addedAssistantPersonas: w1AssistantDev - w1.m3.assistantPersonas,
      w1Rows,
      requiredEffectivePairs: w1Icc0.requiredEffectivePairs,
      minPersonasAtIcc0: w1Icc0.clusters,
      minPersonasAtIcc25: w1Icc25.clusters,
      effectivePairsAtIcc25: w1EffIcc25,
      mddAtIcc0: round(minDetectableDifference({ n: w1Rows, discordance: w1.m3.discordance, alpha, power }), 4),
      mddAtIcc25: round(minDetectableDifference({ n: w1EffIcc25, discordance: w1.m3.discordance, alpha, power }), 4),
      heldoutUntouched: true,
    },
    cost: {
      model: rates.model,
      listUsd: round(w1ListUsd, 2),
      allowanceUsd: round(w1ListUsd * rates.allowanceFactor, 2),
      perPersonaPairListUsd: round(w1PairPerPersona.listUsd, 4),
      perW1RowPairListUsd: round(w1PairPerPersona.listUsd / w1.m3.opportunitiesPerPersona, 4),
    },
  };

  // 3. R1: Multi-session lifecycle (full-r use-verified share vs 0.20 threshold).
  const r1 = M3_MEASURED_ROWS.R1;
  const r1VsZero = requiredPairedSample({ effect: r1.m3.pooledShare, discordance: r1.m3.pooledShare, alpha, power });
  const r1AboveThresholdCluster = requiredClusterSample({
    effect: r1.m3.seedMean - r1.threshold,
    clusterSd: r1.m3.seedSd,
    alpha,
    power,
    oneSided: false,
  });
  const r1AboveThresholdOneSided = requiredClusterSample({
    effect: r1.m3.seedMean - r1.threshold,
    clusterSd: r1.m3.seedSd,
    alpha,
    power,
    oneSided: true,
  });
  const r1Binomial = requiredProportionSample({
    nullShare: r1.threshold,
    trueShare: r1.m3.pooledShare,
    alpha,
    power,
    oneSided: false,
  });
  const r1PerSeed = usageCostUsd(r1.usagePerUnit.perSeed, rates);
  const r1Seeds = r1AboveThresholdCluster.clusters;
  const r1ListUsd = r1Seeds * r1PerSeed.listUsd;
  const r1Row = {
    row: "R1",
    suite: r1.suite,
    arms: [...r1.arms],
    threshold: r1.threshold,
    measuredShare: round(r1.m3.pooledShare, 4),
    measuredSeedMean: r1.m3.seedMean,
    measuredSeedSd: r1.m3.seedSd,
    current: {
      seeds: r1.m3.seeds,
      writes: r1.m3.writes,
      minWritesRule: r1.minWritesCurrent,
      pointEstimateSeedsFloor: Math.ceil(r1Binomial.pointEstimateN / r1.m3.writesPerSeed),
    },
    sized: {
      seeds: r1Seeds,
      expectedWrites: Math.round(r1Seeds * r1.m3.writesPerSeed),
      minWritesRule: r1.minWritesCurrent,
      seedsVsBaselineZero: Math.ceil(r1VsZero.requiredEffectivePairs / r1.m3.writesPerSeed),
      seedsPointEstimateClearsThreshold: Math.ceil(r1Binomial.pointEstimateN / r1.m3.writesPerSeed),
      seedsClusterOneSided: r1AboveThresholdOneSided.clusters,
      seedsClusterTwoSided: r1AboveThresholdCluster.clusters,
      mddClusterTwoSided: r1AboveThresholdCluster.minDetectable,
      binomialTwoSidedWrites: r1Binomial.n,
      binomialTwoSidedSeeds: Math.ceil(r1Binomial.n / r1.m3.writesPerSeed),
    },
    cost: {
      model: rates.model,
      listUsd: round(r1ListUsd, 2),
      allowanceUsd: round(r1ListUsd * rates.allowanceFactor, 2),
      perSeedListUsd: round(r1PerSeed.listUsd, 4),
      binomialTwoSidedListUsd: round(Math.ceil(r1Binomial.n / r1.m3.writesPerSeed) * r1PerSeed.listUsd, 2),
    },
  };

  // 4. AMA-Bench (full-r vs P, reported beside R5).
  const ama = M3_MEASURED_ROWS["AMA-Bench"];
  const amaCluster = requiredClusterSample({ effect: ama.m3.effect, clusterSd: ama.m3.clusterSd, alpha, power, oneSided: false });
  const ama5pp = requiredClusterSample({ effect: 0.05, clusterSd: ama.m3.clusterSd, alpha, power, oneSided: false });
  const amaBinary = requiredPairedSample({
    effect: ama.m3.effect,
    discordance: ama.m3.discordance,
    alpha,
    power,
    clusterSize: ama.m3.questionsPerEpisode,
    icc: ama.m3.empiricalIcc,
  });
  const amaPerEpisode = usageCostUsd(ama.usagePerUnit.pairPerEpisode, rates);
  const amaEpisodes = amaCluster.clusters;
  const amaListUsd = amaEpisodes * amaPerEpisode.listUsd;
  const amaRow = {
    row: "AMA-Bench",
    besideRow: ama.besideRow,
    suite: ama.suite,
    arms: [...ama.arms],
    measuredEffect: round(ama.m3.effect, 4),
    measuredDiscordance: round(ama.m3.discordance, 4),
    measuredClusterSd: ama.m3.clusterSd,
    measuredEmpiricalIcc: ama.m3.empiricalIcc,
    current: {
      episodes: ama.m3.episodes,
      questions: ama.m3.questions,
      mddCluster: round(((normalQuantile(1 - alpha / 2) + normalQuantile(power)) * ama.m3.clusterSd) / Math.sqrt(ama.m3.episodes), 4),
    },
    sized: {
      episodes: amaEpisodes,
      questions: amaEpisodes * ama.m3.questionsPerEpisode,
      mddCluster: amaCluster.minDetectable,
      episodesAt5ppTarget: ama5pp.clusters,
      binaryMcNemarEpisodes: amaBinary.clusters,
      feasibleInDevPool: amaEpisodes <= ama.supply.devAvailable,
      devAvailable: ama.supply.devAvailable,
      heldoutUntouched: true,
      caveat: `OPENWORLD_QA has ${ama.supply.minDomainEligible} eligible episodes total (2 heldout-a, 2 heldout-b, max 3 dev); scaling past 12 dev episodes draws proportionally from the remaining 5 domains.`,
    },
    cost: {
      model: rates.model,
      listUsd: round(amaListUsd, 2),
      allowanceUsd: round(amaListUsd * rates.allowanceFactor, 2),
      perEpisodePairListUsd: round(amaPerEpisode.listUsd, 4),
      at5ppTargetListUsd: round(ama5pp.clusters * amaPerEpisode.listUsd, 2),
      note: "hy4-flash answer + worker routes only; judge routes (muse-spark / deepseek) billed separately",
    },
  };

  const totalListUsd = round(r6Row.cost.sharedIngestListUsd + w1Row.cost.listUsd + r1Row.cost.listUsd + amaRow.cost.listUsd, 2);
  const totalAllowanceUsd = round(totalListUsd * rates.allowanceFactor, 2);

  return {
    kind: "219.2-task15-powered-sizing",
    alpha,
    power,
    rates,
    gates: ["M-T", "M-4", "M-5", "A"],
    status: "proposed-awaiting-owner-approval",
    rows: { R6: r6Row, W1: w1Row, R1: r1Row, "AMA-Bench": amaRow },
    totals: {
      listUsd: totalListUsd,
      allowanceUsd: totalAllowanceUsd,
      unsharedLocomoListUsd: round(r6Row.cost.unsharedListUsd + w1Row.cost.listUsd + r1Row.cost.listUsd + amaRow.cost.listUsd, 2),
    },
  };
}

/** Markdown table of the prospective gate M-T..A row sizes and `hy4-flash` costs (counts and USD only). */
export function sizingMarkdown(plan = sizeMemoryModelRows()) {
  const { R6, W1, R1, "AMA-Bench": AMA } = plan.rows;
  return [
    "# Gate M-T to A powered sample sizes (plan 219.2 Task 15)",
    "",
    `Alpha = ${plan.alpha} (two-sided), power = ${plan.power}. Rates: \`${plan.rates.model}\` list $${plan.rates.input}/1M uncached input, $${plan.rates.cacheRead}/1M cache read, $${plan.rates.output}/1M output (OpenCode Go allowance = ${plan.rates.allowanceFactor * 100}% of list). Status: \`${plan.status}\`.`,
    "",
    "| Row | Suite | M-3 measured | Current dev | Sized dev | Achieved MDE | hy4-flash list USD | OpenCode Go allowance USD |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: |",
    `| R6 | LoCoMo temporal (\`full-r\` vs \`P\`) | +${round(R6.measuredEffect * 100, 2)}pp (12/12 vs 10/12) | ${R6.current.questions} q / ${R6.current.clusters} conv | ${R6.sized.questions} q / ${R6.sized.clusters} conv | ${round(R6.sized.mddAtIcc10 * 100, 2)}pp (ICC=0.10) | $${R6.cost.sharedIngestListUsd.toFixed(2)} (shared) / $${R6.cost.unsharedListUsd.toFixed(2)} (unshared) | $${R6.cost.sharedIngestAllowanceUsd.toFixed(2)} |`,
    `| W1 (R2/L1/Z1) | Work-outcome (\`full-r\` vs \`session\`) | +${round(W1.measuredEffect * 100, 2)}pp (0/14 vs 1/14) | ${W1.current.personas} personas (${W1.current.w1Rows} W1 rows) | ${W1.sized.personas} personas (${W1.sized.w1Rows} W1 rows: ${W1.sized.codingPersonas} coding, ${W1.sized.assistantPersonas} assistant) | ${round(W1.sized.mddAtIcc25 * 100, 2)}pp (ICC=0.25) | $${W1.cost.listUsd.toFixed(2)} | $${W1.cost.allowanceUsd.toFixed(2)} |`,
    `| R1 | Multi-session lifecycle (\`full-r\`) | ${round(R1.measuredShare * 100, 2)}% (27/115, SD ${round(R1.measuredSeedSd * 100, 2)}pp) | ${R1.current.seeds} seeds (${R1.current.writes} writes) | ${R1.sized.seeds} seeds (~${R1.sized.expectedWrites} writes) | ${round(R1.sized.mddClusterTwoSided * 100, 2)}pp (seed-level) | $${R1.cost.listUsd.toFixed(2)} | $${R1.cost.allowanceUsd.toFixed(2)} |`,
    `| AMA-Bench (beside R5) | AMA-Bench (\`full-r\` vs \`P\`) | +${round(AMA.measuredEffect * 100, 2)}pp (SD ${round(AMA.measuredClusterSd * 100, 2)}pp) | ${AMA.current.episodes} ep (${AMA.current.questions} q) | ${AMA.sized.episodes} ep (${AMA.sized.questions} q) | ${round(AMA.sized.mddCluster * 100, 2)}pp (episode-level) | $${AMA.cost.listUsd.toFixed(2)} | $${AMA.cost.allowanceUsd.toFixed(2)} |`,
    `| **Total (shared LoCoMo ingest)** | | | | | | **$${plan.totals.listUsd.toFixed(2)}** | **$${plan.totals.allowanceUsd.toFixed(2)}** |`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        n: { type: "string" },
        discordance: { type: "string" },
        alpha: { type: "string" },
        power: { type: "string" },
        "size-m3": { type: "boolean" },
        markdown: { type: "boolean" },
      },
      strict: true,
    });
    if (values["size-m3"]) {
      const sized = sizeMemoryModelRows({
        ...(values.alpha ? { alpha: Number(values.alpha) } : {}),
        ...(values.power ? { power: Number(values.power) } : {}),
      });
      console.log(values.markdown ? sizingMarkdown(sized) : JSON.stringify(sized, null, 2));
    } else {
      const design = {
        n: Number(values.n),
        discordance: Number(values.discordance),
        ...(values.alpha ? { alpha: Number(values.alpha) } : {}),
        ...(values.power ? { power: Number(values.power) } : {}),
      };
      const delta = minDetectableDifference(design);
      console.log(JSON.stringify({ ...design, minDetectablePoints: Math.round(delta * 1000) / 10 }));
    }
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
