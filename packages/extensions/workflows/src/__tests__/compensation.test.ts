import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor } from "@arnilo/prism";
import { prepareCheckpointRecord } from "../checkpoint-core.js";
import {
  cancelWorkflow,
  createMemoryWorkflowCheckpoints,
  type DefineWorkflowInput,
  defineWorkflow,
  type FunctionNodeDefinition,
  fanOut,
  functionNode,
  gateNode,
  loopNode,
  resumeWorkflow,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  type WorkflowCompensationContext,
  type WorkflowCompensationResult,
  type WorkflowDefinition,
  WorkflowDefinitionError,
  type WorkflowNodeDefinition,
  WorkflowRuntimeError,
  withNodeScope,
  workflowNode,
} from "../index.js";
import { childRunId, measureJsonBytes, workflowLoopIterationId } from "../util.js";

const RUN = "r1";

/** A step that notes `do <id>` and `undo <id>:<output>`. */
function step(log: string[], id: string, extra: Partial<FunctionNodeDefinition> = {}): WorkflowNodeDefinition {
  return functionNode({
    execute: () => {
      log.push(`do ${id}`);
      return `${id}!`;
    },
    compensate: (_ctx: WorkflowCompensationContext, output: unknown) => {
      log.push(`undo ${id}:${String(output)}`);
    },
    ...extra,
  });
}

const fails = (message = "declined") =>
  functionNode({
    execute: () => {
      throw new Error(message);
    },
  });

const chain = (...ids: string[]): [string, string][] => ids.slice(1).map((id, i) => [ids[i] as string, id]);

function workflow(nodes: Record<string, WorkflowNodeDefinition>, extra: Partial<DefineWorkflowInput> = {}): WorkflowDefinition {
  return defineWorkflow({ id: "saga", revision: "1", nodes, edges: chain(...Object.keys(nodes)), ...extra });
}

async function failure(run: Promise<unknown>): Promise<WorkflowRuntimeError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof WorkflowRuntimeError);
    return error;
  }
  return assert.fail("the run must fail");
}

async function stored(checkpoints: WorkflowCheckpointAdapter, workflowId = "saga", runId = RUN) {
  const record = await checkpoints.load({ workflowId, runId });
  assert.ok(record);
  return record;
}

/** Stores the run as a process killed after its `count`-th save left it. */
function killAfter(count: (value: Parameters<WorkflowCheckpointAdapter["save"]>[0]["value"]) => boolean) {
  const inner = createMemoryWorkflowCheckpoints();
  let dead = false;
  const dying: WorkflowCheckpointAdapter = {
    ...inner,
    save: async (input) => {
      if (dead) throw new Error("killed");
      const saved = await inner.save(input);
      dead = count(input.value);
      return saved;
    },
  };
  return { inner, dying };
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 2));
}

const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));

/** Completes `hold`, then waits until it is stopped. */
const childThatWaits = (log: string[], hold: Partial<FunctionNodeDefinition> = {}) =>
  defineWorkflow({
    id: "child",
    revision: "1",
    nodes: { hold: step(log, "hold", hold), wait: functionNode({ execute: (ctx) => untilAborted(ctx.signal) }) },
    edges: [["hold", "wait"]],
  });

describe("saga compensation", () => {
  it("failure_compensates_succeeded_nodes_newest_first", async () => {
    for (const scheduler of [{}, { execution: "supersteps", limits: { maxSupersteps: 9 } }] as const) {
      for (const checkpoints of [createMemoryWorkflowCheckpoints(), undefined]) {
        const log: string[] = [];
        const wf = workflow(
          { reserve: step(log, "reserve"), note: functionNode({ execute: () => 1 }), charge: step(log, "charge"), ship: fails() },
          scheduler,
        );
        const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
        assert.match(error.message, /declined/);
        assert.deepEqual(error.compensation, { ran: ["charge", "reserve"], failed: [] });
        assert.deepEqual(log, ["do reserve", "do charge", "undo charge:charge!", "undo reserve:reserve!"]);
        if (!checkpoints) continue;
        const { value } = await stored(checkpoints);
        assert.equal(value.status, "failed");
        assert.equal(value.schemaVersion, 3);
        assert.equal(value.compensation?.cause, "failed");
        assert.equal(value.compensation?.done, true);
      }
    }
  });

  it("resume_after_compensation_does_not_run_nodes", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({ reserve: step(log, "reserve"), ship: fails() });
    const first = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    const { version } = await stored(checkpoints);
    const again = await failure(resumeWorkflow(wf, RUN, { checkpoints }));
    assert.equal(again.message, first.message);
    assert.deepEqual(again.compensation, first.compensation);
    assert.deepEqual(log, ["do reserve", "undo reserve:reserve!"]);
    assert.equal((await stored(checkpoints)).version, version);
    // Nothing is left to stop either.
    assert.deepEqual(await cancelWorkflow({ checkpoints, workflowId: "saga", runId: RUN }), { requested: false, status: "failed" });
  });

  it("failure_without_completions_is_still_retryable", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    let down = true;
    const wf = workflow({
      plain: functionNode({ execute: () => void log.push("plain") }),
      reserve: step(log, "reserve", {
        execute: () => {
          if (down) throw new Error("down");
          return "ok";
        },
      }),
    });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    assert.equal(error.compensation, undefined);
    assert.equal((await stored(checkpoints)).value.schemaVersion, 2);
    down = false;
    assert.equal((await resumeWorkflow(wf, RUN, { checkpoints })).status, "succeeded");
    assert.deepEqual(log, ["plain"]);
  });

  it("success_and_suspension_run_no_compensation", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({
      reserve: step(log, "reserve"),
      ask: functionNode({ execute: (ctx) => (ctx.resume ? "ok" : suspend({ reason: "review" })) }),
      charge: step(log, "charge"),
    });
    const waiting = await runWorkflow(wf, null, { checkpoints, runId: RUN });
    assert.equal(waiting.status, "suspended");
    const done = await resumeWorkflow(wf, RUN, { checkpoints, resume: { decision: "approve", expectedVersion: waiting.version } });
    assert.equal(done.status, "succeeded");
    assert.equal(done.compensation, undefined);
    assert.deepEqual(log, ["do reserve", "do charge"]);
  });

  it("a_denied_run_undoes_its_steps_once", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({ reserve: step(log, "reserve"), ask: functionNode({ execute: () => suspend({ reason: "review" }) }) });
    const waiting = await runWorkflow(wf, null, { checkpoints, runId: RUN });
    const denied = await resumeWorkflow(wf, RUN, { checkpoints, resume: { decision: "deny", expectedVersion: waiting.version } });
    assert.equal(denied.status, "denied");
    assert.deepEqual(denied.compensation, { ran: ["reserve"], failed: [] });
    const again = await resumeWorkflow(wf, RUN, { checkpoints });
    assert.equal(again.status, "denied");
    assert.deepEqual(again.compensation, denied.compensation);
    assert.deepEqual(log, ["do reserve", "undo reserve:reserve!"]);
  });

  it("a_cancelled_run_undoes_its_steps", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({ reserve: step(log, "reserve"), ask: functionNode({ execute: () => suspend({ reason: "review" }) }) });
    await runWorkflow(wf, null, { checkpoints, runId: RUN });
    await cancelWorkflow({ checkpoints, workflowId: "saga", runId: RUN });
    const result = await resumeWorkflow(wf, RUN, { checkpoints });
    assert.equal(result.status, "cancelled");
    assert.deepEqual(result.compensation, { ran: ["reserve"], failed: [] });
    assert.deepEqual(log, ["do reserve", "undo reserve:reserve!"]);
  });

  it("throwing_compensation_is_recorded_and_others_run", async () => {
    const log: string[] = [];
    const secret = "sk-secret-value";
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({
      reserve: step(log, "reserve"),
      charge: step(log, "charge", {
        compensate: () => {
          log.push("undo charge");
          throw new Error(`refund refused for ${secret} ${"x".repeat(5_000)}`);
        },
      }),
      ship: fails(),
    });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN, redactor: createSecretRedactor([secret]) }));
    assert.match(error.message, /declined/);
    assert.deepEqual(error.compensation?.ran, ["reserve"]);
    assert.equal(error.compensation?.failed[0]?.nodeId, "charge");
    const message = error.compensation?.failed[0]?.message ?? "";
    assert.match(message, /^refund refused/);
    assert.ok(!message.includes(secret) && Buffer.byteLength(message) <= 1024);
    await failure(resumeWorkflow(wf, RUN, { checkpoints }));
    assert.deepEqual(log, ["do reserve", "do charge", "undo charge", "undo reserve:reserve!"]);
  });

  it("crash_mid_compensation_resumes_without_repeating", async () => {
    const log: string[] = [];
    const { inner, dying } = killAfter((value) => value.completions?.some((entry) => entry.compensated) ?? false);
    const wf = workflow({ a: step(log, "a"), b: step(log, "b"), c: step(log, "c"), ship: fails() });
    await assert.rejects(runWorkflow(wf, null, { checkpoints: dying, runId: RUN }), /killed/);
    log.length = 0;
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.match(error.message, /declined/);
    // `b` was undone when the process died, but not stored: it runs again under the same key. `c` was stored.
    assert.deepEqual(log, ["undo b:b!", "undo a:a!"]);
    assert.deepEqual(error.compensation, { ran: ["c", "b", "a"], failed: [] });
  });

  it("crash_before_compensation_starts_still_undoes", async () => {
    const log: string[] = [];
    const { inner, dying } = killAfter((value) => value.status === "failed");
    const wf = workflow({ a: step(log, "a"), ship: fails() });
    await assert.rejects(runWorkflow(wf, null, { checkpoints: dying, runId: RUN }), /killed/);
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.match(error.message, /declined/);
    assert.equal(log.at(-1), "undo a:a!");
  });

  it("an_abort_stops_after_the_running_compensation", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const controller = new AbortController();
    const wf = workflow({
      a: step(log, "a"),
      b: step(log, "b", {
        compensate: () => {
          log.push("undo b");
          controller.abort(new Error("shutdown"));
        },
      }),
      ship: fails(),
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: RUN, signal: controller.signal }));
    assert.deepEqual(log, ["do a", "do b", "undo b"]);
    log.length = 0;
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints }));
    assert.match(error.message, /declined/);
    assert.equal(log.at(-1), "undo a:a!");
    assert.ok(!log.includes("do a"));
  });

  it("an_aborted_run_undoes_nothing", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const controller = new AbortController();
    let stop = true;
    const wf = workflow({
      a: step(log, "a"),
      b: functionNode({
        execute: (ctx) => {
          if (stop) controller.abort();
          ctx.signal?.throwIfAborted();
          return "b";
        },
      }),
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints, runId: RUN, signal: controller.signal }));
    stop = false;
    assert.equal((await resumeWorkflow(wf, RUN, { checkpoints })).status, "succeeded");
    assert.deepEqual(log, ["do a"]);
  });

  it("loop_iterations_compensate_with_their_iteration_ids", async () => {
    const undone: { iteration: number; iterationId: string; output: unknown }[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({
      book: loopNode({
        maxIterations: 3,
        until: (ctx) => ctx.iteration === 2,
        body: functionNode({
          execute: (ctx) => ({ seat: (ctx as unknown as { iteration: number }).iteration }),
          compensate: ({ iteration, iterationId }: WorkflowCompensationContext, output: unknown) => {
            undone.push({ iteration, iterationId, output });
          },
        }),
      }),
      ship: fails(),
    });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    const ids = [2, 1, 0].map((iteration) => workflowLoopIterationId("saga", RUN, "book", iteration));
    assert.deepEqual(error.compensation, { ran: ids, failed: [] });
    assert.deepEqual(
      undone,
      [2, 1, 0].map((iteration, i) => ({ iteration, iterationId: ids[i] as string, output: { seat: iteration } })),
    );
    assert.deepEqual((await stored(checkpoints)).value.nodes.book?.iterations?.map((record) => record.iterationId).reverse(), ids);
  });

  it("superstep_revisits_compensate_each_visit_output", async () => {
    const undone: unknown[] = [];
    let visits = 0;
    const wf = defineWorkflow({
      id: "saga",
      revision: "1",
      execution: "supersteps",
      limits: { maxSupersteps: 9 },
      nodes: {
        work: functionNode({
          activation: "any",
          execute: () => {
            visits += 1;
            if (visits > 3) throw new Error("declined");
            return visits;
          },
          compensate: (_ctx: WorkflowCompensationContext, output: unknown) => void undone.push(output),
        }),
        check: gateNode({
          check: () => ({ pass: false, reason: "again", route: "work" }),
        }),
      },
      edges: [
        ["work", "check"],
        ["check", "work"],
      ],
    });
    const error = await failure(runWorkflow(wf, null, { checkpoints: createMemoryWorkflowCheckpoints(), runId: RUN }));
    assert.deepEqual(undone, [3, 2, 1]);
    assert.deepEqual(error.compensation?.ran, ["work", "work", "work"]);
  });

  it("compensation_fields_survive_an_adapter_redactor", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints({ redactor: createSecretRedactor(["sk-secret"]) });
    const wf = workflow({
      a: step(log, "a", { execute: () => "sk-secret" }),
      ask: functionNode({ execute: () => suspend({ reason: "x" }) }),
    });
    await runWorkflow(wf, null, { checkpoints, runId: RUN });
    assert.deepEqual((await stored(checkpoints)).value.completions, [{ nodeId: "a", iteration: 0 }]);
    await cancelWorkflow({ checkpoints, workflowId: "saga", runId: RUN });
    await resumeWorkflow(wf, RUN, { checkpoints });
    const { value } = await stored(checkpoints);
    assert.deepEqual(value.compensation, { cause: "cancelled", done: true });
    // The step gets what the store holds, not the secret.
    assert.equal(log.length, 1);
    assert.ok(!log[0]?.includes("sk-secret"));
  });

  it("an_interrupted_node_that_cannot_rerun_undoes_the_rest", async () => {
    const log: string[] = [];
    const { inner, dying } = killAfter((value) => value.nodes.once?.status === "running");
    const wf = workflow({
      a: step(log, "a"),
      once: functionNode({ idempotent: "fail", execute: () => new Promise((resolve) => setTimeout(resolve, 20)) }),
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints: dying, runId: RUN }), /killed/);
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.equal(error.code, "not_idempotent");
    assert.deepEqual(error.compensation, { ran: ["a"], failed: [] });
    const again = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.equal(again.code, "not_idempotent");
    assert.deepEqual(log, ["do a", "undo a:a!"]);
  });

  it("cancelled_parent_compensates_suspended_child", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: { hold: step(log, "hold"), ask: functionNode({ execute: () => suspend({ reason: "x" }) }) },
      edges: [["hold", "ask"]],
    });
    const wf = workflow({ reserve: step(log, "reserve"), nested: workflowNode({ workflow: child }) });
    assert.equal((await runWorkflow(wf, null, { checkpoints, runId: RUN })).status, "suspended");
    await cancelWorkflow({ checkpoints, workflowId: "saga", runId: RUN });
    const result = await resumeWorkflow(wf, RUN, { checkpoints });
    assert.equal(result.status, "cancelled");
    assert.deepEqual(log, ["do reserve", "do hold", "undo hold:hold!", "undo reserve:reserve!"]);
    const ended = await stored(checkpoints, "child", childRunId(RUN, "nested", 0));
    assert.equal(ended.value.status, "cancelled");
    assert.equal(ended.value.compensation?.done, true);
  });

  it("a_failed_child_compensation_is_reported_by_its_parent", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: {
        hold: functionNode({
          execute: () => 1,
          compensate: () => {
            throw new Error("release refused");
          },
        }),
        fails: fails(),
      },
      edges: [["hold", "fails"]],
    });
    const wf = workflow({ reserve: step([], "reserve"), nested: workflowNode({ workflow: child }) });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    assert.deepEqual(error.compensation?.ran, ["reserve"]);
    const failed: WorkflowCompensationResult["failed"] = error.compensation?.failed ?? [];
    assert.equal(failed.length, 1);
    assert.match(failed[0]?.nodeId ?? "", /^nested.hold$/);
    assert.match(failed[0]?.message ?? "", /release refused/);
  });

  it("a_nested_run_that_succeeded_is_undone_by_its_node", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const child = defineWorkflow({ id: "child", revision: "1", nodes: { hold: step(log, "hold") } });
    const wf = workflow({
      nested: workflowNode({
        workflow: child,
        compensate: (_ctx: WorkflowCompensationContext, output: unknown) => void log.push(`undo nested:${JSON.stringify(output)}`),
      }),
      ship: fails(),
    });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    assert.deepEqual(error.compensation, { ran: ["nested"], failed: [] });
    assert.deepEqual(log, ["do hold", 'undo nested:{"hold":"hold!"}']);
  });

  it("retry_of_a_compensated_child_repeats_its_failure", async () => {
    for (const parent of ["retries", "itemRetries"] as const) {
      const log: string[] = [];
      const checkpoints = createMemoryWorkflowCheckpoints();
      let calls = 0;
      const child = defineWorkflow({
        id: "child",
        revision: "1",
        nodes: {
          hold: step(log, "hold"),
          charge: functionNode({
            execute: () => {
              calls += 1;
              throw new Error("declined");
            },
          }),
        },
        edges: [["hold", "charge"]],
      });
      const node =
        parent === "retries"
          ? workflowNode({ workflow: child, retries: 2, retryBackoff: { stepMs: 0, maxMs: 0 } })
          : fanOut({ items: () => ["x"], route: () => workflowNode({ workflow: child }), itemRetries: 2 });
      const error = await failure(runWorkflow(workflow({ nested: node }), null, { checkpoints, runId: RUN }));
      assert.match(error.message, /declined/);
      // The child was undone after its first attempt, so no later attempt may run its steps again.
      assert.equal(calls, 1);
      assert.deepEqual(log, ["do hold", "undo hold:hold!"]);
    }
  });

  it("a_scoped_step_undoes_in_its_scope", async () => {
    let seen: unknown;
    const scoped = workflow({
      a: withNodeScope(
        "shop",
        functionNode({
          execute: async (ctx) => {
            await ctx.updateState({ order: 7 });
            return 1;
          },
          compensate: (ctx: WorkflowCompensationContext) => {
            seen = { state: ctx.state, iteration: ctx.iteration, key: typeof ctx.iterationId };
          },
        }),
      ),
      ship: fails(),
    });
    await failure(runWorkflow(scoped, null, { checkpoints: createMemoryWorkflowCheckpoints(), runId: RUN }));
    assert.deepEqual(seen, { state: { order: 7 }, iteration: 0, key: "string" });
  });

  it("a_full_checkpoint_still_records_the_undone_steps", async () => {
    const log: string[] = [];
    const inner = createMemoryWorkflowCheckpoints();
    const checkpoints: WorkflowCheckpointAdapter = {
      ...inner,
      save: async (input) => {
        // The run's own byte count travels with the value: it must equal a full measure of a detached copy.
        const bytes = measureJsonBytes(structuredClone(input.value));
        const limits = { maxNodeOutputBytes: 1024 };
        prepareCheckpointRecord(input, { ...limits, maxCheckpointBytes: bytes });
        assert.throws(() => prepareCheckpointRecord(input, { ...limits, maxCheckpointBytes: bytes - 1 }), /exceeds max bytes/);
        return inner.save(input);
      },
    };
    const nodes: Record<string, WorkflowNodeDefinition> = {};
    for (let i = 0; i < 40; i += 1) nodes[`step-${String(i).padStart(2, "0")}`] = step(log, String(i));
    // The limit stops the run at some step; the marks for the finished ones still fit.
    const wf = workflow(nodes, { limits: { maxCheckpointBytes: 7_000 } });
    const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
    assert.equal(error.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    const undone = log.filter((entry) => entry.startsWith("undo"));
    assert.ok(undone.length > 0);
    assert.equal(error.compensation?.ran.length, undone.length);
    assert.equal((await stored(checkpoints)).value.compensation?.done, true);
  });

  it("an_aborted_resume_of_a_refused_run_loses_no_compensation", async () => {
    const log: string[] = [];
    const { inner, dying } = killAfter((value) => value.nodes.once?.status === "running");
    const wf = workflow({
      a: step(log, "a"),
      once: functionNode({ idempotent: "fail", execute: () => new Promise((resolve) => setTimeout(resolve, 20)) }),
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints: dying, runId: RUN }), /killed/);
    const controller = new AbortController();
    const stopping: WorkflowCheckpointAdapter = {
      ...inner,
      isCancelRequested: async () => {
        controller.abort(new Error("shutdown"));
        return false;
      },
    };
    await assert.rejects(resumeWorkflow(wf, RUN, { checkpoints: stopping, signal: controller.signal }));
    assert.deepEqual(log, ["do a"]);
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.equal(error.code, "not_idempotent");
    assert.deepEqual(error.compensation, { ran: ["a"], failed: [] });
    assert.deepEqual(log, ["do a", "undo a:a!"]);
  });

  it("a_refusal_stored_without_a_compensation_record_is_still_undone", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = workflow({ a: step(log, "a"), ask: functionNode({ execute: () => suspend({ reason: "x" }) }) });
    await runWorkflow(wf, null, { checkpoints, runId: RUN });
    // An abort that races a checkpoint-bounds failure stores the failed node under status `aborted`.
    const { value, version } = await stored(checkpoints);
    const error = { message: "too big", code: "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS" };
    await checkpoints.save({
      workflowId: "saga",
      runId: RUN,
      version: version + 1,
      expectedVersion: version,
      value: {
        ...value,
        status: "aborted",
        suspension: undefined,
        suspensions: undefined,
        nodes: { ...value.nodes, ask: { nodeId: "ask", status: "failed", error } },
      },
    });
    const thrown = await failure(resumeWorkflow(wf, RUN, { checkpoints }));
    assert.equal(thrown.code, error.code);
    assert.deepEqual(log, ["do a", "undo a:a!"]);
  });

  it("an_abort_does_not_turn_a_denial_into_a_run_to_resume", async () => {
    for (const scheduler of [{}, { execution: "supersteps", limits: { maxSupersteps: 9 } }] as const) {
      const log: string[] = [];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const wf = workflow(
        { a: step(log, "a"), ask: functionNode({ execute: () => suspend({ reason: "x" }) }), ship: step(log, "ship") },
        scheduler,
      );
      const waiting = await runWorkflow(wf, null, { checkpoints, runId: RUN });
      const controller = new AbortController();
      const denied = await resumeWorkflow(wf, RUN, {
        checkpoints,
        signal: controller.signal,
        validateResume: () => controller.abort(new Error("shutdown")),
        resume: { decision: "deny", expectedVersion: waiting.version },
      });
      assert.equal(denied.status, "denied");
      assert.deepEqual(log, ["do a"]);
      const again = await resumeWorkflow(wf, RUN, { checkpoints });
      assert.equal(again.status, "denied");
      assert.deepEqual(again.compensation, { ran: ["a"], failed: [] });
      assert.deepEqual(log, ["do a", "undo a:a!"]);
    }
  });

  it("a_nested_run_stopped_by_its_parent_is_undone_without_checkpoints", async () => {
    for (const own of [true, false]) {
      const log: string[] = [];
      const child = childThatWaits(log);
      const wf = defineWorkflow({
        id: "saga",
        revision: "1",
        nodes: {
          a: own ? step(log, "a") : functionNode({ execute: () => 1 }),
          nested: workflowNode({ workflow: child }),
          ship: functionNode({
            execute: async () => {
              await until(() => log.includes("do hold"));
              throw new Error("declined");
            },
          }),
        },
        edges: [
          ["a", "nested"],
          ["a", "ship"],
        ],
      });
      const error = await failure(runWorkflow(wf, null, { runId: RUN }));
      assert.match(error.message, /declined/);
      const undone = log.filter((entry) => entry.startsWith("undo"));
      assert.deepEqual(undone, own ? ["undo hold:hold!", "undo a:a!"] : ["undo hold:hold!"]);
    }
  });

  it("without_checkpoints_a_failed_undo_of_a_nested_run_is_reported", async () => {
    const log: string[] = [];
    const wf = workflow({
      nested: workflowNode({
        timeoutMs: 600,
        workflow: childThatWaits(log, {
          compensate: () => {
            throw new Error("release refused");
          },
        }),
      }),
    });
    const error = await failure(runWorkflow(wf, null, { runId: RUN }));
    assert.equal(error.code, "ERR_PRISM_WORKFLOW_NODE_TIMEOUT");
    assert.deepEqual(error.compensation, { ran: [], failed: [{ nodeId: "nested/hold", message: "release refused" }] });
  });

  it("without_checkpoints_a_retry_first_undoes_the_attempt_that_timed_out", async () => {
    const log: string[] = [];
    let attempts = 0;
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: {
        hold: step(log, "hold"),
        wait: functionNode({
          execute: (ctx) => {
            attempts += 1;
            return attempts === 1 ? untilAborted(ctx.signal) : "ok";
          },
        }),
      },
      edges: [["hold", "wait"]],
    });
    const wf = workflow({ nested: workflowNode({ workflow: child, timeoutMs: 1_000, retries: 1, retryBackoff: { stepMs: 0, maxMs: 0 } }) });
    assert.equal((await runWorkflow(wf, null, { runId: RUN })).status, "succeeded");
    assert.deepEqual(log, ["do hold", "undo hold:hold!", "do hold"]);
  });

  it("a_failure_no_resume_can_retry_ends_its_nested_runs", async () => {
    const log: string[] = [];
    const checkpoints = createMemoryWorkflowCheckpoints();
    const bounds = defineWorkflow({
      id: "saga",
      revision: "1",
      limits: { maxCheckpointBytes: 3_000 },
      nodes: {
        nested: workflowNode({ workflow: childThatWaits(log) }),
        big: functionNode({
          execute: async () => {
            await until(() => log.includes("do hold"));
            return "x".repeat(5_000);
          },
        }),
      },
      edges: [],
    });
    const error = await failure(runWorkflow(bounds, null, { checkpoints, runId: RUN }));
    assert.equal(error.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    assert.deepEqual(log, ["do hold", "undo hold:hold!"]);
    assert.equal((await stored(checkpoints)).value.compensation?.done, true);
    assert.equal((await stored(checkpoints, "child", childRunId(RUN, "nested", 0))).value.status, "cancelled");
  });

  it("a_refused_resume_ends_a_suspended_nested_run", async () => {
    const log: string[] = [];
    const { inner, dying } = killAfter((value) => value.workflowId === "saga" && value.nodes.nested?.status === "suspended");
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: { hold: step(log, "hold"), ask: functionNode({ execute: () => suspend({ reason: "x" }) }) },
      edges: [["hold", "ask"]],
    });
    const wf = defineWorkflow({
      id: "saga",
      revision: "1",
      nodes: {
        nested: workflowNode({ workflow: child }),
        once: functionNode({ idempotent: "fail", execute: () => new Promise((resolve) => setTimeout(resolve, 1_000)) }),
      },
      edges: [],
    });
    await assert.rejects(runWorkflow(wf, null, { checkpoints: dying, runId: RUN }), /killed/);
    const error = await failure(resumeWorkflow(wf, RUN, { checkpoints: inner }));
    assert.equal(error.code, "not_idempotent");
    assert.deepEqual(log, ["do hold", "undo hold:hold!"]);
    assert.equal((await stored(inner, "child", childRunId(RUN, "nested", 0))).value.status, "cancelled");
  });

  it("a_loop_iteration_that_ends_after_the_run_is_undone_too", async () => {
    for (const checkpoints of [createMemoryWorkflowCheckpoints(), undefined]) {
      const log: string[] = [];
      let release = () => {};
      const late = new Promise<void>((resolve) => {
        release = resolve;
      });
      const wf = workflow({
        a: step(log, "a"),
        book: loopNode({
          maxIterations: 5,
          timeoutMs: 800,
          until: () => false,
          body: functionNode({
            execute: async (ctx) => {
              const { iteration } = ctx as unknown as { iteration: number };
              if (iteration > 0) await late;
              log.push(`do ${iteration}`);
            },
            compensate: ({ iteration }: WorkflowCompensationContext) => void log.push(`undo ${iteration}`),
          }),
        }),
      });
      const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
      assert.equal(error.code, "ERR_PRISM_WORKFLOW_NODE_TIMEOUT");
      assert.deepEqual(log, ["do a", "do 0", "undo 0", "undo a:a!"]);
      release();
      await until(() => log.includes("undo 1"));
      assert.deepEqual(log.slice(4), ["do 1", "undo 1"]);
      if (!checkpoints) continue;
      await until(async () => (await stored(checkpoints)).value.compensation?.done === true);
      const { value } = await stored(checkpoints);
      assert.equal(value.completions?.length, 3);
      assert.ok(value.completions?.every((entry) => entry.compensated));
    }
  });

  it("a_long_failure_near_the_size_limit_does_not_stop_the_undo", async () => {
    const run = async (maxCheckpointBytes: number, length: number) => {
      const log: string[] = [];
      const checkpoints = createMemoryWorkflowCheckpoints();
      const wf = workflow({ a: step(log, "a"), ship: fails("x".repeat(length)) }, { limits: { maxCheckpointBytes } });
      const error = await failure(runWorkflow(wf, null, { checkpoints, runId: RUN }));
      return { log, error, value: (await stored(checkpoints)).value };
    };
    const free = Buffer.byteLength(JSON.stringify((await run(100_000, 900)).value));
    // From a tight fit to a message that would leave no room for the marks.
    for (const limit of [free + 400, free + 20, free - 10, free - 300]) {
      const { log, error, value } = await run(limit, 900);
      assert.equal(error.message.length, 900);
      assert.deepEqual(error.compensation, { ran: ["a"], failed: [] });
      assert.deepEqual(log, ["do a", "undo a:a!"]);
      assert.equal(value.compensation?.done, true);
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= limit);
    }
  });

  it("long_nested_errors_near_the_size_limit_do_not_stop_the_undo", async () => {
    const log: string[] = [];
    const nested = Object.fromEntries(
      ["n1", "n2", "n3"].map((id) => [
        id,
        workflowNode({
          workflow: defineWorkflow({
            id: `child-${id}`,
            revision: "1",
            nodes: {
              hold: functionNode({
                execute: () => 1,
                compensate: () => {
                  throw new Error("y".repeat(900));
                },
              }),
              ask: functionNode({ execute: () => suspend({ reason: "x" }) }),
            },
            edges: [["hold", "ask"]],
          }),
        }),
      ]),
    );
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = defineWorkflow({
      id: "saga",
      revision: "1",
      limits: { maxCheckpointBytes: 3_500 },
      nodes: { a: step(log, "a"), ...nested },
      edges: Object.keys(nested).map((id) => ["a", id] as [string, string]),
    });
    assert.equal((await runWorkflow(wf, null, { checkpoints, runId: RUN })).status, "suspended");
    await cancelWorkflow({ checkpoints, workflowId: "saga", runId: RUN });
    const result = await resumeWorkflow(wf, RUN, { checkpoints });
    assert.deepEqual(result.compensation?.ran, ["a"]);
    assert.deepEqual(
      result.compensation?.failed.map((entry) => entry.message),
      ["error too large to store", "error too large to store", "error too large to store"],
    );
    assert.equal((await stored(checkpoints)).value.compensation?.done, true);
  });

  it("invalid_compensate_definitions_are_refused", async () => {
    const compensate = () => undefined;
    const refuse = (nodes: Record<string, unknown>, message: RegExp, extra: Partial<DefineWorkflowInput> = {}) =>
      assert.throws(
        () => workflow(nodes as Record<string, WorkflowNodeDefinition>, extra),
        (error: Error) => error instanceof WorkflowDefinitionError && message.test(error.message),
      );
    refuse({ a: { ...functionNode({ execute: () => 1 }), compensate: "undo" } }, /must be a function/);
    refuse({ a: { ...gateNode({ check: () => ({ pass: true }) }), compensate } }, /kind "gate" cannot have compensate/);
    const body = functionNode({ execute: () => 1, compensate });
    const loop = { maxIterations: 2, until: () => true, body };
    refuse({ a: { ...loopNode(loop), compensate } }, /set compensate\(\) on the body/);
    const recordLimit = { limits: { maxIterationRecords: 4, maxSupersteps: 3 }, execution: "supersteps" as const };
    refuse({ a: step([], "a") }, /maxIterationRecords cannot be set/, recordLimit);
    refuse({ a: loopNode(loop) }, /maxIterationRecords cannot be set/, recordLimit);

    const fan = workflow({ fan: fanOut({ items: () => [1], route: () => functionNode({ execute: () => 1, compensate }) }) });
    const error = await failure(runWorkflow(fan, null, {}));
    assert.equal(error.code, "ERR_PRISM_WORKFLOW_FANOUT");
  });
});

describe("compensation across a migration", () => {
  const release = (
    revision: string,
    log: string[],
    id: string,
    extra: Partial<FunctionNodeDefinition>,
    map: Record<string, string | null>,
  ) =>
    defineWorkflow({
      id: "saga",
      revision,
      nodes: { [id]: step(log, id, extra), ask: functionNode({ execute: () => suspend({ reason: "x" }) }) },
      edges: [[id, "ask"]],
      migrations: { "1": () => ({ nodeMap: map }) },
    });

  async function waiting(checkpoints: WorkflowCheckpointAdapter) {
    const old = workflow({ build: step([], "build"), ask: functionNode({ execute: () => suspend({ reason: "x" }) }) });
    return runWorkflow(old, null, { checkpoints, runId: RUN });
  }

  it("a_renamed_step_is_undone_under_its_new_id", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const { version } = await waiting(checkpoints);
    const log: string[] = [];
    const next = release("2", log, "compile", {}, { build: "compile" });
    const denied = await resumeWorkflow(next, RUN, { checkpoints, resume: { decision: "deny", expectedVersion: version } });
    assert.deepEqual(denied.compensation, { ran: ["compile"], failed: [] });
    assert.deepEqual(log, ["undo compile:build!"]);
  });

  it("migration_refuses_to_lose_an_outstanding_compensation", async () => {
    const cases = [
      { map: { build: null }, extra: {}, message: /"build" cannot be dropped: its compensate\(\) has not run/ },
      { map: { build: "compile" }, extra: { compensate: undefined }, message: /"compile" completed with compensate\(\), and has none/ },
    ];
    for (const { map, extra, message } of cases) {
      const checkpoints = createMemoryWorkflowCheckpoints();
      const { version } = await waiting(checkpoints);
      const next = release("2", [], "compile", extra, map);
      await assert.rejects(
        resumeWorkflow(next, RUN, { checkpoints, resume: { decision: "deny", expectedVersion: version } }),
        (error: { code?: string; message: string }) => error.code === "ERR_PRISM_WORKFLOW_MIGRATION" && message.test(error.message),
      );
      assert.equal((await stored(checkpoints)).version, version);
    }
  });
});
