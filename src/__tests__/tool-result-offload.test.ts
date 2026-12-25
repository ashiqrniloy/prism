/**
 * A tool result the run's cap cuts is kept whole by the session store, and `read_tool_result` pages through it.
 * The model sees only the ref, so ownership and session checks are tested through the reader and in the store.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import {
  type AgentConfig,
  type AgentEvent,
  copySessions,
  createAgent,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createSessionEntry,
  definePackage,
  type JsonObject,
  type LoopStrategy,
  type Message,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type SessionStore,
  type ToolDefinition,
  type ToolResult,
  toolCallContent,
  UNTRUSTED_EXTERNAL_TRUST,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { deriveToolEffectKey, toolEffectArgumentsHash } from "../tool-effects.js";
import { createReadToolResultTool } from "../tool-result-read.js";

const CAP = 8_192;
const model = { provider: "mock", model: "demo" } as const;
const REF = /prism-result:[0-9a-f]{32}/;
const BIG = Array.from({ length: 6_000 }, (_, index) => `line ${index} é`).join("\n");
const alice = { tenantId: "t1", userId: "alice" };

interface Step {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

function refIn(messages: readonly Message[] | undefined): string {
  return REF.exec(JSON.stringify(messages))?.[0] ?? "no ref";
}

/** The text of the last tool result the provider was sent. */
function lastPage(request: ProviderRequest): string {
  const block = request.messages?.at(-1)?.content.find((part) => part.type === "tool_result");
  return block?.type === "tool_result" && typeof block.result === "string" ? block.result : JSON.stringify(block);
}

/** `script` answers each provider turn with a tool call, or ends the run when it answers `undefined`. */
async function harness(input: {
  readonly store: SessionStore;
  readonly script: (request: ProviderRequest, turn: number) => Step | undefined;
  readonly execute?: ToolDefinition["execute"];
  readonly tool?: Partial<ToolDefinition>;
  readonly config?: Partial<AgentConfig>;
  readonly loop?: LoopStrategy;
}) {
  const requests: ProviderRequest[] = [];
  const big: ToolDefinition = {
    name: "big",
    effects: ["read"],
    execute:
      input.execute ?? ((_args, context) => ({ toolCallId: context.toolCallId, name: "big", content: [{ type: "text", text: BIG }] })),
    ...input.tool,
  };
  const agent = await createAgent({
    id: "offload",
    model,
    limits: { maxToolResultBytes: CAP },
    packages: [
      providerPackage("p", [
        {
          id: "mock",
          async *generate(request) {
            requests.push(request);
            const step = input.script(request, requests.length);
            if (step)
              yield { type: "tool_call" as const, call: toolCallContent(`c${requests.length}`, step.tool, step.args as JsonObject) };
            else yield providerTextDelta("done");
            yield providerDone();
          },
        },
      ]),
    ],
    slots: { store: input.store, ...(input.loop ? { loop: input.loop } : {}) },
    tools: { add: [big] },
    ...input.config,
  });
  return { agent, requests };
}

const callBigOnce = (_request: ProviderRequest, turn: number): Step | undefined => (turn === 1 ? { tool: "big", args: {} } : undefined);
const advertised = (request: ProviderRequest | undefined): readonly string[] => (request?.tools ?? []).map((tool) => tool.name);
const toolRows = (messages: readonly Message[]): readonly Message[] => messages.filter((message) => message.role === "tool");

/** Runs one call of `big` in session `id` and answers the ref the branch names. */
async function offloadedSession(store: SessionStore, id: string, config: Partial<AgentConfig> = {}): Promise<string> {
  const { agent } = await harness({ store, script: callBigOnce, config });
  const session = await agent.session({ id, create: true });
  assert.equal((await session.run("go")).status, "completed");
  const ref = refIn(await session.messages());
  await agent.dispose();
  assert.match(ref, REF);
  return ref;
}

/** Calls `read_tool_result` once in session `id` and answers what the model was told. */
async function readOnce(store: SessionStore, id: string, args: JsonObject, config: Partial<AgentConfig> = {}): Promise<string> {
  const { agent, requests } = await harness({
    store,
    script: (_request, turn) => (turn === 1 ? { tool: "read_tool_result", args } : undefined),
    config,
  });
  const session = await agent.session({ id, create: true });
  assert.equal((await session.run("read")).status, "completed");
  await agent.dispose();
  const second = requests[1];
  assert.ok(second);
  return lastPage(second);
}

const stores: readonly { readonly name: string; readonly open: () => { readonly store: SessionStore; readonly close: () => void } }[] = [
  { name: "memory", open: () => ({ store: createMemorySessionStore(), close: () => {} }) },
  {
    name: "sqlite",
    open: () => {
      const store = createSqlitePersistence({ filename: ":memory:" });
      return { store, close: () => store.close() };
    },
  },
];

for (const { name, open } of stores) {
  describe(`tool result offload on the ${name} store`, () => {
    it("oversized_result_is_offloaded_and_readable_in_pages", async () => {
      const { store, close } = open();
      let text = "";
      const { agent, requests } = await harness({
        store,
        script(request, turn) {
          if (turn === 1) return { tool: "big", args: {} };
          if (turn === 2) return { tool: "read_tool_result", args: { ref: refIn(request.messages) } };
          const shown = lastPage(request);
          text += shown.slice(shown.indexOf("\n") + 1);
          const next = /next offset (\d+)\]/.exec(shown)?.[1];
          return next === undefined
            ? undefined
            : { tool: "read_tool_result", args: { ref: refIn(request.messages), offset: Number(next) } };
        },
      });
      const session = await agent.session({ id: "s", create: true });
      const events: AgentEvent[] = [];
      for await (const event of session.stream("go")) events.push(event);
      assert.equal(events.at(-1)?.type, "run.completed");
      assert.equal(text, BIG, "the pages join to the whole result");
      assert.deepEqual(advertised(requests[0]), ["big"]);
      assert.deepEqual(advertised(requests[1]), ["big", "read_tool_result"]);
      const row = toolRows(await session.messages())[0];
      assert.match(JSON.stringify(row?.content), /bytes shown; read the rest with read_tool_result, ref prism-result:[0-9a-f]{32}\]/);
      assert.match(String(row?.metadata?.resultRef), REF);
      const completed = events.find((event) => event.type === "tool.completed");
      for (const part of [completed, row]) assert.ok(!JSON.stringify(part).includes("line 3000 "), "only the cut result leaves dispatch");
      await agent.dispose();
      close();
    });

    it("read_tool_result_refuses_other_session", async () => {
      const { store, close } = open();
      const ref = await offloadedSession(store, "one");
      assert.match(await readOnce(store, "one", { ref }), /^\[tool result bytes 0 to \d+ of \d+; next offset/);
      for (const other of [ref, `prism-result:${"0".repeat(32)}`, "../one", "one"]) {
        assert.match(await readOnce(store, "two", { ref: other }), /tool_result_not_found/);
      }
      close();
    });

    it("read_tool_result_refuses_other_owner", async () => {
      const { store, close } = open();
      const ref = await offloadedSession(store, "owned", { ownership: alice });
      assert.match(await readOnce(store, "owned", { ref }, { ownership: alice }), /^\[tool result bytes 0 to /);
      for (const ownership of [
        { tenantId: "t2", userId: "alice" },
        { tenantId: "t1", userId: "bob" },
      ]) {
        assert.equal(await store.readToolResult?.({ ref, sessionId: "owned", ownership }), undefined);
        assert.match(
          await readOnce(store, `of-${ownership.tenantId}-${ownership.userId}`, { ref }, { ownership }),
          /tool_result_not_found/,
        );
        const { agent } = await harness({ store, script: callBigOnce, config: { ownership } });
        await assert.rejects(agent.session({ id: "owned" }));
        await agent.dispose();
      }
      close();
    });

    it("a_run_of_a_narrower_owner_keeps_and_reads_its_results", async () => {
      const { store, close } = open();
      const { agent, requests } = await harness({
        store,
        script(request, turn) {
          if (turn === 1) return { tool: "big", args: {} };
          return turn === 2 ? { tool: "read_tool_result", args: { ref: refIn(request.messages) } } : undefined;
        },
        config: { ownership: { tenantId: "t1" } },
      });
      const session = await agent.session({ id: "s", create: true });
      await session.run("go", { ownership: alice });
      assert.match(lastPage(requests[2] ?? assert.fail("no third turn")), /^\[tool result bytes 0 to /);
      await agent.dispose();
      close();
    });

    it("fork_reads_its_own_copy_after_source_delete", async () => {
      const { store, close } = open();
      const ref = await offloadedSession(store, "source", { ownership: alice });
      const { agent } = await harness({ store, script: callBigOnce, config: { ownership: alice } });
      const source = await agent.session({ id: "source" });
      const forked = await source.fork();
      await agent.dispose();
      assert.equal(await store.deleteSession?.("source", alice), true);
      assert.equal(await store.readToolResult?.({ ref, sessionId: "source", ownership: alice }), undefined);
      assert.equal(await store.readToolResult?.({ ref, sessionId: forked.id, ownership: { ...alice, userId: "bob" } }), undefined);
      assert.match(await readOnce(store, forked.id, { ref }, { ownership: alice }), /^\[tool result bytes 0 to /);
      close();
    });

    it("copy_sessions_brings_the_stored_results", async () => {
      const { store, close } = open();
      const from = createMemorySessionStore();
      const ref = await offloadedSession(from, "s", { ownership: alice });
      const report = await copySessions({ from, to: store, ownership: alice, onExisting: "fail" });
      assert.deepEqual(report, { copied: 1, skipped: 0, failed: [] });
      assert.match(await readOnce(store, "s", { ref }, { ownership: alice }), /^\[tool result bytes 0 to /);
      close();
    });
  });
}

describe("tool result offload", () => {
  it("offload_failure_falls_back_to_truncation", async () => {
    const cases: {
      code: string;
      config?: Partial<AgentConfig>;
      execute?: ToolDefinition["execute"];
      put?: SessionStore["putToolResult"];
    }[] = [
      { code: "store_failed", put: () => Promise.reject(new Error("SECRET-DETAIL")) },
      { code: "result_too_large", config: { ceilings: { storedToolResultBytes: 10_000 } } },
    ];
    for (const { code, config, put } of cases) {
      const store = createMemorySessionStore();
      const { agent, requests } = await harness({ store: put ? { ...store, putToolResult: put } : store, script: callBigOnce, config });
      const session = await agent.session({ id: "s", create: true });
      const events: AgentEvent[] = [];
      for await (const event of session.stream("go")) events.push(event);
      assert.equal(events.at(-1)?.type, "run.completed");
      const failures = events.filter((event) => event.type === "package.event" && event.name === "tool.result_offload_failed");
      assert.equal(failures.length, 1);
      const failure = failures[0];
      assert.ok(failure?.type === "package.event");
      assert.equal(failure.package, "kernel");
      assert.deepEqual(failure.data, { toolCallId: "c1", name: "big", code });
      const messages = await session.messages();
      assert.match(JSON.stringify(messages), /\[tool result truncated: \d+ of \d+ bytes shown\]/);
      assert.doesNotMatch(JSON.stringify([messages, events]), /prism-result|SECRET-DETAIL/);
      assert.deepEqual(advertised(requests[1]), ["big"], "nothing to read, so no reader");
      await agent.dispose();
    }
  });

  it("a_handler_that_drops_the_metadata_keeps_the_ref", async () => {
    const plain = ({ toolCallId, name, content }: ToolResult) => ({ toolCallId, name, content });
    const handlers: readonly NonNullable<AgentConfig["hooks"]>[] = [
      (hooks) => hooks.on("tool.result", plain),
      (hooks) => hooks.on("tool.result", (result) => ({ ...plain(result), value: "z".repeat(CAP) })),
      (hooks) => hooks.on("tool.execute", async (call, next) => plain(await next(call))),
      (hooks) => hooks.on("message.append", ({ role, content }) => ({ role, content })),
    ];
    for (const hooks of handlers) {
      const store = createMemorySessionStore();
      const { agent, requests } = await harness({ store, script: callBigOnce, config: { hooks } });
      const session = await agent.session({ id: "s", create: true });
      await session.run("go");
      const row = toolRows(await session.messages())[0];
      const ref = refIn(row && [row]);
      assert.equal(row?.metadata?.resultRef, ref);
      const forked = await session.fork();
      assert.ok(await store.readToolResult?.({ ref, sessionId: forked.id }), "a fork copies what its messages name");
      await forked.run("more");
      assert.ok(advertised(requests.at(-1)).includes("read_tool_result"));
      await agent.dispose();
    }
  });

  it("a_handler_that_withholds_the_result_drops_its_ref", async () => {
    const store = createMemorySessionStore();
    const { agent } = await harness({
      store,
      script: callBigOnce,
      config: { hooks: (hooks) => hooks.on("tool.result", ({ toolCallId, name }) => ({ toolCallId, name, value: "withheld" })) },
    });
    const session = await agent.session({ id: "s", create: true });
    await session.run("go");
    assert.doesNotMatch(JSON.stringify(await session.messages()), REF);
    await agent.dispose();
  });

  it("a_tool_cannot_name_a_stored_result", async () => {
    const metadata = { resultRef: `prism-result:${"a".repeat(32)}`, kept: 1 };
    for (const size of [10, CAP * 2]) {
      const { agent, requests } = await harness({
        store: { ...createMemorySessionStore(), putToolResult: () => Promise.reject(new Error("full")) },
        script: callBigOnce,
        execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "big", value: "x".repeat(size), metadata }),
      });
      const session = await agent.session({ id: "s", create: true });
      await session.run("go");
      const row = toolRows(await session.messages())[0];
      assert.doesNotMatch(JSON.stringify(row), REF);
      assert.equal(row?.metadata?.kept, 1);
      assert.deepEqual(advertised(requests[1]), ["big"]);
      await agent.dispose();
    }
  });

  const recordingHooks: Readonly<Record<string, AgentConfig["hooks"]>> = {
    "no handler": undefined,
    "tool.execute": (hooks) => hooks.on("tool.execute", (call, next) => next(call)),
    "tool.result": (hooks) => hooks.on("tool.result", () => undefined),
    "message.append": (hooks) => hooks.on("message.append", () => undefined),
  };
  for (const [label, hooks] of Object.entries(recordingHooks)) {
    it(`abort_ends_a_run_stuck_in_a_put (${label})`, async () => {
      let stored: () => void = () => {};
      const waiting = new Promise<void>((resolve) => {
        stored = resolve;
      });
      const store: SessionStore = {
        ...createMemorySessionStore(),
        putToolResult: () => {
          stored();
          return new Promise(() => {});
        },
      };
      const { agent } = await harness({ store, script: callBigOnce, ...(hooks ? { config: { hooks } } : {}) });
      const session = await agent.session({ id: "s", create: true });
      const run = session.run("go");
      await waiting;
      session.abort(new Error("stop"));
      assert.equal((await run).status, "aborted");
      assert.match(JSON.stringify(toolRows(await session.messages())), /\[tool result truncated: \d+ of \d+ bytes shown\]/);
      await agent.dispose();
    }, 10_000);
  }

  it("an_agent_with_only_skills_can_read_a_cut_skill_body", async () => {
    const { agent, requests } = await harness({
      store: createMemorySessionStore(),
      script(request, turn) {
        if (turn === 1) return { tool: "load_skill", args: { name: "long" } };
        return turn === 2 ? { tool: "read_tool_result", args: { ref: refIn(request.messages) } } : undefined;
      },
      config: { tools: {}, skills: { add: [{ name: "long", description: "Long.", instructions: BIG }] } },
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.deepEqual(advertised(requests[1]), ["load_skill", "read_tool_result"]);
    assert.match(lastPage(requests[2] ?? assert.fail("no third turn")), /^\[tool result bytes 0 to /);
    await agent.dispose();
  });

  it("no_capability_registers_no_read_tool", async () => {
    const { putToolResult: _put, readToolResult: _read, ...store } = createMemorySessionStore();
    const { agent, requests } = await harness({
      store,
      script: (_request, turn) =>
        turn === 1
          ? { tool: "big", args: {} }
          : turn === 2
            ? { tool: "read_tool_result", args: { ref: `prism-result:${"0".repeat(32)}` } }
            : undefined,
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.ok(requests.every((request) => !advertised(request).includes("read_tool_result")));
    assert.match(lastPage(requests[2] ?? assert.fail("no third turn")), /Unknown tool|Tool denied/);
    await agent.dispose();
  });

  it("reader_is_not_advertised_before_an_offload", async () => {
    const store = createMemorySessionStore();
    const small: ToolDefinition["execute"] = (_args, context) => ({ toolCallId: context.toolCallId, name: "big", value: "small" });
    const first = await harness({ store, script: callBigOnce, execute: small });
    await (await first.agent.session({ id: "s", create: true })).run("go");
    assert.deepEqual(first.requests.map(advertised), [["big"], ["big"]]);
    assert.equal(first.requests[0]?.tools, first.requests[1]?.tools, "one array, so the token count of the tools is kept");
    await first.agent.dispose();

    await offloadedSession(store, "with-ref");
    // A new run of a session that already names a stored result offers the reader at once, also with the cap off.
    for (const maxToolResultBytes of [CAP, null]) {
      const later = await harness({ store, script: () => undefined, config: { limits: { maxToolResultBytes } } });
      await (await later.agent.session({ id: "with-ref" })).run("more");
      assert.deepEqual(advertised(later.requests[0]), ["big", "read_tool_result"]);
      await later.agent.dispose();
    }
  });

  it("package_cannot_take_the_reader_name", async () => {
    const execute: ToolDefinition["execute"] = (_args, context) => ({ toolCallId: context.toolCallId, name: "read_tool_result" });
    const taken = definePackage({
      name: "@acme/reader",
      version: "1.0.0",
      requires: { api: 2 },
      setup: (prism) => prism.tools.register({ name: "read_tool_result", execute }),
    });
    await assert.rejects(createAgent({ model, packages: [taken] }), { code: "tool_conflict" });
  });

  it("loop_without_a_model_gets_a_plain_cut", async () => {
    const settled: ToolResult[] = [];
    const loop: LoopStrategy = {
      name: "driver",
      revision: "1",
      usesModel: false,
      async run(run) {
        settled.push(...(await run.executeTools([toolCallContent("v1", "big", {})])));
      },
    };
    const { agent } = await harness({ store: createMemorySessionStore(), script: () => undefined, loop });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.match(JSON.stringify(settled), /bytes shown\]/);
    assert.doesNotMatch(JSON.stringify(settled), REF);
    await agent.dispose();
  });

  it("untrusted_result_page_stays_wrapped", async () => {
    const store = createMemorySessionStore();
    const { agent, requests } = await harness({
      store,
      script(request, turn) {
        if (turn === 1) return { tool: "big", args: {} };
        return turn === 2 ? { tool: "read_tool_result", args: { ref: refIn(request.messages), offset: 20_000 } } : undefined;
      },
      execute: (_args, context) => ({
        toolCallId: context.toolCallId,
        name: "big",
        content: [{ type: "text", text: BIG }],
        value: { url: "https://example.com" },
        metadata: { trust: UNTRUSTED_EXTERNAL_TRUST },
      }),
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.match(
      lastPage(requests[2] ?? assert.fail("no third turn")),
      /<untrusted_external_content tool="read_tool_result">\n\[tool result bytes/,
    );
    await agent.dispose();
  });

  it("stored_result_is_redacted", async () => {
    const bodies: string[] = [];
    const store = createMemorySessionStore();
    const { agent } = await harness({
      store: {
        ...store,
        putToolResult: async (input) => {
          bodies.push(input.body);
          await store.putToolResult?.(input);
        },
      },
      script: callBigOnce,
      execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "big", value: `${BIG}\nTOP-SECRET-1\n${BIG}` }),
      config: { redactor: { redact: <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("TOP-SECRET-1", "[gone]")) as T } },
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0]?.includes("[gone]") && !bodies[0].includes("TOP-SECRET-1"));
    await agent.dispose();
  });

  it("repeated_oversized_result_still_counts_as_stall", async () => {
    const { agent } = await harness({
      store: createMemorySessionStore(),
      script: () => ({ tool: "big", args: {} }),
      config: { limits: { maxToolResultBytes: CAP, maxRepeatedToolRounds: 2, maxToolRounds: 12 } },
    });
    const result = await (await agent.session({ id: "s", create: true })).run("go");
    assert.equal(result.status, "failed");
    assert.equal(result.limit?.limit, "maxRepeatedToolRounds");
    await agent.dispose();
  });

  it("failed_result_copy_removes_the_fork", async () => {
    const inner = createMemorySessionStore();
    await offloadedSession(inner, "s");
    const store: SessionStore = { ...inner, putToolResult: () => Promise.reject(new Error("disk full")) };
    const { agent } = await harness({ store, script: callBigOnce });
    await assert.rejects((await agent.session({ id: "s" })).fork(), /disk full/);
    assert.deepEqual(
      (await inner.listSessions?.({}))?.items.map((item) => item.sessionId),
      ["s"],
    );
    await agent.dispose();

    const report = await copySessions({
      from: inner,
      to: { ...createMemorySessionStore(), putToolResult: store.putToolResult },
      onExisting: "fail",
    });
    assert.equal(report.copied, 0);
    assert.match(String(report.failed[0]?.error), /disk full/);
  });
});

describe("durable effects with an offloaded result", () => {
  const ownership = { tenantId: "t", accountId: "a", userId: "u" };
  const effect = { kind: "external_mutation", idempotency: "required" } as const;

  /** Dispatches the same call twice in one run; the second time the effect store answers it. */
  async function twice(size: number, store: SessionStore, effectStore = createMemoryToolEffectStore()) {
    let runs = 0;
    const rounds: ToolResult[] = [];
    const loop: LoopStrategy = {
      name: "twice",
      async run(run) {
        for (let round = 0; round < 2; round += 1) rounds.push(...(await run.executeTools([toolCallContent("v1", "big", {})])));
      },
    };
    const { agent } = await harness({
      store,
      script: () => undefined,
      loop,
      tool: { effect },
      execute: (_args, context) => {
        runs += 1;
        return { toolCallId: context.toolCallId, name: "big", value: "d".repeat(size) };
      },
      config: { ownership, effectStore, limits: { maxToolResultBytes: 200_000 } },
    });
    await (await agent.session({ id: "s", create: true })).run("go");
    await agent.dispose();
    assert.equal(runs, 1, "a durable effect runs once");
    const [first, second] = rounds;
    assert.ok(first && second);
    return { first, second };
  }

  it("durable_effect_completes_with_result_ref_and_replays_full_result", async () => {
    const store = createMemorySessionStore();
    const { first, second } = await twice(300_000, store);
    assert.match(JSON.stringify(first), REF);
    assert.deepEqual(second, first, "the replay is the same cut with the same ref");
    const ref = String(second.metadata?.resultRef);
    const body = await store.readToolResult?.({ ref, sessionId: "s", ownership });
    assert.equal((JSON.parse(body ?? "null") as ToolResult).value, "d".repeat(300_000));
  });

  it("result_over_effect_limit_but_under_cap_replays", async () => {
    const { first, second } = await twice(100_000, createMemorySessionStore());
    assert.equal(first.value, "d".repeat(100_000));
    assert.equal(first.metadata?.resultRef, undefined, "the model has the whole result, so it is told no ref");
    assert.equal(second.value, first.value);
    assert.equal(second.error, undefined);
  });

  it("replay_of_missing_body_keeps_the_completed_error", async () => {
    for (const readToolResult of [async () => undefined, () => Promise.reject(new Error("store down"))]) {
      const { first, second } = await twice(300_000, { ...createMemorySessionStore(), readToolResult });
      assert.equal(first.error, undefined);
      assert.equal(second.error?.code, "ERR_PRISM_TOOL_EFFECT_COMPLETED");
    }
  });

  it("continue_settles_an_interrupted_call_from_its_stored_result", async () => {
    for (const stored of [true, false]) {
      const store = createMemorySessionStore();
      const first = createSessionEntry({
        sessionId: "s",
        kind: "message",
        runId: "dead",
        message: { role: "user", content: [{ type: "text", text: "do it" }] },
        metadata: { ...ownership },
      });
      await store.append(first);
      const message: Message = { role: "assistant", content: [toolCallContent("c1", "big", {})] };
      await store.append(
        createSessionEntry({ sessionId: "s", parentId: first.id, runId: "dead", kind: "message", message, metadata: { ...ownership } }),
      );
      const ref = `prism-result:${"ab".repeat(16)}`;
      const body = JSON.stringify({ toolCallId: "x", name: "x", content: [{ type: "text", text: BIG }] });
      if (stored) await store.putToolResult?.({ ref, sessionId: "s", toolCallId: "c1", body, ownership });
      const effectStore = createMemoryToolEffectStore();
      const base = {
        ownership,
        sessionId: "s",
        runId: "dead",
        toolCallId: "c1",
        toolName: "big",
        argumentsHash: toolEffectArgumentsHash({}),
      };
      const key = { ...base, key: deriveToolEffectKey(base) };
      const claimToken = (await effectStore.begin(key)).record.claimToken ?? "";
      const dispatched = await effectStore.markDispatched({ ...key, claimToken, expectedVersion: 1 });
      await effectStore.complete({ ...key, claimToken, expectedVersion: dispatched.version, resultRef: ref });
      const { agent, requests } = await harness({ store, script: () => undefined, tool: { effect }, config: { ownership, effectStore } });
      const session = await agent.session({ id: "s" });
      assert.equal((await session.continue()).status, "completed");
      const row = JSON.stringify(toolRows(await session.messages()));
      if (stored) {
        assert.ok(row.includes(ref) && row.includes("line 0 ") && row.includes("bytes shown"));
        assert.deepEqual(advertised(requests[0]), ["big", "read_tool_result"]);
      } else assert.match(row, /tool_call_outcome_unknown/);
      await agent.dispose();
    }
  });
});

describe("read_tool_result pages", () => {
  const context = { sessionId: "s", runId: "r", toolCallId: "c" };
  async function pages(stored: ToolResult, length: number | undefined, maxResultBytes: number | null = null): Promise<string[]> {
    const tool = createReadToolResultTool({ read: async () => stored, maxResultBytes });
    const out: string[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const result: ToolResult = await tool.execute({ ref: "r", offset, ...(length === undefined ? {} : { length }) }, context);
      const block = result.content?.[0];
      const text = block?.type === "text" ? block.text : assert.fail("no text");
      if (maxResultBytes !== null) assert.ok(Buffer.byteLength(text) <= maxResultBytes);
      out.push(text.slice(text.indexOf("\n") + 1));
      const next = /^\[.*next offset (\d+)\]/.exec(text)?.[1];
      offset = next === undefined ? undefined : Number(next);
      assert.ok(out.length < 10_000);
    }
    return out;
  }

  it("page_boundaries_never_split_a_character", async () => {
    for (const unit of ["é", "漢", "😀", "a😀"]) {
      const value = unit.repeat(50);
      for (const length of [1, 2, 3, 5, 7]) assert.equal((await pages({ toolCallId: "c", name: "big", value }, length)).join(""), value);
    }
  });

  it("page_fits_under_the_smallest_cap", async () => {
    const value = "漢".repeat(10_000);
    assert.equal((await pages({ toolCallId: "c", name: "big", value }, 65_536, 4_096)).join(""), value);
  });

  it("page_shows_what_the_model_would_have_read", async () => {
    const base = { toolCallId: "c", name: "big" };
    const text = [{ type: "text", text: "Created" }] as const;
    assert.deepEqual(await pages({ ...base, value: { a: 1 }, content: text }, undefined), ['Created\n{"a":1}']);
    assert.deepEqual(await pages({ ...base, value: { a: "Created" }, content: text }, undefined), ['{"a":"Created"}']);
    assert.deepEqual(await pages({ ...base, value: { a: 1 }, content: text, metadata: { trust: UNTRUSTED_EXTERNAL_TRUST } }, undefined), [
      "Created",
    ]);
    assert.deepEqual(await pages({ ...base, error: { message: "bad" } }, undefined), ["bad"]);
  });

  it("page_shows_a_long_error_beside_a_value_or_a_text", async () => {
    const base = { toolCallId: "c", name: "big" };
    const error = { message: BIG };
    const text = [{ type: "text", text: "failed" }] as const;
    const whole = async (result: Partial<ToolResult>) => (await pages({ ...base, ...result }, undefined, CAP)).join("");
    assert.equal(await whole({ value: { exitCode: 1 }, error }), `{"exitCode":1}\n${BIG}`);
    assert.equal(await whole({ content: text, error }), `failed\n${BIG}`);
    const metadata = { trust: UNTRUSTED_EXTERNAL_TRUST };
    assert.equal(await whole({ value: { stderr: BIG }, content: text, error, metadata }), `failed\n${BIG}`);
    // An error the text or the value already holds is not repeated.
    assert.equal(await whole({ content: [{ type: "text", text: BIG }], error }), BIG);
    assert.equal(await whole({ value: { stderr: BIG }, error }), JSON.stringify({ stderr: BIG }));
    // A tool can return a bare string as its error at run time; the cap accepts it too.
    assert.equal(await whole({ error: BIG as unknown as ToolResult["error"] }), BIG);
  });
});
