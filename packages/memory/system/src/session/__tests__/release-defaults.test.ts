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
    // A direct call defaults to Rehearsal on (the package passes its resolved components, setup.ts).
    assert.equal(resolveMemorySystemConfig({}).rehearsal.enabled, true);
  });
});
