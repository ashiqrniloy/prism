import { it } from "bun:test";
import assert from "node:assert/strict";
import type { ContextDraft, HookContext, JsonValue, Message } from "@arnilo/prism";
import { resolveContextEngineeringConfig } from "../config.js";
import {
  foldedToolResultStub,
  foldToolResultHistory,
  planToolResultFoldBatch,
  resolveToolResultFold,
  type ToolResultFoldOptions,
} from "../fold.js";
import { type ContextEngineeringHandlerDeps, createContextEngineeringHandler } from "../handler.js";

function tool(toolCallId: string, result: unknown = "private"): Message {
  return { role: "tool", content: [{ type: "tool_result", name: "read", toolCallId, result }] };
}

function fixture(summarize: ToolResultFoldOptions["summarize"], log: JsonValue[] = []) {
  let close!: (event: { sessionId: string }) => void;
  let frontier = {};
  const handler = createContextEngineeringHandler({
    config: resolveContextEngineeringConfig({
      fold: { minAgeTurns: 1, minBytes: 1, keepLast: 0, clearAtLeastTokens: 1, summarize: { model: "mock/small" } },
    }),
    prism: {
      hooks: {
        on: (name: string, fn: typeof close) => {
          if (name === "session.closed") close = fn;
        },
      },
    },
    foldLog: { entries: () => log, append: (_session: unknown, entry: JsonValue) => log.push(entry) },
    foldFrontierState: {
      get: () => frontier,
      set: (_session: unknown, value: object) => {
        frontier = value;
      },
    },
    summarizeFor: () => summarize,
  } as unknown as ContextEngineeringHandlerDeps);
  return {
    close: () => close({ sessionId: "s" }),
    async build(messages: Message[], id = "s") {
      const draft = { messages: [...messages, { role: "assistant", content: [] }] } as ContextDraft;
      const result = await handler(draft, { session: { id }, runId: "r" } as HookContext);
      assert.ok(result && "messages" in result);
      return result.messages;
    },
  };
}

it("fold_serializes_each_row_once", async () => {
  const counts = Array<number>(200).fill(0);
  const rows = counts.map((_, i) =>
    tool(String(i), {
      toJSON() {
        counts[i]! += 1;
        return i;
      },
    }),
  );
  const session = fixture(() => "ok");
  for (let turn = 1; turn <= 50; turn++) await session.build(rows.slice(0, turn * 4));
  assert.deepEqual(counts, Array(200).fill(1));
  await session.build([rows[0]!], "other");
  session.close();
  await session.build([rows[0]!]);
  assert.equal(counts[0], 3);
});

it("fold_summaries_run_concurrently", async () => {
  const rows = Array.from({ length: 4 }, (_, i) => tool(String(i)));
  let active = 0;
  let peak = 0;
  const summarize = async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 100));
    active--;
    return "ok";
  };
  const start = performance.now();
  await fixture(summarize).build(rows);
  assert.ok(performance.now() - start < 250);
  assert.equal(peak, 4);
  peak = 0;
  await foldToolResultHistory(rows, resolveToolResultFold({ summarize, minBytes: 1, summaryConcurrency: 2 })!, {
    sessionId: "s",
    runId: "r",
    turn: 4,
  });
  assert.equal(peak, 2);
  assert.throws(() => resolveToolResultFold({ summarize, summaryConcurrency: 0 }), /summaryConcurrency/);
});

it("fold_failed_summary_is_not_retried", async () => {
  let calls = 0;
  const log: JsonValue[] = [];
  const fail = () => {
    calls++;
    throw new Error("refused");
  };
  const session = fixture(fail, log);
  const check = async (instance: typeof session) => {
    const block = (await instance.build([tool("bad")]))[0]?.content[0];
    assert.ok(block?.type === "tool_result");
    assert.equal(block.result, foldedToolResultStub("read", "bad", "", 9));
  };
  for (let turn = 0; turn < 5; turn++) await check(session);
  assert.equal(calls, 1);
  assert.equal((log[0] as { failed: boolean }).failed, true);
  for (let i = 0; i < 65; i++) log.push({ id: String(i), body: "ok" });
  await check(fixture(fail, log));
  assert.equal(calls, 1);
});

it("skips excluded, fresh and kept rows before serialization and counts escaped bytes", () => {
  const protectedResult = {
    toJSON() {
      throw new Error("unexpected serialization");
    },
  };
  const rows: Message[] = [
    { role: "tool", content: [{ type: "tool_result", name: "skip", toolCallId: "excluded", result: protectedResult }] },
    { ...tool("fresh", protectedResult), metadata: { prismToolResultTurn: 4 } },
    tool("tiny", "a"),
    tool("escaped", "\u0000"),
    tool("kept", protectedResult),
  ];
  const options = resolveToolResultFold({ minBytes: 8, keepLast: 1, excludeTools: ["skip"], clearAtLeastTokens: 1, summarize: () => "" })!;
  const selection = planToolResultFoldBatch(rows, options, { turn: 4, clearedToolCallIds: new Set() });
  assert.deepEqual(selection.advance, ["escaped"]);
});
