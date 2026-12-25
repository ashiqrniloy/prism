import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type Agent,
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createSessionIndex,
  definePackage,
  type ModelProvider,
  type ProviderEvent,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import workflows, {
  agentNode,
  createMemoryLeaseStore,
  createMemoryWorkflowCheckpoints,
  createWorkflowTransitionChannel,
  defineWorkflow,
  resumeWorkflow,
  runWorkflow,
  startWorkflow,
  type WorkflowRun,
  WorkflowRuntimeError,
} from "../index.js";
import { resumeChild } from "../nodes/agent-node.js";

const fakeWorkspace = () => {
  const calls: string[] = [];
  return {
    calls,
    service: {
      worktree: {
        async create(request: { sessionId: string }) {
          calls.push(`create:${request.sessionId}`);
          return {
            path: "/wt/one",
            branch: "prism/one",
            async dispose() {
              calls.push("dispose");
            },
          };
        },
      },
      async diff(path: string) {
        calls.push(`diff:${path}`);
        return {
          changes: [{ kind: "file", path: "ui/Button.tsx", change: "modified", diff: "--- a\n+++ b", source: "diff" }],
          truncated: false,
        };
      },
    },
  };
};

async function host(options: {
  worker?: Agent;
  workspace?: ReturnType<typeof fakeWorkspace>;
  definition: (worker: Agent) => ReturnType<typeof defineWorkflow>;
}) {
  const store = createMemorySessionStore();
  const worker =
    options.worker ??
    (await createAgent({
      id: "ui-engineer",
      slots: { store },
      model: { provider: "mock", model: "m" },
      packages: [mockProvider([[providerTextDelta("built"), providerDone()]])],
    }));
  const observed: { name: string; data: unknown }[] = [];
  const agent = await createAgent({
    model: { provider: "openai-compatible", model: "test" },
    slots: { store },
    hooks(hooks) {
      hooks.on("package.event", (event: { name?: string; data?: unknown }) => {
        if (event.name?.startsWith("agent.")) observed.push({ name: event.name, data: event.data });
      });
    },
    packages: [
      definePackage({
        ...workflows,
        setup(prism) {
          workflows.setup(prism);
          if (options.workspace) prism.services.provide("workspace", options.workspace.service);
          prism.commands.register({
            name: "go",
            description: "run",
            run(_args, ctx) {
              return startWorkflow(options.definition(worker), "task", {
                prism,
                session: ctx.session!,
                runId: "run-1",
                checkpoints: createMemoryWorkflowCheckpoints(),
              });
            },
          });
        },
      }),
    ],
  });
  const session = await agent.session();
  const run = (await agent.commands.run("go", undefined, { session })) as WorkflowRun;
  return { run, session, store, observed, worker };
}

const single = (config: Record<string, unknown>) => (worker: Agent) =>
  defineWorkflow({
    id: "wf",
    revision: "1",
    nodes: { build: agentNode({ agent: worker, input: (ctx) => String(ctx.workflowInput), ...config }) },
  });

describe("agentNode", () => {
  it("agent_node_child_session_has_parent_links", async () => {
    const h = await host({ definition: single({}) });
    const result = await h.run.result();
    assert.equal(result.outputs.build, "built");
    const page = await createSessionIndex(h.store).list({ workflowRunId: "run-1" });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.parentSessionId, h.session.id);
    assert.equal(page.items[0]!.agentId, "ui-engineer");
  });

  it("worktree_node_records_diff_as_agent_file", async () => {
    const workspace = fakeWorkspace();
    const h = await host({ workspace, definition: single({ worktree: { dispose: "dispose" } }) });
    const result = await h.run.result();
    const output = result.outputs.build as { output: string; worktree: { path: string; branch: string } };
    assert.equal(output.output, "built");
    assert.deepEqual([output.worktree.path, output.worktree.branch], ["/wt/one", "prism/one"]);
    assert.ok(workspace.calls[0]!.startsWith("create:"));
    assert.deepEqual(workspace.calls.slice(1), ["diff:/wt/one", "dispose"]);
    const files = h.observed.filter((e) => e.name === "agent.file");
    assert.equal(files.length, 1);
    assert.equal((files[0]!.data as { source: string }).source, "diff");
  });

  it("failed_child_run_fails_node", async () => {
    const workspace = fakeWorkspace();
    const refusing: ModelProvider = {
      id: "refusing",
      async *generate() {
        throw Object.assign(new Error("profile_busy: profile at its cap"), { code: "profile_busy" });
      },
    };
    const worker = await createAgent({
      id: "refused",
      model: { provider: "refusing", model: "m" },
      packages: [providerPackage("refusing-provider", [refusing])],
    });
    // `profilePacing: false`: the busy profile fails the node instead of pacing it.
    const h = await host({ worker, workspace, definition: single({ worktree: true, profilePacing: false }) });
    await assert.rejects(
      () => h.run.result(),
      (error: unknown) => error instanceof WorkflowRuntimeError && error.message.includes("child run failed"),
    );
  });

  it("worktree_without_workspace_service_fails_closed", async () => {
    const h = await host({ definition: single({ worktree: true }) });
    await assert.rejects(
      () => h.run.result(),
      (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "missing_service" && error.message.includes("workspace"),
    );
  });

  it("child_suspension_suspends_workflow", async () => {
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) {
          yield { type: "tool_call" as const, call: toolCallContent("c1", "write", {}) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("ok");
        yield providerDone();
      },
    };
    const worker = await createAgent({
      id: "gated",
      model: { provider: "mock", model: "m" },
      hooks: askEveryTool(),
      packages: [providerPackage("gated-provider", [provider])],
      tools: {
        add: [
          {
            name: "write",
            parameters: {},
            execute: (_a: unknown, c: { toolCallId: string }) => ({ toolCallId: c.toolCallId, name: "write", value: "done" }),
          },
        ],
      },
    });
    const h = await host({ worker, definition: single({}) });
    const result = await h.run.result();
    assert.equal(result.status, "suspended");
    assert.equal(result.suspension?.nodeId, "build");
    assert.equal(result.suspension?.reason, "child_session_suspended");
    assert.ok((result.suspension?.data as { childSessionId?: string } | undefined)?.childSessionId);
  });

  it("a_resumed_child_returns_no_raw_vendor_data_and_no_earlier_answer", async () => {
    for (const refuses of [false, true]) {
      let turn = 0;
      const provider: ModelProvider = {
        id: "mock",
        async *generate() {
          turn += 1;
          if (turn === 1) {
            yield providerTextDelta("Let me check.");
            yield { type: "tool_call" as const, call: toolCallContent("c1", "write", {}) };
            yield providerDone();
          } else if (refuses) yield providerDone(undefined, "refusal");
          else {
            const block = {
              type: "server_tool",
              id: "s1",
              name: "web_search",
              status: "completed",
              result: ["shown"],
              wire: { index: "ENC==" },
            };
            yield { type: "content_delta", content: block } as ProviderEvent;
            yield providerTextDelta("done");
            yield providerDone();
          }
        },
      };
      const worker = await createAgent({
        slots: { store: createMemorySessionStore() },
        model: { provider: "mock", model: "m" },
        packages: [providerPackage("resume-provider", [provider])],
        hooks: askEveryTool(),
        tools: { add: [{ name: "write", parameters: {}, execute: (_a, c) => ({ toolCallId: c.toolCallId, name: "write", value: "ok" }) }] },
      });
      const session = await worker.session();
      const outcomes: { approvalId: string; outcome: "allow_once" }[] = [];
      for await (const event of session.stream("go")) {
        if (event.type !== "run.suspended") continue;
        for (const { approvalId } of event.interruption.pendingDecisions ?? []) outcomes.push({ approvalId, outcome: "allow_once" });
      }
      assert.equal(outcomes.length, 1);
      const result = await resumeChild(session, { resume: { input: outcomes } } as never, {});
      assert.equal(result.text, refuses ? "" : "done");
      assert.equal(JSON.stringify(result.content).includes("shown"), !refuses);
      assert.ok(!JSON.stringify(result).includes("ENC=="));
      await worker.dispose();
    }
  });

  it("agent_node_closes_opened_session", async () => {
    const store = createMemorySessionStore();
    const checkpoints = createMemoryWorkflowCheckpoints();
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) {
          yield providerTextDelta("ok");
          yield providerDone();
          return;
        }
        if (turn === 2) {
          yield { type: "tool_call" as const, call: toolCallContent("c1", "write", {}) };
          yield providerDone();
          return;
        }
        yield providerTextDelta("resumed-ok");
        yield providerDone();
      },
    };
    const worker = await createAgent({
      id: "closing-worker",
      slots: { store },
      model: { provider: "mock", model: "m" },
      hooks: askEveryTool(),
      packages: [providerPackage("closing-provider", [provider])],
      tools: {
        add: [
          {
            name: "write",
            parameters: {},
            execute: (_a: unknown, c: { toolCallId: string }) => ({ toolCallId: c.toolCallId, name: "write", value: "done" }),
          },
        ],
      },
    });
    try {
      const wf = defineWorkflow({
        id: "close-wf",
        revision: "1",
        nodes: { build: agentNode({ agent: worker, input: () => "go" }) },
      });
      // 1. Normal completion closes the child session.
      const ok = await runWorkflow(wf, null, { checkpoints, runId: "close-ok" });
      assert.equal(ok.status, "succeeded");
      assert.equal(worker.inspect().sessions.open, 0, "opened child session must be closed after success");

      // 2. Suspension also closes the child session; resume reopens by id and closes again.
      const channel = createWorkflowTransitionChannel({ workflowId: "close-wf", runId: "close-suspend" });
      let pending: { approvalId: string }[] = [];
      const watching = (async () => {
        for await (const event of channel.stream()) {
          if (event.type === "run.suspended") pending = [...(event.interruption.pendingDecisions ?? [])];
        }
      })();
      const suspended = await runWorkflow(wf, null, { checkpoints, runId: "close-suspend", transitions: channel });
      await watching;
      assert.equal(suspended.status, "suspended");
      assert.equal(pending.length, 1);
      assert.equal(worker.inspect().sessions.open, 0, "opened child session must be closed after suspend");

      const resumed = await resumeWorkflow(wf, "close-suspend", {
        checkpoints,
        leases: createMemoryLeaseStore(),
        resume: {
          decision: "approve",
          expectedVersion: suspended.version,
          input: pending.map((item) => ({ approvalId: item.approvalId, outcome: "allow_once" })),
        },
      });
      assert.equal(resumed.status, "succeeded");
      assert.equal(resumed.outputs.build, "resumed-ok");
      assert.equal(worker.inspect().sessions.open, 0, "reopened child session must be closed after resume");

      // 3. Failure also closes the opened child session.
      const failingProvider: ModelProvider = {
        id: "fail",
        async *generate() {
          throw new Error("boom");
        },
      };
      const failingWorker = await createAgent({
        id: "failing-worker",
        model: { provider: "fail", model: "m" },
        packages: [providerPackage("failing-provider", [failingProvider])],
      });
      try {
        const failWf = defineWorkflow({
          id: "fail-close-wf",
          revision: "1",
          nodes: { build: agentNode({ agent: failingWorker, input: () => "go" }) },
        });
        await assert.rejects(() => runWorkflow(failWf, null), WorkflowRuntimeError);
        assert.equal(failingWorker.inspect().sessions.open, 0, "opened child session must be closed after failure");
      } finally {
        await failingWorker.dispose();
      }
    } finally {
      await worker.dispose();
    }
  });

  it("agent_node_does_not_close_supplied_session", async () => {
    const worker = await createAgent({
      id: "supplied-worker",
      model: { provider: "mock", model: "m" },
      packages: [
        mockProvider([
          [providerTextDelta("first"), providerDone()],
          [providerTextDelta("second"), providerDone()],
        ]),
      ],
    });
    try {
      const supplied = await worker.session();
      const wf = defineWorkflow({
        id: "supplied-wf",
        revision: "1",
        nodes: { build: agentNode({ agent: worker, session: () => supplied, input: () => "go" }) },
      });
      const result = await runWorkflow(wf, null);
      assert.equal(result.status, "succeeded");
      assert.equal(result.outputs.build, "first");
      assert.equal(worker.inspect().sessions.open, 1, "supplied session must stay open");
      const after = await supplied.run("follow-up");
      assert.equal(after.status, "completed");
      assert.equal(after.text, "second");
      await supplied.close();
      assert.equal(worker.inspect().sessions.open, 0);
    } finally {
      await worker.dispose();
    }
  });

  it("workflows_source_names_no_vendor", () => {
    const vendors = /\b(claude|codex|gemini|anthropic|openai|copilot)\b/i;
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (name === "__tests__") return [];
        return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
      });
    for (const file of walk(join(import.meta.dirname!, ".."))) {
      assert.ok(!vendors.test(readFileSync(file, "utf8")), `${file} names a vendor`);
    }
  });
});
