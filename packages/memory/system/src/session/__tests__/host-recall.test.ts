/**
 * Plan 260.2 Task 6: host-run recall (Clay's request Part C, A4 recall). `memory:session:recall` and
 * `memory.system.recall()` answer the session tier's `memory.recall` arguments for a named session with the tool's own
 * text, read-only. Records from linked sessions resolve their originals through the host's reader; records from recorded
 * events resolve to the stored event text.
 */
import { describe, expect, it } from "bun:test";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type SessionEntry,
  type SessionStore,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { MemorySessionLinkError, type MemorySessionReader } from "../../index.js";
import { isEligibleObservationSourceEntry } from "../coverage-helpers.js";
import { DEFAULT_RECALL_PAGE_BYTES } from "../limits.js";
import { type Harness, harness, MODEL, must, SERDE_ERROR, scriptedProvider, settle, storeReader } from "./linked-harness.js";

const LABEL = "T2 implementer";
const UNKNOWN_ID = "c03a9e771f20";
const BIG_BYTES = 60 * 1_024;

/** The tool's answer (its `value`) when the conductor's own agent runs `memory.recall` with `args`. */
async function toolAnswer(h: Harness, args: JsonObject): Promise<{ readonly text: string } & JsonObject> {
  const tool = h.tool("memory.recall");
  const result = await tool.execute(args, { toolCallId: "t-recall", session: await h.context() } as unknown as ToolExecutionContext);
  return result.value as { readonly text: string } & JsonObject;
}

const recordEvent = (h: Harness, args: JsonObject) =>
  h.owner.commands.run("memory:session:record", args, { session: h.conductor }) as Promise<JsonObject>;

const recallCommand = (h: Harness, args: JsonObject) =>
  h.owner.commands.run("memory:session:recall", args, { session: h.conductor }) as Promise<JsonObject & { text: string }>;

/** The conductor with one linked role session ("fail it": a tool error) observed under {@link LABEL}. */
async function linkedConductor(options: { reader?: MemorySessionReader; store?: SessionStore } = {}): Promise<Harness> {
  const h = await harness({ ...(options.reader ? { reader: options.reader } : {}), ...(options.store ? { store: options.store } : {}) });
  await h.roleRun("role-1", "fail it");
  expect(await h.link({ sessionId: "role-1", label: LABEL })).toMatchObject({ ok: true, linked: true });
  expect(await h.observe()).toMatchObject({ ok: true });
  return h;
}

/** The linked record that cites the tool error, and that entry. */
async function linkedError(h: Harness): Promise<{ readonly id: string; readonly entry: SessionEntry }> {
  const ledger = await h.ledger();
  const entry = must(
    (await h.store.list("role-1")).find((item) => item.kind === "message" && item.message?.role === "tool"),
    "linked tool entry",
  );
  const record = must(
    ledger.observations.find((item) => item.source?.kind === "session" && item.sourceEntryIds.includes(entry.id)),
    "linked record",
  );
  return { id: record.id, entry };
}

describe("host-run recall (plan 260.2 Task 6)", () => {
  it("command_text_equals_tool_text", async () => {
    const h = await linkedConductor();
    try {
      await h.conductor.run("build it");
      expect(await h.observe()).toMatchObject({ ok: true });
      await settle(h);
      const ledger = await h.ledger();
      const own = must(
        ledger.observations.find((item) => item.source === undefined),
        "own record",
      );
      const { id: linked, entry } = await linkedError(h);
      const cursor = must((await h.conductor.entries()).find(isEligibleObservationSourceEntry), "own message").id;
      const cases: JsonObject[] = [
        { ids: [linked, own.id, UNKNOWN_ID] },
        { ids: [linked, own.id, UNKNOWN_ID], detail: "full" },
        { query: "serde" },
        { cursor, direction: "forward" },
        { cursor, direction: "forward", detail: "full" },
        { entry: entry.id },
        { entry: must(own.sourceEntryIds[0]) },
      ];
      const service = h.service();
      const context = await h.context();
      for (const args of cases) {
        const tool = await toolAnswer(h, args);
        const command = await recallCommand(h, args);
        expect(command.ok).toBe(true);
        expect(command.text).toBe(tool.text);
        expect(command.found).toBe(tool.found === true);
        const served = await must(service.recall)(context, args as never);
        expect(served.text).toBe(tool.text);
      }
      // Ids answer each requested id in the order asked, with the source of a linked record.
      const ids = await recallCommand(h, { ids: [UNKNOWN_ID, linked, own.id] });
      expect(ids.records).toEqual([
        { id: UNKNOWN_ID, found: false },
        { id: linked, found: true, source: { kind: "session", label: LABEL } },
        { id: own.id, found: true },
      ]);
    } finally {
      await h.dispose();
    }
  });

  it("full_detail_returns_linked_original", async () => {
    const store = createMemorySessionStore();
    const base = storeReader(store);
    const gets: { sessionId: string; ids: readonly string[] }[] = [];
    const spy: MemorySessionReader = {
      read: (sessionId, options) => base.read(sessionId, options),
      get: (sessionId, ids, options) => {
        gets.push({ sessionId, ids });
        return base.get(sessionId, ids, options);
      },
    };
    const linkedH = await linkedConductor({ reader: spy, store });
    try {
      const { id, entry } = await linkedError(linkedH);
      const summary = await recallCommand(linkedH, { ids: [id] });
      expect(summary.text).toContain(`sources (linked session "${LABEL}")`);
      // A summary reads no linked session.
      expect(gets).toHaveLength(0);
      const full = await recallCommand(linkedH, { ids: [id], detail: "full" });
      expect(full.records).toEqual([{ id, found: true, source: { kind: "session", label: LABEL } }]);
      expect(full.text).toContain(`[${entry.id}] tool`);
      expect(full.text).toContain(SERDE_ERROR);
      // One read of the one linked session, for the ids the record cites.
      expect(gets).toHaveLength(1);
      expect(must(gets[0]).sessionId).toBe("role-1");
      // The tool resolves the same way.
      expect((await toolAnswer(linkedH, { ids: [id], detail: "full" })).text).toBe(full.text);
      // An own-branch record never calls the reader.
      await linkedH.conductor.run("build it");
      await linkedH.observe();
      const own = must(
        (await linkedH.ledger()).observations.find((item) => item.source === undefined),
        "own record",
      );
      gets.length = 0;
      await recallCommand(linkedH, { ids: [own.id], detail: "full" });
      await recallCommand(linkedH, { entry: must(own.sourceEntryIds[0]) });
      expect(gets).toHaveLength(0);
    } finally {
      await linkedH.dispose();
    }
  });

  it("unknown_id_found_false", async () => {
    const h = await linkedConductor();
    try {
      const answer = await recallCommand(h, { ids: [UNKNOWN_ID, "not-a-memory-id"] });
      expect(answer).toMatchObject({
        ok: true,
        found: false,
        records: [
          { id: UNKNOWN_ID, found: false },
          { id: "not-a-memory-id", found: false },
        ],
      });
      expect(answer.text).toContain(`${UNKNOWN_ID} unknown`);
      const served = await must(h.service().recall)(await h.context(), { ids: [UNKNOWN_ID] });
      expect(served).toMatchObject({ found: false, records: [{ id: UNKNOWN_ID, found: false }] });
      // An entry no record cites, and an invalid request, answer without throwing.
      expect(await recallCommand(h, { entry: "entry_nowhere" })).toMatchObject({ ok: true, found: false });
      expect(await recallCommand(h, { ids: [UNKNOWN_ID], query: "serde" })).toMatchObject({ ok: false, reason: "invalid_input" });
      await expect(must(h.service().recall)(await h.context(), {})).rejects.toBeInstanceOf(MemorySessionLinkError);
    } finally {
      await h.dispose();
    }
  });

  it("recall_is_read_only", async () => {
    const h = await linkedConductor();
    try {
      await h.conductor.run("build it");
      await recordEvent(h, { kind: "result", label: "gate", text: "T6 gate failed: cargo test" });
      await h.observe();
      // Every background pass settled, so only recall could append from here.
      await settle(h);
      const ledger = await h.ledger();
      const { id, entry } = await linkedError(h);
      const event = must(ledger.events?.[0], "event");
      const before = JSON.stringify(await h.conductor.entries());
      const events = h.events.length;
      const stm = h.script.stmRequests.length;
      const main = h.script.mainRequests.length;
      const cursor = must((await h.conductor.entries()).find(isEligibleObservationSourceEntry), "own message").id;
      for (const args of [
        { ids: [id, UNKNOWN_ID] },
        { ids: [id], detail: "full" },
        { query: "serde" },
        { cursor },
        { entry: entry.id },
        { entry: event.id },
      ] as JsonObject[]) {
        await recallCommand(h, args);
        await must(h.service().recall)(await h.context(), args as never);
      }
      expect(JSON.stringify(await h.conductor.entries())).toBe(before);
      expect(h.events.length).toBe(events);
      expect(h.script.stmRequests.length).toBe(stm);
      expect(h.script.mainRequests.length).toBe(main);
      expect(await h.ledger()).toEqual(ledger);
    } finally {
      await h.dispose();
    }
  });

  it("long_original_pages_within_page_bytes", async () => {
    const h = await harness();
    try {
      // A role agent whose build prints 60 KiB.
      const big = `${"x".repeat(BIG_BYTES - 32)} END-OF-BIG-OUTPUT`;
      const bigTools = definePackage({
        name: "@test/big-tools",
        version: "0.0.0",
        requires: { api: 4 },
        setup(prism) {
          const build: ToolDefinition = {
            name: "run_build",
            description: "Runs the build.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            execute: (_args, context) => ({
              toolCallId: context.toolCallId,
              name: "run_build",
              value: big,
              content: [{ type: "text", text: big }],
            }),
          };
          prism.tools.register(build);
        },
      })();
      const role = await createAgent({
        model: MODEL,
        packages: [providerPackage("main-provider", [scriptedProvider({ stmRequests: [], stmFollowUps: [], mainRequests: [] })]), bigTools],
        slots: { store: h.store },
      });
      try {
        await (await role.session({ id: "role-big", create: true })).run("build it");
      } finally {
        await role.dispose();
      }
      await h.link({ sessionId: "role-big", label: LABEL });
      await h.observe();
      const entry = must(
        (await h.store.list("role-big")).find((item) => item.kind === "message" && item.message?.role === "tool"),
        "big tool entry",
      );
      expect((await h.ledger()).observations.some((item) => item.source && item.sourceEntryIds.includes(entry.id))).toBe(true);

      const pages: (JsonObject & { text: string })[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined && pages.length < 20) {
        const page = await recallCommand(h, { entry: entry.id, offset });
        expect(page).toMatchObject({ ok: true, found: true });
        expect(Buffer.byteLength(page.text, "utf8")).toBeLessThanOrEqual(DEFAULT_RECALL_PAGE_BYTES);
        pages.push(page);
        const next = page.nextOffset as number | undefined;
        if (next !== undefined) expect(next).toBeGreaterThan(offset);
        offset = next;
      }
      expect(offset).toBeUndefined();
      expect(pages.length).toBeGreaterThanOrEqual(4);
      expect(must(pages.at(-1)).text).toContain("END-OF-BIG-OUTPUT");
      // The tool pages the same.
      expect((await toolAnswer(h, { entry: entry.id, offset: 0 })).text).toBe(must(pages[0]).text);
    } finally {
      await h.dispose();
    }
  });

  it("linked_unavailable_marker", async () => {
    // The reader fails: the record's original is unavailable, not "not found".
    let failing = false;
    const store = createMemorySessionStore();
    const base = storeReader(store);
    const flaky: MemorySessionReader = {
      read: (sessionId, options) => base.read(sessionId, options),
      get: (sessionId, ids, options) => {
        if (failing) throw new Error("store offline");
        return base.get(sessionId, ids, options);
      },
    };
    const h = await harness({ store, reader: flaky });
    let id: string;
    let entryId: string;
    try {
      await h.roleRun("role-1", "fail it");
      await h.link({ sessionId: "role-1", label: LABEL });
      await h.observe();
      ({
        id,
        entry: { id: entryId },
      } = await linkedError(h));
      failing = true;
      const full = await recallCommand(h, { ids: [id], detail: "full" });
      expect(full.text).toContain(`in linked session "${LABEL}", unavailable`);
      expect(full.text).not.toContain("not found");
      expect(full.records).toEqual([{ id, found: true, source: { kind: "session", label: LABEL } }]);
      const page = await recallCommand(h, { entry: entryId });
      expect(page).toMatchObject({ ok: true, found: false });
      expect(page.text).toBe(`Entry ${entryId} in linked session "${LABEL}", unavailable.`);
    } finally {
      await h.dispose();
    }

    // The reader removed: a new agent on the same store with no reader service.
    const removed = await harness({ store, reader: false });
    try {
      const full = await recallCommand(removed, { ids: [id], detail: "full" });
      expect(full.text).toContain(`in linked session "${LABEL}", unavailable`);
      expect((await recallCommand(removed, { entry: entryId })).text).toContain(`in linked session "${LABEL}", unavailable`);
    } finally {
      await removed.dispose();
    }
  });

  it("event_original_recalled", async () => {
    const h = await harness();
    try {
      const text = "T6 gate failed: cargo test, tests/t2.rs: unresolved import serde_json";
      await recordEvent(h, { kind: "result", label: "gate", text, key: "buildlog:4812" });
      await h.observe();
      const ledger = await h.ledger();
      const event = must(ledger.events?.[0], "event");
      const record = must(
        ledger.observations.find((item) => item.source?.kind === "event"),
        "event record",
      );
      expect(record.sourceEntryIds).toContain(event.id);
      const full = await recallCommand(h, { ids: [record.id], detail: "full" });
      expect(full.records).toEqual([{ id: record.id, found: true, source: { kind: "event", label: "gate" } }]);
      expect(full.text).toContain(`sources (recorded event "gate"): ${event.id}`);
      expect(full.text).toContain(`[${event.id}] event`);
      expect(full.text).toContain(text);
      const page = await recallCommand(h, { entry: event.id });
      expect(page).toMatchObject({ ok: true, found: true });
      expect(page.text).toContain(`gate (result): ${text}`);
      expect((await toolAnswer(h, { entry: event.id })).text).toBe(page.text);
    } finally {
      await h.dispose();
    }
  });

  it("recall_refusals", async () => {
    const h = await harness();
    try {
      expect(await h.owner.commands.run("memory:session", {}, { session: h.conductor })).toMatchObject({ enabled: false });
      expect(await recallCommand(h, { ids: [UNKNOWN_ID] })).toMatchObject({ ok: false, reason: "session_memory_off" });
      await expect(must(h.service().recall)(await h.context(), { ids: [UNKNOWN_ID] })).rejects.toMatchObject({
        code: "session_memory_off",
      });
      expect(await h.owner.commands.run("memory:session:recall", { ids: [UNKNOWN_ID] })).toMatchObject({ ok: false, reason: "no_session" });
    } finally {
      await h.dispose();
    }
  });
});
