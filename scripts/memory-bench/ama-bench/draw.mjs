#!/usr/bin/env bun
/**
 * Plan 219 Task 7: the frozen AMA-Bench draw (arXiv 2602.22769; dataset AMA-bench/AMA-bench, MIT).
 *
 * AMA-Bench ships one `test` split, so the bench carves its own partitions, label-blind: only `episode_id`, `domain`
 * and `total_tokens` are read. Episodes over `maxTokens` are left out (cost bound; the long Open-World QA tail runs to
 * ~1M tokens). Inside a domain, episodes are ordered by ascending SHA-256(seed + ":" + episode_id) and dealt in turn
 * to dev, heldout-a and heldout-b, `perDomain` each. The partition file holds ids and hashes only, never text.
 *
 *   bun scripts/memory-bench/ama-bench/draw.mjs <open_end_qa_set.jsonl> [--write]
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export const AMA_BENCH_DRAW_FILE = new URL("../work-outcome-ama-bench.json", import.meta.url);
export const AMA_BENCH_UPSTREAM = Object.freeze({
  code: "https://github.com/AMA-Bench/AMA-Hub",
  data: "https://huggingface.co/datasets/AMA-bench/AMA-bench",
  codeRevision: "ddfd319e0be33424288c13806f1eafc63e625b59",
  datasetRevision: "a5777378066f53229a94557a7b192435cd027909",
  sha256sums: "3878f6c90c5ae2523adc12933dc944cbb21a5f4a5e6be0dddabdbae854bfcb24",
  file: "test/open_end_qa_set.jsonl",
  fileSha256: "45c36052e1520d87ad9de4114f71c9df42d4aac9cf158c0c353e800b653d65ff",
  license: "MIT (dataset card README.md `license: mit`; code LICENSE MIT)",
});
export const AMA_BENCH_SEED = "prism-219-ama-bench";
export const AMA_BENCH_MAX_TOKENS = 100_000;
export const AMA_BENCH_PER_DOMAIN = 2;
export const AMA_BENCH_PARTITIONS = Object.freeze(["dev", "heldout-a", "heldout-b"]);

const sha = (text) => createHash("sha256").update(text).digest("hex");

/** The draw over the episodes' metadata (episode_id, domain, total_tokens). */
export function drawAmaBench(episodes, { seed = AMA_BENCH_SEED, maxTokens = AMA_BENCH_MAX_TOKENS, perDomain = AMA_BENCH_PER_DOMAIN } = {}) {
  const byDomain = new Map();
  for (const { episode_id, domain, total_tokens } of episodes) {
    if (!(total_tokens <= maxTokens)) continue;
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(String(episode_id));
  }
  const abilities = Object.fromEntries(AMA_BENCH_PARTITIONS.map((p) => [p, {}]));
  for (const domain of [...byDomain.keys()].sort()) {
    const order = byDomain.get(domain).sort((a, b) => sha(`${seed}:${a}`).localeCompare(sha(`${seed}:${b}`)));
    AMA_BENCH_PARTITIONS.forEach((partition, k) => {
      abilities[partition][domain] = order.slice(k * perDomain, (k + 1) * perDomain);
    });
  }
  return {
    kind: "ama-bench-draw-v1",
    plan: 219,
    task: 7,
    seed,
    upstream: AMA_BENCH_UPSTREAM,
    draw: `episodes with total_tokens <= ${maxTokens}; per domain, ascending SHA-256("${seed}:" + episode_id), dealt ${perDomain} each to ${AMA_BENCH_PARTITIONS.join(", ")}; only episode_id, domain and total_tokens are read`,
    eligible: Object.fromEntries([...byDomain.keys()].sort().map((d) => [d, byDomain.get(d).length])),
    abilities,
  };
}

if (import.meta.main) {
  const [path] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const text = readFileSync(path, "utf8");
  if (sha(text) !== AMA_BENCH_UPSTREAM.fileSha256) throw new Error("AmaBenchSource: the dataset file does not match the pinned sha256");
  const episodes = text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { episode_id, domain, total_tokens } = JSON.parse(line);
      return { episode_id, domain, total_tokens };
    });
  const draw = drawAmaBench(episodes);
  const out = `${JSON.stringify(draw, null, 2)}\n`;
  if (process.argv.includes("--write")) writeFileSync(AMA_BENCH_DRAW_FILE, out);
  console.log(out);
}
