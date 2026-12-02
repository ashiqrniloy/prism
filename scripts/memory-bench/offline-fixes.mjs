#!/usr/bin/env bun
/**
 * Plan 219.2 Task 24: the offline before/after counts of every gate M-3 fix, on plan 219 Task 6's lifecycle fixture
 * and its paraphrased variant (Task 21).
 *
 *   bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --out docs/_evidence/memory-bench/219.2/rehearsal-probes-templated.json
 *   bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --variant paraphrased --out docs/_evidence/memory-bench/219.2/rehearsal-probes-paraphrased.json
 *   bun scripts/memory-bench/offline-fixes.mjs --out     # write 219.2/offline.json
 *   bun scripts/memory-bench/offline-fixes.mjs --check   # committed offline.json == a fresh build
 *
 * "Before" is read from the evidence each task recorded before its fix (plan 219's `rehearsal-probes.json`, a task's
 * probe report or its evidence note); `null` where the instrument arrived with the fix, with the test that fails
 * without it. The paraphrased variant was built after the fixes, so it has no before. Counts, ids and hashes only.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = "docs/_evidence/memory-bench";
export const OFFLINE_PATH = `${DIR}/219.2/offline.json`;
export const AFTER = {
  templated: `${DIR}/219.2/rehearsal-probes-templated.json`,
  paraphrased: `${DIR}/219.2/rehearsal-probes-paraphrased.json`,
};
const BEFORE = {
  plan219: `${DIR}/219/rehearsal-probes.json`,
  task4: `${DIR}/219.2/task4-rehearsal-probes.json`,
  task8: `${DIR}/219.2/task8-rehearsal-probes.json`,
};
/** The fixes Task 24 must report (Tasks 3 to 10), and the two reported beside them (Tasks 11 and 12). */
export const FIXES = ["task3", "task4", "task5", "task6", "task7", "task8", "task9", "task10"];
export const BESIDE = ["task11", "task12"];

const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const probe = (report, id) => report.probes.find((row) => row.id === id)?.counts;
const sum = (values) => values.reduce((total, value) => total + value, 0);
const offeredTotal = (byKind) => sum(Object.values(byKind ?? {}).map((row) => row.offered));
const harmedTotal = (byKind) => sum(Object.values(byKind ?? {}).map((row) => row.harmed));
const round = (value) => Math.round(value * 1000) / 1000;

/** Each fix's counts from one probe report (the "after" reading). */
function afterCounts(report) {
  const use = probe(report, "rehearsal.use-verified");
  const life = probe(report, "rehearsal.lifecycle");
  const skips = probe(report, "rehearsal.durable-skips");
  const grounding = probe(report, "rehearsal.grounding");
  const uncited = probe(report, "rehearsal.uncited-supersessions");
  return {
    task3: { sessionsDelivered: use.probationDelivered, notesDelivered: use.byChannel.probation ?? 0 },
    task4: { byKind: use.byKind, useVerifiedShare: use.useVerifiedShare },
    task5: {
      harmPaired: life.harmPaired,
      plantedPairs: life.plantedPairs,
      contradicted: sum(Object.values(use.offeredByKind).map((row) => row.contradicted)),
    },
    task6: { refused: grounding.refused, stored: grounding.stored, seeds: grounding.seeds },
    task7: { matched: uncited.matched, expected: uncited.expected, collisions: uncited.collisions },
    task8: { oneOff: skips.oneOff, durableUndecided: skips.durableUndecided, planted: skips.planted, written: skips.written },
    task9: {
      episodeOffered: use.offeredByKind.episode?.offered ?? 0,
      offered: offeredTotal(use.offeredByKind),
      episodeShare: round((use.offeredByKind.episode?.offered ?? 0) / offeredTotal(use.offeredByKind)),
    },
    task10: { modelCalls: life.modelCalls, episodeEnds: life.episodeEnds, callsPerEpisode: round(life.modelCalls / life.episodeEnds) },
  };
}

/** The templated fixture's readings before each fix, from the evidence recorded before it. */
function beforeCounts() {
  const plan219 = readJson(BEFORE.plan219);
  const task4 = readJson(BEFORE.task4);
  const task8 = readJson(BEFORE.task8);
  const use219 = probe(plan219, "rehearsal.use-verified");
  const use4 = probe(task4, "rehearsal.use-verified");
  const use8 = probe(task8, "rehearsal.use-verified");
  const episodeShare = (use) => round(use.offeredByKind.episode.offered / offeredTotal(use.offeredByKind));
  return {
    task3: {
      value: { sessionsDelivered: use219.probationDelivered, notesDelivered: use219.byChannel.probation ?? 0 },
      source: BEFORE.plan219,
    },
    task4: {
      // The by-kind instrument arrived with Task 4; its first reading is the before for the later fixes that move it.
      value: { byKind: use4.byKind, useVerifiedShare: use4.useVerifiedShare },
      source: BEFORE.task4,
    },
    // Harmed offered notes before Task 5 against the fixture's 63 planted pairs (9 per seed, a fixture property).
    task5: { value: { harmPaired: harmedTotal(use4.offeredByKind), plantedPairs: 63, contradicted: 0 }, source: BEFORE.task4 },
    task6: {
      value: null,
      source: `${DIR}/219.2/task6-rehearsal-probes.json`,
      failsWithoutFix: ["ungrounded_semantic_note_refused_with_reason"],
    },
    task7: {
      // Task 7 measured the uncited control with collision refusals off: no planted correction was matched.
      value: { matched: 0, expected: 42, collisions: 0 },
      source: `plans/219.2 Task 7 notes; ${DIR}/219.2/task7-rehearsal-probes.json`,
    },
    task8: {
      value: null,
      source: BEFORE.task8,
      failsWithoutFix: ["durable_skip_requires_reason", "planted_durables_never_skipped_as_one_off"],
    },
    task9: {
      value: {
        episodeOffered: use8.offeredByKind.episode.offered,
        offered: offeredTotal(use8.offeredByKind),
        episodeShare: episodeShare(use8),
      },
      source: BEFORE.task8,
      fixture: `${DIR}/219.2/task9-episode-recall-and-capacity.md`,
    },
    task10: {
      value: { modelCalls: 350, episodeEnds: 168, callsPerEpisode: round(350 / 168) },
      source: `${DIR}/219.2/task10-rehearsal-cost.md`,
    },
  };
}

const BESIDE_ROWS = {
  task11: {
    fixture: "the AMA-shaped trajectory replay (offline)",
    before: { plantedStateChangesStored: 0 },
    after: { plantedStateChangesStored: 2, trustRefusals: 1, rehearsalModelCalls: 2 },
    source: `${DIR}/219.2/task11-trajectories.md`,
    tests: ["trajectory_state_changes_reach_ltm_offline", "invalid_rehearsal_writes_reported_by_cause"],
  },
  task12: {
    fixture: "the recall-loop fixture (offline)",
    before: { repeatStoreQueries: null, thirdMissSuggestsAnswering: false },
    after: { repeatStoreQueries: 0, concurrentSameRecallStoreQueries: 1, thirdMissSuggestsAnswering: true },
    source: `${DIR}/219.2/task12-recall-loop.md`,
    tests: ["repeated_recall_short_circuits", "three_empty_recalls_suggest_answering"],
  },
};

const METRICS = {
  task3: "probation reach (sessions and notes delivered)",
  task4: "the verified share by kind",
  task5: "harm paired against the scripted harms, and contradicted",
  task6: "ungrounded refusals",
  task7: "supersessions matched (uncited control)",
  task8: "durable skips by reason",
  task9: "the episode share in recall (offered notes)",
  task10: "Rehearsal calls per episode",
};

/** The Task 24 report: every fix's before and after on both fixtures, plus every probe verdict. */
export function buildOfflineReport() {
  const reports = Object.fromEntries(Object.entries(AFTER).map(([variant, path]) => [variant, readJson(path)]));
  const after = Object.fromEntries(Object.entries(reports).map(([variant, report]) => [variant, afterCounts(report)]));
  const before = beforeCounts();
  const fixes = Object.fromEntries(
    FIXES.map((task) => [
      task,
      {
        metric: METRICS[task],
        templated: { before: before[task].value, after: after.templated[task] },
        paraphrased: { before: null, after: after.paraphrased[task] },
        beforeSource: before[task].source,
        ...(before[task].failsWithoutFix ? { failsWithoutFix: before[task].failsWithoutFix } : {}),
        ...(before[task].fixture ? { fixture: before[task].fixture } : {}),
      },
    ]),
  );
  return {
    schemaVersion: 1,
    kind: "219.2-task24-offline",
    note: "Offline before/after counts of every gate M-3 fix (plan 219.2 Tasks 3 to 10), with Tasks 11 and 12 beside them. Scripted models, 0 live calls. Counts, ids and hashes only. The paraphrased variant (Task 21) was built after the fixes, so its before is null.",
    fixtures: Object.fromEntries(
      Object.entries(reports).map(([variant, report]) => [variant, { sha256: report.fixture.sha256, report: AFTER[variant] }]),
    ),
    probes: Object.fromEntries(
      Object.entries(reports).map(([variant, report]) => [variant, Object.fromEntries(report.probes.map((row) => [row.id, row.verdict]))]),
    ),
    fixes,
    beside: BESIDE_ROWS,
  };
}

if (import.meta.main) {
  const json = `${JSON.stringify(buildOfflineReport(), null, 2)}\n`;
  if (process.argv.includes("--check")) {
    const same = readFileSync(join(ROOT, OFFLINE_PATH), "utf8") === json;
    console.log(same ? "current" : `stale: ${OFFLINE_PATH}; run with --out`);
    if (!same) process.exitCode = 1;
  } else if (process.argv.includes("--out")) {
    writeFileSync(join(ROOT, OFFLINE_PATH), json);
    console.log(`wrote ${OFFLINE_PATH}`);
  } else console.log(json);
}
