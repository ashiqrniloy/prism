import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createSecretRedactor, type JsonObject } from "@arnilo/prism";
import { prepareCheckpointRecord } from "../checkpoint-core.js";
import {
  type CheckpointRecord,
  type CheckpointStore,
  createMemoryWorkflowCheckpoints,
  createWorkflowCheckpoints,
  defineWorkflow,
  fanOut,
  functionNode,
  gateNode,
  loopNode,
  resumeWorkflow,
  runWorkflow,
  suspend,
  type WorkflowCheckpointAdapter,
  type WorkflowCheckpointValue,
  type WorkflowNodeDefinition,
} from "../index.js";
import { sampleValue } from "../testing.js";
import { measureJsonBytes, stableStringify } from "../util.js";

/**
 * Minimal in-memory CheckpointStore that stores records without extra store-side
 * JSON.stringify passes so tests measure only the workflow engine + checkpoint-core serialization.
 */
function createRawMapCheckpointStore(): {
  readonly store: CheckpointStore;
  readonly savedValues: WorkflowCheckpointValue[];
} {
  const records = new Map<string, CheckpointRecord>();
  const savedValues: WorkflowCheckpointValue[] = [];
  const keyOf = (ns: string, key: string) => `${ns}\0${key}`;

  const store: CheckpointStore = {
    async saveCheckpoint(input) {
      const now = new Date().toISOString();
      const id = keyOf(input.namespace, input.key);
      const existing = records.get(id);
      const record: CheckpointRecord = {
        namespace: input.namespace,
        key: input.key,
        version: input.version,
        ...(input.fencingToken === undefined ? {} : { fencingToken: input.fencingToken }),
        value: input.value,
        ...(input.category === undefined ? {} : { category: input.category }),
        ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
        ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
        ...(input.userId === undefined ? {} : { userId: input.userId }),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      records.set(id, record);
      if (input.namespace === "prism.workflow") {
        savedValues.push(input.value as WorkflowCheckpointValue);
      }
      return record;
    },
    async loadCheckpoint(input) {
      return records.get(keyOf(input.namespace, input.key)) ?? null;
    },
    async listCheckpoints() {
      return { items: [...records.values()] };
    },
    async deleteCheckpoint(input) {
      return records.delete(keyOf(input.namespace, input.key));
    },
  };

  return { store, savedValues };
}

async function measureSerializedBytes<T>(fn: () => Promise<T>): Promise<{ result: T; bytes: number; calls: number }> {
  const original = JSON.stringify;
  let bytes = 0;
  let calls = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const out = original(...args);
    if (typeof out === "string") {
      bytes += Buffer.byteLength(out, "utf8");
      calls += 1;
    }
    return out;
  }) as typeof JSON.stringify;
  try {
    const result = await fn();
    return { result, bytes, calls };
  } finally {
    JSON.stringify = original;
  }
}

function buildChainDag(count: number, payloadBytes: number) {
  const nodes: Record<string, WorkflowNodeDefinition> = {};
  const edges: [string, string][] = [];
  const payload = "x".repeat(payloadBytes);
  for (let i = 0; i < count; i += 1) {
    const id = `n${String(i).padStart(3, "0")}`;
    nodes[id] = functionNode({
      execute: () => ({ index: i, payload }),
    });
    if (i > 0) {
      edges.push([`n${String(i - 1).padStart(3, "0")}`, id]);
    }
  }
  return defineWorkflow({
    id: `chain-${count}`,
    revision: "1",
    nodes,
    edges,
  });
}

function normalizeTimestamps(value: WorkflowCheckpointValue): WorkflowCheckpointValue {
  return {
    ...value,
    createdAt: "<ts>",
    updatedAt: "<ts>",
    ...(value.suspension ? { suspension: { ...value.suspension, requestedAt: "<ts>" } } : {}),
    ...(value.suspensions
      ? {
          suspensions: Object.fromEntries(Object.entries(value.suspensions).map(([k, v]) => [k, { ...v, requestedAt: "<ts>" }])),
        }
      : {}),
    ...(value.resume ? { resume: { ...value.resume, resumedAt: "<ts>" } } : {}),
  };
}

it("stable_stringify_keeps_a_key_named_proto", () => {
  assert.equal(stableStringify(JSON.parse('{"b":1,"__proto__":{"z":1,"a":2}}')), '{"__proto__":{"a":2,"z":1},"b":1}');
});

describe("workflow checkpoint cost (plan 260 Task 6)", () => {
  it("checkpoint_bytes_serialized_grow_linearly", async () => {
    const payloadBytes = 16 * 1024;
    const runSize = async (nodeCount: number) => {
      const { store } = createRawMapCheckpointStore();
      const checkpoints = createWorkflowCheckpoints({
        store,
        maxCheckpointBytes: 16 * 1024 * 1024,
        maxNodeOutputBytes: 4 * 1024 * 1024,
      });
      const wf = buildChainDag(nodeCount, payloadBytes);
      const { result, bytes } = await measureSerializedBytes(() =>
        runWorkflow(wf, { seed: nodeCount }, { checkpoints, runId: `run-${nodeCount}` }),
      );
      assert.equal(result.status, "succeeded");
      assert.equal(Object.keys(result.outputs).length, nodeCount);
      return bytes;
    };

    const bytes50 = await runSize(50);
    const bytes200 = await runSize(200);

    // 4x node count should scale ~4x (linear), not ~16x (quadratic).
    const ratio = bytes200 / bytes50;
    assert.ok(
      ratio < 5.5,
      `expected linear scaling (~4x for 50 -> 200 nodes), got ${ratio.toFixed(2)}x (50: ${bytes50} B, 200: ${bytes200} B)`,
    );
    // Each 16 KB output should be serialized roughly once, not once per subsequent checkpoint.
    const upperBound = 200 * payloadBytes * 2.5;
    assert.ok(bytes200 < upperBound, `expected < ${upperBound} B serialized for 200 x 16 KB DAG, got ${bytes200} B`);
  });

  it("state_history_is_serialized_once_and_not_recloned_across_checkpoints", async () => {
    const chunk = "s".repeat(8 * 1024);
    const nodes: Record<string, WorkflowNodeDefinition> = {};
    const edges: [string, string][] = [];
    // First 10 nodes update state; next 40 nodes do not change state.
    for (let i = 0; i < 50; i += 1) {
      const id = `s${String(i).padStart(2, "0")}`;
      nodes[id] = functionNode({
        execute: async (ctx) => {
          if (i < 10) {
            await ctx.updateState({ step: i, blob: `${i}:${chunk}` });
          }
          return i;
        },
      });
      if (i > 0) edges.push([`s${String(i - 1).padStart(2, "0")}`, id]);
    }
    const wf = defineWorkflow({
      id: "state-history-cost",
      revision: "1",
      nodes,
      edges,
      state: { initial: { step: -1, blob: chunk } },
    });
    const { store, savedValues } = createRawMapCheckpointStore();
    const checkpoints = createWorkflowCheckpoints({
      store,
      maxCheckpointBytes: 16 * 1024 * 1024,
    });

    const { result, bytes } = await measureSerializedBytes(() => runWorkflow(wf, null, { checkpoints, runId: "state-cost-run" }));
    assert.equal(result.status, "succeeded");
    assert.equal(Object.keys(savedValues.at(-1)?.stateHistory ?? {}).length, 11);

    // 11 versions * ~8 KB = ~88 KB. Quadratic re-serialization across ~100 checkpoints would exceed 8 MB.
    assert.ok(bytes < 512 * 1024, `expected state history serialized once (< 512 KB), got ${bytes} B`);

    // Unchanged stateHistory versions must reuse the same object across consecutive checkpoints (no per-checkpoint cloning).
    const afterLastStateUpdate = savedValues.slice(-20);
    const firstHist = afterLastStateUpdate[0]?.stateHistory;
    assert.ok(firstHist);
    for (const checkpoint of afterLastStateUpdate.slice(1)) {
      assert.equal(checkpoint.stateHistory, firstHist);
      assert.equal(checkpoint.stateHistory?.["0"], firstHist["0"]);
      assert.equal(checkpoint.stateHistory?.["10"], firstHist["10"]);
    }
  });

  it("checkpoint_value_unchanged_by_part_cache", async () => {
    // 1) Golden check against checkpoint-conformance sampleValue fixture via uncached prepareCheckpointRecord
    const fixture = sampleValue({
      workflowInput: { z: 1, a: 2 },
      state: { count: 2, nested: { b: "two", a: "one" } },
      stateVersion: 2,
      stateHistory: {
        "0": { count: 0 },
        "1": { count: 1 },
        "2": { count: 2, nested: { b: "two", a: "one" } },
      },
      metadata: { env: "test" },
    });
    const uncachedPrepared = prepareCheckpointRecord(
      { workflowId: "wf", runId: "run1", version: 1, value: fixture },
      { maxCheckpointBytes: 1024 * 1024, maxNodeOutputBytes: 1024 * 1024 },
    );
    assert.equal(stableStringify(normalizeTimestamps(uncachedPrepared.value)), stableStringify(normalizeTimestamps(fixture)));

    // 2) Full workflow run: DAG with state updates, unsorted-key outputs, loop node, suspend + resume
    const wf = defineWorkflow({
      id: "golden-wf",
      revision: "1",
      state: { initial: { z: 0, a: "init" } },
      nodes: {
        start: functionNode({
          execute: async (ctx) => {
            await ctx.updateState({ z: 1, a: "after-start" });
            return { zKey: "last", aKey: "first", nested: { b: 2, a: 1 } };
          },
        }),
        iter: loopNode({
          execute: async (ctx) => {
            await ctx.updateState({ z: ctx.iteration + 2 });
            return { step: ctx.iteration, tag: `t${ctx.iteration}` };
          },
          until: (ctx) => ctx.iteration >= 1,
          maxIterations: 4,
        }),
        review: functionNode({
          execute: (ctx) => {
            if (!ctx.resume) return suspend({ reason: "approve-me", data: { check: true } });
            return { approved: ctx.resume.input, prev: ctx.upstream.iter };
          },
        }),
      },
      edges: [
        ["start", "iter"],
        ["iter", "review"],
      ],
    });

    const { store, savedValues } = createRawMapCheckpointStore();
    const checkpoints = createWorkflowCheckpoints({
      store,
      maxCheckpointBytes: 1024 * 1024,
    });

    const suspended = await runWorkflow(
      wf,
      { b: 2, a: 1 },
      {
        checkpoints,
        runId: "golden-run",
        metadata: { trace: "abc" },
      },
    );
    assert.equal(suspended.status, "suspended");

    const resumed = await resumeWorkflow(
      wf,
      { runId: "golden-run" },
      {
        checkpoints,
        resume: { decision: "approve", input: { ok: true }, expectedVersion: suspended.version },
      },
    );
    assert.equal(resumed.status, "succeeded");
    assert.ok(savedValues.length >= 4);

    // Every saved checkpoint value must be byte-identical to running uncached prepareCheckpointRecord on a detached clone,
    // and its exact byte size must enforce maxCheckpointBytes to the single byte.
    for (const saved of savedValues) {
      const detached = structuredClone(saved);
      const exactBytes = measureJsonBytes(detached);
      const reference = prepareCheckpointRecord(
        {
          workflowId: wf.id,
          runId: "golden-run",
          version: 1,
          value: detached,
        },
        { maxCheckpointBytes: exactBytes, maxNodeOutputBytes: 4 * 1024 * 1024 },
      );
      assert.equal(stableStringify(normalizeTimestamps(saved)), stableStringify(normalizeTimestamps(reference.value)));
      // Verify exact byte-bound enforcement on the detached value
      assert.throws(
        () =>
          prepareCheckpointRecord(
            { workflowId: wf.id, runId: "golden-run", version: 1, value: detached },
            { maxCheckpointBytes: exactBytes - 1, maxNodeOutputBytes: 4 * 1024 * 1024 },
          ),
        new RegExp(`Checkpoint exceeds max bytes \\(${exactBytes} > ${exactBytes - 1}\\)`),
      );
    }

    // 3) Cyclic superstep run with gate and back edge
    let visits = 0;
    const cyclic = defineWorkflow({
      id: "golden-cyclic",
      revision: "1",
      execution: "supersteps",
      limits: { maxSupersteps: 10, maxStateHistory: 2 },
      state: { initial: { count: 0 } },
      nodes: {
        work: functionNode({
          activation: "any",
          execute: async (ctx) => {
            visits += 1;
            await ctx.updateState({ count: visits });
            return { visit: visits };
          },
        }),
        check: gateNode({
          check: () => (visits >= 3 ? { pass: true, output: { done: true } } : { pass: false, reason: "again" }),
          onFail: "work",
        }),
      },
      edges: [
        ["work", "check"],
        ["check", "work"],
      ],
    });
    const cyclicStore = createRawMapCheckpointStore();
    const cyclicCheckpoints = createWorkflowCheckpoints({
      store: cyclicStore.store,
      maxCheckpointBytes: 1024 * 1024,
    });
    const cyclicResult = await runWorkflow(cyclic, null, { checkpoints: cyclicCheckpoints, runId: "cyclic-golden" });
    assert.equal(cyclicResult.status, "succeeded");
    for (const saved of cyclicStore.savedValues) {
      const detached = structuredClone(saved);
      const exactBytes = measureJsonBytes(detached);
      const reference = prepareCheckpointRecord(
        { workflowId: cyclic.id, runId: "cyclic-golden", version: 1, value: detached },
        { maxCheckpointBytes: exactBytes, maxNodeOutputBytes: 4 * 1024 * 1024 },
      );
      assert.equal(stableStringify(normalizeTimestamps(saved)), stableStringify(normalizeTimestamps(reference.value)));
    }
  });

  it("fan_out_item_records_are_measured_exactly", async () => {
    const secret = "sk-fan-secret-123456789";
    const wf = defineWorkflow({
      id: "golden-fan",
      revision: "1",
      nodes: {
        fan: fanOut({
          items: () => [{ b: 1, a: "\u00e9" }, "two", 3],
          settle: "all",
          route: (_item, index) =>
            functionNode({
              execute: () => {
                if (index === 1) throw new Error(`item failed with ${secret}`);
                return index === 0 ? { zKey: secret, aKey: "\u00fc" } : undefined;
              },
            }),
        }),
      },
    });
    for (const redactor of [undefined, createSecretRedactor([secret])]) {
      const inner = createMemoryWorkflowCheckpoints({ redactor });
      let withItems = 0;
      const checkpoints: WorkflowCheckpointAdapter = {
        ...inner,
        save: async (input) => {
          // The run's own byte count travels with the value: it must equal a full measure of a detached copy.
          const exactBytes = measureJsonBytes(structuredClone(input.value));
          const bound = { maxNodeOutputBytes: 1024 * 1024, redactor };
          prepareCheckpointRecord(input, { ...bound, maxCheckpointBytes: exactBytes });
          assert.throws(
            () => prepareCheckpointRecord(input, { ...bound, maxCheckpointBytes: exactBytes - 1 }),
            new RegExp(`Checkpoint exceeds max bytes \\(${exactBytes} > ${exactBytes - 1}\\)`),
          );
          if (input.value.nodes.fan?.items?.length === 3) withItems += 1;
          return inner.save(input);
        },
      };
      const result = await runWorkflow(wf, null, { checkpoints, runId: "fan", redactor });
      assert.equal(result.status, "succeeded");
      assert.ok(withItems >= 1);
    }
  });

  it("checkpoint_exact_byte_bound_enforced_with_cache", async () => {
    const wf = defineWorkflow({
      id: "exact-bound",
      revision: "1",
      nodes: {
        a: functionNode({ execute: () => ({ text: "hello-world" }) }),
      },
      edges: [],
    });

    // First run with generous limit to learn the exact final checkpoint size.
    const probe = createRawMapCheckpointStore();
    await runWorkflow(wf, null, {
      checkpoints: createWorkflowCheckpoints({ store: probe.store, maxCheckpointBytes: 1024 * 1024 }),
      runId: "bound-run",
    });
    const finalBytes = measureJsonBytes(probe.savedValues.at(-1)!);

    // Exact byte budget succeeds.
    const exactStore = createRawMapCheckpointStore();
    const ok = await runWorkflow(wf, null, {
      checkpoints: createWorkflowCheckpoints({ store: exactStore.store, maxCheckpointBytes: finalBytes }),
      runId: "bound-run",
    });
    assert.equal(ok.status, "succeeded");

    // One byte under fails with exact byte count.
    const tightStore = createRawMapCheckpointStore();
    await assert.rejects(
      () =>
        runWorkflow(wf, null, {
          checkpoints: createWorkflowCheckpoints({ store: tightStore.store, maxCheckpointBytes: finalBytes - 1 }),
          runId: "bound-run",
        }),
      new RegExp(`Checkpoint exceeds max bytes \\(${finalBytes} > ${finalBytes - 1}\\)`),
    );

    // Adapter maxNodeOutputBytes stricter than workflow default still rejects.
    const strictOutput = createMemoryWorkflowCheckpoints({ maxNodeOutputBytes: 8 });
    await assert.rejects(
      () => runWorkflow(wf, null, { checkpoints: strictOutput, runId: "strict-output-run" }),
      /Node a output exceeds max bytes/i,
    );
  });

  it("checkpoint_parts_are_redacted", async () => {
    const secret = "sk-cache-secret-987654321";

    // Case 1: redactor passed to runWorkflow
    const wf = defineWorkflow({
      id: "redact-parts",
      revision: "1",
      state: { initial: { token: secret } as JsonObject },
      nodes: {
        a: functionNode({
          execute: async (ctx) => {
            await ctx.updateState({ updated: `val=${secret}` });
            return { secret: `out=${secret}` };
          },
        }),
        b: loopNode({
          execute: (ctx) => ({ iter: ctx.iteration, key: secret }),
          until: (ctx) => ctx.iteration >= 1,
          maxIterations: 3,
        }),
      },
      edges: [["a", "b"]],
    });

    const redactor = createSecretRedactor([secret]);
    const runStore = createRawMapCheckpointStore();
    const runCheckpoints = createWorkflowCheckpoints({
      store: runStore.store,
      maxCheckpointBytes: 1024 * 1024,
    });
    const res1 = await runWorkflow(
      wf,
      { inputSecret: secret },
      {
        checkpoints: runCheckpoints,
        runId: "redact-run-1",
        redactor,
      },
    );
    assert.equal(res1.status, "succeeded");
    for (const saved of runStore.savedValues) {
      const json = JSON.stringify(saved);
      assert.ok(!json.includes(secret), "secret must not appear in cached checkpoint");
      assert.ok(json.includes("[REDACTED]"), "redacted marker must appear in checkpoint");
    }

    // Case 2: redactor configured ONLY on the checkpoint adapter (not on runWorkflow),
    // and verify it still redacts every part AND scales linearly.
    const adapterStore = createRawMapCheckpointStore();
    const adapterCheckpoints = createWorkflowCheckpoints({
      store: adapterStore.store,
      maxCheckpointBytes: 16 * 1024 * 1024,
      secrets: [secret],
    });
    const res2 = await runWorkflow(
      wf,
      { inputSecret: secret },
      {
        checkpoints: adapterCheckpoints,
        runId: "redact-run-2",
      },
    );
    assert.equal(res2.status, "succeeded");
    for (const saved of adapterStore.savedValues) {
      const json = JSON.stringify(saved);
      assert.ok(!json.includes(secret), "adapter redactor must redact cached checkpoint parts");
      assert.equal(saved.redacted, true);
    }

    // Adapter-level redactor must also scale linearly across a multi-node DAG.
    const runRedactedDag = async (count: number) => {
      const { store } = createRawMapCheckpointStore();
      const checkpoints = createWorkflowCheckpoints({
        store,
        maxCheckpointBytes: 16 * 1024 * 1024,
        secrets: [secret],
      });
      const dag = buildChainDag(count, 8 * 1024);
      const { result, bytes } = await measureSerializedBytes(() =>
        runWorkflow(dag, { token: secret }, { checkpoints, runId: `redacted-${count}` }),
      );
      assert.equal(result.status, "succeeded");
      return bytes;
    };
    const redBytes30 = await runRedactedDag(30);
    const redBytes120 = await runRedactedDag(120);
    const redRatio = redBytes120 / redBytes30;
    assert.ok(
      redRatio < 5.5,
      `adapter-redactor scaling must be linear (~4x for 30 -> 120), got ${redRatio.toFixed(2)}x (${redBytes30} B -> ${redBytes120} B)`,
    );
  });
});
