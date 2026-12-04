import { expect, test } from "bun:test";
import {
  analyzeLexical,
  createMemoryVectorStore,
  lexicalCoverage,
  lexicalDice,
  lexicalFields,
  MemoryValidationError,
  type MemoryVectorRecord,
  mergeLexicalStats,
  queryLexical,
  scoreLexical,
  stemLexical,
  type VectorLexicalQuery,
  type VectorStore,
} from "../index.js";
import { analyzeLexicalTokens, lexicalCues, lexicalKeys } from "../lexical.js";
import { createSqliteMemoryStores } from "../sqlite/index.js";

test("lexical_terms_stem_and_drop_stopwords", () => {
  expect([...analyzeLexical("Running the deploys and the Classes, quickly")]).toEqual(["run", "deploy", "class", "quick"]);
  expect(stemLexical("stopped")).toBe("stop");
  expect(stemLexical("installed")).toBe("install");
  expect(stemLexical("status")).toBe("status");
  expect(stemLexical("stories")).toBe("story");
  expect([...analyzeLexical("Café 2026 a I")]).toEqual(["café", "2026"]);
});

test("lexical_coverage_and_dice_bounds", () => {
  const query = analyzeLexical("deploy staging server");
  expect(lexicalCoverage(query, analyzeLexical("we deployed the staging box"))).toBeCloseTo(2 / 3);
  expect(lexicalCoverage(new Set(), analyzeLexical("anything"))).toBe(0);
  expect(lexicalDice(analyzeLexical("red apple pie"), analyzeLexical("red apple pie"))).toBe(1);
  expect(lexicalDice(new Set(), new Set())).toBe(0);
  expect(lexicalDice(analyzeLexical("red apple"), analyzeLexical("blue sky"))).toBe(0);
});

test("lexical_keys_read_fabric_keywords_tags_context_path", () => {
  const metadata = { fabric: { v: 1, kind: "fact", keywords: ["k8s"], tags: ["infra"], context: "ops", path: "notes/a.md", ignored: 3 } };
  expect(lexicalKeys({ metadata })).toBe("k8s\ninfra\nops\nnotes/a.md");
  expect(lexicalKeys({})).toBe("");
});

test("stores_accept_embeddingless_records_and_empty_vector_query_returns_nothing", async () => {
  const store = createMemoryVectorStore();
  const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
  await store.upsert([
    { ...scope, id: "n1", text: "Deployed the staging servers", embedding: [], sequence: 1, createdAt: "2026-10-19T00:00:00Z" },
  ]);
  expect(await store.query({ ...scope, embedding: [], topK: 5 })).toEqual([]);
  const hits = await queryLexical(store, { ...scope, terms: [...analyzeLexical("deploy server")], topK: 5 });
  expect(hits.map((hit) => [hit.id, hit.coverage])).toEqual([["n1", 1]]);
  await expect(
    store.upsert([{ ...scope, id: "n2", text: "x", embedding: [], embedderId: "e", sequence: 2, createdAt: "2026-10-19T00:00:00Z" }]),
  ).rejects.toThrow("embedderId");
});

// --- plan 219.1 Task 3: one analyzer and one BM25F scorer (I14) ---------------------------------------------------

test("analyzer_segments_cjk_and_folds_accented_latin", () => {
  // A Chinese or Japanese sentence is words, not one token: the query's words match the note's.
  const zh = analyzeLexical("我们决定把重试预算设为三次，超过以后直接报警。");
  expect(zh.size).toBeGreaterThan(5);
  for (const word of ["预算", "报警"]) expect(zh.has(word)).toBe(true);
  expect([...analyzeLexical("重试预算是多少次？")].filter((term) => zh.has(term)).length).toBeGreaterThan(0);
  const ja = analyzeLexical("再試行の予算は三回までと決めました。");
  expect(ja.has("予算")).toBe(true);
  expect(analyzeLexical("ภาษาไทยง่ายนิดเดียว").size).toBeGreaterThan(1);
  // Single-character CJK words are kept; the 2-character floor is for Latin script only.
  expect(analyzeLexical("把 a").has("把")).toBe(true);
  expect(analyzeLexical("把 a").has("a")).toBe(false);
  // Accented Latin: NFKC-normalised and case-folded, so composed and decomposed forms and cases meet.
  expect(analyzeLexical("DÉCIDÉ")).toEqual(analyzeLexical("de\u0301cide\u0301"));
  expect([...analyzeLexical("Größe ﬁle")]).toEqual(["größe", "file"]);
});

test("stemming_applies_to_latin_tokens_only", () => {
  expect([...analyzeLexical("deploying deployments")]).toEqual(["deploy", "deployment"]);
  // Non-Latin words are never stemmed or stopword-filtered, even where a Latin rule would fire.
  expect([...analyzeLexical("Проверки проверка")]).toEqual(["проверки", "проверка"]);
  expect([...analyzeLexical("the and Ελληνικά")]).toEqual(["ελληνικά"]);
});

const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
function note(id: string, text: string, sequence: number, fabric: Record<string, unknown> = {}): MemoryVectorRecord {
  return {
    ...scope,
    id,
    text,
    embedding: [],
    sequence,
    createdAt: "2026-10-19T00:00:00Z",
    metadata: { fabric: { v: 1, kind: "fact", ...fabric } },
  } as MemoryVectorRecord;
}

test("lexical_fields_split_body_keys_and_cues", () => {
  const record = note("n", "Body text", 1, {
    keywords: ["deploy"],
    tags: ["infra"],
    key: "a",
    cues: { entities: ["Frankfurt"], participants: ["Dana"], questions: ["where is the region?"] },
  });
  const fields = lexicalFields(record);
  expect(fields.body).toBe("body text");
  expect(fields.keys.split(" ").slice(0, 2)).toEqual(["deploy", "infra"]);
  expect(fields.keys).toContain("prismnotekey");
  expect(lexicalCues(record)).toBe("Frankfurt\nDana\nwhere is the region?");
  expect(fields.cues).toBe("frankfurt dana region");
  // Cues no longer ride in the keys field: each field has its own weight.
  expect(fields.keys).not.toContain("frankfurt");
});

test("order_and_confidence_come_from_one_score", async () => {
  const store = createMemoryVectorStore();
  await store.upsert([
    note("long", "the retry budget is documented in a long runbook about queues workers backoff jitter and alerts", 1),
    note("short", "retry budget three", 2),
    note("keyed", "three attempts", 3, { keywords: ["retry", "budget"] }),
    note("other", "lunch at noon", 4),
  ]);
  const hits = await queryLexical(store, { ...scope, terms: [...analyzeLexical("retry budget")], topK: 10 });
  // A short body holding both terms leads; a key-only match (keys weigh 3) beats the same terms buried in a long body.
  expect(hits.map((hit) => hit.id)).toEqual(["short", "keyed", "long"]);
  // Ranked by the score it reports (D4): descending relevance, every one in [0,1).
  const scores = hits.map((hit) => hit.score);
  expect(scores).toEqual([...scores].sort((a, b) => b - a));
  for (const hit of hits) {
    expect(hit.score).toBeGreaterThan(0);
    expect(hit.score).toBeLessThan(1);
    expect(hit.coverage).toBe(1);
    expect(hit.retrieval).toBe("lexical");
  }
  // A partial match reports partial confidence from the same terms.
  const partial = await queryLexical(store, { ...scope, terms: [...analyzeLexical("retry lunch")], topK: 10 });
  expect(partial.every((hit) => (hit.coverage ?? 0) > 0 && (hit.coverage ?? 1) < 1)).toBe(true);
});

test("idf_weighted_confidence_independent_of_query_length_padding", () => {
  const candidates = [
    { ...note("a", "frankfurt region database", 1), score: 0, fields: lexicalFields(note("a", "frankfurt region database", 1)) },
  ];
  const stats = { n: 100, length: { body: 300, keys: 0, cues: 0 }, df: { frankfurt: 1, region: 40, database: 40, project: 95, note: 95 } };
  const precise = scoreLexical(candidates, ["frankfurt"], stats)[0]?.coverage;
  // Padding the question with common words barely moves confidence; plain coverage would fall from 1 to 1/3.
  const padded = scoreLexical(candidates, ["frankfurt", "project", "note"], stats)[0]?.coverage ?? 0;
  expect(precise).toBe(1);
  expect(padded).toBeGreaterThan(0.85);
  // A rare unmatched term weighs more than a common matched one.
  const rareMiss = scoreLexical(candidates, ["region", "frankfurt", "zurich"], { ...stats, df: { ...stats.df, zurich: 0 } })[0];
  expect(rareMiss?.coverage ?? 1).toBeLessThan(2 / 3);
});

test("union_stats_put_scopes_on_one_scale", () => {
  const a = { n: 10, length: { body: 30, keys: 5, cues: 0 }, df: { retry: 2 } };
  const b = { n: 90, length: { body: 270, keys: 0, cues: 9 }, df: { retry: 1, budget: 4 } };
  expect(mergeLexicalStats([a, b])).toEqual({ n: 100, length: { body: 300, keys: 5, cues: 9 }, df: { retry: 3, budget: 4 } });
});

test("query_terms_bound_never_raw_fts_syntax", async () => {
  const dir = await import("node:fs").then(({ mkdtempSync }) => mkdtempSync(`${require("node:os").tmpdir()}/prism-lexical-`));
  const sqlite = await createSqliteMemoryStores({ path: `${dir}/m.sqlite` });
  try {
    for (const store of [sqlite.vectorStore, createMemoryVectorStore()]) {
      await store.upsert([note("n", "coffee near the door", 1)]);
      // The analyzer strips FTS syntax: quotes, operators and wildcards never reach a store.
      expect([...analyzeLexical('coffee" OR * NEAR(a b) -door')]).toEqual(["coffee", "near", "door"]);
      // A store refuses raw text or syntax handed to it as a term.
      for (const raw of ['coffee" OR "x', "coffee*", "a b", "NEAR(x)"])
        await expect(queryLexical(store, { ...scope, terms: [raw], topK: 5 })).rejects.toBeInstanceOf(MemoryValidationError);
      expect((await queryLexical(store, { ...scope, terms: ["coffee"], topK: 5 })).map((hit) => hit.id)).toEqual(["n"]);
    }
  } finally {
    sqlite.close();
    require("node:fs").rmSync(dir, { recursive: true, force: true });
  }
});

// --- the lexical leg fetches fewer records, never different ones ---------------------------------------------------

/** A store's own match and count calls: what the leg would score if it fetched every matching record. */
function lexicalLegOf(store: VectorStore) {
  const { lexicalQuery: matchAll, lexicalStats: statsOf } = store;
  if (matchAll === undefined || statsOf === undefined) throw new Error("the store has no lexical leg");
  return { matchAll, statsOf };
}

/** A seeded store whose vocabulary is Zipf-like: a few words are in most notes, most words are in few. */
function seededNotes(seed: number, count: number): MemoryVectorRecord[] {
  let state = seed;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
  const word = () => `w${Math.floor(60 * next() ** 3)}`;
  return Array.from({ length: count }, (_, index) => ({
    ...scope,
    id: `n${index}`,
    text: Array.from({ length: 3 + Math.floor(next() * 12) }, word).join(" "),
    embedding: [],
    // Repeated sequences make the id tie-break carry the order.
    sequence: Math.floor(index / 3),
    createdAt: "2026-12-04T00:00:00Z",
    ...(next() < 0.3 ? { metadata: { fabric: { v: 1, kind: "fact", keywords: [word(), word()] } } } : {}),
  }));
}

test("lexical_leg_returns_the_top_of_every_matching_record_while_fetching_fewer", async () => {
  const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
  const inner = createMemoryVectorStore();
  const { matchAll, statsOf } = lexicalLegOf(inner);
  await inner.upsert(seededNotes(7, 600));
  let fetched = 0;
  const store = {
    ...inner,
    lexicalQuery: async (query: VectorLexicalQuery) => {
      const rows = await matchAll(query);
      fetched += rows.length;
      return rows;
    },
  };
  let state = 99;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  let fetchedByLeg = 0;
  let matching = 0;
  for (let trial = 0; trial < 300; trial += 1) {
    const terms = [...new Set(Array.from({ length: 1 + Math.floor(next() * 6) }, () => `w${Math.floor(60 * next() ** 2)}`))];
    const topK = [1, 5, 32, 700][trial % 4] ?? 32;
    const all = await matchAll({ ...scope, terms });
    const expected = scoreLexical(all, terms, await statsOf(scope, terms)).slice(0, topK);
    fetched = 0;
    const hits = await queryLexical(store, { ...scope, terms, topK });
    expect(hits).toEqual(expected);
    fetchedByLeg += fetched;
    matching += all.length;
  }
  // The property above is the contract; this only shows the fetch is narrower on a skewed vocabulary.
  expect(fetchedByLeg).toBeLessThan(matching);
});

test("lexical_leg_fetches_only_the_rare_term_when_its_matches_settle_the_top", async () => {
  const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
  const inner = createMemoryVectorStore();
  const { matchAll } = lexicalLegOf(inner);
  const note = (id: string, text: string, sequence: number): MemoryVectorRecord => ({
    ...scope,
    id,
    text,
    embedding: [],
    sequence,
    createdAt: "2026-12-04T00:00:00Z",
  });
  await inner.upsert([
    ...Array.from({ length: 200 }, (_, index) => note(`common${index}`, "meeting notes about lunch", index)),
    note("rare1", "kubernetes kubernetes rollout meeting", 300),
    note("rare2", "kubernetes upgrade meeting", 301),
  ]);
  const asked: string[][] = [];
  const store = {
    ...inner,
    lexicalQuery: (query: VectorLexicalQuery) => {
      asked.push([...query.terms]);
      return matchAll(query);
    },
  };
  const [rare, common] = [...analyzeLexical("kubernetes meeting")] as [string, string];
  const hits = await queryLexical(store, { ...scope, terms: [rare, common], topK: 2 });
  expect(hits.map((hit) => hit.id)).toEqual(["rare1", "rare2"]);
  expect(asked).toEqual([[rare]]);
  // Asking for more than the rare term can supply needs every matching record.
  asked.length = 0;
  expect((await queryLexical(store, { ...scope, terms: [rare, common], topK: 5 })).map((hit) => hit.id)).toEqual([
    "rare1",
    "rare2",
    "common0",
    "common1",
    "common2",
  ]);
  expect(asked.flat().sort()).toEqual([rare, common].sort());
});

test("lexical_leg_with_a_denial_report_fetches_every_matching_record_once", async () => {
  const scope = { tenantId: "t", resourceId: "r", threadId: "a" };
  const inner = createMemoryVectorStore();
  const { matchAll, statsOf } = lexicalLegOf(inner);
  await inner.upsert(seededNotes(3, 200));
  const asked: string[][] = [];
  const store = {
    ...inner,
    lexicalQuery: (query: VectorLexicalQuery) => {
      asked.push([...query.terms]);
      return matchAll(query);
    },
  };
  const reports: unknown[] = [];
  const terms = ["w0", "w7", "w31", "w55"];
  const hits = await queryLexical(store, { ...scope, terms, topK: 3, onDeniedSources: (denials) => reports.push(denials) });
  expect(asked).toEqual([terms]);
  expect(hits).toEqual(scoreLexical(await matchAll({ ...scope, terms }), terms, await statsOf(scope, terms)).slice(0, 3));
});

test("ascii_text_skips_word_segmentation_with_identical_tokens", () => {
  // Gate M-T: the ASCII fast path must yield what the segmenter path yields. Compare with the same text plus one
  // non-ASCII character far from the words (that forces the segmenter), then drop that character's own token.
  const samples = [
    "Don't re-run npm_test 3.14x on abc123/def-ghi; the user's QUESTION: what are `tone`, `meeting`?",
    'export default {"field":"value"}; saved with write_file at `src/<signoff>/record.ts`. Then send the update.',
    "Running installs passed, e-mail x@y.io, v2.0.1-rc, CamelCaseWord and snake_case_word, 1st 2nd 10x",
  ];
  for (const text of samples) {
    const fast = analyzeLexicalTokens(text);
    const segmented = analyzeLexicalTokens(`${text} été`).slice(0, -1);
    expect(fast).toEqual(segmented);
  }
});
