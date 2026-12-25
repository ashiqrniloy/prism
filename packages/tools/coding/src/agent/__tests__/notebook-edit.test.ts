import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, ToolExecutionContext, ToolResult } from "@arnilo/prism";
import { capture, type Mutation } from "../file-mutation-queue.js";
import type { CodingLifecycleEvent } from "../lifecycle-events.js";
import { createNotebookEditTool, type NotebookEditToolOptions } from "../notebook-edit.js";
import { createReadPathSet } from "../read-path-set.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

let counter = 0;
const ctx = (signal?: AbortSignal): ToolExecutionContext => ({ sessionId: "s", runId: "r", toolCallId: `tc-${counter++}`, signal });
const textOf = (result: ToolResult): string => {
  const block = result.content?.[0];
  return block?.type === "text" ? block.text : "";
};

/** Jupyter's own layout: one-space indent, sorted keys, a trailing newline. Cell `aa` holds values a JSON round trip changes. */
const NOTEBOOK = String.raw`{
 "cells": [
  {
   "cell_type": "code",
   "execution_count": 3,
   "id": "aa",
   "metadata": {
    "big": 12345678901234567890,
    "ratio": 1.0
   },
   "outputs": [
    {
     "name": "stdout",
     "output_type": "stream",
     "text": [
      "caf\u00e9 } ] \" \\\n"
     ]
    }
   ],
   "source": [
    "x = 1.0\n",
    "print(x)"
   ]
  },
  {
   "cell_type": "markdown",
   "id": "bb",
   "metadata": {},
   "source": [
    "# Title"
   ]
  },
  {
   "cell_type": "code",
   "execution_count": 1e2,
   "id": "cc",
   "metadata": {},
   "outputs": [],
   "source": []
  }
 ],
 "metadata": {
  "custom": 2.50
 },
 "nbformat": 4,
 "nbformat_minor": 5
}
`;

interface Cell {
  cell_type: string;
  id?: string;
  source: string | string[];
  outputs?: unknown[];
  execution_count?: number | null;
  [key: string]: unknown;
}
const cellsOf = (text: string): Cell[] => (JSON.parse(text.replace(/^\uFEFF/, "")) as { cells: Cell[] }).cells;

/** Run one call on `before` in a fresh directory; returns the result and the file's text afterwards. */
async function run(before: string | Buffer, args: JsonObject, options?: NotebookEditToolOptions) {
  const cwd = await mkdtemp(join(tmpdir(), "notebook-"));
  dirs.push(cwd);
  const file = join(cwd, "n.ipynb");
  await writeFile(file, before);
  const result = await createNotebookEditTool(cwd, options).execute({ path: "n.ipynb", ...args }, ctx());
  return { result, file, after: await readFile(file, "utf8") };
}

async function refused(before: string | Buffer, args: JsonObject, message: RegExp): Promise<void> {
  const { result, file } = await run(before, args);
  assert.match(result.error?.message ?? "no error", message);
  assert.deepEqual(await readFile(file), Buffer.from(before as string));
}

describe("notebook_edit", () => {
  test("notebook_replace_clears_outputs", async () => {
    const { result, file, after } = await run(NOTEBOOK, { operation: "replace", cellId: "aa", source: 'y = "é"\nprint(y)\n' });
    assert.equal(result.error, undefined);
    const [cell] = cellsOf(after);
    assert.deepEqual(cell.outputs, []);
    assert.equal(cell.execution_count, null);
    assert.deepEqual(cell.source, ['y = "é"\n', "print(y)\n"]);
    assert.equal(textOf(result), "Replaced cell 0 (id aa, code) in n.ipynb.");
    assert.deepEqual(result.metadata, { path: file, operation: "replace", index: 0, cellId: "aa" });
  });

  test("replace changes only the addressed cell's bytes, and unknown fields and numbers in it survive", async () => {
    const { after } = await run(NOTEBOOK, { operation: "replace", index: 0, source: "z" });
    const expected = NOTEBOOK.replace('"execution_count": 3', '"execution_count": null')
      .replace(/"outputs": \[\n {4}\{[\s\S]*?\n {3}\],/, () => '"outputs": [],')
      .replace(/"source": \[\n {4}"x[\s\S]*?\]/, () => '"source": [\n    "z"\n   ]');
    assert.equal(after, expected);
    assert.match(after, /12345678901234567890,\n {4}"ratio": 1\.0/);
  });

  test("notebook_insert_and_delete_by_id", async () => {
    const inserted = await run(NOTEBOOK, { operation: "insert", cellId: "aa", cellType: "markdown", source: "hello" });
    const cells = cellsOf(inserted.after);
    assert.deepEqual(
      cells.map((cell) => cell.id),
      ["aa", cells[1].id, "bb", "cc"],
    );
    assert.match(cells[1].id ?? "", /^[0-9a-f]{8}$/);
    assert.deepEqual(cells[1], { cell_type: "markdown", id: cells[1].id, metadata: {}, source: ["hello"] });
    assert.deepEqual(inserted.result.metadata, { path: inserted.file, operation: "insert", index: 1, cellId: cells[1].id });
    // Deleting the new cell restores the exact original bytes.
    const deleted = await run(inserted.after, { operation: "delete", cellId: cells[1].id as string });
    assert.equal(deleted.after, NOTEBOOK);
    assert.equal(textOf(deleted.result), `Deleted cell 1 (id ${cells[1].id}, markdown) in n.ipynb.`);
  });

  test("insert at the start, after the last cell and into an empty notebook round-trips with delete", async () => {
    const empty = '{\n "cells": [],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n';
    for (const [before, address, index] of [
      [NOTEBOOK, {}, 0],
      [NOTEBOOK, { index: 2 }, 3],
      [empty, {}, 0],
    ] as const) {
      const { result, after } = await run(before, { operation: "insert", source: "a\nb", ...address });
      assert.equal(result.error, undefined);
      const cell = cellsOf(after)[index];
      assert.deepEqual(cell, { cell_type: "code", execution_count: null, id: cell.id, metadata: {}, outputs: [], source: ["a\n", "b"] });
      assert.match(after, /\n {2}\{\n {3}"cell_type": "code",\n {3}"execution_count": null,/);
      assert.equal((await run(after, { operation: "delete", index })).after, before);
    }
  });

  test("delete of the first, middle and last cell leaves the others' bytes", async () => {
    for (const index of [0, 1, 2]) {
      const { after } = await run(NOTEBOOK, { operation: "delete", index });
      assert.deepEqual(
        cellsOf(after),
        cellsOf(NOTEBOOK).filter((_, at) => at !== index),
      );
      if (index !== 0) assert.ok(after.startsWith(NOTEBOOK.slice(0, NOTEBOOK.indexOf('"# Title"') - 100)));
      assert.ok(after.endsWith(NOTEBOOK.slice(NOTEBOOK.indexOf(' "metadata": {\n  "custom"'))));
    }
  });

  test("notebook_keeps_indentation_and_trailing_newline", async () => {
    const doc = {
      cells: [{ cell_type: "code", execution_count: null, id: "aa", metadata: {}, outputs: [], source: ["old"] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    const next = { ...doc, cells: [{ ...doc.cells[0], source: ["one\n", "two"] }] };
    for (const indent of [1, 2, 4, "\t"]) {
      for (const eol of ["\n", "\r\n"]) {
        for (const [head, tail] of [
          ["", ""],
          ["\uFEFF", "\n"],
        ]) {
          const layout = (value: unknown) => head + (JSON.stringify(value, null, indent) + tail).replaceAll("\n", eol);
          const { after } = await run(layout(doc), { operation: "replace", index: 0, source: "one\ntwo" });
          assert.equal(after, layout(next), JSON.stringify({ indent, eol, head, tail }));
        }
      }
    }
    // Minified, and Python's default one-line separators.
    const compact = JSON.stringify(doc);
    assert.equal((await run(compact, { operation: "replace", index: 0, source: "one\ntwo" })).after, JSON.stringify(next));
    const python = '{"cells": [{"cell_type": "markdown", "metadata": {}, "source": "s"}], "nbformat": 4, "nbformat_minor": 4}';
    const inserted = await run(python, { operation: "insert", index: 0, cellType: "markdown", source: "t" });
    assert.equal(inserted.after, python.replace("}], ", '}, {"cell_type": "markdown", "metadata": {}, "source": "t"}], '));
  });

  test("source keeps the file's own form, string or lines", async () => {
    const text = NOTEBOOK.replace('[\n    "# Title"\n   ]', '"# Title"');
    assert.equal(cellsOf((await run(text, { operation: "replace", cellId: "bb", source: "a\nb" })).after)[1].source, "a\nb");
    assert.deepEqual(cellsOf((await run(NOTEBOOK, { operation: "replace", cellId: "bb", source: "" })).after)[1].source, []);
  });

  test("cellType on replace adds or drops the code-only fields", async () => {
    const toMarkdown = cellsOf((await run(NOTEBOOK, { operation: "replace", cellId: "aa", cellType: "markdown", source: "m" })).after)[0];
    assert.deepEqual(Object.keys(toMarkdown), ["cell_type", "id", "metadata", "source"]);
    assert.equal(toMarkdown.cell_type, "markdown");
    const withAttachment = NOTEBOOK.replace('"cell_type": "markdown",', '"attachments": {},\n   "cell_type": "markdown",');
    const toCode = cellsOf((await run(withAttachment, { operation: "replace", cellId: "bb", cellType: "code", source: "c" })).after)[1];
    assert.deepEqual(Object.keys(toCode), ["cell_type", "execution_count", "id", "metadata", "outputs", "source"]);
    assert.deepEqual([toCode.execution_count, toCode.outputs], [null, []]);
  });

  test("a notebook older than 4.5 gets no cell id", async () => {
    const old = NOTEBOOK.replace('"nbformat_minor": 5', '"nbformat_minor": 4').replace(/ {3}"id": "..",\n/g, "");
    const { result, file, after } = await run(old, { operation: "insert", index: 0, source: "x" });
    assert.equal("id" in cellsOf(after)[1], false);
    assert.deepEqual(result.metadata, { path: file, operation: "insert", index: 1 });
  });

  test("non_nbformat4_is_refused", async () => {
    const call = { operation: "replace", index: 0, source: "x" };
    await refused('{"nbformat": 3, "nbformat_minor": 0, "worksheets": []}', call, /not an nbformat 4 notebook/);
    await refused('{"cells": [], "nbformat": "4"}', call, /not an nbformat 4 notebook/);
    await refused('{"cells": [1], "nbformat": 4}', call, /not an nbformat 4 notebook/);
    await refused("[]", call, /not an nbformat 4 notebook/);
    await refused("", call, /not valid JSON/);
    await refused(NOTEBOOK.slice(0, -4), call, /not valid JSON/);
    await refused(Buffer.from([0x7b, 0xff, 0x7d]), call, /not valid UTF-8/);
    await refused(Buffer.from("{\0}"), call, /binary/);
  });

  test("an ambiguous or missing cell is refused and the file is untouched", async () => {
    const twins = NOTEBOOK.replace('"id": "bb"', '"id": "aa"');
    await refused(twins, { operation: "delete", cellId: "aa" }, /2 cells share id "aa" \(indexes 0, 1\)/);
    await refused(NOTEBOOK, { operation: "delete", cellId: "zz" }, /no cell has id "zz"/);
    await refused(NOTEBOOK, { operation: "insert", index: 3, source: "x" }, /index 3 is out of range; the notebook has 3 cell/);
    const twoSources = NOTEBOOK.replace('"id": "bb",', '"id": "bb",\n   "source": [],');
    await refused(twoSources, { operation: "replace", cellId: "bb", source: "x" }, /duplicate key/);
  });

  test("invalid arguments are refused", async () => {
    await refused(NOTEBOOK, { operation: "run", index: 0 }, /operation must be/);
    await refused(NOTEBOOK, { operation: "delete" }, /delete needs cellId or index/);
    await refused(NOTEBOOK, { operation: "delete", cellId: "aa", index: 0 }, /not both/);
    await refused(NOTEBOOK, { operation: "delete", index: -1 }, /index must be/);
    await refused(NOTEBOOK, { operation: "replace", index: 0 }, /replace needs source/);
    await refused(NOTEBOOK, { operation: "insert", cellType: "raw", source: "x" }, /cellType must be/);
  });

  test("size limits refuse the notebook and the source", async () => {
    const big = await run(NOTEBOOK, { operation: "delete", index: 0 }, { maxFileBytes: 100 });
    assert.match(big.result.error?.message ?? "", /exceeds 100 byte limit/);
    const source = await run(NOTEBOOK, { operation: "insert", source: "éé" }, { maxInputBytes: 3 });
    assert.match(source.result.error?.message ?? "", /source exceeds 3 byte limit/);
    assert.equal(big.after + source.after, NOTEBOOK + NOTEBOOK);
  });

  test("a path outside the root is refused by the tool itself", async () => {
    const { result } = await run(NOTEBOOK, { path: "../outside.ipynb", operation: "delete", index: 0 });
    assert.match(result.error?.message ?? "", /path escapes workspace root/);
  });

  test("the read-before-write guard holds, and force or a recorded read passes it", async () => {
    const readPathSet = createReadPathSet();
    const options = { requireReadBeforeWrite: true, readPathSet };
    const call = { operation: "delete", index: 0 };
    const blocked = await run(NOTEBOOK, call, options);
    assert.match(blocked.result.error?.message ?? "", /not read in this session/);
    assert.equal(blocked.after, NOTEBOOK);
    assert.equal((await run(NOTEBOOK, { ...call, force: true }, options)).result.error, undefined);
    readPathSet.add(blocked.file);
    const cwd = join(blocked.file, "..");
    assert.equal((await createNotebookEditTool(cwd, options).execute({ path: "n.ipynb", ...call }, ctx())).error, undefined);
  });

  test("a write goes through the checkpoint hook, keeps the mode and reports file_changed", async () => {
    const { file } = await run(NOTEBOOK, { operation: "delete", cellId: "zz" });
    const mode = (await stat(file)).mode;
    const events: CodingLifecycleEvent[] = [];
    const seen: Mutation[] = [];
    const context = {
      ...ctx(),
      [capture]: async (change: Mutation, apply: () => Promise<void>) => {
        seen.push(change);
        await apply();
      },
    };
    const tool = createNotebookEditTool(join(file, ".."), { onEvent: (event) => void events.push(event) });
    const result = await tool.execute({ path: "n.ipynb", operation: "delete", index: 1 }, context);
    assert.equal(result.error, undefined);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, file);
    assert.equal(seen[0].before?.toString("utf8"), NOTEBOOK);
    assert.equal(seen[0].content, await readFile(file, "utf8"));
    assert.deepEqual(events, [{ type: "file_changed", path: file, op: "edit", toolCallId: result.toolCallId }]);
    assert.equal((await stat(file)).mode, mode);
  });

  test("concurrent inserts both land, and an aborted call writes nothing", async () => {
    const { file } = await run(NOTEBOOK, { operation: "delete", cellId: "zz" });
    const tool = createNotebookEditTool(join(file, ".."));
    const aborted = await tool.execute({ path: "n.ipynb", operation: "delete", index: 0 }, ctx(AbortSignal.abort()));
    assert.equal(aborted.error?.message, "Operation aborted");
    assert.equal(await readFile(file, "utf8"), NOTEBOOK);
    await Promise.all(["one", "two"].map((source) => tool.execute({ path: "n.ipynb", operation: "insert", source }, ctx())));
    assert.equal(cellsOf(await readFile(file, "utf8")).length, 5);
  });
});
