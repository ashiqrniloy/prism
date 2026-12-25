import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "node:fs/promises";
import { atomicWriteFile, atomicWriteFileAsync, fileStampAsync, readFileIfExistsAsync } from "../file-io.js";
import {
  CredentialDecryptError,
  createMemoryHostKms,
  DEFAULT_SCRYPT_N,
  decryptBytes,
  decryptWithHostKms,
  ENVELOPE_VERSION,
  type EncryptedEnvelope,
  encryptBytes,
  encryptWithHostKms,
  type HostKms,
  KMS_ENVELOPE_VERSION,
  type KmsEnvelope,
  openEncryptedCredentialStore,
  resolveScryptParameters,
} from "../index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-envelope-v2-"));
  tempDirs.push(dir);
  return join(dir, name);
}

/** A version-1 vault envelope as the keyring wrote it before associated data: AES-GCM with no AAD. */
function versionOneEnvelope(plaintext: string, passphrase: string, N: number): EncryptedEnvelope {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    version: 1,
    kdf: { algorithm: "scrypt", N, r: 8, p: 1, salt: salt.toString("base64"), keyLength: 32 },
    cipher: { algorithm: "aes-256-gcm", iv: iv.toString("base64") },
    ciphertext: Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64"),
  };
}

function versionOneVaultFile(path: string, N: number): void {
  const vault = {
    version: 1,
    entries: {
      "demo\u0000apiKey": {
        kind: "credential",
        name: "apiKey",
        provider: "demo",
        credential: { type: "api_key", value: "old-secret" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  };
  writeFileSync(path, JSON.stringify(versionOneEnvelope(JSON.stringify(vault), "pass", N)), { mode: 0o600 });
}

describe("keyring envelopes", () => {
  it("kms_dek_zeroed_when_wrap_throws", async () => {
    let handed: Uint8Array | undefined;
    const kms: HostKms = {
      async wrapKey(dek) {
        handed = dek;
        throw new Error("kms unavailable");
      },
      async unwrapKey() {
        throw new Error("unused");
      },
    };
    await assert.rejects(encryptWithHostKms(Buffer.from("secret"), kms), /kms unavailable/);
    assert.ok(handed);
    assert.equal(handed.byteLength, 32);
    assert.ok(handed.every((byte) => byte === 0));
  });

  it("vault_v1_opens_and_upgrades_on_write", async () => {
    const path = tempPath("vault.json");
    versionOneVaultFile(path, 16_384);
    const store = await openEncryptedCredentialStore({ path, getPassphrase: () => "pass", scrypt: { N: 16_384 } });
    assert.equal((await store.get({ name: "apiKey", provider: "demo" }))?.value, "old-secret");

    await store.set({ name: "other", credential: { type: "api_key", value: "new-secret" } });
    const written = JSON.parse(readFileSync(path, "utf8")) as EncryptedEnvelope;
    assert.equal(written.version, ENVELOPE_VERSION);
    assert.equal(ENVELOPE_VERSION, 2);

    const reopened = await openEncryptedCredentialStore({ path, getPassphrase: () => "pass", scrypt: { N: 16_384 } });
    assert.equal((await reopened.get({ name: "apiKey", provider: "demo" }))?.value, "old-secret");
    assert.equal((await reopened.get({ name: "other" }))?.value, "new-secret");
  });

  it("swapped_ciphertext_fails_aad", async () => {
    // Vault: a version-2 ciphertext relabelled as version 1 (same key, no AAD) does not decrypt.
    const vault = await encryptBytes(Buffer.from("payload"), "pass", { N: 16_384 });
    assert.equal((await decryptBytes(vault, "pass")).toString(), "payload");
    await assert.rejects(decryptBytes({ ...vault, version: 1 }, "pass"), CredentialDecryptError);

    // KMS: the same DEK wrapped twice; the ciphertext moved under the other wrapping fails, and so
    // does a version-2 envelope relabelled as version 1.
    const inner = createMemoryHostKms();
    let dekCopy: Buffer | undefined;
    const kms: HostKms = {
      wrapKey(dek) {
        dekCopy = Buffer.from(dek);
        return inner.wrapKey(dek);
      },
      unwrapKey: (wrapped) => inner.unwrapKey(wrapped),
    };
    const envelope = await encryptWithHostKms(Buffer.from("payload"), kms);
    assert.equal(envelope.version, KMS_ENVELOPE_VERSION);
    assert.equal(KMS_ENVELOPE_VERSION, 2);
    assert.equal((await decryptWithHostKms(envelope, kms)).toString(), "payload");
    assert.ok(dekCopy);
    const rewrapped = Buffer.from(await inner.wrapKey(dekCopy)).toString("base64");
    assert.notEqual(rewrapped, envelope.wrappedDek);
    const moved: KmsEnvelope = { ...envelope, wrappedDek: rewrapped };
    await assert.rejects(decryptWithHostKms(moved, kms), CredentialDecryptError);
    await assert.rejects(decryptWithHostKms({ ...envelope, version: 1 }, kms), CredentialDecryptError);
  });

  it("kms_v1_envelope_still_decrypts", async () => {
    const kms = createMemoryHostKms();
    const dek = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dek, iv);
    const ciphertext = Buffer.concat([cipher.update("payload", "utf8"), cipher.final()]);
    const envelope: KmsEnvelope = {
      version: 1,
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      wrappedDek: Buffer.from(await kms.wrapKey(dek)).toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    assert.equal((await decryptWithHostKms(envelope, kms)).toString(), "payload");
  });

  it("default_scrypt_n_is_2_17", async () => {
    assert.equal(DEFAULT_SCRYPT_N, 2 ** 17);
    assert.equal(resolveScryptParameters().N, 2 ** 17);
    const envelope = await encryptBytes(Buffer.from("payload"), "pass");
    assert.equal(envelope.kdf.N, 2 ** 17);
    assert.equal((await decryptBytes(envelope, "pass")).toString(), "payload");
  });

  it("stored_vault_with_2_15_still_opens", async () => {
    // A vault written at the previous default (N = 2^15, envelope version 1) opens under today's default.
    const path = tempPath("old-default.json");
    versionOneVaultFile(path, 2 ** 15);
    const store = await openEncryptedCredentialStore({ path, getPassphrase: () => "pass" });
    assert.equal((await store.get({ name: "apiKey", provider: "demo" }))?.value, "old-secret");
  });

  it("atomic_write_fsyncs_before_rename", () => {
    const path = tempPath("durable.json");
    const seen: boolean[] = [];
    const spy = spyOn(fs, "fsyncSync").mockImplementation(() => {
      seen.push(existsSync(path));
    });
    try {
      atomicWriteFile(path, Buffer.from("{}"));
    } finally {
      spy.mockRestore();
    }
    // The temporary file is synced while the target does not exist yet; the directory after the rename.
    assert.deepEqual(seen, process.platform === "win32" ? [false] : [false, true]);
    assert.equal(readFileSync(path, "utf8"), "{}");
  });

  it("atomic_write_async_fsyncs_before_rename", async () => {
    const path = tempPath("durable-async.json");
    const probe = await open(tempPath("probe"), "w");
    const proto = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
    await probe.close();
    const seen: boolean[] = [];
    const original = proto.sync;
    const spy = spyOn(proto, "sync").mockImplementation(async function (this: unknown) {
      seen.push(existsSync(path));
      return await original.call(this);
    });
    try {
      await atomicWriteFileAsync(path, Buffer.from("{}"));
    } finally {
      spy.mockRestore();
    }
    assert.deepEqual(seen, process.platform === "win32" ? [false] : [false, true]);
    assert.equal(readFileSync(path, "utf8"), "{}");
  });

  it("credential_read_async_keeps_the_permission_and_size_errors", async () => {
    const path = tempPath("loose.json");
    writeFileSync(path, "{}", { mode: 0o644 });
    fs.chmodSync(path, 0o644);
    if (process.platform !== "win32") await assert.rejects(() => readFileIfExistsAsync(path, 1024), /too permissive: .*chmod 600/);
    fs.chmodSync(path, 0o600);
    await assert.rejects(() => readFileIfExistsAsync(path, 1), /exceeds 1 byte limit/);
    assert.equal((await readFileIfExistsAsync(path, 1024))?.toString(), "{}");
    assert.equal(await readFileIfExistsAsync(tempPath("absent.json"), 1024), undefined);
    assert.equal(await fileStampAsync(tempPath("absent.json")), undefined);
  });
});
