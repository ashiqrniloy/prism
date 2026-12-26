import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, MediaContentError } from "@arnilo/prism";
import { pinnedFetch } from "@arnilo/prism/net";
import { withOpaStub } from "../../__tests__/opa-stub.js";
import { type AgentIdentity } from "../../identity/index.js";
import { createMemoryPolicyDecisionStore, createOpaPolicyEvaluator, evaluateAndAppend, PolicyError } from "../index.js";
import type { OpaDecisionDocument } from "../opa.js";

const ISSUER_URL = "https://opa.example.internal:8181/v1/data/prism/allow";

function identity(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "agent", id: "agent-1" },
    sponsor: { kind: "user", id: "sponsor-1" },
    scopes: ["mail.read"],
    issuedAt: "2026-07-23T00:00:00.000Z",
    verified: true,
    ...overrides,
  };
}

interface ScriptedStep {
  readonly status?: number;
  readonly body?: unknown;
  readonly raw?: string;
}

interface OpaFetch {
  impl: typeof fetch;
  readonly calls: number;
  readonly requests: Array<{ url: string; body?: string; contentType?: string }>;
}

/** Scripted fake OPA endpoint; undefined step hangs until abort (timeout fixture). */
function makeOpaFetch(script: (call: number) => ScriptedStep | undefined | Promise<ScriptedStep | undefined>): OpaFetch {
  let calls = 0;
  const requests: OpaFetch["requests"] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    const url = typeof input === "string" ? input : input.toString();
    requests.push({
      url,
      body: typeof init?.body === "string" ? init.body : undefined,
      contentType: init?.headers ? String((init.headers as Record<string, string>)["content-type"] ?? "") : undefined,
    });
    const step = await script(calls);
    if (step === undefined) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), {
          once: true,
        });
      });
    }
    const body = step.raw ?? JSON.stringify(step.body ?? {});
    return new Response(body, { status: step.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return {
    impl: impl as typeof fetch,
    get calls() {
      return calls;
    },
    requests,
  };
}

function makeVerifier(options: {
  url?: string;
  script: (call: number) => ScriptedStep | undefined | Promise<ScriptedStep | undefined>;
  overrides?: Partial<Parameters<typeof createOpaPolicyEvaluator>[0]>;
}) {
  const fetchApi = makeOpaFetch(options.script);
  const verifier = createOpaPolicyEvaluator({
    url: options.url ?? ISSUER_URL,
    policyId: "opa-prism",
    policyVersion: "2026-08-01",
    fetch: fetchApi.impl,
    ...options.overrides,
  });
  return { verifier, fetchApi };
}

function request(overrides: Partial<Parameters<typeof evaluateAndAppend>[0]> = {}): Parameters<typeof evaluateAndAppend>[0] {
  return { identity: identity(), action: "mail.read", resource: { kind: "mailbox", id: "inbox" }, ...overrides };
}

describe("@arnilo/prism-extensions/governance OPA adapter", () => {
  it("maps boolean, {allow}, and {outcome} decisions to allow/deny/modify/approval", async () => {
    const { verifier } = makeVerifier({
      script: (call) => {
        if (call === 1) return { body: { result: true } };
        if (call === 2) return { body: { result: false } };
        if (call === 3) return { body: { result: { allow: true } } };
        if (call === 4) return { body: { result: { allow: false } } };
        return {
          body: {
            result: { outcome: "approval", reason: "needs human", evidenceRefs: ["rule:send"], expiresAt: "2026-08-08T00:00:00.000Z" },
          },
        };
      },
    });
    assert.equal((await verifier.evaluate(request())).outcome, "allow");
    assert.equal((await verifier.evaluate(request())).outcome, "deny");
    assert.equal((await verifier.evaluate(request())).outcome, "allow");
    assert.equal((await verifier.evaluate(request())).outcome, "deny");
    const approval = await verifier.evaluate(request());
    assert.equal(approval.outcome, "approval");
    assert.equal(approval.reason, "needs human");
    assert.deepEqual(approval.evidenceRefs, ["rule:send"]);
    assert.equal(approval.expiresAt, "2026-08-08T00:00:00.000Z");
  });

  it("posts POST /v1/data/<path> with redacted actor refs only (no prompts/JWTs/credentials/context)", async () => {
    const { verifier, fetchApi } = makeVerifier({ script: () => ({ body: { result: true } }) });
    await verifier.evaluate(request({ action: "mail.send", resource: { kind: "mailbox", id: "outbox" } }));
    assert.equal(fetchApi.calls, 1);
    assert.equal(fetchApi.requests[0].url, ISSUER_URL);
    assert.equal(fetchApi.requests[0].contentType, "application/json");
    const sent = JSON.parse(fetchApi.requests[0].body ?? "{}") as { input: OpaDecisionDocument };
    assert.deepEqual(sent.input.resource, { kind: "mailbox", id: "outbox" });
    assert.equal(sent.input.action, "mail.send");
    assert.deepEqual(sent.input.identity, {
      tenantId: "tenant-1",
      userId: "user-1",
      principal: { kind: "agent", id: "agent-1" },
      sponsorId: "sponsor-1",
      scopes: ["mail.read"],
    });
    for (const forbidden of ["prompt", "payload", "messages", "toolArguments", "token", "jwt", "credential", "context"]) {
      assert.ok(!(forbidden in sent.input), `input must not contain ${forbidden}`);
    }
  });

  it("rejects custom inputs carrying unrestricted payload keys (fail closed)", async () => {
    const { verifier, fetchApi } = makeVerifier({
      script: () => ({ body: { result: true } }),
      overrides: { mapInput: () => ({ action: "mail.send", payload: { raw: "prompt" } }) },
    });
    await assert.rejects(
      async () => verifier.evaluate(request()),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_PAYLOAD",
    );
    assert.equal(fetchApi.calls, 0);
  });

  it("fails closed on input oversize (default onFailure deny)", async () => {
    const { verifier, fetchApi } = makeVerifier({
      script: () => ({ body: { result: true } }),
      overrides: { maxInputBytes: 64 },
    });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "deny");
    assert.equal(fetchApi.calls, 0);
  });

  it("fails closed on malformed JSON and missing result", async () => {
    const { verifier } = makeVerifier({ script: () => ({ raw: "{not json" }) });
    const malformed = await verifier.evaluate(request());
    assert.equal(malformed.outcome, "deny");
    assert.ok(malformed.reason);
    const { verifier: noResult } = makeVerifier({ script: () => ({ body: { other: 1 } }) });
    const missing = await noResult.evaluate(request());
    assert.equal(missing.outcome, "deny");
  });

  it("fails closed on oversized response bodies (capped read, no unbounded buffering)", async () => {
    const { verifier } = makeVerifier({
      script: () => ({ raw: JSON.stringify({ result: { allow: true, reason: "x".repeat(4096) } }) }),
      overrides: { maxResponseBytes: 1024 },
    });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "deny");
  });

  it("fails closed on timeout (bounded, no retry by default) and escalates on demand", async () => {
    const { verifier, fetchApi } = makeVerifier({ script: () => undefined, overrides: { timeoutMs: 50 } });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "deny");
    assert.ok(result.reason?.includes("timed out"));
    assert.equal(fetchApi.calls, 1);
    const { verifier: escalating } = makeVerifier({ script: () => undefined, overrides: { timeoutMs: 50, onFailure: "escalate" } });
    await assert.rejects(
      async () => escalating.evaluate(request()),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_OPA_TIMEOUT",
    );
  });

  it("fails closed on transport errors and escalates with the frozen code", async () => {
    const { verifier } = makeVerifier({
      script: () => {
        throw new TypeError("ECONNREFUSED");
      },
    });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "deny");
    const { verifier: escalating } = makeVerifier({
      script: () => {
        throw new TypeError("ECONNREFUSED");
      },
      overrides: { onFailure: "escalate" },
    });
    await assert.rejects(
      async () => escalating.evaluate(request()),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_OPA_TRANSPORT",
    );
  });

  it("retries only timeout/transport/5xx up to the bounded maxRetries", async () => {
    const { verifier, fetchApi } = makeVerifier({
      script: (call) => {
        if (call <= 2) return { status: 500 };
        return { body: { result: { allow: true } } };
      },
      overrides: { maxRetries: 2 },
    });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "allow");
    assert.equal(fetchApi.calls, 3);
    const { verifier: noRetry, fetchApi: four } = makeVerifier({ script: () => ({ status: 404 }) });
    assert.equal((await noRetry.evaluate(request())).outcome, "deny");
    assert.equal(four.calls, 1);
  });

  it("sends provenance=true only when requirePolicyVersion is set; stale/missing revision fails closed", async () => {
    const { verifier: plainVerifier, fetchApi: plain } = makeVerifier({ script: () => ({ body: { result: true } }) });
    assert.equal((await plainVerifier.evaluate(request())).outcome, "allow");
    assert.ok(!plain.requests[0].url.includes("provenance"));
    const withProvenance = (revision?: string) => {
      const { verifier, fetchApi } = makeVerifier({
        script: () => ({
          body: revision === undefined ? { result: true } : { result: true, provenance: { bundles: { prism: { revision } } } },
        }),
        overrides: { requirePolicyVersion: "2026-08-01" },
      });
      return { verifier, fetchApi };
    };
    const match = withProvenance("2026-08-01");
    assert.equal((await match.verifier.evaluate(request())).outcome, "allow");
    assert.ok(match.fetchApi.requests[0].url.includes("provenance=true"));
    const stale = withProvenance("2026-07-01");
    assert.equal((await stale.verifier.evaluate(request())).outcome, "deny");
    const absent = withProvenance();
    assert.equal((await absent.verifier.evaluate(request())).outcome, "deny");
  });

  it("fails closed on unmappable decisions", async () => {
    const { verifier } = makeVerifier({ script: () => ({ body: { result: 42 } }) });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "deny");
    const { verifier: escalating } = makeVerifier({
      script: () => ({ body: { result: { outcome: "explode" } } }),
      overrides: { onFailure: "escalate" },
    });
    await assert.rejects(
      async () => escalating.evaluate(request()),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_OPA_DECISION_MAPPING",
    );
  });

  it("redacts OPA-provided reason and evidence refs before they leave the adapter", async () => {
    const { verifier } = makeVerifier({
      script: () => ({ body: { result: { outcome: "allow", reason: "ok super-secret", evidenceRefs: ["super-secret", "rule:1"] } } }),
      overrides: { redactor: createSecretRedactor(["super-secret"]) },
    });
    const result = await verifier.evaluate(request());
    assert.equal(result.outcome, "allow");
    assert.ok(!result.reason?.includes("super-secret"));
    assert.deepEqual(result.evidenceRefs, ["[REDACTED]", "rule:1"]);
  });

  it("records decisions through evaluateAndAppend into the durable ledger (ownership-scoped)", async () => {
    const { verifier } = makeVerifier({ script: () => ({ body: { result: { allow: true } } }) });
    const store = createMemoryPolicyDecisionStore();
    const record = await evaluateAndAppend(request({ action: "mail.send" }), {
      store,
      evaluator: verifier,
      id: "decision-1",
    });
    assert.equal(record.outcome, "allow");
    assert.equal(record.policyId, "opa-prism");
    assert.equal(record.policyVersion, "2026-08-01");
    assert.equal(record.actor.principalId, "agent-1");
    assert.equal(record.actor.tenantId, "tenant-1");
    assert.deepEqual(record.target, { kind: "mailbox", id: "inbox" });
    const page = await store.query({ tenantId: "tenant-1", userId: "user-1" });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].id, "decision-1");
  });

  it("records fail-closed denials too (audit trail) and keeps requirePolicyVersion semantics", async () => {
    const { verifier } = makeVerifier({ script: () => ({ status: 500 }) });
    const store = createMemoryPolicyDecisionStore();
    const record = await evaluateAndAppend(request(), { store, evaluator: verifier, id: "denied-1" });
    assert.equal(record.outcome, "deny");
    assert.ok(record.reason);
    const pinned = createMemoryPolicyDecisionStore({ requirePolicyVersion: "2026-08-01" });
    const { verifier: other } = makeVerifier({ script: () => ({ body: { result: true } }), overrides: { policyVersion: "2026-07-01" } });
    await assert.rejects(
      async () => evaluateAndAppend(request(), { store: pinned, evaluator: other, id: "denied-2" }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VERSION",
    );
  });

  it("propagates caller aborts instead of converting them to a policy outcome", async () => {
    const { verifier } = makeVerifier({ script: () => undefined, overrides: { timeoutMs: 10_000 } });
    const controller = new AbortController();
    const pending: Promise<unknown> = Promise.resolve(verifier.evaluate(request({ signal: controller.signal })));
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
  });

  it("applies SSRF policy to the endpoint (a named deny, or the PolicyError under escalate; zero calls)", async () => {
    const { verifier, fetchApi } = makeVerifier({
      url: "http://127.0.0.1:8181/v1/data/prism/allow",
      script: () => ({ body: { result: true } }),
    });
    assert.deepEqual(await verifier.evaluate(request()), { outcome: "deny", reason: "OPA endpoint host is not allowed" });
    const escalating = makeVerifier({
      url: "http://127.0.0.1:8181/v1/data/prism/allow",
      script: () => ({ body: { result: true } }),
      overrides: { onFailure: "escalate" },
    });
    await assert.rejects(
      async () => escalating.verifier.evaluate(request()),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_OPA_SSRF_DENIED",
    );
    assert.equal(fetchApi.calls + escalating.fetchApi.calls, 0);
  });

  it("opa_loopback_without_allow_list_is_a_named_deny", async () => {
    // Probe P5: a real OPA stub on loopback over the default (pinned) fetch.
    await withOpaStub(async (stub) => {
      const evaluator = createOpaPolicyEvaluator({ url: stub.url, policyId: "p", policyVersion: "1" });
      assert.deepEqual(await evaluator.evaluate(request()), { outcome: "deny", reason: "OPA endpoint host is not allowed" });
      assert.equal(stub.requests.length, 0);
    });
  });

  it("opa_loopback_with_allowed_hostname_evaluates", async () => {
    await withOpaStub(async (stub) => {
      const evaluator = createOpaPolicyEvaluator({
        url: stub.url,
        policyId: "p",
        policyVersion: "1",
        ssrf: { allowedHostnames: ["127.0.0.1"] },
      });
      assert.equal((await evaluator.evaluate(request())).outcome, "allow");
      assert.equal(stub.requests.length, 1);
    });
  });

  it("an allow-list that does not name the loopback endpoint still denies it", async () => {
    await withOpaStub(async (stub) => {
      const evaluator = createOpaPolicyEvaluator({
        url: stub.url,
        policyId: "p",
        policyVersion: "1",
        ssrf: { allowedHostnames: ["opa.example.internal"] },
      });
      assert.deepEqual(await evaluator.evaluate(request()), { outcome: "deny", reason: "OPA endpoint host is not allowed" });
      assert.equal(stub.requests.length, 0);
    });
  });

  it("a plaintext non-loopback endpoint is refused before any lookup, even when allow-listed", async () => {
    const evaluator = createOpaPolicyEvaluator({
      url: "http://opa.example.internal:8181/v1/data/prism/allow",
      policyId: "p",
      policyVersion: "1",
      ssrf: { allowedHostnames: ["opa.example.internal"] },
    });
    assert.deepEqual(await evaluator.evaluate(request()), { outcome: "deny", reason: "OPA endpoint host is not allowed" });
  });

  it("opa_headers_use_pinned_fetch", async () => {
    // Before plan 259 Task 2 the package sent headers through the global fetch, skipping DNS pinning.
    let globalCalls = 0;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      globalCalls += 1;
      throw new Error("global fetch must not be used");
    }) as unknown as typeof fetch);
    try {
      await withOpaStub(async (stub) => {
        const evaluator = createOpaPolicyEvaluator({
          url: stub.url,
          policyId: "p",
          policyVersion: "1",
          ssrf: { allowedHostnames: ["127.0.0.1"] },
          headers: () => ({ authorization: "Bearer pinned" }),
        });
        assert.equal((await evaluator.evaluate(request())).outcome, "allow");
        assert.deepEqual(stub.requests, ["Bearer pinned"]);
      });
    } finally {
      fetchSpy.mockRestore();
    }
    assert.equal(globalCalls, 0);
  });

  it("headers resolve per evaluation, and a resolver failure is a credential deny without its message", async () => {
    let n = 0;
    const seen: string[] = [];
    const { verifier } = makeVerifier({
      script: () => ({ body: { result: true } }),
      overrides: {
        headers: () => ({ authorization: `Bearer t${++n}` }),
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          seen.push(String((init?.headers as Record<string, string> | undefined)?.authorization));
          return new Response(JSON.stringify({ result: true }), { status: 200 });
        }) as typeof fetch,
      },
    });
    await verifier.evaluate(request());
    await verifier.evaluate(request());
    assert.deepEqual(seen, ["Bearer t1", "Bearer t2"]);

    const failing = makeVerifier({
      script: () => ({ body: { result: true } }),
      overrides: {
        headers: () => {
          throw new Error("token sk-live-leak");
        },
      },
    });
    const denied = await failing.verifier.evaluate(request());
    assert.equal(denied.outcome, "deny");
    assert.equal(denied.reason, "OPA credential unavailable: OPA headers could not be resolved");
    assert.equal(failing.fetchApi.calls, 0);
  });

  it("default OPA path pins DNS through the core pinnedFetch primitive", async () => {
    // The default (no fetch option) OPA decision fetch routes through pinnedFetch:
    // an endpoint resolving to a private address fails closed as ssrf_denied
    // before any connect (rebinding defense).
    await assert.rejects(
      () =>
        pinnedFetch(
          new URL(ISSUER_URL),
          { method: "POST", body: "{}" },
          {
            resolver: async () => [{ address: "10.0.0.1", family: 4 }],
          },
        ),
      (error: unknown) => error instanceof MediaContentError && error.code === "ssrf_denied",
    );
  });

  it("validates action/resource before any network call", async () => {
    const { verifier, fetchApi } = makeVerifier({ script: () => ({ body: { result: true } }) });
    await assert.rejects(
      async () => verifier.evaluate(request({ action: "" })),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VALIDATION",
    );
    await assert.rejects(
      async () => verifier.evaluate(request({ resource: { kind: "", id: "x" } })),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VALIDATION",
    );
    assert.equal(fetchApi.calls, 0);
  });

  it("rejects invalid caps at construction; the host's value is the cap", () => {
    assert.doesNotThrow(() =>
      createOpaPolicyEvaluator({ url: ISSUER_URL, policyId: "p", policyVersion: "v", maxRetries: 5, timeoutMs: 120_000 }),
    );
    assert.throws(
      () => createOpaPolicyEvaluator({ url: ISSUER_URL, policyId: "p", policyVersion: "v", maxRetries: -1 }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_LIMITS",
    );
    assert.throws(
      () => createOpaPolicyEvaluator({ url: "not a url", policyId: "p", policyVersion: "v" }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_VALIDATION",
    );
  });
});

describe("OPA decision cache (plan 259 Task 4)", () => {
  const later = () => new Date(Date.now() + 3_600_000).toISOString();
  const fresh = (outcome: "allow" | "deny" = "allow") => ({ body: { result: { outcome, expiresAt: later() } } });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("opa_fresh_decision_is_served_from_cache", async () => {
    let resolves = 0;
    const { verifier, fetchApi } = makeVerifier({
      script: () => fresh(),
      overrides: { headers: () => ({ authorization: `Bearer t${++resolves}` }) },
    });
    const first = await verifier.evaluate(request());
    const second = await verifier.evaluate(request());
    assert.equal(fetchApi.calls, 1, "equal input before expiresAt is one request");
    assert.equal(resolves, 1, "a hit costs no headers resolve");
    assert.equal(first.outcome, "allow");
    assert.equal(second.outcome, "allow");
    assert.equal(first.evidenceRefs, undefined);
    assert.deepEqual(second.evidenceRefs, ["opa_cache:hit"]);
    await verifier.evaluate(request({ resource: { kind: "mailbox", id: "sent" } }));
    assert.equal(fetchApi.calls, 2, "a different input document is a miss");
  });

  it("opa_decision_without_expiry_is_not_cached", async () => {
    const { verifier, fetchApi } = makeVerifier({ script: () => ({ body: { result: true } }) });
    await verifier.evaluate(request());
    await verifier.evaluate(request());
    assert.equal(fetchApi.calls, 2);
  });

  it("opa_cache_respects_max_age and OPA's own expiresAt", async () => {
    const aged = makeVerifier({ script: () => fresh(), overrides: { cacheMaxAgeMs: 20 } });
    await aged.verifier.evaluate(request());
    await aged.verifier.evaluate(request());
    assert.equal(aged.fetchApi.calls, 1);
    await sleep(40);
    await aged.verifier.evaluate(request());
    assert.equal(aged.fetchApi.calls, 2, "past cacheMaxAgeMs the decision is asked again");

    const soon = makeVerifier({
      script: () => ({ body: { result: { outcome: "allow", expiresAt: new Date(Date.now() + 30).toISOString() } } }),
    });
    await soon.verifier.evaluate(request());
    await soon.verifier.evaluate(request());
    assert.equal(soon.fetchApi.calls, 1);
    await sleep(60);
    await soon.verifier.evaluate(request());
    assert.equal(soon.fetchApi.calls, 2, "a cached decision never outlives OPA's expiresAt");

    const past = makeVerifier({ script: () => ({ body: { result: { outcome: "allow", expiresAt: "2020-01-01T00:00:00.000Z" } } }) });
    await past.verifier.evaluate(request());
    await past.verifier.evaluate(request());
    assert.equal(past.fetchApi.calls, 2, "an already expired decision is not cached");
  });

  it("opa_cache_is_bounded (least recently used dropped; 0 disables)", async () => {
    const { verifier, fetchApi } = makeVerifier({ script: () => fresh(), overrides: { cacheMaxEntries: 2 } });
    const on = (id: string) => request({ resource: { kind: "mailbox", id } });
    await verifier.evaluate(on("a"));
    await verifier.evaluate(on("b"));
    await verifier.evaluate(on("a")); // hit: a is now most recent
    await verifier.evaluate(on("c")); // evicts b
    assert.equal(fetchApi.calls, 3);
    await verifier.evaluate(on("a"));
    await verifier.evaluate(on("c"));
    assert.equal(fetchApi.calls, 3, "a and c stay cached");
    await verifier.evaluate(on("b"));
    assert.equal(fetchApi.calls, 4, "b was dropped");

    const off = makeVerifier({ script: () => fresh(), overrides: { cacheMaxEntries: 0 } });
    await off.verifier.evaluate(request());
    await off.verifier.evaluate(request());
    assert.equal(off.fetchApi.calls, 2);

    assert.throws(
      () => createOpaPolicyEvaluator({ url: ISSUER_URL, policyId: "p", policyVersion: "v", cacheMaxEntries: -1 }),
      (error: unknown) => error instanceof PolicyError && error.code === "ERR_PRISM_POLICY_LIMITS",
    );
  });

  it("opa_failure_is_not_cached", async () => {
    const { verifier, fetchApi } = makeVerifier({
      script: (call) => (call === 1 ? { status: 500 } : call === 2 ? { raw: "not json" } : fresh()),
    });
    const a = await verifier.evaluate(request());
    const b = await verifier.evaluate(request());
    assert.equal(a.outcome, "deny");
    assert.equal(b.outcome, "deny");
    const c = await verifier.evaluate(request());
    assert.equal(c.outcome, "allow");
    assert.equal(fetchApi.calls, 3, "a handleFailure deny is never served from the cache");

    const version = makeVerifier({
      script: () => fresh(),
      overrides: { requirePolicyVersion: "rev-2" },
    });
    await version.verifier.evaluate(request());
    await version.verifier.evaluate(request());
    assert.equal(version.fetchApi.calls, 2, "a version-mismatch deny is not cached");
  });

  it("opa_cache_hit_is_audited", async () => {
    const store = createMemoryPolicyDecisionStore();
    const { verifier, fetchApi } = makeVerifier({ script: () => fresh("deny") });
    await evaluateAndAppend(request(), { store, evaluator: verifier, id: "d1" });
    await evaluateAndAppend(request(), { store, evaluator: verifier, id: "d2" });
    assert.equal(fetchApi.calls, 1);
    const page = await store.query({ tenantId: "tenant-1", userId: "user-1" });
    const byId = new Map(page.items.map((record) => [record.id, record]));
    assert.deepEqual(byId.get("d1")?.evidenceRefs, []);
    assert.deepEqual(byId.get("d2")?.evidenceRefs, ["opa_cache:hit"]);
    assert.equal(byId.get("d2")?.outcome, "deny");
  });
});
