import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { type Agent, createAgent, createMemorySessionStore } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { serveAcp } from "../index.js";

function connect(agent: Agent, lifecycle: ReturnType<typeof createHostLifecycle>) {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  const server = serveAcp(agent, { stream: ndJsonStream(agentToClient.writable, clientToAgent.readable), lifecycle });
  const client = new ClientSideConnection(
    () => ({
      sessionUpdate: async () => undefined,
      requestPermission: async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } }),
    }),
    ndJsonStream(clientToAgent.writable, agentToClient.readable),
  );
  return { server, client };
}

async function slowAgent(onStart: () => void) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    slots: { store: createMemorySessionStore() },
    packages: [
      providerPackage("slow-provider", [
        {
          id: "mock",
          async *generate(request) {
            onStart();
            await Promise.race([
              released,
              new Promise<void>((_, reject) => {
                request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("aborted")), { once: true });
              }),
            ]);
            yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
  });
  return { agent, release };
}

describe("ACP host lifecycle", () => {
  it("acp_prompt_refused_while_draining", async () => {
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 100 });
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [mockProvider([[providerTextDelta("hi"), providerDone()]])],
    });
    const { server, client } = connect(agent, lifecycle);
    await client.initialize({ protocolVersion: PROTOCOL_VERSION });
    const created = await client.newSession({ cwd: "/tmp", mcpServers: [] });
    assert.deepEqual(await lifecycle.drain(), { finished: 0, aborted: 0 });
    await assert.rejects(client.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] }), (error: unknown) => {
      assert.equal((error as { code?: number }).code, -32001);
      assert.match((error as Error).message, /busy/i);
      return true;
    });
    await server.close();
    await agent.dispose();
  });

  it("acp_drain_aborts_the_running_prompt", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
    const { agent, release } = await slowAgent(started);
    const { server, client } = connect(agent, lifecycle);
    await client.initialize({ protocolVersion: PROTOCOL_VERSION });
    const created = await client.newSession({ cwd: "/tmp", mcpServers: [] });
    const pending = client.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] });
    await running;
    const drained = lifecycle.drain();
    await assert.rejects(pending);
    assert.deepEqual(await drained, { finished: 0, aborted: 1 });
    release();
    await server.close();
    await agent.dispose();
  });
});
