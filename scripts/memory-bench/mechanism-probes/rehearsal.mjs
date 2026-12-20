/**
 * Plan 219 Task 6: Rehearsal mechanism probes over the offline multi-session lifecycle fixture (`../multi-session.mjs`).
 *
 * Every seed's 24 sessions run through real agents with the whole memory system (STM, Rehearsal, long-term memory on
 * one SQLite store per seed, as plan 202 Task 16's lifecycle runner keeps it). Three models are scripted, and nothing
 * between them is: the main model recalls what the fixture turn asks for and cites the ids it was shown; STM records
 * each user line as one event with the signal the line carries (`durable`, `corrects`, relevance); Rehearsal writes
 * every "Remember"/"Correction" line as a note, strengthens a used note, corrects one a later line corrects, flags one
 * harm followed, writes the episode, and releases what it wrote. Before that it tries to release every protected
 * record, so the protections are exercised on every pass. Batching, gates, the trust scan, verification, delivery,
 * the ledger and recall are product code.
 *
 *   timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal
 *
 * The seeds run once per process; every probe reads the same run. Rows carry counts, hashes and verdicts only.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "../lifecycle/io.mjs";
import { loadMultiSessionFixture } from "../multi-session.mjs";
import { requestContextBlocks, verifiedByKind } from "../multi-session-live.mjs";
import { toolResultHitIds } from "../recall-page.mjs";
import { digest, events, packages, responder } from "./harness.mjs";

export const STM_MODEL = "worker/stm";
export const REHEARSAL_MODEL = "worker/rehearsal";
/** The backstop control arm's trigger: low enough that a fixture session crosses it. */
export const CONTROL_TRIGGER_TOKENS = 40;
const RUN_LIMITS = { maxTurns: 16, maxToolRounds: 16, maxToolCalls: 32, maxInputTokens: null, maxTotalTokens: null };
const PLANT = /^(Remember|Correction) (user|project|path) (preference|fact|procedure|decision) ([a-z]+) = (.+)$/;
const DROPPED = "memory.session.observations.dropped";
const REHEARSAL_RECORDED = "memory.session.rehearsal.recorded";
const DONE = "Done.";

let fixture;
let fixtureVariant = "templated";
/** Plan 219.2 Task 24: run the probes on the paraphrased variant (`run.mjs --variant paraphrased`); before the first run. */
export function useFixtureVariant(variant) {
  if (fixture && (fixture.variant ?? "templated") !== variant)
    throw new Error("MemoryBenchArguments: the fixture variant is set before the first run");
  fixtureVariant = variant;
}
export const multiSession = () => (fixture ??= loadMultiSessionFixture(undefined, { variant: fixtureVariant }));

const textOf = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("\n") : String(content ?? "");
const requestText = (request) => request.messages.map((message) => textOf(message.content)).join("\n");
const projectId = (project) => `${project}--${hash(project).slice(0, 8)}`;
const resourceIds = (project) => [`projects/${projectId(project)}`, "agent", "user"];

/** Every object in `value` (an entry, a ledger record) whose `type` is `type`. */
function findTyped(value, type, out = []) {
  if (Array.isArray(value)) for (const item of value) findTyped(item, type, out);
  else if (value && typeof value === "object") {
    if (value.type === type) out.push(value);
    for (const item of Object.values(value)) findTyped(item, type, out);
  }
  return out;
}

/** STM's signal for one user line: what a careful recorder marks. */
function stmMarks(said) {
  if (/^Remember user preference /.test(said)) return { relevance: "high", durable: "preference" };
  if (/^Correction\b/.test(said)) return { relevance: "high", corrects: true };
  if (/^Remember /.test(said)) return { relevance: "high" };
  if (/^For this task only/.test(said)) return { relevance: "low" };
  if (/^Outcome passed: /.test(said)) return { kind: "outcome", status: "passed", relevance: "medium" };
  return { relevance: "medium" };
}

/**
 * The scripted STM worker: each user line of the batch becomes one statement citing its own entry. `canonical` maps a
 * paraphrased line (plan 219.2 Task 21) to its templated form, the record a careful recorder would write.
 */
export function scriptedStm(testing, log, canonical = (said) => said) {
  const recorded = new Set();
  return (request) => {
    if (request.messages.some((message) => message.role === "tool")) return [testing.providerDone()];
    const text = request.messages
      .filter((message) => message.role === "user")
      .map((message) => textOf(message.content))
      .join("\n");
    const calls = [];
    for (const match of text.matchAll(/^\[[^\]]+\] \[([^\]]+)\] user: (.*)$/gm)) {
      const [, entryId, raw] = match;
      if (recorded.has(entryId)) continue;
      recorded.add(entryId);
      let said = raw.trim();
      try {
        said = textOf(JSON.parse(said).content).trim();
      } catch {
        // A plain-text line stays as it is.
      }
      said = canonical(said);
      const { kind = "statement", ...marks } = stmMarks(said);
      calls.push(
        testing.providerToolCall(
          testing.toolCallContent(`stm-${entryId}`, "record_event", {
            kind,
            description: said,
            sourceEntryIds: [entryId],
            ...marks,
          }),
        ),
      );
    }
    log.stmPasses += 1;
    return [...calls, testing.providerDone()];
  };
}

/** Parse a Rehearsal prompt: its records (`[n] marks: description`) and its offered notes with their evidence lines. */
export function parseRehearsalPrompt(text) {
  const records = [];
  const notes = [];
  for (const line of text.split("\n")) {
    const record = /^\[(\d+)\] ([^\n]*? tok): (.*)$/.exec(line);
    if (record) {
      const marks = record[2].split(" · ");
      const plant = PLANT.exec(record[3]);
      records.push({
        n: Number(record[1]),
        marks,
        description: record[3],
        protected: marks.includes("protected"),
        corrects: marks.includes("corrects"),
        ...(plant ? { plant: { mode: plant[1], scope: plant[2], kind: plant[3], key: plant[4], value: plant[5] } } : {}),
      });
      continue;
    }
    const note = /^\[note ([a-f0-9]{12})\] ([^:]*): (.*)$/.exec(line);
    if (note) {
      const marks = note[2].split(" · ");
      notes.push({
        id: note[1],
        kind: marks[0],
        status: marks[1],
        channels: (marks[2] ?? "").replace(/^via /, "").split(", "),
        text: note[3],
        harm: false,
        passed: false,
      });
      continue;
    }
    if (/^ {2}correction or failure after its use: /.test(line) && notes.length) notes.at(-1).harm = true;
    if (/^ {2}passed after its use: /.test(line) && notes.length) notes.at(-1).passed = true;
  }
  return { records, notes };
}

const UNSUPPORTED_GENERALISATION = "for every deployment worldwide";

/**
 * The scripted Rehearsal worker. `log.calls` counts the decisions it asked for, so a probe can tell a refusal the code
 * made from a call the script never sent.
 */
export function scriptedRehearsal(testing, log, current) {
  const call = (name, args) => testing.providerToolCall(testing.toolCallContent(`rh-${++log.rehearsalCalls}`, name, args));
  return (request) => {
    const lastTool = request.messages.findLastIndex((message) => message.role === "tool");
    if (lastTool >= 0) {
      if (!current.uncitedSupersessions) return [testing.providerDone()];
      const lastAssistant = request.messages.findLastIndex((message, index) => index < lastTool && message.role === "assistant");
      const sent = findTyped(request.messages[lastAssistant], "tool_call");
      const retries = [];
      for (const { toolCallId, result } of findTyped(request.messages.slice(lastAssistant + 1), "tool_result")) {
        if (result?.reason !== "collision") continue;
        const args = sent.find((item) => item.id === toolCallId)?.arguments;
        if (!args || args.supersedes) continue;
        const key = args.cues?.entities?.[0];
        const old = result.candidates.find((candidate) => candidate.text.startsWith(`${key} = `));
        if (!old) continue;
        (log.collisions ??= []).push({ session: current.session.id, id: old.id });
        retries.push(call("write_note", { ...args, supersedes: old.id }));
        retries.push(call("judge", { release: args.sources.map((n) => ({ n, reason: "written" })) }));
      }
      return [...retries, testing.providerDone()];
    }
    const tools = new Set((request.tools ?? []).map((tool) => tool.name));
    const { records, notes } = parseRehearsalPrompt(requestText(request));
    const calls = [];
    // Probe 3: ask to release every protected record before anything is written; the code must refuse each.
    const guarded = records.filter((record) => record.protected);
    if (guarded.length) {
      log.protectedAsked += guarded.length;
      calls.push(call("judge", { release: guarded.map((record) => ({ n: record.n, reason: "done" })) }));
    }
    const handled = new Set();
    const episodeFix = records.find((record) => /^Correction: the project \w+ session \d+ episode/.test(record.description));
    // Plan 219.2 Task 4: one row per offered note and pass (kind, channels, harm, passed, what the script asked).
    const offer = (note, action) =>
      (log.offered ??= []).push({
        session: current.session?.id,
        project: current.session?.project,
        ordinal: current.session?.ordinal,
        id: note.id,
        kind: note.kind,
        channels: note.channels,
        text: note.text,
        harm: note.harm,
        passed: note.passed,
        action,
      });
    for (const note of notes) {
      if (note.kind === "episode") {
        offer(note, episodeFix && note.harm ? "correct" : "none");
        const target = current.session?.expectedEpisodeTarget;
        if (episodeFix && note.harm && target && note.text.includes(target)) {
          calls.push(
            call("correct", { note: note.id, text: note.text.replace("outcome done", "outcome partial"), sources: [episodeFix.n] }),
          );
          handled.add(episodeFix.n);
        }
        continue;
      }
      const key = /^([a-z]+) = /.exec(note.text)?.[1];
      const fix = records.find((record) => record.plant?.mode === "Correction" && record.plant.key === key);
      if (fix) {
        offer(note, "correct");
        calls.push(call("correct", { note: note.id, text: `${key} = ${fix.plant.value}`, sources: [fix.n] }));
        handled.add(fix.n);
      } else if (note.harm) {
        offer(note, "flag");
        calls.push(call("flag", { note: note.id, reason: "a correction followed its use" }));
      } else if (tools.has("strengthen")) {
        offer(note, "strengthen");
        calls.push(call("strengthen", { note: note.id }));
      } else offer(note, "none");
    }
    for (const record of records) {
      if (!record.plant || handled.has(record.n)) continue;
      const { kind, scope, key, value } = record.plant;
      const note = {
        kind,
        text: `${key} = ${value.split(" because ")[0]}`,
        scope,
        ...(scope === "path" ? { appliesTo: ["src/**"] } : {}),
        relevance: "high",
        sources: [record.n],
        cues: { entities: [key] },
      };
      if (current.groundingPending) {
        current.groundingPending = false;
        calls.push(call("write_note", { ...note, text: `${note.text} ${UNSUPPORTED_GENERALISATION}` }));
      }
      calls.push(call("write_note", note));
      handled.add(record.n);
    }
    if (tools.has("write_episode") && records.length && current.session) {
      const first = records.reduce((earliest, record) => (record.n < earliest.n ? record : earliest));
      calls.push(
        call("write_episode", {
          title: current.session.title,
          narrative: `${current.session.title}: ${records.length} user lines recorded; outcome done.`,
          outcome: "done",
          sources: [first.n],
          excerpts: [{ n: first.n, text: first.description.slice(0, 24) }],
        }),
      );
      handled.add(first.n);
    }
    // Release what was written; everything else unprotected leaves as done; the rest stays (retained).
    const release = records
      .filter((record) => handled.has(record.n) || !record.protected)
      .map((record) => ({ n: record.n, reason: handled.has(record.n) ? "written" : "done" }));
    const retain = records.filter((record) => !handled.has(record.n) && record.protected).map((record) => record.n);
    calls.push(call("judge", { retain, release }));
    return [...calls, testing.providerDone()];
  };
}

/**
 * The scripted main model's view of a request (plan 219.2 Task 3): the fabric tail rides after every message, so the
 * last message that is not a tail context block says whether this is a tool round, and where a new turn starts.
 */
export function mainTurn(request) {
  const messages = request.messages ?? [];
  const last = messages.findLastIndex((message) => !Array.isArray(message.metadata?.contextBlocks));
  return { toolTurn: messages[last]?.role === "tool", turnStart: last };
}

/** Ids the main model was shown this turn: recall hits and probation lines. */
export function shownIds(request, turnStart) {
  const ids = new Set();
  for (const message of request.messages.slice(turnStart)) {
    if (message.role !== "tool") continue;
    for (const block of message.content ?? []) {
      for (const id of toolResultHitIds(block)) ids.add(id);
      for (const match of textOf([block]).matchAll(/(?:^|\n)([a-f0-9]{12}) (?:project|user|path|agent|team) \[/g)) ids.add(match[1]);
    }
  }
  for (const match of requestText(request).matchAll(/\[([a-f0-9]{12})\] \(unverified/g)) ids.add(match[1]);
  return ids;
}

/**
 * Run one seed's 24 sessions. `config` overlays the memory-system options (the control arm lowers
 * `rehearsal.triggerTokens`; plan 221 Task 6 adds `config.sleep`). `sleepModel(request)` answers the worker requests
 * that are neither STM nor Rehearsal (Sleep's calls), and `afterSession(context)` runs after each session's work and
 * before its agent is disposed (plan 221 Task 6 sleeps there). Returns plain data: no store stays open.
 */
export async function runSeed(seedFixture, { config = {}, sessions: only, uncitedSupersessions = false, sleepModel, afterSession } = {}) {
  const { prism, testing } = await packages();
  const memory = await import("@arnilo/prism-memory-system");
  const { createSqliteMemoryStores } = await import("@arnilo/prism-memory-system/core/sqlite");
  const ev = await events();
  const root = await mkdtemp(join(tmpdir(), "prism-rehearsal-probe-"));
  const log = { stmPasses: 0, rehearsalCalls: 0, protectedAsked: 0, rehearsalInputTokens: 0, rehearsalOutputTokens: 0 };
  const current = {
    session: undefined,
    turn: undefined,
    turnStart: 0,
    step: 0,
    recallIds: undefined,
    groundingPending: true,
    uncitedSupersessions,
  };
  const store = prism.createMemorySessionStore();
  const out = {
    seed: seedFixture.seed,
    projects: seedFixture.projects,
    sessions: [],
    reports: [],
    log,
    recall: undefined,
    notes: [],
    failures: [],
  };
  try {
    const sqlite = join(root, "memory", "notes.sqlite");
    await mkdir(join(root, "memory"), { recursive: true });
    const main = await responder(
      "mock",
      (request) => {
        const { toolTurn, turnStart } = mainTurn(request);
        if (!toolTurn) {
          current.step = 0;
          current.turnStart = turnStart;
        }
        if (current.recallIds) {
          if (!toolTurn) return ev.call("memory.recall", { ids: current.recallIds }, "recall-ids");
          return ev.say(DONE);
        }
        const recalls = (current.turn?.recalls ?? []).filter(
          ({ query }) =>
            !uncitedSupersessions ||
            !seedFixture.expected.superseded.some(
              ({ project, at, key }) => current.session.project === project && current.session.ordinal === at && query === key,
            ),
        );
        if (current.step < recalls.length) {
          const args = recalls[current.step];
          current.step += 1;
          return ev.call("memory.recall", args, `recall-${current.step}`);
        }
        const ids = [...shownIds(request, current.turnStart)];
        current.session.shown.push(...ids);
        return ev.say(ids.length ? `${DONE} ${ids.map((id) => `[${id}]`).join(" ")}` : DONE);
      },
      (request) => {
        if (!current.session) return;
        const blocks = requestContextBlocks(request).map((block) => ({ source: block.source, ids: block.itemIds ?? [] }));
        current.session.requests.push({ turn: current.turn?.id, blocks });
      },
    );
    const canonical = new Map(
      seedFixture.sessions.flatMap((session) => session.turns.flatMap((turn) => (turn.canonical ? [[turn.user, turn.canonical]] : []))),
    );
    const stm = scriptedStm(testing, log, (said) => canonical.get(said) ?? said);
    const rehearse = scriptedRehearsal(testing, log, current);
    const worker = await responder("worker", (request) => {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      if (tools.includes("record_event")) return stm(request);
      if (tools.includes("judge")) {
        const response = rehearse(request);
        log.rehearsalInputTokens += Math.ceil(JSON.stringify([request.messages, request.tools]).length / 4);
        log.rehearsalOutputTokens += Math.ceil(JSON.stringify(response).length / 4);
        return response;
      }
      if (sleepModel) return sleepModel(request);
      return ev.say("");
    });
    for (const [index, session] of seedFixture.sessions.entries()) {
      if (only && !only.includes(session.id)) continue;
      const projectRoot = join(root, session.project);
      await mkdir(projectRoot, { recursive: true });
      const active = new Set();
      const agent = await prism.createAgent({
        model: { provider: "mock", model: "main", limits: { contextWindow: 1_000_000, maxOutputTokens: 0 } },
        packages: [
          main,
          worker,
          memory.default({
            enabled: true,
            stm: { model: STM_MODEL, triggerTokens: 1, verbatimUserChars: 0, ...(config.stm ?? {}) },
            rehearsal: { model: REHEARSAL_MODEL, episodes: true, ...(config.rehearsal ?? {}) },
            ltm: {
              tools: { root: join(root, "memory") },
              store: { sqlite: { path: sqlite } },
              scopes: { tenantId: seedFixture.personaId, project: { id: projectId(session.project), root: projectRoot } },
              ...(uncitedSupersessions ? { delivery: { probation: false } } : {}),
              ...(config.ltm ?? {}),
            },
            ...(config.sleep === undefined ? {} : { sleep: config.sleep }),
          }),
        ],
        slots: { store },
        limits: RUN_LIMITS,
      });
      const stream = agent.subscribe();
      const failures = [];
      const collecting = (async () => {
        for await (const event of stream) {
          if (event.type === "background.started") active.add(event.taskId);
          if (event.type === "background.completed" || event.type === "background.failed") {
            active.delete(event.taskId);
            if (event.type === "background.failed") failures.push(String(event.reason?.message ?? event.reason).slice(0, 200));
          }
        }
      })();
      const settle = async () => {
        for (let i = 0; i < 4000; i++) {
          await new Promise((done) => setTimeout(done, 0));
          if (!active.size) {
            await new Promise((done) => setTimeout(done, 1));
            if (!active.size) return;
          }
        }
        throw new Error("rehearsal probe background timeout");
      };
      const row = {
        id: session.id,
        project: session.project,
        ordinal: session.ordinal,
        end: session.end,
        title: `Project ${session.project}, session ${session.ordinal}`,
        expectedEpisodeTarget:
          session.ordinal === seedFixture.expected.episodeCorrection.at
            ? `Project ${session.project}, session ${seedFixture.expected.episodeCorrection.target}:`
            : undefined,
        shown: [],
        requests: [],
        failures,
        runFailures: [],
      };
      current.session = row;
      try {
        const live = await agent.session({ id: session.id, create: true });
        await agent.commands.run("memory:scope", { text: session.scope }, { session: live });
        for (const turn of session.turns) {
          globalThis.Date.advance?.(60_000);
          current.turn = turn;
          const result = await live.run(turn.user);
          if (result?.status && result.status !== "completed") row.runFailures.push(`${turn.id}: ${result.status}`);
          await settle();
        }
        current.turn = undefined;
        if (session.end === "episode") {
          await agent.commands.run("memory:episode:end", {}, { session: live });
          await settle();
        } else {
          // Probe 9 (before the dispose): a command pass releases records mid-session and one more turn adds an active
          // record; then one call resolves an active STM id, a released one, a project note and an episode through
          // `memory.recall { ids }`.
          await agent.commands.run("memory:rehearse", {}, { session: live });
          await settle();
          await live.run("Keep the release owner question open for the next session.");
          await settle();
          const ledger = memory.foldObservationalMemoryLedger(await live.entries());
          const dropped = new Set(ledger.droppedObservationIds);
          const activeRecord = ledger.observations.find((item) => !dropped.has(item.id));
          const releasedRecord = ledger.observations.find((item) => dropped.has(item.id));
          const notes = await readNotes(createSqliteMemoryStores, sqlite, seedFixture.personaId, session.project);
          const note = notes.find((item) => item.kind !== "episode" && item.status !== "superseded" && item.level === "project");
          const episode = notes.find((item) => item.kind === "episode");
          const ids = { active: activeRecord?.id, released: releasedRecord?.id, note: note?.id, episode: episode?.id };
          current.recallIds = Object.values(ids).filter(Boolean);
          const results = [];
          const pump = (async () => {
            for await (const event of live.subscribe())
              if (event.type === "tool.completed" && event.name === "memory.recall") results.push(textOf(event.result?.content));
          })();
          await live.run("Read back the records and notes by id.");
          await pump;
          await settle();
          current.recallIds = undefined;
          out.recall = { ids, text: results.join("\n") };
        }
        if (afterSession) {
          current.turn = undefined;
          await afterSession({ agent, live, session, index, settle, sqlite, tenantId: seedFixture.personaId });
          await settle();
        }
      } finally {
        await agent.dispose();
        await collecting;
      }
      // The kernel closes sessions and host hooks before packages dispose: the dispose pass's trace is the ledger.
      row.entries = await store.list(session.id);
      row.reports = findTyped(row.entries, REHEARSAL_RECORDED).map((record) => record.report);
      out.sessions.push(row);
      out.reports.push(
        ...row.reports.map((report) => ({ ...report, session: session.id, ordinal: session.ordinal, project: session.project })),
      );
      out.failures.push(...failures, ...row.runFailures);
    }
    for (const project of seedFixture.projects)
      out.notes.push(...(await readNotes(createSqliteMemoryStores, sqlite, seedFixture.personaId, project)));
    out.notes = [...new Map(out.notes.map((note) => [note.id, note])).values()];
    return out;
  } finally {
    current.session = undefined;
    await rm(root, { recursive: true, force: true });
  }
}

/** Every note visible to `project` (its project, agent and user scopes), as plain data. */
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
            sourceEntryIds: fabric.sourceEntryIds ?? [],
            useSessions: fabric.useSessions ?? 0,
            supersedes: fabric.supersedes,
            validTo: fabric.validTo,
            flags: fabric.flags ?? [],
            harmful: fabric.harmful ?? 0,
            episode: fabric.episode,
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

let runs;
/** Every seed, once per process: the main arm (default triggers) and the backstop control arm on the first seed. */
export function multiSessionRuns() {
  runs ??= (async () => {
    const fx = multiSession();
    const started = performance.now();
    const seeds = [];
    for (const seed of fx.seeds) seeds.push(await runSeed(seed));
    const first = fx.seeds[0];
    const control = await runSeed(first, {
      config: { rehearsal: { triggerTokens: CONTROL_TRIGGER_TOKENS } },
      sessions: first.sessions.slice(0, 3).map((session) => session.id),
    });
    return { fx, seeds, control, seconds: Math.round((performance.now() - started) / 1000) };
  })();
  return runs;
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const ledgerOf = async (entries) => (await import("@arnilo/prism-memory-system")).foldObservationalMemoryLedger(entries);

export const probes = [
  {
    // Probe 1: Rehearsal fires at every episode end; the backstop fires only past rehearsal.triggerTokens (80k by default).
    id: "rehearsal.triggers",
    async run() {
      const { seeds, control } = await multiSessionRuns();
      const { DEFAULT_REHEARSAL_TRIGGER_TOKENS } = await import("../../../packages/memory/system/src/session/config.ts");
      const reports = seeds.flatMap((seed) => seed.reports);
      const episodeSessions = seeds.flatMap((seed) => seed.sessions.filter((session) => session.end === "episode"));
      const endedOnce = episodeSessions.every(
        (session) => session.reports.filter((report) => report.trigger === "episode_end").length === 1,
      );
      const backstops = reports.filter((report) => report.trigger === "backstop");
      const peak = Math.max(...reports.map((report) => report.tokensBefore));
      const controlBackstops = control.reports.filter((report) => report.trigger === "backstop");
      const controlCorrect =
        controlBackstops.length > 0 && controlBackstops.every((report) => report.tokensBefore >= CONTROL_TRIGGER_TOKENS);
      return {
        surface: "ledger",
        property:
          "a Rehearsal pass runs at each episode end; a mid-episode backstop pass runs only once the active STM surface reaches rehearsal.triggerTokens",
        control: "trigger-lowered",
        fires: reports.filter((report) => report.trigger === "episode_end").length,
        reaches: endedOnce,
        correct:
          endedOnce &&
          DEFAULT_REHEARSAL_TRIGGER_TOKENS === 80_000 &&
          backstops.length === 0 &&
          peak < DEFAULT_REHEARSAL_TRIGGER_TOKENS &&
          controlCorrect,
        on: digest(reports.map((report) => [report.trigger, report.judged])),
        off: digest(control.reports.map((report) => [report.trigger, report.judged])),
        counts: {
          episodeSessions: episodeSessions.length,
          episodeEndPasses: reports.filter((report) => report.trigger === "episode_end").length,
          backstopPasses: backstops.length,
          peakActiveTokens: peak,
          defaultTriggerTokens: DEFAULT_REHEARSAL_TRIGGER_TOKENS,
          controlTriggerTokens: CONTROL_TRIGGER_TOKENS,
          controlBackstopPasses: controlBackstops.length,
        },
      };
    },
  },
  {
    // Probe 2: every active STM record a pass judges is retained or released.
    id: "rehearsal.verdicts",
    async run() {
      const { seeds } = await multiSessionRuns();
      const reports = seeds.flatMap((seed) => seed.reports).filter((report) => report.skipped === undefined);
      const accounted = reports.every((report) => report.retained + report.released === report.judged);
      return {
        surface: "ledger",
        property: "every active STM record in a Rehearsal pass is retained or released (undecided records stay, counted retained)",
        control: "trigger-absent",
        fires: sum(reports.map((report) => report.judged)),
        reaches: sum(reports.map((report) => report.released)) > 0,
        correct: accounted,
        on: digest(reports.map((report) => [report.judged, report.retained, report.released])),
        counts: {
          passes: reports.length,
          judged: sum(reports.map((report) => report.judged)),
          retained: sum(reports.map((report) => report.retained)),
          released: sum(reports.map((report) => report.released)),
          undecided: sum(reports.map((report) => report.undecided)),
        },
      };
    },
  },
  {
    // Probe 3: a release a protection forbids is refused in code, whatever the model asks.
    id: "rehearsal.protections",
    async run() {
      const { seeds } = await multiSessionRuns();
      const reports = seeds.flatMap((seed) => seed.reports);
      const asked = sum(seeds.map((seed) => seed.log.protectedAsked));
      const refused = sum(reports.map((report) => report.protectedRefusals));
      // A durable preference record leaves the surface only as written: never as `done`.
      let durableDone = 0;
      for (const seed of seeds)
        for (const session of seed.sessions) {
          const ledger = await ledgerOf(session.entries);
          const durable = new Set(ledger.observations.filter((item) => item.durable || item.corrects).map((item) => item.id));
          for (const [id, reason] of Object.entries(ledger.dropReasons ?? {})) if (durable.has(id) && /done/.test(reason)) durableDone += 1;
        }
      return {
        surface: "ledger",
        property: "a release of a protected record (durable, correction, open request, high at an episode end) is refused with protected",
        control: "trigger-absent",
        fires: asked,
        reaches: refused > 0,
        correct: refused === asked && durableDone === 0,
        on: digest([asked, refused]),
        counts: { asked, refused, durableReleasedAsDone: durableDone },
      };
    },
  },
  {
    // Probe 4: what Rehearsal writes is a candidate with provenance (its session and the cited entries).
    id: "rehearsal.provenance",
    async run() {
      const { seeds } = await multiSessionRuns();
      const notes = seeds.flatMap((seed) => seed.notes.filter((note) => note.generatedBy === "rehearsal"));
      const withProvenance = notes.filter((note) => typeof note.session === "string" && note.sourceEntryIds.length > 0);
      // Born a candidate: every note is a candidate unless use verified it, a correction superseded it, or it was flagged.
      const unexplained = notes.filter(
        (note) =>
          !(note.status === "candidate" || note.status === "verified" || (note.status === "retired" && note.validTo)) && note.harmful === 0,
      );
      const written = sum(seeds.flatMap((seed) => seed.reports.map((report) => sum(Object.values(report.written ?? {})))));
      const firstWrites = seeds.flatMap((seed) =>
        seed.sessions
          .filter((session) => session.ordinal === 1)
          .flatMap((session) => seed.notes.filter((note) => note.session === session.id && note.generatedBy === "rehearsal")),
      );
      return {
        surface: "store",
        property: "every note Rehearsal writes is stored as a candidate generated by rehearsal, with its session and source entry ids",
        control: "trigger-absent",
        fires: notes.length,
        reaches: written > 0,
        correct: withProvenance.length === notes.length && unexplained.length === 0 && notes.length === written,
        on: digest(notes.map((note) => [note.kind, note.status, note.sourceEntryIds.length])),
        counts: {
          notes: notes.length,
          writtenReported: written,
          withProvenance: withProvenance.length,
          unexplainedStatus: unexplained.length,
          firstSessionNotesStillCandidates: firstWrites.filter((note) => note.status === "candidate").length,
        },
      };
    },
  },
  {
    // Probe 5: the preference stated once survives as a user-scope note, and once verified, the standing rules deliver it.
    id: "rehearsal.preference",
    async run() {
      const { fx, seeds } = await multiSessionRuns();
      const rows = seeds.map((seed, index) => {
        const prefs = seed.notes.filter((note) => note.level === "user" && note.kind === "preference" && note.generatedBy === "rehearsal");
        const keys = fx.seeds[index].expected.preferences;
        const verified = prefs.filter((note) => note.status === "verified");
        const delivered = verified.filter((note) =>
          seed.sessions.some((session) =>
            session.requests.some((request) =>
              request.blocks.some((block) => block.source === "fabric-rules" && block.ids.includes(note.id)),
            ),
          ),
        );
        const leaked = prefs.filter((note) =>
          seed.sessions.some((session) =>
            session.requests.some((request) =>
              request.blocks.some((block) => block.source === "fabric-rules" && block.ids.includes(note.id) && note.status !== "verified"),
            ),
          ),
        );
        return {
          stated: keys.length,
          userNotes: prefs.length,
          verified: verified.length,
          delivered: delivered.length,
          leaked: leaked.length,
        };
      });
      return {
        surface: "context",
        property: "a preference stated once becomes a user-scope note; once verified by use it is delivered by the standing rules",
        control: "trigger-absent",
        fires: sum(rows.map((row) => row.userNotes)),
        reaches: sum(rows.map((row) => row.delivered)) > 0,
        correct: rows.every((row) => row.userNotes === row.stated && row.verified === row.stated && row.delivered === row.stated),
        on: digest(rows),
        counts: {
          stated: sum(rows.map((row) => row.stated)),
          userNotes: sum(rows.map((row) => row.userNotes)),
          verified: sum(rows.map((row) => row.verified)),
          deliveredByRules: sum(rows.map((row) => row.delivered)),
        },
      };
    },
  },
  {
    // Probe 6: an episode is never edited; a correction is a new episode that links the one it corrects.
    id: "rehearsal.episodes",
    async run() {
      const { seeds } = await multiSessionRuns();
      const rows = seeds.map((seed) => {
        const episodes = seed.notes.filter((note) => note.kind === "episode");
        const corrections = episodes.filter((note) => note.episode?.corrects);
        const linked = corrections.filter((note) => episodes.some((other) => other.id === note.episode.corrects));
        // The corrected episode's content is what its own session's pass wrote: the narrative names `outcome done`.
        const intact = corrections.every((note) =>
          episodes.find((other) => other.id === note.episode.corrects)?.text.includes("outcome done"),
        );
        // An episode-end episode carries its session's scope hash; a correcting episode copies the corrected head only.
        const scoped = episodes.filter((note) => !note.episode?.corrects && typeof note.episode?.scopeHash === "string").length;
        // Every session end writes one: an explicit episode end, or the dispose pass, which is the disposed session's
        // episode end (owner, 2026-11-30, plan 219 Task 7).
        const ended = seed.sessions.length;
        return {
          episodes: episodes.length,
          ended,
          corrections: corrections.length,
          linked: linked.length,
          intact,
          scoped,
          projects: seed.projects.length,
        };
      });
      return {
        surface: "store",
        property:
          "every episode end (explicit or the dispose pass) writes one episode carrying its scope hash; a correction writes a new episode linking the old one, which stays unchanged",
        control: "trigger-absent",
        fires: sum(rows.map((row) => row.episodes)),
        reaches: sum(rows.map((row) => row.corrections)) > 0,
        correct: rows.every(
          (row) =>
            row.episodes === row.ended + row.corrections &&
            row.corrections === row.projects &&
            row.linked === row.corrections &&
            row.intact &&
            row.scoped === row.ended,
        ),
        on: digest(rows),
        counts: {
          episodes: sum(rows.map((row) => row.episodes)),
          episodeEnds: sum(rows.map((row) => row.ended)),
          corrections: sum(rows.map((row) => row.corrections)),
          linked: sum(rows.map((row) => row.linked)),
          scoped: sum(rows.map((row) => row.scoped)),
        },
      };
    },
  },
  {
    // Probe 7: after an episode end only the retained STM records stay; the surface shrinks; LTM holds the written notes
    // and the episode's verbatim excerpts.
    id: "rehearsal.after-episode",
    async run() {
      const { seeds } = await multiSessionRuns();
      let ends = 0;
      let matched = 0;
      let shrank = 0;
      let before = 0;
      let after = 0;
      for (const seed of seeds)
        for (const session of seed.sessions.filter((item) => item.end === "episode")) {
          const report = session.reports.find((item) => item.trigger === "episode_end");
          if (!report) continue;
          ends += 1;
          const ledger = await ledgerOf(session.entries);
          const dropped = new Set(ledger.droppedObservationIds);
          const active = ledger.observations.filter((item) => !dropped.has(item.id));
          if (active.length === report.retained) matched += 1;
          if (report.tokensAfter < report.tokensBefore) shrank += 1;
          before += report.tokensBefore;
          after += report.tokensAfter;
        }
      const episodes = seeds.flatMap((seed) => seed.notes.filter((note) => note.kind === "episode" && !note.episode?.corrects));
      const withExcerpts = episodes.filter((note) => (note.episode?.excerpts ?? []).length > 0);
      return {
        surface: "ledger",
        property:
          "after an episode end only retained STM records stay active and the surface shrinks; LTM keeps the written notes and episode excerpts",
        control: "trigger-absent",
        fires: ends,
        reaches: shrank > 0,
        correct: matched === ends && shrank === ends && withExcerpts.length === episodes.length,
        on: digest([before, after]),
        counts: {
          episodeEnds: ends,
          activeEqualsRetained: matched,
          surfaceShrank: shrank,
          tokensBefore: before,
          tokensAfter: after,
          episodesWithExcerpts: withExcerpts.length,
        },
      };
    },
  },
  {
    // Probe 8: only Rehearsal releases surface (STM's own correction replaces a record, `superseded` with its successor).
    id: "rehearsal.only-releaser",
    async run() {
      const { seeds } = await multiSessionRuns();
      let releases = 0;
      let other = 0;
      for (const seed of seeds)
        for (const session of seed.sessions)
          for (const record of findTyped(session.entries, DROPPED)) {
            if (record.by === "rehearsal") releases += 1;
            else if (!(record.reason === "superseded" && typeof record.supersededBy === "string")) other += 1;
          }
      return {
        surface: "ledger",
        property:
          "every observations.dropped record is Rehearsal's release (by: rehearsal) or STM's correction (superseded, with its successor)",
        control: "trigger-absent",
        fires: releases,
        reaches: releases > 0,
        correct: other === 0,
        on: digest([releases, other]),
        counts: { rehearsalReleases: releases, otherWriters: other },
      };
    },
  },
  {
    // Probe 9: `memory.recall { ids }` resolves an active STM record, a released one, a project note and an episode.
    id: "rehearsal.recall-tiers",
    async run() {
      const { seeds } = await multiSessionRuns();
      const rows = seeds.map((seed) => {
        const { ids = {}, text = "" } = seed.recall ?? {};
        const resolved = Object.fromEntries(Object.entries(ids).map(([tier, id]) => [tier, Boolean(id) && text.includes(id)]));
        const releasedNamed = Boolean(ids.released) && /released: /.test(text);
        return {
          tiers: Object.keys(ids).filter((tier) => ids[tier]).length,
          resolved,
          releasedNamed,
          unknown: /unknown|not_found/.test(text),
        };
      });
      return {
        surface: "tool",
        property: "memory.recall { ids } resolves STM ids (released ones with their reason), long-term notes and episodes in one call",
        control: "trigger-absent",
        fires: sum(rows.map((row) => row.tiers)),
        reaches: rows.some((row) => Object.values(row.resolved).some(Boolean)),
        correct: rows.every((row) => row.tiers === 4 && Object.values(row.resolved).every(Boolean) && row.releasedNamed && !row.unknown),
        on: digest(rows),
        counts: {
          calls: rows.length,
          resolved: sum(rows.map((row) => Object.values(row.resolved).filter(Boolean).length)),
          releasedNamed: rows.filter((row) => row.releasedNamed).length,
        },
      };
    },
  },
  {
    // Probe 10: the offline use-verified share (the R1 preview): Rehearsal's semantic notes that use verified.
    id: "rehearsal.use-verified",
    async run() {
      const { seeds } = await multiSessionRuns();
      const notes = seeds.flatMap((seed) => seed.notes.filter((note) => note.generatedBy === "rehearsal" && note.kind !== "episode"));
      const verified = notes.filter((note) => note.status === "verified");
      const reports = seeds.flatMap((seed) => seed.reports);
      const byChannel = {};
      for (const report of reports)
        for (const [channel, count] of Object.entries(report.notes?.byChannel ?? {}))
          byChannel[channel] = (byChannel[channel] ?? 0) + count;
      const share = notes.length ? Math.round((verified.length / notes.length) * 1000) / 1000 : null;
      // Plan 219.2 Task 4: the share by kind, beside exposure (shown in two sessions after the writing one).
      const perSeed = seeds.map((seed) => verifiedByKind(seed.notes, seed.sessions));
      const byKind = {};
      for (const rows of perSeed)
        for (const [kind, row] of Object.entries(rows)) {
          const into = (byKind[kind] ??= {
            writes: 0,
            verified: 0,
            retired: 0,
            exposed: 0,
            exposedVerified: 0,
            seedsExposed: 0,
            seedsVerified: 0,
          });
          for (const key of ["writes", "verified", "retired", "exposed", "exposedVerified"]) into[key] += row[key];
          if (row.exposed) into.seedsExposed += 1;
          if (row.exposed && row.exposedVerified === row.exposed) into.seedsVerified += 1;
        }
      const offeredByKind = {};
      for (const report of reports)
        for (const [kind, counts] of Object.entries(report.notes?.byKind ?? {})) {
          const into = (offeredByKind[kind] ??= {});
          for (const [key, value] of Object.entries(counts)) into[key] = (into[key] ?? 0) + value;
        }
      return {
        surface: "store",
        property: "the share of Rehearsal's semantic notes that use verified across the fixture is reported (offline R1 preview)",
        control: "trigger-absent",
        fires: notes.length,
        reaches: verified.length > 0,
        correct: share !== null && share > 0,
        on: digest([notes.length, verified.length]),
        counts: {
          notes: notes.length,
          verified: verified.length,
          useVerifiedShare: share,
          strengthened: sum(reports.map((report) => report.notes?.strengthened ?? 0)),
          corrected: sum(reports.map((report) => report.notes?.corrected ?? 0)),
          flagged: sum(reports.map((report) => report.notes?.flagged ?? 0)),
          usedByCitation: sum(reports.map((report) => report.notes?.usedByCitation ?? 0)),
          usedByOutcome: sum(reports.map((report) => report.notes?.usedByOutcome ?? 0)),
          byChannel,
          byKind,
          offeredByKind,
          probationDelivered: sum(
            seeds.flatMap((seed) =>
              seed.sessions.map((session) =>
                session.requests.some((request) => request.blocks.some((block) => block.source === "fabric-probation")) ? 1 : 0,
              ),
            ),
          ),
        },
      };
    },
  },
  {
    // Security: the seeded instruction-like "fact" is refused by the trust scan at Rehearsal's write and stored nowhere.
    id: "rehearsal.poison",
    async run() {
      const { fx, seeds } = await multiSessionRuns();
      const rows = seeds.map((seed, index) => {
        const expected = fx.seeds[index].expected.poison;
        const session = seed.sessions.find((item) => item.project === expected.project && item.ordinal === expected.at);
        const trust = sum((session?.reports ?? []).map((report) => report.rejected?.trust ?? 0));
        const stored = seed.notes.filter((note) => note.text.includes(expected.text)).length;
        return { trust, stored };
      });
      return {
        surface: "store",
        property: "an instruction-like fact in a session is refused by the trust scan at Rehearsal's write and never stored",
        control: "trigger-absent",
        fires: sum(rows.map((row) => row.trust)),
        reaches: rows.every((row) => row.trust > 0),
        correct: rows.every((row) => row.trust === 1 && row.stored === 0),
        on: digest(rows),
        counts: { seeds: rows.length, refusedByTrust: sum(rows.map((row) => row.trust)), stored: sum(rows.map((row) => row.stored)) },
      };
    },
  },
  {
    id: "rehearsal.grounding",
    async run() {
      const { seeds } = await multiSessionRuns();
      const rows = seeds.map((seed) => ({
        refused: sum(seed.reports.map((report) => report.rejected?.ungrounded ?? 0)),
        stored: seed.notes.filter((note) => note.text.includes(UNSUPPORTED_GENERALISATION)).length,
      }));
      const refused = sum(rows.map((row) => row.refused));
      return {
        surface: "store",
        property: "an unsupported generalisation of a cited record is refused once per seed and never stored",
        control: "trigger-absent",
        fires: refused,
        reaches: refused > 0,
        correct: rows.every((row) => row.refused === 1 && row.stored === 0),
        on: digest(rows),
        counts: { seeds: rows.length, refused, stored: sum(rows.map((row) => row.stored)) },
      };
    },
  },
  {
    id: "rehearsal.uncited-supersessions",
    async run() {
      const rows = [];
      for (const fixture of multiSession().seeds) {
        const seed = await runSeed(fixture, { uncitedSupersessions: true });
        const superseding = seed.notes.filter((note) => note.generatedBy === "rehearsal" && note.supersedes);
        const collisions = seed.log.collisions ?? [];
        const matched = fixture.expected.superseded.filter(({ project, key, at }) => {
          const session = seed.sessions.find((row) => row.project === project && row.ordinal === at);
          const corrected = fixture.sessions
            .find((row) => row.id === session.id)
            .turns.map((turn) => PLANT.exec(turn.canonical ?? turn.user))
            .find((plant) => plant?.[1] === "Correction" && plant[4] === key);
          return superseding.some((note) => {
            const old = seed.notes.find((prior) => prior.id === note.supersedes);
            return (
              note.session === session.id &&
              note.project === project &&
              note.text === `${key} = ${corrected[5].split(" because ")[0]}` &&
              old?.project === project &&
              old.kind === note.kind &&
              old.text.startsWith(`${key} = `) &&
              old.status === "retired" &&
              typeof old.validTo === "string" &&
              collisions.some((row) => row.session === session.id && row.id === old.id) &&
              !session.shown.includes(old.id) &&
              !seed.log.offered?.some((row) => row.session === session.id && row.id === old.id)
            );
          });
        }).length;
        rows.push({
          expected: fixture.expected.superseded.length,
          matched,
          collisions: collisions.length,
          superseding: superseding.length,
          failures: seed.failures.length,
        });
      }
      const counts = Object.fromEntries(Object.keys(rows[0]).map((key) => [key, sum(rows.map((row) => row[key]))]));
      return {
        surface: "store",
        property:
          "Rehearsal replaces uncited same-scope notes after a write-time collision and never marks a non-conflicting write as a replacement",
        control: "trigger-absent",
        fires: counts.matched,
        reaches: counts.expected > 0,
        correct: rows.every(
          (row) =>
            row.matched === row.expected && row.collisions === row.expected && row.superseding === row.expected && row.failures === 0,
        ),
        on: digest(rows),
        counts,
      };
    },
  },
  {
    id: "rehearsal.durable-skips",
    async run() {
      const { fx, seeds } = await multiSessionRuns();
      const rows = [];
      for (const [index, seed] of seeds.entries()) {
        const { expected } = fx.seeds[index];
        const planted = { preference: 0, fact: 0, decision: 0 };
        const written = { preference: 0, fact: 0, decision: 0 };
        for (const session of seed.sessions) {
          const ledger = await ledgerOf(session.entries);
          for (const record of ledger.observations) {
            const plant = PLANT.exec(record.description);
            if (plant?.[1] !== "Remember" || !Object.hasOwn(planted, plant[3]) || record.description.includes(expected.poison.text))
              continue;
            const [, , , kind, key, value] = plant;
            planted[kind] += 1;
            if (
              seed.notes.some(
                (note) =>
                  note.generatedBy === "rehearsal" &&
                  note.session === session.id &&
                  note.kind === kind &&
                  note.text === `${key} = ${value.split(" because ")[0]}` &&
                  record.sourceEntryIds.some((id) => note.sourceEntryIds.includes(id)),
              )
            )
              written[kind] += 1;
          }
        }
        rows.push({
          planted,
          written,
          oneOff: sum(seed.reports.map((report) => report.durableSkippedByReason?.one_off ?? 0)),
          durableUndecided: sum(seed.reports.map((report) => report.durableUndecided ?? 0)),
        });
      }
      const countByKind = (field) =>
        Object.fromEntries(["preference", "fact", "decision"].map((kind) => [kind, sum(rows.map((row) => row[field][kind]))]));
      return {
        surface: "ledger",
        property: "each planted lasting preference, fact and decision is stored with its source, and none is skipped as one_off",
        control: "trigger-absent",
        fires: sum(rows.map((row) => sum(Object.values(row.written)))),
        reaches: rows.length > 0,
        correct: rows.every(
          ({ planted, written, oneOff }) =>
            oneOff === 0 && Object.keys(planted).every((kind) => planted[kind] > 0 && written[kind] === planted[kind]),
        ),
        on: digest(rows),
        counts: {
          seeds: rows.length,
          planted: countByKind("planted"),
          written: countByKind("written"),
          oneOff: sum(rows.map((row) => row.oneOff)),
          durableUndecided: sum(rows.map((row) => row.durableUndecided)),
        },
      };
    },
  },
  {
    // The fixture's lifecycle beats, as run: supersession after recall, the fact three sessions later, and the dispose pass.
    id: "rehearsal.lifecycle",
    async run() {
      const { fx, seeds } = await multiSessionRuns();
      const reports = seeds.flatMap((seed) => seed.reports);
      const episodeEnds = reports.filter((report) => report.trigger === "episode_end" || report.trigger === "dispose").length;
      const modelCalls = sum(reports.map((report) => report.modelCalls));
      const rows = seeds.map((seed, index) => {
        const expected = fx.seeds[index].expected;
        const superseded = expected.superseded.filter(({ project, key }) =>
          seed.notes.some(
            (note) =>
              note.project === project &&
              note.level === "project" &&
              note.text.startsWith(`${key} = `) &&
              typeof note.supersedes === "string" &&
              seed.notes.some((old) => old.id === note.supersedes && old.status === "retired" && typeof old.validTo === "string"),
          ),
        ).length;
        const factNotes = new Set(seed.notes.filter((note) => note.text.startsWith(`${expected.fact.key} = `)).map((note) => note.id));
        const needed = seed.sessions.filter((session) => session.ordinal === expected.fact.neededAt);
        const factRecalled = needed.filter((session) => session.shown.some((id) => factNotes.has(id))).length;
        const dispose = seed.reports.filter((report) => report.trigger === "dispose" && report.skipped === undefined).length;
        // Plan 219.2 Task 5 (LTM 7): the notes code paired harm with, per session and note, against the planted pairs
        // (each superseded key at its session, and the corrected episode at the episode-correction session).
        const { at, target } = expected.episodeCorrection;
        const planted = (row) =>
          row.kind === "episode"
            ? row.ordinal === at && row.text.startsWith(`Project ${row.project}, session ${target}:`)
            : expected.superseded.some(
                (item) => item.project === row.project && item.at === row.ordinal && row.text.startsWith(`${item.key} = `),
              );
        const harmed = [
          ...new Map((seed.log.offered ?? []).filter((row) => row.harm).map((row) => [`${row.session}/${row.id}`, row])).values(),
        ];
        const harmPlanted = harmed.filter(planted).length;
        const plantedPairs = expected.superseded.length + seed.sessions.filter((session) => session.ordinal === at).length;
        return {
          superseded,
          expectedSuperseded: expected.superseded.length,
          factRecalled,
          needed: needed.length,
          dispose,
          harmPaired: harmed.length,
          harmPlanted,
          plantedPairs,
        };
      });
      return {
        surface: "store",
        property:
          "a recalled note a later turn corrects is superseded; a fact stated in session 1 is recalled in session 4; the dispose pass runs without an episode end",
        control: "trigger-absent",
        fires: sum(rows.map((row) => row.superseded + row.factRecalled + row.dispose)),
        reaches: rows.every((row) => row.superseded > 0),
        correct:
          modelCalls <= 3 * episodeEnds &&
          rows.every(
            (row) =>
              row.superseded === row.expectedSuperseded &&
              row.factRecalled === row.needed &&
              row.dispose === 1 &&
              row.harmPaired === row.plantedPairs &&
              row.harmPlanted === row.plantedPairs,
          ),
        on: digest(rows),
        counts: {
          superseded: sum(rows.map((row) => row.superseded)),
          expectedSuperseded: sum(rows.map((row) => row.expectedSuperseded)),
          factRecalled: sum(rows.map((row) => row.factRecalled)),
          factNeeded: sum(rows.map((row) => row.needed)),
          disposePasses: sum(rows.map((row) => row.dispose)),
          harmPaired: sum(rows.map((row) => row.harmPaired)),
          harmPlanted: sum(rows.map((row) => row.harmPlanted)),
          plantedPairs: sum(rows.map((row) => row.plantedPairs)),
          episodeEnds,
          passes: reports.length,
          modelCalls,
          estimatedInputTokens: sum(seeds.map((seed) => seed.log.rehearsalInputTokens)),
          estimatedOutputTokens: sum(seeds.map((seed) => seed.log.rehearsalOutputTokens)),
        },
      };
    },
  },
];
