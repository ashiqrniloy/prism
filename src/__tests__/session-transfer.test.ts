import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonlSessionStore } from "@arnilo/prism-extensions/store-jsonl";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";
import {
  askEveryTool,
  copySessions,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  exportSession,
  importSession,
  type OwnershipScope,
  providerDone,
  providerTextDelta,
  type SessionEntry,
  SessionImportError,
  SessionNotFoundError,
  type SessionStore,
  toolCallContent,
} from "../index.js";
import { providerPackage } from "../provider-kit/index.js";

const MODEL = { provider: "mock", model: "demo" } as const;

async function collect(entries: AsyncIterable<SessionEntry>): Promise<SessionEntry[]> {
  const out: SessionEntry[] = [];
  for await (const entry of entries) out.push(entry);
  return out;
}

function storedEntry(
  id: string,
  parentId: string | undefined,
  sessionId: string,
  at: number,
  extra: Partial<SessionEntry> = {},
): SessionEntry {
  return createSessionEntry({
    id,
    parentId,
    sessionId,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
    kind: "message",
    message: { role: parentId === undefined ? "user" : "assistant", content: [{ type: "text", text: id }] },
    ...extra,
  });
}

function agentWith(store: SessionStore, ownership: OwnershipScope, script: readonly ("call" | "text")[]) {
  let index = 0;
  return createAgent({
    id: "session-transfer-agent",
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

async function decisionsOf(decisions: readonly { approvalId: string }[]) {
  return decisions.map((decision) => ({ approvalId: decision.approvalId, outcome: "allow_once" as const }));
}

describe("session transfer and migrator (plan 269 Task 6)", () => {
  it("exported_session_imports_identically", async () => {
    const ownership: OwnershipScope = { tenantId: "tenant-a", accountId: "acct-1" };
    const source = createMemorySessionStore();
    const entries = [
      storedEntry("e1", undefined, "src", 1, { metadata: { ...ownership, custom: "kept" } }),
      storedEntry("e2", "e1", "src", 2, { kind: "summary", summary: "recap", metadata: { ...ownership } }),
      storedEntry("e3", "e2", "src", 3, { kind: "label", label: "last", metadata: { ...ownership } }),
    ];
    for (const entry of entries) await source.append(entry);

    assert.deepEqual(await collect(exportSession(source, "src", { ownership })), entries);
    await assert.rejects(
      () => collect(exportSession(source, "src", { ownership: { tenantId: "tenant-b" } })),
      (error: unknown) => error instanceof SessionNotFoundError && error.sessionId === "src",
    );
    await assert.rejects(
      () => collect(exportSession(source, "missing")),
      (error: unknown) => error instanceof SessionNotFoundError && error.sessionId === "missing",
    );

    const target = createMemorySessionStore();
    assert.equal(await importSession(target, exportSession(source, "src", { ownership }), { ownership, onExisting: "fail" }), "imported");
    assert.deepEqual(await target.list("src"), entries);
  });

  it("import_into_existing_session_fails_or_skips", async () => {
    const ownership: OwnershipScope = { tenantId: "tenant-a" };
    const target = createMemorySessionStore();
    const existing = storedEntry("old", undefined, "s1", 1, { metadata: { ...ownership } });
    await target.append(existing);
    const incoming = [storedEntry("new", undefined, "s1", 2, { metadata: { ...ownership } })];
    await assert.rejects(
      () => importSession(target, incoming, { ownership, onExisting: "fail" }),
      (error: unknown) => error instanceof SessionImportError && error.code === "session_exists" && error.sessionId === "s1",
    );
    assert.deepEqual(await target.list("s1"), [existing]);
    assert.equal(await importSession(target, incoming, { ownership, onExisting: "skip" }), "skipped");
    assert.deepEqual(await target.list("s1"), [existing]);

    const source = createMemorySessionStore();
    const sourceEntry = storedEntry("new", undefined, "s1", 2, { metadata: { ...ownership } });
    await source.append(sourceEntry);
    const report = await copySessions({ from: source, to: target, ids: ["s1"], ownership, onExisting: "skip" });
    assert.deepEqual(report, { copied: 0, skipped: 1, failed: [] });
    assert.deepEqual(await target.list("s1"), [existing]);
  });

  it("import_validates_single_session_parents_and_ownership", async () => {
    const ownership: OwnershipScope = { tenantId: "tenant-a" };
    const entry = (id: string, parentId?: string, sessionId = "s1", tenantId = "tenant-a") =>
      storedEntry(id, parentId, sessionId, 1, { metadata: { tenantId } });

    const cases: readonly [string, readonly SessionEntry[], string][] = [
      ["empty", [], "invalid_entries"],
      ["two sessions", [entry("a", undefined, "s1"), entry("b", undefined, "s2")], "invalid_entries"],
      ["duplicate ids", [entry("a"), entry("a", "a")], "invalid_entries"],
      ["dangling parent", [entry("a"), entry("b", "missing")], "invalid_entries"],
      ["later parent", [entry("b", "a"), entry("a")], "invalid_entries"],
      ["outside ownership", [entry("a", undefined, "s1", "tenant-b")], "ownership_scope"],
    ];
    for (const [name, entries, code] of cases) {
      const target = createMemorySessionStore();
      await assert.rejects(
        () => importSession(target, entries, { ownership, onExisting: "fail" }),
        (error: unknown) => error instanceof SessionImportError && error.code === code,
        name,
      );
      assert.equal((await target.list("s1")).length, 0, `${name} must write nothing`);
    }
  });

  it("fallback_append_reports_partial_write_with_last_written_id", async () => {
    const ownership: OwnershipScope = { tenantId: "tenant-a" };
    const entries = [
      storedEntry("a", undefined, "s1", 1, { metadata: { ...ownership } }),
      storedEntry("b", "a", "s1", 2, { metadata: { ...ownership } }),
    ];
    const inner = createMemorySessionStore();

    // A store-side failure after the first append is reported as a partial write.
    let appends = 0;
    const failing: SessionStore = {
      async append(entry, options) {
        appends += 1;
        if (appends === 2) throw new Error("store append failed");
        await inner.append(entry, options);
      },
      list: (id) => inner.list(id),
    };
    await assert.rejects(
      () => importSession(failing, entries, { ownership, onExisting: "fail" }),
      (error: unknown) =>
        error instanceof SessionImportError &&
        error.code === "partial_write" &&
        error.sessionId === "s1" &&
        error.lastWrittenId === "a" &&
        error.cause instanceof Error,
    );
    assert.deepEqual(
      (await inner.list("s1")).map((item) => item.id),
      ["a"],
    );

    // A late validation failure on the fallback also keeps the first written id.
    const target = createMemorySessionStore();
    const badFallback: SessionStore = {
      append: (entry, options) => target.append(entry, options),
      list: (id) => target.list(id),
    };
    const badSecond = [entries[0], storedEntry("b", "a", "s1", 2, { metadata: { tenantId: "tenant-b" } })];
    await assert.rejects(
      () => importSession(badFallback, badSecond, { ownership, onExisting: "fail" }),
      (error: unknown) =>
        error instanceof SessionImportError &&
        error.code === "partial_write" &&
        error.lastWrittenId === "a" &&
        error.cause instanceof SessionImportError &&
        error.cause.code === "ownership_scope",
    );
    assert.deepEqual(
      (await target.list("s1")).map((item) => item.id),
      ["a"],
    );

    // A clean fallback import still succeeds and writes every entry in order.
    const clean = createMemorySessionStore();
    const cleanFallback: SessionStore = {
      append: (entry, options) => clean.append(entry, options),
      list: (id) => clean.list(id),
    };
    assert.equal(await importSession(cleanFallback, entries, { ownership, onExisting: "fail" }), "imported");
    assert.deepEqual(await clean.list("s1"), entries);
  });

  it("copied_suspended_session_resumes_in_target", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-session-transfer-"));
    const ownership: OwnershipScope = { tenantId: "tenant-a", userId: "user-a" };
    const jsonl = createJsonlSessionStore({ dir });
    const sqlite = createSqlitePersistence({ filename: ":memory:" });
    try {
      const first = await agentWith(jsonl, ownership, ["call"]);
      const suspended = await (await first.session({ id: "transfer-me", create: true })).run("go");
      assert.equal(suspended.status, "suspended");
      assert.ok(suspended.pending?.length);
      await first.dispose();

      const report = await copySessions({ from: jsonl, to: sqlite, ownership, onExisting: "fail" });
      assert.deepEqual(report, { copied: 1, skipped: 0, failed: [] });
      const sourceEntries = await jsonl.list("transfer-me");
      const targetEntries = await sqlite.list("transfer-me");
      assert.deepEqual(
        targetEntries.map(({ id, parentId, sessionId, timestamp, kind, metadata }) => ({
          id,
          parentId,
          sessionId,
          timestamp,
          kind,
          metadata,
        })),
        sourceEntries.map(({ id, parentId, sessionId, timestamp, kind, metadata }) => ({
          id,
          parentId,
          sessionId,
          timestamp,
          kind,
          metadata,
        })),
      );

      const reopened = await agentWith(sqlite, ownership, ["text"]);
      try {
        assert.deepEqual(await reopened.sessions.pending("transfer-me"), suspended.pending);
        const session = await reopened.session({ id: "transfer-me" });
        const events: string[] = [];
        for await (const event of session.resume(await decisionsOf(suspended.pending ?? []))) events.push(event.type);
        assert.equal(events.at(-1), "run.completed");
        assert.deepEqual(await reopened.sessions.pending("transfer-me"), []);
      } finally {
        await reopened.dispose();
      }
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("copy_sessions_reports_one_failure_and_continues", async () => {
    const base = createMemorySessionStore();
    await base.append(storedEntry("good-1", undefined, "good", 1));
    await base.append(storedEntry("good-2", "good-1", "good", 2));
    await base.append(storedEntry("bad-1", undefined, "bad", 3));
    // Force one-id pages while reporting corrupt on export of "bad".
    const source: SessionStore = {
      append: (entry, options) => base.append(entry, options),
      list: (id) => (id === "bad" ? Promise.reject(new Error("corrupt session file")) : base.list(id)),
      listSessions: (query) => base.listSessions!({ ...query, limit: 1 }),
    };
    const target = createMemorySessionStore();
    const progress: string[] = [];
    const report = await copySessions({
      from: source,
      to: target,
      onExisting: "fail",
      onProgress: (item) => progress.push(`${item.id}:${item.status}`),
    });
    assert.equal(report.copied, 1);
    assert.equal(report.skipped, 0);
    assert.equal(report.failed.length, 1);
    assert.equal(report.failed[0]?.id, "bad");
    assert.match(
      String(report.failed[0]?.error instanceof Error ? report.failed[0].error.message : report.failed[0]?.error),
      /corrupt session file/,
    );
    assert.deepEqual(
      (await target.list("good")).map((entry) => entry.id),
      ["good-1", "good-2"],
    );
    assert.deepEqual(await target.list("bad"), []);
    assert.deepEqual([...progress].sort(), ["bad:failed", "good:copied"]);
  });

  it("examples_demos_run_to_completion_and_emit_no_secret", () => {
    const root = join(import.meta.dirname, "../..");
    const result = spawnSync(process.execPath, ["examples/migrate-sessions.ts"], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, NODE_ENV: "test" },
    });
    assert.equal(result.status, 0, `migrate-sessions exited ${result.status}\n${result.stderr}`);
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    const payload = JSON.parse(line) as {
      copied: number;
      skipped: number;
      failed: readonly { id: string }[];
      turn: { status: string };
    };
    assert.equal(payload.copied, 1);
    assert.equal(payload.skipped, 0);
    assert.equal(payload.failed.length, 1);
    assert.equal(payload.failed[0]?.id, "corrupt");
    assert.equal(payload.turn.status, "completed");
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /(?:sk-|AIza|ghp_)[A-Za-z0-9_-]{8,}/);
  });
});
