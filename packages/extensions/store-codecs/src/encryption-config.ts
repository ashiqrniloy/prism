import type { JsonSchema, PackageAPI } from "@arnilo/prism";
import type { HostKms } from "@arnilo/prism-extensions/keyring";
import type { ContentKmsEncryption } from "./codec.js";

/** The service a package provides with its `HostKms`, for `encryption` in the config of a SQL store. */
export const PERSISTENCE_KMS_SERVICE = "persistence.kms";

/** `encryption` in the config of the SQL store packages. */
export interface StoreEncryptionConfig extends Omit<ContentKmsEncryption, "kms"> {
  /** `true` encrypts with the `persistence.kms` service. `false` is the same as no `encryption`. */
  readonly enabled: boolean;
}

/** The schema of {@link StoreEncryptionConfig}. A project manifest cannot turn encryption off. */
export const STORE_ENCRYPTION_CONFIG_SCHEMA: JsonSchema = {
  "x-prism-authority": true,
  // Documentation only, and what `packageConformance` loads: it has no key service.
  examples: [{ enabled: false }],
  type: "object",
  description: `Encrypts stored content with one data key per tenant. The "${PERSISTENCE_KMS_SERVICE}" service wraps the keys: list the package that provides it before the store.`,
  properties: {
    enabled: { type: "boolean" },
    search: { type: "string", enum: ["labels", "off"] },
    cacheMs: { type: "integer", minimum: 1 },
    kmsTimeoutMs: { type: "integer", minimum: 1 },
  },
  required: ["enabled"],
  additionalProperties: false,
};

/** The store's `encryption` option from its package config. Without the service it throws `missing_service`. */
export function configuredEncryption(
  config: StoreEncryptionConfig | undefined,
  services: Pick<PackageAPI["services"], "require">,
): ContentKmsEncryption | undefined {
  if (!config?.enabled) return undefined;
  const { enabled: _enabled, ...options } = config;
  return { ...options, kms: services.require<HostKms>(PERSISTENCE_KMS_SERVICE) };
}
