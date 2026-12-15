/**
 * Oracle for the edit-diff byte-identity test: the three renderers as they were before plan 258
 * Task 10, each running its own line diff. Test-only; do not import from source.
 */
import * as Diff from "diff";

/** Generate a standard unified patch. */
export function legacyGenerateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
  return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
    context: contextLines,
    headerOptions: Diff.FILE_HEADERS_ONLY,
  });
}

interface DiffPart {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export interface EditDiffResult {
  diff: string;
  firstChangedLine: number | undefined;
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function legacyGenerateDiffString(oldContent: string, newContent: string, contextLines = 4): EditDiffResult {
  const parts = Diff.diffLines(oldContent, newContent) as DiffPart[];
  const output: string[] = [];
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");
  const maxLineNum = Math.max(oldLines.length, newLines.length);
  const lineNumWidth = String(maxLineNum).length;
  let oldLineNum = 1;
  let newLineNum = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const raw = part.value.split("\n");
    if (raw[raw.length - 1] === "") {
      raw.pop();
    }
    if (part.added || part.removed) {
      // Capture the first changed line (in the new file).
      if (firstChangedLine === undefined) {
        firstChangedLine = newLineNum;
      }
      for (const line of raw) {
        if (part.added) {
          const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
          output.push(`+${lineNum} ${line}`);
          newLineNum++;
        } else {
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(`-${lineNum} ${line}`);
          oldLineNum++;
        }
      }
      lastWasChange = true;
    } else {
      // Context lines - only show a few before/after changes.
      const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
      const hasLeadingChange = lastWasChange;
      const hasTrailingChange = nextPartIsChange;
      if (hasLeadingChange && hasTrailingChange) {
        if (raw.length <= contextLines * 2) {
          for (const line of raw) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }
        } else {
          const leadingLines = raw.slice(0, contextLines);
          const trailingLines = raw.slice(raw.length - contextLines);
          const skippedLines = raw.length - leadingLines.length - trailingLines.length;
          for (const line of leadingLines) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }
          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;
          for (const line of trailingLines) {
            const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
            output.push(` ${lineNum} ${line}`);
            oldLineNum++;
            newLineNum++;
          }
        }
      } else if (hasLeadingChange) {
        const shownLines = raw.slice(0, contextLines);
        const skippedLines = raw.length - shownLines.length;
        for (const line of shownLines) {
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(` ${lineNum} ${line}`);
          oldLineNum++;
          newLineNum++;
        }
        if (skippedLines > 0) {
          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;
        }
      } else if (hasTrailingChange) {
        const skippedLines = Math.max(0, raw.length - contextLines);
        if (skippedLines > 0) {
          output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
          oldLineNum += skippedLines;
          newLineNum += skippedLines;
        }
        for (const line of raw.slice(skippedLines)) {
          const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
          output.push(` ${lineNum} ${line}`);
          oldLineNum++;
          newLineNum++;
        }
      } else {
        // Skip these context lines entirely.
        oldLineNum += raw.length;
        newLineNum += raw.length;
      }
      lastWasChange = false;
    }
  }
  return { diff: output.join("\n"), firstChangedLine };
}

/** Lines of `value` when split like the diff does (a trailing newline is not a line). */
function diffLineCount(value: string): number {
  if (value.length === 0) return 0;
  const lines = value.split("\n");
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

export interface ChangedLinePreview {
  /** `read`-style `N\ttext` lines around each changed region. */
  text: string;
  /** Changed lines left out by the cap. */
  more: number;
}

/**
 * Preview of the new file around its changed lines: `read`'s `N\ttext` format,
 * `contextLines` lines either side of each region, at most `maxLines` lines
 * total. `more` counts the changed lines the cap left out.
 */
export function legacyGenerateChangedLinePreview(
  oldContent: string,
  newContent: string,
  contextLines = 2,
  maxLines = 40,
): ChangedLinePreview {
  const parts = Diff.diffLines(oldContent, newContent) as DiffPart[];
  const changed: number[] = [];
  let newLineNumber = 1;
  for (const part of parts) {
    const count = diffLineCount(part.value);
    if (part.added) {
      for (let i = 0; i < count; i++) changed.push(newLineNumber + i);
      newLineNumber += count;
    } else if (!part.removed) {
      newLineNumber += count;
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
  const shown: string[] = [];
  const shownChanged = new Set<number>();
  for (const [start, end] of windows) {
    for (let line = start; line <= end; line++) {
      if (shown.length >= maxLines) break;
      shown.push(`${line}\t${newLines[line - 1]}`);
      if (changed.includes(line)) shownChanged.add(line);
    }
    if (shown.length >= maxLines) break;
  }
  return { text: shown.join("\n"), more: changed.length - shownChanged.size };
}
