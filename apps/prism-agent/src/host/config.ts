import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  type AgentConfig,
  type HookRegistrar,
  type HostPort,
  type HostUi,
  type JsonSchema,
  type ModelRef,
  type OwnershipScope,
  type PackageInstance,
  type RunLimits,
  type SessionLimits,
  validateJsonSchema,
} from "@arnilo/prism";
import type { CodingSandboxKind, ToolsCodingE2BConfig } from "@arnilo/prism-tools/coding";
import type { ToolsWebBackend, ToolsWebCacheConfig, ToolsWebDomainsConfig, ToolsWebFetchConfig } from "@arnilo/prism-tools/web";
import { hostConfigSchema } from "./config-schema.js";

/** Modes the approval package owns. Passed through; the package validates. */
export type HostApprovalMode = "deny" | "ask" | "edits" | "auto";

/** The tools-web package's own backends; the host schema reads its enum from the package config schema. */
export type HostWebBackend = ToolsWebBackend;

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
    /** Host-enforced hostname permission for search results and every fetch path. */
    readonly domains?: ToolsWebDomainsConfig;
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
  /** The external worker's driver binary (a Phase 15 reference adapter). `args` are argv, never a shell string. */
  readonly external?: {
    readonly binary: string;
    readonly args?: readonly string[];
    /** Default `external`. */
    readonly profile?: string;
    /** Default `<dirname(storePath)>/profiles`. */
    readonly profilesRoot?: string;
  };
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
  /** Set by the scheduler host: scheduler targets must share the scheduler's ownership scope. */
  readonly ownership?: OwnershipScope;
  /** Host hook registrar, for scenarios and tests that probe a gate. */
  readonly hooks?: (hooks: HookRegistrar) => void;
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

type SchemaError = ReturnType<typeof validateJsonSchema>["errors"][number];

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
function describe(error: SchemaError): string {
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

/** Relative paths in the config resolve against the config file's directory, not the process cwd. */
function pathFrom(base: string, path: string): string {
  return isAbsolute(path) || path === ":memory:" ? path : resolve(base, path);
}

/** A bare binary name stays a `PATH` lookup; a relative path resolves like any other path field. */
function binaryFrom(base: string, binary: string): string {
  return binary.includes("/") || binary.includes("\\") ? pathFrom(base, binary) : binary;
}

/**
 * Load `prism-agent.json`, validated by `hostConfigSchema` through the kernel's `validateJsonSchema`. Relative
 * `storePath`, `workspace`, `external.profilesRoot`, and path-like binaries resolve against the config file's
 * directory. Does not reject a literal secret — the package does.
 */
export function loadHostConfig(path: string): HostConfig {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const result = validateJsonSchema(hostConfigSchema, parsed);
  if (!result.ok) throw new Error(`prism-agent config ${result.errors.map(describe).join("; ")}`);
  const { $schema: _editorHint, ...config } = result.value as unknown as HostConfig & { $schema?: string };
  if (config.ontologyModel !== undefined && config.ontology !== true)
    throw new Error("prism-agent config ontologyModel needs ontology: true");
  if (config.sandbox === "docker")
    throw new Error(
      'prism-agent config sandbox "docker" needs a host-built runner and digest-pinned image, which the reference host does not wire; use native or e2b',
    );
  const base = dirname(resolve(path));
  const { web, external } = config;
  return {
    ...config,
    storePath: pathFrom(base, config.storePath),
    workspace: pathFrom(base, config.workspace),
    web: web.obscuraBinary === undefined ? web : { ...web, obscuraBinary: binaryFrom(base, web.obscuraBinary) },
    ...(external === undefined
      ? {}
      : {
          external: {
            ...external,
            binary: binaryFrom(base, external.binary),
            ...(external.profilesRoot === undefined ? {} : { profilesRoot: pathFrom(base, external.profilesRoot) }),
          },
        }),
  };
}
