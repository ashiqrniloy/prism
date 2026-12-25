import { createHash } from "node:crypto";
import type { PackageAPI } from "@arnilo/prism";
import { canonicalizeJsonSchema } from "@arnilo/prism/provider-kit";
import {
  HOST_OWNED_SERVER_FIELDS,
  type McpHttpServerConfig,
  type McpPackageConfig,
  type McpRegistryConfig,
  type McpRegistryPackage,
  type McpRegistryRemote,
  type McpServerConfig,
  type McpStdioServerConfig,
} from "./config.js";

const MAX_URL_LENGTH = 2048;
const AMBIGUOUS_PATH_PATTERN = /\/\.\.(?:\/|$)|(?:\/|^)\.\.(?:\/|$)/;

export interface AllowDestinationUrl {
  readonly kind: "url";
  readonly origin: string;
  readonly path: string;
}

export interface AllowDestinationStdio {
  readonly kind: "stdio";
}

export interface AllowDestinationRaw {
  readonly kind: "raw";
}

export type AllowDestination = AllowDestinationUrl | AllowDestinationStdio | AllowDestinationRaw;

export function parseAllowDestination(entry: string): AllowDestination | null {
  if (entry === "stdio" || entry.startsWith("stdio:")) {
    return { kind: "stdio" };
  }
  if (entry === "raw" || entry.startsWith("raw:") || entry === "*") {
    return { kind: "raw" };
  }
  if (typeof entry !== "string" || entry.length === 0 || entry.length > MAX_URL_LENGTH) {
    return null;
  }
  const urlWithoutQuery = entry.split(/[?#]/, 1)[0] ?? entry;
  if (AMBIGUOUS_PATH_PATTERN.test(urlWithoutQuery)) {
    return null;
  }
  try {
    const url = new URL(entry);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    if (url.username || url.password || url.search || url.hash) {
      return null;
    }
    let path = url.pathname;
    if (path.endsWith("/") && path.length > 1) {
      path = path.slice(0, -1);
    }
    return { kind: "url", origin: url.origin, path };
  } catch {
    return null;
  }
}

/**
 * Each env entry as `KEY=<literal value>` or `KEY=ref:<ref name>`, sorted by key. A literal value in a config
 * file is not a secret (secrets are refs), so the fingerprint and the trust prompt both carry it; a ref is
 * shown by name and never resolved here.
 */
function envEntries(env: McpStdioServerConfig["env"], form: "display" | "fingerprint"): string[] {
  return Object.entries(env ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => {
      // The fingerprint hashes the structured value, so a literal "ref:x" never collides with the ref x.
      if (form === "fingerprint") return JSON.stringify([key, value]);
      return typeof value === "string" ? `${key}=${value}` : `${key}=ref:${value.ref}`;
    });
}

export function mcpServerFingerprint(server: McpServerConfig): string {
  const parts =
    server.transport === "stdio"
      ? // What the server runs with: a changed command, argument, cwd or env value (NODE_OPTIONS, PATH, …) asks again.
        ["stdio", server.command ?? "", ...(server.args ?? []), server.cwd ?? "", ...envEntries(server.env, "fingerprint")]
      : server.transport === "raw"
        ? ["raw", server.id]
        : // An `auth` entry is part of what the person trusted, so adding one asks again.
          ["url", server.url ?? "", ...(server.auth ? ["oauth", server.auth.tokens] : [])];
  // The host's limits count when set: a project manifest that redefines a user's server without them asks again.
  // They wrap `parts`, so no argument, cwd or env value can spell them.
  const limits = HOST_OWNED_SERVER_FIELDS.filter((field) => server[field] !== undefined).map((field) => [
    field,
    canonicalizeJsonSchema(server[field]),
  ]);
  return createHash("sha256")
    .update(JSON.stringify(limits.length > 0 ? [parts, limits] : parts))
    .digest("hex");
}

/** The trust prompt detail: everything the fingerprint covers, with env refs by name (never a resolved secret). */
function mcpTrustDetail(server: McpServerConfig): string {
  // The one limit field a project may set (its lists never reach this prompt).
  return [mcpRunDetail(server), ...(server.resources ? ["Resources: the model may read them"] : [])].join("\n");
}

function mcpRunDetail(server: McpServerConfig): string {
  if (server.transport === "raw") return `Raw transport for server "${server.id}"`;
  if (server.transport !== "stdio") {
    return [`URL: ${server.url}`, ...(server.auth ? [`OAuth: yes (tokens ${server.auth.tokens})`] : [])].join("\n");
  }
  const env = envEntries(server.env, "display");
  return [
    `Command: ${[server.command, ...(server.args ?? [])].join(" ")}`,
    ...(server.cwd ? [`Cwd: ${server.cwd}`] : []),
    ...(env.length > 0 ? [`Env: ${env.join(", ")}`] : []),
  ].join("\n");
}

export function isServerAllowed(
  server: McpServerConfig,
  planeAllow?: string | readonly string[],
): { readonly allowed: boolean; readonly reason?: string } {
  const serverAllowEntries = Array.isArray(server.allow) ? server.allow : server.allow ? [server.allow] : [];
  const planeAllowEntries = Array.isArray(planeAllow) ? planeAllow : planeAllow ? [planeAllow] : [];

  if (server.transport === "stdio") {
    const allowedByServer =
      serverAllowEntries.length === 0 || serverAllowEntries.some((entry) => entry === "stdio" || entry.startsWith("stdio:"));
    const allowedByPlane =
      planeAllowEntries.length === 0 || planeAllowEntries.some((entry) => entry === "stdio" || entry.startsWith("stdio:"));

    if (!allowedByServer || !allowedByPlane) {
      return { allowed: false, reason: "stdio transport is outside allow specification" };
    }
    return { allowed: true };
  }

  if (server.transport === "raw") {
    const allowedByServer =
      serverAllowEntries.length === 0 || serverAllowEntries.some((entry) => entry === "raw" || entry.startsWith("raw:") || entry === "*");
    const allowedByPlane =
      planeAllowEntries.length === 0 || planeAllowEntries.some((entry) => entry === "raw" || entry.startsWith("raw:") || entry === "*");

    if (!allowedByServer || !allowedByPlane) {
      return { allowed: false, reason: "raw transport is outside allow specification" };
    }
    return { allowed: true };
  }

  // URL-based
  const urlStr = server.url;
  let candidateUrl: URL;
  try {
    candidateUrl = new URL(urlStr);
  } catch {
    return { allowed: false, reason: `invalid server URL "${urlStr}"` };
  }

  const matchesEntries = (entries: readonly string[]): boolean => {
    if (entries.length === 0) return true;
    return entries.some((entry) => {
      const dest = parseAllowDestination(entry);
      if (dest?.kind !== "url" || !dest.origin) return false;
      if (candidateUrl.origin !== dest.origin) return false;
      const pathname = candidateUrl.pathname;
      return dest.path === "/" || dest.path === "" || pathname === dest.path || pathname.startsWith(`${dest.path}/`);
    });
  };

  if (!matchesEntries(serverAllowEntries)) {
    return { allowed: false, reason: `server URL "${urlStr}" is outside server allow specification` };
  }
  if (!matchesEntries(planeAllowEntries)) {
    return { allowed: false, reason: `server URL "${urlStr}" is outside plane allow specification` };
  }

  return { allowed: true };
}

const sameArgs = (left: readonly string[] = [], right: readonly string[] = []): boolean =>
  left.length === right.length && left.every((arg, index) => arg === right[index]);

/** The command line a registry package approves: its `runtime`, or the usual runner for its type. */
function registryRunLine(pkg: McpRegistryPackage): { readonly command: string; readonly args?: readonly string[] } {
  if (pkg.runtime) return pkg.runtime;
  if (pkg.registryType === "npm") return { command: "npx", args: ["-y", `${pkg.identifier}@${pkg.version}`] };
  if (pkg.registryType === "pypi") return { command: "uvx", args: [`${pkg.identifier}==${pkg.version}`] };
  // An OCI identifier already carries its tag or digest.
  return { command: "docker", args: ["run", "--rm", "-i", pkg.identifier] };
}

/** `cwd` and `env` can make the same command line run other code, so neither may go past what the package names. */
function matchesRegistryPackage(server: McpStdioServerConfig, pkg: McpRegistryPackage): boolean {
  if (server.cwd !== undefined) return false;
  const line = registryRunLine(pkg);
  if (server.command !== line.command || !sameArgs(server.args, line.args)) return false;
  const named = new Set((pkg.environmentVariables ?? []).map((variable) => variable.name));
  return Object.keys(server.env ?? {}).every((key) => named.has(key));
}

/** Same origin and same path. A URL with a query, credentials, `..` never matches, nor does a remote with unfilled `{variables}`. */
function matchesRegistryRemote(server: McpHttpServerConfig, remote: McpRegistryRemote): boolean {
  if (/[{}]/.test(remote.url)) return false;
  const wanted = parseAllowDestination(remote.url);
  const actual = parseAllowDestination(server.url);
  return wanted?.kind === "url" && actual?.kind === "url" && wanted.origin === actual.origin && wanted.path === actual.path;
}

/**
 * Whether a server is one of the organisation's approved ones: it names an entry, and its URL or command line is
 * one that entry lists. Several entries may share a name (one per version). A raw server has nothing to compare.
 */
export function matchRegistry(
  server: McpServerConfig,
  registry: McpRegistryConfig,
): { readonly allowed: boolean; readonly reason?: string } {
  if (server.transport === "raw") return { allowed: false, reason: "a raw transport cannot match a registry entry" };
  if (server.registryName === undefined) return { allowed: false, reason: "it sets no registryName" };
  const entries = registry.allow.filter((entry) => entry.name === server.registryName);
  if (entries.length === 0) return { allowed: false, reason: `the registry has no entry "${server.registryName}"` };
  if (server.transport === "stdio") {
    return entries.some((entry) => entry.packages?.some((pkg) => matchesRegistryPackage(server, pkg)))
      ? { allowed: true }
      : { allowed: false, reason: `its command, args, cwd or env do not match a package of "${server.registryName}"` };
  }
  return entries.some((entry) => entry.remotes?.some((remote) => matchesRegistryRemote(server, remote)))
    ? { allowed: true }
    : { allowed: false, reason: `its URL is not a remote of "${server.registryName}"` };
}

export async function checkServerTrust(
  server: McpServerConfig,
  prism: PackageAPI<McpPackageConfig>,
  trustedFingerprints: ReadonlySet<string>,
  /** Fingerprints already trusted in this agent; a server whose fingerprint changed is treated as new and asks again. */
  knownTrustedServers: Set<string>,
): Promise<boolean> {
  const fingerprint = mcpServerFingerprint(server);
  if (knownTrustedServers.has(fingerprint)) {
    return true;
  }

  // Check config source provenance
  const serversSource = prism.configSources.servers;
  const isFromProject = serversSource === "project";

  if (!isFromProject) {
    knownTrustedServers.add(fingerprint);
    return true;
  }

  if (trustedFingerprints.has(fingerprint)) {
    knownTrustedServers.add(fingerprint);
    return true;
  }

  // Not in trusted list; prompt through host.ui
  if (!prism.host.ui) {
    return false;
  }

  try {
    const detail = mcpTrustDetail(server);

    const response = await prism.host.ui.request({
      kind: "confirm",
      title: `Allow MCP server "${server.id}"?`,
      detail,
    });

    if (response.status === "answered" && response.value === true) {
      knownTrustedServers.add(fingerprint);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
