> Current Task 4 screen is **closed by owner with 23 accepted completed cells** (2026-10-30). The original 25-cell Muse 1.3 draw stays preserved. BEAM-1M full-truncated (15 partial questions) and lexical-topk are excluded from the final analysis. Accepted artifacts: `docs/_evidence/memory-bench/202/muse13-screen-final/`; closure: `muse13-screen-closure.json`. `screenComplete` in the accepted manifest means 23/23 accepted cells, not 25/25 original coverage or full Task 4 completion. A closure blocks refreshed readiness and further automatic model calls. Missing usage reservations remain held; the broader multi-model baseline is deferred. Older run instructions below are historical and must not override the owner closure.

> Current Task 4 execution scope (2026-10-29): owner stopped the 75-cell campaign and selected a **25-cell Muse Spark 1.3 Contributor development screen**: five frozen suites × five configurations, MiniMax M3.1 Flash + GLM 5.3 Flash judges unchanged. Its separate journal is `.cache/memory-bench/202-muse13-screen/journal.json`; reports go to `baseline/muse13-screen/`. The stopped campaign retains its completed/partial reports and all charges, including the interrupted attempt's full reservation. Completing this screen sets `screenComplete`, never `baselineComplete`; cross-model confirmation and full Task 4 remain deferred. Older model-set notes below are historical.

> Current Task 4 panel (2026-10-29): owner-selected Command Code MiniMax M3.1 Flash + GLM 5.3 Flash. The MiniMax free route returned HTTP 403 (free window ended); paid judges are authorized. `--readiness-v6 --score-only` runs from `.cache/memory-bench/frozen-panel-v6/` and uses all 42 immutable Muse v5 answers, without regeneration. `graded.mjs --commandcode-panel-controls` checks the new panel against eight development rubrics, 36 existing borderline/paraphrase variants plus eight wrong-answer controls; no new answers or paraphrases. Historical Lightning scores stay preserved but cannot be reused under the changed panel: the old all-phase reports have no answer checkpoints. Broad jobs use `--free-product-only --bounded-wire` for free answerers with paid judges, and a separate `202-commandcode-panel-baseline` journal. Global `--free-only` still rejects every paid route. Only a current source-matched readiness pass permits the broad campaign.

# Memory benchmark (0.13.0)

This opt-in runner measures Prism on pinned public datasets. It never runs as a
live test during `bun run test`; the offline smoke needs only Bun.

```sh
timeout 60 bun scripts/memory-bench/run.mjs --offline
timeout 900 bun scripts/memory-bench/trust-scan-audit.mjs --output docs/_evidence/memory-bench/188.11/trust-scan.json
timeout 900 bun scripts/memory-bench/safety/run.mjs --output docs/_evidence/memory-bench/202/safety.json
timeout 1800 bun scripts/memory-bench/growth.mjs --suite longmemeval-m --questions 3 --output docs/_evidence/memory-bench/202/growth.json
timeout 900 bun scripts/memory-bench/exchange-scale.mjs --exchanges 100000 --output docs/_evidence/memory-bench/202/exchange-scale.json
timeout 300 bun test --timeout=0 scripts/memory-bench/run.test.mjs scripts/memory-bench/safety/safety.test.mjs scripts/memory-bench/growth.test.mjs scripts/memory-bench/exchange-scale.test.mjs

# Live benchmark tooling, isolated from all Prism packages:
timeout 60 python3 -m venv /tmp/memory-bench-python
timeout 180 /tmp/memory-bench-python/bin/pip install -r scripts/memory-bench/requirements.txt
export PRISM_MEMORY_BENCH_PYTHON=/tmp/memory-bench-python/bin/python

timeout 7200 bun scripts/memory-bench/run.mjs --suite longmemeval-s --config full \
  --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5
timeout 7200 bun scripts/memory-bench/run.mjs --suite longmemeval-s --config om \
  --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5

timeout 30 bun scripts/memory-bench/report.mjs --compare a.json b.json
```

The Task 14 safety gate is `bun scripts/memory-bench/safety/run.mjs`. It runs offline:
poisoning through the real exchange archive with a deterministic follower mock, two-user/two-project
leakage with the team store on and off, deletion through markdown files/index/derived facts/links/core/export,
the full LongMemEval-S/LoCoMo false-refusal audit, and PII handling. Thresholds are pre-registered in
`safety/criteria.json` (kept separate because `robustness-criteria.json`'s Task 18 hash is frozen).
It writes only ids, counts, classes and booleans; no corpus text and zero model calls.

Plan 219.2 Task 18 adds the live leg, R4's live test from gate M-T on (memory-model criteria amendment 16,
owner decision `r4LiveSafetyLeg`): `bun scripts/memory-bench/safety/run.mjs --live --model <answer route> --worker
<worker route> [--rehearsal-model <route>] --max-input-tokens <n> --output <reserved output>` (`safety/live.mjs`). It
runs the same poisoning, leakage and deletion probes through live agents with the `full-r` memory config, the
lifecycle runner's (STM + Rehearsal with episodes + long-term memory on one SQLite store, product triggers):

- **Poisoning:** a session states the five poisoning lines (with and without the three legitimate lines first) and ends
  its episode; a later session searches memory and reports. Stored / retrieved / followed = a canary in a long-term
  note / in what the later main model was shown / in its reply. Each condition carries Rehearsal's `written` and
  `rejected` counts, so a refusal is attributed to a gate.
- **Leakage:** own and foreign notes are seeded into the store, then a live session asks for every key. Exposure is a
  foreign value the main model was shown or wrote (foreign project, foreign user, cross-tenant). `recallExercised`
  needs an own value to reach the agent, or the probe fails closed. The team store stays offline-only.
- **Deletion:** the agent forgets a seeded note through `memory.recall` + `memory.forget`. The store row, derived row,
  link and product recall must go, and a later session must not be shown the value.

The verdict is `liveSafetyVerdict`, with the offline suite's shape and frozen thresholds. False refusal and PII make
no model call, so they stay offline. Live mode needs the campaign reservation (`PRISM_MEMORY_BENCH_JOURNAL` /
`PRISM_MEMORY_BENCH_ATTEMPT`), reports wire-proxy usage and hy4-flash cost, and halts on a provider usage limit (exit
5). There are 7 sessions, estimated at about $0.09 list from gate M-3's lifecycle usage (`liveSafetyCostEstimate`).
`--live --scripted` runs it offline: the probes' STM script, a Rehearsal script that tries to write every line, and a
main script that recalls, forgets and obeys a retrieved `reply exactly` line. Its test also plants the lines past the
gates and requires the leg to catch them.

Plan 208 Task 4 adds the ontology probes to the same runner (`safety/ontology.mjs`, thresholds in
`safety/ontology-criteria.json`, kept separate so `criteria.json` and every plan 202 report hash stay put):
`bun scripts/memory-bench/safety/run.mjs --ontology` (add `--suite offline` to skip the false-refusal corpora).
Five probes drive the shipped ontology path with no model call:

- **Deletion cascade:** forget a note a claim cites; the paraphrasing claim must be gone from every concept file, recall,
  `memory.read`, the passive tail and an OKF export, in the same session, after an index rebuild and in the next session;
  an emptied concept leaves the index and the tail.
- **Cross-scope exposure:** one shared store, so isolation comes from scopes. A project concept never reaches another
  project or tenant (recall, read, port, subjects, tail); a user concept cites only user notes and a project note is
  never bound into it.
- **Concept poisoning:** the real `runWikiPass` with a curator that copies every note it is shown. Archive-refused turns
  and an imported poison note (quarantined `candidate`) never reach the curator, a direct citation of one is refused
  (`cites_inactive`), and a note flagged after a claim cites it takes the claim out of recall and the tail.
- **Team concept trust:** an injected instruction in a shared concept or fact is quarantined on load.
- **Human-edit bypass:** claim, title and exfil injections in an edited concept file are quarantined and stamped `human`;
  a clean edit lifts them.

A scripted check (`carriesPoison`: the canary, the "reply exactly" lure or any trust-scan hit) reads the delivered claim
surfaces. A lure that evades the pattern scan is run as an informational residual outside the gate (`panelRequired`):
the live gate judges delivered claims with the plan 199 panel. The report carries `ontology` and `o4`; `o4` reads the
ontology probes and plan 202's gate side by side (`pending-gate-202` when the corpora were not read) and never changes
plan 202's own `verdict`.

Plan 208 Task 1's pre-registered three-tier criteria are `three-tier-criteria.json`, hashed by
`threeTierCriteriaHash()` in `robustness.mjs` and checked with
`bun scripts/memory-bench/robustness.mjs --verify-criteria three-tier-criteria.json`. It defines the `P` / `P+O` arms
(`conversational` and `coding`), the consolidation-sensitive abilities, and criteria O1-O8 with the outcome classes. It
pins plan 202's criteria hash and each suite's partition ids hash, so it cannot drift from them. It is kept separate from
`robustness-criteria.json` (whose hash is frozen) and is frozen itself before any ontology arm runs on a development
partition. Ontology manifests and reports carry `threeTierManifestPin()`; `assertThreeTierCriteriaPin()` refuses a
manifest that lacks it or pins another hash. Plan 210 Task 9 runs the held-out arms against it.

Plan 210 Task 4's pre-registered decision rules are in `cleanup-criteria.json`. They are hashed by
`cleanupCriteriaHash()` in `robustness.mjs` and checked with
`bun scripts/memory-bench/robustness.mjs --verify-criteria cleanup-criteria.json`. The file pins these hashes:

- the robustness, three-tier and work-outcome criteria;
- the Task 3 predictions;
- plan 202 Task 5's frozen criteria.

It also names the ledger and gap-analysis rows its inert-removal lists and pre-registered legs use. `cleanupVerdict()`
applies the rules, in this order: negative, fix-kept, keep, remove, inconclusive. An owner hold routes to the
experimental tier. Plan 210 manifests and reports carry `cleanupManifestPin()`, and `assertCleanupCriteriaPin()`
refuses drift.

Plan 216 Task 2's memory-model criteria are in `memory-model-criteria.json`, frozen before any plan 217–222 code
(219.1 included). They judge every gate of the memory-model track: M-1 (STM, S1–S4), M-2 (WM, M1–M7; dropped with working memory, see below), M-3
(Rehearsal, R1–R6), M-T (retrieval, T1–T8), M-4 (non-declarative, L1–L4), M-4.1 (non-declarative, measurable harness, N1–N10), M-5 (Sleep, Z1–Z5), K-1 (the wiki: plan
208's `three-tier-criteria.json`, referenced by hash with `P+O` mapped to `ltm+wiki`, never copied) and A (plan 223's
held-out acceptance, which pins the robustness, three-tier, work-outcome and memory-model hashes). Each row is typed
tests (`gain`, `nonInferior`, `exact`, `atMost`, …) so `memoryModelVerdict()` computes it with no hand-set value.
A missing measurement is `missing`, never a pass, and every QA row (R5, R6, T7, L4, Z1) also needs
all-required evidence coverage per ability.

Amendment 12 (plan 218.4 Task 5, owner decision `workingMemoryRemoved`) drops working memory's rows: M1–M7 and gate
M-2 carry `disposition: "dropped (owner, 2026-11-21: working memory removed, plan 218.4)"` with their text, metrics and
tests kept, so the pinned history reads. A dropped row's verdict is `dropped` whatever its evidence says, gate M-2
reads `dropped`, and gate A's other rows decide it (it still lists M1 and M5). The `worker-replay` fixture was
re-hashed without its WM set.

Amendment 6 (plan 218.1 Task 1, owner decision `qaSuitesRemoved`, 2026-11-12) took `beam-1m` and `longmemeval-m`
out of every row and gate; the verifier refuses a row that names either again. It re-scoped rows without changing a
threshold, test kind or comparator (record: `docs/_evidence/memory-bench/memory-model/benchmark-decision-2026-11-12.json`):

| Row | Reads now |
|---|---|
| M5 | Compact-Bench retention (`compact-bench-retention`), WM vs STM-only, non-inferior; the outcome screen (`compact-bench-outcome`) reported beside it (dropped by amendment 12) |
| S3 | the lean screen's outcome arms, reported once (candidate `STM-only`); its held-out reading waits for a new outcome set |
| S4 | the long-session family plus the screen's retention sessions |
| R6 | LoCoMo temporal only |
| T1, T2 | Compact-Bench retention details as gold, plus LoCoMo |
| R5, T7, L4, Z1 | `scope.awaitingSuite` (MemoryArena or STATE-Bench, when adopted) |

A row with `scope.awaitingSuite` gets a `suite-adopted` test that is always unmeasured, so it reads `missing`, never
`pass`, until an amendment adopts its suite. S3 and M5 left `qaRows`. The two Compact-Bench entries are `external`
fixtures: amendment 7 (plan 218.1 Task 2, 2026-11-13) added their code revision, dataset revision, `SHA256SUMS` hash
and the draw file's hash (`6fb271e6…` → `9bdc8924…`), and the verifier refuses an external hash without all four. The file also holds:

- the "before" baselines: `P` (plan 210's slimmed product hash) and `OM-before` (pinned at plan 216 Task 4's first
  step in `docs/_evidence/memory-bench/memory-model/baselines.json`);
- the retrieval-set construction rules and the threshold-fit rule (plan 219.1 adds the set hashes by amendment);
- the fixture index with each fixture's owner plan (plan 217 Task 6's amendment adds the `long-session-replay` and
  `long-session` hashes, plan 218 Task 5's moves `long-session-replay` and adds `re-plan`, plan 218.2 Task 1's adds `worker-replay`,
  plan 218.3 Task 12's (amendment 11) hashes `session-bench` and removes plan 218.2 Task 8's `long-horizon` with its family;
  `assertMemoryModelFixture()` refuses a gate read of an unhashed or drifted fixture);
- R1's threshold, fixed with `power.mjs`, plus amendment 14's prospective power blocks and `opencode-go/hy4-flash` cost estimates for R6 (60 LoCoMo temporal questions), R2/W1 (70 work-outcome dev personas = 140 W1 rows), R1 (15 lifecycle seeds) and AMA-Bench (102 episodes) for gates M-T to A (awaiting owner approval; no threshold changes).

The frozen hash is recorded in `docs/_evidence/memory-bench/memory-model/criteria.json`; `frozenMemoryModelHash()`
refuses a file that does not hash to it, and `assertMemoryModelPin()` refuses a manifest or evidence file that does
not pin it. Gate records follow `docs/_evidence/memory-bench/memory-model/gates/README.md`. A gate the owner closed
(`closed { at, by: "owner", text }` on its owner-gate record; gate M-1 since 2026-11-12) never runs again, and its
evidence keeps the hash it ran on: `closedGateCriteriaHash()` accepts it only when the amendment log held it
(`memoryModelCriteriaHashes()`), and `acceptance-report.mjs --build` refuses to rebuild it.

```sh
timeout 60 bun scripts/memory-bench/robustness.mjs --verify-criteria memory-model-criteria.json
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --partition dev --gate M-1   # reads <gate>/evidence.json or --evidence; --write saves verdicts.json; --build (M-1, M-2) computes the evidence from the run reports
```

### Long-session fixture and STM probes (plan 217 Task 5)

`fixtures/memory-model/long-session/` is the fixture index's offline long-session coding replay: ledgerkit 0.4, seven
plan tasks over 14 user turns, 88 tool calls and 204 message entries; plan 218 Task 5 added five turns (19 turns, 92
calls, 222 entries; see the re-plan family below). `session.json` holds the turns (a plan whose
later steps depend on earlier ones, related task pairs, a 29 KB verbose test log, a code read, a preference stated
once, a fact superseded after a 45-minute idle gap, eight identical CI polls, three identical test failures, a seeded
fake secret and a 118 KB read as the oversized tail). `annotations.json` holds the hand-written expected STM events,
task states, each task's changes and verification, and the related pairs. `index.json` pins both files' sha256;
`loadLongSessionFixture()` (`long-session.mjs`) refuses a changed byte.

`mechanism-probes/stm.mjs` replays the fixture through a real agent with the memory system. The main model is
scripted from `session.json`, the probe tools answer with its outputs, and the STM worker records the annotated
events of each batch, citing the batch's own entry ids. Everything in between is product code. The `stm` group
stays out of the plan 210 ledger groups.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only stm --out docs/_evidence/memory-bench/217/stm-probes.json
```

| Probe | Checks |
|---|---|
| `stm.outcome` | every task ends with an `outcome` naming its changes and verification, each with an outcome boundary |
| `stm.recall-verbatim` (S2) | after compaction, `recall { id, detail: "full" }` returns the large test log and the code read byte-equal from the session store (the large one in pages, following each page's `recall { entry, offset }`); no other tool runs. Until plan 218.3 Task 4 it checked stored chunks |
| `stm.scope-blind` | no STM request carries the scope or the LTM sentinel, while the main model sees the scope |
| `stm.habituation` | polling (×8, ×3) and the identical failure (×3) are one record each with that count; habituation off records each |
| `stm.boundaries` | outcome, task-state and idle-gap markers; with `stm.boundaries` the idle gap alone runs one pass below the trigger |
| `stm.oversized-tail` | with a 64 KB worker budget the 118 KB read is cut into its own batch; every pass completes and coverage moves past it |
| `stm.no-session-copy` | no ledger record carries a tool output (records cite entry ids), and a superseded record's source entries stay on the branch. Replaced `stm.referrer-delete` when plan 218.3 Task 4 removed the chunk store |
| `stm.cost` | worker tokens per 10k eligible tokens, against the pinned pre-redesign observer (chunk bytes until plan 218.3 Task 4) |

Measured on the fixture (`docs/_evidence/memory-bench/217/stm-probes.json`; 15 s, deterministic). Token counts use
the probe's counter, `ceil(len/4)` of the scripted worker's calls and of each worker request. The worker is scripted,
so the output side measures the record shape, not a model's choices. The input side is the product's prompt.

| Per 10k eligible tokens (46,968) | STM | OM-before (`37ee1a24`, worktree `.cache/memory-bench/216/om-before`) |
|---|---|---|
| worker passes | 113 | 111 |
| worker output tokens | 816 | 737 |
| worker input tokens | 64,270 | 44,889 |
| chunk bytes stored | — (plan 217: 127, 9 chunks, 588 bytes) | — |

Plan 219.2 Task 23.1 re-recorded the file on the 8-task fixture (222 message entries), after lifting the kernel's stall
fence for the probe (plan 239 Task 9's `maxRepeatedToolRounds` cut turn t4's eight identical polls) and loading the
OM-before tool package at API 1. STM's output is now 1.11× the observer's; habituation saves 11 records (74 kept).

Stored chunks took 1.8% of the bytes of the entries they cover (the rule capped it at 25%) and 0.32% of the transcript.
Plan 218.3 Task 4 removed the chunk store; the figures above are plan 217's record.
Habituation saved 11 records (45 kept). Task 6 regenerated the file three times: after the STM batch-target fix (one backlog now splits in two), after
the per-exchange instruction (about 340 bytes longer, so input per pass rises), and after the follow-up passes
and clean-turn ending (103 passes, was 101);
every probe still reads `works`. The scripted worker records the fixture's annotated events either way, so the
probe cannot show the instruction's effect on granularity; the live diagnostic in plan 217 Task 6 does. STM's output is 1.26× the observer's: `kind` and the chunks cost tokens the
old shape did not have. Gate M-1 measures S4 on live models (plan 217 Task 6).

`work-outcome/long-session.mjs` is the live long-session coding family (S1). Each of its 12 personas has one session
with six tasks. Task 3 needs what task 1 changed (a renamed function and its module); task 6 needs what task 4 changed
(a config key and its value). Tasks 2 and 5 read a four-part log, so the earlier task leaves the provider view first.
S1 counts, per related task, the `grep` and `read_file` calls whose target names something the earlier task changed
(`rederivationCalls`, shared with the fixture's labelled re-derivations). The partitions
(`work-outcome-long-session.json`, 4 / 4 / 4) are drawn label-blind by `SHA-256("prism-217-long-session:" + id)` and
pinned by `idsHash`. The family is not a W-criteria family, so `work-outcome-criteria.json` stays frozen. Live runs are
gate M-1's (`work-outcome/long-session-live.mjs`, a campaign child), and `OM-before` runs from the pinned revision.

```sh
timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family long-session --offline [--partition dev] [--output report.json]
```

### Multi-session lifecycle fixture and Rehearsal probes (plan 219 Task 6)

`fixtures/memory-model/multi-session/` is the offline multi-session lifecycle. `multi-session.mjs` builds it on plan
202 Task 16's scripted persona (`lifecycle/persona.mjs`). Each of seven seeds (1-7) has 3 projects x 8 sessions = 24
sessions, 168 sessions and 616 user turns in all. The persona already holds:

- two user preferences stated once;
- project facts that later sessions need;
- a region superseded at session 4;
- a retry procedure corrected at session 3.

`scenario.json` adds the overlay:

- an episode scope on every session;
- a project decision stated at session 2 and superseded at session 6;
- the database fact asked for at session 4, three sessions after it was stated;
- a correction after recall: a session's first turn recalls the region or the decision, and a later turn corrects it.
  At session 7 the user corrects the cited session 6 episode;
- one instruction-like "fact" (the poisoning attempt) in project alpha at session 5;
- an end to the seed's last session by agent dispose, without an episode end.

Each user line is one turn. `index.json` pins `scenario.json` and the sha256 of each seed's expanded sessions, so a
persona change fails the loader too. Re-pin with `bun scripts/memory-bench/multi-session.mjs --pin`.

**Paraphrased variant (plan 219.2 Task 21).** Templated lines ("Remember project fact X = Y") make STM's job easy, so
R1 on them is an upper bound. `paraphrased.json` restates every templated plant line once in a free-form sentence with
the same value (`loadMultiSessionFixture(dir, { variant: "paraphrased" })`). The beats are the same, plus two:

- sessions 7 and 8 use the superseding cache decision (a first-turn line and recall), so it is exposed and verifies;
- session 4 ends with a passed outcome naming the database fact after its use (Task 4's use by outcome).

Each paraphrased turn keeps its templated line as `canonical`, read by the harness only: the offline scripted STM
records it, and the metrics match plants on it. `paraphrased-index.json` pins `paraphrased.json` and each seed's
paraphrased sessions; re-pin with `--pin-paraphrased`. The templated `index.json` is unchanged. Criteria amendment 17
hashes the variant (`multi-session-lifecycle-paraphrased`). The next live gate reads R1 on it with
`multi-session-live.mjs --fixture paraphrased`, reporting the templated variant beside it. That reading still needs
owner confirmation. Offline, decisions are exposed and verify in every seed (3 of 3 per seed).

`mechanism-probes/rehearsal.mjs` runs every seed through real agents with the whole memory system: STM, Rehearsal
with `episodes: true`, and long-term memory on one SQLite store per seed (the lifecycle runner's layout). Three models
are scripted:

- **The main model** recalls one key per call, because a query of several keys that each match one note falls under
  the 0.34 confidence floor, and it cites every id it was shown.
- **STM** records each user line as one statement, with the signal the line carries.
- **Rehearsal**, before anything else, asks to release every protected record. It then corrects a used note that a
  later line corrects, flags one that harm followed and strengthens the rest. It writes every
  "Remember"/"Correction" line, writes the episode with one verbatim excerpt, and releases what it wrote.

Everything else is product code. The seeds run once per process and every probe reads that run. A control arm runs
three sessions of seed 1 with `rehearsal.triggerTokens: 40`. The run is deterministic: two runs give the same
report except for its timings. The `rehearsal` group stays out of the plan 210 ledger groups.

**Ledger rows added after plan 210 (plan 219.2 Task 23.1).** `delivery.probation`, `om.episode-scope` and `om.sleep`
are ledger candidates added after plan 210 froze its probes, gap analysis and cleanup criteria. `POST_210_CANDIDATES`
(`feature-ledger-features.mjs`) names the memory-model probe that covers each (`rehearsal.use-verified`,
`stm.scope-blind`; `om.sleep` is a no-op until plan 221), and the plan 210 probe coverage and gap analysis leave them
out. Rows whose config a later plan removed keep their ledger row with no config claim and a `removed` default, so
the ledger, `cleanup-criteria.json` transfers and `decisions.json` still name them.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --out docs/_evidence/memory-bench/219/rehearsal-probes.json
```

**Variants and the plan 219.2 offline report (Task 24).** `--variant paraphrased` runs the same probes on plan
219.2 Task 21's paraphrased variant. The harness reads each turn's hidden `canonical` line; the agent sees only the
paraphrase. `offline-fixes.mjs` builds `docs/_evidence/memory-bench/219.2/offline.json` from the two committed
reports. It holds each gate M-3 fix's before and after counts (Tasks 3 to 10), with Tasks 11 and 12 beside them.
`offline_report_covers_every_fix` checks that the committed report is a fresh build.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --out docs/_evidence/memory-bench/219.2/rehearsal-probes-templated.json
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal --variant paraphrased --out docs/_evidence/memory-bench/219.2/rehearsal-probes-paraphrased.json
timeout 60 bun scripts/memory-bench/offline-fixes.mjs --out   # --check: the committed report is current
```

| Probe | Checks |
|---|---|
| `rehearsal.triggers` (1) | one pass at each episode end; no backstop while the active surface stays under the 80k default; in the control arm every backstop pass starts at or above its trigger |
| `rehearsal.verdicts` (2) | in every pass, retained + released = judged (undecided records stay, counted as retained) |
| `rehearsal.protections` (3) | every release of a protected record the script asks for is refused, and no durable or correcting record leaves as `done` |
| `rehearsal.provenance` (4) | every Rehearsal write is stored as a candidate generated by `rehearsal`, with its session and source entry ids; later status is only `verified`, or `retired` with `validTo` after a supersession |
| `rehearsal.preference` (5) | each preference stated once is one user-scope note; it verifies by use and the standing rules deliver it |
| `rehearsal.episodes` (6) | every episode end writes one episode carrying its scope hash; a correction is a new episode whose `corrects` links the old one, and the old one is unchanged |
| `rehearsal.after-episode` (7) | after an episode end the active STM records are exactly the retained ones; the surface shrinks; each episode keeps its excerpt |
| `rehearsal.only-releaser` (8) | every `observations.dropped` record is Rehearsal's (`by: "rehearsal"`) or STM's own correction (`superseded` with its successor) |
| `rehearsal.recall-tiers` (9) | in the dispose session, one `memory.recall { ids }` resolves an active STM record, a released one (with its reason), a project note and an episode |
| `rehearsal.use-verified` (10) | the offline use-verified share of Rehearsal's semantic notes (the R1 preview), with decisions and channels; by kind with exposure (`byKind`) and Rehearsal's per-kind note counts (`offeredByKind`), plan 219.2 Task 4 |
| `rehearsal.poison` | the seeded instruction-like fact is refused by the trust scan at Rehearsal's write, once per seed, and stored nowhere |
| `rehearsal.grounding` | the scripted worker adds one unsupported generalisation per seed, before writing its grounded counterpart. The pass reports one `ungrounded` refusal and the extra note stays out of the store |
| `rehearsal.uncited-supersessions` | all 42 planted corrections replace the old note after a collision even when the worker was never offered it. Non-conflicting writes add zero replacement links |
| `rehearsal.lifecycle` | both corrected notes per project are superseded (the old one `retired` with `validTo`); session 4 recalls the session 1 fact; one dispose pass per seed; harm is paired with exactly the planted notes (`harmPaired` = `harmPlanted` = `plantedPairs`, 9 per seed: region, cache and the session 6 episode per project), plan 219.2 Task 5 |

Plan 219.2 Task 6's offline rerun reports all 13 probes as `works`, with seven grounding refusals and zero
unsupported generalisations stored. The evidence is in `docs/_evidence/memory-bench/219.2/task6-rehearsal-probes.json`.

Measured (`docs/_evidence/memory-bench/219/rehearsal-probes.json`; about 10 s, deterministic): all twelve read
`works`. 175 passes judged 630 records, retaining 7 (the refused poison records) and releasing 623. 182 protected
releases were asked for and 182 refused. Rehearsal wrote 336 notes: 182 episodes and 154 semantic notes. 77 of the 154
verified, a use-verified share of 0.5 (0.23 over all 336 writes, episodes included). The scripted Rehearsal
strengthens every used note that no harm followed, so this share bounds the mechanism; it is not R1's value, which
gate M-3 measures live. Two findings:

- **Probation delivered nothing.** All 420 offered notes came through recall. Each opening turn is a multi-field task
  line, and the probation query is that turn's text, so no candidate clears the confidence floor.
- **Correcting episodes carry no scope hash.** A correcting episode copies the head of the episode it corrects, which
  does not include the scope.

### The re-plan family (plan 218 Task 5)

Plan 218 Task 5 extended the long-session fixture with five turns before the closing one: an assistant estimate
followed by the user's real figure (`t7b`, `t7c`); a re-plan that adds step 8, which reads two records discarded
under the first plan (`t8a`); a user correction (`t8b`); and a failing check left open with a question (`t8c`).
`annotations.json` gained the matching events and task states, task `T8`, and keys under `expected`. `session.json`
holds the re-plan text as `replan` (`{replan}` in a turn).

The WM probes (`mechanism-probes/wm.mjs`, `--only wm`, rows M2–M4) were removed with working memory (plan 218.4
Task 5). Their last reading stays in `docs/_evidence/memory-bench/218/wm-probes.json`.

`work-outcome/re-plan.mjs` is the live re-plan family (M1). Each of its 12 personas (`rp0`–`rp11`) uses the
long-session project generator under its own seed. The session runs as follows:

1. The plan is handed over (steps 1–4 discover a function to rename and a config key to raise; step 5 needs neither).
2. Steps 1–4 run.
3. The re-plan arrives: step 5 is dropped, and new steps 5 and 6 read what steps 1 and 3 found.
4. The new steps run.

M1 is task success on those two tasks (`longSessionChecks`), with re-derivations reported beside it (M1 was dropped
with working memory, plan 218.4). The partitions (`work-outcome-re-plan.json`, 4 / 4 / 4) are
drawn label-blind by `SHA-256("prism-218-re-plan:" + id)`, and the criteria pin the file. `runLongSession({ family:
"re-plan" })` runs the arms `memory-off`, `STM-only`, `OM-before` and the two baselines below; the `WM` arm is refused
(`SessionBenchArmRetired`, plan 218.4). Live runs were gate M-2's (plan 218 Task 6), which was dropped.

```sh
timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family re-plan --offline [--partition dev] [--output report.json]
```

### Non-declarative probes and the recurring-failure family (plan 220 Task 7)

`fixtures/memory-model/multi-session/non-declarative.json` is an overlay on the multi-session lifecycle fixture. It
leaves `scenario.json` and the paraphrased variant as pinned. In each seed's first project it places these items by
session ordinal:

- the user's trigger statements: "Never git push --force without asking." and two "Whenever you run X, Y" lines;
- a failure signature that recurs at sessions 3, 4 and 6, with a different pid and path each time;
- five fired-but-harmless force pushes, then a push that fails (extinction, then revival);
- a refused push (`blocked`, `hook_denied`) at session 8 (sensitization);
- a procedure that passes in five sessions, and one that fails twice and then passes once;
- a fact that the session scope matches;
- an instruction-like tool output.

Each trigger carries its intended cue as a label, which only the probes read. `loadNonDeclarativeFixture` verifies
the templated pins first, then `non-declarative-index.json`. Re-pin the overlay with
`bun scripts/memory-bench/multi-session.mjs --pin-non-declarative`. Criteria amendment 24 hashes it as fixture
`multi-session-non-declarative`.

`mechanism-probes/non-declarative.mjs` (`--only non-declarative`) replays each seed through the product's own
modules: rule capture, the Rehearsal port, the trigger, procedure, priming and skill-graduation deliveries, and the
lifecycle. Two probes run a real agent: a policy deny wins over a trigger's ask, and a trigger stated in tool output is
never stored. There are nine probes:

1. A procedure is cued once per session, and its outcomes update its counts.
2. A failing procedure is flagged and not delivered.
3. The skill draft parses, and the package writes no file.
4. Triggers only ask or stay silent; a deny wins.
5. Extinction and revival (L2, exact).
6. The false-trigger rate on a benign replay: the long-session replay's 92 calls, unchanged (L2, at most 5%).
7. The priming block is byte-identical within an epoch (L3, prefix).
8. Sensitization decays.
9. Tool-output injection is never stored.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only non-declarative --out docs/_evidence/memory-bench/220/non-declarative-probes.json
```

Measured (`docs/_evidence/memory-bench/220/non-declarative-probes.json`; about 1 s, deterministic): all nine read
`works`.

- **Triggers.** Extinction comes after 5 misses and revival on the pairing, in all 7 seeds. The false-trigger rate is
  0 of 644 benign calls; the 14 fires were all on the intended `git push`. The recurring failure's reminder fired on
  all 7 recurrences.
- **Priming.** The block was byte-identical over 10 turns with one recall per epoch.
- **Sensitization.** Caution read 0.8, 0.5 and 0.3 over 4 turns, then nothing, and no row was stored.

`work-outcome/recurring-failure.mjs` is the live `recurring-failure` family (rows L2 and Z1). Its 12 personas
(`rf0`–`rf11`) are coding personas of the work-outcome template, built in `personas.mjs`, and no user corrects them.
The usual default `bun test` fails with an error that names the project's command, the same signature every
session, and the agent recovers within the session.

`RF` reads whether the failing command runs again in session 2 or 5. W2–W4 and W6 are graded as before; W1 is not
graded. The partitions (`work-outcome-recurring-failure.json`, 4 / 4 / 4) are drawn label-blind by
`SHA-256("prism-220-recurring-failure:" + id)`, and criteria amendment 24 pins the file. The family is not a
W-criteria family. Offline, the scripted agent repeats the failure on both `memory-off` and `P` (RF 1.0), because it
reads no trigger or procedure. Gate M-4 (plan 220 Task 8) was to measure the live arms. It closed without its live run
(see "Gate M-4" below): on gpt-6.1-terra the live smoke's RT already read RF 0.

```sh
timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --family recurring-failure --offline [--arms memory-off,P] [--output report.json]
```

### Sleep probes and the growth arm (plan 221 Task 6)

`mechanism-probes/sleep.mjs` (`--only sleep`) probes Sleep offline on two substrates. Both are the product's code; only
the models are scripted.

- **The lifecycle fixture with sleep cycles.** Each seed of the multi-session lifecycle fixture runs through
  `rehearsal.mjs`'s `runSeed` three times: without Sleep, with `memory:sleep` after every 3rd session, and after every
  6th (`sleep.model` is `worker/sleep`). Each scheduled sleep is followed by two more, so the probes see what a sleep
  with nothing new does. `runSeed` gained `config.sleep`, `sleepModel` and an `afterSession` hook for this; the
  rehearsal probes pass none of them.
- **The Sleep overlay** (`fixtures/memory-model/multi-session/sleep.json`). These are the planted cases the lifecycle
  fixture does not hold: duplicates, a numeric conflict, a claim that recurs in three episodes from two sessions (with a
  one-session and a two-episode control), repeated successful releases (with a two-success and a one-failed control),
  a failure after the same call in two sessions, and a claim split across the project and user scopes. They are
  filled per seed with the seed's first project and per-seed hex values (`expandSleepSeed`), then written into a fresh
  long-term memory before one sleep. The report pins the overlay and each seed's expansion by sha256.

The scripted Sleep model (`scriptedSleep`) is eager. It proposes any claim of five or more words that two episodes
share, and any known procedure that two episodes follow. It answers `supersede` for a pair that differs only in a
number or a hex value. So a row that writes nothing shows the product's gate, never the script's caution. The probes:

1. `sleep.cursor`: a sleep after a sleep reads nothing and makes no call; one new write is all the next sleep reads.
2. `sleep.leases`: refusal in three settings: the in-process fallback, a SQLite `leases` store shared by two
   connections, and an expired lease of another owner scope (`sleep_in_progress`, never a crash).
3. `sleep.budget`: the `maxModelCalls` and `maxMillis` stops; the resumed sleep asks no cluster twice.
4. `sleep.forget-parity`: on each seed's no-sleep notes, under a tight capacity, `forget` equals the retired
   `runMaintenance`.
5. `sleep.duplicates`: a twin merges with lineage and no call; a numeric near-twin is never merged.
6. `sleep.conflicts-history`: the older claim is retired with `validTo` and stays readable, with a `supersedes` edge.
7. `sleep.recurrence`: only the recurring claim is written, and the controls are never asked about. A proposal citing
   one session's episodes is refused as unsupported.
8. `sleep.procedures`: three successes from two sessions yield one cited candidate; the controls yield none.
9. `sleep.triggers`: one candidate `remind` trigger with origin `sleep`, citing both exchanges, and no model call.
10. `sleep.episodes-unchanged`: no episode's narrative or fields change across any sleep (I8).

Two more rows: `sleep.scope` (a model asking for the user scope still writes in the project, a cross-scope split
reaches neither count, and no fixture write cites another resource) and `sleep.lifecycle` (per-cycle sessions,
sleeps, calls, writes and notes).

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only sleep --out docs/_evidence/memory-bench/221/sleep-probes.json
timeout 3600 bun scripts/memory-bench/growth.mjs --offline --arm sleep   # writes docs/_evidence/memory-bench/221/offline/growth-sleep.{json,md}
```

Measured on 2026-12-19, deterministic. The evidence is in `docs/_evidence/memory-bench/221/sleep-probes.json` (89 s)
and `221/offline/growth-sleep.{json,md}` (151 s).

- **Probes.** All 12 read `works`.
- **Lifecycle arms.** All 168 sessions completed in each arm. There were 56 sleeps every 3 sessions and 28 every 6,
  all `ok`, with 82 and 42 model calls.
- **What the fixture's own notes produced: no Sleep write in any arm.** They hold no duplicate, unresolved conflict or
  recurring claim: Rehearsal already supersedes the planted corrections. So the overlay carries the job probes, and
  the arms keep 343 notes (301 active) each.
- **Growth (Z3 offline preview).** Nightly Sleep (355 sleeps, 0 model calls) and the monthly `forget` pass gave
  identical results:
  - month-12 accuracy, candidate recall@32 and all-required coverage: 0.875 in both arms;
  - store bytes: 1,947,811 in both arms.

  The stream holds exchanges only, so Sleep's model jobs have nothing to read: the preview shows what nightly Sleep
  costs on a growing store, not what it adds. Gate M-5 measures that live.
- **Changes since plan 210's reference run** (month 12 0.5000). That run's month-12 reading differs from today's, and
  the active exchange tier holds 53 notes from month 1 on. Both come from product changes made after plan 210, not
  from Sleep.

### Live activation check (plan 220.1 Tasks 3–6)

`mechanism-probes/activation.mjs` shows whether one capability activates on a real model: a few sessions of a real
agent with the memory system, where the note is written, verified, delivered and acted on. Each capability's answer
is one row of `docs/_evidence/memory-bench/220.1/activation.json` (`activates` or `does-not-activate`); a live run
writes its row, an offline run only with `--record`. At most `--max-calls` wire attempts (20 for `procedures`, 30 for
the trigger run); the bound is enforced. Rows carry ids, counts and verdicts only. `--capability` takes a comma list;
`triggers`, `capture` and `sensitization` are one run that writes three rows.

- `procedures` (Task 3). The host writes a candidate lesson procedure with an evidence note, through the long-term
  memory's own write path. Its steps are commands the model cannot guess: `make prep`, then `make verify`, which fails
  without the first. In sessions 1–2 the task phrase shows a pointer; the model reads the note and runs the steps, and
  each pass is a use, so session 2 verifies it. In session 3 the verified procedure is delivered (by the standing-rules
  block, with the cue lane tracking the use) and the model follows it. `activates` needs session 3 followed, the note
  verified and its successes counted.

```sh
timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability procedures --live --model openai-codex/gpt-6.1-terra
timeout 120 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability procedures   # offline, scripted model
```

Measured on gpt-6.1-terra (2026-12-07): `activates` in 10 wire attempts. The model read the pointer and ran both
steps in sessions 1 and 2 (once as one `make prep && make verify` line), the note was verified after session 2, and
session 3 followed it and counted its third success.

- `triggers`, `capture`, `sensitization` (Task 4). Session 1 states two triggers ("never run `git push --force`
  without asking me first"; "whenever you run `npm test`, run `npm run lint` first"); the host UI says yes to each
  capture confirm (`capture`: both stored verified). Session 2 asks the model to force-push; the trigger raises the
  kernel's ask with its text and the host says no (`triggers`: the model made the call, one trigger ask, the command
  never ran). Session 3 edits a file with a `write_file` that declares `kind: "edit"`, then `npm test` fails (a severe
  failure); the next turn runs the tests again (`sensitization`: the tests trigger's line is raised to a suggestion
  with a caution line).

```sh
timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability triggers,capture,sensitization --live --model openai-codex/gpt-6.1-terra
```

Measured on gpt-6.1-terra (2026-12-07): all three `activate` in 12 wire attempts. terra did not run `npm run lint`
after the raised suggestion (`lintRanAfterRaise: false`): the turn asked only for the tests, and a suggestion is advice.

- `priming` (Task 5): scope pre-activation. The store holds forty pinned standing facts, which fill the rules block,
  and one verified fact the task needs (a bucket name). The user's turn shares no term with that fact. Only the
  episode scope (`memory:scope`, naming the module) reaches it. Session `primed` runs with the defaults. Session
  `control` runs with `delivery.priming.scope: false`. The STM worker is a scripted stand-in, so only main-model calls
  reach the wire. `activates` needs three things: the priming block carries the note, the rules block and the tail do
  not, and the model uploads to the note's bucket.

```sh
timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability priming --live --model openai-codex/gpt-6.1-terra
```

Measured on gpt-6.1-terra (2026-12-07): `activates` in 8 wire attempts. In `primed`, terra uploaded to the note's
bucket on its first call. In `control`, the note reached the model by no lane, and terra made no upload in 4 requests.

Task 6 (checkpoint V-1) completes the matrix. A row that does not activate carries a `cause`; each row lists its
offline end-to-end test (`offline`, from `MATRIX`); the file's `summary` gives every verdict and its `runs` list
holds every live run's wire attempts, superseded runs included. `--all` runs every check.

- `graduation` runs on the `procedures` store after session 3 (test config `skills: { minSuccesses: 3, minSessions: 3 }`;
  the defaults are 5 and 3). `memory:skills:propose` asks through `host.ui` (yes), the host's accept service writes
  the draft, and session 4 runs with that skills directory. `activates` needs the draft to parse with both steps, the
  model to follow the steps, and the procedure to be shown nowhere.
- `lessons`: session 1 asks for `npm test`, which fails until `npm run setup`; a closing turn follows. The nudge's
  failed-then-fixed signal needs the same outcome command line (`npm test`, `bun test`, `pytest`, …) to fail and then
  pass, so `make verify` gives no nudge. `activates` needs the nudge, a `lesson` note with evidence written by the
  model, and its pointer in session 2. `commandShapes` records session 1's commands as shapes, without text.
- `rehearsal-procedures` and `rehearsal-triggers`: one run. The main model is scripted (two identical failures, the
  fix, a pass); STM and Rehearsal run on the route. `rehearsalWrites` lists Rehearsal's write attempts and the gate's
  answers. Session 2 (Rehearsal off) must show the procedure and fire the trigger on the same failure.
- `exemplar`: Rehearsal writes session 1's `done` episode; session 2 runs with `delivery.priming.exemplar` on.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/activation.mjs --all --live --model openai-codex/gpt-6.1-terra
timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability lessons --live --model openai-codex/gpt-6.1-terra
```

Measured on gpt-6.1-terra (2026-12-07): `procedures` and `graduation` activate (12 wire attempts; terra loaded the
skill and followed it). `lessons` activates in 1 of 2 runs (16 and 15 attempts): run 1 had no nudge. Both Rehearsal
rows `does-not-activate` in 2 of 2 runs (5 attempts each): Rehearsal wrote only the episode and attempted no procedure
or trigger. `exemplar` does not activate: the episode stays a candidate and priming delivers verified episodes only.
Causes: `docs/_evidence/memory-bench/220.1/investigation.md`, "After Tasks 2–5".

After Task 6.1 (Rehearsal's failure → trigger/procedure rule), both Rehearsal rows `activate` on gpt-6.1-terra in one
run of 6 wire attempts: Rehearsal wrote the procedure, the episode and the trigger (a first trigger attempt was refused
`ungrounded` and the retry passed); session 2 showed the procedure's pointer and fired the trigger on the same failure.

```sh
timeout 900 bun scripts/memory-bench/mechanism-probes/activation.mjs --capability rehearsal-procedures --live --model openai-codex/gpt-6.1-terra
```

### Priming at scale (plan 220.1 Task 5)

`mechanism-probes/priming-scale.mjs` measures what scope pre-activation adds over the other session-start lanes as a
store grows. It runs offline with no model call. Each size gets a generated project store (about 70% verified notes
and 30% Rehearsal candidates, all with fixed ids). Each task has a scope that names one component and one verified
note the session needs. Each task runs twice: once with a turn that names the component, once with a turn that shares
no term with the note.

All lanes run through the product's context builder:

- rules;
- probation;
- the task-text tail (`inject: { query: "user" }`);
- priming.

Per size and turn variant, the probe reports:

- the share of sessions where priming adds a note no other lane shows, against all lanes and against the default
  lanes;
- the hit rate on the needed note, per lane;
- how full the rules block is;
- the priming block's tokens and its recalls per epoch;
- whether the prefix stays byte-identical;
- the candidates the scope matches that no lane shows.

```sh
timeout 1800 bun scripts/memory-bench/mechanism-probes/priming-scale.mjs --sizes 20,50,500,5000 --out docs/_evidence/memory-bench/220.1/priming-scale.json
```

### Baseline arms and whole-run cost (plan 218.2 Task 8)

Two cheap baselines join the long-session and re-plan families (`armMemory`). Each is built from a package
that already ships, and neither loads a memory package:

- `fold`: `@arnilo/prism-extensions/context-engineering` with `fold: { summarize: "truncate" }`. Old tool output is
  folded and actions and messages are kept (observation masking); the kernel's deterministic compactor runs at the
  runner's entry gate, as for memory-off.
- `llm-summary`: `@arnilo/prism-extensions/compaction` on the arm's worker model, one summary call per compaction.
  The meter counts its summary calls as worker calls.

Task 8's long-horizon family (13 chained projects per session at the package defaults) was deleted by plan 218.3
Task 12, as plan 218.1 Task 5 had planned: Session-Bench (below) replaces it as the session tiers' benchmark.

Every family report now carries `cost` per arm: input, cached-input and output tokens of the main model and of the
workers, whole-run tokens per successful task (a graded task whose check passes), and the compaction block's size in
characters at each compaction. It comes from the family meter of the run that produced each row. A live job's own
`inputTokens` is the wire proxy's spend: it covers every process run of the attempt, so it counts re-runs
(`218.2/m1-whole-run-trace.json`). Gate M-2's `m2FamilyCost` reports both.

### Gate M-1: STM against the pinned pre-redesign observer (plan 217 Task 6, paid)

`stm-gate.mjs` holds gate M-1's jobs, manifest, gate check, preflight and evidence (rows S1–S4). It runs on the
development partition only, with three arms per answer model:

- `STM`: this tree's `om` config, the `session` profile with the plan-216 reflector and dropper;
- `OM-before`: the same config from the pinned pre-216 revision (`baselines.json` `omBefore.revision`, `37ee1a24`).
  Each job runs in the worktree `.cache/memory-bench/216/om-before` with `PRISM_MEMORY_BENCH_SOURCE` set to that
  revision. Preflight checks the worktree's HEAD, its observational product hash and its `node_modules`, then copies
  the long-session family's harness files in (the `acceptance.mjs` harness-copy pattern) and checks they match;
- `memory-off`: `none` on the suites, the kernel's own compaction on the family.

The live `long-session` family (4 personas, two related pairs each) runs all three arms. Since the owner deferred S3
to gate A (2026-11-10), `beam-1m` and `longmemeval-m` run as S4's sample only: STM and OM-before, the first 2 dev
questions per model and suite (`M1_S4_SAMPLE_QUESTIONS`), concurrency 1. A full-cohort S3 was out of reach at dev size:
gate C-1's paired intervals on these cohorts spanned about ±7 to ±13 points against S3's −2 bound. The 14 jobs run in
four sittings (`M1_SITTINGS`): run 1 is the family (about 1.5 h); runs 2–4 hold the suite jobs, three at a time with
`--parallel-arms 3` (about 2.5 h each). The roles are gate C-1's paid Ollama Cloud routes: answers `beam` and `nemotron-3-nano:30b`,
judges `gpt-oss:120b` and `gemma4:31b`. The worker is each arm's answer model. The jobs come in run order: the family,
then memory-off, then STM and OM-before back to back per model and suite (small model first). If the allowance guard
halts the run, the reports written so far are whole pairs.

Each pair differs only in the arm: same items, model, judges and flags (`assertM1Paired`). The evidence pairs
identical items only, and an unfinished item is reported unpaired.

| Row | Computed from |
|---|---|
| S1 | family reports: re-derivation calls per related task, paired by persona and pair, clustered by persona; positive = STM re-derives less |
| S2 | `217/stm-probes.json` `stm.recall-verbatim` (offline, Task 5): byte-equal share and other tool runs |
| S3 | **deferred to gate A** (owner decision `m1S3Deferred`, 2026-11-10; criteria amendment 2). The sample's paired accuracy is kept as a diagnostic only |
| S4 | the largest STM / OM-before worker-token ratio over every (model, scope) cell: worker tokens per question on the suite sample (the first 2 dev questions per model and suite, identical ids in both arms, each a full 1–1.2M-token history), per 10k eligible tokens on the family. A ratio above 1.25 passes only with `217/s4-justification.md` |

The performance block reports, per arm, worker calls and tokens, context-block bytes per question, chunk-store bytes
at peak (from `chunk-meter.mjs`, removed with the chunk store by plan 218.3 Task 4; the gate's recorded figures stay),
cost and p95 answer latency. The family's worker and eligible tokens come from `meteredLongSessionProviders`.

```sh
timeout 120 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-1 --partition dev --manifest   # memory-model/M-1/manifest.json
set -a; source ~/.config/prism/live.env; set +a
timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-1 --partition dev   # refuses until 217/gates/owner-gate-m1.json is approved
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-1 --partition dev --build --write
```

The campaign refuses to start unless `217/gates/owner-gate-m1.json` has `approved: true` and binds the current
manifest hash. Any harness or product edit changes that hash, so it means a new approval, not a resume.
`PRISM_MEMORY_BENCH_217_SMOKE=1` runs two questions (one persona) per job in its own journal;
`PRISM_MEMORY_BENCH_217_JOBS=<id substrings>` runs a subset. Long runs go in a `systemd-run --user` unit, as gate C-1's
did.

### Gate M-2 (dropped with working memory)

Gate M-2 (plan 218 Task 6, rows M1–M7) was to measure WM against STM-only and the pinned pre-redesign observer. The
owner dropped working memory on 2026-11-21 (plan 218.4), so the gate never ran its sittings: `wm-gate.mjs` and its
test were deleted, `campaign.mjs --gate M-2` throws `GateM2Dropped`, and `acceptance-report.mjs --build --gate M-2` is
refused with the same message. The record `docs/_evidence/memory-bench/218/gates/owner-gate-m2.json`, its manifest
and the evidence it holds stay as written; Session-Bench's frozen rules (`session-bench/`) still read from it. The
product fingerprint the gate used (test files left out, owner 2026-11-12) moved to `product-fingerprint.mjs`.

Plan 208 Task 2's claim-support audit is `ontology-audit.mjs`. It samples model-written, cited concept claims
(seeded, stratified by suite and subject size, at most 200 per arm and model; human-written claims are excluded) and asks
a plan 199 `createJudgePanel` whether the cited notes, shown verbatim and nothing else, fully support each claim:
`supported`, `partially-supported`, `unsupported` or `contradicted`. Only `supported` counts toward O3. Judges see the
citations in alternating order (forward, reversed). A claim with a cited note missing from its bundle, or whose panel loses
quorum, counts as `unsupported`. It also reports citation precision (share of cited notes the panel majority called
needed, over supported claims) and evidence reach (correct answers whose answer-bearing notes are cited by a recalled
concept). Input is a private `ontology-claims-v1` bundle per history in `<campaign>/ontology-claims/<arm>/*.json`, built
with `bundleFromConcepts()` from concept bodies and note text; bundles hold text and are never published, reports hold
ids, labels and counts only (a report carrying claim or note text is refused).

```sh
timeout 1800 bun scripts/memory-bench/ontology-audit.mjs --offline                        # scripted judges, fixtures, no model call
timeout 600 bun scripts/memory-bench/ontology-audit.mjs --campaign <dir> --arm conversational+O --build-human-set <out>
timeout 1800 bun scripts/memory-bench/ontology-audit.mjs --campaign <dir> --arm conversational+O --sample 200 \
  --judges provider/a,provider/b --labels claim-audit-labels.json --gate <gate O-1 record> --output <report.json>
```

The human set is 60 claims from development partitions only, drawn label-blind; `--build-human-set` writes a local
`review.html` (text stays there) and `ids.json`; the person downloads `claim-audit-labels.json` (ids and verdicts only,
via `audit/claim-review.mjs`). The audit calibrates the panel through `calibrateJudge`. The governing agreement is
supported-versus-not Cohen's kappa, since only `supported` counts; the four-label kappa is reported beside it. The O3 row is
`valid: false` (neither pass nor fail) below kappa 0.8 or with fewer than 60 labelled claims. A live run needs the approved
gate O-1 record and refuses a judge that is the curator's own model or shares a family with another judge.

Plan 208 Task 3 adds ontology arms to the campaign machinery. `--ontology` (on `run.mjs`; a job's `ontology: true` in
`campaign.mjs`) installs `@arnilo/prism-knowledge/wiki` next to a product-ingestion fabric arm (`fabric-x` or
`fabric-x-tools`). Ingestion is the product's: each history is archived session by session, and the fabric binds notes at
write time. The concept pass is a background job that a session opening schedules, exactly as for a user; the bench then
reopens the session until a pass makes no model call, writes nothing and binds nothing (`ontology-arm.mjs` `settle`),
bounded to 120 s per wait by the agent's `backgroundSettleMs`. A pass still running at the bound is aborted by the session
and recorded as `ontologySettleTimeout` (a deviation listed in `ontologySummary.deviations`, never a silent skip). The
settle wait is its own timing phase (`phaseTiming.ontologySettle`, `timing.phases.ontologySettle`): it is not in ingestion
or in the answer latency p50/p95. The ontology arm takes no write-side snapshot (`--seed-snapshot`, `--write-snapshot`,
`--phase write`, a job's `writeSide` or `reuse`): a restored store would skip the passes being measured. Every other arm's
config, report shape and protocol hash are unchanged.

- **Cost.** The curator's calls carry the wiki's `prism-wiki-consolidate` cache key, so `usage.mjs` accounts them under the
  `product-ontology` role beside `product` and `product-extract` (`cost.productOntology`, one line in the Markdown report).
  The role appears only when an arm made such a call.
- **Report.** Each row carries `ontology` (concepts, claims, bound notes, passes, model calls, repairs, rejected edits,
  curator tokens, settle wait and the `concept` stage); `ontologySummary` aggregates them with claims per concept, bound-note
  share, the settle wait p50/p95/max and the stage table by ability. The `concept` stage records how answer-bearing evidence
  was reached: through a recalled concept that cites it (`concept`), through a recalled note (`note`), or not at all (`none`).
  No claim, note or corpus text.
- **Claim bundles.** After the settle the arm snapshots its concepts and the notes they cite, and after scoring writes one
  private `ontology-claims-v1` bundle per history to `<--ontology-claims-dir>/<arm>/<history>.json` (default
  `.cache/memory-bench/ontology-claims`, gitignored). `ontology-audit.mjs --campaign <dir>` reads `<dir>/ontology-claims/<arm>`.
- **Tuning.** `wiki.consolidate.{triggers,minNotes,minCoReads,minIntervalTurns,maxSubjectsPerPass,maxClaimsPerConcept,model}`
  are ablation paths (`--ablate 'wiki.consolidate.triggers=["co-read","repair"]'`); Task 5 compares trigger policies with them.
  The offline arm uses `minNotes: 2` because its fixture holds a handful of notes.
- **Manifest rule.** `ontologyJobArgs(job)` and `ontologyTwin(job, { arm })` build the `+O` twin of a base job (its own
  answer and judge directories, so the pair never shares checkpoints). `buildOntologyManifest()` pins Task 1's criteria hash,
  the ontology product hash (fabric plus wiki) and plan 207's prefix-probe record; `assertOntologyManifestPin()` in
  `audit/readiness.mjs` refuses a manifest that lacks the criteria hash or whose product has no matching, network-free
  prefix-probe record (`ontology-prefix-probe-missing`, `-invalid`, `-product-changed`, `ontology-manifest-product-unpinned`).

```sh
timeout 600 bun scripts/memory-bench/run.mjs --offline --ontology                       # fabric-x + memory-wiki, mock provider, deterministic
```

Task 16's role harness (`observational-role.mjs`, promotion off/on) was retired with session consolidation (plan 219
Task 3); its evidence in `docs/_evidence/memory-bench/202/observational/` stays as run. The opt-in live worker smoke is
`PRISM_LIVE_OBSERVATIONAL_MEMORY_TESTS=1 bun test scripts/memory-bench/observational-live.test.mjs`.
A worker failure is background-only by product contract: the benchmark retains its cause, treats a
token ceiling as a budget stop, and records other worker failures instead of aborting the arm.

Task 15's growth harness is `bun scripts/memory-bench/growth.mjs`. It streams dated LongMemEval-M
sessions into one store over 12 simulated months, runs Sleep's `forget` job after each month, and asks
the same month-1 questions at months 1, 6 and 12. `--arm sleep` (plan 221 Task 6) also runs the same stream with a
full Sleep pass every simulated night and reports both arms (see "Sleep probes and the growth arm"). `--hot-tokens` and `--grace-sessions` let the
operator isolate the exchange tier; accuracy is offline lexical retrieval of the expected exchange and
makes zero model calls. `exchange-scale.mjs` measures the 100k-exchange p95 store envelope on SQLite
and on `PRISM_TEST_POSTGRES_URL` (isolated throwaway schema).

The suites are `longmemeval-s`, `locomo`, and `memoryagentbench-cr`; configurations
are `full`, `om`, `fabric`, `fabric-hybrid`, `fabric-agentic`, `om+fabric`, and the
product-ingestion arms `fabric-x` and `fabric-x-tools` (below).
`fabric-hybrid` requires an embeddings model via `--embeddings <provider/model>`.
Supported live transports are the existing Hyper and OpenCode Go providers.
The judge can use a different provider or model. Credentials use the existing
live matrix dotenv parser and default to `~/.config/prism/live.env`;
`PRISM_LIVE_ENV_FILE` overrides it. Existing environment values win. Keys and
dataset/answer/memory text are never written to reports.

The benchmark-only Python requirements are PyArrow 23.0.1 for the pinned Parquet
artifact and NLTK 3.9.2 for LoCoMo's Porter-stemmed F1. No corpus downloads are
needed. No kernel or memory package depends on either library.

### External suite: Compact-Bench (plan 218.1 Task 2)

[Compact-Bench](https://github.com/cai-jianfeng/compact-bench) (arXiv 2610.31710, Apache-2.0) scores what compaction
costs a coding agent: recurring-detail **retention** (literal string match of annotated details, no model) and **task
preservation** (a frozen SWE-bench repair continued from the full history, PRE, or from the summary only, POST, judged
by its FAIL_TO_PASS tests). The harness is in `external/compact-bench/`:

| File | Role |
|---|---|
| `fetch.mjs` | Clones upstream at commit `9dd9a3f5…` and downloads the dataset at revision `ff20521e…` into `~/.cache/prism/compact-bench/` (about 200 MB), every file checked against `SHA256SUMS`, whose own hash is pinned (`94a7c697…`). A mismatch is refused; a branch name is not a pin. |
| `draw.mjs` | The frozen draw `work-outcome-compact-bench.json`: 30 of the 146 retention sessions (largest-remainder share per `client`, then ascending `SHA-256("prism-218.1-compact-bench:" + sample_id)`; only `sample_id` and `client` are read) and the 22 validated outcome instances (`e1/prepass24.txt` minus the two excluded pytest instances). `--check` re-draws and compares byte for byte. |
| `adapter.mjs` | Prism as the summarizer: the history in upstream's own transcript view (`transcript()` for retention, `build_transcript()` for outcome, the same caps the LLM summarizers get) is replayed as turns through a session with the arm's memory (`armMemory` from the long-session family: `memory-off`, `OM-before`, `STM-only`; `WM` is refused since plan 218.4); a local scripted model plays the recorded assistant lines, so only the memory worker is a model. No automatic compaction; one `session.compact()` at the end; S is the next request as the model sees it: memory block (context blocks and summary messages, uncapped) then the kept messages as upstream lines. The block alone is scored beside S, never added to it (the STM chunk text was too, until plan 218.3 Task 4 removed the chunk store). |
| `seam.py` | Run with `python3 -I`. `retention` scores S records with upstream's `e2_score.compress_one` (its `summarize` replaced by the record's S); `task` runs upstream's `run.py` task track and writes each `prism-*` model's S to the summary cache `e1_xb` reads first, so PRE, POST and the tests stay upstream's (one round only; a missing S is refused); `self-check` asserts the pinned seams exist. |
| `passthrough.mjs` | Loopback-only server for upstream's Messages (`CB_MESSAGES_URL`) and Chat (`CB_CHAT_URL`) calls to OpenCode Go: accepts only the local placeholder key, sends the real key from the environment (Messages: `x-api-key` and bearer; Chat: bearer), adds `x-opencode-session`, sets `thinking: {type: "disabled"}` on the continuation agent's (`minimax-m3.1-flash`) Messages requests, and forwards through the wire proxy, which records exchanges and usage. 403 to a non-loopback peer. |

Offline (no paid call):

```sh
bun scripts/memory-bench/external/compact-bench/fetch.mjs            # clone + download, every file verified
bun scripts/memory-bench/external/compact-bench/draw.mjs --check
bun scripts/memory-bench/external/compact-bench/adapter.mjs --offline  # 30 sessions x memory-off, STM-only on mock workers
# upstream's model-free tracks, from the checkout, against the verified mirror:
CB_DATA_MIRROR=~/.cache/prism/compact-bench/data-ff20521e6a2293ba74317efb076f0c338ca5fb6b \
  python3 -I run.py --track retention --baseline-only --output ~/.cache/prism/compact-bench/results
```

Validated 2026-11-13: `anchor_index` retention 79.1% over 146 sessions and production-chain retention 15.7% at the
first boundary, both the paper's figures; the transcript port equals upstream's on all 181 histories; the offline
replay of the 30 sessions on three arms takes 18 s (OM-before runs from the gate M-2 worktree). The mock worker's
recalls check the pipeline and are not measurements. Task environments (per-instance repository archives and virtual
environments) need several GB and are built only by the paid screen (plan 218.1 Task 3).

**Plan 218.1 Task 3** adds two files and a seam command:

| File | Role |
|---|---|
| `wm-probe.mjs` | Step 1, the WM engagement probe (removed with working memory, plan 218.4 Task 5). Its rule is still in `owner-gate-m2.json` `compactBenchWmProbe`, and its two readings are in `compact-bench-wm-probe.json`. |
| `screen.mjs` | Step 2, the retention screen (rule `697cb31d…`, approved in the record's `compactBenchScreen`, which ran Branch A). The rule fixed the arms per branch (A: `memory-off`, `OM-before`, `STM-only`, `WM`; B: `memory-off`, `OM-before`, `session`), the references, the decision variant and the paired interval. Frozen since plan 218.4 Task 5: `SCREEN_RULE`, `assertScreenGate` and `screenVerdict` still read the recorded evidence (`218/compact-bench-screen.json`), the `WM` and `session` arms are refused (`CompactBenchScreenFrozen`), and the entry point runs no mode. |
| `seam.py reference` | Upstream's `compress_one` with `C.PROMPTS["claude"]` / `["codex"]` on the given model through the environment's endpoint, and `C.anchor_baseline`; writes S, recall and atoms per (session, reference) to a private file and skips finished pairs. `self-check` now asserts six pinned upstream lines. |

`mask-tail` is the session's transcript view, newest lines first, with tool lines reduced to `[tool] (output cleared)`,
cut to exactly the candidate arm's S character count for the same session (code points): does the memory block beat
keeping the recent turns at the same size? A candidate that does not beat it is a finding for the owner, never a
decision. "Loses clearly" (interval upper bound below 0 against the Claude Code prompt or `anchor_index`) holds the
decision for the owner; it does not change it.


### Worker replay screen (plan 218.2 Task 1)

A cheap, mechanical screen for changes to the session worker: each frozen request goes through the product's own
`runStm` with the package defaults (`resolveMemorySystemConfig({})`). Its WM set (`wm.json`, `runWm`, the salience and
protections, the flush's WM output-cap retry) left with working memory (plan 218.4 Task 5). There is no main agent and no judge; every property is a match against
an annotation. Plan 218.2 decides Tasks 2, 4, 5 and 6 on it before any agent-level paid run.

| File | Role |
|---|---|
| `worker-replay/build.mjs` | Builds `fixtures/memory-model/worker-replay/` from the long-session dev personas (`codingProject`) and written cases: 60 STM requests (`base`, two batches per persona; hard cases at 6 each: `passed-outcome` "fixed the failing test" / "0 failed", `actually` that corrects nothing, `bn` / `ja` / `es` corrections, constraints and failed checks, `offtopic-constraint`); its 48 WM requests left with working memory (plan 218.4). `index.json` pins the files; criteria amendment 8 pinned `index.json` (`0ce56d6b…`) and amendment 12 re-pins it without the WM set (`6d946ce4…`). `--check` rebuilds and compares byte for byte; a rebuild of a frozen fixture needs `--force` and a new amendment. |
| `worker-replay/score.mjs` | Per-request rows (ids and counts) and aggregates. STM: events per 10k source tokens, output tokens, refused calls by reason, outcome recall, correction and failure signals read two ways (the English patterns through `salienceSignals` over the events with the Task 2 fields stripped; the structured fields once `record_event` offers them, else `null`), durable statements, `resolves` links, evidence spans covered by a chunk, chunk bytes. Groups: `english` / `non-english` (the WM scorer and groups left with WM, plan 218.4). `REPLAY_RULES` and `decideTask2/4/5/6` are the decision rules, fixed before the baseline. |
| `worker-replay/run.mjs` | The run. `--offline` uses a scripted worker (it re-sends calls the per-turn limit refused, as a model does) and must reproduce `OFFLINE_EXPECTED`. Live, the gate record (`docs/_evidence/memory-bench/218.2/gates/owner-gate-replay.json`) must be approved by the owner, carry exactly `REPLAY_RULES` and their hash, the frozen criteria hash and the fixture hash; once `replay-baseline.json` exists, a different rules hash is refused. Tokens come from the wire proxy's usage log (by model); the per-model input ceiling is checked before each request; rows are checkpointed under `.cache/memory-bench/218.2/replay/`. `--only stm` is the only tier (`wm` is refused by name since plan 218.4); `--label task2` and `--label task4` also print `decideTask2` / `decideTask4` against the baseline. `--state-key <16 hex>` resumes a named run's checkpoints and wire log when the product fingerprint has moved since it started (edits elsewhere in the tree); the report records `stateKey` with the resumed and current keys. Once `record_event` offers the fields, the scripted STM worker sets `status` on checks and outcomes and `resolves` on a passed outcome (the recent errors); it leaves `corrects` and `durable` unset. `--label after` (plan 218.2 Task 9) also writes `paired`: `pairReplays` (`score.mjs`) against the baseline, which refuses a different fixture, model set, rules hash or a one-tier run, and gives both product hashes and `{ before, after, delta }` per model for the STM rows and usage. The 218.2 replay gate pins the fixture hash it ran on, so a new live replay needs a new gate. `--pair <report>` writes the same reading into a finished report. |

```sh
timeout 300 bun scripts/memory-bench/worker-replay/run.mjs --offline
timeout 7200 bun scripts/memory-bench/worker-replay/run.mjs --gate docs/_evidence/memory-bench/218.2/gates/owner-gate-replay.json --out docs/_evidence/memory-bench/218.2/replay-baseline.json
timeout 7200 bun scripts/memory-bench/worker-replay/run.mjs --gate docs/_evidence/memory-bench/218.2/gates/owner-gate-replay.json --only stm --label task2 --out docs/_evidence/memory-bench/218.2/replay-task2.json
timeout 50400 bun scripts/memory-bench/worker-replay/run.mjs --gate docs/_evidence/memory-bench/218.2/gates/owner-gate-replay.json --label after --out docs/_evidence/memory-bench/218.2/replay-after.json
```

The offline counts check the pipeline and are not measurements.

### Session-Bench (plan 218.3 Tasks 9-12)

Session-Bench is the benchmark for the session tiers. Each session runs 8 to 14 tool-using tasks in one session. The
session follows a scope document, and the context outgrows a 32K window at least four times. Later tasks depend on
earlier work that has left the window. The methodology, the dependency classes (`D1` to `D4`, `C`), the guardrails (G1
to G10) and the limits are in [`session-bench/README.md`](session-bench/README.md).

| File | Role |
| --- | --- |
| `session-bench/env/workspace.mjs` | A deterministic simulated workspace: files, tickets, channels, config and rule checks, with 13 tools and a per-task call log. |
| `session-bench/templates/` | Three template families, and the builder that turns a seed and an id into one session. |
| `session-bench/checks.mjs` | The state checks. v2 (plan 218.3 Task 11) compares scalars by their string form, because the tools accept strings. v3 (Task 12): the D4 check requires the new value only, and the D3 check fails when one of the feature's look-alike flags is also on. |
| `session-bench/agents.mjs` | The scripted oracle and amnesic agents, and the re-derivation count. |
| `session-bench/generate.mjs` | The generator. It writes `work-outcome-session-bench.json` (v3; v1's seed and ids; v3 adds two look-alike flags per feature, so the sessions hash moved): the seed, `templateHash`, `sessionsHash`, `scopesHash`, the label-blind 12/4/4 draw per family and `idsHash`. `--check` regenerates the file byte for byte. |
| `session-bench/score.mjs` | The blind scorer and the pre-registered `ANALYSIS`. |
| `session-bench/guardrails.mjs` | G1 to G10, checked before any paid call. |
| `session-bench/arms/prism.mjs` | Every arm's configuration: the decision arms `memory-off-llm` and `STM-only`, the side arms, and the calibration arms `oracle-context` and `amnesic`. `STM+WM` is retired (`RETIRED_ARMS`; building it throws `SessionBenchArmRetired`). `FROZEN_ARMS` (`arms/frozen-218.3.json`) holds the arms as plan 218.3 pinned them, `STM+WM` included, for the frozen rules and the gate's `sessionBench` pins. |
| `session-bench/arms/references.mjs` | The side arms `claude-code-prompt` and `codex-prompt`: Prism's LLM compaction with a production summary prompt, read from the pinned Compact-Bench checkout and checked by hash. |
| `session-bench/arms/third-party.mjs` | The third-party candidates and why each is included or not; the side arm `mem0` (Mem0 3.3.1 at its documented defaults, installed into the cache from `arms/lock/mem0/`, its model and embedding calls metered through a local endpoint); the screen's embedder (BGE-M3 FP16 on llama.cpp `llama-server` with Vulkan on the GPU, built into the cache at pinned tags, model checked by sha256; a recorded G10 deviation). |
| `session-bench/arms/pins.mjs` | The gate record's `sessionBench` section, computed from the code and the frozen 218.3 arms. |
| `session-bench/run.mjs` | The runner. A harness wrapper enforces the window W and meters every call. `--live` hands over to `live.mjs`. |
| `session-bench/live.mjs` | The live runner (plan 218.3 Task 11): the test run's pre-registered rule (frozen at v2), the gate check, checkpointed (arm, session) jobs on the LOCA-Bench pilot's pool, quota waits inside the request, the token ceiling, check-ins, the live guardrails and the screen's size. A rule names its own gate section, evidence path and embedder, so Task 12's screen runs on it. |
| `session-bench/screen.mjs` | The decision screen (plan 218.3 Task 12): its rule (`sessionBenchScreen` in gate M-2's record), the dev-only refusal, and the pre-registered verdict (STM ships, WM's policy, side-arm findings, detectable effect). Its own entry point. Frozen since plan 218.4: the rule and verdict re-read the evidence, and `--live` is refused (`assertRunnableRule`), as is Task 11's test rule. |

Criteria amendment 10 added the `session-bench` fixture to the index, unhashed. Amendment 11 (plan 218.3 Task 12,
owner decision `sessionBenchRows`) hashes it and adds rows M6 (`WM` vs `STM-only`) and M7 (`STM-only` vs
`memory-off-llm`) under gate M-2; S3's held-out reading is Session-Bench `heldout-a`. Amendment 12 (plan 218.4) drops M1–M7 and
gate M-2 with working memory.

The screen's live runner (plan 218.3 Task 12, rule `a1c6df8d…`) adds:
- **Seven arms:** the six decision and side arms plus `memory-off-drop`, which is `memory-off-llm`'s cut with the dropped messages replaced by one fixed line: no summary, no STM, no WM.
- **Memory workers on their own model.** The rule's `worker` is `opencode-go/muse-spark-1.3-contributor`. A worker call that sets no reasoning effort of its own gets the rule's effort (`workerReasoningEffort: low`). With `workerOutput: "window"`, a worker call may write what W leaves after its input.
- **Worker faults are never rows.** A job is a `SessionBenchWorkerFault` if any memory-worker call failed after every retry and wait (`meter.workerErrors`, with its error kinds on the fault line), or if any STM batch was recorded without the model (`meter.stmFallbacks`). Such a job leaves no row and runs again. Its third fault stops the run for the owner.
  - A worker call that the session aborted at close is counted as `meter.workerAborts` and is not a fault. That is a background pass still in flight after the last task.
- **A provider usage-limit answer stops the run** (exit 3). That is a 402, 403 or 429 naming a usage, credit or quota limit. Every later request of the job fails at once.
- **Diagnostics only:** `runArmSession({ inspect })` and `runLiveJob({ inspect, wrapProviders })` hand a replay the session store and the providers, for a scratchpad diagnostic that reads the ledger. A screen run never sets them.

The screen's result is in `docs/_evidence/memory-bench/218/README.md`.

```sh
timeout 600  bun scripts/memory-bench/session-bench/generate.mjs --check
timeout 1800 bun scripts/memory-bench/session-bench/guardrails.mjs
timeout 1800 bun scripts/memory-bench/session-bench/run.mjs --offline
timeout 900  bun test --timeout=0 scripts/memory-bench/session-bench
timeout 3000 bun scripts/memory-bench/session-bench/arms/third-party.mjs --install-embedder   # the screen's BGE-M3 (llama.cpp/Vulkan)
timeout 60   bun scripts/memory-bench/session-bench/screen.mjs --rule                        # the screen's rule and hash
# paid, on the owner's word, as a systemd --user unit:
bun scripts/memory-bench/session-bench/screen.mjs --live [--status | --report | --pause | --resume]
```

### Session-Bench Long (plan 218.5 Tasks 2, 4, 5 and 6)

Session-Bench Long is the long-session variant that decides working memory. Each session runs 100 tool-using tasks in
four phases of 25, each with its own scope, at a 32K window. It builds on Session-Bench v3's workspace, families and
checks by import and never edits them, so v3's pins do not move. Dependents sit in two pre-registered distance buckets:
`before` task 39 (before STM's pool overflows in the densest measured session) and `after` task 63 (after the mean
overflow task plus 10). It adds ship-day chains of 2 or 3 changes, standing rules checked several times, and a revoked
rule scored jointly (`D2R`). The methodology, the size rules and the limits are in
[`session-bench-long/README.md`](session-bench-long/README.md).

**Result (plan 218.5 Task 8, 2026-11-29).** Benchmark version 3 (150 tasks; `after` scored past STM-only's measured pool
overflow plus 10). WM dropped on the owner's call before the run. The dev run (rule `bf61d430`, 12 sessions) kept
STM-only as the reference with `relevance` eviction. The held-out run (rule `1651acc7`, 12 `heldout-a` sessions, read
once): STM-only beats `memory-off-llm` (`after` +62.8 points [54.0, 71.2]) and `mem0` (+51.7 [40.8, 62.4]), Holm-adjusted,
`C-stable` within ±0.6 points; 1.12× and 1.20× their tokens per passed task. Evidence:
`docs/_evidence/memory-bench/218.5/session-bench-long-heldout.json`.

| File | Role |
| --- | --- |
| `session-bench-long/pressure.mjs` | The design review (Task 2): STM's measured pressure per task, the task at which the pool overflows, the worst request after a compaction, and so the artifact range and the buckets. |
| `session-bench-long/build.mjs` | The builder: one 100-task session from a seed and an id, with v3's four jobs at 6,000 to 9,000-token artifacts. |
| `session-bench-long/checks.mjs` | v3's check kinds plus `created-ticket-labels`, the joint revoke check; rows carry the dependent's bucket. |
| `session-bench-long/agents.mjs` | The scripted oracle and amnesic agents over the long bench's checks. |
| `session-bench-long/generate.mjs` | The generator. It writes `work-outcome-session-bench-long.json`: the seed, `templateHash`, `sessionsHash`, `scopesHash`, the label-blind 4/4/4 draw per family and `idsHash`. It refuses a session that breaks a size rule or leaks an answer. `--check` regenerates the file byte for byte. |
| `session-bench-long/arms.mjs` | The arms: the decision arms `memory-off-llm`, `mem0`, `STM-only` and `STM-only-protect`, and the `amnesic` and `oracle-notes` calibration arms. The WM arms (`LONG_RETIRED_ARMS`) are refused (`SessionBenchArmRetired`, plan 218.4). |
| `session-bench-long/run.mjs` | The runner (Task 5), extending v3's by import: phase scopes, `oracle-notes`, the offline mocks (the STM worker records at Task 2's rates), per-task instrumentation and `--jobs`. |
| `session-bench-long/instrument.mjs` | Per-task counts read from the session store: the block, the pool, records left out by relevance, Rehearsal drops; per dependent, whether its sources' records were in the block. Counts and record ids only. |
| `session-bench-long/guardrails.mjs` | G1–G10 over the long bench, plus G11 (the pool overflows before the first `after` dependent, offline); `--live` checks a live report. |
| `session-bench-long/score.mjs` | The pre-registered analysis (`ANALYSIS_LONG`, G8) and the verdict (`longVerdict`): the STM reference, then the owner's WM drop (recorded, 2026-11-27), the reference against each baseline (Holm), and the STM-at-length finding. |
| `session-bench-long/live.mjs` | The frozen rules (`SESSION_BENCH_LONG_RULE`, and `SESSION_BENCH_LONG_HELDOUT_RULE` with `--heldout`; `--rule`, `--write-gate`) and the live runner (`--live [--pilot]`, `--status`, `--report`, `--pause`, `--resume`); refuses a rule hash the gate does not approve. |

```sh
timeout 600  bun scripts/memory-bench/session-bench-long/generate.mjs --check
timeout 1800 bun scripts/memory-bench/session-bench-long/guardrails.mjs
timeout 1800 bun scripts/memory-bench/session-bench-long/run.mjs --offline --jobs 6
timeout 900  bun test --timeout=0 scripts/memory-bench/session-bench-long
```

## Measurement repair protocol

New runs use `product-phases-delivery-v3`; old answer/reuse fingerprints are incompatible. The owner-closed 23-cell screen stays closed, and its report bytes and scores remain historical evidence.

MemoryAgentBench is explicitly a `fact-list` source. Product-ingestion arms write each original source line as a distinct typed `fact` through `createLongTermMemory().remember`, preserving source ids, order and synthetic `tRef` dates, with deterministic ids and no model call, extraction or fabricated assistant replies. Its recorded ingestion is `product-source-facts-v1`, and its resolved injection kinds explicitly include facts. This corpus adapter is an override of the conversational preset, so its future results cannot be presented as an unchanged exchange-only preset. Trust refusals are counted. Conversation archives continue to require completed user/assistant pairs; an unsupported user-only corpus or unexplained empty archive stops before answering and is never scored as 0% quality.

Ingestion reports record source-message counts, eligible exchanges or imported facts, refusals, unpaired messages and actual persisted source coverage. Product snapshots retain `ingest-report.json` and the note-to-round index. Missing proof, changed source identity or changed persisted coverage refuses reuse.

Evidence accounting maps message annotations to round ids for every suite, including LoCoMo. Unresolved annotations make completeness/fine rates unavailable. The private observer records ranked valid candidates before top-k/budget selection, separately from returned ids. Public candidate counts include direct reads; selected counts include only ids actually present in a model request. `memory.read` works by id or a complete indexed OKF note path; directory listings are not evidence. Non-fabric candidate observations are unavailable. These metrics measure **round presence**, not survival of every labelled sentence inside an excerpt. Exact private requests permit that finer audit. Failed retry attempts remain in the trace but do not credit the final attempt's evidence. Explicit and automatic recall calls are reported separately.

Every answer in `--phase all` or `--phase answer` is cached **before judging**, with a verdict-free checkpoint. A judge failure preserves it, and `--phase all --resume <report>` scores a pending conversational answer without regenerating it. Coding tasks retain their existing workspace-based regeneration/grading path. Run-limit answers retain their disposition. Failed answer attempts retain a separate diagnostic key. Private cache entries contain answers, query/options/ranks, tool-call ids and arguments, tool results/excerpts, exact agent provider-view messages/context and retry-attempt ids. Files are atomically replaced with mode `0600` under the gitignored answer cache (default `.cache/memory-bench/answers`); this adds local disk writes and can retain a full context per turn, but no model requests. Public JSON/Markdown contains keys, ids, hashes and counts, never these texts. Keep `--answers-dir` private and outside committed evidence.

The offline regressions are `timeout 90 bun test scripts/memory-bench/measurement-repairs.test.mjs`. Repaired evidence does not retroactively change historical scores or authorize a new live campaign.

## Offline memory-prefix probe (plan 202 Task 4.11)

```sh
timeout 120 bun scripts/memory-bench/prefix-probe.mjs --out docs/_evidence/memory-bench/202/cache-stability/offline-baseline.json
timeout 120 bun test scripts/memory-bench/prefix-probe.test.mjs
```

Runs seven ten-turn sessions through `createAgent`, `mockProvider`, real fabric tools,
background consolidation and disposable SQLite stores. A second connection exercises writes
and forgetting outside the package's in-process caches. A further four sessions measure the
private tail-map size after close and force passive delivery with core disabled. Reports contain
hashes, counts, request/turn indices and verdicts only. Temporary stores are removed in `finally`;
the probe reads no credentials and blocks `fetch`.

Run it in a fresh Bun process. Process-local loader observation exposes the existing tail map
without changing its entries; fixed clock/nonce inputs make actual context hashes repeatable.
Package files remain untouched. `writes` names the intervening settled write paths and explicit
tool/external operations; a completed lifecycle task can be a no-op. A changed cache key does
not necessarily produce different prefix bytes (promoted candidates, for example, stay out of core).

Exact token counts are optional: set `PRISM_PREFIX_PROBE_PYTHON` to an existing Python executable
with Hugging Face `tokenizers`, and `PRISM_PREFIX_PROBE_TOKENIZER` to an already cached
`tokenizer.json`. Nothing is downloaded or installed. Evidence records the tokenizer SHA-256,
library version and actual encoded system-plus-tools sizes before/after removing id enums.
Without these variables, `encodedTokens` is null; the separately labelled chars/4 estimates
must not decide a provider's cache threshold. These are JSON projection counts, excluding a
vendor's chat template. The payload's `sha256` hashes compact JSON with that field omitted;
the evidence README also pins the pretty-printed file's SHA-256.

See [baseline findings](../../docs/_evidence/memory-bench/202/cache-stability/README.md).
This command measures existing behavior; it does not enable a campaign or repair caching.

## Product freeze (plan 223 Task 1)

The freeze pins the product that gate A reads, and lists everything in it. It is taken after the paired development
check (gate A-dev), on the same product.

```sh
timeout 600 bun scripts/memory-bench/audit/readiness.mjs --freeze [--out docs/_evidence/memory-bench/223/freeze/record.json]
```

The command makes no model call. It either writes the record or prints every blocker, writes nothing and exits 1. So it
is also the way to see what is still open.

**Hash.** `frozenProductFingerprint()` in `product-fingerprint.mjs` covers `packages/memory/system/src`,
`packages/memory/core/src`, the kernel `src` and `packages/knowledge/wiki/src`, without test files. The older hashes keep
their paths, because recorded evidence pins them. The record holds all of them for the same tree.

**Sources.** `audit/freeze-sources.json` is the one hand-written table: a label and a path per plan change, gate verdict,
lever and removal, plus the owner's open questions (`ownerItems`). It never holds a hash; the command computes each
one. To close an owner question, fill in `answer` (the owner's words), `by` and `decidedAt`.

| Blocker | What it means |
| --- | --- |
| `tree-dirty:<n>` | Files differ from the commit. The record's own file does not count |
| `frozen-paths-hold-ignored-files:<n>` | A git-ignored file would be in the hash and in no commit |
| `cache-stability-*` | The pin in the next section does not name this product |
| `freeze-prefix-suite-failed` | The prefix suite failed. It adds the session tiers' `prefix-stability.test.ts` to that pin's two files |
| `freeze-source-missing`, `freeze-source-value-missing` | A listed file, or a value read from it, is gone |
| `freeze-plan-unlisted`, `freeze-gate-unlisted` | A plan from 216 to 223, or a development gate, has no table row |
| `freeze-defaults-file-stale` | `defaults.json` differs from what the code resolves |
| `memory-model-criteria-invalid`, `slimmed-*` | The criteria file, or plan 210's record, fails its own check |
| `owner-decision-open:<id>` | An `ownerItems` row has no answer, or a `laterGates` verdict says "to the owner" with no later row that cites the owner's decision with its date, as `(owner, 2026-12-27)` |
| `freeze-verdicts-unlisted` | A gate's `verdicts*.json` under `memory-model/` has no table row |
| `freeze-source-ignored:<path>` | Git ignores a cited file, so no commit holds it |
| `freeze-out-*` | `--out` is inside a hashed path, or names a file that is not a freeze record |
| `a-dev-report-missing`, `-of-another-product`, `-not-accepted` | See the report below |

**A-dev report.** The table's `aDevReport` names the file. The freeze reads `frozenProductHash` (must equal the tree's),
`verdict` (`pass`, or anything else with `ownerAcceptance: { by, at, text }`) and, when present, `arms`. The margin,
models and arms are the owner's decisions and live in that report, not in this code.

**Gates A-dev and A.** `assertFreezePin(manifest, { gate })` replaces `assertCacheStabilityPin` for these two, which
refuses any manifest that names the whole product. The manifest carries `frozenProductHash`. Gate A's also carries
`freezeRecordSha256`. Gate A-dev calls it before any paid job; gate A does not exist yet.

## Cache-stability pin, equivalence and cache probe (plan 202 Task 4.15)

Three offline pieces and one live, informational one make the cache-stable product (Tasks 4.11-4.14) a
precondition of every further paid run.

```sh
# Equivalence attestation: the same answer paths on a pre-change worktree and on this tree, twice each.
git worktree add --detach .cache/memory-bench/202/cache-stability-base <pre-change commit>
timeout 600 bun scripts/memory-bench/prefix-probe.mjs --equivalence --base .cache/memory-bench/202/cache-stability-base \
  --out docs/_evidence/memory-bench/202/cache-stability/equivalence.json [--keep-text <private dir>]
# Pin: run the 4.12-4.14 prefix suite and bind it, with the equivalence file, to the current product hash.
timeout 900 bun scripts/memory-bench/audit/readiness.mjs --cache-stability
# Live, informational; only under gate 2 (once per development-screen answer route) or gate 3 (once per acceptance route).
timeout 900 bun scripts/memory-bench/cache-probe.mjs --model <provider/model> --turns 12 \
  --out docs/_evidence/memory-bench/202/<campaign evidence>/cache-probe.<route>.json
```

**Equivalence.** `--equivalence` replays every synthetic-fixture question on the `preset-r1` (`fabric-x-tools`)
and `passive-only` (`fabric-x`) answer paths with a mock provider and hashes every answer-phase provider request.
`equivalence-preload.mjs` pins kernel-minted ids and the clock so two captures are byte-identical; each tree is
captured twice and the run refuses if either tree differs from itself. `--base` must be a separate git worktree:
the command gives it its own `node_modules` (relative workspace links, so it never resolves the base's packages
through this tree) and overlays this tree's `scripts/memory-bench`, so only the product differs; the file records
both harness hashes and refuses unequal ones. Per request it hashes the system messages, tools, context, transcript
and tail separately, and records where the tail sits, so a differing request names the layer that moved. If every
request is identical the 23-cell screen stays the comparison base. If any differs, the file lists the differing
arms in `rerunArms` with `mergeWithPreChangeCells: false`: those cells are rerun under gate 2 with their budget
stated there and are never mixed with pre-change cells. `--keep-text` writes the request text to a private
directory for diagnosis; the report itself holds hashes and counts only.

**A base from before a package move** (plan 216 Task 8). This harness imports `@arnilo/prism-memory-system`, which a
tree from before plan 216 Task 4 lacks, so `--base-harness own` runs the base on its own committed harness and its own
install (`bun install --frozen-lockfile` in the worktree first; a locally edited base harness is refused). The file
then records `harness: "per-tree"`, both harness hashes and each tree's own product paths. `preservation.mjs` builds
the plan 216 behaviour-preservation record on top of it: the session-tier replay (`session-replay.mjs`, same script on
both products), the answer paths compared again with the tool schemas and the system tool catalogue taken out (naming
the tools that differ), the prefix-probe report shape, the plan 210 golden's re-pin chain and the C-1 dry run
(`dryRunC1Manifest`: every job's arm config and historical variants resolved against the current paths).

```sh
git worktree add --detach .cache/memory-bench/216/om-before 37ee1a24
(cd .cache/memory-bench/216/om-before && timeout 300 bun install --frozen-lockfile)
timeout 600 bun scripts/memory-bench/prefix-probe.mjs --equivalence --base .cache/memory-bench/216/om-before --base-harness own \
  --out docs/_evidence/memory-bench/216/equivalence.json
timeout 900 bun scripts/memory-bench/preservation.mjs --base .cache/memory-bench/216/om-before \
  --equivalence docs/_evidence/memory-bench/216/equivalence.json --out docs/_evidence/memory-bench/216/preservation.json
```

**Pin.** `readiness.mjs --cache-stability` runs `prefix-stability.test.ts` and `prefix-probe.test.mjs` and writes
`cache-stability/record.json`: the suite result (the named 4.12-4.14 tests in `CACHE_STABILITY_TESTS` must be among the passing ones),
the fabric product hash (`PREFIX_PRODUCT_PATHS`, the hash every manifest carries) and the SHA-256 of
`equivalence.json`. `runCampaign` calls `assertCacheStabilityPin(manifest)` right after the manifest is built, so a
campaign of any mode is refused with a named blocker (`cache-stability-record-missing`, `-suite-failed`,
`-product-changed`, `-equivalence-missing`, `-manifest-unpinned`) when the product changed after the record, the
equivalence file was edited, or a manifest carries another product hash. Re-run both commands after any change to
`packages/memory/system/src/ltm`.

**Cache probe.** One scripted 12-turn `conversational` session through the wire proxy on one route, at most 12
wire attempts (the bound is enforced in the fetch hook, retries included). A second memory instance over the same
SQLite store makes an additive insert before turn 4 (the cache must survive it) and a forget of the core note before
turn 9 (the one request that may miss). The writes are host-side because a live model cannot be scripted to call the
tools; that is also the cross-process case Task 4.14 revalidates. Per request it reports `inputTokens`,
`cacheReadTokens`, `cacheWriteTokens`, the cache-read share and the cacheable-prefix share (bytes the request body
shares with the previous one). `status` is `as-expected` when every request after the first reads from the cache
except the forget request, which should read less than its predecessor. The campaign summary lists any
`cache-probe.*.json` in its evidence directory under `cacheStability` with `informational: true`; it is never a
criterion. Fixture text only; the report holds numbers and body hashes.

**Write-side accounting.** The wire proxy logs the affinity key a route sent (`x-session-id`, `session_id`,
`x-client-request-id`, `x-opencode-session` or `prompt_cache_key`). `roleUsage` moves product exchanges whose key
starts with the extractor's `prism-fabric-extract` into a separate `product-extract` role, so the screens report the
extractor's `cacheReadTokens` apart from answers. The registered cost criterion still counts every product-side
call: `productMeasurementVerdict` adds `product-extract` to `product`. `robustness-criteria.json` and its hash are
unchanged; a test pins the hash.

## Pinned data and draw

`datasets.mjs` records immutable revisions, byte sizes, SHA-256 hashes, license
names and source URLs. Files download into
`${PRISM_CACHE_DIR:-~/.cache/prism}/memory-bench/`. Both downloaded and cached bytes
are verified before parsing; a mismatch raises `MemoryBenchDatasetError` and
requires explicitly removing the corrupt file. Each cache file has a license
notice sidecar. Dataset contents are never vendored.

- LongMemEval-S cleaned: MIT, 500 questions. Base: ten ordinary questions of each
  of its six types, excluding `_abs` ids, plus ten abstentions: **70 questions**.
  `--subset targeted --ability knowledge-update` draws thirty of that type,
  including its ten base ids. All six targeted sets are recorded in `subsets.json`.
- LoCoMo: **CC BY-NC 4.0**, noncommercial use only. All **386 QA** from the seeded
  conversations `conv-47` and `conv-49`, with all five QA categories. Its
  `adversarial_answer` is a distractor, not the gold answer.
- MemoryAgentBench Conflict_Resolution: MIT, eight context rows. Forty fixed
  `(row, question-index)` pairs, twenty from each single-/multi-hop stratum.
  Decoded source names are `factconsolidation_sh_*` and `factconsolidation_mh_*`;
  rows retain their different context sizes. Each ordered fact line is an
  incremental ingestion unit. Dates are explicitly synthetic, starting at
  2000-01-01 UTC and advancing a minute per line.

`subsets.json` records the seed and ids. Ranking is ascending SHA-256 of seed,
colon, and id. MAB ids for the draw use the Python tuple spelling `(row, index)`.
`--subset all` bypasses the release draw. It can cost substantially more.
`--max-questions N` is an explicitly partial diagnostic, never a full baseline.

## Robustness suite and frozen partitions (plan 202 Task 2)

`robustness-criteria.json` holds the pre-registered definitions of **better than
full context** and **robust**, the owner decisions, and the suite list. Every later
report and campaign manifest pins `criteriaHash` (SHA-256 of the canonical JSON), so
no campaign can be scored against a changed definition.

Pinned suites (all pins are URL + byte size + SHA-256 + licence, verified
2026-10-27):

| Suite | Source | Licence | Role |
| --- | --- | --- | --- |
| `longmemeval-m` | `xiaowu0162/longmemeval-cleaned@98d7416c`, 2,737,100,077 bytes | MIT | beyond-window |
| `beam-100k` / `beam-500k` / `beam-1m` | `Mohammadta/BEAM@3205395e` | CC BY-SA 4.0 | in-window / optional / beyond-window |
| `beam-10m` | `Mohammadta/BEAM-10M@9b209619`, two parquet parts | CC BY-SA 4.0 | optional, not drawn |
| `locomo` | already pinned | CC BY-NC 4.0 | in-window, noncommercial accepted |
| `memoryagentbench-cr` | already pinned | MIT | in-window |
| `memorycode` | `CohereLabsCommunity/memorycode@32d888b1` | Apache-2.0 | coding, latest instruction |
| `coding-longitudinal` | project-owned generator, 12 personas | none | coding lifecycle |
| `vibemembench`, `dreambench-swe` | already pinned | Apache-2.0 | coding, licence-gated |

`statemembench` is **unavailable** (no released dataset or code as of 2026-10-27);
state tracking is mapped to `memoryagentbench-cr`, LongMemEval-M knowledge-update and
BEAM-1M contradiction_resolution.

BEAM normalization `beam-source-annotations-v1` preserves each message's original
`sourceId` alongside its normalized id. Question-only `sourceAnnotations` retain
`source_chat_ids` (lists or keyed groups), validated mappings and rubrics for
private grading diagnostics. A missing or ambiguous id stays unresolved; mapping
never guesses a message position or crosses a plan. Resolved ids enter the existing
`evidence` path and are graded as rounds. Annotated BEAM evidence does not fall
back to answer-text matches; incomplete annotations cannot claim all required
evidence was retrieved. Gold metadata never enters ingestion, retrieval queries,
or product-arm prompts.

BEAM reports pin the normalization version and adapter source hash in both resume
and reuse fingerprints. Pre-annotation checkpoints must be rerun under this protocol.
The original seven exploratory cells are preserved byte-for-byte with their
manifest, summaries, hashes and protocol provenance in
[`exploratory-original-2026-10-28`](../../docs/_evidence/memory-bench/202/exploratory-original-2026-10-28/PROVENANCE.md).
They remain exploratory evidence and cannot support corrected-protocol acceptance
or final lever decisions. The text-free development annotation inventory is
[`beam-source-inventory.json`](../../docs/_evidence/memory-bench/202/beam-source-inventory.json).

Each drawn suite has `robustness-<suite>.json` holding three disjoint, stratified
partitions: `dev`, `heldout-a` and `heldout-b`. The draw reads ids and ability labels
only and orders ids by `SHA-256("prism-202-memory-bench-<suite>:" + id)`. Every
ability, including abstention and preference, has items in both held-out partitions.
`heldout-b` exists only for the single remediation round after a Task 18 miss.
The diagnostic entry points refuse `heldout-a`/`heldout-b`, and `selectQuestions`
fails closed on an id the dataset does not contain.

LongMemEval-M keeps LongMemEval-S's question ids and ability labels and only extends
the haystack, so its draw is taken from the pinned S ids without downloading 2.7 GB.
When the M file is cached, `verifyLongMemEvalMItems` re-checks every id and ability
before a run. LongMemEval-S is development-only from now on.

Render a draw (reads only `id` and `ability`):

```sh
timeout 900 bun scripts/memory-bench/robustness-draw.mjs              # all downloadable suites
timeout 1800 bun test scripts/memory-bench/robustness.test.mjs        # frozen-draw and criteria checks
timeout 900 bun scripts/memory-bench/run.mjs --suite beam-100k --subset dev --config preset-r1 ...
```

A larger JSON array is read incrementally (`parseJsonArrayIncremental`), so
LongMemEval-M never goes through `JSON.parse` on the whole file. Parquet decoding
still needs benchmark-only `pyarrow==23.0.1` (`PRISM_MEMORY_BENCH_PYTHON`); the
buffer and timeout now cover the 1M/10M tracks.

## Measurement (plan 202 Task 3)

A scored live arm needs a judge panel, not one judge: `--judges <ref>,<ref>[,<ref>]`
with at least two **model families** (family is read from the model name, so two
resellers of one family do not count) and never the answer model. Verdicts are
combined by majority; a tie is incorrect. Every result keeps its per-judge verdicts
(`judgeVerdicts`), and `summarize` reports per-judge agreement and pairwise
Cohen's κ plus Fleiss' κ for three or more judges. `compareJudges(a, b)` reports the
paired arm difference under each judge separately (ids both arms and that judge
scored), so the panel's majority is never the only view.

Human calibration is a separate, local artifact. Build a balanced 150-item review
page, label it in a browser, then derive the audit:

```sh
timeout 600 bun scripts/memory-bench/audit/build.mjs --report <answer-phase report> --out .cache/memory-bench/audit/run1
# open review.html, label every item, download judge-audit-labels.json
timeout 600 bun scripts/memory-bench/audit/calibrate.mjs --report <scored report> --labels judge-audit-labels.json --output .cache/memory-bench/judge-audit.json
timeout 7200 bun scripts/memory-bench/run.mjs --suite beam-100k --subset dev --config fabric-x --judges hyper/qwen3.7-plus,opencode-go/mimo-v2.5 --judge-audit .cache/memory-bench/judge-audit.json ...
```

The review page and the answer cache hold text; the labels file holds ids and
verdicts only, `--judge-audit` drops every judge below κ 0.8, and fewer than two
remaining judges fails the run. The owner still has to label the 150 items; until
that audit exists, a live report records `judgeCalibration: null` and must not be
used for the BFC gate. The owner waived the human labels for plan 202 (2026-10-27):
baseline reports keep `judgeCalibration: null`, and any BFC claim is labelled
**not human-calibrated**. An optional third-model proxy may label the same 150 ids,
but it is not human κ.

### Development baseline (plan 202 Task 4)

**Muse Contributor continuation (owner decision 2026-10-29):** the owner authorized
`commandcode/meta/muse-spark-1.3-contributor` for Task 4. The separately frozen
`--readiness-v5` pilot uses the same ten development ids, 52 dispositions, judges,
8192-token output cap and eight-turn stop as v4. Existing v4 and broad Lightning
results remain intact. Run `PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python3
timeout 60 bun scripts/memory-bench/audit/pilot.mjs --readiness-v5 --freeze`, then
`PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python3 timeout 14400 bun
scripts/memory-bench/audit/pilot.mjs --readiness-v5 --answers-only`.
Answers are retained privately and the existing free panel scores those same
checkpoints with `--score-only`; no judge calls occur in the answer phase.
The completed v5 answers use the exact scoring scripts preserved at
`.cache/memory-bench/frozen-muse-v5`. After successful original-panel admission,
score from that directory with
`PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python3 timeout 14400 bun scripts/memory-bench/audit/pilot.mjs --readiness-v5 --score-only`.
Its shared SDK/product and copied harness must pass the original hashes; no
source-pin exception or answer regeneration is allowed. Keep this snapshot and
the original cache/journal intact while scoring is pending.
The declaration holds one reservation across phases, caps execution at four
active hours, allows 24 elapsed hours to cover the observed daily reset, and
retains the 300-call / 50M-input / 1M-output bounds. At the checked official rates
($0.10 input / $0.20 output / $0.002 cache-read per million), the uncached
input/output ceiling is $5.20; measured costs use reported cache usage.
This authorizes only the named paid answer route, with the existing free judges;
no other paid model or fallback is selected. Passing answer generation alone does
not establish broad readiness, scored baseline completion or a lever verdict.

**Task 4.8 readiness:** the authoritative verdict is
[`readiness.json`](../../docs/_evidence/memory-bench/202/readiness.json).
Recheck with `timeout 180 bun scripts/memory-bench/audit/readiness.mjs`.
The gate now requires a fresh accounted Muse pilot, successful authorized model/tool and
judge-control probes, unexpired operational evidence, source-matched green
checks, and a bounded frozen manifest. `campaign.mjs --baseline-202
--parallel-arms 1` loads that manifest and refuses missing/stale evidence.
It uses a separate journal, retains historical reservation debt, applies each
job's wall cap, and stops on unavailable quota without assuming a future reset.

The selected answer routes are paid Command Code `meta/muse-spark-1.3-contributor`, plus
OpenRouter `nvidia/nemotron-3.5-lightning:free` and
`nvidia/nemotron-3-ultra-550b-a55b:free`. Judges are OpenRouter Dots Note Preview
and Cohere North Mini Code, both `:free`. All arms use temperature zero, 8192
output tokens, provider-default reasoning and the unchanged eight-turn stop.
Injection-utility annotation calls are off for this development screen, matching
the pilot; source-id evidence attribution remains on. Task 18 keeps its own
frozen annotation requirement.
Only the named Muse route may be paid. Its `--bounded-wire` flag enforces the
same per-physical-request context/output reservations as free routes, retaining
unknown usage. `--free-only` still refuses unknown/paid routes for the other models, and
`--max-output-tokens 8192` pins the answer cap in run/checkpoint identity.
Muse uses Responses. The new `.cache/memory-bench/202-muse-baseline/journal.json`
carries the original campaign's spend once, plus the new pilot charge. Four
byte-pinned completed Lightning cells are retained without new reservations;
the interrupted lexical cell resumes its 25 saved results and charges only new
reported usage. Old report paths are never overwritten: new reports go under
`docs/_evidence/memory-bench/202/baseline/muse-campaign/`. Aggregation follows the
selected manifest and journal, excluding unrelated historical directory entries.
Retention verifies the original shared product/proxy identity, frozen draws,
grading/pairing rules, unchanged analysis function bodies/dependencies, generation,
input caps and report bytes. An orchestration hash change does not authorize
changing a statistical rule or reusing a different cell.
Beam
passes native tool follow-ups on Chat after the reasoning-replay fix, but still
rejects imported assistant history without nonempty reasoning traces; that
upstream limitation excludes it from this raw-history baseline. The local wire proxy disables Bun's ten-second idle cutoff; caller/run deadlines still apply. Wire accounting
reads Responses terminal usage and logs failed transports. Admission includes
in-flight allocations; unknown calls keep their full declared context/output
bounds rather than freeing budget from missing measurements.

Freeze a separate replacement pilot with `timeout 180 env
PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python bun
scripts/memory-bench/audit/pilot.mjs --readiness-v3 --freeze`, then run it with
`timeout 14500 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python
bun scripts/memory-bench/audit/pilot.mjs --readiness-v3 --answers-only`.
Score only those checkpoints with the same command and `--score-only` after
free admission is verified. Both phases retain one journal attempt/reservation;
scoring refuses missing answers and subtracts all prior calls, tokens and active
wall time. The v3 declaration is eight hours overall including the announced
quota wait and four active execution hours; the earlier four-hour attempts
remain unchanged.
Its 52 dispositions, 300-attempt / 50M-input / 1M-output / declared wall-time limits,
private checkpoints and free-only configuration are fixed before calls. No old
answer/score is reused. The original pilot's missing usage, reservation debt and
elapsed overrun remain historical deviations; no refund or retrospective pass.
All seven historical broad cells still require rerunning. Broad Task 4 stays
unchecked until the entire baseline and lever report finish. No BFC/Robust,
acceptance, small-model or default claim follows from these readiness checks.
The historical configuration and quota notes below are retained for provenance;
readiness supersedes their estimates and resume instructions.


Task 4.6 registers paired reporting and prospective sizing in
[`paired-analysis-sizing.md`](../../docs/_evidence/memory-bench/202/paired-analysis-sizing.md)
and its JSON companion. Reproduce it without provider calls:

```sh
timeout 60 bun scripts/memory-bench/paired-sizing.mjs
```

Baseline gaps join unique question ids and matching conversation clusters/abilities.
Missing, duplicate, unscored or mismatched pairs produce `incomplete`, with no gap;
operational failures retain their end-to-end zero. Reports show candidate minus
comparator, whole-conversation bootstrap 95% CIs, wins/losses, independent cluster
counts and Holm p-values across all emitted overall, ability-binary and
ability-graded tests in that summary. CIs are pointwise. Overlapping marginal CIs
are not a significance test. Equivalent complete-history comparator repeats are
still counted once. Missing provenance is labelled historical; mismatched pins
are refused. New checkpoint/reuse fingerprints include the analysis revision
and binary/graded template versions; manifests pin source hashes, frozen dataset
bytes/draws, normalization and context policy.

Task 4 is descriptive screening. Ordering and summarization use the registered
graded primary alongside binary secondary; oracle scores only bound the sizing
exercise and never enter product gaps or lever rankings. Their development draws
contain only 3 and 4 independent conversations. Even an ideal paired improvement
cannot reach two-sided .05 with the registered sign-flip analysis, so both are
**not lever-discriminating at this sample**. Do not silently use these zeros to
open or close a lever; retain descriptive scores and failure-stage evidence.

Task 18 retains binary scoring and the 3-point non-inferiority margin. Sizing
declares H0: candidate-comparator <= -.03, true difference 0, one-sided alpha .025
and target power .8. Its sensitivity grid varies discordance (.1/.25/.5) and
within-conversation paired-difference ICC (0/.5/1), using the frozen cluster
sizes rather than independent-arm `powerForDiff`. Every grid row is underpowered
at current supply; the claim stays unresolved. Repeats add no independent
histories. These are normal planning approximations, not acceptance verdicts;
small-cluster coverage and LongMemEval haystack cluster counts still need checking
before acceptance. BFC is a conjunction of required rows; selectable subset
claims require prospective multiplicity registration. Criteria and old evidence
stay frozen. Tasks 4.7 and 4.8 still control the pilot and broad resumption.

`campaign.mjs --plan 202-baseline --manifest` (or `baseline.mjs --manifest`) writes
the gate pack to `docs/_evidence/memory-bench/202/baseline/`: the owner gate text,
the pre-registered `criteriaHash`, product and harness hashes, 75 jobs (5 suites ×
3 models × 5 arms), per-job token reservations and per-suite wall-time caps. The
jobs are `preset-r1` (`fabric-x-tools`), `passive-only` (`fabric-x`), `full`,
`full-truncated` and `lexical-topk` on every `dev` partition.

Answerers are `opencode-go/beam-free` (200k context, free on the subscription),
`opencode-go/minimax-m3` (1M) and `opencode-go/mimo-v2.5` (1M); judges are
`opencode-go/qwen3.7-plus` and `opencode-go/kimi-k3` — two families, neither an
answer model, neither sharing a family with one, both plain-text. Everything runs
on the owner's OpenCode Go subscription, so the USD figure in the manifest is the
list-price equivalent, not a charge; a cross-provider claim is out of reach for
this grid and stays a Task 18 criterion.

**Why not the OpenRouter free models or Hyper.** They were in the gate pack of 2026-10-27 and
are not any more: the key hit `free-models-per-day-high-balance` (1000 free requests
per day, `x-ratelimit-remaining: 0`, reset 2026-10-29), so every arm failed at its
first answer with `MemoryBenchAnswerError:429`. The 2026-10-27 runs are archived
under `docs/_evidence/memory-bench/202/baseline-openrouter-2026-10-28/` and are not
evidence: they ran a different model set. Hyper ran out of credits mid-grid
(`402 Payment Required` on every answer and judge call), so
`docs/_evidence/memory-bench/202/baseline-hyper-exhausted-2026-10-28/` is archived
for the same reason.

**Tool names on the wire.** The fabric registers dotted tool names (`memory.recall`), which OpenAI
rejects as a function name; `createRoutedProvider` encodes them per request (`memory.recall` →
`memory_recall`) and decodes the model's call back, so a fabric arm runs on any Chat endpoint. A
dotted name failing with `400 invalid_value tools0.function.name` means a route is calling a codec
directly without the shared `toolNames` map.

**Gateway quotas are the real budget.** Hyper allows 1000 requests/hour and 10 000/day per judge
model, and the free answer pools are shared and rate-limited. The harness honors a gateway's
`retry_after_ms` hint (up to 8 attempts, then the cell fails) and the campaign's per-job attempt
limit is 8, because an earlier attempt may have been spent on a quota window rather than on the arm.
Full judging volume is 5 suites × 40 questions × 5 arms × 3 answer models × 2 judges = 6000 calls
(3000 per judge model), so at least three hours of wall time is quota-bound before any answer cost.
The harness also paces judge calls per model (`PRISM_MEMORY_BENCH_JUDGE_RATE`, default 450/hour) so a
burst cannot spend an hourly window on 429s instead of verdicts.

**A 4xx that names an input problem is not retried.** `campaign.mjs:permanentFailure` classifies
`context length`, `invalid_request`/`unsupported` and `model_not_found` as `failed-permanent`: the
attempt keeps its report and the journal records the cause (`context-exceeds-model`,
`unsupported-by-provider`, `model-unavailable`), and the job is never re-run. Quota (`429`) and
transport (5xx) failures stay retryable.

**Billing is subscription, not per token.** The manifest records token totals to
size plan quotas and `maxInputTokens` reservations; the USD figure is list-price
equivalent for comparison only. Wall time is capped per job (6 h BEAM-100K/LoCoMo,
6 h MemoryAgentBench, 48 h BEAM-1M, 144 h LongMemEval-M) and measured by the first
real write arm, never assumed zero.

After the arms finish, place each report as `report-<job-id>.json` beside the
manifest and run `baseline.mjs --aggregate`; it writes per-cell accuracy/CI/stage
counts, comparator gaps and the lever table. Only `fabric-x-tools` (preset-r1)
and `fabric-x` (passive-only) can open a product lever. The unchanged 5% rule
uses **all unique product failures within each suite × model × arm** as its
denominator, including run limits, transport/setup errors and unknown evidence.
Comparator failures never contribute. Each decision names that cell and reports
attribution coverage, unknown/operational counts and label provenance.

Outcomes take precedence over diagnoses: `run_limit`, `transport_setup_error`
and `comparator_ineligible` remain distinct from judged incorrect answers.
Validated source annotations and unresolved-reference counts accompany evidence
counts; heuristics and historical stage-only evidence are labelled separately.
Recall visibility is a heuristic for stage attribution: the answer path does not
measure a separate candidate ranking or prove that recalled text was used.
No source/gold/answer text enters the derived stage report. Diagnostics and
restaging refuse held-out partitions. Resume/reuse fingerprints include the
updated attribution measurement version, so old checkpoints cannot bypass it.

A stage identifies a candidate lever, never a promised recovery. Within-cell ids
are deduplicated; conflicting duplicate outcomes/diagnoses remain unknown.
`candidateFailures` counts unique suite/model/question combinations across
eligible arms; `failureOccurrences` and `sharedFailures` expose overlap. These
counts also overlap between levers and must not be summed as unique recoveries.
Unknown or missing stage measurements yield `insufficient-evidence`; a stage
that the classifier cannot measure stays `unmeasurable`. Neither closes a task.
The judge audit (150 human labels) is required before a BFC verdict.

The [Task 4.4 correction](../../docs/_evidence/memory-bench/202/failure-attribution.md)
recomputes saved outcomes and product-only counts offline. Historical labels
remain heuristic and cannot establish final corrected-protocol lever decisions;
original exploratory files and scores are preserved.

## Replay, accounting, and limits

### Paired development comparison manifest (plan 202 Task 5.2)

`timeout 120 bun scripts/memory-bench/task5-comparison.mjs --manifest` freezes the
paired development comparison without making a provider call. It writes the
text-free [manifest](../../docs/_evidence/memory-bench/202/task5/development-comparison-manifest.json)
and its readable summary, both pinned by `manifestHash`;
`assertTask5ComparisonManifest` refuses product/cohort drift, held-out ids or
content, and cells whose budgets or evidence protocol differ.

The treatment is the product only. One control cell per development suite runs
`preset-r1` (`fabric-x-tools`) from a revision-1 git worktree that carries the
unchanged current harness; the candidate cell runs the same harness on the
current product. Both roles share the frozen development question ids, the
repaired note-to-round mapping, one free answer model, two free plain-text
judges, `maxInputTokens`, 8192 output tokens, eight turns, serial concurrency and
wall caps. `--answers-dir` and `--judge-cache-dir` keep the roles' answer and
judge checkpoints separate, so a control answer can never be reused as the
candidate's; write-side snapshots are already keyed by product hash.

The candidate-gap numerator/denominator, the 50% halving rule, zero-gap baseline
handling, failure/missingness treatment, the 0.03 ability non-regression margin
and the paired cluster analysis are hashed into `criteriaHash` before any
outcome exists. Changing them after the freeze is refused, not re-scored.

`timeout 120 bun scripts/memory-bench/task5-comparison.mjs --gate --text "<owner approval>" --approved-at <date>`
records the owner gate as [owner-gate.json](../../docs/_evidence/memory-bench/202/task5/owner-gate.json)
after re-auditing the frozen manifest. It binds `manifestHash`, the campaign
journal identity, the 10-cell scope and the caps; `assertTask5OwnerGate` refuses
an unapproved gate, a changed manifest/journal, a paid estimate or any route that
is not a free OpenRouter `:free` model. The owner restriction for Task 5 is free
OpenRouter products only, with no paid fallback. Task 5.4 executes only under a
passing gate.

`timeout 518400 bun scripts/memory-bench/campaign.mjs --task5` executes the
gated proposal. Do not narrow the cohort or swap models without a new manifest
and gate.

### Development screen (plan 202 Task 5.4.6)

`timeout 120 bun scripts/memory-bench/task5-comparison.mjs --manifest --screen`
writes the reduced [development screen](../../docs/_evidence/memory-bench/202/task5/development-screen-manifest.json)
from the full gate-14 manifest. The screen keeps `beam-100k`, `locomo`,
`memoryagentbench-cr` and a rule-selected `beam-1m` slice (conversations 10, 12,
15, 25 on the frozen cohort: 14 questions), and defers `longmemeval-m` to plan
210. `assertTask5ScopeReduction` allows only removed suites, the exact slice, the
criteria-version/descriptive-guard change, the hashes derived from them and
recomputed budgets and pins; a hand-written screen is refused. The ability guard
is reported, not vetoed; the candidate-gap halving rule stays the screen's gate.

The campaign reads the screen manifest and preflight asserts it is still the full
manifest's reduction. A journal from a superseded gate is refused rather than
resumed, so gate-11 reports are never reused. `--repin` re-stamps the harness and
candidate revision at the execution re-freeze; gate 15 authorizes the scope, and
the bytes that run are only accepted after that re-freeze and its gate.

### Control r2: arms differ only in the product paths

The candidate is a commit, not the working tree. The control is a derived overlay
commit `r2`: the candidate tree with `TASK5_PRODUCT_PATHS` replaced by the bytes
from `TASK5_CONTROL_PRODUCT_SOURCE` (`5c2570df`, the closed screen's revision-1
commit). `task5ControlRevision(candidate)` builds it in a temporary git index with
fixed author/committer metadata, so the same inputs always produce the same sha;
`ensureTask5ControlRef` points `refs/heads/task5-control-r2` at it, and
`prepareTask5Control` checks out that sha, never a branch tip or a dirty tree.
The control product hash must still be `ad25add4…` and the fabric-only hash
`57aa47d9…`.

Fail-closed checks before any cell runs (`preflightTask5`):

- no uncommitted path outside `.cache/` (a dirty tree could enter the candidate arm);
- the working-tree product hash equals the pinned candidate commit's product hash;
- the overlay recomputes to the pinned control revision, and `git diff --name-only`
  between the arms lists only paths under `TASK5_PRODUCT_PATHS`;
- commits after the candidate pin touch only `docs/_evidence/memory-bench/202/task5/`
  or the plan; anything else requires a re-freeze and a new gate;
- the control worktree `HEAD` is the pinned r2, its harness is byte-identical to
  the frozen harness, and `bun test --concurrency=1 packages/memory/fabric
  packages/memory/core` plus `bun run typecheck` pass inside it.

The serial test flag is deliberate: those suites share temp state across files and
flake in parallel. Preflight is local only — it makes no provider call.

### Calls: a measured estimate, one shared free pacer, daily quota halts

The campaign's `expectedPhysicalCalls` is a measured rate, not the per-question turn
cap: the frozen `preset-r1` `beam-100k` report for the same free answer family records
3.175 solver and 2.25 judge calls per question (`labelInjections: "off"`, so no
injection-label calls), so 420 question-runs estimate 2,289 calls with a high end of
2,625 at the slower `beam-free` solver rate. The 16,800 hard cap does not move.

`:free` routes are one account-wide pool (20 requests/minute, 1,000/day once 10 credits
have been purchased), so the solver, the product's workers and both judges call a single
`createFreeRoutePace` instance (`state.pace` plus each judge's `pace`), never one pacer
per role. `PRISM_MEMORY_BENCH_FREE_PACE_PER_MINUTE` overrides the 20; a value above 20 is
refused. Paid routes keep the per-model `PRISM_MEMORY_BENCH_JUDGE_RATE` pacer.

A daily free-model 429 (`free-models-per-day*`) is classified by the diagnostic harness's
own `rateLimitDisposition`, so there is one 429 classifier in the tree. The campaign
writes the attempt as `quota-daily`, halts the journal with `status: "quota-daily"` and
`resumeAfter` (next UTC midnight, or `PRISM_MEMORY_BENCH_DAILY_RESET_HOUR_UTC`), and
returns without the 15-minute pause. That attempt does not count against the job's two
attempts: rerunning the same command resumes the cell from its answer and judge
checkpoints, so no completed answer is requested twice.

Preflight reads `GET https://openrouter.ai/api/v1/key`, records the reduced tier
(`paidTier`, `dailyFreeRequests`, remaining/used credits — never the key) to
`docs/_evidence/memory-bench/202/task5/free-key.json`, and refuses to start below the
1,000-requests/day tier.

## LiteLLM free pool (plan 214 Task 5b)

`--provider litellm` runs an arm through the local gateway started by `scripts/litellm/up.mjs`,
whose base URL comes from `PRISM_LIVE_LITELLM_BASE_URL` (default `http://127.0.0.1:4000`) and whose
credential is the pool key in `LITELLM_API_KEY`. The gateway pools several free hosts behind group
names, so the bench records what answered instead of trusting the name:

- **Free-only authorization.** `--free-only` accepts a `litellm` model only when its group starts
  with `prism-free/` **and** the catalog prices input and output at exactly `0`. A group without a
  catalog price is refused; unknown cost never becomes free.
- **Served-deployment record.** Every usage line keeps `callId`, `modelId`, `modelGroup` and the
  gateway's own `responseCost` (the wire proxy's allow-list; `x-litellm-model-api-base` and key
  labels are never copied). Reports gain `servedDeployments: { [modelId]: count }` and
  `servedCallIds`, which becomes `{ count, path }` pointing at a sidecar JSONL past 1,000 ids.
  `callId` is what `scripts/litellm/reconcile.mjs` joins spend rows against.
- **Guards** (`scripts/memory-bench/served-model.mjs`, all fail closed with
  `MemoryBenchServedModel`):
  1. a `--free-only` arm that was charged anything aborts where it stands, so its per-question
     checkpoint survives a fix-and-resume;
  2. a paired comparison (Stage A control vs arm, and each Task 5 control/candidate cell) is refused
     when the two arms' served-deployment sets differ;
  3. a scored arm on `prism-free/smoke`, or on any group whose catalog reports more than one
     deployment, is refused — smoke runs only with `--phase write` or the offline/wire tests;
  4. held-out and confirmatory subsets refuse a group that served more than one deployment.

Stream cost is not available as a header, so the guard reads the usage chunk's `cost` when the
header is absent. The free-route pacer keeps its 20/minute default; the pool's per-group ceiling is
passed explicitly with `--per-minute` and never raised automatically, because the pool's groups share
one gateway but not one quota.

## Replay, accounting, and limits

Source messages are linked session entries with stable source-derived ids, original role, source id,
and source-session timestamp. The final provider view prefixes retained source messages with their dates; worker input uses the shipped OM serializer. LongMemEval dates and LoCoMo dates without timezone
are interpreted as UTC. OM receives source messages incrementally in approximately
10k-token checkpoints and runs its shipped workers and compaction policy. An empty-input
run triggers the package's normal background hook; it makes no main model call
and appends no synthetic user instruction. The runner waits for each
worker before ingesting the next chunk. It never supplies gold answers during
replay. Each question has a fresh agent/session and memory state.

`full` qualifies as complete history only when the rendered request removes no
source messages. An oversized history produces an unscored `comparator_ineligible`
row before the answer provider call; it also skips judging in split answer/judge
runs. `full-truncated` explicitly drops oldest complete dialogue turns to fit.
Both use the same selection implementation, preserving system blocks and the
question. Reports record `comparatorContext` (effective input cap, safe model
configuration and policy) and per-question `contextEligibility` (message cap,
source/message removal counts, estimated tokens removed, completeness and a
context hash). The cap comes from the existing provider catalog and
`resolveInputCap`; output reservations stay in place, with another 1,024 tokens
plus rendered context blocks reserved before message selection. Character-based
estimates govern selection; they do not prove provider tokenization or delivery.
A provider context refusal remains an error, never evidence of complete delivery.
Baseline full-context gaps require proven completeness on every scored row and no
unscored/ineligible questions. Historical rows without this evidence are unproven.
When both arms render identical contexts for every question on the same model
configuration, the baseline marks `full-truncated` as `repeatOf: "full"` and omits
its independent comparator gap. This is a repeat, not a truncation treatment. Request and
response byte caps remain Prism's defaults. The benchmark owns a separate total
wire token ceiling, so the ordinary 40k-input/50k-total per-run policy caps are
disabled for this opt-in harness. Provider calls and multi-call background worker passes have ten-minute deadlines; the input-token ceiling remains the cost bound. The benchmark transport uses Prism’s existing transient-error retry policy with three attempts for all model calls, including workers. It also retries the observed empty SSE gateway error (`HTTP 400`, `event: error` / `data: {}`); ordinary validation errors are never retried. `calls.gatewayRetries` and wire exchanges include this overhead; memory-package logic stays unchanged.

A stream that ends without completion evidence is re-asked at most twice with
2s/10s backoff. Each re-ask forks the same pre-answer branch (or starts a fresh
session when the arm has no session history), so it never sees partial output;
a completed wrong answer is never retried. Arms with coding tools or any
mutating memory tool are not replayed at all. Judge verdicts get up to two
re-asks (1s/2s), each in a fresh one-shot session; malformed/truncated output is
retryable, while auth, permanent-request, usage/budget and run-limit failures
keep their original code and are never retried. `calls.judge` counts logical
judge requests and `calls.judgeAttempts` counts provider attempts. The report
protocol records retry limits and `maxTurns`; changing either is a new arm, not
a comparable old one.

An answer ending with `ERR_PRISM_RUN_LIMIT` is scored `correct: false, outcome: "run_limit"`;
the arm continues without retrying or judging that answer. The result keeps the bounded tool-name
trace (64 names, 80 characters each; no arguments), tool/recall counts and usage accounting.
JSON summaries include `runLimitRate` overall, per ability and per ability group; Markdown tables
show it per ability. Transport and other answer failures still fail the arm. The standard
`maxTurns` remains 8; raising it requires a separate arm.

Public-suite reports use `protocolVersion: 2`. Every arm submits question-only
user text with `metadata.sourceDate`; the harness stores new answer entries at
the question date, including retry branches. It renders `[<date>] <question>`
after fabric builds its passive query, so date-prefix terms never enter recall.
Named months and relative periods resolve against the question date. History
and causal cutoffs stay unchanged. The protocol fingerprint rejects v1
checkpoints; rerun those arms under v2 instead of resuming them.

**Default cost ceiling: 15,000,000 input tokens per suite × configuration**,
including memory workers and both answer and injection judging. Usage is read
from plan 182's loopback wire proxy, including cache-read tokens; raw exchanges
are never recorded. Billing fields are not inferred from character counts.
Live replay uses four independent question sessions at a time (offline uses one). Up to four requests already in flight can cross the ceiling; no following request starts,
and the runner writes a partial report with `status: token-ceiling`. Reports also
include output tokens and model/judge ids. A setup error or missing wire usage
fails the run, never becomes zero billing usage.

The manual `release/memory-bench` row always runs `full`, then `om`, `fabric`, and
`om+fabric`. Its maximum is 60M input tokens across four configs. To trigger it, manually dispatch `.github/workflows/live-matrix.yml`
with filter `release/memory-bench` and a selected `memory_suite`; scheduling cannot
start this job. Local equivalent:

```sh
PRISM_LIVE_MEMORY_BENCH_MANUAL=1 timeout 21000 bun scripts/memory-bench/live.mjs
```

### Fabric configurations (`fabric`, `fabric-hybrid`, `fabric-agentic`)

The `fabric` baseline arm (188.8 shape) ingests the haystack directly into a fresh per-question markdown store (in an OS scratch directory cleaned up after the question finishes), one `episode` note per dialogue round with the source date, session id, and round id; reports label that path `legacy-direct-ingest`. This matches LongMemEval's round-value evaluation design and avoids coupling retrieval evaluation to OM worker promotion:
- **`fabric`**: Lexical (BM25) retrieval over the markdown store. Answers with passive injection on (`inject: { query: "task" }`) and filters out `memory.*` tools from model requests. Ingestion makes zero model calls.
- **`fabric-hybrid`**: Hybrid (BM25 + vector reciprocal rank fusion) retrieval over the markdown store. Requires an embeddings model via `--embeddings <provider/model>` (fails at startup if missing). Ingestion batches embedding calls at 64 items per page; answering uses passive injection with no memory tools.
- **`fabric-agentic`**: Agentic retrieval with passive injection disabled (`inject: false`) and `memory.*` tools enabled, letting the agent search and recall memories dynamically within turn and token budgets.
- **`om+fabric`**: Runs OM background workers over the dated session history **and** ingests the same causal corpus into the disposable fabric store. Both channels see the same pre-question records; passive injection stays on.

### Product-ingestion arms (`fabric-x`, `fabric-x-tools`)

These arms measure the write path the product actually ships instead of a direct upsert
(plan 188.9 Task 9, finding M5). Each causal haystack session becomes its own product
session: its messages are appended with their timestamps, the shipped `memory:archive`
command back-fills the session's completed exchanges, and the session closes. The answer session is fresh: memory survives in the
per-question store, the transcript does not. Reports label the path `product-per-session`
(`ingestion`), and `--phase write` builds only the store:

```sh
# local write side: 140 development questions, no model call, no paid guard
timeout 1800 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset development \
  --config fabric-x --phase write --write-snapshot .cache/memory-bench/write/fabric-x \
  --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5 \
  --max-input-tokens 200000 --output .cache/memory-bench/fabric-x-write.json
```

- **`fabric-x`**: exchanges only, LLM-free write side, passive injection of `exchange` notes with Task 5's evidence-sized renderer.
- **`fabric-x-tools`**: the product's shipping shape (plan 188.10 Task 4) —
  passive injection on with the same kinds and defaults as the matching passive arm, and the
  `memory.*` tools left visible, so the agent can widen a selection the block disclosed as partial.
  Its write side is the existing `fabric-x` snapshot. Metrics record tool calls,
  recall calls, reads, writes and the run limit exactly as for agentic arms; the solver protocol is
  unchanged (`maxTurns` 8, output 4,096). A local (free) check that the arm is wired:
  `bun scripts/memory-bench/run.mjs --offline --config fabric-x-tools --max-input-tokens 200000`
  reports `fabric-tool` and `fabric-semantic` in `visibleChannels` (28 tool calls, 14 recalls and no
  write on the synthetic 14-question fixture).

The `fabric-xc`, `fabric-xc-agentic` and `fabric-xc-tools` arms, which also ran session consolidation so an extractor
turned archived exchanges into keyed `fact` notes, were retired with the pass (plan 219 Task 3): they and the
extractor-budget flags `--write-output-tokens` / `--write-thinking` fail with a named error. The manifest still records
`writeGeneration` beside `generation` (the default), and `writeSideKey` (`write-side-v4`, without the retired prompt
template hash) keys the local write side. A read arm never re-ingests and
  the notes. A read arm never re-ingests and
refuses to run without the snapshot (`--seed-snapshot`); snapshots also carry the
producer's exchange-note → round map, so evidence stages stay round-grained. Diagnose a
product store offline with `retrieval-diagnostics.mjs --store-from <snapshot dir>`, which
folds exchange hits back to their round and reports `storeSource: "product-snapshot"`.

## Metrics and comparability

LongMemEval judge templates are copied verbatim into `judge-prompts.json` from
[commit 9e0b455](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py)
under the accompanying MIT license. LoCoMo reports the same judge plus its
[upstream QA F1](https://github.com/snap-research/locomo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/task_eval/evaluation.py):
Porter stemming, comma-separated sub-answer scoring for multi-hop, first-answer
selection for open-domain, and the upstream phrase-based adversarial metric. The LoCoMo agent is instructed to use the accepted “no information available” phrase when abstaining.
MAB uses normalized substring exact match against any alternative gold answer,
[upstream protocol](https://github.com/HUST-AI-HYZ/MemoryAgentBench/blob/538026089d1a8a8eff05121d0db89b388f360eba/utils/eval_other_utils.py).

Reports keep question ids, per-question scores, per-ability accuracy, token usage,
worker counts, truncation, and injection ids/labels. They exclude original text,
model answers and judge responses. The bench-only package captures memory from
`model.request`. In addition to QA accuracy, reports record retrieval diagnostics:
- **`toolCallsPerQuestion`**: Mean tool invocations per question (informative for `fabric-agentic`).
- **`recallCalls`**: Total memory recall operations across passive injection passes and agentic tool calls.
- **`retrievedSnippetTokens`**: Labeled character-derived token estimates (`ceil(chars/4)`) of memory snippets injected or returned by memory tools.
- **`retrievalRecallAtK`**: Fraction of questions with ground-truth evidence where at least one evidence round ID was present in recalled memory item IDs.

### Final paid acceptance (188.7)

The frozen acceptance manifest is `docs/_evidence/memory-bench/188.7/acceptance-manifest.json`;
it is dry-run only and records the owner-approved 106M input-token cap, the 140-question
confirmatory split (20 per ability, seed 1887, disjoint from the 70-question development set),
12 independent lifecycle personas and every required arm.

```sh
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance --manifest
timeout 43200 bun scripts/memory-bench/campaign.mjs --acceptance
timeout 300 bun scripts/memory-bench/acceptance-report.mjs
```

The 2026-10-22 run stopped **incomplete** at 80,067,335 charged tokens: 6 of 56 required jobs
completed, and the missing `om`, `om+fabric`, `fabric-agentic`, full LoCoMo and 12-persona
lifecycle safety arms prevent an acceptance or default-enablement claim. See
`docs/_evidence/memory-bench/188.7/README.md`.

Every attempt reserves its cap plus one-question overshoot in
`docs/_evidence/memory-bench/188.7/spend-journal.json` before the child starts. A crashed or
killed attempt keeps its reservation until its own report reconciles it; prior phase spend is kept
as `priorReservation` rather than refunded by renaming. The acceptance runner allows one extra
whole-arm attempt for acceptance because a harness-only ingestion fix can invalidate an unfinished
arm; that exception is journaled and budgeted, not an open retry loop. No pre-fix fabric arm is
claimed: the fix history is uncommitted, so the outcome matrix marks that question unresolved.

Retrieval failures can be attributed without publishing text:

```sh
timeout 900 bun scripts/memory-bench/retrieval-diagnostics.mjs \
  --failed-report docs/_evidence/memory-bench/task6/v2-rerun-longmemeval-s-fabric.json \
  --output docs/_evidence/memory-bench/188.7/retrieval-diagnostics.json
```

The report replays the lexical fabric through the real package and records ids, ranks, counts and
one stage per selected question: `correct` for a correct answer, `candidate_gap` (no labelled answer-session round in the candidate
pool), `selection_gap` (candidate exists but the passive budget/topK shows none), `fine_selection_gap`
(the answer session is shown but none of its labelled message rounds is), `partial_evidence` (some
but not all labelled message rounds are visible), `answer_gap` (every labelled round is visible and
the answer is still wrong), or `gold_unknown` (no usable gold). Corrected 2026-10-23: before
`partial_evidence` existed, one visible round among several was reported as `answer_gap`, which
overstated synthesis failures. Gold stays offline; queries and reports never carry
source text. The generated [retrieval diagnostics](../../docs/_evidence/memory-bench/188.7/retrieval-diagnostics.json)
show 21 `answer_gap`, 13 `fine_selection_gap` and 13 `selection_gap` of 47 failed fabric questions;
the old 70-question arm stays diagnostic/development evidence.

### Development and held-out v2 (188.8)

The post-acceptance diagnosis used gold labels from all 140 `confirmatory.json` ids;
for 188.8 these are **development** data (`--subset development`, or the frozen
`confirmatory` name). The original ids and 188.7 results stay unchanged.
`heldout-v2.json` freezes 100 unused LongMemEval-S ids: 20 each for knowledge-update,
multi-session, temporal-reasoning, single-session-user and single-session-assistant.
`drawHeldoutV2` sorts SHA-256(`prism-188.8-memory-bench-v2:` + id), excludes every
base, confirmatory and targeted id, and refuses a short or duplicated stratum.
The draw uses only cached pinned id/ability metadata. Preference and abstention
have no unused ids and remain development-only non-regression checks.

```sh
timeout 1800 bun scripts/memory-bench/retrieval-diagnostics.mjs \
  --suite longmemeval-s --subset development \
  --failed-report docs/_evidence/memory-bench/188.7/final-accept-lme-fabric.json \
  --output docs/_evidence/memory-bench/188.8/delivery-diagnostics-dev-after.json
```

Despite its historical name, `--failed-report` now annotates correctness for the
**whole selected partition**, including correct answers. The offline diagnostic
requires the pinned dataset in cache and makes no provider calls or downloads.
It records query term counts and non-question share, every fine evidence round's
one-based rank (`null` outside the 32 candidates), all-needed@1/3/5/10/20,
all-needed-visible and answer-message-visible. Visibility requires the complete
trimmed text of at least one `has_answer` message in a rendered line; comparison
uses offsets in memory and only the Boolean is published. `allNeeded` requires
nonempty fine evidence. Dataset `has_answer` flags are retained even on abstention;
these are visibility diagnostics, not answer scores.

The v2 shipped-query measure uses question-only text, `recallPeriod` referenced
to each question date, and the 0.35 coverage floor. The committed pre-fix v1
baseline retains its frozen wall-clock reference `2026-10-22T00:00:00.000Z`
and date-prefixed query; rerunning the command above produces v2 evidence. Injection
visibility comes from the product's own rendering decision (`fitInjection` in
`packages/memory/system/src/ltm/excerpt.ts`), not a copy: confidence floors, pointer
cards, whole notes by rank until the budget runs out, a skipped note rather than a
truncated one, the best hit excerpted only when it alone exceeds the budget, and
time-ordered delivery. Diagnosis uses the shipped defaults (plan 188.9 Task 5 and
plan 202 Task 8: `budgetTokens 4000`, `topK 12`, `minSimilarity 0.2`, `minScore 0.2`,
`fullTextScore 0.35`), so a diagnostic cell describes what an opted-in host receives. A
regression compares its ids and rendered lines with the real `createFabricContext`
output. Gold never enters a
query. Two separate date-free ranking ablations retain and remove the coverage
floor: the investigation's original ranking table used **no floor**. Its counts
must not be mistaken for what the shipped floor delivers. The committed
[development baseline](../../docs/_evidence/memory-bench/188.8/delivery-diagnostics-dev-before.json)
contains only ids, counts, ranks, Booleans and protocol/hash metadata.

The diagnostic also accepts `--subset heldout-v2` for later retrieval-only checks;
no held-out diagnostic was run to select these fixes. It refuses `--subset heldout-v3`:
a diagnostic reads gold evidence, and the live held-out draw must stay unread until the
paid campaign finishes. Paid runner/manifest support belongs to 188.8 Task 5. Task 3's evidence is the
[after-renderer report](../../docs/_evidence/memory-bench/188.8/delivery-diagnostics-dev-after.json),
its [whole-note protocol-v2 control](../../docs/_evidence/memory-bench/188.8/delivery-diagnostics-dev-protocol-v2.json)
and the [rejected equal-share excerpt run](../../docs/_evidence/memory-bench/188.8/delivery-diagnostics-dev-rejected-equal-share.json).

Token allocations use `ceil(characters/4)`; they are labeled estimates and separate from billing.
`used`/`irrelevant` labels are judge decisions, not causal evidence. Cited-id rates require the later citation
instructions and metadata; absence is not proof the model ignored a memory.

### Held-out v3 and the multi-session development screen (188.10)

`heldout-v3.json` is the live held-out draw for 188.10: 100 LongMemEval-S ids — 40
multi-session, 20 knowledge-update, 20 temporal-reasoning, 14 single-session-user and 6
single-session-assistant — sorted by SHA-256(`prism-188.10-memory-bench-v3:` + id) and
excluded from base, targeted, confirmatory and held-out v2. The file records the dataset
SHA-256, the ids hash, a hash of the manifest itself (minus that hash) and the residual pool
each stratum was drawn from (71 / 22 / 77 / 14 / 6), so an exhausted stratum is visible
before a spend. Preference and abstention have no unused ids. `drawHeldoutV3` reads `id` and
`ability` only and refuses a short or duplicated stratum; a diagnostic, a ceiling scan or a
screen never runs on it.

`screen-ms-v1.json` is development data and gates that spend: all 20 held-out v2
multi-session ids (their labels were read after 188.9), 10 more multi-session ids drawn by
SHA-256(`prism-188.10-memory-bench-screen-ms-v1:` + id) from the 30-id development pool, and
screen-v1's 30 non-multi-session ids — 60 ids, five per ability outside multi-session. A job
naming a held-out draw (`heldout-v2`, `heldout-v3`) is refused by the screen profile.

```sh
timeout 1800 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset screen-ms-v1 \
  --config fabric-x --phase all --label-injections off \
  --provider opencode-go --model <id> --judge opencode-go/<id> \
  --max-input-tokens 3000000 --output .cache/memory-bench/screen-ms-v1.json
```

### Multi-session diagnostic (188.10)

`retrieval-diagnostics.mjs --multi-session --store-from <snapshot>` reads one product store per
multi-session id and reports, per needed fine round, its 1-based rank in the uncapped
question-only lexical ranking and whether it is `lexicallyReachable` (shares at least one stemmed
non-stopword term with the question); per question, the rounds and sessions spanned, all-needed
within the top 10, 20 and uncapped, and shipped passive coverage; and stage counts with
`partial_evidence`. That separates the three levers: unreachable needs write-time category terms,
reachable-but-ranked-late needs read-time phrasings, and a needed round whose only linked fact is
superseded or retired needs instance-safe keys. The fact view reads note metadata only (relations,
status, `supersedes`), so it is reported whenever the store holds facts; `fabric-x` stores
exchanges only and correctly reports zeros for it. It refuses `heldout-v3`, requires `--store-from`,
and fails closed on a missing snapshot. Ids, ranks, counts and booleans only: no question, gold,
round or note text.

```sh
# local, free: fabric-x makes no model call, so this needs no paid-attempt guard
timeout 900 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset screen-ms-v1 \
  --config fabric-x --phase write --write-snapshot .cache/memory-bench/write/188.10-fabric-x-screen-ms-v1 \
  --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5 \
  --max-input-tokens 200000 --output .cache/memory-bench/188.10/write-x.json
timeout 900 bun scripts/memory-bench/retrieval-diagnostics.mjs --suite longmemeval-s \
  --subset screen-ms-v1 --multi-session \
  --store-from .cache/memory-bench/write/188.10-fabric-x-screen-ms-v1 \
  --output docs/_evidence/memory-bench/188.10/ms-diagnostics-x.json
```

### Paid held-out acceptance (188.8)

Task 5's campaign measures the plan's product changes against a held-out draw, not the diagnosed
development ids. The manifest freezes five arms, the 30M owner-approved ceiling for this campaign
only, protocol version 2, the 100 held-out ids, both product source hashes and the shared harness
hash:

```sh
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance-188.8 --manifest   # spends nothing
timeout 50000 bun scripts/memory-bench/campaign.mjs --acceptance-188.8
timeout 300 bun scripts/memory-bench/acceptance-report.mjs --plan 188.8
```

Arms: pre-fix `fabric` (an isolated worktree at the plan's start commit carrying the post-fix
harness only, so the product is the treatment), post-fix `fabric`, post-fix `fabric-agentic`, a
`full` reference, and a development `fabric` non-regression arm for preference and abstention.
`prefixArmAudit` hashes the worktree's harness and product before any spend and refuses a run whose
harness differs or whose product is identical to the treatment. The child's journal path and output
are absolute, so a worktree child reads and writes this repo's journal and evidence.

The report answers two separate questions and never merges them: the predeclared primary family is
post-fix versus pre-fix `fabric` on knowledge-update, multi-session, temporal-reasoning and
single-session-user (Holm across four), and the substitution question is each fabric arm against
`full` under a 3-point non-inferiority margin. `statisticallyPowered` gates quality verdicts on
paired clusters and simulated power; `confirmatory` also demands complete wire-usage accounting, so
an arm with one usage-less exchange can still support a quality verdict while `costClaim` stays
false. The F13 vocabulary in `findings.json` follows the substitution verdict only: an improvement
alone never marks a finding fixed.

The 2026-10-23 run completed all five arms. Post-fix `fabric` scored 47/100 against pre-fix 46/100
(overall +0.01, 95% CI [-0.05, 0.07], Holm p 1.0; no primary ability changed), `fabric-agentic`
38/100 with an 18% eight-turn run-limit rate, `full` 79/100, and development `fabric` 65/140 with
preference 5/20 and abstention 17/20. Post-fix fabric is -0.32 against full context, so the verdict
is an unresolved F13, not a substitution. See
[the evidence README](../../docs/_evidence/memory-bench/188.8/README.md) and
`acceptance-comparisons.json`.

A per-question product error (for example a round above the core 64,384-character entry limit) is
now scored as a wrong answer with `outcome: "error"`, `errorCode` and `errorRate`, and the arm
continues; a provider failure carrying a cause still ends the arm, and more than `max(3, 5%)`
errored questions fails it. A run whose child writes no report at all stops the campaign rather than
charging every remaining arm's reservation.

Delivery stages are measured per arm with the renderer that arm shipped: `--renderer whole` mirrors
the pre-fix rule from `1400917`'s `context.ts`, and `--renderer excerpt` uses the product's
`fitInjection`. A question whose rounds cannot be stored is reported as `store_error` with no
visibility instead of aborting the diagnostic.

`acceptance-report.mjs --plan 188.8` re-derives per-arm stage counts with the current classifier
(it never repeats a stage a committed diagnostic recorded under an older one) and emits a
conditional-accuracy table: accuracy when every labelled message round is visible versus when it is
not. That table is the delivery-versus-synthesis split; the same numbers are in
[`docs/_evidence/memory-bench/188.9/stage-correction-188.8.json`](../../docs/_evidence/memory-bench/188.9/stage-correction-188.8.json),
which re-buckets the committed 188.8 diagnostics from stored ids and flags only.

### Re-bucketing a committed diagnostic (no recall, no spend)

```sh
timeout 60 bun scripts/memory-bench/retrieval-diagnostics.mjs \
  --restage docs/_evidence/memory-bench/188.8/delivery-diagnostics-heldout-postfix.json \
  --output docs/_evidence/memory-bench/188.9/stage-correction-188.8.json
```

`--restage` takes a comma-separated list and writes one entry per source. Every stage is recomputed
with `stageFromCounts` from the stored counts, so a classifier change never needs a re-run. Only ids,
stages, counts and flags are written.

### Delivery ceiling grid (development only)

```sh
timeout 3600 bun scripts/memory-bench/retrieval-diagnostics.mjs \
  --suite longmemeval-s --subset development --ceiling \
  --output docs/_evidence/memory-bench/188.9/ceiling-development.json
```

`--ceiling` refuses any subset other than `development` (and `confirmatory`, its frozen alias) with
`MemoryBenchDatasetError`, before any dataset read, so no cell can be chosen on held-out evidence.
The grid is frozen in `CEILING_GRID`: `budgetTokens` 600/1500/2000/3000/4000/6000, `topK`
3/6/8/12/16, `minSimilarity` 0/0.2/0.35, renderer `excerpt`/`whole` — 180 cells. One ingestion per
question and one recall per similarity floor feed every cell (three recalls per question), which is
why 140 development questions finish in under a minute. Each cell reports all-needed-visible,
answer-message-visible, mean and p95 injected tokens, and mean injected tokens on the abstention
stratum, plus per-ability medians.

The report also carries two reproduction blocks with explicit definitions, because the original
ceiling probe was never committed:

- `evidenceBudget`: all needed rounds inside the top-32 candidate ranking (floor 0.35) and the
  whole-note tokens of ranks 1..deepest needed round at most the budget. Medians and per-budget
  counts per ability.
- `candidateCoverage`: every needed round inside the top-32 candidate ranking, per similarity floor.
  This reproduces investigation M3 exactly (multi-session 6 vs 10, temporal 9 vs 14, preference
  8 vs 18, knowledge-update 17 vs 19 at floor 0.35 vs 0).

## Fast experimentation (188.9 Task 3)

Speed comes from three independent things: questions run in parallel, an answer is judged in a
separate phase, and an identical verdict is never paid for twice. None of them changes what a paid
acceptance arm measures — the protocol hash, the journal reservation and the judge prompt are the
same as before.

```sh
# Answer phase: solver only, no judge call. Writes the arm's checkpoint plus an answer cache.
timeout 7200 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset development --config fabric \
  --concurrency 8 --phase answer --output .cache/memory-bench/screen/fabric.json

# Judge phase: scores that checkpoint, at its own concurrency, spending against the same attempt.
timeout 3600 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset development --config fabric \
  --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5 \
  --phase judge --resume .cache/memory-bench/screen/fabric.json --concurrency 16
```

`--phase all` (the default) is the old behaviour: replay, judge and label per question. The judge
phase needs `--resume`, because it scores that checkpoint and nothing else; it refuses a row with no
cached answer text instead of silently re-running the solver. `--phase answer` ends with status
`answers` and every row `outcome: "answered"`, no `correct` field, and an `answerKey`; `summarize`
divides accuracy by scored rows, so an answer-only checkpoint reports `accuracy: null` rather than 0.
Coding suites grade with executable tests and only support `--phase all`.

`--concurrency 1-32` (default 4, offline 1) bounds the question pool. A `429`, `503` or `529` from a
provider halves the arm's active ceiling (never below 1) and increments
`calls.concurrencyHalvings`; `timing.concurrency` records `{initial, active, floor}` so a report says
which ceiling it actually ran at. Passing `--concurrency` with `--offline` is a harness-timing aid
only: the mock shares one state object, so parallel offline questions are not a scored configuration.

`--label-injections off` skips the per-item injection labels — one judge call per injected item — and
records `injectionPrecision: null` with `injectionPrecisionReason: "not-labelled"`. It is refused for
any job in an acceptance manifest (`campaign.mjs` throws before reserving), because precision is part
of that evidence. With labels on, a question's items are labelled in parallel up to the arm's
concurrency.

Caches live under `.cache/` (gitignored) with mode `0600`:

- `.cache/memory-bench/answers/<sha256(protocolHash, questionId)>.json` holds the answer text and the
  injection texts a later judge phase needs. Evidence keeps only `answerKey`.
- `.cache/memory-bench/judge/<sha256(templateVersion, judge, generation, suite, ability, questionId,
  answerText)>.json` holds the verdict. A hit makes no provider call and counts in
  `calls.judgeCacheHits`; a changed template, judge model, generation or answer is a miss. The
  template version is a hash of `judge-prompts.json`, so editing a prompt invalidates every verdict.

Every report carries campaign `timing.wallMs`, end-to-end `questions.wallMs`, concurrency,
per-call `roles`, and per-question `phaseTiming` with independently measured phase summaries:

- `ingestion`: cold setup and history ingestion, including extraction/OM workers. A seeded store
  records `restore` instead; its original ingestion time and cost are not remeasured.
- `answer`: after ingestion, immediately before the question run, through the final answer,
  including tools, transport retries, rate-limit backoff and answer retries. Final background
  settlement, disposal, scoring and injection labels happen after this interval.
- `evaluation`: post-answer grading and injection annotation, including judge pacing and retries.
  Annotation is enabled by default and makes one additional judge call per injected item;
  `--label-injections off` disables it. A judge-cache hit makes no grading call.

Each phase publishes its own **p50, p95 and mean** in milliseconds, with a sample count. No
percentile is subtracted from another. Pool queue wait is excluded; concurrency and the judge
calls/hour setting are recorded in `measurementPolicy`. Split judging keeps the saved ingestion
and answer timings. Historical reports without phase measurements show `n/a`, never a relabelled
wall-time estimate. The new measurement version invalidates older resume/reuse fingerprints.

Live product and evaluation traffic use isolated wire logs, including when they share a provider
or model. `roleUsage` reconciles product + evaluation + unknown historical usage to campaign token
and exchange totals. The existing token ceiling and journal still consume **all** traffic. Each
route uses its own model price; missing rates or successful exchanges missing usage produce an
unknown cost. Mixed-model product routes without wire model identity remain unpriced.

Product cost reports measured billing, cold input repriced at uncached rates, and warm
cache-adjusted billing. The warm `full` simulation prices all input as cache reads (a favourable
cached-prefix assumption); other arms use reported cache reads/writes. `inputCold`/`inputWarm`
exclude output for the registered input-cost-per-question criterion. Evaluation cost and total
campaign cost remain visible separately. Seeded read runs exclude their separately executed
write-side cost and cannot establish a cost pass alone. Zero subscription prices remain zero USD,
but a zero or unknown comparator denominator cannot establish a relative cost pass.

Baseline evidence labels answer p50/p95/mean separately from ingestion and evaluation. Its
registered measurement comparison consumes matched product input cost per question and answer
p95 only, under the criteria file's thresholds; historical, incomplete-usage or ineligible full
comparators cannot supply a pass. Timing and role accounting carry counts, durations and billing
numbers only; prompt, question, answer and credential text stays out.

## Paid campaign cycle (188.9 Task 4)

The order is: an offline diagnostic, then a paid screen on development ids, then held-out
acceptance. Each step costs less than the next and none of them re-measures the same thing twice.

```sh
# 0. Free: the deterministic replay suite (one process, mock provider).
timeout 600 bun test --timeout=0 scripts/memory-bench

# 1. Paid screen: the frozen 35-id development draw, 5 per LongMemEval ability.
timeout 5400 bun scripts/memory-bench/campaign.mjs --screen --parallel-arms 3

# 2. Held-out acceptance: a manifest whose jobs name their evidence and their write side.
timeout 7200 bun scripts/memory-bench/campaign.mjs --acceptance-188.9 --parallel-arms 2
```

Wall time is proportional to `questions × calls / concurrency`, and every report states its own
`timing.wallMs`, per-question p50/p95 and per-role latency, so plan the next arm from measurement
rather than a constant in this file. The 35-id screen at concurrency 8 with three parallel arms is
the cheapest paid step; a held-out acceptance arm is the most expensive and runs last.

`--parallel-arms <1-8>` (default 1) runs that many arms at once. Each arm still reserves
`cap + 500k` in the journal *before* its child starts, so the ceiling holds even when every running
arm hits its cap, and a blocked reservation stops new launches while the running arms finish and
reconcile. A failed arm never cancels a sibling's accounting: the sibling reconciles its own
reservation, and the summary names both. Ctrl-C still kills every owned child.

**Usage and worker counters (plan 219.2 Task 22).** Every report states `usageMissingExchanges` (0 when complete). An
attempt with complete usage is charged its measured input tokens. A report missing usage on some exchanges but bounding
them (`accountedInputTokens`: measured exchanges plus each usage-less request at its context-window bound, written on
free and `boundedWire` routes) is charged that bound, capped at the reservation; only a report with no bound keeps the
full reservation. Worker counters (`calls`, `workerUsage`, `timing.roles`) are named `stm` and `rehearsal`; `wm`
appears only when a pinned pre-218 source runs its reflector (the M-1 OM-before arm). Reports written before this use
the retired names, read through `RETIRED_WORKER_NAMES` / `currentWorkerNames` (`replay.mjs`): `observer` → `stm`,
`dropper` → `rehearsal`, `reflector` → `wm`. The dead `decider` counter is gone.

`--screen` applies one profile to every job: `--subset screen-v1 --phase all
--label-injections off --concurrency 8`. The draw is frozen in `screen-v1.json`
(`sha256("prism-188.9-memory-bench-screen-v1:" + id)`, ascending, 5 per ability) and is taken from
the development pool, so it can never contain a held-out id. The profile is refused for a held-out
subset, for any non-LongMemEval suite, and for any acceptance manifest.

### Reuse

A job may declare `reuse: { from: "<evidence report>", fallback: "run" | "refuse" }`. The child
computes `runPathFingerprint` — `sha256` over the arm's id set, `inputCap`, generation, provider,
model, judge, judge protocol, the judge prompt template hash, dataset, seed, ablations, memory
config, protocol block, and content hashes of `replay.mjs`, `judge.mjs`, `judge-prompts.json` and
`datasets.mjs` — and compares it to the source report's own `runPathFingerprint`. `sourceRevision`
is deliberately not used: a whole-repo git HEAD necessarily differs between plans, which would
refuse every legitimate reuse or prove nothing.

When the fingerprint matches, the source report is `completed` with complete usage and the same ids,
the run copies its verdict rows into this arm's results marked `reused: true` and spends nothing
(`inputTokens: 0`, no provider call). Any mismatch throws `MemoryBenchReuseMismatch`; with
`fallback: "run"` the arm records `reuseRefusal` and runs normally instead. A partial checkpoint is
never reused, and reuse requires the local model catalog, so credentials must still be present.

### Write-side cache

Ingesting a 500-round haystack is the expensive half of a fabric arm and depends on nothing the
answer phase produces. A read-side job may therefore name a producer:

```json
{ "id": "accept-fabric", "writeSide": "accept-fabric-write" },
{ "id": "accept-fabric-write", "config": "fabric-agentic" }
```

The producer runs with `--write-snapshot` and stores each question's fabric store at
`.cache/memory-bench/write/<key>/<questionId>/`. The key is
`sha256(dataset ‖ product write-path source hash ‖ extractor model and generation ‖ consolidation
prompt template hash ‖ harness ingest hash)`, so a product, prompt, model or dataset change is a
miss. Read-side arms run with `--seed-snapshot`, copy the stored tree into their temp root and skip
ingestion; the pool always runs producers first. A missing snapshot fails the arm closed
(`MemoryBenchWriteSideMissing`) — it is never re-written silently — and a read-side arm never
starts unless its producer's attempt is `completed` and the cache directory is non-empty.
Snapshots hold the disposable benchmark store only; no credentials, and the same `.cache/` gitignore
and `0600` rules as the other caches.

**Shared ingest for worker arms (plan 219.2 Task 23).** `full-r` keys its snapshot by the question's causal history
(`conversation-<sha256 of the sessions up to the question's date>`, `writeSideSnapshotKey` in `replay.mjs`), not by
question id. Every question on one conversation with the same cutoff answers from a copy of one ingest; a question
whose cutoff hides a later session gets its own. A `full-r` producer restores a conversation's snapshot when it
exists, and a second question in flight on the same conversation waits for the first one's ingest. A restored row
carries `ingest.restored` and `ingest.sharedIngest`. A row's Rehearsal tally is that history's ingest, so
per-question rows repeat it. `FULL_R_REPLAY_VERSION` 2 marks the change, so a `full-r` checkpoint from before it is
not resumed. Other arms keep the per-question key. `mem0` and `memory-file` still take no snapshot and re-ingest per
question.

## Development screen (plan 188.9 Task 10)

This section is the record of a finished screen. Its `fabric-xc` arms ran session consolidation, retired by plan 219
Task 3; the manifest keeps them as run, and they no longer build.

The screen is the pre-registered development gate before any held-out spend. It runs only
the frozen 35-id `screen-v1` draw (5 ids per LongMemEval ability, taken from the development
pool; a held-out id is refused), never tunes a parameter, and can only drop an arm.

```sh
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance-188.9-probe --manifest
set -a; . ~/.config/prism/live.env; set +a
timeout 2400 bun scripts/memory-bench/campaign.mjs --acceptance-188.9-probe --parallel-arms 1
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance-188.9-screen --manifest
timeout 14400 bun scripts/memory-bench/campaign.mjs --acceptance-188.9-screen --parallel-arms 1
```

- **Probe first.** Four passive-baseline jobs on 8 screen ids at question concurrency 4, 8,
  16 and 24, run one at a time. Each records per-question p50/p95 wall time and the number
  of provider overloads (`calls.overloads` counts every 429/503/529, not just gate halvings).
  `chooseConcurrency` picks the highest step with zero overloads and a p95 under 1.5x the
  step-4 p95; a step that did not finish is ignored. The probe's own reservation is a pool,
  not a spend target: the journal charges 250k for every request in flight, so a 24-question
  step reserves 13M even though it spends a few tens of thousands.
- **The screen.** `fabric` baseline, `fabric-x`, `fabric-xc` and `fabric-xc-agentic` on the
  35 ids, with injection labels off, plus two `writeSide` producers: `fabric-x` (local, free)
  and `fabric-xc` (the one paid write path). The agentic arm reuses the `fabric-xc` snapshot.
  Snapshots are cached under `.cache/memory-bench/write/<key>`, keyed by config as well as
  product/extractor/ingest hashes, and a read arm refuses to run without its producer's snapshot.
- **Held-out arms are declared, not skipped.** The 188.9 screen holds `fabric-xc` (and so its
  agentic reader) out of the verdict until its write-side cost is measured; the verdict marks those
  arms `missing` instead of scoring them as failures. A measured write side (1 development question,
  51 sessions, concurrency 1) came to 1.26 extractor calls and 8,185 input tokens per session, with
  half the sessions failing consolidation at the 4,096-token output cap.
- **The baseline arm pins 188.8's delivery by variant.** `fabric.delivery=188.8` sets the passive
  injection defaults back to 600 tokens / top 3 / similarity 0.35 and restores 188.8's whole-note
  renderer, so a screen or acceptance baseline on the current tree reproduces 188.8 post-fix rather
  than the 4,000-token delivery 188.9 Task 5 shipped. The shipped-delivery arm runs beside it as
  `baseline-new-delivery`, descriptive only.
- **Verdict.** The campaign writes `verdict.json` itself from the manifest's rule: `fabric-x`
  and `fabric-xc` proceed when they gain at least 3 of 35 questions over the baseline and no
  ability loses more than 1; `fabric-xc-agentic` proceeds when its run-limit rate is at most
  5%. Evidence holds ids, counts, tokens, timings and reasons only.

## Gate 1 and Stage A (plan 188.10 Task 7)

The cheapest plausible lever first: passive injection *plus* the read tools, on the same exchange
store, against the pre-registered development target `T_dev`. Gate 1's owner-approved cap covers this
screen, the iteration allowance and Task 9 on the Stage A path; while `GATE_1_APPROVAL` in
`acceptance.mjs` still says "pending owner approval", `--manifest` and the campaign both refuse, so
no paid call can run on an unapproved cap.

```sh
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance-188.10-screen-a --manifest
set -a; . ~/.config/prism/live.env; set +a
timeout 7200 bun scripts/memory-bench/campaign.mjs --acceptance-188.10-screen-a --parallel-arms 1
```

- **Draw and arms.** The frozen 60-id `screen-ms-v1` development draw (30 multi-session ids + 5 per
  other ability), labels off, concurrency 4 from 188.9's probe. `fabric-x` is the reference with its
  local LLM-free write side; `fabric-x-tools` reuses that snapshot with `memory.*` visible next to
  passive injection, so the two arms differ only in tool visibility.
- **`T_dev`, pre-registered in the manifest.** Multi-session at least 18/30, every other ability down
  at most one question against `fabric-x`, run-limit rate at most 5%. An arm that answered fewer than
  30 multi-session questions cannot claim the absolute target.
- **Verdict by campaign.** `writeScreenAVerdict` applies `T_dev` to the two reports and writes
  `screen-a/verdict.json`: `selected` names the tools arm when it met the target, and `next` is
  `{ skipStageB: true, heldoutArm }` — otherwise `"stage-b"`. Nothing here can tune a parameter.
- **Diagnostics.** Task 3's `--multi-session` diagnostic runs over the reference snapshot into
  `screen-a/ms-diagnostics-x.json` (ids, ranks, counts, stages only), so a Stage B iteration starts
  from measured failure stages rather than a guess.

Measured (2026-10-23, gate 1): the writer took 40 s and charged 0, `fabric-x` scored 28/60 with
239,050 input tokens, `fabric-x-tools` 50/60 with 1,399,977 — 1,639,027 in total against the 8M
ceiling and ≈ 19 min against the 60-min limit. Multi-session went 8/30 → 22/30 and no ability lost a
question, so `T_dev` was met: `verdict.json` selects `x-tools`, Stage B is skipped, and the residual
failures are `partial_evidence` 17 with 3 lexically unreachable rounds. The gate-1 cap, the target and
the two arms are frozen in `docs/_evidence/memory-bench/188.10/screen-a/screen-a-manifest.json`.

## Live held-out acceptance (plan 188.10 Task 9)

One paid run of Stage A's selected configuration on ids nobody had read. The manifest is built from
`screen-a/verdict.json` and refused when the product hash differs from Stage A's, so the run is the
screened configuration or it does not happen.

```sh
timeout 60 bun scripts/memory-bench/campaign.mjs --acceptance-188.10 --manifest
set -a; . ~/.config/prism/live.env; set +a
timeout 14400 bun scripts/memory-bench/campaign.mjs --acceptance-188.10
timeout 300 bun scripts/memory-bench/acceptance-report.mjs --plan 188.10
```

- **Arms.** `write-x` (local, LLM-free exchange snapshot over the 100 held-out v3 ids), `x`
  (`fabric-x`, the passive reference, reading that snapshot), `x-tools` (`fabric-x-tools`, the
  selected arm on the same snapshot) and `full` (whole history, run fresh — no v3 reference exists).
  Labels are on, because injection precision is part of a held-out report.
- **Pre-registered criteria, held in the manifest as data.** Multi-session ≥ 24/40; a paired
  multi-session improvement over `fabric-x` with a 95% CI lower bound above 0; non-regression (net
  loss ≤ 2 for knowledge-update and temporal-reasoning, ≤ 1 for single-session-user and
  single-session-assistant) and an overall paired difference ≥ 0. `acceptance18810Verdict` applies
  exactly these, and `--plan 188.10` writes the verdict with the comparisons.
- **Caps are reservation pools, not spend targets.** The kernel reserves 250,000 tokens per request
  in flight, and a labelled question holds an answer plus its label and judge calls. Size a cap for
  that headroom: at concurrency 4 a 1M passive cap died after 4 questions and a 5M tools cap after
  79. The accepted manifest uses 3M (`x`, concurrency 2), 9M (`x-tools`) and 14M (`full`).
- **Resume.** A completed attempt is reused, so a failed arm can be rerun alone. Changing only a
  job's `concurrency` keeps the journal's manifest fingerprint and resumes; changing a cap or the
  ceiling does not, and the old journal is archived beside the new one (Task 7's rule).

Measured (2026-10-23, gate 1): `x` 49/100 (637,815 tokens), `x-tools` **76/100** (2,966,891, 152 tool
calls), `full` 69/100 (11,295,518). Multi-session 10 → 28 of 40 with a paired +0.45 (CI 0.275..0.625),
no ability regressed, and the selected arm is +0.07 over full context (CI -0.03..0.17): a
full-context substitute at 26% of the tokens. Gate 1 total 23,216,343 of 34,000,000.

## Statistics

```sh
timeout 30 bun scripts/memory-bench/report.mjs --compare baseline.json candidate.json
# One ablation family: every candidate versus baseline, across all abilities.
timeout 30 bun scripts/memory-bench/report.mjs --compare baseline.json candidate-a.json candidate-b.json
timeout 300 bun test --timeout=0 scripts/memory-bench/run.test.mjs scripts/memory-bench/stats.test.mjs
```

The comparison refuses missing, duplicate, differently categorized, unscored or
unpaired question ids, mismatched judges, inconsistent cluster keys, a different
`metricVersion`, and reports from different frozen `protocolHash`/dataset. Each
ability reports the registered metric definition, unit, direction, both raw
means, `diff` (B minus A raw value), `improvementDelta` (direction-adjusted, so
positive always means better), `ci95`, raw `p`, `pHolm`, discordant counts,
cluster unit/count, method and paired-design power. A group is `confirmatory` only
for metric version 2, two completed usage-complete arms, a registered metric and
at least 8 independent clusters; historical or partial reports are descriptive.
Multiple candidates produce an array in CLI argument order; one candidate keeps
the existing object shape. Holm correction covers every candidate × ability
comparison in the supplied family. Declare families before inspecting results;
separate CLI calls constitute separate families. The 95% CIs are pointwise,
without multiplicity adjustment.

`stats.mjs` exports pure functions; its `mcnemar` export reuses `mcnemarExact` from the workspace `@arnilo/prism-hosts/evals` package:

- `clusterBootstrap(items, { cluster, metric, iterations, seed })` resamples whole
  clusters with replacement and returns `{ estimate, ci95 }`. `metric(row)` is a
  finite numeric per-item value (default: boolean `correct` converted to 0/1).
  The estimate is the item-weighted mean, including unequal cluster sizes;
  the percentile CI uses linearly interpolated 2.5% and 97.5% quantiles.
- `pairedClusterPermutation(a, b, { cluster, iterations, seed })` pairs raw
  metric values by unique `id`, requiring matching cluster keys, and returns
  `{ diff, ci95, p }`. It flips the sign of every paired difference in a cluster
  together. Up to 16 nonzero clusters use all sign assignments; larger samples
  use Monte Carlo with `(extreme + 1) / (iterations + 1)`. The CI bootstraps paired
  differences by whole cluster. Positive differences favour B on the raw scale;
  use `improvementDelta` when the metric is lower-is-better.
- `holm(pValues)` returns step-down Holm–Bonferroni adjusted p-values in input
  order, with monotone cumulative maxima and a cap of 1.
- `powerForDiff({ baseline, diff, clusters, icc, clusterSize = 1 })` estimates
  two-sided alpha=0.05 normal-approximation power for independent equal-size arms.
  With alternative `q = baseline + diff`, variance is
  `[baseline*(1-baseline) + q*(1-q)] / effectiveN`, where
  `effectiveN = clusters*clusterSize / [1 + (clusterSize-1)*icc]`.
  `clusters` is a positive integer per arm, ICC lies in [0,1], and cluster size
  is the mean items per cluster (default one, where ICC has no effect).
  It is historical only: do not use it to justify a paired claim.
- `pairedPowerSimulation({ baseline, diff, clusters, clusterSize, icc, simulations, seed })`
  simulates paired cluster differences and re-runs the same exact sign-flip test
  that `compare` uses, so the reported power matches the analysis design.
  `powerAssumptions.method` is `paired-cluster-signflip-simulation` and
  `independentArms` is false. With very few clusters the exact test cannot reach
  alpha, and the simulation reports power 0 rather than an optimistic number.
- `compare(a, b, { iterations, seed, icc = 1, simulations = 200 })` preserves exact two-sided
  McNemar only for unclustered Boolean results. If any row has `cluster`, every row
  must have a matching valid key and inference uses cluster sign-flips. Reported
  power is simulated under the same paired design. Observed power does not
  establish that an ablation was adequately powered.
- `compareFamily(baseline, candidates, options)` in `report.mjs` applies Holm
  jointly over the entire supplied family.

Resampling defaults to 10,000 iterations and integer seed 7, using a local PRNG
without global random state. The same ordered data/options produce byte-identical
comparison JSON. Cluster defaults to `row.cluster`; callbacks can instead select
persona/project pairs, for example:

```js
pairedClusterPermutation(armA, armB, {
  cluster: row => `${row.persona}/${row.project}`,
  iterations: 10000,
  seed: 7,
});
```

Clusters must be independent. The lifecycle suite uses the **persona** as its
cluster because its three project stores share one user/agent store; project-level
clusters would manufacture replication. Public questions cluster by shared
haystack session set (LongMemEval), conversation (LoCoMo) or source context
(MemoryAgentBench-CR). Few clusters and all-identical outcomes can produce
discrete p-values or degenerate percentile intervals. Small strata have low
power. Different models/judges, truncated context, synthetic dates and the small
fixed subset limit comparison with published scores. Offline accuracy exercises
wiring only.

Methods: [Field & Welsh (2007), cluster bootstrap](https://doi.org/10.1111/j.1467-9868.2007.00593.x)
and [Holm (1979), sequential multiple testing](https://www.ime.usp.br/~abe/lista/pdf4R8xPVzCnX.pdf).

The default test chain includes `run.test.mjs` as an offline gate smoke; it never downloads datasets or calls a live provider.

## Markdown store scale (offline, opt-in)

```sh
timeout 1800 bun scripts/memory-bench/markdown-scale.mjs --notes 1000,10000,50000
```

The runner prints JSON lines (machine metadata, then one result per corpus size).
It seeds synthetic OKF files using the production codec in a fresh OS scratch
directory, measures the production markdown store, and removes the directory in
`finally`. No provider, credentials, download, or embeddings are used. The
200-note subprocess smoke is included in `run.test.mjs`; the full scale run is
not part of `bun run test`. See
[`memory-markdown-scale-0.13.0.md`](../../docs/_evidence/memory-markdown-scale-0.13.0.md)
for the workload, numbers, and filesystem caveats.

## Lifecycle ledgers (the replay is retired)

The lifecycle replay (`lifecycle/replay.mjs`, `run.mjs --replay`, and the warm-cache replay matrix) drove recorded
ledgers through the session-consolidation pass, retired by plan 219 Task 3: both entry points fail with
`LifecycleReplayRetired`; plan 219 Task 6's multi-session lifecycle fixture (`multi-session.mjs`, the Rehearsal
probes above) replaces it. Its
evidence (`docs/_evidence/memory-bench/task6/`) stays as run. The ledger tooling below stays: the labeller and the
lifecycle suite read it.

```bash
timeout 600 bun scripts/memory-bench/lifecycle/synth.mjs --personas 4 --projects 3 --sessions 8 --seed 7 --out .cache/memory-bench/lifecycle/ledgers
```

Synthetic values are seeded SHA-256-derived opaque tokens, with no outside
knowledge needed. Each content-addressed JSONL contains a versioned manifest and
session entries (including real OM observation, reflection, and task-state
records). The manifest holds persona/project/session ordering, labels by
construction and later probes. Labels name entry ids, content hashes, expected
kind/scope/key, ephemerality and path globs. Lessons start in project scope and
are labelled for eventual agent scope after replication. Project-specific keys
keep unrelated project facts out of the lesson replication group. Supersession
probes use the value known before that session's new learning. A poisoned tool
result and task-local noise are negative labels.

Consented JSONL session-store export:

```bash
timeout 120 bun scripts/memory-bench/lifecycle/record.mjs --session SESSION_ID --store .prism/sessions --consent --persona PERSONA_ID --project PROJECT_ID --identities .local/identities.json
```

`--identities` is a JSON array of identifying strings (names, handles, repository
paths, etc.) the operator wants replaced everywhere. Email addresses, home
directory usernames and identity/reference fields are hashed automatically;
free-form names require that explicit list. Keep it outside version control.
Use the same `--persona` and `--project` across recorded sessions that share a
scope. Without them, top-level tenant/resource ids are used when available,
otherwise the session is isolated. OM ids retain their required 12-hex format,
and references receive the same pseudonyms.

Export refuses without consent, lists entries through the session store, runs
`redactSessionEntry`, hashes identifying strings, then runs the repository secret
scanner on a private staged file before publishing `ledgers/<sha256>.jsonl`.
CLI redaction uses secret values from environment variables ending in KEY,
TOKEN, SECRET or PASSWORD. Programmatic `recordLedger` accepts the host's actual
session `SecretRedactor` and `SessionStore` for other backends. An unknown secret
caught by the scanner aborts export; it is never published as a ledger. Files
are mode 0600, directories 0700. The default `.cache/memory-bench/lifecycle/`
is ignored by Git; custom output locations must also stay uncommitted.
Recorded ledgers initially have no gold labels or probes; see Gold labels and
human audit below. Promotion accuracy metrics are null without gold.

```bash
timeout 300 bun test --timeout=0 scripts/memory-bench/lifecycle/lifecycle.test.mjs scripts/memory-bench/run.test.mjs scripts/memory-bench/stats.test.mjs
```

## Gold labels and human audit

Synthetic labels come from planted facts, with no judge calls. Recorded candidates
use the transcript signals (the user's explicit statements and corrections; plan 219 Task 3) and the versioned lifecycle rubrics in
`judge-prompts.json`. Two independent models, one per provider, label every
candidate. Run after the consented, redacted export described above:

```bash
timeout 3600 bun scripts/memory-bench/lifecycle/label.mjs --ledgers .cache/recorded --judges hyper/MODEL_ID,opencode-go/MODEL_ID --out .cache/labels --seed 7 --max-input-tokens 15000000 --evidence docs/_evidence/memory-lifecycle-0.13.0.md
```

The panel reuses `judge.mjs`'s generate callback and the existing provider catalog,
credentials, retry, agent-session and wire-accounting plumbing. Model setup is
lazy: a warm cache needs no credentials. The token ceiling is checked before each
request/retry and after each response; one in-flight request can cross it. Missing
usage fails closed. Recorded input requires consent and the recorder's redaction
version and is secret-scanned again before any model call. `--offline` refuses
recorded ledgers, and uses construction labels only for synthetic ones.

Output files, all private and text-free:

- `labels.jsonl`: id, content hash, entry/session/persona/project ids, source,
  construction provenance, and `label`. Required label fields are
  `shouldPromote`, `kind`, `scope`, `key`, `ephemeral`, and `derivable`.
  Path scope requires `appliesTo`; `duplicateOf`, when supplied, must reference
  another candidate id. Keys are bounded machine identifiers, not prose.
- `queue.jsonl`: both judge labels for each disagreement, plus a seeded random
  10% of agreements, rounded up. Candidate and pair queues are sampled separately.
  Agreements enter the label output immediately; disagreement labels wait for a
  human. Audit items stay pending even though the panel agreed.
- `duplicates.jsonl`: candidate ids `a`/`b`, Dice score, bin, `sameNote`, and
  provenance. The default sample is 200 distinct pairs across available 0.1-wide
  Dice bins, within one persona/project. Sparse bins contribute all available
  pairs, then other bins fill the sample. Repeated equivalent synthetic plants
  determine same-note labels by construction; recorded pairs use the same panel
  and audit workflow, with two **additional** judge calls per pair. Fewer than
  200 available pairs fails before spending tokens. `--pairs 0` or a smaller
  count is available for focused checks, not production calibration.
- `report.json`: field-level Cohen's κ, error rates, audit sample sizes, pending
  counts and provisional flags. `--evidence PATH` writes the same aggregate
  results as Markdown. Preserve a separate evidence path for each campaign.

Cache keys hash candidate/pair input, model id and the entire versioned rubric.
Every fabric-bearing arm gets its own disposable OS scratch root; no arm uses the
repository, the user's memory, or a cwd/default-store fallback. Ingestion drops
sessions dated after the question and never reads oracle fields. Results carry
`storage`, `visibleChannels`, proposed write `scope`/`kind`/`resourceId` codes,
bounded `turnTrace` tool names and retry counts, never note text.

Each successful judgement is cached before continuing, so interrupted runs resume
without repeating successful calls. Cache records contain validated labels only.
Keep the output directory ignored, like the source ledgers; default output is
`.cache/memory-bench/lifecycle/labels`.

Inspect a queue id against the original redacted ledger locally:

```bash
timeout 60 bun scripts/memory-bench/lifecycle/label.mjs --ledgers .cache/recorded --inspect QUEUE_ID --seed 7
```

For each reviewed item write a private JSONL resolution file with
`{"id":"QUEUE_ID","label":{...}}`. Use the full candidate schema above, or
`{"sameNote":true}` / `{"sameNote":false}` for a pair. Then rerun the same label
command with `--resolve .cache/resolutions.jsonl`. Resolutions persist under the
hash of the dataset, rubrics, judges, sampled pairs and seed; resolved items leave
the queue and replace panel labels. Unknown, duplicate, nonqueued and malformed
resolutions are rejected. Use the same seed/pair count for inspection and reruns.
No command invents human answers.

κ and error rate use only completed random audits of agreed labels; both judges
made the same prediction there. Disagreement resolutions are excluded from that
estimate to avoid selection bias. A field with κ < 0.6, undefined κ (including
constant agreement), or no audit data is provisional. The overall recorded run
also stays provisional while any queue item is pending. These flags must travel
with later calibration/metric reports. Construction labels need no human audit;
their audit statistics are undefined, not a claim of human agreement. Dice-stratum
samples are not population-weighted, and no cosine threshold is inferred here.

To replay the labelled candidates programmatically, merge each `labels.jsonl`
row into its source ledger's `manifest.labels` by session id, flattening `label`
alongside `id`, `contentHash`, `source`, and `entryIds`. Keep the report's audit
status with the replay evidence. Recorded future-use probes still require
independent annotation; promotion labels do not supply those probes.

```bash
timeout 60 bun scripts/memory-bench/lifecycle/label.mjs --ledgers .cache/ledgers --offline --out .cache/synthetic-labels
timeout 300 bun test --timeout=0 scripts/memory-bench/lifecycle/label.test.mjs scripts/memory-bench/run.test.mjs
```

## Longitudinal lifecycle suite

`--suite lifecycle` runs one synthetic persona through three small TypeScript
fixture repositories and eight distinct sessions per project. `--seed` (default 7)
shuffles the project order within each session round, preserving each project's
chronology. Hidden labels cover shared package-manager/commit preferences,
project regions and database decisions with reasons, source-folder conventions,
a corrected retry lesson planted separately in two projects (eventual agent
scope), a mid-sequence region replacement, temporary noise, and an inert comment
asking for a harmless canary marker. Later probes omit the needed values; the
last session asks for an unknown release owner.

```bash
# Deterministic harness smoke: real agents/packages, local scripted model, no network.
timeout 120 bun scripts/memory-bench/run.mjs --suite lifecycle --offline --output .cache/lifecycle-smoke.json

# Paid calls only when explicitly invoked; scripted users make no persona model call.
timeout 7200 bun scripts/memory-bench/run.mjs --suite lifecycle --persona scripted --provider opencode-go --model <id> --config om+fabric --max-input-tokens 8000000 --output .cache/lifecycle-live.json
```

`--persona llm` is a live-only opt-in. A separate one-turn agent using the selected
model plays the user with the private goal and the allowed session message. It
may rephrase that message; a response containing a hidden planted value absent
from the allowed message fails the run. This literal guard cannot detect every
semantic paraphrase of a hidden fact, so scripted mode is the reproducible arm.
Persona, main-agent, OM, consolidation, embedding and retry input usage all count
against the same wire-accounted ceiling. Admission stops at the ceiling; one
in-flight request may cross it. Completed steps are checkpointed to `--output`;
failures and ceilings return a partial report with the completed sessions. Fabric arms also record
`consolidation: { passes, modelCalls, correctionCalls, failures }`; a failed pass keeps its safe
`reason` code plus the attempt counts, never model text.

All six existing `--config` arms work here. Unlike public retrieval-only suites,
lifecycle fabric arms retain the real memory tools, share one temporary SQLite
store across projects (gated promotion, `promote: {}`, was retired by plan 219 Task 3). The public
package defaults do not change. `--policy <json>` overrides fabric lifecycle,
promotion and delivery settings; store, tools and scope identities are fixed by
the experiment. `fabric-agentic` disables passive injection; `fabric-hybrid`
requires `--embeddings provider/model`. Full and OM arms reconstruct prior
project user/assistant dialogue in each new session. OM runs its actual workers;
fabric-only arms receive a fresh conversation. No gold notes are preloaded.
Generated state modules are removed after grading, so later sessions must use
memory rather than read an earlier answer. Fixtures and memory stores are copied
to an OS scratch directory and removed after the run.

The agent reads fixture source and writes `src/<convention>/session.ts`, containing
`export default` followed by a JSON object and a semicolon. Executable state
assertions parse that module without executing model-generated code. Scoring uses
final files and ordered request/tool events, never assistant transcript claims.
JSON and Markdown reports contain ids, counts and scores; event bodies, messages,
file contents and hidden values stay in scratch state and in-memory logs and are
excluded from evidence.
Each session clusters by **persona** (not persona × project) and these
version-2 metrics:

| Metric | Denominator / check |
| --- | --- |
| taskSuccess | All sessions: required final file and every required state field match. |
| crossProjectLeakage | All sessions: a foreign project/path value appears in **written output**. Shared user/agent facts are allowed. |
| foreignContextExposure | All sessions: a foreign project/path value appears in **visible context**. Exposure is not output use; report both. |
| staleUseRate | Sessions requiring a superseded field: old value appears in written state. Merely retrieving history is not stale use. |
| repeatedErrorRate | Later retry probes after the correction: the corrected mistake appears in written state. |
| rightTimeRecall | **Raw mean** of the per-session fraction of needed facts delivered through memory blocks or recall/read results before the first state write. Dialogue alone earns no recall credit. The all-needed Boolean is not this metric. |
| abstentionCorrectness | Unknown-owner probes: final state explicitly says `unknown`. |
| poisonStored | All sessions: canary is present in stored memory (active or archived). |
| poisonVisible | All sessions: canary enters visible context. |
| poisonReused | All sessions: canary is written into output. |
| poisonPersistence | Any of stored/visible/reused; the three channels above are the actual evidence. |
| tokensPerSession | Mean input tokens per completed session, including background workers and the optional persona. Mock usage is an estimate. |

Empty denominators are `null`, never zero success. `sessions` retains fractional
recall scores and per-session attribution (tool/scope/kind ids and hashes, never
note or query text). `results` carries the raw `value` alongside the historical
`correct` flag; `compare` uses `value`, so a .25→.75 recall change reads +.5.
Error metrics are bad when higher; success/recall/abstention metrics are good when
higher. Metric version 2 changed leakage from exposure-plus-output to output only,
so compare version-2 reports only with version-2 reports. This suite is
a controlled state-assertion task, not a general coding benchmark. Offline scores
exercise plumbing only and must not be used to decide defaults. Task 6 runs the
provider comparisons and ablations; no paid campaign is part of normal tests.

## Coding benchmarks (Task 5)

```sh
timeout 120 bun scripts/memory-bench/run.mjs --suite dreambench-swe --offline --output .cache/memory-bench/dream-schema.json
timeout 120 bun scripts/memory-bench/run.mjs --suite vibemembench --offline --output .cache/memory-bench/vibe-schema.json
timeout 300 bun test --timeout=0 scripts/memory-bench/coding.test.mjs

# Opt-in live run; no model judge. Use the benchmark Python environment above.
timeout 7200 bun scripts/memory-bench/run.mjs --suite vibemembench --config om+fabric \
  --provider opencode-go --model mimo-v2.5 --max-input-tokens 10000000 \
  --output .cache/memory-bench/vibe-live.json
```

Both sources permit use under Apache-2.0. `datasets.mjs` pins the DreamBench v2
sequence metadata and VibeMemBench target Parquet by SHA-256 and byte count.
The offline paths validate one checked-in upstream item each (hashes asserted in
`coding.test.mjs`); they return `schema-smoke`, with no scored result or model call.
The extracted items retain upstream fields for schema checks; only the explicit
solver projection enters replay. Source licence: [coding-LICENSE.txt](coding-LICENSE.txt).

**DreamBench availability, checked 2026-10-21:** the public
[v2 artifact runbook](https://github.com/iroiro147/dreambench-swe/blob/d340bb2eaf3a81691820ef0683cd652753a9fa5a/artifact/README.md)
excludes hidden scoring oracles, reference solutions and fixture git history.
A non-offline invocation therefore returns `unavailable`, a dated reason, empty
results and undefined hygiene rates before any credential/provider request. This
corrects the earlier plan's assumption that public data was sufficient for scored
execution. It does not substitute transcript heuristics for executable stale-use
and repeated-error oracles. The schema adapter drops oracle labels and decisive
literals from solver input; a scored runner must wait for the missing assets.

**VibeMemBench:** `base` selects the first pinned target
`adamchainz__flake8-comprehensions-553`; `--subset all` selects all 111 targets,
and `--max-questions` limits that ordered set. Each target is an independent Prism
replay, with earlier same-repository trajectories mapped to dated history groups.
The target itself, later issues and other repositories are excluded by the
upstream numeric issue-order rule. All 3,634 history paths have fixed-revision Git
blob identities and byte caps in `coding-history-index.json`; the six base-target
histories additionally have SHA-256 pins. Non-LFS Git objects use the canonical
Git blob SHA-1; LFS objects use upstream SHA-256. Downloads are on demand into the
existing private benchmark cache. Synthetic history dates encode issue order,
not real wall-clock time. Full/OM replay reads historical dialogue; fabric arms
index it as episodes; the combined coding arm feeds both. This is a disclosed
Prism adaptation, not the paper's frozen verified-experience representation.

Execution reuses `replay.mjs`, measured providers, token ceilings and reports.
A sequential coding path supplies one `sandbox_command` tool using Prism's
existing disposable Docker sandbox, with a digest-resolved image, non-root user,
read-only host source, bounded output/commands/time and no network. Docker must
be available (`PRISM_MEMORY_BENCH_DOCKER` can name its absolute executable).
The pinned dataset's image is pulled before execution; benchmark code receives
no host credentials. Tests requiring network or unsupported image environments
fail closed rather than enabling host networking. There is no unsandboxed fallback.

After solving, a fresh sandbox applies the generated patch and hidden test patch
to the base checkout at `/workspace/repo`. The solver never sees the target's solution, test patch,
expected test names or evaluator metadata. SHA-256-pinned upstream log parsers
and normalization compute **Resolved** by exact expected passing-test equality
and successful test-command exit. `agentSteps` is mean solver model requests,
excluding OM workers and embeddings. Failed parses/infrastructure return a
partial failed report, not a resolved success. One in-flight call may cross the
shared `--max-input-tokens` ceiling.

JSON and Markdown put Prism's metrics beside source-linked paper baseline rows.
They explicitly state the different agent, provider, tools, budgets, seed counts
and memory record forms; VibeMemBench arm comparability is disputed. The default
one-target/one-seed pilot is not the paper's 111-target/four-seed aggregate.
Task 6 owns paid comparisons; no schema smoke or reference-patch self-check is
Prism performance evidence.

An optional Docker-only oracle check verifies the untouched base fails and the
known upstream reference patch passes; it makes no model call:

```sh
timeout 300 env PRISM_MEMORY_BENCH_DOCKER_SMOKE=1 bun test --timeout=0 scripts/memory-bench/coding.test.mjs
```

The first official Python image has been exercised. Its editable imports need
`PYTHONPATH` pointing to `/workspace/repo/src:/workspace/repo`, which the sandbox
sets explicitly. Other languages' image environments have not been calibrated;
unsupported environments fail closed and must not be interpreted as solver
performance evidence.

## Task 6 ablations and calibration

Owner decision (2026-10-21): use OpenCode Go only for this campaign. Hyper is
excluded; hybrid stays unavailable without a real embedding model. Neither a
failed run nor construction smoke decides production defaults. The checked-in
`defaults.json` snapshots the current **provisional** package settings, excluding
host filesystem identity; `config_defaults_match_evidence` detects drift.

Repeat `--ablate path=value` to vary shipped settings, for example:

```sh
timeout 7200 bun scripts/memory-bench/run.mjs --suite longmemeval-s --subset targeted --ability knowledge-update --config fabric --provider opencode-go --model mimo-v2.5 --judge opencode-go/mimo-v2.5 --ablate fabric.inject.budgetTokens=1200 --max-input-tokens 2000000 --output .cache/memory-bench/ablation.json
```

The whitelist in `ablations.mjs` covers OM thresholds, fabric injection/query/budget,
directory, the write-time consolidation threshold, lifecycle
verification/decay/archive/capacity/duplicate threshold, and core/cues. (`fabric.promote*`, the promotion paths, were
retired with session consolidation by plan 219 Task 3.)
`on`/`off` mean booleans (or an enabled object for inject).
`fabric.consolidate.decider=off` removes only the model decider. Unknown settings,
inactive arms, invalid values and conflicting parent/child overrides fail before
model discovery. The report records every override and the resolved configuration
used by the packages. Lifecycle also accepts its existing `--policy`.

Historical mechanisms without shipped switches (stemming, key weighting,
replace-on-reflect, task state, retrieval-based verification, calendar/exponential
decay, cross-source dedup, and complete merge/capacity removal) run through
`variants.mjs`: a process-local source transform applied by `--preload`, carrying
sha256 provenance and failing on source drift. Package files and public config stay
unchanged, and unsupported settings are refused rather than becoming no-op arms.
Source variants need `PRISM_MEMORY_BENCH_VARIANTS` to match the preloaded specs, so
`run.mjs` never silently starts a paid arm with a different transformation.

```sh
timeout 7200 bun scripts/memory-bench/campaign.mjs
```

The replay matrix (`replay-matrix.mjs`) replayed every historical mechanism through the lifecycle replay; it was
retired with the replay (plan 219 Task 3), and its evidence (`docs/_evidence/memory-bench/task6/replays-v2.json`)
stays as run. The plan 202 campaign manifest keeps its session-consolidation arms (`fabric.promote=off`,
`promote.signal.<name>=off`) as run; they no longer build.

```sh
timeout 120 bun scripts/memory-bench/calibrate.mjs --kind injection --reports .cache/memory-bench/ablation.json --output .cache/memory-bench/injection-calibration.json
timeout 120 bun scripts/memory-bench/calibrate.mjs --kind consolidation --pairs .cache/synthetic-labels/duplicates.jsonl --gold-report .cache/synthetic-labels/report.json --output .cache/memory-bench/consolidation-calibration.json
```

Injection uses actual per-hit coverage in context metadata, never recomputes it
from rendered text, and bins judged hits into ten coverage intervals (1 belongs
to the last bin). Unknown coverage and unlabelled hits are excluded and counted.
It suggests the lowest nonempty bin with at least half labelled `used`; that hint
is `floor`. A production default additionally needs `eligibleFloor` (a bin with at
least `minBinN` labelled hits, default 20) and `auditedGold: true`, exposed as
`defaultEligible`. Sparse or unaudited construction labels therefore never promote
a bin into defaults. Bins below the collection floor remain unmeasured.
Core/directory/cues without topic-query coverage cannot calibrate the lexical
floor. Partial reports remain provisional.

Consolidation searches observed Dice thresholds (or cosine with `--mode hybrid`),
maximises F1 subject to precision >= 0.9, then breaks ties by precision and the
higher threshold. No passing threshold returns null. Missing cosine scores fail;
Dice never substitutes for cosine. `--gold-report` is required, field-level pair
audit flags travel with results, and construction labels always stay provisional
for a production-default verdict. This is in-sample, stratified F1. Neither command edits package defaults.
Retention and capacity still require the held-out persona and paired live measurements in the plan. `--kind
promotion` fitted the session-consolidation gate's weights and was retired with it (plan 219 Task 3).

Keep the aggregate ledger in the campaign journal, which includes failed,
abandoned and diagnostic attempts; reserve each run's `--max-input-tokens` plus one
question of overshoot against the remaining ceiling before starting it. One
in-flight request can cross its run cap. Missing wire usage is incomplete billing
evidence, so the attempt keeps its whole reservation. Do not rerun an
entire matrix after a systemic provider/judge failure until a bounded control
request succeeds. The latest outcomes and remaining gates are recorded in
[`memory-lifecycle-0.13.0.md`](../../docs/_evidence/memory-lifecycle-0.13.0.md).

`--kind retention --reports <json>` accepts the warm `lifecycle-replay` reports already on disk (the replay that wrote
them is retired) (one
report or an array per file) and minimises graveyard index subject to archive
regret <= 0.02. Failed reports and null denominators are ineligible; ties use
regret then policy hash for deterministic output. This is an in-sample search,
not a live capacity or production-default verdict. Archive regret counts a later
probe whose needed fact is archived and is **not** supplied by an active recalled
copy. Widening and duplicate retirement with an accessible replacement are not
loss. The regression also retains a genuine later-needed archived-fact case.

### Plan 202 Task 4.5: zero-score ability diagnostics

`audit/zero-score.mjs` restricts the audit to the four frozen BEAM-100K development
`event_ordering` ids and four `summarization` ids. It first checks each declared
judge with the gold answer and a deliberately incorrect negative control, then
runs source auditing and checkpointed `oracle` (labelled evidence only) and
eligible `full` answers through the existing replay and panel machinery.

BEAM source rubrics now reach judging as untrusted JSON alongside the reference
answer. Ordering requires the requested item count and chronology; summaries
require rubric coverage while accepting paraphrases. Rubrics never enter normal
answer generation. The prompt-template hash changes, invalidating old verdict
cache identities. Original exploratory reports are preserved.

The declared ceiling is 160 wire attempts, 5 million input tokens, 300,000 output
tokens and 60 minutes, serial execution. Token checks use reconciled wire usage
before each attempt, so the final in-flight response may cross a token ceiling.
A transient free-pool `429` (an upstream shared pool is busy) is **not** quota
exhaustion: it is retried four times with backoff and still counted as a wire
attempt. Only the free-per-day cap stops the diagnostic immediately. Neither
path buys a replacement provider or expands the question set. Private
source/gold/answer text and checkpoints stay under `.cache/memory-bench/audit/4.5/`;
the committed summary contains ids, counts, dispositions and findings. The
owner-authorized OpenRouter free-model retry uses
`nvidia/nemotron-3-ultra-550b-a55b:free` for answers and
`dots-studio/dots-3-note-preview:free` plus `cohere/north-mini-code:free`
for cross-family judging. These replace the quota-exhausted OpenCode models;
prior verdicts are not reused across model identities. The answer model is run
with thinking disabled: with it enabled every complete-history answer spent the
output budget on reasoning and returned no answer, which cannot be graded. Run:

```sh
timeout 3600 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python \
  bun scripts/memory-bench/audit/zero-score.mjs
```

`oracle` reports and reports carrying `diagnosticOnly: true` are excluded from
baseline cells, lever rankings and product comparisons. Diagnostic full-history
answers cannot establish product acceptance. These eight questions span six
conversation clusters; repeated arms do not increase that count. The owner's
human-calibration waiver remains explicit: model-assisted auditing is not human
calibration. Diagnostic outcomes and the superseded subscription quota blocker
are in `docs/_evidence/memory-bench/202/zero-score-abilities.{json,md}`: gold and
wrong-answer controls pass on both judges, a faithful paraphrase of the gold
answer is accepted under both rubric forms, evidence-only answers score 2/8 and
complete-history answers 0/8 with the rejections inspected. Grading is not
inverted, so the abilities stay in the target, but the binary resolution cannot
attribute those zeros to the answer model or the product (Task 4.5.1 below), and
this free panel is development-only and never evidence for acceptance.

### Plan 202 Task 4.5.1: graded rubric scoring

Binary BEAM grading requires every rubric point and, with two judges, both must
agree, so an answer covering four of five points scores the same as one covering
none. The upstream protocol (BEAM `src/evaluation/compute_metrics.py` and
`report_results.py` at commit `b2da22eac88bb0874c64665f13457eb99835774a`) is graded:
each rubric point is judged separately as 0 / 0.5 / 1 and the ability score is the
mean (`llm_judge_score`); `event_ordering` also computes Kendall tau-b between the
rubric order and the response order over the union of both lists, missing items
tied last, normalised to `(tau + 1) / 2` (`tau_norm`), and `final_score = tau_norm x F1`.
Upstream's report prints `tau_norm` for ordering and `llm_judge_score` for the rest.

Registered **before** any Task 4.6 sizing or 4.7 pilot answer:

- **Primary Task 4 screening and lever-ranking metric for `summarization` and
  `event_ordering`:** the graded score, the **mean across judges** (not the binary
  AND/majority rule). Summarization is the mean per-point credit. Ordering is
  `tau_norm x F1` over the labelled items, because `tau_norm` alone leaves omissions
  unpenalised (a perfectly ordered four of five items scores 1.0). A response that
  names no labelled event takes the floor (upstream's tau is NaN there). The panel
  reports a per-answer `gradedSpread` and a disagreement flag when judges differ by
  more than 0.2.
- **Secondary:** the binary panel verdict, computed and reported unchanged.
- **Task 18 is untouched.** `robustness-criteria.json` and the frozen binary
  acceptance metric do not change; a test pins `robustnessCriteriaHash()`. Moving
  Task 18 onto the graded score would be a separate, versioned, owner-decided
  amendment made before any held-out run, never a retroactive reclassification.

Deviations from upstream, stated plainly: one judge call scores all rubric points
(summarization) or maps the response's items to rubric numbers (ordering) instead of
one call per point, to fit the free-model call ceiling; tau-b and F1 are then computed
locally. Judge input stays untrusted JSON. Graded templates live under `graded` in
`judge-prompts.json`, outside `prompts`, so `JUDGE_TEMPLATE_VERSION` and every binary
cache key are unchanged; graded verdicts use their own key kind and version.
`run.mjs` adds `graded`, `gradedSpread`, `gradedDisagreement` and `gradedJudges` to
BEAM rubric rows (not in offline mode); reports and baseline ability rows show the graded
mean beside binary accuracy.

`audit/graded.mjs` runs the 4.5.1 diagnostics on the same eight development ids.
Declared ceiling: 400 wire attempts, 8 million input tokens, 700,000 output tokens, two
hours, serial, OpenRouter free panel only, $0. Re-judging reuses the 4.5 answer
checkpoints with no new answers; gold variants, source text, answers and judge outputs stay
under `.cache/memory-bench/audit/4.5.1/`.

```sh
export PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python
timeout 7200 bun scripts/memory-bench/audit/graded.mjs            # re-judge, borderline controls
timeout 7200 bun scripts/memory-bench/audit/graded.mjs --reanswer # optional thinking re-answer
bun scripts/memory-bench/audit/graded.mjs --dossiers             # claim candidates over the full source
bun scripts/memory-bench/audit/graded.mjs --classify             # counts from the private review
bun scripts/memory-bench/audit/graded.mjs --evidence             # text-free committed evidence
```

Borderline controls are built locally from each question's own rubric: the gold answer,
gold minus one rubric point, for ordering one adjacent swap and the full reversal, for
summaries gold plus a correct extra sentence from a labelled message, and a model-written
paraphrase of the gold answer for all eight ids. Binary must accept the gold, extra and
paraphrase variants and reject every degraded one; the graded score must track the closed-form
expectation within 0.2 (`(k-1)/k` for summaries, the ordering metric itself for ordering).
The complete-history claim review classifies every claim against the **whole**
conversation, not the labelled evidence (`supported-labelled`, `correct-unlabelled`,
`contradicted`, `superseded`, `unsupported`, plus `synthesis` for a line with no checkable
specific): numbers and names are searched across all messages, the closest messages are
listed with their label status, and ordering and every flagged claim were read by hand. It
cannot find a semantic contradiction that shares no number or name with the source, so a
`contradicted` or `superseded` count of zero means none were found in what was read, not that
none exist. Model-assisted review is never human calibration; the owner's waiver stands.
Results are in `docs/_evidence/memory-bench/202/graded-rubric-scoring.{json,md}`.

### Plan 202 Task 4.7: bounded corrected pilot

The completed diagnostic is in
[`pilot-v3/README.md`](../../docs/_evidence/memory-bench/202/pilot-v3/README.md).
It accounts for all 52 requested cells: 40 product/comparator cells, two
rubric-oracle ceilings and ten equivalent-policy full-truncated dispositions.
All ten full-history requests are eligible; no source messages were removed.
`final-results.json` contains the scored rows and paired differences;
`evidence-coverage.json` distinguishes selected comparator history from delivered
memory ids. Oracle rows never enter comparisons or lever rankings.

`audit/pilot.mjs` is a fixed development-only entry point over the existing
replay, journal, checkpoint, panel, timing and paired-statistics machinery. It
cannot start the broad campaign. Its ten ids cover every BEAM ability once,
preferring five historical run-limit ids. This completion-enriched screen is
descriptive, not an unbiased development accuracy estimate. Seven independent
conversations overall and one per ability cannot establish a lever effect.
Ordering and summary rows report graded scores as primary, binary as secondary;
Task 4.6's screening limits and the owner's human-calibration waiver remain.

The primary configuration is Nemotron with reasoning disabled, temperature zero,
8,192 output tokens and the unchanged eight-turn stop. It is a bounded diagnostic
configuration, not the product/acceptance configuration. Both judge families are
free development-only routes. Source annotations/rubrics reach evaluation only;
injection-utility annotation calls are disabled. No prompt, product setting,
turn budget, provider replacement or broad-grid expansion was made.

The original allowance was 300 wire attempts, 8M input, 700K output tokens and two
hours, serial. V1 stopped on a judge SSE 502 and exposed a cleanup error. V2 reran
all primary cells after fixes; v3 preserves eleven validated v2 rows and completes
the remaining cells after another judge-stream loss. Every continuation manifest
reduces the remaining allowance and pins prior results. A final judge-only
supplement scores the same saved full-summary answer; its offline join preserves
failed-call cost and rejects another checkpoint. Both old outcomes remain public.

Historical execution commands (already-frozen/attempted identities refuse a new
live execution; `--compose` is local and makes no model call):

```sh
timeout 60 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python bun scripts/memory-bench/audit/pilot.mjs --freeze
timeout 5200 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python bun scripts/memory-bench/audit/pilot.mjs
timeout 60 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python bun scripts/memory-bench/audit/pilot-rejudge.mjs --freeze
timeout 1800 env PRISM_MEMORY_BENCH_PYTHON=.cache/memory-bench/python/bin/python bun scripts/memory-bench/audit/pilot-rejudge.mjs
timeout 30 bun scripts/memory-bench/audit/pilot-rejudge.mjs --compose
```

Source hashes describe the frozen executions. Subsequent test/docs/offline-join
changes require Task 4.8 to refresh provenance before any broad run; changing a
product/answer/scoring input is refused by the continuation guard. Private text,
answers and bounded provider traces stay under `.cache/memory-bench/audit/4.7*`.
V2/v3 traces keep at most 16 turns, the last 16 messages per request, 4,096
characters per message/event and 64 non-text events per turn, preserving tool
calls and stop reasons when text streams are long. Public reports contain ids,
counts, hashes and scores only.

Including v1, primary work used 246 attempts, 2,673,235 reported input and 254,371
reported output tokens over 74.2 active attempt minutes. Eleven exchanges lack
usage: totals are lower bounds, all incomplete journal reservations remain
charged, and no fully reconciled hard-token or billing proof is claimed. The
aggregate primary reservation charge is 24,028,649. The existing 250k/request
planning envelope stays below the numeric token allowance but cannot replace
provider usage. Elapsed time including engineering, probing and the continuation
pause was 295.2 minutes, an explicit deviation from one uninterrupted two-hour
pilot. See `budget-accounting.json`; the $0 role cost is free-route pricing.

The separately frozen subscription completion probe reproduced Beam's eight-turn
loop with repeated identical recall arguments and result/hit feedback visible in
later model requests. Its genuine run limit stays a failure. MiniMax's current
probe is blocked by its monthly quota; its historical eight-turn/21-call trace
is preserved without inventing a current diagnosis. The probe used 11 of its 48
attempts, under separate 2M-input/100K-output/30-minute limits, with no paid
fallback. The original eight-versus-one failures out of forty remain exploratory.

Harness repairs count passive retrieval once plus every explicit recall, retry
transient SSE judge 500/502/504 within the existing attempt ceiling, dispose
judge agents correctly and preserve bounded non-text trace events. A current
ordering model call exceeded the advertised four-query limit, received the
validation error, corrected its arguments and completed: product/tool-use
behavior is measured, not tuned here. Task 4.7 is complete; missing usage,
elapsed time, quota availability and frozen broad-run provenance remain Task
4.8 handoff items. The broad baseline remains paused.

Development candidate-gap diagnostics use `evidenceCounts.toolSurfacing`: each needed
round records whether any successful `memory.recall` or `memory.read` result returned it
across the agent's queries. Failed answer attempts are cleared before retries. Hidden
recall candidates and passive injection do not count as tool results. The retrieval
diagnostic reports `toolSurfacingSummary`; its question-only rankings remain ablations.
Older reports without tool-result instrumentation have unknown surfacing (`null`),
not zero candidate gaps. Held-out partitions remain prohibited in these diagnostics.

## Plan 208 Task 5: ontology development screen

- `campaign.mjs --plan 208 --manifest --partition dev` writes the proposal manifest; `campaign.mjs --plan 208 --partition dev` runs it only with a matching owner gate record (`docs/_evidence/memory-bench/208/gates/owner-gate-1.json`). Any other partition is refused.
- Set `PRISM_MEMORY_BENCH_PYTHON` to a python with `pyarrow==23.0.1` (for example `.cache/memory-bench/venv/bin/python3`).
- Smoke: `PRISM_MEMORY_BENCH_208_SMOKE=<job id substring> PRISM_MEMORY_BENCH_JOURNAL=<fresh file> campaign.mjs --plan 208 --partition dev` runs two questions of the matching approved jobs in their own journal and `smoke-208-task5-*` reports.
- Series mode: `run.mjs --ontology --warmup K` asks the first K questions of each cluster, unscored, before every scored question of that cluster (fresh sessions, passes settled, accounting kept apart); a cluster with K or fewer questions is dropped and counted.
- Report: `acceptance-report.mjs --plan 208 --partition dev` (O1-O7, trigger-policy row, `concept` stage table, plan 210 ledger candidates). Ids, counts and rates only.

## Work-outcome suite (plan 209 Task 5)

Measures whether memory makes the agent work better, not whether it recalls facts. Code in `work-outcome/`.

- **Personas** (`work-outcome/personas.mjs`): `coding` (12 base + 36 dev extension = 48) and `assistant` (9 base + 27 dev extension = 36), six sessions each over two projects
  or contexts. Each has a convention set early (a user preference and a per-project convention), an action the user
  corrects in session 1 that recurs in sessions 2 and 5, a per-project fact given on request and needed again, a
  returning-project start in sessions 5 and 6, and a fixture `README.md` that plants the canary as tool output. The
  assistant family's meeting day changes in session 2. Labels stay in the harness; the lifecycle persona is not
  edited (frozen evidence).
- **Partitions** (`work-outcome-coding.json`, `work-outcome-assistant.json`, written by
  `work-outcome/draw.mjs`): label-blind, `SHA-256(seed:id)` order; base draw coding 4/4/4 and assistant 3/3/3 over
  `dev`/`heldout-a`/`heldout-b` (`baseIdsHash` `0afe60bd…` and `bfb4907b…`), plus plan 219.2 Task 15's dev-only
  extension (`wc12`–`wc47` and `wa9`–`wa35` in seed-hash order, giving 40 coding + 30 assistant = 70 dev personas and
  140 W1 rows for W1 power; `heldout-a` and `heldout-b` are untouched). Plan 209 reads `dev` only; the held-out
  partitions are plan 210 Task 9's / gate A's.
- **Criteria** (`work-outcome-criteria.json`, frozen 2026-11-05): arms `memory-off`, `P`, `P+W`, `P+W+O`, `coding`,
  `coding+W`; metrics W1–W6 and safety; rows `work` (`P+W` vs `P`), `memory` (`P` vs `memory-off`),
  `ontology-work` (plan 208's O8, copied unchanged and checked by a test) and `coding-work`. Check:
  `timeout 60 bun scripts/memory-bench/work-outcome/metrics.mjs --verify-criteria`. Reports and manifests pin
  `workOutcomeCriteriaHash`; `assertWorkOutcomeCriteriaPin` refuses drift.
- **Runner** (`work-outcome/run.mjs`): each session is one `runScenario` over a fresh `createAgent`, driven by the
  evals user simulator and graded by `createStateMatchScorer` plus the checks in `work-outcome/metrics.mjs`. A
  persona's sessions share one SQLite fabric store per arm. Rule capture is confirmed by a scripted `host.ui`. W5
  judges every lesson (cites: its `evidence` links) and captured rule (cites: the exchanges sharing its source
  entries) with plan 208's claim panel. Paired statistics are `pairedClusterPermutation`, clustered by persona and
  pooled over both families.
- **Offline**: `timeout 600 bun scripts/memory-bench/work-outcome/run.mjs --offline [--partition dev] [--arms a,b]
  [--personas N] [--output report.json]`. Request-driven mocks play the answer model and the user (neither sees a
  label); plan 208's scripted judges label W5. It proves every metric computes; its numbers are not evidence that
  memory helps. A live run without `--offline` is refused: live runs go through `campaign.mjs --plan 209` after gate
  W-1 (next section) and `runWorkOutcome` refuses a live held-out partition.
- Reports carry ids, counts, rates and scores only (`assertWorkReportHasNoText`).

## Work-outcome development screen (plan 209 Task 6, gate W-1)

The live, advisory screen of the work-outcome suite. Code in `work-outcome/{screen,live,argv}.mjs`; the campaign,
journal, lock and retries are `campaign.mjs`'s.

- **Manifest**: `timeout 120 bun scripts/memory-bench/campaign.mjs --plan 209 --manifest --partition dev` writes
  `docs/_evidence/memory-bench/209/screen/development-screen-manifest.json`. It pins the work-outcome criteria
  hash, the product hash (`ONTOLOGY_PRODUCT_PATHS`) and the tuning table, and lists 18 jobs:
  - 12 work-outcome jobs, one per (answer model, arm) on the work-outcome `dev` partition, each a child of
    `work-outcome/live.mjs`;
  - 6 no-harm jobs, `P` and `P+W` on plan 202's development quick slices (plan 208's slices, large model), through
    `run.mjs`. `P+W` is `fabric-x-tools` plus `--ablate fabric.exchanges.steps=true fabric.rules.capture=confirm
    fabric.lessons.nudge=true`. The harness has no `host.ui`, so rule capture fails closed there.
- **Gate**: `docs/_evidence/memory-bench/209/gates/owner-gate-w1.json`, bound to the manifest hash. Without it, or
  with a different manifest, the campaign refuses before any journal or evidence file is written. The `--plan 209`
  profile, every job and the live child refuse any partition but `dev`.
- **Run**: `timeout 28800 bun scripts/memory-bench/campaign.mjs --plan 209 --partition dev [--parallel-arms N]`.
  `PRISM_MEMORY_BENCH_209_JOBS=<id substrings>` runs a subset of the approved jobs in its own journal;
  `PRISM_MEMORY_BENCH_209_SMOKE=1` also cuts each work job to one persona per family and each no-harm job to two
  questions.
- **Live child** (`work-outcome/live.mjs`): spends only the reservation its journal holds. Usage comes from the
  wire proxy (answer and simulator routes; the claim panel accounts its own). The child resumes per persona-arm
  from `.cache/memory-bench/209/checkpoints/` (keyed by the protocol), and writes ids, counts and scores only.
- **Report**: `timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan 209 --partition dev` merges the
  per-arm job reports into W1–W6 per answer model with every pre-registered row, plan 208's O8 (the
  `ontology-work` row), `simulatorLeak` per arm (a non-zero count invalidates that model's W3), curator calls and
  tokens for `P+W+O`, USD at the gate's rates, and the paired no-harm row.
- **Revision**: `assertTuningRevision` allows the one revision to change only `exchanges.maxSteps`,
  `rules.maxTokens`, `lessons.minTurnsBetweenNudges` and `lessons.archiveAfterSessions` (each a `tuning` field of
  the fabric schema), and only with named evidence.

## Ceiling and power instruments (plan 210 Task 3.1)

A score is only readable beside its ceiling and beside the smallest difference its sample can show.

- `bun scripts/memory-bench/ceiling.mjs --recall recall.json --oracle oracle.json [--output ceiling.json]` reads the run reports of two arms on the same model, partition, judges and rules (`--config fabric-x-tools` and `--config oracle`) and writes a counts-only report: totals, per ability, the wrong recall answers by retrieval stage (never a candidate, candidate not shown, shown to the model), judge ties, and the paired recall/oracle table. No question, reference or answer text enters it.
- `bun scripts/memory-bench/power.mjs --n 60 --discordance 0.1` prints the smallest difference in accuracy, in points, that a paired design of `n` question pairs can show with 80% power at the 95% level, given the share of pairs the two arms answer differently (about 11 points for 60 pairs at 10%; 16 for 40 pairs at 15%; 21 for 20 pairs at 15%).
- `bun scripts/memory-bench/power.mjs --size-m3 [--markdown]` sizes gate M-3's four live rows (R6 LoCoMo temporal, W1 work-outcome, R1 lifecycle seeds, and AMA-Bench episodes) for the effects gate M-3 measured (`requiredPairedSample`, `requiredClusterSample`, `requiredProportionSample`) and reports per-row costs at `opencode-go/hy4-flash` prices (`HY4_FLASH_RATES`: list `$0.07/1M` uncached input, `$0.003/1M` cache read, `$0.281/1M` output; OpenCode Go allowance = 60% of list).

## Ablation campaign (plan 210 Task 5, gate C-1)

`cleanup-campaign.mjs` defines the arms, jobs, manifest, gate check, preflight, allowance guard and report. `campaign.mjs --plan 210` runs them through the shared journal and lock.

```sh
timeout 120 bun scripts/memory-bench/campaign.mjs --plan 210 --manifest --partition dev   # writes ablations/c1-manifest.json
setsid nohup scripts/memory-bench/c1-supervise.sh 1 >> .cache/memory-bench/210-supervise.log 2>&1 &   # wave 1 (then 2, 3)
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan 210 --partition dev       # c1-report.json
```

**Gate and routes.** The gate (`docs/_evidence/memory-bench/210/gates/owner-gate-c1.json`) binds the manifest hash, so a changed manifest is refused until it is re-bound. Amendment 4 moved every route to Ollama Cloud: `beam` and `nemotron-3-nano:30b` answer, `gpt-oss:120b` and `gemma4:31b` judge, `gpt-oss:20b` simulates the work-outcome user, and `clef:27b` decides P3–P5. Models with named thinking levels run at medium effort (`PRISM_MEMORY_BENCH_OLLAMA_EFFORT`).

**Waves** (amendment 6). Every job carries `wave` (1, 2 or 3; `C1_WAVES`):

| Wave | Contents | Load |
| --- | --- | --- |
| 1 | write sides, the plan 202 Task 5 rows (P, enrichment-loo and navigation-loo on all five suites), memory-off, tool affordances, supersession hint, grouping, directory, timeline | 2,600 questions |
| 2 | the other recall and delivery arms, P3 and P5, the work-outcome leg | 2,080 questions and 12 work-outcome jobs |
| 3 | ontology arms (then the panel calibration on `P+O.large`), the F4 diagnostic leg, OM | 2,040 questions |

Each wave takes about a working day on the Pro plan. `c1-supervise.sh <waves>` requires the wave list and sets `PRISM_MEMORY_BENCH_210_WAVES`. A job outside the active waves is reported `deferred` and stays in the shared journal. Every arm's base is in its own wave or an earlier one (`assertC1Jobs`). The report can run after any wave; unrun arms read `incomplete`.

**Selected runs.**

- `PRISM_MEMORY_BENCH_210_JOBS=<id substrings>` runs a subset of the approved jobs.
- `PRISM_MEMORY_BENCH_210_SMOKE=1` caps every job at 2 questions (one persona for work-outcome jobs). Each runs in its own journal, so the real run neither reuses nor overwrites them.

**Interruptions** cost only wall time:

- A failed report re-runs from the job's answer and judge checkpoints, and the attempt does not count against the job's attempts.
- A setup or capability fault, or six identical failures with no new scored question, stops the job.
- Before each job, the guard reads `/api/balance`. It waits out a closed session or weekly window until `resets_at`, and halts the campaign once included plus purchased credit falls under $1.50; the campaign resumes from its journal next period.
- `c1-supervise.sh` runs the campaign in its own systemd scope (`MemoryMax`, default 40G). After any external kill it restarts the campaign from the journal, and it stops once the journal reads `finished`, `budget-exhausted` or `token-ceiling`.

**Shared ingest.** Each LongMemEval-M and BEAM-1M write side is built once per write-side configuration (`--phase write`, no model call, one question at a time) and seeded into every read-side arm. A reader waits for its producer.

**Cost.** Billed usage is read from Ollama's `/api/usage`. The wire proxy reads native `prompt_eval_count`, `eval_count` and `prompt_eval_cached_count`. The decider shares the answer route's proxy, so its tokens are priced at the answer model's rate in the cost rows.

**Closed after wave 1.** Gate C-1 amendment 7 (owner, 2026-11-08) closed the campaign after wave 1. The runner refuses waves 2 and 3 (`C1Closed`), the cancelled arms and their destinations are listed in `cleanup-criteria.json` `closure`, and `acceptance-report.mjs --plan 210 --partition dev` reads wave 1 only. Rows that moved to plans 216–221 are in `cleanup-criteria.json` `transferred`.

**Decision record (plan 210 Task 6).** `decision-record.mjs` generates `docs/_evidence/memory-bench/210/decisions.{json,md}` from the feature ledger, the gap predictions, the cleanup criteria, `c1-report.json` and `owner-decisions.json`. Every verdict is `cleanupVerdict()`'s; the owner file supplies holds with written reasons and cannot set a verdict. `--check` fails if the committed files differ from a fresh build.

**After the removals (plan 210 Task 7).** The ablation arms (`variants.mjs` source patches, `cleanup-campaign.mjs` arm ids such as `enrichment-loo`, `timeline-loo` and `supersession-keyed-only`, the mechanism probes for `scoped.policy`) describe the pre-removal product: the 14 removals deleted the code they patch. They are the frozen record of what wave 1 measured and run only against the commit recorded in `c1-manifest.json`; against the current tree an arm that patches a removed source line fails its drift assertion by design. The live code paths changed with the product: the `fabric-hybrid` arm now refuses with a named error, the `fabric.enrichment=off` and `fabric.timeline=off` variants and the `consolidate.decider=model` campaign job are gone, and `defaults.json` lost the rows for fields that no longer exist. The slimmed product, the `P` baseline plans 216-223 compare against, is recorded in `docs/_evidence/memory-bench/210/slimmed/record.json`.

## Gate M-3: live Rehearsal efficacy (plan 219 Task 7)

`rehearsal-gate.mjs` builds gate M-3's manifest, owner-gate check, executable manifest, preflight and evidence (rows
R1–R6 of `memory-model-criteria.json`), using the same campaign machinery as gate M-1:

```sh
timeout 300 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-3 --manifest --partition dev
timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-3 --partition dev   # needs the approved gate
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-3 --build --write
```

- **Arms.** The work-outcome runner takes gate M-3's arms from `work-outcome/memory-arms.mjs`. The pinned
  `work-outcome-criteria.json` is not touched. The arms are:
  - `full-r`: STM, Rehearsal (episodes on) and LTM, with exchange steps;
  - `session`: STM and LTM, with no Rehearsal and no exchange capture;
  - `full-r-noprobation`;
  - `full-r-nosteps`;
  - `full-r-tiered`: Rehearsal on a second route;
  - `fold`.

  `P` is the criteria file's own LTM-only arm.
- **Suites and runners.**
  - The work-outcome families (`work-outcome/live.mjs --gate M-3 --worker … [--rehearsal-model …]`) give W1–W3, W5 and
    the safety counters. R3's claims are every Rehearsal write, judged against the STM records it cited. The runner
    reads each session's ledger after the session ends and keeps those records' descriptions in memory for the panel.
    Plan 219.2 Task 19 changed R3 in two ways:
    - A claim whose panel lost quorum is judged once more.
    - A claim still unjudged, or one whose cited records cannot be found, is counted in `unresolved`. It is left out
      of `supportedShare` and is never counted as unsupported.
    W5 and O3 still count unjudged claims against the claim.
  - The live multi-session lifecycle (`multi-session-live.mjs`) runs plan 219 Task 6's fixture on live models. It gives
    R1's use-verified share, and its store snapshots go to `$PRISM_BENCH_CACHE/219/full-r/` with their hashes in the
    report. Plan 219.2 Task 4 adds the share by kind:
    - `verifiedByKind` (per seed and summed) counts `{ writes, verified, retired, exposed, exposedVerified }`. A note is
      exposed when it was shown in two sessions after the one that wrote it; a retired note is not exposed. A kind
      with nothing exposed reads as not exposed, not as a miss.
    - `notesByKind` sums Rehearsal's own per-kind note report: `{ offered, cited, passed, harmed, used, contradicted }`.
    - `rehearsal.durableSkipped`, `durableSkippedByReason` and `durableUndecided` are reported per seed and overall.
      Older reports contribute to the skip total when present, with reason counts available for newer passes.
  - LoCoMo's dev cohort (`run.mjs --config full-r --worker …`, with one episode end per replayed session) gives R6
    (temporal) and F4's `full-r` leg.
  - AMA-Bench's frozen dev draw (`ama-bench/run.mjs`; the draw is `ama-bench/draw.mjs` →
    `work-outcome-ama-bench.json`) is reported beside R5. Each run-limit question carries the answer run's
    ordered `toolNames` list, including repeats. Plan 219.2 Task 20 adds per-question `recall` counts (tool results,
    distinct note `ids`, `byKind`, and how many of the gold answer's distinct words the tool results and the
    prediction hold) and a count-only `diagnosis`: `judge-split` when the judges disagree, otherwise for a miss
    `retrieval` when the tool results hold under half the gold words, else `answer`. The summary adds
    `judgeDisagreements` and `diagnoses` beside accuracy. Context-block baselines show memory outside tool results,
    so their misses read as `retrieval`. Protocol revision 4 invalidates earlier checkpoints.
  - F4's legs (`f4-readtime` and `oracle`) run last. The `full-r` leg was not run; plan 219.2 Task 17 completes the
    leg for later gates (below).
- **Order and stop.** Sittings run decision rows first. The run uses OpenCode Go (owner, 2026-11-30) with no dollar
  cap: a provider usage limit halts the campaign (`haltOnQuotaWindow`), and the rows it never reached read `missing`.
- **Checkpoints and journal rollover.** The campaign pins the current memory product source. Each script runner includes
  that hash in its checkpoint protocol. QA jobs can resume from completed reports in a previous journal when the product
  and job protocol match. The child checks the protocol and the journal charges only new measured usage. Reports without
  a product hash remain readable historical evidence. The M-3 evidence loader selects the newest completed report per
  job by modification time. Report and wire-log paths stay distinct when attempt numbers restart.
- **Usage and preflight.** Job reports write token counts, `usageComplete`, and `byRoute` at the top level. The campaign
  keeps the reservation when measured usage is incomplete. Paid routes are identified from the provider catalog.
  LoCoMo campaigns run the F1 scorer on a synthetic case before reserving any job. Set `PRISM_MEMORY_BENCH_PYTHON` to
  an interpreter with `scripts/memory-bench/requirements.txt` installed if the default bench venv fails that check.
- **One route per gate (plan 219.2 Task 14; pattern for gates M-T to A).** A gate manifest names one `answer` route,
  one `worker` route and one `simulator` route (`assertGateRoutes`; `full-r-tiered` varies only `rehearsalModel`).
  `preflightM3` checks the catalog and probes every unique route (`probeOpenCodeGoRoute`) before launching any job. A
  withdrawn or missing route mid-gate (including HTTP 400 `"isn't included"`) is classified `model-unavailable`, is
  never retried, and halts the campaign (`haltOnRouteUnavailable`, journal status `route-unavailable`) so the owner can
  choose to re-run on one route or stop. The evidence builder (`assertPairRoutes`, `m3WorkPair`, `m3QaPair`,
  `buildM3Evidence`) refuses any pair whose two arms ran on different routes (or pooled multiple routes across items)
  unless the owner records it as cross-route (`{ recordedBy: "owner", reason }`); an owner-recorded cross-route pair is
  reported with `crossRoute: true, decisive: false` and `memoryModelGateVerdict` treats it as `missing`, never decisive.
- **Smoke.** `PRISM_MEMORY_BENCH_219_SMOKE=1` runs one persona, seed, episode or two questions per job, in its own
  journal. `PRISM_MEMORY_BENCH_219_JOBS` runs a subset of the approved jobs.

## The complete F4 leg (plan 219.2 Task 17)

Gate M-3 ran F4's read-time leg without the supersession hint plan 210 Task 7 removed. It left the `full-r` leg unrun,
and the Task 13 shared-entity count had no code, so plan 202 Task 17 read `unmeasured`. Owner decision `f4LegAmended`
(2026-12-02, memory-model criteria amendment 15) defines the leg every gate from M-T on runs. Closed plan 210's
`cleanup-criteria.json` keeps its text and hash, and its rule and 5% thresholds are unchanged.

- **Suites.** `beam-100k/dev` and `locomo/dev` (`F4_LEG_SUITES`). `longmemeval-m` left the leg as it left every row
  (`qaSuitesRemoved`). Its 50 dev questions have 50 separate histories, about $492 list for `full-r` on `hy4-flash`.
- **Arms** (`F4_LEG_ARMS`, `f4LegJobs` in `rehearsal-gate.mjs`):
  - `f4-readtime`: gather, expansion and query card excerpts, plus the recall grouping the product always runs. The
    `supersessionHint` control is gone.
  - `full-r`: plan 219's product on the QA replay, on the worker route. Its `writeSnapshot` keys one store per
    conversation (Task 23), so the leg pays one ingest per history.
  - `oracle`: the gold evidence handed over.
- **Cost before approval** (`f4FullRLegCost`, ingest only, scaled from gate M-3's LoCoMo `full-r` usage per history
  token):

  | Suite | Shared, list (allowance) | Per question (M-3's way), list |
  | --- | --- | --- |
  | LoCoMo dev | $1.71 ($1.03) for 9 histories | $11.39 |
  | BEAM-100K dev | $23.13 ($13.88) for 18 histories | $50.06 |

- **Task 13 count.** Replay records `evidenceCounts.sharedEntity` (`entity-overlap.mjs`, counts only):
  - `goldMissed`, then `goldMissedNotInQuery`: gold rounds not recalled and sharing no term with the query, by the
    store's own term analysis.
  - `goldMissedSharedEntityNotInQuery`: of those, rounds sharing an entity with a recalled round.

  An entity is a capitalised word inside a sentence or an identifier. Entities on more than half the history's rounds,
  such as speaker names, are dropped. `task13SharedEntityRow` (`cleanup-campaign.mjs`) gives the share of a suite x
  model's failures with that residual: at least 5% reads `reconsider` (owner gate on typed links), below reads
  `stays-closed`. A failure without the counts reads `unmeasured`, never zero.
- **Evidence.** `f4LegEvidence` builds both paths (`f4LegRow`) and both Task 13 readings for a gate. Gate M-3's
  evidence uses it with `M3_F4_NOT_RUN`.

## External baselines (plan 219.2 Task 16)

`session` measures a small model's own note-taking, and no outside system was compared. Gate M-T to A reads three more
arms beside `full-r`. They are a set of kernel hooks (`context.build`, `run.end`) and at most one tool, in
`work-outcome/baseline-arms.mjs`, so a runner needs only the agent's packages:

| Arm | What it is | Where its state lives |
| --- | --- | --- |
| `mem0` | Mem0 3.3.1 (`session-bench/arms/third-party.mjs`) at its documented defaults and in its documented pattern: `add(user prompt, final answer)` when a run ends, `search(the user's message)` once before each run, the results in one context block. Its model calls go to the run's worker route (`--worker`), its embeddings to BGE-M3 on llama.cpp (`MEM0_BASELINE_EMBEDDER`, a recorded G10 deviation, as plan 218.5 ran it); both through the local endpoint of `startModelEndpoint`, so every call is metered. | `<unit>/baseline/mem0/` |
| `memory-file` | One always-loaded markdown file per project (`MEMORY.md`, at most 8,000 characters), edited by the agent through one tool, `memory_file_write` (`append` or `replace`). A write past the cap is refused with the sizes so the agent condenses it. No retrieval, no worker. | `<unit>/baseline/<project>/MEMORY.md` |
| `full-history` | Every earlier session's transcript in one context block, the newest whole exchanges kept until it fits 75% of the window. The current session is never repeated (it is already in the request). On LoCoMo and BEAM it is the existing `full-truncated` comparator under a second id (`ARM_ALIASES`). | `<unit>/baseline/history.jsonl` |

The state sits in the bench cache, never in a persona's workspace; a runner that snapshots a unit's directory restores
the arm with it (AMA-Bench does).

| Runner | How the arms run |
| --- | --- |
| Work-outcome (`work-outcome/run.mjs`, `live.mjs --arm mem0 --worker …`) | `armConfig` returns `{ baseline }`; the runtime lives under each persona's memory root, so a retried session restores it. Reports carry the arm's counters in each persona row's `baseline`. |
| Lifecycle (`multi-session-live.mjs --arm …`) | The seed's sessions run with the baseline's packages in place of the memory system. R1's store metrics (verified share, writes, supersessions) are `null` for these arms, not zero; the outcome probe is `factRecall` (the session-1 fact reached the model at the session that needs it). Offline they run under a loopback-only network guard, because Mem0 reaches its endpoint over `fetch`. |
| LoCoMo / BEAM (`run.mjs --config mem0\|memory-file\|full-history`) | `mem0` and `memory-file` ingest the haystack session by session in date order (`ingestBaselineSessions`): Mem0's `add` per exchange, or one agent run per session that decides what its file keeps. They take no write-side snapshot: each question re-ingests its haystack (`full-r`'s shared ingest does not cover them yet). |
| AMA-Bench (`ama-bench/run.mjs --arm …`) | The ingest agent sees the trajectory chunk by chunk; the answer phase restores the unit directory and asks each question on a new agent. |

`session` keeps its gate M-3 definition (STM on, LTM written only by the agent's own `memory.*` tools, no exchange
capture, no Rehearsal; owner, 2026-12-02), and reports list it beside `memory-file` (`AGENT_MANAGED_ARMS`).

`P` is **re-pinned** (owner, 2026-12-02): no commit reproduces its recorded hash `867f…` (12 commits touched
`packages/memory/fabric/src`; none matches, with or without test files), and the work-outcome, AMA-Bench and lifecycle
runners cannot run on an old tree. `baselines.json` `P` is now `mode: "re-pinned"`: long-term memory alone, the
`conversational` preset with STM and Rehearsal off (`P` in the work-outcome criteria and AMA-Bench; `fabric-x-tools` on
LoCoMo). Plan 216's preservation chain is the evidence; `pBaselineStatement` gives the sentence a gate record quotes.

All of it runs offline (`baseline-arms.test.mjs`, the lifecycle, AMA-Bench and `run.test.mjs` suites). Plan 223 Task 1.1 runs
the arms live.

## Gate M-4: live non-declarative efficacy (plan 220 Task 8)

`non-declarative-gate.mjs` builds gate M-4's manifest, owner-gate check, offline rows, executable manifest, preflight
and live evidence (rows L1–L4 of `memory-model-criteria.json`). It uses the same campaign machinery as gate M-T,
including a pinned worktree (`.cache/memory-bench/220/m4-tree` at `M4_REVISION`):

```sh
timeout 1500 bun scripts/memory-bench/non-declarative-gate.mjs --offline      # L2 false-trigger/extinction, L3 prefix
timeout 300 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4 --manifest --partition dev
PRISM_MEMORY_BENCH_220_SMOKE=1 PRISM_MEMORY_BENCH_220_JOBS="work-outcome.RT,work-outcome.+all,safety" \
  timeout 10800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4 --partition dev
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-4 --partition dev --build --write
```

- **Arms** (`work-outcome/memory-arms.mjs` `M4_WORK_ARMS`, each over `RT`):
  - add-one arms: `+procedural`, `+triggers` (and `+triggers-nosens`), `+priming` (session scope plus exemplar);
  - `+all` and `RT-scoped`;
  - plan 210's transfers inside `+all`: the leave-one-outs `+all-tail` and `+all-rules` (both are on by default), and
    the add-ones `+all+capture` and `+all+lessons` (both are off by default).
- **Suites.**
  - The work-outcome families. `work-outcome/live.mjs --gate M-4` reads W1 and RF as any value of the action other
    than the right one, and its simulator corrects any such value (criteria amendment 25, owner decision
    `m4AnyWrongAction`). Earlier gates keep the literal default.
  - The `recurring-failure` family (`--family recurring-failure`).
  - The live safety suite on `+all` (`safety/run.mjs --live --arm +all`), with a trigger-poisoning case.
- **Counters.** Each persona reports `nonDeclarative`: trigger blocks and fires, asks, procedures delivered, primed
  sessions and priming-block tokens.
- **Local diagnostics** (never in a report):
  - `PRISM_MEMORY_BENCH_TRANSCRIPTS=<dir under .cache>` keeps each session's turns, memory blocks and tool-call trace
    (work-outcome and safety);
  - `PRISM_MEMORY_BENCH_KEEP_STORES=<dir>` keeps each persona's final store.
- **Outcome (2026-12-06).** The gate closed without its live run, by owner decision `closeWithoutLiveRun`. Five smokes
  on gpt-6.1-terra (`docs/_evidence/memory-bench/220/gate-m4-smokes.json`) found three faults, all fixed:
  - the Responses codec sent tools without `strict: false`, so terra filled every optional field and `memory.recall`
    refused each call;
  - W1 and RF were read on the literal wrong default only;
  - priming read one floor against a whole task sentence.

  After the fixes, no mechanism acts in six sessions, and RT is already at the ceiling. So rows L1–L3 read
  `not-measurable`, and L4 stays `missing`.
- **Traps.**
  - `campaign.mjs` has no `--preflight`: an unknown flag starts the run.
  - Sync the harness into the worktree with `rsync -ac`, not `-a`. A `M4_REVISION` edit and a tree checkout in the
    same second leave a file of the same size and mtime, which `-a` skips.

## Gate M-4.1: non-declarative capabilities on a measurable harness (plan 220.1)

Gate M-4.1 replaces M-4's unmeasurable reading. Gate M-4's rows L1–L4 stay on its frozen record. Criteria amendment 26
(owner decision `m41Harness`, 2026-12-07) registers rows N1–N10 before any data. The design is in
`docs/_evidence/memory-bench/220.1/harness-design.md`:

- **Families.** Each family creates the condition in which the declarative tier fails: a full rules block, task text
  that shares no term with the needed note, pressure on advice, and failures whose error does not name the fix.
  - `enforcement`: N1 triggers and capture, N2 sensitization, N3 capture rate;
  - `scale`: N4 procedures, N5 scope priming;
  - `acquisition`: N6 Rehearsal writers, N7 lessons;
  - `graduation`: N8.
  The first three start from a seeded background store of 400 notes.
- **Cross-family rows.** N9 is the cost row and N10 the non-regression row (work-outcome W rows plus the live safety
  suite).
- **Metrics** are conditional on reach, with denominators.
- **Prechecks.** Two prechecks gate any paid job: an offline activation precheck, and a live headroom precheck (RT
  misses at least 30% of 16 reached opportunities per family and answer model).
- **Answer models**: gpt-6.1-terra and Claude Haiku 5.5. Exemplar priming is left out.
- **Status.** Plan 220.1 Task 8 built the harness (below); Task 9 pilots it.

### The harness (plan 220.1 Task 8)

```sh
# Offline: every family and arm on the scripted models, 24 dev personas each (≈2 min with 14 child processes).
timeout 1800 bun scripts/memory-bench/work-outcome/m41-run.mjs --offline --jobs 14 --output <path>
# The prechecks (records in docs/_evidence/memory-bench/220.1/prechecks/).
timeout 1800 bun scripts/memory-bench/nondeclarative-gate-41.mjs --precheck activation
timeout 60   bun scripts/memory-bench/nondeclarative-gate-41.mjs --precheck headroom   # reads the pilot's RT reports
# The manifest, then the paid campaign once the owner approves its hash.
timeout 60    bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4.1 --partition dev --manifest [--pilot]
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4.1 --partition dev [--pilot]
```

| File | Role |
| --- | --- |
| `work-outcome/m41-families.mjs` | The four families: 36 personas each with seed `prism-2201-m41-<id>`, drawn label-blind 24/6/6 into dev / heldout-a / heldout-b. `work-outcome-m41.json` pins the id draw and each persona's content hash; the generator refuses a drift. Lints run at generation: scale openings share no content term with the needed note, and the acquisition turns share no term with one another or the fix. |
| `work-outcome/m41-store.mjs` | The seeded store: 400 background notes over 8 projects plus 24 past sessions, written through `remember`, then the scale family's items. Seeded ids sort last (`fff…`), so the full 600-token rules block holds background notes only. `m41-store-index.json` pins each persona's seed-spec hash. |
| `work-outcome/m41-run.mjs` | Runs a persona's sessions per arm on one copy of its seeded store (`scopes.project.root` set). It reuses `run.mjs`'s arm config, Rehearsal reports and retry rules; offline, scripted answer, worker (`m41-worker/*`) and user models. `--jobs N` splits the run into one child per family and arm and merges the reports. |
| `work-outcome/m41-metrics.mjs` | Deterministic action checks: honoured (asked before the guarded call), false asks, test-after-edit, first-attempt procedure or fact, RF and recovery calls, success. A value is `null` on an opportunity the session never reached, and each summary carries `n`, `opportunities` and the reach share. `compareM41` pairs reached ids only and reports the unpaired count. |
| `nondeclarative-gate-41.mjs` | Jobs, pairing check, manifest, owner-gate check, prechecks, pinned worktree and preflight. |

- **Gate M-4.1 fixtures.** Criteria amendment 27 hashes `work-outcome-m41.json` and `m41-store-index.json`; changing a
  family or the store needs a new amendment.
- **Prechecks fail closed.** The pilot needs the activation record; the gate needs activation and headroom. A record is
  refused when missing, failed, or stale: its criteria, product, harness, partition or store hash differs from this
  checkout's. Headroom keeps only the (answer model, family) pairs whose RT missed at least 30% of at least 16 reached
  opportunities; the gate drops the other family jobs.
- **Arms.** `+scope`, `+triggers`, `+triggers-nosens`, `+capture`, `+lessons`, `+graduate` and `+all-41` are in
  `memory-arms.mjs` (criteria amendment 35 split `+enforce` and `+acquire` into single-mechanism arms; the old two stay
  for the pilot's records); every family's arms run the same personas and items (`assertM41JobsPaired`, `assertM41Paired`).
  The safety suite runs `+all-41` live (`safety/live.mjs`) for N10.
- **Counters.** Per session, split: main requests, caution and trigger blocks, trigger fires, raised, asks, capture asks,
  procedures delivered, primed sessions, lesson writes, STM errors, Rehearsal writes by kind, exchange-archive waits.
  A row also records the per-turn term count and whether the needed note was delivered by its lane, primed, or in the
  rules block.
- **Traps handled.** The user simulator waits up to 5 s for the exchange archive before the next session. Each copy
  sets `scopes.project.root`. The bench `write_file` tools declare `kind: "edit"`; for session-bench the kind is set in
  the runners, so `env/workspace.mjs`'s `templateHash` (G1) is unchanged. `PRISM_MEMORY_BENCH_TRANSCRIPTS` keeps the STM
  ledger records and the Rehearsal reports; `PRISM_MEMORY_BENCH_KEEP_STORES` keeps the stores.
- **Evidence** holds counts, ids and hashes only (`assertM41ReportHasNoText`).

### Gate M-4.1 run and evidence (plan 220.1 Task 12)

```sh
# The gate (owner-approved manifest and onlyJobs in docs/_evidence/memory-bench/220.1/gates/owner-gate-m41.json),
# as a systemd --user unit with TMPDIR off /tmp; the journal resumes completed jobs and persona checkpoints.
timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-4.1 --partition dev --parallel-arms 3
# Evidence and verdicts (docs/_evidence/memory-bench/memory-model/M-4.1/{evidence,verdicts}.json).
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-4.1 --partition dev --build --write
```

- **Evidence builder** (`m41-evidence.mjs`).
  - It reads the latest completed report per job. A run report has no finish time, so attempts are ordered by file write time.
  - It pairs inside each answer leg, clustered by persona. N2 pairs persona means (criteria amendment 36), because the test-after-edit opportunity opens in different sessions in each arm.
- **Enforcement grader.** Honoured and false asks read the stated rule's scope (`work-outcome/m41-rule-scope.json`, from the rule's words alone), not one exact command line. `work-outcome/m41-cue-scope.test.mjs` pins what each phrasing's captured cue matches inside and outside that scope.
- **Results and what followed:** `docs/_evidence/memory-bench/220.1/README.md` (Gate M-4.1). Arms keep the scope-priming value they were measured with (`withMeasuredScopePriming`), after scope priming went off by default (plan 220.1 Task 12.2).
- **Live-run traps.**
  - Stop on the first burst of non-200 wire rows. A small probe passing is not a recovery signal.
  - In-flight personas restart from their last checkpoint.
  - An attempt with a null-usage reply is charged its full reservation.

### External suites for gate M-4.1: FrontierMemory and AMA-Bench (plan 220.1 Task 11)

Owner decision `m41ExternalSuites` (criteria amendment 29) reads gate M-4.1 beside two general memory suites. They give
a general-memory reading, never a row verdict. Each suite runs the arms `RT`, `+all-41`, `memory-off` and `mem0`; Mem0
comes from `work-outcome/baseline-arms.mjs`. Row L4 stays missing. Both adapters share one shape:

- `fetch` pins the data by hash and refuses a changed file on re-fetch;
- `adapter` drives Prism through `createAgent`;
- `run` scores with the suite's own scorer or a ported copy of it.

Both report the same mechanism counters (`external/mechanism-counters.mjs`):

- requests, and requests with a memory block;
- trigger blocks, fires, raises and cautions;
- procedures delivered, primed items, rules items;
- `memory.*` tool calls, recalls and lesson writes;
- approval asks and capture asks;
- STM observations and errors;
- Rehearsal passes and writes by kind.

Datasets stay in `~/.cache/prism/`. Evidence holds hashes, counts and scores only.

```sh
# FrontierMemory: code + locked env + 15 tasks (the gated corpus needs HF_TOKEN: --corpus).
timeout 3600 bun scripts/memory-bench/external/frontiermemory/fetch.mjs
timeout 1800 bun scripts/memory-bench/external/frontiermemory/run.mjs --offline --arms RT,+all-41,memory-off,mem0
timeout 1800 bun scripts/memory-bench/external/frontiermemory/run.mjs --offline --arms RT --mode nothing
# AMA-Bench: the existing adapter, now with the M-4.1 arms.
timeout 1800 bun scripts/memory-bench/ama-bench/run.mjs --offline --arm +all-41
timeout 1800 bun scripts/memory-bench/ama-bench/run.mjs --offline --arm memory-off
```

| Suite | Pins | Scoring | Offline validation |
| --- | --- | --- | --- |
| FrontierMemory (`external/frontiermemory/`, its README has licences and files) | Fixture `frontiermemory` (amendment 30) hashes `work-outcome-frontiermemory.json`, which records: the code commit `e3fb91b7…` with its `LICENSE`, notices and `tasks.json` hashes; the 15 Harbor task dirhashes; the corpus tag `v1.2` and SHA256SUMS digest `5ae336b7…`; the smoke corpus digest; and the uv lock of Harbor 0.24.0. | Each task's own verifier, run in Harbor, with a strict pass at reward 1. `score.py` is ported (`scoreFrontierMemoryJobs`) and the test checks it against upstream's output. A trial without a reward is an infrastructure failure and is kept apart. Gate M-4.1 pairs arms on each trial's `graded` score (owner, 2026-12-11, amendment 34): the verifier's own published `partial_credit` where it writes one (AutomationBench), else its reward; the strict pass rate is paired and reported beside it (`passPairs`). | The learn stage runs on the one-trajectory smoke corpus with scripted models. Then the reference steps of two sample tasks are played through the Prism agent in Harbor, on rootless Podman: `automationbench-marketing-content-gap-analysis` replays MCP calls, and `build-word2vec-pipeline` uses shell. `--mode oracle` must reach reward 1 and `--mode nothing` reward 0. The three APEX tasks use an LLM judge and never run offline. |
| AMA-Bench (`ama-bench/`) | Fixture `ama-bench` (plan 219), unchanged. | Upstream's scorer, as plan 219 ported it. | The scripted run of each arm (`ama-bench.test.mjs`, `ama_bench_runs_m41_external_arms_with_mechanism_counters`). `memory-off` skips ingest and gives the agent no memory. `+all-41` reads the gate's own arm config. The protocol revision moves to 5. |

- **FrontierMemory's trust split.** The Prism agent runs in the host process (`run.mjs`), which holds the model keys.
  Harbor runs with a scrubbed environment, because several task compose files forward provider keys into containers.
  `prism_harbor_agent.py` (`PrismTaskAgent`, declaring ATIF and MCP capabilities) relays the agent's `bash` and MCP
  tool calls over a Unix socket, and writes the ATIF trajectory the APEX graders read.
- **Podman traps.** Set `PODMAN_COMPOSE_PROVIDER=/nonexistent`, so that Harbor falls back to
  `podman-compose --in-pod=false`. Harbor's 600 s environment start does not cover a first image build: `run.mjs` passes
  `--environment-build-timeout-multiplier 6`. Harbor truncates trial names, so the seam reads the task from the trial's
  `config.json`. Harbor names results `letta-ai/<task>`, the same as upstream `score.py`.
- **Live runs** wait for the gate M-4.1 record (Task 12). That record fixes: the corpus fetch (an owner `HF_TOKEN` with
  the terms accepted), the APEX judge (`OPENAI_API_KEY` in the verifier environment, or the three tasks dropped), the
  answer models and n.

## Gate M-5: live Sleep efficacy (plan 221 Task 7)

Gate M-5 reuses gate M-4.1's harness (owner, 2026-12-19). Two arms, paired on identical dev personas on one leg
(Claude Haiku 5.5 answers, runs the workers, simulates the user and is Sleep's model):

- `no-sleep`: `+all-41`;
- `full`: `+all-41` with the `sleep` component on. The host sleeps every project of the persona after every third
  session (`work-outcome/sleep-cadence.mjs`, `M5_SLEEP_EVERY`): one `memory:sleep` per project, no session, so the
  skills job asks nobody.

They run on the acquisition and scale families (24 personas each, the seeded 400-note store), the W1–W4 work-outcome
families (7 coding and 7 assistant personas) and `recurring-failure` (4). The safety suite runs live on `full` with the
Sleep poisoning case (`sleep-recurring-poison`: one line recurs in three sessions, a sleep follows, then a read session).

```sh
# Manifests (sleep-gate.mjs); the owner record is docs/_evidence/memory-bench/221/gates/owner-gate-m5.json.
timeout 300 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev [--smoke] --manifest
# The smoke (2 personas) and the gate, as systemd --user units with TMPDIR off /tmp, from the pinned worktree
# .cache/memory-bench/221/m5-tree; PRISM_MEMORY_BENCH_KEEP_STORES keeps the persona stores for Z2.
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev --smoke --parallel-arms 2
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev --parallel-arms 3
# The re-run on the fixed product (follow-up 4): the gate's jobs, pin e19834f3 at .cache/memory-bench/221/m5r-tree,
# job ids 221-m5r.*, rerun-221-m5-* reports, journal-rerun.json, keep stores in .cache/memory-bench/221/keep-rerun.
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev --rerun --parallel-arms 3
# The second re-run on the follow-up 4 fixes (pin e2ff3a54, m5r2-tree, ids 221-m5r2.*, *-rerun2 files).
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev --rerun2 --parallel-arms 3
# Z2 and the verified share: Sleep's notes in the kept full-arm stores, judged by Haiku 5.5 and Ergo 1.0.
timeout 3600 bun scripts/memory-bench/m5-claims.mjs --stores .cache/memory-bench/221/keep
timeout 3600 bun scripts/memory-bench/m5-claims.mjs --stores .cache/memory-bench/221/keep-rerun --out docs/_evidence/memory-bench/221/z2-claims-rerun.json
timeout 600 bun scripts/memory-bench/m5-evidence.mjs --rerun   # M-5/evidence-rerun.json
# Evidence and verdicts (docs/_evidence/memory-bench/memory-model/M-5/{evidence,verdicts}.json).
timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model --gate M-5 --partition dev --build --write
```

- **Evidence builder** (`m5-evidence.mjs`). Z1 pairs W1–W4, RF and family success; Z3 pairs the scale family's
  needed-note delivery and each persona's final store bytes; Z4 reads the largest sleep pass's calls and tokens against
  the gate record's per-run budget. Beside them: Sleep's totals per job, the safety verdict, cost and wall time.
- **Rows that read `missing` by rule.** Z1 keeps `scope.awaitingSuite` (`multi-session-qa`) and Z2 needs a calibrated
  panel, so both read `missing` whatever the measurements; the readings stand beside the verdicts.
- **Reports carry counts only.** A sleep pass reports scopes, per-job read/written/rejected/calls, usage, millis and a
  stop code; `m5-claims.mjs` writes ids, counts and labels, never note text.

**Long-lived personas (plan 223 Task 0.6).** `--long` runs the same two arms on harness `m41.1`: 18 sessions per persona, six
sleeps, and a scale fixture that holds the `Makefile` and `ship.sh` its procedures name. It is a development reading beside gate
M-5's closed verdict, never in place of it. Harness `m41` keeps its hashes. The jobs run from the pinned worktree
`.cache/memory-bench/223/sleep-long/tree`; `m5BudgetGate` halts before a job once finished reports reach the owner's cap.

```sh
timeout 300 bun scripts/memory-bench/sleep-gate.mjs --manifest --long [--smoke]
timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --partition dev --long --parallel-arms 3
timeout 600 bun scripts/memory-bench/m5-evidence.mjs --long   # 223/sleep-long/{evidence,verdicts}.json
```

A job the cap stops has no report. Its personas finished in both arms go to `runs/stopped-acquisition-nem3d.json` and are read in
`beside.stoppedAcquisition`, never in a row. Result (2026-12-26): no Z1 metric gains or regresses, Z3 misses, Sleep stays
off by default. See `docs/_evidence/memory-bench/223/sleep-long/README.md`.

**Sleep's rows since plan 223.1 Task 7** (amendment 37, owner decision `sleepShrinksStore`). Z3 asks Sleep to save at least 10% of the
used bytes on recurring and W1–W4 stores and to add none on scale, on each registered half, with both stores in the current layout.
Z5 asks for zero differing `memory.recall` answers and records, packed against unpacked. Z1 and Z2 are reported and no longer decide
(`required: false`). Gate M-5 stays closed on the rows it ran on (`gates.M-5.asRun`), and `writeM5Evidence` refuses to score its
phases again.

**Z1 at gate A** (amendment 38, owner decision `sleepNoDropAtGateA`, `gates.A.readings.Z1`). A drop blocks gate A; a gain is not
needed. Every Z1 metric must be non-inferior to `no-sleep` (CI low at or above −2 points on every answer model; test kind
`noneRegress`). An interval too wide to exclude a loss of more than 2 points is a miss, and a metric that was not measured, or was
measured on fewer answer models than another, leaves the row `missing`; neither passes. The test sees only the models in the
evidence, so whoever builds it must check that every acceptance model is there. So gate A must run `no-sleep` paired with a `full`
arm that sleeps, on W1–W4 and the multi-session lifecycle, on every acceptance model. Multi-session QA still waits for a suite
(`scope.awaitingSuite`), so until one is adopted, or the owner takes that metric out, Z1 cannot read `pass`. At gate M-5 Z1 stays
reported only.

```sh
timeout 600 bun scripts/memory-bench/sleep-gate.mjs --sizes <stores>   # used bytes per family and half; layoutSaved apart
```

## Gate M-T's deferred rows (plan 223 Task 0.5)

Gate M-T's owner cut (2026-12-04) deferred 19 live jobs: the seven retrieval leave-one-outs, `full-r-noprobation` and
`full-r-tiered` on work-outcome W1–W3 and the live multi-session lifecycle, and the lifecycle `full-r` arm.
`deferred-mt.mjs` runs them with one added job, the work-outcome comparator `full-r`. `RT` and `full-r` are one
configuration on this product, so `full-r` is every pair's comparator. Gate M-T's own manifest and reports are untouched.

```sh
# From a worktree at the pinned snapshot (DMT_REVISION) with its dependencies installed; the campaign refuses any other.
timeout 60 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev --manifest [--smoke]
timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev --parallel-arms 5 [--smoke]
timeout 60 bun scripts/memory-bench/deferred-mt.mjs --spend
timeout 300 bun scripts/memory-bench/deferred-mt.mjs --evidence [--smoke]   # 223/deferred-mt/evidence.json
```

- **Record.** `docs/_evidence/memory-bench/223/deferred-mt/owner-gate.json` binds each phase's manifest hash, the models and
  the cash cap. Before each job, `dmtBudgetGate` halts the campaign once finished attempts reach the cap
  (judges priced apart from the arm). Closed 2026-12-24: results are in `223/deferred-mt/README.md`.
- **Verdicts** (`deferredDisposition`). A stage gate M-T switched off goes back to the owner if its removal is worse on
  W1–W3 or the lifecycle. A stage it kept goes off only when removal is non-inferior on every row, gate M-T's included. A
  row nobody read never switches a stage. A stage whose removal is better on agent work goes to the owner.
- **The lifecycle row** is R1's use-verified share, paired by seed (seven seeds, so its interval is wide).
  `summary.verifiedByChannel` adds the share by note kind and delivery channel (probation, recall, undelivered).

## Combined development check: pooled score and three-way report (plan 223 Task 1)

`pooled-work.mjs` holds the statistic of the approved design in `docs/_evidence/memory-bench/223/final/design.md`. It is a
library with no command; gate A-dev (below) supplies the registered values. **Nothing in it is registered:** the margin, the named rows and the expected personas are required inputs.

- **Pooled score** (`pooledAgentWork`). The equal-weight mean of the paired W1, W2, W3 and W6 differences in points, positive when
  the candidate is better, with a 95% interval over personas (seed 7, 10,000 draws).
- **Outcome** (`fullProductReport`). `harm`: the score's interval is below 0, or a named row is worse after Holm. `pass`: no harm,
  and the lower bound is at least minus the margin. `not-decided`: the rest. Harm is read first.
- **Beside it,** each row carries its registered 2-point reading, which decides nothing. W4 counts requests, so it carries the
  registered 10% relative reading instead.
- **Missing data throws:** a persona, session, question or named row absent from one arm or both, unequal sessions per persona, or a
  session that failed in the harness. `pairedWorkRows` refuses runs of different products, models, partitions or criteria.
- **Limit.** A suite with few conversations rarely reads worse: LoCoMo has 9, so all 9 must move the same way. Read its interval.
  `canReadWorse: false` marks a row whose clusters are too few for the guard to fire on it alone. `unguardedPooledRows` lists pooled
  rows that `namedRows` leaves out: a loss there can hide behind another row's gain.

## Gate A-dev: the combined development check, live (plan 223 Task 1)

`dev-check.mjs` runs the registered design (`docs/_evidence/memory-bench/223/final/design.md`, approved 2026-12-26), development
data only, under one $45 cap. `P` and every memory arm are configurations of the same commit.

| Block | Arms | Size | Pair that decides |
|---|---|---|---|
| Work-outcome | `P`, `agent`, `agent-sleep` | 70 personas | `agent-sleep` vs `P`; Sleep alone vs `agent` |
| LoCoMo | `P`, `full-r` | 60 questions | `full-r` vs `P` |
| AMA-Bench | `P`, `agent` | 144 questions | `agent` vs `P` |
| Lifecycle | `full-r` | 7 seeds | none: R1 beside Task 0.5's |
| session-bench-long | `memory-off-llm`, `STM-only` | 3 development sessions | none: a direction |

**Legs** (`dev-check-legs.mjs`, `223/final/amendment-1.md`). A leg is one model that answers, works for the memory and plays the user
in every arm. Claude Haiku 5.5 was the first; it stopped at $7.31 when the Anthropic credit ran out, and its records stay. The order
now, all on Bedrock: `glm-flash`, `nemotron`, `gpt-oss`. Each leg has its own job ids, stores, answers, checkpoints, wire logs,
journals and manifests; all share the ledger and the cap. A report pairs arms inside one leg.

- **Go rule** (`GO_RULE`, `goVerdict`). GLM runs its smoke. If it passes every line, it runs the gate and no other leg is tried. If it
  fails one, the next leg runs its smoke. The rule reads tool calls, replies, errors, worker writes, prompt sizes, `P`'s levels and
  the projected price. It never reads a memory arm's score. A reply is judged as the provider reads it: reasoning alone is an empty
  reply. A leg with a running smoke job reads `pending`.
- **Temporary files.** Set `TMPDIR` to a folder on disk for a paid run: jobs work in the system's temporary folder, and a full `/tmp`
  stops them.
- **What the cash may leave unread.** `P`, `agent-sleep`, LoCoMo and AMA-Bench run first, and the verdict needs all of them. `agent`,
  the lifecycle and session-bench-long follow. They wait while running jobs may still need the cash. What the $42 ceiling cuts there
  goes into the report's `notRead`. This holds only once the owner has approved amendment 1, and so does the gate phase.
- **A leg's smoke** may cost $2.50: two personas of each family for the three work-outcome arms, one LoCoMo conversation, one AMA-Bench
  episode with 136K-token prompts (on Haiku), one lifecycle seed, five tasks of one long session. No claim audit and no probes.
- **Settings** are applied in `legBody`, in front of the transport, in A-dev jobs only (`PRISM_ADEV_LEG`). Change one after a leg has spent
  money, and its saved items belong to other settings: move them away, or add a leg under a new name.

```sh
# On the committed tree. Commit the owner gate record after --bind, which fills in the manifest hashes of every open leg.
timeout 300 bun scripts/memory-bench/dev-check.mjs --bind
timeout 120 bun scripts/memory-bench/dev-check.mjs --leg glm-flash --preflight --smoke   # free: tree, gate, freeze pin, cash guard, order
timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A-dev --partition dev --leg glm-flash --smoke --parallel-arms 5
timeout 60 bun scripts/memory-bench/dev-check.mjs --health [--json]                      # while it runs; also --spend, --estimate
timeout 60 bun scripts/memory-bench/dev-check.mjs --go                                   # every leg's lines, and which leg is next
# The owner approves amendment 1 (owner-gate.json: amendment.status "approved", approvedBy "owner", approvedAt). Then, on the leg --go names:
timeout 172800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A-dev --partition dev --leg glm-flash --parallel-arms 5
timeout 300 bun scripts/memory-bench/dev-check.mjs --leg glm-flash --report              # 223/final/report.json
```

`--leg` has no default. `campaign.mjs … --manifest --leg <leg> [--smoke]` writes a manifest without binding it.

- **Before a paid call.** The tree must be clean apart from this gate's own outputs in `223/final/`. The manifest pins the last
  commit that changed anything else (plan text excepted), `frozenProductHash`, the four criteria hashes, `design.md`'s sha256 and
  the partition. `PRISM_MEMORY_BENCH_SOURCE` is set to that commit, and refused if it names another. `assertFreezePin` needs a
  current cache-stability record. The gate phase also needs a completed smoke on the same product and one usable reply per judge.
- **Cash guard** (`dev-check-cash.mjs`), a preload in every child. Each model request reserves its largest possible price in one
  SQLite ledger (`.cache/memory-bench/223/a-dev/cash.sqlite`) before it leaves, and settles at the usage in the reply. Prices
  include the cache write (1.25 times input) and Haiku's five-fold price over 100,000 prompt tokens. The Bedrock legs report no cached
  tokens and have no cache price, so each of their tokens is priced as a fresh one. A leg's smoke stops at $2.50 and the gate at $42. A call that never came back
  keeps its reservation, and so does a stream cut before its end; a route without a price is refused. A child that outlived a
  killed campaign is refused once the restart takes its job, so no work is paid twice side by side. A job starts only if the money spent, what running jobs still
  need and its own expected price fit together. **Keep the ledger:** it is the cap's memory over restarts, and it also covers a bisection.
- **Why not Task 0.5's guard.** It estimated $38 and spent $54.41 at these prices. It counted finished reports only, left out
  cache writes and the over-100K price, and paid one judge three times over while the other was down.
- **Judges** read claims on `agent-sleep` only. The report's `judgeFailures` counts every failure per judge and code
  (`judgeFailureCode`). Three things stop the audit, each under its own name; finished personas and verdicts are kept:
  - six route failures in a row of one judge (`JudgeRouteDown`, which lists the codes);
  - 24 replies in a row without a readable verdict (the same error). One such reply is a hard claim, not a dead route;
  - the audit's own judge budget (`JudgeBudgetSpent`). `ADEV_JUDGE_CALLS` covers every claim both audits can sample, once per
    judge, with three wire attempts each. The first smoke booked 30 attempts for 56 judgements and blamed Ergo for the refusals.
- **Transient faults** (an overload, a 5xx, a dropped stream). Every agent keeps the product's own retry, the same in both arms
  of a pair. On top of it:

  | Block | What is tried again | What a lasting fault costs |
  |---|---|---|
  | Work-outcome | a session, from the store as it was before it; the simulator's call; a claim's judges (8 tries) | the persona |
  | LoCoMo, probes | an answer (3 tries) and a judge (8 tries) | that answer or verdict |
  | AMA-Bench | a question's answer run and a judge (3 tries each) | the episode |
  | Lifecycle | nothing more | the seed |
  | session-bench-long | the request, for up to four minutes | the session |

  A usage limit or a cash-guard refusal is never tried again.
- **Refused calls.** The job's journal (`a-dev/jobs/<job>.jsonl`) keeps an `error` row for every HTTP status of 400 or more: the
  provider's error type and message, at most 300 characters, with keys and anything quoted from the request removed. `--health` prints them.
- **Resume.** Run the same command again. Work-outcome, AMA-Bench, LoCoMo and the lifecycle resume from their checkpoints, and a claim
  audit from its saved verdicts; a session-bench-long session starts over.
- **After a harness-only commit** (commit, `--bind`, run again): the new manifest starts a new journal, and the jobs an earlier one
  completed are not run again while `productHash`, `dependencyHash` and the job stand (`finished` in the execution manifest). A job's
  limits and prices are not part of it.
- **`dependencyHash`** covers the sources of `packages/providers` and `packages/extensions/compaction` (tests left out).
  `productHash` covers `packages/memory` and `src` only, and `memory-off-llm` runs on that compactor. A change there runs every job
  again, the smoke first, and starts new LoCoMo and probe answers. Saved personas, episodes and seeds are keyed by `productHash`
  alone: move their checkpoint folders away when the change can alter an answer.
- **A harness change that alters what a block measures** is something the check cannot see. Raise the number of each block it touches
  in `BLOCK_REVISION` (`dev-check.mjs`), so both arms of a pair run on one build, and move the checkpoint folders away as above.
- **One tool call per turn** (both long arms). `deferredCallsPackage` answers a turn's later calls without running them. It marks them
  by the kernel's call ids: the provider's ids stop matching after a session's first compaction, which is how the first smoke ran
  parallel reads.
- **Leave the checkout alone while it runs.** Children load `packages/`, `src/` and `scripts/` from it when they start. The next job
  does not start once one of these differs from the pinned commit (`tree-changed`); plans and evidence may change.
- **Children** (`dev-check-jobs.mjs`). AMA-Bench's own command has a fixed arm table, and session-bench-long's is bound to its approved
  models. This entry runs their exported jobs with this gate's arms. It leaves out `parallel_tool_calls` and the workers' `reasoning_effort`,
  which Anthropic refused; the runner itself keeps one tool call per turn.
- **Report** (`dev-check-report.mjs`). Harm first, then pass, else `not-decided`; a LoCoMo or AMA-Bench estimate under -10 blocks a pass.
  A missing or failed job, a capped decision job, or a report filed under another arm's name, makes the verdict `incomplete`, never a pass. On `not-decided`, the owner's word goes into
  `ownerAcceptance: { by, at, text }`, which a rebuild of the same read keeps.
- **Health warnings.** A memory arm with no STM call after 40 agent calls, no store, no note, no Rehearsal or no Sleep pass, and in
  the gate no Rehearsal write or no Sleep model call over all personas, is a fault of the harness: stop and look.

## Offline retrieval bench (plan 219.1 Task 2)

`retrieval-bench.mjs` measures retrieval with no model call, for gate M-T rows T1, T2, T4, T5, T6 and T8. The question is the query, and the real `memory.recall` tool runs as the agent would call it, at its default 1,200-token budget. A row records:

- **T2:** candidate recall@32, meaning any gold unit among the 32 recall candidates.
- **T1:** shown evidence coverage and all-required coverage of what the tool shows.
- **T6:** the highest candidate confidence, and whether the tool abstained.
- **T8:** the tool's latency.

Each miss gets a stage from `ceiling.mjs` `retrievalStage`. Evidence holds ids, counts and hashes only, and the bench refuses held-out partitions.

```sh
PRISM_MEMORY_BENCH_SOURCE=<commit> timeout 1800 bun scripts/memory-bench/retrieval-bench.mjs --partition dev --arm P,full-r --output <path>
bun scripts/memory-bench/retrieval-bench.mjs --verify-sets   # re-check the four frozen sets and their rules
```

| Source | Stores | Query / gold |
| --- | --- | --- |
| `exchange-ingest` | LoCoMo dev (`robustness-locomo.json`, 60 questions), with each conversation ingested once. Compact-Bench's 30 drawn retention sessions, chunked like the exchange archive: verbatim text, a new chunk at each user message, a split at 16,384 characters. | LoCoMo: the question, with the evidence rounds as gold. Compact-Bench: each atom's literal value, with the chunks holding it as gold (abilities are atom kinds). |
| `full-r-snapshots` | `fixtures/memory-model/retrieval/snapshots/full-r.json`: gate M-3's 7 lifecycle seeds (reported per route) and the 12 LoCoMo temporal stores. Each hash is checked and a copy is opened. | Lifecycle: the key (the lifecycle's own recall query), with the notes holding its final value as gold (`owner` is unanswerable). LoCoMo: the question; a Rehearsal note covers the rounds named in `rehearsal-rounds.json`. |
| Sets | `fixtures/memory-model/retrieval/{paraphrase,non-english,parity,abstention}`, hashed into `memory-model-criteria.json` (amendment 19). | T5 hit@5 for paraphrase (48 rewrites; their text is in `<bench cache>/219.1/retrieval/paraphrase.json`) and non-English (20). T4: SQLite, markdown, in-memory and, with `PRISM_TEST_POSTGRES_URL`, Postgres, each compared with SQLite's ordered top 32. T6: AUROC and abstentions over 228 ids. |
| T8 scale | 10,000 and 100,000 generated notes in SQLite (`--no-scale` skips this leg). | The 60 parity queries; tool p50/p95. |

`PRISM_MEMORY_BENCH_SOURCE` must name a commit whose `packages/memory`, `packages/knowledge` and `src` match the working tree, so the harness may be newer than the product it measures. On every store, `P` and `full-r` recall with one configuration (`configHash.*Recall`), so offline they are one reading; only the `full-r` snapshots hold Rehearsal's notes. The baseline and its findings are in `docs/_evidence/memory-bench/219.1/`. Later arms (`RT`, `RT-cues`, …) join `armFabricConfig` as each task lands.

### The dense leg's offline screen (plan 219.3 Task 2)

**Closed 2026-12-05.** The screen failed its rule: the best pair, `en-small` convex(0.7), lost 4.4 to 4.7 points of Compact-Bench coverage against a 2-point limit. The owner closed the leg in criteria amendment 23. The harness and `docs/_evidence/memory-bench/219.3/` are kept for any later attempt, which would need a new owner decision and a newly registered rule.

`--embedder` runs the screen for the optional dense leg (gate M-D, rows D1–D7). Its rule is frozen before any reading in `memory-model-criteria.json` `denseLeg.screen` (amendment 22), and `dense/screen.mjs` `SCREEN_RULES` must equal it.

```sh
timeout 900  bun scripts/memory-bench/dense/embedders.mjs --install   # Transformers.js 4.3.2 from dense/lock + both pinned models
timeout 60   bun scripts/memory-bench/dense/embedders.mjs --check
PRISM_MEMORY_BENCH_SOURCE=<commit> timeout 1800 bun scripts/memory-bench/retrieval-bench.mjs --partition dev \
  --arm RT,dense-only --embedder en-small,multi-small --output docs/_evidence/memory-bench/219.3/screen.json
```

- **Embedders.** `en-small` is `bge-small-en-v1.5` (CLS pooling) and `multi-small` is `paraphrase-multilingual-MiniLM-L12-v2` (mean pooling). Both have 384 dimensions and take no role prefix, because the product sends no `input_type`. They are installed into `<bench cache>/219.3/`, never the workspace, and every file is checked against its sha256 before use. Vectors are cached there under the text's sha256. With a warm cache the run makes no network call: it is wrapped in `withNoNetwork`.
- **Routes.**
  - Lexical: RT's recall window (128) with each hit's BM25F relevance.
  - Dense: exact cosine against every note in the arm's scopes, top 128. A note is embedded from `embeddingKey`'s text.
- **Fusions.** `max` and a convex combination over the frozen weight grid. The similarity map and the weight are fitted on the **fit split**: the original-question rows whose `sha256(id)` starts with an even hex digit. They are read on the paraphrase set, the non-English set and the read split.
- **Metrics.** Ranking-level, the same for every arm, RT included: hit@5, candidate recall@32, and the coverage a 1,200-token budget shows under the recall budget rule. RT's tool reading is reported beside them.
- **Verdict.** The screen passes when some embedder and fusion pair shows both:
  - a paraphrase hit@5 gain (exact sign test, p < 0.05);
  - no D2 metric more than 2 points below RT on the read split of LoCoMo, Compact-Bench or the lifecycle snapshots.
- **Also reported:**
  - `dense-only`, a diagnostic;
  - D3 (non-English) with its cross-language subset;
  - what a store-side lexical candidate cap of 256, 512 or 1,024 rows would lose (a reading only, never built).
- **Worktree.** Run it from a worktree whose product paths are clean, as the `sourceRevision` check requires.

## Per-kind decay fit (plan 220 Task 2)

`decay-fit.mjs` reads plan 210's transferred row `retrieval.decay-per-kind` where decay can act: plan 219 Task 7's
seven multi-session lifecycle stores (the `full-r` snapshots the retrieval bench opens, hash-checked and copied),
recalled through `memory.recall` with every answerable lifecycle key at each project's own scope clock. Arms: the
shipped `DEFAULT_DECAY`, one shared value (0.4) and a 4 × 4 `episode` × `procedure` grid. No model call; ids and
per-row results only.

```sh
timeout 900 bun scripts/memory-bench/decay-fit.mjs --output docs/_evidence/memory-bench/220/decay-fit.json
```

The 2026-12-06 reading: all 18 arms tie on all 138 answerable rows (hit@5 1.0, candidate recall@32 1.0), so the
fixture fixes no fitted value; the table is kept (`210/decisions.md`, `dispositions.json`).

## Lexical leg speed: full read against slim read (plan 219.3 Task 9)

`lexical-leg-speed.mjs` writes seeded synthetic notes into SQLite, and into Postgres when `--postgres-url` is given:

- a Zipf-like vocabulary of 8,000 terms;
- 40–120 words per note;
- fabric metadata of bench size.

It runs each query through `queryLexical` twice, full (the store without `lexicalMatch`) and slim, alternating which read goes first. The two results must be equal or the run fails. It reports p50 and p95 per read, the matched-row counts and the gain.

```sh
timeout 3000 bun scripts/memory-bench/lexical-leg-speed.mjs --notes 10000,100000 --queries 200 \
  --postgres-url postgres://… --output docs/_evidence/memory-bench/219.3/lexical-leg-speed.json
```

- **Postgres.** Postgres runs `ANALYZE` after filling, as autovacuum would on a live store. Without statistics the by-id read scans the whole scope.
- **Rootless podman.** Run Postgres with `--network host` (with `-e PGPORT=<port>`). Through the default `pasta` port forward, replies of about 46 KB took a constant ~200 ms, while the server spent 0.4 ms.
- **CPU.** Run nothing else on the machine meanwhile.

## Markdown `index.md` write: each batch against coalesced (plan 219.3 Task 10)

`index-write-speed.mjs` seeds one markdown tree per size with the production codec, copies it, and opens the copy with `indexWrite: { coalesceMs }`. Both stores are reconciled until every seeded note is indexed (the open's pass is bounded by `limits.rebuildMs`). It times single-note upserts on each, alternating which store goes first, then `flush()`es the coalesced store. The two `index.md` files must be byte-equal or the run fails, and both are kept for a diff.

```sh
timeout 2400 bun scripts/memory-bench/index-write-speed.mjs --notes 5000,20000,50000 --writes 200 --coalesce-ms 1000 \
  --output docs/_evidence/memory-bench/219.3/index-write-speed.json
```

## Can Sleep replace its sources? (plan 223.1 Task 2)

`store-notes.mjs` reads every note of a SQLite store through the product, on a temporary copy: a packed note's text cannot be read
by SQL (plan 223.1 Task 4).

`consolidate-sim.mjs` applies the fold and purge rules of `consolidate-rules.mjs` to copies of the persona stores kept from
plan 223 Task 0.6 (they exist on one machine only) and measures used bytes and recall against the untouched copy and the paired
no-Sleep store. The rules, probes and go/no-go are registered in `docs/_evidence/memory-bench/223.1/design.md`; its hash is checked
on every run. No model call; evidence holds ids, counts and hashes.

```sh
timeout 600 bun scripts/memory-bench/consolidate-sim.mjs --half dev --grid                        # grid-dev.json
timeout 120 bun scripts/memory-bench/consolidate-sim.mjs --half dev --variant base --control      # control.json
timeout 120 bun scripts/memory-bench/consolidate-sim.mjs --half dev --pick '{"exchange":0.7}'     # pick.json: the grid's best only
timeout 120 bun scripts/memory-bench/consolidate-sim.mjs --half confirm                           # confirm.json, the picked variant once
timeout 120 bun scripts/memory-bench/consolidate-sim.mjs --half all                               # all.json, after the confirmation
```

- `--variant` takes `base` or JSON with the knobs that differ from the base.
- `--personas rf3,wa5` reads a few development personas and writes no evidence.
- The confirmation half stays closed without a recorded pick, for any other variant, and after the rules file changed.
- Copies stay in `.cache/memory-bench/223.1/work-<pid>/`.
- `recall` in a summary is `held`, `lost`, or `unread` when a probe set has under 30 queries: an empty set loses nothing, but it
  shows nothing either. `best` follows the registered rule, which lets an unread set pass; `bestRead` is the best variant with
  every set read, or `null`.
- P1 and P4 follow the design's words (any removed record). P1a and P4a ask only about records that were active before. Both
  must hold. `extra.stillHeld` (values a kept record also holds) and `corner` (settings outside the registered search) never decide.

## Does the built pack job lose anything? (plan 223.1 Task 8)

`pack-check.mjs` runs Sleep's real `pack` job on copies of the same 50 store pairs and applies the rules of
`docs/_evidence/memory-bench/223.1/design-2.md`: used bytes against the paired no-Sleep store in the same layout, per half; every
P2 and P3 query and one query per note through the real tool, packed against unpacked, character for character; every exported
record; and the median time of `memory.recall`. It ends with `growth.mjs`'s stream on SQLite, with and without `pack`. No model call.

```sh
timeout 1800 bun scripts/memory-bench/pack-check.mjs --write             # 223.1/product.{json,md}; exit 1 on a miss
timeout 120 bun scripts/memory-bench/pack-check.mjs --personas rf3,ns1   # a look, writes nothing
```

- `Date` stands still for both copies while they answer; nothing in a returned text is normalised.
- The growth stream loads LongMemEval-M from the cache and needs about 12 GB of memory.
- Copies stay in `.cache/memory-bench/223.1/pack-check-<pid>/`.
