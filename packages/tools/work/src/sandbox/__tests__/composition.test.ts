import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import {
  createWorkComposition,
  DEFAULT_WORK_SANDBOX_ENV,
  WORK_SANDBOX_IMAGE,
  type WorkSandbox,
  type WorkSandboxCapabilities,
  WorkSandboxError,
  type WorkSandboxExecFileRequest,
} from "../index.js";

const isolated: WorkSandboxCapabilities = {
  workspaceCoherent: true,
  filesystemIsolated: true,
  networkIsolated: true,
  processIsolated: true,
  privilegeIsolated: false,
  egressRestricted: true,
};

const context: ToolExecutionContext = { sessionId: "s1", runId: "r1", toolCallId: "tc1" };

function fakeSandbox(overrides: Partial<WorkSandbox> = {}): WorkSandbox & { calls: WorkSandboxExecFileRequest[] } {
  const calls: WorkSandboxExecFileRequest[] = [];
  const sandbox: WorkSandbox & { calls: WorkSandboxExecFileRequest[] } = {
    capabilities: isolated,
    root: "/workspace",
    calls,
    async execFile(request) {
      calls.push(request);
      return { exitCode: 0 };
    },
    async readFile() {
      return new Uint8Array();
    },
    async writeFile() {},
    ...overrides,
  };
  return sandbox;
}

describe("createWorkComposition", () => {
  it("exposes office tools and work_exec without token env keys", async () => {
    const sandbox = fakeSandbox();
    const { tools, composition } = createWorkComposition({ sandbox });
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes("office_generate"));
    assert.ok(names.includes("work_exec"));
    assert.equal(
      Object.keys(composition.env).some((key) => key.startsWith("M365_") || key.startsWith("GOOGLE_")),
      false,
    );
    assert.deepEqual(DEFAULT_WORK_SANDBOX_ENV, {});
    assert.equal(composition.capabilities.networkIsolated, true);

    const exec = tools.find((tool) => tool.name === "work_exec")!;
    const result = await exec.execute({ file: "python3", args: ["-c", "import docx"] }, context);
    assert.equal((result.value as { exitCode: number }).exitCode, 0);
    assert.equal(sandbox.calls[0]?.file, "python3");
    assert.equal(sandbox.calls[0]?.env?.M365_ACCESSTOKEN, undefined);
  });

  it("copies sandbox capabilities and never invents networkIsolated", () => {
    const open = fakeSandbox({
      capabilities: { ...isolated, networkIsolated: false, egressRestricted: false },
    });
    assert.equal(createWorkComposition({ sandbox: open }).composition.capabilities.networkIsolated, false);
    assert.equal(
      createWorkComposition({ sandbox: fakeSandbox({ capabilities: undefined }) }).composition.capabilities.networkIsolated,
      false,
    );
  });

  it("refuses token env keys on construct and exec", async () => {
    const sandbox = fakeSandbox();
    assert.throws(() => createWorkComposition({ sandbox, env: { M365_ACCESSTOKEN: "secret" } }), WorkSandboxError);
    const { composition } = createWorkComposition({ sandbox });
    await assert.rejects(
      () => composition.execFile({ file: "python3", args: [], env: { GOOGLE_ACCESS_TOKEN: "secret" } }),
      WorkSandboxError,
    );
  });

  it("injects a private LibreOffice profile and refuses sockets", async () => {
    const sandbox = fakeSandbox();
    const { composition } = createWorkComposition({ sandbox });
    await composition.execFile({ file: "/usr/bin/soffice", args: ["--version"] });
    assert.equal(sandbox.calls[0]?.args[0], "-env:UserInstallation=file:///tmp/lo-profile");
    await assert.rejects(() => composition.execFile({ file: "soffice", args: ["--accept=socket,host=0,port=2002;urp"] }), /macro\/socket/);
  });
});

describe("WORK_SANDBOX_IMAGE", () => {
  it("is a digest-pinned name@sha256 fixture", () => {
    assert.match(WORK_SANDBOX_IMAGE, /^[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/);
  });
});

describe("work_exec output, abort and timeout (plan 251 Task 6)", () => {
  function execTool(sandbox: WorkSandbox, exec?: { maxOutputBytes?: number; timeoutMs?: number }) {
    const { tools } = createWorkComposition({ sandbox, ...(exec ? { exec } : {}) });
    return tools.find((tool) => tool.name === "work_exec")!;
  }
  const text = (result: { content?: readonly unknown[] }) => (result.content?.[0] as { text: string } | undefined)?.text;

  it("work_exec_returns_output", async () => {
    const sandbox = fakeSandbox({
      async execFile(request) {
        request.onData?.(new TextEncoder().encode('{"sheets":1}'));
        return { exitCode: 0 };
      },
    });
    const result = await execTool(sandbox).execute({ file: "python3", args: ["read.py"] }, context);
    assert.equal(result.error, undefined);
    assert.equal(text(result), '{"sheets":1}');
    assert.deepEqual(result.value, { exitCode: 0, truncated: false });
    assert.equal(result.metadata?.trust, "untrusted_external");
  });

  it("non_zero_exit_is_a_normal_result", async () => {
    const sandbox = fakeSandbox({
      async execFile(request) {
        request.onData?.(new TextEncoder().encode("Traceback: boom"));
        return { exitCode: 2 };
      },
    });
    const result = await execTool(sandbox).execute({ file: "python3", args: [] }, context);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.value, { exitCode: 2, truncated: false });
    assert.equal(text(result), "Traceback: boom");
  });

  it("output_is_capped_and_flagged", async () => {
    const sandbox = fakeSandbox({
      async execFile(request) {
        for (let i = 0; i < 100; i += 1) request.onData?.(new Uint8Array(1024).fill(0x61));
        return { exitCode: 0 };
      },
    });
    const result = await execTool(sandbox, { maxOutputBytes: 1024 }).execute({ file: "python3", args: [] }, context);
    assert.equal(new TextEncoder().encode(text(result)).byteLength, 1024);
    assert.deepEqual(result.value, { exitCode: 0, truncated: true });
  });

  it("invalid_utf8_is_replaced", async () => {
    const sandbox = fakeSandbox({
      async execFile(request) {
        request.onData?.(new Uint8Array([0x6f, 0x6b, 0xff]));
        return { exitCode: 0 };
      },
    });
    const result = await execTool(sandbox).execute({ file: "python3", args: [] }, context);
    assert.equal(text(result), "ok�");
  });

  it("abort_reaches_the_sandbox", async () => {
    const run = new AbortController();
    let seen: AbortSignal | undefined;
    const sandbox = fakeSandbox({
      execFile(request) {
        seen = request.signal;
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("sandbox operation aborted")), { once: true });
          queueMicrotask(() => run.abort());
        });
      },
    });
    const result = await execTool(sandbox).execute({ file: "python3", args: [] }, { ...context, signal: run.signal });
    assert.equal(seen?.aborted, true);
    assert.match(result.error?.message ?? "", /^work_exec aborted/);
  });

  it("timeout_is_passed_and_reported", async () => {
    const seen: WorkSandboxExecFileRequest[] = [];
    const sandbox = fakeSandbox({
      async execFile(request) {
        seen.push(request);
        throw new Error("Docker CLI timed out after 120000ms");
      },
    });
    const result = await execTool(sandbox).execute({ file: "python3", args: [] }, context);
    assert.equal(seen[0]?.timeout, 120_000);
    assert.match(result.error?.message ?? "", /^work_exec timed out after 120000ms/);
  });

  it("tool_enforces_the_timeout_when_the_sandbox_ignores_it", async () => {
    const sandbox = fakeSandbox({
      execFile(request) {
        return new Promise((resolve) => request.signal?.addEventListener("abort", () => resolve({ exitCode: null }), { once: true }));
      },
    });
    const result = await execTool(sandbox, { timeoutMs: 20 }).execute({ file: "python3", args: [] }, context);
    assert.equal(result.error?.message, "work_exec timed out after 20ms");
  });

  it("refuses_non_integer_bounds", () => {
    assert.throws(() => createWorkComposition({ sandbox: fakeSandbox(), exec: { maxOutputBytes: 0 } }), WorkSandboxError);
    assert.throws(() => createWorkComposition({ sandbox: fakeSandbox(), exec: { timeoutMs: 1.5 } }), WorkSandboxError);
  });
});
