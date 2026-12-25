import { WeakKdfParametersError } from "./errors.js";
import { type EncryptedCredentialStoreLimits, LOCK_STALE_MS } from "./types.js";

export const DEFAULT_MAX_ENVELOPE_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_VAULT_BYTES = 3 * 1024 * 1024;
export const DEFAULT_MAX_SCRYPT_MEMORY_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_KEYCHAIN_PAYLOAD_BYTES = 3 * 1024 * 1024;
/** A host-KMS wrap or unwrap call's timeout; `HostKmsCryptoOptions.timeoutMs`. */
export const DEFAULT_KMS_TIMEOUT_MS = 60_000;
/**
 * One wrap or unwrap call's timeout for a KMS vault; `kmsTimeoutMs` on the store. Lower than
 * `DEFAULT_KMS_TIMEOUT_MS` because one write can make both calls while it holds the vault's lock file.
 */
export const DEFAULT_VAULT_KMS_TIMEOUT_MS = 10_000;

export interface ResolvedEncryptedCredentialStoreLimits {
  readonly maxFileBytes: number;
  readonly maxVaultBytes: number;
  readonly maxScryptMemoryBytes: number;
}

/** A host-set credential-store limit: a positive safe integer. The host's value is the cap (plan 239 Task 5). */
export function validateCredentialLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

export function resolveEncryptedCredentialStoreLimits(limits?: EncryptedCredentialStoreLimits): ResolvedEncryptedCredentialStoreLimits {
  return {
    maxFileBytes: validateCredentialLimit("limits.maxFileBytes", limits?.maxFileBytes ?? DEFAULT_MAX_ENVELOPE_FILE_BYTES),
    maxVaultBytes: validateCredentialLimit("limits.maxVaultBytes", limits?.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES),
    maxScryptMemoryBytes: validateCredentialLimit(
      "limits.maxScryptMemoryBytes",
      limits?.maxScryptMemoryBytes ?? DEFAULT_MAX_SCRYPT_MEMORY_BYTES,
    ),
  };
}

/**
 * `kmsTimeoutMs`: a positive safe integer whose double stays under `LOCK_STALE_MS`. A write makes at
 * most one unwrap and one wrap under the lock file; past that age another writer would take the lock over.
 */
export function resolveVaultKmsTimeoutMs(value: number | undefined): number {
  const timeout = value ?? DEFAULT_VAULT_KMS_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout * 2 >= LOCK_STALE_MS) {
    throw new RangeError(`kmsTimeoutMs must be a positive safe integer below ${LOCK_STALE_MS / 2}`);
  }
  return timeout;
}

export function assertScryptWorkBounds(N: number, r: number, p: number, maxMemoryBytes: number): void {
  if (N > 262_144) throw new WeakKdfParametersError("scrypt N must be <= 262144");
  if (r > 32) throw new WeakKdfParametersError("scrypt r must be <= 32");
  if (p > 16) throw new WeakKdfParametersError("scrypt p must be <= 16");
  if ((N & (N - 1)) !== 0) throw new WeakKdfParametersError("scrypt N must be a power of two");
  if (N * r * p > 2_097_152) throw new WeakKdfParametersError("scrypt work exceeds the supported limit");
  if (128 * N * r > maxMemoryBytes) throw new WeakKdfParametersError("scrypt memory exceeds the configured limit");
}

/** How long a value read from a remote secret backend is served from memory; `remoteCacheMs`. */
export const DEFAULT_REMOTE_CACHE_MS = 300_000;
/** One network step to a remote secret backend (a login or a read); `timeoutMs` on the backend. */
export const DEFAULT_REMOTE_TIMEOUT_MS = 10_000;
/**
 * After a failed remote read or login, or a failed KMS unwrap of one vault file, the next attempt waits this long, so
 * a dead backend is not asked on every call.
 */
export const REMOTE_FAILURE_CACHE_MS = 10_000;
/** At most one `warn` note per remote name in this time. */
export const REMOTE_NOTE_INTERVAL_MS = 60_000;
/** A 403 for a Vault token younger than this is a policy denial, not an expired token: no new login. */
export const VAULT_FRESH_TOKEN_MS = 60_000;
/** The largest Vault answer read. */
export const MAX_VAULT_RESPONSE_BYTES = 64 * 1024;
/** The largest Secret Manager answer read: a 64 KiB payload in base64, plus the JSON around it. */
export const MAX_GCP_RESPONSE_BYTES = 128 * 1024;
