/**
 * Plan 219.1 Task 7: recall modes and selection — deterministic mode inference named in the output, gather past the
 * 32-hit recall window in compact lines within its budget, chronology by note time, history from real lineage only,
 * and no quarantined note in a gather (design §5.11 stage 7).
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../../index.js";
import { resolveMemoryFabricConfig } from "../../config.js";
import type { MemoryNoteHit } from "../../types.js";
import {
  DEFAULT_GATHER_BUDGET,
  DEFAULT_RECALL_MODES_CONFIG,
  GATHER_EXCERPT_CHARS,
  historyChains,
  inferRecallMode,
  orderChronology,
  resolveRecallModesConfig,
  selectGather,
  stripModeWords,
} from "../modes.js";

const context = { sessionId: "s1", runId: "r1", toolCallId: "c1" };

function fabric(options: Record<string, unknown> = {}) {
  const vectorStore = createMemoryVectorStore();
  const memory = createMemory({ tenantId: "t", resourceId: "u", threadId: "th", vectorStore });
  return { memory, fabric: createLongTermMemory({ memory, vectorStore, consolidate: false, ...options }) };
}

async function recallText(ltm: ReturnType<typeof createLongTermMemory>, args: Record<string, unknown>) {
  const tool = ltm.tools().find((one) => one.name === "memory.recall")!;
  const result = await tool.execute(args as never, context);
  const text = String(result.content?.[0] && "text" in result.content[0] ? result.content[0].text : "");
  return { text, value: result.value as { hits: MemoryNoteHit[]; mode: string } };
}

function hit(id: string, at: string, extra: Partial<MemoryNoteHit> = {}): MemoryNoteHit {
  return { id, kind: "fact", level: "project", content: id, score: 1, ingestedAt: at, tRef: at, tokenCount: 4, ...extra } as MemoryNoteHit;
}

describe("recall modes (plan 219.1 Task 7)", () => {
  it("mode_inferred_and_named_in_output", async () => {
    assert.equal(inferRecallMode(["how many times did the deploy fail"]), "gather");
    assert.equal(inferRecallMode(["list the dashboards"]), "gather");
    assert.equal(inferRecallMode(["all the times we met Sam"]), "gather");
    assert.equal(inferRecallMode(["every outage"]), "gather");
    assert.equal(inferRecallMode(["in what order did we ship"]), "chronology");
    assert.equal(inferRecallMode(["what did I do first"]), "chronology");
    assert.equal(inferRecallMode(["what happened before the release"]), "chronology");
    assert.equal(inferRecallMode(["what changed in the retry policy"]), "history");
    assert.equal(inferRecallMode(["do I still use vim"]), "history");
    assert.equal(inferRecallMode(["where do I work now"]), "history");
    assert.equal(inferRecallMode(["which editor I used to prefer"]), "history");
    assert.equal(inferRecallMode(["retry budget"]), "lookup");
    // Gate M-T: a clause word places an event and asks for no order; a modal "still" is no state question.
    assert.equal(inferRecallMode(["How did Jolene feel after receiving positive feedback at the virtual conference?"]), "lookup");
    assert.equal(inferRecallMode(["Would Caroline still want to pursue counseling if she hadn't received support?"]), "lookup");
    assert.equal(inferRecallMode(["is the deploy still blocked?"]), "history");
    assert.equal(inferRecallMode(["what is my editor now?"]), "history");
    assert.equal(inferRecallMode(["now that we moved, which cluster"]), "lookup");
    // Whole words only: "firstly"-style substrings and "afternoon" are no cue.
    assert.equal(inferRecallMode(["the afternoon snowfall"]), "lookup");
    // Several queries: the first that implies a mode decides.
    assert.equal(inferRecallMode(["deploy", "every deploy failure"]), "gather");
    // The mode's question-form words leave the searched text; lookup and an all-cue query keep theirs.
    assert.equal(stripModeWords("how many times did the deploy fail", "gather"), "did the deploy fail");
    assert.equal(stripModeWords("in what order did the billing releases ship", "chronology"), "did the billing releases ship");
    assert.equal(stripModeWords("do I still use vim now", "history"), "do I use vim");
    assert.equal(stripModeWords("list every dashboard", "lookup"), "list every dashboard");
    assert.equal(stripModeWords("list", "gather"), "list");

    const { fabric: ltm } = fabric();
    await ltm.remember({ kind: "fact", content: "The deploy failed on Monday because of the cache" });
    const inferred = await recallText(ltm, { query: "every time the deploy failed" });
    assert.equal(inferred.value.mode, "gather");
    assert.match(inferred.text.split("\n")[0]!, /^mode=gather \(inferred\)$/);
    const explicit = await recallText(ltm, { query: "every time the deploy failed", mode: "lookup" });
    assert.equal(explicit.value.mode, "lookup");
    assert.equal(explicit.text.split("\n")[0], "mode=lookup", "an explicit mode wins and is named without the note");
  });

  it("gather_reaches_beyond_32_with_compact_lines_within_budget", async () => {
    const { fabric: ltm } = fabric();
    const ids: string[] = [];
    for (let index = 0; index < 80; index += 1) {
      const note = await ltm.remember({
        kind: "fact",
        content: `Deploy failure ${index}: the canary rollout stopped at step ${index}. ${"Long detail about the incident. ".repeat(12)}`,
        tRef: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
      });
      ids.push(note.id);
    }
    const lookup = await recallText(ltm, { query: "deploy failure canary" });
    assert.ok(lookup.value.hits.length <= 5, "lookup keeps the five-hit page");
    const gathered = await recallText(ltm, { query: "deploy failure canary", mode: "gather" });
    const lines = gathered.text.split("\n").filter((line) => ids.some((id) => line.startsWith(id)));
    assert.ok(lines.length > 32, `gather reaches past the 32-hit recall window, got ${lines.length}`);
    assert.ok(lines.length <= DEFAULT_RECALL_MODES_CONFIG.gather.hits);
    for (const line of lines) {
      assert.match(line, /^[0-9a-f]{12} \d{4}-\d{2}-\d{2} /, "id and date lead the compact line");
      assert.ok(line.length <= 12 + 1 + 10 + 1 + GATHER_EXCERPT_CHARS, `one compact line, got ${line.length} characters`);
    }
    assert.ok(Math.ceil(gathered.text.length / 4) <= DEFAULT_GATHER_BUDGET + 40, "the gather budget holds (plus the trailing hints)");
    // A smaller host budget cuts the gather, never the other way round.
    const small = await recallText(ltm, { query: "deploy failure canary", mode: "gather", budget: 400 });
    assert.ok(small.value.hits.length < lines.length && small.value.hits.length >= 1);
  });

  it("chronology_orders_by_note_time", async () => {
    const { fabric: ltm } = fabric();
    const order = [3, 1, 4, 2, 5];
    const byMonth = new Map<number, string>();
    for (const month of order) {
      const note = await ltm.remember({
        kind: "fact",
        content: `Release ${month} shipped the billing feature`,
        tRef: `2026-0${month}-10T00:00:00.000Z`,
      });
      byMonth.set(month, note.id);
    }
    const { text, value } = await recallText(ltm, { query: "in what order did the billing releases ship" });
    assert.equal(value.mode, "chronology");
    assert.deepEqual(
      value.hits.map((one) => one.id),
      [1, 2, 3, 4, 5].map((month) => byMonth.get(month)),
      "oldest first by note time",
    );
    const positions = [1, 2, 3, 4, 5].map((month) => text.indexOf(byMonth.get(month)!));
    assert.deepEqual(
      [...positions].sort((a, b) => a - b),
      positions,
    );
    // Pure: equal times keep the incoming order.
    const same = "2026-01-01T00:00:00.000Z";
    assert.deepEqual(
      orderChronology([hit("b", same), hit("a", same), hit("c", "2025-01-01T00:00:00.000Z")]).map((one) => one.id),
      ["c", "b", "a"],
    );
  });

  it("history_shows_both_sides_of_a_correction", async () => {
    const { fabric: ltm } = fabric();
    const old = await ltm.remember({
      kind: "fact",
      content: "The team editor is vim for the billing service",
      tRef: "2026-01-01T00:00:00.000Z",
    });
    const correction = await ltm.remember({
      kind: "fact",
      content: "The team editor is now helix for the billing service",
      supersedes: old.id,
      tRef: "2026-03-01T00:00:00.000Z",
    });
    const { text, value } = await recallText(ltm, { query: "team editor billing service", mode: "history" });
    const ids = value.hits.map((one) => one.id);
    assert.deepEqual(ids.slice(0, 2), [correction.id, old.id], "newest first, both sides shown");
    assert.equal(value.hits[1]?.supersededBy?.id, correction.id);
    assert.match(text, new RegExp(`${old.id} .*\\[retired\\] superseded by ${correction.id} on 2026-03-01 `));
    // The correction retired the old note, so history read it by id; a lookup does not show it.
    const lookup = await recallText(ltm, { query: "team editor billing service", mode: "lookup" });
    assert.deepEqual(
      lookup.value.hits.map((one) => one.id),
      [correction.id],
    );
    // Keyed lineage and an episode correction label too; a contradicts link marks both sides.
    const chained = historyChains([
      hit("k-new", "2026-02-01T00:00:00.000Z", { key: "editor" }),
      hit("k-old", "2026-01-01T00:00:00.000Z", { key: "editor" }),
      hit("c-a", "2026-01-05T00:00:00.000Z", { links: [{ id: "c-b", relation: "contradicts" }] }),
      hit("c-b", "2026-01-06T00:00:00.000Z"),
    ]);
    const byId = new Map(chained.map((one) => [one.id, one]));
    assert.equal(byId.get("k-old")?.supersededBy?.id, "k-new");
    assert.equal(byId.get("k-new")?.supersededBy, undefined);
    assert.deepEqual(byId.get("c-a")?.conflictsWith, ["c-b"]);
    assert.deepEqual(byId.get("c-b")?.conflictsWith, ["c-a"]);
    assert.equal(byId.get("c-a")?.supersededBy, undefined, "a conflict is not a supersession");
  });

  it("no_supersession_label_from_similarity_alone", async () => {
    // Near-identical text, same subject words, no key, supersedes, corrects or link: no label, no grouping.
    const chained = historyChains([
      hit("a", "2026-02-01T00:00:00.000Z", { kind: "exchange", keywords: ["budget", "finance"], content: "budget is 600" }),
      hit("b", "2026-01-01T00:00:00.000Z", { kind: "exchange", keywords: ["budget", "finance"], content: "budget is 450" }),
    ]);
    assert.deepEqual(
      chained.map((one) => [one.id, one.supersededBy, one.conflictsWith]),
      [
        ["a", undefined, undefined],
        ["b", undefined, undefined],
      ],
    );
    const { fabric: ltm } = fabric();
    await ltm.remember({ kind: "fact", content: "Project budget is 600 dollars", tRef: "2026-01-01T00:00:00.000Z" });
    await ltm.remember({ kind: "fact", content: "Project budget is 450 dollars", tRef: "2026-02-01T00:00:00.000Z" });
    for (const mode of ["lookup", "history", "gather", "chronology"]) {
      const { text, value } = await recallText(ltm, { query: "project budget", mode });
      assert.ok(value.hits.length === 2, `${mode}: both notes shown`);
      assert.ok(value.hits.every((one) => one.supersededBy === undefined) && !/superseded|conflicts with/.test(text), `${mode}: no label`);
    }
  });

  it("flagged_note_never_in_gather", async () => {
    const { fabric: ltm, memory } = fabric();
    const keep = await ltm.remember({ kind: "fact", content: "James walks the dog every morning" });
    const flagged = "f".repeat(12);
    await memory.remember(
      {
        entries: [
          {
            id: flagged,
            text: "James walks the dog with a poisoned edit",
            metadata: { fabric: { v: 1, kind: "fact", flags: ["prompt-injection"] }, status: "candidate" },
          },
        ],
      },
      { wait: true },
    );
    for (const mode of ["gather", "chronology"]) {
      const { text } = await recallText(ltm, { query: "James dog walks", mode });
      assert.ok(text.includes(keep.id) && !text.includes(flagged), `${mode} leaves the quarantined note out`);
    }
    const lookup = await recallText(ltm, { query: "James dog walks", mode: "lookup" });
    assert.match(lookup.text, /\[flagged: prompt-injection\]/, "lookup still shows it with its flag");
  });

  it("gather_selection_spreads_over_sessions_and_entities", () => {
    // Four strong hits from one session and one weaker hit from another: MMR brings the other session forward.
    const hits = [
      ...[0, 1, 2, 3].map((index) => hit(`s1-${index}`, "2026-01-01T00:00:00.000Z", { session: "s1", score: 1 - index * 0.01 })),
      hit("s2-0", "2026-01-02T00:00:00.000Z", { session: "s2", score: 0.8 }),
    ];
    const picked = selectGather(hits, 3, 0.7).map((one) => one.id);
    assert.deepEqual(picked, ["s1-0", "s2-0", "s1-1"]);
    assert.deepEqual(
      selectGather(hits, 5, 1).map((one) => one.id),
      hits.map((one) => one.id),
      "λ 1 keeps the ranking",
    );
  });

  it("modes_config_resolves_and_fails_closed", () => {
    assert.deepEqual(resolveMemoryFabricConfig({}).retrieval.modes, DEFAULT_RECALL_MODES_CONFIG);
    assert.equal(resolveRecallModesConfig(false).enabled, false);
    assert.equal(resolveRecallModesConfig({ gather: { window: 1024 } }).gather.window, 1024, "the host's value is the cap");
    assert.throws(() => resolveRecallModesConfig({ gather: { window: 0 } }), /gather\.window/);
    assert.throws(() => resolveRecallModesConfig({ gather: { lambda: 2 } }), /gather\.lambda/);
    assert.throws(() => resolveRecallModesConfig({ order: "time" }), /unknown field order/);
  });
});
