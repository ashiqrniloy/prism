/**
 * Plan 219.1 Task 8: metamemory — `answer`, `partial` or `none` from the best lexical confidence and the routes'
 * agreement under the thresholds fitted on the development abstention set; a partial result names matched, missing and
 * suggested terms; the archive is searched on anything short of an answer (design §5.11 stage 8).
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../../index.js";
import { resolveMemoryFabricConfig } from "../../config.js";
import { createFabricLifecycle } from "../../lifecycle/index.js";
import {
  type ConfidenceCandidate,
  DEFAULT_CONFIDENCE_ANSWER,
  DEFAULT_CONFIDENCE_PARTIAL,
  DEFAULT_METAMEMORY_CONFIG,
  fitConfidenceThresholds,
  readConfidence,
  resolveMetamemoryConfig,
  routesAgree,
  suggestCueTerms,
} from "../confidence.js";

let run = 0;
const context = () => ({ sessionId: "s1", runId: `r${run++}`, toolCallId: "c1" });

async function harness(options: Record<string, unknown> = {}) {
  const vectorStore = createMemoryVectorStore();
  const memory = createMemory({ tenantId: "t", resourceId: "u", threadId: "th", vectorStore });
  const fabric = createLongTermMemory({ memory, vectorStore, consolidate: false, ...options });
  const target = await fabric.remember({
    kind: "fact",
    content: "the retry budget for campaign runs is three attempts",
    cues: { entities: ["maxAttempts", "campaign.mjs"] },
  });
  // Distractors, so a word's IDF is not decided by one note.
  for (let index = 0; index < 8; index += 1)
    await fabric.remember({ kind: "fact", content: `unrelated note ${index} about lunch menus and parking${index < 2 ? " deploy" : ""}` });
  const recall = fabric.tools().find((tool) => tool.name === "memory.recall")!;
  const ask = async (query: string) => {
    const result = await recall.execute({ query }, context());
    return {
      value: result.value as Record<string, unknown> & { hits: { id: string }[] },
      text: (result as unknown as { content: { text: string }[] }).content[0]!.text,
    };
  };
  return { vectorStore, memory, fabric, target, ask };
}

const candidate = (id: string, confidence: number | undefined, activation: number, extra: Partial<ConfidenceCandidate> = {}) => ({
  id,
  activation,
  ...(confidence === undefined ? {} : { confidence }),
  ...extra,
});

describe("metamemory (plan 219.1 Task 8)", () => {
  it("three_outcomes_from_frozen_thresholds", async () => {
    // The defaults are the fitted, frozen thresholds.
    assert.deepEqual(DEFAULT_METAMEMORY_CONFIG, { enabled: true, answer: DEFAULT_CONFIDENCE_ANSWER, partial: DEFAULT_CONFIDENCE_PARTIAL });
    assert.ok(DEFAULT_CONFIDENCE_PARTIAL <= DEFAULT_CONFIDENCE_ANSWER);
    // Pure: the best lexical confidence against the two thresholds, and the routes' agreement.
    assert.equal(readConfidence([candidate("a", 0.9, 1)]).outcome, "answer");
    assert.equal(readConfidence([candidate("a", DEFAULT_CONFIDENCE_ANSWER / 2, 1)]).outcome, "partial");
    assert.equal(readConfidence([candidate("a", 0, 1)]).outcome, "none");
    assert.equal(readConfidence([]).outcome, "none");
    // A neighbour the association index brought in, or a predecessor read by id, never lifts the outcome.
    assert.equal(readConfidence([candidate("n", 1, 0.1, { link: true }), candidate("p", undefined, 0.05)]).outcome, "none");
    // The top hit is not the lexical route's best (a prior reordered them): partial, even above `answer`.
    const reordered = readConfidence([
      candidate("prior", 0.9, 0.95, { relevance: 0.85 }),
      candidate("match", 0.9, 0.9, { relevance: 0.9 }),
    ]);
    assert.deepEqual([reordered.top, reordered.agreement.lexical, reordered.outcome], ["prior", false, "partial"]);
    // Majority of the active routes; a tie goes to the lexical rank.
    assert.equal(routesAgree({ lexical: true, association: false }), true);
    assert.equal(routesAgree({ lexical: false, association: true }), false);
    assert.equal(routesAgree({ lexical: true, association: false, time: false }), false);
    assert.equal(routesAgree({ lexical: false, association: true, time: true }), true);
    // Off (RT-meta): no partial outcome; shown at or above `partial`.
    const off = resolveMetamemoryConfig(false);
    assert.equal(readConfidence([candidate("a", DEFAULT_CONFIDENCE_ANSWER / 2, 1)], off).outcome, "answer");

    // Through the tool: one store, three queries.
    const { ask, target } = await harness();
    const answer = await ask("retry budget campaign");
    assert.equal(answer.value.confidence, "answer");
    assert.match(answer.text, /^mode=lookup \(inferred\)\nconfidence=answer\n/);
    assert.equal(answer.value.hits[0]?.id, target.id);
    const partial = await ask("retry kubernetes helm chart rollout");
    assert.equal(partial.value.confidence, "partial");
    assert.ok((partial.value.confidenceScore as number) >= DEFAULT_CONFIDENCE_PARTIAL);
    assert.ok((partial.value.confidenceScore as number) < DEFAULT_CONFIDENCE_ANSWER);
    assert.deepEqual(
      partial.value.hits.map((hit) => hit.id),
      [target.id],
      "a partial result shows its hits",
    );
    const none = await ask("orchid");
    assert.equal(none.value.confidence, "none");
    assert.deepEqual(none.value.hits, []);
    assert.equal(none.text, "mode=lookup (inferred)\nconfidence=none\nno matching memory for: orchid; scopes: project; archive: searched");
  });

  it("a_match_without_the_distinctive_term_is_partial", async () => {
    // Gate M-4.1 FrontierMemory: "Word2Vec NLTK Gensim preprocessing" read as an answer from notes about OCR
    // preprocessing; the rarest terms, the ones the question is about, were in no note.
    assert.equal(readConfidence([candidate("a", 0.9, 1, { distinctive: false })]).outcome, "partial");
    assert.equal(readConfidence([candidate("a", 0.9, 1, { distinctive: true })]).outcome, "answer");
    // One match holding it is enough; unknown (a vector hit) never demotes; the RT-meta ablation keeps no partial.
    assert.equal(
      readConfidence([candidate("a", 0.9, 1, { distinctive: false }), candidate("b", 0.5, 0.5, { distinctive: true })]).outcome,
      "answer",
    );
    assert.equal(readConfidence([candidate("a", 0.9, 1)]).outcome, "answer");
    assert.equal(readConfidence([candidate("a", 0.9, 1, { distinctive: false })], resolveMetamemoryConfig(false)).outcome, "answer");

    // Through the tool: the shared words match the target, the distinctive one ("kubeflow", in no note) does not.
    const { ask, target } = await harness();
    const missing = await ask("campaign retry budget kubeflow");
    assert.equal(missing.value.confidence, "partial");
    assert.deepEqual(
      missing.value.hits.map((hit) => hit.id),
      [target.id],
      "the hits are still shown",
    );
    assert.ok((missing.value.unmatchedTerms as string[]).includes("kubeflow"));
    assert.equal((await ask("campaign retry budget")).value.confidence, "answer");
  });

  it("partial_lists_matched_missing_and_suggested_terms", async () => {
    const { ask } = await harness();
    const partial = await ask("retry kubernetes helm chart rollout");
    assert.equal(
      partial.text.split("\n")[1],
      "confidence=partial matched=[retry] missing=[kubernet, helm, chart, rollout] try=[maxAttempts, campaign.mjs]",
    );
    assert.deepEqual(partial.value.matchedTerms, ["retry"]);
    assert.deepEqual(partial.value.unmatchedTerms, ["kubernet", "helm", "chart", "rollout"]);
    assert.deepEqual(partial.value.suggestedTerms, ["maxAttempts", "campaign.mjs"]);
    // An answer suggests nothing.
    const answer = await ask("retry budget deploy");
    assert.equal(answer.value.confidence, "answer");
    assert.equal(answer.value.suggestedTerms, undefined);
    // A query term no note holds is the most distinctive one: the shared words match, so the result is partial and
    // names it (it was an answer before gate M-4.1's finding).
    const unknown = await ask("retry budget deploy kubernetes rollout");
    assert.equal(unknown.value.confidence, "partial");
    assert.match(unknown.text.split("\n")[1]!, /^confidence=partial matched=\[retry, budget, deploy\] missing=\[kubernet, rollout\]/);
    // Gather renders compact lines without their own terms: the result states them once.
    const gather = await ask("list every retry kubernetes helm chart rollout");
    assert.equal(gather.value.mode, "gather");
    assert.equal(
      gather.text.split("\n")[1],
      "confidence=partial matched=[retry] missing=[kubernet, helm, chart, rollout] try=[maxAttempts, campaign.mjs]",
    );
    assert.doesNotMatch(gather.text.split("\n").slice(2).join("\n"), /matched=\[/);
    // Pure: query words are never suggested, the analyzed form dedupes, the most shared comes first, at most three.
    const terms = suggestCueTerms(
      [
        { cues: { entities: ["Retry", "deploy.yml", "Dana"] }, keywords: ["rollback"] },
        { cues: { entities: ["deploy.yml", "Frankfurt"] } },
        { keywords: ["Frankfurt", "canary"] },
        { cues: { entities: ["fourth-hit-only"] } },
      ],
      new Set(["retry"]),
    );
    assert.deepEqual(terms, ["deploy.yml", "Frankfurt", "Dana"]);
  });

  it("suggested_terms_only_from_readable_notes", async () => {
    const { vectorStore, fabric, ask } = await harness();
    // Another resource's note in the same store: the recall never reads it, so its cues are never suggested.
    const other = createLongTermMemory({
      memory: createMemory({ tenantId: "t", resourceId: "someone-else", threadId: "th", vectorStore }),
      vectorStore,
      consolidate: false,
    });
    await other.remember({ kind: "fact", content: "retry kubernetes rollout secret", cues: { entities: ["secretHost"] } });
    // A forgotten note's cues go with it.
    const gone = await fabric.remember({ kind: "fact", content: "retry helm values", cues: { entities: ["forgottenThing"] } });
    await fabric.forget({ id: gone.id });
    const partial = await ask("retry kubernetes helm chart rollout");
    assert.equal(partial.value.confidence, "partial");
    const suggested = (partial.value.suggestedTerms as string[] | undefined) ?? [];
    assert.ok(!suggested.includes("secretHost"), "another scope's cue");
    assert.ok(!suggested.includes("forgottenThing"), "a forgotten note's cue");
    assert.deepEqual(suggested, ["maxAttempts", "campaign.mjs"]);
  });

  it("archive_fallback_on_partial_or_none", async () => {
    const { fabric, memory } = await harness();
    const archived = await fabric.remember({ kind: "fact", content: "rollback build steps for the release" });
    const active = await fabric.remember({ kind: "fact", content: "release build uses tsc --build" });
    await createFabricLifecycle(memory).archive(archived.id);
    // An answer keeps the archive out: no extra store query.
    const answer = await fabric.recall("release build tsc", { minSimilarity: 0, topK: 3 });
    assert.equal(answer.confidence?.outcome, "answer");
    assert.equal(answer.archiveSearched, false);
    assert.ok(!answer.hits.some((hit) => hit.status === "archived"));
    // Partial: the archive is searched, and its hits are appended after the active ones.
    const partial = await fabric.recall("release kubernetes helm chart rollout", { minSimilarity: 0, topK: 3 });
    assert.equal(partial.archiveSearched, true);
    assert.equal(partial.hits[0]?.id, active.id);
    // None among the active notes: the archive is searched and its match shown, marked by its status.
    const none = await fabric.recall("rollback", { minSimilarity: 0, topK: 3 });
    assert.equal(none.archiveSearched, true);
    assert.deepEqual(
      none.hits.map((hit) => [hit.id, hit.status]),
      [[archived.id, "archived"]],
    );
    // `archiveSearch: false` (passive injection) never pays for it.
    assert.equal((await fabric.recall("rollback", { minSimilarity: 0, archiveSearch: false })).archiveSearched, false);
  });

  it("threshold_fit_reproducible_from_dev_set", () => {
    // The fit is deterministic: the same rows give the same thresholds, and a false abstention costs double.
    const rows = [
      ...[0.9, 0.8, 0.6, 0.4, 0.3, 0.05].map((score) => ({ answerable: true, score, agree: score > 0.2 })),
      ...[0.5, 0.1, 0.02, 0].map((score) => ({ answerable: false, score, agree: score > 0.4 })),
    ];
    const fit = fitConfidenceThresholds(rows);
    assert.deepEqual(fitConfidenceThresholds([...rows].reverse()), fit);
    assert.ok(fit.partial <= fit.answer);
    // Weight 1 abstains more readily than the pre-registered weight 2.
    assert.ok(fitConfidenceThresholds(rows, 1).partial >= fit.partial);
    assert.throws(() => fitConfidenceThresholds(rows.filter((row) => row.answerable)), MemoryValidationError);
    // The development fit itself is re-run from its recorded rows in scripts/memory-bench/retrieval-bench.test.mjs.
  });

  it("metamemory_config_fails_closed", () => {
    assert.equal(resolveMetamemoryConfig(undefined), DEFAULT_METAMEMORY_CONFIG);
    assert.deepEqual(resolveMetamemoryConfig({ answer: 0.5 }), { enabled: true, answer: 0.5, partial: DEFAULT_CONFIDENCE_PARTIAL });
    assert.throws(() => resolveMetamemoryConfig({ floor: 0.2 }), /unknown field floor/);
    assert.throws(() => resolveMetamemoryConfig({ answer: 1.5 }), /\[0,1\]/);
    assert.throws(() => resolveMetamemoryConfig({ answer: 0.1, partial: 0.2 }), /must not exceed/);
    assert.throws(() => resolveMetamemoryConfig("on"), MemoryValidationError);
    assert.equal(resolveMemoryFabricConfig({ retrieval: { metamemory: false } }).retrieval.metamemory.enabled, false);
    // The resolved shape resolves again (the package re-resolves its config).
    const resolved = resolveMemoryFabricConfig({}).retrieval.metamemory;
    assert.deepEqual(resolveMetamemoryConfig(resolved), resolved);
  });
});
