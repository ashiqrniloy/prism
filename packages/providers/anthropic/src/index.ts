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
 * `agent.models` still lists the offline catalog; a run then fails with `credential_unavailable`.
 * Claude Console API keys only: Anthropic does not allow third-party products to route Claude.ai
 * subscription credentials.
 */
import type { JsonSchema, ModelConfig, PackageInstance, ProviderRequest } from "@arnilo/prism";
import {
  baseUrlProperty,
  defineProviderPackage,
  modelsProperty,
  type ProviderTransportConfig,
  providerPackageInstance,
  refSource,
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
  /** Static catalog. When absent, `models()` asks `GET /v1/models` (the offline catalog without a key). */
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
    setup: async (prism) => {
      const id = options.id ?? "anthropic";
      const ref = prism.config.apiKey ?? ANTHROPIC_DEFAULT_API_KEY_REF;
      const resolve = (target: string, request?: ProviderRequest) => prism.credentials.resolve(target, request);
      const apiKey = refSource(resolve, ref);
      // Register regardless: a credential problem must not turn into `Unknown provider`.
      if ((await resolve(ref)) === undefined) prism.status.note("warn", `anthropic: no API key at ${ref}`);
      const baseUrl = prism.config.baseUrl;
      const provider = createAnthropicProvider({
        ...(prism.config.transport === undefined ? {} : { transport: prism.config.transport }),
        id,
        baseUrl,
        apiKey,
        fetch: options.fetch,
      });
      const configured = prism.config.models;
      prism.providers.register({
        ...provider,
        async models() {
          if (configured !== undefined) return configured;
          if ((await resolve(ref)) === undefined)
            return id === "anthropic" ? anthropicModels : anthropicModels.map((model) => ({ ...model, provider: id }));
          return listAnthropicModels({ provider: id, baseUrl, apiKey, fetch: options.fetch });
        },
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
