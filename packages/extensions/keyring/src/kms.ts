import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { decodeBase64, hasExactKeys, isObject } from "./envelope.js";
import { CredentialDecryptError, CredentialStoreError, CredentialStoreTimeoutError } from "./errors.js";
import {
  DEFAULT_KMS_TIMEOUT_MS,
  DEFAULT_MAX_ENVELOPE_FILE_BYTES,
  DEFAULT_MAX_VAULT_BYTES,
  type ResolvedEncryptedCredentialStoreLimits,
  validateCredentialLimit,
} from "./limits.js";

const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const DEK_BYTES = 32;
/**
 * The KMS envelope version written today. Version 2 binds associated data (the
 * `"prism-keyring-kms:v2"` label and the wrapped DEK) into the AES-GCM tag; version 1 had none and
 * still decrypts.
 */
export const KMS_ENVELOPE_VERSION = 2 as const;
const KMS_AAD_LABEL = "prism-keyring-kms:v2";

function kmsAad(wrappedDekBase64: string): Buffer {
  return Buffer.from(`${KMS_AAD_LABEL}\u0000${wrappedDekBase64}`, "utf8");
}

/** Host KMS / HSM wrap-unwrap seam. Never log key material. */
export interface HostKms {
  wrapKey(plaintextDek: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  unwrapKey(wrappedDek: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Whether a value handed over untyped (a package service) has the two `HostKms` functions. */
export function isHostKms(value: unknown): value is HostKms {
  const kms = value as Partial<HostKms> | null | undefined;
  return typeof kms?.wrapKey === "function" && typeof kms.unwrapKey === "function";
}

export interface KmsEnvelope {
  /** `KMS_ENVELOPE_VERSION` (2) when written; 1 is read for envelopes written before associated data. */
  readonly version: typeof KMS_ENVELOPE_VERSION | 1;
  readonly algorithm: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly wrappedDek: string;
  readonly ciphertext: string;
}

export interface HostKmsCryptoOptions {
  readonly maxPlaintextBytes?: number;
  /** Largest serialized envelope `encryptWithHostKms` returns. Default 4 MiB (`DEFAULT_MAX_ENVELOPE_FILE_BYTES`). */
  readonly maxEnvelopeBytes?: number;
  /** Wrap/unwrap timeout. Default 60s (`DEFAULT_KMS_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
}

/** Encrypt with a random DEK; host KMS wraps the DEK. Reuses envelope size caps. */
export async function encryptWithHostKms(plaintext: Uint8Array, kms: HostKms, options: HostKmsCryptoOptions = {}): Promise<KmsEnvelope> {
  const maxPlaintext = options.maxPlaintextBytes ?? DEFAULT_MAX_VAULT_BYTES;
  const fileCap = validateCredentialLimit("maxEnvelopeBytes", options.maxEnvelopeBytes ?? DEFAULT_MAX_ENVELOPE_FILE_BYTES);
  if (!Number.isSafeInteger(maxPlaintext) || maxPlaintext < 1) throw new RangeError("maxPlaintextBytes must be a positive safe integer");
  if (plaintext.byteLength > maxPlaintext) throw new RangeError(`Plaintext exceeds ${maxPlaintext} byte limit`);
  const dek = randomBytes(DEK_BYTES);
  let envelope: KmsEnvelope;
  try {
    // Wrap first: the wrapped DEK is part of the associated data.
    const wrapped: unknown = await withTimeout(kms.wrapKey(dek, undefined), options.timeoutMs);
    // This key is the only way back to the plaintext: without one, the envelope could never be opened.
    if (!(wrapped instanceof Uint8Array) || wrapped.byteLength === 0) {
      throw new CredentialStoreError("credential_kms_failed", "Host KMS returned no wrapped key");
    }
    const wrappedDek = Buffer.from(wrapped).toString("base64");
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", dek, iv);
    cipher.setAAD(kmsAad(wrappedDek));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    envelope = {
      version: KMS_ENVELOPE_VERSION,
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      wrappedDek,
      ciphertext: ciphertext.toString("base64"),
    };
  } finally {
    // A throwing or timed-out wrap leaves no key material behind.
    zero(dek);
  }
  if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > fileCap) {
    throw new RangeError(`KMS envelope exceeds ${fileCap} byte limit`);
  }
  return envelope;
}

/** Checks an untrusted KMS envelope before any KMS call: exact keys, strict base64, and sizes within `limits`. */
export function parseKmsEnvelope(value: unknown, limits: ResolvedEncryptedCredentialStoreLimits): KmsEnvelope {
  if (
    !isObject(value) ||
    !hasExactKeys(value, ["version", "algorithm", "iv", "tag", "wrappedDek", "ciphertext"]) ||
    (value.version !== KMS_ENVELOPE_VERSION && value.version !== 1) ||
    value.algorithm !== "aes-256-gcm"
  ) {
    throw new CredentialDecryptError("Invalid KMS credential envelope");
  }
  decodeBase64(value.iv, "cipher IV", IV_BYTES, IV_BYTES);
  decodeBase64(value.tag, "cipher tag", AUTH_TAG_BYTES, AUTH_TAG_BYTES);
  if (decodeBase64(value.wrappedDek, "wrapped key", limits.maxFileBytes).length === 0)
    throw new CredentialDecryptError("Invalid wrapped key");
  decodeBase64(value.ciphertext, "ciphertext", limits.maxVaultBytes);
  return value as unknown as KmsEnvelope;
}

export async function decryptWithHostKms(envelope: KmsEnvelope, kms: HostKms, options: HostKmsCryptoOptions = {}): Promise<Buffer> {
  if ((envelope.version !== KMS_ENVELOPE_VERSION && envelope.version !== 1) || envelope.algorithm !== "aes-256-gcm") {
    throw new CredentialDecryptError("Unsupported KMS envelope");
  }
  const maxPlaintext = options.maxPlaintextBytes ?? DEFAULT_MAX_VAULT_BYTES;
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  const wrappedDek = Buffer.from(envelope.wrappedDek, "base64");
  if (iv.byteLength !== IV_BYTES || tag.byteLength !== AUTH_TAG_BYTES) {
    throw new CredentialDecryptError("Malformed KMS envelope");
  }
  let dek: Buffer | undefined;
  try {
    dek = Buffer.from(await withTimeout(kms.unwrapKey(wrappedDek, undefined), options.timeoutMs));
    if (dek.byteLength !== DEK_BYTES) throw new CredentialDecryptError("Invalid unwrapped DEK length");
    const decipher = createDecipheriv("aes-256-gcm", dek, iv);
    if (envelope.version === KMS_ENVELOPE_VERSION) decipher.setAAD(kmsAad(envelope.wrappedDek));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plaintext.byteLength > maxPlaintext) throw new CredentialDecryptError("Plaintext exceeds limit");
    return plaintext;
  } catch (error) {
    if (error instanceof CredentialDecryptError || error instanceof CredentialStoreTimeoutError || error instanceof RangeError) throw error;
    throw new CredentialDecryptError("KMS envelope decrypt failed");
  } finally {
    if (dek) zero(dek);
  }
}

/** In-memory KMS mock for tests / single-process hosts (not production HSM). */
export function createMemoryHostKms(seed = "prism-test-kms"): HostKms {
  const master = Buffer.from(seed.padEnd(32, "0").slice(0, 32));
  return {
    async wrapKey(plaintextDek) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", master, iv);
      const body = Buffer.concat([cipher.update(Buffer.from(plaintextDek)), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, body]);
    },
    async unwrapKey(wrappedDek) {
      const buf = Buffer.from(wrappedDek);
      if (buf.byteLength < IV_BYTES + AUTH_TAG_BYTES + DEK_BYTES) throw new CredentialDecryptError("wrapped DEK too short");
      const iv = buf.subarray(0, IV_BYTES);
      const tag = buf.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES);
      const body = buf.subarray(IV_BYTES + AUTH_TAG_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", master, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    },
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs = DEFAULT_KMS_TIMEOUT_MS): Promise<T> {
  const ms = timeoutMs ?? DEFAULT_KMS_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms < 1) {
    throw new RangeError("timeoutMs must be a positive safe integer");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new CredentialStoreTimeoutError("Host KMS timed out")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function zero(buf: Buffer): void {
  buf.fill(0);
}

/** timing-safe compare helper for hosts verifying wrapped key lengths. */
export function kmsBuffersEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
