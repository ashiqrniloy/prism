import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atifTrajectory,
  chunkLines,
  createTrialHost,
  FRONTIERMEMORY_ARM_IDS,
  frontierMemoryArmConfig,
  frontierMemoryOfflineRoutes,
  learnFrontierMemory,
  oracleSteps,
  renderTrajectory,
  runFrontierMemoryTrial,
  scoreFrontierMemoryJobs,
} from "./adapter.mjs";
import {
  FRONTIERMEMORY_PIN,
  FRONTIERMEMORY_TASK_IDS,
  FrontierMemoryFetchError,
  frontierMemoryLockHash,
  frontierMemoryPaths,
  frontierMemorySmokeCorpus,
  verifyFrontierMemoryCode,
  verifyFrontierMemoryCorpus,
  verifyFrontierMemoryEnv,
  verifyFrontierMemoryTasks,
} from "./fetch.mjs";
import {
  FRONTIERMEMORY_JUDGED_TASKS,
  FRONTIERMEMORY_LIVE_TASKS,
  FRONTIERMEMORY_OFFLINE_TASKS,
  frontierMemoryProtocol,
  frontierMemorySlice,
  harborArgs,
  harborEnv,
  parseFrontierMemoryArgs,
} from "./run.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const withTemp = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), "prism-frontiermemory-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** A synthetic corpus (never the gated one): trajectories in two of upstream's formats, with SHA256SUMS. */
async function writeCorpus(dir, files) {
  await mkdir(join(dir, "inputs"), { recursive: true });
  const sums = [];
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, "inputs", name), text);
    sums.push(`${sha256(text)}  inputs/${name}\n`);
  }
  sums.sort();
  await writeFile(join(dir, "SHA256SUMS"), sums.join(""));
  return sha256(sums.join(""));
}

const claudeCodeLog = [
  {
    type: "user",
    uuid: "u1",
    timestamp: "2026-10-01T00:00:00Z",
    message: { role: "user", content: "Bump the release version in package.json for tier 7 changes." },
  },
  {
    type: "assistant",
    uuid: "a1",
    message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm version minor" } }] },
  },
  { type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "v12.1.0" }] } },
  { type: "user", uuid: "u3", message: { role: "user", content: "That is right, tier 7 always takes a minor bump." } },
]
  .map((record) => JSON.stringify(record))
  .join("\n");
const atifLog = JSON.stringify({
  schema_version: "ATIF-v1.6",
  session_id: "s",
  agent: { name: "x", version: "1" },
  steps: [
    { step_id: 1, source: "user", message: "Compute the segment revenue gap and reply in one message." },
    {
      step_id: 2,
      source: "agent",
      message: "Reading the chart.",
      tool_calls: [{ tool_call_id: "c", function_name: "read", arguments: { path: "chart.csv" } }],
      observation: { results: [{ source_call_id: "c", content: "segment,share" }] },
    },
    { step_id: 3, source: "user", message: "Still wrong: the gap is rounded down, not to nearest." },
  ],
});

describe("FrontierMemory adapter (plan 220.1 Task 11)", () => {
  test("frontiermemory_fetch_refuses_changed_data", async () => {
    await withTemp(async (dir) => {
      // The corpus: every file against SHA256SUMS, none missing or extra, the digest the pin's.
      const corpus = join(dir, "corpus");
      const digest = await writeCorpus(corpus, { "a.jsonl": claudeCodeLog, "b.json": atifLog });
      expect(verifyFrontierMemoryCorpus({ dir: corpus, digest }).files).toEqual(["inputs/a.jsonl", "inputs/b.json"]);
      expect(() => verifyFrontierMemoryCorpus({ dir: corpus, digest: "0".repeat(64) })).toThrow(/corpus digest .* is not the pinned/);
      await writeFile(join(corpus, "inputs", "b.json"), `${atifLog} `);
      expect(() => verifyFrontierMemoryCorpus({ dir: corpus, digest })).toThrow(/corpus files changed: inputs\/b.json/);
      await writeFile(join(corpus, "inputs", "b.json"), atifLog);
      await writeFile(join(corpus, "inputs", "c.json"), "{}");
      expect(() => verifyFrontierMemoryCorpus({ dir: corpus, digest })).toThrow(/differ from SHA256SUMS: missing , extra inputs\/c.json/);
      await rm(join(corpus, "inputs", "c.json"));
      await rm(join(corpus, "inputs", "a.jsonl"));
      expect(() => verifyFrontierMemoryCorpus({ dir: corpus, digest })).toThrow(/missing inputs\/a.jsonl/);
      // The tasks: all 15 by Harbor's checksum, none missing or extra.
      const tasks = join(dir, "tasks");
      for (const id of FRONTIERMEMORY_TASK_IDS) await mkdir(join(tasks, id), { recursive: true });
      const pinned = (taskDir) => FRONTIERMEMORY_PIN.tasks.checksums[taskDir.split("/").at(-1)];
      expect(verifyFrontierMemoryTasks({ dir: tasks, checksum: pinned })).toEqual({ tasks: 15 });
      const changed = (taskDir) => (taskDir.endsWith("build-word2vec-pipeline") ? "f".repeat(64) : pinned(taskDir));
      expect(() => verifyFrontierMemoryTasks({ dir: tasks, checksum: changed })).toThrow(/tasks changed: build-word2vec-pipeline/);
      await mkdir(join(tasks, "smuggled-task"));
      expect(() => verifyFrontierMemoryTasks({ dir: tasks, checksum: pinned })).toThrow(/extra smuggled-task/);
      await rm(join(tasks, "smuggled-task"), { recursive: true });
      await rm(join(tasks, "apex-eurogrid-curtailment"), { recursive: true });
      expect(() => verifyFrontierMemoryTasks({ dir: tasks, checksum: pinned })).toThrow(/missing apex-eurogrid-curtailment/);
    });
    // The pinned checkout, when fetched: its licence, notices and task list by hash; another pin is refused.
    const paths = frontierMemoryPaths();
    if (existsSync(paths.code)) {
      expect(verifyFrontierMemoryCode({ dir: paths.code }).commit).toBe(FRONTIERMEMORY_PIN.code.commit);
      const wrong = { ...FRONTIERMEMORY_PIN, code: { ...FRONTIERMEMORY_PIN.code, licenseSha256: "0".repeat(64) } };
      expect(() => verifyFrontierMemoryCode({ pin: wrong, dir: paths.code })).toThrow(FrontierMemoryFetchError);
      expect(frontierMemorySmokeCorpus({ paths }).files).toEqual(["inputs/claude-code-intro.jsonl"]);
    }
  });

  test("frontiermemory pins equal the frozen manifest the criteria hash", async () => {
    // The criteria amendment hashes work-outcome-frontiermemory.json (fixture `frontiermemory`); fetch.mjs must carry
    // exactly its pins, and the committed lock its hash.
    const manifest = JSON.parse(await Bun.file(new URL("../../work-outcome-frontiermemory.json", import.meta.url)).text());
    expect(manifest.pin).toEqual(JSON.parse(JSON.stringify(FRONTIERMEMORY_PIN)));
    expect(manifest.lockSha256).toBe(frontierMemoryLockHash());
    expect(manifest.judgedTasks).toEqual(FRONTIERMEMORY_JUDGED_TASKS);
    expect(manifest.offlineTasks).toEqual(FRONTIERMEMORY_OFFLINE_TASKS);
  });

  test("frontiermemory_scorer_matches_reference_answers", async () => {
    await withTemp(async (dir) => {
      // Upstream's cases: a pass, a fail, a partial reward (not a pass), an agent timeout the verifier still graded
      // (valid, failed), and an infrastructure failure with no reward (invalid, kept apart).
      const job = join(dir, "job");
      const trials = {
        "build-word2vec-pipeline__aaa": {
          task_name: "build-word2vec-pipeline",
          verifier_result: { rewards: { reward: 1.0 } },
          agent_result: { metadata: { prism: { mechanisms: { requests: 3, recallCalls: 1 } } } },
        },
        "build-word2vec-pipeline__bbb": { task_name: "build-word2vec-pipeline", verifier_result: { rewards: { reward: 0.0 } } },
        "cattrs-compositional-changelog__ccc": {
          verifier_result: { rewards: { reward: 0.5 } },
          agent_result: { metadata: { frontier_memory: { sha256: "m1" } } },
        },
        "cattrs-compositional-changelog__ddd": {
          task_name: "cattrs-compositional-changelog",
          verifier_result: { rewards: { reward: 1 } },
          exception_info: { exception_type: "AgentTimeoutError" },
        },
        "awilix-release-tier-explicit__eee": {
          task_name: "awilix-release-tier-explicit",
          verifier_result: null,
          exception_info: { exception_type: "EnvironmentStartTimeoutError" },
        },
      };
      for (const [name, result] of Object.entries(trials)) {
        await mkdir(join(job, name), { recursive: true });
        await writeFile(join(job, name, "result.json"), JSON.stringify(result));
      }
      await writeFile(join(job, "result.json"), JSON.stringify({ job: true }));
      const score = scoreFrontierMemoryJobs([job]);
      expect(score.tasks).toEqual({
        "awilix-release-tier-explicit": { passed: 0, graded: 0, valid: 0, invalid: 1 },
        "build-word2vec-pipeline": { passed: 1, graded: 1, valid: 2, invalid: 0 },
        "cattrs-compositional-changelog": { passed: 1, graded: 1, valid: 2, invalid: 0 },
      });
      expect([score.passed, score.valid, score.invalid]).toEqual([2, 4, 1]);
      // The gate's graded measure: no verifier here publishes partial credit, so each valid trial grades as its pass.
      expect(score.graded).toBe(2);
      expect(score.trials.every((trial) => trial.gradedSource === "reward" && trial.partialCredit === null)).toBe(true);
      expect(score.memory_sha256).toEqual(["m1"]);
      expect(score.prism.mechanisms).toMatchObject({ requests: 3, recallCalls: 1 });
      // Upstream's own score.py, from the pinned checkout, gives the same result on the same jobs.
      const paths = frontierMemoryPaths();
      if (existsSync(paths.marker)) {
        const upstream = JSON.parse(
          execFileSync(
            paths.python,
            [
              "-I",
              "-c",
              "import json, sys; from pathlib import Path; from frontier_memory.score import score_jobs; print(json.dumps(score_jobs([Path(sys.argv[1])])))",
              job,
            ],
            { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
          ),
        );
        // Upstream has no graded measure (plan 220.1 Task 12 adds it): compare the upstream-shaped fields only.
        const { prism, graded, ...rest } = score;
        const ours = {
          ...rest,
          tasks: Object.fromEntries(Object.entries(rest.tasks).map(([task, { graded: _g, ...row }]) => [task, row])),
          trials: rest.trials.map(
            ({ partialCredit: _p, graded: _t, gradedSource: _s, providerFault: _f, environmentFault: _e, ...trial }) => trial,
          ),
        };
        expect(ours).toEqual(upstream);
      }
    });
  });

  test("frontiermemory_provider_fault_is_an_infrastructure_failure", async () => {
    // Gate M-4.1 (owner, 2026-12-12): a run the gateway killed (a 502 after the kernel's retries) is invalid even though
    // the verifier scored its empty work 0; the agent's own run limit and a stop stay valid attempts.
    const job = await mkdtemp(join(tmpdir(), "fm-fault-"));
    const prism = (status, errorCode, failureClass) => ({ agent_result: { metadata: { prism: { status, errorCode, failureClass } } } });
    const trials = {
      "awilix-release-tier-implicit__aaa": { verifier_result: { rewards: { reward: 0 } }, ...prism("failed", 502, null) },
      "awilix-release-tier-explicit__bbb": { verifier_result: { rewards: { reward: 0 } }, ...prism("failed", "ETIMEDOUT", null) },
      "build-word2vec-pipeline__ccc": { verifier_result: { rewards: { reward: 0 } }, ...prism("failed", null, "transient") },
      "cattrs-compositional-changelog__ddd": {
        verifier_result: { rewards: { reward: 0 } },
        ...prism("failed", "ERR_PRISM_RUN_LIMIT", null),
      },
      "cookie-store-compositional-changelog__eee": { verifier_result: { rewards: { reward: 0 } }, ...prism("stopped", null, null) },
      "customer-delivery-contextual-preferences__fff": { verifier_result: { rewards: { reward: 0 } }, ...prism("failed", 401, "auth") },
      "enterpriseops-csm-26d1b04a__ggg": { verifier_result: { rewards: { reward: 1 } }, ...prism("completed", null, null) },
    };
    for (const [name, result] of Object.entries(trials)) {
      await mkdir(join(job, name), { recursive: true });
      await writeFile(join(job, name, "result.json"), JSON.stringify(result));
    }
    const score = scoreFrontierMemoryJobs([job]);
    const fault = Object.fromEntries(score.trials.map((trial) => [trial.task, trial.providerFault]));
    expect(fault).toEqual({
      "awilix-release-tier-explicit": true,
      "awilix-release-tier-implicit": true,
      "build-word2vec-pipeline": true,
      "cattrs-compositional-changelog": false,
      "cookie-store-compositional-changelog": false,
      "customer-delivery-contextual-preferences": false,
      "enterpriseops-csm-26d1b04a": false,
    });
    expect([score.valid, score.invalid, score.passed]).toEqual([4, 3, 1]);
    expect(score.tasks["awilix-release-tier-implicit"]).toEqual({ passed: 0, graded: 0, valid: 0, invalid: 1 });
    expect(score.trials.some((trial) => trial.environmentFault)).toBe(false);
  });

  test("frontiermemory_environment_fault_is_an_infrastructure_failure_the_job_survives", async () => {
    // Gate M-4.1 (owner, 2026-12-13): an environment that never started is invalid (upstream agrees) and flagged, so the
    // job stays completed; a missing reward for any other reason is not flagged and still fails the job.
    const job = await mkdtemp(join(tmpdir(), "fm-env-"));
    const trials = {
      "build-word2vec-pipeline__aaa": { verifier_result: null, exception_info: { exception_type: "EnvironmentStartTimeoutError" } },
      "cattrs-compositional-changelog__bbb": { verifier_result: null, exception_info: { exception_type: "VerifierTimeoutError" } },
      "enterpriseops-csm-26d1b04a__ccc": { verifier_result: { rewards: { reward: 1 } } },
    };
    for (const [name, result] of Object.entries(trials)) {
      await mkdir(join(job, name), { recursive: true });
      await writeFile(join(job, name, "result.json"), JSON.stringify(result));
    }
    const score = scoreFrontierMemoryJobs([job]);
    const flag = Object.fromEntries(score.trials.map((trial) => [trial.task, trial.environmentFault]));
    expect(flag).toEqual({
      "build-word2vec-pipeline": true,
      "cattrs-compositional-changelog": false,
      "enterpriseops-csm-26d1b04a": false,
    });
    expect([score.valid, score.invalid]).toEqual([1, 2]);
  });

  test("frontiermemory_graded_reads_the_verifiers_published_partial_credit", async () => {
    // Plan 220.1 Task 12 (owner, 2026-12-11): AutomationBench's verifier writes partial_credit; a strict 0 that passed
    // 7 of 11 checks grades 0.636, a pass grades 1, and a verifier that publishes none grades as its reward.
    const job = await mkdtemp(join(tmpdir(), "fm-graded-"));
    const trial = async (name, reward, verifier) => {
      await mkdir(join(job, name, "verifier"), { recursive: true });
      await writeFile(
        join(job, name, "result.json"),
        JSON.stringify({ task_name: name.split("__")[0], verifier_result: { rewards: { reward } } }),
      );
      if (verifier !== undefined) await writeFile(join(job, name, "verifier", "verifier.json"), JSON.stringify(verifier));
    };
    await trial("automationbench-a__1", 0, { partial_credit: 7 / 11, task_completed_correctly: 0 });
    await trial("automationbench-a__2", 1, { partial_credit: 1 });
    await trial("build-word2vec-pipeline__3", 0);
    await trial("enterpriseops-x__4", 0, { partial_credit: "high" });
    const score = scoreFrontierMemoryJobs([job]);
    const byTrial = Object.fromEntries(score.trials.map((row) => [row.trial, row]));
    expect(byTrial["automationbench-a__1"]).toMatchObject({
      passed: false,
      partialCredit: 7 / 11,
      graded: 7 / 11,
      gradedSource: "partial_credit",
    });
    expect(byTrial["automationbench-a__2"]).toMatchObject({ passed: true, graded: 1, gradedSource: "partial_credit" });
    expect(byTrial["build-word2vec-pipeline__3"]).toMatchObject({ partialCredit: null, graded: 0, gradedSource: "reward" });
    // A malformed value is not a number the verifier published: the reward stands.
    expect(byTrial["enterpriseops-x__4"]).toMatchObject({ partialCredit: null, graded: 0 });
    expect(score.passed).toBe(1);
    expect(score.graded).toBeCloseTo(1 + 7 / 11, 10);
  });

  test("frontiermemory renders every trajectory format to role-tagged lines without bookkeeping", () => {
    const code = renderTrajectory(claudeCodeLog, "a.jsonl");
    expect(code[0]).toBe("[user] Bump the release version in package.json for tier 7 changes.");
    expect(code[1]).toContain("name: Bash");
    expect(code[1]).toContain("command: npm version minor");
    expect(code.at(-1)).toBe("[user] That is right, tier 7 always takes a minor bump.");
    expect(code.join("\n")).not.toContain("2026-10-01");
    const atif = renderTrajectory(atifLog, "b.json");
    expect(atif.map((line) => line.slice(0, 7))).toEqual(["[user] ", "[agent]", "[user] "]);
    expect(atif[1]).toContain("segment,share");
    // A long value keeps its head and tail.
    const long = renderTrajectory(JSON.stringify({ messages: [{ role: "tool", content: `head ${"x".repeat(20_000)} tail` }] }), "c.json");
    expect(long[0]).toContain("characters omitted");
    expect(long[0].endsWith("tail")).toBe(true);
    const chunks = chunkLines(
      Array.from({ length: 40 }, (_, i) => `[user] line ${i} ${"word ".repeat(120)}`),
      { header: "Past session 1 of 1:", maxTokens: 1_000 },
    );
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0].startsWith("Past session 1 of 1:")).toBe(true);
  });

  test("frontiermemory_live_learn_resumes_after_the_last_whole_trajectory", async () => {
    // Plan 220.1 Task 12: an 800-trajectory live learn survives a restart; the progress is bound to the file list.
    await withTemp(async (dir) => {
      const corpus = join(dir, "corpus");
      await writeCorpus(corpus, { "a.jsonl": claudeCodeLog, "b.json": atifLog });
      const offline = frontierMemoryOfflineRoutes();
      const config = frontierMemoryArmConfig("RT", { worker: offline.worker });
      const learnDir = join(dir, "learned");
      const first = await learnFrontierMemory({
        corpusDir: corpus,
        files: ["inputs/a.jsonl"],
        config,
        routes: offline.routes,
        dir: learnDir,
      });
      const calls = offline.state.calls;
      // The same list again: nothing is learned twice.
      const again = await learnFrontierMemory({
        corpusDir: corpus,
        files: ["inputs/a.jsonl"],
        config,
        routes: offline.routes,
        dir: learnDir,
        resume: true,
      });
      expect(offline.state.calls).toBe(calls);
      expect(again.learn.resumedAt).toBe(1);
      expect(again.learn.chunks).toBe(first.learn.chunks);
      // A different list refuses to resume.
      await expect(
        learnFrontierMemory({
          corpusDir: corpus,
          files: ["inputs/a.jsonl", "inputs/b.json"],
          config,
          routes: offline.routes,
          dir: learnDir,
          resume: true,
        }),
      ).rejects.toThrow(/file list differs/);
    });
  });

  test(
    "frontiermemory_reports_mechanism_counters",
    async () => {
      // Learn from a synthetic corpus, then one trial through the socket with a fake seam (no containers): the report
      // carries the arm's mechanism counters, and memory off carries none.
      await withTemp(async (dir) => {
        const corpus = join(dir, "corpus");
        await writeCorpus(corpus, { "a.jsonl": claudeCodeLog, "b.json": atifLog });
        const files = ["inputs/a.jsonl", "inputs/b.json"];
        const taskDir = join(dir, "task");
        await mkdir(join(taskDir, "solution"), { recursive: true });
        const results = {};
        for (const arm of ["RT", "+all-41", "memory-off", "mem0"]) {
          const offline = frontierMemoryOfflineRoutes();
          const config = frontierMemoryArmConfig(arm, { worker: offline.worker });
          const learnDir = join(dir, arm.replace(/\W/g, "_"), "learned");
          const learned = await learnFrontierMemory({ corpusDir: corpus, files, config, routes: offline.routes, dir: learnDir });
          const socketPath = join(tmpdir(), `prism-fm-test-${process.pid}-${arm.replace(/\W/g, "")}.sock`);
          const host = await createTrialHost({
            socketPath,
            onTrial: ({ start, channel }) =>
              runFrontierMemoryTrial({
                start,
                channel,
                config,
                routes: offline.routes,
                providersFor: () => offline.trialProviders({ taskDir, mcpServers: start.mcpServers, mode: "oracle" }),
                extraToolsFor: () => [
                  {
                    name: "oracle_stage",
                    description: "stage",
                    parameters: { type: "object" },
                    execute: async (_a, c) => ({
                      toolCallId: c.toolCallId,
                      name: "oracle_stage",
                      value: {},
                      content: [{ type: "text", text: "staged" }],
                    }),
                  },
                ],
                snapshot: config.off ? null : learnDir,
                trialRoot: join(dir, arm.replace(/\W/g, "_"), "trials"),
              }),
          });
          // The fake seam: start a trial, answer each exec, collect `done`.
          const done = await new Promise((resolve, reject) => {
            const socket = connect(socketPath);
            let buffered = "";
            const execs = [];
            socket.setEncoding("utf8");
            socket.on("error", reject);
            socket.on("data", (data) => {
              buffered += data;
              for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
                const message = JSON.parse(buffered.slice(0, at));
                buffered = buffered.slice(at + 1);
                if (message.op === "exec") {
                  execs.push(message.command);
                  socket.write(`${JSON.stringify({ id: message.id, stdout: "ok", stderr: "", returnCode: 0 })}\n`);
                } else if (message.op === "done" || message.op === "failed") resolve({ ...message, execs });
              }
            });
            socket.write(
              `${JSON.stringify({ op: "start", trial: "build-word2vec-pipeline__t1", task: "build-word2vec-pipeline", instruction: "Write the word2vec pipeline to /workspace/solution.py.", mcpServers: [] })}\n`,
            );
          });
          await host.close();
          expect(done.op).toBe("done");
          expect(done.execs).toEqual(["bash /solution/solve.sh"]);
          results[arm] = { learned, done };
        }
        for (const arm of ["RT", "+all-41"]) {
          const { learned, done } = results[arm];
          expect(learned.learn).toMatchObject({ trajectories: 2, calls: 2 });
          expect(learned.mechanisms.stmObservations).toBeGreaterThan(0);
          expect(learned.mechanisms.rehearsalPasses).toBe(2);
          expect(learned.store.sqliteSha256).toMatch(/^[0-9a-f]{64}$/);
          expect(done.metadata).toMatchObject({ task: "build-word2vec-pipeline", status: "completed", bashCalls: 1, mcpCalls: 0 });
          expect(done.metadata.mechanisms.requests).toBeGreaterThan(2);
          expect(done.metadata.mechanisms.recallCalls).toBe(1);
          // The ATIF trajectory: the instruction, then agent steps with calls and their results.
          expect(done.trajectory.schema_version).toBe("ATIF-v1.6");
          expect(done.trajectory.steps[0]).toMatchObject({ source: "user" });
          expect(
            done.trajectory.steps.some((step) => step.tool_calls?.[0]?.function_name === "bash" && step.observation?.results?.length === 1),
          ).toBe(true);
          // The model sees the command's output, not a status object (plan 220.1 Task 12: the value hid it).
          const observed = done.trajectory.steps.flatMap((step) => step.observation?.results ?? []).map((result) => result.content);
          expect(observed.some((content) => content.includes("exit code 0") && content.includes("ok"))).toBe(true);
        }
        expect(results["memory-off"].learned.learn).toMatchObject({ skipped: "memory-off", calls: 0 });
        expect(results["memory-off"].done.metadata.mechanisms.memoryToolCalls).toBe(0);
        expect(results.mem0.learned.learn.calls).toBe(2);
        expect(results.mem0.done.metadata.mechanisms.memoryToolCalls).toBe(0);
        // Counts only: nothing of the corpus or the instruction reaches the metadata.
        const metadata = JSON.stringify(Object.values(results).map((row) => [row.learned, row.done.metadata]));
        for (const text of ["tier 7", "word2vec pipeline", "segment revenue"]) expect(metadata).not.toContain(text);
      });
    },
    { timeout: 300_000 },
  );

  test("frontiermemory reference steps: replayed MCP calls, or the staged solve.sh", async () => {
    await withTemp(async (dir) => {
      await mkdir(join(dir, "solution"), { recursive: true });
      expect(oracleSteps(dir).map((step) => step.name)).toEqual(["oracle_stage", "bash"]);
      await writeFile(join(dir, "solution", "calls.jsonl"), `${JSON.stringify({ name: "api_search", arguments: { query: "q" } })}\n`);
      expect(oracleSteps(dir, { mcpServers: [{ name: "company" }] })).toEqual([{ name: "company__api_search", args: { query: "q" } }]);
    });
    expect(atifTrajectory([], { sessionId: "s" }).steps).toEqual([]);
  });

  test("frontiermemory runs Harbor scrubbed, offline only, never on the judged tasks", () => {
    const paths = frontierMemoryPaths();
    const env = harborEnv(paths, {
      HOME: "/home/x",
      OPENAI_API_KEY: "sk-test",
      ANTHROPIC_API_KEY: "k",
      HF_TOKEN: "h",
      XDG_RUNTIME_DIR: "/run/user/1",
    });
    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "PODMAN_COMPOSE_PROVIDER",
      "PRISM_FRONTIERMEMORY_PYTHON",
      "PYTHONDONTWRITEBYTECODE",
      "PYTHONPATH",
      "XDG_RUNTIME_DIR",
    ]);
    expect(JSON.stringify(env)).not.toMatch(/sk-test|"k"|"h"/);
    const args = harborArgs({
      paths,
      tasks: ["build-word2vec-pipeline"],
      jobsDir: "/j",
      jobName: "n",
      socketPath: "/s.sock",
      attempts: 1,
      concurrency: 2,
      model: "prism/mock",
    });
    expect(args).toContain("prism_harbor_agent:PrismTaskAgent");
    expect(args.join(" ")).toContain("--ak socket=/s.sock");
    // Live (plan 220.1 Task 12): one arm, the 12 unjudged tasks by default, the APEX tasks refused.
    expect(() => parseFrontierMemoryArgs(["--arms", "RT"])).toThrow(/live run needs --job, --arm/);
    const live = ["--job", "j", "--arm", "RT", "--model", "anthropic/claude-haiku-5-5", "--worker", "anthropic/claude-haiku-5-5"];
    const parsed = parseFrontierMemoryArgs([...live, "--max-input-tokens", "100", "--output", "/tmp/o.json"]);
    expect(parsed.tasks).toEqual([...FRONTIERMEMORY_LIVE_TASKS]);
    expect(FRONTIERMEMORY_LIVE_TASKS).toHaveLength(12);
    expect(FRONTIERMEMORY_LIVE_TASKS.some((task) => task.startsWith("apex-"))).toBe(false);
    expect(() =>
      parseFrontierMemoryArgs([...live, "--max-input-tokens", "100", "--output", "/o.json", "--tasks", "apex-brightpath-market-share"]),
    ).toThrow(/not a live task/);
    expect(() => parseFrontierMemoryArgs([...live, "--output", "/o.json"])).toThrow(/--max-input-tokens/);
    // Owner 2026-12-11: a seeded, content-blind slice disjoint from the prefix slice.
    const names = Array.from({ length: 800 }, (_, i) => `inputs/t${String(i + 1).padStart(4, "0")}.json`);
    expect(frontierMemorySlice(names, { count: 40 })).toEqual(names.slice(0, 40));
    const drawn = frontierMemorySlice(names, { count: 40, seed: "s", skip: 40 });
    expect(drawn).toHaveLength(40);
    expect(drawn).toEqual([...drawn].sort());
    expect(drawn.some((name) => names.slice(0, 40).includes(name))).toBe(false);
    expect(frontierMemorySlice(names, { count: 40, seed: "s", skip: 40 })).toEqual(drawn);
    expect(frontierMemorySlice(names, { count: 40, seed: "t", skip: 40 })).not.toEqual(drawn);
    // The draw reads names only: the same names in another order give the same slice.
    expect(frontierMemorySlice([...names].reverse(), { count: 40, seed: "s", skip: 0 })).toEqual(
      frontierMemorySlice(names, { count: 40, seed: "s", skip: 0 }),
    );
    const seeded = parseFrontierMemoryArgs([
      ...live,
      "--max-input-tokens",
      "1",
      "--output",
      "/o.json",
      "--corpus-files",
      "40",
      "--corpus-seed",
      "s",
      "--corpus-skip",
      "40",
    ]);
    expect(seeded).toMatchObject({ corpusFiles: 40, corpusSeed: "s", corpusSkip: 40 });
    expect(() => parseFrontierMemoryArgs([...live, "--max-input-tokens", "1", "--output", "/o.json", "--corpus-seed", "s"])).toThrow(
      /need --corpus-files/,
    );
    // The slice is part of the protocol, so a new slice never resumes an old learn.
    const protocolOf = (corpusSlice) =>
      frontierMemoryProtocol({
        productHash: "p",
        arm: "RT",
        model: "m",
        worker: "w",
        tasks: ["a"],
        corpusDigest: "d",
        corpusFiles: 40,
        corpusSlice,
        attempts: 1,
      }).hash;
    expect(protocolOf({ rule: "seeded", seed: "s", skip: 40, hash: "x" })).not.toBe(protocolOf({ rule: "prefix", hash: "y" }));
    // Plan 220.1 Task 12: gate M-4.1 passes its learn caps; without the flag the learn caps stay.
    const limits = {
      maxTurns: 64,
      maxInputTokens: 1_000_000,
      maxTotalTokens: 1_100_000,
      maxOutputTokens: 40_000,
      maxWallTimeMs: 1_800_000,
    };
    const withLimits = [...live, "--max-input-tokens", "100", "--output", "/tmp/o.json"];
    expect(parseFrontierMemoryArgs([...withLimits, "--learn-limits", JSON.stringify(limits)]).learnLimits).toEqual(limits);
    expect(parseFrontierMemoryArgs(withLimits).learnLimits).toBeUndefined();
    expect(() => parseFrontierMemoryArgs([...withLimits, "--learn-limits", JSON.stringify({ maxTurns: 8 })])).toThrow(/learn-limits needs/);
    expect(() => parseFrontierMemoryArgs([...withLimits, "--learn-limits", "x"])).toThrow(/JSON object/);
    expect(() => parseFrontierMemoryArgs([...live, "--max-input-tokens", "100", "--output", "/o.json", "--mode", "oracle"])).toThrow(
      /offline only/,
    );
    expect(() => parseFrontierMemoryArgs(["--offline", "--tasks", "apex-brightpath-market-share"])).toThrow(/LLM judge/);
    expect(() => parseFrontierMemoryArgs(["--offline", "--arms", "full-r"])).toThrow(/unknown arm/);
    expect(parseFrontierMemoryArgs(["--offline"]).arms).toEqual(["RT", "+all-41"]);
    expect(FRONTIERMEMORY_ARM_IDS).toEqual(["RT", "+all-41", "memory-off", "mem0"]);
    if (existsSync(paths.marker)) expect(verifyFrontierMemoryEnv({ paths }).harbor).toBe("0.24.0");
  });

  test("frontiermemory compose shim: a file merged twice keeps one healthcheck, other lists extend, --no-TTY is -T", () => {
    // Harbor 0.24.0 hands podman-compose the task compose file twice; plain podman-compose doubles healthcheck.test and
    // the sidecar never turns healthy (the first live offline run hung at `podman wait --condition=healthy`).
    const paths = frontierMemoryPaths();
    if (!existsSync(paths.marker)) return;
    const shim = new URL("./podman_compose_shim.py", import.meta.url).pathname;
    const script = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('shim', sys.argv[1]); shim = importlib.util.module_from_spec(spec); spec.loader.exec_module(shim)",
      "import podman_compose as pc",
      "task = {'services': {'company': {'healthcheck': {'test': ['CMD', 'curl', '-sf', 'http://localhost:8000/health']}, 'expose': ['8000']}}}",
      "merged = pc.rec_merge({}, json.loads(json.dumps(task)), json.loads(json.dumps(task)))",
      "other = pc.rec_merge({}, {'services': {'main': {'volumes': ['a:/a']}}}, {'services': {'main': {'volumes': ['b:/b']}}})",
      "print(json.dumps([merged, other, shim.compose_argv(['exec', '--no-TTY', 'sidecar', 'cmd'])]))",
    ].join("\n");
    const [merged, other, argv] = JSON.parse(
      execFileSync(paths.python, ["-I", "-c", script, shim], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }),
    );
    expect(merged.services.company.healthcheck.test).toEqual(["CMD", "curl", "-sf", "http://localhost:8000/health"]);
    expect(merged.services.company.expose).toEqual(["8000"]);
    expect(other.services.main.volumes).toEqual(["a:/a", "b:/b"]);
    // Harbor's `exec --no-TTY` (egress-control network policy) is podman-compose's `-T`.
    expect(argv).toEqual(["exec", "-T", "sidecar", "cmd"]);
  });

  test("frontiermemory seam exec: no pager, and an answer within the timeout when the environment never returns", () => {
    // Gate M-4.1 run 1: `git log` opened a pager inside a podman exec and hung 1h42m; Harbor's own timeout did not fire.
    const paths = frontierMemoryPaths();
    if (!existsSync(paths.marker)) return;
    const seam = new URL("./prism_harbor_agent.py", import.meta.url).pathname;
    const script = [
      "import asyncio, importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('seam', sys.argv[1]); seam = importlib.util.module_from_spec(spec); spec.loader.exec_module(seam)",
      "seam.EXEC_GRACE_SEC = 0",
      "class Result: stdout = 'ok'; stderr = ''; return_code = 0",
      "class Env:",
      "    seen = None",
      "    async def exec(self, command, cwd=None, env=None, timeout_sec=None):",
      "        Env.seen = env",
      "        if command == 'hang': await asyncio.sleep(60)",
      "        return Result()",
      "async def main():",
      "    done = await seam.bounded_exec(Env(), 'git log', cwd=None, timeout_sec=1)",
      "    hung = await seam.bounded_exec(Env(), 'hang', cwd=None, timeout_sec=1)",
      "    print(json.dumps([done, hung, Env.seen]))",
      "asyncio.run(main())",
    ].join("\n");
    const [done, hung, env] = JSON.parse(
      execFileSync(paths.python, ["-I", "-c", script, seam], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } }),
    );
    expect(done).toEqual({ stdout: "ok", stderr: "", returnCode: 0 });
    expect(hung).toEqual({ stdout: "", stderr: "command timed out after 1s", returnCode: 124 });
    expect(env).toMatchObject({ PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" });
  });
});
