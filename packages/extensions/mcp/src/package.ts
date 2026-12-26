import { type Capability, definePackage, type PackageInstance, PackageLoadError } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import {
  createMcpCloseCommand,
  createMcpLoginCommand,
  createMcpLogoutCommand,
  createMcpPinsCommand,
  createMcpReconnectCommand,
  createMcpStatusCommand,
} from "./commands.js";
import { type McpPackageConfig, mcpConfigSchema, resourceListsOf } from "./config.js";
import { assertRegistryConfig, assertResourceLists, assertServerAuthority } from "./config-checks.js";
import { createConnector, mcpServerTimeouts } from "./connect.js";
import { createPromptCommands } from "./prompt-commands.js";
import { createReconnector } from "./reconnect.js";
import { createResourceTools } from "./resources-tools.js";
import { createSignIn, oauthOf } from "./sign-in.js";
import { currentServerTools, type InternalServerEntry, noteChangedPins } from "./status.js";
import { createTrustResolution } from "./trust-resolution.js";

const PACKAGE_NAME = "@arnilo/prism-extensions/mcp";
const CAPABILITIES: readonly Capability[] = ["host-ui", "credentials", "credentials:write"];

export const mcpPackageDefinition = definePackage<McpPackageConfig>({
  name: PACKAGE_NAME,
  version: manifest.version,
  description: "Bounded MCP tools, resources, prompts, client callbacks, and authorized Streamable HTTP sessions.",
  requires: { api: 3 },
  capabilities: CAPABILITIES,
  // `credentials:write` only when a server signs in with OAuth: the record is written back.
  capabilitiesFor: (config) =>
    (config.servers ?? []).some((server) => oauthOf(server) !== undefined)
      ? CAPABILITIES
      : CAPABILITIES.filter((capability) => capability !== "credentials:write"),
  config: mcpConfigSchema,
  setup: async (prism) => {
    const config = prism.config;
    const servers = config.servers ?? [];
    assertRegistryConfig(prism, PACKAGE_NAME);
    assertServerAuthority(prism, PACKAGE_NAME);
    assertResourceLists(prism, PACKAGE_NAME);

    if (servers.length === 0) {
      return;
    }

    // Config validation
    const seenIds = new Set<string>();
    for (const server of servers) {
      if (seenIds.has(server.id)) {
        throw new PackageLoadError("config_invalid", `MCP server: duplicate id "${server.id}"`, {
          package: "@arnilo/prism-extensions/mcp",
        });
      }
      seenIds.add(server.id);

      const timeouts = mcpServerTimeouts(config, server);
      if (timeouts.maxCallTimeMs < timeouts.callTimeoutMs) {
        throw new PackageLoadError(
          "config_invalid",
          `MCP server "${server.id}": maxCallTimeMs (${timeouts.maxCallTimeMs}) must be >= callTimeoutMs (${timeouts.callTimeoutMs})`,
          { package: "@arnilo/prism-extensions/mcp" },
        );
      }

      if (server.allow === undefined && config.allow === undefined) {
        throw new PackageLoadError("config_invalid", `MCP server "${server.id}": missing explicit allow specification`, {
          package: "@arnilo/prism-extensions/mcp",
        });
      }

      if ("auth" in server && server.auth !== undefined && oauthOf(server) === undefined) {
        throw new PackageLoadError("config_invalid", `MCP server "${server.id}": auth applies only to HTTP transports`, {
          package: PACKAGE_NAME,
        });
      }
      if (oauthOf(server) !== undefined && (prism.credentials.store === undefined || prism.credentials.delete === undefined)) {
        throw new PackageLoadError(
          "capability_missing",
          `MCP server "${server.id}": OAuth sign-in stores its tokens and needs the "credentials:write" capability`,
          { package: PACKAGE_NAME },
        );
      }
    }

    try {
      await import("@modelcontextprotocol/client");
      await import("zod");
    } catch {
      prism.status.note("warn", "Install @modelcontextprotocol/client and zod to use MCP; no tools or commands registered.");
      return;
    }

    const entries = prism.state.agent<InternalServerEntry[]>("servers", []).get();
    entries.push(
      ...servers.map((srv) => ({
        config: srv,
        state: "disabled" as const,
      })),
    );

    // One unit per lifecycle stage: trust and credentials, connect and sign-in, reconnect.
    const disposal = new AbortController();
    const signIn = createSignIn(prism);
    const trust = createTrustResolution(prism);
    const connector = createConnector({
      prism,
      trust,
      signIn,
      prompts: createPromptCommands(prism),
      disposal: disposal.signal,
      // No bridge exists before the first connect below, so `reconnector` is always set when this runs.
      onConnectionLost: (entry, error) => reconnector.onConnectionLost(entry, error),
    });
    const reconnector = createReconnector({ prism, connector, disposal: disposal.signal });
    const { cancelPending, closeEntryBridge } = reconnector;
    const reconnectServer = reconnector.reconnect;

    // Connect allowed, trusted servers concurrently. A sign-in continues in the background.
    await Promise.all(entries.map((entry) => connector.connect(entry, { interactive: "background" })));

    // One tool source per server: the kernel reads the server's current tools at each run start, so a
    // `tools/list_changed`, a reconnect, or a late sign-in reaches the next run, and a run keeps its set.
    for (const entry of entries) {
      prism.tools.source(() => {
        noteChangedPins(entry, (message) => prism.status.note("warn", message));
        return currentServerTools(entry);
      });
    }

    // Registered whatever the servers' state: tools cannot be added after setup, and both look the server up when called.
    if (entries.some((entry) => resourceListsOf(entry.config) !== undefined)) {
      for (const tool of createResourceTools(entries)) prism.tools.register(tool);
    }

    // Register package commands
    prism.commands.register(createMcpStatusCommand(entries, (data) => prism.events.emit("mcp.status", data)));
    prism.commands.register(createMcpPinsCommand(entries));
    prism.commands.register(
      createMcpReconnectCommand(
        entries,
        (entry) => reconnectServer(entry, { automatic: false }),
        (data) => prism.events.emit("mcp.status", data),
      ),
    );
    prism.commands.register(
      createMcpCloseCommand(
        entries,
        async (entry) => {
          await cancelPending(entry);
          await closeEntryBridge(entry);
          entry.state = "closed";
        },
        (data) => prism.events.emit("mcp.status", data),
      ),
    );
    if (entries.some((entry) => oauthOf(entry.config) !== undefined)) {
      prism.commands.register(
        createMcpLoginCommand(
          entries,
          async (entry) => {
            if (oauthOf(entry.config) === undefined) throw new Error(`MCP server "${entry.config.id}" has no auth config`);
            await reconnectServer(entry, { automatic: false, signIn: true });
          },
          (data) => prism.events.emit("mcp.status", data),
        ),
      );
      prism.commands.register(
        createMcpLogoutCommand(
          entries,
          async (entry) => {
            const auth = oauthOf(entry.config);
            if (auth === undefined) throw new Error(`MCP server "${entry.config.id}" has no auth config`);
            await cancelPending(entry);
            await closeEntryBridge(entry);
            await signIn.credentialSlot().delete(auth.tokens);
            entry.state = "closed";
            entry.reason = "signed_out";
            entry.error = undefined;
          },
          (data) => prism.events.emit("mcp.status", data),
        ),
      );
    }

    // On dispose, close all bridges
    prism.onDispose(async () => {
      disposal.abort();
      signIn.closeListeners();
      await Promise.all([connector.settled(), reconnector.settled()]);
      await Promise.all(
        entries.map(async (entry) => {
          await closeEntryBridge(entry);
          entry.state = "closed";
        }),
      );
    });
  },
});

export default mcpPackageDefinition;

export function mcp(config?: McpPackageConfig): PackageInstance {
  return mcpPackageDefinition(config);
}
