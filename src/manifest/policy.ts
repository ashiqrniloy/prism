import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CAPABILITIES, type Capability } from "../packages/capabilities.js";
import { MODULE_SPECIFIER, splitSpecifier } from "../packages/define.js";
import { type JsonSchema, validateJsonSchema } from "../packages/schema.js";
import { ignore } from "../util/ignore.js";
import { type BunLock } from "./bun-lock.js";
import { ManifestError, type PackagePolicyRule } from "./errors.js";
import { isInstalledEntry, type ManifestScope, type PrismManifestV1 } from "./format.js";
import { installedPackageDir } from "./integrity.js";
import { resolveUserHome } from "./store.js";

/**
 * Which packages a manifest may load, and what they may ask for. It names manifest entries only, not the npm
 * dependencies an entry brings, and it never covers packages a host lists in its own code.
 */
export interface PackagePolicy {
  readonly version: 1;
  /**
   * The only packages allowed: a module specifier (`@acme/x` also covers `@acme/x/sub`; `@acme/x/sub` covers
   * only itself) or a whole npm scope (`@acme/*`). Absent: every package that `deny` does not name. An empty
   * list is refused as `policy_invalid`.
   */
  readonly allow?: readonly string[];
  /** Packages always refused, in the same form as `allow`. `deny` wins over `allow`. */
  readonly deny?: readonly string[];
  /** The only capabilities a package may declare. Absent: no ceiling. Empty: no capabilities. */
  readonly capabilityCeiling?: readonly Capability[];
  /**
   * npm provenance at `install`, `update` and `restore`. `"require"`: a package without verified provenance fails as
   * `provenance_unverified`. `"warn"`: `install` and `update` report the result to `review` and go on. `"off"` (the
   * default): not checked. Loading never checks it, so a package installed earlier still loads.
   */
  readonly provenance?: "off" | "warn" | "require";
}

/** Why policy refuses a package. */
export interface PackagePolicyRefusal {
  readonly rule: PackagePolicyRule;
  readonly reason: string;
}

/** A policy file larger than this is refused. */
const MAX_POLICY_BYTES = 64 * 1024;

const NAMES: JsonSchema = {
  type: "array",
  items: {
    anyOf: [
      { type: "string", pattern: MODULE_SPECIFIER.source },
      { type: "string", maxLength: 214, pattern: "^@[a-z0-9][a-z0-9._~-]*/\\*$(?![\\s\\S])" },
    ],
  },
};

const POLICY_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    version: { const: 1 },
    allow: { ...NAMES, minItems: 1 },
    deny: NAMES,
    capabilityCeiling: { type: "array", items: { enum: [...CAPABILITIES] } },
    provenance: { enum: ["off", "warn", "require"] },
  },
  required: ["version"],
  additionalProperties: false,
};

function invalid(message: string, path?: string, field?: string): never {
  throw new ManifestError("policy_invalid", message, {
    ...(path !== undefined ? { path } : {}),
    ...(field !== undefined ? { field } : {}),
  });
}

/**
 * Validates a policy from a file or from host code, so a rule that could never match fails instead of being
 * ignored. `undefined` stays `undefined`: no policy.
 */
export function parsePackagePolicy(policy: unknown, path?: string): PackagePolicy | undefined {
  if (policy === undefined) return undefined;
  const result = validateJsonSchema(POLICY_SCHEMA, policy);
  if (result.ok) return result.value as unknown as PackagePolicy;
  const errors = result.errors.slice(0, 3).map((error) => `${error.path || "/"} ${error.message}`);
  return invalid(`Package policy${path === undefined ? "" : ` (${path})`} ${errors.join("; ")}.`, path, result.errors[0]?.path);
}

/** Reads one policy file, bounded. The file must exist. */
export async function readPolicyFile(path: string): Promise<PackagePolicy | undefined> {
  const text = await readBounded(path).catch(ignore("an unreadable package policy is refused below"));
  if (text === undefined) return invalid(`Package policy (${path}) could not be read as a file of at most 64 KiB.`, path);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return invalid(`Package policy (${path}) is not valid JSON.`, path);
  }
  return parsePackagePolicy(json, path);
}

async function readBounded(path: string): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_POLICY_BYTES) return undefined;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Reads the user's package policy, `<home>/policy.json`. Resolves `undefined` when there is no such file; a
 * file that cannot be read or does not validate throws `policy_invalid`. There is no project-scope policy.
 * `loadManifest` does not call this itself: a host passes the result as `policy`.
 */
export async function readPackagePolicy(options: { readonly home?: string } = {}): Promise<PackagePolicy | undefined> {
  const path = join(options.home ?? resolveUserHome(), "policy.json");
  try {
    // `lstat`, so a link to a policy that went missing is an error and not "no policy".
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  return readPolicyFile(path);
}

function covers(rule: string, name: string): boolean {
  // `@acme/*` keeps its slash, so it cannot match `@acme-evil/x`.
  return rule.endsWith("/*") ? name.startsWith(rule.slice(0, -1)) : rule === name || rule === splitSpecifier(name).root;
}

/** The one policy check. Without `capabilities` (before an install) only the name is checked. */
export function checkPackagePolicy(
  entry: { readonly name: string; readonly capabilities?: readonly string[] | undefined },
  policy: PackagePolicy | undefined,
): PackagePolicyRefusal | undefined {
  if (policy === undefined) return undefined;
  if (policy.deny?.some((rule) => covers(rule, entry.name))) return { rule: "deny", reason: "it is on the deny list" };
  if (policy.allow && !policy.allow.some((rule) => covers(rule, entry.name)))
    return { rule: "allow", reason: "it is not on the allow list" };
  const ceiling = policy.capabilityCeiling as readonly string[] | undefined;
  const over = ceiling && entry.capabilities?.filter((capability) => !ceiling.includes(capability));
  if (over?.length) return { rule: "capabilityCeiling", reason: `it declares capabilities over the ceiling: ${over.join(", ")}` };
  return undefined;
}

export function policyDenied(name: string, scope: ManifestScope, refusal: PackagePolicyRefusal): ManifestError {
  return new ManifestError("policy_denied", `Package ${name} (${scope}) is refused by the package policy: ${refusal.reason}.`, {
    scope,
    package: name,
    rule: refusal.rule,
  });
}

/** Throws `policy_denied` when policy refuses the entry. */
export function assertPackagePolicy(
  entry: { readonly name: string; readonly capabilities?: readonly string[] | undefined },
  scope: ManifestScope,
  policy: PackagePolicy | undefined,
): void {
  const refusal = checkPackagePolicy(entry, policy);
  if (refusal) throw policyDenied(entry.name, scope, refusal);
}

/**
 * Checks what is installed under an allowed name. A managed `package.json` can redirect `@acme/x` to another npm
 * package, which then still has to pass the policy under its own name. `lock` is given when Bun has just written the
 * tree. Reads files only, so it belongs before the import.
 */
export async function assertInstalledPolicy(
  packagesDir: string,
  name: string,
  scope: ManifestScope,
  policy: PackagePolicy | undefined,
  lock?: BunLock,
): Promise<void> {
  if (policy === undefined) return;
  const { root } = splitSpecifier(name);
  const manifest = JSON.parse(await readFile(join(installedPackageDir(packagesDir, root), "package.json"), "utf8")) as { name?: unknown };
  const entry = lock !== undefined && Object.hasOwn(lock.packages, root) ? lock.packages[root] : undefined;
  const id: unknown = Array.isArray(entry) ? entry[0] : undefined;
  for (const actual of [manifest.name, typeof id === "string" ? id.replace(/(?<=.)@.*$/s, "") : undefined]) {
    if (typeof actual !== "string" || actual === root) continue;
    const refusal = checkPackagePolicy({ name: actual }, policy);
    if (refusal === undefined) continue;
    const shown = actual.slice(0, 214).replace(/[^\x21-\x7e]/g, "?");
    throw policyDenied(name, scope, { ...refusal, reason: `what is installed under this name is ${shown}, and ${refusal.reason}` });
  }
}

export interface RefusedProjectEntry {
  readonly error: ManifestError;
  readonly optional: boolean;
}

/**
 * The enabled project records policy refuses, by name, each judged as it would load. It works without the
 * merge because an untrusted project must not be able to fail a load with a broken merge.
 */
export function refusedProjectEntries(
  project: PrismManifestV1,
  user: PrismManifestV1 | undefined,
  policy: PackagePolicy | undefined,
): ReadonlyMap<string, RefusedProjectEntry> {
  const refused = new Map<string, RefusedProjectEntry>();
  for (const record of project.packages) {
    const base = user?.packages.find((entry) => entry.name === record.name);
    const own = isInstalledEntry(record);
    const source = own ? record : base;
    if (source === undefined || (record.enabled ?? base?.enabled ?? true) === false) continue;
    const refusal = checkPackagePolicy(source, policy);
    if (refusal === undefined) continue;
    refused.set(record.name, {
      error: policyDenied(record.name, own ? "project" : "user", refusal),
      optional: record.optional ?? base?.optional ?? false,
    });
  }
  return refused;
}

/** `slots` without the assignments to a refused package. */
export function allowedSlots(project: PrismManifestV1, refused: ReadonlyMap<string, unknown>): NonNullable<PrismManifestV1["slots"]> {
  return Object.fromEntries(Object.entries(project.slots ?? {}).filter(([, owner]) => !refused.has(owner)));
}
