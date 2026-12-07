import type { Principal } from "../contracts-core/principal.js";
import type {
  AgentConfig,
  ResolvedAgentCeilings,
  AgentEvent,
  CredentialContext,
  JsonObject,
  JsonValue,
  ModelConfig,
  ModelProvider,
  ModelRef,
  ModelSpec,
  ProviderEvent,
  ProviderRequest,
  Secret,
  Skill,
  ToolDefinition,
  Usage,
} from "../contracts.js";
import { assertDecisionRequest, type DecisionRequest, DecisionsError, modelSupportsDecisions } from "../contracts-core/decisions.js";
import { EmbeddingsError, modelSupportsEmbeddings } from "../contracts-core/embeddings.js";
import { HookError, type HookBus, type HookRegistrar } from "../hooks/index.js";
import { PACKAGE_CALL_SEAM, type PackageCallSeam, packageCallSeamOf } from "../package-call-seam.js";
import { RunLimitError } from "../run-limits.js";
import { requestHostUi } from "../host/response.js";
import type {
  HostPort,
  HostUiRequest,
  HostUiRequestKind,
  HostUiResponse,
  HostUiSecretRequest,
  HostUiTerminalRequest,
  Logger,
} from "../host/types.js";
import { BUILTIN_PROVIDER_ID, createBuiltinProvider } from "../models/builtin.js";
import { CredentialRefNotWritableError, CredentialStoreUnavailableError } from "../credentials/errors.js";
import { normalizeStopReason } from "../models/events.js";
import { parseModelRef } from "../models/ref.js";
import { mergeRetry, retryLoop } from "../models/retry.js";
import { errorToErrorInfo, redactSecrets, type SecretRedactor } from "../redaction.js";
import { createAgentState, createSessionLog, createSessionState } from "../session/state.js";
import type { SessionContext } from "../session-context.js";
import { estimateTextBytes } from "../models/estimate.js";
import { resolveCeilings } from "../run-limits.js";
import { createSkillRegistry, isSameSkill } from "../skills.js";
import { SLOT_NAMES, type SlotAssignments, type SlotName, type SlotRegistry } from "../slots/index.js";
import { createToolRegistry } from "../tools.js";
import type {
  ModelCallOptions,
  ModelClient,
  PackageAPI,
  PackageCommand,
  PackageCommandInfo,
  PackageDefinition,
  PackageInstance,
  SlotRegistrar,
} from "./api.js";
import { type Capability, requireCapability } from "./capabilities.js";
import { type PackageConfigSource, resolvePackageConfig } from "./config.js";
import { type NormalizedPackage, normalizePackageInput } from "./define.js";
import { PackageLoadError } from "./errors.js";
import { assertJsonSchemaSupported, compileToolSchema, SECRET_REF, toJsonValue, validateJsonSchema } from "./schema.js";
import { parseRange, parseVersion, satisfies } from "./semver.js";
import { SUPPORTED_API_LEVELS } from "../version.js";

export interface LoadPackagesOptions {
  readonly inputs: readonly import("./api.js").PackageInput[];
  readonly packageConfig?: Readonly<Record<string, unknown>>;
  /** `AgentConfig.hooks`: an inline, unnamed package with owner `host` that loads last. */
  readonly hostHooks?: (hooks: HookRegistrar) => void;
  readonly slotAssignments?: SlotAssignments;
  readonly bus: HookBus;
  readonly slots: SlotRegistry;
  readonly host?: HostPort;
  readonly redactor?: SecretRedactor;
  /** The kernel version `requires.prism` is checked against. Tests inject one. */
  readonly kernelVersion: string;
  /**
   * The host's own contributions and overrides: collision checks for tools and skills, `disable`, and the
   * provider resolution `models.client` shares with sessions. Never mutated.
   */
  readonly hostConfig?: Partial<Pick<AgentConfig, "model" | "tools" | "skills" | "retry" | "disable">>;
  /** The agent's resolved ceilings (plan 239 Task 4): read-only to packages as `prism.ceilings`. Shipped defaults when absent. */
  readonly ceilings?: Readonly<ResolvedAgentCeilings>;
  /** Values resolved through `credentials.resolve`. Shared with the hook bus so its errors are redacted too. */
  readonly secrets?: string[];
  /** The built-in provider's `fetch`; defaults to the global. */
  readonly fetch?: typeof fetch;
  /** Reads a `skills.addDir` directory. Only called when a package asked for one. */
  readonly readSkillDir?: (path: string) => Promise<readonly Skill[]>;
  /** Agent-scoped fan-out (`agent.subscribe()`): receives each `package.status` after it is recorded and redacted. */
  readonly emitAgentEvent?: (event: AgentEvent) => void;
  /**
   * The agent's effective tool and skill views behind `PackageAPI.tools.list` and `skills.list`/`get`. The agent does
   * not exist while packages load, so `create-agent.ts` passes closures that read it later. Never called during `setup`.
   */
  readonly registry?: {
    readonly tools: () => readonly ToolDefinition[];
    readonly skills: () => readonly Skill[];
    /** `PackageAPI.sessions.open` (plan 232 Task 2): the agent's own session path. */
    readonly openSession?: (options: import("./api.js").PackageSessionOpenOptions) => Promise<import("../contracts.js").Session>;
  };
}

/** Names the kernel generates tools under, so a package cannot shadow them. `search_tools` left
 *  this set in plan 158 Task 7 — `@arnilo/prism-extensions/context-engineering` owns the activation tool, and
 *  Task 8 deleted the kernel's own run-assembly path — so `load_skill` is the only name left. */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["load_skill"]);

export interface PackageToolEntry {
  readonly owner: string;
  readonly tool: ToolDefinition;
  readonly when?: (session: SessionContext) => boolean;
}

export interface PackageCommandEntry extends PackageCommandInfo {
  readonly command: PackageCommand;
}

export interface PackageStatusNote {
  readonly package: string;
  readonly level: "info" | "warn";
  readonly message: string;
  readonly at: string;
}

/** One loaded package, as `inspect()` lists it. Config holds refs for secret fields, never values. */
export interface LoadedPackage {
  readonly name: string;
  readonly version: string;
  /** Whether the instance was marked `optional`. */
  readonly optional: boolean;
  /** `skipped`: an `optional` instance whose `setup` threw. Its contributions were unwound. */
  readonly status: "loaded" | "skipped";
  readonly description?: string;
  readonly capabilities: readonly Capability[];
  readonly config: JsonObject;
  readonly configSources: Readonly<Record<string, PackageConfigSource>>;
  /** `code` for a package the host listed, `manifest:<scope>` for one `loadManifest` built. */
  readonly source: "code" | "manifest:user" | "manifest:project";
}

/** Private: where a kernel-built provider request carries its caller token. Never exported. */
const REQUEST_CALLER = Symbol("prism.request.caller");

/** Who a provider request is for, as the kernel knows it. Both opaque; the principal is host-asserted. */
type RequestCaller = { readonly sessionId?: string; readonly principal?: Principal };

export interface LoadedPackages {
  /** Packages in load order. The inline host package is not listed. */
  readonly packages: readonly LoadedPackage[];
  /** `optional` instances that were skipped, in load order. They hold no contribution. */
  readonly skippedPackages: readonly LoadedPackage[];
  /** Declared capabilities per package name. Owners absent from the map (`host`, `kernel`) are unrestricted. */
  readonly capabilities: ReadonlyMap<string, ReadonlySet<Capability>>;
  statusNotes(): readonly PackageStatusNote[];
  /** Tools packages registered, after `disable`. Read live, so a disposed package's tools are gone. */
  tools(): readonly PackageToolEntry[];
  /**
   * Calls every `tools.source` once and answers the valid, non-conflicting tools they supply now, minus `disable`.
   * A dropped tool or a throwing source adds one `warn` status note; this never throws.
   */
  sourceTools(): readonly PackageToolEntry[];
  /** Whether a package registered a `tools.source`. */
  readonly hasToolSources: boolean;
  /** The package whose source supplied `tool` at the latest `sourceTools()` read. */
  sourceToolOwner(tool: string): string | undefined;
  /** Skills packages registered (and `addDir` read), after `disable`. */
  skills(): readonly Skill[];
  /** The same skills with the package that registered each. */
  skillEntries(): readonly { readonly owner: string; readonly skill: Skill }[];
  /** A provider a package registered for this `provider` id. */
  provider(id: string): ModelProvider | undefined;
  /** Every provider the agent can resolve: the built-in first, then packages' in load order. */
  providers(): readonly { readonly owner: string; readonly provider: ModelProvider }[];
  /** The agent's provider resolution: the model's provider id picks from the registry. Throws `Unknown provider: <id>`. */
  resolveProvider(model: ModelConfig): ModelProvider;
  /**
   * Kernel-internal seam: calls `provider.generate` with a copy of `request` that carries a kernel-issued caller token
   * (a private symbol, kept by spread copies), so a credential resolve that passes that request, or a provider's copy
   * of it, gets its `sessionId` and `principal` in the `CredentialContext`. The token is revoked when the stream
   * settles (ends, throws, or is returned early), so a package that kept it cannot name that caller later. A package
   * cannot reach this seam.
   */
  generateFor(
    provider: ModelProvider,
    request: ProviderRequest,
    caller: { readonly sessionId?: string; readonly principal?: Principal },
  ): AsyncIterable<ProviderEvent>;
  /**
   * Kernel-internal seam (plan 229 Task 4): `spec` filled in from its provider's catalog, read at most once per
   * provider per agent. No entry, or no catalog, answers `spec` as given. Never called during `createAgent`.
   */
  describeModel(spec: ModelSpec): Promise<ModelSpec>;
  /** Kernel-internal seam: records a status note under the `kernel` owner on the `package.status` channel. */
  kernelNote(level: "info" | "warn", message: string): void;
  /** Commands packages registered, after `disable`. */
  commands(): readonly PackageCommandEntry[];
  /** Host tool and skill names `disable` removed. They stay in the host's registry and are filtered from every view. */
  readonly disabled: { readonly tools: ReadonlySet<string>; readonly skills: ReadonlySet<string>; readonly packages: ReadonlySet<string> };
  /** The host port as `owner` sees it: `host-ui` is checked against its capabilities and requests are stamped. */
  hostFor(owner: string, sessionId?: string): HostPort;
  /** Applies the values `credentials.resolve` returned on top of `redactor`. Identity when none was resolved. */
  redactor(base: SecretRedactor | undefined): SecretRedactor | undefined;
  /** Whether any loaded package may resolve credentials, so the secret set can grow during a run. */
  readonly resolvesCredentials: boolean;
  /** Whether a loaded package declared session state, so a session must read its branch before it is used. */
  readonly usesSessionState: boolean;
  /** Runs a command's `run`: arguments are validated against its schema first. */
  runCommand(
    name: string,
    args: unknown,
    context: { readonly session?: SessionContext; readonly agent: import("../contracts.js").Agent },
  ): Promise<unknown>;
  /** Disposes packages in reverse load order and removes every contribution. Idempotent. */
  dispose(): Promise<void>;
}

const HOST_OWNER = "host";
const KERNEL_OWNER = "kernel";
const MAX_STATUS_NOTES = 200;
const MAX_NOTE_LENGTH = 1024;
const MAX_EVENT_NAME = 128;

interface Entry extends NormalizedPackage {
  readonly name: string;
  readonly version: string;
  readonly capabilities: ReadonlySet<Capability>;
  readonly config: JsonObject;
  readonly configSources: Readonly<Record<string, PackageConfigSource>>;
}

interface State {
  readonly entry: Entry;
  readonly disposers: (() => void | Promise<void>)[];
  readonly skillDirs: string[];
  /** `state.session` / `state.agent` keys this package declared, so a key is declared once. */
  readonly stateKeys: Set<string>;
}

const MAX_COMMAND_NAME = 128;

/** A package declares each state key once per scope: a second declaration is a bug, not a lookup. */
function declareStateKey(state: State, kind: "session" | "log" | "agent", key: string): void {
  const id = `${kind}:${key}`;
  if (state.stateKeys.has(id))
    throw new TypeError(`state.${kind}("${String(key).slice(0, 64)}") was declared twice by ${state.entry.name}`);
  state.stateKeys.add(id);
}

function listNames(value: { list(): readonly { readonly name: string }[] } | readonly { readonly name: string }[] | undefined): string[] {
  if (!value) return [];
  return (("list" in value ? value.list() : value) as readonly { readonly name: string }[]).map((item) => item.name);
}

/**
 * The request a decision call is estimated from when its provider reports no usage: its state and question
 * instructions as one user message. Only the run's usage estimator reads it; it is never sent.
 */
function decisionEstimateRequest(model: ModelConfig, request: DecisionRequest): ProviderRequest {
  const parts = [request.state, ...Object.values(request.questions).map((question) => question.instructions)];
  const text = parts.map((part) => (part === undefined ? "" : typeof part === "string" ? part : JSON.stringify(part))).join("\n");
  return { model, messages: [{ id: "decision", role: "user", content: [{ type: "text", text }] }] };
}

function disableIds(label: string, ids: unknown): readonly string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError(`disable.${label} must be an array of non-empty strings`);
  }
  return ids;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

function cloneJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Stable topological order over `requires.packages`: dependencies first, otherwise input order. */
/**
 * The capabilities one instance holds: the definition's declared set, narrowed by `capabilitiesFor` from the validated
 * config. Narrowing only removes; a capability outside the declared set, a non-array, or a throw fails closed.
 */
function instanceCapabilities(definition: PackageDefinition<any>, config: JsonObject): Set<Capability> {
  const declared = new Set(definition.capabilities ?? []);
  if (!definition.capabilitiesFor) return declared;
  const invalid = (reason: string) =>
    new PackageLoadError("definition_invalid", `Package ${definition.name} definition is invalid: capabilitiesFor ${reason}.`, {
      package: definition.name,
    });
  let narrowed: unknown;
  try {
    narrowed = definition.capabilitiesFor(deepFreeze(cloneJson(config)));
  } catch {
    // The thrown value is not echoed: a config-derived message can carry a secret.
    throw invalid("threw");
  }
  if (!Array.isArray(narrowed)) throw invalid("must return an array");
  for (const capability of narrowed) {
    if (!declared.has(capability as Capability))
      throw invalid(`returned "${String(capability).slice(0, 32)}", which capabilities does not declare`);
  }
  return new Set(narrowed as Capability[]);
}

function orderPackages(entries: readonly Entry[]): Entry[] {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const done = new Set<string>();
  const stack: string[] = [];
  const ordered: Entry[] = [];
  const visit = (entry: Entry): void => {
    if (done.has(entry.name)) return;
    const at = stack.indexOf(entry.name);
    if (at >= 0) {
      const cycle = [...stack.slice(at), entry.name].join(" -> ");
      throw new PackageLoadError("dependency_cycle", `Package dependency cycle: ${cycle}.`, { package: entry.name });
    }
    stack.push(entry.name);
    for (const dependency of Object.keys(entry.definition.requires?.packages ?? {})) {
      const next = byName.get(dependency);
      if (next) visit(next);
    }
    stack.pop();
    done.add(entry.name);
    ordered.push(entry);
  };
  for (const entry of entries) visit(entry);
  return ordered;
}

/**
 * Runs the §2.6 lifecycle: resolve inputs, merge and validate config, order, check `requires`, run
 * `setup`, check services, and resolve slots. Any failure unwinds every package already set up, in
 * reverse order, and rejects with a `PackageLoadError` (or `SlotConflictError`).
 */
export async function loadPackages(options: LoadPackagesOptions): Promise<LoadedPackages> {
  const { bus, slots, redactor } = options;
  const hostConfig = options.hostConfig ?? {};
  const ceilings = options.ceilings ?? resolveCeilings();
  // Values `credentials.resolve` returned. The same array reaches the bus, so its errors redact them too.
  const secrets = options.secrets ?? [];
  const redact = (text: string): string => redactSecrets(redactor?.redact(text) ?? text, secrets);
  const redactValue = <T>(value: T): T => redactSecrets(redactor?.redact(value) ?? value, secrets);

  // 1. Resolve inputs.
  const normalized = options.inputs.map((input) => normalizePackageInput(input));
  const seen = new Set<string>();
  for (const item of normalized) {
    const name = item.definition.name;
    if (seen.has(name)) throw new PackageLoadError("duplicate_package", `Package ${name} is listed more than once.`, { package: name });
    seen.add(name);
  }
  for (const name of Object.keys(options.packageConfig ?? {})) {
    if (!seen.has(name)) {
      throw new PackageLoadError("config_unknown_key", `packageConfig names package ${name.slice(0, 64)}, which is not loaded.`, {
        package: name,
      });
    }
  }

  // 2-3. Merge and validate config.
  const entries: Entry[] = normalized.map((item) => {
    const { definition } = item;
    const host = options.packageConfig?.[definition.name];
    // The instance's config is the manifest layer for a `loadManifest` instance and the code layer for the rest.
    const resolved = resolvePackageConfig(
      definition,
      item.source
        ? {
            manifest: item.config,
            host,
            manifestScopes: item.source.scopes,
            manifestScope: item.source.scope,
          }
        : { code: item.config, host },
    );
    return {
      ...item,
      name: definition.name,
      version: definition.version,
      capabilities: instanceCapabilities(definition, resolved.config),
      config: resolved.config,
      configSources: resolved.sources,
    };
  });

  // 4. Order topologically, then 5. check requires (kernel range and packages).
  const ordered = orderPackages(entries);
  const kernel = parseVersion(options.kernelVersion);
  const versions = new Map(ordered.map((entry) => [entry.name, parseVersion(entry.version)]));
  for (const entry of ordered) {
    const requires = entry.definition.requires;
    if (!requires) {
      throw new PackageLoadError("definition_invalid", `Package ${entry.name} defines no requires; declare requires.api.`, {
        package: entry.name,
      });
    }
    if (!SUPPORTED_API_LEVELS.includes(requires.api)) {
      throw new PackageLoadError(
        "kernel_api",
        `Package ${entry.name} targets kernel API ${requires.api}; this kernel supports ${SUPPORTED_API_LEVELS.join(", ")}.`,
        { package: entry.name },
      );
    }
    if (requires.prism !== undefined && (!kernel || !satisfies(kernel, parseRange(requires.prism)))) {
      throw new PackageLoadError(
        "kernel_range",
        `Package ${entry.name} requires kernel ${requires.prism}, but this is ${options.kernelVersion}.`,
        { package: entry.name },
      );
    }
    for (const [dependency, range] of Object.entries(requires.packages ?? {})) {
      const version = versions.get(dependency);
      if (!version) {
        throw new PackageLoadError("missing_package", `Package ${entry.name} requires package ${dependency}, which is not loaded.`, {
          package: entry.name,
        });
      }
      if (!satisfies(version, parseRange(range))) {
        throw new PackageLoadError(
          "missing_package",
          `Package ${entry.name} requires ${dependency} ${range}, but version ${entries.find((e) => e.name === dependency)?.version} is loaded.`,
          { package: entry.name },
        );
      }
    }
  }

  // Shared agent-scope state.
  const services = new Map<string, { readonly owner: string; readonly implementation: unknown }>();
  const notes: PackageStatusNote[] = [];
  const skippedEntries: Entry[] = [];
  const started: State[] = [];
  let disposed = false;

  const capabilitiesOf = new Map(ordered.map((entry) => [entry.name, entry.capabilities]));
  const packageTools = createToolRegistry([], { duplicate: "error" });
  const toolEntries = new Map<string, PackageToolEntry>();
  const toolSources: { readonly owner: string; readonly list: () => readonly ToolDefinition[] }[] = [];
  const sourceOwners = new Map<string, string>();
  const sourceNotes = new Set<string>();
  const schemaNoted = new Set<string>();
  const packageSkills = createSkillRegistry([], { duplicate: "error", maxInstructionBytes: ceilings.skillInstructionBytes });
  const skillOwners = new Map<string, string>();
  // The kernel's own provider is entry zero, so a package registering its id fails as `provider_conflict`.
  const providerEntries = new Map<string, { readonly owner: string; readonly provider: ModelProvider }>([
    [
      BUILTIN_PROVIDER_ID,
      {
        owner: KERNEL_OWNER,
        provider: createBuiltinProvider({
          resolveCredential: (ref, request) => resolveCredentialRef(ref, callerContext(request)),
          fetch: options.fetch,
        }),
      },
    ],
  ]);
  const commandEntries = new Map<string, PackageCommandEntry>();
  const disabled = { tools: new Set<string>(), skills: new Set<string>(), packages: new Set<string>() };
  let usesSessionState = false;
  let setupComplete = false;

  const report = (owner: string, hook: string, error: unknown): void => {
    bus.observe("hook.error", {
      type: "hook.error",
      sessionId: "",
      runId: "",
      hook,
      owner,
      error: redactValue(errorToErrorInfo(error, secrets)),
    });
  };

  const note = (owner: string, level: "info" | "warn", message: string): void => {
    const recorded: PackageStatusNote = {
      package: owner,
      level,
      message: redact(String(message)).slice(0, MAX_NOTE_LENGTH),
      at: new Date().toISOString(),
    };
    notes.push(recorded);
    if (notes.length > MAX_STATUS_NOTES) notes.shift();
    // Agent-scoped, like `package.event`: no session exists yet during `setup`. The note is already redacted.
    const event = { type: "package.status", sessionId: "", runId: "", ...recorded } as const;
    bus.observe("package.status", event);
    options.emitAgentEvent?.(event);
  };

  /** Disposes one package: its `onDispose` callbacks (reverse order, a throw is reported), then every registration. */
  const teardown = async (state: State): Promise<void> => {
    const name = state.entry.name;
    for (const fn of state.disposers.splice(0).reverse()) {
      try {
        await fn();
      } catch (error) {
        report(name, "onDispose", error);
      }
    }
    bus.removeOwner(name);
    slots.remove(name);
    for (const [service, provided] of services) if (provided.owner === name) services.delete(service);
    for (const [tool, entry] of toolEntries) {
      if (entry.owner !== name) continue;
      toolEntries.delete(tool);
      packageTools.unregister?.(tool);
    }
    removeToolSources(name);
    for (const [skill, owner] of skillOwners) {
      if (owner !== name) continue;
      skillOwners.delete(skill);
      packageSkills.unregister?.(skill);
    }
    for (const [id, entry] of providerEntries) if (entry.owner === name) providerEntries.delete(id);
    for (const [command, entry] of commandEntries) if (entry.package === name) commandEntries.delete(command);
  };

  const unwind = async (): Promise<void> => {
    for (const state of [...started].reverse()) await teardown(state);
    started.length = 0;
  };

  const hostUi = options.host?.ui;

  /**
   * A `secret` request (roadmap §2.3): the host captures the value, the kernel stores it at `ref`
   * through the credentials slot, and the package gets `answered` with no value. Fails closed three
   * ways: a non-ref `ref` throws before the host is asked, a slot without `store` answers
   * `unavailable`, and the stored value joins `secrets` so this run's own events and errors mask it.
   */
  const askSecret = async (
    owner: string,
    request: HostUiSecretRequest,
    sessionId: string | undefined,
  ): Promise<HostUiResponse<"secret">> => {
    if (!SECRET_REF.test(request.ref)) {
      throw new PackageLoadError(
        "invalid_secret_ref",
        `host.ui secret ref must be an env: or keyring: ref, not "${request.ref.slice(0, 64)}".`,
        {
          package: owner,
        },
      );
    }
    if (!hostUi) return { status: "unavailable" };
    const assigned = (options.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    const resolver = slots.resolve("credentials", assigned.credentials as never);
    if (!resolver.store) return { status: "unavailable" };
    const response = await requestHostUi(hostUi, { ...request, package: owner, sessionId });
    if (response.status !== "answered") return response;
    const value = response.value;
    if (value !== undefined && value !== "") {
      await resolver.store(request.ref, { type: "api_key", value }, { package: owner });
      if (!secrets.includes(value)) secrets.push(value);
    }
    return { status: "answered", value: undefined };
  };

  const hostFor = (owner: string, sessionId?: string): HostPort => {
    const declared = capabilitiesOf.get(owner);
    return {
      ui: {
        async request<K extends HostUiRequestKind>(request: Extract<HostUiRequest, { kind: K }>): Promise<HostUiResponse<K>> {
          if (declared) requireCapability(owner, declared, "host-ui", "host.ui.request");
          if ((request as HostUiRequest).kind === "secret") {
            return askSecret(owner, request as HostUiSecretRequest, sessionId) as unknown as HostUiResponse<K>;
          }
          if ((request as HostUiRequest).kind === "terminal") {
            const env = (request as HostUiTerminalRequest).env;
            for (const [name, value] of Object.entries(env ?? {})) {
              if (typeof value !== "string" || /^(env|keyring):/.test(value)) {
                throw new PackageLoadError(
                  "terminal_env_secret",
                  `host.ui terminal env ${name} must be a plain non-secret string, not a credential ref.`,
                  { package: owner },
                );
              }
            }
          }
          if (!hostUi) return { status: "unavailable" };
          // `package` and `sessionId` are kernel-set: a package cannot name another package or session.
          const response = await requestHostUi(hostUi, { ...request, package: owner, sessionId } as Extract<HostUiRequest, { kind: K }>);
          // The terminal's I/O never reaches a package: only the exit code is forwarded, whatever the host returned.
          if ((request as HostUiRequest).kind === "terminal" && response.status === "answered") {
            const exitCode = (response.value as { exitCode?: unknown } | undefined)?.exitCode;
            if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return { status: "unavailable" };
            return { status: "answered", value: { exitCode } } as unknown as HostUiResponse<K>;
          }
          return response;
        },
      },
    };
  };

  const registerTool = (owner: string, tool: ToolDefinition, when: ((session: SessionContext) => boolean) | undefined): void => {
    if (setupComplete) {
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
    packageTools.register(tool);
    toolEntries.set(tool.name, { owner, tool, ...(when ? { when } : {}) });
    noteIgnoredSchemaKeywords(owner, tool);
  };

  const registerToolSource = (owner: string, list: () => readonly ToolDefinition[]): void => {
    if (setupComplete) {
      throw new PackageLoadError("registration_closed", "tools.source registered after package setup was complete.", { package: owner });
    }
    if (typeof list !== "function") throw new TypeError("tools.source requires a function");
    toolSources.push({ owner, list });
  };

  const removeToolSources = (owner: string): void => {
    for (let i = toolSources.length - 1; i >= 0; i--) if (toolSources[i]?.owner === owner) toolSources.splice(i, 1);
    for (const [tool, holder] of sourceOwners) if (holder === owner) sourceOwners.delete(tool);
  };

  /** A source note is recorded once per distinct message, so a standing conflict does not repeat every run. */
  const noteSourceOnce = (owner: string, level: "info" | "warn", message: string): void => {
    const key = `${owner}\u0000${message}`;
    if (sourceNotes.has(key)) return;
    if (sourceNotes.size >= MAX_STATUS_NOTES) sourceNotes.clear();
    sourceNotes.add(key);
    note(owner, level, message);
  };

  /**
   * Plan 234 Task 4: one read of every tool source, checked as `registerTool` checks (shape, effects, timeout, and
   * names taken by the kernel, a registered tool, the host, or an earlier source). Never throws: a bad tool or a
   * throwing source is dropped with a note. Names in `disable.tools` are removed here, at each snapshot.
   */
  const snapshotSourceTools = (): readonly PackageToolEntry[] => {
    if (toolSources.length === 0) return [];
    const hostNames = new Set(listNames(hostConfig.tools?.add));
    const taken = new Map<string, string>();
    const out: PackageToolEntry[] = [];
    const owners = new Map<string, string>();
    for (const { owner, list } of toolSources) {
      let tools: readonly ToolDefinition[];
      try {
        const answered = list();
        if (!Array.isArray(answered)) throw new TypeError("tools.source must answer an array");
        tools = answered;
      } catch (error) {
        noteSourceOnce(
          owner,
          "warn",
          `tools.source failed and added no tools this run: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      for (const tool of tools) {
        if (
          typeof tool !== "object" ||
          tool === null ||
          typeof tool.name !== "string" ||
          tool.name.length === 0 ||
          typeof tool.execute !== "function"
        ) {
          noteSourceOnce(owner, "warn", "tools.source answered a tool without a name and an execute function; it was dropped");
          continue;
        }
        if (disabled.tools.has(tool.name)) continue;
        const holder = RESERVED_TOOL_NAMES.has(tool.name)
          ? "the kernel"
          : (toolEntries.get(tool.name)?.owner ?? (hostNames.has(tool.name) ? "the host" : taken.get(tool.name)));
        if (holder !== undefined) {
          noteSourceOnce(owner, "warn", `tool ${tool.name} from tools.source was dropped: the name is already taken by ${holder}`);
          continue;
        }
        try {
          createToolRegistry([tool]);
        } catch (error) {
          noteSourceOnce(
            owner,
            "warn",
            `tool ${tool.name} from tools.source was dropped: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        taken.set(tool.name, owner);
        owners.set(tool.name, owner);
        out.push({ owner, tool });
        if (!schemaNoted.has(tool.name)) {
          schemaNoted.add(tool.name);
          noteIgnoredSchemaKeywords(owner, tool);
        }
      }
    }
    sourceOwners.clear();
    for (const [tool, owner] of owners) sourceOwners.set(tool, owner);
    return out;
  };

  /** One `info` note when the built-in argument check ignores part of a tool's `parameters` (plan 226 Task 2). */
  const noteIgnoredSchemaKeywords = (owner: string, tool: ToolDefinition): void => {
    if (hostConfig.tools?.validation === "off" || tool.validateArguments === false || !tool.parameters) return;
    const skipped = compileToolSchema(tool.parameters).skipped;
    if (skipped.length === 0) return;
    note(owner, "info", `tool ${tool.name}: argument validation ignores part of its parameters schema (${skipped.slice(0, 5).join("; ")})`);
  };

  const registerSkill = (owner: string, skill: Skill): void => {
    if (typeof skill !== "object" || skill === null || typeof skill.name !== "string" || skill.name.length === 0) {
      throw new TypeError("skills.register requires a skill with a name");
    }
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
        taken === "the host" ? hostConfig.skills?.add?.find((entry) => entry.name === skill.name) : packageSkills.get(skill.name);
      if (existing && isSameSkill(existing, skill)) return;
      throw new PackageLoadError("skill_conflict", `Skill ${skill.name} is registered by ${owner} but is already taken by ${taken}.`, {
        package: owner,
      });
    }
    packageSkills.register(skill);
    skillOwners.set(skill.name, owner);
  };

  const registerProvider = (owner: string, provider: ModelProvider): void => {
    if (
      typeof provider !== "object" ||
      provider === null ||
      typeof provider.id !== "string" ||
      provider.id.length === 0 ||
      typeof provider.generate !== "function"
    ) {
      throw new TypeError("providers.register requires a provider with an id and a generate function");
    }
    const existing = providerEntries.get(provider.id);
    if (existing) {
      throw new PackageLoadError("provider_conflict", `Provider ${provider.id} is registered by both ${existing.owner} and ${owner}.`, {
        package: owner,
      });
    }
    providerEntries.set(provider.id, { owner, provider });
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

  // Who each kernel-built provider request is for. The request carries a kernel-issued token under a private symbol,
  // so a provider's spread copy (`{ ...request, options }`) keeps it, while an object a package builds has none. The
  // token maps to the caller only here, so a package cannot name a session or principal it was not given. The token
  // lives only while its call's stream is open: a package that kept it (the symbol is visible to reflection) cannot
  // replay it for a later call or from outside a call.
  const requestCallers = new WeakMap<object, RequestCaller>();
  const generateFor = (provider: ModelProvider, request: ProviderRequest, caller: RequestCaller): AsyncIterable<ProviderEvent> => {
    if (!caller.sessionId && !caller.principal) return provider.generate(request);
    const token = Object.freeze({});
    requestCallers.set(token, {
      ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
      ...(caller.principal ? { principal: caller.principal } : {}),
    });
    const revoke = (): void => void requestCallers.delete(token);
    let stream: AsyncIterable<ProviderEvent>;
    try {
      stream = provider.generate(Object.assign({ ...request }, { [REQUEST_CALLER]: token }));
    } catch (error) {
      revoke();
      throw error;
    }
    return (async function* () {
      try {
        yield* stream;
      } finally {
        revoke();
      }
    })();
  };
  const callerContext = (request: unknown, owner?: string): CredentialContext => {
    const token = typeof request === "object" && request !== null ? (request as { [REQUEST_CALLER]?: object })[REQUEST_CALLER] : undefined;
    const caller = token ? requestCallers.get(token) : undefined;
    return { ...(owner !== undefined ? { package: owner } : {}), ...caller };
  };

  /** The credentials slot, resolved on use. A value it returns is redacted from everything this agent raises from then on. */
  const resolveCredentialRef = async (ref: string, ctx: CredentialContext = {}): Promise<Secret | undefined> => {
    const assigned = (options.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    const resolver = slots.resolve("credentials", assigned.credentials as never);
    const secret = await resolver.resolve(ref, ctx);
    if (secret?.value && !secrets.includes(secret.value)) secrets.push(secret.value);
    return secret;
  };

  /**
   * The credentials slot's write path (`credentials:write`). The `env:` refusal comes first, so it is the
   * same answer whatever the slot declares; the slot then enforces its own writable scheme. A written
   * value joins `secrets` exactly as a resolved one does.
   */
  const writeCredentialRef = async (
    owner: string,
    op: "store" | "delete",
    ref: string,
    secret: Secret | undefined,
    request: unknown,
  ): Promise<void> => {
    if (ref.startsWith("env:")) throw new CredentialRefNotWritableError(ref);
    const assigned = (options.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    const resolver = slots.resolve("credentials", assigned.credentials as never);
    if (op === "store") {
      if (!resolver.store) throw new CredentialStoreUnavailableError(ref);
      await resolver.store(ref, secret as Secret, callerContext(request, owner));
      if (secret?.value && !secrets.includes(secret.value)) secrets.push(secret.value);
      return;
    }
    if (!resolver.delete) throw new CredentialStoreUnavailableError(ref);
    await resolver.delete(ref, callerContext(request, owner));
  };

  /** The agent's one provider resolution, shared by runs, `models.client` and `agent.models.resolve`: the model's provider id picks from the registry (the built-in first, then packages in load order). */
  const resolveProvider = (model: ModelConfig): ModelProvider => {
    const provider = providerEntries.get(model.provider)?.provider;
    if (!provider) throw new Error(`Unknown provider: ${model.provider}`);
    return provider;
  };

  /**
   * A `models.client` ref that names the agent's configured model (same provider and model) starts from the configured
   * object, so a package's side call to the run's own model carries its description at once; the ref's fields win.
   */
  const clientModel = (spec: ModelSpec): ModelSpec => {
    const own = hostConfig.model === undefined ? undefined : parseModelRef(hostConfig.model);
    return own && own !== spec && own.provider === spec.provider && own.model === spec.model ? { ...own, ...spec } : spec;
  };
  /** Each provider's own model descriptions, read at most once per agent; a missing or failing `models()` is empty. */
  const catalogs = new Map<string, Promise<readonly ModelConfig[]>>();
  const catalogOf = (providerId: string): Promise<readonly ModelConfig[]> => {
    const cached = catalogs.get(providerId);
    if (cached) return cached;
    const provider = providerEntries.get(providerId)?.provider;
    // A provider not registered yet (a package's setup can ask before later packages load) is not cached as empty.
    if (!provider) return Promise.resolve([]);
    const catalog =
      typeof provider.models === "function"
        ? Promise.resolve()
            .then(() => provider.models!())
            .catch(() => [])
        : Promise.resolve([]);
    catalogs.set(providerId, catalog);
    return catalog;
  };
  /**
   * The model filled in from its provider's description: the catalog entry with the same `model`, under every field
   * the ref sets (plan 217 Task 6.1: a bare `provider/model` ref had no `compat`, so a worker's thinking level never
   * reached the wire). No entry, or no catalog, answers the ref as given.
   */
  const describeModel = async (spec: ModelSpec): Promise<ModelSpec> => {
    const entry = (await catalogOf(spec.provider)).find((candidate) => candidate.model === spec.model);
    return entry ? { ...entry, ...spec, provider: spec.provider } : spec;
  };

  /**
   * One `models.client` turn (plan 225 Task 5). It runs the same plane as a run turn, minus `context.build`:
   * `model.request`, the agent's redactor, then `model.call` around the provider with the agent's `retry` policy. With a
   * session the hooks run on that session's bus and the call's final usage is charged to its active run. A failure is
   * retried only before the first event reaches the caller; after that the stream cannot be unsent, so a failure
   * surfaces as a redacted `error` event. Stop reasons land on the closed taxonomy. A throwing hook fails the call with
   * `HookError`.
   */
  async function* generatePackageCall(
    owner: string,
    model: ModelSpec,
    request: Omit<ProviderRequest, "model">,
    callOptions: ModelCallOptions | undefined,
  ): AsyncGenerator<ProviderEvent> {
    const session = callOptions?.session;
    const seam = (session as { readonly [PACKAGE_CALL_SEAM]?: PackageCallSeam } | undefined)?.[PACKAGE_CALL_SEAM];
    const hooks = seam?.hooks ?? bus;
    const identity = { sessionId: session?.id ?? "", runId: seam?.runId ?? "" };
    const retry = mergeRetry(hostConfig.retry, undefined);
    const known = (): readonly string[] => [...secrets, ...((retry?.secrets ?? []) as string[])];
    // The kernel names the caller; a value the package passed, or a transform wrote, never stands.
    const stamp = (candidate: ProviderRequest): ProviderRequest => ({ ...candidate, origin: { kind: "package", package: owner } });
    // The session the package named is the caller of record; the kernel set its id and principal on the view.
    const caller: RequestCaller = { sessionId: session?.id, principal: session?.principal };
    const callAny = (candidate: ProviderRequest): AsyncIterable<ProviderEvent> =>
      generateFor(resolveProvider(candidate.model), candidate, caller);

    let outgoing: ProviderRequest = stamp({ ...request, model });
    const requestSecrets: (string | undefined)[] = [];
    if (hooks.has("model.request")) {
      const transformed = await hooks.transform("model.request", outgoing, identity);
      if (transformed && "request" in transformed) {
        requestSecrets.push(...(transformed.secrets ?? []));
        outgoing = stamp(transformed.request);
      } else if (transformed) {
        outgoing = stamp(transformed);
      }
    }
    // Redaction runs last, so a transform cannot un-redact. The signal is a live object, not data to scan.
    const { signal, ...plain } = outgoing;
    const scrubbed = redactValue(plain) as Omit<ProviderRequest, "signal">;
    outgoing = { ...(seam?.redactRequest ? seam.redactRequest(scrubbed as ProviderRequest) : scrubbed), ...(signal ? { signal } : {}) };
    const finalModel = outgoing.model;
    const startedAt = performance.now();
    const hooked = hooks.has("model.call");
    const open = async (): Promise<{ first: IteratorResult<ProviderEvent>; iterator: AsyncIterator<ProviderEvent> }> => {
      const stream = hooked
        ? await hooks.around("model.call", outgoing, (candidate) => Promise.resolve(callAny(candidate)), identity, callAny)
        : callAny(outgoing);
      const iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (!first.done && first.value.type === "error") throw Object.assign(new Error(first.value.error.message), first.value.error);
      return { first, iterator };
    };

    let usage: Usage | undefined;
    let outcome: "ok" | "error" | "aborted" = "ok";
    let settled = false;
    // Charge the run and report the call once, whichever way the stream ends. Only a limit breach may throw.
    const settle = async (): Promise<void> => {
      if (settled) return;
      settled = true;
      if (signal?.aborted && outcome === "ok") outcome = "aborted";
      const event: AgentEvent = {
        type: "package.event",
        sessionId: identity.sessionId,
        runId: identity.runId,
        package: "kernel",
        name: "model.call",
        data: {
          package: owner,
          provider: finalModel.provider,
          model: finalModel.model,
          outcome,
          latencyMs: Math.round(performance.now() - startedAt),
          ...(usage ? { usage: usage as unknown as JsonValue } : {}),
        },
      };
      if (seam) seam.emit(event);
      else {
        const redacted = { ...event, data: redactValue((event as { data: JsonValue }).data) } as AgentEvent;
        bus.observe("package.event", redacted as never);
        options.emitAgentEvent?.(redacted);
      }
      if (seam?.recordUsage && outcome === "ok") await seam.recordUsage(finalModel, usage, outgoing);
    };

    let opened: { first: IteratorResult<ProviderEvent>; iterator: AsyncIterator<ProviderEvent> };
    try {
      opened = await retryLoop(open, {
        retry,
        sessionId: identity.sessionId,
        runId: identity.runId,
        signal: outgoing.signal,
        passthrough: (error) => error instanceof HookError,
        classify: (error) => ({
          info: errorToErrorInfo(error, [...known(), ...requestSecrets.filter((value): value is string => Boolean(value))]),
        }),
      });
    } catch (error) {
      outcome = "error";
      await settle().catch(() => undefined);
      throw error;
    }
    const { first, iterator } = opened;
    const next = (event: ProviderEvent): ProviderEvent => {
      if (event.type === "error") return { ...event, error: redactSecrets(event.error, known()) };
      return event.type === "done" && event.stopReason !== undefined
        ? { ...event, stopReason: normalizeStopReason(event.stopReason) }
        : event;
    };
    try {
      let step = first;
      while (!step.done) {
        const event = step.value;
        if (event.type === "usage") usage = event.usage;
        if (event.type === "done") {
          usage = event.usage ?? usage;
          await settle();
        }
        yield next(event);
        step = await iterator.next();
      }
      await settle();
    } catch (error) {
      if (error instanceof RunLimitError) throw error;
      outcome = "error";
      yield { type: "error", error: errorToErrorInfo(error, known()) };
    } finally {
      // A caller that stops at `done` must still close the provider stream (an early `return()` skips the loop).
      await iterator.return?.();
      // A caller that abandons the stream before it ends still owes its usage; a breach was already raised to the run.
      if (!settled) {
        outcome = outcome === "ok" ? "aborted" : outcome;
        await settle().catch(() => undefined);
      }
    }
  }

  const emitPackageEvent = (owner: string, name: string, data: JsonValue): void => {
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_EVENT_NAME) {
      throw new TypeError(`package event name must be 1-${MAX_EVENT_NAME} characters`);
    }
    const json = toJsonValue(data);
    if ("error" in json) throw new TypeError(`package event data ${json.error.message}`);
    // Outside a run there is no session redactor, so redact with the agent's own.
    bus.observe("package.event", { type: "package.event", sessionId: "", runId: "", package: owner, name, data: redactValue(json.value) });
  };

  const assertReadable = (pkg: string, member: string): void => {
    if (!setupComplete) {
      throw new PackageLoadError("state_not_ready", `Cannot call ${member} during setup.`, { package: pkg });
    }
  };
  const createApi = (state: State): PackageAPI<any> => {
    const { entry } = state;
    const name = entry.name;
    const slotRegistrar = Object.fromEntries(
      SLOT_NAMES.map((slot) => [
        slot,
        {
          provide(implementation: unknown) {
            requireCapability(name, entry.capabilities, `slot:${slot}` as Capability, `slots.${slot}.provide`);
            slots.provide(slot, name, implementation as never);
          },
          get default() {
            return slots.default(slot);
          },
        },
      ]),
    ) as unknown as SlotRegistrar;
    const host = hostFor(name);
    const logAt =
      (level: keyof Logger) =>
      (message: string, data?: Readonly<Record<string, unknown>>): void => {
        options.host?.log?.[level](redact(String(message)), { ...(data === undefined ? {} : redactValue(data)), package: name });
      };
    return {
      name,
      config: deepFreeze(cloneJson(entry.config)),
      configSources: state.entry.configSources,
      ceilings,
      packages: {
        instances(names: readonly string[]): readonly PackageInstance[] {
          if (!setupComplete) {
            throw new PackageLoadError("state_not_ready", "Cannot query package instances during setup.", {
              package: name,
            });
          }
          for (const reqName of names) {
            if (reqName === name) {
              throw new PackageLoadError("self_instance", `Package ${name} cannot query its own instance.`, {
                package: name,
              });
            }
            if (disabled.packages.has(reqName)) {
              throw new PackageLoadError("package_disabled", `Package ${reqName} is disabled.`, {
                package: name,
              });
            }
            if (!loaded.some((e) => e.name === reqName)) {
              throw new PackageLoadError("unknown_package", `Package ${reqName} is not loaded.`, {
                package: name,
              });
            }
          }
          const result: PackageInstance[] = [];
          for (const e of loaded) {
            if (names.includes(e.name)) {
              result.push(
                Object.freeze({
                  definition: e.definition,
                  config: e.config,
                  optional: e.optional,
                  ...(e.source ? { source: e.source } : {}),
                }),
              );
            }
          }
          return Object.freeze(result);
        },
      },
      hooks: bus.registrar(name),
      slots: slotRegistrar,
      tools: {
        register: (tool, toolOptions) => registerTool(name, tool, toolOptions?.when),
        source: (list) => registerToolSource(name, list),
        list: () => {
          assertReadable(name, "tools.list");
          return Object.freeze(
            (options.registry?.tools() ?? []).map((tool) =>
              Object.freeze({ ...tool, package: toolEntries.get(tool.name)?.owner ?? sourceOwners.get(tool.name) ?? HOST_OWNER }),
            ),
          );
        },
      },
      sessions: {
        async open(openOptions) {
          requireCapability(name, entry.capabilities, "sessions", "sessions.open");
          assertReadable(name, "sessions.open");
          const open = options.registry?.openSession;
          if (!open) throw new PackageLoadError("state_not_ready", "sessions.open has no agent to open a session on.", { package: name });
          return open(openOptions);
        },
      },
      skills: {
        register: (skill) => registerSkill(name, skill),
        list: () => {
          assertReadable(name, "skills.list");
          return Object.freeze((options.registry?.skills() ?? []).map((skill) => Object.freeze({ ...skill })));
        },
        get: (skillName) => {
          assertReadable(name, "skills.get");
          const found = options.registry?.skills().find((skill) => skill.name === skillName);
          return found === undefined ? undefined : Object.freeze({ ...found });
        },
        addDir(path) {
          if (typeof path !== "string" || path.length === 0) throw new TypeError("skills.addDir requires a directory path");
          state.skillDirs.push(path);
        },
      },
      providers: { register: (provider) => registerProvider(name, provider) },
      commands: { register: (command) => registerCommand(name, command) },
      models: {
        client(ref?: ModelRef): ModelClient {
          requireCapability(name, entry.capabilities, "models", "models.client");
          const configured = ref ?? hostConfig.model;
          if (!configured) throw new TypeError("models.client needs a model reference: the agent has none configured");
          const model = clientModel(parseModelRef(configured));
          let resolved: Promise<ModelSpec> | undefined;
          const resolve = (): Promise<ModelSpec> => {
            resolved ??= describeModel(model);
            return resolved;
          };
          return {
            model,
            resolve,
            generate: (request, callOptions) =>
              (async function* () {
                yield* generatePackageCall(name, await resolve(), request, callOptions);
              })(),
          };
        },
        embeddings(ref?: ModelRef) {
          requireCapability(name, entry.capabilities, "models", "models.embeddings");
          const configured = ref ?? hostConfig.model;
          if (!configured) throw new TypeError("models.embeddings needs a model reference: the agent has none configured");
          const model = parseModelRef(configured);
          const provider = resolveProvider(model);
          if (!modelSupportsEmbeddings(model.capabilities) || !provider.embeddings) {
            throw new EmbeddingsError(
              "unsupported_model",
              `Model ${model.provider}/${model.model} does not declare the embeddings capability`,
            );
          }
          return provider.embeddings();
        },
        decisions(ref?: ModelRef) {
          requireCapability(name, entry.capabilities, "models", "models.decisions");
          const configured = ref ?? hostConfig.model;
          if (!configured) throw new TypeError("models.decisions needs a model reference: the agent has none configured");
          const model = parseModelRef(configured);
          const provider = resolveProvider(model);
          // A string ref carries no capabilities; the adapter then gates its own model. A declared set without
          // the flag fails fast here.
          if (!provider.decisions || (model.capabilities !== undefined && !modelSupportsDecisions(model.capabilities))) {
            throw new DecisionsError(
              "unsupported_model",
              `Model ${model.provider}/${model.model} does not declare the decisions capability`,
            );
          }
          const adapter = provider.decisions();
          return {
            id: adapter.id,
            async decide(request, callOptions) {
              const bound = { ...request, model: model.model };
              assertDecisionRequest(bound, model);
              const result = await adapter.decide(bound);
              // Plan 237 Task 3: with a session in a run, the call is charged like a package `generate` call. No
              // `model.request`/`model.call` hook runs: their payloads are a `ProviderRequest` and a stream. A missing
              // usage report falls back to the run's estimate of the state the call sent.
              const seam = callOptions?.session ? packageCallSeamOf(callOptions.session) : undefined;
              if (seam?.recordUsage) await seam.recordUsage(model, result.usage, decisionEstimateRequest(model, bound));
              return result;
            },
          };
        },
      },
      credentials: {
        async resolve(ref: string, request?: ProviderRequest) {
          requireCapability(name, entry.capabilities, "credentials", "credentials.resolve");
          return resolveCredentialRef(ref, callerContext(request, name));
        },
        ...(entry.capabilities.has("credentials:write")
          ? {
              async store(ref: string, secret: Secret, request?: ProviderRequest) {
                requireCapability(name, entry.capabilities, "credentials", "credentials.store");
                requireCapability(name, entry.capabilities, "credentials:write", "credentials.store");
                await writeCredentialRef(name, "store", ref, secret, request);
              },
              async delete(ref: string, request?: ProviderRequest) {
                requireCapability(name, entry.capabilities, "credentials", "credentials.delete");
                requireCapability(name, entry.capabilities, "credentials:write", "credentials.delete");
                await writeCredentialRef(name, "delete", ref, undefined, request);
              },
            }
          : {}),
      },
      state: {
        session(key, initial) {
          requireCapability(name, entry.capabilities, "session-state", "state.session");
          declareStateKey(state, "session", key);
          usesSessionState = true;
          return createSessionState(name, key, initial);
        },
        log(key) {
          requireCapability(name, entry.capabilities, "session-state", "state.log");
          declareStateKey(state, "log", key);
          usesSessionState = true;
          return createSessionLog(name, key);
        },
        agent(key, initial) {
          declareStateKey(state, "agent", key);
          const held = createAgentState(key, initial);
          state.disposers.push(() => held.reset());
          return held;
        },
      },
      services: {
        provide(service, implementation) {
          const existing = services.get(service);
          if (existing) {
            throw new PackageLoadError("service_conflict", `Service ${service} is provided by both ${existing.owner} and ${name}.`, {
              package: name,
            });
          }
          services.set(service, { owner: name, implementation });
        },
        consume: (service) => services.get(service)?.implementation as never,
        require(service) {
          if (!services.has(service)) {
            throw new PackageLoadError(
              "missing_service",
              `Package ${name} requires service ${service}, which no loaded package provides.`,
              { package: name },
            );
          }
          return services.get(service)?.implementation as never;
        },
      },
      host,
      events: { emit: (event, data) => emitPackageEvent(name, event, data) },
      status: { note: (level, message) => note(name, level, message) },
      log: { debug: logAt("debug"), info: logAt("info"), warn: logAt("warn"), error: logAt("error") },
      onDispose: (fn) => {
        state.disposers.push(fn);
      },
    };
  };

  const failSetup = (entry: Entry, error: unknown): PackageLoadError => {
    if (error instanceof PackageLoadError) return error;
    // The raw cause is not kept: a third-party error can carry a secret in any property.
    const message = redact(error instanceof Error ? error.message : String(error)).slice(0, MAX_NOTE_LENGTH);
    return new PackageLoadError("setup_failed", `Package ${entry.name} setup failed: ${message}`, { package: entry.name });
  };

  /** Reads the directories `skills.addDir` recorded, after `setup` returned. A failure fails this package's setup. */
  const readSkillDirs = async (state: State): Promise<void> => {
    if (state.skillDirs.length === 0) return;
    const read = options.readSkillDir;
    if (!read) throw new TypeError("skills.addDir needs a skill directory reader, and this loader has none");
    for (const directory of state.skillDirs.splice(0)) {
      for (const skill of await read(directory)) registerSkill(state.entry.name, skill);
    }
  };

  /** Removes contributions by id. Runs after every `setup`, so a package cannot re-add one. */
  const applyDisable = (): void => {
    const disable = hostConfig.disable;
    if (!disable) return;
    const unknown = (kind: string, id: string): PackageLoadError =>
      new PackageLoadError("unknown_disable_id", `disable.${kind} names "${id.slice(0, 64)}", which nothing loaded carries.`);
    for (const id of disableIds("tools", disable.tools)) {
      if (toolEntries.delete(id)) packageTools.unregister?.(id);
      else if (listNames(hostConfig.tools?.add).includes(id)) disabled.tools.add(id);
      // A source may supply the name later: defer it to each snapshot instead of failing the load.
      else if (toolSources.length > 0) disabled.tools.add(id);
      else throw unknown("tools", id);
    }
    for (const id of disableIds("skills", disable.skills)) {
      if (skillOwners.delete(id)) packageSkills.unregister?.(id);
      else if (listNames(hostConfig.skills?.add).includes(id)) disabled.skills.add(id);
      else throw unknown("skills", id);
    }
    for (const id of disableIds("commands", disable.commands)) {
      if (!commandEntries.delete(id)) throw unknown("commands", id);
    }
    for (const id of disableIds("hooks", disable.hooks)) {
      if (!bus.remove(id)) throw unknown("hooks", id);
    }
    for (const id of disableIds("packages", disable.packages)) {
      const isLoaded = loaded.some((e) => e.name === id);
      const isSkipped = skippedEntries.some((e) => e.name === id);
      if (!isLoaded && !isSkipped) throw unknown("packages", id);
      disabled.packages.add(id);
      for (const [toolName, entry] of [...toolEntries.entries()]) {
        if (entry.owner === id) {
          toolEntries.delete(toolName);
          packageTools.unregister?.(toolName);
        }
      }
      removeToolSources(id);
      for (const [skillName, owner] of [...skillOwners.entries()]) {
        if (owner === id) {
          skillOwners.delete(skillName);
          packageSkills.unregister?.(skillName);
        }
      }
      for (const [cmdName, entry] of [...commandEntries.entries()]) {
        if (entry.package === id) {
          commandEntries.delete(cmdName);
        }
      }
      bus.removeOwner(id);
    }
  };

  const loaded: Entry[] = [];
  try {
    // The host's own `tools.add` / `skills.add` are validated here, so a duplicate name fails the
    // load closed (the check `createSecureAgent` used to get from `createToolRegistry`).
    createToolRegistry(hostConfig.tools?.add ?? [], { duplicate: "error" });
    for (const tool of hostConfig.tools?.add ?? []) noteIgnoredSchemaKeywords("kernel", tool);
    createSkillRegistry(hostConfig.skills?.add ?? [], { duplicate: "error", maxInstructionBytes: ceilings.skillInstructionBytes });
    // 6. Run `setup` in order. Packages first, then the inline host package.
    for (const entry of ordered) {
      const state: State = { entry, disposers: [], skillDirs: [], stateKeys: new Set() };
      started.push(state);
      try {
        await entry.definition.setup(createApi(state));
        await readSkillDirs(state);
        loaded.push(entry);
      } catch (error) {
        const failure = failSetup(entry, error);
        if (!entry.optional) throw failure;
        await teardown(state);
        started.splice(started.indexOf(state), 1);
        skippedEntries.push(entry);
        note(entry.name, "warn", `skipped: ${failure.message}`);
      }
    }
    if (options.hostHooks) options.hostHooks(bus.registrar(HOST_OWNER));

    // Required services are checked after every setup, since services are provided during `setup`.
    for (const entry of loaded) {
      for (const service of entry.definition.requires?.services ?? []) {
        if (!services.has(service)) {
          throw new PackageLoadError(
            "missing_service",
            `Package ${entry.name} requires service ${service}, which no loaded package provides.`,
            {
              package: entry.name,
            },
          );
        }
      }
    }

    // 7. Resolve slot ownership, so a conflict fails the load instead of the first run.
    const assignments = (options.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    for (const slot of SLOT_NAMES) slots.resolve(slot, assignments[slot] as never);

    // 8. Apply `disable`.
    applyDisable();
    setupComplete = true;
  } catch (error) {
    await unwind();
    bus.removeOwner(HOST_OWNER);
    throw error;
  }

  const states = [...started];
  const resolvesCredentials = loaded.some((entry) => entry.capabilities.has("credentials"));
  const capabilities = new Map(loaded.map((entry) => [entry.name, entry.capabilities]));
  const describe = (entry: Entry, status: "loaded" | "skipped"): LoadedPackage => ({
    name: entry.name,
    version: entry.version,
    optional: entry.optional,
    status,
    ...(entry.definition.description === undefined ? {} : { description: entry.definition.description }),
    capabilities: [...entry.capabilities],
    config: entry.config,
    configSources: entry.configSources,
    source: entry.source ? `manifest:${entry.source.scope}` : "code",
  });
  return {
    packages: loaded.map((entry) => describe(entry, "loaded")),
    skippedPackages: skippedEntries.map((entry) => describe(entry, "skipped")),
    capabilities,
    statusNotes: () => [...notes],
    tools: () => [...toolEntries.values()],
    sourceTools: () => (disposed ? [] : snapshotSourceTools()),
    get hasToolSources() {
      return toolSources.length > 0;
    },
    sourceToolOwner: (tool) => sourceOwners.get(tool),
    skills: () => packageSkills.list(),
    skillEntries: () => packageSkills.list().map((skill) => ({ owner: skillOwners.get(skill.name) ?? "", skill })),
    provider: (id) => providerEntries.get(id)?.provider,
    providers: () => [...[...providerEntries.values()].map((entry) => ({ owner: entry.owner, provider: entry.provider }))],
    resolveProvider,
    generateFor,
    describeModel,
    kernelNote: (level, message) => note(KERNEL_OWNER, level, message),
    commands: () => [...commandEntries.values()],
    disabled,
    hostFor,
    resolvesCredentials,
    get usesSessionState() {
      return usesSessionState;
    },
    redactor: (base) => (resolvesCredentials ? { redact: <T>(value: T): T => redactSecrets(base?.redact(value) ?? value, secrets) } : base),
    async runCommand(name, args, context) {
      const entry = commandEntries.get(name);
      if (!entry) throw new PackageLoadError("unknown_command", `Unknown command: ${String(name).slice(0, 64)}.`);
      const result = validateJsonSchema(entry.command.args ?? { type: "object" }, args ?? {});
      if (!result.ok) {
        const first = result.errors[0];
        throw new PackageLoadError(
          "command_args_invalid",
          `Command ${name} arguments are invalid: ${first?.path ?? "/"} ${first?.message ?? ""}`.trim(),
          {
            package: entry.package,
            ...(first?.path ? { path: first.path } : {}),
          },
        );
      }
      return entry.command.run(result.value as JsonObject, {
        ...(context.session ? { session: context.session } : {}),
        host: hostFor(entry.package, context.session?.id),
        agent: context.agent,
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      bus.removeOwner(HOST_OWNER);
      for (const state of [...states].reverse()) await teardown(state);
    },
  };
}
