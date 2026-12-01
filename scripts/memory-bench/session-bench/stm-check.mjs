/**
 * Plan 218.4 Task 5: the live STM-only check after working memory left the product (paid, on the owner's word).
 *
 *   bun scripts/memory-bench/session-bench/stm-check.mjs --rule            # the rule, its hash and live pins (no call)
 *   bun scripts/memory-bench/session-bench/stm-check.mjs --write-gate      # the rule into its gate record, unapproved
 *   bun scripts/memory-bench/session-bench/stm-check.mjs --live            # runs (resumes) the approved check
 *   bun scripts/memory-bench/session-bench/stm-check.mjs --live --status | --report | --pause | --resume
 *
 * STM-only on the three sessions rules aff9613b and a1c6df8d validated on (sb-rt-11, sb-sc-18, sb-id-14), with the
 * screen's (a1c6df8d) model, worker, sampling, window, limits and fault rules. The arm is the live one (no `wm` key);
 * the removal changed STM-only's code path in its render bytes only. The rule is fixed and hashed in its own gate record
 * before any paid call; evidence holds counts and hashes only, captured bodies stay in the run root.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stableHash } from "../journal.mjs";
import { liveConfigHashes, main, runLive } from "./live.mjs";
import { assertDevOnly, SESSION_BENCH_SCREEN_RULE as SCREEN } from "./screen.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");
export const STM_CHECK_GATE = join(REPO, "docs/_evidence/memory-bench/218.4/gates/owner-gate-stm-check.json");
export const STM_CHECK_SESSIONS = Object.freeze(["sb-rt-11", "sb-sc-18", "sb-id-14"]);

/** The pre-registered check. Changing any field changes its hash, which the gate pins. */
export const SESSION_BENCH_STM_CHECK_RULE = Object.freeze({
  suite: "session-bench",
  plan: "218.4 Task 5",
  gateSection: "sessionBenchStmCheck",
  livePinKey: "stmCheckLive",
  evidence: "docs/_evidence/memory-bench/218.4/session-bench-stm-check.json",
  benchmark: { ...SCREEN.benchmark },
  partition: "dev",
  sessions: assertDevOnly([...STM_CHECK_SESSIONS]),
  selection: "the three dev sessions rules aff9613b and a1c6df8d validated on (one per family); heldout-a and heldout-b stay unread",
  arms: ["STM-only"],
  armsNote:
    "the live STM-only arm after plan 218.4: @arnilo/prism-memory-system { enabled, stm: { model: worker } }, no wm key (the 218.3 arm listed wm with no scope set, so WM never ran)",
  model: SCREEN.model,
  worker: SCREEN.worker,
  workerChoice: "rule a1c6df8d's worker and effort, unchanged",
  workerFaults: SCREEN.workerFaults,
  sampling: { ...SCREEN.sampling },
  samplingNote: SCREEN.samplingNote,
  workerSamplingNote: SCREEN.workerSamplingNote,
  toolCallsPerTurnNote: SCREEN.toolCallsPerTurnNote,
  window: SCREEN.window,
  maxOutputTokens: SCREEN.maxOutputTokens,
  limits: { ...SCREEN.limits },
  faults: SCREEN.faults,
  smoke: false,
  smokeNote: "no smoke stage: one arm on three sessions every earlier rule ran; the token ceiling holds before every job",
  concurrency: 3,
  ceilingInputTokens: 30_000_000,
  ceilingBasis:
    "input tokens (cached included) across every usage log under the run's wire directory; rule a1c6df8d's STM-only used about 2.75M input per session (main 2.25M, workers 0.51M), so three sessions project to about 9M",
  order: [
    "pre-run: the offline guardrails pass (guardrails.mjs); the gate's sessionBenchStmCheck approves this hash",
    "STM-only on the three sessions",
  ],
  reference: {
    validation: { rule: "a1c6df8d", tasksPassed: 23, tasks: 34 },
    screenSameSessions: { rule: "a1c6df8d", tasksPassed: 31, tasks: 34 },
    screenRate: { rule: "a1c6df8d", tasksPassed: 333, tasks: 384 },
    otherValidations: [
      { rule: "aff9613b", tasksPassed: 26, tasks: 34, note: "worker gpt-oss:20b, after the output-cap fixes" },
      { rule: "aff9613b", tasksPassed: 19, tasks: 34, note: "worker gpt-oss:20b, before the output-cap fixes" },
    ],
  },
  decision: {
    holdsAtLeast: 23,
    text: "counts only, against rule a1c6df8d's validation (23/34) and the screen's STM-only rate (333/384 = 0.87; 31/34 on these three sessions): the check holds if STM-only passes at least 23 of the 34 tasks (rule a1c6df8d's own lowest reading on these sessions, its 3-session validation); fewer is a drop outside the 3-session noise and stops plan 218.4 for the owner. A worker fault is never a row (workerFaults)",
  },
  reports:
    "tasks passed, dependency checks by class, control checks, re-derivations, worker faults, STM fallback records, window overflows and whole-run tokens (agent and workers apart), as counts",
});
export const stmCheckRuleHash = (rule = SESSION_BENCH_STM_CHECK_RULE) => stableHash(rule);

/** The check's verdict from its report: counts only. */
export function stmCheckVerdict(report, rule = SESSION_BENCH_STM_CHECK_RULE) {
  const overall = report.scores?.["STM-only"]?.overall;
  if (!overall || !report.complete) return { status: "incomplete", rows: report.rows ?? 0 };
  const holds = overall.tasksPassed >= rule.decision.holdsAtLeast;
  return {
    status: holds ? "holds" : "owner",
    tasksPassed: overall.tasksPassed,
    tasks: overall.tasks,
    against: rule.reference,
    rule: rule.decision.text,
  };
}

/** `--write-gate`: the rule, its hash and the live pins in a new gate record, unapproved. */
export function writeStmCheckGate(path = STM_CHECK_GATE, rule = SESSION_BENCH_STM_CHECK_RULE) {
  const gate = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { schemaVersion: 1, kind: "session-bench-stm-check-gate", plan: "218.4" };
  gate.sessionBench = {
    ...gate.sessionBench,
    [rule.livePinKey]: { pinnedBy: "plan 218.4 Task 5 (2026-11-29), before any paid call", ...liveConfigHashes(rule) },
  };
  gate[rule.gateSection] = {
    benchmark: { ...rule.benchmark },
    ruleHash: stmCheckRuleHash(rule),
    rule,
    approved: false,
    approvedBy: "",
    approvedAt: "",
    text: "",
    pending: "the owner's word on this hash (plan 218.4 Task 5): the paid STM-only check on three sessions",
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(gate, null, 2)}\n`);
  return gate[rule.gateSection];
}

const withVerdict = (report, rule) => ({ ...report, verdict: stmCheckVerdict(report, rule) });

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const rule = SESSION_BENCH_STM_CHECK_RULE;
  if (argv.includes("--rule")) console.log(JSON.stringify({ ruleHash: stmCheckRuleHash(), rule, live: liveConfigHashes(rule) }, null, 2));
  else if (argv.includes("--write-gate")) console.log(JSON.stringify(writeStmCheckGate(), null, 2));
  else if (argv.includes("--live") && !["--status", "--report", "--pause", "--resume"].some((flag) => argv.includes(flag))) {
    const report = await runLive({ rule, extendReport: withVerdict, gatePath: STM_CHECK_GATE });
    console.log(JSON.stringify({ rows: report.rows, complete: report.complete, verdict: report.verdict }, null, 2));
  } else if (argv.includes("--live")) await main(argv, { rule, extendReport: withVerdict });
  else {
    console.error("stm-check.mjs: --rule | --write-gate | --live [--status | --report | --pause | --resume]");
    process.exit(2);
  }
}
