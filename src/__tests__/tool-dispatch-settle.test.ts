import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, ToolCallContent, ToolCallRecord, ToolDefinition, ToolEffectStore } from "../index.js";
import { createMemoryToolEffectStore, createToolRegistry, dispatchToolCall } from "../index.js";

// Plan 255 Task 13: every exit of `dispatchToolCall` settles through one path, so each yields exactly one
// `tool.completed` event and one terminal (non-`started`) ledger row, with the same status.

const context = { sessionId: "session", runId: "run", toolCallId: "call" };
const ownership = { tenantId: "tenant", accountId: "account", userId: "user" };
const echo: ToolDefinition = {
  name: "echo",
  parameters: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
  execute: async (args) => ({ toolCallId: "call", name: "echo", content: [{ type: "text", text: String(args.text) }] }),
};
const thrower: ToolDefinition = {
  name: "echo",
  execute: async () => {
    throw new Error("boom");
  },
};
const durableError: ToolDefinition = {
  name: "echo",
  effect: { kind: "external_mutation", idempotency: "required" },
  execute: async () => ({ toolCallId: "call", name: "echo", error: { message: "failed after dispatch" } }),
};
const call = (args: ToolCallContent["arguments"] = { text: "hi" }, name = "echo"): ToolCallContent => ({
  type: "tool_call",
  id: "call",
  name,
  arguments: args,
});

interface Exit {
  readonly name: string;
  readonly tool: ToolDefinition;
  readonly call?: ToolCallContent;
  readonly extra?: Partial<Parameters<typeof dispatchToolCall>[0]>;
  readonly status: "finished" | "error" | "blocked";
  readonly reason?: string;
}

const exits: readonly Exit[] = [
  { name: "unknown tool", tool: echo, call: call({ text: "hi" }, "missing"), status: "blocked", reason: "unknown_tool" },
  { name: "filtered", tool: echo, extra: { filter: { deny: ["echo"] } }, status: "blocked", reason: "tool_denied" },
  {
    name: "denied by trust",
    tool: echo,
    extra: { trust: { check: () => ({ trusted: false, reason: "untrusted" }) } },
    status: "blocked",
    reason: "permission_denied",
  },
  { name: "invalid arguments", tool: echo, call: call({ text: 1 }), status: "blocked", reason: "invalid_arguments" },
  { name: "validation failure", tool: echo, extra: { validate: () => "nope" }, status: "blocked", reason: "validation_failed" },
  {
    name: "denied before execute",
    tool: echo,
    extra: {
      beforeExecute: () => {
        throw new Error("denied");
      },
    },
    status: "blocked",
    reason: "execution_denied",
  },
  { name: "success", tool: echo, status: "finished" },
  { name: "thrown", tool: thrower, status: "error" },
  {
    name: "unknown effect",
    tool: durableError,
    extra: { ownership, effectStore: createMemoryToolEffectStore() as ToolEffectStore },
    status: "error",
  },
];

describe("dispatchToolCall settle path", () => {
  it("every_dispatch_exit_appends_one_ledger_row", async () => {
    for (const exit of exits) {
      const events: AgentEvent[] = [];
      const rows: ToolCallRecord[] = [];
      const result = await dispatchToolCall({
        call: exit.call ?? call(),
        registry: createToolRegistry([exit.tool]),
        context,
        emit: (event) => {
          events.push(event);
        },
        ledger: {
          appendRun: () => undefined,
          appendEvent: () => undefined,
          appendUsage: () => undefined,
          appendToolCall: (record) => {
            rows.push(record);
          },
        },
        ...exit.extra,
      });
      const completed = events.filter((event) => event.type === "tool.completed");
      const settled = rows.filter((row) => row.status !== "started");
      assert.equal(completed.length, 1, `${exit.name}: one tool.completed`);
      assert.equal(settled.length, 1, `${exit.name}: one terminal ledger row`);
      const event = completed[0] as Extract<AgentEvent, { type: "tool.completed" }>;
      assert.equal(event.status, exit.status, exit.name);
      assert.equal(settled[0]?.status, exit.status, exit.name);
      assert.equal(event.reason, exit.reason, exit.name);
      assert.equal(settled[0]?.reason, exit.reason, exit.name);
      assert.deepEqual(settled[0]?.result, result, exit.name);
      assert.deepEqual(event.result, result, exit.name);
      if (exit.status === "finished") assert.equal(event.error, undefined, exit.name);
      else assert.deepEqual(event.error, result.error, exit.name);
    }
  });
});
