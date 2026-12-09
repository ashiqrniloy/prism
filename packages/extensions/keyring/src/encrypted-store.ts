import type { CredentialRecord, CredentialRequest, OAuthCredentials, Secret } from "@arnilo/prism";
import { decryptBytes, encryptBytes, parseEncryptedEnvelope, resolveScryptParameters } from "./envelope.js";
import { CredentialDecryptError, CredentialStoreError, WeakKdfParametersError } from "./errors.js";
import { assertCredentialFileMode, atomicWriteFile, fileStamp, readFileIfExists, resolveLockTimeoutMs, withFileLock } from "./file-io.js";
import { type ResolvedEncryptedCredentialStoreLimits, resolveEncryptedCredentialStoreLimits } from "./limits.js";
import type {
  CredentialVault,
  EncryptedCredentialStoreOptions,
  EncryptedEnvelope,
  RotateEncryptedCredentialStoreOptions,
} from "./types.js";
import { DEFAULT_FILE_MODE } from "./types.js";
import {
  createEmptyVault,
  deleteCredentialEntry,
  deleteOAuthEntry,
  getCredentialEntry,
  getOAuthEntry,
  listOAuthEntries,
  parseVault,
  serializeVault,
  upsertCredentialEntry,
  upsertOAuthEntry,
  vaultToCredentialRecords,
} from "./vault.js";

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

function readEnvelope(path: string, limits: ResolvedEncryptedCredentialStoreLimits): EncryptedEnvelope | undefined {
  const raw = readFileIfExists(path, limits.maxFileBytes);
  if (!raw) return undefined;
  try {
    return parseEncryptedEnvelope(JSON.parse(raw.toString("utf8")), limits);
  } catch (error) {
    if (error instanceof CredentialDecryptError || error instanceof WeakKdfParametersError) throw error;
    throw new CredentialDecryptError("Invalid encrypted credential envelope");
  }
}

function writeEnvelope(path: string, envelope: EncryptedEnvelope, fileMode: number, maxFileBytes: number): void {
  const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
  if (bytes.length > maxFileBytes) throw new RangeError(`Credential envelope exceeds ${maxFileBytes} byte limit`);
  atomicWriteFile(path, bytes, fileMode);
}

function deleted(result: { vault: CredentialVault; deleted: boolean }): CredentialVault | undefined {
  return result.deleted ? result.vault : undefined;
}

/**
 * Writes (`set`, `delete`, `setOAuth`, `deleteOAuth`, `flush`) run one at a time through a per-store
 * queue, each under the `<path>.lock` file: inside the lock the store reloads the vault if another
 * handle or process changed the file, applies its mutation to that vault, and writes atomically. Reads
 * reload first when the file changed (one `stat`; scrypt runs only on a change).
 */
export function createEncryptedCredentialStore(options: EncryptedCredentialStoreOptions): EncryptedCredentialStore {
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  assertCredentialFileMode(fileMode);
  const limits = resolveEncryptedCredentialStoreLimits(options.limits);
  const scrypt = resolveScryptParameters(options.scrypt, limits.maxScryptMemoryBytes);
  const lockTimeoutMs = resolveLockTimeoutMs(options.lockTimeoutMs);
  let vault = createEmptyVault();
  /** The stamp of the file contents `vault` was read from or written as; `undefined` before any read. */
  let stamp: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  const persist = async (nextVault: CredentialVault): Promise<void> => {
    const plaintext = serializeVault(nextVault, limits.maxVaultBytes);
    try {
      const passphrase = await resolvePassphrase(options.getPassphrase);
      const envelope = await encryptBytes(plaintext, passphrase, scrypt, limits);
      writeEnvelope(options.path, envelope, fileMode, limits.maxFileBytes);
      vault = nextVault;
      stamp = fileStamp(options.path);
    } finally {
      plaintext.fill(0);
    }
  };

  const load = async (): Promise<void> => {
    // Stamp before reading: a write landing in between makes the next check reload again, never miss it.
    const nextStamp = fileStamp(options.path);
    const existing = readEnvelope(options.path, limits);
    if (!existing) {
      vault = createEmptyVault();
      stamp = undefined;
      return;
    }
    const passphrase = await resolvePassphrase(options.getPassphrase);
    const plaintext = await decryptBytes(existing, passphrase, limits);
    try {
      vault = parseVault(plaintext, limits.maxVaultBytes);
      stamp = nextStamp;
    } finally {
      plaintext.fill(0);
    }
  };

  const refresh = async (): Promise<void> => {
    if (fileStamp(options.path) !== stamp) await load();
  };

  const read = <T>(fn: (current: CredentialVault) => T): Promise<T> =>
    serialize(async () => {
      await refresh();
      return fn(vault);
    });

  /** `mutate` returns the next vault, or `undefined` when there is nothing to write. */
  const write = (mutate: (current: CredentialVault) => CredentialVault | undefined): Promise<boolean> =>
    serialize(() =>
      withFileLock(options.path, lockTimeoutMs, async () => {
        await refresh();
        const next = mutate(vault);
        if (next === undefined) return false;
        await persist(next);
        return true;
      }),
    );

  return {
    path: options.path,
    resolve(request) {
      return read((current) => getCredentialEntry(current, request.name, request.provider));
    },
    get(request) {
      return read((current) => getCredentialEntry(current, request.name, request.provider));
    },
    async set(record) {
      await write((current) => upsertCredentialEntry(current, record));
    },
    delete(request) {
      return write((current) => deleted(deleteCredentialEntry(current, request.name, request.provider)));
    },
    async setOAuth(provider, credentials, accountId) {
      await write((current) => upsertOAuthEntry(current, provider, credentials, accountId));
    },
    getOAuth(provider, accountId) {
      return read((current) => getOAuthEntry(current, provider, accountId));
    },
    deleteOAuth(provider, accountId) {
      return write((current) => deleted(deleteOAuthEntry(current, provider, accountId)));
    },
    list() {
      return read((current) => vaultToCredentialRecords(current));
    },
    listOAuth() {
      return read((current) => listOAuthEntries(current));
    },
    reload() {
      return serialize(load);
    },
    async flush() {
      await write((current) => current);
    },
  };
}

export async function openEncryptedCredentialStore(options: EncryptedCredentialStoreOptions): Promise<EncryptedCredentialStore> {
  const store = createEncryptedCredentialStore(options);
  await store.reload();
  return store;
}

export async function rotateEncryptedCredentialStorePassphrase(options: RotateEncryptedCredentialStoreOptions): Promise<void> {
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  assertCredentialFileMode(fileMode);
  const limits = resolveEncryptedCredentialStoreLimits(options.limits);
  const scrypt = resolveScryptParameters(options.scrypt, limits.maxScryptMemoryBytes);
  const lockTimeoutMs = resolveLockTimeoutMs(options.lockTimeoutMs);
  await withFileLock(options.path, lockTimeoutMs, async () => {
    const existing = readEnvelope(options.path, limits);
    if (!existing) return;
    const current = await resolvePassphrase(options.getCurrentPassphrase);
    const plaintext = await decryptBytes(existing, current, limits);
    try {
      const vault = parseVault(plaintext, limits.maxVaultBytes);
      const serialized = serializeVault(vault, limits.maxVaultBytes);
      try {
        const next = await resolvePassphrase(options.getNewPassphrase);
        const envelope = await encryptBytes(serialized, next, scrypt, limits);
        writeEnvelope(options.path, envelope, fileMode, limits.maxFileBytes);
      } finally {
        serialized.fill(0);
      }
    } finally {
      plaintext.fill(0);
    }
  });
}
