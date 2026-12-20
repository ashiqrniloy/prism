import type {
  JsonValue,
  ModelConfig,
  ModelRef,
  ModelSpec,
  ProviderEvent,
  ProviderRequest,
  ResolvedAgentCeilings,
  Secret,
} from "../contracts.js";
import { assertDecisionRequest, type DecisionRequest, DecisionsError, modelSupportsDecisions } from "../contracts-core/decisions.js";
import { EmbeddingsError, modelSupportsEmbeddings } from "../contracts-core/embeddings.js";
import type { HookBus } from "../hooks/index.js";
import type { HostPort, Logger } from "../host/types.js";
import { cloneJson, deepFreeze } from "../json-safe.js";
import { parseModelRef } from "../models/ref.js";
import { packageCallSeamOf } from "../package-call-seam.js";
import { createAgentState, createSessionLog, createSessionState } from "../session/state.js";
import { SLOT_NAMES, type SlotRegistry } from "../slots/index.js";
import type { CredentialCaller, ModelCallOptions, ModelClient, PackageAPI, PackageInstance, PackageSource, SlotRegistrar } from "./api.js";
import { type Capability, requireCapability } from "./capabilities.js";
import type { CredentialAccess } from "./credential-callers.js";
import { PackageLoadError } from "./errors.js";
import { declareStateKey, type Entry, HOST_OWNER, type LoadPackagesOptions, type NoteFn, type State } from "./loader-types.js";
import type { ProviderRegistry } from "./provider-registry.js";
import type { Registrations } from "./registrations.js";
import { toJsonValue } from "./schema.js";

const MAX_EVENT_NAME = 128;

/** Everything a package's `PackageAPI` reaches. The loader builds one and passes it to every `createPackageApi`. */
export interface PackageApiContext {
  readonly bus: HookBus;
  readonly slots: SlotRegistry;
  readonly ceilings: Readonly<ResolvedAgentCeilings>;
  /** The agent's configured model: the default ref for `models.*`. */
  readonly hostModel: ModelRef | undefined;
  readonly logger: Logger | undefined;
  readonly registry: LoadPackagesOptions["registry"];
  readonly redact: (text: string) => string;
  readonly redactValue: <T>(value: T) => T;
  readonly note: NoteFn;
  readonly hostFor: (owner: string, sessionId?: string) => HostPort;
  readonly setupComplete: () => boolean;
  /** Packages whose `setup` returned, in load order. Read live. */
  readonly loaded: readonly Entry[];
  readonly disabledPackages: ReadonlySet<string>;
  readonly registrations: Pick<Registrations, "registerTool" | "registerSkill" | "registerCommand" | "toolEntries">;
  readonly toolSources: {
    register(owner: string, list: () => readonly import("../contracts.js").ToolDefinition[]): void;
    owner(tool: string): string | undefined;
  };
  readonly providers: ProviderRegistry;
  readonly credentials: CredentialAccess;
  readonly generate: (
    owner: string,
    model: ModelSpec,
    request: Omit<ProviderRequest, "model">,
    callOptions: ModelCallOptions | undefined,
  ) => AsyncGenerator<ProviderEvent>;
  readonly services: Map<string, { readonly owner: string; readonly implementation: unknown }>;
  /** Called when a package declares session state, so sessions read their branch before use. */
  readonly markSessionState: () => void;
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

function assertReadable(ctx: PackageApiContext, pkg: string, member: string): void {
  if (!ctx.setupComplete()) {
    throw new PackageLoadError("state_not_ready", `Cannot call ${member} during setup.`, { package: pkg });
  }
}

function slotRegistrar(ctx: PackageApiContext, entry: Entry): SlotRegistrar {
  return Object.fromEntries(
    SLOT_NAMES.map((slot) => [
      slot,
      {
        provide(implementation: unknown) {
          requireCapability(entry.name, entry.capabilities, `slot:${slot}` as Capability, `slots.${slot}.provide`);
          ctx.slots.provide(slot, entry.name, implementation as never);
        },
        get default() {
          return ctx.slots.default(slot);
        },
      },
    ]),
  ) as unknown as SlotRegistrar;
}

function packagesMember(ctx: PackageApiContext, entry: Entry): PackageAPI<any>["packages"] {
  const name = entry.name;
  return {
    instances(names: readonly string[]): readonly PackageInstance[] {
      if (!ctx.setupComplete()) {
        throw new PackageLoadError("state_not_ready", "Cannot query package instances during setup.", { package: name });
      }
      for (const reqName of names) {
        if (reqName === name) {
          throw new PackageLoadError("self_instance", `Package ${name} cannot query its own instance.`, { package: name });
        }
        if (ctx.disabledPackages.has(reqName)) {
          throw new PackageLoadError("package_disabled", `Package ${reqName} is disabled.`, { package: name });
        }
        if (!ctx.loaded.some((e) => e.name === reqName)) {
          throw new PackageLoadError("unknown_package", `Package ${reqName} is not loaded.`, { package: name });
        }
      }
      const readsConfig = entry.capabilities.has("packages");
      const result: PackageInstance[] = [];
      for (const e of ctx.loaded) {
        if (!names.includes(e.name)) continue;
        result.push(
          // A detached, deep-frozen copy: the caller can never write the loader's entry. Config (secret
          // fields hold their refs) is shown only to a package that declared `packages`.
          Object.freeze({
            definition: e.definition,
            config: readsConfig ? deepFreeze(cloneJson(e.config)) : undefined,
            optional: e.optional,
            ...(e.source ? { source: deepFreeze(cloneJson(e.source as unknown as JsonValue)) as unknown as PackageSource } : {}),
          }),
        );
      }
      return Object.freeze(result);
    },
  };
}

function modelsMember(ctx: PackageApiContext, entry: Entry): PackageAPI<any>["models"] {
  const name = entry.name;
  const { providers } = ctx;
  return {
    client(ref?: ModelRef): ModelClient {
      requireCapability(name, entry.capabilities, "models", "models.client");
      const configured = ref ?? ctx.hostModel;
      if (!configured) throw new TypeError("models.client needs a model reference: the agent has none configured");
      const model = providers.clientModel(parseModelRef(configured));
      let resolved: Promise<ModelSpec> | undefined;
      const resolve = (): Promise<ModelSpec> => {
        resolved ??= providers.describeModel(model);
        return resolved;
      };
      return {
        model,
        resolve,
        generate: (request, callOptions) =>
          (async function* () {
            yield* ctx.generate(name, await resolve(), request, callOptions);
          })(),
      };
    },
    embeddings(ref?: ModelRef) {
      requireCapability(name, entry.capabilities, "models", "models.embeddings");
      const configured = ref ?? ctx.hostModel;
      if (!configured) throw new TypeError("models.embeddings needs a model reference: the agent has none configured");
      const model = parseModelRef(configured);
      const provider = providers.resolveProvider(model);
      if (!modelSupportsEmbeddings(model.capabilities) || !provider.embeddings) {
        throw new EmbeddingsError("unsupported_model", `Model ${model.provider}/${model.model} does not declare the embeddings capability`);
      }
      return provider.embeddings();
    },
    decisions(ref?: ModelRef) {
      requireCapability(name, entry.capabilities, "models", "models.decisions");
      const configured = ref ?? ctx.hostModel;
      if (!configured) throw new TypeError("models.decisions needs a model reference: the agent has none configured");
      const model = parseModelRef(configured);
      const provider = providers.resolveProvider(model);
      // A string ref carries no capabilities; the adapter then gates its own model. A declared set without
      // the flag fails fast here.
      if (!provider.decisions || (model.capabilities !== undefined && !modelSupportsDecisions(model.capabilities))) {
        throw new DecisionsError("unsupported_model", `Model ${model.provider}/${model.model} does not declare the decisions capability`);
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
  };
}

function credentialsMember(ctx: PackageApiContext, entry: Entry): PackageAPI<any>["credentials"] {
  const name = entry.name;
  const { credentials } = ctx;
  return {
    async resolve(ref: string, caller?: CredentialCaller) {
      requireCapability(name, entry.capabilities, "credentials", "credentials.resolve");
      return credentials.resolve(ref, credentials.callerContext(caller, name));
    },
    ...(entry.capabilities.has("credentials:write")
      ? {
          async store(ref: string, secret: Secret, caller?: CredentialCaller) {
            requireCapability(name, entry.capabilities, "credentials", "credentials.store");
            requireCapability(name, entry.capabilities, "credentials:write", "credentials.store");
            await credentials.write(name, "store", ref, secret, caller);
          },
          async delete(ref: string, caller?: CredentialCaller) {
            requireCapability(name, entry.capabilities, "credentials", "credentials.delete");
            requireCapability(name, entry.capabilities, "credentials:write", "credentials.delete");
            await credentials.write(name, "delete", ref, undefined, caller);
          },
        }
      : {}),
  };
}

function stateMember(ctx: PackageApiContext, state: State): PackageAPI<any>["state"] {
  const { entry } = state;
  const name = entry.name;
  return {
    session(key, initial) {
      requireCapability(name, entry.capabilities, "session-state", "state.session");
      declareStateKey(state, "session", key);
      ctx.markSessionState();
      return createSessionState(name, key, initial);
    },
    log(key) {
      requireCapability(name, entry.capabilities, "session-state", "state.log");
      declareStateKey(state, "log", key);
      ctx.markSessionState();
      return createSessionLog(name, key);
    },
    agent(key, initial) {
      declareStateKey(state, "agent", key);
      const held = createAgentState(key, initial);
      state.disposers.push(() => held.reset());
      return held;
    },
  };
}

function servicesMember(ctx: PackageApiContext, name: string): PackageAPI<any>["services"] {
  const { services } = ctx;
  return {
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
        throw new PackageLoadError("missing_service", `Package ${name} requires service ${service}, which no loaded package provides.`, {
          package: name,
        });
      }
      return services.get(service)?.implementation as never;
    },
  };
}

function emitPackageEvent(ctx: PackageApiContext, owner: string, name: string, data: JsonValue): void {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_EVENT_NAME) {
    throw new TypeError(`package event name must be 1-${MAX_EVENT_NAME} characters`);
  }
  const json = toJsonValue(data);
  if ("error" in json) throw new TypeError(`package event data ${json.error.message}`);
  // Outside a run there is no session redactor, so redact with the agent's own.
  ctx.bus.observe("package.event", {
    type: "package.event",
    sessionId: "",
    runId: "",
    package: owner,
    name,
    data: ctx.redactValue(json.value),
  });
}

/** The `PackageAPI` one package's `setup` receives. Capability checks sit in each member. */
export function createPackageApi(state: State, ctx: PackageApiContext): PackageAPI<any> {
  const { entry } = state;
  const name = entry.name;
  const { registrations, registry } = ctx;
  const logAt =
    (level: keyof Logger) =>
    (message: string, data?: Readonly<Record<string, unknown>>): void => {
      ctx.logger?.[level](ctx.redact(String(message)), { ...(data === undefined ? {} : ctx.redactValue(data)), package: name });
    };
  return {
    name,
    config: deepFreeze(cloneJson(entry.config)),
    configSources: entry.configSources,
    ceilings: ctx.ceilings,
    packages: packagesMember(ctx, entry),
    hooks: ctx.bus.registrar(name),
    slots: slotRegistrar(ctx, entry),
    tools: {
      register: (tool, toolOptions) => registrations.registerTool(name, tool, toolOptions?.when),
      source: (list) => ctx.toolSources.register(name, list),
      list: () => {
        assertReadable(ctx, name, "tools.list");
        return Object.freeze(
          (registry?.tools() ?? []).map((tool) =>
            Object.freeze({
              ...tool,
              package: registrations.toolEntries.get(tool.name)?.owner ?? ctx.toolSources.owner(tool.name) ?? HOST_OWNER,
            }),
          ),
        );
      },
    },
    sessions: {
      async open(openOptions) {
        requireCapability(name, entry.capabilities, "sessions", "sessions.open");
        assertReadable(ctx, name, "sessions.open");
        const open = registry?.openSession;
        if (!open) throw new PackageLoadError("state_not_ready", "sessions.open has no agent to open a session on.", { package: name });
        return open(openOptions);
      },
    },
    skills: {
      register: (skill) => registrations.registerSkill(name, skill),
      list: () => {
        assertReadable(ctx, name, "skills.list");
        return Object.freeze((registry?.skills() ?? []).map((skill) => Object.freeze({ ...skill })));
      },
      get: (skillName) => {
        assertReadable(ctx, name, "skills.get");
        const found = registry?.skills().find((skill) => skill.name === skillName);
        return found === undefined ? undefined : Object.freeze({ ...found });
      },
      addDir(path) {
        if (typeof path !== "string" || path.length === 0) throw new TypeError("skills.addDir requires a directory path");
        state.skillDirs.push(path);
      },
    },
    providers: { register: (provider) => ctx.providers.register(name, provider) },
    commands: { register: (command) => registrations.registerCommand(name, command) },
    models: modelsMember(ctx, entry),
    credentials: credentialsMember(ctx, entry),
    state: stateMember(ctx, state),
    services: servicesMember(ctx, name),
    host: ctx.hostFor(name),
    events: { emit: (event, data) => emitPackageEvent(ctx, name, event, data) },
    status: { note: (level, message) => ctx.note(name, level, message) },
    log: { debug: logAt("debug"), info: logAt("info"), warn: logAt("warn"), error: logAt("error") },
    onDispose: (fn) => {
      state.disposers.push(fn);
    },
  };
}
