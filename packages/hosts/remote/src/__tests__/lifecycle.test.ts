import { describe, expect, test } from "bun:test";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { connectAgent, serveAgent } from "../index.js";
import { gatedAgent } from "./helpers.js";

function slowAgent(onStart: () => void, hold: Promise<void>): Promise<Agent> {
  return createAgent({
    id: "remote-lifecycle",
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

describe("remote network lifecycle", () => {
  test("network_health_and_readiness_bypass_auth_only_for_their_paths", async () => {
    const agent = await gatedAgent({ gate: false }).build();
    const lifecycle = createHostLifecycle({ ready: async () => ({ ok: false, detail: "warming" }) });
    const served = serveAgent(agent, { transport: { kind: "http", port: 0, lifecycle } });
    await served.ready;
    try {
      const health = await fetch(`${served.url}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: "ok" });
      const ready = await fetch(`${served.url}/readyz`);
      expect(ready.status).toBe(503);
      expect((await ready.json()).detail).toBe("warming");
      // Any other route still authenticates first when a lifecycle is attached.
      expect((await fetch(`${served.url}/rpc`, { method: "POST" })).status).toBe(401);
    } finally {
      await served.close();
      await agent.dispose();
    }
  });

  test("remote_close_with_lifecycle_drains_first", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const agent = await slowAgent(started, hold);
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000 });
    const served = serveAgent(agent, { transport: { kind: "http", port: 0, lifecycle } });
    await served.ready;
    const proxy = await connectAgent({ kind: "http", url: served.url ?? "", token: served.token ?? "" });
    try {
      const session = await proxy.session();
      const runPromise = session.run("go");
      await running;
      const closing = served.close();
      // The listener stays up while drain waits for the in-flight run; new work is refused with Retry-After.
      expect((await fetch(`${served.url}/healthz`)).status).toBe(200);
      const refused = await fetch(`${served.url}/rpc`, {
        method: "POST",
        headers: { authorization: `Bearer ${served.token}` },
        body: "{}",
      });
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("5");
      release();
      const result = await runPromise;
      expect(result.status).toBe("completed");
      await closing;
      expect(lifecycle.draining).toBe(true);
    } finally {
      await proxy.dispose().catch(() => undefined);
      await served.close();
      await agent.dispose();
    }
  });

  test("host_without_lifecycle_behaves_as_before", async () => {
    const agent = await gatedAgent({ gate: false }).build();
    const served = serveAgent(agent, { transport: { kind: "http", port: 0 } });
    await served.ready;
    try {
      const response = await fetch(`${served.url}/healthz`, { headers: { authorization: `Bearer ${served.token}` } });
      expect(response.status).toBe(404);
    } finally {
      await served.close();
      await agent.dispose();
    }
  });
});
