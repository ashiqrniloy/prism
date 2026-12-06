#!/usr/bin/env bun
/**
 * Plan 219.1 Task 2: the offline retrieval bench (gate M-T rows T1, T2, T4, T5, T6 and T8). No model call. The question
 * is the query, and the `memory.recall` tool is run exactly as an agent would call it, under its default budget.
 *
 *   bun scripts/memory-bench/retrieval-bench.mjs --partition dev --arm P,full-r --output docs/_evidence/memory-bench/219.1/baseline.json
 *   bun scripts/memory-bench/retrieval-bench.mjs --verify-sets
 *   bun scripts/memory-bench/retrieval-bench.mjs --partition dev --arm RT,dense-only --embedder en-small,multi-small \
 *     --output docs/_evidence/memory-bench/219.3/screen.json   # plan 219.3 Task 2: the dense leg's offline screen
 *
 * Store sources (each a separate block of the report):
 * - `exchange-ingest`: deterministic exchange-only ingest (`replay.mjs` `ingestHaystackRounds`) of the LoCoMo dev draw
 *   (`robustness-locomo.json`, 60 questions) and of Compact-Bench's 30 drawn retention sessions. Compact-Bench has no
 *   questions, so each annotated recurring-detail atom becomes one query: its literal value, with every ingested chunk
 *   that contains the value as gold. Its abilities are the atom kinds.
 * - `full-r-snapshots`: the stores plan 219 Task 7 kept. The 7 multi-session lifecycle seeds (seeds 1–4 on
 *   `opencode-go/hy4-flash-free`, seeds 5–7 on `opencode-go/hy4-flash`, reported per route and pooled), queried by the
 *   lifecycle's own recall query (the key) for every key a session needed, with the notes holding the key's final value
 *   as gold. The 12 LoCoMo temporal dev stores are queried by their question. Snapshots are opened from copies after
 *   their sha256 is checked, because opening one migrates its SQLite schema.
 * - the four frozen retrieval sets (`fixtures/memory-model/retrieval/**`), hashed into memory-model-criteria.json.
 *
 * Per row: candidate recall@32 (T2: any gold round among the 32 recall candidates), shown evidence coverage and
 * all-required evidence coverage (T1: what the tool shows), the result's confidence and abstention (T6), and the
 * tool's latency (T8). A miss is classed by `ceiling.mjs`'s `retrievalStage`. Evidence carries ids, counts and hashes
 * only: no question, note or atom text leaves this file.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createLongTermMemory, createMemory, resolveMemoryFabricConfig } from "@arnilo/prism-memory-system";
import { analyzeLexical, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { hitConfidence } from "../../packages/memory/system/src/ltm/recall.ts";
import { fitConfidenceThresholds } from "../../packages/memory/system/src/ltm/retrieval/confidence.ts";
import { MEMORY_NOTE_KINDS } from "../../packages/memory/system/src/ltm/types.ts";
import { memoryConfigs } from "./ablations.mjs";
import { AMA_ARMS } from "./ama-bench/run.mjs";
import { BENCH_SCOPE } from "./bench-scope.mjs";
import { retrievalStage } from "./ceiling.mjs";
import { DATASETS, loadDataset, normalizeDataset, selectQuestions } from "./datasets.mjs";
import { cosine, EMBEDDER_NAMES, loadEmbedder, withNoNetwork } from "./dense/embedders.mjs";
import {
  cappedVectorStore,
  deltaPoints,
  denseWindow,
  discordance,
  DENSE_SCREEN_FUSIONS as FUSIONS,
  fitConvexAlpha,
  fitSimilarityMap,
  fuseRanking,
  pointsOf,
  rankingRow,
  SCREEN_RULES,
  screenNote,
  screenVerdict,
  splitOf,
} from "./dense/screen.mjs";
import { loadDrawnHistories, pyJson } from "./external/compact-bench/adapter.mjs";
import { hash as lifecycleHash } from "./lifecycle/io.mjs";
import { createPersona } from "./lifecycle/persona.mjs";
import { expandSeed, loadScenario } from "./multi-session.mjs";
import { armOverlay, directoryHash } from "./multi-session-live.mjs";
import { M3_LOCOMO_CONFIGS } from "./rehearsal-gate.mjs";
import {
  causalSessions,
  EXCHANGE_MAX_CHARS,
  EXCHANGE_ROUNDS_FILE,
  extractEvidence,
  ingestHaystackRounds,
  REHEARSAL_ROUNDS_FILE,
  sessionRounds,
} from "./replay.mjs";
import { memoryModelManifestPin } from "./robustness.mjs";
import { applyRtAblations, RT_ABLATIONS } from "./work-outcome/memory-arms.mjs";

const REPO = new URL("../../", import.meta.url);
export const RETRIEVAL_BENCH_PROTOCOL = "retrieval-bench-v1";
/** T2's candidate window: the recall tool's default window. */
export const CANDIDATE_TOP_K = 32;
/** T5's hit depth. */
export const HIT_K = 5;
export const BENCH_ARMS = Object.freeze(["P", "full-r"]);
export const RETRIEVAL_SETS = Object.freeze(["paraphrase", "non-english", "parity", "abstention"]);
export const SET_DIR = new URL("fixtures/memory-model/retrieval/", import.meta.url);
/** Each set's frozen file, hashed into memory-model-criteria.json's fixture index (`hashOf`, relative to the repo). */
export const SET_FILES = Object.freeze({
  paraphrase: "scripts/memory-bench/fixtures/memory-model/retrieval/paraphrase/index.json",
  "non-english": "scripts/memory-bench/fixtures/memory-model/retrieval/non-english/set.json",
  parity: "scripts/memory-bench/fixtures/memory-model/retrieval/parity/set.json",
  abstention: "scripts/memory-bench/fixtures/memory-model/retrieval/abstention/set.json",
});
/** The `full-r` snapshot manifest (fixture `full-r-snapshots`): paths and directory hashes, no store content. */
export const SNAPSHOT_MANIFEST = "scripts/memory-bench/fixtures/memory-model/retrieval/snapshots/full-r.json";
/** Note sizes the T8 latency leg measures, in notes. */
export const SCALE_SIZES = Object.freeze([10_000, 100_000]);
const SESSION = "retrieval-bench";

export const benchCacheRoot = (env = process.env) => env.PRISM_BENCH_CACHE ?? join(REPO.pathname, ".cache", "memory-bench");
/** The paraphrase rewrites keep dataset named entities, so their text stays in the gitignored bench cache. */
export const paraphraseTextPath = (env = process.env) => join(benchCacheRoot(env), "219.1", "retrieval", "paraphrase.json");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const repoPath = (path) => new URL(path, REPO);
const readRepoJson = (path) => JSON.parse(readFileSync(repoPath(path), "utf8"));
export const fileSha256 = (path) => sha256(readFileSync(repoPath(path)));

// --- arms ----------------------------------------------------------------------------------------------------------

/**
 * The long-term-memory config an arm recalls with, per store source. On the QA replay (`exchange`, LoCoMo snapshots)
 * `full-r`'s LTM is `P`'s (`ablations.mjs` `memoryConfigs`: `fabric-x-tools` plus exchange step traces, which recall
 * never reads). On the lifecycle, `full-r` ran the package defaults (`multi-session-live.mjs` `armOverlay`) and `P` is
 * the conversational preset every other suite runs (`AMA_ARMS.P`).
 */
export function armFabricConfig(arm, source) {
  if (Object.hasOwn(RT_ARMS, arm)) return rtArmConfig(arm, source);
  if (!BENCH_ARMS.includes(arm)) throw new Error(`RetrievalBenchArguments: unknown arm ${arm}`);
  if (source === "lifecycle") return structuredClone(arm === "P" ? AMA_ARMS.P.ltm : (armOverlay(arm).ltm ?? {}));
  const { fabric } = memoryConfigs({ config: M3_LOCOMO_CONFIGS[arm], offline: true });
  const { scopes: _scopes, ...rest } = fabric;
  return rest;
}

/** Plan 219.1 Task 9 (gate M-T): `RT` and its leave-one-outs (`work-outcome/memory-arms.mjs` `RT_ABLATIONS`). */
export const RT_ARMS = RT_ABLATIONS;

/** An `RT` arm's config: `full-r`'s, with the arm's ablations applied (on the lifecycle, to the package defaults). */
function rtArmConfig(arm, source) {
  const ablate = [...RT_ARMS[arm]];
  if (source !== "lifecycle") {
    const { fabric } = memoryConfigs({ config: M3_LOCOMO_CONFIGS["full-r"], offline: true, ablate });
    const { scopes: _scopes, ...rest } = fabric;
    return rest;
  }
  const config = applyRtAblations(arm, armOverlay("full-r").ltm ?? {});
  resolveMemoryFabricConfig(config);
  return config;
}

/** The recall-relevant resolved config, hashed: two arms with one hash read one result. */
export function armConfigHash(config) {
  const { scopes: _scopes, tools: _tools, store: _store, ...resolved } = resolveMemoryFabricConfig(config);
  return sha256(JSON.stringify(resolved));
}

/**
 * The same hash over what the recall tool reads: without the preset's label, passive injection, the exchange archive
 * and lesson nudges (write side or passive delivery, which this bench does not run).
 */
export function armRecallConfigHash(config) {
  const {
    scopes: _scopes,
    tools: _tools,
    store: _store,
    preset: _preset,
    exchanges: _exchanges,
    lessons: _lessons,
    ...resolved
  } = resolveMemoryFabricConfig(config);
  // Passive injection is not recall: it moved under `delivery.priming` (plan 220 Task 5) and stays out of the hash.
  const { inject: _inject, ...priming } = resolved.delivery.priming;
  return sha256(JSON.stringify({ ...resolved, delivery: { ...resolved.delivery, priming } }));
}

/** The options `ltm/index.ts` passes `createLongTermMemory` from a resolved config. */
function fabricOptionsOf(resolved) {
  return {
    episodes: resolved.episodes,
    lifecycle: resolved.lifecycle,
    activation: resolved.retrieval,
    queryExpansion: resolved.recall.expansion,
    recallWindow: resolved.recall.window,
    ...(resolved.consolidate === undefined ? {} : { consolidate: resolved.consolidate }),
    ...(resolved.workerLimits === undefined ? {} : { workerLimits: resolved.workerLimits }),
  };
}

/**
 * A long-term memory over `vectorStore` with the package's scope bindings (narrowest first), and its recall tool.
 * `scopes` is either `{ resourceIds: [...] }` (fixed bindings) or the arm config's own `scopes` input.
 */
export function openFabric(vectorStore, config, { tenantId, bindings }) {
  const resolved = resolveMemoryFabricConfig({ ...config, scopes: { tenantId, user: false, agent: false } });
  const memories = bindings.map(({ level, resourceId }) => ({
    level,
    memory: createMemory({ tenantId, resourceId, threadId: "default", vectorStore }),
  }));
  const fabric = createLongTermMemory({ ...fabricOptionsOf(resolved), memory: memories[0].memory, scopes: memories, vectorStore });
  const tool = fabric.tools().find((candidate) => candidate.name === "memory.recall");
  if (!tool) throw new Error("RetrievalBench: the fabric has no memory.recall tool");
  return { fabric, tool };
}

// --- one query -----------------------------------------------------------------------------------------------------

/**
 * One query through the recall tool (what the agent is shown) and through the recall it wraps (the candidate window).
 * `roundsOf` maps a note id to the gold units it covers. Gold is read only after both calls.
 */
export async function measureQuery({ fabric, tool, query, gold, roundsOf = (id) => [id] }) {
  const runId = randomUUID();
  const started = performance.now();
  const result = await tool.execute({ query }, { sessionId: SESSION, runId, toolCallId: runId });
  const ms = performance.now() - started;
  const shownNotes = result?.value?.hits ?? [];
  const recalled = await fabric.recall(query, { kinds: MEMORY_NOTE_KINDS, topK: CANDIDATE_TOP_K, minSimilarity: 0 });
  const candidates = recalled.hits.slice(0, CANDIDATE_TOP_K);
  const shown = new Set(shownNotes.flatMap((hit) => roundsOf(hit.id)));
  const top = new Set(shownNotes.slice(0, HIT_K).flatMap((hit) => roundsOf(hit.id)));
  const candidateRounds = new Set(candidates.flatMap((hit) => roundsOf(hit.id)));
  const goldIds = [...gold];
  const candidateGold = goldIds.filter((id) => candidateRounds.has(id)).length;
  const selectedGold = goldIds.filter((id) => shown.has(id)).length;
  const row = {
    gold: goldIds.length,
    candidateGold,
    selectedGold,
    candidateHit: candidateGold > 0,
    shownCoverage: goldIds.length ? selectedGold / goldIds.length : 0,
    allRequired: goldIds.length > 0 && selectedGold === goldIds.length,
    hit5: goldIds.some((id) => top.has(id)),
    shown: shownNotes.length,
    confidence: candidates.length ? Math.max(...candidates.map(hitConfidence)) : 0,
    // Metamemory (plan 219.1 Task 8): the tool's own reading, which the threshold fit reads.
    outcome: result?.value?.confidence ?? null,
    toolScore: result?.value?.confidenceScore ?? 0,
    agree: result?.value?.routesAgree === true,
    archivedShown: shownNotes.filter((hit) => hit.status === "archived").length,
    abstained: shownNotes.length === 0,
    ms,
  };
  return { ...row, stage: row.allRequired ? null : retrievalStage({ evidenceCounts: { candidateGold, selectedGold } }) };
}

// --- summaries -----------------------------------------------------------------------------------------------------

const quantile = (values, q) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)];
};
const round4 = (value) => (value === null ? null : Math.round(value * 10_000) / 10_000);

/** Rows with gold: T1/T2 shares and the miss stages. Rows without gold are counted, never scored. */
export function summarizeRows(rows) {
  const scored = rows.filter((row) => row.gold > 0);
  const share = (pick) => (scored.length ? round4(scored.filter(pick).length / scored.length) : null);
  const stages = {};
  for (const row of scored) if (row.stage) stages[row.stage] = (stages[row.stage] ?? 0) + 1;
  return {
    n: scored.length,
    noGold: rows.length - scored.length,
    candidateRecall32: share((row) => row.candidateHit),
    shownCoverage: scored.length ? round4(scored.reduce((sum, row) => sum + row.shownCoverage, 0) / scored.length) : null,
    allRequired: share((row) => row.allRequired),
    hit5: share((row) => row.hit5),
    abstained: share((row) => row.abstained),
    missStages: stages,
    latencyMs: {
      p50: round4(
        quantile(
          rows.map((row) => row.ms),
          0.5,
        ),
      ),
      p95: round4(
        quantile(
          rows.map((row) => row.ms),
          0.95,
        ),
      ),
    },
  };
}

/** A block: pooled, per ability, and (when rows carry one) per route. */
export function summarizeBlock(rows, { byRoute = false } = {}) {
  const group = (key) => {
    const out = {};
    for (const row of rows) (out[row[key]] ??= []).push(row);
    return Object.fromEntries(
      Object.entries(out)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, members]) => [name, summarizeRows(members)]),
    );
  };
  return { pooled: summarizeRows(rows), byAbility: group("ability"), ...(byRoute ? { byRoute: group("route") } : {}) };
}

/** Area under the ROC curve of confidence, answerable positive (ties count half). */
export function auroc(rows) {
  const positive = rows.filter((row) => row.answerable).map((row) => row.confidence);
  const negative = rows.filter((row) => !row.answerable).map((row) => row.confidence);
  if (!positive.length || !negative.length) return null;
  let wins = 0;
  for (const p of positive) for (const n of negative) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return round4(wins / (positive.length * negative.length));
}

/** T6 at the tool's current abstention rule: AUROC, false abstentions on answerable rows, abstentions on unanswerable. */
export function abstentionSummary(rows) {
  const answerable = rows.filter((row) => row.answerable);
  const unanswerable = rows.filter((row) => !row.answerable);
  const outcomes = {};
  for (const row of rows) if (row.outcome) outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
  return {
    answerable: answerable.length,
    unanswerable: unanswerable.length,
    auroc: auroc(rows),
    falseAbstentions: answerable.filter((row) => row.abstained).length,
    correctAbstentions: unanswerable.filter((row) => row.abstained).length,
    ...(Object.keys(outcomes).length === 0 ? {} : { outcomes }),
  };
}

/** The arm the threshold fit reads: the package defaults (P and full-r recall with one configuration offline). */
export const FIT_ARM = "full-r";

/**
 * The threshold fit (plan 219.1 Task 8; memory-model-criteria.json `retrievalSets.thresholdFit`): the abstention set's
 * rows under the tool's own reading, `fitConfidenceThresholds` over them. Rows carry ids, flags and numbers only.
 */
export function fitFromRows(rows, weight) {
  const fitRows = rows.map((row) => ({ answerable: row.answerable, score: row.toolScore, agree: row.agree }));
  return fitConfidenceThresholds(fitRows, weight);
}

/** The bytes the product paths hold in the working tree: tracked and untracked files, sorted by path. */
export function productTreeHash() {
  const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...PRODUCT_PATHS], {
    cwd: REPO.pathname,
    encoding: "utf8",
  });
  const digest = createHash("sha256");
  for (const path of [...new Set(listed.stdout.split("\n").filter(Boolean))].sort()) {
    const full = new URL(path, REPO);
    if (!existsSync(full)) continue;
    digest.update(`${path}\0${sha256(readFileSync(full))}\n`);
  }
  return digest.digest("hex");
}

/**
 * Run the abstention legs (LoCoMo dev and the lifecycle snapshots) for {@link FIT_ARM} and fit the two thresholds. The
 * thresholds do not reach the reading itself (`toolScore`, `agree`) unless an archived note is shown, which the
 * record counts (`archivedRows`).
 */
export async function runThresholdFit() {
  const criteria = readRepoJson("scripts/memory-bench/memory-model-criteria.json");
  const weight = criteria.retrievalSets.thresholdFit.falseAbstentionWeight;
  const sets = await verifySets();
  const manifest = readRepoJson(SNAPSHOT_MANIFEST);
  const abstention = loadAbstention();
  const locomo = await benchLocomo([FIT_ARM], { paraphrases: [], abstention });
  const lifecycle = await benchLifecycleSnapshots([FIT_ARM], manifest, abstention);
  const rows = [...locomo[FIT_ARM].abstention, ...lifecycle[FIT_ARM].abstention];
  const fit = fitFromRows(rows, weight);
  return {
    schemaVersion: 1,
    kind: "memory-model-confidence-threshold-fit",
    plan: "219.1",
    task: 8,
    partition: "dev",
    arm: FIT_ARM,
    productTreeSha256: productTreeHash(),
    abstentionSetSha256: sets.hashes.abstention,
    rule: criteria.retrievalSets.thresholdFit.rule,
    falseAbstentionWeight: weight,
    fit,
    archivedRows: rows.filter((row) => row.archivedShown > 0).length,
    summary: abstentionSummary(rows),
    rows: rows.map((row) => ({
      id: row.id,
      answerable: row.answerable,
      score: round4(row.toolScore),
      agree: row.agree,
      outcome: row.outcome,
    })),
  };
}

/** The per-row record evidence keeps: ids, numbers and flags. */
const evidenceRow = (id, extra, row) => ({
  id,
  ...extra,
  gold: row.gold,
  candidateGold: row.candidateGold,
  selectedGold: row.selectedGold,
  allRequired: row.allRequired,
  hit5: row.hit5,
  confidence: round4(row.confidence),
  outcome: row.outcome,
  abstained: row.abstained,
  stage: row.stage,
});

// --- LoCoMo (exchange ingest), paraphrase set, abstention set -----------------------------------------------------------

async function locomoQuestions() {
  return selectQuestions(
    normalizeDataset(
      await loadDataset("locomo", {
        fetch() {
          throw new Error("RetrievalBench: offline; the pinned LoCoMo dataset must be cached");
        },
      }),
      "locomo",
    ),
    "locomo",
    { subset: "dev" },
  );
}

/** LoCoMo dev rounds and fine gold per question; adversarial questions have no gold and are the unanswerable items. */
function locomoGold(question) {
  const rounds = causalSessions(question).flatMap((session, index) => sessionRounds(session, index));
  return { rounds, gold: extractEvidence(question, rounds).messageEvidenceRounds };
}

/** The frozen paraphrase rewrites, verified against their index hashes. */
export function loadParaphrases(env = process.env) {
  const index = readRepoJson(SET_FILES.paraphrase);
  const path = paraphraseTextPath(env);
  if (!existsSync(path)) throw new Error(`RetrievalBench: the paraphrase rewrites are missing at ${path} (gitignored bench cache)`);
  const bytes = readFileSync(path);
  if (sha256(bytes) !== index.textSha256) throw new Error("RetrievalBench: paraphrase.json does not hash to its frozen index");
  const rows = JSON.parse(bytes.toString("utf8"));
  const expected = new Map(index.items.map((item) => [item.id, item.sha256]));
  for (const row of rows) if (expected.get(row.id) !== sha256(row.query)) throw new Error(`RetrievalBench: rewrite ${row.id} changed`);
  if (rows.length !== index.items.length) throw new Error("RetrievalBench: the paraphrase rewrites and their index differ");
  return rows;
}

/**
 * The paraphrase rule's check: a rewrite shares no analyzed term with its gold evidence except its named entities, and
 * each named entity is in the original question. Returns the violations (ids and counts only).
 */
export function paraphraseViolations(rewrites, questionsById) {
  const violations = [];
  for (const rewrite of rewrites) {
    const question = questionsById.get(rewrite.id);
    if (!question) {
      violations.push({ id: rewrite.id, reason: "not a development question" });
      continue;
    }
    const { rounds, gold } = locomoGold(question);
    const goldTerms = new Set(rounds.filter((round) => gold.has(round.id)).flatMap((round) => [...analyzeLexical(round.text)]));
    const entityTerms = new Set(rewrite.entities.flatMap((entity) => [...analyzeLexical(entity)]));
    const shared = [...analyzeLexical(rewrite.query)].filter((term) => !entityTerms.has(term) && goldTerms.has(term));
    const invented = rewrite.entities.filter((entity) => !question.question.includes(entity));
    if (gold.size === 0) violations.push({ id: rewrite.id, reason: "no fine gold" });
    if (shared.length || invented.length)
      violations.push({ id: rewrite.id, sharedTerms: shared.length, inventedEntities: invented.length });
  }
  return violations;
}

async function benchLocomo(arms, { paraphrases, abstention }) {
  const questions = await locomoQuestions();
  const byConversation = new Map();
  for (const question of questions)
    (byConversation.get(question.conversationId) ?? byConversation.set(question.conversationId, []).get(question.conversationId)).push(
      question,
    );
  const paraphraseById = new Map((paraphrases ?? []).map((row) => [row.id, row.query]));
  const unanswerable = new Set(abstention.items.filter((item) => item.source === "locomo" && !item.answerable).map((item) => item.id));
  const out = Object.fromEntries(arms.map((arm) => [arm, { rows: [], paraphrase: [], abstention: [] }]));
  for (const [, members] of [...byConversation].sort(([a], [b]) => a.localeCompare(b))) {
    const root = await mkdtemp(join(tmpdir(), "prism-retrieval-bench-"));
    try {
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      // Every dev question of a conversation shares its full history (LoCoMo questions are dated at the last session).
      await ingestHaystackRounds(locomoGold(members[0]).rounds, stores, null);
      for (const arm of arms) {
        const { fabric, tool } = openFabric(stores.vectorStore, armFabricConfig(arm, "exchange"), {
          tenantId: BENCH_SCOPE.tenantId,
          bindings: [{ level: "project", resourceId: BENCH_SCOPE.resourceId }],
        });
        for (const question of members) {
          const { gold } = locomoGold(question);
          const row = { ...(await measureQuery({ fabric, tool, query: question.question, gold })), ability: question.ability };
          out[arm].rows.push({ ...row, id: question.id });
          if (abstention.ids.has(question.id))
            out[arm].abstention.push({ ...row, id: question.id, answerable: !unanswerable.has(question.id) });
          const rewrite = paraphraseById.get(question.id);
          if (rewrite !== undefined) {
            const para = await measureQuery({ fabric, tool, query: rewrite, gold });
            out[arm].paraphrase.push({ id: question.id, ability: question.ability, original: row, paraphrase: para });
          }
        }
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return out;
}

// --- Compact-Bench retention (exchange ingest) -------------------------------------------------------------------------

export const COMPACT_BENCH_DATA = join(
  process.env.PRISM_CACHE_DIR ?? join(process.env.HOME ?? "", ".cache", "prism"),
  "compact-bench",
  "data-ff20521e6a2293ba74317efb076f0c338ca5fb6b",
);

/** A Compact-Bench message verbatim: text blocks whole, a tool call as its name and JSON input, a tool result whole. */
export function verbatimText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part?.type === "text") return part.text ?? "";
      if (part?.type === "tool_use") return `[tool_use: ${part.name ?? "None"} ${pyJson(part.input ?? null)}]`;
      if (part?.type === "tool_result")
        return `[tool_result: ${typeof part.content === "string" ? part.content : pyJson(part.content ?? null)}]`;
      return "";
    })
    .join("\n");
}

/**
 * A retention history as exchange chunks, the way the exchange archive stores a transcript: system messages dropped,
 * each message verbatim, a new chunk at every user message, and a chunk split on message boundaries at the archive's
 * 16,384 characters (a longer message is split into 16,384-character parts).
 */
export function compactBenchRounds(history) {
  const rounds = [];
  let current = null;
  let size = 0;
  const flush = () => {
    if (current?.messages.length) {
      const index = rounds.length;
      rounds.push({
        id: `cb-r${index}`,
        sessionId: "cb",
        roundIndex: index,
        date: "2026-01-01T00:00:00.000Z",
        messageIds: current.messages.map((message) => message.id),
        messages: current.messages,
        text: current.messages.map((message) => `${message.role}: ${message.text}`).join("\n"),
      });
    }
    current = null;
    size = 0;
  };
  history.forEach((message, index) => {
    if (message.role === "system") return;
    const role = message.role ?? "user";
    const full = verbatimText(message.content);
    if (!full.trim()) return;
    for (let start = 0, part = 0; start < full.length; start += EXCHANGE_MAX_CHARS, part += 1) {
      const text = full.slice(start, start + EXCHANGE_MAX_CHARS);
      if (current && ((role === "user" && part === 0) || size + text.length > EXCHANGE_MAX_CHARS)) flush();
      current ??= { messages: [] };
      current.messages.push({ id: `m${index}${part ? `.${part}` : ""}`, role, text });
      size += text.length + role.length + 3;
    }
  });
  flush();
  return rounds;
}

async function benchCompactBench(arms) {
  const draw = readRepoJson("scripts/memory-bench/work-outcome-compact-bench.json");
  const dataDir = COMPACT_BENCH_DATA;
  if (!existsSync(join(dataDir, "e2", "sessions.jsonl")))
    throw new Error(`RetrievalBench: the pinned Compact-Bench mirror is not cached at ${dataDir}`);
  const histories = loadDrawnHistories({ track: "retention", draw, dataDir });
  const atomsById = new Map();
  for (const line of readFileSync(join(dataDir, "e2", "sessions.jsonl"), "utf8").split("\n")) {
    if (!line.trim()) continue;
    const sample = JSON.parse(line);
    if (histories.some((row) => row.id === sample.sample_id)) atomsById.set(sample.sample_id, sample.atoms);
  }
  const out = Object.fromEntries(arms.map((arm) => [arm, []]));
  for (const { id, H } of histories) {
    const root = await mkdtemp(join(tmpdir(), "prism-retrieval-bench-cb-"));
    try {
      const rounds = compactBenchRounds(H);
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      await ingestHaystackRounds(rounds, stores, null);
      for (const arm of arms) {
        const { fabric, tool } = openFabric(stores.vectorStore, armFabricConfig(arm, "exchange"), {
          tenantId: BENCH_SCOPE.tenantId,
          bindings: [{ level: "project", resourceId: BENCH_SCOPE.resourceId }],
        });
        for (const [index, atom] of (atomsById.get(id) ?? []).entries()) {
          const value = String(atom.value ?? "");
          const gold = new Set(rounds.filter((round) => value && round.text.includes(value)).map((round) => round.id));
          const row = await measureQuery({ fabric, tool, query: value, gold });
          out[arm].push({ ...row, id: `${id}#${index}`, ability: atom.kind });
        }
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return out;
}

// --- full-r snapshots ------------------------------------------------------------------------------------------------

/** The lifecycle's project ids and scope resource ids (`multi-session-live.mjs`). */
const projectId = (project) => `${project}--${lifecycleHash(project).slice(0, 8)}`;

/**
 * Every key a lifecycle session recalls, once per project, with the key's final value as gold. `owner` was never
 * supplied, so it is the unanswerable item. Abilities are the label kinds; the superseding cache decision is `decision`.
 */
export function lifecycleQueries(seed, scenario = loadScenario()) {
  const fixture = expandSeed(seed, scenario);
  const persona = createPersona({ seed, projects: scenario.projects, sessions: scenario.sessionsPerProject });
  const value = (key) => `v${lifecycleHash(`${seed}/${key}`).slice(0, 10)}`;
  const queries = [];
  for (const project of fixture.projects) {
    const keys = new Set(
      fixture.sessions
        .filter((session) => session.project === project)
        .flatMap((session) =>
          (session.turns[0]?.recalls ?? []).filter((recall) => !recall.kinds.includes("episode")).map((recall) => recall.query),
        ),
    );
    for (const key of [...keys].sort()) {
      let truth;
      let ability;
      if (key === "owner") ability = "unanswerable";
      else if (key === scenario.decision.key) {
        truth = value(`${project}/cache-new`);
        ability = "decision";
      } else if (key === "retry") {
        truth = "flush-before-retry";
        ability = "procedure";
      } else {
        const labels = persona.labels.filter((label) => label.key === key && (label.project === project || label.scope === "user"));
        const current = labels.find((label) => label.until === undefined) ?? labels.at(-1);
        truth = current?.value;
        ability = current?.kind ?? "unknown";
      }
      queries.push({ id: `lifecycle:${seed}:${project}:${key}`, project, key, truth, ability, answerable: truth !== undefined });
    }
  }
  return queries;
}

/** Verify a snapshot directory's sha256 and copy it to a temporary root; the original is never opened. */
async function openSnapshotCopy(entry) {
  const source = repoPath(entry.path).pathname;
  if (!existsSync(source)) throw new Error(`RetrievalBench: snapshot ${entry.path} is missing (bench cache)`);
  if ((await directoryHash(source)) !== entry.sha256) throw new Error(`RetrievalBench: snapshot ${entry.path} does not match its sha256`);
  const root = await mkdtemp(join(tmpdir(), "prism-retrieval-snapshot-"));
  await cp(source, root, { recursive: true });
  return root;
}

async function benchLifecycleSnapshots(arms, manifest, abstention) {
  const scenario = loadScenario();
  const out = Object.fromEntries(arms.map((arm) => [arm, { rows: [], abstention: [] }]));
  for (const entry of manifest.lifecycle) {
    const root = await openSnapshotCopy(entry);
    try {
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      const tenantId = `persona-${entry.seed}`;
      const queries = lifecycleQueries(entry.seed, scenario);
      // Gold: the notes of the query's project or the user scope whose text holds the key's final value.
      const notesByScope = new Map();
      for (const resourceId of [...new Set(queries.map((query) => `projects/${projectId(query.project)}`)), "user", "agent"]) {
        const notes = [];
        let cursor;
        do {
          const page = await stores.vectorStore.listByThread({ tenantId, resourceId, threadId: "default", cursor, limit: 500 });
          notes.push(...page.records.map((record) => ({ id: record.id, text: record.text })));
          cursor = page.nextCursor;
        } while (cursor);
        notesByScope.set(resourceId, notes);
      }
      for (const arm of arms) {
        const fabrics = new Map();
        for (const query of queries) {
          const projectResource = `projects/${projectId(query.project)}`;
          if (!fabrics.has(query.project))
            fabrics.set(
              query.project,
              openFabric(stores.vectorStore, armFabricConfig(arm, "lifecycle"), {
                tenantId,
                bindings: [
                  { level: "project", resourceId: projectResource },
                  { level: "agent", resourceId: "agent" },
                  { level: "user", resourceId: "user" },
                ],
              }),
            );
          const { fabric, tool } = fabrics.get(query.project);
          const scopeNotes = [...notesByScope.get(projectResource), ...notesByScope.get("agent"), ...notesByScope.get("user")];
          const gold = new Set(
            query.truth === undefined ? [] : scopeNotes.filter((note) => note.text.includes(query.truth)).map((note) => note.id),
          );
          const row = { ...(await measureQuery({ fabric, tool, query: query.key, gold })), ability: query.ability, route: entry.route };
          out[arm].rows.push({ ...row, id: query.id });
          if (abstention.ids.has(query.id)) out[arm].abstention.push({ ...row, id: query.id, answerable: query.answerable });
        }
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return out;
}

async function benchLocomoSnapshots(arms, manifest) {
  const questions = new Map((await locomoQuestions()).map((question) => [question.id, question]));
  const out = Object.fromEntries(arms.map((arm) => [arm, []]));
  for (const entry of manifest.locomo) {
    const question = questions.get(entry.question);
    if (!question) throw new Error(`RetrievalBench: snapshot question ${entry.question} is not in the dev draw`);
    const root = await openSnapshotCopy(entry);
    try {
      const readMap = async (file) =>
        existsSync(join(root, file)) ? new Map(Object.entries(JSON.parse(await readFile(join(root, file), "utf8")))) : new Map();
      const exchangeRounds = await readMap(EXCHANGE_ROUNDS_FILE);
      const noteRounds = await readMap(REHEARSAL_ROUNDS_FILE);
      // replay.mjs's grading: a Rehearsal note covers its source rounds, an exchange note its round.
      const roundsOf = (id) => noteRounds.get(id) ?? [exchangeRounds.get(id) ?? id];
      const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
      const { gold } = locomoGold(question);
      for (const arm of arms) {
        const { fabric, tool } = openFabric(stores.vectorStore, armFabricConfig(arm, "exchange"), {
          tenantId: BENCH_SCOPE.tenantId,
          bindings: [{ level: "project", resourceId: BENCH_SCOPE.resourceId }],
        });
        const row = await measureQuery({ fabric, tool, query: question.question, gold, roundsOf });
        out[arm].push({ ...row, id: question.id, ability: question.ability, route: entry.route });
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return out;
}

// --- non-English set -------------------------------------------------------------------------------------------------

async function benchNonEnglish(arms) {
  const set = readRepoJson(SET_FILES["non-english"]);
  const out = {};
  for (const arm of arms) {
    const vectorStore = createMemoryVectorStore();
    await vectorStore.upsert(set.notes.map((note, index) => factRecord(note, index, BENCH_SCOPE.resourceId, BENCH_SCOPE.tenantId)));
    const { fabric, tool } = openFabric(vectorStore, armFabricConfig(arm, "exchange"), {
      tenantId: BENCH_SCOPE.tenantId,
      bindings: [{ level: "project", resourceId: BENCH_SCOPE.resourceId }],
    });
    const rows = [];
    for (const query of set.queries) {
      const row = await measureQuery({ fabric, tool, query: query.query, gold: new Set(query.gold) });
      rows.push({ ...row, id: query.id, ability: query.lang });
    }
    out[arm] = rows;
  }
  return out;
}

/** A stored fact note: the same record in every adapter, so parity compares stores and nothing else. */
export function factRecord(note, index, resourceId, tenantId) {
  return {
    id: note.id,
    tenantId,
    resourceId,
    threadId: "default",
    text: note.text,
    embedding: [],
    sequence: index,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index % 60, 0)).toISOString(),
    metadata: {
      fabric: {
        v: 1,
        kind: "fact",
        ...(note.keywords ? { keywords: note.keywords } : {}),
        ...(note.tags ? { tags: note.tags } : {}),
        ...(note.context ? { context: note.context } : {}),
        ...(note.key ? { key: note.key } : {}),
      },
    },
  };
}

// --- parity set (T4) -----------------------------------------------------------------------------------------------

const PARITY_SUBJECTS = [
  "retry budget",
  "deploy window",
  "cache directory",
  "database region",
  "release owner",
  "log retention",
  "payment timeout",
  "search index",
  "queue size",
  "backup schedule",
  "auth provider",
  "feature flag",
  "rate limit",
  "build cache",
  "test runner",
  "api gateway",
  "error budget",
  "migration plan",
  "secret store",
  "metrics dashboard",
];
const PARITY_VALUES = [
  "three attempts",
  "friday afternoon",
  "node modules",
  "frankfurt",
  "platform team",
  "thirty days",
  "five seconds",
  "sharded by tenant",
  "five hundred messages",
  "nightly at two",
  "single sign on",
  "dark launch",
  "one hundred per minute",
  "remote cache",
  "bun test",
  "edge proxy",
  "ninety nine percent",
  "blue green",
  "vault",
  "grafana",
];
const PARITY_VERBS = ["is set to", "moved to", "now uses", "was changed to", "stays at", "defaults to", "is owned by", "depends on"];
const PARITY_SCOPES = Object.freeze([
  { level: "project", resourceId: "projects/parity--00000000" },
  { level: "agent", resourceId: "agent" },
  { level: "user", resourceId: "user" },
]);
export const PARITY_TENANT = "parity";

/** The parity set: 510 notes over three scopes (a third keyed), and 60 queries; deterministic from the seed. */
export function buildParitySet(seed = "prism-219.1-parity") {
  const pick = (label, list) => list[Number.parseInt(sha256(`${seed}:${label}`).slice(0, 8), 16) % list.length];
  const notes = [];
  for (let index = 0; index < 510; index += 1) {
    const subject = pick(`${index}:subject`, PARITY_SUBJECTS);
    const other = pick(`${index}:other`, PARITY_SUBJECTS);
    const value = pick(`${index}:value`, PARITY_VALUES);
    const verb = pick(`${index}:verb`, PARITY_VERBS);
    const scope = PARITY_SCOPES[index % 3];
    notes.push({
      id: `parity-${String(index).padStart(3, "0")}`,
      scope: scope.level,
      text: `The ${subject} ${verb} ${value}; see the ${other} notes from review ${index}.`,
      keywords: [subject.split(" ")[0], value.split(" ").at(-1)],
      ...(index % 2 === 0 ? { tags: [scope.level, other.split(" ")[0]] } : {}),
      ...(index % 5 === 0 ? { context: `${other} decisions` } : {}),
      ...(index % 3 === 0 ? { key: `${subject.replaceAll(" ", "-")}-${index % 7}` } : {}),
    });
  }
  const queries = [];
  for (let index = 0; index < 60; index += 1) {
    const subject = pick(`q${index}:subject`, PARITY_SUBJECTS);
    const value = pick(`q${index}:value`, PARITY_VALUES);
    queries.push({ id: `pq-${String(index).padStart(2, "0")}`, query: index % 3 === 0 ? subject : `${subject} ${value}` });
  }
  return {
    schemaVersion: 1,
    kind: "memory-model-retrieval-parity",
    plan: "219.1",
    task: 2,
    rule: "retrievalSets.rules.parity: about 500 notes over three scopes, with keys, used by every store adapter. Generated by retrieval-bench.mjs buildParitySet(seed) and frozen; every adapter stores the same records and answers the same 60 queries through a three-scope recall (top 32, no floor).",
    seed,
    scopes: PARITY_SCOPES,
    notes,
    queries,
  };
}

async function parityAdapters(root) {
  const adapters = [
    { name: "sqlite", open: async () => createSqliteMemoryStores({ path: join(root, "parity.sqlite") }) },
    { name: "markdown", open: async () => createMarkdownMemoryStores({ root: join(root, "markdown") }) },
    { name: "in-memory", open: async () => ({ vectorStore: createMemoryVectorStore(), close: async () => {} }) },
  ];
  const url = process.env.PRISM_TEST_POSTGRES_URL;
  if (url) {
    adapters.push({
      name: "postgres",
      open: async () => {
        const { createPostgresMemoryStores } = await import("@arnilo/prism-memory-system/core/postgres");
        const { Pool } = await import("pg");
        const pool = new Pool({ connectionString: url, max: 4 });
        const schema = `prism_parity_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const stores = await createPostgresMemoryStores({ pool, schema, dimensions: 32 });
        return {
          vectorStore: stores.vectorStore,
          close: async () => {
            await stores.close?.();
            await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
            await pool.end();
          },
        };
      },
    });
  }
  return adapters;
}

/** T4 today: each adapter's ordered top 32 per query, compared with SQLite's (the reference adapter). */
async function benchParity(arms) {
  const set = readRepoJson(SET_FILES.parity);
  const root = await mkdtemp(join(tmpdir(), "prism-retrieval-parity-"));
  const out = {};
  try {
    for (const arm of arms) {
      const rankings = {};
      const byScope = new Map(PARITY_SCOPES.map((scope) => [scope.level, scope.resourceId]));
      await mkdir(join(root, arm), { recursive: true });
      for (const adapter of await parityAdapters(join(root, arm))) {
        const stores = await adapter.open();
        try {
          await stores.vectorStore.upsert(set.notes.map((note, index) => factRecord(note, index, byScope.get(note.scope), PARITY_TENANT)));
          const { fabric } = openFabric(stores.vectorStore, armFabricConfig(arm, "exchange"), {
            tenantId: PARITY_TENANT,
            bindings: PARITY_SCOPES,
          });
          rankings[adapter.name] = [];
          for (const query of set.queries) {
            const hits = (await fabric.recall(query.query, { kinds: MEMORY_NOTE_KINDS, topK: CANDIDATE_TOP_K, minSimilarity: 0 })).hits;
            rankings[adapter.name].push(hits.slice(0, CANDIDATE_TOP_K).map((hit) => hit.id));
          }
        } finally {
          await stores.close?.();
        }
      }
      const reference = rankings.sqlite;
      out[arm] = {
        queries: set.queries.length,
        reference: "sqlite",
        adapters: Object.fromEntries(
          Object.entries(rankings).map(([name, lists]) => [
            name,
            {
              identicalOrdered: lists.filter((list, index) => JSON.stringify(list) === JSON.stringify(reference[index])).length,
              identicalSet: lists.filter((list, index) => JSON.stringify([...list].sort()) === JSON.stringify([...reference[index]].sort()))
                .length,
              meanOverlap32: round4(
                lists.reduce(
                  (sum, list, index) =>
                    sum + list.filter((id) => reference[index].includes(id)).length / Math.max(1, reference[index].length),
                  0,
                ) / lists.length,
              ),
            },
          ]),
        ),
        postgres: process.env.PRISM_TEST_POSTGRES_URL ? "measured" : "not run: PRISM_TEST_POSTGRES_URL unset",
      };
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return out;
}

// --- T8 latency at scale -------------------------------------------------------------------------------------------

/** Recall tool p50/p95 over the parity queries on a SQLite store of `size` generated notes (one project scope). */
async function benchScale(arms, sizes) {
  const set = readRepoJson(SET_FILES.parity);
  const out = {};
  for (const size of sizes) {
    const root = await mkdtemp(join(tmpdir(), "prism-retrieval-scale-"));
    try {
      const stores = await createSqliteMemoryStores({ path: join(root, "scale.sqlite") });
      const resourceId = PARITY_SCOPES[0].resourceId;
      for (let start = 0; start < size; start += 1000) {
        const batch = [];
        for (let index = start; index < Math.min(size, start + 1000); index += 1) {
          const base = set.notes[index % set.notes.length];
          batch.push(
            factRecord(
              { ...base, id: `scale-${index}`, text: `${base.text} batch ${Math.floor(index / set.notes.length)}` },
              index,
              resourceId,
              PARITY_TENANT,
            ),
          );
        }
        await stores.vectorStore.upsert(batch);
      }
      for (const arm of arms) {
        const { tool } = openFabric(stores.vectorStore, armFabricConfig(arm, "exchange"), {
          tenantId: PARITY_TENANT,
          bindings: [PARITY_SCOPES[0]],
        });
        const times = [];
        for (const query of set.queries) {
          const runId = randomUUID();
          const started = performance.now();
          await tool.execute({ query: query.query }, { sessionId: SESSION, runId, toolCallId: runId });
          times.push(performance.now() - started);
        }
        (out[arm] ??= {})[size] = { queries: times.length, p50Ms: round4(quantile(times, 0.5)), p95Ms: round4(quantile(times, 0.95)) };
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return out;
}

// --- sets: build, verify -------------------------------------------------------------------------------------------

/** The abstention set: LoCoMo dev (adversarial unanswerable) and every lifecycle query (`owner` unanswerable). */
export async function buildAbstentionSet() {
  const questions = await locomoQuestions();
  const scenario = loadScenario();
  const items = [
    ...questions
      .map((question) => ({ id: question.id, source: "locomo", stratum: question.ability, answerable: question.ability !== "adversarial" }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    ...scenario.seeds.flatMap((seed) =>
      lifecycleQueries(seed, scenario).map((query) => ({
        id: query.id,
        source: "lifecycle",
        stratum: query.ability,
        answerable: query.answerable,
      })),
    ),
  ];
  return {
    schemaVersion: 1,
    kind: "memory-model-retrieval-abstention",
    plan: "219.1",
    task: 2,
    rule: "retrievalSets.rules.abstention: answerable and unanswerable development items. LoCoMo dev (robustness-locomo.json): the adversarial stratum is unanswerable, the other four strata answerable. The multi-session lifecycle (full-r snapshots): every key a session recalls, with `owner` (never supplied) unanswerable. Ids only; the questions stay in the pinned dataset and the fixture.",
    items,
  };
}

function loadAbstention() {
  const set = readRepoJson(SET_FILES.abstention);
  return { ...set, ids: new Set(set.items.map((item) => item.id)) };
}

/** Every set file and the snapshot manifest, hashed; throws if the paraphrase text or rule check fails. */
export async function verifySets({ env = process.env } = {}) {
  const hashes = Object.fromEntries(RETRIEVAL_SETS.map((name) => [name, fileSha256(SET_FILES[name])]));
  const rewrites = loadParaphrases(env);
  const questions = new Map((await locomoQuestions()).map((question) => [question.id, question]));
  const violations = paraphraseViolations(rewrites, questions);
  if (violations.length) throw new Error(`RetrievalBench: ${violations.length} paraphrase rewrites break the rule`);
  if (JSON.stringify(readRepoJson(SET_FILES.parity)) !== JSON.stringify(buildParitySet(readRepoJson(SET_FILES.parity).seed)))
    throw new Error("RetrievalBench: the parity set is not what its seed generates");
  if (JSON.stringify(readRepoJson(SET_FILES.abstention)) !== JSON.stringify(await buildAbstentionSet()))
    throw new Error("RetrievalBench: the abstention set is not what its rule selects");
  return { hashes, snapshots: fileSha256(SNAPSHOT_MANIFEST), paraphrases: rewrites.length };
}

// --- the run -------------------------------------------------------------------------------------------------------

/** The source revision the run measures: `PRISM_MEMORY_BENCH_SOURCE`, which must be a clean commit. */
/** The product paths a retrieval reading depends on; the working tree must match the pinned revision on them. */
export const PRODUCT_PATHS = Object.freeze(["packages/memory", "packages/knowledge", "src"]);

/**
 * The source revision the run measures: `PRISM_MEMORY_BENCH_SOURCE`, a commit whose product paths are byte-equal to the
 * working tree, so the bench harness itself may be newer than the product it measures.
 */
export function sourceRevision(env = process.env) {
  const revision = env.PRISM_MEMORY_BENCH_SOURCE;
  if (!revision || !/^[0-9a-f]{40}$/.test(revision)) throw new Error("RetrievalBench: set PRISM_MEMORY_BENCH_SOURCE to a 40-hex commit");
  const git = (args) => spawnSync("git", args, { cwd: REPO.pathname, encoding: "utf8" });
  if (git(["cat-file", "-e", `${revision}^{commit}`]).status !== 0) throw new Error(`RetrievalBench: ${revision} is not a commit`);
  const diff = git(["diff", "--quiet", revision, "--", ...PRODUCT_PATHS]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--", ...PRODUCT_PATHS]).stdout.trim();
  if (diff.status !== 0 || untracked) throw new Error(`RetrievalBench: the product paths differ from ${revision}`);
  return revision;
}

export async function runRetrievalBench(options = {}, env = process.env) {
  if (options.partition !== "dev") throw new Error("RetrievalBench: the bench reads development partitions only (--partition dev)");
  const arms = options.arms ?? [...BENCH_ARMS];
  const revision = sourceRevision(env);
  const started = Date.now();
  const sets = await verifySets({ env });
  const manifest = readRepoJson(SNAPSHOT_MANIFEST);
  const abstention = loadAbstention();
  const paraphrases = loadParaphrases(env);
  const configs = Object.fromEntries(
    arms.map((arm) => [
      arm,
      {
        exchange: armConfigHash(armFabricConfig(arm, "exchange")),
        exchangeRecall: armRecallConfigHash(armFabricConfig(arm, "exchange")),
        lifecycle: armConfigHash(armFabricConfig(arm, "lifecycle")),
        lifecycleRecall: armRecallConfigHash(armFabricConfig(arm, "lifecycle")),
      },
    ]),
  );
  const locomo = await benchLocomo(arms, { paraphrases, abstention });
  const compact = await benchCompactBench(arms);
  const lifecycle = await benchLifecycleSnapshots(arms, manifest, abstention);
  const locomoSnapshots = await benchLocomoSnapshots(arms, manifest);
  const nonEnglish = await benchNonEnglish(arms);
  const parity = await benchParity(arms);
  const scale = options.scale === false ? null : await benchScale(arms, SCALE_SIZES);
  const perArm = Object.fromEntries(
    arms.map((arm) => {
      const para = locomo[arm].paraphrase;
      const abstentionRows = [...locomo[arm].abstention, ...lifecycle[arm].abstention];
      return [
        arm,
        {
          configHash: configs[arm],
          T1T2: {
            "exchange-ingest": {
              locomo: summarizeBlock(locomo[arm].rows),
              "compact-bench-retention": summarizeBlock(compact[arm]),
            },
            "full-r-snapshots": {
              lifecycle: summarizeBlock(lifecycle[arm].rows, { byRoute: true }),
              locomo: summarizeBlock(locomoSnapshots[arm], { byRoute: true }),
            },
          },
          T5: {
            paraphraseHit5: round4(para.filter((row) => row.paraphrase.hit5).length / Math.max(1, para.length)),
            originalHit5: round4(para.filter((row) => row.original.hit5).length / Math.max(1, para.length)),
            paraphrase: summarizeBlock(para.map((row) => ({ ...row.paraphrase, ability: row.ability }))),
            nonEnglishHit5: round4(nonEnglish[arm].filter((row) => row.hit5).length / Math.max(1, nonEnglish[arm].length)),
            nonEnglish: summarizeBlock(nonEnglish[arm]),
          },
          T6: {
            rule: "the tool's abstention: a `none` outcome shows nothing (plan 219.1 Task 8: best lexical confidence below the fitted `partial` threshold; before it, top confidence < 0.34); confidence = the highest candidate confidence",
            pooled: abstentionSummary(abstentionRows),
            locomo: abstentionSummary(locomo[arm].abstention),
            lifecycle: abstentionSummary(lifecycle[arm].abstention),
          },
          T4: parity[arm],
          T8: { recall: scale?.[arm] ?? null },
          rows: {
            locomo: locomo[arm].rows.map((row) => evidenceRow(row.id, { ability: row.ability }, row)),
            lifecycle: lifecycle[arm].rows.map((row) => evidenceRow(row.id, { ability: row.ability, route: row.route }, row)),
            locomoSnapshots: locomoSnapshots[arm].map((row) => evidenceRow(row.id, { ability: row.ability, route: row.route }, row)),
            paraphrase: para.map((row) => evidenceRow(row.id, { ability: row.ability }, row.paraphrase)),
            nonEnglish: nonEnglish[arm].map((row) => evidenceRow(row.id, { ability: row.ability }, row)),
            abstention: abstentionRows.map((row) => ({
              id: row.id,
              answerable: row.answerable,
              confidence: round4(row.confidence),
              abstained: row.abstained,
            })),
          },
        },
      ];
    }),
  );
  return {
    schemaVersion: 1,
    kind: "memory-model-retrieval-bench",
    protocol: RETRIEVAL_BENCH_PROTOCOL,
    plan: "219.1",
    task: options.task ?? 2,
    partition: "dev",
    sourceRevision: revision,
    datasets: {
      locomo: DATASETS.locomo?.sha256 ?? null,
      locomoDraw: fileSha256("scripts/memory-bench/robustness-locomo.json"),
      compactBenchDraw: fileSha256("scripts/memory-bench/work-outcome-compact-bench.json"),
    },
    sets: { ...sets.hashes, "full-r-snapshots": sets.snapshots },
    definitions: {
      query: "the question (LoCoMo), the lifecycle's own recall query (the key), or the atom's literal value (Compact-Bench)",
      candidateRecall32: `T2: any gold unit among the first ${CANDIDATE_TOP_K} recall candidates (kinds all, no floor), the window the tool fetches`,
      shownCoverage: "T1: gold units the memory.recall tool shows (default budget 1,200 tokens) over gold units, averaged",
      allRequired: "T1: every gold unit shown",
      hit5: `T5: any gold unit among the first ${HIT_K} shown notes`,
      gold: "LoCoMo: rounds holding the annotated evidence messages. Compact-Bench: chunks holding the atom's value. Lifecycle: the project, agent or user notes holding the key's final value. A Rehearsal note covers the rounds rehearsal-rounds.json names (replay.mjs's grading).",
      missStages: "ceiling.mjs retrievalStage over rows that are not all-required: neverCandidate, candidateNotShown, shownToModel",
      noGold: "rows with no gold unit (unanswerable items, or a value no stored note holds): counted, never scored",
      armsOffline:
        "P and full-r recall with one configuration on every store source (configHash.*Recall is equal for both arms): on the QA replay full-r adds only exchange step traces, and on the lifecycle full-r (the package defaults) differs from P (the conversational preset) only in passive injection and the exchange archive. This bench runs the recall tool and the recall it wraps, so on one store the two arms are one reading. full-r differs from P by the notes Rehearsal writes, which only the full-r snapshots hold; no P store was kept, so the snapshot blocks are a full-r reading under each arm's recall configuration.",
    },
    perArm,
    durationSeconds: Math.round((Date.now() - started) / 1000),
  };
}

// --- the dense leg's offline screen (plan 219.3 Task 2) --------------------------------------------------------------

/** The arms the screen accepts: `RT` (the comparator, always run) and the diagnostic `dense-only`. */
export const DENSE_SCREEN_ARMS = Object.freeze(["RT", "dense-only"]);
/** The sets the screen reads, and which are the original-question (D2) sets the fit split divides. */
export const DENSE_D2_SETS = Object.freeze(["locomo", "compact-bench", "lifecycle"]);

/** Every note a store holds under the bound scopes, as the screen ranks it (paged, all statuses the list returns). */
async function scopeNotes(vectorStore, tenantId, bindings) {
  const notes = [];
  for (const { resourceId } of bindings) {
    let cursor;
    do {
      const page = await vectorStore.listByThread({ tenantId, resourceId, threadId: "default", cursor, limit: 500 });
      for (const record of page.records) notes.push(screenNote(record, resourceId));
      cursor = page.nextCursor;
    } while (cursor);
  }
  return notes;
}

/**
 * One store's queries for the screen: RT's lexical window (with relevance), RT's tool reading, and (on D2 sets) the
 * tool's reading under each lexical candidate cap. `queries` are `{ set, id, ability, query, gold }`.
 */
async function screenStore({ vectorStore, source, tenantId, bindings, queries, caps, roundsOf = (id) => [id] }) {
  const config = rtArmConfig("RT", source);
  const { fabric, tool } = openFabric(vectorStore, config, { tenantId, bindings });
  const cappedFabrics = (caps ?? [])
    .map((cap) => ({ cap, counter: { capped: 0, maxMatched: 0 } }))
    .map(({ cap, counter }) => ({
      cap,
      counter,
      ...openFabric(cappedVectorStore(vectorStore, cap, counter), config, { tenantId, bindings }),
    }));
  const notes = await scopeNotes(vectorStore, tenantId, bindings);
  const rows = [];
  for (const query of queries) {
    const recalled = await fabric.recall(query.query, { kinds: MEMORY_NOTE_KINDS, topK: SCREEN_RULES.lexicalWindow, minSimilarity: 0 });
    const relevance = new Map((recalled.explain ?? []).map((entry) => [entry.id, entry.relevance ?? 0]));
    const lexical = recalled.hits.map((hit) => ({ id: hit.id, relevance: relevance.get(hit.id) ?? 0 }));
    const reading = await measureQuery({ fabric, tool, query: query.query, gold: query.gold, roundsOf });
    const capReadings = {};
    if (query.d2)
      for (const one of cappedFabrics) {
        const capped = await measureQuery({ fabric: one.fabric, tool: one.tool, query: query.query, gold: query.gold, roundsOf });
        capReadings[one.cap] = { candidateHit: capped.candidateHit, allRequired: capped.allRequired };
      }
    const { hit5, candidateHit, allRequired, shownCoverage, gold } = reading;
    rows.push({ ...query, lexical, tool: { hit5, candidateHit, allRequired, shownCoverage, gold }, caps: capReadings });
  }
  return {
    notes,
    rows,
    roundsOf,
    capCounters: Object.fromEntries(cappedFabrics.map((one) => [one.cap, one.counter])),
  };
}

/** The stores the screen reads, one at a time: LoCoMo dev (originals and paraphrases), Compact-Bench, lifecycle, non-English. */
async function* screenStores({ paraphrases }) {
  const caps = SCREEN_RULES.lexicalCaps;
  const projectBinding = [{ level: "project", resourceId: BENCH_SCOPE.resourceId }];
  // LoCoMo exchange ingest: the original question (D2, split) and its rewrite (paraphrase, read).
  const questions = await locomoQuestions();
  const byConversation = new Map();
  for (const question of questions)
    (byConversation.get(question.conversationId) ?? byConversation.set(question.conversationId, []).get(question.conversationId)).push(
      question,
    );
  const rewriteOf = new Map(paraphrases.map((row) => [row.id, row.query]));
  for (const [, members] of [...byConversation].sort(([a], [b]) => a.localeCompare(b))) {
    const root = await mkdtemp(join(tmpdir(), "prism-dense-screen-"));
    try {
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      await ingestHaystackRounds(locomoGold(members[0]).rounds, stores, null);
      const queries = members.flatMap((question) => {
        const { gold } = locomoGold(question);
        const base = { ability: question.ability, gold };
        const rows = [{ ...base, set: "locomo", id: question.id, query: question.question, d2: true }];
        if (rewriteOf.has(question.id)) rows.push({ ...base, set: "paraphrase", id: question.id, query: rewriteOf.get(question.id) });
        return rows;
      });
      yield await screenStore({
        vectorStore: stores.vectorStore,
        source: "exchange",
        tenantId: BENCH_SCOPE.tenantId,
        bindings: projectBinding,
        queries,
        caps,
      });
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  // Compact-Bench retention atoms (D2, split).
  const draw = readRepoJson("scripts/memory-bench/work-outcome-compact-bench.json");
  if (!existsSync(join(COMPACT_BENCH_DATA, "e2", "sessions.jsonl")))
    throw new Error(`DenseScreen: the pinned Compact-Bench mirror is not cached at ${COMPACT_BENCH_DATA}`);
  const histories = loadDrawnHistories({ track: "retention", draw, dataDir: COMPACT_BENCH_DATA });
  const atomsById = new Map();
  for (const line of readFileSync(join(COMPACT_BENCH_DATA, "e2", "sessions.jsonl"), "utf8").split("\n")) {
    if (!line.trim()) continue;
    const sample = JSON.parse(line);
    if (histories.some((row) => row.id === sample.sample_id)) atomsById.set(sample.sample_id, sample.atoms);
  }
  for (const { id, H } of histories) {
    const root = await mkdtemp(join(tmpdir(), "prism-dense-screen-cb-"));
    try {
      const rounds = compactBenchRounds(H);
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      await ingestHaystackRounds(rounds, stores, null);
      const queries = (atomsById.get(id) ?? []).map((atom, index) => {
        const value = String(atom.value ?? "");
        const gold = new Set(rounds.filter((round) => value && round.text.includes(value)).map((round) => round.id));
        return { set: "compact-bench", id: `${id}#${index}`, ability: atom.kind, query: value, gold, d2: true };
      });
      yield await screenStore({
        vectorStore: stores.vectorStore,
        source: "exchange",
        tenantId: BENCH_SCOPE.tenantId,
        bindings: projectBinding,
        queries,
        caps,
      });
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  // Lifecycle snapshots (D2, split): one store per seed; a fabric per project.
  const scenario = loadScenario();
  const manifest = readRepoJson(SNAPSHOT_MANIFEST);
  for (const entry of manifest.lifecycle) {
    const root = await openSnapshotCopy(entry);
    try {
      const stores = await createSqliteMemoryStores({ path: join(root, "notes.sqlite") });
      const tenantId = `persona-${entry.seed}`;
      const queries = lifecycleQueries(entry.seed, scenario);
      for (const project of [...new Set(queries.map((query) => query.project))].sort()) {
        const bindings = [
          { level: "project", resourceId: `projects/${projectId(project)}` },
          { level: "agent", resourceId: "agent" },
          { level: "user", resourceId: "user" },
        ];
        const notes = await scopeNotes(stores.vectorStore, tenantId, bindings);
        const rows = queries
          .filter((query) => query.project === project)
          .map((query) => ({
            set: "lifecycle",
            id: query.id,
            ability: query.ability,
            query: query.key,
            gold: new Set(query.truth === undefined ? [] : notes.filter((note) => note.text.includes(query.truth)).map((note) => note.id)),
            d2: true,
          }));
        yield await screenStore({ vectorStore: stores.vectorStore, source: "lifecycle", tenantId, bindings, queries: rows, caps });
      }
      await stores.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  // Non-English (read; D3 is read on the multilingual embedder).
  const set = readRepoJson(SET_FILES["non-english"]);
  const langOf = new Map(set.notes.map((note) => [note.id, note.lang]));
  const vectorStore = createMemoryVectorStore();
  await vectorStore.upsert(set.notes.map((note, index) => factRecord(note, index, BENCH_SCOPE.resourceId, BENCH_SCOPE.tenantId)));
  const queries = set.queries.map((query) => ({
    set: "non-english",
    id: query.id,
    ability: query.lang,
    query: query.query,
    gold: new Set(query.gold),
    crossLanguage: query.gold.some((id) => langOf.get(id) !== query.lang),
  }));
  yield await screenStore({
    vectorStore,
    source: "exchange",
    tenantId: BENCH_SCOPE.tenantId,
    bindings: projectBinding,
    queries,
    caps: null,
  });
}

/**
 * The offline screen (plan 219.3 Task 2; memory-model-criteria.json `denseLeg.screen`). RT's lexical window and an
 * exact dense window per pinned embedder, fused at harness level; the similarity map and the convex weight are fitted
 * on the fit split; the registered rule reads the paraphrase set and the D2 read split. With a warm cache it makes no
 * network call. `embedderFor(name)` loads an embedder (tests pass a fake).
 */
export async function runDenseScreen(options = {}, env = process.env) {
  if (options.partition !== "dev") throw new Error("DenseScreen: the screen reads development partitions only (--partition dev)");
  const arms = options.arms ?? [...DENSE_SCREEN_ARMS];
  for (const arm of arms) if (!DENSE_SCREEN_ARMS.includes(arm)) throw new Error(`DenseScreen: unknown arm ${arm}`);
  const names = options.embedders ?? [...EMBEDDER_NAMES];
  const revision = options.revision ?? sourceRevision(env);
  const started = Date.now();
  const sets = options.sets ?? (await verifySets({ env }));
  const paraphrases = options.paraphrases ?? loadParaphrases(env);
  const embedderFor = options.embedderFor ?? ((name) => loadEmbedder(name, { env }));
  const storeSource = options.stores ?? screenStores;
  const embedders = [];
  for (const name of names) embedders.push(await embedderFor(name));
  const timing = Object.fromEntries(embedders.map((e) => [e.name, { notes: 0, noteMs: 0, queries: 0, queryMs: 0, scanMs: [] }]));
  const rows = [];
  const capTotals = Object.fromEntries(SCREEN_RULES.lexicalCaps.map((cap) => [cap, { storesCapped: 0, maxMatched: 0 }]));
  for await (const store of storeSource({ paraphrases })) {
    const notesById = new Map(store.notes.map((note) => [note.id, note]));
    for (const [cap, counter] of Object.entries(store.capCounters ?? {})) {
      capTotals[cap].storesCapped += counter.capped > 0 ? 1 : 0;
      capTotals[cap].maxMatched = Math.max(capTotals[cap].maxMatched, counter.maxMatched);
    }
    const dense = new Map(store.rows.map((_row, index) => [index, {}]));
    for (const embedder of embedders) {
      const t = timing[embedder.name];
      let at = performance.now();
      const vectors = await embedder.embed(store.notes.map((note) => note.text));
      t.noteMs += performance.now() - at;
      t.notes += store.notes.length;
      at = performance.now();
      const queryVectors = await embedder.embed(store.rows.map((row) => row.query));
      t.queryMs += performance.now() - at;
      t.queries += store.rows.length;
      store.rows.forEach((_row, index) => {
        const scan = performance.now();
        dense.get(index)[embedder.name] = denseWindow(queryVectors[index], store.notes, vectors, SCREEN_RULES.denseWindow, cosine);
        t.scanMs.push(performance.now() - scan);
      });
    }
    for (const [index, row] of store.rows.entries())
      rows.push({
        ...row,
        split: row.d2 ? splitOf(`${row.set}:${row.id}`) : "read",
        dense: dense.get(index),
        notesById,
        roundsOf: store.roundsOf,
      });
  }
  for (const embedder of embedders) embedder.close?.();

  // Fit (D7): per embedder, the similarity map and the convex weight on the fit split only.
  const fitRows = rows.filter((row) => row.split === "fit");
  const rank = (row, fusion, name, map, alpha) =>
    fusion === "RT"
      ? row.lexical.map((hit) => hit.id)
      : fuseRanking({ lexical: row.lexical, dense: row.dense[name] ?? [], map, fusion, alpha });
  const measure = (row, ranked) => rankingRow({ ranked, gold: row.gold, notesById: row.notesById, roundsOf: row.roundsOf });
  const fits = {};
  for (const embedder of embedders) {
    const map = fitSimilarityMap(fitRows.flatMap((row) => (row.dense[embedder.name] ?? []).map((hit) => hit.cosine)));
    const rowsByAlpha = new Map(
      SCREEN_RULES.convexGrid.map((alpha) => [alpha, fitRows.map((row) => measure(row, rank(row, "convex", embedder.name, map, alpha)))]),
    );
    fits[embedder.name] = { map, ...fitConvexAlpha(rowsByAlpha), fitRows: fitRows.length };
  }

  // Read: every arm, ranking-level, the same way for RT and the fused arms.
  const setsOf = ["locomo", "paraphrase", "compact-bench", "lifecycle", "non-english"];
  const armRows = { RT: rows.map((row) => measure(row, rank(row, "RT"))) };
  const fusionArms = [];
  for (const embedder of embedders) {
    const { map, alpha } = fits[embedder.name];
    for (const fusion of [...FUSIONS, ...(arms.includes("dense-only") ? ["dense-only"] : [])]) {
      const arm = `${fusion === "dense-only" ? "dense-only" : `RT+dense:${fusion}`}@${embedder.name}`;
      armRows[arm] = rows.map((row) => measure(row, rank(row, fusion, embedder.name, map, alpha)));
      fusionArms.push({ arm, fusion, embedder: embedder.name });
    }
  }
  const indexesOf = (pick) => rows.map((row, index) => (pick(row) ? index : -1)).filter((index) => index >= 0);
  const block = (arm, pick) => pointsOf(indexesOf(pick).map((index) => armRows[arm][index]));
  const perArm = Object.fromEntries(
    Object.keys(armRows).map((arm) => [
      arm,
      Object.fromEntries(
        setsOf.map((set) => [
          set,
          {
            all: block(arm, (row) => row.set === set),
            ...(DENSE_D2_SETS.includes(set) ? { read: block(arm, (row) => row.set === set && row.split === "read") } : {}),
          },
        ]),
      ),
    ]),
  );
  const paraphraseIndexes = indexesOf((row) => row.set === "paraphrase");
  const cells = fusionArms
    .filter(({ fusion }) => fusion !== "dense-only")
    .map(({ arm, fusion, embedder }) => ({
      arm,
      embedder,
      fusion: fusion === "convex" ? `convex(${fits[embedder].alpha})` : fusion,
      paraphrase: discordance(
        paraphraseIndexes.map((index) => armRows[arm][index]),
        paraphraseIndexes.map((index) => armRows.RT[index]),
      ),
      d2Read: Object.fromEntries(DENSE_D2_SETS.map((set) => [set, deltaPoints(perArm[arm][set].read, perArm.RT[set].read)])),
    }));
  const verdict = screenVerdict(cells);
  const crossIndexes = indexesOf((row) => row.set === "non-english" && row.crossLanguage);
  const lexicalCap = Object.fromEntries(
    SCREEN_RULES.lexicalCaps.map((cap) => {
      const changed = rows.filter(
        (row) =>
          row.d2 &&
          row.caps[cap] &&
          (row.caps[cap].candidateHit !== row.tool.candidateHit || row.caps[cap].allRequired !== row.tool.allRequired),
      );
      return [
        cap,
        {
          ...capTotals[cap],
          rowsChanged: changed.length,
          candidateRecallLost: changed.filter((row) => row.tool.candidateHit && !row.caps[cap].candidateHit).length,
          allRequiredLost: changed.filter((row) => row.tool.allRequired && !row.caps[cap].allRequired).length,
          bySet: Object.fromEntries(DENSE_D2_SETS.map((set) => [set, changed.filter((row) => row.set === set).length])),
        },
      ];
    }),
  );
  const toolBlock = (set) => pointsOf(rows.filter((row) => row.set === set).map((row) => row.tool));
  return {
    schemaVersion: 1,
    kind: "memory-model-dense-screen",
    protocol: "dense-screen-v1",
    plan: "219.3",
    task: 2,
    partition: "dev",
    sourceRevision: revision,
    ...(options.pin === false ? {} : memoryModelManifestPin()),
    sets: { ...sets.hashes, "full-r-snapshots": sets.snapshots },
    rule: "memory-model-criteria.json denseLeg.screen",
    screenRules: SCREEN_RULES,
    embedders: Object.fromEntries(embedders.map((e) => [e.name, e.identity])),
    fits,
    verdict,
    cells: cells.map(({ arm, embedder, fusion, paraphrase, d2Read }) => ({ arm, embedder, fusion, paraphrase, d2Read })),
    perArm,
    rtTool: Object.fromEntries(setsOf.map((set) => [set, toolBlock(set)])),
    d3: Object.fromEntries(
      Object.keys(armRows).map((arm) => [
        arm,
        {
          nonEnglishHit5: block(arm, (row) => row.set === "non-english").hit5,
          crossLanguage: { n: crossIndexes.length, hit5: pointsOf(crossIndexes.map((index) => armRows[arm][index])).hit5 },
        },
      ]),
    ),
    lexicalCap,
    timing: Object.fromEntries(
      Object.entries(timing).map(([name, t]) => [
        name,
        {
          notes: t.notes,
          embedMsPerNote: round4(t.noteMs / Math.max(1, t.notes)),
          queries: t.queries,
          embedMsPerQuery: round4(t.queryMs / Math.max(1, t.queries)),
          denseScanMsP50: round4(quantile(t.scanMs, 0.5)),
          denseScanMsP95: round4(quantile(t.scanMs, 0.95)),
          vectorCache: embedders.find((e) => e.name === name)?.stats?.() ?? null,
        },
      ]),
    ),
    counts: Object.fromEntries(
      setsOf.map((set) => [
        set,
        { rows: rows.filter((row) => row.set === set).length, fit: rows.filter((row) => row.set === set && row.split === "fit").length },
      ]),
    ),
    rows: rows.map((row, index) => ({
      set: row.set,
      id: row.id,
      ability: row.ability,
      split: row.split,
      gold: row.gold.size,
      ...Object.fromEntries(
        Object.keys(armRows).map((arm) => [
          arm,
          { hit5: armRows[arm][index].hit5, candidateHit: armRows[arm][index].candidateHit, allRequired: armRows[arm][index].allRequired },
        ]),
      ),
    })),
    durationSeconds: Math.round((Date.now() - started) / 1000),
  };
}

// --- CLI -----------------------------------------------------------------------------------------------------------

async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, path);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      partition: { type: "string" },
      arm: { type: "string" },
      output: { type: "string" },
      "no-scale": { type: "boolean" },
      "verify-sets": { type: "boolean" },
      "fit-thresholds": { type: "boolean" },
      "build-sets": { type: "boolean" },
      embedder: { type: "string" },
    },
  });
  if (values.embedder) {
    // Plan 219.3 Task 2: the dense leg's offline screen; with a warm cache it makes no network call.
    const arms = (values.arm ?? DENSE_SCREEN_ARMS.join(",")).split(",").map((arm) => arm.trim());
    const embedders = values.embedder.split(",").map((name) => name.trim());
    const report = await withNoNetwork(() => runDenseScreen({ partition: values.partition, arms, embedders }));
    if (values.output) await writeAtomic(values.output, report);
    else console.log(JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ verdict: report.verdict, fits: report.fits }, null, 2));
    console.log(`dense screen: ${report.durationSeconds}s${values.output ? `; ${values.output}` : ""}`);
  } else if (values["fit-thresholds"]) {
    const record = await runThresholdFit();
    if (values.output) await writeAtomic(values.output, record);
    console.log(JSON.stringify({ fit: record.fit, archivedRows: record.archivedRows, summary: record.summary }, null, 2));
  } else if (values["build-sets"]) {
    // Freezing: parity and abstention are generated; the paraphrase index hashes the cached rewrites.
    await writeAtomic(repoPath(SET_FILES.parity).pathname, buildParitySet());
    await writeAtomic(repoPath(SET_FILES.abstention).pathname, await buildAbstentionSet());
    const text = readFileSync(paraphraseTextPath());
    const rows = JSON.parse(text.toString("utf8"));
    await writeAtomic(repoPath(SET_FILES.paraphrase).pathname, {
      schemaVersion: 1,
      kind: "memory-model-retrieval-paraphrase",
      plan: "219.1",
      task: 2,
      rule: "retrievalSets.rules.paraphrase: LoCoMo dev questions with fine gold (the four answerable strata, 48). Named entities (people, places, titles, dates) kept; every other content term replaced, so no analyzed non-entity term is shared with the gold rounds (paraphraseViolations). Written once by the assistant on 2026-12-03; the text keeps dataset entities, so it stays in the gitignored bench cache (<cache>/219.1/retrieval/paraphrase.json) and this index pins it.",
      textPath: "<PRISM_BENCH_CACHE or .cache/memory-bench>/219.1/retrieval/paraphrase.json",
      textSha256: sha256(text),
      items: rows.map((row) => ({ id: row.id, sha256: sha256(row.query), entities: row.entities.length })),
    });
    console.log("sets written");
  } else if (values["verify-sets"]) {
    console.log(JSON.stringify(await verifySets(), null, 2));
  } else {
    const arms = (values.arm ?? BENCH_ARMS.join(",")).split(",").map((arm) => arm.trim());
    const report = await runRetrievalBench({ partition: values.partition, arms, scale: !values["no-scale"] });
    if (values.output) await writeAtomic(values.output, report);
    else console.log(JSON.stringify(report, null, 2));
    console.log(`retrieval bench: ${report.durationSeconds}s${values.output ? `; ${values.output}` : ""}`);
  }
}
