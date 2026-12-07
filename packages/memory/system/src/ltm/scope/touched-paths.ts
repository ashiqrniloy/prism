/**
 * Touched-path tracker (plan 188.2 Task 4).
 *
 * A session remembers which files its file tools read or wrote so a `path`-scoped note can earn its
 * prior only where it applies. Paths are stored workspace-relative and newest first, capped at 256.
 * The set lives in session state and is written once per turn, only when it changed.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_TOUCHED_PATHS = 256;

/** First-party file tools whose `path` argument names a project file, for a tool that declares no kind. */
const FILE_TOOLS = new Set(["read", "edit", "write"]);
/** Declared tool kinds (`ToolKind`) whose `path` argument names a project file. */
const FILE_KINDS = new Set(["read", "edit", "delete", "move"]);

/**
 * Whether a tool's `path` argument names a project file (plan 220.1 Task 8): its declared kind is a file kind, or it
 * declares none and has a first-party file tool's name. Memory's own tools read and write notes, never files.
 */
export function touchedFileTool(name: string, kind: string | undefined): boolean {
  if (name.startsWith("memory.")) return false;
  return kind === undefined ? FILE_TOOLS.has(name) : FILE_KINDS.has(kind);
}

export interface TouchedPathState {
  get(): unknown;
  set(value: { readonly paths: readonly string[] }): Promise<void>;
}

export interface TouchedPathTracker {
  /** Newest first, workspace-relative with `/` separators. */
  paths(): readonly string[];
  /** Records a tool call; returns true when the set changed and needs a flush. */
  record(call: { readonly name: string; readonly arguments: Record<string, unknown> }): boolean;
  dirty(): boolean;
  /** Persists the set once; a no-op when nothing changed. */
  flush(): Promise<void>;
}

/** `path` relative to `root` with `/` separators, or `undefined` when it lies outside `root`. */
export function projectRelativePath(root: string, path: string): string | undefined {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const relativePath = relative(root, absolute).split(sep).join("/");
  if (relativePath.length === 0 || relativePath === ".." || relativePath.startsWith("../") || isAbsolute(relativePath)) return undefined;
  return relativePath;
}

export function createTouchedPathTracker(options: {
  readonly root: string;
  readonly store?: TouchedPathState;
  readonly max?: number;
  /** Which tools touch files; default: the first-party names `read`, `edit` and `write`. */
  readonly isFileTool?: (name: string) => boolean;
}): TouchedPathTracker {
  const isFileTool = options.isFileTool ?? ((name: string) => FILE_TOOLS.has(name));
  const root = resolve(options.root);
  const max = options.max ?? MAX_TOUCHED_PATHS;
  let loaded = false;
  let changed = false;
  let paths: string[] = [];

  function load(): void {
    if (loaded) return;
    loaded = true;
    const stored = options.store?.get();
    if (stored !== null && typeof stored === "object" && Array.isArray((stored as { paths?: unknown }).paths)) {
      paths = (stored as { paths: unknown[] }).paths.filter((path): path is string => typeof path === "string").slice(0, max);
    }
  }

  return {
    paths() {
      load();
      return paths;
    },
    record(call) {
      if (!isFileTool(call.name)) return false;
      const value = call.arguments.path;
      if (typeof value !== "string" || value.length === 0) return false;
      const path = projectRelativePath(root, value);
      if (path === undefined) return false;
      load();
      const previous = paths.indexOf(path);
      if (previous === 0) return false;
      if (previous > 0) paths.splice(previous, 1);
      paths.unshift(path);
      if (paths.length > max) paths.length = max;
      changed = true;
      return true;
    },
    dirty() {
      return changed;
    },
    async flush() {
      if (!changed || options.store === undefined) return;
      changed = false;
      await options.store.set({ paths: [...paths] });
    },
  };
}
