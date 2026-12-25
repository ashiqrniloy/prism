/**
 * Plan 258 Task 2: foreground shell spill files live in a per-session directory that the session's
 * `read` and `grep` may open (read-only), are capped per session, and are deleted on
 * `session.closed` and on agent dispose.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgent, createMemorySessionStore, type JsonObject, type ProviderEvent, type ProviderRequest } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, { createSessionSpillStore } from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A turn: a tool call built from what the model has seen so far, or `undefined` to answer with text. */
type Turn = (seen: string) => { readonly name: string; readonly args: JsonObject } | undefined;

const SPILL_PATH = /Full output: (\/[^\]\s"\\]+\.log)/;

function spillPathIn(text: string): string {
  const match = SPILL_PATH.exec(text);
  assert.ok(match?.[1], `no spill path in ${text.slice(0, 400)}`);
  return match[1];
}

/** A provider that plays `turns` in order across every session; each turn sees the request as JSON. */
function scripted(turns: readonly Turn[]) {
  let index = 0;
  return providerPackage("spill-provider", [
    {
      id: "mock",
      async *generate(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
        const turn = turns[index++];
        const call = turn?.(JSON.stringify(request.messages));
        if (call !== undefined) {
          yield { type: "tool_call", call: toolCallContent(`c${index}`, call.name, call.args) };
        } else {
          yield providerTextDelta("ok");
        }
        yield providerDone();
      },
    },
  ]);
}

const SEQ: Turn = () => ({ name: "shell", args: { command: "seq 1 20000" } });
const TEXT: Turn = () => undefined;

async function agentWith(root: string, turns: readonly Turn[], config: Record<string, unknown> = {}) {
  return await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [scripted(turns), toolsCoding({ root, guard: "off", ...config })],
  });
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The text of the last tool result in a session's messages. */
async function lastToolText(session: { messages(): Promise<readonly unknown[]> }): Promise<string> {
  const messages = (await session.messages()) as readonly { role?: string; content?: unknown }[];
  const results = messages.filter((message) => message.role === "tool");
  return JSON.stringify(results.at(-1));
}

describe("tools-coding shell spill directory", () => {
  it("spill_file_is_readable_by_read", async () => {
    const root = await tempDir("prism-spill-root-");
    let spill = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        spill = spillPathIn(seen);
        return { name: "read", args: { path: spill, offset: 19_998 } };
      },
      TEXT,
    ]);
    try {
      const session = await agent.session({ id: "spill-read", create: true });
      await session.run("go");
      const text = await lastToolText(session);
      assert.ok(text.includes("20000"), text);
      assert.ok(!text.includes("denied"), text);
      assert.ok(dirname(dirname(spill)).startsWith(join(tmpdir(), "prism-coding-")), spill);
      assert.equal(statSync(dirname(dirname(spill))).mode & 0o777, 0o700);
    } finally {
      await agent.dispose();
    }
  });

  it("grep_searches_the_spill_file", async () => {
    const root = await tempDir("prism-spill-root-");
    let spill = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        spill = spillPathIn(seen);
        return { name: "grep", args: { pattern: "^19999$", path: spill } };
      },
      TEXT,
    ]);
    try {
      const session = await agent.session({ id: "spill-grep", create: true });
      await session.run("go");
      const text = await lastToolText(session);
      assert.ok(text.includes(`${spill}:19999:19999`), text);
    } finally {
      await agent.dispose();
    }
  });

  it("spill_directory_is_deleted_on_session_closed", async () => {
    const root = await tempDir("prism-spill-root-");
    let spill = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        spill = spillPathIn(seen);
        return undefined;
      },
    ]);
    try {
      const session = await agent.session({ id: "spill-close", create: true });
      await session.run("go");
      assert.equal(existsSync(spill), true);
      await session.close();
      // `session.closed` is an observe-only event: the removal runs after `close()` returns.
      await waitFor(() => !existsSync(dirname(spill)));
      assert.equal(existsSync(spill), false);
    } finally {
      await agent.dispose();
    }
  });

  it("background_spill_file_lives_in_the_session_directory", async () => {
    const root = await tempDir("prism-spill-root-");
    let dir = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        dir = dirname(spillPathIn(seen));
        return { name: "shell", args: { command: "seq 1 30000", background: true } };
      },
      TEXT,
    ]);
    try {
      const session = await agent.session({ id: "spill-bg", create: true });
      await session.run("go");
      // Plan 258 Task 3: the background record spills into the same per-session directory.
      const procFiles = () => (existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("prism-proc-")) : []);
      await waitFor(() => procFiles().length === 1, 10_000);
      await session.close();
      await waitFor(() => !existsSync(dir));
    } finally {
      await agent.dispose();
    }
  });

  it("spill_root_is_read_only", async () => {
    const root = await tempDir("prism-spill-root-");
    let target = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        target = join(dirname(spillPathIn(seen)), "planted.txt");
        return { name: "write", args: { path: target, content: "x" } };
      },
      TEXT,
    ]);
    try {
      const session = await agent.session({ id: "spill-write", create: true });
      await session.run("go");
      const text = await lastToolText(session);
      assert.ok(text.includes("outside coding roots"), text);
      assert.equal(existsSync(target), false);
    } finally {
      await agent.dispose();
    }
  });

  it("other_sessions_spill_is_not_readable", async () => {
    const root = await tempDir("prism-spill-root-");
    let spill = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        spill = spillPathIn(seen);
        return undefined;
      },
      () => ({ name: "read", args: { path: spill } }),
      TEXT,
    ]);
    try {
      const a = await agent.session({ id: "spill-a", create: true });
      await a.run("go");
      const b = await agent.session({ id: "spill-b", create: true });
      await b.run("go");
      const text = await lastToolText(b);
      assert.ok(text.includes("outside coding roots"), text);
    } finally {
      await agent.dispose();
    }
  });

  it("agent_dispose_removes_the_spill_directory", async () => {
    const root = await tempDir("prism-spill-root-");
    let spill = "";
    const agent = await agentWith(root, [
      SEQ,
      (seen) => {
        spill = spillPathIn(seen);
        return undefined;
      },
    ]);
    const session = await agent.session({ id: "spill-dispose", create: true });
    await session.run("go");
    const agentDir = dirname(dirname(spill));
    assert.equal(existsSync(agentDir), true);
    await agent.dispose();
    assert.equal(existsSync(agentDir), false);
  });

  it("tool_round_does_not_block_the_event_loop", async () => {
    // A shell call whose output spills (~0.6 MiB, under MAX_PENDING_SPILL_BYTES, so every spill
    // write is queued, none synchronous), then a host `read` of the spill file (the path fallbacks):
    // the spill directory, the spill writes and the read probes are asynchronous, so a timer ticking
    // every 5 ms is never held back by 50 ms. The first round warms module loading and the JIT; the
    // second is measured. Larger outputs are bounded by the decoder's CPU work and the writer's
    // synchronous overflow (backpressure), not by these sites. Bun's `monitorEventLoopDelay` does
    // not record blocks, so the monitor measures timer lateness itself.
    const root = await tempDir("prism-spill-root-");
    const spills: string[] = [];
    const round: Turn[] = [
      () => ({ name: "shell", args: { command: "seq 1 100000" } }),
      (seen) => {
        const spill = spillPathIn(seen);
        spills.push(spill);
        return { name: "read", args: { path: spill, offset: 99_998 } };
      },
      TEXT,
    ];
    const agent = await agentWith(root, [...round, ...round]);
    try {
      await (await agent.session({ id: "spill-warm", create: true })).run("go");
      const session = await agent.session({ id: "spill-loop", create: true });
      let worst = 0;
      let last = performance.now();
      const tick = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last - 5);
        last = now;
      }, 5);
      try {
        await session.run("go");
      } finally {
        clearInterval(tick);
      }
      assert.equal(spills.length, 2, "both rounds spilled");
      assert.ok((await lastToolText(session)).includes("100000"));
      assert.ok(worst < 50, `the event loop was held for ${worst.toFixed(1)} ms during the tool round`);
    } finally {
      await agent.dispose();
    }
  });

  it("spill_budget_deletes_oldest_first", async () => {
    const parent = await tempDir("prism-spill-store-");
    const store = createSessionSpillStore({ parent, maxBytesPerSession: 100 });
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const path = store.filePath("s1", "prism-shell");
      await store.ready(path);
      await writeFile(path, "x".repeat(60));
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      await utimes(path, at, at);
      files.push(path);
    }
    const other = store.filePath("s2", "prism-shell");
    await store.ready(other);
    await writeFile(other, "y".repeat(90));
    await store.settle("s1", files[2] as string);
    assert.deepEqual(
      files.map((file) => existsSync(file)),
      [false, false, true],
    );
    assert.equal(existsSync(other), true, "another session's files are not charged");
    await store.dispose();
    assert.equal(existsSync(dirname(other)), false);
  });

  it("spill_store_makes_directories_async_and_reports_a_failed_make_to_the_writer", async () => {
    const parent = await tempDir("prism-spill-async-");
    const store = createSessionSpillStore({ parent });
    const path = store.filePath("s1", "prism-shell");
    assert.equal(existsSync(dirname(path)), false, "filePath makes nothing on the event loop");
    assert.equal(store.sessionDir("s1"), undefined, "an unmade directory is not a read root yet");
    await store.ready(path);
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    assert.equal(statSync(dirname(dirname(path))).mode & 0o777, 0o700);
    assert.equal(store.sessionDir("s1"), dirname(path));
    await store.dispose();

    // A parent that cannot hold the store directory: the writer's ready rejects with the make's error.
    const blocked = join(parent, "file-not-dir");
    await writeFile(blocked, "x");
    const failing = createSessionSpillStore({ parent: blocked });
    const bad = failing.filePath("s1", "prism-shell");
    await assert.rejects(() => failing.ready(bad), /ENOTDIR/);
    assert.equal(failing.sessionDir("s1"), undefined);
    await failing.dispose();
  });

  it("library_shell_without_spill_dir_keeps_os_tmpdir", async () => {
    const { createShellTool } = await import("../index.js");
    const root = await tempDir("prism-spill-root-");
    const tool = createShellTool(root);
    const result = await tool.execute({ command: "seq 1 20000" }, { toolCallId: "t1" } as never);
    const path = (result.metadata as { fullOutputPath?: string }).fullOutputPath;
    assert.ok(path !== undefined && dirname(path) === tmpdir(), path);
    await rm(path, { force: true });
  });
});
