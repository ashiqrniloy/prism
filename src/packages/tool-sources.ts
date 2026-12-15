import type { ToolDefinition } from "../contracts.js";
import { createToolRegistry } from "../tools.js";
import { PackageLoadError } from "./errors.js";
import { MAX_STATUS_NOTES, type NoteFn, type PackageToolEntry } from "./loader-types.js";
import { RESERVED_TOOL_NAMES } from "./registrations.js";

export interface ToolSourcesContext {
  /** Names the host's own `tools.add` holds. */
  readonly hostTools: () => readonly string[];
  /** Tools packages registered directly: their names are taken before any source's. */
  readonly toolEntries: ReadonlyMap<string, PackageToolEntry>;
  /** `disable.tools` names, removed at each snapshot. */
  readonly disabledTools: ReadonlySet<string>;
  readonly note: NoteFn;
  readonly noteIgnoredSchemaKeywords: (owner: string, tool: ToolDefinition) => void;
  readonly setupComplete: () => boolean;
}

/** The `tools.source` lists packages registered, and the snapshot each run reads from them. */
export function createToolSources(ctx: ToolSourcesContext) {
  const sources: { readonly owner: string; readonly list: () => readonly ToolDefinition[] }[] = [];
  const sourceOwners = new Map<string, string>();
  const sourceNotes = new Set<string>();
  const schemaNoted = new Set<string>();

  const register = (owner: string, list: () => readonly ToolDefinition[]): void => {
    if (ctx.setupComplete()) {
      throw new PackageLoadError("registration_closed", "tools.source registered after package setup was complete.", { package: owner });
    }
    if (typeof list !== "function") throw new TypeError("tools.source requires a function");
    sources.push({ owner, list });
  };

  const removeOwner = (owner: string): void => {
    for (let i = sources.length - 1; i >= 0; i--) if (sources[i]?.owner === owner) sources.splice(i, 1);
    for (const [tool, holder] of sourceOwners) if (holder === owner) sourceOwners.delete(tool);
  };

  /** A source note is recorded once per distinct message, so a standing conflict does not repeat every run. */
  const noteOnce = (owner: string, level: "info" | "warn", message: string): void => {
    const key = `${owner}\u0000${message}`;
    if (sourceNotes.has(key)) return;
    if (sourceNotes.size >= MAX_STATUS_NOTES) sourceNotes.clear();
    sourceNotes.add(key);
    ctx.note(owner, level, message);
  };

  /** A source's answer, or `undefined` (noted) when it threw or answered something other than an array. */
  const read = (owner: string, list: () => readonly ToolDefinition[]): readonly ToolDefinition[] | undefined => {
    try {
      const answered = list();
      if (!Array.isArray(answered)) throw new TypeError("tools.source must answer an array");
      return answered;
    } catch (error) {
      noteOnce(owner, "warn", `tools.source failed and added no tools this run: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };

  /** Why `tool` from `owner`'s source is dropped this snapshot, or `undefined` when it is kept. */
  const dropReason = (tool: ToolDefinition, hostNames: ReadonlySet<string>, taken: ReadonlyMap<string, string>): string | undefined => {
    const holder = RESERVED_TOOL_NAMES.has(tool.name)
      ? "the kernel"
      : (ctx.toolEntries.get(tool.name)?.owner ?? (hostNames.has(tool.name) ? "the host" : taken.get(tool.name)));
    if (holder !== undefined) return `tool ${tool.name} from tools.source was dropped: the name is already taken by ${holder}`;
    try {
      createToolRegistry([tool]);
    } catch (error) {
      return `tool ${tool.name} from tools.source was dropped: ${error instanceof Error ? error.message : String(error)}`;
    }
    return undefined;
  };

  /**
   * Plan 234 Task 4: one read of every tool source, checked as `registerTool` checks (shape, effects, timeout, and
   * names taken by the kernel, a registered tool, the host, or an earlier source). Never throws: a bad tool or a
   * throwing source is dropped with a note. Names in `disable.tools` are removed here, at each snapshot.
   */
  const snapshot = (): readonly PackageToolEntry[] => {
    if (sources.length === 0) return [];
    const hostNames = new Set(ctx.hostTools());
    const taken = new Map<string, string>();
    const out: PackageToolEntry[] = [];
    for (const { owner, list } of sources) {
      for (const tool of read(owner, list) ?? []) {
        if (
          typeof tool !== "object" ||
          tool === null ||
          typeof tool.name !== "string" ||
          tool.name.length === 0 ||
          typeof tool.execute !== "function"
        ) {
          noteOnce(owner, "warn", "tools.source answered a tool without a name and an execute function; it was dropped");
          continue;
        }
        if (ctx.disabledTools.has(tool.name)) continue;
        const dropped = dropReason(tool, hostNames, taken);
        if (dropped !== undefined) {
          noteOnce(owner, "warn", dropped);
          continue;
        }
        taken.set(tool.name, owner);
        out.push({ owner, tool });
        if (!schemaNoted.has(tool.name)) {
          schemaNoted.add(tool.name);
          ctx.noteIgnoredSchemaKeywords(owner, tool);
        }
      }
    }
    sourceOwners.clear();
    for (const [tool, owner] of taken) sourceOwners.set(tool, owner);
    return out;
  };

  return {
    register,
    removeOwner,
    snapshot,
    /** The package whose source supplied `tool` at the latest snapshot. */
    owner: (tool: string): string | undefined => sourceOwners.get(tool),
    get size(): number {
      return sources.length;
    },
  };
}
