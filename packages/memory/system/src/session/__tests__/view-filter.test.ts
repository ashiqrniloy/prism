/**
 * Plan 260.2 Task 7: the filtered `memory:session:view` (Clay's request Part B). Optional `kinds`, `sources` (labels or
 * "own"), `query` (ranked by `memory.recall`'s query scorer), `limit` and `maxBytes`; with any argument the answer adds
 * `omitted` and `bytes`. With none it is the 0.16.0 answer, byte for byte.
 */
import { describe, expect, it } from "bun:test";
import { type JsonObject, type JsonValue, type PackageCommand, type SessionContext, validateJsonSchema } from "@arnilo/prism";
import { createObservationalMemoryCommands, type MemoryCommandDeps } from "../commands.js";
import type { ResolvedMemorySystemConfig } from "../config.js";
import { activeObservations, foldObservationalMemoryLedger } from "../ledger.js";
import { renderObservationalMemory } from "../render.js";
import { type MemoryObservation, OBSERVATIONS_RECORDED, SOURCES_RECORDED, TASK_STATE_RECORDED } from "../types.js";
import { harness, must, settle } from "./linked-harness.js";

const T2 = { kind: "session", sessionId: "role-2", label: "T2 implementer" } as const;
const GATE = { kind: "event", label: "gate" } as const;

const observation = (id: string, minute: number, extra: Partial<MemoryObservation> = {}): MemoryObservation => ({
  id,
  kind: "result",
  description: `record ${id}`,
  timestamp: `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
  relevance: "medium",
  sourceEntryIds: ["e1"],
  tokenCount: 3,
  ...extra,
});

/** A conductor ledger: own records, a linked T2 batch, a recorded gate event and a task state. */
const LEDGER: JsonValue[] = [
  {
    type: OBSERVATIONS_RECORDED,
    observations: [
      observation("aaaaaaaaaaa1", 1, { kind: "request", description: "Implement T6 render pretty JSON" }),
      observation("aaaaaaaaaaa2", 2, { kind: "decision", description: "Use the catalog renderer for output" }),
      observation("aaaaaaaaaaa3", 3, { kind: "action", description: "Ran the deploy" }),
    ],
    coversUpToId: "e3",
  } as unknown as JsonValue,
  {
    type: SOURCES_RECORDED,
    source: T2,
    observations: [
      observation("bbbbbbbbbbb1", 4, {
        source: T2,
        kind: "result",
        description: "catalog.rs serde renderer emits pretty JSON for T6",
        sourceEntryIds: ["x1"],
      }),
      observation("bbbbbbbbbbb2", 5, { source: T2, kind: "change", description: "Edited lib.rs imports", sourceEntryIds: ["x2"] }),
    ],
    coversUpToId: "x2",
  } as unknown as JsonValue,
  {
    type: SOURCES_RECORDED,
    source: GATE,
    observations: [
      observation("ccccccccccc1", 6, {
        source: GATE,
        kind: "error",
        description: "Gate failed for T6: render mismatch",
        sourceEntryIds: ["ev1"],
      }),
    ],
    coversUpToId: "ev1",
  } as unknown as JsonValue,
  { type: TASK_STATE_RECORDED, taskState: { id: "ddddddddddd1", goal: "Ship T6", sourceEntryIds: ["e1"] } } as unknown as JsonValue,
];

const CONFIG = { worker: { maxTaskStateBytes: 2_048 } } as unknown as ResolvedMemorySystemConfig;

/** The view command over a fixed ledger: only `log` and `config` are read. */
function viewOver(records: readonly JsonValue[], config = CONFIG): PackageCommand {
  const deps = { log: { entries: () => records }, config } as unknown as MemoryCommandDeps;
  return must(createObservationalMemoryCommands(deps).find((command) => command.name === "memory:session:view"));
}

const SESSION = { id: "conductor" } as unknown as SessionContext;

type ViewAnswer = { observations: number; omitted?: number; bytes?: number; text: string; ok?: boolean; reason?: string };

/** Validates `args` against the command schema (as the kernel does before `run`), then runs it. */
async function view(args: JsonObject, records: readonly JsonValue[] = LEDGER): Promise<ViewAnswer> {
  const command = viewOver(records);
  const checked = validateJsonSchema(must(command.args), args);
  if (!checked.ok) throw new Error(`schema: ${checked.errors[0]?.path} ${checked.errors[0]?.message}`);
  return (await command.run(checked.value as JsonObject, { session: SESSION } as never)) as ViewAnswer;
}

/** The record ids the text shows, in order (the task state's line excluded). */
const ids = (text: string) => [...(text.split("\n## Current task")[0] ?? "").matchAll(/^- \[([a-z0-9<>#]+)\]/gm)].map((match) => match[1]);

describe("filtered memory:session:view (plan 260.2 Task 7)", () => {
  it("view_kinds_excludes_other_kinds", async () => {
    const answer = await view({ kinds: ["result", "error"] });
    expect(ids(answer.text)).toEqual(["bbbbbbbbbbb1", "ccccccccccc1"]);
    expect(answer).toMatchObject({ observations: 2, omitted: 0 });
    expect(answer.bytes).toBe(Buffer.byteLength(answer.text, "utf8"));
    expect(answer.text).toContain("[T2 implementer] result");
    expect(answer.text).toContain("[gate] error");
    // The task state renders: no `sources` filter.
    expect(answer.text).toContain("## Current task");
  });

  it("view_max_bytes_bounds_and_counts_omitted", async () => {
    const all = await view({ limit: 100 });
    expect(all).toMatchObject({ observations: 6, omitted: 0 });
    const answer = await view({ maxBytes: 420 });
    expect(answer.bytes).toBeLessThanOrEqual(420);
    expect(answer.bytes).toBe(Buffer.byteLength(answer.text, "utf8"));
    expect(answer.omitted).toBeGreaterThan(0);
    expect(answer.observations + (answer.omitted ?? 0)).toBe(6);
    // Without a query the oldest leave first: what stays is the newest.
    expect(ids(answer.text)).toEqual(
      ["aaaaaaaaaaa1", "aaaaaaaaaaa2", "aaaaaaaaaaa3", "bbbbbbbbbbb1", "bbbbbbbbbbb2", "ccccccccccc1"].slice(-answer.observations),
    );
    // `limit` alone keeps the newest and counts the rest.
    const limited = await view({ limit: 2 });
    expect(ids(limited.text)).toEqual(["bbbbbbbbbbb2", "ccccccccccc1"]);
    expect(limited).toMatchObject({ observations: 2, omitted: 4 });
  });

  it("view_query_ranks_match_first", async () => {
    const answer = await view({ query: "T6 Render pretty JSON: catalog.rs serde renderer" });
    const order = ids(answer.text);
    expect(order[0]).toBe("bbbbbbbbbbb1");
    expect(order).toHaveLength(6);
    // Ranked lines carry the full date and time, with no date headers.
    expect(answer.text).not.toContain("### 2026-12-01");
    expect(answer.text).toContain("- [bbbbbbbbbbb1] 2026-12-01 10:04 (medium) [T2 implementer] result");
    // Under maxBytes and limit, the lowest ranked leave first.
    const top = await view({ query: "catalog serde renderer", limit: 1 });
    expect(ids(top.text)).toEqual(["bbbbbbbbbbb1"]);
    expect(top).toMatchObject({ observations: 1, omitted: 5 });
    const bounded = await view({ query: "catalog serde renderer", maxBytes: 400 });
    expect(ids(bounded.text)[0]).toBe("bbbbbbbbbbb1");
    expect(bounded.bytes).toBeLessThanOrEqual(400);
    // Ties keep the render order (oldest first).
    const ties = await view({ query: "zzzunmatched" });
    expect(ids(ties.text)).toEqual(["aaaaaaaaaaa1", "aaaaaaaaaaa2", "aaaaaaaaaaa3", "bbbbbbbbbbb1", "bbbbbbbbbbb2", "ccccccccccc1"]);
  });

  it("view_sources_filters_by_label_and_own", async () => {
    const linked = await view({ sources: ["T2 implementer", "gate"] });
    expect(ids(linked.text)).toEqual(["bbbbbbbbbbb1", "bbbbbbbbbbb2", "ccccccccccc1"]);
    expect(linked.text).not.toContain("## Current task");
    const own = await view({ sources: ["own"] });
    expect(ids(own.text)).toEqual(["aaaaaaaaaaa1", "aaaaaaaaaaa2", "aaaaaaaaaaa3"]);
    expect(own.text).toContain("## Current task");
    expect(own).toMatchObject({ observations: 3, omitted: 0 });
    const none = await view({ sources: ["nobody"] });
    expect(none).toMatchObject({ observations: 0, omitted: 0 });
    expect(none.text).toContain("- none");
  });

  it("view_no_args_identical_to_016", async () => {
    // The byte golden for `{}` (Clay "View" 4) runs the real command in `no-sources-identity.test.ts` (`view.json`).
    // Here: with links and events present, the no-argument answer is still 0.16.0's shape and render, over every active
    // record with its label.
    const answer = (await viewOver(LEDGER).run({}, { session: SESSION } as never)) as ViewAnswer;
    expect(Object.keys(answer)).toEqual(["observations", "text"]);
    const ledger = foldObservationalMemoryLedger(LEDGER);
    const active = activeObservations(ledger);
    expect(answer).toEqual({
      observations: 6,
      text: renderObservationalMemory(active, { advertiseRecall: false, taskState: ledger.taskState, maxTaskStateBytes: 2_048 }),
    });
    expect(answer.text).toContain("### 2026-12-01\n- [aaaaaaaaaaa1] 10:01 (medium) request:");
    expect(answer.text).toContain("[T2 implementer] result");
  });

  it("view_invalid_args_rejected", async () => {
    const schema = must(viewOver(LEDGER).args);
    for (const args of [
      { kinds: ["thought"] },
      { kinds: [] },
      { query: "q".repeat(4_097) },
      { limit: 0 },
      { limit: 1.5 },
      { maxBytes: 255 },
      { sources: ["x".repeat(65)] },
      { sources: Array.from({ length: 65 }, (_, n) => `s${n}`) },
      { extra: true },
    ] as JsonObject[])
      expect(validateJsonSchema(schema, args).ok, JSON.stringify(args).slice(0, 80)).toBe(false);
    // What the schema cannot state is refused by the command, by name.
    for (const args of [
      { kinds: ["result", "result"] },
      { query: "é".repeat(2_049) },
      { query: "!!!" },
      { sources: ["é".repeat(33)] },
    ] as JsonObject[])
      expect(await view(args)).toMatchObject({ ok: false, reason: "invalid_args" });
  });

  it("view_end_to_end_with_a_linked_session", async () => {
    const h = await harness();
    try {
      await h.roleRun("role-1", "fail it");
      expect(await h.link({ sessionId: "role-1", label: "T6 implementer" })).toMatchObject({ ok: true });
      await h.conductor.run("build it");
      expect(await h.observe()).toMatchObject({ ok: true });
      await settle(h);
      const run = (args: JsonObject) => h.owner.commands.run("memory:session:view", args, { session: h.conductor }) as Promise<ViewAnswer>;
      const linked = await run({ sources: ["T6 implementer"] });
      expect(linked.observations).toBeGreaterThan(0);
      expect(linked.text).toContain("[T6 implementer]");
      const all = await run({});
      expect(Object.keys(all)).toEqual(["observations", "text"]);
      expect(all.text).toContain("[T6 implementer]");
      // The kernel validates the arguments against the command schema before `run`.
      await expect(run({ limit: 0 })).rejects.toThrow(/arguments are invalid/);
      // No model call and no reader call.
      const calls = h.script.stmRequests.length + h.script.mainRequests.length;
      const reads = h.reads.length;
      await run({ query: "linked batch", limit: 3, maxBytes: 1_024 });
      expect(h.script.stmRequests.length + h.script.mainRequests.length).toBe(calls);
      expect(h.reads.length).toBe(reads);
    } finally {
      await h.dispose();
    }
  });
});
