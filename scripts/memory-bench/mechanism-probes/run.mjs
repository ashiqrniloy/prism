/**
 * Plan 210 Task 2: run every mechanism probe offline and write `mechanisms.json`.
 *
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --out docs/_evidence/memory-bench/210/mechanisms.json
 *   bun scripts/memory-bench/mechanism-probes/run.mjs --group lifecycle        # one group, printed
 *   bun scripts/memory-bench/mechanism-probes/run.mjs --only lifecycle.verification
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only stm --out docs/_evidence/memory-bench/217/stm-probes.json
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --out docs/_evidence/memory-bench/219/rehearsal-probes.json
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only non-declarative --out docs/_evidence/memory-bench/220/non-declarative-probes.json
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only sleep --out docs/_evidence/memory-bench/221/sleep-probes.json
 *
 * `--only` takes probe ids or group names. The `stm` group (plan 217 Task 5) probes the memory model's short-term memory
 * on the long-session fixture, and the `rehearsal` group (plan 219 Task 6) probes Rehearsal on the multi-session
 * lifecycle fixture, and the `non-declarative` group (plan 220 Task 7) probes procedures, triggers, priming and
 * sensitization on that fixture's non-declarative overlay, and the `sleep` group (plan 221 Task 6) runs that fixture with
 * sleep cycles plus the Sleep overlay's planted cases; none is a plan 210 ledger row, so they stay out of `GROUPS` and each `--out` report is its own
 * (`memoryModelProbeReport`). The `wm` group (plan 218 Task 5; its evidence `218/wm-probes.json` stays as
 * written) left with working memory (plan 218.4 Task 5).
 *
 * Probes report hashes, counts and verdicts only. No model or network call is made.
 */
import "./deterministic-ids.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { POST_210_CANDIDATES } from "../feature-ledger-features.mjs";
import { probeRow, withProbeEnv, withTempRoot } from "./harness.mjs";

const root = resolve(import.meta.dir, "../../..");
export const GROUPS = ["lifecycle", "retrieval", "write", "scopes", "delivery", "kinds", "ontology", "om", "surface"];
/** Memory-model groups (plans 217–222): probed on demand, never part of the plan 210 ledger coverage. */
export const MEMORY_MODEL_GROUPS = ["stm", "rehearsal", "non-declarative", "sleep"];
export const STM_PROBES_KIND = "217-task5-stm-probes";
export const REHEARSAL_PROBES_KIND = "219-task6-rehearsal-probes";
export const NON_DECLARATIVE_PROBES_KIND = "220-task7-non-declarative-probes";
export const SLEEP_PROBES_KIND = "221-task6-sleep-probes";
const MEMORY_MODEL_REPORTS = {
  stm: {
    kind: STM_PROBES_KIND,
    plan: "217",
    task: "5",
    note: "Offline, deterministic STM mechanism probes on the long-session fixture: scripted main and STM models, real memory system. Counts, hashes and verdicts only.",
    async fixture() {
      const { longSession } = await import("./stm.mjs");
      const fixture = longSession();
      return { sha256: fixture.hashes, messageEntries: fixture.messageEntries, tasks: fixture.tasks.length, events: fixture.events.length };
    },
  },
  rehearsal: {
    kind: REHEARSAL_PROBES_KIND,
    plan: "219",
    task: "6",
    note: "Offline, deterministic Rehearsal mechanism probes on the multi-session lifecycle fixture (7 seeds x 24 sessions): scripted main, STM and Rehearsal models, real memory system on SQLite. Counts, hashes and verdicts only.",
    async fixture() {
      const { multiSession, multiSessionRuns } = await import("./rehearsal.mjs");
      const fixture = multiSession();
      const { seconds } = await multiSessionRuns();
      return {
        sha256: fixture.pins,
        ...(fixture.variant === "paraphrased" ? { variant: fixture.variant } : {}),
        seeds: fixture.seeds.length,
        sessions: fixture.seeds.reduce((sum, seed) => sum + seed.sessions.length, 0),
        turns: fixture.seeds.reduce((sum, seed) => sum + seed.sessions.reduce((n, session) => n + session.turns.length, 0), 0),
        runSeconds: seconds,
      };
    },
  },
  "non-declarative": {
    kind: NON_DECLARATIVE_PROBES_KIND,
    plan: "220",
    task: "7",
    note: "Offline, deterministic non-declarative mechanism probes on the multi-session lifecycle fixture's non-declarative overlay (7 seeds) and the long-session replay (the benign replay): the product's rule capture, Rehearsal port, trigger, procedure, priming and skill-graduation modules over in-memory stores, and two real agents (deny over ask, tool-output injection). Counts, hashes and verdicts only.",
    async fixture() {
      const { nonDeclarative } = await import("./non-declarative.mjs");
      const { longSessionHashes } = await import("../long-session.mjs");
      const fixture = nonDeclarative();
      return {
        sha256: { overlay: fixture.pins, templated: fixture.templatedPins, longSessionReplay: longSessionHashes() },
        seeds: fixture.seeds.length,
      };
    },
  },
  sleep: {
    kind: SLEEP_PROBES_KIND,
    plan: "221",
    task: "6",
    note: "Offline, deterministic Sleep mechanism probes: the multi-session lifecycle fixture (7 seeds x 24 sessions) run without Sleep and with memory:sleep every 3 and every 6 sessions (scripted main, STM, Rehearsal and Sleep models, real memory system on SQLite), and the Sleep overlay's planted cases per seed on fresh long-term memories. Counts, hashes and verdicts only.",
    async fixture() {
      const { multiSession } = await import("./rehearsal.mjs");
      const { sleepOverlayPins, sleepRuns } = await import("./sleep.mjs");
      const fixture = multiSession();
      const { seconds, cycles } = await sleepRuns();
      return {
        sha256: { lifecycle: fixture.pins, overlay: sleepOverlayPins() },
        seeds: fixture.seeds.length,
        sessions: fixture.seeds.reduce((sum, seed) => sum + seed.sessions.length, 0),
        cycles,
        runSeconds: seconds,
      };
    },
  },
};

/** A memory-model group's evidence (`stm`, `rehearsal`, `non-declarative`, `sleep`): rows, errors and the fixture pins; counts, hashes and verdicts only. */
export async function memoryModelProbeReport({ rows, errors = [], group = "stm" }) {
  const verdicts = {};
  for (const row of rows) verdicts[row.verdict] = (verdicts[row.verdict] ?? 0) + 1;
  const report = MEMORY_MODEL_REPORTS[group];
  if (!report) throw new Error(`MemoryBenchArguments: no memory-model probe report for ${group}`);
  return {
    schemaVersion: 1,
    kind: report.kind,
    plan: report.plan,
    task: report.task,
    note: report.note,
    fixture: await report.fixture(),
    summary: { probes: rows.length, verdicts, errors: errors.length },
    errors,
    probes: [...rows].sort((a, b) => a.id.localeCompare(b.id)).map(({ ms: _ms, ...row }) => row),
  };
}

export async function loadProbes(groups = GROUPS) {
  const all = [];
  for (const group of groups) {
    const module = await import(`./${group}.mjs`);
    for (const probe of module.probes) all.push({ ...probe, group });
  }
  return all;
}

/** Run probes one by one; a probe that throws is reported as a harness error, never as a verdict. */
export async function runProbes(probes, { log = () => {} } = {}) {
  const rows = [];
  const errors = [];
  for (const probe of probes) {
    const started = performance.now();
    try {
      const outcome = await withProbeEnv(() => withTempRoot((dir) => probe.run(dir)));
      const row = { ...probeRow(probe.id, outcome), group: probe.group, ms: Math.round(performance.now() - started) };
      rows.push(row);
      log(`${row.verdict.padEnd(12)} ${probe.id} fires=${row.fires} reaches=${row.reaches} correct=${row.correct}`);
    } catch (error) {
      errors.push({
        id: probe.id,
        group: probe.group,
        error: String(error?.message ?? error)
          .split("\n")[0]
          .slice(0, 240),
      });
      log(
        `ERROR        ${probe.id}: ${String(error?.stack ?? error)
          .split("\n")
          .slice(0, 4)
          .join(" | ")}`,
      );
    }
  }
  return { rows, errors };
}

/**
 * Ledger candidates whose mechanism left the product after the plan 210 ledger was frozen, so no probe is left to run.
 * The frozen evidence (`210/feature-ledger.json`, `dispositions.json`) stays as written.
 */
export const RETIRED_PROBE_ROWS = Object.freeze({
  "om.reflector": "working memory (the reflector's successor since plan 216) removed by plan 218.4 Task 5",
  "write.om-promotion": "the LTM reflection source retired by plan 218.4 Task 2 (working memory's records)",
  "write.session-consolidation": "session consolidation (`promote`) retired by plan 219 Task 3; Rehearsal replaces it",
});

/** Ledger candidates added after plan 210 (`feature-ledger-features.mjs`): memory-model probes cover them, not a 210 group. */
export const MEMORY_MODEL_PROBE_ROWS = POST_210_CANDIDATES;

export async function ledgerRows() {
  const evidence = join(root, "docs/_evidence/memory-bench/210");
  const ledger = JSON.parse(await readFile(join(evidence, "feature-ledger.json"), "utf8"));
  // A transferred row its destination plan removed (`dispositions.json`, e.g. plan 216 Task 7) has no mechanism left to probe.
  const dispositions = JSON.parse(await readFile(join(evidence, "dispositions.json"), "utf8"));
  const removed = new Set(dispositions.rows.filter((row) => /^removed by /.test(row.disposition)).map((row) => row.feature));
  return {
    candidates: ledger.features
      .filter(
        (feature) =>
          feature.candidate &&
          !removed.has(feature.id) &&
          !Object.hasOwn(RETIRED_PROBE_ROWS, feature.id) &&
          !Object.hasOwn(MEMORY_MODEL_PROBE_ROWS, feature.id),
      )
      .map((feature) => feature.id),
    known: ledger.features.map((feature) => feature.id),
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const value = (name) => {
    const index = argv.indexOf(name);
    return index < 0 ? undefined : argv[index + 1];
  };
  const only = value("--only")?.split(",");
  // A memory-model group loads when `--only` names it or one of its probes (`stm` or `stm.outcome`).
  const named = MEMORY_MODEL_GROUPS.filter((group) => only?.some((item) => item === group || item.startsWith(`${group}.`)));
  const onlyMemoryModel = named.length > 0 && only.every((item) => named.some((group) => item === group || item.startsWith(`${group}.`)));
  const groups = value("--group")?.split(",") ?? (onlyMemoryModel ? named : [...GROUPS, ...named]);
  const variant = value("--variant");
  if (variant) (await import("./rehearsal.mjs")).useFixtureVariant(variant);
  let probes = await loadProbes(groups);
  if (only) probes = probes.filter((probe) => only.includes(probe.id) || only.includes(probe.group));
  const memoryModelOnly = probes.length > 0 && probes.every((probe) => MEMORY_MODEL_GROUPS.includes(probe.group));
  const started = performance.now();
  const { rows, errors } = await runProbes(probes, { log: (line) => console.error(line) });
  const out = value("--out");
  const groupsRun = [...new Set(probes.map((probe) => probe.group))];
  if (out && memoryModelOnly && groupsRun.length !== 1)
    throw new Error("MemoryBenchArguments: --out writes one memory-model group at a time");
  if (out && memoryModelOnly) {
    const report = await memoryModelProbeReport({ rows, errors, group: groupsRun[0] });
    report.durationSeconds = Math.round((performance.now() - started) / 1000);
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), `${JSON.stringify(report, null, 2)}\n`);
    console.error(`wrote ${out}: ${rows.length} probes, ${errors.length} errors`);
  } else if (out) {
    const { buildReport } = await import("./report.mjs");
    let replay;
    if (!argv.includes("--no-replay")) {
      const { runReplays } = await import("./replay.mjs");
      const maxSessions = value("--max-sessions");
      replay = await withProbeEnv(() => runReplays(maxSessions === undefined ? {} : { maxSessions: Number(maxSessions) }));
      for (const row of replay.replays)
        console.error(`replay      ${row.suite} turns=${row.turns} sessions=${row.sessionsReplayed}/${row.sessionsTotal}`);
    }
    const report = await buildReport({ rows, errors, ...(await ledgerRows()), replay });
    report.durationSeconds = Math.round((performance.now() - started) / 1000);
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), `${JSON.stringify(report, null, 2)}\n`);
    console.error(`wrote ${out}: ${rows.length} probes, ${errors.length} errors`);
  }
  if (errors.length) process.exitCode = 1;
}
