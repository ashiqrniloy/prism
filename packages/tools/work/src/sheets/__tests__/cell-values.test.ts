import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { minimalXlsx, replacePart, unzip } from "../../documents/__tests__/zip-fixtures.js";
import { moveFormula } from "../../documents/translate/shared-formula.js";
import { parseCsv, parseWorkbook, SheetsCapError } from "../index.js";

const enc = new TextEncoder();
const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

/** The minimal workbook with other rows. */
function workbook(rows: string): Uint8Array {
  return replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", {
    data: enc.encode(`<worksheet ${MAIN}><sheetData>${rows}</sheetData></worksheet>`),
  });
}
const text = (r: string, value: string) => `<c r="${r}" t="inlineStr"><is><t>${value}</t></is></c>`;
const firstSheet = async (bytes: Uint8Array) => {
  const { sheets, warnings } = await parseWorkbook(bytes);
  assert.ok(sheets[0]);
  return { ...sheets[0], warnings };
};

describe("identifiers", () => {
  test("a_leading_zero_is_kept_in_csv_and_xlsx", async () => {
    const plain = await parseCsv("name,zip,phone\nAnn,00123,0044123\nBob,10001,0755\n");
    assert.deepEqual(plain.rows.slice(1), [
      ["Ann", "00123", "0044123"],
      ["Bob", "10001", "0755"],
    ]);
    assert.deepEqual(
      plain.schema.map(({ type }) => type),
      ["string", "string", "string"],
    );
    const quoted = await parseCsv('zip,amount\n"00123",1.50\n"02139",2\n');
    assert.deepEqual(
      quoted.rows.slice(1).map(([zip]) => zip),
      ["00123", "02139"],
    );
    const xlsx = await firstSheet(
      workbook(`<row r="1">${text("A1", "zip")}</row><row r="2">${text("A2", "00123")}</row><row r="3"><c r="A3"><v>10001</v></c></row>`),
    );
    assert.deepEqual(xlsx.rows.slice(1), [["00123"], ["10001"]]);
  });

  test("an_identifier_past_the_sampled_rows_is_kept_with_a_warning", async () => {
    const rows = Array.from({ length: 600 }, (_, i) => String(10_000 + i));
    const { rows: read, schema, warnings } = await parseCsv(`zip\n${rows.join("\n")}\n02139\n`);
    assert.equal(schema[0]?.type, "integer");
    assert.equal(read.at(-1)?.[0], "02139");
    assert.match(warnings[0]?.message ?? "", /1 value\(s\) not matching/);
  });

  test("a_first_row_with_a_bare_identifier_is_data", async () => {
    const { dialect, rows } = await parseCsv("Ann,02139\nBob,10001\n");
    assert.equal(dialect.hasHeader, false);
    assert.equal(rows.length, 2);
    // Zero itself and a decimal below one are numbers.
    assert.deepEqual((await parseCsv("n,d\n0,0.5\n1,0.25\n")).rows[1], [0, { type: "decimal", value: "0.5" }]);
  });
});

describe("wide rows", () => {
  const refused = (error: unknown) =>
    error instanceof SheetsCapError && /cells, counting empty ones, exceeding maxCells cap/.test(error.message);

  test("empty_cells_count_against_the_cell_cap", async () => {
    // 100,000 rows with one cell each in column 1,000: a few hundred KB of file, 100 million cells of memory.
    const xlsx = workbook(Array.from({ length: 100_000 }, (_, i) => `<row r="${i + 1}"><c r="ALL${i + 1}"/></row>`).join(""));
    await assert.rejects(parseWorkbook(xlsx), refused);
    // One wide row widens all the others.
    const narrow = Array.from({ length: 50_000 }, (_, i) => `<row><c><v>${i}</v></c></row>`).join("");
    await assert.rejects(parseWorkbook(workbook(`<row><c r="ALL1"><v>1</v></c></row>${narrow}`)), refused);
    await assert.rejects(parseCsv(`${",".repeat(999)}\n${"1\n".repeat(50_000)}`), refused);
    await assert.rejects(parseCsv(`${",".repeat(99)}\n`.repeat(60_000)), refused);
  });

  test("the_host_sets_the_cell_cap", async () => {
    assert.equal((await parseCsv("a,b\n1,2\n", { caps: { maxCells: 4 } })).rows.length, 2);
    await assert.rejects(parseCsv("a,b\n1,2\n", { caps: { maxCells: 3 } }), refused);
  });
});

describe("dates", () => {
  const dated = (date1904: boolean, serial: string) => {
    const styles = `<styleSheet ${MAIN}><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`;
    const bytes = replacePart(workbook(`<row r="1"><c r="A1" s="1"><v>${serial}</v></c></row>`), "xl/styles.xml", {
      data: enc.encode(styles),
    });
    const source = new TextDecoder().decode(unzip(minimalXlsx).get("xl/workbook.xml"));
    const flagged = source.replace(/<workbookPr[^>]*\/>/, "").replace("<sheets>", `<workbookPr date1904="${date1904 ? 1 : 0}"/><sheets>`);
    return firstSheet(replacePart(bytes, "xl/workbook.xml", { data: enc.encode(flagged) }));
  };

  test("a_1904_workbook_gives_its_own_dates", async () => {
    assert.deepEqual((await dated(true, "44562")).rows, [[{ type: "date", value: "2026-01-02" }]]);
    assert.deepEqual((await dated(false, "44562")).rows, [[{ type: "date", value: "2022-01-01" }]]);
  });

  test("a_number_that_is_no_date_stays_a_number", async () => {
    for (const serial of ["999999999", "-5"]) assert.deepEqual((await dated(false, serial)).rows, [[Number(serial)]]);
    assert.deepEqual((await dated(false, "2958465")).rows, [[{ type: "date", value: "9999-12-31" }]]);
  });
});

describe("shared formulas", () => {
  test("each_cell_has_its_own_formula", async () => {
    const { rows, warnings } = await firstSheet(
      workbook(
        '<row r="2"><c r="A2"><v>5</v></c><c r="B2"><f t="shared" ref="B2:B3" si="0">A2*2</f><v>10</v></c></row>' +
          '<row r="3"><c r="A3"><v>7</v></c><c r="B3"><f t="shared" si="0"/><v>14</v></c></row>',
      ),
    );
    assert.deepEqual(
      rows.map((row) => row[1]),
      [
        { type: "formula", formula: "=A2*2", cachedValue: "10" },
        { type: "formula", formula: "=A3*2", cachedValue: "14" },
      ],
    );
    assert.deepEqual(warnings, []);
  });

  test("a_formula_the_file_does_not_hold_reads_as_its_value_with_a_warning", async () => {
    const { rows, warnings } = await firstSheet(workbook('<row r="1"><c r="A1"><f t="shared" si="9"/><v>14</v></c></row>'));
    assert.deepEqual(rows, [[14]]);
    assert.equal(warnings[0]?.kind, "formula-value");
  });

  test("shared_formulas_cannot_expand_past_the_byte_cap", async () => {
    const long = `A1&amp;"${"x".repeat(8_000)}"`;
    const followers = Array.from({ length: 200 }, (_, i) => `<row r="${i + 2}"><c r="B${i + 2}"><f t="shared" si="0"/></c></row>`).join("");
    const bytes = workbook(`<row r="1"><c r="B1"><f t="shared" ref="B1:B201" si="0">${long}</f></c></row>${followers}`);
    await assert.rejects(parseWorkbook(bytes, { caps: { maxUncompressedBytes: 100_000 } }), /shared formulas expand past 100000 bytes/);
  });

  test("only_relative_references_move", () => {
    const cases: [formula: string, moved: string | undefined][] = [
      ["A2*$B$1+C$2+$D2", "B3*$B$1+D$2+$D3"],
      ["SUM(A1:B2,Sheet1!Z9)", "SUM(B2:C3,Sheet1!AA10)"],
      ["LOG10(A1)&\"A1\"&'A1 B2'!A1", "LOG10(B2)&\"A1\"&'A1 B2'!B2"],
      ["SUM(A:A)+SUM($A:B)+SUM(1:$3)", "SUM(B:B)+SUM($A:C)+SUM(2:$3)"],
      ["Rate_A1*Table1[[#This Row],[A1]]+TAX2025x+ZZZ1", "Rate_A1*Table1[[#This Row],[A1]]+TAX2025x+ZZZ1"],
      ["1.5E3+az9", "1.5E3+BA10"],
      ["XFD1", undefined],
      ["A1048576", undefined],
      [`"${"x".repeat(9_000)}"`, undefined],
    ];
    for (const [formula, moved] of cases) assert.equal(moveFormula(formula, 1, 1), moved, formula);
    assert.equal(moveFormula("B2", -1, -1), "A1");
    assert.equal(moveFormula("A2", -1, 0), undefined);
  });
});
