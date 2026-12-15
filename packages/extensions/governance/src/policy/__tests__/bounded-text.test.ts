import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type AgentIdentity, assertIdentityActive, DEFAULT_IDENTITY_LIMITS, IdentityError } from "../../identity/index.js";
import { APPROVAL_HARD_LIMITS, createMemoryApprovalStore, DEFAULT_POLICY_LIMITS, PolicyError, preparePolicyDecision } from "../index.js";
import { boundedText, utf8Bytes } from "../limits.js";

const NOW = Date.parse("2026-08-17T00:00:00.000Z");

function identity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "user", id: "alice" },
    scopes: ["s"],
    issuedAt: "2026-08-17T00:00:00.000Z",
    verified: true,
    ...overrides,
  };
}

function policyCode(code: string, message: RegExp) {
  return (error: unknown) => error instanceof PolicyError && error.code === code && message.test(error.message);
}

function decision(overrides: Record<string, unknown>) {
  return {
    id: "1",
    policyId: "p",
    policyVersion: "1",
    outcome: "allow",
    identity: identity(),
    target: { kind: "t", id: "1" },
    tenantId: "tenant-1",
    userId: "user-1",
    ...overrides,
  } as never;
}

describe("boundedText (plan 259 Task 6)", () => {
  it("bounded_text_keeps_caller_codes: the shared check counts UTF-8 bytes and throws the codes it is given", () => {
    const codes = { empty: "E_EMPTY", size: "E_SIZE" };
    assert.equal(boundedText("ok", "field", 2, codes), "ok");
    assert.throws(() => boundedText(undefined, "field", 8, codes), policyCode("E_EMPTY", /field required/));
    assert.throws(() => boundedText("  ", "field", 8, codes), policyCode("E_EMPTY", /field required/));
    assert.throws(() => boundedText(7, "field", 8, codes), policyCode("E_EMPTY", /field required/));
    // Two characters, four bytes: the bound is bytes, not characters.
    assert.throws(() => boundedText("éé", "field", 3, codes), policyCode("E_SIZE", /field exceeds 3 bytes/));
    assert.equal(utf8Bytes("éé"), 4);
    assert.equal(utf8Bytes({ a: 1 }), 7);
  });

  it("bounded_text_keeps_caller_codes: prepare keeps VALIDATION for empty and BOUNDS for size", () => {
    assert.throws(() => preparePolicyDecision(decision({ policyId: " " })), policyCode("ERR_PRISM_POLICY_VALIDATION", /policyId required/));
    assert.throws(
      () => preparePolicyDecision(decision({ policyId: "p".repeat(DEFAULT_POLICY_LIMITS.maxPolicyIdBytes + 1) })),
      policyCode("ERR_PRISM_POLICY_BOUNDS", /policyId exceeds/),
    );
  });

  it("bounded_text_keeps_caller_codes: approvals keep VALIDATION for both empty and size", async () => {
    const store = createMemoryApprovalStore({ authority: { policyRevision: "v1", resolveRoles: () => [] }, now: NOW });
    const input = (tenantId: string) =>
      ({
        tenantId,
        requester: identity({ tenantId }),
        action: { kind: "invoice.release", digest: "d-1" },
        requirements: [{ role: "finance-approver", quorum: 1 }],
        expiresAt: "2026-08-18T00:00:00.000Z",
      }) as never;
    await assert.rejects(() => store.create(input(" ")), policyCode("ERR_PRISM_POLICY_VALIDATION", /approval tenant required/));
    await assert.rejects(
      () => store.create(input("t".repeat(APPROVAL_HARD_LIMITS.maxTenantBytes + 1))),
      policyCode("ERR_PRISM_POLICY_VALIDATION", /approval tenant exceeds/),
    );
  });

  it("bounded_text_keeps_caller_codes: identity keeps its own reasons and counts bytes", () => {
    const max = DEFAULT_IDENTITY_LIMITS.maxPrincipalIdBytes;
    // Fits by characters, not by bytes.
    const tenantId = "é".repeat(Math.ceil((max + 1) / 2));
    assert.ok(tenantId.length <= max);
    assert.throws(
      () => assertIdentityActive(identity({ tenantId }), { now: NOW }),
      (error: unknown) => error instanceof IdentityError && error.reason === "tenant_too_large",
    );
  });
});
