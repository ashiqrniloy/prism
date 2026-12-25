import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { type ConnectMcpCapabilitiesOptions, connectMcpCapabilities, McpBridgeClosedError } from "../index.js";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()?.();
});

const never = () => new Promise<never>(() => {});

/** A low-level server; `lists` counts the list requests it answered, by method. */
function rawServer(capabilities: ConstructorParameters<typeof Server>[1]) {
  const server = new Server({ name: "raw", version: "1.0.0" }, capabilities);
  const lists = { tools: 0, resources: 0, prompts: 0 };
  return { server, lists };
}

async function connect(server: Server, options: Partial<ConnectMcpCapabilitiesOptions> = {}) {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const bridge = await connectMcpCapabilities({ serverId: "raw", transport: { type: "raw", transport: client }, ...options });
  open.push(async () => {
    await bridge.close();
    await server.close();
  });
  return bridge;
}

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Resources and prompts whose names count up with every list request, and one tool whose name does the same. */
function countingServer() {
  const { server, lists } = rawServer({
    capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
  });
  server.setRequestHandler("tools/list", () => {
    lists.tools += 1;
    return { tools: [{ name: `t${lists.tools}`, inputSchema: { type: "object" as const } }] };
  });
  server.setRequestHandler("resources/list", () => {
    lists.resources += 1;
    return { resources: [{ uri: `file:///${lists.resources}`, name: "r" }] };
  });
  server.setRequestHandler("prompts/list", () => {
    lists.prompts += 1;
    return { prompts: [{ name: `p${lists.prompts}` }] };
  });
  return { server, lists };
}

describe("MCP capability bridge lifecycle", () => {
  it("a server without tools reports a drop once", async () => {
    const { server } = rawServer({ capabilities: { resources: {} } });
    const lost: unknown[] = [];
    const bridge = await connect(server, { onConnectionLost: (error) => lost.push(error) });
    assert.equal(bridge.isClosed, false);
    assert.equal(bridge.protocolEra, "legacy");
    assert.equal(bridge.toolDigests?.size, 0);
    assert.deepEqual(bridge.tools, []);
    await server.close();
    await until(() => lost.length > 0, "the drop");
    assert.equal(lost.length, 1);
    assert.equal(bridge.isClosed, true);
    await assert.rejects(bridge.listResources(), McpBridgeClosedError);
    await assert.rejects(bridge.readResource("file:///x"), McpBridgeClosedError);
  });

  it("apps are offered only when the server negotiated them", async () => {
    const plain = await connect(rawServer({ capabilities: { resources: {} } }).server, { mcpApps: true });
    assert.equal(plain.apps, undefined);
    const extensions = { "io.modelcontextprotocol/ui": {} };
    const offering = await connect(rawServer({ capabilities: { resources: {}, extensions } }).server, { mcpApps: true });
    assert.equal(offering.apps?.negotiated, true);
    assert.deepEqual(offering.apps?.tools, []);
    const { server } = rawServer({ capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ({ tools: [] }));
    await assert.rejects(connect(server, { mcpApps: true }), /was not negotiated/);
  });

  it("closing the bridge, or failing to connect it, is not a drop", async () => {
    const lost: unknown[] = [];
    const onConnectionLost = (error: unknown) => lost.push(error);
    const { server } = rawServer({ capabilities: { resources: {} } });
    await (await connect(server, { onConnectionLost })).close();
    const broken = rawServer({ capabilities: { tools: {} } });
    broken.server.setRequestHandler("tools/list", () => {
      throw new Error("no list today");
    });
    await assert.rejects(connect(broken.server, { onConnectionLost }), /no list today/);
    assert.deepEqual(lost, []);
  });

  it("capability_page_cap_is_enforced", async () => {
    const { server, lists } = rawServer({ capabilities: { resources: {} } });
    server.setRequestHandler("resources/list", () => {
      lists.resources += 1;
      return { resources: [{ uri: `file:///${lists.resources}`, name: "r" }], nextCursor: String(lists.resources) };
    });
    const bridge = await connect(server, { maxCapabilityPages: 2 });
    await assert.rejects(bridge.listResources(), /MCP resources\/list exceeds 2 pages/);
    assert.equal(lists.resources, 2);
  });

  it("item, byte and cursor bounds hold across pages", async () => {
    for (const [options, page, expected] of [
      [{ maxCapabilityItems: 3 }, { count: 2, next: true }, /exceeds 3 items/],
      [{ maxCapabilityBytes: 200 }, { count: 20, next: false }, /exceeds 200 bytes/],
      [{ maxCursorBytes: 8 }, { count: 1, next: true }, /cursor exceeds 8 bytes/],
      [{}, { count: 1, next: true }, /repeated a pagination cursor/],
    ] as const) {
      const { server } = rawServer({ capabilities: { resources: {} } });
      server.setRequestHandler("resources/list", () => ({
        resources: Array.from({ length: page.count }, () => ({ uri: "file:///x", name: "r" })),
        ...(page.next ? { nextCursor: "the-same-cursor" } : {}),
      }));
      await assert.rejects((await connect(server, options)).listResources(), expected);
    }
  });

  it("a request that hangs ends at callTimeoutMs or on abort", async () => {
    const { server } = rawServer({ capabilities: { resources: {}, prompts: {} } });
    server.setRequestHandler("resources/read", never);
    server.setRequestHandler("resources/list", never);
    server.setRequestHandler("prompts/get", never);
    const quick = await connect(server, { callTimeoutMs: 50 });
    await assert.rejects(quick.readResource("file:///x"), /timed out/i);
    await assert.rejects(quick.listResources(), /timed out/i);
    await assert.rejects(quick.getPrompt("p"), /timed out/i);
    assert.equal(quick.isClosed, false, "a timeout is not a drop");

    const patient = rawServer({ capabilities: { resources: {} } });
    patient.server.setRequestHandler("resources/list", never);
    patient.server.setRequestHandler("resources/read", never);
    const bridge = await connect(patient.server);
    for (const request of [
      (signal: AbortSignal) => bridge.listResources({ signal }),
      (signal: AbortSignal) => bridge.readResource("file:///x", { signal }),
    ]) {
      const abort = new AbortController();
      const pending = request(abort.signal);
      setTimeout(() => abort.abort(new Error("stop")), 10);
      await assert.rejects(pending, /stop/);
    }
  });

  it("a list is kept for listCacheTtlMs and dropped by refresh", async () => {
    const { server, lists } = countingServer();
    const bridge = await connect(server, { listCacheTtlMs: 60 });
    await Promise.all([bridge.listResources(), bridge.listResources()]);
    await bridge.listResources();
    assert.equal(lists.resources, 1);
    await bridge.refresh();
    await bridge.listResources();
    assert.equal(lists.resources, 2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await bridge.listResources();
    assert.equal(lists.resources, 3);
  });

  it("a failed list is asked again", async () => {
    let fail = true;
    const { server } = rawServer({ capabilities: { prompts: {} } });
    server.setRequestHandler("prompts/list", () => {
      if (fail) throw new Error("later");
      return { prompts: [{ name: "p" }] };
    });
    const bridge = await connect(server);
    await assert.rejects(bridge.listPrompts(), /later/);
    fail = false;
    assert.equal((await bridge.listPrompts()).length, 1);
  });

  it("list_changed refreshes the tools and drops the kept lists", async () => {
    const { server } = countingServer();
    const bridge = await connect(server, { listCacheTtlMs: 60_000 });
    const names = () => bridge.tools.map((tool) => tool.name);
    assert.deepEqual(names(), ["mcp:raw:t1"]);
    await bridge.listResources();
    await bridge.listPrompts();
    await server.sendToolListChanged();
    await until(() => names()[0] === "mcp:raw:t2", "the new tool list");
    await server.sendResourceListChanged();
    await until(async () => JSON.stringify(await bridge.listResources()).includes("file:///2"), "the new resources");
    await server.sendPromptListChanged();
    await until(async () => JSON.stringify(await bridge.listPrompts()).includes("p2"), "the new prompts");
  });

  it("a change during a listing is not lost", async () => {
    const { server, lists } = rawServer({ capabilities: { tools: { listChanged: true } } });
    let name = "one";
    let release: (() => void) | undefined;
    server.setRequestHandler("tools/list", async () => {
      lists.tools += 1;
      const tools = [{ name, inputSchema: { type: "object" as const } }];
      if (lists.tools === 2) await new Promise<void>((resolve) => (release = resolve));
      return { tools };
    });
    const bridge = await connect(server);
    name = "two";
    await server.sendToolListChanged();
    await until(() => release !== undefined, "the slow listing");
    name = "three";
    await server.sendToolListChanged();
    await new Promise((resolve) => setTimeout(resolve, 400)); // Past the SDK's debounce.
    release?.();
    await until(() => bridge.tools[0]?.name === "mcp:raw:three", "the last list");
  });

  it("a server that does not implement templates lists none", async () => {
    const { server } = rawServer({ capabilities: { resources: {} } });
    assert.deepEqual(await (await connect(server)).listResourceTemplates(), []);
    const failing = rawServer({ capabilities: { resources: {} } });
    failing.server.setRequestHandler("resources/templates/list", () => {
      throw new Error("broken");
    });
    await assert.rejects((await connect(failing.server)).listResourceTemplates(), /broken/);
  });
});
