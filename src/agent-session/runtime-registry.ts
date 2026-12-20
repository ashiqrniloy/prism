/**
 * Per-agent kernel runtime registry (leaf module). Kept free of session imports so
 * `agent-run-state.ts` can read an agent's hook registrations for the durable fingerprint
 * without forming a cycle through `create-agent.ts` → `session.ts`.
 */
import type { Agent, AgentConfig, AgentEvent, Skill, ToolDefinition } from "../contracts.js";
import type { HookBus } from "../hooks/index.js";
import type { LoopStrategy } from "../loop/types.js";
import { PackageLoadError } from "../packages/errors.js";
import type { LoadedPackages } from "../packages/loader.js";
import type { SlotRegistry } from "../slots/index.js";

/** Per-agent kernel runtime: the host hook bus and the slot registry. Never public. */
export interface AgentRuntime {
  /** Swapped atomically by `agent.reload()`; sessions re-bind on their next use. */
  hooks: HookBus;
  slots: SlotRegistry;
  /** Loaded packages, their declared capabilities, and status notes. */
  packages: LoadedPackages;
  /** Set for the duration of `agent.reload()`: a run that starts now would see a half-swapped runtime. */
  reloading?: boolean;
  /** Plan 255 Task 4: set when `dispose()` starts, so `fork()` refuses to register a session on a disposed agent. */
  disposed?: boolean;
  /**
   * Plan 177 Task 5: sessions open on this agent, added when a session opens and dropped once its
   * `close()` began and its live run settled (plan 255 Task 4). `dispose()` aborts and closes each one. Structural type keeps this leaf session-free.
   */
  readonly openSessions: OpenSessionRegistry<OpenSessionHandle>;
  emitAgentEvent?(event: AgentEvent): void;
}

/** What the registry needs of a session handle. */
export interface OpenSessionHandle {
  readonly id: string;
  close(): Promise<void>;
}

/**
 * Plan 247 Task 2: the agent's open session handles, counted by session id. Several handles of one id can be open;
 * `session.opened` fires for the first (`claimOpened`) and `session.closed` for the last (`delete` returns 0).
 */
export class OpenSessionRegistry<S extends OpenSessionHandle> implements Iterable<S> {
  private readonly handles = new Set<S>();
  private readonly counts = new Map<string, number>();
  private readonly opened = new Set<string>();

  add(handle: S): void {
    if (this.handles.has(handle)) return;
    this.handles.add(handle);
    this.counts.set(handle.id, (this.counts.get(handle.id) ?? 0) + 1);
  }

  /** Drops `handle` and returns how many handles of its id stay open. At 0 the id's opened flag clears. */
  delete(handle: S): number {
    if (!this.handles.delete(handle)) return this.countOf(handle.id);
    const remaining = (this.counts.get(handle.id) ?? 1) - 1;
    if (remaining > 0) {
      this.counts.set(handle.id, remaining);
      return remaining;
    }
    this.counts.delete(handle.id);
    this.opened.delete(handle.id);
    return 0;
  }

  countOf(id: string): number {
    return this.counts.get(id) ?? 0;
  }

  /** True once per open stretch of an id: the caller emits `session.opened`. */
  claimOpened(id: string): boolean {
    if (this.opened.has(id)) return false;
    this.opened.add(id);
    return true;
  }

  get size(): number {
    return this.handles.size;
  }

  [Symbol.iterator](): Iterator<S> {
    return this.handles[Symbol.iterator]();
  }
}

const runtimes = new WeakMap<Agent, AgentRuntime>();

export function registerAgentRuntime(agent: Agent, runtime: AgentRuntime): void {
  runtimes.set(agent, runtime);
}

export function agentRuntime(agent: Agent): AgentRuntime {
  const runtime = runtimes.get(agent);
  if (!runtime) throw new Error("Agent was not created by createAgent()");
  return runtime;
}

/** Non-throwing lookup for kernel internals that may see a hand-rolled `Agent` object. */
export function tryAgentRuntime(agent: Agent): AgentRuntime | undefined {
  return runtimes.get(agent);
}

/** Registration-id marker for session-scoped hooks (session packs), excluded from the fingerprint. */
export const SESSION_HOOK_ID_MARKER = "#session-";

/** Whether a registration id belongs to a session-scoped hook (session packs, not agent definition). */
export function isSessionScopedHookId(id: string): boolean {
  return id.includes(SESSION_HOOK_ID_MARKER);
}

/**
 * Sorted registration ids, owner-scoped. Part of the durable fingerprint (roadmap §2.5).
 * Session-scoped pack hooks (id suffix `#session-<n>`) are run state restored from the checkpoint,
 * not agent definition, so they are excluded or a save/resume would always mismatch.
 */
export function agentHookIds(agent: Agent): readonly string[] {
  const hooks = tryAgentRuntime(agent)?.hooks;
  return hooks
    ? hooks
        .registrations()
        .filter((registration) => !isSessionScopedHookId(registration.id))
        .map((registration) => registration.id)
        .sort()
    : [];
}

/**
 * The loop an agent runs when it is not the kernel default: a direct `AgentConfig.slots.loop`, or the
 * loop a package provided (named by owner, or the only provider). `undefined` means the default loop.
 * Durable fingerprints and the durable-loop check read this, not `config.slots.loop`, so a package's
 * loop is covered too.
 */
export function assignedLoop(agent: Agent): LoopStrategy | undefined {
  const assigned = agent.config.slots?.loop;
  const slots = tryAgentRuntime(agent)?.slots;
  if (!slots) return typeof assigned === "string" ? undefined : assigned;
  return slots.ownerOf("loop", assigned) === "kernel" ? undefined : slots.resolve("loop", assigned);
}

/** Whether packages add or `disable` removes any tool, so the host's own tools are not the whole view. */
export function packagesAffectTools(agent: Agent): boolean {
  const packages = tryAgentRuntime(agent)?.packages;
  return Boolean(packages && (packages.tools().length > 0 || packages.disabled.tools.size > 0 || packages.hasToolSources));
}

/**
 * The agent's tools: the host's `AgentConfig.tools` plus what packages registered, minus `disable`.
 * `agent.config` stays the host's input and a host registry is never mutated, so every reader goes
 * through here (plan 146 Task 1 A2). The host's own list is returned untouched when nothing merges.
 */
export function agentToolList(agent: Agent, options: ToolListOptions = {}): readonly ToolDefinition[] {
  return toolListFor(agent.config, tryAgentRuntime(agent)?.packages, options);
}

/** `sources: false` leaves out `tools.source` tools (the durable-run fingerprint, plan 234 Task 4). */
export interface ToolListOptions {
  readonly sources?: boolean;
}

/** The same merge for a config/package pair that is not the agent's committed runtime (reload assembly). */
export function toolListFor(
  config: AgentConfig,
  packages: LoadedPackages | undefined,
  options: ToolListOptions = {},
): readonly ToolDefinition[] {
  const host = config.tools?.add ?? [];
  const added = packages?.tools() ?? [];
  // Read once per call: the loader already dropped invalid and conflicting source tools with a note.
  const sourced = options.sources === false ? [] : (packages?.sourceTools() ?? []);
  const disabled = packages?.disabled.tools;
  if (added.length === 0 && sourced.length === 0 && !disabled?.size) return host;
  const kept = host.filter((tool) => !disabled?.has(tool.name));
  const names = new Set(kept.map((tool) => tool.name));
  for (const { owner, tool } of added) {
    // A dynamic host registry can grow a name after the load-time check: fail closed, never replace.
    if (names.has(tool.name)) {
      throw new PackageLoadError("tool_conflict", `Tool ${tool.name} from ${owner} collides with a host tool.`, { package: owner });
    }
    names.add(tool.name);
  }
  // A host registry that grew a source tool's name after the snapshot check: the host keeps it.
  const extra = sourced.filter((entry) => !names.has(entry.tool.name)).map((entry) => entry.tool);
  return [...kept, ...added.map((entry) => entry.tool), ...extra];
}

/**
 * `AgentConfig.skills` with package skills merged in and `disable` applied, keeping the host's shape: a
 * registry stays a registry (skills activate on demand) and an array stays an array.
 */
export function agentSkillSource(agent: Agent): readonly Skill[] {
  return skillSourceFor(agent.config, tryAgentRuntime(agent)?.packages);
}

/** The same merge for a config/package pair that is not the agent's committed runtime (reload assembly). */
export function skillSourceFor(config: AgentConfig, packages: LoadedPackages | undefined): readonly Skill[] {
  const host = config.skills?.add ?? [];
  const added = packages?.skills() ?? [];
  const disabled = packages?.disabled.skills;
  if (added.length === 0 && !disabled?.size) return host;
  const kept = host.filter((skill) => !disabled?.has(skill.name));
  const names = new Set(kept.map((skill) => skill.name));
  for (const skill of added) {
    if (names.has(skill.name)) throw new PackageLoadError("skill_conflict", `Skill ${skill.name} collides with a host skill.`);
    names.add(skill.name);
  }
  return [...kept, ...added];
}

/** The package that registered `tool`, when a package did. */
export function toolOwner(agent: Agent, tool: string): string | undefined {
  const packages = tryAgentRuntime(agent)?.packages;
  return packages?.tools().find((entry) => entry.tool.name === tool)?.owner ?? packages?.sourceToolOwner(tool);
}
