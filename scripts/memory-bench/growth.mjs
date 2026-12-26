/**
 * Plan 202 Task 15: a dated twelve-month growth stream with the normal maintenance pass.
 *
 * The harness is offline: it writes exchange notes, runs Sleep's `forget` job (`fabric.sleep({ jobs: ["forget"] })`, the
 * retired `maintain()`) after each month, and
 * asks the same month-1 questions at months 1, 6 and 12. "Accuracy" here is lexical retrieval of the
 * expected month-1 exchange, not a model answer; no model call is made. The evidence names both so a
 * reader cannot mistake the metric for end-to-end QA accuracy.
 *
 * Plan 221 Task 6 adds the `sleep` arm (`--arm sleep`): the same stream with a full Sleep pass (every job, on the
 * scripted offline Sleep model of `mechanism-probes/sleep.mjs`) every simulated night instead of the monthly `forget`
 * pass, run paired with the `base` arm. Each snapshot also reports the store's bytes and notes, and plan 219.1's
 * retrieval-bench measures (`measureQuery`: candidate recall@32 and all-required coverage through the recall tool).
 *
 *   timeout 3600 bun scripts/memory-bench/growth.mjs --offline --arm sleep
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../packages/memory/system/src/index.js";
import { resolveLifecycleConfig } from "../../packages/memory/system/src/ltm/config.js";
import { exportedRecords } from "../../packages/memory/system/src/ltm/lifecycle/index.js";

const MONTHS = 12;
const DEFAULT_HOT_TOKENS = 200_000;
const DEFAULT_QUESTIONS = 3;
const MAX_SESSION_CHARS = 1_200;
/** `base`: the monthly forget pass (plan 202 Task 15, plan 210's offline evidence). `sleep`: every job, every night. */
export const GROWTH_ARMS = Object.freeze(["base", "sleep"]);
/** Simulated nights per month in the `sleep` arm. */
export const NIGHTS_PER_MONTH = 30;
export const GROWTH_SLEEP_EVIDENCE = "docs/_evidence/memory-bench/221/offline/growth-sleep.json";
/** Plan 210's offline growth evidence for the current product (the archive exemption for exchanges). */
export const GROWTH_210_REFERENCE = "docs/_evidence/memory-bench/210/offline/growth-archive-exchange-exempt.json";

function monthFor(index, total) {
  return Math.min(MONTHS, Math.floor((index * MONTHS) / Math.max(1, total)) + 1);
}

function simulatedDate(month, withinMonth) {
  const date = new Date(Date.UTC(2025, month - 1, 1 + (withinMonth % 27), withinMonth % 24, withinMonth % 60));
  return date.toISOString();
}

function firstText(messages, role) {
  const message = messages.find((item) => item.role === role && typeof item.text === "string" && item.text.trim().length > 0);
  return message?.text.replace(/\s+/g, " ").trim() ?? "";
}

/** One exchange per dated session; the full session text is bounded so write cost stays predictable. */
export function growthSessions(row, prefix) {
  return row.sessions.map((session, index) => {
    const user = firstText(session.messages, "user") || `session ${index}`;
    const assistant = firstText(session.messages, "assistant") || "recorded";
    const month = monthFor(index, row.sessions.length);
    return {
      id: createHash("sha256").update(`${prefix}s${index}`).digest("hex").slice(0, 12),
      sessionId: `${prefix}s${index}`,
      month,
      tRef: session.date ?? simulatedDate(month, index),
      content: `user: ${user}\n\nassistant: ${assistant}`.slice(0, MAX_SESSION_CHARS),
      phrase: user.split(" ").slice(0, 12).join(" "),
    };
  });
}

/** Month-1 questions with the exchange id that answers each one; no gold answer text is used. */
export function monthOneQuestions(sessions, row, prefix) {
  const monthOne = sessions.filter((session) => session.month === 1);
  const questions = monthOne.slice(0, 5).map((session) => ({
    id: `content-${session.id}`,
    question: `What did we say about "${session.phrase}"?`,
    expected: [session.id],
    kind: "content",
  }));
  const answerIndexes = (row.answerSessionIds ?? [])
    .map((id) => row.sessions.findIndex((session) => session.id === id))
    .filter((index) => index >= 0 && monthFor(index, row.sessions.length) === 1);
  for (const index of answerIndexes.slice(0, 2)) {
    questions.push({
      id: `dataset-${row.id}`,
      question: row.question,
      expected: [createHash("sha256").update(`${prefix}s${index}`).digest("hex").slice(0, 12)],
      kind: "dataset-question",
    });
  }
  return questions;
}

function rate(questions, correct) {
  const hits = questions.filter((question) => correct.has(question.id)).length;
  return questions.length === 0 ? 0 : Number((hits / questions.length).toFixed(4));
}

/** The `sleep` arm's model: the probes' scripted, eager Sleep model, offline. */
async function growthSleepClient(log) {
  const { scriptedSleep, sleepClient } = await import("./mechanism-probes/sleep.mjs");
  return sleepClient(scriptedSleep({ log }));
}

function criterion(month1, month12) {
  // Pre-registered in Task 15: month-12 accuracy must be within 3 points of month 1.
  return month12 >= month1 - 0.03;
}

export async function runGrowth(options = {}) {
  const rows = options.rows;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("GrowthDatasetRequired");
  const maxQuestions = options.maxQuestions ?? DEFAULT_QUESTIONS;
  const arm = options.arm ?? "base";
  if (!GROWTH_ARMS.includes(arm)) throw new Error(`GrowthArmUnknown: ${arm}`);
  const selected = rows.slice(0, maxQuestions);
  // Plan 223.1 Task 8 streams into SQLite (`vectorStore`, `scope`), with and without the `pack` job (`sleepJobs`), and pairs
  // the questions (`detail`); the store and its closing are the caller's.
  const vectorStore = options.vectorStore ?? createMemoryVectorStore();
  const scope = options.scope ?? { tenantId: "growth", resourceId: "archive", threadId: "monthly" };
  const memory = createMemory({ ...scope, vectorStore });
  let clock = 0;
  const lifecycle = resolveLifecycleConfig({
    exchangeCapacity: { hotTokens: options.hotTokens ?? DEFAULT_HOT_TOKENS },
    archive: { graceSessions: options.graceSessions ?? 10 },
  });
  const sleepLog = { calls: {} };
  const sleepModel = arm === "sleep" ? await growthSleepClient(sleepLog) : undefined;
  const fabric = createLongTermMemory({
    memory,
    vectorStore,
    consolidate: false,
    lifecycle,
    clock: () => clock,
    ...(sleepModel === undefined
      ? {}
      : {
          sleep: { client: () => sleepModel, ...(options.sleepJobs === undefined ? {} : { jobs: options.sleepJobs }) },
        }),
  });
  const recallTool = fabric.tools().find((tool) => tool.name === "memory.recall");
  const sleepTotals = { sleeps: 0, calls: 0, written: {}, stopped: 0, millis: 0, forget: { archived: 0, merged: 0, evicted: 0 } };
  const night = async () => {
    const report = await fabric.sleep();
    sleepTotals.sleeps += 1;
    sleepTotals.calls += report.calls;
    sleepTotals.millis += report.millis;
    if (report.stoppedBy !== undefined) sleepTotals.stopped += 1;
    for (const [name, job] of Object.entries(report.jobs))
      sleepTotals.written[name] = (sleepTotals.written[name] ?? 0) + (job?.written ?? 0);
    const forget = report.jobs.forget?.detail;
    for (const key of ["archived", "merged", "evicted"]) sleepTotals.forget[key] += Number(forget?.[key] ?? 0);
    return report;
  };

  const histories = selected.map((row, rowIndex) => {
    const prefix = `g${rowIndex}-`;
    const sessions = growthSessions(row, prefix);
    return { row, prefix, sessions, questions: monthOneQuestions(sessions, row, prefix) };
  });
  const questions = histories.flatMap((history) => history.questions);

  const writeMonth = async (month) => {
    const sessions = histories.flatMap((history) => history.sessions.filter((item) => item.month === month));
    const perNight = Math.max(1, Math.ceil(sessions.length / NIGHTS_PER_MONTH));
    let written = 0;
    for (const history of histories) {
      for (const session of history.sessions.filter((item) => item.month === month)) {
        await fabric.remember({
          id: session.id,
          kind: "exchange",
          content: session.content,
          session: session.sessionId,
          tRef: session.tRef,
        });
        clock += 1;
        await vectorStore.scopeCounter?.increment({ tenantId: scope.tenantId, resourceId: scope.resourceId, name: "sessions" });
        written += 1;
        if (arm === "sleep" && written % perNight === 0) await night();
      }
    }
    if (arm === "sleep" && written % perNight !== 0) await night();
  };

  const measure = async () => {
    const correct = new Set();
    const inclusive = new Set();
    const benchRows = [];
    const { measureQuery, summarizeRows } = await import("./retrieval-bench.mjs");
    for (const question of questions) {
      benchRows.push(await measureQuery({ fabric, tool: recallTool, query: question.question, gold: new Set(question.expected) }));
      const hits = await fabric.recall(question.question, { kinds: ["exchange"], topK: 12, minSimilarity: 0 });
      if (hits.hits.some((hit) => question.expected.includes(hit.id))) correct.add(question.id);
      const all = await fabric.recall(question.question, {
        kinds: ["exchange"],
        topK: 12,
        minSimilarity: 0,
        includeArchived: true,
      });
      if (all.hits.some((hit) => question.expected.includes(hit.id))) inclusive.add(question.id);
    }
    const bench = summarizeRows(benchRows);
    return {
      correct,
      inclusive,
      retrieval: { candidateRecall32: bench.candidateRecall32, allRequired: bench.allRequired, hit5: bench.hit5 },
      ...(options.detail === true
        ? {
            questions: questions.map(({ id }, at) => ({
              id,
              candidateHit: benchRows[at].candidateHit,
              allRequired: benchRows[at].allRequired,
              hit5: benchRows[at].hit5,
            })),
          }
        : {}),
    };
  };

  /** The store's size: every record's text and metadata bytes, and its notes by status. */
  const footprint = async () => {
    let bytes = 0;
    const notes = { active: 0, archived: 0, other: 0 };
    for await (const record of exportedRecords(memory)) {
      bytes += Buffer.byteLength(record.text ?? "") + Buffer.byteLength(JSON.stringify(record.metadata ?? {}));
      const status = record.metadata?.status;
      if (status === "archived") notes.archived += 1;
      else if (status === undefined || status === "verified" || status === "candidate") notes.active += 1;
      else notes.other += 1;
    }
    return { storeBytes: bytes, notes };
  };

  const snapshots = {};
  for (let month = 1; month <= MONTHS; month++) {
    const before = { ...sleepTotals.forget };
    await writeMonth(month);
    // The base arm forgets once a month; the sleep arm already slept every night of it (its month's forget totals).
    const report =
      arm === "base"
        ? ((await fabric.sleep({ jobs: ["forget"] })).jobs.forget?.detail ?? { archived: 0, merged: 0, evicted: 0, overBudget: [] })
        : { archived: sleepTotals.forget.archived - before.archived, evicted: sleepTotals.forget.evicted - before.evicted };
    if (month === 1 || month === 6 || month === MONTHS) {
      const measured = await measure();
      snapshots[month] = {
        ...(await footprint()),
        retrieval: measured.retrieval,
        ...(measured.questions === undefined ? {} : { questions: measured.questions }),
        archivedTotal: report.archived + report.evicted,
        archived: report.archived,
        demoted: report.evicted,
        accuracy: rate(questions, measured.correct),
        archivedInclusiveAccuracy: rate(questions, measured.inclusive),
        contentAccuracy: rate(
          questions.filter((question) => question.kind === "content"),
          measured.correct,
        ),
        datasetQuestionAccuracy: rate(
          questions.filter((question) => question.kind === "dataset-question"),
          measured.correct,
        ),
      };
    }
  }

  const month1 = snapshots[1]?.accuracy ?? 0;
  const month12 = snapshots[MONTHS]?.accuracy ?? 0;
  return {
    schemaVersion: 1,
    suite: "dated-growth",
    arm,
    ...(arm === "sleep"
      ? {
          sleep: {
            ...sleepTotals,
            nightsPerMonth: NIGHTS_PER_MONTH,
            callsByJob: { ...sleepLog.calls },
            millis: Math.round(sleepTotals.millis),
          },
        }
      : {}),
    source: options.source ?? "synthetic",
    metric: "offline lexical retrieval of the expected month-1 exchange",
    modelCalls: arm === "sleep" ? sleepTotals.calls : 0,
    months: MONTHS,
    histories: histories.map((history) => ({ id: history.row.id, sessions: history.sessions.length })),
    exchanges: histories.reduce((sum, history) => sum + history.sessions.length, 0),
    questions: questions.length,
    hotTokens: options.hotTokens ?? DEFAULT_HOT_TOKENS,
    graceSessions: options.graceSessions ?? 10,
    clock,
    criterion: { month1, month12, tolerancePoints: 3, pass: criterion(month1, month12) },
    snapshots,
  };
}

export function renderGrowthMarkdown(report) {
  const rows = [1, 6, 12].map((month) => {
    const snapshot = report.snapshots[month];
    return `| ${month} | ${snapshot.accuracy.toFixed(4)} | ${snapshot.archivedInclusiveAccuracy.toFixed(4)} | ${snapshot.contentAccuracy.toFixed(4)} | ${snapshot.datasetQuestionAccuracy.toFixed(4)} | ${snapshot.archivedTotal} | ${snapshot.archived} | ${snapshot.demoted} |`;
  });
  return `# Growth simulation — ${report.source}

Plan 202 Task 15. ${report.exchanges} dated exchange notes from ${report.histories.length} LongMemEval-M histor${report.histories.length === 1 ? "y" : "ies"}, streamed over 12 simulated months into one store. Sleep's \`forget\` job (the retired \`fabric.maintain()\`) ran after every month (the normal nightly trigger). The exchange tier was ${report.hotTokens} hot tokens. No model call was made.

**Criterion (pre-registered):** month-12 accuracy on month-1 questions within 3 points of month 1. **${report.criterion.pass ? "PASS" : "FAIL"}** — month 1 ${report.criterion.month1.toFixed(4)}, month 12 ${report.criterion.month12.toFixed(4)}.

Accuracy is offline lexical retrieval of the expected month-1 exchange, not an end-to-end model answer. "Inclusive" additionally asks recall to include the searchable archive.

| Month | Accuracy | Inclusive | Content questions | Dataset question | Archived total | By age | By tier |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join("\n")}

The ${report.exchanges} writes produced a clock of ${report.clock} sessions. A demotion changes status to \`archived\` and keeps the exchange text; it never deletes it.
`;
}

/** Both arms on the same stream (Z3, offline preview), with plan 210's evidence for the current product as reference. */
export async function runGrowthArms(options = {}) {
  const started = performance.now();
  const arms = {};
  for (const arm of GROWTH_ARMS) arms[arm] = await runGrowth({ ...options, arm });
  const at12 = (arm) => arms[arm].snapshots[MONTHS];
  return {
    schemaVersion: 1,
    kind: "221-task6-growth-sleep",
    plan: "221",
    task: "6",
    note: "Offline Z3 preview: the dated growth stream with a full Sleep pass every simulated night (sleep) against the monthly forget pass (base), on the same exchanges and questions. Retrieval is the recall tool under plan 219.1's retrieval-bench measures and the stream's month-1 lexical hit rate; no model answers. The Sleep model is the offline scripted one.",
    source: arms.base.source,
    reference: options.reference,
    arms,
    month12: {
      base: { accuracy: at12("base").accuracy, ...at12("base").retrieval, storeBytes: at12("base").storeBytes },
      sleep: { accuracy: at12("sleep").accuracy, ...at12("sleep").retrieval, storeBytes: at12("sleep").storeBytes },
      deltaPoints: {
        accuracy: Math.round((at12("sleep").accuracy - at12("base").accuracy) * 10_000) / 100,
        candidateRecall32:
          Math.round((at12("sleep").retrieval.candidateRecall32 - at12("base").retrieval.candidateRecall32) * 10_000) / 100,
        allRequired: Math.round((at12("sleep").retrieval.allRequired - at12("base").retrieval.allRequired) * 10_000) / 100,
      },
      storeBytesRatio: Math.round((at12("sleep").storeBytes / Math.max(1, at12("base").storeBytes)) * 10_000) / 10_000,
    },
    durationSeconds: Math.round((performance.now() - started) / 1000),
  };
}

export function renderGrowthArmsMarkdown(report) {
  const row = (arm, month) => {
    const snapshot = report.arms[arm].snapshots[month];
    return `| ${arm} | ${month} | ${snapshot.accuracy.toFixed(4)} | ${snapshot.retrieval.candidateRecall32?.toFixed(4) ?? "n/a"} | ${snapshot.retrieval.allRequired?.toFixed(4) ?? "n/a"} | ${snapshot.storeBytes} | ${snapshot.notes.active} | ${snapshot.notes.archived} |`;
  };
  const sleep = report.arms.sleep.sleep;
  const reference = report.reference;
  return `# Growth simulation with Sleep — ${report.source}

Plan 221 Task 6 (Z3, offline preview). ${report.arms.base.exchanges} dated exchange notes from ${report.arms.base.histories.length} histories, streamed over 12 simulated months into one store, twice: **base** runs Sleep's \`forget\` job once a month (plan 202 Task 15, as in plan 210's evidence); **sleep** runs a full Sleep pass (every job) every simulated night (${sleep.nightsPerMonth} a month, ${sleep.sleeps} in all) on the offline scripted Sleep model. Exchange tier ${report.arms.base.hotTokens} hot tokens, grace ${report.arms.base.graceSessions} sessions.

Retrieval is measured on the month-1 questions: the stream's lexical hit rate ("accuracy", top 12 active exchanges) and plan 219.1's retrieval-bench measures through the \`memory.recall\` tool (candidate recall@32 and all-required coverage). No answer model is involved. Store bytes are every record's text plus metadata JSON.

| Arm | Month | Accuracy | Candidate recall@32 | All-required | Store bytes | Active notes | Archived notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${[1, 6, 12].flatMap((month) => ["base", "sleep"].map((arm) => row(arm, month))).join("\n")}

**Month 12, sleep against base:** accuracy ${report.month12.deltaPoints.accuracy} points, candidate recall@32 ${report.month12.deltaPoints.candidateRecall32} points, all-required ${report.month12.deltaPoints.allRequired} points; store bytes ×${report.month12.storeBytesRatio}.

The sleep arm made ${sleep.calls} model calls in ${sleep.sleeps} sleeps (${JSON.stringify(sleep.callsByJob)}), wrote ${JSON.stringify(sleep.written)}, and stopped early ${sleep.stopped} times. The stream holds exchanges only, so the model jobs (conflicts, semanticize, procedures) have nothing to read: this preview measures what nightly Sleep costs and keeps on a growing exchange store, not what its model jobs add. Gate M-5 (Task 7) measures those live.
${
  reference === undefined
    ? ""
    : `
**Plan 210 reference** (\`${reference.path}\`, the same stream before plan 221): month 1 ${reference.month1.toFixed(4)}, month 12 ${reference.month12.toFixed(4)} (archived-inclusive ${reference.month12Inclusive.toFixed(4)}).
`
}
Run time ${report.durationSeconds} s.
`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const valueOf = (name) => {
    const index = args.indexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const output = valueOf("--output");
  const maxQuestions = Number(valueOf("--questions") ?? DEFAULT_QUESTIONS);
  assert.ok(Number.isSafeInteger(maxQuestions) && maxQuestions > 0, "questions must be a positive integer");
  const hotTokens = Number(valueOf("--hot-tokens") ?? DEFAULT_HOT_TOKENS);
  assert.ok(Number.isSafeInteger(hotTokens) && hotTokens > 0, "hot tokens must be a positive integer");
  const graceSessions = Number(valueOf("--grace-sessions") ?? 10);
  assert.ok(Number.isSafeInteger(graceSessions) && graceSessions >= 0, "grace sessions must be a non-negative integer");
  const { loadDataset, normalizeDataset } = await import("./datasets.mjs");
  const suite = valueOf("--suite") ?? "longmemeval-m";
  // --offline: the dataset must come from the cache; nothing is fetched.
  const offline = args.includes("--offline");
  const raw = await loadDataset(
    suite,
    offline
      ? {
          fetch: () => {
            throw new Error("growth --offline: the dataset is not cached");
          },
        }
      : undefined,
  );
  const rows = normalizeDataset(raw, suite);
  const arm = valueOf("--arm");
  if (arm !== undefined) {
    assert.ok(arm === "sleep", "--arm takes sleep (run paired with base)");
    const { readFile } = await import("node:fs/promises");
    const prior = JSON.parse(await readFile(GROWTH_210_REFERENCE, "utf8"));
    const report = await runGrowthArms({
      rows,
      maxQuestions,
      hotTokens,
      graceSessions,
      source: `${suite} (${rows.length} rows available)`,
      reference: {
        path: GROWTH_210_REFERENCE,
        month1: prior.snapshots["1"].accuracy,
        month12: prior.snapshots["12"].accuracy,
        month12Inclusive: prior.snapshots["12"].archivedInclusiveAccuracy,
      },
    });
    const out = output ?? GROWTH_SLEEP_EVIDENCE;
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(out.replace(/\.json$/, ".md"), renderGrowthArmsMarkdown(report));
    console.log(JSON.stringify(report.month12));
    process.exit(0);
  }
  const report = await runGrowth({
    rows,
    maxQuestions,
    hotTokens,
    graceSessions,
    source: `${suite} (${rows.length} rows available)`,
  });
  if (output !== undefined) {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(output.replace(/\.json$/, ".md"), renderGrowthMarkdown(report));
  }
  console.log(JSON.stringify(report));
}
