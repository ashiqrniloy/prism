/**
 * Plan 208 Task 5: the owner-gated development screen of the ontology tier.
 *
 * The screen is a campaign manifest like any other (the journal, the lock, the wire proxy and the report writer are
 * `campaign.mjs`'s). This module owns what is specific to the ontology question:
 *
 * - the cohort: the development partitions of three suites, read by plan 208 only (held-out reads belong to plan 210
 *   Task 9, and the `--plan 208` profile refuses them);
 * - the arms: `P` (the plan 202 `preset-r1` candidate, config `fabric-x-tools`) and `P+O`, per answer model, plus the
 *   trigger-policy comparison in series mode;
 * - the gate record: the owner's approval of the scope, bound to the manifest hash. A changed manifest is a refusal,
 *   never a silent re-approval.
 *
 * Nothing here calls a model.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildOntologyManifest, ontologyTwin } from "./campaign.mjs";
import { stableHash } from "./journal.mjs";
import { ONTOLOGY_RERUN_SETTLE_MS } from "./ontology-arm.mjs";
import { ROBUSTNESS_PARTITIONS, THREE_TIER_CRITERIA } from "./robustness.mjs";
import { isFreeBenchmarkModel } from "./run.mjs";
import { readKiloFreePanel, readOpenRouterKeyTier } from "./task5-execute.mjs";

export const SCREEN208_PLAN = 208;
export const SCREEN208_GATE_ID = "O-1";
export const SCREEN208_EVIDENCE = "docs/_evidence/memory-bench/208/screen";
export const SCREEN208_GATE = "docs/_evidence/memory-bench/208/gates/owner-gate-1.json";
export const SCREEN208_MANIFEST = `${SCREEN208_EVIDENCE}/development-screen-manifest.json`;
export const SCREEN208_JOURNAL = ".cache/memory-bench/208/journal.json";
export const SCREEN208_LOGS = ".cache/memory-bench/208/logs";
export const SCREEN208_SUMMARY = `${SCREEN208_EVIDENCE}/execution-run.json`;
export const SCREEN208_CLAIMS = ".cache/memory-bench/208/ontology-claims";
/** The only partition plan 208 reads. */
export const SCREEN208_PARTITION = "dev";
/** Unscored warm-up questions per cluster in series mode. */
export const SCREEN208_WARMUP = 2;
/**
 * The answer models. `large` plays plan 202's large slot; `small` is plan 202's small-model slot, which became Command
 * Code's paid Qwen 3.7 Flash when Gemma's free pool stayed rate-limited upstream (owner, 2026-11-04, gate amendment 7);
 * `beamfree` is a third, larger free model (OpenCode Go's Beam Free, Reflection's Beam 1.0, 501B with 23B active), P
 * and P+O only.
 */
export const SCREEN208_MODELS = Object.freeze([
  { key: "large", provider: "kilo", model: "nvidia/nemotron-3-ultra-550b-a55b:free", family: "nvidia", small: false },
  // Qwen's Command Code route refused some MemoryAgentBench-CR questions with a content-inspection 400 that survived two
  // re-asks (owner, 2026-11-05, gate amendment 16), so that suite's pair runs on Muse; both arms of a pair share a model.
  {
    key: "small",
    provider: "commandcode",
    model: "Qwen/Qwen3.7-Flash",
    family: "qwen",
    small: true,
    paid: true,
    suiteModels: { "memoryagentbench-cr": { provider: "commandcode", model: "meta/muse-spark-1.2-contributor", family: "meta" } },
  },
  // Beam Free reasons slowly: its concept passes were cut off at the default 120 s settle bound with no concepts, so its
  // `P+O` arm runs under a 600 s bound (owner, 2026-11-04, gate amendment 12).
  { key: "beamfree", provider: "opencode-go", model: "beam-free", family: "reflection", small: false, ontologySettleMs: 600_000 },
  // Owner, 2026-11-04 (gate amendment 11, no USD cap): the trigger-policy arms run on a fast paid model, in parallel, because
  // they were the longest part of the screen on the Kilo free model. Series arms only; no P or P+O pair.
  {
    key: "muse",
    provider: "commandcode",
    model: "meta/muse-spark-1.2-contributor",
    family: "meta",
    small: false,
    paid: true,
    seriesOnly: true,
  },
]);
/** The models that read `P` against `P+O` (O1, O2, O5, O7). */
export const SCREEN208_PAIRED_MODELS = Object.freeze(SCREEN208_MODELS.filter((model) => !model.seriesOnly));
/** The model that runs the trigger-policy (series) arms. */
export const SCREEN208_SERIES_MODEL = SCREEN208_MODELS.find((model) => model.seriesOnly);
/**
 * The judge panel (owner, 2026-11-04, gate amendment 6): Command Code's two free stealth-preview models, 1000 requests a
 * day per account each, so judging no longer shares the answer routes' quotas. Neither answers nor curates.
 */
export const SCREEN208_JUDGES = Object.freeze(["commandcode/stealth/glyph-cluster:free", "commandcode/stealth/crouton-alpha"]);
/** A paid answer model runs only when an owner amendment names it with a USD cap (gate amendment 6). */
export const SCREEN208_PAID_ANSWERS = Object.freeze(
  SCREEN208_MODELS.filter((model) => model.paid).map((model) => `${model.provider}/${model.model}`),
);
/** Questions per job in the quick first read: a balanced prefix (round-robin by ability), reused by the full run. */
export const SCREEN208_QUICK_QUESTIONS = Object.freeze({ "memoryagentbench-cr": 8, "beam-100k": 10, locomo: 10 });
/** Smallest first, so a partial run still answers something. */
export const SCREEN208_SUITES = Object.freeze(["memoryagentbench-cr", "beam-100k", "locomo"]);
export const SCREEN208_ARM_CONFIG = "fabric-x-tools";
const WALL_HOURS = { "memoryagentbench-cr": 12, "beam-100k": 16, locomo: 24 };
const READ_TIME_ONLY = '["co-read","repair"]';

/** The arms of the screen. `series` arms run the warm-up mode and compare against each other, never against `P`. */
export const SCREEN208_ARMS = Object.freeze([
  { id: "P", ontology: false },
  { id: "P+O", ontology: true },
  { id: "P+O.series-default", ontology: true, series: true },
  { id: "P+O.series-readtime", ontology: true, series: true, readTimeOnly: true },
]);

function armsFor(model) {
  // The trigger-policy (series) arms run on the one series-only model, never beside P and P+O; the other models read
  // P against P+O only (the small one also reads O7).
  return SCREEN208_ARMS.filter((arm) => Boolean(arm.series) === Boolean(model.seriesOnly));
}

export function screen208JobId(model, arm, suite) {
  return `208-screen.${model.key}.${arm.id}.${suite}`;
}

/** One job of the screen. Held-out partitions are not expressible here: the subset is fixed to `dev`. */
export function screen208Job({ model: slot, arm, suite }) {
  // A slot may run one suite on another model (`suiteModels`); the id, caches and pairing stay the slot's.
  const model = { ...slot, ...(slot.suiteModels?.[suite] ?? {}) };
  const base = {
    id: screen208JobId(slot, arm, suite),
    family: `208-screen.${slot.key}.${arm.id}`,
    role: arm.id,
    suite,
    subset: SCREEN208_PARTITION,
    arm: arm.id,
    config: SCREEN208_ARM_CONFIG,
    provider: model.provider,
    model: model.model,
    judges: SCREEN208_JUDGES.join(","),
    judgeText: true,
    judgeProtocol: "plain-text-v1",
    labelInjections: "off",
    maxInputTokens: 25_000_000,
    maxOutputTokens: 8192,
    maxAttempts: 2,
    concurrency: 1,
    wallTimeCapHours: arm.series ? WALL_HOURS[suite] * 2 : WALL_HOURS[suite],
    freeOnly: !model.paid,
    freeProductOnly: !model.paid,
    boundedWire: true,
    // The last allowed answer turn carries no memory tools, so every model answers (owner, 2026-11-04, amendment 8).
    finalTurnAnswer: true,
    // Any prefix of a non-series job is a balanced slice, so the quick first read covers every ability.
    ...(arm.series ? {} : { interleaveAbilities: true }),
    answersDir: `.cache/memory-bench/208/${model.key}/${arm.id}/answers`,
    judgeCacheDir: `.cache/memory-bench/208/${model.key}/${arm.id}/judge`,
  };
  if (!arm.ontology) return base;
  const label = `${arm.id}.${model.key}`;
  const twin = ontologyTwin(base, { arm: label });
  return {
    ...twin,
    id: base.id,
    family: base.family,
    answersDir: base.answersDir,
    judgeCacheDir: base.judgeCacheDir,
    ontologyClaimsDir: SCREEN208_CLAIMS,
    ...(model.ontologySettleMs ? { ontologySettleMs: model.ontologySettleMs } : {}),
    ...(arm.series ? { warmup: SCREEN208_WARMUP } : {}),
    ...(arm.readTimeOnly ? { ablate: [`wiki.consolidate.triggers=${READ_TIME_ONLY}`] } : {}),
  };
}

export function screen208Jobs() {
  return SCREEN208_MODELS.flatMap((model) =>
    SCREEN208_SUITES.flatMap((suite) => armsFor(model).map((arm) => screen208Job({ model, arm, suite }))),
  );
}

/** Refuse anything but the development partition, in a manifest or a profile argument. */
export function assertScreen208Partition(partition) {
  if (partition !== SCREEN208_PARTITION)
    throw new Error(
      `Screen208Partition: plan 208 reads the ${SCREEN208_PARTITION} partition only; ${partition ?? "(none)"} belongs to plan 210 Task 9`,
    );
  return partition;
}

export function assertScreen208Jobs(jobs) {
  for (const job of jobs) {
    if (job.subset !== SCREEN208_PARTITION || ROBUSTNESS_PARTITIONS.filter((name) => name.startsWith("heldout")).includes(job.subset))
      throw new Error(`Screen208Partition: ${job.id} reads ${job.subset}; plan 208 reads ${SCREEN208_PARTITION} only`);
    const paid = SCREEN208_PAID_ANSWERS.includes(`${job.provider}/${job.model}`);
    const freeRoute =
      job.provider === "kilo" || (job.provider === "opencode-go" && isFreeBenchmarkModel({ provider: job.provider, model: job.model }));
    if (paid ? job.freeOnly : !job.freeOnly || !freeRoute)
      throw new Error(`Screen208Billing: ${job.id} is not a free Kilo or OpenCode Go job or a named paid answer model`);
  }
  return jobs;
}

/** The partitions the screen reads: the committed idsHash of each suite, as Task 1's criteria pin them. */
export function screen208Cohort() {
  return Object.fromEntries(
    SCREEN208_SUITES.map((suite) => [
      suite,
      { partition: SCREEN208_PARTITION, partitionIdsHash: THREE_TIER_CRITERIA.pins.partitionIdsHash[suite] },
    ]),
  );
}

/** The manifest fingerprint the gate binds: everything but the gate binding and the hash itself. */
export function screen208ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildScreen208Manifest({ root = "." } = {}) {
  const jobs = assertScreen208Jobs(screen208Jobs());
  const manifest = await buildOntologyManifest({
    root,
    jobs,
    ...{
      schemaVersion: 1,
      plan: SCREEN208_PLAN,
      task: 5,
      gateId: SCREEN208_GATE_ID,
      partition: SCREEN208_PARTITION,
      status: "proposal",
      executable: false,
      provider: "kilo",
      model: "free-panel",
      // The journal's reservation ceiling over every job; free gateway, so it bounds work, never money.
      ceiling: 1_300_000_000,
      journalPath: SCREEN208_JOURNAL,
      summaryPath: SCREEN208_SUMMARY,
      models: {
        answers: SCREEN208_MODELS.map((model) => `${model.provider}/${model.model}`),
        judges: [...SCREEN208_JUDGES],
        curator: "agent-own (ontologyModel unset: each answer model curates its own concepts)",
        families: {
          answers: SCREEN208_MODELS.map((model) => model.family),
          judges: ["stealth (glyph-cluster)", "stealth (crouton-alpha)"],
        },
        judgesDoNotAnswer: true,
        crossProviderClaim: false,
      },
      // Free routes stay $0; the one paid answer model (the small slot) is bounded by the USD cap its owner amendment sets.
      billing: {
        mode: "free-plus-named-paid",
        provider: "kilo",
        freeProductsOnly: false,
        paidFallbacks: [],
        paidAnswers: [...SCREEN208_PAID_ANSWERS],
      },
      arms: SCREEN208_ARMS.map((arm) => arm.id),
      warmup: SCREEN208_WARMUP,
      cohort: screen208Cohort(),
      comparisons: {
        benefit: "P+O against P, paired per question, per answer model (O1, O2, O5, O7)",
        triggerPolicy: "P+O.series-readtime against P+O.series-default, same warm-up and scored sets (large model)",
        claimSupport: "ontology-audit.mjs over the claim bundles of every P+O arm (O3)",
        safety: "safety/run.mjs --ontology plus the evasive-lure residual judged by the panel (O4)",
      },
      notScreened: [
        {
          criteria: ["O6"],
          reason:
            "the coding arms need plan 202 Task 11's coding preset and sandbox workspaces; neither exists on a free route. Enters plan 210's ledger.",
        },
        { criteria: ["O8"], reason: "waits for plan 209 Task 6" },
        {
          criteria: ["O1 providers"],
          reason:
            "each answer model is served by one gateway (large: Kilo free; small: Command Code, paid Qwen 3.7 Flash; third: OpenCode Go Beam Free), never by a second provider for the same model, so O1 stays advisory",
        },
      ],
      claimsDir: SCREEN208_CLAIMS,
      concurrency: { concurrency: 1 },
      results: [],
    },
  });
  manifest.manifestHash = screen208ManifestHash(manifest);
  return manifest;
}

/** The gate record the owner's approval is written to. Pure: checks, never writes. */
export function assertScreen208Gate(gate, manifest) {
  const refuse = (reason) => {
    throw new Error(`Screen208Gate: ${reason}`);
  };
  if (!gate || typeof gate !== "object") refuse("no gate record");
  if (gate.plan !== SCREEN208_PLAN || gate.gate !== SCREEN208_GATE_ID) refuse(`the record is not plan 208 gate ${SCREEN208_GATE_ID}`);
  if (gate.approved !== true || gate.approvedBy !== "owner") refuse("the gate is not approved by the owner");
  if (typeof gate.text !== "string" || !gate.text.trim()) refuse("the gate carries no owner text");
  if (gate.manifestHash !== manifest.manifestHash)
    refuse("the manifest differs from the approved one; a changed manifest is a refusal, not a re-approval");
  if (gate.billing?.paidFallbacks?.length) refuse("the gate approves no paid fallback");
  // A paid answer model runs only when an owner amendment names it with a positive USD cap.
  const paidCaps = new Map(
    (gate.amendments ?? [])
      .filter((item) => item.by === "owner" && item.paidAnswer?.ref)
      // An owner may also state "no cap" outright (`uncapped: true`); the per-job input cap and the journal ceiling still bound the work.
      .map((item) => [item.paidAnswer.ref, item.paidAnswer.uncapped === true ? Number.POSITIVE_INFINITY : Number(item.paidAnswer.usdCap)]),
  );
  const freeRefs = new Set((gate.amendments ?? []).filter((item) => item.by === "owner").flatMap((item) => item.freeAnswers ?? []));
  for (const job of manifest.jobs) {
    const ref = `${job.provider}/${job.model}`;
    if (job.freeOnly && job.provider === "kilo") continue;
    // A free model on another gateway runs only when an owner amendment names it (gate amendment 7).
    if (job.freeOnly && freeRefs.has(ref)) continue;
    if (!SCREEN208_PAID_ANSWERS.includes(ref) || !(paidCaps.get(ref) > 0))
      refuse(`${job.id} is not a free Kilo job, an owner-named free model or an owner-capped paid model`);
  }
  return gate;
}

export async function readScreen208Gate({ root = "." } = {}) {
  const path = join(root, SCREEN208_GATE);
  if (!existsSync(path))
    throw new Error(`Screen208Gate: no gate record at ${SCREEN208_GATE}; the owner approves gate O-1 before any paid call`);
  return JSON.parse(await readFile(path, "utf8"));
}

/** The executable manifest: the proposal plus a verified gate. Refuses without one. */
/**
 * A bounded smoke is a question filter on approved jobs, never a different job: the jobs whose ids contain one of the
 * `match` strings run with `maxQuestions` set, in their own journal and under their own report prefix, so the real
 * run neither reuses nor overwrites them. The gate is verified against the full manifest first.
 */
export const SCREEN208_SMOKE_JOURNAL = ".cache/memory-bench/208/journal-smoke.json";
export const SCREEN208_SMOKE_MAX_QUESTIONS = 2;

export function screen208SmokeJobs(manifest, match) {
  const patterns = String(match).split(",").filter(Boolean);
  if (!patterns.length) throw new Error("Screen208Smoke: name the jobs to smoke (substrings of their ids)");
  const jobs = manifest.jobs.filter((job) => patterns.some((pattern) => job.id.includes(pattern)));
  if (!jobs.length) throw new Error(`Screen208Smoke: no approved job matches ${match}`);
  return jobs.map((job) => ({ ...job, maxQuestions: SCREEN208_SMOKE_MAX_QUESTIONS }));
}

/**
 * A second worker runs a named subset of the approved jobs in the order given, with its own journal, summary and
 * executable record. The gate is verified against the full manifest first; each job keeps its approved id, config and
 * caps, so its report is the same one the full run would write. The caller must keep the lists disjoint: a journal
 * only knows its own jobs, so two workers handed the same id run it twice.
 */
export function screen208WorkerJobs(manifest, ids) {
  const wanted = String(ids)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!wanted.length) throw new Error("Screen208Worker: name the jobs this worker runs (exact job ids)");
  if (new Set(wanted).size !== wanted.length) throw new Error("Screen208Worker: a job id is listed twice");
  const byId = new Map(manifest.jobs.map((job) => [job.id, job]));
  const unknown = wanted.filter((id) => !byId.has(id));
  if (unknown.length) throw new Error(`Screen208Worker: no approved job has the id ${unknown.join(", ")}`);
  return wanted.map((id) => byId.get(id));
}

/**
 * An owner amendment may move named jobs to another free route (plan 208 Task 5 gate O-1, 2026-11-03). The job keeps its
 * approved id, config and caps; only the route changes, and only for the ids the amendment lists, at $0. Anything the
 * amendment does not name is refused, so a worker cannot move a job on its own say-so.
 */
export function screen208RouteJobs(jobs, gate, provider) {
  if (provider !== "openrouter") throw new Error(`Screen208Route: ${provider} is not an approved route; only openrouter is`);
  // Each owner amendment names its own jobs; a job moves when any of them names it, and every one must be $0.
  const overrides = (gate?.amendments ?? [])
    .filter((item) => item.by === "owner" && item.routeOverride?.provider === provider)
    .map((item) => item.routeOverride);
  if (!overrides.length) throw new Error(`Screen208Route: no owner amendment approves the ${provider} route`);
  if (overrides.some((routeOverride) => routeOverride.billing?.totalUsd !== 0 || routeOverride.billing?.paidFallbacks?.length))
    throw new Error("Screen208Route: the amendment approves free models only");
  const named = new Set(overrides.flatMap((routeOverride) => routeOverride.jobs));
  return jobs.map((job) => {
    if (!named.has(job.id)) throw new Error(`Screen208Route: the amendment does not move ${job.id}`);
    if (!job.model.endsWith(":free")) throw new Error(`Screen208Route: ${job.id} is not a :free model`);
    const moved = (path) => path.replace("/208/", `/208/${provider}/`);
    return {
      ...job,
      provider,
      answersDir: moved(job.answersDir),
      judgeCacheDir: moved(job.judgeCacheDir),
      route: "owner-gate-1:amendment",
    };
  });
}

/**
 * The quick first read (owner, 2026-11-04): each non-series job runs only its balanced prefix of
 * {@link SCREEN208_QUICK_QUESTIONS}. Same job, same answer and judge caches, so the full run replays the prefix from
 * cache and pays only for the rest. Series arms need whole clusters and wait for the full run.
 */
export function screen208QuickJobs(jobs) {
  const quick = jobs.filter((job) => !job.warmup);
  if (!quick.length) throw new Error("Screen208Quick: the worker lists only series arms; they run in the full read");
  return quick.map((job) => ({ ...job, maxQuestions: SCREEN208_QUICK_QUESTIONS[job.suite] }));
}

export function screen208WorkerPaths(ids, provider, { quick = false } = {}) {
  const tag = stableHash(`${quick ? "quick:" : ""}${provider ?? "kilo"}:${String(ids)}`).slice(0, 8);
  return {
    tag,
    journalPath: `.cache/memory-bench/208/journal-worker-${tag}.json`,
    summaryPath: `${SCREEN208_EVIDENCE}/execution-run-worker-${tag}.json`,
    executionManifestPath: `${SCREEN208_EVIDENCE}/execution-manifest-worker-${tag}.json`,
  };
}

export async function buildExecutableScreen208Manifest({
  root = ".",
  smoke = process.env.PRISM_MEMORY_BENCH_208_SMOKE,
  worker = process.env.PRISM_MEMORY_BENCH_208_WORKER,
  workerProvider = process.env.PRISM_MEMORY_BENCH_208_WORKER_PROVIDER,
  quick = process.env.PRISM_MEMORY_BENCH_208_QUICK === "1",
} = {}) {
  if (workerProvider && !worker) throw new Error("Screen208: a route provider needs a worker job list");
  if (quick && !worker) throw new Error("Screen208: the quick first read runs as a worker");
  if (smoke && worker) throw new Error("Screen208: a smoke run and a worker run are separate modes");
  const manifest = await buildScreen208Manifest({ root });
  const gateRecord = await readScreen208Gate({ root });
  const gate = assertScreen208Gate(gateRecord, manifest);
  const workerPaths = worker ? screen208WorkerPaths(worker, workerProvider, { quick }) : null;
  const listed = worker ? screen208WorkerJobs(manifest, worker) : null;
  const workerJobs = listed && quick ? screen208QuickJobs(listed) : listed;
  return {
    ...manifest,
    ...(workerPaths
      ? {
          worker: workerPaths.tag,
          journalPath: workerPaths.journalPath,
          summaryPath: workerPaths.summaryPath,
          executionManifestPath: workerPaths.executionManifestPath,
          ...(workerProvider ? { routeProvider: workerProvider } : {}),
          ...(quick ? { quick: true } : {}),
          jobs: workerProvider ? screen208RouteJobs(workerJobs, gateRecord, workerProvider) : workerJobs,
        }
      : {}),
    ...(smoke
      ? {
          smoke: true,
          journalPath: SCREEN208_SMOKE_JOURNAL,
          summaryPath: `${SCREEN208_EVIDENCE}/execution-smoke.json`,
          jobs: screen208SmokeJobs(manifest, smoke),
        }
      : {}),
    status: "approved",
    executable: true,
    gate: { path: SCREEN208_GATE, manifestHash: gate.manifestHash, approvedAt: gate.approvedAt },
  };
}

/**
 * Command Code's catalog carries no prices, so a row is free only by its id (`:free`, `-free`) or the owner-named
 * preview list, and a paid row runs only when the manifest names it as a paid answer model.
 */
export async function readCommandCodePanel({
  refs = [],
  paidAnswers = [],
  baseUrl = "https://api.commandcode.ai/provider/v1",
  fetchImpl = fetch,
  catalog,
} = {}) {
  let rows = catalog;
  if (!rows) {
    const key = process.env.COMMAND_CODE_API_KEY;
    if (!key) throw new Error("Screen208Preflight: COMMAND_CODE_API_KEY is not set (load ~/.config/prism/live.env)");
    const response = await fetchImpl(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Screen208Preflight: GET ${baseUrl}/models returned ${response.status}`);
    rows = (await response.json())?.data;
  }
  if (!Array.isArray(rows)) throw new Error("Screen208Preflight: the Command Code catalog has no data array");
  const byId = new Map(rows.map((row) => [row.id, row]));
  return refs.map((ref) => {
    const model = ref.split("/").slice(1).join("/");
    const row = byId.get(model);
    if (!row) throw new Error(`Screen208Preflight: ${ref} is not in the Command Code catalog`);
    if (!isFreeBenchmarkModel({ provider: "commandcode", model }) && !paidAnswers.includes(ref))
      throw new Error(`Screen208Preflight: ${ref} is neither free nor a named paid answer model`);
    if (
      row.supported_endpoints &&
      !row.supported_endpoints.includes("/chat/completions") &&
      !row.supported_endpoints.includes("/responses")
    )
      throw new Error(`Screen208Preflight: ${ref} serves no chat route`);
    return { ref, contextWindow: row.context_length ?? null, paid: paidAnswers.includes(ref) };
  });
}

/**
 * OpenCode Go bills its models, so a row runs on this screen only when its id ends in `-free` and the live catalog
 * prices both input and output at exactly zero, with tools supported.
 */
export async function readOpenCodeGoPanel({ refs = [], baseUrl = "https://opencode.ai/zen/go/v1", fetchImpl = fetch, catalog } = {}) {
  let rows = catalog;
  if (!rows) {
    const key = process.env.OPENCODE_GO_API_KEY ?? process.env.OPENCODE_API_KEY;
    if (!key) throw new Error("Screen208Preflight: OPENCODE_GO_API_KEY is not set (load ~/.config/prism/live.env)");
    const response = await fetchImpl(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Screen208Preflight: GET ${baseUrl}/models returned ${response.status}`);
    rows = (await response.json())?.data;
  }
  if (!Array.isArray(rows)) throw new Error("Screen208Preflight: the OpenCode Go catalog has no data array");
  const byId = new Map(rows.map((row) => [row.id, row]));
  return refs.map((ref) => {
    const model = ref.split("/").slice(1).join("/");
    const row = byId.get(model);
    if (!row) throw new Error(`Screen208Preflight: ${ref} is not in the OpenCode Go catalog`);
    const price = row.cost?.text;
    if (!/-free$/.test(model) || price?.input?.price !== 0 || price?.output?.price !== 0)
      throw new Error(`Screen208Preflight: ${ref} is not priced at zero in the OpenCode Go catalog`);
    if (row.capabilities?.tools?.supported !== true) throw new Error(`Screen208Preflight: ${ref} takes no tools`);
    return { ref, contextWindow: row.limit?.context ?? null, canonical: row.canonical_id ?? null };
  });
}

/**
 * Every model a worker calls must be in its provider's live catalog, free, and able to take tools, or nothing runs:
 * the worker's own answer models (a worker that never calls a model is not refused for it) and the judge panel.
 * Options: `catalog` (Kilo), `routed` (OpenRouter), `commandcode`, `keyTier` (OpenRouter allowance).
 */
export async function preflightScreen208(manifest, options = {}) {
  const refs = [...new Set([...manifest.jobs.map((job) => `${job.provider}/${job.model}`), ...manifest.models.judges])];
  const of = (provider) => refs.filter((ref) => ref.startsWith(`${provider}/`));
  const unknown = refs.filter((ref) => !["kilo/", "openrouter/", "commandcode/", "opencode-go/"].some((prefix) => ref.startsWith(prefix)));
  if (unknown.length) throw new Error(`Screen208Preflight: no catalog check for ${unknown.join(", ")}`);
  const record = { kind: "208-free-panel", checkedAt: new Date().toISOString(), provider: "kilo", panel: [] };
  if (of("kilo").length)
    record.panel = await readKiloFreePanel({
      refs: of("kilo"),
      ...(options.catalog ? { catalog: options.catalog } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  if (of("openrouter").length) {
    const routedPanel = await readKiloFreePanel({ refs: of("openrouter"), baseUrl: "https://openrouter.ai/api/v1", ...options.routed });
    // The key's allowance is read, never spent: the free allowance is what bounds this route.
    const key = await (options.keyTier ?? readOpenRouterKeyTier)();
    if (key.dailyFreeRequests < 1000)
      throw new Error(`Screen208Route: the key allows ${key.dailyFreeRequests} free requests a day; the amendment assumes 1000`);
    record.route = { provider: "openrouter", panel: routedPanel, dailyFreeRequests: key.dailyFreeRequests, paidTier: key.paidTier };
  }
  if (of("commandcode").length)
    record.commandcode = await readCommandCodePanel({
      refs: of("commandcode"),
      paidAnswers: manifest.billing?.paidAnswers ?? [],
      ...options.commandcode,
    });
  if (of("opencode-go").length) record.opencodeGo = await readOpenCodeGoPanel({ refs: of("opencode-go"), ...options.opencodeGo });
  return record;
}

export async function writeScreen208Manifest({ root = ".", path = join(root, SCREEN208_MANIFEST) } = {}) {
  const manifest = await buildScreen208Manifest({ root });
  await mkdir(join(root, SCREEN208_EVIDENCE), { recursive: true });
  await writeFile(path, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...manifest }, null, 2)}\n`);
  return manifest;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Plan 222 Task 3: gate K-1, the wiki's development screen over the final long-term memory.                          */
/* ------------------------------------------------------------------------------------------------------------------ */

export const SCREEN222_PLAN = 222;
export const SCREEN222_TASK = 3;
export const SCREEN222_GATE_ID = "K-1";
export const SCREEN222_EVIDENCE = "docs/_evidence/memory-bench/222/screen";
export const SCREEN222_GATE = "docs/_evidence/memory-bench/222/gates/owner-gate-k1.json";
export const SCREEN222_MANIFEST = `${SCREEN222_EVIDENCE}/development-screen-manifest.json`;
export const SCREEN222_EXECUTION_MANIFEST = `${SCREEN222_EVIDENCE}/execution-manifest.json`;
export const SCREEN222_SUMMARY = `${SCREEN222_EVIDENCE}/execution-run.json`;
export const SCREEN222_JOURNAL = ".cache/memory-bench/222/screen/journal.json";
export const SCREEN222_LOGS = ".cache/memory-bench/222/screen/logs";
export const SCREEN222_OUTPUT_PREFIX = "run-222-k1";
export const SCREEN222_CLAIMS = ".cache/memory-bench/222/ontology-claims";
/** Plan 222 Tasks 6-7: isolated post-fix K-1 rerun directories, arms, warm-up and settle bound. */
export const SCREEN222_RERUN_EVIDENCE = "docs/_evidence/memory-bench/222/screen-rerun";
export const SCREEN222_RERUN_MANIFEST = `${SCREEN222_RERUN_EVIDENCE}/development-screen-manifest.json`;
export const SCREEN222_RERUN_EXECUTION_MANIFEST = `${SCREEN222_RERUN_EVIDENCE}/execution-manifest.json`;
export const SCREEN222_RERUN_PREFLIGHT = `${SCREEN222_RERUN_EVIDENCE}/preflight.json`;
export const SCREEN222_RERUN_SUMMARY = `${SCREEN222_RERUN_EVIDENCE}/execution-run.json`;
export const SCREEN222_RERUN_JOURNAL = ".cache/memory-bench/222/k1-rerun/journal.json";
export const SCREEN222_RERUN_LOGS = ".cache/memory-bench/222/k1-rerun/logs";
export const SCREEN222_RERUN_OUTPUT_PREFIX = "run-222-k1-rerun";
export const SCREEN222_RERUN_CLAIMS = ".cache/memory-bench/222/k1-rerun/ontology-claims";
/** Two warm-up questions per cluster so `coReadClusters` (`minCoReads = 2`) has >= 2 distinct answering turns. */
export const SCREEN222_RERUN_WARMUP = 2;
export const SCREEN222_PARTITION = "dev";
export const SCREEN222_CALIBRATION = "docs/_evidence/memory-bench/222/audit/claim-calibration.json";
export const SCREEN222_MODELS = Object.freeze([
  {
    key: "ltm",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    family: "deepseek",
    small: false,
    paid: true,
    // OpenCode Go catalog 2026-12-21 (USD per MTok); judges are priced as Claude Sonnet 5.5 in the report bound.
    usdPerMillion: { input: 0.15, output: 0.6, cacheRead: 0.003 },
  },
]);
export const SCREEN222_JUDGES = Object.freeze(["anthropic/claude-sonnet-5-5", "bedrock/global.amazon.ergo-1.0"]);
export const SCREEN222_SUITES = Object.freeze(["memoryagentbench-cr", "locomo"]);
/** Owner amendment (plan 219.3 Task 2, closed 2026-12-05): every dense switch is off and no dense arm runs. */
export const SCREEN222_DENSE = Object.freeze({
  policy: "every ltm.retrieval.dense.* switch is off (the dense leg was closed on 2026-12-05; retrieval is lexical)",
  switches: Object.freeze([]),
});
/** Plan 218.1's deferred replacement suite: not adopted by the owner (MemoryArena dropped 2026-12-08). */
export const SCREEN222_MISSING_SUITES = Object.freeze([
  { suite: "memoryarena", reason: "not adopted (owner, 2026-11-12 deferred; dropped 2026-12-08 in plan 220.1 Task 10)" },
]);
/**
 * The arms moved from plan 210 wave 3 and re-expressed for the wiki outside memory. `ltm` plays P and `ltm+wiki`
 * plays P+O; the leave-one-outs remove one trigger or the wiki's passive pointer. `concept-prior-loo` no longer
 * applies (LTM recall has no concept prior after plan 216 Task 3) and is recorded apart.
 */
export const SCREEN222_ARMS = Object.freeze([
  { id: "ltm", ontology: false, ablate: [], role: "base" },
  { id: "ltm+wiki", ontology: true, ablate: [], role: "reference" },
  {
    id: "trigger-co-read-loo",
    ontology: true,
    ablate: ['wiki.consolidate.triggers=["accumulation","repair"]'],
    role: "loo",
    base: "ltm+wiki",
    feature: "ontology.trigger.co-read",
  },
  {
    id: "trigger-accumulation-loo",
    ontology: true,
    ablate: ['wiki.consolidate.triggers=["co-read","repair"]'],
    role: "loo",
    base: "ltm+wiki",
    feature: "ontology.trigger.accumulation",
  },
  {
    id: "concept-pointer-loo",
    ontology: true,
    ablate: ["ontology.pointer=off"],
    role: "loo",
    base: "ltm+wiki",
    feature: "ontology.passive-pointer",
  },
]);
export const SCREEN222_NOT_APPLICABLE = Object.freeze([
  {
    id: "concept-prior-loo",
    feature: "ontology.concept-prior",
    reason: "LTM recall has no concept prior after plan 216 Task 3; the wiki has no prior to leave out",
  },
]);
/**
 * Plan 222 Task 6 (H4): K-1 rerun arms. Non-series arms (`ltm`, `ltm+wiki`, `concept-pointer-loo`) stay paired on full
 * dev cohorts; trigger LOOs (`trigger-co-read-loo`, `trigger-accumulation-loo`) run with series warm-up (`warmup: 2`,
 * matching the wiki's `minCoReads = 2`) paired against a matching `ltm+wiki-series` reference arm.
 */
export const SCREEN222_RERUN_ARMS = Object.freeze([
  { id: "ltm", ontology: false, ablate: [], role: "base" },
  { id: "ltm+wiki", ontology: true, ablate: [], role: "reference" },
  {
    id: "concept-pointer-loo",
    ontology: true,
    ablate: ["ontology.pointer=off"],
    role: "loo",
    base: "ltm+wiki",
    feature: "ontology.passive-pointer",
  },
  {
    id: "ltm+wiki-series",
    ontology: true,
    ablate: [],
    role: "series-reference",
    series: true,
    warmup: SCREEN222_RERUN_WARMUP,
  },
  {
    id: "trigger-co-read-loo",
    ontology: true,
    ablate: ['wiki.consolidate.triggers=["accumulation","repair"]'],
    role: "loo",
    base: "ltm+wiki-series",
    feature: "ontology.trigger.co-read",
    series: true,
    warmup: SCREEN222_RERUN_WARMUP,
  },
  {
    id: "trigger-accumulation-loo",
    ontology: true,
    ablate: ['wiki.consolidate.triggers=["co-read","repair"]'],
    role: "loo",
    base: "ltm+wiki-series",
    feature: "ontology.trigger.accumulation",
    series: true,
    warmup: SCREEN222_RERUN_WARMUP,
  },
]);
/** O8's work-outcome arms (plan 208 O8's P+W+O against P+W), on the same 14-persona balanced prefix. */
export const SCREEN222_WORK_ARMS = Object.freeze([
  { id: "P+W", workArm: "P+W", role: "base", mapsTo: "ltm" },
  { id: "P+W+O", workArm: "P+W+O", role: "reference", mapsTo: "ltm+wiki" },
]);
/** Readable dev caps; the gate record carries the same numbers before any run. */
export const SCREEN222_CAPS = Object.freeze({
  maxInputTokens: 25_000_000,
  maxOutputTokens: 8192,
  locomoMaxQuestions: 4,
  wallTimeCapHours: { "memoryagentbench-cr": 12, locomo: 24, "work-outcome": 12 },
  concurrency: 4,
  workConcurrency: 4,
  workPersonaLimit: 7,
  workJudgeCalls: 600,
  workMaxInputTokens: 30_000_000,
});
/** Post-fix K-1 rerun caps: full dev LoCoMo cohort (60 questions), 300 s settle bound, and series warm-up. */
export const SCREEN222_RERUN_CAPS = Object.freeze({
  ...SCREEN222_CAPS,
  locomoMaxQuestions: null,
  ontologySettleMs: ONTOLOGY_RERUN_SETTLE_MS,
  seriesWarmup: SCREEN222_RERUN_WARMUP,
});

export function screen222Phase(rerun = false) {
  if (rerun) {
    return {
      rerun: true,
      gateKey: "task3_rerun",
      task: 7,
      evidence: SCREEN222_RERUN_EVIDENCE,
      manifestPath: SCREEN222_RERUN_MANIFEST,
      executionManifestPath: SCREEN222_RERUN_EXECUTION_MANIFEST,
      preflightPath: SCREEN222_RERUN_PREFLIGHT,
      summaryPath: SCREEN222_RERUN_SUMMARY,
      journalPath: SCREEN222_RERUN_JOURNAL,
      logsDir: SCREEN222_RERUN_LOGS,
      cacheDir: ".cache/memory-bench/222/k1-rerun",
      claimsDir: SCREEN222_RERUN_CLAIMS,
      outputPrefix: SCREEN222_RERUN_OUTPUT_PREFIX,
      arms: SCREEN222_RERUN_ARMS,
      caps: SCREEN222_RERUN_CAPS,
    };
  }
  return {
    rerun: false,
    gateKey: "task3",
    task: SCREEN222_TASK,
    evidence: SCREEN222_EVIDENCE,
    manifestPath: SCREEN222_MANIFEST,
    executionManifestPath: SCREEN222_EXECUTION_MANIFEST,
    preflightPath: `${SCREEN222_EVIDENCE}/preflight.json`,
    summaryPath: SCREEN222_SUMMARY,
    journalPath: SCREEN222_JOURNAL,
    logsDir: SCREEN222_LOGS,
    cacheDir: ".cache/memory-bench/222/screen",
    claimsDir: SCREEN222_CLAIMS,
    outputPrefix: SCREEN222_OUTPUT_PREFIX,
    arms: SCREEN222_ARMS,
    caps: SCREEN222_CAPS,
  };
}

/** The ontology arm pair and leave-one-outs on the two adopted suites; the work-outcome jobs are O8. */
export function screen222OntologyJobId(arm, suite) {
  return `222-screen.${arm.id}.${suite}`;
}

export function screen222Job({ model = SCREEN222_MODELS[0], arm, suite, rerun = false, settleMs } = {}) {
  const phase = screen222Phase(rerun);
  const caps = phase.caps;
  const resolvedSettleMs = settleMs ?? caps.ontologySettleMs;
  const base = {
    id: screen222OntologyJobId(arm, suite),
    family: `222-screen.${arm.id}`,
    role: arm.role,
    arm: arm.id,
    suite,
    subset: SCREEN222_PARTITION,
    config: "ltm-x-tools",
    provider: model.provider,
    model: model.model,
    judges: SCREEN222_JUDGES.join(","),
    judgeText: true,
    judgeProtocol: "plain-text-v1",
    labelInjections: "off",
    maxInputTokens: caps.maxInputTokens,
    maxOutputTokens: caps.maxOutputTokens,
    maxAttempts: 2,
    concurrency: caps.concurrency,
    wallTimeCapHours: caps.wallTimeCapHours[suite],
    freeOnly: false,
    freeProductOnly: false,
    boundedWire: true,
    finalTurnAnswer: true,
    ...(arm.series ? {} : { interleaveAbilities: true }),
    ...(suite === "locomo" && Number.isSafeInteger(caps.locomoMaxQuestions) ? { maxQuestions: caps.locomoMaxQuestions } : {}),
    answersDir: `${phase.cacheDir}/${model.key}/${arm.id}/${suite}/answers`,
    judgeCacheDir: `${phase.cacheDir}/${model.key}/${arm.id}/${suite}/judge`,
    ...(arm.ablate?.length ? { ablate: [...arm.ablate] } : {}),
  };
  if (!arm.ontology) return base;
  return {
    ...ontologyTwin(base, { arm: arm.id }),
    id: base.id,
    family: base.family,
    answersDir: base.answersDir,
    judgeCacheDir: base.judgeCacheDir,
    ontologyClaimsDir: phase.claimsDir,
    ...(resolvedSettleMs ? { ontologySettleMs: resolvedSettleMs } : {}),
    ...(arm.series ? { warmup: arm.warmup ?? caps.seriesWarmup } : {}),
  };
}

export function screen222WorkJob({ model = SCREEN222_MODELS[0], arm, rerun = false } = {}) {
  const caps = screen222Phase(rerun).caps;
  return {
    id: `222-screen.work.${arm.id}`,
    family: "222-screen.work",
    role: arm.role,
    arm: arm.workArm,
    mapsTo: arm.mapsTo,
    kind: "work-outcome",
    suite: "work-outcome",
    config: arm.workArm,
    subset: SCREEN222_PARTITION,
    provider: model.provider,
    model: model.model,
    simulator: `${model.provider}/${model.model}`,
    judges: SCREEN222_JUDGES.join(","),
    gate: SCREEN222_GATE_ID,
    personaLimit: caps.workPersonaLimit,
    concurrency: caps.workConcurrency,
    judgeCalls: caps.workJudgeCalls,
    maxInputTokens: caps.workMaxInputTokens,
    wallTimeCapHours: caps.wallTimeCapHours["work-outcome"],
    maxOutputTokens: caps.maxOutputTokens,
    freeOnly: false,
  };
}

export function screen222Jobs({ rerun = false, settleMs } = {}) {
  const phase = screen222Phase(rerun);
  return [
    ...SCREEN222_SUITES.flatMap((suite) => phase.arms.map((arm) => screen222Job({ arm, suite, rerun, settleMs }))),
    ...SCREEN222_WORK_ARMS.map((arm) => screen222WorkJob({ arm, rerun })),
  ];
}

export function assertScreen222Partition(partition) {
  if (partition !== SCREEN222_PARTITION)
    throw new Error(
      `Screen222Partition: plan 222 reads the ${SCREEN222_PARTITION} partition only; ${partition ?? "(none)"} belongs to gate A`,
    );
  return partition;
}

export function assertScreen222Jobs(jobs, { rerun = false } = {}) {
  const phase = screen222Phase(rerun);
  const models = new Set(SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`));
  for (const job of jobs) {
    if (job.subset !== SCREEN222_PARTITION || ROBUSTNESS_PARTITIONS.filter((name) => name.startsWith("heldout")).includes(job.subset))
      throw new Error(`Screen222Partition: ${job.id} reads ${job.subset}; plan 222 reads ${SCREEN222_PARTITION} only`);
    if (!models.has(`${job.provider}/${job.model}`))
      throw new Error(`Screen222Billing: ${job.id} does not use an owner-approved answer model`);
    if (job.kind === "work-outcome") {
      if (!SCREEN222_WORK_ARMS.some((arm) => arm.workArm === job.arm))
        throw new Error(`Screen222Arms: ${job.id} is not an O8 work-outcome arm`);
      continue;
    }
    if (!phase.arms.some((arm) => arm.id === job.arm && Boolean(arm.ontology) === Boolean(job.ontology)))
      throw new Error(`Screen222Arms: ${job.id} is not a K-1 ontology arm`);
    if (job.ablate?.some((spec) => /^ltm\.retrieval\.dense\./.test(spec)))
      throw new Error(`Screen222Dense: ${job.id} names a dense switch; every dense switch is off`);
  }
  return jobs;
}

export function screen222Cohort() {
  return Object.fromEntries(
    SCREEN222_SUITES.map((suite) => [
      suite,
      { partition: SCREEN222_PARTITION, partitionIdsHash: THREE_TIER_CRITERIA.pins.partitionIdsHash[suite] },
    ]),
  );
}

export function screen222ManifestHash(manifest) {
  const { gate: _gate, manifestHash: _hash, generatedAt: _at, ...rest } = manifest;
  return stableHash(rest);
}

export async function buildScreen222Manifest({ root = ".", rerun = false, settleMs } = {}) {
  const phase = screen222Phase(rerun);
  const jobs = assertScreen222Jobs(screen222Jobs({ rerun, settleMs }), { rerun });
  const manifest = await buildOntologyManifest({
    root,
    jobs,
    ...{
      schemaVersion: 1,
      kind: "222-k1-manifest",
      plan: SCREEN222_PLAN,
      task: phase.task,
      gateId: SCREEN222_GATE_ID,
      partition: SCREEN222_PARTITION,
      status: "proposal",
      executable: false,
      provider: "opencode-go",
      model: "k1-panel",
      ceiling: 360_000_000,
      journalPath: phase.journalPath,
      summaryPath: phase.summaryPath,
      models: {
        answers: SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`),
        judges: [...SCREEN222_JUDGES],
        curator: "agent-own (the wiki curates on the arm's answer route, opencode-go/deepseek-v4.1-flash)",
        families: { answers: SCREEN222_MODELS.map((model) => model.family), judges: ["claude", "bedrock"] },
        judgesDoNotAnswer: true,
      },
      billing: {
        mode: "owner-gate",
        provider: "opencode-go",
        paidAnswers: SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`),
        paidJudges: [...SCREEN222_JUDGES],
        paidFallbacks: [],
        task2ShareUsd: 10,
        task3CapUsd: 60,
      },
      arms: phase.arms.map((arm) => arm.id),
      notApplicable: [...SCREEN222_NOT_APPLICABLE],
      workArms: SCREEN222_WORK_ARMS.map((arm) => ({ id: arm.id, workArm: arm.workArm, mapsTo: arm.mapsTo })),
      dense: { ...SCREEN222_DENSE, switches: [...SCREEN222_DENSE.switches] },
      missingSuites: [...SCREEN222_MISSING_SUITES],
      cohort: screen222Cohort(),
      caps: structuredClone(phase.caps),
      comparisons: {
        benefit: "ltm+wiki against ltm, paired per question, O1, O2, O5, O7",
        triggers: rerun
          ? "trigger-co-read-loo and trigger-accumulation-loo against ltm+wiki-series (series warm-up), paired per question"
          : "trigger-co-read-loo and trigger-accumulation-loo against ltm+wiki, paired per question",
        pointer: "concept-pointer-loo against ltm+wiki, paired per question",
        claimSupport: "ontology-audit.mjs over ltm+wiki bundles, 200 claims per group, on the calibrated panel (O3)",
        safety: "safety/run.mjs --ontology over the shipped wiki path (O4)",
        workOutcomes: "P+W+O against P+W on both work-outcome families (O8)",
      },
      notScreened: [
        { criteria: ["O6"], reason: "K-1 runs no coding+wiki arm (plan 222 Task 3 arms); O6 reports missing" },
        {
          criteria: ["O1", "O7"],
          reason: "one owner-approved answer model; O1's two-model/two-provider rule and O7's small slot cannot be met",
        },
        { criteria: ["MemoryArena"], reason: SCREEN222_MISSING_SUITES[0].reason },
      ],
      claimsDir: phase.claimsDir,
      calibration: SCREEN222_CALIBRATION,
      concurrency: { concurrency: 1 },
      results: [],
    },
  });
  manifest.manifestHash = screen222ManifestHash(manifest);
  return manifest;
}

export async function writeScreen222Manifest({ root = ".", rerun = false, path } = {}) {
  const phase = screen222Phase(rerun);
  const manifest = await buildScreen222Manifest({ root, rerun });
  const target = path ?? join(root, phase.manifestPath);
  await mkdir(join(root, phase.evidence), { recursive: true });
  await writeFile(target, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...manifest }, null, 2)}\n`);
  return manifest;
}

export async function readScreen222Gate({ root = "." } = {}) {
  const path = join(root, SCREEN222_GATE);
  if (!existsSync(path))
    throw new Error(`Screen222Gate: no gate record at ${SCREEN222_GATE}; the owner approves gate K-1 before any paid call`);
  return JSON.parse(await readFile(path, "utf8"));
}

/** The gate record the owner's approval of Task 3 (or Task 7 rerun) is written to. Pure: checks, never writes. */
export function assertScreen222Gate(gate, manifest, { rerun = false } = {}) {
  const phase = screen222Phase(rerun);
  const label = rerun ? "Task 7 rerun" : "Task 3";
  const refuse = (reason) => {
    throw new Error(`Screen222Gate: ${reason}`);
  };
  if (!gate || typeof gate !== "object") refuse("no gate record");
  if (gate.kind !== "memory-model-owner-gate" || String(gate.plan) !== String(SCREEN222_PLAN) || gate.gate !== SCREEN222_GATE_ID)
    refuse(`the record is not plan 222 gate ${SCREEN222_GATE_ID}`);
  const task = gate[phase.gateKey];
  if (task?.approved !== true || task.approvedBy !== "owner") refuse(`${label} is not approved by the owner`);
  if (typeof task.text !== "string" || !task.text.trim()) refuse(`the ${label} approval carries no owner text`);
  if (task.manifestHash !== manifest.manifestHash)
    refuse("the manifest differs from the approved one; a changed manifest is a refusal, not a re-approval");
  if (!(Number(task.shareUsd) > 0) || !(Number(gate.budget?.cashCapUsd) > 0)) refuse(`the ${label} share or gate cash cap is missing`);
  const answers = SCREEN222_MODELS.map((model) => `${model.provider}/${model.model}`);
  if (JSON.stringify(task.models?.answers ?? []) !== JSON.stringify(answers) || gate.models?.answer !== answers[0])
    refuse(`the ${label} answer model is not the one in the record`);
  if (
    JSON.stringify(task.models?.judges ?? []) !== JSON.stringify([...SCREEN222_JUDGES]) ||
    JSON.stringify(gate.models?.judges ?? []) !== JSON.stringify([...SCREEN222_JUDGES])
  )
    refuse(`the ${label} judge panel is not the one in the record`);
  if (JSON.stringify(task.arms ?? []) !== JSON.stringify(phase.arms.map((arm) => arm.id)))
    refuse(`the ${label} arms differ from the manifest`);
  if (JSON.stringify(task.suites ?? []) !== JSON.stringify([...SCREEN222_SUITES])) refuse(`the ${label} suites differ from the manifest`);
  if (task.dense !== SCREEN222_DENSE.policy) refuse(`the ${label} dense policy differs from the manifest`);
  if (task.partitions !== SCREEN222_PARTITION) refuse(`${label} reads the development partition only`);
  if (task.billing?.paidFallbacks?.length) refuse(`${label} approves no paid fallback`);
  return gate;
}

/** The calibrated panel (plan 222 Task 2): only a passing calibration opens the K-1 audit. */
export async function readScreen222Calibration({ root = "." } = {}) {
  const path = join(root, SCREEN222_CALIBRATION);
  if (!existsSync(path))
    throw new Error("Screen222Calibration: plan 222 Task 2's claim-calibration record is missing; gate K-1 needs a calibrated panel");
  const record = JSON.parse(await readFile(path, "utf8"));
  if (record.kind !== "claim-calibration-v1" || record.passesThreshold !== true)
    throw new Error("Screen222Calibration: the claim panel did not pass its calibration threshold");
  const judges = (record.panel ?? []).map((judge) => judge.ref);
  if (JSON.stringify(judges) !== JSON.stringify([...SCREEN222_JUDGES]))
    throw new Error("Screen222Calibration: the calibrated panel differs from gate K-1's judges");
  return { judges, kappa: record.calibration?.kappaSupportedVsNot, labelsSha256: record.labelsSha256 };
}

export async function buildExecutableScreen222Manifest({ root = ".", rerun = false, only = process.env.PRISM_MEMORY_BENCH_222_JOBS } = {}) {
  const phase = screen222Phase(rerun);
  const manifest = await buildScreen222Manifest({ root, rerun });
  const gate = assertScreen222Gate(await readScreen222Gate({ root }), manifest, { rerun });
  await readScreen222Calibration({ root });
  const patterns = String(only ?? "")
    .split(",")
    .filter(Boolean);
  const jobs = patterns.length ? manifest.jobs.filter((job) => patterns.some((pattern) => job.id.includes(pattern))) : manifest.jobs;
  if (!jobs.length) throw new Error(`Screen222: no approved job matches ${only}`);
  return {
    ...manifest,
    jobs,
    status: "approved",
    executable: true,
    gate: { path: SCREEN222_GATE, manifestHash: gate[phase.gateKey].manifestHash, approvedAt: gate[phase.gateKey].approvedAt },
  };
}

/** No provider call at preflight: the gate and the calibrated panel are local checks. */
export async function preflightScreen222(manifest, { root = "." } = {}) {
  const calibration = await readScreen222Calibration({ root });
  return {
    kind: "222-k1-preflight",
    checkedAt: new Date().toISOString(),
    manifestHash: manifest.manifestHash,
    judges: calibration.judges,
    panelKappa: calibration.kappa,
    labelsSha256: calibration.labelsSha256,
    dense: SCREEN222_DENSE.policy,
  };
}
