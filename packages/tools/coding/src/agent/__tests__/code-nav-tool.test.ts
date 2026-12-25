import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Agent, createAgent, createMemorySessionStore, definePackage, type JsonObject, type ToolResult } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding, { type CodingCheckpointService, type ToolsCodingConfig } from "../../index.js";
import { applyTextEdits, createLanguageIntelligence } from "../language/intelligence.js";

const FAKE_LSP = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));

let base: string, root: string, log: string, responses: string;
let agent: Agent | undefined;
let events: { path: string }[];
let checkpoints: CodingCheckpointService | undefined;
let script: NonNullable<Parameters<typeof mockProvider>[0]>[number][];
let turns: number;
let completed: ToolResult[];
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "code-nav-")));
  root = join(base, "repo");
  log = join(base, "lsp.log");
  responses = join(base, "responses.json");
  await mkdir(root);
  await writeFile(responses, "{}");
  events = [];
  completed = [];
  script = [[providerDone()]];
  turns = 0;
});
afterEach(async () => {
  await agent?.dispose();
  agent = undefined;
  await rm(base, { recursive: true, force: true });
});

const uri = (path: string) => pathToFileURL(join(root, path)).href;
const range = (line: number, start: number, end: number) => ({ start: { line, character: start }, end: { line, character: end } });
const answer = (map: JsonObject) => writeFile(responses, JSON.stringify(map));
const file = (path: string, content: string) => writeFile(join(root, path), content);
const read = (path: string) => readFile(join(root, path), "utf8");
const textOf = (result: ToolResult) => (result.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
const received = async () => (existsSync(log) ? (await readFile(log, "utf8")).split("\n") : []);

/** A server that answers for diagnostics when asked, so its first answer is complete. */
const PULL = { FAKE_LSP_PULL: "1" };

function servers(env: Record<string, string> = {}) {
  const spec = {
    command: process.execPath,
    args: [FAKE_LSP],
    languages: ["typescript"],
    env: { FAKE_LSP_BAD: "1", FAKE_LSP_LOG: log, FAKE_LSP_RESPONSES: responses, ...env },
  };
  return { fake: spec };
}

async function start(config: Partial<ToolsCodingConfig> = {}, env?: Record<string, string>) {
  const probe = definePackage({
    name: "nav-probe",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      checkpoints = prism.services.consume<CodingCheckpointService>("coding.checkpoints");
      prism.hooks.on("package.event", (event) => {
        if (event.name === "coding.file_changed") events.push(event.data as { path: string });
      });
      prism.hooks.on("tool.completed", (event) => void completed.push(event.result as ToolResult));
    },
  });
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [
      mockProvider(script, { id: "mock" }),
      toolsCoding({
        root,
        shell: { enabled: false },
        checkpoints: { dir: join(base, "history") },
        language: { servers: servers(env), deltaSettleMs: 5000, ...config.language },
        ...Object.fromEntries(Object.entries(config).filter(([key]) => key !== "language")),
      }),
      probe,
    ],
  });
  return agent;
}

const sessions = new Map<Agent, Map<string, Awaited<ReturnType<Agent["session"]>>>>();
/** One call by the model, through every hook and wrapper. */
async function call(name: string, args: JsonObject, id = "s"): Promise<ToolResult> {
  assert.ok(agent);
  const open = sessions.get(agent) ?? new Map();
  sessions.set(agent, open);
  const session = open.get(id) ?? (await agent.session({ id, create: true }));
  open.set(id, session);
  script[turns] = [providerToolCall(toolCallContent(`c${turns}`, name, args)), providerDone()];
  script[turns + 1] = [providerTextDelta("ok"), providerDone()];
  turns += 2;
  const count = completed.length;
  await session.run("go");
  assert.equal(completed.length, count + 1, `${name} ran once`);
  return completed[count] as ToolResult;
}
/** One call the hook may stop: how the run ended, and the results it produced. */
async function attempt(name: string, args: JsonObject, id: string): Promise<{ status: string; text: string }> {
  assert.ok(agent);
  const session = await agent.session({ id, create: true });
  script[turns] = [providerToolCall(toolCallContent(`c${turns}`, name, args)), providerDone()];
  script[turns + 1] = [providerTextDelta("ok"), providerDone()];
  const before = completed.length;
  const { status } = await session.run("go");
  turns += status === "suspended" ? 1 : 2;
  return { status, text: JSON.stringify(completed.slice(before)) };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Polls until `done`, for effects that land after a call returned. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400 && !(await done()); i++) await wait(25);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const nav = (args: JsonObject) => call("code_nav", { path: "a.ts", line: 1, column: 1, ...args });
const rename = (args: JsonObject = {}) => call("rename_symbol", { path: "a.ts", line: 1, column: 7, newName: "bar", ...args });

test("no_language_servers_registers_no_nav_tools", async () => {
  agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root })] });
  const names = agent.tools.map((tool) => tool.name);
  for (const name of ["code_nav", "rename_symbol", "diagnostics"]) assert.equal(names.includes(name), false, name);
});

test("read_only_registers_code_nav_without_rename", async () => {
  const { tools } = await start({ readOnly: true });
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("code_nav") && !names.includes("rename_symbol"));
});

test("definition_returns_one_based_location", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  await answer({ "textDocument/definition": { uri: uri("b.ts"), range: range(4, 2, 5) } });
  const result = await nav({ operation: "definition", line: 3, column: 7 });
  assert.equal(result.error, undefined);
  assert.equal(textOf(result), "b.ts:5:3");
  const request = (await received()).find((line) => line.startsWith("textDocument/definition"));
  assert.match(String(request), /"position":\{"line":2,"character":6\}/);
});

test("references_outside_roots_are_dropped_and_counted", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  const outside = pathToFileURL(join(base, "elsewhere.ts")).href;
  await answer({
    "textDocument/references": [outside, uri("a.ts"), "untitled:x"].map((at) => ({ uri: at, range: range(0, 0, 1) })),
  });
  assert.equal(textOf(await nav({ operation: "references" })), "a.ts:1:1\n(2 locations outside the workspace omitted)");
});

test("symbols_query_uses_workspace_symbols", async () => {
  await start();
  await answer({
    "workspace/symbol": [
      { name: "run\nnow", kind: 12, containerName: "Job", location: { uri: uri("b.ts"), range: range(1, 0, 3) } },
      { name: "out", kind: 12, location: { uri: pathToFileURL(join(base, "x.ts")).href, range: range(1, 0, 3) } },
    ],
  });
  const result = await call("code_nav", { operation: "symbols", query: "run" });
  assert.equal(textOf(result), "b.ts:2:1 run now (in Job)\n(1 locations outside the workspace omitted)");
  assert.ok((await received()).includes('workspace/symbol {"query":"run"}'));
  assert.ok((await call("code_nav", { operation: "symbols" })).error);
});

test("hover_is_capped_on_a_character_boundary", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  await answer({ "textDocument/hover": { contents: { kind: "plaintext", value: "€".repeat(5000) } } });
  const text = textOf(await nav({ operation: "hover" }));
  assert.equal(text, "€".repeat(2730));
  await answer({ "textDocument/hover": null });
  assert.equal(textOf(await nav({ operation: "hover" })), "No hover information.");
});

test("code_nav_refuses_bad_positions_and_paths_outside", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  const bad: JsonObject[] = [{ line: 0 }, { column: 1.5 }, { path: "" }, { path: "../x.ts" }, { operation: "rename" }, { path: "a.py" }];
  for (const args of bad) {
    assert.ok((await nav({ operation: "definition", ...args })).error, JSON.stringify(args));
  }
});

test("navigation_sees_a_file_changed_since_it_was_opened", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  await nav({ operation: "definition" });
  await nav({ operation: "definition" });
  assert.equal(
    (await received()).filter((line) => line.startsWith("textDocument/didChange")).length,
    0,
    "unchanged text is not sent again",
  );
  await file("a.ts", "// moved\nconst foo = 1;\n");
  await nav({ operation: "definition" });
  assert.match(String((await received()).reverse().find((line) => line.startsWith("textDocument/didChange"))), /moved/);
});

test("a_request_from_the_server_does_not_answer_ours", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start({}, { FAKE_LSP_SERVER_REQUEST: "1" });
  assert.equal(textOf(await nav({ operation: "definition" })), "a.ts:1:1");
});

test("rename_applies_all_files_or_none", async () => {
  await file("a.ts", "const foo = 1;\r\nfoo;\r\n");
  await mkdir(join(root, "sub"));
  await file("sub/b.ts", "\uFEFF/* 😀 */ foo\n");
  await start();
  const edit = {
    changes: {
      [uri("a.ts")]: [
        { range: range(0, 6, 9), newText: "bar" },
        { range: range(1, 0, 3), newText: "bar" },
      ],
      // UTF-16 columns, and one past the end of the line.
      [uri("sub/b.ts")]: [{ range: range(0, 9, 99), newText: "bar" }],
    },
  };
  await answer({ "textDocument/rename": edit });
  // The directory refuses the temporary file, so the second write fails.
  await chmod(join(root, "sub"), 0o555);
  const failed = await rename();
  await chmod(join(root, "sub"), 0o755);
  assert.match(textOf(failed), /was restored/);
  assert.equal(await read("a.ts"), "const foo = 1;\r\nfoo;\r\n");
  assert.deepEqual(events, []);
  assert.deepEqual(await checkpoints?.list("s"), []);

  const done = await rename();
  assert.equal(done.error, undefined, textOf(done));
  assert.match(textOf(done), /^Renamed to bar: 3 edit\(s\) in 2 file\(s\):\na\.ts \(2\)\nsub\/b\.ts \(1\)$/);
  assert.equal(await read("a.ts"), "const bar = 1;\r\nbar;\r\n");
  assert.equal(await read("sub/b.ts"), "\uFEFF/* 😀 */ bar\n");
  const [entry] = (await checkpoints?.list("s")) ?? [];
  assert.deepEqual([entry?.tool, entry?.paths.sort()], ["rename_symbol", ["a.ts", "sub/b.ts"]]);
  assert.deepEqual(events.map(({ path }) => path).sort(), ["a.ts", "sub/b.ts"]);
  await checkpoints?.rewind("s", String(entry?.checkpointId));
  assert.equal(await read("a.ts"), "const foo = 1;\r\nfoo;\r\n");
});

test("a rename records the files it wrote, except one that was already stale", async () => {
  await file("a.ts", "const foo = 1;\n");
  await file("b.ts", "foo;\n");
  await start({ staleWrites: "refuse" });
  for (const path of ["a.ts", "b.ts"]) assert.equal((await call("read", { path })).error, undefined);
  await file("b.ts", "foo; // external\n");
  await answer({
    "textDocument/rename": {
      changes: {
        [uri("a.ts")]: [{ range: range(0, 6, 9), newText: "bar" }],
        [uri("b.ts")]: [{ range: range(0, 0, 3), newText: "bar" }],
      },
    },
  });
  assert.equal((await rename()).error, undefined);
  assert.equal((await call("edit", { path: "a.ts", edits: [{ oldText: "1", newText: "2" }] })).error, undefined);
  assert.match(textOf(await call("write", { path: "b.ts", content: "x" })), /changed since you last read it/);
  assert.equal(await read("b.ts"), "bar; // external\n");
});

test("a file a failed rename put back is not stale", async () => {
  await file("a.ts", "const foo = 1;\n");
  await mkdir(join(root, "sub"));
  await file("sub/b.ts", "foo;\n");
  await start({ staleWrites: "refuse" });
  await call("read", { path: "a.ts" });
  await answer({
    "textDocument/rename": {
      changes: {
        [uri("a.ts")]: [{ range: range(0, 6, 9), newText: "bar" }],
        [uri("sub/b.ts")]: [{ range: range(0, 0, 3), newText: "bar" }],
      },
    },
  });
  await chmod(join(root, "sub"), 0o555);
  const failed = await rename();
  await chmod(join(root, "sub"), 0o755);
  assert.match(textOf(failed), /was restored/);
  assert.equal((await call("edit", { path: "a.ts", edits: [{ oldText: "1", newText: "2" }] })).error, undefined);
});

for (const [title, other] of [
  ["rename_touching_a_file_outside_the_root_writes_nothing", () => pathToFileURL(join(base, "out.ts")).href],
  ["rename through a link to a file outside the root writes nothing", () => uri("link.ts")],
] as const) {
  test(title, async () => {
    await file("a.ts", "const foo = 1;\n");
    await writeFile(join(base, "out.ts"), "foo\n");
    await symlink(join(base, "out.ts"), join(root, "link.ts"));
    await start();
    await answer({
      "textDocument/rename": {
        changes: { [uri("a.ts")]: [{ range: range(0, 6, 9), newText: "bar" }], [other()]: [{ range: range(0, 0, 3), newText: "bar" }] },
      },
    });
    const result = await rename();
    assert.match(textOf(result), /outside/);
    assert.ok(result.error);
    assert.equal(await read("a.ts"), "const foo = 1;\n");
    assert.equal(await readFile(join(base, "out.ts"), "utf8"), "foo\n");
  });
}

test("rename_touching_dotenv_is_refused_as_needing_approval", async () => {
  await file("a.ts", "const foo = 1;\n");
  await file(".env", "foo=1\n");
  await mkdir(join(root, ".git"));
  await file(".git/x.ts", "foo\n");
  await start({ workspace: { enabled: false } });
  const touching = (path: string) =>
    answer({
      "textDocument/rename": {
        changes: { [uri("a.ts")]: [{ range: range(0, 6, 9), newText: "bar" }], [uri(path)]: [{ range: range(0, 0, 3), newText: "bar" }] },
      },
    });
  await touching(".env");
  assert.match(textOf(await rename()), /\.env is a protected path \(\.env\), so this rename needs approval/);
  await touching(".git/x.ts");
  assert.match(textOf(await rename()), /may not be written/);
  assert.equal(await read("a.ts"), "const foo = 1;\n");
  assert.equal(await read(".env"), "foo=1\n");
});

test("a_rename_edit_that_cannot_be_applied_whole_is_refused", async () => {
  await file("a.ts", "const foo = 1;\n");
  await start();
  const change = { range: range(0, 6, 9), newText: "bar" };
  const document = { textDocument: { uri: uri("a.ts"), version: null }, edits: [change] };
  const refused: [JsonObject, RegExp][] = [
    [{ documentChanges: [document, { kind: "rename", oldUri: uri("a.ts"), newUri: uri("bar.ts") }] }, /wants to rename a file/],
    [{ changes: { [uri("a.ts")]: Array.from({ length: 501 }, () => change) } }, /more than 500/],
    [{ changes: { [uri("a.ts")]: [change, { range: range(0, 8, 10), newText: "x" }] } }, /overlap/],
    [{ changes: { [uri("a.ts")]: [change, { newText: "x" }] } }, /malformed/],
    [{ changes: {} }, /nothing to rename/],
  ];
  for (const [edit, reason] of refused) {
    await answer({ "textDocument/rename": edit });
    assert.match(textOf(await rename()), reason);
  }
  for (const newName of [" ", "a\nb"]) assert.match(textOf(await rename({ newName })), /newName must be/);
  for (const newName of ["", "x".repeat(257), 3]) assert.ok((await rename({ newName })).error);
  assert.equal(await read("a.ts"), "const foo = 1;\n");
  // The same edit in both forms is one edit.
  await answer({ "textDocument/rename": { documentChanges: [document], changes: { [uri("a.ts")]: [change] } } });
  assert.equal((await rename()).error, undefined);
  assert.equal(await read("a.ts"), "const bar = 1;\n");
});

test("rename_refuses_a_file_that_is_not_utf8", async () => {
  await file("a.ts", "const foo = 1;\n");
  await writeFile(join(root, "b.ts"), Buffer.from([0x66, 0x6f, 0x6f, 0xff, 0x0a]));
  await start();
  await answer({
    "textDocument/rename": {
      changes: { [uri("a.ts")]: [{ range: range(0, 6, 9), newText: "bar" }], [uri("b.ts")]: [{ range: range(0, 0, 3), newText: "bar" }] },
    },
  });
  assert.match(textOf(await rename()), /not valid UTF-8/);
  assert.equal(await read("a.ts"), "const foo = 1;\n");
});

test("rename_sends_the_current_text_of_every_open_file_first", async () => {
  await file("a.ts", "const foo = 1;\n");
  await file("b.ts", "foo;\n");
  await file("c.ts", "foo;\n");
  await start({ language: { diagnosticsOnEdit: false } });
  await nav({ operation: "hover", path: "b.ts" });
  await nav({ operation: "hover", path: "c.ts" });
  await file("b.ts", "// new first line\nfoo;\n");
  await rm(join(root, "c.ts"));
  await rename();
  const messages = await received();
  const at = messages.findIndex((line) => line.startsWith("textDocument/rename"));
  assert.ok(messages.slice(0, at).some((line) => line.startsWith("textDocument/didChange") && line.includes("new first line")));
  assert.ok(messages.slice(0, at).some((line) => line.startsWith("textDocument/didClose") && line.includes("c.ts")));
});

test("rename in a session bound to a worktree changes the worktree", async () => {
  const { execFileSync } = await import("node:child_process");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.local", ...args], { cwd: root, stdio: "ignore" });
  await file("a.ts", "const foo = 1;\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "seed");
  let workspace!: import("../../workspace/index.js").WorkspaceService;
  const probe = definePackage({
    name: "workspace-probe",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      workspace = prism.services.consume("workspace") as typeof workspace;
      prism.hooks.on("tool.completed", (event) => void completed.push(event.result as ToolResult));
    },
  });
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [
      mockProvider(script, { id: "mock" }),
      toolsCoding({ root, workspace: { worktreeRoot: join(base, "trees") }, language: { servers: servers() } }),
      probe,
    ],
  });
  const tree = await workspace.worktree.create({ sessionId: "bound" });
  const result = await call("rename_symbol", { path: "a.ts", line: 1, column: 7, newName: "bar" }, "bound");
  assert.equal(result.error, undefined, textOf(result));
  assert.equal(await readFile(join(tree.path, "a.ts"), "utf8"), "const bar = 1;\n");
  assert.equal(await read("a.ts"), "const foo = 1;\n");
});

test("edit_result_carries_new_diagnostics", async () => {
  await file("a.ts", "BAD old\nBAD old\nok\n");
  await start({}, PULL);
  const edit = (oldText: string, newText: string) => call("edit", { path: "a.ts", edits: [{ oldText, newText }] });
  // Both old errors move down a line and are not reported; the equal new one is.
  const first = textOf(await edit("BAD old\nBAD old\nok", "top\nBAD old\nBAD old\nBAD new\nBAD old"));
  assert.match(first, /\nDiagnostics: \+2 new, -0 resolved\na\.ts:4:1 error BAD new\na\.ts:5:1 error BAD old$/);
  // Nothing changed: nothing appended.
  assert.doesNotMatch(textOf(await edit("top", "tip")), /Diagnostics/);
  assert.match(textOf(await edit("BAD new\n", "")), /\nDiagnostics: \+0 new, -1 resolved$/);
});

test("a_server_that_publishes_in_stages_does_not_make_old_errors_new", async () => {
  await file("a.ts", "BAD old\nok\n");
  await start();
  const edit = (oldText: string, newText: string) => call("edit", { path: "a.ts", edits: [{ oldText, newText }] });
  // The first view of the file is seconds away from being sure, so nothing it lacked is called new.
  assert.match(textOf(await edit("ok", "BAD one")), /\nDiagnostics: 1 that may be older than this change\na\.ts:2:1 error BAD one$/);
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.match(textOf(await edit("BAD one", "BAD one\nBAD two")), /\nDiagnostics: \+1 new, -0 resolved\na\.ts:3:1 error BAD two$/);
});

test("diagnostics_that_arrive_after_the_wait_come_with_the_next_change", async () => {
  await file("a.ts", "ok\n");
  await start({ language: { deltaSettleMs: 500 } }, { FAKE_LSP_INIT_DELAY_MS: "2000" });
  const write = (content: string) => call("write", { path: "a.ts", content });
  assert.doesNotMatch(textOf(await write("BAD late\n")), /Diagnostics/);
  await nav({ operation: "hover" }); // the server is up, and has the file
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const text = textOf(await write("BAD late\nBAD new\n"));
  assert.match(
    text,
    /\+1 new, -0 resolved\nDiagnostics: 1 that may be older than this change\na\.ts:2:1 error BAD new\na\.ts:1:1 error BAD late$/,
  );
});

test("write_and_apply_patch_results_carry_the_delta", async () => {
  await file("a.ts", "BAD old\nok\n");
  await start({}, PULL);
  // A file that did not exist had no diagnostics.
  assert.match(textOf(await call("write", { path: "n.ts", content: "BAD x\n" })), /\+1 new, -0 resolved\nn\.ts:1:1 error BAD x$/);
  const patch = [
    "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n BAD old\n-ok\n+BAD y\n",
    "--- a/n.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-BAD x\n",
  ].join("");
  assert.match(textOf(await call("apply_patch", { patch })), /\+1 new, -0 resolved\na\.ts:2:1 error BAD y$/);
  const many = await call("write", { path: "m.ts", content: "BAD z\n".repeat(30) });
  const lines = textOf(many).split("\n");
  assert.match(String(lines.at(-22)), /\+30 new/);
  assert.equal(lines.at(-1), "(10 more)");
  // Failed calls and files no server handles get no delta.
  assert.doesNotMatch(textOf(await call("edit", { path: "a.ts", edits: [{ oldText: "absent", newText: "x" }] })), /Diagnostics/);
  assert.doesNotMatch(textOf(await call("write", { path: "a.txt", content: "BAD\n" })), /Diagnostics/);
});

test("diagnostics_published_for_the_earlier_version_are_not_the_delta", async () => {
  await file("a.ts", "BAD old\nok\n");
  await start();
  const result = textOf(await call("write", { path: "a.ts", content: "fixed LATE\nBAD new\n" }));
  assert.match(result, /\+0 new, -1 resolved\nDiagnostics: 1 that may be older than this change\na\.ts:2:1 error BAD new$/);
});

test("the_view_is_kept_per_session_and_dropped_when_it_closes", async () => {
  await file("a.ts", "ok\n");
  await file("b.ts", "ok\n");
  await start({ language: { diagnosticsOnEdit: true } }, PULL);
  await call("write", { path: "a.ts", content: "ok 2\n" }, "one");
  await call("write", { path: "b.ts", content: "ok 2\n" }, "two");
  // Session two breaks the file; session one, which saw it clean, hears of it with its next change.
  await call("write", { path: "a.ts", content: "BAD from two\n" }, "two");
  assert.match(textOf(await call("write", { path: "a.ts", content: "BAD from two\nmore\n" }, "one")), /\+1 new, -0 resolved/);
  assert.doesNotMatch(textOf(await call("write", { path: "a.ts", content: "BAD from two\nmore 2\n" }, "two")), /Diagnostics/);
  // Closing drops the view: the reopened session starts from the file as it is.
  await call("write", { path: "a.ts", content: "BAD from two\nBAD again\n" }, "two");
  await sessions
    .get(agent as Agent)
    ?.get("one")
    ?.close();
  sessions.get(agent as Agent)?.delete("one");
  assert.doesNotMatch(textOf(await call("write", { path: "a.ts", content: "BAD from two\nBAD again\nmore\n" }, "one")), /Diagnostics/);
});

test("rename_reports_diagnostics_and_says_when_it_cannot_tell_which_are_new", async () => {
  await file("a.ts", "foo;\nBAD old\n");
  await file("b.ts", "foo;\nBAD old\n");
  await start({}, PULL);
  await answer({
    "textDocument/rename": {
      changes: {
        [uri("a.ts")]: [{ range: range(0, 0, 3), newText: "BAD a" }],
        [uri("b.ts")]: [{ range: range(0, 0, 3), newText: "BAD b" }],
      },
    },
  });
  assert.match(
    textOf(await rename({ column: 1 })),
    /\nDiagnostics: \+1 new, -0 resolved\nDiagnostics: 2 that may be older than this change\na\.ts:1:1 error BAD a;\nb\.ts:1:1 error BAD b;\nb\.ts:2:1 error BAD old$/,
  );
});

test("server_timeout_does_not_fail_the_edit", async () => {
  await file("a.ts", "ok\n");
  await start({ language: { deltaSettleMs: 300 } }, { FAKE_LSP_SILENT: "1" });
  const timed = async (content: string) => {
    const started = performance.now();
    const result = await call("write", { path: "a.ts", content });
    return { result, ms: performance.now() - started };
  };
  for (const content of ["BAD 1\n", "BAD 2\n"]) {
    const { result, ms } = await timed(content);
    assert.equal(result.error, undefined);
    assert.match(textOf(result), /^Successfully wrote \d+ bytes \(2 lines\) to \S+$/);
    // One budget for the whole call, not one per wait; the slack is for a loaded machine.
    assert.ok(ms < 2_500, `took ${ms}ms`);
  }
});

test("a_cold_server_start_does_not_hold_the_edit_and_goes_on_behind_it", async () => {
  await file("a.ts", "BAD old\n");
  await start({ language: { deltaSettleMs: 100 } }, { FAKE_LSP_INIT_DELAY_MS: "4000" });
  const started = performance.now();
  const result = await call("write", { path: "a.ts", content: "BAD old\nBAD 1\n" });
  assert.ok(performance.now() - started < 3_000, "the edit waited for the server");
  assert.equal(result.error, undefined);
  assert.doesNotMatch(textOf(result), /Diagnostics/);
  assert.equal(textOf(await nav({ operation: "definition" })), "a.ts:1:1");
  assert.equal((await received()).filter((line) => line.startsWith("initialized")).length, 1, "the first start was used");
}, 60_000);

test("a_server_that_cannot_start_leaves_the_result_alone", async () => {
  await file("a.ts", "ok\n");
  await start({ language: { servers: { ts: { command: "/nonexistent/lsp", languages: ["typescript"] } } } });
  for (let i = 0; i < 4; i++) {
    const result = await call("write", { path: "a.ts", content: `BAD ${i}\n` });
    assert.equal(result.error, undefined);
    assert.doesNotMatch(textOf(result), /Diagnostics/);
  }
  assert.equal(await read("a.ts"), "BAD 3\n");
});

test("diagnostics_on_edit_off_adds_no_wait", async () => {
  await file("a.ts", "ok\n");
  await start({ language: { diagnosticsOnEdit: false } });
  assert.doesNotMatch(textOf(await call("write", { path: "a.ts", content: "BAD\n" })), /Diagnostics/);
  assert.deepEqual(await received(), [], "no server was started, so none was waited for");
});

test("delta_config_is_bounded", async () => {
  for (const deltaSettleMs of [0, 5001, 1.5]) await assert.rejects(start({ language: { deltaSettleMs } }), /deltaSettleMs/);
});

test("the_hook_checks_the_starting_file", async () => {
  await file("a.ts", "const foo = 1;\n");
  const results: string[] = [];
  const provider = mockProvider(
    [
      [
        providerToolCall(toolCallContent("n", "code_nav", { operation: "definition", path: "../x.ts", line: 1, column: 1 })),
        providerToolCall(toolCallContent("r", "rename_symbol", { path: "../x.ts", line: 1, column: 1, newName: "b" })),
        providerDone(),
      ],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
  const probe = definePackage({
    name: "deny-probe",
    version: "1.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.hooks.on("tool.completed", (event) => void results.push(JSON.stringify(event)));
    },
  });
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [provider, toolsCoding({ root, language: { servers: servers() } }), probe],
  });
  await (await agent.session({ id: "s", create: true })).run("go");
  assert.match(results.join("\n"), /code_nav denied: path outside coding roots/);
  assert.match(results.join("\n"), /rename_symbol denied: path outside coding roots/);
});

test("applyTextEdits_handles_line_endings_columns_and_order", () => {
  const edit = (line: number, start: number, end: number, newText: string, endLine = line) => ({
    file: "a.ts",
    newText,
    range: { start: { line, character: start }, end: { line: endLine, character: end } },
  });
  assert.equal(applyTextEdits("ab\r\ncd\r\n", [edit(0, 1, 99, "X")]), "aX\r\ncd\r\n");
  assert.equal(applyTextEdits("ab\rcd\nef", [edit(1, 0, 1, "X"), edit(2, 0, 9, "Y")]), "ab\rXd\nY");
  assert.equal(applyTextEdits("😀a", [edit(0, 2, 3, "b")]), "😀b");
  // Lines count in the original, not in a text another edit has already changed.
  assert.equal(applyTextEdits("a\nb\nc\n", [edit(0, 0, 1, "1\n2"), edit(1, 0, 0, "", 2)]), "1\n2\nc\n");
  assert.equal(applyTextEdits("ab", [edit(0, 1, 1, "1"), edit(0, 1, 1, "2"), edit(0, 0, 1, "X")]), "X12b");
  assert.throws(() => applyTextEdits("abcd", [edit(0, 0, 2, "x"), edit(0, 1, 3, "y")]), /overlap/);
  assert.throws(() => applyTextEdits("abcd", [edit(0, 3, 1, "x")]), /overlap/);
});

test("prepareRename_writes_nothing_and_library_queries_still_fail_on_outside_results", async () => {
  await file("a.ts", "const foo = 1;\n");
  const language = createLanguageIntelligence({ workspaceRoot: root, servers: servers() });
  try {
    const at = { file: "a.ts", line: 0, character: 6 };
    assert.equal((await language.prepareRename({ ...at, newName: "bar" })).edits.length, 1);
    assert.equal(await read("a.ts"), "const foo = 1;\n");
    await answer({ "textDocument/references": [{ uri: "file:///elsewhere.ts", range: range(0, 0, 1) }] });
    await assert.rejects(language.references(at), /outside workspace/);
  } finally {
    await language.dispose();
  }
});

/** A `DocumentSymbol`, LSP's hierarchical answer. */
const symbol = (name: string, kind: number, line: number, children: JsonObject[] = []) => ({
  name,
  kind,
  range: range(line, 0, 1),
  selectionRange: range(line, 0, 1),
  children,
});
const count = async (method: string) => (await received()).filter((line) => line.startsWith(`${method} `)).length;

test("repo_map_takes_top_level_symbols_from_the_language_server", async () => {
  await mkdir(join(root, "@types"));
  for (const path of ["@types/x.ts", "a.ts", "b.ts"]) await file(path, "function lexical() {}\n");
  await file("c.py", "def lexical():\n  pass\n");
  await start({ readOnly: true });
  await answer({ "textDocument/documentSymbol": [symbol("LIMIT", 14, 9), symbol("Store", 5, 4, [symbol("load", 6, 5)])] });
  await nav({ operation: "hover" });
  const outline = "  class Store :5\n  const LIMIT :10";
  const map = await call("repo_map", {});
  assert.equal(textOf(map), `a.ts\n${outline}\nb.ts\n${outline}\nc.py\n  function lexical :1\n@types/x.ts\n${outline}`);
  // `a.ts` was open before the call and stays open; the other two were opened for it.
  assert.equal(await count("textDocument/didOpen"), 3);
  // The server logs the last close after the result is back.
  for (let i = 0; i < 200 && (await count("textDocument/didClose")) < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  const closed = (await received()).filter((line) => line.startsWith("textDocument/didClose "));
  assert.deepEqual(closed.map((line) => line.replace(/.*repo\/([^"]*).*/, "$1").replace("%40", "@")).sort(), ["@types/x.ts", "b.ts"]);
});

test("repo_map_reads_a_flat_symbol_answer", async () => {
  await file("a.ts", "\n");
  await start();
  const flat = (name: string, kind: number, line: number, containerName?: string) => ({
    name,
    kind,
    location: { uri: uri("a.ts"), range: range(line, 0, 1) },
    ...(containerName !== undefined ? { containerName } : {}),
  });
  await answer({ "textDocument/documentSymbol": [flat("run", 12, 0, ""), flat("inner", 13, 1, "run"), flat("Kind", 10, 2)] });
  assert.equal(textOf(await call("repo_map", {})), "a.ts\n  function run :1\n  enum Kind :3");
});

test("a_cold_or_unable_server_leaves_repo_map_to_the_lexical_scan", async () => {
  await file("a.ts", "function lexical() {}\n");
  await file("b.ts", "function lexical() {}\n");
  const scanned = "a.ts\n  function lexical :1\nb.ts\n  function lexical :1";
  await start({ repository: { maxTimeMs: 4000 } }, { FAKE_LSP_INIT_DELAY_MS: "60000" });
  const map = await call("repo_map", {});
  assert.equal(textOf(map), scanned);
  assert.equal(map.metadata?.truncated, false);
  assert.equal(await count("textDocument/documentSymbol"), 0);
  await agent?.dispose();
  await start();
  await answer({ initialize: { capabilities: { textDocumentSync: 1 } } });
  assert.equal(textOf(await call("repo_map", {})), scanned);
  assert.equal(await count("textDocument/documentSymbol"), 0);
});

for (const decision of ["ask", "deny"] as const) {
  test(`an @-prefixed relative path cannot reach a protected file (${decision})`, async () => {
    await mkdir(join(root, "secrets"));
    await file("secrets/keys.ts", "const KEY = 1;\n");
    await start({ protectedPaths: { read: [{ pattern: "secrets/", decision }] } });
    const plain = await attempt("code_nav", { operation: "hover", path: "secrets/keys.ts", line: 1, column: 1 }, "one");
    if (decision === "ask") assert.equal(plain.status, "suspended");
    else assert.match(plain.text, /denied/);
    const disguised = await attempt("code_nav", { operation: "hover", path: "./@secrets/keys.ts", line: 1, column: 1 }, "two");
    assert.match(disguised.text, /ENOENT/);
    assert.equal((await received()).filter((line) => line.includes("KEY")).length, 0, "the server never got the protected text");
  });
}

test("a directory whose name starts with @ is itself, for hover, rename and the edit delta", async () => {
  for (const dir of ["@lib", "lib"]) {
    await mkdir(join(root, dir));
    await file(`${dir}/a.ts`, "const foo = 1;\n");
  }
  await start({}, PULL);
  await nav({ operation: "hover", path: "./@lib/a.ts" });
  assert.equal((await rename({ path: "./@lib/a.ts" })).error, undefined);
  assert.equal(await read("@lib/a.ts"), "const bar = 1;\n");
  assert.equal(await read("lib/a.ts"), "const foo = 1;\n");
  assert.match(
    textOf(await call("write", { path: "./@lib/a.ts", content: "BAD x\n" })),
    /\+1 new, -0 resolved\n@lib\/a\.ts:1:1 error BAD x$/,
  );
  assert.equal((await received()).filter((line) => line.startsWith("textDocument/didOpen") && line.includes("/lib/a.ts")).length, 0);
});

test("a workspace root with a no-break space works", async () => {
  root = join(base, "re\u00a0po");
  await mkdir(root);
  await file("a.ts", "function lexical() {}\n");
  await start();
  assert.equal(textOf(await nav({ operation: "definition" })), "a.ts:1:1");
  await mkdir(join(root, "@sub"));
  await file("@sub/b.ts", "");
  assert.match(textOf(await call("repo_map", {})), /^a\.ts\n/);
  assert.equal(textOf(await call("repo_map", { path: "./@sub" })), "@sub/b.ts");
});

test("code_nav leaves out locations in protected files and counts them", async () => {
  await mkdir(join(root, "secrets"));
  await file("a.ts", "const foo = 1;\n");
  await file("secrets/keys.ts", "const KEY = 1;\n");
  await symlink(join(root, "secrets/keys.ts"), join(root, "pub.ts"));
  await start({ protectedPaths: { read: ["secrets/"] } });
  const at = (path: string) => ({ uri: uri(path), range: range(0, 0, 1) });
  await answer({
    "workspace/symbol": [
      { name: "KEY", kind: 13, location: at("secrets/keys.ts") },
      { name: "foo", kind: 13, location: at("a.ts") },
    ],
    "textDocument/definition": at("secrets/keys.ts"),
    "textDocument/references": [at("a.ts"), at("secrets/keys.ts"), at("pub.ts")],
  });
  assert.equal(
    textOf(await call("code_nav", { operation: "symbols", query: "K" })),
    "a.ts:1:1 foo\n(1 locations in protected files omitted)",
  );
  assert.equal(textOf(await nav({ operation: "definition" })), "No results.\n(1 locations in protected files omitted)");
  assert.equal(textOf(await nav({ operation: "references" })), "a.ts:1:1\n(2 locations in protected files omitted)");
});

test("navigation re-syncs every open file and forgets a deleted one", async () => {
  await file("a.ts", "const foo = 1;\n");
  await file("b.ts", "foo;\n");
  await file("c.ts", "foo;\n");
  await start({ language: { diagnosticsOnEdit: false } });
  await nav({ operation: "hover", path: "b.ts" });
  await nav({ operation: "hover", path: "c.ts" });
  for (const [marker, ask] of [
    ["one", () => nav({ operation: "references" })],
    ["two", () => nav({ operation: "definition" })],
    ["three", () => nav({ operation: "hover" })],
    ["four", () => call("code_nav", { operation: "symbols", query: "foo" })],
  ] as const) {
    await file("b.ts", `// ${marker}\nfoo;\n`);
    await ask();
    const messages = await received();
    assert.ok(
      messages.some((line) => line.startsWith("textDocument/didChange") && line.includes(marker)),
      marker,
    );
  }
  // Unreadable is not gone: it is left as it was, and the query still answers.
  await rm(join(root, "b.ts"));
  await mkdir(join(root, "b.ts"));
  await rm(join(root, "c.ts"));
  assert.equal((await nav({ operation: "references" })).error, undefined);
  assert.ok((await received()).some((line) => line.startsWith("textDocument/didClose") && line.includes("c.ts")));
  // Neither does a file that outgrew one message fail queries about the others.
  await rm(join(root, "b.ts"), { recursive: true });
  await file("b.ts", "x".repeat(5 * 1024 * 1024));
  assert.equal((await nav({ operation: "references" })).error, undefined);
  assert.equal((await call("diagnostics", { path: "a.ts" })).error, undefined);
});

test("symbols answers from the servers that work and names the one that does not", async () => {
  await file("a.ts", "const foo = 1;\n");
  const broken = { py: { command: "/nonexistent/lsp", languages: ["python"] } };
  await start({ language: { servers: { ...broken, ...servers() } } });
  const symbols = (args: JsonObject = {}) => call("code_nav", { operation: "symbols", query: "foo", ...args });
  for (let i = 0; i < 6; i++) {
    const result = await symbols();
    assert.equal(result.error, undefined);
    assert.match(textOf(result), /^src\/a\.ts:2:1 sym:foo\n\(language server py failed: .+\)$/);
  }
  await agent?.dispose();

  // A server that knows no project until a file is open. A new agent's provider starts over with the script.
  script = [[providerDone()]];
  turns = 0;
  await start();
  await answer({ "workspace/symbol": { rpcError: { code: -32603, message: "No Project.\n    at stack (trace.js:1)" } } });
  const cold = await symbols();
  assert.ok(cold.error);
  assert.equal(textOf(cold), "code_nav: No Project. (no file is open in language server fake yet; pass path to open one)");
  await symbols({ path: "a.ts" });
  assert.ok((await received()).some((line) => line.startsWith("textDocument/didOpen") && line.includes("a.ts")));
  assert.equal(textOf(await symbols()), "code_nav: No Project.");
  assert.ok((await symbols({ path: "../x.ts" })).error);
});

test("a_server_that_stays_silent_about_a_clean_file_does_not_hide_the_first_error", async () => {
  await file("a.ts", "ok\n");
  await start({ language: { deltaSettleMs: 500 } }, { FAKE_LSP_QUIET: "1" });
  const write = (content: string) => call("write", { path: "a.ts", content });
  await nav({ operation: "hover" });
  await write("ok 2\n");
  await write("ok 3\n");
  await wait(1_200);
  assert.match(textOf(await write("ok 3\nBAD one\n")), /\nDiagnostics: \+1 new, -0 resolved\na\.ts:2:1 error BAD one$/);
});

test("a_publish_for_a_closed_document_is_not_its_state_when_reopened", async () => {
  await file("a.ts", "BAD one\nBAD two\n");
  await start({}, { FAKE_LSP_CLOSE_PUBLISH: "1", FAKE_LSP_STAGED: "1" });
  await call("repo_map", {});
  await until(async () => (await count("textDocument/didClose")) > 0);
  await wait(1_300);
  assert.doesNotMatch(textOf(await call("write", { path: "a.ts", content: "BAD one\nBAD two\n// end\n" })), /[1-9]\d* new/);
});

test("errors_missing_from_an_early_publish_are_not_called_resolved", async () => {
  await file("a.ts", "BAD one\nBAD two\n");
  await start({ language: { deltaSettleMs: 900 } }, { FAKE_LSP_STAGED: "1" });
  const write = (tail: string) => call("write", { path: "a.ts", content: `BAD one\nBAD two\n//${tail}\n` });
  await nav({ operation: "hover" });
  await wait(1_200);
  await write("");
  await wait(1_200);
  const early = textOf(await write(" SLOW"));
  assert.match(early, /\nDiagnostics: 2 no longer reported so far$/);
  assert.doesNotMatch(early, /resolved/);
  await wait(3_200);
  const later = textOf(await write(" done"));
  assert.doesNotMatch(later, /[1-9]\d* new/);
});

test("a_cancelled_pull_is_asked_again_and_is_no_server_failure", async () => {
  await file("a.ts", "ok\n");
  await start({}, { ...PULL, FAKE_LSP_CANCEL: "4" });
  assert.match(textOf(await call("write", { path: "a.ts", content: "ok\nBAD x\n" })), /\+1 new, -0 resolved\na\.ts:2:1 error BAD x$/);
  assert.deepEqual(
    agent?.inspect().statusNotes.filter((note) => note.message.includes("cancelled")),
    [],
  );
});

test("a_server_without_symbols_answers_leaves_repo_map_to_the_scan_and_is_not_asked_for_a_while", async () => {
  await file("a.ts", "export function lexical() {}\n");
  await start();
  const scanned = "a.ts\n  function lexical :1";
  await answer({ "textDocument/documentSymbol": null });
  assert.equal(textOf(await call("repo_map", {})), scanned);
  await answer({ "textDocument/documentSymbol": { hang: true } });
  const started = performance.now();
  assert.equal(textOf(await call("repo_map", {})), scanned);
  assert.ok(performance.now() - started < 6_000, "the symbol phase is short");
  const asked = await count("textDocument/documentSymbol");
  assert.equal(textOf(await call("repo_map", {})), scanned);
  assert.equal(await count("textDocument/documentSymbol"), asked, "cooling down");
});

test("nested_roots_do_not_uncover_an_exact_protected_path", async () => {
  const outer = root;
  root = join(outer, "packages/app");
  await mkdir(join(root, "config"), { recursive: true });
  await file("config/prod.ts", "const PROD = 1;\n");
  await file("a.ts", "const a = 1;\n");
  await start({ roots: [outer], protectedPaths: { read: ["config/prod.ts"] } });
  const run = async (args: JsonObject) => textOf(await call("repo_map", args));
  assert.equal(await run({}), "a.ts\n  const a :1");
  assert.equal(await run({ path: join(outer, "packages") }), `${join(root, "a.ts")}\n  const a :1`);
});

test("a_worktree's_servers_stop_once_no_open_session_uses_it", async () => {
  const { execFileSync } = await import("node:child_process");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.local", ...args], { cwd: root, stdio: "ignore" });
  await file("a.ts", "ok\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "seed");
  let workspace!: import("../../workspace/index.js").WorkspaceService;
  const pids: number[] = [];
  const pidFile = join(base, "server.pid");
  agent = await createAgent({
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "local" },
    ownership: { tenantId: "local" },
    slots: { store: createMemorySessionStore() },
    packages: [
      mockProvider(script, { id: "mock" }),
      toolsCoding({
        root,
        shell: { enabled: false },
        workspace: { worktreeRoot: join(base, "trees") },
        language: { servers: servers({ ...PULL, FAKE_LSP_PID_FILE: pidFile }), deltaSettleMs: 5000 },
      }),
      definePackage({
        name: "workspace-probe",
        version: "1.0.0",
        requires: { api: 2 },
        setup(prism) {
          workspace = prism.services.consume("workspace") as typeof workspace;
          prism.hooks.on("tool.completed", (event) => void completed.push(event.result as ToolResult));
        },
      }),
    ],
  });
  const touch = async (id: string) => {
    await rm(pidFile, { force: true });
    await call("write", { path: "a.ts", content: "BAD\n" }, id);
    pids.push(Number(await readFile(pidFile, "utf8")));
  };
  await touch("keep");
  await workspace.worktree.create({ sessionId: "closed" });
  await touch("closed");
  const tree = await workspace.worktree.create({ sessionId: "disposed" });
  await touch("disposed");
  const [keep, closed, disposed] = pids as [number, number, number];
  await sessions.get(agent)?.get("closed")?.close();
  await until(() => !alive(closed));
  assert.equal(alive(closed), false, "its session closed");
  assert.ok(alive(keep) && alive(disposed));
  await tree.dispose({ force: true });
  await until(() => !alive(disposed));
  assert.equal(alive(disposed), false, "its worktree is gone");
  assert.ok(alive(keep));
});
