import type { AgentEvent, HookRegistrar, PackageInstance } from "@arnilo/prism";
import governance, { type GovernanceConfig, type GovernanceRule } from "@arnilo/prism-extensions/governance";
import guardrailPacks from "@arnilo/prism-extensions/guardrail-packs";
import mcp from "@arnilo/prism-extensions/mcp";
import modelRouter from "@arnilo/prism-extensions/model-router";
import observability, {
  createInMemoryTelemetry,
  createOpenTelemetryInstrumentation,
  type InMemoryTelemetry,
  type OpenTelemetryInstrumentation,
} from "@arnilo/prism-extensions/observability";
import type { HostConfig, HostDeps } from "./config.js";
import { HostStartError } from "./start.js";

/** Events the observability instrumentation consumes (the same catalog list the package observes). */
const OBSERVED_EVENTS = [
  "run.started",
  "run.completed",
  "run.failed",
  "run.suspended",
  "decision.resolved",
  "turn.started",
  "turn.completed",
  "tool.started",
  "tool.completed",
  "package.event",
] as const;

export interface HostTelemetry {
  readonly memory: InMemoryTelemetry;
  readonly instrumentation: OpenTelemetryInstrumentation;
  /** Observe handlers that feed this instrumentation from an agent. */
  readonly hooks: (hooks: HookRegistrar) => void;
  /** Host/scenario tenant context until Plan 273 adds tenant span attributes. */
  bindRun(runId: string, tenantId: string): void;
  /** Bind a session/thread id so each run's kernel run id inherits the tenant on `run.started`. */
  bindSession(sessionId: string, tenantId: string): void;
  tenantOf(runId: string): string | undefined;
  readonly runTenants: Readonly<Record<string, string>>;
}

/**
 * Host telemetry setup over the in-memory tracer/meter. The observability package builds no exporter, so a
 * host drives spans itself; this wiring is also the deterministic capture the enterprise scenario asserts.
 */
export function createHostTelemetry(): HostTelemetry {
  const memory = createInMemoryTelemetry();
  const instrumentation = createOpenTelemetryInstrumentation({ tracer: memory.tracer, meter: memory.meter });
  const tenants = new Map<string, string>();
  const sessions = new Map<string, string>();
  const hooks = (registrar: HookRegistrar): void => {
    for (const name of OBSERVED_EVENTS) {
      registrar.on(name, ((event: AgentEvent) => {
        if (event.type === "run.started") {
          const tenantId = sessions.get(event.sessionId);
          if (tenantId !== undefined) tenants.set(event.runId, tenantId);
        }
        instrumentation.handleAgentEvent(event);
      }) as never);
    }
  };
  return {
    memory,
    instrumentation,
    hooks,
    bindRun(runId, tenantId) {
      tenants.set(runId, tenantId);
    },
    bindSession(sessionId, tenantId) {
      sessions.set(sessionId, tenantId);
    },
    tenantOf(runId) {
      return tenants.get(runId);
    },
    get runTenants() {
      return Object.fromEntries(tenants);
    },
  };
}

const EXTERNAL_APPROVAL_REASON = "external or network effects require approval";
const UNSANDBOXED_SHELL_REASON = "shell is denied without a coding sandbox";

function defaultGovernanceRules(config: HostConfig): readonly GovernanceRule[] {
  const sandbox = config.sandbox ?? "none";
  return [
    ...(sandbox === "none" ? [{ tools: ["shell"], outcome: "deny" as const, reason: UNSANDBOXED_SHELL_REASON }] : []),
    { effects: ["external", "network"], outcome: "approval" as const, reason: EXTERNAL_APPROVAL_REASON },
  ];
}

/** Enterprise coding needs a real sandbox config; `e2b` also needs its key ref block. */
export function assertEnterpriseSandbox(config: HostConfig): void {
  const sandbox = config.sandbox ?? "none";
  if (config.profile !== "enterprise") return;
  if (sandbox === "none") {
    throw new HostStartError('profile "enterprise" requires a coding sandbox; set sandbox to "native" or "e2b"');
  }
  if (sandbox === "e2b" && config.e2b === undefined) {
    throw new HostStartError('profile "enterprise" sandbox "e2b" requires e2b.apiKey');
  }
}

/** The enterprise governance policy: host config rules when supplied, otherwise the profile defaults. */
export function enterpriseGovernanceConfig(config: HostConfig): GovernanceConfig {
  const host = config.governance ?? {};
  return {
    ...host,
    default: host.default ?? "allow",
    rules: host.rules ?? defaultGovernanceRules(config),
    audit: host.audit ?? { store: "memory" },
  };
}

/** The opt-in package set every reference agent gets under `profile: "enterprise"`. */
export function profilePackages(config: HostConfig): readonly PackageInstance[] {
  if (config.profile !== "enterprise") return [];
  return [
    governance(enterpriseGovernanceConfig(config)),
    observability({ serviceName: "prism-agent" }),
    guardrailPacks({
      packs: [{ id: "output-secrets", options: { stages: ["output", "tool_result"], action: "redact" } }, "injection-markers"],
    }),
    ...(config.mcp === undefined ? [] : [mcp(config.mcp)]),
    ...(config.router === undefined ? [] : [modelRouter(config.router)]),
  ];
}

/** Compose host hooks with enterprise telemetry observation; default profile and no telemetry stay unchanged. */
export function profileHooks(config: HostConfig, deps: HostDeps): ((hooks: HookRegistrar) => void) | undefined {
  const telemetry = config.profile === "enterprise" ? deps.telemetry : undefined;
  if (telemetry === undefined) return deps.hooks;
  if (deps.hooks === undefined) return telemetry.hooks;
  return (hooks) => {
    deps.hooks?.(hooks);
    telemetry.hooks(hooks);
  };
}
