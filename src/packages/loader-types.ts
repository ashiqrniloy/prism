import type {
  AgentConfig,
  AgentEvent,
  CredentialContext,
  JsonObject,
  ModelConfig,
  ModelCost,
  ModelProvider,
  ModelSpec,
  ProviderEvent,
  ProviderRequest,
  ResolvedAgentCeilings,
  Skill,
  ToolDefinition,
} from "../contracts.js";
import type { HookBus, HookRegistrar } from "../hooks/index.js";
import type { HostPort } from "../host/types.js";
import type { SecretRedactor } from "../redaction.js";
import type { SessionContext } from "../session-context.js";
import type { SlotAssignments, SlotRegistry } from "../slots/index.js";
import type { PackageCommand, PackageCommandInfo } from "./api.js";
import type { Capability } from "./capabilities.js";
import type { PackageConfigSource } from "./config.js";
import type { NormalizedPackage } from "./define.js";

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
   * The host's own contributions and overrides: collision checks for tools and skills, `disable`, pricing, and the
   * provider resolution `models.client` shares with sessions. Never mutated.
   */
  readonly hostConfig?: Partial<Pick<AgentConfig, "model" | "tools" | "skills" | "retry" | "disable" | "costCatalog">>;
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
  /**
   * `skipped`: an `optional` instance whose `setup` threw. Its contributions were unwound.
   * `disabled`: named in `disable.packages`; its `setup` never ran.
   */
  readonly status: "loaded" | "skipped" | "disabled";
  readonly description?: string;
  readonly capabilities: readonly Capability[];
  readonly config: JsonObject;
  readonly configSources: Readonly<Record<string, PackageConfigSource>>;
  /** `code` for a package the host listed, `manifest:<scope>` for one `loadManifest` built. */
  readonly source: "code" | "manifest:user" | "manifest:project";
}

/** Who a provider request is for, as the kernel knows it. Both opaque; the principal is host-asserted. */
export type CallerIdentity = Omit<CredentialContext, "package">;

export interface LoadedPackages {
  /** Packages in load order. The inline host package is not listed. */
  readonly packages: readonly LoadedPackage[];
  /** `optional` instances that were skipped, in load order. They hold no contribution. */
  readonly skippedPackages: readonly LoadedPackage[];
  /** Instances `disable.packages` named, in listing order. Their `setup` never ran. */
  readonly disabledPackages: readonly LoadedPackage[];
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
  generateFor(provider: ModelProvider, request: ProviderRequest, caller: CallerIdentity): AsyncIterable<ProviderEvent>;
  /**
   * Kernel-internal seam: runs a provider's `countTokens` with the same caller token `generateFor` stamps, so the
   * credential resolve sees the same caller. The wait ends, and the token is revoked, when `request.signal` aborts.
   */
  countTokensFor(provider: ModelProvider, request: ProviderRequest, caller: CallerIdentity): Promise<{ readonly inputTokens: number }>;
  /** Binds the final tool context for the duration of trusted execution. */
  markCredentialCaller(key: object, caller: CallerIdentity): () => void;
  /**
   * Kernel-internal seam (plan 229 Task 4): `spec` filled in from its provider's catalog, read at most once per
   * provider per agent. No entry, or no catalog, answers `spec` as given. Never called during `createAgent`.
   */
  describeModel(spec: ModelSpec): Promise<ModelSpec>;
  /**
   * Kernel-internal seam: the cost `model`'s provider lists for it, for pricing usage only. Bounded in time and never
   * rejects: a slow or failing catalog answers `undefined`.
   */
  catalogCost(model: ModelConfig): Promise<ModelCost | undefined>;
  /** Kernel-internal seam: records a status note under the `kernel` owner on the `package.status` channel. */
  kernelNote(level: "info" | "warn", message: string): void;
  /** Commands packages registered, after `disable`. */
  commands(): readonly PackageCommandEntry[];
  /** Host tool and skill names `disable` removed (filtered from every view), and the packages it kept from loading. */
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

export const HOST_OWNER = "host";
export const KERNEL_OWNER = "kernel";
export const MAX_STATUS_NOTES = 200;
export const MAX_NOTE_LENGTH = 1024;

/** Records a status note under `owner` on the `package.status` channel. */
export type NoteFn = (owner: string, level: "info" | "warn", message: string) => void;

export interface Entry extends NormalizedPackage {
  readonly name: string;
  readonly version: string;
  readonly capabilities: ReadonlySet<Capability>;
  readonly config: JsonObject;
  readonly configSources: Readonly<Record<string, PackageConfigSource>>;
}

export interface State {
  readonly entry: Entry;
  readonly disposers: (() => void | Promise<void>)[];
  readonly skillDirs: string[];
  /** `state.session` / `state.agent` keys this package declared, so a key is declared once. */
  readonly stateKeys: Set<string>;
}

/** A package declares each state key once per scope: a second declaration is a bug, not a lookup. */
export function declareStateKey(state: State, kind: "session" | "log" | "agent", key: string): void {
  const id = `${kind}:${key}`;
  if (state.stateKeys.has(id))
    throw new TypeError(`state.${kind}("${String(key).slice(0, 64)}") was declared twice by ${state.entry.name}`);
  state.stateKeys.add(id);
}

export function listNames(
  value: { list(): readonly { readonly name: string }[] } | readonly { readonly name: string }[] | undefined,
): string[] {
  if (!value) return [];
  return (("list" in value ? value.list() : value) as readonly { readonly name: string }[]).map((item) => item.name);
}
