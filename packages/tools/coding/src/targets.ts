/**
 * The `coding.targets` service: for one of this package's tools, the absolute paths a call
 * touches and the roots that contain them. Approval (plan 154 Task 6) and the hard-deny hook
 * read it, so neither has to parse tool names or arguments.
 *
 * A call from a session bound to a worktree (plan 165 Task 7) reports that worktree as its root, so
 * approval and the hard-deny hook follow the session: inside the worktree for the bound session,
 * outside it for every other.
 *
 * Read-effect tools also get one read-only root per effective skill directory (plan 190 Task 6), so
 * a skill's `references/` files can be read without granting any write access outside the workspace.
 */
import { dirname, isAbsolute, posix, resolve } from "node:path";
import type { JsonObject, Skill } from "@arnilo/prism";

import { patchPaths } from "./agent/apply-patch.js";
import { expandPath } from "./agent/path-utils.js";
import { expandCodingPath } from "./paths.js";
import type { WorkspaceService } from "./workspace/service.js";

export interface CodingTargets {
  /** Absolute paths the call touches. Empty for `shell`, and for an `apply_patch` whose patch does not parse. */
  readonly paths: readonly string[];
  /** `root` plus every extra root, resolved; read-effect tools also get each skill's directory. */
  readonly roots: readonly string[];
}

/** Argument keys holding paths, per registered tool. `shell` and `shell_output` have none; `apply_patch` names its paths in the patch. */
const PATH_ARG_KEYS: Readonly<Record<string, readonly string[]>> = {
  read: ["path"],
  write: ["path"],
  edit: ["path"],
  apply_patch: [],
  notebook_edit: ["path"],
  delete: ["path"],
  glob: ["path"],
  grep: ["path"],
  repo_map: ["path"],
  diagnostics: ["path"],
  code_nav: ["path"],
  rename_symbol: ["path"],
  move: ["from", "to"],
  shell: [],
  shell_output: [],
};

/** Every tool this package registers. */
export const CODING_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(PATH_ARG_KEYS));

export type CodingTargetsFn = (name: string, args: JsonObject, context?: CodingTargetsContext) => Promise<CodingTargets | undefined>;

/** The caller's identity, when it has one. Only `sessionId` can select a worktree. */
export interface CodingTargetsContext {
  readonly sessionId?: string;
}

/** Setup facts that change how a tool resolves its path arguments. */
export interface CodingTargetsOptions {
  /**
   * `read` runs on the host filesystem (no sandbox operations backend), so it tries the same
   * variant fallbacks (macOS screenshot spaces, NFD, curly quotes) the tool does. Default `false`.
   */
  readonly hostReads?: boolean;
  /**
   * `"sandbox"` when a container backend runs the tools (plan 242 Task 5): `root` is the path inside
   * the container (`/workspace`), so arguments resolve with `posix.resolve` after the same `~`, `@`
   * and `file://` handling. Default `"host"`.
   */
  readonly containment?: "host" | "sandbox";
}

/** Read-effect tools that may read a skill's directory; a write to one stays outside the roots. */
const SKILL_READ_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "glob", "grep", "diagnostics", "code_nav"]);
const NO_SKILL_ROOTS: readonly string[] = Object.freeze([]);

/** A path inside a container: the tools' prefix handling, then POSIX resolution against `cwd`. */
function resolveInSandbox(value: string, cwd: string): string {
  return posix.resolve(cwd, expandPath(value));
}

/**
 * Build the service for `root` and `roots`. Unknown names return `undefined` (the tool is not
 * ours). Each argument resolves with the resolver the tool itself uses (`~`, `@`, `file://` and
 * Unicode-space handling included), so the check and the tool see the same path (plan 241 Task 3).
 * A relative argument resolves against `root`, matching the tools' own cwd — or against the
 * calling session's worktree when `workspace` reports one, matching the routed tool's cwd.
 *
 * `skills` is read lazily, after setup, and only for read-effect tools. The derived directories are
 * cached until the effective list's paths change; a skill without an absolute path contributes
 * nothing. Reads fail soft, so a host that cannot list skills keeps the coding roots.
 */
export function createCodingTargets(
  root: string,
  roots: readonly string[],
  workspace?: WorkspaceService,
  skills?: () => readonly Skill[],
  options: CodingTargetsOptions = {},
): CodingTargetsFn {
  const hostReads = options.hostReads === true;
  const pathResolve = options.containment === "sandbox" ? (path: string) => posix.resolve("/", path) : resolve;
  const literalResolve = options.containment === "sandbox" ? posix.resolve : resolve;
  const resolvedRoot = pathResolve(root);
  const extraRoots = Object.freeze(roots.map((extra) => pathResolve(extra)));
  const rootTargets = Object.freeze([resolvedRoot, ...extraRoots]);
  const skillRoots = createSkillRoots(skills);
  return async (name, args, context) => {
    const keys = PATH_ARG_KEYS[name];
    if (!keys) return undefined;
    const worktree = context?.sessionId === undefined ? undefined : workspace?.worktree.bound(context.sessionId);
    const cwd = worktree === undefined ? resolvedRoot : pathResolve(worktree.path);
    const baseRoots = worktree === undefined ? rootTargets : Object.freeze([cwd, ...extraRoots]);
    const extraSkillRoots = SKILL_READ_TOOL_NAMES.has(name) ? skillRoots() : NO_SKILL_ROOTS;
    const allRoots = extraSkillRoots.length === 0 ? baseRoots : Object.freeze([...baseRoots, ...extraSkillRoots]);
    // The tools expand with `expandCodingPath` too (`read` on the host tries the variant fallbacks).
    const paths: string[] = [];
    // Names in a patch are literal, as in `resolvePatchPath`.
    if (name === "apply_patch") paths.push(...patchPaths(args.patch).map((path) => literalResolve(cwd, path)));
    for (const value of keys.map((key) => args[key])) {
      if (typeof value === "string" && value.length > 0) {
        const expanded = options.containment === "sandbox" ? resolveInSandbox(value, cwd) : expandCodingPath(name, value, cwd, hostReads);
        paths.push(typeof expanded === "string" ? expanded : await expanded);
      }
    }
    return { paths, roots: allRoots };
  };
}

/**
 * Each effective skill's directory, read lazily per call. The public skills API has no change
 * signal, so the list is read each time; only its path signature and the derived directories are
 * cached. A skill without an absolute path contributes nothing, and a throwing list keeps the last
 * directories (reads fail soft).
 */
export function createSkillRoots(skills: (() => readonly Skill[]) | undefined): () => readonly string[] {
  let cachedSignature: string | undefined;
  let cachedSkillRoots: readonly string[] = NO_SKILL_ROOTS;
  return () => {
    if (skills === undefined) return NO_SKILL_ROOTS;
    let list: readonly Skill[];
    try {
      list = skills();
    } catch {
      return cachedSkillRoots;
    }
    const signature = JSON.stringify(list.map((skill) => skill.path ?? null));
    if (signature === cachedSignature) return cachedSkillRoots;
    const dirs = new Set<string>();
    for (const skill of list) {
      if (skill.path !== undefined && isAbsolute(skill.path)) dirs.add(dirname(skill.path));
    }
    cachedSignature = signature;
    cachedSkillRoots = Object.freeze([...dirs]);
    return cachedSkillRoots;
  };
}
