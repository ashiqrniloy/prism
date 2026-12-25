import type { JsonObject, PackageCommand } from "@arnilo/prism";
import type { InternalServerEntry } from "./status.js";
import { toServerStatus } from "./status.js";

function configuredEntry(entries: readonly InternalServerEntry[], id: string): InternalServerEntry {
  const entry = entries.find((candidate) => candidate.config.id === id);
  if (!entry) throw new Error(`MCP server "${id}" is not configured`);
  return entry;
}

export function createMcpStatusCommand(entries: InternalServerEntry[], emitStatus: (data: JsonObject) => void): PackageCommand {
  return {
    name: "mcp:status",
    description: "Show status of configured MCP servers",
    args: { type: "object", properties: {}, additionalProperties: false },
    run: async () => {
      const servers = entries.map(toServerStatus);
      emitStatus({ servers });
      return { servers };
    },
  };
}

export function createMcpReconnectCommand(
  entries: InternalServerEntry[],
  reconnectServer: (entry: InternalServerEntry) => Promise<void>,
  emitStatus: (data: JsonObject) => void,
): PackageCommand {
  return {
    name: "mcp:reconnect",
    description: "Reconnect an MCP server",
    args: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
      },
      required: ["id"],
      additionalProperties: false,
    },
    run: async (args: JsonObject) => {
      const entry = configuredEntry(entries, String(args.id));
      await reconnectServer(entry);
      const status = toServerStatus(entry);
      emitStatus(status);
      return status;
    },
  };
}

/** Prints each listed tool's current digest, withheld tools included, as an object to paste into `pins`. */
export function createMcpPinsCommand(entries: InternalServerEntry[]): PackageCommand {
  return {
    name: "mcp:pins",
    description: "Print the current digest of each tool an MCP server lists, for its pins config",
    args: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
    run: async (args: JsonObject) => {
      const entry = configuredEntry(entries, String(args.id));
      const digests = entry.state === "connected" ? entry.bridge?.toolDigests : undefined;
      if (!digests) {
        throw new Error(`MCP server "${entry.config.id}" is ${entry.state}; connect it to read its tool digests`);
      }
      // `fromEntries` keeps a tool named `__proto__` as an own key.
      return { id: entry.config.id, pins: Object.fromEntries([...digests].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
    },
  };
}

/** `closeServer` closes the bridge and cancels a pending reconnect or sign-in, so a closed server stays closed. */
export function createMcpCloseCommand(
  entries: InternalServerEntry[],
  closeServer: (entry: InternalServerEntry) => Promise<void>,
  emitStatus: (data: JsonObject) => void,
): PackageCommand {
  return {
    name: "mcp:close",
    description: "Close one or all MCP servers",
    args: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      additionalProperties: false,
    },
    run: async (args: JsonObject) => {
      const id = args.id !== undefined ? String(args.id) : undefined;
      if (id !== undefined) {
        const entry = configuredEntry(entries, id);
        await closeServer(entry);
        const status = toServerStatus(entry);
        emitStatus(status);
        return status;
      }

      await Promise.all(entries.map(closeServer));
      const servers = entries.map(toServerStatus);
      emitStatus({ servers });
      return { servers };
    },
  };
}

function createMcpServerCommand(
  name: string,
  description: string,
  entries: InternalServerEntry[],
  action: (entry: InternalServerEntry) => Promise<void>,
  emitStatus: (data: JsonObject) => void,
): PackageCommand {
  return {
    name,
    description,
    args: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
    run: async (args: JsonObject) => {
      const entry = configuredEntry(entries, String(args.id));
      await action(entry);
      const status = toServerStatus(entry);
      emitStatus(status);
      return status;
    },
  };
}

/** Signs in to an OAuth server through `host.ui` (dropping stored tokens first), then reconnects it. */
export function createMcpLoginCommand(
  entries: InternalServerEntry[],
  login: (entry: InternalServerEntry) => Promise<void>,
  emitStatus: (data: JsonObject) => void,
): PackageCommand {
  return createMcpServerCommand("mcp:login", "Sign in to an OAuth-protected MCP server", entries, login, emitStatus);
}

/** Deletes an OAuth server's stored sign-in record and closes its bridge. */
export function createMcpLogoutCommand(
  entries: InternalServerEntry[],
  logout: (entry: InternalServerEntry) => Promise<void>,
  emitStatus: (data: JsonObject) => void,
): PackageCommand {
  return createMcpServerCommand("mcp:logout", "Sign out of an OAuth-protected MCP server", entries, logout, emitStatus);
}
