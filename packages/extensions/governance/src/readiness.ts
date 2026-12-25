import { isAbsolute, relative } from "node:path";
import {
  type Agent,
  type AgentConfig,
  type SecretRedactor,
  type SessionStore,
  type ToolDefinition,
  type ToolRegistry,
} from "@arnilo/prism";
import { describeStorage } from "./storage-describe.js";
import { type AgentIdentity, assertIdentityActive, assertIdentityMatchesOwnership } from "./identity/index.js";

export type HostCompositionProfile = "personal" | "local-personal" | "business" | "business-worker" | "multi-tenant-worker";

export class HostCompositionError extends Error {
  constructor(
    message: string,
    readonly code = "ERR_PRISM_HOST_COMPOSITION",
  ) {
    super(message);
    this.name = "HostCompositionError";
  }
}

export interface HostCompositionGovernance {
  readonly modelRouter?: unknown;
  readonly budgetPolicy?: unknown;
  readonly rateLimitPolicy?: unknown;
  readonly supported?: boolean;
  readonly [key: string]: unknown;
}

/** What `describeStorage` can read off a store instance. All optional: an opaque store reports none. */
export interface StorageDurabilitySignal {
  readonly kind?: string;
  readonly durable?: boolean;
  readonly durability?: string;
  readonly multiProcess?: boolean;
}

export interface HostCompositionOptions {
  readonly profile?: HostCompositionProfile;
  /** Verified identity for this opt-in governance check; never read by the kernel. */
  readonly identity?: AgentIdentity;
  readonly agent?: Agent | AgentConfig | Partial<AgentConfig>;
  readonly store?: SessionStore | StorageDurabilitySignal | object;
  /**
   * Durability signal for a separately configured checkpoint store. Consumes the store-side shape only, so
   * any `checkpoints` service implementation qualifies without naming the contract (plan 168 Task 4).
   */
  readonly checkpoints?: StorageDurabilitySignal | object;
  readonly workspaceRoot?: string;
  readonly sandboxRoots?: readonly string[];
  readonly credentialRefs?: readonly string[];
  readonly connectedApps?: {
    readonly appIds: readonly string[];
    readonly serverIds: readonly string[];
  };
  readonly governance?: HostCompositionGovernance;
  readonly redactor?: SecretRedactor;
  /** Explicit opt-in for live network checks; inert by default. */
  readonly liveChecks?: boolean;
}

export interface HostCompositionToolReport {
  readonly name: string;
  readonly description?: string;
  readonly hasParameters: boolean;
}

export interface HostCompositionReport {
  readonly profile: "personal" | "business";
  readonly effectiveTools: readonly HostCompositionToolReport[];
  readonly credentialReferences: readonly string[];
  readonly connectedApps?: {
    readonly appIds: readonly string[];
    readonly serverIds: readonly string[];
  };
  readonly ownership: {
    readonly tenantId?: string;
    readonly accountId?: string;
    readonly userId?: string;
  };
  readonly storage: {
    readonly kind: string;
    readonly durable: boolean;
  };
  readonly sandbox: {
    readonly workspaceRoot?: string;
    readonly roots: readonly string[];
    readonly isolated: boolean;
  };
  readonly governance: {
    readonly permission: boolean;
    readonly trust: boolean;
    readonly redactor: boolean;
    readonly validator: boolean;
    readonly modelRouting: boolean;
  };
  readonly readiness: {
    readonly ok: boolean;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
  };
}

function resolveAgentConfig(input: Agent | AgentConfig | Partial<AgentConfig> | undefined): AgentConfig | Partial<AgentConfig> | undefined {
  if (!input) return undefined;
  if ("config" in input && typeof input.config === "object" && input.config !== null) {
    return (input as Agent).config;
  }
  return input as AgentConfig | Partial<AgentConfig>;
}

function normalizeProfile(profile?: HostCompositionProfile): "personal" | "business" {
  if (!profile) return "personal";
  if (profile === "business" || profile === "business-worker" || profile === "multi-tenant-worker") {
    return "business";
  }
  return "personal";
}

function extractTools(toolsConfig: unknown): readonly ToolDefinition[] {
  if (!toolsConfig) return [];
  if (Array.isArray(toolsConfig)) return toolsConfig as readonly ToolDefinition[];
  if (typeof (toolsConfig as ToolRegistry).list === "function") {
    return (toolsConfig as ToolRegistry).list();
  }
  return (toolsConfig as { readonly add?: readonly ToolDefinition[] }).add ?? [];
}

function sanitizeCredentialRefs(refs: readonly string[] = [], redactor?: SecretRedactor): readonly string[] {
  const sanitized: string[] = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "string") continue;
    const trimmed = ref.trim();
    if (!trimmed) continue;
    // Credential references must be identifier names (env vars or vault keys), never raw secrets.
    if (/^(?:sk-|ghp_|ey|Bearer\s+)/i.test(trimmed)) {
      sanitized.push("[REDACTED_SECRET_VALUE]");
      continue;
    }
    if (redactor && typeof redactor.redact === "function") {
      sanitized.push(redactor.redact(trimmed));
    } else {
      sanitized.push(trimmed);
    }
  }
  return Object.freeze(sanitized);
}

const MAX_CONNECTED_APP_IDENTIFIER_BYTES = 128;

function copyConnectedApps(value: unknown): HostCompositionReport["connectedApps"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new HostCompositionError("Connected apps must provide identifier arrays");
  return Object.freeze({
    appIds: copyConnectedAppIdentifiers((value as { appIds?: unknown }).appIds, "appIds"),
    serverIds: copyConnectedAppIdentifiers((value as { serverIds?: unknown }).serverIds, "serverIds"),
  });
}

function copyConnectedAppIdentifiers(value: unknown, name: "appIds" | "serverIds"): readonly string[] {
  if (!Array.isArray(value)) throw new HostCompositionError(`Connected app ${name} must be an array of identifiers`);
  return Object.freeze(
    value.map((identifier) => {
      if (
        typeof identifier !== "string" ||
        !identifier.trim() ||
        Buffer.byteLength(identifier, "utf8") > MAX_CONNECTED_APP_IDENTIFIER_BYTES
      ) {
        throw new HostCompositionError(`Connected app ${name} must contain 1..${MAX_CONNECTED_APP_IDENTIFIER_BYTES} byte identifiers`);
      }
      return identifier;
    }),
  );
}

function isContainedPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Inspects a host composition in an inert, bounded, and secret-redacting manner.
 * Performs zero network calls by default.
 */
export function inspectHostComposition(options: HostCompositionOptions): HostCompositionReport {
  const normalizedProfile = normalizeProfile(options.profile);
  const config = resolveAgentConfig(options.agent);
  const redactor = options.redactor ?? config?.redactor;

  // 1. Effective tools
  const rawTools = extractTools(config?.tools);
  const effectiveTools: HostCompositionToolReport[] = rawTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    hasParameters: Boolean(tool.parameters && Object.keys(tool.parameters).length > 0),
  }));

  // 2. Credential references (identifier references only, raw values redacted)
  const credRefs = sanitizeCredentialRefs(options.credentialRefs, redactor);
  const connectedApps = copyConnectedApps(options.connectedApps);

  // 3. Ownership
  const rawOwnership = config?.ownership;
  const ownership = {
    tenantId: typeof rawOwnership?.tenantId === "string" ? rawOwnership.tenantId.trim() : undefined,
    accountId: typeof rawOwnership?.accountId === "string" ? rawOwnership.accountId.trim() : undefined,
    userId: typeof rawOwnership?.userId === "string" ? rawOwnership.userId.trim() : undefined,
  };

  // 4. Storage durability
  const storage = describeStorage(options.store, options.checkpoints);

  // 5. Sandbox capabilities
  const workspaceRoot = options.workspaceRoot;
  const sandboxRoots = options.sandboxRoots ?? [];
  let isolated = true;
  if (workspaceRoot && sandboxRoots.length > 0) {
    for (const root of sandboxRoots) {
      if (!isContainedPath(workspaceRoot, root)) {
        isolated = false;
        break;
      }
    }
  }

  // 6. Governance coverage
  // The kernel's built-in argument check (plan 226) counts until `tools.validation` is `"off"`.
  const builtinValidation = config !== undefined && (config as { tools?: { validation?: unknown } }).tools?.validation !== "off";
  const hasValidator = Boolean(
    builtinValidation || (config && "validator" in config && typeof (config as { validator?: unknown }).validator === "function"),
  );
  // Roadmap §2.4: the tool gate is a `tool.call` registration, declared through `hooks`.
  const hasToolGate = typeof config?.hooks === "function";
  const governance = {
    permission: hasToolGate,
    trust: Boolean(config?.trust && typeof config.trust.check === "function"),
    redactor: Boolean(redactor && typeof redactor.redact === "function"),
    validator: hasValidator,
    modelRouting: Boolean(options.governance?.modelRouter || (config as Record<string, unknown> | undefined)?.modelRouter),
  };

  // 7. Readiness analysis
  const errors: string[] = [];
  const warnings: string[] = [];

  // An observing governance package evaluates every call and refuses none.
  const packages = (config?.packages ?? []) as readonly {
    readonly definition?: { readonly name?: string };
    readonly config?: { readonly mode?: unknown };
  }[];
  if (packages.some((entry) => entry.definition?.name === "@arnilo/prism-extensions/governance" && entry.config?.mode === "observe")) {
    warnings.push('Governance runs in mode "observe": policy decisions are recorded, not enforced');
  }

  // Required redactor check
  if (!governance.redactor) {
    errors.push("Missing required secret redactor");
  }

  // Required provider or model configuration
  const hasModel = Boolean(config?.model);
  if (!hasModel) {
    errors.push("Missing required provider or model configuration");
  }

  // Ownership presence
  const hasAnyOwner = Boolean(ownership.tenantId || ownership.userId || ownership.accountId);
  if (!hasAnyOwner) {
    errors.push("Ownership scope is required");
  }

  // Profile-specific readiness
  if (normalizedProfile === "personal") {
    if (!ownership.userId) {
      errors.push("Personal composition requires userId in ownership");
    }
    if (!isolated) {
      errors.push("Sandbox roots must be contained within workspaceRoot");
    }
  } else {
    // business composition
    if (!ownership.tenantId) {
      errors.push("Business worker requires non-empty tenantId in ownership");
    }

    // Verified identity verification. `AgentConfig` carries no `identity` field (the identity is
    // projected onto `principal`, and `createAgent` rejects the key), so the host hands it in here.
    const identity = options.identity;
    if (connectedApps !== undefined && identity?.verified !== true) {
      errors.push("Business connected apps require a verified identity");
    }
    if (identity) {
      if (!identity.principal?.id || !identity.tenantId) {
        errors.push("Business worker identity cannot be empty or fabricated");
      } else {
        try {
          assertIdentityActive(identity);
          if (rawOwnership) {
            assertIdentityMatchesOwnership(identity, rawOwnership);
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }

    // Storage durability verification (memory-only persistence is NOT permitted in business readiness)
    if (!storage.durable) {
      errors.push("Business composition requires durable storage; in-memory storage is not permitted in production readiness");
    }

    // Sandbox isolation verification
    if (!isolated || (sandboxRoots.length > 0 && !workspaceRoot)) {
      errors.push("Mixed sandbox workspace detected; business worker requires strict workspace containment");
    }

    // Governance coverage
    if (options.governance?.supported === false) {
      errors.push("Unsupported governance configuration");
    }
    if (!governance.permission) {
      errors.push("Business composition requires a tool gate (a `tool.call` hook)");
    }
    if (!governance.trust) {
      errors.push("Business composition requires a trust policy");
    }
  }

  return {
    profile: normalizedProfile,
    effectiveTools: Object.freeze(effectiveTools),
    credentialReferences: credRefs,
    ...(connectedApps === undefined ? {} : { connectedApps }),
    ownership: Object.freeze(ownership),
    storage: Object.freeze(storage),
    sandbox: Object.freeze({
      ...(workspaceRoot ? { workspaceRoot } : {}),
      roots: Object.freeze([...sandboxRoots]),
      isolated,
    }),
    governance: Object.freeze(governance),
    readiness: Object.freeze({
      ok: errors.length === 0,
      errors: Object.freeze(errors),
      warnings: Object.freeze(warnings),
    }),
  };
}

/**
 * Asserts that a host composition meets all readiness requirements for its profile.
 * Throws HostCompositionError on failure.
 */
export function assertHostCompositionReadiness(options: HostCompositionOptions): HostCompositionReport {
  const report = inspectHostComposition(options);
  if (!report.readiness.ok) {
    throw new HostCompositionError(report.readiness.errors.join("; "));
  }
  return report;
}
