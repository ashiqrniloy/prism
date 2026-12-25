/**
 * Plan 260.2 Task 4: link sessions and observe them now (Clay's request A1–A4, A6, A7). A conductor session links a role
 * session that another agent writes into the same store; `memory:session:observe` records the role session's entries
 * into the conductor's STM under the role's label, with the role session's own coverage, never the conductor's.
 */
import { describe, expect, it } from "bun:test";
import {
  createMemorySessionStore,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  providerDone,
  providerToolCall,
  type SessionContext,
  type SessionEntry,
  type SessionLog,
  type ToolCallContent,
  toolCallContent,
} from "@arnilo/prism";
import { foldObservationalMemoryLedger, MemorySessionLinkError, type MemorySessionReader, SOURCES_RECORDED } from "../../index.js";
import type { LtmRehearsalPort } from "../../ltm/rehearsal-write.js";
import { resolveMemorySystemConfig } from "../config.js";
import { createObservationalFlush } from "../flush.js";
import { resolveSourceSettings } from "../sources.js";
import { BOUNDARY_RECORDED, OBSERVATIONS_RECORDED, type RehearsalReport } from "../types.js";
import { clientFor } from "./helpers.js";
import { type Harness, harness, LABEL, must, type Script, settle, storeReader, userText } from "./linked-harness.js";

const typeOf = (value: JsonValue) => (value as { type?: string }).type;
const linkedOf = (ledger: ReturnType<typeof foldObservationalMemoryLedger>) => ledger.observations.filter((item) => item.source);

describe("linked sessions: link and observe (plan 260.2 Task 4)", () => {
  it("linked_tool_error_observed_with_label", async () => {
    const h = await harness();
    try {
      await h.roleRun("role-1", "fail it");
      const roleEntries = await h.store.list("role-1");
      const toolEntry = roleEntries.find((entry) => entry.kind === "message" && entry.message?.role === "tool");
      expect(toolEntry).toBeDefined();

      expect(await h.link({ sessionId: "role-1", label: LABEL })).toMatchObject({ ok: true, linked: true, sources: 1 });
      const observed = await h.observe();
      expect(observed).toMatchObject({ ok: true, sources: [{ label: LABEL, sessionId: "role-1", pending: false }] });
      const [report] = observed.sources as { entries: number; observations: number }[];
      expect(must(report).entries).toBe(roleEntries.length);
      expect(must(report).observations).toBeGreaterThan(0);

      const ledger = await h.ledger();
      const error = linkedOf(ledger).find((item) => item.kind === "error");
      expect(error).toMatchObject({ source: { kind: "session", sessionId: "role-1", label: LABEL } });
      expect(must(error).sourceEntryIds).toContain(must(toolEntry).id);
      expect(must(error).description).toContain("serde");
      // The batch went in as a source record with its own coverage, never as the conductor's own batch.
      const records = await h.records();
      const batches = records.filter((record) => typeOf(record) === SOURCES_RECORDED);
      expect(batches.length).toBeGreaterThan(0);
      expect(ledger.sourceCoverage).toEqual({ "role-1": must(roleEntries.at(-1)).id });
      for (const record of records.filter((item) => typeOf(item) === OBSERVATIONS_RECORDED))
        expect(JSON.stringify(record)).not.toContain("role-1");
      // A7: the package event names the source.
      const event = h.events.find((item) => item.name === "memory.session.sources.observed");
      expect(event?.data).toMatchObject({ source: { kind: "session", label: LABEL }, pending: false });
      // The STM batch is led by the context line naming the label.
      expect(h.script.stmRequests.some((text) => text.includes(`entries of the linked session "${LABEL}"`))).toBe(true);
      // The view renders the label.
      const view = (await h.owner.commands.run("memory:session:view", {}, { session: h.conductor })) as { text: string };
      expect(view.text).toContain(`[${LABEL}]`);
    } finally {
      await h.dispose();
    }
  });

  it("unlinked_session_never_read", async () => {
    const h = await harness();
    try {
      await h.roleRun("role-1", "fail it");
      await h.roleRun("role-2", "build it");
      await h.observe();
      expect(h.reads).toEqual([]);
      await h.link({ sessionId: "role-1", label: LABEL });
      await h.observe();
      expect(new Set(h.reads)).toEqual(new Set(["role-1"]));
      expect(await h.link({ sessionId: "role-1", label: LABEL, active: false })).toMatchObject({ ok: true, linked: false, sources: 0 });
      const before = h.reads.length;
      await h.roleRun("role-1", "build it");
      await h.observe();
      expect(h.reads.length).toBe(before);
      // The records already written stay.
      expect(linkedOf(await h.ledger()).length).toBeGreaterThan(0);
    } finally {
      await h.dispose();
    }
  });

  it("relink_updates_label_and_unchanged_link_appends_nothing", async () => {
    const h = await harness();
    try {
      await h.roleRun("role-1", "fail it");
      await h.link({ sessionId: "role-1", label: LABEL });
      const count = (await h.records()).length;
      await h.link({ sessionId: "role-1", label: LABEL });
      expect((await h.records()).length).toBe(count);
      await h.link({ sessionId: "role-1", label: "T6 reviewer" });
      expect((await h.ledger()).links).toMatchObject([{ sessionId: "role-1", label: "T6 reviewer", active: true }]);
    } finally {
      await h.dispose();
    }
  });

  describe("named refusals, from the command and the service", () => {
    const both = async (h: Harness, args: JsonObject, code: string) => {
      expect(await h.link(args)).toMatchObject({ ok: false, reason: code });
      const error = await must(h.service().link)(await h.context(), args as never).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MemorySessionLinkError);
      expect((error as MemorySessionLinkError).code).toBe(code as never);
    };

    it("link_without_reader_refuses", async () => {
      const h = await harness({ reader: false });
      try {
        await both(h, { sessionId: "role-1", label: LABEL }, "reader_missing");
        expect((await h.ledger()).links).toBeUndefined();
      } finally {
        await h.dispose();
      }
    });

    it("link_unreachable_refuses", async () => {
      const failing: MemorySessionReader = {
        read: async () => {
          throw new Error("role-9 is not readable");
        },
        get: async () => [],
      };
      const h = await harness({ reader: failing });
      try {
        await both(h, { sessionId: "role-9", label: LABEL }, "source_unreachable");
        expect((await h.ledger()).links).toBeUndefined();
      } finally {
        await h.dispose();
      }
    });

    it("link_label_too_long_refuses", async () => {
      const h = await harness({ config: { enabled: true, stm: { triggerTokens: 1 }, sources: { labelBytes: 8 } } });
      try {
        await both(h, { sessionId: "role-1", label: "123456789" }, "invalid_input");
        await both(h, { sessionId: "role-1", label: "two\nlines" }, "invalid_input");
        await both(h, { sessionId: "", label: "ok" }, "invalid_input");
        await both(h, { sessionId: "x".repeat(257), label: "ok" }, "invalid_input");
        await both(h, { sessionId: "conductor", label: "ok" }, "invalid_input");
      } finally {
        await h.dispose();
      }
    });

    it("link_limit_refuses", async () => {
      const h = await harness({ config: { enabled: true, stm: { triggerTokens: 1 }, sources: { maxLinks: 1 } } });
      try {
        await h.roleRun("role-1", "fail it");
        await h.roleRun("role-2", "build it");
        expect(await h.link({ sessionId: "role-1", label: "one" })).toMatchObject({ ok: true });
        await both(h, { sessionId: "role-2", label: "two" }, "too_many_links");
        // Re-linking a linked session, and linking after an unlink, stay inside the bound.
        expect(await h.link({ sessionId: "role-1", label: "one again" })).toMatchObject({ ok: true, sources: 1 });
        await h.link({ sessionId: "role-1", label: "one", active: false });
        expect(await h.link({ sessionId: "role-2", label: "two" })).toMatchObject({ ok: true, sources: 1 });
      } finally {
        await h.dispose();
      }
    });

    it("link_memory_off_refuses", async () => {
      const h = await harness({ config: { enabled: false, stm: { triggerTokens: 1 } } });
      try {
        await both(h, { sessionId: "role-1", label: LABEL }, "session_memory_off");
        expect(await h.observe()).toMatchObject({ ok: false, reason: "session_memory_off" });
      } finally {
        await h.dispose();
      }
    });
  });

  it("tiny_budget_reports_cut_and_pending", async () => {
    const h = await harness({
      config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, sources: { maxBytesPerPass: 256, maxEntriesPerPass: 2 } },
    });
    try {
      await h.roleRun("role-1", `please ${"x".repeat(600)} and fail it`);
      await h.link({ sessionId: "role-1", label: LABEL });
      const observed = await h.observe();
      expect(observed).toMatchObject({ ok: true, sources: [{ label: LABEL, pending: true }] });
      const [report] = observed.sources as { cutEntries: number; cutBytes: number; entries: number }[];
      expect(must(report).cutEntries).toBeGreaterThan(0);
      expect(must(report).cutBytes).toBeGreaterThan(0);
      expect(must(report).entries).toBeLessThanOrEqual(2);
      const status = await h.status();
      expect(status.sources).toMatchObject([{ label: LABEL, pending: true, active: true }]);
      const [row] = status.sources as { cutBytes: number; cutEntries: number; observedEntries: number }[];
      expect(must(row).cutBytes).toBeGreaterThan(0);
      expect(must(row).cutEntries).toBeGreaterThan(0);
      expect(String(status.text)).toContain(`Linked sessions: ${LABEL}`);
      expect(h.events.find((item) => item.name === "memory.session.sources.observed")?.data).toMatchObject({ pending: true });
      // Each later pass takes the next slice, and no call throws.
      for (let pass = 0; pass < 10 && (await h.status()).sources !== undefined; pass++) {
        const next = await h.observe();
        expect(next.ok).toBe(true);
        if (!must((next.sources as { pending: boolean }[])[0]).pending) break;
      }
      const total = await h.store.list("role-1");
      expect((await h.ledger()).sourceCoverage?.["role-1"]).toBe(must(total.at(-1)).id);
      expect(await h.observe({})).toMatchObject({ ok: true, started: true });
    } finally {
      await h.dispose();
    }
  });

  it("failing_reader_reports_last_error", async () => {
    let fail = false;
    const store = createMemorySessionStore();
    const inner = storeReader(store);
    const reader: MemorySessionReader = {
      read: async (id, options) => {
        if (fail) throw new Error("store offline for role-1");
        return inner.read(id, options);
      },
      get: inner.get,
    };
    const h = await harness({ store, reader });
    try {
      await h.roleRun("role-1", "fail it");
      await h.link({ sessionId: "role-1", label: LABEL });
      fail = true;
      await h.conductor.run("build it please");
      await settle(h);
      const ownBefore = (await h.ledger()).observations.filter((item) => !item.source).length;
      const observed = await h.observe();
      expect(observed).toMatchObject({ ok: true, sources: [{ label: LABEL, pending: true, error: "store offline for role-1" }] });
      const ledger = await h.ledger();
      expect(ledger.sourceCoverage).toBeUndefined();
      expect(ownBefore).toBeGreaterThan(0);
      expect(await h.status()).toMatchObject({ sources: [{ lastError: "store offline for role-1", pending: true }] });
      // The own pass ran; recovery picks the source up where it stood.
      fail = false;
      expect(await h.observe()).toMatchObject({ sources: [{ pending: false }] });
      const status = await h.status();
      expect(must((status.sources as { lastError?: string }[])[0]).lastError).toBeUndefined();
    } finally {
      await h.dispose();
    }
  });

  it("linked_task_state_discarded_and_no_boundaries", async () => {
    const h = await harness({ config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0, boundaries: true } } });
    try {
      await h.roleRun("role-1", "plan the fix and fail it");
      await h.link({ sessionId: "role-1", label: LABEL });
      await h.observe();
      const ledger = await h.ledger();
      expect(ledger.taskState).toBeUndefined();
      const records = await h.records();
      const batches = records.filter((record) => typeOf(record) === SOURCES_RECORDED) as { taskStateSkipped?: number }[];
      expect(batches.reduce((sum, batch) => sum + (batch.taskStateSkipped ?? 0), 0)).toBeGreaterThan(0);
      const roleIds = new Set((await h.store.list("role-1")).map((entry) => entry.id));
      for (const boundary of records.filter((record) => typeOf(record) === BOUNDARY_RECORDED))
        expect(roleIds.has((boundary as { entryId: string }).entryId)).toBe(false);
      expect(ledger.boundaries ?? []).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("linked_records_in_context_block", async () => {
    const h = await harness({
      config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, context: { keepRecentTokens: 1 } },
    });
    try {
      await h.roleRun("role-1", "fail it");
      await h.conductor.run("build it");
      await settle(h);
      await h.link({ sessionId: "role-1", label: LABEL });
      await h.observe();
      await h.conductor.compact();
      await settle(h);
      const before = h.script.mainRequests.length;
      await h.conductor.run("hello");
      const request = JSON.stringify(h.script.mainRequests[before]);
      expect(request).toContain(`[${LABEL}]`);
      expect(request).toContain("Linked batch");
    } finally {
      await h.dispose();
    }
  });

  it("owner_coverage_and_cut_points_untouched", async () => {
    const scenario = async (withLink: boolean) => {
      const h = await harness({
        config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, context: { keepRecentTokens: 1 } },
      });
      try {
        await h.roleRun("role-1", "fail it");
        await h.roleRun("role-1", "build it");
        await h.conductor.run("build it");
        await settle(h);
        // Both runs make the same observe calls (each runs the session's own pass too); only the link differs.
        if (withLink) await h.link({ sessionId: "role-1", label: LABEL });
        await h.observe();
        await h.conductor.run("say hello");
        await settle(h);
        await h.observe();
        const ledger = await h.ledger();
        const entries = await h.conductor.entries();
        const roleIds = new Set((await h.store.list("role-1")).map((entry) => entry.id));
        // `latestObservationCoverageId` names an owner entry, never a linked one.
        expect(roleIds.has(ledger.latestObservationCoverageId ?? "")).toBe(false);
        expect(entries.some((entry) => entry.id === ledger.latestObservationCoverageId)).toBe(true);
        const result = await h.conductor.compact();
        await settle(h);
        const after = await h.conductor.entries();
        const compaction = after.filter((entry) => entry.kind === "compaction").at(-1);
        const messageText = (entry: SessionEntry | undefined) => JSON.stringify(entry?.message ?? null);
        const ownMessages = (list: readonly SessionEntry[]) => list.filter((entry) => entry.kind === "message").map(messageText);
        const byId = new Map(entries.map((entry) => [entry.id, entry]));
        const firstKept = (compaction?.data as { firstKeptEntryId?: string } | undefined)?.firstKeptEntryId;
        return {
          compacted: (result as { compacted?: boolean }).compacted ?? compaction !== undefined,
          // Owner messages are compared by content: entry ids are random per run (Task 1 finding 1).
          kept: ownMessages(after.slice(after.indexOf(must(compaction)) + 1)),
          firstKept: firstKept === undefined ? undefined : messageText(byId.get(firstKept)),
          lastCovered: messageText(
            [...entries.slice(0, entries.findIndex((entry) => entry.id === ledger.latestObservationCoverageId) + 1)]
              .reverse()
              .find((entry) => entry.kind === "message"),
          ),
          linked: linkedOf(ledger).length,
        };
      } finally {
        await h.dispose();
      }
    };
    const without = await scenario(false);
    const withLinked = await scenario(true);
    expect(withLinked.linked).toBeGreaterThan(0);
    expect(without.linked).toBe(0);
    expect(withLinked.compacted).toBe(without.compacted);
    expect(withLinked.kept).toEqual(without.kept);
    expect(withLinked.firstKept).toEqual(without.firstKept);
    expect(withLinked.lastCovered).toEqual(without.lastCovered);
  });

  it("observe_in_flight_folds_linked", async () => {
    let release!: () => void;
    const script: Script = { stmRequests: [], mainRequests: [] };
    const h = await harness({ script });
    try {
      await h.roleRun("role-1", "fail it");
      await h.link({ sessionId: "role-1", label: LABEL });
      script.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // A turn starts the session's own pass, held in its STM call.
      await h.conductor.run("build it");
      for (let attempt = 0; attempt < 200 && !(await h.status()).inFlight; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect((await h.status()).inFlight).toBe(true);
      expect(await h.observe()).toMatchObject({ ok: true, skipped: "in_flight" });
      expect(linkedOf(await h.ledger())).toEqual([]);
      script.gate = undefined;
      release();
      await settle(h);
      // The follow-up pass observed the linked tail.
      const ledger = await h.ledger();
      expect(linkedOf(ledger).length).toBeGreaterThan(0);
      expect(ledger.sourceCoverage?.["role-1"]).toBe(must((await h.store.list("role-1")).at(-1)).id);
    } finally {
      await h.dispose();
    }
  });

  it("service_observe_and_link_match_the_commands", async () => {
    const h = await harness();
    try {
      await h.roleRun("role-1", "fail it");
      const service = h.service();
      const session = await h.context();
      expect(await must(service.link)(session, { sessionId: "role-1", label: LABEL })).toEqual({ linked: true, sources: 1 });
      const result = await must(service.observe)(session, { wait: true });
      expect(result.sources).toMatchObject([{ label: LABEL, pending: false }]);
      expect(await must(service.observe)(session)).toEqual({ started: true });
      await settle(h);
    } finally {
      await h.dispose();
    }
  });
});

/** The flush with a fake LTM port and a fake reader, for Rehearsal's view of linked records. */
describe("Rehearsal and linked records (owner decision 2026-12-20)", () => {
  it("rehearsal_judges_linked_records", async () => {
    const linked: SessionEntry[] = [
      {
        id: "l1",
        sessionId: "role",
        kind: "message",
        timestamp: "2026-12-01T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "Linked request about the parser" }] },
      },
      {
        id: "l2",
        sessionId: "role",
        kind: "message",
        timestamp: "2026-12-01T10:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Linked answer about the parser" }] },
      },
    ] as SessionEntry[];
    const data: JsonValue[] = [];
    data.push({ type: "memory.session.link.recorded", sessionId: "role", label: LABEL, active: true, at: "2026-12-01T10:00:00.000Z" });
    const log = {
      entries: () => data,
      append: async (_session: unknown, value: JsonValue) => {
        data.push(value);
      },
    } as unknown as SessionLog<JsonValue>;
    const session = { id: "owner", entries: async () => [] } as unknown as SessionContext;
    const judged: string[] = [];
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        if (request.messages.some((message) => message.role === "tool")) return yield providerDone();
        const prompt = userText(request);
        if ((request.tools ?? []).some((tool) => tool.name === "record_event")) {
          const ids = [...prompt.matchAll(/\] \[(l\d)\] /g)].map((match) => must(match[1]));
          for (const [index, id] of ids.entries())
            yield providerToolCall(
              call("record_event", { kind: "statement", description: `Linked fact ${id}`, sourceEntryIds: [id] }, `r${index}`),
            );
        } else {
          judged.push(prompt);
          yield providerToolCall(call("judge", { release: [{ n: 1, reason: "done" }] }, "j"));
        }
        yield providerDone();
      },
    };
    const writer: LtmRehearsalPort = { projectContext: () => "", write: async () => ({ ok: true, id: "000000000abc" }) };
    const config = resolveMemorySystemConfig(
      { stm: { triggerTokens: 1, verbatimUserChars: 0 }, rehearsal: { triggerTokens: 1 } },
      { rehearsal: true },
    );
    const reports: RehearsalReport[] = [];
    const flush = createObservationalFlush({
      log,
      config,
      readState: () => ({ enabled: true }),
      onStatus: () => {},
      clientFor: () => clientFor(provider),
      writer: () => writer,
      onRehearsal: (_session, report) => reports.push(report),
      sources: {
        settings: resolveSourceSettings(undefined),
        reader: () => ({
          read: async () => ({ entries: linked, more: false }),
          get: async () => [],
        }),
      },
    });
    const result = await flush.flush(session, { sources: true });
    expect(result.sources).toMatchObject([{ label: LABEL, observations: 2 }]);
    // The backstop counted the linked records and judged them.
    expect(reports.map((report) => report.trigger)).toEqual(["backstop"]);
    expect(must(reports[0]).judged).toBe(2);
    expect(judged.join("\n")).toContain("Linked fact l1");
    expect(result.dropped).toBe(1);
  });
});

function call(name: string, args: Record<string, unknown>, id: string): ToolCallContent {
  return toolCallContent(id, name, args as never);
}
