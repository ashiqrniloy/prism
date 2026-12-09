import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runDenseScreen } from "../retrieval-bench.mjs";
import {
  assertEmbedderPinned,
  cosine,
  createFakeEmbedder,
  EMBEDDERS,
  embedderStatus,
  loadEmbedder,
  modelsDir,
  runtimeDir,
  TRANSFORMERS_VERSION,
  withNoNetwork,
} from "./embedders.mjs";
import { discordance, fuseRanking, screenVerdict, signTest, splitOf } from "./screen.mjs";

const HERE = dirname(new URL(import.meta.url).pathname);

/** A bench cache with the runtime's package marker and the committed lock, and `name`'s files holding `content`. */
function fakeCache(name, content) {
  const env = { PRISM_BENCH_CACHE: mkdtempSync(join(tmpdir(), "prism-dense-cache-")) };
  const runtime = runtimeDir(env);
  mkdirSync(join(runtime, "node_modules", "@huggingface", "transformers"), { recursive: true });
  writeFileSync(
    join(runtime, "node_modules", "@huggingface", "transformers", "package.json"),
    JSON.stringify({ version: TRANSFORMERS_VERSION }),
  );
  cpSync(join(HERE, "lock", "package-lock.json"), join(runtime, "package-lock.json"));
  const pin = EMBEDDERS[name];
  for (const file of Object.keys(pin.files)) {
    const path = join(modelsDir(env), pin.model, pin.revision, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return env;
}

test("dense_arm_refuses_an_embedder_whose_file_hash_differs_from_the_pin", async () => {
  const env = fakeCache("en-small", "not the pinned model");
  expect(embedderStatus("en-small", { env })).toMatchObject({ installed: false });
  expect(embedderStatus("en-small", { env }).reason).toMatch(/does not hash to its pin/);
  expect(() => assertEmbedderPinned("en-small", { env })).toThrow(/does not hash to its pin/);
  await expect(loadEmbedder("en-small", { env })).rejects.toThrow(/does not hash to its pin/);
  // The same bytes under a pin that names them are accepted: the check is the hash, not the path.
  const hash = new Bun.CryptoHasher("sha256").update("not the pinned model").digest("hex");
  const pins = {
    "en-small": {
      ...EMBEDDERS["en-small"],
      files: Object.fromEntries(Object.keys(EMBEDDERS["en-small"].files).map((file) => [file, hash])),
    },
  };
  expect(embedderStatus("en-small", { env, pins }).installed).toBe(true);
  expect(() => embedderStatus("nope", { env })).toThrow(/unknown embedder/);
});

// --- a synthetic screen ------------------------------------------------------------------------------------------------

const TOPICS = ["deploy window", "retry budget", "cache directory", "database region", "release owner", "log retention"];
const REWORD = {
  "deploy window": "when may we ship",
  "retry budget": "how many attempts are allowed",
  "cache directory": "where are build artifacts kept",
  "database region": "which country hosts the data",
  "release owner": "who signs off a version",
  "log retention": "how long are records kept",
};

/** One synthetic store: a note per topic with paraphrase-friendly words, RT's lexical window from word overlap. */
function syntheticStore({ suffix = "", readShift = 0 } = {}) {
  const notes = TOPICS.map((topic, index) => ({
    id: `n${index}`,
    text: `${topic}: ${REWORD[topic]} — ${topic} note ${index}`,
    tokens: 20,
    level: "project",
  }));
  const lexicalFor = (query) =>
    notes
      .map((note) => ({ id: note.id, relevance: query.split(" ").filter((word) => note.text.includes(word)).length / 4 }))
      .filter((hit) => hit.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || (a.id < b.id ? -1 : 1));
  const rows = [];
  TOPICS.forEach((topic, index) => {
    const gold = new Set([`n${index}`]);
    for (const set of ["locomo", "compact-bench", "lifecycle"]) {
      const id = `${set}-${index}${suffix}`;
      const read = splitOf(`${set}:${id}`) === "read";
      // A read row's query can be shifted without touching any fit row.
      const query = read && readShift ? `${REWORD[TOPICS[(index + readShift) % TOPICS.length]]}` : topic;
      rows.push({ set, id, ability: "a", query, gold, d2: true, lexical: lexicalFor(query), tool: {}, caps: {} });
    }
    rows.push({ set: "paraphrase", id: `p-${index}${suffix}`, ability: "a", query: REWORD[topic], gold, lexical: [], tool: {}, caps: {} });
  });
  return { notes, rows, roundsOf: (id) => [id], capCounters: {} };
}

const screen = (stores) =>
  runDenseScreen({
    partition: "dev",
    arms: ["RT", "dense-only"],
    embedders: ["fake"],
    revision: "0".repeat(40),
    sets: { hashes: {}, snapshots: null },
    paraphrases: [],
    pin: false,
    embedderFor: async () => createFakeEmbedder({ dimensions: 128 }),
    stores: async function* () {
      for (const store of stores) yield store;
    },
  });

test("fusion_is_fitted_on_the_fit_split_only", async () => {
  const stores = ["", "b", "c"].map((suffix) => syntheticStore({ suffix }));
  const base = await screen(stores);
  expect(base.fits.fake.fitRows).toBeGreaterThan(0);
  // Every read row changed, every fit row the same: the map and the weight must not move.
  const shifted = await screen(["", "b", "c"].map((suffix) => syntheticStore({ suffix, readShift: 1 })));
  expect(shifted.fits).toEqual(base.fits);
  // A read set never reaches the fit: paraphrase and non-English rows are always read.
  expect(base.rows.filter((row) => row.set === "paraphrase").every((row) => row.split === "read")).toBe(true);
  expect(base.counts.paraphrase.fit).toBe(0);
  // And the fit does read the fit rows: dropping them changes it.
  const fitOnly = stores.map((store) => ({
    ...store,
    rows: store.rows.filter((row) => !row.d2 || splitOf(`${row.set}:${row.id}`) === "read"),
  }));
  await expect(screen(fitOnly)).rejects.toThrow(/similarity map needs a spread/);
});

test("screen_verdict_follows_the_registered_rule", () => {
  const ok = { locomo: { hit5: 0, candidateRecall32: -1.9, shownCoverage: 0, allRequired: 0 } };
  const cell = (paraphrase, d2Read = ok) => ({ embedder: "e", fusion: "max", paraphrase, d2Read });
  // A paired gain (sign test p < 0.05, more fused-only items) and no D2 metric 2+ points down: pass.
  expect(screenVerdict([cell(discordanceOf(12, 1), ok)]).pass).toBe(true);
  // The gain without significance does not pass.
  expect(screenVerdict([cell(discordanceOf(5, 2), ok)]).pass).toBe(false);
  // A significant loss is not a gain.
  expect(screenVerdict([cell(discordanceOf(1, 12), ok)]).pass).toBe(false);
  // A gain with a D2 metric more than 2 points down does not pass, and names the regression.
  const regressed = screenVerdict([cell(discordanceOf(12, 1), { locomo: { ...ok.locomo, allRequired: -2.1 } })]);
  expect(regressed.pass).toBe(false);
  expect(regressed.cells[0].regressions).toEqual(["locomo.allRequired"]);
  // A missing D2 reading is never a pass.
  expect(screenVerdict([cell(discordanceOf(12, 1), { locomo: { ...ok.locomo, hit5: null } })]).pass).toBe(false);
  // One passing pair is enough.
  expect(screenVerdict([cell(discordanceOf(5, 2)), cell(discordanceOf(12, 1))]).passing).toEqual([{ embedder: "e", fusion: "max" }]);
  expect(signTest(0, 0)).toBe(1);
  expect(signTest(19, 0)).toBeLessThan(0.0001);
});

function discordanceOf(candidateOnly, comparatorOnly) {
  const rows = (pattern) => pattern.map((hit5) => ({ hit5 }));
  const a = [...Array(candidateOnly).fill(true), ...Array(comparatorOnly).fill(false)];
  const b = [...Array(candidateOnly).fill(false), ...Array(comparatorOnly).fill(true)];
  return discordance(rows(a), rows(b));
}

test("fused_ranking_reads_zero_for_the_absent_route_and_breaks_ties_by_lexical_rank", () => {
  const map = { c0: 0, c1: 1 };
  const lexical = [
    { id: "a", relevance: 0.8 },
    { id: "b", relevance: 0.4 },
  ];
  const dense = [
    { id: "c", cosine: 0.9 },
    { id: "b", cosine: 0.5 },
  ];
  expect(fuseRanking({ lexical, dense, map, fusion: "max" })).toEqual(["c", "a", "b"]);
  expect(fuseRanking({ lexical, dense, map, fusion: "convex", alpha: 0.9 })).toEqual(["a", "b", "c"]);
  expect(fuseRanking({ lexical, dense, map, fusion: "dense-only" })).toEqual(["c", "b"]);
});

test("screen_makes_no_network_call_with_a_warm_cache", async () => {
  // The synthetic screen runs inside the guard; a fetch would throw and fail the run.
  const report = await withNoNetwork(() => screen([syntheticStore()]));
  expect(report.kind).toBe("memory-model-dense-screen");
  await expect(withNoNetwork(() => fetch("https://example.invalid/"))).rejects.toThrow(/network call refused/);
  // The pinned models, when this machine's bench cache holds them, load and embed with the network refused.
  if (!embedderStatus("en-small").installed) return;
  await withNoNetwork(async () => {
    const embedder = await loadEmbedder("en-small");
    const [a, b] = await embedder.embed(["the deploy window is friday", "we ship on fridays"]);
    expect(a.length).toBe(EMBEDDERS["en-small"].dimensions);
    expect(cosine(a, b)).toBeGreaterThan(0.3);
  });
});
