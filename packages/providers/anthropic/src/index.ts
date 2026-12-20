/**
 * `@arnilo/prism-ai/anthropic` — first-party Claude API provider package for Prism: registers the
 * `anthropic` provider, resolves its key from an `env:`/`keyring:` ref per request, and ships the
 * Messages wire (adaptive thinking, effort, prompt caching, native structured output) plus model
 * discovery through the Models API.
 *
 * ```ts
 * import anthropic from "@arnilo/prism-ai/anthropic";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model: "anthropic/claude-opus-5-5",
 *   packages: [anthropic],
 * });
 * ```
 *
 * The key is a ref, never a value: it resolves through the credentials slot on every request. A ref
 * that resolves to nothing records a `warn` status note and registers the provider anyway, so
 * `agent.models` still lists the offline catalog; a run then fails with `credential_unavailable`. A failed or
 * oversize `GET /v1/models` also answers the offline catalog (the loader retries discovery after 60 s).
 * Claude Console API keys only: Anthropic does not allow third-party products to route Claude.ai
 * subscription credentials.
 */
import type { JsonSchema, ModelConfig, PackageInstance } from "@arnilo/prism";
import {
  baseUrlProperty,
  defineProviderPackage,
  modelsProperty,
  type ProviderTransportConfig,
  providerPackageInstance,
  registerKeyedProvider,
  secretRefProperty,
  transportProperty,
} from "@arnilo/prism/provider-kit";
import { anthropicModels, listAnthropicModels } from "./models.js";
import { createAnthropicProvider } from "./provider.js";

/** The `apiKey` ref used when config names none. */
export const ANTHROPIC_DEFAULT_API_KEY_REF = "env:ANTHROPIC_API_KEY";

/** The config a host (or a code instance) may set; every secret field is a ref, never a value. */
export interface AnthropicProviderConfig {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); each defaults to the transport's. */
  readonly transport?: ProviderTransportConfig;
  /** An `env:`/`keyring:` ref; defaults to {@link ANTHROPIC_DEFAULT_API_KEY_REF}. */
  readonly apiKey?: string;
  /** Defaults to `https://api.anthropic.com/v1`. */
  readonly baseUrl?: string;
  /** Static catalog. When absent, `models()` asks `GET /v1/models` (the offline catalog without a key or on failure). */
  readonly models?: readonly ModelConfig[];
}

/** Factory-only options: not JSON, so they cannot come from a manifest. */
export interface AnthropicProviderPackageOptions {
  /** Provider id; defaults to `anthropic`. */
  readonly id?: string;
  /** Test seam: the transport every request uses. */
  readonly fetch?: typeof fetch;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    apiKey: secretRefProperty(ANTHROPIC_DEFAULT_API_KEY_REF),
    baseUrl: baseUrlProperty("Claude API base; defaults to https://api.anthropic.com/v1."),
    transport: transportProperty(),
    models: modelsProperty("Static catalog. When absent, `models()` asks the Models API (`GET /v1/models`)."),
  },
  additionalProperties: false,
};

function definitionFor(options: AnthropicProviderPackageOptions) {
  return defineProviderPackage<AnthropicProviderConfig>({
    name: "@arnilo/prism-ai/anthropic",
    description: "Anthropic Claude API provider package for Prism.",
    config: configSchema,
    setup: (prism) => {
      const id = options.id ?? "anthropic";
      // Register regardless: a credential problem must not turn into `Unknown provider`. No key, a failed or oversize
      // `GET /v1/models` (bounded by `transport.maxCatalogBytes`): `models()` answers the offline catalog.
      return registerKeyedProvider(prism, {
        id,
        ref: ANTHROPIC_DEFAULT_API_KEY_REF,
        label: "anthropic",
        create: ({ apiKey, baseUrl, transport }) =>
          createAnthropicProvider({ ...(transport === undefined ? {} : { transport }), id, baseUrl, apiKey, fetch: options.fetch }),
        list: listAnthropicModels,
        offline: anthropicModels,
        fetch: options.fetch,
      });
    },
  });
}

const definition = definitionFor({});

/** Default package. Pass config through `packageConfig` or `anthropic({ ... })`. */
export default definition;

/** Instance with factory-only options; the secret ref, `baseUrl`, and `models` are validated config. */
export function anthropic(options: AnthropicProviderPackageOptions & AnthropicProviderConfig = {}): PackageInstance {
  return providerPackageInstance(definition, definitionFor, ["id", "fetch"], options);
}

export {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_DEFAULT_THINKING_BUDGET,
  type AnthropicCapabilitySupport,
  type AnthropicModelCapabilities,
  type AnthropicModelConfig,
  type AnthropicModelEntry,
  anthropicModels,
  defineAnthropicModel,
  type ListAnthropicModelsOptions,
  listAnthropicModels,
  mapAnthropicModel,
} from "./models.js";
export { ANTHROPIC_MESSAGES_ROUTE, type AnthropicProviderOptions, anthropicThinking, createAnthropicProvider } from "./provider.js";
