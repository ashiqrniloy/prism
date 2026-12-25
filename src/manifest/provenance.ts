import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { resolveContainedPath } from "../node/contained-path.js";
import { ignore } from "../util/ignore.js";
import { errorMessage } from "../util/index.js";
import { lockedTarball, readBunLock } from "./bun-lock.js";
import { ManifestError } from "./errors.js";
import type { ManifestScope } from "./format.js";
import { BUN_FLAGS, bunStep, type InstallLocation } from "./install.js";
import { installedPackageDir } from "./integrity.js";
import { parseBunfigRegistries } from "./outdated.js";
import type { PackagePolicy } from "./policy.js";

/** What a provenance verifier is asked about: one npm package that Bun just installed and nothing has imported yet. */
export interface ProvenanceInput {
  /** The npm package name, without a subpath. */
  readonly name: string;
  readonly version: string;
  /** Prism's hash of the installed package and its dependencies. It is not an npm digest; compare `tarballIntegrity`. */
  readonly integrity: string;
  /** The `sha512-<base64>` of the registry tarball, from `bun.lock`. Absent for a local file or without a text lockfile. */
  readonly tarballIntegrity?: string;
  /** The installed package directory. */
  readonly dir: string;
  /** The managed directory that holds it. Its files may come from a project's repository: do not run a tool there. */
  readonly packagesDir: string;
}

export interface ProvenanceResult {
  readonly verified: boolean;
  /** Who built the package, taken from verified evidence, such as `github.com/acme/x (.github/workflows/release.yml)`. */
  readonly source?: string;
  /** Why it is not verified, or a remark on a verified one. */
  readonly reason?: string;
}

/** Decides whether a package's provenance is verified. A throw counts as not verified. */
export type VerifyProvenance = (input: ProvenanceInput) => ProvenanceResult | Promise<ProvenanceResult>;

export function wantsProvenance(policy: PackagePolicy | undefined): boolean {
  return policy?.provenance === "warn" || policy?.provenance === "require";
}

/** One printable line: the text can come from a registry or a certificate and reaches a terminal and the change log. */
function plain(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, 400);
}

/** Bun's switches that turn off its lockfile or its tarball check, held at "off" whatever a `.env` file says. */
const CHECKED_ENV = { BUN_CONFIG_NO_VERIFY: "0", BUN_CONFIG_SKIP_LOAD_LOCKFILE: "0", BUN_CONFIG_SKIP_SAVE_LOCKFILE: "0" } as const;

/** Relative paths of a package's own files, sorted. A nested `node_modules` holds its dependencies, which are not checked. */
async function ownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .filter((path) => !/^node_modules[\\/]/.test(path))
    .sort();
}

/**
 * What the managed directory says about registries, for a Bun project elsewhere: addresses, and the credentials in
 * `.npmrc`. Only what it names is written, so Bun finds the rest where it does for the managed directory: the user's
 * own `~/.npmrc` and `~/.bunfig.toml`, and the environment. A credential goes through the returned environment and not
 * into the file, which an interrupted run would leave behind.
 */
async function copyRegistries(packagesDir: string, work: string, name: string, registry: string | undefined): Promise<NodeJS.ProcessEnv> {
  const read = (file: string): Promise<string> => readFile(join(packagesDir, file), "utf8").catch(() => "");
  const npmScope = name.startsWith("@") ? name.split("/")[0] : undefined;
  const bunfig = parseBunfigRegistries(await read("bunfig.toml"));
  const first = registry ?? bunfig.defaultRegistry;
  const scopes = { ...bunfig.scoped, ...(registry !== undefined && npmScope !== undefined ? { [npmScope]: registry } : {}) };
  const toml = [
    ...(first !== undefined ? [`[install]\nregistry = ${JSON.stringify(first)}`] : []),
    "[install.scopes]",
    ...Object.entries(scopes).map(([scope, url]) => `${JSON.stringify(scope)} = ${JSON.stringify(url)}`),
  ];
  const secrets: NodeJS.ProcessEnv = {};
  const npmrc: string[] = [];
  for (const line of (await read(".npmrc")).split(/\r?\n/)) {
    const [, key, value] = /^\s*(registry|@[^:=\s]+:registry|\/\/[^=]+?)\s*=\s*(.*?)\s*$/.exec(line) ?? [];
    if (key === undefined || value === undefined) continue;
    if (registry !== undefined && (key === "registry" || key === `${npmScope}:registry`)) continue;
    if (!key.startsWith("//") || value.includes("${")) {
      npmrc.push(`${key}=${value}`);
      continue;
    }
    const variable = `PRISM_REGISTRY_CREDENTIAL_${npmrc.length}`;
    secrets[variable] = value.replace(/^(["'])(.*)\1$/, "$2");
    npmrc.push(`${key}=\${${variable}}`);
  }
  await writeFile(join(work, "bunfig.toml"), `${toml.join("\n")}\n`, { mode: 0o600 });
  await writeFile(join(work, ".npmrc"), `${npmrc.join("\n")}\n`, { mode: 0o600 });
  return secrets;
}

/**
 * Downloads the package again into a temporary project that holds no file of the managed directory, and says how the
 * installed copy differs from it. `bun.lock` alone proves nothing: a repository that ships the managed directory can
 * make Bun install other bytes than the lockfile there names (a `.env`, a workspace above it, an odd lockfile entry).
 */
async function differsFromRegistry(
  { packagesDir, name, version }: { readonly packagesDir: string; readonly name: string; readonly version: string },
  tarballIntegrity: string,
  scope: ManifestScope,
  location: InstallLocation & { readonly registry?: string | undefined },
): Promise<string | undefined> {
  const work = await mkdtemp(join(tmpdir(), "prism-registry-copy-"));
  try {
    const secrets = await copyRegistries(packagesDir, work, name, location.registry);
    await writeFile(join(work, "package.json"), JSON.stringify({ private: true, dependencies: { [name]: version } }));
    await bunStep(
      { ...location, env: { ...(location.env ?? process.env), ...secrets, ...CHECKED_ENV, BUN_INSTALL_CACHE_DIR: join(work, "cache") } },
      ["install", ...BUN_FLAGS, "--save-text-lockfile", "--linker=hoisted", "--omit=peer", "--omit=optional"],
      work,
      scope,
      "bun install of a separate copy",
    );
    if (lockedTarball(await readBunLock(work), name, name, version) !== tarballIntegrity) return "bun.lock names other package contents";
    const [installed, copy] = [installedPackageDir(packagesDir, name), installedPackageDir(work, name)];
    const files = await ownFiles(copy);
    if ((await ownFiles(installed)).join("\0") !== files.join("\0")) return "its files are not the ones in the registry's tarball";
    for (const file of files) {
      const [ours, theirs] = await Promise.all([readFile(join(installed, file)), readFile(join(copy, file))]);
      if (!ours.equals(theirs)) return `its file ${file} is not the one in the registry's tarball`;
    }
    return undefined;
  } catch (error) {
    return `it could not be compared with the registry's tarball: ${errorMessage(error)}`;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(ignore("remove the registry copy"));
  }
}

/**
 * Asks the verifier when policy wants provenance. `undefined` when it does not. Under `"require"` anything but a
 * verified result throws `provenance_unverified`. A verified result also needs the installed files to be the ones in
 * the registry's tarball.
 */
export async function checkProvenance(
  installed: { readonly packagesDir: string; readonly name: string; readonly version: string; readonly integrity: string },
  scope: ManifestScope,
  policy: PackagePolicy | undefined,
  verify: VerifyProvenance | undefined,
  location: InstallLocation & { readonly registry?: string | undefined },
): Promise<ProvenanceResult | undefined> {
  if (!wantsProvenance(policy)) return undefined;
  const { name, version, packagesDir } = installed;
  const lock = await readBunLock(packagesDir);
  let result: ProvenanceResult;
  if (verify === undefined) result = { verified: false, reason: "no provenance verifier was given" };
  else if (lock.patched.some((patched) => patched.startsWith(`${name}@`))) {
    result = { verified: false, reason: "Bun patches its files (patchedDependencies in the managed package.json)" };
  } else {
    const tarballIntegrity = lockedTarball(lock, name, name, version);
    try {
      const answer = await verify({
        ...installed,
        dir: installedPackageDir(packagesDir, name),
        ...(tarballIntegrity !== undefined ? { tarballIntegrity } : {}),
      });
      result = {
        verified: answer.verified === true,
        ...(answer.source !== undefined ? { source: plain(answer.source) } : {}),
        ...(answer.reason !== undefined ? { reason: plain(answer.reason) } : {}),
      };
    } catch (error) {
      result = { verified: false, reason: plain(`the verifier failed: ${errorMessage(error)}`) };
    }
    if (result.verified && tarballIntegrity !== undefined) {
      const difference = await differsFromRegistry(installed, tarballIntegrity, scope, location);
      if (difference !== undefined) result = { verified: false, reason: plain(difference) };
    }
  }
  if (!result.verified && policy?.provenance === "require") {
    throw new ManifestError(
      "provenance_unverified",
      `Package ${name} (${scope}) has no verified provenance, and the package policy requires it: ${result.reason ?? "the verifier gave no reason"}.`,
      { scope, package: name, rule: "provenance" },
    );
  }
  return result;
}

/** An installed package moved out of the way. */
export interface SetAside {
  /** What Bun runs with while the package is away: an empty download cache, so only registry bytes can be installed. */
  readonly env: NodeJS.ProcessEnv;
  /**
   * Puts back what was there, removing whatever was installed in its place. `settle` is a Bun step that needs the old
   * copy in place; what that step does to the package is undone, because nobody checked it.
   */
  restore(settle?: () => Promise<unknown>): Promise<void>;
  /** Deletes the old copy and the cache. */
  discard(): Promise<void>;
}

const SET_ASIDE_PREFIX = ".previous-";

/** Deletes what an interrupted run set aside. Call it under the scope lock, before anything is set aside. */
export async function clearSetAside(packagesDir: string): Promise<void> {
  for (const name of await readdir(packagesDir).catch(() => [])) {
    if (name.startsWith(SET_ASIDE_PREFIX)) await rm(join(packagesDir, name), { recursive: true, force: true });
  }
}

/**
 * Moves an installed package out of `node_modules`, so Bun writes the registry's bytes. Bun leaves a directory that
 * already names the right version alone, so a changed copy (committed to a repository, for example) would otherwise be
 * installed on the strength of an attestation for other bytes. Its download cache is not checked either, and a
 * `bunfig.toml` in the managed directory can name one that a repository ships. Refuses a path that leads out of the
 * managed directory.
 */
export async function setInstalledAside(
  packagesDir: string,
  name: string,
  scope: ManifestScope,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SetAside> {
  const target = await resolveContainedPath(installedPackageDir(packagesDir, name), { roots: [packagesDir], final: "nofollow" });
  if (!target.ok) {
    throw new ManifestError(
      "install_failed",
      `Package ${name} (${scope}) cannot be reinstalled: its path leads out of the managed directory (${target.reason}).`,
      { scope, package: name },
    );
  }
  const { path, root, exists } = target;
  const work = join(root, `${SET_ASIDE_PREFIX}${randomBytes(6).toString("hex")}`);
  const parked = join(work, "package");
  await mkdir(work, { mode: 0o700 });
  await writeFile(join(work, ".gitignore"), "*\n");
  if (exists) await rename(path, parked);
  const discard = (): Promise<void> => rm(work, { recursive: true, force: true }).catch(ignore("remove the replaced package copy"));
  return {
    env: { ...env, ...CHECKED_ENV, BUN_INSTALL_CACHE_DIR: join(work, "cache") },
    async restore(settle) {
      const putBack = async (how: (from: string, to: string) => Promise<void>): Promise<void> => {
        await rm(path, { recursive: true, force: true });
        if (!exists) return;
        await mkdir(dirname(path), { recursive: true });
        await how(parked, path);
      };
      try {
        if (settle !== undefined) {
          await putBack((from, to) => cp(from, to, { recursive: true, verbatimSymlinks: true }));
          await settle();
        }
      } finally {
        await putBack(rename);
        await discard();
      }
    },
    discard,
  };
}
