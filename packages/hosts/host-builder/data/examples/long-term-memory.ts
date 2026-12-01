import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type ModelProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import memorySystem, { createLongTermMemory, createMemory } from "@arnilo/prism-memory-system";
import { createHashEmbedder, type Embedder } from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";

// Network-free: session one states a preference; short-term memory (STM) records it, and at the episode end
// (`memory:episode:end`) Rehearsal writes it into long-term memory as a typed project note (a candidate). The turn
// itself is archived through `memory:archive`. A second process (a fresh agent over the same markdown store) recalls
// both the fact and the verbatim exchange. The store is canonical note files under `<root>/notes` with a derived SQLite
// index. A third agent roots a different project at the same store: it sees the shared user preference but not the
// first project's fact. The STM and Rehearsal workers are scripted in one inline provider.
const FACT = "Prefer the smallest retry budget.";
const root = await mkdtemp(join(tmpdir(), "prism-long-term-memory-"));

const embeddings = definePackage({
  name: "@example/embeddings",
  version: "0.0.0",
  requires: { api: 2 },
  setup(prism) {
    prism.services.provide<Embedder>("embeddings", createHashEmbedder({ dimensions: 32, id: "demo-embeddings" }));
  },
});

try {
  // A preference in the shared `user` scope, written before either project opens the store.
  const seeded = await createMarkdownMemoryStores({ root: join(root, "notes") });
  const userMemory = createMemory({
    tenantId: "prism",
    resourceId: "user",
    threadId: "default",
    vectorStore: seeded.vectorStore,
  });
  await createLongTermMemory({ memory: userMemory, consolidate: false }).remember({
    kind: "preference",
    content: "Prefer terse changelog entries",
    scope: "user",
  });
  await seeded.close();

  // The three models of session one: the agent (`mock/demo`), STM's observer and Rehearsal.
  const workers: ModelProvider = {
    id: "mock",
    async *generate(request) {
      const answered = request.messages.some((message) => message.role === "tool");
      const prompt = request.messages.find((message) => message.role === "user")?.content[0];
      const text = prompt?.type === "text" ? prompt.text : "";
      if (request.model.model === "observer" && !answered) {
        // One user-attributed record, sourced from the first entry the prompt lists.
        const source = /\[[^\]]+\] \[([^\]]+)\] user:/.exec(text)?.[1];
        if (source)
          yield providerToolCall(
            toolCallContent("o1", "record_event", {
              kind: "statement",
              description: `User: ${FACT}`,
              relevance: "high",
              sourceEntryIds: [source],
            }),
          );
      } else if (request.model.model === "rehearsal" && !answered) {
        // Write the record as a project fact, then release it as written.
        yield providerToolCall(
          toolCallContent("r1", "write_note", { kind: "fact", text: FACT, scope: "project", relevance: "high", sources: [1] }),
        );
        yield providerToolCall(toolCallContent("r2", "judge", { release: [{ n: 1, reason: "written" }] }));
      } else if (request.model.model === "demo") {
        yield providerTextDelta("noted");
      }
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@example/workers",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(workers);
    },
  });
  const first = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      host(),
      embeddings(),
      memorySystem({
        stm: { model: "mock/observer" },
        rehearsal: { model: "mock/rehearsal" },
        ltm: { tools: { root }, exchanges: {} },
      }),
    ],
    slots: { store: createMemorySessionStore() },
  });
  const firstSession = await first.session({ id: "session-one", create: true });
  await first.commands.run("memory:session", {}, { session: firstSession });
  await firstSession.run("Always keep the retry budget small.");
  // The episode end runs STM over the tail first, then one Rehearsal pass.
  const ended = (await first.commands.run("memory:episode:end", {}, { session: firstSession })) as {
    report?: { written: Record<string, number> };
  };
  console.log(`session one: Rehearsal wrote ${ended.report?.written.fact ?? 0} project fact(s) at the episode end`);
  const archived = (await first.commands.run("memory:archive", {}, { session: firstSession })) as { totalArchived: number };
  console.log(`session one: exchange archive holds ${archived.totalArchived} turn(s) for this session`);
  await first.dispose();

  const results: string[] = [];
  const second = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider(
        [
          [providerToolCall(toolCallContent("c1", "memory.recall", { query: "retry budget", kinds: ["fact"] })), providerDone()],
          [providerTextDelta("recalled"), providerDone()],
          [providerToolCall(toolCallContent("c2", "memory.recall", { query: "retry budget", kinds: ["exchange"] })), providerDone()],
          [providerTextDelta("recalled"), providerDone()],
        ],
        {
          onRequest: (request) => {
            const last = request.messages.at(-1);
            if (last?.role === "tool") results.push(JSON.stringify(last.content));
          },
        },
      ),
      embeddings(),
      memorySystem({ ltm: { tools: { root } } }),
    ],
  });
  const secondSession = await second.session({ id: "session-two", create: true });
  await secondSession.run("What do you know about retries?");
  await secondSession.run("What exactly did we say about the retry budget?");
  const recalled = results.join("\n");
  console.log(
    "session two:",
    `${recalled.includes("smallest retry budget") ? "recalled the fact" : "no fact"} and ${recalled.includes("Always keep the retry budget small.") ? "the verbatim exchange" : "no exchange"} from the markdown store`,
  );
  await second.dispose();

  const other: string[] = [];
  const third = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider(
        [
          [providerToolCall(toolCallContent("c1", "memory.recall", { query: "retry budget" })), providerDone()],
          [providerTextDelta("nothing"), providerDone()],
          [providerToolCall(toolCallContent("c2", "memory.recall", { query: "changelog preference" })), providerDone()],
          [providerTextDelta("recalled"), providerDone()],
        ],
        {
          onRequest: (request) => {
            const last = request.messages.at(-1);
            if (last?.role === "tool") other.push(JSON.stringify(last.content));
          },
        },
      ),
      embeddings(),
      memorySystem({ ltm: { tools: { root }, scopes: { project: { id: "other--00000001" } } } }),
    ],
  });
  const thirdSession = await third.session({ id: "session-three", create: true });
  await thirdSession.run("What do you know about retries?");
  const factCrossed = other.join("\n").includes("smallest retry budget");
  await thirdSession.run("What do I prefer for changelogs?");
  const preferenceShared = other.join("\n").includes("terse changelog entries");
  if (factCrossed || !preferenceShared) throw new Error("cross-project isolation failed");
  console.log("session three:", "shared preference recalled; project fact stayed in project one");
  await third.dispose();
} finally {
  await rm(root, { recursive: true, force: true });
}
