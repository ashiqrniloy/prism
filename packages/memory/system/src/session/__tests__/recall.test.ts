import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { SessionEntry, ToolExecutionContext } from "@arnilo/prism";
import { type MemoryObservation, OBSERVATIONS_RECORDED } from "../../index.js";
import {
  RECALL_PAGE_CUT_MARKER,
  recallObservationalMemory,
  recallObservationalMemoryBranchPage,
  recallObservationalMemoryQuery,
} from "../recall.js";
import { OBSERVATIONS_DROPPED } from "../types.js";
import { sessionRecallTool } from "./helpers.js";

const source: SessionEntry = {
  id: "m1",
  sessionId: "s1",
  timestamp: "2026-06-20T00:00:00.000Z",
  kind: "message",
  message: { role: "user", content: [{ type: "text", text: "Prefer the shortest path; token secret-value" }] },
};
const observation: MemoryObservation = {
  id: "aaaaaaaaaaaa",
  kind: "statement",
  description: "User prefers shortest path.",
  timestamp: source.timestamp,
  relevance: "high",
  sourceEntryIds: [source.id, "missing"],
  tokenCount: 5,
};
/** A working-memory item as an old ledger (before plan 218.4) holds it. */
const WM_RECORDED = "memory.session.wm.recorded";
const reflection = {
  id: "bbbbbbbbbbbb",
  kind: "summary",
  text: "Prefer minimal package-only changes.",
  relevance: "medium",
  citedIds: [observation.id],
  tokenCount: 5,
};

function custom(id: string, data: unknown): SessionEntry {
  return { id, sessionId: "s1", timestamp: source.timestamp, kind: "custom", data };
}

describe("observational memory recall", () => {
  it("observational_memory_recall_observation_returns_current_branch_sources", () => {
    const result = recallObservationalMemory(
      [source, custom("o", { type: OBSERVATIONS_RECORDED, observations: [observation] })],
      observation.id,
      ["secret-value"],
      { detail: "full" },
    );
    assert.equal(result.found, true);
    assert.equal(result.kind, "observation");
    assert.deepEqual(
      result.sourceEntries?.map((entry) => entry.id),
      [source.id],
    );
    assert.deepEqual(result.missingSourceEntryIds, ["missing"]);
    assert.doesNotMatch(result.text, /secret-value/);
  });

  it("observational_memory_recall_invalid_or_missing_id_fails_closed", () => {
    assert.deepEqual(recallObservationalMemory([], "not-an-id").reason, "invalid_id");
    assert.deepEqual(recallObservationalMemory([], "cccccccccccc").reason, "unknown_id");
  });

  it("observational_memory_recall_reports_dropped_observation", () => {
    const result = recallObservationalMemory(
      [
        source,
        custom("o", { type: OBSERVATIONS_RECORDED, observations: [observation] }),
        custom("d", { type: OBSERVATIONS_DROPPED, observationIds: [observation.id] }),
      ],
      observation.id,
    );

    assert.equal(result.found, true);
    assert.equal(result.dropped, true);
    assert.match(result.text, /dropped/);
  });

  it("observational_memory_branch_page_pages_backward_and_forward", () => {
    const m = (id: string, text: string): SessionEntry => ({
      id,
      sessionId: "s1",
      timestamp: source.timestamp,
      kind: "message",
      message: { role: "user", content: [{ type: "text", text }] },
    });
    const entries = [m("m1", "one"), m("m2", "two"), m("m3", "three"), m("m4", "four")];
    const backward = recallObservationalMemoryBranchPage(entries, { cursor: "m3", limit: 2, direction: "backward" });
    assert.equal(backward.found, true);
    assert.deepEqual(
      backward.entries.map((entry) => entry.id),
      ["m2", "m3"],
    );
    assert.equal(backward.nextCursor, "m1");

    const forward = recallObservationalMemoryBranchPage(entries, { cursor: "m2", limit: 2, direction: "forward" });
    assert.deepEqual(
      forward.entries.map((entry) => entry.id),
      ["m2", "m3"],
    );
    assert.equal(forward.nextCursor, "m4");
  });

  it("observational_memory_branch_page_fails_closed_for_missing_or_invalid_cursor", () => {
    const entries = [source];
    assert.equal(recallObservationalMemoryBranchPage(entries, { cursor: "" }).reason, "invalid_cursor");
    assert.equal(recallObservationalMemoryBranchPage(entries, { cursor: "missing" }).reason, "cursor_not_found");
    assert.equal(
      recallObservationalMemoryBranchPage([source, custom("x", { type: OBSERVATIONS_RECORDED, observations: [] })], {
        cursor: "x",
      }).reason,
      "cursor_not_message",
    );
    assert.equal(recallObservationalMemoryBranchPage(entries, { cursor: "m1", limit: 10_000 }).reason, "limit_exceeded");
  });
});

describe("recall query over the session tiers (plan 218.2 Task 7)", () => {
  const at = "2026-11-15T10:00:00.000Z";
  const record = (id: string, description: string, kind: MemoryObservation["kind"] = "result"): MemoryObservation => ({
    id,
    kind,
    description,
    timestamp: at,
    relevance: "medium",
    sourceEntryIds: [source.id],
    tokenCount: 5,
  });
  const discarded = record("cccccccccccc", "Retry maxAttempts set to 5 after the interrupted upload.");
  const active = record("dddddddddddd", "Upload interrupted twice on the CI runner.", "error");
  const ledgerEntries = (sessionId = "s1"): SessionEntry[] =>
    [
      { type: OBSERVATIONS_RECORDED, observations: [discarded, active] },
      { type: WM_RECORDED, items: [reflection] },
      { type: "memory.session.observations.tombstoned", observationIds: [discarded.id], reason: "wm discard finished", at },
    ].map((data, index) => ({ ...custom(`q${index}`, data), sessionId }));

  // Plan 218.4 Task 3: an old ledger's tombstone is ignored, so the record WM discarded is an active hit.
  it("query_finds_a_record_an_old_ledger_tombstoned_as_active", () => {
    const result = recallObservationalMemoryQuery(ledgerEntries(), { query: "retry maxAttempts interrupted", limit: 8 });
    assert.equal(result.found, true);
    assert.equal(result.hits[0]?.id, discarded.id, "full coverage ranks first");
    assert.equal(result.hits[0]?.state, "active");
    assert.equal(result.hits[0]?.stateReason, undefined);
    assert.match(result.text, /\[cccccccccccc\] result 2026-11-15T10:00:00\.000Z \(active\): Retry maxAttempts/);
    assert.deepEqual(
      result.hits.map((hit) => [hit.id, hit.state]),
      [
        [discarded.id, "active"],
        [active.id, "active"],
      ],
    );
  });

  it("query_searches_stm_records_only_and_reports_no_match_with_the_tiers", () => {
    // An old ledger's WM item text is not searched.
    assert.equal(recallObservationalMemoryQuery(ledgerEntries(), { query: "minimal package changes" }).reason, "no_match");
    assert.equal(recallObservationalMemory(ledgerEntries(), reflection.id).reason, "unknown_id");
    const none = recallObservationalMemoryQuery(ledgerEntries(), { query: "kubernetes helm" });
    assert.equal(none.found, false);
    assert.equal(none.reason, "no_match");
    assert.match(none.text, /searched STM records, dropped ones included/);
    assert.deepEqual(none.tiers, ["stm"]);
    assert.equal(recallObservationalMemoryQuery(ledgerEntries(), { query: "the of" }).reason, "invalid_query");
    assert.equal(recallObservationalMemoryQuery(ledgerEntries(), { query: "retry", limit: 0 }).reason, "limit_exceeded");
  });

  // Plan 219.1 Task 3: the session tier uses the shared analyzer, so a Chinese or Japanese record is found by its words.
  it("query_finds_a_chinese_or_japanese_record_by_its_words", () => {
    const zh = record("eeeeeeeeeeee", "我们决定把重试预算设为三次，超过以后直接报警。");
    const ja = record("ffffffffffff", "再試行の予算は三回までと決めました。");
    const entries = [{ ...custom("zh", { type: OBSERVATIONS_RECORDED, observations: [discarded, zh, ja] }), sessionId: "s1" }];
    const chinese = recallObservationalMemoryQuery(entries, { query: "重试预算是多少？" });
    assert.equal(chinese.found, true);
    assert.equal(chinese.hits[0]?.id, zh.id);
    const japanese = recallObservationalMemoryQuery(entries, { query: "予算は何回？" });
    assert.equal(japanese.found, true);
    assert.equal(japanese.hits[0]?.id, ja.id);
  });

  it("recall_entry_answer_carries_the_page_once", async () => {
    // Plan 218.3 Task 12 (Session-Bench): the model receives the tool's value, and an entry page carried its content
    // twice (content and text), ~33K characters for a 16 KB page; three in one turn overflowed W = 32K.
    const long: SessionEntry = { ...source, id: "long", message: { role: "user", content: [{ type: "text", text: "q".repeat(60_000) }] } };
    const tool = sessionRecallTool();
    const session = { id: "s1", entries: async () => [long] };
    const result = await tool.execute({ entry: "long" } as never, { toolCallId: "t", session } as unknown as ToolExecutionContext);
    const size = Buffer.byteLength(JSON.stringify(result.value));
    assert.ok(size <= 16_384 + 512, `entry answer of ${size} bytes`);
    assert.match((result.value as { text: string }).text, /q{100}/);
  });

  it("cursor_summary_page_stays_within_the_page_bytes", () => {
    // Plan 218.3 Task 12 (Session-Bench, W = 32K): a cursor page at the default summary detail rendered every message
    // whole (~180K characters for twelve 60K tool results), over the window on its own; full detail was already paged.
    const big: SessionEntry[] = Array.from({ length: 12 }, (_, index) => ({
      id: `b${index}`,
      sessionId: "s1",
      timestamp: source.timestamp,
      kind: "message",
      message: { role: "tool", toolCallId: `c${index}`, name: "get_config", content: [{ type: "text", text: "z".repeat(60_000) }] },
    })) as SessionEntry[];
    const page = recallObservationalMemoryBranchPage(big, { cursor: "b11", limit: 12 }, [], { pageBytes: 16_384 });
    assert.equal(page.found, true);
    assert.ok(Buffer.byteLength(page.text) <= 16_384, `summary page of ${Buffer.byteLength(page.text)} bytes`);
    // A cut page says how to read one entry whole.
    assert.ok(page.text.endsWith(RECALL_PAGE_CUT_MARKER));
  });

  it("query_answer_stays_within_the_page_bytes", () => {
    // Plan 218.3 Task 12 (Session-Bench, W = 32K): a query matching many long records answered ~200K characters, over
    // the window on its own; every other recall mode was already paged.
    const many: MemoryObservation[] = Array.from({ length: 100 }, (_, index) => ({
      ...observation,
      id: index.toString(16).padStart(12, "c"),
      description: `deploy note ${index} ${"detail ".repeat(300)}`,
    }));
    const entries = [source, custom("om", { type: OBSERVATIONS_RECORDED, observations: many, coversUpToId: "m1" })];
    const result = recallObservationalMemoryQuery(entries, { query: "deploy note", limit: 100 }, [], { pageBytes: 16_384 });
    assert.equal(result.found, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16_384, `answer of ${Buffer.byteLength(JSON.stringify(result))} bytes`);
    assert.ok(result.hits.length >= 1 && result.hits.length < 100);
    assert.match(result.text, /more record\(s\) match/);
  });

  it("query_output_is_redacted_with_the_session_secrets", () => {
    const leaky = record("eeeeeeeeeeee", "Deploy token tok-12345 rotated");
    const entries = [custom("x", { type: OBSERVATIONS_RECORDED, observations: [leaky] })];
    const result = recallObservationalMemoryQuery(entries, { query: "deploy token" }, ["tok-12345"]);
    assert.equal(result.found, true);
    assert.doesNotMatch(result.text, /tok-12345/);
    assert.doesNotMatch(JSON.stringify(result.hits), /tok-12345/);
  });

  it("recall_requires_exactly_one_of_id_cursor_query", async () => {
    const tool = sessionRecallTool();
    const session = { id: "s1", entries: async () => ledgerEntries() };
    const run = async (args: Record<string, unknown>) =>
      (await tool.execute(args as never, { toolCallId: "t", session } as unknown as ToolExecutionContext)).value as {
        found: boolean;
        reason?: string;
      };
    for (const args of [{}, { id: discarded.id, query: "retry" }, { cursor: "m1", query: "retry" }, { id: discarded.id, cursor: "m1" }]) {
      assert.equal((await run(args)).reason, "invalid_request", JSON.stringify(args));
    }
    assert.equal((await run({ query: "retry maxAttempts" })).found, true);
    assert.equal((await run({ id: discarded.id })).found, true);
  });

  it("query_reads_only_the_executing_session", async () => {
    const tool = sessionRecallTool();
    // Session s2's branch holds no memory records; s1's records are not reachable from it.
    const other = { id: "s2", entries: async () => [{ ...source, sessionId: "s2" }] };
    const result = (
      await tool.execute(
        { query: "retry maxAttempts" } as never,
        {
          toolCallId: "t",
          session: other,
        } as unknown as ToolExecutionContext,
      )
    ).value as { found: boolean; reason?: string };
    assert.equal(result.found, false);
    assert.equal(result.reason, "no_match");
    const own = (
      await tool.execute(
        { query: "retry maxAttempts" } as never,
        {
          toolCallId: "t",
          session: { id: "s1", entries: async () => ledgerEntries() },
        } as unknown as ToolExecutionContext,
      )
    ).value as { found: boolean };
    assert.equal(own.found, true);
  });

  it("recall_tool_description_has_no_wm_text", () => {
    const tool = sessionRecallTool();
    const text = JSON.stringify({ description: tool.description, parameters: tool.parameters });
    assert.doesNotMatch(text, /working memory|discarded|\bWM\b/i);
    assert.match(
      tool.description ?? "",
      /query \(search terms over this session's record descriptions, records no longer shown included; returns ids/,
    );
  });
});
