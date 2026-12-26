import { afterEach, beforeEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createSecretRedactor,
  definePackage,
  type JsonObject,
  type ToolExecutionContext,
  type ToolResult,
} from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { generateWorkbookSync } from "@office-open/xlsx";
import { sheetBomb } from "../../documents/__tests__/zip-fixtures.js";
import toolsWork, { createLocalWorkFilesystem, createOfficeTools, type OfficeToolsOptions } from "../../index.js";
import { MAX_SHEET_PAGE_BYTES, parseSheetRange, type SheetPage } from "../sheet-read.js";

const context: ToolExecutionContext = { sessionId: "s", runId: "r", toolCallId: "c" };
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "prism-sheet-read-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function read(args: JsonObject, options: OfficeToolsOptions = {}): Promise<ToolResult> {
  const tool = createOfficeTools({ ...options, filesystem: createLocalWorkFilesystem(root) }).find(({ name }) => name === "sheet_read");
  assert.ok(tool);
  return tool.execute(args, context);
}

async function page(args: JsonObject, options: OfficeToolsOptions = {}): Promise<SheetPage> {
  const result = await read(args, options);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.metadata?.trust, "untrusted_external");
  return result.value as unknown as SheetPage;
}

type Row = { rowNumber?: number; cells: { value: string | number }[] };
const row = (...values: (string | number)[]): Row => ({ cells: values.map((value) => ({ value })) });

async function workbook(name: string, ...worksheets: { name: string; rows: Row[] }[]): Promise<void> {
  await writeFile(join(root, name), new Uint8Array(generateWorkbookSync({ worksheets })));
}

/** A header on row 1, then 599 data rows; column B holds the row's own number. */
const revenue = () => [row("Region", "Row", "Amount"), ...Array.from({ length: 599 }, (_, i) => row(`r${i + 2}`, i + 2, 0.5 + i))];

describe("sheet_read", () => {
  test("sheet_read_pages_an_xlsx_range", async () => {
    await workbook("q4.xlsx", { name: "Notes", rows: [row("x")] }, { name: "Revenue", rows: revenue() });
    const first = await page({ path: "q4.xlsx", sheet: "Revenue", range: "A1:F500", limit: 100 });
    assert.deepEqual(first.sheets, ["Notes", "Revenue"]);
    assert.equal(first.sheet, "Revenue");
    assert.deepEqual(
      first.columns.map(({ name, type }) => [name, type]),
      [
        ["Region", "string"],
        ["Row", "integer"],
        ["Amount", "decimal"],
      ],
    );
    assert.equal(first.rows.length, 100);
    assert.deepEqual(first.rows[0], ["r2", 2, { type: "decimal", value: "0.5" }], "typed cells, and no header row");
    assert.equal(first.totalRows, 499, "rows 2 to 500; the header does not count");
    assert.equal(first.nextOffset, 100);

    const last = await page({ path: "q4.xlsx", sheet: "Revenue", range: "A1:F500", limit: 100, offset: 400 });
    assert.equal(last.rows.length, 99);
    assert.equal(last.rows.at(-1)?.[0], "r500");
    assert.equal(last.nextOffset, undefined);

    const inner = await page({ path: "q4.xlsx", sheet: "Revenue", range: "$B$300:c10" });
    assert.deepEqual(
      inner.columns.map(({ name }) => name),
      ["Row", "Amount"],
      "columns follow the range, in either corner order",
    );
    assert.equal(inner.rows[0]?.[0], 10);
    assert.equal(inner.totalRows, 291);
    assert.equal(inner.rows.length, 200, "the default limit");
    const past = await page({ path: "q4.xlsx", sheet: "Revenue", offset: 9999 });
    assert.deepEqual([past.rows.length, past.nextOffset, past.totalRows], [0, undefined, 599]);
  });

  test("sheet_read_limit_is_capped_by_the_host", async () => {
    await workbook("q4.xlsx", { name: "Revenue", rows: revenue() });
    const capped = await page({ path: "q4.xlsx", limit: 10_000 }, { maxSheetRows: 7 });
    assert.equal(capped.rows.length, 7);
    assert.equal(capped.nextOffset, 7);
    assert.equal((await page({ path: "q4.xlsx" }, { maxSheetRows: 7 })).rows.length, 7, "the default limit too");
    assert.throws(() => createOfficeTools({ maxSheetRows: 0 }), /maxSheetRows/);
  });

  test("a_sparse_sheet_is_read_by_its_real_row_numbers", async () => {
    const at = (rowNumber: number, ...values: (string | number)[]): Row => ({ rowNumber, ...row(...values) });
    await workbook("sparse.xlsx", { name: "S", rows: [at(1, "name", "n"), at(5, "five", 5), at(9, "nine", 9)] });
    const five = await page({ path: "sparse.xlsx", range: "A2:B6" });
    assert.deepEqual(five.rows, [["five", 5]]);
    assert.equal(five.totalRows, 1);
    assert.deepEqual((await page({ path: "sparse.xlsx", range: "A9" })).rows, [["nine"]]);
    assert.equal((await page({ path: "sparse.xlsx" })).totalRows, 2);
  });

  test("a_long_text_shared_by_many_cells_ends_the_page", async () => {
    const long = "x".repeat(3_000_000);
    const wide = Array.from({ length: 800 }, () => ({ value: long }));
    await workbook("shared.xlsx", { name: "S", rows: [row("a"), { cells: wide }] });
    const result = await read({ path: "shared.xlsx", offset: 1 }, { caps: { maxCompressionRatio: 100_000 } });
    assert.equal(result.error?.code, "ERR_PRISM_WORK_LIMIT");
  });

  test("a_one_row_sheet_is_data", async () => {
    await workbook("one.xlsx", { name: "One", rows: [row("only")] });
    const one = await page({ path: "one.xlsx" });
    assert.deepEqual(one.rows, [["only"]]);
    assert.equal(one.totalRows, 1);
    assert.equal(one.columns[0]?.name, "Column 1");
  });

  test("sheet_read_reads_csv_with_dialect_detection", async () => {
    await writeFile(join(root, "eu.csv"), 'name;note\nann;"a; b"\nbob;"two\nlines"\ncid;c\n');
    const csv = await page({ path: "eu.csv" });
    assert.deepEqual(csv.sheets, ["csv"]);
    assert.deepEqual(
      csv.columns.map(({ name }) => name),
      ["name", "note"],
    );
    assert.deepEqual(csv.rows, [
      ["ann", "a; b"],
      ["bob", "two\nlines"],
      ["cid", "c"],
    ]);
    // A range counts records, so the line break inside quotes does not shift the rows after it.
    assert.deepEqual((await page({ path: "eu.csv", range: "A4:A4" })).rows, [["cid"]]);

    // A .tsv file is split at tabs, whatever else its text holds.
    await writeFile(join(root, "t.TSV"), "a,b,c\tx\n1,2,3\t4\n");
    assert.deepEqual((await page({ path: "t.TSV" })).rows, [["1,2,3", 4]]);
  });

  test("a_first_data_row_that_became_text_is_not_dropped_as_a_header", async () => {
    await writeFile(join(root, "mixed.csv"), "12,x\n1e4,y\n1e5,z\n");
    const mixed = await page({ path: "mixed.csv" });
    assert.equal(mixed.totalRows, 3);
    assert.equal(mixed.columns[0]?.name, "Column 1");
  });

  test("sheet_read_refuses_a_path_outside_root", async () => {
    await writeFile(join(root, "in.csv"), "a,b\n1,2\n");
    for (const path of ["../outside.csv", "/etc/hosts.csv"]) {
      const result = await read({ path });
      assert.equal(result.error?.code, "ERR_PRISM_WORK_INPUT");
      assert.equal(result.value, undefined);
    }
    const outside = await mkdtemp(join(tmpdir(), "prism-sheet-out-"));
    try {
      await writeFile(join(outside, "secret.csv"), "k,v\nsecret,1\n");
      await symlink(outside, join(root, "link"));
      const linked = await read({ path: "link/secret.csv" });
      assert.match(linked.error?.message ?? "", /escapes the configured root/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("sheet_read_refuses_an_ooxml_bomb_before_parse", async () => {
    await writeFile(join(root, "bomb.xlsx"), sheetBomb());
    const result = await read({ path: "bomb.xlsx" });
    assert.equal(result.error?.code, "ERR_PRISM_SHEETS_CAP");
    assert.match(result.error?.message ?? "", /maxUncompressedBytes/);
    const small = await read({ path: "bomb.xlsx" }, { caps: { maxBytes: 100 } });
    assert.match(small.error?.message ?? "", /100 byte cap/);
    await workbook("ok.xlsx", { name: "S", rows: [row("a", "b"), row(1, 2)] });
    const capped = await read({ path: "ok.xlsx" }, { caps: { maxUncompressedBytes: 64 } });
    assert.equal(capped.error?.code, "ERR_PRISM_SHEETS_CAP", "the host's document caps reach the sheet reader");
  });

  test("sheet_read_refuses_bad_arguments_with_the_choices", async () => {
    await workbook("two.xlsx", { name: "One", rows: [row("a"), row(1)] }, { name: "Two", rows: [row("b"), row(2)] });
    const unknown = await read({ path: "two.xlsx", sheet: "Three" });
    assert.equal(unknown.error?.code, "ERR_PRISM_WORK_INPUT");
    assert.match(unknown.error?.message ?? "", /One, Two/);
    assert.equal(unknown.metadata?.trust, "untrusted_external", "sheet names come from the file");
    for (const bad of [
      { range: "One!A1:B2" },
      { range: "A1:B" },
      { range: "A" },
      { range: "A0" },
      { offset: -1 },
      { limit: 0 },
      { limit: 1.5 },
      { sheet: 1 },
    ]) {
      const result = await read({ path: "two.xlsx", ...bad } as unknown as JsonObject);
      assert.equal(result.error?.code, "ERR_PRISM_WORK_INPUT", JSON.stringify(bad));
    }
    for (const path of ["two.xlsm", "two", "two.docx"])
      assert.match((await read({ path })).error?.message ?? "", /\.xlsx, \.csv and \.tsv/);
  });

  test("a1_ranges", () => {
    assert.deepEqual(parseSheetRange("AA10"), { firstColumn: 27, lastColumn: 27, firstRow: 10, lastRow: 10 });
    assert.deepEqual(parseSheetRange("C:A"), { firstColumn: 1, lastColumn: 3, firstRow: 1, lastRow: Number.POSITIVE_INFINITY });
  });

  test("a_wide_page_stops_at_the_byte_bound", async () => {
    const wide = "x".repeat(1000);
    const lines = Array.from({ length: 400 }, (_, i) => `${i},${wide}`);
    await writeFile(join(root, "wide.csv"), `id,text\n${lines.join("\n")}\n`);
    const seen: unknown[] = [];
    let offset: number | undefined = 0;
    let pages = 0;
    while (offset !== undefined) {
      const result: SheetPage = await page({ path: "wide.csv", limit: 2000, offset });
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_SHEET_PAGE_BYTES + 200);
      seen.push(...result.rows.map(([id]) => id));
      offset = result.nextOffset;
      pages += 1;
    }
    assert.ok(pages > 1);
    assert.deepEqual(
      seen,
      lines.map((_, i) => i),
      "no row is lost or repeated between pages",
    );

    // A single row over the bound is an error that names the way past it, never an endless empty page.
    await writeFile(join(root, "huge.csv"), `id,text\n1,${"y".repeat(MAX_SHEET_PAGE_BYTES)}\n2,ok\n`);
    const huge = await read({ path: "huge.csv" });
    assert.equal(huge.error?.code, "ERR_PRISM_WORK_LIMIT");
    assert.match(huge.error?.message ?? "", /offset 1/);
    assert.deepEqual((await page({ path: "huge.csv", offset: 1 })).rows, [[2, "ok"]]);
    assert.equal((await page({ path: "huge.csv", range: "A:A" })).rows.length, 2);
  });

  test("the_redactor_covers_cells_names_and_errors", async () => {
    await workbook("s.xlsx", {
      name: "tok-1",
      rows: [
        row("key tok-2", "n"),
        { cells: [{ value: "tok-3" }, { value: 1 }] },
        { cells: [{ formula: '"tok-4"&A1', value: "tok-4" } as never, { value: 2 }] },
      ],
    });
    const redactor = createSecretRedactor(["tok-1", "tok-2", "tok-3", "tok-4"]);
    assert.doesNotMatch(JSON.stringify(await page({ path: "s.xlsx" }, { redactor })), /tok-/);
    const miss = await read({ path: "s.xlsx", sheet: "tok-1" }, { redactor });
    assert.equal(miss.error?.code, "ERR_PRISM_WORK_INPUT", "the hidden name is not confirmed");
    assert.doesNotMatch(JSON.stringify(miss), /tok-/);
  });

  test("office_disabled_registers_no_sheet_read_even_with_a_sandbox", async () => {
    const sandbox = definePackage<Record<string, never>>({
      name: "test-work-sandbox",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) => prism.services.provide("work.sandbox", { execFile: async () => ({ exitCode: 0 }) }),
    });
    const names = async (enabled: boolean, withSandbox: boolean) => {
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [...(withSandbox ? [sandbox()] : []), toolsWork({ root, office: { enabled, maxSheetRows: 3 } })],
      });
      try {
        return agent.tools
          .map(({ name }) => name)
          .filter((name) => name === "sheet_read" || name.startsWith("office_") || name === "work_exec");
      } finally {
        await agent.dispose();
      }
    };
    assert.deepEqual(await names(false, true), ["work_exec"]);
    assert.deepEqual(await names(false, false), []);
    assert.ok((await names(true, true)).includes("sheet_read"));
    assert.ok((await names(true, false)).includes("sheet_read"));
  });

  test("the_configured_row_cap_reaches_the_tool", async () => {
    await workbook("q4.xlsx", { name: "Revenue", rows: revenue() });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        mockProvider(
          [
            [providerToolCall(toolCallContent("c1", "sheet_read", { path: "q4.xlsx", limit: 50 })), providerDone()],
            [providerTextDelta("ok"), providerDone()],
          ],
          { id: "mock" },
        ),
        toolsWork({ root, office: { maxSheetRows: 3 } }),
      ],
      hooks: (hooks) => hooks.on("tool.call", () => "allow"),
    });
    try {
      const session = await agent.session({ id: "s", create: true });
      const results: (ToolResult | undefined)[] = [];
      for await (const event of session.stream("read it")) if (event.type === "tool.completed") results.push(event.result);
      assert.equal((results[0]?.value as unknown as SheetPage | undefined)?.rows.length, 3, JSON.stringify(results));
    } finally {
      await agent.dispose();
    }
  });
});
