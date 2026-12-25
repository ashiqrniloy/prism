// Plan 254 Task 10: `decision.resolved` carries the kernel-set principal of the caller that resolved
// the decision — `RunOptions.principal` (or `AgentConfig.principal`) on `session.resume`, and the
// active run principal on the inline `HostUi` path. Never read from tool output or metadata.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type AgentEvent,
  type HostUi,
  type HostUiResponse,
  type HookRegistrar,
  type ModelProvider,
  type Principal,
  type ProviderEvent,
} from "../index.js";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "../testing/index.js";

const MODEL = { provider: "mock", model: "mock-1" } as const;

function mockProvider(turns: readonly (readonly ProviderEvent[])[]) {
  let index = 0;
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      const events = turns[index++] ?? [providerTextDelta("done"), providerDone()];
      for (const event of events) yield event;
    },
  };
  return definePackage({
    name: "@test/decision-principal-provider",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
}

function askEveryTool(reason = "Approve?"): (hooks: HookRegistrar) => void {
  return (hooks) => {
    hooks.on("tool.call", () => ({ ask: reason }));
  };
}

function fixedUi(response: HostUiResponse): HostUi {
  return { request: (async () => response) as HostUi["request"] };
}

function decisionResolvedEvents(events: readonly AgentEvent[]) {
  return events.filter((event): event is Extract<AgentEvent, { type: "decision.resolved" }> => event.type === "decision.resolved");
}

async function createAskAgent(options: {
  readonly principal?: Principal;
  readonly hostUi?: HostUi;
  readonly toolOutput?: Record<string, unknown>;
}) {
  const store = createMemorySessionStore();
  let executed = 0;
  const agent = await createAgent({
    id: "decision-principal-agent",
    model: MODEL,
    ...(options.principal ? { principal: options.principal } : {}),
    ...(options.hostUi ? { host: { ui: options.hostUi } } : {}),
    slots: { store },
    hooks: askEveryTool(),
    packages: [
      mockProvider([
        [providerToolCall(toolCallContent("call-1", "deploy", { target: "prod" })), providerDone()],
        [providerTextDelta("done"), providerDone()],
      ]),
    ],
    tools: {
      add: [
        {
          name: "deploy",
          parameters: { type: "object" },
          execute: (_args, ctx) => {
            executed += 1;
            return { toolCallId: ctx.toolCallId, name: "deploy", value: options.toolOutput ?? { ok: true } };
          },
        },
      ],
    },
  });
  return { agent, store, executed: () => executed };
}

describe("decision.resolved kernel principal (plan 254 Task 10)", () => {
  it("decision_resolved_carries_kernel_principal", async () => {
    const requester: Principal = { kind: "user", id: "u1" };
    const approver: Principal = { kind: "user", id: "lead-7", displayName: "Lead 7" };
    const { agent, executed } = await createAskAgent({ principal: requester });
    const session = await agent.session({ id: "s-resume", create: true });

    const first = await session.run("ship", { principal: requester });
    assert.equal(first.status, "suspended");
    assert.equal(first.pending?.length, 1);

    const events: AgentEvent[] = [];
    for await (const event of session.resume(
      first.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
      { principal: approver },
    )) {
      events.push(event);
    }
    const resolved = decisionResolvedEvents(events);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.via, "resume");
    assert.deepEqual(resolved[0]?.principal, approver);
    assert.equal(executed(), 1);
    await agent.dispose();
  });

  it("resume_falls_back_to_agent_default_principal_and_omits_when_absent", async () => {
    const fallbackPrincipal: Principal = { kind: "service", id: "agent-default" };
    const withDefault = await createAskAgent({ principal: fallbackPrincipal });
    const s1 = await withDefault.agent.session({ id: "s-default", create: true });
    const p1 = await s1.run("ship");
    assert.equal(p1.status, "suspended");
    const e1: AgentEvent[] = [];
    for await (const event of s1.resume(
      p1.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
    )) {
      e1.push(event);
    }
    const r1 = decisionResolvedEvents(e1);
    assert.equal(r1.length, 1);
    assert.deepEqual(r1[0]?.principal, fallbackPrincipal);
    await withDefault.agent.dispose();

    const withoutDefault = await createAskAgent({});
    const s2 = await withoutDefault.agent.session({ id: "s-none", create: true });
    const p2 = await s2.run("ship");
    assert.equal(p2.status, "suspended");
    const e2: AgentEvent[] = [];
    for await (const event of s2.resume(
      p2.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "reject_once" as const })),
    )) {
      e2.push(event);
    }
    const r2 = decisionResolvedEvents(e2);
    assert.equal(r2.length, 1);
    assert.equal("principal" in r2[0]!, false, "principal is omitted when neither run options nor agent config sets one");
    await withoutDefault.agent.dispose();
  });

  it("inline_decision_resolved_uses_active_principal_and_ignores_tool_output_or_metadata", async () => {
    const agentPrincipal: Principal = { kind: "service", id: "agent-default" };
    const runPrincipal: Principal = { kind: "user", id: "u-inline" };
    const { agent } = await createAskAgent({
      principal: agentPrincipal,
      hostUi: fixedUi({ status: "answered", value: true }),
      toolOutput: { principal: { kind: "user", id: "spoofed-from-tool" } },
    });
    const session = await agent.session({ id: "s-inline", create: true });
    const events: AgentEvent[] = [];
    for await (const event of session.stream("ship", {
      principal: runPrincipal,
      metadata: { principal: { kind: "user", id: "spoofed-from-metadata" } },
    })) {
      events.push(event);
    }
    const resolved = decisionResolvedEvents(events);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.via, "inline");
    assert.deepEqual(resolved[0]?.principal, runPrincipal);
    await agent.dispose();

    // Without any principal, inline resolution also omits `principal`.
    const unscoped = await createAskAgent({ hostUi: fixedUi({ status: "answered", value: false }) });
    const s2 = await unscoped.agent.session({ id: "s-inline-none", create: true });
    const e2: AgentEvent[] = [];
    for await (const event of s2.stream("ship", { metadata: { principal: { kind: "user", id: "spoofed" } } })) {
      e2.push(event);
    }
    const r2 = decisionResolvedEvents(e2);
    assert.equal(r2.length, 1);
    assert.equal(r2[0]?.via, "inline");
    assert.equal("principal" in r2[0]!, false);
    await unscoped.agent.dispose();
  });
});
