/**
 * Protected paths inside the coding roots (plan 242 Task 3): files a call may reach only after the
 * host is asked (`.env`, CI workflows, `package.json`, …), or never (`.git/` writes).
 *
 * The shipped read and write lists are data; a host adds entries through `protectedPaths` and can
 * not remove a default. The hard-deny hook matches the lists on the realpath its containment check
 * computed, relative to the root that holds it; `grep` and `glob` skip read-protected files when
 * they walk a directory.
 *
 * Pattern forms, each relative to the containing root and matched case-insensitively:
 * - a name with no `/` (at most one `*`): the path's basename, at any depth (`.env`, `*.pem`);
 * - a pattern ending in `/`: that directory wherever its segments appear, and everything under it
 *   (`.git/` covers `sub/.git/config` and a worktree's `.git` file);
 * - any other pattern with a `/`: one exact root-relative path.
 *
 * No glob engine: a decision is one pass over the path's segments and the compiled lists.
 */

/** What a matching entry does: `ask` the host (default) or `deny`. */
export type ProtectedPathDecision = "ask" | "deny";

/** A pattern string (decision `ask`) or a pattern with its decision. */
export type ProtectedPathEntry = string | { readonly pattern: string; readonly decision?: ProtectedPathDecision };

/** Host entries added to the shipped defaults. */
export interface ProtectedPathsConfig {
  readonly read?: readonly ProtectedPathEntry[];
  readonly write?: readonly ProtectedPathEntry[];
}

/** Files a read asks about. */
export const DEFAULT_PROTECTED_READ: readonly ProtectedPathEntry[] = Object.freeze([
  ".env",
  ".env.*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "*.pem",
  "*.key",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  ".aws/",
  ".ssh/",
  ".docker/config.json",
  ".kube/config",
]);

/** Files a write asks about (every read default too); `.git/` is denied. */
export const DEFAULT_PROTECTED_WRITE: readonly ProtectedPathEntry[] = Object.freeze([
  ...DEFAULT_PROTECTED_READ,
  ".github/workflows/",
  ".gitlab-ci.yml",
  ".circleci/",
  ".husky/",
  ".prism/",
  ".claude/",
  "package.json",
  ".gitattributes",
  ".gitmodules",
  Object.freeze({ pattern: ".git/", decision: "deny" as const }),
]);

/** Basenames a `.env.*` entry never matches: committed templates, not secrets. */
const ENV_TEMPLATE_NAMES: ReadonlySet<string> = new Set([".env.example", ".env.sample", ".env.template"]);

export const MAX_PROTECTED_PATH_ENTRIES = 128;
export const MAX_PROTECTED_PATTERN_LENGTH = 256;

interface CompiledEntry {
  readonly pattern: string;
  readonly decision: ProtectedPathDecision;
}

interface CompiledWildcard extends CompiledEntry {
  readonly prefix: string;
  readonly suffix: string;
}

interface CompiledDirectory extends CompiledEntry {
  readonly segments: readonly string[];
}

/** One list, compiled at setup. */
export interface ProtectedPathList {
  /** The strictest matching entry for a root-relative path (`/`-separated), or `undefined`. */
  match(relativePath: string): ProtectedPathMatch | undefined;
}

export interface ProtectedPathMatch {
  readonly pattern: string;
  readonly decision: ProtectedPathDecision;
}

/** Both lists, compiled. */
export interface ProtectedPaths {
  readonly read: ProtectedPathList;
  readonly write: ProtectedPathList;
}

function stricter(a: ProtectedPathMatch | undefined, b: CompiledEntry): ProtectedPathMatch {
  if (a === undefined || (a.decision === "ask" && b.decision === "deny")) return { pattern: b.pattern, decision: b.decision };
  return a;
}

function invalid(label: string, index: number, reason: string): Error {
  return new Error(`prism-tools-coding: protectedPaths.${label}[${index}] ${reason}`);
}

function compileList(label: string, entries: readonly ProtectedPathEntry[], firstHostIndex: number): ProtectedPathList {
  if (entries.length - firstHostIndex > MAX_PROTECTED_PATH_ENTRIES) {
    throw new Error(`prism-tools-coding: protectedPaths.${label} has more than ${MAX_PROTECTED_PATH_ENTRIES} entries`);
  }
  const names = new Map<string, CompiledEntry>();
  const wildcards: CompiledWildcard[] = [];
  const directories: CompiledDirectory[] = [];
  const exact = new Map<string, CompiledEntry>();
  const keepStricter = (map: Map<string, CompiledEntry>, key: string, entry: CompiledEntry) => {
    const prior = map.get(key);
    if (prior === undefined || (prior.decision === "ask" && entry.decision === "deny")) map.set(key, entry);
  };
  entries.forEach((raw, position) => {
    // Errors name the host's own index; defaults are known-good.
    const index = position - firstHostIndex;
    const pattern = typeof raw === "string" ? raw : raw?.pattern;
    const decision = typeof raw === "string" ? "ask" : (raw?.decision ?? "ask");
    if (typeof pattern !== "string" || pattern.length === 0) throw invalid(label, index, "needs a non-empty pattern");
    if (decision !== "ask" && decision !== "deny") throw invalid(label, index, `has an unknown decision: ${String(decision)}`);
    if (pattern.length > MAX_PROTECTED_PATTERN_LENGTH) {
      throw invalid(label, index, `is longer than ${MAX_PROTECTED_PATTERN_LENGTH} characters`);
    }
    if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern) || pattern.startsWith("~")) {
      throw invalid(label, index, "must be relative to the root, not absolute");
    }
    if (pattern.includes("\\")) throw invalid(label, index, "must use / separators");
    const isDirectory = pattern.endsWith("/");
    const body = isDirectory ? pattern.slice(0, -1) : pattern;
    const segments = body.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw invalid(label, index, "has an empty, . or .. segment");
    }
    const stars = pattern.split("*").length - 1;
    if (stars > 1) throw invalid(label, index, "has more than one *");
    if (stars === 1 && (isDirectory || segments.length > 1)) throw invalid(label, index, "may use * only in a bare file name");
    const entry: CompiledEntry = { pattern, decision };
    const lower = body.toLowerCase();
    if (isDirectory) {
      directories.push({ ...entry, segments: lower.split("/") });
    } else if (segments.length > 1) {
      keepStricter(exact, lower, entry);
    } else if (stars === 1) {
      const star = lower.indexOf("*");
      wildcards.push({ ...entry, prefix: lower.slice(0, star), suffix: lower.slice(star + 1) });
    } else {
      keepStricter(names, lower, entry);
    }
  });
  return {
    match(relativePath) {
      const lower = relativePath.toLowerCase();
      if (lower === "" || lower === ".") return undefined;
      const segments = lower.split("/");
      const base = segments[segments.length - 1] ?? "";
      let found: ProtectedPathMatch | undefined;
      const named = names.get(base);
      if (named !== undefined) found = stricter(found, named);
      for (const wildcard of wildcards) {
        if (
          base.length >= wildcard.prefix.length + wildcard.suffix.length &&
          base.startsWith(wildcard.prefix) &&
          base.endsWith(wildcard.suffix) &&
          !(wildcard.prefix === ".env." && wildcard.suffix === "" && ENV_TEMPLATE_NAMES.has(base))
        ) {
          found = stricter(found, wildcard);
        }
      }
      for (const directory of directories) {
        if (containsRun(segments, directory.segments)) found = stricter(found, directory);
      }
      const exactEntry = exact.get(lower);
      if (exactEntry !== undefined) found = stricter(found, exactEntry);
      return found;
    },
  };
}

function containsRun(segments: readonly string[], run: readonly string[]): boolean {
  outer: for (let start = 0; start + run.length <= segments.length; start++) {
    for (let offset = 0; offset < run.length; offset++) {
      if (segments[start + offset] !== run[offset]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Compile the shipped defaults plus the host's entries. An invalid entry, or more than
 * {@link MAX_PROTECTED_PATH_ENTRIES} host entries in one list, throws a naming error.
 */
export function compileProtectedPaths(config?: ProtectedPathsConfig): ProtectedPaths {
  const hostRead = config?.read ?? [];
  const hostWrite = config?.write ?? [];
  return {
    read: compileList("read", [...DEFAULT_PROTECTED_READ, ...hostRead], DEFAULT_PROTECTED_READ.length),
    write: compileList("write", [...DEFAULT_PROTECTED_WRITE, ...hostWrite], DEFAULT_PROTECTED_WRITE.length),
  };
}
