import { type JsonObject, type ModelConfig, type ModelCost, redactSecrets, trimTrailingSlashes } from "@arnilo/prism";
import { readBoundedResponseJson, readBoundedResponseText, type SecretSource } from "@arnilo/prism/provider-kit";

/** First-party Claude API base (`/messages`, `/models`). */
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com/v1";

/**
 * Pinned `anthropic-version`. `2026-10-21` removes `temperature`/`top_p`/`top_k` and rejects some
 * citation/document shapes, so the long-stable version stays until a plan moves it on purpose.
 * @see https://platform.claude.com/docs/en/api/versioning
 */
export const ANTHROPIC_API_VERSION = "2023-06-01";

/** `budget_tokens` sent when a manual-thinking-only model (4.5 generation) gets a bare enable. */
export const ANTHROPIC_DEFAULT_THINKING_BUDGET = 10_000;

const USD_PER_MTOK = { currency: "USD", unit: "per_million_tokens" } as const;

export interface AnthropicModelConfig extends Omit<ModelConfig, "provider" | "compat"> {
  readonly provider?: "anthropic";
  readonly compat?: JsonObject & {
    /** `false` on models that reject `thinking: {type: "adaptive"}` (Opus/Sonnet/Haiku 4.5). Default `true`. */
    readonly adaptiveThinking?: boolean;
    readonly preserveThinking?: boolean;
    readonly thinking?: boolean | JsonObject;
    readonly reasoning_effort?: string;
  };
}

/** One `GET /v1/models` entry; every field but `id` is optional so an older or trimmed payload still maps. */
export interface AnthropicModelEntry {
  readonly id: string;
  readonly type?: string;
  readonly display_name?: string;
  readonly created_at?: string;
  readonly lifecycle?: "active" | "deprecated" | "retired";
  readonly line?: string | null;
  readonly max_input_tokens?: number | null;
  readonly max_tokens?: number | null;
  readonly capabilities?: AnthropicModelCapabilities | null;
}

export interface AnthropicCapabilitySupport {
  readonly supported?: boolean;
}

export interface AnthropicModelCapabilities {
  readonly image_input?: AnthropicCapabilitySupport;
  readonly pdf_input?: AnthropicCapabilitySupport;
  readonly structured_outputs?: AnthropicCapabilitySupport;
  readonly effort?: AnthropicCapabilitySupport & Readonly<Record<string, AnthropicCapabilitySupport | boolean | null | undefined>>;
  readonly thinking?: AnthropicCapabilitySupport & {
    readonly types?: { readonly adaptive?: AnthropicCapabilitySupport; readonly enabled?: AnthropicCapabilitySupport };
  };
}

export interface ListAnthropicModelsOptions {
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
  /** Defaults to {@link ANTHROPIC_DEFAULT_BASE_URL}. */
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly provider?: string;
  /** Byte ceiling for each `/models` page body (the package's `transport.maxCatalogBytes`); defaults to the transport's 64 KiB. */
  readonly maxBodyBytes?: number;
}

const EFFORT_LADDER = ["low", "medium", "high", "xhigh", "max"] as const;

export function defineAnthropicModel(config: AnthropicModelConfig): ModelConfig {
  const adaptive = config.compat?.adaptiveThinking !== false;
  return {
    ...config,
    provider: "anthropic",
    capabilities: {
      input: ["text", "image", "document", "file"],
      output: ["text"],
      reasoning: true,
      tools: true,
      streaming: true,
      structuredOutput: "json_schema",
      ...config.capabilities,
    },
    cache: config.cache ?? { kind: "cache_control", longRetention: true, maxBreakpoints: 4 },
    compat: {
      // Adaptive models take a level as `output_config.effort`; manual-only models as a thinking toggle.
      thinkingFamily: adaptive ? "reasoning_effort" : "thinking_type",
      preserveThinking: true,
      ...config.compat,
    },
  };
}

/** Maps a Models API entry; the capability object is authoritative when present. */
export function mapAnthropicModel(entry: AnthropicModelEntry, options: { readonly provider?: string } = {}): ModelConfig {
  const caps = entry.capabilities ?? undefined;
  const effort = caps?.effort;
  const levels = effort?.supported
    ? EFFORT_LADDER.filter((level) => {
        const value = effort[level];
        return typeof value === "object" && value !== null && value.supported === true;
      })
    : [];
  const adaptive = caps?.thinking?.types?.adaptive?.supported;
  const model = defineAnthropicModel({
    model: entry.id,
    ...(entry.display_name ? { displayName: entry.display_name } : {}),
    limits: {
      ...(entry.max_input_tokens ? { contextWindow: entry.max_input_tokens } : {}),
      ...(entry.max_tokens ? { maxOutputTokens: entry.max_tokens } : {}),
    },
    ...(caps
      ? {
          capabilities: {
            input: ["text", ...(caps.image_input?.supported ? ["image"] : []), ...(caps.pdf_input?.supported ? ["document", "file"] : [])],
            reasoning: caps.thinking?.supported === true,
            structuredOutput: caps.structured_outputs?.supported ? "json_schema" : false,
            ...(levels.length > 0 ? { thinkingLevels: levels } : {}),
          },
        }
      : {}),
    ...(adaptive === false ? { compat: { adaptiveThinking: false } } : {}),
  });
  return options.provider && options.provider !== "anthropic" ? { ...model, provider: options.provider } : model;
}

/**
 * Model discovery via `GET /v1/models` (active and deprecated models, newest first), following
 * `has_more`/`last_id` pages. The payload carries limits and capabilities but no prices.
 * @see https://platform.claude.com/docs/en/api/models/list
 */
export async function listAnthropicModels(options: ListAnthropicModelsOptions = {}): Promise<ModelConfig[]> {
  const baseUrl = trimTrailingSlashes(options.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL);
  const token = await options.apiKey?.();
  const models: ModelConfig[] = [];
  let after: string | undefined;
  // shortcut: page cap of 20 x 1000 models, far above the catalog; raise if Anthropic ever lists more.
  for (let page = 0; page < 20; page += 1) {
    const url = `${baseUrl}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
    const response = await (options.fetch ?? fetch)(url, {
      method: "GET",
      headers: { "anthropic-version": ANTHROPIC_API_VERSION, ...(token ? { "x-api-key": token } : {}) },
      signal: options.signal,
    });
    if (!response.ok) {
      const body = await readBoundedResponseText(response, { secrets: [token] });
      throw new Error(`Anthropic model discovery failed: ${response.status} ${redactSecrets(body, [token])}`);
    }
    const payload = await readBoundedResponseJson<{ data?: AnthropicModelEntry[]; has_more?: boolean; last_id?: string | null }>(
      response,
      options.maxBodyBytes === undefined ? undefined : { maxResponseBodyBytes: options.maxBodyBytes },
    );
    if (!Array.isArray(payload.data)) throw new Error("Anthropic model discovery response missing data array");
    for (const entry of payload.data) {
      if (entry.lifecycle !== "retired") models.push(mapAnthropicModel(entry, { provider: options.provider }));
    }
    if (!payload.has_more || !payload.last_id) break;
    after = payload.last_id;
  }
  return models;
}

function cost(input: number, output: number, cacheRead: number): ModelCost {
  // 2x input is the 1-hour rate. The 5-minute one is 1.25x, but one price must cover both, and a cost cap must not under-count.
  return { input, output, cacheRead, cacheWrite: input * 2, ...USD_PER_MTOK };
}

/**
 * Offline catalog: the current lineup from the models overview (read 2026-11). `models()` asks the
 * Models API when a key resolves; this list is what a keyless install and the tests see.
 * @see https://platform.claude.com/docs/en/about-claude/models/overview
 */
export const anthropicModels: readonly ModelConfig[] = [
  { model: "claude-opus-5-5", displayName: "Claude Opus 5.5", cost: cost(4, 20, 0.2) },
  { model: "claude-fable-5-2", displayName: "Claude Fable 5.2", cost: cost(8, 40, 0.2) },
  { model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", cost: cost(2, 10, 0.1) },
  // For prompts up to 100,000 tokens. Longer ones cost five times as much: 0.50 / 2.50, cache read 0.05 (read 2026-12-24).
  { model: "claude-haiku-5-5", displayName: "Claude Haiku 5.5", cost: cost(0.1, 0.5, 0.01) },
].map((entry) => defineAnthropicModel({ ...entry, limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 } }));
