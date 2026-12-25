import { afterEach, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, definePackage, type Secret } from "@arnilo/prism";
import { providerDone, providerTextDelta, toolCallContent } from "@arnilo/prism/testing";
import { createKeyringCredentialResolver, KeyringUnavailableError, keyring, openEncryptedCredentialStore } from "../index.js";

const ref = "keyring:mail";
// These identities have the same colon-joined representation.
const alice = { principal: { kind: "user", id: "acme:alice" } };
const bob = { principal: { kind: "user:acme", id: "alice" } };
const first: Secret = { type: "api_key", value: "fixture-a" };
const second: Secret = { type: "api_key", value: "fixture-b" };
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function vaultPath() {
  const dir = await mkdtemp(join(tmpdir(), "prism-keyring-namespace-"));
  tempDirs.push(dir);
  return join(dir, "vault.enc");
}

async function openStore(path?: string) {
  return openEncryptedCredentialStore({
    path: path ?? (await vaultPath()),
    getPassphrase: () => "fixture-passphrase",
    scrypt: { N: 16_384 },
  });
}

function writableResolver(options: Parameters<typeof createKeyringCredentialResolver>[0]) {
  const { resolve, store, delete: remove } = createKeyringCredentialResolver(options);
  assert.ok(store && remove);
  return { resolve, store, delete: remove };
}

function privateName({ principal }: typeof alice) {
  const hash = createHash("sha256")
    .update(JSON.stringify([principal.kind, principal.id]))
    .digest("hex")
    .slice(0, 16);
  return `p/${hash}/mail`;
}

it("two_principals_read_their_own_secret", async () => {
  const store = await openStore();
  const resolver = writableResolver({ store, namespace: "principal" });
  await resolver.store(ref, first, alice);
  assert.equal(await resolver.resolve(ref, bob), undefined);
  await resolver.store(ref, second, bob);
  assert.deepEqual(await resolver.resolve(ref, alice), first);
  assert.deepEqual(await resolver.resolve(ref, bob), second);
  assert.deepEqual(await store.get({ name: privateName(alice) }), first);
  assert.equal(await store.get({ name: "mail" }), undefined);
  await resolver.delete(ref, alice);
  assert.equal(await resolver.resolve(ref, alice), undefined);
  assert.deepEqual(await resolver.resolve(ref, bob), second);
});

it("shared_name_resolves_for_every_principal_and_without_one", async () => {
  const store = await openStore();
  const resolver = writableResolver({ store, namespace: "principal" });
  for (const name of ["kilo", "openai-codex"]) {
    const sharedRef = `keyring:${name}`;
    await resolver.store(sharedRef, first, {});
    assert.deepEqual(await resolver.resolve(sharedRef, alice), first);
    await resolver.store(sharedRef, second, bob);
    assert.deepEqual(await resolver.resolve(sharedRef, {}), second);
    await resolver.delete(sharedRef, alice);
    assert.equal(await store.get({ name }), undefined);
  }
  const custom = writableResolver({ store, namespace: "principal", shared: ["mail"] });
  await custom.store(ref, first, {});
  assert.deepEqual(await custom.resolve(ref, alice), first);
  await assert.rejects(async () => custom.store("keyring:kilo", first, {}), KeyringUnavailableError);
});

it("no_principal_non_shared_name_fails_closed", async () => {
  const store = await openStore();
  await store.set({ name: "mail", credential: first });
  const resolver = writableResolver({ store, namespace: "principal" });
  const missingPrincipal = {
    name: "KeyringUnavailableError",
    message: "credentials-keyring: a principal-scoped ref needs a principal",
  };
  assert.equal(await resolver.resolve(ref, {}), undefined);
  assert.equal(await resolver.resolve(ref, alice), undefined);
  await assert.rejects(async () => resolver.store(ref, second, {}), missingPrincipal);
  await assert.rejects(async () => resolver.delete(ref, {}), missingPrincipal);
  assert.deepEqual(await store.get({ name: "mail" }), first);
});

it("namespace_none_is_unchanged", async () => {
  const store = await openStore();
  for (const namespace of [undefined, "none"] as const) {
    const resolver = writableResolver({ store, ...(namespace ? { namespace } : {}) });
    await resolver.store(ref, first, {});
    assert.deepEqual(await resolver.resolve(ref, bob), first);
    await resolver.delete(ref, alice);
    assert.equal(await resolver.resolve(ref, {}), undefined);
  }
});

it("refuses direct aliases of the private backend prefix, even when listed as shared", async () => {
  const store = await openStore();
  const name = privateName(alice);
  const resolver = writableResolver({ store, namespace: "principal", shared: [name] });
  const alias = `keyring:${name}`;
  await resolver.store(ref, first, alice);
  assert.equal(await resolver.resolve(alias, bob), undefined);
  assert.equal(await resolver.resolve(alias, {}), undefined);
  await assert.rejects(async () => resolver.store(alias, second, bob), KeyringUnavailableError);
  await assert.rejects(async () => resolver.delete(alias, {}), KeyringUnavailableError);
  assert.deepEqual(await resolver.resolve(ref, alice), first);
});

it("errors_name_the_requested_ref_not_the_backend_name", async () => {
  function fail({ name }: { name: string }): never {
    throw new Error(`backend failure for ${name}`);
  }
  const store = { ...(await openStore()), get: fail, set: fail, delete: fail };
  const resolver = writableResolver({
    store,
    namespace: "principal",
    delegate: {
      resolve: (asked, ctx) => {
        assert.equal(asked, "env:DEMO");
        assert.equal(ctx, alice);
        return second;
      },
    },
  });
  const error = { message: 'credentials-keyring: backend operation failed for "keyring:mail"' };
  await assert.rejects(async () => resolver.resolve(ref, alice), error);
  await assert.rejects(async () => resolver.store(ref, first, alice), error);
  await assert.rejects(async () => resolver.delete(ref, alice), error);
  assert.equal(await resolver.resolve("env:DEMO", alice), second);
});

it("uses the tool caller's principal through the installed credentials slot", async () => {
  const path = await vaultPath();
  const previous = process.env.PRISM_TEST_NAMESPACE_PASSPHRASE;
  process.env.PRISM_TEST_NAMESPACE_PASSPHRASE = "fixture-passphrase";
  let agent: Awaited<ReturnType<typeof createAgent>> | undefined;
  let stored = false;
  try {
    agent = await createAgent({
      model: "test/demo",
      packages: [
        keyring({ backend: "file", file: { path, keyRef: "env:PRISM_TEST_NAMESPACE_PASSPHRASE" }, namespace: "principal" }),
        definePackage({
          name: "@test/keyring-namespace",
          version: "1.0.0",
          requires: { api: 3 },
          capabilities: ["credentials", "credentials:write"],
          setup(prism) {
            prism.tools.register({
              name: "write_credential",
              async execute(_args, ctx) {
                assert.ok(prism.credentials.store);
                await prism.credentials.store(ref, first, ctx);
                stored = (await prism.credentials.resolve(ref, ctx))?.value === first.value;
                return { toolCallId: ctx.toolCallId, name: "write_credential" };
              },
            });
            let turn = 0;
            prism.providers.register({
              id: "test",
              async *generate() {
                if (turn++ === 0) yield { type: "tool_call", call: toolCallContent("write", "write_credential", {}) };
                else yield providerTextDelta("done");
                yield providerDone();
              },
            });
          },
        }),
      ],
    });
    const session = await agent.session();
    assert.equal((await session.run("write", alice)).status, "completed");
    assert.equal(stored, true);
    const store = await openStore(path);
    assert.deepEqual(await store.get({ name: privateName(alice) }), first);
    assert.equal(await store.get({ name: "mail" }), undefined);
    assert.equal(JSON.stringify(agent.inspect()).includes(privateName(alice)), false);
  } finally {
    if (previous === undefined) delete process.env.PRISM_TEST_NAMESPACE_PASSPHRASE;
    else process.env.PRISM_TEST_NAMESPACE_PASSPHRASE = previous;
    await agent?.dispose();
  }
});
