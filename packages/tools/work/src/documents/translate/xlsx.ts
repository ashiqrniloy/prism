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
import { DocumentsCapError, DocumentsParseError } from "../errors.js";
import type { ImportFidelityIssue } from "../fidelity.js";
import type { CellValue, SheetData, SheetModel } from "../types.js";
import { assertOoxmlBounds } from "../zip-bounds.js";
import { SharedFormulas } from "./shared-formula.js";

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
  /**
   * `<f>` text, trimmed, without a leading `=` added; a shared formula is written out for its cell. Absent when the
   * cell has no formula, or one the file does not hold as text (then `value` is what it last computed).
   */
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
  /** The worksheet row number (1-based) of each entry of `rows`; an empty worksheet row has no entry, so numbers can skip. */
  readonly rowNumbers: readonly number[];
  /** `<cols><col>` entries, when the sheet has any. */
  readonly columns?: readonly { readonly min: number; readonly width?: number }[];
  /** The first sheet view's `<pane>` split, when it has one. */
  readonly freezePanes?: { readonly rows?: number; readonly columns?: number };
  /** What the worksheet holds that its cells, column widths and freeze panes do not. */
  readonly lost: ReadonlyMap<string, ImportFidelityIssue["lost"]>;
}

export interface WorkbookRows {
  readonly sheets: readonly WorkbookRowsSheet[];
  readonly sharedStrings: readonly string[];
  /** Style (`<xf>`) indices whose number format is a date or time. */
  readonly dateStyles: ReadonlySet<number>;
  /** Date numbers count from 1904 (files from older Excel for Mac) instead of 1900. */
  readonly date1904: boolean;
  readonly definedNames: boolean;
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

/** Parts of a worksheet the document model has no place for. */
const LOST_ELEMENTS: Readonly<Record<string, string>> = {
  mergeCells: "merged-cells",
  conditionalFormatting: "conditional-formats",
  dataValidations: "data-validations",
  autoFilter: "filters",
  hyperlinks: "hyperlinks",
  tableParts: "tables",
};

/** What the rows of all worksheets may take together, counted while they are built. */
class ReadBudget {
  #cells = 0;
  #formulaChars = 0;

  constructor(
    private readonly caps: ResolvedDocumentCaps,
    readonly fail: (message: string) => Error,
  ) {}

  /** Count a row of `width` cells before it is filled: the empty cells before a far one take memory too. */
  row(name: string, width: number): void {
    this.#cells += Math.max(1, width);
    if (this.#cells > this.caps.maxCells) {
      throw this.fail(
        `worksheet "${name}" takes the workbook past ${this.caps.maxCells} cells, counting empty ones, exceeding maxCells cap (${this.caps.maxCells})`,
      );
    }
  }

  /** Count the text of a formula the file holds only as an index. */
  formula(text: string): string {
    this.#formulaChars += text.length;
    if (this.#formulaChars > this.caps.maxUncompressedBytes) {
      throw this.fail(`shared formulas expand past ${this.caps.maxUncompressedBytes} bytes, exceeding maxUncompressedBytes`);
    }
    return text;
  }
}

/** One worksheet being read. */
interface SheetReader {
  readonly name: string;
  readonly budget: ReadBudget;
  readonly shared: SharedFormulas;
  readonly lost: Map<string, ImportFidelityIssue["lost"]>;
}

function readFormula(f: Element, { shared, budget, lost }: SheetReader, at: { column: number; row: number }): string | undefined {
  const text = extractText(f).trim();
  const type = f.attributes?.t;
  const index = type === "shared" ? String(f.attributes?.si ?? "") : undefined;
  if (text) {
    if (index !== undefined) shared.define(index, text, at);
    if (type === "array") lost.set("array-formulas", "approximated");
    return text;
  }
  const formula = index === undefined ? undefined : shared.at(index, at);
  if (formula !== undefined) return budget.formula(formula);
  // A data table, or a shared formula that cannot be written out: only the computed value is left.
  lost.set("formulas", "dropped");
  return undefined;
}

function readCell(cell: Element, reader: SheetReader, at: { column: number; row: number }): RawXlsxCell {
  const attributes = cell.attributes ?? {};
  const f = child(cell, "f");
  const formula = f && readFormula(f, reader, at);
  if (Number(attributes.s ?? 0) !== 0) reader.lost.set("cell-formats", "dropped");
  const v = child(cell, "v");
  const is = child(cell, "is");
  return {
    ...(attributes.t !== undefined ? { type: String(attributes.t) } : {}),
    ...(attributes.s !== undefined ? { style: Number(attributes.s) } : {}),
    ...(formula === undefined ? {} : { formula }),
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

/** A row's own `r`, else the row of its first cell reference, else the row after `previous` (the ECMA-376 default). */
function rowNumber(row: Element, previous: number): number {
  const own = numAttr(row, "r");
  if (own !== undefined && Number.isSafeInteger(own) && own > 0) return own;
  const reference = row.elements?.find((e) => e.name === "c")?.attributes?.r;
  // An unreadable reference has no row, and "A0" has row 0: neither names a row.
  return (reference ? parseA1Cell(String(reference))?.row : undefined) || previous + 1;
}

/** The column (0-based) each cell of a row is in: its own reference's, else the one after the cell before it. */
function cellColumns(cells: readonly Element[]): number[] {
  const columns: number[] = [];
  let next = 0;
  for (const cell of cells) {
    const reference = cell.attributes?.r ? parseA1Cell(String(cell.attributes.r)) : undefined;
    const column = reference ? reference.col - 1 : next;
    columns.push(column);
    next = Math.max(next, column + 1);
  }
  return columns;
}

function readSheetRows(
  worksheet: Element,
  limits: WorkbookRowLimits | undefined,
  reader: SheetReader,
): Pick<WorkbookRowsSheet, "rows" | "rowNumbers"> {
  const { name, budget } = reader;
  const rowElements = child(worksheet, "sheetData")?.elements?.filter((e) => e.name === "row") ?? [];
  if (limits && rowElements.length > limits.maxRows) {
    throw limits.fail(`worksheet "${name}" contains ${rowElements.length} rows, exceeding maxRows cap (${limits.maxRows})`);
  }
  const rows: (RawXlsxCell | null)[][] = [];
  const rowNumbers: number[] = [];
  for (const rowElement of rowElements) {
    const cells = rowElement.elements?.filter((e) => e.name === "c") ?? [];
    const columns = cellColumns(cells);
    const width = columns.reduce((widest, column) => Math.max(widest, column + 1), 0);
    if (limits && width > limits.maxColumns) {
      throw limits.fail(`worksheet "${name}" column index ${width} exceeds maxColumns cap (${limits.maxColumns})`);
    }
    budget.row(name, width);
    const number = rowNumber(rowElement, rowNumbers.at(-1) ?? 0);
    const row = new Array<RawXlsxCell | null>(width).fill(null);
    cells.forEach((cell, index) => {
      const column = columns[index] ?? 0;
      row[column] = readCell(cell, reader, { column: column + 1, row: number });
    });
    rows.push(row);
    rowNumbers.push(number);
  }
  return { rows, rowNumbers };
}

/** The `<workbookPr date1904>` flag, an XML boolean. */
function usesDate1904(workbook: Element | undefined): boolean {
  const flag = String(child(workbook, "workbookPr")?.attributes?.date1904 ?? "");
  return flag === "1" || flag === "true";
}

/**
 * The one XLSX row reader. Bounds the package with {@link assertOoxmlBounds} (plan 251 Task 5)
 * before any inflate or library parse, then reads each worksheet's cells untyped, sheet names
 * from the workbook relationships, shared strings, date styles, column widths and freeze panes. `maxCells` counts the
 * rows as they are built, with the empty cells before a far one.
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

  const budget = new ReadBudget(caps, limits?.fail ?? ((message) => new DocumentsCapError(message)));
  const sheets: WorkbookRowsSheet[] = defs.map(({ name, path }) => {
    const worksheet = ctx.getPart(path);
    const lost: SheetReader["lost"] = new Map();
    if (!worksheet) return { name, found: false, rows: [], rowNumbers: [], lost };
    for (const element of worksheet.elements ?? []) {
      const code = element.name === undefined ? undefined : LOST_ELEMENTS[element.name];
      if (code) lost.set(code, "dropped");
    }
    const columns = readColumns(worksheet);
    const freezePanes = readFreezePanes(worksheet);
    return {
      name,
      found: true,
      ...readSheetRows(worksheet, limits, { name, budget, shared: new SharedFormulas(), lost }),
      ...(columns ? { columns } : {}),
      ...(freezePanes ? { freezePanes } : {}),
      lost,
    };
  });

  return {
    sheets,
    sharedStrings: extractSharedStrings(doc.sharedStrings),
    dateStyles: extractDateStyleIndices(doc.styles),
    date1904: usesDate1904(doc.workbook),
    definedNames: child(doc.workbook, "definedNames") !== undefined,
  };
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

/** What a file built from the model does not have, one issue per kind of loss. */
function sheetLosses({ sheets, definedNames, date1904 }: WorkbookRows): ImportFidelityIssue[] {
  const lost = new Map(sheets.flatMap((sheet) => [...sheet.lost]));
  if (definedNames) lost.set("defined-names", "dropped");
  if (date1904) lost.set("date-1904", "dropped");
  // The model has no row numbers, so the rows after a skipped one move up.
  if (sheets.some((sheet) => sheet.rowNumbers.some((row, index) => row !== index + 1))) lost.set("skipped-rows", "approximated");
  return [...lost].map(([code, how]) => ({ code, lost: how }));
}

/**
 * Reads an XLSX package into the document model through {@link readWorkbookRows}. `onLost` gets what the workbook
 * holds and the model does not, so a written copy loses it.
 */
export function parseXlsxBytes(
  bytes: Uint8Array,
  caps: ResolvedDocumentCaps,
  onLost?: (issues: readonly ImportFidelityIssue[]) => void,
): SheetModel {
  const workbook = readWorkbookRows(bytes, caps);
  onLost?.(sheetLosses(workbook));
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
