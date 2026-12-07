/**
 * The one "scan with bound" routine (plan 244 Task 5). Content stages and `tool_call` pattern rules
 * both cut their texts to `maxScanChars` characters in total here, and get back what was scanned, what
 * was not, and whether anything was cut. Callers fail closed on `truncated`: content past the bound is
 * never passed without a record.
 */

export interface BoundedScan {
  /** The scanned prefix of each text (same length and order as the input). */
  readonly scanned: readonly string[];
  /** The unscanned tail of each text (`""` when the text fit). */
  readonly tails: readonly string[];
  /** Something was not scanned: a tail here, or a caller's walk limit (`alsoTruncated`). */
  readonly truncated: boolean;
  readonly scannedChars: number;
  readonly totalChars: number;
}

/**
 * Cuts `texts` to `maxChars` characters in total, in order. `alsoTruncated` folds in a limit the
 * caller hit while collecting the texts (a value walk's depth or string count).
 */
export function boundTexts(texts: readonly string[], maxChars: number, alsoTruncated = false): BoundedScan {
  const scanned: string[] = [];
  const tails: string[] = [];
  let remaining = maxChars;
  let totalChars = 0;
  let scannedChars = 0;
  for (const text of texts) {
    const take = Math.min(text.length, Math.max(remaining, 0));
    scanned.push(take === text.length ? text : text.slice(0, take));
    tails.push(take === text.length ? "" : text.slice(take));
    remaining -= take;
    scannedChars += take;
    totalChars += text.length;
  }
  return { scanned, tails, truncated: alsoTruncated || scannedChars < totalChars, scannedChars, totalChars };
}
