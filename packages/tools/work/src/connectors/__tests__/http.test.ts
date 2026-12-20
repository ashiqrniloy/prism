import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createWorkHttpClient } from "../http.js";
import type { AgentIdentity } from "../identity.js";
import {
  createMemoryIdempotencyStore,
  createMemoryWorkDraftStore,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  DEFAULT_WORK_LIMITS,
  WorkToolError,
} from "../index.js";

// Plan 265 Task 7: `maxRetries` retries a read on 429/503, a write is never retried, and
// `maxIdempotencyKeyBytes` bounds the claim.

const identity: AgentIdentity = {
  tenantId: "tenant-1",
  userId: "user-1",
  principal: { kind: "user", id: "user-1" },
  scopes: ["Mail.Read", "Mail.Send"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

const tokenProvider = { tokenEnv: () => ({ M365_ACCESSTOKEN: "test-token" }) };

/** A client over a scripted fetch: each request takes the next status (then 200); waits are recorded. */
function scriptedClient(statuses: readonly number[], headers: Record<string, string> = {}, maxRetries?: number) {
  const requests: string[] = [];
  const waits: number[] = [];
  const queue = [...statuses];
  const client = createWorkHttpClient({
    identity,
    tokenProvider,
    accessEnvVar: "M365_ACCESSTOKEN",
    allowedOrigins: ["https://graph.microsoft.com"],
    limits: { ...DEFAULT_WORK_LIMITS, ...(maxRetries === undefined ? {} : { maxRetries }) },
    fetch: async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      const status = queue.shift() ?? 200;
      return status === 200 ? Response.json({ ok: true }) : new Response("busy", { status, headers });
    },
    sleep: async (ms) => {
      waits.push(ms);
    },
    random: () => 0.5,
  })();
  return { client, requests, waits };
}

const url = new URL("https://graph.microsoft.com/v1.0/me/messages");

describe("work connector HTTP retries", () => {
  it("read_retries_on_429_with_retry_after", async () => {
    const { client, requests, waits } = scriptedClient([429, 429], { "retry-after": "3" });
    assert.deepEqual(await client({ url }), { ok: true });
    assert.equal(requests.length, 3);
    assert.deepEqual(waits, [3_000, 3_000]);
  });

  it("a read without Retry-After backs off with jitter, capped at timeoutMs", async () => {
    const { client, requests, waits } = scriptedClient([503, 503]);
    await client({ url });
    assert.equal(requests.length, 3);
    // 500 ms × 2^attempt, jitter in [½, 1) of it; random() = 0.5 → ¾.
    assert.deepEqual(waits, [375, 750]);

    const capped = scriptedClient([429], { "retry-after": "3600" });
    await capped.client({ url });
    assert.deepEqual(capped.waits, [DEFAULT_WORK_LIMITS.timeoutMs]);
  });

  it("a read stops after maxRetries and surfaces the status", async () => {
    const { client, requests } = scriptedClient([429, 429, 429, 429], {}, 1);
    await assert.rejects(
      () => client({ url }),
      (error: WorkToolError) => error.code === "ERR_PRISM_WORK_HTTP" && error.status === 429,
    );
    assert.equal(requests.length, 2);
  });

  it("other statuses are not retried", async () => {
    const { client, requests } = scriptedClient([500]);
    await assert.rejects(
      () => client({ url }),
      (error: WorkToolError) => error.status === 500,
    );
    assert.equal(requests.length, 1);
  });

  it("write_is_never_retried_by_connector", async () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const { client, requests, waits } = scriptedClient([429], { "retry-after": "0" });
      await assert.rejects(
        () => client({ url, method, body: "{}" }),
        (error: WorkToolError) => error.status === 429,
      );
      assert.equal(requests.length, 1, `${method} sent once`);
      assert.deepEqual(waits, []);
    }
  });
});

describe("work connector idempotency key limit", () => {
  function sendTool(limit: number) {
    let sends = 0;
    const adapter = createMicrosoft365HttpAdapter({
      identity,
      tokenProvider,
      accessEnvVar: "M365_ACCESSTOKEN",
      allowedOps: ["mail.send"],
      draftStore: createMemoryWorkDraftStore(),
      fetch: async () => {
        sends += 1;
        return new Response(null, { status: 202 });
      },
    });
    const tools = createWorkTools({
      microsoft365: adapter,
      approval: { isApproved: () => true },
      idempotencyStore: createMemoryIdempotencyStore(),
      externalRecipients: { allow: () => true },
      limits: { maxIdempotencyKeyBytes: limit },
    });
    const tool = tools.find((candidate) => candidate.name === "m365_mail_draft_send");
    assert.ok(tool);
    return { tool, sends: () => sends };
  }

  const ctx = (key: string): ToolExecutionContext => ({ sessionId: "s", runId: "r", toolCallId: "tc", idempotencyKey: key });
  const args = { to: "alice@corp.example", subject: "Q4", bodyContents: "numbers" };

  it("idempotency_key_over_limit_is_refused", async () => {
    const { tool, sends } = sendTool(32);
    await assert.rejects(
      async () => tool.execute(args, ctx("prism:tool-effect:v1:0123456789abcdef")),
      (error: WorkToolError) => error.code === "ERR_PRISM_WORK_LIMIT" && /maxIdempotencyKeyBytes/.test(error.message),
    );
    assert.equal(sends(), 0);
  });

  it("a key within the limit runs", async () => {
    const { tool, sends } = sendTool(DEFAULT_WORK_LIMITS.maxIdempotencyKeyBytes);
    const out = (await tool.execute(args, ctx("prism:tool-effect:v1:0123456789abcdef"))) as { value?: { status?: string } };
    assert.equal(out.value?.status, "executed");
    assert.equal(sends(), 1);
  });
});
