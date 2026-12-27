/**
 * Plan 223 Task 1, amendment 1 (`docs/_evidence/memory-bench/223/final/amendment-1.md`): the legs of gate A-dev, one answer,
 * worker and simulator model each. No leg is ever mixed with another: a leg has its own job ids, stores, answers,
 * checkpoints, wire folders, journals and manifests, and a report pairs arms inside one leg only. All legs share one cash
 * ledger and one cap. A leaf module: `run.mjs` reads the route settings from it inside every job.
 *
 * Settings are part of what a leg measures. Change one after a leg has spent money, and its saved personas, episodes and
 * answers belong to other settings: move them away first, or add a leg under a new name.
 */
const JUDGES = Object.freeze(["openai-codex/gpt-6.1-terra", "bedrock/global.amazon.ergo-1.0"]);

/**
 * The route settings. `contextWindow` is the model card's. `declaredOutput` is the output limit the model row carries: the
 * product compacts at window - declared output - reserve. `maxOutputTokens` is what a job asks for; `wireMaxOutput` is the
 * most the model takes. Bedrock reports no cached tokens on these three routes, and their price rows list no cache price.
 */
export const ADEV_LEGS = Object.freeze({
  /** Stopped 2026-12-26: Anthropic credit ran out at $7.31. Kept for its records; nothing starts on it again. */
  haiku: Object.freeze({ ref: "anthropic/claude-haiku-5-5", stopped: true }),
  "glm-flash": Object.freeze({
    ref: "bedrock/zai.glm-4.7-flash",
    settings: Object.freeze({
      temperature: 0,
      contextWindow: 203_000,
      // The card allows 128K. Declaring that would compact at 74K tokens, and AMA-Bench prompts reach 136K.
      declaredOutput: 32_000,
      maxOutputTokens: 16_384,
      wireMaxOutput: 32_000,
      /** The model card names no reasoning control, so none is sent: the model decides, the same for every arm. */
      effort: "not-sent",
      parallelToolCalls: "not-sent",
      patientRetries: true,
    }),
  }),
  nemotron: Object.freeze({
    ref: "bedrock/nvidia.nemotron-super-3-120b",
    settings: Object.freeze({
      temperature: 0,
      contextWindow: 256_000,
      declaredOutput: 32_000,
      // AWS books the whole output limit against the per-minute quota when a call starts (plan 223 Task 0.6).
      maxOutputTokens: 4_096,
      wireMaxOutput: 32_000,
      /** As plan 223 Task 0.6 ran it: what the caller asks for, and high for the simulated user (`simulatorModel`). */
      effort: "as-asked",
      parallelToolCalls: "not-sent",
      patientRetries: true,
    }),
  }),
  "gpt-oss": Object.freeze({
    ref: "bedrock/openai.gpt-oss-120b-1:0",
    settings: Object.freeze({
      temperature: 0,
      contextWindow: 128_000,
      declaredOutput: 16_000,
      maxOutputTokens: 16_000,
      wireMaxOutput: 16_000,
      /** It always reasons. Low unless a caller asks for more. */
      effort: "low-by-default",
      parallelToolCalls: "not-sent",
      patientRetries: true,
    }),
  }),
});
/** The order the owner gave (2026-12-26). A later leg starts only after every earlier one failed the go rule. */
export const ADEV_LEG_ORDER = Object.freeze(Object.keys(ADEV_LEGS).filter((leg) => !ADEV_LEGS[leg].stopped));
export const ADEV_FIRST_LEG = ADEV_LEG_ORDER[0];

export function assertLeg(leg, { live = false } = {}) {
  if (!Object.hasOwn(ADEV_LEGS, leg ?? ""))
    throw new Error(`AdevLeg: --leg names one of ${ADEV_LEG_ORDER.join(", ")}, not ${leg ?? "(none)"}`);
  if (live && ADEV_LEGS[leg].stopped) throw new Error(`AdevLeg: leg ${leg} is stopped; run one of ${ADEV_LEG_ORDER.join(", ")}`);
  return leg;
}
/** One model answers, works and simulates in every arm of a leg; the judges never answer. */
export const legModels = (leg) => {
  const { ref } = ADEV_LEGS[assertLeg(leg)];
  return Object.freeze({ answer: ref, worker: ref, simulator: ref, judges: JUDGES });
};
/** Every job id of a leg's phase starts with this. The Haiku leg keeps the ids it ran under. */
export const legJobPrefix = (leg, phase) =>
  assertLeg(leg) === "haiku" ? `223-adev${phase === "smoke" ? "s" : ""}.` : `223-adev-${leg}${phase === "smoke" ? "-smoke" : ""}.`;
/** Every report file of a leg's phase starts with this. No prefix of one leg is a prefix of another's. */
export const legOutputPrefix = (leg, phase) => `${phase === "smoke" ? "smoke" : "run"}-223-${assertLeg(leg) === "haiku" ? "adev" : leg}`;

// --- the route settings, on the wire ----------------------------------------------------------------------------------

/** These Bedrock models take a temperature; Ergo, which shares their route, takes only its default. */
export const takesTemperature = (model) => /nemotron|glm|gpt-oss/.test(model ?? "");

/** GLM 4.7 Flash is not in the package's catalog. The bench defines it; the numbers are the model card's and the leg's. */
export const glmModel = (define) => {
  const { contextWindow, declaredOutput } = ADEV_LEGS["glm-flash"].settings;
  return define({
    model: "zai.glm-4.7-flash",
    displayName: "GLM 4.7 Flash",
    limits: { contextWindow, maxOutputTokens: declaredOutput },
    capabilities: { reasoning: false, structuredOutput: false },
    compat: { thinkingFamily: "noop" },
  });
};

const settingsOf = (model) => Object.values(ADEV_LEGS).find(({ ref }) => ref === `bedrock/${model}`)?.settings;
const EFFORTS = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };

/** One request as a leg sends it. The callers differ (agent, workers, Sleep, simulator); the model's limits do not. */
export function legBody(body) {
  const settings = settingsOf(body?.model);
  if (!settings) return body;
  const { max_tokens, max_completion_tokens, ...rest } = body;
  const out = { ...rest, max_tokens: Math.min(max_completion_tokens ?? max_tokens ?? settings.maxOutputTokens, settings.wireMaxOutput) };
  if (settings.effort === "as-asked") return out;
  const asked = body.reasoning_effort ?? body.reasoning?.effort;
  for (const key of ["reasoning", "reasoning_effort", "thinking"]) delete out[key];
  if (settings.effort === "low-by-default") out.reasoning_effort = EFFORTS[asked] ?? "low";
  return out;
}
/** In front of the transport of an A-dev job (`PRISM_ADEV_LEG`), and of nothing else: other gates keep their recorded wire. */
export function legRouteFetch(fetch, leg = process.env.PRISM_ADEV_LEG) {
  if (!leg) return fetch;
  assertLeg(leg);
  return (input, init) => {
    if (typeof init?.body !== "string") return fetch(input, init);
    const body = JSON.parse(init.body);
    const sent = legBody(body);
    return sent === body ? fetch(input, init) : fetch(input, { ...init, body: JSON.stringify(sent) });
  };
}

// --- volumes and estimates --------------------------------------------------------------------------------------------

/**
 * What a job reads and writes, in million tokens, and its judges in USD. Work-outcome, LoCoMo's and AMA-Bench's `P`, the
 * lifecycle: measured on Haiku 5.5 (gate A-dev's smokes and the stopped gate, plan 223 Task 0.5). LoCoMo's `full-r` and AMA's
 * `agent`: scaled from the smoke. Long sessions: the same three sessions in plan 218.5's pilot, a sixth of both arms each.
 */
const VOLUME = Object.freeze({
  gate: Object.freeze({
    "work-outcome.P": [13.2, 1.14, 0],
    "work-outcome.agent": [33.6, 3.83, 0],
    "work-outcome.agent-sleep": [34.2, 4.15, 2],
    "locomo.P": [0.59, 0.024, 0.05],
    "locomo.full-r": [6.2, 1, 0.05],
    "ama-bench.P": [12.9, 0.14, 0.54],
    "ama-bench.agent": [16, 0.42, 0.54],
    "lifecycle.full-r": [11.1, 1.27, 0],
    "long.memory-off-llm": [22, 0.56, 0],
    "long.STM-only": [21.4, 0.49, 0],
  }),
  // Four of 70 personas, no claim audit; one conversation; one large episode; one seed; the first tasks of one session.
  smoke: Object.freeze({
    "work-outcome.P": [0.75, 0.065, 0],
    "work-outcome.agent": [1.92, 0.219, 0],
    "work-outcome.agent-sleep": [1.95, 0.237, 0],
    "locomo.P": [0.02, 0.001, 0.003],
    "locomo.full-r": [0.8, 0.13, 0.003],
    "ama-bench.P": [1.43, 0.015, 0.045],
    "ama-bench.agent": [1.8, 0.045, 0.045],
    "lifecycle.full-r": [1.6, 0.18, 0],
    "long.memory-off-llm": [0.35, 0.012, 0],
    "long.STM-only": [0.5, 0.02, 0],
  }),
});
export const jobVolume = (phase, key) => VOLUME[phase][key];
/** Expected USD of a job at `price` (USD per million tokens). None of these routes serves a cache. */
export function volumeUsd(phase, key, price) {
  const [input, output, judges] = jobVolume(phase, key);
  return Number((input * price.input + output * price.output + judges).toFixed(3));
}

/**
 * The jobs the registered verdict reads. The rest (amendment 1) runs after them, in the order given: what the cash ceiling
 * cuts there is reported "not read" and leaves the verdict alone.
 */
export const ADEV_CORE = Object.freeze([
  "work-outcome.P",
  "work-outcome.agent-sleep",
  "locomo.P",
  "locomo.full-r",
  "ama-bench.P",
  "ama-bench.agent",
]);
export const isCoreJob = (job) => ADEV_CORE.includes(`${job.block}.${job.arm}`);

// --- the go rule ------------------------------------------------------------------------------------------------------

/**
 * The go rule, fixed before any call of these legs (amendment 1). It reads mechanical health and the baseline `P` only: no
 * row of a memory arm's score is an input. The legs are tried in `ADEV_LEG_ORDER`; the first that passes every line runs the
 * gate, and no later leg is tried. There is no other tie-break and no choosing by score.
 */
export const GO_RULE = Object.freeze({
  /** Shares over the calls of the leg's model in its smoke. */
  minValidToolCalls: 0.95,
  minToolCalls: 50,
  maxEmptyOrCut: 0.05,
  maxLeakedMarkup: 0.02,
  /** Any HTTP failure or dropped call but a 429, which is retried patiently and only slows the run. */
  maxProviderErrors: 0.05,
  maxRateLimited: 0.5,
  maxRunLimitStops: 0.1,
  /** `P` over its four personas: W2 and W6 may sit at neither end. */
  baselineFloor: 0.1,
  baselineCeiling: 0.95,
  /** W1 and W3 are error shares. Only the bad end fails: a healthy small baseline often repeats none of eight errors. */
  maxErrorShare: 0.9,
  /** The projected price of the decision jobs, times this, fits what the ceiling leaves. */
  priceMargin: 1.2,
});
const share = (n, of) => (of ? n / of : 0);
const pct = (value) => `${(100 * value).toFixed(1)}%`;
const sum = (rows, read) => rows.reduce((total, row) => total + (read(row) ?? 0), 0);
const RUN_LIMIT = "ERR_PRISM_RUN_LIMIT";
const OVERFLOW = /context (length|window)|too long|maximum context|exceeds? .{0,40}(tokens|context)/i;

/** Sleep's own model work; `forget` and `pack` need no model. */
const SLEEP_MODEL_JOBS = ["conflicts", "semanticize", "procedures", "triggers", "skills"];

/**
 * One leg's verdict: `pending` (its smoke is not finished), `go` or `no-go`, with every line it was read from.
 * `jobs` are the leg's smoke jobs, `reports` by job id, `notes(id)` a job's journal rows, `stopped(id)` whether the job no
 * longer fits the leg's cash, `ownerStopped` whether the owner ended the leg (never a go), `running(id)` whether it runs now, `gateJobs` the leg's full jobs, `leftUsd` what the ceiling leaves for them.
 */
export function goVerdict({
  leg,
  jobs,
  reports,
  notes,
  stopped = () => null,
  ownerStopped = false,
  running = () => false,
  gateJobs,
  leftUsd,
}) {
  const { ref, settings } = ADEV_LEGS[assertLeg(leg, { live: true })];
  const report = (key) => reports.get(jobs.find((job) => `${job.block}.${job.arm}` === key)?.id);
  // A run the guard or a usage limit cut is resumed by the same command: no verdict on the model.
  const cutOff = (row) => !row || row.failure?.name === "QuotaExhausted";
  const unfinished = jobs.filter((job) => cutOff(reports.get(job.id)) && !stopped(job.id));
  // Calls in flight stand in the ledger at their reservation, so a leg that still runs can look out of cash.
  const active = jobs.filter((job) => running(job.id));
  if (active.length || (unfinished.length && !ownerStopped && !jobs.some((job) => stopped(job.id))))
    return { leg, ref, verdict: "pending", lines: [], waiting: (active.length ? active : unfinished).map((job) => job.id), warnings: [] };
  const lines = [];
  const line = (name, ok, read, need) => lines.push({ name, ok, read, need });
  const warnings = [];

  const failed = jobs.filter((job) => reports.get(job.id)?.status !== "completed");
  line("smoke jobs completed", !failed.length, `${jobs.length - failed.length} of ${jobs.length}`, "all, inside the leg's cash cap");
  if (ownerStopped) line("not stopped by the owner", false, "stopped", "the owner's record keeps the leg open");
  const rows = jobs.flatMap((job) => notes(job.id));
  const calls = rows.filter((row) => row.type === "call" && row.ref === ref);
  const ok = calls.filter((row) => row.http >= 200 && row.http < 300);
  const tools = sum(calls, (row) => row.toolCalls);
  const bad = sum(calls, (row) => row.badToolCalls);
  line(
    "valid tool calls",
    tools >= GO_RULE.minToolCalls && 1 - share(bad, tools) >= GO_RULE.minValidToolCalls,
    `${tools - bad} of ${tools}`,
    `${pct(GO_RULE.minValidToolCalls)} of at least ${GO_RULE.minToolCalls}`,
  );
  const spoiled = share(ok.filter((row) => row.empty || row.cut).length, ok.length);
  line("empty or cut replies", ok.length > 0 && spoiled <= GO_RULE.maxEmptyOrCut, pct(spoiled), `at most ${pct(GO_RULE.maxEmptyOrCut)}`);
  const leaked = share(ok.filter((row) => row.leaked).length, ok.length);
  line("reasoning or tool markup in the text", leaked <= GO_RULE.maxLeakedMarkup, pct(leaked), `at most ${pct(GO_RULE.maxLeakedMarkup)}`);
  const limited = share(calls.filter((row) => row.http === 429).length, calls.length);
  const errors = share(calls.length - ok.length, calls.length) - limited;
  line("provider errors but 429", errors <= GO_RULE.maxProviderErrors, pct(errors), `at most ${pct(GO_RULE.maxProviderErrors)}`);
  line("rate limited", limited <= GO_RULE.maxRateLimited, pct(limited), `at most ${pct(GO_RULE.maxRateLimited)}`);

  const work = (arm) => report(`work-outcome.${arm}`)?.report;
  const sessions = ["P", "agent", "agent-sleep"].flatMap((arm) => work(arm)?.rows?.[arm] ?? []);
  const questions = ["P", "agent"].flatMap((arm) => (report(`ama-bench.${arm}`)?.episodes ?? []).flatMap((row) => row.questions));
  const stops = sessions.filter((row) => row.failureCode === RUN_LIMIT).length + questions.filter((row) => row.runLimit).length;
  const stopShare = share(stops, sessions.length + questions.length);
  line(
    "run-limit stops",
    sessions.length > 0 && stopShare <= GO_RULE.maxRunLimitStops,
    `${stops} of ${sessions.length + questions.length}`,
    `at most ${pct(GO_RULE.maxRunLimitStops)}`,
  );

  const personas = (arm) => work(arm)?.personas ?? [];
  const agents = [...personas("agent"), ...personas("agent-sleep")];
  const judged = sum(agents, (row) => row.rehearsal?.judged);
  // One episode a session is a summary, not something the memory learned: a model whose notes are all refused still writes it.
  const episodes = sum(agents, (row) => row.rehearsal?.written?.episode);
  const written = sum(agents, (row) => sum(Object.values(row.rehearsal?.written ?? {}), Number)) - episodes;
  line("STM: accepted records", judged > 0, String(judged), "at least 1 judged by Rehearsal");
  line("Rehearsal: accepted writes", written > 0, `${written}, and ${episodes} episodes`, "at least 1 beside episodes");
  const sleeps = personas("agent-sleep").map((row) => row.sleep ?? {});
  const [sleepCalls, sleepFailed] = [
    sum(sleeps, (row) => row.calls),
    sum(sleeps, (row) => (row.modelFailures ?? 0) + (row.truncated ?? 0)),
  ];
  const slept = sum(sleeps, (row) => sum(SLEEP_MODEL_JOBS, (job) => row.jobs?.[job]?.written));
  line(
    "Sleep: accepted writes",
    slept > 0 && sleepFailed <= sleepCalls / 2,
    `${slept} written; ${sleepFailed} of ${sleepCalls} calls failed or cut`,
    "at least 1; at most half failed",
  );

  const largest = Math.max(0, ...calls.map((row) => row.input ?? 0));
  const room = settings.contextWindow - settings.maxOutputTokens;
  const overflows = rows.filter((row) => row.type === "error" && row.ref === ref && OVERFLOW.test(row.message ?? "")).length;
  line(
    "prompts fit",
    largest <= room && !overflows,
    `largest ${largest}, ${overflows} refused as too long`,
    `at most ${room}, none refused`,
  );

  const base = work("P")?.rows?.P ?? [];
  const level = (key) => {
    const values = base.map((row) => row[key]).filter((value) => value !== null && value !== undefined);
    return { n: values.length, share: share(sum(values, Number), values.length) };
  };
  for (const key of ["W2", "W6"]) {
    const { n, share: value } = level(key);
    line(
      `P ${key} off both ends`,
      n > 0 && value >= GO_RULE.baselineFloor && value <= GO_RULE.baselineCeiling,
      `${pct(value)} of ${n}`,
      `${pct(GO_RULE.baselineFloor)} to ${pct(GO_RULE.baselineCeiling)}`,
    );
  }
  for (const key of ["W1", "W3"]) {
    const { n, share: value } = level(key);
    line(
      `P ${key} not at the bad end`,
      n > 0 && value <= GO_RULE.maxErrorShare,
      `${pct(value)} of ${n}`,
      `at most ${pct(GO_RULE.maxErrorShare)}`,
    );
    if (n && value === 0) warnings.push(`P ${key}: no error in ${n}; the full gate may show little room there`);
  }

  // The smoke's price against its own estimate scales the gate's estimate; the claim audit does not run in the smoke.
  const paid = (job) =>
    sum(
      notes(job.id).filter((row) => row.type === "call"),
      (row) => row.usd,
    );
  const projected = gateJobs.map((job) => {
    const key = job.block.startsWith("long.") ? `long.${job.arm}` : `${job.block}.${job.arm}`;
    const twin = jobs.find((row) => (row.block.startsWith("long.") ? "long" : row.block) === key.split(".")[0] && row.arm === job.arm);
    const [, , judges] = jobVolume("gate", key);
    const factor = twin ? paid(twin) / twin.expectedUsd : 1;
    return { job: job.id, core: isCoreJob(job), usd: Number(((job.expectedUsd - judges) * factor + judges).toFixed(2)) };
  });
  const coreUsd = sum(
    projected.filter((row) => row.core),
    (row) => row.usd,
  );
  const allUsd = sum(projected, (row) => row.usd);
  line(
    "the decision jobs fit the cash",
    coreUsd * GO_RULE.priceMargin <= leftUsd,
    `$${coreUsd.toFixed(2)} x ${GO_RULE.priceMargin}`,
    `at most $${leftUsd.toFixed(2)}`,
  );
  if (allUsd > leftUsd) warnings.push(`all jobs would cost $${allUsd.toFixed(2)}: the last ones will not be read`);
  return {
    leg,
    ref,
    verdict: lines.every((row) => row.ok) ? "go" : "no-go",
    lines,
    warnings,
    projected: { coreUsd: Number(coreUsd.toFixed(2)), allUsd: Number(allUsd.toFixed(2)), jobs: projected },
  };
}

/** Which leg runs the gate: the first in the owner's order that passed, and only once every earlier one failed. */
export function decideLeg(verdicts) {
  for (const leg of ADEV_LEG_ORDER) {
    const verdict = verdicts.find((row) => row.leg === leg)?.verdict ?? "pending";
    if (verdict === "go") return { run: leg };
    if (verdict === "pending") return { smoke: leg };
  }
  return { none: true };
}
