/**
 * Plan 240 Task 4 (owner, 2026-11-22): 0.14.0 ships session memory installed off (the host turns it on) and STM as the
 * compaction when on. Plan 218.4 Task 3 removed working memory: session memory is STM-only.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { MEMORY_SYSTEM_COMPONENTS, resolveMemorySystemComponents, resolveMemorySystemConfig } from "../../index.js";

describe("memory-system release defaults (plan 240 Task 4)", () => {
  it("memory_system_installs_off_and_enabled_compacts_with_stm", () => {
    const installed = resolveMemorySystemConfig({});
    assert.equal(installed.enabled, false, "installing the package turns no session on");
    const on = resolveMemorySystemConfig({ enabled: true });
    assert.equal(on.enabled, true);
    assert.equal(on.context.compaction, true, "session memory is the compaction system when on");
    assert.deepEqual(resolveMemorySystemComponents({ enabled: true }), { stm: true, rehearsal: false, ltm: false, sleep: false });
    assert.deepEqual(MEMORY_SYSTEM_COMPONENTS, ["stm", "rehearsal", "ltm", "sleep"]);
    assert.equal("wm" in on, false, "the resolved config has no wm section");
  });

  it("rehearsal_defaults_on_with_stm_and_ltm", () => {
    const ltm = { tools: { root: "./memory" } } as never;
    assert.equal(resolveMemorySystemComponents({ ltm }).rehearsal, true, "stm (on by default) and ltm turn Rehearsal on");
    assert.equal(resolveMemorySystemComponents({}).rehearsal, false, "no ltm, no Rehearsal");
    assert.equal(resolveMemorySystemComponents({ ltm, rehearsal: false }).rehearsal, false);
    assert.throws(() => resolveMemorySystemComponents({ ltm, stm: false, rehearsal: {} }), /"rehearsal" needs "stm"/);
    assert.equal(resolveMemorySystemComponents({ ltm, stm: false }).rehearsal, false, "omitted, it follows stm");
    // The package passes its resolved components (setup.ts); a caller that wants the worker config on passes it.
    assert.equal(resolveMemorySystemConfig({}, { rehearsal: true }).rehearsal.enabled, true);
  });

  it("memory_defaults_match_plan_223", () => {
    // Owner decision 2026-12-27 (plan 278 Task 10): plan 223's experiments are not complete. STM stays the only
    // memory system in force by default; LTM, Rehearsal and Sleep stay off unless configured.
    assert.deepEqual(resolveMemorySystemComponents({}), { stm: true, rehearsal: false, ltm: false, sleep: false });
    assert.deepEqual(resolveMemorySystemConfig({}), {
      enabled: false,
      recallLimits: {},
      stm: {
        thinkingLevel: "low",
        outputTokens: 16_384,
        triggerTokens: 10_000,
        contextTokens: 4_000,
        habituation: { windowEvents: 50 },
        boundaries: false,
        boundaryGapMinutes: 10,
        verbatimUserChars: 2_000,
      },
      rehearsal: {
        thinkingLevel: "low",
        outputTokens: 16_384,
        enabled: false,
        triggerTokens: 80_000,
        targetRatio: 0.2,
        disposeTimeoutMs: 20_000,
        episodes: false,
        policy: "model",
      },
      context: {
        compaction: true,
        compactAt: { ratio: 0.8 },
        compactAfterRun: { maxTokens: 80_000 },
        eviction: "relevance",
      },
      worker: {},
      scope: { maxBytes: 32_768 },
    });
  });
});
