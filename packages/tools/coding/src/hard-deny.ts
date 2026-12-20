/**
 * Hard denies for this package's own tools, through one `tool.call` decide handler.
 *
 * The kernel's combination rule for `tool.call` is any-deny-wins, so these holds under
 * `approval` `auto`, under a host `allow` hook, and from a custom loop. Reasons name the root
 * and the tool, never file contents. Containment uses the kernel resolver through `containCodingPath`,
 * the function every tool calls at execution (plan 253 Task 4), so the hook and the tool see one path.
 * Protected paths (plan 242 Task 3) are matched after the containment check, on the path it returned: a protected read or write asks (an ask also
 * outranks an approval `allow`), and a `.git/` write is denied. Tools this package did not register are ignored. For
 * read-effect tools, `targets.roots` also carries each skill directory; mutating tools never do.
 * For `shell`, configured `commandRules` decide per simple command (plan 258 Task 7): `deny` denies,
 * `requireApproval` asks, and `allow` on every simple command removes the guard's ask.
 */
import { isAbsolute, relative, sep } from "node:path";
import type { ToolCallDecision, ToolCallHookPayload } from "@arnilo/prism";
import { containCodingPath } from "./paths.js";
import { compileProtectedPaths, type ProtectedPathMatch, type ProtectedPaths } from "./protected-paths.js";
import { type CommandRule, evaluateCommandRules } from "./security/command-rules.js";
import { CODING_TOOL_NAMES, type CodingTargetsFn } from "./targets.js";

/** Tools that change state; denied when `readOnly` is set. */
const MUTATING_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "delete", "move", "shell"]);

/** Read-effect tools: checked against the protected read list. */
const PROTECTED_READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "glob", "diagnostics"]);
/** Tools that write: checked against the protected write list (`.git/` there is a deny). */
const PROTECTED_WRITE_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "delete", "move"]);

export interface HardDenyOptions {
  readonly targets: CodingTargetsFn;
  readonly readOnly: boolean;
  readonly commandRules?: readonly CommandRule[];
  /**
   * The host filesystem guard (plan 233 Task 3), read per call: `true` when `shell` should ask
   * because no `tool-policy` package is loaded. Absent when the guard is off or the sandbox isolates the filesystem.
   */
  readonly shouldAsk?: () => boolean;
  /**
   * Protected paths (plan 242 Task 3), matched on the realpath relative to its root. Default: the
   * shipped lists (`compileProtectedPaths()`); a host adds entries through `protectedPaths`.
   */
  readonly protectedPaths?: ProtectedPaths;
  /**
   * How a path is checked against the roots (plan 242 Task 5). `"host"` (default) realpaths the
   * roots and each path on the host. `"sandbox"`, for a container backend whose root (`/workspace`)
   * exists only inside the container, contains each path lexically (the kernel resolver's
   * `links: "lexical"`): no host filesystem call. The in-sandbox operations still refuse any path outside their root.
   */
  readonly containment?: "host" | "sandbox";
  /**
   * Read-only roots for `read` and `grep` only, per session (plan 258 Task 2: the session's shell
   * spill directory). They are not in `coding.targets` roots, so `approval` keeps treating them as outside.
   */
  readonly sessionReadRoots?: (sessionId: string | undefined) => readonly string[];
}

/** Tools that may read a session's read-only roots (its shell spill directory). */
const SESSION_READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep"]);

/** The ask reason for a guarded `shell` call; the kernel's confirm adds the redacted arguments. */
export const UNGUARDED_SHELL_ASK = "shell has host filesystem access without a tool-policy package";

/** `delete` and `move` act on a link as the link; every other tool follows it. */
const NOFOLLOW_TOOLS: ReadonlySet<string> = new Set(["delete", "move"]);

/** What a containment check found: outside (`false`), or the path's `/`-separated form below each root that holds it. */
type Containment = false | { readonly relativePaths: readonly string[] };

const MAX_CACHED_ROOT_SETS = 64;

/** The `tool.call` decide handler. Returns `{ deny }`, `{ ask }` or `undefined`; never throws. */
export function createHardDenyHook(options: HardDenyOptions) {
  const protectedPaths = options.protectedPaths ?? compileProtectedPaths();
  const links = options.containment === "sandbox" ? "lexical" : "follow";
  // Nested roots each see the path, so the protected lists are matched below every root that holds
  // it. The roots' own resolved forms are computed once per roots list (keyed on the joined list:
  // targets build a new array for worktree and skill roots).
  const resolvedRoots = new Map<string, Promise<readonly string[]>>();
  const rootsOf = (roots: readonly string[]): Promise<readonly string[]> => {
    const key = roots.join("\0");
    let found = resolvedRoots.get(key);
    if (found === undefined) {
      if (resolvedRoots.size >= MAX_CACHED_ROOT_SETS) resolvedRoots.delete(resolvedRoots.keys().next().value as string);
      found = Promise.all(roots.map((root) => containCodingPath(root, [root], links))).then((results) =>
        results.flatMap((result) => (result.ok ? [result.root] : [])),
      );
      resolvedRoots.set(key, found);
    }
    return found;
  };
  const contained = async (name: string, path: string, roots: readonly string[]): Promise<Containment> => {
    const result = await containCodingPath(path, roots, links, NOFOLLOW_TOOLS.has(name) ? { final: "nofollow" } : {});
    if (!result.ok) return false;
    const relativePaths: string[] = [];
    for (const root of await rootsOf(roots)) {
      const rel = relative(root, result.path);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) relativePaths.push(rel.split(sep).join("/"));
    }
    return relativePaths.length === 0 ? { relativePaths: [result.relative.split(sep).join("/")] } : { relativePaths };
  };
  return async (payload: ToolCallHookPayload): Promise<ToolCallDecision | undefined> => {
    if (!CODING_TOOL_NAMES.has(payload.name)) return undefined;
    const targets = options.targets(payload.name, payload.args, { sessionId: payload.sessionId });
    if (!targets) return undefined;

    if (options.readOnly && MUTATING_TOOLS.has(payload.name)) {
      return { deny: `${payload.name} denied: @arnilo/prism-tools/coding is read-only` };
    }

    if (targets.paths.length > 0) {
      const sessionRoots = SESSION_READ_TOOLS.has(payload.name) ? (options.sessionReadRoots?.(payload.sessionId) ?? []) : [];
      const roots = sessionRoots.length === 0 ? targets.roots : [...targets.roots, ...sessionRoots];
      const list = PROTECTED_WRITE_TOOLS.has(payload.name)
        ? { name: "write", paths: protectedPaths.write }
        : PROTECTED_READ_TOOLS.has(payload.name)
          ? { name: "read", paths: protectedPaths.read }
          : undefined;
      let ask: ProtectedPathMatch | undefined;
      for (const path of targets.paths) {
        const containment = await contained(payload.name, path, roots);
        if (containment === false) {
          return { deny: `${payload.name} denied: path outside coding roots (${targets.roots.join(", ")}): ${path}` };
        }
        if (list === undefined) continue;
        // Nested roots each see the path; the strictest match across them counts.
        for (const relativePath of containment.relativePaths) {
          const match = list.paths.match(relativePath);
          if (match?.decision === "deny") {
            // `.git/` keeps plan 241's reason: repository config there can name programs git runs.
            const reason =
              match.pattern === ".git/" ? "path is inside a git directory" : `${list.name} of a protected path (${match.pattern})`;
            return { deny: `${payload.name} denied: ${reason}` };
          }
          if (match !== undefined) ask ??= match;
        }
      }
      // Reasons name the list and the pattern, never file content.
      if (ask !== undefined && list !== undefined) return { ask: `${list.name} of a protected path (${ask.pattern})` };
    }

    if (payload.name === "shell") {
      const command = typeof payload.args.command === "string" ? payload.args.command : "";
      const evaluation = evaluateCommandRules(command, options.commandRules);
      if (evaluation.action === "deny") {
        return { deny: `shell denied: ${evaluation.reason ?? "command matches a deny rule"}` };
      }
      // An ask outranks an approval `allow` in the `tool.call` combination, so this asks under `approval` `auto` too.
      if (evaluation.action === "requireApproval") return { ask: evaluation.reason ?? "command matches a requireApproval rule" };
      // `allow` (every simple command matched an allow rule) removes only the guard's own ask.
      // Out-of-root writes were denied above, so `shell` is the one call left to ask about.
      if (evaluation.action !== "allow" && options.shouldAsk?.() === true) return { ask: UNGUARDED_SHELL_ASK };
    }

    return undefined;
  };
}
