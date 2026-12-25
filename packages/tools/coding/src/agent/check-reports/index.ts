/** Structured reports of a named check: the runner's own JUnit, TAP or Jest JSON output, read bounded after the run. */
import { constants } from "node:fs";
import { open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { clipUtf8, ignore } from "@arnilo/prism/util";
import { containCodingPath } from "../../paths.js";
import { formatSize } from "../truncate.js";
import { parseJestJson } from "./jest-json.js";
import { loadXmlParser, parseJunit } from "./junit.js";
import { parseTap } from "./tap.js";

/** Bytes of a Jest JSON report file, or of a TAP check's stdout, that are parsed. */
export const MAX_CHECK_REPORT_BYTES = 8 * 1024 * 1024;
/** Lower for JUnit: its XML is parsed synchronously at 0.2 to 0.8 CPU seconds per MiB. */
const MAX_JUNIT_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_FAILURES = 100;
const MAX_LISTED_FAILURES = 10;
const MAX_MESSAGE_BYTES = 2 * 1024;
const MAX_FIELD_BYTES = 512;

const FORMATS = ["junit", "tap", "jest-json"] as const;

export interface CheckReportDefinition {
  readonly format: "junit" | "tap" | "jest-json";
  /**
   * The file the check writes, relative to the check's `cwd` and inside it. Required for `junit` and `jest-json`; `tap` reads stdout.
   * It is deleted before each run. Only the check's `cwd` contains it, not the tool's roots: a check whose `cwd` the host sets
   * outside every root has its report deleted and read there. At most 2 MiB for `junit`, 8 MiB for `jest-json`.
   */
  readonly path?: string;
}

export interface CheckFailure {
  readonly suite?: string;
  readonly test: string;
  /** Relative to the tool's `cwd` when inside it. */
  readonly file?: string;
  readonly line?: number;
  readonly message: string;
}

export interface CheckReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly failures: readonly CheckFailure[];
  /** More tests failed than `failures` lists. */
  readonly failuresTruncated?: true;
  /** Stdout passed the parse bound, so tests after it are not counted (`tap` only). */
  readonly truncated?: true;
}

export type CheckReportErrorCode = "report_missing" | "report_invalid" | "report_unavailable";

/** What a parser returns: text as the runner wrote it, not yet cleaned or clipped. */
export interface ParsedReport {
  passed: number;
  failed: number;
  skipped: number;
  /** At least the first `MAX_FAILURES` failures. */
  failures: { suite?: string; test: string; file?: string; line?: number; message: string }[];
}

/** Whether the optional `fast-xml-parser` peer loads; without it a `junit` check answers `report_unavailable`. */
export async function junitReportsAvailable(): Promise<boolean> {
  return (await loadXmlParser()) !== undefined;
}

/** Throws when a host's `report` is malformed or names a file outside the check's `cwd`. */
export function validateCheckReport(name: string, report: CheckReportDefinition, checkCwd: string): void {
  if (!FORMATS.includes(report.format)) throw new Error(`check ${name} report.format must be one of: ${FORMATS.join(", ")}`);
  if (report.format === "tap") {
    if (report.path !== undefined) throw new Error(`check ${name} report.path is not used by tap, which reads stdout`);
    return;
  }
  if (typeof report.path !== "string" || report.path.length === 0 || report.path.includes("\0")) {
    throw new Error(`check ${name} report.path is required for ${report.format}`);
  }
  const rel = relative(checkCwd, resolve(checkCwd, report.path));
  // An absolute path would name one worktree's file from every other worktree, so it is refused even inside `cwd`.
  if (isAbsolute(report.path) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`check ${name} report.path must be a relative path inside the check's cwd: ${report.path}`);
  }
}

class ReportTooLargeError extends Error {}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Remove the last run's report. False when it may still be there, so what the file holds afterwards proves nothing. */
export async function deleteStaleReport(path: string, checkCwd: string): Promise<boolean> {
  // `nofollow` resolves links in the directories and names the last component itself: a link is removed, never its target.
  const target = await containCodingPath(path, [checkCwd], "follow", { final: "nofollow" });
  if (!target.ok) return false;
  try {
    await unlink(target.path);
    return true;
  } catch (error) {
    return isMissing(error);
  }
}

/** The report text, or undefined when the check wrote none. Throws for anything but a bounded regular file inside `checkCwd`. */
async function readReportFile(path: string, checkCwd: string, maxBytes: number): Promise<string | undefined> {
  const target = await containCodingPath(path, [checkCwd], "follow");
  if (!target.ok) throw new Error(`report path refused: ${target.reason}`);
  if (!target.exists) return undefined;
  // The path is already resolved, so a link here was swapped in; NONBLOCK keeps a planted FIFO from hanging the open.
  const handle = await open(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("report is not a regular file");
    if (stat.size > maxBytes) throw new ReportTooLargeError(`it is over the ${formatSize(maxBytes)} limit`);
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return new TextDecoder().decode(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

/**
 * `kept`, a prefix of `whole`, without the token the cut ran through: the session redactor matches whole
 * secrets only, so part of one would pass it. A secret with whitespace in it can still be cut at that whitespace.
 */
function wholeTokens(kept: string, whole: string): string {
  if (kept.length === whole.length) return kept;
  let end = kept.length;
  while (end > 0 && !/\s/.test(kept[end - 1] as string)) end--;
  return kept.slice(0, end).trim() === "" ? "[cut]" : kept.slice(0, end);
}

const clip = (text: string, maxBytes: number): string => wholeTokens(clipUtf8(text, maxBytes), text);

/** Raw text is cut before it is cleaned, so one huge message costs no more than a small one. */
const plain = (text: string, maxBytes: number): string => stripVTControlCharacters(wholeTokens(text.slice(0, maxBytes * 8), text));

/**
 * The first line only: a line break in a test name must not start a line of its own, and joining the lines
 * would hide a multi-line secret from the redactor.
 */
const oneLine = (text: string): string =>
  clip(
    plain(text, MAX_FIELD_BYTES)
      .trimStart()
      .split(/[\n\v\f\r\u0085\p{Zl}\p{Zp}]/u, 1)[0] as string,
    MAX_FIELD_BYTES,
  )
    .replace(/\p{Cc}/gu, " ")
    .trim();

const cleanMessage = (text: string): string =>
  clip(plain(text, MAX_MESSAGE_BYTES), MAX_MESSAGE_BYTES)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .trim();

/** The reported file as the tool's other results name files: relative to the tool's `cwd` when inside it. */
function showFile(file: string, checkCwd: string, cwds: readonly string[]): string {
  let path = file;
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch (error) {
      ignore("a malformed file URL is shown as the runner wrote it")(error);
    }
  }
  const absolute = resolve(checkCwd, path);
  for (const cwd of cwds) {
    const rel = relative(cwd, absolute);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel;
  }
  return absolute;
}

/**
 * Read and parse one check's report after it exited. `stdout` is the TAP text, already bounded;
 * `cwd` is the tool's, `checkCwd` the check's own. Never throws. `note` tells the model what the error code does not.
 */
export async function readCheckReport(
  definition: CheckReportDefinition,
  source: { readonly cwd: string; readonly checkCwd: string; readonly stdout: string; readonly stdoutTruncated: boolean },
): Promise<{ readonly report: CheckReport } | { readonly reportError: CheckReportErrorCode; readonly note?: string }> {
  try {
    let parsed: ParsedReport | undefined;
    if (definition.format === "tap") {
      // The cut line may read as another result, so only whole lines are parsed.
      parsed = parseTap(source.stdoutTruncated ? source.stdout.slice(0, source.stdout.lastIndexOf("\n") + 1) : source.stdout, MAX_FAILURES);
      if (parsed === undefined) return { reportError: "report_missing" };
    } else {
      const path = resolve(source.checkCwd, definition.path as string);
      const text = await readReportFile(
        path,
        source.checkCwd,
        definition.format === "junit" ? MAX_JUNIT_REPORT_BYTES : MAX_CHECK_REPORT_BYTES,
      );
      if (text === undefined) return { reportError: "report_missing" };
      if (definition.format === "junit") {
        const xml = await loadXmlParser();
        if (xml === undefined) return { reportError: "report_unavailable" };
        parsed = parseJunit(text, xml);
      } else {
        parsed = parseJestJson(text);
      }
    }
    // Runners report real paths, so a `cwd` reached through a link is compared in both spellings.
    const cwds = [source.cwd, await realpath(source.cwd).catch(() => source.cwd)];
    const failures = parsed.failures.slice(0, MAX_FAILURES).map(({ suite, test, file, line, message }): CheckFailure => {
      const shownSuite = suite === undefined ? "" : oneLine(suite);
      const shownFile = file === undefined ? "" : oneLine(file);
      return {
        ...(shownSuite !== "" ? { suite: shownSuite } : {}),
        test: oneLine(test) || "(unnamed test)",
        ...(shownFile !== "" ? { file: showFile(shownFile, source.checkCwd, cwds) } : {}),
        ...(line !== undefined ? { line } : {}),
        message: cleanMessage(message),
      };
    });
    const { passed, failed, skipped } = parsed;
    return {
      report: {
        total: passed + failed + skipped,
        passed,
        failed,
        skipped,
        failures,
        ...(failed > failures.length ? { failuresTruncated: true as const } : {}),
        ...(source.stdoutTruncated ? { truncated: true as const } : {}),
      },
    };
  } catch (error) {
    ignore("an unreadable or malformed report is named in the result")(error);
    if (error instanceof ReportTooLargeError) return { reportError: "report_invalid", note: `[check report not read: ${error.message}]` };
    return { reportError: isMissing(error) ? "report_missing" : "report_invalid" };
  }
}

/** The lines a check result starts with: the counts, then the first failures. */
export function formatCheckReport(report: CheckReport): string {
  const lines = [
    `${report.failed} failed, ${report.passed} passed, ${report.skipped} skipped${report.truncated ? " (report truncated)" : ""}`,
  ];
  for (const { suite, test, file, line, message } of report.failures.slice(0, MAX_LISTED_FAILURES)) {
    const where = file === undefined ? "" : `${file}${line === undefined ? "" : `:${line}`} `;
    const first = oneLine(message);
    lines.push(`${where}${suite === undefined ? "" : `${suite} › `}${test}${first === "" ? "" : `: ${first}`}`);
  }
  if (report.failed > MAX_LISTED_FAILURES) lines.push(`... and ${report.failed - MAX_LISTED_FAILURES} more`);
  return lines.join("\n");
}
