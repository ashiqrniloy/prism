/**
 * `@arnilo/prism-extensions/delegate` — sub-agents as a tool.
 *
 * The `delegate` tool runs a named child as a session of the parent's own agent, linked to the parent session and
 * limited to the tools of the packages it inherits. Child activity is reported as `delegate.step` package events, and
 * under `report: "stream"` as bounded `delegate.activity` events. A child sees `delegate` only below `maxDepth`.
 * With `scratchpad` on, a session and all children under it share the `scratchpad` tool's notes.
 *
 * ```ts
 * import delegate from "@arnilo/prism-extensions/delegate";
 * packages: [mockProvider(), tools(), delegate({ children: { reviewer: { inherit: ["@arnilo/prism-tools/coding"], instructions: "Review the diff." } } })];
 * ```
 */

import { fileURLToPath } from "node:url";
import { definePackage, type PackageInstance } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import { resolveAgentChildren } from "./agent-files.js";
import { createAgentRegistry, DELEGATE_AGENTS_SERVICE, type DelegateAgentRegistry, type DelegateAgentSource } from "./agents.js";
import { DEFAULT_MAX_CONCURRENT, type DelegateConfig, delegateConfigSchema } from "./config.js";
import { assertChildWithinCeilings, resolveDelegateCeilings } from "./limits.js";
import { createDelegateRuntime, DELEGATE_PACKAGE, DelegateError, MAX_ANNOUNCED_DELEGATIONS } from "./runtime.js";
import { createScratchpads, registerScratchpadTool, SCRATCHPAD_SERVICE, type ScratchpadService } from "./scratchpad.js";
import { createDelegateService, DELEGATE_SERVICE, type DelegateService } from "./service.js";
import { createDelegateTools } from "./tools.js";

export {
  createActivityReporter,
  DEFAULT_ACTIVITY_FLUSH_MS,
  type DelegateActivityInput,
  type DelegateActivityKind,
  delegateActivityData,
  MAX_DELEGATE_ACTIVITY_TEXT_BYTES,
} from "./activity.js";
export { AGENT_TOOL_NAMES, type AgentFileNote, resolveAgentChildren } from "./agent-files.js";
export { DELEGATE_AGENTS_SERVICE, type DelegateAgentRegistry, type DelegateAgentSource } from "./agents.js";
export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_QUEUE_TIMEOUT_MS,
  type DelegateCeilings,
  type DelegateChildConfig,
  type DelegateChildLimits,
  type DelegateConfig,
  type DelegateContextConfig,
  type DelegateReport,
  type DelegateScratchpadConfig,
  delegateConfigSchema,
  HARD_MAX_DEPTH,
} from "./config.js";
export {
  type ContextUsed,
  DEFAULT_CONTEXT_MAX_CHARS,
  resolveChildContext,
  SUMMARY_INSTRUCTION,
} from "./context.js";
export {
  type DelegationMerge,
  type DelegationUnrecorded,
  type IsolatedWorktree,
  type IsolationWorkspace,
  mergeMessage,
} from "./isolation.js";
export {
  assertChildWithinCeilings,
  DEFAULT_CHILD_CEILINGS,
  DEFAULT_CHILD_LIMITS,
  DEFAULT_MAX_RESULT_MAX_CHARS,
  DEFAULT_RESULT_MAX_CHARS,
  DEFAULT_RETAINED_RESULT_CHARS,
  type DelegateCeilingAxis,
  DelegateCeilingError,
  type ResolvedDelegateCeilings,
  resolveChildLimits,
  resolveDelegateCeilings,
  resolveResultMaxChars,
} from "./limits.js";
export { createSlotQueue, type SlotQueue } from "./queue.js";
export {
  DEFAULT_CHILD_INSTRUCTIONS,
  DELEGATE_TOOL_NAMES,
  DelegateError,
  type DelegationOutcome,
  type DelegationStatus,
  MAX_ANNOUNCED_DELEGATIONS,
} from "./runtime.js";
export {
  SCRATCHPAD_SERVICE,
  type Scratchpad,
  ScratchpadError,
  type ScratchpadErrorCode,
  type ScratchpadService,
} from "./scratchpad.js";
export { createDelegateService, DELEGATE_SERVICE, type DelegateService } from "./service.js";
export {
  DelegateStepError,
  type DelegateStepInput,
  type DelegateStepPhase,
  delegateStepData,
  MAX_DELEGATE_STEP_APPROVALS,
} from "./step.js";

function definitionFor(supplied: Readonly<Record<string, DelegateAgentSource>>) {
  return definePackage<DelegateConfig>({
    name: DELEGATE_PACKAGE,
    version: manifest.version,
    description: "Sub-agents as a tool: a delegate tool whose child is a linked session limited to the tools of chosen packages.",
    requires: { api: 4 },
    capabilities: ["models", "background", "session-state", "sessions"],
    config: delegateConfigSchema,
    setup(prism) {
      // Registered first: `requiresTools` hides the skill whenever no `delegate` tool is registered (no visible child).
      prism.skills.addDir(fileURLToPath(new URL("../skills", import.meta.url)));
      const config = prism.config;
      if ((config as { ownership?: unknown }).ownership !== undefined) {
        throw new DelegateError(
          "ownership is retired: a child is a session linked to the parent session and inherits its ownership scope; remove the key",
        );
      }
      if (config.agentsRoot !== undefined && config.defaultInherit === undefined) {
        throw new DelegateError(
          "defaultInherit is required when agentsRoot is set: an agent file cannot choose which packages its child inherits",
        );
      }
      if (config.defaultInherit?.includes(DELEGATE_PACKAGE) === true) {
        throw new DelegateError(`defaultInherit cannot include ${DELEGATE_PACKAGE}: a child never sees the delegate tool`);
      }
      // Provided first, so a package listed after this one can register the agents children name (`delegateAgents`).
      const agents = createAgentRegistry((message) => new DelegateError(message));
      prism.services.provide<DelegateAgentRegistry>(DELEGATE_AGENTS_SERVICE, agents.registry);
      for (const [name, agent] of Object.entries(supplied)) agents.registry.register(name, agent);
      const { scratchpad = false } = config;
      const pads = createScratchpads(prism, typeof scratchpad === "object" ? scratchpad : {});
      prism.services.provide<ScratchpadService>(SCRATCHPAD_SERVICE, pads.service);
      prism.onDispose(pads.dispose);
      if (scratchpad !== false) registerScratchpadTool(prism, pads);
      const { children, notes } = resolveAgentChildren(config);
      for (const note of notes) prism.status.note(note.level, note.text);
      const ceilings = resolveDelegateCeilings(config.ceilings);
      for (const [name, child] of Object.entries(children)) {
        if (child.agent === undefined && child.inherit === undefined) {
          throw new DelegateError(`Child ${name} needs inherit (the packages whose tools it may call) or agent (a host-supplied agent)`);
        }
        if (child.agent !== undefined) {
          if (child.inherit !== undefined && child.inherit.length > 0) {
            throw new DelegateError(`Child ${name} sets agent and inherit: an agent child takes its tools from its own agent`);
          }
          if (child.isolation === "worktree") {
            throw new DelegateError(`Child ${name} sets agent and isolation "worktree": an agent child runs in its own agent's workspace`);
          }
          if (child.context !== undefined && child.context !== "none") {
            throw new DelegateError(`Child ${name} sets agent and context: an agent child sees only its brief`);
          }
        }
        if (child.inherit?.includes(DELEGATE_PACKAGE) === true) {
          throw new DelegateError(`Child ${name} cannot inherit ${DELEGATE_PACKAGE}: a child never sees the delegate tool`);
        }
        assertChildWithinCeilings(name, child, ceilings);
      }
      if (Object.keys(children).length === 0) {
        prism.status.note("warn", "No delegate children are configured, so the delegate tool is not registered.");
        return;
      }
      const runtime = createDelegateRuntime(prism, children, ceilings, agents, pads);
      // The service is always provided: a hidden child is reachable only through it.
      prism.services.provide<DelegateService>(DELEGATE_SERVICE, createDelegateService(runtime));
      prism.onDispose(() => runtime.abortAll());
      if (runtime.childNames.length === 0) {
        prism.status.note(
          "info",
          "Every delegate child is hidden, so no delegate tools are registered; the delegate service still starts them.",
        );
        return;
      }
      const maxDepth = runtime.maxDepth;
      if (maxDepth > 1 && (config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT) < maxDepth) {
        prism.status.note(
          "warn",
          `maxConcurrent is below maxDepth: a sync child that delegates waits for a slot its own ancestors hold, and times out after queueTimeoutMs.`,
        );
      }
      // A session at `maxDepth` or deeper neither sees nor can call the tools (the runtime also refuses, fail closed).
      const when = (session: { readonly depth?: number }) => (session.depth ?? 0) < maxDepth;
      for (const tool of createDelegateTools(runtime)) prism.tools.register(tool, { when });
      if (config.announceAsync !== false) {
        prism.hooks.on(
          "run.end",
          (payload, context) => {
            if (context.signal?.aborted) return undefined;
            const pending = runtime.takeUnannounced(payload.sessionId);
            if (pending.length === 0) return undefined;
            const shown = pending.slice(0, MAX_ANNOUNCED_DELEGATIONS);
            const lines = shown.map((entry) => `- ${entry.id} (child ${entry.child}, ${entry.settled ? "finished, unread" : "running"})`);
            if (pending.length > shown.length) lines.push(`- …and ${pending.length - shown.length} more`);
            return {
              continue: {
                reason: "Async delegations of this conversation have not been read.",
                steer: `Async delegations not read yet:\n${lines.join("\n")}\nCall delegate_wait for each answer you still need, or delegate_cancel for one you do not.`,
              },
            };
          },
          { id: "announce-async" },
        );
      }
    },
  });
}

const definition = definitionFor({});

export default definition;

/**
 * The delegate package with host-supplied child agents for `children.<name>.agent`:
 *
 * ```ts
 * delegateWithAgents({ claude: claudeAgent }, { children: { analyst: { agent: "claude", tools: { only: ["Read", "Grep", "Glob"] } } } })
 * ```
 *
 * An agent is not JSON, so it cannot come from a manifest: a manifest-configured delegate package gets its agents
 * from another package, through the `delegate.agents` service (`register(name, agent)`).
 */
export function delegateWithAgents(
  agents: Readonly<Record<string, DelegateAgentSource>>,
  config: Partial<DelegateConfig> = {},
): PackageInstance {
  return definitionFor(agents)(config);
}
