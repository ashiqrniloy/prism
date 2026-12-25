import type { JsonObject, Skill } from "../contracts.js";
import { cloneJson, deepFreeze } from "../json-safe.js";
import { BUILTIN_PROVIDER_ID, createBuiltinProvider } from "../models/builtin.js";
import { errorToErrorInfo, redactSecrets } from "../redaction.js";
import { resolveCeilings } from "../run-limits.js";
import { createSkillRegistry } from "../skills.js";
import { SLOT_NAMES, type SlotName } from "../slots/index.js";
import { createToolRegistry } from "../tools.js";
import { SUPPORTED_API_LEVELS } from "../version.js";
import type { PackageDefinition } from "./api.js";
import type { Capability } from "./capabilities.js";
import { resolvePackageConfig } from "./config.js";
import { createCredentialAccess } from "./credential-callers.js";
import { normalizePackageInput } from "./define.js";
import { applyDisable, disableIds } from "./disable.js";
import { PackageLoadError } from "./errors.js";
import { createHostFor } from "./host-port.js";
import {
  type Entry,
  HOST_OWNER,
  KERNEL_OWNER,
  type LoadedPackage,
  type LoadedPackages,
  type LoadPackagesOptions,
  listNames,
  MAX_NOTE_LENGTH,
  MAX_STATUS_NOTES,
  type PackageStatusNote,
  type State,
} from "./loader-types.js";
import { createPackageApi, type PackageApiContext } from "./package-api.js";
import { decidePackageCall, generatePackageCall } from "./package-call.js";
import { createProviderRegistry } from "./provider-registry.js";
import { createRegistrations } from "./registrations.js";
import { validateJsonSchema } from "./schema.js";
import { parseRange, parseVersion, satisfies } from "./semver.js";
import { createToolSources } from "./tool-sources.js";

export type {
  LoadedPackage,
  LoadedPackages,
  LoadPackagesOptions,
  PackageCommandEntry,
  PackageStatusNote,
  PackageToolEntry,
} from "./loader-types.js";
export { RESERVED_TOOL_NAMES } from "./registrations.js";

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

/** Step 1: the normalized inputs, each name once, and every `packageConfig` key naming one of them. */
function resolveInputs(options: LoadPackagesOptions) {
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
  return { entries, seen };
}

/** Step 5: every package's `requires` (kernel API level, kernel range, and package ranges) against what loads. */
function checkRequires(ordered: readonly Entry[], entries: readonly Entry[], kernelVersion: string): void {
  const kernel = parseVersion(kernelVersion);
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
      throw new PackageLoadError("kernel_range", `Package ${entry.name} requires kernel ${requires.prism}, but this is ${kernelVersion}.`, {
        package: entry.name,
      });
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
}

/** Required services are checked after every setup, since services are provided during `setup`. */
function checkServices(loaded: readonly Entry[], services: ReadonlyMap<string, unknown>): void {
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
}

function describe(entry: Entry, status: LoadedPackage["status"]): LoadedPackage {
  return {
    name: entry.name,
    version: entry.version,
    optional: entry.optional,
    status,
    ...(entry.definition.description === undefined ? {} : { description: entry.definition.description }),
    capabilities: [...entry.capabilities],
    config: entry.config,
    configSources: entry.configSources,
    source: entry.source ? `manifest:${entry.source.scope}` : "code",
  };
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

  // 1-3. Resolve inputs, merge and validate config.
  const { entries, seen } = resolveInputs(options);

  // `disable.packages` removes a listed package before ordering: it never runs `setup`, so it registers,
  // claims, provides and spawns nothing, and a package that requires it fails as if it were missing.
  const disabledNames = new Set<string>();
  for (const id of disableIds("packages", hostConfig.disable?.packages)) {
    if (!seen.has(id)) {
      throw new PackageLoadError("unknown_disable_id", `disable.packages names "${id.slice(0, 64)}", which nothing loaded carries.`);
    }
    disabledNames.add(id);
  }
  const disabledEntries = entries.filter((entry) => disabledNames.has(entry.name));

  // 4. Order topologically, then 5. check requires (kernel range and packages).
  const ordered = orderPackages(entries.filter((entry) => !disabledNames.has(entry.name)));
  checkRequires(ordered, entries, options.kernelVersion);

  // Shared agent-scope state.
  const services = new Map<string, { readonly owner: string; readonly implementation: unknown }>();
  const notes: PackageStatusNote[] = [];
  const skippedEntries: Entry[] = [];
  const started: State[] = [];
  const loaded: Entry[] = [];
  const disabled = { tools: new Set<string>(), skills: new Set<string>(), packages: disabledNames };
  let disposed = false;
  let usesSessionState = false;
  let setupComplete = false;
  const isSetupComplete = (): boolean => setupComplete;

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

  const registrations = createRegistrations({ hostConfig, ceilings, note, setupComplete: isSetupComplete });
  const toolSources = createToolSources({
    hostTools: () => listNames(hostConfig.tools?.add),
    toolEntries: registrations.toolEntries,
    disabledTools: disabled.tools,
    note,
    noteIgnoredSchemaKeywords: registrations.noteIgnoredSchemaKeywords,
    setupComplete: isSetupComplete,
  });
  const credentials = createCredentialAccess({ slots, slotAssignments: options.slotAssignments, secrets });
  const providers = createProviderRegistry(
    {
      id: BUILTIN_PROVIDER_ID,
      provider: createBuiltinProvider({
        resolveCredential: (ref, request) => credentials.resolve(ref, credentials.callerContext(request)),
        fetch: options.fetch,
      }),
    },
    hostConfig.model,
  );
  const hostFor = createHostFor({
    hostUi: options.host?.ui,
    capabilitiesOf: new Map(ordered.map((entry) => [entry.name, entry.capabilities])),
    credentials: credentials.resolver,
    redact,
    secrets,
  });
  const callContext = {
    bus,
    retry: hostConfig.retry,
    secrets,
    redactValue,
    generateFor: credentials.generateFor,
    resolveProvider: providers.resolveProvider,
    pricing: { costCatalog: hostConfig.costCatalog, catalogCost: providers.catalogCost },
    emitAgentEvent: options.emitAgentEvent,
  };
  const apiContext: PackageApiContext = {
    bus,
    slots,
    ceilings,
    hostModel: hostConfig.model,
    logger: options.host?.log,
    registry: options.registry,
    redact,
    redactValue,
    note,
    hostFor,
    setupComplete: isSetupComplete,
    loaded,
    disabledPackages: disabledNames,
    registrations,
    toolSources,
    providers,
    credentials,
    generate: (owner, model, request, callOptions) => generatePackageCall(callContext, owner, model, request, callOptions),
    decide: (owner, model, adapter, request, callOptions) => decidePackageCall(callContext, owner, model, adapter, request, callOptions),
    services,
    markSessionState: () => {
      usesSessionState = true;
    },
  };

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
    registrations.removeOwner(name);
    toolSources.removeOwner(name);
    providers.removeOwner(name);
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
      for (const skill of await read(directory)) registrations.registerSkill(state.entry.name, skill);
    }
  };

  /** Runs one package's `setup`. An `optional` package that fails is torn down and skipped with a note. */
  const setUp = async (entry: Entry): Promise<void> => {
    const state: State = { entry, disposers: [], skillDirs: [], stateKeys: new Set() };
    started.push(state);
    try {
      await entry.definition.setup(createPackageApi(state, apiContext));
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
  };

  try {
    // The host's own `tools.add` / `skills.add` are validated here, so a duplicate name fails the
    // load closed (the check `createSecureAgent` used to get from `createToolRegistry`).
    createToolRegistry(hostConfig.tools?.add ?? [], { duplicate: "error" });
    for (const tool of hostConfig.tools?.add ?? []) registrations.noteIgnoredSchemaKeywords("kernel", tool);
    createSkillRegistry(hostConfig.skills?.add ?? [], { duplicate: "error", maxInstructionBytes: ceilings.skillInstructionBytes });
    // 6. Run `setup` in order. Packages first, then the inline host package.
    for (const entry of ordered) await setUp(entry);
    if (options.hostHooks) options.hostHooks(bus.registrar(HOST_OWNER));
    checkServices(loaded, services);

    // 7. Resolve slot ownership, so a conflict fails the load instead of the first run.
    const assignments = (options.slotAssignments ?? {}) as Partial<Record<SlotName, unknown>>;
    for (const slot of SLOT_NAMES) slots.resolve(slot, assignments[slot] as never);

    // 8. Apply `disable`.
    applyDisable({ hostConfig, registrations, hasToolSources: toolSources.size > 0, bus, disabled });
    setupComplete = true;
  } catch (error) {
    for (const state of [...started].reverse()) await teardown(state);
    started.length = 0;
    bus.removeOwner(HOST_OWNER);
    throw error;
  }

  const states = [...started];
  const resolvesCredentials = loaded.some((entry) => entry.capabilities.has("credentials"));
  const { toolEntries, skillRegistry, skillOwners, commandEntries } = registrations;
  return {
    packages: loaded.map((entry) => describe(entry, "loaded")),
    skippedPackages: skippedEntries.map((entry) => describe(entry, "skipped")),
    disabledPackages: disabledEntries.map((entry) => describe(entry, "disabled")),
    capabilities: new Map(loaded.map((entry) => [entry.name, entry.capabilities])),
    statusNotes: () => [...notes],
    tools: () => [...toolEntries.values()],
    sourceTools: () => (disposed ? [] : toolSources.snapshot()),
    get hasToolSources() {
      return toolSources.size > 0;
    },
    sourceToolOwner: (tool) => toolSources.owner(tool),
    skills: () => skillRegistry.list(),
    skillEntries: () => skillRegistry.list().map((skill: Skill) => ({ owner: skillOwners.get(skill.name) ?? "", skill })),
    provider: (id) => providers.get(id),
    providers: () => providers.list(),
    resolveProvider: providers.resolveProvider,
    generateFor: credentials.generateFor,
    countTokensFor: credentials.countTokensFor,
    markCredentialCaller: credentials.markCredentialCaller,
    describeModel: providers.describeModel,
    catalogCost: providers.catalogCost,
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
