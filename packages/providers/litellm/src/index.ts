import { type JsonSchema, type ModelConfig, type PackageInstance } from "@arnilo/prism";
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
import { assertLiteLLMBaseUrl } from "./base-url.js";
import { LITELLM_DEFAULT_BASE_URL, listLiteLLMModels } from "./models.js";
import { createLiteLLMProvider } from "./provider.js";

export const LITELLM_DEFAULT_API_KEY_REF = "env:LITELLM_API_KEY";

export interface LiteLLMProviderConfig {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); each defaults to the transport's. */
  readonly transport?: ProviderTransportConfig;
  /** An `env:`/`keyring:` ref; defaults to {@link LITELLM_DEFAULT_API_KEY_REF}. */
  readonly apiKey?: string;
  /** Proxy base; `http:` only for a loopback host. Defaults to `http://127.0.0.1:4000`. */
  readonly baseUrl?: string;
  /** Static catalog. When absent, `models()` asks `GET /model/info` (fallback `/v1/models`). */
  readonly models?: readonly ModelConfig[];
}

export interface LiteLLMProviderPackageOptions {
  readonly id?: string;
  readonly fetch?: typeof fetch;
}

const configSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    apiKey: secretRefProperty(LITELLM_DEFAULT_API_KEY_REF),
    baseUrl: baseUrlProperty("LiteLLM Proxy base; defaults to http://127.0.0.1:4000. Plain http is accepted only for loopback."),
    transport: transportProperty(),
    models: modelsProperty("Static catalog; otherwise each models() call fetches /model/info."),
  },
};

function definitionFor(options: LiteLLMProviderPackageOptions) {
  return defineProviderPackage<LiteLLMProviderConfig>({
    name: "@arnilo/prism-ai/litellm",
    description: "LiteLLM Proxy provider package for Prism: one Chat route with per-call proxy telemetry.",
    config: configSchema,
    setup: (prism) => {
      const id = options.id ?? "litellm";
      const baseUrl = prism.config.baseUrl ?? LITELLM_DEFAULT_BASE_URL;
      assertLiteLLMBaseUrl(baseUrl);
      return registerKeyedProvider(prism, {
        id,
        ref: LITELLM_DEFAULT_API_KEY_REF,
        label: "litellm",
        // A proxy started without a master key accepts anonymous requests, so no key is not an error.
        missingKeyNote: (ref) => ({ level: "info", message: `litellm: no key at ${ref}; requests are sent without Authorization` }),
        create: ({ apiKey, transport }) =>
          createLiteLLMProvider({ ...(transport === undefined ? {} : { transport }), id, baseUrl, apiKey, fetch: options.fetch }),
        // No offline catalog: a proxy's deployments are the host's own.
        list: (listOptions) => listLiteLLMModels({ ...listOptions, baseUrl }),
        auth: (ref) => [{ kind: "api-key", ref }],
        fetch: options.fetch,
      });
    },
  });
}

const definition = definitionFor({});
export default definition;

export function litellm(options: LiteLLMProviderPackageOptions & LiteLLMProviderConfig = {}): PackageInstance {
  return providerPackageInstance(definition, definitionFor, ["id", "fetch"], options);
}

export { assertLiteLLMBaseUrl, isLoopbackHost } from "./base-url.js";
export {
  LITELLM_CALL_ID_HEADER,
  LITELLM_HEADER_VALUE_LIMIT,
  LITELLM_HEADERS,
  type LiteLLMTelemetry,
  liteLLMUsageMetadata,
  readLiteLLMApiBase,
  readLiteLLMCost,
  readLiteLLMHeaders,
} from "./headers.js";
export {
  groupLiteLLMModelInfo,
  LITELLM_DEFAULT_BASE_URL,
  type ListLiteLLMModelsOptions,
  type LiteLLMModelInfoEntry,
  listLiteLLMModels,
} from "./models.js";
export {
  createLiteLLMProvider,
  LITELLM_CALL_ID_METADATA,
  type LiteLLMProviderOptions,
  litellmHttpError,
  mapLiteLLMUsage,
} from "./provider.js";
export {
  LITELLM_SPEND_WAIT_MS,
  type LiteLLMSpendLogsOptions,
  type LiteLLMSpendLogsResult,
  type LiteLLMSpendRow,
  litellmSpendLogs,
  normalizeSpendRow,
} from "./spend-logs.js";
