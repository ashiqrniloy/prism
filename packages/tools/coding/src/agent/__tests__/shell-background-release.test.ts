/**
 * Plan 258 Task 3: background records, spill files and descriptors are released with their session
 * and with the agent (tools-coding TC-D8, probe p10.ts).
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutputAccumulator } from "../output-accumulator.js";
import { createProcessSessions } from "../process/sessions.js";
import { getShellConfig } from "../shell.js";
import { createBackgroundProcesses } from "../shell-background.js";
import { createSessionSpillStore } from "../shell-spill.js";

/** Prints ~170 KB, over the 50 KB chunk cap, so the record spills to a file. */
const LOUD = "seq 1 30000";

async function waitUntil(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function finished(background: ReturnType<typeof createBackgroundProcesses>, id: string, sessionId: string): Promise<void> {
  await waitUntil(async () => !(await background.read({ id, sessionId, waitSeconds: 1, kill: false })).running);
}

function procFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.startsWith("prism-proc-")) out.push(join(entry.parentPath, entry.name));
  }
  return out;
}

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), "bg-release-"));
  const parent = await mkdtemp(join(tmpdir(), "bg-release-spill-"));
  const spill = createSessionSpillStore({ parent });
  const background = createBackgroundProcesses({ shell: getShellConfig(), spillDir: spill });
  const cleanup = async () => {
    await background.dispose();
    await spill.dispose();
    await rm(cwd, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  };
  return { cwd, parent, spill, background, cleanup };
}

test("session_closed_releases_records_and_spill_files", async () => {
  const h = await setup();
  try {
    const started = await h.background.start({ command: LOUD, cwd: h.cwd, env: process.env, sessionId: "s1" });
    await finished(h.background, started.id, "s1");
    const files = procFiles(h.parent);
    assert.equal(files.length, 1, "the loud record spilled into the session's spill directory");
    const sessionDir = h.spill.sessionDir("s1");
    assert.ok(sessionDir !== undefined && files[0]?.startsWith(sessionDir));

    await h.background.killSession("s1");
    assert.deepEqual(procFiles(h.parent), [], "the spill file is deleted with the session");
    await assert.rejects(h.background.read({ id: started.id, sessionId: "s1", waitSeconds: 0, kill: false }), /unknown process/);
  } finally {
    await h.cleanup();
  }
});

test("registry_forget_owned_drops_finished_records", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "bg-forget-"));
  const sessions = createProcessSessions({ cwd });
  try {
    const shell = getShellConfig();
    const done = await sessions.start({ command: shell.shell, args: [...shell.args, LOUD], cwd, owner: "a" });
    await done.wait();
    const live = await sessions.start({ command: shell.shell, args: [...shell.args, "sleep 30"], cwd, owner: "a" });
    assert.equal(await sessions.forgetOwned("a"), 1, "only the finished record is dropped");
    assert.throws(() => sessions.get(done.id), /unknown session/);
    assert.equal(sessions.get(live.id).state, "running");
    await sessions.cancelOwned("a");
    assert.equal(await sessions.forgetOwned("a"), 1);
  } finally {
    await sessions.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("finish_closes_the_descriptor", async () => {
  const fdDir = "/proc/self/fd";
  if (!existsSync(fdDir)) return; // Linux only: counts open descriptors.
  const parent = await mkdtemp(join(tmpdir(), "acc-fd-"));
  try {
    const spillRoot = await realpath(parent);
    const countSpillDescriptors = async () => {
      const targets = await Promise.allSettled((await readdir(fdDir)).map((fd) => readlink(join(fdDir, fd))));
      return targets.filter((target) => target.status === "fulfilled" && target.value.startsWith(`${spillRoot}/`)).length;
    };
    const accumulators = Array.from({ length: 8 }, (_, i) => {
      const acc = new OutputAccumulator({ maxBytes: 1024, maxTotalOutputBytes: 1 << 20, tempFilePath: () => join(parent, `f${i}.log`) });
      acc.append(Buffer.alloc(4096, 0x61));
      return acc;
    });
    for (const acc of accumulators) await acc.flush();
    assert.equal(await countSpillDescriptors(), 8, "each spilled accumulator holds a descriptor while open");
    for (const acc of accumulators) acc.finish();
    for (const acc of accumulators) await acc.flush();
    assert.equal(await countSpillDescriptors(), 0, "finish closes every spill descriptor");
    // The file still reads by path after the descriptor is closed.
    assert.equal((await accumulators[0]?.readRaw(0, 10))?.data.toString(), "aaaaaaaaaa");
    for (const acc of accumulators) await acc.cleanupTempFile();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("agent_dispose_disposes_registries", async () => {
  const h = await setup();
  try {
    const started = await h.background.start({ command: `${LOUD}; sleep 30`, cwd: h.cwd, env: process.env, sessionId: "s1" });
    await waitUntil(() => procFiles(h.parent).length === 1);
    await h.background.dispose();
    assert.deepEqual(procFiles(h.parent), [], "dispose deletes spill files");
    await assert.rejects(h.background.read({ id: started.id, sessionId: "s1", waitSeconds: 0, kill: false }), /unknown process/);
    await assert.rejects(
      h.background.start({ command: "true", cwd: h.cwd, env: process.env, sessionId: "s1" }),
      /disposed/,
      "a disposed runtime starts nothing",
    );
    await h.background.killSession("s1"); // idempotent after dispose
  } finally {
    await h.cleanup();
  }
});

test("other_sessions_records_survive", async () => {
  const h = await setup();
  try {
    const a = await h.background.start({ command: LOUD, cwd: h.cwd, env: process.env, sessionId: "a" });
    const b = await h.background.start({ command: LOUD, cwd: h.cwd, env: process.env, sessionId: "b" });
    await finished(h.background, a.id, "a");
    await finished(h.background, b.id, "b");
    assert.equal(procFiles(h.parent).length, 2);
    await h.background.killSession("a");
    const left = procFiles(h.parent);
    assert.equal(left.length, 1);
    assert.ok(left[0]?.startsWith(h.spill.sessionDir("b") ?? "\0"), "session b's spill file stays");
    const read = await h.background.read({ id: b.id, sessionId: "b", waitSeconds: 0, kill: false });
    assert.equal(read.exitCode, 0);
  } finally {
    await h.cleanup();
  }
});

test("settle_never_deletes_a_held_background_file", async () => {
  const parent = await mkdtemp(join(tmpdir(), "spill-held-"));
  const spill = createSessionSpillStore({ parent, maxBytesPerSession: 1024 });
  try {
    const { writeFile } = await import("node:fs/promises");
    const held = spill.filePath("s", "prism-proc", { held: true });
    await spill.ready(held);
    await writeFile(held, Buffer.alloc(4096));
    const kept = spill.filePath("s", "prism-shell");
    await spill.ready(kept);
    await writeFile(kept, Buffer.alloc(4096));
    await spill.settle("s", kept);
    assert.ok(existsSync(held), "a held file is charged but never deleted");
    assert.ok(existsSync(kept));
  } finally {
    await spill.dispose();
    await rm(parent, { recursive: true, force: true });
  }
});
