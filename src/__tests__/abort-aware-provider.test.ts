import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  type CredentialContext,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HookRegistrar,
  type LoopStrategy,
  type ModelProvider,
  type PackageDefinitionInput,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type RunOptions,
} from "../index.js";
import { raceRunAbort, untilAborted } from "../provider-kit/abort-race.js";
import { providerPackage } from "../provider-kit/index.js";

type Loose = PackageDefinitionInput<any>;

/** The runs below used to hang for good, so any bound proves the point; this one also holds on a loaded machine. */
const SOON_MS = 5_000;

function within<T>(work: Promise<T>, label: string, ms = SOON_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} still pending after ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const never = () => new Promise<never>(() => {});

/** A stream whose `next()` never settles until the test pushes; `return()` is callable at once. */
function silentIterator() {
  let push: (step: IteratorResult<ProviderEvent>) => void = () => {};
  let started: () => void = () => {};
  const state = {
    returned: 0,
    asked: 0,
    ready: new Promise<void>((resolve) => (started = resolve)),
    emit: (event: ProviderEvent) => push({ done: false, value: event }),
    stream: {
      [Symbol.asyncIterator]: () => ({
        next() {
          state.asked += 1;
          started();
          return new Promise<IteratorResult<ProviderEvent>>((resolve) => (push = resolve));
        },
        return() {
          state.returned += 1;
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    } as AsyncIterable<ProviderEvent>,
  };
  return state;
}

const customLoop: LoopStrategy = {
  name: "custom",
  async run(run) {
    for (;;) {
      const turn = await run.turn();
      if (turn.stopped) return;
      if (turn.toolCalls.length > 0) await run.executeTools(turn.toolCalls);
      else if (!turn.steered) return;
    }
  },
};

async function open(
  provider: ModelProvider,
  options: { readonly loop?: LoopStrategy; readonly hooks?: (hooks: HookRegistrar) => void } = {},
) {
  const agent = await createAgent({
    model: { provider: provider.id, model: "demo" },
    packages: [providerPackage("test-provider", [provider])],
    slots: { store: createMemorySessionStore(), ...(options.loop ? { loop: options.loop } : {}) },
    ...(options.hooks ? { hooks: options.hooks } : {}),
  });
  const session = await agent.session();
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const event of session.subscribe({ acrossRuns: true })) events.push(event);
  })();
  return { agent, session, events };
}

/** The two shapes of a provider that ignores its signal: a plain iterator, and a generator stuck in an await. */
const silentProviders: readonly (readonly [string, () => ModelProvider])[] = [
  ["iterator", () => ({ id: "silent", generate: () => silentIterator().stream })],
  [
    "generator",
    () => ({
      id: "silent",
      async *generate() {
        yield providerTextDelta("a");
        await never();
      },
    }),
  ],
];

describe("a provider that ignores its abort signal", () => {
  for (const [shape, provider] of silentProviders) {
    for (const loop of [undefined, customLoop]) {
      const label = `${shape}, ${loop ? "custom" : "default"} loop`;
      it(`abort_ends_a_run_on_a_silent_provider (${label})`, async () => {
        const { session, events } = await open(provider(), { loop });
        const run = session.run("go");
        await sleep(20);
        session.abort(new Error("stop"));
        const result = await within(run, "aborted run");
        assert.equal(result.status, "aborted");
        assert.equal(result.error?.message, "stop");
        await sleep(0);
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type === "turn.completed" && completed.metadata.stopReason, "abort");
      });

      it(`wall_limit_ends_a_run_on_a_silent_provider (${label})`, async () => {
        const { session } = await open(provider(), { loop });
        const result = await within(session.run("go", { limits: { maxWallTimeMs: 50 } }), "run over its wall limit");
        assert.equal(result.status, "failed");
        assert.equal(result.limit?.limit, "maxWallTimeMs");
      });
    }
  }

  it("model_call_wrapper_that_never_returns_is_aborted", async () => {
    let late: (() => Promise<unknown>) | undefined;
    let generated = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        generated += 1;
        yield providerDone();
      },
    };
    const { session } = await open(provider, {
      hooks: (hooks) =>
        hooks.on("model.call", (request, next, context) => {
          late = async () => {
            await assert.rejects(async () => next(request), /stop/);
            assert.throws(() => context.call?.(request), /stop/);
          };
          return never();
        }),
    });
    const run = session.run("go");
    await sleep(20);
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
    await late?.();
    assert.equal(generated, 0, "an abandoned handler opens no stream");
  });

  it("abandoned_stream_return_is_called_and_late_events_dropped", async () => {
    const silent = silentIterator();
    const { session, events } = await open({ id: "silent", generate: () => silent.stream });
    const run = session.run("go");
    await silent.ready;
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
    silent.emit(providerTextDelta("late-event"));
    await sleep(10);
    assert.equal(silent.returned, 1, "the abandoned stream is closed once");
    assert.equal(silent.asked, 1, "the abandoned stream is not read again");
    assert.equal(JSON.stringify(events).includes("late-event"), false);
    assert.equal(JSON.stringify(await session.messages()).includes("late-event"), false);
  });

  it("abort_ends_a_run_stuck_in_a_retry_policy", async () => {
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        yield { type: "error" as const, error: { name: "Error", message: "busy", code: 503 } };
      },
    };
    const { session } = await open(provider);
    let asked = 0;
    const retry: RunOptions["retry"] = {
      policy: {
        name: "stuck",
        decide: () => {
          asked += 1;
          return never();
        },
      },
    };
    const run = session.run("go", { retry });
    await sleep(20);
    session.abort(new Error("stop"));
    const result = await within(run, "aborted run");
    assert.equal(asked >= 1, true);
    assert.equal(result.status, "aborted");
    assert.equal(result.error?.message, "stop");
  });

  it("steer_interrupt_cuts_a_silent_provider", async () => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "silent",
      async *generate() {
        calls += 1;
        if (calls === 1) await never();
        yield providerTextDelta("steered");
        yield providerDone();
      },
    };
    const { session } = await open(provider);
    const run = session.run("go");
    await sleep(20);
    session.steer("other way", { softInterrupt: true });
    const result = await within(run, "steered run");
    assert.equal(result.status, "completed");
    assert.equal(result.text, "steered");
  });

  it("aborted_stream_loses_its_credential_identity", async () => {
    const seen: CredentialContext[] = [];
    let wake: () => void = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    let resolved: () => void = () => {};
    const done = new Promise<void>((resolve) => (resolved = resolve));
    const setup: Loose["setup"] = ({ providers, credentials }: any) =>
      providers.register({
        id: "acme",
        async *generate(request: ProviderRequest) {
          await credentials.resolve("env:LIVE", request);
          await woken;
          await credentials.resolve("env:LATE", request);
          resolved();
          yield providerDone();
        },
      });
    const agent = await createAgent({
      model: { provider: "acme", model: "m" },
      principal: { kind: "user", id: "u-1" },
      slots: {
        credentials: {
          resolve: (_ref, context) => {
            seen.push(context);
            return { type: "api_key", value: "key" };
          },
        },
      },
      packages: [definePackage<any>({ name: "@acme/p", version: "1.0.0", requires: { api: 4 }, capabilities: ["credentials"], setup })],
    });
    const session = await agent.session();
    const run = session.run("go");
    await sleep(20);
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
    wake();
    await within(done, "late resolve");
    assert.equal(seen[0]?.sessionId, session.id);
    assert.deepEqual(seen[1], { package: "@acme/p" });
  });

  it("a_failed_turn_aborts_a_stream_a_timed_out_handler_left_open", async () => {
    let signal: AbortSignal | undefined;
    const provider: ModelProvider = {
      id: "mock",
      generate(request) {
        signal = request.signal;
        return silentIterator().stream;
      },
    };
    const { session } = await open(provider, {
      hooks: (hooks) =>
        hooks.on(
          "model.call",
          async (request, next) => {
            void (await next(request))[Symbol.asyncIterator]().next();
            return never();
          },
          { timeoutMs: 20 },
        ),
    });
    const result = await within(session.run("go"), "timed out run");
    assert.equal(result.status, "failed");
    assert.match(result.error?.message ?? "", /host:model\.call timed out/);
    assert.equal(signal?.aborted, true);
  });

  it("abort_ends_a_run_stuck_in_a_host_confirm", async () => {
    let asked: () => void = () => {};
    const ready = new Promise<void>((resolve) => (asked = resolve));
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              yield { type: "tool_call" as const, call: { type: "tool_call" as const, id: "c1", name: "echo", arguments: {} } };
              yield providerDone();
            },
          },
        ]),
      ],
      tools: { add: [{ name: "echo", parameters: {}, execute: () => assert.fail("must not run") }] },
      hooks: (hooks) => hooks.on("tool.call", () => ({ ask: "sure?" })),
      host: {
        ui: {
          request: () => {
            asked();
            return never();
          },
        },
      },
    });
    const session = await agent.session();
    const run = session.run("go");
    await ready;
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
    assert.match(JSON.stringify(await session.messages()), /tool_call_not_dispatched/);
  });

  it("abort_ends_a_run_stuck_in_a_compactor", async () => {
    let compacting: () => void = () => {};
    const ready = new Promise<void>((resolve) => (compacting = resolve));
    const agent = await createAgent({
      model: { provider: "mock", model: "demo" },
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              yield providerTextDelta("ok");
              yield providerDone();
            },
          },
        ]),
      ],
      compaction: { thresholdEntries: 1 },
      slots: {
        compaction: {
          name: "stuck",
          compact: () => {
            compacting();
            return never();
          },
        },
      },
    });
    const session = await agent.session();
    assert.equal((await session.run("first")).status, "completed");
    const run = session.run("go");
    await ready;
    session.abort(new Error("stop"));
    assert.equal((await within(run, "aborted run")).status, "aborted");
  });
});

describe("untilAborted", () => {
  it("passes_every_event_and_closes_the_stream_when_the_reader_stops", async () => {
    let closed = 0;
    async function* numbers() {
      try {
        yield 1;
        yield 2;
        yield 3;
      } finally {
        closed += 1;
      }
    }
    const { signal } = new AbortController();
    const seen: number[] = [];
    for await (const value of untilAborted(numbers(), signal)) seen.push(value);
    assert.deepEqual(seen, [1, 2, 3]);
    for await (const _value of untilAborted(numbers(), signal)) break;
    assert.equal(closed, 2);
  });

  it("calls_return_once_on_abort_and_keeps_one_listener", async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      added += 1;
      add(...args);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      removed += 1;
      remove(...args);
    }) as typeof signal.removeEventListener;
    const silent = silentIterator();
    const read = (async () => {
      for await (const _event of untilAborted(silent.stream, signal)) {
        // read until the abort
      }
    })();
    await silent.ready;
    for (let index = 0; index < 5; index += 1) {
      silent.emit(providerTextDelta("x"));
      await sleep(0);
    }
    assert.equal(silent.asked, 6);
    controller.abort(new Error("stop"));
    await assert.rejects(within(read, "aborted read"), /stop/);
    assert.deepEqual({ added, removed, returned: silent.returned }, { added: 1, removed: 1, returned: 1 });
  });

  it("a_failed_next_is_not_followed_by_return_and_a_text_reason_becomes_an_error", async () => {
    let returned = 0;
    const failing: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error("broken")),
        return: () => {
          returned += 1;
          return Promise.resolve({ done: true as const, value: undefined });
        },
      }),
    };
    await assert.rejects(untilAborted(failing, new AbortController().signal).next(), /broken/);
    assert.equal(returned, 0);
    const aborted = AbortSignal.abort("text");
    await assert.rejects(untilAborted(failing, aborted).next(), /Agent run aborted/);
    await assert.rejects(raceRunAbort(never(), aborted), /Agent run aborted/);
  });
});
