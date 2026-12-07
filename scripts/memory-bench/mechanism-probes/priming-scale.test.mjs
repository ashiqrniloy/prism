/**
 * Plan 220.1 Task 5: the priming scale report's shape, and its two anchors: below the rules budget scope priming adds
 * nothing (Task 1 Q6), and once the rules block overflows it delivers the needed note a cue-mismatched turn misses.
 */
import { describe, expect, it } from "bun:test";
import { generateStore, PRIMING_SCALE_KIND, primingScale } from "./priming-scale.mjs";

describe("priming scale (plan 220.1 Task 5)", () => {
  it("priming_scale_report_shape", async () => {
    const report = await primingScale({ sizes: [20, 120], tasks: 4 });
    expect(report.kind).toBe(PRIMING_SCALE_KIND);
    expect(report.sizes.map((size) => size.size)).toEqual([20, 120]);
    for (const size of report.sizes) {
      expect(size.notes).toBe(size.size);
      expect(size.verified + size.candidates).toBe(size.notes);
      expect(size.rows).toMatch(/^[a-f0-9]{64}$/);
      for (const variant of ["matched", "mismatched"]) {
        const row = size.variants[variant];
        expect(row.sessions).toBe(4);
        expect(Object.keys(row.neededHitRate).sort()).toEqual(
          ["anyOther", "primingOnly", "primingOnlyTailOff", "priming", "probation", "rules", "taskText"].sort(),
        );
        // Performance criterion: at most three recalls per epoch, and a byte-identical prefix within it.
        expect(row.recallsPerEpoch.max).toBeLessThanOrEqual(3);
        expect(row.prefixStable).toBe(true);
        expect(row.primingTokens.max).toBeLessThanOrEqual(400);
      }
    }
    const [small, large] = report.sizes;
    // Below the rules budget every primable note is already a rule: priming adds nothing (Task 1 Q6).
    expect(small.variants.mismatched.rulesOverflowSessions).toBe(0);
    expect(small.variants.mismatched.marginalShareTailOff).toBe(0);
    // Past it, the needed note reaches a cue-mismatched session through priming alone.
    expect(large.variants.mismatched.rulesOverflowSessions).toBe(4);
    expect(large.variants.mismatched.neededHitRate.primingOnlyTailOff).toBeGreaterThan(0);
    // Counts, shares and hashes only: no note text leaves.
    const text = JSON.stringify(report);
    for (const note of generateStore(120, 4).notes.slice(0, 20)) expect(text).not.toContain(note.content);
    expect(text).not.toMatch(/exporter|scheduler|ledger/);
  });

  it("generated_store_is_deterministic", () => {
    expect(generateStore(200, 6)).toEqual(generateStore(200, 6));
    const store = generateStore(200, 6);
    expect(store.notes).toHaveLength(200);
    expect(store.needed).toHaveLength(6);
    expect(new Set(store.notes.map((note) => note.content)).size).toBe(200);
  });
});
