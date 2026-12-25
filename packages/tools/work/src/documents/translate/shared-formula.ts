import { parseA1Cell } from "@office-open/xlsx";

// A shared formula is stored once, on its first cell (`<f t="shared" si="0" ref="B2:B9">A2*2</f>`); the other
// cells hold only the index (`<f t="shared" si="0"/>`). Their formula is the first one with its relative
// references moved by the distance between the two cells (ECMA-376 part 1, 18.3.1.40).

/** Excel's own limit for a formula. A longer one is never moved, so one cell cannot cost more than this. */
const MAX_FORMULA_CHARS = 8_192;
const MAX_COLUMN = 16_384;
const MAX_ROW = 1_048_576;

/** Text no reference is in (strings, quoted sheet names, bracketed parts), whole rows and columns, then whole words. */
const TOKEN =
  /"(?:[^"]|"")*"|'(?:[^']|'')*'|\[(?:[^[\]]|\[[^[\]]*\])*\]|\$?[a-z]{1,3}:\$?[a-z]{1,3}(?![\w.(!$:])|\$?\d{1,7}:\$?\d{1,7}(?![\w.(!$:])|[$\w\\\u0080-\uffff][$\w.\\?\u0080-\uffff]*/gi;
const CELL = /^(\$?)([a-z]{1,3})(\$?)([1-9]\d{0,6})$/i;
const LINE = /^(\$?)([a-z]{1,3}|\d{1,7})$/i;

function columnNumber(letters: string): number {
  return parseA1Cell(`${letters.toUpperCase()}1`)?.col ?? 0;
}

function columnLetters(column: number): string {
  let letters = "";
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return letters;
}

/** A reference moved off the sheet has no text. */
class OffSheet extends Error {}

function moved(position: number, by: number, last: number): number {
  const to = position + by;
  if (position < 1 || to < 1 || to > last) throw new OffSheet();
  return to;
}

function movedColumn(fixed: string, letters: string, by: number): string {
  return fixed || by === 0 ? fixed + letters : columnLetters(moved(columnNumber(letters), by, MAX_COLUMN));
}

function movedRow(fixed: string, row: string, by: number): string {
  return fixed || by === 0 ? fixed + row : String(moved(Number(row), by, MAX_ROW));
}

/** One end of a whole-column (`B:C`) or whole-row (`2:3`) reference. */
function movedLine(end: string, columns: number, rows: number): string {
  const [, fixed = "", line = ""] = LINE.exec(end) ?? [];
  return /^\d/.test(line) ? movedRow(fixed, line, rows) : movedColumn(fixed, line, columns);
}

function movedToken(token: string, next: string | undefined, columns: number, rows: number): string {
  if (token[0] === '"' || token[0] === "'" || token[0] === "[") return token;
  if (token.includes(":")) {
    return token
      .split(":")
      .map((end) => movedLine(end, columns, rows))
      .join(":");
  }
  // `LOG10(` is a function and `Q1!` a sheet.
  const cell = next === "(" || next === "!" ? null : CELL.exec(token);
  if (!cell) return token;
  const [, fixedColumn = "", letters = "", fixedRow = "", row = ""] = cell;
  // Letters past the last column, such as `ZZZ1`, are a name.
  if (columnNumber(letters) > MAX_COLUMN) return token;
  return movedColumn(fixedColumn, letters, columns) + movedRow(fixedRow, row, rows);
}

/**
 * `formula` with its relative references moved by `columns` and `rows`; `undefined` when a reference would leave
 * the sheet or the formula is longer than Excel allows.
 */
export function moveFormula(formula: string, columns: number, rows: number): string | undefined {
  if (formula.length > MAX_FORMULA_CHARS) return undefined;
  try {
    return formula.replace(TOKEN, (token, offset: number) => movedToken(token, formula[offset + token.length], columns, rows));
  } catch (error) {
    if (error instanceof OffSheet) return undefined;
    throw error;
  }
}

/** Where a formula is, 1-based. */
interface FormulaCell {
  readonly column: number;
  readonly row: number;
}

/** The shared formulas of one worksheet, met in file order: a formula's first cell comes before the cells that share it. */
export class SharedFormulas {
  readonly #first = new Map<string, FormulaCell & { readonly formula: string }>();

  /** Remember the formula of the first cell of the group `index`. */
  define(index: string, formula: string, at: FormulaCell): void {
    this.#first.set(index, { formula, ...at });
  }

  /** The formula of another cell of the group; `undefined` when the group is unknown or its formula cannot be moved. */
  at(index: string, { column, row }: FormulaCell): string | undefined {
    const first = this.#first.get(index);
    return first && moveFormula(first.formula, column - first.column, row - first.row);
  }
}
