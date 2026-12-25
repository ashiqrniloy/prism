import { relative, sep } from "node:path";
import { lockedTarball, readBunLock } from "./bun-lock.js";
import { ManifestError } from "./errors.js";
import { isInstalledEntry, type ManifestScope } from "./format.js";
import { type ClosurePackage, hashPackageTree, walkPackageClosure } from "./integrity.js";
import { readManifest, scopeDirs } from "./store.js";

export interface SbomOptions {
  /** Default: both scopes. */
  readonly scope?: ManifestScope;
  /** Project root. Default: the current directory. */
  readonly root?: string;
  /** Prism home for the user scope. Default: `$PRISM_HOME`, else `~/.prism`. */
  readonly home?: string;
}

/** One installed package, as a CycloneDX component. */
export interface SbomComponent {
  readonly type: "library";
  /** `<scope>:<install path>`: unique, because one version can be installed twice. */
  readonly "bom-ref": string;
  readonly name: string;
  readonly version?: string;
  readonly purl?: string;
  readonly licenses?: readonly { readonly license: { readonly name: string } }[];
  /** SHA-512 of the registry tarball, from `bun.lock`. Absent for a package that did not come from a registry. */
  readonly hashes?: readonly { readonly alg: "SHA-512"; readonly content: string }[];
  /** `prism:tree-integrity`: Prism's own hash of the installed files. */
  readonly properties: readonly { readonly name: string; readonly value: string }[];
}

/** A CycloneDX 1.6 JSON document. */
export interface SbomDocument {
  readonly bomFormat: "CycloneDX";
  readonly specVersion: "1.6";
  readonly version: 1;
  readonly metadata: { readonly component: { readonly type: "application"; readonly "bom-ref": string; readonly name: string } };
  readonly components: readonly SbomComponent[];
  readonly dependencies: readonly { readonly ref: string; readonly dependsOn: readonly string[] }[];
}

/** A `package.json` can hold a lone surrogate, which `encodeURIComponent` throws on. */
const encode = (text: string): string => encodeURIComponent(Buffer.from(text).toString());

function licenseName(manifest: Record<string, unknown>): string | undefined {
  const legacy = Array.isArray(manifest.licenses) ? manifest.licenses[0] : undefined;
  const value = manifest.license ?? legacy;
  const name = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : value;
  return typeof name === "string" && name !== "" ? name : undefined;
}

/**
 * Lists every installed package of a scope's manifest, with its runtime dependencies, as CycloneDX 1.6. It covers the
 * packages the integrity hash covers, disabled entries included. Imports nothing. An entry that is not installed fails
 * as `package_missing`, unless it is `optional`. It describes what is on disk; `verify` compares that with the manifest.
 */
export async function listSbom(options: SbomOptions = {}): Promise<SbomDocument> {
  const components: SbomComponent[] = [];
  const dependencies: { ref: string; dependsOn: readonly string[] }[] = [];
  const application = `prism-${options.scope === undefined ? "" : `${options.scope}-`}packages`;
  const roots = new Set<string>();

  for (const scope of options.scope === undefined ? (["user", "project"] as const) : [options.scope]) {
    const dirs = scopeDirs({ ...options, scope });
    const { packagesDir } = dirs;
    const path = (dir: string): string => relative(packagesDir, dir).split(sep).join("/");
    const ref = (dir: string): string => `${scope}:${path(dir)}`;
    // By directory: roots share packages, and one root can be listed under several subpaths.
    const installed = new Map<string, ClosurePackage>();
    for (const entry of (await readManifest(dirs))?.packages.filter(isInstalledEntry) ?? []) {
      let closure: ClosurePackage[];
      try {
        closure = await walkPackageClosure(packagesDir, entry.name, scope);
      } catch (error) {
        const absent = error instanceof ManifestError && error.code === "package_missing" && error.dependency === undefined;
        if (absent && entry.optional === true) continue;
        throw error;
      }
      roots.add(ref(closure[0]!.dir));
      for (const pkg of closure) installed.set(pkg.dir, pkg);
    }

    const lock = await readBunLock(packagesDir);
    for (const { name: declared, dir, manifest, dependsOn } of installed.values()) {
      const name = typeof manifest.name === "string" ? manifest.name : declared;
      const version = typeof manifest.version === "string" ? manifest.version : undefined;
      const license = licenseName(manifest);
      const lockKey = path(dir)
        .split(/(?:^|\/)node_modules\//)
        .filter(Boolean)
        .join("/");
      const tarball = version === undefined ? undefined : lockedTarball(lock, lockKey, name, version);
      components.push({
        type: "library",
        "bom-ref": ref(dir),
        name,
        ...(version !== undefined ? { version, purl: `pkg:npm/${name.split("/").map(encode).join("/")}@${encode(version)}` } : {}),
        ...(license !== undefined ? { licenses: [{ license: { name: license } }] } : {}),
        ...(tarball !== undefined
          ? { hashes: [{ alg: "SHA-512", content: Buffer.from(tarball.slice("sha512-".length), "base64").toString("hex") }] }
          : {}),
        properties: [{ name: "prism:tree-integrity", value: await hashPackageTree(dir, { scope, name }) }],
      });
      dependencies.push({ ref: ref(dir), dependsOn: dependsOn.map(ref) });
    }
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: { component: { type: "application", "bom-ref": application, name: application } },
    components,
    dependencies: [{ ref: application, dependsOn: [...roots] }, ...dependencies],
  };
}
