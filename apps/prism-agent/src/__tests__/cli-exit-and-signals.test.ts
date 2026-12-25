import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { definePackage, type PackageInstance } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import { resumeCommand } from "../cli/resume.js";
import { runCommand } from "../cli/run.js";
import { mockPackages } from "../scenarios/mock-seam.js";

mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

const MODEL = { provider: "mock", model: "m", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
const BIN = join(dirname(fileURLToPath(import.meta.url)), "../../bin/prism-agent.ts");

function layout(extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-signals-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  spawnSync("git", ["init", "-q"], { cwd: workspace, timeout: 10_000 });
  const config = join(root, "prism-agent.json");
  const storePath = join(root, "sessions.db");
  writeFileSync(
    config,
    JSON.stringify({
      models: { orchestrator: MODEL, coding: MODEL, research: MODEL },
      storePath,
      workspace,
      approval: "ask",
      web: { backend: "obscura" },
      ...extra,
    }),
  );
  return { root, workspace, config, storePath };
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

const parsed = (lines: readonly string[]) => lines.map((line) => JSON.parse(line) as { type?: string; code?: number });

/**
 * A `wait` tool that parks until the run's signal aborts (or `release` is called), and a dispose
 * spy. `started` resolves when the model's call reaches the tool.
 */
function waitProbe(options: { ignoreAbort?: boolean } = {}) {
  let markStarted: () => void = () => undefined;
  let release: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = { disposed: false, started, release };
  const probe = definePackage({
    name: "@acme/wait-probe",
    version: "1.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.onDispose(() => {
        state.disposed = true;
      });
      prism.tools.register({
        name: "wait",
        description: "Waits.",
        effects: [],
        parameters: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, context) {
          markStarted();
          await new Promise<void>((resolve) => {
            void released.then(resolve);
            if (!options.ignoreAbort) context.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { toolCallId: context.toolCallId, name: "wait", value: "waited" };
        },
      });
    },
  })();
  const provider = mockProvider([
    [providerToolCall(toolCallContent("w1", "wait", {})), providerDone()],
    [providerTextDelta("done"), providerDone()],
  ]);
  return { state, packages: [probe, provider] as readonly PackageInstance[] };
}

test("large_stream_ends_with_exit_line_through_slow_reader", async () => {
  const host = layout();
  try {
    for (let run = 0; run < 5; run += 1) {
      const child = spawn(process.execPath, [BIN, "run", "--agent", "orchestrator", "--config", host.config, "big"], {
        env: { ...process.env, PRISM_AGENT_MOCK: "large-text" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      // The reader starts late, so the pipe fills and the writer must wait on `drain`.
      child.stdout.pause();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stdout.resume();
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const status = await new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
      const out = Buffer.concat(chunks).toString("utf8");
      assert.ok(out.length > 3_000_000, `stream is ${out.length} bytes`);
      const lines = out.split("\n").filter((line) => line.length > 0);
      assert.deepEqual(JSON.parse(lines.at(-1) ?? "null"), { type: "prism-agent.exit", code: 0 }, `run ${run}: ${stderr}`);
      assert.equal(status, 0, stderr);
    }
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 120_000);

test("sigint_aborts_run_disposes_and_exits_130", async () => {
  const host = layout({ approval: "auto", allowUnsandboxedAuto: true, recovery: {} });
  const signals = new EventEmitter();
  const { state, packages } = waitProbe();
  try {
    const out = capture();
    const pending = runCommand({ command: "run", agent: "coding", config: host.config, session: "sig", prompt: "wait" }, out.io, {
      packages,
      signals,
      exit: () => assert.fail("one signal must not force an exit"),
    });
    await state.started;
    signals.emit("SIGINT");
    assert.equal(await pending, 130);
    assert.deepEqual(parsed(out.lines).at(-1), { type: "prism-agent.exit", code: 130 });
    assert.equal(state.disposed, true, "agent.dispose ran");
    assert.equal(signals.listenerCount("SIGINT"), 0, "listeners removed");
    const ledger = createSqlitePersistence({ filename: host.storePath });
    try {
      const runs = await ledger.queryRuns({ sessionId: "sig" });
      // The kernel abort path records `aborted`; before, the row stayed `running`.
      assert.equal(runs.items[0]?.status, "aborted");
    } finally {
      ledger.close?.();
    }
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 60_000);

test("sigterm_exits_143", async () => {
  const host = layout({ approval: "auto", allowUnsandboxedAuto: true });
  const signals = new EventEmitter();
  const { state, packages } = waitProbe();
  try {
    const out = capture();
    const pending = runCommand({ command: "run", agent: "coding", config: host.config, prompt: "wait" }, out.io, { packages, signals });
    await state.started;
    signals.emit("SIGTERM");
    assert.equal(await pending, 143);
    assert.deepEqual(parsed(out.lines).at(-1), { type: "prism-agent.exit", code: 143 });
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 60_000);

test("second_signal_exits_immediately", async () => {
  const host = layout({ approval: "auto", allowUnsandboxedAuto: true });
  const signals = new EventEmitter();
  // The tool ignores the abort, so the first signal alone cannot end the command.
  const { state, packages } = waitProbe({ ignoreAbort: true });
  const exits: number[] = [];
  try {
    const out = capture();
    const pending = runCommand({ command: "run", agent: "coding", config: host.config, prompt: "wait" }, out.io, {
      packages,
      signals,
      exit: (code) => exits.push(code),
    });
    await state.started;
    signals.emit("SIGINT");
    const written = out.lines.length;
    signals.emit("SIGTERM");
    assert.deepEqual(exits, [130], "the second signal exits with the first signal's code");
    assert.equal(out.lines.length, written, "no output before the forced exit");
    state.release();
    await pending;
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 60_000);

test("unexpected_error_writes_exit_line_1", async () => {
  const host = layout();
  try {
    const out = capture();
    // A session id with no stored session is not a start error: it surfaces from the kernel as a plain Error.
    const code = await resumeCommand(
      { command: "resume", agent: "coding", config: host.config, session: "no-such-session", decisions: [] },
      out.io,
      { packages: mockPackages("text") },
    );
    assert.equal(code, 1, out.errors.join("\n"));
    assert.deepEqual(parsed(out.lines).at(-1), { type: "prism-agent.exit", code: 1 });
    assert.ok(out.errors.length > 0);
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 60_000);

test("resumed_research_run_is_verified", async () => {
  const host = layout();
  const save = definePackage({
    name: "@acme/save-probe",
    version: "1.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.tools.register({
        name: "probe_save",
        description: "Saves the report.",
        effects: ["write"],
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "probe_save", value: "saved" }),
      });
    },
  });
  try {
    const first = capture();
    const suspended = await runCommand(
      { command: "run", agent: "research", config: host.config, session: "cite-resume", prompt: "cite" },
      first.io,
      { packages: [save(), mockProvider([[providerToolCall(toolCallContent("s1", "probe_save", {})), providerDone()]])] },
    );
    assert.equal(suspended, 3, first.errors.join("\n"));
    const pending = parsed(first.lines) as { interruption?: { pendingDecisions?: { approvalId?: string }[] } }[];
    const approvalId = pending.flatMap((event) => event.interruption?.pendingDecisions ?? [])[0]?.approvalId;
    assert.ok(approvalId);
    const second = capture();
    const code = await resumeCommand(
      {
        command: "resume",
        agent: "research",
        config: host.config,
        session: "cite-resume",
        decisions: [{ approvalId, outcome: "allow_once" }],
      },
      second.io,
      { packages: [save(), ...mockPackages("cite-fail")] },
    );
    assert.equal(code, 4, second.errors.join("\n"));
    assert.deepEqual(parsed(second.lines).at(-1), { type: "prism-agent.exit", code: 4 });
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
}, 60_000);
