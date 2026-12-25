import { dirname, isAbsolute, resolve } from "node:path";
import type {
  AgentConfig,
  HookRegistrar,
  HostPort,
  HostUi,
  JsonSchema,
  ModelRef,
  OwnershipScope,
  PackageInput,
  PackageInstance,
  Principal,
  RunLimits,
  SessionLimits,
} from "@arnilo/prism";
import { createTrustStore, loadManifest, type ManifestTrustRequest, readPackagePolicy } from "@arnilo/prism/manifest";
import type { EgressPolicyConfig } from "@arnilo/prism/net";
import type { GovernanceConfig } from "@arnilo/prism-extensions/governance";
import type { McpPackageConfig } from "@arnilo/prism-extensions/mcp";
import type { ModelRouterConfig } from "@arnilo/prism-extensions/model-router";
import type { DevtoolsOptions } from "@arnilo/prism-hosts/devtools";
import { HostConfigError, type HostConfigIssue, loadHostConfig as loadKitHostConfig } from "@arnilo/prism-hosts/kit";
import type { CodingSandboxKind, ToolsCodingE2BConfig } from "@arnilo/prism-tools/coding";
import type { ToolsWebBackend, ToolsWebCacheConfig, ToolsWebFetchConfig } from "@arnilo/prism-tools/web";
import { hostConfigDefinition, hostConfigSchema } from "./config-schema.js";
import type { HostTelemetry } from "./profile.js";
import { HostStartError } from "./start.js";

/** Modes the approval package owns. Passed through; the package validates. */
export type HostApprovalMode = "deny" | "ask" | "edits" | "auto";

/** The tools-web package's own backends; the host schema reads its enum from the package config schema. */
export type HostWebBackend = ToolsWebBackend;

/** The agent routes `prism-agent serve` exposes. */
export type ServeAgentName = "orchestrator" | "coding" | "research";

/** Reference host profile. `default` wires nothing new; `enterprise` is opt-in. */
export type HostProfile = "default" | "enterprise";

/** Optional `@arnilo/prism-hosts/devtools` inspector under `prism-agent serve`. */
export interface HostDevtoolsConfig extends DevtoolsOptions {
  /** The served agent to inspect. Default `coding`. */
  readonly agent?: ServeAgentName;
}

export interface HostServeKey {
  /** An `env:NAME` or `keyring:name` ref; a literal token is refused. */
  readonly key: string;
  readonly tenantId: string;
  readonly userId: string;
  /** Agent routes this key may use. Omitted: all three. */
  readonly agents?: readonly ServeAgentName[];
}

export interface HostServeConfig {
  /** Bind address. Default `127.0.0.1`. */
  readonly hostname?: string;
  /** Default 8787; `--port` overrides it. */
  readonly port?: number;
  readonly keys: readonly HostServeKey[];
}

/**
 * Refs, paths, and modes only. Package options stay in each factory call.
 * A literal secret is passed through so the package's ref-only check rejects it.
 */
export interface HostConfig {
  readonly models: {
    readonly orchestrator: ModelRef;
    readonly coding: ModelRef;
    readonly research: ModelRef;
  };
  readonly storePath: string;
  readonly workspace: string;
  readonly approval: HostApprovalMode;
  /** Opt-in reference profile. Default `default`; `enterprise` adds governance, observability and guardrails to every agent. */
  readonly profile?: HostProfile;
  /** Enterprise inline policy (real governance config shape) and audit settings; host config only. */
  readonly governance?: GovernanceConfig;
  /** Optional enterprise MCP package config; off unless present. */
  readonly mcp?: McpPackageConfig;
  /** Optional enterprise model-router package config; off unless present. */
  readonly router?: ModelRouterConfig;
  /** Optional enterprise devtools inspector started by `serve`; off unless present. */
  readonly devtools?: HostDevtoolsConfig;
  /**
   * The coding worker's shell and file backend (`@arnilo/prism-tools/coding` `sandbox`). Default `"none"` (the host).
   * `"docker"` is refused at start: it needs a host-built runner and digest-pinned image, which this host does not wire.
   */
  readonly sandbox?: CodingSandboxKind;
  /** For `sandbox: "e2b"`: the API key ref (`env:` / `keyring:`) and an optional template id. */
  readonly e2b?: ToolsCodingE2BConfig;
  /**
   * `approval: "auto"` with `sandbox: "none"` runs every tool on the host without a prompt; the coding worker refuses
   * to start unless this is `true`.
   */
  readonly allowUnsandboxedAuto?: boolean;
  readonly web: {
    readonly backend: HostWebBackend;
    readonly apiKey?: string;
    readonly obscuraBinary?: string;
    /** Exact origin of the SearXNG instance; required when `backend` is `"searxng"`. */
    readonly searxngOrigin?: string;
    /** Second backend for `web_fetch` when `backend` is a keyed search backend. */
    readonly fetch?: Pick<ToolsWebFetchConfig, "backend" | "apiKey">;
    /** Host egress policy: which hosts and addresses search results, every fetch and the browser may reach, and through which proxy. */
    readonly egress?: EgressPolicyConfig;
    /** Opt-in per-session page cache. */
    readonly cache?: ToolsWebCacheConfig;
  };
  readonly embeddings?: { readonly model: ModelRef };
  /** Opt-in memory for the research and coding workers. `coding` adds standing decisions and path rules. */
  readonly memory?: "conversational" | "coding";
  /**
   * The workers' compaction system; one runs per agent (plan 218.3 Task 2). `"session-memory"` (default since plan 240
   * Task 6): session memory's STM records every session and is the only compaction, on its two triggers, and `memory` adds
   * long-term memory (rehearsal off). `"llm"`: LLM compaction with tool-result folding; session memory loads
   * only with `memory`, and then only records and recalls.
   */
  readonly compaction?: "llm" | "session-memory";
  /**
   * Opt-in wiki: adds `@arnilo/prism-knowledge/wiki`, whose store lives under `<workspace>/.prism/wiki`. A background pass
   * consolidates evidence (its own ingested sources, and long-term memory's notes read-only when `memory` is on) into cited
   * concepts that `wiki.search` returns. Default off. The pass is extra model calls, on `ontologyModel` when set and on
   * the agent's own model otherwise.
   */
  readonly ontology?: boolean;
  /** The concept pass's model. A ref, never a key. */
  readonly ontologyModel?: ModelRef;
  /** Passed to tools-research and to `limits.maxContinuations`. Default 1. */
  readonly maxRepairs?: number;
  /**
   * Fixed argv for the build workflow's test gate. Never a shell string, never model output.
   * Exit 0 passes; anything else routes back to the coding worker.
   */
  readonly gate?: {
    readonly command: readonly string[];
    /** Kill the gate (its whole process group) after this many ms. Default 600 000; bounds 1 000–3 600 000. */
    readonly timeoutMs?: number;
  };
  /** Scheduled firings. Targets are the fixed research and build agents; cron and prompt are config, never model output. */
  readonly schedule?: {
    /** IANA zone for both crons. Default `UTC`. */
    readonly tz?: string;
    /** Policy for firings missed while no scheduler ran. Default `skip`. */
    readonly missed?: "skip" | "run-once";
    readonly brief?: { readonly cron: string; readonly prompt: string };
    readonly build?: { readonly cron: string };
  };
  /**
   * Opt-in run recovery. On: every worker records runs in a SQLite run ledger on `storePath`, and
   * `prism-agent recover` continues the runs a dead process left `running` (`@arnilo/prism-hosts/headless`).
   */
  readonly recovery?: {
    /** Only runs started at least this long ago are continued. Default 60 000. */
    readonly olderThanMs?: number;
  };
  /**
   * Session limits for every worker (`AgentConfig.sessionLimits`): a cost, token, run, or deadline budget across all
   * runs of one session that survives a restart. Unset: no session budget, only each run's own limits. The kernel
   * validates the values.
   */
  readonly sessionLimits?: SessionLimits;
  /**
   * Trust for the workspace's `.prism/hooks.json`, which defines hooks only. `allowCommands` pins each command
   * (`command` → `hookCommandHash(handler, { cwd: workspace })`, covering workspace script bytes); `env` maps names to
   * `env:` / `keyring:` refs for command handlers. No `"all"` here: that stays a factory option in host code.
   */
  readonly hooks?: {
    readonly allowCommands?: Readonly<Record<string, string>>;
    readonly env?: Readonly<Record<string, string>>;
  };
  /**
   * Project manifest trust (`<workspace>/.prism/packages.json`). `"ask"` (default) asks the host UI and
   * remembers a `true` answer in the user trust store; `"skip"` skips the project scope; `"trust"` loads it
   * without asking. Host config only: a config inside the workspace is refused, so a workspace cannot grant it.
   */
  readonly manifest?: {
    readonly project?: "ask" | "skip" | "trust";
  };
  /** The external worker's driver binary (a Phase 15 reference adapter). `args` are argv, never a shell string. */
  readonly external?: {
    readonly binary: string;
    readonly args?: readonly string[];
    /** Default `external`. */
    readonly profile?: string;
    /** Default `<dirname(storePath)>/profiles`. */
    readonly profilesRoot?: string;
  };
  /** `prism-agent serve`: AG-UI routes with keys mapped to per-request ownership scope and principal. */
  readonly serve?: HostServeConfig;
}

export interface HostDeps {
  readonly host?: HostPort;
  /** A bare UI: the factories wrap it as `host: { ui }`. A routed UI from `buildHostUi` goes here. */
  readonly ui?: HostUi;
  readonly packages?: readonly PackageInstance[];
  /**
   * Agent-wide run ceilings for the coding worker. Unset keeps the kernel defaults. A run-scoped limit can only
   * narrow these, so a harness that needs a longer loop (the cache-parity runner) raises them here.
   */
  readonly limits?: RunLimits;
  /** Set by the scheduler host: scheduler targets must share the scheduler's ownership scope. `null` leaves ownership unset for per-request scopes (`serve`). */
  readonly ownership?: OwnershipScope | null;
  /** Host principal. `null` leaves it unset so per-request runs carry the matched key's principal (`serve`). */
  readonly principal?: Principal | null;
  /** Host hook registrar, for scenarios and tests that probe a gate. */
  readonly hooks?: (hooks: HookRegistrar) => void;
  /** Host telemetry setup; enterprise agents observe events into it. */
  readonly telemetry?: HostTelemetry;
}

export const DEFAULT_OWNERSHIP: OwnershipScope = Object.freeze({ tenantId: "prism-agent", userId: "prism-agent" });
export const DEFAULT_PRINCIPAL: Principal = Object.freeze({ kind: "user", id: "prism-agent" });

/** Factory ownership default for the CLI commands; `null` is serve's per-request mode and stays unset. */
export function hostOwnership(deps: HostDeps): OwnershipScope | undefined {
  return deps.ownership === null ? undefined : (deps.ownership ?? DEFAULT_OWNERSHIP);
}

/** Coding's principal default for the CLI commands; `null` leaves the run's principal to the host. */
export function hostPrincipal(deps: HostDeps): Principal | undefined {
  return deps.principal === null ? undefined : (deps.principal ?? DEFAULT_PRINCIPAL);
}

/** `sessionLimits` for `createAgent`, only when the host set it. */
export function sessionLimitsConfig(config: HostConfig): Pick<AgentConfig, "sessionLimits"> {
  return config.sessionLimits === undefined ? {} : { sessionLimits: config.sessionLimits };
}

/** `deps.host` wins; otherwise a bare `deps.ui` becomes one. */
export function hostPortOf(deps: HostDeps): HostPort | undefined {
  if (deps.host !== undefined) return deps.host;
  return deps.ui === undefined ? undefined : { ui: deps.ui };
}

const MANIFEST_PROJECT_DEFAULT = "ask" as const;

function packageName(input: PackageInput): string {
  return typeof input === "function" ? input.name : input.definition.name;
}

/** The confirm detail a person reviews before project code loads: names, versions, keys, slots, never values. */
function describeManifestTrust(request: ManifestTrustRequest): string {
  const lines = [request.path];
  for (const pkg of request.packages) {
    const parts = [
      pkg.kind,
      `${pkg.name}@${pkg.version}`,
      ...(pkg.enabled === false ? ["disabled"] : []),
      ...(pkg.optional === true ? ["optional"] : []),
      ...(pkg.capabilities.length > 0 ? [`capabilities: ${pkg.capabilities.join(", ")}`] : []),
      ...(pkg.configKeys.length > 0 ? [`config keys: ${pkg.configKeys.join(", ")}`] : []),
    ];
    lines.push(`- ${parts.join("; ")}`);
  }
  const slots = Object.entries(request.slots);
  if (slots.length > 0) lines.push(`slots: ${slots.map(([slot, owner]) => `${slot}=${owner}`).join(", ")}`);
  return lines.join("\n");
}

/** The trust callback for the project scope, or `undefined` when the project is skipped without a question. */
function manifestTrust(config: HostConfig, deps: HostDeps): ((request: ManifestTrustRequest) => boolean | Promise<boolean>) | undefined {
  const project = config.manifest?.project ?? MANIFEST_PROJECT_DEFAULT;
  if (project === "trust") return () => true;
  if (project === "skip") return undefined;
  const ui = hostPortOf(deps)?.ui;
  if (ui === undefined) return undefined;
  return createTrustStore().trustProject(async (request) => {
    const response = await ui.request({
      kind: "confirm",
      title: `Trust the project manifest at ${request.path}?`,
      detail: describeManifestTrust(request),
    });
    return response.status === "answered" && response.value === true;
  });
}

/**
 * Loads the user and project manifests once for an agent start. A manifest entry naming a package the
 * reference host already lists in code is refused: the coded package owns that name. The user's package policy
 * applies to every entry; a skipped project is not read at all, so nothing in it can stop the start.
 */
export async function loadHostManifest(
  config: HostConfig,
  deps: HostDeps,
  coded: readonly PackageInput[],
): Promise<readonly PackageInput[]> {
  const trustProject = manifestTrust(config, deps);
  const packages = await loadManifest({
    root: config.workspace,
    policy: await readPackagePolicy(),
    ...(trustProject === undefined ? { scopes: ["user"] } : { trustProject }),
  });
  if (packages.length === 0) return packages;
  const codedNames = new Set([...coded, ...(deps.packages ?? [])].map(packageName));
  for (const input of packages) {
    const name = packageName(input);
    if (codedNames.has(name)) {
      throw new HostStartError(`Package ${name} is listed in both the reference host's code and the manifest; remove one.`);
    }
  }
  return packages;
}

/** The schema node a JSON pointer names, following `properties`, `additionalProperties`, and `items`. */
function schemaAt(pointer: string): JsonSchema | undefined {
  let node: JsonSchema | undefined = hostConfigSchema;
  for (const segment of pointerSegments(pointer)) {
    if (node === undefined) return undefined;
    const child: JsonSchema | undefined = node.properties?.[segment];
    if (child !== undefined) node = child;
    else if (node.items !== undefined) node = node.items;
    else node = typeof node.additionalProperties === "object" ? node.additionalProperties : undefined;
  }
  return node;
}

function pointerSegments(pointer: string): string[] {
  return pointer === "/" || pointer === ""
    ? []
    : pointer
        .slice(1)
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function listOf(values: readonly unknown[]): string {
  const names = values.map(String);
  if (names.length <= 2) return names.join(" or ");
  return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

const TYPE_NOUN: Readonly<Record<string, string>> = {
  object: "an object",
  array: "an array",
  string: "a string",
  integer: "an integer",
  number: "a number",
  boolean: "a boolean",
  null: "null",
};

/** One schema error in the host's text form: `<field> <reason>`, never the offending value. */
function describe(error: HostConfigIssue): string {
  const segments = pointerSegments(error.path);
  const label = segments.join(".");
  const field = label === "" ? "" : `${label} `;
  const node = schemaAt(error.path);
  switch (error.rule) {
    case "unknown_key":
      return `${field}has unknown key ${error.message.replace(/^unknown key "(.*)"$/, "$1")}`;
    case "required": {
      const parent = segments.slice(0, -1).join(".");
      return `${parent === "" ? "" : `${parent} `}needs ${segments.at(-1)}`;
    }
    case "enum":
      return `${field}must be ${listOf(node?.enum ?? [])}`;
    case "type":
    case "shape":
    case "length":
      if (node?.title !== undefined) return `${field}must be ${node.title}`;
      if (error.rule === "type" && node?.type !== undefined) return `${field}must be ${TYPE_NOUN[node.type]}`;
      return `${field}${error.message}`;
    default:
      return `${field}${error.message}`;
  }
}

/** A bare binary name stays a `PATH` lookup; a relative path resolves against the config file's directory. */
function binaryFrom(base: string, binary: string): string {
  if (!binary.includes("/") && !binary.includes("\\")) return binary;
  return isAbsolute(binary) ? binary : resolve(base, binary);
}

/**
 * Load `prism-agent.json` through `@arnilo/prism-hosts/kit` (`loadHostConfig` + `hostConfigDefinition`). Relative
 * `storePath`, `workspace`, `external.profilesRoot`, and path-like binaries resolve against the config file's
 * directory; `":memory:"` and bare binary names stay unchanged. Does not reject a literal secret — the package does.
 */
export async function loadHostConfig(path: string): Promise<HostConfig> {
  let loaded: Awaited<ReturnType<typeof loadKitHostConfig<HostConfig>>>;
  try {
    loaded = await loadKitHostConfig(hostConfigDefinition, path);
  } catch (error) {
    if (error instanceof HostConfigError) {
      if (error.issues.length > 0 && error.issues.every((issue) => issue.rule !== "parse" && issue.rule !== "io")) {
        throw new HostStartError(`prism-agent config ${error.issues.map(describe).join("; ")}`, { cause: error });
      }
      throw new HostStartError(error.message, { cause: error });
    }
    throw error;
  }
  const config = loaded.config;
  if (config.ontologyModel !== undefined && config.ontology !== true)
    throw new HostStartError("prism-agent config ontologyModel needs ontology: true");
  if (config.serve !== undefined) {
    for (const [index, entry] of config.serve.keys.entries()) {
      if (!/^(?:env:[A-Za-z_][A-Za-z0-9_]*|keyring:.+)$/.test(entry.key)) {
        throw new HostStartError(
          `prism-agent config serve.keys.${index}.key must be an env: or keyring: reference; a literal key is refused`,
        );
      }
    }
  }
  if (config.sandbox === "docker")
    throw new HostStartError(
      'prism-agent config sandbox "docker" needs a host-built runner and digest-pinned image, which the reference host does not wire; use native or e2b',
    );
  const base = dirname(loaded.file);
  const storePath = config.storePath === resolve(base, ":memory:") ? ":memory:" : config.storePath;
  const { web, external } = config;
  return {
    ...config,
    profile: config.profile ?? "default",
    storePath,
    web: web.obscuraBinary === undefined ? web : { ...web, obscuraBinary: binaryFrom(base, web.obscuraBinary) },
    ...(external === undefined
      ? {}
      : {
          external: {
            ...external,
            binary: binaryFrom(base, external.binary),
          },
        }),
  };
}
