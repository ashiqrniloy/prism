// Plan 152 follow-up: the shared provider-package surface (`src/provider-kit/provider-package.ts`)
// that every `@arnilo/prism-provider-<vendor>` package builds on. These checks pin the pieces the
// 21 vendor packages rely on: ref-only schema properties, the two credential sources, the kernel
// envelope, and the factory/config split.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ModelConfig, ModelProvider, PackageAPI, ProviderRequest, Secret } from "../index.js";
import { CredentialUnavailableError } from "../index.js";
import {
  baseUrlProperty,
  createRoutedProvider,
  defineProviderPackage,
  keyedCatalog,
  modelEntrySchema,
  modelsProperty,
  optionalRefSource,
  providerPackageInstance,
  type RoutedProviderTokenCount,
  refSource,
  registerKeyedProvider,
  secretRefProperty,
} from "../provider-kit/index.js";
import { SECRET_SOURCE_FOR_REQUEST } from "../provider-kit/secret-source.js";
import { KERNEL_API_LEVEL, KERNEL_VERSION } from "../version.js";

const secret = (value: string) => ({ type: "api_key" as const, value });

describe("provider-package helpers", () => {
  it("provider_package_schema_properties_are_ref_only", () => {
    assert.deepEqual(secretRefProperty("env:ACME_KEY"), {
      type: "string",
      "x-prism-secret": true,
      default: "env:ACME_KEY",
      description: "An `env:` or `keyring:` ref the credentials slot resolves. A literal key is rejected.",
    });
    // An optional credential (Ollama) carries no default at all.
    assert.deepEqual(secretRefProperty(undefined, "Optional ref"), {
      type: "string",
      "x-prism-secret": true,
      description: "Optional ref",
    });
    assert.deepEqual(baseUrlProperty("Official base."), { type: "string", description: "Official base." });
    assert.deepEqual(baseUrlProperty(), { type: "string" });
    const models = modelsProperty("Static catalog.");
    assert.equal(models.items, modelEntrySchema, "the catalog property reuses the shared entry schema");
    assert.equal(models.description, "Static catalog.");
    assert.deepEqual(modelEntrySchema.required, ["provider", "model"]);
    assert.equal(modelEntrySchema.additionalProperties, false);
  });

  it("provider_package_ref_sources_fail_closed_without_a_value", async () => {
    const missing = refSource(async () => undefined, "env:ACME_KEY");
    await assert.rejects(missing, (error: unknown) => {
      assert.ok(error instanceof CredentialUnavailableError);
      assert.equal(error.code, "credential_unavailable");
      assert.match(error.message, /env:ACME_KEY/);
      return true;
    });
    // An empty secret is as unavailable as an absent one.
    await assert.rejects(
      refSource(async () => secret(""), "keyring:acme"),
      CredentialUnavailableError,
    );
    assert.equal(await refSource(async () => secret("live-key"), "env:ACME_KEY")(), "live-key");

    const optional = optionalRefSource(async () => undefined, "env:ACME_KEY");
    assert.equal(await optional(), undefined);
    assert.equal(await optionalRefSource(async () => secret(""), "env:ACME_KEY")(), undefined);
    assert.equal(await optionalRefSource(async () => secret("live-key"), "env:ACME_KEY")(), "live-key");
  });

  it("define_provider_package_sets_the_kernel_envelope", async () => {
    let setups = 0;
    const definition = defineProviderPackage<{ apiKey?: string }>({
      name: "@arnilo/prism-provider-acme",
      description: "Acme provider package for Prism.",
      config: {
        type: "object",
        properties: { apiKey: secretRefProperty("env:ACME_KEY") },
        additionalProperties: false,
      },
      setup(prism) {
        setups += 1;
        assert.equal(prism.config.apiKey, "env:ACME_KEY");
      },
    });
    assert.equal(definition.name, "@arnilo/prism-provider-acme");
    assert.equal(definition.description, "Acme provider package for Prism.");
    assert.equal(definition.version, KERNEL_VERSION);
    assert.deepEqual(definition.requires, { api: KERNEL_API_LEVEL });
    assert.deepEqual(definition.capabilities, ["credentials"], "a provider package resolves credentials by default");
    assert.equal(definition.config?.properties?.apiKey?.default, "env:ACME_KEY");
    assert.equal(typeof definition, "function");
    const instance = definition({ apiKey: "env:ACME_KEY" });
    assert.equal(instance.definition, definition);
    assert.equal(setups, 0, "defineProviderPackage never runs setup; the loader does");

    const bare = defineProviderPackage({
      name: "@arnilo/prism-provider-acme-bridge",
      description: "Bridge with no credential of its own.",
      capabilities: [],
      config: { type: "object", properties: {}, additionalProperties: false },
      setup() {},
    });
    assert.deepEqual(bare.capabilities, [], "a package that resolves no credentials declares none");
  });

  it("provider_package_instance_splits_factory_options_from_config", () => {
    const base = defineProviderPackage<{ apiKey?: string }>({
      name: "@arnilo/prism-provider-acme",
      description: "Acme provider package for Prism.",
      config: { type: "object", properties: { apiKey: secretRefProperty("env:ACME_KEY") }, additionalProperties: false },
      setup() {},
    });
    const factoryCalls: { id?: string; fetch?: typeof fetch }[] = [];
    const definitionFor = (options: { id?: string; fetch?: typeof fetch }) => {
      factoryCalls.push(options);
      return base;
    };
    const fakeFetch = (() => Promise.reject(new Error("never called"))) as unknown as typeof fetch;

    const withFactory = providerPackageInstance(base, definitionFor, ["id", "fetch"], {
      apiKey: "env:ACME_KEY",
      id: "acme-eu",
      fetch: fakeFetch,
    });
    assert.deepEqual(factoryCalls, [{ id: "acme-eu", fetch: fakeFetch }]);
    assert.deepEqual(withFactory.config, { apiKey: "env:ACME_KEY" }, "factory options never leak into config");

    // No factory option set: the base definition is reused, and an explicitly undefined factory
    // option counts as unset (the hand-written split behaved the same way).
    factoryCalls.length = 0;
    const plain = providerPackageInstance(base, definitionFor, ["id", "fetch"], { apiKey: "env:ACME_KEY", id: undefined });
    assert.deepEqual(factoryCalls, []);
    assert.equal(plain.definition, base);
    assert.deepEqual(plain.config, { apiKey: "env:ACME_KEY" });
  });
});

// Plan 257 Task 6: one keyed registration path with an offline catalog fallback.
describe("registerKeyedProvider", () => {
  const offline: readonly ModelConfig[] = [{ provider: "acme", model: "offline-1", limits: { contextWindow: 1000, maxOutputTokens: 10 } }];
  const live: readonly ModelConfig[] = [{ provider: "other-id", model: "live-1" }];

  function fakeApi(config: Record<string, unknown>, value: string | undefined) {
    const notes: { level: string; message: string }[] = [];
    const requests: (ProviderRequest | undefined)[] = [];
    let registered: ModelProvider | undefined;
    const api = {
      config,
      credentials: {
        resolve: async (_ref: string, request?: ProviderRequest): Promise<Secret | undefined> => {
          requests.push(request);
          return value === undefined ? undefined : { type: "api_key", value };
        },
      },
      status: { note: (level: string, message: string) => notes.push({ level, message }) },
      providers: { register: (provider: ModelProvider) => (registered = provider) },
    } as unknown as PackageAPI<Record<string, unknown>>;
    return { api, notes, requests, provider: () => registered! };
  }

  it("keyed_provider_falls_back_to_offline_catalog_on_discovery_failure", async () => {
    const fake = fakeApi({ transport: { maxCatalogBytes: 123 } }, "k");
    const seen: unknown[] = [];
    await registerKeyedProvider(fake.api, {
      id: "acme-2",
      ref: "env:ACME",
      label: "acme",
      create: () => ({ id: "acme-2", async *generate() {} }),
      list: async (options) => {
        seen.push(options.maxBodyBytes, await options.apiKey());
        throw new Error("Response body exceeds 123 bytes");
      },
      offline,
    });
    const models = await fake.provider().models!();
    assert.deepEqual(seen, [123, "k"]);
    assert.deepEqual(
      models.map((model) => [model.provider, model.model]),
      [["acme-2", "offline-1"]],
    );
    assert.deepEqual(fake.notes, []);
  });

  it("keyed_provider_keeps_a_routed_providers_countTokens", async () => {
    const register = async (countTokens?: RoutedProviderTokenCount) => {
      const fake = fakeApi({}, "k");
      const route = { format: "openai-chat", path: "/c", ...(countTokens ? { countTokens } : {}) } as const;
      await registerKeyedProvider(fake.api, {
        id: "acme",
        ref: "env:ACME",
        label: "acme",
        create: () => createRoutedProvider({ id: "acme", baseUrl: "https://acme.test", routes: { chat: route } }),
      });
      return fake.provider();
    };
    assert.equal("countTokens" in (await register()), false, "no endpoint, no member");
    assert.equal(typeof (await register({ path: "/count", body: (body) => body, tokens: () => 1 })).countTokens, "function");
  });

  it("keyed_provider_uses_offline_catalog_without_a_key", async () => {
    const fake = fakeApi({}, undefined);
    await registerKeyedProvider(fake.api, {
      id: "acme",
      ref: "env:ACME",
      label: "acme",
      create: () => ({ id: "acme", async *generate() {} }),
      list: async (options) => {
        await options.apiKey();
        return live;
      },
      offline,
    });
    assert.deepEqual(fake.notes, [{ level: "warn", message: "acme: no API key at env:ACME" }]);
    assert.deepEqual(await fake.provider().models!(), offline);
  });

  it("keyed_provider_resolves_the_ref_with_the_request", async () => {
    const fake = fakeApi({ apiKey: "keyring:acme" }, "k");
    let source: (() => Promise<string | undefined>) | undefined;
    await registerKeyedProvider(fake.api, {
      id: "acme",
      ref: "env:ACME",
      label: "acme",
      create: ({ apiKey }) => {
        source = apiKey;
        return { id: "acme", async *generate() {} };
      },
      auth: (ref) => [{ kind: "api-key", ref }],
    });
    const request = { principal: { id: "user-1" } } as unknown as ProviderRequest;
    const forRequest = (source as unknown as Record<symbol, (request: ProviderRequest) => Promise<string>>)[SECRET_SOURCE_FOR_REQUEST]!;
    assert.equal(await forRequest(request), "k");
    assert.equal(fake.requests.at(-1), request);
    assert.deepEqual(fake.provider().auth, [{ kind: "api-key", ref: "keyring:acme" }]);
  });

  it("keyed_catalog_prefers_configured_then_live_and_rethrows_without_offline", async () => {
    assert.deepEqual(await keyedCatalog({ id: "acme", configured: live, list: async () => [], offline }), live);
    assert.deepEqual(await keyedCatalog({ id: "acme", list: async () => live, offline }), live);
    assert.deepEqual(await keyedCatalog({ id: "acme", offline }), offline);
    await assert.rejects(keyedCatalog({ id: "acme", list: async () => Promise.reject(new Error("down")) }), /down/);
  });

  it("live_discovery_without_price_keeps_offline_price", async () => {
    const curated: readonly ModelConfig[] = [
      { provider: "acme", model: "both", cost: { input: 1, output: 2, cacheRead: 0.1, currency: "USD", unit: "per_million_tokens" } },
      { provider: "acme", model: "unlisted", cost: { input: 9, output: 9 } },
      { provider: "acme", model: "unpriced" },
    ];
    const list = async (): Promise<readonly ModelConfig[]> => [
      { provider: "acme", model: "both", limits: { contextWindow: 7 } },
      { provider: "acme", model: "unpriced" },
      { provider: "acme", model: "new" },
    ];
    assert.deepEqual(await keyedCatalog({ id: "acme", list, offline: curated }), [
      { provider: "acme", model: "both", limits: { contextWindow: 7 }, cost: curated[0]!.cost },
      { provider: "acme", model: "unpriced" },
      { provider: "acme", model: "new" },
    ]);
    // A live price stands whole: the offline cache rate is not mixed into it.
    const priced: readonly ModelConfig[] = [{ provider: "acme", model: "both", cost: { input: 3 } }];
    assert.deepEqual(await keyedCatalog({ id: "acme", list: async () => priced, offline: curated }), priced);
    // A host's own list says what the host wants, so a missing price stays missing.
    const configured: readonly ModelConfig[] = [{ provider: "acme", model: "both" }];
    assert.deepEqual(await keyedCatalog({ id: "acme", configured, list, offline: curated }), configured);
  });
});
