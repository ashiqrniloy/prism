/**
 * Plan 223 Task 1: the report of gate A-dev (`docs/_evidence/memory-bench/223/final/report.json`), by the rule the owner
 * approved on 2026-12-26 (`223/final/design.md` section 3 and its header):
 *
 * 1. harm: the pooled score's interval is below 0, or a named row is worse after Holm. Harm is read first.
 * 2. pass: the pooled lower bound is at least -2, no row is worse, and neither QA estimate is under -10.
 * 3. not-decided: the rest.
 *
 * A report covers one leg: one model in every arm (amendment 1). A decision job that is missing, stopped by the cash cap,
 * or incomplete makes the verdict `incomplete`: partial data never passes. So does an arm that never succeeded once, or
 * whose memory never fired: that is a harness fault, and two dead arms are equal. A job outside the decision (`agent`, the
 * lifecycle, session-bench-long) that the cash ceiling cut is listed in `notRead` and leaves the verdict alone. What could
 * be computed is still shown beside it. `readiness.mjs --freeze` reads `verdict`,
 * `frozenProductHash` and `arms`.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { amaAccuracyRows, loadAmaDraw, partitionEpisodeIds } from "./ama-bench/run.mjs";
import {
  ADEV_LEDGER,
  ADEV_LONG_SESSIONS,
  ADEV_REPORT,
  ADEV_RUNS,
  adevHealth,
  adevJobId,
  adevJobs,
  adevManifestPath,
} from "./dev-check.mjs";
import { ADEV_GATE_CEILING_USD, openCashLedger } from "./dev-check-cash.mjs";
import { ADEV_FIRST_LEG, isCoreJob, legJobPrefix, legOutputPrefix } from "./dev-check-legs.mjs";
import { fullProductReport, pairedWorkRows } from "./pooled-work.mjs";
import { loadM3Reports, locomoItems, workRows } from "./rehearsal-gate.mjs";
import { compareLong, pressureTasksFrom } from "./session-bench-long/score.mjs";
import { ADEV_AUDIT_ARM, ADEV_WORK_ARMS } from "./work-outcome/memory-arms.mjs";
import { partitionPersonas, WORK_OUTCOME_CRITERIA } from "./work-outcome/metrics.mjs";

export const ADEV_MARGIN_POINTS = 2;
export const ADEV_NAMED_ROWS = Object.freeze(["W1", "W2", "W3", "W4", "W6", "LoCoMo", "AMA-Bench"]);
/** The rule the owner added: a QA estimate more than this many points worse blocks a pass. */
export const ADEV_QA_FLOOR_POINTS = -10;
const QA_ROWS = ["LoCoMo", "AMA-Bench"];
const AMA_QUESTIONS_PER_EPISODE = 12;
/** The gates the design quotes instead of re-running, and where their verdicts stand. */
const QUOTED = Object.freeze({
  "M-1": "docs/_evidence/memory-bench/memory-model/M-1/verdicts.json",
  "M-T": "docs/_evidence/memory-bench/memory-model/M-T/evidence.json",
  "M-4": "docs/_evidence/memory-bench/memory-model/M-4/verdicts.json",
  "M-4.1": "docs/_evidence/memory-bench/memory-model/M-4.1/verdicts.json",
  "K-1": "docs/_evidence/memory-bench/222/screen-rerun/report.json",
});
const DEFERRED = "docs/_evidence/memory-bench/223/deferred-mt/evidence.json";
const LONG_HELDOUT_GATE = "docs/_evidence/memory-bench/218.5/gates/owner-gate-long.json";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const share = (n, of) => (of ? round(n / of, 4) : null);

/**
 * The owner's floor on top of `pooled-work.mjs`'s outcome. It blocks a pass and nothing else: harm stays harm.
 */
export function applyQaFloor(result, floor = ADEV_QA_FLOOR_POINTS) {
  const under = result.rows.filter((row) => QA_ROWS.includes(row.row) && row.estimate < floor).map((row) => `qa-floor:${row.row}`);
  return {
    ...result,
    qaFloorPoints: floor,
    outcome: result.outcome === "pass" && under.length ? "not-decided" : result.outcome,
    reasons: [...result.reasons, ...under],
  };
}

const amaItems = (report) => amaAccuracyRows(report).map((row) => ({ id: row.id, cluster: row.cluster, value: Number(row.score) }));
const qaItems = (report) => locomoItems(report).map((row) => ({ id: row.id, cluster: row.cluster, value: Number(row.correct) }));

/** Does the report itself say it is this job's? A `run.mjs` report names its configuration, every other its job and arm. */
export const isReportOf = (report, job) =>
  job.kind === "robustness"
    ? report.config === job.config && report.suite === job.suite
    : report.jobId === job.id && report.arm === job.arm && (!job.block.startsWith("long.") || report.session === job.block.slice(5));

/** Reports of one pair must come from one product and one route, on the dev partition. */
function assertOneProduct(name, reports, { productHash, models }) {
  for (const report of reports) {
    if (report?.status !== "completed") throw new Error(`${name}: ${report ? `a run is ${report.status}` : "a run is missing"}`);
    if (report.productHash !== productHash) throw new Error(`${name}: a run is of another product`);
    if ((report.partition ?? report.subset) !== "dev") throw new Error(`${name}: a run is not on the dev partition`);
    const answer = report.models?.answer ?? `${report.provider}/${report.model}`;
    if (answer !== models.answer) throw new Error(`${name}: a run was answered by ${answer}`);
  }
}

async function qaSuites(get, manifest, locomoIds) {
  const locomo = ["P", "full-r"].map((arm) => get("locomo", arm));
  const ama = ["P", "agent"].map((arm) => get("ama-bench", arm));
  assertOneProduct("LoCoMo", locomo, manifest);
  assertOneProduct("AMA-Bench", ama, manifest);
  const episodes = partitionEpisodeIds((await loadAmaDraw()).draw, "dev");
  const [base, candidate] = ama.map(amaItems);
  for (const rows of [base, candidate])
    for (const id of episodes) {
      const n = rows.filter((row) => row.cluster === id).length;
      if (n !== AMA_QUESTIONS_PER_EPISODE) throw new Error(`AMA-Bench: episode ${id} has ${n} of ${AMA_QUESTIONS_PER_EPISODE} questions`);
    }
  return {
    LoCoMo: { base: qaItems(locomo[0]), candidate: qaItems(locomo[1]), expectedIds: locomoIds },
    "AMA-Bench": { base, candidate, expectedIds: base.map((row) => row.id) },
  };
}

/** Share of questions whose every required piece of evidence was recalled. */
function evidenceCoverage(get) {
  const of = (rows) => ({
    questions: rows.length,
    allRequired: rows.filter(Boolean).length,
    share: share(rows.filter(Boolean).length, rows.length),
  });
  const locomo = (arm) => {
    const report = get("locomo", arm);
    return report?.status === "completed"
      ? of(
          locomoItems(report)
            .filter((row) => row.evidenceAllRequired !== undefined)
            .map((row) => row.evidenceAllRequired),
        )
      : null;
  };
  const ama = (arm) => {
    const report = get("ama-bench", arm);
    if (report?.status !== "completed") return null;
    const questions = report.episodes.flatMap((episode) => episode.questions).filter((question) => question.recall?.goldTerms > 0);
    return of(questions.map(({ recall }) => recall.goldTermsRecalled >= recall.goldTerms));
  };
  return {
    LoCoMo: { unit: "annotated evidence rounds", P: locomo("P"), "full-r": locomo("full-r") },
    "AMA-Bench": { unit: "the answer's own terms found in recall results", P: ama("P"), agent: ama("agent") },
  };
}

/** Tokens and dollars per successful session, from the ledger: every attempt counts, and a resumed job counts once. */
function costPerSuccess(get, summary, { leg, models }) {
  const row = (arm) => {
    const report = get("work-outcome", arm);
    const rows = report?.status === "completed" ? workRows(report, arm) : null;
    const calls = summary.filter((entry) => entry.job === adevJobId("work-outcome", arm, "gate", leg));
    if (!rows || !calls.length) return null;
    const own = calls.filter((entry) => !models.judges.includes(entry.ref));
    const sum = (list, key) => list.reduce((total, entry) => total + entry[key], 0);
    const successes = rows.filter((session) => session.W6 === 1).length;
    const tokens = sum(own, "input") + sum(own, "output");
    return {
      sessions: rows.length,
      successes,
      tokens,
      usd: round(sum(own, "usd"), 3),
      judgesUsd: round(sum(calls, "usd") - sum(own, "usd"), 3),
      tokensPerSuccess: successes ? Math.round(tokens / successes) : null,
      usdPerSuccess: successes ? round(sum(own, "usd") / successes, 5) : null,
    };
  };
  return {
    note: "agent, memory workers and the simulator, retries included; judges apart",
    ...Object.fromEntries(["P", "agent", "agent-sleep"].map((arm) => [arm, row(arm)])),
  };
}

function claimSupport(get) {
  const report = get("work-outcome", ADEV_AUDIT_ARM)?.report;
  if (!report) return { status: "not-run" };
  const threshold = WORK_OUTCOME_CRITERIA.rows.work.W5.supportedShareAtLeast;
  const read = (entry) =>
    entry && {
      sampled: entry.sampled,
      judged: entry.judged,
      supportedShare: entry.supportedShare,
      supportedShareWilsonLow: entry.supportedShareWilsonLow ?? null,
    };
  const w5 = report.w5?.[ADEV_AUDIT_ARM];
  return {
    arm: ADEV_AUDIT_ARM,
    threshold,
    ...read(w5),
    // Preset agent writes no captured rules, so W5's own claims can be few or none; the Rehearsal claims stand beside them.
    status: !w5?.sampled ? "no-claims" : w5.supportedShare === null ? "not-judged" : w5.supportedShare >= threshold ? "met" : "missed",
    rehearsalClaims: read(report.rehearsalClaims?.[ADEV_AUDIT_ARM]) ?? null,
  };
}

function longBlock(get, manifest, sessions) {
  if (!sessions.length) return null;
  const rows = sessions.flatMap((session) => ["memory-off-llm", "STM-only"].map((arm) => get(`long.${session}`, arm)));
  assertOneProduct("session-bench-long", rows, manifest);
  return import("./session-bench-long/live.mjs").then(({ unitsFromLongRows }) => {
    const pressureTasks = pressureTasksFrom(
      Object.fromEntries(rows.filter((row) => row.arm === "STM-only").map((row) => [row.session, row.instrumentation.summary])),
    );
    const compared = compareLong(unitsFromLongRows(rows, { pressureTasks }), ["memory-off-llm", "STM-only"]);
    const points = (metric) => {
      const value = compared.metrics?.[metric];
      return value?.diff === undefined
        ? null
        : { n: value.n, diff: round(value.diff * 100), ci95: value.ci95.map((side) => round(side * 100)) };
    };
    return {
      orientation: "STM-only minus LLM compaction, points",
      sessions: compared.sessions,
      after: points("after"),
      control: points("C-stable"),
      task: points("task"),
      caveat: `${sessions.length} session(s), as many clusters: the interval shows a direction only`,
    };
  });
}

/** `reproduced` needs the sign and an interval that does not deny it; `reversed` an interval wholly on the other side. */
const direction = (estimate, [low, high] = [null, null]) =>
  estimate === null || estimate === undefined || low === null
    ? "not-read"
    : high < 0
      ? "reversed"
      : estimate > 0
        ? "reproduced"
        : "not-reproduced";

function gateDirections({ get, combined, long, quoted, deferredR1 }) {
  const mean = (arm) => {
    const personas = (get("work-outcome", arm)?.report?.personas ?? []).filter((row) => row.storeBytes);
    return personas.length ? Math.round(personas.reduce((sum, row) => sum + row.storeBytes, 0) / personas.length) : null;
  };
  const lifecycle = get("lifecycle", "full-r");
  const [slept, awake] = [mean("agent-sleep"), mean("agent")];
  const sleep = combined?.sleepAlone;
  return {
    "M-3": {
      claim: "Rehearsal helps agent work against P, and does not hurt QA",
      work: combined ? direction(combined.pooled.estimate, combined.pooled.ci95) : "not-read",
      qa: combined
        ? Object.fromEntries(
            combined.rows.filter((row) => QA_ROWS.includes(row.row)).map((row) => [row.row, direction(row.estimate, row.ci95)]),
          )
        : "not-read",
      R1:
        lifecycle?.status === "completed"
          ? {
              verifiedShare: lifecycle.summary.verifiedShare,
              semanticWrites: lifecycle.summary.semanticWrites,
              // Same model and seeds, before Task 0.6's change to Rehearsal.
              task05: deferredR1,
            }
          : "not-read",
    },
    "M-5": {
      claim: "Sleep changes no Z1 row and makes stores smaller",
      Z1: sleep ? { outcome: sleep.outcome, pooled: sleep.pooled.estimate, ci95: sleep.pooled.ci95 } : "not-read",
      meanStoreBytes: { "agent-sleep": slept, agent: awake },
      stores: slept === null || awake === null ? "not-read" : slept < awake ? "smaller" : "not-smaller",
    },
    "1651acc7": {
      claim: "STM-only beats LLM compaction after the context first overflows",
      earlierDev: { diff: 58.3, ci95: [49.4, 66.7] },
      after: long?.after ?? "not-read",
      direction: long?.after ? direction(long.after.diff, long.after.ci95) : "not-read",
    },
    quoted,
  };
}

/** Pure but for the pinned files it quotes: `reports` by job id, the ledger's `summary`, and the manifest of the run. */
export async function buildAdevReport({
  root = ".",
  manifest,
  reports,
  summary = [],
  spentUsd = null,
  stopped = {},
  warnings = [],
  locomoIds,
} = {}) {
  const { leg } = manifest;
  const jobs = adevJobs({ leg });
  // A report filed under another job's name would turn a gain into harm, or harm into a pass: it is no report of the job.
  const swapped = new Set(jobs.filter((job) => reports.has(job.id) && !isReportOf(reports.get(job.id), job)).map((job) => job.id));
  const get = (block, arm) => {
    const id = adevJobId(block, arm, "gate", leg);
    return swapped.has(id) ? undefined : reports.get(id);
  };
  const ids =
    locomoIds ??
    Object.values(JSON.parse(await readFile(join(root, "scripts/memory-bench/robustness-locomo.json"), "utf8")).abilities.dev)
      .flat()
      .map((id) => `locomo:${id}`);
  const unread = jobs.filter(
    (job) => swapped.has(job.id) || reports.get(job.id)?.status !== "completed" || reports.get(job.id).productHash !== manifest.productHash,
  );
  // Amendment 1: only the cash may leave a job unread, and only one the verdict does not need.
  const cut = new Set(unread.filter((job) => stopped[job.id] && !swapped.has(job.id) && !isCoreJob(job)).map((job) => job.id));
  const notRead = jobs.filter((job) => cut.has(job.id)).map((job) => ({ job: job.id, block: job.block, why: "cash-ceiling" }));
  const missing = unread
    .filter((job) => !cut.has(job.id))
    .map((job) => {
      const report = reports.get(job.id);
      const why = stopped[job.id]
        ? "stopped-by-cash-cap"
        : !report
          ? "not-run"
          : swapped.has(job.id)
            ? "another-arm"
            : report.status === "completed"
              ? "another-product"
              : report.status;
      return { job: job.id, block: job.block, why };
    });
  const problems = [];
  const attempt = async (work) => {
    try {
      return await work();
    } catch (error) {
      problems.push(String(error.message).slice(0, 300));
      return null;
    }
  };
  const expectedPersonas = ["assistant", "coding"].flatMap((family) => partitionPersonas(family, "dev"));
  const pair = async (baseArm, candidateArm, rest) => {
    const runs = [baseArm, candidateArm].map((arm) => get("work-outcome", arm));
    assertOneProduct("work-outcome", runs, manifest);
    return fullProductReport({ ...pairedWorkRows(...runs), expectedPersonas, marginPoints: ADEV_MARGIN_POINTS, ...rest });
  };
  const agentCut = cut.has(adevJobId("work-outcome", "agent", "gate", leg));
  const sleepAlone = agentCut ? null : await attempt(() => pair("agent", "agent-sleep", { namedRows: ["W1", "W2", "W3", "W4", "W6"] }));
  const combined = await attempt(async () =>
    applyQaFloor(await pair("P", "agent-sleep", { suites: await qaSuites(get, manifest, ids), namedRows: [...ADEV_NAMED_ROWS] })),
  );
  // Whole sessions only: a session with one arm compares nothing.
  const sessions = ADEV_LONG_SESSIONS.filter((session) => !notRead.some((row) => row.block === `long.${session}`));
  const long = await attempt(() => longBlock(get, manifest, sessions));
  // Two arms that both do nothing are equal, and equal passes. Such a run measured the harness, not the product.
  for (const arm of ["P", "agent", "agent-sleep"]) {
    const report = get("work-outcome", arm);
    if (report?.status === "completed" && !workRows(report, arm)?.some((row) => row.W6 === 1))
      problems.push(`work-outcome ${arm}: no session succeeded`);
  }
  for (const [name, block, arms, items] of [
    ["LoCoMo", "locomo", ["P", "full-r"], qaItems],
    ["AMA-Bench", "ama-bench", ["P", "agent"], amaItems],
  ])
    for (const arm of arms) {
      const report = get(block, arm);
      if (report?.status === "completed" && !items(report).some((row) => row.value > 0))
        problems.push(`${name} ${arm}: no answer was right`);
    }
  problems.push(...warnings.filter((text) => text.startsWith(legJobPrefix(leg, "gate")) && text.includes("zero memory activity")));
  const read = async (path) => (existsSync(join(root, path)) ? readFile(join(root, path), "utf8") : null);
  const quoted = {};
  for (const [gate, path] of Object.entries(QUOTED)) {
    const text = await read(path);
    const value = text && JSON.parse(text);
    quoted[gate] = text
      ? { path, sha256: sha256(text), reads: value.outcomeClass ?? value.status ?? "see file", ranHere: false }
      : { path, missing: true };
  }
  const heldout = await read(LONG_HELDOUT_GATE);
  quoted["1651acc7 (held-out)"] = heldout
    ? { path: LONG_HELDOUT_GATE, sha256: sha256(heldout), ranHere: false }
    : { path: LONG_HELDOUT_GATE, missing: true };
  const deferredText = await read(DEFERRED);
  const deferred = deferredText && JSON.parse(deferredText).lifecycle?.["full-r"];
  const deferredR1 = deferred
    ? { path: DEFERRED, sha256: sha256(deferredText), verifiedShare: deferred.verifiedShare, semanticWrites: deferred.semanticWrites }
    : null;

  const complete =
    !missing.length && !problems.length && combined !== null && (agentCut || sleepAlone !== null) && (!sessions.length || long !== null);
  // Harm in complete decision rows is news even when another block is missing; a pass is not.
  const outcome = combined?.outcome === "harm" ? "harm" : complete ? combined.outcome : "incomplete";
  const reasons = [
    ...(combined?.reasons ?? []),
    ...(complete ? [] : [...missing.map((row) => `missing:${row.job}:${row.why}`), ...problems.map((text) => `unreadable:${text}`)]),
  ];
  return {
    kind: "223-adev-report",
    schemaVersion: 1,
    plan: "223",
    task: "1",
    gate: "A-dev",
    leg,
    partition: "dev",
    status: complete ? "complete" : "incomplete",
    outcome,
    verdict: outcome,
    reasons,
    missing,
    notRead,
    next: {
      pass: "freeze on this commit",
      harm: "bisect on the suite that showed harm (design section 5)",
      "not-decided": "the owner accepts it or pays for repeats; accepting is recommended when the pooled lower bound is at least -5",
      incomplete: "run the missing jobs; no verdict before that",
    }[outcome],
    frozenProductHash: manifest.frozenProductHash,
    productHash: manifest.productHash,
    commit: manifest.tree.commit,
    manifestHash: manifest.manifestHash,
    design: manifest.design,
    amendment: manifest.amendment,
    models: manifest.models,
    routeSettings: manifest.routeSettings,
    arms: {
      candidate: "agent-sleep",
      base: "P",
      configs: { P: { ltm: WORK_OUTCOME_CRITERIA.arms.P.fabric }, ...ADEV_WORK_ARMS },
      sleepEverySessions: manifest.sleepEverySessions,
    },
    pairs: { "work-outcome": "agent-sleep vs P", LoCoMo: "full-r vs P", "AMA-Bench": "agent vs P" },
    decision: combined,
    sleepAlone,
    W5: claimSupport(get),
    evidenceCoverage: evidenceCoverage(get),
    costPerSuccess: costPerSuccess(get, summary, manifest),
    sessionBenchLong: long,
    gateDirections: gateDirections({ get, combined: combined && { ...combined, sleepAlone }, long, quoted, deferredR1 }),
    spend: { usd: spentUsd, capUsd: manifest.cashCapUsd },
    healthWarnings: warnings,
    limitations: [
      "The QA rows cover STM, Rehearsal and LTM. No QA row runs Sleep; only work-outcome does.",
      "LoCoMo's full-r arm is plan 219's measured arm, with scope priming on; the agent arms have it off.",
      `One answer model (${manifest.models.answer}). LoCoMo has nine conversations; its row can miss a large loss, hence the 10-point floor.`,
      "BEAM-100K and MemoryAgentBench-CR ran as one-history probes on Claude Haiku 5.5, for price and runner faults; they decide nothing.",
      ...(notRead.length ? [`The cash ceiling left ${notRead.length} job(s) outside the verdict unread (notRead).`] : []),
      "Rows quoted from earlier gates were not run on this product.",
    ],
  };
}

/** Why a gate job of a leg cannot be run any more: the guard stopped it, or it no longer fits under the ceiling. */
const cashStops = (health, leg) =>
  Object.fromEntries(
    adevJobs({ leg }).flatMap((job) => {
      const row = health.jobs.find((entry) => entry.job === job.id);
      const need = Math.max(job.expectedUsd - (row?.usd ?? 0), job.expectedUsd / 10);
      if (row?.status === "completed" || row?.status === "running") return [];
      return row?.stoppedBy || health.spentUsd + need > ADEV_GATE_CEILING_USD ? [[job.id, row?.stoppedBy ?? "ceiling"]] : [];
    }),
  );

export async function writeAdevReport({ root = ".", leg = ADEV_FIRST_LEG } = {}) {
  const manifest = JSON.parse(await readFile(join(root, adevManifestPath("gate", leg)), "utf8"));
  const reports = await loadM3Reports(join(root, ADEV_RUNS), `${legOutputPrefix(leg, "gate")}-`);
  const health = await adevHealth({ root });
  let summary = [];
  if (existsSync(resolve(root, ADEV_LEDGER))) {
    const ledger = openCashLedger(resolve(root, ADEV_LEDGER));
    summary = ledger.summary();
    ledger.close();
  }
  const path = join(root, ADEV_REPORT);
  const earlier = existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : null;
  // One leg decides. Another leg's finished report is never replaced by a second opinion.
  if (earlier?.status === "complete" && earlier.leg !== leg)
    throw new Error(`AdevReport: ${ADEV_REPORT} holds leg ${earlier.leg}'s finished report; leg ${leg} may not replace it`);
  const report = await buildAdevReport({
    root,
    manifest,
    reports,
    summary,
    spentUsd: health.spentUsd,
    stopped: cashStops(health, leg),
    warnings: health.jobs.flatMap((job) => job.warnings.map((text) => `${job.job}: ${text}`)),
  });
  // The owner's word on a not-decided read is written by hand; a rebuild of the same read keeps it.
  if (earlier?.ownerAcceptance && earlier.manifestHash === report.manifestHash && earlier.verdict === report.verdict)
    report.ownerAcceptance = earlier.ownerAcceptance;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(report, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
  return report;
}
