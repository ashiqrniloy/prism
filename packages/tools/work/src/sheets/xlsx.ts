import { type DocumentCaps, type ResolvedDocumentCaps, resolveDocumentCaps } from "../documents/caps.js";
import { DocumentsCapError, DocumentsParseError } from "../documents/errors.js";
import { type RawXlsxCell, readWorkbookRows, type WorkbookRows } from "../documents/translate/xlsx.js";
import { assertCellCap, resolveSheetsCaps, validateByteCap, validateZipSignature } from "./caps.js";
import { SheetsCapError, SheetsParseError, SheetsValidationError } from "./errors.js";
import { inferAndTransformRows } from "./inference.js";
import type {
  CellValue,
  FormulaCellValue,
  InferenceWarning,
  ParseWorkbookOptions,
  ResolvedSheetsCaps,
  SheetParse,
  SheetsCaps,
  WorkbookParse,
} from "./types.js";

/** Days between the 1900 and the 1904 date system. */
const DATE_1904_OFFSET = 1_462;
/** The day after 9999-12-31, the last date Excel has. */
const SERIAL_END = 2_958_466;

/**
 * Converts an Excel serial date number to ISO-8601 date or datetime string; `undefined` when it is no Excel date.
 */
function excelSerialToIso(stored: number, date1904: boolean): { type: "date" | "datetime"; value: string } | undefined {
  const serial = date1904 ? stored + DATE_1904_OFFSET : stored;
  if (!(serial >= 0 && serial < SERIAL_END)) return undefined;
  // Excel epoch: 1900-01-01 is day 1, with the 1900 leap year bug
  const adjustedSerial = serial > 60 ? serial - 1 : serial;
  const msPerDay = 86400 * 1000;
  // Milliseconds from 1970-01-01 to 1900-01-01 is 2209161600000 (with day 1 offset: 2209161600000 - 86400000)
  const epochMs = Date.UTC(1899, 11, 31);
  const dateMs = epochMs + Math.round(adjustedSerial * msPerDay);
  const d = new Date(dateMs);

  const hasTime = serial % 1 !== 0;
  if (hasTime) {
    return { type: "datetime", value: d.toISOString() };
  }
  const yyyy = d.getUTCFullYear().toString().padStart(4, "0");
  const mm = (d.getUTCMonth() + 1).toString().padStart(2, "0");
  const dd = d.getUTCDate().toString().padStart(2, "0");
  return { type: "date", value: `${yyyy}-${mm}-${dd}` };
}

/**
 * Types one raw cell from the shared reader as a `CellValue` (decimal-safe: numeric text is kept).
 */
function parseRawCell(cell: RawXlsxCell, { sharedStrings, dateStyles, date1904 }: WorkbookRows): CellValue {
  const { type: t, style: s } = cell;
  const vText = cell.value ?? "";

  if (cell.formula !== undefined) {
    const formula = cell.formula.startsWith("=") ? cell.formula : `=${cell.formula}`;
    const formulaCell: FormulaCellValue = { type: "formula", formula, cachedValue: cell.value ?? null };
    return formulaCell;
  }

  switch (t) {
    case "s": {
      const rawIdx = vText.trim();
      const idx = Number.parseInt(rawIdx, 10);
      return !Number.isNaN(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : rawIdx;
    }
    case "inlineStr":
      return cell.inline ?? "";
    case "str":
    case "e":
      return vText;
    case "b": {
      const b = vText.trim();
      return b === "1" || b.toLowerCase() === "true";
    }
    case "d":
      return { type: "date", value: vText.trim() };
  }

  // Numeric / decimal (t omitted or t="n")
  if (cell.value === undefined) return null;
  const rawValueText = vText.trim();
  if (rawValueText === "") return null;

  if (s !== undefined && dateStyles.has(s)) {
    const date = excelSerialToIso(Number(rawValueText), date1904);
    if (date) return date;
  }

  // Decimal-safety: parse raw text without float coercion
  if (/^-?\d+$/.test(rawValueText)) {
    const intVal = Number(rawValueText);
    return Number.isSafeInteger(intVal) ? intVal : { type: "decimal", value: rawValueText };
  }
  if (/^-?\d+\.\d+$/.test(rawValueText)) {
    return { type: "decimal", value: rawValueText };
  }
  // Exponential or other numeric text
  return rawValueText;
}

function resolveBoundsCaps(caps: DocumentCaps): ResolvedDocumentCaps {
  try {
    return resolveDocumentCaps(caps);
  } catch (err) {
    throw new SheetsValidationError(`sheets ${err instanceof Error ? err.message.replace(/^documents /, "") : String(err)}`);
  }
}

const FORMULAS_AS_VALUES: InferenceWarning = {
  kind: "formula-value",
  message: "Some formulas could not be read, such as those of a data table; their cells hold the last computed value",
};

/** Reads through the shared bounded reader; maps its errors to the sheets error classes. */
function readRows(bytes: Uint8Array, caps: ResolvedSheetsCaps, userCaps: SheetsCaps | undefined): WorkbookRows {
  // Cells are counted across the workbook; the sheets caps bound rows and columns per sheet.
  const documentCaps = resolveBoundsCaps({
    maxBytes: caps.maxBytes,
    maxSheets: caps.maxSheets,
    maxCells: caps.maxCells,
    maxUncompressedBytes: userCaps?.maxUncompressedBytes,
    maxCompressionRatio: userCaps?.maxCompressionRatio,
  });
  const limits = {
    maxSheets: caps.maxSheets,
    maxRows: caps.maxRows,
    maxColumns: caps.maxColumns,
    fail: (message: string) => new SheetsCapError(message),
  };
  try {
    return readWorkbookRows(bytes, documentCaps, limits);
  } catch (err) {
    if (err instanceof DocumentsCapError) throw new SheetsCapError(err.message);
    if (err instanceof DocumentsParseError) throw new SheetsParseError(err.message);
    throw err;
  }
}

/**
 * Parses an XLSX workbook binary buffer with strict cap validation and ZIP gating.
 *
 * @param bytes Raw XLSX archive bytes (`Uint8Array`).
 * @param options Caps and optional telemetry.
 * @returns Parsed workbook containing worksheets and warnings.
 */
export async function parseWorkbook(bytes: Uint8Array, options?: ParseWorkbookOptions): Promise<WorkbookParse> {
  const caps: ResolvedSheetsCaps = resolveSheetsCaps(options?.caps);

  // 1. Enforce byte cap before any processing
  validateByteCap(bytes.byteLength, caps);

  // 2. Enforce ZIP signature gating (PK\x03\x04)
  validateZipSignature(bytes);

  const span = options?.telemetry?.startSpan("sheets.parse", {
    "sheets.format": "xlsx",
    "sheets.bytes": bytes.byteLength,
  });

  try {
    // 3. Bounded read (plan 251's OOXML bounds, then the library parse) through the shared reader
    const workbook = readRows(bytes, caps, options?.caps);

    const resultSheets: SheetParse[] = [];
    const warnings: InferenceWarning[] = [];
    let totalRowCount = 0;
    let maxColumnCount = 0;
    let gridCells = 0;

    // 4. Type each worksheet's cells and infer its schema
    for (const sheet of workbook.sheets) {
      if (!sheet.found) {
        resultSheets.push({ name: sheet.name, rows: [], schema: [] });
        continue;
      }
      const width = sheet.rows.reduce((widest, row) => Math.max(widest, row.length), 0);
      maxColumnCount = Math.max(maxColumnCount, width);
      // Inference widens every row to the widest one, on every sheet.
      gridCells += sheet.rows.length * width;
      assertCellCap(gridCells, caps);
      const rows: CellValue[][] = sheet.rows.map((row) => row.map((cell) => (cell === null ? null : parseRawCell(cell, workbook))));

      totalRowCount += rows.length;
      const { schema, rows: transformedRows, warnings: sheetWarnings, hasHeader } = inferAndTransformRows(rows, caps);
      const unread: InferenceWarning[] = sheet.lost.has("formulas") ? [FORMULAS_AS_VALUES] : [];
      for (const w of [...unread, ...sheetWarnings]) {
        if (warnings.length < caps.maxWarnings) {
          warnings.push({ ...w, sheet: sheet.name });
        }
      }
      resultSheets.push({
        name: sheet.name,
        rows: transformedRows,
        schema,
        // Inference returns no rows when no row holds a cell.
        rowNumbers: transformedRows.length === 0 ? [] : sheet.rowNumbers,
        hasHeader,
      });
    }

    span?.setAttribute("sheets.sheetCount", resultSheets.length);
    span?.setAttribute("sheets.rows", totalRowCount);
    span?.setAttribute("sheets.columns", maxColumnCount);

    return {
      sheets: resultSheets,
      warnings,
    };
  } catch (err) {
    span?.recordError();
    throw err;
  } finally {
    span?.end();
  }
}
