import type { Decision } from "@arnilo/prism";
import { UsageError } from "./exit.js";

/** CLI outcome names accepted by `--decision <approvalId>=<outcome>`. */
export type DecisionOutcomeFlag = "allow" | "deny" | "allow-run" | "deny-run";

const OUTCOMES: Readonly<Record<DecisionOutcomeFlag, Decision["outcome"]>> = {
  allow: "allow_once",
  deny: "reject_once",
  "allow-run": "allow_for_run",
  "deny-run": "reject_for_run",
};

/**
 * Parse repeated `--decision <approvalId>=allow|deny|allow-run|deny-run` values into kernel `Decision`
 * objects. Refuses an empty/blank approval id, a missing `=`, or an unknown outcome with `UsageError`.
 */
export function parseDecisionArgs(values: readonly string[]): Decision[] {
  const decisions: Decision[] = [];
  for (const value of values) {
    const eq = value.indexOf("=");
    if (eq <= 0) {
      throw new UsageError("bad --decision: expected <approvalId>=allow|deny|allow-run|deny-run");
    }
    const approvalId = value.slice(0, eq);
    if (approvalId.trim().length === 0) {
      throw new UsageError("bad --decision: expected <approvalId>=allow|deny|allow-run|deny-run");
    }
    const rawOutcome = value.slice(eq + 1);
    if (!Object.hasOwn(OUTCOMES, rawOutcome)) {
      throw new UsageError(`unknown --decision outcome "${rawOutcome}": expected allow, deny, allow-run, or deny-run`);
    }
    decisions.push({ approvalId, outcome: OUTCOMES[rawOutcome as DecisionOutcomeFlag] });
  }
  return decisions;
}
