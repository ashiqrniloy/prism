import type { CredentialRecord, CredentialRequest, OAuthCredentials, Secret } from "@arnilo/prism";
import { ignore } from "@arnilo/prism/util";
import { decryptBytes, encryptBytes, isObject, parseEncryptedEnvelope, resolveScryptParameters } from "./envelope.js";
import { CredentialDecryptError, CredentialStoreError } from "./errors.js";
import {
  assertCredentialFileMode,
  atomicWriteFileAsync,
  fileStampAsync,
  readFileIfExistsAsync,
  resolveLockTimeoutMs,
  withFileLock,
} from "./file-io.js";
import { decryptWithHostKms, encryptWithHostKms, type HostKms, isHostKms, type KmsEnvelope, parseKmsEnvelope } from "./kms.js";
import {
  REMOTE_FAILURE_CACHE_MS,
  type ResolvedEncryptedCredentialStoreLimits,
  resolveEncryptedCredentialStoreLimits,
  resolveVaultKmsTimeoutMs,
} from "./limits.js";
import type {
  CredentialVault,
  EncryptedCredentialStoreOptions,
  EncryptedEnvelope,
  KmsEncryptedCredentialStoreOptions,
  MigrateEncryptedCredentialStoreToKmsOptions,
  RotateEncryptedCredentialStoreOptions,
  ScryptParameters,
} from "./types.js";
import { DEFAULT_FILE_MODE } from "./types.js";
import { parseVault, serializeVault } from "./vault.js";
import { createVaultStoreBody } from "./vault-store.js";

export interface StoredCredentialStore {
  resolve(request: CredentialRequest): Secret | undefined | Promise<Secret | undefined>;
  set(record: CredentialRecord): void | Promise<void>;
  delete(request: Pick<CredentialRequest, "name" | "provider">): boolean | Promise<boolean>;
  get(request: Pick<CredentialRequest, "name" | "provider">): Secret | undefined | Promise<Secret | undefined>;
  setOAuth(provider: string, credentials: OAuthCredentials, accountId?: string): void | Promise<void>;
  getOAuth(provider: string, accountId?: string): OAuthCredentials | undefined | Promise<OAuthCredentials | undefined>;
  deleteOAuth(provider: string, accountId?: string): boolean | Promise<boolean>;
  list(): CredentialRecord[] | Promise<CredentialRecord[]>;
  listOAuth():
    | Array<{ provider: string; accountId?: string; credentials: OAuthCredentials }>
    | Promise<Array<{ provider: string; accountId?: string; credentials: OAuthCredentials }>>;
}

export interface EncryptedCredentialStore extends StoredCredentialStore {
  readonly path: string;
  reload(): void | Promise<void>;
  flush(): void | Promise<void>;
}

async function resolvePassphrase(getPassphrase: () => string | Promise<string>): Promise<string> {
  try {
    const passphrase = await getPassphrase();
    if (typeof passphrase !== "string")
      throw new CredentialStoreError("credential_passphrase_failed", "Credential passphrase retrieval failed");
    return passphrase;
  } catch (error) {
    // Our own errors carry actionable, secret-free messages (e.g. the missing env var name).
    if (error instanceof CredentialStoreError) throw error;
    throw new CredentialStoreError("credential_passphrase_failed", "Credential passphrase retrieval failed");
  }
}

/** What protects a vault file: how its envelope is opened and sealed. The store body is the same for both. */
interface VaultKeySource {
  /** Checks an untrusted parsed envelope and decrypts it. */
  open(value: unknown): Promise<Buffer>;
  seal(plaintext: Buffer): Promise<EncryptedEnvelope | KmsEnvelope>;
}

/** Refuses the other mode's file by its key field, before a passphrase or KMS call is spent on it. */
function assertVaultMode(value: unknown, field: "kdf" | "wrappedDek"): void {
  if (!isObject(value) || Object.hasOwn(value, field)) return;
  if (!Object.hasOwn(value, field === "kdf" ? "wrappedDek" : "kdf")) return;
  throw new CredentialStoreError(
    "credential_vault_mode_mismatch",
    field === "kdf"
      ? "Credential vault is wrapped by a KMS; open it with kms"
      : "Credential vault uses a passphrase; open it with getPassphrase",
  );
}

function passphraseKeySource(
  getPassphrase: () => string | Promise<string>,
  scryptOptions: Partial<ScryptParameters> | undefined,
  limits: ResolvedEncryptedCredentialStoreLimits,
): VaultKeySource {
  const scrypt = resolveScryptParameters(scryptOptions, limits.maxScryptMemoryBytes);
  return {
    async open(value) {
      assertVaultMode(value, "kdf");
      const envelope = parseEncryptedEnvelope(value, limits);
      return decryptBytes(envelope, await resolvePassphrase(getPassphrase), limits);
    },
    seal: async (plaintext) => encryptBytes(plaintext, await resolvePassphrase(getPassphrase), scrypt, limits),
  };
}

/** The host's own error text may name a key or carry a token, so a failed call answers fixed text. */
function withFixedErrors(kms: HostKms): HostKms {
  const guard = async (call: () => Promise<Uint8Array>): Promise<Uint8Array> => {
    try {
      return await call();
    } catch {
      throw new CredentialStoreError("credential_kms_failed", "Host KMS call failed");
    }
  };
  return {
    wrapKey: (dek, signal) => guard(() => kms.wrapKey(dek, signal)),
    unwrapKey: (wrapped, signal) => guard(() => kms.unwrapKey(wrapped, signal)),
  };
}

function kmsKeySource(hostKms: HostKms, kmsTimeoutMs: number | undefined, limits: ResolvedEncryptedCredentialStoreLimits): VaultKeySource {
  if (!isHostKms(hostKms)) {
    throw new CredentialStoreError("credential_key_source_invalid", "A host KMS needs wrapKey and unwrapKey functions");
  }
  const kms = withFixedErrors(hostKms);
  const options = {
    maxPlaintextBytes: limits.maxVaultBytes,
    maxEnvelopeBytes: limits.maxFileBytes,
    timeoutMs: resolveVaultKmsTimeoutMs(kmsTimeoutMs),
  };
  // Reads run one after another, so without this each of them would wait for the full timeout of a dead KMS.
  let failed: { readonly wrappedDek: string; readonly error: unknown; readonly until: number } | undefined;
  return {
    async open(value) {
      assertVaultMode(value, "wrappedDek");
      const envelope = parseKmsEnvelope(value, limits);
      if (failed?.wrappedDek === envelope.wrappedDek && performance.now() < failed.until) throw failed.error;
      let answered = false;
      const unwrapKey: HostKms["unwrapKey"] = async (wrapped, signal) => {
        const dek = await kms.unwrapKey(wrapped, signal);
        answered = true;
        return dek;
      };
      try {
        return await decryptWithHostKms(envelope, { ...kms, unwrapKey }, options);
      } catch (error) {
        if (!answered) failed = { wrappedDek: envelope.wrappedDek, error, until: performance.now() + REMOTE_FAILURE_CACHE_MS };
        throw error;
      }
    },
    seal: (plaintext) => encryptWithHostKms(plaintext, kms, options),
  };
}

interface KeySourceOptions {
  readonly getPassphrase?: () => string | Promise<string>;
  readonly scrypt?: Partial<ScryptParameters>;
  readonly kms?: HostKms;
  readonly kmsTimeoutMs?: number;
}

/** `names` are the two option names of the calling function, for the error text. */
function resolveKeySource(options: KeySourceOptions, limits: ResolvedEncryptedCredentialStoreLimits, names: string): VaultKeySource {
  const { getPassphrase, kms } = options;
  if (getPassphrase !== undefined && kms === undefined) return passphraseKeySource(getPassphrase, options.scrypt, limits);
  if (kms !== undefined && getPassphrase === undefined) return kmsKeySource(kms, options.kmsTimeoutMs, limits);
  throw new CredentialStoreError("credential_key_source_invalid", `An encrypted credential store needs exactly one of ${names}`);
}

/** Reads and decrypts the vault file; `undefined` when it does not exist. */
async function readVault(
  path: string,
  source: VaultKeySource,
  limits: ResolvedEncryptedCredentialStoreLimits,
): Promise<CredentialVault | undefined> {
  const raw = await readFileIfExistsAsync(path, limits.maxFileBytes);
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new CredentialDecryptError("Invalid encrypted credential envelope");
  }
  const plaintext = await source.open(value);
  try {
    return parseVault(plaintext, limits.maxVaultBytes);
  } finally {
    plaintext.fill(0);
  }
}

async function writeVault(
  path: string,
  vault: CredentialVault,
  source: VaultKeySource,
  fileMode: number,
  limits: ResolvedEncryptedCredentialStoreLimits,
): Promise<void> {
  const plaintext = serializeVault(vault, limits.maxVaultBytes);
  try {
    const bytes = Buffer.from(JSON.stringify(await source.seal(plaintext)), "utf8");
    if (bytes.length > limits.maxFileBytes) throw new RangeError(`Credential envelope exceeds ${limits.maxFileBytes} byte limit`);
    await atomicWriteFileAsync(path, bytes, fileMode);
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Writes (`set`, `delete`, `setOAuth`, `deleteOAuth`, `flush`) run one at a time through a per-store
 * queue, each under the `<path>.lock` file: inside the lock the store reloads the vault if another
 * handle or process changed the file, applies its mutation to that vault, and writes atomically. Reads
 * reload first when the file changed (one `stat`; scrypt or the KMS unwrap runs only on a change). Every
 * write encrypts a version-2 envelope, so a version-1 file is upgraded on its next write.
 *
 * Exactly one of `getPassphrase` and `kms` protects the vault. A file written in the other mode is
 * refused with `credential_vault_mode_mismatch`, for reads and for writes.
 */
export function createEncryptedCredentialStore(options: EncryptedCredentialStoreOptions): EncryptedCredentialStore;
export function createEncryptedCredentialStore(options: KmsEncryptedCredentialStoreOptions): EncryptedCredentialStore;
export function createEncryptedCredentialStore(
  options: EncryptedCredentialStoreOptions | KmsEncryptedCredentialStoreOptions,
): EncryptedCredentialStore {
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  assertCredentialFileMode(fileMode);
  const limits = resolveEncryptedCredentialStoreLimits(options.limits);
  const source = resolveKeySource(options, limits, "getPassphrase or kms");
  const lockTimeoutMs = resolveLockTimeoutMs(options.lockTimeoutMs);
  let queue: Promise<unknown> = Promise.resolve();

  return createVaultStoreBody<true>({
    path: options.path,
    stamp: () => fileStampAsync(options.path),
    load: () => readVault(options.path, source, limits),
    persist: (vault) => writeVault(options.path, vault, source, fileMode, limits),
    lock: (fn) => withFileLock(options.path, lockTimeoutMs, fn),
    serialize(fn) {
      const run = queue.then(fn, fn);
      queue = run.catch(ignore("the caller awaits run itself; this tail only keeps the queue alive"));
      return run;
    },
  });
}

/** {@link createEncryptedCredentialStore}, then one read of the file, so a wrong key fails here. */
export function openEncryptedCredentialStore(options: EncryptedCredentialStoreOptions): Promise<EncryptedCredentialStore>;
export function openEncryptedCredentialStore(options: KmsEncryptedCredentialStoreOptions): Promise<EncryptedCredentialStore>;
export async function openEncryptedCredentialStore(
  options: EncryptedCredentialStoreOptions | KmsEncryptedCredentialStoreOptions,
): Promise<EncryptedCredentialStore> {
  const store = createEncryptedCredentialStore(options as EncryptedCredentialStoreOptions);
  await store.reload();
  return store;
}

/**
 * Re-encrypts a passphrase vault under a new passphrase (`getNewPassphrase`) or under the host's KMS
 * (`toKms`), holding the vault's lock. Does nothing when the file does not exist.
 */
export function rotateEncryptedCredentialStorePassphrase(options: RotateEncryptedCredentialStoreOptions): Promise<void>;
export function rotateEncryptedCredentialStorePassphrase(options: MigrateEncryptedCredentialStoreToKmsOptions): Promise<void>;
export async function rotateEncryptedCredentialStorePassphrase(
  options: RotateEncryptedCredentialStoreOptions | MigrateEncryptedCredentialStoreToKmsOptions,
): Promise<void> {
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  assertCredentialFileMode(fileMode);
  const limits = resolveEncryptedCredentialStoreLimits(options.limits);
  const { scrypt, getNewPassphrase, toKms, kmsTimeoutMs } = options as Partial<
    RotateEncryptedCredentialStoreOptions & MigrateEncryptedCredentialStoreToKmsOptions
  >;
  const current = passphraseKeySource(options.getCurrentPassphrase, scrypt, limits);
  const next = resolveKeySource({ getPassphrase: getNewPassphrase, scrypt, kms: toKms, kmsTimeoutMs }, limits, "getNewPassphrase or toKms");
  await withFileLock(options.path, resolveLockTimeoutMs(options.lockTimeoutMs), async () => {
    const vault = await readVault(options.path, current, limits);
    if (vault) await writeVault(options.path, vault, next, fileMode, limits);
  });
}
