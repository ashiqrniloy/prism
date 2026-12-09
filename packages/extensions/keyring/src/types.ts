export const ENVELOPE_VERSION = 1 as const;
export const VAULT_VERSION = 1 as const;

export const DEFAULT_SCRYPT_N = 32768;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
export const DEFAULT_SCRYPT_KEY_LENGTH = 32;
export const MIN_SCRYPT_N = 16384;

export const DEFAULT_FILE_MODE = 0o600;
export const DEFAULT_KEYCHAIN_TIMEOUT_MS = 5000;
/** How long a credential-file write waits for `<path>.lock` before failing with `credential_store_busy`. */
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
/** A lock file older than this was left by a writer that died, and is replaced. */
export const LOCK_STALE_MS = 60_000;

export interface EncryptedCredentialStoreLimits {
  readonly maxFileBytes?: number;
  readonly maxVaultBytes?: number;
  readonly maxScryptMemoryBytes?: number;
}

export interface ScryptParameters {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLength: number;
}

export interface EncryptedEnvelope {
  readonly version: typeof ENVELOPE_VERSION;
  readonly kdf: {
    readonly algorithm: "scrypt";
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly salt: string;
    readonly keyLength: number;
  };
  readonly cipher: {
    readonly algorithm: "aes-256-gcm";
    readonly iv: string;
  };
  readonly ciphertext: string;
}

export interface VaultOAuthEntry {
  readonly kind: "oauth";
  readonly provider: string;
  readonly accountId?: string;
  readonly credentials: import("@arnilo/prism").OAuthCredentials;
  readonly updatedAt: string;
}

export interface VaultCredentialEntry {
  readonly kind: "credential";
  readonly name: string;
  readonly provider?: string;
  readonly credential: import("@arnilo/prism").Secret;
  readonly updatedAt: string;
}

export type VaultEntry = VaultOAuthEntry | VaultCredentialEntry;

export interface CredentialVault {
  readonly version: typeof VAULT_VERSION;
  readonly entries: Record<string, VaultEntry>;
}

export interface EncryptedCredentialStoreOptions {
  readonly path: string;
  readonly getPassphrase: () => string | Promise<string>;
  readonly scrypt?: Partial<ScryptParameters>;
  readonly fileMode?: number;
  readonly limits?: EncryptedCredentialStoreLimits;
  /** How long a write waits for the `<path>.lock` file before failing with `credential_store_busy`. Default 10,000. */
  readonly lockTimeoutMs?: number;
}

export interface KeychainCredentialStoreOptions {
  readonly service: string;
  readonly namespace?: string;
  readonly timeoutMs?: number;
  readonly maxPayloadBytes?: number;
}

export interface RotateEncryptedCredentialStoreOptions {
  readonly path: string;
  readonly getCurrentPassphrase: () => string | Promise<string>;
  readonly getNewPassphrase: () => string | Promise<string>;
  readonly scrypt?: Partial<ScryptParameters>;
  readonly fileMode?: number;
  readonly limits?: EncryptedCredentialStoreLimits;
  /** How long a write waits for the `<path>.lock` file before failing with `credential_store_busy`. Default 10,000. */
  readonly lockTimeoutMs?: number;
}
