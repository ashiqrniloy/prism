import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createContainedPathResolver } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { HostBuilderError } from "./errors.js";
import { loadHostBuilderIndex, type RetiredNamesIndex } from "./indexes.js";

/** Upper bounds for one scan: files read and hits returned. */
export const MAX_SCAN_FILES = 10_000;
export const MAX_SCAN_HITS = 1_000;

export type RetiredHitKind = "package" | "subpath" | "export" | "error";

export interface RetiredHit {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly kind: RetiredHitKind;
  readonly useInstead?: string;
}

export interface ScanRetiredOptions {
  /** The project root. Every scanned path must resolve inside its real path. */
  readonly root: string;
  /** Project-relative files or directories to scan. Defaults to the whole root. */
  readonly paths?: readonly string[];
  /** The loaded `retired-names` index. Defaults to the shipped index. */
  readonly index?: RetiredNamesIndex;
  /** Override the file and hit bounds (tests). */
  readonly maxFiles?: number;
  readonly maxHits?: number;
}

export interface ScanRetiredResult {
  readonly hits: readonly RetiredHit[];
  /** Files read. */
  readonly files: number;
  /** True when the file or hit bound stopped the scan early. */
  readonly truncated: boolean;
  readonly note?: string;
}

const SCAN_EXT = /\.(?:ts|tsx|js|mjs|json)$/;
// A complete import/export-with-from clause; the specifier is captured for package, subpath and named-import checks.
const IMPORT_PATTERN = "\\b(?:import|export)\\s+(?:type\\s+)?(?:[A-Za-z0-9_$*{},\\s]+?\\s+from\\s+)?[\"'](?<importSpec>[^\"'\\n]+)[\"']";

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byLength = (a: string, b: string) => b.length - a.length || a.localeCompare(b);

interface Matcher {
  readonly regex: RegExp;
  readonly packages: readonly string[];
  readonly packageSet: ReadonlySet<string>;
  readonly subpathSet: ReadonlySet<string>;
  readonly exportSet: ReadonlySet<string>;
  readonly errorSet: ReadonlySet<string>;
  readonly successors: ReadonlyMap<string, string>;
  readonly table: ReadonlyMap<string, string>;
}

function createMatcher(index: RetiredNamesIndex): Matcher {
  const packages = [...new Set(index.packages)].sort(byLength);
  const subpaths = [...new Set(index.subpaths)].sort(byLength);
  const errorCodes = [...new Set(index.errorCodes)].sort(byLength);
  const pieces = [IMPORT_PATTERN];
  if (subpaths.length > 0) {
    pieces.push(`(?:${subpaths.map(escapeRegex).join("|")})(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`);
  }
  if (packages.length > 0) pieces.push(`(?:${packages.map(escapeRegex).join("|")})(?![A-Za-z0-9_-])`);
  if (errorCodes.length > 0) pieces.push(`\\b(?:${errorCodes.map(escapeRegex).join("|")})(?![A-Za-z0-9_])`);
  return {
    regex: new RegExp(pieces.join("|"), "g"),
    packages,
    packageSet: new Set(packages),
    subpathSet: new Set(subpaths),
    exportSet: new Set(index.exports.map((entry) => entry.name)),
    errorSet: new Set(errorCodes),
    successors: new Map(Object.entries(index.successors)),
    table: new Map(index.table.map((row) => [row.retired, row.useInstead])),
  };
}

function skippedPath(rel: string): boolean {
  const segments = rel.split("/");
  if (segments.some((segment) => segment === "node_modules" || segment === "dist" || segment === ".git")) return true;
  for (let index = 0; index < segments.length - 1; index++) {
    if (segments[index] === ".prism" && segments[index + 1] === "packages") return true;
  }
  return false;
}

function posixRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor++) if (text.charCodeAt(cursor) === 10) line++;
  return line;
}

/**
 * Read-only scan of a host project for retired Prism names. One combined matcher runs over each file's text;
 * every path is resolved through plan 253's contained-path resolver. Bounded to 10,000 files and 1,000 hits.
 */
export async function scanRetired(options: ScanRetiredOptions): Promise<ScanRetiredResult> {
  const index = options.index ?? (await loadHostBuilderIndex("retired-names"));
  const matcher = createMatcher(index);
  const maxFiles = options.maxFiles ?? MAX_SCAN_FILES;
  const maxHits = options.maxHits ?? MAX_SCAN_HITS;
  const resolver = createContainedPathResolver({ roots: [options.root], links: "follow" });
  const rootResult = await resolver.resolve(".", { mustExist: true });
  if (!rootResult.ok) {
    throw new HostBuilderError(
      "ERR_PRISM_HOST_BUILDER_ENTRY",
      `scan root ${options.root} cannot be resolved inside the project root (${rootResult.reason}).`,
    );
  }
  const root = rootResult.path;
  const inputs = options.paths !== undefined && options.paths.length > 0 ? options.paths : ["."];
  const targets: string[] = [];
  for (const input of inputs) {
    const resolved = await resolver.resolve(input, { base: root, mustExist: true });
    if (!resolved.ok) {
      const why =
        resolved.reason === "outside_roots"
          ? `resolves outside the project root ${root}`
          : resolved.reason === "not_found"
            ? `does not exist under ${root}`
            : `cannot be resolved inside the project root ${root} (${resolved.reason})`;
      throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `scan path "${input}" ${why}.`);
    }
    targets.push(resolved.path);
  }

  const hits: RetiredHit[] = [];
  const seenHits = new Set<string>();
  const seenFiles = new Set<string>();
  const fileLimit = { reached: false };
  const hitLimit = { reached: false };
  let candidateFiles = 0;
  let filesScanned = 0;

  const useInsteadFor = (kind: RetiredHitKind, name: string): string | undefined =>
    kind === "package" ? (matcher.successors.get(name) ?? matcher.table.get(name)) : matcher.table.get(name);

  const addHit = (file: string, line: number, name: string, kind: RetiredHitKind): void => {
    const key = `${file}:${line}:${kind}:${name}`;
    if (seenHits.has(key)) return;
    if (hits.length >= maxHits) {
      hitLimit.reached = true;
      return;
    }
    seenHits.add(key);
    const useInstead = useInsteadFor(kind, name);
    hits.push({ file, line, name, kind, ...(useInstead === undefined ? {} : { useInstead }) });
  };

  const scanText = (file: string, text: string): void => {
    matcher.regex.lastIndex = 0;
    for (let match = matcher.regex.exec(text); match !== null; match = matcher.regex.exec(text)) {
      if (hitLimit.reached) return;
      const spec = match.groups?.importSpec;
      if (spec !== undefined) {
        const specOffset = match.index + Math.max(0, match[0].lastIndexOf(spec));
        const specLine = lineAt(text, specOffset);
        for (const pkg of matcher.packages) {
          if (spec === pkg || spec.startsWith(`${pkg}/`)) {
            addHit(file, specLine, pkg, "package");
            break;
          }
        }
        if (matcher.subpathSet.has(spec)) addHit(file, specLine, spec, "subpath");
        if (spec.startsWith("@arnilo/")) {
          const open = match[0].indexOf("{");
          const close = open < 0 ? -1 : match[0].indexOf("}", open + 1);
          if (close > open) {
            const clause = match[0].slice(open + 1, close);
            let partOffset = open + 1;
            for (const rawPart of clause.split(",")) {
              const trimmed = rawPart.trim();
              if (trimmed !== "") {
                const name = trimmed
                  .replace(/^type\s+/, "")
                  .split(/\s+as\s+/)[0]
                  ?.trim();
                if (name !== undefined && name !== "" && matcher.exportSet.has(name)) {
                  const within = rawPart.indexOf(name);
                  const offset = match.index + partOffset + Math.max(0, within);
                  addHit(file, lineAt(text, offset), name, "export");
                }
              }
              partOffset += rawPart.length + 1;
            }
          }
        }
        continue;
      }
      const token = match[0];
      if (matcher.errorSet.has(token)) addHit(file, lineAt(text, match.index), token, "error");
      else if (matcher.subpathSet.has(token)) addHit(file, lineAt(text, match.index), token, "subpath");
      else if (matcher.packageSet.has(token)) addHit(file, lineAt(text, match.index), token, "package");
    }
  };

  const scanFile = async (full: string, file: string): Promise<void> => {
    if (hitLimit.reached) return;
    if (seenFiles.has(full)) return;
    seenFiles.add(full);
    filesScanned++;
    let text: string;
    try {
      text = await readFile(full, "utf8");
    } catch (error) {
      ignore("a scan file that cannot be read is skipped")(error);
      return;
    }
    if (text.includes("\u0000")) return;
    scanText(file, text);
  };

  const walk = async (dir: string): Promise<void> => {
    if (fileLimit.reached || hitLimit.reached) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      ignore("a scan directory that cannot be read is skipped")(error);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (fileLimit.reached || hitLimit.reached) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const rel = posixRelative(root, full);
      if (entry.isDirectory()) {
        if (!skippedPath(rel)) await walk(full);
      } else if (entry.isFile()) {
        if (!SCAN_EXT.test(entry.name) || skippedPath(rel)) continue;
        if (!seenFiles.has(full)) {
          if (candidateFiles >= maxFiles) {
            fileLimit.reached = true;
            return;
          }
          candidateFiles++;
        }
        await scanFile(full, rel);
      }
    }
  };

  for (const target of targets) {
    if (fileLimit.reached || hitLimit.reached) break;
    let info: Stats;
    try {
      info = await stat(target);
    } catch (error) {
      ignore("a resolved scan target that disappeared is skipped")(error);
      continue;
    }
    const rel = posixRelative(root, target);
    if (info.isDirectory()) {
      if (!skippedPath(rel)) await walk(target);
    } else if (info.isFile() && SCAN_EXT.test(target) && !skippedPath(rel)) {
      if (!seenFiles.has(target)) {
        if (candidateFiles >= maxFiles) {
          fileLimit.reached = true;
          break;
        }
        candidateFiles++;
      }
      await scanFile(target, rel);
    }
  }

  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  const note = hitLimit.reached ? `hit limit ${maxHits} reached` : fileLimit.reached ? `file limit ${maxFiles} reached` : undefined;
  return {
    hits,
    files: filesScanned,
    truncated: hitLimit.reached || fileLimit.reached,
    ...(note === undefined ? {} : { note }),
  };
}
