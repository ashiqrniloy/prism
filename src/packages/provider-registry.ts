import type { ModelConfig, ModelCost, ModelProvider, ModelRef, ModelSpec } from "../contracts.js";
import { CATALOG_PRICE_WAIT_MS } from "../models/cost-catalog.js";
import { parseModelRef } from "../models/ref.js";
import { PackageLoadError } from "./errors.js";
import { KERNEL_OWNER } from "./loader-types.js";

/** How long a rejected `models()` waits before the catalog is asked again. */
export const CATALOG_RETRY_MS = 60_000;

/**
 * The agent's providers (the built-in first, then packages' in load order) and its one provider resolution, shared by
 * runs, `models.client` and `agent.models.resolve`, with each provider's model catalog read at most once.
 */
export function createProviderRegistry(
  builtin: { readonly id: string; readonly provider: ModelProvider },
  hostModel: ModelRef | undefined,
  now: () => number = Date.now,
) {
  // The kernel's own provider is entry zero, so a package registering its id fails as `provider_conflict`.
  const entries = new Map<string, { readonly owner: string; readonly provider: ModelProvider }>([
    [builtin.id, { owner: KERNEL_OWNER, provider: builtin.provider }],
  ]);

  const register = (owner: string, provider: ModelProvider): void => {
    if (
      typeof provider !== "object" ||
      provider === null ||
      typeof provider.id !== "string" ||
      provider.id.length === 0 ||
      typeof provider.generate !== "function"
    ) {
      throw new TypeError("providers.register requires a provider with an id and a generate function");
    }
    const existing = entries.get(provider.id);
    if (existing) {
      throw new PackageLoadError("provider_conflict", `Provider ${provider.id} is registered by both ${existing.owner} and ${owner}.`, {
        package: owner,
      });
    }
    entries.set(provider.id, { owner, provider });
  };

  /** The model's provider id picks from the registry. Throws `Unknown provider: <id>`. */
  const resolveProvider = (model: ModelConfig): ModelProvider => {
    const provider = entries.get(model.provider)?.provider;
    if (!provider) throw new Error(`Unknown provider: ${model.provider}`);
    return provider;
  };

  /**
   * A `models.client` ref that names the agent's configured model (same provider and model) starts from the configured
   * object, so a package's side call to the run's own model carries its description at once; the ref's fields win.
   */
  const clientModel = (spec: ModelSpec): ModelSpec => {
    const own = hostModel === undefined ? undefined : parseModelRef(hostModel);
    return own && own !== spec && own.provider === spec.provider && own.model === spec.model ? { ...own, ...spec } : spec;
  };

  /**
   * Each provider's own model descriptions. A fulfilled `models()` is read once per agent. A missing `models()` is
   * empty. A rejected one answers empty for that call and is not stored: the next ask retries, at most once per
   * provider per {@link CATALOG_RETRY_MS}, so a dead endpoint is not called on every turn.
   */
  const catalogs = new Map<string, Promise<readonly ModelConfig[]>>();
  const retryAfter = new Map<string, number>();
  const catalogOf = (providerId: string): Promise<readonly ModelConfig[]> => {
    const cached = catalogs.get(providerId);
    if (cached) return cached;
    const provider = entries.get(providerId)?.provider;
    // A provider not registered yet (a package's setup can ask before later packages load) is not cached as empty.
    if (!provider || typeof provider.models !== "function") return Promise.resolve([]);
    if (now() < (retryAfter.get(providerId) ?? 0)) return Promise.resolve([]);
    const catalog = Promise.resolve()
      .then(() => provider.models!())
      .catch((): readonly ModelConfig[] => {
        if (catalogs.get(providerId) === catalog) catalogs.delete(providerId);
        retryAfter.set(providerId, now() + CATALOG_RETRY_MS);
        return [];
      });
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
   * The cost the provider lists for `model`, for pricing only. The wait is bounded by time and not by the run's signal,
   * because an aborted turn still owes its usage. A catalog that ran out of time once is not waited for again until it answers.
   */
  const late = new Set<string>();
  const catalogCost = async (model: ModelConfig): Promise<ModelCost | undefined> => {
    if (late.has(model.provider)) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const catalog = catalogOf(model.provider).finally(() => late.delete(model.provider));
    const timeout = new Promise<readonly ModelConfig[]>((resolve) => {
      timer = setTimeout(() => {
        late.add(model.provider);
        resolve([]);
      }, CATALOG_PRICE_WAIT_MS);
    });
    try {
      return (await Promise.race([catalog, timeout])).find((candidate) => candidate.model === model.model)?.cost;
    } catch {
      return undefined; // a `models()` that answers something other than a list
    } finally {
      clearTimeout(timer);
    }
  };

  const removeOwner = (owner: string): void => {
    for (const [id, entry] of entries) if (entry.owner === owner) entries.delete(id);
  };

  return {
    register,
    resolveProvider,
    clientModel,
    describeModel,
    catalogCost,
    removeOwner,
    get: (id: string): ModelProvider | undefined => entries.get(id)?.provider,
    list: () => [...entries.values()].map((entry) => ({ owner: entry.owner, provider: entry.provider })),
  };
}

export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;
