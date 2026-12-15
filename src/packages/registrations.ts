import type { AgentConfig, ResolvedAgentCeilings, Skill, ToolDefinition } from "../contracts.js";
import { invalidSkillName } from "../contribution-parsing.js";
import { estimateTextBytes } from "../models/estimate.js";
import type { SessionContext } from "../session-context.js";
import { createSkillRegistry, isSameSkill } from "../skills.js";
import { createToolRegistry } from "../tools.js";
import type { PackageCommand } from "./api.js";
import { PackageLoadError } from "./errors.js";
import { listNames, type NoteFn, type PackageCommandEntry, type PackageToolEntry } from "./loader-types.js";
import { assertJsonSchemaSupported, compileToolSchema } from "./schema.js";

/** Names the kernel generates tools under, so a package cannot shadow them. `search_tools` left
 *  this set in plan 158 Task 7 — `@arnilo/prism-extensions/context-engineering` owns the activation tool, and
 *  Task 8 deleted the kernel's own run-assembly path — so `load_skill` is the only name left. */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["load_skill"]);

const MAX_COMMAND_NAME = 128;

export interface RegistrationsContext {
  readonly hostConfig: Partial<Pick<AgentConfig, "tools" | "skills">>;
  readonly ceilings: Readonly<ResolvedAgentCeilings>;
  readonly note: NoteFn;
  /** True once every `setup` returned: `tools.register` is closed from then on. */
  readonly setupComplete: () => boolean;
}

/** The registries behind `tools.register`, `skills.register` and `commands.register`, with their conflict checks. */
export function createRegistrations(ctx: RegistrationsContext) {
  const { hostConfig, ceilings, note } = ctx;
  const toolRegistry = createToolRegistry([], { duplicate: "error" });
  const toolEntries = new Map<string, PackageToolEntry>();
  const skillRegistry = createSkillRegistry([], { duplicate: "error", maxInstructionBytes: ceilings.skillInstructionBytes });
  const skillOwners = new Map<string, string>();
  const commandEntries = new Map<string, PackageCommandEntry>();

  /** One `info` note when the built-in argument check ignores part of a tool's `parameters` (plan 226 Task 2). */
  const noteIgnoredSchemaKeywords = (owner: string, tool: ToolDefinition): void => {
    if (hostConfig.tools?.validation === "off" || tool.validateArguments === false || !tool.parameters) return;
    const skipped = compileToolSchema(tool.parameters).skipped;
    if (skipped.length === 0) return;
    note(owner, "info", `tool ${tool.name}: argument validation ignores part of its parameters schema (${skipped.slice(0, 5).join("; ")})`);
  };

  const registerTool = (owner: string, tool: ToolDefinition, when: ((session: SessionContext) => boolean) | undefined): void => {
    if (ctx.setupComplete()) {
      throw new PackageLoadError("registration_closed", `Tool ${tool?.name ?? "unknown"} registered after package setup was complete.`, {
        package: owner,
      });
    }
    if (
      typeof tool !== "object" ||
      tool === null ||
      typeof tool.name !== "string" ||
      tool.name.length === 0 ||
      typeof tool.execute !== "function"
    ) {
      throw new TypeError("tools.register requires a tool with a name and an execute function");
    }
    if (when !== undefined && typeof when !== "function") throw new TypeError("tools.register `when` must be a function");
    const taken = RESERVED_TOOL_NAMES.has(tool.name)
      ? "the kernel"
      : (toolEntries.get(tool.name)?.owner ?? (listNames(hostConfig.tools?.add).includes(tool.name) ? "the host" : undefined));
    if (taken) {
      throw new PackageLoadError("tool_conflict", `Tool ${tool.name} is registered by ${owner} but is already taken by ${taken}.`, {
        package: owner,
      });
    }
    toolRegistry.register(tool);
    toolEntries.set(tool.name, { owner, tool, ...(when ? { when } : {}) });
    noteIgnoredSchemaKeywords(owner, tool);
  };

  const registerSkill = (owner: string, skill: Skill): void => {
    if (typeof skill !== "object" || skill === null || typeof skill.name !== "string" || skill.name.length === 0) {
      throw new TypeError("skills.register requires a skill with a name");
    }
    const invalidName = invalidSkillName(skill.name);
    if (invalidName) throw new TypeError(`skills.register: invalid skill name ${invalidName}`);
    if (typeof skill.instructions === "string" && estimateTextBytes(skill.instructions) > ceilings.skillInstructionBytes) {
      throw new PackageLoadError(
        "skill_too_large",
        `Skill ${skill.name} instructions exceed ceilings.skillInstructionBytes (${ceilings.skillInstructionBytes} bytes).`,
        { package: owner },
      );
    }
    const taken = skillOwners.get(skill.name) ?? (listNames(hostConfig.skills?.add).includes(skill.name) ? "the host" : undefined);
    if (taken) {
      // The same file registered twice (a host `skills.dirs` plus a discovery package, or a child that
      // inherits both) is one skill. A different path or body under the same name still fails closed.
      const existing =
        taken === "the host" ? hostConfig.skills?.add?.find((entry) => entry.name === skill.name) : skillRegistry.get(skill.name);
      if (existing && isSameSkill(existing, skill)) return;
      throw new PackageLoadError("skill_conflict", `Skill ${skill.name} is registered by ${owner} but is already taken by ${taken}.`, {
        package: owner,
      });
    }
    skillRegistry.register(skill);
    skillOwners.set(skill.name, owner);
  };

  const registerCommand = (owner: string, command: PackageCommand): void => {
    if (
      typeof command !== "object" ||
      command === null ||
      typeof command.name !== "string" ||
      command.name.length === 0 ||
      command.name.length > MAX_COMMAND_NAME ||
      /\s/.test(command.name) ||
      typeof command.description !== "string" ||
      typeof command.run !== "function"
    ) {
      throw new TypeError("commands.register requires a name without whitespace, a description, and a run function");
    }
    // A bad schema fails now (`config_schema_unsupported`), not on the first run of the command.
    if (command.args !== undefined) assertJsonSchemaSupported(command.args);
    const existing = commandEntries.get(command.name);
    if (existing) {
      throw new PackageLoadError("command_conflict", `Command ${command.name} is registered by both ${existing.package} and ${owner}.`, {
        package: owner,
      });
    }
    commandEntries.set(command.name, { name: command.name, description: command.description, package: owner, command });
  };

  /** Removes every tool, skill and command `owner` registered. */
  const removeOwner = (owner: string): void => {
    for (const [tool, entry] of toolEntries) {
      if (entry.owner !== owner) continue;
      toolEntries.delete(tool);
      toolRegistry.unregister?.(tool);
    }
    for (const [skill, holder] of skillOwners) {
      if (holder !== owner) continue;
      skillOwners.delete(skill);
      skillRegistry.unregister?.(skill);
    }
    for (const [command, entry] of commandEntries) if (entry.package === owner) commandEntries.delete(command);
  };

  return {
    toolRegistry,
    toolEntries,
    skillRegistry,
    skillOwners,
    commandEntries,
    noteIgnoredSchemaKeywords,
    registerTool,
    registerSkill,
    registerCommand,
    removeOwner,
  };
}

export type Registrations = ReturnType<typeof createRegistrations>;
