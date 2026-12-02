import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "@arnilo/prism";
import { foldObservationalMemoryLedger, type MemoryObservation, OBSERVATIONS_RECORDED } from "../../index.js";
import { buildObservationalMemoryProjection, createFoldedMemoryDetails } from "../projection.js";
import { recallObservationalMemory } from "../recall.js";
import { renderObservationalMemory } from "../render.js";
import { FOLDED_MEMORY, foldedMemoryFromEntry, isMemoryId, isMemoryObservation, OBSERVATIONS_DROPPED } from "../types.js";

const obs: MemoryObservation = {
  id: "aaaaaaaaaaaa",
  kind: "statement",
  description: "User prefers minimal diffs.",
  timestamp: "2026-06-20T00:00:00.000Z",
  relevance: "high",
  sourceEntryIds: ["m1"],
  tokenCount: 6,
};
/** A working-memory item as an old ledger (before plan 218.4) holds it. */
const WM_RECORDED = "memory.session.wm.recorded";
const reflection = {
  id: "bbbbbbbbbbbb",
  kind: "summary",
  text: "Keep implementation package-only.",
  relevance: "medium",
  citedIds: [obs.id],
  tokenCount: 5,
};

function entry(id: string, data?: unknown, kind: SessionEntry["kind"] = "custom"): SessionEntry {
  return { id, sessionId: "s1", timestamp: "2026-06-20T00:00:00.000Z", kind, data };
}

describe("observational memory ledger", () => {
  it("observational_memory_validates_memory_ids_and_records", () => {
    assert.equal(isMemoryId("abcdef123456"), true);
    assert.equal(isMemoryId("ABCDEF123456"), false);
    assert.equal(isMemoryObservation(obs), true);
    assert.equal(isMemoryObservation({ ...obs, description: "two\nlines" }), false);
  });

  it("ledger_without_new_fields_reads_unchanged", () => {
    // Plan 218.2 Task 2: a record written before `status`, `corrects`, `durable` and `resolves` folds, renders and
    // validates as before; a record with them keeps them; a malformed field fails the record.
    const signalled: MemoryObservation = {
      ...obs,
      id: "cccccccccccc",
      kind: "outcome",
      description: "Retries fixed; 35 tests pass",
      status: "passed",
      resolves: ["dddddddddddd"],
    };
    const ledger = foldObservationalMemoryLedger([
      entry("o", { type: OBSERVATIONS_RECORDED, observations: [obs, signalled], coversUpToId: "m1" }),
    ]);
    assert.deepEqual(ledger.observations, [obs, signalled]);
    assert.match(renderObservationalMemory([obs]), /\(high\) statement: User prefers minimal diffs\./);
    assert.match(renderObservationalMemory([signalled]), /outcome \(passed\): Retries fixed/);
    for (const bad of [{ status: "green" }, { corrects: false }, { durable: "always" }, { resolves: ["not-an-id"] }])
      assert.equal(isMemoryObservation({ ...obs, ...bad }), false, JSON.stringify(bad));
    assert.equal(isMemoryObservation({ ...obs, durable: "preference", corrects: true }), true);
  });

  it("observational_memory_fold_ignores_invalid_unknown_entries", () => {
    const ledger = foldObservationalMemoryLedger([
      entry("x", { type: "other", observations: [obs] }),
      entry("o", { type: OBSERVATIONS_RECORDED, observations: [obs, { ...obs, id: "bad" }], coversUpToId: "m1" }),
      entry("dup", { type: OBSERVATIONS_RECORDED, observations: [{ ...obs, description: "changed" }] }),
      entry("r", { type: WM_RECORDED, items: [reflection], coversUpToId: "o" }),
      entry("d", { type: OBSERVATIONS_DROPPED, observationIds: [obs.id], coversUpToId: "r" }),
    ]);

    assert.equal(ledger.observations[0]?.description, obs.description);
    assert.equal("wmItems" in ledger, false);
    assert.deepEqual(ledger.droppedObservationIds, [obs.id]);
    assert.equal(ledger.latestObservationCoverageId, "m1");
  });

  it("observational_memory_fold_reads_a_package_log_record_off_the_branch", () => {
    // `state.log` keeps records as `package_state` entries whose payload is `data.value`; a consumer
    // that only has the branch (the memory fabric) must fold the same ledger `SessionLog.entries` returns.
    const recorded = entry(
      "ps1",
      {
        schemaVersion: 1,
        package: "arnilo:prism-memory-system",
        key: "memory.session.ledger",
        op: "append",
        value: { type: OBSERVATIONS_RECORDED, observations: [obs], coversUpToId: "m1" },
      },
      "package_state",
    );
    const reflected = entry(
      "ps2",
      {
        schemaVersion: 1,
        package: "arnilo:prism-memory-system",
        key: "memory.session.ledger",
        op: "append",
        value: { type: WM_RECORDED, items: [reflection], coversUpToId: "m1" },
      },
      "package_state",
    );
    const ledger = foldObservationalMemoryLedger([entry("m1", undefined, "message"), recorded, reflected]);
    assert.deepEqual(ledger.observations, [obs]);
    assert.equal(ledger.latestObservationCoverageId, "m1");

    // A `set` state value is not a log record, even when it is shaped like one.
    const setState = entry(
      "ps3",
      {
        schemaVersion: 1,
        package: "other",
        key: "memory.session.ledger",
        op: "set",
        value: { type: OBSERVATIONS_RECORDED, observations: [{ ...obs, id: "cccccccccccc" }] },
      },
      "package_state",
    );
    assert.deepEqual(foldObservationalMemoryLedger([setState]).observations, []);

    // A branch fold maps entries through `recordData`, so an entry with no `data` contributes a bare
    // `undefined`. The fold skips it instead of reading `.kind` off it.
    assert.deepEqual(foldObservationalMemoryLedger([undefined, null, 0, "x"]).observations, []);
  });

  it("observational_memory_projection_tracks_visible_full_and_folded_details", () => {
    const folded = createFoldedMemoryDetails({ observations: [obs], droppedObservationIds: [] }, true);
    const projection = buildObservationalMemoryProjection([
      entry("m1", undefined, "message"),
      entry("c", { throughEntryId: "m1", memory: folded }, "compaction"),
    ]);

    assert.equal(projection.folded?.type, FOLDED_MEMORY);
    assert.equal(projection.folded?.fullFold, true);
    assert.deepEqual(projection.observations, [obs]);
  });

  it("observational_memory_render_includes_observations_and_recall_guidance", () => {
    const rendered = renderObservationalMemory([obs], ["secret-value"]);
    assert.match(rendered, /call memory\.recall with ids/);
    assert.match(rendered, /\[aaaaaaaaaaaa\]/);
    assert.doesNotMatch(rendered, /secret-value/);
  });

  it("invalidated source ids drop observations and recall content", () => {
    const recorded = entry("o", { type: OBSERVATIONS_RECORDED, observations: [obs] });
    const projection = buildObservationalMemoryProjection([recorded], undefined, { invalidatedIds: ["m1"] });
    assert.deepEqual(projection.observations, []);
    assert.ok(projection.droppedObservationIds.includes(obs.id));
    const recalled = recallObservationalMemory([recorded], obs.id, [], { invalidatedIds: ["m1"] });
    assert.equal(recalled.reason, "revoked");
    assert.doesNotMatch(recalled.text, /minimal diffs/);
  });

  // Plan 218.4 Task 3 (decision 2): a ledger written while working memory ran folds; its WM records, tombstones and
  // scope steps are ignored, and a record WM tombstoned is back on the STM surface.
  it("old_ledger_with_wm_records_folds_and_resumes", () => {
    const second: MemoryObservation = { ...obs, id: "cccccccccccc", description: "Ran the suite; 12 pass", sourceEntryIds: ["m2"] };
    const ledger = foldObservationalMemoryLedger([
      { type: OBSERVATIONS_RECORDED, observations: [obs, second], coversUpToId: "m2" },
      { type: WM_RECORDED, items: [reflection], processedIds: [second.id], supersededItemIds: [] },
      {
        type: "memory.session.observations.tombstoned",
        observationIds: [second.id],
        reason: `wm summarize ${reflection.id}`,
        at: "2026-06-20T00:02:00.000Z",
      },
      { type: "memory.session.scope.step", step: 1, status: "finished", source: "wm", at: "2026-06-20T00:02:00.000Z" },
    ]);
    assert.deepEqual(
      ledger.observations.map((record) => record.id),
      [obs.id, second.id],
    );
    assert.deepEqual(Object.keys(ledger).sort(), [
      "droppedObservationIds",
      "latestDropCoverageId",
      "latestObservationCoverageId",
      "observations",
      "unrehearsedObservations",
    ]);
    const block = renderObservationalMemory(ledger.observations, { advertiseRecall: false });
    assert.match(block, /Ran the suite; 12 pass/);
    assert.doesNotMatch(block, /package-only|Working memory/);
    // Recall finds the once-tombstoned record as an active one.
    const recalled = recallObservationalMemory([], second.id, [], { ledger });
    assert.equal(recalled.state, "active");
    assert.doesNotMatch(recalled.text, /tombstoned/);
  });

  it("folded_details_v2_reads_and_v3_has_no_wm_items", () => {
    const v3 = createFoldedMemoryDetails({ observations: [obs], droppedObservationIds: [] });
    assert.equal(v3.version, 3);
    assert.equal("wmItems" in v3, false);
    const v2 = { type: FOLDED_MEMORY, version: 2, fullFold: false, observations: [obs], wmItems: [reflection], droppedObservationIds: [] };
    const compaction = entry("c", { throughEntryId: "m1", memory: v2 }, "compaction");
    assert.equal(foldedMemoryFromEntry(compaction)?.version, 2);
    const projection = buildObservationalMemoryProjection([entry("m1", undefined, "message"), compaction]);
    assert.deepEqual(projection.observations, [obs]);
    assert.equal("wmItems" in projection, false);
    assert.throws(() => foldedMemoryFromEntry(entry("c1", { memory: { ...v2, version: 1 } }, "compaction")), /retired/);
  });
});
