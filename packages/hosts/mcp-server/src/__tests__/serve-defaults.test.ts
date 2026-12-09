import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, definePackage, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveMcp } from "../index.js";

// Plan 247 Task 8 (HP-S3): `serveMcp({ http })` is closed by default.

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

const allow = () => ({ allowed: true as const });

async function agentWithCommand(runs: string[] = []): Promise<Agent> {
  const commands = definePackage({
    name: "test-commands",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      for (const name of ["summarize", "admin.reset"]) {
        prism.commands.register({
          name,
          description: name,
          run: () => {
            runs.push(name);
            return "ok";
          },
        });
      }
    },
  });
  const agent = await createAgent({
    id: "mcp-defaults-agent",
    model: { provider: "mock", model: "mock" },
    slots: { store: createMemorySessionStore() },
    packages: [commands(), mockProvider([[providerTextDelta("agent ran"), providerDone()]])],
  });
  open.push({ close: () => agent.dispose() });
  return agent;
}

/** The probe's request: a JSON-RPC `tools/call` from a DNS-rebound page, no credentials. */
function rebindRequest(host: string): Request {
  return new Request(`http://${host}/mcp`, {
    method: "POST",
    headers: {
      host,
      origin: "http://evil.example",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "prompt", arguments: { prompt: "hi" } } }),
  });
}

function http(agent: Agent, options: Parameters<typeof serveMcp>[1]) {
  const handle = serveMcp(agent, options);
  open.push(handle);
  assert.ok(handle.handler);
  return handle.handler;
}

describe("serveMcp defaults", () => {
  it("http_without_authorize_fails_construction", async () => {
    const agent = await agentWithCommand();
    assert.throws(() => serveMcp(agent, { http: {} }), /ERR_PRISM_MCP_AUTHORIZE_REQUIRED/);
  });

  it("foreign_host_header_is_refused_by_default", async () => {
    const agent = await agentWithCommand();
    const handler = http(agent, { http: {}, authorize: allow });
    for (const host of ["evil-rebind.example", "evil-rebind.example:3000", "127.0.0.1.evil.example"]) {
      const response = await handler(rebindRequest(host));
      assert.equal(response.status, 403, host);
      assert.match(await response.text(), /Invalid Host header/);
    }
    for (const host of ["localhost:3000", "127.0.0.1", "[::1]:8080", "LOCALHOST"]) {
      const response = await handler(rebindRequest(host));
      assert.notEqual(response.status, 403, host);
    }
  });

  it("explicit_allowed_hosts_replace_the_default", async () => {
    const agent = await agentWithCommand();
    const handler = http(agent, { http: { allowedHosts: ["mcp.example.test"] }, authorize: allow });
    assert.notEqual((await handler(rebindRequest("mcp.example.test"))).status, 403);
    assert.equal((await handler(rebindRequest("localhost"))).status, 403, "the loopback default no longer applies");
  });

  it("commands_are_not_prompts_unless_listed", async () => {
    const runs: string[] = [];
    const agent = await agentWithCommand(runs);
    for (const [prompts, expected] of [
      [undefined, []],
      [["summarize"], ["summarize"]],
    ] as const) {
      const client = new Client({ name: "defaults-client", version: "1.0.0" }, { capabilities: {} });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      open.push(serveMcp(agent, { transport: serverTransport, prompts }));
      await client.connect(clientTransport);
      open.push({ close: () => client.close() });
      const listed = await client.listPrompts().catch(() => ({ prompts: [] }));
      assert.deepEqual(
        listed.prompts.map((prompt) => prompt.name),
        expected,
      );
      await assert.rejects(client.getPrompt({ name: "admin.reset", arguments: {} }));
    }
    assert.deepEqual(runs, [], "an unlisted command never runs");
  });

  it("unknown_prompt_name_fails_construction", async () => {
    const agent = await agentWithCommand();
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    assert.throws(() => serveMcp(agent, { transport: serverTransport, prompts: ["missing"] }), /ERR_PRISM_MCP_UNKNOWN_PROMPT: missing/);
  });

  it("stdio_without_authorize_still_starts", async () => {
    const agent = await agentWithCommand();
    const client = new Client({ name: "defaults-client", version: "1.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    open.push(serveMcp(agent, { transport: serverTransport }));
    await client.connect(clientTransport);
    open.push({ close: () => client.close() });
    const result = await client.callTool({ name: "prompt", arguments: { prompt: "hello" } });
    assert.match(JSON.stringify(result.content), /agent ran/);
  });
});
