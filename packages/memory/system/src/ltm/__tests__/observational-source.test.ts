/**
 * The fabric reads the ledger the observational-memory package keeps in `state.log`.
 *
 * A package's log reaches the branch as `package_state` entries, so a host wires
 * `createLongTermMemory({ memory, observational: { session } })` with the session it already has: no
 * attach surface, no host-side ledger plumbing, and conversation search sees what the package wrote.
 * Plan 157 Further Action 1; the fold's `recordData` is what unwraps the log payload.
 */

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ModelProvider, ProviderRequest } from "@arnilo/prism";
import { createAgent, createMemorySessionStore, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem, { foldObservationalMemoryLedger } from "@arnilo/prism-memory-system";
import { createHashEmbedder, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { createLongTermMemory, createMemory } from "../../index.js";

const OBSERVATION_TEXT = "The user asked for a smaller retry budget.";

/** The STM worker: the loop offers `record_event` and the worker records one high-relevance event. */
function workerProvider(): ModelProvider {
  return {
    id: "worker",
    async *generate(request: ProviderRequest) {
      const alreadyCalled = request.messages.some((message) => message.role === "tool");
      const prompt = request.messages.find((message) => message.role === "user")?.content[0];
      const text = prompt?.type === "text" ? prompt.text : "";
      const ids = [...text.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1]);
      const names = new Set(request.tools?.map((tool) => tool.name) ?? []);
      if (!alreadyCalled && ids.length > 0 && names.has("record_event")) {
        yield providerToolCall(
          toolCallContent("c1", "record_event", {
            kind: "statement",
            description: OBSERVATION_TEXT,
            relevance: "high",
            sourceEntryIds: ids,
          }),
        );
      }
      yield providerDone();
    },
  };
}

const mainProvider: ModelProvider = {
  id: "main",
  async *generate() {
    yield providerTextDelta("ok");
    yield providerDone();
  },
};

describe("memory fabric observational source", () => {
  it("reads the package's STM records off the branch", async () => {
    const agent = await createAgent({
      model: { provider: "main", model: "main-model" },
      packages: [
        providerPackage("main-provider", [mainProvider]),
        providerPackage("worker-provider", [workerProvider()]),
        memorySystem({
          stm: { model: "worker/om-model", triggerTokens: 1, verbatimUserChars: 0 },
          context: { compactAfterRun: { maxTokens: 999_999 } },
          worker: { maxTurns: 1 },
        }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "s", create: true });
    await agent.commands.run("memory:session", {}, { session });
    await session.run("Please keep the retry budget small.");

    // The pass runs in the background, so wait for the record it appends to the log.
    let ledger = foldObservationalMemoryLedger(await session.entries());
    for (let attempt = 0; attempt < 100 && ledger.observations.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      ledger = foldObservationalMemoryLedger(await session.entries());
    }
    assert.equal(ledger.observations.length > 0, true, "the branch fold reads the package's observation records");
    const observation = ledger.observations[0]!;
    assert.equal(observation.description, OBSERVATION_TEXT);

    const memory = createMemory({
      tenantId: "t1",
      resourceId: "r1",
      threadId: "th1",
      embedder: createHashEmbedder(),
      vectorStore: createMemoryVectorStore(),
    });
    const fabric = createLongTermMemory({ memory, observational: { session } });

    const search = await fabric.searchConversation("retry budget", { limit: 2 });
    assert.equal(search.hits.length > 0, true, "conversation search reads the same branch");
    assert.equal(search.hits[0]!.page.found, true);

    // The episode view over an observation id was removed (plan 216 Task 7); a stored episode needs its fields (plan 219).
    await assert.rejects(fabric.remember({ kind: "episode", id: observation.id }), /requires the episode fields/);
    // Promotion from a working-memory item left with working memory (plan 218.4 Task 2).
    const retired = { kind: "fact", reflectionId: observation.id } as unknown as Parameters<typeof fabric.remember>[0];
    await assert.rejects(fabric.remember(retired), /"reflectionId" was retired/);
    await agent.dispose();
  });
});
