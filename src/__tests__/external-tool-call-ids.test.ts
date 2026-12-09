/**
 * Plan 243 Task 3: an external agent's call ids follow the provider rule. The controller maps each vendor id
 * to a session id from its first report until it completes, so a vendor that reuses an id later in the run gets
 * a new session id; a resumed suspension's re-ask reaches the stored call.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { bridgeTools } from "../driver-kit/index.js";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  type ExternalToolDecision,
  type HookRegistrar,
  type LoopStrategy,
  type Message,
  type RunController,
  type ToolCallContent,
  type ToolResult,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const model = { provider: "mock", model: "demo" } as const;
const origin = { kind: "external", agent: "driver", agentId: "driver", depth: 0, executedBy: "external" } as const;

const workTool = {
  name: "work",
  parameters: { type: "object" },
  effects: ["read" as const],
  execute: (_args: unknown, context: { readonly toolCallId: string }) => ({
    toolCallId: context.toolCallId,
    name: "work",
    value: context.toolCallId,
  }),
};

/** A driver-shaped loop: it never calls `turn()`. */
function driverLoop(body: (run: RunController) => Promise<void>): LoopStrategy {
  return { name: "driver", revision: "1", snapshot: () => null, restore: () => {}, run: body };
}

async function runDriver(body: (run: RunController) => Promise<void>, hooks?: (hooks: HookRegistrar) => void) {
  const agent = await createAgent({
    id: "external-ids",
    model,
    packages: [providerPackage("p", [{ id: "mock", async *generate() {} }])],
    slots: { store: createMemorySessionStore(), loop: driverLoop(body) },
    tools: { add: [workTool] },
    ...(hooks ? { hooks } : {}),
  });
  const session = await agent.session({ id: "s", create: true });
  const events: AgentEvent[] = [];
  for await (const event of session.stream("go")) events.push(event);
  return { agent, session, events };
}

const request = (toolCallId: string) => ({ toolCallId, name: "work", args: {}, effects: ["read" as const] });
const gateIds = (seen: string[]) => (hooks: HookRegistrar) => {
  hooks.on("tool.call", (payload) => {
    seen.push(payload.callId);
    return undefined;
  });
};
const of = <T extends AgentEvent["type"]>(events: readonly AgentEvent[], type: T) =>
  events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);

describe("external tool-call ids (plan 243 Task 3)", () => {
  it("external_reused_vendor_id_gets_a_new_session_id", async () => {
    const seen: string[] = [];
    await runDriver(async (run) => {
      await run.ask(request("1"));
      await run.observe({ kind: "tool.started", call: { id: "1", name: "work", args: {} } });
      await run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished", result: "ok" });
      await run.ask(request("1"));
    }, gateIds(seen));
    assert.equal(seen.length, 2);
    assert.equal(seen[0], "1");
    assert.notEqual(seen[1], "1");
    assert.match(seen[1]!, /^call_/);
  });

  it("an_id_in_flight_keeps_its_session_id", async () => {
    const seen: string[] = [];
    await runDriver(async (run) => {
      await run.ask(request("1"));
      await run.ask(request("1"));
    }, gateIds(seen));
    assert.deepEqual(seen, ["1", "1"]);
  });

  it("external_progress_and_completion_follow_the_mapped_id", async () => {
    const { events } = await runDriver(async (run) => {
      for (let round = 0; round < 2; round += 1) {
        await run.observe({ kind: "tool.started", call: { id: "1", name: "work", args: {} } });
        await run.observe({ kind: "tool.progress", toolCallId: "1", progress: "half" });
        await run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished", result: "ok" });
      }
      // An unknown vendor id keeps today's behavior.
      await run.observe({ kind: "tool.progress", toolCallId: "ghost", progress: "?" });
    });
    const started = of(events, "tool.started");
    const progress = of(events, "tool.progress");
    const completed = of(events, "tool.completed");
    assert.equal(started[0]!.call.id, "1");
    assert.equal(started[0]!.call.providerId, undefined);
    const second = started[1]!.call;
    assert.match(second.id, /^call_/);
    assert.equal(second.providerId, "1");
    assert.deepEqual(
      progress.map((event) => [event.toolCallId, event.name]),
      [
        ["1", "work"],
        [second.id, "work"],
        ["ghost", ""],
      ],
    );
    assert.deepEqual(
      completed.map((event) => [event.toolCallId, event.result.toolCallId, event.name]),
      [
        ["1", "1", "work"],
        [second.id, second.id, "work"],
      ],
    );
  });

  it("bridged_invoke_returns_the_vendor_id", async () => {
    const results: ToolResult[] = [];
    const { events } = await runDriver(async (run) => {
      const bridge = bridgeTools(run, ["work"], { origin, tools: [workTool] });
      for (let round = 0; round < 2; round += 1) {
        results.push(await bridge.invoke({ type: "tool_call", id: "1", name: "work", arguments: {} }));
      }
    });
    assert.deepEqual(
      results.map((result) => result.toolCallId),
      ["1", "1"],
    );
    const started = of(events, "tool.started").map((event) => event.call.id);
    assert.equal(started[0], "1");
    assert.match(started[1]!, /^call_/);
    // The tool ran under the session id.
    assert.equal(results[1]!.value, started[1]);
  });

  it("empty_vendor_id_is_assigned", async () => {
    const seen: string[] = [];
    const results: ToolResult[] = [];
    await runDriver(async (run) => {
      await run.ask(request(""));
      results.push(
        await bridgeTools(run, ["work"], { origin, tools: [workTool] }).invoke({ type: "tool_call", id: "", name: "work", arguments: {} }),
      );
    }, gateIds(seen));
    assert.equal(seen.length, 2);
    for (const id of seen) assert.match(id, /^call_/);
    assert.equal(results[0]!.toolCallId, "");
  });

  it("external_message_activity_rewrites_call_and_result_ids", async () => {
    const call = (id: string): Message => ({ role: "assistant", content: [{ type: "tool_call", id, name: "work", arguments: {} }] });
    const result = (id: string): Message => ({
      role: "tool",
      content: [{ type: "tool_result", toolCallId: id, name: "work", result: "ok" }],
    });
    const { session, events } = await runDriver(async (run) => {
      // Round 1 keeps the vendor id; round 2 reuses it: reported while in flight and after completion.
      await run.observe({ kind: "tool.started", call: { id: "1", name: "work", args: {} } });
      await run.observe({ kind: "message", message: call("1") });
      await run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished", result: "ok" });
      await run.observe({ kind: "message", message: result("1") });
      await run.observe({ kind: "tool.started", call: { id: "1", name: "work", args: {} } });
      await run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished", result: "ok" });
      await run.observe({ kind: "message", message: call("1") });
      await run.observe({ kind: "message", message: result("1") });
      // A vendor that reports calls only through messages: a third reuse is a third call.
      await run.observe({ kind: "message", message: call("1") });
    });
    const second = of(events, "tool.started")[1]!.call.id;
    assert.match(second, /^call_/);
    const blocks = (await session.messages()).flatMap((message) => message.content);
    const calls = blocks.filter((block): block is ToolCallContent => block.type === "tool_call");
    const ids = blocks.flatMap((block) =>
      block.type === "tool_call" ? [block.id] : block.type === "tool_result" ? [block.toolCallId] : [],
    );
    assert.equal(ids.length, 5);
    assert.deepEqual(ids.slice(0, 4), ["1", "1", second, second]);
    assert.match(ids[4]!, /^call_/);
    assert.notEqual(ids[4], second);
    assert.deepEqual(
      calls.map((block) => block.providerId),
      [undefined, "1", "1"],
    );
  });

  it("driver_resume_reask_matches_the_stored_call", async () => {
    const store = createMemorySessionStore();
    let runs = 0;
    const decisions: ExternalToolDecision[] = [];
    const loop = driverLoop(async (run) => {
      runs += 1;
      if (runs === 1) {
        // The vendor reuses `1`: the second ask is a new call, assigned a session id, and suspends.
        await run.ask(request("1"));
        await run.observe({ kind: "tool.completed", toolCallId: "1", status: "finished", result: "ok" });
      }
      decisions.push(await run.ask({ ...request("1"), name: "shell" }));
    });
    const agent = await createAgent({
      id: "external-ids",
      model,
      packages: [providerPackage("p", [{ id: "mock", async *generate() {} }])],
      slots: { store, loop },
      // `shell` is the vendor's own tool: the kernel's resume replay cannot run it, so the vendor's re-ask answers it.
      tools: { add: [workTool] },
      hooks: (hooks) => {
        hooks.on("tool.call", (payload) => (payload.name === "shell" ? { ask: "needs approval" } : undefined));
      },
    });
    const session = await agent.session({ id: "s", create: true });
    const first = await session.run("go");
    assert.equal(first.status, "suspended");
    assert.deepEqual(decisions, [{ allow: false, reason: "approval_pending" }]);
    const pending = first.pending ?? [];
    assert.equal(pending.length, 1);
    const stored = (await session.entries()).find((entry) => entry.kind === "suspended_run")?.data as {
      readonly state?: { readonly pendingCalls?: readonly { readonly call: ToolCallContent }[] };
    };
    const storedCall = stored.state?.pendingCalls?.[0]?.call;
    assert.match(storedCall?.id ?? "", /^call_/);
    assert.equal(storedCall?.providerId, "1");

    const resumed: AgentEvent[] = [];
    for await (const event of session.resume(pending.map((d) => ({ approvalId: d.approvalId, outcome: "allow_once" as const })))) {
      resumed.push(event);
    }
    assert.equal(resumed.at(-1)?.type, "run.completed");
    assert.deepEqual(decisions[1], { allow: true });
    assert.equal(of(resumed, "decision.pending").length, 0);
  });
});
