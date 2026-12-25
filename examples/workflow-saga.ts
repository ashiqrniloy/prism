import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { createAgent, type ModelProvider, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  agentNode,
  cancelWorkflow,
  createMemoryWorkflowCheckpoints,
  defineWorkflow,
  expireHumanSteps,
  type FanOutItemOutcome,
  fanOut,
  functionNode,
  humanGate,
  listPendingHumanSteps,
  runWorkflow,
  type WorkflowCheckpointAdapter,
  WorkflowRuntimeError,
} from "@arnilo/prism-extensions/workflows";

/**
 * Workflows that meet trouble: a fan-out with a failed item, a human step nobody answers, a cancel from another runtime, and undo steps.
 * `fanOut({ settle: "all" })` keeps the good items. The deadline of a `humanGate` routes the run to `escalate`. An
 * order undoes `charge` and then `reserve` when its last step fails, and also when a caller that has only the
 * store and the run id cancels it. Offline on the mock provider and memory checkpoints; no credential.
 * Run: bun examples/workflow-saga.ts
 */

const HOUR = 3_600_000;

/** Answers with the city it was asked about; "Atlantis" fails. */
const cityModel: ModelProvider = {
  id: "mock",
  async *generate(request) {
    const asked = JSON.stringify(request.messages);
    if (asked.includes("Atlantis")) throw new Error("no such city");
    yield providerTextDelta(asked.includes("Oslo") ? "Oslo: snow" : "Lima: sun");
    yield providerDone();
  },
};

async function fanOutKeepsGoodItems(checkpoints: WorkflowCheckpointAdapter) {
  const agent = await createAgent({
    id: "weather",
    model: { provider: "mock", model: "demo" },
    packages: [providerPackage("test-provider", [cityModel])],
  });
  const weather = defineWorkflow({
    id: "weather",
    revision: "1",
    nodes: {
      cities: fanOut({
        settle: "all",
        items: (ctx) => ctx.workflowInput as readonly string[],
        route: (city) => agentNode({ agent, input: () => `Weather in ${city}?` }),
      }),
    },
    edges: [],
  });
  const result = await runWorkflow(weather, ["Oslo", "Atlantis", "Lima"], { checkpoints });
  await agent.dispose();

  const items = result.outputs.cities as readonly FanOutItemOutcome<string>[];
  const settled = items.map((item) => (item.ok ? item.value : "failed"));
  assert.equal(result.status, "succeeded");
  assert.deepEqual(settled, ["Oslo: snow", "failed", "Lima: sun"]);
  return { status: result.status, settled };
}

async function unansweredHumanStep(checkpoints: WorkflowCheckpointAdapter) {
  const steps: string[] = [];
  const release = defineWorkflow({
    id: "release",
    revision: "1",
    nodes: {
      build: functionNode({ execute: () => "build 42" }),
      approve: humanGate({ request: { kind: "confirm", title: "Ship build 42?" }, timeoutMs: HOUR, onTimeout: { route: "escalate" } }),
      ship: functionNode({ execute: () => void steps.push("ship") }),
      escalate: functionNode({ execute: () => void steps.push("escalate") }),
    },
    edges: [
      ["build", "approve"],
      ["approve", "ship"],
      ["approve", "escalate"],
    ],
  });
  // No UI is there to ask, so the run suspends with a stored deadline.
  const suspended = await runWorkflow(release, undefined, { checkpoints });
  const { items: pending } = await listPendingHumanSteps({ checkpoints });
  // A host sweeps on a schedule. The first sweep is too early; `now` stands in for the hour in between.
  const early = await expireHumanSteps({ checkpoints, workflows: [release] });
  const late = await expireHumanSteps({ checkpoints, workflows: [release], now: () => Date.now() + 2 * HOUR });

  assert.equal(suspended.status, "suspended");
  assert.deepEqual(
    pending.map((step) => [step.runId, step.nodeId]),
    [[suspended.runId, "approve"]],
  );
  assert.equal(early.expired.length, 0);
  assert.deepEqual(
    late.expired.map((step) => [step.nodeId, step.status]),
    [["approve", "succeeded"]],
  );
  assert.deepEqual(steps, ["escalate"]);
  return { waitingFor: pending.map((step) => step.nodeId), afterDeadline: late.expired.map((step) => step.status), steps };
}

/** Reserve, charge, ship. The first two can be undone; `ship` is the step that goes wrong. */
function orderWorkflow(id: string, ship: (signal: AbortSignal | undefined) => Promise<string>) {
  const undone: string[] = [];
  const workflow = defineWorkflow({
    id,
    revision: "1",
    nodes: {
      reserve: functionNode({
        execute: () => "reservation-1",
        // Real code passes `ctx.iterationId` on as the idempotency key: an undo can repeat after a crash.
        compensate: (_ctx, output) => void undone.push(`release ${output}`),
      }),
      charge: functionNode({
        execute: () => "charge-1",
        compensate: (_ctx, output) => void undone.push(`refund ${output}`),
      }),
      ship: functionNode({ execute: (ctx) => ship(ctx.signal) }),
    },
    edges: [
      ["reserve", "charge"],
      ["charge", "ship"],
    ],
  });
  return { workflow, undone };
}

const NEWEST_FIRST = ["refund charge-1", "release reservation-1"];

async function failedOrder(checkpoints: WorkflowCheckpointAdapter) {
  const { workflow, undone } = orderWorkflow("failed-order", () => Promise.reject(new Error("carrier refused the parcel")));
  const error = await runWorkflow(workflow, undefined, { checkpoints }).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof WorkflowRuntimeError, "a failed run must reject");
  assert.deepEqual(error.compensation, { ran: ["charge", "reserve"], failed: [] });
  assert.deepEqual(undone, NEWEST_FIRST);
  return { error: error.message, undone };
}

/** Another runtime: it shares the store and knows the ids, and holds neither the run's promise nor its signal. */
const cancelElsewhere = (checkpoints: WorkflowCheckpointAdapter, runId: string) =>
  cancelWorkflow({ checkpoints, workflowId: "cancelled-order", runId });

async function cancelledOrder(checkpoints: WorkflowCheckpointAdapter) {
  const shipping = Promise.withResolvers<void>();
  const { workflow, undone } = orderWorkflow("cancelled-order", async (signal) => {
    shipping.resolve();
    // Longer than the cancel needs, short enough that a cancel that never came fails the example.
    await wait(20_000, undefined, { signal });
    return "shipped";
  });
  const runId = "order-7";
  // The run looks for a cancel request every half `leaseTtlMs`: 15 s by default, 25 ms here.
  const running = runWorkflow(workflow, undefined, { checkpoints, runId, leaseTtlMs: 50 });
  await shipping.promise;
  const request = await cancelElsewhere(checkpoints, runId);
  const result = await running;

  assert.deepEqual(request, { requested: true, status: "running" });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.compensation, { ran: ["charge", "reserve"], failed: [] });
  assert.deepEqual(undone, NEWEST_FIRST);
  return { status: result.status, undone };
}

export async function demo(): Promise<Record<string, unknown>> {
  const checkpoints = createMemoryWorkflowCheckpoints();
  return {
    fanOut: await fanOutKeepsGoodItems(checkpoints),
    humanStep: await unansweredHumanStep(checkpoints),
    failedOrder: await failedOrder(checkpoints),
    cancelledOrder: await cancelledOrder(checkpoints),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));
