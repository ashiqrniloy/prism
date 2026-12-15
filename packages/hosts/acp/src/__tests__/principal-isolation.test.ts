import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { PRINCIPAL_ISOLATION_OPERATIONS, principalIsolationConformance } from "@arnilo/prism/testing";

describe("serveAcp principal isolation conformance", () => {
  it("principal_isolation_acp", async () => {
    // Task 1 (f): both stdio and supplied-stream ACP use one boolean connection gate and an
    // agent-scoped session map, with no per-principal authentication on the wire.
    for (const surface of ["acp-stdio", "acp-stream"] as const) {
      const result = await principalIsolationConformance({
        surface,
        skipped: "single-principal wire",
      });
      assert.equal(result.ok, true);
      assert.equal(result.surface, surface);
      assert.deepEqual(result.failures, []);
      assert.equal(result.skipped.length, PRINCIPAL_ISOLATION_OPERATIONS.length + 1);
      assert.ok(result.skipped.every((check) => check.reason === "single-principal wire"));
    }
  });
});
