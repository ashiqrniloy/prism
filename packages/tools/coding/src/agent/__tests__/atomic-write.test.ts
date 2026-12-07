import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import fsp, { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@arnilo/prism";
import { atomicWriteUtf8File } from "../atomic-write.js";
import { createEditTool } from "../edit.js";
import { createWriteTool } from "../write.js";

let counter = 0;
function ctx(): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: `aw-${counter++}` };
}

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "atomic-write-"));
}

test("atomicWriteUtf8File replaces target and leaves no temp file", async () => {
  const cwd = await tmp();
  try {
    const target = join(cwd, "f.txt");
    await writeFile(target, "old");
    await atomicWriteUtf8File(target, "new");
    assert.equal(await readFile(target, "utf-8"), "new");
    const names = await readdir(cwd);
    assert.ok(!names.some((n) => n.startsWith(".prism-write-")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("atomicWriteUtf8File cleans up temp when rename fails", async () => {
  const cwd = await tmp();
  try {
    const target = join(cwd, "f.txt");
    await mkdir(target, { recursive: true });
    await assert.rejects(() => atomicWriteUtf8File(target, "new"));
    const names = await readdir(cwd);
    assert.ok(!names.some((n) => n.startsWith(".prism-write-")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("atomicWriteUtf8File abort before rename leaves target unchanged", async () => {
  const cwd = await tmp();
  try {
    const target = join(cwd, "f.txt");
    await writeFile(target, "original");
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => atomicWriteUtf8File(target, "new", { signal: ac.signal }), /aborted/i);
    assert.equal(await readFile(target, "utf-8"), "original");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

// Plan 242 Task 1 (tools-coding TC-S3): writes keep the mode, follow symlinks and keep hardlinks.

test("write_keeps_0600_mode", async () => {
  const cwd = await tmp();
  try {
    const target = join(cwd, "secret.env");
    await writeFile(target, "A=1\n");
    await chmod(target, 0o600);
    const r = await createWriteTool(cwd).execute({ path: "secret.env", content: "A=2\n" }, ctx());
    assert.equal(r.error, undefined);
    assert.equal(await readFile(target, "utf-8"), "A=2\n");
    assert.equal((await stat(target)).mode & 0o7777, 0o600);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_keeps_execute_bit", async () => {
  const cwd = await tmp();
  try {
    const target = join(cwd, "run.sh");
    await writeFile(target, "#!/bin/sh\necho old\n");
    await chmod(target, 0o755);
    const r = await createEditTool(cwd).execute({ path: "run.sh", edits: [{ oldText: "echo old", newText: "echo new" }] }, ctx());
    assert.equal(r.error, undefined);
    assert.equal(await readFile(target, "utf-8"), "#!/bin/sh\necho new\n");
    assert.equal((await stat(target)).mode & 0o7777, 0o755);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_through_symlink_updates_the_target_and_keeps_the_link", async () => {
  const cwd = await tmp();
  try {
    await writeFile(join(cwd, "real.txt"), "hello world\n");
    await symlink("real.txt", join(cwd, "link.txt"));
    const r = await createEditTool(cwd).execute({ path: "link.txt", edits: [{ oldText: "world", newText: "there" }] }, ctx());
    assert.equal(r.error, undefined);
    assert.ok((await lstat(join(cwd, "link.txt"))).isSymbolicLink(), "link.txt is still a symlink");
    assert.equal(await readFile(join(cwd, "real.txt"), "utf-8"), "hello there\n");
    assert.ok(!(await readdir(cwd)).some((n) => n.startsWith(".prism-write-")));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("dangling_symlink_is_refused", async () => {
  const cwd = await tmp();
  try {
    await symlink("missing.txt", join(cwd, "dangling.txt"));
    await assert.rejects(() => atomicWriteUtf8File(join(cwd, "dangling.txt"), "x"), /write target is a dangling symlink: .*dangling\.txt/);
    const r = await createWriteTool(cwd).execute({ path: "dangling.txt", content: "x" }, ctx());
    assert.notEqual(r.error, undefined, "the tool returns an error result");
    assert.ok((await lstat(join(cwd, "dangling.txt"))).isSymbolicLink());
    assert.deepEqual((await readdir(cwd)).sort(), ["dangling.txt"], "nothing is written");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("hardlink_peer_sees_the_edit", async () => {
  const cwd = await tmp();
  try {
    await writeFile(join(cwd, "h1"), "one\n");
    await link(join(cwd, "h1"), join(cwd, "h2"));
    const r = await createEditTool(cwd).execute({ path: "h1", edits: [{ oldText: "one", newText: "two" }] }, ctx());
    assert.equal(r.error, undefined);
    assert.equal(await readFile(join(cwd, "h2"), "utf-8"), "two\n");
    assert.equal((await stat(join(cwd, "h1"))).ino, (await stat(join(cwd, "h2"))).ino);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("new_file_gets_the_umask_default_mode", async () => {
  const cwd = await tmp();
  try {
    await writeFile(join(cwd, "ref.txt"), "x");
    await atomicWriteUtf8File(join(cwd, "new.txt"), "x");
    assert.equal((await stat(join(cwd, "new.txt"))).mode & 0o7777, (await stat(join(cwd, "ref.txt"))).mode & 0o7777);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("temp_file_is_never_world_readable", async () => {
  const cwd = await tmp();
  const ac = new AbortController();
  const original = fsp.open;
  const modes: unknown[] = [];
  const spy = spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
    const handle = await original(...args);
    if (String(args[0]).includes(".prism-write-")) {
      modes.push(args[2]);
      ac.abort();
    }
    return handle;
  }) as typeof fsp.open);
  try {
    const target = join(cwd, "f.txt");
    await writeFile(target, "original");
    await chmod(target, 0o644);
    await assert.rejects(() => atomicWriteUtf8File(target, "new", { signal: ac.signal }), /aborted/i);
    assert.deepEqual(modes, [0o600], "the temp file is opened 0600");
    assert.equal(await readFile(target, "utf-8"), "original");
    assert.ok(!(await readdir(cwd)).some((n) => n.startsWith(".prism-write-")), "the aborted temp file is removed");
  } finally {
    spy.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});
