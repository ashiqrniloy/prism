import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  createAgent,
  createSecretRedactor,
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
import delegate from "@arnilo/prism-extensions/delegate";
import {
  agentNode,
  type CheckpointStore,
  cancelWorkflow,
  createMemoryCheckpointStore,
  createMemoryWorkflowCheckpoints,
  type DefineWorkflowInput,
  defineWorkflow,
  fanOut,
  functionNode,
  humanGate,
  resumeWorkflow,
  runWorkflow,
  speculate,
  type WorkflowNodeDefinition,
  type WorkflowRunResult,
  workflowNode,
} from "../index.js";

const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.dispose();
});

const RUN = "r1";

/** Each call plays one agent turn: its user text is the tool call's arguments, then it answers with the tool's result. */
const padCaller: ModelProvider = {
  id: "mock",
  async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const last = request.messages.at(-1);
    const part = last?.content[0];
    if (last?.role === "user" && part?.type === "text") {
      yield providerToolCall(toolCallContent("c1", "scratchpad", JSON.parse(part.text)));
    } else yield providerTextDelta(JSON.stringify(last?.content));
    yield providerDone();
  },
};

/** One process: an agent whose packages give workflows their services. */
async function host(options: { readonly checkpoints?: CheckpointStore; readonly without?: boolean } = {}) {
  let prism: PackageAPI | undefined;
  const notes: string[] = [];
  const probe = definePackage({
    name: "probe",
    version: "0.0.0",
    requires: { api: 4 },
    setup(api) {
      prism = api;
      if (options.checkpoints) api.services.provide("checkpoints", options.checkpoints);
      api.hooks.on("package.status", (event) => void notes.push(JSON.stringify(event)));
    },
  });
  const pads = delegate({ children: {}, scratchpad: { persist: options.checkpoints !== undefined } });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "a" },
    hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    packages: [providerPackage("mock", [padCaller]), probe(), ...(options.without ? [] : [pads])],
  });
  agents.push(agent);
  return { agent, prism, notes };
}

const flow = (nodes: Record<string, WorkflowNodeDefinition>, extra: Partial<DefineWorkflowInput> = {}) =>
  defineWorkflow({ id: "notes", revision: "1", nodes, ...extra });

const add = (key: string, value: string) =>
  functionNode({
    execute: (ctx) => {
      ctx.scratchpad?.append(key, value);
      return ctx.scratchpad?.get(key) ?? null;
    },
  });
const read = (key: string) => functionNode({ execute: (ctx) => ctx.scratchpad?.get(key) ?? null });
const question = { onFail: "no", request: { kind: "confirm", title: "Go on?" } } as const;
const yes = (result: WorkflowRunResult) => ({ decision: "approve", input: true, expectedVersion: result.version }) as const;
const ownership = { tenantId: "a" };

describe("ctx.scratchpad", () => {
  it("workflow_without_service_has_undefined_scratchpad", async () => {
    const { prism } = await host({ without: true });
    for (const options of [{ prism }, {}]) {
      const workflow = flow({ a: functionNode({ execute: (ctx) => "scratchpad" in ctx }) });
      assert.equal((await runWorkflow(workflow, null, options)).outputs.a, false);
    }
  });

  it("fan_out_items_share_ctx_scratchpad", async () => {
    const { prism } = await host();
    const workflow = flow(
      {
        items: fanOut({
          items: () => ["x", "y", "z"],
          route: (item) => functionNode({ execute: (ctx) => void ctx.scratchpad?.append("seen", `${ctx.nodeId}=${item}`) }),
        }),
        after: read("seen"),
      },
      { edges: [["items", "after"]] },
    );
    const { outputs } = await runWorkflow(workflow, null, { prism });
    assert.deepEqual(String(outputs.after).split("\n").sort(), ["items[0]=x", "items[1]=y", "items[2]=z"]);
  });

  it("an_agent_nodes_tool_and_ctx_use_one_scope", async () => {
    const { prism } = await host();
    // An agent of its own, with its own instance of the package.
    const { agent: worker } = await host();
    const workflow = flow(
      {
        start: add("plan", "from code"),
        build: agentNode({ agent: worker, input: () => JSON.stringify({ op: "append", key: "plan", value: "from the agent" }) }),
        after: read("plan"),
      },
      {
        edges: [
          ["start", "build"],
          ["build", "after"],
        ],
      },
    );
    const { outputs } = await runWorkflow(workflow, null, { prism, ownership });
    assert.equal(outputs.after, "from code\nfrom the agent");
  });

  it("speculative_attempts_share_the_scope", async () => {
    const { prism, agent } = await host();
    let next = 0;
    const handle = () => ({ path: `/wt/${next++}`, branch: "b", parentBranch: "main", dispose: async () => undefined });
    prism?.services.provide("workspace", {
      worktree: { create: async () => handle(), bound: () => undefined },
      merge: async () => ({ status: "merged", commit: "c" }),
      diff: async () => ({ changes: [], truncated: false }),
    });
    const node = agentNode({
      agent,
      worktree: true,
      input: (ctx) => JSON.stringify({ op: "set", key: ctx.nodeId, value: "tried" }),
    });
    let keys: readonly string[] = [];
    const workflow = flow({
      spec: speculate({
        attempts: 2,
        node,
        maxConcurrency: 1,
        check: (ctx, { index }) => {
          if (index === 1) keys = ctx.scratchpad?.list().map((entry) => entry.key) ?? [];
          return { pass: false };
        },
      }),
    });
    await assert.rejects(runWorkflow(workflow, null, { prism, ownership }), /none of its 2 attempts passed/);
    assert.deepEqual([...keys].sort(), ["spec[0]", "spec[1]"]);
  });

  it("nested_workflow_shares_the_root_scope", async () => {
    const { prism } = await host();
    const child = defineWorkflow({ id: "child", revision: "1", nodes: { inner: add("log", "child") } });
    const workflow = flow(
      { first: add("log", "parent"), nested: workflowNode({ workflow: child }), after: read("log") },
      {
        edges: [
          ["first", "nested"],
          ["nested", "after"],
        ],
      },
    );
    assert.equal((await runWorkflow(workflow, null, { prism })).outputs.after, "parent\nchild");
  });

  it("scope_survives_suspend_and_is_dropped_at_the_end", async () => {
    const { prism } = await host();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const options = { prism, checkpoints, ownership, runId: RUN };
    const build = (last: WorkflowNodeDefinition) =>
      flow(
        { first: add("log", "one"), ask: humanGate(question), no: read("log"), last },
        {
          edges: [
            ["first", "ask"],
            ["ask", "last"],
            ["ask", "no"],
          ],
        },
      );
    const answer = async (result: WorkflowRunResult, last: WorkflowNodeDefinition) => {
      assert.equal(result.status, "suspended");
      return resumeWorkflow(build(last), RUN, { ...options, resume: yes(result) });
    };
    const done = await answer(await runWorkflow(build(read("log")), null, options), read("log"));
    assert.equal(done.outputs.last, "one");
    // The same run id again starts with an empty scratchpad.
    const later = createMemoryWorkflowCheckpoints();
    const again = await runWorkflow(flow({ a: read("log") }), null, { ...options, checkpoints: later });
    assert.equal(again.outputs.a, null);

    const breaks = functionNode({
      execute: (ctx) => {
        ctx.scratchpad?.set("log", "left behind");
        throw new Error("broken");
      },
    });
    await assert.rejects(runWorkflow(flow({ breaks }), null, { prism, ownership, runId: RUN }), /broken/);
    assert.equal((await runWorkflow(flow({ a: read("log") }), null, { prism, ownership, runId: RUN })).outputs.a, null);
  });

  it("a_saved_scope_is_restored_in_another_process", async () => {
    const store = createMemoryCheckpointStore();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const redactor = createSecretRedactor(["hunter2"]);
    const workflow = flow(
      { first: add("log", "one hunter2"), ask: humanGate(question), no: read("log"), last: read("log") },
      {
        edges: [
          ["first", "ask"],
          ["ask", "last"],
          ["ask", "no"],
        ],
      },
    );
    const first = await host({ checkpoints: store });
    const options = { checkpoints, ownership, redactor, runId: RUN };
    const suspended = await runWorkflow(workflow, null, { ...options, prism: first.prism });
    assert.equal(suspended.status, "suspended");
    await first.agent.dispose();

    const second = await host({ checkpoints: store });
    const resumed = await resumeWorkflow(workflow, RUN, { ...options, prism: second.prism, resume: yes(suspended) });
    assert.match(String(resumed.outputs.last), /^one /);
    assert.doesNotMatch(String(resumed.outputs.last), /hunter2/);
  });

  it("a_denied_nested_run_undoes_its_steps_with_the_shared_scope", async () => {
    const { prism } = await host();
    const checkpoints = createMemoryWorkflowCheckpoints();
    const seen: unknown[] = [];
    const step = (key: string) =>
      functionNode({
        execute: (ctx) => void ctx.scratchpad?.set(key, key),
        compensate: (ctx) => void seen.push(ctx.scratchpad?.list().map((entry) => entry.key)),
      });
    const child = defineWorkflow({
      id: "child",
      revision: "1",
      nodes: { inner: step("inner"), ask: humanGate(question), no: read("log") },
      edges: [
        ["inner", "ask"],
        ["ask", "no"],
      ],
    });
    const workflow = flow({ outer: step("outer"), nested: workflowNode({ workflow: child }) }, { edges: [["outer", "nested"]] });
    const options = { prism, checkpoints, ownership, runId: RUN };
    const { version } = await runWorkflow(workflow, null, options);
    const denied = await resumeWorkflow(workflow, RUN, { ...options, resume: { decision: "deny", expectedVersion: version } });
    assert.equal(denied.status, "denied");
    assert.deepEqual(
      seen.map((keys) => [...(keys as string[])].sort()),
      [
        ["inner", "outer"],
        ["inner", "outer"],
      ],
    );
  });

  it("a_resume_refused_as_not_idempotent_drops_the_saved_scope", async () => {
    const store = createMemoryCheckpointStore();
    const checkpoints = createMemoryWorkflowCheckpoints();
    let dead = false;
    const dying = {
      ...checkpoints,
      save: async (input: Parameters<typeof checkpoints.save>[0]) => {
        if (dead) throw new Error("killed");
        await checkpoints.save(input);
        dead = input.value.nodes.pay?.status === "running";
      },
    };
    const workflow = flow(
      { first: add("log", "one"), ask: humanGate(question), no: read("log"), pay: functionNode({ idempotent: "fail", execute: () => 1 }) },
      {
        edges: [
          ["first", "ask"],
          ["ask", "pay"],
          ["ask", "no"],
        ],
      },
    );
    const saved = () => store.loadCheckpoint({ namespace: "scratchpad", key: `workflow:a///notes/${RUN}`, tenantId: "a" });
    const first = await host({ checkpoints: store });
    const suspended = await runWorkflow(workflow, null, { prism: first.prism, ownership, runId: RUN, checkpoints: dying });
    assert.ok(await saved());
    const resume = yes(suspended);
    await assert.rejects(resumeWorkflow(workflow, RUN, { prism: first.prism, ownership, checkpoints: dying, resume }), /killed/);
    assert.ok(await saved());
    const second = await host({ checkpoints: store });
    await assert.rejects(resumeWorkflow(workflow, RUN, { prism: second.prism, ownership, checkpoints }), /not idempotent/);
    assert.equal(await saved(), null);
  });

  it("a_store_that_fails_neither_undoes_a_suspension_nor_blocks_a_cancel", async () => {
    const inner = createMemoryCheckpointStore();
    const store: CheckpointStore = {
      ...inner,
      saveCheckpoint: () => Promise.reject(new Error("store down")),
      loadCheckpoint: () => Promise.reject(new Error("store down")),
    };
    const { prism, notes } = await host({ checkpoints: store });
    const checkpoints = createMemoryWorkflowCheckpoints();
    const workflow = flow(
      { first: add("log", "one"), ask: humanGate(question), no: read("log") },
      {
        edges: [
          ["first", "ask"],
          ["ask", "no"],
        ],
      },
    );
    const options = { prism, checkpoints, ownership, runId: RUN };
    const suspended = await runWorkflow(workflow, null, options);
    assert.equal(suspended.status, "suspended");
    assert.ok(
      notes.some((note) => note.includes("was not saved")),
      notes.join(),
    );
    await assert.rejects(resumeWorkflow(workflow, RUN, { ...options, resume: yes(suspended) }), /store down/);
    await cancelWorkflow({ checkpoints, workflowId: "notes", runId: RUN, ownership });
    assert.equal((await resumeWorkflow(workflow, RUN, options)).status, "cancelled");
  });

  it("a_run_of_another_owner_or_workflow_with_the_same_id_has_its_own_scope", async () => {
    const { prism } = await host();
    let release: () => void = () => undefined;
    const others = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote: () => void = () => undefined;
    const written = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const holds = functionNode({
      execute: async (ctx) => {
        ctx.scratchpad?.set("log", "mine");
        wrote();
        await others;
        return ctx.scratchpad?.get("log");
      },
    });
    const holder = runWorkflow(flow({ holds }), null, { prism, ownership, runId: RUN });
    await written;
    const foreign = await runWorkflow(flow({ a: read("log") }), null, { prism, ownership: { tenantId: "b" }, runId: RUN });
    const other = await runWorkflow(defineWorkflow({ id: "other", revision: "1", nodes: { a: read("log") } }), null, {
      prism,
      ownership,
      runId: RUN,
    });
    release();
    assert.deepEqual([foreign.outputs.a, other.outputs.a, (await holder).outputs.holds], [null, null, "mine"]);
  });
});
