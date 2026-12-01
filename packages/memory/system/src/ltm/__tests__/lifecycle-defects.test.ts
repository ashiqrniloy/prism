import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ContextDraft, HookContext } from "@arnilo/prism";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createFabricContext } from "../context.js";
import { createFabricDirectory, DEFAULT_DIRECTORY_OPTIONS, renderFabricDirectory } from "../directory.js";
import { createLongTermMemory, parseMemoryNoteMetadata } from "../exports.js";
import { createFabricLifecycle } from "../lifecycle/index.js";
import { createMemory } from "../memory.js";

const _DAY = 86_400_000;

function createHashEmbedder() {
  return {
    id: "test-hash",
    dimensions: 8,
    available: () => true,
    embed: async (texts: readonly string[]) =>
      texts.map((text) => {
        const vector = new Array(8).fill(0);
        for (let i = 0; i < text.length; i++) {
          vector[i % 8] = ((vector[i % 8] + text.charCodeAt(i)) % 100) / 100;
        }
        return vector;
      }),
  };
}

function makeMemory(store = createMemoryVectorStore()) {
  return createMemory({
    tenantId: "t",
    resourceId: "r",
    threadId: "s",
    embedder: createHashEmbedder(),
    vectorStore: store,
  });
}

describe("Lifecycle defect fixes (D4, D5, D13)", () => {
  it("archive_sets_status_not_valid_to_and_as_of_recall_still_sees_it", async () => {
    const memory = makeMemory();
    const fabric = createLongTermMemory({ memory });
    const lifecycle = createFabricLifecycle(memory);

    const note = await fabric.remember({ kind: "fact", content: "Rarely used feature X" }, { status: "candidate" });

    assert.equal(await lifecycle.archive(note.id), true);

    const row = await memory.getEntry(note.id);
    assert.ok(row);
    assert.equal(row.metadata?.status, "archived");
    const meta = parseMemoryNoteMetadata(row.metadata);
    assert.equal(meta?.validTo, undefined, "validTo must not be set on archive");
    assert.ok(meta?.archivedAt, "archivedAt must be set");

    // Active recall only reaches it through archive search: the result is weak, so the archived
    // note is appended and marked (Task 4) instead of being returned as if it were active.
    const activeHits = (await fabric.recall("Rarely used feature X", { minSimilarity: 0 })).hits;
    assert.equal(activeHits.find((h) => h.id === note.id)?.status, "archived");
    const withoutArchiveSearch = (await fabric.recall("Rarely used feature X", { minSimilarity: 0, archiveSearch: false })).hits;
    assert.equal(
      withoutArchiveSearch.some((h) => h.id === note.id),
      false,
      "no archive search, no archived hit",
    );

    // Historical recall (asOf before archivedAt) still sees it as valid
    const pastAsOf = new Date(Date.now() - 60_000);
    const historicalHits = (await fabric.recall("Rarely used feature X", { minSimilarity: 0, asOf: pastAsOf })).hits;
    assert.equal(
      historicalHits.some((h) => h.id === note.id),
      true,
      "historical recall before archivedAt sees it",
    );
  });

  it("archived_note_marked_in_recall_and_excluded_from_inject_and_directory", async () => {
    const memory = makeMemory();
    const fabric = createLongTermMemory({ memory });
    const lifecycle = createFabricLifecycle(memory);

    const note = await fabric.remember({ kind: "fact", content: "Temporary notice 12345", tags: ["notice"] }, { status: "candidate" });
    await lifecycle.archive(note.id);

    // 1) Only through archive search, and marked as archived
    const hits = (await fabric.recall("Temporary notice 12345", { minSimilarity: 0 })).hits;
    assert.equal(hits.find((h) => h.id === note.id)?.status, "archived", "recall marks the archived hit");

    // 2) Excluded from passive context injection
    const projection = createFabricContext(memory, fabric.recall, { topK: 5, minSimilarity: 0 });
    const draft: ContextDraft = { messages: [] };
    const hookCtx = {
      session: {
        id: "session-active",
        entries: async () => [
          {
            id: "msg-1",
            sessionId: "session-active",
            kind: "message",
            timestamp: new Date().toISOString(),
            message: { role: "user", content: [{ type: "text", text: "Temporary notice 12345" }] },
          },
        ],
      },
    } as unknown as HookContext;

    const projected = await projection.build(draft, hookCtx);
    const contextText = JSON.stringify(projected);
    assert.equal(contextText.includes(note.id), false, "excluded from passive context injection");

    // 3) Excluded from renderFabricDirectory
    const directory = createFabricDirectory({ memory });
    const snapshot = await directory.snapshot();
    const rendered = renderFabricDirectory(snapshot, DEFAULT_DIRECTORY_OPTIONS);
    assert.equal(snapshot.counts.fact ?? 0, 0, "directory counts exclude archived note");
    assert.equal(rendered, undefined, "empty directory renders undefined");
  });
});
