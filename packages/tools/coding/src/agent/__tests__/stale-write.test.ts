import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  type JsonObject,
  type ProviderEvent,
  type ToolExecutionContext,
  type ToolResult,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createMockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import {
  createAcpFilesystemOperations,
  createCodingTools,
  createReadOnlyTools,
  createReadPathSet,
  createSandboxCodingTools,
  createSandboxFilesystemOperations,
  type DisposableSandbox,
  type ReadPathSet,
  type ToolsCodingConfig,
  toolsCoding,
} from "../../index.js";
import { hostMultiFileOperations } from "../multi-file-write.js";
import { MAX_READ_PATHS } from "../read-path-set.js";

let root: string;
let sets: Map<string, ReadPathSet>;
const cleanups: (() => Promise<void>)[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "stale-")));
  sets = new Map();
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  await rm(root, { recursive: true, force: true });
});

const setFor = (id: string): ReadPathSet => {
  const set = sets.get(id) ?? createReadPathSet();
  sets.set(id, set);
  return set;
};
const refuse = { staleWrites: "refuse", readPathSet: setFor } as const;
type Guards = { requireReadBeforeWrite?: boolean; staleWrites?: "refuse" | "off"; readPathSet?: typeof setFor };
const put = (name: string, content: string) => writeFile(join(root, name), content);
const get = (name: string) => readFile(join(root, name), "utf8");
/** An external change with a modification time no other write in the test has, since two writes can share a clock tick. */
let later = 0;
async function touchLater(name: string, content: string) {
  await put(name, content);
  await utimes(join(root, name), new Date(), new Date(Date.now() + ++later * 5000));
}
const replace = (from: string, to: string) => ({ edits: [{ oldText: from, newText: to }] });
const patch = (name: string, from: string, to: string) => ({ patch: `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${from}\n+${to}\n` });
const removal = (name: string, from: string) => ({ patch: `--- a/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${from}\n` });
const message = (result: ToolResult) => String(result.error?.message);
const staleText = (op: string, path = "a") => `Refusing ${op} to ${path}: the file changed since you last read it. Read it again.`;

function runner(tools: ReturnType<typeof createCodingTools>) {
  return (name: string, args: JsonObject, sessionId = "s"): Promise<ToolResult> => {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    return tool.execute(args, { sessionId, runId: "r", toolCallId: "t" } as ToolExecutionContext) as Promise<ToolResult>;
  };
}
/** The tool set without a shell, so `delete` and `move` are in it. */
function tools(guards: Guards = refuse) {
  const { readPathSet } = guards;
  return createCodingTools(root, {
    shellAvailable: false,
    read: guards,
    write: guards,
    edit: guards,
    applyPatch: guards,
    notebookEdit: guards,
    delete: { readPathSet },
    move: { readPathSet },
  });
}
const host = (guards?: Guards) => runner(tools(guards));
async function ok(result: Promise<ToolResult>) {
  assert.equal((await result).error, undefined, JSON.stringify((await result).content));
}

function shellSandbox(supportsStdin: boolean) {
  const execs: string[] = [];
  const sandbox = {
    id: "sh",
    supportsStdin,
    execFile: ({ file, args, cwd, onData, stdin }: Parameters<DisposableSandbox["execFile"]>[0]) =>
      new Promise((resolve, reject) => {
        execs.push(args.slice(3).join(" "));
        const child = spawn(file, [...args], { cwd });
        child.stdout.on("data", (data: Buffer) => onData?.(data));
        child.on("error", reject);
        child.on("close", (exitCode) => resolve({ exitCode }));
        child.stdin.end(stdin);
      }),
    close: async () => undefined,
  } as unknown as DisposableSandbox;
  return { sandbox, execs };
}

/** An agent on the package; `call` runs one tool call in a session. */
async function packaged(config: Partial<ToolsCodingConfig>) {
  const script: ProviderEvent[][] = [];
  const provider = { ...createMockProvider([]), id: "mock" };
  let turn = 0;
  provider.generate = async function* () {
    yield* script[turn++] ?? [];
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [providerPackage("stale-provider", [provider]), toolsCoding({ root, guard: "off", ...config })],
  });
  cleanups.push(() => agent.dispose());
  const open = new Map<string, Awaited<ReturnType<typeof agent.session>>>();
  const session = async (id: string) => {
    const found = open.get(id) ?? (await agent.session({ id, create: true }));
    open.set(id, found);
    return found;
  };
  return {
    async call(id: string, name: string, args: JsonObject): Promise<string> {
      script.push([providerToolCall(toolCallContent(`c${script.length}`, name, args)), providerDone()]);
      script.push([providerTextDelta("ok"), providerDone()]);
      const current = await session(id);
      await current.run("go");
      const messages = (await current.messages()) as readonly { role?: string }[];
      return JSON.stringify(messages.filter(({ role }) => role === "tool").at(-1));
    },
    async close(id: string) {
      await open.get(id)?.close();
      open.delete(id);
    },
  };
}

test("write_after_external_change_is_refused", async () => {
  const run = host();
  for (const content of ["external longer\n", "ext\n"]) {
    await put("a", "one\n");
    await ok(run("read", { path: "a" }));
    await touchLater("a", content);
    assert.equal(message(await run("write", { path: "a", content: "mine\n" })), staleText("write"));
    assert.equal(await get("a"), content);
  }
  await ok(run("read", { path: "a" }));
  await ok(run("write", { path: "a", content: "mine\n" }));
});

test("edit_after_external_change_is_refused", async () => {
  await put("a", "one\n");
  const run = host();
  await ok(run("read", { path: "a" }));
  await touchLater("a", "one\nexternal\n");
  assert.equal(message(await run("edit", { path: "a", ...replace("one", "two") })), staleText("edit"));
  assert.equal(await get("a"), "one\nexternal\n");
});

test("apply_patch refuses a stale modify and a stale delete, and writes nothing", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  const run = host();
  await ok(run("read", { path: "a" }));
  await ok(run("read", { path: "b" }));
  await touchLater("b", "one\n");
  const both = { patch: patch("a", "one", "two").patch + patch("b", "one", "two").patch };
  assert.equal(message(await run("apply_patch", both)), staleText("apply_patch", "b"));
  assert.equal(await get("a"), "one\n");
  assert.equal(message(await run("apply_patch", removal("b", "one"))), staleText("apply_patch", "b"));
  await ok(run("apply_patch", { ...both, force: true }));
  assert.equal(await get("b"), "two\n");
});

test("own_write_updates_the_record", async () => {
  await put("a", "one\n");
  const run = host();
  await ok(run("read", { path: "a" }));
  await ok(run("edit", { path: "a", ...replace("one", "two") }));
  await ok(run("edit", { path: "a", ...replace("two", "three") }));
  await ok(run("apply_patch", patch("a", "three", "four")));
  await ok(run("write", { path: "a", content: "five\n" }));
  await ok(run("apply_patch", patch("a", "five", "six")));
  await ok(run("edit", { path: "a", ...replace("six", "seven") }));
  // Recorded by the write alone, without a read.
  await ok(run("write", { path: "new", content: "one\n" }));
  await touchLater("new", "two\n");
  assert.equal(message(await run("write", { path: "new", content: "x" })), staleText("write", "new"));
});

test("a file the session never read is not refused, and one deleted outside may be written", async () => {
  await put("a", "one\n");
  const run = host();
  await ok(run("write", { path: "a", content: "two\n" }));
  await rm(join(root, "a"));
  await ok(run("write", { path: "a", content: "three\n" }));
  assert.equal(await get("a"), "three\n");
});

test("force_bypasses_the_check", async () => {
  const run = host({ ...refuse, requireReadBeforeWrite: true });
  await put("a", "one\n");
  await ok(run("read", { path: "a" }));
  await touchLater("a", "two\n");
  await ok(run("edit", { path: "a", ...replace("two", "three"), force: true }));
  await touchLater("a", "four\n");
  await ok(run("write", { path: "a", content: "five\n", force: true }));
  // A forced write is recorded like any other.
  await ok(run("edit", { path: "a", ...replace("five", "six") }));
  await put("unread", "one\n");
  assert.match(message(await run("write", { path: "unread", content: "x" })), /not read in this session/);
  await ok(run("write", { path: "unread", content: "x", force: true }));
  await ok(run("write", { path: "unread", content: "y" }));
});

test("a forced partial edit does not count as reading the outside change", async () => {
  const run = host();
  for (const [name, args] of [
    ["edit", { path: "a", ...replace("one", "ONE") }],
    ["apply_patch", patch("a", "one", "ONE")],
  ] as const) {
    await put("a", "one\ntwo\n");
    await ok(run("read", { path: "a" }));
    await touchLater("a", "one\ntwo\nUSER WORK\n");
    await ok(run(name, { ...args, force: true }));
    assert.equal(message(await run("write", { path: "a", content: "ONE\ntwo\n" })), staleText("write"), name);
  }
});

test("a rolled-back patch leaves the read files unstale, and a stale one stale", async () => {
  for (const name of ["a", "b", "locked"]) await put(name, "one\n");
  const operations = {
    ...hostMultiFileOperations,
    async writeFile(path: string, content: string | Buffer, options?: { mode?: number }) {
      if (path.endsWith("locked")) throw new Error("disk full");
      await new Promise((resolve) => setTimeout(resolve, 5));
      await hostMultiFileOperations.writeFile(path, content, options);
    },
  };
  const run = runner(createCodingTools(root, { read: refuse, edit: refuse, applyPatch: { ...refuse, operations } }));
  await ok(run("read", { path: "a" }));
  await ok(run("read", { path: "b" }));
  await touchLater("b", "one\n");
  const all = ["a", "b", "locked"].map((name) => patch(name, "one", "two").patch).join("");
  assert.match(message(await run("apply_patch", { patch: all, force: true })), /Every file already written was restored/);
  assert.equal(message(await run("edit", { path: "b", ...replace("one", "x") })), staleText("edit", "b"));
  await ok(run("edit", { path: "a", ...replace("one", "x") }));
  assert.deepEqual(setFor("s").list(), [join(root, "b"), join(root, "a")]);
});

test("records_are_per_session", async () => {
  await put("a", "one\n");
  const run = host();
  await ok(run("read", { path: "a" }, "A"));
  await touchLater("a", "two\n");
  await ok(run("read", { path: "a" }, "B"));
  assert.equal(message(await run("write", { path: "a", content: "x" }, "A")), staleText("write"));
  await ok(run("write", { path: "a", content: "x" }, "B"));
  assert.equal(message(await run("write", { path: "a", content: "y" }, "A")), staleText("write"));
});

test("a change while the file is being read is seen as one after it", async () => {
  await put("a", "one\n");
  const readTool = createReadOnlyTools(root, {
    read: {
      ...refuse,
      documentReader: {
        maxInputBytes: 100,
        maxTextBytes: 100,
        extract: async () => {
          await touchLater("a", "two\n");
          return { text: "one", format: "x", pages: 1, truncatedBy: null };
        },
      },
    },
  });
  await ok(runner(readTool)("read", { path: "a" }));
  assert.equal(message(await host()("write", { path: "a", content: "x" })), staleText("write"));
});

test("image and partial reads are recorded", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await writeFile(join(root, "p.png"), Buffer.from(png, "base64"));
  await put("a", "one\ntwo\n");
  const run = host();
  await ok(run("read", { path: "p.png" }));
  await ok(run("read", { path: "a", offset: 2, limit: 1 }));
  for (const path of ["p.png", "a"]) {
    await touchLater(path, "changed");
    assert.equal(message(await run("write", { path, content: "x" })), staleText("write", path));
  }
});

test("a file read through a link is the same record as its target", async () => {
  await mkdir(join(root, "d"));
  await put("d/a", "one\n");
  await symlink("d", join(root, "dir"));
  await symlink("d/a", join(root, "ln"));
  const run = host();
  for (const [seen, written] of [
    ["ln", "d/a"],
    ["d/a", "ln"],
    ["dir/a", "d/a"],
    ["./d/../d/a", "dir/a"],
  ] as const) {
    await put("d/a", "one\n");
    await ok(run("read", { path: seen }));
    await touchLater("d/a", "two\n");
    assert.equal(message(await run("write", { path: written, content: "x" })), staleText("write", written));
    assert.equal(message(await run("edit", { path: written, ...replace("two", "x") })), staleText("edit", written));
  }
  await ok(run("read", { path: "ln" }));
  await touchLater("d/a", "one\n");
  assert.equal(message(await run("apply_patch", patch("d/a", "one", "x"))), staleText("apply_patch", "d/a"));
});

test("delete and a patch's delete forget the path; move carries the record", async () => {
  await mkdir(join(root, "d/sub"), { recursive: true });
  for (const name of ["a", "b", "d/x", "d/sub/y", "dz"]) await put(name, "one\n");
  const run = host();
  for (const path of ["a", "b", "d/x", "d/sub/y", "dz"]) await ok(run("read", { path }));
  await ok(run("move", { from: "d", to: "e" }));
  assert.deepEqual(
    setFor("s")
      .list()
      .map((path) => path.slice(root.length + 1))
      .sort(),
    ["a", "b", "dz", "e/sub/y", "e/x"],
  );
  await ok(run("edit", { path: "e/x", ...replace("one", "two") }));
  await touchLater("e/sub/y", "two\n");
  assert.equal(message(await run("write", { path: "e/sub/y", content: "x" })), staleText("write", "e/sub/y"));
  await ok(run("delete", { path: "a" }));
  await ok(run("apply_patch", removal("b", "one")));
  await ok(run("delete", { path: "e", recursive: true }));
  // An unread file moved over a read one: that entry described the overwritten file.
  await put("unread", "one\n");
  await ok(run("move", { from: "unread", to: "dz", overwrite: true }));
  assert.deepEqual(setFor("s").list(), []);
});

test("notebook_edit_after_external_change_is_refused and its own write updates the record", async () => {
  const cell = (id: string) => `{"cell_type":"markdown","id":"${id}","metadata":{},"source":[]}`;
  const notebook = (id: string) => `{"cells":[${cell(id)}],"metadata":{},"nbformat":4,"nbformat_minor":5}`;
  await put("n.ipynb", notebook("a"));
  const run = runner(createCodingTools(root, { read: refuse, notebookEdit: { ...refuse, requireReadBeforeWrite: true } }));
  const insert = { path: "n.ipynb", operation: "insert", source: "x" };
  assert.equal(
    message(await run("notebook_edit", insert)),
    "Refusing notebook_edit to n.ipynb: not read in this session. Read first or pass force=true.",
  );
  await ok(run("read", { path: "n.ipynb" }));
  await ok(run("notebook_edit", insert));
  await ok(run("notebook_edit", insert));
  await touchLater("n.ipynb", notebook("b"));
  assert.equal(message(await run("notebook_edit", insert)), staleText("notebook_edit", "n.ipynb"));
  assert.equal(await get("n.ipynb"), notebook("b"));
  await ok(run("notebook_edit", { ...insert, force: true }));
  assert.equal(message(await run("notebook_edit", insert)), staleText("notebook_edit", "n.ipynb"));
  await ok(run("read", { path: "n.ipynb" }));
  await ok(run("notebook_edit", insert));
});

test("force and the descriptions name the guards that are on", () => {
  const forceOf = (guards: Guards) =>
    tools(guards)
      .filter(({ name }) => ["write", "edit", "apply_patch", "notebook_edit"].includes(name))
      .map(({ parameters, description }) => {
        const { force } = (parameters as { properties: { force?: { description: string } } }).properties;
        return [force?.description, /read-before-write/.test(description ?? ""), /stale-write/.test(description ?? "")];
      });
  const all = (...row: unknown[]) => [row, row, row, row];
  const unseen = " An edit forced over a change does not count as reading it.";
  assert.deepEqual(forceOf({}), all(undefined, false, false));
  assert.deepEqual(forceOf({ requireReadBeforeWrite: true }), all("Bypass the read-before-write guard for this call.", true, false));
  assert.deepEqual(forceOf({ staleWrites: "refuse" }), all(`Bypass the stale-write guard for this call.${unseen}`, false, true));
  assert.deepEqual(
    forceOf({ staleWrites: "refuse", requireReadBeforeWrite: true }),
    all(`Bypass the read-before-write and stale-write guards for this call.${unseen}`, true, true),
  );
});

test("with staleWrites off no tool stats for it", async () => {
  await put("a", "one\n");
  let stats = 0;
  const statFile = async (path: string) => {
    stats++;
    return { size: (await stat(path)).size };
  };
  const bytes = (path: string) => readFile(path);
  const write = { writeFile: async (path: string, content: string) => writeFile(path, content), mkdir: async () => undefined, statFile };
  const text = async () => ({
    ...{ content: "one", startLine: 1, outputLines: 1, hasMore: false, truncatedBy: null, firstLineExceedsLimit: false, scannedBytes: 4 },
  });
  const run = (guards: Guards) =>
    runner(
      createCodingTools(root, {
        read: { ...guards, operations: { readFile: bytes, readText: text, access: async () => undefined, statFile } },
        write: { ...guards, operations: write },
        applyPatch: { ...guards, operations: { ...hostMultiFileOperations, statFile } },
      }),
    );
  for (const [guards, expected] of [
    [{}, 0],
    [{ requireReadBeforeWrite: true, readPathSet: setFor }, 0],
    [refuse, 4],
  ] as const) {
    stats = 0;
    await put("a", "one\n");
    const call = run(guards);
    await ok(call("read", { path: "a" }));
    await ok(call("write", { path: "a", content: "one\n" }));
    await ok(call("apply_patch", patch("a", "one", "two")));
    assert.equal(stats, expected, JSON.stringify(guards));
  }
});

test("the record keeps the newest 4,096 paths", () => {
  const set = createReadPathSet();
  for (let i = 0; i < MAX_READ_PATHS; i++) set.add(`/${i}`, { size: i });
  set.add("/0");
  set.add("/new", { size: 1 });
  assert.equal(set.list().length, 4096);
  assert.deepEqual([set.has("/0"), set.has("/1"), set.has("/2"), set.has("/new")], [true, false, true, true]);
  assert.equal(set.stat("/0"), undefined);
});

test("the stat of a sandbox write answers one check, not the next", async () => {
  await put("a", "one\n");
  const { sandbox } = shellSandbox(true);
  const { write } = createSandboxFilesystemOperations(sandbox, { workspaceRoot: root, mtimes: true });
  await write.writeFile(join(root, "a"), "two\n");
  assert.equal((await write.statFile?.(join(root, "a")))?.size, 4);
  writeFileSync(join(root, "a"), "external\n");
  assert.equal((await write.statFile?.(join(root, "a")))?.size, 9);
});

test("a backend without modification times is compared by size", async () => {
  const files = new Map([[join(root, "a"), "one\n"]]);
  const operations = createAcpFilesystemOperations({
    readTextFile: async ({ path }) => ({ text: files.get(path) ?? "" }),
    writeTextFile: async ({ path, content }) => void files.set(path, content),
  });
  const run = runner(
    createCodingTools(root, {
      read: { ...refuse, operations: operations.read },
      write: { ...refuse, operations: operations.write },
      edit: { ...refuse, operations: operations.edit },
    }),
  );
  await ok(run("read", { path: "a" }));
  await ok(run("write", { path: "a", content: "two\n" }));
  await ok(run("edit", { path: "a", ...replace("two", "three") }));
  files.set(join(root, "a"), "external\n");
  assert.equal(message(await run("write", { path: "a", content: "x" })), staleText("write"));
  assert.equal(message(await run("edit", { path: "a", ...replace("external", "x") })), staleText("edit"));
});

for (const stdin of [true, false]) {
  test(`sandbox tools compare size and time in few execs ${stdin ? "over stdin" : "over argv"}`, async () => {
    await put("a", "one\n");
    await symlink("a", join(root, "ln"));
    const { sandbox, execs } = shellSandbox(stdin);
    const all = createSandboxCodingTools(root, {
      workspaceMode: "sandbox",
      sandbox,
      workspaceRoot: root,
      read: refuse,
      write: refuse,
      edit: refuse,
      applyPatch: refuse,
    });
    const run = runner(all);
    const counted = async (name: string, args: JsonObject) => {
      const before = execs.length;
      await ok(run(name, args));
      return execs.length - before;
    };
    const oneWrite = stdin ? 1 : 2;
    assert.equal(await counted("read", { path: "a" }), 1);
    assert.equal(await counted("edit", { path: "a", ...replace("one", "two") }), 1 + oneWrite);
    // The stale check is the one extra exec: mkdir and the write are the others.
    assert.equal(await counted("write", { path: "a", content: "one\n" }), 2 + oneWrite);
    assert.equal(await counted("apply_patch", patch("a", "one", "two")), 1 + oneWrite);
    assert.equal(await counted("edit", { path: "a", ...replace("two", "one") }), 1 + oneWrite);
    const recorded = setFor("s").stat(join(root, "a"))?.mtimeMs ?? 0;
    assert.ok(Math.abs(recorded - (await stat(join(root, "a"))).mtimeMs) < 0.01, "the fraction of a second is kept");

    await touchLater("a", "two\n");
    assert.equal(message(await run("write", { path: "a", content: "x" })), staleText("write"));
    assert.equal(message(await run("edit", { path: "a", ...replace("two", "x") })), staleText("edit"));
    assert.equal(message(await run("apply_patch", patch("a", "two", "x"))), staleText("apply_patch"));
    assert.equal(await get("a"), "two\n");
    await rm(join(root, "a"));
    await ok(run("write", { path: "a", content: "new\n" }));
    // A write through a link is recorded with the target's time.
    await ok(run("write", { path: "ln", content: "one\n" }));
    await ok(run("edit", { path: "ln", ...replace("one", "two") }));
  });
}

test("the package refuses a stale write when staleWrites is refuse", async () => {
  await put("a", "one\n");
  const { call } = await packaged({ staleWrites: "refuse" });
  await call("one", "read", { path: "a" });
  await call("one", "shell", { command: "echo external > a" });
  assert.ok((await call("one", "write", { path: "a", content: "x" })).includes(staleText("write")));
  assert.equal(await get("a"), "external\n");
  await call("two", "read", { path: "a" });
  assert.ok((await call("one", "write", { path: "a", content: "x" })).includes(staleText("write")));
  assert.match(await call("two", "write", { path: "a", content: "x" }), /Successfully wrote/);
});

test("session_close_drops_the_record", async () => {
  await put("a", "one\n");
  const { call, close } = await packaged({ staleWrites: "refuse", requireReadBeforeWrite: true });
  await call("one", "read", { path: "a" });
  await touchLater("a", "two\n");
  assert.ok((await call("one", "write", { path: "a", content: "x" })).includes(staleText("write")));
  await close("one");
  assert.match(await call("one", "write", { path: "a", content: "x" }), /not read in this session/);
});

test("stale_writes_off_allows_the_write", async () => {
  for (const config of [{}, { staleWrites: "off" }, { requireReadBeforeWrite: true }] as const) {
    await put("a", "one\n");
    const { call } = await packaged(config);
    await call("one", "read", { path: "a" });
    await touchLater("a", "two\n");
    assert.match(await call("one", "write", { path: "a", content: "x" }), /Successfully wrote/);
  }
});
