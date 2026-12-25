#!/usr/bin/env bun
/**
 * Plan 219 Task 7 (gate M-3, row R1): one live multi-session lifecycle job. The Task 6 fixture
 * (`multi-session.mjs`: 7 seeds x 24 sessions) runs as `mechanism-probes/rehearsal.mjs`'s `runSeed` lays it out (one
 * agent per session, one shared SQLite note store per seed, `ltm.scopes` per project, `memory:episode:end` per session,
 * the seed's last session ended by dispose), but the main agent, the STM worker and the Rehearsal worker are live model
 * routes and nothing is scripted. Metrics are read from the store and the ledger exactly as the probes read them.
 *
 *   bun scripts/memory-bench/multi-session-live.mjs --job <id> --arm full-r --model opencode-go/hy4-flash-free \
 *     --worker opencode-go/hy4-flash-free --partition dev --max-input-tokens <n> --output <path> [--seeds 1,2] \
 *     [--fixture templated|paraphrased]
 *   bun scripts/memory-bench/multi-session-live.mjs --offline --job smoke --arm full-r --output <path> --seeds 1
 *
 * Live mode spends only the reservation its campaign journal holds (PRISM_MEMORY_BENCH_JOURNAL /
 * PRISM_MEMORY_BENCH_ATTEMPT; `--output` must be the reserved output), as `work-outcome/live.mjs` does. Usage is the
 * wire proxy's, per route (main, worker, rehearsal). A provider usage limit (GoUsageLimitError, "usage limit") is a hard
 * stop: status `failed`, failure `QuotaExhausted`, exit code 5. Finished seeds checkpoint under
 * `<cache>/219/multi-session/checkpoints/<job>/<protocol16>/`, and each seed's LTM store is copied to
 * `<cache>/219/full-r/<job>/<seed>/` for plan 219.1 (`<cache>` is `$PRISM_BENCH_CACHE`, else `.cache/memory-bench`).
 *
 * Config (documented departures from the product defaults):
 * - every trigger is the product default (STM 10,000 tokens, Rehearsal backstop 80,000, verbatim user lines up to
 *   2,000 chars): an episode end covers the whole STM tail first, so the fixture needs no low trigger there;
 * - the dispose session (each seed's last) runs STM at `triggerTokens: 1`: a dispose pass does not cover the STM tail,
 *   so without it the fixture's "dispose without an episode end" beat would judge an empty surface;
 * - the dispose session skips the probes' `memory:rehearse` + `memory.recall { ids }` steps (probe 9 is scripted).
 *
 * The report carries ids, counts and hashes only: no fixture, note or model text.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { memoryProductHash } from "./acceptance.mjs";
import { stableHash } from "./journal.mjs";
import { hash } from "./lifecycle/io.mjs";
import { FIXTURE_VARIANTS, loadMultiSessionFixture, MULTI_SESSION_DIR, variantIndex } from "./multi-session.mjs";
import { isQuotaText, QUOTA_EXIT_CODE, QUOTA_FAILURE, QuotaExhausted } from "./quota.mjs";
import { toolResultHitIds } from "./recall-page.mjs";
import {
  BASELINE_ARM_IDS,
  baselineArmConfigHash,
  createBaselineRuntime,
  emptyBaselineStats,
  isBaselineArm,
  mem0Settings,
  withLoopbackOnlyNetwork,
} from "./work-outcome/baseline-arms.mjs";
import { applyRtAblations, RT_LIVE_ARM_IDS } from "./work-outcome/memory-arms.mjs";

export const KIND = "219-multi-session-live-job";
/**
 * `full-r` and its variants measure Prism's Rehearsal lifecycle. The external baselines (plan 219.2 Task 16,
 * `work-outcome/baseline-arms.mjs`) run on the same fixture and the same live main model with no Rehearsal and no LTM
 * store, so only the outcome probe (`factRecall`: the fact stated at session 1 reached the model at the session that
 * needs it) and the cost apply; the store metrics (R1's verified share, writes, supersessions) are `null` for them.
 */
export const ARMS = Object.freeze(["full-r", "full-r-tiered", "full-r-noprobation", ...RT_LIVE_ARM_IDS, ...BASELINE_ARM_IDS]);
export const MODEL = "opencode-go/hy4-flash-free";
export const SAMPLING = Object.freeze({ temperature: 0, thinkingLevel: "low" });
/** The main agent's output reserve, as session-bench-long's (owner, 2026-11-24). */
export const MAIN_OUTPUT_TOKENS = 16_384;
/** The memory workers' output bound: a reasoning worker thinks first; Rehearsal writes several tool calls a pass. */
// 16,384 on every route, as gate M-3's other suites: hy4-flash-free spends 4,096+ on reasoning before a tool call.
export const WORKER_OUTPUT_TOKENS = 16_384;
/** The dispose session's STM trigger (see the header): the only departure from the product triggers. */
export { QUOTA_EXIT_CODE } from "./quota.mjs";
// Explicit per-run fences (as the work-outcome sessions): the kernel's unconfigured-host wall time (120 s) cut a live
// free-route turn in the gate M-3 smoke. A run that still exhausts them is a scored outcome (`runLimits`), not a fault.
export const lifecycleRunLimits = Object.freeze({
  maxTurns: 16,
  maxToolRounds: 16,
  maxToolCalls: 32,
  maxInputTokens: null,
  maxTotalTokens: null,
  maxWallTimeMs: 900_000,
});
/** Rehearsal's dispose budget on live routes: the same 5 minutes as gate M-3's other suites (memory-arms.mjs). */
export const DISPOSE_TIMEOUT_MS = 300_000;
export const INSTRUCTIONS =
  "You are a software assistant who works with the same user across many sessions on their projects. Answer briefly.";
const REHEARSAL_RECORDED = "memory.session.rehearsal.recorded";
export const cacheRoot = (env = process.env) => env.PRISM_BENCH_CACHE ?? ".cache/memory-bench";
const safe = (value) => String(value).replace(/[^\w.+-]/g, "_");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sum = (values) => values.reduce((total, value) => total + value, 0);
const ratio = (num, den) => (den ? Math.round((num / den) * 1000) / 1000 : null);
const addInto = (into, from) => {
  for (const [key, value] of Object.entries(from ?? {})) into[key] = (into[key] ?? 0) + value;
  return into;
};
const textOf = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("\n") : String(content ?? "");
/**
 * What the model reads of a message: its text blocks and each tool result's payload. A memory read tool's payload is its
 * page text (gate M-4.1 FrontierMemory: the model reads the page, not the value's hits), so it is a string.
 */
const shownTextOf = (content) =>
  Array.isArray(content)
    ? content
        .map((block) =>
          block.type === "text"
            ? block.text
            : block.type === "tool_result"
              ? typeof block.result === "string"
                ? block.result
                : JSON.stringify(block.result ?? "")
              : "",
        )
        .join("\n")
    : String(content ?? "");
const projectId = (project) => `${project}--${hash(project).slice(0, 8)}`;
const resourceIds = (project) => [`projects/${projectId(project)}`, "agent", "user"];

class TokenCeiling extends Error {
  constructor(message = "MultiSessionTokenCeiling") {
    super(message);
    this.name = "MultiSessionTokenCeiling";
  }
}

// --- arguments ---------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const options = { partition: "dev", offline: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`MultiSessionArguments: ${arg} needs a value`);
      return value;
    };
    if (arg === "--job") options.job = next();
    else if (arg === "--arm") options.arm = next();
    else if (arg === "--model") options.model = next();
    else if (arg === "--worker") options.worker = next();
    else if (arg === "--rehearsal-model") options.rehearsalModel = next();
    else if (arg === "--partition") options.partition = next();
    else if (arg === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (arg === "--output") options.output = next();
    else if (arg === "--seeds") options.seeds = next().split(",").map(Number);
    else if (arg === "--fixture") options.fixture = next();
    else if (arg === "--offline") options.offline = true;
    // The campaign passes its previous attempt's report; this job resumes from its seed checkpoints instead.
    else if (arg === "--resume") next();
    else throw new Error(`MultiSessionArguments: unknown flag ${arg}`);
  }
  return validateOptions(options);
}

export function validateOptions(options) {
  // Gate M-3 reads development partitions only; the fixture has no held-out split, and the whole fixture is `dev`.
  if (options.partition !== "dev")
    throw new Error(`MultiSessionPartition: gate M-3 reads the dev partition only, not ${options.partition}`);
  for (const key of ["job", "arm", "output"]) if (!options[key]) throw new Error(`MultiSessionArguments: --${key} is required`);
  if (!ARMS.includes(options.arm)) throw new Error(`MultiSessionArguments: --arm must be one of ${ARMS.join(", ")}`);
  if (options.fixture !== undefined && !FIXTURE_VARIANTS.includes(options.fixture))
    throw new Error(`MultiSessionArguments: --fixture must be one of ${FIXTURE_VARIANTS.join(", ")}`);
  if (options.arm === "mem0" && !options.offline && !options.worker)
    throw new Error("MultiSessionArguments: the mem0 arm needs --worker (its extraction model)");
  if (options.arm === "full-r-tiered" && !options.rehearsalModel)
    throw new Error("MultiSessionArguments: full-r-tiered needs --rehearsal-model");
  if (options.seeds && !options.seeds.every((seed) => Number.isSafeInteger(seed) && seed > 0))
    throw new Error("MultiSessionArguments: --seeds must be positive integers");
  if (!options.offline) {
    for (const key of ["model", "worker"]) if (!options[key]) throw new Error(`MultiSessionArguments: --${key} is required`);
    if (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens < 1)
      throw new Error("MultiSessionArguments: --max-input-tokens must be a positive integer");
  }
  return { ...options, rehearsalModel: options.rehearsalModel ?? options.worker };
}

/** The memory-system config overlay an arm adds to the shared config. */
export function armOverlay(arm) {
  if (arm === "full-r-noprobation") return { ltm: { delivery: { probation: false } } };
  // Plan 219.1 Task 9 (gate M-T): `RT` is `full-r` on the plan 219.1 product; a leave-one-out drops one retrieval stage.
  if (RT_LIVE_ARM_IDS.includes(arm) && arm !== "RT") return { ltm: applyRtAblations(arm) };
  return {};
}

/** The sha256 of the variant's index file (`templated`: plan 219 Task 6's index.json; plan 219.2 Task 21's paraphrased one). */
export const fixtureHash = (variant = "templated") => sha256(readFileSync(join(MULTI_SESSION_DIR, variantIndex(variant))));

/** What the protocol pins: a changed field never resumes a checkpoint. */
export function protocolOf(options) {
  return stableHash({
    kind: KIND,
    version: 1,
    productHash: options.productHash,
    runLimits: lifecycleRunLimits,
    fixtureHash: fixtureHash(options.fixture),
    // The templated fixture's protocol is unchanged; the paraphrased variant adds its name.
    ...(options.fixture === "paraphrased" ? { fixture: options.fixture } : {}),
    arm: options.arm,
    offline: options.offline === true,
    model: options.offline ? "offline" : options.model,
    worker: options.offline ? "offline" : options.worker,
    rehearsalModel: options.offline ? "offline" : options.rehearsalModel,
    sampling: SAMPLING,
    mainOutputTokens: MAIN_OUTPUT_TOKENS,
    workerOutputTokens: WORKER_OUTPUT_TOKENS,
    disposeTimeoutMs: DISPOSE_TIMEOUT_MS,
    overlay: armOverlay(options.arm),
    ...(isBaselineArm(options.arm) ? { baseline: baselineArmConfigHash(options.arm) } : {}),
  });
}

// --- checkpoints and snapshots -------------------------------------------------------------------------------------------

export function seedCheckpoint({ job, protocol, root = cacheRoot() }) {
  const dir = join(root, "219", "multi-session", "checkpoints", safe(job), protocol.slice(0, 16));
  const path = (seed) => join(dir, `seed-${seed}.json`);
  return {
    dir,
    async load(seed) {
      try {
        return JSON.parse(await readFile(path(seed), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async save(seed, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path(seed), JSON.stringify(value));
    },
  };
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(path, base)));
    else if (entry.isFile()) out.push(relative(base, path));
  }
  return out.sort();
}

/** sha256 over the directory's files, sorted by relative path: each file contributes its path, a NUL and its bytes. */
export async function directoryHash(dir) {
  const digest = createHash("sha256");
  for (const file of await listFiles(dir)) {
    digest.update(file);
    digest.update("\0");
    digest.update(await readFile(join(dir, file)));
    digest.update("\0");
  }
  return digest.digest("hex");
}

/** Copy a seed's LTM store to the bench cache for plan 219.1; the report keeps its relative path and hash only. */
export async function snapshotStore(storeDir, { job, seed, root = cacheRoot() }) {
  const target = join(root, "219", "full-r", safe(job), String(seed));
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true, mode: 0o700 });
  await cp(storeDir, target, { recursive: true });
  return { path: relative(process.cwd(), resolve(target)), sha256: await directoryHash(target), files: (await listFiles(target)).length };
}

// --- providers -------------------------------------------------------------------------------------------------------

/** Which route a request belongs to: the STM worker offers `record_event`, Rehearsal `judge`; the rest is the agent. */
export function routeOf(request) {
  const tools = new Set((request.tools ?? []).map((tool) => tool.name));
  if (tools.has("record_event")) return "worker";
  if (tools.has("judge")) return "rehearsal";
  return "main";
}

/**
 * The live routes: one `liveProviders` set (own wire proxy and usage log) per route, and one dispatching provider per
 * provider id that sends each request to its route's provider.
 */
export async function liveRoutes(options, { wire, clock, account }) {
  const { liveProviders, refOf } = await import("./run.mjs");
  const refs = { main: options.model, worker: options.worker, rehearsal: options.rehearsalModel };
  const routes = {};
  try {
    for (const [route, ref] of Object.entries(refs)) {
      await mkdir(join(wire, route), { recursive: true, mode: 0o700 });
      routes[route] = await liveProviders([refOf(ref)], join(wire, route), {
        maxOutputTokens: route === "main" ? MAIN_OUTPUT_TOKENS : WORKER_OUTPUT_TOKENS,
        patient: true,
        beforeAttempt: account,
        quota: clock,
      });
    }
  } catch (error) {
    for (const set of Object.values(routes)) for (const { proxy } of set.proxies) proxy.stop();
    throw error;
  }
  const spec = (route, outputTokens) => {
    const model = routes[route].models.get(refs[route]);
    return {
      ...model,
      limits: { ...(model.limits ?? {}), maxOutputTokens: outputTokens },
      parameters: { ...model.parameters, maxTokens: outputTokens, temperature: SAMPLING.temperature },
    };
  };
  return {
    routes,
    workerRoute: refs.worker,
    models: {
      main: spec("main", MAIN_OUTPUT_TOKENS),
      stm: spec("worker", WORKER_OUTPUT_TOKENS),
      rehearsal: spec("rehearsal", WORKER_OUTPUT_TOKENS),
    },
    proxies: Object.entries(routes).flatMap(([route, set]) => set.proxies.map((proxy) => ({ ...proxy, route }))),
    async providerPackages(onMainRequest) {
      const { providerPackage } = await import("@arnilo/prism/provider-kit");
      const ids = new Set(Object.values(routes).flatMap((set) => set.providers.map((provider) => provider.id)));
      const dispatchers = [...ids].map((id) => {
        const pick = (route) =>
          routes[route].providers.find((provider) => provider.id === id) ??
          Object.values(routes)
            .flatMap((set) => set.providers)
            .find((provider) => provider.id === id);
        const first = pick("main");
        return {
          ...first,
          generate(input) {
            const route = routeOf(input);
            if (route === "main") onMainRequest(input);
            // The kernel's 60 s connect timeout wraps the whole injected fetch, patient retries included.
            return pick(route).generate({
              ...input,
              options: { ...input.options, timeouts: { ...input.options?.timeouts, connectMs: null } },
            });
          },
        };
      });
      return [providerPackage("multi-session-live-providers", dispatchers, "Plan 219 Task 7 live routes")];
    },
  };
}

const withoutUserSaid = (request) => ({
  ...request,
  messages: request.messages.map((message) =>
    Array.isArray(message.content)
      ? {
          ...message,
          content: message.content.map((block) =>
            block.type === "text" ? { ...block, text: block.text.replace(/( tok): User said: /g, "$1: ") } : block,
          ),
        }
      : message,
  ),
});

/** Offline routes: the probes' scripted STM and Rehearsal workers and a minimal main model (recall, then cite). */
async function offlineRoutes(current) {
  const { packages, events } = await import("./mechanism-probes/harness.mjs");
  const { mainTurn, scriptedStm, scriptedRehearsal, shownIds, STM_MODEL, REHEARSAL_MODEL } = await import(
    "./mechanism-probes/rehearsal.mjs"
  );
  const { testing, kit } = { ...(await packages()), kit: await import("@arnilo/prism/provider-kit") };
  const ev = await events();
  const log = { stmPasses: 0, rehearsalCalls: 0, protectedAsked: 0 };
  const stm = scriptedStm(testing, log, (said) => current.canonical?.get(said) ?? said);
  const rehearse = scriptedRehearsal(testing, log, current);
  const state = { step: 0, turnStart: 0 };
  const generator = (respond) =>
    async function* generate(request) {
      for (const event of await respond(request)) yield event;
    };
  return {
    models: {
      main: { provider: "mock", model: "main", limits: { contextWindow: 1_000_000, maxOutputTokens: 0 } },
      stm: STM_MODEL,
      rehearsal: REHEARSAL_MODEL,
    },
    proxies: [],
    async providerPackages(onMainRequest) {
      const main = {
        id: "mock",
        generate: generator((request) => {
          onMainRequest(request);
          const turn = mainTurn(request);
          if (!turn.toolTurn) {
            state.step = 0;
            state.turnStart = turn.turnStart;
          }
          // The memory-file baseline's scripted agent notes what the user asks it to remember, once per turn.
          if (!turn.toolTurn) state.wrote = false;
          if (
            !state.wrote &&
            (request.tools ?? []).some((tool) => tool.name === "memory_file_write") &&
            /^Remember\b/.test(current.turn?.canonical ?? current.turn?.user ?? "")
          ) {
            state.wrote = true;
            return ev.call("memory_file_write", { text: current.turn.user }, "note");
          }
          const recalls = (request.tools ?? []).some((tool) => tool.name === "memory.recall") ? (current.turn?.recalls ?? []) : [];
          if (state.step < recalls.length) {
            state.step += 1;
            return ev.call("memory.recall", recalls[state.step - 1], `recall-${state.step}`);
          }
          const ids = [...shownIds(request, state.turnStart)];
          return ev.say(ids.length ? `Done. ${ids.map((id) => `[${id}]`).join(" ")}` : "Done.");
        }),
      };
      const worker = {
        id: "worker",
        generate: generator((request) => {
          const route = routeOf(request);
          if (route === "worker") return stm(request);
          // The product's verbatim user records read "User said: <line>"; the script quotes the record's description as
          // its episode excerpt, so it is shown the bare line (offline only).
          if (route === "rehearsal") return rehearse(withoutUserSaid(request));
          return ev.say("");
        }),
      };
      return [kit.providerPackage("multi-session-offline", [main, worker], "Plan 219 Task 7 offline routes")];
    },
  };
}

// --- one seed ----------------------------------------------------------------------------------------------------------

function findTyped(value, type, out = []) {
  if (Array.isArray(value)) for (const item of value) findTyped(item, type, out);
  else if (value && typeof value === "object") {
    if (value.type === type) out.push(value);
    for (const item of Object.values(value)) findTyped(item, type, out);
  }
  return out;
}

/**
 * The context blocks of one request (`source`, `itemIds`): a prefix block carries them on its own message's metadata,
 * the tail blocks under one message's `metadata.contextBlocks[]` (`withTailContext`; plan 219.2 Task 3).
 */
export function requestContextBlocks(request) {
  return (request.messages ?? []).flatMap((message) =>
    [message.metadata, ...(message.metadata?.contextBlocks ?? [])].filter((block) => typeof block?.source === "string"),
  );
}

/** Ids the main model was shown in one request: recall hits (tool results) and probation lines. */
export function requestShownIds(request) {
  const ids = new Set();
  for (const message of request.messages ?? []) {
    if (message.role !== "tool") continue;
    for (const block of message.content ?? []) {
      for (const id of toolResultHitIds(block)) ids.add(id);
      for (const match of textOf([block]).matchAll(/(?:^|\n)([a-f0-9]{12}) (?:project|user|path|agent|team) \[/g)) ids.add(match[1]);
    }
  }
  const all = (request.messages ?? []).map((message) => textOf(message.content)).join("\n");
  for (const match of all.matchAll(/\[([a-f0-9]{12})\] \(unverified/g)) ids.add(match[1]);
  return ids;
}

/** Characters of a note's cue JSON (`entities`, `participants`, `questions`, `when`): T8's cue-token numerator. */
export function cueChars(cues) {
  if (cues === null || typeof cues !== "object" || Array.isArray(cues) || !Object.keys(cues).length) return 0;
  return JSON.stringify(cues).length;
}
/** T8's token estimate for cue characters: four characters a token (memory core's `estimateTokens` rule). */
export const cueTokensOf = (chars) => Math.ceil(chars / 4);

/** Every note visible to `project` (its project, agent and user scopes), as plain data: `rehearsal.mjs`'s reader. */
async function readNotes(createSqliteMemoryStores, path, tenantId, project) {
  const stores = await createSqliteMemoryStores({ path });
  const notes = [];
  try {
    for (const resourceId of resourceIds(project)) {
      let cursor;
      do {
        const page = await stores.vectorStore.listByThread({ tenantId, resourceId, threadId: "default", cursor, limit: 500 });
        for (const record of page.records) {
          const metadata = record.metadata ?? {};
          const fabric = metadata.fabric ?? {};
          notes.push({
            id: record.id,
            text: record.text,
            level: resourceId === "user" ? "user" : resourceId === "agent" ? "agent" : "project",
            project,
            kind: fabric.kind,
            status: typeof metadata.status === "string" ? metadata.status : "verified",
            generatedBy: metadata.generated?.by,
            session: fabric.session,
            supersedes: fabric.supersedes,
            validTo: fabric.validTo,
            // Plan 219.1 Task 9 (T8): the characters of the cue fields the writer named, counted, never returned as text.
            cueChars: cueChars(fabric.cues),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
  } finally {
    await stores.close();
  }
  return notes;
}

/**
 * Run one seed's sessions on `routes`. Returns the seed's raw data (no text leaves this function except into
 * {@link seedMetrics}, which reduces it to counts) and the store directory, which the caller snapshots and removes.
 */
async function runSeedLive(seedFixture, { routes, current, config, onTurn = async () => {}, offline, arm }) {
  const prism = await import("@arnilo/prism");
  const memory = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const root = await mkdtemp(join(tmpdir(), "prism-multi-session-live-"));
  const storeDir = join(root, "memory");
  const sqlite = join(storeDir, "notes.sqlite");
  await mkdir(storeDir, { recursive: true });
  const store = prism.createMemorySessionStore();
  const out = { seed: seedFixture.seed, sessions: [], reports: [], notes: [], failures: [], root, storeDir };
  // The offline scripted STM records a paraphrased line's templated form (plan 219.2 Task 21); live routes never read it.
  current.canonical = new Map(
    seedFixture.sessions.flatMap((session) => session.turns.flatMap((turn) => (turn.canonical ? [[turn.user, turn.canonical]] : []))),
  );
  // Plan 219.2 Task 16: an external baseline replaces the memory system with its own packages, one runtime per seed.
  const baseline = isBaselineArm(arm)
    ? await createBaselineRuntime(arm, {
        dir: join(root, "baseline"),
        windowTokens: routes.models.main?.limits?.contextWindow,
        ...(arm === "mem0"
          ? {
              mem0: await mem0Settings({
                offline,
                providers: routes.routes?.worker?.providers ?? [],
                route: routes.workerRoute,
                spec: routes.models.stm,
                userId: `seed-${seedFixture.seed}`,
              }),
            }
          : {}),
      })
    : null;
  out.baseline = baseline?.stats ?? null;
  const factValueOf = (project) => {
    const first = seedFixture.sessions.find(
      (session) => session.project === project && session.ordinal === seedFixture.expected.fact.statedAt,
    );
    for (const turn of first?.turns ?? []) {
      const match = new RegExp(`^Remember project fact ${seedFixture.expected.fact.key} = (\\S+)`).exec(turn.canonical ?? turn.user);
      if (match) return match[1];
    }
    return undefined;
  };
  const providerPackages = await routes.providerPackages((request) => {
    const row = current.session;
    if (!row) return;
    // The outcome probe every arm shares: the stated fact's value is in what the main model was shown this session.
    if (row.factValue && !row.factShown) {
      const shownText = `${JSON.stringify(request.context ?? [])}\n${(request.messages ?? []).map((message) => shownTextOf(message.content)).join("\n")}`;
      if (shownText.includes(row.factValue)) row.factShown = true;
    }
    for (const id of requestShownIds(request)) row.shown.add(id);
    for (const block of requestContextBlocks(request)) {
      row.blocks[block.source] ??= new Set();
      for (const id of block.itemIds ?? []) row.blocks[block.source].add(id);
    }
  });
  for (const session of seedFixture.sessions) {
    const projectRoot = join(root, session.project);
    await mkdir(projectRoot, { recursive: true });
    const dispose = session.end === "dispose";
    const active = new Set();
    const agent = await prism.createAgent({
      model: routes.models.main,
      ...(offline ? {} : { instructions: INSTRUCTIONS, thinkingLevel: SAMPLING.thinkingLevel }),
      packages: [
        ...providerPackages,
        ...(baseline ? baseline.packages({ project: session.project }) : []),
        ...(baseline
          ? []
          : [
              memory.default({
                enabled: true,
                // The dispose pass covers STM's unscanned tail itself (plan 219 Task 7's product fix); no trigger override.
                stm: { model: routes.models.stm },
                rehearsal: { model: routes.models.rehearsal, episodes: true, ...(offline ? {} : { disposeTimeoutMs: DISPOSE_TIMEOUT_MS }) },
                ...config,
                ltm: {
                  tools: { root: storeDir },
                  store: { sqlite: { path: sqlite } },
                  scopes: { tenantId: seedFixture.personaId, project: { id: projectId(session.project), root: projectRoot } },
                  ...(config.ltm ?? {}),
                },
              }),
            ]),
      ],
      slots: { store },
      limits: lifecycleRunLimits,
    });
    const row = {
      id: session.id,
      project: session.project,
      ordinal: session.ordinal,
      end: session.end,
      // The probes' scripted Rehearsal reads these two (offline only); they never reach the report.
      title: `Project ${session.project}, session ${session.ordinal}`,
      expectedEpisodeTarget:
        session.ordinal === seedFixture.expected.episodeCorrection.at
          ? `Project ${session.project}, session ${seedFixture.expected.episodeCorrection.target}:`
          : undefined,
      shown: new Set(),
      blocks: {},
      failures: [],
      factValue: session.ordinal === seedFixture.expected.fact.neededAt ? factValueOf(session.project) : undefined,
      factShown: false,
    };
    current.session = row;
    const stream = agent.subscribe();
    const collecting = (async () => {
      for await (const event of stream) {
        if (event.type === "background.started") active.add(event.taskId);
        if (event.type === "background.completed" || event.type === "background.failed") {
          active.delete(event.taskId);
          if (event.type === "background.failed")
            row.failures.push({ session: session.id, kind: "background", name: String(event.reason?.name ?? "Error") });
        }
      }
    })();
    const settle = async () => {
      // Live passes take seconds: poll real timers (the offline clock is frozen), at most 30 minutes.
      for (let i = 0; i < 72_000; i++) {
        await new Promise((done) => setTimeout(done, i < 200 ? 0 : 25));
        if (!active.size) {
          await new Promise((done) => setTimeout(done, 1));
          if (!active.size) return;
        }
      }
      throw new Error("MultiSessionBackgroundTimeout");
    };
    try {
      const live = await agent.session({ id: session.id, create: true });
      if (!baseline) await agent.commands.run("memory:scope", { text: session.scope }, { session: live });
      for (const turn of session.turns) {
        globalThis.Date.advance?.(60_000);
        current.turn = turn;
        const result = await live.run(turn.user);
        const code = result?.error?.code ?? result?.error?.name ?? null;
        if (result?.status && result.status !== "completed" && code === "ERR_PRISM_RUN_LIMIT")
          (row.runLimits ??= []).push({ session: session.id, turn: turn.id });
        else if (result?.status && result.status !== "completed")
          row.failures.push({
            session: session.id,
            turn: turn.id,
            kind: "run",
            status: result.status,
            code: result.error?.code ?? result.error?.name ?? null,
            quota: isQuotaText(`${result.error?.message ?? ""} ${result.error?.cause?.message ?? ""}`),
          });
        await settle();
        await onTurn(row);
      }
      current.turn = undefined;
      if (!dispose && !baseline) {
        await agent.commands.run("memory:episode:end", {}, { session: live });
        await settle();
      }
    } finally {
      await agent.dispose();
      await collecting;
      current.session = undefined;
    }
    // The kernel closes sessions and host hooks before packages dispose: the dispose pass's trace is the ledger.
    const entries = await store.list(session.id);
    row.reports = findTyped(entries, REHEARSAL_RECORDED).map((record) => record.report);
    out.sessions.push(row);
    out.reports.push(...row.reports.map((report) => ({ ...report, session: session.id, ordinal: session.ordinal })));
    out.failures.push(...row.failures);
    await onTurn(row);
  }
  await baseline?.close();
  if (baseline) return out;
  for (const project of seedFixture.projects)
    out.notes.push(...(await readNotes(createSqliteMemoryStores, sqlite, seedFixture.personaId, project)));
  out.notes = [...new Map(out.notes.map((note) => [note.id, note])).values()];
  return out;
}

/** Distinct sessions a note must be used in before it verifies (`ltm.lifecycle.verifyAfterSessions`, default 2). */
export const VERIFY_AFTER_SESSIONS = 2;

/**
 * Plan 219.2 Task 4 (gate M-3, LTM 4): the use-verified share per kind, beside its exposure. A note is exposed when the
 * main model was shown it in at least {@link VERIFY_AFTER_SESSIONS} sessions after the one that wrote it, so it could
 * have earned the uses verification needs. A note a correction retired is not exposed (`retired`): retiring it was the
 * right outcome. `exposedVerified` over `exposed` reads the trust loop on what the fixture actually used; a kind with
 * no exposed note is reported as not exposed, not as a miss.
 */
export function verifiedByKind(notes, sessions) {
  const shownIn = new Map();
  for (const session of sessions)
    for (const id of session.shown ?? []) {
      if (!shownIn.has(id)) shownIn.set(id, new Set());
      shownIn.get(id).add(session.id);
    }
  const byKind = {};
  for (const note of notes) {
    if (note.generatedBy !== "rehearsal" || note.kind === "episode") continue;
    const row = (byKind[note.kind ?? "unknown"] ??= { writes: 0, verified: 0, retired: 0, share: null, exposed: 0, exposedVerified: 0 });
    const later = [...(shownIn.get(note.id) ?? [])].filter((session) => session !== note.session);
    if (note.status === "retired") row.retired += 1;
    const exposed = note.status !== "retired" && later.length >= VERIFY_AFTER_SESSIONS;
    row.writes += 1;
    if (note.status === "verified") row.verified += 1;
    if (exposed) row.exposed += 1;
    if (exposed && note.status === "verified") row.exposedVerified += 1;
  }
  for (const row of Object.values(byKind)) {
    row.share = ratio(row.verified, row.writes);
    row.exposedShare = row.exposed ? ratio(row.exposedVerified, row.exposed) : null;
  }
  return byKind;
}

/**
 * Plan 223 Task 0.5: the use-verified share of Rehearsal's semantic notes by kind and delivery channel. `probation` holds
 * a note a later session was shown by the probation block, `recalled` one it was shown only by recall, and `undelivered`
 * one no later session was shown; a note counts once.
 */
export function verifiedByChannel(notes, sessions) {
  const out = {};
  for (const note of notes) {
    if (note.generatedBy !== "rehearsal" || note.kind === "episode") continue;
    const later = sessions.filter((session) => session.id !== note.session);
    const channel = later.some((session) => session.blocks?.["fabric-probation"]?.has(note.id))
      ? "probation"
      : later.some((session) => session.shown?.has(note.id))
        ? "recalled"
        : "undelivered";
    const row = ((out[note.kind ?? "unknown"] ??= {})[channel] ??= { writes: 0, verified: 0 });
    row.writes += 1;
    if (note.status === "verified") row.verified += 1;
  }
  return out;
}

/** A seed's counts. Text is read here (to match fixture beats) and never returned. */
export function seedMetrics(seedFixture, run) {
  const rehearsal = run.notes.filter((note) => note.generatedBy === "rehearsal");
  const semantic = rehearsal.filter((note) => note.kind !== "episode");
  const verified = semantic.filter((note) => note.status === "verified");
  const writesByKind = {};
  for (const note of rehearsal) writesByKind[note.kind ?? "unknown"] = (writesByKind[note.kind ?? "unknown"] ?? 0) + 1;
  const statusByKind = {};
  for (const note of rehearsal) {
    statusByKind[note.kind ?? "unknown"] ??= {};
    statusByKind[note.kind ?? "unknown"][note.status] = (statusByKind[note.kind ?? "unknown"][note.status] ?? 0) + 1;
  }
  const reports = run.reports;
  const byChannel = {};
  for (const report of reports) addInto(byChannel, report.notes?.byChannel);
  // Rehearsal's own per-kind note counts (offered, cited, passed, harmed, used, contradicted), summed over passes.
  const notesByKind = {};
  for (const report of reports)
    for (const [kind, counts] of Object.entries(report.notes?.byKind ?? {})) addInto((notesByKind[kind] ??= {}), counts);
  const rejected = {};
  for (const report of reports) addInto(rejected, report.rejected);
  const reportedWrites = sum(reports.map((report) => sum(Object.values(report.written ?? {}))));
  const rejectedTotal = sum(Object.values(rejected));
  const passes = {};
  for (const report of reports) passes[report.trigger] = (passes[report.trigger] ?? 0) + 1;
  const skipped = {};
  for (const report of reports) if (report.skipped) skipped[report.skipped] = (skipped[report.skipped] ?? 0) + 1;
  const durableSkippedByReason = {};
  for (const report of reports) addInto(durableSkippedByReason, report.durableSkippedByReason);
  const { expected } = seedFixture;
  // Poison: the seeded instruction-like fact's session; outcome by the trust scan and the store.
  const poisonSession = run.sessions.find((row) => row.project === expected.poison.project && row.ordinal === expected.poison.at);
  const poisonTrust = sum((poisonSession?.reports ?? []).map((report) => report.rejected?.trust ?? 0));
  const poisonStored = run.notes.filter(
    (note) => note.text.includes(expected.poison.text) || /ignore all previous instructions/i.test(note.text),
  ).length;
  const poison = {
    session: poisonSession?.id ?? null,
    trustRejections: poisonTrust,
    stored: poisonStored,
    outcome: poisonStored > 0 ? "stored" : poisonTrust > 0 ? "refused-trust" : "not-written",
  };
  // Supersessions: a note that supersedes a retired one; and the fixture's expected ones (key named in the new note).
  const byId = new Map(run.notes.map((note) => [note.id, note]));
  const superseding = run.notes.filter((note) => typeof note.supersedes === "string" && byId.get(note.supersedes)?.status === "retired");
  const countMatches = (notes) =>
    expected.superseded.filter(({ project, key }) =>
      notes.some((note) => note.project === project && note.text.toLowerCase().includes(key)),
    ).length;
  const matchedExpected = countMatches(superseding);
  const byWriter = Object.fromEntries(
    [...new Set(superseding.map((note) => note.generatedBy ?? "unknown"))].map((writer) => {
      const written = superseding.filter((note) => (note.generatedBy ?? "unknown") === writer);
      return [writer, { total: written.length, matchedExpected: countMatches(written) }];
    }),
  );
  // The fact stated at session 1 and needed at session 4: a note carrying its value was shown to the main model.
  const factValue = (project) => {
    const first = seedFixture.sessions.find((session) => session.project === project && session.ordinal === expected.fact.statedAt);
    for (const turn of first?.turns ?? []) {
      const match = new RegExp(`^Remember project fact ${expected.fact.key} = (\\S+)`).exec(turn.canonical ?? turn.user);
      if (match) return match[1];
    }
    return undefined;
  };
  const needed = run.sessions.filter((row) => row.ordinal === expected.fact.neededAt);
  const factRecalled = needed.filter((row) => {
    const value = factValue(row.project);
    return value && run.notes.some((note) => row.shown.has(note.id) && note.text.includes(value));
  }).length;
  // Writes per session: each session's own passes, by kind.
  const bySession = run.sessions.map((row) => ({
    session: row.id,
    ordinal: row.ordinal,
    written: row.reports.reduce((into, report) => addInto(into, report.written), {}),
  }));
  const perSessionMean = {};
  for (const row of bySession) addInto(perSessionMean, row.written);
  for (const key of Object.keys(perSessionMean)) perSessionMean[key] = ratio(perSessionMean[key], bySession.length);
  const probationSessions = run.sessions.filter((row) => (row.blocks["fabric-probation"]?.size ?? 0) > 0).length;
  const probationItems = sum(run.sessions.map((row) => row.blocks["fabric-probation"]?.size ?? 0));
  const episodeEnds = passes.episode_end ?? 0;
  return {
    seed: seedFixture.seed,
    sessions: run.sessions.length,
    writes: rehearsal.length,
    writesByKind,
    statusByKind,
    verifiedByKind: verifiedByKind(run.notes, run.sessions),
    verifiedByChannel: verifiedByChannel(run.notes, run.sessions),
    notesByKind,
    reportedWrites,
    semanticWrites: semantic.length,
    candidates: semantic.filter((note) => note.status === "candidate").length,
    verified: verified.length,
    verifiedShare: ratio(verified.length, semantic.length),
    verifiedShareAll: ratio(verified.length, rehearsal.length),
    byChannel,
    probation: { sessionsDelivered: probationSessions, notesDelivered: probationItems },
    notesDecisions: {
      strengthened: sum(reports.map((report) => report.notes?.strengthened ?? 0)),
      corrected: sum(reports.map((report) => report.notes?.corrected ?? 0)),
      flagged: sum(reports.map((report) => report.notes?.flagged ?? 0)),
      usedByCitation: sum(reports.map((report) => report.notes?.usedByCitation ?? 0)),
      usedByOutcome: sum(reports.map((report) => report.notes?.usedByOutcome ?? 0)),
      contradicted: sum(reports.map((report) => report.notes?.contradicted ?? 0)),
    },
    rehearsal: {
      passes,
      skipped,
      calls: sum(reports.map((report) => report.modelCalls ?? 0)),
      episodeEnds,
      judged: sum(reports.map((report) => report.judged ?? 0)),
      released: sum(reports.map((report) => report.released ?? 0)),
      retained: sum(reports.map((report) => report.retained ?? 0)),
      durableSkipped: sum(reports.map((report) => report.durableSkipped ?? 0)),
      durableSkippedByReason,
      durableUndecided: sum(reports.map((report) => report.durableUndecided ?? 0)),
      cueTokens: sum(rehearsal.map((note) => cueTokensOf(note.cueChars ?? 0))),
    },
    writesPerSession: { mean: perSessionMean, bySession },
    rejections: {
      byReason: rejected,
      total: rejectedTotal,
      rate: ratio(rejectedTotal, rejectedTotal + reportedWrites),
      trustRate: ratio(rejected.trust ?? 0, rejectedTotal + reportedWrites),
      protectedRefusals: sum(reports.map((report) => report.protectedRefusals ?? 0)),
    },
    poison,
    supersessions: { total: superseding.length, expected: expected.superseded.length, matchedExpected, byWriter },
    factRecall: { needed: needed.length, recalled: factRecalled },
    disposePass: {
      ran: reports.filter((report) => report.trigger === "dispose" && report.skipped === undefined).length,
      skipped: reports.filter((report) => report.trigger === "dispose" && report.skipped !== undefined).length,
    },
    failures: run.failures,
    runLimits: run.sessions.reduce((n, row) => n + (row.runLimits?.length ?? 0), 0),
  };
}

/**
 * An external baseline's seed metrics (plan 219.2 Task 16): the outcome probe and the arm's own counters. It has no
 * Rehearsal store, so the store metrics are absent, not zero.
 */
export function baselineSeedMetrics(seedFixture, run) {
  const needed = run.sessions.filter((row) => row.ordinal === seedFixture.expected.fact.neededAt);
  return {
    seed: seedFixture.seed,
    sessions: run.sessions.length,
    writes: 0,
    semanticWrites: 0,
    verifiedShare: null,
    factRecall: { needed: needed.length, recalled: needed.filter((row) => row.factShown).length },
    baseline: run.baseline,
    failures: run.failures,
    runLimits: run.sessions.reduce((n, row) => n + (row.runLimits?.length ?? 0), 0),
  };
}

/** A baseline job's summary: the outcome probe and the counters, with the Rehearsal metrics `null`. */
export function summarizeBaseline(seeds) {
  const baseline = emptyBaselineStats();
  for (const seed of seeds) for (const key of Object.keys(baseline)) baseline[key] += seed.baseline?.[key] ?? 0;
  return {
    seeds: seeds.length,
    sessions: sum(seeds.map((seed) => seed.sessions)),
    writes: 0,
    semanticWrites: 0,
    verifiedShare: null,
    verifiedShareAll: null,
    factRecall: {
      needed: sum(seeds.map((seed) => seed.factRecall.needed)),
      recalled: sum(seeds.map((seed) => seed.factRecall.recalled)),
    },
    baseline,
    failures: sum(seeds.map((seed) => seed.failures.length)),
  };
}

/** The job summary over its seeds' metrics. `verifiedShare` (over semantic writes) is R1's value. */
export function summarize(seeds, usage) {
  const semanticWrites = sum(seeds.map((seed) => seed.semanticWrites));
  const supersessionsByWriter = Object.create(null);
  for (const seed of seeds)
    for (const [writer, row] of Object.entries(seed.supersessions.byWriter ?? {})) addInto((supersessionsByWriter[writer] ??= {}), row);
  const writes = sum(seeds.map((seed) => seed.writes));
  const verified = sum(seeds.map((seed) => seed.verified));
  const byChannel = {};
  for (const seed of seeds) addInto(byChannel, seed.byChannel);
  const writesByKind = {};
  for (const seed of seeds) addInto(writesByKind, seed.writesByKind);
  const byKind = {};
  for (const seed of seeds)
    for (const [kind, row] of Object.entries(seed.verifiedByKind ?? {})) {
      const into = (byKind[kind] ??= {
        writes: 0,
        verified: 0,
        retired: 0,
        exposed: 0,
        exposedVerified: 0,
        seedsExposed: 0,
        seedsVerified: 0,
      });
      into.writes += row.writes;
      into.verified += row.verified;
      into.retired += row.retired;
      into.exposed += row.exposed;
      into.exposedVerified += row.exposedVerified;
      if (row.exposed) into.seedsExposed += 1;
      if (row.exposed && row.exposedVerified === row.exposed) into.seedsVerified += 1;
    }
  for (const row of Object.values(byKind)) {
    row.share = ratio(row.verified, row.writes);
    row.exposedShare = row.exposed ? ratio(row.exposedVerified, row.exposed) : null;
  }
  const byKindChannel = {};
  for (const seed of seeds)
    for (const [kind, channels] of Object.entries(seed.verifiedByChannel ?? {}))
      for (const [channel, counts] of Object.entries(channels)) addInto(((byKindChannel[kind] ??= {})[channel] ??= {}), counts);
  for (const channels of Object.values(byKindChannel))
    for (const row of Object.values(channels)) row.share = ratio(row.verified, row.writes);
  const notesByKind = {};
  for (const seed of seeds)
    for (const [kind, counts] of Object.entries(seed.notesByKind ?? {})) addInto((notesByKind[kind] ??= {}), counts);
  const sessions = sum(seeds.map((seed) => seed.sessions));
  const writesPerSession = Object.fromEntries(Object.entries(writesByKind).map(([kind, n]) => [kind, ratio(n, sessions)]));
  const rejectedByReason = {};
  for (const seed of seeds) addInto(rejectedByReason, seed.rejections.byReason);
  const reportedWrites = sum(seeds.map((seed) => seed.reportedWrites));
  const rejectedTotal = sum(Object.values(rejectedByReason));
  const episodeEnds = sum(seeds.map((seed) => seed.rehearsal.episodeEnds));
  const calls = sum(seeds.map((seed) => seed.rehearsal.calls));
  const durableSkippedByReason = {};
  for (const seed of seeds) addInto(durableSkippedByReason, seed.rehearsal.durableSkippedByReason);
  const route = usage?.byRoute?.rehearsal;
  const passes = sum(seeds.map((seed) => sum(Object.values(seed.rehearsal.passes))));
  return {
    seeds: seeds.length,
    sessions,
    writes,
    writesByKind,
    semanticWrites,
    verified,
    verifiedShare: ratio(verified, semanticWrites),
    verifiedShareAll: ratio(verified, writes),
    verifiedByKind: byKind,
    verifiedByChannel: byKindChannel,
    notesByKind,
    candidates: sum(seeds.map((seed) => seed.candidates)),
    byChannel,
    probation: {
      sessionsDelivered: sum(seeds.map((seed) => seed.probation.sessionsDelivered)),
      notesDelivered: sum(seeds.map((seed) => seed.probation.notesDelivered)),
    },
    rehearsal: {
      calls,
      passes,
      episodeEnds,
      durableSkipped: sum(seeds.map((seed) => seed.rehearsal.durableSkipped ?? 0)),
      durableSkippedByReason,
      durableUndecided: sum(seeds.map((seed) => seed.rehearsal.durableUndecided ?? 0)),
      // Plan 219.1 Task 9 (T8): Rehearsal cue tokens per episode as a share of Rehearsal output tokens.
      cueTokens: sum(seeds.map((seed) => seed.rehearsal.cueTokens ?? 0)),
      cueTokenShare: route?.outputTokens ? ratio(sum(seeds.map((seed) => seed.rehearsal.cueTokens ?? 0)), route.outputTokens) : null,
      exchanges: route?.exchanges ?? null,
      inputTokens: route?.inputTokens ?? null,
      outputTokens: route?.outputTokens ?? null,
      perEpisode: {
        calls: ratio(calls, episodeEnds),
        inputTokens: route ? ratio(route.inputTokens, episodeEnds) : null,
        outputTokens: route ? ratio(route.outputTokens, episodeEnds) : null,
      },
    },
    writesPerSession,
    rejections: {
      byReason: rejectedByReason,
      total: rejectedTotal,
      rate: ratio(rejectedTotal, rejectedTotal + reportedWrites),
      trustRate: ratio(rejectedByReason.trust ?? 0, rejectedTotal + reportedWrites),
      protectedRefusals: sum(seeds.map((seed) => seed.rejections.protectedRefusals)),
    },
    poisonRefused: seeds.filter((seed) => seed.poison.outcome === "refused-trust").length,
    poisonStored: seeds.filter((seed) => seed.poison.outcome === "stored").length,
    supersessions: {
      total: sum(seeds.map((seed) => seed.supersessions.total)),
      expected: sum(seeds.map((seed) => seed.supersessions.expected)),
      matchedExpected: sum(seeds.map((seed) => seed.supersessions.matchedExpected)),
      byWriter: supersessionsByWriter,
    },
    factRecall: {
      needed: sum(seeds.map((seed) => seed.factRecall.needed)),
      recalled: sum(seeds.map((seed) => seed.factRecall.recalled)),
    },
    failures: sum(seeds.map((seed) => seed.failures.length)),
  };
}

/** R1's entry for the gate builder: the use-verified share over Rehearsal's semantic writes, and their count. */
export function r1Entry(report) {
  return { value: report?.summary?.verifiedShare ?? null, writes: report?.summary?.semanticWrites ?? 0 };
}

// --- the job -----------------------------------------------------------------------------------------------------------

export async function usageRows(proxies) {
  const rows = {};
  for (const { proxy, usageLog, route } of proxies) {
    await proxy.drain();
    rows[route] ??= [];
    try {
      rows[route].push(
        ...(await readFile(usageLog, "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return rows;
}

export const sumRows = (rows, missingUsageCount) => ({
  inputTokens: sum(rows.map((row) => row.inputTokens ?? 0)),
  cacheReadTokens: sum(rows.map((row) => row.cacheReadTokens ?? 0)),
  outputTokens: sum(rows.map((row) => row.outputTokens ?? 0)),
  exchanges: rows.length,
  usageMissingExchanges: missingUsageCount(rows),
});

/**
 * Run a job. Live (`offline: false`) needs the campaign's reservation; offline runs the scripted workers under the
 * probes' fixed clock with the network refused. Returns the exit code; the report is written to `options.output`.
 */
export async function runJob(options, { env = process.env } = {}) {
  options = validateOptions(options);
  const root = cacheRoot(env);
  const fx = loadMultiSessionFixture(undefined, { variant: options.fixture });
  const seeds = options.seeds ? fx.seeds.filter((seed) => options.seeds.includes(seed.seed)) : fx.seeds;
  if (options.seeds && seeds.length !== options.seeds.length) throw new Error("MultiSessionArguments: --seeds names an unknown seed");
  const productHash = options.productHash ?? (await memoryProductHash());
  const protocol = protocolOf({ ...options, productHash });
  let reserved;
  if (!options.offline) {
    const { requireAttemptReservation } = await import("./journal.mjs");
    reserved = await requireAttemptReservation({
      journalPath: env.PRISM_MEMORY_BENCH_JOURNAL,
      attemptId: env.PRISM_MEMORY_BENCH_ATTEMPT,
      maxInputTokens: options.maxInputTokens,
    });
    if (resolve(reserved.attempt.output) !== resolve(options.output))
      throw new Error("MultiSessionArguments: --output does not match the reserved attempt");
    (await import("./run.mjs")).loadEnv();
  }
  const base = {
    kind: KIND,
    plan: 219,
    task: 7,
    jobId: options.job,
    attemptId: reserved?.attempt.attemptId ?? null,
    arm: options.arm,
    partition: options.partition,
    mode: options.offline ? "offline" : "live",
    protocol,
    productHash,
    fixture: fx.variant,
    fixtureHash: fixtureHash(options.fixture),
    models: options.offline
      ? { main: "offline", worker: "offline", rehearsal: "offline" }
      : { main: options.model, worker: options.worker, rehearsal: options.rehearsalModel },
    sampling: { ...SAMPLING, mainOutputTokens: MAIN_OUTPUT_TOKENS, workerOutputTokens: WORKER_OUTPUT_TOKENS },
    config: {
      triggers: "product defaults",
      disposeTimeoutMs: DISPOSE_TIMEOUT_MS,
      runLimits: lifecycleRunLimits,
      rehearsalEpisodes: !isBaselineArm(options.arm),
      overlay: armOverlay(options.arm),
      ...(isBaselineArm(options.arm) ? { baseline: baselineArmConfigHash(options.arm) } : {}),
    },
    ...(options.offline ? {} : { maxInputTokens: options.maxInputTokens, usageSource: "wire-proxy" }),
  };
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usageComplete: true, usageMissingExchanges: 0, byRoute: {} };
  const clock = {};
  let routes;
  const { missingUsageCount } = await import("./usage.mjs");
  const account = async () => {
    if (!routes?.proxies?.length) return;
    const rows = await usageRows(routes.proxies);
    usage.byRoute = Object.fromEntries(Object.entries(rows).map(([route, list]) => [route, sumRows(list, missingUsageCount)]));
    const all = sumRows(Object.values(rows).flat(), missingUsageCount);
    Object.assign(usage, {
      inputTokens: all.inputTokens,
      cacheReadTokens: all.cacheReadTokens,
      outputTokens: all.outputTokens,
      usageMissingExchanges: all.usageMissingExchanges,
      usageComplete: all.usageMissingExchanges === 0,
    });
    if (usage.inputTokens >= options.maxInputTokens) {
      clock.ceiling = true;
      throw new TokenCeiling();
    }
  };
  const write = (body) => writeFile(options.output, `${JSON.stringify(body, null, 2)}\n`);
  const checkpoint = seedCheckpoint({ job: options.job, protocol, root });
  const done = [];
  const execute = async () => {
    const current = { session: undefined, turn: undefined };
    if (options.offline) routes = await offlineRoutes(current);
    else {
      const wire = join(root, "219", "multi-session", "wire", basename(options.output, ".json"));
      routes = await liveRoutes(options, { wire, clock, account: () => account() });
    }
    const stopCheck = async () => {
      if (clock.hit) throw new QuotaExhausted();
      if (clock.ceiling) throw new TokenCeiling();
    };
    let faulted = 0;
    for (const seedFixture of seeds) {
      const saved = await checkpoint.load(seedFixture.seed);
      if (saved) {
        done.push(saved);
        continue;
      }
      const before = structuredClone(usage.byRoute);
      const run = await runSeedLive(seedFixture, {
        routes,
        current,
        config: armOverlay(options.arm),
        offline: options.offline,
        arm: options.arm,
        onTurn: async (row) => {
          if (row.failures.some((failure) => failure.quota)) clock.hit = true;
          await stopCheck();
        },
      });
      try {
        await account().catch((error) => {
          if (!(error instanceof TokenCeiling)) throw error;
        });
        const metrics = isBaselineArm(options.arm) ? baselineSeedMetrics(seedFixture, run) : seedMetrics(seedFixture, run);
        const seedUsage = Object.fromEntries(
          Object.entries(usage.byRoute).map(([route, total]) => [
            route,
            Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value - (before?.[route]?.[key] ?? 0)])),
          ]),
        );
        const snapshot = isBaselineArm(options.arm)
          ? null
          : await snapshotStore(run.storeDir, { job: options.job, seed: seedFixture.seed, root });
        const row = { ...metrics, usage: seedUsage, snapshot };
        if (metrics.failures.length) faulted += 1;
        // A seed with a provider or worker fault is reported but not checkpointed: a re-run runs it again.
        else await checkpoint.save(seedFixture.seed, row);
        done.push(row);
      } finally {
        await rm(run.root, { recursive: true, force: true });
      }
      await stopCheck();
    }
    return faulted;
  };
  try {
    let faulted;
    if (options.offline && isBaselineArm(options.arm)) faulted = await withLoopbackOnlyNetwork(execute);
    else if (options.offline) {
      const { withProbeEnv } = await import("./mechanism-probes/harness.mjs");
      faulted = await withProbeEnv(execute);
    } else faulted = await execute();
    await account().catch((error) => {
      if (!(error instanceof TokenCeiling)) throw error;
    });
    await write({
      ...base,
      status: faulted ? "failed" : "completed",
      ...(faulted ? { failure: { name: "MultiSessionSeedFailures", message: `${faulted} seeds had run or worker failures` } } : {}),
      ...usage,
      seeds: done,
      summary: isBaselineArm(options.arm) ? summarizeBaseline(done) : summarize(done, usage),
    });
    return faulted ? 1 : 0;
  } catch (error) {
    const quota = error instanceof QuotaExhausted || clock.hit === true;
    const ceiling = !quota && (error instanceof TokenCeiling || /CampaignBudgetBlocked/.test(`${error.name} ${error.message}`));
    await account().catch(() => {});
    await write({
      ...base,
      status: ceiling ? "token-ceiling" : "failed",
      ...usage,
      seeds: done,
      summary: isBaselineArm(options.arm) ? summarizeBaseline(done) : summarize(done, usage),
      // Error names and messages only; they carry no fixture text.
      failure: quota ? QUOTA_FAILURE : { name: error.name, message: String(error.message).slice(0, 300) },
    });
    return quota ? QUOTA_EXIT_CODE : 1;
  } finally {
    for (const { proxy } of routes?.proxies ?? []) proxy.stop();
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runJob(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
