import { posix } from "node:path";

/**
 * Worktree-relative paths a patch touches, read from its headers the way
 * `git apply` (default `-p1`) reads them. `rejected` counts header paths that
 * are absolute, climb out of the worktree, or cannot be stripped: a caller
 * restoring after a failed apply must not touch them and must report that.
 */
export interface PatchPaths {
  readonly paths: readonly string[];
  readonly rejected: number;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Reads one git C-quoted path starting at `text[0] === '"'`; returns it and the rest after the closing quote. */
function readQuoted(text: string): { value: string; rest: string } | undefined {
  const bytes: number[] = [];
  let i = 1;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      return { value: Buffer.from(bytes).toString("utf8"), rest: text.slice(i + 1) };
    }
    if (ch === "\\") {
      const next = text[i + 1] ?? "";
      const octal = /^[0-7]{3}/.exec(text.slice(i + 1));
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8));
        i += 4;
        continue;
      }
      const code = C_ESCAPES[next];
      if (code === undefined) return undefined;
      bytes.push(code);
      i += 2;
      continue;
    }
    bytes.push(...Buffer.from(ch, "utf8"));
    i += 1;
  }
  return undefined;
}

function headerPath(text: string): string | undefined {
  if (text.startsWith('"')) return readQuoted(text)?.value;
  // Traditional diffs append a tab and a timestamp.
  const tab = text.indexOf("\t");
  return tab >= 0 ? text.slice(0, tab) : text;
}

/** `diff --git a/P b/P`: only the unambiguous forms (quoted, or both halves equal). */
function diffGitPath(text: string): string | undefined {
  if (text.startsWith('"')) {
    const first = readQuoted(text);
    return first ? stripComponent(first.value) : undefined;
  }
  if ((text.length - 1) % 2 !== 0) return undefined;
  const half = (text.length - 1) / 2;
  const first = text.slice(0, half);
  const second = text.slice(half + 1);
  if (text[half] !== " " || first.slice(2) !== second.slice(2)) return undefined;
  return stripComponent(first);
}

function stripComponent(path: string): string | undefined {
  const slash = path.indexOf("/");
  return slash < 0 ? undefined : path.slice(slash + 1);
}

function contained(path: string): string | undefined {
  if (path.length === 0 || path.includes("\0") || path.startsWith("/")) return undefined;
  const normal = posix.normalize(path);
  if (normal === "." || normal === ".." || normal.startsWith("../") || normal.startsWith("/")) return undefined;
  return normal;
}

interface HunkLeft {
  old: number;
  new: number;
}

/**
 * Consume one hunk-body line. A removed line `-- x` reads as `--- x`, so headers are never parsed
 * inside a body. Returns false when the hunk ended short and the line must be read as a header.
 */
function consumeHunkLine(line: string, left: HunkLeft): boolean {
  const mark = line[0];
  if (mark === " " || line === "") {
    left.old -= 1;
    left.new -= 1;
    return true;
  }
  if (mark === "-") {
    left.old -= 1;
    return true;
  }
  if (mark === "+") {
    left.new -= 1;
    return true;
  }
  if (mark === "\\") return true;
  left.old = 0;
  left.new = 0;
  return false;
}

const COPY_RENAME_PREFIXES = ["rename from ", "rename to ", "copy from ", "copy to "];

/**
 * The path a header line names. `undefined`: not a path header (or `/dev/null`, or an ambiguous
 * `diff --git` line). `{ path: undefined }`: a path header whose path cannot be read (rejected).
 */
function headerLinePath(line: string): { path: string | undefined } | undefined {
  if (line.startsWith("diff --git ")) {
    const path = diffGitPath(line.slice("diff --git ".length));
    return path === undefined ? undefined : { path };
  }
  if (line.startsWith("--- ") || line.startsWith("+++ ")) {
    const raw = headerPath(line.slice(4));
    if (raw === "/dev/null") return undefined;
    return { path: raw === undefined ? undefined : stripComponent(raw) };
  }
  const prefix = COPY_RENAME_PREFIXES.find((candidate) => line.startsWith(candidate));
  return prefix === undefined ? undefined : { path: headerPath(line.slice(prefix.length)) };
}

export function patchPaths(patch: string): PatchPaths {
  const paths = new Set<string>();
  let rejected = 0;
  const left: HunkLeft = { old: 0, new: 0 };
  for (const line of patch.split("\n")) {
    if ((left.old > 0 || left.new > 0) && consumeHunkLine(line, left)) continue;
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      left.old = hunk[1] === undefined ? 1 : Number(hunk[1]);
      left.new = hunk[2] === undefined ? 1 : Number(hunk[2]);
      continue;
    }
    const header = headerLinePath(line);
    if (header === undefined) continue;
    const safe = header.path === undefined ? undefined : contained(header.path);
    if (safe === undefined) rejected += 1;
    else paths.add(safe);
  }
  return { paths: [...paths], rejected };
}
