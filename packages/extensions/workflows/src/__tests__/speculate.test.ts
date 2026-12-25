import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Agent,
  askEveryTool,
  createAgent,
  definePackage,
  type ModelProvider,
  type PackageAPI,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import coding from "@arnilo/prism-tools/coding";
import {
  agentNode,
  cancelWorkflow,
  createMemoryWorkflowCheckpoints,
  type DefineWorkflowInput,
  defineWorkflow,
  fanOut,
  functionNode,
  humanGate,
  resumeWorkflow,
  runWorkflow,
  type SpeculateAttemptResult,
  type SpeculateNodeOutput,
  serializeWorkflowGraph,
  speculate,
  type WorkflowCheckpointAdapter,
  type WorkflowCheckpointValue,
  WorkflowDefinitionError,
  type WorkflowNodeContext,
  type WorkflowNodeDefinition,
  withNodeScope,
  workflowGraphToMermaid,
  workflowLoopStrategy,
  workflowNode,
} from "../index.js";

const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.dispose();
});

const RUN = "r1";
const code = (expected: string) => (error: unknown) => {
  assert.equal((error as { code?: unknown }).code, expected, String(error));
  return true;
};

/** The worktrees of a repository. `open()` is the service of one process: it knows only what it created or adopted. */
function repository(options: { readonly maxWorktrees?: number; readonly parentBranch?: string } = {}) {
  const trees = new Map<string, { path: string; branch: string }>();
  const log: string[] = [];
  let next = 0;
  let refusals = 0;
  type Merged = { status: "merged"; commit: string } | { status: "conflict"; files: string[] };
  let mergeResult: () => Merged | Promise<Merged> = () => ({ status: "merged", commit: "c0ffee" });
  const open = () => {
    const bound = new Map<string, string>();
    const handle = (path: string) => {
      const tree = trees.get(path);
      if (!tree) return undefined;
      return {
        ...tree,
        parentBranch: options.parentBranch ?? "main",
        async dispose() {
          if (trees.delete(path)) log.push(`dispose ${path}`);
        },
      };
    };
    const service = {
      worktree: {
        async create(request: { sessionId: string; branch?: string }) {
          if (trees.size >= (options.maxWorktrees ?? 4)) throw Object.assign(new Error("too many"), { code: "workspace_limit" });
          const path = `/wt/${next++}`;
          trees.set(path, { path, branch: request.branch ?? `prism${path}` });
          bound.set(request.sessionId, path);
          log.push(`create ${path}`);
          return handle(path);
        },
        bound: (sessionId: string) => handle(bound.get(sessionId) ?? ""),
        async rebind(request: { path: string; sessionId: string }) {
          if (refusals-- > 0) throw Object.assign(new Error("too many"), { code: "workspace_limit" });
          if (!trees.has(request.path)) throw Object.assign(new Error("gone"), { code: "workspace_unknown" });
          bound.set(request.sessionId, request.path);
          return handle(request.path);
        },
      },
      diff: async () => ({ changes: [], truncated: false }),
      async merge(path: string, request: { into: string; commit?: { message: string } }) {
        log.push(`merge ${path} ${request.into} ${request.commit?.message}`);
        return mergeResult();
      },
    };
    return { services: { consume: (name: string) => (name === "workspace" ? service : undefined) } } as never as PackageAPI;
  };
  return {
    log,
    open,
    paths: () => [...trees.keys()],
    merges: () => log.filter((entry) => entry.startsWith("merge")).length,
    onMerge: (result: typeof mergeResult) => {
      mergeResult = result;
    },
    refuseRebinds: (count: number) => {
      refusals = count;
    },
  };
}

/** Answers with what `reply` returns for the attempt's index; the prompt is the attempt's node id. */
async function worker(reply: (index: number, signal: AbortSignal | undefined) => string | Promise<string> = (index) => `answer ${index}`) {
  const runs: number[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      const index = Number(/\[(\d)\]/.exec(JSON.stringify(request.messages.at(-1)))?.[1] ?? -1);
      runs.push(index);
      yield providerTextDelta(await reply(index, request.signal));
      yield providerDone();
    },
  };
  const agent = await createAgent({
    id: "worker",
    model: { provider: "mock", model: "m" },
    packages: [providerPackage("mock", [provider])],
  });
  agents.push(agent);
  return { agent, runs };
}

const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

type SpecConfig = Parameters<typeof speculate>[0];
const spec = (agent: Agent, config: Partial<SpecConfig> = {}) =>
  speculate({
    attempts: 3,
    node: agentNode({ agent, worktree: true, input: (ctx) => ctx.nodeId }),
    check: () => ({ pass: true }),
    ...config,
  });

const flow = (nodes: Record<string, WorkflowNodeDefinition>, extra: Partial<DefineWorkflowInput> = {}) =>
  defineWorkflow({ id: "try", revision: "1", nodes, ...extra });

const outputOf = (result: { readonly outputs: Readonly<Record<string, unknown>> }) => result.outputs.spec as SpeculateNodeOutput;

/** A store whose process dies with the first save `last` accepts: that save counts, every later one fails. */
function dying(last: (value: WorkflowCheckpointValue) => boolean) {
  const inner = createMemoryWorkflowCheckpoints();
  let dead = false;
  const adapter: WorkflowCheckpointAdapter = {
    ...inner,
    save: async (input) => {
      if (dead) throw new Error("killed");
      await inner.save(input);
      dead = last(structuredClone(input.value));
    },
  };
  return { inner, adapter };
}

describe("speculate", () => {
  it("first_passing_attempt_is_merged_and_others_disposed", async () => {
    const repo = repository();
    const { agent, runs } = await worker();
    const seen: unknown[] = [];
    const workflow = flow({
      spec: spec(agent, {
        check: (ctx, attempt) => {
          seen.push([
            ctx.nodeId,
            attempt.index,
            attempt.output,
            repo.paths().includes(attempt.worktree.path),
            attempt.sessionId.length > 0,
          ]);
          return { pass: attempt.index > 0, output: { big: "data" } };
        },
      }),
    });
    const output = outputOf(await runWorkflow(workflow, null, { prism: repo.open() }));
    assert.deepEqual(runs.sort(), [0, 1, 2]);
    assert.deepEqual(
      seen.sort(),
      [0, 1, 2].map((index) => [`spec[${index}]`, index, `answer ${index}`, true, true]),
    );
    const winner = output.attempts[1]?.worktree?.path;
    assert.equal(output.chosen, 1);
    assert.equal(output.commit, "c0ffee");
    assert.deepEqual(
      output.attempts.map(({ worktree, ...rest }) => [rest, typeof worktree?.branch]),
      [0, 1, 2].map((index) => [{ index, pass: index > 0 }, "string"]),
    );
    assert.deepEqual(
      repo.log.filter((entry) => entry.startsWith("merge")),
      [`merge ${winner} main speculate(spec): attempt 1`],
    );
    assert.deepEqual(repo.paths(), []);
  });

  it("select_function_decides_by_score", async () => {
    const repo = repository();
    const { agent } = await worker();
    const workflow = flow({
      spec: spec(agent, {
        maxConcurrency: 1,
        check: (_ctx, { index }) => ({ pass: index !== 2, score: [1, 5, 9][index], output: `verdict ${index}` }),
        select: (results) => {
          assert.deepEqual(
            results.map(({ index, output }) => [index, output]),
            [0, 1, 2].map((index) => [index, `verdict ${index}`]),
          );
          return results.filter((result) => result.pass).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]?.index;
        },
        merge: { into: "dev", message: "take the best" },
      }),
    });
    const output = outputOf(await runWorkflow(workflow, null, { prism: repo.open(), checkpoints: createMemoryWorkflowCheckpoints() }));
    assert.equal(output.chosen, 1);
    assert.equal(output.attempts[1]?.score, 5);
    assert.equal("output" in (output.attempts[1] ?? {}), false);
    assert.ok(repo.log.includes("merge /wt/1 dev take the best"));
    assert.deepEqual(repo.paths(), []);
  });

  it("select_cannot_choose_a_failing_attempt", async () => {
    const { agent } = await worker();
    const passing = (results: readonly SpeculateAttemptResult[]) => {
      Object.assign(results[0] ?? {}, { pass: true });
      return 0;
    };
    for (const select of [passing, () => 7, () => undefined]) {
      const repo = repository();
      const workflow = flow({ spec: spec(agent, { check: (_ctx, { index }) => ({ pass: index === 1 }), select }) });
      await assert.rejects(runWorkflow(workflow, null, { prism: repo.open() }), code("ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED"));
      assert.equal(repo.merges(), 0);
      assert.deepEqual(repo.paths(), []);
    }
  });

  it("no_passing_attempt_fails_and_disposes_all", async () => {
    const { agent } = await worker((index) => {
      if (index === 2) throw new Error("model down");
      return "x";
    });
    const check: SpecConfig["check"] = (_ctx, { index }) => {
      if (index === 0) throw new Error("tests crashed");
      return { pass: false };
    };
    const repo = repository();
    await assert.rejects(runWorkflow(flow({ spec: spec(agent, { check }) }), null, { prism: repo.open() }), (error: Error) => {
      assert.match(error.message, /none of its 3 attempts passed; attempt 0: tests crashed; attempt 2: .*model down/);
      return code("ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED")(error);
    });
    assert.deepEqual(repo.paths(), []);

    const kept = repository();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = flow({ spec: spec(agent, { check, keepFailed: true }) });
    await assert.rejects(
      runWorkflow(workflow, null, { prism: kept.open(), checkpoints, runId: RUN }),
      /kept worktrees: \/wt\/\d, \/wt\/\d, \/wt\/\d/,
    );
    assert.equal(kept.paths().length, 3);
    const stored = await checkpoints.load({ workflowId: "try", runId: RUN });
    assert.equal(stored?.value.nodes.spec?.items, undefined, "a retry starts with new attempts");
  });

  it("a_verdict_without_a_boolean_pass_fails_the_attempt", async () => {
    const repo = repository();
    const { agent } = await worker();
    const verdicts = [{ pass: "yes" }, undefined, { pass: true, score: Number.NaN }];
    const workflow = flow({ spec: spec(agent, { check: (_ctx, { index }) => verdicts[index] as never }) });
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open() }), /attempt 0: check\(\) must return/);
  });

  it("a_failed_attempt_does_not_stop_the_others", async () => {
    const repo = repository();
    const { agent } = await worker((index) => {
      if (index === 0) throw new Error("boom");
      return "ok";
    });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const output = outputOf(await runWorkflow(flow({ spec: spec(agent) }), null, { prism: repo.open(), checkpoints }));
    assert.equal(output.chosen, 1);
    assert.equal(output.attempts[0]?.pass, false);
    assert.match(output.attempts[0]?.error?.message ?? "", /boom/);
    assert.deepEqual(repo.paths(), []);
  });

  it("a_suspended_attempt_counts_as_failed", async () => {
    const repo = repository();
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        if (JSON.stringify(request.messages).includes("spec[0]")) yield providerToolCall(toolCallContent("c1", "write", {}));
        else yield providerTextDelta("ok");
        yield providerDone();
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      hooks: askEveryTool(),
      packages: [providerPackage("mock", [provider])],
      tools: { add: [{ name: "write", parameters: {}, execute: (_a, c) => ({ toolCallId: c.toolCallId, name: "write", value: "ok" }) }] },
    });
    agents.push(agent);
    const output = outputOf(await runWorkflow(flow({ spec: spec(agent, { attempts: 2 }) }), null, { prism: repo.open() }));
    assert.deepEqual([output.chosen, output.attempts[0]?.error?.code], [1, "child_session_suspended"]);
    assert.deepEqual(repo.paths(), []);
  });

  it("resume_reruns_only_unfinished_attempts", async () => {
    const repo = repository();
    const { agent, runs } = await worker();
    const checked: number[] = [];
    const workflow = flow({
      spec: spec(agent, {
        maxConcurrency: 1,
        check: (_ctx, { index }) => {
          checked.push(index);
          return { pass: true, score: index };
        },
        select: (results) => results.at(-1)?.index,
      }),
    });
    const store = dying((value) => value.nodes.spec?.items?.map((item) => item.status).join() === "succeeded,running");
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
    assert.deepEqual(repo.paths(), ["/wt/0", "/wt/1"], "a failed write removes nothing: another process may own the run");

    repo.log.length = 0;
    const before = runs.length;
    const result = await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints: store.inner });
    assert.equal(outputOf(result).chosen, 2);
    assert.deepEqual(runs.slice(before), [1, 2]);
    assert.deepEqual(
      checked.filter((index) => index === 0),
      [0],
    );
    assert.equal(repo.log[0], "dispose /wt/1", "the unfinished attempt makes room before a new one starts");
    assert.deepEqual(repo.paths(), []);
  });

  it("a_finished_attempt_whose_worktree_is_gone_runs_again", async () => {
    const repo = repository();
    const { agent, runs } = await worker();
    const workflow = flow({ spec: spec(agent, { attempts: 2, maxConcurrency: 1 }) });
    const store = dying((value) => value.nodes.spec?.items?.map((item) => item.status).join() === "succeeded,running");
    const prism = repo.open();
    await assert.rejects(runWorkflow(workflow, null, { prism, checkpoints: store.adapter, runId: RUN }), /killed/);
    const saved = await store.inner.load({ workflowId: "try", runId: RUN });
    const workspace = prism.services.consume<{ worktree: { bound(id: string): { dispose(): Promise<void> } | undefined } }>("workspace");
    await workspace?.worktree.bound(saved?.value.nodes.spec?.items?.[0]?.sessionId ?? "")?.dispose();
    runs.length = 0;
    assert.equal(outputOf(await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints: store.inner })).chosen, 0);
    assert.deepEqual(runs, [0, 1]);
  });

  it("merge_conflict_keeps_winner_and_resume_only_merges", async () => {
    const repo = repository();
    const { agent, runs } = await worker();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = flow({ spec: spec(agent, { maxConcurrency: 1 }) });
    repo.onMerge(() => ({ status: "conflict", files: ["a.ts"] }));
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints, runId: RUN }), (error: Error) => {
      assert.match(error.message, /conflicts with main in a\.ts \(worktree \/wt\/0\)/);
      return code("ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT")(error);
    });
    assert.deepEqual(repo.paths(), ["/wt/0"]);
    repo.onMerge(() => ({ status: "merged", commit: "beef" }));
    const output = outputOf(await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints }));
    assert.deepEqual([output.chosen, output.commit, output.attempts.length], [0, "beef", 3]);
    assert.deepEqual(runs, [0, 1, 2]);
    assert.deepEqual(repo.paths(), []);
  });

  it("a_refused_rebind_costs_no_attempt", async () => {
    const { agent, runs } = await worker();
    const repo = repository();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = flow({ spec: spec(agent, { maxConcurrency: 1 }) });
    repo.onMerge(() => ({ status: "conflict", files: ["a.ts"] }));
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints, runId: RUN }));
    repo.onMerge(() => ({ status: "merged", commit: "beef" }));
    repo.refuseRebinds(1);
    await assert.rejects(resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints }), code("workspace_limit"));
    assert.deepEqual(repo.paths(), ["/wt/0"]);
    assert.equal(outputOf(await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints })).commit, "beef");
    assert.deepEqual(runs, [0, 1, 2]);

    // The same before the choice: attempt 0 passed when the process died.
    const again = repository();
    runs.length = 0;
    const store = dying((value) => value.nodes.spec?.items?.some((item) => item.status === "succeeded") ?? false);
    await assert.rejects(runWorkflow(workflow, null, { prism: again.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
    again.refuseRebinds(1);
    await assert.rejects(resumeWorkflow(workflow, RUN, { prism: again.open(), checkpoints: store.inner }), code("workspace_limit"));
    assert.equal(outputOf(await resumeWorkflow(workflow, RUN, { prism: again.open(), checkpoints: store.inner })).chosen, 0);
    assert.equal(runs.filter((index) => index === 0).length, 1);
  });

  it("crash_after_choice_merges_the_same_attempt", async () => {
    const repo = repository();
    const { agent } = await worker();
    let selected = 0;
    const workflow = flow({ spec: spec(agent, { maxConcurrency: 1, select: () => selected++ }) });
    const store = dying((value) => value.nodes.spec?.items?.some((item) => item.chosen) ?? false);
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
    const output = outputOf(await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints: store.inner }));
    assert.deepEqual([output.chosen, selected], [0, 1]);
    assert.deepEqual(repo.paths(), []);
  });

  it("crash_after_the_merge_was_stored_does_not_merge_again", async () => {
    const repo = repository();
    const { agent } = await worker();
    const workflow = flow({ spec: spec(agent) });
    const store = dying((value) => JSON.stringify(value.nodes.spec?.items ?? []).includes("c0ffee"));
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
    assert.deepEqual(repo.paths(), []);
    const output = outputOf(await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints: store.inner }));
    assert.deepEqual([output.commit, repo.merges()], ["c0ffee", 1]);
  });

  it("without_merge_the_chosen_worktree_is_kept", async () => {
    const repo = repository();
    const { agent } = await worker();
    const output = outputOf(
      await runWorkflow(flow({ spec: spec(agent, { merge: false, maxConcurrency: 1 }) }), null, { prism: repo.open() }),
    );
    assert.deepEqual([output.chosen, output.commit, output.attempts[0]?.worktree?.path], [0, undefined, "/wt/0"]);
    assert.deepEqual(repo.paths(), ["/wt/0"]);
    assert.equal(repo.merges(), 0);
  });

  it("workspace_limit_fails_the_node", async () => {
    const repo = repository({ maxWorktrees: 2 });
    const { agent } = await worker((_index, signal) => untilAborted(signal));
    await assert.rejects(runWorkflow(flow({ spec: spec(agent) }), null, { prism: repo.open() }), code("workspace_limit"));
    assert.deepEqual(repo.paths(), []);
  });

  it("a_repository_on_no_branch_fails_before_a_model_call", async () => {
    const repo = repository({ parentBranch: "HEAD" });
    const { agent, runs } = await worker();
    await assert.rejects(runWorkflow(flow({ spec: spec(agent) }), null, { prism: repo.open() }), code("merge_target_missing"));
    assert.deepEqual([runs, repo.paths()], [[], []]);
  });

  it("missing_workspace_and_too_many_attempts_fail_first", async () => {
    const { agent, runs } = await worker();
    await assert.rejects(runWorkflow(flow({ spec: spec(agent) }), null), code("missing_service"));
    const prism = repository().open();
    await assert.rejects(
      runWorkflow(flow({ spec: spec(agent) }, { limits: { maxFanOut: 2 } }), null, { prism }),
      code("ERR_PRISM_WORKFLOW_FANOUT"),
    );
    assert.deepEqual(runs, []);
  });

  it("a_failed_sibling_keeps_finished_attempts_only_for_a_resume", async () => {
    for (const durable of [true, false]) {
      const repo = repository();
      const { agent, runs } = await worker();
      let broken = true;
      let firstChecked: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        firstChecked = resolve;
      });
      const workflow = flow({
        spec: spec(agent, {
          attempts: 2,
          maxConcurrency: 1,
          check: async (ctx, { index }) => {
            if (index === 1 && broken) {
              firstChecked();
              await untilAborted(ctx.signal);
            }
            return { pass: true };
          },
        }),
        other: functionNode({
          execute: async () => {
            if (!broken) return "ok";
            await ready;
            throw new Error("sibling broke");
          },
        }),
      });
      const checkpoints = durable ? createMemoryWorkflowCheckpoints() : undefined;
      await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints, runId: RUN }), /sibling broke/);
      assert.deepEqual(repo.paths(), durable ? ["/wt/0"] : []);
      if (!checkpoints) continue;
      broken = false;
      runs.length = 0;
      await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints });
      assert.deepEqual(runs, [1]);
      assert.deepEqual(repo.paths(), []);
    }
  });

  it("a_cancelled_run_keeps_no_attempt", async () => {
    const { agent } = await worker();
    const stopped = async (whileRunning: boolean) => {
      const repo = repository();
      const checkpoints = createMemoryWorkflowCheckpoints();
      const workflow = flow({
        spec: spec(agent, {
          attempts: 2,
          maxConcurrency: 1,
          check: async (ctx, { index }) => {
            if (whileRunning && index === 1) {
              await cancelWorkflow({ checkpoints, workflowId: "try", runId: RUN });
              await untilAborted(ctx.signal);
            }
            return { pass: true };
          },
        }),
      });
      if (!whileRunning) repo.onMerge(() => ({ status: "conflict", files: ["a"] }));
      const options = { prism: repo.open(), checkpoints, runId: RUN, leaseTtlMs: 10 };
      if (whileRunning) return { repo, status: (await runWorkflow(workflow, null, options)).status };
      await assert.rejects(runWorkflow(workflow, null, options), code("ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT"));
      assert.equal(repo.paths().length, 1);
      await cancelWorkflow({ checkpoints, workflowId: "try", runId: RUN });
      return { repo, status: (await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints })).status };
    };
    for (const whileRunning of [true, false]) {
      const { repo, status } = await stopped(whileRunning);
      assert.equal(status, "cancelled");
      assert.deepEqual(repo.paths(), []);
    }
  });

  it("a_nested_run_ended_by_its_cancelled_parent_keeps_no_attempt", async () => {
    const repo = repository();
    const { agent } = await worker();
    const checkpoints = createMemoryWorkflowCheckpoints();
    repo.onMerge(() => ({ status: "conflict", files: ["a"] }));
    const child = defineWorkflow({ id: "child", revision: "1", nodes: { spec: spec(agent) } });
    const workflow = flow({ nested: workflowNode({ workflow: child }) });
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints, runId: RUN }), /conflicts with main/);
    assert.equal(repo.paths().length, 1);
    await cancelWorkflow({ checkpoints, workflowId: "try", runId: RUN });
    assert.equal((await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints })).status, "cancelled");
    assert.deepEqual(repo.paths(), []);
  });

  it("a_cancelled_run_keeps_no_attempt_of_a_fan_out_items_workflow", async () => {
    const { agent } = await worker();
    for (const later of [false, true]) {
      const repo = repository();
      const checkpoints = createMemoryWorkflowCheckpoints();
      const cancel = () => cancelWorkflow({ checkpoints, workflowId: "try", runId: RUN });
      const abort = new AbortController();
      const check = async (ctx: WorkflowNodeContext, { index }: { index: number }) => {
        if (index === 1) {
          if (later) abort.abort();
          else await cancel();
          await untilAborted(ctx.signal);
        }
        return { pass: true };
      };
      const child = defineWorkflow({
        id: "child",
        revision: "1",
        nodes: { spec: spec(agent, { attempts: 2, maxConcurrency: 1, check }) },
      });
      // One more level, whose fan-out is known only from its stored run.
      const middle = defineWorkflow({
        id: "middle",
        revision: "1",
        nodes: { inner: fanOut({ items: () => ["x"], route: () => workflowNode({ workflow: child }) }) },
      });
      const workflow = flow({ items: fanOut({ items: () => [1], route: () => workflowNode({ workflow: middle }) }) });
      const run = runWorkflow(workflow, null, {
        prism: repo.open(),
        checkpoints,
        runId: RUN,
        leaseTtlMs: 10,
        signal: abort.signal,
      });
      if (!later) {
        assert.equal((await run).status, "cancelled");
      } else {
        await assert.rejects(run);
        assert.deepEqual(repo.paths(), ["/wt/0"]);
        await cancel();
        assert.equal((await resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints })).status, "cancelled");
      }
      assert.deepEqual(repo.paths(), []);
    }
  });

  it("a_denied_run_keeps_no_attempt_of_an_unfinished_nested_run", async () => {
    const repo = repository();
    const { agent } = await worker();
    const child = defineWorkflow({ id: "child", revision: "1", nodes: { spec: spec(agent, { attempts: 2, maxConcurrency: 1 }) } });
    const workflow = flow(
      {
        ask: humanGate({ onFail: "no", request: { kind: "confirm", title: "Go on?" } }),
        no: functionNode({ execute: () => 1 }),
        nested: workflowNode({ workflow: child }),
      },
      { edges: [["ask", "no"]] },
    );
    const store = dying((value) => value.nodes.spec?.items?.map((item) => item.status).join() === "succeeded,running");
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }));
    assert.deepEqual(repo.paths(), ["/wt/0", "/wt/1"]);
    const stored = await store.inner.load({ workflowId: "try", runId: RUN });
    const denied = await resumeWorkflow(workflow, RUN, {
      prism: repo.open(),
      checkpoints: store.inner,
      resume: { nodeId: "ask", decision: "deny", expectedVersion: stored?.version ?? 0 },
    });
    assert.deepEqual([denied.status, repo.paths()], ["denied", []]);
  });

  it("a_merge_that_lands_after_the_timeout_is_undone", async () => {
    const { agent } = await worker();
    const repo = repository();
    const undone: unknown[] = [];
    let end: () => void = () => undefined;
    const workflow = flow(
      {
        first: functionNode({ execute: () => 1, compensate: () => void undone.push("first") }),
        spec: spec(agent, {
          timeoutMs: 1_500,
          compensate: (_ctx, output) => void undone.push((output as SpeculateNodeOutput).commit),
        }),
      },
      { edges: [["first", "spec"]] },
    );
    // The merge ends only after the node has failed.
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const memory = createMemoryWorkflowCheckpoints();
    const checkpoints: WorkflowCheckpointAdapter = {
      ...memory,
      save: async (input) => {
        await memory.save(input);
        if (input.value.nodes.spec?.status === "failed") end();
      },
    };
    repo.onMerge(async () => {
      await ended;
      return { status: "merged", commit: "late" };
    });
    await assert.rejects(
      runWorkflow(workflow, null, { prism: repo.open(), checkpoints, runId: RUN }),
      code("ERR_PRISM_WORKFLOW_NODE_TIMEOUT"),
    );
    assert.deepEqual([undone, repo.merges(), repo.paths()], [["late", "first"], 1, []]);
  });

  it("a_stored_merge_is_undone_when_the_run_ends_before_its_node", async () => {
    const { agent } = await worker();
    for (const refused of [false, true]) {
      const repo = repository();
      const undone: unknown[] = [];
      const compensate = (_ctx: WorkflowNodeContext, output: unknown) => void undone.push((output as SpeculateNodeOutput).commit);
      const workflow = flow({ spec: spec(agent, { compensate, ...(refused ? { idempotent: "fail" as const } : {}) }) });
      const store = dying((value) => JSON.stringify(value.nodes.spec?.items ?? []).includes("c0ffee"));
      await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
      const options = { prism: repo.open(), checkpoints: store.inner };
      if (refused) await assert.rejects(resumeWorkflow(workflow, RUN, options), code("not_idempotent"));
      else {
        await cancelWorkflow({ checkpoints: store.inner, workflowId: "try", runId: RUN });
        assert.equal((await resumeWorkflow(workflow, RUN, options)).status, "cancelled");
      }
      assert.deepEqual([undone, repo.paths()], [["c0ffee"], []]);
    }
  });

  it("a_resume_refused_as_not_idempotent_keeps_no_attempt", async () => {
    const repo = repository();
    const { agent } = await worker();
    const workflow = flow({ spec: spec(agent, { idempotent: "fail" }) });
    const store = dying((value) => value.nodes.spec?.items?.some((item) => item.chosen) ?? false);
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open(), checkpoints: store.adapter, runId: RUN }), /killed/);
    assert.equal(repo.paths().length, 1);
    await assert.rejects(resumeWorkflow(workflow, RUN, { prism: repo.open(), checkpoints: store.inner }), code("not_idempotent"));
    assert.deepEqual(repo.paths(), []);
  });

  it("a_run_that_undoes_its_steps_keeps_no_attempt", async () => {
    const { agent } = await worker();
    const repo = repository();
    repo.onMerge(() => ({ status: "conflict", files: ["a"] }));
    const undone: string[] = [];
    const workflow = flow(
      { first: functionNode({ execute: () => "x", compensate: () => void undone.push("first") }), spec: spec(agent) },
      { edges: [["first", "spec"]] },
    );
    await assert.rejects(
      runWorkflow(workflow, null, { prism: repo.open(), checkpoints: createMemoryWorkflowCheckpoints() }),
      code("ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT"),
    );
    assert.deepEqual([undone, repo.paths()], [["first"], []]);
  });

  it("a_node_over_the_size_limit_elsewhere_keeps_no_attempt", async () => {
    const { agent } = await worker();
    const repo = repository();
    let checked: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      checked = resolve;
    });
    const workflow = flow(
      {
        spec: spec(agent, {
          attempts: 2,
          maxConcurrency: 1,
          check: async (ctx, { index }) => {
            if (index === 1) {
              checked();
              await untilAborted(ctx.signal);
            }
            return { pass: true };
          },
        }),
        big: functionNode({ execute: () => ready.then(() => "x".repeat(20_000)) }),
      },
      { limits: { maxCheckpointBytes: 10_000 } },
    );
    await assert.rejects(
      runWorkflow(workflow, null, { prism: repo.open(), checkpoints: createMemoryWorkflowCheckpoints() }),
      code("ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS"),
    );
    assert.deepEqual(repo.paths(), []);
  });

  it("a_verdict_too_large_to_store_fails_only_its_attempt", async () => {
    const { agent } = await worker();
    const repo = repository();
    const workflow = flow(
      { spec: spec(agent, { check: (_ctx, { index }) => ({ pass: true, output: index === 0 ? "x".repeat(20_000) : "small" }) }) },
      { limits: { maxCheckpointBytes: 10_000 } },
    );
    const output = outputOf(await runWorkflow(workflow, null, { prism: repo.open(), checkpoints: createMemoryWorkflowCheckpoints() }));
    assert.equal(output.chosen, 1);
    assert.equal(output.attempts[0]?.error?.code, "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS");
    assert.deepEqual(repo.paths(), []);
  });

  it("a_retry_after_a_timeout_reuses_finished_attempts", async () => {
    for (const checkpoints of [undefined, createMemoryWorkflowCheckpoints()]) {
      const repo = repository();
      const { agent, runs } = await worker();
      let hung = false;
      const workflow = flow({
        spec: spec(agent, {
          attempts: 2,
          maxConcurrency: 1,
          timeoutMs: 1500,
          retries: 1,
          retryBackoff: { stepMs: 0 },
          check: async (ctx, { index }) => {
            if (index === 1 && !hung) {
              hung = true;
              await untilAborted(ctx.signal);
            }
            return { pass: true };
          },
          select: () => 1,
        }),
      });
      const output = outputOf(await runWorkflow(workflow, null, { prism: repo.open(), checkpoints }));
      assert.equal(output.chosen, 1);
      assert.deepEqual(runs, [0, 1, 1]);
      assert.deepEqual([repo.merges(), repo.paths()], [1, []]);
    }
  });

  it("a_lost_claim_removes_nothing", async () => {
    const repo = repository();
    const { agent } = await worker();
    const lost = new AbortController();
    const workflow = flow({
      spec: spec(agent, {
        attempts: 2,
        check: async (ctx) => {
          lost.abort(new Error("lease lost"));
          return untilAborted(ctx.signal);
        },
      }),
    });
    await assert.rejects(
      runWorkflow(workflow, null, {
        prism: repo.open(),
        checkpoints: createMemoryWorkflowCheckpoints(),
        signal: lost.signal,
        checkpointGuard: () => !lost.signal.aborted,
      }),
    );
    assert.equal(repo.log.filter((entry) => entry.startsWith("dispose")).length, 0);
  });

  it("compensate_gets_the_choice_and_scope_reaches_check", async () => {
    const repo = repository();
    const { agent } = await worker();
    const seen: unknown[] = [];
    const inner = spec(agent, {
      check: (ctx: WorkflowNodeContext) => {
        seen.push(ctx.state);
        return { pass: true };
      },
      compensate: (ctx, output) => {
        seen.push([ctx.state, (output as SpeculateNodeOutput).commit]);
      },
    });
    const workflow = flow(
      {
        spec: withNodeScope("area", inner),
        fails: functionNode({
          execute: () => {
            throw new Error("later step");
          },
        }),
      },
      { edges: [["spec", "fails"]], state: { initial: { area: { a: 1 } } } },
    );
    await assert.rejects(runWorkflow(workflow, null, { prism: repo.open() }), /later step/);
    assert.deepEqual(seen, [{ a: 1 }, { a: 1 }, { a: 1 }, [{ a: 1 }, "c0ffee"]]);
  });

  it("speculate_requires_worktree_agent_node", async () => {
    const { agent } = await worker();
    const node = (config: object) => ({ node: agentNode({ agent, worktree: true, ...config }) });
    const cases: [Partial<Record<keyof SpecConfig, unknown>>, RegExp][] = [
      [{ node: functionNode({ execute: () => 1 }) }, /node must be an agentNode with a worktree/],
      [{ node: agentNode({ agent }) }, /node must be an agentNode with a worktree/],
      [node({ worktree: { branch: "one" } }), /branch function/],
      [node({ worktree: { dispose: "dispose" } }), /dispose/],
      [node({ session: () => agent.session() }), /cannot have a session/],
      [node({ compensate: () => undefined }), /set it on speculate/],
      [{ attempts: 1 }, /2 or more/],
      [{ attempts: 2.5 }, /2 or more/],
      [{ check: undefined }, /requires check/],
      [{ select: 1 }, /select must be a function/],
      [{ merge: { into: "a..b" } }, /merge\.into/],
      [{ merge: "main" }, /merge must be/],
      [{ keepFailed: "yes" }, /keepFailed/],
      [{ maxConcurrency: 0 }, /maxConcurrency/],
    ];
    for (const [config, message] of cases) {
      const build = () => spec(agent, config as never);
      assert.throws(build, (error: Error) => error instanceof WorkflowDefinitionError && message.test(error.message), String(message));
      const raw = { ...spec(agent), ...config } as WorkflowNodeDefinition;
      assert.throws(() => flow({ spec: raw }), message);
    }
    spec(agent, node({ worktree: { branch: (ctx: WorkflowNodeContext) => ctx.nodeId } }));
  });

  it("workflow_loop_rejects_speculate_and_graphs_show_it", async () => {
    const { agent } = await worker();
    const workflow = flow({ spec: spec(agent) });
    assert.throws(() => workflowLoopStrategy(workflow), /is a speculate node/);
    assert.match(workflowGraphToMermaid(serializeWorkflowGraph(workflow)), /spec\[\/"spec"\/\]/);
  });
});

describe("speculate on a git repository", () => {
  it("attempts_work_in_their_own_worktree_and_the_winner_is_merged", async () => {
    const base = await mkdtemp(join(tmpdir(), "prism-speculate-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: join(base, "repo"), encoding: "utf8" }).trim();
    try {
      const root = join(base, "repo");
      await mkdir(root);
      git("init", "-q", "-b", "main", ".");
      git("config", "user.name", "Prism Test");
      git("config", "user.email", "prism@test.local");
      await writeFile(join(root, "a.txt"), "one\n");
      git("add", "-A");
      git("commit", "-qm", "seed");

      const provider: ModelProvider = {
        id: "mock",
        async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
          const index = /spec\[(\d)\]/.exec(JSON.stringify(request.messages))?.[1];
          if (request.messages.at(-1)?.role === "user") {
            yield providerToolCall(toolCallContent("c1", "write", { path: "answer.txt", content: `from ${index}\n` }));
          } else yield providerTextDelta("done");
          yield providerDone();
        },
      };
      let prism: PackageAPI | undefined;
      const probe = definePackage({
        name: "probe",
        version: "0.0.0",
        requires: { api: 2 },
        setup: (api) => {
          prism = api;
        },
      });
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        principal: { kind: "user", id: "speculate-test" },
        ownership: { tenantId: "local" },
        hooks: (hooks) => hooks.on("tool.call", () => "allow"),
        packages: [providerPackage("mock", [provider]), coding({ root, workspace: { worktreeRoot: join(base, "worktrees") } }), probe()],
      });
      agents.push(agent);
      const read = (path: string) => readFile(join(path, "answer.txt"), "utf8");
      const checkpoints = createMemoryWorkflowCheckpoints();
      const workflow = flow({
        spec: spec(agent, {
          check: async (_ctx, { index, worktree }) => ({ pass: (await read(worktree.path)) === `from ${index}\n`, score: index }),
          select: (results) => results.filter((result) => result.pass).at(-1)?.index,
        }),
      });
      const output = outputOf(await runWorkflow(workflow, null, { prism, checkpoints }));
      assert.deepEqual(
        output.attempts.map(({ pass, error }) => [pass, error]),
        [0, 1, 2].map(() => [true, undefined]),
      );
      assert.equal(output.chosen, 2);
      assert.equal(await read(root), "from 2\n");
      assert.equal(git("rev-parse", "main"), output.commit);
      assert.equal(git("status", "--porcelain"), "");
      assert.equal(git("worktree", "list").split("\n").length, 1);
      assert.equal(git("branch", "--list"), "* main");
      for (const attempt of output.attempts) assert.equal(existsSync(attempt.worktree?.path ?? ""), false);

      // The same change again conflicts with what was merged meanwhile; the winner stays for a person.
      const again = flow({
        spec: spec(agent, {
          node: agentNode({ agent, worktree: { base: "HEAD~1" }, input: (ctx) => ctx.nodeId }),
          attempts: 2,
        }),
      });
      await assert.rejects(runWorkflow(again, null, { prism, checkpoints, runId: RUN }), code("ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT"));
      assert.equal(git("worktree", "list").split("\n").length, 2);
      await cancelWorkflow({ checkpoints, workflowId: "try", runId: RUN });
      assert.equal((await resumeWorkflow(again, RUN, { prism, checkpoints })).status, "cancelled");
      assert.equal(git("worktree", "list").split("\n").length, 1);
      assert.equal(await read(root), "from 2\n");
    } finally {
      for (const agent of agents.splice(0)) await agent.dispose();
      await rm(base, { recursive: true, force: true });
    }
  });
});
