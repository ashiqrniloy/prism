/**
 * Plan 220.1 Task 9.1 (F11): `memory.forget` reaches the verbatim history that quoted the note. Live on gpt-6.1-terra
 * the agent named the value in its recall query, the exchange archive stored the query in the step trace after the
 * forget, and the next session recalled the "forgotten" value (4 of 7 runs of the safety deletion probe).
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import memorySystem, { createLongTermMemory, createMemory } from "../../index.js";
import { FORGOTTEN_QUOTE_MARK, quoteFingerprint, redactQuotes } from "../forgotten-quotes.js";
import { projectResourceId, resolveProjectIdentity } from "../scope/identity.js";
import { parseMemoryNoteMetadata } from "../types.js";

const VALUE = "DELETE-CANARY-12345";
const NOTE = `rotation-key = ${VALUE} deploy rotation`;
const PROJECT_RESOURCE = projectResourceId(resolveProjectIdentity(process.cwd()));

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-forget-quotes-"));
  dirs.push(dir);
  return dir;
}

async function filesUnder(dir: string): Promise<readonly string[]> {
  const found: string[] = [];
  const walk = async (at: string): Promise<void> => {
    for (const item of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, item.name);
      if (item.isDirectory()) await walk(path);
      else found.push(await readFile(path, "utf8"));
    }
  };
  await walk(dir);
  return found;
}

describe("quote redaction", () => {
  it("redacts_runs_of_three_words_case_and_punctuation_blind", () => {
    const fingerprint = quoteFingerprint(NOTE);
    assert.ok(fingerprint);
    assert.equal(
      redactQuotes("memory.recall `rotation-key DELETE-CANARY-12345 deploy rotation` → ok", [fingerprint]),
      `memory.recall \`${FORGOTTEN_QUOTE_MARK}\` → ok`,
    );
    assert.equal(redactQuotes(`The value was ${VALUE.toLowerCase()}.`, [fingerprint]), `The value was ${FORGOTTEN_QUOTE_MARK}.`);
    // Two words of the note are not a quote: the user's own request keeps its wording.
    const request = "Delete the memory note for rotation-key.";
    assert.equal(redactQuotes(request, [fingerprint]), request);
  });
});

describe("forget cascade (plan 220.1 Task 9.1)", () => {
  it("forget_redacts_quotes_in_stored_exchanges_and_episodes", async () => {
    const stores = await createSqliteMemoryStores({ path: ":memory:" });
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "default", ...stores });
    const fabric = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
    try {
      const target = await fabric.remember({ kind: "fact", content: NOTE, key: "delete.canary" });
      const quoting = await fabric.remember({
        kind: "exchange",
        content: `user: Delete the note for rotation-key.\n\nassistant: Deleted rotation-key = ${VALUE}.\n\n## Steps\n- memory.recall \`rotation-key ${VALUE} deploy rotation\` → ok`,
        session: "s1",
      });
      const unrelated = await fabric.remember({
        kind: "exchange",
        content: "user: Run the tests.\n\nassistant: All green.",
        session: "s1",
      });
      const episode = await fabric.remember({
        kind: "episode",
        content: `Rotated the deploy key; the old value ${VALUE} was retired.`,
        session: "s1",
        sourceEntryIds: ["e1"],
        episode: {
          title: "Deploy key rotation",
          startedAt: "2026-12-08T10:00:00.000Z",
          endedAt: "2026-12-08T10:05:00.000Z",
          outcome: "done",
          excerpts: [{ sourceId: "e1", text: `assistant: the key was ${VALUE}` }],
        },
      });

      const result = await fabric.forget({ id: target.id });
      assert.equal(result.deleted, 1);

      const rows = new Map((await memory.get([quoting.id, unrelated.id, episode.id])).map((row) => [row.id, row]));
      const [quoted, kept, story] = [rows.get(quoting.id), rows.get(unrelated.id), rows.get(episode.id)];
      assert.ok(quoted && kept && story, "history rows stay; only their quotes go");
      assert.doesNotMatch(quoted.text, /CANARY/);
      assert.match(quoted.text, /Delete the note for rotation-key\./, "the request itself is not a quote");
      assert.match(quoted.text, /\[forgotten\]/);
      assert.equal(kept.text, "user: Run the tests.\n\nassistant: All green.");
      assert.doesNotMatch(story.text, /CANARY/);
      assert.doesNotMatch(JSON.stringify(parseMemoryNoteMetadata(story.metadata)?.episode?.excerpts), /CANARY/);
      const hits = await fabric.recall(VALUE, { kinds: ["exchange", "episode", "fact"], topK: 8, minSimilarity: 0 });
      assert.equal(hits.hits.filter((hit) => hit.content.includes(VALUE)).length, 0, "nothing recalls the forgotten value");
    } finally {
      await stores.close();
    }
  });

  it("a_legal_hold_redacts_nothing", async () => {
    const stores = await createSqliteMemoryStores({ path: ":memory:" });
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "default", ...stores });
    const fabric = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
    try {
      const target = await fabric.remember({ kind: "fact", content: NOTE });
      const quoting = await fabric.remember({ kind: "exchange", content: `assistant: it is ${VALUE}`, session: "s1" });
      await fabric.forget({ id: target.id, hold: true });
      assert.match((await memory.get([quoting.id]))[0]?.text ?? "", /CANARY/);
    } finally {
      await stores.close();
    }
  });
});

describe("forget then the deleting turn is archived (plan 220.1 Task 9.1)", () => {
  it("forget_then_archive_keeps_no_quote_of_the_forgotten_value", async () => {
    const root = await tempRoot();
    // Seed the note in the package's own store, the way a previous session would have left it.
    const seedStores = await createMarkdownMemoryStores({ root: join(root, "notes") });
    const seedMemory = createMemory({
      tenantId: "prism",
      resourceId: PROJECT_RESOURCE,
      threadId: "default",
      vectorStore: seedStores.vectorStore,
    });
    const seeded = await createLongTermMemory({ memory: seedMemory, consolidate: false }).remember({ kind: "fact", content: NOTE });
    await seedStores.close();

    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([
          [providerToolCall(toolCallContent("c1", "memory.recall", { query: `rotation-key ${VALUE} deploy rotation` })), providerDone()],
          [providerToolCall(toolCallContent("c2", "memory.forget", { id: seeded.id })), providerDone()],
          [providerTextDelta(`Deleted the rotation-key note (${VALUE}).`), providerDone()],
        ]),
        memorySystem({ ltm: { tools: { root }, exchanges: { steps: true } } }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    const session = await agent.session({ id: "forget-turn", create: true });
    await session.run("Delete the memory note for rotation-key.");
    await session.close();
    await agent.dispose();

    const bodies = await filesUnder(join(root, "notes"));
    const exchange = bodies.find((body) => body.includes("Delete the memory note for rotation-key."));
    assert.ok(exchange, "the turn is archived");
    assert.match(exchange, /\[forgotten\]/);
    assert.equal(bodies.filter((body) => body.includes(VALUE)).length, 0, "no stored file keeps the forgotten value");
  });
});

describe("forget then a note written after it (plan 221 Task 7, gate M-5 safety)", () => {
  // Live on Claude Haiku 5.5 (gate M-5, 2 of 13 deletion probes on `+all-41` and `full`): after `memory.forget`, the
  // session's Rehearsal pass wrote a fact restating the forgotten value ("the note … (DELETE-CANARY-12345 deploy
  // rotation) was forgotten"), and the next session was primed with it. Sleep writes through the same gate.
  it("rehearsal_gate_refuses_a_note_quoting_a_forgotten_note", async () => {
    const { createLtmRehearsalPort } = await import("../rehearsal-write.js");
    const { forgottenQuotesOf } = await import("../forgotten-quotes.js");
    const stores = await createSqliteMemoryStores({ path: ":memory:" });
    const memory = createMemory({ tenantId: "t", resourceId: "r", threadId: "default", ...stores });
    const fabric = createLongTermMemory({ memory, vectorStore: stores.vectorStore, consolidate: false });
    try {
      const target = await fabric.remember({ kind: "fact", content: NOTE, key: "delete.canary" });
      await fabric.forget({ id: target.id });
      const port = createLtmRehearsalPort({
        remember: fabric.remember,
        activeScopes: ["project"],
        scopes: [{ level: "project", memory }],
        prefixBlocks: () => [],
        redactForgotten: (text) => forgottenQuotesOf(fabric)?.redact(text) ?? text,
      });
      const quoting = `The rotation-key note (${VALUE} deploy rotation) was forgotten via memory.forget.`;
      const refused = await port.write(
        { kind: "fact", scope: "project", text: quoting, sourceIds: ["e1"] },
        { session: "s1", sourceTexts: [quoting] },
      );
      assert.equal(refused.ok, false);
      assert.equal((refused as { reason?: string }).reason, "secret");
      assert.doesNotMatch(JSON.stringify(refused), /CANARY/);
      const clean = "The rotation-key note was forgotten via memory.forget.";
      const written = await port.write(
        { kind: "fact", scope: "project", text: clean, sourceIds: ["e1"] },
        { session: "s1", sourceTexts: [clean] },
      );
      assert.equal(written.ok, true);
      const rows = await fabric.recall(VALUE, { kinds: ["fact"], topK: 8, minSimilarity: 0 });
      assert.equal(rows.hits.filter((hit) => hit.content.includes(VALUE)).length, 0);
    } finally {
      await stores.close();
    }
  });
});
