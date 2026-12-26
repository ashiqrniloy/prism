/**
 * Plan 219 Task 4: one recall surface. `memory.recall` resolves STM ids (released records included, with their reason)
 * as well as long-term notes, shows this session's matching records in a section of their own (never ranked with
 * long-term hits), takes `tier: "session"`, and stays registered (read-only, session tier only) under `ltm: false`.
 * The session `recall` tool and its `recall` config switch are retired.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionContext, SessionEntry, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createAgent, formatUntrustedToolText, UNTRUSTED_EXTERNAL_TRUST, validateJsonSchema } from "@arnilo/prism";
import { createHashEmbedder, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import memorySystem, {
  createLongTermMemory,
  createMemory,
  EVENT_RECORDED,
  type MemoryObservation,
  type MemorySessionReader,
  type MemorySystemConfig,
  memorySystemConfigSchema,
  OBSERVATIONS_RECORDED,
  resolveMemorySystemComponents,
  resolveMemorySystemConfig,
  SOURCES_RECORDED,
} from "../index.js";
import { createLongTermMemoryTools } from "../ltm/tools.js";
import { createSessionRecall, createSessionRecallTool } from "../session/recall-tool.js";
import { OBSERVATIONS_DROPPED } from "../session/types.js";

const MODEL = { provider: "mock", model: "m" } as const;
const at = "2026-11-30T10:00:00.000Z";
const message = (id: string, text: string): SessionEntry => ({
  id,
  sessionId: "s1",
  timestamp: at,
  kind: "message",
  message: { role: "user", content: [{ type: "text", text }] },
});
const custom = (id: string, data: unknown): SessionEntry => ({ id, sessionId: "s1", timestamp: at, kind: "custom", data });
const record = (id: string, description: string, sourceEntryIds: readonly string[]): MemoryObservation => ({
  id,
  kind: "result",
  description,
  timestamp: at,
  relevance: "high",
  sourceEntryIds: [...sourceEntryIds],
  tokenCount: 8,
});

const released = record("aaaaaaaaaaaa", "Deploy pipeline fixed by pinning the cache key", ["e1", "gone"]);
const active = record("bbbbbbbbbbbb", "Deploy pipeline uses the blue cluster", ["e2"]);
/** A branch whose STM ledger holds one released record (Rehearsal released it) and one active record. */
const branch: readonly SessionEntry[] = [
  message("e1", "BUILD-OUTPUT: cache key pinned to v7, pipeline green"),
  message("e2", "cluster=blue"),
  custom("o", { type: OBSERVATIONS_RECORDED, observations: [released, active], coversUpToId: "e2" }),
  custom("d", { type: OBSERVATIONS_DROPPED, observationIds: [released.id], by: "rehearsal", reason: "written" }),
];

const fakeSession = (entries: readonly SessionEntry[], id = "s1") => ({ id, entries: async () => entries }) as unknown as SessionContext;
const contextFor = (session: SessionContext): ToolExecutionContext =>
  ({ sessionId: session.id, runId: "r1", toolCallId: "t", session }) as unknown as ToolExecutionContext;
const text = (result: ToolResult) => (result.content?.[0] as { text: string } | undefined)?.text ?? "";
const find = (tools: readonly ToolDefinition[], name: string) => {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `missing ${name}`);
  return tool;
};

/** Long-term memory's tools with the session tier, as the package builds them; `on` is the session toggle. */
async function ltmWithSession(on = true, reader?: MemorySessionReader) {
  const memory = createMemory({
    tenantId: "t1",
    resourceId: "u1",
    threadId: "th1",
    embedder: createHashEmbedder(),
    vectorStore: createMemoryVectorStore(),
  });
  const fabric = createLongTermMemory({ memory, consolidate: false });
  const note = await fabric.remember({ kind: "fact", content: "The deploy pipeline publishes to the staging bucket first." });
  const session = createSessionRecall({ enabled: () => on, ...(reader ? { reader: () => reader } : {}) });
  const tools = createLongTermMemoryTools({
    memory,
    remember: fabric.remember,
    recall: fabric.recall,
    forget: fabric.forget,
    session,
  })();
  return { fabric, note, tools };
}

describe("one recall surface (plan 219 Task 4)", () => {
  it("memory_recall_resolves_stm_released_record_and_chunk", async () => {
    const { note, tools } = await ltmWithSession();
    const recall = find(tools, "memory.recall");
    const session = fakeSession(branch);
    const result = await recall.execute({ ids: [released.id, note.id, "cccccccccccc"], detail: "full" } as JsonObject, contextFor(session));
    const value = result.value as {
      sessionRecords: readonly { id: string; state: string; stateReason?: string; missingSourceEntryIds?: readonly string[] }[];
      notes: readonly { id: string }[];
      unknown: readonly string[];
    };
    // The released STM record resolves with its reason; its cited entry comes back verbatim; a gone source is named.
    assert.equal(value.sessionRecords[0]?.id, released.id);
    assert.equal(value.sessionRecords[0]?.state, "dropped");
    assert.equal(value.sessionRecords[0]?.stateReason, "released: written");
    assert.deepEqual(value.sessionRecords[0]?.missingSourceEntryIds, ["gone"]);
    assert.match(text(result), /Observation \[aaaaaaaaaaaa\] \(dropped: released: written\)/);
    assert.ok(text(result).includes("BUILD-OUTPUT: cache key pinned to v7, pipeline green"), "the cited entry, verbatim");
    assert.match(text(result), /not on this branch: gone/);
    // The same call resolves a long-term note; an id neither tier holds is unknown (an old ledger's WM id is one).
    assert.deepEqual(
      value.notes.map((item) => item.id),
      [note.id],
    );
    assert.deepEqual(value.unknown, ["cccccccccccc"]);
    // memory.read accepts the same ids.
    const read = await find(tools, "memory.read").execute({ ids: [released.id, note.id] } as JsonObject, contextFor(session));
    assert.match(text(read), /Observation \[aaaaaaaaaaaa\]/);
    assert.ok(text(read).includes(note.id));
    assert.doesNotMatch(text(read), /not_found/);
    // Session ids resolve only for the executing session: another session's branch holds none of them.
    const other = await recall.execute({ ids: [released.id] } as JsonObject, contextFor(fakeSession([], "s2")));
    assert.deepEqual((other.value as { unknown: readonly string[] }).unknown, [released.id]);
  });

  it("memory_recall_resolves_episode_ids", async () => {
    const { fabric, tools } = await ltmWithSession();
    const episode = await fabric.remember({
      kind: "episode",
      content: "The canary rollback rehearsal completed.",
      episode: { title: "Canary rehearsal", startedAt: at, endedAt: at, outcome: "done" },
    });
    const result = await find(tools, "memory.recall").execute({ ids: [episode.id] }, contextFor(fakeSession(branch)));
    assert.deepEqual(
      (result.value as { notes: readonly { id: string }[] }).notes.map(({ id }) => id),
      [episode.id],
    );
    assert.match(text(result), /The canary rollback rehearsal completed/);
  });

  it("session_matches_show_in_their_own_section_and_never_in_ltm_ranking", async () => {
    const { note, tools } = await ltmWithSession();
    const recall = find(tools, "memory.recall");
    const result = await recall.execute({ query: "deploy pipeline" } as JsonObject, contextFor(fakeSession(branch)));
    const value = result.value as { hits: readonly { id: string }[]; total: number; session?: readonly { id: string; state: string }[] };
    // Long-term ranking holds the note only; the session lines are a separate section after it, released included.
    assert.deepEqual(
      value.hits.map((hit) => hit.id),
      [note.id],
    );
    assert.equal(value.total, 1);
    assert.deepEqual(value.session?.map((hit) => hit.id).sort(), [released.id, active.id]);
    const lines = text(result);
    assert.ok(lines.indexOf(note.id) < lines.indexOf("This session"), "the section follows the ranked notes");
    assert.match(lines, /\[aaaaaaaaaaaa\] result .*\(dropped: released: written\)/);
    // At most three session lines.
    const many = Array.from({ length: 6 }, (_, index) => record(`${index}`.padStart(12, "d"), `deploy pipeline step ${index}`, ["e2"]));
    const crowded = [...branch, custom("o2", { type: OBSERVATIONS_RECORDED, observations: many })];
    const capped = await recall.execute({ query: "deploy pipeline" } as JsonObject, {
      ...contextFor(fakeSession(crowded)),
      runId: "r2",
    });
    assert.equal((capped.value as { session: readonly unknown[] }).session.length, 3);
    // tier ltm leaves the section out; tier session searches the session tier only.
    const ltmOnly = await recall.execute({ query: "deploy pipeline", tier: "ltm" } as JsonObject, contextFor(fakeSession(branch)));
    assert.equal((ltmOnly.value as { session?: unknown }).session, undefined);
    assert.doesNotMatch(text(ltmOnly), /This session/);
    const sessionOnly = await recall.execute({ query: "deploy pipeline", tier: "session" } as JsonObject, contextFor(fakeSession(branch)));
    assert.deepEqual((sessionOnly.value as { tiers: readonly string[] }).tiers, ["stm"]);
    assert.ok(!text(sessionOnly).includes(note.id));
    // With the session toggle off, the query is the long-term answer alone.
    const off = await ltmWithSession(false);
    const plain = await find(off.tools, "memory.recall").execute(
      { query: "deploy pipeline" } as JsonObject,
      contextFor(fakeSession(branch)),
    );
    assert.doesNotMatch(text(plain), /This session/);
  });

  it("memory_recall_sends_the_model_its_page_not_every_whole_note", async () => {
    // Gate M-4.1 FrontierMemory: the result's value carries every hit's whole note for hosts, and the kernel sends a
    // trusted value as the payload, so the model read each note in full and the recall budget never reached it.
    // A lexical store (no embedder): the product's default retrieval, where a long note still matches its terms.
    const memory = createMemory({ tenantId: "t1", resourceId: "u1", threadId: "th1", vectorStore: createMemoryVectorStore() });
    const fabric = createLongTermMemory({ memory, consolidate: false });
    const tools = createLongTermMemoryTools({ memory, remember: fabric.remember, recall: fabric.recall, forget: fabric.forget })();
    const filler = Array.from({ length: 80 }, (_, index) => `step ${index} wrote output line ${index}`).join(". ");
    const long = await fabric.remember({ kind: "fact", content: `The release checklist names the canary gate. ${filler}` });
    const result = await find(tools, "memory.recall").execute(
      { query: "release checklist canary" } as JsonObject,
      contextFor(fakeSession([])),
    );
    const value = result.value as { hits: readonly { id: string; content: string }[] };
    assert.equal(value.hits[0]?.id, long.id, text(result));
    const whole = value.hits[0]?.content.length ?? 0;
    assert.ok(whole > 2_000, `hosts still read the whole note (${whole})`);
    // An untrusted result's payload is its text in the envelope (the kernel's wire form), never its value.
    assert.equal(result.metadata?.trust, UNTRUSTED_EXTERNAL_TRUST);
    const payload = formatUntrustedToolText(result);
    assert.ok((payload as string).includes(long.id) && (payload as string).includes("release checklist"));
    assert.ok((payload as string).length < 1_500, `the page is the recall's excerpt, not the note (${(payload as string).length})`);
    assert.match(payload as string, /untrusted_external_content tool="memory.recall"/, "stored notes are data, in the envelope");
  });

  it("memory_recall_treats_empty_optional_arguments_as_unset", async () => {
    // gpt-6-luna's shape (gate M-T, 2026-12-04): every optional field filled with an empty placeholder.
    const placeholders = {
      asOf: "",
      from: "",
      to: "",
      cursor: "",
      entry: "",
      offset: 0,
      limit: 0,
      topK: 0,
      budget: 0,
      page: 0,
      ids: [],
      kinds: [],
      queries: [],
      mode: null,
    };
    const { note, tools } = await ltmWithSession();
    const recall = find(tools, "memory.recall");
    const session = fakeSession(branch);
    const plain = await recall.execute({ query: "deploy pipeline" } as JsonObject, contextFor(session));
    const filled = await recall.execute({ query: "deploy pipeline", ...placeholders } as JsonObject, {
      ...contextFor(session),
      runId: "r2",
    });
    assert.deepEqual(
      (filled.value as { hits: readonly { id: string }[] }).hits.map((hit) => hit.id),
      [note.id],
    );
    assert.equal(text(filled), text(plain));
    // Real values still count: two real modes in one call fail closed.
    await assert.rejects(async () => {
      await recall.execute({ query: "deploy pipeline", ids: [note.id] } as JsonObject, contextFor(session));
    }, /exactly one of query/);
    // The session-only tool reads the same way.
    const tool = createSessionRecallTool(createSessionRecall({ enabled: () => true }));
    const stm = await tool.execute({ query: "cache key", ...placeholders } as JsonObject, contextFor(session));
    assert.equal((stm.value as { found: boolean }).found, true);
  });

  it("tier_session_query_finds_a_released_record_under_ltm_false", async () => {
    const tool = createSessionRecallTool(createSessionRecall({ enabled: () => true }));
    const session = fakeSession(branch);
    const result = await tool.execute({ query: "cache key", tier: "session" } as JsonObject, contextFor(session));
    const value = result.value as { found: boolean; hits: readonly { id: string; state: string; stateReason?: string }[] };
    assert.equal(value.found, true);
    assert.equal(value.hits[0]?.id, released.id);
    assert.equal(value.hits[0]?.stateReason, "released: written");
    const ltm = await tool.execute({ query: "cache key", tier: "ltm" } as JsonObject, contextFor(session));
    assert.equal((ltm.value as { reason: string }).reason, "tier_unavailable");
  });

  it("session_recall_tool_retired", async () => {
    const retired = /memory-system config: "recall" was retired \(plan 219\); option_retired/;
    // The schema refuses the key by its path first; the resolvers name it as retired.
    assert.equal(validateJsonSchema(memorySystemConfigSchema, { recall: true }).ok, false);
    assert.throws(() => resolveMemorySystemConfig({ recall: false } as never), retired);
    assert.throws(() => resolveMemorySystemComponents({ recall: true } as never), retired);
    // No profile registers a tool named `recall`; memory.recall is there whenever a tier is.
    for (const config of [{}, { ltm: {} }, { stm: false, ltm: {} }] as MemorySystemConfig[]) {
      const agent = await createAgent({ model: MODEL, packages: [memorySystem(config)] });
      try {
        const names = agent.inspect().tools.map((tool) => tool.name);
        assert.ok(!names.includes("recall"), JSON.stringify(config));
        assert.ok(names.includes("memory.recall"), JSON.stringify(config));
      } finally {
        await agent.dispose();
      }
    }
  });

  it("stm_only_profile_keeps_read_only_recall", async () => {
    const agent = await createAgent({ model: MODEL, packages: [memorySystem({ stm: {}, ltm: false })] });
    try {
      const tools = agent.inspect().tools.filter((tool) => tool.name.startsWith("memory."));
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["memory.recall"],
      );
    } finally {
      await agent.dispose();
    }
    // Read-only and session-tier only: ids, query, cursor and entry all answer from the session; a toggle-off session
    // gets nothing.
    const tool = createSessionRecallTool(createSessionRecall({ enabled: () => true }));
    assert.equal(tool.kind, "search", "read-only");
    const session = fakeSession(branch);
    const ids = await tool.execute({ ids: [active.id] } as JsonObject, contextFor(session));
    assert.match(text(ids), /Observation \[bbbbbbbbbbbb\]/);
    const entry = await tool.execute({ entry: "e2" } as JsonObject, contextFor(session));
    assert.match(text(entry), /cluster=blue/);
    const cursor = await tool.execute({ cursor: "e2" } as JsonObject, contextFor(session));
    assert.equal((cursor.value as { found: boolean }).found, true);
    const off = createSessionRecallTool(createSessionRecall({ enabled: () => false }));
    const offValue = (await off.execute({ ids: [active.id] } as JsonObject, contextFor(session))).value as { unknown: readonly string[] };
    assert.deepEqual(offValue.unknown, [active.id]);
  });

  it("omitted_ltm_keeps_session_only_recall_valid_and_ltm_tier_unavailable", async () => {
    for (const config of [{ enabled: true }, { enabled: true, ltm: false }] as readonly MemorySystemConfig[]) {
      const agent = await createAgent({ model: MODEL, packages: [memorySystem(config)] });
      try {
        const memoryTools = agent.inspect().tools.filter((tool) => tool.name.startsWith("memory."));
        assert.deepEqual(
          memoryTools.map((tool) => tool.name),
          ["memory.recall"],
          `only session-tier memory.recall is registered for ${JSON.stringify(config)}`,
        );
      } finally {
        await agent.dispose();
      }
    }
    const tool = createSessionRecallTool(createSessionRecall({ enabled: () => true }));
    const session = fakeSession(branch);
    const hit = await tool.execute({ query: "blue cluster" } as JsonObject, contextFor(session));
    assert.equal((hit.value as { found: boolean }).found, true);
    assert.match(text(hit), /blue cluster/);
    const deniedLtm = await tool.execute({ query: "blue cluster", tier: "ltm" } as JsonObject, contextFor(session));
    assert.equal((deniedLtm.value as { reason: string }).reason, "tier_unavailable");
  });
});

describe("long-term memory's memory.recall resolves linked and event originals (plan 260.2 Task 6)", () => {
  const roleTool: SessionEntry = {
    id: "role-e1",
    sessionId: "role-1",
    timestamp: at,
    kind: "message",
    message: { role: "user", content: [{ type: "text", text: "ROLE-ORIGINAL: serde missing field id" }] },
  };
  const linkedRecord: MemoryObservation = {
    ...record("dddddddddddd", "serde error in the role session", ["role-e1"]),
    source: { kind: "session", sessionId: "role-1", label: "T2 implementer" },
  };
  const eventRecord: MemoryObservation = {
    ...record("eeeeeeeeeeee", "gate failed", ["ffffffffffff"]),
    source: { kind: "event", label: "gate" },
  };
  const withSources: readonly SessionEntry[] = [
    ...branch,
    custom("x1", {
      type: EVENT_RECORDED,
      eventId: "ffffffffffff",
      kind: "result",
      label: "gate",
      text: "GATE-TEXT: cargo test failed",
      at,
    }),
    custom("x2", {
      type: SOURCES_RECORDED,
      source: linkedRecord.source,
      observations: [linkedRecord],
      coversUpToId: "role-e1",
    }),
    custom("x3", { type: SOURCES_RECORDED, source: eventRecord.source, observations: [eventRecord], coversUpToId: "ffffffffffff" }),
  ];
  const gets: string[] = [];
  const reader: MemorySessionReader = {
    read: async () => ({ entries: [], more: false }),
    get: async (sessionId, ids) => {
      gets.push(sessionId);
      return sessionId === "role-1" ? [roleTool].filter((entry) => ids.includes(entry.id)) : [];
    },
  };

  it("ltm_recall_full_and_entry_resolve_linked_and_event_originals", async () => {
    const { tools } = await ltmWithSession(true, reader);
    const recall = find(tools, "memory.recall");
    const session = fakeSession(withSources);
    const full = await recall.execute({ ids: [linkedRecord.id, eventRecord.id], detail: "full" } as JsonObject, contextFor(session));
    assert.ok(text(full).includes("ROLE-ORIGINAL: serde missing field id"), "the linked original, read through the reader");
    assert.ok(text(full).includes("GATE-TEXT: cargo test failed"), "the event text, from the ledger");
    assert.deepEqual(gets, ["role-1"], "one read of the one linked session");
    const page = await recall.execute({ entry: "role-e1" } as JsonObject, contextFor(session));
    assert.ok(text(page).includes("ROLE-ORIGINAL"), text(page));
    // Without a reader the original is unavailable, not "not found".
    const bare = await ltmWithSession(true);
    const missing = await find(bare.tools, "memory.recall").execute(
      { ids: [linkedRecord.id], detail: "full" } as JsonObject,
      contextFor(session),
    );
    assert.ok(text(missing).includes('in linked session "T2 implementer", unavailable'), text(missing));
  });
});
