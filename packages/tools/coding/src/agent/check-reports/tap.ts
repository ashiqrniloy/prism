/**
 * TAP 13/14 from a check's stdout, parsed line by line.
 *
 * Counting rule: only leaves count. A test point that closes a subtest block is a summary of that
 * block and is not counted, unless it failed while everything inside passed (a hook failed): then it
 * is one failure of its own. A `not ok` marked `# TODO` is expected to fail and counts as skipped.
 */
import type { ParsedReport } from "./index.js";

type Failure = ParsedReport["failures"][number];

interface Point {
  readonly ok: boolean;
  /** `# SKIP` or `# TODO`. */
  readonly excused: boolean;
  readonly name: string;
  readonly indent: number;
}

/** The results seen at one indentation since its last enclosing point. */
interface Level {
  readonly indent: number;
  leaves: number;
  failed: number;
  /** Index in `failures` of the first failure recorded at or below this level. */
  first: number;
  /** A point written before its subtests (`ok 1 - suite {`, Vitest), settled at its `}`. */
  open?: Point;
}

type Tally = Pick<Level, "leaves" | "failed" | "first">;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Split `name # SKIP reason`; a `#` that starts no directive belongs to the name, and `\#` is an escaped one. */
function splitDirective(text: string): { name: string; excused: boolean } {
  let name = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (char === "\\" && (text[i + 1] === "#" || text[i + 1] === "\\")) {
      name += text[++i];
      continue;
    }
    if (char === "#" && (i === 0 || text[i - 1] === " ")) {
      const word = /^\s*(skip\b|todo\b|time=)/i.exec(text.slice(i + 1, i + 16))?.[1];
      if (word !== undefined) return { name: name.trim(), excused: word !== "time=" };
    }
    name += char;
  }
  return { name: name.trim(), excused: false };
}

function parsePoint(content: string, indent: number): (Point & { readonly opens: boolean }) | undefined {
  const match = /^(not ok|ok)(?=\s|$)/.exec(content);
  if (match === null) return undefined;
  let rest = content.slice(match[0].length).trim();
  rest = rest.replace(/^\d+(?=\s|$)/, "").trimStart();
  if (rest.startsWith("- ")) rest = rest.slice(2);
  const opens = rest.endsWith(" {");
  return { ...splitDirective(opens ? rest.slice(0, -2) : rest), ok: match[0] === "ok", indent, opens };
}

function scalar(value: string): string {
  if (value.startsWith('"')) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, value.endsWith('"') ? -1 : undefined);
    }
  }
  if (value.startsWith("'")) return value.slice(1, value.length > 1 && value.endsWith("'") ? -1 : undefined).replaceAll("''", "'");
  return value;
}

/** `file:line` or `file:line:column`, bare or as the end of a stack frame (`fn (file:1:2)`). */
function splitLocation(value: string): { file: string; line: number } | undefined {
  const text = value.endsWith(")") ? value.slice(value.lastIndexOf("(") + 1, -1) : value;
  const match = /:(\d{1,9})(?::\d{1,9})?$/.exec(text.slice(-24));
  if (match === null) return undefined;
  const file = text.slice(0, text.length - match[0].length);
  return file === "" ? undefined : { file, line: Number(match[1]) };
}

/** The few keys runners put a failure in, one map level deep. Not a YAML parser: anything else is skipped. */
function parseDiagnostic(lines: readonly string[], base: number): Partial<Failure> {
  const values = new Map<string, string>();
  let parent = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const indent = indentOf(line);
    const match = /^([A-Za-z_]\w*):(?: (.*))?$/.exec(line.trim());
    if (match === null) continue;
    if (indent === base) parent = "";
    else if (parent === "") continue;
    const key = `${parent}${match[1]}`;
    const value = (match[2] ?? "").trim();
    if (/^[|>][-+\d]{0,2}$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && ((lines[i + 1] as string).trim() === "" || indentOf(lines[i + 1] as string) > indent)) {
        block.push(lines[++i] as string);
      }
      const margin = indentOf(block.find((item) => item.trim() !== "") ?? "");
      values.set(key, block.map((item) => item.slice(Math.min(margin, indentOf(item)))).join("\n"));
    } else if (value !== "") {
      values.set(key, scalar(value));
    } else if (indent === base) {
      parent = `${match[1]}.`;
    }
  }
  const at = values.get("location") ?? values.get("at");
  const line = values.get("line") ?? values.get("at.line");
  const file = values.get("file") ?? values.get("at.file");
  const place = (at === undefined ? undefined : splitLocation(at)) ?? {
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined && /^\d{1,9}$/.test(line) ? { line: Number(line) } : {}),
  };
  const message = values.get("message") ?? values.get("error") ?? values.get("error.message");
  return { ...place, ...(message !== undefined ? { message } : {}) };
}

/** The last line of the YAML block opened at `start` with this indentation. */
function blockEnd(lines: readonly string[], start: number, indent: number): number {
  let i = start;
  while (i + 1 < lines.length) {
    const next = lines[i + 1] as string;
    // A block never closed ends at the first line that leaves its indentation.
    if (next.trim() !== "" && indentOf(next) < indent) break;
    i++;
    if (next.trim() === "..." && indentOf(next) === indent) break;
  }
  return i;
}

function addDiagnostic(failure: Failure, block: readonly string[], indent: number): void {
  const { message, ...place } = parseDiagnostic(block, indent);
  // Vitest writes one block per error; the first gives the place.
  if (message !== undefined) failure.message = failure.message === "" ? message : `${failure.message}\n${message}`;
  if (failure.file === undefined) Object.assign(failure, place);
}

function addSuite(failures: readonly Failure[], name: string): void {
  for (const failure of failures) {
    // Enclosing names stop at a bound, so deep nesting cannot make this quadratic.
    if (failure.suite === undefined) failure.suite = name;
    else if (failure.suite.length < 1024) failure.suite = `${name.slice(0, 1024)} > ${failure.suite}`;
  }
}

/** Undefined when the text holds no TAP at all. Keeps the first `maxFailures` failures and counts the rest. */
export function parseTap(text: string, maxFailures: number): ParsedReport | undefined {
  const report: ParsedReport = { passed: 0, failed: 0, skipped: 0, failures: [] };
  const { failures } = report;
  const levels: Level[] = [];
  let seen = false;
  /** The point a YAML block would describe, with its failure when it is one that is kept. */
  let last: { readonly indent: number; readonly failure?: Failure } | undefined;

  const fail = (test: string): Failure | undefined => {
    report.failed += 1;
    if (failures.length >= maxFailures) return undefined;
    const failure: Failure = { test, message: "" };
    failures.push(failure);
    return failure;
  };

  const settle = (level: Level, point: Point, inside: Tally): Failure | undefined => {
    level.leaves += inside.leaves;
    level.failed += inside.failed;
    if (inside.leaves > 0) {
      addSuite(failures.slice(inside.first), point.name);
      if (point.ok || point.excused || inside.failed > 0) return undefined;
    }
    level.leaves += 1;
    if (point.excused) report.skipped += 1;
    else if (point.ok) report.passed += 1;
    else {
      level.failed += 1;
      return fail(point.name);
    }
    return undefined;
  };

  /** Leave every level deeper than `indent`, returning what they held for the point that encloses them. */
  const leave = (indent: number): Tally => {
    let inside: Tally = { leaves: 0, failed: 0, first: failures.length };
    for (let level = levels.at(-1); level !== undefined && level.indent > indent; level = levels.at(-1)) {
      if (level.open !== undefined) {
        settle(level, level.open, inside);
        inside = { leaves: 0, failed: 0, first: level.first };
      }
      inside = {
        leaves: inside.leaves + level.leaves,
        failed: inside.failed + level.failed,
        first: Math.min(inside.first, level.first),
      };
      levels.pop();
    }
    return inside;
  };

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const content = line.trim();
    if (content === "") continue;
    const indent = indentOf(line);

    if (content === "---" && last !== undefined && indent > last.indent) {
      const start = i + 1;
      i = blockEnd(lines, i, indent);
      if (last.failure !== undefined) addDiagnostic(last.failure, lines.slice(start, i + 1), indent);
      continue;
    }

    const point = parsePoint(content, indent);
    if (point !== undefined) {
      seen = true;
      let inside = leave(indent);
      let level = levels.at(-1);
      if (level === undefined || level.indent !== indent) {
        level = { indent, leaves: 0, failed: 0, first: inside.first };
        levels.push(level);
      }
      if (level.open !== undefined) {
        settle(level, level.open, inside);
        level.open = undefined;
        inside = { leaves: 0, failed: 0, first: failures.length };
      }
      if (point.opens) {
        level.leaves += inside.leaves;
        level.failed += inside.failed;
        level.open = point;
        last = undefined;
      } else {
        const failure = settle(level, point, inside);
        last = failure === undefined ? { indent } : { indent, failure };
      }
    } else if (content === "}") {
      const level = levels.find((item) => item.indent === indent);
      if (level?.open !== undefined) {
        settle(level, level.open, leave(indent));
        level.open = undefined;
      }
    } else if (/^bail out!/i.test(content)) {
      seen = true;
      const failure = fail("Bail out!");
      if (failure !== undefined) failure.message = content.slice("Bail out!".length).trim();
      break;
    } else if (/^(?:TAP version \d+|1\.\.\d+)(?=\s|$)/.test(content)) {
      seen = true;
    }
  }
  leave(-1);
  return seen ? report : undefined;
}
