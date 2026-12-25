import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  definePackage,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { type CheckpointStore, createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import delegate, { type DelegateConfig, SCRATCHPAD_SERVICE, ScratchpadError, type ScratchpadService } from "../index.js";

const agents: Agent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.dispose();
});

type Step = { readonly tool: string; readonly args: JsonObject };
const pad = (op: string, key?: string, value?: JsonValue): Step => ({
  tool: "scratchpad",
  args: { op, ...(key === undefined ? {} : { key }), ...(value === undefined ? {} : { value }) },
});
const child = (input: string): Step => ({ tool: "delegate", args: { child: "worker", input } });

/** Each session plays the script named by its last user message, one tool call per turn, then says `done`. */
function scripted(scripts: Record<string, readonly Step[]>, seenTools: Map<string, readonly string[]>): ModelProvider {
  let calls = 0;
  return {
    id: "mock",
    async *generate(request: ProviderRequest): AsyncIterable<ProviderEvent> {
      const texts = request.messages.map((message) => (message.role === "user" ? JSON.stringify(message.content) : ""));
      const at = texts.reduce((last, text, index) => (text.includes("script:") ? index : last), -1);
      const name = /script:([\w-]+)/.exec(texts[at] ?? "")?.[1] ?? "";
      seenTools.set(
        name,
        (request.tools ?? []).map((tool) => tool.name),
      );
      const step = scripts[name]?.[request.messages.slice(at + 1).filter((message) => message.role === "assistant").length];
      if (step) yield providerToolCall(toolCallContent(`call_${++calls}`, step.tool, step.args));
      else yield providerTextDelta("done");
      yield providerDone();
    },
  };
}

interface Built {
  readonly agent: Agent;
  readonly service: ScratchpadService;
  readonly events: AgentEvent[];
  readonly tools: Map<string, readonly string[]>;
  /** What each scratchpad call answered, in order: its value, or its error code. */
  readonly answers: unknown[];
}

interface BuildOptions {
  readonly config?: Partial<DelegateConfig>;
  readonly checkpoints?: CheckpointStore;
  readonly store?: SessionStore;
  readonly secret?: string;
}

async function build(scripts: Record<string, readonly Step[]>, options: BuildOptions = {}): Promise<Built> {
  const events: AgentEvent[] = [];
  const answers: unknown[] = [];
  const tools = new Map<string, readonly string[]>();
  let service: ScratchpadService | undefined;
  const probe = definePackage({
    name: "probe",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      if (options.checkpoints) prism.services.provide("checkpoints", options.checkpoints);
      prism.hooks.on("package.event", (event) => void events.push(event));
      prism.hooks.on("package.status", (event) => void events.push(event));
      prism.hooks.on("tool.completed", (event) => {
        if (event.name === "scratchpad") answers.push(event.result.error?.code ?? event.result.value);
      });
      prism.hooks.on("session.opened", () => {
        service ??= prism.services.require<ScratchpadService>(SCRATCHPAD_SERVICE);
      });
    },
  });
  const agent = await createAgent({
    id: "pads",
    model: { provider: "mock", model: "m" },
    slots: { store: options.store ?? createMemorySessionStore() },
    ...(options.secret === undefined ? {} : { redactor: createSecretRedactor([options.secret]) }),
    packages: [
      providerPackage("mock-provider", [scripted(scripts, tools)]),
      probe(),
      delegate({ scratchpad: true, children: { worker: { inherit: ["probe"], description: "Works." } }, ...options.config }),
    ],
  });
  agents.push(agent);
  await (await agent.session()).close();
  assert.ok(service);
  return { agent, service, events, tools, answers };
}

const code = (expected: string) => (error: unknown) => error instanceof ScratchpadError && error.code === expected;

/** The closing save is not awaited by `close()`; `dispose()` waits for it. */
async function dispose(agent: Agent): Promise<void> {
  agents.splice(agents.indexOf(agent), 1);
  await agent.dispose();
}

describe("scratchpad scope", () => {
  it("child_reads_what_parent_wrote", async () => {
    const { agent, answers } = await build({
      root: [pad("set", "plan", { step: 1 }), child("script:reader"), pad("get", "found")],
      reader: [pad("get", "plan"), pad("set", "found", "auth.ts:42")],
    });
    assert.equal((await (await agent.session()).run("script:root")).status, "completed");
    assert.deepEqual(answers, [
      { key: "plan", stored: true },
      { found: true, value: { step: 1 } },
      { key: "found", stored: true },
      { found: true, value: "auth.ts:42" },
    ]);
  });

  it("siblings_share_one_scope", async () => {
    const { agent, answers } = await build({
      root: [child("script:one"), child("script:two"), pad("get", "findings")],
      one: [pad("append", "findings", "a")],
      two: [pad("append", "findings", "b"), pad("list")],
    });
    await (await agent.session()).run("script:root");
    assert.deepEqual(answers.at(-2), { keys: [{ key: "findings", bytes: JSON.stringify("a\nb").length }] });
    assert.deepEqual(answers.at(-1), { found: true, value: "a\nb" });
  });

  it("two_root_sessions_do_not_share", async () => {
    const { agent, answers } = await build({ write: [pad("set", "k", 1)], read: [pad("get", "k")] });
    await (await agent.session()).run("script:write");
    await (await agent.session()).run("script:read");
    assert.deepEqual(answers.at(-1), { found: false });
  });

  it("scope_is_dropped_on_root_session_close", async () => {
    const { agent, answers, service } = await build({ write: [pad("set", "k", 1)], read: [pad("get", "k")] });
    const session = await agent.session();
    await session.run("script:write");
    assert.equal(service.scope(`session:${session.id}`).get("k"), 1);
    await session.close();
    assert.equal(service.scope(`session:${session.id}`).get("k"), undefined);
    await (await agent.session({ id: session.id })).run("script:read");
    assert.deepEqual(answers.at(-1), { found: false });
  });

  it("other_tenant_scope_is_unreachable", async () => {
    const { agent, answers } = await build({ write: [pad("set", "k", 1)], read: [pad("get", "k")] });
    const owner = await agent.session({ ownership: { tenantId: "a" } });
    await owner.run("script:write");
    // Both name the parent; only the one with its owner reaches its scope.
    for (const [ownership, found] of [
      [{ tenantId: "b" }, false],
      [{ tenantId: "a", userId: "u" }, false],
      [undefined, false],
      [{ tenantId: "a" }, true],
    ] as const) {
      const other = await agent.session({ parent: { sessionId: owner.id }, ...(ownership && { ownership }) });
      await other.run("script:read");
      assert.deepEqual(answers.at(-1), found ? { found: true, value: 1 } : { found: false }, JSON.stringify(ownership));
      await other.close();
    }
  });

  it("narrowed_run_ownership_keeps_the_same_scope", async () => {
    const { agent, answers } = await build({ write: [pad("set", "k", 1), child("script:read")], read: [pad("get", "k")] });
    const session = await agent.session({ ownership: { tenantId: "a" } });
    await session.run("script:write", { ownership: { tenantId: "a", userId: "u" } });
    assert.deepEqual(answers.at(-1), { found: true, value: 1 });
    await session.run("script:read");
    assert.deepEqual(answers.at(-1), { found: true, value: 1 });
  });

  it("a_bound_session_and_its_children_use_the_bound_scope", async () => {
    const { agent, answers, service } = await build({
      root: [pad("append", "k", "root"), child("script:leaf")],
      leaf: [pad("append", "k", "leaf")],
    });
    // The binding was made by another agent's instance, as when a workflow node runs on its own agent.
    const host = await build({});
    const session = await agent.session({ ownership: { tenantId: "a" } });
    const unbind = host.service.bind({ id: session.id, ownership: { tenantId: "a" } }, "workflow:r1");
    await session.run("script:root");
    assert.equal(host.service.scope("workflow:r1").get("k"), "root\nleaf");
    assert.deepEqual(service.scope(`session:${session.id}`).list(), []);
    host.service.bind({ id: session.id, ownership: { tenantId: "b" } }, "workflow:r2");
    unbind();
    await session.run("script:root");
    assert.equal(answers.at(-2), "scratchpad_scope", "the older unbind leaves the newer binding");
    await dispose(host.agent);
    await session.run("script:root");
    assert.equal(service.scope(`session:${session.id}`).get("k"), "root\nleaf", "disposing the owner removes its bindings");
  });
});

describe("scratchpad over agent.reload()", () => {
  const persist = { scratchpad: { persist: true } } as const;
  const scripts = {
    write: [pad("set", "k", 1)],
    read: [pad("get", "k")],
    nested: [pad("set", "k", 1), child("script:read")],
  };

  it("an_open_session_keeps_its_scratchpad", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent, answers } = await build(scripts, { config: persist, checkpoints });
    const [one, two] = [await agent.session(), await agent.session()];
    await one.run("script:write");
    // Twice, and through different sessions: the second reload must find what the first one carried over.
    await agent.reload();
    await two.run("script:read");
    assert.deepEqual(answers.at(-1), { found: false });
    await agent.reload();
    await one.run("script:read");
    assert.deepEqual(answers.at(-1), { found: true, value: 1 });
    await one.close();
    await dispose(agent);
    const record = await checkpoints.loadCheckpoint({ namespace: "scratchpad", key: `session:${one.id}` });
    assert.deepEqual(record?.value, { entries: [["k", 1]] });
  });

  it("a_session_closed_after_a_reload_without_another_call_is_saved", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent } = await build(scripts, { config: persist, checkpoints });
    const session = await agent.session();
    await session.run("script:write");
    await agent.reload();
    await dispose(agent);
    assert.ok(await checkpoints.loadCheckpoint({ namespace: "scratchpad", key: `session:${session.id}` }));
  });

  it("a_narrowed_run_after_a_reload_still_shares_with_its_children", async () => {
    const { agent, answers } = await build(scripts);
    const session = await agent.session({ ownership: { tenantId: "a" } });
    await agent.reload();
    await session.run("script:nested", { ownership: { tenantId: "a", userId: "u" } });
    assert.deepEqual(answers.at(-1), { found: true, value: 1 });
  });

  it("two_agents_with_the_same_session_id_stay_apart", async () => {
    const [a, b] = [await build(scripts), await build(scripts)];
    const [one, other] = [await a.agent.session({ id: "same", create: true }), await b.agent.session({ id: "same", create: true })];
    await one.run("script:write");
    await a.agent.reload();
    await b.agent.reload();
    await other.run("script:read");
    assert.deepEqual(b.answers.at(-1), { found: false });
  });
});

describe("scratchpad tool visibility", () => {
  it("tool_absent_by_default", async () => {
    const { agent, tools, service } = await build({ root: [] }, { config: { scratchpad: false } });
    await (await agent.session()).run("script:root");
    assert.equal(tools.get("root")?.includes("scratchpad"), false);
    service.scope("workflow:x").set("k", 1);
    assert.equal(service.scope("workflow:x").get("k"), 1, "the service is there for workflows");
  });

  it("a_config_without_children_still_registers_the_tool", async () => {
    const { agent, tools } = await build({ root: [] }, { config: { children: {} } });
    await (await agent.session()).run("script:root");
    assert.ok(tools.get("root")?.includes("scratchpad"));
    assert.equal(tools.get("root")?.includes("delegate"), false);
  });

  it("child_at_max_depth_and_tools_only_child_have_the_tool", async () => {
    const { agent, tools } = await build(
      { root: [child("script:leaf")], leaf: [] },
      { config: { maxDepth: 1, children: { worker: { inherit: ["probe"], tools: { only: [] } } } } },
    );
    await (await agent.session()).run("script:root");
    assert.deepEqual(tools.get("leaf"), ["scratchpad"]);
  });
});

describe("scratchpad bounds and values", () => {
  it("limits_fail_with_scratchpad_limit", async () => {
    const { service, agent, answers } = await build(
      { root: [pad("set", "long", "x".repeat(40))] },
      { config: { scratchpad: { maxKeys: 2, maxValueBytes: 20, maxScopeBytes: 32 } } },
    );
    const one = service.scope("workflow:x");
    one.set("a", "1");
    one.set("b", "2");
    assert.throws(() => one.set("c", "3"), code("scratchpad_limit"));
    assert.throws(() => one.set("a", "x".repeat(19)), code("scratchpad_limit"));
    one.set("a", "x".repeat(18));
    assert.throws(() => one.set("b", "x".repeat(9)), code("scratchpad_limit"), "20 + 11 + 2 keys is over 32");
    one.set("b", "x".repeat(8));
    assert.throws(() => one.append("b", "é"), code("scratchpad_limit"));
    assert.equal(one.get("b"), "x".repeat(8), "a refused write changes nothing");
    await (await agent.session()).run("script:root");
    assert.deepEqual(answers, ["scratchpad_limit"]);
  });

  it("default_limits_are_256_keys_64_kib_and_1_mib", async () => {
    const { service } = await build({});
    const keys = service.scope("keys");
    for (let i = 0; i < 256; i++) keys.set(`k${i}`, i);
    assert.throws(() => keys.set("one-more", 1), code("scratchpad_limit"));
    const bytes = service.scope("bytes");
    assert.throws(() => bytes.set("k", "x".repeat(65_535)), code("scratchpad_limit"));
    for (let i = 0; i < 15; i++) bytes.set(`k${i}`, "x".repeat(65_534));
    assert.throws(() => bytes.set("k15", "x".repeat(65_534)), code("scratchpad_limit"));
  });

  it("append_joins_strings_and_grows_arrays_and_refuses_the_rest", async () => {
    const { service } = await build({});
    const one = service.scope("workflow:x");
    one.append("list", ["a"]);
    one.append("list", ["b"]);
    assert.deepEqual(one.get("list"), ["a", ["b"]]);
    one.set("n", 1);
    assert.throws(() => one.append("n", 2), code("scratchpad_type"));
    one.set("s", "x");
    assert.throws(() => one.append("s", 2), code("scratchpad_type"));
  });

  it("values_are_json_only_and_copied", async () => {
    const { service } = await build({});
    const one = service.scope("workflow:x");
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [undefined, () => 1, new Date(), Number.NaN, { a: undefined }, cycle, 1n])
      assert.throws(() => one.set("k", value as JsonValue), code("scratchpad_type"));
    const value = { items: [1] };
    one.set("k", value);
    value.items.push(2);
    (one.get("k") as typeof value).items.push(3);
    assert.deepEqual(one.get("k"), { items: [1] });
  });

  it("bad_arguments_are_tool_errors_and_events_carry_no_value", async () => {
    const { agent, answers, events } = await build(
      { root: [pad("get"), pad("set", "k"), pad("set", "private-key", "private-value"), child("script:leaf")], leaf: [pad("list")] },
      { config: { children: { worker: { inherit: ["probe"], report: "stream" } } } },
    );
    await (await agent.session()).run("script:root");
    assert.deepEqual(answers.slice(0, 2), ["scratchpad_type", "scratchpad_type"]);
    assert.ok(events.some((event) => event.type === "package.event"));
    assert.equal(/private-/.test(JSON.stringify(events)), false);
  });
});

describe("scratchpad persistence", () => {
  const persist = { scratchpad: { persist: true } } as const;

  it("a_saved_scope_is_restored_by_another_agent_redacted", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const store = createMemorySessionStore();
    const options = { config: persist, checkpoints, store, secret: "hunter2-secret" };
    const first = await build({ write: [pad("set", "k", { note: "token hunter2-secret" })] }, options);
    const session = await first.agent.session({ ownership: { tenantId: "a" } });
    // A run narrower than the session does not change whose record it is.
    await session.run("script:write", { ownership: { tenantId: "a", userId: "u" } });
    await dispose(first.agent);
    const saved = await checkpoints.listCheckpoints({ namespace: "scratchpad" });
    assert.deepEqual(
      saved.items.map(({ key, version, tenantId, userId }) => ({ key, version, tenantId, userId })),
      [{ key: `session:${session.id}`, version: 1, tenantId: "a", userId: undefined }],
    );
    assert.equal(JSON.stringify(saved).includes("hunter2-secret"), false);

    const second = await build({ read: [pad("get", "k"), child("script:grow"), pad("get", "k")], grow: [pad("set", "k", 2)] }, options);
    const again = await second.agent.session({ id: session.id, ownership: { tenantId: "a" } });
    await again.run("script:read");
    assert.deepEqual(second.answers, [
      { found: true, value: { note: "token [REDACTED]" } },
      { key: "k", stored: true },
      { found: true, value: 2 },
    ]);
    await dispose(second.agent);
    const key = { namespace: "scratchpad", key: `session:${session.id}`, tenantId: "a" };
    assert.equal((await checkpoints.loadCheckpoint(key))?.version, 2);

    const third = await build({}, options);
    await third.service.drop(key.key, { ownership: { tenantId: "a" } });
    assert.equal(await checkpoints.loadCheckpoint(key), null);
  });

  it("a_session_reopened_at_once_waits_for_its_closing_save", async () => {
    const memory = createMemoryCheckpointStore();
    const checkpoints: CheckpointStore = {
      ...memory,
      saveCheckpoint: async (input) => {
        await Bun.sleep(30);
        return memory.saveCheckpoint(input);
      },
    };
    const { agent, answers } = await build({ write: [pad("set", "k", 1)], read: [pad("get", "k")] }, { config: persist, checkpoints });
    const session = await agent.session();
    await session.run("script:write");
    await session.close();
    await (await agent.session({ id: session.id })).run("script:read");
    assert.deepEqual(answers.at(-1), { found: true, value: 1 });
  });

  it("the_service_saves_redacted_and_a_second_writer_conflicts", async () => {
    const options = { config: persist, checkpoints: createMemoryCheckpointStore() };
    const [a, b] = [(await build({}, options)).service, (await build({}, options)).service];
    a.scope("workflow:r").set("k", "secret-value");
    await a.save("workflow:r", { redactor: createSecretRedactor(["secret-value"]) });
    await b.restore("workflow:r");
    assert.equal(b.scope("workflow:r").get("k"), "[REDACTED]");
    assert.equal(a.scope("workflow:r").get("k"), "secret-value", "saving does not change the pad in memory");
    a.scope("workflow:r").set("k", "a");
    b.scope("workflow:r").set("k", "b");
    await b.save("workflow:r");
    await assert.rejects(a.save("workflow:r"), code("scratchpad_conflict"));
    await assert.rejects(a.restore("workflow:r"), code("scratchpad_conflict"));
    await a.restore("workflow:r", { ownership: { tenantId: "other" } });
    assert.equal(a.scope("workflow:r").get("k"), "a", "another owner's record is a miss");
    // Nothing changed since its save, so there is nothing to write.
    await b.save("workflow:r");
    assert.equal((await options.checkpoints.loadCheckpoint({ namespace: "scratchpad", key: "workflow:r" }))?.version, 2);
  });

  it("values_written_through_the_service_are_not_saved_at_close_without_a_redactor", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent, service, events } = await build({ write: [pad("set", "k", 1)] }, { config: persist, checkpoints });
    const session = await agent.session();
    await session.run("script:write");
    service.scope(`session:${session.id}`).set("host", "raw");
    await dispose(agent);
    const record = await checkpoints.loadCheckpoint({ namespace: "scratchpad", key: `session:${session.id}` });
    assert.deepEqual(record?.value, { entries: [["k", 1]] });
    assert.match(JSON.stringify(events), /1 scratchpad keys of a closed session were not saved/);
  });

  it("the_closing_save_keeps_what_an_explicit_save_stored_in_its_redacted_form", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { agent, service } = await build({ write: [pad("set", "k", 1), pad("append", "log", "tool")] }, { config: persist, checkpoints });
    const session = await agent.session();
    const id = `session:${session.id}`;
    service.scope(id).set("host", "has secret-value");
    service.scope(id).set("log", "secret-value");
    await service.save(id, { redactor: createSecretRedactor(["secret-value"]) });
    await session.run("script:write");
    assert.equal(service.scope(id).get("log"), "secret-value\ntool");
    await dispose(agent);
    const record = await checkpoints.loadCheckpoint({ namespace: "scratchpad", key: id });
    assert.deepEqual(record?.value, {
      entries: [
        ["host", "has [REDACTED]"],
        ["log", "[REDACTED]\ntool"],
        ["k", 1],
      ],
    });
  });

  it("a_call_aborted_while_it_reads_the_record_writes_nothing", async () => {
    const memory = createMemoryCheckpointStore();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checkpoints: CheckpointStore = {
      ...memory,
      loadCheckpoint: async (input) => {
        reading.resolve();
        await release.promise;
        return memory.loadCheckpoint(input);
      },
    };
    const { agent, service, answers } = await build(
      { write: [pad("set", "k", "late")], read: [pad("get", "k")] },
      { config: persist, checkpoints },
    );
    const session = await agent.session();
    const run = session.run("script:write");
    await reading.promise;
    await session.close();
    await run;
    release.resolve();
    // The reopened session's own read waits for the abandoned one.
    await (await agent.session({ id: session.id })).run("script:read");
    assert.deepEqual(answers.at(-1), { found: false });
    assert.deepEqual(service.scope(`session:${session.id}`).list(), []);
  });

  it("notes_written_before_the_first_read_are_laid_over_the_record", async () => {
    const options = { config: persist, checkpoints: createMemoryCheckpointStore(), store: createMemorySessionStore() };
    const first = await build({ write: [pad("set", "k", 1), pad("set", "both", "old")] }, options);
    const session = await first.agent.session();
    await session.run("script:write");
    await dispose(first.agent);
    const second = await build({ read: [pad("get", "k"), pad("get", "both"), pad("set", "k", 2)] }, options);
    const again = await second.agent.session({ id: session.id });
    second.service.scope(`session:${session.id}`).set("both", "host");
    await again.run("script:read");
    assert.deepEqual(second.answers, [
      { found: true, value: 1 },
      { found: true, value: "host" },
      { key: "k", stored: true },
    ]);
  });

  it("overlapping_calls_for_one_scope_take_turns", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { service } = await build({}, { config: persist, checkpoints });
    const one = service.scope("workflow:r");
    const key = { namespace: "scratchpad", key: "workflow:r" };
    one.set("k", 1);
    const first = service.save("workflow:r");
    one.set("k", 2);
    await Promise.all([first, service.save("workflow:r")]);
    assert.deepEqual((await checkpoints.loadCheckpoint(key))?.value, { entries: [["k", 2]] });
    one.set("k", 3);
    // A restore that a drop overtakes brings nothing back.
    await Promise.all([service.save("workflow:r"), service.restore("workflow:r"), service.drop("workflow:r")]);
    assert.equal(await checkpoints.loadCheckpoint(key), null);
    assert.deepEqual(one.list(), []);
  });

  it("persist_without_a_store_keeps_memory_only_and_notes_it_once", async () => {
    const { agent, service, events } = await build({ write: [pad("set", "k", 1)] }, { config: persist });
    const session = await agent.session();
    await session.run("script:write");
    assert.equal(service.scope(`session:${session.id}`).get("k"), 1);
    await session.close();
    assert.equal(service.scope(`session:${session.id}`).get("k"), undefined);
    assert.equal(events.filter((event) => /kept in memory only/.test(JSON.stringify(event))).length, 1);
  });

  it("a_store_failure_is_a_tool_error_and_the_next_call_tries_again", async () => {
    const memory = createMemoryCheckpointStore();
    let failing = true;
    const checkpoints: CheckpointStore = {
      ...memory,
      loadCheckpoint: async (input) => {
        if (failing) throw new Error("db password wrong");
        return memory.loadCheckpoint(input);
      },
    };
    const { agent, answers } = await build({ read: [pad("get", "k")] }, { config: persist, checkpoints });
    const session = await agent.session();
    const text = JSON.stringify(await session.run("script:read").then(() => session.messages()));
    assert.match(text, /The scratchpad could not be read/);
    assert.equal(text.includes("password"), false);
    failing = false;
    await session.run("script:read");
    assert.deepEqual(answers.at(-1), { found: false });
  });
});
