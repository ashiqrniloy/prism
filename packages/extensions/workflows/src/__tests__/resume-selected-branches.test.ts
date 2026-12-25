import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  conditionalNode,
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  functionNode,
  gateNode,
  resumeWorkflow,
  routeNode,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  WorkflowCheckpointError,
  type WorkflowCheckpointValue,
} from "../index.js";
import { type RuntimeNodeState, resumeReadySet } from "../run/main.js";

/** Records that a node ran and returns its result. */
function step<T>(ran: string[], name: string, value: T): T {
  ran.push(name);
  return value;
}

function abortThen<T>(controller: AbortController, value: T): T {
  controller.abort();
  return value;
}

/** Rewrites a stored checkpoint, as a host-built or older record would look. */
async function rewrite(
  checkpoints: WorkflowCheckpointAdapter,
  workflowId: string,
  runId: string,
  change: (value: WorkflowCheckpointValue) => unknown,
): Promise<number> {
  const record = await checkpoints.load({ workflowId, runId });
  assert.ok(record);
  await checkpoints.save({
    workflowId,
    runId,
    version: record.version + 1,
    expectedVersion: record.version,
    value: change(structuredClone(record.value)) as WorkflowCheckpointValue,
  });
  return record.version + 1;
}

describe("a resumed superstep workflow runs only the nodes the run selected (plan 241 Task 6)", () => {
  it("a_failed_run_resumed_twice_does_not_run_the_unselected_branch", async () => {
    const ran: string[] = [];
    let broken = true;
    const wf = defineWorkflow({
      id: "route-failed",
      revision: "1",
      nodes: {
        r: routeNode({ select: () => ["work"] }),
        work: functionNode({
          execute: () => {
            if (broken) throw new Error("broken");
            return step(ran, "work", 1);
          },
        }),
        ask: functionNode({ execute: (ctx) => (ctx.resume ? 1 : suspend({ reason: "review" })) }),
        deploy: functionNode({ execute: () => step(ran, "deploy", 1) }),
      },
      edges: [
        ["r", "work"],
        ["r", "deploy"],
        ["work", "ask"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: "r1" }), /broken/);
    broken = false;
    const suspended = await resumeWorkflow(wf, "r1", { checkpoints });
    assert.equal(suspended.status, "suspended");
    assert.deepEqual((await checkpoints.load({ workflowId: "route-failed", runId: "r1" }))?.value.readyNodeIds, []);
    const resume = { decision: "approve" as const, expectedVersion: suspended.version };
    assert.equal((await resumeWorkflow(wf, "r1", { checkpoints, resume })).status, "succeeded");
    assert.deepEqual(ran, ["work"]);
  });

  it("a_node_stopped_by_a_failed_sibling_runs_again_on_resume", async () => {
    const ran: string[] = [];
    let broken = true;
    const started = Promise.withResolvers<void>();
    const wf = defineWorkflow({
      id: "sibling",
      revision: "1",
      limits: { maxSupersteps: 9 },
      nodes: {
        a: functionNode({
          execute: async () => {
            if (!broken) return 1;
            await started.promise;
            throw new Error("broken");
          },
        }),
        b: functionNode({
          execute: (ctx) => {
            if (!broken) return step(ran, "b", 1);
            started.resolve();
            return new Promise((_resolve, reject) => ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason)));
          },
        }),
        end: functionNode({ execute: () => step(ran, "end", 1) }),
      },
      edges: [["b", "end"]],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: "r1" }), /broken/);
    broken = false;
    assert.equal((await resumeWorkflow(wf, "r1", { checkpoints })).status, "succeeded");
    assert.deepEqual(ran, ["b", "end"]);
  });

  it("resume_after_route_runs_only_the_selected_branch", async () => {
    const ran: string[] = [];
    const wf = defineWorkflow({
      id: "route-resume",
      revision: "1",
      nodes: {
        r: routeNode({ select: () => ["x"] }),
        x: functionNode({
          execute: (ctx) => {
            ran.push("x");
            return ctx.resume ? "x-done" : suspend({ reason: "review" });
          },
        }),
        y: functionNode({
          execute: () => {
            ran.push("y");
            return "y-done";
          },
        }),
      },
      edges: [
        ["r", "x"],
        ["r", "y"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    const second = await resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", expectedVersion: first.version } });
    assert.equal(second.status, "succeeded");
    assert.deepEqual(ran, ["x", "x"]);
    assert.equal(second.outputs.y, undefined);
  });

  it("resume_after_failed_gate_does_not_deploy", async () => {
    const ran: string[] = [];
    let builds = 0;
    const wf = defineWorkflow({
      id: "gate-resume",
      revision: "1",
      nodes: {
        build: functionNode({
          activation: "any",
          execute: (ctx) => {
            if (ctx.resume) {
              ran.push("build(resumed)");
              return "b";
            }
            builds += 1;
            ran.push(`build${builds}`);
            return builds === 2 ? suspend({ reason: "need input" }) : "b";
          },
        }),
        gate: gateNode({ check: () => ({ pass: false, reason: "tests failed" }), maxIterations: 2 }),
        deploy: functionNode({
          execute: () => {
            ran.push("DEPLOY");
            return "deployed";
          },
        }),
      },
      edges: [
        ["build", "gate"],
        ["gate", "build"],
        ["gate", "deploy"],
      ],
      limits: { maxSupersteps: 20 },
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    // The gate keeps failing, so the resumed run ends on the gate's own limit; it never deploys.
    await resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", expectedVersion: first.version } }).catch(
      () => undefined,
    );
    assert.ok(ran.includes("build(resumed)"));
    assert.ok(!ran.includes("DEPLOY"), ran.join(","));
  });

  it("resume_after_abort_runs_only_the_selected_branch", async () => {
    const ran: string[] = [];
    const controller = new AbortController();
    const wf = defineWorkflow({
      id: "route-abort",
      revision: "1",
      nodes: {
        r: routeNode({ select: () => abortThen(controller, ["x"]) }),
        x: functionNode({ execute: () => step(ran, "x", "x-done") }),
        y: functionNode({ execute: () => step(ran, "y", "y-done") }),
      },
      edges: [
        ["r", "x"],
        ["r", "y"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await assert.rejects(runWorkflow(wf, {}, { checkpoints, runId: "run1", signal: controller.signal }), /abort/i);
    const resumed = await resumeWorkflow(wf, "run1", { checkpoints });
    assert.equal(resumed.status, "succeeded");
    assert.deepEqual(ran, ["x"]);
  });

  it("resume_in_dag_mode_still_releases_successors", async () => {
    const ran: string[] = [];
    const wf = defineWorkflow({
      id: "dag-resume",
      revision: "1",
      nodes: {
        a: functionNode({ execute: () => step(ran, "a", "a") }),
        b: functionNode({ execute: (ctx) => step(ran, "b", ctx.resume ? "b" : suspend({ reason: "review" })) }),
        c: functionNode({ execute: () => step(ran, "c", "c") }),
      },
      edges: [
        ["a", "b"],
        ["b", "c"],
      ],
    });
    assert.notEqual(wf.execution, "supersteps");
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    const second = await resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", expectedVersion: first.version } });
    assert.equal(second.status, "succeeded");
    assert.deepEqual(ran, ["a", "b", "b", "c"]);
  });

  it("conditional_in_dag_mode_keeps_unselected_branch_skipped", async () => {
    const ran: string[] = [];
    const wf = defineWorkflow({
      id: "dag-conditional-resume",
      revision: "1",
      nodes: {
        check: conditionalNode({ when: async () => false, else: ["fallback"] }),
        expensive: functionNode({ execute: () => step(ran, "expensive", "nope") }),
        fallback: functionNode({ execute: (ctx) => step(ran, "fallback", ctx.resume ? "ok" : suspend({ reason: "review" })) }),
      },
      edges: [
        ["check", "expensive"],
        ["check", "fallback"],
      ],
    });
    assert.notEqual(wf.execution, "supersteps");
    const checkpoints = createMemoryWorkflowCheckpoints();
    const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    const saved = await checkpoints.load({ workflowId: wf.id, runId: "run1" });
    assert.equal(saved?.value.nodes.expensive?.status, "skipped");
    const second = await resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", expectedVersion: first.version } });
    assert.equal(second.status, "succeeded");
    assert.deepEqual(ran, ["fallback", "fallback"]);
    assert.equal(second.outputs.expensive, undefined);
  });

  it("resume_with_empty_pending_activations", async () => {
    const ran: string[] = [];
    let held = true;
    const wf = defineWorkflow({
      id: "empty-pending",
      revision: "1",
      nodes: {
        r: routeNode({ select: () => ["x"] }),
        x: functionNode({ execute: () => step(ran, "x", held ? suspend({ reason: "review" }) : "x-done") }),
        y: functionNode({ execute: () => step(ran, "y", "y-done") }),
      },
      edges: [
        ["r", "x"],
        ["r", "y"],
      ],
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    // A killed run whose ready set names x, with no pending activations recorded.
    await rewrite(checkpoints, wf.id, "run1", (value) => {
      const { suspension: _single, suspensions: _all, ...rest } = value;
      return {
        ...rest,
        status: "running",
        readyNodeIds: ["x"],
        nodes: { ...value.nodes, x: { nodeId: "x", status: "pending" } },
        execution: { ...value.execution!, pending: {} },
      };
    });
    held = false;
    ran.length = 0;
    const resumed = await resumeWorkflow(wf, "run1", { checkpoints });
    assert.equal(resumed.status, "succeeded");
    assert.deepEqual(ran, ["x"]);
    assert.equal(resumed.outputs.y, undefined);
  });

  it("checkpoint_without_ready_node_ids_fails_closed", async () => {
    const wf = defineWorkflow({
      id: "no-ready",
      revision: "1",
      nodes: { x: functionNode({ execute: (ctx) => (ctx.resume ? "x" : suspend({ reason: "review" })) }) },
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await runWorkflow(wf, {}, { checkpoints, runId: "run1" });
    const version = await rewrite(checkpoints, wf.id, "run1", (value) => {
      const { readyNodeIds: _ready, ...rest } = value;
      return rest;
    });
    await assert.rejects(
      resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", expectedVersion: version } }),
      (error: unknown) => error instanceof WorkflowCheckpointError && /readyNodeIds/.test(error.message),
    );
  });

  it("resume_ready_set_modes", () => {
    const states = (entries: Record<string, RuntimeNodeState["status"]>) =>
      new Map(Object.entries(entries).map(([nodeId, status]) => [nodeId, { nodeId, status } as RuntimeNodeState]));
    // r ran and selected x; x waits on the released suspension; y was never selected.
    const base = {
      readyNodeIds: [],
      saved: {},
      remainingIndegree: new Map([
        ["r", 0],
        ["x", 0],
        ["y", 0],
      ]),
      completed: new Set(["r"]),
      interrupted: [],
      owner: "x",
    };
    const dag = states({ r: "succeeded", x: "suspended", y: "pending" });
    assert.deepEqual(resumeReadySet({ ...base, mode: "dag", nodes: dag }), ["x", "y"]);
    const supersteps = states({ r: "succeeded", x: "suspended", y: "pending" });
    assert.deepEqual(resumeReadySet({ ...base, mode: "supersteps", nodes: supersteps }), ["x"]);
    assert.equal(supersteps.get("x")?.status, "ready");
    assert.equal(supersteps.get("y")?.status, "pending");
    // A failed node is retried, and the checkpoint's ready ids are kept.
    const failed = states({ r: "succeeded", x: "ready", y: "pending" });
    assert.deepEqual(
      resumeReadySet({
        ...base,
        mode: "supersteps",
        nodes: failed,
        owner: undefined,
        readyNodeIds: [],
        saved: { x: { nodeId: "x", status: "failed" } },
      }),
      ["x"],
    );
  });
});
