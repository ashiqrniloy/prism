/**
 * Plan 258 Task 4: a foreground command's leftover background children are stopped, `delete`
 * refuses a workspace root, the file tools' events are published as package events, and
 * `requireReadBeforeWrite` is a config field.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type ProviderEvent,
  type ToolExecutionContext,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, {
  CODING_FILE_CHANGED_EVENT,
  CODING_PERMISSION_DENIED_EVENT,
  createDeleteTool,
  createShellTool,
  DELETE_ROOT_DENIED,
} from "../index.js";
import { createCodingEventListener } from "../package-events.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function ctx(sessionId = "s1"): ToolExecutionContext {
  return { toolCallId: "t1", sessionId, runId: "r1" } as ToolExecutionContext;
}

function text(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A provider that plays one tool call per turn across every session; `undefined` (or past the end) answers with text. */
function scripted(calls: readonly ({ readonly name: string; readonly args: JsonObject } | undefined)[]) {
  let index = 0;
  return providerPackage("gaps-provider", [
    {
      id: "mock",
      async *generate(): AsyncGenerator<ProviderEvent> {
        const call = calls[index++];
        if (call !== undefined) yield { type: "tool_call", call: toolCallContent(`c${index}`, call.name, call.args) };
        else yield providerTextDelta("ok");
        yield providerDone();
      },
    },
  ]);
}

async function agentWith(root: string, calls: Parameters<typeof scripted>[0], config: Record<string, unknown>, events: AgentEvent[]) {
  return await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    hooks: (hooks) =>
      hooks.on("package.event", (event) => {
        events.push(event);
      }),
    packages: [scripted(calls), toolsCoding({ root, guard: "off", ...config })],
  });
}

async function lastToolText(session: { messages(): Promise<readonly unknown[]> }): Promise<string> {
  const messages = (await session.messages()) as readonly { role?: string }[];
  return JSON.stringify(messages.filter((message) => message.role === "tool").at(-1));
}

describe.skipIf(process.platform === "win32")("leftover children of a foreground command", () => {
  it("foreground_background_child_is_stopped", async () => {
    const cwd = await tempDir("prism-gaps-shell-");
    const shell = createShellTool(cwd);
    const result = await shell.execute({ command: "sleep 30 & echo $!" }, ctx());
    const pid = Number(text(result).split("\n")[0]);
    assert.ok(Number.isInteger(pid) && pid > 0, text(result));
    assert.equal(result.error, undefined);
    assert.match(text(result), /\[1 background process stopped\]/);
    assert.equal(result.metadata?.stoppedProcesses, 1);
    const until = Date.now() + 3_000;
    while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(alive(pid), false, `pid ${pid} still alive`);
  });

  it("a_child_that_ignores_sigterm_is_killed", async () => {
    const cwd = await tempDir("prism-gaps-shell-");
    const shell = createShellTool(cwd);
    const result = await shell.execute({ command: "(trap '' TERM; sleep 30) & echo $!" }, ctx());
    const pid = Number(text(result).split("\n")[0]);
    assert.match(text(result), /background process(es)? stopped/);
    const until = Date.now() + 1_000;
    while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(alive(pid), false, `pid ${pid} still alive`);
  });

  it("a_command_with_no_children_adds_no_status", async () => {
    const cwd = await tempDir("prism-gaps-shell-");
    const result = await createShellTool(cwd).execute({ command: "echo hi" }, ctx());
    assert.equal(text(result), "hi\n");
    assert.equal(result.metadata?.stoppedProcesses, undefined);
  });
});

describe("delete refuses a workspace root", () => {
  it("delete_of_root_is_refused", async () => {
    const cwd = await tempDir("prism-gaps-delete-");
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, "a.txt"), "a");
    const result = await createDeleteTool(cwd).execute({ path: ".", recursive: true }, ctx());
    assert.equal(result.error?.message, DELETE_ROOT_DENIED);
    assert.ok(existsSync(join(cwd, ".git")) && existsSync(join(cwd, "a.txt")));
  });

  it("delete_of_root_by_absolute_path_is_refused", async () => {
    const cwd = await tempDir("prism-gaps-delete-");
    await writeFile(join(cwd, "a.txt"), "a");
    const result = await createDeleteTool(cwd).execute({ path: cwd, recursive: true }, ctx());
    assert.equal(result.error?.message, DELETE_ROOT_DENIED);
    assert.ok(existsSync(join(cwd, "a.txt")));
  });

  it("delete_of_a_nested_extra_root_and_a_skill_root_is_refused", async () => {
    const cwd = await tempDir("prism-gaps-delete-");
    const nested = join(cwd, "worktree");
    const skill = join(cwd, "skills", "demo");
    await mkdir(nested);
    await mkdir(skill, { recursive: true });
    const tool = createDeleteTool(cwd, { roots: [nested], readRoots: () => [skill] });
    assert.equal((await tool.execute({ path: "worktree", recursive: true }, ctx())).error?.message, DELETE_ROOT_DENIED);
    assert.equal((await tool.execute({ path: "skills/demo", recursive: true }, ctx())).error?.message, DELETE_ROOT_DENIED);
    assert.ok(existsSync(nested) && existsSync(skill));
  });

  it("a_link_to_the_root_is_deleted_as_the_link", async () => {
    const cwd = await tempDir("prism-gaps-delete-");
    await symlink(cwd, join(cwd, "self"));
    const result = await createDeleteTool(cwd).execute({ path: "self" }, ctx());
    assert.equal(result.error, undefined, text(result));
    assert.ok(existsSync(cwd));
  });

  it("a_subdirectory_still_deletes", async () => {
    const cwd = await tempDir("prism-gaps-delete-");
    await mkdir(join(cwd, "sub"));
    await writeFile(join(cwd, "sub", "x"), "x");
    const result = await createDeleteTool(cwd).execute({ path: "sub", recursive: true }, ctx());
    assert.equal(result.error, undefined, text(result));
    assert.equal(existsSync(join(cwd, "sub")), false);
  });
});

describe("package events and requireReadBeforeWrite", () => {
  it("file_changed_is_published_as_a_package_event", async () => {
    const root = await tempDir("prism-gaps-events-");
    const events: AgentEvent[] = [];
    const agent = await agentWith(root, [{ name: "write", args: { path: "src/a.txt", content: "secret body" } }], {}, events);
    try {
      const session = await agent.session({ id: "events", create: true });
      await session.run("go");
      const changed = events.flatMap((event) =>
        event.type === "package.event" && event.name === CODING_FILE_CHANGED_EVENT ? [event] : [],
      );
      assert.equal(changed.length, 1);
      assert.equal(changed[0]?.package, "@arnilo/prism-tools/coding");
      assert.deepEqual(changed[0]?.data, { path: join("src", "a.txt"), op: "write", toolCallId: "c1" });
      assert.ok(!JSON.stringify(changed).includes("secret body"));
    } finally {
      await agent.dispose();
    }
  });

  it("require_read_before_write_from_config_refuses_an_unread_write", async () => {
    const root = await tempDir("prism-gaps-rbw-");
    await writeFile(join(root, "a.txt"), "old\n");
    const events: AgentEvent[] = [];
    const agent = await agentWith(
      root,
      [
        { name: "write", args: { path: "a.txt", content: "new\n" } },
        { name: "read", args: { path: "a.txt" } },
        { name: "write", args: { path: "a.txt", content: "new\n" } },
      ],
      { requireReadBeforeWrite: true },
      events,
    );
    try {
      const session = await agent.session({ id: "rbw", create: true });
      await session.run("go");
      const messages = (await session.messages()) as readonly { role?: string }[];
      const results = messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message));
      assert.match(results[0] ?? "", /not read in this session/);
      assert.doesNotMatch(results[2] ?? "", /not read in this session/);
      assert.match(await lastToolText(session), /Successfully wrote/);
    } finally {
      await agent.dispose();
    }
  });

  it("a_read_in_one_session_does_not_unlock_another", async () => {
    const root = await tempDir("prism-gaps-rbw-");
    await writeFile(join(root, "a.txt"), "old\n");
    const agent = await agentWith(
      root,
      [{ name: "read", args: { path: "a.txt" } }, undefined, { name: "write", args: { path: "a.txt", content: "x" } }],
      { requireReadBeforeWrite: true },
      [],
    );
    try {
      // First session: read, then text. Second session: write, refused.
      await (await agent.session({ id: "one", create: true })).run("go");
      const two = await agent.session({ id: "two", create: true });
      await two.run("go");
      assert.match(await lastToolText(two), /not read in this session/);
    } finally {
      await agent.dispose();
    }
  });

  it("listener_relativizes_and_drops_paths_outside_the_roots", () => {
    const emitted: [string, JsonObject][] = [];
    const listener = createCodingEventListener(
      (name, data) => emitted.push([name, data]),
      () => ["/srv/app", "/srv/extra"],
    );
    listener({ type: "file_changed", path: "/srv/app/x/y.ts", op: "edit" });
    listener({ type: "file_changed", path: "/srv/extra/z", op: "delete", toolCallId: "t" });
    listener({ type: "file_changed", path: "/etc/passwd", op: "write" });
    listener({ type: "permission_denied", reason: "policy", toolName: "write" });
    assert.deepEqual(emitted, [
      [CODING_FILE_CHANGED_EVENT, { path: join("x", "y.ts"), op: "edit" }],
      [CODING_FILE_CHANGED_EVENT, { path: "z", op: "delete", toolCallId: "t" }],
      [CODING_PERMISSION_DENIED_EVENT, { reason: "policy", toolName: "write" }],
    ]);
  });
});
