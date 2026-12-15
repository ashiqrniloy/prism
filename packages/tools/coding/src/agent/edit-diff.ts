/**
 * Shared diff computation utilities for the edit and similar tools.
 *
 * Behavioral port of pi's core/tools/edit-diff for @arnilo/prism-tools/coding.
 * The `diff` package computes one structured patch per edit; the unified patch,
 * display diff and changed-line preview are rendered from it. Exact matching
 * and BOM/line-ending handling are dep-free.
 */
import * as Diff from "diff";

export interface Edit {
  oldText: string;
  newText: string;
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export interface TextReplacement {
  matchIndex: number;
  matchLength: number;
  newText: string;
}

/** Apply replacements right to left so earlier offsets stay valid. */
function applyReplacements(content: string, replacements: TextReplacement[]): string {
  let result = content;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const replacement = replacements[i];
    result =
      result.substring(0, replacement.matchIndex) +
      replacement.newText +
      result.substring(replacement.matchIndex + replacement.matchLength);
  }
  return result;
}

/** Strip UTF-8 BOM if present, return both the BOM (if any) and the text without it. */
export function stripBom(content: string): { bom: string; text: string } {
  return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

function countOccurrences(content: string, oldText: string): number {
  let count = 0;
  let index = content.indexOf(oldText);
  while (index !== -1) {
    count++;
    index = content.indexOf(oldText, index + oldText.length);
  }
  return count;
}

const READ_LINE_PREFIX = /^\d+\t/;

/**
 * Every non-empty line of `oldText` starts with `12\t`-style numbering: the model pasted `read`
 * output instead of the file text. Reported, never stripped — a file line may really start that way.
 */
function looksReadPrefixed(oldText: string): boolean {
  const lines = oldText.split("\n").filter((line) => line.length > 0);
  return lines.length > 0 && lines.every((line) => READ_LINE_PREFIX.test(line));
}

function getNotFoundError(path: string, content: string, oldText: string, editIndex: number, totalEdits: number): Error {
  const base =
    totalEdits === 1
      ? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
      : `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`;
  if (looksReadPrefixed(oldText)) {
    return new Error(`${base} oldText includes read line-number prefixes ("12\\t"); remove them.`);
  }
  // Cheap first-line substring scan: collect up to 3 unique nearby lines so the model can correct
  // its oldText. No extra file read — `content` is the already-loaded target. Needle is clipped to
  // 16 chars (min 4) to avoid noise from tiny/short oldText.
  const firstLine = oldText
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return new Error(base);
  const needle = firstLine.slice(0, 16);
  if (needle.length < 4) return new Error(base);
  const lines = content.split("\n");
  const seen = new Set<string>();
  const nearby: string[] = [];
  for (let i = 0; i < lines.length && nearby.length < 3; i++) {
    if (lines[i].includes(needle)) {
      const snippet = lines[i].slice(0, 120);
      if (seen.has(snippet)) continue;
      seen.add(snippet);
      nearby.push(`  L${i + 1}: ${snippet}`);
    }
  }
  if (nearby.length === 0) return new Error(base);
  return new Error(`${base}\nNearby:\n${nearby.join("\n")}`);
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
    );
  }
  return new Error(
    `Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
  );
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(`oldText must not be empty in ${path}.`);
  }
  return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
  if (totalEdits === 1) {
    return new Error(
      `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
    );
  }
  return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

interface MatchedEdit {
  editIndex: number;
  matchIndex: number;
  matchLength: number;
  newText: string;
}

export interface AppliedEditsResult {
  baseContent: string;
  newContent: string;
  /** The matched regions in `baseContent` offsets, sorted by `matchIndex`, with LF-normalised `newText`. */
  replacements: readonly TextReplacement[];
}

/**
 * Apply one or more exact-text replacements to LF-normalized content.
 *
 * All edits are matched against the same original content and must match
 * exactly, unique, and disjoint; a miss throws with a Nearby hint. Replacements
 * are applied in reverse order so offsets remain stable.
 */
export function applyEditsToNormalizedContent(normalizedContent: string, edits: Edit[], path: string): AppliedEditsResult {
  const normalizedEdits = edits.map((edit) => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
  }));
  for (let i = 0; i < normalizedEdits.length; i++) {
    if (normalizedEdits[i].oldText.length === 0) {
      throw getEmptyOldTextError(path, i, normalizedEdits.length);
    }
  }
  const matchedEdits: MatchedEdit[] = [];
  for (let i = 0; i < normalizedEdits.length; i++) {
    const edit = normalizedEdits[i];
    const matchIndex = normalizedContent.indexOf(edit.oldText);
    if (matchIndex === -1) {
      throw getNotFoundError(path, normalizedContent, edit.oldText, i, normalizedEdits.length);
    }
    const occurrences = countOccurrences(normalizedContent, edit.oldText);
    if (occurrences > 1) {
      throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
    }
    matchedEdits.push({ editIndex: i, matchIndex, matchLength: edit.oldText.length, newText: edit.newText });
  }
  matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matchedEdits.length; i++) {
    const previous = matchedEdits[i - 1];
    const current = matchedEdits[i];
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(
        `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
      );
    }
  }
  const newContent = applyReplacements(normalizedContent, matchedEdits);
  if (normalizedContent === newContent) {
    throw getNoChangeError(path, normalizedEdits.length);
  }
  return { baseContent: normalizedContent, newContent, replacements: matchedEdits };
}

/**
 * Positions in the LF-normalised text at which `normalizeToLF` removed the `\r` of a CRLF pair,
 * ascending: the `\n` of that pair sits at this normalised offset. Size is the CRLF count.
 */
function removedCrPositions(original: string): number[] {
  const positions: number[] = [];
  for (let i = original.indexOf("\r"); i !== -1; i = original.indexOf("\r", i + 1)) {
    if (original.charCodeAt(i + 1) === 10) positions.push(i - positions.length);
  }
  return positions;
}

const LINE_ENDING = /\r\n|\r|\n/g;

/**
 * The line ending inserted text takes for a region starting at `start`: the first ending at or
 * after `start` — inside the region if it has one, else the ending of the line it sits on; for an
 * unterminated last line the ending before it; with no ending in the file, `\n`.
 */
function regionLineEnding(original: string, start: number): string {
  LINE_ENDING.lastIndex = start;
  const next = LINE_ENDING.exec(original);
  if (next) return next[0];
  const lf = original.lastIndexOf("\n", start - 1);
  const cr = original.lastIndexOf("\r", start - 1);
  if (lf === -1 && cr === -1) return "\n";
  if (lf > cr) return cr === lf - 1 ? "\r\n" : "\n";
  return "\r";
}

/**
 * Splice replacements matched on `normalizeToLF(original)` back into `original` (BOM already
 * stripped). Each normalised span maps to its original span through the CR-removal offsets, so
 * every byte outside the matched spans — CRLF, LF and lone CR endings included — is unchanged.
 * Inserted text takes the region's line ending (`regionLineEnding`).
 */
export function spliceReplacementsIntoOriginal(original: string, replacements: readonly TextReplacement[]): string {
  const removed = removedCrPositions(original);
  let removedBefore = 0;
  const toOriginal = (normalizedOffset: number): number => {
    while (removedBefore < removed.length && removed[removedBefore] < normalizedOffset) removedBefore++;
    return normalizedOffset + removedBefore;
  };
  let result = "";
  let cursor = 0;
  for (const replacement of replacements) {
    const start = toOriginal(replacement.matchIndex);
    const end = toOriginal(replacement.matchIndex + replacement.matchLength);
    const ending = regionLineEnding(original, start);
    result += original.slice(cursor, start);
    result += ending === "\n" ? replacement.newText : replacement.newText.replace(/\n/g, ending);
    cursor = end;
  }
  return result + original.slice(cursor);
}

/** Context lines in the unified patch and the display diff. */
const PATCH_CONTEXT_LINES = 4;

/** The one line diff of an edit; the unified patch, display diff and preview are all rendered from it. */
export type EditPatch = Diff.StructuredPatch;

/** Compute the edit's line diff once: a structured patch with `PATCH_CONTEXT_LINES` lines of context. */
export function computeEditPatch(path: string, oldContent: string, newContent: string): EditPatch {
  return Diff.structuredPatch(path, path, oldContent, newContent, undefined, undefined, { context: PATCH_CONTEXT_LINES });
}

/** Render a structured patch as a standard unified patch (file headers only). */
export function renderUnifiedPatch(patch: EditPatch): string {
  return Diff.formatPatch(patch, Diff.FILE_HEADERS_ONLY);
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string): string {
  return renderUnifiedPatch(computeEditPatch(path, oldContent, newContent));
}

export interface EditDiffResult {
  diff: string;
  firstChangedLine: number | undefined;
}

/** Lines of `value` when split like the diff does (a trailing newline is not a line). */
function diffLineCount(value: string): number {
  if (value.length === 0) return 0;
  const lines = value.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

const NO_NEWLINE_MARKER = "\\";

/**
 * Render a display-oriented diff with line numbers from a structured patch: each hunk's lines,
 * `...` where unchanged lines are skipped (before the first hunk, between hunks, after the last).
 * Returns the diff and the first changed line number (in the new file).
 */
export function renderDiffString(patch: EditPatch, oldContent: string, newContent: string): EditDiffResult {
  const output: string[] = [];
  const lineNumWidth = String(Math.max(oldContent.split("\n").length, newContent.split("\n").length)).length;
  const skipped = ` ${"".padStart(lineNumWidth, " ")} ...`;
  const number = (n: number) => String(n).padStart(lineNumWidth, " ");
  let firstChangedLine: number | undefined;
  let oldEnd = 1;
  for (const [index, hunk] of patch.hunks.entries()) {
    if (index > 0 || hunk.oldStart > 1) output.push(skipped);
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      const marker = line[0];
      const text = line.slice(1);
      if (marker === NO_NEWLINE_MARKER) continue;
      if (marker === "+") {
        firstChangedLine ??= newLine;
        output.push(`+${number(newLine++)} ${text}`);
      } else if (marker === "-") {
        firstChangedLine ??= newLine;
        output.push(`-${number(oldLine++)} ${text}`);
      } else {
        output.push(` ${number(oldLine++)} ${text}`);
        newLine++;
      }
    }
    oldEnd = hunk.oldStart + hunk.oldLines;
  }
  if (patch.hunks.length > 0 && diffLineCount(oldContent) >= oldEnd) output.push(skipped);
  return { diff: output.join("\n"), firstChangedLine };
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(oldContent: string, newContent: string): EditDiffResult {
  return renderDiffString(computeEditPatch("", oldContent, newContent), oldContent, newContent);
}

export interface ChangedLinePreview {
  /** `read`-style `N\ttext` lines around each changed region. */
  text: string;
  /** Changed lines left out by the cap. */
  more: number;
}

/**
 * Preview of the new file around its changed lines, from a structured patch: `read`'s `N\ttext`
 * format, `contextLines` lines either side of each region, at most `maxLines` lines total.
 * `more` counts the changed lines the cap left out.
 */
export function renderChangedLinePreview(patch: EditPatch, newContent: string, contextLines = 2, maxLines = 40): ChangedLinePreview {
  const changed: number[] = [];
  for (const hunk of patch.hunks) {
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line[0] === "+") changed.push(newLine++);
      else if (line[0] === " ") newLine++;
    }
  }
  if (changed.length === 0) return { text: "", more: 0 };
  const newLines = newContent.split("\n");
  // A trailing newline is not an extra line (same rule as `read`).
  const lastLine = newLines[newLines.length - 1] === "" ? newLines.length - 1 : newLines.length;
  const windows: Array<[number, number]> = [];
  for (const line of changed) {
    const start = Math.max(1, line - contextLines);
    const end = Math.min(lastLine, line + contextLines);
    const last = windows[windows.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
      continue;
    }
    windows.push([start, end]);
  }
  const changedSet = new Set(changed);
  const shown: string[] = [];
  const shownChanged = new Set<number>();
  for (const [start, end] of windows) {
    for (let line = start; line <= end; line++) {
      if (shown.length >= maxLines) break;
      shown.push(`${line}\t${newLines[line - 1]}`);
      if (changedSet.has(line)) shownChanged.add(line);
    }
    if (shown.length >= maxLines) break;
  }
  return { text: shown.join("\n"), more: changed.length - shownChanged.size };
}

/** Preview of the new file around its changed lines (see `renderChangedLinePreview`). */
export function generateChangedLinePreview(oldContent: string, newContent: string, contextLines = 2, maxLines = 40): ChangedLinePreview {
  return renderChangedLinePreview(computeEditPatch("", oldContent, newContent), newContent, contextLines, maxLines);
}
