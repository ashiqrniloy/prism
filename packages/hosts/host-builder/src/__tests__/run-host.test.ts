import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { HostBuilderError } from "../errors.js";
import { createHostBuilderMcpServer, type HostBuilderMcpOptions } from "../server.js";
import { checkRoot, cleanup, write } from "./fixture.js";

afterEach(cleanup);

const BIN = join(import.meta.dirname, "../../bin/prism-host-builder.ts");

async function call(options: HostBuilderMcpOptions, name: string, args: Record<string, unknown>) {
  const server = createHostBuilderMcpServer(options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>).map((part) => part.text).join("");
    return { raw: text, json: JSON.parse(text) as Record<string, any>, isError: result.isError === true };
  } finally {
    await client.close();
    await server.close();
  }
}

/** A run factory with an echo tool, a blocked tool and a provider that registers the injected model. */
function runFactory(options: { hooks?: string; extraTools?: string; ignoreStore?: boolean; useModelDirectly?: boolean } = {}): string {
  const storeSlot = options.ignoreStore ? "slots: { store: createMemorySessionStore() }" : "slots: { store }";
  const model = options.useModelDirectly ? "model" : '{ provider: "mock", model: "run" }';
  return `import { createAgent, createMemorySessionStore, definePackage } from "@arnilo/prism";
export async function createRunAgent({ model, store }) {
  const provider = definePackage({
    name: "@acme/run-model",
    version: "1.0.0",
    requires: { api: 2 },
    capabilities: ["models"],
    setup(prism) { prism.providers.register(model); },
  });
  return createAgent({
    model: ${model},
    ${storeSlot},
    packages: [provider],
    tools: { add: [
      { name: "echo", description: "Echo a value", parameters: { type: "object", properties: { value: { type: "string" } } },
        execute: (args, context) => ({ toolCallId: context.toolCallId, name: "echo", value: args.value }) },
      { name: "blocked", description: "Blocked by the host hook", parameters: { type: "object" },
        execute: (args, context) => ({ toolCallId: context.toolCallId, name: "blocked", value: "ran" }) },
      ${options.extraTools ?? ""}
    ] },
    ${options.hooks ?? ""}
  });
}
`;
}

describe("host-builder run host tool", () => {
  it("run_host_reports_tool_result_and_denial", async () => {
    const root = checkRoot();
    write(
      root,
      "src/agent.ts",
      runFactory({
        hooks: 'hooks: (hooks) => hooks.on("tool.call", (call) => (call.name === "blocked" ? { deny: "policy says no" } : undefined)),',
      }),
    );
    const { json, raw } = await call({ root, runEntries: ["run=src/agent.ts#createRunAgent"] }, "prism_run_host", {
      entry: "run",
      prompt: "echo then try the blocked tool",
      script: [
        {
          toolCalls: [
            { name: "echo", arguments: { value: "hello" } },
            { name: "blocked", arguments: {} },
          ],
        },
        { text: "done" },
      ],
    });
    assert.equal(json.ok, true, raw);
    assert.equal(json.result.status, "completed");
    assert.equal(json.result.store, "memory");
    assert.ok(json.result.events > 0);
    const echo = json.result.toolResults.find((result: { name: string }) => result.name === "echo");
    assert.equal(echo.ok, true);
    assert.equal(echo.denied, false);
    const blocked = json.result.toolResults.find((result: { name: string }) => result.name === "blocked");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.denied, true);
    assert.equal(typeof blocked.reason, "string");
    assert.ok(blocked.reason.length > 0);
  });

  it("run_host_reports_suspension_ids", async () => {
    const root = checkRoot();
    write(
      root,
      "src/agent.ts",
      runFactory({
        hooks: 'hooks: (hooks) => hooks.on("tool.call", () => ({ ask: "approve echo?" })),',
        useModelDirectly: true,
      }),
    );
    const { json, raw } = await call({ root, runEntries: ["src/agent.ts#createRunAgent"] }, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "echo",
      script: [{ toolCalls: [{ name: "echo", arguments: { value: "held" } }] }],
    });
    assert.equal(json.ok, true, raw);
    assert.equal(json.result.status, "suspended");
    assert.ok(Array.isArray(json.result.suspended));
    assert.equal(json.result.suspended.length, 1);
    assert.equal(typeof json.result.suspended[0], "string");
    assert.ok(json.result.suspended[0].length > 0);
    assert.equal(json.result.toolResults.length, 0);
  });

  it("run_host_refuses_outbound_fetch", async () => {
    const root = checkRoot();
    write(
      root,
      "src/agent.ts",
      runFactory({
        extraTools:
          '{ name: "network", description: "Fetch", parameters: { type: "object" }, execute: async (args, context) => { await fetch("https://api.example.invalid/v1/chat?key=secret-query"); return { toolCallId: context.toolCallId, name: "network", value: "fetched" }; } },',
      }),
    );
    const { json, raw } = await call({ root, runEntries: ["src/agent.ts#createRunAgent"] }, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "call network",
      script: [{ toolCalls: [{ name: "network", arguments: {} }] }, { text: "done" }],
    });
    assert.equal(json.ok, false, raw);
    assert.equal(json.error.code, "ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL");
    assert.match(json.error.message, /outbound request/);
    assert.match(json.error.message, /api\.example\.invalid\/v1\/chat/);
    assert.ok(!raw.includes("secret-query"));
  });

  it("run_host_script_bounds_are_enforced", async () => {
    const root = checkRoot();
    write(root, "src/agent.ts", runFactory());
    const options = { root, runEntries: ["src/agent.ts#createRunAgent"] };
    const tooManyTurns = Array.from({ length: 9 }, () => ({ text: "next" }));
    const turns = await call(options, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "go",
      script: tooManyTurns,
    });
    assert.equal(turns.json.ok, false);
    assert.match(turns.json.error.message, /at most 8 turns/);
    const tooManyCalls = [{ toolCalls: Array.from({ length: 33 }, () => ({ name: "echo", arguments: {} })) }];
    const calls = await call(options, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "go",
      script: tooManyCalls,
    });
    assert.equal(calls.json.ok, false);
    assert.match(calls.json.error.message, /at most 32 tool calls/);
    const empty = await call(options, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "go",
      script: [],
    });
    assert.equal(empty.json.ok, false);
    assert.match(empty.json.error.message, /at least 1 turn/);
  });

  it("run_host_reports_the_factory_store_when_it_ignores_the_override", async () => {
    const root = checkRoot();
    write(root, "src/agent.ts", runFactory({ ignoreStore: true }));
    const { json, raw } = await call({ root, runEntries: ["src/agent.ts#createRunAgent"] }, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "say done",
      script: [{ text: "done" }],
    });
    assert.equal(json.ok, true, raw);
    assert.equal(json.result.status, "completed");
    assert.equal(json.result.store, "factory");
  });

  it("run_entry_outside_root_or_without_run_target_is_refused", async () => {
    const root = checkRoot();
    write(root, "src/agent.ts", runFactory());
    assert.throws(
      () => createHostBuilderMcpServer({ root, runEntries: ["../escape.ts#createRunAgent"] }),
      (error) => error instanceof HostBuilderError && error.code === "ERR_PRISM_HOST_BUILDER_ENTRY",
    );
    const none = await call({ root }, "prism_run_host", {
      entry: "src/agent.ts#createRunAgent",
      prompt: "go",
      script: [{ text: "done" }],
    });
    assert.equal(none.json.ok, undefined);
    assert.match(none.json.guidance, /--run-entry <name>=<file>#<export>/);
    const unknown = await call({ root, runEntries: ["src/agent.ts#createRunAgent"] }, "prism_run_host", {
      entry: "other",
      prompt: "go",
      script: [{ text: "done" }],
    });
    assert.equal(unknown.json.ok, false);
    assert.deepEqual(unknown.json.configured, ["src/agent.ts#createRunAgent"]);
  });

  it("the bin accepts --run-entry and serves prism_run_host over stdio", async () => {
    const root = checkRoot();
    write(root, "src/agent.ts", runFactory());
    const bad = spawnSync(process.execPath, [BIN, "mcp", "--root", root, "--run-entry", "../escape.ts#x"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /ERR_PRISM_HOST_BUILDER_ENTRY/);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN, "mcp", "--root", root, "--run-entry", "run=src/agent.ts#createRunAgent"],
    });
    const client = new Client({ name: "stdio-run", version: "1" });
    await client.connect(transport);
    try {
      const result = await client.callTool({
        name: "prism_run_host",
        arguments: { entry: "run", prompt: "say done", script: [{ text: "done" }] },
      });
      const text = (result.content as Array<{ text: string }>).map((part) => part.text).join("");
      const json = JSON.parse(text) as Record<string, any>;
      assert.equal(json.ok, true, text);
      assert.equal(json.result.status, "completed");
      assert.equal(json.result.store, "memory");
    } finally {
      await client.close();
    }
  });
});
