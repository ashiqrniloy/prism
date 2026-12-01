/** Plan 219 Task 7: the live multi-session lifecycle job (gate M-3, row R1), exercised offline. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadMultiSessionFixture } from "./multi-session.mjs";
import { directoryHash, fixtureHash, KIND, parseArgs, r1Entry, runJob } from "./multi-session-live.mjs";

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
