import { type JsonObject, type ModelConfig, type ModelCost, redactSecrets, trimTrailingSlashes } from "@arnilo/prism";
import { readBoundedResponseJson, readBoundedResponseText, type SecretSource, type ThinkingCompatFamily } from "@arnilo/prism/provider-kit";

/** Official OpenCode Go API base (`/chat/completions`, `/messages`, `/models`). */
export const OPENCODE_GO_DEFAULT_BASE_URL = "https://opencode.ai/zen/go/v1";

/** The `/models` listing outgrew the 64 KiB completion-body cap (57 KB for about 40 models on 2026-12-24). */
const OPENCODE_GO_CATALOG_BYTES = 4_194_304;

export type OpenCodeGoRoute = "openai" | "anthropic" | "responses";

export interface OpenCodeGoModelConfig extends Omit<ModelConfig, "provider" | "compat"> {
  readonly provider?: "opencode-go";
  readonly compat?: JsonObject & {
    /** Route selector: `"anthropic"` → `/messages`; `"responses"` → `/responses`; default `"openai"` → `/chat/completions`. */
    readonly route?: OpenCodeGoRoute;
    /** Replay prior thinking (Anthropic thinking blocks / OpenAI `reasoning_content`). */
    readonly preserveThinking?: boolean;
    /** Upstream passthrough for Chat Completions models that accept effort (e.g. Kimi K3). */
    readonly reasoning_effort?: string;
    /** Upstream passthrough for Chat Completions thinking objects (e.g. Kimi K2.x / GLM). */
    readonly thinking?: boolean | JsonObject;
    /** Upstream OpenAI-style `reasoning` object when the gateway forwards it. */
    readonly reasoning?: JsonObject;
  };
}

export interface ListOpenCodeGoModelsOptions {
  /** Catalog body ceiling (`transport.maxCatalogBytes`); default OPENCODE_GO_CATALOG_BYTES. */
  readonly maxBodyBytes?: number;
  readonly apiKey?: SecretSource;
  readonly fetch?: typeof fetch;
  /** Defaults to official `https://opencode.ai/zen/go/v1`. */
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  readonly provider?: string;
}

/**
 * The fields this package reads from an official `GET /zen/go/v1/models` entry.
 * `capabilities.structured_output` is honored as gateway-authoritative (see
 * `discoveryStructuredOutput`), and `cost` is the current price.
 * @see https://opencode.ai/docs/go/
 */
export interface OpenCodeGoModelEntry {
  readonly id: string;
  readonly object?: string;
  readonly created?: number;
  readonly owned_by?: string;
  readonly capabilities?: { readonly structured_output?: boolean | "json_schema" };
  /**
   * USD per million tokens. A cache-write rate can be keyed by cache lifetime (`5m`, `1h`), and `multipliers` raise the
   * price at some hours of the week. Context-size `overrides` are not read.
   */
  readonly cost?: {
    readonly text?: {
      readonly input?: {
        readonly price?: number;
        readonly cache?: { readonly read?: number; readonly write?: number | Readonly<Record<string, number>> };
      };
      readonly output?: { readonly price?: number };
    };
    readonly multipliers?: readonly { readonly factor?: number }[];
  };
}

interface OpenCodeGoModelsResponse {
  readonly object?: string;
  readonly data?: readonly OpenCodeGoModelEntry[];
}

/**
 * Upstream thinking rules per model family. Values duplicate the source packages
 * per gateway catalog (provenance in comments): Kimi K3 from `kimi/models.ts`,
 * deepseek-v4 from `deepseek/models.ts`, GLM from `zai/models.ts`, grok from
 * `xai/models.ts`.
 */
export function openCodeGoThinkingLevels(modelId: string): readonly string[] | undefined {
  const id = modelId.toLowerCase();
  if (id.startsWith("kimi-k3")) return ["low", "high", "max"]; // KIMI_K3_THINKING_LEVELS
  if (id.startsWith("deepseek-v4")) return ["low", "high", "max"]; // DEEPSEEK_THINKING_LEVELS
  if (id.startsWith("glm-5.3")) return ["low", "high", "max"]; // ZAI_GLM_5_3_THINKING_LEVELS
  if (id.startsWith("glm-5.2")) return ["low", "medium", "high", "xhigh", "max"]; // ZAI_GLM_5_2_THINKING_LEVELS
  if (id.startsWith("grok-4.6")) return ["low", "medium", "high", "xhigh"]; // XAI_THINKING_LEVELS
  if (id.startsWith("grok-4.5")) return ["low", "medium", "high"];
  // SubQ (Responses route): every effort but `none` ("Thinking cannot be disabled for this model", probed on Go
  // 2026-12-10), so a `none` request (STM's retry after an output-cap miss) snaps to `minimal` instead of a 400.
  if (id.startsWith("subq-")) return ["minimal", "low", "medium", "high", "xhigh", "max"];
  return undefined;
}

/** Per-upstream family stamp (`compat.thinkingFamily`); host compat override wins. */
export function openCodeGoThinkingFamily(modelId: string): ThinkingCompatFamily | undefined {
  const id = modelId.toLowerCase();
  if (id.startsWith("kimi-k3") || id.startsWith("deepseek-v4") || id.startsWith("glm-5.") || id.startsWith("grok-4.")) {
    return "reasoning_effort";
  }
  if (id.startsWith("kimi-k2")) return "thinking_type"; // K2.x thinking toggle
  if (id.startsWith("minimax") || id.startsWith("qwen")) return "thinking_type"; // anthropic-route thinking (MiniMax M3/M2.x, Qwen3.x)
  return undefined; // mimo and unknown ids: passthrough
}

export function defineOpenCodeGoModel(config: OpenCodeGoModelConfig): ModelConfig {
  const route = (config.compat?.route ?? routeForOpenCodeGoModel(config.model)) as OpenCodeGoRoute;
  const cache =
    config.cache ??
    (route === "anthropic" ? { kind: "cache_control" as const, longRetention: true, maxBreakpoints: 4 } : { kind: "implicit" as const });
  const thinkingLevels = openCodeGoThinkingLevels(config.model);
  return {
    ...config,
    provider: "opencode-go",
    capabilities: {
      input: ["text"],
      output: ["text"],
      reasoning: true,
      tools: true,
      streaming: true,
      structuredOutput: defaultStructuredOutput(config.model, route),
      ...(thinkingLevels ? { thinkingLevels } : {}),
      ...config.capabilities,
    },
    cache,
    compat: {
      ...(openCodeGoThinkingFamily(config.model) ? { thinkingFamily: openCodeGoThinkingFamily(config.model) } : {}),
      preserveThinking: true,
      ...config.compat,
      route: config.compat?.route ?? route,
    },
  };
}

/**
 * Official docs endpoint table: MiniMax + Qwen use Anthropic Messages; all other
 * Go models use OpenAI-compatible Chat Completions.
 * @see https://opencode.ai/docs/go/
 */
/** Model id prefixes the Go gateway serves on the OpenAI Responses API (models.dev `@ai-sdk/openai`), verified live. */
export const OPENCODE_GO_RESPONSES_PREFIXES: readonly string[] = Object.freeze(["subq-"]);

export function routeForOpenCodeGoModel(modelId: string): OpenCodeGoRoute {
  const id = modelId.toLowerCase();
  // OpenAI Responses models (`@ai-sdk/openai` in the models.dev catalog): the gateway's Chat Completions and Messages
  // conversions reject their tool results upstream (`input/n/output`), while `/responses` carries them (2026-12-09).
  if (OPENCODE_GO_RESPONSES_PREFIXES.some((prefix) => id.startsWith(prefix))) return "responses";
  if (id.startsWith("minimax-") || id.startsWith("qwen")) return "anthropic";
  return "openai";
}

/**
 * Caller-gated OpenCode Go model discovery via official `GET /models`.
 * Never invoked by `opencodeGoPackage` — hosts call this and pass
 * results via `models:` (or register themselves). The price comes from the payload;
 * route / limits / cache kind are inferred from the official Go docs endpoint table.
 * @see https://opencode.ai/docs/go/
 */
export async function listOpenCodeGoModels(options: ListOpenCodeGoModelsOptions = {}): Promise<ModelConfig[]> {
  const provider = options.provider ?? "opencode-go";
  const baseUrl = trimTrailingSlashes(options.baseUrl ?? OPENCODE_GO_DEFAULT_BASE_URL);
  const token = await options.apiKey?.();
  const response = await (options.fetch ?? fetch)(`${baseUrl}/models`, {
    method: "GET",
    headers: { ...options.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: options.signal,
  });
  if (!response.ok) {
    const body = await readBoundedResponseText(response, { secrets: [token] });
    throw new Error(`OpenCode Go model discovery failed: ${response.status} ${redactSecrets(body, [token])}`);
  }
  const payload = await readBoundedResponseJson<OpenCodeGoModelsResponse>(response, {
    maxResponseBodyBytes: options.maxBodyBytes ?? OPENCODE_GO_CATALOG_BYTES,
  });
  if (!Array.isArray(payload.data)) throw new Error("OpenCode Go model discovery response missing data array");
  return payload.data.map((entry) => mapOpenCodeGoModel(entry, { provider }));
}

function rate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function highest(values: readonly unknown[]): number | undefined {
  const rates = values.map(rate).filter((value) => value !== undefined);
  return rates.length > 0 ? Math.max(...rates) : undefined;
}

/**
 * The live price as one flat rate per token kind. Where the vendor varies a rate by hour or by cache lifetime this takes
 * the highest, so a spend cap never under-counts; `ModelCost` cannot express the variants.
 */
function costFromOpenCodeGoEntry(cost: OpenCodeGoModelEntry["cost"]): ModelCost | undefined {
  const text = cost?.text;
  const input = rate(text?.input?.price);
  const output = rate(text?.output?.price);
  if (input === undefined || output === undefined) return undefined;
  const cache = text?.input?.cache;
  const cacheRead = rate(cache?.read);
  const cacheWrite = typeof cache?.write === "object" ? highest(Object.values(cache.write ?? {})) : rate(cache?.write);
  const peak = Math.max(1, highest((cost?.multipliers ?? []).map((multiplier) => multiplier?.factor)) ?? 1);
  return {
    input: input * peak,
    output: output * peak,
    ...(cacheRead === undefined ? {} : { cacheRead: cacheRead * peak }),
    ...(cacheWrite === undefined ? {} : { cacheWrite: cacheWrite * peak }),
    currency: "USD",
    unit: "per_million_tokens",
  };
}

/**
 * Map an official `/models` entry to Prism `ModelConfig`. The live price wins over
 * the featured one; route/cache/limits are heuristic from the docs endpoint +
 * featured metadata tables.
 */
export function mapOpenCodeGoModel(entry: OpenCodeGoModelEntry, options: { readonly provider?: string } = {}): ModelConfig {
  if (!entry || typeof entry.id !== "string" || entry.id.length === 0) {
    throw new Error("OpenCode Go model entry missing id");
  }
  const id = entry.id;
  const featured = FEATURED_BY_ID.get(id);
  if (featured) {
    return defineOpenCodeGoModel({
      provider: (options.provider as "opencode-go" | undefined) ?? "opencode-go",
      model: id,
      displayName: featured.displayName,
      capabilities: { ...featured.capabilities, structuredOutput: discoveryStructuredOutput(entry, id, featured.route) },
      limits: featured.limits,
      cost: costFromOpenCodeGoEntry(entry.cost) ?? featured.cost,
      compat: { route: featured.route, preserveThinking: true, ...featured.compat },
    });
  }
  const route = routeForOpenCodeGoModel(id);
  return defineOpenCodeGoModel({
    provider: (options.provider as "opencode-go" | undefined) ?? "opencode-go",
    model: id,
    displayName: id,
    capabilities: {
      input: ["text"],
      output: ["text"],
      reasoning: true,
      tools: true,
      streaming: true,
      structuredOutput: discoveryStructuredOutput(entry, id, route),
    },
    limits: limitsForOpenCodeGoModel(id),
    cost: costFromOpenCodeGoEntry(entry.cost),
    compat: { route, preserveThinking: true },
  });
}

/**
 * Models verified against the live gateway to accept JSON Schema `response_format`.
 * Route alone never implies support — unverified OpenAI-route models (e.g.
 * `deepseek-v4-pro`, HTTP 400 upstream) resolve without the capability and must not receive a native schema.
 * Extend only with per-model verification evidence.
 */
const VERIFIED_JSON_SCHEMA_MODELS: ReadonlySet<string> = new Set(["mimo-v2.5", "mimo-v2.5-pro"]);

function defaultStructuredOutput(modelId: string, route: OpenCodeGoRoute): "json_schema" | undefined {
  return route === "openai" && VERIFIED_JSON_SCHEMA_MODELS.has(modelId) ? "json_schema" : undefined;
}

/**
 * Discovery-driven structured-output mapping. When the `/models` entry carries
 * `capabilities.structured_output`, the gateway is authoritative:
 * `"json_schema"`/`true` → verified support, `false`/other → explicitly absent
 * (overrides the static verified set). Entries without the field fall back to
 * the live-verified static set.
 */
function discoveryStructuredOutput(entry: OpenCodeGoModelEntry, modelId: string, route: OpenCodeGoRoute): "json_schema" | undefined {
  if (entry.capabilities && "structured_output" in entry.capabilities) {
    return entry.capabilities.structured_output === "json_schema" || entry.capabilities.structured_output === true
      ? "json_schema"
      : undefined;
  }
  return defaultStructuredOutput(modelId, route);
}

interface FeaturedMeta {
  readonly model: string;
  readonly displayName: string;
  readonly route: OpenCodeGoRoute;
  readonly limits: NonNullable<ModelConfig["limits"]>;
  readonly cost?: ModelCost;
  readonly capabilities?: ModelConfig["capabilities"];
  readonly compat?: OpenCodeGoModelConfig["compat"];
}

/**
 * Docs-verified featured aliases (offline bootstrap). Official Go list is open
 * coding models only — not Zen GPT/Claude ids. A Go price is the rate the plan's
 * allowance is metered at, not a separate bill. The prices of kimi-k3, minimax-m3,
 * qwen3.7-plus and deepseek-v4-pro (its peak-hours rate) were read from the live
 * `/models` on 2026-12-24. The other ids are no longer listed there and keep the
 * last price read from the official Go usage table. Context/output limits are
 * cross-checked against Pi secondary metadata when official docs omit them.
 * @see https://opencode.ai/docs/go/
 */
const FEATURED: readonly FeaturedMeta[] = [
  {
    model: "grok-4.5",
    displayName: "Grok 4.5 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 500_000, maxOutputTokens: 500_000 },
    cost: { input: 2, output: 6, cacheRead: 0.5, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "glm-5.2",
    displayName: "GLM-5.2 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, currency: "USD", unit: "per_million_tokens" },
    compat: { thinking: { type: "enabled" }, reasoning_effort: "max" },
  },
  {
    model: "glm-5.1",
    displayName: "GLM-5.1 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 202_752, maxOutputTokens: 32_768 },
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, currency: "USD", unit: "per_million_tokens" },
    compat: { thinking: { type: "enabled" } },
  },
  {
    model: "kimi-k3",
    displayName: "Kimi K3 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_048_576, maxOutputTokens: 131_072 },
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, currency: "USD", unit: "per_million_tokens" },
    compat: { reasoning_effort: "max" },
  },
  {
    model: "kimi-k2.7-code",
    displayName: "Kimi K2.7 Code via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 262_144, maxOutputTokens: 262_144 },
    cost: { input: 0.95, output: 4, cacheRead: 0.19, currency: "USD", unit: "per_million_tokens" },
    // Thinking always-on upstream — omit thinking body default; preserve for replay.
  },
  {
    model: "kimi-k2.6",
    displayName: "Kimi K2.6 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 262_144, maxOutputTokens: 65_536 },
    cost: { input: 0.95, output: 4, cacheRead: 0.16, currency: "USD", unit: "per_million_tokens" },
    compat: { thinking: { type: "enabled" } },
  },
  {
    model: "mimo-v2.5",
    displayName: "MiMo-V2.5 via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "mimo-v2.5-pro",
    displayName: "MiMo-V2.5-Pro via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_048_576, maxOutputTokens: 128_000 },
    cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "minimax-m3",
    displayName: "MiniMax M3 via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    cost: { input: 0.3, output: 1.2, cacheRead: 0.06, currency: "USD", unit: "per_million_tokens" },
    capabilities: { input: ["text", "document", "file"], output: ["text"], reasoning: true, tools: true, streaming: true },
  },
  {
    model: "minimax-m2.7",
    displayName: "MiniMax M2.7 via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 204_800, maxOutputTokens: 131_072 },
    cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375, currency: "USD", unit: "per_million_tokens" },
    capabilities: { input: ["text", "document", "file"], output: ["text"], reasoning: true, tools: true, streaming: true },
  },
  {
    model: "minimax-m2.5",
    displayName: "MiniMax M2.5 via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 204_800, maxOutputTokens: 131_072 },
    cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.375, currency: "USD", unit: "per_million_tokens" },
    capabilities: { input: ["text", "document", "file"], output: ["text"], reasoning: true, tools: true, streaming: true },
  },
  {
    model: "qwen3.7-max",
    displayName: "Qwen3.7 Max via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 65_536 },
    cost: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "qwen3.7-plus",
    displayName: "Qwen3.7 Plus via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 65_536 },
    cost: { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "qwen3.6-plus",
    displayName: "Qwen3.6 Plus via OpenCode Go",
    route: "anthropic",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 65_536 },
    cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.625, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 384_000 },
    cost: { input: 1.32, output: 3.96, cacheRead: 0.044, currency: "USD", unit: "per_million_tokens" },
  },
  {
    model: "deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash via OpenCode Go",
    route: "openai",
    limits: { contextWindow: 1_000_000, maxOutputTokens: 384_000 },
    cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, currency: "USD", unit: "per_million_tokens" },
  },
];

const FEATURED_BY_ID = new Map(FEATURED.map((entry) => [entry.model, entry]));

/**
 * Featured offline bootstrap catalog — docs-verified official Go model ids with
 * dual-route `compat.route`. Prefer `listOpenCodeGoModels()` for the live set.
 */
export const openCodeGoModels = FEATURED.map((entry) =>
  defineOpenCodeGoModel({
    model: entry.model,
    displayName: entry.displayName,
    capabilities: entry.capabilities,
    limits: entry.limits,
    cost: entry.cost,
    compat: { route: entry.route, preserveThinking: true, ...entry.compat },
  }),
) as readonly ModelConfig[];

function limitsForOpenCodeGoModel(id: string): NonNullable<ModelConfig["limits"]> {
  const lower = id.toLowerCase();
  if (lower.startsWith("minimax-")) return { contextWindow: 204_800, maxOutputTokens: 131_072 };
  if (lower.startsWith("qwen")) return { contextWindow: 1_000_000, maxOutputTokens: 65_536 };
  if (lower.startsWith("kimi-")) return { contextWindow: 262_144, maxOutputTokens: 65_536 };
  if (lower.startsWith("glm-")) return { contextWindow: 200_000, maxOutputTokens: 32_768 };
  if (lower.startsWith("deepseek-") || lower.startsWith("mimo-")) return { contextWindow: 1_000_000, maxOutputTokens: 128_000 };
  return { contextWindow: 200_000, maxOutputTokens: 64_000 };
}
