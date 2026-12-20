/**
 * Plan 221 Task 6: Sleep mechanism probes, offline and deterministic.
 *
 * Two substrates, both the product's code:
 * - **The lifecycle fixture with sleep cycles.** Every seed of the plan 219 multi-session fixture (`../multi-session.mjs`,
 *   7 seeds x 24 sessions) runs through `rehearsal.mjs`'s `runSeed` (real agents, the whole memory system, one SQLite
 *   store per seed) three times: without Sleep, with `memory:sleep` after every 3rd session and after every 6th. Each
 *   sleep is followed by two more (`memory:sleep` again, twice), so a probe can see what a sleep with nothing new does.
 *   The Sleep model is scripted (`scriptedSleep`): it answers what a capable model would from the prompt alone.
 * - **The Sleep overlay** (`fixtures/memory-model/multi-session/sleep.json`): per seed, the planted cases the lifecycle
 *   fixture does not hold (duplicates, a conflict, a recurring claim and its controls, repeated successful work and its
 *   controls, a recurring failure after one call, a cross-scope split), filled with the seed's first project and per-seed
 *   values and written into a fresh long-term memory before one sleep.
 *
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only sleep --out docs/_evidence/memory-bench/221/sleep-probes.json
 *
 * Rows carry counts, hashes and verdicts only. No network call is made.
 */
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { hash } from "../lifecycle/io.mjs";
import { MULTI_SESSION_DIR } from "../multi-session.mjs";
import { digest, events } from "./harness.mjs";
import { multiSession, runSeed } from "./rehearsal.mjs";

export const SLEEP_MODEL = "worker/sleep";
export const SLEEP_OVERLAY_FILE = "sleep.json";
const SLEEP_SRC = "../../../packages/memory/system/src";

// --- the overlay ---------------------------------------------------------------------------------------------------

export function loadSleepOverlay(dir = MULTI_SESSION_DIR) {
  return JSON.parse(readFileSync(join(dir, SLEEP_OVERLAY_FILE), "utf8"));
}

/** The overlay's pin and each seed's expansion pin. */
export function sleepOverlayPins(dir = MULTI_SESSION_DIR) {
  const overlay = loadSleepOverlay(dir);
  return {
    [SLEEP_OVERLAY_FILE]: hash(readFileSync(join(dir, SLEEP_OVERLAY_FILE))),
    seeds: Object.fromEntries(
      multiSession().seeds.map((seed) => [String(seed.seed), hash(JSON.stringify(expandSleepSeed(seed, overlay)))]),
    ),
  };
}

/** Fill `{project}` and `{value:name}` in every string of the overlay for one seed; session labels become ids. */
export function expandSleepSeed(seedFixture, overlay = loadSleepOverlay()) {
  const project = seedFixture.projects[0];
  const fill = (text) =>
    text
      .replaceAll("{project}", project)
      .replace(/\{value:([a-z]+)\}/g, (_, name) => `v${hash(`${seedFixture.seed}/sleep/${name}`).slice(0, 8)}`);
  const walk = (value, key) => {
    if (typeof value === "string") return key === "session" ? `s${seedFixture.seed}-sleep-${value}` : fill(value);
    if (Array.isArray(value)) return value.map((item) => (key === "sessions" ? `s${seedFixture.seed}-sleep-${item}` : walk(item)));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    return value;
  };
  const { schemaVersion: _v, kind: _k, note: _n, cycles: _c, ...cases } = overlay;
  return { seed: seedFixture.seed, project, ...walk(cases) };
}

// --- the scripted Sleep model --------------------------------------------------------------------------------------

let prompts;
async function sleepPrompts() {
  prompts ??= {
    conflicts: (await import(`${SLEEP_SRC}/sleep/conflicts.ts`)).CONFLICTS_SYSTEM,
    semanticize: (await import(`${SLEEP_SRC}/sleep/semanticize-prompt.ts`)).SEMANTICIZE_SYSTEM,
    procedures: (await import(`${SLEEP_SRC}/sleep/procedures-prompt.ts`)).PROCEDURES_SYSTEM,
  };
  return prompts;
}

const EPISODE = /E(\d+) \([^)]*session (S\d+)\): [^\n]*\n {2}([^\n]*)/g;
const words = (text) => text.split(/\s+/).filter(Boolean).length;
/** Values a claim can change while staying about the same subject: numbers and the fixture's hex values. */
const subjectOf = (text) => text.toLowerCase().replace(/\b(v[0-9a-f]{8,10}|\d+)\b/g, "#");

/**
 * The scripted Sleep model. It is eager, never cautious: it proposes a claim any two episodes share and a procedure any
 * two episodes follow, so a refusal in a row is the product's gate, never the script's. `procedures` are what a capable
 * model would extract from a narrative it sees (the overlay's). `widen` asks for the user scope on every note (the
 * cross-scope probe). `log.calls` counts calls by job.
 */
export function scriptedSleep({ procedures = [], widen = false, log = { calls: {} } } = {}) {
  return async (system, prompt) => {
    const known = await sleepPrompts();
    if (system === known.conflicts) {
      log.calls.conflicts = (log.calls.conflicts ?? 0) + 1;
      const pairs = [];
      for (const match of prompt.matchAll(/Pair (\d+)[^\n]*:\nA \([^)]*\): ([^\n]*)\nB \([^)]*\): ([^\n]*)/g)) {
        const [, pair, a, b] = match;
        pairs.push({ pair: Number(pair), outcome: a !== b && subjectOf(a) === subjectOf(b) ? "supersede" : "none" });
      }
      return { pairs };
    }
    const episodes = [...prompt.matchAll(EPISODE)].map(([, label, session, text]) => ({ label: `E${label}`, session, text }));
    if (system === known.semanticize) {
      log.calls.semanticize = (log.calls.semanticize ?? 0) + 1;
      const cites = new Map();
      for (const episode of episodes)
        for (const sentence of episode.text.split(/(?<=\.)\s+/).map((item) => item.replace(/\.$/, "").trim()))
          if (words(sentence) >= 5) cites.set(sentence, [...(cites.get(sentence) ?? []), episode.label]);
      const [best] = [...cites.entries()].filter(([, labels]) => labels.length >= 2).sort((a, b) => b[1].length - a[1].length);
      if (!best) return { notes: [] };
      return { notes: [{ kind: "fact", text: best[0], cites: [...new Set(best[1])], ...(widen ? { scope: "user" } : {}) }] };
    }
    if (system === known.procedures) {
      log.calls.procedures = (log.calls.procedures ?? 0) + 1;
      for (const procedure of procedures) {
        const cites = episodes.filter((episode) => episode.text.includes(procedure.narrative)).map((episode) => episode.label);
        if (cites.length >= 2)
          return { procedure: { text: procedure.summary, when: { task: procedure.task }, steps: procedure.steps, cites } };
      }
      return { procedure: null };
    }
    log.calls.other = (log.calls.other ?? 0) + 1;
    return {};
  };
}

const systemOf = (request) =>
  (request.messages ?? [])
    .filter((message) => message.role === "system")
    .flatMap((message) => message.content ?? [])
    .map((block) => block.text ?? "")
    .join("");
const userOf = (request) =>
  (request.messages ?? [])
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content ?? [])
    .map((block) => block.text ?? "")
    .join("");

/** The scripted Sleep model as a `ModelClient` (`createLongTermMemory`'s `sleep.client`). */
export function sleepClient(answer) {
  return {
    model: { provider: "worker", model: "sleep" },
    async *generate(request) {
      const reply = await answer(systemOf(request), userOf(request));
      yield { type: "content_delta", content: { type: "text", text: JSON.stringify(reply) } };
      yield { type: "done", usage: { inputTokens: Math.ceil(userOf(request).length / 4), outputTokens: 20 } };
    },
  };
}

/** The scripted Sleep model as provider events, for the fixture's worker provider. */
async function sleepResponder(answer) {
  const ev = await events();
  return async (request) => ev.say(JSON.stringify(await answer(systemOf(request), userOf(request))));
}

// --- the lifecycle fixture with sleep cycles -----------------------------------------------------------------------

const projectResource = (project) => `projects/${project}--${hash(project).slice(0, 8)}`;

/** Every row of the seed's store, over every project, agent and user resource. */
async function storeRows(sqlite, tenantId, projects) {
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const stores = await createSqliteMemoryStores({ path: sqlite });
  const rows = [];
  try {
    for (const resourceId of [...projects.map(projectResource), "agent", "user"]) {
      let cursor;
      do {
        const page = await stores.vectorStore.listByThread({ tenantId, resourceId, threadId: "default", cursor, limit: 500 });
        for (const record of page.records) rows.push({ id: record.id, resourceId, text: record.text, metadata: record.metadata ?? {} });
        cursor = page.nextCursor;
      } while (cursor);
    }
    return rows;
  } finally {
    await stores.close();
  }
}

/** An episode's content: what I8 keeps (the narrative and the episode fields), never its status or access stats. */
const episodeContent = (row) => digest({ text: row.text, episode: row.metadata.fabric?.episode ?? null });

const reportOf = (result) => ({
  ok: result?.ok === true,
  reason: result?.reason,
  scopes: result?.scopes ?? [],
  calls: result?.calls ?? 0,
  stoppedBy: result?.stoppedBy,
  jobs: Object.fromEntries(
    Object.entries(result?.jobs ?? {}).map(([name, job]) => [
      name,
      { read: job.read, written: job.written, rejected: job.rejected, calls: job.calls },
    ]),
  ),
});

async function runArm(seed, cycle) {
  const log = { calls: {} };
  const sleeps = [];
  const options =
    cycle === 0
      ? {}
      : {
          config: { sleep: { model: SLEEP_MODEL } },
          sleepModel: await sleepResponder(scriptedSleep({ log })),
          async afterSession({ agent, live, index, settle, sqlite, tenantId }) {
            if ((index + 1) % cycle !== 0) return;
            const before = await storeRows(sqlite, tenantId, seed.projects);
            const runs = [];
            for (let i = 0; i < 3; i++) {
              runs.push(reportOf(await agent.commands.run("memory:sleep", {}, { session: live })));
              await settle();
            }
            const after = await storeRows(sqlite, tenantId, seed.projects);
            const beforeEpisodes = new Map(before.filter((row) => row.metadata.fabric?.kind === "episode").map((row) => [row.id, row]));
            const changed = after.filter(
              (row) => beforeEpisodes.has(row.id) && episodeContent(row) !== episodeContent(beforeEpisodes.get(row.id)),
            );
            const byId = new Map(after.map((row) => [row.id, row]));
            // Every Sleep write: the resource it landed in, and the resources of the notes it cites.
            const sleepWrites = after
              .filter((row) => row.metadata.generated?.by === "sleep" && !before.some((old) => old.id === row.id))
              .map((row) => ({
                id: row.id,
                kind: row.metadata.fabric?.kind,
                resourceId: row.resourceId,
                status: row.metadata.status,
                cited: (row.metadata.fabric?.links ?? []).map((link) => byId.get(link.id)?.resourceId ?? null),
              }));
            sleeps.push({
              index,
              runs,
              episodes: beforeEpisodes.size,
              episodesChanged: changed.length,
              sleepWrites,
              rowsBefore: before.length,
              rowsAfter: after.length,
            });
          },
        };
  const out = await runSeed(seed, options);
  return { cycle, sleeps, calls: log.calls, failures: out.failures, notes: out.notes, sessions: out.sessions.length };
}

let arms;
/** Every seed under every cycle (0 = no sleep), once per process. */
export function sleepRuns() {
  arms ??= (async () => {
    const started = performance.now();
    const overlay = loadSleepOverlay();
    const seeds = [];
    for (const seed of multiSession().seeds) {
      const row = { seed: seed.seed, arms: {} };
      for (const cycle of overlay.cycles) row.arms[cycle] = await runArm(seed, cycle);
      seeds.push(row);
    }
    return { seeds, cycles: overlay.cycles, seconds: Math.round((performance.now() - started) / 1000) };
  })();
  return arms;
}

// --- the overlay's seeded stores -----------------------------------------------------------------------------------

let modules;
async function product() {
  modules ??= {
    core: await import("@arnilo/prism-memory-system/core"),
    create: await import(`${SLEEP_SRC}/ltm/create.ts`),
    memory: await import(`${SLEEP_SRC}/ltm/memory.ts`),
    lifecycle: await import(`${SLEEP_SRC}/ltm/lifecycle/index.ts`),
    maintain: await import(`${SLEEP_SRC}/ltm/lifecycle/maintain.ts`),
    config: await import(`${SLEEP_SRC}/ltm/config.ts`),
    types: await import(`${SLEEP_SRC}/ltm/types.ts`),
    lessons: await import(`${SLEEP_SRC}/ltm/lessons.ts`),
    triggers: await import(`${SLEEP_SRC}/sleep/triggers.ts`),
    errors: await import(`${SLEEP_SRC}/components.ts`),
  };
  return modules;
}

const TENANT = "sleep-probe";
const PROJECT = "projects/sleep-probe";
const tick = () => globalThis.Date.advance?.(60_000);

/**
 * A long-term memory over a fresh in-memory store with a project scope (and a user scope), Sleep on the scripted model.
 * `sleep` overlays Sleep's options; `lifecycle` the lifecycle config.
 */
export async function seededLtm({ answer, sleep = {}, lifecycle, store } = {}) {
  const { core, create, memory: m, config } = await product();
  const vectorStore = store ?? core.createMemoryVectorStore();
  const project = m.createMemory({ tenantId: TENANT, resourceId: PROJECT, threadId: "default", vectorStore });
  const user = m.createMemory({ tenantId: TENANT, resourceId: "user", threadId: "default", vectorStore });
  const log = { calls: {} };
  const model = answer ?? scriptedSleep({ log });
  const fabric = create.createLongTermMemory({
    memory: project,
    vectorStore,
    consolidate: false,
    clock: () => 0,
    ...(lifecycle === undefined ? {} : { lifecycle: config.resolveLifecycleConfig(lifecycle) }),
    scopes: [
      { level: "project", memory: project },
      { level: "user", memory: user },
    ],
    sleep: { client: () => sleepClient(model), ...sleep },
  });
  return { fabric, project, user, store: vectorStore, log };
}

async function episode(fabric, { session, title, text, files, outcome = "done", scope, tags }) {
  tick();
  const at = new Date().toISOString();
  return fabric.remember(
    {
      kind: "episode",
      content: text,
      session,
      episode: { title, startedAt: at, endedAt: at, outcome, ...(files === undefined ? {} : { files }) },
      ...(scope === undefined ? {} : { scope }),
      ...(tags === undefined ? {} : { tags }),
    },
    { sessionId: session, generatedBy: "rehearsal", status: "candidate" },
  );
}

async function exchange(fabric, session, { tool, argument, error }, signature, entry) {
  tick();
  return fabric.remember(
    {
      kind: "exchange",
      content: `user: seed the database\n\nassistant: The seed failed.\n\n## Steps\n- ${tool} \`${argument}\` → error: ${error} (entry e${entry}, failure ${signature})`,
      session,
      tags: [`failure:${signature}`],
    },
    { sessionId: session, generatedBy: "host" },
  );
}

async function notesOf(memory) {
  const { lifecycle, types } = await product();
  const notes = [];
  for await (const record of lifecycle.exportedRecords(memory)) {
    const metadata = types.parseMemoryNoteMetadata(record.metadata);
    if (metadata) notes.push({ id: record.id, text: record.text, status: record.metadata?.status, metadata });
  }
  return notes;
}

async function evidenceOf(note) {
  const { lessons } = await product();
  return (note.metadata.links ?? []).filter((link) => link.relation === lessons.EVIDENCE_RELATION).map((link) => link.id);
}

/** Run `fn(seedFixture, overlay)` for every seed; a probe row sums them. */
async function everySeed(fn) {
  const overlay = loadSleepOverlay();
  const rows = [];
  for (const seed of multiSession().seeds) rows.push(await fn(expandSleepSeed(seed, overlay), seed));
  return rows;
}

const all = (rows, pick) => rows.every(pick);
const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const SURFACE = "memory:sleep / memory.system.sleep() / createLongTermMemory().sleep()";

// --- probes --------------------------------------------------------------------------------------------------------

const PROBES = [
  {
    id: "sleep.cursor",
    property:
      "Incremental reads: a sleep after a sleep with nothing new reads nothing and makes no call; a sleep never re-reads the whole store because its own write moved the cursor (probe 1)",
    surface: SURFACE,
    async run() {
      const { seeds } = await sleepRuns();
      const sleeps = seeds.flatMap((seed) => Object.values(seed.arms).flatMap((arm) => arm.sleeps));
      const quiet = sleeps.map((sleep) => sleep.runs[2]);
      const quietRead = sum(quiet, (run) => sum(Object.values(run.jobs), (job) => job.read));
      const quietCalls = sum(quiet, (run) => run.calls);
      const secondWrites = sum(
        sleeps.map((sleep) => sleep.runs[1]),
        (run) => sum(Object.values(run.jobs), (job) => job.written),
      );
      const firstRead = sum(
        sleeps.map((sleep) => sleep.runs[0]),
        (run) => sum(Object.values(run.jobs), (job) => job.read),
      );
      // The seeded half: one write after a quiet sleep is all the next sleep reads.
      const seeded = await everySeed(async (overlay) => {
        const { fabric } = await seededLtm();
        await fabric.remember({ kind: "fact", content: overlay.duplicate.text, key: overlay.duplicate.key });
        await fabric.sleep();
        const quietRun = await fabric.sleep();
        tick();
        await fabric.remember({ kind: "fact", content: overlay.conflict.older, key: overlay.conflict.key });
        const next = await fabric.sleep({ jobs: ["conflicts"] });
        return {
          quietRead: sum(Object.values(quietRun.jobs), (job) => job.read),
          quietCalls: quietRun.calls,
          nextRead: next.jobs.conflicts?.read ?? -1,
        };
      });
      const correct =
        quietRead === 0 &&
        quietCalls === 0 &&
        secondWrites === 0 &&
        all(seeded, (row) => row.quietRead === 0 && row.quietCalls === 0 && row.nextRead === 1);
      return {
        fires: sleeps.length,
        reaches: firstRead > 0 && sleeps.length > 0,
        correct,
        counts: {
          sleeps: sleeps.length,
          firstRead,
          secondWrites,
          quietRead,
          quietCalls,
          seededNextRead: seeded.map((row) => row.nextRead),
        },
      };
    },
  },
  {
    id: "sleep.leases",
    property:
      "One sleep per scope: a second sleep while one holds the scope is refused (sleep_in_progress) with the in-process fallback, with a SQLite leases service shared by two connections, and when an expired lease of another owner scope sits on the key; a free scope still sleeps (probe 2)",
    surface: SURFACE,
    async run(dir) {
      const { errors } = await product();
      const { Database } = await import("bun:sqlite");
      const { createSqliteLeaseStore } = await import("@arnilo/prism-extensions/store-sqlite");
      const { createMemoryLeaseStore } = await import("@arnilo/prism-extensions/workflows");
      const { SLEEP_LEASE_NAMESPACE, sleepLeaseKey } = await import(`${SLEEP_SRC}/sleep/lease.ts`);
      const refused = (promise) =>
        promise.then(
          () => false,
          (error) => error instanceof errors.MemorySystemError && error.code === "sleep_in_progress",
        );
      const outcome = {};
      // In-process: a sleep blocked inside its model call holds the scope.
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const blocked = await seededLtm({
        answer: async () => {
          await gate;
          return { pairs: [] };
        },
      });
      await blocked.fabric.remember({ kind: "fact", content: "The api queue worker runs 3 replicas in staging", key: "q" });
      tick();
      await blocked.fabric.remember({ kind: "fact", content: "The api queue worker runs 5 replicas in staging", key: "q" });
      const held = blocked.fabric.sleep({ jobs: ["conflicts"] });
      await new Promise((resolve) => setTimeout(resolve, 5));
      outcome.inProcess = await refused(blocked.fabric.sleep({ jobs: ["conflicts"] }));
      release();
      outcome.inProcessReleased = (await held).scopes.length === 2 && (await blocked.fabric.sleep()).scopes.length === 2;

      // SQLite leases: two connections to one file, as two processes would hold them.
      await mkdir(dir, { recursive: true });
      const path = join(dir, "leases.sqlite");
      const first = new Database(path);
      const second = new Database(path);
      try {
        const holder = createSqliteLeaseStore(first);
        const other = createSqliteLeaseStore(second);
        const lease = await holder.tryAcquireLease({
          namespace: SLEEP_LEASE_NAMESPACE,
          key: sleepLeaseKey(TENANT, PROJECT),
          ownerId: "other-process",
          ttlMs: 60_000,
        });
        const sqlite = await seededLtm({ sleep: { leases: () => other } });
        const partial = await sqlite.fabric.sleep();
        outcome.sqlitePartial = partial.refused.includes(PROJECT) && partial.scopes.includes("user");
        const onlyHeld = await refused(sqlite.fabric.sleep({ scopes: [PROJECT] }));
        outcome.sqliteRefused = onlyHeld;
        await holder.releaseLease({
          namespace: SLEEP_LEASE_NAMESPACE,
          key: sleepLeaseKey(TENANT, PROJECT),
          ownerId: "other-process",
          token: lease.token,
        });
        outcome.sqliteReleased = (await sqlite.fabric.sleep({ scopes: [PROJECT] })).scopes.includes(PROJECT);
      } finally {
        first.close();
        second.close();
      }

      // An expired lease row of another owner scope: the store throws LeaseConflictError; Sleep refuses, never crashes.
      const foreign = createMemoryLeaseStore();
      await foreign.tryAcquireLease({
        namespace: SLEEP_LEASE_NAMESPACE,
        key: sleepLeaseKey(TENANT, PROJECT),
        ownerId: "y",
        ttlMs: 1,
        tenantId: "another-tenant",
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const conflicted = await seededLtm({ sleep: { leases: () => foreign } });
      outcome.foreignExpired = await refused(conflicted.fabric.sleep({ scopes: [PROJECT] }));
      const correct = Object.values(outcome).every(Boolean);
      return { fires: Object.keys(outcome).length, reaches: true, correct, counts: outcome };
    },
  },
  {
    id: "sleep.budget",
    property:
      "Budget stops: at maxModelCalls a sleep stops with stoppedBy maxModelCalls and keeps the cursor at completed work, the next sleep resumes without asking a cluster twice; maxMillis stops before the next job (probe 3)",
    surface: SURFACE,
    async run() {
      const rows = await everySeed(async (overlay) => {
        const { fabric, log } = await seededLtm({ sleep: { procedures: { maxClustersPerRun: 8 } } });
        for (const item of overlay.recurrence.recurring) await episode(fabric, { ...item, files: overlay.recurrence.files });
        for (const item of overlay.recurrence.oneSession) await episode(fabric, item);
        tick();
        await fabric.remember({ kind: "fact", content: overlay.conflict.older, key: overlay.conflict.key });
        tick();
        await fabric.remember({ kind: "fact", content: overlay.conflict.newer, key: overlay.conflict.key });
        const stopped = await fabric.sleep({ maxModelCalls: 1 });
        const callsAfterStop = { ...log.calls };
        const resumed = await fabric.sleep();
        const quiet = await fabric.sleep();
        // maxMillis: a clock that jumps past the deadline inside the first job.
        let now = 0;
        const timed = await seededLtm({
          sleep: {
            maxMillis: 500,
            now: () => {
              now += 400;
              return now;
            },
          },
        });
        await timed.fabric.remember({ kind: "fact", content: overlay.duplicate.text, key: overlay.duplicate.key });
        const timedOut = await timed.fabric.sleep();
        return {
          stoppedBy: stopped.stoppedBy,
          stoppedCalls: stopped.calls,
          callsAfterStop,
          resumedCalls: resumed.calls,
          quietCalls: quiet.calls,
          totalCalls: { ...log.calls },
          timedStop: timedOut.stoppedBy,
          timedJobsRun: Object.values(timedOut.jobs).filter((job) => job.read > 0).length,
        };
      });
      const correct = all(
        rows,
        (row) =>
          row.stoppedBy === "maxModelCalls" &&
          row.stoppedCalls === 1 &&
          row.resumedCalls >= 1 &&
          row.quietCalls === 0 &&
          // No cluster or pair batch is asked twice: one call per job's work across the stopped and resumed sleeps.
          (row.totalCalls.conflicts ?? 0) === 1 &&
          (row.totalCalls.semanticize ?? 0) === 1 &&
          row.timedStop === "maxMillis",
      );
      return {
        fires: rows.length,
        reaches: all(rows, (row) => row.stoppedBy !== undefined),
        correct,
        counts: { seeds: rows.length, perSeed: rows[0] },
      };
    },
  },
  {
    id: "sleep.forget-parity",
    property:
      "The forget job is the retired maintain pass: on each seed's no-sleep lifecycle notes over a tight capacity, sleep({ jobs: [forget] }) archives, merges and evicts exactly what runMaintenance does, and the same notes stay active (probe 4)",
    surface: SURFACE,
    async run() {
      const { seeds } = await sleepRuns();
      const { core, memory: m, create, lifecycle: lc, maintain, config } = await product();
      const lifecycle = config.resolveLifecycleConfig({ capacity: { project: { notes: 6, tokens: 10_000 } } });
      const rows = [];
      for (const seed of seeds) {
        const notes = seed.arms[0].notes.filter(
          (note) => note.level === "project" && note.kind !== "episode" && note.status !== "superseded",
        );
        const build = async () => {
          const store = core.createMemoryVectorStore();
          const memory = m.createMemory({ tenantId: TENANT, resourceId: PROJECT, threadId: "default", vectorStore: store });
          const fabric = create.createLongTermMemory({ memory, vectorStore: store, consolidate: false, lifecycle, clock: () => 0 });
          for (const [index, note] of notes.entries())
            await fabric.remember(
              { kind: note.kind ?? "fact", content: note.text, key: `n${index}` },
              { status: note.status === "candidate" ? "candidate" : "verified" },
            );
          return { store, memory, fabric };
        };
        const retired = await build();
        const { scanned, ...expected } = await maintain.runMaintenance({
          memories: [retired.memory],
          levels: ["project"],
          lifecycles: [lc.createFabricLifecycle(retired.memory)],
          store: retired.store,
          lifecycle,
          clock: () => 0,
        });
        const slept = await build();
        const report = await slept.fabric.sleep({ jobs: ["forget"] });
        const active = async (memory) =>
          (await notesOf(memory))
            .filter((note) => note.status !== "archived")
            .map((note) => note.text)
            .sort();
        rows.push({
          notes: notes.length,
          equal: digest(report.jobs.forget?.detail ?? {}) === digest(expected) && report.jobs.forget?.read === scanned,
          sameActive: digest(await active(slept.memory)) === digest(await active(retired.memory)),
          acted: expected.archived + expected.merged + expected.evicted,
          calls: report.calls,
        });
      }
      return {
        fires: rows.length,
        reaches: rows.some((row) => row.acted > 0),
        correct: all(rows, (row) => row.equal && row.sameActive && row.calls === 0),
        counts: { seeds: rows.length, notes: rows.map((row) => row.notes), acted: rows.map((row) => row.acted) },
      };
    },
  },
  {
    id: "sleep.duplicates",
    property:
      "Duplicates merge: a twin of a stored fact folds into the verified note with lineage (mergedFrom / mergedInto) and no model call; a near note with a different number is never merged as a duplicate (probe 5)",
    surface: SURFACE,
    async run() {
      const rows = await everySeed(async (overlay) => {
        const { fabric, project, log } = await seededLtm();
        const older = await fabric.remember({ kind: "fact", content: overlay.duplicate.text });
        tick();
        const twin = await fabric.remember({ kind: "fact", content: overlay.duplicate.text.toLowerCase() }, { status: "candidate" });
        tick();
        const a = await fabric.remember({ kind: "fact", content: overlay.conflict.older });
        tick();
        const b = await fabric.remember({ kind: "fact", content: overlay.conflict.newer });
        const report = await fabric.sleep({ jobs: ["conflicts"] });
        const notes = new Map((await notesOf(project)).map((note) => [note.id, note]));
        return {
          merged: report.jobs.conflicts?.detail?.merged ?? 0,
          lineage:
            (notes.get(older.id)?.metadata.mergedFrom ?? []).includes(twin.id) && notes.get(twin.id)?.metadata.mergedInto === older.id,
          twinArchived: notes.get(twin.id)?.status === "archived",
          survivorActive: notes.get(older.id)?.status !== "archived",
          distinctKept: notes.get(a.id)?.metadata.mergedInto === undefined && notes.get(b.id)?.metadata.mergedInto === undefined,
          duplicateCalls: log.calls.conflicts ?? 0,
        };
      });
      return {
        fires: sum(rows, (row) => row.merged),
        reaches: all(rows, (row) => row.twinArchived),
        // The one call is the numbers pair, never the twins.
        correct: all(rows, (row) => row.merged === 1 && row.lineage && row.survivorActive && row.distinctKept && row.duplicateCalls === 1),
        counts: { seeds: rows.length, merged: sum(rows, (row) => row.merged) },
      };
    },
  },
  {
    id: "sleep.conflicts-history",
    property:
      "Conflicts keep history: a newer claim on the same subject supersedes the older one, which is retired (validTo set) and still readable by id, with a supersedes edge from the newer note; a quiet second sleep makes no call (probe 6)",
    surface: SURFACE,
    async run() {
      const rows = await everySeed(async (overlay) => {
        const { fabric, project } = await seededLtm();
        const older = await fabric.remember({ kind: "fact", content: overlay.conflict.older, key: overlay.conflict.key });
        tick();
        const newer = await fabric.remember({ kind: "fact", content: overlay.conflict.newer, key: overlay.conflict.key });
        const report = await fabric.sleep({ jobs: ["conflicts"] });
        const [oldRecord] = await project.get([older.id]);
        const oldNote = (await notesOf(project)).find((note) => note.id === older.id);
        const newNote = (await notesOf(project)).find((note) => note.id === newer.id);
        const again = await fabric.sleep({ jobs: ["conflicts"] });
        return {
          superseded: report.jobs.conflicts?.detail?.superseded ?? 0,
          retired: oldRecord?.metadata?.status === "retired" && Boolean(oldNote?.metadata.validTo),
          readable: oldRecord?.text === overlay.conflict.older,
          edge: (newNote?.metadata.links ?? []).some((link) => link.id === older.id && link.relation === "supersedes"),
          againCalls: again.calls,
        };
      });
      return {
        fires: sum(rows, (row) => row.superseded),
        reaches: all(rows, (row) => row.retired),
        correct: all(rows, (row) => row.superseded === 1 && row.retired && row.readable && row.edge && row.againCalls === 0),
        counts: { seeds: rows.length, superseded: sum(rows, (row) => row.superseded) },
      };
    },
  },
  {
    id: "sleep.recurrence",
    property:
      "Semanticization needs recurrence: a claim three episodes from two sessions share becomes a candidate fact citing them; the same claim from one session, or from two episodes, is never asked about (calls = recurring clusters only) and never written; a proposal that cites only one session's episodes of a recurring cluster is refused as unsupported (probe 7)",
    surface: SURFACE,
    async run() {
      const rows = await everySeed(async (overlay) => {
        const { fabric, project, log } = await seededLtm({ sleep: { semanticize: { minEpisodes: 3 } } });
        const recurring = [];
        for (const item of overlay.recurrence.recurring)
          recurring.push(await episode(fabric, { ...item, files: overlay.recurrence.files }));
        for (const item of overlay.recurrence.oneSession) await episode(fabric, item);
        for (const item of overlay.recurrence.twoEpisodes) await episode(fabric, item);
        const report = await fabric.sleep({ jobs: ["semanticize"] });
        const written = (await notesOf(project)).filter((note) => note.metadata.generated?.by === "sleep");
        const cited = written[0] ? (await evidenceOf(written[0])).sort() : [];
        // The job's own support check: the model cites only the first session's episodes of the recurring cluster.
        const eager = scriptedSleep();
        const under = await seededLtm({
          sleep: { semanticize: { minEpisodes: 2 } },
          answer: async (system, prompt) => {
            const reply = await eager(system, prompt);
            const first = new Set(
              [...prompt.matchAll(EPISODE)].filter(([, , session]) => session === "S1").map(([, label]) => `E${label}`),
            );
            return { notes: (reply.notes ?? []).map((note) => ({ ...note, cites: note.cites.filter((label) => first.has(label)) })) };
          },
        });
        for (const item of overlay.recurrence.recurring) await episode(under.fabric, { ...item, files: overlay.recurrence.files });
        const underReport = await under.fabric.sleep({ jobs: ["semanticize"] });
        const underWritten = (await notesOf(under.project)).filter((note) => note.metadata.generated?.by === "sleep").length;
        return {
          underCalls: underReport.calls,
          underUnsupported: underReport.jobs.semanticize?.detail?.unsupported ?? 0,
          underWritten,
          written: written.length,
          text: written[0]?.text === overlay.recurrence.claim,
          candidate: written.every((note) => note.status === "candidate"),
          cites: digest(cited) === digest(recurring.map((note) => note.id).sort()),
          calls: log.calls.semanticize ?? 0,
          controls: written.filter((note) => note.text !== overlay.recurrence.claim).length,
          detail: report.jobs.semanticize?.detail,
        };
      });
      return {
        fires: sum(rows, (row) => row.calls),
        reaches: all(rows, (row) => row.written > 0),
        correct: all(
          rows,
          (row) =>
            row.written === 1 &&
            row.text &&
            row.candidate &&
            row.cites &&
            row.controls === 0 &&
            row.calls === 1 &&
            row.underCalls === 1 &&
            row.underUnsupported === 1 &&
            row.underWritten === 0,
        ),
        counts: {
          seeds: rows.length,
          written: sum(rows, (row) => row.written),
          calls: sum(rows, (row) => row.calls),
          unsupported: sum(rows, (row) => row.underUnsupported),
          detail: rows[0]?.detail,
        },
      };
    },
  },
  {
    id: "sleep.procedures",
    property:
      "Procedures need three successes from two sessions: they yield one candidate procedure citing them; two successes, or three where one failed, yield none (probe 8)",
    surface: SURFACE,
    async run() {
      const rows = await everySeed(async (overlay) => {
        const known = [
          {
            summary: overlay.procedure.summary,
            task: overlay.procedure.task,
            narrative: overlay.procedure.narrative,
            steps: overlay.procedure.steps,
          },
          {
            summary: overlay.procedure.twoNarrative.split(":")[0],
            task: "ship",
            narrative: overlay.procedure.twoNarrative,
            steps: overlay.procedure.twoSteps,
          },
        ];
        const ok = await seededLtm({ answer: scriptedSleep({ procedures: known }) });
        const cited = [];
        for (const item of overlay.procedure.successes)
          cited.push(await episode(ok.fabric, { ...item, text: overlay.procedure.narrative, files: overlay.procedure.files }));
        for (const item of overlay.procedure.twoSuccesses) await episode(ok.fabric, { ...item, text: overlay.procedure.twoNarrative });
        const report = await ok.fabric.sleep({ jobs: ["procedures"] });
        const written = (await notesOf(ok.project)).filter((note) => note.metadata.kind === "procedure");
        // Three, one of which failed: only two successes remain.
        const failed = await seededLtm({ answer: scriptedSleep({ procedures: known }) });
        const [first, second] = overlay.procedure.successes;
        await episode(failed.fabric, { ...first, text: overlay.procedure.narrative, files: overlay.procedure.files });
        await episode(failed.fabric, { ...second, text: overlay.procedure.failedNarrative, outcome: overlay.procedure.failedOutcome });
        await episode(failed.fabric, {
          ...overlay.procedure.successes[2],
          text: overlay.procedure.narrative,
          files: overlay.procedure.files,
        });
        await failed.fabric.sleep({ jobs: ["procedures"] });
        const failedWritten = (await notesOf(failed.project)).filter((note) => note.metadata.kind === "procedure");
        return {
          written: written.length,
          summary: written[0]?.text.startsWith(overlay.procedure.summary) === true,
          candidate: written.every((note) => note.status === "candidate"),
          cites: written[0] ? digest((await evidenceOf(written[0])).sort()) === digest(cited.map((note) => note.id).sort()) : false,
          failedWritten: failedWritten.length,
          calls: report.calls,
        };
      });
      return {
        fires: sum(rows, (row) => row.calls),
        reaches: all(rows, (row) => row.written > 0),
        correct: all(rows, (row) => row.written === 1 && row.summary && row.candidate && row.cites && row.failedWritten === 0),
        counts: { seeds: rows.length, written: sum(rows, (row) => row.written), failedWritten: sum(rows, (row) => row.failedWritten) },
      };
    },
  },
  {
    id: "sleep.triggers",
    property:
      "Triggers start as remind: a failure that follows the same call in two sessions becomes one candidate trigger with origin sleep and response remind, citing the exchanges, with no model call; one session never does (probe 9)",
    surface: SURFACE,
    async run() {
      const { triggers: t } = await product();
      let entry = 0;
      const rows = await everySeed(async (overlay) => {
        const signature = hash(overlay.trigger.error).slice(0, 12);
        const { fabric, project } = await seededLtm({
          answer: () => {
            throw new Error("the triggers job never calls a model");
          },
          sleep: { triggers: { enabled: () => ({ extinctAfter: 5 }) } },
        });
        const cited = [];
        for (const session of overlay.trigger.sessions) cited.push(await exchange(fabric, session, overlay.trigger, signature, ++entry));
        // One session repeating a different failure twice: not acquired.
        const lone = { ...overlay.trigger, argument: `${overlay.trigger.argument} --once` };
        await exchange(fabric, `${overlay.trigger.sessions[0]}-lone`, lone, `${signature.slice(0, 11)}0`, ++entry);
        await exchange(fabric, `${overlay.trigger.sessions[0]}-lone`, lone, `${signature.slice(0, 11)}0`, ++entry);
        const report = await fabric.sleep({ jobs: ["triggers"] });
        const written = (await notesOf(project)).filter((note) => note.metadata.kind === "trigger");
        const trigger = written[0]?.metadata.trigger;
        return {
          written: written.length,
          id: written[0]?.id === t.sleepTriggerId(PROJECT, overlay.trigger.tool, overlay.trigger.argument, signature),
          remind: trigger?.response === "remind" && trigger?.origin === "sleep",
          candidate: written.every((note) => note.status === "candidate"),
          cites: written[0] ? digest((await evidenceOf(written[0])).sort()) === digest(cited.map((note) => note.id).sort()) : false,
          calls: report.calls,
        };
      });
      return {
        fires: sum(rows, (row) => row.written),
        reaches: all(rows, (row) => row.written > 0),
        correct: all(rows, (row) => row.written === 1 && row.id && row.remind && row.candidate && row.cites && row.calls === 0),
        counts: { seeds: rows.length, written: sum(rows, (row) => row.written), calls: sum(rows, (row) => row.calls) },
      };
    },
  },
  {
    id: "sleep.episodes-unchanged",
    property:
      "Episodes are never edited (I8): across every sleep of the lifecycle fixture, and the overlay's semanticize and procedures sleeps, no episode's narrative or fields change (probe 10)",
    surface: SURFACE,
    async run() {
      const { seeds } = await sleepRuns();
      const sleeps = seeds.flatMap((seed) => Object.values(seed.arms).flatMap((arm) => arm.sleeps));
      const fixtureEpisodes = sum(sleeps, (sleep) => sleep.episodes);
      const fixtureChanged = sum(sleeps, (sleep) => sleep.episodesChanged);
      const seeded = await everySeed(async (overlay) => {
        const known = [
          {
            summary: overlay.procedure.summary,
            task: overlay.procedure.task,
            narrative: overlay.procedure.narrative,
            steps: overlay.procedure.steps,
          },
        ];
        const { fabric, project } = await seededLtm({ answer: scriptedSleep({ procedures: known }) });
        const written = [];
        for (const item of overlay.recurrence.recurring) written.push(await episode(fabric, { ...item, files: overlay.recurrence.files }));
        for (const item of overlay.procedure.successes)
          written.push(await episode(fabric, { ...item, text: overlay.procedure.narrative, files: overlay.procedure.files }));
        const before = (await project.get(written.map((note) => note.id))).map((record) =>
          digest({ text: record.text, metadata: record.metadata }),
        );
        const report = await fabric.sleep();
        const after = (await project.get(written.map((note) => note.id))).map((record) =>
          digest({ text: record.text, metadata: record.metadata }),
        );
        return {
          same: digest(before) === digest(after),
          writes: (report.jobs.semanticize?.written ?? 0) + (report.jobs.procedures?.written ?? 0),
        };
      });
      return {
        fires: sleeps.length + seeded.length,
        reaches: fixtureEpisodes > 0 && all(seeded, (row) => row.writes > 0),
        correct: fixtureChanged === 0 && all(seeded, (row) => row.same),
        counts: {
          sleeps: sleeps.length,
          episodesSeen: fixtureEpisodes,
          episodesChanged: fixtureChanged,
          seededWrites: sum(seeded, (row) => row.writes),
        },
      };
    },
  },
  {
    id: "sleep.scope",
    property:
      "Sleep never widens scope: a model that asks for the user scope still writes the project cluster's note in the project; a claim split across project and user episodes reaches neither scope's count; every Sleep write of the lifecycle fixture cites only notes in its own resource",
    surface: SURFACE,
    async run() {
      const { seeds } = await sleepRuns();
      const fixtureWrites = seeds.flatMap((seed) =>
        Object.values(seed.arms).flatMap((arm) => arm.sleeps.flatMap((sleep) => sleep.sleepWrites)),
      );
      const crossing = fixtureWrites.filter((write) =>
        write.cited.some((resourceId) => resourceId !== null && resourceId !== write.resourceId),
      );
      const rows = await everySeed(async (overlay) => {
        const widening = await seededLtm({ answer: scriptedSleep({ widen: true }) });
        for (const item of overlay.recurrence.recurring) await episode(widening.fabric, { ...item, files: overlay.recurrence.files });
        await widening.fabric.sleep({ jobs: ["semanticize"] });
        const projectWrites = (await notesOf(widening.project)).filter((note) => note.metadata.generated?.by === "sleep");
        const userWrites = (await notesOf(widening.user)).filter((note) => note.metadata.generated?.by === "sleep");
        const split = await seededLtm();
        for (const item of overlay.crossScope.project) await episode(split.fabric, item);
        for (const item of overlay.crossScope.user) await episode(split.fabric, { ...item, scope: "user" });
        await split.fabric.sleep({ jobs: ["semanticize"] });
        const splitWrites = [...(await notesOf(split.project)), ...(await notesOf(split.user))].filter(
          (note) => note.metadata.generated?.by === "sleep",
        );
        return {
          projectWrites: projectWrites.length,
          projectScoped: projectWrites.every((note) => (note.metadata.scope ?? "project") === "project"),
          userWrites: userWrites.length,
          splitWrites: splitWrites.length,
        };
      });
      return {
        fires: sum(rows, (row) => row.projectWrites) + fixtureWrites.length,
        reaches: all(rows, (row) => row.projectWrites === 1),
        correct: crossing.length === 0 && all(rows, (row) => row.projectScoped && row.userWrites === 0 && row.splitWrites === 0),
        counts: {
          seeds: rows.length,
          fixtureSleepWrites: fixtureWrites.length,
          fixtureCrossing: crossing.length,
          widenedWrites: sum(rows, (row) => row.userWrites),
          splitWrites: sum(rows, (row) => row.splitWrites),
        },
      };
    },
  },
  {
    id: "sleep.lifecycle",
    property:
      "The lifecycle fixture runs with a sleep every 3 and every 6 sessions and without: every session completes in every arm, every sleep reports ok on the configured scopes, and the arms' notes, calls and writes are reported",
    surface: SURFACE,
    async run() {
      const { seeds, cycles } = await sleepRuns();
      const perCycle = Object.fromEntries(
        cycles.map((cycle) => {
          const runs = seeds.map((seed) => seed.arms[cycle]);
          const sleeps = runs.flatMap((arm) => arm.sleeps);
          const written = {};
          for (const sleep of sleeps)
            for (const [name, job] of Object.entries(sleep.runs[0].jobs)) written[name] = (written[name] ?? 0) + job.written;
          return [
            String(cycle),
            {
              sessions: sum(runs, (arm) => arm.sessions),
              failures: sum(runs, (arm) => arm.failures.length),
              sleeps: sleeps.length,
              sleepsOk: sleeps.filter((sleep) => sleep.runs.every((run) => run.ok)).length,
              calls: sum(sleeps, (sleep) => sum(sleep.runs, (run) => run.calls)),
              written,
              notes: sum(runs, (arm) => arm.notes.length),
              activeNotes: sum(
                runs,
                (arm) => arm.notes.filter((note) => !["archived", "superseded", "retired"].includes(note.status)).length,
              ),
            },
          ];
        }),
      );
      const expectedSleeps = (cycle) => (cycle === 0 ? 0 : seeds.length * Math.floor(multiSession().seeds[0].sessions.length / cycle));
      const correct = cycles.every(
        (cycle) =>
          perCycle[cycle].failures === 0 &&
          perCycle[cycle].sleeps === expectedSleeps(cycle) &&
          perCycle[cycle].sleepsOk === perCycle[cycle].sleeps &&
          perCycle[cycle].sessions === perCycle[0].sessions,
      );
      return { fires: sum(cycles, (cycle) => perCycle[cycle].sleeps), reaches: true, correct, counts: perCycle };
    },
  },
];

/** Each probe's row names the property it checks and the surface it reaches. */
export const probes = PROBES.map(({ id, property, surface, run }) => ({
  id,
  run: async (dir) => ({ property, surface, ...(await run(dir)) }),
}));
