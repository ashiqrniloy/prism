import type { ToolDefinition } from "@arnilo/prism";
import type { McpServerConfig, McpToolLists } from "./config.js";
import { defaultMcpNamePrefix } from "./names.js";

export interface FilteredServerTools {
  readonly tools: readonly ToolDefinition[];
  /** Pinned remote names withheld because the current definition differs from the pin, sorted. */
  readonly changedPins: readonly string[];
}

/** `*` matches any run of characters and everything else is literal. Two pointers, no regex: the server picks `name`. */
export function matchesToolGlob(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p;
      p += 1;
      resume = n;
    } else if (pattern[p] === name[n]) {
      p += 1;
      n += 1;
    } else if (star >= 0) {
      p = star + 1;
      resume += 1;
      n = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/** `deny` wins over `allow`; an absent `allow` lets every other tool through and an empty one lets none. */
function passesLists(lists: McpToolLists | undefined, name: string): boolean {
  const matches = (pattern: string): boolean => matchesToolGlob(pattern, name);
  if (lists?.deny?.some(matches)) return false;
  return lists?.allow === undefined || lists.allow.some(matches);
}

/**
 * The bridged tools this server may offer, past the host's `tools` lists and `pins`. A tool the
 * lists withhold is never reported as a changed pin. A pinned tool without a known digest is withheld.
 */
export function filterServerTools(
  server: McpServerConfig,
  tools: readonly ToolDefinition[],
  digests: ReadonlyMap<string, string> | undefined,
): FilteredServerTools {
  const { tools: lists, pins, pinMode } = server;
  if (lists === undefined && pins === undefined && pinMode !== "strict") return { tools, changedPins: [] };
  const prefix = server.namePrefix ?? defaultMcpNamePrefix(server.id);
  const offered: ToolDefinition[] = [];
  const changedPins: string[] = [];
  for (const tool of tools) {
    const name = tool.name.slice(prefix.length);
    if (!passesLists(lists, name)) continue;
    // `hasOwn`: a server may name a tool `constructor`.
    const pin = pins !== undefined && Object.hasOwn(pins, name) ? pins[name] : undefined;
    if (pin === undefined) {
      if (pinMode !== "strict") offered.push(tool);
    } else if (digests?.get(name) === pin) {
      offered.push(tool);
    } else {
      changedPins.push(name);
    }
  }
  return { tools: offered, changedPins: changedPins.sort() };
}
