import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateWorkbookSync } from "@office-open/xlsx";
import { FIXTURES, minimalXlsx, replacePart, sheetBomb, unzip, zipDeflate } from "../../documents/__tests__/zip-fixtures.js";
import { resolveDocumentCaps } from "../../documents/caps.js";
import { DocumentsCapError } from "../../documents/errors.js";
import { generateXlsxBytes, parseXlsxBytes } from "../../documents/translate/xlsx.js";
import { parseCsv, parseWorkbook, SheetsCapError, SheetsValidationError } from "../index.js";

// Plan 265 Task 16: `parseWorkbook` (./work/sheets) and `parseXlsxBytes` (./work/documents) read
// through one bounded reader, `readWorkbookRows`. The golden file pins both outputs; regenerate it
// with PRISM_REGEN_XLSX_GOLDEN=1 only when a reader change is intended, and review the diff.
const GOLDEN = fileURLToPath(new URL("./golden/xlsx-readers.json", import.meta.url));
const WORK = fileURLToPath(new URL("../../..", import.meta.url));
const enc = new TextEncoder();

function edgeWorkbook(): Uint8Array {
  const parts = unzip(minimalXlsx);
  const replace: Record<string, string> = {
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Edge" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId9"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>plain</t></si><si><r><t>rich </t></r><r><rPr><b/></rPr><t>text</t></r></si><si><t>2.50</t></si></sst>`,
    "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml":
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="1" topLeftCell="C2" state="frozen"/></sheetView></sheetViews><cols><col min="2" max="4" width="15.5" customWidth="1"/></cols><sheetData>` +
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>` +
      `<row r="2"><c r="A2" t="str"><v>123</v></c><c r="B2" t="e"><v>#DIV/0!</v></c><c r="C2" t="d"><v>2024-03-04</v></c><c r="D2"><v/></c><c r="E2"><v>1E+20</v></c></row>` +
      `<row r="4"><c r="A4"><v>1234567890123456</v></c><c r="B4"><v>12345678901234567890</v></c><c r="C4"><v>0.10</v></c><c r="D4" t="inlineStr"><is><t>inline</t></is></c><c r="E4" t="b"><v>1</v></c></row>` +
      `<row r="5"><c r="A5" s="1"><v>45000</v></c><c r="B5" s="2"><v>45000.5</v></c><c r="C5"><f>A5+1</f><v>45001</v></c><c r="D5"><f t="shared" si="0"/><v>7</v></c><c r="F5" t="s"><v>9</v></c></row>` +
      `<row r="6"/></sheetData></worksheet>`,
    "xl/worksheets/sheet2.xml": `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c><v>1</v></c><c t="s"><v>0</v></c></row></sheetData></worksheet>`,
  };
  for (const [name, xml] of Object.entries(replace)) parts.set(name, enc.encode(xml));
  return zipDeflate([...parts].map(([name, data]) => ({ name, data })));
}

function corpus(): Record<string, Uint8Array> {
  return {
    "fixtures/xlsx/financial.xlsx": new Uint8Array(readFileSync(join(FIXTURES, "xlsx/financial.xlsx"))),
    "fixtures/xlsx/minimal.xlsx": minimalXlsx,
    "golden/golden.xlsx": new Uint8Array(readFileSync(join(WORK, "golden/golden.xlsx"))),
    "gen-types": new Uint8Array(
      generateWorkbookSync({
        worksheets: [
          {
            name: "Financials",
            columns: [
              { min: 1, max: 1, width: 22 },
              { min: 3, max: 3, width: 9 },
            ],
            freezePanes: { row: 1, col: 1 },
            rows: [
              { cells: [{ value: "Item" }, { value: "Amount" }, { value: "IsPaid" }, { value: "Calc" }, { value: "Big" }] },
              {
                cells: [
                  { value: "Consulting" },
                  { value: 1234.56 },
                  { value: true },
                  { formula: "B2*1.1", value: 1358.016 },
                  { value: 1234567890123 },
                ],
              },
              {
                cells: [
                  { value: "Hardware" },
                  { value: 99.95 },
                  { value: false },
                  { formula: "SUM(B2:B3)", value: "1334.51" },
                  { value: -7 },
                ],
              },
              { cells: [{ value: "1.50" }, { value: "" }, { value: "2024-01-02" }, { formula: "=A1", value: true }, { value: 0.1 }] },
            ],
          },
          { name: "Summary", rows: [{ cells: [{ value: "Total Rows" }, { value: 2 }] }] },
          { name: "Empty", rows: [] },
        ],
      }),
    ),
    "gen-model": generateXlsxBytes({
      kind: "sheet",
      modelVersion: 1,
      sheets: [
        {
          name: "M",
          cells: [
            ["a", 1, true, null, { type: "decimal", value: "3.25" }],
            [{ formula: '=A1&"x"', cachedValue: "ax" }, "", 2.5, { type: "date", value: "2024-05-06" }],
          ],
          columnWidths: [{ column: 0, width: 30 }],
          frozenPanes: { rows: 1, columns: 0 },
        },
      ],
    }),
    "hand-edge": edgeWorkbook(),
  };
}

const CSV_FIXTURES = [
  "money.csv",
  "ambiguous/locale-mirrored.csv",
  "ambiguous/mixed-precision.csv",
  "dialects/comma.csv",
  "dialects/tab.tsv",
];

/** JSON-normal form: drops `undefined` members, as the golden file does. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

async function outputs(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, bytes] of Object.entries(corpus())) {
    out[name] = plain({ parseWorkbook: await parseWorkbook(bytes), parseXlsxBytes: parseXlsxBytes(bytes, resolveDocumentCaps()) });
  }
  for (const name of CSV_FIXTURES) {
    const parsed = await parseCsv(readFileSync(join(FIXTURES, name), "utf8"));
    out[`csv:${name}`] = plain({ rows: parsed.rows, schema: parsed.schema, warnings: parsed.warnings });
  }
  return out;
}

describe("one XLSX row reader (plan 265 Task 16)", () => {
  it("golden_outputs_unchanged: parseWorkbook, parseXlsxBytes and CSV inference match the pinned outputs", async () => {
    const actual = await outputs();
    if (process.env.PRISM_REGEN_XLSX_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 1)}\n`);
    assert.deepStrictEqual(actual, JSON.parse(readFileSync(GOLDEN, "utf8")));
  });

  it("xlsx_readers_share_rows: both entry points see the same cells at the same columns", async () => {
    const bytes = edgeWorkbook();
    const sheets = await parseWorkbook(bytes);
    const model = parseXlsxBytes(bytes, resolveDocumentCaps());
    const edge = sheets.sheets[0]!;
    const modelEdge = model.sheets[0]!;
    // Column positions come from the `r` reference in the shared reader: C1 stays in column C in both.
    assert.equal(edge.rows[0]![2], "rich text");
    assert.equal(modelEdge.cells[0]![2], "rich text");
    assert.equal(modelEdge.cells[0]![1], null);
    // A gap before F5 is a null cell in both (before the shared reader, parseXlsxBytes shifted F5 left).
    assert.equal(edge.rows[3]!.length, modelEdge.cells[3]!.length);
    assert.equal(modelEdge.cells[3]![4], null);
    // Sheet names come from the workbook relationships in both.
    assert.deepEqual(
      sheets.sheets.map((s) => s.name),
      model.sheets.map((s) => s.name),
    );
  });

  it("sheets_reader_refuses_zip_bomb: plan 251's bomb through parseWorkbook throws the bounds error", async () => {
    const bomb = sheetBomb();
    assert.ok(bomb.length < 400 * 1024);
    await assert.rejects(parseWorkbook(bomb), (err: unknown) => {
      assert.ok(err instanceof SheetsCapError, `expected SheetsCapError, got ${String(err)}`);
      assert.match(
        err.message,
        /document part xl\/worksheets\/sheet1\.xml declares 2684\d{5} bytes, exceeding maxUncompressedBytes \(67108864\)/,
      );
      return true;
    });
    // The same bound, through the document reader.
    assert.throws(() => parseXlsxBytes(bomb, resolveDocumentCaps()), DocumentsCapError);
  });

  it("sheets_bounds_caps_are_host_set", async () => {
    await assert.rejects(parseWorkbook(minimalXlsx, { caps: { maxUncompressedBytes: 512 } }), (err: unknown) => {
      assert.ok(err instanceof SheetsCapError);
      assert.match(err.message, /exceeding maxUncompressedBytes \(512\)/);
      return true;
    });
    await assert.rejects(parseWorkbook(minimalXlsx, { caps: { maxCompressionRatio: 0 } }), SheetsValidationError);
    const lying = replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { data: new Uint8Array(2048).fill(0x20), declare: 16 });
    await assert.rejects(parseWorkbook(lying), SheetsCapError);
  });
});
