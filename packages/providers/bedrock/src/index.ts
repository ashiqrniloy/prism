/**
 * `@arnilo/prism-ai/bedrock` — Amazon Bedrock provider package for Prism: registers the `bedrock` provider,
 * resolves a Bedrock API key from an `env:`/`keyring:` ref per request, and speaks the three wires
 * `bedrock-runtime` serves to API keys: Anthropic Messages (Claude), OpenAI Responses (closed GPT models)
 * and OpenAI Chat Completions (everything else).
 *
 * ```ts
 * import bedrock from "@arnilo/prism-ai/bedrock";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model: "bedrock/global.anthropic.claude-sonnet-5-5",
 *   packages: [bedrock],
 * });
 * ```
 *
 * The key is a ref, never a value. A ref that resolves to nothing records a `warn` status note and
 * registers the provider anyway; a run then fails with `credential_unavailable`. SigV4 (IAM access keys)
 * is not supported: mint a short-term Bedrock API key from IAM credentials instead.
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
import { BEDROCK_DEFAULT_REGION, bedrockModels } from "./models.js";
import { createBedrockProvider, type BedrockGuardrail } from "./provider.js";

/** The `apiKey` ref used when config names none: `BEDROCK_API_KEY`, like the other providers in `live.env`. */
export const BEDROCK_DEFAULT_API_KEY_REF = "env:BEDROCK_API_KEY";

/** The config a host (or a code instance) may set; every secret field is a ref, never a value. */
export interface BedrockProviderConfig {
  /** Wire ceilings (SSE event/buffer bytes, non-streamed body bytes); each defaults to the transport's. */
  readonly transport?: ProviderTransportConfig;
  /** An `env:`/`keyring:` ref; defaults to {@link BEDROCK_DEFAULT_API_KEY_REF}. */
  readonly apiKey?: string;
  /** AWS Region; defaults to `us-east-1`. */
  readonly region?: string;
  /** Endpoint family; defaults to runtime. */
  readonly endpoint?: "runtime" | "mantle";
  /** Mantle OpenAI API prefix; some models require `/openai/v1` rather than `/v1`. */
  readonly mantlePathPrefix?: "/v1" | "/openai/v1";
  /** Endpoint root override (VPC endpoint); defaults to `https://bedrock-runtime.{region}.amazonaws.com`. */
  readonly baseUrl?: string;
  /** Guardrail applied to every runtime Chat or Responses request; unsupported routes fail closed. */
  readonly guardrail?: BedrockGuardrail;
  /** Static catalog; replaces the offline one (`bedrockModels`). */
  readonly models?: readonly ModelConfig[];
}

/** Factory-only options: not JSON, so they cannot come from a manifest. */
export interface BedrockProviderPackageOptions {
  /** Provider id; defaults to `bedrock`. */
  readonly id?: string;
  /** Test seam: the transport every request uses. */
  readonly fetch?: typeof fetch;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    apiKey: secretRefProperty(BEDROCK_DEFAULT_API_KEY_REF),
    region: { type: "string", description: `AWS Region; defaults to ${BEDROCK_DEFAULT_REGION}.` },
    endpoint: { type: "string", enum: ["runtime", "mantle"], default: "runtime", description: "Bedrock endpoint family." },
    mantlePathPrefix: { type: "string", enum: ["/v1", "/openai/v1"], default: "/v1", description: "Mantle OpenAI API prefix." },
    baseUrl: baseUrlProperty("Endpoint root; defaults to https://bedrock-runtime.{region}.amazonaws.com."),
    guardrail: {
      type: "object",
      properties: {
        identifier: { type: "string", minLength: 1, pattern: "^[!-~]+$" },
        version: { type: "string", pattern: "^(DRAFT|[1-9][0-9]{0,7})$" },
      },
      required: ["identifier", "version"],
      additionalProperties: false,
    },
    transport: transportProperty(),
    models: modelsProperty("Static catalog; replaces the offline catalog."),
  },
  additionalProperties: false,
};

function definitionFor(options: BedrockProviderPackageOptions) {
  return defineProviderPackage<BedrockProviderConfig>({
    name: "@arnilo/prism-ai/bedrock",
    description: "Amazon Bedrock provider package for Prism.",
    config: configSchema,
    setup: async (prism) => {
      const id = options.id ?? "bedrock";
      const ref = prism.config.apiKey ?? BEDROCK_DEFAULT_API_KEY_REF;
      const resolve = (target: string, request?: ProviderRequest) => prism.credentials.resolve(target, request);
      // Register regardless: a credential problem must not turn into `Unknown provider`.
      if ((await resolve(ref)) === undefined) prism.status.note("warn", `bedrock: no API key at ${ref}`);
      const provider = createBedrockProvider({
        ...(prism.config.transport === undefined ? {} : { transport: prism.config.transport }),
        id,
        region: prism.config.region,
        endpoint: prism.config.endpoint,
        mantlePathPrefix: prism.config.mantlePathPrefix,
        baseUrl: prism.config.baseUrl,
        guardrail: prism.config.guardrail,
        apiKey: refSource(resolve, ref),
        fetch: options.fetch,
      });
      const catalog =
        prism.config.models ?? (id === "bedrock" ? bedrockModels : bedrockModels.map((model) => ({ ...model, provider: id })));
      // shortcut: offline catalog only; bedrock-runtime has no /models and ListInferenceProfiles carries no limits. Add discovery if users ask.
      prism.providers.register({ ...provider, models: async () => catalog });
    },
  });
}

const definition = definitionFor({});

/** Default package. Pass config through `packageConfig` or `bedrock({ ... })`. */
export default definition;

/** Instance with factory-only options; the secret ref, `region`, `baseUrl` and `models` are validated config. */
export function bedrock(options: BedrockProviderPackageOptions & BedrockProviderConfig = {}): PackageInstance {
  return providerPackageInstance(definition, definitionFor, ["id", "fetch"], options);
}

export {
  BEDROCK_DEFAULT_REGION,
  type BedrockModelConfig,
  type BedrockRoute,
  bedrockModels,
  bedrockRuntimeBaseUrl,
  defineBedrockModel,
  routeForBedrockModel,
} from "./models.js";
export {
  BEDROCK_CHAT_ROUTE,
  BEDROCK_MESSAGES_ROUTE,
  BEDROCK_RESPONSES_ROUTE,
  type BedrockGuardrail,
  type BedrockProviderOptions,
  createBedrockProvider,
} from "./provider.js";
