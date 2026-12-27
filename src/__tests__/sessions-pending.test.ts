import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import {
  askEveryTool,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  createSessionIndex,
  type OwnershipScope,
  SessionNotFoundError,
  type SessionStore,
  UnsupportedStoreCapabilityError,
  toolCallContent,
  providerDone,
  providerTextDelta,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

function agentWith(store: SessionStore, ownership: OwnershipScope, script: readonly ("call" | "text")[]) {
  let index = 0;
  return createAgent({
    id: "pending-agent",
    model: MODEL,
    ownership,
    slots: { store },
    hooks: askEveryTool(),
    tools: {
      add: [
        {
          name: "write",
          parameters: { type: "object", properties: { value: { type: "string" } } },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write", value: "done" }),
        },
      ],
    },
    packages: [
      providerPackage("mock-provider", [
        {
          id: "mock",
          async *generate() {
            const step = script[index++] ?? "text";
            if (step === "call") {
              yield { type: "tool_call" as const, call: toolCallContent("call-1", "write", { value: "ok" }) };
              yield providerDone();
              return;
            }
            yield providerTextDelta("finished");
            yield providerDone();
          },
        },
      ]),
    ],
  });
}

async function decisionIds(decisions: readonly { approvalId: string }[]) {
  return decisions.map((decision) => ({ approvalId: decision.approvalId, outcome: "allow_once" as const }));
}

describe("sessions.pending and the suspended filter (plan 269 Task 5)", () => {
  it("sessions_pending_returns_stored_decisions (a suspended run, a new agent over the same store)", async () => {
    const store = createMemorySessionStore();
    const ownership = { tenantId: "tenant-a", userId: "user-a" };
    const first = await agentWith(store, ownership, ["call"]);
    const suspended = await (await first.session({ id: "s", create: true })).run("go");
    assert.equal(suspended.status, "suspended");
    assert.ok(suspended.pending?.length);
    await first.dispose();

    const reopened = await agentWith(store, ownership, ["text"]);
    try {
      assert.deepEqual(await reopened.sessions.pending("s"), suspended.pending);
      const listed = await reopened.sessions.list({ suspended: true, limit: 10 });
      const summary = listed.items.find((item) => item.sessionId === "s");
      assert.ok(summary, "the suspended session is listed by the suspended filter");
      assert.equal(summary.suspended, true);
      const all = await reopened.sessions.list({ limit: 10 });
      assert.equal(all.items.find((item) => item.sessionId === "s")?.suspended, true);

      const session = await reopened.session({ id: "s" });
      const events = [];
      for await (const event of session.resume(await decisionIds(suspended.pending ?? []))) events.push(event);
      assert.equal(events.at(-1)?.type, "run.completed");
      assert.deepEqual(await reopened.sessions.pending("s"), []);
      assert.equal(
        (await reopened.sessions.list({ suspended: true, limit: 10 })).items.some((item) => item.sessionId === "s"),
        false,
      );
      assert.equal((await reopened.sessions.list({ limit: 10 })).items.find((item) => item.sessionId === "s")?.suspended, undefined);
    } finally {
      await reopened.dispose();
    }
  });

  it("sessions_pending_outside_scope_is_not_found", async () => {
    const store = createMemorySessionStore();
    const first = await agentWith(store, { tenantId: "tenant-a" }, ["call"]);
    await (await first.session({ id: "s", create: true })).run("go");
    await first.dispose();

    const other = await agentWith(store, { tenantId: "tenant-b" }, ["text"]);
    try {
      await assert.rejects(
        other.sessions.pending("s"),
        (error: unknown) => error instanceof SessionNotFoundError && error.sessionId === "s",
      );
      await assert.rejects(
        other.sessions.pending("missing"),
        (error: unknown) => error instanceof SessionNotFoundError && error.sessionId === "missing",
      );
      const unsuspended = await (await other.session({ id: "plain", create: true })).run("hello");
      assert.equal(unsuspended.status, "completed");
      assert.deepEqual(await other.sessions.pending("plain"), []);
    } finally {
      await other.dispose();
    }
  });

  it("list_suspended_returns_only_suspended_sessions and suspended_marker_clears_after_resume (memory and SQLite)", async () => {
    for (const store of [createMemorySessionStore(), createSqlitePersistence({ filename: ":memory:" })] as const) {
      const ownership = { tenantId: "tenant-a", userId: "user-a" };
      const first = await agentWith(store, ownership, ["call"]);
      const suspended = await (await first.session({ id: "s", create: true })).run("go");
      assert.equal(suspended.status, "suspended");
      const plainAgent = await agentWith(store, ownership, ["text"]);
      await (await plainAgent.session({ id: "plain", create: true })).run("hello");
      await plainAgent.dispose();
      await first.dispose();

      const reopened = await agentWith(store, ownership, ["text"]);
      try {
        assert.deepEqual(
          (await reopened.sessions.list({ suspended: true, limit: 10 })).items.map((item) => item.sessionId),
          ["s"],
        );
        const session = await reopened.session({ id: "s" });
        for await (const _event of session.resume(await decisionIds(suspended.pending ?? []))) {
          // resume completes
        }
        assert.deepEqual((await reopened.sessions.list({ suspended: true, limit: 10 })).items, []);
        assert.deepEqual(await reopened.sessions.pending("s"), []);
      } finally {
        await reopened.dispose();
      }
    }
  });

  it("list_suspended_on_store_without_capability_throws", async () => {
    const base = createMemorySessionStore();
    await base.append(createSessionEntry({ id: "e", sessionId: "s", kind: "label", label: "s" }));
    const store: SessionStore = {
      append: (entry, options) => base.append(entry, options),
      list: (id) => base.list(id),
      listSessions: (query) => base.listSessions!(query),
    };
    const index = createSessionIndex(store);
    await assert.rejects(
      index.list({ suspended: true }),
      (error: unknown) => error instanceof UnsupportedStoreCapabilityError && error.capability === "listSuspended",
    );
  });
});
