import type { HostKms } from "./kms.js";

/**
 * The passphrase-vault envelope version written today. Version 2 binds associated data (the
 * `"prism-keyring-vault:v2"` label and the KDF parameters, salt included) into the AES-GCM tag;
 * version 1 had none. A version-1 file still opens and is rewritten as version 2 on the next write.
 */
export const ENVELOPE_VERSION = 2 as const;
export const VAULT_VERSION = 1 as const;

/** 2^17 (OWASP 2024: scrypt N=2^17, r=8, p=1): 128 MiB per derivation. */
export const DEFAULT_SCRYPT_N = 131072;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
export const DEFAULT_SCRYPT_KEY_LENGTH = 32;
/** The weakest accepted scrypt cost: vaults written at older defaults keep opening. */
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
  /** `ENVELOPE_VERSION` (2) when written; 1 is read for vaults written before associated data. */
  readonly version: typeof ENVELOPE_VERSION | 1;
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

/** A vault whose data key the host's KMS wraps: there is no passphrase, on disk or in the environment. */
export interface KmsEncryptedCredentialStoreOptions {
  readonly path: string;
  readonly kms: HostKms;
  /** Timeout of each wrap or unwrap call. Default 10,000; must be below 30,000, so a write fits its lock. */
  readonly kmsTimeoutMs?: number;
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

/** Turns a passphrase vault into a KMS vault, once; the passphrase no longer opens it. */
export interface MigrateEncryptedCredentialStoreToKmsOptions {
  readonly path: string;
  readonly getCurrentPassphrase: () => string | Promise<string>;
  readonly toKms: HostKms;
  /** Timeout of the wrap call. Default 10,000; must be below 30,000. */
  readonly kmsTimeoutMs?: number;
  readonly fileMode?: number;
  readonly limits?: EncryptedCredentialStoreLimits;
  /** How long a write waits for the `<path>.lock` file before failing with `credential_store_busy`. Default 10,000. */
  readonly lockTimeoutMs?: number;
}
