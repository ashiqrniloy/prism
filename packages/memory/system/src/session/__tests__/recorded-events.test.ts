/**
 * Plan 260.2 Task 5: record host events (Clay's request A5). `memory:session:record` appends a host event to the session's
 * ledger; the next pass (an observe call or the session's own turn pass) runs the pending events through STM as one
 * source batch, recorded as `memory.session.sources.recorded` with `source: { kind: "event", label }` and the events'
 * own coverage. A session that records no event is the 0.16.0 one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  providerDone,
  providerToolCall,
  type SessionContext,
  type SessionLog,
  type ToolCallContent,
  type ToolExecutionContext,
  toolCallContent,
} from "@arnilo/prism";
import { createJsonlSessionStore } from "@arnilo/prism-extensions/store-jsonl";
import {
  EVENT_RECORDED,
  foldObservationalMemoryLedger,
  MemorySessionLinkError,
  OBSERVATIONS_RECORDED,
  SOURCES_RECORDED,
} from "../../index.js";
import { resolveMemorySystemConfig } from "../config.js";
import { recordEvent } from "../events.js";
import { createObservationalFlush } from "../flush.js";
import { renderObservationalMemory } from "../render.js";
import { resolveSourceSettings } from "../sources.js";
import { clientFor, sessionRecallTool } from "./helpers.js";
import { type Harness, harness, must, userText } from "./linked-harness.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const typeOf = (value: JsonValue | undefined) => (value as { type?: string } | undefined)?.type;
const GATE = "T6 gate failed: cargo test, tests/t2.rs: unresolved import serde_json";
const record = (h: Harness, args: JsonObject) =>
  h.owner.commands.run("memory:session:record", args, { session: h.conductor }) as Promise<JsonObject>;

/** A ledger kept in memory, with the session reading the same records (as `memory.recall` folds them). */
function memoryLedger(id = "owner") {
  const data: JsonValue[] = [];
  const log = {
    entries: () => data,
    append: async (_session: unknown, value: JsonValue) => {
      data.push(value);
    },
  } as unknown as SessionLog<JsonValue>;
  const session = { id, entries: async () => data } as unknown as SessionContext;
  return { data, log, session };
}

/** An STM worker that records one `error` per event line, with the event's text as the description. */
function eventEchoProvider(requests: string[]): ModelProvider {
  return {
    id: "mock",
    async *generate(request) {
      if (request.messages.some((message) => message.role === "tool")) return yield providerDone();
      const prompt = userText(request);
      requests.push(prompt);
      const lines = [...prompt.matchAll(/^\[[^\]]+\] \[([a-f0-9]{12})\] event [^(]+\(\w+\): (.*)$/gm)];
      for (const [index, match] of lines.entries())
        yield providerToolCall(
          call("record_event", { kind: "error", description: must(match[2]), sourceEntryIds: [must(match[1])] }, `r${index}`),
        );
      yield providerDone();
    },
  };
}

function eventFlush(provider: ModelProvider, ledger: ReturnType<typeof memoryLedger>, secrets: readonly string[] = []) {
  const config = resolveMemorySystemConfig({ stm: { triggerTokens: 1, verbatimUserChars: 0 } }, { rehearsal: false });
  return createObservationalFlush({
    log: ledger.log,
    config,
    readState: () => ({ enabled: true }),
    onStatus: () => {},
    clientFor: () => clientFor(provider),
    secretsFor: () => secrets,
    sources: { settings: resolveSourceSettings(undefined), reader: () => undefined },
  });
}

function recordDeps(ledger: ReturnType<typeof memoryLedger>, secrets: readonly string[] = []) {
  return {
    log: ledger.log,
    settings: resolveSourceSettings(undefined),
    enabled: () => true,
    secretsFor: () => secrets,
    onRefused: () => {},
  };
}

describe("recorded host events (plan 260.2 Task 5)", () => {
  it("record_same_key_twice_records_once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-events-"));
    dirs.push(dir);
    const first = await harness({ store: createJsonlSessionStore({ dir }) });
    let id: string;
    try {
      const recorded = await record(first, { kind: "result", label: "gate", text: GATE, key: "buildlog:4812" });
      expect(recorded).toMatchObject({ ok: true, recorded: true });
      id = String(recorded.id);
      expect(id).toMatch(/^[a-f0-9]{12}$/);
      expect(await record(first, { kind: "result", label: "gate", text: GATE, key: "buildlog:4812" })).toMatchObject({
        ok: true,
        recorded: false,
        reason: "duplicate",
      });
      // The service answers the same.
      const service = await must(first.service().record)(await first.context(), {
        kind: "result",
        label: "gate",
        text: GATE,
        key: "buildlog:4812",
      });
      expect(service).toMatchObject({ recorded: false, reason: "duplicate" });
      // Observed now: one event batch, with the events' own coverage.
      const observed = await first.observe();
      expect(observed).toMatchObject({ ok: true, events: [{ label: "gate", entries: 1, pending: false }] });
    } finally {
      await first.dispose();
    }
    // A restart: a new agent on the same store still knows the key.
    const second = await harness({ store: createJsonlSessionStore({ dir }) });
    try {
      expect(await record(second, { kind: "result", label: "gate", text: GATE, key: "buildlog:4812" })).toMatchObject({
        recorded: false,
        reason: "duplicate",
      });
      const records = await second.records();
      expect(records.filter((item) => typeOf(item) === EVENT_RECORDED)).toHaveLength(1);
      const ledger = await second.ledger();
      expect(ledger.events).toMatchObject([{ id, key: "buildlog:4812", kind: "result", label: "gate", text: GATE }]);
      expect(ledger.eventCoverage).toBe(id);
      const observation = ledger.observations.find((item) => item.source?.kind === "event");
      expect(observation).toMatchObject({ source: { kind: "event", label: "gate" }, attribution: "tool" });
      expect(must(observation).sourceEntryIds).toEqual([id]);
      // No event record went in as the session's own batch, and own coverage never names an event.
      for (const item of records.filter((entry) => typeOf(entry) === OBSERVATIONS_RECORDED)) expect(JSON.stringify(item)).not.toContain(id);
      expect(ledger.latestObservationCoverageId).not.toBe(id);
    } finally {
      await second.dispose();
    }
  });

  it("record_text_redacted", async () => {
    const SECRET = "sk-live-0123456789abcdef";
    const ledger = memoryLedger();
    const requests: string[] = [];
    const result = await recordEvent(recordDeps(ledger, [SECRET]), ledger.session, {
      kind: "error",
      label: "gate",
      text: `deploy failed with key ${SECRET}`,
    });
    expect(result.recorded).toBe(true);
    const flush = eventFlush(eventEchoProvider(requests), ledger, [SECRET]);
    const passed = await flush.flush(ledger.session);
    expect(passed.events).toMatchObject([{ label: "gate", entries: 1, observations: 1 }]);
    expect(requests).toHaveLength(1);
    expect(must(requests[0])).toContain("deploy failed with key");
    // Neither the stored event, the batch, the observation, the request nor the render or recall carry the secret.
    expect(JSON.stringify(ledger.data)).not.toContain(SECRET);
    expect(requests.join("\n")).not.toContain(SECRET);
    const folded = foldObservationalMemoryLedger(ledger.data);
    const observation = must(folded.observations.find((item) => item.source?.kind === "event"));
    expect(renderObservationalMemory(folded.observations, { advertiseRecall: false })).not.toContain(SECRET);
    expect(renderObservationalMemory(folded.observations, { advertiseRecall: false })).toContain("[gate]");
    const recalled = await sessionRecallTool({ secretsFor: () => [SECRET] }).execute(
      { ids: [observation.id], detail: "full" } as never,
      { toolCallId: "t", session: ledger.session } as unknown as ToolExecutionContext,
    );
    expect(JSON.stringify(recalled.value)).toContain(observation.id);
    expect(JSON.stringify(recalled.value)).not.toContain(SECRET);
  });

  it("related_gate_failures_collapse", async () => {
    const ledger = memoryLedger();
    const deps = recordDeps(ledger);
    for (const key of ["buildlog:1", "buildlog:2"])
      expect((await recordEvent(deps, ledger.session, { kind: "error", label: "gate", text: GATE, key })).recorded).toBe(true);
    const flush = eventFlush(eventEchoProvider([]), ledger);
    await flush.flush(ledger.session);
    const folded = foldObservationalMemoryLedger(ledger.data);
    const events = folded.observations.filter((item) => item.source?.kind === "event");
    expect(events).toHaveLength(1);
    expect(must(events[0])).toMatchObject({ count: 2, description: GATE });
    // A third, later failure in its own pass habituates against the recent index.
    await recordEvent(deps, ledger.session, { kind: "error", label: "gate", text: GATE, key: "buildlog:3" });
    await flush.flush(ledger.session);
    const again = foldObservationalMemoryLedger(ledger.data).observations.filter((item) => item.source?.kind === "event");
    expect(again).toHaveLength(1);
    expect(must(again[0]).count).toBe(3);
  });

  it("record_backlog_full_refuses_and_counts", async () => {
    const h = await harness({
      config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, sources: { maxPendingEvents: 2 } },
    });
    try {
      for (const n of [1, 2])
        expect(await record(h, { kind: "result", label: "gate", text: `run ${n}` })).toMatchObject({ recorded: true });
      expect(await record(h, { kind: "result", label: "gate", text: "run 3" })).toMatchObject({
        ok: true,
        recorded: false,
        reason: "backlog_full",
      });
      expect(await must(h.service().record)(await h.context(), { kind: "result", label: "gate", text: "run 4" })).toMatchObject({
        recorded: false,
        reason: "backlog_full",
      });
      expect((await h.status()).events).toMatchObject({ recorded: 2, pending: 2, refused: 2 });
      // Once observed, the backlog has room again; a backlog refusal never throws.
      await h.observe();
      expect((await h.status()).events).toMatchObject({ recorded: 2, pending: 0, refused: 2 });
      expect(await record(h, { kind: "result", label: "gate", text: "run 5" })).toMatchObject({ recorded: true });
    } finally {
      await h.dispose();
    }
  });

  it("record_invalid_inputs_refuse", async () => {
    const h = await harness({
      config: { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 }, sources: { labelBytes: 8, eventTextBytes: 32 } },
    });
    try {
      const both = async (args: JsonObject, code: string) => {
        expect(await record(h, args)).toMatchObject({ ok: false, reason: code });
        const error = await must(h.service().record)(await h.context(), args as never).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(MemorySessionLinkError);
        expect((error as MemorySessionLinkError).code).toBe(code as never);
      };
      await both({ kind: "bogus", label: "gate", text: "x" }, "invalid_input");
      await both({ kind: "result", label: "a-long-label", text: "x" }, "invalid_input");
      await both({ kind: "result", label: "two\nlines", text: "x" }, "invalid_input");
      await both({ kind: "result", label: "gate", text: "" }, "invalid_input");
      await both({ kind: "result", label: "gate", text: "x".repeat(33) }, "invalid_input");
      await both({ kind: "result", label: "gate", text: "x", key: "k".repeat(257) }, "invalid_input");
      await both({ kind: "result", label: "gate", text: "x", key: "" }, "invalid_input");
      expect(await record(h, { kind: "result", label: "gate", text: "x".repeat(32), key: "k".repeat(256) })).toMatchObject({
        recorded: true,
      });
      await h.owner.commands.run("memory:session", {}, { session: h.conductor });
      await both({ kind: "result", label: "gate", text: "x" }, "session_memory_off");
      expect((await h.records()).filter((item) => typeOf(item) === EVENT_RECORDED)).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  it("turn_pass_drains_events_only_when_present", async () => {
    const h = await harness();
    try {
      await h.conductor.run("hello");
      await settle(h);
      // No event: the turn pass sends no event text and writes no source record; status has no events row.
      expect(h.script.stmRequests.some((text) => text.includes("recorded into this session"))).toBe(false);
      expect((await h.records()).some((item) => typeOf(item) === SOURCES_RECORDED)).toBe(false);
      expect((await h.status()).events).toBeUndefined();

      const recorded = await record(h, { kind: "result", label: "gate", text: GATE });
      await h.conductor.run("hello again");
      await settle(h);
      const events = h.script.stmRequests.filter((text) => text.includes("recorded into this session"));
      expect(events).toHaveLength(1);
      expect(must(events[0])).toContain(`[${String(recorded.id)}] event gate (result): ${GATE}`);
      // The worker recorded it with a single call, so the same pass asked once more (plan 223 Task 0.6), with the same text.
      expect(h.script.stmFollowUps.filter((text) => text === events[0])).toHaveLength(1);
      const ledger = await h.ledger();
      expect(ledger.eventCoverage).toBe(String(recorded.id));
      expect(ledger.observations.filter((item) => item.source?.kind === "event")).toHaveLength(1);
      expect((await h.status()).events).toMatchObject({ recorded: 1, pending: 0, refused: 0 });
      // A7: the package event names the event source.
      expect(h.events.find((item) => item.name === "memory.session.sources.observed")?.data).toMatchObject({
        source: { kind: "event", label: "gate" },
        entries: 1,
        pending: false,
      });
      // Observed once: the next turn sends no event again.
      await h.conductor.run("third");
      await settle(h);
      expect(h.script.stmRequests.filter((text) => text.includes("recorded into this session"))).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });
});

async function settle(h: Harness): Promise<void> {
  let idle = 0;
  for (let attempt = 0; attempt < 500 && idle < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    idle = (await h.status()).inFlight ? 0 : idle + 1;
  }
  expect(idle).toBe(3);
}

function call(name: string, args: Record<string, unknown>, id: string): ToolCallContent {
  return toolCallContent(id, name, args as never);
}
