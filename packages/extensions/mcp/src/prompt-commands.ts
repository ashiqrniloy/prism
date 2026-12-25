import { type JsonObject, type PackageAPI, type PackageCommand, PackageLoadError, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import type { McpPackageConfig } from "./config.js";
import { DEFAULT_MAX_CAPABILITY_ITEMS } from "./limits.js";
import { capabilityBridgeOf, type InternalServerEntry, redactMcpError } from "./status.js";
import { McpUnsupportedCapabilityError } from "./types.js";

/** The kernel's bound on a command name. */
const MAX_COMMAND_NAME_CHARS = 128;
const MAX_DESCRIPTION_CHARS = 300;
/** Whitespace is not allowed in a command name, and control or format characters would rewrite a terminal. */
const UNUSABLE_NAME = /[\s\p{C}]/u;

/** The fields read from a listed MCP prompt. */
interface ListedPrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly { readonly name: string; readonly required?: boolean }[];
}

export interface McpPromptCommands {
  /**
   * Registers a command for each prompt the connected server lists that has none yet. Never throws: a server whose
   * prompts cannot be listed stays connected, with one note.
   */
  register(entry: InternalServerEntry, signal: AbortSignal): Promise<void>;
}

async function currentPrompts(entry: InternalServerEntry, signal?: AbortSignal): Promise<readonly ListedPrompt[]> {
  return (await capabilityBridgeOf(entry).listPrompts({ signal })) as readonly ListedPrompt[];
}

function describePrompt(entry: InternalServerEntry, prompt: ListedPrompt): string {
  const text = (prompt.description ?? "").replace(/[\s\p{C}]+/gu, " ").trim();
  return text.slice(0, MAX_DESCRIPTION_CHARS) || `Prompt ${prompt.name} of MCP server ${entry.config.id}`;
}

/** Checks the arguments against the prompt as the server lists it now. */
function assertArguments(prompt: ListedPrompt, command: string, args: JsonObject): void {
  const declared = prompt.arguments ?? [];
  const missing = declared.filter((argument) => argument.required && !Object.hasOwn(args, argument.name)).map((argument) => argument.name);
  if (missing.length > 0) throw new Error(`${command} needs ${missing.join(", ")}`);
  const unknown = Object.keys(args).filter((name) => !declared.some((argument) => argument.name === name));
  if (unknown.length === 0) return;
  const accepted = declared.length > 0 ? declared.map((argument) => argument.name).join(", ") : "no arguments";
  throw new Error(`${command} does not take ${unknown.join(", ")}; it takes ${accepted}`);
}

/**
 * A command cannot be unregistered, so it looks the prompt up each time: one the server has removed, or a server that
 * is down, answers an error. The messages go to the caller, never into a run.
 */
function createPromptCommand(entry: InternalServerEntry, name: string, listed: ListedPrompt): PackageCommand {
  const serverId = entry.config.id;
  return {
    name,
    description: describePrompt(entry, listed),
    // Any names: the prompt's arguments may change after registration, and `run` checks them as they are then.
    args: { type: "object", additionalProperties: { type: "string" } },
    run: async (args: JsonObject) => {
      try {
        const prompt = (await currentPrompts(entry)).find((candidate) => candidate.name === listed.name);
        if (!prompt) throw new Error(`MCP server "${serverId}" no longer offers the prompt "${listed.name}"`);
        assertArguments(prompt, name, args);
        const result = (await capabilityBridgeOf(entry).getPrompt(prompt.name, args as Record<string, string>)) as {
          readonly description?: string;
          readonly messages: readonly unknown[];
        };
        return {
          serverId,
          prompt: prompt.name,
          ...(result.description === undefined ? {} : { description: result.description }),
          messages: result.messages,
          trust: UNTRUSTED_EXTERNAL_TRUST,
        };
      } catch (error) {
        // No `cause`: it would carry the text this redacts.
        throw new Error(redactMcpError(entry.config, error));
      }
    },
  };
}

export function createPromptCommands(prism: PackageAPI<McpPackageConfig>): McpPromptCommands {
  const maxCommands = prism.config.limits?.maxCapabilityItems ?? DEFAULT_MAX_CAPABILITY_ITEMS;
  /** Command names by server id. */
  const registered = new Map<string, Set<string>>();
  /** The last note per server, so a reconnect does not repeat it. */
  const noted = new Map<string, string>();
  const note = (entry: InternalServerEntry, message: string): void => {
    if (noted.get(entry.config.id) === message) return;
    noted.set(entry.config.id, message);
    prism.status.note("warn", `MCP server "${entry.config.id}": ${message}`);
  };

  /** False when another package holds the name. */
  const registerCommand = (command: PackageCommand): boolean => {
    try {
      prism.commands.register(command);
      return true;
    } catch (error) {
      if (error instanceof PackageLoadError && error.code === "command_conflict") return false;
      throw error;
    }
  };

  const register = async (entry: InternalServerEntry, signal: AbortSignal): Promise<void> => {
    if (entry.config.prompts !== true) return;
    const names = registered.get(entry.config.id) ?? new Set<string>();
    registered.set(entry.config.id, names);
    let skipped = 0;
    try {
      for (const prompt of await currentPrompts(entry, signal)) {
        const name = `mcp:${entry.config.id}:${prompt.name}`;
        if (names.has(name)) continue;
        // Commands stay for the agent's life, so a server that renames its prompts on each connect must not add them forever.
        const usable = names.size < maxCommands && name.length <= MAX_COMMAND_NAME_CHARS && !UNUSABLE_NAME.test(name);
        if (usable && registerCommand(createPromptCommand(entry, name, prompt))) names.add(name);
        else skipped += 1;
      }
    } catch (error) {
      // The connection dropped, or someone took it over: whatever connects next lists the prompts again.
      if (entry.state !== "connected" || (signal.aborted && signal.reason?.name !== "TimeoutError")) return;
      const why = error instanceof McpUnsupportedCapabilityError ? "the server offers none" : redactMcpError(entry.config, error);
      note(entry, `no prompt commands registered: ${why}`);
      return;
    }
    if (skipped > 0) note(entry, `${skipped} prompt(s) skipped: the name has spaces, is too long or is taken, or the server has too many`);
  };

  return { register };
}
