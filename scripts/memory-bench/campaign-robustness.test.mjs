import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryProductHash } from "./acceptance.mjs";
import { amaArmConfig, amaProtocol } from "./ama-bench/run.mjs";
import { checkpointReports, incrementalAttemptUsage, quotaWindowFailure } from "./campaign.mjs";
import { attemptCharge, reconcileAttempt } from "./journal.mjs";
import { preflightLocomoF1 } from "./judge.mjs";
import { lifecycleRunLimits, protocolOf } from "./multi-session-live.mjs";
import { loadM3Reports, M3_MODEL, preflightM3 } from "./rehearsal-gate.mjs";
import { benchmarkFetch, catalogPaidRoutes, runBench } from "./run.mjs";
import { workOutcomeOutputTokens, workOutcomeProtocol } from "./work-outcome/live.mjs";

async function withReports(run) {
  const dir = await mkdtemp(join(tmpdir(), "prism-campaign-relaunch-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("checkpoint_protocol_includes_product_hash", () => {
  const work = { arm: "full-r", model: "answer", simulator: "sim" };
  for (const hash of [
    (productHash) => workOutcomeProtocol(work, productHash),
    (productHash) => protocolOf({ arm: "full-r", offline: true, productHash }),
    (productHash) => amaProtocol({ arm: "session", config: amaArmConfig("session", {}), productHash }).hash,
  ])
    assert.notEqual(hash("first"), hash("second"));
});

test("a runner refuses product bytes that differ from the approved hash", () =>
  withReports(async (dir) => {
    await mkdir(join(dir, "src"));
    const path = join(dir, "src", "memory.ts");
    await writeFile(path, "before");
    const productHash = await memoryProductHash(dir, null);
    await writeFile(path, "after");
    await assert.rejects(memoryProductHash(dir, productHash), /source differs/);
  }));

test("relaunch_resumes_finished_run_jobs", () =>
  withReports(async (dir) => {
    const options = { offline: true, suite: "locomo", config: "full", seed: 3 };
    const prior = await runBench({ ...options, productHash: "first" });
    const path = join(dir, "run-job.json");
    await writeFile(path, JSON.stringify(prior));
    const candidates = await checkpointReports(dir, "run-job", "first");
    assert.deepEqual(candidates, [path]);
    const resumed = await runBench({ ...options, productHash: "first", resumeCandidates: candidates });
    assert.equal(resumed.resumedResults, prior.results.length);
    assert.equal(resumed.calls.judge, 0);
    assert.equal(incrementalAttemptUsage(resumed, prior).inputTokens, 0);
    const incomplete = { ...prior, usageComplete: false, usageMissingExchanges: 1 };
    await writeFile(path, JSON.stringify(incomplete));
    const withoutNewCalls = await runBench({ ...options, productHash: "first", resumeCandidates: candidates });
    assert.equal(withoutNewCalls.usageComplete, false);
    assert.deepEqual(incrementalAttemptUsage(withoutNewCalls, incomplete), {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      usageComplete: true,
    });
    const changed = await runBench({ ...options, productHash: "second", resumeCandidates: candidates });
    assert.equal(changed.resumedResults, 0);
    assert.notEqual(changed.protocolHash, prior.protocolHash);
  }));

test("loader_prefers_newest_completed_report", () =>
  withReports(async (dir) => {
    for (const [name, status, seconds] of [
      ["job-11", "failed", 3],
      ["job-10", "completed", 1],
      ["job-2", "completed", 2],
    ]) {
      const path = join(dir, `run-${name}.json`);
      await writeFile(path, JSON.stringify({ status, name }));
      await utimes(path, seconds, seconds);
    }
    assert.equal((await loadM3Reports(dir, "run-")).get("job").name, "job-2");
  }));

test("paid_route_detected_from_catalog", async () => {
  const free = { provider: "opencode-go", model: "answer-free", cost: { input: 0, output: 0 } };
  const paid = { ...free, cost: { input: 1, output: 1 } };
  assert.deepEqual(catalogPaidRoutes([free, { ...paid, model: "simulator" }]), ["opencode-go/simulator"]);
  assert.deepEqual(catalogPaidRoutes([paid]), ["opencode-go/answer-free"]);
  const record = await preflightM3(
    { fixtures: {}, jobs: [{ provider: M3_MODEL.provider, model: M3_MODEL.model, simulatorPaid: false }] },
    { apiKey: "unused-test-value", list: async () => [{ ...paid, model: M3_MODEL.model }], dryRun: true },
  );
  assert.deepEqual(record.paidRoutes, [`${M3_MODEL.provider}/${M3_MODEL.model}`]);
});

test("usage_limit_halts_once", async () => {
  const quota = {};
  let calls = 0;
  const wire = benchmarkFetch({
    quota,
    patient: true,
    fetch: async () => {
      calls++;
      return new Response("monthly usage limit reached", { status: 429 });
    },
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(wire("http://localhost"), (error) =>
      quotaWindowFailure({ status: "failed", failure: { name: error.name, message: error.message } }),
    );
  }
  assert.equal(calls, 1);
});

test("gate_m3_output_and_lifecycle_wall_time_fences", () => {
  assert.equal(workOutcomeOutputTokens({ gate: "M-3" }), 16_384);
  assert.equal(workOutcomeOutputTokens({}), 4096);
  assert.equal(lifecycleRunLimits.maxWallTimeMs, 900_000);
});

test("locomo_preflight_refuses_dead_python", () => {
  assert.throws(() => preflightLocomoF1("/missing-prism-venv/bin/python3"), /MemoryBenchPython/);
  assert.throws(() => preflightLocomoF1("/bin/true"), /MemoryBenchPython/);
});

test("old_and_new_usage_reports_reconcile_the_same_way", () => {
  const usage = { inputTokens: 42, outputTokens: 8, cacheReadTokens: 4, usageComplete: false, byRoute: { answer: {} } };
  const result = incrementalAttemptUsage({ usage });
  assert.deepEqual(result, incrementalAttemptUsage(usage));
  assert.equal(result.usageComplete, false);
  assert.equal(incrementalAttemptUsage({ usageComplete: true }).usageComplete, false);
});

test("bounded_incomplete_usage_charges_its_bound_not_the_reservation", () => {
  // Plan 219.2 Task 22: a report missing usage on some exchanges but bounding them is charged at its bound.
  const bounded = {
    inputTokens: 900,
    outputTokens: 30,
    cacheReadTokens: 0,
    usageComplete: false,
    usageMissingExchanges: 2,
    accountedInputTokens: 5_000,
  };
  const usage = incrementalAttemptUsage(bounded);
  assert.equal(usage.accountedInputTokens, 5_000);
  const attempt = (extra) => ({ attemptId: "a", status: "running", reservedInputTokens: 100_000, ...extra });
  const journal = { attempts: [attempt()] };
  reconcileAttempt(journal, "a", { status: "completed", ...usage });
  assert.equal(attemptCharge(journal.attempts[0]), 5_000);
  // The bound never exceeds the reservation; a report with no bound keeps the whole reservation.
  assert.equal(attemptCharge(attempt({ usageComplete: false, accountedInputTokens: 200_000 })), 100_000);
  const unbounded = incrementalAttemptUsage({ ...bounded, accountedInputTokens: undefined });
  assert.equal(unbounded.accountedInputTokens, undefined);
  reconcileAttempt(journal, "a", { status: "completed", ...unbounded });
  assert.equal(attemptCharge(journal.attempts[0]), 100_000);
  // A resumed report is charged its new bound only.
  assert.equal(incrementalAttemptUsage(bounded, { ...bounded, accountedInputTokens: 4_000 }).accountedInputTokens, 1_000);
  // Complete usage still reconciles to the measured tokens.
  const complete = incrementalAttemptUsage({ ...bounded, usageComplete: true, usageMissingExchanges: 0 });
  assert.equal(complete.accountedInputTokens, undefined);
});
