import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { JsonObject } from "@arnilo/prism";
import {
  createMemoryWorkflowCheckpoints,
  createWorkflowTransitionChannel,
  DEFAULT_MAX_CHECKPOINT_BYTES,
  DEFAULT_MAX_NODE_OUTPUT_BYTES,
  DEFAULT_MAX_STATE_BYTES,
  DEFAULT_MAX_STATE_HISTORY,
  defineWorkflow,
  functionNode,
  loopNode,
  resumeWorkflow,
  routeNode,
  runWorkflow,
  WorkflowRuntimeError,
} from "../index.js";
import { measureJsonBytes } from "../util.js";

function exactSizedState(version: number, targetBytes: number): JsonObject {
  const base: JsonObject = { v: version, pad: "" };
  const overhead = measureJsonBytes(base);
  const padLen = targetBytes - overhead;
  assert.ok(padLen >= 0, `targetBytes ${targetBytes} smaller than base overhead ${overhead}`);
  const state: JsonObject = { v: version, pad: "s".repeat(padLen) };
  assert.equal(measureJsonBytes(state), targetBytes);
  return state;
}

describe("workflow checkpoint bounds and default limit agreement (plan 260 Task 7)", () => {
  it("oversized_checkpoint_fails_node_before_success", async () => {
    const oneMiB = 1024 * 1024;
    const payloadA = "a".repeat(600_000);
    const payloadB = "b".repeat(600_000);

    // Case 1: explicit 1 MiB limit set on the checkpoint adapter (probe P7).
    {
      const checkpoints = createMemoryWorkflowCheckpoints({ maxCheckpointBytes: oneMiB });
      let bRuns = 0;
      const wf = defineWorkflow({
        id: "p7-adapter-limit",
        revision: "1",
        nodes: {
          a: functionNode({ execute: () => payloadA }),
          b: functionNode({
            retries: 2,
            execute: () => {
              bRuns += 1;
              return payloadB;
            },
          }),
        },
        edges: [["a", "b"]],
      });

      const transitions = createWorkflowTransitionChannel({ workflowId: wf.id, runId: "p7-adapter" });
      const events: { type: string; nodeId?: string; error?: { code?: string | number } }[] = [];
      const drain = (async () => {
        for await (const event of transitions.subscribe()) {
          events.push({
            type: event.type,
            ...("nodeId" in event ? { nodeId: event.nodeId } : {}),
            ...("error" in event ? { error: event.error } : {}),
          });
        }
      })();

      await assert.rejects(
        () => runWorkflow(wf, null, { checkpoints, runId: "p7-adapter", transitions }),
        (error: unknown) =>
          error instanceof WorkflowRuntimeError &&
          error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS" &&
          /^checkpoint would exceed maxCheckpointBytes \(\d+ > 1048576\)$/.test(error.message),
      );
      await drain;

      assert.equal(bRuns, 1, "checkpoint bounds failure must not retry b");
      assert.ok(
        events.some((e) => e.type === "node_finished" && e.nodeId === "a"),
        "a should finish",
      );
      assert.ok(
        !events.some((e) => e.type === "node_finished" && e.nodeId === "b"),
        "b must not be recorded as finished before bounds check",
      );
      assert.ok(
        events.some((e) => e.type === "node_failed" && e.nodeId === "b" && e.error?.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS"),
        "b must emit node_failed with ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );

      const saved = await checkpoints.load({ workflowId: wf.id, runId: "p7-adapter" });
      assert.equal(saved?.value.status, "failed");
      assert.equal(saved?.value.nodes.a?.status, "succeeded");
      assert.equal(saved?.value.nodes.a?.output, payloadA);
      assert.equal(saved?.value.nodes.b?.status, "failed");
      assert.equal(saved?.value.nodes.b?.output, undefined);
      assert.equal(saved?.value.nodes.b?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    }

    // Case 2: explicit 1 MiB limit set on WorkflowDefinition.limits.maxCheckpointBytes.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const wf = defineWorkflow({
        id: "p7-wf-limit",
        revision: "1",
        limits: { maxCheckpointBytes: oneMiB },
        nodes: {
          a: functionNode({ execute: () => payloadA }),
          b: functionNode({ execute: () => payloadB }),
        },
        edges: [["a", "b"]],
      });

      await assert.rejects(
        () => runWorkflow(wf, null, { checkpoints, runId: "p7-wf" }),
        (error: unknown) =>
          error instanceof WorkflowRuntimeError &&
          error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS" &&
          /^checkpoint would exceed maxCheckpointBytes \(\d+ > 1048576\)$/.test(error.message),
      );

      const saved = await checkpoints.load({ workflowId: wf.id, runId: "p7-wf" });
      assert.equal(saved?.value.status, "failed");
      assert.equal(saved?.value.nodes.b?.status, "failed");
      assert.equal(saved?.value.nodes.b?.output, undefined);
      assert.equal(saved?.value.nodes.b?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    }
  });

  it("failed_for_checkpoint_bounds_is_not_rerun_on_resume", async () => {
    const oneMiB = 1024 * 1024;
    const checkpoints = createMemoryWorkflowCheckpoints({ maxCheckpointBytes: oneMiB });
    let aRuns = 0;
    let bRuns = 0;

    const wf = defineWorkflow({
      id: "p7-no-rerun",
      revision: "1",
      nodes: {
        a: functionNode({
          execute: () => {
            aRuns += 1;
            return "a".repeat(600_000);
          },
        }),
        b: functionNode({
          execute: () => {
            bRuns += 1;
            return "b".repeat(600_000);
          },
        }),
      },
      edges: [["a", "b"]],
    });

    await assert.rejects(
      () => runWorkflow(wf, null, { checkpoints, runId: "p7-resume" }),
      (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
    );
    assert.equal(aRuns, 1);
    assert.equal(bRuns, 1);

    // Resuming the failed run must fail closed with the same error without re-running a or b.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        () => resumeWorkflow(wf, { runId: "p7-resume" }, { checkpoints }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );
      assert.equal(aRuns, 1, `resume #${attempt + 1} must not re-run a`);
      assert.equal(bRuns, 1, `resume #${attempt + 1} must not re-run b`);
    }
  });

  it("default_limits_fit_one_max_output_and_full_history", async () => {
    assert.equal(DEFAULT_MAX_CHECKPOINT_BYTES, 8 * 1024 * 1024);
    assert.ok(
      DEFAULT_MAX_NODE_OUTPUT_BYTES + DEFAULT_MAX_STATE_BYTES * (DEFAULT_MAX_STATE_HISTORY + 1) <= DEFAULT_MAX_CHECKPOINT_BYTES,
      "default limits must satisfy maxNodeOutputBytes + maxStateBytes * (maxStateHistory + 1) <= maxCheckpointBytes",
    );

    // Probe P7 succeeds with default limits and memory checkpoints.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const payloadA = "a".repeat(600_000);
      const payloadB = "b".repeat(600_000);
      const wf = defineWorkflow({
        id: "p7-defaults",
        revision: "1",
        nodes: {
          a: functionNode({ execute: () => payloadA }),
          b: functionNode({ execute: () => payloadB }),
        },
        edges: [["a", "b"]],
      });
      const result = await runWorkflow(wf, null, { checkpoints, runId: "p7-defaults-run" });
      assert.equal(result.status, "succeeded");
      assert.equal(result.outputs.a, payloadA);
      assert.equal(result.outputs.b, payloadB);
    }

    // One maximum-sized default node output (4 MiB) plus full default state history (version 0 + newest 32 = 33 x 64 KiB) fits.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const maxOutput = "o".repeat(DEFAULT_MAX_NODE_OUTPUT_BYTES - 2); // JSON quotes add 2 bytes
      assert.equal(measureJsonBytes(maxOutput), DEFAULT_MAX_NODE_OUTPUT_BYTES);

      const wf = defineWorkflow({
        id: "defaults-max-fit",
        revision: "1",
        state: { initial: exactSizedState(0, DEFAULT_MAX_STATE_BYTES) },
        nodes: {
          work: functionNode({
            execute: async (ctx) => {
              for (let i = 1; i <= DEFAULT_MAX_STATE_HISTORY; i += 1) {
                await ctx.updateState(exactSizedState(i, DEFAULT_MAX_STATE_BYTES), { mode: "replace" });
              }
              return maxOutput;
            },
          }),
        },
        edges: [],
      });

      const result = await runWorkflow(wf, null, { checkpoints, runId: "defaults-max-fit-run" });
      assert.equal(result.status, "succeeded");
      assert.equal(result.outputs.work, maxOutput);

      const saved = await checkpoints.load({ workflowId: wf.id, runId: "defaults-max-fit-run" });
      assert.equal(saved?.value.status, "succeeded");
      assert.equal(Object.keys(saved?.value.stateHistory ?? {}).length, DEFAULT_MAX_STATE_HISTORY + 1);
      assert.equal(saved?.value.nodes.work?.output, maxOutput);
    }
  });

  it("superstep_and_loop_nodes_enforce_checkpoint_bounds_before_success", async () => {
    // Superstep mode: parallel wave nodes share one checkpoint barrier; second settled node fails cleanly.
    {
      const checkpoints = createMemoryWorkflowCheckpoints({ maxCheckpointBytes: 1024 * 1024 });
      let bRuns = 0;
      const wf = defineWorkflow({
        id: "superstep-bounds",
        revision: "1",
        execution: "supersteps",
        limits: { maxSupersteps: 5 },
        nodes: {
          r: routeNode({ select: () => ["a", "b"] }),
          a: functionNode({ execute: () => "a".repeat(200_000) }),
          b: functionNode({
            execute: async () => {
              bRuns += 1;
              await new Promise((resolve) => setTimeout(resolve, 20));
              return "b".repeat(200_000);
            },
          }),
        },
        edges: [
          ["r", "a"],
          ["r", "b"],
        ],
      });

      // In supersteps mode each non-loop node stores output + lastOutput + iterations[0].output (~3x 200 KB = ~600 KB each).
      // So a (~600 KB) fits, then b (~1.2 MB combined) exceeds 1 MiB before recording success.
      await assert.rejects(
        () => runWorkflow(wf, null, { checkpoints, runId: "ss-bounds" }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );
      assert.equal(bRuns, 1);

      const saved = await checkpoints.load({ workflowId: wf.id, runId: "ss-bounds" });
      assert.equal(saved?.value.status, "failed");
      assert.equal(saved?.value.nodes.b?.status, "failed");
      assert.equal(saved?.value.nodes.b?.output, undefined);
      assert.equal(saved?.value.nodes.b?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");

      await assert.rejects(
        () => resumeWorkflow(wf, { runId: "ss-bounds" }, { checkpoints }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );
      assert.equal(bRuns, 1);
    }

    // Loop node: iteration that would push checkpoint past maxCheckpointBytes fails cleanly without re-running on resume.
    {
      const checkpoints = createMemoryWorkflowCheckpoints({ maxCheckpointBytes: 1024 * 1024 });
      let iters = 0;
      const wf = defineWorkflow({
        id: "loop-bounds",
        revision: "1",
        nodes: {
          loop: loopNode({
            maxIterations: 5,
            execute: () => {
              iters += 1;
              return "l".repeat(350_000);
            },
            until: () => false,
          }),
        },
        edges: [],
      });

      await assert.rejects(
        () => runWorkflow(wf, null, { checkpoints, runId: "loop-bounds-run" }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );
      const countAtFailure = iters;
      assert.ok(countAtFailure >= 1 && countAtFailure <= 3);

      const saved = await checkpoints.load({ workflowId: wf.id, runId: "loop-bounds-run" });
      assert.equal(saved?.value.status, "failed");
      assert.equal(saved?.value.nodes.loop?.status, "failed");
      assert.equal(saved?.value.nodes.loop?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");

      await assert.rejects(
        () => resumeWorkflow(wf, { runId: "loop-bounds-run" }, { checkpoints }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      );
      assert.equal(iters, countAtFailure);
    }
  });
});
