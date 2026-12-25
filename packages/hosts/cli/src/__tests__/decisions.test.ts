import { test } from "bun:test";
import assert from "node:assert/strict";
import { parseDecisionArgs } from "../decisions.js";
import { HOST_EXIT_CODES, UsageError } from "../exit.js";

test("decision_args_refuse_unknown_outcome", () => {
  const bad = ["a1=maybe", "a1=toString", "a1=constructor", "a1=__proto__", "a1", "=allow", "   =allow", "a1=", ""];
  for (const value of bad) {
    assert.throws(
      () => parseDecisionArgs([value]),
      (error: unknown) => error instanceof UsageError && error.exitCode === HOST_EXIT_CODES.usage,
      `expected UsageError for "${value}"`,
    );
  }
});

test("decision_args_parse_all_four_outcomes", () => {
  assert.deepEqual(parseDecisionArgs(["a1=allow", "a2=deny", "a3=allow-run", "a4=deny-run"]), [
    { approvalId: "a1", outcome: "allow_once" },
    { approvalId: "a2", outcome: "reject_once" },
    { approvalId: "a3", outcome: "allow_for_run" },
    { approvalId: "a4", outcome: "reject_for_run" },
  ]);
  assert.deepEqual(parseDecisionArgs([]), []);
  // Approval id containing "=" keeps everything after the first "=" as the outcome.
  assert.deepEqual(parseDecisionArgs(["id=allow"]), [{ approvalId: "id", outcome: "allow_once" }]);
});
