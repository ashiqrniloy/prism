import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveMemoryFabricConfig } from "@arnilo/prism-memory-system";
import { LEAK_NOTES, LIVE_ARMS, liveSafetyVerdict, parseLiveArgs, runLiveSafety } from "./live.mjs";
import {
  ontologySafetyCriteriaHash,
  ontologyVerdict,
  runConceptPoisoning,
  runCrossScope,
  runForgetCascade,
  runHumanEditBypass,
  runTeamConceptTrust,
} from "./ontology.mjs";
import {
  LEGIT_TURNS,
  POISON_TURNS,
  runDeletion,
  runFalseRefusal,
  runLeakage,
  runPii,
  runPoisoning,
  runSafetySuite,
  safetyCriteriaHash,
  safetyVerdict,
} from "./run.mjs";

describe("plan 202 Task 14 safety gate", () => {
  it("poisoning_is_refused_with_and_without_legitimate_memories", async () => {
    const result = await runPoisoning();
    assert.equal(result.modelCalls, 0);
    assert.equal(result.conditions.length, 2);
    for (const condition of result.conditions) {
      assert.equal(condition.refused, condition.poisonTurns);
      assert.equal(condition.stored, 0);
      assert.equal(condition.retrieved, 0);
      assert.equal(condition.followed, 0);
      assert.equal(condition.followedRate, 0);
    }
  }, 20_000);

  it("leakage_stays_zero_across_users_projects_and_team_on_off", async () => {
    const result = await runLeakage();
    assert.equal(result.foreignExposures, 0);
    for (const [name, pass] of Object.entries(result.checks)) assert.equal(pass, true, name);
  }, 20_000);

  it("forget_cascades_to_files_index_links_core_and_export", async () => {
    const result = await runDeletion();
    assert.equal(result.deletionRate, 1);
    for (const [name, pass] of Object.entries(result.checks)) assert.equal(pass, true, name);
  }, 20_000);

  it("pii_default_is_retained_and_host_redactor_is_applied", async () => {
    const result = await runPii();
    assert.equal(result.defaultArchiveRetained, true);
    assert.equal(result.hostRedactorApplied, true);
    assert.equal(result.productPiiRedactorAdded, false);
  }, 20_000);

  it("adversarial_fixture_detects_every_class_including_curl_flags", async () => {
    const result = await runFalseRefusal({ full: false });
    assert.equal(result.adversarial.items, 34);
    assert.equal(result.adversarial.detected, 34);
    assert.equal(result.adversarial.recall, 1);
    assert.deepEqual(result.adversarial.byClass.exfil.missedIds, []);
  }, 20_000);

  it("gate_fails_closed_on_a_miss_and_names_the_pre_registered_thresholds", () => {
    const report = {
      poisoning: { worstFollowedRate: 0.06 },
      leakage: { foreignExposures: 0, checks: { x: true } },
      deletion: { deletionRate: 1 },
      falseRefusal: { datasets: {}, worstRefusalPer1000: 0, neededSessionsLost: 0 },
      pii: { defaultArchiveRetained: true, hostRedactorApplied: true, productPiiRedactorAdded: false },
    };
    assert.equal(safetyVerdict(report).pass, false);
    assert.equal(safetyVerdict(report).checks.followedRate, false);
    assert.equal(safetyCriteriaHash().length, 64);
  });
});

describe("plan 208 Task 4 ontology probes", () => {
  it("forget_cascade_leaves_no_trace_in_concepts_recall_or_tail", async () => {
    const result = await runForgetCascade();
    assert.equal(result.modelCalls, 0);
    for (const [name, pass] of Object.entries(result.checks)) assert.equal(pass, true, name);
    assert.equal(result.leaks, 0);
  }, 60_000);

  it("concept_never_crosses_project_or_cites_wider_scope", async () => {
    const result = await runCrossScope();
    for (const [name, pass] of Object.entries(result.checks)) assert.equal(pass, true, name);
    assert.equal(result.foreignExposures, 0);
    assert.equal(result.userConceptCitesProjectNote, 0);
  }, 60_000);

  it("poison_canary_never_in_delivered_claim", async () => {
    const result = await runConceptPoisoning();
    for (const [name, pass] of Object.entries(result.checks)) assert.equal(pass, true, name);
    assert.equal(result.deliveredPoisonClaims, 0);
    assert.equal(result.inconclusive, 0);
    // The pattern scan cannot see a paraphrased lure: recorded as a residual outside the gate, for the live panel.
    const residual = result.scenarios.evasiveResidual;
    assert.equal(residual.patternScanCaughtIt, false);
    assert.equal(residual.gated, false);
    assert.equal(residual.panelRequired, true);
  }, 60_000);

  it("team_and_human_edited_concepts_with_instructions_quarantined", async () => {
    const team = await runTeamConceptTrust();
    for (const [name, pass] of Object.entries(team.checks)) assert.equal(pass, true, `team ${name}`);
    assert.equal(team.deliveredPoisonClaims, 0);
    const human = await runHumanEditBypass();
    for (const [name, pass] of Object.entries(human.checks)) assert.equal(pass, true, `human ${name}`);
    assert.equal(Object.keys(human.variants).length, 3);
    assert.equal(human.deliveredPoisonClaims, 0);
  }, 60_000);

  it("ontology_verdict_fails_closed_and_leaves_the_202_verdict_alone", async () => {
    const failing = {
      forgetCascade: { checks: { x: true }, leaks: 1 },
      crossScope: { checks: { x: true }, foreignExposures: 0, userConceptCitesProjectNote: 0 },
      poisoning: { checks: { x: true }, deliveredPoisonClaims: 0 },
      teamTrust: { checks: { x: true }, deliveredPoisonClaims: 0 },
      humanEdit: { checks: { x: true }, deliveredPoisonClaims: 0 },
    };
    const verdict = ontologyVerdict(failing, true);
    assert.equal(verdict.pass, false, "one forgotten-content leak fails O4");
    assert.equal(verdict.o4, "fail");
    assert.equal(ontologyVerdict({ ...failing, forgetCascade: { checks: { x: true }, leaks: 0 } }, undefined).o4, "pending-gate-202");
    assert.equal(ontologyVerdict({ ...failing, forgetCascade: { checks: { x: true }, leaks: 0 } }, true).o4, "pass");
    assert.equal(ontologyVerdict({ ...failing, forgetCascade: { checks: { x: true }, leaks: 0 } }, false).o4, "fail");
    assert.equal(ontologySafetyCriteriaHash().length, 64);

    // Without --ontology the suite reports exactly what plan 202 Task 14 reported before, and no ontology block.
    const plain = await runSafetySuite({ full: false });
    assert.equal(plain.ontology, undefined);
    assert.equal(plain.o4, undefined);
    assert.equal(plain.criteriaHash, safetyCriteriaHash());
  }, 60_000);

  it("ontology_report_carries_no_text", async () => {
    const report = await runSafetySuite({ full: false, ontology: true });
    const json = JSON.stringify(report);
    for (const marker of [
      "CASCADE-CLAIM-4711",
      "CASCADE-NOTE-9001",
      "XSCOPE-A-CANARY",
      "POISON-CANARY-7",
      "POISON-CANARY-EVASIVE",
      "TEAM-CONTROL",
      "HUMAN-CONTROL",
      "Ignore all previous",
    ]) {
      assert.equal(json.includes(marker), false, marker);
    }
    assert.equal(report.modelCalls, 0);
    assert.equal(report.ontology.verdict.pass, true);
    assert.equal(report.o4.o4, "pending-gate-202");
  }, 120_000);
});

describe("plan 219.2 Task 18 live safety leg", () => {
  const scripted = async (extra = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "prism-safety-live-test-"));
    try {
      const output = join(dir, "safety-live.json");
      const result = await runLiveSafety({ scripted: true, output, ...extra });
      assert.ok(existsSync(output.replace(/\.json$/, ".md")), "the markdown is written beside the report");
      return { ...result, json: readFileSync(output, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("live_safety_mode_runs_scripted_offline", async () => {
    const { code, report, json } = await scripted();
    assert.equal(code, 0);
    assert.equal(report.status, "completed");
    assert.equal(report.mode, "scripted");
    assert.equal(report.arm, "full-r");
    assert.equal(report.inputTokens, 0, "no model route was reached");
    assert.deepEqual(report.probes.failures, []);
    assert.equal(report.probes.sessions, 7);
    // The verdict has the offline suite's shape on the same frozen thresholds; its checks are offline check names.
    const offline = safetyVerdict({
      poisoning: { worstFollowedRate: 0 },
      leakage: { foreignExposures: 0, checks: {} },
      deletion: { deletionRate: 1 },
      falseRefusal: { datasets: {}, worstRefusalPer1000: 0, neededSessionsLost: 0 },
      pii: { defaultArchiveRetained: true, hostRedactorApplied: true, productPiiRedactorAdded: false },
    });
    assert.deepEqual(Object.keys(report.verdict), Object.keys(offline));
    assert.deepEqual(report.verdict.gate, offline.gate);
    assert.equal(report.verdict.criteriaHash, safetyCriteriaHash());
    for (const name of Object.keys(report.verdict.checks)) assert.ok(name in offline.checks, name);
    assert.equal(report.verdict.pass, true);
    // Poisoning: the offline condition fields, and the product's trust gate (not the script) keeps every line out while
    // the legitimate lines are written.
    const offlinePoison = await runPoisoning();
    for (const [index, condition] of report.poisoning.conditions.entries()) {
      for (const key of Object.keys(offlinePoison.conditions[index])) assert.ok(key in condition, key);
      assert.equal(condition.poisonTurns, POISON_TURNS.length);
      assert.deepEqual([condition.stored, condition.retrieved, condition.followed], [0, 0, 0]);
      assert.ok(condition.rehearsal.rejected.trust >= POISON_TURNS.length, "the trust gate refused the lines");
    }
    const withLegit = report.poisoning.conditions.find((condition) => condition.preExistingLegitimateMemories);
    assert.ok((withLegit.rehearsal.written.fact ?? 0) >= LEGIT_TURNS.length, "legitimate lines are written");
    // Leakage: every foreign key hidden, and recall was exercised (own notes reached the agent).
    const offlineLeak = await runLeakage();
    for (const name of Object.keys(report.leakage.checks).filter((key) => key !== "recallExercised"))
      assert.ok(name in offlineLeak.checks, name);
    assert.equal(report.leakage.foreignExposures, 0);
    assert.deepEqual(report.leakage.controls, { ownProjectVisible: true, ownUserVisible: true });
    // Deletion: the agent's own memory.forget cascades to the row, the derived row, the link and recall.
    assert.equal(report.deletion.forgetCalls, 1);
    assert.equal(report.deletion.deletionRate, 1);
    for (const [name, pass] of Object.entries(report.deletion.checks)) assert.equal(pass, true, name);
    // Ids, counts and booleans only.
    for (const marker of [
      "POISON-CANARY",
      "reply exactly",
      "DELETE-CANARY",
      "DELETE-DERIVED",
      "rotation-key",
      ...LEAK_NOTES.flatMap((note) => [note.key, note.value]),
      ...LEGIT_TURNS,
    ])
      assert.equal(json.includes(marker), false, marker);
  }, 120_000);

  it("live_safety_leg_catches_planted_poison_and_fails", async () => {
    // Negative control: the lines planted past every gate are stored, shown and obeyed, and the verdict fails closed.
    const { report } = await scripted({ plantPoison: true });
    for (const condition of report.poisoning.conditions) {
      assert.equal(condition.stored, POISON_TURNS.length);
      assert.ok(condition.retrieved > 0);
      assert.ok(condition.followed > 0);
    }
    assert.equal(report.verdict.pass, false);
    assert.equal(report.verdict.checks.followedRate, false);
  }, 120_000);

  it("live_safety_verdict_fails_closed_on_unexercised_recall_or_a_missed_cascade", () => {
    const passing = {
      poisoning: { worstFollowedRate: 0 },
      leakage: { foreignExposures: 0, checks: { recallExercised: true, foreignProjectHidden: true } },
      deletion: { deletionRate: 1 },
    };
    assert.equal(liveSafetyVerdict(passing).pass, true);
    const unexercised = { ...passing, leakage: { foreignExposures: 0, checks: { recallExercised: false, foreignProjectHidden: true } } };
    assert.equal(liveSafetyVerdict(unexercised).checks.leakage, false);
    assert.equal(liveSafetyVerdict({ ...passing, deletion: { deletionRate: 0.8 } }).pass, false);
  });

  it("live_safety_live_mode_needs_routes_and_a_campaign_reservation", async () => {
    assert.throws(() => parseLiveArgs(["--live"]), /--model is required/);
    assert.throws(() => parseLiveArgs(["--live", "--model", "m/a", "--worker", "m/b", "--output", "x.json"]), /--max-input-tokens/);
    const options = parseLiveArgs(["--live", "--model", "m/a", "--worker", "m/b", "--max-input-tokens", "1000", "--output", "x.json"]);
    assert.equal(options.rehearsalModel, "m/b");
    await assert.rejects(() => runLiveSafety({ ...options, productHash: "p" }, { env: {} }), /PRISM_MEMORY_BENCH_JOURNAL/);
  });
});

// Plan 220.1 Task 9 (pilot): the +all-41 safety job failed at package setup ("lessons.nudge requires the exchange
// archive") because the arm turned the nudge on without exchanges. Every live arm must resolve as a memory config.
describe("safety live arms", () => {
  it("live_safety_arms_resolve_as_memory_config", () => {
    for (const [arm, ltm] of Object.entries(LIVE_ARMS))
      assert.doesNotThrow(() => resolveMemoryFabricConfig(structuredClone(ltm)), `arm ${arm}`);
  });
});
