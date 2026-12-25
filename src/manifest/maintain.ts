import type { JsonObject } from "../contracts.js";
import { mergeJson as mergeConfig } from "../json-safe.js";
import type { PackageDefinition } from "../packages/api.js";
import type { Capability } from "../packages/capabilities.js";
import { resolvePackageConfig } from "../packages/config.js";
import { PackageLoadError } from "../packages/errors.js";
import { SLOT_NAMES, type SlotName } from "../slots/index.js";
import { importDefinition } from "./definition.js";
import { type ManifestConfigErrorCode, ManifestError, type PackagePolicyRule } from "./errors.js";
import type { ManifestRecord, ManifestScope, PrismManifestV1 } from "./format.js";
import { createClosureHashContext, verifyInstalled } from "./integrity.js";
import { type ManifestTrustRequest, trustRequest } from "./load.js";
import { withScopeLock } from "./lock.js";
import type { ManifestChange } from "./log.js";
import { type MergedManifest, mergeManifestScopes, type ResolvedManifestEntry } from "./merge.js";
import {
  assertInstalledPolicy,
  assertPackagePolicy,
  checkPackagePolicy,
  type PackagePolicy,
  parsePackagePolicy,
  policyDenied,
  refusedProjectEntries,
} from "./policy.js";
import { EMPTY_MANIFEST, readManifest, readManifestFile, type ScopeDirs, scopeDirs, writeManifest } from "./store.js";

export interface MaintainLocation {
  /** Project root. Default: the current directory. */
  readonly root?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
  /**
   * The package policy, usually `await readPackagePolicy()`. `configure` and `setEnabled(name, true)` refuse a
   * package outside it (`policy_denied`), `verify` and `doctor` report it without importing it, and `list` marks
   * it. Disabling a package and assigning a slot do not check it.
   */
  readonly policy?: PackagePolicy | undefined;
}

export interface MaintainOptions extends MaintainLocation {
  /** The scope whose manifest file is edited. */
  readonly scope: ManifestScope;
  /** Maximum milliseconds to wait for the scope lock before failing with `lock_held`. Default 30,000. */
  readonly lockWaitMs?: number;
  /** Called when the manifest was written but its change log could not be. */
  readonly onWarning?: (message: string) => void;
}

/** One entry of the merged view. Config keys are listed; values never are. */
export interface ListedPackage {
  readonly name: string;
  readonly version: string;
  /** The scope that holds the install. */
  readonly scope: ManifestScope;
  readonly enabled: boolean;
  readonly optional: boolean;
  readonly capabilities: readonly Capability[];
  /** Top-level keys of the entry's merged `config`. */
  readonly configKeys: readonly string[];
  /** The slots this package owns. */
  readonly slots: readonly SlotName[];
  /** The rule that refuses this package, when `policy` was passed and refuses it. */
  readonly refusedBy?: PackagePolicyRule;
}

export interface ListedManifest {
  readonly packages: readonly ListedPackage[];
  readonly slots: Partial<Record<SlotName, string>>;
}

/** What `verify` found wrong with one entry. The message never carries a config value. */
export interface VerifyIssue {
  readonly code: ManifestError["code"];
  readonly message: string;
}

export interface VerifyResult {
  readonly name: string;
  readonly scope: ManifestScope;
  readonly enabled: boolean;
  readonly ok: boolean;
  readonly issues: readonly VerifyIssue[];
  /** `false` when the entry's code was not imported (disabled, refused by policy, or a project entry the host did not trust). */
  readonly configChecked: boolean;
}

export interface VerifyOptions extends MaintainLocation {
  /**
   * Project packages are imported to read their config schema only if this resolves `true`; otherwise they
   * get the integrity check alone. Disabled entries are never imported. Receives the project manifest's
   * trust request when there is one, so a store keyed on its digest can wrap the callback directly.
   */
  readonly trustProject?: (request?: ManifestTrustRequest) => boolean | Promise<boolean>;
}

export interface ConfigureOptions extends MaintainOptions {
  /**
   * Asked before importing an entry installed in project scope (its module runs to read the config schema).
   * Anything but `true` fails as `trust_required` and nothing is imported or written; a throw fails as
   * `trust_failed`. Entries installed in user scope never ask.
   */
  readonly trustProject?: () => boolean | Promise<boolean>;
}

interface Scopes {
  readonly dirs: Record<ManifestScope, ScopeDirs>;
  readonly manifests: Record<ManifestScope, PrismManifestV1 | undefined>;
  readonly projectDigest?: string;
}

async function readScopes(location: MaintainLocation): Promise<Scopes> {
  const where = (scope: ManifestScope) =>
    scopeDirs({
      ...(location.root !== undefined ? { root: location.root } : {}),
      ...(location.home !== undefined ? { home: location.home } : {}),
      scope,
    });
  const dirs = { user: where("user"), project: where("project") };
  const [user, project] = await Promise.all([readManifest(dirs.user), readManifestFile(dirs.project)]);
  return {
    dirs,
    manifests: { user, project: project?.manifest },
    ...(project !== undefined ? { projectDigest: project.digest } : {}),
  };
}

function mergeScopes(dirs: Scopes["dirs"], manifests: Scopes["manifests"]): MergedManifest {
  return mergeManifestScopes({
    user: manifests.user,
    project: manifests.project,
    userPath: dirs.user.manifestPath,
    projectPath: dirs.project.manifestPath,
  });
}

function missing(name: string, scope: ManifestScope): ManifestError {
  return new ManifestError("package_missing", `Package ${name.slice(0, 64)} is not listed in any manifest scope.`, {
    scope,
    package: name,
  });
}

/** Replaces the scope's record for `name`, or appends one. */
function withRecord(manifest: PrismManifestV1, record: ManifestRecord): PrismManifestV1 {
  const index = manifest.packages.findIndex((entry) => entry.name === record.name);
  const packages = index === -1 ? [...manifest.packages, record] : manifest.packages.map((entry, at) => (at === index ? record : entry));
  return { ...manifest, packages };
}

/** Validates the merged result, then writes only the edited scope. A rejected edit leaves the file unchanged. */
async function commit(options: MaintainOptions, scopes: Scopes, next: PrismManifestV1, change: ManifestChange): Promise<MergedManifest> {
  const merged = mergeScopes(scopes.dirs, { ...scopes.manifests, [options.scope]: next });
  await writeManifest(scopes.dirs[options.scope], next, { change, onWarning: options.onWarning });
  return merged;
}

/** Loads the entry's definition for its schema. Runs the module, never `setup`. */
async function definitionOf(entry: ResolvedManifestEntry, scopes: Scopes, policy: PackagePolicy | undefined) {
  const dir = scopes.dirs[entry.scope];
  await verifyInstalled(entry, dir.packagesDir, entry.scope);
  await assertInstalledPolicy(dir.packagesDir, entry.name, entry.scope, policy);
  return importDefinition(dir.packagesDir, entry, entry.scope);
}

function checkConfig(
  definition: Awaited<ReturnType<typeof definitionOf>>,
  entry: {
    readonly name: string;
    readonly config?: JsonObject | undefined;
    readonly scopes?: Readonly<Record<string, "user" | "project">> | undefined;
  },
  scope: ManifestScope,
): void {
  try {
    // Per-key scopes, so a user-scope authority key passes and a project-scope one is refused.
    resolvePackageConfig(definition, { manifest: entry.config ?? {}, ...(entry.scopes ? { manifestScopes: entry.scopes } : {}) });
  } catch (error) {
    if (!(error instanceof PackageLoadError)) throw error;
    const hint = error.code === "config_scope_denied" ? " Set it with --user or in host code." : "";
    throw new ManifestError(error.code as ManifestConfigErrorCode, `${error.message}${hint}`, {
      scope,
      package: entry.name,
      ...(error.path !== undefined ? { field: error.path } : {}),
    });
  }
}

/**
 * Merges `patch` into the entry's `config` in `scope`. The package's definition is imported (its module runs,
 * `setup` does not) and the merged result is validated against its schema, so an unknown key, a schema
 * violation, a literal in an `x-prism-secret` field, or an `x-prism-authority` key set in project scope
 * (`config_scope_denied`) is refused before anything is written. In project
 * scope a package installed only in user scope gets an override entry that carries just the patch. A package
 * installed in project scope is imported only if `trustProject` answers `true` (`trust_required` otherwise).
 */
export async function configure(name: string, patch: JsonObject, options: ConfigureOptions): Promise<void> {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new ManifestError("config_invalid", `Config patch for ${name.slice(0, 64)} must be an object.`, {
      scope: options.scope,
      package: name,
    });
  }
  const policy = parsePackagePolicy(options.policy);
  const targetDirs = scopeDirs(options);
  await withScopeLock(
    targetDirs,
    async () => {
      const scopes = await readScopes(options);
      const current = scopes.manifests[options.scope] ?? EMPTY_MANIFEST;
      const own = current.packages.find((entry) => entry.name === name);
      if (own === undefined && options.scope === "user") throw missing(name, options.scope);
      const before = mergeScopes(scopes.dirs, scopes.manifests).packages.find((entry) => entry.name === name);
      if (before === undefined) throw missing(name, options.scope);
      // Even for a disabled entry: reading the config schema imports the package.
      assertPackagePolicy(before, before.scope, policy);
      if (before.scope === "project") {
        let trusted: boolean;
        try {
          trusted = (await options.trustProject?.()) === true;
        } catch {
          throw new ManifestError("trust_failed", "The host's trustProject callback threw.", { scope: options.scope, package: name });
        }
        if (!trusted) {
          throw new ManifestError("trust_required", `Configuring ${name.slice(0, 64)} imports project code; re-run with --trust-project.`, {
            scope: options.scope,
            package: name,
          });
        }
      }

      const definition = await definitionOf(before, scopes, policy);
      const record: ManifestRecord = { ...(own ?? { name }), config: mergeConfig(own?.config ?? {}, patch) };
      const next = withRecord(current, record);
      const after = mergeScopes(scopes.dirs, { ...scopes.manifests, [options.scope]: next }).packages.find((entry) => entry.name === name);
      checkConfig(definition, { name, config: after?.config, scopes: after?.scopes }, options.scope);
      await commit(options, scopes, next, { op: "config", packages: [{ name }], configKeys: Object.keys(patch) });
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}

/**
 * Sets `enabled` for a package in `scope`. In project scope a package listed only in the user manifest gets an
 * override entry `{ name, enabled }`. Disabling a slot owner fails as `manifest_slot_owner`, and enabling a
 * package outside `policy` fails as `policy_denied`; disabling one is always allowed.
 */
export async function setEnabled(name: string, enabled: boolean, options: MaintainOptions): Promise<void> {
  const policy = parsePackagePolicy(options.policy);
  const targetDirs = scopeDirs(options);
  await withScopeLock(
    targetDirs,
    async () => {
      const scopes = await readScopes(options);
      const current = scopes.manifests[options.scope] ?? EMPTY_MANIFEST;
      const own = current.packages.find((entry) => entry.name === name);
      if (own === undefined) {
        const listed = mergeScopes(scopes.dirs, scopes.manifests).packages.some((entry) => entry.name === name);
        if (!listed || options.scope === "user") throw missing(name, options.scope);
      }
      const next = withRecord(current, { ...(own ?? { name }), enabled });
      if (enabled) {
        const after = mergeScopes(scopes.dirs, { ...scopes.manifests, [options.scope]: next }).packages.find(
          (entry) => entry.name === name,
        );
        if (after) assertPackagePolicy(after, after.scope, policy);
      }
      await commit(options, scopes, next, { op: enabled ? "enable" : "disable", packages: [{ name }] });
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}

/** Points `slot` at `owner` in `scope`, or clears this scope's assignment when `owner` is `null`. */
export async function assignSlot(slot: SlotName, owner: string | null, options: MaintainOptions): Promise<void> {
  if (!SLOT_NAMES.includes(slot)) {
    throw new ManifestError("manifest_invalid", `Unknown slot ${String(slot).slice(0, 64)}; expected one of ${SLOT_NAMES.join(", ")}.`, {
      scope: options.scope,
      field: `/slots/${String(slot).slice(0, 64)}`,
    });
  }
  const targetDirs = scopeDirs(options);
  await withScopeLock(
    targetDirs,
    async () => {
      const scopes = await readScopes(options);
      const current = scopes.manifests[options.scope] ?? EMPTY_MANIFEST;
      const slots: Partial<Record<SlotName, string>> = { ...current.slots };
      if (owner === null) delete slots[slot];
      else slots[slot] = owner;
      const { slots: _drop, ...rest } = current;
      // The merge checks that `owner` is a listed, enabled entry of the merged view, not only of this file.
      await commit(options, scopes, Object.keys(slots).length > 0 ? { ...rest, slots } : rest, {
        op: "slot",
        slot,
        ...(owner !== null ? { packages: [{ name: owner }] } : {}),
      });
    },
    options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {},
  );
}

/**
 * The merged view. Imports nothing and reads no package file. Config keys are listed, never values. An entry
 * outside `policy` is still listed, with `refusedBy`.
 */
export async function list(location: MaintainLocation = {}): Promise<ListedManifest> {
  const policy = parsePackagePolicy(location.policy);
  const scopes = await readScopes(location);
  const merged = mergeScopes(scopes.dirs, scopes.manifests);
  return {
    slots: merged.slots,
    packages: merged.packages.map((entry) => {
      const refusal = checkPackagePolicy(entry, policy);
      return {
        name: entry.name,
        version: entry.version,
        scope: entry.scope,
        enabled: entry.enabled,
        optional: entry.optional,
        capabilities: entry.capabilities,
        configKeys: Object.keys(entry.config ?? {}),
        slots: (Object.entries(merged.slots) as [SlotName, string][]).filter(([, owner]) => owner === entry.name).map(([slot]) => slot),
        ...(refusal ? { refusedBy: refusal.rule } : {}),
      };
    }),
  };
}

function issueOf(error: unknown): VerifyIssue {
  if (error instanceof ManifestError) return { code: error.code, message: error.message };
  throw error;
}

export interface VerifiedEntryDefinition {
  readonly entry: ResolvedManifestEntry;
  readonly definition: PackageDefinition<any>;
}

/**
 * Internal counterpart to `verify` that also returns the imported definitions for enabled entries
 * whose code was allowed to run. Used by `doctor` to inspect `requires.api` and secret schema fields
 * without double-hashing or double-importing.
 */
export async function verifyWithDefinitions(
  options: VerifyOptions = {},
): Promise<{ readonly results: VerifyResult[]; readonly definitions: readonly VerifiedEntryDefinition[] }> {
  const policy = parsePackagePolicy(options.policy);
  const scopes = await readScopes(options);
  const merged = mergeScopes(scopes.dirs, scopes.manifests);
  const project = scopes.manifests.project;
  const request =
    project !== undefined && scopes.projectDigest !== undefined
      ? trustRequest(
          project,
          scopes.manifests.user,
          scopes.dirs.project.manifestPath,
          scopes.projectDigest,
          refusedProjectEntries(project, scopes.manifests.user, policy),
        )
      : undefined;
  let projectTrusted: boolean | undefined;
  const trusted = async (): Promise<boolean> => {
    if (projectTrusted === undefined) {
      try {
        projectTrusted = (await options.trustProject?.(request)) === true;
      } catch {
        projectTrusted = false;
      }
    }
    return projectTrusted;
  };

  const results: VerifyResult[] = [];
  const definitions: VerifiedEntryDefinition[] = [];
  const cache = new Map<string, Promise<string>>();
  const context = createClosureHashContext();
  for (const entry of merged.packages) {
    const issues: VerifyIssue[] = [];
    let configChecked = false;
    // The same entries `loadManifest` would refuse: a disabled one is outside policy but never loads.
    const refusal = entry.enabled ? checkPackagePolicy(entry, policy) : undefined;
    if (refusal) issues.push(issueOf(policyDenied(entry.name, entry.scope, refusal)));
    try {
      await verifyInstalled(entry, scopes.dirs[entry.scope].packagesDir, entry.scope, { cache, context });
      if (entry.enabled && !refusal) await assertInstalledPolicy(scopes.dirs[entry.scope].packagesDir, entry.name, entry.scope, policy);
      if (entry.enabled && !refusal && (entry.scope === "user" || (await trusted()))) {
        configChecked = true;
        const definition = await importDefinition(scopes.dirs[entry.scope].packagesDir, entry, entry.scope);
        definitions.push({ entry, definition });
        const declared = definition.capabilities ?? [];
        if (declared.length !== entry.capabilities.length || !entry.capabilities.every((capability) => declared.includes(capability))) {
          issues.push({
            code: "capabilities_drift",
            message: `Package ${entry.name} (${entry.scope}) declares different capabilities than the manifest recorded.`,
          });
        }
        checkConfig(definition, entry, entry.scope);
      }
    } catch (error) {
      issues.push(issueOf(error));
    }
    results.push({ name: entry.name, scope: entry.scope, enabled: entry.enabled, ok: issues.length === 0, issues, configChecked });
  }
  return { results, definitions };
}

/**
 * Re-checks every entry of the merged view: the installed tree against its hash, then (for enabled entries
 * whose code may run) the capabilities and the config against the package's schema. An enabled entry outside
 * `policy` is reported as `policy_denied` and never imported. One entry's failure
 * does not stop the rest. A manifest that does not parse or merge still throws.
 */
export async function verify(options: VerifyOptions = {}): Promise<VerifyResult[]> {
  return (await verifyWithDefinitions(options)).results;
}
