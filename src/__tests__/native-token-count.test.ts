import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentConfig,
  type AgentEvent,
  type ContextMeter,
  type CredentialContext,
  createAgent,
  definePackage,
  type ModelConfig,
  type ModelProvider,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  type RunOptions,
  type RunResult,
  type Session,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

/** The input cap is 10,000 - 1,000 - the 1,024 reserve = 7,976 tokens. */
const LIMITS = { contextWindow: 10_000, maxOutputTokens: 1_000 };
const MODEL: ModelConfig = { provider: "mock", model: "demo", limits: LIMITS };
const OVER = 9_000;

type Count = NonNullable<ModelProvider["countTokens"]>;

interface Fixture {
  /** `"count"` and `"generate"`, in the order the provider was called. */
  readonly calls: string[];
  readonly counted: ProviderRequest[];
  readonly sent: ProviderRequest[];
  readonly provider: ModelProvider;
}

const reply = (usage = true): readonly ProviderEvent[] => [
  providerTextDelta("ok"),
  usage ? providerDone({ inputTokens: 100, outputTokens: 5 }) : providerDone(),
];

/** A provider whose n-th count is `counts[n]` (the last repeats); a function answers the count itself. */
function counting(
  counts: readonly (number | Count)[],
  options: {
    readonly id?: string;
    readonly events?: (request: ProviderRequest, index: number) => readonly ProviderEvent[];
    readonly models?: readonly ModelConfig[];
  } = {},
): Fixture {
  const calls: string[] = [];
  const counted: ProviderRequest[] = [];
  const sent: ProviderRequest[] = [];
  return {
    calls,
    counted,
    sent,
    provider: {
      id: options.id ?? "mock",
      countTokens(request) {
        calls.push("count");
        counted.push(request);
        const next = counts[Math.min(counted.length, counts.length) - 1]!;
        return typeof next === "function" ? next(request) : Promise.resolve({ inputTokens: next });
      },
      async *generate(request) {
        calls.push("generate");
        sent.push(request);
        yield* options.events?.(request, sent.length - 1) ?? reply();
      },
      ...(options.models ? { models: async () => options.models! } : {}),
    },
  };
}

async function open(
  provider: ModelProvider | readonly ModelProvider[],
  config: Partial<AgentConfig> = {},
): Promise<{ readonly session: Session; readonly events: AgentEvent[]; readonly notes: () => readonly string[] }> {
  const agent = await createAgent({
    model: MODEL,
    packages: [providerPackage("test-provider", Array.isArray(provider) ? provider : [provider as ModelProvider])],
    compaction: { keepRecentEntries: 1 },
    models: { countTokens: "native" },
    ...config,
  });
  const session = await agent.session();
  const events: AgentEvent[] = [];
  return { session, events, notes: () => agent.inspect().statusNotes.map((note) => note.message) };
}

async function run(session: Session, events: AgentEvent[], options: RunOptions = {}): Promise<RunResult> {
  const done = (async () => {
    for await (const event of session.subscribe()) events.push(event);
  })();
  const result = await session.run("a request", options);
  await done;
  return result;
}

const compactions = (events: readonly AgentEvent[]) => events.filter((event) => event.type === "compaction.completed");

describe("native token count: the input cap", () => {
  it("native_count_drives_the_input_cap_when_enabled", async () => {
    const { provider, calls, sent } = counting([OVER, 500]);
    const { session, events } = await open(provider);
    const result = await run(session, events);
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, ["count", "count", "generate"], "the first request is stopped, the compacted one is counted and sent");
    assert.equal(sent.length, 1);
    const completed = compactions(events);
    assert.equal(completed.length, 1);
    assert.equal((completed[0] as { trigger?: string }).trigger, "overflow");
    const stopped = events.find((event) => event.type === "turn.completed" && event.error);
    assert.ok(stopped?.type === "turn.completed");
    assert.equal(stopped.error?.failureClass, "context_overflow");
    assert.match(stopped.error?.message ?? "", /9,000/);
    assert.match(stopped.error?.message ?? "", /7,976/);
    assert.equal(stopped.usage, undefined, "a request that was not sent has no usage");
  });

  it("string_ref_takes_the_cap_from_the_provider_catalog", async () => {
    const { provider, calls } = counting([OVER, 500], { models: [MODEL] });
    const { session, events } = await open(provider, { model: "mock/demo" });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, ["count", "count", "generate"]);
  });

  it("the_request_after_compaction_is_sent_even_when_its_count_is_over_the_cap", async () => {
    const { provider, calls } = counting([OVER]);
    const { session, events } = await open(provider);
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, ["count", "count", "generate"]);
    assert.equal(compactions(events).length, 1);
  });

  it("a_failed_compaction_sends_the_original_request", async () => {
    const { provider, calls, counted, sent } = counting([OVER]);
    const { session, events } = await open(provider, {
      slots: { compaction: { name: "broken", compact: () => Promise.reject(new Error("no summary")) } } as never,
    });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, ["count", "count", "generate"]);
    assert.deepEqual(sent[0]!.messages, counted[0]!.messages);
    const [failed] = compactions(events);
    assert.match((failed as { error?: { message: string } }).error?.message ?? "", /no summary/, "the started compaction is closed");
  });

  it("a_stopped_send_does_not_use_up_a_provider_attempt", async () => {
    const { provider } = counting([OVER]);
    const { session, events } = await open(provider);
    const result = await run(session, events, { limits: { maxTurns: 1, maxProviderAttempts: 1 } });
    assert.equal(result.status, "completed");
  });

  it("a_retry_of_a_sent_request_is_not_stopped", async () => {
    const down = { name: "E", message: "down", failureClass: "transient" as const };
    const { provider, calls } = counting([1, OVER], {
      events: (_request, index) => (index === 0 ? [{ type: "error", error: down }] : reply()),
    });
    const { session, events } = await open(provider, { retry: { maxAttempts: 2, baseDelayMs: 0 } });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, ["count", "generate", "count", "generate"]);
  });

  it("a_soft_steer_during_the_send_after_compaction_starts_the_next_turn", async () => {
    const { provider, sent } = counting([OVER, 500], {
      events: (_request, index) => {
        if (index === 0) session.steer("change of plan", { softInterrupt: true });
        return reply();
      },
    });
    const { session, events } = await open(provider);
    assert.equal((await run(session, events)).status, "completed");
    assert.match(JSON.stringify(sent.at(-1)!.messages), /change of plan/);
  });

  it("a_real_rejection_after_a_stopped_send_ends_the_run_as_context_overflow", async () => {
    const error = { name: "ProviderHttpError", message: "prompt is too long", code: 400, failureClass: "context_overflow" as const };
    const { provider, calls } = counting([OVER], { events: () => [{ type: "error", error }] });
    const { session, events } = await open(provider);
    const result = await run(session, events);
    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "context_overflow");
    assert.deepEqual(calls, ["count", "count", "generate"], "one compaction, one send, no loop");
  });

  it("a_session_that_stays_over_the_cap_is_compacted_once_until_it_grows", async () => {
    const { provider, calls } = counting([OVER, OVER, OVER, OVER + 1_000, OVER + 3_000, 500]);
    const { session, events } = await open(provider);
    for (let index = 0; index < 4; index += 1) assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls.join(" "), "count count generate count generate count generate count count generate");
    assert.equal(compactions(events).length, 2, "one at first, one after the count grew by a quarter of the cap");
    const codes = events.flatMap((event) => (event.type === "turn.completed" && event.error ? [event.error.code] : []));
    assert.deepEqual(codes, ["request_not_sent", "request_not_sent"]);
  });

  it("a_branch_that_just_compacted_is_not_compacted_again", async () => {
    const { provider, calls } = counting([1, OVER]);
    const { session, events } = await open(provider, { compaction: { thresholdEntries: 2, keepRecentEntries: 1 } });
    await run(session, events);
    await run(session, events);
    assert.deepEqual(calls, ["count", "generate", "count", "generate"]);
    assert.deepEqual(
      compactions(events).map((event) => (event as { trigger?: string }).trigger),
      ["auto"],
    );
  });

  it("compaction_false_only_meters", async () => {
    for (const [config, options] of [
      [{ compaction: false }, {}],
      [{}, { compaction: false }],
    ] as const) {
      const { provider, calls } = counting([OVER]);
      const { session, events } = await open(provider, config);
      assert.equal((await run(session, events, options)).status, "completed");
      assert.deepEqual(calls, ["count", "generate"]);
      assert.equal(compactions(events).length, 0);
    }
  });

  it("no_resolvable_cap_only_meters", async () => {
    const { provider, calls } = counting([OVER]);
    const { session, events } = await open(provider, { model: "mock/unlisted" });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, ["count", "generate"]);
  });
});

describe("native token count: fallback to the estimate", () => {
  it("estimate_mode_makes_no_count_request", async () => {
    for (const models of [undefined, {}, { countTokens: "estimate" }] as const) {
      const { provider, calls } = counting([OVER]);
      const { session, events } = await open(provider, { models });
      assert.equal((await run(session, events)).status, "completed");
      assert.deepEqual(calls, ["generate"]);
    }
  });

  it("count_failure_falls_back_to_the_estimate", async () => {
    let meter: ContextMeter | undefined;
    const { provider, calls } = counting([() => Promise.reject(new Error("401 sk-secret-in-a-body"))], {
      events: () => {
        meter = session.contextMeter();
        return reply();
      },
    });
    const { session, events, notes } = await open(provider);
    assert.equal((await run(session, events)).status, "completed");
    await run(session, events);
    assert.deepEqual(calls, ["count", "generate", "count", "generate"]);
    assert.equal(meter?.source, "estimated");
    assert.ok(meter!.inputTokens > 0 && meter!.inputTokens < 100, "the request's estimate, not the last turn's report");
    const countNotes = notes().filter((message) => message.includes("token count"));
    assert.equal(countNotes.length, 1, "one note per agent");
    assert.match(countNotes[0]!, /mock/);
    assert.doesNotMatch(countNotes[0]!, /sk-secret/);
  });

  it("a_provider_without_countTokens_uses_the_estimate", async () => {
    const { provider } = counting([1]);
    const { session, events, notes } = await open({ id: "mock", generate: provider.generate });
    assert.equal((await run(session, events)).status, "completed");
    assert.equal(notes().filter((message) => message.includes("token count")).length, 1);
  });

  it("an_unusable_count_falls_back", async () => {
    for (const bad of [-1, 1.5, Number.NaN, "9000" as never]) {
      let meter: ContextMeter | undefined;
      const { provider } = counting([bad], {
        events: () => {
          meter = session.contextMeter();
          return reply();
        },
      });
      const { session, events } = await open(provider);
      assert.equal((await run(session, events)).status, "completed");
      assert.equal(meter?.source, "estimated", String(bad));
    }
  });

  it("a_slow_count_falls_back_within_countTimeoutMs", async () => {
    const { provider, calls, counted } = counting([() => new Promise(() => undefined)]);
    const { session, events } = await open(provider, { models: { countTokens: "native", countTimeoutMs: 20 } });
    const startedAt = performance.now();
    assert.equal((await run(session, events)).status, "completed");
    assert.ok(performance.now() - startedAt < 1_500, "the default 2,000 ms did not apply");
    assert.deepEqual(calls, ["count", "generate"]);
    assert.equal(counted[0]!.signal?.aborted, true, "the provider was told to stop");
  });

  it("aborting_during_a_count_aborts_the_run", async () => {
    const abort = new AbortController();
    const { provider, calls } = counting([
      () => {
        queueMicrotask(() => abort.abort(new Error("stop")));
        return new Promise(() => undefined);
      },
    ]);
    const { session, events } = await open(provider);
    const result = await run(session, events, { signal: abort.signal });
    assert.equal(result.status, "aborted");
    assert.deepEqual(calls, ["count"], "nothing was sent");
  });
});

describe("native token count: the meter and usage", () => {
  it("a_count_is_the_reported_meter_reading_while_the_request_is_in_flight", async () => {
    let meter: ContextMeter | undefined;
    const { provider } = counting([4_321], {
      events: () => {
        meter = session.contextMeter();
        return reply();
      },
    });
    const { session, events } = await open(provider);
    await run(session, events);
    assert.equal(meter?.inputTokens, 4_321);
    assert.equal(meter?.source, "reported");
    assert.equal(session.contextMeter().inputTokens, 100, "the turn's own usage replaces it");
  });

  it("a_turn_without_usage_records_the_count_as_a_high_confidence_estimate", async () => {
    const { provider } = counting([4_321], { events: () => reply(false) });
    const cost = { input: 1, output: 1, currency: "USD", unit: "per_million_tokens" as const };
    const { session, events } = await open(provider, { costCatalog: { get: async () => cost } });
    const result = await run(session, events);
    const completed = events.find((event) => event.type === "turn.completed");
    assert.ok(completed?.type === "turn.completed");
    assert.deepEqual(completed.usage, { inputTokens: 4_321, estimated: true, confidence: "high" }, "never priced");
    assert.equal(result.usage?.inputTokens, 4_321);
    assert.equal(session.contextMeter().source, "reported");
  });

  it("usageEstimation_off_keeps_missing_usage_absent", async () => {
    const { provider } = counting([4_321], { events: () => reply(false) });
    const { session, events } = await open(provider, { usageEstimation: "off" });
    assert.equal((await run(session, events)).usage, undefined);
  });
});

describe("native token count: governance", () => {
  it("a_throwing_model_request_handler_prevents_the_count", async () => {
    const { provider, calls } = counting([1]);
    const { session, events } = await open(provider, {
      hooks: (hooks) =>
        hooks.on("model.request", () => {
          throw new Error("denied");
        }),
    });
    assert.equal((await run(session, events)).status, "failed");
    assert.deepEqual(calls, []);
  });

  it("the_count_sees_the_rewritten_and_redacted_request", async () => {
    const { provider, counted, sent } = counting([1]);
    const { session, events } = await open(provider, {
      redactor: { redact: (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll("hunter2", "[gone]")) } as never,
      hooks: (hooks) =>
        hooks.on("model.request", (request) => ({
          ...request,
          messages: [...request.messages, { role: "user", content: [{ type: "text", text: "added hunter2" }] }],
        })),
    });
    assert.equal((await run(session, events)).status, "completed");
    const text = JSON.stringify(counted[0]!.messages);
    assert.match(text, /added \[gone\]/);
    assert.doesNotMatch(text, /hunter2/);
    assert.deepEqual(counted[0]!.messages, sent[0]!.messages);
  });

  it("a_model_call_handler_that_answers_alone_makes_no_count_request", async () => {
    const { provider, calls } = counting([OVER]);
    const { session, events } = await open(provider, {
      hooks: (hooks) =>
        hooks.on("model.call", async () =>
          (async function* () {
            yield* reply();
          })(),
        ),
    });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(calls, []);
  });

  it("a_handler_that_picks_another_model_counts_with_that_provider", async () => {
    const first = counting([OVER]);
    const second = counting([OVER], { id: "other" });
    const { session, events } = await open([first.provider, second.provider], {
      hooks: (hooks) =>
        hooks.on("model.call", async (request, _next, context: any) =>
          context.call({ ...request, model: { provider: "other", model: "big", limits: { contextWindow: 1_000_000 } } }),
        ),
    });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(first.calls, []);
    assert.deepEqual(second.calls, ["count", "generate"], "the other model's cap applies");
  });

  it("a_fallback_after_a_real_send_is_not_stopped_by_its_count", async () => {
    const failing = counting([1], { events: () => [{ type: "error", error: { name: "E", message: "down", failureClass: "transient" } }] });
    const small = counting([OVER], { id: "small" });
    const { session, events } = await open([failing.provider, small.provider], {
      hooks: (hooks) =>
        hooks.on("model.call", async (request, next, context: any) =>
          (async function* () {
            for await (const event of await next(request)) if (event.type !== "error") yield event;
            yield* context.call({ ...request, model: { ...MODEL, provider: "small" } });
          })(),
        ),
    });
    assert.equal((await run(session, events)).status, "completed");
    assert.deepEqual(small.calls, ["count", "generate"]);
    assert.equal(compactions(events).length, 0);
  });

  it("the_count_resolves_credentials_as_the_same_caller_and_the_token_ends_with_it", async () => {
    const seen: CredentialContext[] = [];
    let kept: ProviderRequest | undefined;
    let creds: { resolve(ref: string, request?: ProviderRequest): Promise<unknown> } = undefined as never;
    const provider: ModelProvider = {
      id: "mock",
      async countTokens(request) {
        kept = request;
        await creds.resolve("env:COUNT", request);
        return { inputTokens: 1 };
      },
      async *generate(request) {
        await creds.resolve("env:KEPT", kept);
        await creds.resolve("env:SEND", request);
        yield* reply();
      },
    };
    const principal = { kind: "user", id: "u-1" } as const;
    const { session, events } = await open([], {
      principal,
      slots: {
        credentials: {
          resolve: (_ref: string, ctx: CredentialContext) => {
            seen.push(ctx);
            return { type: "api_key", value: "key" };
          },
          store: () => undefined,
          delete: () => undefined,
        },
      } as never,
      packages: [
        definePackage<any>({
          name: "@acme/provider",
          version: "1.0.0",
          requires: { api: 3 },
          capabilities: ["credentials"],
          setup: ({ providers, credentials }: any) => {
            creds = credentials;
            providers.register(provider);
          },
        }),
      ],
    });
    assert.equal((await run(session, events)).status, "completed");
    const [count, replayed, send] = seen.map(({ sessionId, principal: who }) => ({ sessionId, principal: who }));
    assert.deepEqual(count, { sessionId: session.id, principal });
    assert.deepEqual(send, count);
    assert.deepEqual(replayed, { sessionId: undefined, principal: undefined });
  });

  it("a_stop_during_the_count_bills_nothing", async () => {
    const { provider, calls } = counting([
      () => {
        session.steer("new plan", { softInterrupt: true });
        return new Promise(() => undefined);
      },
      10,
    ]);
    const { session, events } = await open(provider);
    const result = await run(session, events, { limits: { maxCost: { amount: 1, currency: "USD", unpriced: "warn" } } });
    assert.equal(result.status, "completed");
    assert.deepEqual(calls, ["count", "count", "generate"]);
    const [stopped] = events.filter((event) => event.type === "turn.completed");
    assert.equal(stopped?.type === "turn.completed" ? stopped.usage : null, undefined);
    assert.equal(result.usage?.inputTokens, 100);
  });
});
