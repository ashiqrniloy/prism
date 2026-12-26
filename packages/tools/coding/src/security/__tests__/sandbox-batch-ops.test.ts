/**
 * Plan 242 Task 7: sandbox `grep`, `read` and `edit` in a few execs. A counting adapter runs the real
 * SANDBOX_FS_SCRIPTS with the host's `/bin/sh` over a temp tree, so the scripts themselves are tested.
 */
import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createLocalRepositoryOperations, type RepositorySearchRequest } from "../../agent/index.js";
import {
  createSandboxCodingComposition,
  createSandboxFilesystemOperations,
  createSandboxRepositoryOperations,
  type DisposableSandbox,
  SANDBOX_FS_SCRIPTS,
  type SandboxExecFileRequest,
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "prism-sandbox-batch-")));
  dirs.push(dir);
  return dir;
}

let calls = 0;
function ctx(): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: `tc-${calls++}` };
}

interface CountingSandbox extends DisposableSandbox {
  readonly execs: { script: string; stdoutBytes: number }[];
}

/** Runs each execFile with the host's `/bin/sh`; `override` may answer a script instead. */
function createLocalSandbox(override?: (request: SandboxExecFileRequest) => { exitCode: number | null } | undefined): CountingSandbox {
  const execs: { script: string; stdoutBytes: number }[] = [];
  const execFile = async (request: SandboxExecFileRequest): Promise<{ exitCode: number | null }> => {
    const record = { script: String(request.args[1]), stdoutBytes: 0 };
    execs.push(record);
    const answered = override?.(request);
    if (answered !== undefined) return answered;
    return await new Promise((resolve, reject) => {
      const child = spawn(request.file, [...request.args], {
        cwd: request.cwd,
        stdio: [request.stdin !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
      });
      child.stdout?.on("data", (data: Buffer) => {
        record.stdoutBytes += data.byteLength;
        try {
          request.onData?.(data);
        } catch (error) {
          child.kill();
          reject(error);
        }
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code }));
      if (request.stdin !== undefined) child.stdin?.end(Buffer.from(request.stdin));
    });
  };
  return {
    execs,
    id: "local-sh",
    supportsStdin: true,
    execFile,
    exec: async () => ({ exitCode: 0 }),
    status: async () => ({ id: "local-sh", state: "running", image: "host", startedAt: 0, lastActivityAt: 0, commandCount: execs.length }),
    stop: async () => undefined,
    kill: async () => undefined,
    close: async () => undefined,
  };
}

async function put(root: string, rel: string, content: string | Buffer): Promise<void> {
  const path = join(root, rel);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

test("search_over_2000_files_uses_few_execs", async () => {
  const root = await tempRoot();
  for (let d = 0; d < 20; d++) {
    for (let f = 0; f < 100; f++) {
      await put(root, `d${d}/f${f}.txt`, f % 20 === 0 ? `line\nneedle ${d}-${f}\n` : "nothing here\n");
    }
  }
  const sandbox = createLocalSandbox();
  const repo = createSandboxRepositoryOperations(sandbox, { workspaceRoot: root });
  const result = await repo.search({ root, query: "needle", maxMatches: 1000 });
  assert.equal(result.matches.length, 100);
  assert.equal(result.truncatedBy, null);
  assert.ok(sandbox.execs.length <= 11, `expected at most 11 execs, got ${sandbox.execs.length}`);
  assert.equal(sandbox.execs[0]?.script, SANDBOX_FS_SCRIPTS.grepList);
  assert.equal(result.fallback, undefined);
});

async function mixedTree(): Promise<string> {
  const root = await tempRoot();
  await put(root, "a.ts", "const Needle = 1;\nneedle();\n");
  await put(root, "b/c.ts", "before\nneedle in b\nafter\n");
  await put(root, "b/d/e.md", "NEEDLE upper\nİstanbul\nThe Kelvin K\n");
  await put(root, "b/zz.txt", "café crème\nCAFÉ\n");
  await put(root, ".hidden/h.ts", "needle hidden\n");
  await put(root, "node_modules/x/i.js", "needle in deps\n");
  await put(root, "bin.dat", Buffer.concat([Buffer.from("needle"), Buffer.from([0, 1, 2])]));
  await put(root, "src/-dash.ts", "-e needle\n");
  return root;
}

test("search_results_match_host_search", async () => {
  const root = await mixedTree();
  const host = createLocalRepositoryOperations();
  const sandbox = createSandboxRepositoryOperations(createLocalSandbox(), { workspaceRoot: root });
  const requests: Omit<RepositorySearchRequest, "root">[] = [
    { query: "needle" },
    { query: "needle", caseSensitive: true, context: 1 },
    { query: "NEEDLE", caseSensitive: false },
    { query: "i", caseSensitive: false },
    { query: "k", caseSensitive: false },
    { query: "café", caseSensitive: false },
    { query: "needle", includeHidden: true },
    { query: "needle", glob: "b/**" },
    { query: "needle", path: "b" },
    { query: "needle", path: "b/c.ts" },
    { query: "-e" },
  ];
  for (const request of requests) {
    const expected = await host.search({ root, ...request });
    const actual = await sandbox.search({ root, ...request });
    assert.deepEqual(actual.matches, expected.matches, JSON.stringify(request));
    assert.equal(actual.truncatedBy, expected.truncatedBy, JSON.stringify(request));
  }
});

test("search honors skipPath and counts the skipped candidates", async () => {
  const root = await mixedTree();
  const sandbox = createSandboxRepositoryOperations(createLocalSandbox(), { workspaceRoot: root });
  const result = await sandbox.search({ root, query: "needle", skipPath: (rel) => rel.startsWith("b/") });
  assert.deepEqual(
    result.matches.map((match) => match.path),
    ["a.ts", "a.ts", "src/-dash.ts"],
  );
  assert.equal(result.filesSkippedProtected, 2);
});

test("grep_exit_2_falls_back_and_says_so", async () => {
  const root = await mixedTree();
  const local = createSandboxRepositoryOperations(createLocalSandbox(), { workspaceRoot: root });
  const noGrep = createLocalSandbox((request) => (request.args[1] === SANDBOX_FS_SCRIPTS.grepList ? { exitCode: 2 } : undefined));
  const fallback = createSandboxRepositoryOperations(noGrep, { workspaceRoot: root });
  const expected = await local.search({ root, query: "needle" });
  const actual = await fallback.search({ root, query: "needle" });
  assert.equal(actual.fallback, "no-grep");
  assert.equal(expected.fallback, undefined);
  assert.deepEqual(actual.matches, expected.matches);
  assert.ok(noGrep.execs.some((exec) => exec.script === SANDBOX_FS_SCRIPTS.find));
});

test("oversize_files_are_counted_not_read", async () => {
  const root = await tempRoot();
  await put(root, "big.txt", `needle\n${"x".repeat(10_000)}\n`);
  await put(root, "small.txt", "needle\n");
  const sandbox = createLocalSandbox();
  const repo = createSandboxRepositoryOperations(sandbox, { workspaceRoot: root, limits: { maxFileBytes: 100 } });
  const result = await repo.search({ root, query: "needle" });
  assert.equal(result.filesSkippedOversize, 1);
  assert.deepEqual(
    result.matches.map((match) => match.path),
    ["small.txt"],
  );
  const batch = sandbox.execs.filter((exec) => exec.script === SANDBOX_FS_SCRIPTS.batch);
  assert.equal(batch.length, 1);
  assert.ok(batch[0]!.stdoutBytes < 100, `the batch read ${batch[0]!.stdoutBytes} bytes`);
});

test("search stops at the scan budget like the host walk", async () => {
  const root = await tempRoot();
  for (let i = 0; i < 5; i++) await put(root, `f${i}.txt`, `needle ${"y".repeat(40)}\n`);
  const sandbox = createSandboxRepositoryOperations(createLocalSandbox(), { workspaceRoot: root, limits: { maxScanBytes: 120 } });
  const host = createLocalRepositoryOperations({ maxScanBytes: 120, maxConcurrency: 1 });
  const expected = await host.search({ root, query: "needle" });
  const actual = await sandbox.search({ root, query: "needle" });
  assert.equal(actual.truncatedBy, "scan");
  assert.deepEqual(actual.matches, expected.matches);
  assert.equal(actual.scannedBytes, expected.scannedBytes);
});

test("search_finds_files_in_a_workspace_below_a_dot_directory", async () => {
  // GNU grep matches `--exclude-dir=.*` against every path suffix of the start, so it skipped the whole tree.
  const root = join(await tempRoot(), ".work", "ws");
  await put(root, "src/a.ts", "needle\n");
  await put(root, ".hidden/b.ts", "needle\n");
  const repo = createSandboxRepositoryOperations(createLocalSandbox(), { workspaceRoot: root });
  const paths = async (request: Omit<RepositorySearchRequest, "root" | "query">) =>
    (await repo.search({ root, query: "needle", ...request })).matches.map((match) => match.path);
  assert.deepEqual(await paths({}), ["src/a.ts"]);
  assert.deepEqual(await paths({ path: "src" }), ["src/a.ts"]);
  assert.deepEqual(await paths({ includeHidden: true }), [".hidden/b.ts", "src/a.ts"]);
});

test("empty_grep_output_with_exit_0_is_not_no_matches", async () => {
  // Exit 0 says grep printed a file; no output then means the output was lost.
  const root = await mixedTree();
  const lost = createLocalSandbox((request) => (request.args[1] === SANDBOX_FS_SCRIPTS.grepList ? { exitCode: 0 } : undefined));
  const result = await createSandboxRepositoryOperations(lost, { workspaceRoot: root }).search({ root, query: "needle" });
  assert.ok(result.matches.length > 0);
  assert.equal(result.fallback, "no-grep");
});

test("list reads kinds and sizes in one batch exec", async () => {
  const root = await mixedTree();
  const sandbox = createLocalSandbox();
  const repo = createSandboxRepositoryOperations(sandbox, { workspaceRoot: root });
  const result = await repo.list({ root });
  assert.equal(sandbox.execs.length, 2, "one find, one batch");
  assert.deepEqual(
    result.entries.find((entry) => entry.path === "a.ts"),
    { path: "a.ts", kind: "file", size: 28 },
  );
  assert.equal(result.entries.find((entry) => entry.path === "b")?.kind, "directory");
});

test("read_is_one_exec", async () => {
  const root = await tempRoot();
  await put(root, "note.txt", "hello\nworld\n");
  const sandbox = createLocalSandbox();
  const { tools } = createSandboxCodingComposition(root, { workspaceMode: "sandbox", sandbox, workspaceRoot: root });
  const read = tools.find((tool) => tool.name === "read")!;
  const result = await read.execute({ path: "note.txt" }, ctx());
  assert.equal(result.error, undefined);
  assert.match(JSON.stringify(result.content), /world/);
  assert.equal(sandbox.execs.length, 1);
  const missing = await read.execute({ path: "nope.txt" }, ctx());
  assert.ok(missing.error !== undefined || /ENOENT/.test(JSON.stringify(missing.content)));
});

test("edit_is_two_execs_with_stdin", async () => {
  const root = await tempRoot();
  await put(root, "code.ts", "const a = 1;\r\nconst b = 2;\r\n");
  const sandbox = createLocalSandbox();
  const { tools } = createSandboxCodingComposition(root, { workspaceMode: "sandbox", sandbox, workspaceRoot: root });
  const read = tools.find((tool) => tool.name === "read")!;
  const edit = tools.find((tool) => tool.name === "edit")!;
  assert.equal((await read.execute({ path: "code.ts" }, ctx())).error, undefined);
  const before = sandbox.execs.length;
  const result = await edit.execute({ path: "code.ts", edits: [{ oldText: "const b = 2;", newText: "const b = 3;" }] }, ctx());
  assert.equal(result.error, undefined, JSON.stringify(result.content));
  assert.equal(sandbox.execs.length - before, 2);
  assert.equal(await readFile(join(root, "code.ts"), "utf8"), "const a = 1;\r\nconst b = 3;\r\n");
});

test("the read probe is not reused across event-loop turns", async () => {
  const root = await tempRoot();
  await put(root, "f.txt", "old\n");
  const sandbox = createLocalSandbox();
  const { read } = createSandboxFilesystemOperations(sandbox, { workspaceRoot: root });
  await read.access(join(root, "f.txt"));
  await writeFile(join(root, "f.txt"), "new\n");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await read.readFile(join(root, "f.txt"), { maxBytes: 100 })).toString("utf8"), "new\n");
  assert.equal(sandbox.execs.length, 2);
});
