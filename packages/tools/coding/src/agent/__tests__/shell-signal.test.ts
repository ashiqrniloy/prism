import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { createShellTool } from "../shell.js";

let counter = 0;
function ctx(signal?: AbortSignal): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: `tc-${counter++}`, signal };
}

function textOf(r: ToolResult): string {
  const block = r.content?.[0];
  return block && block.type === "text" ? block.text : "";
}

async function withCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "shell-signal-"));
  try {
    await fn(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Probe p6.ts (plan 258 Task 1): `kill -SEGV $$` returned `(no output)` with no error.
test("signal_kill_is_an_error_result", async () => {
  await withCwd(async (cwd) => {
    const r = await createShellTool(cwd).execute({ command: "echo before; kill -SEGV $$" }, ctx());
    assert.equal(r.error?.message, "Command killed by SIGSEGV");
    assert.match(textOf(r), /^before\n[\s\S]*\[Command killed by SIGSEGV\]$/);
    assert.equal(r.metadata?.exitCode, null);
    assert.equal(r.metadata?.signal, "SIGSEGV");
  });
});

test("signal_kill_without_output_names_the_signal", async () => {
  await withCwd(async (cwd) => {
    const r = await createShellTool(cwd).execute({ command: "kill -KILL $$" }, ctx());
    assert.equal(r.error?.message, "Command killed by SIGKILL");
    assert.equal(textOf(r), "[Command killed by SIGKILL]");
  });
});

test("nonzero_exit_keeps_todays_result", async () => {
  await withCwd(async (cwd) => {
    const r = await createShellTool(cwd).execute({ command: "echo hi; exit 3" }, ctx());
    assert.equal(r.error, undefined);
    assert.match(textOf(r), /hi[\s\S]*\[Command exited with code 3\]/);
    assert.equal(r.metadata?.exitCode, 3);
    assert.equal(r.metadata?.signal, undefined);
  });
});

test("abort_and_timeout_keep_their_messages", async () => {
  await withCwd(async (cwd) => {
    const tool = createShellTool(cwd);
    const timedOut = await tool.execute({ command: "sleep 5", timeout: 1 }, ctx());
    assert.equal(timedOut.error?.message, "Command timed out after 1 seconds");
    assert.equal(timedOut.metadata?.signal, undefined);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const aborted = await tool.execute({ command: "sleep 5" }, ctx(ac.signal));
    assert.equal(aborted.error?.message, "Command aborted");
    assert.equal(aborted.metadata?.signal, undefined);
  });
});
