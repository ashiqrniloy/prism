import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { type Agent, createAgent, type Session } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { serveAcp } from "../index.js";

/** Counts the handles `agent.session()` hands out that are not closed yet (plan 247 Task 3, HP-01). */
function countHandles(agent: Agent): () => number {
  let open = 0;
  const session = agent.session.bind(agent);
  (agent as { session: Agent["session"] }).session = async (options) => {
    const handle = await session(options);
    open += 1;
    const close = handle.close.bind(handle);
    let closed = false;
    (handle as { close: Session["close"] }).close = async () => {
      if (!closed) {
        closed = true;
        open -= 1;
      }
      await close();
    };
    return handle;
  };
  return () => open;
}

/** A client/agent pair whose client side can hang up (`endInput` ends what the agent reads). */
function connect(agent: Agent) {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  let endInput!: () => void;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      endInput = () => {
        ended = true;
        controller.close();
      };
      void (async () => {
        const reader = clientToAgent.readable.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done || ended) break;
          controller.enqueue(next.value);
        }
      })();
    },
  });
  const server = serveAcp(agent, { stream: ndJsonStream(agentToClient.writable, input) });
  const client = new ClientSideConnection(
    () => ({
      sessionUpdate: async () => undefined,
      requestPermission: async () => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } }),
    }),
    ndJsonStream(clientToAgent.writable, agentToClient.readable),
  );
  return { client, server, endInput };
}

async function storedAgent(): Promise<{ agent: Agent; id: string }> {
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [mockProvider([[providerTextDelta("hello"), providerDone()]])],
  });
  const seed = await agent.session();
  await seed.run("hi");
  await seed.close();
  return { agent, id: seed.id };
}

describe("serveAcp session lifetime", () => {
  it("acp_reload_closes_the_replaced_handle", async () => {
    const { agent, id } = await storedAgent();
    const open = countHandles(agent);
    const { client, server } = connect(agent);
    await client.initialize({ protocolVersion: PROTOCOL_VERSION });
    for (let load = 0; load < 3; load += 1) await client.loadSession({ sessionId: id, cwd: "/tmp", mcpServers: [] });
    assert.equal(open(), 1, "a reload of an open id keeps one handle");
    await server.close();
    assert.equal(open(), 0, "close() closes every handle");
    await agent.dispose();
  });

  it("acp_connection_end_closes_sessions", async () => {
    const { agent, id } = await storedAgent();
    const open = countHandles(agent);
    const { client, server, endInput } = connect(agent);
    await client.initialize({ protocolVersion: PROTOCOL_VERSION });
    await client.newSession({ cwd: "/tmp", mcpServers: [] });
    await client.loadSession({ sessionId: id, cwd: "/tmp", mcpServers: [] });
    assert.equal(open(), 2);
    endInput();
    await server.closed.catch(() => undefined);
    for (let wait = 0; wait < 50 && open() > 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(open(), 0, "the peer hanging up closes the connection's handles");
    await agent.dispose();
  });
});
