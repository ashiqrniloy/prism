import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { type AgentIdentity } from "../identity.js";
import { createCheckpointWorkDraftStore, createMemoryWorkDraftStore, type WorkDraft, type WorkDraftStore } from "../index.js";

const identity: AgentIdentity = {
  tenantId: "tenant-corp",
  userId: "worker-1",
  principal: { kind: "user", id: "worker-1" },
  scopes: ["Mail.Send"],
  issuedAt: new Date().toISOString(),
  verified: true,
};

// Same owner scope (tenant and user), another principal: both stores load the draft and the
// identity transition refuses it. Another user is a different checkpoint scope, so the durable
// store does not find the draft at all (store-specific persistence, not a transition).
const otherIdentity: AgentIdentity = { ...identity, principal: { kind: "user", id: "delegate-2" } };

async function code(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

const stores: ReadonlyArray<readonly [string, () => WorkDraftStore]> = [
  ["memory", () => createMemoryWorkDraftStore()],
  ["checkpoint", () => createCheckpointWorkDraftStore({ checkpoints: createMemoryCheckpointStore() })],
];

describe("draft_store_conformance", () => {
  for (const [name, make] of stores) {
    it(`${name}: create, stale update, digest mismatch, stale token, executed`, async () => {
      const store = make();
      const payload = { to: "a@contoso.com", subject: "Hi", bodyContents: "Hello" };
      const created: WorkDraft = await store.createDraft({ draftId: "d1", provider: "microsoft365", op: "mail.send", identity, payload });
      assert.equal(created.revision, 1);
      assert.equal(created.status, "pending_approval");
      assert.deepEqual(created.recipients, ["a@contoso.com"]);

      // Duplicate id, another identity, unknown draft.
      assert.equal(
        await code(() => store.createDraft({ draftId: "d1", provider: "microsoft365", op: "mail.send", identity, payload })),
        "ERR_PRISM_WORK_DRAFT_CONFLICT",
      );
      assert.equal(await store.getDraft({ draftId: "d1", identity: otherIdentity }), undefined);
      assert.equal(await code(() => store.updateDraft({ draftId: "d1", identity: otherIdentity, payload })), "ERR_PRISM_WORK_IDENTITY");
      assert.equal(await code(() => store.markDraft({ draftId: "nope", identity, status: "executed" })), "ERR_PRISM_WORK_DRAFT");

      // Update with a stale revision, then a good one.
      assert.equal(
        await code(() => store.updateDraft({ draftId: "d1", identity, payload, expectedRevision: 5 })),
        "ERR_PRISM_WORK_DRAFT_CONFLICT",
      );
      const updated = await store.updateDraft({ draftId: "d1", identity, payload: { ...payload, subject: "Hi 2" }, expectedRevision: 1 });
      assert.equal(updated.revision, 2);
      assert.notEqual(updated.payloadDigest, created.payloadDigest);

      // Approve with a mismatched digest, a stale revision, then the right one; re-approval is a no-op.
      const approval = { draftId: "d1", revision: 2, payloadDigest: updated.payloadDigest };
      assert.equal(
        await code(() => store.approveDraft({ draftId: "d1", identity, approval: { ...approval, payloadDigest: "sha256:bad" } })),
        "ERR_PRISM_WORK_DRAFT_DIGEST",
      );
      assert.equal(
        await code(() => store.approveDraft({ draftId: "d1", identity, approval: { ...approval, revision: 1 } })),
        "ERR_PRISM_WORK_DRAFT_STALE",
      );
      const approved = await store.approveDraft({ draftId: "d1", identity, approval });
      assert.equal(approved.status, "approved");
      assert.equal((await store.approveDraft({ draftId: "d1", identity, approval })).concurrencyToken, approved.concurrencyToken);

      // Mark with a stale token, then executed.
      assert.equal(
        await code(() => store.markDraft({ draftId: "d1", identity, status: "executed", expectedConcurrencyToken: "stale" })),
        "ERR_PRISM_WORK_DRAFT_CONFLICT",
      );
      const executed = await store.markDraft({
        draftId: "d1",
        identity,
        status: "executed",
        expectedConcurrencyToken: approved.concurrencyToken,
      });
      assert.equal(executed.status, "executed");
      assert.ok(executed.executedAt);
      assert.equal((await store.getDraft({ draftId: "d1", identity }))?.status, "executed");

      // An executed draft cannot change or be re-approved.
      assert.equal(await code(() => store.updateDraft({ draftId: "d1", identity, payload })), "ERR_PRISM_WORK_DRAFT_EXECUTED");
      assert.equal(await code(() => store.approveDraft({ draftId: "d1", identity, approval })), "ERR_PRISM_WORK_DRAFT_EXECUTED");

      // A rejected draft cannot be approved.
      const other = await store.createDraft({ draftId: "d2", provider: "google-workspace", op: "gmail.send", identity, payload });
      await store.markDraft({ draftId: "d2", identity, status: "rejected" });
      assert.equal(
        await code(() =>
          store.approveDraft({ draftId: "d2", identity, approval: { draftId: "d2", revision: 1, payloadDigest: other.payloadDigest } }),
        ),
        "ERR_PRISM_WORK_DRAFT_REJECTED",
      );
    });

    it(`${name}: only an approved draft moves to executing, once, and an executing draft is locked (plan 265 Task 4)`, async () => {
      const store = make();
      const payload = { to: "a@contoso.com", subject: "Hi", bodyContents: "Hello" };
      const created = await store.createDraft({ draftId: "d3", provider: "microsoft365", op: "mail.send", identity, payload });
      assert.equal(await code(() => store.markDraft({ draftId: "d3", identity, status: "executing" })), "ERR_PRISM_WORK_DRAFT_CONFLICT");
      const approval = { draftId: "d3", revision: 1, payloadDigest: created.payloadDigest };
      const approved = await store.approveDraft({ draftId: "d3", identity, approval });
      assert.equal(
        await code(() => store.markDraft({ draftId: "d3", identity, status: "executing", expectedConcurrencyToken: "stale" })),
        "ERR_PRISM_WORK_DRAFT_CONFLICT",
      );
      const executing = await store.markDraft({
        draftId: "d3",
        identity,
        status: "executing",
        expectedConcurrencyToken: approved.concurrencyToken,
      });
      assert.equal(executing.status, "executing");
      // The second mover loses, with or without the token it read.
      assert.equal(await code(() => store.markDraft({ draftId: "d3", identity, status: "executing" })), "ERR_PRISM_WORK_DRAFT_CONFLICT");
      assert.equal(
        await code(() =>
          store.markDraft({ draftId: "d3", identity, status: "executing", expectedConcurrencyToken: approved.concurrencyToken }),
        ),
        "ERR_PRISM_WORK_DRAFT_CONFLICT",
      );
      assert.equal(await code(() => store.updateDraft({ draftId: "d3", identity, payload })), "ERR_PRISM_WORK_DRAFT_CONFLICT");
      assert.equal(await code(() => store.approveDraft({ draftId: "d3", identity, approval })), "ERR_PRISM_WORK_DRAFT_CONFLICT");
      const executed = await store.markDraft({ draftId: "d3", identity, status: "executed" });
      assert.equal(executed.status, "executed");
    });
  }
});
