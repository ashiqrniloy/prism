import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentInspection } from "../agent/inspect.js";
import { tryAgentRuntime } from "../agent-session/runtime-registry.js";
import { type Agent, type CredentialResolver, SessionNotFoundError } from "../contracts.js";
import { type JsonSchema, SECRET_REF } from "../packages/schema.js";
import { compareVersions, parseRange, parseVersion, satisfies } from "../packages/semver.js";
import { redactSecrets, type SecretRedactor } from "../redaction.js";
import { errorMessage, ignore, isRecord } from "../util/index.js";
import { KERNEL_VERSION, SUPPORTED_API_LEVELS } from "../version.js";
import { type MaintainLocation, type VerifiedEntryDefinition, verifyWithDefinitions } from "./maintain.js";
import { scopeDirs } from "./store.js";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export type DoctorCheckId = "bun" | "versions" | "manifest" | "credentials" | "store" | "agent";

export interface DoctorCheck {
  readonly id: DoctorCheckId;
  readonly status: DoctorCheckStatus;
  readonly detail: string;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions extends MaintainLocation {
  /**
   * Project packages are imported (for manifest verification, `requires.api`, and secret schema discovery)
   * only if this resolves `true`; otherwise project entries receive integrity checks only and no project
   * code runs.
   */
  readonly trustProject?: () => boolean | Promise<boolean>;
  /**
   * An already-built agent to probe for `store`, `agent`, and inspected-config `credentials` checks.
   * When provided, the final report also passes through the agent's redactor.
   */
  readonly agent?: Agent;
  /**
   * Optional credentials resolver used to check `keyring:` refs without reading values into the report.
   * When omitted, `keyring:` refs report `warn` ("keyring ref not checked without resolver").
   */
  readonly credentials?: CredentialResolver;
  /** Environment used for `env:` ref presence checks. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Override for `process.versions.bun`. Test seam. */
  readonly bunVersion?: string;
}

const DEFAULT_BUN_ENGINE_RANGE = ">=1.4.4";
const MAX_WALK_DEPTH = 32;
const KERNEL_PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");

async function readKernelBunRange(): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(KERNEL_PACKAGE_JSON, "utf8")) as { engines?: { bun?: unknown } };
    if (typeof parsed.engines?.bun === "string" && parsed.engines.bun.trim().length > 0) return parsed.engines.bun.trim();
  } catch (error) {
    ignore("fallback to default kernel engines.bun floor if package.json is unreadable")(error);
  }
  return DEFAULT_BUN_ENGINE_RANGE;
}

async function checkBun(bunVersion: string | undefined): Promise<DoctorCheck> {
  const required = await readKernelBunRange();
  if (!bunVersion) {
    return { id: "bun", status: "fail", detail: `Not running under Bun (requires ${required}).` };
  }
  const parsed = parseVersion(bunVersion);
  if (!parsed) {
    return { id: "bun", status: "fail", detail: `Unrecognized Bun version "${bunVersion}" (requires ${required}).` };
  }
  let range: ReturnType<typeof parseRange>;
  try {
    range = parseRange(required);
  } catch (error) {
    return { id: "bun", status: "fail", detail: `Invalid kernel engines.bun range "${required}": ${errorMessage(error)}` };
  }
  // Allow Bun canary/prerelease builds strictly newer than the stable floor while still rejecting prereleases below it.
  const floorOk =
    satisfies(parsed, range) ||
    (parsed.pre.length > 0 &&
      satisfies({ ...parsed, pre: [] }, range) &&
      range.some((set) => set.every(({ version }) => compareVersions({ ...parsed, pre: [] }, version) > 0)));
  if (!floorOk) {
    return { id: "bun", status: "fail", detail: `Bun ${bunVersion} does not satisfy kernel requirement ${required}.` };
  }
  return { id: "bun", status: "ok", detail: `${bunVersion} (${required})` };
}

interface PackageJsonMeta {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly peerDependencies?: unknown;
}

async function listArniloPackages(
  arniloDir: string,
  where: string,
): Promise<readonly { readonly name: string; readonly version: string; readonly peerRange?: string; readonly where: string }[]> {
  let names: string[];
  try {
    names = await readdir(arniloDir);
  } catch (error) {
    ignore("absent or unreadable @arnilo directory means no packages installed there")(error);
    return [];
  }
  const found: { readonly name: string; readonly version: string; readonly peerRange?: string; readonly where: string }[] = [];
  for (const dirName of names.sort()) {
    const pkgPath = join(arniloDir, dirName, "package.json");
    let raw: string;
    try {
      raw = await readFile(pkgPath, "utf8");
    } catch (error) {
      ignore("skip entries in @arnilo without a readable package.json")(error);
      continue;
    }
    let meta: PackageJsonMeta;
    try {
      meta = JSON.parse(raw) as PackageJsonMeta;
    } catch (error) {
      ignore("skip malformed package.json in @arnilo directory")(error);
      continue;
    }
    const name = typeof meta.name === "string" ? meta.name : `@arnilo/${dirName}`;
    const version = typeof meta.version === "string" ? meta.version : "0.0.0";
    const peer = isRecord(meta.peerDependencies) ? meta.peerDependencies["@arnilo/prism"] : undefined;
    found.push({ name, version, ...(typeof peer === "string" ? { peerRange: peer } : {}), where });
  }
  return found;
}

async function findHostArniloDir(root: string): Promise<string | undefined> {
  let current = resolve(root);
  for (;;) {
    const candidate = join(current, "node_modules", "@arnilo");
    try {
      await readdir(candidate);
      return candidate;
    } catch (error) {
      ignore("walk ancestor directories until a node_modules/@arnilo folder is found")(error);
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function checkVersions(location: MaintainLocation, definitions: readonly VerifiedEntryDefinition[]): Promise<readonly DoctorCheck[]> {
  const kernelSemver = parseVersion(KERNEL_VERSION);
  const root = resolve(location.root ?? process.cwd());
  const userDirs = scopeDirs({ scope: "user", root, ...(location.home !== undefined ? { home: location.home } : {}) });
  const projectDirs = scopeDirs({ scope: "project", root, ...(location.home !== undefined ? { home: location.home } : {}) });

  const hostArniloDir = await findHostArniloDir(root);
  const dirsToScan: readonly { readonly dir: string; readonly label: string }[] = [
    { dir: join(userDirs.packagesDir, "node_modules", "@arnilo"), label: "user" },
    { dir: join(projectDirs.packagesDir, "node_modules", "@arnilo"), label: "project" },
    ...(hostArniloDir !== undefined ? [{ dir: hostArniloDir, label: "node_modules" }] : []),
  ];

  const failures: DoctorCheck[] = [];
  const warnings: DoctorCheck[] = [];
  let checked = 0;

  for (const { dir, label } of dirsToScan) {
    const packages = await listArniloPackages(dir, label);
    for (const pkg of packages) {
      checked += 1;
      if (pkg.name === "@arnilo/prism") {
        if (pkg.version !== KERNEL_VERSION) {
          warnings.push({
            id: "versions",
            status: "warn",
            detail: `@arnilo/prism ${pkg.version} in ${pkg.where} differs from running kernel ${KERNEL_VERSION}`,
          });
        }
        continue;
      }
      if (pkg.peerRange === undefined) continue;
      if (pkg.peerRange === "workspace:*") continue;
      let parsedRange: ReturnType<typeof parseRange>;
      try {
        parsedRange = parseRange(pkg.peerRange);
      } catch (error) {
        failures.push({
          id: "versions",
          status: "fail",
          detail: `${pkg.name} ${pkg.version} has invalid @arnilo/prism peer range "${pkg.peerRange}" (${pkg.where}): ${errorMessage(error)}`,
        });
        continue;
      }
      if (!kernelSemver || !satisfies(kernelSemver, parsedRange)) {
        failures.push({
          id: "versions",
          status: "fail",
          detail: `${pkg.name} ${pkg.version} wants @arnilo/prism ${pkg.peerRange}; installed ${KERNEL_VERSION} (${pkg.where})`,
        });
      }
    }
  }

  for (const { definition } of definitions) {
    checked += 1;
    const requires = definition.requires;
    if (!requires) continue;
    if (!SUPPORTED_API_LEVELS.includes(requires.api)) {
      failures.push({
        id: "versions",
        status: "fail",
        detail: `${definition.name} ${definition.version} targets kernel API ${requires.api}; this kernel supports ${SUPPORTED_API_LEVELS.join(", ")}`,
      });
    }
    if (requires.prism !== undefined) {
      try {
        const range = parseRange(requires.prism);
        if (!kernelSemver || !satisfies(kernelSemver, range)) {
          failures.push({
            id: "versions",
            status: "fail",
            detail: `${definition.name} ${definition.version} wants @arnilo/prism ${requires.prism}; installed ${KERNEL_VERSION}`,
          });
        }
      } catch (error) {
        failures.push({
          id: "versions",
          status: "fail",
          detail: `${definition.name} ${definition.version} has invalid requires.prism "${requires.prism}": ${errorMessage(error)}`,
        });
      }
    }
  }

  if (failures.length > 0 || warnings.length > 0) return [...failures, ...warnings];
  return [
    {
      id: "versions",
      status: "ok",
      detail:
        checked > 0
          ? `${checked} package(s) compatible with @arnilo/prism ${KERNEL_VERSION} (API ${SUPPORTED_API_LEVELS.join(", ")})`
          : `No @arnilo/* packages found (kernel ${KERNEL_VERSION}, API ${SUPPORTED_API_LEVELS.join(", ")})`,
    },
  ];
}

interface DiscoveredSecretRef {
  readonly pkg: string;
  readonly field: string;
  readonly ref: string;
}

function walkSchemaSecrets(pkg: string, schema: JsonSchema, value: unknown, path: string, out: DiscoveredSecretRef[], depth = 0): void {
  if (depth > MAX_WALK_DEPTH || value === undefined || value === null) return;
  if (schema["x-prism-secret"] === true) {
    if (typeof value === "string" && SECRET_REF.test(value)) {
      out.push({ pkg, field: path || "(root)", ref: value });
    }
    return;
  }
  if (isRecord(value)) {
    const props = isRecord(schema.properties) ? schema.properties : undefined;
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (Object.hasOwn(value, key) && isRecord(propSchema)) {
          walkSchemaSecrets(pkg, propSchema as JsonSchema, value[key], path ? `${path}/${key}` : key, out, depth + 1);
        }
      }
    }
    if (isRecord(schema.additionalProperties)) {
      for (const [key, item] of Object.entries(value)) {
        if (!props || !Object.hasOwn(props, key)) {
          walkSchemaSecrets(pkg, schema.additionalProperties as JsonSchema, item, path ? `${path}/${key}` : key, out, depth + 1);
        }
      }
    }
  } else if (Array.isArray(value) && isRecord(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      walkSchemaSecrets(pkg, schema.items as JsonSchema, value[i], path ? `${path}/${i}` : String(i), out, depth + 1);
    }
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        if (isRecord(branch)) walkSchemaSecrets(pkg, branch as JsonSchema, value, path, out, depth + 1);
      }
    }
  }
}

function walkConfigSecretRefs(pkg: string, value: unknown, path: string, out: DiscoveredSecretRef[], depth = 0): void {
  if (depth > MAX_WALK_DEPTH || value === undefined || value === null) return;
  if (typeof value === "string") {
    if (SECRET_REF.test(value)) out.push({ pkg, field: path || "(root)", ref: value });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      walkConfigSecretRefs(pkg, value[i], path ? `${path}/${i}` : String(i), out, depth + 1);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      walkConfigSecretRefs(pkg, item, path ? `${path}/${key}` : key, out, depth + 1);
    }
  }
}

async function checkCredentials(
  definitions: readonly VerifiedEntryDefinition[],
  inspection: AgentInspection | undefined,
  env: Readonly<Record<string, string | undefined>>,
  credentials: CredentialResolver | undefined,
  observedSecrets: string[],
): Promise<readonly DoctorCheck[]> {
  const discovered: DiscoveredSecretRef[] = [];
  for (const { entry, definition } of definitions) {
    if (definition.config && entry.config) {
      walkSchemaSecrets(entry.name, definition.config, entry.config, "", discovered);
    }
  }
  if (inspection) {
    for (const pkg of inspection.packages) {
      if (pkg.status === "loaded") walkConfigSecretRefs(pkg.name, pkg.config, "", discovered);
    }
  }

  // Deduplicate by (package, field, ref) so a package present in both manifest and agent is checked once.
  const seen = new Set<string>();
  const unique: DiscoveredSecretRef[] = [];
  for (const item of discovered) {
    const key = `${item.pkg}\0${item.field}\0${item.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }

  if (unique.length === 0) {
    return [{ id: "credentials", status: "ok", detail: "No credential refs configured." }];
  }

  const failures: DoctorCheck[] = [];
  const warnings: DoctorCheck[] = [];
  for (const { pkg, field, ref } of unique) {
    if (ref.startsWith("env:")) {
      const envName = ref.slice("env:".length);
      const value = envName.length > 0 ? env[envName] : undefined;
      if (typeof value === "string" && value.length > 0) {
        // Track for defense-in-depth redaction; never read into any report text.
        observedSecrets.push(value);
      } else {
        warnings.push({ id: "credentials", status: "warn", detail: `${ref} (${pkg} ${field}) is not set` });
      }
      continue;
    }
    if (ref.startsWith("keyring:")) {
      if (!credentials) {
        warnings.push({
          id: "credentials",
          status: "warn",
          detail: `${ref} (${pkg} ${field}): keyring ref not checked without resolver`,
        });
        continue;
      }
      try {
        const secret = await credentials.resolve(ref, {});
        if (secret && secret.value.length > 0) {
          observedSecrets.push(secret.value);
        } else {
          warnings.push({ id: "credentials", status: "warn", detail: `${ref} (${pkg} ${field}) is not present in keyring` });
        }
      } catch (error) {
        failures.push({
          id: "credentials",
          status: "fail",
          detail: `${ref} (${pkg} ${field}) check failed: ${errorMessage(error)}`,
        });
      }
    }
  }

  if (failures.length > 0 || warnings.length > 0) return [...failures, ...warnings];
  return [{ id: "credentials", status: "ok", detail: `${unique.length} credential ref(s) present.` }];
}

async function checkStore(agent: Agent, inspection: AgentInspection): Promise<DoctorCheck> {
  const { owner, capabilities } = inspection.store;
  if (capabilities.includes("deleteSession")) {
    const probeId = `prism-doctor-${randomUUID()}`;
    try {
      const session = await agent.session({ id: probeId, create: true });
      try {
        // Opening and closing without writing verifies store access without leaving data behind.
      } finally {
        await session.close();
      }
      try {
        await agent.sessions.delete(probeId);
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
      return { id: "store", status: "ok", detail: `Store (${owner}) opened, closed, and cleaned up throwaway session.` };
    } catch (error) {
      return { id: "store", status: "fail", detail: `Store (${owner}) check failed: ${errorMessage(error)}` };
    }
  }

  try {
    if (capabilities.includes("listSessions")) {
      await agent.sessions.list({ limit: 1 });
    } else {
      await agent.sessions.get(`prism-doctor-${randomUUID()}`);
    }
    return { id: "store", status: "warn", detail: `store opens; cleanup not supported (${owner})` };
  } catch (error) {
    return { id: "store", status: "fail", detail: `Store (${owner}) read check failed: ${errorMessage(error)}` };
  }
}

function checkAgent(inspection: AgentInspection): readonly DoctorCheck[] {
  const warnings: DoctorCheck[] = [];
  for (const note of inspection.statusNotes) {
    if (note.level === "warn") {
      warnings.push({ id: "agent", status: "warn", detail: `${note.package}: ${note.message}` });
    }
  }
  for (const pkg of inspection.packages) {
    if (pkg.status === "skipped") {
      warnings.push({ id: "agent", status: "warn", detail: `Package ${pkg.name} (${pkg.source}) was skipped.` });
    }
  }
  if (warnings.length > 0) return warnings;
  const loaded = inspection.packages.filter((pkg) => pkg.status === "loaded").length;
  return [{ id: "agent", status: "ok", detail: `${loaded} package(s) loaded; no warnings or skipped packages.` }];
}

function redactorFor(agent: Agent | undefined): SecretRedactor | undefined {
  if (!agent) return undefined;
  return tryAgentRuntime(agent)?.packages.redactor(agent.config.redactor) ?? agent.config.redactor;
}

/**
 * Runs independent environment, package-version, manifest, credential-ref, store, and agent diagnostics.
 * One failing check does not stop the rest. Secret values are never read into the report, project package
 * code runs only when `trustProject` approves, and the final report passes through the agent's redactor.
 */
export function doctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  return runDoctorChecks(options);
}

/**
 * `doctor`, plus `policyError`: why the caller could not read a policy. It becomes the failing `manifest` check
 * and no package is imported, because what policy would refuse is unknown. Module-internal, for the CLI.
 */
export async function runDoctorChecks(options: DoctorOptions, policyError?: unknown): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const observedSecrets: string[] = [];
  const env = options.env ?? process.env;

  // 1. Bun version floor
  checks.push(await checkBun(options.bunVersion !== undefined ? options.bunVersion : process.versions.bun));

  // 2. Manifest verify (also supplies verified definitions for versions & credentials checks)
  let verifiedDefinitions: readonly VerifiedEntryDefinition[] = [];
  const manifestChecks: DoctorCheck[] = [];
  try {
    if (policyError !== undefined) throw policyError;
    const { results, definitions } = await verifyWithDefinitions({
      ...(options.root !== undefined ? { root: options.root } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
      ...(options.trustProject !== undefined ? { trustProject: options.trustProject } : {}),
      policy: options.policy,
    });
    verifiedDefinitions = definitions;
    if (results.length === 0) {
      manifestChecks.push({ id: "manifest", status: "ok", detail: "No packages listed in user or project manifest." });
    } else {
      const failures: DoctorCheck[] = [];
      for (const result of results) {
        if (!result.ok) {
          for (const issue of result.issues) {
            failures.push({
              id: "manifest",
              status: "fail",
              detail: `${result.name} [${result.scope}]: ${issue.code}: ${issue.message}`,
            });
          }
        }
      }
      if (failures.length > 0) {
        manifestChecks.push(...failures);
      } else {
        const integrityOnly = results.filter((result) => result.enabled && !result.configChecked).length;
        manifestChecks.push({
          id: "manifest",
          status: "ok",
          detail:
            integrityOnly > 0
              ? `${results.length} package(s) verified (${integrityOnly} project package(s) integrity only).`
              : `${results.length} package(s) verified.`,
        });
      }
    }
  } catch (error) {
    manifestChecks.push({ id: "manifest", status: "fail", detail: errorMessage(error) });
  }

  // 3. Versions (@arnilo/* peer ranges + requires.api)
  try {
    checks.push(...(await checkVersions(options, verifiedDefinitions)));
  } catch (error) {
    checks.push({ id: "versions", status: "fail", detail: errorMessage(error) });
  }

  // Emit manifest checks in canonical order (bun, versions, manifest, credentials, store, agent)
  checks.push(...manifestChecks);

  // Inspect agent once if provided
  let inspection: AgentInspection | undefined;
  let inspectError: string | undefined;
  if (options.agent) {
    try {
      inspection = options.agent.inspect();
    } catch (error) {
      inspectError = errorMessage(error);
    }
  }

  // 4. Credentials
  try {
    checks.push(...(await checkCredentials(verifiedDefinitions, inspection, env, options.credentials, observedSecrets)));
  } catch (error) {
    checks.push({ id: "credentials", status: "fail", detail: errorMessage(error) });
  }

  // 5 & 6. Store & Agent (when an agent is supplied)
  if (options.agent) {
    if (inspection) {
      checks.push(await checkStore(options.agent, inspection));
      checks.push(...checkAgent(inspection));
    } else {
      checks.push({ id: "store", status: "fail", detail: `Agent inspection failed: ${inspectError ?? "unknown error"}` });
      checks.push({ id: "agent", status: "fail", detail: `Agent inspection failed: ${inspectError ?? "unknown error"}` });
    }
  }

  let report: DoctorReport = { checks };
  const agentRedactor = redactorFor(options.agent);
  if (agentRedactor) report = agentRedactor.redact(report);
  if (observedSecrets.length > 0) report = redactSecrets(report, observedSecrets);
  return report;
}
