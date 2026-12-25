import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { serveMcp } from "../index.js";
import { createPrismMcpWebHandler } from "../server.js";

const STATE_KEY = new Uint8Array(32).fill(9);
const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.close();
});

function echoFactory() {
  const server = new McpServer({ name: "prism-mcp-lifecycle", version: "0.0.12" }, { capabilities: { tools: {} } });
  server.registerTool("echo", { description: "Echo text", inputSchema: z.object({ text: z.string() }) }, (args) => ({
    content: [{ type: "text", text: args.text }],
  }));
  return server;
}

function slowAgent(onStart: () => void, hold: Promise<void>): Promise<Agent> {
  return createAgent({
    id: "mcp-lifecycle-agent",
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

async function httpClient(handler: (request: Request) => Promise<Response>) {
  const client = new Client({ name: "lifecycle-client", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (url, init) => handler(new Request(url, init)),
  });
  await client.connect(transport);
  open.push({ close: () => client.close() });
  return client;
}

describe("MCP web host lifecycle", () => {
  it("health_and_readiness_bypass_gate_and_auth_with_a_lifecycle", async () => {
    const lifecycle = createHostLifecycle({ ready: async () => ({ ok: false, detail: "warming" }) });
    const handler = await createPrismMcpWebHandler(echoFactory, { allowedHosts: [], lifecycle });
    open.push(handler);
    const health = await handler(new Request("https://example.test/healthz"));
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    const ready = await handler(new Request("https://example.test/readyz"));
    assert.equal(ready.status, 503);
    assert.equal(((await ready.json()) as { detail: string }).detail, "warming");
    // Any other path still runs the Host gate when a lifecycle is attached.
    const blocked = await handler(new Request("https://example.test/mcp", { method: "GET", headers: { host: "evil.test" } }));
    assert.equal(blocked.status, 403);
  });

  it("drain_lets_in_flight_tool_finish_and_refuses_new_requests", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000 });
    const handle = serveMcp(await slowAgent(started, hold), {
      http: { requestStateKey: STATE_KEY, lifecycle },
      authorize: () => ({ allowed: true }),
    });
    open.push(handle);
    assert.ok(handle.handler);
    const client = await httpClient(handle.handler);
    const call = client.callTool({ name: "prompt", arguments: { prompt: "go" } });
    await running;
    const draining = lifecycle.drain();
    const refused = await handle.handler(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "5");
    release();
    const result = await call;
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result), /working/);
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
    await handle.close();
  });

  it("raw_web_handler_tracks_requests_and_refuses_new_work_while_draining", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const factory = () => {
      const server = new McpServer({ name: "prism-mcp-slow", version: "0.0.12" }, { capabilities: { tools: {} } });
      server.registerTool("slow", { description: "Slow", inputSchema: z.object({}) }, async () => {
        started();
        await hold;
        return { content: [{ type: "text" as const, text: "done" }] };
      });
      return server;
    };
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000 });
    const handler = await createPrismMcpWebHandler(factory, { lifecycle });
    open.push(handler);
    const client = await httpClient(handler);
    const call = client.callTool({ name: "slow", arguments: {} });
    await running;
    const draining = lifecycle.drain();
    const refused = await handler(
      new Request("http://127.0.0.1/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    );
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "5");
    release();
    const result = await call;
    assert.match(JSON.stringify(result), /done/);
    assert.deepEqual(await draining, { finished: 1, aborted: 0 });
  });

  it("drain_aborts_after_timeout_with_host_draining", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 20 });
    const handle = serveMcp(await slowAgent(started, new Promise<void>(() => {})), {
      http: { requestStateKey: STATE_KEY, lifecycle },
      authorize: () => ({ allowed: true }),
    });
    open.push(handle);
    assert.ok(handle.handler);
    const client = await httpClient(handle.handler);
    const call = client.callTool({ name: "prompt", arguments: { prompt: "go" } });
    await running;
    const drainResult = await lifecycle.drain();
    const result = await call;
    assert.deepEqual(drainResult, { finished: 0, aborted: 1 });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /host draining/);
    await handle.close();
  });

  it("close_with_lifecycle_drains_before_closing_and_without_it_behaves_as_before", async () => {
    let released = false;
    const lifecycle = createHostLifecycle({ drainTimeoutMs: 1000 });
    const handle = serveMcp(await slowAgent(() => {}, Promise.resolve()), {
      http: { requestStateKey: STATE_KEY, lifecycle },
      authorize: () => ({ allowed: true }),
    });
    open.push(handle);
    assert.ok(handle.handler);
    const health = await handle.handler(new Request("http://127.0.0.1/healthz"));
    assert.equal(health.status, 200);
    await handle.close();
    assert.equal(lifecycle.draining, true);
    released = true;
    assert.equal(released, true);

    const plain = await createPrismMcpWebHandler(echoFactory, {});
    open.push(plain);
    const missing = await plain(new Request("https://example.test/healthz"));
    assert.notEqual(missing.status, 200);
  });
});
