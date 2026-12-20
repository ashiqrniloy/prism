import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { type AgentIdentity } from "../identity.js";
import {
  createCheckpointWorkDraftStore,
  createMemoryIdempotencyStore,
  createMemoryWorkDraftStore,
  createMicrosoft365CliAdapter,
  createWorkTools,
  type IdempotencyStore,
  type WorkCliExecResult,
  type WorkDraftStore,
} from "../index.js";

// Plan 265 Task 4: an approved draft executes once, whether two calls in one tool round or two
// sessions on one durable draft use it.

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

/** A send tool over a CLI adapter whose `mail send` waits 50 ms and returns `{ id: "msg-<n>" }`. */
function sendTool(options: {
  readonly draftStore: WorkDraftStore;
  readonly idempotencyStore: IdempotencyStore;
  readonly approved: () => boolean;
  readonly sends: { count: number };
}) {
  const adapter = createMicrosoft365CliAdapter({
    binary: "/usr/bin/m365",
    identity,
    configDir: "/tmp/prism-m365-test",
    draftStore: options.draftStore,
    runner: {
      async exec(argv: readonly string[]): Promise<WorkCliExecResult> {
        if (argv[0] === "version") return { exitCode: 0, stdout: '"v11.7.0"', stderr: "" };
        options.sends.count += 1;
        const n = options.sends.count;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { exitCode: 0, stdout: JSON.stringify({ id: `msg-${n}` }), stderr: "" };
      },
    },
  });
  return createWorkTools({
    microsoft365: adapter,
    idempotencyStore: options.idempotencyStore,
    approval: { isApproved: options.approved },
    externalRecipients: { allow: () => true },
  }).find((tool) => tool.name === "m365_mail_draft_send")!;
}

const args = { to: "a@contoso.com", subject: "Hi", bodyContents: "Body" };

type Value = { readonly draftId: string; readonly status: string; readonly resourceId?: string };

describe("execute once", () => {
  it("two_calls_on_one_approved_draft_execute_once", async () => {
    let approved = false;
    const sends = { count: 0 };
    const send = sendTool({
      draftStore: createMemoryWorkDraftStore(),
      idempotencyStore: createMemoryIdempotencyStore(),
      approved: () => approved,
      sends,
    });
    const pending = (await send.execute(args, ctx("draft"))).value as Value;
    assert.equal(pending.status, "pending_approval");

    approved = true;
    // Two calls with the same draftId in one tool round: distinct kernel keys, run concurrently.
    const [a, b] = await Promise.all([
      send.execute({ draftId: pending.draftId }, ctx("call-a")),
      send.execute({ draftId: pending.draftId }, ctx("call-b")),
    ]);
    assert.equal(sends.count, 1);
    const statuses = [(a.value as Value).status, (b.value as Value).status].sort();
    assert.deepEqual(statuses, ["duplicate", "executed"]);
    assert.equal((b.value as Value).draftId, pending.draftId);
  });

  it("two_sessions_on_one_durable_draft_execute_once", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const sends = { count: 0 };
    // Two processes: their own draft-store instance over one durable checkpoint store, and their own
    // (in-process) idempotency store, so only the draft compare-and-set stands between them.
    const first = sendTool({
      draftStore: createCheckpointWorkDraftStore({ checkpoints }),
      idempotencyStore: createMemoryIdempotencyStore(),
      approved: () => true,
      sends,
    });
    const second = sendTool({
      draftStore: createCheckpointWorkDraftStore({ checkpoints }),
      idempotencyStore: createMemoryIdempotencyStore(),
      approved: () => true,
      sends,
    });
    const draft = await createCheckpointWorkDraftStore({ checkpoints }).createDraft({
      provider: "microsoft365",
      op: "mail.send",
      identity,
      payload: args,
    });
    const results = await Promise.all([
      first.execute({ draftId: draft.draftId }, ctx("session-1")),
      second.execute({ draftId: draft.draftId }, ctx("session-2")),
    ]);
    assert.equal(sends.count, 1);
    assert.deepEqual(results.map((r) => (r.value as Value).status).sort(), ["duplicate", "executed"]);

    // A later call in either session runs nothing either.
    const later = (await second.execute({ draftId: draft.draftId }, ctx("session-2-later"))).value as Value;
    assert.equal(later.status, "duplicate");
    assert.equal(sends.count, 1);
  });

  it("duplicate_returns_first_result", async () => {
    const sends = { count: 0 };
    const send = sendTool({
      draftStore: createMemoryWorkDraftStore(),
      idempotencyStore: createMemoryIdempotencyStore(),
      approved: () => true,
      sends,
    });
    const executed = (await send.execute(args, ctx("first"))).value as Value;
    assert.equal(executed.status, "executed");
    assert.equal(executed.resourceId, "msg-1");

    // Another call on the same draft, and a replay of the first call, both return the first result.
    for (const call of [send.execute({ draftId: executed.draftId }, ctx("again")), send.execute(args, ctx("first"))]) {
      const duplicate = (await call).value as Value;
      assert.equal(duplicate.status, "duplicate");
      assert.equal(duplicate.draftId, executed.draftId);
      assert.equal(duplicate.resourceId, "msg-1");
    }
    assert.equal(sends.count, 1);
  });
});
