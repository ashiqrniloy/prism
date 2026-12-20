/**
 * Plan 220.1 Task 5: priming end to end, on the real agent path: `createAgent` + the memory system (scripted main, STM
 * and Rehearsal models, markdown LTM), the episode scope set by `memory:scope`. Scope pre-activation delivers the note
 * a session needs when the standing rules block is full and the user's turn shares no term with it; exemplar priming
 * delivers the nearest verified successful episode as a pointer, and the prefix stays byte-identical in the epoch.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContextBlock,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ModelProvider,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type ToolCallContent,
  toolCallContent,
} from "@arnilo/prism";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import memorySystem, { createLongTermMemory, createMemory } from "../../index.js";
import { resolveMemoryFabricConfig } from "../../ltm/config.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const SCOPE = "Finish the `korvanmel-exporter` module from the agreed facts.";
/** The user's turn: no content term in common with the needed note (the cue mismatch of plan 219.3). */
const TURN = "Pick up where we left off yesterday and get it shipped today, please.";
const NEEDED = "The korvanmel exporter writes batches to the bucket qx-7 and never to the shared one.";

async function world(ltm: JsonObject = {}) {
  const root = await mkdtemp(join(tmpdir(), "prism-priming-"));
  dirs.push(root);
  return {
    root,
    store: createMemorySessionStore(),
    ltm: { tools: { root }, scopes: { user: false, agent: false, project: { root } }, ...ltm } as JsonObject,
  };
}

/** Write notes into the world's project store before any session, through the long-term memory's own write path. */
async function seed<T>(w: Awaited<ReturnType<typeof world>>, write: (ltm: ReturnType<typeof createLongTermMemory>) => Promise<T>) {
  const resolved = resolveMemoryFabricConfig(w.ltm as never);
  const stores = await createMarkdownMemoryStores({ root: join(w.root, "notes") });
  try {
    const memory = createMemory({
      tenantId: resolved.scopes.tenantId,
      resourceId: resolved.scopes.active[0]!.resourceId,
      threadId: "default",
      vectorStore: stores.vectorStore,
    });
    return await write(createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false }));
  } finally {
    await stores.close?.();
  }
}

/** One session: the scope is set by `memory:scope`, then the main model plays `steps` for one user turn. */
async function session(w: Awaited<ReturnType<typeof world>>, id: string, steps: readonly (ToolCallContent | string)[]) {
  const requests: ProviderRequest[] = [];
  const queue = [...steps];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      if (tools.includes("record_event") || tools.includes("judge")) return yield providerDone();
      requests.push(request);
      const next = queue.shift() ?? "Done.";
      if (typeof next === "string") yield providerTextDelta(next);
      else yield providerToolCall(next);
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@test/priming-host",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(provider);
      prism.tools.register({
        name: "bash",
        description: "Runs a command.",
        parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: false },
        execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "bash", value: "ok" }),
      });
    },
  })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
    slots: { store: w.store },
    packages: [
      host,
      memorySystem({
        stm: { model: "mock/stm", triggerTokens: 1_000_000, verbatimUserChars: 0 },
        rehearsal: { model: "mock/rehearsal" },
        ltm: w.ltm,
      }),
    ],
  });
  try {
    const opened = await agent.session({ id, create: true });
    await agent.commands.run("memory:session", {}, { session: opened });
    await agent.commands.run("memory:scope", { text: SCOPE }, { session: opened });
    await opened.run(TURN);
  } finally {
    await agent.dispose();
  }
  return requests;
}

/** The prefix block from `source` in a main-model request, if any. */
const prefixBlock = (request: ProviderRequest, source: string): ContextBlock | undefined =>
  (request.context ?? []).find((block) => block.metadata?.source === source);
/** Every tail block one request carried, flat (`source`, `itemIds`). */
const tailBlocks = (request: ProviderRequest): JsonObject[] =>
  request.messages.flatMap((message) => ((message as { metadata?: JsonObject }).metadata?.contextBlocks as JsonObject[] | undefined) ?? []);
const idsIn = (value: unknown): readonly string[] => (Array.isArray(value) ? (value as string[]) : []);

describe("priming end to end (plan 220.1 Task 5)", () => {
  it("scope_primes_note_rules_and_task_text_miss", async () => {
    // Every lane a session starts with is on: rules (default), probation, and the task-text tail over the user turn.
    // Scope pre-activation is opt-in since plan 220.1 Task 12.2 (gate M-4.1 row N5).
    const lanes = { delivery: { probation: true, priming: { inject: { query: "user" }, scope: true } } };
    const on = await world(lanes);
    const off = await world({ delivery: { probation: true, priming: { inject: { query: "user" }, scope: false } } });
    const write = async (ltm: ReturnType<typeof createLongTermMemory>) => {
      // Forty pinned standing facts fill the 600-token rules block, so the needed note is past its cut.
      for (let index = 0; index < 40; index += 1) {
        const note = await ltm.remember({
          kind: "fact",
          content: `Standing project fact ${index}: the release train ${index} ships from branch train-${index} after the weekly freeze review.`,
        });
        await ltm.pin(note.id, true);
      }
      return (await ltm.remember({ kind: "fact", content: NEEDED })).id;
    };
    const needed = await seed(on, write);
    const neededOff = await seed(off, write);

    const [first, ...rest] = await session(on, "primed", [toolCallContent("c1", "bash", { command: "ls" }), "Done."]);
    const rules = prefixBlock(first!, "fabric-rules");
    expect(String(rules?.content)).toMatch(/rules: \d+ shown, \d+ more/);
    expect(idsIn(rules?.metadata?.itemIds)).not.toContain(needed);
    const primed = prefixBlock(first!, "memory-priming");
    expect(idsIn(primed?.metadata?.itemIds)).toContain(needed);
    expect(String(primed?.content)).toContain(`[${needed}] ${NEEDED}`);
    // No other lane shows it: probation holds candidates only, and the turn shares no term with the note.
    for (const block of tailBlocks(first!)) expect(idsIn(block.itemIds)).not.toContain(needed);
    // The same epoch's later request sends the same prefix bytes.
    for (const request of rest) expect(JSON.stringify(request.context)).toBe(JSON.stringify(first!.context));

    // Control: with scope pre-activation off, the note reaches the model by no lane.
    const [control] = await session(off, "control", ["Done."]);
    expect(prefixBlock(control!, "memory-priming")).toBeUndefined();
    expect(JSON.stringify({ context: control!.context, messages: control!.messages })).not.toContain(neededOff);
  });

  it("exemplar_priming_end_to_end_cache_stable", async () => {
    const w = await world({ delivery: { priming: { exemplar: true } } });
    const body = "STEP-BODY: freeze the korvanmel queue, then backfill the exporter batches.";
    const episode = (title: string) => ({
      kind: "episode" as const,
      content: body,
      episode: { title, startedAt: "2026-11-01T10:00:00.000Z", endedAt: "2026-11-01T12:00:00.000Z", outcome: "done" as const },
    });
    const { verified, candidate } = await seed(w, async (ltm) => ({
      // A verified successful episode: seeded, because no path verifies an episode in normal use (Task 1 Q6).
      verified: (await ltm.remember(episode("Finished the korvanmel exporter module"))).id,
      // What Rehearsal writes: a candidate. Exemplar priming delivers verified notes only, so this one never primes.
      candidate: (await ltm.remember(episode("Korvanmel exporter module, second pass"), { status: "candidate", generatedBy: "rehearsal" }))
        .id,
    }));

    const requests = await session(w, "exemplar", [
      toolCallContent("c1", "bash", { command: "ls" }),
      toolCallContent("c2", "bash", { command: "ls src" }),
      "Done.",
    ]);
    expect(requests.length).toBe(3);
    const block = prefixBlock(requests[0]!, "memory-priming");
    expect(String(block?.content)).toContain(`[${verified}] episode Finished the korvanmel exporter module — memory.read ${verified}`);
    expect(idsIn(block?.metadata?.itemIds)).toContain(verified);
    expect(String(block?.content)).not.toContain("STEP-BODY");
    expect(JSON.stringify(requests[0]!.context)).not.toContain(candidate);
    // Cache-stable within the epoch: every request of the session sends the same prefix bytes.
    for (const request of requests.slice(1)) expect(JSON.stringify(request.context)).toBe(JSON.stringify(requests[0]!.context));
  });
});
