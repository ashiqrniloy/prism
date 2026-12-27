/**
 * Plan 223 Task 1: the prompt a compaction inside a run keeps is replayed by every store, whichever way it reads the
 * branch: JSONL lists it, SQLite walks its tail, and Postgres walks the same tail (`readBranchTail`) with an unordered
 * read by id. A second agent opens the session, so nothing comes from the first one's memory.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Compactor,
  createAgent,
  createMemorySessionStore,
  createSessionEntry,
  type Message,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionStore,
  toolCallContent,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { readBranchTail } from "../../../store-codecs/src/index.js";
import { createJsonlSessionStore } from "../../../store-jsonl/src/index.js";
import { createSqlitePersistence } from "../../../store-sqlite/src/index.js";

const model = { provider: "mock", model: "m" };
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

/** Keeps the newest round at the first compaction, then nothing: the prompt is outside the second one's tail read. */
function roundThenNothing(): Compactor {
  let round = 0;
  return {
    name: "round-then-nothing",
    compact({ entries, sessionId }) {
      round += 1;
      const kept = round === 1 ? 2 : 0;
      const data = { throughEntryId: entries.at(-1 - kept)?.id, keepEntryIds: entries.slice(entries.length - kept).map((e) => e.id) };
      return { summary: "s", entries: [createSessionEntry({ sessionId, kind: "compaction", summary: "s", data })] };
    },
  };
}

/** Postgres's branch read over a memory store: the shared walk, and its by-id read in no useful order. */
function walkedStore(): SessionStore {
  const inner = createMemorySessionStore();
  return {
    append: (entry, options) => inner.append(entry, options),
    list: (id) => inner.list(id),
    async readBranchPath(query) {
      const all = await inner.list(query.sessionId);
      const byId = new Map(all.map((entry) => [entry.id, entry]));
      if (query.from !== "compaction") return { items: all };
      const items = await readBranchTail(
        {
          async walk(seedId, stop) {
            const chain = [];
            for (let entry = byId.get(seedId); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
              chain.push(entry);
              if (stop && ("id" in stop ? entry.id === stop.id : entry.kind === stop.kind)) break;
            }
            return chain;
          },
          byIds: async (ids) => ids.flatMap((id) => byId.get(id) ?? []).reverse(),
        },
        query.leafId ?? all.at(-1)?.id ?? "",
      );
      return { items };
    },
  };
}

async function replays(store: SessionStore): Promise<void> {
  const requests: string[][] = [];
  const open = () =>
    createAgent({
      model,
      packages: [
        mockProvider(
          [
            [providerToolCall(toolCallContent("c1", "look", {})), providerDone()],
            [providerToolCall(toolCallContent("c2", "look", {})), providerDone()],
            [providerTextDelta("done"), providerDone()],
          ],
          {
            onRequest: (request) =>
              requests.push(request.messages.filter((message) => message.role !== "system").map((message) => message.role)),
          },
        ),
      ],
      slots: { store, compaction: roundThenNothing() },
      hooks: (hooks) => hooks.on("compaction.when", (payload) => ({ compact: payload.turn !== undefined })),
      tools: {
        add: [
          {
            name: "look",
            description: "Look.",
            parameters: { type: "object", properties: {} },
            execute: (_args: unknown, context: { readonly toolCallId: string }) => ({
              toolCallId: context.toolCallId,
              name: "look",
              value: "seen",
            }),
          },
        ],
      },
    });
  const agent = await open();
  const session = await agent.session({ id: "s", create: true });
  const result = await session.run([user("part one"), user("part two")]);
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  await agent.dispose();
  assert.deepEqual(requests, [
    ["user", "user"],
    ["assistant", "tool"],
    ["user", "user"],
  ]);
  const reader = await open();
  const messages = await (await reader.session({ id: "s" })).messages();
  await reader.dispose();
  const texts = messages.map((message) => (message.content[0]?.type === "text" ? message.content[0].text : message.role));
  assert.deepEqual(texts, ["part one", "part two", "done"]);
}

describe("a prompt kept by a mid-run compaction (plan 223 Task 1)", () => {
  it("is replayed from JSONL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-keeps-input-"));
    try {
      await replays(createJsonlSessionStore({ dir }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is replayed from SQLite", async () => {
    const store = createSqlitePersistence({ filename: ":memory:" });
    try {
      await replays(store);
    } finally {
      await store.close();
    }
  });

  it("is replayed by the branch walk SQLite and Postgres share", async () => {
    await replays(walkedStore());
  });
});
