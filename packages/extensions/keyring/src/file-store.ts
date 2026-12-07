import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CredentialRecord, CredentialRequest, OAuthCredentials, Secret } from "@arnilo/prism";
import type { StoredCredentialStore } from "./encrypted-store.js";
import { CredentialStoreError } from "./errors.js";
import {
  assertCredentialFileMode,
  atomicWriteFile,
  fileStamp,
  readFileIfExists,
  resolveLockTimeoutMs,
  withFileLockSync,
} from "./file-io.js";
import { DEFAULT_MAX_ENVELOPE_FILE_BYTES, DEFAULT_MAX_VAULT_BYTES, validateCredentialLimit } from "./limits.js";
import type { CredentialVault } from "./types.js";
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

export interface FileCredentialStoreLimits {
  readonly maxFileBytes?: number;
  readonly maxVaultBytes?: number;
}

export interface FileCredentialStoreOptions {
  readonly path: string;
  /** Owner-only by default; `assertCredentialFileMode` rejects group/other bits. */
  readonly fileMode?: number;
  readonly limits?: FileCredentialStoreLimits;
  /** How long a write waits for the `<path>.lock` file before failing with `credential_store_busy`. Default 10,000. */
  readonly lockTimeoutMs?: number;
}

/**
 * Synchronous store. Each write takes the `<path>.lock` file (waiting with a bounded synchronous sleep),
 * reloads the vault if another handle changed the file, and rewrites the whole file atomically. Reads
 * reload first when the file changed.
 */
export interface FileCredentialStore extends StoredCredentialStore {
  readonly path: string;
  resolve(request: CredentialRequest): Secret | undefined;
  get(request: Pick<CredentialRequest, "name" | "provider">): Secret | undefined;
  set(record: CredentialRecord): void;
  delete(request: Pick<CredentialRequest, "name" | "provider">): boolean;
  setOAuth(provider: string, credentials: OAuthCredentials, accountId?: string): void;
  getOAuth(provider: string, accountId?: string): OAuthCredentials | undefined;
  deleteOAuth(provider: string, accountId?: string): boolean;
  list(): CredentialRecord[];
  listOAuth(): Array<{ provider: string; accountId?: string; credentials: OAuthCredentials }>;
  reload(): void;
  flush(): void;
}

/**
 * Owner-only plaintext credential store (`auth.json`).
 * The file is `0600`, its parent directory is created `0700`, and a file with
 * group/other permission bits is refused on read with a fix-it message.
 */
export function createFileCredentialStore(options: FileCredentialStoreOptions): FileCredentialStore {
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  assertCredentialFileMode(fileMode);
  const maxFileBytes = validateCredentialLimit("limits.maxFileBytes", options.limits?.maxFileBytes ?? DEFAULT_MAX_ENVELOPE_FILE_BYTES);
  const maxVaultBytes = validateCredentialLimit("limits.maxVaultBytes", options.limits?.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES);
  const lockTimeoutMs = resolveLockTimeoutMs(options.lockTimeoutMs);
  let vault: CredentialVault = createEmptyVault();
  /** The stamp of the file contents `vault` was read from or written as. */
  let stamp: string | undefined;

  const persist = (next: CredentialVault): void => {
    const bytes = serializeVault(next, maxVaultBytes);
    try {
      // Only directories created here get 0700; an existing user directory is never chmod'ed.
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
      atomicWriteFile(options.path, bytes, fileMode);
      vault = next;
      stamp = fileStamp(options.path);
    } finally {
      bytes.fill(0);
    }
  };

  const load = (): void => {
    // Stamp before reading: a write landing in between makes the next check reload again, never miss it.
    const nextStamp = fileStamp(options.path);
    const raw = readFileIfExists(options.path, maxFileBytes);
    if (!raw) {
      vault = createEmptyVault();
      stamp = undefined;
      return;
    }
    try {
      vault = parseVault(raw, maxVaultBytes);
      stamp = nextStamp;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CredentialStoreError(
        "credential_file_corrupt",
        `Credential file ${options.path} is not a valid credential store: ${message}`,
      );
    } finally {
      raw.fill(0);
    }
  };

  const current = (): CredentialVault => {
    if (fileStamp(options.path) !== stamp) load();
    return vault;
  };

  /** `mutate` returns the next vault, or `undefined` when there is nothing to write. */
  const write = (mutate: (latest: CredentialVault) => CredentialVault | undefined): boolean =>
    withFileLockSync(options.path, lockTimeoutMs, () => {
      const next = mutate(current());
      if (next === undefined) return false;
      persist(next);
      return true;
    });

  const deleted = (result: { vault: CredentialVault; deleted: boolean }) => (result.deleted ? result.vault : undefined);

  load();

  return {
    path: options.path,
    resolve(request: CredentialRequest) {
      return getCredentialEntry(current(), request.name, request.provider);
    },
    get(request: Pick<CredentialRequest, "name" | "provider">): Secret | undefined {
      return getCredentialEntry(current(), request.name, request.provider);
    },
    set(record: CredentialRecord) {
      write((latest) => upsertCredentialEntry(latest, record));
    },
    delete(request: Pick<CredentialRequest, "name" | "provider">): boolean {
      return write((latest) => deleted(deleteCredentialEntry(latest, request.name, request.provider)));
    },
    setOAuth(provider: string, credentials: OAuthCredentials, accountId?: string) {
      write((latest) => upsertOAuthEntry(latest, provider, credentials, accountId));
    },
    getOAuth(provider: string, accountId?: string): OAuthCredentials | undefined {
      return getOAuthEntry(current(), provider, accountId);
    },
    deleteOAuth(provider: string, accountId?: string): boolean {
      return write((latest) => deleted(deleteOAuthEntry(latest, provider, accountId)));
    },
    list(): CredentialRecord[] {
      return vaultToCredentialRecords(current());
    },
    listOAuth() {
      return listOAuthEntries(current());
    },
    reload(): void {
      load();
    },
    flush(): void {
      write((latest) => latest);
    },
  };
}
