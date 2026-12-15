import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider, PRINCIPAL_ISOLATION_OPERATIONS, principalIsolationConformance } from "@arnilo/prism/testing";
import { serveDevtools } from "../index.js";

describe("serveDevtools principal isolation conformance", () => {
  it("principal_isolation_devtools", async () => {
    // Task 1 (f): devtools guards its operator endpoint with one optional server bearer token
    // and reads through the agent's scope — no per-principal authentication on the wire.
    const wireResult = await principalIsolationConformance({
      surface: "devtools",
      skipped: "single-principal wire",
    });
    assert.equal(wireResult.ok, true);
    assert.equal(wireResult.surface, "devtools");
    assert.deepEqual(wireResult.failures, []);
    assert.equal(wireResult.skipped.length, PRINCIPAL_ISOLATION_OPERATIONS.length + 1);
    assert.ok(wireResult.skipped.every((check) => check.reason === "single-principal wire"));

    // Verify the operator endpoint still respects its agent's ownership scope on a shared store:
    // foreign-scope sessions are absent from `/api/sessions` and return 404 (matching missing ids).
    const store = createMemorySessionStore();
    const agentA = await createAgent({
      id: "devtools-tenant-a",
      model: { provider: "mock", model: "mock" },
      ownership: { tenantId: "tenant-a", userId: "alice" },
      slots: { store },
      packages: [mockProvider([[providerTextDelta("a-secret"), providerDone()]])],
    });
    const agentB = await createAgent({
      id: "devtools-tenant-b",
      model: { provider: "mock", model: "mock" },
      ownership: { tenantId: "tenant-b", userId: "bob" },
      slots: { store },
      packages: [mockProvider([[providerTextDelta("b-secret"), providerDone()]])],
    });
    const server = serveDevtools(agentA, { port: 0 });
    try {
      const sA = await agentA.session({ id: "sess-a", create: true });
      await sA.run("hello a");
      await sA.close();
      const sB = await agentB.session({ id: "sess-b", create: true });
      await sB.run("hello b");
      await sB.close();

      const listResp = await fetch(`${server.url}/api/sessions`);
      assert.equal(listResp.status, 200);
      const listed = (await listResp.json()) as { items: Array<{ sessionId: string }> };
      const ids = listed.items.map((item) => item.sessionId);
      assert.ok(ids.includes("sess-a"));
      assert.ok(!ids.includes("sess-b"));

      const foreignGet = await fetch(`${server.url}/api/sessions/sess-b`);
      const missingGet = await fetch(`${server.url}/api/sessions/missing-id`);
      assert.equal(foreignGet.status, 404);
      assert.equal(missingGet.status, 404);
      assert.equal(await foreignGet.text(), await missingGet.text());

      const foreignReplay = await fetch(`${server.url}/api/replay?session=sess-b`);
      const missingReplay = await fetch(`${server.url}/api/replay?session=missing-id`);
      assert.equal(foreignReplay.status, 404);
      assert.equal(missingReplay.status, 404);
      assert.equal(await foreignReplay.text(), await missingReplay.text());
    } finally {
      await server.close();
      await agentA.dispose();
      await agentB.dispose();
    }
  });
});
