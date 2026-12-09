import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  fanOut,
  functionNode,
  gateNode,
  loopNode,
  resumeWorkflow,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  type WorkflowDefinition,
  type WorkflowNodeContext,
  workflowNode,
} from "../index.js";

/** A one-node child that counts its runs. */
function counterChild(id: string, onRun: (ctx: WorkflowNodeContext) => unknown) {
  return defineWorkflow({ id, revision: "1", nodes: { count: functionNode({ execute: onRun }) } });
}

/** `sub` → `gate` (fails `failures` times, back edge to `sub`) → `end`. */
function cyclicParent(child: WorkflowDefinition, failures: number) {
  let checks = 0;
  return defineWorkflow({
    id: "p3-parent",
    revision: "1",
    limits: { maxSupersteps: 20 },
    nodes: {
      sub: workflowNode({ workflow: child, activation: "any" }),
      gate: gateNode({
        onFail: "sub",
        check: () => {
          checks += 1;
          return checks <= failures ? { pass: false, reason: "again" } : { pass: true };
        },
      }),
      end: functionNode({ execute: () => "done" }),
    },
    edges: [
      ["sub", "gate"],
      ["gate", "sub"],
      ["gate", "end"],
    ],
  });
}

async function childStatus(checkpoints: WorkflowCheckpointAdapter, workflowId: string, runId: string) {
  return (await checkpoints.load({ workflowId, runId }))?.value.status;
}

/** Plan 249 Task 2 (ext-orchestration W3): a nested workflow runs a child per visit. */
describe("a nested workflow gets a child run per visit", () => {
  it("nested_workflow_reruns_on_each_visit_with_checkpoints", async () => {
    for (const checkpoints of [undefined, createMemoryWorkflowCheckpoints()]) {
      let runs = 0;
      const parent = cyclicParent(
        counterChild("p3-child", () => ++runs),
        2,
      );
      const result = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
      assert.equal(result.status, "succeeded");
      assert.equal(runs, 3, checkpoints ? "with checkpoints" : "without checkpoints");
      assert.equal(result.outputs.end, "done");
      if (checkpoints) {
        assert.equal(await childStatus(checkpoints, "p3-child", "run1~sub"), "succeeded");
        assert.equal(await childStatus(checkpoints, "p3-child", "run1~sub@1"), "succeeded");
        assert.equal(await childStatus(checkpoints, "p3-child", "run1~sub@2"), "succeeded");
      }
    }
  });

  it("nested_workflow_first_visit_id_unchanged", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let effects = 0;
    const child = counterChild("first-child", (ctx) => (ctx.resume ? ++effects : suspend({ reason: "approve" })));
    const parent = defineWorkflow({ id: "first-parent", revision: "1", nodes: { sub: workflowNode({ workflow: child }) } });
    const first = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    // The pre-0.15 id: a parent suspended before the change finds its child here.
    assert.equal(await childStatus(checkpoints, "first-child", "run1~sub"), "suspended");
    const resumed = await resumeWorkflow(parent, "run1", {
      checkpoints,
      resume: { decision: "approve", expectedVersion: first.version },
    });
    assert.equal(resumed.status, "succeeded");
    assert.equal(effects, 1);
    assert.equal(await childStatus(checkpoints, "first-child", "run1~sub"), "succeeded");
  });

  /** The child suspends on the parent's second visit only. */
  function suspendOnSecondVisit() {
    let runs = 0;
    const seen: string[] = [];
    const child = counterChild("later-child", (ctx) => {
      runs += 1;
      if (ctx.resume) {
        seen.push(`approved:${String(ctx.resume.input)}`);
        return "approved";
      }
      if (runs === 2) return suspend({ reason: "approve visit 2" });
      seen.push(`run:${runs}`);
      return runs;
    });
    return { parent: cyclicParent(child, 1), seen };
  }

  it("nested_workflow_suspended_on_later_visit_resumes_on_that_visit", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { parent, seen } = suspendOnSecondVisit();
    const first = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");
    assert.deepEqual(Object.keys(first.suspensions ?? {}), ["sub/count"]);
    assert.equal(await childStatus(checkpoints, "later-child", "run1~sub"), "succeeded");
    assert.equal(await childStatus(checkpoints, "later-child", "run1~sub@1"), "suspended");

    const resumed = await resumeWorkflow(parent, "run1", {
      checkpoints,
      resume: { decision: "approve", input: "yes", expectedVersion: first.version },
    });
    assert.equal(resumed.status, "succeeded");
    assert.deepEqual(seen, ["run:1", "approved:yes"]);
    assert.equal(await childStatus(checkpoints, "later-child", "run1~sub@1"), "succeeded");
    assert.equal(resumed.outputs.end, "done");
  });

  it("nested_deny_path_targets_the_visits_child", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { parent } = suspendOnSecondVisit();
    const first = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
    assert.equal(first.status, "suspended");

    await resumeWorkflow(parent, "run1", { checkpoints, resume: { decision: "deny", expectedVersion: first.version } });
    // The visit-1 child is denied; the visit-0 child keeps its finished record.
    const denied = await checkpoints.load({ workflowId: "later-child", runId: "run1~sub@1" });
    assert.notEqual(denied?.value.status, "suspended");
    assert.equal(denied?.value.nodes.count?.status, "denied");
    assert.equal(await childStatus(checkpoints, "later-child", "run1~sub"), "succeeded");
  });

  it("fan_out_workflow_items_get_visit_ids", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let runs = 0;
    const child = counterChild("item-child", () => ++runs);
    let checks = 0;
    const parent = defineWorkflow({
      id: "fan-parent",
      revision: "1",
      limits: { maxSupersteps: 20 },
      nodes: {
        fan: fanOut({ activation: "any", items: () => [0, 1], route: () => workflowNode({ workflow: child }) }),
        gate: gateNode({
          onFail: "fan",
          check: () => {
            checks += 1;
            return checks === 1 ? { pass: false, reason: "again" } : { pass: true };
          },
        }),
      },
      edges: [
        ["fan", "gate"],
        ["gate", "fan"],
      ],
    });
    const result = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
    assert.equal(result.status, "succeeded");
    assert.equal(runs, 4);
    for (const id of ["run1~fan%5B0%5D", "run1~fan%5B1%5D", "run1~fan%5B0%5D@1", "run1~fan%5B1%5D@1"]) {
      assert.equal(await childStatus(checkpoints, "item-child", id), "succeeded", id);
    }
  });

  // The loop-node check the plan asks for (W3 fixture with a loop in the cycle). It records today's behavior: a
  // revisited loop whose last iteration is done returns that output without running its body again, with or
  // without checkpoints (`executeNode` "loop" case). Plan 249 Further Actions holds the fix; flip this then.
  it("loop_node_revisit_in_a_cycle_replays_its_last_output", async () => {
    for (const checkpoints of [undefined, createMemoryWorkflowCheckpoints()]) {
      let bodyRuns = 0;
      let checks = 0;
      const parent = defineWorkflow({
        id: "loop-parent",
        revision: "1",
        limits: { maxSupersteps: 20 },
        nodes: {
          loop: loopNode({
            activation: "any",
            maxIterations: 10,
            execute: () => ++bodyRuns,
            until: () => true,
          }),
          gate: gateNode({
            onFail: "loop",
            check: () => {
              checks += 1;
              return checks <= 2 ? { pass: false, reason: "again" } : { pass: true };
            },
          }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
        ],
      });
      const result = await runWorkflow(parent, {}, { checkpoints, runId: "run1" });
      assert.equal(result.status, "succeeded");
      assert.equal(bodyRuns, 1, checkpoints ? "with checkpoints" : "without checkpoints");
    }
  });
});
