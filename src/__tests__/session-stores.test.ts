import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { isSessionAppendConflict } from "../contracts-core/session.js";
import type { BranchReader, SessionEntry } from "../index.js";
import {
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  getSessionBranchEntries,
  listSessionBranches,
  rebuildSessionContext,
  SESSION_APPEND_CONFLICT_CODE,
  SessionAppendConflictError,
} from "../index.js";
import { readSessionSnapshot } from "../session-stores.js";
import { mockProvider } from "../testing/index.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const userMessage = { role: "user" as const, content: [{ type: "text" as const, text: "Hi" }] };
const assistantMessage = { role: "assistant" as const, content: [{ type: "text" as const, text: "Hello" }] };

function entry(id: string, parentId?: string): SessionEntry {
  return createSessionEntry({
    id,
    parentId,
    sessionId: "s1",
    timestamp: "2026-01-01T00:00:00.000Z",
    kind: "message",
    message: id === "a" ? userMessage : assistantMessage,
  });
}

describe("session store helpers", () => {
  it("uses cryptographic UUIDs for generated entry identifiers", () => {
    const ids = new Set(Array.from({ length: 32 }, () => createSessionEntry({ sessionId: "s1", kind: "label", label: "id" }).id));
    assert.equal(ids.size, 32);
    assert.ok([...ids].every((id) => /^entry_[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)));
  });

  it("session entry helper creates typed label model custom summary and compaction entries", () => {
    const now = () => new Date("2026-01-01T00:00:00.000Z");
    const createId = () => "entry_1";
    const entries = [
      createSessionEntry({ sessionId: "s1", kind: "label", label: "investigation", createId, now }),
      createSessionEntry({ id: "model", sessionId: "s1", kind: "model_change", model: { provider: "mock", model: "next" }, now }),
      createSessionEntry({ id: "custom", sessionId: "s1", kind: "custom", data: { ok: true }, now }),
      createSessionEntry({ id: "summary", sessionId: "s1", kind: "summary", summary: "Short recap", now }),
      createSessionEntry({ id: "compact", sessionId: "s1", kind: "compaction", summary: "Compacted", data: { through: "summary" }, now }),
    ];

    assert.equal(entries[0]?.id, "entry_1");
    assert.equal(entries[0]?.timestamp, "2026-01-01T00:00:00.000Z");
    assert.equal(entries[1]?.model?.model, "next");
    assert.deepEqual(
      entries.map((item) => item.kind),
      ["label", "model_change", "custom", "summary", "compaction"],
    );
  });

  it("rebuild session context uses only current leaf path", () => {
    const entries = [entry("a"), entry("b", "a"), entry("c", "a")];

    const snapshot = rebuildSessionContext(entries, { leafId: "c" });

    assert.deepEqual(
      snapshot.entries.map((item) => item.id),
      ["a", "c"],
    );
    assert.deepEqual(snapshot.messages, [userMessage, assistantMessage]);
  });

  it("list session branches returns leaf paths without mutating entries", () => {
    const entries = [entry("a"), entry("b", "a"), entry("c", "a")];
    const before = entries.map((item) => ({ ...item }));

    const branches = listSessionBranches(entries);

    assert.deepEqual(
      branches.map((branch) => branch.leafId),
      ["b", "c"],
    );
    assert.deepEqual(
      branches.map((branch) => branch.entries.map((item) => item.id)),
      [
        ["a", "b"],
        ["a", "c"],
      ],
    );
    assert.deepEqual(entries, before);
  });

  it("rebuild session context rejects missing parent or duplicate id", () => {
    assert.throws(() => getSessionBranchEntries([entry("a"), entry("a")]), /Duplicate session entry id: a/);
    assert.throws(() => rebuildSessionContext([entry("a", "missing")]), /Missing session parent: missing/);
  });

  it("memory session store round trips all entry kinds", async () => {
    const entries = [
      entry("message"),
      createSessionEntry({ id: "event", sessionId: "s1", kind: "event", event: { type: "run.started", sessionId: "s1", runId: "r1" } }),
      createSessionEntry({ id: "summary", sessionId: "s1", kind: "summary", summary: "recap" }),
      createSessionEntry({ id: "metadata", sessionId: "s1", kind: "metadata", data: { ok: true } }),
      createSessionEntry({ id: "model", sessionId: "s1", kind: "model_change", model: { provider: "mock", model: "next" } }),
      createSessionEntry({ id: "label", sessionId: "s1", kind: "label", label: "demo" }),
      createSessionEntry({ id: "custom", sessionId: "s1", kind: "custom", data: { custom: true } }),
      createSessionEntry({ id: "compaction", sessionId: "s1", kind: "compaction", summary: "short" }),
    ];
    const store = createMemorySessionStore(entries.slice(0, 1));
    for (const item of entries.slice(1)) await store.append(item);

    assert.deepEqual(
      (await store.list("s1")).map((item) => item.kind),
      ["message", "event", "summary", "metadata", "model_change", "label", "custom", "compaction"],
    );
    assert.equal((await store.get?.("custom"))?.id, "custom");
  });

  it("memory session store isolates session ids", async () => {
    const store = createMemorySessionStore([entry("a")]);
    await store.append(createSessionEntry({ id: "other", sessionId: "s2", kind: "custom" }));

    assert.deepEqual(
      (await store.list("s1")).map((item) => item.id),
      ["a"],
    );
    assert.deepEqual(
      (await store.list("s2")).map((item) => item.id),
      ["other"],
    );
  });

  it("memory session store rejects duplicate entry ids", async () => {
    const store = createMemorySessionStore([entry("a")]);

    await assert.rejects(store.append(entry("a")), /Duplicate session entry id: a/);
    assert.throws(() => createMemorySessionStore([entry("a"), entry("a")]), /Duplicate session entry id: a/);
  });

  it("memory session store snapshots initial and appended entries before indexing", async () => {
    const initial = createSessionEntry({
      id: "initial",
      sessionId: "s1",
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: "initial original" }] },
      metadata: { workspaceRoot: "/repo" },
    });
    const appended = createSessionEntry({
      id: "appended",
      parentId: "initial",
      sessionId: "s1",
      timestamp: "2026-01-02T00:00:00.000Z",
      kind: "message",
      message: { role: "assistant", content: [{ type: "text", text: "appended original" }] },
      metadata: { workspaceRoot: "/repo" },
    });
    const store = createMemorySessionStore([initial]);
    await store.append(appended, { expectedParentId: "initial", idempotencyKey: "request" });

    (initial as Mutable<SessionEntry>).id = "changed";
    (initial as Mutable<SessionEntry>).sessionId = "other";
    (appended as Mutable<SessionEntry>).parentId = "missing";
    for (const input of [initial, appended]) {
      const block = input.message?.content[0];
      if (block?.type === "text") (block as { text: string }).text = "changed";
      (input.metadata as { workspaceRoot: string }).workspaceRoot = "/other";
    }

    assert.deepEqual(
      (await store.list("s1")).map(({ id, parentId, message }) => [id, parentId, message?.content[0]]),
      [
        ["initial", undefined, { type: "text", text: "initial original" }],
        ["appended", "initial", { type: "text", text: "appended original" }],
      ],
    );
    assert.equal((await store.get?.("initial"))?.id, "initial");
    assert.equal((await store.list("other")).length, 0);
    assert.deepEqual(
      (await store.readBranchPath?.({ sessionId: "s1", leafId: "appended" }))?.items.map((item) => item.id),
      ["initial", "appended"],
    );
    for (const [query, entryId] of [
      ["initial original", "initial"],
      ["appended original", "appended"],
    ]) {
      const result = await store.searchSessions?.({ workspaceRoot: "/repo", query, kind: "message" });
      assert.equal(result?.items[0]?.entryId, entryId);
      assert.match(result?.items[0]?.snippet ?? "", /original/);
    }
    await assert.rejects(store.append(createSessionEntry({ id: "initial", sessionId: "s1", kind: "label" })), /Duplicate session entry id/);
    await assert.rejects(
      store.append(createSessionEntry({ id: "uncloneable", sessionId: "s1", kind: "custom", data: { fn: () => 1 } }), {
        idempotencyKey: "clone-failure",
      }),
    );
    assert.equal(await store.get?.("uncloneable"), undefined);
    await store.append(createSessionEntry({ id: "after-failure", sessionId: "s1", kind: "label", label: "ok" }), {
      idempotencyKey: "clone-failure",
    });
  });

  it("memory session store list and get return defensive copies", async () => {
    const original = createSessionEntry({
      id: "a",
      sessionId: "s1",
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "message",
      message: { role: "user", content: [{ type: "text", text: "Hi" }] },
    });
    const store = createMemorySessionStore([original]);
    const list = (await store.list("s1")) as unknown as SessionEntry[];
    list.length = 0;
    assert.equal((await store.list("s1")).length, 1);

    const list2 = (await store.list("s1")) as unknown as Mutable<SessionEntry>[];
    list2[0]!.id = "mutated";
    (list2[0]!.message!.content as unknown as { type: string; text: string }[])[0] = { type: "text", text: "mutated" };
    assert.equal((await store.get?.("a"))?.id, "a");

    const got = (await store.get?.("a")) as unknown as Mutable<SessionEntry> | undefined;
    if (got?.kind === "message" && got.message) {
      (got.message.content as unknown as { type: string; text: string }[])[0] = { type: "text", text: "mutated" };
    }
    const refetched = await store.get?.("a");
    assert.equal(
      refetched?.kind === "message" && refetched.message ? (refetched.message.content[0] as { text: string }).text : undefined,
      "Hi",
    );
  });

  it("getSessionBranchEntries returns defensive copies", () => {
    const entries = [entry("a"), entry("b", "a")];
    const branch = [...getSessionBranchEntries(entries, { leafId: "b" })] as unknown as Mutable<SessionEntry>[];
    branch[0]!.id = "mutated";
    (branch[0]!.message!.content as unknown as { type: string; text: string }[])[0] = { type: "text", text: "mutated" };
    assert.equal(entries[0]!.id, "a");
    assert.equal((entries[0]!.message!.content[0] as { text: string }).text, "Hi");
  });

  it("rebuildSessionContext returns defensive copies", () => {
    const entries = [entry("a"), entry("b", "a")];
    const snapshot = rebuildSessionContext(entries, { leafId: "b" });
    (snapshot.entries as unknown as Mutable<SessionEntry>[])[0]!.id = "mutated";
    (snapshot.messages[0]!.content as unknown as { type: string; text: string }[])[0] = { type: "text", text: "mutated" };
    assert.equal(entries[0]!.id, "a");
    assert.equal((entries[0]!.message!.content[0] as { text: string }).text, "Hi");
  });

  it("memory session store preserves branch parent links", async () => {
    const store = createMemorySessionStore([entry("a"), entry("b", "a"), entry("c", "a")]);

    assert.deepEqual(
      listSessionBranches(await store.list("s1")).map((branch) => branch.leafId),
      ["b", "c"],
    );
  });
});

describe("branch reader overloads (DB-friendly path)", () => {
  it("getSessionBranchEntries(reader) returns the ancestor chain in order across pages", async () => {
    const a = entry("a");
    const b = entry("b", "a");
    const c = entry("c", "b");
    const queries: Parameters<BranchReader>[0][] = [];
    // reader yields leaf-first, across two pages, to prove ordering + pagination tolerance
    const reader: BranchReader = async (query) => {
      queries.push(query);
      if (!query.cursor) return { items: [c, b], nextCursor: "p2" };
      return { items: [a] };
    };
    const branch = await getSessionBranchEntries(reader, { sessionId: "s1", leafId: "c", limit: 2 });
    assert.deepEqual(
      branch.map((e) => e.id),
      ["a", "b", "c"],
    );
    assert.deepEqual(queries, [
      { sessionId: "s1", leafId: "c", limit: 2 },
      { sessionId: "s1", leafId: "c", limit: 2, cursor: "p2" },
    ]);
  });

  it("getSessionBranchEntries(reader) still rejects a missing parent", async () => {
    const c = entry("c", "b"); // b never returned -> broken chain
    const reader = async () => ({ items: [c] });
    await assert.rejects(() => getSessionBranchEntries(reader, { sessionId: "s1", leafId: "c" }), /Missing session parent: b/);
  });

  it("rebuildSessionContext(reader) yields the same snapshot as the sync path", async () => {
    const a = entry("a");
    const b = entry("b", "a");
    const all = [a, b];
    const reader = async () => ({ items: [b, a] });
    const viaReader = await rebuildSessionContext(reader, { sessionId: "s1", leafId: "b" });
    const viaSync = rebuildSessionContext(all, { leafId: "b" });
    assert.deepEqual(viaReader.messages, viaSync.messages);
    assert.deepEqual(
      viaReader.entries.map((e) => e.id),
      viaSync.entries.map((e) => e.id),
    );
    assert.equal(viaReader.leafId, viaSync.leafId);
  });

  it("array input stays synchronous (overload dispatch)", () => {
    const result = getSessionBranchEntries([entry("a")], { leafId: "a" });
    assert.ok(!(result instanceof Promise));
    assert.equal(result[0]!.id, "a");
  });
});

describe("atomic append guards (memory store)", () => {
  it("throws SessionAppendConflictError when expectedParentId does not exist", async () => {
    const store = createMemorySessionStore();
    const orphan = createSessionEntry({ sessionId: "s1", kind: "label", label: "orphan" });
    await assert.rejects(
      () => store.append(orphan, { expectedParentId: "missing" }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.expectedParentId === "missing",
    );
    // nothing appended
    assert.equal((await store.list("s1")).length, 0);
  });

  it("accepts append when expectedParentId exists (branching from any leaf, not just the tip)", async () => {
    const store = createMemorySessionStore();
    const root = createSessionEntry({ sessionId: "s1", kind: "label", label: "root" });
    await store.append(root);
    const tip = createSessionEntry({ sessionId: "s1", parentId: root.id, kind: "label", label: "tip" });
    await store.append(tip);
    // Branching from the NON-tip root must succeed (existence validation, not tip-CAS).
    const branch = createSessionEntry({ sessionId: "s1", parentId: root.id, kind: "label", label: "branch" });
    await store.append(branch, { expectedParentId: root.id });
    assert.equal((await store.list("s1")).length, 3);
  });

  it("rejects expectedParentId pointing at another session's entry", async () => {
    const store = createMemorySessionStore();
    const foreign = createSessionEntry({ sessionId: "sA", kind: "label", label: "foreign" });
    await store.append(foreign);
    const orphan = createSessionEntry({ sessionId: "sB", parentId: foreign.id, kind: "label", label: "orphan" });
    await assert.rejects(
      () => store.append(orphan, { expectedParentId: foreign.id }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.expectedParentId === foreign.id,
    );
    // The unreadable write never landed.
    assert.equal((await store.list("sB")).length, 0);
    assert.equal((await store.list("sA")).length, 1);
  });

  it("forgets idempotency keys older than 4096", async () => {
    const store = createMemorySessionStore();
    for (let i = 0; i < 5_000; i++) {
      await store.append(createSessionEntry({ id: `e${i}`, sessionId: "s1", kind: "label", label: String(i) }), {
        idempotencyKey: `k${i}`,
      });
    }
    await store.append(createSessionEntry({ id: "replay-old", sessionId: "s1", kind: "label", label: "old" }), {
      idempotencyKey: "k0",
    });
    await assert.rejects(
      () =>
        store.append(createSessionEntry({ id: "replay-new", sessionId: "s1", kind: "label", label: "new" }), { idempotencyKey: "k4999" }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
    );
  });

  it("deduplicates an exact retry at the same position by idempotencyKey", async () => {
    const store = createMemorySessionStore();
    const root = createSessionEntry({ sessionId: "s1", kind: "label", label: "root" });
    await store.append(root, { idempotencyKey: "k1" });
    await assert.rejects(
      () => store.append(createSessionEntry({ id: "dup", sessionId: "s1", kind: "label", label: "dup" }), { idempotencyKey: "k1" }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
    );
    assert.equal((await store.list("s1")).length, 1);
  });

  it("does not collapse distinct linear appends sharing a run-level idempotencyKey", async () => {
    const store = createMemorySessionStore();
    const a = createSessionEntry({ sessionId: "s1", kind: "label", label: "a" });
    await store.append(a, { idempotencyKey: "run-1" });
    const b = createSessionEntry({ sessionId: "s1", parentId: a.id, kind: "label", label: "b" });
    await store.append(b, { idempotencyKey: "run-1", expectedParentId: a.id });
    assert.equal((await store.list("s1")).length, 2);
  });

  it("a rejected append leaves the existing chain's parent order untouched (atomicity)", async () => {
    // Roadmap goal: two workers on the same branch cannot silently corrupt parent order.
    // Existence-validation (Task 3 deviation from tip-CAS) guarantees no entry ends up with a
    // dangling parent, and a rejected append writes nothing, so the surviving chain is intact.
    const store = createMemorySessionStore();
    const root = createSessionEntry({ sessionId: "s1", kind: "label", label: "root" });
    await store.append(root);
    const tip = createSessionEntry({ sessionId: "s1", parentId: root.id, kind: "label", label: "tip" });
    await store.append(tip);

    // A second writer races in with a stale/dangling expectedParentId. It must be rejected.
    const orphan = createSessionEntry({ id: "orphan", sessionId: "s1", parentId: "ghost", kind: "label", label: "orphan" });
    await assert.rejects(
      () => store.append(orphan, { expectedParentId: "ghost" }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.expectedParentId === "ghost",
    );

    const after = await store.list("s1");
    assert.equal(after.length, 2, "rejected append wrote nothing");
    // Parent order of the surviving chain is unchanged: root <- tip still resolves tip.parentId === root.id.
    const survivors = getSessionBranchEntries(after, { leafId: tip.id });
    assert.deepEqual(
      survivors.map((e) => e.id),
      [root.id, tip.id],
    );
    assert.equal(
      after.some((e) => e.id === "orphan"),
      false,
      "orphan was not persisted",
    );
  });
});

describe("memory readBranchPath", () => {
  it("returns an empty page for an unknown session and rejects an unknown leaf", async () => {
    const store = createMemorySessionStore();
    const read = store.readBranchPath;
    if (read === undefined) throw new Error("memory store missing readBranchPath");
    assert.deepEqual(await read({ sessionId: "missing" }), { items: [] });
    await store.append(entry("a"));
    await assert.rejects(() => read({ sessionId: "s1", leafId: "nope" }), /Unknown session leaf: nope/);
    await assert.rejects(() => read({ sessionId: "s1", cursor: "nope" }), /Invalid branch pagination cursor/);
  });

  it("pages the ancestor chain root→leaf and resumes from the offset cursor", async () => {
    const store = createMemorySessionStore();
    await store.append(entry("root"));
    await store.append(entry("mid", "root"));
    await store.append(entry("leaf", "mid"));
    await store.append(entry("fork", "root"));

    const page = await store.readBranchPath?.({ sessionId: "s1", leafId: "leaf", limit: 2 });
    assert.deepEqual(
      page?.items.map((item) => item.id),
      ["root", "mid"],
    );
    assert.equal(page?.nextCursor, "2");
    const rest = await store.readBranchPath?.({ sessionId: "s1", leafId: "leaf", cursor: page?.nextCursor });
    assert.deepEqual(
      rest?.items.map((item) => item.id),
      ["leaf"],
    );
    assert.equal(rest?.nextCursor, undefined);

    const fork = await store.readBranchPath?.({ sessionId: "s1", leafId: "fork" });
    assert.deepEqual(
      fork?.items.map((item) => item.id),
      ["root", "fork"],
    );
  });

  it("defaults to the latest tip, not the last append", async () => {
    const store = createMemorySessionStore();
    await store.append(
      createSessionEntry({ id: "root", sessionId: "s1", timestamp: "2026-01-01T00:00:00.000Z", kind: "label", label: "root" }),
    );
    await store.append(
      createSessionEntry({
        id: "late",
        parentId: "root",
        sessionId: "s1",
        timestamp: "2026-01-03T00:00:00.000Z",
        kind: "label",
        label: "late",
      }),
    );
    await store.append(
      createSessionEntry({
        id: "early",
        parentId: "root",
        sessionId: "s1",
        timestamp: "2026-01-02T00:00:00.000Z",
        kind: "label",
        label: "early",
      }),
    );
    const page = await store.readBranchPath?.({ sessionId: "s1" });
    assert.equal(page?.items.at(-1)?.id, "late");
  });

  it("detaches snapshot messages from the store", async () => {
    const store = createMemorySessionStore([entry("a")]);
    const readBranchPath = store.readBranchPath;
    if (readBranchPath === undefined) throw new Error("memory store missing readBranchPath");
    const read = readBranchPath.bind(store);
    const snap = await rebuildSessionContext(read, { sessionId: "s1", leafId: "a" });
    const block = snap.messages[0]?.content[0] as { type: string; text: string } | undefined;
    assert.equal(block?.type, "text");
    if (block) block.text = "mutated";
    const again = await rebuildSessionContext(read, { sessionId: "s1", leafId: "a" });
    const next = again.messages[0]?.content[0];
    assert.equal(next?.type === "text" ? next.text : undefined, "Hi");
  });

  it("snapshot() clones each branch entry once and does not list()", async () => {
    const store = createMemorySessionStore();
    let parent: string | undefined;
    for (let i = 0; i < 5000; i++) {
      const id = `e${i}`;
      await store.append(
        createSessionEntry({
          id,
          parentId: parent,
          sessionId: "s1",
          timestamp: "2026-01-01T00:00:00.000Z",
          kind: "message",
          message: { role: "user", content: [{ type: "text", text: `m${i}` }] },
        }),
      );
      parent = id;
    }
    let listed = 0;
    const readBranchPath = store.readBranchPath;
    if (readBranchPath === undefined) throw new Error("memory store missing readBranchPath");
    const wrapped = {
      append: store.append.bind(store),
      list: async (id: string) => {
        listed++;
        return store.list(id);
      },
      get: store.get?.bind(store),
      searchSessions: store.searchSessions?.bind(store),
      readBranchPath: readBranchPath.bind(store),
    };
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [mockProvider()],
      slots: { store: wrapped },
    });
    const slot = globalThis as { structuredClone: typeof structuredClone };
    const orig = slot.structuredClone;
    let clones = 0;
    slot.structuredClone = ((value: unknown) => {
      clones++;
      return orig(value);
    }) as typeof structuredClone;
    try {
      const listedBefore = listed;
      // Plan 230 Task 3: the open's read is the session's first snapshot, so the branch is read once in all.
      const session = await agent.session({ id: "s1", leafId: parent, create: true });
      const snap = await (session as unknown as { snapshot(): Promise<{ messages: readonly unknown[] }> }).snapshot();
      assert.equal(snap.messages.length, 5000);
      assert.equal(clones, 5000);
      assert.equal(listed, listedBefore);
    } finally {
      slot.structuredClone = orig;
    }
  });
});

describe("isSessionAppendConflict", () => {
  it("returns true only for errors carrying the session_append_conflict code", () => {
    const conflict = new SessionAppendConflictError({
      code: SESSION_APPEND_CONFLICT_CODE,
      expectedParentId: "p1",
      currentLeafId: "p2",
    });
    assert.equal(isSessionAppendConflict(conflict), true);
    assert.equal(conflict.code, "session_append_conflict");
    assert.equal(conflict.conflict.currentLeafId, "p2");

    // A plain Error whose message happens to mention the code is NOT recognized.
    assert.equal(isSessionAppendConflict(new Error("session append conflict: boom")), false);
    // A non-Error object carrying the code is NOT recognized (guard narrows to the Error class).
    assert.equal(isSessionAppendConflict({ code: "session_append_conflict" }), false);
    assert.equal(isSessionAppendConflict(null), false);
    assert.equal(isSessionAppendConflict(undefined), false);
    assert.equal(isSessionAppendConflict(42), false);
  });
});

describe("plan 255 Task 14: one compaction-data check and the idempotency key", () => {
  it("malformed_compaction_entry_rejected_by_store_snapshot", async () => {
    const store = createMemorySessionStore();
    const first = createSessionEntry({ sessionId: "s1", kind: "message", message: userMessage });
    const second = createSessionEntry({ sessionId: "s1", parentId: first.id, kind: "message", message: assistantMessage });
    // `strategy` must be a string; the store path once accepted this entry because its check skipped the field.
    const compaction = createSessionEntry({
      sessionId: "s1",
      parentId: second.id,
      kind: "compaction",
      summary: "summary",
      data: { throughEntryId: second.id, strategy: 7 },
    });
    for (const entry of [first, second, compaction]) await store.append(entry);
    const read = store.readBranchPath?.bind(store) ?? assert.fail("the memory store reads branch paths");
    const reader: BranchReader = (query) => read(query);
    const snapshots = [
      rebuildSessionContext(await store.list("s1")),
      await rebuildSessionContext(reader, { sessionId: "s1" }),
      await readSessionSnapshot(store, { sessionId: "s1" }),
    ];
    for (const snapshot of snapshots) {
      assert.deepEqual(snapshot.summaries, [], "the malformed compaction is not a compaction");
      assert.equal(snapshot.messages.length, 2, "no message is dropped behind it");
    }
  });

  it("idempotency_key_retry_behavior_matches_docs", async () => {
    // docs/agent.md: a second append with the same key at the same parent rejects as a duplicate; another parent does not.
    const store = createMemorySessionStore();
    const root = createSessionEntry({ sessionId: "s1", kind: "label", label: "root" });
    await store.append(root);
    const a = createSessionEntry({ sessionId: "s1", parentId: root.id, kind: "label", label: "a" });
    await store.append(a, { idempotencyKey: "run-1", expectedParentId: root.id, tip: true });
    await assert.rejects(
      () =>
        store.append(createSessionEntry({ sessionId: "s1", parentId: root.id, kind: "label", label: "retry" }), {
          idempotencyKey: "run-1",
          expectedParentId: root.id,
          tip: true,
        }),
      (error: unknown) => isSessionAppendConflict(error) && error.conflict.idempotencyDuplicate === true,
    );
    const b = createSessionEntry({ sessionId: "s1", parentId: a.id, kind: "label", label: "b" });
    await store.append(b, { idempotencyKey: "run-1", expectedParentId: a.id, tip: true });
    assert.deepEqual(
      (await store.list("s1")).map((entry) => entry.label),
      ["root", "a", "b"],
    );
  });
});
