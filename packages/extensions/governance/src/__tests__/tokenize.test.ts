import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createAgent, createMemorySessionStore, definePackage, type ModelProvider, PackageLoadError } from "@arnilo/prism";
import { bindManifestInstance, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import governance, {
  applyFieldPolicy,
  createAuditFieldRedactor,
  createProtectedFieldPolicy,
  type FieldPolicy,
  FieldPolicyError,
  type GovernanceFieldPolicyService,
} from "../index.js";

const ENV_KEY = "PRISM_TEST_GOVERNANCE_TOKEN_KEY";
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

function referenceToken(key: string | Uint8Array, path: string, value: string, prefix = "tok_"): string {
  const digest = createHmac("sha256", key).update(`${path}\u0000${value}`).digest("hex").slice(0, 32);
  return `${prefix}${digest}`;
}

function mockProviderPackage() {
  const provider: ModelProvider = {
    id: "mock",
    async *generate() {
      yield providerTextDelta("ok");
      yield providerDone();
    },
  };
  return definePackage({
    name: "@test/governance-tokenize-provider",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.providers.register(provider);
    },
  });
}

describe("governance field-policy HMAC-SHA256 tokenization (plan 254 Task 11)", () => {
  const policy = createProtectedFieldPolicy();
  const labelFor = (key: string) => (key === "phone" || key === "backup" ? "token" : key === "nested" ? "public" : undefined);

  it("tokenize_is_keyed_hmac", () => {
    const input = { phone: "+15551234567", backup: "+15551234567" };
    const keyA = "host-hmac-key-alpha";
    const keyB = "host-hmac-key-beta";
    const keyBytes = new TextEncoder().encode(keyA);

    const outA = applyFieldPolicy(input, policy, { destination: "audit", labelFor, tokenKey: keyA });
    const outB = applyFieldPolicy(input, policy, { destination: "audit", labelFor, tokenKey: keyB });
    const outBytes = applyFieldPolicy(input, policy, { destination: "audit", labelFor, tokenKey: keyBytes });
    const outPrefixed = applyFieldPolicy(input, policy, { destination: "audit", labelFor, tokenKey: keyA, tokenPrefix: "t_" });

    assert.match(outA.phone, /^tok_[0-9a-f]{32}$/);
    assert.equal(outA.phone, referenceToken(keyA, "phone", "+15551234567"));
    assert.equal(outB.phone, referenceToken(keyB, "phone", "+15551234567"));
    assert.notEqual(outA.phone, outB.phone, "different host keys must produce different tokens");
    assert.equal(outBytes.phone, outA.phone, "Uint8Array key matches equivalent UTF-8 string key");
    assert.equal(outPrefixed.phone, referenceToken(keyA, "phone", "+15551234567", "t_"));
    assert.notEqual(outA.phone, outA.backup, "different paths remain domain-separated");

    const redactor = createAuditFieldRedactor(policy, { labelFor, tokenKey: keyA });
    const redacted = redactor.apply(input);
    assert.equal((redacted.record as { phone: string }).phone, outA.phone);
    assert.ok(redacted.redactions?.some((entry) => entry.path === "phone" && entry.reason === "tokenization"));
    assert.ok(!JSON.stringify(redacted).includes("+15551234567"));
    assert.ok(!JSON.stringify(redacted).includes(keyA));
  });

  it("tokenize_without_key_fails_closed", () => {
    const seenRedactions: string[] = [];
    const tokenizePolicy: FieldPolicy = () => ({ action: "tokenize", reason: "tokenization" });

    assert.throws(
      () =>
        applyFieldPolicy({ phone: "+15551234567" }, policy, {
          destination: "audit",
          labelFor,
          onRedact: (path) => seenRedactions.push(path),
        }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message) && error.path === "phone",
    );
    assert.deepEqual(seenRedactions, [], "failing closed on missing tokenKey does not invoke onRedact");

    assert.throws(
      () => applyFieldPolicy({ count: 42 }, tokenizePolicy, { destination: "audit" }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
      "non-string tokenized leaf still fails closed without tokenKey",
    );

    assert.throws(
      () => applyFieldPolicy({ nested: {} }, tokenizePolicy, { destination: "audit" }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
      "tokenized container fails closed without tokenKey even when empty",
    );

    const redactor = createAuditFieldRedactor(policy, { labelFor });
    assert.throws(
      () => redactor.apply({ phone: "+15551234567" }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
    );

    assert.throws(
      () => applyFieldPolicy({ ok: "v" }, () => ({ action: "allow" }), { destination: "audit", tokenKey: "" }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
    );
    assert.throws(
      () => createAuditFieldRedactor(policy, { labelFor, tokenKey: new Uint8Array(0) }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
    );
  });

  it("tokenize_without_key_fails_setup", async () => {
    setEnv(ENV_KEY, undefined);
    await assert.rejects(
      () =>
        createAgent({
          id: "gov-missing-token-key",
          model: { provider: "mock", model: "m" },
          slots: { store: createMemorySessionStore() },
          packages: [mockProviderPackage(), governance({ tokenKey: `env:${ENV_KEY}` })],
        }),
      (error: unknown) => error instanceof Error && /tokenKey/.test(error.message) && error.message.includes(`env:${ENV_KEY}`),
    );

    setEnv(ENV_KEY, "");
    await assert.rejects(
      () =>
        createAgent({
          id: "gov-empty-token-key",
          model: { provider: "mock", model: "m" },
          slots: { store: createMemorySessionStore() },
          packages: [mockProviderPackage(), governance({ tokenKey: `env:${ENV_KEY}` })],
        }),
      (error: unknown) => error instanceof Error && /tokenKey/.test(error.message),
    );

    await assert.rejects(
      () =>
        createAgent({
          id: "gov-literal-token-key",
          model: { provider: "mock", model: "m" },
          slots: { store: createMemorySessionStore() },
          packages: [mockProviderPackage(), governance({ tokenKey: "not-a-secret-ref" })],
        }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "secret_literal" && error.path === "/tokenKey",
    );

    setEnv(ENV_KEY, "project-scope-test-key");
    const projectInstance = bindManifestInstance(
      governance,
      { tokenKey: `env:${ENV_KEY}` },
      {
        optional: false,
        source: {
          kind: "manifest",
          scope: "project",
          scopes: { tokenKey: "project" },
        },
      },
    );
    await assert.rejects(
      () =>
        createAgent({
          id: "gov-project-token-key",
          model: { provider: "mock", model: "m" },
          slots: { store: createMemorySessionStore() },
          packages: [mockProviderPackage(), projectInstance],
        }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied" && error.path === "/tokenKey",
      "tokenKey is an x-prism-authority key and must be refused from project manifests",
    );
  });

  it("governance_tokenKey_config_resolves_once_and_binds_fieldPolicy_service", async () => {
    const secretValue = "super-secret-host-hmac-key-0123456789";
    let resolveCalls = 0;
    let service: GovernanceFieldPolicyService | undefined;

    const captureService = definePackage({
      name: "@test/capture-field-policy",
      version: "0.0.0",
      requires: { api: 3 },
      setup(prism) {
        service = prism.services.consume<GovernanceFieldPolicyService>("governance.fieldPolicy");
      },
    });

    const agent = await createAgent({
      id: "gov-with-token-key",
      model: { provider: "mock", model: "m" },
      slots: {
        store: createMemorySessionStore(),
        credentials: {
          async resolve(ref) {
            if (ref === "keyring:governance-token-key") {
              resolveCalls += 1;
              return { type: "custom", value: secretValue };
            }
            return undefined;
          },
        },
      },
      packages: [mockProviderPackage(), governance({ tokenKey: "keyring:governance-token-key" }), captureService],
    });

    assert.equal(resolveCalls, 1, "tokenKey is resolved once at setup");
    assert.ok(service, "governance.fieldPolicy service is provided");

    const out = service.apply({ phone: "+15551234567" }, policy, { destination: "audit", labelFor });
    assert.equal(out.phone, referenceToken(secretValue, "phone", "+15551234567"));

    const redactor = service.createAuditRedactor(policy, { labelFor });
    const redacted = redactor.apply({ phone: "+15551234567" });
    assert.equal((redacted.record as { phone: string }).phone, out.phone);

    // Explicitly passing an empty tokenKey still fails closed rather than silently falling back.
    assert.throws(
      () => service?.apply({ phone: "+15551234567" }, policy, { destination: "audit", labelFor, tokenKey: "" }),
      FieldPolicyError,
    );

    assert.ok(!JSON.stringify(agent.inspect()).includes(secretValue), "resolved tokenKey never appears in inspect()");
    assert.equal(resolveCalls, 1, "tokenizing does not re-resolve tokenKey per call");
    await agent.dispose();

    // Without tokenKey configured, the service still fails closed when a policy selects tokenize.
    let unkeyedService: GovernanceFieldPolicyService | undefined;
    const captureUnkeyed = definePackage({
      name: "@test/capture-field-policy-unkeyed",
      version: "0.0.0",
      requires: { api: 3 },
      setup(prism) {
        unkeyedService = prism.services.consume<GovernanceFieldPolicyService>("governance.fieldPolicy");
      },
    });
    const unkeyedAgent = await createAgent({
      id: "gov-without-token-key",
      model: { provider: "mock", model: "m" },
      slots: { store: createMemorySessionStore() },
      packages: [mockProviderPackage(), governance(), captureUnkeyed],
    });
    assert.ok(unkeyedService);
    assert.throws(
      () => unkeyedService?.apply({ phone: "+15551234567" }, policy, { destination: "audit", labelFor }),
      (error: unknown) => error instanceof FieldPolicyError && /tokenKey/.test(error.message),
    );
    await unkeyedAgent.dispose();
  });

  it("no_collision_over_100k_values", () => {
    const key = "collision-test-hmac-key";
    const tokenizePhone: FieldPolicy = () => ({ action: "tokenize" });
    const seen = new Set<string>();
    const count = 100_000;
    for (let i = 0; i < count; i += 1) {
      const value = `+1555${String(i).padStart(7, "0")}`;
      const out = applyFieldPolicy({ phone: value }, tokenizePhone, { destination: "audit", tokenKey: key });
      if (i === 0) assert.match(out.phone, /^tok_[0-9a-f]{32}$/);
      seen.add(out.phone);
    }
    assert.equal(seen.size, count, "100,000 distinct values must produce 100,000 distinct 32-hex HMAC tokens");
  });
});
