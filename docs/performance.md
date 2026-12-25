# Performance limits

Evaluation defaults are finite: 100 trace rows × 20 pages and 4 MiB aggregate trace data; one model-judge attempt with 30-second/16-KiB bounds; 8 comparison candidates, 1-MiB candidate results, 10,000 dataset items, and 4-MiB serialized reports. Hard caps are exported by `@arnilo/prism-hosts/evals`; overflow fails rather than truncating grading evidence.

## What it does

This page states Prism runtime limits that keep slow consumers and long sessions from becoming unbounded memory or latency problems.

## Release 0.1.0 capacity envelopes (frozen performance contract)

`scripts/benchmark-0.1.0.mjs` composes the six phase benchmark scripts
(0.0.23–0.0.28) into one 0.1.0 capacity envelope; the merged evidence is
checked in as `scripts/benchmark-0.1.0.json` and re-gated on every `bun run test`
by `scripts/benchmark-0.1.0.test.mjs` against the Task 0 freeze-manifest
capacity contract (`scripts/capacity-manifest.json`): a row that drifts
above its frozen p95 ceiling, a startup import above 250 ms, or a root pack
row beyond its ±5% diet tolerance fails the gate.

**Methodology.** Each leg is the same fixture as the phase benchmark that
introduced it (warmups and measured operations per leg are recorded in the
JSON `legs` array): in-process fakes and loopback fixture servers for the
network-free legs, disposable PostgreSQL 16 schema for the protected legs.
Measured on Node v24.18.0 / Linux x64 (local hardware; values are environment
evidence, not universal SLOs). Regenerate with:

```bash
bun scripts/benchmark-0.1.0.mjs --out scripts/benchmark-0.1.0.json
PRISM_TEST_POSTGRES_URL="postgresql://…" bun scripts/benchmark-0.1.0.mjs --out scripts/benchmark-0.1.0.json  # adds protected legs
```

## Multi-agent runtime concurrency (phase 35)

`bun scripts/benchmark.mjs --scenario multi-agent-runtime` is network-free (mock providers, in-process memory stores, no credentials). It measures concurrent independent sessions (1/4/16/32), supervisor fan-out and saturation (32 attempted delegates vs `maxActiveChildren`), parallel workflow fan-out maps (8×20 ms items at concurrency 2, ≥1.75× vs sequential), parallel workflow agent nodes, in-run tool concurrency, and an abort storm. Each result row carries p50/p95, throughput, heap delta, queued/dropped events, peak active provider calls, completions, and abort settle. Ceilings live in `scripts/budgets.json#multiAgentRuntime` (sanity bounds, machine-dependent). Exhaustive 59-manifest classification and recorded numbers: [`docs/_evidence/phase35-ai-runtime-package-matrix.md`](./_evidence/phase35-ai-runtime-package-matrix.md). Schema/safety/invariants: `scripts/benchmark-multi-agent.test.mjs`. Fan-out row: 8×20 ms items at concurrency 2, ≥1.75× vs sequential, peak workers ≤ 2. Supervisor saturation: 32 attempted delegates vs `maxActiveChildren` 4, overflow rejected, `activeAfter` 0.

```bash
bun scripts/benchmark.mjs --scenario multi-agent-runtime --out /tmp/prism-multi-agent.json
```

Recorded 2026-08-27, Node v24.19.0 / Linux x64, 5 warmups + 20 waves, 8 ms mock delay. 32 independent sessions p95 10.1 ms (vs 9.0 ms at n=1); supervisor cap-4 fan-out p95 9.4 ms; workflow 4 agent nodes at concurrency 2 p95 17.9 ms; 8 tools at concurrency 4 p95 17.4 ms; abort storm settled in 5.5 ms with zero leftover provider calls. Dropped events: 0 on every row. Task 6 three-run median p95 (2026-08-28, same fixture): sessions 9.9/9.9/10.6/12.0, supervisorFanOut 10.4, supervisorSaturation 10.3, workflowFanOut 84.5 (1.87×, peak workers 2), workflowAgentNodes 19.7, toolConcurrency 19.1, abortStorm 3.3 — all under `scripts/budgets.json#multiAgentRuntime` ceilings. Protected PostgreSQL (`PRISM_TEST_POSTGRES_URL`) skipped on this host; `release:gate` blocked until durable evidence exists. Memory-store router 16/32-worker reservations do not oversubscribe.

## Large-history and streamed-delta hot paths (plan 036)

The `multi-agent-runtime` scenario also covers 10,000 context-budget history rows and
5,000 streamed provider deltas. The 0.12 `applyContextBudget` measured the keep-set once,
advances a history head cursor during eviction, and slices the retained suffix once;
it never front-mutates the history array. Runtime request/response limit accounting
is described under [Byte accounting](#byte-accounting-plan-228); it never serializes a
whole request or a streamed delta.

Run with the existing network-free fixture:

```bash
bun scripts/benchmark.mjs --scenario multi-agent-runtime
```

Recorded 2026-08-28 on Node v24.19.0 / Linux x64, 5 warmups + 20 measured waves.
`contextBudget-10k-history` completed with zero history remaining; its p50/p95 were
2.481/3.708 ms and peak measured heap delta was 7,748,848 bytes. `provider-5k-deltas`
processed 5,000 deltas (320,015 serialized response bytes) at 4.253/5.847 ms p50/p95
with a 4,414,944-byte peak measured heap delta. These are local comparison evidence,
not portable SLOs; ceilings are in `scripts/budgets.json#multiAgentRuntime`.

Byte limits count UTF-8 bytes rather than JavaScript string length. A provider event
at the exact response-byte cap succeeds; one byte below it fails closed, including
multibyte Unicode deltas. Context-budget omission order and
newest-history preservation remain covered by the root context-budget tests.

## Byte accounting (plan 228)

`maxRequestBytes` and `maxResponseBytes` are per-frame process-safety caps (default 8 MiB, hard cap 64 MiB). Since plan 228 Task 4 they are charged without re-serializing:

- **Request.** `requestBytes` (`src/agent-session/helpers.ts`) sums the serialized size of each message, tool definition and context block, memoized by object identity in one `WeakMap`, plus the small remaining fields stringified per attempt. Each new part is still stringified once, so a request that cannot be serialized still fails with the same `TypeError`. The value equals `JSON.stringify(request)`'s UTF-8 length for plain JSON data.
- **Response.** `providerEventBytes` charges a streamed text, thinking or tool-argument delta at the UTF-8 length of its strings plus a fixed 64-byte allowance per event. JSON escaping inside those strings is not counted. A whole tool call, media and other rare events are still stringified.
- **SSE reader.** `readSseEvents` (`src/provider-kit/transport.ts`) adds each decoded chunk's UTF-8 length to a running count and subtracts each consumed frame's, and it searches for the frame delimiter only in the new text plus the previous three characters. A frame spread over many chunks is no longer re-encoded or re-scanned per chunk. `sse_buffer_overflow` and `sse_event_overflow` trip at the same sizes.

Measured 2026-11-15, Bun 1.4.4, Linux x64, load average ~30 (best-of timings; Task 1's baseline was taken on the same machine):

| Workload | Before | After |
| --- | --- | --- |
| `maxRequestBytes` on a 217.6 KiB request (80 unicode messages + 20 tool schemas), one new message per attempt | 1.2–1.4 ms | 0.02–0.03 ms |
| `maxResponseBytes` on 2,000 text deltas | 0.85–1.07 ms | 0.18–0.31 ms |
| `readSseEvents`, one 240 KB frame in 938 × 256 B chunks | 236–390 ms (72.8 ms unloaded) | 4–9 ms |
| `readSseEvents`, 2,000 one-frame chunks | 14.6 ms median | 14.8 ms median (parsing dominates; the per-call UTF-8 count halved) |

Gates: `benchmark_byte_accounting_budget` (`scripts/benchmark-session-turn.test.mjs`) holds the kernel-side sized/serialized time ratio under `scripts/budgets.json#byteAccounting.ceilings.maxSizedToSerializedRatio` (0.2, the plan's ≥ 80% drop), and `sse_large_frame_in_small_chunks_is_linear` (`src/__tests__/provider-transport.test.ts`) checks that a 4× larger frame costs well under 16× (quadratic) the time.

## Per-run cost on a long branch (plan 255 Task 11)

A run's kernel work no longer grows with the branch the way it did. Before, every run start and every provider
request walked the whole branch several times. Now:

- **History repair.** The repair that answers unanswered tool calls in the provider view is kept on the session
  across runs. A run start walks only the entries appended since the last run. Checkout, a tip moved by another
  writer, a compaction, or a resume whose suspension owns calls repairs the whole branch again. Each run's
  tool-call id set reads the kept branch ids without copying them.
- **Capability check.** `assertMessagesSupportModelCapabilities` reads nothing when the model declares no
  input modalities. Otherwise it walks messages and blocks in place, with no copies.
- **Request bytes.** The `maxRequestBytes` charge reuses the previous request's part sizes for a part that is the
  same object at the same position. Only new parts go through the identity memo.
- **Snapshot appends.** `extendSnapshot` builds `entries` and `messages` on first read, in one copy, rather than
  copying three arrays per append.
- **Request assembly.** The input builder copies the history once, into the request array. The tool-declaration
  estimate for the compaction vote is kept per `tools` array and measured only when the vote reads it. The vote's
  branch estimate is kept per snapshot and carried across appends.

Measured 2026-12-12, Bun 1.4.5, Linux x64, load average ~3–6. Probe `kernel-run/p7.ts`: an instant provider,
compaction off, limits off, and one tool call plus one answer per run (4 entries per run).

| Branch | Before (ms per run) | After (ms per run) |
| --- | --- | --- |
| ~400 entries (runs 1–100) | 0.99 | 0.86–1.06 |
| ~8,000 entries (runs 1,001–2,000) | 4.39 | 0.73–0.98 |
| ~12,000 entries (runs 2,001–3,000) | 8.85 | 1.13–1.59 |

What still grows is a few linear passes per request: the request array itself, its byte charge, and the
provider view's copy. Each is a pointer copy or an identity compare per message.

Gates:

- `per_run_cost_growth_is_bounded` (`src/__tests__/run-cost-growth.test.ts`) runs in the serial timing stage. It
  holds the median run at ~8,000 entries to at most 3× the median at ~400 entries, after a JIT warm-up. Measured
  2.05–2.35×.
- `scripts/budgets.json#sessionTurnOverhead.ceilings.maxGrowthRatio` is 2.5 for both stores (was 10). Measured
  memory 0.60–0.78 and SQLite 0.92–1.22.

## Provider media: resolved once per session (plan 257 Task 10)

The Anthropic Messages codec, the Ollama Cloud native body and the System One provider used to decode every base64 media block in the history and fetch every URL image again on every request, and again on every retry, one item after another. A 40-turn session with 20 screenshots decoded and re-encoded all 20 each turn. Each provider instance now keeps a media cache (`docs/provider-kit.md`, Media cache), so per-request media work is O(new media) instead of O(media in history). A data block resolves once while the session hands the codec the same object. In steady state that is at most twice per block per process: once in the run that appended it, and once at the next run, which reads it from the session snapshot. A URL image is fetched once per session; at most 32 URL entries are kept per provider instance. URL fetches that miss the cache run four at a time.

## Long sessions: tail snapshots (plan 230 Task 3)

A session snapshot (each run, `messages()`, and the open of `agent.session({ id })`) reads the branch from its
newest compaction on: `readBranchPath({ from: "compaction" })` walks from the leaf to the compaction's
`throughEntryId` and stops. The compaction entry's checkpoint stands for the state before it (see
`docs/slots.md`). The open's read is also the session's first snapshot.

Measured 2026-11-16, Bun 1.4.4, Linux x64, load average ~13–15, on plan 230 Task 1's baseline session: 5,000
linear entries of ~400 characters, a compaction at entry 4,800 with `throughEntryId` e4779 and 20 kept ids
(median of 25):

| Store | Before (whole branch) | After (tail) |
| --- | --- | --- |
| SQLite | 5,000 rows, 48.2 ms (Task 1 quiet run: 33.7 ms) | 221 rows, 1.56 ms |
| Postgres 18.6, Unix socket | 5,000 rows, 35.9 ms (Task 1: 78.3 ms) | 221 rows, 2.67 ms (2 statements) |

Both snapshots hold the same 219 messages. A compaction that pins older entries (the coding compactor's plan
turn) costs one more read by id. The checkpoint carries folded `package_state` `append` logs across
compactions; `ceilings.stateLogEntries` (default 10,000) bounds per-key log growth, and `log.replace()` /
`external_state` `replace()` drop pre-rotation records from future checkpoints; superseded `set` values
are dropped.

## Long runs

`scripts/benchmark-long-job.mjs` drives one agent on a mock provider through 200 runs of 50 turns each
on one session (10,000 turns, one tool call per tool round) with the default compactor active.
`scripts/benchmark-long-job.test.mjs` gates the short mode (40 runs × 50 turns = 2,000 turns) in
`bun run test` against the ratio ceilings in `scripts/budgets.json#longRun` (`maxTurnOverheadRatio: 1.5`,
`maxHeapGrowthRatio: 1.05`, `maxStoreReadGrowthRatio: 1.25`). Full evidence:
[`docs/_evidence/long-run-soak.md`](./_evidence/long-run-soak.md).

```bash
bun scripts/benchmark-long-job.mjs --runs 200 --turns 50 --out docs/_evidence/long-run-soak.md
```

Measured 2026-11-18, Bun 1.4.4, Linux x64 (`contextWindow: 16000`, `payloadBytes: 512`):

| Store | Workload | Compactions | Turn 100 → end median | Overhead ratio | Heap growth (forced GC) | Store reads/turn (early → late) |
| --- | --- | ---: | --- | ---: | ---: | --- |
| SQLite (budgeted) | 200 × 50 (10,000 turns) | 181 | 1.5977 → 1.9787 ms | 1.238× | 8.00 → 7.31 MiB (-8.56%, run 50 → 200) | 0.767 (0.772 → 0.756, 0.980×) |
| JSONL (comparison) | 10 × 50 (500 turns) | 9 | 12.6933 → 13.8433 ms | 1.091× | 9.20 → 11.28 MiB (+22.68%, run 5 → 10) | 11.344 (8.417 → 17.200, 2.044×) |

Compaction reads the branch from `snapshot()` rather than reading the whole branch from root to leaf,
and run teardown drops the run's whole `RunScope` (its messages, skills and prompt tail), plus the session's
`durable` state on terminal runs, when a run ends. The JSONL store has no `readBranchPath` and caches
every entry of a session in memory, so store reads and retained heap grow linearly with session length;
use SQLite or Postgres for long-running jobs.

## Lexical leg: slim read (plan 219.3 Task 9)

`queryLexical` reads a store's `lexicalMatch` (ids and analyzed fields, no record decoded) and scores those rows. It then reads by id only the records that can reach the top `topK` (`lexicalQuery({ ids, skipMatch: true })`). `scripts/memory-bench/lexical-leg-speed.mjs` times the old (full) and new (slim) reads in one run on the same stores, and fails if any query's results differ.

The setup:

- seeded synthetic notes of 40–120 words over a Zipf-like 8,000-term vocabulary, with fabric metadata;
- 200 queries of 3–6 terms, `topK` 32;
- Postgres 16 with pgvector, `ANALYZE`d after the fill, on host networking.

Measured 2026-12-06, Bun 1.4.5, Linux x64, Ryzen 9 PRO 7940HS. Evidence: [`docs/_evidence/memory-bench/219.3/lexical-leg-speed.json`](./_evidence/memory-bench/219.3/lexical-leg-speed.json).

| Store | Notes | Matched rows p50 / p95 | Full p50 / p95 | Slim p50 / p95 | Gain p50 / p95 |
| --- | ---: | --- | --- | --- | --- |
| SQLite | 10,000 | 815 / 5,470 | 9.12 / 27.52 ms | 6.74 / 18.30 ms | 26% / 34% |
| Postgres | 10,000 | 815 / 5,470 | 21.55 / 105.64 ms | 16.30 / 103.92 ms | 24% / 2% |
| SQLite | 100,000 | 8,165 / 54,273 | 61.83 / 176.51 ms | 41.44 / 109.31 ms | 33% / 38% |
| Postgres | 100,000 | 8,165 / 54,273 | 81.01 / 218.60 ms | 41.85 / 117.19 ms | 48% / 46% |

The Postgres 10,000-note p95 in that run sat near 105 ms for both reads, which is noise from the machine. A rerun with 400 queries read SQLite 7.64 / 18.86 → 5.75 / 13.07 ms (25% / 31%) and Postgres 12.47 / 26.95 → 9.53 / 17.01 ms (24% / 37%) ([`lexical-leg-speed-10k-400.json`](./_evidence/memory-bench/219.3/lexical-leg-speed-10k-400.json)). Every gain clears the plan's 10% bar, so the change is kept.

Where the time went, at 10,000 notes on SQLite (p50):

- matching and reading the rows without the record took 6.1 ms;
- matching and decoding every row took 10.2 ms;
- extracting even `sequence` from the JSON in SQL took 8.9 ms, so the slim read reads no JSON at all;
- a by-id read that re-ran the FTS5 match took 5.0 ms against 0.2 ms by key, hence `skipMatch`.

No candidate cap was built: a cap changes ranking (plan 219.3 Task 2 reports what one would lose).

## Markdown store: coalesced `index.md` write (plan 219.3 Task 10)

`createMarkdownMemoryStores({ indexWrite: { coalesceMs } })` writes `index.md` at most once per interval instead of after every write batch (opt-in; the default is unchanged). `scripts/memory-bench/index-write-speed.mjs` seeds one tree per size, copies it, opens both modes, and times 200 single-note upserts on each, alternating which store goes first. A deferred write that the interval releases mid-run is paid by the next write and counted. After `flush()` the two `index.md` files must be byte-equal, or the run fails.

Measured 2026-12-06, Bun 1.4.5, Linux x64, Ryzen 9 PRO 7940HS, `coalesceMs` 1,000, on a busy machine (load average 30–40 on 16 threads, so absolute times sit above the 2026-12-04 figures). Evidence: [`docs/_evidence/memory-bench/219.3/index-write-speed.json`](./_evidence/memory-bench/219.3/index-write-speed.json).

| Notes | `index.md` | Each batch p50 / p95 | Coalesced p50 / p95 | Total for 200 writes (each / coalesced, flush included) |
| ---: | ---: | --- | --- | --- |
| 5,000 | 1.4 MB | 7.77 / 16.19 ms | 5.03 / 11.30 ms | 1.82 / 1.20 s |
| 20,000 | 5.8 MB | 31.43 / 61.24 ms | 16.77 / 29.14 ms | 6.79 / 3.68 s |
| 50,000 | 14.5 MB | 77.53 / 127.71 ms | 35.60 / 65.89 ms | 16.67 / 7.77 s |

What the coalesced write still pays is the note file, the derived SQLite upsert, the file-map journal append and `log.md`, plus one whole `index.md` write per interval. The trade: a reader of `index.md` may see it up to `coalesceMs` behind, and the store holds its lock across the interval.

## Tool progressive disclosure (plan 041)

`bun scripts/benchmark.mjs --scenario tool-search` is network-free (mock assembly, in-memory, no credentials). It builds a 128-tool fixture registry and assembles the provider input once per mode through `assembleProviderInput`: `toolsDisclosure "all"` (default, full tool set) vs `"search"` (top-k 16 plus the generated `search_tools` tool), then asserts provider-request tool-definition bytes shrink ≥ 60% and the index+score pass stays well under a turn. Frozen caps live in `scripts/budgets.json#toolSearch` (reduction floor 0.6, index+score ceiling 50 ms, disclosed-count ceiling 33 — sanity bounds, machine-dependent). Schema/caps/network-free gating in `bun run test`: `scripts/benchmark-tool-search.test.mjs`.

```bash
bun scripts/benchmark.mjs --scenario tool-search --out /tmp/prism-tool-search.json
```

Recorded 2026-08-30, Node v24.19.0 / Linux x64: tool bytes 31,923 → 4,329 (**86.4% reduction**, floor 60%), index+score 1.9–2.5 ms across three runs, disclosed 17 tools (top-k 16 + `search_tools`). Tool-accuracy fixtures (mock provider picking by name among 64/128 distractors, scripted scanner reading only the disclosed list) show search mode at full-exposure pick accuracy in both sizes — the conformance floor `search ≥ all` holds (`src/__tests__/tool-search.test.ts`).

## Workflow loop refinement (plan 045)

`bun scripts/benchmark.mjs --scenario workflow-loop` is network-free: five serial `loopNode` iterations each run one refinement through a mock provider and an in-memory checkpoint adapter. The frozen budget in `scripts/budgets.json#workflowLoop` allows 50 ms p95 per node execution, or 250 ms across all five iterations. The scenario also checks five provider calls, five finished iteration records, peak provider concurrency of one, and zero active work after completion.

Recorded 2026-08-31 on Node v24.19.0 / Linux x64: 5 warmups + 20 measured runs, p50 **2.356 ms**, p95 **6.443 ms** (**1.289 ms/iteration**), 352.88 runs/s. `maxNodes` remains the declared-node count; `maxIterations` is the independent runtime budget and stays hard-capped at 64. These timings are local evidence, not portable SLOs.

```bash
bun scripts/benchmark.mjs --scenario workflow-loop --out /tmp/prism-workflow-loop.json
```

## Secret redaction (plan 070)

`bun scripts/benchmark.mjs --scenario redaction` is network-free (in-memory, no credentials). It builds one transcript-scale string (≥ 1 MiB) and one small entry-shaped object, both carrying 16 realistic secret-shaped needles, and measures `redactSecrets` against a local copy of the ordered `needles.reduce(split/join)` loop it replaced for large strings: the two must stay byte-identical and no needle may survive either path. Caps live in `scripts/budgets.json#redaction` (same-process speedup floor 5, transcript p95 ceiling 250 ms, small-entry p95 ceiling 25 ms — sanity bounds, machine-dependent). Schema/caps/network-free gating in `bun run test`: `scripts/benchmark-redaction.test.mjs`.

```bash
bun scripts/benchmark.mjs --scenario redaction --out /tmp/prism-redaction.json
```

Recorded 2026-09-11, Node v24.19.0 / Linux x64: 1 MiB transcript × 16 needles **9.39 ms → 0.69 ms p50 (13.7×, floor 5×)**, small entry 0.15 ms p50 / 0.22 ms p95. Strings below 16 KB keep the ordered loop (`src/redaction.ts`): the equivalence check that guards the single scan costs more than the passes it saves below ~4 KB.

## Current-line root artifact diet

`npm pack --dry-run --json` on `@arnilo/prism` is gated by `scripts/budget-gate.test.mjs` against `scripts/budgets.json#root` (±5%). Repository-only history stays out of the tarball: `docs/_evidence/**`, `docs/release-*-evidence.md`, `docs/api-page-template.md`, `dist/__tests__`, and `*.map`. Every page linked from shipped `docs/index.md` must be in the pack. Recorded 2026-08-27: **923,045 packed / 3,149,665 unpacked / 375 files** (226 `dist` js+d.ts, 124 index-linked docs, 25 other). 0.1.0 freeze 713,454 / 293 stays historical.

## 0.1.4 tree-shake measurement (static-reachability proxy)

The 0.1.4 god-module split (agents/contracts → per-concern modules behind barrels) is
measured by a one-off script (`scripts/phase16-tree-shake.mjs`, deleted in plan 267 Task 8): `dist/agents.js`/`dist/contracts.js` byte
sizes, `dist/*.js` module count, and a static-import reachability count from the minimal
entry proxy, recorded in the 0.1.4 baseline (task 3 of plan 016; the file was deleted in plan 267 Task 8, see git history). Static
graph reachability is an upper-bound proxy, not a real bundle — a byte-accurate
tree-shake budget needs a bundler and actual consumer code, deferred behind a 0.1.7 DX
demand gate.

**Pass/fail thresholds.** Network-free rows fail above the frozen ceiling in
the table below; protected PostgreSQL rows fail above their per-phase
budgets.json ceilings (50/100 ms per the approved budget contract); startup
import fails above `startupImportMsCeiling` (250 ms) on a quiet machine — see the
startup-gate note below for how the in-chain check stays load-tolerant; root
packed bytes and
file count fail above baseline × 1.05. Labels: **network-free** = runs in
`bun run test` evidence, no network; **protected** = requires live PostgreSQL.

**Startup gate (plan 071 Task 3).** The in-`bun run test` check in
`scripts/budget-gate.test.mjs` asserts a *machine-relative ratio* rather than a raw
millisecond bound: cold-process `import('./dist/index.js')` wall time (trimmed mean
of five spawns, min/max dropped) over the median empty `node -e ''` process start
measured in the same run. External CPU load inflates both numbers, so the ratio held
at 3.3 idle, 3.5–4.1 with a full `bun run test` running concurrently, and up to 7.2 with
40 competing processes, while the absolute import alone moved 60 ms → 258 ms — the
same contention that failed the old fixed 250 ms check (273 ms at plan 070 Task 11,
1104.8 ms at Task 13, both at load average ~25). Off load
(loadavg-per-CPU < 1.5) the tight ratio ceiling (`importRatioCeiling` 8) and the
absolute ceiling (250 ms) are both asserted; under load the ratio ceiling widens to
`importRatioCeilingUnderLoad` (20) and the absolute bound becomes
evidence-of-record, still measured by `scripts/benchmark-0.1.0.mjs` (39.79 ms in
`scripts/benchmark-0.1.0.json`) and re-gated by `scripts/benchmark-0.1.0.test.mjs`;
the current-line scenario runner `scripts/benchmark.mjs` carries the six scenario
medians and no startup row. Both ceilings live in
`scripts/budgets.json#startup` with the calibration recorded in their `$comment`;
freeze deviation `dev-007` records the enforcement change (the frozen 250 ms number
itself is unchanged).

| Envelope | Recorded p95 ms | Ceiling ms | Source leg | Label |
| --- | ---: | ---: | --- | --- |
| oidcVerifyCacheHitMs | 0.151 | 5 | enterprise adapters (0.0.28) | network-free |
| oidcVerifyCacheMissMs | 0.351 | 100 | enterprise adapters (0.0.28) | network-free |
| policyDecisionMs | 0.052 | 100 | enterprise adapters (0.0.28) | network-free |
| mcpDiscoveryRoundTripMs | 1.563 | 250 | enterprise adapters (0.0.28) | network-free |
| mcpAuthHandshakeMs | 6.909 | 2,000 | enterprise adapters (0.0.28) | network-free |
| openapiToolCallMs | 0.011 | 1,000 | enterprise adapters (0.0.28) | network-free |
| artifactPut1MiBMs | 9.337 | 2,000 | enterprise adapters (0.0.28) | network-free |
| artifactPresignMs | 0.381 | 100 | enterprise adapters (0.0.28) | network-free |
| decisionApply | 4.484 | 5 | durable loops/HITL (0.0.25) | network-free |
| stickyMatch | 0.343 | 5 | durable loops/HITL (0.0.25) | network-free |
| snapshotCaptureRestore | 7.814 | 20 | durable loops/HITL (0.0.25) | network-free |
| a2uiPaint | 0.330 | 10 | durable loops/HITL (0.0.25) | network-free |
| enumerationList | 363.610 | 2,000 | coding/process/forge/egress (0.0.26) | network-free |
| processChunkPage | 0.048 | 10 | coding/process/forge/egress (0.0.26) | network-free |
| lspDiagnosticNormalize | 0.610 | 100 | coding/process/forge/egress (0.0.26) | network-free |
| forgePagination | 144.868 | 10,000 | coding/process/forge/egress (0.0.26) | network-free |
| proxyDownload | 86.879 | 30,000 | coding/process/forge/egress (0.0.26) | network-free |
| rendererStreamOps | 1.647 | 100 | coding/process/forge/egress (0.0.26) | network-free |
| agUiMapperSync | 33.059 | 100 | coding/process/forge/egress (0.0.26) | network-free |
| fsReadWriteRoundTripMs | 0.210 | 250 | ACP (0.0.27) | network-free |
| modeSwitchMs | 0.185 | 250 | ACP (0.0.27) | network-free |
| terminalChunkAckMs | 0.049 | 1,000 | ACP (0.0.27) | network-free |
| promptFirstUpdateMs | 0.082 | 2,000 | ACP (0.0.27) | network-free |
| promptEndMs | 0.094 | 30,000 | ACP (0.0.27) | network-free |
| policyAppend | 0.684 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| policyQuery | 1.274 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| evaluationAppend | 0.721 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| evaluationQuery | 0.918 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| workClaimComplete | 1.938 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| workContention | 5.002 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| routerRateContention | 17.582 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| routerBudgetContention | 6.018 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| routerCircuitContention | 27.098 | 50 | enterprise PostgreSQL (0.0.23) | protected |
| cleanupBatch | 3.509 | 100 | enterprise PostgreSQL (0.0.23) | protected |
| eventAppend | 1.553 | 50 | distributed events (0.0.24) | protected |
| eventPage | 3.187 | 50 | distributed events (0.0.24) | protected |
| effectClaimTransition | 2.642 | 50 | distributed events (0.0.24) | protected |
| eventCleanup | 1.255 | 100 | distributed events (0.0.24) | protected |
| effectCleanup | 3.174 | 100 | distributed events (0.0.24) | protected |
| reconnectCatchup | 8.374 | 100 | distributed events (0.0.24) | protected |

Install/startup rows (same helpers as the budget gate — no duplicate
measurement): startup import 41.7 ms (ceiling 250 ms). The recorded 0.1.0.json
pack rows (711,755 bytes / 295 files vs freeze 678,541 / 293) stay historical.
Live root pack is the current-line diet in `scripts/budgets.json#root` (see below).
Storage-growth rows and query plans from the protected legs are in the
recorded JSON (`storageBeforeCleanup` / `storageAfterCleanup` per leg).

Conformance companions: `scripts/durable-run-conformance.test.mjs`, `scripts/coding-tools-conformance.test.mjs` and `scripts/identity-policy-conformance.test.mjs` plus the
Task 3 packed-install journeys and Task 4 restart-recovery evidence (see
[`docs/0.1.0-readiness.md`](history/./0.1.0-readiness.md)).

## Release 0.0.28 enterprise auth, policy, MCP OAuth, API, and artifact adapters

`node scripts/benchmark-0.0.28.mjs` is network-free (in-process fake JWKS/OPA/API fetches plus loopback fixture servers for the authorization server, Prism MCP server, and S3-compatible object store). Checked `scripts/benchmark-0.0.28.json` (Node v24.18.0/Linux x64): 20 warmups, 100 measured ops per seam. (Node-era command)

| Scenario | Recorded p95 ms | Ceiling |
| --- | ---: | ---: |
| OIDC verify (warm JWKS cache) | 0.178 | 5 |
| OIDC verify (TTL-expired JWKS refetch) | 0.366 | 100 |
| OPA policy decision (fake endpoint) | 0.063 | 100 |
| MCP OAuth discovery round trip | 2.196 | 250 |
| MCP OAuth interactive handshake (PKCE + token + authorized connect) | 6.359 | 2,000 |
| OpenAPI tool call (compiled operation, fake API) | 0.023 | 1,000 |
| Artifact 1 MiB body put (fake object store) | 11.810 | 2,000 |
| Artifact presign | 0.630 | 100 |

Conformance: `scripts/identity-policy-conformance.test.mjs` (5 network-free cases: composed OIDC → OPA ledger → MCP OAuth tool → OpenAPI side effect → artifact body + signed delivery, adapter-absent baseline, hostile origins and limit ladder, redaction sweep). Values are environment evidence, not universal SLOs.

## Release 0.0.25 durable loops and human-in-the-loop

`node scripts/benchmark-0.0.25.mjs` is network-free (in-memory checkpoint store). Checked `scripts/benchmark-0.0.25.json` (Node v24.18.0/Linux x64): 20 warmups, 100 measured ops, 32 pending decisions, ~250 KiB snapshot, 64 A2UI ops/message. (Node-era command)

| Scenario | Recorded p95 ms | Ceiling |
| --- | ---: | ---: |
| Decision apply (batch CAS) | 3.913 | 5 |
| Sticky match | 0.407 | 5 |
| Snapshot capture/restore | 6.742 | 20 |
| A2UI paint | 0.348 | 10 |

Conformance: `scripts/durable-run-conformance.test.mjs` (8 network-free cases). Values are environment evidence, not universal SLOs.

## Release 0.0.26 coding intelligence, processes, forge, and egress

`node scripts/benchmark-0.0.26.mjs` is network-free (fake LSP/forge/proxy, synthetic 100k-file repo, real process spill). Checked `scripts/benchmark-0.0.26.json` (Node v24.18.0/Linux x64): 5 warmups, 20 measured ops, 100k enumeration files, 1 GiB process spill, 1,000 LSP diagnostics, 100 forge pages × 100 items, 64 MiB proxy download. (Node-era command)

| Scenario | Recorded p95 ms | Ceiling |
| --- | ---: | ---: |
| Git-aware enumeration (100k-file repo, ≤ 2 git invocations, 10k results cap) | 299.166 | 2,000 |
| Process chunk page (50 KiB pages over 1 GiB spill, 64 MiB retained) | 0.051 | 10 |
| LSP diagnostic normalization (1,000 diagnostics at hard per-file cap) | 0.210 | 100 |
| Forge pagination (100 pages × 100 check-runs, deduped) | 144.233 | 10,000 |
| Proxy download (64 MiB at default response cap, resident buffering ≤ 2× maxBytes) | 93.667 | 30,000 |
| Renderer stream (1,000-op A2UI surface as 16×64-op batches + full tree render) | 2.000 | 100 |
| AG-UI mapper sync path (4,000 events through the async pipeline, sync hooks only) | 30.924 | 100 |

Conformance: `scripts/coding-tools-conformance.test.mjs` (8 network-free cases: composed enumeration → LSP rename → process → forge → egress, symlink/ignore escape, LSP URI escape, process ownership, forge cross-tenant + token hygiene, egress private/metadata bypass, limit ladder, packed example). Values are environment evidence, not universal SLOs.

## Release 0.0.24 distributed events and tool effects

`node scripts/benchmark-0.0.24.mjs` is an explicit protected PostgreSQL benchmark behind `PRISM_TEST_POSTGRES_URL`. Checked `scripts/benchmark-0.0.24.json` (Node v24.18.0/Linux x64, PostgreSQL 16.14): 10 tenants × 10 principals × 1,000 events/owner, 16 producers/subscribers, 100 warmups, 1,000 measured ops, 10,000-event sustained replay, 100-row cleanup. (Node-era command)

| Scenario | Recorded p95 ms | Ceiling |
| --- | ---: | ---: |
| Event append / page | 1.502 / 3.103 | 50 / 100 |
| Effect claim+transition / cleanup | 3.084 / 3.242 | 50 / 100 |
| Event cleanup / reconnect catch-up | 1.370 / 7.883 | 100 / 2000 |

Sustained replay delivered 160,000 subscriber-events at 101.34 events/s. Five `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans used named indexes with no sequential scans. Process conformance (`scripts/postgres-process-conformance.test.mjs`) covers 16-process producers, `LISTEN` backend kill + poll catch-up, and pending/dispatched effect crash windows. Values are environment evidence, not universal SLOs.

## Release 0.0.23 enterprise PostgreSQL evidence

`node scripts/benchmark-0.0.23.mjs` is an explicit protected PostgreSQL benchmark, not part of `npm test` or `sdk:ready`. It requires `PRISM_TEST_POSTGRES_URL`, creates/drops an isolated schema, and checks frozen p95 ceilings from `scripts/budgets.json`. The checked `scripts/benchmark-0.0.23.json` evidence was recorded on Node v24.18.0/Linux x64 with `postgres:16-alpine`: 10 tenants × 10 principals × 1,000 policy/evaluation rows, 10,000 router keys, 16 pool clients, 100 warmups, 1,000 measured operations, and 100-row cleanup batches. (Node-era command)

| Scenario | Recorded p95 ms | Ceiling |
| --- | ---: | ---: |
| Policy append / query | 0.747 / 1.479 | 50 / 100 |
| Evaluation append / query | 0.698 / 0.963 | 50 / 100 |
| Work claim+complete / contention | 1.892 / 4.162 | 50 / 50 |
| Router rate / budget / circuit contention | 12.011 / 6.715 / 28.410 | 50 / 50 / 50 |
| Explicit cleanup batch | 2.981 | 100 |

The same run accepted 1,000 rate claims, accumulated 16,000 budget tokens, granted 1,000 circuit probes, and verified 14 named-index `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans with no sequential scans. Before cleanup it recorded 101,100 policy rows (68,517,888 bytes), 101,100 evaluation rows (97,296,384 bytes), and 121,100 router-rate rows; cleanup removed exactly 100,000 expired rate rows. PostgreSQL relation allocation does not necessarily shrink after `DELETE` under MVCC, so row removal—not immediate file shrink—is the cleanup assertion. Values are dated environment evidence, not universal production SLOs; size pools, partitions, retention, and cleanup frequency from host measurements.

## Release 0.0.16 performance budgets and artifact diet

Release 0.0.16 is a simplification/readiness release: it added no performance-affecting code, so the six network-free scenario medians are held at the 0.0.15 baseline and the win is a smaller published artifact. Budgets live in `scripts/budgets.json` (measured baselines + tolerance) and are enforced two ways:

- **Fast gate (every `bun run test`)** — `scripts/budget-gate.test.mjs` re-packs the root tarball (`npm pack --dry-run --json`) and fails if packed bytes, unpacked bytes, or file count exceed baseline + 5%, and fails if cold-process `import('./dist/index.js')` exceeds the 250 ms sanity ceiling. Negative fixtures prove an inflated/regressed value fails.
- **Release evidence runner** — `node scripts/benchmark-0.0.16.mjs` re-measures root pack + startup, spawns `benchmark-0.0.15.mjs` for the six scenario medians (reused unchanged), compares every value to `budgets.json` (throughput floor / latency ceiling at ±25%), prints the evidence report below, and exits non-zero on any regression. *(0.1.3, plan 015 Task 1: the per-version runners were consolidated into the parameterized runner `scripts/benchmark.mjs --scenario <name>`; the 0.0.16 evidence below is the historical record, budgets.json medians unchanged.)* (Node-era command)

**Artifact diet (the 0.0.16 finding).** The Task 1 tarball deny list dropped the historical `docs/review-coverage-*.md` (11 files, 283,022 bytes) from the root package: the root tarball went from **659,478 packed / 2,310,686 unpacked / 281 files** (0.0.15) to a budgeted **≈575,680 packed / 2,043,402 unpacked / 270 files**. The per-release `scripts/benchmark-0.0.*.mjs` history never shipped in artifacts (root `files` is `dist`/`docs`/`templates`/`CHANGELOG.md` only — zero `scripts/` entries packed), so no archive move was needed; `benchmark-0.0.16.mjs` consolidates the current evidence behind one budget-gating runner.

**Recorded budgets (`scripts/budgets.json`, measured 2026-07-26, Node v24.18.0, Linux x86_64):**

| Budget | Baseline | Tolerance |
| --- | --- | --- |
| Root packed bytes | 575,680 | +5% |
| Root unpacked bytes | 2,043,402 | +5% |
| Root file count | 270 | +5% |
| Aggregate packed bytes (44 manifests, reference only) | 1,217,694 | +10% |
| Startup `import('./dist/index.js')` | ~38 ms | ceiling 250 ms |
| Six scenario medians (below) | 0.0.15 baseline | ±25% |

**0.0.16 measured evidence** (`node scripts/benchmark-0.0.16.mjs`, 100 iterations each, network-free, 0 backpressure / 0 resource-limit signals; all 22 budget checks passed): (Node-era command)

| Scenario | throughput/s | p50 ms | p95 ms |
| --- | --- | --- | --- |
| openai-hosted-continuation | 5,514.9 | 0.1305 | 0.2735 |
| openai-realtime-envelope | 900.5 | 1.1277 | 1.2002 |
| ai-sdk-v4-stream-mapping | 23,850.4 | 0.0225 | 0.0795 |
| provider-package-metadata | 54,097.0 | 0.0066 | 0.0386 |
| rag-parse-replace-rerank-retrieve | 5,176.6 | 0.1428 | 0.3671 |
| memory-retention-export-rebuild | 13,952.1 | 0.0470 | 0.1339 |

Root startup measured ≈37.7 ms (ceiling 250 ms). Timing is machine-dependent, so medians carry a wide ±25% band and are release evidence rather than tight cross-machine guarantees; the deterministic artifact-size gate is the hard CI tripwire. Raise the baselines in `scripts/budgets.json` after a deliberate, reviewed performance change.

## Release 0.0.15 provider, RAG, and memory evidence

Run `node scripts/benchmark-0.0.15.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.15.test.mjs`. Default mode is network-free: fake Responses SSE/WebSocket transports, a fake AI SDK v4 model, zero-fetch provider-package registration, hash embeddings, in-memory RAG replacement/reranking/retrieval/status, and in-memory memory retention/export/rebuild. (Node-era command)

Scenarios: `openai-hosted-continuation`, `openai-realtime-envelope`, `ai-sdk-v4-stream-mapping`, `provider-package-metadata`, `rag-parse-replace-rerank-retrieve`, and `memory-retention-export-rebuild`.

Every row reports throughput, p50/p95 latency, heap, disk, queue/backpressure, and safety signals. `resourceLimitSignals` must be zero: hosted calls remain provider-owned, continuation stops after its finite path, Realtime credentials are absent from events, provider setup does not resolve credentials, retrieved RAG content stays inert, and memory export redacts the fixture secret. These are behavior/bound gates; host-local timings are comparison evidence, not portable release thresholds.

| Resource | Default / hard |
| --- | --- |
| OpenAI continuation hops | 8 |
| Realtime audio events / bytes per second | 64 / 256 · 1 MiB / 8 MiB |
| RAG document bytes | 1 MiB / 8 MiB |
| RAG rerank input / time / active calls | 64 KiB / 256 KiB · 2 s / 10 s · 2 / 8 |
| RAG ingestion-status page | 50 / 200 |
| Memory retention batch | 500 / 5,000 |
| Memory export | 100 / 200 entries · 4 MiB / 32 MiB · 10 s / 60 s |
| Memory rebuild | 32 / 128 entries · 10 s / 60 s |

This task adds no package or runtime dependency: package/install delta is zero and the frozen graph remains 43 publishable manifests. Credentialed protocol checks are documented in the [0.0.15 protected live-canary matrix](release.md); they never run in this benchmark, `npm test`, or `sdk:ready`.

2026-07-26 baseline: Node v24.18.0, Linux x64, 100 iterations/scenario, network=false, credentials=false.

| Scenario | ops/s | p95 ms | heap bytes | backpressure | resource limits |
| --- | ---: | ---: | ---: | ---: | ---: |
| OpenAI hosted continuation | 4,885 | 0.2924 | 15,475,920 | 0 | 0 |
| OpenAI Realtime envelope | 858 | 1.3130 | 12,092,232 | 0 | 0 |
| AI SDK v4 mapping | 27,580 | 0.0573 | 14,848,288 | 0 | 0 |
| Provider package metadata | 79,823 | 0.0288 | 16,077,080 | 0 | 0 |
| RAG lifecycle/reranking | 5,324 | 0.3586 | 13,894,576 | 0 | 0 |
| Memory lifecycle | 12,892 | 0.1608 | 13,923,936 | 0 | 0 |

These values are dated local comparison evidence, not portable thresholds.

## Release 0.0.12 frontend interoperability caps and evidence

`@arnilo/prism-hosts/ag-ui` uses finite handler/projection limits, all defaults / hard: request 64 KiB / 1 MiB; input 128 / 1024 messages and 64 KiB / 1 MiB text; event 64 KiB / 1 MiB; error 8 KiB / 64 KiB; replay cursor 4 / 16 KiB; replay page 100 / 500; subscriber queue 128 / 4096; stream 10,000 / 100,000 events and 10 / 64 MiB; request wall time 120 seconds / 30 minutes. Tool arguments/results/progress, frontend tools, and mutable frontend state default to zero exposure; hosts may only add bounded safe projection.

Reconnect is one ownership-scoped redacted durable page plus an optional bounded live subscriber. It is at-least-once at a page boundary, never a polling loop or terminal-run rerun. ACP uses the same event/byte/queue caps. Coding compaction reuses LLM summary/reserve/error/file-operation bounds (16,384 / 131,072 summary and reserve tokens; 1 / 8 KiB summary errors) and makes no additional provider call.

Run `node scripts/benchmark-0.0.12.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.12.test.mjs`. Default mode is network-free and reports mapper/handler/replay throughput and p50/p95, peak emitted queue rows, event bytes, heap, and coding-preparation overhead. Bounds and hostile-input fixtures—not these host-local timings—are release gates. (Node-era command)

2026-07-22 baseline: Node v24.18.0, Linux x64, 100 iterations/scenario, network=false, credentials=false.

| Scenario | mode | ops/s | p95 ms | heap bytes | peak queue events | event bytes | cost USD | backpressure | resource limits |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AG-UI mapper | in-process | 23,561 | 0.0398 | 12,029,512 | 2 | 166 | 0 | 0 | 0 |
| AG-UI handler | web-in-process | 1,401 | 2.2651 | 19,545,416 | 5 | 508 | 0 | 0 | 0 |
| AG-UI replay | memory-page | 6,094 | 0.3047 | 19,098,240 | 2 | 243 | 0 | 0 | 0 |
| Coding compaction preparation | in-process | 75,515 | 0.0291 | 20,585,408 | 1 | 208 | 0 | 0 | 0 |

No network, credentials, provider summary call, durable database, or live subscriber is involved. These values are dated local comparison evidence, not portable thresholds.

## Release 0.0.11 session search / context budget / steer caps

Finite caps (defaults / hard) — full matrix in [Phase 6 evidence](_evidence/review-coverage-2026-07-22-phase-6.md):

| Resource | Default / hard |
| --- | --- |
| Session search page | 20 / 100 |
| Search query string | 4 KiB / 16 KiB |
| Search snippet | 512 B / 4 KiB |
| Memory linear sessions / entries / bytes | 1000/5000 · 10000/50000 · 8 MiB/64 MiB |
| FTS candidates | 1000 / 5000 |
| Context budget tokens / bytes | caller-set / hard 2_000_000 tokens · 32 MiB |
| Context omission rows | 256 / 1024 |
| Pending steers | 8 messages / 64 KiB |

Run `node scripts/benchmark-0.0.11.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.11.test.mjs`. Default mode is network-free: memory-linear `searchSessions` (label + query) plus assembler `contextBudget` eviction/fit. Emits environment, scenario mode, throughput, p50/p95 latency, heap, disk bytes, process counts, zero external cost, backpressure, and resource-limit signals. Search never default-scans an unbounded store; budget fails closed on mandatory prefix overflow; steer overflow fails closed. These are evidence fields, not CI timing gates. (Node-era command)

## Release 0.0.10 reproducible workspace-mode evidence

Run `node scripts/benchmark-0.0.10.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.10.test.mjs`. Default mode is network-free: host-composition write/read/list plus sandbox-fake composition write/read/list/search (in-memory `DisposableSandbox`). Emits environment, scenario mode, throughput, p50/p95 latency, heap, disk bytes, process counts, zero external cost, backpressure, and resource-limit signals. Optional `PRISM_BENCH_DOCKER=1` (with `PRISM_TEST_DOCKER_*`) appends real local Docker composition rows. Unified workspace mode reuses existing sandbox/repo hard caps and adds no unbounded host↔container sync. These are evidence fields, not CI timing gates. (Node-era command)

## Release 0.0.9 reproducible coding/browser evidence

Run `node scripts/benchmark-0.0.9.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.9.test.mjs`. Default mode is network-free fake/in-process only and emits environment, scenario mode, throughput, p50/p95 latency, heap, disk bytes, process counts, zero external cost, backpressure, and resource-limit signals for repository list/search, Git status, and browser open/snapshot/action/close. Optional `PRISM_BENCH_DOCKER=1` (with `PRISM_TEST_DOCKER_*`) and `PRISM_BENCH_PLAYWRIGHT=1` append real local Docker / protected Playwright rows. These are evidence fields, not CI timing gates. (Node-era command)

2026-07-21 baseline: Node v24.18.0, Linux x64, 100 iterations/scenario, network=false, credentials=false, docker=false, playwright=false.

| Scenario | mode | ops/s | p95 ms | heap bytes | disk bytes | processes | cost USD | backpressure | resource limits |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| repo-list | fake-in-process | 1,343 | 1.11 | 14,747,560 | 0 | 1 | 0 | 0 | 0 |
| repo-search | fake-in-process | 380 | 3.72 | 16,093,176 | 0 | 1 | 0 | 0 | 0 |
| git-status | fake-in-process | 479 | 2.62 | 13,821,688 | 0 | 1 | 0 | 0 | 0 |
| browser-open-snapshot-action-close | fake-in-process | 17,141 | 0.11 | 18,590,488 | 0 | 1 | 0 | 0 | 0 |

Rows exercise shipped repository/Git helpers and fake Playwright APIs only. Real Docker sandbox and Playwright browser timings remain explicit protected-gate evidence (`PRISM_TEST_DOCKER_SANDBOX=1`, `PRISM_LIVE_PLAYWRIGHT=1` / `PRISM_BENCH_DOCKER=1` / `PRISM_BENCH_PLAYWRIGHT=1`) because this release-candidate host did not enable those gates for the dated baseline. No live claim is inferred from skipped gates.

## Release 0.0.8 reproducible synthetic evidence

Run `node scripts/benchmark-0.0.8.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000. Script uses no network/credentials and emits environment, throughput, p50/p95 latency, heap, synthetic disk bytes, zero external cost, and backpressure signals. These are evidence fields, not CI timing gates. (Node-era command)

2026-07-20 baseline: Node v24.18.0, Linux x64, 1,000 operations/scenario.

| Scenario | ops/s | p95 ms | heap bytes | disk bytes | cost USD | backpressure |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| provider envelope | 675,430 | 0.0026 | 10,974,296 | 0 | 0 | 0 |
| actual `createBatchedRunLedger` enqueue/flush | 514,493 | 0.0023 | 12,601,840 | 0 | 0 | 7 |
| one-entry snapshot-cache hit | 4,582,216 | 0.0001 | 10,072,656 | 0 | 0 | 0 |
| actual in-memory OTel agent span start/end | 295,372 | 0.0049 | 10,357,048 | 0 | 0 | 0 |
| PostgreSQL-ledger-shaped file workload | 494,403 | 0.0009 | 11,584,760 | 54,890 | 0 | 7 |
| MCP envelope | 1,243,254 | 0.0008 | 12,915,288 | 0 | 0 | 0 |
| A2A envelope | 961,492 | 0.0007 | 10,425,024 | 0 | 0 | 0 |
| web-tools envelope | 1,388,694 | 0.0007 | 11,734,208 | 0 | 0 | 0 |

Ledger and OTel rows exercise shipped implementations; cache row isolates the runtime's one-entry lookup shape. Provider/PostgreSQL/MCP/A2A/web rows remain local serialization/file envelopes and prove repeatability/schema/backpressure instrumentation only—not external latency, throughput, or billing. Real PostgreSQL correctness runs in protected CI; provider/MCP/A2A/web timings and costs remain explicit protected live-canary/release-host evidence because this release-candidate host has no credentials/endpoints. No live claim is inferred from skipped gates.

Security automation is isolated from `npm test`: CodeQL/supply-chain jobs have 10-minute backstops, dependency review and live workflow have 5-minute job backstops, live probe step has 3 minutes, SBOM is capped at 16 MiB/10,000 packages, packed release/security tarballs at 128 MiB aggregate, secret scan at 100,000 files/16 MiB each, and retained security/canary reports expire after 7 days. Live canaries issue four probes plus at most one MCP cleanup, cap responses at 64 KiB and requests at 15 seconds (30 seconds hard), and never enter `sdk:ready`.

Web tools default/hard ceilings are query 4/16 KiB, results 10/20, URLs 5/20, request 256 KiB/1 MiB, response/aggregate 2/16 MiB, Markdown 1/8 MiB, extraction 256 KiB/1 MiB, schema 64/256 KiB, concurrency 4/16, retries 2/4, polling 20/100, and wall time 60 seconds/30 minutes. Bounds charge before request, retention, retry, or polling; overflow fails rather than truncating citation/extraction evidence.

Docker sandbox defaults/hard caps from `@arnilo/prism-tools/coding`: startup 30 s/120 s; wall 20 min/30 min; idle 5 min/15 min; CPUs 2/8; memory 2 GiB/16 GiB (swap equal to memory); PIDs 256/1,024; FDs 1,024/8,192; workspace/tmp/download tmpfs 1 GiB/8 GiB, 256 MiB/2 GiB, 64 MiB/512 MiB; commands 100/256 with concurrent execs 1/8; env 64/256 names and 64 KiB/256 KiB values; export 50,000/250,000 entries and 256 MiB/2 GiB bytes with 16/64 retained artifacts; stop grace 5 s/30 s and cleanup 30 s/120 s. Caps validate before `docker create`/exec/export; overflow aborts and cleans the recorded container. Output still streams into the coding-agent `OutputAccumulator` ceilings (64 MiB/1 GiB).

Repository list/search defaults/hard caps from `@arnilo/prism-tools/coding`: depth 32/128; entries/files 10,000/100,000; page/results 1,000/10,000; search scan 64 MiB/1 GiB aggregate and 8 MiB/64 MiB per file; matches 1,000/10,000; pattern 512 B/4 KiB; line 50 KiB/1 MiB; context 5/20; wall 30 s/300 s; concurrency config 8/32. Walks stream via `opendir`/`lstat`, never follow symlink escapes, and stop immediately on aggregate limits or abort.

Structured Git/check/handoff defaults/hard caps: paths 1,000/10,000; refs 1 KiB/4 KiB; commit message 64 KiB/256 KiB; inline Git output 4 MiB/64 MiB; diff lines 10,000/100,000; changed files 1,000/10,000; patch input 16 MiB/64 MiB; worktrees 4/16; named checks 8/32 names, concurrency 1/4, timeout 10 min/60 min, diagnostic lines 2,000/100,000, output 4 MiB/64 MiB; PR handoff JSON 256 KiB/1 MiB with 100/1,000 commits. Git tools use typed argument arrays (never shell), disable hooks/credential prompts/external diff by default, and emit host-owned PR handoff data only — no push/network/PR client.

Durable coding plan/checkpoint defaults/hard caps: plan Markdown 256 KiB/1 MiB; todos 1,000/10,000 with 512 B/4 KiB text; checkpoint metadata 64 KiB/512 KiB; artifact references 16/64 at 256 MiB/2 GiB each; check summaries 1 KiB/8 KiB. Checkpoints store URI/hash/summaries/fingerprints only; resume revalidates workspace root, base branch, plan hash, and tool/policy/image fingerprints before import.

Browser automation defaults/hard caps from the `browser` subpath: pages 4/16; actions 100/256; queued actions 16/64; snapshot refs 2,000/10,000; depth 30/100; snapshot bytes 256 KiB/2 MiB; navigation 30 s/120 s; action 10 s/60 s; wait 30 s/120 s; run wall 20 min/30 min; popups 4/16; dialogs 16/64; listeners 64/256; action input 64 KiB/256 KiB; close grace 5 s/30 s; network requests 1,000/10,000 with 10/32 redirects per request and 8/32 WebSockets; screenshots 16/64 with 16/64 megapixels and 10 MiB/32 MiB encoded; uploads 8/32 files, 16 MiB/64 MiB each, 64 MiB/256 MiB aggregate; downloads 8/32 files, 32 MiB/256 MiB each, 64 MiB/512 MiB aggregate. Caps charge before context/page/action/queue/snapshot/network/artifact retention. Host supplies Playwright and egress proxy attestation; package import launches nothing.

0.0.14 co-work defaults/hard caps (frozen in [Phase 9 evidence](_evidence/review-coverage-2026-07-25-phase-9.md)): conversation thread list pages 50/200, active branches per thread 16/64, replay/export page 100/500 events; artifact revisions per artifact 32/128, artifacts per thread 64/256, metadata record 8/64 KiB, preview 16/64 KiB, citations 32/128 (2/8 KiB each), delivery-link TTL 5 min/24 h, delivery token 4/16 KiB, compare exactly 2 revisions; memory retention batch 500/5000; proactive capability TTL 24 h/31 d, capability token record 16 KiB; browser checkpoint URL 8 KiB/16 KiB, domain-state hash 256 B/1 KiB, host-data ref 2 KiB/8 KiB, 16/64 checkpoints per run; device stream chunk 1 MiB/8 MiB, concurrent device sessions per identity 1/4 (device wall/turns/tool calls consume shared `RunLimits`). All caps charge before persist/emit and fail closed on overflow. Benchmark placeholder: `node scripts/benchmark-0.0.14.mjs` (release Task 12) reports conversation replay, memory injection/consent, artifact revision/delivery, AG-UI co-work mapping, and connector refresh overhead against these budgets. (Node-era command)

Current surfaces:

- `SubscribeOptions` for bounded live `AgentEvent` subscriber queues.
- Bounded provider transport primitives (`readSseEvents`, `readBoundedResponseText`) used by every first-party provider package — see [Provider primitives](provider-kit.md).
- `SessionStore.readBranchPath(query)` for branch reads that avoid full-session scans.
- `ProductionPersistenceStore` cursor queries for entries, events, runs, tool calls, and usage.
- JSONL and memory stores documented as development/local adapters, not production multi-writer stores.

## When to use it

Use these limits when embedding Prism in a UI, API server, job worker, or multi-tenant app that may have slow event consumers or long-lived sessions.

Do not treat Prism's live event subscribers as a durable queue. Use `RunLedger` / database persistence for replay, audit, billing, and timelines.

## Inputs / request

```ts
import { createAgent, type SubscribeOptions } from "@arnilo/prism";

const options: SubscribeOptions = {
  maxQueuedEvents: 256,
  overflow: "close",
};

const events = session.subscribe(options);
```

`SubscribeOptions` fields:

| Field | Default | Purpose |
| --- | --- | --- |
| `maxQueuedEvents` | `4096` | Maximum events queued for one subscriber while it is not awaiting `next()`. Values below `1` are clamped to `1`; there is no hard cap. |
| `overflow` | `"coalesce"` | Overflow policy: `"coalesce"`, `"close"`, `"drop_oldest"`, or `"drop_newest"`. |

## Outputs / response / events

Under `coalesce` (default), a lagging subscriber's adjacent text and thinking `message.delta` events are merged in its queue (at most 16 KiB of text per merged delta), and only the newest queued `tool.progress` per call is kept. The queue operations are O(1) (a head index, not `Array.prototype.shift`), so a consumer that sleeps 50 ms per event through a 5,000-delta turn does not overflow. When the bound is reached by events that cannot be merged, `coalesce` and `close` reject the iterator with `SubscriberOverflowError` (`droppedEvents`, `maxQueuedEvents`); no synthetic event is queued. An overflow in `session.stream()` / `resume()` does not abort the run, which settles on its own. See [Subscribers and backpressure](events.md#subscribers-and-backpressure).

`drop_oldest` keeps the newest queued events. `drop_newest` ignores incoming events while the queue is full. These policies are live-view policies only; they do not affect `RunLedger` writes or stored session entries. Graceful `createEventMultiplexer().close()` (and abort) stop new publishes/sources and drain already-queued events within `maxQueuedEvents` before the subscriber completes; the multiplexer has its own overflow policy.

## Request/response example

```json
{
  "subscribe": { "maxQueuedEvents": 256, "overflow": "close" },
  "store": "database-backed SessionStore with readBranchPath",
  "eventLedger": "cursor-paginated by runId and sequence"
}
```

## Implementation example

```ts
import { createAgent } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";

const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [mockProvider([[providerTextDelta("Hello"), providerDone()]])],
});

const session = await agent.session();
const reader = (async () => {
  for await (const event of session.subscribe({ maxQueuedEvents: 256 })) render(event);
})();

await session.run("Hi");
await reader;

function render(_event: unknown) {}
```

For production branch reads, implement `SessionStore.readBranchPath` instead of loading every entry:

```ts
const store = {
  async append(entry, options) { /* transaction + parent/idempotency checks */ },
  async list(sessionId) { /* development fallback only */ return []; },
  async readBranchPath(query) {
    // Use one ancestor query / recursive CTE and return a cursor page.
    return { items: [], nextCursor: undefined };
  },
};
```

## Extension and configuration notes

- `SubscribeOptions` is per subscriber. One slow UI can be closed or dropped without affecting other subscribers, the active run, ledger writes, or session storage.
- `RunLedger` remains the durable event/timeline surface. Hosts may batch inside their ledger adapter, but Prism awaits ledger writes at safe boundaries; preserve per-run event order before acknowledging a batch.
- Database-backed stores should implement `readBranchPath` and cursor-paginated `ProductionPersistenceStore` queries. Memory and JSONL stores intentionally use full-session/file reads.
- Cursor pagination should use indexed keys, not offsets: `(run_id, sequence)` for events, `(session_id, started_at, id)` for runs, `(run_id, recorded_at, id)` for usage, and `(session_id, timestamp, id)` for entries.
- Hosts own queue sizes, page-size caps, database indexes, connection pools, transaction timeouts, retention jobs, partitioning, and multi-process coordination.

## Security and performance notes

- Overflow events contain only counts and policy, never message text, tool arguments, prompts, provider payloads, or credentials.
- Runtime event payloads can be large (`Message`, content deltas, tool results, summaries, artifact metadata). Size queues by events and keep payload size in mind.
- `toolConcurrency` on the single-shot loop bounds in-flight tool dispatches per provider turn to `min(toolConcurrency, calls.length)`. Independent slow tools can overlap; transcript appends remain ordered. Default `1` preserves sequential behavior.
- `read` image bounds: default `maxImageBytes` is 10 MB (`DEFAULT_MAX_IMAGE_BYTES`). Oversize images are rejected by `stat` before read when possible; hosts may supply `transformImage` for resize/re-encode without adding image-processing deps to the base package.
- Live subscriber queues are bounded by default. Durable replay belongs to host storage.
- `SessionStore.list(sessionId)` is a full-session read. It is fine for memory/JSONL development stores, but production adapters should use `readBranchPath` for provider context and branch views.
- The JSONL store rereads/parses the file for validation/list/get and serializes appends only within one process. It has no cross-process lock, pagination, migrations, tenant isolation, or retention.
- Recommended database indexes: session id, run id, parent id, branch leaf id, timestamps, tenant/account/user, event type, entry kind, `(run_id, sequence)` for event timelines, and `(run_id, recorded_at, id)` for usage. Allocate event `sequence` per run for stable timeline pagination.
- Provider SSE parsing defaults: 256 KiB per completed event and 512 KiB incomplete buffer (4 MiB and 8 MiB on the Messages and Responses wires), 64 KiB error response bodies. Override per call via `BoundedStreamLimits` from `@arnilo/prism/provider-kit`.

### Provider-phase benchmark snapshot (2026-07-14)

Node v24.18.0, Linux x86_64, AMD Ryzen 9 PRO 7940HS; local synthetic streams, no network or exporter I/O:

| Case | Result |
| --- | --- |
| `readSseEvents`, 16 MiB total as 4 KiB events | 380 MiB/s, +1.7 MiB end-of-run heap delta |
| 100 provider deltas with 1 ms transport delay, no telemetry | 107.97 ms median |
| Same run, disabled adapter attached | 107.25 ms median (-0.67%, noise) |
| Same run, enabled no-op exporter | 107.22 ms median (-0.70%, noise) |

Nine measured runs per telemetry mode after warm-up; table reports median. A zero-I/O burst of 5,000 deltas measured 1.06 ms without telemetry and 2.09 ms with the adapter: about 1 ms absolute adapter cost, but a large percentage against an unrealistically tiny baseline. No span is created for message deltas. Add subscriber-side event filtering only if measured high-frequency in-memory streams make that ceiling material.

Configured overflow behavior is enforced by `src/__tests__/provider-transport.test.ts` for event, incomplete-buffer, response-body, argument, and abort limits.

### 0.0.4 release audit snapshot (2026-07-14)

Node v24.18.0 on the same Linux x86_64 / Ryzen 9 PRO 7940HS host. Results are medians of 7-9 warm runs unless the row describes file/database appends. Synthetic operations use local memory/files only. These numbers are release ceilings and comparison points, not cross-machine guarantees.

| Surface | Workload | Result | 0.0.4 release threshold |
| --- | --- | --- | --- |
| Run ledger | One mock run, 500 text deltas, 510 total records | 1.19 ms with in-memory ledger vs 0.17 ms without; +1.02 ms absolute; event append max concurrency 1 | < 10 ms with zero-I/O adapter; event appends remain serialized |
| JSONL store | 500 sequential label appends, including fail-closed reread/validation | 141.10 ms; 3,544 appends/s | < 500 ms; development/single-process only |
| JSON Schema compile cache | 5,000 validations through one warm adapter | 4.97 ms; 0.99 µs/validation | < 25 µs/validation |
| JSON Schema cold compile | 100 new adapters + first validation | 249.89 ms; 2.50 ms/compile | Warm cache must remain at least 20x faster than cold compile |
| Parallel tools | Six independent 20 ms calls | concurrency 1: 121.12 ms; concurrency 2: 60.92 ms; 1.99x speedup | concurrency 2 < 75% of sequential; configured worker cap remains enforced |
| SQLite session store | 1,000 sequential transactional label appends | 31.84 ms; 31,405 appends/s | < 250 ms on local SSD/tmp storage |
| Secret redaction | 10,000 shallow objects containing one known secret | 4.79 ms; 2.09 million objects/s | < 25 ms |
| Credential KDF | Default scrypt + AES-256-GCM encryption | 48.09 ms median | 20-250 ms; security floor stays `N >= 16,384` |
| Workflow runner | Existing bounded 1,000-node DAG fixture | 27.68 ms in aggregate release gate | < 1 s; no rescan failure |

Provider SSE remained at the frozen 380 MiB/s / +1.7 MiB heap snapshot. Media and MCP retain 10 MB defaults and finite timeout/total-byte guards; their malicious-input and oversize fixtures pass. PostgreSQL latency remains environment-dependent and is gated by transactional conformance in CI rather than a hardware-specific wall-clock assertion.

The ledger percentage overhead is intentionally not a threshold: its no-ledger baseline is below 1 ms, making the percentage unstable while absolute added latency remains about 1 ms. JSONL's append path is intentionally O(n²) across repeated appends because it rereads for corruption/conflict checks; move production or high-volume workloads to SQLite/PostgreSQL rather than weakening validation.

### 0.0.5 Phase 0 baseline (2026-07-15)

Scope froze at commit `f5128a816ae204c52f3e2f089de71c99bd5de6d4`. Measurement host: Node v24.18.0, npm 11.16.0, Linux 7.1.3 x86_64, AMD Ryzen 9 PRO 7940HS (16 logical CPUs). Supported package runtime is Node >=22 (>=20 at the time of this baseline; raised in 0.6.0) and the host measured above is Node 24. These are dated local comparison points, not portable CI wall-clock assertions.

| Surface | Workload | Result |
| --- | --- | --- |
| Network-free tests | `npm test` | 25.750 s; 1,475 tests, 1,450 pass, 25 explicit live skips, 0 fail |
| Release readiness | `npm run sdk:ready` | 54.341 s; typecheck, tests, examples, builds, and 24 dry-run packs pass |
| Provider/agent stream | One mock run with 5,000 one-character text deltas and a concurrently drained 8,192-event subscriber | 3.78 ms median |
| Tool dispatch | Six independent 20 ms tools, concurrency 1 | 121.05 ms median |
| Tool dispatch | Same calls, concurrency 2 | 60.65 ms median (2.00x speedup) |
| Workflow runner | Existing bounded 1,000-node chain, configured concurrency 8 | 9.66 ms median |
| Package artifacts | All 24 dry-run tarballs | 542,993 packed bytes; 2,084,900 unpacked bytes aggregate |
| Root artifact | `@arnilo/prism@0.0.4` dry-run tarball | 346.0 kB packed; 1.3 MB unpacked; 196 files |
| Installed workspace | Current root `node_modules` | 72 MiB |

Synthetic stream/tool/workflow values are medians of seven measured runs after one warm-up and contain no network, database, or exporter I/O. The temporary benchmark reused public `AgentSession`, `dispatchToolCallsInOrder`, and `@arnilo/prism-extensions/workflows` APIs; it was not added to CI because this phase records a baseline rather than creating hardware-sensitive tests.

Repository size at the same commit, counted from `src/` and `packages/` while excluding `dist/`:

| Area | Files | Lines |
| --- | ---: | ---: |
| Production TypeScript | 189 | 26,828 |
| Test TypeScript | 144 | 23,535 |
| Documentation Markdown | 70 | 12,662 |
| Numbered plans | 58 | 24,270 |
| TypeScript examples | 39 | 3,134 |

Prism has no project generator before Phase 5, so a generated-Prism-project install/build size is **not applicable** at this baseline. The closest current install figure is the 72 MiB development workspace; it is not a scaffold target. The comparison Mastra default scaffold measured during the review used 439 MB `node_modules`, 300 MB build output, and 427 installed packages. Phase 5 must establish a real generated Prism project baseline and keep unselected storage, telemetry, eval, memory, server, and workflow dependencies absent.

See [Review coverage — 2026-07-15](_evidence/review-coverage-2026-07-15.md) for scope, primitive, package, and threat-boundary ownership.

### 0.0.5 Phase 2 verification (2026-07-15)

Same Phase 0 host and seven-run warm benchmark. Runtime correctness changes stayed inside frozen ceilings:

| Surface | Result |
| --- | --- |
| Network-free tests | 27.992 s; 1,485 tests, 1,460 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | 55.598 s; typecheck, examples, tests, builds, and all 24 dry-run packs pass |
| Provider/agent stream, 5,000 deltas | 3.54 ms median (Phase 0: 3.78 ms) |
| Six 20 ms tools, concurrency 1 / 2 | 121.22 ms / 60.63 ms (2.00x speedup retained) |
| Workflow 1,000-node chain | 10.31 ms median (well below 1 s ceiling) |
| Root dry-run tarball | 361.2 kB packed, 1.3 MB unpacked, 197 files |

Usage aggregation performs one constant-size accumulator update per terminal provider turn. Telemetry retains only active span metadata and removes every terminal/detached entry. Complete media resolution is sequential, rejects item count and inline estimates before I/O, and retains at most the request budget plus one per-item-bounded candidate before failing an aggregate overflow. Sandbox output still streams into the existing bounded `OutputAccumulator`; no adapter-side response buffer was added.

### 0.0.5 Phase 4 verification (2026-07-15)

Optional `@arnilo/prism-hosts/evals` adds package-local scoring without changing core run latency. Validation stayed within the frozen release gate:

| Surface | Result |
| --- | --- |
| Network-free tests | 1,503 tests, 1,478 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 25 dry-run packs pass |
| Evals dry-run tarball | 35.4 kB unpacked package payload |
| Profile bundles | unchanged; evals remains opt-in until size/use review |

Experiment concurrency is capped at 32 workers and defaults to 1. Scorers operate on `AgentRunResult` references plus dataset item metadata rather than duplicating event ledgers.

### 0.0.5 Phase 5 verification (2026-07-15)

`prism init` lands as a stdlib-only CLI subcommand with checked-in templates under `templates/init/`.

| Surface | Result |
| --- | --- |
| Default generated sources | 8 files / ~3.3 KB |
| Default clean consumer install (`@arnilo/prism` + TypeScript tooling) | ~27.5 MB `node_modules` |
| Mastra comparator | 439 MB install / 300 MB build / 427 packages |
| Default dependencies | `@arnilo/prism` only; no storage, telemetry, eval, memory, server, or workflow packages unless `--with-*` / provider flags select them |
| Offline proof | packed core tarball → `npm install` → `npm run typecheck` → `npm test` (mock provider) |

### 0.0.5 Phase 6 verification (2026-07-15)

The historical AI SDK provider adapter adapted AI SDK `LanguageModelV4` streams to Prism without adding an AI SDK dependency to core.

| Surface | Result |
| --- | --- |
| Supported specification | `@ai-sdk/provider@^4` (`LanguageModelV4`) |
| Adapter behavior | incremental stream translation; unsupported content fails before `doStream`; abort owned by Prism `request.signal` |
| Network-free tests | 1,522 tests, 1,497 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 26 dry-run packs pass |
| AI SDK adapter dry-run tarball | 6.5 kB packed / 22.5 kB unpacked / 16 files |
| Profile bundles | unchanged; AI SDK adapter remains opt-in until size/use review |
| Publishable graph | 26 packages |

### 0.0.5 Phase 7 verification (2026-07-15)

Optional long-term memory in `@arnilo/prism-memory-system` (`ltm`) adds semantic recall without changing core session stores (its working memory was removed in 0.13.0, plan 216 Task 7).

| Surface | Result |
| --- | --- |
| Contracts | package-owned `Embedder`, `VectorStore`, `createMemory` (`WorkingMemoryStore` was removed in 0.13.0) |
| Adapters | in-memory reference + PostgreSQL/pgvector production path |
| Injection | existing `ContextProvider` seam (the working-memory processor was removed in 0.13.0) |
| Profile bundles | unchanged; memory remains opt-in until size/use review |
| Publishable graph | 27 packages |
| Network-free tests | 1,538 tests, 1,513 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | pass |
| Memory dry-run tarball | 17.9 kB packed / 76.6 kB unpacked / 32 files |

### 0.0.5 Phase 8 verification (2026-07-15)

Durable human suspension extends existing workflow checkpoint JSON/CAS; no worker polling loop, package, dependency, or database migration was added.

| Surface | Result |
| --- | --- |
| Focused workflow suite | 43 tests pass, 0 fail |
| Network-free tests | 1,547 tests, 1,522 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 27 dry-run packs pass |
| Workflow dry-run tarball | 25.7 kB packed / 121.6 kB unpacked / 34 files |
| Coordinator behavior | `suspended` absent from queued/running poll; zero worker/lease retained |
| Storage | existing bounded checkpoint JSON/category; no SQLite/PostgreSQL migration |

### 0.0.5 Phase 9 verification (2026-07-16)

Optional `@arnilo/prism-knowledge/rag` reuses Phase 7 vector contracts and adds no core path, parser dependency, network loader, or profile activation.

| Surface | Result |
| --- | --- |
| Focused RAG suite | 9 tests pass, 0 fail |
| Network-free tests | 1,561 tests, 1,536 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 28 dry-run packs pass |
| RAG dry-run tarball | 9.0 kB packed / 34.6 kB unpacked / 22 files |
| Index bounds | chunk/document/count/metadata caps; embed batches default 32, hard 128 |
| Retrieval bounds | top-K default 5/hard 32; candidates default 20/hard 128; result 64/512 KiB; context 2,000/8,000 estimated tokens |
| Profile bundles | unchanged; RAG and memory remain explicit opt-ins |

### 0.0.5 Phase 10 verification (2026-07-16)

Optional `@arnilo/prism-hosts/remote` and `@arnilo/prism-hosts/mcp-server` compose existing agent/workflow/tool/SDK primitives; no core path, framework/listener, auth provider, database, or profile activation was added.

| Surface | Result |
| --- | --- |
| Focused server suites | 6 Web handler tests + 4 MCP server tests pass; existing 12 MCP client tests remain green |
| Network-free tests | 1,576 tests, 1,551 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 29 dry-run packs pass |
| Server dry-run tarball | 8.4 kB packed / 34.4 kB unpacked / 12 files |
| MCP dry-run tarball | 11.6 kB packed / 45.0 kB unpacked / 20 files |
| Web handler bounds | request 64 KiB, result 1 MiB, event 64 KiB, stream 10 MiB/10k events, queue 128, concurrency 16, timeout 120 s by default; all have hard caps |
| MCP server bounds | call result 1 MiB, calls 16, timeout 60 s; HTTP request 1 MiB, response 2 MiB, requests 32 by default; all have hard caps |
| Profile bundles | unchanged; server remains explicit opt-in |

### 0.0.5 Phase 11 verification (2026-07-16)

Workflow schedules, background runs, composition, state, and replay reuse the existing workflow package plus generic checkpoint/lease stores. No package, runtime dependency, SQL migration, listener, cron parser, or auto-started worker was added.

| Surface | Result |
| --- | --- |
| Focused workflow/server suites | 54 workflow tests + 8 Web handler tests pass, 0 fail |
| Network-free tests | 1,589 tests, 1,564 pass, 25 explicit live skips, 0 fail |
| `npm run sdk:ready` | typecheck, examples, tests, builds, and all 29 dry-run packs pass |
| Workflow dry-run tarball | 34.7 kB packed / 171.5 kB unpacked / 38 files |
| Server dry-run tarball | 9.9 kB packed / 45.2 kB unpacked / 12 files |
| Synthetic schedule bound | 100 in-memory creates: 1.28 ms; scan 100 / claim+enqueue 16 due fires: 6.64 ms |
| Synthetic composition/replay | depth-8 nested run: 2.73 ms; 100-node source: 35.42 ms; replay 50 nodes: 21.17 ms |
| State/replay ceilings | state 64/512 KiB; history 32/128; nested depth 8/32; replay depth 8/32 default/hard |
| Schedule ceilings | page 100/500; claims 16/256; input 256 KiB/1 MiB; 1s idle timer; 30s fire lease defaults |

Synthetic timings are one local Node v24.18.0 run over memory adapters with no network/database I/O; finite limits and behavior tests, not wall-clock numbers, are CI gates.

### 0.0.5 Phase 12 verification (2026-07-16)

Run feedback adds no package or runtime dependency. Memory/SQLite/PostgreSQL implementations share bounded append/query/delete semantics; OTel projection accepts only fixed scalar metadata.

| Surface | Result |
| --- | --- |
| Focused feedback/eval/SQLite/OTel tests | 35 tests pass, 0 fail; PostgreSQL DDL suite passes and live feedback conformance is env-gated |
| Synthetic memory feedback | 1,000 bounded appends: 3.82 ms; 100 filtered 100-row queries over 1,000 records: 11.53 ms |
| Core dry-run tarball | 398.1 kB packed / 1.4 MB unpacked / 219 files |
| Evals dry-run tarball | 9.8 kB packed / 38.4 kB unpacked / 26 files |
| OTel dry-run tarball | 6.3 kB packed / 26.5 kB unpacked / 8 files |
| SQLite/PostgreSQL tarballs | 17.7/18.1 kB packed; 89.8/89.8 kB unpacked |
| Feedback limits | comment 4/16 KiB; tags 16/64; links 16/64; metadata 16/64 KiB; pages 100/500 default/hard |

Metrics came from one local Node v24.18.0 memory-adapter run. SQL correctness/indexing/migration behavior and hard bounds are gates; local timings are not release thresholds.

### 0.0.5 Phase 13 verification (2026-07-16)

Supervisor/A2A stays in one optional zero-runtime-dependency package; core and profile bundles gained no import, listener, worker, protocol SDK, or network activation.

| Surface | Result |
| --- | --- |
| Focused supervisor/A2A suite | 11 tests pass, 0 fail; local delegation, policy/budget/abort/redaction, card signatures, server/client/stream bounds |
| Synthetic local delegation | 100 sequential mock child results: 11.83 ms |
| Synthetic in-process A2A | 100 card discovery + JSON-RPC mock round trips: 34.17 ms |
| Supervisor dry-run tarball | 15.3 kB packed / 69.4 kB unpacked / 22 files |
| Local hard ceilings | depth 16; active 32; message 1 MiB; steps 64; tools 256; tokens 1m; timeout 30m; event queue 4096 |
| A2A hard ceilings | request/card/event 1 MiB; response 8 MiB; stream 64 MiB/100k events; concurrency 256; timeout 30m |

Timings are one local Node v24.18.0 run over mock agents and an in-process fetch adapter. Bounds, protocol validation, signature/auth/origin checks, and offline behavior tests are release gates; timings are not thresholds.

### 0.0.5 Phase 14 release-candidate verification (2026-07-16)

| Surface | Result |
| --- | --- |
| Default network-free test | 32.247 s, below 60 s budget |
| Full SDK readiness | 70.560 s; build/typecheck/examples/tests/30 pack dry-runs |
| Test matrix | 1,618 total; 1,593 pass; 25 explicit live skips; 0 fail |
| Node compatibility | Node 20.20.2 imports 44 built root/package export targets; Node 24.18.0 runs full matrix |
| PostgreSQL/pgvector | 29 live checks pass in fresh `pgvector/pgvector:pg16` container |
| Packed artifact set | 30 tarballs / 699 files; post-bundle snapshot ~690.6 kB packed / 2.64 MB unpacked |
| Core artifact | post-bundle snapshot ~403.7 kB packed / 1.46 MB unpacked / 221 files |
| Generated default project | under 50 KiB source and under 50 MiB installed; packed-core typecheck/test pass |
| Fresh packed journey | 30 packages install/import and Phase 1-13 optional composition pass in ~8.0 s |
| Registry/publish preview | 30/30 versions available; 30/30 dependency-ordered provenance dry-runs pass |

No performance ceiling was raised. Core grew from Phase 0's 346.0 kB packed baseline to ~403.7 kB after documented APIs/templates, while the full package set remains ~690.6 kB packed. Follow-up review includes all six Phase 4-13 capability packages through `prism-all` and AI SDK interoperability through `prism-providers`; focused base/code/SDK profiles remain unchanged and no capability auto-activates. Manifest tarballs remain tiny: providers 1.4 kB and all 1.6 kB packed.

### 0.0.13 Phase 8 server deployment seams (2026-07-23)

Optional health/drain/rate-limit/replay/deployment-lease helpers on `@arnilo/prism-hosts/remote`. No listener, queue adapter, or concurrency hard-cap raise.

| Surface | Result |
| --- | --- |
| Focused server suite | existing handler tests + 4 deployment seam tests pass |
| Health body | default 4 KiB / hard 64 KiB; detail requires authorize |
| Drain admit cutoff | default 30 s / hard 5 min; admits reject immediately on `beginDrain` |
| Replay page / cursor | 100 / 4 KiB default; 500 / 16 KiB hard |
| Concurrent runs | unchanged 16 / 256 |
| Queues | absent; use `createWorkflowCoordinator` polling until measured need |

### 0.0.13 Phase 8 identity, policy, router, and work connectors (2026-07-24)

Enterprise governance and connector caps (defaults / hard). Timings: `node scripts/benchmark-0.0.13.mjs`; `PRISM_BENCH_ITERATIONS` accepts 10–100,000 (default 100). Schema/bounds test: `node --test scripts/benchmark-0.0.13.test.mjs`. Default mode is network-free and reports identity/policy/router/work-connector/deployment throughput and p50/p95 with frozen budget refs in the report JSON. Bounds and hostile-input fixtures—not these host-local timings—are release gates. (Node-era command)

Offline behavior tests (identity propagation, policy export, router deny paths, fake CLI argv) are release gates; live tenant canaries remain operator-gated.

### 0.3.x Phase 39 Obscura browser-engine envelopes (2026-08-29)

`obscura` binary-backed legs, network-free, driven by a deterministic fake CLI: `bun scripts/benchmark-obscura.mjs` (3 runs, medians vs reviewed ceilings; artifact `scripts/benchmark-obscura.json`). Startup leg probes SIG-0 liveness after spawn — a real host waits on its readiness endpoint inside the same bound.

| Leg | Median (3 runs) | Ceiling | Notes |
| --- | --- | --- | --- |
| Managed startup (`spawnObscuraProcess` + `waitReady`) | ~0.02 ms | 250 ms | fake child; machine-dependent sanity bound, catches catastrophic lifecycle regression |
| Bounded CLI `web_search` call | ~20 ms | 100 ms | one `runObscuraCli` round trip through the public tool surface |
| Group close (SIGTERM drain) | ~0.6 ms | 250 ms | idempotent group-wide close; real children exit on signal |

No new release gate: the ceilings are evidence, not gates. Concurrent-resource evidence is behavioral, not timing: the MCP bridge serializes mutations (one live page), and abort tests prove an aborted in-flight call settles and kills the owned child with zero leaked processes (`scripts/obscura-host-conformance.test.mjs` abort leg; process/web suite timeout/abort-kill tests). Packed tarball 34.4 kB / 16 files; the package installs no binary, image, or browser.

## Session turn overhead (plan 210)

Kernel cost per run as one session's history grows, network-free: `bun scripts/benchmark.mjs --scenario session-turn-overhead`. One session runs 1,000 runs of 2 scripted provider turns plus 1 tool call (a 2 KB tool result and a 2 KB reply), once over `createMemorySessionStore` and once over the SQLite session store (temp file). Per store the report gives per-run p50/p95, first-20 and last-20 window p50s, `growthRatio` (last-window p50 / first-window p50; same-process, so it travels across machines) and `storeEntriesReadPerRun` (entries returned by `readBranchPath`, `list` and `get` after a 20-run warm-up, counted by a wrapping store; deterministic).

- Fixture: `scripts/budgets.json#sessionTurnOverhead`. `PRISM_BENCH_RUNS` overrides the run count for both stores, and `PRISM_BENCH_VARIANTS=memory|sqlite` selects one store (for a CPU profile).
- Gate: `scripts/benchmark-session-turn.test.mjs` runs it at the reduced gate count (300 runs per store) and holds `scripts/budgets.json#sessionTurnOverhead.ceilings`: `storeEntriesReadPerRun` ≤ 1, `growthRatio` ≤ 10 for each store, and p95 ≤ 30 ms (×8 on CI).
- Since plan 210 Task 0.4 the SQLite branch read walks ancestors by primary key. A cold read of a 2,000-entry branch takes ~6 ms (was ~1.3 s, O(depth × session size)), and the SQLite variant runs the full 1,000 runs in ~12 s. Postgres was checked: its plan already looks each ancestor up by key.
- Since plan 210 Task 0.3 the session's snapshot cache is extended by its own appends and revalidated with one `store.get` per expired TTL, so a live session reads no branch per turn: `storeEntriesReadPerRun` is 0 (it was ~6,100 at 1,000 runs). On the reference machine the 1,000-run memory variant takes ~13 s (was 87 s), and its last-20 p50 is ~28 ms (was 163 ms). The remaining growth (`growthRatio` ~27) is `jsonBytes` serializing the whole provider request for `maxRequestBytes`, which grows ~4 KB per run on this fixture. Since plan 228 Task 4 that charge is memoized per message (see [Byte accounting](#byte-accounting-plan-228)): at 1,000 runs the memory variant's last-20 p50 went from 68–153 ms to 9–22 ms and its `growthRatio` from 3.8–25 to 2.1–3.4 (three runs each, load average ~30, so wide spreads).
- Before and after numbers and CPU profiles: [`docs/_evidence/210-task0-hot-paths.md`](_evidence/210-task0-hot-paths.md).

`bun scripts/memory-bench/markdown-scale.mjs` reports `derivedBytesRewrittenPerUpsert` alongside its timings: the bytes of `.index-files.json`, `.index-files.journal.jsonl`, `log.md` and `index.md` written per single-note upsert, averaged over 100 writes, with a per-file split in `derivedBytesRewrittenPerUpsertByFile`. Since plan 210 Task 0.2 the file map takes a constant ~729 B journal append per upsert, and the whole `index.md` rewrite is the remaining O(n) cost. Since 2026-12-04 that cost is the file's bytes only: the store keeps `index.md`'s order between writes and renders only the block of entries a write changed, and a full `log.md` spills into `log-<year>.md` without parsing or rendering that file whole. A single-note write at 5,000 / 20,000 / 50,000 notes went from 9 / 42 / 136 ms to 3 / 12 / 30 ms (p50, one section, tmpfs, load average ~5). Gate: `markdown_store_write_amplification_within_budget` (`scripts/memory-bench/run.test.mjs`) against `scripts/budgets.json#markdownStore`, which sets the file-map bytes per upsert at 2,000 notes and the 2,000-vs-200-note write p50 ratio.

## Related APIs

- [Agent events](events.md): `SubscribeOptions` and `event_subscriber_overflow` event details.
- [Agent/session runtime](agent.md): `session.subscribe()` and runtime event flow.
- [Session stores](../packages/extensions/store-jsonl/README.md): `SessionStore.readBranchPath` and dev-vs-production branch reads.
- [Database persistence](../packages/extensions/store-sqlite/README.md): cursor queries, reference schema, indexes, and event sequence guidance.
- [Runs and usage ledger](events.md): durable event, tool-call, and usage persistence.
- [Provider primitives](provider-kit.md): bounded SSE/error-body limits for first-party providers.
