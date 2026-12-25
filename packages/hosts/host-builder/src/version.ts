import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ignore } from "@arnilo/prism/util";
import { HostBuilderError } from "./errors.js";

/**
 * The `node_modules` directory the project resolves `@arnilo/prism` from: `<root>/node_modules` for a plain
 * install, an ancestor's for a hoisted workspace member. The lookup walks the directories `require` would search
 * from `<root>/package.json` (the kernel exports no `./package.json`, so `require.resolve` of it is refused) and
 * keeps the path unresolved, so a linked kernel still counts as inside it. `undefined` when none holds the kernel.
 */
export function kernelNodeModules(root: string): string | undefined {
  return kernelSearchPaths(root).find((dir) => existsSync(kernelManifest(dir)));
}

function kernelSearchPaths(root: string): readonly string[] {
  return createRequire(join(root, "package.json")).resolve.paths("@arnilo/prism") ?? [];
}

function kernelManifest(modules: string): string {
  return join(modules, "@arnilo", "prism", "package.json");
}

/** {@link kernelNodeModules} without blocking the event loop: the lookup server runs it per request. */
export async function kernelNodeModulesAsync(root: string): Promise<string | undefined> {
  for (const dir of kernelSearchPaths(root)) {
    const found = await access(kernelManifest(dir)).then(
      () => true,
      () => false,
    );
    if (found) return dir;
  }
  return undefined;
}

/** The `@arnilo/prism` version the project at `root` resolves, or `undefined` when it is not installed or unreadable. */
export async function installedPrismVersion(root: string): Promise<string | undefined> {
  const modules = await kernelNodeModulesAsync(root);
  if (modules === undefined) return undefined;
  try {
    const parsed = JSON.parse(await readFile(kernelManifest(modules), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch (error) {
    return ignore("an unreadable kernel manifest counts as not installed")(error);
  }
}

export interface VersionCheck {
  /** Set only when a mismatch was allowed: the text to put on every result. */
  readonly warning?: string;
}

/**
 * Compares the project's installed `@arnilo/prism` with the version the indexes describe. A mismatch, or no
 * install at all, fails with `ERR_PRISM_HOST_BUILDER_VERSION` naming both versions and the fix, unless
 * `allowMismatch` turns it into a warning. The indexes are exact for one version, so a lookup against another
 * would answer with the wrong contract.
 */
export async function checkVersion(root: string, indexVersion: string, allowMismatch: boolean): Promise<VersionCheck> {
  const installed = await installedPrismVersion(root);
  if (installed === indexVersion) return {};
  const fix = installed === undefined ? `bun add -d @arnilo/prism@${indexVersion}` : `bun add -d @arnilo/prism-hosts@${installed}`;
  const message =
    installed === undefined
      ? `@arnilo/prism is not installed under ${root}; the indexes describe ${indexVersion}. Fix: ${fix}`
      : `@arnilo/prism ${installed} is installed under ${root}; the indexes describe ${indexVersion}. Fix: ${fix}`;
  if (allowMismatch) return { warning: `version mismatch allowed: ${message}` };
  throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_VERSION", message);
}
