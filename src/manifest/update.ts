import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Capability } from "../packages/capabilities.js";
import { MODULE_SPECIFIER, splitSpecifier } from "../packages/define.js";
import { parseRange, parseVersion, satisfies } from "../packages/semver.js";
import { ignore } from "../util/ignore.js";
import { readBunLock } from "./bun-lock.js";
import { ManifestError } from "./errors.js";
import { isInstalledEntry, type ManifestEntry, type ManifestRecord, type ManifestScope, type PrismManifestV1 } from "./format.js";
import { assertRange, BUN_FLAGS, bunStep, ensureManaged, type InstallLocation, reviewImport } from "./install.js";
import { hashPackageClosure } from "./integrity.js";
import { withScopeLock } from "./lock.js";
import type { ManifestLogPackage } from "./log.js";
import { fetchRegistryMetadata, highestSatisfying, readInstalledVersion, resolveRegistryUrl } from "./outdated.js";
import { assertInstalledPolicy, assertPackagePolicy, type PackagePolicy, parsePackagePolicy } from "./policy.js";
import {
  checkProvenance,
  clearSetAside,
  type ProvenanceResult,
  type SetAside,
  setInstalledAside,
  type VerifyProvenance,
  wantsProvenance,
} from "./provenance.js";
import { readManifest, type ScopeDirs, scopeDirs, writeManifest } from "./store.js";

/** Recorded or staged state of one manifest entry for update review. */
export interface UpdateSnapshot {
  /** Installed package version (or recorded range if not yet installed on disk). */
  readonly version: string;
  /** The semver range recorded in the manifest. */
  readonly range: string;
  /** Closure SRI `sha512-...` hash. */
  readonly integrity: string;
  /** Capabilities declared by the package definition. */
  readonly capabilities: readonly Capability[];
}

/** Diff shown to `UpdateOptions.review` before anything in the live managed directory or manifest changes. */
export interface UpdateReview {
  readonly name: string;
  readonly scope: ManifestScope;
  readonly from: UpdateSnapshot;
  readonly to: UpdateSnapshot;
  readonly addedCapabilities: readonly Capability[];
  readonly removedCapabilities: readonly Capability[];
  /** The verifier's answer for the new version, when `policy` asks for one. */
  readonly provenance?: ProvenanceResult;
}

export interface UpdateOptions extends InstallLocation {
  /** Target semver range or version to update to (requires a named package). */
  readonly to?: string;
  /**
   * Called after staging, hashing, and reviewing the candidate in the scrubbed child process, and before
   * anything in the live managed directory or manifest changes. Returning `false` declines the update.
   */
  readonly review: (change: UpdateReview) => boolean | Promise<boolean>;
  /** Local tarball or directory supplying the candidate version (requires a named package). */
  readonly packFrom?: string;
  /** Resolves a relative `packFrom` path. Default: the current directory. */
  readonly cwd?: string;
  /** Registry base URL override. */
  readonly registry?: string;
  /** Allow plaintext loopback HTTP registries (for local mirrors or tests). Default `false`. */
  readonly allowLoopback?: boolean;
  /** Signal cancelling registry metadata requests. */
  readonly signal?: AbortSignal;
  /**
   * The package policy, usually `await readPackagePolicy()`. A package outside it, or an update whose new
   * capabilities pass the ceiling, throws `policy_denied` and leaves the live tree and manifest untouched.
   */
  readonly policy?: PackagePolicy | undefined;
  /** As in `InstallOptions`, for each new version: called on the staged copy, before it is imported or reviewed. */
  readonly verifyProvenance?: VerifyProvenance;
}

export interface UpdateResult {
  readonly name: string;
  readonly scope: ManifestScope;
  readonly status: "updated" | "up_to_date" | "declined";
  readonly from: UpdateSnapshot;
  readonly to: UpdateSnapshot;
  readonly addedCapabilities: readonly Capability[];
  readonly removedCapabilities: readonly Capability[];
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function diffCapabilities(
  from: readonly Capability[],
  to: readonly Capability[],
): { readonly added: readonly Capability[]; readonly removed: readonly Capability[] } {
  const fromSet = new Set(from);
  const toSet = new Set(to);
  return {
    added: to.filter((cap) => !fromSet.has(cap)),
    removed: from.filter((cap) => !toSet.has(cap)),
  };
}

interface StagingSnapshot {
  readonly path: string;
  readonly bytes: Buffer | undefined;
}

async function snapshotManagedFiles(dir: string): Promise<StagingSnapshot[]> {
  return Promise.all(
    ["package.json", "bun.lock", "bun.lockb"].map(async (file) => {
      const path = join(dir, file);
      try {
        return { path, bytes: await readFile(path) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { path, bytes: undefined };
      }
    }),
  );
}

async function restoreStagingSnapshot(
  dir: string,
  snapshots: readonly StagingSnapshot[],
  options: UpdateOptions,
  scope: ManifestScope,
  aside: SetAside | undefined,
): Promise<void> {
  for (const { path, bytes } of snapshots) {
    if (bytes === undefined) await rm(path, { force: true });
    else await writeFile(path, bytes, { mode: 0o600 });
  }
  const settle = () =>
    bunStep(
      options,
      ["install", ...BUN_FLAGS, ...(options.registry !== undefined ? ["--registry", options.registry] : [])],
      dir,
      scope,
      "bun install staging rollback",
    );
  await (aside === undefined ? settle() : aside.restore(settle));
}

async function preparePackSpec(packFrom: string, stagingDir: string, options: UpdateOptions, scope: ManifestScope): Promise<string> {
  const target = resolve(options.cwd ?? process.cwd(), packFrom);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(target);
  } catch {
    throw new ManifestError("install_failed", `packFrom path ${packFrom.slice(0, 120)} does not exist.`, { scope });
  }
  if (!info.isDirectory()) return `file:${target}`;
  const tarballs = join(stagingDir, ".tarballs");
  await mkdir(tarballs, { recursive: true, mode: 0o700 });
  const filename = `pack-${randomBytes(6).toString("hex")}.tgz`;
  await bunStep(
    options,
    ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", join(tarballs, filename)],
    target,
    scope,
    "bun pm pack",
  );
  // Relative to `stagingDir` so it remains valid after `stagingDir` is swapped into `dirs.packagesDir`.
  return `file:.tarballs/${filename}`;
}

interface RootGroup {
  readonly root: string;
  readonly range: string;
  readonly targetEntries: ManifestEntry[];
  readonly allEntries: ManifestEntry[];
}

function groupRoots(manifest: PrismManifestV1, name: string | undefined, scope: ManifestScope): RootGroup[] {
  const installed = manifest.packages.filter(isInstalledEntry);
  let targeted: ManifestEntry[];
  if (name !== undefined) {
    if (typeof name !== "string" || !MODULE_SPECIFIER.test(name)) {
      throw new ManifestError("install_failed", "The package name is not a valid module specifier.", { scope });
    }
    targeted = installed.filter((entry) => entry.name === name || splitSpecifier(entry.name).root === name);
    if (targeted.length === 0) {
      throw new ManifestError("package_missing", `Package ${name.slice(0, 64)} is not installed in the ${scope} manifest.`, {
        scope,
        package: name,
      });
    }
  } else {
    targeted = installed;
  }

  const groups = new Map<string, RootGroup>();
  for (const entry of targeted) {
    const { root } = splitSpecifier(entry.name);
    const existing = groups.get(root);
    if (existing) {
      existing.targetEntries.push(entry);
    } else {
      const allEntries = installed.filter((candidate) => splitSpecifier(candidate.name).root === root);
      groups.set(root, { root, range: entry.version, targetEntries: [entry], allEntries });
    }
  }
  return [...groups.values()];
}

/**
 * Stages candidate updates into a copy of the scope's managed directory, hashes each candidate closure,
 * imports each definition in the scrubbed review child, and passes the version/integrity/capability diff
 * to `options.review` before anything in the live managed directory or manifest changes. Accepted roots
 * swap in atomically under the scope lock; declined updates leave the live directory and manifest untouched.
 */
export async function update(name: string | undefined, options: UpdateOptions): Promise<UpdateResult[]> {
  const dirs = scopeDirs(options);
  const { scope } = dirs;
  if (name === undefined && options.to !== undefined) {
    throw new ManifestError("install_failed", "--to requires a package name.", { scope });
  }
  if (name === undefined && options.packFrom !== undefined) {
    throw new ManifestError("install_failed", "packFrom requires a package name.", { scope });
  }
  if (options.to !== undefined) assertRange(options.to, scope);
  const policy = parsePackagePolicy(options.policy);

  return withScopeLock(
    dirs,
    async () => {
      const manifest = await readManifest(dirs);
      if (manifest === undefined) {
        if (name !== undefined) {
          throw new ManifestError("package_missing", `Package ${name.slice(0, 64)} is not installed in the ${scope} manifest.`, {
            scope,
            package: name,
          });
        }
        return [];
      }

      const groups = groupRoots(manifest, name, scope);
      if (groups.length === 0) return [];
      // Names only: the new version may drop a capability. Siblings too, because the review below imports each one.
      for (const group of groups) for (const { name } of group.allEntries) assertPackagePolicy({ name }, scope, policy);

      // Plan each root: read current installed version and resolve candidate target from the registry (unless packFrom).
      interface PlannedRoot {
        readonly group: RootGroup;
        readonly fromInstalled?: string;
        readonly wanted?: string;
        readonly registry?: string;
        readonly targetRange: string;
        readonly upToDate: boolean;
      }

      const plans: PlannedRoot[] = [];
      for (const group of groups) {
        const fromInstalled = await readInstalledVersion(dirs.packagesDir, group.root);
        const targetRange = options.to ?? group.range;
        if (options.packFrom !== undefined) {
          plans.push({ group, ...(fromInstalled !== undefined ? { fromInstalled } : {}), targetRange, upToDate: false });
          continue;
        }
        const registry = await resolveRegistryUrl(dirs.packagesDir, group.root, {
          ...(options.registry !== undefined ? { registry: options.registry } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
        });
        const metadata = await fetchRegistryMetadata(group.root, registry, {
          scope,
          ...(options.allowLoopback !== undefined ? { allowLoopback: options.allowLoopback } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        const wanted = highestSatisfying(metadata.versions, targetRange);
        if (wanted === undefined) {
          throw new ManifestError("install_failed", `No published version of ${group.root} satisfies ${targetRange}.`, {
            scope,
            package: group.root,
          });
        }
        const upToDate = fromInstalled !== undefined && wanted === fromInstalled && targetRange === group.range;
        plans.push({
          group,
          ...(fromInstalled !== undefined ? { fromInstalled } : {}),
          wanted,
          registry,
          targetRange,
          upToDate,
        });
      }

      const results: UpdateResult[] = [];
      const toStage = plans.filter((plan) => !plan.upToDate);
      if (toStage.length === 0) {
        for (const plan of plans) {
          for (const entry of plan.group.targetEntries) {
            const snapshot: UpdateSnapshot = {
              version: plan.fromInstalled ?? entry.version,
              range: entry.version,
              integrity: entry.integrity,
              capabilities: entry.capabilities,
            };
            results.push({
              name: entry.name,
              scope,
              status: "up_to_date",
              from: snapshot,
              to: snapshot,
              addedCapabilities: [],
              removedCapabilities: [],
            });
          }
        }
        return results;
      }

      // Stage ONE copy of the managed directory on the same filesystem so swap is a rename.
      const stagingDir = join(dirs.base, `.packages.stage.${process.pid}.${randomBytes(6).toString("hex")}`);
      const stagingDirs: ScopeDirs = { ...dirs, packagesDir: stagingDir };
      const updatedEntries = new Map<string, ManifestEntry>();
      const changed: ManifestLogPackage[] = [];
      let anyAccepted = false;

      try {
        if (await pathExists(dirs.packagesDir)) {
          await clearSetAside(dirs.packagesDir);
          await cp(dirs.packagesDir, stagingDir, { recursive: true, verbatimSymlinks: true });
        }
        const allDeps = Object.fromEntries(
          manifest.packages.filter(isInstalledEntry).map((entry) => [splitSpecifier(entry.name).root, entry.version]),
        );
        await ensureManaged(stagingDirs, allDeps);

        let stagedCount = 0;
        for (const plan of plans) {
          if (plan.upToDate) {
            for (const entry of plan.group.targetEntries) {
              const snapshot: UpdateSnapshot = {
                version: plan.fromInstalled ?? entry.version,
                range: entry.version,
                integrity: entry.integrity,
                capabilities: entry.capabilities,
              };
              results.push({
                name: entry.name,
                scope,
                status: "up_to_date",
                from: snapshot,
                to: snapshot,
                addedCapabilities: [],
                removedCapabilities: [],
              });
            }
            continue;
          }

          stagedCount += 1;
          const remainingAfter = toStage.length - stagedCount;
          const snapshots = remainingAfter > 0 || anyAccepted ? await snapshotManagedFiles(stagingDir) : undefined;

          const addSpec =
            options.packFrom !== undefined
              ? await preparePackSpec(options.packFrom, stagingDir, options, scope)
              : `${plan.group.root}@${plan.wanted!}`;

          const addArgs = [
            "add",
            ...BUN_FLAGS,
            ...(options.packFrom === undefined ? ["--no-cache"] : []),
            ...(options.registry !== undefined ? ["--registry", options.registry] : []),
            addSpec,
          ];
          // Not put back on failure: the whole staged copy is thrown away then.
          const aside = wantsProvenance(policy) ? await setInstalledAside(stagingDir, plan.group.root, scope, options.env) : undefined;
          const checked = aside === undefined ? options : { ...options, env: aside.env };
          await bunStep(checked, addArgs, stagingDir, scope, "bun add");

          const newInstalled = await readInstalledVersion(stagingDir, plan.group.root);
          if (newInstalled === undefined) {
            throw new ManifestError("install_failed", `Updated package ${plan.group.root} has no version.`, {
              scope,
              package: plan.group.root,
            });
          }
          const newIntegrity = await hashPackageClosure(stagingDir, plan.group.root, scope);
          const provenance = await checkProvenance(
            { packagesDir: stagingDir, name: plan.group.root, version: newInstalled, integrity: newIntegrity },
            scope,
            policy,
            options.verifyProvenance,
            options,
          );
          await assertInstalledPolicy(stagingDir, plan.group.root, scope, policy, await readBunLock(stagingDir));
          const parsedNew = parseVersion(newInstalled);
          const newRange =
            options.to !== undefined
              ? options.to
              : parsedNew !== undefined && satisfies(parsedNew, parseRange(plan.group.range))
                ? plan.group.range
                : newInstalled.includes("-")
                  ? newInstalled
                  : `^${newInstalled}`;

          const reviewedAll: Array<{
            readonly entry: ManifestEntry;
            readonly isTarget: boolean;
            readonly from: UpdateSnapshot;
            readonly to: UpdateSnapshot;
            readonly added: readonly Capability[];
            readonly removed: readonly Capability[];
          }> = [];
          const targetNames = new Set(plan.group.targetEntries.map((entry) => entry.name));

          for (const entry of plan.group.allEntries) {
            const definition = await reviewImport(options, stagingDir, { name: entry.name, integrity: newIntegrity }, scope);
            const toCapabilities = [...definition.capabilities] as Capability[];
            assertPackagePolicy({ name: entry.name, capabilities: toCapabilities }, scope, policy);
            const from: UpdateSnapshot = {
              version: plan.fromInstalled ?? entry.version,
              range: entry.version,
              integrity: entry.integrity,
              capabilities: entry.capabilities,
            };
            const to: UpdateSnapshot = {
              version: newInstalled,
              range: newRange,
              integrity: newIntegrity,
              capabilities: toCapabilities,
            };
            const { added, removed } = diffCapabilities(entry.capabilities, toCapabilities);
            reviewedAll.push({ entry, isTarget: targetNames.has(entry.name), from, to, added, removed });
          }

          // Review every target entry, plus any sibling whose capabilities changed so no capability slips by unreviewed.
          let accepted = true;
          for (const item of reviewedAll) {
            if (!item.isTarget && item.added.length === 0 && item.removed.length === 0) continue;
            const ok = await options.review({
              name: item.entry.name,
              scope,
              from: item.from,
              to: item.to,
              addedCapabilities: item.added,
              removedCapabilities: item.removed,
              ...(provenance !== undefined ? { provenance } : {}),
            });
            if (ok !== true) {
              accepted = false;
              break;
            }
          }

          if (!accepted) {
            if (snapshots !== undefined && (remainingAfter > 0 || anyAccepted)) {
              await restoreStagingSnapshot(stagingDir, snapshots, checked, scope, aside);
            }
            for (const item of reviewedAll) {
              if (!item.isTarget) continue;
              results.push({
                name: item.entry.name,
                scope,
                status: "declined",
                from: item.from,
                to: item.to,
                addedCapabilities: item.added,
                removedCapabilities: item.removed,
              });
            }
            continue;
          }

          anyAccepted = true;
          await aside?.discard();
          const source = provenance?.verified === true ? provenance.source : undefined;
          for (const item of reviewedAll) {
            changed.push({
              name: item.entry.name,
              version: item.to.version,
              capabilities: item.to.capabilities,
              ...(source !== undefined ? { source } : {}),
            });
            updatedEntries.set(item.entry.name, {
              ...item.entry,
              version: item.to.range,
              integrity: item.to.integrity,
              capabilities: item.to.capabilities,
            });
            if (!item.isTarget) continue;
            results.push({
              name: item.entry.name,
              scope,
              status: "updated",
              from: item.from,
              to: item.to,
              addedCapabilities: item.added,
              removedCapabilities: item.removed,
            });
          }
        }

        if (anyAccepted) {
          const packages: ManifestRecord[] = manifest.packages.map((record) => updatedEntries.get(record.name) ?? record);
          const nextManifest: PrismManifestV1 = { ...manifest, packages };
          const backupDir = join(dirs.base, `.packages.old.${process.pid}.${randomBytes(6).toString("hex")}`);
          let movedOld = false;
          try {
            if (await pathExists(dirs.packagesDir)) {
              await rename(dirs.packagesDir, backupDir);
              movedOld = true;
            }
            await rename(stagingDir, dirs.packagesDir);
            await writeManifest(dirs, nextManifest, { change: { op: "update", packages: changed }, onWarning: options.onWarning });
          } catch (error) {
            if (movedOld) {
              await rm(dirs.packagesDir, { recursive: true, force: true }).catch(ignore("rollback failed swap directory"));
              await rename(backupDir, dirs.packagesDir).catch(ignore("restore backup managed directory"));
            }
            throw error;
          } finally {
            await rm(backupDir, { recursive: true, force: true }).catch(ignore("remove backup managed directory"));
          }
        }

        return results;
      } finally {
        await rm(stagingDir, { recursive: true, force: true }).catch(ignore("remove staging managed directory"));
      }
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}
