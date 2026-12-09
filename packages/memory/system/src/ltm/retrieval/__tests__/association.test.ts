/**
 * Plan 219.1 Task 6: the association index read — bounded spreading activation inside the band, the fan effect,
 * eligibility of neighbours, episode completion, and `ltm.retrieval.association: false` (design §5.11 stages 5–6, I15).
 */
import { Database } from "bun:sqlite";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, type JsonObject, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { type AssociationNeighbours, createMemoryVectorStore, type VectorStore } from "@arnilo/prism-memory-system/core";
import { createSqliteMemoryStores } from "@arnilo/prism-memory-system/core/sqlite";
import memorySystem, { createLongTermMemory, createMemory, encodeMemoryNoteMetadata } from "../../../index.js";
import { resolveMemoryFabricConfig } from "../../config.js";
import { projectResourceId, resolveProjectIdentity } from "../../scope/identity.js";
import { createLongTermMemoryTools } from "../../tools.js";
import { DEFAULT_PRIOR_BAND } from "../activation.js";
import { fanStrength, resolveAssociationConfig, spreadActivation } from "../association.js";

const scope = { tenantId: "t1", resourceId: "u1", threadId: "th1" };

/** A lexical-only fabric over an in-memory store; `spy` counts association reads. */
function fabricWith(options: { association?: boolean } = {}) {
  const store = createMemoryVectorStore();
  let reads = 0;
  const vectorStore: VectorStore = {
    ...store,
    async associations(query) {
      reads += 1;
      return store.associations!(query);
    },
  };
  const memory = createMemory({ ...scope, vectorStore });
  const fabric = createLongTermMemory({
    memory,
    consolidate: false,
    ...(options.association === undefined ? {} : { activation: { association: options.association } }),
  });
  return { memory, fabric, reads: () => reads };
}

describe("spreading activation over the association index (plan 219.1 Task 6)", () => {
  it("two_hop_neighbour_enters_only_inside_band", async () => {
    const { fabric } = fabricWith();
    const seed = await fabric.remember({ kind: "fact", content: "Canary rollout protects deploys", cues: { entities: ["Alice"] } });
    const partial = await fabric.remember({ kind: "fact", content: "Canary rollout protects staging" });
    // Two hops from the seed: seed → e:alice → neighbour. The query matches none of its words.
    const neighbour = await fabric.remember({
      kind: "fact",
      content: "Dashboards show health",
      cues: { entities: ["alice"] },
    });
    // Three hops: seed → e:alice → neighbour → n:far. Out of reach.
    const far = await fabric.remember({ kind: "fact", content: "Budget review notes", links: [{ id: neighbour.id }] });

    const { hits, explain } = await fabric.recall("canary rollout protects deploys", { topK: 10 });
    const ids = hits.map((hit) => hit.id);
    assert.equal(ids[0], seed.id);
    assert.ok(ids.includes(partial.id));
    assert.ok(ids.includes(neighbour.id), "the two-hop neighbour is ranked");
    assert.ok(!ids.includes(far.id), "three hops are out of reach");
    const row = explain.find((entry) => entry.id === neighbour.id)!;
    assert.equal(row.link, true);
    assert.equal(row.relevance, 0);
    assert.ok((row.terms?.association ?? 0) > 0);
    // Inside the band: activation never exceeds priorBand, so every hit more than the band more relevant outranks it.
    assert.ok(row.score <= DEFAULT_PRIOR_BAND + 1e-12);
    for (const entry of explain)
      if ((entry.relevance ?? 0) > DEFAULT_PRIOR_BAND) assert.ok(ids.indexOf(entry.id) < ids.indexOf(neighbour.id));

    // With association off the neighbour is not ranked at all, and nothing reads the index.
    const off = fabricWith({ association: false });
    await off.fabric.remember({ kind: "fact", content: "Canary rollout protects deploys", cues: { entities: ["Alice"] } });
    await off.fabric.remember({ kind: "fact", content: "Dashboards show health", cues: { entities: ["alice"] } });
    assert.equal((await off.fabric.recall("canary rollout protects deploys", { topK: 10 })).hits.length, 1);
    assert.equal(off.reads(), 0);
  });

  it("a_recall_the_spread_reaches_nothing_from_ranks_exactly_as_without_the_index", async () => {
    const on = fabricWith();
    const off = fabricWith({ association: false });
    for (const { fabric } of [on, off])
      for (const content of ["Canary rollout protects deploys", "Rollout dashboard tracks canary health", "Deploys run weekly"])
        await fabric.remember({ kind: "fact", content });
    const a = await on.fabric.recall("canary rollout", { topK: 5 });
    const b = await off.fabric.recall("canary rollout", { topK: 5 });
    assert.deepEqual(
      a.hits.map((hit) => [hit.content, hit.score]),
      b.hits.map((hit) => [hit.content, hit.score]),
    );
    assert.ok(on.reads() > 0, "the spread ran and reached nothing");
  });

  it("high_fan_entity_spreads_less", async () => {
    assert.equal(fanStrength(1), 1);
    assert.ok(fanStrength(2) > fanStrength(40));
    assert.equal(fanStrength(64), 0);
    assert.equal(fanStrength(500), 0);
    const graph: Record<string, AssociationNeighbours> = {
      "n:seed": { node: "n:seed", fan: 2, neighbours: ["e:rare", "e:common"] },
      "e:rare": { node: "e:rare", fan: 2, neighbours: ["n:seed", "n:a"] },
      "e:common": { node: "e:common", fan: 40, neighbours: ["n:b", "n:seed"] },
    };
    const reads: string[][] = [];
    const spread = await spreadActivation(
      [{ id: "seed", relevance: 0.8 }],
      async (nodes) => {
        reads.push([...nodes]);
        return nodes.flatMap((node) => (graph[node] === undefined ? [] : [graph[node]!]));
      },
      { hops: 2, budget: 64, perNode: 64 },
    );
    const a = spread.values.get("a") ?? 0;
    const b = spread.values.get("b") ?? 0;
    assert.ok(a > b && b > 0, `a rare entity passes more than a common one (${a} > ${b})`);
    assert.ok(Math.abs(a - 0.8 * fanStrength(2) * fanStrength(2)) < 1e-12);
    assert.deepEqual(reads, [["n:seed"], ["e:common", "e:rare"]]);
    // The node budget is a hard bound: one read leaves the second hop unread.
    const cut = await spreadActivation([{ id: "seed", relevance: 0.8 }], async (nodes) => nodes.map((node) => graph[node]!), {
      hops: 2,
      budget: 1,
      perNode: 64,
    });
    assert.equal(cut.reads, 1);
    assert.equal(cut.values.size, 0);
  });

  it("neighbour_eligibility_checked_like_any_hit", async () => {
    const { memory, fabric } = fabricWith();
    await fabric.remember({ kind: "fact", content: "Canary rollout protects deploys", cues: { entities: ["Alice"] } });
    const shared = { cues: { entities: ["alice"] } };
    const ok = await fabric.remember({ kind: "fact", content: "Dashboards show health", ...shared });
    const future = await fabric.remember({ kind: "fact", content: "Pricing moves later", validFrom: "2099-01-01T00:00:00Z", ...shared });
    const hidden = await fabric.remember({ kind: "fact", content: "Hidden detail", ...shared });
    const held = await fabric.remember({ kind: "fact", content: "Held detail", ...shared });
    const decision = await fabric.remember({ kind: "decision", content: "Adopt the queue", rationale: "load", ...shared });
    await memory.setConsent(hidden.id, { visible: false });
    await memory.forget({ ids: [held.id], hold: true });
    const ids = (await fabric.recall("canary rollout protects deploys", { topK: 10 })).hits.map((hit) => hit.id);
    assert.ok(ids.includes(ok.id));
    for (const blocked of [future, hidden, held, decision]) assert.ok(!ids.includes(blocked.id), `${blocked.content} is not returned`);
  });

  it("episode_completion_points_members_to_their_episode", async () => {
    const { memory, fabric } = fabricWith();
    const episode = await fabric.remember({
      kind: "episode",
      content: "Fixed the canary rollout retry budget.",
      episode: { title: "Canary retry fix", startedAt: "2026-11-08T09:00:00.000Z", endedAt: "2026-11-08T10:00:00.000Z", outcome: "done" },
      sourceEntryIds: ["stm-1", "stm-2"],
    });
    const member = await fabric.remember({ kind: "fact", content: "The canary retry budget is three", sourceEntryIds: ["stm-1"] });
    const stranger = await fabric.remember({ kind: "fact", content: "The canary dashboard is blue", sourceEntryIds: ["stm-9"] });
    const { hits } = await fabric.recall("canary retry budget", { kinds: ["all"], topK: 10 });
    const byId = new Map(hits.map((hit) => [hit.id, hit]));
    assert.deepEqual(byId.get(member.id)?.episodeOf, { id: episode.id, title: "Canary retry fix" });
    assert.deepEqual(byId.get(episode.id)?.episodeMembers, [member.id]);
    assert.equal(byId.get(stranger.id)?.episodeOf, undefined);

    // memory.recall names the pointer and the members.
    const tools = createLongTermMemoryTools({ memory, recall: fabric.recall, remember: fabric.remember, forget: fabric.forget })();
    const recall = tools.find((tool) => tool.name === "memory.recall")!;
    const result = await recall.execute({ queries: ["canary retry budget"], kinds: ["all"] }, {
      sessionId: "s1",
      runId: "r1",
      toolCallId: "c1",
    } as never);
    const text = JSON.stringify(result);
    assert.ok(text.includes(`episode=${episode.id} \\"Canary retry fix\\"`), text);
    assert.ok(text.includes(`members=${member.id}`), text);
  });

  it("config_bounds_hops_at_two_and_accepts_host_caps", () => {
    assert.deepEqual(resolveAssociationConfig(undefined), { enabled: true, seeds: 5, hops: 2, maxNodes: 64 });
    assert.equal(resolveAssociationConfig(false).enabled, false);
    assert.equal(resolveAssociationConfig({ seeds: 20, maxNodes: 500 }).maxNodes, 500);
    assert.throws(() => resolveAssociationConfig({ hops: 3 }), /hops/);
    assert.throws(() => resolveAssociationConfig({ seeds: 0 }), /seeds/);
    assert.throws(() => resolveAssociationConfig({ fanout: 2 }), /unknown field fanout/);
    assert.equal(resolveMemoryFabricConfig({ retrieval: { association: false } }).retrieval.association.enabled, false);
  });
});

describe("the association index through the package (plan 219.1 Task 6)", () => {
  async function seed(index: string, project: string): Promise<void> {
    const stores = await createSqliteMemoryStores({ path: index });
    try {
      const memory = createMemory({ tenantId: "prism", resourceId: project, threadId: "default", vectorStore: stores.vectorStore });
      await memory.remember(
        {
          entries: ["a1000000000a", "b1000000000b"].map((id) => ({
            id,
            text: `note ${id}`,
            metadata: { fabric: encodeMemoryNoteMetadata({ kind: "fact", cues: { entities: ["Alice"] } }) },
          })),
        },
        { wait: true },
      );
    } finally {
      stores.close();
    }
  }
  const edges = (index: string) => (new Database(index).query("SELECT COUNT(*) AS n FROM semantic_memory_assoc").get() as { n: number }).n;

  async function withAgent(
    root: string,
    index: string,
    association: boolean | undefined,
    run: (agent: Awaited<ReturnType<typeof createAgent>>) => Promise<void>,
  ) {
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider([[providerTextDelta("ok"), providerDone()]]),
        memorySystem({
          ltm: {
            tools: { root },
            store: { sqlite: { path: index } },
            scopes: { user: false, agent: false, project: { root } },
            consolidate: false,
            ...(association === undefined ? {} : { retrieval: { association } }),
          },
        }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    try {
      await run(agent);
    } finally {
      await agent.dispose();
    }
  }

  it("association_false_builds_nothing_and_reindex_rebuilds", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-assoc-"));
    const index = join(root, "index.sqlite");
    try {
      await seed(index, projectResourceId(resolveProjectIdentity(root)));
      assert.equal(edges(index), 2);
      await withAgent(root, index, false, async (agent) => {
        assert.equal(edges(index), 0, "association: false keeps no index");
        const session = await agent.session({ id: "off", create: true });
        const report = (await agent.commands.run("memory:reindex", {}, { session })) as JsonObject;
        assert.equal(report.ok, false, "nothing to rebuild with the index off");
        assert.equal(edges(index), 0);
        await session.close();
      });
      await withAgent(root, index, undefined, async (agent) => {
        assert.equal(edges(index), 2, "turning it on rebuilds the index on open");
        new Database(index).exec("DELETE FROM semantic_memory_assoc");
        const session = await agent.session({ id: "on", create: true });
        const report = (await agent.commands.run("memory:reindex", {}, { session })) as JsonObject;
        assert.equal(report.ok, true);
        assert.equal(report.associations, 2);
        assert.equal(edges(index), 2);
        await session.close();
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
