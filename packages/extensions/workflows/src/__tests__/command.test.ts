import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Agent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type PackageAPI,
  providerDone,
  providerTextDelta,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { sqliteStore } from "@arnilo/prism-extensions/store-sqlite";
import workflows, {
  defineWorkflow,
  functionNode,
  humanGate,
  resumeWorkflow,
  type WorkflowDefinition,
  type WorkflowRun,
  type WorkflowRuntime,
  workflowCommand,
  workflowNode,
} from "../index.js";

function build(register: (prism: PackageAPI) => void) {
  const host = definePackage({
    name: "test-host-workflows",
    version: "1.0.0",
    capabilities: ["session-state"],
    requires: { api: 2 },
    setup: register,
  });
  return createAgent({
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]]), workflows, host],
  });
}

describe("workflowCommand", () => {
  it("workflow_command_starts_run_with_parent_session", async () => {
    const seen: unknown[] = [];
    const wf = defineWorkflow({
      id: "cmd",
      revision: "1",
      nodes: {
        n: functionNode({
          execute: (ctx) => {
            seen.push(ctx.workflowInput);
            return "done";
          },
        }),
      },
    });
    const agent = await build((prism) => {
      prism.commands.register(workflowCommand(prism, "run-cmd", wf, { args: { type: "object", properties: { x: { type: "number" } } } }));
      prism.commands.register({
        name: "probe",
        description: "reads the workflow log",
        run: (_args, ctx) => prism.services.require<WorkflowRuntime>("workflows").log.entries(ctx.session!).length,
      });
    });
    const session = await agent.session();
    const result = (await agent.commands.run("run-cmd", { x: 1 }, { session })) as { workflowRunId: string; status: string };
    assert.equal(result.status, "succeeded");
    assert.match(result.workflowRunId, /\S/);
    assert.deepEqual(seen, [{ x: 1 }]);
    // Persisted on the caller's branch as a workflow package-state record.
    assert.ok(((await agent.commands.run("probe", {}, { session })) as number) >= 2);
    // Without a caller session the command opens and binds a parent itself.
    const bare = (await agent.commands.run("run-cmd", { x: 2 })) as { status: string };
    assert.equal(bare.status, "succeeded");
    await agent.dispose();
  });

  it("workflow_command_on_run_exposes_stream", async () => {
    const wf = defineWorkflow({ id: "hook", revision: "1", nodes: { n: functionNode({ execute: () => "ok" }) } });
    let captured: WorkflowRun | undefined;
    const names: string[] = [];
    const agent = await build((prism) =>
      prism.commands.register(
        workflowCommand(prism, "hooked", wf, {
          onRun: async (run) => {
            captured = run;
            for await (const event of run.stream()) if (event.type === "package.event") names.push(event.name);
          },
        }),
      ),
    );
    const session = await agent.session();
    const result = (await agent.commands.run("hooked", {}, { session })) as { workflowRunId: string; status: string };
    assert.equal(result.status, "succeeded");
    assert.equal(captured?.id, result.workflowRunId);
    assert.ok(names.length > 0);
    await agent.dispose();
  });

  it("workflow_command_on_run_throw_fails_command", async () => {
    const wf = defineWorkflow({ id: "hookfail", revision: "1", nodes: { n: functionNode({ execute: () => "ok" }) } });
    const agent = await build((prism) =>
      prism.commands.register(
        workflowCommand(prism, "boom", wf, {
          onRun: () => {
            throw new Error("hook failed");
          },
        }),
      ),
    );
    const session = await agent.session();
    await assert.rejects(agent.commands.run("boom", {}, { session }), /hook failed/);
    await agent.dispose();
  });

  it("workflow_command_lazy_definition", async () => {
    let resolved = 0;
    const agent = await build((prism) =>
      prism.commands.register(
        workflowCommand(prism, "lazy", () => {
          resolved++;
          return defineWorkflow({ id: "lazy", revision: "1", nodes: { n: functionNode({ execute: () => 1 }) } });
        }),
      ),
    );
    assert.equal(resolved, 0);
    const session = await agent.session();
    await agent.commands.run("lazy", {}, { session });
    await agent.commands.run("lazy", {}, { session });
    assert.equal(resolved, 1);
    await agent.dispose();
  });

  it("workflow_command_invalid_args_rejected", async () => {
    let ran = 0;
    const wf = defineWorkflow({
      id: "args",
      revision: "1",
      nodes: {
        n: functionNode({
          execute: () => {
            ran += 1;
            return 1;
          },
        }),
      },
    });
    const agent = await build((prism) =>
      prism.commands.register(
        workflowCommand(prism, "typed", wf, {
          args: { type: "object", required: ["goal"], additionalProperties: false, properties: { goal: { type: "string" } } },
        }),
      ),
    );
    const session = await agent.session();
    await assert.rejects(agent.commands.run("typed", { goal: 3 }, { session }));
    await assert.rejects(agent.commands.run("typed", {}, { session }));
    assert.equal(ran, 0);
    assert.equal(((await agent.commands.run("typed", { goal: "x" }, { session })) as { status: string }).status, "succeeded");
    await agent.dispose();
  });
});

/** `build` → `review` (`humanGate`, back edge to `build`) → `ship`; records the side-effect nodes. */
function reviewWorkflow(ran: string[]): WorkflowDefinition {
  return defineWorkflow({
    id: "review",
    revision: "1",
    limits: { maxSupersteps: 10 },
    nodes: {
      build: functionNode({ activation: "any", execute: () => ran.push("build") }),
      review: humanGate({ request: { kind: "confirm", title: "Ship it?" } }),
      ship: functionNode({ execute: () => ran.push("ship") }),
    },
    edges: [
      ["build", "review"],
      ["review", "build"],
      ["review", "ship"],
    ],
  });
}

/** An agent with no host UI, the SQLite store at `path`, and `register` in a host package. */
function storeAgent(path: string, register: (prism: PackageAPI) => void): Promise<Agent> {
  return createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider([[providerTextDelta("ok"), providerDone()]]),
      sqliteStore({ path }),
      workflows,
      definePackage({ name: "test-host-durable", version: "1.0.0", requires: { api: 2 }, setup: register }),
    ],
  });
}

describe("workflowCommand with a store", () => {
  async function withDir(fn: (path: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "prism-wf-cmd-"));
    try {
      await fn(join(dir, "store.sqlite"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("workflow_command_uses_store_checkpoints", async () => {
    await withDir(async (path) => {
      const ran: string[] = [];
      let api: PackageAPI | undefined;
      const agent = await storeAgent(path, (prism) => {
        api = prism;
        prism.commands.register(workflowCommand(prism, "review", () => reviewWorkflow(ran)));
      });
      const result = (await agent.commands.run("review", {})) as { workflowRunId: string; status: string };
      assert.equal(result.status, "suspended");
      assert.deepEqual(ran, ["build"]);
      const record = await api!.services
        .consume<WorkflowRuntime>("workflows")!
        .checkpoints.load({ workflowId: "review", runId: result.workflowRunId });
      assert.equal(record?.value.status, "suspended");
      await agent.dispose();
    });
  });

  it("workflow_command_run_resumes_in_new_agent", async () => {
    await withDir(async (path) => {
      const ran: string[] = [];
      const first = await storeAgent(path, (prism) => prism.commands.register(workflowCommand(prism, "review", () => reviewWorkflow(ran))));
      const started = (await first.commands.run("review", {})) as { workflowRunId: string; status: string };
      assert.equal(started.status, "suspended");
      await first.dispose();

      let api: PackageAPI | undefined;
      const second = await storeAgent(path, (prism) => {
        api = prism;
      });
      const def = reviewWorkflow(ran);
      const saved = await api!.services
        .consume<WorkflowRuntime>("workflows")!
        .checkpoints.load({ workflowId: def.id, runId: started.workflowRunId });
      assert.ok(saved);
      const resumed = await resumeWorkflow(def, started.workflowRunId, {
        prism: api,
        resume: { decision: "approve", input: true, expectedVersion: saved.version },
      });
      assert.equal(resumed.status, "succeeded");
      assert.deepEqual(ran, ["build", "ship"]);
      await second.dispose();
    });
  });

  it("nested_child_of_command_run_uses_same_adapter", async () => {
    await withDir(async (path) => {
      const ran: string[] = [];
      const parent = defineWorkflow({ id: "outer", revision: "1", nodes: { sub: workflowNode({ workflow: reviewWorkflow(ran) }) } });
      let api: PackageAPI | undefined;
      const agent = await storeAgent(path, (prism) => {
        api = prism;
        prism.commands.register(workflowCommand(prism, "outer", parent));
      });
      const result = (await agent.commands.run("outer", {})) as { workflowRunId: string; status: string };
      assert.equal(result.status, "suspended");
      const checkpoints = api!.services.consume<WorkflowRuntime>("workflows")!.checkpoints;
      const child = await checkpoints.load({ workflowId: "review", runId: `${result.workflowRunId}~sub` });
      assert.equal(child?.value.status, "suspended");
      await agent.dispose();
    });
  });

  it("run_workflow_with_prism_and_no_store_writes_no_checkpoints", async () => {
    const ran: string[] = [];
    const agent = await build((prism) => prism.commands.register(workflowCommand(prism, "review", () => reviewWorkflow(ran))));
    // No `checkpoints` service: a humanGate without a UI cannot suspend durably, as before.
    await assert.rejects(() => agent.commands.run("review", {}), /Durable workflow suspension requires checkpoints/);
    await agent.dispose();
  });
});
