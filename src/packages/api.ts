import type {
  Agent,
  DecisionsClient,
  EmbeddingsProvider,
  JsonObject,
  JsonValue,
  ModelConfig,
  ModelProvider,
  ModelRef,
  ProviderEvent,
  ProviderRequest,
  OwnershipScope,
  ResolvedAgentCeilings,
  Secret,
  Session,
  SessionActor,
  SessionSeedEntry,
  Skill,
  ToolDefinition,
} from "../contracts.js";
import type { HookRegistrar } from "../hooks/index.js";
import type { HostPort, Logger } from "../host/types.js";
import type { AgentState, SessionLog, SessionState } from "../session/state.js";
import type { SessionContext } from "../session-context.js";
import type { SlotContracts, SlotName } from "../slots/index.js";
import type { Capability } from "./capabilities.js";
import type { PackageConfigSource } from "./config.js";
import type { JsonSchema } from "./schema.js";

/** A slot a package can claim: `prism.slots.loop.provide(impl)`. Needs `"slot:<name>"`. */
export interface SlotRegistrarEntry<N extends SlotName> {
  /** Claims the slot under this package's name. Two claimants fail closed until the host assigns an owner. */
  provide(implementation: SlotContracts[N]): void;
  /** The kernel default, for delegation. */
  readonly default: SlotContracts[N];
}

export type SlotRegistrar = { readonly [N in SlotName]: SlotRegistrarEntry<N> };

/** Options for `tools.register`. */
export interface PackageToolOptions {
  /**
   * Per-turn visibility. Evaluated once per turn for this tool, so it must be synchronous and cheap. A
   * hidden tool is neither advertised nor callable, and a throwing predicate hides it (fail closed).
   */
  readonly when?: (session: SessionContext) => boolean;
}

/** What a command's `run` receives. `session` is bound to the command's owning package. */
export interface PackageCommandContext {
  readonly session?: SessionContext;
  /** Same `host-ui` capability check as `PackageAPI.host`; requests carry the owning package's name. */
  readonly host: HostPort;
  readonly agent: Agent;
}

/** A command a package contributes (roadmap §2.6). Replaces the retired 0.12 command shape. */
export interface PackageCommand {
  readonly name: string;
  readonly description: string;
  /** Validated with the kernel's JSON Schema subset before `run`. Defaults to no arguments. */
  readonly args?: JsonSchema;
  run(args: JsonObject, context: PackageCommandContext): unknown | Promise<unknown>;
}

/** What `agent.commands.list()` returns. */
export interface PackageCommandInfo {
  readonly name: string;
  readonly description: string;
  readonly package: string;
}

/** Options of one {@link ModelClient.generate} call. */
export interface ModelCallOptions {
  /**
   * The session this call belongs to, normally the one a hook, tool or command handler received. With it the call
   * runs `model.request` and `model.call` on that session's hook bus, is reported on its event stream, and, while the
   * session has an active run, is charged to that run's token and cost limits, usage and ledger. Without it the hooks
   * still run (on the agent's bus) and nothing is charged to a run.
   */
  readonly session?: SessionContext;
}

/** A model call a package makes (a compactor's summary, a classifier), inside a run or outside one. */
export interface ModelClient {
  /** The model as the ref gave it (the agent's configured model object when the ref names that model). */
  readonly model: ModelConfig;
  /**
   * The model filled in from its provider's own description (`ModelProvider.models()`): `limits`, `capabilities`,
   * `compat` and the rest of the matching entry, with every field the ref sets winning. Without a matching entry it
   * answers `model`; it never rejects. Read once per provider per agent. Optional, so a hand-built client stays valid.
   */
  resolve?(): Promise<ModelConfig>;
  /**
   * Streams one provider turn with the resolved model. Resolves the provider on first use, so providers loaded later
   * are visible.
   */
  generate(request: Omit<ProviderRequest, "model">, options?: ModelCallOptions): AsyncIterable<ProviderEvent>;
}

/** A tool as `PackageAPI.tools.list()` returns it: the definition plus the package that registered it. */
export type PackageToolListing = Readonly<ToolDefinition> & {
  /** The registering package's name, or `host` for the host's own tools (as `agent.tools` reports it). */
  readonly package: string;
};

/** Options of {@link PackageAPI.sessions}`.open`. */
export interface PackageSessionOpenOptions {
  /**
   * The session the child belongs to: `sessionId` must name a session of this agent that is open now (usually the
   * `context.sessionId` of the tool call opening it). `delegationId` and `workflowRunId` are recorded with the link.
   */
  readonly parent: { readonly sessionId: string; readonly delegationId?: string; readonly workflowRunId?: string };
  readonly actor?: SessionActor;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Narrows the parent session's ownership scope; a field that changes it throws `OwnershipScopeError`. */
  readonly ownership?: OwnershipScope;
  /** Conversation the child starts with, appended after its links entry (at most `MAX_SESSION_SEED_ENTRIES`). */
  readonly seed?: readonly SessionSeedEntry[];
  /**
   * Reopens a stored child instead of opening a new one: the session must exist in the agent's store, in the parent's
   * scope, and its links must name `parent.sessionId`; otherwise the open throws. The child already open under that
   * parent is returned as is. Not allowed with `seed`, `actor` or `metadata`, which only a new session records.
   */
  readonly id?: string;
}

/** What a package gets in `setup` (roadmap §2.6). */
export interface PackageAPI<C = Readonly<Record<string, never>>> {
  readonly name: string;
  /** Defaults ← manifest layer ← `AgentConfig.packageConfig`, validated, deeply frozen, and private to this package. */
  readonly config: C;
  /** Where each top-level config key came from. Frozen, key names only. */
  readonly configSources: Readonly<Record<string, PackageConfigSource>>;
  /**
   * The agent's resolved process-safety ceilings (`AgentConfig.ceilings`, plan 239 Task 4). Frozen and
   * read-only: a package bounds its own work by them (for example skill file bytes) and can never raise one.
   */
  readonly ceilings: Readonly<ResolvedAgentCeilings>;
  /** Loaded package inspection and dependency instances. */
  readonly packages: {
    /** Returns named loaded packages as PackageInstances in load order. Throws state_not_ready during setup. */
    instances(names: readonly string[]): readonly PackageInstance[];
  };
  /** Registers hooks under this package's name. The owner is bound by the loader, never chosen here. */
  readonly hooks: HookRegistrar;
  readonly slots: SlotRegistrar;
  readonly tools: {
    /** A name taken by another package, the host, or the kernel gives `tool_conflict`. */
    register(tool: ToolDefinition, options?: PackageToolOptions): void;
    /**
     * Registers, during `setup`, a function that answers this package's current tools. The kernel calls it once per
     * run, when the run snapshots its tools, so the set can change between runs (an MCP server's live list) and a
     * run keeps the set it started with. It must be synchronous and cheap. Each tool is checked like `register`: a
     * tool that is invalid or whose name is taken (a registered tool, a host tool, a reserved name, or an earlier
     * source's tool) is dropped with one `warn` status note, and a source that throws adds nothing that run. Source
     * tools are owned by this package, pass the same `tool.call` gate, and stay out of the durable-run fingerprint.
     */
    source(list: () => readonly ToolDefinition[]): void;
    /**
     * The agent's effective tools: the host's, the kernel's, every package's, and what tool sources answer now,
     * minus `AgentConfig.disable`.
     * Read-only frozen copies, in registration order, each naming its registering `package`. It lists every
     * registered tool, not the session-conditional subset (`PackageToolOptions.when`). Throws `state_not_ready`
     * during `setup`.
     */
    list(): readonly PackageToolListing[];
  };
  /** Needs `"sessions"`. */
  readonly sessions: {
    /**
     * Opens a child session on this agent, linked to an open parent session (`SessionLinks`, one level deeper). The
     * child inherits the parent's ownership scope and closes when the parent closes. It runs under this agent's
     * hooks, packages and store, so `agent.sessions.list({ parentSessionId })` lists it. Throws `state_not_ready`
     * during `setup`.
     */
    open(options: PackageSessionOpenOptions): Promise<Session>;
  };
  readonly skills: {
    /** A name taken by another package or the host gives `skill_conflict`. */
    register(skill: Skill): void;
    /** The agent's effective skills (host and packages, minus `disable`) as frozen copies. Throws `state_not_ready` during `setup`. */
    list(): readonly Skill[];
    /** One effective skill by name, or `undefined` when absent or disabled. Throws `state_not_ready` during `setup`. */
    get(name: string): Skill | undefined;
    /** Reads `<dir>/<name>/SKILL.md` after `setup` returns, so a read failure fails this package's setup. */
    addDir(path: string): void;
  };
  readonly providers: {
    /** Selected by `AgentConfig.model.provider`, A duplicate id gives `provider_conflict`. */
    register(provider: ModelProvider): void;
  };
  readonly commands: {
    /** A name taken by another package gives `command_conflict`. */
    register(command: PackageCommand): void;
  };
  /** Needs `"models"`. */
  readonly models: {
    /** A client over the agent's provider resolution. `ref` defaults to `AgentConfig.model`. */
    client(ref?: ModelRef): ModelClient;
    /**
     * The configured model's embeddings adapter, over the same provider resolution as `client`.
     * Needs `"models"`; `ref` defaults to `AgentConfig.model`. Throws `EmbeddingsError` when the
     * model declares no `capabilities.embeddings` or the provider registers no adapter.
     */
    embeddings(ref?: ModelRef): EmbeddingsProvider;
    /**
     * The configured model's decisions adapter, over the same provider resolution as `client`.
     * Needs `"models"`; `ref` defaults to `AgentConfig.model`, and the returned adapter has the model
     * id already bound. Throws `DecisionsError` when the model declares no `capabilities.decisions`
     * or the provider registers no adapter.
     */
    decisions(ref?: ModelRef): DecisionsClient;
  };
  /** Needs `"credentials"`. */
  readonly credentials: {
    /**
     * Resolves a `env:`/`keyring:` ref through the `credentials` slot. The value joins the agent's secret
     * set, so it is redacted from events, notes, logs, and errors from then on.
     */
    resolve(ref: string): Promise<Secret | undefined>;
    /**
     * The same, for a model call: pass the `request` the provider's `generate` received (or a spread copy). When the
     * kernel built it, the slot's `CredentialContext` carries its `sessionId` and `principal`. An object a package
     * built gives the context only the package, so a package cannot name a session or principal.
     */
    resolve(ref: string, request: ProviderRequest | undefined): Promise<Secret | undefined>;
    /**
     * Writes a ref through the `credentials` slot, for a package that declares `credentials:write` as
     * well as `credentials`; without that capability both members are `undefined` rather than throwing.
     * `env:` refs are never writable, and a slot without `store` fails closed. The written value joins
     * the agent's secret set, so it is redacted from then on. Pass the `request` a model call is serving (as for
     * `resolve`) and the slot's `CredentialContext` names its `sessionId` and `principal` when the kernel built it, so a
     * slot that keeps one record per principal writes it back for the principal it was read for. Without a request, or
     * with an object a package built, the context names only the package.
     */
    store?(ref: string, secret: Secret, request?: ProviderRequest): Promise<void>;
    /** Deletes a stored ref through the slot. Same gates, refs and `request` context as `store`. */
    delete?(ref: string, request?: ProviderRequest): Promise<void>;
  };
  readonly state: {
    /**
     * A value per session, kept in `package_state` entries on the session's branch: restored when the
     * session reads its branch, and carried by `fork()` and `clone()`. Needs `"session-state"`. Each `set`
     * is one store entry (and counts toward compaction thresholds), so write on change, not per event.
     */
    session<T extends JsonValue>(key: string, initial: T): SessionState<T>;
    /**
     * An append-only record log per session, kept in `package_state` entries on the session's branch:
     * restored when the session reads its branch, and carried by `fork()` and `clone()`. Needs
     * `"session-state"`. Each `append` is one store entry (and counts toward compaction thresholds), so
     * write on change, not per event. `entries(session)` is synchronous and returns the branch's order.
     */
    log<T extends JsonValue>(key: string): SessionLog<T>;
    /** Process memory for the agent's lifetime, reset to `initial` when this package is disposed. */
    agent<T>(key: string, initial: T): AgentState<T>;
  };
  readonly services: {
    /** A duplicate name gives `service_conflict`. */
    provide<T>(name: string, implementation: T): void;
    /** `undefined` when absent. Resolved at call time, so a package loaded later is visible. */
    consume<T>(name: string): T | undefined;
    /** Throws `missing_service` when absent. */
    require<T>(name: string): T;
  };
  /** `host.ui` needs `"host-ui"` and answers `unavailable` without a UI. Requests carry this package's name. */
  readonly host: HostPort;
  /** Emits a `package.event` namespaced by this package. Data must be JSON and is redacted. */
  readonly events: { emit(name: string, data: JsonValue): void };
  /** Shown in `inspect()`. A package that cannot operate registers nothing and notes why instead of throwing. */
  readonly status: { note(level: "info" | "warn", message: string): void };
  /** The host's logger, redacted, or a no-op. */
  readonly log: Logger;
  /** Runs when the agent is disposed or this package is unwound, in reverse order of registration. */
  onDispose(fn: () => void | Promise<void>): void;
}

export interface PackageRequires {
  /** Kernel API level this package targets. Required; must be in the kernel's `SUPPORTED_API_LEVELS`. */
  readonly api: number;
  /** Optional minimum kernel version, for a package that needs a fix from a specific release. */
  readonly prism?: string;
  /** Packages that must be loaded, with a version range. They load first. */
  readonly packages?: Readonly<Record<string, string>>;
  /** Services some loaded package must provide. Checked after every `setup` has run. */
  readonly services?: readonly string[];
}

export interface PackageDefinitionInput<C = Readonly<Record<string, never>>> {
  /** npm name; the package id everywhere. `host` and `kernel` are reserved. */
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly requires?: PackageRequires;
  readonly capabilities?: readonly Capability[];
  /**
   * Narrows `capabilities` for one instance from its validated config (with defaults applied): a package whose parts
   * a host can turn off declares only what the enabled parts use. The result must be a subset of `capabilities`, the
   * set a manifest records and consents to; anything else, or a throw, fails the load with `definition_invalid`.
   */
  capabilitiesFor?(config: C): readonly Capability[];
  readonly config?: JsonSchema;
  setup(prism: PackageAPI<C>): void | Promise<void>;
}

export interface PackageInstanceOptions {
  /** A `setup` failure skips this instance and records a status note instead of failing the load. */
  readonly optional?: boolean;
}

/** Where an instance came from when `@arnilo/prism/manifest` built it. Code instances carry none. */
export interface PackageSource {
  readonly kind: "manifest";
  readonly scope: "user" | "project";
  /** Slots the manifest assigns to this package. `AgentConfig.slots` overrides them per slot. */
  readonly assigns?: readonly SlotName[];
  /** Per-key scope provenance for manifest keys. */
  readonly scopes?: Readonly<Record<string, "user" | "project">>;
}

/** A definition bound to its config. Pass it in `AgentConfig.packages`. */
export interface PackageInstance {
  readonly definition: PackageDefinition<any>;
  readonly config: Readonly<Record<string, unknown>> | undefined;
  readonly optional: boolean;
  /** Set by `loadManifest`. Its config is the `manifest` layer; a code instance's config is the `code` layer. */
  readonly source?: PackageSource;
}

/** Callable: `coding({ root })` returns a {@link PackageInstance}. Passing the bare definition means defaults. */
export interface PackageDefinition<C = Readonly<Record<string, never>>> extends Readonly<Omit<PackageDefinitionInput<C>, "setup">> {
  (config?: Partial<C>, options?: PackageInstanceOptions): PackageInstance;
  setup(prism: PackageAPI<C>): void | Promise<void>;
}

/** An entry in `AgentConfig.packages`. */
export type PackageInput = PackageDefinition<any> | PackageInstance;
