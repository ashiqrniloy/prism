import { extname } from "node:path";
import type { JsonObject, SecretRedactor } from "@arnilo/prism";
import { WorkToolError } from "../connectors/errors.js";
import { oneLine, wellFormed } from "../connectors/one-line.js";
import type { DocumentCaps } from "../documents/index.js";
import type { CellValue, ColumnSchema, InferenceWarning, SheetParse, SheetsCaps } from "../sheets/index.js";

/** Rows one `sheet_read` call returns when `limit` is not given. */
export const DEFAULT_SHEET_ROWS = 200;
/** Most rows one `sheet_read` call returns, whatever `limit` asks for, unless the host sets `maxSheetRows`. */
export const DEFAULT_MAX_SHEET_ROWS = 2_000;
/** Bytes of JSON in one page. A file decides how wide its rows are, so the row limit alone does not bound the result. */
export const MAX_SHEET_PAGE_BYTES = 256 * 1024;

/** Characters kept of a column name, a sample and a warning: the file supplies all three. */
const MAX_NAME_CHARS = 256;
const MAX_SAMPLE_CHARS = 120;
const MAX_WARNING_CHARS = 400;
const MAX_WARNINGS = 20;
const MAX_WARNING_SAMPLES = 3;
/** Sheet names listed in an error. */
const MAX_LISTED_SHEETS = 20;

/** The one sheet a CSV or TSV file has. */
const CSV_SHEET = "csv";

/** What `sheet_read` returns. The header row is in `columns`, never in `rows` or `totalRows`. */
export interface SheetPage {
  readonly sheets: readonly string[];
  readonly sheet: string;
  readonly columns: readonly ColumnSchema[];
  readonly rows: readonly (readonly CellValue[])[];
  readonly offset: number;
  /** The next page's `offset`; absent when no row is left. */
  readonly nextOffset?: number;
  /** Data rows of the sheet, or of the range when one is given. */
  readonly totalRows: number;
  readonly warnings: readonly InferenceWarning[];
}

/** Host-side settings of {@link readSheetPage}. */
export interface SheetPageOptions {
  readonly caps?: DocumentCaps;
  readonly maxRows: number;
  readonly redactor?: SecretRedactor;
}

interface CellRange {
  /** 1-based and inclusive; the row bounds are open for a whole-column range. */
  readonly firstColumn: number;
  readonly lastColumn: number;
  readonly firstRow: number;
  readonly lastRow: number;
}

type SheetFormat = "xlsx" | "csv" | "tsv";

function inputError(message: string): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_INPUT", message);
}

/** The reader a path needs, by its extension. */
export function sheetFormat(path: string): SheetFormat {
  switch (extname(path).toLowerCase()) {
    case ".xlsx":
      return "xlsx";
    case ".csv":
      return "csv";
    case ".tsv":
      return "tsv";
    default:
      throw inputError("sheet_read reads .xlsx, .csv and .tsv files");
  }
}

function columnNumber(letters: string): number {
  let number = 0;
  for (const letter of letters.toUpperCase()) number = number * 26 + letter.charCodeAt(0) - 64;
  return number;
}

const A1_RANGE = /^\$?([a-z]{1,3})(?:\$?([1-9]\d{0,8}))?(?::\$?([a-z]{1,3})(?:\$?([1-9]\d{0,8}))?)?$/i;

/** `A1:F200`, one cell (`B7`) or whole columns (`A:F`), in either corner order. */
export function parseSheetRange(range: string): CellRange {
  const match = A1_RANGE.exec(range.trim());
  const [, startColumn, startRow, endColumn, endRow] = match ?? [];
  const wholeColumns = startRow === undefined && endRow === undefined && endColumn !== undefined;
  const cells = startRow !== undefined && (endColumn === undefined) === (endRow === undefined);
  if (startColumn === undefined || !(wholeColumns || cells)) {
    throw inputError('range must be A1 notation such as "A1:F200" or "A:F", without a sheet name; name the sheet in "sheet"');
  }
  const columns = [columnNumber(startColumn), columnNumber(endColumn ?? startColumn)];
  const rows = wholeColumns ? [1, Number.POSITIVE_INFINITY] : [Number(startRow), Number(endRow ?? startRow)];
  return {
    firstColumn: Math.min(...columns),
    lastColumn: Math.max(...columns),
    firstRow: Math.min(...rows),
    lastRow: Math.max(...rows),
  };
}

function integerArg(args: JsonObject, key: string, minimum: number): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw inputError(`${key} must be an integer of at least ${minimum}`);
  }
  return value;
}

function textArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) throw inputError(`${key} must be a non-empty string`);
  return value;
}

function sheetsCaps(caps: DocumentCaps | undefined): SheetsCaps {
  return {
    maxBytes: caps?.maxBytes,
    maxSheets: caps?.maxSheets,
    maxCells: caps?.maxCells,
    maxUncompressedBytes: caps?.maxUncompressedBytes,
    maxCompressionRatio: caps?.maxCompressionRatio,
  };
}

/** Both readers' output in one shape; the XLSX library loads only for an XLSX file. */
async function parseSheets(
  bytes: Uint8Array,
  format: SheetFormat,
  caps: SheetsCaps,
): Promise<{ readonly sheets: readonly SheetParse[]; readonly warnings: readonly InferenceWarning[] }> {
  if (format === "xlsx") {
    const { parseWorkbook } = await import("../sheets/xlsx.js");
    return parseWorkbook(bytes, { caps });
  }
  const { parseCsv } = await import("../sheets/csv.js");
  const parsed = await parseCsv(bytes, { caps, ...(format === "tsv" ? { dialect: { delimiter: "\t" } } : {}) });
  return {
    sheets: [{ name: CSV_SHEET, rows: parsed.rows, schema: parsed.schema, hasHeader: parsed.dialect.hasHeader }],
    warnings: parsed.warnings,
  };
}

function cut(text: string, maxChars: number): string {
  return text.length > maxChars ? `${wellFormed(text.slice(0, maxChars))}…` : text;
}

function pickSheet<T extends { readonly name: string }>(sheets: readonly T[], wanted: string | undefined): T {
  const found = wanted === undefined ? sheets[0] : sheets.find(({ name }) => name === wanted);
  if (found) return found;
  if (sheets.length === 0) throw inputError("The workbook has no sheets");
  const listed = sheets.slice(0, MAX_LISTED_SHEETS).map(({ name }) => oneLine(name, 80));
  const more = sheets.length > listed.length ? ` and ${sheets.length - listed.length} more` : "";
  throw inputError(`Unknown sheet; the file has: ${listed.join(", ")}${more}`);
}

/** Indices into `sheet.rows` of the data rows inside `range`, picked by their real row number. */
function dataRows(sheet: SheetParse, range: CellRange | undefined): number[] {
  const picked: number[] = [];
  for (let index = sheet.hasHeader ? 1 : 0; index < sheet.rows.length; index += 1) {
    const row = sheet.rowNumbers?.[index] ?? index + 1;
    if (!range || (row >= range.firstRow && row <= range.lastRow)) picked.push(index);
  }
  return picked;
}

function redactCell(cell: CellValue, redact: (text: string) => string): CellValue {
  if (typeof cell === "string") return redact(cell);
  if (cell === null || typeof cell !== "object") return cell;
  if ("formula" in cell) {
    const { cachedValue } = cell;
    return {
      ...cell,
      formula: redact(cell.formula),
      ...(typeof cachedValue === "string" ? { cachedValue: redact(cachedValue) } : {}),
    };
  }
  return cell.type === "decimal" ? cell : { ...cell, value: redact(cell.value) };
}

function pageColumn(column: ColumnSchema, redact: (text: string) => string): ColumnSchema {
  return {
    ...column,
    name: cut(redact(column.name), MAX_NAME_CHARS),
    ...(column.sample === undefined ? {} : { sample: cut(redact(column.sample), MAX_SAMPLE_CHARS) }),
  };
}

function pageWarning(warning: InferenceWarning, redact: (text: string) => string): InferenceWarning {
  const { sheet: _sheet, column, samples, ...rest } = warning;
  return {
    ...rest,
    message: cut(redact(warning.message), MAX_WARNING_CHARS),
    ...(column === undefined ? {} : { column: cut(redact(column), MAX_NAME_CHARS) }),
    ...(samples ? { samples: samples.slice(0, MAX_WARNING_SAMPLES).map((sample) => cut(redact(sample), MAX_SAMPLE_CHARS)) } : {}),
  };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * One page of one sheet of `bytes`, chosen by the tool arguments `sheet`, `range`, `offset` and `limit`.
 * The whole file is parsed under the sheet caps; only the rows of the page are copied and measured. A page ends
 * early, with `nextOffset`, at {@link MAX_SHEET_PAGE_BYTES}.
 */
export async function readSheetPage(
  bytes: Uint8Array,
  format: SheetFormat,
  args: JsonObject,
  options: SheetPageOptions,
): Promise<SheetPage> {
  const rangeArg = textArg(args, "range");
  const range = rangeArg === undefined ? undefined : parseSheetRange(rangeArg);
  const offset = integerArg(args, "offset", 0) ?? 0;
  const limit = Math.min(integerArg(args, "limit", 1) ?? DEFAULT_SHEET_ROWS, options.maxRows);
  const wanted = textArg(args, "sheet");
  const redact = (text: string) => options.redactor?.redact(text) ?? text;

  const parsed = await parseSheets(bytes, format, sheetsCaps(options.caps));
  // Names are redacted before the match, so an error or a hit never confirms a redacted name.
  const named = parsed.sheets.map((data) => ({ name: redact(data.name), data }));
  const sheet = pickSheet(named, wanted);
  const picked = dataRows(sheet.data, range);
  const columnSlice = range ? ([range.firstColumn - 1, range.lastColumn] as const) : ([0, undefined] as const);

  const head = {
    sheets: named.map(({ name }) => name),
    sheet: sheet.name,
    columns: sheet.data.schema.slice(...columnSlice).map((column) => pageColumn(column, redact)),
    totalRows: picked.length,
    warnings: parsed.warnings
      .filter((warning) => warning.sheet === undefined || warning.sheet === sheet.data.name)
      .slice(0, MAX_WARNINGS)
      .map((warning) => pageWarning(warning, redact)),
  };
  let room = MAX_SHEET_PAGE_BYTES - jsonBytes(head);
  if (room < 0) throw tooWide("The sheet's columns do not fit in one result", "read fewer columns with range");

  const rows: (readonly CellValue[])[] = [];
  for (const index of picked.slice(offset, offset + limit)) {
    const row: CellValue[] = [];
    room -= 3;
    // Cell by cell: many cells can share one long text, so a whole row could be far larger than the file.
    for (const cell of sheet.data.rows[index].slice(...columnSlice)) {
      const shown = redactCell(cell, redact);
      room -= jsonBytes(shown) + 1;
      if (room < 0) break;
      row.push(shown);
    }
    if (room < 0) break;
    rows.push(row);
  }
  const next = offset + rows.length;
  if (rows.length === 0 && next < picked.length) {
    throw tooWide(
      `The row at offset ${offset} does not fit in one result`,
      `read fewer columns with range, or skip it with offset ${offset + 1}`,
    );
  }
  return { ...head, rows, offset, ...(next < picked.length ? { nextOffset: next } : {}) };
}

function tooWide(problem: string, remedy: string): WorkToolError {
  return new WorkToolError("ERR_PRISM_WORK_LIMIT", `${problem} (${MAX_SHEET_PAGE_BYTES} bytes); ${remedy}`);
}
