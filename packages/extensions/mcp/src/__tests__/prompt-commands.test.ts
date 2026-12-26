import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type Agent, createAgent, definePackage, type JsonObject, PackageLoadError, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { type McpPackageConfig, mcp } from "../index.js";

const model = { provider: "mock", model: "test" };

interface Prompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: { name: string; required?: boolean }[];
}

/** A server with prompts and no tools. A test changes `prompts` or drops the connection. */
function promptServer(initial: readonly Prompt[]) {
  const gets: string[] = [];
  let live: Server | undefined;
  const fixture = {
    prompts: initial,
    gets,
    hang: false,
    connect: () => {
      const [client, serverSide] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: "prompts", version: "1.0.0" }, { capabilities: { prompts: { listChanged: true } } });
      server.setRequestHandler("prompts/list", () =>
        fixture.hang ? new Promise<never>(() => {}) : { prompts: fixture.prompts.map((prompt) => ({ ...prompt })) },
      );
      server.setRequestHandler("prompts/get", (request) => {
        const { name, arguments: args } = request.params;
        gets.push(`${name} ${JSON.stringify(args ?? {})}`);
        return {
          description: `About ${name}`,
          messages: [{ role: "user" as const, content: { type: "text" as const, text: `Do ${name}` } }],
        };
      });
      void server.connect(serverSide);
      live = server;
      return client;
    },
    changed: () => live?.sendPromptListChanged(),
    drop: () => live?.close(),
  };
  return fixture;
}

type Fixture = ReturnType<typeof promptServer>;

function startAgent(
  fixture: Fixture,
  options: {
    readonly on?: boolean;
    readonly config?: Omit<McpPackageConfig, "servers">;
    readonly disable?: string[];
    readonly taken?: string;
  } = {},
): Promise<Agent> {
  const service = definePackage({
    name: "raw-transport-prompts",
    version: "1.0.0",
    requires: { api: 3 },
    setup(prism) {
      if (options.taken) prism.commands.register({ name: options.taken, description: "mine", run: () => "mine" });
      prism.services.provide("mcp.transport", {
        get docs() {
          return fixture.connect();
        },
      });
    },
  });
  return createAgent({
    model,
    packages: [
      mockProvider([]),
      service,
      mcp({ ...options.config, servers: [{ id: "docs", transport: "raw", allow: "raw", prompts: options.on ?? true }] }),
    ],
    ...(options.disable ? { disable: { commands: options.disable } } : {}),
  });
}

const promptNames = (agent: Agent) =>
  agent.commands
    .list()
    .map((command) => command.name)
    .filter((name) => name.startsWith("mcp:docs:"));
const notes = (agent: Agent) =>
  agent
    .inspect()
    .statusNotes.map((note) => note.message)
    .filter((message) => message.includes("prompt"));
const state = async (agent: Agent) => ((await agent.commands.run("mcp:status")) as { servers: { state: string }[] }).servers[0]?.state;

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const summarize: Prompt = {
  name: "summarize-pr",
  description: "Summarize\n a pull\u001b[2J request",
  arguments: [{ name: "pr", required: true }, { name: "tone" }],
};

describe("MCP prompt commands", () => {
  it("the_host_can_raise_the_prompt_limit", async () => {
    const fixture = promptServer(Array.from({ length: 501 }, (_, index) => ({ name: `p${index}` })));
    const byDefault = await startAgent(fixture);
    assert.equal(promptNames(byDefault).length, 0);
    assert.match(notes(byDefault)[0] ?? "", /exceeds 500 items/);
    await byDefault.dispose();
    const raised = await startAgent(fixture, { config: { limits: { maxCapabilityItems: 501 } } });
    assert.equal(promptNames(raised).length, 501);
    assert.deepEqual(notes(raised), []);
    await raised.dispose();
  });

  it("prompts_register_as_commands_and_return_messages", async () => {
    const fixture = promptServer([summarize]);
    const agent = await startAgent(fixture);
    const listed = agent.commands.list().find((command) => command.name === "mcp:docs:summarize-pr");
    assert.equal(listed?.description, "Summarize a pull [2J request", "one line, no control characters");
    assert.deepEqual(await agent.commands.run("mcp:docs:summarize-pr", { pr: "42" }), {
      serverId: "docs",
      prompt: "summarize-pr",
      description: "About summarize-pr",
      messages: [{ role: "user", content: { type: "text", text: "Do summarize-pr" } }],
      trust: UNTRUSTED_EXTERNAL_TRUST,
    });
    assert.deepEqual(fixture.gets, ['summarize-pr {"pr":"42"}']);
    assert.deepEqual(
      agent.tools.filter((tool) => tool.name.startsWith("mcp")),
      [],
      "a prompt is not a model tool",
    );
    assert.deepEqual(notes(agent), []);
    await agent.dispose();
  });

  it("prompts are off by default", async () => {
    const agent = await startAgent(promptServer([summarize]), { on: false });
    assert.deepEqual(promptNames(agent), []);
    await agent.dispose();
  });

  it("arguments are checked before the server is asked", async () => {
    const fixture = promptServer([summarize, { name: "plain" }]);
    const agent = await startAgent(fixture);
    const run = (name: string, args: JsonObject) => agent.commands.run(`mcp:docs:${name}`, args);
    await assert.rejects(run("summarize-pr", { tone: "dry" }), /needs pr/);
    await assert.rejects(run("summarize-pr", { pr: "1", text: "x" }), /does not take text; it takes pr, tone/);
    await assert.rejects(run("plain", { text: "x" }), /it takes no arguments/);
    await assert.rejects(run("summarize-pr", { pr: 42 }), PackageLoadError);
    assert.deepEqual(fixture.gets, []);
    await agent.dispose();
  });

  it("removed_prompt_answers_an_error", async () => {
    const fixture = promptServer([summarize]);
    const agent = await startAgent(fixture, { config: { reconnect: { attempts: 0 } } });
    fixture.prompts = [];
    await fixture.changed();
    let message = "";
    await until(async () => {
      message = await agent.commands.run("mcp:docs:summarize-pr", { pr: "1" }).then(
        () => "",
        (error: Error) => error.message,
      );
      return message !== "";
    }, "the prompt to go");
    assert.match(message, /MCP server "docs" no longer offers the prompt "summarize-pr"/);
    await fixture.drop();
    await until(async () => (await state(agent)) === "failed", "the drop");
    await assert.rejects(agent.commands.run("mcp:docs:summarize-pr", { pr: "1" }), /MCP server "docs" is failed/);
    await agent.dispose();
  });

  it("a_reconnect_adds_new_prompts_and_repeats_none", async () => {
    const fixture = promptServer([summarize]);
    const agent = await startAgent(fixture, { config: { reconnect: { attempts: 3, baseDelayMs: 10 } } });
    fixture.prompts = [summarize, { name: "review" }];
    await fixture.drop();
    await until(() => promptNames(agent).length === 2, "the new prompt");
    assert.deepEqual(promptNames(agent), ["mcp:docs:summarize-pr", "mcp:docs:review"]);
    await agent.commands.run("mcp:reconnect", { id: "docs" });
    assert.equal(promptNames(agent).length, 2);
    assert.deepEqual(notes(agent), []);
    await agent.dispose();
  });

  it("a name that cannot be a command is skipped with one note", async () => {
    const prompts = [{ name: "two words" }, { name: "x".repeat(130) }, { name: "bell\u0007" }, { name: "taken" }, { name: "good" }];
    const agent = await startAgent(promptServer(prompts), { taken: "mcp:docs:taken" });
    assert.deepEqual(promptNames(agent), ["mcp:docs:taken", "mcp:docs:good"]);
    assert.equal(await agent.commands.run("mcp:docs:taken"), "mine");
    await agent.commands.run("mcp:reconnect", { id: "docs" });
    assert.equal(notes(agent).length, 1);
    assert.match(notes(agent)[0] ?? "", /MCP server "docs": 4 prompt\(s\) skipped/);
    await agent.dispose();
  });

  it("prompt commands known at setup can be disabled", async () => {
    const agent = await startAgent(promptServer([summarize, { name: "review" }]), { disable: ["mcp:docs:review"] });
    assert.deepEqual(promptNames(agent), ["mcp:docs:summarize-pr"]);
    await agent.dispose();
  });

  it("a_prompt_list_that_hangs_does_not_hold_the_agent", async () => {
    const fixture = promptServer([summarize]);
    fixture.hang = true;
    const agent = await startAgent(fixture, { config: { connectTimeoutMs: 60 } });
    assert.equal(await state(agent), "connected");
    assert.equal(notes(agent).length, 1);
    assert.match(notes(agent)[0] ?? "", /no prompt commands registered/);
    await agent.dispose();
  });
});
