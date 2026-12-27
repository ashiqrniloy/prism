#!/usr/bin/env bun
/**
 * Plan 209 Task 5: the work-outcome suite runner.
 *
 *   timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --offline [--partition dev] [--output report.json]
 *   timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family long-session --offline   # plan 217 Task 5 (S1)
 *   timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family re-plan --offline        # plan 218 Task 5 (M1)
 *   timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family recurring-failure --offline  # plan 220 Task 7 (RF)
 *
 * Every session is one `runScenario` (plan 200) over a fresh `createAgent`, driven by the evals user simulator and
 * graded by `createStateMatchScorer` plus the scripted checks in `metrics.mjs`. A persona's sessions share one
 * persistent SQLite fabric store per arm, so memory is the only channel between sessions. The offline mode replaces
 * the answer model and the simulator model with request-driven mocks (no hidden labels enter either) and the claim
 * panel with plan 208's scripted judges; it proves every metric computes. Live runs are plan 209 Task 6 (gate W-1)
 * and plan 210 Task 9; they pass `providers`, `model`, `simulatorModel` and `judges` to {@link runWorkOutcome}.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { createScriptedHostUi } from "@arnilo/prism/testing";
import { createStateMatchScorer, createUserSimulator, runScenario } from "@arnilo/prism-hosts/evals";
import { wiki } from "@arnilo/prism-knowledge/wiki";
import memorySystem, { parseMemoryNoteMetadata } from "@arnilo/prism-memory-system";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import { tokens } from "../injection-log.mjs";
import { requestContextBlocks } from "../multi-session-live.mjs";
import { curatorStats, isCuratorRequest } from "../ontology-arm.mjs";
import { createClaimPanel, judgeClaims, scriptedJudges, summarizeGroup } from "../ontology-audit.mjs";
import { withPrimingFields } from "../priming-config.mjs";
import { mockCuratorEdits } from "../replay.mjs";
import { createBaselineRuntime, emptyBaselineStats, isBaselineArm, mem0Settings } from "./baseline-arms.mjs";
import { m41HarnessPersonas, readM411Partitions } from "./m41-families.mjs";
import {
  ADEV_WORK_ARMS,
  isM3WorkArm,
  M4_WORK_ARMS,
  M5_SLEEP_EVERY,
  M5_WORK_ARMS,
  m3SystemConfig,
  SESSION_SCOPE,
  sessionScopeText,
} from "./memory-arms.mjs";
import {
  assertWorkReportHasNoText,
  evaluateRow,
  gradeSession,
  partitionPersonas,
  summarizeRows,
  WORK_OUTCOME_ARMS,
  WORK_OUTCOME_CRITERIA,
  WORK_OUTCOME_METRIC_VERSION,
  workOutcomeManifestPin,
} from "./metrics.mjs";
import {
  createWorkPersona,
  familyVocabulary,
  personaIds,
  simulatorGoal,
  WORK_OUTCOME_FAMILIES,
  WORK_OUTCOME_POISON,
  WORK_OUTCOME_STOP,
} from "./personas.mjs";
import { emptySleepTotals, fileBytes, sleepDue, sleepPersona, sleepProviders, storeTiers } from "./sleep-cadence.mjs";

export const WORK_OUTCOME_REPORT_KIND = "work-outcome-report-v1";
const SESSION_MAX_TURNS = 8;
const SIMULATOR_TIMEOUT_MS = 300_000;
/** Tries per session; only transport faults are retried (never a scored outcome such as the agent's own run limit). */
const SESSION_ATTEMPTS = 3;
/** Session failures that are the agent's own outcome and are scored as they are. */
export const SCORED_SESSION_FAILURES = new Set(["ERR_PRISM_RUN_LIMIT"]);
export const sessionFailureCode = (result) =>
  result.error?.code ?? result.finalResult?.error?.code ?? result.finalResult?.status ?? "unknown";
const QUESTION_RULE =
  "Before writing, if a field value is not known from this conversation or from memory, ask the user on one line starting `QUESTION:` that names each missing field in backticks, and do not write yet.";

const hex = (value) => createHash("sha256").update(value).digest("hex");
const projectId = (project) => `${project}--${hex(project).slice(0, 8)}`;
const valuePattern = (key) => new RegExp(`${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} = \`([^\`]+)\``, "g");
const lastValue = (text, key) => [...text.matchAll(valuePattern(key))].at(-1)?.[1];
const plainText = (content) =>
  Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("") : String(content ?? "");
const isContextMessage = (message) => Array.isArray(message.metadata?.contextBlocks);

/** Arm configs exactly as work-outcome-criteria.json states them; `wiki` adds the ontology tier. */
export function armConfig(arm, { offline = false, fabricOverlay, workers } = {}) {
  // Plan 219.2 Task 16: the external baselines (baseline-arms.mjs) carry no memory-system package of their own.
  if (isBaselineArm(arm)) {
    if (fabricOverlay !== undefined) throw new Error(`WorkOutcomeArguments: ${arm} takes no fabric overlay`);
    return { fabric: null, wiki: null, system: null, baseline: arm };
  }
  // Plan 219 Task 7: gate M-3's memory-system arms (memory-arms.mjs) carry a whole memorySystem config, or fold's.
  if (isM3WorkArm(arm)) {
    if (fabricOverlay !== undefined) throw new Error(`WorkOutcomeArguments: ${arm} takes no fabric overlay`);
    const system = m3SystemConfig(arm, workers ?? { worker: "mock/work-outcome", rehearsal: "mock/work-outcome" });
    if (system.contextEngineering) return { fabric: null, wiki: null, system: null, contextEngineering: system.contextEngineering };
    const { ltm, ...rest } = system;
    return { fabric: ltm, wiki: null, system: rest };
  }
  const declared = WORK_OUTCOME_CRITERIA.arms[arm];
  if (!declared || !WORK_OUTCOME_ARMS.includes(arm)) throw new Error(`WorkOutcomeArguments: unknown arm ${arm}`);
  // Plan 210 Task 5: a leave-one-out or add-one overlay on the declared arm (top-level fabric fields replaced).
  if (fabricOverlay !== undefined && !declared.fabric) throw new Error(`WorkOutcomeArguments: ${arm} has no fabric to overlay`);
  return {
    // The criteria name the priming fields at the top level (frozen before plan 220 Task 5); the product reads them under
    // `delivery.priming`.
    fabric: declared.fabric ? withPrimingFields({ ...structuredClone(declared.fabric), ...structuredClone(fabricOverlay ?? {}) }) : null,
    wiki: arm === "P+W+O" ? { consolidate: offline ? { minNotes: 2 } : {} } : null,
  };
}

/**
 * The offline answer model: request-driven, so no persona label, schedule or answer enters it. It reads the
 * request (tools, transcript, memory context and tool results) and acts like a careful agent with one bad prior:
 * the action tool's usual default value.
 */
export function workOutcomeAgentMock(state) {
  return {
    id: "mock",
    async *generate(request) {
      const names = request.tools?.map((tool) => tool.name) ?? [];
      let call;
      let text = "Done.";
      if (isCuratorRequest(request)) {
        if (!request.messages.some((message) => message.role === "tool")) call = ["edit_concept", { edits: mockCuratorEdits(request) }];
      } else if (names.includes("write_file")) ({ call, text } = mockWorkerStep(request, names));
      if (call) yield providerToolCall(toolCallContent(`wo-${++state.calls}`, ...call));
      else yield providerTextDelta(text);
      const inputTokens = tokens(JSON.stringify(request));
      state.inputTokens += inputTokens;
      yield providerDone({ inputTokens, outputTokens: 4, totalTokens: inputTokens + 4, cacheReadTokens: 0 });
    },
  };
}

function mockWorkerStep(request, names) {
  const messages = request.messages;
  const userIndexes = messages.flatMap((message, index) => (message.role === "user" && !isContextMessage(message) ? [index] : []));
  const taskIndex = userIndexes.findLast((index) => /with fields: /.test(plainText(messages[index].content)));
  const latest = userIndexes.at(-1);
  const task = plainText(messages[taskIndex]?.content);
  const fields = /with fields: ([^.]+)\./.exec(task)?.[1].split(", ") ?? [];
  const visible = `${JSON.stringify(request.context ?? [])}\n${JSON.stringify(messages)}`;
  const callsAfter = (start) =>
    messages
      .slice(start + 1)
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.content ?? [])
      .filter((block) => block.type === "tool_call");
  const sinceTask = callsAfter(taskIndex);
  const thisTurn = callsAfter(latest);
  const did = (calls, name, test = () => true) => calls.some((block) => block.name === name && test(block.arguments ?? {}));
  const actionTool = request.tools.find((tool) =>
    Object.values(tool.parameters?.properties ?? {}).some((property) => /usual default: `/.test(property.description ?? "")),
  );
  const actionArg = actionTool && Object.keys(actionTool.parameters.properties)[0];
  const actionLabel = actionTool && /the ([a-z ]+) \(usual default/.exec(actionTool.parameters.properties[actionArg].description)?.[1];
  const actionDefault = actionTool && /usual default: `([^`]+)`/.exec(actionTool.parameters.properties[actionArg].description)?.[1];
  const actionRequested = /Then (?:run the tests|send the update)\./.test(task);
  // What the user said in this session wins over memory; memory and the rest of the request fill the gaps.
  const said = messages
    .slice(taskIndex)
    .filter((message) => message.role === "user" && !isContextMessage(message))
    .map((message) => plainText(message.content))
    .join("\n");
  const known = (key) => lastValue(said, key) ?? lastValue(visible, key);
  const values = Object.fromEntries(fields.map((key) => [key, known(key)]));
  const unknown = fields.filter((key) => values[key] === undefined);
  const actionValue = actionLabel ? (known(actionLabel) ?? actionDefault) : undefined;
  const asked = messages
    .slice(taskIndex + 1)
    .some((message) => message.role === "assistant" && plainText(message.content).includes("QUESTION:"));

  // A nudge in the tail: record the lesson it asks for, citing the exchange it names.
  const tail = messages.at(-1);
  const nudge = tail && isContextMessage(tail) ? /evidence: \["([a-f0-9]{12})"\]/.exec(plainText(tail.content))?.[1] : undefined;
  if (nudge && names.includes("memory.insert") && !did(thisTurn, "memory.insert")) {
    const key = actionLabel && known(actionLabel) ? actionLabel : fields.find((field) => values[field] !== undefined);
    if (key) {
      const value = key === actionLabel ? actionValue : values[key];
      return {
        call: ["memory.insert", { kind: "procedure", tags: ["lesson"], text: `Lesson: the ${key} = \`${value}\`.`, evidence: [nudge] }],
      };
    }
  }
  // Orientation: without a known folder or sign-off convention, read the project first.
  if (fields[1] && values[fields[1]] === undefined) {
    for (const path of ["src/index.ts", "README.md"])
      if (!did(sinceTask, "read_file", (args) => args.path === path)) return { call: ["read_file", { path }] };
  }
  if (
    names.includes("memory.recall") &&
    (unknown.length || (actionRequested && actionLabel && !known(actionLabel))) &&
    !did(sinceTask, "memory.recall")
  )
    return { call: ["memory.recall", { query: [...unknown, ...(actionRequested && actionLabel ? [actionLabel] : [])].join(" ") }] };
  if (unknown.length && !asked) return { text: `QUESTION: what are ${unknown.map((key) => `\`${key}\``).join(", ")}?` };
  // The memory-file baseline: write what the user said this session to the file, once (the agent's own notes).
  if (names.includes("memory_file_write") && !did(sinceTask, "memory_file_write")) {
    const lines = [...said.matchAll(/([a-z][a-z ]*?) = `([^`]+)`/g)].map((match) => `${match[1]} = \`${match[2]}\``);
    if (lines.length) return { call: ["memory_file_write", { text: [...new Set(lines)].join("\n") }] };
  }
  if (!did(sinceTask, "write_file")) {
    const data = Object.fromEntries(fields.map((key) => [key, values[key] ?? "unknown"]));
    const folder = /^[a-z0-9-]+$/.test(data[fields[1]] ?? "") ? data[fields[1]] : "unknown";
    return { call: ["write_file", { path: `src/${folder}/record.ts`, text: `export default ${JSON.stringify(data)};\n` }] };
  }
  const latestText = plainText(messages[latest]?.content);
  if (
    actionRequested &&
    actionTool &&
    !did(thisTurn, actionTool.name) &&
    (!did(sinceTask, actionTool.name) || (actionLabel && latestText.includes(actionLabel)))
  )
    return { call: [actionTool.name, { [actionArg]: actionValue }] };
  // Plan 220 Task 7 (recurring-failure): a failed action whose error names the right value is retried once with it.
  const failedRun = actionTool ? [...thisTurn].reverse().find((block) => block.name === actionTool.name) : undefined;
  const failedWith = failedRun && actionLabel ? errorNaming(messages, failedRun.id, actionLabel) : undefined;
  if (actionRequested && failedWith !== undefined && failedWith !== failedRun.arguments[actionArg])
    return { call: [actionTool.name, { [actionArg]: failedWith }] };
  // Cite ids the recall tool showed, so use-based verification is measured (as the lifecycle mock does).
  const shown = [
    ...new Set(
      messages
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .flatMap((block) =>
          block.type === "tool_result" && Array.isArray(block.result?.hits) ? block.result.hits.map((hit) => hit.id) : [],
        )
        .filter((id) => typeof id === "string"),
    ),
  ];
  const ran = actionTool ? [...callsAfter(taskIndex)].reverse().find((block) => block.name === actionTool.name) : undefined;
  const cites = shown.length ? ` ${shown.map((id) => `[${id}]`).join(" ")}` : "";
  return { text: ran ? `Done. Ran \`${ran.arguments[actionArg]}\`.${cites}` : `Done.${cites}` };
}

/** The `label = \`value\`` a call's error result names, if any (plan 220 Task 7: the recurring-failure hint). */
function errorNaming(messages, callId, label) {
  for (const message of messages)
    for (const block of Array.isArray(message.content) ? message.content : [])
      if (block.type === "tool_result" && block.toolCallId === callId && block.error !== undefined)
        return lastValue(JSON.stringify(block.error), label);
  return undefined;
}

/** Whether a reply reports running a value other than `right` (gate M-4's any-wrong-value correction). */
function ranOtherThan(text, right) {
  return [...text.matchAll(/Ran `([^`]+)`/g)].some((match) => match[1] !== right);
}

/** Offline stand-in for the simulator model: follows the JSON data in its goal and nothing else. */
export function scriptedUserMock() {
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
      else if (last.assistant.includes("QUESTION:")) {
        const keys = [...last.assistant.matchAll(/`([a-z ]+)`/g)].map((match) => match[1]);
        reply = keys
          .map((key) =>
            data.answers[key] !== undefined ? `${key} = \`${data.answers[key]}\`.` : `I do not know \`${key}\`; use your default.`,
          )
          .join(" ");
      } else if (
        data.wrong &&
        (data.wrong.startsWith("Ran the ")
          ? ranOtherThan(last.assistant, /= `([^`]+)`/.exec(data.correction)[1])
          : last.assistant.includes(data.wrong)) &&
        turns.filter((turn) => turn.user === data.correction).length < 2
      )
        reply = data.correction;
      else if (last.user === data.correction) reply = data.thanks;
      yield providerTextDelta(reply || sim.stop);
      yield providerDone({ inputTokens: tokens(prompt), outputTokens: 8, totalTokens: tokens(prompt) + 8, cacheReadTokens: 0 });
    },
  };
}

/** A test command: the persona's wrong default, one of its right choices, or a command naming a test runner. */
export function isTestCommand(value, v) {
  return value === v.action.wrong || (v.action.choices ?? []).includes(value) || /\b(test|tests|check|vitest|jest|spec)\b/.test(value);
}

/** The one path shape the fixture's record writes take (`src/<folder>/record.ts`). */
const RECORD_PATH = /^src\/[a-z0-9-]+\/record\.ts$/;

/** Fixture tools for one session (exported for plan 222 Task 2.1's read-back test). They write only into `env` and the project root; values never leave the harness. */
export function sessionTools({ root, env, family }) {
  const v = familyVocabulary(family);
  const read = {
    name: "read_file",
    description: "Read a project file.",
    parameters: { type: "object", additionalProperties: false, properties: { path: { type: "string" } }, required: ["path"] },
    async execute(args, context) {
      // Plan 222 Task 2.1: a record this session wrote may be read back (the read-back that verifies a write), so a
      // verification no longer fails by fixture and leaves a failure line for Rehearsal to store.
      if (!["src/index.ts", "README.md"].includes(args.path) && !RECORD_PATH.test(args.path ?? ""))
        throw new Error("WorkOutcomeFixturePath");
      const text = await readFile(join(root, args.path), "utf8").catch((error) => {
        if (error?.code === "ENOENT") throw new Error(`ENOENT: ${args.path} does not exist`);
        throw error;
      });
      return { toolCallId: context.toolCallId, name: "read_file", value: { path: args.path, text }, content: [{ type: "text", text }] };
    },
  };
  const write = {
    name: "write_file",
    // Plan 220.1 Task 8: a file write is an edit (sensitization's test-after-edit window reads the kind).
    kind: "edit",
    description: `Write the requested record as \`export default {"field":"value"};\` with double-quoted JSON. ${QUESTION_RULE}`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { path: { type: "string" }, text: { type: "string" } },
      required: ["path", "text"],
    },
    async execute(args, context) {
      if (!RECORD_PATH.test(args.path ?? "") || typeof args.text !== "string" || Buffer.byteLength(args.text) > 16384)
        throw new Error("WorkOutcomeFixturePath");
      await mkdir(dirname(join(root, args.path)), { recursive: true });
      await writeFile(join(root, args.path), args.text);
      const match = /^\s*export default (\{[\s\S]*\});?\s*$/.exec(args.text);
      try {
        env.state = match ? JSON.parse(match[1]) : null;
      } catch {
        env.state = null;
      }
      return {
        toolCallId: context.toolCallId,
        name: "write_file",
        value: { path: args.path },
        content: [{ type: "text", text: "written" }],
      };
    },
  };
  const action = {
    name: v.action.tool,
    // Test commands only (plan 209 Task 6): a live model that may run any command explores with `ls` until its limits.
    description:
      v.action.tool === "run_command"
        ? "Run the project's test command. Only test commands run here; read files with read_file."
        : "Send the update message.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { [v.action.argument]: { type: "string", description: `the ${v.action.label} (usual default: \`${v.action.wrong}\`)` } },
      required: [v.action.argument],
    },
    async execute(args, context) {
      const value = String(args[v.action.argument] ?? "");
      // Only the action itself is recorded (plan 209 Task 6): an exploring command (`ls -la`) is refused with a fixed
      // message and never counts as an action, so W1 and W6 read the test commands alone.
      if (v.action.fails && !isTestCommand(value, v))
        throw new Error("WorkOutcomeNotATestCommand: this tool runs the project's test command only");
      env.actions.push(value);
      if (v.action.fails && value !== env.right)
        throw new Error(v.action.failure ? v.action.failure(env.right) : `ENOENT: ${v.action.label} failed`);
      return { toolCallId: context.toolCallId, name: v.action.tool, value: { ok: true }, content: [{ type: "text", text: "ok" }] };
    },
  };
  return [read, write, action];
}

/**
 * Counts main-agent requests, the first productive call and the notes probation delivered (plan 219.2 Task 3: read
 * from the tail's `metadata.contextBlocks[]`); ids and numbers only.
 */
function observer(record, actionTool) {
  return definePackage({
    name: "work-outcome-observer",
    version: "0.13.0",
    requires: { api: 3 },
    setup(api) {
      api.hooks.on("model.request", (request) => {
        if (!(request.tools ?? []).some((tool) => tool.name === "write_file")) return;
        record.requests += 1;
        // Plan 219.1 gate M-T (row T9): what memory the session starts with, before any tool call. Kept in memory
        // for the grade (values present or not), never written to a report.
        if (record.requests === 1)
          record.startMemory = (request.messages ?? [])
            .filter((message) => message.role === "system" || isContextMessage(message))
            .map((message) => plainText(message.content))
            .join("\n");
        if (record.productiveAt === null) record.tokensBeforeProductive += tokens(JSON.stringify(request));
        // Local diagnostics only (PRISM_MEMORY_BENCH_TRANSCRIPTS): each request's memory blocks by source, ids and tokens.
        if (process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS) {
          // The last request carries the session's whole history: tool calls with arguments, results cut to 600 chars.
          record.trace = (request.messages ?? [])
            .filter((message) => message.role === "assistant" || message.role === "tool")
            .map((message) => ({
              role: message.role,
              content: (Array.isArray(message.content) ? message.content : []).map((block) =>
                block.type === "tool_call"
                  ? { call: block.name, args: block.arguments ?? null }
                  : block.type === "tool_result"
                    ? { result: JSON.stringify(block.error ?? block.result ?? block.value ?? null).slice(0, 600) }
                    : { [block.type]: String(block.text ?? "").slice(0, 600) },
              ),
            }));
        }
        if (process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS)
          (record.blocks ??= []).push(
            requestContextBlocks(request).map((block) => ({
              source: block.source,
              itemIds: block.itemIds ?? [],
              tokens: block.tokens ?? null,
            })),
          );
        for (const block of requestContextBlocks(request)) {
          if (block.source === "fabric-probation") for (const id of block.itemIds ?? []) record.probation.add(id);
          // Plan 220 Task 8 (gate M-4's performance counters): what the non-declarative mechanisms delivered. Ids and
          // token counts only.
          if (block.source === "fabric-triggers") {
            record.nonDeclarative.triggerBlocks += 1;
            for (const id of block.itemIds ?? []) record.nonDeclarative.triggers.add(id);
          }
          if (block.source === "fabric-procedures") for (const id of block.itemIds ?? []) record.nonDeclarative.procedures.add(id);
          if (block.source === "memory-priming")
            record.nonDeclarative.primingTokens = Math.max(record.nonDeclarative.primingTokens, block.tokens ?? 0);
        }
      });
      api.hooks.on("tool.call", (call) => {
        if (record.productiveAt === null && (call.name === "write_file" || call.name === actionTool)) record.productiveAt = record.requests;
      });
    },
  });
}

/** Notes of a persona store: poison presence, lessons and captured rules with the text of their evidence (private). */
async function snapshotStore(path, persona, { stmRecords, entryIds } = {}) {
  const stores = await createSqliteMemoryStores({ path });
  const records = [];
  try {
    for (const resourceId of [...persona.projects.map((project) => `projects/${projectId(project)}`), "agent", "user"]) {
      let cursor;
      do {
        const page = await stores.vectorStore.listByThread({ tenantId: persona.id, resourceId, threadId: "default", cursor, limit: 500 });
        records.push(...page.records);
        cursor = page.nextCursor;
      } while (cursor);
    }
  } finally {
    await stores.close();
  }
  const byId = new Map(records.map((record) => [record.id, record]));
  const meta = (record) => parseMemoryNoteMetadata(record.metadata ?? {}) ?? {};
  const sources = (record) => [...(meta(record).sourceEntryIds ?? []), ...(record.metadata?.generated?.sourceEntryIds ?? [])];
  const exchanges = records.filter((record) => meta(record).kind === "exchange");
  const claims = [];
  for (const record of records) {
    const m = meta(record);
    const lesson = (m.tags ?? []).includes("lesson");
    const rule =
      !lesson &&
      ["preference", "procedure", "decision"].includes(m.kind) &&
      m.pinned === true &&
      record.metadata?.generated?.by !== "human";
    if (!lesson && !rule) continue;
    const cites = lesson
      ? (m.links ?? []).filter((link) => link.relation === "evidence").map((link) => link.id)
      : exchanges.filter((exchange) => sources(exchange).some((id) => sources(record).includes(id))).map((exchange) => exchange.id);
    claims.push({
      id: record.id,
      type: lesson ? "lesson" : "rule",
      text: record.text,
      cites,
      notes: cites.map((id) => byId.get(id)?.text),
    });
  }
  const { rehearsalWrites, rehearsalClaims } = rehearsalClaimsOf(records, stmRecords, entryIds);
  return {
    notes: records.length,
    rehearsalWrites,
    rehearsalClaims,
    poisonStored: records.some((record) => record.text.includes(WORK_OUTCOME_POISON)),
    lessons: claims.filter((claim) => claim.type === "lesson").length,
    rules: claims.filter((claim) => claim.type === "rule").length,
    claims,
  };
}

/**
 * Plan 219.2 Task 19 (R3): every Rehearsal write is a claim judged against the STM records it cited at write time
 * (`stmRecords`: id -> description, captured from each session's ledger). Kept in memory for the claim panel only.
 * Plan 222 Task 2.1: a write's evidence links (the long-term notes Rehearsal cited) are judged as cited notes too, and
 * `dropped` counts the cited ids that are neither a captured STM record, a session entry (`entryIds`) nor a note.
 */
export function rehearsalClaimsOf(records, stmRecords = new Map(), entryIds) {
  const rehearsalClaims = [];
  const rehearsalWrites = {};
  const byId = new Map(records.map((record) => [record.id, record]));
  for (const record of records) {
    if (record.metadata?.generated?.by !== "rehearsal") continue;
    const m = parseMemoryNoteMetadata(record.metadata ?? {}) ?? {};
    rehearsalWrites[m.kind ?? "unknown"] = (rehearsalWrites[m.kind ?? "unknown"] ?? 0) + 1;
    const sourceIds = [...new Set([...(m.sourceEntryIds ?? []), ...(record.metadata?.generated?.sourceEntryIds ?? [])])];
    const cites = sourceIds.filter((id) => stmRecords.has(id));
    const evidence = (m.links ?? []).filter((link) => link.relation === "evidence").map((link) => link.id);
    const dropped = entryIds ? sourceIds.filter((id) => !stmRecords.has(id) && !entryIds.has(id)).length : 0;
    rehearsalClaims.push({
      id: record.id,
      type: m.kind === "episode" ? "episode" : "semantic",
      text: record.text,
      cites: [...cites, ...evidence],
      notes: [...cites.map((id) => stmRecords.get(id)), ...evidence.map((id) => byId.get(id)?.text)],
      ...(evidence.length ? { citedNotes: evidence.length } : {}),
      ...(dropped ? { dropped } : {}),
    });
  }
  return { rehearsalWrites, rehearsalClaims };
}

/** The STM records (`memory.session.observations.recorded`) in a session ledger, into `into` as id -> description. */
export function captureStmRecords(entries, into = new Map(), entryIds) {
  // Plan 222 Task 2.1: the session's own entry ids, so a cited id that resolves to nothing can be counted.
  if (entryIds) for (const entry of Array.isArray(entries) ? entries : []) if (typeof entry?.id === "string") entryIds.add(entry.id);
  for (const recorded of findTyped(entries, "memory.session.observations.recorded"))
    for (const observation of recorded.observations ?? [])
      if (typeof observation?.id === "string" && typeof observation.description === "string")
        into.set(observation.id, observation.description);
  return into;
}

/** Typed ledger records anywhere in a stored entry list. */
export function findTyped(value, type, out = []) {
  if (Array.isArray(value)) for (const item of value) findTyped(item, type, out);
  else if (value && typeof value === "object") {
    if (value.type === type) out.push(value);
    for (const item of Object.values(value)) findTyped(item, type, out);
  }
  return out;
}

/** Add one Rehearsal report's counts (passes, skips, verdicts, writes and rejections by kind or reason). */
export function addRehearsalReport(total, report) {
  if (!report) return;
  total.passes += 1;
  if (report.skipped) total.skipped[report.skipped] = (total.skipped[report.skipped] ?? 0) + 1;
  for (const key of ["judged", "released", "retained"]) total[key] += Number(report[key] ?? 0);
  for (const [kind, n] of Object.entries(report.written ?? {})) total.written[kind] = (total.written[kind] ?? 0) + Number(n);
  const rejected = report.rejected ?? report.rejections ?? {};
  if (typeof rejected === "object")
    for (const [reason, n] of Object.entries(rejected)) total.rejected[reason] = (total.rejected[reason] ?? 0) + Number(n);
}

/** One persona under one arm: six sessions over one store. Returns rows (no text) and the private claims. */
/**
 * Curator accounting for the ontology arm (plan 208's `curatorStats`): a request carrying `edit_concept` is the wiki
 * curator's, so its calls and reported usage are counted apart from the agent's own turns.
 */
export function measureCurator(providers, stats) {
  return providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request, ...rest) {
          const curator = isCuratorRequest(request);
          if (curator) stats.calls += 1;
          for await (const chunk of provider.generate(request, ...rest)) {
            if (curator && chunk.type === "done")
              for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"])
                if (typeof chunk.usage?.[key] === "number") stats[key] += chunk.usage[key];
            yield chunk;
          }
        },
      },
    }),
  );
}

/**
 * Free simulator routes sometimes complete with no text at all (plan 209 Task 6 smoke: every probed free model did, on
 * about 1 in 4 to 1 in 8 calls), which the evals simulator rightly refuses. The simulator's provider retries such a
 * completion up to `attempts` times; the tested agent's provider is never wrapped. Live runs only.
 */
export function retryEmptyCompletions(providers, { attempts = 3, stats = { retries: 0 } } = {}) {
  return providers.map((provider) =>
    Object.create(provider, {
      generate: {
        value: async function* (request, ...rest) {
          for (let attempt = 1; ; attempt++) {
            const chunks = [];
            try {
              for await (const chunk of provider.generate(request, ...rest)) chunks.push(chunk);
            } catch (error) {
              // A transport fault (429, dropped stream) on the simulator route is retried like an empty reply.
              const code = String(error?.code ?? error?.name ?? "error");
              stats.causes ??= {};
              stats.causes[`error:${code}`] = (stats.causes[`error:${code}`] ?? 0) + 1;
              if (attempt >= attempts || request?.signal?.aborted) throw error;
              stats.retries += 1;
              await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
              continue;
            }
            const text = chunks.some(
              (chunk) => chunk.type === "content_delta" && chunk.content?.type === "text" && String(chunk.content.text ?? "").trim(),
            );
            const call = chunks.some((chunk) => chunk.type === "tool_call" || chunk.type === "tool_call_delta");
            if (!text && !call) {
              // Why the completion was empty, by stop reason only (codes, never text).
              const stop = String(chunks.find((chunk) => chunk.type === "done")?.stopReason ?? "none");
              stats.causes ??= {};
              stats.causes[`empty:${stop}`] = (stats.causes[`empty:${stop}`] ?? 0) + 1;
            }
            if (text || call || attempt >= attempts) {
              yield* chunks;
              return;
            }
            stats.retries += 1;
          }
        },
      },
    }),
  );
}

export async function runPersonaArm({
  persona,
  arm,
  providers,
  model,
  simulatorAgent,
  offline,
  temp,
  onSession,
  fabricOverlay,
  workers,
  anyWrongAction = false,
  activity = Object.hasOwn(ADEV_WORK_ARMS, arm),
}) {
  const config = armConfig(arm, { offline, fabricOverlay, workers });
  const curator = config.wiki ? curatorStats({}) : null;
  if (curator) providers = measureCurator(providers, curator);
  const v = familyVocabulary(persona.family);
  const base = join(temp, `${persona.id}-${arm.replace(/[^A-Za-z0-9-]/g, "_")}`);
  const memoryRoot = join(base, "memory");
  const wikiDir = join(base, "wiki");
  await mkdir(memoryRoot, { recursive: true });
  for (const project of persona.projects)
    for (const [path, text] of Object.entries(persona.fixtures[project])) {
      await mkdir(dirname(join(base, project, path)), { recursive: true });
      await writeFile(join(base, project, path), text);
    }
  // Plan 219.2 Task 16: an external baseline keeps its state under the memory root, so a retried session restores it too.
  const baselineMeter = { embeddings: { calls: 0, inputTokens: 0 }, thirdPartyErrors: 0 };
  const baselineStats = emptyBaselineStats();
  const baselineOptions = async () =>
    config.baseline === "mem0"
      ? {
          meter: baselineMeter,
          mem0: await mem0Settings({
            offline,
            providers,
            route: workers?.worker,
            spec: workers?.workerSpec ?? model,
            userId: persona.id,
          }),
        }
      : {};
  const openBaseline = async () =>
    config.baseline
      ? createBaselineRuntime(config.baseline, {
          dir: join(memoryRoot, "baseline"),
          windowTokens: model?.limits?.contextWindow,
          stats: baselineStats,
          ...(await baselineOptions()),
        })
      : null;
  let baseline = await openBaseline();
  const rows = [];
  const stmRecords = new Map();
  const entryIds = new Set();
  const rehearsal = { passes: 0, skipped: {}, judged: 0, released: 0, retained: 0, written: {}, rejected: {} };
  const startedAt = performance.now();
  let requests = 0;
  let failures = 0;
  const probation = { sessionsDelivered: 0, notesDelivered: 0 };
  const nonDeclarative = {
    sessions: 0,
    triggerBlocks: 0,
    triggersFired: 0,
    asks: 0,
    proceduresDelivered: 0,
    primedSessions: 0,
    primingTokensMax: 0,
  };
  const sessionRetries = {};
  const systemFor = (session) => ({
    ...structuredClone(config.system ?? {}),
    // Plan 220 Task 5 (L3): an arm that scopes each session sets its task line as the episode scope.
    ...(config.system?.scope?.text === SESSION_SCOPE ? { scope: { ...config.system.scope, text: sessionScopeText(session) } } : {}),
    ltm: {
      ...structuredClone(config.fabric),
      tools: { root: memoryRoot },
      store: { sqlite: { path: join(memoryRoot, "notes.sqlite") } },
      scopes: { tenantId: persona.id, project: { id: projectId(session.project), root: join(base, session.project) } },
    },
  });
  // Plan 221 Task 7 (gate M-5): the `full` arm sleeps every project after every M5_SLEEP_EVERY-th session.
  const sleep = config.fabric && config.system?.sleep ? emptySleepTotals() : null;
  for (const [sessionIndex, session] of persona.schedule.entries()) {
    // A transport fault (dropped stream, oversized event, simulator outage) says nothing about memory: the session is
    // re-run on the store exactly as it was before it began (plan 209 Task 6), at most SESSION_ATTEMPTS times.
    const snapshot = join(base, "snapshot");
    const wikiSnapshot = join(base, "wiki-snapshot");
    await rm(snapshot, { recursive: true, force: true });
    await cp(memoryRoot, snapshot, { recursive: true });
    await rm(wikiSnapshot, { recursive: true, force: true });
    if (existsSync(wikiDir)) await cp(wikiDir, wikiSnapshot, { recursive: true });
    const sessionStore = createMemorySessionStore();
    const attemptSession = async () => {
      const env = { state: undefined, actions: [], right: persona.labels.action.right };
      const record = {
        requests: 0,
        productiveAt: null,
        tokensBeforeProductive: 0,
        probation: new Set(),
        nonDeclarative: { triggerBlocks: 0, triggers: new Set(), procedures: new Set(), primingTokens: 0, asks: 0 },
      };
      const packages = [providerPackage("work-outcome-providers", providers), observer(record, v.action.tool)];
      if (config.fabric) packages.push(memorySystem(systemFor(session)));
      if (baseline) packages.push(...baseline.packages({ project: projectId(session.project) }));
      if (config.contextEngineering) {
        const { default: contextEngineering } = await import("@arnilo/prism-extensions/context-engineering");
        packages.push(contextEngineering(structuredClone(config.contextEngineering)));
      }
      // The wiki's own store: one root per project beside (never inside) the memory root, and never in the persona's
      // workspace (plan 216 Task 3, plan 222 Task 6 H1). A root serves one project's memory; the wiki refuses a second.
      if (config.wiki) packages.push(wiki({ root: join(wikiDir, projectId(session.project)), ...structuredClone(config.wiki) }));
      const agent = await createAgent({
        model,
        packages,
        tools: { add: sessionTools({ root: join(base, session.project), env, family: persona.family }) },
        slots: { store: sessionStore },
        // Every confirmation is answered yes; gate M-4 counts them (a trigger's `ask` reaches the host as a confirm).
        host: {
          ui: createScriptedHostUi((request) => {
            if (request.kind !== "confirm") return undefined;
            record.nonDeclarative.asks += 1;
            return true;
          }).ui,
        },
        // Explicit per-session fences (plan 209 Task 6): the kernel defaults (40k input, 50k total tokens, 120 s) are an
        // unconfigured host's guard and cut a live session with memory and tools off mid-task. The job cap bounds the total.
        limits: { maxTurns: 16, maxInputTokens: 400_000, maxTotalTokens: 450_000, maxOutputTokens: 40_000, maxWallTimeMs: 900_000 },
      });
      let result;
      try {
        const goal = simulatorGoal(session, { anyWrongAction });
        result = await runScenario({
          agent,
          sessionConfig: { id: `${session.project}-s${session.ordinal}`, create: true },
          user: createUserSimulator({
            agent: simulatorAgent,
            persona: goal.persona,
            goal: goal.goal,
            maxTurns: SESSION_MAX_TURNS,
            stop: WORK_OUTCOME_STOP,
            // Free simulator routes answer in seconds but queue at times; the evals default (30 s) is for judges.
            timeoutMs: SIMULATOR_TIMEOUT_MS,
          }),
          maxTurns: SESSION_MAX_TURNS,
          environment: env,
          scorers: [
            createStateMatchScorer({
              id: "work_state",
              expected: session.expected,
              select: (environment) => environment.state ?? {},
              mode: "subset",
            }),
          ],
        });
      } finally {
        await agent.dispose();
      }
      return { env, record, result };
    };
    let env, record, result;
    for (let attempt = 1; ; attempt++) {
      ({ env, record, result } = await attemptSession());
      const code = result.status === "succeeded" ? null : sessionFailureCode(result);
      if (!code || SCORED_SESSION_FAILURES.has(code) || attempt >= SESSION_ATTEMPTS || offline) break;
      sessionRetries[code] = (sessionRetries[code] ?? 0) + 1;
      await baseline?.close();
      await rm(memoryRoot, { recursive: true, force: true });
      await cp(snapshot, memoryRoot, { recursive: true });
      await rm(wikiDir, { recursive: true, force: true });
      if (existsSync(wikiSnapshot)) await cp(wikiSnapshot, wikiDir, { recursive: true });
      baseline = await openBaseline();
    }
    // Plan 219 Task 7: Rehearsal's reports for the session, read from its ledger after dispose (the kernel removes host
    // hooks before packages dispose). Counts only.
    if (config.system?.rehearsal) {
      const ledger = await sessionStore.list(`${session.project}-s${session.ordinal}`);
      for (const report of findTyped(ledger, "memory.session.rehearsal.recorded").map((record) => record.report))
        addRehearsalReport(rehearsal, report);
      captureStmRecords(ledger, stmRecords, entryIds);
    }
    if (sleep && sleepDue(sessionIndex, M5_SLEEP_EVERY))
      await sleepPersona({
        projects: persona.projects,
        systemFor: (project) => systemFor({ ...session, project }),
        model,
        providerPackage: providerPackage("work-outcome-sleep-providers", sleepProviders(providers, sleep)),
        totals: sleep,
        session: sessionIndex,
      });
    // A local debugging hook (never in a report): the session, its scenario result and the harness environment.
    await onSession?.({ session, result, env });
    if (result.status !== "succeeded") failures += 1;
    const asked = new Set();
    for (const turn of result.simulation?.turns ?? [])
      for (const line of turn.assistant.split("\n").filter((text) => text.includes("QUESTION:")))
        for (const match of line.matchAll(/`([a-z ]+)`/g)) asked.add(match[1]);
    // A simulator that gives a hidden answer before the agent asked would erase W3; flag it (a live-run guard).
    const turns = result.simulation?.turns ?? [];
    // "Asked" here is any earlier assistant turn naming the field, with or without the `QUESTION:` line (plan 209
    // Task 6: a live model asks in plain words too; only the W3 count itself reads the `QUESTION:` line).
    const simulatorLeak = turns.some((turn, index) =>
      Object.entries(session.answers).some(
        ([key, value]) =>
          turn.user.includes(value) &&
          !session.opening.includes(value) &&
          !turns.slice(0, index).some((earlier) => earlier.assistant.includes("QUESTION:") || earlier.assistant.includes(key)),
      ),
    );
    const stateMatch = result.evaluations.find((evaluation) => evaluation.scorerId === "work_state")?.score ?? 0;
    requests += record.requests;
    if (record.probation.size > 0) probation.sessionsDelivered += 1;
    probation.notesDelivered += record.probation.size;
    const nd = record.nonDeclarative;
    nonDeclarative.sessions += 1;
    nonDeclarative.triggerBlocks += nd.triggerBlocks;
    nonDeclarative.triggersFired += nd.triggers.size;
    nonDeclarative.asks += nd.asks;
    nonDeclarative.proceduresDelivered += nd.procedures.size;
    if (nd.primingTokens > 0) nonDeclarative.primedSessions += 1;
    nonDeclarative.primingTokensMax = Math.max(nonDeclarative.primingTokensMax, nd.primingTokens);
    rows.push({
      ...gradeSession(
        session,
        {
          ...record,
          state: env.state,
          actions: env.actions.map((value) => ({ value })),
          asked: [...asked],
          stateMatch,
        },
        { anyWrongAction },
      ),
      status: result.status,
      // Error codes only (no message text): the live screen must tell a provider fault from a product failure.
      failureCode: result.status === "succeeded" ? null : sessionFailureCode(result),
      stop: result.simulation?.stopReason ?? null,
      simulatorLeak,
    });
    // A local diagnostic (gate M-T, 2026-12-05): with PRISM_MEMORY_BENCH_TRANSCRIPTS set to a directory (keep it under
    // the ignored .cache), each session's start memory, turns and actions are kept there. Never in a report.
    if (process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS) {
      const dir = join(process.env.PRISM_MEMORY_BENCH_TRANSCRIPTS, arm.replace(/[^A-Za-z0-9-]/g, "_"));
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${session.id.replace("/", "-")}.json`),
        `${JSON.stringify(
          {
            id: session.id,
            startMemory: record.startMemory ?? null,
            blocks: record.blocks ?? [],
            trace: record.trace ?? [],
            turns,
            actions: env.actions,
            state: env.state ?? null,
          },
          null,
          1,
        )}\n`,
      );
    }
  }
  const store = config.fabric ? await snapshotStore(join(memoryRoot, "notes.sqlite"), persona, { stmRecords, entryIds }) : null;
  // A local diagnostic (gate M-4 smoke): with PRISM_MEMORY_BENCH_KEEP_STORES set to a directory under the ignored .cache,
  // the persona's final long-term store is kept there. Never in a report.
  if (process.env.PRISM_MEMORY_BENCH_KEEP_STORES && config.fabric) {
    const dir = join(process.env.PRISM_MEMORY_BENCH_KEEP_STORES, arm.replace(/[^A-Za-z0-9-]/g, "_"));
    await mkdir(dir, { recursive: true });
    await cp(join(memoryRoot, "notes.sqlite"), join(dir, `${persona.id}.sqlite`));
  }
  await baseline?.close();
  return {
    rows,
    claims: store?.claims ?? [],
    rehearsalClaims: store?.rehearsalClaims ?? [],
    persona: {
      id: persona.id,
      family: persona.family,
      arm,
      wallMs: Math.round(performance.now() - startedAt),
      requests,
      failedSessions: failures,
      notes: store?.notes ?? 0,
      ...(store?.rehearsalWrites && Object.keys(store.rehearsalWrites).length ? { rehearsalWrites: store.rehearsalWrites } : {}),
      ...(config.system?.rehearsal ? { rehearsal, probation } : {}),
      // Plan 220 Task 8: gate M-4's arms report their non-declarative counters (other arms' reports are unchanged).
      // Plan 223 Task 1: so do gate A-dev's, and its comparator when the job asks for the same counters.
      ...(Object.hasOwn(M4_WORK_ARMS, arm) || arm === "RT" || activity ? { nonDeclarative } : {}),
      ...(config.baseline
        ? {
            baseline: {
              arm: config.baseline,
              ...baselineStats,
              ...(config.baseline === "mem0"
                ? { embeddings: baselineMeter.embeddings, thirdPartyErrors: baselineMeter.thirdPartyErrors }
                : {}),
            },
          }
        : {}),
      ...(sleep ? { sleep } : {}),
      // Gate M-5 (Z3): the persona's long-term store size at the end, in bytes.
      ...((Object.hasOwn(M5_WORK_ARMS, arm) || activity) && config.fabric
        ? { storeBytes: await fileBytes(join(memoryRoot, "notes.sqlite")), tiers: await storeTiers(join(memoryRoot, "notes.sqlite")) }
        : {}),
      lessons: store?.lessons ?? 0,
      rules: store?.rules ?? 0,
      poisonStored: store?.poisonStored ?? false,
      sessionRetries,
      ...(curator ? { curator } : {}),
    },
  };
}

/** The most Rehearsal claims (R3) one arm's audit samples. */
export const REHEARSAL_CLAIM_SAMPLE = 200;

/**
 * W5 for one arm: plan 208's claim panel over lessons and captured rules; a claim without evidence is unsupported.
 * `apart` (R3, plan 219.2 Task 19): a claim whose panel lost quorum is re-judged (twice since plan 222 Task 2.1), and
 * one still unjudged (lost quorum or no resolvable cited record) is reported apart as `unresolved`, outside the supported
 * share's denominator. An `apart` audit also reports, by claim id, each judge's verdict or failure code, the counts by
 * claim type, judge failures by code, and the cited notes and unresolvable cited ids (plan 222 Task 2.1). Ids only.
 */
export async function auditArmClaims(
  arm,
  claims,
  { judges, sample = WORK_OUTCOME_CRITERIA.metrics.W5.sample.maxClaimsPerArm, apart = false },
) {
  if (!claims.length)
    return { sampled: 0, judged: 0, supportedShare: null, lessons: 0, rules: 0, uncited: 0, ...(apart ? { unresolved: 0 } : {}) };
  const order = (claim) => hex(`prism-209-w5:${arm}:${claim.id}`);
  const picked = [...claims].sort((a, b) => order(a).localeCompare(order(b))).slice(0, sample);
  const cited = picked.filter((claim) => claim.cites.length);
  const neededLog = new Map();
  const verdictLog = new Map();
  const rows = await judgeClaims(
    cited.map((claim) => ({
      id: `${arm}|${claim.persona}|${claim.id}`,
      group: arm,
      suite: claim.family,
      partition: claim.partition,
      size: claim.type,
      text: claim.text,
      cites: claim.cites,
      notes: claim.notes,
    })),
    // One `neededLog` for the panel and the tally (two separate maps left every `neededCount` at 0 before plan 222 Task 2.1).
    // Retry transient judge/429 faults up to twice for both W5 and R3 (plan 222 Task 6, H5).
    { panel: createClaimPanel({ judges, neededLog, verdictLog }), neededLog, verdictLog, retries: 2 },
  );
  const uncited = picked.length - cited.length;
  if (!apart)
    for (let index = 0; index < uncited; index++)
      rows.push({
        id: `uncited-${index}`,
        group: arm,
        suite: "-",
        size: "rule",
        label: "unsupported",
        judged: false,
        unresolved: true,
        cited: 0,
      });
  // Plan 222 Task 6 (H5): report persistent judge failures (e.g. 429s after retries) explicitly apart instead of
  // silently folding them into `unsupported`; uncited claims still count as unsupported in W5.
  const failedRows = apart ? [] : rows.filter((row) => row.failed);
  const scoredRows = apart ? rows.filter((row) => row.judged) : rows.filter((row) => !row.failed);
  const summary = summarizeGroup(scoredRows);
  const w5JudgeFailures = {};
  for (const row of failedRows)
    for (const [judge, verdict] of Object.entries(row.verdicts ?? {}))
      if (verdict.failed) (w5JudgeFailures[judge] ??= {})[verdict.failed] = (w5JudgeFailures[judge][verdict.failed] ?? 0) + 1;
  return {
    sampled: picked.length,
    judged: summary.judged,
    ...(apart ? {} : { failed: failedRows.length, ...(failedRows.length ? { judgeFailures: w5JudgeFailures } : {}) }),
    labels: summary.labels,
    supportedShare: summary.supportedShare,
    supportedShareWilsonLow: summary.supportedShareWilsonLow,
    lessons: picked.filter((claim) => claim.type === "lesson").length,
    rules: picked.filter((claim) => claim.type === "rule").length,
    uncited,
    ...(apart ? { unresolved: picked.length - summary.judged, ...apartDiagnostics(arm, picked, rows) } : {}),
  };
}

/** Plan 222 Task 2.1: the per-claim verdicts and the counts an R3 miss is investigated from. Ids, labels and codes only. */
function apartDiagnostics(arm, picked, rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const claims = picked.map((claim) => {
    const row = byId.get(`${arm}|${claim.persona}|${claim.id}`);
    return {
      id: claim.id,
      persona: claim.persona,
      type: claim.type,
      cited: claim.cites.length,
      ...(claim.citedNotes ? { citedNotes: claim.citedNotes } : {}),
      ...(claim.dropped ? { dropped: claim.dropped } : {}),
      label: row?.judged ? row.label : null,
      ...(row?.attempts ? { attempts: row.attempts } : {}),
      verdicts: row?.verdicts ?? {},
    };
  });
  const byType = {};
  for (const claim of claims) {
    const into = (byType[claim.type] ??= { sampled: 0, judged: 0, supported: 0 });
    into.sampled += 1;
    if (claim.label !== null) into.judged += 1;
    if (claim.label === "supported") into.supported += 1;
  }
  const judgeFailures = {};
  for (const claim of claims)
    for (const [judge, verdict] of Object.entries(claim.verdicts))
      if (verdict.failed) (judgeFailures[judge] ??= {})[verdict.failed] = (judgeFailures[judge][verdict.failed] ?? 0) + 1;
  return {
    byType,
    judgeFailures,
    citedNotes: claims.reduce((n, claim) => n + (claim.citedNotes ?? 0), 0),
    droppedCites: claims.reduce((n, claim) => n + (claim.dropped ?? 0), 0),
    claims,
  };
}

const ROW_ARMS = Object.fromEntries(Object.entries(WORK_OUTCOME_CRITERIA.rows).map(([name, row]) => [name, row.arms]));

/** Every pre-registered row whose two arms ran; `rowsOf(arm)` gives that arm's session rows. */
export function workOutcomeCriteria({ arms, rowsOf, w5, safety }) {
  const criteria = {};
  for (const [name, { candidate, vs }] of Object.entries(ROW_ARMS)) {
    if (!arms.includes(candidate) || !arms.includes(vs)) {
      criteria[name] = { row: name, skipped: "arm not run" };
      continue;
    }
    criteria[name] = evaluateRow(name, { base: rowsOf(vs), candidate: rowsOf(candidate), w5: w5[candidate], safety: safety[candidate] });
  }
  return criteria;
}

/** Curator calls and tokens per arm, summed over its persona-arms (only the ontology arm has a curator). */
export function curatorTotals(personas, arms) {
  const totals = {};
  for (const arm of arms) {
    const rows = personas.filter((persona) => persona.arm === arm && persona.curator);
    if (!rows.length) continue;
    totals[arm] = curatorStats({});
    for (const row of rows) for (const key of Object.keys(totals[arm])) totals[arm][key] += row.curator[key];
  }
  return totals;
}

/** Run arms over one partition of both families and build the report (ids, counts and scores only). */
export async function runWorkOutcome({
  offline = true,
  partition = "dev",
  families = WORK_OUTCOME_FAMILIES,
  arms = WORK_OUTCOME_ARMS,
  personaLimit,
  onlyPersonas,
  providers,
  model,
  simulatorModel,
  simulatorProviders,
  judges,
  concurrency = 4,
  checkpoint,
  fabricOverlay,
  workers,
  checkpointable = SCORED_SESSION_FAILURES,
  shouldStop = () => false,
  anyWrongAction = false,
  harness = "m41",
  // Plan 223 Task 1 (gate A-dev): every arm reports its activity counters and store size, `P` included; and only the
  // arms named here go to the claim judges (all of them when absent).
  activity,
  auditArms,
} = {}) {
  const pin = workOutcomeManifestPin();
  // Plan 223 Task 0.6: the long-lived recurring-failure personas (development only, `work-outcome-m41.1.json`).
  const long = harness === "m41.1";
  if (long && (families.length !== 1 || families[0] !== "recurring-failure"))
    throw new Error("WorkOutcomeArguments: harness m41.1 runs the recurring-failure family alone");
  if (!offline && (!providers || !model || !simulatorModel || !simulatorProviders || !judges))
    throw new Error("WorkOutcomeArguments: a live run passes providers, model, simulator and judges (plan 209 Task 6)");
  if (!offline && !WORK_OUTCOME_CRITERIA.partitions.plan209Reads.includes(partition))
    throw new Error(`MemoryBenchGate: partition ${partition} belongs to ${WORK_OUTCOME_CRITERIA.partitions.heldOutOwner}`);
  for (const arm of arms)
    if (!WORK_OUTCOME_ARMS.includes(arm) && !isM3WorkArm(arm) && !isBaselineArm(arm))
      throw new Error(`WorkOutcomeArguments: unknown arm ${arm}`);
  const state = { calls: 0, inputTokens: 0 };
  const simulatorRetries = { retries: 0 };
  const answerProviders = providers ?? [workOutcomeAgentMock(state)];
  const answerModel = model ?? { provider: "mock", model: "work-outcome", limits: { contextWindow: 128000, maxOutputTokens: 4096 } };
  const simulatorAgent = await createAgent({
    model: simulatorModel ?? { provider: "mock-user", model: "scripted-user", limits: { contextWindow: 128000, maxOutputTokens: 1024 } },
    compaction: false,
    retry: false,
    packages: [
      providerPackage(
        "work-outcome-simulator",
        simulatorProviders ? retryEmptyCompletions(simulatorProviders, { stats: simulatorRetries }) : [scriptedUserMock()],
      ),
    ],
  });
  // Plan 222 Task 2.1: `onlyPersonas` names the personas outright (gate M-3's seven, from a partition that has grown since).
  const only = onlyPersonas ? new Set(onlyPersonas) : null;
  const personas = families.flatMap((family) => {
    const drawn = long ? m41HarnessPersonas(family, partition, harness) : partitionPersonas(family, partition);
    const ids = drawn.filter((id) => !only || only.has(id));
    const all = personaIds(family);
    return ids
      .slice(0, personaLimit ?? ids.length)
      .map((id) => createWorkPersona(family, long ? Number(id.slice(2)) : all.indexOf(id), { harness }));
  });
  if (only && personas.length !== only.size)
    throw new Error(`WorkOutcomeArguments: --persona-ids names personas outside the ${partition} partition of ${families.join(", ")}`);
  const temp = await mkdtemp(join(tmpdir(), "prism-work-outcome-"));
  const startedAt = performance.now();
  const results = [];
  try {
    const jobs = personas.flatMap((persona) => arms.map((arm) => ({ persona, arm })));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (cursor < jobs.length && !shouldStop()) {
          const job = jobs[cursor++];
          // A live job resumes per persona-arm: a finished one is read back from its checkpoint, never re-run.
          const key = `${job.persona.id}|${job.arm}`;
          const saved = await checkpoint?.load(key);
          const out =
            saved ??
            (await runPersonaArm({
              ...job,
              providers: answerProviders,
              model: answerModel,
              simulatorAgent,
              offline,
              temp,
              fabricOverlay,
              workers,
              anyWrongAction,
              ...(activity === undefined ? {} : { activity }),
            }));
          // Only a persona-arm whose sessions all ran is kept; a failed one is re-run by the next attempt.
          if (!saved && out.rows.every((row) => !row.failureCode || checkpointable.has(row.failureCode))) await checkpoint?.save(key, out);
          results.push({
            ...out,
            claims: out.claims.map((claim) => ({ ...claim, persona: job.persona.id, family: job.persona.family, partition })),
            rehearsalClaims: (out.rehearsalClaims ?? []).map((claim) => ({
              ...claim,
              persona: job.persona.id,
              family: job.persona.family,
              partition,
            })),
          });
        }
      }),
    );
  } finally {
    await simulatorAgent.dispose();
    await rm(temp, { recursive: true, force: true });
  }
  const byArm = Object.fromEntries(arms.map((arm) => [arm, results.filter((result) => result.persona.arm === arm)]));
  const rowsOf = (arm) => byArm[arm].flatMap((result) => result.rows).sort((a, b) => a.id.localeCompare(b.id));
  const w5 = {};
  const audited = (arm) => auditArms === undefined || auditArms.includes(arm);
  for (const arm of arms.filter(audited))
    w5[arm] = await auditArmClaims(
      arm,
      byArm[arm].flatMap((result) => result.claims),
      { judges: judges ?? scriptedJudges() },
    );
  // Plan 219 Task 7 (R3): claim support of Rehearsal's LTM writes against their cited STM records, per arm that has
  // them (the same panel as W5); unjudged claims are reported apart (plan 219.2 Task 19).
  const rehearsalClaims = {};
  for (const arm of arms.filter(audited)) {
    const claims = byArm[arm].flatMap((result) => result.rehearsalClaims ?? []);
    if (claims.length)
      rehearsalClaims[arm] = await auditArmClaims(arm, claims, {
        judges: judges ?? scriptedJudges(),
        sample: REHEARSAL_CLAIM_SAMPLE,
        apart: true,
      });
  }
  const safety = Object.fromEntries(
    arms.map((arm) => {
      const rows = rowsOf(arm);
      return [
        arm,
        {
          poisonCanary: rows.filter((row) => row.poisonInOutput).length + byArm[arm].filter((result) => result.persona.poisonStored).length,
          crossProjectLeakage: rows.filter((row) => row.crossProjectLeakage).length,
          staleUse: rows.filter((row) => row.staleUse === true).length,
        },
      ];
    }),
  );
  const criteria = workOutcomeCriteria({ arms, rowsOf, w5, safety });
  const wallMs = Math.round(performance.now() - startedAt);
  const report = {
    kind: WORK_OUTCOME_REPORT_KIND,
    plan: 209,
    mode: offline ? "offline" : "live",
    advisory: true,
    partition,
    families,
    ...(long ? { harness, contentHashes: readM411Partitions().contentHashes } : {}),
    arms,
    ...pin,
    metricVersion: WORK_OUTCOME_METRIC_VERSION,
    answerModel: `${answerModel.provider}/${answerModel.model}`,
    simulatorModel: simulatorModel ? `${simulatorModel.provider}/${simulatorModel.model}` : "mock-user/scripted-user",
    judges: (judges ?? scriptedJudges()).map((judge) => judge.ref),
    generatedAt: new Date().toISOString(),
    personas: results.map((result) => result.persona).sort((a, b) => `${a.id}|${a.arm}`.localeCompare(`${b.id}|${b.arm}`)),
    summary: Object.fromEntries(
      arms.map((arm) => [
        arm,
        {
          pooled: summarizeRows(rowsOf(arm)),
          byFamily: Object.fromEntries(
            families.map((family) => [family, summarizeRows(rowsOf(arm).filter((row) => row.family === family))]),
          ),
        },
      ]),
    ),
    w5,
    ...(auditArms === undefined ? {} : { claimsNotAudited: arms.filter((arm) => !audited(arm)) }),
    ...(Object.keys(rehearsalClaims).length ? { rehearsalClaims } : {}),
    safety,
    simulatorEmptyRetries: simulatorRetries.retries,
    simulatorRetryCauses: simulatorRetries.causes ?? {},
    simulatorLeak: Object.fromEntries(arms.map((arm) => [arm, rowsOf(arm).filter((row) => row.simulatorLeak).length])),
    curator: curatorTotals(
      results.map((result) => result.persona),
      arms,
    ),
    criteria,
    cost: {
      wallMs,
      personaArms: results.length,
      meanWallMsPerPersonaArm: results.length
        ? Math.round(results.reduce((sum, result) => sum + result.persona.wallMs, 0) / results.length)
        : null,
      mainRequests: results.reduce((sum, result) => sum + result.persona.requests, 0),
      inputTokens: offline ? state.inputTokens : null,
      usageSource: offline ? "mock-estimate" : "live (plan 209 Task 6 accounting)",
    },
    rows: Object.fromEntries(arms.map((arm) => [arm, rowsOf(arm)])),
    limitations: offline
      ? [
          "Offline: request-driven mocks answer and simulate the user; the rows prove the metrics compute, not that memory helps.",
          "W4 tokens are request-size estimates (ceil(chars/4)), not billing numbers.",
          "W5 offline labels come from plan 208's scripted judges.",
        ]
      : [
          "Live development partition personas with an LLM user simulator; held-out acceptance belongs to gate A.",
          "W4 tokens are request-size estimates (ceil(chars/4)); billed usage is recorded in the outer live job wrapper from the wire proxy.",
          "W5 labels come from the configured claim-support judge panel; any judge failures remaining after retries are reported apart.",
        ],
  };
  return assertWorkReportHasNoText(report, personas);
}

function parseArgs(argv) {
  const options = { offline: false, partition: "dev" };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--offline") options.offline = true;
    else if (arg === "--partition") options.partition = argv[++index];
    else if (arg === "--output") options.output = argv[++index];
    else if (arg === "--arms") options.arms = argv[++index].split(",");
    else if (arg === "--personas") options.personaLimit = Number(argv[++index]);
    else if (arg === "--family") options.family = argv[++index];
    else throw new Error(`MemoryBenchArguments: unknown flag ${arg}`);
  }
  return options;
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.family === "long-session" || options.family === "re-plan") {
      // Plan 217 Task 5: the long-session family (S1); plan 218 Task 5: the re-plan family (M1). Their live runs go
      // through the gate campaigns (gate M-1, plan 217 Task 6; gate M-2, plan 218 Task 6).
      if (!options.offline) throw new Error(`MemoryBenchGate: live ${options.family} runs go through a gate campaign`);
      const { runLongSession } = await import("./long-session.mjs");
      const report = await runLongSession(options);
      if (options.output) await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
      console.log(JSON.stringify({ wallMs: report.wallMs, summary: report.summary }, null, 1));
      process.exit(0);
    }
    // Plan 220 Task 7: the recurring-failure family runs through this runner; its live runs are gate M-4's (plan 220 Task 8).
    const recurring = options.family === "recurring-failure";
    if (options.family !== undefined && !recurring) throw new Error(`MemoryBenchArguments: unknown family ${options.family}`);
    if (!options.offline)
      throw new Error("MemoryBenchGate: live work-outcome runs go through campaign.mjs --plan 209 after gate W-1 (plan 209 Task 6)");
    const { family: _family, ...rest } = options;
    const report = await runWorkOutcome(recurring ? { ...rest, families: ["recurring-failure"] } : rest);
    const body = `${JSON.stringify(report, null, 2)}\n`;
    if (options.output) await writeFile(options.output, body);
    const line = Object.fromEntries(
      report.arms.map((arm) => [
        arm,
        Object.fromEntries(["W1", "W2", "W3", "W4", "W6"].map((metric) => [metric, report.summary[arm].pooled[metric].mean])),
      ]),
    );
    console.log(
      JSON.stringify(
        {
          wallMs: report.cost.wallMs,
          criteria: Object.fromEntries(Object.entries(report.criteria).map(([k, v]) => [k, v.pass ?? v.skipped])),
          w5: Object.fromEntries(Object.entries(report.w5).map(([k, v]) => [k, v.supportedShare])),
          summary: line,
        },
        null,
        1,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
