import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { AgentEvent, ToolCallContent, ToolCallRecord, ToolDefinition, ToolEffectKey, ToolEffectStore } from "../index.js";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createMemoryToolEffectStore,
  createSecretRedactor,
  createToolRegistry,
  dispatchToolCall,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";
import { assertToolEffectStoreConforms } from "../testing/tool-effect-store-conformance.js";
import { deriveToolEffectKey, toolEffectArgumentsHash } from "../tool-effects.js";

const ownership = { tenantId: "tenant", accountId: "account", userId: "user" };
const context = { sessionId: "session", runId: "run", toolCallId: "call" };
const call = (argumentsValue = { value: "ok" }): ToolCallContent => ({
  type: "tool_call",
  id: "call",
  name: "mutate",
  arguments: argumentsValue,
});

function effectKey(key?: string, toolCallId = "call"): ToolEffectKey {
  const base = {
    ownership,
    sessionId: "session",
    runId: "run",
    toolCallId,
    toolName: "mutate",
    argumentsHash: toolEffectArgumentsHash({ value: "ok" }),
  };
  return { ...base, key: key ?? deriveToolEffectKey(base) };
}

function mutation(execute: ToolDefinition["execute"]): ToolDefinition {
  return { name: "mutate", effect: { kind: "external_mutation", idempotency: "required" }, execute };
}

function invoke(
  store: ToolEffectStore | undefined,
  tool: ToolDefinition,
  input = call(),
  extra: Partial<Parameters<typeof dispatchToolCall>[0]> = {},
) {
  return dispatchToolCall({
    call: input,
    registry: createToolRegistry([tool]),
    context,
    ownership,
    effectStore: store,
    ...extra,
  });
}

describe("ToolEffectStore", () => {
  it("conforms against the dependency-free memory store", async () => {
    await assertToolEffectStoreConforms(() => createMemoryToolEffectStore());
  });

  it("oversized_result_is_refused_with_limit_and_claim_survives", async () => {
    await assertToolEffectStoreConforms(() => createMemoryToolEffectStore({ limits: { maxResultBytes: 1024 } }), {
      maxResultBytes: 1024,
    });
    const base = createMemoryToolEffectStore();
    const accepting: ToolEffectStore = {
      ...base,
      // Silently drops an oversized result instead of refusing it.
      complete: (input) => base.complete(JSON.stringify(input.result ?? "").length > 64 * 1024 ? { ...input, result: undefined } : input),
    };
    await assert.rejects(() => assertToolEffectStoreConforms(() => accepting), /must refuse an oversized result/);
  });

  it("expires pending safely, dispatched as unknown, and never cleans unknown", async () => {
    let now = Date.parse("2026-08-04T00:00:00.000Z");
    const store = createMemoryToolEffectStore({ now: () => now });
    const pendingKey = effectKey("prism:tool-effect:v1:pending");
    await store.begin({ ...pendingKey, claimTtlMs: 1 });
    now += 2;
    assert.equal((await store.get(pendingKey))?.status, "failed_retryable");
    assert.equal((await store.begin(pendingKey)).outcome, "acquired");

    const dispatchedKey = effectKey("prism:tool-effect:v1:dispatched", "call-dispatched");
    const begun = await store.begin({ ...dispatchedKey, claimTtlMs: 1 });
    const dispatched = await store.markDispatched({
      ...dispatchedKey,
      claimToken: begun.record.claimToken!,
      expectedVersion: begun.record.version,
    });
    now += 2;
    assert.equal((await store.get(dispatchedKey))?.status, "unknown");
    const cleanup = await store.cleanup({ ownership, before: new Date(now + 1).toISOString(), limit: 100 });
    assert.equal(cleanup.deleted, 0);
    await assert.rejects(
      () => store.markUnknown({ ...dispatchedKey, claimToken: dispatched.claimToken!, expectedVersion: dispatched.version }),
      /conflict/,
    );
  });

  it("allows only one concurrent claim and resolver CAS", async () => {
    const store = createMemoryToolEffectStore();
    const key = effectKey("prism:tool-effect:v1:concurrent");
    const claims = await Promise.all([store.begin(key), store.begin(key)]);
    assert.equal(claims.filter((claim) => claim.outcome === "acquired").length, 1);
    const acquired = claims.find((claim) => claim.outcome === "acquired")!;
    const dispatched = await store.markDispatched({
      ...key,
      claimToken: acquired.record.claimToken!,
      expectedVersion: acquired.record.version,
    });
    const unknown = await store.markUnknown({ ...key, claimToken: dispatched.claimToken!, expectedVersion: dispatched.version });
    const resolutions = await Promise.allSettled([
      store.resolveUnknown({ ...key, expectedVersion: unknown.version, status: "failed_terminal", failure: { code: "operator" } }),
      store.resolveUnknown({ ...key, expectedVersion: unknown.version, status: "failed_terminal", failure: { code: "operator" } }),
    ]);
    assert.equal(resolutions.filter((result) => result.status === "fulfilled").length, 1);
  });

  it("enforces exact claim/version/key state and bounded completed values", async () => {
    const store = createMemoryToolEffectStore();
    const key = effectKey();
    const begun = await store.begin(key);
    await assert.rejects(
      () =>
        store.markDispatched({
          ...key,
          argumentsHash: "b".repeat(64),
          claimToken: begun.record.claimToken!,
          expectedVersion: begun.record.version,
        }),
      /conflict/,
    );
    const dispatched = await store.markDispatched({ ...key, claimToken: begun.record.claimToken!, expectedVersion: begun.record.version });
    await assert.rejects(
      () =>
        store.complete({
          ...key,
          claimToken: dispatched.claimToken!,
          expectedVersion: dispatched.version,
          result: { toolCallId: "wrong", name: "mutate" },
        }),
      /conflict/,
    );
    await assert.rejects(
      () =>
        store.complete({
          ...key,
          claimToken: dispatched.claimToken!,
          expectedVersion: dispatched.version,
          result: { toolCallId: "call", name: "mutate", value: "x".repeat(70 * 1024) },
        }),
      /exceeds limits/,
    );
  });
});

describe("tool effect dispatch", () => {
  it("blocks a required effect before execute without a store", async () => {
    let calls = 0;
    const result = await invoke(
      undefined,
      mutation(() => ({ toolCallId: "call", name: "mutate", value: ++calls })),
    );
    assert.equal(result.error?.code, "ERR_PRISM_TOOL_EFFECT_REQUIRED");
    assert.equal(calls, 0);
  });

  it("derives one stable key, redacts completed replay, and ignores caller keys", async () => {
    const store = createMemoryToolEffectStore();
    let calls = 0;
    let seenKey: string | undefined;
    const tool = mutation((_args, execution) => {
      calls += 1;
      seenKey = execution.idempotencyKey;
      return { toolCallId: "call", name: "mutate", value: { secret: "token-123", calls } };
    });
    const first = await invoke(store, tool, call(), {
      redactor: createSecretRedactor(["token-123"]),
      context: { ...context, idempotencyKey: "host-or-model-key" },
    });
    const replay = await invoke(store, tool, call(), { redactor: createSecretRedactor(["token-123"]) });

    assert.match(seenKey ?? "", /^prism:tool-effect:v1:[a-f0-9]{64}$/);
    assert.equal(calls, 1);
    assert.deepEqual(first.value, { secret: "[REDACTED]", calls: 1 });
    assert.deepEqual(replay, first);
    assert.equal(JSON.stringify(replay).includes("token-123"), false);
    await invoke(store, tool, call({ value: "changed" }));
    assert.equal(calls, 2);
  });

  it("never reruns pending, dispatched, unknown, or completed-without-result calls", async () => {
    const store = createMemoryToolEffectStore();
    let calls = 0;
    const tool = mutation(() => ({ toolCallId: "call", name: "mutate", value: ++calls }));
    const first = await store.begin(effectKey());
    const pending = await invoke(store, tool);
    assert.equal(pending.error?.code, "ERR_PRISM_TOOL_EFFECT_CONFLICT");
    const dispatched = await store.markDispatched({
      ...effectKey(),
      claimToken: first.record.claimToken!,
      expectedVersion: first.record.version,
    });
    const unknown = await invoke(store, tool);
    assert.equal(unknown.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    await store.markUnknown({ ...effectKey(), claimToken: dispatched.claimToken!, expectedVersion: dispatched.version });
    const unresolved = await invoke(store, tool);
    assert.equal(unresolved.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    assert.equal(calls, 0);

    const completedKey = effectKey(undefined, "call-completed");
    const begun = await store.begin(completedKey);
    const marked = await store.markDispatched({
      ...completedKey,
      claimToken: begun.record.claimToken!,
      expectedVersion: begun.record.version,
    });
    await store.complete({ ...completedKey, claimToken: marked.claimToken!, expectedVersion: marked.version });
    const completed = await invoke(
      store,
      { ...tool, execute: () => ({ toolCallId: "call-completed", name: "mutate" }) },
      { ...call(), id: "call-completed" },
    );
    assert.equal(completed.error?.code, "ERR_PRISM_TOOL_EFFECT_COMPLETED");
    assert.equal(calls, 0);
  });

  it("turns post-dispatch throws and error results into unknown without replay", async () => {
    for (const tool of [
      mutation(() => {
        throw new Error("remote commit may have succeeded");
      }),
      mutation(() => ({ toolCallId: "call", name: "mutate", error: { message: "remote outcome failed" } })),
    ]) {
      const store = createMemoryToolEffectStore();
      const first = await invoke(store, tool);
      const duplicate = await invoke(store, tool);
      assert.equal(first.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
      assert.equal(duplicate.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    }
  });

  // Probe kernel-run/p6.ts case h: a durable tool that succeeded with a result over the store's cap.
  function deployTool(onRun: () => void): ToolDefinition {
    return {
      name: "deploy",
      effect: { kind: "external_mutation", idempotency: "optional" },
      execute: (args) => {
        onRun();
        return { toolCallId: "call", name: "deploy", value: "x".repeat(Number(args.size)) };
      },
    };
  }

  function deploy(store: ToolEffectStore, tool: ToolDefinition, size: number, id = "call", extra = {}) {
    return dispatchToolCall({
      call: { type: "tool_call", id, name: "deploy", arguments: { size } },
      registry: createToolRegistry([tool]),
      context: { ...context, toolCallId: id },
      ownership: { tenantId: "t1" },
      effectStore: store,
      ...extra,
    });
  }

  function deployKey(size: number, id = "call"): ToolEffectKey {
    const base = {
      ownership: { tenantId: "t1" },
      sessionId: "session",
      runId: "run",
      toolCallId: id,
      toolName: "deploy",
      argumentsHash: toolEffectArgumentsHash({ size }),
    };
    return { ...base, key: deriveToolEffectKey(base) };
  }

  it("large_durable_result_is_returned_and_completed", async () => {
    const store = createMemoryToolEffectStore();
    let runs = 0;
    const tool = deployTool(() => runs++);
    const events: AgentEvent[] = [];
    const rows: ToolCallRecord[] = [];
    const ledger = { appendRun() {}, appendEvent() {}, appendUsage() {}, appendToolCall: (row: ToolCallRecord) => void rows.push(row) };
    const large = await deploy(store, tool, 100_000, "call", { emit: (event: AgentEvent) => void events.push(event), ledger });
    const small = await deploy(store, tool, 10, "call-small");

    assert.equal(large.error, undefined);
    assert.equal(large.value, "x".repeat(100_000));
    assert.equal(small.value, "x".repeat(10));
    assert.equal(runs, 2);
    const record = await store.get(deployKey(100_000));
    assert.equal(record?.status, "completed");
    assert.equal(record?.result, undefined);
    const completed = events.find((event) => event.type === "tool.completed");
    assert.equal(completed?.type === "tool.completed" && completed.status, "finished");
    assert.deepEqual(
      rows.map((row) => row.status),
      ["started", "finished"],
    );
  });

  it("large_durable_result_replay_reports_completed_without_result", async () => {
    const store = createMemoryToolEffectStore();
    let runs = 0;
    const tool = deployTool(() => runs++);
    await deploy(store, tool, 100_000);
    const replay = await deploy(store, tool, 100_000);
    assert.equal(replay.error?.code, "ERR_PRISM_TOOL_EFFECT_COMPLETED");
    assert.equal(replay.error?.message, "tool effect already completed without replayable result");
    assert.equal(runs, 1);
  });

  it("store_failure_other_than_limit_stays_unknown", async () => {
    const base = createMemoryToolEffectStore();
    const store: ToolEffectStore = {
      ...base,
      complete: async () => {
        throw new Error("connection dropped");
      },
    };
    const result = await deploy(
      store,
      deployTool(() => {}),
      100_000,
    );
    assert.equal(result.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    assert.equal((await base.get(deployKey(100_000)))?.status, "unknown");
  });

  it("second_complete_failure_stays_unknown", async () => {
    const base = createMemoryToolEffectStore();
    let completes = 0;
    const store: ToolEffectStore = {
      ...base,
      complete: async (input) => {
        completes += 1;
        if (input.result === undefined) throw new Error("connection dropped");
        return base.complete(input);
      },
    };
    const result = await deploy(
      store,
      deployTool(() => {}),
      100_000,
    );
    assert.equal(completes, 2);
    assert.equal(result.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    assert.equal((await base.get(deployKey(100_000)))?.status, "unknown");
  });

  it("durable_result_with_foreign_call_id_is_normalized", async () => {
    const store = createMemoryToolEffectStore();
    const tool = mutation(() => ({ toolCallId: "other", name: "elsewhere", value: "done" }));
    const first = await invoke(store, tool);
    assert.equal(first.error, undefined);
    assert.equal(first.toolCallId, "call");
    assert.equal(first.name, "mutate");
    assert.equal(first.value, "done");
    assert.equal((await store.get(effectKey()))?.result?.toolCallId, "call");
    // The same oversized foreign-id result reaches the size fallback instead of a conflict.
    const large = mutation(() => ({ toolCallId: "other", name: "mutate", value: "x".repeat(70 * 1024) }));
    const second = await invoke(createMemoryToolEffectStore(), large);
    assert.equal(second.error, undefined);
    assert.equal(second.toolCallId, "call");
  });

  it("treats an uncertain dispatched transition as unknown", async () => {
    const base = createMemoryToolEffectStore();
    const store: ToolEffectStore = {
      ...base,
      markDispatched: async (input) => {
        await base.markDispatched(input);
        throw new Error("connection dropped");
      },
    };
    let calls = 0;
    const tool = mutation(() => ({ toolCallId: "call", name: "mutate", value: ++calls }));
    const first = await invoke(store, tool);
    const duplicate = await invoke(store, tool);
    assert.equal(first.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    assert.equal(duplicate.error?.code, "ERR_PRISM_TOOL_EFFECT_UNKNOWN");
    assert.equal(calls, 0);
  });

  it("releases a pre-execute durable suspension as retryable before resumption", async () => {
    const store = createMemoryToolEffectStore();
    let calls = 0;
    const tool = mutation(() => ({ toolCallId: "call", name: "mutate", value: ++calls }));
    await assert.rejects(
      () =>
        invoke(store, tool, call(), {
          beforeExecute: () => {
            throw Object.assign(new Error("pause"), { code: "ERR_PRISM_AGENT_RUN_SUSPENDED" });
          },
        }),
      /pause/,
    );
    const resumed = await invoke(store, tool);
    assert.equal(resumed.error, undefined);
    assert.equal(calls, 1);
  });

  it("keeps optional effects unmanaged without a store and observations keyless", async () => {
    let optionalCalls = 0;
    let optionalKey: string | undefined;
    const optional: ToolDefinition = {
      name: "mutate",
      effect: { kind: "local_mutation", idempotency: "optional" },
      execute: (_args, execution) => {
        optionalCalls += 1;
        optionalKey = execution.idempotencyKey;
        return { toolCallId: "call", name: "mutate" };
      },
    };
    await invoke(undefined, optional);
    await invoke(undefined, optional);
    assert.equal(optionalCalls, 2);
    assert.match(optionalKey ?? "", /^prism:tool-effect:v1:/);

    let observationKey: string | undefined = "not-cleared";
    const observation: ToolDefinition = {
      name: "mutate",
      effect: { kind: "none", idempotency: "none" },
      execute: (_args, execution) => {
        observationKey = execution.idempotencyKey;
        return { toolCallId: "call", name: "mutate" };
      },
    };
    await invoke(undefined, observation);
    assert.equal(observationKey, undefined);
  });

  it("keeps no-effect and tool-managed tools on their legacy/specialized paths", async () => {
    let legacyCalls = 0;
    const legacy: ToolDefinition = {
      name: "mutate",
      execute: () => {
        legacyCalls += 1;
        throw new Error("legacy failure");
      },
    };
    const legacyResult = await invoke(undefined, legacy);
    assert.equal(legacyResult.error?.message, "legacy failure");
    assert.equal(legacyCalls, 1);

    let managedKey: string | undefined;
    const managed: ToolDefinition = {
      name: "mutate",
      effect: { kind: "external_mutation", idempotency: "tool_managed" },
      execute: (_args, execution) => {
        managedKey = execution.idempotencyKey;
        return { toolCallId: "call", name: "mutate" };
      },
    };
    const managedResult = await invoke(undefined, managed);
    assert.equal(managedResult.error, undefined);
    assert.match(managedKey ?? "", /^prism:tool-effect:v1:/);
  });

  it("keeps explicit unsupported effects executable without durable ownership", async () => {
    let calls = 0;
    const unsupported: ToolDefinition = {
      name: "mutate",
      effect: { kind: "external_mutation", idempotency: "unsupported" },
      execute: (_args, execution) => {
        calls += 1;
        assert.equal(execution.idempotencyKey, undefined);
        return { toolCallId: execution.toolCallId, name: "mutate" };
      },
    };
    const result = await dispatchToolCall({
      call: call(),
      registry: createToolRegistry([unsupported]),
      context: { sessionId: "session", runId: "run", toolCallId: "call" },
    });
    assert.equal(result.error, undefined);
    assert.equal(calls, 1);
  });

  it("uses an agent-configured store after durable approval without opening a safe replay window", async () => {
    const store = createMemoryToolEffectStore();
    let calls = 0;
    let turns = 0;
    const agent = await createAgent({
      hooks: askEveryTool(),
      id: "effect-durable",
      model: { provider: "mock", model: "test" },
      ownership,
      slots: { store: createMemorySessionStore() },
      effectStore: store,
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turns += 1;
              if (turns === 1) {
                yield { type: "tool_call" as const, call: toolCallContent("call", "mutate", { value: "ok" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("done");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: { add: [mutation(() => ({ toolCallId: "call", name: "mutate", value: ++calls }))] },
    });
    const session = await agent.session({ id: "effect-durable-session", create: true });
    const suspended = await session.run("go");
    assert.equal(suspended.status, "suspended");
    assert.equal(calls, 0);
    for await (const _event of session.resume(
      suspended.pending!.map((pending) => ({ approvalId: pending.approvalId, outcome: "allow_once" as const })),
    )) {
      // drain: the resumed leg executes the gated tool exactly once
    }
    assert.equal(calls, 1);
  });

  it("runs dynamic classifiers only after normal validation", async () => {
    let classified = 0;
    let executed = 0;
    const tool: ToolDefinition = {
      name: "mutate",
      effect: (_args, effectContext) => {
        classified += 1;
        assert.equal(effectContext.principal, undefined);
        assert.equal(effectContext.idempotencyKey, undefined);
        return { kind: "none", idempotency: "none" };
      },
      execute: () => ({ toolCallId: "call", name: "mutate", value: ++executed }),
    };
    const invalid = await invoke(undefined, tool, call(), { validate: () => "invalid" });
    assert.equal(invalid.error?.message, "invalid");
    assert.equal(classified, 0);
    assert.equal(executed, 0);
  });
});
