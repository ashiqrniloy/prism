/**
 * Hard denies for this package's own tools, through one `tool.call` decide handler.
 *
 * The kernel's combination rule for `tool.call` is any-deny-wins, so these holds under
 * `approval` `auto`, under a host `allow` hook, and from a custom loop. Reasons name the root
 * and the tool, never file contents. Protected paths (plan 242 Task 3) are matched after the
 * containment check, on the realpath it computed: a protected read or write asks (an ask also
 * outranks an approval `allow`), and a `.git/` write is denied. Tools this package did not register are ignored. For
 * read-effect tools, `targets.roots` also carries each skill directory; mutating tools never do.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { ToolCallDecision, ToolCallHookPayload } from "@arnilo/prism";
import { compileProtectedPaths, type ProtectedPathMatch, type ProtectedPaths } from "./protected-paths.js";
import { type CommandRule, evaluateCommandRules } from "./security/command-rules.js";
import { realpathNearest } from "./security/path-containment.js";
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
   * The unsandboxed default gate (plan 233 Task 3), read per call: `true` when `shell` should ask
   * because no `tool-policy` package is loaded. Absent when the guard is off or a sandbox runs the shell.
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
   * exists only inside the container, resolves each path with `posix.resolve` and compares strings:
   * no host filesystem call. The in-sandbox operations still refuse any path outside their root.
   */
  readonly containment?: "host" | "sandbox";
}

/** The ask reason for a guarded `shell` call; the kernel's confirm adds the redacted arguments. */
export const UNGUARDED_SHELL_ASK = "shell runs on the host without a sandbox or a tool-policy package";

function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** What a containment check found: outside (`false`), or the realpath's `/`-separated path below each root that holds it. */
type Containment = false | { readonly relativePaths: readonly string[] };

/**
 * A containment check that realpaths the roots once and then costs one `realpath` per path
 * argument, with no directory walk. Fails closed when a root or the target cannot be resolved.
 */
function createContainmentChecker(roots: readonly string[]): (target: string) => Promise<Containment> {
  let realRoots: Promise<readonly string[]> | undefined;
  const loadRoots = () => {
    realRoots ??= Promise.all(
      roots.map(async (root) => {
        try {
          return await realpath(resolve(root));
        } catch {
          return undefined;
        }
      }),
    ).then((resolved) => resolved.filter((root): root is string => root !== undefined));
    return realRoots;
  };
  return async (target: string) => {
    const resolved = await loadRoots();
    if (resolved.length === 0) return false;
    const to = await realpathNearest(target);
    if (to === undefined) return false;
    const relativePaths: string[] = [];
    for (const root of resolved) {
      if (isPathInside(root, to)) relativePaths.push(relative(root, to).split(sep).join("/"));
    }
    return relativePaths.length === 0 ? false : { relativePaths };
  };
}

/**
 * The container check: string work only. A path is inside a root when it equals it or starts with
 * the root plus `/`; symlinks are the sandbox's own business, so nothing on the host is read.
 */
function createLexicalChecker(roots: readonly string[]): (target: string) => Promise<Containment> {
  const resolvedRoots = roots.map((root) => posix.resolve("/", root));
  return async (target: string) => {
    const relativePaths: string[] = [];
    for (const root of resolvedRoots) {
      const path = posix.resolve(root, target);
      if (path === root) relativePaths.push("");
      else if (path.startsWith(root === "/" ? "/" : `${root}/`)) relativePaths.push(posix.relative(root, path));
    }
    return relativePaths.length === 0 ? false : { relativePaths };
  };
}

/** The `tool.call` decide handler. Returns `{ deny }` or `undefined`; never throws. */
export function createHardDenyHook(options: HardDenyOptions) {
  const protectedPaths = options.protectedPaths ?? compileProtectedPaths();
  // Targets hand back the same frozen roots array while worktree and skill roots are unchanged, so
  // the roots are realpathed once per array instead of once per decision.
  const checkers = new WeakMap<readonly string[], (target: string) => Promise<Containment>>();
  const checkerFor = (roots: readonly string[]) => {
    let checker = checkers.get(roots);
    if (checker === undefined) {
      checker = options.containment === "sandbox" ? createLexicalChecker(roots) : createContainmentChecker(roots);
      checkers.set(roots, checker);
    }
    return checker;
  };
  return async (payload: ToolCallHookPayload): Promise<ToolCallDecision | undefined> => {
    if (!CODING_TOOL_NAMES.has(payload.name)) return undefined;
    const targets = options.targets(payload.name, payload.args, { sessionId: payload.sessionId });
    if (!targets) return undefined;

    if (options.readOnly && MUTATING_TOOLS.has(payload.name)) {
      return { deny: `${payload.name} denied: @arnilo/prism-tools/coding is read-only` };
    }

    if (targets.paths.length > 0) {
      const contained = checkerFor(targets.roots);
      const list = PROTECTED_WRITE_TOOLS.has(payload.name)
        ? { name: "write", paths: protectedPaths.write }
        : PROTECTED_READ_TOOLS.has(payload.name)
          ? { name: "read", paths: protectedPaths.read }
          : undefined;
      let ask: ProtectedPathMatch | undefined;
      for (const path of targets.paths) {
        const containment = await contained(path);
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
      const evaluation = evaluateCommandRules(command, options.commandRules, { denyMetacharacters: false });
      if (evaluation.action === "deny") {
        return { deny: `shell denied: ${evaluation.reason ?? "command matches a deny rule"}` };
      }
      // Out-of-root writes were denied above, so `shell` is the one call left to ask about.
      if (options.shouldAsk?.() === true) return { ask: UNGUARDED_SHELL_ASK };
    }

    return undefined;
  };
}
