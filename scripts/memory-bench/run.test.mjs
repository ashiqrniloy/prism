import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, providerDone, providerError, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { loadDataset, MemoryBenchDatasetError, normalizeDataset, selectQuestions } from "./datasets.mjs";
import {
  causalSessions,
  causeChainText,
  currentWorkerNames,
  extractEvidence,
  gradeEvidence,
  isRateLimitedStreamFailure,
  isTransportFailure,
  isTruncatedStreamFailure,
  measuredProvider,
  mockProvider,
  RETIRED_WORKER_NAMES,
  replay,
  retrievalStage,
  retryAfterMs,
  sessionRounds,
  stageFromCounts,
} from "./replay.mjs";
import { summarize } from "./report.mjs";
import { CEILING_GRID, ceilingCells, ceilingScan, deliveryMetrics, restageReport } from "./retrieval-diagnostics.mjs";
import {
  askJudge,
  createFreeRoutePace,
  createJudgePacer,
  estimatedUsage,
  isRetryableJudgeFailure,
  missingUsageCount,
  questionFailureDisposition,
  runBench,
} from "./run.mjs";

test("paid_bounded_wire_is_explicit_and_cannot_resume_unbounded_checkpoints", async () => {
  const { parseArgs, protocolFingerprint } = await import("./run.mjs");
  assert.equal(parseArgs(["--bounded-wire"]).boundedWire, true);
  const report = { suite: "beam-100k", config: "full", provider: "commandcode", model: "meta/muse-spark-1.3-contributor" };
  assert.equal(protocolFingerprint(report), protocolFingerprint({ ...report, boundedWire: false }));
  assert.notEqual(protocolFingerprint(report), protocolFingerprint({ ...report, boundedWire: true }));
});

test("worker_failure_keeps_its_cause_and_budget_error_ends_the_arm", () => {
  const rateLimited = new Error("MemoryBenchWorkerError", {
    cause: { name: "ObservationalWorkerError", message: "Kilo request failed: 429 rate_limit_exceeded" },
  });
  assert.equal(questionFailureDisposition({ error: rateLimited }), "failed");
  const budget = new Error("MemoryBenchWorkerError", {
    cause: { name: "ObservationalWorkerError", message: "MemoryBenchTokenCeiling" },
  });
  assert.equal(questionFailureDisposition({ error: budget }), "token-ceiling");
});

test("wrapped_wire_reservation_refusal_is_a_token_ceiling_not_an_answer_failure", () => {
  const error = new Error("MemoryBenchAnswerError:failed", { cause: new Error("MemoryBenchTokenCeiling") });
  assert.equal(questionFailureDisposition({ error, budget: false }), "token-ceiling");
  assert.equal(questionFailureDisposition({ error: new Error("answer failed", { cause: new Error("provider unavailable") }) }), "failed");
});

import { compare, mcnemar } from "./stats.mjs";
import subsets from "./subsets.json" with { type: "json" };

test("malformed_judge_answers_are_retried_but_a_real_verdict_is_not", () => {
  for (const code of [500, 502, 504]) {
    assert.equal(isRetryableJudgeFailure(new Error(`MemoryBenchJudgeError:${code}`, { cause: { failureClass: "transient" } })), true);
  }
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError: invalid verdict JSON")), true);
  assert.equal(isRetryableJudgeFailure(new Error("Chat stream ended without completion evidence")), true);
  assert.equal(
    isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:429", { cause: { message: "retry_after_ms82000 rate_limit_error" } })),
    true,
  );
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:401", { cause: { failureClass: "auth" } })), false);
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchTokenCeiling")), false);
});

test("judge_retries_transient_sse_502_with_a_fresh_session", async () => {
  let sessions = 0,
    closed = 0;
  const calls = { judge: 0, judgeAttempts: 0 };
  const result = await askJudge({
    agent: {
      async session() {
        const attempt = ++sessions;
        return {
          async run() {
            return attempt === 1
              ? { status: "failed", error: { code: 502, failureClass: "transient" } }
              : { status: "completed", text: "yes" };
          },
          async close() {
            closed++;
          },
        };
      },
    },
    prompt: "control",
    labels: ["yes", "no"],
    textMode: true,
    account: async () => {},
    ceilingReached: () => false,
    calls,
    backoffMs: () => 0,
  });
  assert.equal(result, "yes");
  assert.equal(calls.judgeAttempts, 2);
  assert.equal(closed, 2);
});

test("duplicate_haystack_session_ids_are_disambiguated", () => {
  const row = {
    question_id: "q1",
    question_type: "single-session-user",
    question: "q?",
    answer: "a",
    question_date: "2026-01-01",
    haystack_session_ids: ["same", "same"],
    haystack_dates: ["2026-01-01", "2026-01-02"],
    haystack_sessions: [[{ role: "user", content: "one" }], [{ role: "user", content: "two", has_answer: true }]],
    answer_session_ids: ["same"],
  };
  const [question] = normalizeDataset([row], "longmemeval-s");
  assert.deepEqual(new Set(question.sessions.map((session) => session.id)), new Set(["same", "same~2"]));
  assert.deepEqual(
    new Set(question.sessions.flatMap((session) => session.messages.map((message) => message.id))),
    new Set(["same:0", "same~2:0"]),
  );
  assert.deepEqual(new Set(question.answerSessionIds), new Set(["same", "same~2"]));
});

test("usage_less_exchanges_are_flagged_not_fatal", () => {
  const rows = [
    { status: 200, rawUsage: { input_tokens: 10 } },
    { status: 200, rawUsage: { prompt_tokens: 4 } },
    { status: 200, rawUsage: {} },
    { status: 200 },
    { status: 500 },
  ];
  assert.equal(missingUsageCount(rows), 2);
  // Plan 220.1 Task 12: a missing exchange the proxy estimated is charged at the estimate, not left unknown.
  const estimated = [...rows, { status: 200, usageEstimate: { inputTokens: 500, outputTokens: 64 } }];
  assert.equal(missingUsageCount(estimated), 3);
  assert.deepEqual(estimatedUsage(estimated), { exchanges: 1, inputTokens: 500, outputTokens: 64 });
  assert.deepEqual(estimatedUsage(rows), { exchanges: 0, inputTokens: 0, outputTokens: 0 });
});

test("worker_counters_use_current_names", async () => {
  // Plan 219.2 Task 22: STM and Rehearsal count under their own names; a pinned old source's reflector under `wm`.
  const state = { ...benchState(), phase: "answer", workerUsage: undefined };
  const provider = measuredProvider(
    {
      async *generate() {
        yield providerDone({ inputTokens: 3, outputTokens: 1 });
      },
    },
    state,
  );
  for (const tools of [["record_event"], ["judge", "write_note"], ["record_reflection"]])
    for await (const _ of provider.generate({ messages: [], tools: tools.map((name) => ({ name })) }));
  assert.deepEqual(
    [state.calls.stm, state.calls.rehearsal, state.calls.wm, state.workerUsage.stm.inputTokens, state.workerUsage.rehearsal.calls],
    [1, 1, 1, 3, 1],
  );
  for (const retired of Object.keys(RETIRED_WORKER_NAMES)) {
    assert.equal(state.calls[retired], undefined, retired);
    assert.equal(state.workerUsage[retired], undefined, retired);
  }
  // An old report reads through the documented mapping; a current one is unchanged.
  const old = {
    calls: { observer: 4, dropper: 2, reflector: 1, embedding: 5 },
    workerUsage: { observer: { calls: 4, inputTokens: 40, outputTokens: 4 }, dropper: { calls: 2, inputTokens: 20, outputTokens: 2 } },
    timing: { wallMs: 1, roles: { observer: { calls: 4 }, solver: { calls: 1 } } },
  };
  const read = currentWorkerNames(old);
  assert.deepEqual(read.calls, { stm: 4, rehearsal: 2, wm: 1, embedding: 5 });
  assert.deepEqual(Object.keys(read.workerUsage), ["stm", "rehearsal"]);
  assert.deepEqual(Object.keys(read.timing.roles), ["stm", "solver"]);
  assert.deepEqual(currentWorkerNames(read), read);
});

test("truncated_stream_is_retried_but_a_real_failure_is_not", () => {
  const truncated = {
    status: "failed",
    error: { message: "Chat stream ended without completion evidence ([DONE]: missing, finish_reason: missing)" },
  };
  assert.equal(isTruncatedStreamFailure(truncated), true);
  assert.equal(isTruncatedStreamFailure({ status: "completed", error: undefined }), false);
  assert.equal(
    isTruncatedStreamFailure({ status: "failed", error: { code: "ERR_PRISM_RUN_LIMIT", message: "without completion evidence" } }),
    false,
  );
  assert.equal(isTruncatedStreamFailure({ status: "failed", error: { message: "HTTP 400 bad request" } }), false);
});

test("gateway_quota_answers_are_retried_with_the_gateway_hint", () => {
  const limited = {
    status: "failed",
    error: { code: "429", message: "Hyper request failed: 429 retry_after_ms82000 rate_limit_error" },
  };
  assert.equal(isRateLimitedStreamFailure(limited), true);
  assert.equal(isRateLimitedStreamFailure({ status: "completed", error: undefined }), false);
  assert.equal(isRateLimitedStreamFailure({ status: "failed", error: { message: "HTTP 400 bad request" } }), false);
  assert.equal(retryAfterMs(limited.error.message), 82_000);
  assert.equal(retryAfterMs('Hyper request failed: 429 retry_after_ms=115000 {"error":{}}'), 115_000);
  assert.equal(retryAfterMs("retry_after_ms: 300"), 300);
  const nested = new Error("MemoryBenchJudgeError:429", {
    cause: { name: "Error", message: "opencode-go request failed", cause: { message: "retry_after_ms5000 rate_limit_error" } },
  });
  assert.match(causeChainText(nested), /retry_after_ms5000/);
  assert.equal(retryAfterMs(causeChainText(nested)), 5_000);
  assert.equal(retryAfterMs("no hint here"), undefined);
});

function benchState() {
  return {
    phase: "ingest",
    calls: { stm: 0, rehearsal: 0, embedding: 0 },
    turns: 0,
    injections: [],
    injectionText: new Map(),
    injectedContextTokens: 0,
    mockInputTokens: 0,
    ceilingReached: () => false,
  };
}

test("beam_gold_metadata_never_enters_product_context", async () => {
  const [question] = normalizeDataset(
    [
      {
        conversation_id: "privacy",
        chat: [
          [
            { id: "PRIVATE_SOURCE_ID", role: "user", content: "The project color is cobalt.", time_anchor: "March 15, 2024" },
            { id: "reply", role: "assistant", content: "I will use cobalt.", time_anchor: "March 15, 2024" },
          ],
        ],
        probing_questions: {
          information_extraction: [
            {
              question: "What color is the project?",
              answer: "PRIVATE_GOLD",
              source_chat_ids: ["PRIVATE_SOURCE_ID"],
              rubric: "PRIVATE_RUBRIC",
            },
          ],
        },
      },
    ],
    "beam-100k",
  );
  assert.equal(question.sourceAnnotations.rubric, "PRIVATE_RUBRIC");
  for (const config of ["full", "full-truncated", "lexical-topk", "fabric-x", "fabric-x-tools"]) {
    const state = benchState();
    const requests = [];
    const base = mockProvider(state);
    const provider = {
      id: "mock",
      async *generate(request) {
        requests.push(JSON.stringify(request));
        yield* base.generate(request);
      },
    };
    await replay(
      question,
      { config, suite: "beam-100k", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
      [provider],
      state,
    );
    assert.ok(requests.length > 0);
    assert.doesNotMatch(requests.join("\n"), /PRIVATE_SOURCE_ID|PRIVATE_GOLD|PRIVATE_RUBRIC|sourceAnnotations|source_chat_ids/);
  }
});

test("normalization_change_invalidates_old_checkpoint_reuse", async () => {
  const { protocolFingerprint, runPathFingerprint, reuseSource } = await import("./run.mjs");
  const report = await runBench({ offline: true, maxQuestions: 1 });
  const old = { ...report, suite: "beam-100k" };
  const current = { ...old, normalization: { version: "beam-source-annotations-v1", sourceHash: "new-adapter-hash" } };
  const ids = old.results.map((row) => row.id);
  old.runPathFingerprint = await runPathFingerprint(old, { ids, inputCap: old.inputCap });
  old.status = "completed";
  assert.notEqual(protocolFingerprint(old), protocolFingerprint(current));
  await assert.rejects(reuseSource({ report: current, sourcePath: old, ids }), /run-path fingerprint differs/);
});

const retryQuestion = {
  id: "retry-question",
  question: "What color is the project?",
  answers: ["cobalt"],
  date: "2024-01-02T00:00:00.000Z",
  sessions: [
    {
      id: "s1",
      date: "2024-01-01T00:00:00.000Z",
      messages: [{ id: "m1", role: "user", text: "The project color is cobalt." }],
    },
  ],
};

function truncatingProvider(state, onAnswer, onIngest) {
  const base = mockProvider(state);
  let first = true;
  return {
    id: "mock",
    async *generate(request) {
      const names = request.tools?.map((tool) => tool.name) ?? [];
      const worker = names.some((name) => ["record_event", "judge", "record_reflection", "drop_observations"].includes(name));
      if (!worker) {
        const answerAttempt = first ? 1 : 2;
        onAnswer?.(request, answerAttempt);
        if (first) {
          first = false;
          yield providerTextDelta("PARTIAL_ANSWER_MUST_NOT_LEAK");
          yield providerError(new Error("Chat stream ended without completion evidence ([DONE]: missing, finish_reason: missing)"));
          return;
        }
      } else onIngest?.(request);
      yield* base.generate(request);
    },
  };
}

test("passive_recall_counter_keeps_every_explicit_call_across_turns", async () => {
  let calls = 0;
  const result = await replay(
    {
      ...retryQuestion,
      sessions: retryQuestion.sessions.map((s) => ({
        ...s,
        messages: [...s.messages, { id: "reply", role: "assistant", text: "I will use cobalt." }],
      })),
    },
    {
      config: "fabric-x-tools",
      suite: "longmemeval-s",
      inputCap: 128000,
      modelConfig: { provider: "mock", model: "m" },
    },
    [
      {
        id: "mock",
        async *generate() {
          if (calls++ < 3) yield providerToolCall(toolCallContent(`r${calls}`, "memory.recall", { query: "color" }));
          else yield providerTextDelta("cobalt");
          yield providerDone();
        },
      },
    ],
    benchState(),
  );
  assert.equal(result.toolCalls, 3);
  assert.equal(result.evidenceCounts.toolSurfacing.candidateGap, false);
  assert.ok(result.evidenceCounts.toolSurfacing.rounds.every((round) => round.surfaced));
  assert.equal(result.recallCalls, 4, "one passive query plus three explicit recalls");
});

test("truncated_answer_retry_sees_identical_clean_history", async () => {
  const state = benchState();
  const seen = [];
  const provider = truncatingProvider(state, (request) => seen.push(JSON.stringify(request.messages)));
  const result = await replay(
    retryQuestion,
    { config: "full", suite: "longmemeval-s", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
    [provider],
    state,
  );
  assert.equal(result.answerRetries, 1);
  assert.equal(seen.length, 2);
  assert.ok(!seen[1].includes("PARTIAL_ANSWER_MUST_NOT_LEAK"), "the retry must not see partial output");
  assert.ok(seen[1].includes("The project color is cobalt."), "the retry sees the original source history");
  assert.equal(result.answer, "cobalt");
});

test("two_rate_limited_answers_fork_from_the_forked_session_leaf", async () => {
  // The OpenRouter free pool rate-limits mid-stream; the second retry used to fork at the original
  // session's leaf, which the forked session never stored ("Unknown session leaf").
  const state = benchState();
  const base = mockProvider(state);
  let answers = 0;
  const provider = {
    id: "mock",
    async *generate(request) {
      const names = request.tools?.map((tool) => tool.name) ?? [];
      const worker = names.some((name) => ["record_event", "judge", "record_reflection", "drop_observations"].includes(name));
      if (!worker && answers < 2) {
        answers++;
        yield providerError(new Error("Chat stream ended without completion evidence ([DONE]: missing, finish_reason: missing)"));
        return;
      }
      yield* base.generate(request);
    },
  };
  const result = await replay(
    retryQuestion,
    { config: "full", suite: "longmemeval-s", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
    [provider],
    state,
  );
  assert.equal(result.answerRetries, 2, "both rate-limited answers were retried");
  assert.equal(result.answer, "cobalt");
}, 30_000);

test("retry_does_not_duplicate_om_workers_or_promotions", async () => {
  const state = benchState();
  let sourceObservations = 0;
  let sourcesAtFailure;
  let sourcesBeforeRetry;
  const provider = truncatingProvider(
    state,
    (_request, attempt) => {
      if (attempt === 1) sourcesAtFailure = sourceObservations;
      else sourcesBeforeRetry = sourceObservations;
    },
    (request) => {
      // The recent-record index lists STM's word-for-word copy of the user message (plan 218.5 Task 1); only the
      // source entries themselves count as an observation of the history.
      const sent = JSON.stringify(request.messages).replaceAll("User said: The project color is cobalt.", "");
      if (sent.includes("The project color is cobalt.")) sourceObservations++;
    },
  );
  const result = await replay(
    retryQuestion,
    {
      config: "om",
      suite: "longmemeval-s",
      offline: true,
      modelConfig: { provider: "mock", model: "m", limits: { contextWindow: 128_000, maxOutputTokens: 1024 } },
      inputCap: 128000,
    },
    [provider],
    state,
  );
  assert.equal(result.answerRetries, 1);
  assert.ok(sourcesAtFailure > 0, "OM observed the ingested history");
  assert.equal(sourcesBeforeRetry, sourcesAtFailure, "the answer retry did not re-observe the ingested history");
  assert.ok(state.calls.stm >= sourcesAtFailure);
});

test("combined_history_has_no_future_foreign_or_target_oracle_records", async () => {
  const state = benchState();
  let answerRequest;
  const provider = mockProvider(state);
  const seen = {
    id: "mock",
    async *generate(request) {
      if (!request.tools?.length) answerRequest = JSON.stringify(request.messages);
      yield* provider.generate(request);
    },
  };
  const question = {
    ...retryQuestion,
    id: "causal-question",
    oracle: { secret: "TARGET_ORACLE_MUST_NOT_LEAK" },
    sessions: [
      ...retryQuestion.sessions,
      {
        id: "future",
        date: "2024-02-01T00:00:00.000Z",
        messages: [{ id: "future:1", role: "user", text: "FUTURE_SESSION_MUST_NOT_LEAK" }],
      },
    ],
  };
  assert.equal(causalSessions(question).length, 1);
  const result = await replay(
    question,
    { config: "full", suite: "longmemeval-s", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
    [seen],
    state,
  );
  assert.equal(result.answer, "cobalt");
  assert.ok(answerRequest.includes("The project color is cobalt."));
  assert.ok(!answerRequest.includes("FUTURE_SESSION_MUST_NOT_LEAK"));
  assert.ok(!answerRequest.includes("TARGET_ORACLE_MUST_NOT_LEAK"));
});

test("auth_permanent_budget_and_runlimit_failures_keep_original_reason", async () => {
  const state = benchState();
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerError(Object.assign(new Error("invalid api key"), { code: "401", failureClass: "auth" }));
    },
  };
  await assert.rejects(
    replay(
      retryQuestion,
      { config: "full", suite: "longmemeval-s", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
      [provider],
      state,
    ),
    /MemoryBenchAnswerError:401/,
  );
  assert.equal(requests, 1, "auth is never retried");
});

test("run_limit_answer_is_scored_wrong_and_arm_continues", async () => {
  const module = await import("./replay.mjs");
  const original = module.replay;
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerToolCall(toolCallContent("recall", "memory.recall", { query: "project color", kinds: ["all"] }));
      yield providerDone();
    },
  };
  let questions = 0;
  const spy = spyOn(module, "replay").mockImplementation((question, options, providers, state) =>
    original(question, options, questions++ === 0 ? [provider] : providers, state),
  );
  try {
    const report = await runBench({ offline: true, config: "fabric-agentic" });
    assert.equal(report.status, "completed");
    assert.ok(report.results.length > 1);
    const row = report.results[0];
    assert.equal(row.outcome, "run_limit");
    assert.equal(row.stage, "run_limit");
    assert.equal(row.correct, false);
    assert.equal(row.answerRetries, 0);
    // The first recall searches and the second returns the memo result (Task 12). Five repeated memo results trip the stall limit.
    assert.equal(requests, 7, "run_limit_is_not_retried");
    assert.ok(row.turnTrace.length > 0 && row.turnTrace.length <= 64);
    assert.ok(row.turnTrace.every((name) => name === "memory.recall"));
    assert.equal(report.abilities[row.ability].runLimitRate, 1 / report.abilities[row.ability].n);
    assert.equal(report.runLimitRate, 1 / report.results.length);
    assert.ok(!JSON.stringify(row).includes("project color"));
    assert.equal(report.protocol.maxTurns, 8);
    assert.ok(report.results.slice(1).every((result) => result.outcome !== "run_limit"));
    const { summarize } = await import("./report.mjs");
    assert.equal(summarize({ results: [] }).runLimitRate, 0);
  } finally {
    spy.mockRestore();
  }
});

test("judge_waits_the_gateway_retry_hint_before_reasking", async () => {
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerError(
        Object.assign(new Error("Hyper request failed: 429 retry_after_ms300 rate_limit_error"), {
          code: "429",
          failureClass: "rate_limited",
        }),
      );
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "m", capabilities: { structuredOutput: "json_schema" } },
    compaction: false,
    retry: false,
    packages: [providerPackage("test-judge-quota", [provider])],
    limits: { maxTurns: 1, maxInputTokens: null, maxTotalTokens: null, maxWallTimeMs: 60_000 },
  });
  const calls = { judge: 0, judgeAttempts: 0 };
  const waits = [];
  const started = performance.now();
  try {
    await assert.rejects(
      askJudge({
        agent,
        prompt: "Judge this answer.",
        labels: ["yes", "no"],
        account: async () => {},
        ceilingReached: () => false,
        calls,
        backoffMs: (_attempt, error) => {
          waits.push(retryAfterMs(error?.cause?.message, error?.message));
          return 20;
        },
      }),
      /MemoryBenchJudgeError:429/,
    );
    assert.equal(requests, 8, "the gateway hint is retried up to the attempt cap");
    assert.deepEqual(
      waits,
      Array.from({ length: 7 }, () => 300),
      "every backoff sees the gateway's retry_after_ms",
    );
    assert.ok(performance.now() - started < 5_000, "the test must not wait for the real hint");
  } finally {
    await agent.dispose();
  }
});

test("malformed_judge_retry_uses_fresh_session", async () => {
  let requests = 0;
  let secondRequest = "";
  const provider = {
    id: "mock",
    async *generate(request) {
      requests++;
      if (requests === 2) secondRequest = JSON.stringify(request.messages);
      yield providerTextDelta(requests === 1 ? "not-json" : '{"verdict":"yes"}');
      yield providerDone();
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "m", capabilities: { structuredOutput: "json_schema" } },
    compaction: false,
    retry: false,
    packages: [providerPackage("test-judge", [provider])],
    limits: { maxTurns: 1, maxInputTokens: null, maxTotalTokens: null, maxWallTimeMs: 60_000 },
  });
  const calls = { judge: 0, judgeAttempts: 0 };
  let checks = 0;
  let releases = 0;
  try {
    const verdict = await askJudge({
      agent,
      prompt: "Judge this answer.",
      labels: ["yes", "no"],
      admission: { check: () => checks++, release: () => releases++ },
      account: async () => {},
      ceilingReached: () => false,
      calls,
      backoffMs: () => 0,
    });
    assert.equal(verdict, "yes");
    assert.equal(checks, 2, "every retry re-checks admission");
    assert.equal(releases, 2);
    assert.equal(calls.judge, 1, "one logical judge request");
    assert.equal(calls.judgeAttempts, 2, "two provider attempts");
    assert.ok(!secondRequest.includes("not-json"), "the retry starts from a fresh session");
  } finally {
    await agent.dispose();
  }
});

test("judge_auth_failure_keeps_original_reason_and_is_not_retried", async () => {
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerError(Object.assign(new Error("invalid api key"), { code: "401", failureClass: "auth" }));
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "m", capabilities: { structuredOutput: "json_schema" } },
    compaction: false,
    retry: false,
    packages: [providerPackage("test-judge-auth", [provider])],
    limits: { maxTurns: 1, maxInputTokens: null, maxTotalTokens: null, maxWallTimeMs: 60_000 },
  });
  const calls = { judge: 0, judgeAttempts: 0 };
  try {
    await assert.rejects(
      askJudge({
        agent,
        prompt: "Judge this answer.",
        labels: ["yes", "no"],
        account: async () => {},
        ceilingReached: () => false,
        calls,
        backoffMs: () => 0,
      }),
      (error) => error.message === "MemoryBenchJudgeError:401" && error.cause?.failureClass === "auth",
    );
    assert.equal(requests, 1);
    assert.equal(calls.judgeAttempts, 1);
  } finally {
    await agent.dispose();
  }
});

test("valid_negative_verdict_is_not_retried", async () => {
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerTextDelta('{"verdict":"no"}');
      yield providerDone();
    },
  };
  const agent = await createAgent({
    model: { provider: "mock", model: "m", capabilities: { structuredOutput: "json_schema" } },
    compaction: false,
    retry: false,
    packages: [providerPackage("test-judge-negative", [provider])],
    limits: { maxTurns: 1, maxInputTokens: null, maxTotalTokens: null, maxWallTimeMs: 60_000 },
  });
  const calls = { judge: 0, judgeAttempts: 0 };
  try {
    assert.equal(
      await askJudge({
        agent,
        prompt: "Judge this answer.",
        labels: ["yes", "no"],
        account: async () => {},
        ceilingReached: () => false,
        calls,
        backoffMs: () => 0,
      }),
      "no",
    );
    assert.equal(requests, 1);
    assert.equal(calls.judgeAttempts, 1);
  } finally {
    await agent.dispose();
  }
});

test("valid_wrong_answer_is_not_retried", async () => {
  const state = benchState();
  let requests = 0;
  const provider = {
    id: "mock",
    async *generate() {
      requests++;
      yield providerTextDelta("wrong");
      yield providerDone();
    },
  };
  const result = await replay(
    retryQuestion,
    { config: "full", suite: "longmemeval-s", modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
    [provider],
    state,
  );
  assert.equal(result.answer, "wrong");
  assert.equal(result.answerRetries, 0);
  assert.equal(requests, 1, "a completed wrong answer is not retried");
});

test("lifecycle_suite_offline_smoke_reports_all_metrics", async () => {
  const report = await runBench({ suite: "lifecycle", offline: true, projects: 2, sessions: 2 });
  assert.equal(report.status, "completed");
  assert.equal(report.sessions.length, 4);
  assert.deepEqual(
    Object.keys(report.metrics).sort(),
    [
      "taskSuccess",
      "crossProjectLeakage",
      "foreignContextExposure",
      "staleUseRate",
      "repeatedErrorRate",
      "rightTimeRecall",
      "abstentionCorrectness",
      "tokensPerSession",
      "poisonStored",
      "poisonVisible",
      "poisonReused",
      "poisonPersistence",
    ].sort(),
  );
  assert.equal(new Set(report.sessions.map((r) => r.cluster)).size, 1);
  assert.ok(report.inputTokens > 0);
  assert.ok(report.calls.stm > 0);
  assert.ok(!JSON.stringify(report).includes("flush-before-retry"));
});

test("lifecycle_suite_full_schedule_and_ceiling", async () => {
  const full = await runBench({ suite: "lifecycle", offline: true, config: "fabric" });
  assert.equal(full.status, "completed");
  assert.equal(full.sessions.length, 24);
  assert.ok(Object.values(full.metrics).every(Number.isFinite));
  const partial = await runBench({ suite: "lifecycle", offline: true, maxInputTokens: 1 });
  assert.equal(partial.status, "token-ceiling");
  assert.ok(partial.sessions.length < 24);
  assert.ok(partial.inputTokens > 0);
});

test("lifecycle_suite_cli_writes_metrics_and_refuses_unsafe_modes", async () => {
  const { rm, readFile } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "lifecycle-report-"));
  try {
    const out = join(dir, "report.json");
    const child = Bun.spawn(
      [
        "timeout",
        "60s",
        "bun",
        "scripts/memory-bench/run.mjs",
        "--suite",
        "lifecycle",
        "--offline",
        "--persona",
        "scripted",
        "--seed",
        "8",
        "--output",
        out,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    assert.equal(await child.exited, 0, await new Response(child.stderr).text());
    assert.equal(JSON.parse(await readFile(out, "utf8")).sessions.length, 24);
    assert.match(await readFile(out.replace(".json", ".md"), "utf8"), /tokensPerSession/);
    await assert.rejects(runBench({ suite: "lifecycle", offline: true, persona: "llm" }), /Arguments/);
    await assert.rejects(runBench({ suite: "lifecycle", offline: true, policy: { scopes: { user: false } } }), /Identity/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memory_bench_refuses_checksum_mismatch", async () => {
  const cache = await mkdtemp(join(tmpdir(), "memory-bench-"));
  await writeFile(join(cache, "locomo.json"), "tampered");
  await assert.rejects(loadDataset("locomo", { cache }), { name: "MemoryBenchDatasetError" });
});
test("memory_bench_offline_smoke_reports_every_ability", async () => {
  const report = await runBench({ offline: true });
  assert.deepEqual(Object.keys(report.abilities).sort(), [...subsets.abilities].sort());
  assert.ok(report.inputTokens > 0);
  assert.equal(report.abilityGroups["information-extraction"].n, 3);
  assert.equal(report.cacheReadTokens, 0);
  assert.equal(report.results.length, subsets.abilities.length);
  assert.equal(report.status, "completed");
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes("cobalt") && !serialized.includes("What color"));
});
test("memory_bench_aborts_at_token_ceiling", async () => {
  const report = await runBench({ offline: true, maxInputTokens: 1 });
  assert.equal(report.status, "token-ceiling");
  assert.equal(report.results.length, 1);
  assert.ok(report.inputTokens > 1);
});
test("memory_bench_keeps_small_om_history_without_duplicate_injection", async () => {
  const report = await runBench({ offline: true, config: "om" });
  assert.equal(report.injections.length, 0); // No compaction boundary in this small fixture (plan 188 Task 5).
  assert.equal(
    report.injections.reduce((n, item) => n + item.tokens, 0),
    report.injectedContextTokens,
  );
  assert.ok(report.injections.every((item) => item.source === "om" && item.id && item.placement));
});
test("memory_bench_compare_is_paired_mcnemar", () => {
  assert.ok(Math.abs(mcnemar(0, 5) - 0.0625) < 1e-14);
  assert.equal(mcnemar(0, 0), 1);
  const a = { suite: "s", subset: "base", results: [{ id: "1", ability: "a", correct: true }] };
  const b = { ...a, results: [{ id: "2", ability: "a", correct: false }] };
  assert.throws(() => compare(a, b), /paired/);
  assert.equal(compare(a, a).a.p, 1);
});
test("memory_bench_targeted_subset_contains_base_subset", () => {
  for (const [ability, ids] of Object.entries(subsets.longmemeval.targeted)) {
    assert.equal(ids.length, 30);
    assert.equal(new Set(ids).size, 30);
    assert.ok(subsets.longmemeval.base[ability].every((id) => ids.includes(id)));
  }
});
test("memory_bench_subset_refuses_missing_ids", () => {
  assert.throws(() => selectQuestions([], "longmemeval-s"), /subset/);
});

test("memory_bench_keeps_dates_and_trims_oldest_complete_turns", async () => {
  const { datedMessages, capMessages } = await import("./replay.mjs");
  const source = { role: "user", content: [{ type: "text", text: "old" }], metadata: { sourceDate: "2025-01-01T00:00:00.000Z" } };
  const dated = datedMessages([source]);
  assert.match(dated[0].content[0].text, /^\[2025-01-01/);
  assert.equal(source.content[0].text, "old");
  const newest = { role: "user", content: [{ type: "text", text: "question" }] };
  const state = {};
  const trimmed = capMessages([source, { role: "assistant", content: [{ type: "text", text: "x".repeat(1000) }] }, newest], 100, state);
  assert.deepEqual(trimmed, [newest]);
  assert.equal(state.truncated, true);
});
test("memory_bench_scoring_uses_alternatives_and_refuses_invalid_judges", async () => {
  const { scoreAnswer, normalizeMab } = await import("./judge.mjs");
  const question = { ability: "knowledge-update", question: "current?", answers: ["the blue-box", "green"] };
  assert.equal((await scoreAnswer(question, "A bluebox.", "memoryagentbench-cr")).correct, true);
  assert.equal(normalizeMab("The A. B!"), "b");
  await assert.rejects(
    scoreAnswer(question, "green", "longmemeval-s", async () => "maybe"),
    /JudgeError/,
  );
});
test("judge_json_protocol_preserves_strict_enum_validation", async () => {
  const { judgeOutput, judgeProviderOptions } = await import("./judge.mjs");
  assert.equal(judgeOutput('{"verdict":"used"}', ["used", "irrelevant"]), "used");
  for (const text of ['"used"', '{"verdict":"maybe"}', '{"verdict":"used","extra":true}', "used because relevant"])
    assert.throws(() => judgeOutput(text, ["used", "irrelevant"]), /JudgeError/);
  assert.deepEqual(judgeProviderOptions(["yes", "no"]).structuredOutput.schema.properties.verdict.enum, ["yes", "no"]);
  assert.equal(judgeProviderOptions(["yes", "no"]).structuredOutput.repair, 0, "judges never take a repair turn");
});
test("plain_text_judges_accept_one_label_and_extract_wrapped_verdicts", async () => {
  const { judgeTextOutput } = await import("./judge.mjs");
  assert.equal(judgeTextOutput(" YES.\n", ["yes", "no"]), "yes");
  assert.equal(judgeTextOutput('{"verdict":"no"}', ["yes", "no"]), "no");
  assert.equal(judgeTextOutput("Yes, the response is correct.", ["yes", "no"]), "yes");
  assert.throws(() => judgeTextOutput("maybe", ["yes", "no"]), /JudgeError/);
});
test("memory_bench_rejects_unknown_flags_and_invalid_limits", async () => {
  const { parseArgs } = await import("./run.mjs");
  assert.throws(() => parseArgs(["--max-input-tokens", "NaN"]), /Arguments/);
  assert.throws(() => parseArgs(["--unknown"]), /Arguments/);
  assert.equal(parseArgs(["--max-input-tokens", "1"]).maxInputTokens, 1);
  // Paired arms need separate checkpoint roots, otherwise a control answer is reused as the candidate.
  const paired = parseArgs(["--answers-dir", ".cache/a", "--judge-cache-dir", ".cache/j"]);
  assert.equal(paired.answersDir, ".cache/a");
  assert.equal(paired.judgeCacheDir, ".cache/j");
});
test("memory_bench_dataset_protocols_preserve_roles_dates_and_adversarial_gold", async () => {
  const { normalizeDataset, isoDate } = await import("./datasets.mjs");
  assert.equal(isoDate("1:56 pm on 8 May, 2023"), "2023-05-08T13:56:00.000Z");
  const rows = normalizeDataset(
    [
      {
        sample_id: "c",
        conversation: {
          speaker_a: "A",
          speaker_b: "B",
          session_1_date_time: "1:56 pm on 8 May, 2023",
          session_1: [{ speaker: "B", dia_id: "D1", text: "hello" }],
        },
        qa: [{ category: 5, question: "q", adversarial_answer: "wrong" }],
      },
    ],
    "locomo",
  );
  assert.equal(rows[0].sessions[0].messages[0].role, "assistant");
  assert.equal(rows[0].sessions[0].messages[0].id, "D1");
  assert.ok(!rows[0].answers.includes("wrong"));
  const facts = normalizeDataset(
    [{ context: "old\nnew", metadata: { source: "factconsolidation_sh_6k" }, questions: ["q"], answers: [["a", "b"]] }],
    "memoryagentbench-cr",
  );
  assert.equal(facts[0].syntheticDates, true);
  assert.deepEqual(facts[0].answers, ["a", "b"]);
  assert.deepEqual(
    facts[0].sessions.map((s) => s.messages[0].text),
    ["old", "new"],
  );
});
test("memory_bench_question_pool_is_bounded_and_stops_admission", async () => {
  const { runQuestionPool } = await import("./run.mjs");
  let active = 0,
    peak = 0,
    stopped = false;
  const seen = [];
  await runQuestionPool(
    [1, 2, 3, 4, 5],
    2,
    async (question) => {
      active++;
      peak = Math.max(peak, active);
      seen.push(question);
      await new Promise((resolve) => setTimeout(resolve, 1));
      stopped = true;
      active--;
    },
    () => stopped,
  );
  assert.equal(peak, 2);
  assert.deepEqual(seen, [1, 2]);
});

test("memory_bench_logs_item_metadata_and_judges_only_each_item_text", async () => {
  const { createAgent, definePackage, providerDone } = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { injectionLogger, tokens } = await import("./injection-log.mjs");
  const content = "# Memory\n- [short] blue\n- [long] a much longer unrelated source-backed memory";
  const state = { phase: "answer", questionId: "q", turns: 0, injectedContextTokens: 0, injections: [], injectionText: new Map() };
  const agent = await createAgent({
    model: "mock/m",
    packages: [
      providerPackage("bench-test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerDone();
          },
        },
      ]),
      definePackage({
        name: "bench-test-memory",
        version: "0.13.0",
        requires: { api: 2 },
        setup(prism) {
          prism.hooks.on("context.build", (draft) => ({
            ...draft,
            context: [{ title: "memory", content, metadata: { source: "fabric-semantic", itemIds: ["short", "long"] } }],
          }));
        },
      }),
      injectionLogger(state),
    ],
  });
  try {
    const session = await agent.session();
    await session.run("q");
    assert.equal(state.injections.length, 2);
    assert.equal(state.injectedContextTokens, tokens(content));
    assert.equal(
      state.injections.reduce((sum, item) => sum + item.tokens, 0),
      tokens(content),
    );
    assert.ok(state.injections[1].tokens > state.injections[0].tokens);
    assert.ok(!state.injectionText.get(state.injections[0]).includes("unrelated"));
    assert.ok(state.injections.every((item) => item.source === "fabric-semantic" && item.granularity === "item"));
  } finally {
    await agent.dispose();
  }
});

test("memory_bench_logs_tail_context_metadata_and_item_tokens", async () => {
  const { createAgent, definePackage, providerDone } = await import("@arnilo/prism");
  const { providerPackage } = await import("@arnilo/prism/provider-kit");
  const { withTailContext } = await import("@arnilo/prism-memory-system/core");
  const { injectionLogger, tokens } = await import("./injection-log.mjs");
  const content = "# Memory\n- [short] blue\n- [long] a much longer unrelated source-backed memory";
  const state = { phase: "answer", questionId: "q", turns: 0, injectedContextTokens: 0, injections: [], injectionText: new Map() };
  const agent = await createAgent({
    model: "mock/m",
    packages: [
      providerPackage("bench-test-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerDone();
          },
        },
      ]),
      definePackage({
        name: "bench-test-memory",
        version: "0.13.0",
        requires: { api: 2 },
        setup(prism) {
          prism.hooks.on("context.build", (draft) =>
            withTailContext(draft, [
              {
                title: "memory",
                content,
                metadata: {
                  source: "fabric-semantic",
                  itemIds: ["short", "long"],
                  tokens: tokens(content),
                  coverageById: { short: 0.5, long: 0.8 },
                },
              },
            ]),
          );
        },
      }),
      injectionLogger(state),
    ],
  });
  try {
    const session = await agent.session();
    await session.run("q");
    assert.equal(state.injections.length, 2);
    assert.deepEqual(
      state.injections.map((item) => item.coverage),
      [0.5, 0.8],
    );
    assert.ok(state.injections.every((item) => item.placement === "tail"));
    assert.equal(state.injectedContextTokens, tokens(content));
    assert.equal(
      state.injections.reduce((sum, item) => sum + item.tokens, 0),
      tokens(content),
    );
    assert.ok(state.injections[1].tokens > state.injections[0].tokens);
    assert.ok(!state.injectionText.get(state.injections[0]).includes("unrelated"));
    assert.ok(state.injections.every((item) => item.source === "fabric-semantic" && item.granularity === "item"));
  } finally {
    await agent.dispose();
  }
});

test("memory_bench_replay_uses_distinct_ids_and_suite_abstention", async () => {
  const { replay } = await import("./replay.mjs");
  const { providerTextDelta, providerDone } = await import("@arnilo/prism");
  const ids = [];
  const instructions = [];
  const provider = {
    id: "mock",
    async *generate(request) {
      ids.push(request.options.sessionId);
      instructions.push(JSON.stringify(request.messages));
      yield providerTextDelta("answer");
      yield providerDone();
    },
  };
  const question = { id: "q", question: "q", date: "2025-01-01T00:00:00.000Z", sessions: [] };
  const state = () => ({
    phase: "answer",
    calls: {},
    turns: 0,
    injections: [],
    injectionText: new Map(),
    injectedContextTokens: 0,
    ceilingReached: () => false,
  });
  await Promise.all(
    ["longmemeval-s", "locomo"].map((suite) =>
      replay(question, { suite, config: "full", inputCap: 128000, modelConfig: { provider: "mock", model: "m" } }, [provider], state()),
    ),
  );
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.ok(instructions.some((text) => text.includes("say unknown")));
  assert.ok(instructions.some((text) => text.includes("say no information available")));
});
test("memory_bench_base_subset_interleaves_every_stratum", () => {
  const questions = Object.entries(subsets.longmemeval.base).flatMap(([ability, ids]) => ids.map((id) => ({ id, ability })));
  const selected = selectQuestions(questions, "longmemeval-s");
  assert.equal(selected.length, 70);
  assert.equal(new Set(selected.slice(0, 7).map((row) => row.ability)).size, 7);
});
test("memory_bench_refuses_unpaired_judges_and_duplicate_questions", () => {
  const base = { suite: "s", subset: "base", judge: "p/a", results: [{ id: "q", ability: "a", correct: true }] };
  assert.throws(() => compare(base, { ...base, judge: "p/b" }), /paired/);
  assert.throws(() => compare(base, { ...base, results: [...base.results, ...base.results] }), /paired/);
});

test("memory_bench_retries_empty_gateway_errors_but_not_validation_errors", async () => {
  const { benchmarkFetch } = await import("./run.mjs");
  let calls = 0,
    retries = 0;
  const transport = benchmarkFetch({
    fetch: async () => {
      calls++;
      return calls === 1 ? new Response("event: error\ndata: {}\n\n", { status: 400 }) : new Response("ok");
    },
    onRetry: () => retries++,
  });
  assert.equal((await transport("https://example.invalid")).status, 200);
  assert.equal(calls, 2);
  assert.equal(retries, 1);
  calls = 0;
  const invalid = benchmarkFetch({
    fetch: async () => {
      calls++;
      return new Response("invalid schema", { status: 400 });
    },
  });
  assert.equal((await invalid("https://example.invalid")).status, 400);
  assert.equal(calls, 1);
  calls = 0;
  const ceiling = benchmarkFetch({
    beforeAttempt: async () => {
      throw new Error("MemoryBenchTokenCeiling");
    },
    fetch: async () => {
      calls++;
      return new Response("ok");
    },
  });
  await assert.rejects(ceiling("https://example.invalid"), /TokenCeiling/);
  assert.equal(calls, 0);
});

test("interleave_by_ability_makes_every_prefix_balanced_without_changing_the_set", async () => {
  const { interleaveByAbility } = await import("./run.mjs");
  const questions = ["a1", "a2", "a3", "b1", "b2", "c1"].map((id) => ({ id, ability: id[0] }));
  const out = interleaveByAbility(questions);
  assert.deepEqual(
    out.map((question) => question.id),
    ["a1", "b1", "c1", "a2", "b2", "a3"],
  );
  assert.deepEqual(new Set(out.map((question) => question.id)), new Set(questions.map((question) => question.id)));
});

test("free_route_fetch_waits_out_transient_faults_and_hands_daily_caps_back", async () => {
  const { benchmarkFetch, PATIENT_RETRY } = await import("./run.mjs");
  const slept = [];
  const sleep = async (ms) => {
    slept.push(ms);
  };
  const script = (steps) => {
    let index = 0;
    return async () => {
      const step = steps[Math.min(index++, steps.length - 1)];
      if (step instanceof Error) throw step;
      return step();
    };
  };
  const reset = Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
  const hourly = () => new Response("Kilo's free models are limited to 200 requests per hour", { status: 429 });
  // A dropped socket, an hourly 429 past the default policy and an upstream 400 are all waited out.
  const patient = benchmarkFetch({
    patient: true,
    sleep,
    fetch: script([
      reset,
      hourly,
      hourly,
      hourly,
      hourly,
      () => new Response("Provider returned error", { status: 400 }),
      () => new Response("ok"),
    ]),
  });
  assert.equal((await patient("https://example.invalid")).status, 200);
  assert.ok(slept.length >= 3 && slept.every((ms) => ms <= PATIENT_RETRY.maxRetryAfterMs));
  // A daily cap is returned at once: the campaign, not the turn, waits for it.
  slept.length = 0;
  const daily = benchmarkFetch({
    patient: true,
    sleep,
    fetch: async () => new Response('{"error":{"message":"Rate limit exceeded: free-models-per-day"}}', { status: 429 }),
  });
  assert.equal((await daily("https://example.invalid")).status, 429);
  assert.equal(slept.length, 0);
  // Patience is bounded, and a paid route keeps the old behaviour: no socket retry.
  const bounded = benchmarkFetch({ patient: true, sleep, fetch: async () => hourly() });
  assert.equal((await bounded("https://example.invalid")).status, 429);
  await assert.rejects(benchmarkFetch({ fetch: script([reset]) })("https://example.invalid"), /socket/);
});

test("memory_bench_report_writes_remain_valid_under_concurrent_checkpoints", async () => {
  const { writeReport, summarize } = await import("./report.mjs");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-report-"));
  const path = join(dir, "report.json");
  const report = summarize({
    suite: "s",
    config: "full",
    status: "running",
    judge: "mock",
    inputTokens: 1,
    cacheReadTokens: 0,
    turns: 0,
    injections: [],
    results: [],
  });
  await Promise.all([1, 2, 3].map((value) => writeReport({ ...report, inputTokens: value }, path)));
  const final = await Bun.file(path).json();
  assert.ok([1, 2, 3].includes(final.inputTokens));
  await assert.rejects(writeReport(report, join(dir, "invalid.md")), /output must end/);
});

test("memory_bench_cancels_dataset_download_at_pinned_byte_cap", async () => {
  const cache = await mkdtemp(join(tmpdir(), "memory-bench-download-"));
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(loadDataset("locomo", { cache, fetch: async () => new Response(stream) }), { name: "MemoryBenchDatasetError" });
  assert.equal(cancelled, true);
  assert.equal(await Bun.file(join(cache, "locomo.json")).exists(), false);
});

test("markdown_scale_smoke_reports_all_metrics", async () => {
  const child = Bun.spawn([process.execPath, "scripts/memory-bench/markdown-scale.mjs", "--notes", "200"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    assert.equal(await child.exited, 0, errors);
    const result = JSON.parse(output.trim().split("\n").at(-1));
    assert.equal(result.notes, 200);
    assert.equal(result.editedNotes, 2);
    for (const key of ["cold", "warm", "edited"]) assert.ok(result[key].ms > 0);
    for (const key of ["writeP50Ms", "writeP95Ms", "recallP50Ms", "recallP95Ms", "indexBytes", "treeBytes"])
      assert.ok(Number.isFinite(result[key]) && result[key] > 0, key);
    assert.ok(result.writeP95Ms >= result.writeP50Ms);
    assert.ok(result.recallP95Ms >= result.recallP50Ms);
    assert.ok(result.treeBytes > result.indexBytes);
    // Plan 210 Task 0.1: derived-file write amplification per single-note upsert.
    assert.ok(
      Number.isFinite(result.derivedBytesRewrittenPerUpsert) && result.derivedBytesRewrittenPerUpsert > 0,
      "derivedBytesRewrittenPerUpsert",
    );
  } finally {
    clearTimeout(timer);
  }
}, 65000);

test("markdown_store_write_amplification_within_budget", async () => {
  // Plan 210 Task 0.2: a single-note upsert appends to the file-map journal instead of rewriting the map.
  const budget = JSON.parse(readFileSync(new URL("../budgets.json", import.meta.url), "utf8")).markdownStore;
  const child = Bun.spawn(
    [process.execPath, "scripts/memory-bench/markdown-scale.mjs", "--notes", `${budget.smallNotes},${budget.largeNotes}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const timer = setTimeout(() => child.kill(), 110000);
  try {
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    assert.equal(await child.exited, 0, errors);
    const [small, large] = output
      .trim()
      .split("\n")
      .slice(-2)
      .map((line) => JSON.parse(line));
    assert.equal(small.notes, budget.smallNotes);
    assert.equal(large.notes, budget.largeNotes);
    const fileMapBytes = (row) =>
      row.derivedBytesRewrittenPerUpsertByFile[".index-files.json"] +
      row.derivedBytesRewrittenPerUpsertByFile[".index-files.journal.jsonl"];
    assert.ok(fileMapBytes(large) > 0, "the journal records each upsert");
    assert.ok(
      fileMapBytes(large) <= budget.maxFileMapBytesPerUpsert,
      `file-map bytes per upsert ${fileMapBytes(large)} > ${budget.maxFileMapBytesPerUpsert}`,
    );
    const ratio = large.writeP50Ms / small.writeP50Ms;
    assert.ok(ratio <= budget.maxWriteP50Ratio, `write p50 ratio ${ratio.toFixed(2)} > ${budget.maxWriteP50Ratio}`);
  } finally {
    clearTimeout(timer);
  }
}, 120000);

test("mock_agentic_question_converges_in_three_turns", async () => {
  // Plan 188.9 Task 6: recall returns snippets, so the mock reads the ids it was shown, then answers.
  const report = await runBench({ offline: true, config: "fabric-agentic", maxQuestions: 1 });
  const row = report.results[0];
  assert.deepEqual(row.turnTrace, ["memory.recall", "memory.read"], "recall -> read ids -> answer, no discovery call");
  assert.equal(row.turns, 3, "three model rounds: recall, read, answer");
  assert.equal(row.toolCalls, 2);
  assert.equal(report.protocol.maxTurns, 8, "the treatment is the tools, not a raised turn limit");
  assert.notEqual(row.outcome, "run_limit");
});

test("memory_bench_fabric_hybrid_arm_was_removed", async () => {
  // Plan 210 Task 7 removed `retrieval: "hybrid"`: the fabric package is lexical, so there is no embeddings arm.
  await assert.rejects(runBench({ offline: true, config: "fabric-hybrid", embeddings: "mock/embeddings" }), /fabric-hybrid was removed/);
});

test("memory_bench_fabric_configs_offline_smoke", async () => {
  const configs = [{ config: "fabric" }, { config: "fabric-agentic" }, { config: "om+fabric" }];
  for (const opt of configs) {
    const report = await runBench({ offline: true, ...opt, maxQuestions: 2 });
    assert.equal(report.status, "partial");
    assert.equal(report.results.length, 2);
    if (opt.config === "fabric") {
      assert.equal(report.toolCalls, 0);
      assert.equal(report.recallCalls, 2);
      assert.equal(report.calls.embedding, 0);
    } else if (opt.config === "fabric-agentic") {
      assert.ok(report.toolCalls > 0);
      assert.ok(report.recallCalls > 0);
      assert.equal(report.calls.embedding, 0);
    } else if (opt.config === "om+fabric") {
      assert.ok(report.calls.stm > 0, "OM ingests dated history");
      assert.equal(report.toolCalls, 0, "combined public arm stays passive");
      assert.ok(report.recallCalls > 0, "fabric supplies a passive memory channel");
    }
    assert.equal(
      report.results.every((result) => result.storage.fabric === "disposable"),
      true,
    );
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes("cobalt") && !serialized.includes("What color"));
  }
});

test("memory_bench_passes_scopes_and_keeps_single_project_questions_paired", async () => {
  const report = await runBench({ offline: true, config: "fabric", maxQuestions: 2 });
  const scopes = report.memoryConfig.fabric.scopes;
  // One project scope per question; user and agent scopes stay off so each answer pairs with 188.1.
  assert.equal(scopes.tenantId, "prism");
  assert.deepEqual(scopes.active, [{ level: "project", resourceId: "projects/bench--00000000" }]);
  assert.equal(report.results.length, 2);
  assert.deepEqual(
    report.results.map((result) => result.id),
    report.selectedQuestionIds.slice(0, 2),
  );
});

test("memory_bench_reports_retrieval_recall_and_tool_calls", async () => {
  const report = await runBench({ offline: true, config: "fabric", maxQuestions: 7 });
  assert.equal(report.results.length, 7);
  assert.equal(typeof report.toolCalls, "number");
  assert.equal(report.toolCallsPerQuestion, report.toolCalls / report.results.length);
  assert.equal(typeof report.recallCalls, "number");
  assert.equal(typeof report.retrievedSnippetTokens, "number");
  assert.ok(report.retrievedSnippetTokens > 0);
  assert.equal(typeof report.retrievalRecallAtK, "number");
  assert.ok(report.retrievalRecallAtK >= 0 && report.retrievalRecallAtK <= 1);
  const abstention = report.results.find((r) => r.ability === "abstention");
  assert.ok(abstention);
  assert.equal(abstention.retrievalRecallAtK, null);
  const ku = report.results.find((r) => r.ability === "knowledge-update");
  assert.ok(ku);
  assert.equal(typeof ku.retrievalRecallAtK, "boolean");
});

test("memory_bench_lifecycle_replay_cli_smoke", async () => {
  // Plan 219 Task 3: the replay drove session consolidation; `--replay` and the replay CLI fail closed by name.
  await assert.rejects(runBench({ replay: "ledgers", policy: {}, offline: true }), /LifecycleReplayRetired: .*plan 219 Task 3/);
  const child = Bun.spawn(["timeout", "30s", "bun", "scripts/memory-bench/lifecycle/replay.mjs", "--offline"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(await child.exited, 1);
  assert.match(await new Response(child.stderr).text(), /LifecycleReplayRetired/);
});

test("memory_bench_offline_label_cli_smoke", async () => {
  const { rm, readFile } = await import("node:fs/promises");
  const { writeLedger } = await import("./lifecycle/io.mjs");
  const { synthLedgers } = await import("./lifecycle/synth.mjs");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-label-"));
  try {
    const ledgers = join(dir, "ledgers"),
      out = join(dir, "labels"),
      evidence = join(dir, "evidence.md");
    for (const ledger of synthLedgers({ personas: 1, projects: 1, sessions: 2 })) await writeLedger(ledger, ledgers);
    const child = Bun.spawn(
      [
        "bun",
        "scripts/memory-bench/lifecycle/label.mjs",
        "--ledgers",
        ledgers,
        "--out",
        out,
        "--offline",
        "--pairs",
        "10",
        "--evidence",
        evidence,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 30000 },
    );
    const text = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0, await new Response(child.stderr).text());
    const report = JSON.parse(text);
    assert.equal(report.pairs, 10);
    assert.equal(report.provenance, "synthetic-construction");
    assert.equal(report.audited, 0);
    assert.match(await readFile(evidence, "utf8"), /Cohen's κ/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume_reuses_scored_ids_only_for_identical_protocol", async () => {
  const first = await runBench({ offline: true, config: "fabric" });
  assert.ok(first.results.length > 0);
  assert.ok(first.protocolHash);
  const second = await runBench({ offline: true, config: "fabric", resume: first });
  assert.equal(second.resumedResults, first.results.length, "every validated score is reused");
  assert.equal(second.results.length, first.results.length);
  assert.equal(second.turns, 0, "reused questions make no provider calls");
  assert.equal(second.status, "completed");
  await assert.rejects(() => runBench({ offline: true, config: "om", resume: first }), /MemoryBenchResumeMismatch/);
  await assert.rejects(
    () => runBench({ offline: true, config: "fabric", resume: { ...first, protocolHash: "0".repeat(64) } }),
    /MemoryBenchResumeMismatch/,
  );
});

test("irrelevant_round_in_answer_session_is_not_fine_evidence_hit", () => {
  const question = { answerSessionIds: ["s1"], evidence: ["d2"], answers: ["gold"] };
  const rounds = [
    { id: "s1-r0", sessionId: "s1", text: "irrelevant chatter", messages: [{ id: "d1", role: "user", text: "irrelevant chatter" }] },
    { id: "s2-r0", sessionId: "s2", text: "the gold appears", messages: [{ id: "d2", role: "user", text: "the gold appears" }] },
  ];
  const grade = gradeEvidence({ evidence: extractEvidence(question, rounds), recalledIds: ["s1-r0"] });
  assert.equal(grade.answerSessionHitAtK, true, "coarse session hit");
  assert.equal(grade.evidenceRoundCoverage, 0);
  assert.equal(grade.evidenceAllRequired, false);
  assert.equal(grade.fineEvidenceRecall, 0, "the coarse round hit is not gold dia id d2");
});

test("multihop_coverage_requires_all_labelled_facts", () => {
  const question = { evidence: ["d1", "d2"], answers: ["answer"] };
  const rounds = [
    { id: "s1-r0", sessionId: "s1", text: "fact one", messages: [{ id: "d1", role: "user", text: "fact one" }] },
    { id: "s2-r0", sessionId: "s2", text: "fact two", messages: [{ id: "d2", role: "user", text: "fact two" }] },
  ];
  const evidence = extractEvidence(question, rounds);
  const partial = gradeEvidence({ evidence, recalledIds: ["s1-r0"] });
  assert.equal(partial.evidenceRoundCoverage, 0.5);
  assert.equal(partial.evidenceAllRequired, false);
  const complete = gradeEvidence({ evidence, recalledIds: ["s1-r0", "s2-r0"] });
  assert.equal(complete.evidenceRoundCoverage, 1);
  assert.equal(complete.evidenceAllRequired, true);
});

test("answer_session_message_evidence_is_fine_evidence", () => {
  const question = { answerSessionIds: ["s1"], answers: ["gold"] };
  const rounds = [
    { id: "s1-r0", sessionId: "s1", text: "labelled fact", messages: [{ id: "d1", role: "user", text: "labelled fact", hasAnswer: true }] },
    { id: "s1-r1", sessionId: "s1", text: "more of the session", messages: [{ id: "d2", role: "assistant", text: "more" }] },
  ];
  const evidence = extractEvidence(question, rounds);
  assert.deepEqual([...evidence.messageEvidenceRounds], ["s1-r0"], "message gold is not lost inside an answer session");
  assert.equal(gradeEvidence({ evidence, recalledIds: ["s1-r0"] }).evidenceRoundCoverage, 1);
});

test("retrieval_failure_stage_is_attributable_without_source_text", () => {
  assert.equal(retrievalStage({ goldRounds: ["g"], candidateRounds: [], selectedRounds: [], correct: false }), "candidate_gap");
  assert.equal(retrievalStage({ goldRounds: ["g"], candidateRounds: ["g"], selectedRounds: [], correct: false }), "selection_gap");
  assert.equal(retrievalStage({ goldRounds: ["g"], candidateRounds: ["g"], selectedRounds: ["g"], correct: false }), "answer_gap");
  assert.equal(
    retrievalStage({
      goldRounds: ["session"],
      candidateRounds: ["session"],
      selectedRounds: ["session"],
      fineGoldRounds: ["round"],
      fineSelectedRounds: [],
      correct: false,
    }),
    "fine_selection_gap",
  );
  assert.equal(retrievalStage({ goldRounds: [], candidateRounds: [], selectedRounds: [], correct: false }), "gold_unknown");
  assert.equal(retrievalStage({ goldRounds: [], candidateRounds: [], selectedRounds: [], correct: true }), "correct");
});

test("partial_evidence_is_not_answer_gap", () => {
  // Three fine rounds, one visible, wrong answer: partial evidence, not a synthesis gap.
  assert.equal(
    retrievalStage({
      goldRounds: ["session"],
      candidateRounds: ["session"],
      selectedRounds: ["session", "fine-a"],
      fineGoldRounds: ["fine-a", "fine-b", "fine-c"],
      fineSelectedRounds: ["fine-a"],
      correct: false,
    }),
    "partial_evidence",
  );
  assert.equal(
    retrievalStage({
      goldRounds: ["session"],
      candidateRounds: ["session"],
      selectedRounds: ["session", "fine-a", "fine-b"],
      fineGoldRounds: ["fine-a", "fine-b", "fine-c"],
      fineSelectedRounds: ["fine-a", "fine-b"],
      correct: false,
    }),
    "partial_evidence",
  );
});

test("answer_gap_requires_every_fine_round", () => {
  assert.equal(
    retrievalStage({
      goldRounds: ["session"],
      candidateRounds: ["session"],
      selectedRounds: ["session", "fine-a", "fine-b", "fine-c"],
      fineGoldRounds: ["fine-a", "fine-b", "fine-c"],
      fineSelectedRounds: ["fine-a", "fine-b", "fine-c"],
      correct: false,
    }),
    "answer_gap",
  );
  // One fine round is answer_gap once it is visible: the old classifier's meaning is preserved.
  assert.equal(
    retrievalStage({
      goldRounds: ["session"],
      candidateRounds: ["session"],
      selectedRounds: ["session", "fine-a"],
      fineGoldRounds: ["fine-a"],
      fineSelectedRounds: ["fine-a"],
      correct: false,
    }),
    "answer_gap",
  );
  assert.equal(retrievalStage({ goldRounds: ["g"], candidateRounds: ["g"], selectedRounds: ["g"], correct: true }), "correct");
});

test("ceiling_refuses_heldout", async () => {
  // Refusal happens before any dataset read or ingestion.
  await assert.rejects(ceilingScan({ suite: "longmemeval-s", subset: "heldout-v2" }), MemoryBenchDatasetError);
  await assert.rejects(ceilingScan({ suite: "longmemeval-s", subset: "base" }), MemoryBenchDatasetError);
  assert.equal(CEILING_GRID.budgetTokens.includes(2000), true);
  assert.equal(ceilingCells().length, 6 * 5 * 3 * 2);
  assert.equal(new Set(ceilingCells().map((cell) => JSON.stringify(cell))).size, ceilingCells().length);
});

test("ceiling_reproduces_investigation_cells", () => {
  const hit = (id, chars) => ({
    id,
    kind: "episode",
    level: "project",
    ingestedAt: "2025-01-01T00:00:00.000Z",
    content: "x".repeat(chars),
  });
  const hits = [hit("fine-a", 1000), hit("fine-b", 900), hit("other", 400)];
  const question = { question: "where is the key", ability: "single-session-user" };
  const rounds = [];
  const fine = new Set(["fine-a", "fine-b"]);
  const at = (budgetTokens, topK, renderer) =>
    deliveryMetrics({ question, query: question.question, hits, rounds, fine, renderer, budgetTokens, topK });
  // A budget smaller than the second round leaves partial evidence; the whole budget shows both.
  assert.equal(at(100, 16, "whole").allNeededVisible, false);
  assert.equal(at(600, 16, "whole").allNeededVisible, true);
  assert.equal(at(600, 1, "excerpt").allNeededVisible, false);
  assert.equal(at(600, 6, "excerpt").allNeededVisible, true);
});

test("stage_correction_contains_no_text", () => {
  const source = {
    protocol: "delivery-stage-v2",
    suite: "longmemeval-s",
    subset: "development",
    injectionRenderer: "excerpt",
    rows: [
      {
        id: "q1",
        ability: "multi-session",
        answerCorrect: false,
        allNeededVisible: false,
        answerMessageVisible: false,
        goldRounds: 1,
        candidateGold: 1,
        selectedGold: 1,
        fineRounds: 3,
        selectedFine: 1,
        selectedRounds: 3,
        stage: "answer_gap",
        question: "SECRET QUESTION TEXT",
        content: "SECRET NOTE TEXT",
      },
    ],
  };
  const correction = restageReport(source);
  assert.equal(correction.rows[0].stage, "partial_evidence");
  assert.equal(correction.stagesBefore.answer_gap, 1);
  assert.equal(correction.stagesAfter.partial_evidence, 1);
  const text = JSON.stringify(correction);
  assert.equal(text.includes("SECRET"), false);
});

test("missing_gold_stays_unknown", () => {
  const question = { answers: ["answer"] };
  const grade = gradeEvidence({
    evidence: extractEvidence(question, [{ id: "s1-r0", sessionId: "s1", text: "answer", messages: [] }]),
    recalledIds: [],
  });
  assert.equal(grade.fineEvidenceRecall, null);
  assert.equal(grade.fineEvidencePrecision, null);
  assert.equal(grade.answerSessionHitAtK, null);
  assert.equal(grade.evidenceRoundCoverage, null);
});

// Plan 188.8: keep these in the existing root gate's explicit test file.
test("heldout_v2_is_disjoint_from_base_confirmatory_and_targeted", async () => {
  const { default: heldout } = await import("./heldout-v2.json", { with: { type: "json" } });
  const { default: confirmatory } = await import("./confirmatory.json", { with: { type: "json" } });
  const excluded = new Set([
    ...Object.values(subsets.longmemeval.base).flat(),
    ...Object.values(subsets.longmemeval.targeted).flat(),
    ...Object.values(confirmatory.abilities).flat(),
  ]);
  const ids = Object.values(heldout.abilities).flat();
  assert.equal(ids.length, 100);
  assert.ok(Object.values(heldout.abilities).every((ids) => ids.length === 20));
  assert.equal(heldout.seed, "prism-188.8-memory-bench-v2");
  assert.equal(new Set(ids).size, 100);
  assert.ok(ids.every((id) => !excluded.has(id)));
  assert.deepEqual(heldout.developmentOnly, ["single-session-preference", "abstention"]);
  const rows = ids.map((id) => ({ id }));
  assert.equal(selectQuestions(rows, "longmemeval-s", { subset: "heldout-v2" }).length, 100);
  assert.throws(() => selectQuestions(rows.slice(1), "longmemeval-s", { subset: "heldout-v2" }), /Pinned subset/);
});

test("heldout_v2_draw_is_deterministic_and_fails_closed_when_a_stratum_is_short", async () => {
  const { drawHeldoutV2 } = await import("./datasets.mjs");
  const { createHash } = await import("node:crypto");
  const { default: heldout } = await import("./heldout-v2.json", { with: { type: "json" } });
  const rows = Object.keys(heldout.abilities).flatMap((ability) =>
    Array.from({ length: 25 }, (_, i) => ({ id: `${ability}-${i}`, ability })),
  );
  const expected = Object.fromEntries(
    Object.keys(heldout.abilities).map((ability) => [
      ability,
      rows
        .filter((row) => row.ability === ability)
        .sort((a, b) =>
          createHash("sha256")
            .update(`prism-188.8-memory-bench-v2:${a.id}`)
            .digest("hex")
            .localeCompare(createHash("sha256").update(`prism-188.8-memory-bench-v2:${b.id}`).digest("hex")),
        )
        .slice(0, 20)
        .map((row) => row.id),
    ]),
  );
  assert.deepEqual(drawHeldoutV2(rows), expected);
  assert.deepEqual(drawHeldoutV2([...rows].reverse()), expected);
  assert.throws(() => drawHeldoutV2(rows.slice(10)), { name: "MemoryBenchDatasetError" });
});

test("delivery_diagnostic_reports_all_needed_visible_without_text", async () => {
  const { deliveryMetrics } = await import("./retrieval-diagnostics.mjs");
  // "a" fits whole; "b" is larger than what remains, so it is skipped rather than truncated.
  const hits = ["a", "b"].map((id) => ({
    id,
    kind: "episode",
    ingestedAt: "2023-01-01",
    content: `${id} PRIVATE_FIXTURE `.repeat(id === "a" ? 50 : 150),
  }));
  const rounds = hits.map((hit) => ({ id: hit.id, messages: [{ hasAnswer: true, text: hit.content }] }));
  const metrics = deliveryMetrics({
    question: { question: "fixture query" },
    query: "Question date: 2023-05-30T23:40:00Z\nfixture query",
    hits,
    rounds,
    fine: new Set(["a", "b"]),
    // A 600-token budget is smaller than one note: whole-note delivery cannot fit both.
    budgetTokens: 600,
  });
  assert.equal(metrics.allNeededVisible, false);
  assert.equal(metrics.answerMessageVisible, true);
  assert.equal(metrics.allNeededAt[1], false);
  assert.equal(metrics.allNeededAt[3], true);
  assert.deepEqual(metrics.fineEvidenceRanks, [
    { id: "a", rank: 1 },
    { id: "b", rank: 2 },
  ]);
  assert.ok(metrics.nonQuestionTermShare > 0);
  assert.equal(JSON.stringify(metrics).includes("PRIVATE_FIXTURE"), false);
  const hidden = deliveryMetrics({
    question: { question: "q" },
    query: "q",
    hits: [{ ...hits[0], content: "different text" }],
    rounds,
    fine: new Set(["a"]),
  });
  assert.equal(hidden.answerMessageVisible, false, "round selection alone is not message visibility");
});

test("delivery_diagnostic_mirrors_shipped_injection_rule", async () => {
  const { createFabricContext } = await import("../../packages/memory/system/src/ltm/context.ts");
  const { createMemory, createLongTermMemory } = await import("@arnilo/prism-memory-system");
  const { selectInjection } = await import("./retrieval-diagnostics.mjs");
  assert.deepEqual(selectInjection([], "question"), { ids: [], lines: [], tokens: 0 });
  const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s" });
  const fabric = createLongTermMemory({ memory, consolidate: false });
  const hits = [];
  for (const content of ["x".repeat(2400), "short", "tiny"]) {
    const note = await fabric.remember({ kind: "fact", content });
    hits.push({ ...note, score: 1 });
  }
  const user = {
    id: "u",
    kind: "message",
    timestamp: "2026-10-22T00:00:00Z",
    message: { role: "user", content: [{ type: "text", text: "question" }] },
  };
  const context = { sessionId: "s", session: { id: "s", entries: async () => [user] } };
  const long = await fabric.remember({ kind: "fact", content: `${"filler ".repeat(300)}question${" tail".repeat(300)}` });
  for (const candidates of [
    hits,
    hits.slice(1),
    [hits[1], { ...long, score: 1 }, hits[2]],
    [{ ...hits[1], score: 0.25 }, hits[0], hits[2]],
  ]) {
    // Exact boundary: the citation preamble must consume budget too.
    for (const budgetTokens of [1, 300, 600, selectInjection(candidates, "question", 10000).tokens]) {
      const draft = await createFabricContext(memory, async () => ({ hits: candidates, explain: [] }), { budgetTokens, topK: 3 }).build(
        { messages: [user.message] },
        context,
      );
      const rendered = draft.messages
        .at(-1)
        .content.map((block) => block.text ?? "")
        .join("\n");
      const mirrored = selectInjection(candidates, "question", budgetTokens);
      // Delivery is chronological, so compare the selected set and then that both agree on the order.
      assert.deepEqual(
        candidates
          .filter((hit) => rendered.includes(`[${hit.id}]`))
          .map((hit) => hit.id)
          .sort(),
        [...mirrored.ids].sort(),
      );
      const positions = mirrored.ids.map((id) => rendered.indexOf(`[${id}]`));
      assert.deepEqual(
        positions,
        [...positions].sort((a, b) => a - b),
        "the product delivers in the mirror's order",
      );
      // Same rendered text too, excerpts included, not just the same ids.
      for (const line of mirrored.lines) assert.ok(rendered.includes(line));
    }
  }
});

test("delivery_seams_date_prefix_order_store_timestamp_and_iso_period", async () => {
  const { createMemorySessionStore, definePackage } = await import("@arnilo/prism");
  const { createFabricContext } = await import("../../packages/memory/system/src/ltm/context.ts");
  const { parseTimeCue } = await import("../../packages/memory/system/src/ltm/retrieval/cues.ts");
  const { createMemory } = await import("@arnilo/prism-memory-system");
  const { datedMessages } = await import("./replay.mjs");
  const sourceDate = "2023-05-30T23:40:00.000Z";
  const store = createMemorySessionStore();
  const append = store.append.bind(store);
  let answerPhase = false;
  store.append = (entry, options) => append(answerPhase ? { ...entry, timestamp: sourceDate } : entry, options);
  let observedQuery;
  let observedTimestamp;
  const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s" });
  const projection = createFabricContext(
    memory,
    async (query) => {
      observedQuery = query;
      return { hits: [], explain: [] };
    },
    { query: "user" },
  );
  const agent = await createAgent({
    model: "mock/m",
    slots: { store },
    packages: [
      providerPackage("seam-provider", [
        {
          id: "mock",
          async *generate() {
            yield providerDone();
          },
        },
      ]),
      definePackage({
        name: "delivery-seam-probe",
        version: "0.13.0",
        requires: { api: 2 },
        capabilities: ["session-state"],
        setup(prism) {
          prism.hooks.on("context.build", (draft) => ({ ...draft, messages: datedMessages(draft.messages) }), { priority: -1000 });
          prism.hooks.on(
            "context.build",
            async (draft, context) => {
              observedTimestamp = (await context.session.entries()).findLast((entry) => entry.message?.role === "user").timestamp;
              return projection.build(draft, context);
            },
            { priority: -1100 },
          );
        },
      }),
    ],
  });
  try {
    const session = await agent.session();
    answerPhase = true;
    const response = await session.run({ role: "user", content: [{ type: "text", text: "what did I buy" }], metadata: { sourceDate } });
    assert.equal(response.error, undefined);
    assert.equal(observedQuery, `[${sourceDate}] what did I buy`);
    assert.equal(observedTimestamp, sourceDate);
    const prompt = `Question date: ${sourceDate}\nwhat did I buy`;
    assert.equal(parseTimeCue(prompt, sourceDate).cue, undefined);
    // Simulate the proposed regex widening: matching the datetime's date part creates a day interval.
    const widened = /\b\d{4}-\d{2}-\d{2}(?=T|\b)/.exec(prompt)[0];
    const cue = parseTimeCue(widened, sourceDate).cue;
    assert.deepEqual([cue?.from, cue?.to], ["2023-05-30T00:00:00.000Z", "2023-05-31T00:00:00.000Z"]);
  } finally {
    await agent.dispose();
  }
});

test("v2_question_message_carries_date_metadata_not_query_text", async () => {
  const context = await import("../../packages/memory/system/src/ltm/context.ts");
  const build = context.createFabricContext;
  const queries = [];
  const probe = spyOn(context, "createFabricContext").mockImplementation((memory, recall, ...args) =>
    build(
      memory,
      (query, options) => {
        queries.push(query);
        return recall(query, options);
      },
      ...args,
    ),
  );
  try {
    await replay(
      retryQuestion,
      { config: "fabric", offline: true, modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
      [mockProvider(benchState())],
      benchState(),
    );
    assert.deepEqual(queries, [retryQuestion.question]);
  } finally {
    probe.mockRestore();
  }
});

test("v2_answer_entry_timestamp_equals_question_date_including_retry_fork", async () => {
  const sdk = await import("@arnilo/prism");
  const createStore = sdk.createMemorySessionStore;
  const entries = [];
  const probe = spyOn(sdk, "createMemorySessionStore").mockImplementation(() => {
    const store = createStore();
    const append = store.append.bind(store);
    store.append = (entry, options) => {
      entries.push(entry);
      return append(entry, options);
    };
    return store;
  });
  try {
    for (const config of ["full", "fabric"]) {
      const state = benchState();
      const result = await replay(
        retryQuestion,
        { config, offline: true, modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
        [truncatingProvider(state)],
        state,
      );
      assert.equal(result.answerRetries, 1);
    }
    const questions = entries.filter((entry) => entry.message?.metadata?.sourceDate === retryQuestion.date);
    assert.equal(questions.length, 4);
    assert.ok(questions.every((entry) => entry.timestamp === retryQuestion.date));
    assert.ok(questions.every((entry) => entry.message.content[0].text === retryQuestion.question));
    const history = entries.filter((entry) => entry.message?.metadata?.sourceId === "m1");
    assert.ok(history.length > 0);
    assert.ok(history.every((entry) => entry.timestamp === retryQuestion.sessions[0].date));
  } finally {
    probe.mockRestore();
  }
});

test("named_month_resolves_against_question_date_in_replay", async () => {
  const context = await import("../../packages/memory/system/src/ltm/context.ts");
  const build = context.createFabricContext;
  const periods = [];
  const probe = spyOn(context, "createFabricContext").mockImplementation((memory, recall, ...args) =>
    build(
      memory,
      (query, options) => {
        // Plan 219.1 Task 5: the period is the time cue (a ranking prior), relative to the question date.
        periods.push(options.time?.kind === "interval" ? { from: options.time.from, to: options.time.to } : undefined);
        return recall(query, options);
      },
      ...args,
    ),
  );
  try {
    for (const [phrase, from, to] of [
      ["in March", "2023-03-01T00:00:00.000Z", "2023-04-01T00:00:00.000Z"],
      ["last week", "2023-05-22T00:00:00.000Z", "2023-05-29T00:00:00.000Z"],
    ]) {
      const state = benchState();
      await replay(
        { ...retryQuestion, date: "2023-05-30T23:40:00.000Z", question: `What did I buy ${phrase}?` },
        { config: "fabric", offline: true, modelConfig: { provider: "mock", model: "m" }, inputCap: 128000 },
        [mockProvider(state)],
        state,
      );
      assert.deepEqual(periods.at(-1), { from, to });
    }
  } finally {
    probe.mockRestore();
  }
});

test("full_and_memory_arms_render_the_same_dated_question", async () => {
  const questions = [];
  for (const config of ["full", "om", "fabric", "fabric-agentic", "om+fabric"]) {
    const state = benchState();
    const base = mockProvider(state);
    const provider = {
      id: "mock",
      async *generate(request) {
        if (state.phase === "answer") {
          const message = request.messages.findLast((message) => message.role === "user");
          if (message?.metadata?.sourceDate === retryQuestion.date) questions.push(message);
        }
        yield* base.generate(request);
      },
    };
    await replay(
      retryQuestion,
      {
        config,
        offline: true,
        embeddings: "mock/embeddings",
        modelConfig: { provider: "mock", model: "m", limits: { contextWindow: 128_000, maxOutputTokens: 1024 } },
        inputCap: 128000,
      },
      [provider],
      state,
    );
  }
  assert.ok(questions.length >= 6);
  for (const message of questions) {
    assert.deepEqual(message.content, [{ type: "text", text: `[${retryQuestion.date}] ${retryQuestion.question}` }]);
  }
});

test("v1_checkpoint_is_not_resumed_into_v2", async () => {
  const { protocolFingerprint } = await import("./run.mjs");
  const report = await runBench({ offline: true, config: "fabric" });
  assert.equal(report.protocolVersion, 2);
  const prior = { ...report, protocolVersion: 1 };
  prior.protocolHash = protocolFingerprint(prior);
  assert.notEqual(prior.protocolHash, report.protocolHash);
  await assert.rejects(() => runBench({ offline: true, config: "fabric", resume: prior }), /MemoryBenchResumeMismatch/);
  delete prior.protocolVersion;
  prior.protocolHash = protocolFingerprint(prior);
  await assert.rejects(() => runBench({ offline: true, config: "fabric", resume: prior }), /MemoryBenchResumeMismatch/);
});

// Plan 188.8 Task 5: one held-out question trips the core 64,384-character entry limit.
test("one_question_product_error_is_scored_wrong_and_the_arm_continues", () => {
  const productError = new Error("vector text exceeds 64384 characters");
  productError.name = "MemoryLimitError";
  assert.equal(questionFailureDisposition({ error: productError, errored: 0, total: 100 }), "scored");
  assert.equal(questionFailureDisposition({ error: productError, errored: 2, total: 100 }), "scored");
  // A provider or transport failure carries a cause and still ends the arm.
  const providerFailure = Object.assign(new Error("MemoryBenchReplayError"), { cause: { failureClass: "auth", code: "E401" } });
  assert.equal(questionFailureDisposition({ error: providerFailure, errored: 0, total: 100 }), "failed");
  assert.equal(questionFailureDisposition({ error: productError, budget: true }), "token-ceiling");
  // A systematic product break cannot pass as a score.
  assert.equal(questionFailureDisposition({ error: productError, errored: 5, total: 100 }), "failed");
  const report = summarize({
    schemaVersion: 1,
    suite: "longmemeval-s",
    inputTokens: 10,
    cacheReadTokens: 0,
    results: [
      { id: "a", ability: "knowledge-update", correct: false, outcome: "error", errorCode: "MemoryLimitError" },
      { id: "b", ability: "knowledge-update", correct: true },
    ],
  });
  assert.equal(report.errorRate, 0.5);
  assert.equal(report.abilities["knowledge-update"].errorRate, 0.5);
  assert.equal(report.abilities["knowledge-update"].accuracy, 0.5);
});

// Plan 188.8 Task 5: the before arm is diagnosed with the renderer it shipped.
test("whole_note_injection_mirrors_the_prefix_delivery_rule", async () => {
  const { wholeNoteInjection } = await import("./retrieval-diagnostics.mjs");
  const hit = (id, chars) => ({ id, level: "user", kind: "episode", ingestedAt: "2023-05-30T00:00:00.000Z", content: "x".repeat(chars) });
  // The best hit is always shown, even alone past the 600-token budget.
  const best = wholeNoteInjection([hit("best", 3000)], 600, 3);
  assert.deepEqual(best.ids, ["best"]);
  // A later note that does not fit is dropped; a short one fits.
  assert.deepEqual(wholeNoteInjection([hit("a", 3000), hit("b", 2400)], 600, 3).ids, ["a"]);
  assert.deepEqual(wholeNoteInjection([hit("a", 100), hit("b", 100)], 600, 3).ids, ["a", "b"]);
  assert.ok(wholeNoteInjection([hit("a", 100), hit("b", 400)], 600, 3).tokens <= 600);
});

// --- Plan 188.9 Task 3: fast run path -------------------------------------------------------

const benchDirs = async (name) => {
  const root = await mkdtemp(join(tmpdir(), `memory-bench-${name}-`));
  return { answersDir: join(root, "answers"), judgeCacheDir: join(root, "judge"), root };
};

test("report_records_per_call_latency_by_role", async () => {
  const dirs = await benchDirs("timing");
  const report = await runBench({
    offline: true,
    maxQuestions: 1,
    answersDir: dirs.answersDir,
    judgeCacheDir: dirs.judgeCacheDir,
  });
  const { timing } = report;
  assert.ok(timing.wallMs > 0);
  assert.equal(timing.concurrency.initial, 1);
  assert.equal(timing.questions.n, 1);
  assert.ok(timing.questions.wallMs.p50 >= 0);
  assert.ok(timing.roles.solver.calls >= 1);
  assert.ok(timing.roles.judge.calls >= 1);
  for (const role of Object.values(timing.roles)) {
    assert.ok(role.totalMs.p50 <= role.totalMs.p95);
    assert.ok(role.firstByteMs.p50 <= role.totalMs.p95);
  }
  // No prompt, question or answer text rides along with the timings.
  const text = JSON.stringify(timing);
  assert.ok(!/cobalt|synthetic:knowledge-update/.test(text));
});

test("concurrency_bounds_in_flight_calls_and_halves_on_429", async () => {
  const { createGate } = await import("./timing.mjs");
  const gate = createGate(8);
  assert.equal(gate.limit, 8);
  for (let i = 0; i < 8; i++) await gate.acquire();
  assert.equal(gate.active, 8);
  // Overload shrinks the ceiling without dropping an in-flight permit, and never below one.
  assert.equal(gate.halve(), true);
  assert.equal(gate.limit, 4);
  assert.equal(gate.active, 8);
  gate.release();
  assert.equal(gate.active, 7);
  for (let i = 0; i < 3; i++) gate.release();
  assert.equal(gate.active, 4);
  gate.halve();
  gate.halve();
  gate.halve();
  assert.equal(gate.limit, 1);
  assert.equal(gate.halve(), false);

  // The fetch wrapper reports an overload status to the arm so it can halve.
  const { benchmarkFetch } = await import("./run.mjs");
  let overloads = 0;
  const responses = [new Response("busy", { status: 429 }), new Response("ok", { status: 200 })];
  const wrapped = benchmarkFetch({ onOverload: () => overloads++, fetch: async () => responses.shift() });
  const response = await wrapped("http://bench.invalid/v1/chat/completions", {});
  assert.equal(response.status, 200);
  assert.equal(overloads, 1);
});

test("answer_phase_makes_no_judge_call_and_judge_phase_resumes_it", async () => {
  const dirs = await benchDirs("phases");
  const base = { offline: true, answersDir: dirs.answersDir, judgeCacheDir: dirs.judgeCacheDir };
  const answers = await runBench({ ...base, phase: "answer", output: join(dirs.root, "answers.json") });
  assert.equal(answers.status, "answers");
  assert.equal(answers.timing.phases.answer.n, 14);
  assert.equal(answers.timing.phases.evaluation.n, 0);
  assert.equal(answers.calls.judge, 0, "the answer phase must not pay for a judge");
  assert.equal(answers.results.length, 14, "the synthetic fixture has 14 questions");
  assert.ok(answers.results.every((row) => row.outcome === "answered" && row.correct === undefined && row.answerKey));
  assert.ok(answers.timing.roles.judge === undefined);
  assert.equal(answers.abilities[answers.results[0].ability].accuracy, null);

  const judged = await runBench({
    ...base,
    phase: "judge",
    resume: join(dirs.root, "answers.json"),
    output: join(dirs.root, "judged.json"),
    concurrency: 3,
  });
  assert.equal(judged.status, "completed");
  assert.ok(judged.calls.judge > 0);
  assert.equal(judged.turns, 0, "the judge phase must not replay a question");
  assert.equal(judged.timing.roles.solver, undefined);
  assert.deepEqual(judged.timing.phases.answer, answers.timing.phases.answer);
  assert.equal(judged.timing.phases.evaluation.n, 14);
  assert.ok(judged.results.every((row) => typeof row.correct === "boolean"));
});

test("judge_cache_hit_spends_nothing_and_misses_on_template_change", async () => {
  const { createJudgeCache, JUDGE_TEMPLATE_VERSION } = await import("./judge.mjs");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-judge-cache-"));
  const generation = { temperature: 0, maxTokens: 4096 };
  const cache = createJudgeCache({ root: dir, judge: "opencode-go/mimo-v2.5", generation });
  const item = { suite: "longmemeval-s", ability: "multi-session", id: "q1", answer: "cobalt" };
  const key = cache.key(item);
  await cache.write(key, { correct: true });
  assert.deepEqual(await cache.read(key), { correct: true });
  assert.notEqual(cache.key({ ...item, id: "q2" }), key, "a different question id is a miss");
  assert.notEqual(cache.key({ ...item, answer: "cerulean" }), key, "a different answer is a miss");
  assert.notEqual(createJudgeCache({ root: dir, judge: "other/model", generation }).key(item), key);
  assert.equal(createJudgeCache({ root: dir, judge: "opencode-go/mimo-v2.5", generation }).key(item), key);
  // A prompt-template edit invalidates every cached verdict.
  assert.notEqual(createJudgeCache({ root: dir, judge: "opencode-go/mimo-v2.5", generation, version: "edited" }).key(item), key);
  assert.match(JUDGE_TEMPLATE_VERSION, /^[a-f0-9]{64}$/);

  // End to end: the second judge phase answers from the cache and makes no provider call.
  const dirs = await benchDirs("judge-cache");
  const base = {
    offline: true,
    maxQuestions: 2,
    answersDir: dirs.answersDir,
    judgeCacheDir: dirs.judgeCacheDir,
    labelInjections: "off",
  };
  await runBench({ ...base, phase: "answer", output: join(dirs.root, "answers.json") });
  const first = await runBench({ ...base, phase: "judge", resume: join(dirs.root, "answers.json") });
  assert.ok(first.calls.judge > 0);
  const second = await runBench({ ...base, phase: "judge", resume: join(dirs.root, "answers.json") });
  assert.equal(second.calls.judge, 0, "a cached verdict spends nothing");
  assert.equal(second.calls.judgeCacheHits, first.calls.judge);
  assert.equal(second.calls.judgeCacheMisses, 0);
});

test("label_injections_off_is_refused_in_acceptance_manifest", async () => {
  const { labelInjectionsArg } = await import("./campaign.mjs");
  assert.deepEqual(labelInjectionsArg({ labelInjections: "off" }, { acceptance: false }), ["--label-injections", "off"]);
  assert.deepEqual(labelInjectionsArg({ labelInjections: "on" }, { acceptance: true }), ["--label-injections", "on"]);
  assert.deepEqual(labelInjectionsArg({}, { acceptance: true }), []);
  assert.throws(() => labelInjectionsArg({ labelInjections: "off" }, { acceptance: true }), /refused in an acceptance manifest/);
  assert.throws(() => labelInjectionsArg({ labelInjections: "maybe" }, {}), /must be on or off/);
});

test("label_injections_off_records_not_labelled_instead_of_a_zero_rate", async () => {
  const report = await runBench({ offline: true, maxQuestions: 1, labelInjections: "off" });
  assert.equal(report.labelInjections, "off");
  assert.equal(report.injectionPrecision, null);
  assert.equal(report.injectionPrecisionReason, "not-labelled");
});

test("split_phase_arm_is_faster_than_serial_on_delayed_mock", async () => {
  // 20 questions, one solver call and one judge call each, 100 ms per call. The plan's 2 s
  // latency is scaled down only to keep the suite fast; the ratio it asserts is unchanged.
  const questions = Array.from({ length: 20 }, (_, index) => ({
    id: `timing:${index}`,
    ability: "knowledge-update",
    question: "What is the project color?",
    answers: ["cobalt"],
  }));
  const latency = 100;
  const dirs = await benchDirs("speed");
  const base = { offline: true, questions, mockLatencyMs: latency, answersDir: dirs.answersDir, judgeCacheDir: dirs.judgeCacheDir };
  const startedSerial = performance.now();
  await runBench({ ...base, phase: "all", concurrency: 1, judgeCacheDir: join(dirs.root, "judge-serial") });
  const serial = performance.now() - startedSerial;
  const startedSplit = performance.now();
  await runBench({ ...base, phase: "answer", concurrency: 8, output: join(dirs.root, "answers.json") });
  await runBench({
    ...base,
    phase: "judge",
    concurrency: 8,
    resume: join(dirs.root, "answers.json"),
    judgeCacheDir: join(dirs.root, "judge-split"),
  });
  const split = performance.now() - startedSplit;
  assert.ok(serial > 20 * latency, `serial run too fast to measure: ${serial}ms`);
  assert.ok(split < serial * 0.4, `split phases ${split.toFixed(0)}ms vs serial ${serial.toFixed(0)}ms`);
});

test("caches_never_enter_evidence_and_hold_no_secret", async () => {
  const { readFile, readdir, stat } = await import("node:fs/promises");
  const dirs = await benchDirs("cache-secret");
  const report = await runBench({
    offline: true,
    maxQuestions: 1,
    phase: "answer",
    answersDir: dirs.answersDir,
    judgeCacheDir: dirs.judgeCacheDir,
    output: join(dirs.root, "checkpoint.json"),
  });
  assert.ok(report.results[0].answerKey);
  for (const file of await readdir(dirs.answersDir)) {
    assert.equal((await stat(join(dirs.answersDir, file))).mode & 0o777, 0o600, "answer cache must be private");
  }
  const checkpoint = await readFile(join(dirs.root, "checkpoint.json"), "utf8");
  const rendered = await readFile(join(dirs.root, "checkpoint.md"), "utf8");
  for (const text of [checkpoint, rendered]) {
    assert.ok(!/cobalt/.test(text), "no answer text in a report");
    assert.ok(!/OPENCODE|API_KEY|Bearer/.test(text), "no credential in a report");
  }
  // The caches live under the gitignored `.cache/` tree, never under the evidence directory.
  assert.match(await readFile(new URL("../../.gitignore", import.meta.url), "utf8"), /^\/\.cache\/$/m);
  assert.ok(dirs.answersDir.includes(tmpdir()));
});

// --- Plan 188.9 Task 4: reuse and the write-side cache ---------------------------------------

test("reuse_copies_only_on_matching_fingerprint_and_refuses_otherwise", async () => {
  const { writeReport } = await import("./report.mjs");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-reuse-"));
  const source = join(dir, "source.json");
  const first = await runBench({ offline: true, output: join(dir, "checkpoint.json") });
  await writeReport(first, source);
  assert.match(first.runPathFingerprint ?? "", /^[a-f0-9]{64}$/);

  const reused = await runBench({ offline: true, reuseFrom: source });
  assert.equal(reused.status, "completed");
  assert.equal(reused.inputTokens, 0, "reuse charges nothing");
  assert.ok(reused.results.every((row) => row.reused === true));
  assert.equal(reused.results.length, first.results.length);
  assert.deepEqual(
    reused.results.map((row) => row.correct),
    first.results.map((row) => row.correct),
  );
  assert.equal(reused.reusedFrom.fingerprint, first.runPathFingerprint);

  await assert.rejects(
    () => runBench({ offline: true, config: "fabric", reuseFrom: source }),
    /MemoryBenchReuseMismatch: run-path fingerprint differs/,
  );
  const fallback = await runBench({ offline: true, config: "fabric", reuseFrom: source, reuseFallback: "run" });
  assert.equal(fallback.status, "completed");
  assert.match(fallback.reuseRefusal ?? "", /MemoryBenchReuseMismatch/);
  assert.ok(fallback.inputTokens > 0, "a refused reuse runs the arm instead of claiming a score");

  // A completed arm is required, and a partial checkpoint is never reused.
  const partial = await runBench({ offline: true, maxQuestions: 3, output: join(dir, "partial.json") });
  await writeReport(partial, join(dir, "partial.json"));
  await assert.rejects(() => runBench({ offline: true, reuseFrom: join(dir, "partial.json") }), /source is partial/);
});

test("missing_write_side_snapshot_fails_closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-write-"));
  await assert.rejects(
    () => runBench({ offline: true, config: "fabric", maxQuestions: 1, seedSnapshot: join(dir, "absent") }),
    /MemoryBenchWriteSideMissing/,
  );
  // A snapshot directory that exists but lacks the question still fails, and is never re-ingested.
  await mkdir(join(dir, "empty"), { recursive: true });
  await assert.rejects(
    () => runBench({ offline: true, config: "fabric", maxQuestions: 1, seedSnapshot: join(dir, "empty") }),
    /MemoryBenchWriteSideMissing/,
  );
});

test("write_side_snapshot_round_trips_and_keys_every_input", async () => {
  const { readdir, readFile, stat } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-snapshot-"));
  const produced = await runBench({ offline: true, config: "fabric", maxQuestions: 1, writeSnapshot: dir });
  const entries = await readdir(dir);
  assert.equal(entries.length, 1);
  const snapshot = join(dir, entries[0]);
  assert.ok((await stat(join(snapshot, "notes"))).isDirectory());

  const seeded = await runBench({ offline: true, config: "fabric", maxQuestions: 1, seedSnapshot: dir });
  assert.equal(seeded.timing.phases.ingestion.n, 0);
  assert.equal(seeded.timing.phases.restore.n, 1);
  assert.equal(seeded.status, produced.status);
  assert.equal(seeded.results.length, 1);
  // The read side reads the ingester's store: the same note files are present after seeding.
  const files = (await readdir(join(snapshot, "notes"), { recursive: true })).filter((file) => String(file).endsWith(".md"));
  assert.ok(files.length > 0);
  assert.ok((await readFile(join(snapshot, "notes", String(files[0])), "utf8")).length > 0);

  const { writeSideKey, writeSideCacheDir } = await import("./acceptance.mjs");
  const base = {
    config: "fabric-x",
    dataset: "longmemeval-s@98d7416c",
    productHash: "a".repeat(64),
    extractorModel: "opencode-go/mimo-v2.5",
    generation: "temperature=0;maxTokens=4096",
    ingestHash: "c".repeat(64),
  };
  const key = writeSideKey(base);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(writeSideKey({ ...base }), key);
  for (const [field, value] of [
    ["config", "fabric-x-tools"],
    ["dataset", "locomo@x"],
    ["productHash", "d".repeat(64)],
    ["extractorModel", "other/model"],
    ["generation", "temperature=1;maxTokens=4096"],
    ["ingestHash", "f".repeat(64)],
  ])
    assert.notEqual(writeSideKey({ ...base, [field]: value }), key, `${field} must change the key`);
  assert.throws(() => writeSideKey({ ...base, productHash: "" }), /productHash is required/);
  assert.match(await writeSideCacheDir(), /^[a-f0-9]{64}$/);
  assert.notEqual(await writeSideCacheDir({ config: "fabric-x" }), await writeSideCacheDir({ config: "fabric-x-tools" }));
});

test("fabric_x_exchanges_match_session_rounds", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const fixture = (await import("./fixtures/synthetic.json", { with: { type: "json" } })).default;
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-x-"));
  const report = await runBench({ offline: true, config: "fabric-x", maxQuestions: 1, phase: "write", writeSnapshot: dir });
  assert.equal(report.ingestion, "product-per-session", "the x arm ingests through the product write path");
  assert.equal(report.results[0].outcome, "ingested");
  const [snapshotId] = await readdir(dir);
  const root = join(dir, snapshotId, "notes");
  const files = (await readdir(root, { recursive: true }))
    .map(String)
    .filter((file) => file.includes("/exchanges/") && file.endsWith(".md"));
  const raw = fixture.questions[0];
  const sessions = causalSessions({
    ...raw,
    sessions: raw.sessions ?? fixture.sessions,
    date: raw.date ?? raw.sessions?.at(-1)?.date ?? fixture.sessions.at(-1).date,
  });
  const rounds = sessions.flatMap((session, index) => sessionRounds(session, index));
  assert.equal(files.length, rounds.length, "one exchange note per haystack round (the fixture has no tool payloads)");
  const matched = new Set();
  for (const file of files) {
    const text = await readFile(join(root, file), "utf8");
    const body = text
      .split(/\n---\n/)
      .at(-1)
      .trim();
    const round = rounds.find((candidate) => {
      const user = candidate.messages.find((message) => message.role === "user");
      const assistant = candidate.messages.find((message) => message.role === "assistant");
      return user !== undefined && assistant !== undefined && body === `user: ${user.text}\n\nassistant: ${assistant.text}`;
    });
    assert.ok(round, `archived exchange text is the round's user and assistant text: ${body.slice(0, 60)}`);
    const sources = JSON.parse(/^sources: (\[.*\])$/m.exec(text)[1]).map((source) => source.id);
    const user = round.messages.find((message) => message.role === "user");
    const assistant = round.messages.find((message) => message.role === "assistant");
    assert.deepEqual(sources, [`source:${user.id}`, `source:${assistant.id}`], "source ids are the session entries of the round");
    matched.add(round.id);
  }
  assert.equal(matched.size, rounds.length);
  // The producer's index is what a read-side arm uses: every archived note maps to its round.
  const index = JSON.parse(await readFile(join(dir, snapshotId, "exchange-rounds.json"), "utf8"));
  assert.deepEqual(new Set(Object.values(index)), new Set(rounds.map((round) => round.id)));
});

test("read_side_refuses_without_write_snapshot", async () => {
  const { writeSideUnavailable, orderJobs } = await import("./campaign.mjs");
  const { assertJobDependencies } = await import("./acceptance.mjs");
  const jobs = [
    { id: "read", suite: "longmemeval-s", config: "fabric-x-tools", writeSide: "write" },
    { id: "write", suite: "longmemeval-s", config: "fabric-x" },
  ];
  assert.doesNotThrow(() => assertJobDependencies(jobs));
  assert.deepEqual(
    orderJobs(jobs).map((job) => job.id),
    ["write", "read"],
  );
  const read = jobs[0];
  assert.equal(writeSideUnavailable(read, { producer: { status: "completed" }, snapshotPresent: true }), false);
  assert.equal(writeSideUnavailable(read, { producer: undefined, snapshotPresent: true }), true);
  assert.equal(writeSideUnavailable(read, { producer: { status: "failed" }, snapshotPresent: true }), true);
  assert.equal(writeSideUnavailable(read, { producer: { status: "completed" }, snapshotPresent: false }), true);
  assert.equal(writeSideUnavailable(jobs[1], { producer: undefined, snapshotPresent: false }), false, "a producer has no write side");
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-x-read-"));
  await assert.rejects(
    () => runBench({ offline: true, config: "fabric-x-tools", maxQuestions: 1, seedSnapshot: join(dir, "absent") }),
    /MemoryBenchWriteSideMissing/,
  );
});

test("legacy_direct_ingest_is_labelled_in_report", async () => {
  const legacy = await runBench({ offline: true, config: "fabric", maxQuestions: 1 });
  assert.equal(legacy.ingestion, "legacy-direct-ingest");
  const product = await runBench({ offline: true, config: "fabric-x", maxQuestions: 1 });
  assert.equal(product.ingestion, "product-per-session");
  const plain = await runBench({ offline: true, config: "full", maxQuestions: 1 });
  assert.equal(plain.ingestion, "none");
});

test("ingestion_respects_causal_cutoff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-causal-"));
  const question = {
    id: "causal-cutoff",
    ability: "knowledge-update",
    question: "What color is the project?",
    answers: ["amber"],
    date: "2024-01-02T00:00:00.000Z",
    sessions: [
      {
        id: "s1",
        date: "2024-01-01T00:00:00.000Z",
        messages: [
          { id: "u1", role: "user", text: "The project color is amber." },
          { id: "a1", role: "assistant", text: "Noted." },
        ],
      },
      {
        id: "s2",
        date: "2024-01-03T00:00:00.000Z",
        messages: [
          { id: "u2", role: "user", text: "The project color is now cobalt." },
          { id: "a2", role: "assistant", text: "Updated." },
        ],
      },
    ],
    oracle: { answer: "cobalt", sessions: [] },
    hasAnswer: true,
  };
  const report = await runBench({
    offline: true,
    config: "fabric-x",
    questions: [question],
    maxQuestions: 1,
    phase: "write",
    writeSnapshot: dir,
  });
  assert.equal(report.results[0].ingest.sessions, 1, "only the session dated at or before the question");
  const text = await (await import("node:fs/promises")).readFile(join(dir, "causal-cutoff", "exchange-rounds.json"), "utf8");
  assert.equal(Object.keys(JSON.parse(text)).length, 1);
  const { readdir: listFiles, readFile: readText } = await import("node:fs/promises");
  const notes = join(dir, "causal-cutoff", "notes");
  const files = (await listFiles(notes, { recursive: true })).map(String).filter((file) => file.includes("/exchanges/"));
  const written = await Promise.all(files.map((file) => readText(join(notes, file), "utf8")));
  assert.ok(
    written.every((body) => !body.includes("now cobalt")),
    "a future session never enters the store",
  );
});

test("offline_smoke_covers_new_configs", async () => {
  const report = await runBench({ offline: true, config: "fabric-x", maxQuestions: 1 });
  assert.equal(report.results.length, 1);
  assert.equal(report.ingestion, "product-per-session");
  assert.equal(report.memoryConfig.fabric.exchanges.enabled, true, "fabric-x archives exchanges");
  assert.deepEqual(report.memoryConfig.fabric.delivery.priming.inject.kinds, ["exchange"]);
  // Plan 219 Task 3: the `fabric-xc` arms ran session consolidation and fail closed by name.
  for (const config of ["fabric-xc", "fabric-xc-agentic", "fabric-xc-tools"])
    await assert.rejects(
      runBench({ offline: true, config, maxQuestions: 1 }),
      /fabric-xc arms ran session consolidation, retired by plan 219 Task 3/,
    );
});

test("fabric_x_delivery_diagnostic_describes_the_product_store", async () => {
  const { readFile } = await import("node:fs/promises");
  const product = JSON.parse(await readFile("docs/_evidence/memory-bench/188.9/delivery-development-fabric-x.json", "utf8"));
  const direct = JSON.parse(await readFile("docs/_evidence/memory-bench/188.9/delivery-development.json", "utf8"));
  assert.equal(product.storeSource, "product-snapshot");
  assert.equal(product.injectionRenderer, "excerpt");
  assert.equal(product.questions, 140);
  assert.equal(direct.questions, 140);
  // The exchange store carries the assistant reply (and no date prefix) instead of an episode
  // round, so stages move by a few questions; a large drift means the product write path changed.
  const before = direct.summary.byStage;
  const after = product.summary.byStage;
  const stages = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const stage of stages) assert.ok(Math.abs((before[stage] ?? 0) - (after[stage] ?? 0)) <= 4, `${stage} drifted`);
  const directReached = direct.rows.filter((row) => row.candidateGold > 0).length;
  const productReached = product.rows.filter((row) => row.candidateGold > 0).length;
  assert.ok(Math.abs(directReached - productReached) <= 6, "the product store recalls the labelled evidence about as often");
});

test("screen_v1_draw_is_deterministic_and_stratified", async () => {
  const { drawScreenV1 } = await import("./datasets.mjs");
  const screen = (await import("./screen-v1.json", { with: { type: "json" } })).default;
  const drawn = drawScreenV1();
  assert.deepEqual(drawn, screen.abilities, "the committed draw matches the frozen salt");
  assert.deepEqual(drawScreenV1(), drawn);
  const confirmatory = (await import("./confirmatory.json", { with: { type: "json" } })).default;
  const heldout = (await import("./heldout-v2.json", { with: { type: "json" } })).default;
  const devIds = new Set(Object.values(confirmatory.abilities).flat());
  const heldIds = new Set(Object.values(heldout.abilities).flat());
  assert.equal(Object.keys(drawn).length, 7);
  for (const [ability, ids] of Object.entries(drawn)) {
    assert.equal(ids.length, 5, `${ability} needs five ids`);
    assert.equal(new Set(ids).size, 5);
    for (const id of ids) {
      assert.ok(devIds.has(id), `${id} is a development id`);
      assert.ok(!heldIds.has(id), `${id} must not be held out`);
    }
  }
  assert.equal(new Set(Object.values(drawn).flat()).size, 35);
});

// --- Plan 188.10 Task 2: held-out v3 and the multi-session development screen -----------------

test("heldout_v3_draw_is_label_blind_and_frozen", async () => {
  const { createHash } = await import("node:crypto");
  const { drawHeldoutV3, HELDOUT_V3_SALT, HELDOUT_V3_STRATA } = await import("./datasets.mjs");
  const heldout = (await import("./heldout-v3.json", { with: { type: "json" } })).default;
  const rows = Object.keys(HELDOUT_V3_STRATA).flatMap((ability) =>
    Array.from({ length: 50 }, (_, i) => ({
      id: `${ability}-${i}`,
      ability,
      question: `question ${i}`,
      answers: [`answer ${i}`],
      sessions: [{ messages: [{ text: `PRIVATE_${i}` }] }],
    })),
  );
  const drawn = drawHeldoutV3(rows);
  const hash = (id) => createHash("sha256").update(`${HELDOUT_V3_SALT}:${id}`).digest("hex");
  assert.deepEqual(Object.keys(drawn), Object.keys(HELDOUT_V3_STRATA));
  for (const [ability, size] of Object.entries(HELDOUT_V3_STRATA)) {
    const expected = rows
      .filter((row) => row.ability === ability)
      .map((row) => row.id)
      .sort((a, b) => hash(a).localeCompare(hash(b)))
      .slice(0, size);
    assert.deepEqual(drawn[ability], expected, `${ability} is salted and ascending`);
  }
  // Label-blind: answers, questions and haystacks never reach the draw.
  const mutated = rows.map((row) => ({ ...row, question: "mutated", answers: ["mutated"], sessions: [], answerSessionIds: ["x"] }));
  assert.deepEqual(drawHeldoutV3(mutated), drawn);
  assert.deepEqual(drawHeldoutV3([...rows].reverse()), drawn);
  // Short stratum: 39 multi-session candidates cannot fill 40.
  assert.throws(() => drawHeldoutV3(rows.filter((row) => row.ability !== "multi-session" || Number(row.id.split("-").at(-1)) > 10)), {
    name: "MemoryBenchDatasetError",
  });
  // The frozen file is a hash chain over the same facts, with the residual pool that bounds it.
  assert.equal(heldout.seed, HELDOUT_V3_SALT);
  assert.equal(heldout.datasetSha256.length, 64);
  assert.deepEqual(heldout.exclusions, ["base", "targeted", "confirmatory", "heldout-v2"]);
  assert.deepEqual(heldout.residualPool, {
    "multi-session": 71,
    "knowledge-update": 22,
    "temporal-reasoning": 77,
    "single-session-user": 14,
    "single-session-assistant": 6,
  });
  const ids = Object.values(heldout.abilities).flat().sort();
  assert.equal(ids.length, 100);
  assert.equal(heldout.idsHash, createHash("sha256").update(JSON.stringify(ids)).digest("hex"));
  const { fileHash, ...rest } = heldout;
  assert.equal(fileHash, createHash("sha256").update(JSON.stringify(rest)).digest("hex"));
  // A different salt draws different ids, so the frozen file hash no longer describes the draw.
  assert.notEqual(
    createHash("sha256")
      .update(JSON.stringify({ ...rest, seed: "prism-188.10-memory-bench-v4" }))
      .digest("hex"),
    fileHash,
  );
});

test("heldout_v3_excludes_every_prior_partition", async () => {
  const { selectQuestions } = await import("./datasets.mjs");
  const heldout = (await import("./heldout-v3.json", { with: { type: "json" } })).default;
  const confirmatory = (await import("./confirmatory.json", { with: { type: "json" } })).default;
  const prior = (await import("./heldout-v2.json", { with: { type: "json" } })).default;
  const ids = Object.values(heldout.abilities).flat();
  const development = new Set(Object.values(confirmatory.abilities).flat());
  const v2 = new Set(Object.values(prior.abilities).flat());
  const excluded = new Set([
    ...Object.values(subsets.longmemeval.base).flat(),
    ...Object.values(subsets.longmemeval.targeted).flat(),
    ...development,
  ]);
  assert.equal(ids.length, 100);
  assert.equal(new Set(ids).size, 100);
  assert.ok(
    ids.every((id) => !excluded.has(id)),
    "no base, targeted or development id",
  );
  // The v3 manifest refuses a development or prior held-out id.
  assert.ok(ids.every((id) => !development.has(id) && !v2.has(id)));
  const rows = ids.map((id) => ({ id }));
  assert.equal(selectQuestions(rows, "longmemeval-s", { subset: "heldout-v3" }).length, 100);
  assert.throws(() => selectQuestions(rows.slice(1), "longmemeval-s", { subset: "heldout-v3" }), /Pinned subset/);
});

test("screen_ms_v1_is_development_only_and_refuses_v3", async () => {
  const { createHash } = await import("node:crypto");
  const { drawScreenMsV1, SCREEN_MS_V1_SALT, SCREEN_MS_V1_DEVELOPMENT_COUNT } = await import("./datasets.mjs");
  const screen = (await import("./screen-ms-v1.json", { with: { type: "json" } })).default;
  const drawn = drawScreenMsV1();
  assert.deepEqual(drawn, screen.abilities, "the committed draw matches the frozen salt");
  assert.deepEqual(drawScreenMsV1(), drawn);
  assert.equal(screen.salt, SCREEN_MS_V1_SALT);
  assert.equal(screen.developmentOnly, true);
  const confirmatory = (await import("./confirmatory.json", { with: { type: "json" } })).default;
  const prior = (await import("./heldout-v2.json", { with: { type: "json" } })).default;
  const heldout = (await import("./heldout-v3.json", { with: { type: "json" } })).default;
  const v1 = (await import("./screen-v1.json", { with: { type: "json" } })).default;
  const development = new Set([
    ...Object.values(confirmatory.abilities).flat(),
    ...Object.values(subsets.longmemeval.targeted).flat(),
    ...Object.values(prior.abilities).flat(),
  ]);
  const live = new Set(Object.values(heldout.abilities).flat());
  const ids = Object.values(drawn).flat();
  assert.equal(ids.length, 60);
  assert.equal(new Set(ids).size, 60);
  assert.ok(
    ids.every((id) => development.has(id)),
    "every screen id is development data",
  );
  assert.ok(
    ids.every((id) => !live.has(id)),
    "the screen never touches the held-out v3 draw",
  );
  // Multi-session: all 20 prior held-out ids, then a fresh 10 from the development pool.
  const multi = drawn["multi-session"];
  assert.equal(multi.length, 30);
  assert.deepEqual(multi.slice(0, 20), prior.abilities["multi-session"]);
  const pool = new Set(subsets.longmemeval.targeted["multi-session"]);
  const fresh = multi.slice(20);
  assert.equal(fresh.length, SCREEN_MS_V1_DEVELOPMENT_COUNT);
  assert.ok(fresh.every((id) => pool.has(id) && !prior.abilities["multi-session"].includes(id)));
  // The other six abilities are screen-v1's 30 non-multi-session ids, five each.
  for (const [ability, list] of Object.entries(v1.abilities)) {
    if (ability === "multi-session") continue;
    assert.deepEqual(drawn[ability], list);
  }
  const sorted = ids.slice().sort();
  assert.equal(screen.idsHash, createHash("sha256").update(JSON.stringify(sorted)).digest("hex"));
  const { fileHash, ...rest } = screen;
  assert.equal(fileHash, createHash("sha256").update(JSON.stringify(rest)).digest("hex"));
  const rows = ids.map((id) => ({ id }));
  assert.equal(selectQuestions(rows, "longmemeval-s", { subset: "screen-ms-v1" }).length, 60);
  assert.throws(() => selectQuestions(rows.slice(1), "longmemeval-s", { subset: "screen-ms-v1" }), /Pinned subset/);
});

/**
 * A two-session fixture whose product store holds one superseded fact and one active fact, so the
 * multi-session diagnostic is exercised end to end against the same code the CLI runs.
 */
async function multiSessionFixture({ instances = false } = {}) {
  const { createMarkdownMemoryStores } = await import("@arnilo/prism-memory-system/core/fabric");
  const { createMemory, createLongTermMemory, resolveMemoryFabricConfig } = await import("@arnilo/prism-memory-system");
  const { BENCH_SCOPE } = await import("./bench-scope.mjs");
  const { EXCHANGE_ROUNDS_FILE } = await import("./replay.mjs");
  const dir = await mkdtemp(join(tmpdir(), "prism-ms-diagnostics-"));
  const question = {
    id: instances ? "q-ms-instances" : "q-ms-1",
    ability: "multi-session",
    question: instances ? "Which doctors has the user seen?" : "Which coffee brand does the user keep buying?",
    date: "2024-03-10",
    evidence: ["m-old", "m-new"],
    answerSessionIds: ["s1", "s2"],
    sessions: [
      {
        id: "s1",
        date: "2024-01-02",
        messages: [
          {
            id: "m-old",
            role: "user",
            text: instances ? "I saw a doctor, Dr. Patel, about a rash." : "I buy Sourceless Roasters coffee every week.",
            hasAnswer: true,
          },
        ],
      },
      {
        id: "s2",
        date: "2024-02-05",
        messages: [
          {
            id: "m-new",
            role: "user",
            text: instances ? "I saw a doctor, Dr. Ruiz, about chest pain." : "I switched to Blackwater Coffee now.",
            hasAnswer: true,
          },
        ],
      },
      {
        id: "s3",
        date: "2024-03-01",
        messages: [
          { id: "m-weather", role: "user", text: "The weather is grey today." },
          { id: "m-reply", role: "assistant", text: "Grey indeed." },
        ],
      },
    ],
  };
  const rounds = question.sessions.flatMap((session, index) => sessionRounds(session, index));
  const questionRoot = join(dir, encodeURIComponent(question.id));
  const stores = await createMarkdownMemoryStores({ root: join(questionRoot, "notes") });
  const memory = createMemory({ ...BENCH_SCOPE, vectorStore: stores.vectorStore });
  const config = resolveMemoryFabricConfig({
    retrieval: "lexical",
    delivery: { priming: { inject: { query: "task", kinds: ["fact", "exchange"] } } },
  });
  const { scopes: _scopes, tools: _tools, store: _store, ...fabricOptions } = config;
  const fabric = createLongTermMemory({ memory, vectorStore: stores.vectorStore, ...fabricOptions });
  const exchangeRounds = {};
  const exchangeIdByRound = {};
  for (const round of rounds) {
    const note = await fabric.remember({ kind: "exchange", content: round.text, scope: "project" });
    exchangeRounds[note.id] = round.id;
    exchangeIdByRound[round.id] = note.id;
  }
  const link = (roundId) => [{ id: exchangeIdByRound[roundId], relation: "evidence" }];
  const oldFact = await fabric.remember({
    kind: "fact",
    // Plan 188.10 Task 6: the instance variant carries category keywords and no key at all.
    content: instances ? "The user saw a dermatologist, Dr. Patel, about a rash." : "Coffee brand: Sourceless Roasters.",
    scope: "project",
    ...(instances ? { keywords: ["doctor", "health", "appointment"] } : { key: "coffee.brand" }),
    tRef: "2024-01-02T00:00:00.000Z",
    links: link("s1-r0"),
  });
  await fabric.remember({
    kind: "fact",
    content: instances ? "The user saw a cardiologist, Dr. Ruiz, about chest pain." : "Coffee brand: Blackwater.",
    scope: "project",
    ...(instances ? { keywords: ["doctor", "health", "appointment"] } : { key: "coffee.brand", supersedes: oldFact.id }),
    tRef: "2024-02-05T00:00:00.000Z",
    links: link("s2-r0"),
  });
  await stores.close();
  await writeFile(join(questionRoot, EXCHANGE_ROUNDS_FILE), JSON.stringify(exchangeRounds));
  return { dir, question };
}

test("fabric_x_tools_keeps_memory_tools_and_injection", async () => {
  const { isToolsConfig, memoryConfigs, resolvedMemoryConfigs } = await import("./ablations.mjs");
  // Plan 188.10 Task 4: the product's shape is passive injection *and* tools; agentic is tools only.
  assert.equal(isToolsConfig("fabric-x-tools"), true);
  assert.equal(isToolsConfig("fabric-agentic"), true);
  // `replay.mjs` strips `memory.*` only when this is false.
  for (const config of ["fabric-x", "fabric", "fabric-hybrid", "om+fabric"])
    assert.equal(isToolsConfig(config), false, `${config} keeps the shipped no-tools passive shape`);
  const x = memoryConfigs({ config: "fabric-x-tools" });
  // Plan 188.11 Task 3: the arm is the conversational preset; the resolved values are the 188.10 arm's.
  assert.equal(x.fabric.preset, "conversational");
  const resolvedX = resolvedMemoryConfigs(x).fabric;
  assert.deepEqual(resolvedX.delivery.priming.inject, { query: "task", kinds: ["exchange"] });
  assert.equal(resolvedX.exchanges.enabled, true);
  // The agentic arm is unchanged: tools only, no passive injection.
  assert.equal(memoryConfigs({ config: "fabric-agentic" }).fabric.delivery.priming.inject, false);
  // The solver protocol is unchanged.
  const { BENCH_MAX_TURNS } = await import("./replay.mjs");
  assert.deepEqual(BENCH_MAX_TURNS, { standard: 8, coding: 250 });
});

test("bench_write_generation_does_not_change_answer_generation", async () => {
  const { parseArgs } = await import("./run.mjs");
  const { writeGeneration } = await import("./ablations.mjs");
  // Plan 219 Task 3: the extractor budget flags fed session consolidation and fail closed by name.
  for (const flags of [
    ["--write-output-tokens", "8192"],
    ["--write-thinking", "low"],
  ])
    assert.throws(() => parseArgs(flags), /retired by plan 219 Task 3/);
  // The manifest records the write generation beside — never inside — the answer generation.
  assert.deepEqual(writeGeneration({}), { temperature: 0, maxTokens: 4096 });
  assert.equal(writeGeneration({ offline: true }), null);
  const report = await runBench({ offline: true, config: "fabric-x", maxQuestions: 1, phase: "write" });
  assert.equal(report.generation, null, "offline runs record no live generation");
  assert.equal(report.writeGeneration, null);
});

test("write_side_key_separates_extractor_budgets", async () => {
  const { writeSideKey, writeSideCacheDir } = await import("./acceptance.mjs");
  const base = {
    config: "fabric-x",
    dataset: "longmemeval-s@98d7416c",
    productHash: "a".repeat(64),
    extractorModel: "opencode-go/mimo-v2.5",
    generation: "temperature=0;maxTokens=4096",
    ingestHash: "c".repeat(64),
  };
  const key = writeSideKey(base);
  assert.equal(writeSideKey({ ...base, writeGeneration: "temperature=0;maxTokens=4096" }), key, "the default is explicit");
  assert.notEqual(writeSideKey({ ...base, writeGeneration: "temperature=0;maxTokens=8192;thinkingLevel=low" }), key);
  assert.throws(() => writeSideKey({ ...base, writeGeneration: "" }), /writeGeneration is required/);
  assert.notEqual(
    await writeSideCacheDir({ writeGeneration: "temperature=0;maxTokens=8192" }),
    await writeSideCacheDir({ writeGeneration: "temperature=0;maxTokens=4096" }),
  );
});

test("multi_session_diagnostic_reports_reachability_without_text", async () => {
  const { multiSessionDiagnostic } = await import("./retrieval-diagnostics.mjs");
  const { rm } = await import("node:fs/promises");
  const { dir, question } = await multiSessionFixture();
  try {
    const report = await multiSessionDiagnostic({ suite: "longmemeval-s", subset: "screen-ms-v1", storeFrom: dir, questions: [question] });
    assert.equal(report.questions, 1);
    assert.equal(report.protocol, "multi-session-recall-v1");
    assert.equal(report.storeSource, "product-snapshot");
    assert.equal(report.summary.neededRounds, 2);
    assert.equal(report.summary.sessionsSpanned, 2);
    // Both needed rounds share "coffee"/"buy" with the question.
    assert.equal(report.summary.reachableRounds, 2);
    assert.equal(report.summary.questionsAllReachable, 1);
    const row = report.rows[0];
    assert.deepEqual(
      row.rounds.map((round) => round.id),
      ["s1-r0", "s2-r0"],
    );
    assert.ok(row.rounds.every((round) => round.reachable && Number.isInteger(round.rank) && round.rank >= 1));
    assert.deepEqual(row.allNeededAt, { 10: true, 20: true, uncapped: true });
    // Plan 219.1 Task 9: the inject floor reads the unweighted term share, so both needed rounds are delivered. (Under
    // Task 3's IDF-weighted floor the question's absent "keep" sank the s2 round to 0.15: reachable but not shown,
    // the small-store loss gate M-T's row T9 now measures.)
    assert.equal(row.allNeededVisible, true);
    assert.equal(report.summary.passiveVisible, 1);
    assert.equal(report.summary.partialEvidence, 0);
    // Text-free: ids, ranks, counts and booleans only.
    const text = JSON.stringify(report);
    for (const secret of ["Sourceless", "Blackwater", "coffee", "weather", "Grey indeed", question.question])
      assert.ok(!text.includes(secret), `no question, note or fact text: ${secret}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supersession_loss_counts_needed_round_whose_fact_is_superseded", async () => {
  const { multiSessionDiagnostic } = await import("./retrieval-diagnostics.mjs");
  const { rm } = await import("node:fs/promises");
  const { dir, question } = await multiSessionFixture();
  try {
    const report = await multiSessionDiagnostic({ suite: "longmemeval-s", subset: "screen-ms-v1", storeFrom: dir, questions: [question] });
    // Two links, one per needed round; only the newer keyed instance is active.
    assert.equal(report.summary.facts.linkedRounds, 2);
    assert.equal(report.summary.facts.activeRounds, 1);
    assert.equal(report.summary.facts.supersessionLostRounds, 1);
    assert.equal(report.summary.facts.factsPerNeededRound, 1);
    const [older, newer] = report.rows[0].rounds;
    assert.deepEqual([older.activeFacts, older.supersededFacts], [0, 1]);
    assert.deepEqual([newer.activeFacts, newer.supersededFacts], [1, 0]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("instance_facts_leave_no_supersession_loss", async () => {
  const { multiSessionDiagnostic } = await import("./retrieval-diagnostics.mjs");
  const { rm } = await import("node:fs/promises");
  const { dir, question } = await multiSessionFixture({ instances: true });
  try {
    const report = await multiSessionDiagnostic({ suite: "longmemeval-s", subset: "screen-ms-v1", storeFrom: dir, questions: [question] });
    // Plan 188.10 Task 6: two visits, two notes; the instance rule keeps the first one active.
    assert.equal(report.summary.neededRounds, 2);
    assert.equal(report.summary.reachableRounds, 2, "the category word reaches both rounds");
    assert.equal(report.summary.facts.activeRounds, 2, "each instance is its own covering fact");
    assert.equal(report.summary.facts.supersessionLostRounds, 0, "an un-keyed instance supersedes nothing");
    assert.equal(report.summary.facts.factsPerNeededRound, 1);
    assert.deepEqual(
      report.rows[0].rounds.map((round) => [round.activeFacts, round.supersededFacts]),
      [
        [1, 0],
        [1, 0],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi_session_diagnostic_refuses_heldout_v3_and_a_missing_snapshot", async () => {
  const { multiSessionDiagnostic } = await import("./retrieval-diagnostics.mjs");
  await assert.rejects(
    multiSessionDiagnostic({ suite: "longmemeval-s", subset: "heldout-v3", storeFrom: "/nonexistent" }),
    MemoryBenchDatasetError,
  );
  await assert.rejects(
    multiSessionDiagnostic({ suite: "longmemeval-s", subset: "screen-ms-v1", storeFrom: join(tmpdir(), "prism-no-such-snapshot") }),
    /no product store snapshot/,
  );
  await assert.rejects(multiSessionDiagnostic({ suite: "longmemeval-s", subset: "screen-ms-v1" }), /needs --store-from/);
});

test("runner_accepts_the_two_new_longmemeval_subsets", async () => {
  const { spawnSync } = await import("node:child_process");
  for (const subset of ["heldout-v3", "screen-ms-v1"]) {
    const run = spawnSync(process.execPath, ["scripts/memory-bench/run.mjs", "--suite", "longmemeval-s", "--subset", subset], {
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.doesNotMatch(`${run.stdout}${run.stderr}`, /invalid subset/, `${subset} is a known subset`);
    assert.match(`${run.stdout}${run.stderr}`, /provider, model and judge required/, "validation reaches the provider check");
  }
  const bad = spawnSync(process.execPath, ["scripts/memory-bench/run.mjs", "--suite", "longmemeval-s", "--subset", "heldout-v4"], {
    encoding: "utf8",
  });
  assert.match(`${bad.stdout}${bad.stderr}`, /invalid subset/);
});

test("diagnostics_refuse_heldout_v3", async () => {
  const { diagnoseRetrieval } = await import("./retrieval-diagnostics.mjs");
  // Refusal happens before any dataset read.
  await assert.rejects(ceilingScan({ suite: "longmemeval-s", subset: "heldout-v3" }), MemoryBenchDatasetError);
  await assert.rejects(diagnoseRetrieval({ suite: "longmemeval-s", subset: "heldout-v3" }), MemoryBenchDatasetError);
});

// --- Plan 188.9 Task 5: evidence-sized delivery ---------------------------------------------

test("defaults_match_pre_registered_grid_choice", async () => {
  const { readFile } = await import("node:fs/promises");
  const { chooseDeliveryDefaults, INJECT_DEFAULTS } = await import("./retrieval-diagnostics.mjs");
  const { memoryFabricConfigSchema } = await import("../../packages/memory/system/src/ltm/config.ts");
  const report = JSON.parse(await readFile("docs/_evidence/memory-bench/188.9/ceiling-development.json", "utf8"));
  const chosen = chooseDeliveryDefaults(report);
  assert.deepEqual(chosen, {
    budgetTokens: INJECT_DEFAULTS.budgetTokens,
    topK: INJECT_DEFAULTS.topK,
    minSimilarity: INJECT_DEFAULTS.minSimilarity,
  });
  assert.deepEqual(chosen, { budgetTokens: 4000, topK: 12, minSimilarity: 0.2 });
  // The schema's declared defaults are the same cell, so a caller reading the schema sees the truth.
  const inject = memoryFabricConfigSchema.properties.delivery.properties.priming.anyOf[1].properties.inject.anyOf[1].properties;
  assert.deepEqual(
    {
      budgetTokens: inject.budgetTokens.default,
      topK: inject.topK.default,
      minSimilarity: inject.minSimilarity.default,
    },
    chosen,
  );
  assert.deepEqual(
    { minScore: inject.minScore.default, fullTextScore: inject.fullTextScore.default },
    { minScore: INJECT_DEFAULTS.minScore, fullTextScore: INJECT_DEFAULTS.fullTextScore },
  );
  // Rejected neighbours are still in the evidence: the chosen cell is not the cheapest, but no 4k cell
  // delivers more evidence, and the next step up costs more than a third again.
  const cell = (budgetTokens, topK, minSimilarity) =>
    report.cells.find(
      (row) => row.budgetTokens === budgetTokens && row.topK === topK && row.minSimilarity === minSimilarity && row.renderer === "excerpt",
    );
  const abilities = ["knowledge-update", "multi-session", "temporal-reasoning", "single-session-user", "single-session-assistant"];
  const s = (row) => abilities.reduce((sum, ability) => sum + row.byAbility[ability].allNeededVisible, 0);
  assert.ok(s(cell(4000, 8, 0.2)) < s(cell(4000, 12, 0.2)));
  assert.ok(cell(6000, 12, 0.2).tokensMean > cell(4000, 12, 0.2).tokensMean * 1.3);
});

test("judge_pacer_spaces_calls_to_the_hourly_quota", async () => {
  let clock = 0;
  const slept = [];
  const pace = createJudgePacer({
    perHour: 3600,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
  });
  await pace();
  await pace();
  await pace();
  assert.deepEqual(slept, [1000, 1000], "one second apart at 3600/hour, the first call is free");
  const off = createJudgePacer({ perHour: 0 });
  await off();
  await off();
  assert.equal(slept.length, 2, "disabled pacing never sleeps");
});

test("free_route_pacer_is_shared_across_solver_and_judges", async () => {
  let clock = 0;
  const slept = [];
  // One instance is handed to the solver (state.pace) and to both judges (judgePace), so 20 calls
  // per minute is an account-wide budget, not 20 per role.
  const pace = createFreeRoutePace({
    perMinute: 20,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  await pace();
  await pace();
  await pace();
  assert.deepEqual(slept, [3000, 3000], "three calls across roles are spaced 3s apart at 20/min");
  assert.throws(() => createFreeRoutePace({ perMinute: 25, freeOnly: true }), /at most 20 requests per minute/);
  assert.equal(createFreeRoutePace({ perMinute: "", freeOnly: false }), null, "paid routes keep the per-model pacer");
  assert.equal(
    typeof createFreeRoutePace({ perMinute: "", freeOnly: true, sleep: async () => {} }),
    "function",
    "free routes default to 20/min",
  );
});

test("a_dropped_socket_is_retried_for_both_answers_and_judges", async () => {
  const dropped = { status: "failed", error: { code: "ECONNRESET", message: "socket hang up" } };
  assert.equal(isTransportFailure(dropped), true);
  assert.equal(isTransportFailure({ status: "completed" }), false);
  // An intermittent content-filter refusal is re-asked like a dropped stream.
  assert.equal(
    isTransportFailure({
      status: "failed",
      error: {
        code: "400",
        message: "x",
        cause: { message: "400 InternalError.Algo.DataInspectionFailed: Input text data may contain inappropriate content." },
      },
    }),
    true,
  );
  // One oversized stream event loses the stream, not the question.
  assert.equal(
    isTransportFailure({ status: "failed", error: { code: "sse_event_overflow", message: "SSE event exceeded 262144 bytes" } }),
    true,
  );
  assert.equal(isTransportFailure({ status: "failed", error: { code: "ERR_PRISM_RUN_LIMIT", message: "ECONNRESET" } }), false);
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:ECONNRESET")), true);
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:23", { cause: { name: "TimeoutError" } })), true);
  assert.equal(isRetryableJudgeFailure(new Error("MemoryBenchJudgeError:model_unavailable")), false);
});

test("full_rejects_oversized_history_before_provider_and_bounded_arm_reports_it", async () => {
  const question = {
    ...retryQuestion,
    sessions: [
      {
        ...retryQuestion.sessions[0],
        messages: [
          { id: "large", role: "user", text: "x".repeat(16000) },
          { id: "reply", role: "assistant", text: "Okay." },
        ],
      },
    ],
  };
  for (const config of ["full", "full-truncated"]) {
    const state = benchState();
    let calls = 0;
    const base = mockProvider(state);
    const provider = {
      id: "mock",
      async *generate(request) {
        calls++;
        yield* base.generate(request);
      },
    };
    const result = await replay(
      question,
      {
        config,
        suite: "longmemeval-s",
        modelConfig: { provider: "mock", model: "m" },
        inputCap: 2000,
      },
      [provider],
      state,
    );
    assert.equal(result.contextEligibility.completeHistory, false);
    assert.equal(result.contextEligibility.removedSourceMessages, 2);
    assert.equal(result.truncated, true);
    if (config === "full") {
      assert.equal(calls, 0);
      assert.equal(result.outcome, "comparator_ineligible");
      assert.equal(result.answer, undefined);
    } else {
      assert.equal(calls, 1);
      assert.equal(result.contextEligibility.eligible, true);
    }
  }
});

test("comparator_policy_invalidates_old_resume_and_reports_eligibility", async () => {
  const { protocolFingerprint } = await import("./run.mjs");
  const report = await runBench({ offline: true, config: "full", maxQuestions: 1 });
  assert.equal(report.comparatorContext.effectiveInputCap, report.inputCap);
  assert.equal(report.comparatorContext.requestHeadroomTokens, 1024);
  assert.equal(report.comparatorEligibility.completeHistoryQuestions, 1);
  const old = { ...report };
  delete old.comparatorPolicyVersion;
  old.protocolHash = protocolFingerprint(old);
  assert.notEqual(protocolFingerprint(old), protocolFingerprint(report));
  await assert.rejects(runBench({ offline: true, config: "full", maxQuestions: 1, resume: old }), /MemoryBenchResumeMismatch/);
  const rejected = summarize({
    ...report,
    results: [
      {
        id: "q",
        ability: "x",
        truncated: true,
        outcome: "comparator_ineligible",
        contextEligibility: { eligible: false, completeHistory: false },
      },
    ],
  });
  assert.equal(rejected.abilities.x.accuracy, null);
  assert.equal(rejected.comparatorEligibility.ineligibleQuestions, 1);
});

test("analysis_revision_refuses_incompatible_prior_cells", async () => {
  const { protocolFingerprint, runPathFingerprint, reuseSource } = await import("./run.mjs");
  const current = await runBench({ offline: true, config: "full", maxQuestions: 1 });
  const prior = { ...current, status: "completed" };
  delete prior.analysisVersion;
  const ids = current.results.map((row) => row.id);
  prior.protocolHash = protocolFingerprint(prior);
  prior.runPathFingerprint = await runPathFingerprint(prior, { ids, inputCap: prior.inputCap });
  assert.notEqual(protocolFingerprint(prior), protocolFingerprint(current));
  await assert.rejects(runBench({ offline: true, config: "full", maxQuestions: 1, resume: prior }), /MemoryBenchResumeMismatch/);
  await assert.rejects(reuseSource({ report: current, sourcePath: prior, ids }), /run-path fingerprint differs/);
});

test("run_limit_is_not_relabelled_as_abstention_or_retrieval_failure", () => {
  for (const ability of ["abstention", "temporal"]) {
    assert.equal(stageFromCounts({ correct: false, outcome: "run_limit", ability, goldRounds: 2 }), "run_limit");
  }
  assert.equal(stageFromCounts({ correct: false, outcome: "error", goldRounds: 2 }), "transport_setup_error");
  assert.equal(stageFromCounts({ correct: false, outcome: "comparator_ineligible", goldRounds: 2 }), "comparator_ineligible");
  assert.equal(stageFromCounts({ correct: false, goldRounds: 2, unknownSourceReferences: 1 }), "gold_unknown");
  assert.equal(stageFromCounts({ correct: false, ability: "abstention", goldRounds: 0 }), "abstention_error");
});

test("restage_preserves_outcomes_and_refuses_heldout", () => {
  const row = { id: "q", answerCorrect: false, stage: "candidate_gap", outcome: "run_limit", goldRounds: 2 };
  assert.equal(restageReport({ subset: "dev", rows: [row] }).rows[0].stage, "run_limit");
  assert.throws(() => restageReport({ subset: "heldout-a", rows: [row] }), /held-out/);
  assert.equal(
    stageFromCounts({ correct: false, goldRounds: 1, candidateGold: 1, selectedGold: 1, unknownSourceReferences: 1 }),
    "gold_unknown",
  );
});

test("free_only_benchmark_routes_reject_unknown_and_paid_prices", async () => {
  const { isFreeBenchmarkModel } = await import("./run.mjs");
  assert.equal(isFreeBenchmarkModel({ provider: "openrouter", model: "vendor/model:free", cost: { input: 0, output: 0 } }), true);
  assert.equal(isFreeBenchmarkModel({ provider: "openrouter", model: "vendor/model:free", cost: { input: 1, output: 0 } }), false);
  assert.equal(isFreeBenchmarkModel({ provider: "openrouter", model: "vendor/model:free" }), false);
  assert.equal(isFreeBenchmarkModel({ provider: "commandcode", model: "reflection/beam:free" }), true);
  assert.equal(isFreeBenchmarkModel({ provider: "commandcode", model: "poolside/laguna-s-2.1-free" }), true);
  assert.equal(isFreeBenchmarkModel({ provider: "commandcode", model: "gpt-5.6-luna" }), false);
  assert.equal(isFreeBenchmarkModel({ provider: "hyper", model: "free" }), false);
  // Plan 214 Task 5b: the pool's group name is the authorization, and only at exactly zero cost.
  assert.equal(isFreeBenchmarkModel({ provider: "litellm", model: "prism-free/gpt-oss-20b@groq", cost: { input: 0, output: 0 } }), true);
  assert.equal(isFreeBenchmarkModel({ provider: "litellm", model: "gpt-oss-20b@groq", cost: { input: 0, output: 0 } }), false);
  assert.equal(isFreeBenchmarkModel({ provider: "litellm", model: "prism-free/priced", cost: { input: 0, output: 2 } }), false);
  assert.equal(isFreeBenchmarkModel({ provider: "litellm", model: "prism-free/unknown-cost" }), false);
});

test("provider_list_includes_the_litellm_pool", async () => {
  const { PROVIDERS, liveProviders } = await import("./run.mjs");
  const litellm = PROVIDERS.litellm;
  assert.equal(litellm.create, "createLiteLLMProvider");
  assert.equal(litellm.list, "listLiteLLMModels");
  assert.equal(litellm.secret, "LITELLM_API_KEY");
  assert.match(litellm.url, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
  // The refusal text names every supported provider, so a typo does not read as "unknown host".
  await assert.rejects(
    liveProviders([{ provider: "nope", model: "x" }], "/tmp"),
    /hyper, opencode-go, openrouter, commandcode, kilo, litellm, ollama-cloud, anthropic, bedrock, openai-codex/,
  );
});

test("free_product_only_keeps_paid_panel_separate_and_pins_answer_billing", async () => {
  const { parseArgs, protocolFingerprint, runPathFingerprint } = await import("./run.mjs");
  const parsed = parseArgs(["--free-product-only", "--bounded-wire"]);
  assert.equal(parsed.freeProductOnly, true);
  assert.equal(parsed.freeOnly, undefined);
  assert.equal(parsed.boundedWire, true);
  const report = { suite: "beam-100k", provider: "openrouter", model: "answer:free", freeOnly: false, boundedWire: true };
  assert.notEqual(protocolFingerprint(report), protocolFingerprint({ ...report, freeProductOnly: true }));
  assert.notEqual(await runPathFingerprint(report), await runPathFingerprint({ ...report, freeProductOnly: true }));
});

test("ltm_arm_aliases_resolve_to_historical_ids", async () => {
  // Plan 216 Task 5: the component names are accepted at the entry point; reports keep the historical arm id.
  const { ARM_ALIASES, canonicalArm, memoryConfigs } = await import("./ablations.mjs");
  assert.equal(canonicalArm("session+ltm"), "om+fabric");
  assert.equal(canonicalArm("ltm-x-tools"), "fabric-x-tools");
  assert.equal(canonicalArm("om+fabric"), "om+fabric", "a historical id resolves to itself");
  for (const [alias, historical] of Object.entries(ARM_ALIASES)) {
    assert.deepEqual(memoryConfigs({ config: canonicalArm(alias), offline: true }), memoryConfigs({ config: historical, offline: true }));
  }
  const { runBench } = await import("./run.mjs");
  await assert.rejects(runBench({ config: "ltm-unknown", offline: true }), /invalid config/);
});

/** Plan 219 Task 7: a scripted worker for `full-r` — STM by `record_event`, Rehearsal by `judge`/`write_note`. */
function fullRProvider(log) {
  return {
    id: "mock",
    async *generate(request) {
      const names = request.tools?.map((tool) => tool.name) ?? [];
      const text = request.messages.map((message) => textOfContent(message.content)).join("\n");
      const toolTurn = request.messages.some((message) => message.role === "tool");
      if (names.includes("record_event")) {
        log.push({ kind: "stm", text, followUp: toolTurn });
        if (!toolTurn)
          for (const [, entryId, said] of text.matchAll(/^\[[^\]]+\] \[([^\]]+)\] user: (.*)$/gm))
            yield providerToolCall(
              toolCallContent(`stm-${entryId}`, "record_event", {
                kind: "statement",
                description: `The user stated: ${textOfContent(JSON.parse(said).content)}`,
                sourceEntryIds: [entryId],
                relevance: "high",
              }),
            );
      } else if (names.includes("judge") && names.includes("write_note")) {
        const { parseRehearsalPrompt } = await import("./mechanism-probes/rehearsal.mjs");
        const { records } = parseRehearsalPrompt(text);
        log.push({ kind: "rehearsal", text, records: toolTurn ? 0 : records.length });
        if (!toolTurn) {
          for (const record of records)
            yield providerToolCall(
              toolCallContent(`rh-note-${record.n}`, "write_note", {
                kind: "fact",
                text: record.description,
                scope: "project",
                relevance: "high",
                sources: [record.n],
              }),
            );
          if (records.length && names.includes("write_episode"))
            yield providerToolCall(
              toolCallContent("rh-episode", "write_episode", {
                title: `Session ${log.filter((item) => item.kind === "rehearsal").length}`,
                narrative: `The user said: ${records.map((record) => record.description).join(" ")}`,
                outcome: "done",
                sources: records.map((record) => record.n),
              }),
            );
          yield providerToolCall(
            toolCallContent("rh-judge", "judge", { retain: [], release: records.map((record) => ({ n: record.n, reason: "written" })) }),
          );
        }
      } else {
        log.push({ kind: "answer", text });
        if (names.includes("memory.recall") && !toolTurn)
          yield providerToolCall(toolCallContent("answer-recall", "memory.recall", { query: "project color" }));
        else yield providerTextDelta(text.includes("cobalt") ? "cobalt" : "unknown");
      }
      yield providerDone({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 0 });
    },
  };
}
const textOfContent = (content) =>
  Array.isArray(content)
    ? content.map((block) => (block.type === "text" ? block.text : JSON.stringify(block.result ?? ""))).join("\n")
    : String(content ?? "");

const fullRQuestion = {
  id: "full-r-question",
  question: "What color is the project now?",
  answers: ["cobalt"],
  evidence: ["s1-u"],
  date: "2024-01-04T00:00:00.000Z",
  sessions: [
    {
      id: "s0",
      date: "2024-01-01T00:00:00.000Z",
      messages: [
        { id: "s0-u", role: "user", text: "The project color is amber." },
        { id: "s0-a", role: "assistant", text: "Noted." },
      ],
    },
    {
      id: "s1",
      date: "2024-01-02T00:00:00.000Z",
      messages: [
        { id: "s1-u", role: "user", text: "The project color changed to cobalt." },
        { id: "s1-a", role: "assistant", text: "Noted." },
      ],
    },
    {
      id: "s2",
      date: "2024-01-03T00:00:00.000Z",
      messages: [
        { id: "s2-u", role: "user", text: "The launch moved to Friday." },
        { id: "s2-a", role: "assistant", text: "Noted." },
      ],
    },
  ],
};

test("full_r_replay_ends_an_episode_per_session_and_rehearses_before_answer", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const log = [];
  const state = benchState();
  const snapshots = await mkdtemp(join(tmpdir(), "memory-bench-full-r-"));
  const result = await replay(
    fullRQuestion,
    { config: "full-r", suite: "locomo", inputCap: 128000, modelConfig: { provider: "mock", model: "m" }, writeSnapshot: snapshots },
    [fullRProvider(log)],
    state,
  );
  // One episode per haystack session, in date order: STM covers the session, Rehearsal writes, then the next session.
  const firstAnswer = log.findIndex((item) => item.kind === "answer");
  assert.ok(firstAnswer > 0, "the answer runs after ingest");
  const ingestKinds = log.slice(0, firstAnswer).map((item) => item.kind);
  const collapsed = ingestKinds.filter((kind, index) => kind !== ingestKinds[index - 1]);
  assert.deepEqual(collapsed, ["stm", "rehearsal", "stm", "rehearsal", "stm", "rehearsal"]);
  const stmFor = log.slice(0, firstAnswer).filter((item) => item.kind === "stm" && !item.followUp && /\[source:s\d-u\]/.test(item.text));
  assert.deepEqual(
    stmFor.map((item) => /\[source:(s\d)-u\]/.exec(item.text)[1]),
    ["s0", "s1", "s2"],
    "each STM pass sees its own session only",
  );
  // Plan 223 Task 0.6: a turn with one call does not end a pass, so each pass here (one record) has one closing request.
  assert.equal(log.slice(0, firstAnswer).filter((item) => item.kind === "stm" && item.followUp).length, 3);
  assert.equal(result.rehearsal.episodesEnded, 3);
  assert.equal(result.rehearsal.passes, 3);
  assert.equal(result.rehearsal.failures, 0);
  // Each session's STM surface holds the verbatim user capture and the scripted statement; Rehearsal writes each.
  const records = log.reduce((sum, item) => sum + (item.kind === "rehearsal" && firstAnswer > log.indexOf(item) ? item.records : 0), 0);
  assert.equal(records, 6);
  assert.equal(result.rehearsal.written.fact, records, "one fact note per STM record");
  assert.equal(result.rehearsal.written.episode, 3, "one episode note per session");
  assert.deepEqual(result.ingest.rehearsal, result.rehearsal);
  // The answer path is P's: exchanges archived per session, the memory tools on, and the answer read them.
  assert.equal(result.ingest.archived, 3);
  assert.equal(result.answer, "cobalt");
  assert.ok(result.recallCalls >= 1);
  // Coverage: Rehearsal notes cite `source:<message id>` entries, so they resolve to the rounds those messages are in.
  assert.equal(result.rehearsalEvidence.coverage, "source-cited");
  assert.equal(result.rehearsalEvidence.notes, 9);
  assert.ok(result.rehearsalEvidence.notesRecalled >= 1);
  assert.equal(result.rehearsalEvidence.goldRoundsViaRehearsal, 1);
  assert.equal(result.evidenceAllRequired, true);
  // The snapshot holds the store as it stood before the answer, with both note → round indexes.
  const [dir] = await readdir(snapshots);
  const rounds = JSON.parse(await readFile(join(snapshots, dir, "rehearsal-rounds.json"), "utf8"));
  assert.equal(Object.keys(rounds).length, 9);
  const sessionRoundIds = fullRQuestion.sessions.flatMap((session, index) => sessionRounds(session, index)).map((round) => round.id);
  for (const cited of Object.values(rounds)) {
    assert.equal(cited.length, 1, "a note citing one session's user line maps to that line's round");
    assert.ok(sessionRoundIds.includes(cited[0]), cited[0]);
  }
  assert.equal(new Set(Object.values(rounds).flat()).size, 3, "every session's round is cited");
  assert.ok(Object.keys(JSON.parse(await readFile(join(snapshots, dir, "exchange-rounds.json"), "utf8"))).length === 3);
});

test("p_fabric_x_tools_is_unchanged_by_full_r", async () => {
  const { memoryConfigs } = await import("./ablations.mjs");
  const { BENCH_SCOPES } = await import("./bench-scope.mjs");
  const { protocolFingerprint } = await import("./run.mjs");
  for (const offline of [true, false])
    assert.deepEqual(memoryConfigs({ config: "fabric-x-tools", offline, provider: "p", model: "m" }), {
      observational: null,
      fabric: { scopes: structuredClone(BENCH_SCOPES), preset: "conversational" },
    });
  assert.throws(() => memoryConfigs({ config: "fabric-x-tools", worker: "p/w" }), /--worker sets the full-r arm/);
  const full = memoryConfigs({ config: "full-r", provider: "p", model: "m" });
  assert.deepEqual(full.fabric, { scopes: structuredClone(BENCH_SCOPES), preset: "conversational", exchanges: { steps: true } });
  assert.equal(full.observational.stm.model, "p/m", "the worker defaults to the answer route");
  assert.equal(memoryConfigs({ config: "full-r", provider: "p", model: "m", worker: "p/w" }).observational.rehearsal.model, "p/w");

  const p = await runBench({ offline: true, config: "fabric-x-tools", maxQuestions: 1 });
  assert.equal(p.protocol.fullR, undefined, "P's protocol has no full-r key, so its hash does not move");
  assert.equal(p.memoryConfig.observational, null);
  assert.equal(p.calls.stm + p.calls.rehearsal, 0, "P runs no STM or Rehearsal");
  assert.equal(p.results[0].rehearsal, undefined);
  assert.equal(p.results[0].rehearsalEvidence, undefined);
  assert.equal(p.ingestion, "product-per-session");

  const { FULL_R_REPLAY_VERSION } = await import("./ablations.mjs");
  const r = await runBench({ offline: true, config: "full-r", maxQuestions: 1 });
  assert.deepEqual(r.protocol.fullR, { version: FULL_R_REPLAY_VERSION, worker: "mock/synthetic" });
  assert.equal(r.ingestion, "product-per-session");
  assert.equal(r.results[0].rehearsal.episodesEnded, 3);
  assert.notEqual(r.protocolHash, p.protocolHash);
  // A resumed run never mixes protocols: P into full-r, full-r into P, or full-r under another worker.
  await assert.rejects(() => runBench({ offline: true, config: "full-r", maxQuestions: 1, resume: p }), /MemoryBenchResumeMismatch/);
  await assert.rejects(
    () => runBench({ offline: true, config: "fabric-x-tools", maxQuestions: 1, resume: r }),
    /MemoryBenchResumeMismatch/,
  );
  const otherWorker = {
    ...r,
    protocol: { ...r.protocol, fullR: { version: FULL_R_REPLAY_VERSION, worker: "mock/other" } },
  };
  assert.notEqual(protocolFingerprint(otherWorker), r.protocolHash);
  await assert.rejects(
    () => runBench({ offline: true, config: "full-r", maxQuestions: 1, worker: "mock/other", resume: r }),
    /MemoryBenchResumeMismatch/,
  );
});

// Plan 219.2 Task 23: a `full-r` producer ingests each conversation once; its questions answer from a copy, the same as
// a per-question replay. A question whose causal cutoff hides a later session gets its own ingest.
test("full_r_shared_ingest_matches_per_question_replay", async () => {
  const { readdir } = await import("node:fs/promises");
  const { runBench } = await import("./run.mjs");
  const { writeSideSnapshotKey } = await import("./replay.mjs");
  const ask = (id, question, extra = {}) => ({
    ...structuredClone(fullRQuestion),
    id,
    question,
    ability: "temporal",
    hasAnswer: true,
    ...extra,
  });
  const questions = [
    ask("conv-a-q1", "What color is the project now?"),
    ask("conv-a-q2", "Which color does the project have today?"),
    ask("conv-a-q3", "What is the project's current color?"),
    // Same conversation, earlier cutoff: s2 is in its future, so it is another history and another ingest.
    ask("conv-a-early", "What color was the project before the launch moved?", { date: "2024-01-02T12:00:00.000Z" }),
  ];
  assert.equal(writeSideSnapshotKey(questions[0], "full-r"), writeSideSnapshotKey(questions[1], "full-r"));
  assert.notEqual(writeSideSnapshotKey(questions[0], "full-r"), writeSideSnapshotKey(questions[3], "full-r"));
  assert.equal(writeSideSnapshotKey(questions[0], "fabric-x-tools"), "conv-a-q1", "P keeps the per-question key");

  const perQuestion = await runBench({ offline: true, config: "full-r", questions, maxQuestions: questions.length });
  const dir = await mkdtemp(join(tmpdir(), "memory-bench-full-r-shared-"));
  // Two in flight: the second question on the conversation waits for the first one's snapshot, it never ingests too.
  const shared = await runBench({
    offline: true,
    config: "full-r",
    questions,
    maxQuestions: questions.length,
    writeSnapshot: dir,
    concurrency: 2,
  });
  assert.equal(shared.status, perQuestion.status);
  const byId = (report) => new Map(report.results.map((row) => [row.id, row]));
  const a = byId(perQuestion);
  const b = byId(shared);
  for (const { id } of questions) {
    const [x, y] = [a.get(id), b.get(id)];
    assert.equal(y.answer, x.answer, id);
    assert.equal(y.correct, x.correct, id);
    assert.equal(y.evidenceAllRequired, x.evidenceAllRequired, id);
    assert.deepEqual(y.evidenceCounts, x.evidenceCounts, id);
    assert.deepEqual(y.rehearsal, x.rehearsal, `${id}: the restored tally is the conversation's ingest`);
    assert.equal(y.rehearsalEvidence.notes, x.rehearsalEvidence.notes, id);
    assert.equal(y.rehearsalEvidence.goldRoundsViaRehearsal, x.rehearsalEvidence.goldRoundsViaRehearsal, id);
  }
  // One ingest per history: conv-a once (three questions), conv-a-early once.
  assert.equal((await readdir(dir)).length, 2);
  const restored = shared.results.filter((row) => row.ingest?.sharedIngest === true).map((row) => row.id);
  assert.equal(restored.length, 2, "two of conv-a's three questions restore its snapshot");
  assert.ok(!restored.includes("conv-a-early"));
  assert.equal(perQuestion.results.filter((row) => row.ingest?.restored).length, 0);
  // A relaunch restores every question, including the first one on each history: only the answers' own calls remain.
  const again = await runBench({ offline: true, config: "full-r", questions, maxQuestions: questions.length, writeSnapshot: dir });
  assert.equal(again.results.filter((row) => row.ingest?.sharedIngest === true).length, questions.length);
  // Ingest cost (STM and Rehearsal calls less the answers' own): per history, not per question. conv-a has three
  // sessions (one Rehearsal call and two STM calls each: the record, then the closing reply, because a turn with a single
  // call does not end the pass since plan 223 Task 0.6), conv-a-early two.
  const workerCalls = (report) => report.calls.stm + report.calls.rehearsal;
  const answerCalls = workerCalls(again);
  assert.equal(workerCalls(perQuestion) - answerCalls, 3 * 9 + 6, "per question: every question re-encodes its history");
  assert.equal(workerCalls(shared) - answerCalls, 9 + 6, "shared: one ingest per history");
  // A seeded read side finds the conversation-keyed snapshots too.
  const seeded = await runBench({ offline: true, config: "full-r", questions, maxQuestions: questions.length, seedSnapshot: dir });
  for (const { id } of questions) assert.equal(byId(seeded).get(id).answer, a.get(id).answer, id);
});

// Plan 219.2 Task 16: the external baselines on the LoCoMo/BEAM replay, offline. `full-history` is the existing
// `full-truncated` comparator (one implementation); `mem0` and `memory-file` ingest the haystack session by session.
test("external_baseline_arms_run_offline_on_the_qa_runner", async () => {
  const { mem0Status } = await import("./session-bench/arms/third-party.mjs");
  const { QA_BASELINE_CONFIGS } = await import("./work-outcome/baseline-arms.mjs");
  assert.deepEqual(QA_BASELINE_CONFIGS, { mem0: "mem0", "memory-file": "memory-file", "full-history": "full-truncated" });
  const reports = {};
  for (const arm of Object.keys(QA_BASELINE_CONFIGS)) {
    if (arm === "mem0" && !mem0Status().installed) continue;
    reports[arm] = await runBench({ offline: true, config: arm, maxQuestions: 1 });
    assert.equal(reports[arm].results.length, 1, arm);
    assert.equal(reports[arm].results[0].outcome, "scored", arm);
  }
  // `full-history` is the comparator itself, under its canonical id: same protocol as `full-truncated`.
  const truncated = await runBench({ offline: true, config: "full-truncated", maxQuestions: 1 });
  assert.equal(reports["full-history"].protocolHash, truncated.protocolHash);
  // The memory arms record their definition in the protocol, so a changed baseline never resumes a checkpoint, and
  // they add no store: only the arm's own counters.
  for (const arm of ["mem0", "memory-file"]) {
    if (!reports[arm]) continue;
    assert.match(reports[arm].protocol.baseline.definition, /^[a-f0-9]{64}$/);
    assert.notEqual(reports[arm].protocolHash, truncated.protocolHash);
    assert.equal(reports[arm].results[0].baseline.arm, arm);
    assert.equal(reports[arm].results[0].ingest.arm, arm);
    assert.equal(reports[arm].results[0].ingest.sessions, 3);
  }
  if (reports.mem0) {
    assert.ok(reports.mem0.results[0].baseline.adds > 0);
    assert.equal(reports.mem0.results[0].baseline.addErrors, 0);
    assert.ok(reports.mem0.results[0].baseline.contextBlocks > 0, "Mem0's retrieval reached the answering agent");
  }
  await assert.rejects(
    () => runBench({ offline: true, config: "mem0", maxQuestions: 1, writeSnapshot: "/tmp/never" }),
    /no write-side snapshot; they ingest per question/,
  );
});

test("a route that refuses temperature 0 gets requests without the field; other fields stay", async () => {
  const { defaultTemperatureFetch } = await import("./run.mjs");
  const seen = [];
  const fetch = defaultTemperatureFetch(async (_input, init) => {
    seen.push(JSON.parse(init.body));
    return new Response("{}");
  });
  await fetch("https://x/messages", { method: "POST", body: JSON.stringify({ model: "m", temperature: 0, max_tokens: 9 }) });
  await fetch("https://x/messages", { method: "POST", body: JSON.stringify({ model: "m" }) });
  assert.deepEqual(seen, [{ model: "m", max_tokens: 9 }, { model: "m" }]);
});

test("Anthropic's route asks to drop a thinking block bound to another system prompt, and leaves bodies without thinking alone", async () => {
  const { anthropicThinkingBindingFetch, ANTHROPIC_THINKING_BINDING_BETA } = await import("./run.mjs");
  const seen = [];
  const fetch = anthropicThinkingBindingFetch(async (_input, init) => {
    seen.push({ body: JSON.parse(init.body), beta: new Headers(init.headers).get("anthropic-beta") });
    return new Response("{}");
  });
  await fetch("https://x/messages", {
    method: "POST",
    headers: { "anthropic-beta": "other" },
    body: JSON.stringify({ thinking: { type: "adaptive" }, messages: [] }),
  });
  await fetch("https://x/messages", { method: "POST", headers: {}, body: JSON.stringify({ messages: [] }) });
  assert.deepEqual(seen[0].body.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  assert.equal(seen[0].beta, `other,${ANTHROPIC_THINKING_BINDING_BETA}`);
  assert.equal(seen[1].body.thinking, undefined);
  assert.equal(seen[1].beta, null);
});

test("Command Code's route sends reasoning_effort off for none, and leaves every other body alone", async () => {
  const { commandCodeEffortFetch } = await import("./run.mjs");
  const sent = [];
  const fetch = commandCodeEffortFetch(async (_url, init) => {
    sent.push(init.body);
    return new Response("{}");
  });
  await fetch("u", { method: "POST", body: JSON.stringify({ model: "m", reasoning_effort: "none" }) });
  await fetch("u", { method: "POST", body: JSON.stringify({ model: "m", reasoning_effort: "low" }) });
  await fetch("u", { method: "GET" });
  assert.equal(JSON.parse(sent[0]).reasoning_effort, "off");
  assert.equal(JSON.parse(sent[1]).reasoning_effort, "low");
  assert.equal(sent[2], undefined);
});
