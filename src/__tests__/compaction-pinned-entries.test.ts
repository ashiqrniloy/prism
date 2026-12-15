/**
 * Plan 255 Task 14: compaction pins the newest `run_checkpoint`, the oldest links entry and the newest `session_limits`
 * before `throughEntryId` through one helper, in the order the three separate helpers used.
 */
import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  type CompactionEntryData,
  type Compactor,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  SESSION_LINKS_DATA_KEY,
  type SessionEntry,
} from "../index.js";
import { mockProvider } from "../testing/index.js";

const limitsData = (runs: number) => ({ schemaVersion: 1, runs, totalTokens: 0, cost: 0 });
const message = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });

/** Appends `specs` as one linear chain on session `s` and returns the entries. */
async function chain(
  store: ReturnType<typeof createMemorySessionStore>,
  specs: Omit<SessionEntry, "id" | "sessionId" | "parentId" | "timestamp">[],
) {
  const entries: SessionEntry[] = [];
  for (const spec of specs) {
    const entry = createSessionEntry({ ...spec, sessionId: "s", parentId: entries.at(-1)?.id } as Parameters<typeof createSessionEntry>[0]);
    await store.append(entry);
    entries.push(entry);
  }
  return (index: number): string => entries[index]?.id ?? assert.fail(`no entry ${index}`);
}

/** Compacts session `s` through `throughId`, keeping `keep`, and returns the stored compaction data. */
async function compactThrough(store: ReturnType<typeof createMemorySessionStore>, throughId: string, keep: string[]) {
  const compactor: Compactor = {
    name: "through",
    compact(context) {
      return {
        summary: "summary",
        entries: [
          createSessionEntry({
            sessionId: context.sessionId,
            kind: "compaction",
            summary: "summary",
            data: { throughEntryId: throughId, keepEntryIds: keep },
          }),
        ],
      };
    },
  };
  const agent = await createAgent({
    id: "a",
    model: { provider: "mock", model: "m" },
    packages: [mockProvider([])],
    slots: { store, compaction: compactor },
  });
  await (await agent.session({ id: "s" })).compact();
  await agent.dispose();
  const entry = (await store.list("s")).filter((candidate) => candidate.kind === "compaction").at(-1);
  return (entry?.data as CompactionEntryData | undefined)?.keepEntryIds ?? assert.fail("no compaction entry");
}

describe("compaction pins (plan 255 Task 14)", () => {
  it("compaction_keeps_newest_checkpoint_limits_and_links", async () => {
    const store = createMemorySessionStore();
    const id = await chain(store, [
      { kind: "metadata", data: { [SESSION_LINKS_DATA_KEY]: {} } },
      { kind: "message", message: message("one") },
      { kind: "run_checkpoint", data: { n: 1 } },
      { kind: "session_limits", data: limitsData(1) },
      { kind: "run_checkpoint", data: { n: 2 } },
      { kind: "session_limits", data: limitsData(2) },
      { kind: "message", message: message("two") },
      { kind: "message", message: message("three") },
      { kind: "message", message: message("four") },
    ]);
    const kept = await compactThrough(store, id(7), ["kept"]);
    // Links first (prepended), then the compactor's own ids, the newest checkpoint (4), the newest limits (5);
    // the older checkpoint (2) and limits (3) are not pinned.
    assert.deepEqual(kept, [id(0), "kept", id(4), id(5)]);
  });

  it("an entry at or after throughEntryId and an id already kept are not pinned again", async () => {
    const store = createMemorySessionStore();
    const id = await chain(store, [
      { kind: "message", message: message("one") },
      { kind: "run_checkpoint", data: { n: 1 } },
      { kind: "message", message: message("two") },
      { kind: "session_limits", data: limitsData(1) },
      { kind: "message", message: message("three") },
    ]);
    // The checkpoint (1) is already kept; the limits (3) sit after throughEntryId (2), inside the kept span.
    const kept = await compactThrough(store, id(2), [id(1)]);
    assert.deepEqual(kept, [id(1)]);
  });
});
