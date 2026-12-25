import type { PackageAPI } from "@arnilo/prism";
import { isLoopbackHostname } from "@arnilo/prism/net";
import type { Transport } from "@modelcontextprotocol/client";
import type { McpPackageConfig, McpServerConfig } from "./config.js";
import { type InternalServerEntry, toServerStatus } from "./status.js";
import { checkServerTrust, isServerAllowed, matchRegistry } from "./trust.js";
import type { McpTransportConfig } from "./types.js";

export interface McpTrustResolution {
  /**
   * Checks that a server is enabled, allowed, in the registry, and trusted (asking through the trust prompt when needed),
   * then resolves its credentials into a transport config. `undefined` means the server does not connect:
   * the entry's state and reason are already set (and reported when it failed).
   */
  resolve(entry: InternalServerEntry): Promise<McpTransportConfig | undefined>;
}

export function createTrustResolution(prism: PackageAPI<McpPackageConfig>): McpTrustResolution {
  const config = prism.config;
  // `trusted` is an x-prism-authority key: the kernel refuses it from the project manifest (config_scope_denied).
  const knownTrustedServers = new Set<string>();
  const trustedFingerprints = new Set<string>(config.trusted ?? []);

  const fail = (entry: InternalServerEntry, error: string, reason?: InternalServerEntry["reason"], note: string = error): undefined => {
    entry.state = "failed";
    if (reason !== undefined) entry.reason = reason;
    entry.error = error;
    prism.status.note("warn", note);
    prism.events.emit("mcp.status", toServerStatus(entry));
    return undefined;
  };

  /** A server's registry note is written once: its config does not change, and every reconnect checks again. */
  const registryNoted = new Set<string>();
  /** True when the server may go on: it matches the registry, there is none, or the registry only warns. */
  const passesRegistry = (server: McpServerConfig): boolean => {
    if (config.registry === undefined) return true;
    const match = matchRegistry(server, config.registry);
    if (match.allowed) return true;
    const warnOnly = config.registryMode === "warn";
    if (!registryNoted.has(server.id)) {
      registryNoted.add(server.id);
      prism.status.note(
        "warn",
        `MCP server "${server.id}" is outside the registry and ${warnOnly ? "would be disabled" : "is disabled"}: ${match.reason}`,
      );
    }
    return warnOnly;
  };

  const unresolvedRef = (entry: InternalServerEntry, ref: string): undefined =>
    fail(
      entry,
      `Credential ref "${ref}" could not be resolved`,
      "credential_unavailable",
      `MCP server "${entry.config.id}": credential ref "${ref}" could not be resolved`,
    );

  const resolve = async (entry: InternalServerEntry): Promise<McpTransportConfig | undefined> => {
    if (entry.config.enabled === false) {
      entry.state = "disabled";
      entry.reason = "disabled";
      return undefined;
    }

    const allowCheck = isServerAllowed(entry.config, config.allow);
    if (!allowCheck.allowed) {
      entry.state = "disabled";
      entry.reason = allowCheck.reason ?? "outside_allow";
      return undefined;
    }

    if (!passesRegistry(entry.config)) {
      entry.state = "disabled";
      entry.reason = "outside_registry";
      return undefined;
    }

    const trusted = await checkServerTrust(entry.config, prism, trustedFingerprints, knownTrustedServers);
    if (!trusted) {
      entry.state = "disabled";
      entry.reason = "untrusted";
      return undefined;
    }

    if (entry.config.transport === "stdio") {
      const resolvedEnv: Record<string, string> = {};
      if (entry.config.env) {
        for (const [key, val] of Object.entries(entry.config.env)) {
          if (typeof val === "object" && val !== null && "ref" in val) {
            const secret = await prism.credentials.resolve(val.ref);
            if (!secret?.value) return unresolvedRef(entry, val.ref);
            resolvedEnv[key] = secret.value;
          } else if (typeof val === "string") {
            resolvedEnv[key] = val;
          }
        }
      }
      return {
        type: "stdio",
        command: entry.config.command,
        args: entry.config.args,
        cwd: entry.config.cwd,
        env: Object.keys(resolvedEnv).length > 0 ? resolvedEnv : undefined,
      };
    }

    if (entry.config.transport === "raw") {
      const transportService = prism.services.consume<Record<string, Transport>>("mcp.transport");
      const rawTransport = transportService?.[entry.config.id];
      if (!rawTransport) {
        return fail(
          entry,
          `mcp.transport service is missing or does not provide transport for server "${entry.config.id}"`,
          "missing_transport_service",
        );
      }
      return { type: "raw", transport: rawTransport };
    }

    // http, streamable-http, sse
    let origin: string;
    try {
      origin = new URL(entry.config.url).origin;
    } catch {
      return fail(entry, `invalid server URL "${entry.config.url}"`);
    }

    const resolvedHeaders: Record<string, string> = {};
    if (entry.config.headers) {
      for (const [key, refObj] of Object.entries(entry.config.headers)) {
        const secret = await prism.credentials.resolve(refObj.ref);
        if (!secret?.value) return unresolvedRef(entry, refObj.ref);
        resolvedHeaders[key] = (refObj.prefix ?? "") + secret.value;
      }
    }

    return {
      type: "streamable-http",
      url: entry.config.url,
      allowedOrigins: entry.config.allowedOrigins ?? [origin],
      // Plaintext and loopback OAuth endpoints only when the server itself is on loopback.
      allowLoopbackHttp: isLoopbackHostname(new URL(entry.config.url).hostname),
      requestInit: Object.keys(resolvedHeaders).length > 0 ? { headers: resolvedHeaders } : undefined,
    };
  };

  return { resolve };
}
