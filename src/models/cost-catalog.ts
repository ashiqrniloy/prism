import type { CostCatalog, ModelConfig, ModelCost, Usage } from "../contracts.js";
import { raceAbort } from "../provider-kit/abort-race.js";

/** Where a price can come from, beside the usage itself and the model's own `cost`. */
export interface UsagePricing {
  /** The host's `AgentConfig.costCatalog`. */
  readonly costCatalog?: CostCatalog;
  /** The cost the model's provider lists for it (`LoadedPackages.catalogCost`). Never rejects. */
  readonly catalogCost?: (model: ModelConfig) => Promise<ModelCost | undefined>;
}

/** How long a finished call waits for a price: a provider's catalog, and the signal the host's catalog gets. */
export const CATALOG_PRICE_WAIT_MS = 5_000;

/** One usage report after pricing. */
export interface PricedUsage {
  readonly usage: Usage;
  /**
   * Set when no host priced it (a list price, or no price at all): the usage as reported, and the host catalog that
   * had no quote. A `chargeTo` ancestor on another agent may then ask its own catalog.
   */
  readonly open?: { readonly reported: Usage; readonly asked?: CostCatalog };
}

/**
 * The one pricing function. A provider-reported cost stands, then the host's catalog, then the model's own `cost`, then
 * its provider's catalog. Whatever the host's catalog answers is final: a failure or a quote that cannot be used leaves
 * the usage unpriced, so a list price never silently replaces a negotiated one. Estimated usage is never priced.
 *
 * The host's catalog gets a signal bound by time, not the run's: an aborted turn still owes the usage it reported.
 */
export async function withCatalogCost(pricing: UsagePricing, model: ModelConfig, usage: Usage): Promise<PricedUsage> {
  if (usage.cost !== undefined || usage.estimated === true) return { usage };
  let quote: ModelCost | undefined;
  try {
    if (pricing.costCatalog) {
      const signal = AbortSignal.timeout(CATALOG_PRICE_WAIT_MS);
      // Raced, because a host's catalog may not read its signal, and an abort of the run cannot end this wait.
      quote = await raceAbort(pricing.costCatalog.get(model.model, { provider: model.provider, signal }), signal);
    }
  } catch {
    return { usage };
  }
  if (quote) return { usage: withCost(quote, usage) };
  const listed = model.cost ?? (await pricing.catalogCost?.(model));
  return { usage: listed ? withCost(listed, usage) : usage, open: { reported: usage, asked: pricing.costCatalog } };
}

/** `priced` as an ancestor's own host prices it, or unchanged when that host has no quote or the price is final. */
export async function requoteUsage(costCatalog: CostCatalog | undefined, model: ModelConfig, priced: PricedUsage): Promise<PricedUsage> {
  if (!costCatalog || !priced.open || priced.open.asked === costCatalog) return priced;
  const own = await withCatalogCost({ costCatalog }, { provider: model.provider, model: model.model }, priced.open.reported);
  return own.open ? { usage: priced.usage, open: own.open } : own;
}

/**
 * The model that answered, as pricing reads it. A `model.call` handler that spreads the sent model into another one
 * copies its `cost` along; that is not the other model's price.
 */
export function servedModelOf(sent: ModelConfig, served: ModelConfig): ModelConfig {
  if (served.provider === sent.provider && served.model === sent.model) return served;
  if (served.cost === undefined || served.cost !== sent.cost) return served;
  const { cost: _cost, ...rest } = served;
  return rest;
}

function withCost(quote: ModelCost, usage: Usage): Usage {
  const cost = costOf(quote, usage);
  if (cost === undefined) return usage;
  return { ...usage, cost, ...(quote.currency !== undefined ? { currency: quote.currency } : {}) };
}

/** The cost of `usage` at `quote`, or `undefined` when the quote cannot price it. Zero is a real cost. */
function costOf(quote: ModelCost, usage: Usage): number | undefined {
  if (quote.unit !== undefined && quote.unit !== "per_million_tokens") return undefined;
  // A quote often comes from JSON or SQL, where an unknown rate is `null`: only a number is a rate.
  const [input, output] = [rateOf(quote.input), rateOf(quote.output)];
  if (input === undefined && output === undefined) return undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  const { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
  // Tokens without a rate would count as free, and a cost cap would then under-count.
  if ((inputTokens > 0 && input === undefined) || (outputTokens > 0 && output === undefined)) return undefined;
  // A listing can carry a negative placeholder price; it must not lower the total.
  const [cacheRead, cacheWrite] = [quote.cacheRead ?? 0, quote.cacheWrite ?? 0];
  if ([input ?? 0, output ?? 0, cacheRead, cacheWrite].some((rate) => typeof rate !== "number" || !(rate >= 0))) return undefined;
  const uncachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  const cost =
    (uncachedInput * (input ?? 0) + cacheReadTokens * cacheRead + cacheWriteTokens * cacheWrite + outputTokens * (output ?? 0)) / 1_000_000;
  return Number.isFinite(cost) ? cost : undefined;
}

const rateOf = (rate: unknown): number | undefined => (typeof rate === "number" ? rate : undefined);

/**
 * A `CostCatalog` over a model list, such as `await agent.models.list()`. A later entry for the same provider and model
 * overrides an earlier one, so a host appends its own prices. Without `provider`, a model id answers only when one
 * provider lists it.
 */
export function createModelCostCatalog(models: readonly ModelConfig[]): CostCatalog {
  // Model ids contain "/", so the key separator is a character no id holds.
  const keyOf = (provider: string, model: string) => `${provider}\u0000${model}`;
  const costs = new Map<string, ModelCost>();
  const providersOf = new Map<string, Set<string>>();
  for (const { provider, model, cost } of models) {
    const providers = providersOf.get(model) ?? new Set();
    providersOf.set(model, providers.add(provider));
    if (cost) costs.set(keyOf(provider, model), cost);
  }
  return {
    async get(modelId, options) {
      if (options?.provider !== undefined) return costs.get(keyOf(options.provider, modelId));
      const [only, ...others] = providersOf.get(modelId) ?? [];
      return only === undefined || others.length > 0 ? undefined : costs.get(keyOf(only, modelId));
    },
  };
}
