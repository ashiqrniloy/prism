/**
 * Plan 260.2 Task 3: source-aware ledger types (no behavior yet). Linked-session and recorded-event batches have their
 * own record type, `memory.session.sources.recorded`, which 0.16.0's fold skips; an `observations.recorded` record
 * never carries a source observation, so the owner's coverage, task state and boundaries never see one.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, type SessionEntry, validateJsonSchema } from "@arnilo/prism";
import memorySystem, {
  EVENT_RECORDED,
  foldObservationalMemoryLedger,
  MEMORY_SESSION_READER_SERVICE,
  MemorySessionLinkError,
  type MemorySessionReader,
  MemorySystemError,
  memorySystemConfigSchema,
  resolveMemorySystemComponents,
  SESSION_LINK_RECORDED,
  SOURCES_RECORDED,
} from "../../index.js";
import { unscannedEntries } from "../coverage-helpers.js";
import { ownObservations } from "../ledger.js";
import { DEFAULT_SOURCE_SETTINGS, resolveSourceSettings } from "../sources.js";
import {
  BOUNDARY_RECORDED,
  EPISODE_ENDED,
  isMemoryObservation,
  type MemoryObservation,
  NOTES_RECALLED,
  OBSERVATIONS_DROPPED,
  OBSERVATIONS_RECORDED,
  OBSERVATIONS_REPEATED,
  REHEARSAL_RECORDED,
  TASK_STATE_RECORDED,
} from "../types.js";

const AT = "2026-12-01T10:00:00.000Z";
const observation = (id: string, extra: Partial<MemoryObservation> = {}): MemoryObservation => ({
  id,
  kind: "result",
  description: `event ${id}`,
  timestamp: AT,
  relevance: "medium",
  sourceEntryIds: ["e1"],
  tokenCount: 3,
  ...extra,
});
const linked = { kind: "session", sessionId: "role-1", label: "T6 implementer" } as const;
const event = { kind: "event", label: "gate" } as const;
const message = (id: string): SessionEntry =>
  ({
    id,
    sessionId: "owner",
    kind: "message",
    timestamp: AT,
    message: { role: "user", content: [{ type: "text", text: id }] },
  }) as SessionEntry;

/** An owner ledger as 0.16.0 wrote it: no record carries a source. */
const ownLedger = [
  { type: OBSERVATIONS_RECORDED, observations: [observation("aaaaaaaaaaa1"), observation("aaaaaaaaaaa2")], coversUpToId: "e2" },
  { type: TASK_STATE_RECORDED, taskState: { id: "bbbbbbbbbbb1", goal: "Ship", sourceEntryIds: ["e1"] } },
  { type: BOUNDARY_RECORDED, reason: "task_state", entryId: "e1", recordId: "bbbbbbbbbbb1", at: AT },
  { type: OBSERVATIONS_REPEATED, observationId: "aaaaaaaaaaa1", count: 2, sourceEntryIds: ["e2"] },
  { type: OBSERVATIONS_DROPPED, observationIds: ["aaaaaaaaaaa2"], by: "rehearsal", reason: "done" },
];

describe("source-aware ledger (plan 260.2 Task 3)", () => {
  it("old_ledger_reads_as_own_branch", () => {
    const ledger = foldObservationalMemoryLedger(ownLedger);
    assert.deepEqual(ledger, {
      observations: [{ ...observation("aaaaaaaaaaa1"), count: 2 }, observation("aaaaaaaaaaa2")],
      boundaries: [{ reason: "task_state", entryId: "e1", recordId: "bbbbbbbbbbb1", at: AT }],
      droppedObservationIds: ["aaaaaaaaaaa2"],
      dropReasons: { aaaaaaaaaaa2: "released: done" },
      taskState: { id: "bbbbbbbbbbb1", goal: "Ship", sourceEntryIds: ["e1"] },
      unrehearsedObservations: true,
      latestObservationCoverageId: "e2",
      latestDropCoverageId: undefined,
    });
    // No source field appears on a ledger without source records.
    for (const key of ["sourceCoverage", "eventCoverage", "links", "events"]) assert.ok(!(key in ledger), `${key} absent`);
    assert.deepEqual(ownObservations(ledger), [{ ...observation("aaaaaaaaaaa1"), count: 2 }]);
  });

  it("source_record_never_moves_own_coverage", () => {
    const ledger = foldObservationalMemoryLedger([
      ...ownLedger,
      {
        type: SOURCES_RECORDED,
        source: linked,
        observations: [observation("ccccccccccc1", { source: linked, sourceEntryIds: ["x9"] })],
        coversUpToId: "x9",
        taskStateSkipped: 1,
      },
      { type: SOURCES_RECORDED, source: event, observations: [observation("ccccccccccc2", { source: event })], coversUpToId: "ev1" },
      // An `observations.recorded` observation that carries a source is skipped, and so are a source batch's
      // observations whose source is missing or differs from the batch's.
      { type: OBSERVATIONS_RECORDED, observations: [observation("ddddddddddd1", { source: linked })] },
      {
        type: SOURCES_RECORDED,
        source: linked,
        observations: [observation("ddddddddddd2"), observation("ddddddddddd3", { source: event })],
      },
    ]);
    assert.equal(ledger.latestObservationCoverageId, "e2", "the owner's coverage is its own");
    assert.deepEqual(ledger.sourceCoverage, { "role-1": "x9" });
    assert.equal(ledger.eventCoverage, "ev1");
    assert.deepEqual(ledger.taskState?.id, "bbbbbbbbbbb1");
    assert.equal(ledger.boundaries?.length, 1);
    assert.deepEqual(
      ledger.observations.map((item) => item.id),
      ["aaaaaaaaaaa1", "aaaaaaaaaaa2", "ccccccccccc1", "ccccccccccc2"],
    );
    assert.deepEqual(
      ownObservations(ledger).map((item) => item.id),
      ["aaaaaaaaaaa1"],
    );
    // The next own pass resumes after e2, never from 0.
    const branch = ["e1", "e2", "e3", "e4"].map(message);
    assert.deepEqual(
      unscannedEntries(branch, ledger.latestObservationCoverageId).map((entry) => entry.id),
      ["e3", "e4"],
    );
  });

  it("downgrade_reader_ignores_source_records", () => {
    // The record types 0.16.0's `foldObservationalMemoryLedger` reads (pinned from `ledger.ts` at v0.16.0).
    const read016 = new Set([
      OBSERVATIONS_RECORDED,
      OBSERVATIONS_DROPPED,
      OBSERVATIONS_REPEATED,
      TASK_STATE_RECORDED,
      BOUNDARY_RECORDED,
      EPISODE_ENDED,
      REHEARSAL_RECORDED,
      NOTES_RECALLED,
      "memory.session.folded",
    ]);
    const appended = [SOURCES_RECORDED, SESSION_LINK_RECORDED, EVENT_RECORDED];
    assert.deepEqual(appended, ["memory.session.sources.recorded", "memory.session.link.recorded", "memory.session.event.recorded"]);
    for (const type of appended) assert.ok(!read016.has(type), `${type} is outside 0.16.0's fold`);
    // A ledger of source records alone folds to nothing an older reader would take as its own.
    const ledger = foldObservationalMemoryLedger([
      { type: SESSION_LINK_RECORDED, sessionId: "role-1", label: "T6 implementer", active: true, at: AT },
      { type: SOURCES_RECORDED, source: linked, observations: [observation("ccccccccccc1", { source: linked })], coversUpToId: "x9" },
    ]);
    assert.equal(ledger.latestObservationCoverageId, undefined);
    assert.deepEqual(ownObservations(ledger), []);
  });

  it("links_and_events_fold_in_ledger_order", () => {
    const ledger = foldObservationalMemoryLedger([
      { type: SESSION_LINK_RECORDED, sessionId: "role-1", label: "T6", active: true, at: AT },
      { type: SESSION_LINK_RECORDED, sessionId: "role-2", label: "T7", active: true, at: AT },
      { type: SESSION_LINK_RECORDED, sessionId: "role-1", label: "T6 implementer", active: false, at: "2026-12-01T11:00:00.000Z" },
      {
        type: EVENT_RECORDED,
        eventId: "eeeeeeeeeee1",
        key: "buildlog:4812",
        kind: "result",
        label: "gate",
        text: "T6 gate failed",
        at: AT,
      },
      { type: EVENT_RECORDED, eventId: "eeeeeeeeeee1", kind: "result", label: "gate", text: "a copy", at: AT },
      { type: EVENT_RECORDED, eventId: "eeeeeeeeeee2", kind: "error", label: "gate", text: "T7 gate failed", at: AT },
      // Invalid records are skipped, never trusted; a stored event's id is `eventId` (an `id` beside `kind` reads as an entry).
      { type: EVENT_RECORDED, id: "eeeeeeeeeee4", kind: "result", label: "gate", text: "x", at: AT },
      { type: SESSION_LINK_RECORDED, sessionId: "", label: "x", active: true, at: AT },
      { type: EVENT_RECORDED, eventId: "eeeeeeeeeee3", kind: "rumour", label: "gate", text: "x", at: AT },
    ]);
    assert.deepEqual(ledger.links, [
      { sessionId: "role-1", label: "T6 implementer", active: false, at: "2026-12-01T11:00:00.000Z" },
      { sessionId: "role-2", label: "T7", active: true, at: AT },
    ]);
    assert.deepEqual(
      ledger.events?.map((item) => [item.id, item.key, item.text]),
      [
        ["eeeeeeeeeee1", "buildlog:4812", "T6 gate failed"],
        ["eeeeeeeeeee2", undefined, "T7 gate failed"],
      ],
    );
  });

  it("invalid_source_record_skipped", () => {
    const valid = observation("ccccccccccc1", { source: linked });
    assert.equal(isMemoryObservation(valid), true);
    assert.equal(isMemoryObservation(observation("ccccccccccc2", { source: event })), true);
    const invalid = [
      { ...linked, label: "x".repeat(65) },
      { ...linked, label: "two\nlines" },
      { ...linked, label: "" },
      { ...linked, sessionId: "" },
      { ...linked, sessionId: "s".repeat(257) },
      { kind: "rumour", label: "gate" },
      { kind: "event", label: "gate", sessionId: "role-1" },
      "role-1",
    ];
    for (const source of invalid) assert.equal(isMemoryObservation({ ...valid, source }), false, JSON.stringify(source));
    const ledger = foldObservationalMemoryLedger(
      invalid.map((source, index) => ({
        type: SOURCES_RECORDED,
        source: linked,
        observations: [{ ...observation(`fffffffffff${index}`), source }],
      })),
    );
    assert.deepEqual(ledger.observations, []);
  });

  it("sources_config_needs_stm", async () => {
    assert.throws(
      () => resolveMemorySystemComponents({ stm: false, sources: {} }),
      (error: unknown) =>
        error instanceof MemorySystemError && error.code === "memory_system_component_missing" && /"sources"/.test(error.message),
    );
    assert.doesNotThrow(() => resolveMemorySystemComponents({ sources: {} }));
    assert.doesNotThrow(() => resolveMemorySystemComponents({ stm: false }));
    // Through the kernel: an omitted `sources` is not materialised from defaults, so `stm: false` alone still loads.
    await (await createAgent({ model: "mock/m", packages: [memorySystem({ stm: false })] })).dispose();
    await assert.rejects(
      createAgent({ model: "mock/m", packages: [memorySystem({ stm: false, sources: { maxLinks: 2 } })] }),
      /memory_system_component_missing: memory-system "sources" needs "stm"/,
    );
  });

  it("sources_config_schema_and_defaults", () => {
    assert.equal(validateJsonSchema(memorySystemConfigSchema, { sources: { maxLinks: 4, maxBytesPerPass: 1024 } }).ok, true);
    assert.equal(validateJsonSchema(memorySystemConfigSchema, { sources: { context: true } }).ok, false, "no context switch");
    assert.equal(validateJsonSchema(memorySystemConfigSchema, { sources: { maxLinks: 0 } }).ok, false);
    assert.deepEqual(resolveSourceSettings(undefined), DEFAULT_SOURCE_SETTINGS);
    assert.deepEqual(DEFAULT_SOURCE_SETTINGS, {
      maxLinks: 64,
      maxEntriesPerPass: 200,
      maxBytesPerPass: 262_144,
      labelBytes: 64,
      eventTextBytes: 2_048,
      maxPendingEvents: 256,
    });
    assert.equal(resolveSourceSettings({ maxLinks: 2 }).maxLinks, 2);
    assert.throws(() => resolveSourceSettings({ maxLinks: 1.5 }), /sources\.maxLinks/);
  });

  it("reader_port_and_link_error_exported", async () => {
    assert.equal(MEMORY_SESSION_READER_SERVICE, "memory.system.sessionReader");
    const reader: MemorySessionReader = {
      read: async () => ({ entries: [], more: false }),
      get: async () => [],
    };
    assert.deepEqual(await reader.read("role-1", { limit: 1 }), { entries: [], more: false });
    const error = new MemorySessionLinkError("reader_missing", "no memory.system.sessionReader service");
    assert.equal(error.code, "reader_missing");
    assert.equal(error.name, "MemorySessionLinkError");
    assert.match(error.message, /^reader_missing: /);
  });
});
