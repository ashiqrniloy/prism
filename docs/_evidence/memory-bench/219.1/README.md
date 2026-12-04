# Plan 219.1 evidence: retrieval

Written 2026-12-03. Plan 219.1 rebuilds long-term-memory retrieval: one analyzer and one BM25F scorer, a bounded activation score, query cues, an association index, recall modes and metamemory. Gate M-T (rows T1–T8 in `scripts/memory-bench/memory-model-criteria.json`) reads it. Files here hold counts, ids and hashes only.

## The baseline (Task 2)

`baseline.json` was recorded before any Task 3 code. It is built by `scripts/memory-bench/retrieval-bench.mjs` and pinned to source revision `e3ddea00` (plan 219.2 committed). The run makes no model call and took 95 seconds.

```sh
PRISM_MEMORY_BENCH_SOURCE=e3ddea00627472cb06868a929a310fa90fe21c7f \
PRISM_TEST_POSTGRES_URL=postgres://… \
  timeout 1800 bun scripts/memory-bench/retrieval-bench.mjs --partition dev --arm P,full-r \
  --output docs/_evidence/memory-bench/219.1/baseline.json
```

**P and full-r are one reading here.** Both arms recall with the same configuration on every store, so `configHash.exchangeRecall` and `configHash.lifecycleRecall` are equal. Where the configs differ, the difference is not read by this bench:

- On the QA replay, `full-r` adds only exchange step traces, a write-side setting.
- On the lifecycle, `full-r` runs the package defaults and `P` the conversational preset. They differ only in passive injection and the exchange archive.

The bench runs the `memory.recall` tool and the recall it wraps, so on one store both arms give the same result. `full-r` differs from `P` by the notes Rehearsal writes, and only the `full-r` snapshots hold those. No `P` store was kept, so the snapshot blocks are a `full-r` reading under each arm's recall config.

| Row | Store / set | Reading (both arms) |
| --- | --- | --- |
| T2 candidate recall@32 | LoCoMo dev, exchange ingest (60) | 0.783 |
| T1 shown coverage / all-required | LoCoMo dev, exchange ingest | 0.528 / 0.450 |
| T2 | Compact-Bench retention atoms (1,255 with gold) | 0.955 |
| T1 | Compact-Bench retention atoms | 0.818 / 0.756 |
| T2 | full-r lifecycle snapshots (138 with gold, 7 seeds) | 1.000 |
| T1 | full-r lifecycle snapshots | 0.831 / 0.573 (hy4-flash-free seeds 1–4: 0.850 / 0.610; hy4-flash seeds 5–7: 0.806 / 0.525) |
| T2 | full-r LoCoMo temporal snapshots (12) | 0.917 |
| T1 | full-r LoCoMo temporal snapshots | 0.778 / 0.750 |
| T5 | paraphrase hit@5 (48; the original questions: 0.583) | 0.083 |
| T5 | non-English hit@5 (20: zh 0, ja 0, fr/es/pt 1, de 0.67) | 0.350 |
| T6 | AUROC answerable vs unanswerable (195 / 33) | 0.559 (LoCoMo 0.404, lifecycle 0.524) |
| T6 | false abstentions / correct abstentions | 0 / 1 |
| T4 | ordered top 32 identical to SQLite, of 60 queries | markdown 60, in-memory 0, Postgres 0 (mean overlap 0.63, 0.64) |
| T8 | recall tool p50 / p95, SQLite | 10k notes 17 / 35 ms; 100k notes 162–164 / 282–308 ms |

Where misses happen (`ceiling.mjs` `retrievalStage`, rows that are not all-required):

- **LoCoMo:** 13 never a candidate, 10 candidate but not shown, 10 shown but incomplete.
- **Compact-Bench:** 57 never a candidate, 85 candidate but not shown, 164 shown but incomplete.
- **Lifecycle:** every miss (59) is shown but incomplete. The value is found, but not every note that holds it is shown.

### What the baseline already says

- **D3 and D6 are confirmed (T4).** Postgres and the in-memory store agree with SQLite on no query, while the markdown index (a pass-through to SQLite) agrees on all 60. This is the parity gap Task 3 closes.
- **T5.** Text without spaces is unsearchable: Chinese and Japanese hit@5 is 0. Paraphrase hit@5 falls from 0.583 on the original questions to 0.083, which is the cost of having lexical retrieval only.
- **T6.** Confidence does not separate answerable from unanswerable: AUROC is 0.56, and 0.40 on LoCoMo. The tool abstains on 1 of 33 unanswerable items. Coverage is the confidence signal today (D4).
- **Shown versus candidate (T1).** Lifecycle candidate recall is perfect, but only 57% of questions see every gold note. The budget and grouping, not the store, lose the rest.

## Store sources and rules

- **Exchange ingest.** Deterministic ingest of rounds (`replay.mjs` `ingestHaystackRounds`) into SQLite:
  - **LoCoMo dev.** The draw in `robustness-locomo.json`: 60 questions over 10 conversations. The query is the question, and the gold is the rounds holding the annotated evidence messages.
  - **Compact-Bench retention.** The 30 drawn sessions. Each history is chunked the way the exchange archive stores it: system messages dropped, text kept verbatim, a new chunk at each user message, and a split at 16,384 characters. Compact-Bench has no questions, so each annotated atom becomes a query. The query is the atom's literal value, and the gold is every chunk holding that value. Abilities are the atom kinds.
  - **Atoms with no gold.** 633 atoms appear in no chunk (they are details of the future requests), so they count as `noGold` and are never scored.
- **full-r snapshots.** The manifest is `scripts/memory-bench/fixtures/memory-model/retrieval/snapshots/full-r.json`. Each snapshot's sha256 is checked, then a copy is opened. Opening a snapshot migrates its SQLite schema, so the originals stay untouched. Both kinds were written by the pre-219.2 product.
  - **The 7 lifecycle seeds.** Each is queried by the lifecycle's own recall query (the key) for every key a session needed. The gold is the notes holding the key's final value; `owner` was never supplied, so it is unanswerable.
  - **The 12 LoCoMo temporal stores.** A Rehearsal note covers the rounds `rehearsal-rounds.json` names (`replay.mjs`'s grading). Their route is unrecorded, because the free and paid jobs wrote one path.
- **Cue quality by writer model.** No `full-r-tiered` snapshots exist (gate M-3 stopped that arm), so this reading waits for gate M-T's lifecycle snapshots on one route (plan 219.2 Task 14's amendment to this task).

## The frozen sets

The sets are hashed into `memory-model-criteria.json` by amendment 19. `retrieval-bench.mjs --verify-sets` re-checks every rule.

| Set | File | Contents |
| --- | --- | --- |
| paraphrase | `fixtures/memory-model/retrieval/paraphrase/index.json` | 48 rewrites of the LoCoMo dev questions that have fine gold. Named entities are kept, and no other analyzed term is shared with the gold rounds. The text keeps dataset entities, so it stays in `<bench cache>/219.1/retrieval/paraphrase.json`; the index pins its sha256 and each rewrite's |
| non-english | `…/non-english/set.json` | 30 notes (8 Chinese, 8 Japanese, 8 accented Latin, 6 English distractors) and 20 queries with gold ids |
| parity | `…/parity/set.json` | 510 notes over three scopes (a third keyed) and 60 queries, generated from seed `prism-219.1-parity` |
| abstention | `…/abstention/set.json` | 228 ids: LoCoMo dev (12 adversarial unanswerable, 48 answerable) and the lifecycle keys (21 `owner` unanswerable, 147 answerable) |

Amendment 18 records the owner's approval (2026-12-03) of amendments 14 and 17 from plan 219.2. It comes before amendment 19 in the chain.

## Gate M-T: offline rows (Task 9)

Run 2026-12-03 on commit `1db2b809` (Tasks 2–8 committed), 734 seconds, no model call, Postgres under podman (`pgvector/pgvector:pg16`), host load about 17.

```sh
PRISM_MEMORY_BENCH_SOURCE=1db2b80998ea833420048ba63a784f9ba813fd2d PRISM_TEST_POSTGRES_URL=postgres://… \
  timeout 3000 bun scripts/memory-bench/retrieval-gate.mjs --offline
```

`retrieval-gate.mjs` runs the retrieval bench for `RT` and its eight leave-one-outs (`RT_ARMS` in `retrieval-bench.mjs`), runs the T3 ranking property suite, and pairs `RT` item by item with `baseline.json`. The bench reading is `gates/offline-mt.json`; the gate evidence is `docs/_evidence/memory-bench/memory-model/M-T/evidence.json`. Offline, `vs-p` and `vs-full-r` read one baseline number (Task 2), so the two T1/T2 tests are one comparison.

| Row | Test | Reading | Status |
| --- | --- | --- | --- |
| T1 | all-required coverage, pooled gain, no ability below −2 | +2.38 points (CI 0 to 5.06, 210 items, 23 clusters); `locomo:temporal` −8.33 (one of 12 items), `locomo:single-hop` +16.67, `lifecycle:fact` +9.52 | miss |
| T2 | candidate recall@32, non-inferior | −0.48 points (CI −1.71 to 0) | pass |
| T3 | ranking violations (I13) | 0: 5,000 synthetic trials, 0 band violations and 0 of 180 single- vs multi-scope disagreements on the parity set | pass |
| T4 | ordered top 32 across SQLite, markdown, in-memory, Postgres | 60 of 60 identical on every adapter (baseline: in-memory 0, Postgres 0) | pass |
| T5 | paraphrase hit@5 gain vs P | 0.083 → 0.125, +4.17 points (CI 0 to 9.26) | miss |
| T5 | non-English hit@5 ≥ 0.8 | 1.0 (baseline 0.35; zh and ja 0 → 1) | pass |
| T6 | AUROC gain vs P | 0.5586 → 0.5618, +0.32 points (CI −0.28 to 1.79) | miss |
| T6 | false abstentions gain vs P | 0 → 0 (cannot gain: P has none) | miss |
| T8 | p95 ratio vs P at 10k / 100k | 0.60 / 0.80 (20.9 ms / 224 ms) | pass; the cue-share test is live, so the row reads missing |
| T7 | QA per ability | live, and `awaitingSuite` (MemoryArena not adopted) | missing |

Beside the decisive rows, not paired (the baseline kept no Compact-Bench rows): Compact-Bench retention all-required 0.756 → 0.852, shown coverage 0.818 → 0.896, candidate-not-shown misses 85 → 11. Its p95 rose from 18 to 81 ms on the small per-session stores.

**The T1 miss.** `conv-44:30` (temporal) is still a candidate but is no longer shown, and that is the only `locomo:temporal` change. With 12 items per ability, one lost item is −8.33 points, below the −2 floor. Task 3 predicted this kind of shift: BM25 length normalisation moves the long exchange notes. Four items gained: `conv-47:98`, `conv-50:91` (single-hop), `conv-43:4` (hit@5) and four lifecycle `region` facts.

**Leave-one-outs offline.** None of the eight changes a decisive row offline: every paired estimate is 0, and `RT-assoc` changes one item's candidates. The offline stores carry no Rehearsal cues (exchange ingest), no episode scope and no touched paths, and the bench queries take the inferred mode. The offline bench therefore cannot tell the stages apart, and their verdicts need the live screen.
