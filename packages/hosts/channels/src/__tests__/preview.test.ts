// Plan 263 Task 9: previews are throttled before redaction. Deltas only append; the cumulative text
// is redacted once per `previewIntervalMs` tick (and once when the run's stream ends).
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type Agent,
  createAgent,
  createMemorySessionStore,
  createSecretRedactor,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  type SecretRedactor,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import type { AgentIdentity } from "../identity.js";
import { createChannelRuntime } from "../index.js";
import type { ChannelLimits, ChannelReply } from "../types.js";

const SECRET = "sk-live-secret";

function identity(): AgentIdentity {
  return {
    tenantId: "tenant-1",
    userId: "user-1",
    principal: { kind: "user", id: "user-1" },
    scopes: ["chat"],
    issuedAt: new Date(0).toISOString(),
    verified: true,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function streaming(deltas: readonly string[], gapMs = 0): ModelProvider {
  return {
    id: "mock",
    async *generate() {
      for (const delta of deltas) {
        if (gapMs > 0) await delay(gapMs);
        yield providerTextDelta(delta);
      }
      yield providerDone();
    },
  };
}

async function agent(model: ModelProvider): Promise<Agent> {
  return await createAgent({
    id: "preview-agent",
    model: { provider: "mock", model: "demo" },
    packages: [providerPackage("test-provider", [model])],
    slots: { store: createMemorySessionStore() },
  });
}

/** Counts redactor calls over string text (previews and the final reply). */
function countingRedactor(secrets: readonly string[]): { redactor: SecretRedactor; calls: { count: number } } {
  const inner = createSecretRedactor(secrets);
  const calls = { count: 0 };
  return {
    calls,
    redactor: {
      redact<T>(value: T): T {
        if (typeof value === "string") calls.count += 1;
        return inner.redact(value);
      },
    },
  };
}

async function runOnce(model: ModelProvider, redactor: SecretRedactor, limits: ChannelLimits) {
  const previews: string[] = [];
  const delivered: ChannelReply[] = [];
  const runtime = createChannelRuntime(await agent(model), {
    authorize: () => ({ identity: identity(), grantRevision: "rev-1" }),
    deliver: (reply) => {
      delivered.push(reply);
      return { delivered: true };
    },
    redactor,
    limits,
    onAssistantDelta: (delta) => previews.push(delta.text),
  });
  const event = { connectionId: "tg-1", externalConversationId: "chat-1", externalActorId: "user-1", eventId: "e1", text: "hi" };
  assert.equal((await runtime.admit(event)).status, "accepted");
  await runtime.drain();
  await runtime.stop();
  return { previews, delivered };
}

describe("plan 263 Task 9: previews are throttled before redaction", () => {
  it("redaction_runs_once_per_throttle_tick", async () => {
    const deltas = Array.from({ length: 4_000 }, (_, i) => `w${i} `);
    const full = deltas.join("");

    const throttled = countingRedactor([SECRET]);
    const { previews, delivered } = await runOnce(streaming(deltas), throttled.redactor, {});
    // One leading preview, one at stream end, plus the final reply: never one per delta.
    assert.ok(throttled.calls.count <= 10, `redactor ran ${throttled.calls.count} times for 4,000 deltas`);
    assert.ok(previews.length >= 1 && previews.length <= 3, `${previews.length} previews`);
    assert.equal(previews.at(-1), full, "the last preview carries the whole answer");
    assert.deepEqual(
      delivered.map((reply) => [reply.kind, reply.text]),
      [["final", full]],
    );

    // `previewIntervalMs: 0` keeps the old per-delta preview: the counter sees every delta.
    const everyDelta = countingRedactor([SECRET]);
    const unthrottled = await runOnce(streaming(deltas), everyDelta.redactor, { previewIntervalMs: 0 });
    assert.ok(everyDelta.calls.count >= 4_000, `redactor ran ${everyDelta.calls.count} times`);
    assert.equal(unthrottled.previews.length, 4_000);
  });

  it("previews_fire_at_most_once_per_interval_and_end_on_the_whole_text", async () => {
    const deltas = Array.from({ length: 12 }, (_, i) => `part${i} `);
    const counted = countingRedactor([]);
    const started = Date.now();
    const { previews } = await runOnce(streaming(deltas, 15), counted.redactor, { previewIntervalMs: 60 });
    const elapsed = Date.now() - started;
    assert.ok(previews.length >= 2, "the trailing timer previews while the answer streams");
    assert.ok(previews.length <= Math.ceil(elapsed / 60) + 2, `${previews.length} previews in ${elapsed} ms`);
    assert.ok(previews.length < deltas.length);
    assert.equal(previews.at(-1), deltas.join(""));
  });

  it("secret_split_across_deltas_is_redacted_in_previews", async () => {
    const counted = countingRedactor([SECRET]);
    const { previews, delivered } = await runOnce(streaming(["key ", "sk-li", "ve-se", "cret", " end"], 10), counted.redactor, {
      previewIntervalMs: 1,
    });
    assert.ok(previews.length >= 2);
    assert.ok(
      previews.every((preview) => !preview.includes(SECRET)),
      "a secret split across deltas never leaves in a preview",
    );
    assert.equal(previews.at(-1), "key [REDACTED] end");
    assert.equal(delivered.at(-1)?.text, "key [REDACTED] end");
  });
});
