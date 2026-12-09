/**
 * Plan 242 Task 5: `sandbox: "e2b"` builds from config with an `e2b.apiKey` ref, checks paths
 * lexically against `/workspace`, and is closed on agent dispose.
 *
 * The optional `e2b` peer is not installed in this repo, so `createE2BSandbox` is wrapped through
 * Bun's module mock: while `fake` is set, a call without a client gets the fake one. With `fake`
 * unset the wrapper is the real function, so other suites in the same process see no change.
 */
import { afterEach, describe, it, mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { CreateE2BSandboxOptions, E2BClient, E2BSandboxInstance } from "../security/e2b-sandbox.js";
import * as e2bModule from "../security/e2b-sandbox.js";

const realCreate = e2bModule.createE2BSandbox;
let fake: { client: E2BClient; options: CreateE2BSandboxOptions[] } | undefined;
mock.module("../security/e2b-sandbox.js", () => ({
  ...e2bModule,
  createE2BSandbox: (options: CreateE2BSandboxOptions) => {
    if (fake === undefined || options.client !== undefined) return realCreate(options);
    fake.options.push(options);
    return realCreate({ ...options, client: fake.client });
  },
}));
const { default: toolsCoding, selectCodingSandbox } = await import("../index.js");

function fakeClient(calls: string[]): E2BClient {
  const instance = (): E2BSandboxInstance => ({
    sandboxId: "sbx_task5",
    commands: {
      run: async (cmd) => {
        calls.push(`run:${cmd}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      kill: async () => true,
    },
    kill: async () => {
      calls.push("kill");
      return true;
    },
    getInfo: async () => ({ sandboxId: "sbx_task5", state: "running", metadata: {} }),
  });
  return {
    Sandbox: {
      create: async () => instance(),
      connect: async () => instance(),
      getInfo: async (id) => ({ sandboxId: id, state: "running", metadata: {} }),
      pause: async () => true,
      kill: async () => true,
    },
  };
}

const dirs: string[] = [];
const ENV = "PRISM_TEST_E2B_KEY_TASK5";
const KEY = "e2b_s3cr3t_task5_value";
afterEach(async () => {
  fake = undefined;
  delete process.env[ENV];
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-e2b-task5-"));
  dirs.push(dir);
  return dir;
}

function notesText(agent: { inspect(): { statusNotes: readonly { message: string }[] } }): string {
  return JSON.stringify(agent.inspect().statusNotes);
}

describe("tools-coding e2b backend from config", () => {
  it("e2b_api_key_must_be_a_ref", async () => {
    const root = await tempRoot();
    const error = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, sandbox: "e2b", e2b: { apiKey: KEY } })],
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof Error, "a literal key fails the load");
    assert.match(error.message, /e2b|apiKey|ref/i);
    assert.equal(error.message.includes(KEY), false, "the literal is never echoed");
  });

  it("e2b_without_api_key_fails_closed_naming_the_field", async () => {
    const root = await tempRoot();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root, sandbox: "e2b" })] });
    try {
      assert.equal(
        agent.tools.some((tool) => tool.name === "shell"),
        false,
      );
      assert.match(notesText(agent), /e2b\.apiKey/);
    } finally {
      await agent.dispose();
    }
  });

  it("e2b_backend_builds_with_a_ref", async () => {
    const root = await tempRoot();
    process.env[ENV] = KEY;
    const calls: string[] = [];
    fake = { client: fakeClient(calls), options: [] };
    const provider = mockProvider(
      [
        [
          providerToolCall(toolCallContent("c1", "read", { path: "../etc/passwd" })),
          providerToolCall(toolCallContent("c2", "read", { path: "src/a.ts" })),
          providerDone(),
        ],
        [providerTextDelta("ok"), providerDone()],
      ],
      { id: "mock" },
    );
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      ownership: { tenantId: "local" },
      packages: [provider, toolsCoding({ root, sandbox: "e2b", e2b: { apiKey: `env:${ENV}`, template: "base" } })],
      hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    });
    try {
      assert.equal(fake.options.length, 1);
      assert.equal(fake.options[0]?.apiKey, KEY, "the resolved key reaches createE2BSandbox");
      assert.equal(fake.options[0]?.template, "base");
      const names = agent.tools.map((tool) => tool.name);
      assert.ok(names.includes("shell") && names.includes("read"), `sandbox tools registered, got ${names.join(", ")}`);
      assert.equal(notesText(agent).includes(KEY), false, "the key never appears in a status note");
      assert.equal(JSON.stringify(agent.inspect()).includes(KEY), false, "nor in inspect()");
      // The hook checks `/workspace` lexically: a relative path passes, an escape is denied.
      const session = await agent.session({ id: "e2b-lexical", create: true });
      await session.run("read them");
      await session.close();
      const results = (await session.entries()).flatMap((entry) =>
        entry.kind === "message" && entry.message
          ? (entry.message.content as readonly { type: string; toolCallId?: string; error?: { code: string; message: string } }[]).filter(
              (block) => block.type === "tool_result",
            )
          : [],
      );
      const escape = results.find((block) => block.toolCallId === "c1");
      assert.equal(escape?.error?.code, "hook_denied");
      assert.match(escape?.error?.message ?? "", /outside coding roots \(\/workspace\)/);
      const inside = results.find((block) => block.toolCallId === "c2");
      assert.ok(inside !== undefined, "the inside read ran");
      assert.notEqual(inside.error?.code, "hook_denied", `the inside read is not hook-denied: ${JSON.stringify(inside)}`);
    } finally {
      await agent.dispose();
    }
  });

  it("e2b_adapter_is_closed_on_dispose", async () => {
    const root = await tempRoot();
    process.env[ENV] = KEY;
    const calls: string[] = [];
    fake = { client: fakeClient(calls), options: [] };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, sandbox: "e2b", e2b: { apiKey: `env:${ENV}` } })],
    });
    assert.equal(calls.includes("kill"), false);
    await agent.dispose();
    assert.equal(calls.includes("kill"), true, "the package-built sandbox is closed on dispose");
  });

  it("extra_roots_warn_with_a_container_backend", async () => {
    const root = await tempRoot();
    const extra = await tempRoot();
    process.env[ENV] = KEY;
    fake = { client: fakeClient([]), options: [] };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsCoding({ root, roots: [extra], sandbox: "e2b", e2b: { apiKey: `env:${ENV}` } })],
    });
    try {
      assert.ok(
        agent.inspect().statusNotes.some((note) => note.level === "warn" && /roots are not offered/.test(note.message)),
        notesText(agent),
      );
    } finally {
      await agent.dispose();
    }
  });

  it("select_reports_sandbox_containment_for_e2b", async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const selected = await selectCodingSandbox("e2b", { root, readOnly: false, e2b: { apiKey: KEY, client: fakeClient(calls) } });
    assert.equal(selected.toolRoot, "/workspace");
    assert.equal(selected.containment, "sandbox");
    assert.equal(typeof selected.close, "function");
    await selected.close?.();
    assert.ok(calls.includes("kill"));
  });
});
