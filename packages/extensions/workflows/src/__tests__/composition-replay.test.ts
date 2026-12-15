import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor } from "@arnilo/prism";
import {
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  functionNode,
  replayWorkflow,
  runWorkflow,
  suspend,
  WorkflowCheckpointError,
  WorkflowRuntimeError,
  workflowNode,
} from "../index.js";

const ownership = { tenantId: "tenant-a", userId: "user-a" } as const;

describe("workflow composition and state", () => {
  test("shares validated bounded state through a nested workflow", async () => {
    const validated: unknown[] = [];
    const child = defineWorkflow({
      revision: "1",
      id: "child",
      nodes: {
        update: functionNode({
          execute: async (ctx) => {
            await ctx.updateState({ child: true });
            return ctx.stateVersion;
          },
        }),
      },
    });
    const parent = defineWorkflow({
      revision: "1",
      id: "parent",
      state: { initial: { count: 1 }, schema: { type: "object" } },
      nodes: {
        nested: workflowNode({ workflow: child }),
        finish: functionNode({ execute: (ctx) => ctx.state }),
      },
      edges: [["nested", "finish"]],
    });

    const result = await runWorkflow(parent, null, {
      validateState: ({ value }) => {
        validated.push(value);
      },
    });
    assert.deepEqual(result.state, { count: 1, child: true });
    assert.deepEqual(result.outputs.finish, { count: 1, child: true });
    assert.ok(validated.length >= 2);
  });

  test("bubbles nested suspension and resumes child with parent approval", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let effects = 0;
    const child = defineWorkflow({
      revision: "1",
      id: "review-child",
      nodes: {
        review: functionNode({ execute: (ctx) => (ctx.resume ? ++effects : suspend({ reason: "approve child" })) }),
      },
    });
    const parent = defineWorkflow({
      revision: "1",
      id: "review-parent",
      nodes: { child: workflowNode({ workflow: child }) },
    });
    const first = await runWorkflow(parent, null, { checkpoints, ownership });
    assert.equal(first.status, "suspended");
    const resumed = await (await import("../index.js")).resumeWorkflow(
      parent,
      { runId: first.runId },
      {
        checkpoints,
        ownership,
        resume: { decision: "approve", expectedVersion: first.version },
      },
    );
    assert.equal(resumed.status, "succeeded");
    assert.equal(effects, 1);

    const deniedFirst = await runWorkflow(parent, null, { checkpoints, ownership, runId: "deny-parent" });
    const denied = await (await import("../index.js")).resumeWorkflow(
      parent,
      { runId: deniedFirst.runId },
      {
        checkpoints,
        ownership,
        resume: { decision: "deny", expectedVersion: deniedFirst.version },
      },
    );
    assert.equal(denied.status, "denied");
    const childRecord = await checkpoints.load({
      workflowId: child.id,
      runId: "deny-parent~child",
      ownership,
    });
    assert.equal(childRecord?.value.status, "denied");
  });

  test("includes nested revisions in resume and replay identity", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const child = defineWorkflow({ revision: "1", id: "revision-child", nodes: { done: functionNode({ execute: () => true }) } });
    const parent = defineWorkflow({ revision: "1", id: "revision-parent", nodes: { child: workflowNode({ workflow: child }) } });
    const source = await runWorkflow(parent, null, { checkpoints, ownership });
    const changedChild = defineWorkflow({ revision: "2", id: child.id, nodes: child.nodes });
    const changedParent = defineWorkflow({ revision: "1", id: parent.id, nodes: { child: workflowNode({ workflow: changedChild }) } });
    await assert.rejects(
      (await import("../index.js")).resumeWorkflow(changedParent, { runId: source.runId }, { checkpoints, ownership }),
      /definition hash mismatch/i,
    );
    await assert.rejects(
      replayWorkflow(changedParent, { sourceRunId: source.runId, fromNodeId: "child" }, { checkpoints, ownership }),
      /definition hash mismatch/i,
    );
  });

  test("enforces inherited nesting and state ceilings", async () => {
    const leaf = defineWorkflow({ revision: "1", id: "leaf", nodes: { done: functionNode({ execute: () => true }) } });
    const child = defineWorkflow({ revision: "1", id: "middle", nodes: { leaf: workflowNode({ workflow: leaf }) } });
    const parent = defineWorkflow({
      revision: "1",
      id: "top",
      limits: { maxNestedDepth: 1 },
      nodes: { child: workflowNode({ workflow: child }) },
    });
    await assert.rejects(
      runWorkflow(parent, null),
      (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_NESTED_DEPTH",
    );

    const bounded = defineWorkflow({
      revision: "1",
      id: "bounded-state",
      limits: { maxStateBytes: 32 },
      nodes: { update: functionNode({ execute: (ctx) => ctx.updateState({ value: "x".repeat(64) }) }) },
    });
    await assert.rejects(runWorkflow(bounded, null), /Workflow state exceeds max bytes/);

    const secret = defineWorkflow({
      revision: "1",
      id: "redacted-state",
      state: { initial: { token: "state-canary" } },
      nodes: { done: functionNode({ execute: (ctx) => ctx.state }) },
    });
    const safe = await runWorkflow(secret, null, { redactor: createSecretRedactor(["state-canary"]) });
    assert.doesNotMatch(JSON.stringify(safe), /state-canary/);
  });
});

describe("workflow replay", () => {
  test("reruns only selected downstream nodes with immutable lineage and pre-node state", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const calls = { prepare: 0, review: 0, publish: 0 };
    const workflow = defineWorkflow({
      revision: "1",
      id: "replayable",
      state: { initial: { version: 0 } },
      nodes: {
        prepare: functionNode({
          execute: async (ctx) => {
            calls.prepare += 1;
            await ctx.updateState({ version: 1 });
            return "prepared";
          },
        }),
        review: functionNode({
          execute: async (ctx) => {
            calls.review += 1;
            await ctx.updateState({ reviewed: calls.review });
            return ctx.state;
          },
        }),
        publish: functionNode({ execute: () => ++calls.publish }),
      },
      edges: [
        ["prepare", "review"],
        ["review", "publish"],
      ],
    });
    const source = await runWorkflow(workflow, null, { checkpoints, ownership });
    const before = await checkpoints.load({ workflowId: workflow.id, runId: source.runId, ownership });
    const replay = await replayWorkflow(
      workflow,
      {
        sourceRunId: source.runId,
        fromNodeId: "review",
      },
      { checkpoints, ownership },
    );
    const after = await checkpoints.load({ workflowId: workflow.id, runId: source.runId, ownership });

    assert.deepEqual(calls, { prepare: 1, review: 2, publish: 2 });
    assert.deepEqual(replay.state, { version: 1, reviewed: 2 });
    assert.equal(replay.lineage?.sourceRunId, source.runId);
    assert.equal(replay.lineage?.fromNodeId, "review");
    assert.deepEqual(after, before);
  });

  test("state_history_keeps_version_zero", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = defineWorkflow({
      revision: "1",
      id: "history-window",
      limits: { maxStateHistory: 2 },
      nodes: {
        update: functionNode({
          execute: async (ctx) => {
            for (let step = 1; step <= 5; step += 1) await ctx.updateState({ step });
          },
        }),
      },
    });
    const run = await runWorkflow(workflow, null, { checkpoints, ownership, initialState: { start: true } });
    assert.equal(run.status, "succeeded");
    assert.deepEqual(run.state, { start: true, step: 5 });
    const saved = await checkpoints.load({ workflowId: workflow.id, runId: run.runId, ownership });
    assert.equal(saved?.value.stateVersion, 5);
    assert.deepEqual(Object.keys(saved?.value.stateHistory ?? {}).sort(), ["0", "4", "5"]);
    assert.deepEqual(saved?.value.stateHistory?.["0"], { start: true });
    assert.deepEqual(saved?.value.stateHistory?.["4"], { start: true, step: 4 });
  });

  test("replay_from_evicted_version_fails_closed", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = defineWorkflow({
      revision: "1",
      id: "evicted-replay",
      limits: { maxStateHistory: 1 },
      nodes: {
        first: functionNode({ execute: (ctx) => ctx.updateState({ first: true }) }),
        second: functionNode({ execute: (ctx) => ctx.updateState({ second: true }) }),
        third: functionNode({ execute: (ctx) => ctx.updateState({ third: true }) }),
      },
      edges: [
        ["first", "second"],
        ["second", "third"],
      ],
    });
    const source = await runWorkflow(workflow, null, { checkpoints, ownership });
    assert.equal(source.status, "succeeded");
    // `second` started at version 1, which the window (version 0 and the newest one) no longer keeps.
    await assert.rejects(
      replayWorkflow(workflow, { sourceRunId: source.runId, fromNodeId: "second" }, { checkpoints, ownership }),
      (error: unknown) =>
        error instanceof WorkflowCheckpointError &&
        error.code === "ERR_PRISM_WORKFLOW_STATE_EVICTED" &&
        error.message === "state version 1 is no longer kept (maxStateHistory 1)",
    );
    // Version 0 is pinned: replay from the first node still restores the initial state.
    const replay = await replayWorkflow(workflow, { sourceRunId: source.runId, fromNodeId: "first" }, { checkpoints, ownership });
    assert.deepEqual(replay.state, { first: true, second: true, third: true });
  });

  test("rejects replay across ownership", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = defineWorkflow({
      revision: "1",
      id: "ownership-replay",
      nodes: {
        prepare: functionNode({ execute: () => 1 }),
        after: functionNode({ execute: () => true }),
      },
      edges: [["prepare", "after"]],
    });
    const source = await runWorkflow(workflow, null, { checkpoints, ownership });
    await assert.rejects(
      replayWorkflow(
        workflow,
        { sourceRunId: source.runId, fromNodeId: "after" },
        {
          checkpoints,
          ownership: { tenantId: "tenant-b", userId: "user-b" },
        },
      ),
    );
  });
});
