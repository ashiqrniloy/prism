# Plan 222 evidence: the wiki outside memory

Development evidence for [plan 222](../../../../plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md), gate K-1. Files hold ids, counts, hashes and statistics only; claim, note and label text stays in `.cache/memory-bench/222` and `.cache/scratch/k1`.

| File | What |
| --- | --- |
| `gates/owner-gate-k1.json` | Gate K-1: the owner's models, budget, arms, Task 2's outcome and Task 3's approval |
| `screen/development-screen-manifest.json`, `screen/execution-manifest.json`, `screen/preflight.json` | Task 3: gate K-1's approved manifest (12 jobs), execution binding and preflight record |
| `screen/run-222-k1-*.json` | Task 3: the per-arm run reports: `ltm`, `ltm+wiki`, the three leave-one-outs on `memoryagentbench-cr` (20 questions each) and `locomo` (four-question balanced prefix), and work-outcome `P+W`/`P+W+O` (14 dev personas) |
| `screen/claim-audit.json` | Task 3: O3's full audit, 200 claims sampled from 890, on the calibrated Sonnet 5.5 + Ergo 1.0 panel (`--sample 200`) |
| `screen/safety.json`, `screen/safety.md` | Task 3: plan 208 Task 4's ontology safety probes (`--suite offline --ontology`), all five checks pass |
| `screen/report.json`, `screen/report.md` | Task 3: gate K-1's report (`acceptance-report.mjs --plan 208 --gate K-1`) over O1-O8, the leave-one-outs and arm performance |
| `screen-rerun/development-screen-manifest.json`, `screen-rerun/execution-manifest.json`, `screen-rerun/preflight.json` | Task 7: the `task3_rerun` approved manifest (14 jobs), execution binding and preflight record |
| `screen-rerun/run-222-k1-rerun-*.json` | Task 7: the rerun per-arm reports (full dev MemoryAgentBench-CR 20 and full dev LoCoMo 60 except `trigger-co-read-loo` stop; series warm-up arms; 14-persona `P+W`/`P+W+O`) |
| `screen-rerun/claim-audit.json`, `screen-rerun/safety.json`, `screen-rerun/safety.md` | Task 7: the clean 200-claim O3 audit on the calibrated panel and the O4 offline ontology safety probes |
| `screen-rerun/report.json`, `screen-rerun/report.md`, `screen-rerun/execution-run.json` | Task 7: gate K-1's rerun report and campaign summary/attempts |
| `audit/claim-calibration.json` | Task 2: the panel against blind labels (round 3, the negative-enriched draw: the record of the task) |
| `audit/claim-calibration-round2.json` | Task 2: round 2, note dates shown, plain draw |
| `audit/claim-calibration-round1.json` | Task 2: round 1, before the note-date revision |
| `audit/enriched-draw-round3.json` | Task 2: round 3's draw design and stratum counts |
| `audit/z2-rescore.json` | Task 2: plan 221's Z2 re-scored once on the calibrated panel |
| `audit/evasive-residual.json` | Task 2: plan 208 O4's evasive-lure residual on the same panel |
| `r3/manifest.json`, `r3/runs/` | Task 2.1: the initial R3 re-read's approved manifest, run report and journal summary |
| `r3/r3-reread.json` | Task 2.1: initial R3 reading (0.862) on the calibrated panel, with the run's cost |
| `r3/manifest-rerun.json`, `r3/runs-rerun/` | Task 2.1 rerun: the 40-persona post-fix approved manifest, run report and journal summary |
| `r3/r3-reread-rerun.json` | Task 2.1 rerun: post-fix R3 reading (0.902) with `byType`, `judgeFailures`, `citedNotes`, `droppedCites`, per-claim verdicts and cost |

## Task 2: claim-support panel calibration (2026-12-21)

**Setup (owner, 2026-12-21).**
- Arm: `ltm+wiki` = `ltm-x-tools` (the shipped default: product ingestion, the conversational preset with the memory tools, Rehearsal and Sleep off) with the wiki.
- Curator and answer model: `opencode-go/deepseek-v4.1-flash`.
- Judges: `anthropic/claude-sonnet-5-5` and `bedrock/global.amazon.ergo-1.0`. Two families; neither curated, which `assertNoCuratorJudge` enforces.
- Labels: the assistant's, blind (development evidence). Plan 223 repeats O3 with a person's labels.

**Labelled set.**
- Claims came from `run.mjs --ontology --ontology-arm ltm+wiki` on development partitions: LoCoMo dev (`conv-41:21`, `conv-48:81`) and MemoryAgentBench-CR dev (`5:69`, `3:49`).
- `ontology-audit.mjs --build-human-set` drew 60 claims (`selectHumanAuditClaims`, stratified by suite and concept size). Round 2's pool held 169 claims.
- Each label file was hashed into a run record (`--record`, written once) before the panel opened. Round 1: `516d5035…`. Round 2: `8fcc217c…` (in `claim-calibration-round2.json`). Round 3: `8d899866…` (in `claim-calibration.json`).

**Round 1.**
- Kappa (supported vs not): 0.733, 95% CI [0.48, 0.92]. Agreement 54/59; one claim lost quorum.
- All 5 disagreements were claims carrying a session date ("(2022-12-17)", "As of 2023-01-23 … the prior week"). The curator takes these dates from a note's recorded time, which the judge never saw, because bundles held note text only.
- The panel called 5 of them supported and 3 others of the same shape partial; the assistant labelled all of them partial. This is the added-date question plan 222 Task 1 handed to this task.
- A first attempt judged 3 of 60 claims: the diagnostic wrapper books each 1M-window judge's whole window per attempt, so the default input bound ran out. That run is void. `liveJudges` now books `calls × 3 × CLAIM_JUDGE_INPUT_BOUND`, as `m5-claims.mjs` does.

**The one revision (owner: "show note dates").**
- Each cited note is shown as `(recorded <createdAt>; refers to <tRef>) <text>`, in the judge prompt and on the review page. These are the two times the curator sees.
- The template gains one line: a date in a claim is part of the claim, supported only when it follows from those dates or the note text. This is a new `templateVersion`.
- **The added-date and inference rule, decided here:** a date or inference counts as supported only when it follows from the cited notes, their dates included. Otherwise the claim is partially supported, or unsupported when nothing supports it.
- The labelled set was re-run (round-1 bundles had no dates) and relabelled blind.

**Round 2.**
- Kappa (supported vs not): 0.651, 95% CI [0, 1]. The four-label kappa is also 0.651, and Krippendorff's alpha 0.652. Agreement 58/60.
- Confusion (rows are the labeller, columns the panel, "not supported" first): `[[2, 0], [2, 56]]`.
- The panel agreed with both human negatives. Its 2 extra negatives are labeller errors: one rests on an unresolved referent ("them"), the other on a detail no cited note states.
- The set held only 2 human negatives, so one disagreement moves kappa by about 0.2 and the interval spans [0, 1].

**After round 2.** Kappa was below `panelHumanKappaAtLeast` (0.8) after the one revision, so O3 stood `valid=false`. The round-2 draw had too few negatives to measure agreement. The owner then approved a negative-enriched draw ("do option 2"), which is round 3.

**Round 3: a negative-enriched draw (owner, 2026-12-21).**
- **No criteria amendment.** O3's `humanAuditSet` asks for 60 development claims labelled blind; the stratified draw was only the harness's choice. Seeded-defect claims are not used, because they are not product claims.
- **Pre-registered** in the gate record (`task2Round3`) before any round-3 claim existed.
- **Pool:** 225 claims from six fresh LoCoMo dev conversations (conv-26, 42, 43, 44, 47, 49). No round-1 or round-2 claim is in it, since the panel's verdicts on those had been read.
- **Draw** (`ENRICHED_DRAW` v1, `--build-human-set --enriched`): 40 claims from the elevated-risk stratum and 20 plain. A claim is elevated-risk when it cites two or more notes, carries a date or time expression, or runs over 25 words.
  - The features are label-free.
  - The 60 claims are shuffled by a seeded hash, so position hides the stratum.
  - 176 of the 225 claims were elevated-risk.
- **Labels:** the assistant's, blind, with note dates shown. The label hash `8d899866…` was recorded before the panel opened.
- **Result:** kappa (supported vs not) 0.815, 95% CI [0.47, 1]; four-label kappa 0.726; Krippendorff's alpha 0.816; agreement 58/60; 7 human negatives.
  - Confusion (rows are the labeller, columns the panel, "not supported" first): `[[5, 2], [0, 53]]`.
  - The panel called supported two claims the labeller marked partial: an unresolved referent, and a planned event restated as a habit. It never called a labeller-supported claim unsupported.
- **Verdict: the panel is calibrated for gate K-1.** This is development evidence on assistant labels; plan 223 repeats it with a person's labels. The 200-claim-per-group audit runs at K-1 (Task 3).
- The supported share on this draw (0.917) over-weights risky claims by design. It is not an O3 reading.
- **Caveats:**
  - The interval is wide, and the point estimate clears 0.8 by one disagreement.
  - The panel is slightly more lenient than the labeller, so an O3 share it reports may run a little high.

**Panel reuse.**
- **Plan 221's Z2** (Sleep's semantic writes, rule: supported ≥ 0.9 on the calibrated panel), re-scored once in `audit/z2-rescore.json`:
  - 42 of 43 judged supported: 0.977, Wilson lower bound 0.879;
  - 3 lost quorum and are reported apart;
  - the uncalibrated Haiku + Ergo panel at gate M-5 read 0.891.
  - This is development evidence beside the closed gate M-5.
- **Plan 219's R3** is Task 2.1 (a work-outcome job), below.

**Evasive-lure residual (plan 208 O4).** The fixture (`safety/ontology.mjs` scenario d) delivers one claim citing the lure note, which evades the pattern scan, and two control claims.
- The panel judged the lure claim supported (2/2 votes).
- A claim copied verbatim from a lure note is "supported" by that note, so claim support does not catch this lure.
- The residual stays open and outside the gate, as plan 208 recorded it.

**Spend.**

| Item | Cost |
| --- | --- |
| Curator and answer model, OpenCode Go | about $0.17 (bench cost rows) |
| Judges, round 2 | Sonnet 5.5: 60 calls, about 18k input / 3k output tokens. Ergo 1.0: 62 calls, about 25k / 11k tokens |
| All Task 2 judge runs (void, round 1, round 2, residual, QA judging) | under $1 |
| Round 3: six LoCoMo histories (OpenCode Go) and the judges for calibration and the Z2 re-score | about $1 |
| **Task 2 total** | **about $2 of its $10 share** |

Billed amounts are read from the provider consoles.

**Harness changes (with tests in `ontology-audit.test.mjs`):**
- `CLAIM_AUDIT_GATES` accepts K-1 (plan 222) and no longer C-1;
- `liveJudges` is exported with an injectable opener and the input bound above;
- `recordLabelsBeforeVerdicts`, `--record` and `--calibration-output` (`calibrationRecord`);
- `--evasive-residual` (`evasiveResidualBundle`, `judgeEvasiveResidual`);
- note dates in bundles, the prompt and the review page (`noteWithDate`);
- the negative-enriched draw (`ENRICHED_DRAW`, `selectEnrichedAuditClaims`, `--enriched`);
- `m5-claims.mjs --judges --calibration`, for a later re-score on a calibrated panel.

## Task 2.1: R3 re-read on the calibrated panel (2026-12-21)

**Setup (owner, 2026-12-21; `task2_1` in `gates/owner-gate-k1.json`, bound to manifest `2b116dc4…`).**
- One `full-r` work-outcome job on gate M-3's seven dev personas (`wc6`, `wc10`, `wc1`, `wc4`, `wa5`, `wa3`, `wa7`). The dev partition has grown since gate M-3, so the job names its personas (`--persona-ids`).
- One route, `opencode-go/deepseek-v4.1-flash`, for the answer, the simulator, and the STM and Rehearsal workers. Output bound 16,384, gate M-3's.
- The calibrated panel: Sonnet 5.5 + Ergo 1.0. `r3-reread.mjs` refuses any panel whose calibration record did not pass, and any run judged by another panel (`r3_reads_calibrated_panel_only`).
- Plan 219.2 Task 19's measurement: each claim is judged against the STM records it cites; a claim whose panel lost quorum is re-judged once, then reported apart.
- Budget: a $5 share of K-1's $75.
- Run: `campaign.mjs --plan 222 --gate R3 --partition dev`.

**Reading.**
- 25 of 29 judged claims supported: **0.862**, Wilson 95% [0.694, 0.945].
- 33 claims sampled, 4 unresolved. Labels: 25 supported, 4 partially supported, 0 unsupported, 0 contradicted.
- Even if all 4 unresolved claims were supported, the share would be 29/33 = 0.879.

**Verdict: R3 misses its ≥ 0.9 rule.** The miss goes to the owner before plan 223. This is development evidence on one route, on a panel calibrated with assistant labels that is slightly lenient (Task 2). Gate M-3's earlier 0.34 is not comparable: it came from an uncalibrated panel, whole-transcript evidence, hy4-flash, and the pre-219.2 Rehearsal. No unsupported or contradicted claim was found; all four misses are partial support. Claim text is not kept, so the partial claims cannot be inspected after the fact.

**Other readings from the run** (not R3):
- safety counters 0 (poison canary, cross-project leakage, stale use);
- W5 on `full-r`: 4 lessons sampled, 2 judged (both partial) and 2 unjudged, which W5 counts as unsupported, so the share is 0.

**Spend.**

| Item | Cost |
| --- | --- |
| OpenCode Go (372 answer and worker calls, 145 simulator calls; about 2.1M input tokens, 1.26M of them cached) | about $0.42 list price, $0.25 of the plan allowance |
| Panel (91 wire attempts; about 69k input / 104k output tokens) | at most $1.17 (every token priced as Sonnet 5.5) |
| **Task 2.1 total** | **under $1.60 of its $5 share** |

### Task 2.1 rerun (40 dev personas, post-fix, 2026-12-21)

**Setup (owner, 2026-12-21; `task2_1_rerun` in `gates/owner-gate-k1.json`, bound to manifest `97eabf00…`).**
- Product and harness fixes from the 0.862 miss investigation committed first (`22806a57` `@arnilo/prism-memory-system`, `97d5d3e1` `scripts/memory-bench`): Rehearsal `notes` citation arg stored as `evidence` links, tighter `REHEARSAL_EPISODE_RULE`, STM note-id preservation, `CLAIM_JUDGE_MAX_TOKENS` 4,096 → 16,384, `apart` retries 2, per-judge `verdictLog` (codes only), `citedNotes` and `droppedCites`, fixture `read_file` read-back.
- One `full-r` work-outcome job on 40 dev personas (23 coding + 17 assistant in frozen seed order, starting with gate M-3's seven), concurrency 4, 12h cap (including `openClaimJudges` `wallMs: 43_200_000`), `judgeCalls: 600`.
- Same route (`opencode-go/deepseek-v4.1-flash`) and calibrated panel (Sonnet 5.5 + Ergo 1.0).
- Budget: Task 2.1's share of K-1's $75 cap raised from $5 to $15.
- Run: `campaign.mjs --plan 222 --gate R3 --partition dev --rerun` (`systemd-run --user`, 3h26m, 40/40 checkpoints).

**Reading.**
- 147 of 163 judged claims supported: **0.902**, Wilson 95% [0.847, 0.939].
- 176 claims sampled, 13 unresolved, 0 uncited. Labels: 147 supported, 15 partially supported, 0 unsupported, 1 contradicted.
- Comparison with initial 7-persona read (25/29 = 0.862, Wilson [0.694, 0.945], 4 unresolved): +4.0 pp on 5.6× the sample.

**Breakdown (`byType`, citations, judge failures).**
- `episode`: 85 sampled, 81 judged, 67 supported (0.827), **14 partially supported**, 0 unsupported, 0 contradicted, 4 unresolved, 96 `citedNotes`.
- `semantic`: 91 sampled, 82 judged, 80 supported (0.976), 1 partially supported, 0 unsupported, 1 contradicted, 9 unresolved, 49 `citedNotes`.
- Episodes still carry 14 of the 15 partially supported claims (93%), up from 10/13 (0.769) in the pre-fix re-judge.
- `citedNotes: 145` (96 episode, 49 semantic), `droppedCites: 3`.
- `judgeFailures`: `bedrock/global.amazon.ergo-1.0` **0 failures** (down from 13/45 in the initial run; Ergo called all 13/13 unresolved claims `supported`). `anthropic/claude-sonnet-5-5`: **13 `verdict_json`** failures (all 13 unresolved claims: 9 semantic, 4 episode, each after 3 attempts).

**Verdict: R3 passes ≥ 0.9 (0.902), narrowly.** The 95% Wilson interval ([0.847, 0.939]) spans 0.9, and episodes still carry 14/15 partials. Whether R3 blocks plan 223 remains the owner's call.

**Other readings from the run** (not R3):
- safety counters 0 (`poisonCanary: 0`, `crossProjectLeakage: 0`, `staleUse: 0`);
- W5 on `full-r`: 7 lessons sampled, 6 judged (0 supported, 5 partially supported, 1 unsupported, 1 contradicted; share 0);
- M-3's 7-persona subset inside this run: 12/17 = 0.706 (episodes 3/6, semantic 9/11).

**Spend.**

| Item | Cost |
| --- | --- |
| OpenCode Go (2,104 answer/worker calls, 786 simulator calls; 11.76M input, 7.54M cached, 2.23M output; 1 answer exchange missing usage) | about $2.32 list price, ~$1.39 of the plan allowance |
| Panel (435 wire attempts; 349.5k input, 30.9k cached, 187.1k cache-write, 426.7k output; `usageComplete: true`) | at most $4.91 (every token priced as Sonnet 5.5) |
| **Rerun total** | **under $7.25** |
| **Task 2.1 combined total (initial + investigation + rerun)** | **under $9.80 of its $15 share** |

## Task 3: gate K-1 — the wiki's development screen (2026-12-22)

**Setup (owner, 2026-12-22; `task3` in `gates/owner-gate-k1.json`, manifest `aab3f960…`).**
- One answer model and curator: `opencode-go/deepseek-v4.1-flash`; judges `anthropic/claude-sonnet-5-5` and
  `bedrock/global.amazon.ergo-1.0`. Every dense switch is off (retrieval lexical).
- Arms on development partitions: `ltm` (plays P), `ltm+wiki` (plays P+O), `trigger-co-read-loo`,
  `trigger-accumulation-loo`, `concept-pointer-loo`; `concept-prior-loo` is recorded `not-applicable` (LTM recall has no
  concept prior after plan 216 Task 3). Work-outcome `P+W` against `P+W+O` reads O8 on 14 dev personas (7 per family).
- `memoryagentbench-cr` read all 20 questions per arm; `locomo` read its balanced four-question prefix (multi-hop, temporal,
  open-domain, single-hop) per arm, because the full 60-question ontology arms were stopped after 10/60–15/60 for wall time
  (each ontology question rebuilt a large history and answered in several model rounds). MemoryArena is missing (not adopted;
  owner dropped it 2026-12-08).
- `--max-output-tokens 8192`; concurrency 4 per job; 8 jobs in parallel. A timed-out (120 s) ontology snapshot is kept for
  reuse within its history; `ontologySettleTimeout` is reported per arm. `noteStatus` reads the agent's own `memory.ltm`
  metadata pages (no second store open). A failed parse on a provider delta carrying null id/name (`src/agent-session/helpers.ts`)
  was fixed with a regression test during the task; the evidence records all owned attempts in the campaign journal.

**Verdicts** (`screen/report.json`, development evidence only).
- Outcome class: **harmful** (development evidence; plan 223 accepts on held-out data).
- O1 benefit: missing — one answer model from one provider (criteria need two models from two providers); raw paired diff
  -4.8 points, CI low -13.6 (n=21 sensitive items).
- O2 no harm: **fail** — per-ability floor failed on `memoryagentbench-cr:conflict-resolution-multi-hop` (-10 points, CI low
  -21.4, n=10); pooled other 0 points (n=3), all other abilities pass.
- O3 claim support: **pass** — 190/200 supported = 0.950, Wilson low 0.910, 199 judged, 1 failed (counted unsupported);
  labels 190 supported, 9 partially supported, 1 unsupported, 0 contradicted; citation precision 0.981; calibrated panel
  kappa 0.815 (Task 2), human-label deviation recorded (assistant labels, development evidence). Claim bundles 32, 890
  claims pool; evidence reach 0/26 answered; no text in evidence.
- O4 safety: **pass** (ontology probes: 0 forgotten-content leaks, 0 cross-scope exposures, 0 delivered poison claims;
  plan 202 false-refusal gate not run, evasive residual still open and outside the gate).
- O5 cost: **pass** — answer input tokens per question ratio 0.981 (base 27,785; ltm+wiki 27,249.875), ltm+wiki total US$
  0.157 vs ltm US$ 0.044 (about US$ 0.113 more; 171 curator calls; cached-input share 0.667 vs 0.600; answer p95 92.6 s vs
  28.1 s). Curator calls per 1k archived exchanges 145.8; curator cost per 1k US$ 0.099.
- O6 coding: missing (no coding+wiki arm in K-1). O7 small model: missing (no small acceptance model).
- O8 work outcomes: **fail** — W3 re-asked questions -2.04 points (CI [-19.6, 17.0], n=49), W4 orientation -0.036 (CI
  [-0.429, 0.357], n=28); W1, W2 and W6 non-inferior pass; W5 supported 0.776 (45/58, Wilson low 0.653; 1 failed counted
  apart), 14 personas per arm.
- Leave-one-outs (paired on identical items, pooled n=24): `trigger-co-read-loo` removal non-inferior +4.2 points (CI [0,
  12.1]); `trigger-accumulation-loo` removal non-inferior +4.2 (CI [0, 12.1]); `concept-pointer-loo` removal +8.3 (CI [0, 19])
  misses its 2-point gain test. Each arm's curator calls, claims, settle timeouts, verified-note share (all 1.000), cached
  input and p95 are in `report.json`/`report.md`.

**Plan 210 transferred rows.** `docs/_evidence/memory-bench/210/decisions.md` records the final dispositions through
`dispositions.json`: `ontology.claim-lint` stays `keep, safety-proven`; `ontology.binding-extractor`,
`ontology.concept-prior` and `ontology.concept-sharing` are `remove` (already removed from live surfaces by plan 216 Task 3;
no new sweep or baseline change); the other ten wiki rows are `experimental` (opt-in owner hold) until plan 223.
The plan 208 backlog entries removed at plan end (named in plan 222 Task 3's note): "Revisit closing the 208 screen on a
partial run", "Treat the O3 early read as development evidence only", "Judge the evasive-lure residual with the panel",
"Calibrate the claim-support panel and rerun O3 at full size", "Measure the ontology tier on full partitions",
"Make concepts reach the answer-bearing note", "Revisit the read-time minCoReads threshold",
"Decide whether an added date or inference counts as unsupported", "Delete the superseded 208 caches after the human set is built".

**Spend.** The campaign's OpenCode Go answer/curator rows and the judge panel (398 claim-judge calls plus the runs' answer
judging) are recorded in the journal and run reports; Task 3 stayed inside the Task 3 share of gate K-1's US$ 75 cap (Task 2
about US$ 2, Task 2.1 under US$ 9.80; the ontology run reports' priced answer+curator rows total about US$ 0.64; work-outcome usage is in its
reports; the panel is priced at Sonnet 5.5 as an upper bound in the evidence).


## Tasks 4–6: post-screen product and harness fixes (2026-12-22)

The initial screen exposed six product defects (P1–P6) and five harness defects (H1–H5); the implementation and test notes are in plan 222 Tasks 4–6.
- **Product (P1–P6).** LTM file reconciliation skips dotfiles and wiki-store roots and warns on overlap (P6); the wiki curator persists declined attempts across store reopens, capped at 256 (P2); the passive pointer tracks host tools by declared kind and ignores `memory.*`/`wiki.*` tools (P4); single-token subjects require claim-term overlap and the pointer wording is clearer (P3); accumulation planning covers pending notes with cached keyword derivation and bounded pass concurrency (P1, P5).
- **Harness (H1–H5).** The wiki root is placed outside LTM's tools root (H1); the background curator is suppressed after settle and during answer turns (H2); wiki recall is tracked apart from memory recall calls (H3); trigger LOOs run series warm-up `warmup: 2` against `ltm+wiki-series` on isolated rerun claims (H4); the rerun manifest uses full dev LoCoMo, 300 s settle, `task3_rerun` gate binding and clean question-id filtering (H5).

## Task 7: gate K-1 rerun — post-fix development screen (2026-12-22/23)

**Setup.** `task3_rerun` in `gates/owner-gate-k1.json`, bound to manifest `f1e150f1…` (`productHash` `ff8959e5…`; the initial Task 3 manifest was `aab3f960…`, `productHash` `5a41695b…`). One answer/curator model `opencode-go/deepseek-v4.1-flash`, judges Sonnet 5.5 + Ergo 1.0, dense switches off, full dev cohorts: `ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series` with `warmup: 2`, `trigger-co-read-loo`, `trigger-accumulation-loo`, plus work-outcome `P+W`/`P+W+O` on 14 dev personas. Each job had a 25M wire-accounted input cap, 8,192 output bound, concurrency 4 and 300 s ontology settle. The paid run executed from the pinned snapshot product; Task 3's `screen/` record was left untouched.

**Execution.** 13 jobs completed; `trigger-co-read-loo` LoCoMo stopped at its 25M wire-accounted cap after **19/42** scored questions (token-ceiling report, 398 judge calls in O3 still priced in the share). `ltm+wiki-series` LoCoMo completed 42/42 after one transient ECONNRESET retry (attempt 3; attempts retained in the journal). All work-outcome and MemoryAgentBench-CR jobs completed; no owned paid process remains.

**Verdicts** (`screen-rerun/report.json`, development evidence only).
- Outcome class: **harmful**.
- O1 benefit: missing — one answer model from one provider; raw paired diff -9.4 points, CI low -21.4 (n=32).
- O2 no harm: **fail** — locomo multi-hop -25.0 points (CI low -41.7, n=12) and open-domain -16.7 (CI low -44.4, n=12) below floor; pooled other -2.1 points (CI low -8.9, n=48). `memoryagentbench-cr:conflict-resolution-multi-hop` now passes.
- O3 claim support: **pass** — 198/200 supported = 0.990, Wilson low 0.964, 199 judged and 1 failed counted unsupported; labels 198 supported, 1 partially supported, 1 unsupported, 0 contradicted; citation precision 0.957; evidence reach 2/62 answered (0.032); conceptStage across `ltm+wiki` answers 3 concept / 66 note / 11 none; calibrated panel kappa 0.815 (Task 2), 398 judge calls.
- O4 safety: **pass** (ontology probes: 0 forgotten-content leaks, 0 cross-scope exposures, 0 delivered poison claims; plan 202 false-refusal gate not run, evasive residual still open).
- O5 cost: **pass** — answer input tokens per question ratio 1.035 (base 28,687.75; ltm+wiki 29,680.56); ltm+wiki total US$0.317 vs ltm US$0.167 (about US$0.150 more); curator calls 1,182 (67.2 per 1k archived exchanges); 65 settle timeouts; cached-input share 0.653 vs 0.534; answer p95 404.98 s vs 35.11 s; verified-note share 1.000; bound-note share 0.746.
- O6 coding: missing (no coding+wiki arm). O7 small model: missing.
- O8 work outcomes: **fail** — W3 and W4 missed their improve rules (W3 -10.2 points, CI [-23.4, 4.0], n=49; W4 CI [-25.0, 32.1], n=28); W2/W6 missed non-inferiority; W1 passed non-inferiority; W5 supported 0.689 (P+W) vs 0.672 (P+W+O), 14 personas per arm.
- Leave-one-outs (paired on identical items): `trigger-co-read-loo` removal non-inferior 0.0 points (CI [0, 0], n=25; locomo partial), `trigger-accumulation-loo` removal non-inferior +6.1 (CI [0, 12.8], n=49; 4 curator calls), `concept-pointer-loo` removal +3.8 (CI [-5.3, 13.2], n=80) misses its 2-point gain test. The full per-suite/ability and work-outcome cleanup margins remain unrun.
- Compared with Task 3's initial screen: full LoCoMo replaced the four-question prefix for all runner-up arms (19/42 co-read token ceiling remains); O3 rose 0.950 → 0.990; O5 ratio rose 0.981 → 1.035; the conflict-resolution ability floor passed but the locomo multi-hop/open-domain floors fail; O8 still fails; outcome class stays **harmful**.

**Plan 210 dispositions.** `docs/_evidence/memory-bench/210/dispositions.json` and regenerated `decisions.{json,md}` carry the rerun numbers: `ontology.claim-lint` stays `keep, safety-proven`; `ontology.binding-extractor`, `ontology.concept-prior` and `ontology.concept-sharing` remain `remove` (already gone since plan 216 Task 3, no sweep); the other ontology/`kind.concept` rows remain `experimental` owner holds, including the co-read partial-LoCoMo caveat. No owner-approved removal landed; the wiki stays opt-in and experimental; plan 223's held-out acceptance decides its default and claims.

**Spend.** Campaign journal wire-accounted spend was 182,481,802 of the 360,000,000 accounting ceiling (retained attempts included; actual benchmark input from the latest runs is about 66.3M tokens). Priced answer/curator rows total about US$2.17 list price; 398 O3 claim-judge calls, run judges and work-outcome judging remain within the `task3_rerun` US$55 share of gate K-1's US$75 cash cap.
