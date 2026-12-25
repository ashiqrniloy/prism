/**
 * `@arnilo/prism-extensions/keyring` — the `credentials` slot backed by the OS keyring, an
 * encrypted file or a remote secret manager.
 *
 * ```ts
 * import keyring from "@arnilo/prism-extensions/keyring";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model: "anthropic/claude-sonnet-4-5",
 *   packages: [keyring({ backend: "os", service: "prism" })],
 * });
 * ```
 *
 * The package claims the slot with `prism.slots.credentials.provide`. `keyring:<name>` refs read the
 * backend; every other ref (`env:NAME`, …) delegates to `prism.slots.credentials.default`, so the
 * kernel's `env:` resolver keeps working. `store`/`delete` write the backend, which is what the
 * kernel's `secret` host request and a provider's OAuth login persist through.
 *
 * Fail closed: when the OS keyring is unavailable, or the encrypted file cannot be opened, setup
 * records a `warn` status note, still claims the slot, and every `keyring:` read answers `undefined`
 * while `store`/`delete` throw `KeyringUnavailableError`. There is never a plaintext fallback.
 *
 * Cost: one backend read per `resolve` for the OS backend (no cache); the file backend decrypts at
 * setup and serves reads from memory, with one `stat` per read and a re-decrypt only when another
 * writer changed the file. A KMS vault makes one unwrap per decrypt and one wrap per write. Writes
 * take `<path>.lock` (see `createEncryptedCredentialStore`). A name in `remote` is read from Vault, AWS
 * Secrets Manager or Google Secret Manager instead: one request per name per `remoteCacheMs`, on first use.
 */

import { createHash } from "node:crypto";
import {
  type CredentialContext,
  type CredentialResolver,
  createEnvRefCredentialResolver,
  definePackage,
  type JsonSchema,
  type PackageInstance,
  type Principal,
  type Secret,
} from "@arnilo/prism";
import { errorMessage } from "@arnilo/prism/util";
import manifest from "../../package.json" with { type: "json" };
import type { RemoteSecrets } from "./backends/cache.js";
import {
  openRemoteSecrets,
  type RemoteBackendsConfig,
  type RemoteSdkLoaders,
  type RemoteSecretConfig,
  remoteConfigProperties,
} from "./backends/config.js";
import { type EncryptedCredentialStore, openEncryptedCredentialStore, type StoredCredentialStore } from "./encrypted-store.js";
import { CredentialStoreError, KeyringUnavailableError } from "./errors.js";
import {
  createKeychainCredentialStore,
  type KeychainProbeOptions,
  type KeychainProbeResult,
  probeKeychainAvailability,
} from "./keychain-store.js";
import { type HostKms, isHostKms } from "./kms.js";

export type { AwsBackendConfig, AwsSecretsManagerLoader, AwsSecretsManagerModule } from "./backends/aws.js";
export type { RemoteBackendsConfig, RemoteSdkLoaders, RemoteSecretConfig } from "./backends/config.js";
export type { GcpBackendConfig, GoogleAuthLoader, GoogleAuthModule } from "./backends/gcp.js";
export type { SecretLocation } from "./backends/types.js";
export type { VaultBackendConfig } from "./backends/vault.js";
export type { EncryptedCredentialStore, StoredCredentialStore } from "./encrypted-store.js";
export {
  createEncryptedCredentialStore,
  openEncryptedCredentialStore,
  rotateEncryptedCredentialStorePassphrase,
} from "./encrypted-store.js";
export { assertScryptParameters, decryptBytes, encryptBytes, resolveScryptParameters } from "./envelope.js";
export {
  CredentialDecryptError,
  CredentialStoreError,
  CredentialStoreLockedError,
  CredentialStoreTimeoutError,
  CredentialStoreUnavailableError,
  isCredentialDecryptError,
  isCredentialStoreError,
  isCredentialStoreUnavailableError,
  KeyringUnavailableError,
  WeakKdfParametersError,
} from "./errors.js";
export type { FileCredentialStore, FileCredentialStoreLimits, FileCredentialStoreOptions } from "./file-store.js";
export { createFileCredentialStore } from "./file-store.js";
export type { KeychainCredentialStore, KeychainProbeOptions, KeychainProbeResult } from "./keychain-store.js";
export {
  createKeychainCredentialStore,
  KEYCHAIN_PROBE_ACCOUNT,
  probeKeychainAvailability,
  runKeychainOperation,
} from "./keychain-store.js";
export type { HostKms, HostKmsCryptoOptions, KmsEnvelope } from "./kms.js";
export { createMemoryHostKms, decryptWithHostKms, encryptWithHostKms, KMS_ENVELOPE_VERSION, kmsBuffersEqual } from "./kms.js";
export {
  DEFAULT_KMS_TIMEOUT_MS,
  DEFAULT_MAX_ENVELOPE_FILE_BYTES,
  DEFAULT_MAX_KEYCHAIN_PAYLOAD_BYTES,
  DEFAULT_MAX_SCRYPT_MEMORY_BYTES,
  DEFAULT_MAX_VAULT_BYTES,
  DEFAULT_REMOTE_CACHE_MS,
  DEFAULT_REMOTE_TIMEOUT_MS,
  DEFAULT_VAULT_KMS_TIMEOUT_MS,
} from "./limits.js";
export type { ExtendedOAuthCredentialStore } from "./resolver.js";
export { createOAuthCredentialSink, createOAuthCredentialStoreAdapter, createStoredCredentialResolver } from "./resolver.js";
export type {
  EncryptedCredentialStoreLimits,
  EncryptedCredentialStoreOptions,
  EncryptedEnvelope,
  KeychainCredentialStoreOptions,
  KmsEncryptedCredentialStoreOptions,
  MigrateEncryptedCredentialStoreToKmsOptions,
  RotateEncryptedCredentialStoreOptions,
  ScryptParameters,
} from "./types.js";
export {
  DEFAULT_FILE_MODE,
  DEFAULT_KEYCHAIN_TIMEOUT_MS,
  DEFAULT_SCRYPT_KEY_LENGTH,
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  ENVELOPE_VERSION,
  MIN_SCRYPT_N,
  VAULT_VERSION,
} from "./types.js";

/** The ref prefix this package owns; everything else delegates to the kernel default. */
export const KEYRING_REF_PREFIX = "keyring:";
/** The default OS keyring service name. */
export const KEYRING_DEFAULT_SERVICE = "prism";
/** The service `file.kms: "service"` consumes: a {@link HostKms} provided by a package listed before this one. */
export const KEYRING_KMS_SERVICE = "keyring.kms";

const DEFAULT_SHARED_NAMES = ["kilo", "openai-codex"] as const;
const PRINCIPAL_PREFIX = "p/";

/** What a host (or a code instance) may set. Every credential field is a ref, never a value. */
export interface KeyringConfig {
  /**
   * `os` uses the platform keyring; `file` uses the AES-GCM vault at `file.path`; `none` opens no local
   * store, for a host that reads only `remote` names.
   */
  readonly backend?: "os" | "file" | "none";
  /** OS keyring service name; defaults to {@link KEYRING_DEFAULT_SERVICE}. */
  readonly service?: string;
  /** The `file` backend's vault path, plus exactly one key source: `keyRef` or `kms`. */
  readonly file?: {
    readonly path?: string;
    /** Ref holding the vault passphrase. */
    readonly keyRef?: string;
    /** `"service"` wraps the vault's data key with the {@link KEYRING_KMS_SERVICE} service. */
    readonly kms?: "service";
  };
  /** Scope private refs to the caller's principal. Defaults to "none". */
  readonly namespace?: "none" | "principal";
  /** Names shared across principals. Defaults to "kilo" and "openai-codex". */
  readonly shared?: readonly string[];
  /** Names read from a remote secret manager instead of the local store. Read-only, and shared by every principal. */
  readonly remote?: Readonly<Record<string, RemoteSecretConfig>>;
  /** The secret managers that `remote` names. */
  readonly backends?: RemoteBackendsConfig;
  /** How long a remote value is served from memory. Defaults to {@link DEFAULT_REMOTE_CACHE_MS}; 0 turns the cache off. */
  readonly remoteCacheMs?: number;
}

export interface KeyringPackageOptions extends RemoteSdkLoaders {
  /** Test seam: the OS-keyring availability probe. Defaults to {@link probeKeychainAvailability}. */
  readonly probe?: (options: KeychainProbeOptions) => Promise<KeychainProbeResult>;
  /**
   * The `file` backend's KMS, given in code. It takes the place of `file.kms: "service"`, which may then
   * be left out; `file.keyRef` must not be set. The `os` backend does not use it.
   */
  readonly kms?: HostKms;
}

const configSchema: JsonSchema = {
  type: "object",
  properties: {
    backend: {
      "x-prism-authority": true,
      type: "string",
      enum: ["os", "file", "none"],
      default: "os",
      description:
        "`os` uses the platform keyring; `file` uses the AES-GCM vault at `file.path`; `none` opens no local store, for `remote` names only.",
    },
    service: {
      type: "string",
      default: KEYRING_DEFAULT_SERVICE,
      description: "OS keyring service name.",
    },
    file: {
      "x-prism-authority": true,
      examples: [{}],
      type: "object",
      properties: {
        path: { type: "string", description: "Encrypted vault path. Created owner-only on first write." },
        keyRef: {
          type: "string",
          "x-prism-secret": true,
          description: "An `env:` ref holding the vault passphrase. A literal passphrase is rejected.",
        },
        kms: {
          type: "string",
          enum: ["service"],
          description:
            "`service` wraps the vault's data key with the `keyring.kms` service instead of a passphrase. List the package that provides it before the keyring.",
        },
      },
      additionalProperties: false,
      description: "The `file` backend's vault path and exactly one key source, `keyRef` or `kms`; checked in setup.",
    },
    namespace: {
      "x-prism-authority": true,
      type: "string",
      enum: ["none", "principal"],
      default: "none",
      description: "Scope private keyring refs to the caller's principal.",
    },
    shared: {
      "x-prism-authority": true,
      type: "array",
      items: { type: "string" },
      default: [...DEFAULT_SHARED_NAMES],
      description: "Keyring names available to every caller in principal mode.",
    },
    ...remoteConfigProperties,
  },
  additionalProperties: false,
};

const refName = (ref: string): string => ref.slice(KEYRING_REF_PREFIX.length);

function requireKeyringRef(ref: string): string {
  if (!ref.startsWith(KEYRING_REF_PREFIX) || ref.length === KEYRING_REF_PREFIX.length) {
    throw new CredentialStoreError(
      "credential_ref_unsupported",
      `credentials-keyring can only write "keyring:<name>" refs, not "${ref.slice(0, 64)}".`,
    );
  }
  return refName(ref);
}

export interface KeyringResolverOptions {
  /** The backend. Absent means "no backend": reads answer `undefined`, writes throw. */
  readonly store?: StoredCredentialStore;
  /** Delegates every non-`keyring:` ref; defaults to the kernel `env:` resolver. */
  readonly delegate?: CredentialResolver;
  /** See {@link KeyringConfig.namespace}. */
  readonly namespace?: KeyringConfig["namespace"];
  /** See {@link KeyringConfig.shared}. */
  readonly shared?: KeyringConfig["shared"];
}

/**
 * The credentials-slot implementation this package claims: `keyring:<name>` refs read/write the
 * backend, every other ref delegates. A host that runs an OAuth login outside a run can build the
 * same resolver over a store it opened itself and pass it as the `AuthContext` credentials handle.
 */
export function createKeyringCredentialResolver(options: KeyringResolverOptions = {}): CredentialResolver {
  const store = options.store;
  const delegate = options.delegate ?? createEnvRefCredentialResolver();
  const scoped = options.namespace === "principal";
  const shared = new Set(options.shared ?? DEFAULT_SHARED_NAMES);
  const principalHashes = new WeakMap<Principal, { kind: string; id: string; hash: string }>();

  function backendName(name: string, ctx: CredentialContext, write: true): string;
  function backendName(name: string, ctx: CredentialContext): string | undefined;
  function backendName(name: string, ctx: CredentialContext, write = false): string | undefined {
    if (!scoped) return name;
    if (name.startsWith(PRINCIPAL_PREFIX)) {
      if (write) throw new KeyringUnavailableError("credentials-keyring: ref uses the reserved principal prefix");
      return undefined;
    }
    if (shared.has(name)) return name;
    const principal = ctx.principal;
    if (!principal) {
      if (write) throw new KeyringUnavailableError("credentials-keyring: a principal-scoped ref needs a principal");
      return undefined;
    }
    const { kind, id } = principal;
    let entry = principalHashes.get(principal);
    if (entry?.kind !== kind || entry.id !== id) {
      const hash = createHash("sha256")
        .update(JSON.stringify([kind, id]))
        .digest("hex")
        .slice(0, 16);
      entry = { kind, id, hash };
      principalHashes.set(principal, entry);
    }
    return `${PRINCIPAL_PREFIX}${entry.hash}/${name}`;
  }

  const runBackend = async <T>(ref: string, operation: () => T | Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (!scoped) throw error;
      const code = error instanceof CredentialStoreError ? error.code : "keyring_unavailable";
      throw new CredentialStoreError(code, `credentials-keyring: backend operation failed for "${ref}"`);
    }
  };

  return {
    resolve(ref: string, ctx: CredentialContext) {
      if (!ref.startsWith(KEYRING_REF_PREFIX)) return delegate.resolve(ref, ctx);
      const requestedName = refName(ref);
      if (!requestedName || !store) return undefined;
      const name = backendName(requestedName, ctx);
      if (name === undefined) return undefined;
      return scoped ? runBackend(ref, () => store.get({ name })) : store.get({ name });
    },
    async store(ref: string, secret: Secret, ctx: CredentialContext): Promise<void> {
      const name = backendName(requireKeyringRef(ref), ctx, true);
      if (!store) throw new KeyringUnavailableError("credentials-keyring: no backend is available to store a secret");
      await runBackend(ref, () => store.set({ name, credential: secret }));
    },
    async delete(ref: string, ctx: CredentialContext): Promise<void> {
      const name = backendName(requireKeyringRef(ref), ctx, true);
      if (!store) throw new KeyringUnavailableError("credentials-keyring: no backend is available to delete a secret");
      await runBackend(ref, () => store.delete({ name }));
    },
  };
}

/**
 * Puts the remote names in front of `local`. They are checked before the local store and before the
 * principal namespace: a remote name is host-wide, and it works without a local store.
 */
function withRemoteNames(local: CredentialResolver, remote: RemoteSecrets): CredentialResolver {
  const isRemote = (ref: string): boolean => ref.startsWith(KEYRING_REF_PREFIX) && remote.has(refName(ref));
  const assertWritable = (ref: string): void => {
    if (!isRemote(ref)) return;
    throw new CredentialStoreError(
      "credential_ref_readonly",
      `credentials-keyring: "${ref}" is read from a remote backend and cannot be written here`,
    );
  };
  return {
    resolve: (ref, ctx) => (isRemote(ref) ? remote.read(refName(ref), ctx.signal) : local.resolve(ref, ctx)),
    async store(ref, secret, ctx) {
      assertWritable(ref);
      await local.store?.(ref, secret, ctx);
    },
    async delete(ref, ctx) {
      assertWritable(ref);
      await local.delete?.(ref, ctx);
    },
  };
}

interface BackendContext {
  readonly probe?: (options: KeychainProbeOptions) => Promise<KeychainProbeResult>;
  readonly factoryKms?: HostKms;
  /** Reads the `keyring.kms` service; another package provides it, so its shape is not trusted. */
  readonly kmsService: () => unknown;
  readonly delegate: CredentialResolver;
  readonly owner: string;
  readonly note: (message: string) => void;
}

async function openOsBackend(service: string, ctx: BackendContext): Promise<StoredCredentialStore | undefined> {
  const probe = ctx.probe ?? probeKeychainAvailability;
  try {
    const result = await probe({ service });
    if (result.status === "available") return createKeychainCredentialStore({ service });
    ctx.note(`credentials-keyring: OS keyring service "${service}" is unavailable (${result.message}); keyring: refs answer undefined`);
  } catch (error) {
    ctx.note(`credentials-keyring: OS keyring probe for "${service}" failed (${errorMessage(error)}); keyring: refs answer undefined`);
  }
  return undefined;
}

async function openPassphraseVault(path: string, keyRef: string, ctx: BackendContext): Promise<EncryptedCredentialStore> {
  return openEncryptedCredentialStore({
    path,
    getPassphrase: async () => {
      const secret = await ctx.delegate.resolve(keyRef, { package: ctx.owner });
      if (secret === undefined || secret.value === "") {
        throw new CredentialStoreError("credential_passphrase_missing", `credentials-keyring: no passphrase at ${keyRef}`);
      }
      return secret.value;
    },
  });
}

async function openFileBackend(file: KeyringConfig["file"], ctx: BackendContext): Promise<StoredCredentialStore | undefined> {
  const useKms = ctx.factoryKms !== undefined || file?.kms !== undefined;
  if (!file?.path || Boolean(file.keyRef) === useKms) {
    ctx.note(
      'credentials-keyring: backend "file" needs file.path and exactly one of file.keyRef or file.kms; keyring: refs answer undefined',
    );
    return undefined;
  }
  try {
    if (file.keyRef) return await openPassphraseVault(file.path, file.keyRef, ctx);
    const kms = ctx.factoryKms ?? ctx.kmsService();
    if (!isHostKms(kms)) {
      ctx.note(
        `credentials-keyring: file.kms needs a HostKms in the "${KEYRING_KMS_SERVICE}" service; list the package that provides it before the keyring, and do not let it read its own credentials from this keyring; keyring: refs answer undefined`,
      );
      return undefined;
    }
    return await openEncryptedCredentialStore({ path: file.path, kms });
  } catch (error) {
    ctx.note(`credentials-keyring: encrypted file backend unavailable (${errorMessage(error)}); keyring: refs answer undefined`);
    return undefined;
  }
}

function definitionFor(options: KeyringPackageOptions) {
  return definePackage<KeyringConfig>({
    name: "@arnilo/prism-extensions/keyring",
    version: manifest.version,
    description: "OS keyring, encrypted-file and remote secret-manager backends for the Prism credentials slot.",
    requires: { api: 3 },
    capabilities: ["slot:credentials"],
    config: configSchema,
    setup: async (prism) => {
      const delegate = prism.slots.credentials.default;
      const ctx: BackendContext = {
        ...(options.probe !== undefined ? { probe: options.probe } : {}),
        ...(options.kms !== undefined ? { factoryKms: options.kms } : {}),
        kmsService: () => prism.services.consume<unknown>(KEYRING_KMS_SERVICE),
        delegate,
        owner: prism.name,
        note: (message) => prism.status.note("warn", message),
      };
      const { backend } = prism.config;
      const store =
        backend === "none"
          ? undefined
          : backend === "file"
            ? await openFileBackend(prism.config.file, ctx)
            : await openOsBackend(prism.config.service ?? KEYRING_DEFAULT_SERVICE, ctx);
      // Claim the slot even without a backend: `agent.models` keeps the catalog and the asking
      // package fails closed on a `keyring:` read instead of seeing an unknown slot.
      const { namespace, shared } = prism.config;
      const local = createKeyringCredentialResolver({
        ...(store ? { store } : {}),
        ...(namespace !== undefined ? { namespace } : {}),
        ...(shared !== undefined ? { shared } : {}),
        delegate,
      });
      const remote = openRemoteSecrets({
        remote: prism.config.remote ?? {},
        backends: prism.config.backends ?? {},
        ...(prism.config.remoteCacheMs !== undefined ? { cacheMs: prism.config.remoteCacheMs } : {}),
        ...(options.loadAwsSecretsManager !== undefined ? { loadAwsSecretsManager: options.loadAwsSecretsManager } : {}),
        ...(options.loadGoogleAuth !== undefined ? { loadGoogleAuth: options.loadGoogleAuth } : {}),
        // Login refs belong to the host, not to a caller, so a keyring: ref is the raw local name.
        resolveRef: async (ref) => {
          const secret = ref.startsWith(KEYRING_REF_PREFIX)
            ? await store?.get({ name: refName(ref) })
            : await delegate.resolve(ref, { package: prism.name });
          return secret?.value;
        },
        note: ctx.note,
      });
      if (remote) prism.onDispose(() => remote.dispose());
      prism.slots.credentials.provide(remote ? withRemoteNames(local, remote) : local);
    },
  });
}

const definition = definitionFor({});

/** Default package. Pass config through `packageConfig` or `keyring({ ... })`. */
export default definition;

/** Instance with factory-only options and validated keyring config. */
export function keyring(options: KeyringPackageOptions & KeyringConfig = {}): PackageInstance {
  const { probe, kms, loadAwsSecretsManager, loadGoogleAuth, ...config } = options;
  const factoryOptions = { probe, kms, loadAwsSecretsManager, loadGoogleAuth };
  const target = Object.values(factoryOptions).every((value) => value === undefined) ? definition : definitionFor(factoryOptions);
  return target(config);
}
