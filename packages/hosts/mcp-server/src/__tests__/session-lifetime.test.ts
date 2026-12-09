import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta, type Session } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";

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
    const handle = serveMcp(agent, { http: {}, authorize: () => ({ allowed: true }) });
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
});
