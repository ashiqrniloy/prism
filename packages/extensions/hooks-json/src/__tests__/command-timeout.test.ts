/**
 * Plan 259 Task 7 (ext-policy H3): a command hook's timeout bounds the turn, the whole process group is killed, and
 * the run's abort reaches the hook. POSIX only: the group kill is `process.kill(-pid)`.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerToolCallDelta,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type CommandHookHandler, type HooksJsonConfig, type HooksWarning, hooksJson, runCommandHandler } from "../index.js";

const posix = process.platform !== "win32";
const input = { event: "PreToolUse", sessionId: "s", runId: "r", payload: { tool_name: "write" } };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 40 && alive(pid); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  return !alive(pid);
}

/** A bash hook that starts a background `sleep`, writes its pid, then runs `tail`. */
function forkingHook(pidFile: string, tail: string, timeout: number): CommandHookHandler {
  return { type: "command", command: "bash", args: ["-c", `sleep 30 & echo $! > '${pidFile}'; ${tail}`], timeout };
}

async function pidFrom(file: string): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no pid in ${file}`);
}

describe.skipIf(!posix)("hooks-json command timeout and abort", () => {
  it("hook_timeout_returns_on_the_timer", async () => {
    const started = performance.now();
    const outcome = await runCommandHandler({ type: "command", command: "bash", args: ["-c", "sleep 6 & wait"], timeout: 1 }, input);
    const elapsed = performance.now() - started;
    expect(outcome.timedOut).toBe(true);
    expect(outcome.blocked).toBe(false);
    expect(elapsed).toBeLessThan(1_500);
  });

  it("hook_timeout_kills_grandchildren", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-hooks-timeout-"));
    try {
      const pidFile = join(dir, "pid");
      const outcome = await runCommandHandler(forkingHook(pidFile, "wait", 1), input);
      expect(outcome.timedOut).toBe(true);
      const pid = await pidFrom(pidFile);
      expect(await gone(pid)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hook_abort_kills_the_group_and_takes_no_decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-hooks-abort-"));
    try {
      const pidFile = join(dir, "pid");
      const deny = JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "late deny" } });
      const controller = new AbortController();
      const handler = forkingHook(pidFile, `sleep 2; printf '%s' '${deny}'`, 60);
      const started = performance.now();
      const pending = runCommandHandler(handler, input, { signal: controller.signal });
      const pid = await pidFrom(pidFile);
      setTimeout(() => controller.abort(), 100);
      const outcome = await pending;
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(outcome).toMatchObject({ failed: true, blocked: false, reason: "aborted", timedOut: false });
      expect(await gone(pid)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an aborted signal spawns nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await runCommandHandler({ type: "command", command: "bash", args: ["-c", "exit 2"] }, input, {
      signal: controller.signal,
    });
    expect(outcome).toMatchObject({ failed: true, blocked: false, reason: "aborted" });
  });

  it("the run's abort reaches a PreToolUse hook through the agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-hooks-run-abort-"));
    try {
      const pidFile = join(dir, "pid");
      const deny = JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "late deny" } });
      const warnings: HooksWarning[] = [];
      const hooks = hooksJson({
        allowCommands: "all",
        onWarning: (warning) => void warnings.push(warning),
        config: {
          PreToolUse: [{ matcher: "write", hooks: [forkingHook(pidFile, `sleep 2; printf '%s' '${deny}'`, 60)] }],
        } as HooksJsonConfig,
      });
      let turns = 0;
      const provider: ModelProvider = {
        id: "mock",
        async *generate() {
          turns += 1;
          if (turns === 1) yield providerToolCallDelta({ index: 0, id: "call_1", name: "write", argumentsText: "{}" });
          else yield providerTextDelta("done");
          yield providerDone();
        },
      };
      const write: ToolDefinition = {
        name: "write",
        execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: "written" }),
      };
      const agent = await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [providerPackage("test-provider", [provider]), hooks],
        tools: { add: [write] },
      });
      const controller = new AbortController();
      const session = await agent.session({ id: "abort-hook", create: true });
      const started = performance.now();
      const running = session.run("write it", { signal: controller.signal });
      const pid = await pidFrom(pidFile);
      setTimeout(() => controller.abort(), 100);
      const result = await running;
      expect(performance.now() - started).toBeLessThan(1_500);
      expect(result.status).not.toBe("completed");
      expect(warnings.some((warning) => warning.code === "handler_failed" && warning.message === "aborted")).toBe(true);
      expect(await gone(pid)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
