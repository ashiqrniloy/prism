/** Plan 265 Task 14 (tools-work CU-1): device seats per session and per-run device limits. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject, RunLimits, ToolDefinition, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createAgent, definePackage } from "@arnilo/prism";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { McpToolBridge } from "@arnilo/prism-extensions/mcp";
import { type ComputerUseLinuxTools, createComputerUseLinuxTools } from "../create.js";
import { DEFAULT_DEVICE_SESSION_IDLE_MS, DevicePolicyError } from "../devices.js";
import toolsComputerUse from "../index.js";

const DEVICE = { kind: "desktop-control" as const, enabled: true, requireApproval: true, sandbox: "test-desktop" };

function remoteTool(name: string): ToolDefinition {
  return {
    name,
    parameters: { type: "object", additionalProperties: true },
    async execute(_args, ctx): Promise<ToolResult> {
      return { toolCallId: ctx.toolCallId, name, value: { ok: true } };
    },
  };
}

function fakeBridge(tools: readonly ToolDefinition[]): McpToolBridge {
  return { tools, refresh: async () => {}, close: async () => {} };
}

interface Harness {
  readonly desktop: ComputerUseLinuxTools;
  call(name: string, sessionId: string, runId?: string): Promise<ToolResult>;
  advance(ms: number): void;
}

async function harness(
  limits: { readonly maxConcurrentSessions?: number; readonly sessionIdleMs?: number } = {},
  runLimits: RunLimits = { maxTurns: 8 },
): Promise<Harness> {
  let clock = 1_000;
  let calls = 0;
  const desktop = await createComputerUseLinuxTools({
    platform: "linux",
    device: { ...DEVICE, limits },
    runLimits,
    approved: true,
    now: () => clock,
    connect: async () => fakeBridge([remoteTool("screenshot"), remoteTool("click")]),
  });
  return {
    desktop,
    call(name, sessionId, runId = `${sessionId}-run`) {
      const tool = desktop.tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `missing ${name}`);
      calls += 1;
      const context: ToolExecutionContext = { sessionId, runId, toolCallId: `call-${calls}` };
      return Promise.resolve(tool.execute({ x: 1 } as JsonObject, context));
    },
    advance(ms) {
      clock += ms;
    },
  };
}

function code(expected: string) {
  return (error: unknown) => error instanceof DevicePolicyError && error.code === expected;
}

describe("computer-use device seats", () => {
  it("second_session_refused_at_cap", async () => {
    // The scenario: cap 1; A screenshots; B's click is refused; after A closes, B drives the desktop.
    const h = await harness({ maxConcurrentSessions: 1 });
    await h.call("screenshot", "A");
    await assert.rejects(h.call("click", "B"), code("ERR_PRISM_DEVICE_SESSIONS"));
    await assert.rejects(h.call("screenshot", "B"), code("ERR_PRISM_DEVICE_SESSIONS"), "reads hold the device too");
    await h.call("click", "A");
    h.desktop.release("A");
    await h.call("click", "B");
    await assert.rejects(h.call("screenshot", "A"), code("ERR_PRISM_DEVICE_SESSIONS"));
  });

  it("cap_counts_other_sessions_only", async () => {
    const h = await harness({ maxConcurrentSessions: 2 });
    await h.call("screenshot", "A");
    await h.call("screenshot", "B");
    await h.call("click", "A");
    await assert.rejects(h.call("click", "C"), code("ERR_PRISM_DEVICE_SESSIONS"));
  });

  it("holder_released_on_session_close", async () => {
    const provider = mockProvider(
      [
        [providerToolCall(toolCallContent("a1", "screenshot", {})), providerDone()],
        [providerDone()],
        [providerToolCall(toolCallContent("b1", "screenshot", {})), providerDone()],
        [providerDone()],
        [providerToolCall(toolCallContent("b2", "screenshot", {})), providerDone()],
        [providerDone()],
      ],
      { id: "mock" },
    );
    const bridge = fakeBridge([remoteTool("screenshot")]);
    const probe = definePackage<Record<string, never>>({
      name: "test-computer-use-bridge",
      version: "0.0.0",
      requires: { api: 4 },
      setup: (prism) => prism.services.provide("computer-use.mcp", async () => bridge),
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        provider,
        probe,
        toolsComputerUse({
          command: process.execPath,
          device: { enabled: true, requireApproval: true, sandbox: "test-desktop", limits: { maxConcurrentSessions: 1 } },
          runLimits: { maxTurns: 8, maxToolCalls: 20 },
        }),
      ],
    });
    try {
      const a = await agent.session({ id: "A", create: true });
      const b = await agent.session({ id: "B", create: true });
      await a.run("look");
      await b.run("look");
      assert.match(JSON.stringify(await b.entries()), /concurrent desktop-control sessions capped at 1/);
      await a.close();
      await b.run("look again");
      const results = JSON.stringify(await b.entries());
      assert.equal(results.match(/capped at 1/g)?.length, 1, "the run after A closed was admitted");
      await b.close();
      const notes = agent.inspect().statusNotes.map((note) => `${note.level} ${note.message}`);
      assert.ok(notes.includes("info computer-use: runLimits.maxTurns is enforced by the agent run, not by the device"));
      assert.ok(!notes.some((note) => note.includes("runLimits.maxToolCalls")), "device axes are not noted");
    } finally {
      await agent.dispose();
    }
  });

  it("holder_released_after_idle", async () => {
    const h = await harness({ maxConcurrentSessions: 1, sessionIdleMs: 120_000 });
    await h.call("screenshot", "A");
    h.advance(119_999);
    await assert.rejects(h.call("click", "B"), code("ERR_PRISM_DEVICE_SESSIONS"));
    h.advance(1);
    await h.call("click", "B");
    await assert.rejects(h.call("click", "A"), code("ERR_PRISM_DEVICE_SESSIONS"));
  });

  it("idle_default_is_five_minutes", async () => {
    assert.equal(DEFAULT_DEVICE_SESSION_IDLE_MS, 300_000);
    const h = await harness({ maxConcurrentSessions: 1 });
    await h.call("screenshot", "A");
    h.advance(299_999);
    await assert.rejects(h.call("click", "B"), code("ERR_PRISM_DEVICE_SESSIONS"));
    h.advance(1);
    await h.call("click", "B");
  });
});

describe("computer-use device run limits", () => {
  it("device_calls_capped_per_run", async () => {
    const h = await harness({}, { maxToolCalls: 2 });
    await h.call("screenshot", "A", "r1");
    await h.call("click", "A", "r1");
    await assert.rejects(h.call("screenshot", "A", "r1"), (error: unknown) => {
      return code("ERR_PRISM_DEVICE_RUN_LIMIT")(error) && /maxToolCalls/.test((error as Error).message);
    });
    // The next run in the same session gets its own count.
    await h.call("screenshot", "A", "r2");
    await h.call("screenshot", "A", "r2");
  });

  it("device_wall_time_capped_per_run", async () => {
    const h = await harness({}, { maxWallTimeMs: 1_000 });
    await h.call("screenshot", "A", "r1");
    h.advance(1_000);
    await h.call("click", "A", "r1");
    h.advance(1);
    await assert.rejects(h.call("click", "A", "r1"), (error: unknown) => {
      return code("ERR_PRISM_DEVICE_RUN_LIMIT")(error) && /maxWallTimeMs/.test((error as Error).message);
    });
    await h.call("click", "A", "r2");
  });

  it("null_axes_do_not_cap", async () => {
    const h = await harness({}, { maxToolCalls: null, maxWallTimeMs: null });
    for (let i = 0; i < 5; i += 1) await h.call("screenshot", "A");
    h.advance(10_000_000);
    await h.call("screenshot", "A");
  });
});
