import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadMultiSessionFixture } from "./multi-session.mjs";
import { BESIDE, buildOfflineReport, FIXES, OFFLINE_PATH, ROOT } from "./offline-fixes.mjs";

test("offline_report_covers_every_fix", () => {
  const report = buildOfflineReport();
  // The committed report is a fresh build from the committed probe reports.
  expect(JSON.parse(readFileSync(join(ROOT, OFFLINE_PATH), "utf8"))).toEqual(JSON.parse(JSON.stringify(report)));
  expect(Object.keys(report.fixes)).toEqual(FIXES);
  for (const [task, row] of Object.entries(report.fixes)) {
    expect(typeof row.metric).toBe("string");
    expect(row.templated.after).not.toBeNull();
    expect(row.paraphrased.after).not.toBeNull();
    // A missing before names the test that fails without the fix.
    if (row.templated.before === null) expect(row.failsWithoutFix?.length, task).toBeGreaterThan(0);
  }
  expect(Object.keys(report.beside)).toEqual(BESIDE);
  // Every Rehearsal probe works on both fixtures.
  for (const variant of ["templated", "paraphrased"]) {
    const verdicts = Object.values(report.probes[variant]);
    expect(verdicts.length).toBe(15);
    expect(verdicts.every((verdict) => verdict === "works")).toBe(true);
  }
  // The fixes move what they claim on the fixture.
  const { task3, task4, task5, task6, task7, task10 } = report.fixes;
  expect(task3.templated.before.sessionsDelivered).toBe(0);
  expect(task3.templated.after.sessionsDelivered).toBeGreaterThan(0);
  expect(task4.paraphrased.after.byKind.decision.exposedVerified).toBe(task4.paraphrased.after.byKind.decision.exposed);
  expect(task4.paraphrased.after.byKind.decision.exposed).toBeGreaterThan(0);
  expect(task5.templated.after.harmPaired).toBe(task5.templated.after.plantedPairs);
  expect(task6.templated.after).toEqual({ refused: 7, stored: 0, seeds: 7 });
  expect(task7.templated.after.matched).toBe(task7.templated.after.expected);
  expect(task10.templated.after.callsPerEpisode).toBeLessThanOrEqual(3);
  // Counts, ids and hashes only: no fixture sentence leaves the report.
  const text = JSON.stringify(report);
  for (const variant of ["templated", "paraphrased"])
    for (const seed of loadMultiSessionFixture(undefined, { variant }).seeds)
      for (const session of seed.sessions) for (const turn of session.turns) expect(text.includes(turn.user)).toBe(false);
});
