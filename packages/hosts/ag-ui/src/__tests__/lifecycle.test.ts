import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { EventType } from "@ag-ui/core";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { createAgUiHandler } from "../index.js";

const authorization = { ownership: { userId: "lifecycle-user" } };

function body(threadId = "thread-1") {
  return JSON.stringify({
    threadId,
    runId: "run-1",
    state: {},
    messages: [{ id: "user-1", role: "user", content: "hello" }],
    tools: [],
    context: [],
    forwardedProps: {},
  });
}

function request(threadId = "thread-1", path = "/ag-ui") {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body(threadId),
  });
}

async function events(response: Response): Promise<Array<Record<string, unknown>>> {
  return (await response.text())
    .trim()
    .split("\n\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

function slowAgent(onStart: () => void, hold: Promise<void>): Promise<Agent> {
  return createAgent({
    id: "ag-ui-lifecycle",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("test-provider", [
        {
          id: "mock",
          async *generate(request) {
            onStart();
            yield providerTextDelta("working");
            await new Promise<void>((resolve, reject) => {
              const signal = request.signal;
              if (!signal) {
                void hold.then(resolve);
                return;
              }
              if (signal.aborted) reject(signal.reason);
              else {
                signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
                void hold.then(resolve);
              }
            });
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

describe("AG-UI host lifecycle", () => {
  it("drain_lets_in_flight_run_finish_and_refuses_new", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000, ready: async () => true });
    const handler = createAgUiHandler(await slowAgent(started, hold), { authorize: () => authorization, lifecycle });
    const firstResponse = await handler(request("thread-1"));
    assert.equal(firstResponse.status, 200);
    const first = events(firstResponse);
    await running;
    const draining = lifecycle.drain();
    const refused = await handler(request("thread-2"));
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "5");
    assert.equal((lifecycle.respond(new Request("https://example.test/healthz")) as Response).status, 200);
    const ready = await lifecycle.respond(new Request("https://example.test/readyz"));
    assert.equal(ready?.status, 503);
    assert.match(JSON.stringify(await ready?.json()), /draining/);
    release();
    const output = await first;
    assert.equal(output.at(-1)?.type, EventType.RUN_FINISHED);
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
    assert.equal((lifecycle.respond(new Request("https://example.test/healthz")) as Response).status, 200);
    await handler.close();
  });

  it("drain_aborts_after_timeout_with_host_draining", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
    const handler = createAgUiHandler(await slowAgent(started, new Promise<void>(() => {})), {
      authorize: () => authorization,
      lifecycle,
    });
    const response = await handler(request("thread-abort"));
    const received = events(response);
    await running;
    const result = await lifecycle.drain();
    const output = await received;
    assert.deepEqual(result, { finished: 0, aborted: 1 });
    const failure = output.find((event) => event.type === EventType.RUN_ERROR);
    assert.equal(failure?.code, "host_draining");
    await handler.close();
  });

  it("host_without_lifecycle_behaves_as_before", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const handler = createAgUiHandler(await slowAgent(started, hold), { authorize: () => authorization });
    const response = await handler(request("thread-plain"));
    assert.equal(response.status, 200);
    const received = events(response);
    await running;
    release();
    assert.equal((await received).at(-1)?.type, EventType.RUN_FINISHED);
    await handler.close();
  });
});
