import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type PackageInput, type Secret } from "@arnilo/prism";
import { packageConformance } from "@arnilo/prism/testing";
import keyringDefinition, {
  createEncryptedCredentialStore,
  createMemoryHostKms,
  type HostKms,
  isCredentialStoreError,
  KEYRING_KMS_SERVICE,
  type KeyringConfig,
  type KmsEnvelope,
  keyring,
  openEncryptedCredentialStore,
  rotateEncryptedCredentialStorePassphrase,
} from "../index.js";
import { parseKmsEnvelope } from "../kms.js";
import { REMOTE_FAILURE_CACHE_MS, resolveEncryptedCredentialStoreLimits } from "../limits.js";
import { LOCK_STALE_MS } from "../types.js";

const MODEL = { provider: "mock", model: "demo" } as const;
const SCRYPT = { N: 16_384 };
const PASSPHRASE_ENV = "PRISM_TEST_KMS_VAULT_PASSPHRASE";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  delete process.env[PASSPHRASE_ENV];
});

function tempPath(name = "vault.json"): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-kms-vault-"));
  tempDirs.push(dir);
  return join(dir, name);
}

function countingKms(inner: HostKms = createMemoryHostKms()): HostKms & { readonly calls: { wrap: number; unwrap: number } } {
  const calls = { wrap: 0, unwrap: 0 };
  return {
    calls,
    wrapKey(dek, signal) {
      calls.wrap += 1;
      return inner.wrapKey(dek, signal);
    },
    unwrapKey(wrapped, signal) {
      calls.unwrap += 1;
      return inner.unwrapKey(wrapped, signal);
    },
  };
}

const row = (name: string, value: string) => ({ name, credential: { type: "api_key" as const, value } });

const withCode = (code: string) => (error: unknown) => isCredentialStoreError(error) && error.code === code;

/** A package that provides `keyring.kms`, listed before the keyring. */
const kmsPackage = (kms: unknown) =>
  definePackage({
    name: "@test/kms",
    version: "1.0.0",
    requires: { api: 4 },
    setup: (prism) => {
      prism.services.provide(KEYRING_KMS_SERVICE, kms);
    },
  }) as PackageInput;

/** Loads the keyring and answers what `keyring:demo` resolves to plus the keyring's status notes. */
async function load(packages: readonly PackageInput[]): Promise<{ secret: Secret | undefined; notes: string[] }> {
  let secret: Secret | undefined;
  const probe = definePackage({
    name: "@test/probe",
    version: "1.0.0",
    requires: { api: 4 },
    capabilities: ["credentials"],
    setup: async (prism) => {
      secret = await prism.credentials.resolve("keyring:demo");
    },
  }) as PackageInput;
  const agent = await createAgent({ model: MODEL, packages: [...packages, probe] });
  try {
    const notes = agent
      .inspect()
      .statusNotes.filter((note) => note.message.startsWith("credentials-keyring:"))
      .map((note) => `${note.level} ${note.message}`);
    return { secret, notes };
  } finally {
    await agent.dispose();
  }
}

describe("KMS-wrapped keyring vault", () => {
  it("kms_vault_round_trips_and_survives_two_handles", async () => {
    const path = tempPath();
    const kms = countingKms();
    const first = await openEncryptedCredentialStore({ path, kms });
    assert.deepEqual(kms.calls, { wrap: 0, unwrap: 0 }, "no file, no KMS call");
    await first.set(row("one", "first-value"));
    assert.deepEqual(kms.calls, { wrap: 1, unwrap: 0 }, "one wrap per write");

    const envelope = JSON.parse(readFileSync(path, "utf8")) as KmsEnvelope;
    assert.equal(envelope.version, 2);
    assert.equal(typeof envelope.wrappedDek, "string");
    assert.equal(readFileSync(path, "utf8").includes("first-value"), false);

    const second = await openEncryptedCredentialStore({ path, kms });
    assert.deepEqual(kms.calls, { wrap: 1, unwrap: 1 }, "one unwrap per open");
    await Promise.all([first.set(row("two", "second-value")), second.set(row("three", "third-value"))]);
    for (const store of [first, second, await openEncryptedCredentialStore({ path, kms })]) {
      assert.deepEqual((await store.list()).map((entry) => entry.name).sort(), ["one", "three", "two"]);
    }
    const before = kms.calls.unwrap;
    assert.equal((await first.get({ name: "three" }))?.value, "third-value");
    assert.equal(kms.calls.unwrap, before, "a read of an unchanged file makes no KMS call");
    assert.equal(existsSync(`${path}.lock`), false);
  });

  it("passphrase_vault_refuses_kms_open", async () => {
    const path = tempPath();
    const plain = await openEncryptedCredentialStore({ path, getPassphrase: () => "pass", scrypt: SCRYPT });
    await plain.set(row("one", "first-value"));
    const bytes = readFileSync(path, "utf8");
    const kms = countingKms();
    await assert.rejects(openEncryptedCredentialStore({ path, kms }), withCode("credential_vault_mode_mismatch"));
    // A handle that never read the file must not overwrite the other mode's vault either.
    await assert.rejects(
      async () => createEncryptedCredentialStore({ path, kms }).set(row("x", "y")),
      withCode("credential_vault_mode_mismatch"),
    );
    assert.deepEqual(kms.calls, { wrap: 0, unwrap: 0 });
    assert.equal(readFileSync(path, "utf8"), bytes);
  });

  it("kms_vault_refuses_passphrase_open", async () => {
    const path = tempPath();
    await (await openEncryptedCredentialStore({ path, kms: createMemoryHostKms() })).set(row("one", "first-value"));
    const mismatch = withCode("credential_vault_mode_mismatch");
    await assert.rejects(openEncryptedCredentialStore({ path, getPassphrase: () => "pass" }), mismatch);
    await assert.rejects(
      rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase: () => "pass", getNewPassphrase: () => "next" }),
      mismatch,
    );
  });

  it("migrate_passphrase_vault_to_kms", async () => {
    const path = tempPath();
    const old = await openEncryptedCredentialStore({ path, getPassphrase: () => "pass", scrypt: SCRYPT });
    await old.set(row("one", "first-value"));
    await old.setOAuth("demo", { access: "access-token", refresh: "refresh-token" });
    const kms = countingKms();
    await assert.rejects(
      rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase: () => "wrong", toKms: kms }),
      withCode("credential_decrypt_failed"),
    );
    await rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase: () => "pass", toKms: kms });
    assert.deepEqual(kms.calls, { wrap: 1, unwrap: 0 });

    const migrated = await openEncryptedCredentialStore({ path, kms });
    assert.equal((await migrated.get({ name: "one" }))?.value, "first-value");
    assert.equal((await migrated.getOAuth("demo"))?.refresh, "refresh-token");
    // A passphrase handle left open sees the changed file and refuses, for reads and writes.
    await assert.rejects(async () => old.get({ name: "one" }), withCode("credential_vault_mode_mismatch"));
    await assert.rejects(async () => old.set(row("late", "late-value")), withCode("credential_vault_mode_mismatch"));
    await assert.rejects(
      rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase: () => "pass", toKms: kms }),
      withCode("credential_vault_mode_mismatch"),
    );
  });

  it("missing_kms_service_notes_and_answers_undefined", async () => {
    const path = tempPath();
    const kms = createMemoryHostKms();
    await (await openEncryptedCredentialStore({ path, kms })).set(row("demo", "stored-value"));
    const config: KeyringConfig = { backend: "file", file: { path, kms: "service" } };

    const missing = await load([keyring(config)]);
    assert.equal(missing.secret, undefined);
    assert.equal(missing.notes.length, 1);
    assert.match(missing.notes[0] ?? "", /^warn .*"keyring\.kms".*before the keyring/);

    // Listed after the keyring, the service is not there yet when the keyring sets up.
    assert.equal((await load([keyring(config), kmsPackage(kms)])).secret, undefined);
    // A service that is not a HostKms is refused the same way.
    assert.match((await load([kmsPackage({ wrapKey: "no" }), keyring(config)])).notes[0] ?? "", /^warn /);

    const present = await load([kmsPackage(kms), keyring(config)]);
    assert.equal(present.secret?.value, "stored-value");
    assert.deepEqual(present.notes, []);
  });

  it("factory_kms_option_opens_the_vault_without_a_service", async () => {
    const path = tempPath();
    const kms = createMemoryHostKms();
    await (await openEncryptedCredentialStore({ path, kms })).set(row("demo", "stored-value"));
    const loaded = await load([keyring({ backend: "file", file: { path }, kms })]);
    assert.equal(loaded.secret?.value, "stored-value");
    assert.deepEqual(loaded.notes, []);
  });

  it("file_backend_needs_exactly_one_key_source", async () => {
    process.env[PASSPHRASE_ENV] = "pass";
    const path = tempPath();
    const keyRef = `env:${PASSPHRASE_ENV}`;
    const kms = createMemoryHostKms();
    const configs: KeyringConfig["file"][] = [{ path }, { path, keyRef, kms: "service" }, { kms: "service" }, { keyRef }];
    for (const file of configs) {
      const loaded = await load([kmsPackage(kms), keyring({ backend: "file", file })]);
      assert.equal(loaded.secret, undefined);
      assert.match(loaded.notes[0] ?? "", /^warn .*file\.path and exactly one of file\.keyRef or file\.kms/);
    }
    assert.match((await load([keyring({ backend: "file", file: { path, keyRef }, kms })])).notes[0] ?? "", /exactly one of/);
  });

  it("store_options_need_exactly_one_key_source", async () => {
    const path = tempPath();
    const kms = createMemoryHostKms();
    // The overloads refuse these at compile time; untyped callers get the same answer at run time.
    const open = createEncryptedCredentialStore as unknown as (options: Record<string, unknown>) => unknown;
    assert.throws(() => open({ path }), withCode("credential_key_source_invalid"));
    assert.throws(() => open({ path, kms, getPassphrase: () => "pass" }), withCode("credential_key_source_invalid"));
    assert.throws(() => open({ path, kms: { wrapKey: () => undefined } }), withCode("credential_key_source_invalid"));
    const rotate = rotateEncryptedCredentialStorePassphrase as unknown as (options: Record<string, unknown>) => Promise<void>;
    const getCurrentPassphrase = () => "pass";
    await assert.rejects(rotate({ path, getCurrentPassphrase }), withCode("credential_key_source_invalid"));
    await assert.rejects(
      rotate({ path, getCurrentPassphrase, getNewPassphrase: () => "next", toKms: kms }),
      withCode("credential_key_source_invalid"),
    );
  });

  it("kms_timeout_must_fit_the_lock", async () => {
    const path = tempPath();
    const kms = createMemoryHostKms();
    for (const kmsTimeoutMs of [LOCK_STALE_MS / 2, LOCK_STALE_MS, 0, 1.5]) {
      assert.throws(() => createEncryptedCredentialStore({ path, kms, kmsTimeoutMs }), RangeError);
      await assert.rejects(
        rotateEncryptedCredentialStorePassphrase({ path, getCurrentPassphrase: () => "pass", toKms: kms, kmsTimeoutMs }),
        RangeError,
      );
    }
    createEncryptedCredentialStore({ path, kms, kmsTimeoutMs: LOCK_STALE_MS / 2 - 1 });

    const hung: HostKms = { wrapKey: () => new Promise(() => {}), unwrapKey: () => new Promise(() => {}) };
    const store = createEncryptedCredentialStore({ path, kms: hung, kmsTimeoutMs: 20 });
    await assert.rejects(async () => store.set(row("one", "first-value")), withCode("credential_store_timeout"));
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.lock`), false, "the lock is released");
  });

  it("kms_empty_wrapped_key_never_replaces_a_vault", async () => {
    const inner = createMemoryHostKms();
    for (const wrapped of [new Uint8Array(0), undefined, "wrapped"]) {
      const kms: HostKms = { wrapKey: async () => wrapped as Uint8Array, unwrapKey: inner.unwrapKey };
      const path = tempPath();
      await (await openEncryptedCredentialStore({ path, kms: inner })).set(row("one", "first-value"));
      const bytes = readFileSync(path, "utf8");
      const store = await openEncryptedCredentialStore({ path, kms });
      await assert.rejects(store.set(row("two", "second-value")) as Promise<void>, withCode("credential_kms_failed"));
      assert.equal(readFileSync(path, "utf8"), bytes);

      const plainPath = tempPath();
      await (await openEncryptedCredentialStore({ path: plainPath, getPassphrase: () => "pass", scrypt: SCRYPT })).set(row("one", "v"));
      const plain = readFileSync(plainPath, "utf8");
      await assert.rejects(
        rotateEncryptedCredentialStorePassphrase({ path: plainPath, getCurrentPassphrase: () => "pass", toKms: kms }),
        withCode("credential_kms_failed"),
      );
      assert.equal(readFileSync(plainPath, "utf8"), plain);
    }
  });

  it("kms_outage_after_a_foreign_write_is_shared_by_reads", async () => {
    const path = tempPath();
    const inner = createMemoryHostKms();
    const other = await openEncryptedCredentialStore({ path, kms: inner });
    await other.set(row("one", "first-value"));
    let down: "hangs" | "fails" | undefined;
    const kms = countingKms({
      wrapKey: inner.wrapKey,
      unwrapKey: (wrapped) => {
        if (down === "hangs") return new Promise(() => {});
        if (down === "fails") return Promise.reject(new Error("outage"));
        return inner.unwrapKey(wrapped);
      },
    });
    const store = await openEncryptedCredentialStore({ path, kms, kmsTimeoutMs: 50 });
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      for (const [mode, code] of [
        ["hangs", "credential_store_timeout"],
        ["fails", "credential_decrypt_failed"],
      ] as const) {
        await other.set(row("one", `${mode}-value`));
        down = mode;
        const before = kms.calls.unwrap;
        const reads = await Promise.allSettled(Array.from({ length: 10 }, async () => store.get({ name: "one" })));
        for (const read of reads) assert.ok(read.status === "rejected" && withCode(code)(read.reason));
        assert.equal(kms.calls.unwrap, before + 1, "queued reads share one failed call");
        // Another write has another wrapped key, so it is asked for at once.
        down = undefined;
        await other.set(row("one", `${mode}-again`));
        assert.equal((await store.get({ name: "one" }))?.value, `${mode}-again`);
      }
      await other.set(row("one", "last-value"));
      down = "fails";
      await assert.rejects(async () => store.get({ name: "one" }), withCode("credential_decrypt_failed"));
      down = undefined;
      await assert.rejects(async () => store.get({ name: "one" }), withCode("credential_decrypt_failed"));
      now += REMOTE_FAILURE_CACHE_MS;
      assert.equal((await store.get({ name: "one" }))?.value, "last-value");
    } finally {
      clock.mockRestore();
    }
  });

  it("kms_failures_carry_no_host_error_text", async () => {
    const path = tempPath();
    const inner = createMemoryHostKms();
    const failing = (): Promise<Uint8Array> => Promise.reject(new RangeError("token=host-canary"));
    const clean = (code: string) => (error: unknown) => withCode(code)(error) && !String(error).includes("host-canary");
    const store = createEncryptedCredentialStore({ path, kms: { wrapKey: failing, unwrapKey: inner.unwrapKey } });
    await assert.rejects(async () => store.set(row("one", "first-value")), clean("credential_kms_failed"));
    await (await openEncryptedCredentialStore({ path, kms: inner })).set(row("one", "first-value"));
    await assert.rejects(
      openEncryptedCredentialStore({ path, kms: { wrapKey: failing, unwrapKey: failing } }),
      clean("credential_decrypt_failed"),
    );
  });

  it("kms_envelope_parse_is_strict_and_runs_before_the_kms", async () => {
    const path = tempPath();
    const kms = countingKms();
    await (await openEncryptedCredentialStore({ path, kms })).set(row("one", "first-value"));
    const good = JSON.parse(readFileSync(path, "utf8")) as KmsEnvelope;
    const limits = resolveEncryptedCredentialStoreLimits();
    assert.deepEqual(parseKmsEnvelope(good, limits), good);
    const bad: unknown[] = [
      null,
      [],
      { ...good, extra: 1 },
      { ...good, version: 3 },
      { ...good, algorithm: "aes-128-gcm" },
      { ...good, iv: "AAAA" },
      { ...good, tag: 7 },
      { ...good, wrappedDek: "" },
      { ...good, wrappedDek: "not base64!" },
      { ...good, ciphertext: `${good.ciphertext}*` },
      { ...good, kdf: {} },
      (({ tag: _tag, ...rest }) => rest)(good),
    ];
    for (const value of bad) {
      assert.throws(() => parseKmsEnvelope(value, limits), withCode("credential_decrypt_failed"));
      writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
      await assert.rejects(openEncryptedCredentialStore({ path, kms }), withCode("credential_decrypt_failed"));
    }
    assert.throws(() => parseKmsEnvelope(good, { ...limits, maxVaultBytes: 8 }), withCode("credential_decrypt_failed"));
    assert.equal(kms.calls.unwrap, 0, "a malformed file never reaches the KMS");
  });

  it("kms_vault_honours_host_size_limits", async () => {
    const path = tempPath();
    const kms = createMemoryHostKms();
    const value = "v".repeat(4 * 1024 * 1024);
    const limits = { maxVaultBytes: 8 * 1024 * 1024, maxFileBytes: 12 * 1024 * 1024 };
    await (await openEncryptedCredentialStore({ path, kms, limits })).set(row("big", value));
    assert.equal((await (await openEncryptedCredentialStore({ path, kms, limits })).get({ name: "big" }))?.value.length, value.length);
    const small = await openEncryptedCredentialStore({ path: tempPath(), kms, limits: { maxFileBytes: 200 } });
    await assert.rejects(async () => small.set(row("one", "x".repeat(400))), RangeError);
  });

  it("kms_config_passes_package_conformance", async () => {
    const result = await packageConformance(keyringDefinition, { config: { backend: "file", file: { path: tempPath(), kms: "service" } } });
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});
