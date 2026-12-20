import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { parseRetryAfter } from "../http.js";
import { type AgentIdentity } from "../identity.js";
import {
  createCliRunner,
  createMemoryIdempotencyStore,
  createMemoryWorkDraftStore,
  createMicrosoft365CliAdapter,
  createMicrosoft365HttpAdapter,
  createWorkTools,
  type Microsoft365Adapter,
  type WorkCliExecResult,
  WorkToolError,
} from "../index.js";

// Plan 265 Task 5: a definite failure is recorded as a failure, not as an unknown outcome.

const identity: AgentIdentity = {
  tenantId: "tenant-corp",
  userId: "worker-1",
  principal: { kind: "user", id: "worker-1" },
  scopes: ["Mail.Send"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

function ctx(key: string): ToolExecutionContext {
  return { sessionId: "s1", runId: "r1", toolCallId: key, idempotencyKey: `prism:tool-effect:v1:${key}` };
}

const args = { to: "a@contoso.com", subject: "Hi", bodyContents: "Body" };

type Value = { readonly draftId: string; readonly status: string };

function harness(makeAdapter: (draftStore: ReturnType<typeof createMemoryWorkDraftStore>) => Microsoft365Adapter) {
  const draftStore = createMemoryWorkDraftStore();
  const store = createMemoryIdempotencyStore();
  const adapter = makeAdapter(draftStore);
  const gate = { approved: false };
  const send = createWorkTools({
    microsoft365: adapter,
    idempotencyStore: store,
    approval: { isApproved: () => gate.approved },
    externalRecipients: { allow: () => true },
  }).find((tool) => tool.name === "m365_mail_draft_send")!;
  const draftOf = async (draftId: string) => (await adapter.getDraft(draftId))!;
  const recordOf = async (draftId: string) => {
    const draft = await draftOf(draftId);
    return store.get({ identity, key: `draft:microsoft365:${draftId}@${draft.revision}`, op: "mail.send" });
  };
  return { send, gate, draftOf, recordOf };
}

/** A Graph adapter whose `sendMail` answers the given responses in order (then 202). */
function httpHarness(responses: (() => Response)[]) {
  const sends = { count: 0 };
  const h = harness((draftStore) =>
    createMicrosoft365HttpAdapter({
      identity,
      tokenProvider: { tokenEnv: () => ({ M365_ACCESSTOKEN: "test-token" }) },
      accessEnvVar: "M365_ACCESSTOKEN",
      draftStore,
      fetch: async () => {
        const next = responses[sends.count];
        sends.count += 1;
        return next ? next() : new Response(null, { status: 202 });
      },
    }),
  );
  return { ...h, sends };
}

/** A CLI adapter whose `mail send` runs `onSend`. */
function cliHarness(onSend: () => Promise<WorkCliExecResult>) {
  return harness((draftStore) =>
    createMicrosoft365CliAdapter({
      binary: "/usr/bin/m365",
      identity,
      configDir: "/tmp/prism-m365-test",
      draftStore,
      runner: {
        async exec(argv: readonly string[]): Promise<WorkCliExecResult> {
          if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
          return onSend();
        },
      },
    }),
  );
}

/** The error a call throws. */
async function failedCall(call: () => unknown): Promise<WorkToolError> {
  let thrown: unknown;
  try {
    await call();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof WorkToolError, `expected a WorkToolError, got ${String(thrown)}`);
  return thrown;
}

/** Create the draft (pending approval), approve, then send it once. */
async function createThenSend(h: ReturnType<typeof harness>): Promise<{ draftId: string; error: WorkToolError }> {
  const pending = (await h.send.execute(args, ctx("create"))).value as Value;
  assert.equal(pending.status, "pending_approval");
  h.gate.approved = true;
  const error = await failedCall(() => h.send.execute({ draftId: pending.draftId }, ctx("first")));
  return { draftId: pending.draftId, error };
}

describe("failure classes", () => {
  it("http_429_is_retryable_and_keeps_draft", async () => {
    const h = httpHarness([() => new Response("busy", { status: 429, headers: { "retry-after": "2" } })]);
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.code, "ERR_PRISM_WORK_HTTP");
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 2000);
    assert.equal(error.message, "Connector request failed (429); retry later");
    assert.equal((await h.draftOf(draftId)).status, "approved");
    assert.equal((await h.recordOf(draftId))?.status, "failed_retryable");

    const retried = (await h.send.execute({ draftId: draftId }, ctx("second"))).value as Value;
    assert.equal(retried.status, "executed");
    assert.equal(h.sends.count, 2);
    assert.equal((await h.draftOf(draftId)).status, "executed");
  });

  it("http_400_is_terminal", async () => {
    const h = httpHarness([() => new Response("bad", { status: 400 })]);
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.status, 400);
    assert.equal(error.message, "Connector request failed (400); the draft was not sent");
    assert.equal((await h.draftOf(draftId)).status, "rejected");
    const record = await h.recordOf(draftId);
    assert.equal(record?.status, "failed_terminal");
    assert.equal(record?.failure?.code, "ERR_PRISM_WORK_HTTP");

    // The rejected draft is not sent again.
    await assert.rejects(async () => h.send.execute({ draftId: draftId }, ctx("second")), /rejected/);
    assert.equal(h.sends.count, 1);
  });

  it("http_503_is_unknown", async () => {
    const h = httpHarness([() => new Response("down", { status: 503, headers: { "retry-after": "5" } })]);
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.status, 503);
    assert.equal(error.message, "Connector request failed (503)");
    assert.equal((await h.draftOf(draftId)).status, "unknown");
    assert.equal((await h.recordOf(draftId))?.status, "unknown");
    await assert.rejects(async () => h.send.execute({ draftId: draftId }, ctx("second")), /reconciliation/);
    assert.equal(h.sends.count, 1);
  });

  it("an oversize answer to an OK send carries the status, so it is unknown, not terminal", async () => {
    const adapter = createMicrosoft365HttpAdapter({
      identity,
      tokenProvider: { tokenEnv: () => ({ M365_ACCESSTOKEN: "test-token" }) },
      accessEnvVar: "M365_ACCESSTOKEN",
      limits: { maxResponseBytes: 16 },
      fetch: async () => new Response(JSON.stringify({ pad: "x".repeat(64) }), { status: 200 }),
    });
    const error = await failedCall(() => adapter.runOp("mail.send", args));
    assert.equal(error.code, "ERR_PRISM_WORK_LIMIT");
    assert.equal(error.status, 200);
  });

  it("cli_spawn_error_is_terminal", async () => {
    let calls = 0;
    const h = cliHarness(async () => {
      calls += 1;
      throw new WorkToolError("ERR_PRISM_WORK_SPAWN", "spawn ENOENT");
    });
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.code, "ERR_PRISM_WORK_SPAWN");
    assert.equal(error.message, "spawn ENOENT; the draft was not sent");
    assert.equal((await h.draftOf(draftId)).status, "rejected");
    assert.equal((await h.recordOf(draftId))?.status, "failed_terminal");
    assert.equal(calls, 1);
  });

  it("cli_nonzero_exit_is_unknown", async () => {
    const h = cliHarness(async () => ({ exitCode: 1, stdout: "", stderr: "boom" }));
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.code, "ERR_PRISM_WORK_CLI");
    assert.equal((await h.draftOf(draftId)).status, "unknown");
    assert.equal((await h.recordOf(draftId))?.status, "unknown");
  });

  it("cli_queue_full_write_is_retryable_and_keeps_draft (plan 265 Task 8)", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = createCliRunner({
      binary: "/usr/bin/m365",
      configDir: "/tmp/prism-m365-test",
      limits: { maxConcurrency: 1, maxQueuedCalls: 0 },
      exec: async (argv) => {
        if (argv[0] === "hold") await held;
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    });
    const h = harness((draftStore) =>
      createMicrosoft365CliAdapter({ binary: "/usr/bin/m365", identity, configDir: "/tmp/prism-m365-test", draftStore, runner }),
    );
    const holding = runner.exec(["hold"]);
    const { draftId, error } = await createThenSend(h);
    assert.equal(error.code, "ERR_PRISM_WORK_BUSY");
    assert.equal((await h.draftOf(draftId)).status, "approved");
    assert.equal((await h.recordOf(draftId))?.status, "failed_retryable");
    release();
    await holding;
  });

  it("parses Retry-After as seconds or an HTTP date", () => {
    const now = Date.parse("2026-12-18T00:00:00Z");
    assert.equal(parseRetryAfter("2", now), 2000);
    assert.equal(parseRetryAfter("Fri, 18 Dec 2026 00:00:03 GMT", now), 3000);
    assert.equal(parseRetryAfter("Thu, 17 Dec 2026 00:00:00 GMT", now), 0);
    assert.equal(parseRetryAfter(null, now), undefined);
    assert.equal(parseRetryAfter("soon", now), undefined);
  });
});
