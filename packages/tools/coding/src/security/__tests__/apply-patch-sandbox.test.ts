// `apply_patch` over the sandbox operations, with the real scripts run by the host's `/bin/sh`.
import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createSandboxCodingTools, type DisposableSandbox } from "../index.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "patch-sandbox-")));
});
afterEach(async () => {
  await chmod(join(root, "locked"), 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

function shellSandbox(supportsStdin: boolean): DisposableSandbox {
  return {
    id: "sh",
    supportsStdin,
    execFile: ({ file, args, cwd, onData, stdin }: Parameters<DisposableSandbox["execFile"]>[0]) =>
      new Promise((resolve, reject) => {
        const child = spawn(file, [...args], { cwd });
        child.stdout.on("data", (data: Buffer) => onData?.(data));
        child.on("error", reject);
        child.on("close", (exitCode) => resolve({ exitCode }));
        child.stdin.end(stdin);
      }),
    close: async () => undefined,
  } as unknown as DisposableSandbox;
}

const change = (name: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-one\n+two\n`;
const ctx: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: "t" };
function patchTool(stdin = true) {
  const tool = createSandboxCodingTools(root, { workspaceMode: "sandbox", sandbox: shellSandbox(stdin), workspaceRoot: root }).find(
    ({ name }) => name === "apply_patch",
  );
  assert.ok(tool);
  return async (patch: string) => tool.execute({ patch }, ctx);
}

for (const stdin of [true, false]) {
  test(`modify, add and delete apply in a sandbox ${stdin ? "over stdin" : "over argv"}`, async () => {
    await writeFile(join(root, "a"), "one\r\n", { mode: 0o751 });
    await writeFile(join(root, "b"), "one\n");
    const result = await patchTool(stdin)(
      `${change("a")}--- a/b\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n--- /dev/null\n+++ b/x/y/z\n@@ -0,0 +1 @@\n+new\n`,
    );
    assert.equal(result.error, undefined);
    assert.equal(await readFile(join(root, "a"), "utf8"), "two\r\n");
    assert.equal((await stat(join(root, "a"))).mode & 0o777, 0o751);
    await assert.rejects(stat(join(root, "b")), /ENOENT/);
    assert.equal(await readFile(join(root, "x/y/z"), "utf8"), "new\n");
  });
}

test("a failed sandbox write restores bytes and mode", async () => {
  await writeFile(join(root, "a"), "one\n", { mode: 0o751 });
  await mkdir(join(root, "locked"));
  await writeFile(join(root, "locked/z"), "one\n");
  await chmod(join(root, "locked"), 0o555);
  const result = await patchTool()(`${change("a")}--- /dev/null\n+++ b/c\n@@ -0,0 +1 @@\n+new\n${change("locked/z")}`);
  assert.match(String(result.error?.message), /locked\/z failed.*Every file already written was restored/);
  assert.equal(await readFile(join(root, "a"), "utf8"), "one\n");
  assert.equal((await stat(join(root, "a"))).mode & 0o777, 0o751);
  await assert.rejects(stat(join(root, "c")), /ENOENT/);
});

test("sandbox snapshots see links, aliases, missing files and directories", async () => {
  await mkdir(join(root, "d"));
  await writeFile(join(root, "d/a"), "one\n");
  await symlink("d", join(root, "alias"));
  await symlink("d/a", join(root, "ln"));
  await link(join(root, "d/a"), join(root, "hard"));
  const patch = patchTool();
  const add = (name: string) => `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+new\n`;
  for (const other of ["alias/a", "ln", "hard"])
    assert.match(String((await patch(change("d/a") + change(other))).error?.message), /one file twice/, other);
  assert.match(String((await patch(add("d/n") + add("alias/n"))).error?.message), /one file twice/);
  assert.match(String((await patch("--- a/ln\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n")).error?.message), /symbolic link/);
  assert.match(String((await patch(change("gone"))).error?.message), /gone does not exist/);
  assert.match(String((await patch(add("hard"))).error?.message), /already exists/);
  assert.match(String((await patch(change("d"))).error?.message), /failed to read/);
  assert.equal(await readFile(join(root, "d/a"), "utf8"), "one\n");
});
