# Plan 219.3 — the optional dense leg: offline screen (Task 2)

**Verdict: fail under the registered rule. The owner closed the dense leg on 2026-12-05 (criteria amendment 23, decision `denseLegClosed`).** Retrieval stays lexical with no embeddings. Plan 219.3 Tasks 3–8 and the dense items of plans 220–223 are dropped. Tasks 9–10 (store speed) still run.

| File | What |
| --- | --- |
| `screen.json` | The screen (`memory-model-dense-screen`, sha256 `f87b5e58…`): ids, flags, counts and hashes only. |
| `gates/owner-gate-md.json` | The owner's two decisions and the gate's disposition (dropped). |
| `lexical-leg-speed.json`, `lexical-leg-speed-10k-400.json` | Task 9: the lexical leg, full against slim read. |
| `index-write-speed.json` | Task 10: single-note markdown writes, `index.md` each batch against coalesced. |

**Run.**

- Commit `86ca1fba`, from a clean worktree, because this checkout's `src/provider-kit` holds others' uncommitted edits.
- Criteria `935c9d67…` (amendment 22, the rule frozen before the reading).
- Two pinned local embedders (`denseLeg.embedders`): `bge-small-en-v1.5` (`en-small`) and `paraphrase-multilingual-MiniLM-L12-v2` (`multi-small`).
- 521 s with no network call.
- 4,193 notes and 2,184 queries per embedder. Embedding took about 41–48 ms a note and 6 ms a query on CPU. The exact scan took 0.02 ms at p50.

**The rule** (`denseLeg.screen`): the screen passes if some embedder and fusion pair passes both checks below.

- **Paraphrase:** hit@5 over the 48-item paraphrase set gains on RT (exact sign test, p < 0.05).
- **D2:** every D2 metric (hit@5, candidate recall@32, shown and all-required coverage, all ranking-level) stays within 2 points of RT on the read split of LoCoMo, Compact-Bench and the lifecycle snapshots.

The similarity map and the convex weight were fitted on the fit split only (1,065 rows).

| Embedder, fusion | Paraphrase hit@5 (RT 12.5) | Discordant (fused / RT), p | D2 read split, worst |
| --- | --- | --- | --- |
| en-small, max | 43.75 | 16 / 1, 0.0003 | Compact-Bench shown −33.1, all-required −29.3, hit@5 −20.4 |
| en-small, convex(0.7) | 43.75 | 15 / 0, 0.00006 | Compact-Bench shown −4.69, all-required −4.39 |
| multi-small, max | 27.08 | 8 / 1, 0.039 | Compact-Bench shown −37.2, all-required −32.9 |
| multi-small, convex(0.9) | 20.83 | 4 / 0, 0.125 (no gain) | none below −2 |

**What the closest pair gained and lost.**

- en-small with convex(0.7) gained on the LoCoMo read split: all-required +13.3, hit@5 +6.7. It also gained on lifecycle all-required (+8.5).
- Its Compact-Bench losses are literal atoms:
  - on the read split, 42 rows lost all-required coverage, 35 of them file paths;
  - 14 rows gained it.
- Meaning-near chunks enter the 1,200-token budget ahead of the chunk that holds the exact string.

**Also read.**

- **`dense-only` (diagnostic):** paraphrase hit@5 was 45.8 (en-small) and 41.7 (multi-small). Compact-Bench hit@5 fell to 48.9 and 37.2, against RT's 94.7.
- **D3 (non-English, 20 queries):** every arm scored 100 except `dense-only` with en-small (95). The set has no cross-language query (n = 0).
- **Lexical candidate cap** (a reading only, never built): the largest match on any query was 359 rows. A cap of 256 bit on 7 stores and changed no row's candidate recall or all-required coverage. Caps of 512 and 1,024 never applied.

**Reproduce.**

```sh
timeout 900 bun scripts/memory-bench/dense/embedders.mjs --install
PRISM_MEMORY_BENCH_SOURCE=86ca1fbaf896c89813651a6a66743f8a8b9311b4 timeout 1800 bun scripts/memory-bench/retrieval-bench.mjs \
  --partition dev --arm RT,dense-only --embedder en-small,multi-small --output docs/_evidence/memory-bench/219.3/screen.json
```
