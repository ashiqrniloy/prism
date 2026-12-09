/**
 * Plan 219.1 Task 5: query cues — time and context reinstatement (design §5.11 stage 2). Both cues are activation
 * terms inside `priorBand`: they reorder, they never filter.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionContext, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../../index.js";
import { createLongTermMemoryTools } from "../../tools.js";
import type { MemoryEpisode, MemoryFabricRememberInput } from "../../types.js";
import { activationOf, DEFAULT_ACTIVATION_CONFIG, DEFAULT_ACTIVATION_WEIGHTS, resolveActivationConfig } from "../activation.js";
import {
  CONTEXT_CUE_SATURATION,
  contextCueTerms,
  contextValue,
  noteTimeSpan,
  parseTimeCue,
  type QueryTimeCue,
  resolveContextCueConfig,
  resolveTimeCue,
  resolveTimeCueConfig,
  timeProximity,
} from "../cues.js";

const scope = { tenantId: "t1", resourceId: "u1", threadId: "th1" };
const context = (sessionId = "s1"): ToolExecutionContext => ({ sessionId, runId: "r1", toolCallId: "c1" });
const CLOCK = "2026-11-20T15:00:00.000Z";

function lexicalFabric() {
  return createLongTermMemory({ memory: createMemory({ ...scope, vectorStore: createMemoryVectorStore() }), consolidate: false });
}

function interval(text: string, reference = CLOCK): [string, string] | undefined {
  const cue = parseTimeCue(text, reference).cue;
  return cue?.kind === "interval" ? [cue.from.slice(0, 10), cue.to.slice(0, 10)] : undefined;
}

function episode(title: string, startedAt: string, endedAt: string, narrative: string): MemoryFabricRememberInput {
  const fields: MemoryEpisode = { title, startedAt, endedAt, outcome: "done" };
  return { kind: "episode", content: narrative, episode: fields };
}

function text(result: ToolResult): string {
  const block = result.content?.[0];
  return block !== undefined && "text" in block ? String(block.text) : "";
}

describe("query cues (plan 219.1 Task 5)", () => {
  it("time_expressions_parse_to_intervals_relative_to_session_clock", () => {
    // Clock: Friday 2026-11-20. Intervals are half-open [from, to).
    assert.deepEqual(interval("what changed last spring"), ["2026-03-01", "2026-06-01"]);
    assert.deepEqual(interval("the retry budget in March"), ["2026-03-01", "2026-04-01"]);
    assert.deepEqual(interval("what did we decide in December"), ["2025-12-01", "2026-01-01"]);
    assert.deepEqual(interval("in March 2024 we moved"), ["2024-03-01", "2024-04-01"]);
    assert.deepEqual(interval("two weeks ago"), ["2026-11-02", "2026-11-09"]);
    assert.deepEqual(interval("3 days ago"), ["2026-11-17", "2026-11-18"]);
    assert.deepEqual(interval("a month ago"), ["2026-10-01", "2026-11-01"]);
    assert.deepEqual(interval("yesterday's deploy"), ["2026-11-19", "2026-11-20"]);
    assert.deepEqual(interval("today"), ["2026-11-20", "2026-11-21"]);
    assert.deepEqual(interval("decided last week"), ["2026-11-09", "2026-11-16"]);
    assert.deepEqual(interval("decided last month"), ["2026-10-01", "2026-11-01"]);
    assert.deepEqual(interval("this year"), ["2026-01-01", "2027-01-01"]);
    assert.deepEqual(interval("in 2025"), ["2025-01-01", "2026-01-01"]);
    // We are in autumn: "last autumn" is the one that ended, "this autumn" the current one.
    assert.deepEqual(interval("last autumn"), ["2025-09-01", "2025-12-01"]);
    assert.deepEqual(interval("this fall"), ["2026-09-01", "2026-12-01"]);
    assert.deepEqual(interval("last winter"), ["2025-12-01", "2026-03-01"]);
    assert.deepEqual(interval("on 2026-03-14"), ["2026-03-14", "2026-03-15"]);
    // Another clock moves every relative interval with it.
    assert.deepEqual(interval("last spring", "2026-04-10T00:00:00Z"), ["2025-03-01", "2025-06-01"]);

    // The expression leaves the query text; the topic stays.
    const parsed = parseTimeCue("what did we decide about the retry budget last month", CLOCK);
    assert.equal(parsed.text, "what did we decide about the retry budget");
    // An episode anchor keeps its words: they name the topic.
    const anchor = parseTimeCue("which flags did we drop before the migration", CLOCK);
    assert.equal(anchor.text, "which flags did we drop before the migration");
    assert.equal(anchor.cue?.kind, "anchor");
    assert.equal(anchor.cue?.kind === "anchor" ? anchor.cue.relation : undefined, "before");
    // No expression, no cue; a timestamp is never a one-day period.
    assert.equal(parseTimeCue("retry budget", CLOCK).cue, undefined);
    assert.equal(parseTimeCue("2023-05-30T23:40:00.000Z what did I buy", CLOCK).cue, undefined);
    assert.equal(parseTimeCue("last spring", "not a time").cue, undefined);

    // Pure and under a millisecond per query.
    const started = performance.now();
    for (let index = 0; index < 2_000; index += 1)
      parseTimeCue(`what did we decide about the retry budget ${index % 2 ? "two weeks ago" : "before the migration"}`, CLOCK);
    const perQuery = (performance.now() - started) / 2_000;
    assert.ok(perQuery < 1, `parse took ${perQuery.toFixed(3)} ms per query`);
  });

  it("time_cue_reorders_within_band_never_filters", async () => {
    const fabric = lexicalFabric();
    const spring = await fabric.remember({ kind: "fact", content: "retry budget is five attempts", tRef: "2026-04-10T00:00:00.000Z" });
    const autumn = await fabric.remember({ kind: "fact", content: "retry budget is three attempts", tRef: "2026-10-10T00:00:00.000Z" });
    const cue = parseTimeCue("retry budget last spring", CLOCK);
    const plain = await fabric.recall("retry budget");
    const cued = await fabric.recall(cue.text, { time: cue.cue! });
    // Both notes stay: the cue reorders, it never drops the note outside the interval.
    assert.deepEqual(new Set(cued.hits.map((hit) => hit.id)), new Set([spring.id, autumn.id]));
    assert.equal(cued.hits[0]?.id, spring.id);
    assert.equal(plain.hits.length, 2);
    // The applied interval is in the result.
    assert.deepEqual([cued.time?.from?.slice(0, 10), cued.time?.to.slice(0, 10)], ["2026-03-01", "2026-06-01"]);
    // The time contribution is a share of the band.
    for (const row of cued.explain) assert.ok((row.terms?.time ?? 0) <= DEFAULT_ACTIVATION_CONFIG.priorBand + 1e-12);

    // A clearly better match outside the interval keeps its rank: relevance more than the band apart is never overtaken.
    const strong = activationOf(0.6, { scope: 0, time: 0 }, DEFAULT_ACTIVATION_CONFIG);
    const weak = activationOf(0.6 - DEFAULT_ACTIVATION_CONFIG.priorBand - 0.001, { scope: 1, time: 1 }, DEFAULT_ACTIVATION_CONFIG);
    assert.ok(strong.activation > weak.activation);

    // Proximity halves with every interval width of distance, and overlap scores 1.
    const march: QueryTimeCue = parseTimeCue("in March", CLOCK).cue!;
    const applied = resolveTimeCue(march, [], Date.parse(CLOCK))!;
    assert.equal(timeProximity([Date.parse("2026-03-10"), Date.parse("2026-03-10")], applied), 1);
    const april = timeProximity([Date.parse("2026-05-01"), Date.parse("2026-05-01")], applied);
    assert.ok(april > 0.45 && april < 0.55, `one width away: ${april}`);
    assert.equal(timeProximity(undefined, applied), 0);

    // Off, the cue applies nothing.
    const off = resolveActivationConfig({ time: false });
    assert.equal(resolveTimeCue(march, [], Date.parse(CLOCK), off.time), undefined);
    assert.throws(() => resolveTimeCueConfig({ window: 3 }), /unknown field window/);
    assert.throws(() => resolveTimeCueConfig("yes"), /boolean or an object/);
  });

  it("episode_anchor_resolves_against_recalled_episodes", async () => {
    const fabric = lexicalFabric();
    const migration = await fabric.remember(
      episode(
        "Database migration",
        "2026-06-01T09:00:00.000Z",
        "2026-06-03T17:00:00.000Z",
        "Moved the store to Postgres; flags migration done.",
      ),
    );
    const before = await fabric.remember(
      episode("Flag cleanup", "2026-05-10T09:00:00.000Z", "2026-05-10T12:00:00.000Z", "Dropped three stale flags before the store move."),
    );
    const after = await fabric.remember(
      episode(
        "Flag audit",
        "2026-08-10T09:00:00.000Z",
        "2026-08-10T12:00:00.000Z",
        "Removed the legacy flags we found in the audit report.",
      ),
    );
    const cue = parseTimeCue("which flags did we drop before the migration", CLOCK);
    // The tool path: no similarity floor, so a weak match stays in the ranking to be reordered.
    const result = await fabric.recall(cue.text, { kinds: ["episode"], minSimilarity: 0, time: cue.cue! });
    assert.equal(result.time?.episode, migration.id);
    assert.equal(result.time?.from, undefined);
    assert.equal(result.time?.to, "2026-06-01T09:00:00.000Z");
    const order = result.hits.map((hit) => hit.id);
    assert.ok(order.indexOf(before.id) < order.indexOf(after.id), "the episode before the anchor ranks above the one after it");
    assert.ok(order.includes(after.id), "the anchor never filters");

    // A time span: an episode's run, else its `when` cue, else its tRef, else ingest time.
    assert.deepEqual(noteTimeSpan({ cues: { when: { from: "2026-01-01", to: "2026-01-05" } } }, "2026-11-01T00:00:00Z"), [
      Date.parse("2026-01-01"),
      Date.parse("2026-01-05"),
    ]);
    assert.deepEqual(noteTimeSpan({}, "2026-11-01T00:00:00Z"), [Date.parse("2026-11-01T00:00:00Z"), Date.parse("2026-11-01T00:00:00Z")]);
  });

  it("explicit_from_to_on_episodes_still_filter", async () => {
    const fabric = lexicalFabric();
    const march = await fabric.remember(
      episode("Release checklist", "2026-03-03T09:00:00.000Z", "2026-03-04T17:00:00.000Z", "Release checklist rewrite in March."),
    );
    const may = await fabric.remember(
      episode("Release checklist", "2026-05-20T09:00:00.000Z", "2026-05-21T17:00:00.000Z", "Release checklist audit in May."),
    );
    // A time cue naming May does not widen an explicit window: from/to stay hard filters.
    const cue = parseTimeCue("release checklist in May", CLOCK);
    const result = await fabric.recall(cue.text, { kinds: ["episode"], from: "2026-03-01", to: "2026-03-31", time: cue.cue! });
    assert.deepEqual(
      result.hits.map((hit) => hit.id),
      [march.id],
    );
    assert.ok(!result.hits.some((hit) => hit.id === may.id));
  });

  it("context_cue_weight_stays_inside_band", async () => {
    // Terms: touched path segments first, then the scope text, without the query's own terms, capped.
    const terms = contextCueTerms({
      paths: ["scripts/memory-bench/campaign.mjs"],
      scope: "Finish the campaign retry work and ship the bench report.",
      query: ["retry budget"],
    });
    assert.ok(terms.includes("campaign"));
    assert.ok(terms.includes("bench"));
    assert.ok(!terms.includes("retri"), "query terms are relevance's, not the context cue's");
    assert.equal(contextCueTerms({ scope: "alpha beta gamma delta epsilon" }, resolveContextCueConfig({ maxTerms: 2 })).length, 2);
    assert.deepEqual(contextCueTerms({ scope: "alpha" }, resolveContextCueConfig(false)), []);
    assert.deepEqual(contextCueTerms({ scope: "alpha", paths: ["src/beta.ts"] }, resolveContextCueConfig({ scope: false })), [
      "src",
      "beta",
      "ts",
    ]);
    assert.throws(() => resolveContextCueConfig({ maxTerms: 0 }), /maxTerms/);

    // The value saturates at CONTEXT_CUE_SATURATION matched terms.
    const many = ["campaign", "bench", "report", "retry", "ship"];
    assert.equal(contextValue({ text: "campaign bench report retry ship" }, many), 1);
    assert.equal(contextValue({ text: "campaign" }, many), 1 / CONTEXT_CUE_SATURATION);
    assert.equal(contextValue({ text: "nothing here" }, many), 0);

    // Default weight 0.3: its contribution is at most 0.3 / Σ active weights of the band, and the prior never leaves it.
    assert.equal(DEFAULT_ACTIVATION_WEIGHTS.context, 0.3);
    const full = activationOf(0.5, { scope: 1, storage: 1, retrieval: 1, decay: 1, time: 1, context: 1 }, DEFAULT_ACTIVATION_CONFIG);
    const total = 1 + 0.5 + 0.5 + 0.5 + 1 + 0.3;
    assert.ok(Math.abs((full.terms.context ?? 0) - (DEFAULT_ACTIVATION_CONFIG.priorBand * 0.3) / total) < 1e-12);
    assert.ok(full.prior <= DEFAULT_ACTIVATION_CONFIG.priorBand + 1e-12);

    // In recall: two equally relevant notes, the one sharing the session's context ranks first; neither is dropped.
    const fabric = lexicalFabric();
    const other = await fabric.remember({ kind: "fact", content: "retry budget lives in the deploy config" });
    const matching = await fabric.remember({ kind: "fact", content: "retry budget lives in the campaign config" });
    const plain = await fabric.recall("retry budget");
    assert.equal(plain.hits.length, 2);
    const cued = await fabric.recall("retry budget", { context: terms });
    assert.equal(cued.hits[0]?.id, matching.id);
    assert.deepEqual(new Set(cued.hits.map((hit) => hit.id)), new Set([matching.id, other.id]));
    for (const row of cued.explain) assert.ok((row.terms?.context ?? 0) <= DEFAULT_ACTIVATION_CONFIG.priorBand + 1e-12);
  });

  it("applied_interval_is_named_in_output", async () => {
    const memory = createMemory({ ...scope, vectorStore: createMemoryVectorStore() });
    const fabric = createLongTermMemory({ memory, consolidate: false });
    await fabric.remember({ kind: "decision", content: "retry budget stays at three attempts", tRef: "2026-10-12T00:00:00.000Z" });
    // The session clock is the latest user turn, so the interval is the month before it.
    const session = {
      id: "s1",
      entries: async () => [
        { id: "u1", sessionId: "s1", kind: "message", timestamp: CLOCK, message: { role: "user", content: [{ type: "text", text: "q" }] } },
      ],
    } as unknown as SessionContext;
    const recall = createLongTermMemoryTools({ memory, remember: fabric.remember, recall: fabric.recall, forget: fabric.forget })().find(
      (tool) => tool.name === "memory.recall",
    )!;
    const result = await recall.execute({ queries: ["what did we decide about the retry budget last month"] } as JsonObject, {
      ...context(),
      session,
    });
    assert.match(text(result), /time≈2026-10-01\.\.2026-10-31 from "last month"/);
    assert.match(text(result), /not a filter/);
    assert.deepEqual((result.value as { time?: { from?: string } }).time?.from, "2026-10-01T00:00:00.000Z");

    // Off, nothing is parsed or named.
    const off = createLongTermMemoryTools({
      memory,
      remember: fabric.remember,
      recall: fabric.recall,
      forget: fabric.forget,
      cues: { time: resolveTimeCueConfig(false) },
    })().find((tool) => tool.name === "memory.recall")!;
    assert.doesNotMatch(text(await off.execute({ query: "retry budget last month" }, { ...context("s2"), session })), /time≈/);

    // The tool reads the session's episode scope through the session tier port as data.
    let asked = 0;
    const scoped = createLongTermMemoryTools({
      memory,
      remember: fabric.remember,
      recall: async (query, options) => {
        asked += 1;
        assert.ok(options?.context?.includes("campaign"), "the scope text reaches recall as context terms");
        return fabric.recall(query, options);
      },
      forget: fabric.forget,
      session: {
        enabled: () => false,
        ids: async () => ({ records: [], unknown: [] }),
        query: async () => ({ found: false, hits: [], text: "" }) as never,
        page: async () => ({ text: "" }),
        scope: () => "Finish the campaign work.",
      },
    })().find((tool) => tool.name === "memory.recall")!;
    await scoped.execute({ query: "retry budget", tier: "ltm" }, { ...context("s3"), session });
    assert.equal(asked, 1);
  });
});
