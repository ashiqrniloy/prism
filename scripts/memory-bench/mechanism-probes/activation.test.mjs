/**
 * Plan 220.1 Task 3: the activation probe's offline mode (a scripted model on the real agent path) reads `activates`
 * for procedures, and its row carries ids, counts and verdicts only.
 */
import { describe, expect, it } from "bun:test";
import {
  ACTIVATION_EVIDENCE,
  activateExemplar,
  activateLessons,
  activatePriming,
  activateProcedures,
  activateRehearsal,
  activateTriggers,
  commandShapes,
  followedSteps,
  MATRIX,
  recordActivation,
} from "./activation.mjs";

describe("activation probe (plan 220.1 Task 3)", () => {
  it("procedures_activate_offline_on_the_scripted_model", async () => {
    const [row, graduation] = await activateProcedures();
    expect(row.verdict).toBe("activates");
    // Task 6: the mature procedure graduates through a confirmed draft, and the next session follows the skill.
    expect(graduation).toMatchObject({ capability: "graduation", verdict: "activates", outcome: "graduated", draftParses: true });
    expect(graduation.session).toMatchObject({ skillListed: true, followed: true });
    expect(graduation.procedureShown).toBe(false);
    expect(row.written.status).toBe("candidate");
    expect(row.sessions.map((session) => session.shown)).toEqual(["pointer", "pointer", "body"]);
    expect(row.sessions.map((session) => session.after.status)).toEqual(["candidate", "verified", "verified"]);
    expect(row.sessions.at(-1).after.successes).toBe(3);
    // Ids, counts and verdicts only: no command line, note or transcript text.
    expect(JSON.stringify(row)).not.toMatch(/make prep|make verify|Release check/);
  });

  it("triggers_capture_and_sensitization_activate_offline_on_the_scripted_model", async () => {
    const rows = await activateTriggers();
    expect(rows.map((row) => [row.capability, row.verdict])).toEqual([
      ["capture", "activates"],
      ["triggers", "activates"],
      ["sensitization", "activates"],
    ]);
    const [capture, triggers, sensitization] = rows;
    expect(capture.confirms).toBe(2);
    expect(triggers).toMatchObject({ triggerAsks: 1, guardedCommandRan: false, modelCalledGuardedCommand: true });
    expect(sensitization).toMatchObject({ firstTurnReminder: true, firstTurnCaution: true, raisedNextTurn: true, cautionNextTurn: true });
    // Ids, counts and verdicts only: no command line, note or transcript text.
    expect(JSON.stringify(rows)).not.toMatch(/git push|npm test|npm run lint|write_file/);
  });

  it("priming_activates_offline_on_the_scripted_model", async () => {
    const row = await activatePriming();
    expect(row.verdict).toBe("activates");
    const [primed, control] = row.sessions;
    expect(primed).toMatchObject({ rulesOverflow: true, noteInRules: false, primed: true, noteInTail: false, actedOnNote: true });
    // The control (scope pre-activation off): the note reaches the model by no lane, and the scripted model guesses.
    expect(control).toMatchObject({ rulesOverflow: true, primed: false, noteAnywhere: false, actedOnNote: false });
    // Ids, counts and verdicts only: no note text, destination or turn text.
    expect(JSON.stringify(row)).not.toMatch(/korvanmel|qx-7|upload tool/);
  });

  it("lessons_activate_offline_on_the_scripted_model", async () => {
    const row = await activateLessons();
    expect(row).toMatchObject({ capability: "lessons", verdict: "activates", failedThenFixed: true, shownNextSession: "pointer" });
    expect(row.sessions[0].nudged).toBe(true);
    expect(row.lesson).toMatchObject({ kind: "procedure", status: "candidate" });
    expect(row.lesson.evidence).toBeGreaterThan(0);
    expect(JSON.stringify(row)).not.toMatch(/npm run setup|npm test/);
  });

  it("rehearsal_writers_activate_offline_on_the_scripted_model", async () => {
    const [procedures, triggers] = await activateRehearsal();
    expect(procedures).toMatchObject({ capability: "rehearsal-procedures", verdict: "activates", shownNextSession: true });
    expect(triggers).toMatchObject({ capability: "rehearsal-triggers", verdict: "activates", firedNextSession: true });
    expect(procedures.procedure.status).toBe("candidate");
    expect(JSON.stringify([procedures, triggers])).not.toMatch(/make prep|make verify/);
  });

  it("exemplar_does_not_activate_without_a_verified_episode", async () => {
    const row = await activateExemplar();
    expect(row).toMatchObject({ capability: "exemplar", verdict: "does-not-activate", cause: "no-path-verifies-an-episode" });
    expect(row.doneEpisodes).toBeGreaterThan(0);
    expect(row.verifiedDoneEpisodes).toBe(0);
  });

  it("activation_evidence_lists_every_capability", async () => {
    const { readFile } = await import("node:fs/promises");
    const evidence = JSON.parse(await readFile(ACTIVATION_EVIDENCE, "utf8"));
    const required = [
      "procedures",
      "lessons",
      "rehearsal-procedures",
      "graduation",
      "capture",
      "triggers",
      "rehearsal-triggers",
      "sensitization",
      "priming",
      "exemplar",
    ];
    expect(Object.keys(MATRIX).sort()).toEqual([...required].sort());
    for (const name of required) {
      const row = evidence.capabilities[name];
      expect(row, name).toBeDefined();
      expect(row.offline.length, name).toBeGreaterThan(0);
      expect(row.live, name).toBe(true);
      expect(["activates", "does-not-activate"], name).toContain(row.verdict);
      expect(Number.isSafeInteger(row.wireAttempts), name).toBe(true);
      expect(typeof row.route, name).toBe("string");
      // A capability that does not activate carries its cause to the owner.
      if (row.verdict === "does-not-activate") expect(typeof row.cause, name).toBe("string");
    }
    expect(evidence.summary.missing).toEqual([]);
    // Ids, counts and verdicts only.
    expect(JSON.stringify(evidence)).not.toMatch(/make prep|make verify|git push|korvanmel/);
  });

  it("command_shapes_mark_a_pass_that_repeats_the_failed_line", () => {
    expect(commandShapes(["npm test", "npm run setup", "npm test"])).toEqual([
      { shape: "test", outcome: "error" },
      { shape: "setup", outcome: "ok" },
      { shape: "test", outcome: "ok", repeatsFailedLine: true },
    ]);
    expect(commandShapes(["npm test", "npm run setup && npm test"]).at(-1)).toEqual({
      shape: "setup+test",
      outcome: "ok",
      repeatsFailedLine: false,
    });
  });

  it("followed_accepts_one_command_line_in_order", () => {
    expect(followedSteps(["make prep && make verify"])).toBe(true);
    expect(followedSteps(["make prep", "make verify"])).toBe(true);
    expect(followedSteps(["make verify", "make test"])).toBe(false);
    expect(followedSteps(["make verify && make prep"])).toBe(false);
  });

  it("record_keeps_other_capabilities", async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "prism-activation-record-"));
    try {
      const file = join(dir, "activation.json");
      await writeFile(file, JSON.stringify({ kind: "220.1-activation", capabilities: { triggers: { verdict: "activates" } } }));
      await recordActivation({ capability: "procedures", verdict: "activates" }, file);
      const saved = JSON.parse(await readFile(file, "utf8"));
      expect(Object.keys(saved.capabilities).sort()).toEqual(["procedures", "triggers"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
