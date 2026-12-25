import { type PackageAPI, PackageLoadError } from "@arnilo/prism";
import { HOST_OWNED_SERVER_FIELDS, type McpPackageConfig, type McpRegistryPackage, resourceListsOf } from "./config.js";
import { normalizedUri } from "./resource-uris.js";

/** One published npm version: no range, no dist-tag such as `latest`. */
const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
/** One PEP 440 version: no operator, wildcard or list. */
const EXACT_PYPI_VERSION = /^\d+[0-9A-Za-z.!+_-]*$/;
/** An image name that ends in a tag or a digest. */
const TAGGED_IMAGE = /(?::[A-Za-z0-9_][A-Za-z0-9_.-]*|@sha256:[a-f0-9]{64})$/;

/**
 * Refuses the per-server limits a project manifest set. The kernel's authority marker covers top-level keys only, and
 * a manifest's `servers` list replaces the whole list, so its scope is the scope of every entry in it.
 */
export function assertServerAuthority(prism: PackageAPI<McpPackageConfig>, packageName: string): void {
  if (prism.configSources.servers !== "project") return;
  for (const [index, server] of (prism.config.servers ?? []).entries()) {
    const field = HOST_OWNED_SERVER_FIELDS.find((name) => server[name] !== undefined && typeof server[name] !== "boolean");
    if (field === undefined) continue;
    throw new PackageLoadError(
      "config_scope_denied",
      `MCP server "${server.id}": ${field} limits what the server may offer and cannot be set by the project manifest`,
      { package: packageName, path: `/servers/${index}/${field}` },
    );
  }
}

/** A prefix that is not an absolute URI matches nothing, so a `deny` with one would not deny: the load fails instead. */
export function assertResourceLists(prism: PackageAPI<McpPackageConfig>, packageName: string): void {
  for (const [index, server] of (prism.config.servers ?? []).entries()) {
    const lists = resourceListsOf(server);
    for (const kind of ["allow", "deny"] as const) {
      const at = (lists?.[kind] ?? []).findIndex((prefix) => normalizedUri(prefix) === undefined);
      if (at < 0) continue;
      throw new PackageLoadError(
        "config_invalid",
        `MCP server "${server.id}": resources.${kind} holds absolute URI prefixes, such as "file:///docs/"`,
        { package: packageName, path: `/servers/${index}/resources/${kind}/${at}` },
      );
    }
  }
}

/** Why a package entry does not pin what it runs, as the field at fault and a message. */
function packageProblem(pkg: McpRegistryPackage): { readonly field: string; readonly message: string } | undefined {
  if (pkg.runtime !== undefined) return undefined;
  if (pkg.registryType === "oci") {
    if (pkg.version !== undefined) return { field: "version", message: "an oci identifier carries its own tag or digest; remove version" };
    if (!TAGGED_IMAGE.test(pkg.identifier) || pkg.identifier.endsWith(":latest")) {
      return { field: "identifier", message: "an oci identifier needs a tag other than latest, or a digest" };
    }
    return undefined;
  }
  const exact = pkg.registryType === "npm" ? EXACT_NPM_VERSION : EXACT_PYPI_VERSION;
  if (pkg.version !== undefined && exact.test(pkg.version)) return undefined;
  return { field: "version", message: `${pkg.registryType} packages need one exact version, or a runtime` };
}

/**
 * Checks the registry before any server does anything. The kernel refuses `registry` and `registryMode` from a project
 * manifest; an organisation's list is not the user's to change either, so a user manifest is refused here.
 */
export function assertRegistryConfig(prism: PackageAPI<McpPackageConfig>, packageName: string): void {
  for (const key of ["registry", "registryMode"] as const) {
    if (prism.configSources[key] !== "user") continue;
    throw new PackageLoadError("config_scope_denied", `MCP ${key} is set by the host, not by the user manifest`, {
      package: packageName,
      path: `/${key}`,
    });
  }
  const { registry, registryMode } = prism.config;
  if (registry === undefined) {
    if (registryMode === undefined) return;
    throw new PackageLoadError("config_invalid", "MCP registryMode needs a registry", { package: packageName, path: "/registryMode" });
  }
  for (const [entryIndex, entry] of registry.allow.entries()) {
    for (const [index, pkg] of (entry.packages ?? []).entries()) {
      const problem = packageProblem(pkg);
      if (problem === undefined) continue;
      throw new PackageLoadError("config_invalid", `MCP registry entry "${entry.name}": ${problem.message}`, {
        package: packageName,
        path: `/registry/allow/${entryIndex}/packages/${index}/${problem.field}`,
      });
    }
  }
}
