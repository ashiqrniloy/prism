import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore, type Memory, type MemoryVectorHit, type VectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory, type MemoryFabricScopeBinding } from "../../../index.js";
import { createFabricLifecycle } from "../../lifecycle/index.js";
import type { MemoryNoteMetadata } from "../../types.js";
import {
  ACTIVATION_TERMS,
  type ActivationConfig,
  activate,
  activationOf,
  decayTerm,
  DEFAULT_ACTIVATION_CONFIG,
  MAX_PRIOR_BAND,
  retrievalTerm,
} from "../activation.js";

function memoryFor(resourceId: string, stores: { vectorStore: VectorStore }): Memory {
  return createMemory({ tenantId: "prism", resourceId, threadId: "default", ...stores });
}

function bindingsFor(levels: readonly ("project" | "agent" | "user")[], stores = { vectorStore: createMemoryVectorStore() }) {
  return levels.map(
    (level): MemoryFabricScopeBinding => ({
      level,
      memory: memoryFor(level === "project" ? "projects/demo--01234567" : level, stores),
    }),
  );
}

/** A seeded generator so a failure reproduces. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function hit(id: string, score: number): MemoryVectorHit {
  return {
    id,
    score,
    text: id,
    tenantId: "prism",
    resourceId: "r",
    threadId: "default",
    sequence: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as MemoryVectorHit;
}

describe("one bounded activation score (plan 219.1 Task 4)", () => {
  it("prior_never_overtakes_beyond_band_property", () => {
    const random = rng(219_104);
    let violations = 0;
    for (let trial = 0; trial < 5_000; trial += 1) {
      const config: ActivationConfig = {
        priorBand: random() * MAX_PRIOR_BAND,
        terms: Object.fromEntries(ACTIVATION_TERMS.map((term) => [term, random() < 0.2 ? 0 : random() * 10])) as ActivationConfig["terms"],
        levels: DEFAULT_ACTIVATION_CONFIG.levels,
        time: DEFAULT_ACTIVATION_CONFIG.time,
        context: DEFAULT_ACTIVATION_CONFIG.context,
        association: DEFAULT_ACTIVATION_CONFIG.association,
        modes: DEFAULT_ACTIVATION_CONFIG.modes,
        metamemory: DEFAULT_ACTIVATION_CONFIG.metamemory,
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
    assert.equal(violations, 0);
  });

  it("activate_orders_by_activation_and_keeps_store_order_on_ties", () => {
    const metadata = { kind: "fact", scope: "project" } as MemoryNoteMetadata;
    const ranked = activate(
      [
        { candidate: { hit: hit("bbbb", 0.5), metadata } },
        { candidate: { hit: hit("aaaa", 0.5), metadata } },
        { candidate: { hit: hit("cccc", 0.9), metadata: { ...metadata, scope: "user" } } },
      ],
      { config: DEFAULT_ACTIVATION_CONFIG, touchedPaths: [] },
    );
    assert.deepEqual(
      ranked.map((item) => item.hit.id),
      ["cccc", "bbbb", "aaaa"],
    );
    // The scope term alone shares the band: a project note earns 2/3 of 0.1, a user note 0.
    assert.ok(Math.abs(ranked[1]!.activation.prior - 0.1 * (2 / 3)) < 1e-12);
    assert.equal(ranked[0]!.activation.prior, 0);
    assert.equal(ranked[1]!.hit.score, ranked[1]!.activation.activation);
  });

  it("decay_lives_in_its_own_term_not_in_retrieval", () => {
    const used = { kind: "episode", uses: [{ s: 1, k: "x" }], useSessions: 1, created: 1 } as unknown as MemoryNoteMetadata;
    // `retrieval` counts uses only, so the clock and the kind's decay cannot move it.
    assert.equal(retrievalTerm(used), retrievalTerm({ ...used, kind: "preference" } as MemoryNoteMetadata));
    assert.equal(retrievalTerm(used), 0.5);
    // `decay` is per kind: an episode fades faster than a preference over the same sessions.
    assert.ok(decayTerm(used, 20) < decayTerm({ ...used, kind: "preference" } as MemoryNoteMetadata, 20));
    assert.equal(decayTerm(used, 1), 1);
  });

  it("exact_user_note_beats_one_word_project_note", async () => {
    const bindings = bindingsFor(["project", "agent", "user"]);
    const fabric = createLongTermMemory({ memory: bindings[0]!.memory, scopes: bindings, consolidate: false });
    // Distractors give the query terms an IDF, as in any real store.
    for (const text of ["Tests run on the CI box", "Lint runs before review", "Docs build nightly", "Release notes go in CHANGELOG"]) {
      await fabric.remember({ kind: "fact", content: text, scope: "project" });
    }
    const user = await fabric.remember({ kind: "preference", content: "Prefer tabs over spaces for indentation", scope: "user" });
    const project = await fabric.remember({ kind: "fact", content: "The spaces team owns the parser", scope: "project" });

    const result = await fabric.recall("tabs over spaces indentation", {
      topK: 5,
      kinds: ["fact", "preference"],
      // No floor, so the one-word project note is a candidate and only the ranking can put it first.
      minSimilarity: 0,
    });
    assert.equal(result.hits[0]?.id, user.id, "the exact user note wins over a one-word project match plus its prior");
    assert.ok(result.hits.some((one) => one.id === project.id));
  });

  it("single_and_multi_scope_rank_identically_when_one_scope_has_hits", async () => {
    const notes = [
      "Deploy gate runs in CI before every merge",
      "Deploy gate needs two approvals",
      "The gate for deploys is in the release workflow",
      "Merges run lint",
      "Staging deploys are manual",
    ];
    const run = async (levels: readonly ("project" | "agent" | "user")[]) => {
      const bindings = bindingsFor(levels);
      const fabric = createLongTermMemory({ memory: bindings[0]!.memory, scopes: bindings, consolidate: false, clock: () => 3 });
      for (const [index, content] of notes.entries()) {
        await fabric.remember({ kind: "fact", id: `${index}`.padStart(12, "a"), content, scope: "project" });
      }
      const result = await fabric.recall("deploy gate merge", { topK: 5 });
      return result.hits.map((one) => [one.id, Number(one.score.toFixed(12))]);
    };
    const one = await run(["project"]);
    assert.ok(one.length >= 3);
    assert.deepEqual(await run(["project", "agent", "user"]), one);
  });

  it("strength_term_applies_with_one_scope", async () => {
    const [binding] = bindingsFor(["project"]);
    const fabric = createLongTermMemory({ memory: binding!.memory, scopes: [binding!], consolidate: false, clock: () => 20 });
    // "aaaa" sorts first on a tie, so only the strength terms can lift "bbbb" above it.
    await fabric.remember({ kind: "fact", id: "aaaaaaaaaaaa", content: "Deploy gate runs in CI", scope: "project" });
    await fabric.remember({ kind: "fact", id: "bbbbbbbbbbbb", content: "Deploy gate runs in CI", scope: "project" });
    await fabric.remember({ kind: "fact", content: "Lint runs before review", scope: "project" });
    const lifecycle = createFabricLifecycle(binding!.memory);
    for (let session = 1; session <= 6; session += 1) await lifecycle.recordUses(`s${session}`, ["bbbbbbbbbbbb"], { clock: session });
    await lifecycle.recordEvidence({ helpful: ["bbbbbbbbbbbb"] });

    const ranked = await fabric.recall("deploy gate", { topK: 2 });
    assert.deepEqual(
      ranked.hits.map((one) => one.id),
      ["bbbbbbbbbbbb", "aaaaaaaaaaaa"],
    );
    // Explain: relevance, confidence and every active term's contribution; the prior stays in the band.
    const explained = ranked.explain.find((row) => row.id === "bbbbbbbbbbbb");
    assert.ok(explained?.relevance !== undefined && explained.confidence !== undefined && explained.terms !== undefined);
    assert.deepEqual(Object.keys(explained.terms).sort(), ["decay", "retrieval", "scope", "storage"]);
    const prior = Object.values(explained.terms).reduce((sum, value) => sum + (value ?? 0), 0);
    assert.ok(prior > 0 && prior <= 0.1 + 1e-12);
    assert.ok(Math.abs(explained.score - (explained.relevance + prior)) < 1e-12);
    const other = ranked.explain.find((row) => row.id === "aaaaaaaaaaaa");
    assert.equal(other?.relevance, explained.relevance, "the two notes tie on relevance: the strength terms decide");

    // With the strength weights at zero, the tie breaks on id again (the gate M-T leave-one-out arm).
    const off = createLongTermMemory({
      memory: binding!.memory,
      scopes: [binding!],
      consolidate: false,
      clock: () => 20,
      activation: { terms: { storage: 0, retrieval: 0, decay: 0 } },
    });
    assert.deepEqual(
      (await off.recall("deploy gate", { topK: 2 })).hits.map((one) => one.id),
      ["aaaaaaaaaaaa", "bbbbbbbbbbbb"],
    );
  });

  it("ineligible_note_never_lifted_by_terms", async () => {
    const [binding] = bindingsFor(["project"]);
    const fabric = createLongTermMemory({ memory: binding!.memory, scopes: [binding!], consolidate: false, clock: () => 20 });
    // The expired note is the best match and the most used; validity is checked before activation, so no term lifts it.
    const expired = await fabric.remember({
      kind: "fact",
      content: "Deploy gate runs in CI nightly",
      scope: "project",
      validTo: "2020-01-01T00:00:00.000Z",
    });
    const live = await fabric.remember({ kind: "fact", content: "Deploy gate runs", scope: "project" });
    await fabric.remember({ kind: "fact", content: "Lint runs before review", scope: "project" });
    const lifecycle = createFabricLifecycle(binding!.memory);
    for (let session = 1; session <= 10; session += 1) await lifecycle.recordUses(`s${session}`, [expired.id], { clock: session });
    await lifecycle.recordEvidence({ helpful: [expired.id] });

    const result = await fabric.recall("deploy gate runs in CI nightly", { topK: 5 });
    assert.ok(result.hits.some((one) => one.id === live.id));
    assert.ok(!result.hits.some((one) => one.id === expired.id));
    assert.ok(!result.explain.some((row) => row.id === expired.id));
  });
});
