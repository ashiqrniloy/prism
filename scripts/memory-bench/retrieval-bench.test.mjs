import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { BENCH_SCOPE } from "./bench-scope.mjs";
import {
  abstentionSummary,
  armFabricConfig,
  armRecallConfigHash,
  buildParitySet,
  compactBenchRounds,
  factRecord,
  fileSha256,
  fitFromRows,
  measureQuery,
  openFabric,
  paraphraseTextPath,
  paraphraseViolations,
  RETRIEVAL_SETS,
  SET_FILES,
  SNAPSHOT_MANIFEST,
  summarizeBlock,
} from "./retrieval-bench.mjs";
import { DEFAULT_CONFIDENCE_ANSWER, DEFAULT_CONFIDENCE_PARTIAL } from "../../packages/memory/system/src/ltm/retrieval/confidence.ts";
import { assertMemoryModelFixture, MEMORY_MODEL_CRITERIA } from "./robustness.mjs";

const REPO = new URL("../../", import.meta.url);
const repoJson = (path) => JSON.parse(readFileSync(new URL(path, REPO), "utf8"));
const BASELINE = "docs/_evidence/memory-bench/219.1/baseline.json";

async function smallFabric(notes) {
  const vectorStore = createMemoryVectorStore();
  await vectorStore.upsert(notes.map((note, index) => factRecord(note, index, BENCH_SCOPE.resourceId, BENCH_SCOPE.tenantId)));
  return openFabric(vectorStore, armFabricConfig("P", "exchange"), {
    tenantId: BENCH_SCOPE.tenantId,
    bindings: [{ level: "project", resourceId: BENCH_SCOPE.resourceId }],
  });
}

test("retrieval_bench_reports_candidate_shown_and_all_required_coverage_per_ability", async () => {
  const { fabric, tool } = await smallFabric([
    { id: "a", text: "The retry budget is three attempts before the alert fires." },
    { id: "b", text: "The retry queue flushes before every attempt." },
    { id: "c", text: "Database backups run nightly in the frankfurt region." },
    { id: "d", text: "Lunch is at noon on fridays." },
  ]);
  const rows = [];
  // Both gold notes match: shown and all-required.
  rows.push({ ...(await measureQuery({ fabric, tool, query: "retry budget attempts", gold: new Set(["a", "b"]) })), ability: "multi" });
  // The gold note shares no term with the query: never a candidate.
  rows.push({ ...(await measureQuery({ fabric, tool, query: "retry budget", gold: new Set(["d"]) })), ability: "single" });
  // Unanswerable: no gold, counted and never scored.
  rows.push({ ...(await measureQuery({ fabric, tool, query: "release owner name", gold: new Set() })), ability: "single" });
  const [both, missed, none] = rows;
  assert.equal(both.candidateHit, true);
  assert.equal(both.allRequired, true);
  assert.equal(both.shownCoverage, 1);
  assert.equal(both.stage, null);
  assert.equal(missed.candidateHit, false);
  assert.equal(missed.allRequired, false);
  assert.equal(missed.stage, "neverCandidate");
  assert.equal(none.gold, 0);
  assert.ok(Number.isFinite(both.ms) && Number.isFinite(both.confidence));
  const block = summarizeBlock(rows);
  assert.deepEqual(Object.keys(block.byAbility), ["multi", "single"]);
  assert.equal(block.pooled.n, 2);
  assert.equal(block.pooled.noGold, 1);
  assert.equal(block.pooled.candidateRecall32, 0.5);
  assert.equal(block.pooled.allRequired, 0.5);
  assert.deepEqual(block.pooled.missStages, { neverCandidate: 1 });
  assert.equal(block.byAbility.multi.allRequired, 1);
  for (const key of ["candidateRecall32", "shownCoverage", "allRequired", "hit5", "latencyMs"])
    assert.ok(key in block.byAbility.single, key);
  // T6 separates answerable from unanswerable by confidence.
  const t6 = abstentionSummary([
    { answerable: true, confidence: 0.9, abstained: false },
    { answerable: true, confidence: 0.2, abstained: true },
    { answerable: false, confidence: 0.1, abstained: true },
  ]);
  assert.deepEqual([t6.auroc, t6.falseAbstentions, t6.correctAbstentions], [1, 1, 1]);
  // P and full-r recall with one configuration on every store source, so one store gives one reading.
  for (const source of ["exchange", "lifecycle"])
    assert.equal(armRecallConfigHash(armFabricConfig("P", source)), armRecallConfigHash(armFabricConfig("full-r", source)), source);
});

test("compact_bench_rounds_follow_the_exchange_archive_split", () => {
  const long = "x".repeat(40_000);
  const rounds = compactBenchRounds([
    { role: "system", content: "system prompt" },
    { role: "user", content: "fix src/app.ts" },
    { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { path: "src/app.ts" } }] },
    { role: "tool", content: [{ type: "tool_result", content: long }] },
    { role: "user", content: "thanks" },
  ]);
  assert.ok(rounds.every((round) => !round.text.includes("system prompt")));
  assert.ok(rounds.every((round) => round.messages.reduce((sum, message) => sum + message.text.length, 0) <= 16_384));
  assert.ok(rounds[0].text.includes("src/app.ts"));
  assert.ok(rounds.at(-1).text.startsWith("user: thanks"));
  // The tool result is kept whole across its parts: nothing past upstream's 500-character view is lost.
  assert.equal(
    rounds
      .flatMap((round) => round.messages)
      .filter((message) => message.role === "tool")
      .reduce((sum, m) => sum + m.text.length, 0),
    long.length + "[tool_result: ]".length,
  );
});

test("paraphrase_set_shares_no_non_entity_term_with_gold", async () => {
  // A synthetic dev question: the rule check fails a rewrite that keeps a gold term, and passes one that does not.
  const question = {
    id: "conv-x:1",
    question: "When did Melanie paint the sunrise?",
    evidence: ["d1"],
    date: "2023-05-08T00:00:00.000Z",
    sessions: [
      {
        id: "session_1",
        date: "2023-05-08T00:00:00.000Z",
        messages: [
          { id: "d1", role: "user", text: "Melanie: I painted a sunrise over the lake last week." },
          { id: "d2", role: "assistant", text: "Caroline: That sounds lovely." },
        ],
      },
    ],
  };
  const byId = new Map([[question.id, question]]);
  assert.deepEqual(
    paraphraseViolations([{ id: question.id, entities: ["Melanie"], query: "At what point did Melanie depict dawn?" }], byId),
    [],
  );
  const leak = paraphraseViolations([{ id: question.id, entities: ["Melanie"], query: "When did Melanie paint dawn?" }], byId);
  assert.equal(leak.length, 1);
  assert.ok(leak[0].sharedTerms > 0);
  const invented = paraphraseViolations([{ id: question.id, entities: ["Lisbon"], query: "Did Lisbon depict dawn?" }], byId);
  assert.equal(invented[0].inventedEntities, 1);
  // The frozen rewrites, when the bench cache holds them: every one passes the rule against the pinned dataset.
  if (existsSync(paraphraseTextPath())) {
    const { verifySets } = await import("./retrieval-bench.mjs");
    const verified = await verifySets();
    assert.equal(verified.paraphrases, repoJson(SET_FILES.paraphrase).items.length);
  }
});

test("fixture_hashes_match_criteria_index", () => {
  for (const name of RETRIEVAL_SETS) {
    const entry = MEMORY_MODEL_CRITERIA.fixtures.index.find((row) => row.id === name);
    assert.equal(entry.hashOf, SET_FILES[name], name);
    assert.equal(assertMemoryModelFixture(name), fileSha256(SET_FILES[name]), name);
    assert.equal(MEMORY_MODEL_CRITERIA.retrievalSets.hashes[name], entry.hash, name);
  }
  const snapshots = MEMORY_MODEL_CRITERIA.fixtures.index.find((row) => row.id === "full-r-snapshots");
  assert.equal(snapshots.hashOf, SNAPSHOT_MANIFEST);
  assert.equal(assertMemoryModelFixture("full-r-snapshots"), fileSha256(SNAPSHOT_MANIFEST));
  // The lifecycle entries are gate M-3's hashed snapshots, unchanged.
  const m3 = repoJson("docs/_evidence/memory-bench/memory-model/M-3/evidence.json").snapshots;
  assert.deepEqual(
    repoJson(SNAPSHOT_MANIFEST).lifecycle.map(({ seed, route, path, sha256 }) => ({ seed, route, path, sha256 })),
    m3.map(({ seed, route, path, sha256 }) => ({ seed, route, path, sha256 })),
  );
  // Parity is what its seed generates; the baseline read the frozen sets.
  const parity = repoJson(SET_FILES.parity);
  assert.deepEqual(parity, buildParitySet(parity.seed));
  assert.ok(parity.notes.length >= 500 && new Set(parity.notes.map((note) => note.scope)).size === 3);
  assert.ok(parity.notes.some((note) => note.key));
  const baseline = repoJson(BASELINE);
  for (const name of RETRIEVAL_SETS) assert.equal(baseline.sets[name], fileSha256(SET_FILES[name]), name);
  assert.equal(baseline.sets["full-r-snapshots"], fileSha256(SNAPSHOT_MANIFEST));
});

test("baseline_recorded_before_scorer_change", () => {
  const baseline = repoJson(BASELINE);
  const git = (args) => spawnSync("git", args, { cwd: REPO.pathname, encoding: "utf8" });
  assert.match(baseline.sourceRevision, /^[0-9a-f]{40}$/);
  assert.equal(git(["cat-file", "-e", `${baseline.sourceRevision}^{commit}`]).status, 0, "the source revision is a commit");
  // Task 3's first change adds analyzeLexical and scoreLexical to memory-core; the measured tree has neither.
  const task3 = git(["grep", "-l", "-E", "analyzeLexical|scoreLexical", baseline.sourceRevision, "--", "packages/memory/core/src"]);
  assert.equal(task3.stdout.trim(), "", "the baseline measured a tree that already has Task 3's scorer");
  assert.deepEqual(Object.keys(baseline.perArm).sort(), ["P", "full-r"]);
  assert.equal(baseline.partition, "dev");
});

test("bench_evidence_carries_no_text", () => {
  const baseline = repoJson(BASELINE);
  // Free text is allowed only in these keys: the report's own definitions and rules.
  const prose = new Set(["definitions", "rule", "postgres", "kind", "protocol"]);
  const offending = [];
  const walk = (value, key) => {
    if (prose.has(key)) return;
    if (typeof value === "string") {
      if (value.length > 80 || !/^[\w.:\-/#%@]+$/.test(value)) offending.push(`${key}=${value.slice(0, 40)}`);
    } else if (Array.isArray(value)) for (const item of value) walk(item, key);
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(baseline, "");
  assert.deepEqual(offending, []);
  // No fixture note or query text appears anywhere in it.
  const text = JSON.stringify(baseline);
  const set = repoJson(SET_FILES["non-english"]);
  for (const item of [...set.notes.map((note) => note.text), ...set.queries.map((query) => query.query)]) assert.ok(!text.includes(item));
  for (const note of repoJson(SET_FILES.parity).notes.slice(0, 50)) assert.ok(!text.includes(note.text));
  if (existsSync(paraphraseTextPath()))
    for (const row of JSON.parse(readFileSync(paraphraseTextPath(), "utf8"))) assert.ok(!text.includes(row.query));
});

test("threshold_fit_reproducible_from_dev_set", () => {
  // Plan 219.1 Task 8: the recorded development rows re-fit to the frozen thresholds, which are the product defaults.
  const record = repoJson("docs/_evidence/memory-bench/219.1/threshold-fit.json");
  const frozen = MEMORY_MODEL_CRITERIA.retrievalSets.thresholds;
  assert.equal(record.abstentionSetSha256, MEMORY_MODEL_CRITERIA.retrievalSets.hashes.abstention);
  const abstention = repoJson(SET_FILES.abstention);
  assert.deepEqual(record.rows.map((row) => row.id).sort(), abstention.items.map((item) => item.id).sort());
  const rows = record.rows.map((row) => ({ answerable: row.answerable, toolScore: row.score, agree: row.agree }));
  const fit = fitFromRows(rows, MEMORY_MODEL_CRITERIA.retrievalSets.thresholdFit.falseAbstentionWeight);
  assert.deepEqual(fit, record.fit);
  assert.deepEqual([fit.answer, fit.partial], [frozen.answer, frozen.partial]);
  assert.deepEqual([DEFAULT_CONFIDENCE_ANSWER, DEFAULT_CONFIDENCE_PARTIAL], [frozen.answer, frozen.partial]);
  // The thresholds never reached the reading the fit read: no shown archived note fed it.
  assert.equal(record.archivedRows, 0);
  // Ids, flags and numbers only.
  for (const row of record.rows) assert.deepEqual(Object.keys(row).sort(), ["agree", "answerable", "id", "outcome", "score"]);
});
