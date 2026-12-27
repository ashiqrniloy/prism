import { afterEach, beforeEach, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Agent, createAgent, createMemorySessionStore, definePackage, type JsonObject } from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import toolsCoding, { type CodingCheckpointService, type ToolsCodingConfig } from "../index.js";

let root: string, dir: string, base: string;
let agent: Agent | undefined;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "coding-history-"));
  root = join(base, "repo");
  dir = join(base, "private");
  await mkdir(root);
});
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
  await rm(base, { recursive: true, force: true });
});

async function run(calls: [string, JsonObject][], config: Partial<ToolsCodingConfig> = {}) {
  let service!: CodingCheckpointService;
  const probe = definePackage({
    name: "checkpoint-probe",
    version: "1.0.0",
    requires: { api: 4 },
    setup(prism) {
      if (config.checkpoints?.enabled !== false) {
        const found = prism.services.consume<CodingCheckpointService>("coding.checkpoints");
        assert.ok(found);
        service = found;
      }
    },
  });
  const provider = mockProvider(
    [
      ...calls.map(([name, args], i) => [providerToolCall(toolCallContent(`c${i}`, name, args)), providerDone()]),
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    host: { ui: createScriptedHostUi({ confirm: true }).ui },
    slots: { store: createMemorySessionStore() },
    packages: [provider, toolsCoding({ root, checkpoints: { dir }, shell: { enabled: false }, guard: "off", ...config }), probe],
  });
  const session = await agent.session({ id: "s", create: true });
  await session.run("go");
  return { agent, service, session };
}
function write(path: string, content: string): [string, JsonObject] {
  return ["write", { path, content }];
}

test("rewind_restores_bytes_and_mode_of_an_edit", async () => {
  const path = join(root, "a");
  await writeFile(path, "one\r\n", { mode: 0o751 });
  const { service, agent } = await run([["edit", { path: "a", edits: [{ oldText: "one", newText: "two" }] }]]);
  assert.equal(await readFile(path, "utf8"), "two\r\n");
  const [entry] = await service.list("s");
  assert.ok(entry?.runId);
  assert.equal(entry.tool, "edit");
  assert.equal(entry.turn, 1);
  assert.deepEqual(entry.paths, ["a"]);
  assert.equal(JSON.stringify(agent.inspect()).includes("one\\r\\n"), false);
  await chmod(path, 0o600);
  assert.deepEqual(await service.rewind("s", "c0"), { restored: ["a"], refused: [] });
  assert.equal(await readFile(path, "utf8"), "one\r\n");
  assert.equal((await stat(path)).mode & 0o777, 0o751);
});

test("rewind_deletes_a_file_the_agent_created and rewind_is_itself_a_checkpoint", async () => {
  const { service, agent, session } = await run([write("a", "hello")]);
  const result = await agent.commands.run("coding:rewind", { checkpointId: "c0" }, { session });
  assert.match(JSON.stringify(result), /Shell edits are not captured/);
  await assert.rejects(stat(join(root, "a")), /ENOENT/);
  const [undo] = await service.list("s");
  assert.equal(undo?.tool, "rewind");
  await service.rewind("s", undo.checkpointId);
  assert.equal(await readFile(join(root, "a"), "utf8"), "hello");
});

test("rewind_of_an_earlier_call_also_undoes_later_calls including both move paths and binary deletes", async () => {
  await writeFile(join(root, "a"), Buffer.from([255, 0]));
  await writeFile(join(root, "b"), "original");
  const { service } = await run([write("a", "changed"), ["move", { from: "a", to: "b", overwrite: true }], ["delete", { path: "b" }]]);
  assert.deepEqual(
    (await service.list("s")).map((e) => [e.checkpointId, e.fileCount]),
    [
      ["c2", 1],
      ["c1", 2],
      ["c0", 1],
    ],
  );
  assert.deepEqual((await service.rewind("s", "c0")).refused, []);
  assert.deepEqual(await readFile(join(root, "a")), Buffer.from([255, 0]));
  assert.equal(await readFile(join(root, "b"), "utf8"), "original");
});

test("file_changed_by_shell_after_the_checkpoint_is_refused_without_force", async () => {
  const { service } = await run([write("a", "agent"), ["shell", { command: "echo shell > a" }]], { shell: { enabled: true } });
  assert.deepEqual((await service.rewind("s", "c0")).refused, [{ path: "a", reason: "file_changed" }]);
  assert.equal(await readFile(join(root, "a"), "utf8"), "shell\n");
  assert.deepEqual((await service.rewind("s", "c0", { force: true })).restored, ["a"]);
});

test("other_session_cannot_rewind and force cannot follow redirected parents", async () => {
  const { service, agent } = await run([write("sub/a", "new")]);
  const session = await agent.session({ id: "other", create: true });
  await assert.rejects(agent.commands.run("coding:rewind", { checkpointId: "c0" }, { session }), /checkpoint_not_found/);
  await assert.rejects(service.rewind("other", "c0"), /checkpoint_not_found/);
  await rm(join(root, "sub"), { recursive: true });
  await symlink(base, join(root, "sub"));
  await writeFile(join(base, "a"), "new");
  assert.equal((await service.rewind("s", "c0", { force: true })).refused.length, 1);
  assert.equal(await readFile(join(base, "a"), "utf8"), "new");
});

test("checkpoints_are_dropped_past_max_bytes_with_a_note", async () => {
  await writeFile(join(root, "a"), "000");
  const { service, agent } = await run([write("a", "111"), write("a", "222")], { checkpoints: { dir, maxBytes: 3 } });
  await assert.rejects(service.rewind("s", "c0"), /checkpoint_expired/);
  assert.ok(agent.inspect().statusNotes.some((n) => n.level === "info" && n.message.includes("Dropped 1")));
  assert.equal((await service.list("s")).length, 1);
});

test("session_close_deletes_checkpoints_by_default and identical pre-images share a private blob", async () => {
  for (const name of ["a", "b"]) await writeFile(join(root, name), "same");
  const { session, service } = await run([write("a", "x"), write("b", "y")]);
  const files = await readdir(dir, { recursive: true });
  assert.equal(files.length, 3);
  for (const file of files) {
    const info = await stat(join(dir, file));
    assert.equal(info.mode & 0o777, info.isDirectory() ? 0o700 : 0o600);
  }
  await session.close();
  assert.deepEqual(await service.list("s"), []);
  // session.closed is observed asynchronously.
  for (let i = 0; i < 100 && (await readdir(dir, { recursive: true })).length > 1; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await readdir(dir, { recursive: true })).length, 1);
});

test("checkpoint_dir_inside_root_fails_the_load", async () => {
  await symlink(root, dir);
  for (const path of [root, join(dir, "inside"), "relative"])
    await assert.rejects(run([], { checkpoints: { dir: path } }), /checkpoints.dir/);
});

test("disabled checkpoints write nothing", async () => {
  await run([write("a", "ok")], { checkpoints: { dir, enabled: false } });
  await assert.rejects(stat(dir), /ENOENT/);
  assert.equal(await readFile(join(root, "a"), "utf8"), "ok");
});

test("user_stash_stack_is_untouched", async () => {
  const git = async (...args: string[]) =>
    (await promisify(execFile)("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: root })).stdout;
  await git("init", "-q");
  await writeFile(join(root, "a"), "seed");
  await git("add", "a");
  await git("commit", "-qm", "seed");
  await writeFile(join(root, "a"), "mine");
  await git("stash", "push", "-m", "mine");
  const before = await git("stash", "list");
  const head = await git("rev-parse", "HEAD");
  await writeFile(join(root, "unrelated"), "dirty");
  await run(
    [
      write("a", "agent"),
      ["git_commit", { paths: ["a"], message: "attempt", createCheckpoint: true }],
      ["git_commit", { paths: ["a"], message: "attempt" }],
    ],
    { git: { commitIdentity: { name: "Test", email: "test@example.org" } } },
  );
  assert.equal(await git("stash", "list"), before);
  assert.equal(await git("rev-parse", "HEAD"), head);
  assert.equal(await readFile(join(root, "unrelated"), "utf8"), "dirty");
});

test("keep session retains history until disposal and failed edits leave no record", async () => {
  const { service, session } = await run([write("a", "one"), ["edit", { path: "a", edits: [{ oldText: "missing", newText: "two" }] }]], {
    checkpoints: { dir, keep: "session" },
  });
  await session.close();
  assert.deepEqual(
    (await service.list("s")).map((e) => e.checkpointId),
    ["c0"],
  );
  assert.deepEqual((await service.rewind("s", "c0")).restored, ["a"]);
});

test("force still respects protected paths under nested roots", async () => {
  const sub = join(root, "nested");
  await mkdir(sub);
  const { service } = await run([write("nested/file", "changed")], { roots: [sub], protectedPaths: { write: ["file"] } });
  assert.deepEqual((await service.rewind("s", "c0", { force: true })).refused, [{ path: "nested/file", reason: "protected_path" }]);
  assert.equal(await readFile(join(sub, "file"), "utf8"), "changed");
});

test("directory moves and recursive deletes capture each file in a single call", async () => {
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a"), "a");
  await writeFile(join(root, "src", "b"), "b");
  const { service } = await run([
    ["move", { from: "src", to: "dest" }],
    ["delete", { path: "dest", recursive: true }],
  ]);
  assert.deepEqual(
    (await service.list("s")).map((e) => e.fileCount),
    [2, 4],
  );
  assert.deepEqual((await service.rewind("s", "c0")).refused, []);
  assert.equal(await readFile(join(root, "src", "a"), "utf8"), "a");
  assert.equal(await readFile(join(root, "src", "b"), "utf8"), "b");
});

test("a notebook edit is a checkpoint that rewinds to the exact bytes", async () => {
  const path = join(root, "n.ipynb");
  const before =
    '{"cells": [{"cell_type": "markdown", "id": "a", "metadata": {}, "source": []}], "metadata": {"x": 1.0}, "nbformat": 4, "nbformat_minor": 5}';
  await writeFile(path, before);
  const { service } = await run([["notebook_edit", { path: "n.ipynb", operation: "replace", cellId: "a", source: "hi" }]]);
  assert.match(await readFile(path, "utf8"), /"hi"/);
  assert.deepEqual(
    (await service.list("s")).map((entry) => [entry.checkpointId, entry.tool, entry.paths]),
    [["c0", "notebook_edit", ["n.ipynb"]]],
  );
  assert.deepEqual((await service.rewind("s", "c0")).restored, ["n.ipynb"]);
  assert.equal(await readFile(path, "utf8"), before);
});

test("a patch over two files is one checkpoint that rewinds both, and a rolled-back patch leaves none", async () => {
  await writeFile(join(root, "a"), "one\r\n", { mode: 0o640 });
  await mkdir(join(root, "locked"));
  await writeFile(join(root, "locked/z"), "one\n");
  await chmod(join(root, "locked"), 0o555);
  const change = (name: string, from: string, to: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
  try {
    const { service } = await run([
      ["apply_patch", { patch: `${change("a", "one", "two")}--- /dev/null\n+++ b/sub/new\n@@ -0,0 +1 @@\n+x\n` }],
      ["apply_patch", { patch: change("a", "two", "three") + change("locked/z", "one", "two") }],
    ]);
    assert.equal(await readFile(join(root, "a"), "utf8"), "two\r\n");
    assert.equal(await readFile(join(root, "sub/new"), "utf8"), "x\n");
    const entries = await service.list("s");
    assert.deepEqual(
      entries.map((entry) => [entry.checkpointId, entry.tool, [...entry.paths].sort()]),
      [["c0", "apply_patch", ["a", "sub/new"]]],
    );
    const result = await service.rewind("s", "c0");
    assert.deepEqual([...result.restored].sort(), ["a", "sub/new"]);
    assert.deepEqual(result.refused, []);
    assert.equal(await readFile(join(root, "a"), "utf8"), "one\r\n");
    assert.equal((await stat(join(root, "a"))).mode & 0o777, 0o640);
    await assert.rejects(stat(join(root, "sub/new")), /ENOENT/);
  } finally {
    await chmod(join(root, "locked"), 0o755);
  }
});

test("a patch whose rollback fails keeps the pre-image of the file it left changed", async () => {
  for (const name of ["a", "b", "c"]) await writeFile(join(root, name), "one\n");
  const open = fs.open;
  let temps = 0;
  const spy = spyOn(fs, "open").mockImplementation((path, ...rest) => {
    if (String(path).includes(".prism-write-") && ++temps > 1) return Promise.reject(new Error("ENOSPC: no space"));
    return open(path, ...rest);
  });
  const change = (name: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-one\n+two\n`;
  let service: CodingCheckpointService;
  try {
    ({ service } = await run([["apply_patch", { patch: change("a") + change("b") + change("c") }]]));
  } finally {
    spy.mockRestore();
  }
  assert.equal(await readFile(join(root, "a"), "utf8"), "two\n");
  assert.deepEqual(
    (await service.list("s")).map(({ checkpointId, paths }) => [checkpointId, paths]),
    [["c0", ["a"]]],
  );
  assert.deepEqual(await service.rewind("s", "c0"), { restored: ["a"], refused: [] });
  assert.equal(await readFile(join(root, "a"), "utf8"), "one\n");
});
