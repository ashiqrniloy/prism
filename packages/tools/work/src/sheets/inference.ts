import { assertCellCap } from "./caps.js";
import { isCurrencyString, isScientificNotation, normalizeDecimal } from "./decimal.js";
import type { CellValue, ColumnSchema, ColumnType, InferenceWarning, ResolvedSheetsCaps } from "./types.js";

const MONEY_COLUMN_NAME_PATTERN =
  /(^|_|-|\b)(amount|price|cost|total|revenue|salary|fee|balance|rate|subtotal|tax|discount|payment|deposit|refund|gross|net)($|_|-|\b)/i;

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

interface ColumnStats {
  nullCount: number;
  totalCount: number;
  sample?: string;
  hasCurrency: boolean;
  hasScientific: boolean;
  hasLeadingZero: boolean;
  hasMixedDecimalSeparator: boolean;
  typeCounts: Map<ColumnType, number>;
}

export interface InferAndTransformResult {
  readonly schema: readonly ColumnSchema[];
  readonly rows: readonly (readonly CellValue[])[];
  readonly warnings: readonly InferenceWarning[];
  /** Whether the first row is a header; it is then still `rows[0]`. */
  readonly hasHeader: boolean;
}

type Cell = Exclude<CellValue, null>;
interface Transformed {
  readonly cell: CellValue;
  readonly matched: boolean;
}

function isEmpty(cell: CellValue | undefined): cell is null | undefined | "" {
  return cell === null || cell === undefined || cell === "";
}

function isFormula(cell: Cell): cell is Extract<Cell, { formula: string }> {
  return typeof cell === "object" && "formula" in cell;
}

function hasValue(cell: Cell): cell is Extract<Cell, { value: string }> {
  return typeof cell === "object" && "value" in cell;
}

function typedAs(cell: Cell, type: "decimal" | "date" | "datetime"): boolean {
  return typeof cell === "object" && "type" in cell && cell.type === type;
}

function sampleOf(cell: Cell): string {
  if (hasValue(cell)) return String(cell.value);
  if (isFormula(cell)) return cell.formula;
  return String(cell);
}

/** Characters a number or a date can have; longer text is never one, so it is not scanned for each cell that holds it. */
const MAX_TYPED_CHARS = 1_024;
const LEADING_ZERO = /^[-−(]?0\d/;

/** Whether text is all digits (or reads as a number) but starts with a zero, such as the ZIP code `02139`: it is an identifier. */
export function isZeroLedNumber(text: string): boolean {
  return text.length <= MAX_TYPED_CHARS && LEADING_ZERO.test(text.trim()) && normalizeDecimal(text) !== null;
}

/** {@link normalizeDecimal} for a cell: an identifier with a leading zero is not a number. */
function cellNumber(text: string): ReturnType<typeof normalizeDecimal> {
  return text.length > MAX_TYPED_CHARS || isZeroLedNumber(text) ? null : normalizeDecimal(text);
}

/** Detector for a string token; sets the currency, scientific and leading-zero flags as it goes. */
function detectStringType(strVal: string, stat: ColumnStats): ColumnType {
  if (strVal.length > MAX_TYPED_CHARS) return "string";
  if (isZeroLedNumber(strVal)) {
    stat.hasLeadingZero = true;
    return "string";
  }
  if (isScientificNotation(strVal)) {
    stat.hasScientific = true;
    return "string";
  }
  if (isCurrencyString(strVal)) stat.hasCurrency = true;
  const lower = strVal.toLowerCase();
  if (lower === "true" || lower === "false") return "boolean";
  if (ISO_DATE_REGEX.test(strVal)) return "date";
  if (ISO_DATETIME_REGEX.test(strVal)) return "datetime";
  const normalized = normalizeDecimal(strVal);
  if (normalized === null) return "string";
  if (normalized.isMoney) stat.hasCurrency = true;
  return /^-?\d+$/.test(normalized.value) && !normalized.isMoney ? "integer" : "decimal";
}

/** The type one non-empty sampled cell votes for, or `undefined` for an explicit type that does not vote. */
function detectCellType(cell: Cell, stat: ColumnStats): ColumnType | undefined {
  if (isFormula(cell)) return "string";
  if (typeof cell === "object") {
    return cell.type === "decimal" || cell.type === "date" || cell.type === "datetime" ? cell.type : undefined;
  }
  if (typeof cell === "boolean") return "boolean";
  if (typeof cell === "number") return Number.isInteger(cell) ? "integer" : "decimal";
  return detectStringType(String(cell).trim(), stat);
}

function collectStats(rows: readonly (readonly CellValue[])[], colCount: number): ColumnStats[] {
  const stats: ColumnStats[] = Array.from({ length: colCount }, () => ({
    nullCount: 0,
    totalCount: 0,
    hasCurrency: false,
    hasScientific: false,
    hasLeadingZero: false,
    hasMixedDecimalSeparator: false,
    typeCounts: new Map<ColumnType, number>(),
  }));
  for (const row of rows) {
    for (let c = 0; c < colCount; c++) {
      const stat = stats[c];
      stat.totalCount += 1;
      const cell = row[c];
      if (isEmpty(cell)) {
        stat.nullCount += 1;
        continue;
      }
      if (stat.sample === undefined) stat.sample = sampleOf(cell);
      const type = detectCellType(cell, stat);
      if (type !== undefined) stat.typeCounts.set(type, (stat.typeCounts.get(type) ?? 0) + 1);
    }
  }
  return stats;
}

function dominantType(stat: ColumnStats): ColumnType {
  let highestCount = 0;
  let dominant: ColumnType = "string";
  for (const [type, count] of stat.typeCounts.entries()) {
    if (count > highestCount) {
      highestCount = count;
      dominant = type;
    }
  }
  return dominant;
}

function deduceColumn(name: string, stat: ColumnStats, sampledRows: number): ColumnSchema {
  const flags: string[] = [];
  let type: ColumnType;
  // One identifier makes a column of identifiers: `10001` beside `02139` is text too.
  if (stat.hasScientific || stat.hasLeadingZero) {
    type = "string";
    flags.push("numeric-ambiguous");
  } else {
    const decimalCount = stat.typeCounts.get("decimal") ?? 0;
    const numericCount = decimalCount + (stat.typeCounts.get("integer") ?? 0);
    const dominant = dominantType(stat);
    if ((stat.hasCurrency || MONEY_COLUMN_NAME_PATTERN.test(name)) && numericCount > 0) {
      type = "decimal";
    } else {
      // Mixed integer and decimal in a non-money column -> decimal
      type = dominant === "integer" && decimalCount > 0 ? "decimal" : dominant;
    }
  }
  const nullRate = Number((stat.nullCount / Math.max(sampledRows, 1)).toFixed(4));
  return { name, type, nullRate, sample: stat.sample, flags };
}

const MISMATCH = (cell: Cell): Transformed => ({ cell, matched: false });

function toDecimal(cell: Cell): Transformed {
  if (typedAs(cell, "decimal")) return { cell, matched: true };
  if (typeof cell === "number") return { cell: { type: "decimal", value: String(cell) }, matched: true };
  if (typeof cell === "string") {
    const norm = cellNumber(cell);
    return norm !== null ? { cell: { type: "decimal", value: norm.value }, matched: true } : MISMATCH(cell);
  }
  return MISMATCH(cell);
}

function toInteger(cell: Cell): Transformed {
  if (typeof cell === "number" && Number.isInteger(cell)) return { cell, matched: true };
  if (typeof cell !== "string") return MISMATCH(cell);
  const norm = cellNumber(cell);
  if (norm === null || !/^-?\d+$/.test(norm.value)) return MISMATCH(cell);
  const num = Number(norm.value);
  return { cell: Number.isSafeInteger(num) ? num : { type: "decimal", value: norm.value }, matched: true };
}

function toBoolean(cell: Cell): Transformed {
  if (typeof cell === "boolean") return { cell, matched: true };
  if (typeof cell !== "string" || cell.length > MAX_TYPED_CHARS) return MISMATCH(cell);
  const lower = cell.trim().toLowerCase();
  if (lower === "true" || lower === "1") return { cell: true, matched: true };
  if (lower === "false" || lower === "0") return { cell: false, matched: true };
  return MISMATCH(cell);
}

function toDateLike(type: "date" | "datetime", pattern: RegExp): (cell: Cell) => Transformed {
  return (cell) => {
    if (typedAs(cell, type)) return { cell, matched: true };
    if (typeof cell === "string" && cell.length <= MAX_TYPED_CHARS && pattern.test(cell.trim()))
      return { cell: { type, value: cell.trim() }, matched: true };
    return MISMATCH(cell);
  };
}

function toText(numericAmbiguous: boolean): (cell: Cell) => Transformed {
  return (cell) => {
    if (hasValue(cell)) return { cell: String(cell.value), matched: true };
    return { cell: numericAmbiguous ? String(cell) : cell, matched: true };
  };
}

/** Per-type transform of a non-empty, non-formula cell to the column's inferred type. */
function transformerFor(column: ColumnSchema): (cell: Cell) => Transformed {
  switch (column.type) {
    case "decimal":
      return toDecimal;
    case "integer":
      return toInteger;
    case "boolean":
      return toBoolean;
    case "date":
      return toDateLike("date", ISO_DATE_REGEX);
    case "datetime":
      return toDateLike("datetime", ISO_DATETIME_REGEX);
    default:
      return toText(column.flags.includes("numeric-ambiguous"));
  }
}

/**
 * Infers column types across a bounded sampling window and validates all rows against the inferred schema.
 *
 * @param rawRows 2D array of parsed cell values.
 * @param caps Resolved limits and window configuration.
 * @param firstRowIsData The caller knows that the first row is no header, though all its cells are text.
 * @returns Inferred column schemas, typed rows, and validation warnings.
 */
export function inferAndTransformRows(
  rawRows: readonly (readonly CellValue[])[],
  caps: ResolvedSheetsCaps,
  firstRowIsData = false,
): InferAndTransformResult {
  if (rawRows.length === 0) {
    return { schema: [], rows: [], warnings: [], hasHeader: false };
  }

  const colCount = rawRows.reduce((widest, row) => Math.max(widest, row.length), 0);
  if (colCount === 0) {
    return { schema: [], rows: [], warnings: [], hasHeader: false };
  }

  assertCellCap(rawRows.length * colCount, caps);

  // 1. Header row: every cell of a full-width first row is non-blank text
  const hasHeaderRow =
    !firstRowIsData &&
    rawRows.length > 1 &&
    rawRows[0].length === colCount &&
    rawRows[0].every((cell) => typeof cell === "string" && cell.trim() !== "");

  const headerNames = hasHeaderRow
    ? rawRows[0].map((cell, idx) => (typeof cell === "string" && cell.trim() ? cell.trim() : `Column ${idx + 1}`))
    : Array.from({ length: colCount }, (_, idx) => `Column ${idx + 1}`);

  const dataRows = hasHeaderRow ? rawRows.slice(1) : rawRows;
  const sampleWindowRows = dataRows.slice(0, caps.inferenceWindowRows);

  // 2–3. Statistics over the sampling window, then one schema per column
  const stats = collectStats(sampleWindowRows, colCount);
  const schema = stats.map((stat, c) => deduceColumn(headerNames[c], stat, sampleWindowRows.length));
  const transformers = schema.map(transformerFor);

  // 4. Validate all data rows and transform cell values to match the inferred schema
  const mismatchCounts = new Map<number, number>();
  const mismatchSamples = new Map<number, string[]>();

  const transformedDataRows: CellValue[][] = dataRows.map((rawRow) => {
    const transformedRow: CellValue[] = [];
    for (let c = 0; c < colCount; c++) {
      const cell = rawRow[c];
      if (isEmpty(cell)) {
        transformedRow.push(null);
        continue;
      }
      // Preserve formula cells intact
      if (isFormula(cell)) {
        transformedRow.push(cell);
        continue;
      }
      const result = transformers[c](cell);
      if (!result.matched) {
        mismatchCounts.set(c, (mismatchCounts.get(c) ?? 0) + 1);
        const samples = mismatchSamples.get(c) ?? [];
        if (samples.length < 20) {
          samples.push(String(hasValue(cell) ? cell.value : cell));
          mismatchSamples.set(c, samples);
        }
      }
      transformedRow.push(result.cell);
    }
    return transformedRow;
  });

  // 5. Warning reports for column type mismatches
  const warnings: InferenceWarning[] = [];
  for (let c = 0; c < colCount; c++) {
    const count = mismatchCounts.get(c) ?? 0;
    if (count > 0 && warnings.length < caps.maxWarnings) {
      warnings.push({
        kind: "type-mismatch",
        message: `Column "${schema[c].name}" had ${count} value(s) not matching inferred type "${schema[c].type}"`,
        column: schema[c].name,
        mismatchCount: count,
        samples: mismatchSamples.get(c) ?? [],
      });
    }
  }

  const finalRows = hasHeaderRow ? [rawRows[0], ...transformedDataRows] : transformedDataRows;

  return {
    schema,
    rows: finalRows,
    warnings,
    hasHeader: hasHeaderRow,
  };
}
