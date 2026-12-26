import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHookBus, type HookBus } from "../hooks/index.js";
import type { HookRunBounds } from "../hooks/types.js";
import {
  type AgentConfig,
  type AgentEvent,
  createAgent,
  definePackage,
  type HookRegistrar,
  type LoopStrategy,
  type ModelProvider,
  type PackageDefinitionInput,
  providerDone,
  providerTextDelta,
  type RunLimits,
  type ToolDefinition,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import type { SessionContext } from "../session-context.js";
import { twoTurnProvider } from "../testing/index.js";

type Loose = PackageDefinitionInput<any>;

/** Under the 1 s an abort leaves the recording hooks, so a hook that must end at once cannot pass by its grace. */
const SOON_MS = 900;
/** For a run that would hang for good, or that may use its grace. */
const EVENTUALLY_MS = 5_000;

function within<T>(work: Promise<T>, label: string, ms = SOON_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} still pending after ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => {});

const customLoop: LoopStrategy = {
  name: "custom",
  async run(run) {
    for (;;) {
      const turn = await run.turn();
      if (turn.toolCalls.length === 0) return;
      await run.executeTools(turn.toolCalls);
    }
  },
};
const loops = [
  ["default loop", undefined],
  ["custom loop", customLoop],
] as const;

async function open(
  register: (hooks: HookRegistrar) => void,
  options: { readonly loop?: LoopStrategy; readonly limits?: RunLimits; readonly tool?: ToolDefinition } & Pick<AgentConfig, "slots"> = {},
) {
  let ran = 0;
  const echo: ToolDefinition = {
    name: "echo",
    parameters: {},
    execute: (_args, context) => {
      ran += 1;
      return { toolCallId: context.toolCallId, name: "echo", value: "echoed" };
    },
  };
  const setup: Loose["setup"] = (prism) => register(prism.hooks);
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      providerPackage("test-provider", [twoTurnProvider({ id: "call-1", name: "echo" })]),
      definePackage<any>({ name: "@acme/policy", version: "1.0.0", requires: { api: 3 }, setup }),
    ],
    tools: { add: [options.tool ?? echo] },
    ...(options.loop ? { slots: { loop: options.loop } } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const session = await agent.session();
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session.subscribe({ acrossRuns: true })) events.push(event);
  })();
  return { agent, session, events, ran: () => ran };
}

const hookErrors = (events: readonly AgentEvent[]) => events.filter((event) => event.type === "hook.error");

describe("an abort ends a run stuck in a hook handler", () => {
  for (const [label, loop] of loops) {
    it(`abort_ends_a_run_stuck_in_tool_call_handler (${label})`, async () => {
      const { session, ran } = await open((hooks) => hooks.on("tool.call", never), { loop });
      const run = session.run("go");
      await sleep(30);
      session.abort(new Error("stop"));
      const result = await within(run, "aborted run");
      assert.equal(result.status, "aborted");
      assert.equal(result.error?.message, "stop");
      assert.equal(ran(), 0);
      const branch = JSON.stringify(await session.messages());
      assert.match(branch, /tool_call_not_dispatched/, "the call is answered");
      assert.doesNotMatch(branch, /tool\.call failed/, "an abort is not a deny");
    });

    it(`wall_limit_ends_a_run_stuck_in_a_transform (${label})`, async () => {
      const { session } = await open((hooks) => hooks.on("context.build", never, { onError: "ignore" }), { loop });
      const result = await within(session.run("go", { limits: { maxWallTimeMs: 50 } }), "run over its wall limit", EVENTUALLY_MS);
      assert.equal(result.status, "failed");
      assert.equal(result.limit?.limit, "maxWallTimeMs");
    });
  }

  for (const name of ["turn.before", "model.request", "model.response", "run.end", "compaction.when"] as const) {
    it(`abort_ends_a_run_stuck_in_${name}`, async () => {
      const { session } = await open((hooks) => hooks.on(name, never));
      const run = session.run("go");
      await sleep(40);
      session.abort(new Error("stop"));
      assert.equal((await within(run, "aborted run")).status, "aborted");
    });
  }

  it("ignore_transform_does_not_swallow_an_abort", async () => {
    let requested = 0;
    const { session, events } = await open((hooks) => {
      hooks.on("context.build", never, { onError: "ignore" });
      hooks.on("model.request", () => void (requested += 1));
    });
    const run = session.run("go");
    await sleep(30);
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
    assert.equal(requested, 0);
    assert.equal(hookErrors(events).length, 0);
  });

  it("dispose_during_async_gate_returns_agent_disposed", async () => {
    let codes: unknown[] = [];
    let gated: () => void = () => {};
    const ready = new Promise<void>((resolve) => (gated = resolve));
    const loop: LoopStrategy = {
      name: "reads-results",
      async run(run) {
        const turn = await run.turn();
        codes = (await run.executeTools(turn.toolCalls)).map((result) => result.error?.code);
      },
    };
    const { agent, session, ran } = await open(
      (hooks) =>
        hooks.on("tool.call", () => {
          gated();
          return never();
        }),
      { loop },
    );
    const run = session.run("go");
    await ready;
    await within(agent.dispose(), "dispose");
    await run;
    assert.deepEqual(codes, ["agent_disposed"]);
    assert.equal(ran(), 0);
  });

  it("late_rejection_of_an_abandoned_handler_is_not_unhandled", async () => {
    const unhandled: unknown[] = [];
    const record = (error: unknown) => void unhandled.push(error);
    process.on("unhandledRejection", record);
    try {
      let fail: (error: Error) => void = () => {};
      const { session, events } = await open((hooks) =>
        hooks.on("context.build", () => new Promise((_resolve, reject) => (fail = reject))),
      );
      const run = session.run("go");
      await sleep(30);
      session.abort(new Error("stop"));
      await within(run, "aborted run");
      fail(new Error("late"));
      await sleep(20);
      assert.deepEqual(unhandled, []);
      assert.equal(hookErrors(events).length, 0);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});

describe("hooks that record what already happened get a grace after an abort", () => {
  it("abort_before_run_input_with_a_handler_still_stores_the_input", async () => {
    let seen: boolean | undefined;
    let abort: () => void = () => {};
    const { session } = await open((hooks) => {
      hooks.on("run.started", () => abort());
      hooks.on("run.input", async (_messages, context) => {
        seen = context.signal?.aborted;
        await sleep(5);
        return undefined;
      });
    });
    abort = () => session.abort(new Error("stop"));
    const result = await within(session.run("remember me"), "aborted run");
    assert.equal(result.status, "aborted");
    assert.equal(seen, false);
    assert.match(JSON.stringify(await session.messages()), /remember me/);
  });

  it("aborted_tool_result_still_reaches_the_branch_through_message_append_and_tool_result", async () => {
    let abort: () => void = () => {};
    const recorded: string[] = [];
    const { session } = await open(
      (hooks) => {
        hooks.on("tool.execute", async (call, next) => {
          const result = await next(call);
          await sleep(5);
          recorded.push("tool.execute");
          return result;
        });
        hooks.on("tool.result", async (result) => {
          await sleep(5);
          recorded.push("tool.result");
          return { ...result, value: "sanitized" };
        });
        hooks.on("message.append", async (message) => {
          await sleep(5);
          if (message.role === "tool") recorded.push("message.append");
          return undefined;
        });
      },
      {
        tool: {
          name: "echo",
          parameters: {},
          execute: (_args, context) => {
            abort();
            return { toolCallId: context.toolCallId, name: "echo", value: "raw" };
          },
        },
      },
    );
    abort = () => session.abort(new Error("stop"));
    const result = await within(session.run("go"), "aborted run");
    assert.equal(result.status, "aborted");
    assert.deepEqual(recorded, ["tool.execute", "tool.result", "message.append"]);
    const branch = JSON.stringify(await session.messages());
    assert.match(branch, /sanitized/);
    assert.doesNotMatch(branch, /"raw"/);
  });

  it("hanging_message_append_after_abort_ends_within_the_grace", async () => {
    let abort: () => void = () => {};
    const { session } = await open((hooks) => hooks.on("message.append", (message) => (message.role === "tool" ? never() : undefined)), {
      tool: {
        name: "echo",
        parameters: {},
        execute: (_args, context) => {
          abort();
          return { toolCallId: context.toolCallId, name: "echo", value: "raw" };
        },
      },
    });
    abort = () => session.abort(new Error("stop"));
    const started = performance.now();
    const result = await within(session.run("go"), "aborted run", EVENTUALLY_MS);
    assert.equal(result.status, "aborted");
    assert.ok(performance.now() - started >= 900, "the hook had its grace");
  });

  for (const slowHook of ["tool.execute", "tool.result", "message.append"] as const) {
    it(`a_slow_${slowHook}_handler_does_not_lose_the_other_results_of_the_round`, async () => {
      let abort: () => void = () => {};
      let othersLeft = 2;
      let othersDone: () => void = () => {};
      const others = new Promise<void>((resolve) => {
        othersDone = resolve;
      });
      const { session } = await open(
        (hooks) => {
          if (slowHook === "tool.execute") {
            hooks.on("tool.execute", async (call, next) => {
              const result = await next(call);
              if (call.callId !== "slow") return result;
              abort();
              return never();
            });
          } else if (slowHook === "tool.result") {
            hooks.on("tool.result", (result) => {
              if (result.toolCallId !== "slow") return undefined;
              abort();
              return never();
            });
          } else {
            hooks.on("message.append", (message) => {
              if (!JSON.stringify(message.content).includes("ran slow")) return undefined;
              abort();
              return never();
            });
          }
          // Prompt, but not synchronous.
          hooks.on("tool.result", async (result) => {
            if (result.toolCallId !== "slow" && --othersLeft === 0) othersDone();
            return undefined;
          });
          hooks.on("message.append", async (message) => message);
        },
        {
          loop: {
            name: "parallel",
            async run(run) {
              const turn = await run.turn();
              const [call = assert.fail("no call")] = turn.toolCalls;
              await run.executeTools(
                ["slow", "a", "b"].map((id) => ({ ...call, id })),
                { concurrency: 3 },
              );
            },
          },
          tool: {
            name: "echo",
            parameters: {},
            effects: ["read"],
            execute: async (_args, context) => {
              if (context.toolCallId === "slow") await others;
              return { toolCallId: context.toolCallId, name: "echo", value: `ran ${context.toolCallId}` };
            },
          },
        },
      );
      abort = () => session.abort(new Error("stop"));
      assert.equal((await within(session.run("go"), "aborted run", EVENTUALLY_MS)).status, "aborted");
      const branch = JSON.stringify((await session.messages()).filter((message) => message.role === "tool"));
      assert.match(branch, /ran a/);
      assert.match(branch, /ran b/);
    });
  }

  it("many_results_with_a_hanging_message_append_end_within_a_bound", async () => {
    let abort: () => void = () => {};
    const { session } = await open((hooks) => hooks.on("message.append", (message) => (message.role === "tool" ? never() : undefined)), {
      loop: {
        name: "many",
        async run(run) {
          const turn = await run.turn();
          const [call = assert.fail("no call")] = turn.toolCalls;
          const calls = Array.from({ length: 20 }, (_, index) => ({ ...call, id: `call-${index}` }));
          abort();
          await run.executeTools(calls, { concurrency: 4 });
        },
      },
    });
    abort = () => setTimeout(() => session.abort(new Error("stop")), 50);
    assert.equal((await within(session.run("go"), "aborted run", EVENTUALLY_MS)).status, "aborted");
  }, 10_000);
});

describe("hook time limits", () => {
  it("observe_timeout_emits_hook_error_and_run_continues", async () => {
    let signal: AbortSignal | undefined | "unset" = "unset";
    const { session, events } = await open((hooks) => {
      hooks.on(
        "run.started",
        (_event, context) => {
          signal = context.signal;
          return never();
        },
        { timeoutMs: 10 },
      );
      hooks.on("tool.call", () => sleep(60).then(() => undefined));
      // Its own timeout is dropped: reporting it would call it again.
      hooks.on("hook.error", never, { timeoutMs: 10 });
    });
    const result = await session.run("go");
    assert.equal(result.status, "completed");
    assert.equal(signal, undefined, "an observer gets no run signal");
    const errors = hookErrors(events);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.type === "hook.error" && errors[0].error.code, "ERR_PRISM_HOOK_TIMEOUT");
  });

  it("ignore_transform_timeout_keeps_value", async () => {
    const { session, events } = await open((hooks) => hooks.on("context.build", never, { onError: "ignore", timeoutMs: 10 }));
    const result = await session.run("go");
    assert.equal(result.status, "completed");
    assert.equal(hookErrors(events).length, 2, "one per turn");
  });

  it("transform_timeout_fails_the_run_naming_the_package", async () => {
    const { session } = await open((hooks) => hooks.on("context.build", never), { limits: { maxHookTimeMs: 10 } });
    const result = await within(session.run("go"), "timed out run", EVENTUALLY_MS);
    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "ERR_PRISM_HOOK_TIMEOUT");
    assert.equal(result.error?.message, "Hook @acme/policy:context.build timed out after 10 ms");
  });

  for (const [label, loop] of loops) {
    it(`tool_call_timeout_denies (${label})`, async () => {
      const { session, events, ran } = await open(
        (hooks) => {
          hooks.on("tool.call", never, { priority: 1 });
          hooks.on("tool.call", () => "allow");
        },
        { loop, limits: { maxHookTimeMs: 10 } },
      );
      const result = await within(session.run("go"), "run", EVENTUALLY_MS);
      assert.equal(result.status, "completed");
      assert.equal(ran(), 0);
      assert.match(JSON.stringify(await session.messages()), /@acme\/policy:tool\.call timed out/);
      assert.equal(hookErrors(events).length, 1);
    });
  }

  it("around_timeout_excludes_time_in_next", async () => {
    const { session, ran } = await open(
      (hooks) =>
        hooks.on("tool.execute", async (call, next) => {
          const result = await next(call);
          await sleep(1);
          return result;
        }),
      {
        limits: { maxHookTimeMs: 60 },
        tool: {
          name: "echo",
          parameters: {},
          execute: async (_args, context) => {
            await sleep(150);
            return { toolCallId: context.toolCallId, name: "echo", value: "slow" };
          },
        },
      },
    );
    const result = await session.run("go");
    assert.equal(result.status, "completed");
    assert.equal(ran(), 0);
    assert.match(JSON.stringify(await session.messages()), /slow/);
  });

  it("late_next_after_timeout_never_runs_the_tool", async () => {
    let late: Promise<unknown> | undefined;
    const { session, ran } = await open((hooks) =>
      hooks.on(
        "tool.execute",
        (call, next) => {
          late = sleep(40).then(() => next(call));
          late.catch(() => undefined);
          return late as ReturnType<typeof next>;
        },
        { timeoutMs: 10 },
      ),
    );
    const result = await within(session.run("go"), "timed out run", EVENTUALLY_MS);
    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "ERR_PRISM_HOOK_TIMEOUT");
    await assert.rejects(async () => late, /timed out/);
    assert.equal(ran(), 0);
  });

  it("a_run_layer_narrows_the_agent_limit", async () => {
    const { session } = await open((hooks) => hooks.on("context.build", never), { limits: { maxHookTimeMs: 60_000 } });
    const result = await within(session.run("go", { limits: { maxHookTimeMs: 10 } }), "timed out run", EVENTUALLY_MS);
    assert.match(result.error?.message ?? "", /after 10 ms/);
  });
});

/** The bus alone, bound to one run. */
function boundBus(bounds: Partial<HookRunBounds> = {}): { bus: HookBus; unbound: HookBus; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  const unbound = createHookBus();
  const run: HookRunBounds = { signal: new AbortController().signal, maxHookTimeMs: null, ...bounds };
  const bus = unbound.bound(
    () => ({}) as SessionContext,
    (event) => events.push(event),
    (runId) => (runId === "r" ? run : undefined),
  );
  return { bus, unbound, events };
}
const draft = { messages: [] };
const inRun = { sessionId: "s", runId: "r" };

describe("the hook bus", () => {
  it("registration_timeout_narrows_the_run_limit", async () => {
    const { bus } = boundBus({ maxHookTimeMs: 60_000 });
    bus.registrar("a").on("context.build", never, { timeoutMs: 15 });
    await assert.rejects(
      within(bus.transform("context.build", draft, inRun), "transform", EVENTUALLY_MS),
      /a:context\.build timed out after 15 ms/,
    );
    const { bus: tight } = boundBus({ maxHookTimeMs: 15 });
    tight.registrar("a").on("context.build", never, { timeoutMs: 60_000 });
    await assert.rejects(within(tight.transform("context.build", draft, inRun), "transform", EVENTUALLY_MS), /timed out after 15 ms/);
  });

  it("a_dispatch_outside_a_run_is_not_limited", async () => {
    const { bus, unbound } = boundBus({ maxHookTimeMs: 5 });
    bus.registrar("a").on(
      "context.build",
      async (value) => {
        await sleep(40);
        return value;
      },
      { timeoutMs: 5 },
    );
    for (const [target, identity] of [
      [bus, {}],
      [bus, { runId: "an earlier run" }],
      [unbound, inRun],
    ] as const) {
      assert.deepEqual(await target.transform("context.build", draft, identity), draft);
    }
  });

  it("bad_timeouts_are_refused_at_registration", () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5" as never]) {
      assert.throws(
        () =>
          createHookBus()
            .registrar("a")
            .on("context.build", () => undefined, { timeoutMs }),
        /positive safe integer/,
      );
    }
  });

  it("nested_arounds_charge_only_their_own_time", async () => {
    const payload = { name: "echo", args: {}, callId: "c", ...inRun };
    const terminal = async () => ({ toolCallId: "c", name: "echo", value: "ok" });
    const { bus } = boundBus({ maxHookTimeMs: 200 });
    // Each uses about 120 ms of its own; together they pass 200 ms, so a clock that ran in next() would cut the outer.
    for (const owner of ["outer", "inner"]) {
      bus.registrar(owner).on("tool.execute", async (value, next) => {
        await sleep(60);
        const result = await next(value);
        await sleep(60);
        return result;
      });
    }
    assert.equal((await bus.around("tool.execute", payload, terminal)).value, "ok");

    const { bus: hung } = boundBus({ maxHookTimeMs: 20 });
    hung.registrar("outer").on("tool.execute", (value, next) => next(value));
    hung.registrar("inner").on("tool.execute", never);
    await assert.rejects(within(hung.around("tool.execute", payload, terminal), "around", EVENTUALLY_MS), /inner:tool\.execute timed out/);

    const { bus: after } = boundBus({ maxHookTimeMs: 20 });
    after.registrar("outer").on("tool.execute", async (value, next) => {
      await next(value);
      return never();
    });
    await assert.rejects(within(after.around("tool.execute", payload, terminal), "around", EVENTUALLY_MS), /outer:tool\.execute timed out/);
  });

  it("timeout_above_max_timer_does_not_fire_early", async () => {
    const { bus } = boundBus({ maxHookTimeMs: 2 ** 40 });
    bus.registrar("a").on("context.build", async (value) => {
      await sleep(30);
      return value;
    });
    assert.deepEqual(await bus.transform("context.build", draft, inRun), draft);
  });

  it("no_timer_is_armed_without_a_limit", async () => {
    const { bus } = boundBus();
    bus.registrar("a").on("context.build", async () => undefined);
    const original = globalThis.setTimeout;
    let armed = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof original>) => {
      armed += 1;
      return original(...args);
    }) as typeof original;
    try {
      await bus.transform("context.build", draft, inRun);
    } finally {
      globalThis.setTimeout = original;
    }
    assert.equal(armed, 0);
  });
});

describe("the hooks of a package's own model call", () => {
  /** Answers a package call; a run turn asks for the echo tool once, or stays silent. */
  const openWithClient = async (setup: Loose["setup"], options: { readonly silentRun?: boolean } = {}) => {
    let turns = 0;
    let abort: () => void = () => {};
    const provider: ModelProvider = {
      id: "mock",
      async *generate(request) {
        if (request.origin?.kind === "package") {
          yield providerTextDelta("ok");
        } else if (options.silentRun) {
          await never();
        } else if (++turns === 1) {
          yield { type: "tool_call" as const, call: { type: "tool_call" as const, id: "call-1", name: "echo", arguments: {} } };
        }
        yield providerDone();
      },
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [
        providerPackage("test-provider", [provider]),
        definePackage<any>({ name: "@acme/judge", version: "1.0.0", requires: { api: 3 }, capabilities: ["models"], setup }),
      ],
      tools: {
        add: [
          {
            name: "echo",
            parameters: {},
            execute: (_args, context) => {
              abort();
              return { toolCallId: context.toolCallId, name: "echo", value: "raw" };
            },
          },
        ],
      },
    });
    const session = await agent.session();
    abort = () => session.abort(new Error("stop"));
    return session;
  };
  const ask = async (prism: Parameters<Loose["setup"]>[0], session: SessionContext | undefined, signal?: AbortSignal) => {
    const types: string[] = [];
    const call = prism.models
      .client({ provider: "mock", model: "demo" })
      .generate({ messages: [], ...(signal ? { signal } : {}) }, { session });
    for await (const event of call) types.push(event.type);
    return types;
  };

  for (const passSignal of [true, false]) {
    it(`a_recording_hook_can_call_a_model_after_an_abort (${passSignal ? "with" : "without"} a signal)`, async () => {
      const session = await openWithClient((prism) => {
        prism.hooks.on("model.request", async (request) => request);
        prism.hooks.on("model.call", async (request, next) => next(request));
        prism.hooks.on("tool.result", async (result, context) => {
          await ask(prism, context.session, passSignal ? context.signal : undefined);
          return { ...result, value: "judged" };
        });
      });
      assert.equal((await within(session.run("go"), "aborted run", EVENTUALLY_MS)).status, "aborted");
      assert.match(JSON.stringify(await session.messages()), /judged/);
    });
  }

  for (const hook of ["model.request", "model.call"] as const) {
    for (const passSignal of [true, false]) {
      it(`a_background_call_is_not_cut_by_the_run (${hook}, ${passSignal ? "with" : "without"} a signal)`, async () => {
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let entered: () => void = () => {};
        const inHook = new Promise<void>((resolve) => (entered = resolve));
        let background: Promise<string[]> | undefined;
        const session = await openWithClient(
          (prism) => {
            const hold = async (origin: string | undefined) => {
              if (origin !== "package") return;
              entered();
              await held;
            };
            if (hook === "model.request") {
              prism.hooks.on("model.request", async (request) => {
                await hold(request.origin?.kind);
                return request;
              });
            } else {
              prism.hooks.on("model.call", async (request, next) => {
                await hold(request.origin?.kind);
                return next(request);
              });
            }
            prism.hooks.on("run.started", (_event, context) => {
              background = ask(prism, context.session, passSignal ? new AbortController().signal : undefined);
            });
          },
          { silentRun: true },
        );
        const run = session.run("go");
        await inHook;
        session.abort(new Error("stop"));
        assert.equal((await within(run, "aborted run", EVENTUALLY_MS)).status, "aborted");
        release();
        assert.deepEqual(await background, ["content_delta", "done"]);
      });
    }

    it(`the_call_signal_ends_a_stuck_handler (${hook})`, async () => {
      const own = new AbortController();
      let entered: () => void = () => {};
      const inHook = new Promise<void>((resolve) => (entered = resolve));
      let call: Promise<string[]> | undefined;
      await openWithClient((prism) => {
        prism.hooks.on(hook, () => {
          entered();
          return never();
        });
        call = Promise.resolve().then(() => ask(prism, undefined, own.signal));
        call.catch(() => undefined);
      });
      await inHook;
      own.abort(new Error("enough"));
      await assert.rejects(within(call ?? Promise.resolve([]), "aborted call", EVENTUALLY_MS), /enough/);
    });
  }

  it("a_handler_time_limit_still_applies_to_the_call", async () => {
    let failure: unknown;
    const session = await openWithClient((prism) => {
      prism.hooks.on("model.request", (request) => (request.origin?.kind === "package" ? never() : undefined), { timeoutMs: 50 });
      prism.hooks.on("tool.result", async (_result, context) => {
        await ask(prism, context.session).catch((error: unknown) => (failure = error));
      });
    });
    await within(session.run("go"), "run", EVENTUALLY_MS);
    assert.equal((failure as { code?: string } | undefined)?.code, "ERR_PRISM_HOOK_TIMEOUT");
  });
});
