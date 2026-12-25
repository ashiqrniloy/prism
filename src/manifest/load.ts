import type { PackageInput } from "../packages/api.js";
import type { Capability } from "../packages/capabilities.js";
import { bindManifestInstance, definePackage } from "../packages/define.js";
import { KERNEL_API_LEVEL } from "../version.js";
import { importDefinition } from "./definition.js";
import { ManifestError } from "./errors.js";
import type { ManifestScope, PrismManifestV1 } from "./format.js";
import { createClosureHashContext, settleBounded, verifyInstalled } from "./integrity.js";
import { mergeManifestScopes, type ResolvedManifestEntry } from "./merge.js";
import {
  allowedSlots,
  assertInstalledPolicy,
  checkPackagePolicy,
  type PackagePolicy,
  parsePackagePolicy,
  policyDenied,
  type RefusedProjectEntry,
  refusedProjectEntries,
} from "./policy.js";
import { readManifest, readManifestFile, type ScopeDirs, scopeDirs } from "./store.js";

/** One project manifest entry as the trust callback sees it. Never a config value. */
export interface ManifestTrustPackage {
  readonly name: string;
  /**
   * `override` when the user scope installs this package (the project entry changes it), `install` when the
   * project brings it.
   */
  readonly kind: "install" | "override";
  /** The version that would load: the project entry's own install, else the user entry's. */
  readonly version: string;
  /** The capabilities that would load, from the same entry as `version`. */
  readonly capabilities: readonly Capability[];
  /** The top-level config keys the project entry sets: names only. */
  readonly configKeys: readonly string[];
  /** Set only when the project entry sets `enabled`. */
  readonly enabled?: boolean;
  /** Set only when the project entry sets `optional`. */
  readonly optional?: boolean;
}

/**
 * What the host's trust callback sees: what the project manifest installs, overrides, disables, reconfigures
 * (key names only) and which slots it assigns. Never config values.
 */
export interface ManifestTrustRequest {
  /** The project manifest file. */
  readonly path: string;
  /** `sha256-<hex>` of the project manifest bytes that load; a host can key a persisted answer on it. */
  readonly digest: string;
  readonly packages: readonly ManifestTrustPackage[];
  /** Slot assignments the project manifest sets (slot → package name). */
  readonly slots: Readonly<Record<string, string>>;
}

export interface LoadManifestOptions {
  /** Project root. Default: the current directory. */
  readonly root?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
  /** Scopes to read. Default: both. */
  readonly scopes?: readonly ManifestScope[];
  /**
   * Called with the project manifest's packages before any project code is imported. The project scope
   * loads only if this resolves `true`. With no callback, or any other answer, it is skipped. A throw
   * fails the load as `trust_failed`.
   */
  readonly trustProject?: (request: ManifestTrustRequest) => boolean | Promise<boolean>;
  /**
   * The package policy. An enabled entry outside it fails the load as `policy_denied` before `trustProject` is
   * asked and before any import; an `optional` one is skipped with a status note. Pass
   * `await readPackagePolicy()` to apply the user's `policy.json`: `loadManifest` never reads it by itself.
   */
  readonly policy?: PackagePolicy | undefined;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && new Set(a).size === new Set(b).size && a.every((value) => b.includes(value));
}

/**
 * The trust request for a project manifest: each entry as it would load, and what it changes. An entry policy
 * already refused, and any slot it would own, is left out. Module-internal.
 */
export function trustRequest(
  project: PrismManifestV1,
  user: PrismManifestV1 | undefined,
  path: string,
  digest: string,
  refused: ReadonlyMap<string, RefusedProjectEntry>,
): ManifestTrustRequest {
  return {
    path,
    digest,
    packages: project.packages
      .filter((record) => !refused.has(record.name))
      .map((record) => {
        const base = user?.packages.find((entry) => entry.name === record.name);
        const source = record.version !== undefined ? record : base;
        return {
          name: record.name,
          kind: base ? "override" : "install",
          version: source?.version ?? "",
          capabilities: [...(source?.capabilities ?? [])],
          configKeys: Object.keys(record.config ?? {}),
          ...(record.enabled !== undefined ? { enabled: record.enabled } : {}),
          ...(record.optional !== undefined ? { optional: record.optional } : {}),
        };
      }),
    slots: allowedSlots(project, refused) as Record<string, string>,
  };
}

/**
 * A stand-in for an `optional` package that is not installed or that policy refuses. Its `setup` throws, so the
 * loader records it as skipped with a status note and `agent.inspect()` lists it, instead of the load failing.
 */
function skippedStub(entry: ResolvedManifestEntry, description: string, message: string) {
  return definePackage({
    name: entry.name,
    version: "0.0.0",
    description,
    requires: { api: KERNEL_API_LEVEL },
    setup() {
      throw new Error(message);
    },
  });
}

/**
 * Reads the user and project manifests, merges them, and returns every enabled entry as a package
 * instance (roadmap §2.7). The order is: read, check policy, ask about the project, merge, drop disabled,
 * check policy again, verify the installed tree, then import. The project scope is parsed first (parsing
 * imports nothing) so the host can be asked about it, and its packages are imported only after it says yes.
 *
 * Fails closed with a `ManifestError`: `integrity_mismatch`, `capabilities_drift`, `package_missing`
 * (unless the entry is `optional`, which is skipped with a status note), `not_a_package`, `import_failed`,
 * `trust_failed`, `policy_denied` (skipped when `optional`), `policy_invalid`, and the parse and merge codes.
 */
export async function loadManifest(options: LoadManifestOptions = {}): Promise<PackageInput[]> {
  const policy = parsePackagePolicy(options.policy);
  const scopes = options.scopes ?? ["user", "project"];
  const dirs: Partial<Record<ManifestScope, ScopeDirs>> = {};
  for (const scope of scopes)
    dirs[scope] = scopeDirs({
      scope,
      ...(options.root !== undefined ? { root: options.root } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
    });

  const user = dirs.user ? await readManifest(dirs.user) : undefined;
  const projectFile = dirs.project ? await readManifestFile(dirs.project) : undefined;
  let project = projectFile?.manifest;

  if (project && projectFile && dirs.project) {
    let trusted = false;
    if (options.trustProject) {
      // Before the question, so nobody is asked to trust what policy refuses. With no callback the project is skipped anyway.
      const refused = refusedProjectEntries(project, user, policy);
      for (const { error, optional } of refused.values()) if (!optional) throw error;
      const request = trustRequest(project, user, dirs.project.manifestPath, projectFile.digest, refused);
      // What was not shown must not take effect: a refused optional package keeps no slot, so the user's assignment stands.
      project = { ...project, slots: allowedSlots(project, refused) };
      try {
        trusted = (await options.trustProject(request)) === true;
      } catch {
        // The callback's message is not forwarded: it is host code and may quote anything.
        throw new ManifestError(
          "trust_failed",
          `The trustProject callback threw for ${dirs.project.manifestPath}; the project manifest was not loaded.`,
          {
            scope: "project",
            path: dirs.project.manifestPath,
          },
        );
      }
    }
    if (!trusted) project = undefined;
  }

  const merged = mergeManifestScopes({
    user,
    project,
    ...(dirs.user ? { userPath: dirs.user.manifestPath } : {}),
    ...(dirs.project ? { projectPath: dirs.project.manifestPath } : {}),
  });

  const inputs: PackageInput[] = [];
  const cache = new Map<string, Promise<string>>();
  const context = createClosureHashContext();
  const enabled = merged.packages.filter((entry) => entry.enabled && dirs[entry.scope] !== undefined);
  // The authoritative check: every entry that would load, in both scopes, before a file of it is read.
  const skipped = new Map<string, ManifestError>();
  for (const entry of enabled) {
    const refusal = checkPackagePolicy(entry, policy);
    if (refusal === undefined) continue;
    const error = policyDenied(entry.name, entry.scope, refusal);
    if (!entry.optional) throw error;
    skipped.set(entry.name, error);
  }
  const entries = enabled.filter((entry) => !skipped.has(entry.name));
  // Verification runs up to DEFAULT_CLOSURE_HASH_CONCURRENCY roots at once over one tree memo; imports below stay serial, in manifest order.
  const verified = await settleBounded(entries, context.concurrency, async (entry) => {
    const { packagesDir } = dirs[entry.scope] as ScopeDirs;
    await verifyInstalled(entry, packagesDir, entry.scope, { cache, context });
    await assertInstalledPolicy(packagesDir, entry.name, entry.scope, policy);
  });
  let index = 0;
  for (const entry of enabled) {
    const scopeDir = dirs[entry.scope] as ScopeDirs;
    const source = {
      kind: "manifest" as const,
      scope: entry.scope,
      assigns: Object.entries(merged.slots)
        .filter(([, owner]) => owner === entry.name)
        .map(([slot]) => slot as never),
      ...(entry.scopes !== undefined ? { scopes: entry.scopes } : {}),
    };
    const skip = (description: string, message: string) =>
      inputs.push(
        bindManifestInstance(skippedStub(entry, description, message), undefined, { optional: true, source: { ...source, assigns: [] } }),
      );
    const denied = skipped.get(entry.name);
    if (denied) {
      skip("Refused by the package policy.", denied.message);
      continue;
    }
    const outcome = verified[index++] as PromiseSettledResult<void>;
    if (outcome.status === "rejected") {
      const error = outcome.reason as unknown;
      if (error instanceof ManifestError && error.code === "package_missing" && entry.optional) {
        skip("Not installed.", error.message);
        continue;
      }
      if (error instanceof ManifestError && error.code === "policy_denied" && entry.optional) {
        skip("Refused by the package policy.", error.message);
        continue;
      }
      throw error;
    }
    const definition = await importDefinition(scopeDir.packagesDir, entry, entry.scope);
    if (!sameSet(entry.capabilities, definition.capabilities ?? [])) {
      throw new ManifestError(
        "capabilities_drift",
        `Package ${entry.name} (${entry.scope}) declares different capabilities than the manifest recorded; reinstall it to accept the change.`,
        { scope: entry.scope, package: entry.name },
      );
    }
    inputs.push(bindManifestInstance(definition, entry.config, { optional: entry.optional, source }));
  }
  return inputs;
}
