import { afterEach, beforeEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretRedactor, type JsonObject, type ToolExecutionContext, type ToolResult } from "@arnilo/prism";
import { generateWorkbookSync } from "@office-open/xlsx";
import { minimalXlsx, replacePart } from "../../documents/__tests__/zip-fixtures.js";
import { type DocumentModel, generateDocument, parseDocument } from "../../documents/index.js";
import { createLocalWorkFilesystem, createOfficeTools, type OfficeToolsOptions } from "../../index.js";

const context: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: "c" };
const json = (value: unknown) => value as JsonObject;
let root: string;

const doc = (text: string): DocumentModel => ({
  kind: "doc",
  modelVersion: 1,
  title: "Report",
  blocks: [{ type: "paragraph", runs: [{ text }] }],
});
const RETITLE = [{ op: "set", target: { title: true }, value: "Final" }];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "prism-office-paths-"));
  await writeFile(join(root, "a.docx"), (await generateDocument(doc("Revenue is up."), { format: "docx" })).bytes);
  await writeFile(join(root, "b.docx"), (await generateDocument(doc("Revenue is down."), { format: "docx" })).bytes);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function officeTool(name: string, options: OfficeToolsOptions = {}) {
  const tool = createOfficeTools({ ...options, filesystem: createLocalWorkFilesystem(root) }).find((candidate) => candidate.name === name);
  assert.ok(tool);
  return tool;
}

const call = (name: string, args: JsonObject, options?: OfficeToolsOptions): Promise<ToolResult> =>
  Promise.resolve(officeTool(name, options).execute(args, context));

async function ok(name: string, args: JsonObject): Promise<{ value: JsonObject; trust: unknown }> {
  const result = await call(name, args);
  assert.equal(result.error, undefined, result.error?.message);
  return { value: result.value as JsonObject, trust: result.metadata?.trust };
}

const parsed = async (path: string) => parseDocument(new Uint8Array(await readFile(join(root, path))), { kind: "doc" });

describe("Office tools on a file", () => {
  test("office_patch_from_path_equals_patch_from_model", async () => {
    const model = json(await parsed("a.docx"));
    const byPath = await ok("office_patch", { path: "a.docx", patches: RETITLE });
    const byModel = await ok("office_patch", { model, patches: RETITLE });
    assert.deepEqual(byPath.value.model, byModel.value.model);
    assert.equal((byPath.value.model as JsonObject).title, "Final");
    assert.equal(byPath.trust, "untrusted_external");
    assert.ok(byPath.value.fidelity, "a file says what the model does not hold");
    assert.equal(byModel.trust, undefined);
    assert.equal(byModel.value.fidelity, undefined);
  });

  test("a patched file is written in its own format and stays out of the result", async () => {
    const { value, trust } = await ok("office_patch", { path: "a.docx", patches: RETITLE, outputPath: "final.docx" });
    assert.equal(value.format, "docx");
    assert.equal(value.model, undefined);
    assert.ok(value.contentHash);
    assert.ok(value.fidelity);
    assert.equal(trust, "untrusted_external");
    assert.equal((await parsed("final.docx")).title, "Final");
    assert.equal((await parsed("a.docx")).title, "Report", "the source is not changed");

    const written = await ok("office_patch", { model: json(doc("x")), patches: RETITLE, format: "docx", outputPath: "model.docx" });
    assert.ok(written.value.model, "a model given by value is still returned");
  });

  test("a sheet whose rows move up says so", async () => {
    const cells = (value: string) => [{ value }];
    const rows = [
      { rowNumber: 1, cells: cells("a") },
      { rowNumber: 9, cells: cells("b") },
    ];
    await writeFile(join(root, "gap.xlsx"), new Uint8Array(generateWorkbookSync({ worksheets: [{ name: "S", rows }] })));
    const { value } = await ok("office_patch", { path: "gap.xlsx", patches: [], outputPath: "copy.xlsx" });
    assert.match(JSON.stringify(value.fidelity), /skipped-rows/);
  });

  test("filled_down_formulas_survive_a_patch", async () => {
    const xml =
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="1"><c r="A1"><v>5</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>10</v></c></row>' +
      '<row r="2"><c r="A2"><v>7</v></c><c r="B2"><f t="shared" si="0"/><v>14</v></c></row>' +
      '<row r="3"><c r="A3"><f t="dataTable" ref="A3:A3"/><v>1</v></c><c r="B3" s="1"><v>2</v></c></row></sheetData>' +
      '<mergeCells count="1"><mergeCell ref="C1:D1"/></mergeCells></worksheet>';
    const source = replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { data: new TextEncoder().encode(xml) });
    await writeFile(join(root, "shared.xlsx"), source);
    const { value } = await ok("office_patch", { path: "shared.xlsx", patches: [], outputPath: "copy.xlsx" });
    const copy = await parseDocument(new Uint8Array(await readFile(join(root, "copy.xlsx"))), { kind: "sheet" });
    assert.ok(copy.kind === "sheet");
    assert.deepEqual(copy.sheets[0]?.cells[1]?.[1], { formula: "=A2*2", cachedValue: 14 });
    // What the copy does lose is listed.
    const { issues } = value.fidelity as unknown as { issues: { code: string }[] };
    assert.deepEqual(issues.map(({ code }) => code).sort(), ["cell-formats", "formulas", "merged-cells"]);
  });

  test("a_redactor_covers_the_result_and_not_the_written_file", async () => {
    const redactor = createSecretRedactor(["tok_SECRET"]);
    await writeFile(join(root, "sec.docx"), (await generateDocument(doc("key tok_SECRET"), { format: "docx" })).bytes);
    const written = await call("office_patch", { path: "sec.docx", patches: RETITLE, outputPath: "out.docx" }, { redactor });
    assert.equal(written.error, undefined);
    assert.doesNotMatch(JSON.stringify(written), /tok_SECRET/);
    assert.match(JSON.stringify(await parsed("out.docx")), /tok_SECRET/);
    const shown = await call("office_patch", { path: "sec.docx", patches: RETITLE }, { redactor });
    assert.doesNotMatch(JSON.stringify(shown), /tok_SECRET/);
  });

  test("office_diff_accepts_two_paths", async () => {
    const [from, to] = [json(await parsed("a.docx")), json(await parsed("b.docx"))];
    const models = await ok("office_diff", { from, to });
    const paths = await ok("office_diff", { from: { path: "a.docx" }, to: { path: "b.docx" } });
    const mixed = await ok("office_diff", { from, to: { path: "b.docx" } });
    assert.match(JSON.stringify(paths.value), /down/);
    assert.deepEqual(paths.value, models.value);
    assert.deepEqual(mixed.value, models.value);
    assert.deepEqual([models.trust, paths.trust, mixed.trust], [undefined, "untrusted_external", "untrusted_external"]);
  });

  test("a side of a diff is a model or a path alone", async () => {
    const to = json(doc("x"));
    for (const from of [{ path: "a.docx", ...doc("x") }, { path: 1 }, { path: "" }]) {
      const result = await call("office_diff", { from: json(from), to });
      assert.match(result.error?.message ?? "", /from must be a document model, or \{ path \} alone/);
    }
  });

  test("office_preview_accepts_a_path", async () => {
    const byPath = await ok("office_preview", { path: "a.docx" });
    const byModel = await ok("office_preview", { model: json(await parsed("a.docx")) });
    assert.match(String(byPath.value.html), /Revenue is up\./);
    assert.equal(byPath.value.html, byModel.value.html);
    assert.equal(byPath.trust, "untrusted_external");
  });

  test("takes exactly one of path and model", async () => {
    const model = json(doc("x"));
    for (const [name, rest] of [
      ["office_patch", { patches: [] }],
      ["office_preview", {}],
    ] as const) {
      for (const source of [{}, { path: "a.docx", model }]) {
        const result = await call(name, json({ ...rest, ...source }));
        assert.match(result.error?.message ?? "", /exactly one of path or model/, name);
      }
    }
  });

  test("a path outside the root, of another type or over the byte cap is refused", async () => {
    await writeFile(join(root, "notes.txt"), "x");
    const cases: [path: string, code: string | undefined, message: RegExp][] = [
      ["../a.docx", "ERR_PRISM_WORK_INPUT", /escapes the configured root/],
      ["notes.txt", undefined, /\.docx, \.xlsx or \.pptx/],
    ];
    for (const [path, code, message] of cases) {
      for (const [name, args] of [
        ["office_patch", { path, patches: [] }],
        ["office_preview", { path }],
        ["office_diff", { from: { path }, to: { path: "a.docx" } }],
      ] as const) {
        const result = await call(name, json(args));
        assert.match(result.error?.message ?? "", message, name);
        if (code) assert.equal(result.error?.code, code, name);
        assert.equal(result.value, undefined);
      }
    }
    const capped = await call("office_preview", { path: "a.docx" }, { caps: { maxBytes: 64 } });
    assert.ok(capped.error);
    assert.equal(capped.metadata?.trust, "untrusted_external");
  });

  test("only an output makes a patch an external effect", () => {
    const { effect } = officeTool("office_patch");
    assert.equal(typeof effect, "function");
    if (typeof effect !== "function") return;
    assert.deepEqual(effect({ path: "a.docx", patches: [] }, context), { kind: "none", idempotency: "none" });
    const written = effect({ path: "a.docx", patches: [], outputPath: "b.docx" }, context);
    assert.equal((written as { kind: string }).kind, "external_mutation");
  });
});
