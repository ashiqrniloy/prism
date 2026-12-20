import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta, type Session } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";

/** Signs approval request state over HTTP (`http.requestStateKey`). */
const STATE_KEY = new Uint8Array(32).fill(7);

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

/** Counts the handles `agent.session()` hands out, and those not closed yet (plan 247 Task 3, HP-01). */
function countHandles(agent: Agent): { open(): number; opened(): number } {
  let live = 0;
  let total = 0;
  const session = agent.session.bind(agent);
  (agent as { session: Agent["session"] }).session = async (options) => {
    const handle = await session(options);
    live += 1;
    total += 1;
    const close = handle.close.bind(handle);
    let closed = false;
    (handle as { close: Session["close"] }).close = async () => {
      if (!closed) {
        closed = true;
        live -= 1;
      }
      await close();
    };
    return handle;
  };
  return { open: () => live, opened: () => total };
}

async function textAgent(): Promise<Agent> {
  const agent = await createAgent({
    id: "mcp-lifetime-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [mockProvider([[providerTextDelta("hello"), providerDone()]])],
  });
  open.push({ close: () => agent.dispose() });
  return agent;
}

function handlerOf(handle: { handler?: (request: Request) => Promise<Response> }): (request: Request) => Promise<Response> {
  assert.ok(handle.handler, "{ http } exposes a web-standard handler");
  return handle.handler;
}

async function httpClient(handler: (request: Request) => Promise<Response>, headers: Record<string, string> = {}) {
  const client = new Client({ name: "lifetime-client", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    requestInit: { headers },
    fetch: (url, init) => handler(new Request(url, init)),
  });
  await client.connect(transport);
  open.push({ close: () => client.close() });
  return { client, transport };
}

describe("serveMcp session lifetime", () => {
  it("mcp_stateless_calls_leave_no_open_session", async () => {
    const agent = await textAgent();
    const handles = countHandles(agent);
    const handle = serveMcp(agent, { http: { requestStateKey: STATE_KEY }, authorize: () => ({ allowed: true }) });
    open.push(handle);
    const { client } = await httpClient(handlerOf(handle));
    for (let call = 0; call < 5; call += 1) {
      const result = await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
      assert.notEqual(result.isError, true);
      assert.equal(handles.open(), 0, `call ${call} left a handle open`);
    }
    assert.equal(handles.opened(), 5);
  });

  it("mcp_stateful_session_end_closes_its_handle", async () => {
    const agent = await textAgent();
    const handles = countHandles(agent);
    const ended: string[] = [];
    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        allowedOrigins: ["https://example.test"],
        sessionIdGenerator: () => "mcp-session-1",
        resolveIdentity: () => ({ id: "principal-1" }),
        onSessionEnd: (sessionId) => {
          ended.push(sessionId);
        },
      },
      authorize: () => ({ allowed: true }),
    });
    open.push(handle);
    const { client, transport } = await httpClient(handlerOf(handle));
    for (let call = 0; call < 2; call += 1) await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
    assert.equal(handles.opened(), 1, "a stateful MCP session keeps one handle across calls");
    assert.equal(handles.open(), 1);
    await transport.terminateSession();
    assert.deepEqual(ended, ["mcp-session-1"], "the host's own onSessionEnd still runs");
    assert.equal(handles.open(), 0, "ending the MCP session closes its handle");
  });

  it("mcp_concurrent_calls_on_one_session_share_one_handle", async () => {
    const agent = await textAgent();
    const handles = countHandles(agent);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveMcp(agent, { transport: serverTransport });
    const client = new Client({ name: "lifetime-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);
    open.push({ close: () => client.close() });
    await Promise.all([
      client.callTool({ name: "prompt", arguments: { prompt: "one" } }),
      client.callTool({ name: "prompt", arguments: { prompt: "two" } }),
    ]);
    assert.equal(handles.opened(), 1);
    await handle.close();
    assert.equal(handles.open(), 0, "close() closes every handle it holds");
  });

  /** A serveMcp stateful handler with numbered session ids; `ended` records each `onSessionEnd`. */
  async function statefulServer(http: { maxSessions?: number; idleSessionMs?: number } = {}) {
    const agent = await textAgent();
    const handles = countHandles(agent);
    const ended: string[] = [];
    let next = 0;
    const handle = serveMcp(agent, {
      http: {
        requestStateKey: STATE_KEY,
        ...http,
        allowedOrigins: ["https://example.test"],
        sessionIdGenerator: () => `mcp-${++next}`,
        resolveIdentity: () => ({ id: "principal-1" }),
        onSessionEnd: (sessionId) => {
          ended.push(sessionId);
        },
      },
      authorize: () => ({ allowed: true }),
    });
    open.push(handle);
    const handler = handlerOf(handle);
    /**
     * One client that initializes, calls the tool once, and exits without DELETE. Exiting drops its GET event
     * stream, which held the session (plan 262 Task 6: a stream holds its slot and session until it ends).
     */
    const abandon = async (): Promise<string> => {
      const { client, transport } = await httpClient(handler);
      await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
      const sessionId = transport.sessionId;
      assert.ok(sessionId);
      await client.close();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return sessionId;
    };
    const ping = (sessionId: string) =>
      handler(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
            "mcp-protocol-version": "2025-06-18",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
        }),
      );
    return { handles, ended, abandon, ping };
  }

  it("full_mcp_table_evicts_the_least_recently_used_idle_session (HP-09)", async () => {
    const { handles, ended, abandon, ping } = await statefulServer({ maxSessions: 32 });
    const ids: string[] = [];
    for (let client = 0; client < 32; client += 1) ids.push(await abandon());
    assert.equal(handles.open(), 32);
    // Today the 33rd initialize failed with ERR_PRISM_MCP_SESSION_LIMIT until restart.
    assert.equal((await ping(ids[0] as string)).status, 200, "mcp-1 is now the most recently used");
    const late = await abandon();
    assert.equal(late, "mcp-33");
    assert.deepEqual(ended, ["mcp-2"], "the least recently used idle session made room");
    assert.equal(handles.open(), 32);
  });

  it("evicted_mcp_session_id_gets_404_and_its_handle_is_closed", async () => {
    const { handles, ended, abandon, ping } = await statefulServer({ maxSessions: 1 });
    const first = await abandon();
    assert.equal(handles.open(), 1);
    await abandon();
    assert.deepEqual(ended, [first]);
    assert.equal(handles.open(), 1, "the evicted session's Prism handle is closed");
    assert.equal((await ping(first)).status, 404, "an evicted session id tells the client to initialize again");
  });

  it("abandoned_mcp_sessions_expire (HP-09)", async () => {
    const { handles, ended, abandon, ping } = await statefulServer({ idleSessionMs: 50 });
    const ids = [await abandon(), await abandon(), await abandon()];
    assert.equal(handles.open(), 3);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual([...ended].sort(), [...ids].sort());
    assert.equal(handles.open(), 0);
    for (const id of ids) assert.equal((await ping(id)).status, 404);
  });
});
