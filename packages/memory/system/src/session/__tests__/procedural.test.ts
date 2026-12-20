/**
 * Plan 220.1 Task 3: procedural memory, lessons and skill graduation end to end. Each writer (a lesson, Rehearsal, a
 * user statement) produces a procedure that verification by use promotes and that a later session receives on its cue,
 * on the real agent path: `createAgent` + the memory system (scripted main, STM and Rehearsal models, markdown LTM).
 * Outcomes move the counters, a failing procedure is flagged, and a mature one graduates only through a confirmed draft.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HostUi,
  type HostUiResponse,
  type JsonObject,
  type ModelProvider,
  type ProviderRequest,
  parseSkillFile,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type ToolCallContent,
  toolCallContent,
} from "@arnilo/prism";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import memorySystem, { createMemory, MEMORY_SKILL_ACCEPT_SERVICE, type MemorySkillAcceptHandler } from "../../index.js";
import { resolveMemoryFabricConfig } from "../../ltm/config.js";
import { stepOutcomePatterns } from "../../ltm/delivery/procedures.js";
import { fixProcedureFromSteps } from "../../ltm/fix-procedures.js";
import { TRANSCRIPT_SIGNAL_PATTERNS } from "../../ltm/transcript-signals.js";
import { parseMemoryNoteMetadata } from "../../ltm/types.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>, id = name) => toolCallContent(id, name, args as never);
const bash = (command: string, id: string) => call("bash", { command }, id);
const RUNNER = "E_RUNNER_CONFIG: runner config missing";

/** One main-model step: fixed, or read from the request (the ids the memory tail shows). */
type Step = ToolCallContent | string | ((seen: string) => ToolCallContent | string | Promise<ToolCallContent | string>);

/**
 * The exchange archive writes in the background after a reply; a person's next turn comes long after, a scripted one
 * at once. Wait (at most 5 s) until the exchange note `id` is on disk, as it is by the time a person answers.
 */
async function exchangeWritten(root: string, id: string): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    const files = await readdir(join(root, "notes"), { recursive: true }).catch(() => [] as string[]);
    if (files.some((file) => /(^|\/)exchanges\//.test(file) && file.endsWith(`--${id.slice(0, 8)}.md`))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`exchange ${id} was never archived`);
}

interface World {
  readonly root: string;
  readonly store: ReturnType<typeof createMemorySessionStore>;
  readonly ltm: JsonObject;
}

async function world(ltm: JsonObject = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "prism-procedural-"));
  dirs.push(root);
  return {
    root,
    store: createMemorySessionStore(),
    ltm: {
      tools: { root },
      scopes: { user: false, agent: false, project: { root } },
      exchanges: { steps: true },
      lessons: { nudge: true },
      delivery: { procedures: true, probation: true },
      ...ltm,
    },
  };
}

/** The visible text of a main-model request: the prefix context and every message. */
const seenText = (request: ProviderRequest): string => JSON.stringify({ context: request.context ?? [], messages: request.messages });

/**
 * One session of an agent on `w`: a `bash` tool where `npm test` fails with E_RUNNER_CONFIG until `npm run setup` ran
 * in this session (or always, when `broken`), every other command passes; the main model plays `turns`.
 */
async function session(
  w: World,
  id: string,
  turns: readonly { readonly user: string; readonly steps: readonly Step[] }[],
  options: {
    readonly broken?: boolean;
    readonly rehearse?: (prompt: string, tools: readonly string[]) => readonly ToolCallContent[];
    readonly ui?: HostUi;
    readonly extra?: readonly ReturnType<ReturnType<typeof definePackage>>[];
    readonly skillsDir?: string;
  } = {},
) {
  const requests: ProviderRequest[] = [];
  const rehearsalPrompts: string[] = [];
  /** What Rehearsal's tools answered. */
  const rehearsalResults: string[] = [];
  let setupDone = false;
  const queue: Step[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      if (tools.includes("record_event")) {
        // STM: one passed outcome for the latest assistant line; failures are recorded by code.
        if (!request.messages.some((message) => message.role === "tool")) {
          const prompt = request.messages
            .flatMap((message) => message.content)
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n");
          const last = [...prompt.matchAll(/\] \[([^\]]+)\] assistant: /g)].at(-1)?.[1];
          if (last !== undefined)
            yield providerToolCall(
              call("record_event", {
                kind: "outcome",
                status: "passed",
                description: "Ran npm run setup, then npm test passed",
                sourceEntryIds: [last],
              }),
            );
        }
        return yield providerDone();
      }
      if (tools.includes("judge")) {
        const prompt = request.messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.content)
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("\n");
        const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
        const results = request.messages.filter((message) => message.role === "tool");
        // First call: the writes (if any); then the judgment, once the writes were answered.
        if (results.length === 0) {
          rehearsalPrompts.push(prompt);
          const planned = options.rehearse?.(prompt, tools) ?? [];
          if (planned.length > 0) {
            for (const item of planned) yield providerToolCall(item);
            return yield providerDone();
          }
        } else {
          for (const message of results) rehearsalResults.push(...message.content.map((part) => JSON.stringify(part)));
          if (results.some((message) => message.content.some((part) => part.type === "tool_result" && part.name === "judge")))
            return yield providerDone();
        }
        yield providerToolCall(call("judge", { retain: all }, "j"));
        return yield providerDone();
      }
      requests.push(request);
      const step = queue.shift() ?? "Done.";
      const next = typeof step === "function" ? await step(seenText(request)) : step;
      if (typeof next === "string") yield providerTextDelta(next);
      else yield providerToolCall(next);
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@test/procedural-host",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(provider);
      prism.tools.register({
        name: "bash",
        description: "Runs a command.",
        parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: false },
        execute: (args, context) => {
          const command = String((args as { command?: unknown }).command ?? "");
          if (command === "npm run setup") setupDone = true;
          if (command === "npm test" && options.broken) throw new Error("3 tests failed");
          if (command === "npm test" && !setupDone) throw new Error(`${RUNNER} at /work/${id}`);
          return { toolCallId: context.toolCallId, name: "bash", value: "ok" };
        },
      });
    },
  })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
    slots: { store: w.store },
    ...(options.ui === undefined ? {} : { host: { ui: options.ui } }),
    ...(options.skillsDir === undefined ? {} : { skills: { dirs: [options.skillsDir] } }),
    packages: [
      host,
      ...(options.extra ?? []),
      memorySystem({
        stm: { model: "mock/stm", triggerTokens: 1_000_000, verbatimUserChars: 0 },
        rehearsal: { model: "mock/rehearsal", episodes: true },
        ltm: w.ltm,
      }),
    ],
  });
  const opened = await agent.session({ id, create: true });
  await agent.commands.run("memory:session", {}, { session: opened });
  return {
    agent,
    requests,
    rehearsalPrompts,
    rehearsalResults,
    async play() {
      for (const turn of turns) {
        queue.push(...turn.steps);
        await opened.run(turn.user);
      }
      return this;
    },
    async close() {
      await agent.dispose();
      return this;
    },
  };
}

/** Run one whole session and dispose it (Rehearsal's pass runs on dispose). */
async function runSession(...args: Parameters<typeof session>) {
  const run = await session(...args);
  await run.play();
  await run.close();
  return run;
}

/** A project note's status and fabric metadata, read from the markdown store after the agents are gone. */
async function note(w: World, match: (kind: string, text: string) => boolean) {
  const resolved = resolveMemoryFabricConfig(w.ltm as never);
  const stores = await createMarkdownMemoryStores({ root: join(w.root, "notes") });
  try {
    const memory = createMemory({
      tenantId: resolved.scopes.tenantId,
      resourceId: resolved.scopes.active[0]!.resourceId,
      threadId: "default",
      vectorStore: stores.vectorStore,
    });
    const page = await stores.vectorStore.scanMetadata!({ scope: memory.scope, limit: 500 });
    for (const row of page.rows) {
      const metadata = parseMemoryNoteMetadata(row.metadata);
      if (metadata === undefined) continue;
      const record = await memory.getEntry(row.id);
      if (record?.text !== undefined && match(metadata.kind, record.text))
        return { id: row.id, status: (record.metadata?.status as string | undefined) ?? "verified", metadata, text: record.text };
    }
    return undefined;
  } finally {
    await stores.close();
  }
}

const POINTER = /\[([a-f0-9]{12})\] unverified procedure/;

/** A session where the cue ("tests pass") shows the procedure, the agent follows it, and the tests pass. */
const followed = (pointer: boolean): Step[] => [
  ...(pointer ? [(seen: string) => call("memory.read", { id: POINTER.exec(seen)?.[1] ?? "000000000000" }, "r1")] : []),
  bash("npm run setup", "b1"),
  bash("npm test", "b2"),
  "Done: setup, then the tests passed.",
];

/** Session 1 of the lesson writer: a failed run, the fix, then a lesson citing the turn's exchange (from the nudge). */
async function lessonSession(w: World) {
  return runSession(w, "s1", [
    {
      user: "Make the tests pass",
      steps: [bash("npm test", "b1"), bash("npm run setup", "b2"), bash("npm test", "b3"), "Fixed: setup wrote the config."],
    },
    {
      user: "Save what you learned",
      steps: [
        async (seen) => {
          const exchange = /evidence: \[\\"([a-f0-9]{12})\\"\]/.exec(seen)?.[1];
          if (exchange === undefined) return "no nudge";
          await exchangeWritten(w.root, exchange);
          return call(
            "memory.insert",
            {
              kind: "procedure",
              text: "Make the tests pass",
              tags: ["lesson"],
              evidence: [exchange],
              when: { task: "tests pass" },
              steps: ["Run `npm run setup`", "Run `npm test`"],
            },
            "i1",
          );
        },
        "Saved.",
      ],
    },
  ]);
}

/** Sessions 2–3 follow the candidate pointer (two use sessions verify it); session 4 gets the verified body. */
async function verifyAndDeliver(w: World, match: (kind: string, text: string) => boolean) {
  const written = await note(w, match);
  expect(written).toMatchObject({ status: "candidate" });
  const id = written!.id;
  for (const sid of ["s2", "s3"]) {
    const run = await runSession(w, sid, [{ user: "Make the tests pass", steps: followed(true) }]);
    const tail = JSON.stringify(run.requests[0]!.messages.at(-1));
    expect(tail).toContain(`[${id}] unverified procedure`);
    // Within the lane's budget (delivery.procedures.budgetTokens, 300): the header and one pointer line.
    const lane = /Procedures for this context[^"]*?(?=\\n\\n|")/.exec(tail)?.[0] ?? "";
    expect(Math.ceil(lane.length / 4)).toBeLessThanOrEqual(300);
  }
  const verified = await note(w, match);
  expect(verified).toMatchObject({ id, status: "verified" });
  expect(verified!.metadata.procedure).toMatchObject({ successes: 2 });
  const fourth = await runSession(w, "s4", [{ user: "Make the tests pass", steps: followed(false) }]);
  // Verified, it is a standing rule as well (procedure is a rules kind): the rules block shows its body once, and the
  // cue lane adds no second copy but tracks the use, so the pass on the cue still counts.
  const request = fourth.requests[0]!;
  expect(JSON.stringify(request.context ?? [])).toContain(`[${id}]`);
  expect(JSON.stringify(request.messages.at(-1))).not.toContain(`[${id}]`);
  expect((await note(w, match))!.metadata.procedure).toMatchObject({ successes: 3 });
  return id;
}

describe("procedure writers end to end (plan 220.1 Task 3)", () => {
  it("step_outcome_patterns_read_the_final_step_command", () => {
    expect(stepOutcomePatterns(["Run `npm run build`", "Run `npm run e2e`"])).toEqual(["npm run e2e"]);
    expect(stepOutcomePatterns(["run make check.", "Read the first failure only"])).toEqual(["make check"]);
    expect(stepOutcomePatterns(["Read the docs"])).toEqual([]);
    expect(stepOutcomePatterns(["Run `a.b(c)`"])).toEqual(["a\\.b\\(c\\)"]);
  });

  it("procedure_from_lesson_verifies_and_delivers_next_session", async () => {
    const w = await world();
    const first = await lessonSession(w);
    // The nudge carried the exchange id the lesson cites.
    expect(seenText(first.requests.at(-2)!)).toContain('tags: [\\"lesson\\"]');
    const lesson = await note(w, (kind, text) => kind === "procedure" && text.startsWith("Make the tests pass"));
    expect(lesson!.metadata.tags).toContain("lesson");
    await verifyAndDeliver(w, (kind, text) => kind === "procedure" && text.startsWith("Make the tests pass"));
  });

  it("procedure_from_rehearsal_verifies_and_delivers_next_session", async () => {
    const w = await world();
    // Two identical failures, then the fix; Rehearsal writes the procedure citing the failure records.
    await runSession(
      w,
      "s1",
      [
        {
          user: "Make the tests pass",
          steps: [bash("npm test", "b1"), bash("npm test", "b2"), bash("npm run setup", "b3"), bash("npm test", "b4"), "Fixed."],
        },
      ],
      {
        rehearse: (prompt) => {
          const failures = [...prompt.matchAll(/\[(\d+)\] error[^\n]*failure=/g)].map((match) => Number(match[1]));
          const fix = /\[(\d+)\] outcome[^\n]*npm run setup/.exec(prompt)?.[1];
          return failures.length < 2 || fix === undefined
            ? []
            : [
                call(
                  "write_note",
                  {
                    kind: "procedure",
                    text: "Runner config missing",
                    scope: "project",
                    relevance: "high",
                    sources: [...failures, Number(fix)],
                    when: { task: "tests pass" },
                    steps: ["Run `npm run setup`", "Run `npm test`"],
                  },
                  "w1",
                ),
              ];
        },
      },
    );
    const written = await note(w, (kind, text) => kind === "procedure" && text.startsWith("Runner config missing"));
    expect(written!.metadata.generated?.by).toBe("rehearsal");
    // Plan 220.1 Task 12.5: the same failure's deterministic candidate shares the key, and Rehearsal's richer note replaces it.
    expect(written!.metadata.key).toMatch(/^fix-[0-9a-f]{12}$/);
    expect((await note(w, (kind, text) => kind === "procedure" && text.startsWith("When `npm test` fails")))?.status).not.toBe("candidate");
    await verifyAndDeliver(w, (kind, text) => kind === "procedure" && text.startsWith("Runner config missing"));
  });

  // Plan 220.1 Task 12.5: a failed-then-passed run in the step trace is a procedure candidate, with no model call.
  const fixSession = (w: World, id: string) =>
    runSession(w, id, [
      { user: "Make the tests pass", steps: [bash("npm test", "b1"), bash("npm run setup", "b2"), bash("npm test", "b3"), "Fixed."] },
    ]);
  const isFix = (kind: string, text: string) => kind === "procedure" && text.startsWith("When `npm test` fails");

  it("verified_success_writes_one_procedure_candidate", async () => {
    const w = await world({ lessons: { nudge: false } });
    await fixSession(w, "s1");
    const written = await note(w, isFix);
    expect(written).toMatchObject({ status: "candidate" });
    expect(written!.metadata.generated?.by).toBe("host");
    expect(written!.metadata.key).toMatch(/^fix-[0-9a-f]{12}$/);
    expect(written!.metadata.procedure?.when).toEqual({ tool: "bash" });
    expect(written!.metadata.procedure?.steps).toEqual(["bash `npm run setup`", "Re-run `npm test`; it passes"]);
    expect(written!.metadata.tags).toEqual([`failure:${written!.metadata.key!.slice(4)}`]);
  });

  it("repeated_success_updates_not_duplicates", async () => {
    const w = await world({ lessons: { nudge: false } });
    await fixSession(w, "s1");
    const first = await note(w, isFix);
    await fixSession(w, "s2");
    const second = await note(w, isFix);
    expect(second!.id).toBe(first!.id);
    expect(second!.metadata.procedure).toMatchObject({ successes: 1 });
    // A retry with nothing between the failure and the pass teaches nothing: no procedure.
    expect(
      fixProcedureFromSteps(
        [
          { tool: "bash", argument: "npm test", outcome: "error", error: "boom", signature: "0123456789ab", entryId: "e1" },
          { tool: "bash", argument: "npm test", outcome: "ok", entryId: "e2" },
        ],
        TRANSCRIPT_SIGNAL_PATTERNS.outcomes,
      ),
    ).toBeUndefined();
  });

  // Plan 220.1 Task 12.6: the default maturity rule (5 successes, 3 sessions, failure share at most 0.2) proposes the
  // deterministic writer's procedure once it is verified by use; gate M-4.1's 0 proposals came from no procedure, not the rule.
  it("mature_procedure_from_verified_successes_is_proposed", async () => {
    const w = await world({ lessons: { nudge: false } });
    await fixSession(w, "s1");
    const id = (await note(w, isFix))!.id;
    // The cue is the bash tool: the pointer shows after the first bash call; a candidate is read, a verified one delivered.
    const reuse: Step[] = [
      bash("npm run setup", "b1"),
      (seen) => {
        const pointer = POINTER.exec(seen)?.[1];
        return pointer === undefined ? bash("npm test", "b2") : call("memory.read", { id: pointer }, "r1");
      },
      bash("npm test", "b3"),
      "Done.",
    ];
    for (const sid of ["s2", "s3", "s4", "s5", "s6"]) await runSession(w, sid, [{ user: "Make the tests pass", steps: reuse }]);
    const mature = await note(w, isFix);
    expect(mature).toMatchObject({ id, status: "verified" });
    expect(mature!.metadata.procedure!.successes ?? 0).toBeGreaterThanOrEqual(5);
    const run = await session(w, "p1", []);
    try {
      const result = (await run.agent.commands.run("memory:skills:propose", {})) as JsonObject;
      expect(JSON.stringify(result.proposals)).toContain(id);
    } finally {
      await run.close();
    }
  });

  it("procedure_from_user_statement_end_to_end", async () => {
    // Capture on: the statement becomes a candidate procedure, a person's yes verifies and pins it.
    const yes: HostUi = { request: async () => ({ status: "answered", value: true }) as HostUiResponse<never> };
    const w = await world({ delivery: { procedures: true, probation: true, priming: { rules: { capture: "confirm" } } } });
    await runSession(w, "s1", [{ user: "Before you release, run `npm test` then `npm run build`.", steps: ["Noted."] }], { ui: yes });
    const captured = await note(w, (kind, text) => kind === "procedure" && text.includes("npm run build"));
    expect(captured).toMatchObject({ status: "verified" });
    expect(captured!.metadata.pinned).toBe(true);
    // A later session: the standing-rules block (the prefix) delivers it, and no second copy rides in the tail.
    const later = await runSession(w, "s2", [{ user: "Release it", steps: ["ok"] }]);
    const request = later.requests[0]!;
    expect(JSON.stringify(request.context ?? [])).toContain(captured!.id);
    expect(JSON.stringify(request.messages.at(-1))).not.toContain(`[${captured!.id}] procedure`);

    // Capture with no yes (unavailable): it stays a candidate, never a rule.
    const none = await world({ delivery: { procedures: true, probation: true, priming: { rules: { capture: "confirm" } } } });
    await runSession(none, "s1", [{ user: "Before you release, run `npm test` then `npm run build`.", steps: ["Noted."] }]);
    expect(await note(none, (kind) => kind === "procedure")).toMatchObject({ status: "candidate" });

    // The agent's own insert from the same statement: no status is written, which reads as verified (Task 1 Q3).
    const inserted = await world();
    await runSession(inserted, "s1", [
      {
        user: "Before you release, run npm test then npm run build.",
        steps: [call("memory.insert", { kind: "procedure", text: "To release: run npm test, then npm run build." }, "i1"), "Saved."],
      },
    ]);
    expect(await note(inserted, (kind) => kind === "procedure")).toMatchObject({ status: "verified" });
  });

  it("delivered_followed_procedure_counts_as_use", async () => {
    // A verified procedure whose last step is not a default outcome command (`npm run e2e`): following it through is
    // its outcome, so the pass counts a success and a use. It is also a standing rule, so the rules block shows it and
    // the cue lane only tracks the use.
    const w = await world();
    await runSession(w, "s1", [
      {
        user: "Note the e2e routine",
        steps: [
          call("memory.insert", { kind: "fact", text: "The e2e suite needs a fresh build first." }, "i1"),
          (seen) =>
            call(
              "memory.insert",
              {
                kind: "procedure",
                text: "Running e2e",
                when: { task: "e2e" },
                steps: ["Run `npm run build`", "Run `npm run e2e`"],
                evidence: [/"id":"([a-f0-9]{12})","kind":"fact"/.exec(seen)?.[1] ?? "000000000000"],
              },
              "i2",
            ),
          "Saved.",
        ],
      },
    ]);
    const before = await note(w, (kind) => kind === "procedure");
    expect(before).toMatchObject({ status: "verified" });
    const run = await runSession(w, "s2", [
      { user: "Run the e2e suite", steps: [bash("npm run build", "b1"), bash("npm run e2e", "b2"), "e2e green."] },
    ]);
    // One copy only: in the rules block, not again in the procedure lane.
    const seen = seenText(run.requests[0]!);
    expect(seen.split(before!.id).length - 1).toBeGreaterThan(0);
    expect(JSON.stringify(run.requests[0]!.messages.at(-1))).not.toContain("Procedures for this context");
    const after = await note(w, (kind) => kind === "procedure");
    expect(after!.metadata.procedure).toMatchObject({ successes: 1 });
    expect(after!.metadata.useSessions ?? 0).toBeGreaterThan(before!.metadata.useSessions ?? 0);
  });

  it("failing_procedure_flagged_through_session_tier", async () => {
    const w = await world();
    await runSession(w, "s1", [
      {
        user: "Note the flaky suite routine",
        steps: [
          call("memory.insert", { kind: "fact", text: "The flaky suite is the integration suite." }, "i1"),
          (seen) =>
            call(
              "memory.insert",
              {
                kind: "procedure",
                text: "Flaky suite",
                when: { task: "flaky suite" },
                steps: ["Run `npm test`"],
                evidence: [/"id":"([a-f0-9]{12})","kind":"fact"/.exec(seen)?.[1] ?? "000000000000"],
              },
              "i2",
            ),
          "Saved.",
        ],
      },
    ]);
    for (const sid of ["s2", "s3", "s4"])
      await runSession(w, sid, [{ user: "Run the flaky suite", steps: [bash("npm test", "b1"), "It failed."] }], { broken: true });
    const flagged = await note(w, (kind) => kind === "procedure");
    expect(flagged!.metadata.procedure).toMatchObject({ failures: 3 });
    expect(flagged!.metadata.flags).toContain("procedure-failing");
    // Flagged: neither the rules block nor the cue lane shows it again.
    const later = await runSession(w, "s5", [{ user: "Run the flaky suite", steps: ["ok"] }]);
    expect(seenText(later.requests[0]!)).not.toContain(`[${flagged!.id}]`);
  });

  it("rehearsal_sees_this_sessions_agent_notes", async () => {
    // The project block is the frozen session prefix; Rehearsal is also shown what the agent saved this session.
    const w = await world();
    const run = await runSession(w, "s1", [
      {
        user: "Remember the port",
        steps: [call("memory.insert", { kind: "fact", text: "The dev server listens on port 4173." }, "i1"), "Saved."],
      },
    ]);
    const fact = await note(w, (kind) => kind === "fact");
    const prompt = run.rehearsalPrompts.join("\n");
    expect(prompt).toContain("## Saved by the agent this session");
    expect(prompt).toContain(`- [${fact!.id}] fact (project): The dev server listens on port 4173.`);
  });

  it("graduation_end_to_end_confirmed_draft_only", async () => {
    const w = await world({ skills: { minSuccesses: 2, minSessions: 2 } });
    await lessonSession(w);
    const id = await verifyAndDeliver(w, (kind, text) => kind === "procedure" && text.startsWith("Make the tests pass"));
    const skillsDir = join(w.root, "skills");
    await mkdir(skillsDir);
    const written: string[] = [];
    const hostSkills = definePackage({
      name: "@acme/host-skills",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        const accept: MemorySkillAcceptHandler = async (draft) => {
          await mkdir(join(skillsDir, draft.name));
          const path = join(skillsDir, draft.name, "SKILL.md");
          await writeFile(path, draft.content, { flag: "wx" });
          written.push(path);
          return { written: true, path };
        };
        prism.services.provide(MEMORY_SKILL_ACCEPT_SERVICE, accept);
      },
    })();
    const propose = async (answer: HostUiResponse<never> | undefined) => {
      const ui: HostUi = { request: async () => (answer ?? { status: "unavailable" }) as HostUiResponse<never> };
      const run = await session(w, `p-${written.length}-${answer?.status ?? "none"}`, [], {
        ui,
        extra: [hostSkills],
        skillsDir,
      });
      try {
        return (await run.agent.commands.run("memory:skills:propose", {})) as JsonObject;
      } finally {
        await run.close();
      }
    };
    // Unavailable and a refusal write nothing (fail closed).
    for (const answer of [{ status: "unavailable" }, { status: "answered", value: false }] as HostUiResponse<never>[]) {
      const result = await propose(answer);
      expect(JSON.stringify(result.proposals)).not.toContain('"graduated"');
      expect(readdirSync(skillsDir)).toEqual([]);
    }
    // Confirmed: the host writes the draft, which parses as a skill; the procedure leaves cue delivery.
    const result = await propose({ status: "answered", value: true } as HostUiResponse<never>);
    expect(JSON.stringify(result.proposals)).toContain('"graduated"');
    expect(written).toHaveLength(1);
    const skill = parseSkillFile(readFileSync(written[0]!, "utf8"), written[0]!);
    expect(skill.instructions).toContain("npm run setup");
    expect(
      (await note(w, (kind, text) => kind === "procedure" && text.startsWith("Make the tests pass")))!.metadata.procedure?.skill,
    ).toMatchObject({
      state: "graduated",
    });
    const after = await runSession(w, "s9", [{ user: "Make the tests pass", steps: ["ok"] }]);
    // The skill replaces it: neither the cue lane nor the standing-rules block shows the procedure again.
    expect(seenText(after.requests[0]!)).not.toContain(`[${id}]`);
    expect(existsSync(join(w.root, ".prism", "skills"))).toBe(false);
  });
});
