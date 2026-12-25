import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { splitSpecifier } from "../packages/define.js";
import { readBunLock } from "./bun-lock.js";
import { ManifestError } from "./errors.js";
import { isInstalledEntry, type ManifestScope } from "./format.js";
import { BUN_FLAGS, bunStep, ensureManaged, type InstallLocation } from "./install.js";
import { createClosureHashContext, installedPackageDir, settleBounded, verifyInstalled } from "./integrity.js";
import { withScopeLock } from "./lock.js";
import { readInstalledVersion } from "./outdated.js";
import { assertInstalledPolicy, checkPackagePolicy, type PackagePolicy, parsePackagePolicy, policyDenied } from "./policy.js";
import { checkProvenance, clearSetAside, type SetAside, setInstalledAside, type VerifyProvenance } from "./provenance.js";
import { readManifest, scopeDirs } from "./store.js";

export interface RestoreOptions extends InstallLocation {
  /** Resolve and install from Bun's local cache only. */
  readonly offline?: boolean;
  /**
   * The package policy, usually `await readPackagePolicy()`. An enabled, non-optional entry outside it stops the
   * restore as `policy_denied` before Bun runs.
   */
  readonly policy?: PackagePolicy | undefined;
  /**
   * With `policy.provenance: "require"`, called once per npm package after its integrity check. A package that is not
   * verified fails as `provenance_unverified`, and its directory goes back to what it held before. Not called for
   * `"warn"`, which has nobody to tell here.
   */
  readonly verifyProvenance?: VerifyProvenance;
}

export interface RestoreResult {
  readonly name: string;
  readonly scope: ManifestScope;
  readonly status: "restored" | "present";
  readonly integrity: "ok";
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Shared by the API and the CLI, which reports every entry's outcome. */
export async function restoreEntries(options: RestoreOptions) {
  const policy = parsePackagePolicy(options.policy);
  const dirs = scopeDirs(options);
  const { scope, packagesDir } = dirs;
  return withScopeLock(
    dirs,
    async () => {
      const entries = (await readManifest(dirs))?.packages.filter(isInstalledEntry) ?? [];
      if (entries.length === 0) return [];
      const reject = (reason: (name: string) => unknown) =>
        entries.map(({ name }) => ({ name, scope, outcome: { status: "rejected", reason: reason(name) } satisfies PromiseRejectedResult }));

      const refused = new Map<string, ManifestError>();
      for (const entry of entries) {
        if (entry.enabled === false || entry.optional === true) continue;
        const refusal = checkPackagePolicy(entry, policy);
        if (refusal) refused.set(entry.name, policyDenied(entry.name, scope, refusal));
      }
      // One `bun install` restores every root, so one refused entry stops them all.
      const [first] = refused.values();
      if (first) return reject((name) => refused.get(name) ?? first);

      const dependencies = Object.fromEntries(entries.map(({ name, version }) => [splitSpecifier(name).root, version]));
      const present = new Set<string>();
      for (const root of Object.keys(dependencies)) {
        if (await exists(installedPackageDir(packagesDir, root))) present.add(root);
      }
      const asides = new Map<string, SetAside>();
      const strict = policy?.provenance === "require";
      let bun: InstallLocation = options;
      try {
        const hasProject = await ensureManaged(dirs, dependencies);
        await clearSetAside(packagesDir);
        const frozen = hasProject && ((await exists(join(packagesDir, "bun.lock"))) || (await exists(join(packagesDir, "bun.lockb"))));
        if (strict) {
          for (const root of Object.keys(dependencies)) {
            const aside = await setInstalledAside(packagesDir, root, scope, options.env);
            asides.set(root, aside);
            bun = { ...options, env: aside.env };
          }
        }
        await bunStep(
          bun,
          ["install", ...BUN_FLAGS, frozen ? "--frozen-lockfile" : "--save-text-lockfile", ...(options.offline ? ["--offline"] : [])],
          packagesDir,
          scope,
          "bun install",
        );
      } catch (error) {
        for (const aside of asides.values()) await aside.restore();
        return reject(() => error);
      }

      const cache = new Map<string, Promise<string>>();
      const context = createClosureHashContext();
      const lock = await readBunLock(packagesDir);
      const checked = new Map<string, Promise<unknown>>();
      const outcomes = await settleBounded(entries, 4, async (entry): Promise<RestoreResult> => {
        const { name } = entry;
        try {
          await verifyInstalled(entry, packagesDir, scope, { cache, context });
        } catch (error) {
          if (error instanceof ManifestError && error.code === "integrity_mismatch") {
            throw new ManifestError(
              "integrity_mismatch",
              `${error.message} If the registry resolved a different version, run \`prism update ${name}\` to review it.`,
              { scope, package: name, ...(error.dependency === undefined ? {} : { dependency: error.dependency }) },
            );
          }
          throw error;
        }
        // The rest is downloaded, but never loaded.
        if (entry.enabled !== false && entry.optional !== true) await assertInstalledPolicy(packagesDir, name, scope, policy, lock);
        const { root } = splitSpecifier(name);
        if (strict) {
          let check = checked.get(root);
          if (check === undefined) {
            const { integrity } = entry;
            check = readInstalledVersion(packagesDir, root).then((version) =>
              checkProvenance(
                { packagesDir, name: root, version: version ?? "", integrity },
                scope,
                policy,
                options.verifyProvenance,
                options,
              ),
            );
            checked.set(root, check);
          }
          await check;
        }
        return { name, scope, status: present.has(root) ? "present" : "restored", integrity: "ok" };
      });
      for (const [root, aside] of asides) {
        const failed = entries.some(({ name }, index) => splitSpecifier(name).root === root && outcomes[index]?.status === "rejected");
        await (failed ? aside.restore() : aside.discard());
      }
      return entries.map(({ name }, index) => ({ name, scope, outcome: outcomes[index]! }));
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}

/** Restores the managed package tree and verifies each entry without importing package code. */
export async function restore(options: RestoreOptions): Promise<RestoreResult[]> {
  return (await restoreEntries(options)).map(({ outcome }) => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value;
  });
}
