import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { splitSpecifier } from "../packages/define.js";
import { ManifestError } from "./errors.js";
import type { ManifestScope } from "./format.js";

/** A package tree over these bounds is refused rather than hashed. */
export const MAX_TREE_FILES = 20_000;
export const MAX_TREE_BYTES = 256 * 1024 * 1024;
export const MAX_CLOSURE_PACKAGES = 512;
/** Root closures one manifest load verifies at once. */
export const DEFAULT_CLOSURE_HASH_CONCURRENCY = 4;
const READ_BATCH = 16;

interface Walked {
  readonly rel: string;
  readonly abs: string;
}

export interface HashPackageTreeContext {
  readonly scope: ManifestScope;
  readonly name: string;
  readonly rootPackage?: string;
  readonly dependency?: string;
  /** Files a tree may hold before it is refused. Default {@link MAX_TREE_FILES}. */
  readonly maxTreeFiles?: number;
  /** Bytes a tree may hold before it is refused. Default {@link MAX_TREE_BYTES}. */
  readonly maxTreeBytes?: number;
}

async function walk(root: string, context: HashPackageTreeContext): Promise<Walked[]> {
  const { scope, name, rootPackage, dependency } = context;
  const maxFiles = context.maxTreeFiles ?? MAX_TREE_FILES;
  const pkgName = rootPackage ?? name;
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink()) {
    throw new ManifestError(
      "integrity_mismatch",
      dependency
        ? `Package ${pkgName} (${scope}) dependency ${dependency} is a symlink, which is refused.`
        : `Package ${pkgName} (${scope}) is a symlink, which is refused.`,
      {
        scope,
        package: pkgName,
        ...(dependency ? { dependency } : {}),
      },
    );
  }
  const files: Walked[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new ManifestError(
          "integrity_mismatch",
          dependency
            ? `Package ${pkgName} (${scope}) dependency ${dependency} contains a symlink at ${rel.slice(0, 120)}, which is refused.`
            : `Package ${pkgName} (${scope}) contains a symlink at ${rel.slice(0, 120)}, which is refused.`,
          {
            scope,
            package: pkgName,
            ...(dependency ? { dependency } : {}),
          },
        );
      }
      if (entry.isDirectory()) await visit(abs, rel);
      else if (entry.isFile()) {
        files.push({ rel, abs });
        if (files.length > maxFiles) {
          throw new ManifestError(
            "integrity_mismatch",
            dependency
              ? `Package ${pkgName} (${scope}) dependency ${dependency} has more than ${maxFiles} files.`
              : `Package ${pkgName} (${scope}) has more than ${maxFiles} files.`,
            {
              scope,
              package: pkgName,
              ...(dependency ? { dependency } : {}),
            },
          );
        }
      }
    }
  };
  await visit(root, "");
  return files;
}

/**
 * The canonical tree hash: SRI `sha512-<base64>` over every file's relative path, size, and bytes, in
 * byte-sorted path order. A symlink anywhere in the tree is refused, so a link cannot point the hash (or
 * the import) at bytes outside the package.
 */
export async function hashPackageTree(dir: string, context: HashPackageTreeContext): Promise<string> {
  const { scope, name, rootPackage, dependency } = context;
  const pkgName = rootPackage ?? name;
  const files = await walk(dir, context);
  const maxBytes = context.maxTreeBytes ?? MAX_TREE_BYTES;
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hasher = createHash("sha512");
  let total = 0;
  // Read a batch at a time, hash in path order.
  for (let start = 0; start < files.length; start += READ_BATCH) {
    const batch = files.slice(start, start + READ_BATCH);
    const contents = await Promise.all(batch.map((file) => readFile(file.abs)));
    batch.forEach((file, index) => {
      const bytes = contents[index] as Buffer;
      total += bytes.length;
      if (total > maxBytes) {
        throw new ManifestError(
          "integrity_mismatch",
          dependency
            ? `Package ${pkgName} (${scope}) dependency ${dependency} is larger than ${maxBytes} bytes.`
            : `Package ${pkgName} (${scope}) is larger than ${maxBytes} bytes.`,
          {
            scope,
            package: pkgName,
            ...(dependency ? { dependency } : {}),
          },
        );
      }
      hasher.update(`${file.rel}\0${bytes.length}\0`);
      hasher.update(bytes);
    });
  }
  return `sha512-${hasher.digest("base64")}`;
}

/** The installed package directory inside a scope's managed project. */
export function installedPackageDir(packagesDir: string, name: string): string {
  return join(packagesDir, "node_modules", ...splitSpecifier(name).root.split("/"));
}

async function resolveDependencyDir(
  depName: string,
  fromDir: string,
  packagesDir: string,
  rootName: string,
  scope: ManifestScope,
): Promise<string> {
  let curr = fromDir;
  const parts = depName.split("/");
  while (curr === packagesDir || curr.startsWith(`${packagesDir}/`)) {
    if (basename(curr) !== "node_modules") {
      const candidate = join(curr, "node_modules", ...parts);
      try {
        const st = await lstat(candidate);
        if (st.isSymbolicLink()) {
          throw new ManifestError(
            "integrity_mismatch",
            `Package ${rootName} (${scope}) dependency ${depName} is a symlink, which is refused.`,
            { scope, package: rootName, dependency: depName },
          );
        }
        if (st.isDirectory()) {
          try {
            await lstat(join(candidate, "package.json"));
            return candidate;
          } catch {
            // Not a package directory, continue walking up
          }
        }
      } catch (error) {
        if (error instanceof ManifestError) throw error;
      }
    }
    const parent = dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }

  throw new ManifestError("package_missing", `Package ${rootName} (${scope}) dependency ${depName} is not installed in ${packagesDir}.`, {
    scope,
    package: rootName,
    dependency: depName,
  });
}

/**
 * The memo one manifest load (or one `prism verify`) shares: each package tree is hashed once per real
 * directory and bounds, however many roots reach it. Never module-global, so a later load re-reads every byte.
 */
export interface ClosureHashContext {
  /** Root closures verified at once. Default {@link DEFAULT_CLOSURE_HASH_CONCURRENCY}. */
  readonly concurrency: number;
  /** Tree hashes started so far (memo misses). */
  readonly treesHashed: number;
}

interface ClosureHashState extends ClosureHashContext {
  treesHashed: number;
  readonly trees: Map<string, Promise<string>>;
}

export function createClosureHashContext(options: { readonly concurrency?: number } = {}): ClosureHashContext {
  const state: ClosureHashState = {
    concurrency: Math.max(1, options.concurrency ?? DEFAULT_CLOSURE_HASH_CONCURRENCY),
    treesHashed: 0,
    trees: new Map(),
  };
  return state;
}

/** Runs `task` over `items` with at most `limit` running at once; results keep input order, failures settle per item. */
export async function settleBounded<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await task(items[index] as T) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

export interface HashPackageClosureOptions {
  /** Shares tree hashes across closures within one load; see {@link createClosureHashContext}. */
  readonly context?: ClosureHashContext;
  readonly maxClosurePackages?: number;
  /** Per-package tree bounds, passed to `hashPackageTree`. Defaults {@link MAX_TREE_FILES} and {@link MAX_TREE_BYTES}. */
  readonly maxTreeFiles?: number;
  readonly maxTreeBytes?: number;
}

/** One installed package of a dependency closure. */
export interface ClosurePackage {
  /** The name its parent declares it under. The closure hash uses this one; an alias differs from `manifest.name`. */
  readonly name: string;
  readonly dir: string;
  /** The same declared name; absent for the closure's root. */
  readonly dependency?: string;
  /** Its parsed `package.json`, unvalidated. */
  readonly manifest: Record<string, unknown>;
  /** Directories of the packages its own dependencies resolve to. */
  readonly dependsOn: readonly string[];
}

/**
 * Walks an installed package and its runtime dependency closure, breadth first. The one walk behind the
 * integrity hash and the SBOM: recorded hashes depend on which packages it returns and under which names.
 */
export async function walkPackageClosure(
  packagesDir: string,
  rootName: string,
  scope: ManifestScope,
  options: { readonly maxClosurePackages?: number | undefined } = {},
): Promise<ClosurePackage[]> {
  rootName = splitSpecifier(rootName).root;
  const maxClosurePackages = options.maxClosurePackages ?? MAX_CLOSURE_PACKAGES;
  const rootDir = installedPackageDir(packagesDir, rootName);

  try {
    const st = await lstat(rootDir);
    if (st.isSymbolicLink()) {
      throw new ManifestError("integrity_mismatch", `Package ${rootName} (${scope}) is a symlink, which is refused.`, {
        scope,
        package: rootName,
      });
    }
    if (!st.isDirectory()) {
      throw new ManifestError("package_missing", `Package ${rootName} (${scope}) is not installed in ${packagesDir}.`, {
        scope,
        package: rootName,
      });
    }
  } catch (error) {
    if (error instanceof ManifestError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      throw new ManifestError("package_missing", `Package ${rootName} (${scope}) is not installed in ${packagesDir}.`, {
        scope,
        package: rootName,
      });
    }
    throw error;
  }

  const visitedDirs = new Set<string>();
  visitedDirs.add(rootDir);

  const found: Array<{ readonly name: string; readonly dir: string; readonly dependency?: string }> = [{ name: rootName, dir: rootDir }];
  const packages: ClosurePackage[] = [];

  // `found` grows while it is walked, so this is a queue.
  for (const current of found) {
    let pkgJson: Record<string, unknown>;
    try {
      const text = await readFile(join(current.dir, "package.json"), "utf8");
      pkgJson = JSON.parse(text);
    } catch {
      if (current.dependency) {
        throw new ManifestError(
          "package_missing",
          `Package ${rootName} (${scope}) dependency ${current.dependency} is not installed in ${packagesDir}.`,
          { scope, package: rootName, dependency: current.dependency },
        );
      }
      throw new ManifestError("package_missing", `Package ${rootName} (${scope}) is not installed in ${packagesDir}.`, {
        scope,
        package: rootName,
      });
    }

    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const dependencies = new Set<string>(Object.keys(record(pkgJson.dependencies)));
    const optional = new Set<string>();
    const meta = record(pkgJson.peerDependenciesMeta) as Record<string, { optional?: boolean } | undefined>;
    for (const dep of Object.keys(record(pkgJson.peerDependencies))) {
      if (meta[dep]?.optional === true) optional.add(dep);
      else dependencies.add(dep);
    }
    for (const dep of Object.keys(record(pkgJson.optionalDependencies))) optional.add(dep);
    for (const dep of dependencies) optional.delete(dep);
    const dependsOn = new Set<string>();

    for (const dep of [...dependencies, ...optional]) {
      let depDir: string;
      try {
        depDir = await resolveDependencyDir(dep, current.dir, packagesDir, rootName, scope);
      } catch (error) {
        // An optional dependency that is not installed is skipped; one that is installed is hashed like any other.
        if (optional.has(dep) && error instanceof ManifestError && error.code === "package_missing") continue;
        throw error;
      }
      dependsOn.add(depDir);
      if (!visitedDirs.has(depDir)) {
        if (found.length >= maxClosurePackages) {
          throw new ManifestError(
            "integrity_mismatch",
            `Package ${rootName} (${scope}) dependency closure exceeds ${maxClosurePackages} packages.`,
            { scope, package: rootName },
          );
        }
        visitedDirs.add(depDir);
        found.push({ name: dep, dir: depDir, dependency: dep });
      }
    }
    packages.push({ ...current, manifest: pkgJson, dependsOn: [...dependsOn] });
  }
  return packages;
}

/**
 * Computes the canonical integrity hash over an installed package and its full runtime dependency
 * closure (dependencies and non-optional peerDependencies, plus optionalDependencies and optional peers
 * that are installed), resolved via Node resolution within the managed project. Undeclared hoisted packages
 * stay outside the hash. Each package is hashed with `hashPackageTree`, and the hashes are combined in
 * sorted package name order.
 */
export async function hashPackageClosure(
  packagesDir: string,
  rootName: string,
  scope: ManifestScope,
  options: HashPackageClosureOptions = {},
): Promise<string> {
  rootName = splitSpecifier(rootName).root;
  const packages = await walkPackageClosure(packagesDir, rootName, scope, options);
  const state = options.context as ClosureHashState | undefined;
  const treeHash = (pkg: ClosurePackage): Promise<string> => {
    const key = JSON.stringify([pkg.dir, options.maxTreeFiles ?? MAX_TREE_FILES, options.maxTreeBytes ?? MAX_TREE_BYTES]);
    const memo = state?.trees.get(key);
    if (memo) return memo;
    const hash = hashPackageTree(pkg.dir, {
      scope,
      name: pkg.name,
      rootPackage: rootName,
      dependency: pkg.dependency,
      ...(options.maxTreeFiles === undefined ? {} : { maxTreeFiles: options.maxTreeFiles }),
      ...(options.maxTreeBytes === undefined ? {} : { maxTreeBytes: options.maxTreeBytes }),
    });
    if (state) {
      state.treesHashed += 1;
      state.trees.set(key, hash);
    }
    return hash;
  };
  // Serial on purpose: roots already run concurrently, and each tree reads its files in batches.
  const hashes: Array<{ readonly name: string; readonly hash: string; readonly dir: string }> = [];
  for (const pkg of packages) hashes.push({ name: pkg.name, hash: await treeHash(pkg), dir: pkg.dir });

  hashes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const hasher = createHash("sha512");
  for (const item of hashes) {
    hasher.update(`${item.name}\0${item.hash}\0`);
  }
  return `sha512-${hasher.digest("base64")}`;
}

/**
 * Recomputes the closure hash of an installed package and compares it with the recorded one, before any
 * `import()`. Fails closed as `package_missing` or `integrity_mismatch`, naming the package and scope.
 */
export async function verifyInstalled(
  entry: { readonly name: string; readonly integrity: string },
  packagesDir: string,
  scope: ManifestScope,
  options: HashPackageClosureOptions & { readonly cache?: Map<string, Promise<string>> } = {},
): Promise<void> {
  const restoreHint = `Run \`prism install${scope === "user" ? " --user" : ""}\` to restore it.`;
  let actual: string;
  try {
    const { root } = splitSpecifier(entry.name);
    const key = JSON.stringify([packagesDir, root]);
    let hash = options.cache?.get(key);
    if (!hash) {
      hash = hashPackageClosure(packagesDir, root, scope, options);
      options.cache?.set(key, hash);
    }
    actual = await hash;
  } catch (error) {
    if (error instanceof ManifestError) {
      const hint = error.code === "package_missing" ? ` ${restoreHint}` : "";
      throw new ManifestError(error.code, `Package ${entry.name} (${scope}): ${error.message}${hint}`, {
        scope,
        package: entry.name,
        ...(error.dependency ? { dependency: error.dependency } : {}),
      });
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      throw new ManifestError("package_missing", `Package ${entry.name} (${scope}) is not installed in ${packagesDir}. ${restoreHint}`, {
        scope,
        package: entry.name,
      });
    }
    throw error;
  }
  if (actual !== entry.integrity) {
    throw new ManifestError(
      "integrity_mismatch",
      `Package ${entry.name} (${scope}) does not match its recorded integrity hash; run 'prism add ${entry.name}' to reinstall.`,
      {
        scope,
        package: entry.name,
      },
    );
  }
}
