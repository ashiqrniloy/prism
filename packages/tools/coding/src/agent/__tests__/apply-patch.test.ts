// Plan 275 Task 4: `apply_patch` applies every hunk of every file, or writes nothing.
import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, ToolExecutionContext } from "@arnilo/prism";
import { createTwoFilesPatch } from "diff";
import { type ApplyPatchToolOptions, createApplyPatchTool, createCodingTools, createEditTool } from "../index.js";
import type { CodingLifecycleEvent } from "../lifecycle-events.js";
import { hostMultiFileOperations } from "../multi-file-write.js";
import { createReadPathSet } from "../read-path-set.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "apply-patch-"));
});
afterEach(async () => {
  await chmod(join(cwd, "locked"), 0o755).catch(() => undefined);
  await rm(cwd, { recursive: true, force: true });
});

const ctx = (): ToolExecutionContext => ({ sessionId: "s", runId: "r", toolCallId: "t" });
const run = (patch: string, options?: ApplyPatchToolOptions, args: JsonObject = {}) =>
  createApplyPatchTool(cwd, options).execute({ patch, ...args }, ctx());
const put = async (name: string, content: string | Buffer) => {
  await mkdir(join(cwd, name, ".."), { recursive: true });
  await writeFile(join(cwd, name), content);
};
const get = (name: string) => readFile(join(cwd, name), "utf8");
const diff = (name: string, before: string, after: string) => createTwoFilesPatch(`a/${name}`, `b/${name}`, before, after);
const replace = (name: string, from: string, to: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const text = (result: Awaited<ReturnType<typeof run>>) => (result.content?.[0]?.type === "text" ? result.content[0].text : "");

test("two_file_patch_applies_both", async () => {
  await put("a.ts", "one\ntwo\nthree\n");
  await put("src/b.ts", "x\n");
  const events: CodingLifecycleEvent[] = [];
  const result = await run(diff("a.ts", "one\ntwo\nthree\n", "one\n2\nthree\nfour\n") + replace("src/b.ts", "x", "y"), {
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.error, undefined);
  assert.equal(await get("a.ts"), "one\n2\nthree\nfour\n");
  assert.equal(await get("src/b.ts"), "y\n");
  assert.equal(text(result), "Patched 2 file(s):\na.ts +2 -1\nsrc/b.ts +1 -1");
  assert.deepEqual(result.metadata, {
    files: [
      { path: join(cwd, "a.ts"), added: 2, removed: 1, op: "modify" },
      { path: join(cwd, "src/b.ts"), added: 1, removed: 1, op: "modify" },
    ],
  });
  assert.deepEqual(
    events.map((event) => event.type === "file_changed" && [event.path, event.op]),
    [
      [join(cwd, "a.ts"), "edit"],
      [join(cwd, "src/b.ts"), "edit"],
    ],
  );
});

test("second_file_hunk_mismatch_writes_nothing", async () => {
  await put("a", "one\n");
  await put("b", "other\n");
  const result = await run(replace("a", "one", "two") + replace("b", "one", "two"));
  assert.match(String(result.error?.message), /hunk does not fit b: @@ -1 \+1 @@; nothing was written/);
  assert.equal(await get("a"), "one\n");
  assert.equal(await get("b"), "other\n");
});

test("a modify of a missing file and an add of an existing file write nothing", async () => {
  await put("a", "one\n");
  await put("have", "x\n");
  assert.match(String((await run(replace("a", "one", "two") + replace("gone", "x", "y"))).error?.message), /gone does not exist/);
  const add = "--- /dev/null\n+++ b/have\n@@ -0,0 +1 @@\n+new\n";
  assert.match(String((await run(replace("a", "one", "two") + add)).error?.message), /have already exists/);
  assert.equal(await get("a"), "one\n");
  assert.equal(await get("have"), "x\n");
});

test("write_failure_restores_earlier_files: bytes and mode, a deleted file, and an added one", async () => {
  await put("a", "one\r\n");
  await chmod(join(cwd, "a"), 0o751);
  await put("b", "gone\n");
  await put("locked/z", "one\n");
  await chmod(join(cwd, "locked"), 0o555);
  const patch =
    replace("a", "one", "two") +
    "--- a/b\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n" +
    "--- /dev/null\n+++ b/c\n@@ -0,0 +1 @@\n+new\n" +
    replace("locked/z", "one", "two");
  const result = await run(patch);
  assert.match(String(result.error?.message), /Writing .*locked\/z failed: .*Every file already written was restored/);
  assert.equal(await get("a"), "one\r\n");
  assert.equal((await stat(join(cwd, "a"))).mode & 0o777, 0o751);
  assert.equal(await get("b"), "gone\n");
  assert.equal(await get("locked/z"), "one\n");
  assert.deepEqual((await readdir(cwd)).sort(), ["a", "b", "locked"]);
});

test("a failed restore names the file it left changed", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  const operations = {
    ...hostMultiFileOperations,
    async writeFile(path: string, content: string | Buffer, options?: { mode?: number }) {
      if (path.endsWith("b") || options?.mode !== undefined) throw new Error("disk full");
      await hostMultiFileOperations.writeFile(path, content);
    },
  };
  const result = await run(replace("a", "one", "two") + replace("b", "one", "two"), { operations });
  assert.match(String(result.error?.message), new RegExp(`Could not restore: ${join(cwd, "a")} \\(disk full\\)`));
});

test("an abort during the writes restores what was written", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  const controller = new AbortController();
  const operations = {
    ...hostMultiFileOperations,
    async writeFile(...args: Parameters<typeof hostMultiFileOperations.writeFile>) {
      await hostMultiFileOperations.writeFile(...args);
      controller.abort();
    },
  };
  const tool = createApplyPatchTool(cwd, { operations });
  const result = await tool.execute(
    { patch: replace("a", "one", "two") + replace("b", "one", "two") },
    { ...ctx(), signal: controller.signal },
  );
  assert.match(String(result.error?.message), /Operation aborted.*restored/);
  assert.equal(await get("a"), "one\n");
});

test("read-only file is refused before anything is written", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  await chmod(join(cwd, "b"), 0o444);
  assert.match(String((await run(replace("a", "one", "two") + replace("b", "one", "two"))).error?.message), /EACCES/);
  assert.equal(await get("a"), "one\n");
});

test("add_and_delete_entries_work, empty files included", async () => {
  await put("old", "x\ny\n");
  await put("empty", "");
  const result = await run(
    [
      "diff --git a/new/dir/f b/new/dir/f",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/new/dir/f",
      "@@ -0,0 +1,2 @@",
      "+x",
      "+y",
      "\\ No newline at end of file",
      "diff --git a/old b/old",
      "deleted file mode 100755",
      "--- a/old",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-x",
      "-y",
      "diff --git a/blank b/blank",
      "new file mode 100644",
      "diff --git a/empty b/empty",
      "deleted file mode 100644",
      "",
    ].join("\n"),
  );
  assert.equal(result.error, undefined);
  assert.equal(await get("new/dir/f"), "x\ny");
  assert.equal(await get("blank"), "");
  assert.deepEqual((await readdir(cwd)).sort(), ["blank", "new"]);
});

test("a delete that leaves lines behind is refused", async () => {
  await put("a", "x\ny\n");
  const result = await run("--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n");
  assert.match(String(result.error?.message), /does not remove all of its lines/);
  assert.equal(await get("a"), "x\ny\n");
  assert.match(String((await run("diff --git a/a b/a\ndeleted file mode 100644\n")).error?.message), /does not remove all of its lines/);
});

test("rename_entry_is_refused, and so are copies, modes, binary patches and entries without hunks", async () => {
  await put("a", "one\n");
  const cases: [string, RegExp][] = [
    ["--- a/a\n+++ b/c\n@@ -1 +1 @@\n-one\n+two\n", /^apply_patch: renames are not supported; use move$/],
    ["diff --git a/a b/c\nsimilarity index 100%\nrename from a\nrename to c\n", /renames are not supported; use move/],
    ["diff --git a/a b/c\ncopy from a\ncopy to c\n", /copies are not supported/],
    ["diff --git a/a b/a\nold mode 100644\nnew mode 100755\n", /modes and links are not supported/],
    ["diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc/passwd\n", /links are not supported/],
    ["diff --git a/n b/n\nnew file mode 100644\nBinary files /dev/null and b/n differ\n", /binary patches/],
    ["diff --git a/n b/n\nnew file mode 100644\nGIT binary patch\nliteral 1\nIcmZ\n", /binary patches/],
    ["--- a/a\n+++ b/a\n", /no hunks/],
    [`--- ${join("/", "etc", "x")}\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n`, /absolute paths/],
    ["--- a/../x\n+++ b/../x\n@@ -1 +1 @@\n-one\n+two\n", /escapes workspace root/],
  ];
  for (const [patch, message] of cases) assert.match(String((await run(patch)).error?.message), message, patch);
  assert.deepEqual(await readdir(cwd), ["a"]);
  assert.equal(await get("a"), "one\n");
});

test("a patch whose changes could not all be read is refused", async () => {
  await put("a", "one\n\nend\n");
  for (const patch of [
    "just words",
    "",
    "@@ -1 +1 @@\n-one\n+two\n",
    // An understated count: the parser would skip the blank line and drop the last change.
    "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-one\n+two\n\n+lost\n",
    "--- a/a\n+++ b/a\n@@ -1 +1 @@\n-one\n+two\n\n@@-3 +3@@\n-end\n+END\n",
    "--- a/a\n+++ b/a\n@@ ... @@\n-one\n",
  ]) {
    assert.ok((await run(patch)).error, patch);
  }
  assert.equal(await get("a"), "one\n\nend\n");
});

test("crlf_file_keeps_its_endings", async () => {
  await put("a", "one\r\ntwo\r\nthree\r\n");
  assert.equal((await run(diff("a", "one\ntwo\nthree\n", "one\n2\nthree\nfour\n"))).error, undefined);
  assert.equal(await get("a"), "one\r\n2\r\nthree\r\nfour\r\n");
  // A diff that itself carries CRLF.
  assert.equal((await run(diff("a", "one\r\n2\r\nthree\r\nfour\r\n", "one\r\n3\r\nthree\r\nfour\r\n"))).error, undefined);
  assert.equal(await get("a"), "one\r\n3\r\nthree\r\nfour\r\n");
});

test("mixed line endings: untouched lines keep their bytes, and a diff that converts endings is exact", async () => {
  await put("a", "one\r\ntwo\nthree\r\nfour\n");
  assert.equal((await run(diff("a", "one\ntwo\nthree\nfour\n", "one\ntwo\n3\nfour\n"))).error, undefined);
  assert.equal(await get("a"), "one\r\ntwo\n3\r\nfour\n");
  assert.equal((await run(diff("a", "one\r\ntwo\n3\r\nfour\n", "one\ntwo\n3\r\nfour\n"))).error, undefined);
  assert.equal(await get("a"), "one\ntwo\n3\r\nfour\n");
});

test("a BOM and a missing final newline round-trip", async () => {
  await put("bom", "\uFEFFone\ntwo\n");
  assert.equal((await run(replace("bom", "one", "1"))).error, undefined);
  assert.equal(await get("bom"), "\uFEFF1\ntwo\n");
  assert.equal((await run(diff("bom", "\uFEFF1\ntwo\n", "\uFEFFone\ntwo\n"))).error, undefined);
  assert.equal(await get("bom"), "\uFEFFone\ntwo\n");
  // Every combination of a final newline before and after.
  for (const [before, after] of [
    ["a\nb", "a\nc"],
    ["a\nb", "a\nb\n"],
    ["a\nb\n", "a\nb"],
    ["a\nb", "a\nb\nc\n"],
    ["a\r\nb", "a\r\nb\r\nc"],
    ["a\nb", "0\na\nb"],
  ] as const) {
    await put("f", before);
    assert.equal((await run(diff("f", before, after))).error, undefined, JSON.stringify([before, after]));
    assert.equal(await get("f"), after);
  }
  // Without the marker the patch does not know the file is unterminated: lines never join, and it stays so.
  await put("f", "a\r\nb");
  assert.equal((await run("--- a/f\n+++ b/f\n@@ -2 +2,2 @@\n b\n+c\n")).error, undefined);
  assert.equal(await get("f"), "a\r\nb\r\nc");
  // A marker that is wrong about the file does not fit.
  await put("f", "a\nb\n");
  assert.match(
    String((await run("--- a/f\n+++ b/f\n@@ -2 +2 @@\n-b\n\\ No newline at end of file\n+c\n")).error?.message),
    /hunk does not fit f: @@ -2 \+2 @@/,
  );
});

test("hunks fit at a drifted line, in order, and several per file", async () => {
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`);
  const before = `${lines.join("\n")}\n`;
  const after = before.replace("line 5\n", "FIVE\nextra\n").replace("line 30\n", "").replace("line 55\n", "55\n");
  const patch = diff("a", before, after);
  assert.equal(patch.match(/^@@/gm)?.length, 3);
  await put("a", `added\nabove\n${before}`);
  assert.equal((await run(patch)).error, undefined);
  assert.equal(await get("a"), `added\nabove\n${after}`);
  await put("a", before.replace("line 31\n", "changed\n"));
  assert.match(String((await run(patch)).error?.message), /hunk does not fit a: @@ -27,9 \+28,8 @@/);
});

test("a hunk off its stated line must fit at one place only, and a moved one is reported", async () => {
  const twins = "def a():\n    x = 1\n    return x\n#\n#\n#\n#\n#\ndef b():\n    x = 1\n    return x\n";
  await put("f", twins);
  const patch = (header: string) => `--- a/f\n+++ b/f\n${header}\n     x = 1\n-    return x\n+    return x + 1\n`;
  assert.equal(
    (await run(patch("@@ -4,2 +4,2 @@ def b():"))).error?.message,
    "apply_patch: hunk does not fit f at its stated line and fits at lines 2, 10; add context lines: @@ -4,2 +4,2 @@ def b():; nothing was written.",
  );
  assert.equal(await get("f"), twins);
  // At its stated line it is taken, twin or not.
  assert.equal(text(await run(patch("@@ -10,2 +10,2 @@"))), "Patched 1 file(s):\nf +1 -1");
  assert.equal(await get("f"), twins.replace(/return x\n$/, "return x + 1\n"));
  assert.equal(text(await run(patch("@@ -4,2 +4,2 @@"))), "Patched 1 file(s):\nf +1 -1 (hunk 1 applied at line 2)");
  await put("f", "new\none\ntwo\nthree\n");
  const two = "--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n-one\n+1\n+1b\n@@ -3 +4 @@\n-three\n+3\n";
  assert.equal(text(await run(two)), "Patched 1 file(s):\nf +3 -2 (hunk 1 applied at line 2, hunk 2 applied at line 5)");
  assert.equal(await get("f"), "new\n1\n1b\ntwo\n3\n");
});

test("blank LF lines of a CRLF patch count when they fit", async () => {
  await put("h", "a\r\n\nb\r\n");
  assert.equal((await run(diff("h", "a\r\n\nb\r\n", "a\r\n\r\nb\r\n"))).error, undefined);
  assert.equal(await get("h"), "a\r\n\r\nb\r\n");
  await put("i", "\n");
  assert.equal((await run("--- a/i\n+++ b/i\n@@ -1 +1,2 @@\n \n+n2\r\n")).error, undefined);
  assert.equal(await get("i"), "\nn2\r\n");
  // A CRLF patch whose blank lines lost their CR still fits a CRLF file.
  await put("j", "a\r\n\r\nb\r\n");
  assert.equal((await run("--- a/j\n+++ b/j\n@@ -1,3 +1,3 @@\n a\r\n \n-b\r\n+c\r\n")).error, undefined);
  assert.equal(await get("j"), "a\r\n\r\nc\r\n");
});

test("random diffs apply to the same bytes as the diff's target", async () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 150; round++) {
    const make = () =>
      Array.from({ length: random(14) }, () => `${"abc"[random(3)]}${["\n", "\r\n"][random(8) === 0 ? 1 : 0]}`).join("") +
      (random(3) === 0 ? "end" : "");
    const before = make();
    const after = make();
    if (before === after || before === "" || after === "") continue;
    await put("f", before);
    const result = await run(diff("f", before, after));
    assert.equal(result.error, undefined, JSON.stringify([before, after]));
    assert.equal(await get("f"), after, JSON.stringify([before, after]));
  }
});

test("binary, non-UTF-8 and unchanged files are refused", async () => {
  await put("nul", "one\n\0");
  await put("latin", Buffer.from([0x6f, 0x6e, 0x65, 0x0a, 0xe9, 0x0a]));
  await put("a", "one\n");
  assert.match(String((await run(replace("nul", "one", "two"))).error?.message), /refuses binary file nul/);
  assert.match(String((await run(replace("latin", "one", "two"))).error?.message), /latin: not valid UTF-8/);
  assert.match(String((await run(replace("a", "one", "one"))).error?.message), /changes nothing in a/);
});

test("quoted names, timestamps, unprefixed names and names the tools would expand", async () => {
  await put('q"\u00e9 b', "one\n");
  await put("t s", "one\n");
  await put("src/a", "one\n");
  await put("@types/x", "one\n");
  await put("~/x", "one\n");
  const result = await run(
    '--- "a/q\\"\\303\\251 b"\n+++ "b/q\\"\\303\\251 b"\n@@ -1 +1 @@\n-one\n+two\n' +
      "--- a/t s\t2020-01-01 00:00:00\n+++ b/t s\t2020-01-02 00:00:00\n@@ -1 +1 @@\n-one\n+two\n" +
      "--- src/a\n+++ src/a\n@@ -1 +1 @@\n-one\n+two\n" +
      replace("@types/x", "one", "two") +
      replace("~/x", "one", "two"),
  );
  assert.equal(result.error, undefined);
  for (const name of ['q"\u00e9 b', "t s", "src/a", "@types/x", "~/x"]) assert.equal(await get(name), "two\n", name);
});

test("a Unicode space in a patch name is not an ASCII space", async () => {
  await put("a b.txt", "x\n");
  await put("a\u00a0b.txt", "x\n");
  await put("only\u202fPM.png", "x\n");
  const removal = (name: string) => `--- a/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`;
  assert.equal((await run(removal("a\u00a0b.txt") + replace("only\u202fPM.png", "x", "y"))).error, undefined);
  assert.deepEqual((await readdir(cwd)).sort(), ["a b.txt", "only\u202fPM.png"]);
  assert.equal(await get("only\u202fPM.png"), "y\n");
});

test("a path that is a file and a directory in one patch is refused before anything is written", async () => {
  await put("a", "precious\n");
  await put("a-x", "one\n");
  await put("d/f", "one\n");
  const add = (name: string) => `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+new\n`;
  const removal = (name: string, line: string) => `--- a/${name}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${line}\n`;
  for (const [patch, name] of [
    [removal("a", "precious") + replace("a-x", "one", "two") + add("a/b/c"), "a"],
    [removal("d/f", "one") + add("d"), "d"],
  ] as const) {
    assert.equal(
      (await run(patch)).error?.message,
      `apply_patch: patch uses ${name} as a file and as a directory; use two calls; nothing was written.`,
    );
  }
  assert.deepEqual((await readdir(cwd)).sort(), ["a", "a-x", "d"]);
  assert.equal(await get("a"), "precious\n");
});

test("deletes come last, so a failed write leaves a hard link in place", async () => {
  await put("h1", "one\n");
  await link(join(cwd, "h1"), join(cwd, "h2"));
  await put("locked/z", "one\n");
  await chmod(join(cwd, "locked"), 0o555);
  const result = await run(`--- a/h1\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n${replace("locked/z", "one", "two")}`);
  assert.match(String(result.error?.message), /Every file already written was restored/);
  assert.equal((await stat(join(cwd, "h1"))).ino, (await stat(join(cwd, "h2"))).ino);
});

test("two entries for one file are refused, through a link or a hard link too", async () => {
  await put("d/a", "one\n");
  await symlink("d", join(cwd, "alias"));
  await link(join(cwd, "d/a"), join(cwd, "hard"));
  for (const other of ["d/a", "alias/a", "hard"]) {
    const result = await run(replace("d/a", "one", "two") + replace(other, "one", "three"));
    assert.match(String(result.error?.message), /more than once|one file twice/, other);
  }
  assert.equal(await get("d/a"), "one\n");
});

test("deleting through a symbolic link is refused; a modify follows it and keeps it", async () => {
  await put("real", "one\n");
  await symlink("real", join(cwd, "ln"));
  assert.match(String((await run("--- a/ln\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n")).error?.message), /symbolic link/);
  assert.equal((await run(replace("ln", "one", "two"))).error, undefined);
  assert.equal(await get("real"), "two\n");
});

test("file count and patch size are bounded before anything is read", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  const two = replace("a", "one", "two") + replace("b", "one", "two");
  assert.match(String((await run(two, { ceilings: { patchFiles: 1 } })).error?.message), /names 2 files, exceeds 1 limit/);
  assert.match(
    String((await run(replace("a", "one", "\u00e9".repeat(40)), { maxPatchBytes: 100 })).error?.message),
    /bytes, exceeds 100 byte/,
  );
  assert.equal(await get("a"), "one\n");
});

test("the read-before-write guard covers modified and deleted files, not added ones", async () => {
  await put("a", "one\n");
  const readPathSet = createReadPathSet();
  const options = { requireReadBeforeWrite: true, readPathSet };
  assert.equal(JSON.stringify(createApplyPatchTool(cwd).parameters).includes("force"), false);
  const add = "--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+new\n";
  assert.match(String((await run(add + replace("a", "one", "two"), options)).error?.message), /Refusing apply_patch to a: not read/);
  assert.match(String((await run("--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n", options)).error?.message), /Refusing apply_patch to a/);
  assert.equal((await run(add, options)).error, undefined);
  readPathSet.add(join(cwd, "a"));
  assert.equal((await run(replace("a", "one", "two"), options)).error, undefined);
  readPathSet.clear();
  assert.equal((await run(replace("a", "two", "three"), options, { force: true })).error, undefined);
});

test("concurrent_edit_waits_for_the_patch", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writing!: () => void;
  const started = new Promise<void>((resolve) => {
    writing = resolve;
  });
  const operations = {
    ...hostMultiFileOperations,
    async writeFile(...args: Parameters<typeof hostMultiFileOperations.writeFile>) {
      writing();
      await gate;
      await hostMultiFileOperations.writeFile(...args);
    },
  };
  const patch = run(replace("a", "one", "two") + replace("b", "one", "two"), { operations });
  await started;
  let edited = false;
  const edit = Promise.resolve(createEditTool(cwd).execute({ path: "b", edits: [{ oldText: "two", newText: "three" }] }, ctx())).then(
    (result) => {
      edited = true;
      return result;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(edited, false);
  release();
  assert.equal((await patch).error, undefined);
  assert.equal((await edit).error, undefined);
  assert.equal(await get("b"), "three\n");
});

test("patches and moves over the same files in opposite orders do not deadlock", async () => {
  await put("a", "one\n");
  await put("b", "one\n");
  const move = createCodingTools(cwd, { shellAvailable: false }).find((tool) => tool.name === "move");
  assert.ok(move);
  const calls = [];
  for (let i = 0; i < 10; i++) {
    calls.push(run(replace("b", "one", "two") + replace("a", "one", "two")), run(replace("a", "two", "one") + replace("b", "two", "one")));
    calls.push(move.execute({ from: "b", to: "a" }, ctx()), move.execute({ from: "a", to: "b" }, ctx()));
  }
  await Promise.all(calls);
  assert.equal(await get("a"), await get("b"));
});

test("apply_patch is left out when write runs on custom operations it does not share", () => {
  const operations = { writeFile: async () => {}, mkdir: async () => {} };
  const names = (options: Parameters<typeof createCodingTools>[1]) => createCodingTools(cwd, options).map((tool) => tool.name);
  assert.equal(names({ write: { operations } }).includes("apply_patch"), false);
  assert.equal(names({ write: { operations }, applyPatch: { operations: hostMultiFileOperations } }).includes("apply_patch"), true);
});
