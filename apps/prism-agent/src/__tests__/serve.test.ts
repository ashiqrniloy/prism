import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePackage, type ModelProvider } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { parseArgs, type ServeArgs, UsageError } from "../cli/args.js";
import { serveCommand } from "../cli/serve.js";
import type { HostConfig, HostServeConfig } from "../host/config.js";
import { HostStartError, loadHostConfig } from "../host/index.js";
import { serveRoute, startServeHost } from "../host/serve.js";
import { serveTwoTenants } from "../scenarios/serve-two-tenants.js";

mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const TOKEN_ENV = "PRISM_AGENT_SERVE_TEST_KEY";
const TOKEN = "serve-test-token";

function layout(serve?: HostServeConfig, extra: Partial<HostConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-serve-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  spawnSync("git", ["init", "-q"], { cwd: workspace, timeout: 10_000 });
  const config: HostConfig = {
    models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
    storePath: join(root, "sessions.db"),
    workspace,
    approval: "ask",
    web: { backend: "obscura" },
    ...(serve === undefined ? {} : { serve }),
    ...extra,
  };
  const path = join(root, "prism-agent.json");
  writeFileSync(path, JSON.stringify(config));
  return { root, workspace, path, config };
}

function testPackages(script = [[providerTextDelta("hello"), providerDone()]] as const) {
  return () => [mockProvider(script as never)];
}

async function runAgent(
  base: string,
  token: string | undefined,
  agent: "orchestrator" | "coding" | "research",
  threadId: string,
  runId: string,
) {
  return fetch(`${base}${serveRoute(agent)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      threadId,
      runId,
      state: {},
      messages: [{ id: `${runId}-message`, role: "user", content: "hello" }],
      tools: [],
      context: [],
      forwardedProps: {},
    }),
  });
}

async function eventsOf(response: Response): Promise<Record<string, unknown>[]> {
  return (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

function capture() {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    io: {
      out: {
        async write(value: unknown) {
          lines.push(`${JSON.stringify(value)}\n`);
        },
        async end() {},
      },
      writeError: (text: string) => errors.push(text),
    },
  };
}

test("serve_two_tenants_cannot_see_each_other", async () => {
  const result = await serveTwoTenants();
  assert.equal(result.statuses.alice, 200);
  assert.equal(result.statuses.bob, 200);
  assert.equal(result.replies.alice, "hello from coding");
  assert.equal(result.replies.bob, "hello from coding");
  assert.equal(result.statuses.bobReadsAlice, 404);
  assert.equal(result.statuses.aliceReadsBob, 404);
  assert.equal(result.crossErrors.bobReadsAlice, "ERR_PRISM_AG_UI_NOT_FOUND");
  assert.equal(result.crossErrors.aliceReadsBob, "ERR_PRISM_AG_UI_NOT_FOUND");
});

test("serve_refuses_missing_and_wrong_key", async () => {
  const hostLayout = layout({ port: 0, keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice" }] });
  const host = await startServeHost(hostLayout.config, {
    env: { [TOKEN_ENV]: TOKEN },
    packages: testPackages(),
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    const missing = await runAgent(base, undefined, "coding", "thread-1", "run-1");
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("www-authenticate"), "Bearer");
    const wrong = await runAgent(base, "not-the-key", "coding", "thread-1", "run-2");
    assert.equal(wrong.status, 401);
    const allowed = await runAgent(base, TOKEN, "coding", "thread-1", "run-3");
    assert.equal(allowed.status, 200);
    assert.equal((await eventsOf(allowed)).at(-1)?.type, "RUN_FINISHED");
  } finally {
    await host.close();
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

test("key_not_allowed_for_agent_is_403", async () => {
  const hostLayout = layout({
    port: 0,
    keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice", agents: ["coding"] }],
  });
  const host = await startServeHost(hostLayout.config, {
    env: { [TOKEN_ENV]: TOKEN },
    packages: testPackages(),
  });
  try {
    const base = `http://127.0.0.1:${host.port}`;
    assert.equal((await runAgent(base, TOKEN, "orchestrator", "thread-o", "run-o")).status, 403);
    assert.equal((await runAgent(base, TOKEN, "research", "thread-r", "run-r")).status, 403);
    assert.equal((await runAgent(base, TOKEN, "coding", "thread-c", "run-c")).status, 200);
  } finally {
    await host.close();
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

test("serve_binds_loopback_by_default", async () => {
  const hostLayout = layout({ port: 0, keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice" }] });
  const host = await startServeHost(hostLayout.config, {
    env: { [TOKEN_ENV]: TOKEN },
    packages: testPackages(),
  });
  try {
    assert.equal(host.hostname, "127.0.0.1");
    assert.equal(host.server.hostname, "127.0.0.1");
    assert.equal(host.agents.coding.config.ownership, undefined);
    assert.equal(host.agents.research.config.ownership, undefined);
    assert.equal(host.agents.orchestrator.config.ownership, undefined);
    const base = `http://127.0.0.1:${host.port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/healthz`, { headers: { origin: "https://other.example" } })).status, 403);
  } finally {
    await host.close();
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

test("serve_key_literal_in_config_is_refused", async () => {
  const literal = "sk-literal-serve-key-9f3a";
  const hostLayout = layout({
    port: 0,
    keys: [{ key: literal, tenantId: "acme", userId: "alice" }],
  });
  try {
    await assert.rejects(
      () => loadHostConfig(hostLayout.path),
      (error: unknown) => {
        assert.ok(error instanceof HostStartError);
        assert.match(error.message, /env: or keyring:/);
        assert.match(error.message, /literal/);
        assert.equal(error.message.includes(literal), false);
        return true;
      },
    );
    const out = capture();
    const args = parseArgs(["serve", "--config", hostLayout.path]) as ServeArgs;
    const code = await serveCommand(args, out.io, { env: {}, packages: [] });
    assert.equal(code, 2, out.errors.join("\n"));
    assert.equal(out.errors.join("\n").includes(literal), false);
  } finally {
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

test("serve_ag_ui_resumes_over_durable_interrupt", async () => {
  const hostLayout = layout({ port: 0, keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice" }] }, { approval: "ask" });
  const script = [
    [providerToolCall(toolCallContent("w1", "write", { path: "note.txt", content: "approved" })), providerDone()],
    [providerTextDelta("done"), providerDone()],
  ];
  const host = await startServeHost(hostLayout.config, {
    env: { [TOKEN_ENV]: TOKEN },
    packages: () => [mockProvider(script as never)],
  });
  try {
    const url = `http://127.0.0.1:${host.port}${serveRoute("coding")}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const start = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        threadId: "approval-thread",
        runId: "run-1",
        state: {},
        messages: [{ id: "m1", role: "user", content: "write note" }],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    });
    assert.equal(start.status, 200);
    const startEvents = await eventsOf(start);
    const finish = startEvents.at(-1) as { outcome?: { type?: string; interrupts?: { id?: string }[] } } | undefined;
    assert.equal(finish?.outcome?.type, "interrupt");
    const interruptId = finish?.outcome?.interrupts?.[0]?.id;
    assert.equal(typeof interruptId, "string");
    assert.equal(existsSync(join(hostLayout.workspace, "note.txt")), false);
    const resume = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        threadId: "approval-thread",
        runId: "run-2",
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
        resume: [{ interruptId, status: "resolved", payload: { outcome: "allow_once" } }],
      }),
    });
    assert.equal(resume.status, 200);
    assert.equal((await eventsOf(resume)).at(-1)?.type, "RUN_FINISHED");
    assert.equal(existsSync(join(hostLayout.workspace, "note.txt")), true);
  } finally {
    await host.close();
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

function slowPackages() {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      start();
      await Promise.race([
        held,
        new Promise<void>((_, reject) => {
          request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      ]);
      yield providerTextDelta("slow done");
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@prism-agent/slow-serve-provider",
    version: "0.0.0",
    requires: { api: 4 },
    setup(prism) {
      prism.providers.register(provider);
    },
  })();
  return { packages: [host], started, release: () => release() };
}

test("reference_serve_drains_on_sigterm", async () => {
  const hostLayout = layout({ port: 0, keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice" }] });
  const slow = slowPackages();
  const signals = new EventEmitter();
  const out = capture();
  const command = serveCommand({ command: "serve", config: hostLayout.path, port: 0 }, out.io, {
    env: { [TOKEN_ENV]: TOKEN },
    packages: slow.packages,
    signals,
    exit: () => assert.fail("one signal must not force an exit"),
  });
  try {
    const deadline = Date.now() + 10_000;
    while (!out.errors.some((line) => line.includes("listening on"))) {
      if (Date.now() > deadline) throw new Error(`serve command did not report a listener: ${out.errors.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out.errors.join("\n"));
    assert.ok(match, out.errors.join("\n"));
    const base = `http://127.0.0.1:${Number(match[1])}`;
    const response = await runAgent(base, TOKEN, "coding", "drain-thread", "drain-run");
    assert.equal(response.status, 200);
    await slow.started;
    const body = response.text();
    signals.emit("SIGTERM");
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
    slow.release();
    const events = (await body)
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { type?: string });
    assert.equal(events.at(-1)?.type, "RUN_FINISHED");
    assert.equal(await command, 0);
    assert.deepEqual(JSON.parse(out.lines.at(-1) ?? "null"), { type: "prism-agent.exit", code: 0 });
  } finally {
    slow.release();
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});

test("serve_command_parses_and_exits_0_when_stopped", async () => {
  assert.deepEqual(parseArgs(["serve", "--config", "x.json", "--port", "0"]), { command: "serve", config: "x.json", port: 0 });
  assert.throws(() => parseArgs(["serve", "--port", "abc"]), UsageError);
  assert.throws(() => parseArgs(["serve", "--agent", "coding"]), UsageError);
  assert.throws(() => parseArgs(["run", "--port", "8787", "hi"]), UsageError);

  const hostLayout = layout({ port: 0, keys: [{ key: `env:${TOKEN_ENV}`, tenantId: "acme", userId: "alice" }] });
  let release: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signals = new EventEmitter();
  try {
    const out = capture();
    const pending = serveCommand({ command: "serve", config: hostLayout.path, port: 0 }, out.io, {
      env: { [TOKEN_ENV]: TOKEN },
      packages: testPackages()(),
      stopped,
      signals,
      exit: () => assert.fail("one signal must not force an exit"),
    });
    const deadline = Date.now() + 10_000;
    while (!out.errors.some((line) => line.includes("listening on"))) {
      if (Date.now() > deadline) throw new Error(`serve command did not report a listener: ${out.errors.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out.errors.join("\n"));
    assert.ok(match, out.errors.join("\n"));
    const port = Number(match[1]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
    release();
    assert.equal(await pending, 0);
    assert.deepEqual(JSON.parse(out.lines.at(-1) ?? "null"), { type: "prism-agent.exit", code: 0 });
    assert.equal(signals.listenerCount("SIGTERM"), 0);
  } finally {
    rmSync(hostLayout.root, { recursive: true, force: true });
  }
});
