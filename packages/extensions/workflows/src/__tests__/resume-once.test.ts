import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  type AgentRunInterruption,
  askEveryTool,
  createAgent,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  agentNode,
  createMemoryWorkflowCheckpoints,
  createWorkflowTransitionChannel,
  defineWorkflow,
  functionNode,
  gateNode,
  humanGate,
  resumeWorkflow,
  runWorkflow,
  suspend,
  type WorkflowCheckpointValue,
  type WorkflowEvent,
} from "../index.js";

function workflowEvents(consume: (event: WorkflowEvent) => void) {
  const channel = createWorkflowTransitionChannel({ workflowId: "events", runId: "events" });
  void (async () => {
    for await (const event of channel.subscribe()) consume(event);
  })();
  return channel;
}

/** Plan 249 Task 1 (ext-orchestration W2): an approval releases its node for one visit only. */
describe("a resume releases its node once", () => {
  it("approved_resume_is_not_replayed_on_revisit", async () => {
    const ran: string[] = [];
    let checks = 0;
    const wf = defineWorkflow({
      id: "p2b",
      revision: "1",
      limits: { maxSupersteps: 20 },
      nodes: {
        build: functionNode({
          activation: "any",
          execute: () => {
            ran.push("build");
            return "built";
          },
        }),
        review: humanGate({ request: { kind: "confirm", title: "Ship it?" }, onFail: "build" }),
        verify: gateNode({
          onFail: "build",
          check: () => {
            checks += 1;
            return checks === 1 ? { pass: false, reason: "flaky" } : { pass: true };
          },
        }),
        ship: functionNode({
          execute: () => {
            ran.push("SHIP");
            return "shipped";
          },
        }),
      },
      edges: [
        ["build", "review"],
        ["review", "build"],
        ["review", "verify"],
        ["verify", "build"],
        ["verify", "ship"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    assert.deepEqual(Object.keys(first.suspensions ?? {}), ["review"]);

    const events: WorkflowEvent[] = [];
    const second = await resumeWorkflow(wf, "run1", {
      checkpoints,
      transitions: workflowEvents((event) => events.push(event)),
      resume: { decision: "approve", input: true, expectedVersion: first.version },
    });
    assert.equal(second.status, "suspended");
    assert.deepEqual(Object.keys(second.suspensions ?? {}), ["review"]);
    assert.deepEqual(ran, ["build", "build"]);
    // The result and the event still report this call's resume.
    assert.equal(second.resume?.nodeId, "review");
    assert.equal(second.resume?.decision, "approve");
    assert.equal(events.filter((event) => event.type === "workflow_resumed").length, 1);
    // The consumed resume is not persisted, so a later load cannot replay it.
    const stored = await checkpoints.load({ workflowId: "p2b", runId: "run1" });
    assert.equal(stored?.value.resume, undefined);

    const third = await resumeWorkflow(wf, "run1", {
      checkpoints,
      resume: { decision: "approve", input: true, expectedVersion: second.version },
    });
    assert.equal(third.status, "succeeded");
    assert.deepEqual(ran, ["build", "build", "SHIP"]);
  });

  it("approved_resume_survives_retry_within_one_visit", async () => {
    let attempts = 0;
    const wf = defineWorkflow({
      id: "retry",
      revision: "1",
      nodes: {
        ask: functionNode({
          retries: 1,
          retryBackoff: { stepMs: 1, maxMs: 1 },
          execute: (ctx) => {
            if (!ctx.resume) return suspend({ reason: "ask" });
            attempts += 1;
            if (attempts === 1) throw new Error("transient");
            return { answer: ctx.resume.input };
          },
        }),
      },
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "r1" });
    assert.equal(first.status, "suspended");
    const result = await resumeWorkflow(wf, "r1", {
      checkpoints,
      resume: { decision: "approve", input: "yes", expectedVersion: first.version },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(attempts, 2);
    assert.deepEqual(result.outputs.ask, { answer: "yes" });
  });

  it("crash_after_resume_before_settle_keeps_resume", async () => {
    const wf = defineWorkflow({
      id: "crash",
      revision: "1",
      nodes: {
        ask: functionNode({ execute: (ctx) => (ctx.resume ? { answer: ctx.resume.input } : suspend({ reason: "ask" })) }),
      },
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "c1" });
    assert.equal(first.status, "suspended");
    const record = await checkpoints.load({ workflowId: "crash", runId: "c1" });
    assert.ok(record);
    // What a process killed inside the released node leaves behind: the node running, the resume record kept.
    const killed: WorkflowCheckpointValue = {
      ...record.value,
      status: "running",
      suspension: undefined,
      suspensions: {},
      nodes: { ask: { ...record.value.nodes.ask!, status: "running" } },
      resume: {
        nodeId: "ask",
        decision: "approve",
        input: "approved",
        expectedVersion: record.version,
        resumedAt: new Date().toISOString(),
      },
    };
    await checkpoints.save({
      workflowId: "crash",
      runId: "c1",
      version: record.version + 1,
      expectedVersion: record.version,
      value: killed,
    });
    const result = await resumeWorkflow(wf, "c1", { checkpoints });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.outputs.ask, { answer: "approved" });
    const stored = await checkpoints.load({ workflowId: "crash", runId: "c1" });
    assert.equal(stored?.value.resume, undefined);
  });

  it("consumed_resume_in_an_old_checkpoint_is_not_reloaded", async () => {
    // A checkpoint written before this fix keeps the resume after its node succeeded; the node revisit must ask again.
    let calls = 0;
    const wf = defineWorkflow({
      id: "legacy-consumed",
      revision: "1",
      nodes: {
        ask: functionNode({
          execute: (ctx) => {
            calls += 1;
            return ctx.resume ? { answer: ctx.resume.input } : suspend({ reason: "ask" });
          },
        }),
      },
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "l1" });
    const record = await checkpoints.load({ workflowId: "legacy-consumed", runId: "l1" });
    assert.ok(record);
    await checkpoints.save({
      workflowId: "legacy-consumed",
      runId: "l1",
      version: record.version + 1,
      expectedVersion: record.version,
      value: {
        ...record.value,
        status: "running",
        suspension: undefined,
        suspensions: {},
        nodes: { ask: { ...record.value.nodes.ask!, status: "failed", error: { message: "boom" } } },
        resume: { nodeId: "ask", decision: "approve", input: "old", expectedVersion: first.version, resumedAt: new Date().toISOString() },
      },
    });
    const result = await resumeWorkflow(wf, "l1", { checkpoints });
    assert.equal(result.status, "suspended");
    assert.equal(calls, 2);
  });

  it("agent_node_revisit_runs_fresh_after_approval", async () => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call" as const, call: toolCallContent("c1", "write", {}) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("written");
        yield providerDone();
      },
    };
    let interruption: AgentRunInterruption | undefined;
    const worker = await createAgent({
      id: "gated",
      model: { provider: "mock", model: "m" },
      hooks(hooks) {
        askEveryTool()(hooks);
        hooks.on("run.suspended", (event: { interruption?: AgentRunInterruption }) => {
          interruption = event.interruption;
        });
      },
      packages: [providerPackage("gated-provider", [provider])],
      tools: {
        add: [
          {
            name: "write",
            parameters: {},
            execute: (_a: unknown, c: { toolCallId: string }) => ({ toolCallId: c.toolCallId, name: "write", value: "done" }),
          },
        ],
      },
    });
    const calls: string[] = [];
    const counted = new Proxy(worker, {
      get(target, property) {
        if (property !== "session") return Reflect.get(target, property, target);
        return async (...args: Parameters<Agent["session"]>) => {
          const session = await target.session(...args);
          return new Proxy(session, {
            get(inner, key) {
              const value = Reflect.get(inner, key, inner);
              if (key === "run" || key === "resume") calls.push(key);
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
        };
      },
    });
    let checks = 0;
    const wf = defineWorkflow({
      id: "agent-revisit",
      revision: "1",
      limits: { maxSupersteps: 20 },
      nodes: {
        build: agentNode({ agent: counted, activation: "any", input: () => "write it" }),
        verify: gateNode({
          onFail: "build",
          check: () => {
            checks += 1;
            return checks === 1 ? { pass: false, reason: "again" } : { pass: true };
          },
        }),
        done: functionNode({ execute: () => "done" }),
      },
      edges: [
        ["build", "verify"],
        ["verify", "build"],
        ["verify", "done"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "a1" });
    assert.equal(first.status, "suspended");
    const approvalId = interruption?.pendingDecisions?.[0]?.approvalId;
    assert.ok(approvalId);
    const result = await resumeWorkflow(wf, "a1", {
      checkpoints,
      resume: { decision: "approve", input: [{ approvalId, outcome: "allow_once" }], expectedVersion: first.version },
    });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(calls, ["run", "resume", "run"]);
  });
});
