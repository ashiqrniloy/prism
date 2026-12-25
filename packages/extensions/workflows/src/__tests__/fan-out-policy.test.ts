import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor } from "@arnilo/prism";
import {
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  fanOut,
  functionNode,
  gateNode,
  joinNode,
  resumeWorkflow,
  runWorkflow,
  type WorkflowCheckpointAdapter,
  WorkflowCheckpointError,
  type WorkflowCheckpointSaveInput,
  type WorkflowCheckpointValue,
  WorkflowDefinitionError,
  type WorkflowLimits,
  workflowNode,
} from "../index.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type FanConfig = Parameters<typeof fanOut>[0];

const single = (config: FanConfig, limits: WorkflowLimits = {}) =>
  defineWorkflow({ id: "fan", revision: "1", nodes: { fan: fanOut(config) }, limits: { maxConcurrency: 8, ...limits } });

/** One function item per entry; `run` gets the item and its index. */
const each =
  (run: (item: number, signal: AbortSignal | undefined) => unknown): FanConfig["route"] =>
  (item) =>
    functionNode({ execute: (ctx) => run(Number(item), ctx.signal) });

/** A checkpoint adapter that keeps a copy of every saved value, and can fail a save. */
function recording(onSave?: (input: WorkflowCheckpointSaveInput) => void) {
  const inner = createMemoryWorkflowCheckpoints();
  const saved: WorkflowCheckpointValue[] = [];
  const adapter: WorkflowCheckpointAdapter = {
    ...inner,
    save: async (input) => {
      onSave?.(input);
      saved.push(structuredClone(input.value));
      return inner.save(input);
    },
    load: (input) => inner.load(input),
  };
  return { adapter, saved };
}

const itemsOf = (value: WorkflowCheckpointValue) => value.nodes.fan?.items ?? [];

/** A fresh adapter holding only `value`: what another process finds after a crash. */
async function crashedWith(value: WorkflowCheckpointValue | undefined): Promise<WorkflowCheckpointAdapter> {
  assert.ok(value);
  const adapter = createMemoryWorkflowCheckpoints();
  await adapter.save({ workflowId: value.workflowId, runId: value.runId, version: 1, expectedVersion: 0, value: structuredClone(value) });
  return adapter;
}

describe("fanOut failure policy", () => {
  it("settle_all_returns_every_outcome", async () => {
    const workflow = defineWorkflow({
      id: "all",
      revision: "1",
      nodes: {
        fan: fanOut({
          items: () => [0, 1, 2],
          settle: "all",
          route: each((item) => {
            if (item === 1) throw Object.assign(new Error("item one broke"), { code: "E_ONE" });
            return item * 10;
          }),
        }),
        join: joinNode({ reduce: (items) => items.length }),
      },
      edges: [["fan", "join"]],
    });
    for (const checkpoints of [undefined, createMemoryWorkflowCheckpoints()]) {
      const result = await runWorkflow(workflow, null, { checkpoints });
      assert.equal(result.status, "succeeded");
      assert.deepEqual(result.outputs.fan, [
        { ok: true, value: 0 },
        { ok: false, error: { message: "item one broke", code: "E_ONE" } },
        { ok: true, value: 20 },
      ]);
      assert.equal(result.outputs.join, 3);
    }
  });

  it("fail_fast_aborts_siblings_and_fails_node", async () => {
    let siblingAborted = false;
    const started: number[] = [];
    await assert.rejects(
      runWorkflow(
        single({
          items: () => [0, 1, 2],
          maxConcurrency: 2,
          route: each(async (item, signal) => {
            started.push(item);
            if (item === 0) {
              await sleep(5);
              throw new Error("first item failed");
            }
            await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
            siblingAborted = true;
            throw signal?.reason;
          }),
        }),
        null,
      ),
      /first item failed/,
    );
    assert.equal(siblingAborted, true);
    assert.deepEqual(started, [0, 1]);
  });

  it("item_retry_does_not_restart_siblings", async () => {
    const calls = [0, 0, 0];
    const result = await runWorkflow(
      single({
        items: () => [0, 1, 2],
        itemRetries: 2,
        retryBackoff: { stepMs: 1 },
        route: each((item) => {
          calls[item] = (calls[item] ?? 0) + 1;
          if (item === 1 && calls[1] !== 3) throw new Error("again");
          return item;
        }),
      }),
      null,
    );
    assert.deepEqual(result.outputs.fan, [0, 1, 2]);
    assert.deepEqual(calls, [1, 3, 1]);
  });

  it("invalid_policy_options_are_definition_errors", () => {
    const base = { items: () => [], route: each(() => 0) };
    for (const [bad, message] of [
      [{ settle: "some" }, /settle must be "failFast" or "all"/],
      [{ itemRetries: -1 }, /itemRetries must be a non-negative safe integer/],
      [{ itemRetries: 1.5 }, /itemRetries must be a non-negative safe integer/],
      [{ checkpointItems: "yes" }, /checkpointItems must be a boolean/],
    ] as const) {
      assert.throws(
        () => single({ ...base, ...bad } as FanConfig),
        (error: unknown) => error instanceof WorkflowDefinitionError && message.test(error.message),
      );
    }
  });
});

describe("fanOut item durability", () => {
  it("resume_after_crash_skips_finished_items", async () => {
    const calls: number[] = [];
    const workflow = single({
      items: () => [0, 1, 2, 3, 4, 5, 6, 7],
      maxConcurrency: 1,
      route: each((item) => {
        calls.push(item);
        return `r${item}`;
      }),
    });
    const first = recording();
    await runWorkflow(workflow, null, { checkpoints: first.adapter, runId: "crash" });
    const atThree = first.saved.find((value) => itemsOf(value).length === 3);
    assert.equal(atThree?.nodes.fan?.status, "running");

    calls.length = 0;
    const resumed = await resumeWorkflow(workflow, { runId: "crash" }, { checkpoints: await crashedWith(atThree) });
    assert.deepEqual(resumed.outputs.fan, ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"]);
    assert.deepEqual(calls, [3, 4, 5, 6, 7]);
  });

  it("resume_after_abort_skips_finished_items", async () => {
    const calls: number[] = [];
    const controller = new AbortController();
    const workflow = single({
      items: () => [0, 1, 2, 3, 4, 5, 6, 7],
      maxConcurrency: 1,
      route: each((item) => {
        calls.push(item);
        if (item === 3 && !controller.signal.aborted) controller.abort(new Error("stop"));
        return item;
      }),
    });
    const store = recording();
    await assert.rejects(runWorkflow(workflow, null, { checkpoints: store.adapter, runId: "abort", signal: controller.signal }));
    assert.equal(store.saved.at(-1)?.status, "aborted");
    assert.equal(itemsOf(store.saved.at(-1) as WorkflowCheckpointValue).length, 3);

    calls.length = 0;
    const resumed = await resumeWorkflow(workflow, { runId: "abort" }, { checkpoints: store.adapter });
    assert.deepEqual(resumed.outputs.fan, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(calls, [3, 4, 5, 6, 7]);
  });

  it("resume_keeps_the_failed_outcomes_of_settle_all", async () => {
    let calls = 0;
    const workflow = single({
      items: () => [0, 1],
      maxConcurrency: 1,
      settle: "all",
      route: each((item) => {
        calls += 1;
        if (item === 0) throw new Error("down");
        return item;
      }),
    });
    const store = recording();
    const done = await runWorkflow(workflow, null, { checkpoints: store.adapter, runId: "all" });
    calls = 0;
    const crashed = await crashedWith(store.saved.find((value) => itemsOf(value).length === 1));
    const resumed = await resumeWorkflow(workflow, { runId: "all" }, { checkpoints: crashed });
    assert.deepEqual(resumed.outputs.fan, done.outputs.fan);
    assert.equal(calls, 1);
  });

  it("node_retry_reuses_finished_items", async () => {
    const run = async (checkpointItems: boolean | undefined) => {
      const calls = [0, 0, 0];
      const result = await runWorkflow(
        single({
          items: () => [0, 1, 2],
          maxConcurrency: 1,
          retries: 1,
          retryBackoff: { stepMs: 0 },
          ...(checkpointItems === undefined ? {} : { checkpointItems }),
          route: each((item) => {
            calls[item] = (calls[item] ?? 0) + 1;
            if (item === 2 && calls[2] === 1) throw new Error("once");
            return item;
          }),
        }),
        null,
        { checkpoints: createMemoryWorkflowCheckpoints() },
      );
      assert.deepEqual(result.outputs.fan, [0, 1, 2]);
      return calls;
    };
    assert.deepEqual(await run(undefined), [1, 1, 2]);
    assert.deepEqual(await run(false), [2, 2, 2]);
  });

  it("a_failed_run_resumes_only_the_unfinished_items", async () => {
    const calls: number[] = [];
    let broken = true;
    const workflow = single({
      items: () => [0, 1, 2],
      maxConcurrency: 1,
      route: each((item) => {
        calls.push(item);
        if (item === 1 && broken) throw new Error("broken");
        return item;
      }),
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    await assert.rejects(runWorkflow(workflow, null, { checkpoints, runId: "failed" }), /broken/);
    broken = false;
    const resumed = await resumeWorkflow(workflow, { runId: "failed" }, { checkpoints });
    assert.deepEqual(resumed.outputs.fan, [0, 1, 2]);
    assert.deepEqual(calls, [0, 1, 1, 2]);
  });

  it("changed_item_is_rerun_on_resume", async () => {
    let list = ["a", "b", "c"];
    const calls: string[] = [];
    const workflow = single({
      items: () => list,
      maxConcurrency: 1,
      route: (item) =>
        functionNode({
          execute: () => {
            calls.push(String(item));
            return `done ${item}`;
          },
        }),
    });
    const store = recording();
    await runWorkflow(workflow, null, { checkpoints: store.adapter, runId: "changed" });
    const crashed = await crashedWith(store.saved.find((value) => itemsOf(value).length === 2));
    calls.length = 0;
    list = ["a", "x", "c"];
    const resumed = await resumeWorkflow(workflow, { runId: "changed" }, { checkpoints: crashed });
    assert.deepEqual(resumed.outputs.fan, ["done a", "done x", "done c"]);
    assert.deepEqual(calls, ["x", "c"]);
  });

  it("changed_workflow_item_does_not_reuse_the_old_child_run", async () => {
    for (const checkpointItems of [true, false]) {
      let list = ["a", "b", "c"];
      let broken = true;
      const inputs: unknown[] = [];
      const inner = defineWorkflow({
        id: "inner",
        revision: "1",
        nodes: {
          n: functionNode({
            execute: (ctx) => {
              inputs.push(ctx.workflowInput);
              return `did ${ctx.workflowInput}`;
            },
          }),
        },
      });
      const child = defineWorkflow({
        id: "child",
        revision: "1",
        nodes: {
          grandchild: workflowNode({ workflow: inner, output: (result) => result.outputs.n }),
          last: functionNode({
            execute: (ctx) => {
              if (ctx.workflowInput === "c" && broken) throw new Error("broken");
              return ctx.upstream.grandchild;
            },
          }),
        },
        edges: [["grandchild", "last"]],
      });
      const workflow = single({
        items: () => list,
        maxConcurrency: 1,
        checkpointItems,
        route: (item) => workflowNode({ workflow: child, input: () => item, output: (result) => result.outputs.last }),
      });
      const checkpoints = createMemoryWorkflowCheckpoints();
      await assert.rejects(runWorkflow(workflow, null, { checkpoints, runId: "nested" }), /broken/);
      assert.deepEqual(inputs, ["a", "b", "c"]);

      inputs.length = 0;
      list = ["a", "changed", "c"];
      await assert.rejects(resumeWorkflow(workflow, { runId: "nested" }, { checkpoints }), /broken/);
      assert.deepEqual(inputs, ["changed"], "unchanged items go on in their own child run");

      inputs.length = 0;
      broken = false;
      const resumed = await resumeWorkflow(workflow, { runId: "nested" }, { checkpoints });
      assert.deepEqual(resumed.outputs.fan, ["did a", "did changed", "did c"]);
      assert.deepEqual(inputs, [], "the changed item's own child run is found again");
    }
  });

  it("second_visit_runs_every_item", async () => {
    const calls: number[] = [];
    let visits = 0;
    const workflow = defineWorkflow({
      id: "cyclic",
      revision: "1",
      execution: "supersteps",
      limits: { maxSupersteps: 10 },
      nodes: {
        fan: fanOut({
          activation: "any",
          items: () => [0, 1],
          maxConcurrency: 1,
          route: each((item) => {
            calls.push(item);
            return item;
          }),
        }),
        check: gateNode({
          check: () => {
            visits += 1;
            return visits === 2 ? { pass: true } : { pass: false, reason: "again" };
          },
          onFail: "fan",
        }),
      },
      edges: [
        ["fan", "check"],
        ["check", "fan"],
      ],
    });
    const store = recording();
    const result = await runWorkflow(workflow, null, { checkpoints: store.adapter });
    assert.equal(result.status, "succeeded");
    assert.deepEqual(calls, [0, 1, 0, 1]);
    assert.equal(store.saved.at(-1)?.nodes.fan?.items, undefined);
  });

  it("item_records_cost_one_write_per_item_and_none_when_off", async () => {
    const writes = async (checkpointItems: boolean) => {
      const store = recording();
      await runWorkflow(single({ items: () => [0, 1, 2, 3], checkpointItems, route: each((item) => item) }), null, {
        checkpoints: store.adapter,
      });
      return store.saved.length;
    };
    assert.equal(await writes(true), (await writes(false)) + 4);
  });

  it("item_output_over_checkpoint_bounds_fails_that_item", async () => {
    const outputs = (item: number) => (item === 1 ? "x".repeat(4000) : item);
    for (const limits of [{ maxNodeOutputBytes: 2000 }, { maxCheckpointBytes: 4000 }]) {
      let calls = 0;
      const config: FanConfig = {
        items: () => [0, 1, 2],
        maxConcurrency: 1,
        itemRetries: 3,
        route: each((item) => {
          calls += 1;
          return outputs(item);
        }),
      };
      const all = await runWorkflow(single({ ...config, settle: "all" }, limits), null, { checkpoints: createMemoryWorkflowCheckpoints() });
      const [first, second, third] = all.outputs.fan as { ok: boolean; value?: unknown; error?: { code?: unknown } }[];
      assert.deepEqual(first, { ok: true, value: 0 });
      assert.equal(second?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
      assert.deepEqual(third, { ok: true, value: 2 });
      assert.equal(calls, 3, "an over-size output is not retried");
      await assert.rejects(runWorkflow(single(config, limits), null, { checkpoints: createMemoryWorkflowCheckpoints() }), {
        code: "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS",
      });
    }
  });

  it("items_that_fit_alone_but_not_together_fail_the_item_that_does_not_fit", async () => {
    const result = await runWorkflow(
      single(
        { items: () => [0, 1, 2], maxConcurrency: 1, settle: "all", route: each((item) => (item === 2 ? "small" : "x".repeat(600))) },
        { maxNodeOutputBytes: 1000 },
      ),
      null,
      { checkpoints: createMemoryWorkflowCheckpoints() },
    );
    assert.deepEqual(
      (result.outputs.fan as { ok: boolean }[]).map((outcome) => outcome.ok),
      [true, false, true],
    );
  });

  it("records_that_fill_the_checkpoint_still_leave_a_terminal_bounds_failure", async () => {
    for (const settle of ["failFast", "all"] as const) {
      for (const execution of ["dag", "supersteps"] as const) {
        for (let maxCheckpointBytes = 5000; maxCheckpointBytes < 5300; maxCheckpointBytes += 20) {
          let calls = 0;
          const config: FanConfig = {
            items: () => Array.from({ length: 80 }, (_, index) => index),
            settle,
            maxConcurrency: 1,
            route: each(() => {
              calls += 1;
              return "x".repeat(100);
            }),
          };
          const workflow = defineWorkflow({
            id: "fan",
            revision: "1",
            ...(execution === "dag" ? {} : { execution }),
            nodes: { fan: fanOut(config) },
            limits: { maxCheckpointBytes, maxFanOut: 100, ...(execution === "dag" ? {} : { maxSupersteps: 5 }) },
          });
          const checkpoints = createMemoryWorkflowCheckpoints();
          const bounds = { code: "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS" };
          await assert.rejects(runWorkflow(workflow, null, { checkpoints, runId: "full" }), bounds);
          assert.equal((await checkpoints.load({ workflowId: "fan", runId: "full" }))?.value.status, "failed");
          calls = 0;
          await assert.rejects(resumeWorkflow(workflow, { runId: "full" }, { checkpoints }), bounds);
          assert.equal(calls, 0);
        }
      }
    }
  });

  it("the_adapter_output_limit_fails_the_item_not_the_run", async () => {
    for (const limits of [{}, { maxNodeOutputBytes: 1000 }]) {
      const result = await runWorkflow(
        single({ items: () => [0, 1, 2], settle: "all", route: each((item) => (item === 1 ? "x".repeat(400) : item)) }, limits),
        null,
        { checkpoints: createMemoryWorkflowCheckpoints({ maxNodeOutputBytes: 200 }) },
      );
      const outcomes = result.outputs.fan as { ok: boolean; error?: { code?: unknown } }[];
      assert.deepEqual(
        outcomes.map((outcome) => outcome.ok),
        [true, false, true],
      );
      assert.equal(outcomes[1]?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    }
  });

  it("all_does_not_swallow_checkpoint_failure", async () => {
    const store = recording((input) => {
      if ((input.value.nodes.fan?.items?.length ?? 0) > 0) throw new WorkflowCheckpointError("store is down");
    });
    await assert.rejects(
      runWorkflow(single({ items: () => [0, 1], settle: "all", route: each((item) => item) }), null, { checkpoints: store.adapter }),
      /store is down/,
    );
  });

  it("item_error_text_is_redacted", async () => {
    const secret = "sk-item-secret-123456789";
    const store = recording();
    const result = await runWorkflow(
      single({
        items: () => [0, 1],
        settle: "all",
        route: each((item) => {
          if (item === 0) throw new Error(`refused ${secret}`);
          return `value ${secret}`;
        }),
      }),
      null,
      { checkpoints: store.adapter, redactor: createSecretRedactor([secret]) },
    );
    assert.ok(store.saved.some((value) => itemsOf(value).length === 2));
    assert.equal(JSON.stringify([result.outputs, store.saved]).includes(secret), false);
  });

  it("non_serializable_items_still_run", async () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const items = [cyclic, 10n, () => 1];
    const store = recording();
    const result = await runWorkflow(single({ items: () => items, route: (item) => functionNode({ execute: () => typeof item }) }), null, {
      checkpoints: store.adapter,
    });
    assert.deepEqual(result.outputs.fan, ["object", "bigint", "function"]);
    assert.ok(store.saved.every((value) => itemsOf(value).length === 0));
  });

  it("an_undefined_output_is_recorded_and_not_rerun", async () => {
    let calls = 0;
    const workflow = single({
      items: () => [0, 1],
      maxConcurrency: 1,
      settle: "all",
      route: each(() => {
        calls += 1;
      }),
    });
    const store = recording();
    await runWorkflow(workflow, null, { checkpoints: store.adapter, runId: "void" });
    const crashed = await crashedWith(store.saved.find((value) => itemsOf(value).length === 1));
    calls = 0;
    const resumed = await resumeWorkflow(workflow, { runId: "void" }, { checkpoints: crashed });
    assert.equal(calls, 1);
    assert.equal((resumed.outputs.fan as unknown[]).length, 2);
  });

  it("malformed_item_records_are_refused", async () => {
    const workflow = single({ items: () => [0], route: each((item) => item) });
    const store = recording();
    await runWorkflow(workflow, null, { checkpoints: store.adapter, runId: "bad" });
    const value = store.saved.find((candidate) => itemsOf(candidate).length === 1);
    const record = itemsOf(value as WorkflowCheckpointValue)[0];
    for (const items of [
      {},
      [null],
      [{ ...record, index: -1 }],
      [record, record],
      [{ ...record, status: "done" }],
      [{ ...record, key: 1 }],
      [{ index: 0, status: "failed" }],
      [{ ...record, worktree: { path: 1 } }],
    ]) {
      const bad = { ...value, nodes: { fan: { ...value?.nodes.fan, items } } } as unknown as WorkflowCheckpointValue;
      await assert.rejects(crashedWith(bad), WorkflowCheckpointError);
    }
  });

  it("a_timed_out_attempt_does_not_record_over_its_retry", async () => {
    let attempts = 0;
    const store = recording();
    const result = await runWorkflow(
      single({
        items: () => [0],
        timeoutMs: 40,
        retries: 1,
        retryBackoff: { stepMs: 0 },
        route: each(async () => {
          attempts += 1;
          if (attempts > 1) return "second";
          await sleep(60);
          return "late";
        }),
      }),
      null,
      { checkpoints: store.adapter },
    );
    await sleep(60);
    assert.deepEqual(result.outputs.fan, ["second"]);
    assert.ok(store.saved.every((value) => itemsOf(value).every((item) => item.output !== "late")));
  });
});
