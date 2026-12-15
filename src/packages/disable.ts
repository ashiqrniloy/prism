import type { AgentConfig } from "../contracts.js";
import type { HookBus } from "../hooks/index.js";
import { PackageLoadError } from "./errors.js";
import { listNames } from "./loader-types.js";
import type { Registrations } from "./registrations.js";

export function disableIds(label: string, ids: unknown): readonly string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError(`disable.${label} must be an array of non-empty strings`);
  }
  return ids;
}

export interface DisableContext {
  readonly hostConfig: Partial<Pick<AgentConfig, "tools" | "skills" | "disable">>;
  readonly registrations: Pick<Registrations, "toolEntries" | "toolRegistry" | "skillOwners" | "skillRegistry" | "commandEntries">;
  /** Whether a package registered a `tools.source`: a name it may supply later is deferred, not unknown. */
  readonly hasToolSources: boolean;
  readonly bus: Pick<HookBus, "remove">;
  /** Host tool and skill names removed here; every view filters them. */
  readonly disabled: { readonly tools: Set<string>; readonly skills: Set<string> };
}

/**
 * Removes contributions by id. Runs after every `setup`, so a package cannot re-add one. `disable.packages` is not
 * here: the loader filters those packages out before ordering, so they never run `setup`.
 */
export function applyDisable(ctx: DisableContext): void {
  const { hostConfig, registrations, disabled } = ctx;
  const disable = hostConfig.disable;
  if (!disable) return;
  const unknown = (kind: string, id: string): PackageLoadError =>
    new PackageLoadError("unknown_disable_id", `disable.${kind} names "${id.slice(0, 64)}", which nothing loaded carries.`);
  for (const id of disableIds("tools", disable.tools)) {
    if (registrations.toolEntries.delete(id)) registrations.toolRegistry.unregister?.(id);
    else if (listNames(hostConfig.tools?.add).includes(id)) disabled.tools.add(id);
    // A source may supply the name later: defer it to each snapshot instead of failing the load.
    else if (ctx.hasToolSources) disabled.tools.add(id);
    else throw unknown("tools", id);
  }
  for (const id of disableIds("skills", disable.skills)) {
    if (registrations.skillOwners.delete(id)) registrations.skillRegistry.unregister?.(id);
    else if (listNames(hostConfig.skills?.add).includes(id)) disabled.skills.add(id);
    else throw unknown("skills", id);
  }
  for (const id of disableIds("commands", disable.commands)) {
    if (!registrations.commandEntries.delete(id)) throw unknown("commands", id);
  }
  for (const id of disableIds("hooks", disable.hooks)) {
    if (!ctx.bus.remove(id)) throw unknown("hooks", id);
  }
}
