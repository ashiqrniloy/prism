import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import {
  agentNode,
  createMemoryLeaseStore,
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  functionNode,
  LEASE_CONFLICT_CODE,
  resumeWorkflow,
  runWorkflow,
  WorkflowCheckpointError,
  WorkflowRuntimeError,
} from "../index.js";
import { childWorkflow, countsFile, dagWorkflow, gatedWorker, openPersistence, RUN_ID } from "./fixtures/kill-fixture.js";

const worker = new URL("./fixtures/kill-worker.ts", import.meta.url).pathname;

/** Starts the worker, waits for READY, then SIGKILLs it: no cleanup, no release, no final checkpoint. */
async function killWorker(dir: string, scenario: "dag" | "child"): Promise<string> {
  const child = spawn(process.execPath, [worker], {
    env: { ...process.env, PRISM_KILL_WORKER: JSON.stringify({ dir, scenario }) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let seen = "";
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += String(chunk)));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker never became ready: ${seen}${errors}`)), 20_000);
    child.stdout.on("data", (chunk) => {
      seen += String(chunk);
      if (seen.includes("READY") && seen.endsWith("\n")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => reject(new Error(`worker exited early: ${seen}${errors}`)));
  });
  child.kill("SIGKILL");
  await exited;
  return seen;
}

const counts = (dir: string): string[] => (existsSync(countsFile(dir)) ? readFileSync(countsFile(dir), "utf8").trim().split("\n") : []);
const withDir = async (run: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), "prism-kill-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
const reopen = openPersistence;

describe("durable resume after a process kill", () => {
  it("kill_and_resume_skips_completed_nodes", async () => {
    await withDir(async (dir) => {
      await killWorker(dir, "dag");
      assert.deepEqual(counts(dir), ["a", "b"]);
      const { persistence, checkpoints, leases } = await reopen(dir);
      try {
        const result = await resumeWorkflow(dagWorkflow({ dir, hang: false }), RUN_ID, { checkpoints, leases });
        assert.equal(result.status, "succeeded");
        assert.deepEqual(result.outputs, { a: "a-out", b: "b-out", c: "c-out" });
        // a ran once; b was interrupted so it reran (default policy); c ran once.
        assert.deepEqual(counts(dir), ["a", "b", "b", "c"]);
      } finally {
        persistence.close();
      }
    });
  });

  it("kill_and_resume_resumes_suspended_child", async () => {
    await withDir(async (dir) => {
      const ready = JSON.parse((await killWorker(dir, "child")).split("READY ")[1]!) as {
        status: string;
        version: number;
        approvals: string[];
      };
      assert.equal(ready.status, "suspended");
      assert.equal(ready.approvals.length, 1);
      const { persistence, checkpoints, leases } = await reopen(dir);
      const agent = await gatedWorker({ dir, store: persistence, turnsSeen: 1 });
      try {
        const result = await resumeWorkflow(childWorkflow(agent), RUN_ID, {
          checkpoints,
          leases,
          resume: {
            decision: "approve",
            expectedVersion: ready.version,
            input: ready.approvals.map((approvalId) => ({ approvalId, outcome: "allow_once" })),
          },
        });
        assert.equal(result.status, "succeeded");
        assert.equal(result.outputs.build, "child-done");
        // The same child session continued: its tool ran once, after the approval.
        assert.deepEqual(counts(dir), ["tool"]);
      } finally {
        await agent.dispose();
        persistence.close();
      }
    });
  });

  it("resume_claim_is_exclusive", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const leases = createMemoryLeaseStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const pausing = defineWorkflow({
      id: "kill-dag",
      revision: "1",
      nodes: {
        a: functionNode({ execute: () => "a" }),
        b: functionNode({
          execute: async () => {
            await gate;
            return "b";
          },
        }),
        c: functionNode({ execute: () => "c" }),
      },
      edges: [
        ["a", "b"],
        ["b", "c"],
      ],
    });
    // A killed run: a checkpoint with b running.
    const controller = new AbortController();
    void runWorkflow(pausing, null, { checkpoints, runId: RUN_ID, signal: controller.signal }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const claim = await leases.tryAcquireLease({ namespace: "workflow-run", key: `kill-dag/${RUN_ID}`, ownerId: "other", ttlMs: 60_000 });
    assert.ok(claim);
    await assert.rejects(
      () => resumeWorkflow(pausing, RUN_ID, { checkpoints, leases }),
      (error: unknown) => (error as { code?: string }).code === LEASE_CONFLICT_CODE,
    );
  });

  it("resume_revision_mismatch_fails_closed", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const make = (revision: string) => defineWorkflow({ id: "rev", revision, nodes: { a: functionNode({ execute: () => "a" }) } });
    await runWorkflow(make("1"), null, { checkpoints, runId: RUN_ID });
    await assert.rejects(
      () => resumeWorkflow(make("2"), RUN_ID, { checkpoints, leases: createMemoryLeaseStore() }),
      (error: unknown) => error instanceof WorkflowCheckpointError && /definition hash mismatch/.test(error.message),
    );
  });

  it("not_idempotent_node_fails_on_resume", async () => {
    await withDir(async (dir) => {
      await killWorker(dir, "dag");
      const { persistence, checkpoints, leases } = await reopen(dir);
      try {
        const failing = dagWorkflow({ dir, hang: false, bIdempotent: "fail" });
        await assert.rejects(
          () => resumeWorkflow(failing, RUN_ID, { checkpoints, leases }),
          (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "not_idempotent",
        );
        // Fail closed and stay failed: b did not run again, and a second resume refuses too.
        assert.deepEqual(counts(dir), ["a", "b"]);
        await assert.rejects(
          () => resumeWorkflow(failing, RUN_ID, { checkpoints, leases }),
          (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "not_idempotent",
        );
        assert.deepEqual(counts(dir), ["a", "b"]);
      } finally {
        persistence.close();
      }
    });
  });

  it("foreign_tenant_cannot_resume", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    const wf = defineWorkflow({ id: "tenant", revision: "1", nodes: { a: functionNode({ execute: () => "a" }) } });
    await runWorkflow(wf, null, { checkpoints, runId: RUN_ID, ownership: { tenantId: "t1" } });
    await assert.rejects(() =>
      resumeWorkflow(wf, RUN_ID, { checkpoints, leases: createMemoryLeaseStore(), ownership: { tenantId: "t2" } }),
    );
  });

  it("worktree_rebound_after_kill", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let created = 0;
    const rebinds: unknown[] = [];
    const handle = { path: "/wt/one", branch: "prism/one", async dispose() {} };
    const workspace = {
      worktree: {
        async create() {
          created += 1;
          return handle;
        },
        bound: () => undefined,
        async rebind(request: unknown) {
          rebinds.push(request);
          return handle;
        },
      },
      async diff() {
        return { changes: [], truncated: false };
      },
    };
    const agent = await createAgent({
      id: "wt",
      model: { provider: "mock", model: "m" },
      packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    });
    const wf = defineWorkflow({ id: "wt", revision: "1", nodes: { build: agentNode({ agent, worktree: true, input: () => "go" }) } });
    const session = await agent.session({ parent: { agentId: agent.id, workflowRunId: RUN_ID } });
    const prism = { services: { consume: (name: string) => (name === "workspace" ? workspace : undefined) } } as never;
    await checkpoints.save({
      workflowId: wf.id,
      runId: RUN_ID,
      version: 1,
      value: await interruptedValue(wf, session.id),
    });
    await resumeWorkflow(wf, RUN_ID, { checkpoints, leases: createMemoryLeaseStore(), prism });
    assert.equal(created, 0, "never creates a fresh worktree");
    assert.deepEqual(rebinds, [{ path: "/wt/one", sessionId: session.id, branch: "prism/one" }]);
    await agent.dispose();
  });

  it("worktree_lost_fails_closed", async () => {
    const checkpoints = createMemoryWorkflowCheckpoints();
    let created = 0;
    const workspace = {
      worktree: {
        async create() {
          created += 1;
          return { path: "/wt/one", branch: "prism/one", async dispose() {} };
        },
        // A fresh process holds no binding.
        bound: () => undefined,
      },
      async diff() {
        return { changes: [], truncated: false };
      },
    };
    const agent = await createAgent({
      id: "wt",
      model: { provider: "mock", model: "m" },
      packages: [mockProvider([])],
    });
    const wf = defineWorkflow({ id: "wt", revision: "1", nodes: { build: agentNode({ agent, worktree: true, input: () => "go" }) } });
    // The killed run: the node is running with its session and worktree recorded.
    const session = await agent.session({ parent: { agentId: agent.id, workflowRunId: RUN_ID } });
    const prism = { services: { consume: (name: string) => (name === "workspace" ? workspace : undefined) } } as never;
    await checkpoints.save({
      workflowId: "wt",
      runId: RUN_ID,
      version: 1,
      value: await interruptedValue(wf, session.id),
    });
    await assert.rejects(
      () => resumeWorkflow(wf, RUN_ID, { checkpoints, leases: createMemoryLeaseStore(), prism }),
      (error: unknown) => error instanceof WorkflowRuntimeError && error.code === "worktree_lost",
    );
    assert.equal(created, 0, "never creates a fresh worktree or runs in the main tree");
    await agent.dispose();
  });

  it("interrupted_agent_node_continues_not_resends", async () => {
    const store = createMemorySessionStore();
    const checkpoints = createMemoryWorkflowCheckpoints();
    let reached!: () => void;
    const inFlight = new Promise<void>((resolve) => (reached = resolve));
    const seenA: unknown[] = [];
    const providerA: ModelProvider = {
      id: "mock",
      async *generate(request) {
        seenA.push(request.messages.filter((m) => m.role === "user"));
        reached();
        await new Promise<void>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        yield providerDone();
      },
    };
    const agentA = await createAgent({
      id: "worker",
      slots: { store },
      model: { provider: "mock", model: "m" },
      packages: [providerPackage("p-a", [providerA])],
    });
    const wfA = defineWorkflow({
      id: "continue-wf",
      revision: "1",
      nodes: { build: agentNode({ agent: agentA, input: () => "build the feature" }) },
    });
    const controllerA = new AbortController();
    const runA = runWorkflow(wfA, null, { checkpoints, runId: "run-continue", signal: controllerA.signal });
    await inFlight;

    // Process B resumes from the same stores: the child session owes a turn, so it continues without re-sending input.
    const seenB: Array<readonly { role: string }[]> = [];
    const providerB: ModelProvider = {
      id: "mock",
      async *generate(request) {
        seenB.push(request.messages);
        yield providerTextDelta("continued-ok");
        yield providerDone();
      },
    };
    const agentB = await createAgent({
      id: "worker",
      slots: { store },
      model: { provider: "mock", model: "m" },
      packages: [providerPackage("p-b", [providerB])],
    });
    const wfB = defineWorkflow({
      id: "continue-wf",
      revision: "1",
      nodes: { build: agentNode({ agent: agentB, input: () => "build the feature" }) },
    });
    try {
      const result = await resumeWorkflow(wfB, "run-continue", { checkpoints, leases: createMemoryLeaseStore() });
      assert.equal(result.status, "succeeded");
      assert.equal(result.outputs.build, "continued-ok");
      assert.equal(seenA.length, 1);
      assert.equal(seenB.length, 1);
      const userMessagesB = seenB[0]!.filter((m) => m.role === "user");
      assert.equal(userMessagesB.length, 1, "provider must see the input once across kill and resume");
      assert.equal(agentB.inspect().sessions.open, 0);
    } finally {
      controllerA.abort();
      await runA.catch(() => undefined);
      await agentA.dispose();
      await agentB.dispose();
    }

    // Completed-before-checkpoint: leaf moved and nothing to continue → read from branch without calling provider again.
    const store2 = createMemorySessionStore();
    const checkpoints2 = createMemoryWorkflowCheckpoints();
    let calls2 = 0;
    const provider2: ModelProvider = {
      id: "mock",
      async *generate() {
        calls2 += 1;
        yield providerTextDelta("already-done");
        yield providerDone();
      },
    };
    const agent2 = await createAgent({
      id: "worker-2",
      slots: { store: store2 },
      model: { provider: "mock", model: "m" },
      packages: [providerPackage("p-2", [provider2])],
    });
    try {
      const wf2 = defineWorkflow({
        id: "completed-before-cp",
        revision: "1",
        nodes: { build: agentNode({ agent: agent2, input: () => "once" }) },
      });
      const session2 = await agent2.session({ parent: { agentId: agent2.id, workflowRunId: "run-done" } });
      const initialLeaf = session2.leafId;
      await session2.run("once");
      await session2.close();
      assert.equal(calls2, 1);
      const { hashWorkflowDefinition } = await import("../util.js");
      const now = new Date().toISOString();
      await checkpoints2.save({
        workflowId: wf2.id,
        runId: "run-done",
        version: 1,
        value: {
          schemaVersion: 1,
          workflowId: wf2.id,
          runId: "run-done",
          definitionHash: hashWorkflowDefinition(wf2),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: { build: { nodeId: "build", status: "running", sessionId: session2.id, leafId: initialLeaf } },
          workflowInput: null,
          createdAt: now,
          updatedAt: now,
          redacted: false,
        },
      });
      const resumed2 = await resumeWorkflow(wf2, "run-done", { checkpoints: checkpoints2, leases: createMemoryLeaseStore() });
      assert.equal(resumed2.status, "succeeded");
      assert.equal(resumed2.outputs.build, "already-done");
      assert.equal(calls2, 1, "completed branch must not re-run the input");
      assert.equal(agent2.inspect().sessions.open, 0);
    } finally {
      await agent2.dispose();
    }

    // Unchanged leaf (died right after opened checkpoint, before session.run): runs input once.
    const store3 = createMemorySessionStore();
    const checkpoints3 = createMemoryWorkflowCheckpoints();
    let calls3 = 0;
    const provider3: ModelProvider = {
      id: "mock",
      async *generate() {
        calls3 += 1;
        yield providerTextDelta("fresh-run");
        yield providerDone();
      },
    };
    const agent3 = await createAgent({
      id: "worker-3",
      slots: { store: store3 },
      model: { provider: "mock", model: "m" },
      packages: [providerPackage("p-3", [provider3])],
    });
    try {
      const wf3 = defineWorkflow({
        id: "unchanged-leaf",
        revision: "1",
        nodes: { build: agentNode({ agent: agent3, input: () => "go" }) },
      });
      const session3 = await agent3.session({ parent: { agentId: agent3.id, workflowRunId: "run-fresh" } });
      const initialLeaf = session3.leafId;
      await session3.close();
      const { hashWorkflowDefinition } = await import("../util.js");
      const now = new Date().toISOString();
      await checkpoints3.save({
        workflowId: wf3.id,
        runId: "run-fresh",
        version: 1,
        value: {
          schemaVersion: 1,
          workflowId: wf3.id,
          runId: "run-fresh",
          definitionHash: hashWorkflowDefinition(wf3),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: { build: { nodeId: "build", status: "running", sessionId: session3.id, leafId: initialLeaf } },
          workflowInput: null,
          createdAt: now,
          updatedAt: now,
          redacted: false,
        },
      });
      const resumed3 = await resumeWorkflow(wf3, "run-fresh", { checkpoints: checkpoints3, leases: createMemoryLeaseStore() });
      assert.equal(resumed3.status, "succeeded");
      assert.equal(resumed3.outputs.build, "fresh-run");
      assert.equal(calls3, 1);
      assert.equal(agent3.inspect().sessions.open, 0);
    } finally {
      await agent3.dispose();
    }

    // Suspended-before-checkpoint: child session has a pending suspension → workflow suspends cleanly without re-running.
    const store4 = createMemorySessionStore();
    const checkpoints4 = createMemoryWorkflowCheckpoints();
    let calls4 = 0;
    const provider4: ModelProvider = {
      id: "mock",
      async *generate() {
        calls4 += 1;
        yield { type: "tool_call" as const, call: toolCallContent("c1", "write", {}) };
        yield providerDone();
      },
    };
    const agent4 = await createAgent({
      id: "worker-4",
      slots: { store: store4 },
      model: { provider: "mock", model: "m" },
      hooks: askEveryTool(),
      packages: [providerPackage("p-4", [provider4])],
      tools: {
        add: [
          {
            name: "write",
            parameters: {},
            execute: (_a: unknown, c: { toolCallId: string }) => ({ toolCallId: c.toolCallId, name: "write", value: "ok" }),
          },
        ],
      },
    });
    try {
      const wf4 = defineWorkflow({
        id: "suspended-before-cp",
        revision: "1",
        nodes: { build: agentNode({ agent: agent4, input: () => "go" }) },
      });
      const session4 = await agent4.session({ parent: { agentId: agent4.id, workflowRunId: "run-susp" } });
      const initialLeaf = session4.leafId;
      const run4 = await session4.run("go");
      assert.equal(run4.status, "suspended");
      await session4.close();
      const { hashWorkflowDefinition } = await import("../util.js");
      const now = new Date().toISOString();
      await checkpoints4.save({
        workflowId: wf4.id,
        runId: "run-susp",
        version: 1,
        value: {
          schemaVersion: 1,
          workflowId: wf4.id,
          runId: "run-susp",
          definitionHash: hashWorkflowDefinition(wf4),
          status: "running",
          readyNodeIds: [],
          completedNodeIds: [],
          nodes: { build: { nodeId: "build", status: "running", sessionId: session4.id, leafId: initialLeaf } },
          workflowInput: null,
          createdAt: now,
          updatedAt: now,
          redacted: false,
        },
      });
      const resumed4 = await resumeWorkflow(wf4, "run-susp", { checkpoints: checkpoints4, leases: createMemoryLeaseStore() });
      assert.equal(resumed4.status, "suspended");
      assert.equal(resumed4.suspension?.reason, "child_session_suspended");
      assert.equal(calls4, 1);
      assert.equal(agent4.inspect().sessions.open, 0);
    } finally {
      await agent4.dispose();
    }
  });
});

async function interruptedValue(wf: ReturnType<typeof defineWorkflow>, sessionId: string) {
  const { hashWorkflowDefinition } = await import("../util.js");
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    workflowId: wf.id,
    runId: RUN_ID,
    definitionHash: hashWorkflowDefinition(wf),
    status: "running" as const,
    readyNodeIds: [],
    completedNodeIds: [],
    nodes: { build: { nodeId: "build", status: "running" as const, sessionId, worktree: { path: "/wt/one", branch: "prism/one" } } },
    workflowInput: null,
    createdAt: now,
    updatedAt: now,
    redacted: false,
  };
}
