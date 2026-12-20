/**
 * Plan 219.2 Task 16: the external baseline arms, offline. Each arm runs on a real agent over a recording mock
 * provider across two sessions of one unit; memory is the only channel between them.
 */
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createScriptedHostUi } from "@arnilo/prism/testing";
import { mem0Status } from "../session-bench/arms/third-party.mjs";
import {
  AGENT_MANAGED_ARMS,
  BASELINE_ARM_IDS,
  BASELINE_ARMS,
  baselineArmConfigHash,
  createBaselineRuntime,
  emptyBaselineStats,
  FULL_HISTORY,
  hashEmbedder,
  historyBudgetTokens,
  liveMem0Embedder,
  MEMORY_FILE,
  memoryFilePath,
  offlineMem0Chat,
  stopLiveMem0Embedder,
  truncateHistory,
} from "./baseline-arms.mjs";
import { M3_WORK_ARMS } from "./memory-arms.mjs";
import { runWorkOutcome } from "./run.mjs";

const FACT = "the deploy region is eu-central-7";
const mem0Installed = mem0Status().installed;
const MODEL = { provider: "mock", model: "main", limits: { contextWindow: 1_000_000, maxOutputTokens: 0 } };

/** A provider that records what each request carried and, when asked, writes the memory file before answering. */
function recorder({ writeFirst = false, script = writeFirst ? [{ text: FACT, mode: "append" }] : [] } = {}) {
  const seen = [];
  let calls = 0;
  return {
    seen,
    provider: {
      id: "mock",
      async *generate(request) {
        const blocks = (request.context ?? []).map((block) => ({ id: block.id, content: block.content }));
        const toolNames = (request.tools ?? []).map((tool) => tool.name);
        seen.push({ blocks, toolNames, text: JSON.stringify(request.messages) });
        if (calls < script.length && toolNames.includes(MEMORY_FILE.tool)) {
          yield providerToolCall(toolCallContent(`call-${calls + 1}`, MEMORY_FILE.tool, script[calls++]));
        } else yield providerTextDelta("Noted.");
        yield providerDone({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
      },
    },
  };
}

async function runSession({ runtime, mock, project = "alpha", user }) {
  const agent = await createAgent({
    model: MODEL,
    packages: [providerPackage("baseline-test", [mock.provider]), ...runtime.packages({ project })],
    slots: { store: createMemorySessionStore() },
    host: { ui: createScriptedHostUi({ confirm: true }).ui },
  });
  try {
    const session = await agent.session({ id: `s-${Math.random().toString(36).slice(2)}`, create: true });
    return await session.run(user);
  } finally {
    await agent.dispose();
  }
}

const offlineMem0 = () => ({ chat: offlineMem0Chat(), embedder: hashEmbedder(64), workerModel: "mock/worker", userId: "unit-1" });

test("baseline_arm_definitions_are_pinned", () => {
  assert.deepEqual([...BASELINE_ARM_IDS], ["mem0", "memory-file", "full-history"]);
  const hashes = BASELINE_ARM_IDS.map(baselineArmConfigHash);
  assert.equal(new Set(hashes).size, 3);
  assert.equal(baselineArmConfigHash("mem0"), baselineArmConfigHash("mem0"));
  // Mem0 names its embedder and its documented-defaults record.
  assert.match(BASELINE_ARMS.mem0.embedder.live, /bge-m3/);
  assert.equal(BASELINE_ARMS.mem0.config.system, "mem0");
  assert.throws(() => baselineArmConfigHash("session"), /unknown arm/);
});

test("memory_file_arm_loads_and_edits_one_file_per_project", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-file-"));
  try {
    const stats = emptyBaselineStats();
    const runtime = await createBaselineRuntime("memory-file", { dir, stats });
    // Session 1 on project alpha: the agent writes the file through its tool.
    const first = recorder({ writeFirst: true });
    await runSession({ runtime, mock: first, user: "Remember the region." });
    assert.ok(first.seen[0].toolNames.includes(MEMORY_FILE.tool));
    assert.equal(first.seen[0].blocks.length, 0, "an empty file loads nothing");
    assert.equal(await readFile(memoryFilePath(dir, "alpha"), "utf8"), `${FACT}\n`);
    assert.ok(
      first.seen.at(-1).blocks.some((block) => block.id === MEMORY_FILE.block),
      "the write is visible to the next turn",
    );
    // Session 2, same project: the file is loaded whole. A different project loads nothing.
    const second = recorder();
    await runSession({ runtime, mock: second, user: "What is the region?" });
    assert.ok(second.seen[0].blocks.find((block) => block.id === MEMORY_FILE.block).content.includes(FACT));
    const other = recorder();
    await runSession({ runtime, mock: other, project: "beta", user: "What is the region?" });
    assert.equal(other.seen[0].blocks.length, 0);
    assert.equal(stats.memoryFileWrites, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memory_file_arm_refuses_a_write_past_its_cap_and_keeps_the_file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-file-cap-"));
  try {
    const stats = emptyBaselineStats();
    const runtime = await createBaselineRuntime("memory-file", { dir, stats });
    const script = [{ text: "short note" }, { text: "x".repeat(MEMORY_FILE.maxChars) }, { text: "condensed", mode: "replace" }];
    const mock = recorder({ script });
    const result = await runSession({ runtime, mock, user: "Keep notes." });
    assert.equal(result.status, "completed");
    // The refused write left the first note in place until the agent condensed it.
    assert.equal(await readFile(memoryFilePath(dir, "alpha"), "utf8"), "condensed");
    assert.equal(stats.memoryFileWrites, 2);
    assert.equal(stats.memoryFileRefusals, 1);
    // The refusal reached the model as a tool result naming the limit.
    assert.ok(mock.seen.some((row) => row.text.includes("MemoryFileTooLong")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("full_history_truncates_to_the_window_keeping_the_newest_whole_exchanges", () => {
  const entries = Array.from({ length: 10 }, (_, index) => ({ text: `${index}:${"x".repeat(396)}` }));
  const { kept, dropped, tokens } = truncateHistory(entries, 450);
  assert.equal(kept.length, 4);
  assert.equal(dropped, 6);
  assert.ok(tokens <= 450);
  assert.deepEqual(
    kept.map((entry) => entry.text[0]),
    ["6", "7", "8", "9"],
  );
  assert.equal(truncateHistory(entries, 0).kept.length, 0);
  assert.equal(historyBudgetTokens(1000), Math.floor(1000 * FULL_HISTORY.share));
});

test("full_history_arm_shows_earlier_sessions_and_never_its_own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-history-"));
  try {
    const runtime = await createBaselineRuntime("full-history", { dir, windowTokens: 10_000 });
    const first = recorder();
    await runSession({ runtime, mock: first, user: `Please note ${FACT}.` });
    assert.equal(first.seen[0].blocks.length, 0, "the first session has no earlier history");
    const second = recorder();
    await runSession({ runtime, mock: second, user: "Where do we deploy?" });
    const block = second.seen[0].blocks.find((candidate) => candidate.id === FULL_HISTORY.block);
    assert.ok(block.content.includes(FACT));
    assert.ok(!block.content.includes("Where do we deploy"), "the current session is already in the request");
    assert.equal(runtime.stats.historyEntries, 2);
    // A window too small for any exchange loads nothing.
    const tiny = await createBaselineRuntime("full-history", { dir, windowTokens: 4 });
    const none = recorder();
    await runSession({ runtime: tiny, mock: none, user: "again" });
    assert.equal(none.seen[0].blocks.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!mem0Installed)(
  "mem0_arm_adds_after_every_exchange_and_retrieves_before_the_next_run_offline",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "baseline-mem0-"));
    try {
      const meter = { embeddings: { calls: 0, inputTokens: 0 }, thirdPartyErrors: 0 };
      const runtime = await createBaselineRuntime("mem0", { dir, meter, mem0: offlineMem0() });
      try {
        await runSession({ runtime, mock: recorder(), user: `Please note ${FACT}.` });
        const second = recorder();
        await runSession({ runtime, mock: second, user: "Which region do we deploy to? deploy region" });
        const block = second.seen[0].blocks.find((candidate) => candidate.id === "mem0");
        assert.ok(block?.content.includes("eu-central-7"), "Mem0's retrieval reaches the agent");
        assert.equal(runtime.stats.adds, 2);
        assert.equal(runtime.stats.addErrors, 0);
        assert.equal(runtime.stats.retrievalErrors, 0);
        assert.ok(meter.embeddings.calls > 0 && meter.embeddings.inputTokens > 0, "embeddings are metered");
        assert.equal(meter.thirdPartyErrors, 0);
      } finally {
        await runtime.close();
      }
      // The store persists in `dir`: a new runtime over the same directory (a restored snapshot) still retrieves.
      const reopened = await createBaselineRuntime("mem0", { dir, mem0: offlineMem0() });
      try {
        const later = recorder();
        await runSession({ runtime: reopened, mock: later, user: "deploy region?" });
        assert.ok(later.seen[0].blocks.find((candidate) => candidate.id === "mem0")?.content.includes("eu-central-7"));
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

test("external_baseline_arms_run_offline", async () => {
  // All three run to completion on the same two-session unit and report counts only.
  for (const arm of BASELINE_ARM_IDS) {
    if (arm === "mem0" && !mem0Installed) continue;
    const dir = await mkdtemp(join(tmpdir(), `baseline-${arm}-`));
    try {
      const runtime = await createBaselineRuntime(arm, { dir, ...(arm === "mem0" ? { mem0: offlineMem0() } : {}) });
      try {
        for (const user of ["Remember the region is eu-central-7.", "Which region?"]) {
          const result = await runSession({ runtime, mock: recorder({ writeFirst: arm === "memory-file" }), user });
          assert.equal(result.status, "completed", `${arm}: ${result.error?.message ?? ""}`);
        }
        for (const value of Object.values(runtime.stats)) assert.equal(typeof value, "number");
      } finally {
        await runtime.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("a_mem0_arm_without_its_model_or_embedder_refuses_to_start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "baseline-mem0-bad-"));
  try {
    await expect(createBaselineRuntime("mem0", { dir })).rejects.toThrow(/mem0 needs/);
    await expect(createBaselineRuntime("nope", { dir })).rejects.toThrow(/unknown arm/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session_arm_keeps_its_definition_and_is_reported_beside_memory_file", () => {
  // The owner kept `session` as defined (2026-12-02): STM on, LTM written only by the agent's tools, nothing else.
  assert.deepEqual(M3_WORK_ARMS.session, {
    enabled: true,
    stm: { model: "$worker" },
    rehearsal: false,
    // Plan 220.1 Task 12.2: scope pre-activation is now named, at the value the arm ran with (it was the default).
    ltm: { preset: "conversational", exchanges: false, delivery: { priming: { scope: true } } },
  });
  assert.deepEqual([...AGENT_MANAGED_ARMS.arms], ["session", "memory-file"]);
  assert.ok(BASELINE_ARM_IDS.includes("memory-file") && !BASELINE_ARM_IDS.includes("session"));
  assert.match(AGENT_MANAGED_ARMS.decision, /owner, 2026-12-02/);
});

// The work-outcome runner takes the arms by id and reports counts only (no memory text) beside `session`.
test("external_baseline_arms_run_on_the_work_outcome_runner_offline", async () => {
  const arms = [...BASELINE_ARM_IDS.filter((arm) => arm !== "mem0" || mem0Installed), "session"];
  const report = await runWorkOutcome({ offline: true, personaLimit: 1, arms, concurrency: 2 });
  assert.deepEqual(report.arms, arms);
  for (const arm of arms) {
    const rows = report.personas.filter((persona) => persona.arm === arm);
    assert.equal(rows.length, 2, `${arm}: one persona per family`);
    for (const persona of rows) {
      assert.equal(persona.failedSessions, 0, arm);
      if (arm === "session") assert.equal(persona.baseline, undefined);
      else assert.equal(persona.baseline.arm, arm);
    }
    assert.equal(typeof report.summary[arm].pooled.W1.mean, "number", arm);
  }
  const text = JSON.stringify(report);
  assert.ok(!text.includes("eu-central"), "no memory text in the report");
  const memoryFile = report.personas.filter((persona) => persona.arm === "memory-file");
  assert.ok(
    memoryFile.every((persona) => persona.baseline.memoryFileWrites > 0),
    "the scripted agent used its write tool",
  );
  const history = report.personas.filter((persona) => persona.arm === "full-history");
  assert.ok(history.every((persona) => persona.baseline.historyEntries > 0));
}, 300_000);

test("live_mem0_embedder_is_stopped_by_the_runner_so_the_process_can_exit", async () => {
  // Gate M-4.1 external pilot (2026-12-10): the llama-server child kept AMA-Bench's mem0 job alive after its report.
  await stopLiveMem0Embedder();
  const stops = [];
  const started = [];
  const start = (id) => () => {
    started.push(id);
    return Promise.resolve({ dims: 4, stop: () => stops.push(id) });
  };
  const first = await liveMem0Embedder(start("a"));
  expect(await liveMem0Embedder(start("b"))).toBe(first);
  await stopLiveMem0Embedder();
  await stopLiveMem0Embedder();
  expect(stops).toEqual(["a"]);
  await liveMem0Embedder(start("c"));
  await stopLiveMem0Embedder();
  expect(started).toEqual(["a", "c"]);
  expect(stops).toEqual(["a", "c"]);
  // A start that failed has nothing to stop.
  await liveMem0Embedder(() => Promise.reject(new Error("no gpu"))).catch(() => {});
  await stopLiveMem0Embedder();
  expect(stops).toEqual(["a", "c"]);
});
