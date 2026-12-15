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
import { listOpenRouterModels, openRouterModels } from "./models.js";
import { createOpenRouterProvider, type OpenRouterRouting } from "./provider.js";

export const OPENROUTER_DEFAULT_API_KEY_REF = "env:OPENROUTER_API_KEY";
export interface OpenRouterProviderConfig {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); each defaults to the transport's. */
  readonly transport?: ProviderTransportConfig;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly models?: readonly ModelConfig[];
  readonly appUrl?: string;
  readonly appTitle?: string;
  readonly routing?: OpenRouterRouting;
}
export interface OpenRouterProviderPackageOptions {
  readonly id?: string;
  readonly fetch?: typeof fetch;
}
const strings: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };
const price: JsonSchema = { type: "number", minimum: 0 };
const configSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    apiKey: secretRefProperty(OPENROUTER_DEFAULT_API_KEY_REF),
    baseUrl: baseUrlProperty("OpenRouter API base; defaults to https://openrouter.ai/api/v1."),
    transport: transportProperty(),
    models: modelsProperty("Static catalog; otherwise each models() call fetches /models."),
    appUrl: { type: "string", pattern: "^https://[^/\\s]+", description: "HTTPS application URL sent as HTTP-Referer." },
    appTitle: { type: "string", maxLength: 100, pattern: "^[^\\r\\n]*$" },
    routing: {
      type: "object",
      additionalProperties: false,
      properties: {
        order: strings,
        only: strings,
        ignore: strings,
        quantizations: strings,
        allow_fallbacks: { type: "boolean" },
        require_parameters: { type: "boolean" },
        zdr: { type: "boolean" },
        data_collection: { type: "string", enum: ["allow", "deny"] },
        sort: { type: "string", enum: ["price", "throughput", "latency"] },
        max_price: {
          type: "object",
          additionalProperties: false,
          properties: { prompt: price, completion: price, request: price, image: price },
        },
      },
    },
  },
};
function definitionFor(options: OpenRouterProviderPackageOptions) {
  return defineProviderPackage<OpenRouterProviderConfig>({
    name: "@arnilo/prism-ai/openrouter",
    description: "OpenRouter provider package for Prism.",
    config: configSchema,
    setup: async (prism) => {
      if (prism.config.appUrl !== undefined) {
        const url = new URL(prism.config.appUrl);
        if (url.protocol !== "https:" || url.username || url.password)
          throw new Error("OpenRouter appUrl must be an HTTPS URL without credentials");
      }
      const id = options.id ?? "openrouter";
      return registerKeyedProvider(prism, {
        id,
        ref: OPENROUTER_DEFAULT_API_KEY_REF,
        label: "openrouter",
        create: ({ apiKey }) => createOpenRouterProvider({ ...prism.config, apiKey, id, fetch: options.fetch }),
        list: listOpenRouterModels,
        offline: openRouterModels,
        fetch: options.fetch,
      });
    },
  });
}
const definition = definitionFor({});
export default definition;
export function openrouter(options: OpenRouterProviderPackageOptions & OpenRouterProviderConfig = {}): PackageInstance {
  return providerPackageInstance(definition, definitionFor, ["id", "fetch"], options);
}
export {
  type ListOpenRouterModelsOptions,
  listOpenRouterModels,
  mapOpenRouterModel,
  OPENROUTER_DEFAULT_BASE_URL,
  type OpenRouterModelEntry,
  openRouterModels,
} from "./models.js";
export {
  createOpenRouterProvider,
  mapOpenRouterHttpError,
  mapOpenRouterUsage,
  type OpenRouterProviderOptions,
  type OpenRouterRouting,
  openrouterSession,
} from "./provider.js";
