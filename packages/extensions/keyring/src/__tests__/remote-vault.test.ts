import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentInspection, createAgent, definePackage, type PackageInput, type Secret } from "@arnilo/prism";
import { packageConformance } from "@arnilo/prism/testing";
import { createRemoteSecrets } from "../backends/cache.js";
import { RemoteSecretError, type SecretBackend } from "../backends/types.js";
import { createVaultBackend, type VaultBackendConfig } from "../backends/vault.js";
import { CredentialStoreError, type KeyringConfig, keyring, openEncryptedCredentialStore } from "../index.js";

const TOKEN_ENV = "PRISM_TEST_REMOTE_VAULT_TOKEN";
const VALUE = "remote-value-canary-0123456789";
const TOKEN = "hvs.token-canary-0123456789";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  delete process.env[TOKEN_ENV];
});

interface VaultRequest {
  readonly method: string;
  readonly path: string;
  readonly token: string | null;
  readonly namespace: string | null;
  readonly body: unknown;
}

/** A Vault stand-in on loopback; `answer` decides, the requests are recorded. */
function fakeVault(answer: (request: VaultRequest) => Response | Promise<Response>) {
  const requests: VaultRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(raw) {
      const url = new URL(raw.url);
      const text = await raw.text();
      const request = {
        method: raw.method,
        path: `${url.pathname}${url.search}`,
        token: raw.headers.get("x-vault-token"),
        namespace: raw.headers.get("x-vault-namespace"),
        body: text === "" ? undefined : JSON.parse(text),
      };
      requests.push(request);
      return answer(request);
    },
  });
  cleanups.push(() => server.stop(true));
  return { requests, address: `http://127.0.0.1:${server.port}` };
}

const kv2 = (data: Record<string, unknown>) => Response.json({ data: { data, metadata: { version: 1 } } });
const loginAnswer = (token: string, lease = 3600) => Response.json({ auth: { client_token: token, lease_duration: lease } });
const denied = () => Response.json({ errors: [`permission denied ${VALUE} ${TOKEN}`] }, { status: 403 });

interface TestCredentials {
  resolve(ref: string): Promise<Secret | undefined>;
  store(ref: string, secret: Secret): Promise<void>;
  delete(ref: string): Promise<void>;
}

/** An agent over `keyring(config)` and a package that hands out its credential API. */
async function openAgent(config: KeyringConfig) {
  let credentials: TestCredentials | undefined;
  const consumer = definePackage({
    name: "@test/consumer",
    version: "1.0.0",
    requires: { api: 3 },
    capabilities: ["credentials", "credentials:write"],
    setup(prism) {
      credentials = prism.credentials as never;
    },
  }) as PackageInput;
  const agent = await createAgent({ model: "mock/demo", packages: [keyring(config), consumer] });
  cleanups.push(() => agent.dispose());
  assert.ok(credentials);
  return { agent, credentials, notes: () => warnings(agent.inspect()) };
}

const warnings = (inspection: AgentInspection) =>
  inspection.statusNotes.filter((note) => note.level === "warn").map((note) => note.message);

function staticConfig(address: string, overrides: Partial<KeyringConfig> = {}): KeyringConfig {
  process.env[TOKEN_ENV] = TOKEN;
  return {
    backend: "none",
    remote: { openai: { backend: "vault", path: "kv/data/prism/openai", field: "key" } },
    backends: { vault: { address, allowLoopback: true, auth: { token: `env:${TOKEN_ENV}` } } },
    ...overrides,
  };
}

/** A Vault backend over an AppRole login with a clock the test moves. */
function appRoleBackend(address: string, overrides: Partial<VaultBackendConfig> = {}) {
  const clock = { ms: 0 };
  const backend = createVaultBackend(
    { address, allowLoopback: true, auth: { appRole: { roleId: "env:ROLE", secretId: "env:SECRET" } }, ...overrides },
    { resolveRef: async (ref) => ({ "env:ROLE": "role-1", "env:SECRET": "secret-1" })[ref], now: () => clock.ms },
  );
  return { backend, clock };
}

const never = new AbortController().signal;
const reasonIs = (reason: string) => (error: unknown) => {
  assert.ok(error instanceof RemoteSecretError);
  assert.equal(error.reason, reason);
  return true;
};

describe("remote secrets: Vault", () => {
  it("keyring_name_resolves_from_vault_kv2", async () => {
    const vault = fakeVault(() => kv2({ key: VALUE, other: "x" }));
    const config = staticConfig(vault.address);
    const { agent, credentials, notes } = await openAgent({
      ...config,
      remote: { openai: { backend: "vault", path: "kv/data/prism/openai", field: "key", version: "3" } },
      backends: { vault: { address: vault.address, allowLoopback: true, auth: { token: `env:${TOKEN_ENV}` }, namespace: "team/a" } },
    });
    assert.equal(vault.requests.length, 0, "setup makes no request");
    assert.equal((await credentials.resolve("keyring:openai"))?.value, VALUE);
    assert.deepEqual(vault.requests, [
      { method: "GET", path: "/v1/kv/data/prism/openai?version=3", token: TOKEN, namespace: "team/a", body: undefined },
    ]);
    assert.equal(await credentials.resolve("keyring:other"), undefined, "a name that is not remote reads the (absent) local store");
    assert.deepEqual(notes(), [], 'backend "none" gives no OS keyring warning');
    assert.equal(JSON.stringify(agent.inspect()).includes(VALUE), false);
  });

  it("vault_kv1_and_single_key_secrets_resolve_and_ambiguous_ones_do_not", async () => {
    const vault = fakeVault(({ path }) => {
      if (path === "/v1/v1/one") return Response.json({ data: { only: "a" } });
      if (path === "/v1/v1/two") return Response.json({ data: { x: "a", metadata: "b" } });
      if (path === "/v1/v1/number") return Response.json({ data: { x: 5 } });
      if (path === "/v1/v1/text") return new Response(`not json ${VALUE}`);
      return kv2({ only: "b" });
    });
    const { backend } = appRoleBackend(vault.address, { auth: { token: "env:ROLE" } });
    assert.equal(await backend.read({ path: "v1/one" }, never), "a");
    assert.equal(await backend.read({ path: "v1/two", field: "metadata" }, never), "b");
    assert.equal(await backend.read({ path: "kv/data/x" }, never), "b");
    await assert.rejects(backend.read({ path: "v1/two" }, never), reasonIs("the secret has several keys and no field is configured"));
    await assert.rejects(backend.read({ path: "v1/one", field: "toString" }, never), reasonIs("the secret has no such field"));
    await assert.rejects(backend.read({ path: "v1/number" }, never), reasonIs("the value is not a non-empty string"));
    await assert.rejects(backend.read({ path: "v1/text" }, never), reasonIs("the answer is not JSON"));
  });

  it("remote_name_is_read_only", async () => {
    const vault = fakeVault(() => kv2({ key: VALUE }));
    const { credentials } = await openAgent({ ...staticConfig(vault.address), namespace: "principal" });
    const readOnly = (error: unknown) => error instanceof CredentialStoreError && error.code === "credential_ref_readonly";
    await assert.rejects(credentials.store("keyring:openai", { type: "api_key", value: "new" }), readOnly);
    await assert.rejects(credentials.delete("keyring:openai"), readOnly);
    assert.equal(vault.requests.length, 0);
    assert.equal((await credentials.resolve("keyring:openai"))?.value, VALUE, "a remote name needs no principal");
  });

  it("vault_403_relogs_once_then_fails_closed", async () => {
    let issued = 0;
    let accepted = "t1";
    const vault = fakeVault(({ path, token }) => {
      if (path.endsWith("/login")) return loginAnswer(`t${++issued}`);
      return token === accepted ? kv2({ key: VALUE }) : denied();
    });
    const { backend, clock } = appRoleBackend(vault.address);
    const location = { path: "kv/data/x", field: "key" };
    assert.equal(await backend.read(location, never), VALUE);
    assert.deepEqual(vault.requests[0]?.body, { role_id: "role-1", secret_id: "secret-1" });
    assert.equal(vault.requests[0]?.path, "/v1/auth/approle/login");

    // The token was revoked: one new login, one retry.
    accepted = "t2";
    clock.ms = 120_000;
    assert.equal(await backend.read(location, never), VALUE);
    assert.equal(issued, 2);

    // Now the policy denies the path: again one login, one retry, and then the read fails.
    accepted = "none";
    clock.ms = 240_000;
    vault.requests.length = 0;
    await assert.rejects(backend.read(location, never), reasonIs("HTTP 403"));
    assert.equal(vault.requests.length, 3);
    // The token is new, so the next refusal does not log in at all.
    await assert.rejects(backend.read(location, never), reasonIs("HTTP 403"));
    assert.equal(vault.requests.length, 4);
    assert.equal(issued, 3);
  });

  it("vault_logs_in_again_when_the_lease_has_passed_and_shares_one_login", async () => {
    let issued = 0;
    const vault = fakeVault(async ({ path }) => {
      if (!path.endsWith("/login")) return kv2({ key: VALUE });
      await Bun.sleep(20);
      return loginAnswer(`t${++issued}`, 30);
    });
    const { backend, clock } = appRoleBackend(vault.address);
    await Promise.all(["a", "b", "c"].map((name) => backend.read({ path: `kv/data/${name}` }, never)));
    assert.equal(issued, 1);
    clock.ms = 29_999;
    await backend.read({ path: "kv/data/a" }, never);
    assert.equal(issued, 1);
    clock.ms = 30_000;
    await backend.read({ path: "kv/data/a" }, never);
    assert.equal(issued, 2);
    assert.equal(vault.requests.at(-1)?.token, "t2");
  });

  it("vault_login_failure_is_remembered_for_ten_seconds", async () => {
    const vault = fakeVault(() => Response.json({ errors: [TOKEN] }, { status: 400 }));
    const { backend, clock } = appRoleBackend(vault.address);
    const failure = reasonIs("login failed with HTTP 400");
    await assert.rejects(backend.read({ path: "kv/data/a" }, never), failure);
    await assert.rejects(backend.read({ path: "kv/data/b" }, never), failure);
    assert.equal(vault.requests.length, 1);
    clock.ms = 10_000;
    await assert.rejects(backend.read({ path: "kv/data/b" }, never), failure);
    assert.equal(vault.requests.length, 2);
  });

  it("vault_kubernetes_login_reads_the_service_account_token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-remote-vault-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const jwtPath = join(dir, "token");
    await writeFile(jwtPath, "jwt-1\n");
    const vault = fakeVault(({ path }) => (path.endsWith("/login") ? loginAnswer("k1", 0) : kv2({ key: VALUE })));
    const { backend, clock } = appRoleBackend(vault.address, { auth: { kubernetes: { role: "prism", jwtPath, mount: "k8s/eu" } } });
    await backend.read({ path: "kv/data/x" }, never);
    assert.equal(vault.requests[0]?.path, "/v1/auth/k8s/eu/login");
    assert.deepEqual(vault.requests[0]?.body, { jwt: "jwt-1", role: "prism" });
    clock.ms = 1e12;
    await backend.read({ path: "kv/data/x" }, never);
    assert.equal(vault.requests.length, 3, "a lease of 0 does not expire");
    await rm(jwtPath);
    const missing = appRoleBackend(vault.address, { auth: { kubernetes: { role: "prism", jwtPath } } });
    await assert.rejects(
      missing.backend.read({ path: "kv/data/x" }, never),
      reasonIs("the Kubernetes service-account token file could not be read"),
    );
  });

  it("backend_error_notes_without_value_or_token", async () => {
    const vault = fakeVault(denied);
    const { agent, credentials, notes } = await openAgent(staticConfig(vault.address));
    assert.equal(await credentials.resolve("keyring:openai"), undefined);
    assert.equal(await credentials.resolve("keyring:openai"), undefined);
    assert.equal(vault.requests.length, 1, "a failure is remembered, and a static token is not retried");
    assert.deepEqual(notes(), [
      'credentials-keyring: remote secret "openai" could not be read from backend "vault" (HTTP 403); it answers undefined',
    ]);
    const snapshot = JSON.stringify(agent.inspect());
    assert.equal(snapshot.includes(VALUE) || snapshot.includes(TOKEN), false);
  });

  it("remote_value_is_cached_for_cache_ms", async () => {
    let reads = 0;
    let fail = false;
    const source: SecretBackend = {
      check: () => undefined,
      async read() {
        reads += 1;
        if (fail) throw new RemoteSecretError("HTTP 500");
        return `value-${reads}`;
      },
    };
    const notes: string[] = [];
    const clock = { ms: 0 };
    const remote = createRemoteSecrets({
      entries: new Map([["a", { backend: "vault", location: { path: "x" }, source }]]),
      cacheMs: 1000,
      note: (message) => notes.push(message),
      now: () => clock.ms,
    });
    const value = async () => (await remote.read("a"))?.value;
    assert.deepEqual(await Promise.all([value(), value()]), ["value-1", "value-1"], "concurrent reads share one request");
    clock.ms = 999;
    assert.equal(await value(), "value-1");
    clock.ms = 1000;
    assert.equal(await value(), "value-2");

    fail = true;
    clock.ms = 2000;
    assert.equal(await value(), undefined, "an expired value is not served after a failure");
    clock.ms = 11_999;
    await value();
    assert.equal(reads, 3, "a failure is remembered for 10 s");
    clock.ms = 12_000;
    await value();
    assert.equal(reads, 4);
    assert.equal(notes.length, 1, "one note per name per minute");
    clock.ms = 62_000;
    await value();
    assert.equal(notes.length, 2);
    remote.dispose();
    assert.equal(await value(), undefined);
    assert.equal(reads, 5);
  });

  it("a_caller_that_aborts_does_not_cancel_the_shared_read", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source: SecretBackend = { check: () => undefined, read: () => gate.then(() => "value") };
    const remote = createRemoteSecrets({
      entries: new Map([["a", { backend: "vault", location: { path: "x" }, source }]]),
      cacheMs: 0,
      note: () => {},
    });
    const caller = new AbortController();
    const first = remote.read("a", caller.signal);
    const second = remote.read("a");
    caller.abort(new Error("caller gave up"));
    await assert.rejects(first, /caller gave up/);
    release();
    assert.equal((await second)?.value, "value");
  });

  it("vault_timeout_private_address_redirect_and_size_fail_with_fixed_reasons", async () => {
    const hang = fakeVault(() => new Promise<Response>(() => {}));
    const auth = { token: "env:ROLE" };
    const read = (address: string, overrides: Partial<VaultBackendConfig>) =>
      appRoleBackend(address, { auth, ...overrides }).backend.read({ path: "kv/data/x" }, never);
    await assert.rejects(read(hang.address, { timeoutMs: 50 }), reasonIs("no answer within the timeout"));

    const refused = reasonIs("the request was refused: private address, redirect, or answer too large");
    await assert.rejects(read("https://10.1.2.3:8200", {}), refused);
    await assert.rejects(read("https://10.1.2.3:8200", { allowedCidrs: ["192.168.0.0/16"] }), refused);
    // In an allowed range the request is tried; nothing listens there, so it ends in a timeout or no answer.
    await assert.rejects(read("https://10.255.255.1:8200", { allowedCidrs: ["10.0.0.0/8"], timeoutMs: 50 }), (error: unknown) => {
      assert.ok(error instanceof RemoteSecretError);
      return !error.reason.startsWith("the request was refused");
    });
    const redirect = fakeVault(() => new Response(null, { status: 307, headers: { location: "https://example.com/" } }));
    await assert.rejects(read(redirect.address, {}), refused);
    const large = fakeVault(() => kv2({ key: "x".repeat(70_000) }));
    await assert.rejects(read(large.address, {}), refused);
    const closed = fakeVault(() => kv2({}));
    await cleanups.pop()?.();
    await assert.rejects(read(closed.address, {}), reasonIs("the request failed without an HTTP answer"));
  });

  it("literal_vault_token_is_refused_by_schema", async () => {
    const config = staticConfig("https://vault.example.com");
    const literal = (auth: VaultBackendConfig["auth"]) =>
      createAgent({
        model: "mock/demo",
        packages: [keyring({ ...config, backends: { vault: { address: "https://vault.example.com", auth } } })],
      });
    const refused = (error: { code?: string; message?: string }) => error.code === "secret_literal" && !error.message?.includes(TOKEN);
    await assert.rejects(literal({ token: TOKEN }), refused);
    await assert.rejects(literal({ appRole: { roleId: "env:ROLE", secretId: TOKEN } }), refused);
  });

  it("wrong_remote_config_is_noted_and_the_name_stays_reserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-remote-vault-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env[TOKEN_ENV] = TOKEN;
    const path = join(dir, "vault.enc");
    const store = await openEncryptedCredentialStore({ path, getPassphrase: () => TOKEN, scrypt: { N: 16_384 } });
    await store.set({ name: "up", credential: { type: "api_key", value: "local" } });
    const vault = (address: string, auth: VaultBackendConfig["auth"]): KeyringConfig => ({
      backend: "file",
      file: { path, keyRef: `env:${TOKEN_ENV}` },
      remote: {
        up: { backend: "vault", path: "kv/../sys/seal" },
        "p/x": { backend: "vault", path: "a" },
        y: { backend: "aws", path: "a" },
      },
      backends: { vault: { address, auth } },
    });
    const cases: [KeyringConfig, RegExp[]][] = [
      [vault("https://v.example", { token: "env:A" }), [/"up" is not usable \(path must be/, /"p\/x" .*reserved/, /"y" .*backends\.aws/]],
      [vault("https://v.example", {}), [/exactly one of token/, /"p\/x"/, /"y"/]],
      [vault("http://v.example", { token: "env:A" }), [/must use https/, /"p\/x"/, /"y"/]],
      [vault("https://v.example/v1", { token: "env:A" }), [/must be an origin/, /"p\/x"/, /"y"/]],
      [vault("https://v.example", { token: "keyring:up" }), [/a login ref names a remote secret/, /"p\/x"/, /"y"/]],
    ];
    for (const [config, expected] of cases) {
      const { credentials, notes } = await openAgent(config);
      assert.equal(await credentials.resolve("keyring:up"), undefined, "no fall back to the local entry");
      const found = notes();
      assert.equal(found.length, expected.length, JSON.stringify(found));
      for (const [index, pattern] of expected.entries()) assert.match(found[index] ?? "", pattern);
    }
  });

  it("vault_login_ref_reads_the_local_store_by_its_raw_name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prism-remote-vault-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "vault.enc");
    const store = await openEncryptedCredentialStore({ path, getPassphrase: () => TOKEN, scrypt: { N: 16_384 } });
    await store.set({ name: "vault-token", credential: { type: "api_key", value: "local-token" } });
    const vault = fakeVault(() => kv2({ key: VALUE }));
    const config = staticConfig(vault.address);
    const { credentials } = await openAgent({
      ...config,
      backend: "file",
      file: { path, keyRef: `env:${TOKEN_ENV}` },
      namespace: "principal",
      backends: { vault: { address: vault.address, allowLoopback: true, auth: { token: "keyring:vault-token" } } },
    });
    assert.equal((await credentials.resolve("keyring:openai"))?.value, VALUE);
    assert.equal(vault.requests[0]?.token, "local-token");
  });

  it("keyring_with_remote_names_passes_package_conformance", async () => {
    const result = await packageConformance(keyring(staticConfig("https://vault.example.com")));
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});
