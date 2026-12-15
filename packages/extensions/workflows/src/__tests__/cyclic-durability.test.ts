import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor } from "@arnilo/prism";
import { parseCheckpointValue, prepareCheckpointRecord } from "../checkpoint-core.js";
import {
  createMemoryWorkflowCheckpoints,
  createWorkflowTransitionChannel,
  defineWorkflow,
  functionNode,
  gateNode,
  loopNode,
  resumeWorkflow,
  routeNode,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  WorkflowCheckpointError,
  type WorkflowCheckpointLoadInput,
  type WorkflowCheckpointRecord,
  type WorkflowEvent,
  WorkflowLoopLimitError,
  WorkflowRuntimeError,
  WorkflowSuperstepLimitError,
} from "../index.js";
import { WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION } from "../limits.js";
import { hashWorkflowDefinition, workflowLoopIterationId } from "../util.js";

/** 0.13: the 0.12 `status.ts` surface is retired; read the checkpoint directly. */
const getWorkflowRun = (checkpoints: WorkflowCheckpointAdapter, input: WorkflowCheckpointLoadInput) => checkpoints.load(input);

describe("cyclic workflow durability and checkpoint schema v2 (Plan 130 Task 5)", () => {
  it("suspend inside cyclic node body persists v2 checkpoint with execution block and resumes mid-cycle", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let workerInvocations = 0;
    let reviewerInvocations = 0;

    const wf = defineWorkflow({
      id: "cyclic-durability-suspend",
      revision: "1",
      limits: { maxSupersteps: 10 },
      nodes: {
        worker: functionNode({
          activation: "any",
          execute: async () => {
            workerInvocations += 1;
            const iteration = workerInvocations;
            return { draft: `draft-v${iteration}` };
          },
        }),
        reviewer: routeNode({
          select: async (ctx) => {
            reviewerInvocations += 1;
            if (!ctx.resume) {
              return suspend({
                reason: "human-feedback-needed",
                data: { currentDraft: ctx.upstream.worker },
              });
            }
            const input = ctx.resume.input as { approved: boolean };
            return input.approved ? ["done"] : ["worker"];
          },
        }),
        done: functionNode({
          execute: () => "completed",
        }),
      },
      edges: [
        ["worker", "reviewer"],
        ["reviewer", "worker"],
        ["reviewer", "done"],
      ],
    });

    const result = await runWorkflow(wf, null, {
      checkpoints,
      runId: "run-suspend-v2",
    });

    assert.equal(result.status, "suspended");
    assert.equal(result.suspension?.reason, "human-feedback-needed");
    assert.equal(workerInvocations, 1);
    assert.equal(reviewerInvocations, 1);

    // Verify persisted checkpoint record has schemaVersion: 2 and execution block
    const stored = await getWorkflowRun(checkpoints, {
      workflowId: wf.id,
      runId: "run-suspend-v2",
    });
    assert.ok(stored);
    assert.equal(stored.value.schemaVersion, 2);
    assert.ok(stored.value.execution);
    assert.equal(stored.value.execution.mode, "supersteps");
    assert.equal(stored.value.execution.superstep, 1);
    assert.equal(stored.value.execution.maxSupersteps, 10);
    assert.equal(stored.value.nodes.worker?.status, "succeeded");
    assert.equal(stored.value.nodes.worker?.iteration, 1);
    assert.equal(stored.value.nodes.worker?.iterations?.length, 1);
    assert.equal(stored.value.nodes.reviewer?.status, "suspended");

    // Resume the suspended workflow: decisions are not re-executed
    const resumed = await resumeWorkflow(
      wf,
      { runId: "run-suspend-v2" },
      {
        checkpoints,
        resume: {
          decision: "approve",
          input: { approved: true },
          expectedVersion: result.version,
        },
      },
    );

    assert.equal(resumed.status, "succeeded");
    // Worker was not re-executed on resume; reviewer continued from suspension
    assert.equal(workerInvocations, 1);
    assert.equal(reviewerInvocations, 2);

    // Final checkpoint has schemaVersion: 2
    const finalStored = await getWorkflowRun(checkpoints, {
      workflowId: wf.id,
      runId: "run-suspend-v2",
    });
    assert.ok(finalStored);
    assert.equal(finalStored.value.schemaVersion, 2);
    assert.equal(finalStored.value.status, "succeeded");
  });

  it("kill and resume mid-wave achieves exactly-once node executions", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const executions: Record<string, number> = { a: 0, b: 0, c: 0 };
    const abortController = new AbortController();

    const wf = defineWorkflow({
      id: "cyclic-exactly-once",
      revision: "1",
      limits: { maxSupersteps: 10 },
      nodes: {
        a: functionNode({
          execute: async () => {
            executions.a += 1;
            return { step: "a" };
          },
        }),
        b: functionNode({
          execute: async () => {
            executions.b += 1;
            return { step: "b" };
          },
        }),
        c: functionNode({
          execute: async () => {
            executions.c += 1;
            return { step: "c" };
          },
        }),
      },
      edges: [
        ["a", "b"],
        ["b", "c"],
      ],
    });

    const runEvents: WorkflowEvent[] = [];
    // Abort right after wave 0 (node a) completes and saves its checkpoint
    const runPromise = runWorkflow(wf, null, {
      checkpoints,
      runId: "run-kill-resume",
      signal: abortController.signal,
      transitions: workflowEvents((event) => {
        runEvents.push(event);
        if (event.type === "checkpoint_saved" && event.version === 2) {
          abortController.abort();
        }
      }),
    });

    await assert.rejects(runPromise, /aborted/i);
    assert.equal(executions.a, 1);
    assert.equal(executions.b, 0);
    assert.equal(executions.c, 0);

    // Resume the run with fresh options
    const resumeEvents: WorkflowEvent[] = [];
    const resumed = await resumeWorkflow(
      wf,
      { runId: "run-kill-resume" },
      {
        checkpoints,
        transitions: workflowEvents((event) => {
          resumeEvents.push(event);
        }),
      },
    );

    assert.equal(resumed.status, "succeeded");
    // Node a was not re-executed; b and c ran exactly once
    assert.equal(executions.a, 1);
    assert.equal(executions.b, 1);
    assert.equal(executions.c, 1);

    // Count finished events for node a across initial run and resumed run
    const aFinished = [...runEvents, ...resumeEvents].filter((e) => e.type === "node_finished" && e.nodeId === "a");
    assert.equal(aFinished.length, 1);
  });

  it("budget is re-checked on resume: resumed run at superstep 11 of 12 breaches WorkflowSuperstepLimitError", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let loops = 0;

    const wf = defineWorkflow({
      id: "cyclic-budget-resume",
      revision: "1",
      limits: { maxSupersteps: 12 },
      nodes: {
        stepA: functionNode({
          activation: "any",
          execute: async () => {
            loops += 1;
            return { loops };
          },
        }),
        stepB: functionNode({
          activation: "any",
          execute: async (ctx) => {
            if (!ctx.resume) {
              return suspend({ reason: "budget-check-test" });
            }
            return { ok: true };
          },
        }),
      },
      edges: [
        ["stepA", "stepB"],
        ["stepB", "stepA"],
      ],
    });

    // Create a checkpoint record simulating a run suspended/persisted at superstep 11 of 12
    const now = new Date().toISOString();
    const checkpoint: WorkflowCheckpointRecord = {
      workflowId: wf.id,
      runId: "run-budget-11",
      version: 5,
      updatedAt: now,
      value: {
        schemaVersion: 2,
        workflowId: wf.id,
        runId: "run-budget-11",
        definitionHash: hashWorkflowDefinition(wf),
        status: "suspended",
        readyNodeIds: ["stepB"],
        completedNodeIds: ["stepA"],
        nodes: {
          stepA: { nodeId: "stepA", status: "succeeded", output: { loops: 5 } },
          stepB: { nodeId: "stepB", status: "suspended" },
        },
        suspension: {
          nodeId: "stepB",
          reason: "budget-check-test",
          requestedAt: now,
        },
        createdAt: now,
        updatedAt: now,
        redacted: false,
        execution: {
          mode: "supersteps",
          superstep: 11,
          maxSupersteps: 12,
          pending: {},
        },
      },
    };

    await checkpoints.save({
      workflowId: wf.id,
      runId: "run-budget-11",
      version: 5,
      expectedVersion: 0,
      value: checkpoint.value,
    });

    // Resuming at superstep 11 executes wave 11 (stepB), triggers stepA for wave 12, advancing superstep to 12, breaching maxSupersteps: 12
    await assert.rejects(
      async () => {
        await resumeWorkflow(
          wf,
          { runId: "run-budget-11" },
          {
            checkpoints,
            resume: { decision: "approve", expectedVersion: 5 },
          },
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof WorkflowSuperstepLimitError);
        assert.equal(error.code, "ERR_PRISM_WORKFLOW_SUPERSTEP_LIMIT");
        assert.equal(error.supersteps, 12);
        assert.equal(error.maxSupersteps, 12);
        return true;
      },
    );
  });

  it("v1 checkpoint loads and resumes on DAG path unchanged", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let step2Executed = false;

    const dagWf = defineWorkflow({
      id: "dag-v1-resume",
      revision: "1",
      nodes: {
        step1: functionNode({
          execute: () => ({ v1Output: "hello" }),
        }),
        step2: functionNode({
          execute: (ctx) => {
            step2Executed = true;
            return { received: ctx.upstream.step1 };
          },
        }),
      },
      edges: [["step1", "step2"]],
    });

    const now = new Date().toISOString();
    const v1Record: WorkflowCheckpointRecord = {
      workflowId: dagWf.id,
      runId: "run-v1-test",
      version: 1,
      updatedAt: now,
      value: {
        schemaVersion: 1,
        workflowId: dagWf.id,
        runId: "run-v1-test",
        definitionHash: hashWorkflowDefinition(dagWf),
        status: "suspended",
        readyNodeIds: [],
        completedNodeIds: ["step1"],
        nodes: {
          step1: { nodeId: "step1", status: "succeeded", output: { v1Output: "hello" } },
          step2: { nodeId: "step2", status: "suspended" },
        },
        suspension: {
          nodeId: "step2",
          reason: "needs approval",
          requestedAt: now,
        },
        createdAt: now,
        updatedAt: now,
        redacted: false,
      },
    };

    await checkpoints.save({
      workflowId: dagWf.id,
      runId: "run-v1-test",
      version: 1,
      expectedVersion: 0,
      value: v1Record.value,
    });

    const resumed = await resumeWorkflow(
      dagWf,
      { runId: "run-v1-test" },
      {
        checkpoints,
        resume: { decision: "approve", expectedVersion: 1 },
      },
    );

    assert.equal(resumed.status, "succeeded");
    assert.equal(step2Executed, true);
    assert.deepEqual(resumed.outputs.step2, { received: { v1Output: "hello" } });
  });

  it("schemaVersion 3 fixture fails closed with WorkflowCheckpointError", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = defineWorkflow({
      id: "future-schema",
      revision: "1",
      nodes: {
        step: functionNode({ execute: () => "ok" }),
      },
      edges: [],
    });

    const now = new Date().toISOString();
    const v3Record: WorkflowCheckpointRecord = {
      workflowId: wf.id,
      runId: "run-v3-test",
      version: 1,
      updatedAt: now,
      value: {
        schemaVersion: 3,
        workflowId: wf.id,
        runId: "run-v3-test",
        definitionHash: hashWorkflowDefinition(wf),
        status: "suspended",
        readyNodeIds: [],
        completedNodeIds: [],
        nodes: { step: { nodeId: "step", status: "suspended" } },
        suspension: { nodeId: "step", reason: "future", requestedAt: now },
        createdAt: now,
        updatedAt: now,
        redacted: false,
      },
    };

    // prepareCheckpointRecord fails closed on schemaVersion: 3
    assert.throws(
      () => {
        prepareCheckpointRecord(
          {
            workflowId: wf.id,
            runId: "run-v3-test",
            version: 1,
            value: v3Record.value,
          },
          { maxCheckpointBytes: 1024 * 1024, maxNodeOutputBytes: 1024 * 1024 },
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof WorkflowCheckpointError);
        assert.match(error.message, /Unsupported checkpoint schemaVersion 3/);
        return true;
      },
    );

    // resumeWorkflow fails closed on schemaVersion: 3
    await checkpoints.save({
      workflowId: wf.id,
      runId: "run-v3-test",
      version: 1,
      expectedVersion: 0,
      value: { ...v3Record.value, schemaVersion: 2 }, // bypass adapter save to store record
    });

    // Mutate underlying store to schemaVersion 3
    const loaded = await checkpoints.load({ workflowId: wf.id, runId: "run-v3-test" });
    assert.ok(loaded);
    (loaded.value as { schemaVersion: number }).schemaVersion = 3;

    await assert.rejects(
      async () => {
        await resumeWorkflow(wf, { runId: "run-v3-test" }, { checkpoints, resume: { decision: "approve", expectedVersion: 1 } });
      },
      (error: unknown) => {
        assert.ok(error instanceof WorkflowCheckpointError);
        assert.match(error.message, /Unsupported checkpoint schemaVersion 3/);
        return true;
      },
    );
  });

  it("schemaVersion 0 fails closed with WorkflowCheckpointError", async () => {
    const wf = defineWorkflow({
      id: "schema-zero",
      revision: "1",
      nodes: {
        step: functionNode({ execute: () => "ok" }),
      },
      edges: [],
    });

    const now = new Date().toISOString();
    assert.throws(
      () => {
        prepareCheckpointRecord(
          {
            workflowId: wf.id,
            runId: "run-v0-test",
            version: 1,
            value: {
              schemaVersion: 0,
              workflowId: wf.id,
              runId: "run-v0-test",
              definitionHash: hashWorkflowDefinition(wf),
              status: "running",
              readyNodeIds: [],
              completedNodeIds: [],
              nodes: { step: { nodeId: "step", status: "pending" } },
              createdAt: now,
              updatedAt: now,
              redacted: false,
            },
          },
          { maxCheckpointBytes: 1024 * 1024, maxNodeOutputBytes: 1024 * 1024 },
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof WorkflowCheckpointError);
        assert.match(error.message, /Unsupported checkpoint schemaVersion 0/);
        return true;
      },
    );
  });

  it("redacts iteration outputs and pending payloads before checkpoint persistence", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const secret = "sk-super-secret-token-12345";

    const wf = defineWorkflow({
      id: "cyclic-redaction",
      revision: "1",
      limits: { maxSupersteps: 5 },
      nodes: {
        producer: functionNode({
          execute: () => ({ apiKey: secret }),
        }),
        consumer: functionNode({
          execute: (ctx) => ({ received: ctx.upstream.producer }),
        }),
      },
      edges: [["producer", "consumer"]],
    });

    const redactor = createSecretRedactor([secret]);

    const result = await runWorkflow(wf, null, {
      checkpoints,
      runId: "run-redact",
      redactor,
    });
    assert.equal(result.status, "succeeded");

    const record = await getWorkflowRun(checkpoints, {
      workflowId: wf.id,
      runId: "run-redact",
    });
    assert.ok(record);
    const serialized = JSON.stringify(record);
    assert.ok(!serialized.includes(secret), "Secret must not appear in persisted checkpoint");
    assert.ok(serialized.includes("[REDACTED]"), "Redacted placeholder must appear in checkpoint");
  });

  it("definitionHash mismatch fails closed on resume", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();

    const wf1 = defineWorkflow({
      id: "hash-mismatch-test",
      revision: "1",
      limits: { maxSupersteps: 10 },
      nodes: {
        step: functionNode({
          execute: () => suspend({ reason: "check-hash" }),
        }),
      },
      edges: [],
    });

    const suspended = await runWorkflow(wf1, null, {
      checkpoints,
      runId: "run-hash-mismatch",
    });
    assert.equal(suspended.status, "suspended");

    // Definition changed (e.g. revision bumped or limit changed)
    const wf2 = defineWorkflow({
      id: "hash-mismatch-test",
      revision: "2",
      limits: { maxSupersteps: 20 },
      nodes: {
        step: functionNode({
          execute: () => "ok",
        }),
      },
      edges: [],
    });

    await assert.rejects(
      async () => {
        await resumeWorkflow(
          wf2,
          { runId: "run-hash-mismatch" },
          {
            checkpoints,
            resume: { decision: "approve", expectedVersion: suspended.version },
          },
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof WorkflowCheckpointError);
        assert.match(error.message, /Workflow definition hash mismatch on resume/);
        return true;
      },
    );
  });
});

describe("loop node revisits in cycles (plan 260 Task 10)", () => {
  it("loop_node_revisit_runs_a_new_visit", async () => {
    for (const checkpoints of [undefined, createMemoryWorkflowCheckpoints()]) {
      let bodyRuns = 0;
      let checks = 0;
      const seenIterationIds: string[] = [];
      const seenPreviousOutputs: unknown[] = [];

      const wf = defineWorkflow({
        id: "loop-revisit-scenario",
        revision: "1",
        limits: { maxSupersteps: 20 },
        nodes: {
          loop: loopNode({
            activation: "any",
            maxIterations: 5,
            execute: (ctx) => {
              seenIterationIds.push(ctx.iterationId);
              seenPreviousOutputs.push(ctx.previousOutput);
              bodyRuns += 1;
              return ((ctx.previousOutput as number | undefined) ?? 0) + 1;
            },
            until: (ctx) => ctx.previousOutput === 2,
          }),
          gate: gateNode({
            onFail: "loop",
            check: (ctx) => {
              checks += 1;
              return checks <= 2 ? { pass: false, reason: "again" } : { pass: true, output: ctx.upstream.loop };
            },
          }),
          end: functionNode({ execute: (ctx) => ({ finalLoop: (ctx.upstream.gate as { output?: unknown }).output, bodyRuns }) }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
          ["gate", "end"],
        ],
      });

      const result = await runWorkflow(wf, null, { checkpoints, runId: "run-loop-revisit" });
      assert.equal(result.status, "succeeded");
      assert.equal(bodyRuns, 6, checkpoints ? "with checkpoints" : "without checkpoints");
      assert.equal(checks, 3);
      assert.deepEqual(result.outputs.end, { finalLoop: 2, bodyRuns: 6 });
      // Every iteration across all 3 visits has a unique iterationId.
      assert.equal(new Set(seenIterationIds).size, 6);
      // Each visit starts with previousOutput === undefined, then sees 1 on its second iteration.
      assert.deepEqual(seenPreviousOutputs, [undefined, 1, undefined, 1, undefined, 1]);

      if (checkpoints) {
        const stored = await getWorkflowRun(checkpoints, { workflowId: wf.id, runId: "run-loop-revisit" });
        assert.ok(stored);
        const loopRecord = stored.value.nodes.loop;
        assert.ok(loopRecord);
        assert.equal(loopRecord.status, "succeeded");
        assert.equal(loopRecord.iteration, 6);
        assert.equal(loopRecord.visitStart, 4);
        assert.equal(loopRecord.iterations?.length, 6);
        assert.deepEqual(
          loopRecord.iterations?.map((record) => [record.iteration, record.done]),
          [
            [0, false],
            [1, true],
            [2, false],
            [3, true],
            [4, false],
            [5, true],
          ],
        );
      }
    }
  });

  it("loop_node_crash_after_done_iteration_returns_it_once", async () => {
    // 1. First visit: killed after a done iteration is persisted, before the superstep barrier.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      let bodyRuns = 0;
      const wf = defineWorkflow({
        id: "loop-crash-after-done-v1",
        revision: "1",
        limits: { maxSupersteps: 10 },
        nodes: {
          loop: loopNode({
            activation: "any",
            idempotent: "fail",
            maxIterations: 4,
            execute: () => {
              bodyRuns += 1;
              return `out-${bodyRuns}`;
            },
            until: () => true,
          }),
          gate: gateNode({
            onFail: "loop",
            check: (ctx) => ({ pass: true, output: ctx.upstream.loop }),
          }),
          end: functionNode({ execute: (ctx) => (ctx.upstream.gate as { output?: unknown }).output }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
          ["gate", "end"],
        ],
      });

      const now = new Date().toISOString();
      const iterationId = workflowLoopIterationId(wf.id, "run-crash-v1", "loop", 0);
      await checkpoints.save({
        workflowId: wf.id,
        runId: "run-crash-v1",
        version: 1,
        expectedVersion: 0,
        value: {
          schemaVersion: 2,
          workflowId: wf.id,
          runId: "run-crash-v1",
          definitionHash: hashWorkflowDefinition(wf),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: {
            loop: {
              nodeId: "loop",
              status: "running",
              iteration: 1,
              lastOutput: "persisted-v1",
              iterations: [
                {
                  schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
                  iteration: 0,
                  iterationId,
                  done: true,
                  output: "persisted-v1",
                },
              ],
            },
            gate: { nodeId: "gate", status: "pending" },
            end: { nodeId: "end", status: "pending" },
          },
          createdAt: now,
          updatedAt: now,
          redacted: false,
          state: {},
          stateVersion: 0,
          stateHistory: { "0": {} },
          execution: { mode: "supersteps", superstep: 0, maxSupersteps: 10, pending: {} },
        },
      });

      const resumed = await resumeWorkflow(wf, { runId: "run-crash-v1" }, { checkpoints });
      assert.equal(resumed.status, "succeeded");
      assert.equal(bodyRuns, 0, "body must not re-run after done iteration was persisted");
      assert.equal(resumed.outputs.loop, "persisted-v1");
      assert.equal(resumed.outputs.end, "persisted-v1");
    }

    // 2. Second visit (visitStart: 2): killed after visit 2's done iteration (index 3) was persisted,
    //    before the superstep barrier. Resume returns visit 2's output once without re-running body.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      let bodyRuns = 0;
      const wf = defineWorkflow({
        id: "loop-crash-after-done-v2",
        revision: "1",
        limits: { maxSupersteps: 10 },
        nodes: {
          loop: loopNode({
            activation: "any",
            idempotent: "fail",
            maxIterations: 2,
            execute: () => {
              bodyRuns += 1;
              return `unexpected-${bodyRuns}`;
            },
            until: () => true,
          }),
          gate: gateNode({
            onFail: "loop",
            check: (ctx) => ({ pass: true, output: ctx.upstream.loop }),
          }),
          end: functionNode({ execute: (ctx) => (ctx.upstream.gate as { output?: unknown }).output }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
          ["gate", "end"],
        ],
      });

      const now = new Date().toISOString();
      const rec = (i: number, done: boolean, output: string) => ({
        schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
        iteration: i,
        iterationId: workflowLoopIterationId(wf.id, "run-crash-v2", "loop", i),
        done,
        output,
      });
      await checkpoints.save({
        workflowId: wf.id,
        runId: "run-crash-v2",
        version: 1,
        expectedVersion: 0,
        value: {
          schemaVersion: 2,
          workflowId: wf.id,
          runId: "run-crash-v2",
          definitionHash: hashWorkflowDefinition(wf),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: ["loop", "gate"],
          nodes: {
            loop: {
              nodeId: "loop",
              status: "running",
              iteration: 4,
              visitStart: 2,
              lastOutput: "visit2-done",
              iterations: [rec(0, false, "v1-0"), rec(1, true, "v1-1"), rec(2, false, "v2-0"), rec(3, true, "visit2-done")],
            },
            gate: { nodeId: "gate", status: "succeeded" },
            end: { nodeId: "end", status: "pending" },
          },
          createdAt: now,
          updatedAt: now,
          redacted: false,
          state: {},
          stateVersion: 0,
          stateHistory: { "0": {} },
          execution: { mode: "supersteps", superstep: 2, maxSupersteps: 10, pending: {} },
        },
      });

      const resumed = await resumeWorkflow(wf, { runId: "run-crash-v2" }, { checkpoints });
      assert.equal(resumed.status, "succeeded");
      assert.equal(bodyRuns, 0);
      assert.equal(resumed.outputs.loop, "visit2-done");
      assert.equal(resumed.outputs.end, "visit2-done");
    }

    // 3. Second visit (visitStart: 2) killed BEFORE visit 2 finishes any iteration, with idempotency: "fail":
    //    must be treated as interrupted (not fooled by visit 1's done record at index 1).
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const wf = defineWorkflow({
        id: "loop-crash-mid-v2-fail",
        revision: "1",
        limits: { maxSupersteps: 10 },
        nodes: {
          loop: loopNode({
            activation: "any",
            idempotent: "fail",
            maxIterations: 2,
            execute: () => "never",
            until: () => true,
          }),
          gate: gateNode({ onFail: "loop", check: () => ({ pass: true }) }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
        ],
      });

      const now = new Date().toISOString();
      const rec = (i: number, done: boolean, output: string) => ({
        schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
        iteration: i,
        iterationId: workflowLoopIterationId(wf.id, "run-crash-mid-v2", "loop", i),
        done,
        output,
      });
      await checkpoints.save({
        workflowId: wf.id,
        runId: "run-crash-mid-v2",
        version: 1,
        expectedVersion: 0,
        value: {
          schemaVersion: 2,
          workflowId: wf.id,
          runId: "run-crash-mid-v2",
          definitionHash: hashWorkflowDefinition(wf),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: ["loop", "gate"],
          nodes: {
            loop: {
              nodeId: "loop",
              status: "running",
              iteration: 2,
              visitStart: 2,
              iterations: [rec(0, false, "v1-0"), rec(1, true, "v1-1")],
            },
            gate: { nodeId: "gate", status: "succeeded" },
          },
          createdAt: now,
          updatedAt: now,
          redacted: false,
          state: {},
          stateVersion: 0,
          stateHistory: { "0": {} },
          execution: { mode: "supersteps", superstep: 2, maxSupersteps: 10, pending: {} },
        },
      });

      await assert.rejects(
        resumeWorkflow(wf, { runId: "run-crash-mid-v2" }, { checkpoints }),
        (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "not_idempotent",
      );
    }

    // 4. Killed right after gate activated loop for visit 2 (at wave barrier: status "ready", visitStart: 2):
    //    resume runs visit 2 fresh with previousOutput === undefined instead of replaying visit 1.
    {
      const base = createMemoryWorkflowCheckpoints();
      let killed = false;
      const checkpoints: WorkflowCheckpointAdapter = {
        load: (input) => base.load(input),
        save: async (input) => {
          if (killed) throw new Error("process killed");
          await base.save(input);
          if (input.value.nodes.loop?.visitStart === 2 && input.value.nodes.loop.status === "ready") {
            killed = true;
            throw new Error("process killed right after barrier checkpoint");
          }
        },
        delete: base.delete ? (input) => base.delete!(input) : undefined,
        list: base.list ? (input) => base.list!(input) : undefined,
      };
      const seenPrev: unknown[] = [];
      let checks = 0;

      const wf = defineWorkflow({
        id: "loop-crash-at-revisit-barrier",
        revision: "1",
        limits: { maxSupersteps: 10 },
        nodes: {
          loop: loopNode({
            activation: "any",
            maxIterations: 2,
            execute: (ctx) => {
              seenPrev.push(ctx.previousOutput);
              return ((ctx.previousOutput as number | undefined) ?? 0) + 1;
            },
            until: (ctx) => ctx.previousOutput === 2,
          }),
          gate: gateNode({
            onFail: "loop",
            check: () => {
              checks += 1;
              return checks === 1 ? { pass: false, reason: "retry" } : { pass: true };
            },
          }),
          end: functionNode({ execute: () => "ok" }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
          ["gate", "end"],
        ],
      });

      await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: "run-barrier" }), /process killed right after barrier checkpoint/);

      const mid = await getWorkflowRun(base, { workflowId: wf.id, runId: "run-barrier" });
      assert.equal(mid?.value.nodes.loop?.visitStart, 2);
      assert.equal(mid?.value.nodes.loop?.status, "ready");
      assert.deepEqual(mid?.value.readyNodeIds, ["loop"]);

      const resumed = await resumeWorkflow(wf, { runId: "run-barrier" }, { checkpoints: base });
      assert.equal(resumed.status, "succeeded");
      assert.equal(resumed.outputs.end, "ok");
      assert.deepEqual(seenPrev, [undefined, 1, undefined, 1]);
    }
  });

  it("loop_node_max_iterations_counts_per_visit", async () => {
    // 1. maxIterations: 2 allows 2 iterations on EVERY visit (6 total across 3 visits).
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      let bodyRuns = 0;
      let checks = 0;
      const wf = defineWorkflow({
        id: "loop-max-per-visit-pass",
        revision: "1",
        limits: { maxSupersteps: 20 },
        nodes: {
          loop: loopNode({
            activation: "any",
            maxIterations: 2,
            execute: (ctx) => {
              bodyRuns += 1;
              return ((ctx.previousOutput as number | undefined) ?? 0) + 1;
            },
            until: (ctx) => ctx.previousOutput === 2,
          }),
          gate: gateNode({
            onFail: "loop",
            check: () => {
              checks += 1;
              return checks <= 2 ? { pass: false, reason: "again" } : { pass: true };
            },
          }),
          end: functionNode({ execute: () => "done" }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
          ["gate", "end"],
        ],
      });

      const result = await runWorkflow(wf, null, { checkpoints, runId: "run-max-pass" });
      assert.equal(result.status, "succeeded");
      assert.equal(bodyRuns, 6);
    }

    // 2. maxIterations: 2 still enforces 2 iterations on a revisit when `until` never turns true.
    {
      const checkpoints = createMemoryWorkflowCheckpoints();
      let bodyRuns = 0;
      let visit = 0;
      let checks = 0;
      const wf = defineWorkflow({
        id: "loop-max-per-visit-fail",
        revision: "1",
        limits: { maxSupersteps: 20 },
        nodes: {
          loop: loopNode({
            activation: "any",
            maxIterations: 2,
            execute: (ctx) => {
              if (ctx.previousOutput === undefined) visit += 1;
              bodyRuns += 1;
              return ((ctx.previousOutput as number | undefined) ?? 0) + 1;
            },
            // Visit 1 succeeds on iteration 2; visit 2 never satisfies `until`.
            until: (ctx) => visit === 1 && ctx.previousOutput === 2,
          }),
          gate: gateNode({
            onFail: "loop",
            check: () => {
              checks += 1;
              return checks === 1 ? { pass: false, reason: "revisit" } : { pass: true };
            },
          }),
        },
        edges: [
          ["loop", "gate"],
          ["gate", "loop"],
        ],
      });

      await assert.rejects(
        runWorkflow(wf, null, { checkpoints, runId: "run-max-fail" }),
        (error: unknown) => error instanceof WorkflowLoopLimitError && error.nodeId === "loop" && error.iterations === 2,
      );
      assert.equal(visit, 2);
      assert.equal(bodyRuns, 4);
    }
  });

  it("loop_checkpoint_without_visit_start_loads", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const seenPrev: unknown[] = [];
    const seenIterations: number[] = [];

    const wf = defineWorkflow({
      id: "loop-legacy-no-visit-start",
      revision: "1",
      nodes: {
        loop: loopNode({
          maxIterations: 3,
          execute: (ctx) => {
            seenIterations.push(ctx.iteration);
            seenPrev.push(ctx.previousOutput);
            return `step-${ctx.iteration}`;
          },
          until: (ctx) => ctx.iteration === 2,
        }),
      },
    });

    const now = new Date().toISOString();
    // Legacy checkpoint with no `visitStart` field: resumes from iteration 1 as visitStart: 0.
    await checkpoints.save({
      workflowId: wf.id,
      runId: "run-legacy",
      version: 1,
      expectedVersion: 0,
      value: {
        schemaVersion: 2,
        workflowId: wf.id,
        runId: "run-legacy",
        definitionHash: hashWorkflowDefinition(wf),
        status: "running",
        readyNodeIds: ["loop"],
        completedNodeIds: [],
        nodes: {
          loop: {
            nodeId: "loop",
            status: "running",
            iteration: 1,
            lastOutput: "step-0",
            iterations: [
              {
                schemaVersion: WORKFLOW_LOOP_ITERATION_SCHEMA_VERSION,
                iteration: 0,
                iterationId: workflowLoopIterationId(wf.id, "run-legacy", "loop", 0),
                done: false,
                output: "step-0",
              },
            ],
          },
        },
        createdAt: now,
        updatedAt: now,
        redacted: false,
        state: {},
        stateVersion: 0,
        stateHistory: { "0": {} },
      },
    });

    const resumed = await resumeWorkflow(wf, { runId: "run-legacy" }, { checkpoints });
    assert.equal(resumed.status, "succeeded");
    assert.deepEqual(seenIterations, [1, 2]);
    assert.deepEqual(seenPrev, ["step-0", "step-1"]);
    assert.equal(resumed.outputs.loop, "step-2");

    // Malformed visitStart (negative or exceeding iteration) fails closed on parse.
    assert.throws(
      () =>
        parseCheckpointValue({
          schemaVersion: 2,
          workflowId: wf.id,
          runId: "bad-1",
          definitionHash: hashWorkflowDefinition(wf),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: { loop: { nodeId: "loop", status: "ready", iteration: 1, visitStart: -1 } },
          createdAt: now,
          updatedAt: now,
          redacted: false,
        }),
      WorkflowCheckpointError,
    );
    assert.throws(
      () =>
        parseCheckpointValue({
          schemaVersion: 2,
          workflowId: wf.id,
          runId: "bad-2",
          definitionHash: hashWorkflowDefinition(wf),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: { loop: { nodeId: "loop", status: "ready", iteration: 1, visitStart: 2 } },
          createdAt: now,
          updatedAt: now,
          redacted: false,
        }),
      WorkflowCheckpointError,
    );
  });
});

function workflowEvents(consume: (event: WorkflowEvent) => void) {
  const channel = createWorkflowTransitionChannel({ workflowId: "events", runId: "events" });
  void (async () => {
    for await (const event of channel.subscribe()) consume(event);
  })();
  return channel;
}
