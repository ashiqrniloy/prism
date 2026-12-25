/**
 * The shared provider-package surface: the pieces every `@arnilo/prism-provider-<vendor>` package
 * repeats verbatim — the ref-only secret property, the base-URL and static-catalog properties, the
 * `SecretSource` wrappers, the `definePackage` envelope, and the named-factory split
 * between factory-only options and validated config.
 *
 * Nothing here is vendor-specific: a package supplies its own config schema, provider factory, and
 * `setup` body (plan 152 follow-up, replacing ~70 hand-copied lines per package).
 */

import type { ModelConfig } from "../contracts-core/content.js";
import type { AuthMethod, ModelProvider, ProviderRequest } from "../contracts-core/provider.js";
import type { Secret } from "../contracts-core/resources.js";
import { CredentialUnavailableError } from "../credentials/errors.js";
import type { PackageAPI, PackageDefinition, PackageInstance } from "../packages/api.js";
import type { Capability } from "../packages/capabilities.js";
import { definePackage } from "../packages/define.js";
import type { JsonSchema } from "../packages/schema.js";
import { KERNEL_API_LEVEL, KERNEL_VERSION } from "../version.js";
import { SECRET_SOURCE_FOR_REQUEST } from "./secret-source.js";

/** The description every ref-only secret property carries unless a vendor passes its own. */
const DEFAULT_SECRET_REF_DESCRIPTION = "An `env:` or `keyring:` ref the credentials slot resolves. A literal key is rejected.";

/**
 * The `ModelConfig` subset a host may pin in a provider package's `models` config. Every listed key
 * is validated; `metadata` is the escape hatch for anything else.
 */
export const modelEntrySchema: JsonSchema = {
  type: "object",
  properties: {
    provider: { type: "string", minLength: 1 },
    model: { type: "string", minLength: 1 },
    displayName: { type: "string" },
    capabilities: { type: "object", additionalProperties: true },
    limits: { type: "object", additionalProperties: true },
    cost: { type: "object", additionalProperties: true },
    cache: { type: "object", additionalProperties: true },
    compat: { type: "object", additionalProperties: true },
    parameters: { type: "object", additionalProperties: true },
    metadata: { type: "object", additionalProperties: true },
  },
  required: ["provider", "model"],
  additionalProperties: false,
};

/**
 * A ref-only secret config property. `ref` becomes the schema `default`; omit it for an optional
 * credential (Ollama's `apiKey`) so the schema carries no default at all. `description` defaults to
 * the canonical ref sentence; pass one for a vendor-specific field.
 */
export function secretRefProperty(ref?: string, description = DEFAULT_SECRET_REF_DESCRIPTION): JsonSchema {
  return {
    type: "string",
    "x-prism-secret": true,
    ...(ref !== undefined ? { default: ref } : {}),
    description,
  };
}

/** A base-URL config property. */
export function baseUrlProperty(description?: string): JsonSchema {
  return { type: "string", ...(description !== undefined ? { description } : {}) };
}

/**
 * The `transport` config property: the provider's wire ceilings (SSE event bytes, SSE buffer bytes, non-streamed body
 * bytes). Each defaults to the provider-kit transport's value. The host sets them; a provider response never can.
 */
export interface ProviderTransportConfig {
  readonly maxEventBytes?: number;
  readonly maxBufferBytes?: number;
  readonly maxResponseBodyBytes?: number;
  /** The `/models` catalog body, for a package that discovers one; each package names its default. */
  readonly maxCatalogBytes?: number;
}

/** The {@link ProviderTransportConfig} schema; pass the stream keys to `createRoutedProvider({ streamLimits })`. */
export function transportProperty(): JsonSchema {
  const bytes: JsonSchema = { type: "integer", minimum: 1 };
  return {
    type: "object",
    additionalProperties: false,
    properties: { maxEventBytes: bytes, maxBufferBytes: bytes, maxResponseBodyBytes: bytes, maxCatalogBytes: bytes },
    description: "Wire ceilings: SSE event bytes, SSE buffer bytes, non-streamed (error) body bytes, and the model catalog body.",
  };
}

/** The static-catalog config property; `models()` falls back to discovery or the curated catalog. */
export function modelsProperty(description?: string): JsonSchema {
  return {
    type: "array",
    items: modelEntrySchema,
    ...(description !== undefined ? { description } : {}),
  };
}

/**
 * A lazily resolved secret: the only shape a low-level provider factory, discovery helper, or kit
 * client accepts for a credential. A literal string does not type-check; build one with
 * {@link refSource} / {@link optionalRefSource} from an `env:`/`keyring:` ref.
 */
export type SecretSource = () => Promise<string | undefined>;

/**
 * A `SecretSource` that resolves `ref` through the credentials slot on every call. The provider request, when the
 * caller has one, is passed on, so the slot learns the call's session and principal (`CredentialContext`).
 */
export function refSource(resolve: (ref: string) => Promise<Secret | undefined>, ref: string): () => Promise<string>;
export function refSource(
  resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>,
  ref: string,
): () => Promise<string>;
export function refSource(
  resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>,
  ref: string,
): () => Promise<string> {
  const read = async (request?: ProviderRequest): Promise<string> => {
    const secret = await resolve(ref, request);
    if (secret === undefined || secret.value === "") throw new CredentialUnavailableError(ref);
    return secret.value;
  };
  return Object.assign(() => read(), { [SECRET_SOURCE_FOR_REQUEST]: (request: ProviderRequest) => read(request) });
}

/** An optional ref: an unresolved credential is `undefined`, never an error. */
export function optionalRefSource(resolve: (ref: string) => Promise<Secret | undefined>, ref: string): () => Promise<string | undefined>;
export function optionalRefSource(
  resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>,
  ref: string,
): () => Promise<string | undefined>;
export function optionalRefSource(
  resolve: (ref: string, request?: ProviderRequest) => Promise<Secret | undefined>,
  ref: string,
): () => Promise<string | undefined> {
  const read = async (request?: ProviderRequest): Promise<string | undefined> => {
    const secret = await resolve(ref, request);
    return secret?.value === "" ? undefined : secret?.value;
  };
  return Object.assign(() => read(), { [SECRET_SOURCE_FOR_REQUEST]: (request: ProviderRequest) => read(request) });
}

export interface ProviderPackageDefinitionSpec<Config> {
  /** npm name, e.g. `@arnilo/prism-ai/hyper`. */
  readonly name: string;
  /** One line, shown in `agent.inspect()`. */
  readonly description: string;
  /** Validated config schema. Build it from {@link secretRefProperty} / {@link baseUrlProperty} / {@link modelsProperty}. */
  readonly config: JsonSchema;
  /** Capabilities to declare. Defaults to `["credentials"]`; pass `[]` for a package that resolves none. */
  readonly capabilities?: readonly Capability[];
  /** Registers this package's providers. Runs once per loaded instance. */
  setup(prism: PackageAPI<Config>): void | Promise<void>;
}

/**
 * `definePackage` with the provider-package envelope: the kernel version, the `prism` requirement,
 * and the `credentials` capability. Vendor-specific behavior stays in `config` and `setup`.
 */
export function defineProviderPackage<Config extends object = Readonly<Record<string, never>>>(
  spec: ProviderPackageDefinitionSpec<Config>,
): PackageDefinition<Config> {
  return definePackage<Config>({
    name: spec.name,
    version: KERNEL_VERSION,
    description: spec.description,
    requires: { api: KERNEL_API_LEVEL },
    capabilities: spec.capabilities ?? ["credentials"],
    config: spec.config,
    setup: spec.setup,
  });
}

/**
 * The named factory every provider package exports: splits `factoryKeys` (non-JSON options such as
 * `id`, `fetch`, `userAgent`, `oauth`, a host model) out of the validated config, and picks the
 * per-instance definition only when at least one factory option is set.
 */
export function providerPackageInstance<Config extends object, Options extends object>(
  definition: PackageDefinition<Config>,
  definitionFor: (options: Options) => PackageDefinition<Config>,
  factoryKeys: readonly (keyof Options & string)[],
  options: Options & Config,
): PackageInstance {
  const factory: Record<string, unknown> = {};
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if ((factoryKeys as readonly string[]).includes(key)) {
      // An explicitly undefined factory option is "not set", matching the hand-written split.
      if (value !== undefined) factory[key] = value;
    } else {
      config[key] = value;
    }
  }
  const target = Object.keys(factory).length === 0 ? definition : definitionFor(factory as Options);
  return target(config as Partial<Config>);
}

/** The config keys {@link registerKeyedProvider} reads; a package's own keys ride alongside. */
export interface KeyedProviderConfig {
  /** An `env:`/`keyring:` ref; defaults to the spec's `ref`. */
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly transport?: ProviderTransportConfig;
  /** A static catalog: when set, `models()` answers it and never discovers. */
  readonly models?: readonly ModelConfig[];
}

/** What {@link keyedCatalog} answers from. */
export interface KeyedCatalogSpec {
  /** The provider id; offline entries are re-stamped with it. */
  readonly id: string;
  /** The host's static catalog: answered as is when set. */
  readonly configured?: readonly ModelConfig[];
  /** Live discovery. A throw (no key, HTTP error, oversize body) falls back to `offline`. */
  readonly list?: () => Promise<readonly ModelConfig[]>;
  /**
   * The package's curated catalog: the answer when `list` fails, and the price of a listed model that came without one.
   * Without it, a failed `list` rethrows, so the loader asks again later.
   */
  readonly offline?: readonly ModelConfig[];
}

/**
 * The one keyed-catalog rule: the configured list; else live discovery; else (discovery failed, or there is none) the
 * offline catalog. With no offline catalog a discovery failure rethrows: the loader does not cache a rejection.
 * A listed model without a `cost` takes the whole `cost` of the offline entry with the same id; a live one is never mixed.
 */
export async function keyedCatalog(spec: KeyedCatalogSpec): Promise<readonly ModelConfig[]> {
  if (spec.configured !== undefined) return spec.configured;
  const offline = spec.offline?.map((model) => (model.provider === spec.id ? model : { ...model, provider: spec.id }));
  if (spec.list === undefined) return offline ?? [];
  let live: readonly ModelConfig[];
  try {
    live = await spec.list();
  } catch (error) {
    if (offline !== undefined) return offline;
    throw error;
  }
  if (offline === undefined) return live;
  const costs = new Map(offline.map((model) => [model.model, model.cost]));
  return live.map((model) => {
    const cost = model.cost === undefined ? costs.get(model.model) : undefined;
    return cost === undefined ? model : { ...model, cost };
  });
}

/** The options {@link RegisterKeyedProviderSpec.list} receives. */
export interface KeyedProviderListOptions {
  readonly provider: string;
  readonly apiKey: SecretSource;
  readonly baseUrl?: string;
  /** `transport.maxCatalogBytes`, when the host set it; the package's own default applies otherwise. */
  readonly maxBodyBytes?: number;
  readonly fetch?: typeof fetch;
}

export interface RegisterKeyedProviderSpec {
  /** The provider id. */
  readonly id: string;
  /** The default `apiKey` ref, used when config names none. */
  readonly ref: string;
  /** The name in the missing-key status note. */
  readonly label: string;
  /** The note recorded when the ref resolves to nothing; defaults to `warn` `<label>: no API key at <ref>`. */
  readonly missingKeyNote?: (ref: string) => { readonly level: "info" | "warn"; readonly message: string };
  /** Builds the provider. `apiKey` resolves the ref through the credentials slot with each request. */
  create(options: {
    readonly apiKey: SecretSource;
    readonly baseUrl?: string;
    readonly transport?: ProviderTransportConfig;
  }): ModelProvider;
  /** Live discovery behind `models()`. Discovery has no request, so the ref resolves without one. */
  readonly list?: (options: KeyedProviderListOptions) => Promise<readonly ModelConfig[]>;
  /** The package's curated catalog: the answer when discovery fails or there is none. */
  readonly offline?: readonly ModelConfig[];
  /** Declared auth methods for the configured ref (a host's login UI). */
  readonly auth?: (ref: string) => readonly AuthMethod[];
  /** Test seam passed to `list`. */
  readonly fetch?: typeof fetch;
}

/**
 * The keyed provider package's `setup`: resolves the configured ref (notes a missing key, registers regardless, so a
 * credential problem never becomes `Unknown provider`), builds the provider with a request-aware secret source, and
 * answers `models()` through {@link keyedCatalog} with discovery bounded by `transport.maxCatalogBytes`.
 */
export async function registerKeyedProvider<Config extends KeyedProviderConfig>(
  prism: PackageAPI<Config>,
  spec: RegisterKeyedProviderSpec,
): Promise<void> {
  const ref = prism.config.apiKey ?? spec.ref;
  const resolve = (target: string, request?: ProviderRequest) => prism.credentials.resolve(target, request);
  const apiKey = refSource(resolve, ref);
  if ((await resolve(ref)) === undefined) {
    const note = spec.missingKeyNote?.(ref) ?? { level: "warn" as const, message: `${spec.label}: no API key at ${ref}` };
    prism.status.note(note.level, note.message);
  }
  const { baseUrl, transport, models: configured } = prism.config;
  const provider = spec.create({
    apiKey,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(transport === undefined ? {} : { transport }),
  });
  const list = spec.list;
  const maxBodyBytes = transport?.maxCatalogBytes;
  prism.providers.register({
    ...provider,
    ...(spec.auth === undefined ? {} : { auth: spec.auth(ref) }),
    models: () =>
      keyedCatalog({
        id: spec.id,
        ...(configured === undefined ? {} : { configured }),
        ...(spec.offline === undefined ? {} : { offline: spec.offline }),
        ...(list === undefined
          ? {}
          : {
              list: () =>
                list({
                  provider: spec.id,
                  apiKey,
                  ...(baseUrl === undefined ? {} : { baseUrl }),
                  ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
                  ...(spec.fetch === undefined ? {} : { fetch: spec.fetch }),
                }),
            }),
      }),
  });
}
