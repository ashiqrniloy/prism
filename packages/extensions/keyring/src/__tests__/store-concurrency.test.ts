import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openEncryptedCredentialStore } from "../encrypted-store.js";
import { CredentialStoreError } from "../errors.js";
import { createFileCredentialStore } from "../file-store.js";

// Plan 244 Task 3 (ext-policy K1): writes to one credential file never lose an entry, in one
// process or across processes.

const tempDirs: string[] = [];
const PASS = "concurrency-pass";
const SCRYPT = { N: 16_384 };

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-keyring-lock-"));
  tempDirs.push(dir);
  return join(dir, name);
}

function open(path: string, extra: { lockTimeoutMs?: number; getPassphrase?: () => string } = {}) {
  return openEncryptedCredentialStore({
    path,
    getPassphrase: extra.getPassphrase ?? (() => PASS),
    scrypt: SCRYPT,
    lockTimeoutMs: extra.lockTimeoutMs,
  });
}

function key(name: string, value: string) {
  return { name, provider: "demo", credential: { type: "api_key" as const, value } };
}

async function names(path: string): Promise<string[]> {
  return (await (await open(path)).list()).map((row) => row.name).sort();
}

describe("encrypted credential store concurrency", () => {
  it("keyring_concurrent_sets_keep_both", async () => {
    const path = tempPath("vault.enc");
    const store = await open(path);
    await Promise.all([store.set(key("one", "first-value")), store.set(key("two", "second-value"))]);
    assert.deepEqual(await names(path), ["one", "two"]);
    assert.deepEqual((await store.list()).map((row) => row.name).sort(), ["one", "two"]);
  });

  it("keyring_two_handles_one_path_keep_both", async () => {
    const path = tempPath("vault.enc");
    const b = await open(path);
    const c = await open(path);
    await b.set(key("fromB", "b-value"));
    await c.set(key("fromC", "c-value"));
    assert.deepEqual(await names(path), ["fromB", "fromC"]);
  });

  it("keyring_read_sees_other_handle_write", async () => {
    const path = tempPath("vault.enc");
    const reader = await open(path);
    const writer = await open(path);
    assert.equal(await reader.getOAuth("codex"), undefined);
    await writer.setOAuth("codex", { access: "rotated-access", refresh: "rotated-refresh" });
    assert.equal((await reader.getOAuth("codex"))?.access, "rotated-access");
  });

  it("keyring_two_processes_keep_both", async () => {
    const path = tempPath("vault.enc");
    const module = fileURLToPath(new URL("../encrypted-store.ts", import.meta.url));
    const script = `
      const { openEncryptedCredentialStore } = await import(${JSON.stringify(module)});
      const [path, prefix] = process.argv.slice(-2);
      const store = await openEncryptedCredentialStore({ path, getPassphrase: () => ${JSON.stringify(PASS)}, scrypt: { N: 16384 }, lockTimeoutMs: 60000 });
      for (let i = 0; i < 20; i++) await store.set({ name: prefix + i, provider: "demo", credential: { type: "api_key", value: "v" + i } });
    `;
    const run = (prefix: string) =>
      new Promise<void>((done, fail) => {
        execFile(process.execPath, ["-e", script, path, prefix], { timeout: 110_000 }, (error, _stdout, stderr) =>
          error ? fail(new Error(`writer ${prefix} failed: ${stderr}`)) : done(),
        );
      });
    await Promise.all([run("p"), run("q")]);
    const all = await names(path);
    assert.equal(all.length, 40);
    assert.equal(existsSync(`${path}.lock`), false);
  }, 120_000);

  it("keyring_lock_timeout_is_credential_store_busy", async () => {
    const path = tempPath("vault.enc");
    const store = await open(path, { lockTimeoutMs: 50 });
    await store.set(key("kept", "kept-value"));
    const before = readFileSync(path);
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: 1, time: new Date().toISOString() }), { mode: 0o600 });
    await assert.rejects(
      async () => store.set(key("blocked", "blocked-secret-value")),
      (error: unknown) => {
        assert.ok(error instanceof CredentialStoreError);
        assert.equal(error.code, "credential_store_busy");
        assert.equal(error.message.includes("blocked-secret-value"), false);
        return true;
      },
    );
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(
      (await store.list()).map((row) => row.name),
      ["kept"],
    );
  });

  it("keyring_abandoned_lock_is_replaced", async () => {
    const path = tempPath("vault.enc");
    const store = await open(path, { lockTimeoutMs: 500 });
    const lock = `${path}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: 1, time: "old" }), { mode: 0o600 });
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(lock, old, old);
    await store.set(key("after", "after-value"));
    assert.deepEqual(await names(path), ["after"]);
    assert.equal(existsSync(lock), false);
  });

  it("keyring_failed_write_releases_lock", async () => {
    const path = tempPath("vault.enc");
    const store = await openEncryptedCredentialStore({ path, getPassphrase: () => PASS, scrypt: SCRYPT, limits: { maxVaultBytes: 2048 } });
    await store.set(key("small", "small-value"));
    await assert.rejects(async () => store.set(key("huge", "x".repeat(4096))), /exceeds byte limit/);
    assert.equal(existsSync(`${path}.lock`), false);
    assert.deepEqual(
      (await store.list()).map((row) => row.name),
      ["small"],
    );
    await store.set(key("next", "next-value"));
    assert.deepEqual(await names(path), ["next", "small"]);
  });

  it.skipIf(process.platform === "win32")("keyring_lock_file_is_0600", async () => {
    const path = tempPath("vault.enc");
    const lock = `${path}.lock`;
    let mode: number | undefined;
    let content = "";
    const store = await open(path, {
      getPassphrase: () => {
        if (existsSync(lock)) {
          mode = statSync(lock).mode & 0o777;
          content = readFileSync(lock, "utf8");
        }
        return PASS;
      },
    });
    await store.set(key("apiKey", "lock-secret-value"));
    assert.equal(mode, 0o600);
    assert.equal(content.includes("lock-secret-value"), false);
    assert.equal(JSON.parse(content).pid, process.pid);
  });
});

describe("file credential store concurrency", () => {
  it("keyring_file_store_two_handles_keep_both", () => {
    const path = tempPath("auth.json");
    const b = createFileCredentialStore({ path });
    const c = createFileCredentialStore({ path });
    b.set(key("fromB", "b-value"));
    c.set(key("fromC", "c-value"));
    assert.deepEqual(
      createFileCredentialStore({ path })
        .list()
        .map((row) => row.name)
        .sort(),
      ["fromB", "fromC"],
    );
    // A read on a handle that did not write sees the other handle's entry.
    assert.equal(b.get({ name: "fromC", provider: "demo" })?.value, "c-value");
    assert.equal(existsSync(`${path}.lock`), false);
  });

  it("keyring_file_store_lock_timeout_is_credential_store_busy", () => {
    const path = tempPath("auth.json");
    const store = createFileCredentialStore({ path, lockTimeoutMs: 50 });
    store.set(key("kept", "kept-value"));
    writeFileSync(`${path}.lock`, "{}", { mode: 0o600 });
    assert.throws(
      () => store.set(key("blocked", "blocked-secret-value")),
      (error: unknown) =>
        error instanceof CredentialStoreError && error.code === "credential_store_busy" && !error.message.includes("blocked-secret-value"),
    );
    assert.deepEqual(
      createFileCredentialStore({ path })
        .list()
        .map((row) => row.name),
      ["kept"],
    );
  });

  it("rejects a negative lockTimeoutMs", () => {
    assert.throws(() => createFileCredentialStore({ path: tempPath("auth.json"), lockTimeoutMs: -1 }), RangeError);
  });
});
