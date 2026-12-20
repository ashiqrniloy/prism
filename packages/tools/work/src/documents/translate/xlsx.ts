import {
  type ColumnOptions,
  generateWorkbookSync,
  parseA1Cell,
  parseXlsx,
  type WorkbookOptions,
  type WorksheetOptions,
  XlsxReadContext,
} from "@office-open/xlsx";
import type { Element } from "@office-open/xml";
import type { ResolvedDocumentCaps } from "../caps.js";
import { DocumentsParseError } from "../errors.js";
import type { CellValue, SheetData, SheetModel } from "../types.js";
import { assertOoxmlBounds } from "../zip-bounds.js";

/** Draft-07 DecimalCellValue pattern; requires a fractional part so years/ids stay strings. */
const CANONICAL_DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/;

function mapCellValue(cell: CellValue) {
  if (cell === null || cell === undefined) {
    return { value: "" };
  }
  if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
    return { value: cell };
  }
  if ("type" in cell) {
    if (cell.type === "decimal") {
      return { value: cell.value };
    }
    if (cell.type === "date" || cell.type === "datetime") {
      return { value: cell.value };
    }
  }
  if ("formula" in cell) {
    const rawFormula = cell.formula.startsWith("=") ? cell.formula.slice(1) : cell.formula;
    return {
      formula: rawFormula,
      value: cell.cachedValue !== undefined && cell.cachedValue !== null ? cell.cachedValue : undefined,
    };
  }
  return { value: "" };
}

function sheetDataToWorksheet(data: SheetData): WorksheetOptions {
  const rows = data.cells.map((row) => ({
    cells: row.map(mapCellValue),
  }));

  const columns: ColumnOptions[] | undefined = data.columnWidths
    ? data.columnWidths.map((cw) => ({
        min: cw.column + 1,
        max: cw.column + 1,
        width: cw.width,
      }))
    : undefined;

  const freezePanes = data.frozenPanes
    ? {
        row: data.frozenPanes.rows,
        col: data.frozenPanes.columns,
      }
    : undefined;

  return {
    name: data.name,
    columns,
    freezePanes,
    rows,
  };
}

export function sheetModelToXlsxOptions(model: SheetModel): WorkbookOptions {
  return {
    worksheets: model.sheets.map(sheetDataToWorksheet),
  };
}

export function generateXlsxBytes(model: SheetModel): Uint8Array {
  const options = sheetModelToXlsxOptions(model);
  const result = generateWorkbookSync(options);
  return new Uint8Array(result);
}

/**
 * One worksheet cell as the file stores it: attributes and element text, untyped.
 * Each entry point ({@link parseXlsxBytes}, `parseWorkbook` in `./work/sheets`) types it.
 */
export interface RawXlsxCell {
  /** The `t` attribute (`s`, `b`, `e`, `str`, `inlineStr`, `d`, `n`), if present. */
  readonly type?: string;
  /** The `s` attribute (style index), if present. */
  readonly style?: number;
  /** `<f>` text, trimmed, without a leading `=` added. Absent when the cell has no formula. */
  readonly formula?: string;
  /** `<v>` text, untrimmed. Absent when the cell has no `<v>`. */
  readonly value?: string;
  /** `<is>` text (inline string), if present. */
  readonly inline?: string;
}

export interface WorkbookRowsSheet {
  readonly name: string;
  /** False when the workbook names a sheet whose part is missing. */
  readonly found: boolean;
  /** Rows in file order; a row is indexed by column (from the `r` reference), with `null` in gaps. */
  readonly rows: readonly (readonly (RawXlsxCell | null)[])[];
  /** `<cols><col>` entries, when the sheet has any. */
  readonly columns?: readonly { readonly min: number; readonly width?: number }[];
  /** The first sheet view's `<pane>` split, when it has one. */
  readonly freezePanes?: { readonly rows?: number; readonly columns?: number };
}

export interface WorkbookRows {
  readonly sheets: readonly WorkbookRowsSheet[];
  readonly sharedStrings: readonly string[];
  /** Style (`<xf>`) indices whose number format is a date or time. */
  readonly dateStyles: ReadonlySet<number>;
}

/** Structural limits checked while reading; `fail` builds the error the caller throws. */
export interface WorkbookRowLimits {
  readonly maxSheets: number;
  readonly maxRows: number;
  readonly maxColumns: number;
  readonly fail: (message: string) => Error;
}

/** Concatenated text of an element tree. */
function extractText(el: Element | undefined): string {
  if (!el) return "";
  if (el.text !== undefined && el.text !== null) return String(el.text);
  if (!el.elements || el.elements.length === 0) return "";
  let result = "";
  for (const child of el.elements) {
    if (child.type === "text" || child.text !== undefined) {
      result += String(child.text ?? "");
    } else {
      result += extractText(child);
    }
  }
  return result;
}

function child(el: Element | undefined, name: string): Element | undefined {
  return el?.elements?.find((e) => e.name === name);
}

function numAttr(el: Element, name: string): number | undefined {
  const raw = el.attributes?.[name];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isNaN(n) ? undefined : n;
}

function extractSharedStrings(sst: Element | undefined): string[] {
  const strings: string[] = [];
  for (const si of sst?.elements ?? []) {
    if (si.name === "si") strings.push(extractText(si));
  }
  return strings;
}

/** Built-in ECMA-376 number format ids that are dates or times. */
const BUILT_IN_DATE_NUM_FMT_IDS = new Set<number>([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47]);

function isDateFormatCode(code: string): boolean {
  const stripped = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
  return /\b(yy|yyyy|m|mm|d|dd|h|hh|ss|am\/pm)\b/i.test(stripped) || /[yYmMdDhHsS]/.test(stripped);
}

function extractDateStyleIndices(styles: Element | undefined): Set<number> {
  const dateStyles = new Set<number>();
  const customNumFmts = new Map<number, string>();
  for (const nf of child(styles, "numFmts")?.elements ?? []) {
    if (nf.name !== "numFmt" || !nf.attributes) continue;
    const id = Number(nf.attributes.numFmtId);
    const code = String(nf.attributes.formatCode ?? "");
    if (!Number.isNaN(id) && code) customNumFmts.set(id, code);
  }
  let xfIndex = 0;
  for (const xf of child(styles, "cellXfs")?.elements ?? []) {
    if (xf.name === "xf" && xf.attributes) {
      const numFmtId = Number(xf.attributes.numFmtId ?? 0);
      const custom = customNumFmts.get(numFmtId);
      if (BUILT_IN_DATE_NUM_FMT_IDS.has(numFmtId) || (custom !== undefined && isDateFormatCode(custom))) dateStyles.add(xfIndex);
    }
    xfIndex += 1;
  }
  return dateStyles;
}

function readCell(cell: Element): RawXlsxCell {
  const attributes = cell.attributes ?? {};
  const f = child(cell, "f");
  const v = child(cell, "v");
  const is = child(cell, "is");
  return {
    ...(attributes.t !== undefined ? { type: String(attributes.t) } : {}),
    ...(attributes.s !== undefined ? { style: Number(attributes.s) } : {}),
    ...(f ? { formula: extractText(f).trim() } : {}),
    ...(v ? { value: extractText(v) } : {}),
    ...(is ? { inline: extractText(is) } : {}),
  };
}

function readColumns(worksheet: Element): WorkbookRowsSheet["columns"] {
  const columns: { min: number; width?: number }[] = [];
  for (const col of child(worksheet, "cols")?.elements ?? []) {
    if (col.name !== "col") continue;
    const width = numAttr(col, "width");
    columns.push({ min: numAttr(col, "min") ?? 0, ...(width !== undefined ? { width } : {}) });
  }
  return columns.length > 0 ? columns : undefined;
}

function readFreezePanes(worksheet: Element): WorkbookRowsSheet["freezePanes"] {
  const pane = child(child(child(worksheet, "sheetViews"), "sheetView"), "pane");
  if (!pane) return undefined;
  const ySplit = numAttr(pane, "ySplit");
  const xSplit = numAttr(pane, "xSplit");
  const rows = ySplit !== undefined && ySplit > 0 ? ySplit : undefined;
  const columns = xSplit !== undefined && xSplit > 0 ? xSplit : undefined;
  const attributes = pane.attributes ?? {};
  const present =
    rows !== undefined || columns !== undefined || attributes.state === "split" || !!attributes.topLeftCell || !!attributes.activePane;
  return present ? { rows, columns } : undefined;
}

function readSheetRows(name: string, worksheet: Element, limits: WorkbookRowLimits | undefined): (RawXlsxCell | null)[][] {
  const rowElements = child(worksheet, "sheetData")?.elements?.filter((e) => e.name === "row") ?? [];
  if (limits && rowElements.length > limits.maxRows) {
    throw limits.fail(`worksheet "${name}" contains ${rowElements.length} rows, exceeding maxRows cap (${limits.maxRows})`);
  }
  const rows: (RawXlsxCell | null)[][] = [];
  for (const rowElement of rowElements) {
    const row: (RawXlsxCell | null)[] = [];
    for (const cell of rowElement.elements ?? []) {
      if (cell.name !== "c") continue;
      const reference = cell.attributes?.r ? parseA1Cell(String(cell.attributes.r)) : undefined;
      const column = reference ? reference.col - 1 : row.length;
      if (limits && column + 1 > limits.maxColumns) {
        throw limits.fail(`worksheet "${name}" column index ${column + 1} exceeds maxColumns cap (${limits.maxColumns})`);
      }
      while (row.length < column) row.push(null);
      row[column] = readCell(cell);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * The one XLSX row reader. Bounds the package with {@link assertOoxmlBounds} (plan 251 Task 5)
 * before any inflate or library parse, then reads each worksheet's cells untyped, sheet names
 * from the workbook relationships, shared strings, date styles, column widths and freeze panes.
 *
 * Throws `DocumentsCapError` from the bounds check or `limits`, and `DocumentsParseError` when
 * the archive does not parse.
 */
export function readWorkbookRows(bytes: Uint8Array, caps: ResolvedDocumentCaps, limits?: WorkbookRowLimits): WorkbookRows {
  assertOoxmlBounds(bytes, "sheet", caps);

  let doc: ReturnType<typeof parseXlsx>;
  try {
    doc = parseXlsx(bytes);
  } catch (err) {
    throw new DocumentsParseError(`failed to parse XLSX archive structure: ${err instanceof Error ? err.message : String(err)}`);
  }

  const worksheetPaths = doc.worksheets ?? [];
  if (limits && worksheetPaths.length > limits.maxSheets) {
    throw limits.fail(`workbook contains ${worksheetPaths.length} sheets, exceeding maxSheets cap (${limits.maxSheets})`);
  }

  const ctx = new XlsxReadContext(doc);
  const defs: { name: string; path: string }[] = [];
  for (const sheet of child(doc.workbook, "sheets")?.elements ?? []) {
    if (sheet.name !== "sheet" || !sheet.attributes) continue;
    const name = String(sheet.attributes.name ?? `Sheet${defs.length + 1}`);
    const rId = String(sheet.attributes["r:id"] ?? "");
    const path = (rId ? ctx.resolveRelationship(rId) : undefined) ?? worksheetPaths[defs.length];
    if (path) defs.push({ name, path });
  }
  if (defs.length === 0) {
    worksheetPaths.forEach((path, index) => {
      defs.push({ name: `Sheet${index + 1}`, path });
    });
  }

  const sheets: WorkbookRowsSheet[] = defs.map(({ name, path }) => {
    const worksheet = ctx.getPart(path);
    if (!worksheet) return { name, found: false, rows: [] };
    const columns = readColumns(worksheet);
    const freezePanes = readFreezePanes(worksheet);
    return {
      name,
      found: true,
      rows: readSheetRows(name, worksheet, limits),
      ...(columns ? { columns } : {}),
      ...(freezePanes ? { freezePanes } : {}),
    };
  });

  return { sheets, sharedStrings: extractSharedStrings(doc.sharedStrings), dateStyles: extractDateStyleIndices(doc.styles) };
}

/** A `<v>` value typed as the document model reads it: number when numeric, else text; empty is absent. */
function modelValue(cell: RawXlsxCell, sharedStrings: readonly string[]): string | number | boolean | undefined {
  const { type, value } = cell;
  if (type === "inlineStr") return cell.inline;
  if (value === undefined || type === "e") return undefined;
  if (type === "s") return sharedStrings[Number.parseInt(value, 10)] ?? "";
  if (type === "b") return value.trim() === "1";
  if (value.trim() === "") return undefined;
  const num = Number(value);
  return Number.isNaN(num) ? value : num;
}

function modelCell(cell: RawXlsxCell | null, sharedStrings: readonly string[]): CellValue {
  if (cell === null) return null;
  const value = modelValue(cell, sharedStrings);
  if (cell.formula !== undefined) {
    return { formula: cell.formula.startsWith("=") ? cell.formula : `=${cell.formula}`, cachedValue: value ?? null };
  }
  if (typeof value === "string") return CANONICAL_DECIMAL.test(value) ? { type: "decimal", value } : value;
  return value ?? null;
}

/** Reads an XLSX package into the document model through {@link readWorkbookRows}. */
export function parseXlsxBytes(bytes: Uint8Array, caps: ResolvedDocumentCaps): SheetModel {
  const workbook = readWorkbookRows(bytes, caps);
  const sheets: SheetData[] = [];
  for (const sheet of workbook.sheets) {
    if (!sheet.found) continue;
    const columnWidths = sheet.columns?.map((column) => ({ column: column.min - 1, width: column.width ?? 10 }));
    sheets.push({
      name: sheet.name,
      cells: sheet.rows.map((row) => row.map((cell) => modelCell(cell, workbook.sharedStrings))),
      columnWidths,
      frozenPanes: sheet.freezePanes ? { rows: sheet.freezePanes.rows, columns: sheet.freezePanes.columns } : undefined,
    });
  }
  return { kind: "sheet", modelVersion: 1, sheets };
}
