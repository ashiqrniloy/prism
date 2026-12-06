/**
 * Plan 220 Task 5: the work-outcome runner toggles priming per arm, for gate M-4 row L3. The scoped arms set each
 * session's task line as the episode scope; `full-r-scoped` keeps the scope and turns scope pre-activation off.
 */
import { test } from "bun:test";
import assert from "node:assert/strict";
import { resolveMemoryFabricConfig } from "../../../packages/memory/system/src/ltm/config.ts";
import { M3_WORK_ARMS, m3SystemConfig, SESSION_SCOPE, sessionScopeText } from "./memory-arms.mjs";
import { createWorkPersona } from "./personas.mjs";

test("priming_arms_toggle_scope_preactivation_and_exemplar", () => {
  const routes = { worker: "mock/w", rehearsal: "mock/r" };
  const priming = (arm) => resolveMemoryFabricConfig(m3SystemConfig(arm, routes).ltm).delivery.priming;
  for (const arm of ["full-r-scoped", "full-r-primed", "full-r-exemplar"]) {
    assert.equal(M3_WORK_ARMS[arm].scope.text, SESSION_SCOPE, `${arm} scopes each session`);
    assert.equal(M3_WORK_ARMS[arm].stm.model, "$worker");
  }
  assert.equal(priming("full-r-scoped").scope, false, "the scoped control runs no pre-activation");
  assert.deepEqual(priming("full-r-primed").scope, { maxTokens: 400 });
  assert.equal(priming("full-r-primed").exemplar, false);
  assert.equal(priming("full-r-exemplar").exemplar, true);
  // `full-r` itself sets no scope, so the arms read before plan 220 run as they did.
  assert.equal(M3_WORK_ARMS["full-r"].scope, undefined);
});

test("session_scope_is_the_task_line_without_planted_values", () => {
  const persona = createWorkPersona("coding", 0);
  for (const session of persona.schedule) {
    const scope = sessionScopeText(session);
    assert.ok(scope.startsWith("Coding task. Context"), scope);
    assert.ok(!scope.includes("\n"));
    for (const value of Object.values(session.expected)) assert.ok(!scope.includes(String(value)), `${scope} names no answer`);
  }
});
