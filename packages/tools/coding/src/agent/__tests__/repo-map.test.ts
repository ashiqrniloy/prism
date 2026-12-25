import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { emulateReadScript } from "../../security/__tests__/memory-fs-scripts.js";
import type { DisposableSandbox } from "../../security/index.js";
import { createSandboxFilesystemOperations, createSandboxRepositoryOperations, SANDBOX_FS_SCRIPTS } from "../../security/index.js";
import { createGitAwareRepositoryOperations } from "../git-aware-repository.js";
import { createRepoMapTool, type RepoMapToolOptions } from "../repo-map-tool.js";
import type { RepositoryOperations } from "../repository.js";

const ctx = (signal?: AbortSignal): ToolExecutionContext => ({
  sessionId: "s",
  runId: "r",
  toolCallId: "t",
  ...(signal ? { signal } : {}),
});
const textOf = (result: ToolResult): string => {
  const block = result.content?.[0];
  return block?.type === "text" ? block.text : "";
};

async function withTree(files: Readonly<Record<string, string | Buffer>>, run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "repo-map-")));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), content);
    }
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const map = (cwd: string, args: Record<string, unknown> = {}, options?: RepoMapToolOptions, signal?: AbortSignal) =>
  Promise.resolve(createRepoMapTool(cwd, options).execute(args as never, ctx(signal)));

test("repo_map lists files in listing order with their declarations", async () => {
  await withTree(
    {
      "README.md": "class No {}\n",
      "logo.png": "x",
      "fake.ts": Buffer.from("class No {}\0"),
      "node_modules/p/i.js": "class No {}",
      ".env.ts": "class No {}",
      "src/a.ts": "// top\nexport function load() {}\nclass Store {}\n",
      "src/b.py": "def run():\n  pass\n",
    },
    async (cwd) => {
      const all = await map(cwd);
      assert.equal(all.error, undefined);
      assert.equal(textOf(all), "README.md\nfake.ts\nsrc/a.ts\n  function load :2\n  class Store :3\nsrc/b.py\n  function run :1");
      assert.equal(all.metadata?.truncated, false);
      assert.equal(all.metadata?.declarations, 3);
      assert.equal(textOf(await map(cwd, { path: "src" })), "src/a.ts\n  function load :2\n  class Store :3\nsrc/b.py\n  function run :1");
      assert.equal(textOf(await map(cwd, { path: "src/b.py" })), "src/b.py\n  function run :1");
      assert.equal(textOf(await map(cwd, { path: ".env.ts" })), ".env.ts\n  class No :1");
    },
  );
});

test("repo_map uses git ls-files in a work tree, so ignored files are left out", async () => {
  await withTree({ ".gitignore": "gen/\n", "gen/x.ts": "class No {}", "b.ts": "class B {}", "a/z.ts": "class Z {}" }, async (cwd) => {
    execFileSync("git", ["init", "-q"], { cwd });
    const operations = createGitAwareRepositoryOperations(cwd);
    assert.equal(textOf(await map(cwd, {}, { operations })), "a/z.ts\n  class Z :1\nb.ts\n  class B :1");
    assert.equal(textOf(await map(cwd, { path: "a" }, { operations })), "a/z.ts\n  class Z :1");
  });
});

test("repo_map refuses a path outside its roots and lists an extra root by absolute path", async () => {
  await withTree({ "ws/a.ts": "class A {}", "other/b.ts": "class B {}" }, async (base) => {
    const cwd = join(base, "ws");
    await symlink(join(base, "other"), join(cwd, "link"));
    for (const path of ["../other", join(base, "other"), "link"]) {
      const refused = await map(cwd, { path });
      assert.match(String(refused.error?.message), /path escapes workspace root/, path);
    }
    const other = join(base, "other");
    // The git-aware listing is bound to cwd, so an extra root must not go through `operations`.
    const operations = { list: () => Promise.reject(new Error("bound to cwd")) } as unknown as RepositoryOperations;
    const extra = await map(
      cwd,
      { path: other },
      { roots: [other], operations, documentSymbols: async () => [{ kind: "x", name: "y", line: 1 }] },
    );
    assert.equal(textOf(extra), `${join(other, "b.ts")}\n  class B :1`);
    assert.match(String((await map(cwd, { path: "missing" })).error?.message), /cannot open path/);
  });
});

test("protected_files_are_skipped", async () => {
  await withTree({ "a.ts": "class A {}", "secrets/key.ts": "class Key {}" }, async (cwd) => {
    const asked: string[] = [];
    const options: RepoMapToolOptions = {
      skipPath: (path) => path.startsWith("secrets/"),
      documentSymbols: async (file) => {
        asked.push(file);
        return undefined;
      },
    };
    const result = await map(cwd, {}, options);
    assert.equal(textOf(result), "a.ts\n  class A :1");
    assert.equal(result.metadata?.filesSkippedProtected, 1);
    assert.deepEqual(asked, ["a.ts"]);
    // As in grep, a file the call names is left to the hook's ask.
    assert.equal(textOf(await map(cwd, { path: "secrets/key.ts" }, options)), "secrets/key.ts\n  class Key :1");
  });
});

test("output_is_truncated_at_max_bytes_with_a_count", async () => {
  const files = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [`f${String(i).padStart(2, "0")}.ts`, `class C${i} {}\nclass D${i} {}\n`]),
  );
  await withTree(files, async (cwd) => {
    for (const maxBytes of [256, 300, 517, 1_024]) {
      const result = await map(cwd, { maxBytes });
      const lines = textOf(result).split("\n");
      const shown = lines.filter((line) => line.startsWith("f")).length;
      assert.ok(shown > 0 && shown < 60, `${shown} files at ${maxBytes}`);
      assert.equal(lines.at(-1), `[repo_map truncated: ${60 - shown} more files]`);
      assert.ok(Buffer.byteLength(textOf(result)) <= maxBytes, `over ${maxBytes}`);
      assert.equal(result.metadata?.filesLeft, 60 - shown);
    }
    const byFiles = await map(cwd, { maxFiles: 2 });
    assert.equal(
      textOf(byFiles),
      "f00.ts\n  class C0 :1\n  class D0 :2\nf01.ts\n  class C1 :1\n  class D1 :2\n[repo_map truncated: 58 more files]",
    );
    const early = await map(cwd, {}, { repository: { maxFiles: 10 } });
    assert.equal(textOf(early).split("\n").at(-1), "[repo_map truncated: 0+ more files]");
  });
});

test("one file with more declarations than fit says how many are missing", async () => {
  const many = Array.from({ length: 200 }, (_, i) => `const v${i} = 1;`).join("\n");
  await withTree({ "a.ts": many }, async (cwd) => {
    const result = await map(cwd, { maxBytes: 512 });
    const lines = textOf(result).split("\n");
    const shown = lines.filter((line) => line.startsWith("  const")).length;
    assert.deepEqual(lines.slice(-2), [`  [${200 - shown} more declarations]`, "[repo_map truncated: 0 more files]"]);
    assert.ok(Buffer.byteLength(textOf(result)) <= 512);
  });
});

test("model limits are bounded by the ceilings", async () => {
  await withTree({ "a.ts": "" }, async (cwd) => {
    assert.match(String((await map(cwd, { maxFiles: 4_001 })).error?.message), /at most 4000/);
    assert.match(String((await map(cwd, { maxBytes: 262_145 })).error?.message), /at most 262144/);
    assert.match(String((await map(cwd, { maxBytes: 10 })).error?.message), /at least 256/);
    assert.match(String((await map(cwd, { maxFiles: 6 }, { ceilings: { repoMapFiles: 5 } })).error?.message), /at most 5/);
    assert.equal((await map(cwd, { maxFiles: 5_000 }, { ceilings: { repoMapFiles: 5_000 } })).error, undefined);
    assert.throws(() => createRepoMapTool(cwd, { ceilings: { repoMapBytes: 100 } }), /at least 256/);
  });
});

test("a file is read for its first 256 KiB only", async () => {
  const filler = "// filler line\n".repeat(20_000);
  await withTree({ "a.ts": `class First {}\n${filler}class Last {}\n` }, async (cwd) => {
    assert.equal(textOf(await map(cwd)), "a.ts\n  class First :1");
  });
});

test("reads stop once the byte budget is spent and stay within maxConcurrency", async () => {
  const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${String(i).padStart(3, "0")}.ts`, `class C${i} {}`]));
  await withTree(files, async (cwd) => {
    let active = 0;
    let peak = 0;
    let asked = 0;
    const result = await map(
      cwd,
      { maxBytes: 256 },
      {
        repository: { maxConcurrency: 3 },
        documentSymbols: async (file) => {
          asked++;
          peak = Math.max(peak, ++active);
          // Later files finish first; the output keeps the listing order.
          await new Promise((resolve) => setTimeout(resolve, file === "f000.ts" ? 20 : 1));
          active--;
          return [{ kind: "class", name: file, line: 1 }];
        },
      },
    );
    const shown = result.metadata?.files as number;
    assert.ok(shown > 1);
    assert.ok(asked <= shown + 3, `${asked} asked for ${shown} shown`);
    assert.equal(peak, 3);
    const paths = textOf(result)
      .split("\n")
      .filter((line) => line.startsWith("f"));
    assert.deepEqual(paths, [...paths].sort());
    assert.equal(paths[0], "f000.ts");
  });
});

test("a path cannot forge a line of the output", async () => {
  await withTree(
    {
      "a\n  class Forged :1\n[repo_map truncated: 9 more files].ts": "class A {}",
      "[slug].ts": "class S {}",
      "x\u2028y.md": "",
      " pad.md": "",
    },
    async (cwd) => {
      const lines = textOf(await map(cwd)).split("\n");
      assert.deepEqual(lines, [
        '" pad.md"',
        '"[slug].ts"',
        "  class S :1",
        '"a\\u000a  class Forged :1\\u000a[repo_map truncated: 9 more files].ts"',
        "  class A :1",
        '"x\\u2028y.md"',
      ]);
    },
  );
});

test("lsp_document_symbols_win_when_a_server_serves_the_file", async () => {
  await withTree({ "a.ts": "class Lexical {}", "b.py": "def lexical(): pass", "c.cs": "class C {}" }, async (cwd) => {
    const result = await map(
      cwd,
      {},
      {
        documentSymbols: async (file) =>
          file === "b.py"
            ? undefined
            : [
                { kind: "class", name: "From\nServer", line: 7 },
                { kind: "bad", name: "line", line: 0 },
              ],
      },
    );
    assert.equal(textOf(result), "a.ts\n  class From\\u000aServer :7\nb.py\n  function lexical :1\nc.cs\n  class From\\u000aServer :7");
  });
});

test("a failed or stuck server is not asked again and the lexical scan answers", async () => {
  const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${String(i).padStart(2, "0")}.ts`, `class C${i} {}`]));
  await withTree(files, async (cwd) => {
    const expected = textOf(await map(cwd));
    let asked = 0;
    const failing = async () => {
      asked++;
      throw new Error("server died");
    };
    assert.equal(textOf(await map(cwd, {}, { documentSymbols: failing, repository: { maxConcurrency: 2 } })), expected);
    assert.ok(asked <= 2, `${asked} requests`);

    asked = 0;
    const start = performance.now();
    const stuck = () => {
      asked++;
      return new Promise<never>(() => {});
    };
    const slow = await map(cwd, {}, { documentSymbols: stuck, repository: { maxConcurrency: 2, maxTimeMs: 3_000 } });
    assert.equal(textOf(slow), expected);
    assert.equal(asked, 2);
    assert.ok(performance.now() - start < 3_000, "one shared wait, not one per file");
  });
});

test("repo_map stops when the call is aborted", async () => {
  await withTree({ "a.ts": "class A {}" }, async (cwd) => {
    assert.match(String((await map(cwd, {}, {}, AbortSignal.abort())).error?.message), /aborted/);
    const controller = new AbortController();
    const stuck = () => {
      setTimeout(() => controller.abort(), 5);
      return new Promise<never>(() => {});
    };
    const result = await map(cwd, {}, { documentSymbols: stuck }, controller.signal);
    assert.equal(result.error?.message, "Operation aborted");
  });
});

test("repo_map reads a sandbox tree through its operations", async () => {
  const files = new Map([
    ["/workspace/src/b.ts", Buffer.from("class B {}\n")],
    ["/workspace/src/a.ts", Buffer.from(`class A {}\n${"// filler line\n".repeat(20_000)}`)],
    ["/workspace/src/.cache/x.ts", Buffer.from("class No {}\n")],
    ["/workspace/README.md", Buffer.from("hi\n")],
  ]);
  const sandbox = {
    async execFile(request: { args: readonly string[]; onData?: (data: Buffer) => void }) {
      const script = request.args[1] as string;
      const positional = request.args.slice(3);
      const emit = (data: Buffer) => request.onData?.(data);
      if (script === SANDBOX_FS_SCRIPTS.find) {
        // As `find -mindepth 1`: directories are listed too, and a file start lists nothing.
        const start = `${positional[0]}/`;
        const out = new Set<string>();
        for (const path of files.keys()) {
          for (let at = path.indexOf("/", start.length); path.startsWith(start) && at !== -1; at = path.indexOf("/", at + 1))
            out.add(path.slice(0, at));
          if (path.startsWith(start)) out.add(path);
        }
        emit(Buffer.from([...out, ""].join("\n")));
        return { exitCode: 0 };
      }
      const emulated = emulateReadScript(files, script, positional, emit);
      if (emulated === undefined) throw new Error("unexpected script");
      return emulated;
    },
  } as unknown as DisposableSandbox;
  const options: RepoMapToolOptions = {
    operations: createSandboxRepositoryOperations(sandbox),
    readOperations: createSandboxFilesystemOperations(sandbox).read,
  };
  assert.equal(textOf(await map("/workspace", {}, options)), "README.md\nsrc/a.ts\n  class A :1\nsrc/b.ts\n  class B :1");
  assert.equal(textOf(await map("/workspace", { path: "src" }, options)), "src/a.ts\n  class A :1\nsrc/b.ts\n  class B :1");
  assert.equal(textOf(await map("/workspace", { path: "src/b.ts" }, options)), "src/b.ts\n  class B :1");
  assert.equal(textOf(await map("/workspace", { path: "nope" }, options)), "(no files)");
  assert.match(String((await map("/workspace", { path: "/etc" }, options)).error?.message), /path escapes workspace root/);
});

test("the tool declares a read effect like glob", () => {
  const tool = createRepoMapTool("/tmp");
  assert.equal(tool.name, "repo_map");
  assert.equal(tool.kind, "search");
  assert.deepEqual(tool.effects, ["read"]);
});
