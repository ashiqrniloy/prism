import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { createAgent, createToolRegistry, dispatchToolCall, type ToolDefinition, toolCallContent } from "@arnilo/prism";
import { providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { providerPackage } from "@arnilo/prism/provider-kit";
import {
  type AgentIdentity,
  assertIdentityActive,
  assertIdentityMatchesOwnership,
  assertIdentityPropagation,
  DEFAULT_IDENTITY_LIMITS,
  IdentityError,
  type IdentityVerifier,
  identityTelemetryAttributes,
  narrowIdentity,
  ownershipFromIdentity,
  resolveIdentityLimits,
} from "../index.js";

function verifiedIdentity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    tenantId: "tenant-1",
    accountId: "acct-1",
    userId: "user-1",
    principal: { kind: "agent", id: "agent-1" },
    sponsor: { kind: "user", id: "sponsor-1" },
    scopes: ["mail.read", "mail.draft", "calendar.read"],
    credentialRefs: ["m365:tenant-1:user-1"],
    issuedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    verified: true,
    ...overrides,
  };
}

describe("identity contracts", () => {
  it("assertIdentityActive rejects expired, revoked, wrong-tenant, and unverified identities", () => {
    assert.throws(
      () => assertIdentityActive(verifiedIdentity({ expiresAt: new Date(Date.now() - 1_000).toISOString() })),
      (error: unknown) => error instanceof IdentityError && error.reason === "expired",
    );
    assert.throws(
      () => assertIdentityActive(verifiedIdentity({ revokedAt: new Date(Date.now() - 1_000).toISOString() })),
      (error: unknown) => error instanceof IdentityError && error.reason === "revoked",
    );
    assert.throws(
      () => assertIdentityActive(verifiedIdentity(), { expectedTenantId: "other" }),
      (error: unknown) => error instanceof IdentityError && error.reason === "wrong_tenant",
    );
    assert.throws(
      () => assertIdentityActive({ ...verifiedIdentity(), verified: false as unknown as true }),
      (error: unknown) => error instanceof IdentityError && error.reason === "unverified",
    );
    assertIdentityActive(verifiedIdentity());
  });

  it("groups are bounded like scopes, may be empty, and are never inherited or widened", () => {
    const reason = (code: string) => (error: unknown) => error instanceof IdentityError && error.reason === code;
    const parent = verifiedIdentity({ groups: ["sre", "leads"] });
    assertIdentityActive(parent);
    assertIdentityActive(verifiedIdentity({ groups: [] }));
    assert.throws(() => assertIdentityActive(verifiedIdentity({ groups: "sre" as never })), reason("invalid_groups"));
    assert.throws(() => assertIdentityActive(verifiedIdentity({ groups: [""] })), reason("invalid_group"));
    assert.throws(() => assertIdentityActive(verifiedIdentity({ groups: ["g".repeat(129)] })), reason("group_too_large"));
    const many = Array.from({ length: 65 }, (_, index) => `g${index}`);
    assert.throws(() => assertIdentityActive(verifiedIdentity({ groups: many })), reason("too_many_groups"));

    assert.equal(narrowIdentity(parent, { scopes: ["mail.read"] }).groups, undefined, "a delegate has no group unless one is listed");
    const child = narrowIdentity(parent, { scopes: ["mail.read"], groups: ["sre"] });
    assert.deepEqual(child.groups, ["sre"]);
    assert.throws(() => narrowIdentity(parent, { scopes: ["mail.read"], groups: ["admin"] }), reason("group_widen"));
    assertIdentityPropagation(parent, child);
    assert.throws(() => assertIdentityPropagation(child, parent), reason("scope_widen"));
    assert.throws(() => assertIdentityPropagation(parent, { ...child, groups: ["admin"] }), reason("group_widen"));
    assert.throws(() => assertIdentityPropagation(verifiedIdentity(), { ...child }), reason("group_widen"));
  });

  it("narrowIdentity only narrows scopes and keeps tenant immutable", () => {
    const parent = verifiedIdentity();
    const child = narrowIdentity(parent, { scopes: ["mail.read"] });
    assert.deepEqual([...child.scopes], ["mail.read"]);
    assert.equal(child.tenantId, parent.tenantId);
    assert.equal(child.delegatedFrom?.id, parent.principal.id);
    assert.throws(
      () => narrowIdentity(parent, { scopes: ["mail.read", "mail.send"] }),
      (error: unknown) => error instanceof IdentityError && error.reason === "scope_widen",
    );
    assert.throws(
      () =>
        narrowIdentity(parent, {
          scopes: ["mail.read"],
          expiresAt: new Date(Date.parse(parent.expiresAt!) + 60_000).toISOString(),
        }),
      (error: unknown) => error instanceof IdentityError && error.reason === "expiry_widen",
    );
  });

  it("assertIdentityMatchesOwnership and propagation refuse widening", () => {
    const identity = verifiedIdentity();
    assertIdentityMatchesOwnership(identity, ownershipFromIdentity(identity));
    assert.throws(
      () => assertIdentityMatchesOwnership(identity, { tenantId: "other" }),
      (error: unknown) => error instanceof IdentityError && error.reason === "ownership_tenant",
    );
    const child = narrowIdentity(identity, { scopes: ["mail.read"] });
    assertIdentityPropagation(identity, child);
    assert.throws(
      () => assertIdentityPropagation(child, identity),
      (error: unknown) => error instanceof IdentityError && error.reason === "scope_widen",
    );
  });

  it("identityTelemetryAttributes expose refs without credential secret material", () => {
    const attrs = identityTelemetryAttributes(
      verifiedIdentity({
        credentialRefs: ["resolver:key"],
        metadata: { token: "should-not-leak" },
      }),
    );
    assert.equal(attrs["prism.identity.tenant_id"], "tenant-1");
    assert.equal(attrs["prism.identity.credential_ref_count"], "1");
    assert.equal(attrs["prism.identity.principal_id"], "agent-1");
    assert.ok(!JSON.stringify(attrs).includes("should-not-leak"));
    assert.ok(!JSON.stringify(attrs).includes("resolver:key"));
  });

  it("enforces identity byte/field caps; the host sets them", () => {
    assert.equal(resolveIdentityLimits().maxScopes, DEFAULT_IDENTITY_LIMITS.maxScopes);
    assert.throws(() => resolveIdentityLimits({ maxScopes: 0 }), RangeError);
    assert.equal(resolveIdentityLimits({ maxScopes: 10_000 }).maxScopes, 10_000);
    assert.throws(
      () =>
        assertIdentityActive(
          verifiedIdentity({ scopes: Array.from({ length: DEFAULT_IDENTITY_LIMITS.maxScopes + 1 }, (_, i) => `s${i}`) }),
        ),
      (error: unknown) => error instanceof IdentityError && error.reason === "too_many_scopes",
    );
    assert.throws(
      () => assertIdentityActive(verifiedIdentity({ scopes: ["x".repeat(DEFAULT_IDENTITY_LIMITS.maxScopeBytes + 1)] })),
      (error: unknown) => error instanceof IdentityError && error.reason === "scope_too_large",
    );
  });

  it("IdentityVerifier host seam verifies independently; tools see only opaque principal", async () => {
    const verifier: IdentityVerifier = {
      async verify(input) {
        const claim = input as { tenantId?: string };
        if (claim.tenantId !== "tenant-1") throw new IdentityError("bad tenant", "wrong_tenant");
        return verifiedIdentity({ tenantId: claim.tenantId });
      },
    };
    const identity = await verifier.verify({ tenantId: "tenant-1" });

    let sawIdentity = false;
    const tool: ToolDefinition = {
      name: "ping",
      description: "ping",
      parameters: { type: "object", properties: {} },
      execute(_args, context) {
        sawIdentity = context.principal === identity.principal;
        return { toolCallId: context.toolCallId, name: "ping", content: [{ type: "text", text: "ok" }] };
      },
    };
    const result = await dispatchToolCall({
      call: toolCallContent("call-1", "ping", {}),
      registry: createToolRegistry([tool]),
      context: { sessionId: "s", runId: "r", toolCallId: "call-1", principal: identity.principal },
      ownership: ownershipFromIdentity(identity),
      principal: identity.principal,
    });
    assert.equal(result.error, undefined);
    assert.equal(sawIdentity, true);

    const agent = await createAgent({
      model: { provider: "mock", model: "mock" },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              yield providerTextDelta("ok");
              yield providerDone();
            },
          },
        ]),
      ],
      principal: identity.principal,
      ownership: ownershipFromIdentity(verifiedIdentity()),
    });
    const run = await (await agent.session()).run("go", { principal: { kind: "user", id: "override" } });
    assert.equal(run.text, "ok");
    await agent.dispose();
  });
});
