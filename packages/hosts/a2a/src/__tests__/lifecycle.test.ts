import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { type A2AAgentCard, type A2AAuthorization, serveA2A } from "../index.js";

const ENDPOINT = "https://agents.example.test/a2a";
const card: A2AAgentCard = {
  name: "Lifecycle",
  description: "Lifecycle test agent.",
  version: "1.0.0",
  supportedInterfaces: [{ url: ENDPOINT, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "run", name: "Run", description: "Runs.", tags: ["test"] }],
};
const alice: A2AAuthorization = { principal: { kind: "user", id: "alice" }, ownership: { userId: "alice" } };
const authorize = ({ request }: { request: Request }) => (request.headers.get("authorization") === "Bearer alice" ? alice : false);

let rpcSeq = 0;
function rpc(method: string, params: unknown, user?: string): Request {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "a2a-version": "1.0",
      ...(user ? { authorization: `Bearer ${user}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
  });
}

function message(text: string, configuration: Record<string, unknown> = {}) {
  return {
    message: { messageId: `m-${++rpcSeq}`, role: "ROLE_USER", parts: [{ text }] },
    configuration,
  };
}

function slowAgent(onStart: () => void, hold: Promise<void>): Promise<Agent> {
  return createAgent({
    id: "a2a-lifecycle",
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

async function taskIdOf(response: Response): Promise<string> {
  const payload = (await response.json()) as { result?: { task?: { id: string } }; error?: unknown };
  assert.equal(payload.error, undefined);
  const id = payload.result?.task?.id;
  assert.ok(id);
  return id;
}

describe("A2A host lifecycle", () => {
  it("health_and_readiness_are_served_before_routing_and_authorize", async () => {
    const agent = await slowAgent(() => {}, Promise.resolve());
    const lifecycle = createHostLifecycle({ ready: async () => ({ ok: false, detail: "warming" }) });
    const handle = serveA2A(agent, { card, authorize, lifecycle });
    const health = await handle(new Request("https://agents.example.test/healthz"));
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    const ready = await handle(new Request("https://agents.example.test/readyz"));
    assert.equal(ready.status, 503);
    assert.equal(((await ready.json()) as { detail: string }).detail, "warming");
    assert.equal((await handle(rpc("SendMessage", message("hi")))).status, 401);
    await handle.close();
  });

  it("drain_lets_in_flight_task_finish_and_refuses_new", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000 });
    const handle = serveA2A(await slowAgent(started, hold), { card, authorize, lifecycle });
    const startedTask = await handle(rpc("SendMessage", message("hi", { returnImmediately: true }), "alice"));
    const taskId = await taskIdOf(startedTask);
    await running;
    const draining = lifecycle.drain();
    const refused = await handle(rpc("SendMessage", message("again", { returnImmediately: true }), "alice"));
    assert.equal(refused.status, 503);
    const refusedBody = (await refused.json()) as { error?: { code: number } };
    assert.equal(refusedBody.error?.code, -32000);
    release();
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
    const fetched = (await (await handle(rpc("GetTask", { id: taskId }, "alice"))).json()) as {
      result?: { status?: { state: string } };
    };
    assert.equal(fetched.result?.status?.state, "TASK_STATE_COMPLETED");
    await handle.close();
  });

  it("drain_aborts_after_timeout_with_host_draining", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
    const handle = serveA2A(await slowAgent(started, new Promise<void>(() => {})), { card, authorize, lifecycle });
    const taskId = await taskIdOf(await handle(rpc("SendMessage", message("hi", { returnImmediately: true }), "alice")));
    await running;
    assert.deepEqual(await lifecycle.drain(), { finished: 0, aborted: 1 });
    const fetched = (await (await handle(rpc("GetTask", { id: taskId }, "alice"))).json()) as {
      result?: { status?: { state: string; message?: unknown } };
    };
    assert.equal(fetched.result?.status?.state, "TASK_STATE_FAILED");
    assert.match(JSON.stringify(fetched), /host draining/);
    await handle.close();
  });

  it("host_without_lifecycle_behaves_as_before", async () => {
    const handle = serveA2A(await slowAgent(() => {}, Promise.resolve()), { card, authorize });
    const health = await handle(new Request("https://agents.example.test/healthz"));
    assert.equal(health.status, 404);
    await handle.close();
  });
});
