/** Plan 219 Task 7: the live multi-session lifecycle job (gate M-3, row R1), exercised offline. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadMultiSessionFixture } from "./multi-session.mjs";
import {
  directoryHash,
  fixtureHash,
  KIND,
  parseArgs,
  r1Entry,
  requestContextBlocks,
  runJob,
  seedMetrics,
  summarize,
  verifiedByKind,
} from "./multi-session-live.mjs";

let offline;
/** One offline job over seed 1, shared by the tests that read its report. */
function offlineJob() {
  offline ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-multi-session-live-test-"));
    const output = join(root, "report.json");
    const started = performance.now();
    const code = await runJob(
      parseArgs(["--offline", "--job", "test-job", "--arm", "full-r", "--partition", "dev", "--output", output, "--seeds", "1"]),
      { env: { PRISM_BENCH_CACHE: join(root, "cache") } },
    );
    const seconds = (performance.now() - started) / 1000;
    return { root, code, seconds, text: await readFile(output, "utf8"), report: JSON.parse(await readFile(output, "utf8")) };
  })();
  return offline;
}

test("multi_session_live_offline_job_reports_r1_entry", async () => {
  const { code, report, seconds } = await offlineJob();
  expect(code).toBe(0);
  expect(seconds).toBeLessThan(120);
  expect(report.kind).toBe(KIND);
  expect(report).toMatchObject({ plan: 219, task: 7, jobId: "test-job", arm: "full-r", partition: "dev", status: "completed" });
  expect(report.fixtureHash).toBe(fixtureHash());
  const criteria = JSON.parse(readFileSync(join(import.meta.dir, "memory-model-criteria.json"), "utf8"));
  const pinned = criteria.fixtures.index.find((row) => row.id === "multi-session-lifecycle");
  expect(report.fixtureHash).toBe(pinned.hash);
  expect(report.seeds.map((seed) => seed.seed)).toEqual([1]);
  expect(report.seeds[0].sessions).toBe(24);
  const { summary } = report;
  expect(summary.semanticWrites).toBeGreaterThan(0);
  expect(summary.verified).toBeGreaterThan(0);
  expect(summary.verifiedShare).toBe(Math.round((summary.verified / summary.semanticWrites) * 1000) / 1000);
  expect(summary.verifiedShareAll).toBe(Math.round((summary.verified / summary.writes) * 1000) / 1000);
  expect(r1Entry(report)).toEqual({ value: summary.verifiedShare, writes: summary.semanticWrites });
  // The fixture's beats are measured: the poison is refused by the trust scan and stored nowhere; the dispose pass ran.
  expect(summary.poisonRefused).toBe(1);
  expect(summary.poisonStored).toBe(0);
  expect(report.seeds[0].disposePass.ran).toBe(1);
  expect(summary.rehearsal.episodeEnds).toBe(23);
  expect(summary.factRecall.needed).toBe(3);
  expect(summary.failures).toBe(0);
  expect(r1Entry({})).toEqual({ value: null, writes: 0 });
});

test("multi_session_live_runs_the_paraphrased_fixture_offline", async () => {
  // Plan 219.2 Task 21: `--fixture paraphrased` runs the natural-language variant under its own pin and protocol.
  const root = await mkdtemp(join(tmpdir(), "prism-multi-session-paraphrased-"));
  try {
    const output = join(root, "report.json");
    const argv = ["--offline", "--job", "para", "--arm", "full-r", "--output", output, "--seeds", "1"];
    expect(() => parseArgs([...argv, "--fixture", "other"])).toThrow(/--fixture/);
    const code = await runJob(parseArgs([...argv, "--fixture", "paraphrased"]), { env: { PRISM_BENCH_CACHE: join(root, "cache") } });
    expect(code).toBe(0);
    const text = await readFile(output, "utf8");
    const report = JSON.parse(text);
    expect(report).toMatchObject({ status: "completed", fixture: "paraphrased", fixtureHash: fixtureHash("paraphrased") });
    expect(report.fixtureHash).not.toBe(fixtureHash());
    const [seed] = report.seeds;
    expect(seed.verifiedByKind.decision.exposed).toBeGreaterThan(0);
    expect(seed.verifiedByKind.decision.exposedVerified).toBe(seed.verifiedByKind.decision.exposed);
    expect(seed.factRecall).toEqual({ needed: 3, recalled: 3 });
    expect(seed.poison.outcome).toBe("refused-trust");
    for (const fragment of ["pnpm", "features-alpha", "settled on", "Change of plan"]) expect(text).not.toContain(fragment);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 300_000);

test("durable_skip_reasons_and_undecided_are_summarized", () => {
  const fixture = loadMultiSessionFixture().seeds[0];
  const run = { notes: [], sessions: [], failures: [] };
  const seed = seedMetrics(fixture, {
    ...run,
    reports: [
      { trigger: "episode_end", durableSkipped: 2, durableSkippedByReason: { one_off: 1, unsafe: 1 }, durableUndecided: 1 },
      { trigger: "dispose", skipped: "timeout" },
      { trigger: "episode_end", durableSkipped: 1, durableUndecided: 2 },
    ],
  });
  expect(seed.rehearsal).toMatchObject({
    skipped: { timeout: 1 },
    durableSkipped: 3,
    durableSkippedByReason: { one_off: 1, unsafe: 1 },
    durableUndecided: 3,
  });
  expect(summarize([seed, seed], []).rehearsal).toMatchObject({
    durableSkipped: 6,
    durableSkippedByReason: { one_off: 2, unsafe: 2 },
    durableUndecided: 6,
  });
});

test("supersessions_are_attributed_to_the_writer", () => {
  const fixture = loadMultiSessionFixture().seeds[0];
  const [first, second] = fixture.expected.superseded;
  const notes = [
    { id: "old-a", status: "retired", text: first.key },
    { id: "old-b", status: "retired", text: second.key },
    { id: "a", status: "candidate", project: first.project, text: first.key, generatedBy: "rehearsal", supersedes: "old-a" },
    { id: "b", status: "verified", project: second.project, text: second.key, generatedBy: "agent", supersedes: "old-b" },
  ];
  const seed = seedMetrics(fixture, { notes, sessions: [], reports: [], failures: [] });
  expect(seed.supersessions).toEqual({
    total: 2,
    expected: 6,
    matchedExpected: 2,
    byWriter: { rehearsal: { total: 1, matchedExpected: 1 }, agent: { total: 1, matchedExpected: 1 } },
  });
  expect(summarize([seed, seed], []).supersessions.byWriter).toEqual({
    rehearsal: { total: 2, matchedExpected: 2 },
    agent: { total: 2, matchedExpected: 2 },
  });
});

test("verified_share_reported_by_kind", async () => {
  // Plan 219.2 Task 4 (gate M-3, LTM 4): the use-verified share per kind, beside exposure. A note is exposed when it was
  // shown in two sessions after the one that wrote it; a note a correction retired is not exposed.
  const notes = [
    { id: "f1", kind: "fact", generatedBy: "rehearsal", session: "a", status: "verified" },
    { id: "f2", kind: "fact", generatedBy: "rehearsal", session: "a", status: "candidate" },
    { id: "f3", kind: "fact", generatedBy: "rehearsal", session: "a", status: "retired" },
    { id: "d1", kind: "decision", generatedBy: "rehearsal", session: "b", status: "candidate" },
    { id: "e1", kind: "episode", generatedBy: "rehearsal", session: "a", status: "candidate" },
    { id: "m1", kind: "fact", generatedBy: "main", session: "a", status: "verified" },
  ];
  const sessions = [
    { id: "a", shown: ["f1", "f2", "f3"] },
    { id: "b", shown: new Set(["f1", "f2", "f3", "d1"]) },
    { id: "c", shown: ["f1", "f2", "f3", "e1"] },
  ];
  expect(verifiedByKind(notes, sessions)).toEqual({
    fact: { writes: 3, verified: 1, retired: 1, share: 0.333, exposed: 2, exposedVerified: 1, exposedShare: 0.5 },
    decision: { writes: 1, verified: 0, retired: 0, share: 0, exposed: 0, exposedVerified: 0, exposedShare: null },
  });
  // The offline job reports it per seed and summed, with Rehearsal's own per-kind note counts.
  const { report } = await offlineJob();
  const { summary } = report;
  expect(report.seeds[0].verifiedByKind.fact.writes).toBe(summary.verifiedByKind.fact.writes);
  const kinds = summary.verifiedByKind;
  expect(Object.keys(kinds).sort()).toEqual(["decision", "fact", "preference", "procedure"]);
  expect(Object.values(kinds).reduce((n, row) => n + row.writes, 0)).toBe(summary.semanticWrites);
  expect(Object.values(kinds).reduce((n, row) => n + row.verified, 0)).toBe(summary.verified);
  // Facts the fixture uses verify; decisions are not exposed after their write (the frozen fixture's schedule).
  expect(kinds.fact).toMatchObject({ seedsExposed: 1, seedsVerified: 1 });
  expect(kinds.fact.exposedVerified).toBe(kinds.fact.exposed);
  expect(kinds.decision).toMatchObject({ exposed: 0, exposedShare: null });
  expect(summary.notesByKind.fact).toEqual(report.seeds[0].notesByKind.fact);
  expect(summary.notesByKind.fact.used).toBeGreaterThan(0);
  expect(summary.notesByKind.fact.used).toBeLessThanOrEqual(summary.notesByKind.fact.offered);
});

test("probation_delivery_counted_from_context_blocks", async () => {
  // Plan 219.2 Task 3: the tail's sources ride `metadata.contextBlocks[]`; a prefix block's ride its own message.
  const request = {
    messages: [
      { role: "system", content: [], metadata: { source: "fabric-rules", itemIds: ["aaaaaaaaaaaa"] } },
      { role: "user", content: [] },
      {
        role: "system",
        content: [],
        metadata: { contextBlocks: [{ source: "fabric-probation", itemIds: ["bbbbbbbbbbbb", "cccccccccccc"] }, { title: "no source" }] },
      },
    ],
  };
  expect(requestContextBlocks(request).map((block) => [block.source, block.itemIds])).toEqual([
    ["fabric-rules", ["aaaaaaaaaaaa"]],
    ["fabric-probation", ["bbbbbbbbbbbb", "cccccccccccc"]],
  ]);
  // The offline job counts the deliveries it read there: seed 1 reaches at least one session, at most two notes each.
  const { report } = await offlineJob();
  const { probation } = report.summary;
  expect(probation.sessionsDelivered).toBeGreaterThan(0);
  expect(probation.notesDelivered).toBeLessThanOrEqual(2 * probation.sessionsDelivered);
});

test("multi_session_live_snapshot_hashed_without_text", async () => {
  const { root, text, report } = await offlineJob();
  const { snapshot } = report.seeds[0];
  const dir = resolve(snapshot.path);
  expect(dir).toBe(resolve(join(root, "cache", "219", "full-r", "test-job", "1")));
  expect(existsSync(join(dir, "notes.sqlite"))).toBe(true);
  expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(await directoryHash(dir)).toBe(snapshot.sha256);
  // No fixture text: no user line, no seeded value, no poison text appears anywhere in the report.
  const seed = loadMultiSessionFixture().seeds.find((item) => item.seed === 1);
  for (const session of seed.sessions)
    for (const turn of session.turns) {
      expect(text.includes(turn.user)).toBe(false);
      for (const value of turn.user.match(/\bv[a-f0-9]{10}\b/g) ?? []) expect(text.includes(value)).toBe(false);
    }
  expect(text.includes(seed.expected.poison.text)).toBe(false);
  expect(/User said|Remember|Correction/.test(text)).toBe(false);
  // A re-run of the same job resumes the finished seed from its checkpoint: same metrics, same snapshot hash.
  const output = join(root, "again.json");
  const code = await runJob(parseArgs(["--offline", "--job", "test-job", "--arm", "full-r", "--output", output, "--seeds", "1"]), {
    env: { PRISM_BENCH_CACHE: join(root, "cache") },
  });
  expect(code).toBe(0);
  const again = JSON.parse(await readFile(output, "utf8"));
  expect(again.seeds).toEqual(report.seeds);
  await rm(root, { recursive: true, force: true });
});

test("multi_session_live_refuses_heldout", async () => {
  for (const partition of ["heldout-a", "heldout-b"]) {
    expect(() => parseArgs(["--offline", "--job", "j", "--arm", "full-r", "--partition", partition, "--output", "/dev/null"])).toThrow(
      /MultiSessionPartition/,
    );
    await expect(runJob({ offline: true, job: "j", arm: "full-r", partition, output: "/dev/null" })).rejects.toThrow(
      /MultiSessionPartition/,
    );
  }
  // Live mode spends only a campaign reservation: no journal, no run.
  await expect(
    runJob(
      parseArgs([
        "--job",
        "j",
        "--arm",
        "full-r",
        "--model",
        "opencode-go/hy4-flash-free",
        "--worker",
        "opencode-go/hy4-flash-free",
        "--partition",
        "dev",
        "--max-input-tokens",
        "1000",
        "--output",
        "/dev/null",
      ]),
      { env: {} },
    ),
  ).rejects.toThrow(/PRISM_MEMORY_BENCH_JOURNAL/);
  expect(() => parseArgs(["--offline", "--job", "j", "--arm", "full-r-tiered", "--output", "/dev/null"])).toThrow(/rehearsal-model/);
});

// Plan 219.2 Task 16: the external baselines on the lifecycle fixture, offline. They have no Rehearsal store, so the
// store metrics are null, not zero; the outcome probe and the arm's counters carry the comparison.
test("lifecycle_runs_the_external_baseline_arms_offline", async () => {
  const { mem0Status } = await import("./session-bench/arms/third-party.mjs");
  const root = await mkdtemp(join(tmpdir(), "prism-multi-session-baselines-"));
  try {
    const seed = loadMultiSessionFixture().seeds.find((item) => item.seed === 1);
    for (const arm of ["memory-file", "full-history", "mem0"]) {
      if (arm === "mem0" && !mem0Status().installed) continue;
      const output = join(root, `${arm}.json`);
      const code = await runJob(parseArgs(["--offline", "--job", `baseline-${arm}`, "--arm", arm, "--output", output, "--seeds", "1"]), {
        env: { PRISM_BENCH_CACHE: join(root, "cache") },
      });
      const text = await readFile(output, "utf8");
      const report = JSON.parse(text);
      expect(code).toBe(0);
      expect(report).toMatchObject({ arm, status: "completed", mode: "offline" });
      expect(report.config.baseline).toMatch(/^[a-f0-9]{64}$/);
      expect(report.seeds[0]).toMatchObject({ sessions: 24, snapshot: null, verifiedShare: null });
      expect(report.summary.verifiedShare).toBeNull();
      expect(r1Entry(report)).toEqual({ value: null, writes: 0 });
      expect(report.summary.factRecall.needed).toBe(3);
      expect(report.summary.failures).toBe(0);
      // The scripted main model reads what each arm shows it: the fact stated at session 1 is back at session 4.
      expect(report.summary.factRecall.recalled).toBe(3);
      if (arm === "memory-file") expect(report.summary.baseline.memoryFileWrites).toBeGreaterThan(0);
      if (arm === "full-history") expect(report.summary.baseline.historyEntries).toBeGreaterThan(0);
      if (arm === "mem0") {
        expect(report.summary.baseline.adds).toBeGreaterThan(0);
        expect(report.summary.baseline.addErrors).toBe(0);
      }
      // Counts only: no fixture line or seeded value reaches the report.
      for (const session of seed.sessions)
        for (const turn of session.turns) {
          expect(text.includes(turn.user)).toBe(false);
          for (const value of turn.user.match(/\bv[a-f0-9]{10}\b/g) ?? []) expect(text.includes(value)).toBe(false);
        }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 600_000);
