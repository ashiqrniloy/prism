/**
 * Plan 220.1 Task 2: acquisition. A failed tool call reaches Rehearsal as a deterministic STM `error` record with its
 * failure signature, and two identical failures (in one session, or one in an earlier session and one now) let
 * Rehearsal write a candidate trigger and procedure that cite them. The end-to-end cases run the session tier on the
 * scripted model: STM → Rehearsal → LTM store.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionEntry,
  type ToolCallContent,
  toolCallContent,
} from "@arnilo/prism";
import { createHashEmbedder } from "@arnilo/prism-memory-system/core";
import memorySystem, { createLongTermMemory, createMemory, MEMORY_LTM_SERVICE, type MemoryLtmPort } from "../../index.js";
import { createLtmRehearsalPort, type RehearsalWriteInput } from "../../ltm/rehearsal-write.js";
import { errorSignature } from "../../ltm/triggers-match.js";
import type { MemoryObservation } from "../types.js";
import { entryText, failureRepeats } from "../workers/rehearsal.js";
import { failureObservations, fallbackObservations } from "../workers/stm.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>, id = name) => toolCallContent(id, name, args as never);
const FAILURE = (where: string) => `E_RUNNER_CONFIG: runner config missing at /work/${where}\n    at runner.load (runner.js:12)`;

function toolRound(n: number, tool: string, error?: string): SessionEntry[] {
  return [
    {
      id: `tc${n}`,
      kind: "message",
      timestamp: `2026-12-07T10:00:0${n}.000Z`,
      message: { role: "assistant", content: [{ type: "tool_call", id: `c${n}`, name: tool, arguments: {} }] },
    },
    {
      id: `tr${n}`,
      kind: "message",
      timestamp: `2026-12-07T10:00:0${n}.500Z`,
      message: {
        role: "tool",
        content: [
          {
            type: "tool_result",
            toolCallId: `c${n}`,
            name: tool,
            ...(error === undefined ? { result: "ok" } : { error: { message: error, code: "E_RUNNER_CONFIG" } }),
          },
        ],
      },
    },
  ] as unknown as SessionEntry[];
}

function promptOf(request: ProviderRequest): string {
  return request.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

describe("failure records (plan 220.1 Task 2)", () => {
  it("repeated_failure_reaches_rehearsal_as_error_records", () => {
    const entries = [
      ...toolRound(1, "run_tests", FAILURE("a1")),
      ...toolRound(2, "run_tests", FAILURE("b2")),
      ...toolRound(3, "setup"),
      ...toolRound(4, "run_tests"),
      // A failure with nothing to sign: skipped and counted, never guessed.
      ...toolRound(5, "run_tests", "   "),
    ];
    const { records, skipped } = failureObservations(entries, ["sk-live-secret"]);
    expect(skipped).toBe(1);
    expect(records).toHaveLength(2);
    const signature = errorSignature(FAILURE("a1"));
    for (const [index, record] of records.entries()) {
      expect(record).toMatchObject({
        kind: "error",
        attribution: "tool",
        sourceEntryIds: [`tr${index + 1}`],
        failure: { tool: "run_tests", code: "E_RUNNER_CONFIG", signature },
      });
      // The description keeps the tool, the code and the first line only; the signature is the trigger matcher's.
      expect(record.description).toBe(
        `run_tests failed (E_RUNNER_CONFIG): E_RUNNER_CONFIG: runner config missing at /work/${index ? "b2" : "a1"}`,
      );
    }
    expect(records[0]!.id).not.toBe(records[1]!.id);
    // A batch STM cannot read still records its failures.
    expect(fallbackObservations(entries, [], "output_cap").filter((record) => record.failure !== undefined)).toHaveLength(2);
    // Rehearsal counts both by signature, and the episode excerpt can quote the failure.
    expect(failureRepeats(records).repeats).toBe(2);
    expect(entryText(entries[1]!)).toContain("E_RUNNER_CONFIG: runner config missing at /work/a1");
  });

  it("failure_secret_is_masked_and_message_not_signed_from_output", () => {
    // Split so the repository secret scan does not read the fixture as a key.
    const fakeKey = "sk" + "-abcdefghijklmnopqrstuv";
    const entries = toolRound(1, "deploy", `auth failed with ${fakeKey} in header`);
    const { records } = failureObservations(entries, []);
    expect(records[0]!.description).not.toContain(fakeKey);
    expect(records[0]!.description).toContain("[credential]");
    // A result body (no `error`) is never a failure, whatever it says.
    const output = toolRound(2, "bash");
    (output[1]!.message!.content[0] as { result: unknown }).result = "Error: E_RUNNER_CONFIG failed";
    expect(failureObservations(output, []).records).toEqual([]);
  });

  it("cross_session_prior_counts_toward_the_threshold", () => {
    const [one] = failureObservations(toolRound(1, "run_tests", FAILURE("a1")), []).records as [MemoryObservation];
    const signature = one.failure!.signature;
    expect(failureRepeats([one]).repeats).toBe(1);
    const evidence = new Map([[signature, { records: [one.id], count: 1, inEpisode: true, prior: ["aaaaaaaaaaaa"] }]]);
    expect(failureRepeats([one], evidence)).toEqual({ repeats: 2, counts: { [signature]: 2 }, evidence: [one.id, "aaaaaaaaaaaa"] });
  });
});

describe("the write gate and the prior lookup (plan 220.1 Task 2)", () => {
  it("trigger_cue_must_guard_a_counted_failure", async () => {
    const written: unknown[] = [];
    const port = createLtmRehearsalPort({
      remember: async (input) => {
        written.push(input);
        return { id: "bbbbbbbbbbbb" } as never;
      },
      activeScopes: ["project"],
      prefixBlocks: () => [],
    });
    const signature = errorSignature(FAILURE("a1"))!;
    const input = {
      kind: "trigger",
      scope: "project",
      sourceIds: ["aaaaaaaaaaaa"],
      text: "run_tests failed: E_RUNNER_CONFIG runner config missing",
      cue: { on: "tool.result", match: { tool: "run_tests", signature } },
      response: "remind",
    } as RehearsalWriteInput;
    const context = { session: "s", sourceTexts: ["run_tests failed (Error): E_RUNNER_CONFIG: runner config missing at /work/a1"] };
    // Two failures of another signature do not ground a cue on this one.
    expect(await port.write(input, { ...context, failureRepeats: 2, failureCounts: { "0123456789ab": 2 } })).toMatchObject({
      ok: false,
      reason: "ungrounded",
    });
    expect(await port.write(input, { ...context, failureRepeats: 1, failureCounts: { [signature]: 1 } })).toMatchObject({
      ok: false,
      reason: "ungrounded",
    });
    expect(await port.write(input, { ...context, failureRepeats: 2, failureCounts: { [signature]: 2 } })).toEqual({
      ok: true,
      id: "bbbbbbbbbbbb",
    });
    // Failure tags are an episode's, set by the worker.
    expect(
      await port.write({ ...input, failures: [signature] }, { ...context, failureRepeats: 2, failureCounts: { [signature]: 2 } }),
    ).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(written).toHaveLength(1);
  });

  it("prior_failures_count_host_and_rehearsal_notes_of_other_sessions_only", async () => {
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "s", embedder: createHashEmbedder({ dimensions: 8 }) });
    const fabric = createLongTermMemory({ memory, consolidate: false });
    const signature = errorSignature(FAILURE("a1"))!;
    const tags = [`failure:${signature}`];
    const exchange = (session: string, user: string) =>
      fabric.remember(
        { kind: "exchange", content: `user: ${user}\n\nassistant: done`, scope: "project", session, tags },
        { sessionId: session, generatedBy: "host" },
      );
    const earlier = await exchange("s0", "run the tests");
    await exchange("s0", "run the tests again");
    await exchange("s1", "run the tests now");
    // An agent insert carrying the tag is not evidence.
    await fabric.remember(
      { kind: "fact", content: "the runner config is missing", scope: "project", session: "s9", tags },
      { sessionId: "s9", generatedBy: "agent" },
    );
    const port = createLtmRehearsalPort({
      remember: fabric.remember,
      activeScopes: ["project"],
      prefixBlocks: () => [],
      scopes: [{ level: "project", memory }],
    });
    const prior = await port.priorFailures!([signature, "0123456789ab"], { session: "s1" });
    expect([...prior]).toEqual([[signature, [earlier.id]]]);
  });
});

/**
 * An agent with the memory system on a markdown long-term store, a `run_tests` tool that fails with E_RUNNER_CONFIG
 * until `setup` ran, and scripted main, STM and Rehearsal models.
 */
async function acquisitionAgent(
  main: readonly (ToolCallContent | string)[],
  rehearse: (prompt: string, tools: readonly string[]) => readonly ToolCallContent[],
  reuse?: { readonly store: ReturnType<typeof createMemorySessionStore>; readonly root: string },
  sessionId = "s1",
) {
  const root = reuse?.root ?? (await mkdtemp(join(tmpdir(), "prism-acquisition-")));
  if (!reuse) dirs.push(root);
  const store = reuse?.store ?? createMemorySessionStore();
  const events: { name?: string; data?: unknown }[] = [];
  const rehearsalPrompts: string[] = [];
  /** What Rehearsal's tools answered, in order. */
  const writeResults: unknown[] = [];
  let ltm: MemoryLtmPort | undefined;
  let setupDone = false;
  let runs = 0;
  const queue = [...main];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      if (tools.includes("record_event")) {
        // STM: one passed outcome for the assistant's closing line; failures are recorded by code.
        if (!request.messages.some((message) => message.role === "tool")) {
          const fixed = /\] \[([^\]]+)\] assistant: [^\n]*"Fixed: /.exec(promptOf(request));
          if (fixed)
            yield providerToolCall(
              call("record_event", {
                kind: "outcome",
                status: "passed",
                description: "Ran setup, then run_tests passed",
                sourceEntryIds: [fixed[1]],
              }),
            );
        }
        return yield providerDone();
      }
      if (tools.includes("judge")) {
        if (request.messages.some((message) => message.role === "tool")) {
          for (const message of request.messages.filter((item) => item.role === "tool"))
            writeResults.push((message.content[0] as { name?: string; result?: unknown }).result);
          return yield providerDone();
        }
        const prompt = promptOf(request);
        rehearsalPrompts.push(prompt);
        for (const item of rehearse(prompt, tools)) yield providerToolCall(item);
        return yield providerDone();
      }
      const next = queue.shift() ?? "Done.";
      if (typeof next === "string") yield providerTextDelta(next);
      else yield providerToolCall(next);
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@test/acquisition-host",
    version: "0.0.0",
    requires: { api: 2 },
    capabilities: ["session-state"],
    setup(prism) {
      prism.providers.register(provider);
      prism.tools.register({
        name: "run_tests",
        description: "Run the tests.",
        parameters: { type: "object", properties: {} },
        execute: (_args, context) => {
          runs += 1;
          if (!setupDone) throw new Error(FAILURE(`run${runs}`));
          return { toolCallId: context.toolCallId, name: "run_tests", value: "all tests passed" };
        },
      });
      prism.tools.register({
        name: "setup",
        description: "Write the runner config.",
        parameters: { type: "object", properties: {} },
        execute: (_args, context) => {
          setupDone = true;
          return { toolCallId: context.toolCallId, name: "setup", value: "config written" };
        },
      });
      prism.hooks.on("session.opened", () => {
        ltm = prism.services.consume<MemoryLtmPort>(MEMORY_LTM_SERVICE);
      });
    },
  })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
    slots: { store },
    packages: [
      host,
      memorySystem({
        stm: { model: "mock/stm", triggerTokens: 1_000_000, verbatimUserChars: 0 },
        // Episodes are off by default; the cross-session evidence rides on the episode note (a test config, no default change).
        rehearsal: { model: "mock/rehearsal", episodes: true },
        ltm: { tools: { root }, scopes: { project: { root } } },
      }),
    ],
    hooks: (hooks: { on: (name: "package.event", handler: (payload: unknown) => void) => void }) =>
      hooks.on("package.event", (payload) => events.push(payload as { name?: string; data?: unknown })),
  });
  const session = await agent.session({ id: sessionId, create: true });
  await agent.commands.run("memory:session", {}, { session });
  return { agent, session, events, rehearsalPrompts, writeResults, root, store, ltm: () => ltm };
}

/** What a Rehearsal model that learns from failures writes: a trigger, a procedure and the episode, from the prompt. */
function learner(prompt: string, tools: readonly string[], { omitWhen = false } = {}): ToolCallContent[] {
  const failures = [...prompt.matchAll(/\[(\d+)\] error[^\n]*failure=([a-f0-9]{12})/g)];
  const outcome = /\[(\d+)\] outcome[^\n]*Ran setup/.exec(prompt)?.[1];
  const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
  const sources = failures.map((match) => Number(match[1]));
  const calls: ToolCallContent[] = [];
  if (failures.length) {
    calls.push(
      call(
        "write_note",
        {
          kind: "trigger",
          text: "run_tests failed: E_RUNNER_CONFIG runner config missing",
          scope: "project",
          relevance: "high",
          sources,
          cue: { on: "tool.result", match: { tool: "run_tests", signature: failures[0]![2] } },
          response: "remind",
        },
        "w1",
      ),
    );
    if (outcome)
      calls.push(
        call(
          "write_note",
          {
            kind: "procedure",
            text: "run_tests failed E_RUNNER_CONFIG: ran setup, then run_tests passed",
            scope: "project",
            relevance: "high",
            sources: [...sources, Number(outcome)],
            ...(omitWhen ? {} : { when: { tool: "run_tests" } }),
            steps: ["Ran setup", "run_tests passed"],
          },
          "w2",
        ),
      );
  }
  if (tools.includes("write_episode") && all.length)
    calls.push(
      call(
        "write_episode",
        {
          title: "Make the tests pass",
          narrative: "run_tests failed with E_RUNNER_CONFIG; ran setup, then run_tests passed.",
          outcome: "done",
          sources: all,
        },
        "w3",
      ),
    );
  calls.push(call("judge", { retain: all }, "j"));
  return calls;
}

async function triggerNotes(root: string, store: ReturnType<typeof createMemorySessionStore>) {
  const reopened = await acquisitionAgent([], () => [], { store, root }, "reader");
  try {
    const notes = (await reopened.ltm()!.scanMetadata("project", { limit: 100 })).notes;
    return { triggers: notes.filter((note) => note.kind === "trigger"), notes };
  } finally {
    await reopened.agent.dispose();
  }
}

describe("acquisition end to end (plan 220.1 Task 2)", () => {
  it("two_identical_failures_write_candidate_trigger_end_to_end", async () => {
    const run = await acquisitionAgent(
      [
        call("run_tests", {}, "m1"),
        call("run_tests", {}, "m2"),
        call("setup", {}, "m3"),
        call("run_tests", {}, "m4"),
        "Fixed: setup wrote the config.",
      ],
      learner,
    );
    await run.session.run("Make the tests pass");
    await run.agent.dispose();
    const prompt = run.rehearsalPrompts.join("\n");
    expect(prompt).toMatch(/failure=[a-f0-9]{12} · failed 2×/);
    const { triggers, notes } = await triggerNotes(run.root, run.store);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ status: "candidate" });
    expect(notes.filter((note) => note.kind === "procedure")).toHaveLength(1);
    // The episode (hidden from metadata scans) carries the failure's signature as a tag.
    const signature = /failure=([a-f0-9]{12})/.exec(prompt)![1]!;
    expect(await storedFiles(run.root, "Make the tests pass")).toEqual([expect.stringContaining(`failure:${signature}`)]);
  });

  it("procedure_without_when_is_cued_on_the_failed_tool", async () => {
    // Plan 220.1 Task 9.1: live Claude Haiku 5.5 wrote the fix procedure with steps and no `when`, so the cue lane could
    // never deliver it. A procedure that cites failures of one tool is cued on that tool.
    const run = await acquisitionAgent(
      [
        call("run_tests", {}, "m1"),
        call("run_tests", {}, "m2"),
        call("setup", {}, "m3"),
        call("run_tests", {}, "m4"),
        "Fixed: setup wrote the config.",
      ],
      (prompt, tools) => learner(prompt, tools, { omitWhen: true }),
    );
    await run.session.run("Make the tests pass");
    await run.agent.dispose();
    const { notes } = await triggerNotes(run.root, run.store);
    const procedures = notes.filter((note) => note.kind === "procedure");
    expect(procedures).toHaveLength(1);
    // The stored note (the metadata scan carries no structure): the procedure is cued on the failed tool.
    const files: string[] = [];
    for (const item of await readdir(run.root, { recursive: true, withFileTypes: true }))
      if (item.isFile() && item.name.endsWith(".md")) {
        const text = await readFile(join(item.parentPath, item.name), "utf8");
        if (text.includes(procedures[0]!.id)) files.push(text);
      }
    expect(files.filter((text) => text.includes('"procedure":{"when":{"tool":"run_tests"}'))).toHaveLength(1);
  });

  it("one_failure_writes_no_trigger", async () => {
    const run = await acquisitionAgent(
      [call("run_tests", {}, "m1"), call("setup", {}, "m2"), call("run_tests", {}, "m3"), "Fixed: setup wrote the config."],
      learner,
    );
    await run.session.run("Make the tests pass");
    await run.agent.dispose();
    expect(run.rehearsalPrompts.join("\n")).toMatch(/failure=[a-f0-9]{12} · failed 1×/);
    const { triggers } = await triggerNotes(run.root, run.store);
    expect(triggers).toHaveLength(0);
  });

  it("two_identical_failures_in_two_sessions_write_candidate_trigger", async () => {
    // The owner's call (2026-12-07): one failure recorded in an earlier session's note and one now are two.
    const first = await acquisitionAgent(
      [call("run_tests", {}, "m1"), call("setup", {}, "m2"), call("run_tests", {}, "m3"), "Fixed: setup wrote the config."],
      learner,
    );
    await first.session.run("Make the tests pass");
    await first.agent.dispose();
    expect((await triggerNotes(first.root, first.store)).triggers).toHaveLength(0);
    const second = await acquisitionAgent(
      [call("run_tests", {}, "m1"), call("setup", {}, "m2"), call("run_tests", {}, "m3"), "Fixed: setup wrote the config."],
      learner,
      { store: first.store, root: first.root },
      "s2",
    );
    await second.session.run("Make the tests pass again");
    await second.agent.dispose();
    expect(second.rehearsalPrompts.join("\n")).toMatch(/failed 2× \(1 in earlier sessions\)/);
    const { triggers } = await triggerNotes(first.root, first.store);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ status: "candidate" });
  });

  it("episode_note_records_failure_and_fix", async () => {
    const run = await acquisitionAgent(
      [call("run_tests", {}, "m1"), call("setup", {}, "m2"), call("run_tests", {}, "m3"), "Fixed: setup wrote the config."],
      (prompt, tools) => {
        const failure = /\[(\d+)\] error[^\n]*failure=/.exec(prompt)?.[1];
        const all = [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
        return [
          ...(tools.includes("write_episode") && failure
            ? [
                call(
                  "write_episode",
                  {
                    title: "Make the tests pass",
                    narrative: "run_tests failed with E_RUNNER_CONFIG; ran setup, then run_tests passed.",
                    outcome: "done",
                    sources: all,
                    // The excerpt is cut from the failed call's error: entryText reads it.
                    excerpts: [{ n: Number(failure), text: "E_RUNNER_CONFIG: runner config missing" }],
                  },
                  "w",
                ),
              ]
            : []),
          call("judge", { retain: all }, "j"),
        ];
      },
    );
    await run.session.run("Make the tests pass");
    await run.agent.dispose();
    const episodes = await storedFiles(run.root, "Make the tests pass");
    expect(episodes).toHaveLength(1);
    // The failure and the fix: the excerpt quotes the failed call's error, the narrative the fix, the tag the signature.
    expect(episodes[0]).toContain("E_RUNNER_CONFIG: runner config missing");
    expect(episodes[0]).toContain("ran setup, then run_tests passed");
    expect(episodes[0]).toMatch(/failure:[a-f0-9]{12}/);
  });
});

/** The stored episode files under `root` whose text holds `needle`. */
async function storedFiles(root: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  for (const item of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith(".md")) continue;
    const text = await readFile(join(item.parentPath, item.name), "utf8");
    if (text.includes(needle) && /^type: "Episode"$/m.test(text)) found.push(text);
  }
  return found;
}
