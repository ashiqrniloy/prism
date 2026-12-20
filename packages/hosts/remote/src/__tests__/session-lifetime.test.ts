import { describe, expect, test } from "bun:test";
import type { Agent, Principal, Session } from "@arnilo/prism";
import { principalKeyOf } from "@arnilo/prism-hosts/kit";
import { createDispatcher, createMemoryTransportPair, RemoteError, serveAgent } from "../index.js";
import type { RemoteLimitOptions } from "../limits.js";
import { createServerState, serveConnection } from "../serve.js";
import { createSessionProxy } from "../session-proxy.js";
import { connectProxy, gatedAgent, sleep, until } from "./helpers.js";

/** Counts the handles `agent.session()` hands out that are not closed yet (plan 247 Task 4, HP-01). */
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

async function served(limits: RemoteLimitOptions = {}) {
  const agent = await gatedAgent({ gate: false }).build();
  const open = countHandles(agent);
  const state = createServerState(agent, { limits, endpointId: "ep-life" });
  const connect = async (principal?: Principal) => {
    const [serverSide, clientSide] = createMemoryTransportPair();
    serveConnection(state, serverSide, principal ? { principal } : {});
    const settled: string[] = [];
    const client = createDispatcher({
      transport: clientSide,
      role: "client",
      capabilities: {},
      notifications: { "run.settled": (params) => void settled.push((params as { runId: string }).runId) },
    });
    await client.initialize();
    return {
      settled,
      call: (method: string, params: Record<string, unknown> = {}) => client.request(method, params as never),
      disconnect: async () => {
        await client.close();
        await serverSide.close();
      },
    };
  };
  return { agent, open, state, connect };
}

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return error instanceof RemoteError ? error.code : String(error);
  }
};

describe("remote session lifetime (plan 247 Task 4)", () => {
  test("remote_repeat_open_closes_the_duplicate_handle", async () => {
    const { agent, open, connect } = await served({ idleSessionMs: 50 });
    const client = await connect();
    for (let i = 0; i < 50; i++) await client.call("sessions.open", { id: "s1", create: true });
    expect(open()).toBe(1);
    // Two concurrent first opens of one id both open; the loser closes its handle.
    const [a, b] = (await Promise.all([
      client.call("sessions.open", { id: "s2", create: true }),
      client.call("sessions.open", { id: "s2", create: true }),
    ])) as Array<{ sessionId: string }>;
    expect(a?.sessionId).toBe("s2");
    expect(b?.sessionId).toBe("s2");
    expect(open()).toBe(2);
    // A disconnect keeps the handles for a reconnecting client; the idle timer closes them.
    await client.disconnect();
    expect(open()).toBe(2);
    await until(() => open() === 0);
    await agent.dispose();
  });

  test("remote_idle_handle_is_closed_and_reopens_on_demand", async () => {
    const { agent, open, connect } = await served({ idleSessionMs: 40 });
    const client = await connect();
    await client.call("sessions.open", { id: "idle", create: true });
    await client.call("run", { sessionId: "idle", input: "go" });
    await until(() => client.settled.length === 1);
    expect(open()).toBe(1);
    await until(() => open() === 0);
    expect(await codeOf(client.call("run", { sessionId: "idle", input: "again" }))).toBe("session_not_found");
    await client.call("sessions.open", { id: "idle" });
    expect(open()).toBe(1);
    await client.call("run", { sessionId: "idle", input: "again" });
    await until(() => client.settled.length === 2);
    await client.disconnect();
    await agent.dispose();
  });

  test("remote_sessions_close_closes_own_handle_only", async () => {
    const { agent, open, connect } = await served();
    const alice = await connect({ kind: "user", id: "alice" });
    const bob = await connect({ kind: "user", id: "bob" });
    await alice.call("sessions.open", { id: "a1", create: true });
    expect(await codeOf(bob.call("sessions.close", { sessionId: "a1" }))).toBe("session_not_found");
    expect(open()).toBe(1);
    expect(await alice.call("sessions.close", { sessionId: "a1" })).toBeNull();
    expect(open()).toBe(0);
    expect(await codeOf(alice.call("run", { sessionId: "a1", input: "go" }))).toBe("session_not_found");
    await alice.disconnect();
    await bob.disconnect();
    await agent.dispose();
  });

  test("remote_lru_idle_handle_is_closed_at_the_principal_cap", async () => {
    const { agent, open, state, connect } = await served({ maxSessionsPerPrincipal: 2 });
    const client = await connect({ kind: "user", id: "carol" });
    await client.call("sessions.open", { id: "c1", create: true });
    await client.call("sessions.open", { id: "c2", create: true });
    await client.call("sessions.messages", { sessionId: "c1" }); // c1 is now the most recently used
    await client.call("sessions.open", { id: "c3", create: true });
    expect(open()).toBe(2);
    expect(await codeOf(client.call("sessions.messages", { sessionId: "c2" }))).toBe("session_not_found");
    // Every held handle running: no room, and the fresh handle is not kept.
    const carol = principalKeyOf({ kind: "user", id: "carol" });
    state.sessions.hold("c1", carol);
    state.sessions.hold("c3", carol);
    expect(await codeOf(client.call("sessions.open", { id: "c4", create: true }))).toBe("overloaded");
    expect(open()).toBe(2);
    state.sessions.release("c1");
    state.sessions.release("c3");
    await client.disconnect();
    await agent.dispose();
  });

  test("remote_server_close_closes_every_handle", async () => {
    const agent = await gatedAgent({ gate: false }).build();
    const open = countHandles(agent);
    const [serverSide, clientSide] = createMemoryTransportPair();
    const server = serveAgent(agent, { transport: serverSide });
    const client = createDispatcher({ transport: clientSide, role: "client", capabilities: {} });
    await client.initialize();
    for (const id of ["x", "y", "z"]) await client.request("sessions.open", { id, create: true } as never);
    expect(open()).toBe(3);
    await server.close();
    expect(open()).toBe(0);
    await agent.dispose();
  });

  test("remote_client_close_releases_the_server_handle", async () => {
    const agent = await gatedAgent({ gate: false }).build();
    const open = countHandles(agent);
    const { proxy, served: server } = await connectProxy(agent, undefined);
    const session = await proxy.session({ id: "p1", create: true });
    expect(open()).toBe(1);
    await session.close();
    expect(open()).toBe(0);
    await proxy.dispose();
    await server.close();
    await agent.dispose();
  });

  test("remote_client_close_ignores_method_not_found", async () => {
    const reply = { error: new RemoteError("method_not_found", "unknown method") as Error };
    const sent: string[] = [];
    const dispatcher = {
      request: async (method: string) => {
        sent.push(method);
        throw reply.error;
      },
    } as never;
    const source = { endpointId: "ep", agent: "a" } as never;
    const { session } = createSessionProxy({ dispatcher, source }, "old-server", undefined, undefined);
    await session.close();
    expect(sent).toEqual(["sessions.close"]);
    reply.error = new RemoteError("internal_error", "boom");
    expect(await codeOf(session.close())).toBe("internal_error");
    await sleep(0);
  });
});
