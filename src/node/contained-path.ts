import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/**
 * Plan 253 Task 3: the one contained-path resolver. Every "is this path inside the root" check returns
 * the path to operate on, so a check and the tool it guards act on the same path. One algorithm
 * (a generator that yields its filesystem reads) runs under an async and a sync driver.
 */

export type ContainedPathReason = "outside_roots" | "root_unresolvable" | "dangling_link" | "link_refused" | "not_found" | "unresolvable";

/** How links are treated: resolved through `realpath`, refused inside a root, or not looked at (container roots). */
export type ContainedPathLinks = "follow" | "refuse" | "lexical";

export interface ContainedPathStat {
  isSymbolicLink(): boolean;
}

/** The async filesystem slice the resolver reads through; `node:fs/promises` by default. */
export interface ContainedPathFs {
  lstat(path: string): Promise<ContainedPathStat>;
  realpath(path: string): Promise<string>;
}

/** The sync filesystem slice `resolveContainedPathSync` reads through; `node:fs` (`realpathSync.native`) by default. An injected `realpathSync` must resolve `..` after links, as `realpathSync.native` does. */
export interface ContainedPathFsSync {
  lstatSync(path: string): ContainedPathStat;
  realpathSync(path: string): string;
}

export interface ContainedPathCallOptions {
  /** Where a relative input resolves; default `roots[0]`. No `~`, `@` or `file://` expansion. */
  readonly base?: string;
  /** Default `"follow"`. */
  readonly links?: ContainedPathLinks;
  /** `"nofollow"` keeps a symlink final component as the link's own path (delete or move a link). Default `"follow"`. */
  readonly final?: "follow" | "nofollow";
  /** Refuse a target that does not exist (`not_found`). Ignored with `links: "lexical"`. Default `false`. */
  readonly mustExist?: boolean;
}

export interface ContainedPathOptions extends ContainedPathCallOptions {
  /** One or more absolute roots. An empty list, or roots none of which resolve, fails closed. */
  readonly roots: readonly string[];
  readonly fs?: ContainedPathFs;
}

export interface ContainedPathSyncOptions extends ContainedPathCallOptions {
  readonly roots: readonly string[];
  readonly fs?: ContainedPathFsSync;
}

export interface ContainedPathOk {
  readonly ok: true;
  /** The path to operate on: realpath-resolved (or lexical for `links: "lexical"`). Never open the raw input. */
  readonly path: string;
  /** The root that contains `path` (realpath-resolved unless lexical). */
  readonly root: string;
  readonly relative: string;
  /** Whether `path` exists; always `false` with `links: "lexical"` (no filesystem access). */
  readonly exists: boolean;
}

export interface ContainedPathRefusal {
  readonly ok: false;
  readonly reason: ContainedPathReason;
  readonly input: string;
}

export type ContainedPath = ContainedPathOk | ContainedPathRefusal;

export class PathContainmentError extends Error {
  readonly code = "ERR_PRISM_PATH_CONTAINMENT";
  readonly reason: ContainedPathReason;
  readonly input: string;
  constructor(reason: ContainedPathReason, input: string) {
    super(`Path is not contained (${reason}): ${input}`);
    this.name = "PathContainmentError";
    this.reason = reason;
    this.input = input;
  }
}

/** Returns the contained result, or throws `PathContainmentError` naming the input and the reason. */
export function requireContainedPath(result: ContainedPath): ContainedPathOk {
  if (result.ok) return result;
  throw new PathContainmentError(result.reason, result.input);
}

export interface ContainedPathResolver {
  resolve(input: string, perCall?: ContainedPathCallOptions): Promise<ContainedPath>;
}

// ---------------------------------------------------------------------------------------------------
// The algorithm. It yields each filesystem read and receives the outcome; it never touches fs itself.

type Step = { readonly op: "realpath"; readonly path: string } | { readonly op: "lstat"; readonly path: string };
type Reply = { readonly ok: true; readonly value: string | ContainedPathStat } | { readonly ok: false; readonly code: string | undefined };
type Algo<T> = Generator<Step, T, Reply>;
type Target = { readonly path: string; readonly exists: boolean } | { readonly reason: ContainedPathReason };

const MISSING = new Set(["ENOENT", "ENOTDIR"]);

function inside(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : undefined;
}

/** Splits an absolute path into its filesystem root and components, dropping `.` but keeping `..`: the OS resolves `..` after links. */
function split(raw: string): { prefix: string; parts: string[] } {
  const prefix = parse(raw).root;
  return {
    prefix,
    parts: raw
      .slice(prefix.length)
      .split(sep === "/" ? /\/+/ : /[\\/]+/)
      .filter((p) => p !== "" && p !== "."),
  };
}

const build = (prefix: string, parts: readonly string[], n: number): string => prefix + parts.slice(0, n).join(sep);

function* realRoots(roots: readonly string[]): Algo<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    const r = yield { op: "realpath", path: resolve(root) };
    if (r.ok) out.push(r.value as string);
  }
  return out;
}

/** `realpath` of the path, or of its nearest existing ancestor joined with the missing tail. */
function* follow(prefix: string, parts: readonly string[]): Algo<Target> {
  for (let n = parts.length; n >= 0; n--) {
    const r = yield { op: "realpath", path: build(prefix, parts, n) };
    if (!r.ok) {
      if (!MISSING.has(r.code ?? "")) return { reason: "unresolvable" };
      continue;
    }
    const real = r.value as string;
    if (n === parts.length) return { path: real, exists: true };
    // The first missing component may be a dangling link: a create through it lands at the link's target.
    if (parts[n] !== "..") {
      const s = yield { op: "lstat", path: build(prefix, parts, n + 1) };
      if (s.ok && (s.value as ContainedPathStat).isSymbolicLink()) return { reason: "dangling_link" };
      if (!s.ok && !MISSING.has(s.code ?? "")) return { reason: "unresolvable" };
    }
    const tail = parts.slice(n);
    if (!tail.includes("..")) return { path: join(real, ...tail), exists: false };
    // A `..` in a missing tail collapses lexically; the collapsed path may name existing links, so resolve it again.
    const again = split(resolve(real, ...tail));
    return yield* follow(again.prefix, again.parts);
  }
  return { reason: "unresolvable" };
}

/** Walks every component; a symlink whose directory lies inside a root is refused, links above the roots are followed. */
function* refuse(prefix: string, parts: readonly string[], roots: readonly string[]): Algo<Target> {
  let current = prefix;
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i] as string;
    if (name === "..") {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, name);
    const s = yield { op: "lstat", path: candidate };
    if (!s.ok) {
      if (!MISSING.has(s.code ?? "")) return { reason: "unresolvable" };
      const tail = parts.slice(i);
      if (!tail.includes("..")) return { path: join(current, ...tail), exists: false };
      const again = split(resolve(current, ...tail));
      return yield* refuse(again.prefix, again.parts, roots);
    }
    if (!(s.value as ContainedPathStat).isSymbolicLink()) {
      current = candidate;
      continue;
    }
    if (roots.some((root) => inside(root, current) !== undefined)) return { reason: "link_refused" };
    const r = yield { op: "realpath", path: candidate };
    if (!r.ok) return { reason: MISSING.has(r.code ?? "") ? "dangling_link" : "unresolvable" };
    current = r.value as string;
  }
  return { path: current, exists: true };
}

function* target(raw: string, links: "follow" | "refuse", final: "follow" | "nofollow", roots: readonly string[]): Algo<Target> {
  const { prefix, parts } = split(raw);
  if (links === "refuse") return yield* refuse(prefix, parts, roots);
  const last = parts.at(-1);
  if (final === "follow" || last === undefined || last === "..") return yield* follow(prefix, parts);
  // nofollow: realpath the parent, keep the last component as named (a link stays the link).
  const parent = yield* follow(prefix, parts.slice(0, -1));
  if ("reason" in parent) return parent;
  const path = join(parent.path, last);
  if (!parent.exists) return { path, exists: false };
  const s = yield { op: "lstat", path };
  if (s.ok) return { path, exists: true };
  return MISSING.has(s.code ?? "") ? { path, exists: false } : { reason: "unresolvable" };
}

function* contained(
  input: string,
  options: ContainedPathCallOptions & { roots: readonly string[] },
  cachedRoots: readonly string[] | undefined,
): Algo<ContainedPath> {
  const refusal = (reason: ContainedPathReason): ContainedPathRefusal => ({ ok: false, reason, input });
  if (options.roots.length === 0) return refusal("root_unresolvable");
  const base = resolve(options.base ?? (options.roots[0] as string));
  const links = options.links ?? "follow";
  if (links === "lexical") {
    const path = resolve(base, input);
    for (const r of options.roots) {
      const root = resolve(r);
      const rel = inside(root, path);
      if (rel !== undefined) return { ok: true, path, root, relative: rel, exists: false };
    }
    return refusal("outside_roots");
  }
  const roots = cachedRoots ?? (yield* realRoots(options.roots));
  if (roots.length === 0) return refusal("root_unresolvable");
  const raw = isAbsolute(input) ? input : `${base}${sep}${input}`;
  const t = yield* target(raw, links, options.final ?? "follow", roots);
  if ("reason" in t) return refusal(t.reason);
  for (const root of roots) {
    const rel = inside(root, t.path);
    if (rel === undefined) continue;
    if (options.mustExist && !t.exists) return refusal("not_found");
    return { ok: true, path: t.path, root, relative: rel, exists: t.exists };
  }
  return refusal("outside_roots");
}

// ---------------------------------------------------------------------------------------------------
// The two drivers.

const errorCode = (error: unknown): string | undefined =>
  error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;

const NODE_FS: ContainedPathFs = { lstat, realpath: (path) => realpath(path) };
// `realpathSync` (the JS implementation) collapses `..` lexically before resolving, so `dirlink/../q`
// names `ws/q` while the OS opens `<link target>/../q`; `.native` and the async `realpath` resolve as the OS does.
const NODE_FS_SYNC: ContainedPathFsSync = { lstatSync, realpathSync: (path) => realpathSync.native(path) };

async function runAsync<T>(algo: Algo<T>, fs: ContainedPathFs): Promise<T> {
  let next = algo.next();
  while (!next.done) {
    const step = next.value;
    let reply: Reply;
    try {
      reply = { ok: true, value: step.op === "realpath" ? await fs.realpath(step.path) : await fs.lstat(step.path) };
    } catch (error) {
      reply = { ok: false, code: errorCode(error) };
    }
    next = algo.next(reply);
  }
  return next.value;
}

function runSync<T>(algo: Algo<T>, fs: ContainedPathFsSync): T {
  let next = algo.next();
  while (!next.done) {
    const step = next.value;
    let reply: Reply;
    try {
      reply = { ok: true, value: step.op === "realpath" ? fs.realpathSync(step.path) : fs.lstatSync(step.path) };
    } catch (error) {
      reply = { ok: false, code: errorCode(error) };
    }
    next = algo.next(reply);
  }
  return next.value;
}

/** Resolves `input` and returns the contained path to operate on, or a typed refusal. Never throws for a filesystem error. */
export function resolveContainedPath(input: string, options: ContainedPathOptions): Promise<ContainedPath> {
  return runAsync(contained(input, options, undefined), options.fs ?? NODE_FS);
}

/** The sync driver of {@link resolveContainedPath}: same algorithm, same results. */
export function resolveContainedPathSync(input: string, options: ContainedPathSyncOptions): ContainedPath {
  return runSync(contained(input, options, undefined), options.fs ?? NODE_FS_SYNC);
}

/** A resolver that realpaths its roots once and reuses them, for a hook that decides many calls. */
export function createContainedPathResolver(options: ContainedPathOptions): ContainedPathResolver {
  const fs = options.fs ?? NODE_FS;
  let roots: Promise<string[]> | undefined;
  return {
    async resolve(input, perCall = {}) {
      const merged = { ...options, ...perCall, roots: options.roots };
      if ((merged.links ?? "follow") === "lexical") return runAsync(contained(input, merged, undefined), fs);
      roots ??= runAsync(realRoots(options.roots), fs);
      return runAsync(contained(input, merged, await roots), fs);
    },
  };
}
