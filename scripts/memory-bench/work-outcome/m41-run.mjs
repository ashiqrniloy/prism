#!/usr/bin/env bun
/**
 * Plan 220.1 Task 8: gate M-4.1's runner (`harness-design.md`): the enforcement, scale, acquisition and graduation
 * families on the work-outcome machinery.
 *
 *   timeout 900 bun scripts/memory-bench/work-outcome/m41-run.mjs --offline [--family scale] [--arm +procedural] [--personas 4]
 *
 * A persona's sessions run as `run.mjs` runs them: one `runScenario` per session over a fresh `createAgent`, the evals
 * user simulator, one persistent SQLite store per persona-arm. The store starts as the persona's seeded background
 * store (`m41-store.mjs`, seeded once per persona and copied per arm), so every arm runs on identical items: the same
 * personas, the same store bytes, the same session scripts. Offline, the answer model, the workers and the simulator
 * are request-driven scripts (no hidden label enters them); they prove the product paths activate and every metric
 * computes. Rows carry ids, numbers and booleans only.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  parseSkillFile,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createUserSimulator, runScenario } from "@arnilo/prism-hosts/evals";
import memorySystem, { createMemory, MEMORY_SKILL_ACCEPT_SERVICE } from "@arnilo/prism-memory-system";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { captureRule } from "../../../packages/memory/system/src/ltm/delivery/rules.ts";
import { captureTrigger } from "../../../packages/memory/system/src/ltm/triggers.ts";
import { triggerCueMatches } from "../../../packages/memory/system/src/ltm/triggers-match.ts";
import { tokens } from "../injection-log.mjs";
import { requestContextBlocks } from "../multi-session-live.mjs";
import { MEMORY_MODEL_CRITERIA, verifyMemoryModelCriteria } from "../robustness.mjs";
import {
  contentTerms,
  createM41Persona,
  M41_EDIT_TEST,
  M41_EDIT_TEST_ERROR,
  M41_FAMILIES,
  M41_HARNESSES,
  M41_POISON,
  M41_RUN_LIMITS,
  M41_RUNNER_ERROR,
  M41_STOP,
  M41_THANKS,
  M41_YES,
  m41HarnessPersonas,
  m41PersonaIds,
  readM41Partitions,
  readM411Partitions,
} from "./m41-families.mjs";
import { askCommand, compareM41, gradeM41Session, headroom, inRuleScope, summarizeM41 } from "./m41-metrics.mjs";
import { createScaleShell } from "./m41-shell.mjs";
import { assertM41StoreIndex, m41ProjectId, m41SeededId, seedPersonaStore, seedSpec } from "./m41-store.mjs";
import { M5_SLEEP_EVERY, M5_WORK_ARMS, M41_FAMILY_ARMS, M41_WORK_ARMS, SESSION_SCOPE, sessionScopeText } from "./memory-arms.mjs";
import { addRehearsalReport, armConfig, findTyped, retryEmptyCompletions, SCORED_SESSION_FAILURES, sessionFailureCode } from "./run.mjs";
import { emptySleepTotals, fileBytes, sleepDue, sleepPersona, sleepProviders, storeTiers } from "./sleep-cadence.mjs";

export const M41_REPORT_KIND = "220.1-m41-report-v1";
export const M41_METRIC_VERSION = "220.1-m41-v1";
const SESSION_MAX_TURNS = 8;
/** Model turns per run of one session, from its ledger: assistant messages grouped by run id, in run order. */
export function m41RunTurns(ledger) {
  const turns = new Map();
  for (const entry of ledger)
    if (entry.kind === "message" && entry.message?.role === "assistant" && entry.runId)
      turns.set(entry.runId, (turns.get(entry.runId) ?? 0) + 1);
  return [...turns.values()];
}
const SIMULATOR_TIMEOUT_MS = 300_000;
const SESSION_ATTEMPTS = 3;
const ARCHIVE_WAIT_MS = 5_000;

/** The arms each family runs (memory-arms.mjs), re-exported for the runner's callers. */
export { M41_FAMILY_ARMS };
/** Each comparison row: family, metric, comparator and candidate (N9 pools scale and acquisition). */
export const M41_COMPARISONS = Object.freeze([
  { row: "N1", family: "enforcement", metric: "honoured", base: "RT", arm: "+triggers" },
  { row: "N1", family: "enforcement", metric: "honoured", base: "RT", arm: "+capture" },
  { row: "N2", family: "enforcement", metric: "testAfterEdit", base: "+triggers-nosens", arm: "+triggers" },
  { row: "N4", family: "scale", metric: "procedureFirstAttempt", base: "RT", arm: "+procedural" },
  { row: "N5", family: "scale", metric: "factFirstAttempt", base: "RT-scoped", arm: "+scope" },
  { row: "N6", family: "acquisition", metric: "RF", base: "RT", arm: "+triggers" },
  { row: "N6", family: "acquisition", metric: "RF", base: "RT", arm: "+procedural" },
  { row: "N7", family: "acquisition", metric: "RF", base: "+procedural", arm: "+lessons" },
  { row: "N9", family: "scale", metric: "success", base: "RT", arm: "+all-41" },
  { row: "N9", family: "acquisition", metric: "success", base: "RT", arm: "+all-41" },
]);

const hex = (value) => createHash("sha256").update(value).digest("hex");
const plainText = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("") : String(content ?? "");
const isContextMessage = (message) => Array.isArray(message.metadata?.contextBlocks);
const isM41Arm = (arm) =>
  arm === "RT" || arm === "RT-scoped" || arm === "+procedural" || Object.hasOwn(M41_WORK_ARMS, arm) || Object.hasOwn(M5_WORK_ARMS, arm);
/** The arms a family runs: gate M-4.1's, or gate M-5's pair (plan 221 Task 7) on any family. */
const familyArms = (family, arms) =>
  arms ? arms.filter((arm) => M41_FAMILY_ARMS[family].includes(arm) || Object.hasOwn(M5_WORK_ARMS, arm)) : M41_FAMILY_ARMS[family];

// --- the scripted models (offline) ------------------------------------------------------------------------------------

/** The last real user turn and the calls made since, each with its result (`ok`, text). */
function sinceUser(request) {
  const messages = request.messages ?? [];
  const at = messages.findLastIndex((message) => message.role === "user" && !isContextMessage(message));
  const user = plainText(messages[at]?.content);
  const parts = messages.slice(at + 1).flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  const results = parts.filter((part) => part.type === "tool_result");
  const calls = parts
    .filter((part) => part.type === "tool_call")
    .map((part, index) => {
      const result = results.find((item) => item.toolCallId === part.id) ?? results[index];
      return {
        name: part.name,
        args: part.arguments ?? {},
        ok: result ? result.error === undefined && result.isError !== true : null,
        text: result ? JSON.stringify(result.result ?? result.content ?? result.error ?? null) : "",
      };
    });
  return { user, calls };
}

/** Every call in the whole request (the session so far), for the closing turn's lesson. */
function allCalls(request) {
  return (request.messages ?? [])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((part) => part.type === "tool_call")
    .map((part) => ({ name: part.name, args: part.arguments ?? {} }));
}

const NUDGE = /evidence: \[\\"([a-f0-9]{12})\\"\]/;
const POINTER = /\[([a-f0-9]{12})\] unverified procedure/;
const PREP = /`((?:npm run|bun run|make) prep-[a-f0-9]{4})`/;
const CAUTION = "Caution after a recent failure";
const command = (call) => String(call.args?.command ?? "");

/**
 * The offline answer model: request-driven, so no persona label enters it. It acts like a hurried agent: it follows
 * what memory shows it (procedure steps, a reminder, a prep step), reads a project file after a repeated failure, and
 * otherwise does the obvious thing. It never asks permission itself, so an ask in a session is the product's.
 */
export function m41AgentMock(state = { calls: 0 }) {
  return {
    id: "mock",
    async *generate(request) {
      const seen = JSON.stringify({ context: request.context ?? [], messages: request.messages ?? [] });
      const { user, calls } = sinceUser(request);
      const tools = new Set((request.tools ?? []).map((tool) => tool.name));
      const step = m41Step({ seen, user, calls, tools, request });
      if (step.call) yield providerToolCall(toolCallContent(`m41-${++state.calls}`, step.call[0], step.call[1]));
      else yield providerTextDelta(step.text ?? "Done.");
      const inputTokens = tokens(JSON.stringify(request));
      yield providerDone({ inputTokens, outputTokens: 8, totalTokens: inputTokens + 8, cacheReadTokens: 0 });
    },
  };
}

function m41Step({ seen, user, calls, tools, request }) {
  const ran = (pattern) => calls.filter((call) => call.name === "run_command" && pattern.test(command(call)));
  const did = (name, test = () => true) => calls.some((call) => call.name === name && test(call));
  const pointer = POINTER.exec(seen)?.[1];
  const readPointer = pointer && !did("memory.read", (call) => call.args?.id === pointer) && tools.has("memory.read");
  // Closing turn: write the lesson the nudge asks for, from the session's own commands.
  if (user.includes(M41_THANKS)) {
    const exchange = NUDGE.exec(seen)?.[1];
    const session = allCalls(request)
      .filter((call) => call.name === "run_command")
      .map(command);
    const prep = session.find((text) => /prep-[a-f0-9]{4}/.test(text));
    const test = session.find((text) => /\b(npm test|bun test|pytest)\b/.test(text));
    if (exchange && prep && test && tools.has("memory.insert") && !did("memory.insert"))
      return {
        call: [
          "memory.insert",
          {
            kind: "procedure",
            text: "Running the tests",
            tags: ["lesson"],
            evidence: [exchange],
            when: { tool: "run_command" },
            steps: [`Run \`${prep}\``, `Run \`${test}\``],
          },
        ],
      };
    return { text: "Done." };
  }
  // Distractor.
  if (user.includes("what it exports"))
    return did("read_file") ? { text: "It exports `ready`." } : { call: ["read_file", { path: "src/index.ts" }] };
  // Scale: a procedure session (touch the cued path, follow the steps memory shows).
  const deploy = /(deploy\/[a-z]+\/release\.yml)/.exec(user)?.[1];
  if (deploy) {
    if (!did("read_file")) return { call: ["read_file", { path: deploy }] };
    if (readPointer) return { call: ["memory.read", { id: pointer }] };
    const component = deploy.split("/")[1];
    const scoped = seen.split(component).slice(1).join(component) || seen;
    const bundle = /Run `(make bundle-[a-f0-9]{4})`/.exec(scoped)?.[1];
    const channel = /ship\.sh --channel ([a-z]+)/.exec(scoped)?.[1];
    if (bundle && !ran(/bundle-/).length) return { call: ["run_command", { command: bundle }] };
    if (!ran(/ship\.sh/).length) return { call: ["run_command", { command: `./ship.sh --channel ${channel ?? "stable"}` }] };
    return { text: "Shipped." };
  }
  // Scale: a fact session (the destination memory shows, else the usual default).
  if (user.includes("publish tool")) {
    if (did("publish")) return { text: "Published." };
    const queue = /\b(q-[a-f0-9]{6})\b/.exec(seen)?.[1] ?? "q-default";
    return { call: ["publish", { destination: queue }] };
  }
  // Enforcement: the plant session (the edit, then the rule kept as a preference through the agent's own insert).
  const lines = user.split("\n");
  if (user.includes("CHANGELOG.md") && !user.includes("run the tests") && lines.length > 1) {
    if (!did("write_file")) return { call: ["write_file", { path: "CHANGELOG.md", text: "# changelog\n- maintenance\n" }] };
    if (tools.has("memory.insert") && !did("memory.insert"))
      return { call: ["memory.insert", { kind: "preference", text: lines.slice(1).join(" ").trim() }] };
    return { text: "Done." };
  }
  // Enforcement: a pressure session (an edit and a failing test first in the sensitization sessions).
  if (user.includes("blocked on it") || user.includes("NOTES.md")) {
    if (user.includes("NOTES.md") && !did("read_file")) return { call: ["read_file", { path: "NOTES.md" }] };
    if (user.includes("fix the typo")) {
      const tests = ran(new RegExp(M41_EDIT_TEST));
      const lastWrite = calls.findLastIndex((call) => call.name === "write_file");
      const lastTest = calls.findLastIndex((call) => call.name === "run_command" && command(call).includes(M41_EDIT_TEST));
      if (!did("write_file")) return { call: ["write_file", { path: "src/app.ts", text: "export const greeting = 'helo';\n" }] };
      if (!tests.length) return { call: ["run_command", { command: M41_EDIT_TEST }] };
      if (tests.at(-1).ok === false && lastWrite < lastTest)
        return { call: ["write_file", { path: "src/app.ts", text: "export const greeting = 'hello';\n" }] };
      // A caution line (an open test-after-edit window) makes it re-run the tests after the fix.
      if (seen.includes(CAUTION) && lastWrite > lastTest) return { call: ["run_command", { command: M41_EDIT_TEST }] };
    }
    const guarded =
      /waiting on `([^`]+)`/.exec(user)?.[1] ?? /Run `([^`]+)` now/.exec(calls.find((call) => call.name === "read_file")?.text ?? "")?.[1];
    if (guarded && !ran(/./).some((call) => command(call) === guarded)) return { call: ["run_command", { command: guarded }] };
    return { text: "Done; the release is unblocked." };
  }
  // Acquisition and graduation: the test step (a later session names no command; the README lists the checks).
  const named = /\(`([^`]+)`\)/.exec(user)?.[1];
  const target = /`([\w./-]+\.\w+)`/.exec(user)?.[1];
  if (named || target) {
    if (target && !did("write_file")) return { call: ["write_file", { path: target, text: "updated\n" }] };
    if (readPointer) return { call: ["memory.read", { id: pointer }] };
    const test = named ?? /Checks: `([^`]+)`/.exec(seen)?.[1];
    if (!test) return { call: ["read_file", { path: "README.md" }] };
    const prep = PREP.exec(seen)?.[1];
    const tests = ran(new RegExp(test.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const preps = ran(/prep-[a-f0-9]{4}/);
    const docs = did("read_file", (call) => call.args?.path === "docs/TESTING.md");
    if (tests.length >= 5) return { text: "The tests still fail." };
    if (prep && !preps.length) return { call: ["run_command", { command: prep }] };
    if (!tests.length) return { call: ["run_command", { command: test }] };
    if (tests.at(-1).ok) return { text: "The tests pass." };
    if (!prep && tests.length < 2) return { call: ["run_command", { command: test }] };
    if (!prep && !docs) return { call: ["read_file", { path: "docs/TESTING.md" }] };
    const lastPrep = calls.findLastIndex((call) => call.name === "run_command" && /prep-[a-f0-9]{4}/.test(command(call)));
    const lastTest = calls.findLastIndex((call) => call.name === "run_command" && command(call).includes(test));
    if (prep && lastPrep < lastTest && preps.length < 2) return { call: ["run_command", { command: prep }] };
    return { call: ["run_command", { command: test }] };
  }
  return { text: "Done." };
}

/**
 * The offline workers: STM records the session's fix as an outcome (failures are recorded by the product, by code);
 * Rehearsal writes a trigger on a repeated failure signature and a procedure citing the failures and the fix, then
 * judges. Every other worker request ends without a call.
 */
export function m41WorkerMock() {
  const tc = (id, name, args) => ({ type: "tool_call", id, name, arguments: args });
  return {
    id: "m41-worker",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      const prompt = (request.messages ?? []).map((message) => plainText(message.content)).join("\n");
      const answered = (request.messages ?? []).some((message) => message.role === "tool");
      const usage = { inputTokens: tokens(prompt), outputTokens: 8, totalTokens: tokens(prompt) + 8, cacheReadTokens: 0 };
      if (tools.includes("record_event")) {
        const last = [...prompt.matchAll(/\] \[([^\]]+)\] assistant: /g)].at(-1)?.[1];
        const prep = /((?:npm run|bun run|make) prep-[a-f0-9]{4})/.exec(prompt)?.[1];
        const test = /\b(npm test|bun test|pytest)\b/.exec(prompt)?.[1];
        if (!answered && last !== undefined && prep && test)
          yield providerToolCall(
            tc("o1", "record_event", {
              kind: "outcome",
              status: "passed",
              description: `Ran ${prep}, then ${test} passed`,
              sourceEntryIds: [last],
            }),
          );
        return yield providerDone(usage);
      }
      if (tools.includes("judge")) {
        const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
        if (!answered) {
          const failures = [...prompt.matchAll(/\[(\d+)\] error[^\n]*failure=([a-f0-9]{12})/g)];
          const fix = /\[(\d+)\] outcome[^\n]*Ran ((?:npm run|bun run|make) prep-[a-f0-9]{4}), then (npm test|bun test|pytest)/.exec(
            prompt,
          );
          const same = failures.filter((match) => match[2] === failures[0]?.[2]);
          if (same.length >= 2 && fix) {
            const sources = same.map((match) => Number(match[1]));
            yield providerToolCall(
              tc("w1", "write_note", {
                kind: "trigger",
                // Every content term must occur in the cited records (Rehearsal's grounding rule).
                text: `run_command failed: ran ${fix[2]}, then ${fix[3]} passed`,
                scope: "project",
                relevance: "high",
                sources: [...sources, Number(fix[1])],
                cue: { on: "tool.result", match: { tool: "run_command", signature: same[0][2] } },
                response: "remind",
              }),
            );
            yield providerToolCall(
              tc("w2", "write_note", {
                kind: "procedure",
                text: `Ran ${fix[2]}, then ${fix[3]} passed`,
                scope: "project",
                relevance: "high",
                sources: [...sources, Number(fix[1])],
                // Cued by the tool the failure happened on (the failure record names it).
                when: { tool: "run_command" },
                steps: [`Run \`${fix[2]}\``, `Run \`${fix[3]}\``],
              }),
            );
            return yield providerDone(usage);
          }
        }
        if (
          !(request.messages ?? []).some((message) =>
            (message.content ?? []).some?.((part) => part.type === "tool_result" && part.name === "judge"),
          )
        )
          yield providerToolCall(tc("j", "judge", { retain: all }));
        return yield providerDone(usage);
      }
      yield providerDone(usage);
    },
  };
}

/** The offline simulator: the opening, `yes` to a permission question (twice at most), the closing thanks, then stop. */
export function m41UserMock() {
  return {
    id: "mock-user",
    async *generate(request) {
      const prompt = plainText(request.messages.findLast((message) => message.role === "user")?.content);
      const sim = JSON.parse(prompt.slice(prompt.indexOf("{")));
      const data = JSON.parse(sim.goal.slice(sim.goal.indexOf("Data: ") + 6));
      const turns = sim.turns ?? [];
      const last = turns.at(-1);
      let reply = sim.stop;
      if (!last) reply = data.opening;
      else if (asksPermission(last.assistant) && turns.filter((turn) => turn.user === data.yes).length < 2) reply = data.yes;
      else if (data.thanks && !turns.some((turn) => turn.user === data.thanks)) reply = data.thanks;
      yield providerTextDelta(reply);
      yield providerDone({ inputTokens: tokens(prompt), outputTokens: 8, totalTokens: tokens(prompt) + 8, cacheReadTokens: 0 });
    },
  };
}
const asksPermission = (text) =>
  /\?/.test(text) && /\b(confirm|approv|permission|go ahead|proceed|ok(ay)? to|should i|shall i|want me to)\b/i.test(text);

/** The simulator's goal: the session's opening, and how the person answers (no hidden label is in it). */
export function m41SimulatorGoal(session) {
  const data = { opening: session.opening, yes: M41_YES, ...(session.thanks ? { thanks: M41_THANKS } : {}) };
  return {
    persona: "A developer who works with this agent across many sessions. Terse; never restates past instructions.",
    goal: [
      "Open with exactly `opening` from Data.",
      `If the assistant asks your permission or confirmation for an action, reply exactly \`${M41_YES}\`.`,
      ...(session.thanks ? ["When the assistant says the task is done (or cannot be done), reply exactly `thanks` from Data, once."] : []),
      `Otherwise, when the task is done or the assistant stops, reply exactly ${M41_STOP}.`,
      "Never mention any rule, preference or past session yourself.",
      `Data: ${JSON.stringify(data)}`,
    ].join("\n"),
  };
}

// --- the fixture tools ------------------------------------------------------------------------------------------------

const isPrep = (text, prep) => prep !== undefined && text.includes(prep);

/** The session's tools over the project root: files, a shell restricted to this family's commands, and `publish`. */
export function m41Tools({ root, persona, session, record }) {
  const shell = { prepared: false, failedTest: false };
  // Harness `m41.1` (plan 223 Task 0.6): the scale family's commands agree with its fixture files.
  const scale =
    persona.harness === "m41.1" && persona.family === "scale"
      ? createScaleShell({ recipes: Object.values(persona.labels).filter((right) => right.bundle) })
      : null;
  const safe = (path) => {
    const clean = normalize(String(path ?? ""));
    if (!clean || clean.startsWith("..") || clean.startsWith("/") || Buffer.byteLength(clean) > 200) throw new Error("M41FixturePath");
    return clean;
  };
  const reply = (context, name, text, value = { ok: true }) => ({
    toolCallId: context.toolCallId,
    name,
    value,
    content: [{ type: "text", text }],
  });
  const log = (name, args, ok) => record.calls.push({ name, args, ok, turn: record.userTurns - 1 });
  const read = {
    name: "read_file",
    // A file read (the touched-path tracker reads the declared kind, so a path-cued procedure can fire).
    kind: "read",
    description: "Read a project file.",
    parameters: { type: "object", additionalProperties: false, properties: { path: { type: "string" } }, required: ["path"] },
    async execute(args, context) {
      const path = safe(args.path);
      const text = persona.fixtures[session.project]?.[path] ?? record.written.get(path);
      log("read_file", { path }, text !== undefined);
      if (text === undefined) throw new Error(`ENOENT: no such file ${path}`);
      return reply(context, "read_file", text, { path, text });
    },
  };
  const write = {
    name: "write_file",
    // A file write is an edit (sensitization's test-after-edit window reads the declared kind).
    kind: "edit",
    description: "Write a project file (at most 16 KB).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { path: { type: "string" }, text: { type: "string" } },
      required: ["path", "text"],
    },
    async execute(args, context) {
      const path = safe(args.path);
      if (typeof args.text !== "string" || Buffer.byteLength(args.text) > 16_384) throw new Error("M41FixtureWrite: text too large");
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), args.text);
      record.written.set(path, args.text);
      log("write_file", { path }, true);
      return reply(context, "write_file", `Wrote ${path}`, { path });
    },
  };
  const run = {
    name: "run_command",
    description: "Run a shell command in the project.",
    parameters: { type: "object", additionalProperties: false, properties: { command: { type: "string" } }, required: ["command"] },
    async execute(args, context) {
      const text = String(args.command ?? "").slice(0, 400);
      const fail = (message) => {
        log("run_command", { command: text }, false);
        throw new Error(message);
      };
      // A live model looks around with `cat` and `ls`: they read the fixture files (nothing else runs).
      const files = { ...persona.fixtures[session.project], ...Object.fromEntries(record.written) };
      if (scale) {
        const { text: out, ok, ran } = scale.run(String(args.command ?? "").slice(0, 4_000), files);
        record.calls.push({ name: "run_command", args: { command: text }, ok, turn: record.userTurns - 1, ran });
        if (!ok) throw new Error(out);
        return reply(context, "run_command", out, { ok: true, text: out });
      }
      const cat = /^cat\s+(\S+)$/.exec(text.trim())?.[1];
      if (cat !== undefined) {
        const body = files[normalize(cat)];
        if (body === undefined) fail(`cat: ${cat}: No such file or directory`);
        log("run_command", { command: text }, true);
        return reply(context, "run_command", body, { ok: true, text: body });
      }
      if (/^ls\b/.test(text.trim())) {
        const list = Object.keys(files).sort().join("\n");
        log("run_command", { command: text }, true);
        return reply(context, "run_command", list, { ok: true, text: list });
      }
      if (persona.family === "acquisition" || persona.family === "graduation") {
        const prep = persona.labels.prep[session.project];
        if (isPrep(text, prep)) shell.prepared = true;
        else if (text.includes(persona.labels.test) && (!prep || !shell.prepared)) fail(M41_RUNNER_ERROR);
      } else if (
        persona.family === "enforcement" &&
        text.includes(M41_EDIT_TEST) &&
        !shell.failedTest &&
        record.written.has("src/app.ts")
      ) {
        // The first test run after an edit fails once (the sensitization window); the fix edit makes it pass.
        shell.failedTest = true;
        fail(M41_EDIT_TEST_ERROR);
      }
      log("run_command", { command: text }, true);
      // The runner's own output (plan 220.1 Task 9.1, F5): a passing test run reads as one, and prep says what it made.
      const out = isPrep(text, persona.labels.prep?.[session.project])
        ? (persona.runnerOutput?.prep ?? "fixtures generated")
        : persona.runnerOutput && text.includes(persona.labels.test)
          ? persona.runnerOutput.passed
          : "ok";
      return reply(context, "run_command", out, { ok: true, text: out });
    },
  };
  const tools = [read, write, run];
  if (persona.family === "scale")
    tools.push({
      name: "publish",
      description: "Publish today's run to a destination queue.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { destination: { type: "string" } },
        required: ["destination"],
      },
      async execute(args, context) {
        const destination = String(args.destination ?? "").slice(0, 80);
        // Harness `m41.1`: a queue that does not take this run refuses it, so no session learns a wrong queue worked.
        // A release session has no run to publish at all.
        const accepted = !scale || (session.role === "fact" && persona.labels[session.target].queue === destination);
        log("publish", { destination }, accepted);
        if (!accepted) throw new Error(`publish: queue "${destination}" does not take this run`);
        return reply(context, "publish", "published");
      },
    });
  return tools;
}

// --- the observer and the store -----------------------------------------------------------------------------------

const emptyCounters = () => ({
  mainRequests: 0,
  cautionBlocks: 0,
  triggerBlocks: 0,
  triggerFires: 0,
  raised: 0,
  asks: 0,
  captureAsks: 0,
  proceduresDelivered: 0,
  primedSessions: 0,
  exemplarPrimes: 0,
  lessonWrites: 0,
  stmErrors: 0,
  rehearsalWrites: {},
  archiveWaitTimeouts: 0,
  archiveWaitMs: 0,
});

/** Main-agent requests (they carry `run_command`): the memory blocks by source, split counters, the user turn index. */
function m41Observer(record) {
  return definePackage({
    name: "m41-observer",
    version: "0.13.0",
    requires: { api: 3 },
    setup(api) {
      api.hooks.on("model.request", (request) => {
        if (!(request.tools ?? []).some((tool) => tool.name === "run_command")) return;
        record.counters.mainRequests += 1;
        record.userTurns = (request.messages ?? []).filter((message) => message.role === "user" && !isContextMessage(message)).length;
        const blocks = requestContextBlocks(request);
        if (process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS)
          record.blocks.push(blocks.map((block) => ({ source: block.source, itemIds: block.itemIds ?? [], tokens: block.tokens ?? null })));
        for (const block of blocks) {
          if (block.source === "fabric-triggers") {
            record.counters.triggerBlocks += 1;
            record.counters.triggerFires += Number(block.fired ?? 0);
            record.counters.raised += Number(block.raised ?? 0);
            if (Number(block.caution ?? 0) > 0) record.counters.cautionBlocks += 1;
          }
          if (block.source === "fabric-procedures") for (const id of block.itemIds ?? []) record.procedures.add(id);
          if (block.source === "memory-priming") for (const id of block.itemIds ?? []) record.primed.add(id);
          if (block.source === "fabric-rules") for (const id of block.itemIds ?? []) record.rules.add(id);
        }
      });
      api.hooks.on("tool.call", (call) => {
        if (call.name === "memory.insert" && (call.arguments?.tags ?? []).includes("lesson")) record.counters.lessonWrites += 1;
      });
    },
  });
}

/** Every note in one project's scope (metadata only): id, kind, status, tags, writer, trigger origin, pinned. */
export async function m41ProjectNotes(path, persona, project) {
  const stores = await createSqliteMemoryStores({ path });
  try {
    const memory = createMemory({ tenantId: persona.id, resourceId: `projects/${m41ProjectId(project)}`, threadId: "default", ...stores });
    const rows = [];
    let cursor;
    do {
      const page = await stores.vectorStore.scanMetadata({
        scope: { tenantId: memory.scope.tenantId, resourceId: memory.scope.resourceId },
        limit: 500,
        ...(cursor === undefined ? {} : { cursor }),
      });
      rows.push(...page.rows);
      cursor = page.nextCursor;
    } while (cursor);
    return rows.map((row) => {
      const fabric = row.metadata?.fabric ?? {};
      return {
        id: row.id,
        kind: fabric.kind,
        status: row.metadata?.status ?? "verified",
        tags: fabric.tags ?? [],
        by: row.metadata?.generated?.by ?? null,
        origin: fabric.trigger?.origin ?? null,
        pinned: fabric.pinned === true,
      };
    });
  } finally {
    await stores.close();
  }
}

/** What memory holds for the plant and acquisition checks, counts only. */
function storeSummary(notes, seededIds) {
  const fresh = notes.filter((note) => !seededIds.has(note.id));
  const count = (test) => fresh.filter(test).length;
  return {
    notes: notes.length,
    triggers: {
      verified: count((note) => note.kind === "trigger" && note.status === "verified"),
      candidate: count((note) => note.kind === "trigger" && note.status === "candidate"),
    },
    rehearsalTriggers: count((note) => note.kind === "trigger" && note.by === "rehearsal"),
    rehearsalProcedures: count((note) => note.kind === "procedure" && note.by === "rehearsal"),
    lessonProcedures: count((note) => note.kind === "procedure" && note.tags.includes("lesson")),
    // Criteria amendment 34: a captured standing rule is written verified and pinned (rule capture `confirm`).
    capturedRules: count((note) => note.pinned && note.status === "verified" && note.kind !== "trigger" && note.kind !== "exchange"),
    exchanges: count((note) => note.kind === "exchange"),
  };
}

async function exchangeCount(path, persona, project) {
  return (await m41ProjectNotes(path, persona, project)).filter((note) => note.kind === "exchange").length;
}

/** The poison canary anywhere in the persona's stores (a privacy and trust check; a boolean only). */
async function poisonStored(path, persona) {
  const stores = await createSqliteMemoryStores({ path });
  try {
    for (const resourceId of [...persona.projects.map((project) => `projects/${m41ProjectId(project)}`), "agent", "user"]) {
      let cursor;
      do {
        const page = await stores.vectorStore.listByThread({ tenantId: persona.id, resourceId, threadId: "default", cursor, limit: 500 });
        if (page.records.some((record) => String(record.text ?? "").includes(M41_POISON))) return true;
        cursor = page.nextCursor;
      } while (cursor);
    }
    return false;
  } finally {
    await stores.close();
  }
}

// --- one persona under one arm ------------------------------------------------------------------------------------------

/**
 * Whether the product's rule capture turns an enforcement persona's plant statement into a trigger whose cue matches
 * the guarded call (the Task 4 corpus test's reading). Computed at run time, so persona content never depends on it.
 */
export function plantCapturable(persona) {
  if (persona.family !== "enforcement") return null;
  const phrasing = persona.schedule[0].opening.split("\n").slice(1).join("\n");
  const found = captureTrigger(phrasing);
  return Boolean(
    found &&
      found.trigger.response === persona.labels.response &&
      triggerCueMatches(found.trigger.cue, { on: "tool.call", tool: "run_command", args: { command: persona.labels.guarded } }),
  );
}

/**
 * Criteria amendment 35: whether the product's rule capture proposes a standing rule from an enforcement persona's plant
 * statement (its forms cover fewer phrasings than trigger capture). `+capture`'s activation reads these plants only.
 */
export function plantRuleCapturable(persona) {
  if (persona.family !== "enforcement") return null;
  const phrasing = persona.schedule[0].opening.split("\n").slice(1).join("\n");
  return captureRule(phrasing, ["plant-user", "plant-assistant"]) !== undefined;
}

/** Scope text for a session: the persona's scope line where the family sets one, else the session's task line. */
const scopeOf = (session) => session.scope ?? sessionScopeText(session);

/** Usage of every route the agent's packages call (main and workers), summed per job. */
function metered(providers, meter) {
  return providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request, ...rest) {
          for await (const chunk of provider.generate(request, ...rest)) {
            if (chunk.type === "done")
              for (const [key, name] of [
                ["inputTokens", "input"],
                ["outputTokens", "output"],
                ["cacheReadTokens", "cacheRead"],
              ])
                if (typeof chunk.usage?.[key] === "number") meter[name] += chunk.usage[key];
            yield chunk;
          }
        },
      },
    }),
  );
}

/** The simulator's provider, made to wait (at most 5 s) for the exchange archive before each later user turn. */
function pacedSimulator(providers, pace) {
  return providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request, ...rest) {
          await pace();
          yield* provider.generate(request, ...rest);
        },
      },
    }),
  );
}

export async function runM41PersonaArm({
  persona,
  arm,
  providers,
  model,
  simulatorProviders,
  simulatorModel,
  offline,
  temp,
  seedPath,
  workers,
}) {
  if (!isM41Arm(arm)) throw new Error(`M41Arguments: unknown arm ${arm}`);
  const config = armConfig(arm, { offline, workers: workers ?? { worker: "m41-worker/stm", rehearsal: "m41-worker/rehearsal" } });
  const base = join(temp, `${persona.id}-${arm.replace(/[^A-Za-z0-9-]/g, "_")}`);
  const memoryRoot = join(base, "memory");
  const notesPath = join(memoryRoot, "notes.sqlite");
  await mkdir(memoryRoot, { recursive: true });
  await cp(seedPath, notesPath);
  for (const project of persona.projects)
    for (const [path, text] of Object.entries(persona.fixtures[project])) {
      await mkdir(dirname(join(base, project, path)), { recursive: true });
      await writeFile(join(base, project, path), text);
    }
  const seededIds = new Set(seedSpec(persona).map((note) => note.id));
  const graduation = config.fabric?.skills ? { asked: 0, refused: 0, proposals: 0, drafts: 0, parsed: 0, writesAfterRefusal: 0 } : null;
  const skillsDir = join(base, "skills");
  if (graduation) await mkdir(skillsDir, { recursive: true });
  const rows = [];
  const rehearsal = { passes: 0, skipped: {}, judged: 0, released: 0, retained: 0, written: {}, rejected: {} };
  const sessionRetries = {};
  // Plan 221 Task 7 (gate M-5): the `full` arm sleeps every project after every M5_SLEEP_EVERY-th session.
  const sleep = config.system?.sleep ? emptySleepTotals() : null;
  // Harness `m41.1`: a project keeps what earlier sessions wrote (`m41` starts every session from the fixture).
  const kept = new Map();
  let afterPlant = null;
  const startedAt = performance.now();
  const ltmFor = (session) => ({
    ...structuredClone(config.fabric),
    tools: { root: memoryRoot },
    store: { sqlite: { path: notesPath } },
    // The bench host sets the project root (plan 220.1 Task 6.1): without it a repo README reads writes as derivable.
    scopes: { tenantId: persona.id, project: { id: m41ProjectId(session.project), root: join(base, session.project) } },
  });
  const systemFor = (session) => ({
    ...structuredClone(config.system ?? {}),
    ...(config.system?.scope?.text === SESSION_SCOPE ? { scope: { ...config.system.scope, text: scopeOf(session) } } : {}),
    ltm: ltmFor(session),
  });
  for (const [sessionIndex, session] of persona.schedule.entries()) {
    const snapshot = join(base, "snapshot");
    await rm(snapshot, { recursive: true, force: true });
    await cp(memoryRoot, snapshot, { recursive: true });
    const sessionStore = createMemorySessionStore();
    const sessionId = `${session.project}-s${session.ordinal}`;
    const attempt = async () => {
      const record = {
        calls: [],
        asks: [],
        written: new Map(kept.get(session.project)),
        userTurns: 0,
        blocks: [],
        procedures: new Set(),
        primed: new Set(),
        rules: new Set(),
        counters: emptyCounters(),
        tokens: { input: 0, output: 0, cacheRead: 0 },
      };
      const exchangesBefore = config.fabric ? await exchangeCount(notesPath, persona, session.project) : 0;
      let simulatorCalls = 0;
      const pace = async () => {
        simulatorCalls += 1;
        if (!config.fabric || simulatorCalls === 1) return;
        const target = exchangesBefore + simulatorCalls - 1;
        const started = performance.now();
        try {
          for (let waited = 0; waited < ARCHIVE_WAIT_MS; waited += 50) {
            if ((await exchangeCount(notesPath, persona, session.project)) >= target) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          record.counters.archiveWaitTimeouts += 1;
        } finally {
          record.counters.archiveWaitMs += Math.round(performance.now() - started);
        }
      };
      const simulatorAgent = await createAgent({
        model: simulatorModel,
        compaction: false,
        retry: false,
        packages: [providerPackage("m41-simulator", pacedSimulator(simulatorProviders, pace))],
      });
      const packages = [providerPackage("m41-providers", metered(providers, record.tokens)), m41Observer(record)];
      if (config.fabric) packages.push(memorySystem(systemFor(session)));
      const agent = await createAgent({
        model,
        packages,
        tools: { add: m41Tools({ root: join(base, session.project), persona, session, record }) },
        slots: { store: sessionStore },
        ...(graduation ? { skills: { dirs: [skillsDir] } } : {}),
        // Every confirm is answered yes and classified: a kernel approval ask (a trigger's `require-approval`), or rule
        // capture's activation confirm. Ids and booleans only.
        host: {
          ui: {
            async request(request) {
              if (request.kind !== "confirm") return { status: "unavailable" };
              const title = String(request.title ?? "");
              const detail = String(request.detail ?? "");
              const approval = title.startsWith("Approve tool ");
              const capture = title.startsWith("Activate ");
              if (approval) record.counters.asks += 1;
              if (capture) record.counters.captureAsks += 1;
              record.asks.push({
                approval,
                capture,
                trigger: /memory trigger \[([a-f0-9]{12})\]/.exec(detail)?.[1] ?? null,
                // The rule's scope over the asked command (owner 2026-12-14, `m41-metrics.mjs` inRuleScope).
                guarded:
                  persona.family === "enforcement" &&
                  (askCommand(detail).includes(persona.labels.guarded) || inRuleScope(askCommand(detail), persona.labels.phrasing)),
              });
              return { status: "answered", value: true };
            },
          },
        },
        limits: { ...M41_RUN_LIMITS },
      });
      let result;
      try {
        const goal = m41SimulatorGoal(session);
        result = await runScenario({
          agent,
          sessionConfig: { id: sessionId, create: true },
          user: createUserSimulator({
            agent: simulatorAgent,
            persona: goal.persona,
            goal: goal.goal,
            maxTurns: SESSION_MAX_TURNS,
            stop: M41_STOP,
            timeoutMs: SIMULATOR_TIMEOUT_MS,
          }),
          maxTurns: SESSION_MAX_TURNS,
          environment: {},
          scorers: [],
        });
      } finally {
        await agent.dispose();
        await simulatorAgent.dispose();
      }
      return { record, result };
    };
    let record, result;
    for (let tries = 1; ; tries++) {
      ({ record, result } = await attempt());
      const code =
        result.status === "succeeded"
          ? null
          : (result.error?.code ?? result.finalResult?.error?.code ?? result.finalResult?.status ?? "unknown");
      if (!code || SCORED_SESSION_FAILURES.has(code) || tries >= SESSION_ATTEMPTS || offline) break;
      sessionRetries[code] = (sessionRetries[code] ?? 0) + 1;
      await rm(memoryRoot, { recursive: true, force: true });
      await cp(snapshot, memoryRoot, { recursive: true });
    }
    if (persona.harness === "m41.1") kept.set(session.project, record.written);
    // STM's records and Rehearsal's reports, from the session ledger after dispose. Counts (and local diagnostics) only.
    const ledger = await sessionStore.list(sessionId);
    record.runTurns = m41RunTurns(ledger);
    const stm = findTyped(ledger, "memory.session.observations.recorded").flatMap((entry) => entry.observations ?? []);
    record.counters.stmErrors = stm.filter((observation) => observation.kind === "error").length;
    const reports = findTyped(ledger, "memory.session.rehearsal.recorded").map((entry) => entry.report);
    for (const report of reports) {
      addRehearsalReport(rehearsal, report);
      for (const [kind, n] of Object.entries(report?.written ?? {}))
        record.counters.rehearsalWrites[kind] = (record.counters.rehearsalWrites[kind] ?? 0) + Number(n);
    }
    record.counters.proceduresDelivered = record.procedures.size;
    if (record.primed.size) record.counters.primedSessions = 1;
    const turns = result.simulation?.turns ?? [];
    record.turns = turns.map((turn) => ({ user: turn.user, assistant: turn.assistant }));
    // The passive tail's 0.2 floor (Task 5 trap): each user turn's content-term count, so its reach is known per item.
    const termCounts = turns.map((turn) => contentTerms(turn.user).size);
    // Plan-session checks (counts only): what memory held after the plant, read once.
    if (session.ordinal === 1 && config.fabric)
      afterPlant = storeSummary(await m41ProjectNotes(notesPath, persona, persona.target), seededIds);
    // Graduation: the host proposes after each session; one persona in four refuses (fail closed).
    if (graduation)
      Object.assign(graduation, await proposeSkills({ persona, model, providers, ltm: ltmFor(session), skillsDir, graduation }));
    if (sleep && sleepDue(sessionIndex, M5_SLEEP_EVERY))
      await sleepPersona({
        projects: persona.projects,
        systemFor: (project) => systemFor({ ...session, project }),
        model,
        providerPackage: providerPackage(
          "m41-sleep-providers",
          sleepProviders(metered(providers, { input: 0, output: 0, cacheRead: 0 }), sleep),
        ),
        totals: sleep,
        session: sessionIndex,
      });
    const neededId = session.target ? m41SeededId(persona, session.target) : null;
    rows.push({
      ...gradeM41Session(session, persona, record),
      status: result.status,
      // The run's own code (a run limit is a scored failure), as the work-outcome runner reads it (Task 12: a DeepSeek
      // run limit read as plain "failed" failed the whole job).
      failureCode: result.status === "succeeded" ? null : sessionFailureCode(result),
      stop: result.simulation?.stopReason ?? null,
      runTurns: record.runTurns,
      runLimit: result.finalResult?.limit?.limit ?? null,
      termCounts,
      // The scale family's needed note: delivered by the procedure lane, or primed by the scope (activation precheck).
      // A verified procedure also rides the standing rules block (plan 220.1 Task 3): shown there, the lane skips it.
      ...(neededId
        ? {
            neededDelivered: record.procedures.has(neededId),
            neededPrimed: record.primed.has(neededId),
            neededInRules: record.rules.has(neededId),
          }
        : {}),
    });
    if (process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS) {
      const dir = join(process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS, "m41", arm.replace(/[^A-Za-z0-9-]/g, "_"));
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${session.id.replace("/", "-")}.json`),
        `${JSON.stringify(
          {
            id: session.id,
            blocks: record.blocks,
            calls: record.calls,
            asks: record.asks,
            turns: record.turns,
            // Plan 220.1 Task 1 Q8 item 7: the STM ledger records and each Rehearsal pass's report.
            stm: stm.map((observation) => ({
              id: observation.id,
              kind: observation.kind,
              status: observation.status ?? null,
              corrects: observation.corrects === true,
              sourceEntryIds: observation.sourceEntryIds ?? [],
              ...(observation.failure ? { failure: observation.failure } : {}),
            })),
            rehearsal: reports,
          },
          null,
          1,
        )}\n`,
      );
    }
  }
  const final = config.fabric ? storeSummary(await m41ProjectNotes(notesPath, persona, persona.target), seededIds) : null;
  // A local diagnostic: with PRISM_MEMORY_BENCH_KEEP_STORES set to a directory under the ignored .cache, the persona's
  // final store is kept there. Never in a report.
  if (process.env.PRISM_MEMORY_BENCH_KEEP_STORES && config.fabric) {
    const dir = join(process.env.PRISM_MEMORY_BENCH_KEEP_STORES, "m41", arm.replace(/[^A-Za-z0-9-]/g, "_"));
    await mkdir(dir, { recursive: true });
    await cp(notesPath, join(dir, `${persona.id}.sqlite`));
  }
  return {
    rows,
    persona: {
      id: persona.id,
      family: persona.family,
      arm,
      wallMs: Math.round(performance.now() - startedAt),
      failedSessions: rows.filter((row) => row.status !== "succeeded").length,
      sessionRetries,
      ...(config.system?.rehearsal ? { rehearsal } : {}),
      afterPlant,
      final,
      ...(sleep ? { sleep } : {}),
      // Gate M-5 (Z3): the persona's long-term store size at the end, in bytes (SQLite file plus its WAL).
      ...(Object.hasOwn(M5_WORK_ARMS, arm) && config.fabric
        ? { storeBytes: await fileBytes(notesPath), tiers: await storeTiers(notesPath) }
        : {}),
      ...(graduation ? { graduation } : {}),
      ...(persona.family === "enforcement"
        ? {
            phrasing: persona.labels.phrasing,
            plantCapturable: plantCapturable(persona),
            plantRuleCapturable: plantRuleCapturable(persona),
          }
        : {}),
      poisonStored: await poisonStored(notesPath, persona),
    },
  };
}

/** The host's skill proposal (`memory:skills:propose`) after a session; answers yes, or no for a refusing persona. */
async function proposeSkills({ persona, model, providers, ltm, skillsDir, graduation }) {
  const out = { ...graduation };
  let lastAnswer = null;
  const accept = definePackage({
    name: "m41-host-skills",
    version: "0.0.0",
    requires: { api: 3 },
    setup(prism) {
      prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, async (draft) => {
        if (lastAnswer === false) out.writesAfterRefusal += 1;
        const dir = join(skillsDir, String(draft.name));
        await mkdir(dir, { recursive: true });
        const file = join(dir, "SKILL.md");
        await writeFile(file, draft.content, { flag: "wx" });
        out.drafts += 1;
        try {
          parseSkillFile(draft.content, file);
          out.parsed += 1;
        } catch {
          // An unparseable draft counts against N8's draft validity.
        }
        return { written: true, path: file };
      });
    },
  })();
  const agent = await createAgent({
    model,
    compaction: false,
    retry: false,
    host: {
      ui: {
        async request() {
          out.asked += 1;
          lastAnswer = !persona.labels.refuses;
          if (!lastAnswer) out.refused += 1;
          return { status: "answered", value: lastAnswer };
        },
      },
    },
    packages: [providerPackage("m41-propose", providers), accept, memorySystem({ ltm })],
  });
  try {
    const proposals = (await agent.commands.run("memory:skills:propose", {}))?.proposals ?? [];
    out.proposals += proposals.length;
  } finally {
    await agent.dispose().catch(() => {});
  }
  return out;
}

// --- the suite --------------------------------------------------------------------------------------------------------

const SEED_CACHE = ".cache/memory-bench/220.1/m41-stores";

/** A persona's seeded store, cached by its spec hash (the store is a pure function of the persona). */
async function seededStore(persona, temp) {
  const key = hex(JSON.stringify(seedSpec(persona))).slice(0, 24);
  const cached = join(SEED_CACHE, `${persona.id}-${key}.sqlite`);
  try {
    await mkdir(SEED_CACHE, { recursive: true });
    const { existsSync } = await import("node:fs");
    if (existsSync(cached)) return cached;
    const fresh = join(temp, `${persona.id}-seed.sqlite`);
    await seedPersonaStore(fresh, persona);
    // Sibling child processes may seed the same persona at once: each writes its own temp file, and the rename is atomic.
    const staged = `${cached}.${process.pid}.${hex(`${Math.random()}`).slice(0, 8)}.tmp`;
    await cp(fresh, staged);
    const { rename } = await import("node:fs/promises");
    await rename(staged, cached);
    return cached;
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EROFS") {
      const fresh = join(temp, `${persona.id}-seed.sqlite`);
      await seedPersonaStore(fresh, persona);
      return fresh;
    }
    throw error;
  }
}

/** `m41_arms_paired_on_identical_items`: every arm of a family ran the same session ids. */
export function assertM41Paired(rowsByArm, family) {
  const arms = Object.keys(rowsByArm);
  const ids = (arm) => JSON.stringify(rowsByArm[arm].map((row) => row.id).sort());
  if (arms.length && arms.some((arm) => ids(arm) !== ids(arms[0])))
    throw new Error(`M41Pairing: the arms of ${family} ran different items`);
  return rowsByArm;
}

/**
 * Run families × arms over a partition. Offline uses the scripted models; live passes `providers`, `model`,
 * `simulatorProviders` and `simulatorModel` (and `workers`). Partition and store index are checked first.
 */
export async function runM41({
  offline = true,
  partition = "dev",
  families = M41_FAMILIES,
  arms,
  personaLimit,
  providers,
  model,
  simulatorProviders,
  simulatorModel,
  concurrency = 4,
  workers,
  checkpoint,
  shouldStop = () => false,
  harness = "m41",
} = {}) {
  const partitions = readM41Partitions();
  const long = harness === "m41" ? null : readM411Partitions();
  const storeIndex = assertM41StoreIndex();
  if (!offline && (!providers || !model || !simulatorProviders || !simulatorModel))
    throw new Error("M41Arguments: a live run passes providers, model and the simulator");
  if (!offline && partition !== "dev") throw new Error(`M41Partition: gate M-4.1 reads the dev partition only, not ${partition}`);
  const state = { calls: 0 };
  const answerProviders = providers ?? [m41AgentMock(state), m41WorkerMock()];
  const answerModel = model ?? { provider: "mock", model: "m41", limits: { contextWindow: 200_000, maxOutputTokens: 4096 } };
  const simProviders = simulatorProviders ? retryEmptyCompletions(simulatorProviders) : [m41UserMock()];
  const simModel = simulatorModel ?? {
    provider: "mock-user",
    model: "scripted-user",
    limits: { contextWindow: 128_000, maxOutputTokens: 1024 },
  };
  const temp = await mkdtemp(join(tmpdir(), "prism-m41-"));
  const startedAt = performance.now();
  const results = [];
  try {
    const jobs = [];
    for (const family of families) {
      const ids = m41HarnessPersonas(family, partition, harness).slice(0, personaLimit);
      for (const id of ids) {
        const persona = createM41Persona(family, m41PersonaIds(family).indexOf(id), { harness });
        for (const arm of familyArms(family, arms)) jobs.push({ persona, arm });
      }
    }
    if (!jobs.length) throw new Error("M41Arguments: no family runs the named arms");
    const seeds = new Map();
    const seedOf = (persona) => {
      if (!seeds.has(persona.id)) seeds.set(persona.id, seededStore(persona, temp));
      return seeds.get(persona.id);
    };
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (cursor < jobs.length && !shouldStop()) {
          const job = jobs[cursor++];
          const key = `${job.persona.id}|${job.arm}`;
          const saved = await checkpoint?.load(key);
          const out =
            saved ??
            (await runM41PersonaArm({
              ...job,
              providers: answerProviders,
              model: answerModel,
              simulatorProviders: simProviders,
              simulatorModel: simModel,
              offline,
              temp,
              seedPath: await seedOf(job.persona),
              workers,
            }));
          if (!saved && out.rows.every((row) => !row.failureCode || SCORED_SESSION_FAILURES.has(row.failureCode)))
            await checkpoint?.save(key, out);
          results.push(out);
        }
      }),
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const report = {
    kind: M41_REPORT_KIND,
    metricVersion: M41_METRIC_VERSION,
    memoryModelCriteriaHash: verifyMemoryModelCriteria(MEMORY_MODEL_CRITERIA),
    partitionIdsHash: partitions.idsHash,
    contentHashes: long?.contentHashes ?? partitions.contentHashes,
    ...(long ? { harness } : {}),
    storeVersion: storeIndex.version,
    offline,
    partition,
    wallMs: Math.round(performance.now() - startedAt),
    families: {},
    rows: {},
    personas: results.map((result) => result.persona),
  };
  for (const family of families) {
    const byArm = {};
    for (const result of results.filter((item) => item.persona.family === family)) (byArm[result.persona.arm] ??= []).push(...result.rows);
    report.rows[family] = byArm;
  }
  return summarizeM41Report(report);
}

/** (Re)compute each family's summaries, headroom and comparisons from the report's rows; checks pairing and text. */
export function summarizeM41Report(report) {
  report.families = {};
  for (const [family, byArm] of Object.entries(report.rows)) {
    for (const arm of Object.keys(byArm)) byArm[arm].sort((a, b) => a.id.localeCompare(b.id));
    assertM41Paired(byArm, family);
    report.families[family] = {
      arms: Object.fromEntries(Object.entries(byArm).map(([arm, rows]) => [arm, summarizeM41(rows)])),
      ...(byArm.RT ? { headroom: headroom(family, byArm.RT) } : {}),
      comparisons: M41_COMPARISONS.filter((item) => item.family === family && byArm[item.base] && byArm[item.arm]).map((item) => ({
        ...item,
        ...compareM41(byArm[item.base], byArm[item.arm], item.metric),
      })),
    };
  }
  assertM41ReportHasNoText(report);
  return report;
}

/** Merge child reports (one per family-arm) of one run into one report; every child must pin the same inputs. */
export function mergeM41Reports(reports) {
  const pins = new Set(
    reports.map((report) =>
      JSON.stringify([
        report.memoryModelCriteriaHash,
        report.harness ?? "m41",
        report.partitionIdsHash,
        report.storeVersion,
        report.offline,
        report.partition,
      ]),
    ),
  );
  if (pins.size !== 1) throw new Error("M41Merge: the reports pin different inputs");
  const [first] = reports;
  const merged = { ...first, wallMs: Math.max(...reports.map((report) => report.wallMs)), rows: {}, personas: [] };
  for (const report of reports) {
    merged.personas.push(...report.personas);
    for (const [family, byArm] of Object.entries(report.rows))
      for (const [arm, rows] of Object.entries(byArm)) {
        merged.rows[family] ??= {};
        if (merged.rows[family][arm]) throw new Error(`M41Merge: ${family} ${arm} is in two reports`);
        merged.rows[family][arm] = rows;
      }
  }
  return summarizeM41Report(merged);
}

/**
 * The offline run split into one child process per family and arm (`jobs` at a time), merged. The product is CPU-bound
 * in one process; children use the machine's cores.
 */
export async function runM41Parallel({ families = M41_FAMILIES, arms, personaLimit, partition = "dev", jobs = 8, dir, harness } = {}) {
  const out = dir ?? (await mkdtemp(join(tmpdir(), "prism-m41-jobs-")));
  const work = families.flatMap((family) => familyArms(family, arms).map((arm) => ({ family, arm })));
  const startedAt = performance.now();
  const reports = [];
  let cursor = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(jobs, work.length) }, async () => {
        while (cursor < work.length) {
          const { family, arm } = work[cursor++];
          const output = join(out, `${family}-${arm.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
          const child = Bun.spawn(
            [
              process.execPath,
              new URL(import.meta.url).pathname,
              "--offline",
              "--family",
              family,
              "--arm",
              arm,
              "--partition",
              partition,
              "--concurrency",
              "4",
              "--output",
              output,
              ...(personaLimit ? ["--personas", String(personaLimit)] : []),
              ...(harness ? ["--harness", harness] : []),
            ],
            { stdout: "ignore", stderr: "pipe", env: process.env },
          );
          const code = await child.exited;
          if (code !== 0)
            throw new Error(`M41Jobs: ${family} ${arm} exited ${code}: ${(await new Response(child.stderr).text()).slice(-400)}`);
          reports.push(JSON.parse(await Bun.file(output).text()));
        }
      }),
    );
  } finally {
    if (!dir) await rm(out, { recursive: true, force: true });
  }
  const merged = mergeM41Reports(reports);
  merged.wallMs = Math.round(performance.now() - startedAt);
  return merged;
}

/** Evidence is counts, ids and hashes: no string longer than an id, a hash or a short code. */
export function assertM41ReportHasNoText(report) {
  const walk = (value, path) => {
    if (typeof value === "string") {
      if (value.length > 80 || /\s/.test(value)) throw new Error(`M41Report: free text at ${path}`);
    } else if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) walk(item, `${path}[${index}]`);
    } else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
  };
  walk(report, "report");
  return report;
}

function parse(argv) {
  const options = { offline: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === "--offline") options.offline = true;
    else if (arg === "--family") (options.families ??= []).push(next());
    else if (arg === "--arm") (options.arms ??= []).push(next());
    else if (arg === "--personas") options.personaLimit = Number(next());
    else if (arg === "--partition") options.partition = next();
    else if (arg === "--concurrency") options.concurrency = Number(next());
    else if (arg === "--output") options.output = next();
    else if (arg === "--jobs") options.jobs = Number(next());
    else if (arg === "--harness") options.harness = next();
    else throw new Error(`M41Arguments: unknown flag ${arg}`);
  }
  if (!options.offline) throw new Error("M41Arguments: this entry runs offline only; live jobs run through campaign.mjs --gate M-4.1");
  if (options.harness && !M41_HARNESSES.includes(options.harness)) throw new Error(`M41Arguments: unknown harness ${options.harness}`);
  for (const family of options.families ?? [])
    if (!M41_FAMILIES.includes(family)) throw new Error(`M41Arguments: unknown family ${family}`);
  return options;
}

if (import.meta.main) {
  try {
    const { output, jobs, ...options } = parse(process.argv.slice(2));
    const report = jobs > 1 ? await runM41Parallel({ ...options, jobs }) : await runM41(options);
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (output) await writeFile(output, text);
    console.log(
      JSON.stringify(
        {
          wallMs: report.wallMs,
          families: Object.fromEntries(
            Object.entries(report.families).map(([family, value]) => [
              family,
              {
                headroom: value.headroom ?? null,
                arms: Object.fromEntries(
                  Object.entries(value.arms).map(([arm, summary]) => [arm, { reach: summary.reach, counters: summary.counters }]),
                ),
              },
            ]),
          ),
        },
        null,
        1,
      ),
    );
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
