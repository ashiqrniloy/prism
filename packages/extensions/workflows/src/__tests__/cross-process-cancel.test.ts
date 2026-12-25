import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, type ModelProvider, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  AGENT_JOB_WORKFLOW_ID,
  cancelWorkflow,
  createMemoryLeaseStore,
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  functionNode,
  resumeAgentJob,
  resumeWorkflow,
  runAgentJob,
  runWorkflow,
  suspend,
  WorkflowCancelledError,
  type WorkflowCheckpointAdapter,
  type WorkflowCheckpointValue,
  type WorkflowNodeContext,
  workflowNode,
} from "../index.js";
import { childRunId } from "../util.js";

const RUN = "r1";

function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const untilAborted = (ctx: WorkflowNodeContext) =>
  new Promise<never>((_resolve, reject) => {
    const signal = ctx.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

async function stored(checkpoints: WorkflowCheckpointAdapter, workflowId: string, ownership?: { tenantId: string }) {
  const record = await checkpoints.load({ workflowId, runId: RUN, ownership });
  assert.ok(record);
  return record.value;
}

const notUsed = () => functionNode({ execute: () => assert.fail("must not run") });

describe("cross-process cancel", () => {
  it("cancel_from_another_process_stops_a_running_workflow", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const started = gate();
    const release = gate();
    const ran: string[] = [];
    const wf = defineWorkflow({
      id: "build",
      revision: "1",
      nodes: {
        a: functionNode({
          execute: async () => {
            started.open();
            await release.promise;
            ran.push("a");
            return "a done";
          },
        }),
        b: notUsed(),
      },
      edges: [["a", "b"]],
    });
    const run = runWorkflow(wf, null, { checkpoints, runId: RUN });
    await started.promise;
    // Another process holds nothing but the store and the run id.
    const cancelled = await cancelWorkflow({ checkpoints, workflowId: "build", runId: RUN });
    assert.deepEqual(cancelled, { requested: true, status: "running" });
    release.open();
    const result = await run;
    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.outputs, { a: "a done" });
    assert.deepEqual(ran, ["a"]);
    const value = await stored(checkpoints, "build");
    assert.equal(value.status, "cancelled");
    assert.equal(value.schemaVersion, 3);
    assert.equal(value.nodes.b?.status, "aborted");
    // The request is gone, and a resume runs nothing.
    assert.equal(await checkpoints.isCancelRequested?.({ workflowId: "build", runId: RUN }), false);
    assert.equal((await resumeWorkflow(wf, RUN, { checkpoints })).status, "cancelled");
    assert.deepEqual(await cancelWorkflow({ checkpoints, workflowId: "build", runId: RUN }), { requested: false, status: "cancelled" });
  });

  it("cancel_stops_a_long_node_in_a_fresh_run", async () => {
    for (const scheduler of [{}, { execution: "supersteps", limits: { maxSupersteps: 5 } }] as const) {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const started = gate();
      let reason: unknown;
      const wf = defineWorkflow({
        id: "long",
        revision: "1",
        ...scheduler,
        nodes: {
          long: functionNode({
            execute: async (ctx) => {
              started.open();
              try {
                return await untilAborted(ctx);
              } catch (error) {
                reason = error;
                throw error;
              }
            },
          }),
          after: notUsed(),
        },
        edges: [["long", "after"]],
      });
      // No checkpoint write comes while the node runs: the poll has to see the request.
      const run = runWorkflow(wf, null, { checkpoints, runId: RUN, leaseTtlMs: 40 });
      await started.promise;
      await cancelWorkflow({ checkpoints, workflowId: "long", runId: RUN });
      assert.equal((await run).status, "cancelled");
      assert.ok(reason instanceof WorkflowCancelledError);
      assert.equal((await stored(checkpoints, "long")).nodes.long?.status, "aborted");
    }
  });

  it("cancel_during_retry_backoff_is_cancelled", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const failed = gate();
    let attempts = 0;
    const wf = defineWorkflow({
      id: "retry",
      revision: "1",
      nodes: {
        flaky: functionNode({
          retries: 3,
          retryBackoff: { stepMs: 60_000, maxMs: 60_000 },
          execute: () => {
            attempts += 1;
            failed.open();
            throw new Error("down");
          },
        }),
      },
    });
    const run = runWorkflow(wf, null, { checkpoints, runId: RUN, leaseTtlMs: 40 });
    await failed.promise;
    await cancelWorkflow({ checkpoints, workflowId: "retry", runId: RUN });
    assert.equal((await run).status, "cancelled");
    assert.equal(attempts, 1);
  });

  it("cancel_of_a_suspended_run_ends_it_on_resume", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = defineWorkflow({
      id: "review",
      revision: "1",
      nodes: { ask: functionNode({ execute: () => suspend({ reason: "review" }) }), after: notUsed() },
      edges: [["ask", "after"]],
    });
    const waiting = await runWorkflow(wf, null, { checkpoints, runId: RUN });
    assert.equal(waiting.status, "suspended");
    assert.deepEqual(await cancelWorkflow({ checkpoints, workflowId: "review", runId: RUN }), { requested: true, status: "suspended" });
    // An approval that arrives after the request does not start the run again.
    const resume = { decision: "approve", expectedVersion: waiting.version } as const;
    const result = await resumeWorkflow(wf, RUN, { checkpoints, leases: createMemoryLeaseStore(), resume });
    assert.equal(result.status, "cancelled");
    assert.equal(result.suspension, undefined);
    const value = await stored(checkpoints, "review");
    assert.equal(value.nodes.ask?.status, "aborted");
    assert.equal(value.suspensions, undefined);
    await assert.rejects(resumeWorkflow(wf, RUN, { checkpoints, resume }), /already cancelled/);
  });

  it("cancel_of_a_failed_run_ends_it_on_resume", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let attempts = 0;
    const wf = defineWorkflow({
      id: "failed",
      revision: "1",
      nodes: {
        fails: functionNode({
          execute: () => {
            attempts += 1;
            throw new Error("down");
          },
        }),
      },
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: RUN }), /down/);
    await cancelWorkflow({ checkpoints, workflowId: "failed", runId: RUN });
    assert.equal((await resumeWorkflow(wf, RUN, { checkpoints })).status, "cancelled");
    assert.equal(attempts, 1);
    assert.equal((await stored(checkpoints, "failed")).nodes.fails?.error?.message, "down");
  });

  it("cancel_is_ownership_scoped", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const ownership = { tenantId: "a" };
    const wf = defineWorkflow({ id: "owned", revision: "1", nodes: { ask: functionNode({ execute: () => suspend({ reason: "x" }) }) } });
    await runWorkflow(wf, null, { checkpoints, runId: RUN, ownership });
    const target = { checkpoints, workflowId: "owned", runId: RUN };
    // Neither another tenant nor a caller without one reaches the run, and neither leaves a request that blocks its owner.
    await assert.rejects(cancelWorkflow({ ...target, ownership: { tenantId: "b" } }), /No checkpoint for workflow owned/);
    await assert.rejects(cancelWorkflow(target), /No checkpoint for workflow owned/);
    assert.equal((await cancelWorkflow({ ...target, ownership })).requested, true);
    assert.equal((await resumeWorkflow(wf, RUN, { checkpoints, ownership })).status, "cancelled");
  });

  it("adapter_without_cancel_methods_throws_unsupported", async () => {
    const {
      requestCancel: _request,
      isCancelRequested: _is,
      clearCancelRequest: _clear,
      ...checkpoints
    } = createMemoryWorkflowCheckpoints();
    const wf = defineWorkflow({ id: "plain", revision: "1", nodes: { a: functionNode({ execute: () => "ok" }) } });
    assert.equal((await runWorkflow(wf, null, { checkpoints, runId: RUN })).status, "succeeded");
    await assert.rejects(
      cancelWorkflow({ checkpoints, workflowId: "plain", runId: RUN }),
      (error: { code?: string }) => error.code === "ERR_PRISM_WORKFLOW_CANCEL_UNSUPPORTED",
    );
    assert.equal((await stored(checkpoints, "plain")).schemaVersion, 2);
  });

  it("a_failed_flag_read_does_not_fail_the_run", async () => {
    const checkpoints: WorkflowCheckpointAdapter = {
      ...createMemoryWorkflowCheckpoints(),
      isCancelRequested: async () => {
        throw new Error("store busy");
      },
    };
    const wf = defineWorkflow({ id: "busy", revision: "1", nodes: { a: functionNode({ execute: () => "ok" }) } });
    assert.equal((await runWorkflow(wf, null, { checkpoints, runId: RUN })).status, "succeeded");
  });

  it("cancel_stops_a_nested_run", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const started = gate();
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: {
        long: functionNode({
          execute: (ctx) => {
            started.open();
            return untilAborted(ctx);
          },
        }),
      },
    });
    const wf = defineWorkflow({ id: "parent", revision: "1", nodes: { nested: workflowNode({ workflow: child }) } });
    const run = runWorkflow(wf, null, { checkpoints, runId: RUN, leaseTtlMs: 40 });
    await started.promise;
    await cancelWorkflow({ checkpoints, workflowId: "parent", runId: RUN });
    assert.equal((await run).status, "cancelled");
    const saved = await checkpoints.load({ workflowId: "child", runId: childRunId(RUN, "nested", 0) });
    assert.equal(saved?.value.status, "cancelled");
  });

  it("an_older_reader_refuses_only_a_cancelled_run", async () => {
    const versions: Record<string, number> = {};
    const inner = createMemoryWorkflowCheckpoints();
    const checkpoints: WorkflowCheckpointAdapter = {
      ...inner,
      save: (input: Parameters<WorkflowCheckpointAdapter["save"]>[0]) => {
        const value: WorkflowCheckpointValue = input.value;
        versions[value.status] = value.schemaVersion;
        return inner.save(input);
      },
    };
    const wf = defineWorkflow({ id: "versions", revision: "1", nodes: { ask: functionNode({ execute: () => suspend({ reason: "x" }) }) } });
    await runWorkflow(wf, null, { checkpoints, runId: RUN });
    await cancelWorkflow({ checkpoints, workflowId: "versions", runId: RUN });
    await resumeWorkflow(wf, RUN, { checkpoints });
    assert.deepEqual(versions, { running: 2, suspended: 2, cancelled: 3 });
  });

  it("a_cancelled_agent_job_reports_cancelled", async () => {
    const answered = gate();
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        answered.open();
        await new Promise((_resolve, reject) => request.signal?.addEventListener("abort", () => reject(request.signal?.reason)));
        yield providerTextDelta("never");
        yield providerDone();
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [providerPackage("p", [provider])],
    });
    const session = await agent.session();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const jobId = "job-1";
    const spec = { jobId, input: "go", next: () => "go on", done: () => false, checkpoints };
    const running = runAgentJob(session, spec);
    await answered.promise;
    await cancelWorkflow({ checkpoints, workflowId: AGENT_JOB_WORKFLOW_ID, runId: jobId });
    session.abort(new Error("stop the turn"));
    const result = await running;
    assert.equal(result.status, "cancelled");
    assert.equal(result.reason, "cancelled");
    const again = await resumeAgentJob(session, spec, jobId);
    assert.equal(again.status, "cancelled");
    await agent.dispose();
  });
});
