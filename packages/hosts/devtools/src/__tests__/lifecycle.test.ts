import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle, type HostLifecycle } from "@arnilo/prism-hosts/kit";
import { serveDevtools } from "../index.js";

async function idleAgent(): Promise<Agent> {
  return await createAgent({
    id: "devtools-lifecycle",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("test-provider", [{ id: "mock", async *generate() {} }])],
  });
}

describe("devtools host lifecycle", () => {
  it("health_and_readiness_are_served_with_a_lifecycle_and_refused_while_draining", async () => {
    const agent = await idleAgent();
    const lifecycle = createHostLifecycle({ ready: async () => ({ ok: false, detail: "warming" }) });
    const devtools = serveDevtools(agent, { port: 0, lifecycle });
    try {
      const health = await fetch(`${devtools.url}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok" });
      const ready = await fetch(`${devtools.url}/readyz`);
      assert.equal(ready.status, 503);
      assert.equal(((await ready.json()) as { detail: string }).detail, "warming");
      await lifecycle.drain();
      const refused = await fetch(`${devtools.url}/api/inspect`);
      assert.equal(refused.status, 503);
      assert.equal(refused.headers.get("retry-after"), "5");
      assert.equal((await fetch(`${devtools.url}/healthz`)).status, 200);
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });

  it("close_with_lifecycle_drains_before_closing_connections", async () => {
    const agent = await idleAgent();
    const real = createHostLifecycle();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const lifecycle: HostLifecycle = {
      track: (work, abort) => real.track(work, abort),
      admit: () => real.admit(),
      get draining() {
        return real.draining;
      },
      drain: async () => {
        calls.push("drain");
        await gate;
        return real.drain();
      },
      respond: (request) => real.respond(request),
    };
    const devtools = serveDevtools(agent, { port: 0, lifecycle });
    const closing = devtools.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls, ["drain"]);
    const live = await fetch(`${devtools.url}/api/sessions`);
    assert.equal(live.status, 200, "the listener closes only after drain resolves");
    release();
    await closing;
    await assert.rejects(fetch(`${devtools.url}/api/sessions`));
    await agent.dispose();
  });

  it("host_without_lifecycle_behaves_as_before", async () => {
    const agent = await idleAgent();
    const devtools = serveDevtools(agent, { port: 0 });
    try {
      assert.equal((await fetch(`${devtools.url}/healthz`)).status, 404);
      assert.equal((await fetch(`${devtools.url}/api/inspect`)).status, 200);
    } finally {
      await devtools.close();
      await agent.dispose();
    }
  });
});
