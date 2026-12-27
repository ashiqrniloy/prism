import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, definePackage, type PackageAPI } from "@arnilo/prism";
import workflows, {
  CHECKPOINTS_SERVICE,
  createMemoryCheckpointStore,
  createWorkflowCheckpoints,
  defineWorkflow,
  functionNode,
  suspend,
  WORKFLOW_TARGETS_SERVICE,
  type WorkflowTargets,
} from "../index.js";

const signal = new AbortController().signal;
const unknownTarget = { code: "ERR_PRISM_WORKFLOW_TARGET" };

const echo = () =>
  defineWorkflow({
    id: "echo",
    revision: "1",
    nodes: {
      a: functionNode({
        execute: (ctx) => {
          if (ctx.workflowInput === "fail") throw new Error("no");
          return ctx.workflowInput === "ask" ? suspend({ reason: "review" }) : ctx.workflowInput;
        },
      }),
    },
  });

/** The registry as another package sees it, with a shared checkpoint store in the agent. */
async function registry() {
  const store = createMemoryCheckpointStore();
  let targets: WorkflowTargets | undefined;
  const agent = await createAgent({
    model: { provider: "openai-compatible", model: "test" },
    packages: [
      definePackage({
        name: "test-store",
        version: "1.0.0",
        requires: { api: 4 },
        setup: (prism: PackageAPI) => prism.services.provide(CHECKPOINTS_SERVICE, store),
      }),
      workflows,
      definePackage({
        name: "test-host",
        version: "1.0.0",
        requires: { api: 4 },
        setup(prism: PackageAPI) {
          targets = prism.services.require<WorkflowTargets>(WORKFLOW_TARGETS_SERVICE);
        },
      }),
    ],
  });
  assert.ok(targets);
  return { targets, agent, checkpoints: createWorkflowCheckpoints({ store }) };
}

describe("workflows.targets", () => {
  it("a_registered_workflow_starts_with_the_store_and_its_owner", async () => {
    const { targets, agent, checkpoints } = await registry();
    const ownership = { tenantId: "t1" };
    let built = 0;
    targets.registerWorkflow(
      "triage",
      () => {
        built += 1;
        return echo();
      },
      { ownership },
    );
    assert.equal(built, 0);
    assert.deepEqual(targets.get({ workflow: "triage" }), { ownership });
    assert.deepEqual(await targets.start({ workflow: "triage" }, { runId: "r1", input: { a: 1 }, signal }), { status: "succeeded" });
    const record = await checkpoints.load({ workflowId: "echo", runId: "r1", ownership });
    assert.deepEqual(record?.value.nodes.a?.output, { a: 1 });
    assert.deepEqual(await targets.start({ workflow: "triage" }, { runId: "r2", input: "ask", signal }), { status: "suspended" });
    assert.equal(built, 2);
    await agent.dispose();
  });

  it("a_failed_or_aborted_workflow_rejects", async () => {
    const { targets, agent } = await registry();
    targets.registerWorkflow("triage", echo());
    await assert.rejects(targets.start({ workflow: "triage" }, { runId: "r1", input: "fail", signal }), /no/);
    await assert.rejects(targets.start({ workflow: "triage" }, { runId: "r2", signal: AbortSignal.abort() }), {
      code: "ERR_PRISM_WORKFLOW_ABORTED",
    });
    await agent.dispose();
  });

  it("a_job_target_gets_the_call", async () => {
    const { targets, agent } = await registry();
    const calls: unknown[] = [];
    targets.registerJob("nightly", async (call) => {
      calls.push(call);
      return { status: "completed" };
    });
    assert.deepEqual(targets.get({ job: "nightly" }), {});
    const call = { runId: "j1", input: ["x"], signal };
    assert.deepEqual(await targets.start({ job: "nightly" }, call), { status: "completed" });
    assert.deepEqual(calls, [call]);
    await agent.dispose();
  });

  it("names_are_unique_per_kind_and_free_again_after_removal", async () => {
    const { targets, agent } = await registry();
    const remove = targets.registerWorkflow("triage", echo());
    targets.registerJob("triage", async () => ({ status: "completed" }));
    assert.throws(() => targets.registerWorkflow("triage", echo()), unknownTarget);
    remove();
    assert.equal(targets.get({ workflow: "triage" }), undefined);
    await assert.rejects(targets.start({ workflow: "triage" }, { runId: "r1", signal }), unknownTarget);
    targets.registerWorkflow("triage", echo());
    // A second call of the old removal must not take the new entry away.
    remove();
    assert.deepEqual(targets.get({ workflow: "triage" }), {});
    assert.throws(() => targets.registerJob("", async () => ({ status: "completed" })), unknownTarget);
    await agent.dispose();
  });
});
