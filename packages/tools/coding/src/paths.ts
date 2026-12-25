/**
 * One path rule for the coding package (plan 253 Task 4): the model's path forms are expanded by
 * {@link expandCodingPath}, then contained by the kernel resolver. The hard-deny hook and every tool
 * call the same two functions, so the tool acts on the path the hook checked, and a host that builds
 * the tools without the package hook gets the same containment.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  type ContainedPath,
  type ContainedPathCallOptions,
  type ContainedPathReason,
  type ContainedPathRefusal,
  type ContainedPathResolver,
  createContainedPathResolver,
} from "@arnilo/prism";
import { resolveReadPathAsync, resolveToCwd } from "./agent/path-utils.js";

/**
 * Expand a path argument the way the tool named `name` reads it: `~`, `@`, `file://` and Unicode
 * spaces for every tool, plus the macOS screenshot, NFD and curly-quote fallbacks for `read` on the
 * host filesystem (`hostReads`). Relative paths resolve against `cwd`. No containment here.
 */
export function expandCodingPath(name: string, value: string, cwd: string, hostReads: boolean): string | Promise<string> {
  // Only the host `read` fallbacks touch the filesystem; every other expansion is lexical and stays synchronous.
  return name === "read" && hostReads ? resolveReadPathAsync(value, cwd) : resolveToCwd(value, cwd);
}

/** How a tool contains its paths: `"follow"` on the host, `"lexical"` when operations run elsewhere (a container). */
export type CodingContainmentLinks = "follow" | "lexical";

const MAX_CACHED_RESOLVERS = 64;
const resolvers = new Map<string, ContainedPathResolver>();

/**
 * The shared resolver for one roots list. Keyed on the joined roots, since callers build a new array
 * per call (worktree and skill roots); a resolver realpaths its roots once.
 */
function resolverFor(roots: readonly string[], links: CodingContainmentLinks): { key: string; resolver: ContainedPathResolver } {
  const key = `${links}\0${roots.join("\0")}`;
  let resolver = resolvers.get(key);
  if (resolver === undefined) {
    if (resolvers.size >= MAX_CACHED_RESOLVERS) resolvers.delete(resolvers.keys().next().value as string);
    resolver = createContainedPathResolver({ roots, links });
    resolvers.set(key, resolver);
  }
  return { key, resolver };
}

/**
 * Contain an expanded path under `roots`. A root that did not resolve is not cached as missing:
 * the next call realpaths the roots again (a worktree may be created after the first call).
 */
export async function containCodingPath(
  path: string,
  roots: readonly string[],
  links: CodingContainmentLinks,
  options: Pick<ContainedPathCallOptions, "final" | "mustExist"> = {},
): Promise<ContainedPath> {
  const { key, resolver } = resolverFor(roots, links);
  const result = await resolver.resolve(path, options);
  if (!result.ok && result.reason === "root_unresolvable") resolvers.delete(key);
  return result;
}

/** The roots a tool contains against: its `cwd` first, then the host's extra roots. */
export function toolRoots(cwd: string, extra: readonly string[] | undefined): readonly string[] {
  return extra === undefined || extra.length === 0 ? [cwd] : [cwd, ...extra];
}

/** The error text a tool returns for a refused path, naming the input as the model sent it. */
export function containmentMessage(result: ContainedPathRefusal, input: string, cwd: string): string {
  if (result.reason === "root_unresolvable") return `workspace root is missing or unreadable: ${cwd}`;
  if (result.reason === "dangling_link") return `path is a dangling link: ${input}`;
  return `path escapes workspace root: ${input}`;
}

/** A tool's contained path, or the refusal and the message the tool returns for it. */
export type ToolPath =
  | {
      readonly ok: true;
      readonly path: string;
      readonly exists: boolean;
      /** The path relative to the root that contains it; `""` when it is that root. */
      readonly relative: string;
    }
  | { readonly ok: false; readonly reason: ContainedPathReason; readonly message: string };

/** How a tool contains its paths: extra roots beside `cwd`, the link mode, and whether `read` tries the host fallbacks. */
export interface ToolContainment {
  readonly roots?: readonly string[];
  readonly links: CodingContainmentLinks;
  readonly hostReads?: boolean;
}

/**
 * Expand and contain a tool's path argument in one call. Returns the path to operate on, or the
 * refusal message.
 */
export async function resolveToolPath(
  name: string,
  input: string,
  cwd: string,
  containment: ToolContainment,
  options: Pick<ContainedPathCallOptions, "final" | "mustExist"> = {},
): Promise<ToolPath> {
  const expanded = await expandCodingPath(name, input, cwd, containment.hostReads === true);
  const result = await containCodingPath(expanded, toolRoots(cwd, containment.roots), containment.links, options);
  if (result.ok) return { ok: true, path: result.path, exists: result.exists, relative: result.relative };
  return { ok: false, reason: result.reason, message: containmentMessage(result, input, cwd) };
}

/**
 * Read-only roots a read-effect tool accepts beside its `cwd` and `roots`, asked per call with the
 * caller's session (skill directories; the session's shell spill directory, plan 258 Task 2).
 */
export type ReadRootsFn = (context?: { readonly sessionId?: string }) => readonly string[];

/** Extra roots a coding tool accepts beside its `cwd` (the package passes its `roots` config). */
export interface CodingToolRootsOptions {
  /** Absolute roots beside `cwd` the tool may act in. Default: `cwd` only. */
  roots?: readonly string[];
}

/** `links` for a tool: a custom operations backend (a container, ACP) is contained lexically, the host filesystem through realpath. */
export function linksFor(operations: unknown): CodingContainmentLinks {
  return operations === undefined ? "follow" : "lexical";
}

/** A root's real path, looked up once. One that does not exist yet is returned resolved and looked up again next time. */
export function createRealpathCache(): (root: string) => string {
  const real = new Map<string, string>();
  return (root) => {
    let value = real.get(root);
    if (value === undefined) {
      try {
        value = realpathSync(root);
      } catch {
        return resolve(root);
      }
      real.set(root, value);
    }
    return value;
  };
}
