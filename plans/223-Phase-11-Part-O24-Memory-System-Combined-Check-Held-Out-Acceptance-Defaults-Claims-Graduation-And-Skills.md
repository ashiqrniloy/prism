# Phase 11 Part O24 — Memory system: combined check, held-out acceptance, defaults and claims, graduation, skills

> **Amended 2026-11-10 (plan 224 Task 2):** package names follow the seven-bundle map of roadmap Part 3 — `@arnilo/prism-memory-system` (the bundle root `.` and its `/core` subpath) and `@arnilo/prism-knowledge/{wiki, rag}`. Directories do not change, so read every name below as that specifier once plan 224 Task 8 lands.

> **Amended 2026-11-12 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md)):** `beam-1m` and `longmemeval-m` leave every memory-model gate. They are QA over imported chat logs, not this product's work, and at about 1M tokens a question they cannot reach a deciding sample. Plan 218.1 runs a lean external screen on Compact-Bench for the session tiers. MemoryArena (declarative LTM across sessions) and STATE-Bench's Agent Learning Track (procedural learning and Sleep) are the chosen replacements below, but their adoption is **deferred** (owner, 2026-11-12: cost and time); their rows read `missing` until an adoption task runs before this plan's gate. Plan 218.1 Task 1 re-scopes the criteria rows to match. `locomo` and `memoryagentbench-cr` stay until the owner decides on them.

> **Amended 2026-11-13 (owner, memory evaluation; design §14):** gate A reads the cheap baseline arms once with everything else, defaults and claims follow rules fixed before the read, and a mechanism deferred by the R1 checkpoint is listed as not shipped. [plan 218.2](218.2-Phase-11-Part-O19.2-Memory-System-Session-Tier-Hardening-For-Small-Workers-Durable-Signals-Recall-Query-Verdict-Format-And-Baseline-Arms.md) builds the arms.

> **Amended 2026-11-17 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md) Tasks 4–6):** the session tiers are judged on LOCA-Bench (task success while the environment outgrows the context budget) and on τ-bench policy survival; long-term memory on MemoryArena and AMA-Bench. Their `heldout-a` partitions join Task 2's held-out suites. **If gate A passes, the owner intends a research paper** on the memory model: the claims in Task 3 then carry the protocol a paper needs (same-model baselines, intervals, the held-out read, ablations by tier), and a write-up task is planned after this plan, not inside it.

> **Amended 2026-11-29 (owner 2026-11-27, working memory dropped; [plan 218.4](218.4-Phase-11-Part-O19.4-Memory-System-Remove-Working-Memory.md) Task 6):** the memory model is STM → Rehearsal → LTM, plus Sleep. The full product, the probes, the bisection order, the component interaction and the claims below are re-cut without WM. Gate M-2 is dropped (criteria amendment 12), so its WM default row is replaced by the session-tier default: STM-only, shipped since 0.14.0 and supported by plan 218.5's held-out rule `1651acc7` (STM-only beats LLM compaction and mem0), which gate A confirms or reverses.

> **Amended 2026-12-04 (owner request, storage and retrieval evaluation; [plan 219.3](219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md)):** if plan 219.3's gate M-D kept the optional dense leg, this plan reads it with everything else. Task 1 adds its offline rows, one paired development arm and a bisection step; Task 1.1 reads it beside mem0; Task 2 carries one side arm in the single held-out read (row D10); Task 3 sets its defaults and the wording of the retrieval claim. If gate M-D dropped the leg, these amendments are dropped and Task 3 records the measured negative result.

> **Dropped 2026-12-05 (owner; plan 219.3 Task 2):** the dense leg's offline screen failed its registered rule and the owner closed the leg, so gate M-D never runs. Every item below marked as from plan 219.3 or conditional on gate M-D is dropped. Retrieval stays lexical (`docs/_evidence/memory-bench/219.3/`).

> **Amended 2026-12-21 (owner, gate M-5 closed; [plan 221](221-Phase-11-Part-O22-Memory-System-Sleep-Offline-Consolidation-Semanticization-Procedure-Extraction-And-Forgetting.md) plan end):** gate M-5 closed on six-session personas with Z4 pass, Z3 miss and Z1/Z2 missing by rule. Its two open questions move here as Task 0.6, before the freeze: Sleep on long-lived stores, and a scale fixture that holds the tools its procedures name. Task 1 reproduces M-5's closed direction and reads Task 0.6 beside it.

> **Amended 2026-12-26 (owner, Sleep's goal; [plan 223.1](223.1-Phase-11-Part-O24.1-Memory-System-Sleep-Consolidates-Fold-Sources-Merge-Repeats-And-Purge-So-The-Store-Shrinks.md)):** Sleep is to consolidate and shrink the store with recall held, not to raise accuracy. Plan 223.1 runs after Task 0.6 and **before Task 1's freeze**. Task 1 then reads the amended Z3 row (and Z5) from it. If its offline gate says no-go, Task 1 proceeds on today's Sleep. **Result (2026-12-26): done.** Sleep now ends with `pack`, which stores notes in fewer bytes and deletes nothing. Z3 is amended and Z5 added (criteria amendment 37). Task 1's freeze is no longer blocked by 223.1.

> **Deferred out of 0.17.0 (owner, 2026-12-27; plan 278 Task 10):** the memory experimentation is not complete. Tasks 1, 1.1, 2, 3, 4 and 5 stay open for a later release; Task 0.6 is done and plan 223.1 has landed on `wip/0.17.0`. 0.17.0 keeps STM as the only memory system in force by default and leaves `ltm`, Rehearsal and Sleep off by default and experimental. The defaults, golden normalization and golden re-pin are recorded in plan 278 Task 10.

## Objectives

- Accept the rebuilt memory system and the wiki **once**, on held-out partitions, and set what ships from the verdicts. This is the work plan 210 Tasks 8 (the freeze), 9, 10 and 11 carried until 2026-11-08, re-pointed at the final product.
  - **Combined development check.** Every component on, against plan 210's slimmed product, with bisection on a miss. Then a product freeze.
  - **The one held-out acceptance (gate A).** Four pinned criteria files: plan 202's robustness rows, plan 208's wiki rows, plan 209's work-outcome rows and the memory-model rows (plan 216 Task 2), with one remediation round.
  - **Preset revision, defaults and claims**, each worded as a verdict.
  - **Graduation** of the surviving packages from the experimental line.
  - **Agent-facing skills** for memory and for the wiki, on the final surface.

## Expected Outcome

- `docs/_evidence/memory-bench/223/{final,freeze}/*`: the combined check and the frozen product hash, with the readiness cache pin passing for it.
- `docs/_evidence/memory-bench/{202,208,209,memory-model}/acceptance/*`: one verdict per criterion, computed with no hand-set value.
- The `conversational` and `coding` presets at their accepted revision; reference-host defaults per verdict; `scripts/memory-bench/defaults.json`; every README and `PRODUCT.md` claim matching its verdict.
- `@arnilo/prism-memory-system`, `@arnilo/prism-memory-core`, `@arnilo/prism-rag` and `@arnilo/prism-wiki` leave the `experimental` list with their first stable versions (published by the release process, not by this plan). The retired names are deprecated as owner actions.
- A `memory-recall` skill (memory) and a `wiki` skill (the wiki), each listed only when its tools are advertised.

This implements the acceptance and graduation step of roadmap Phase 11 "Memory model", after plan 222. It is the last plan of the memory track. **No review task:** it changes defaults, presets and docs, and adds skills through the existing `PackageAPI.skills.addDir` and `Skill.requiresTools` contracts; no kernel contract changes. Publishing follows the release process (plan 215's tooling); this plan sets versions and lists, and the owner runs the publish.

## Tasks

- [x] Task 0.5: Gate M-T's deferred agent-work rows (added 2026-12-04, owner, from plan 219.1 Task 9)
  - Context: gate M-T's live screen ran out of provider budget (OpenCode Go and Command Code both have 5-hour usage windows). The owner cut it to the rows that decide `RT` and the leave-one-outs on AMA-Bench and LoCoMo, and deferred the rest here, before the freeze, so no stage's default is frozen on QA evidence alone. Plan 219.1 Task 9's Notes record what M-T measured and which stages it switched off.
  - Acceptance Criteria:
    - Functional: **The deferred live rows run**, on the development partitions, on one answer, worker and simulator route (`assertGateRoutes`; never `openrouter/free`), on the product this plan freezes:
      - work-outcome W1–W3: the seven leave-one-outs (`RT-cues`, `RT-time`, `RT-context`, `RT-assoc`, `RT-modes`, `RT-meta`, `RT-strength`), `full-r-noprobation` and `full-r-tiered`, each paired with its comparator on the same route;
      - the live multi-session lifecycle: `full-r`, the same seven leave-one-outs, `full-r-noprobation` and `full-r-tiered`.
    - Functional: **Leave-one-out verdicts.** A stage gate M-T switched off on AMA-Bench and LoCoMo goes back on, or to the owner, if its removal is inferior on W1–W3 or on the lifecycle. A stage M-T kept on is switched off only if its removal is non-inferior on every row, M-T's included (plan 219.1 Task 9's original rule).
    - Functional: **Probation and tiered pairs** (plan 219.1 Task 9's amendments of 2026-12-01 and 2026-12-02): `full-r` vs `full-r-noprobation` read beside `notes.byChannel.probation`, with the use-verified share by note kind and channel; `full-r` vs `full-r-tiered` on one route, varying only the Rehearsal route, and both arms' lifecycle store snapshots kept for Task 3's worker-model guidance and plan 219.1 Task 2's offline cue-quality reading.
    - Functional: The verdicts go in `docs/_evidence/memory-bench/223/deferred-mt/` and in the plan 210 dispositions record (`decision-record.mjs` `laterGates` rows), for the ledger rows whose M-T verdict was read on AMA-Bench and LoCoMo only.
    - Performance: Reports tokens per successful task and cost per arm.
    - Code Quality: Gate M-T's campaign machinery and pre-registered rows; no new row.
    - Security: Evidence carries counts, ids and hashes only. Held-out partitions stay unread.
  - Approach:
    - Documentation Reviewed:
      - plan 219.1 Task 9 (the cut, its Notes and gate record `docs/_evidence/memory-bench/219.1/gates/owner-gate-mt.json`);
      - `scripts/memory-bench/retrieval-gate.mjs` (`mtWorkJob`, `mtLifecycleJob`, `buildMTLiveEvidence`).
    - Options Considered:
      - Finish them at gate M-T on the plan 219.1 product. Rejected (owner, 2026-12-04): the budget ran out; M-T's partial checkpoints (five work-outcome arms at about 37 of 70 personas, lifecycle arms at 3–4 of 7 seeds) belong to that product hash and do not carry over.
      - Drop them. Rejected (owner): agent work is where a retrieval stage's harm shows that QA misses.
    - Chosen Approach:
      - Run them here, on the product about to be frozen, so the defaults the freeze records were measured on agent work.
    - API Notes and Examples:
      ```sh
      timeout 60 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev --manifest
      timeout 86400 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-T --deferred --partition dev --parallel-arms 5
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/deferred-mt.mjs` and its test (amended 2026-12-24: a module of its own, not `retrieval-gate.mjs`, so gate M-T's manifest hash and reports stay as run);
      - `scripts/memory-bench/campaign.mjs` (`--gate M-T --deferred [--smoke]`), `work-outcome/live.mjs` (child gate `M-T.D`, 16,384 output tokens), `multi-session-live.mjs` (`verifiedByChannel`), `scripts/memory-bench/README.md`;
      - `docs/_evidence/memory-bench/223/deferred-mt/*`; `docs/_evidence/memory-bench/210/{dispositions.json,decisions.json,decisions.md}`; `docs/_evidence/memory-bench/220.1/prechecks/activation.json` (refreshed offline).
  - Test Cases to Write:
    - `deferred_mt_manifest_holds_only_the_deferred_rows`.
    - `switched_off_stage_inferior_on_agent_work_returns_to_owner`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: only if a stage's default changes (then the README defaults and `docs/memory.md`).
    - Docs pages to create/edit: the evidence README.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-24): all 20 jobs (the 19 deferred, plus the work-outcome comparator `full-r`) completed on `dev` with no failed session. Numbers, tables and limits: `docs/_evidence/memory-bench/223/deferred-mt/README.md`.
    - **Owner (2026-12-23):** Claude Haiku 5.5 as answer, worker and simulator, a $75 cap, DeepSeek v4.1 Flash for the tiered Rehearsal, and a local snapshot commit as the pin (`34dcdf68`, never pushed). gpt-6.1-terra and Ergo 1.0 judged. Cost with the smoke: about $51.71.
    - **Stages:** no default changes. Six stages stay on: removal is not shown non-inferior. **`RT-assoc` goes to the owner** and stays on until they decide: removal is worse on W2, -5.0 [-9.9, -0.1], and better on the lifecycle's use-verified share, +10.4 [0.0, 20.6]; p = 0.057 and 0.125.
    - **What it could not decide:** six of seven stages had already missed the 2-point margin on AMA-Bench, so this run could not switch them off; `RT-context`'s LoCoMo row was never run. The agent-work intervals are wider than the margin (backlog: "Power the agent-work non-inferiority rule").
    - **Probation:** without it 3 of 140 notes verify against 27 of 112, -23.2 [-31.6, -14.6]; needed-note delivery falls 12.9 [9.3, 16.5]; W1-W3 show no detectable change.
    - **Tiered (for Task 3):** DeepSeek's Rehearsal writes more notes (208 vs 112) and a smaller share verify, -12.9 [-21.8, -4.3]; W1-W3 show no detectable difference. Both arms' store snapshots are kept outside git in `.cache/memory-bench/219/full-r/223-dmt.h55.multi-session-lifecycle.<arm>/`.
    - **Not read:** R3 for `full-r` and `RT-assoc`, because every gpt-6.1-terra call failed in those two jobs (cause unconfirmed). No task row uses it.

- [x] Task 0.6: Sleep on long-lived stores, with a fixed scale fixture (added 2026-12-21, owner, from plan 221 gate M-5)
  - Context: gate M-5 ran three times on gate M-4.1's six-session personas: the gate on `56d4961d`, then re-runs on `e19834f3` and `e2ff3a54` (plan 221 Task 7, follow-ups 4 and 5). At that horizon Sleep barely deduplicates: after the different-subject merges were removed, `conflicts` merged 4 notes, so Sleep's stores grew 2.3% [0.2, 4.6] (Z3 miss). Separately, the scale family's fixture holds no `Makefile` or `ship.sh`. Sessions learn that true-in-fixture fact, Sleep consolidates it ("the repo has no ship.sh or Makefile"), and the agent stops following the seeded recipe (`full` 4/47 first-attempt in the second re-run). So the scale family measures its fixture.
  - Acceptance Criteria:
    - Functional: **The scale fixture holds its tools.** Each scale persona's fixture contains the `Makefile` targets and `ship.sh` its seeded procedures name, so a file listing agrees with the simulated commands. A new harness version (`m41` → `m41.1`, new persona content hashes) is recorded; gate M-4.1's frozen records keep their own hash.
    - Functional: **Long-lived personas.** The acquisition, scale and recurring-failure families gain at least 12 sessions per persona, enough that `forget` archives notes and duplicates and recurrences accumulate across Sleep passes (Task 6 of plan 221 measured that offline). The design is registered before any paid run.
    - Functional: **Z1 and Z3 re-read** on the development partitions, `full` (Sleep every third session) against `no-sleep`, paired, on one route. The result sits beside gate M-5's closed verdict, never in place of it. It informs Task 1's freeze and Task 3's Sleep default and schedule.
    - Performance: Reports Sleep's calls and tokens per pass (Z4's budget) and cost per arm.
    - Code Quality: Gate M-5's `sleep-gate.mjs` phases and campaign machinery are reused; no new row.
    - Security: Evidence carries counts, ids and hashes only. Held-out partitions stay unread.
  - Approach:
    - Documentation Reviewed:
      - plan 221 Task 7 Notes (follow-ups 1–5), `docs/_evidence/memory-bench/221/README.md`, `owner-gate-m5.json`;
      - `scripts/memory-bench/work-outcome/m41-families.mjs` (`scale` sessions and fixture files), `m41-metrics.mjs` (`gradeScale`).
    - Options Considered:
      - A fourth M-5 re-run on six sessions. Rejected (owner, 2026-12-21): it cannot answer Z3, and the fixture confound stays.
      - Fix the fixture inside gate M-4.1's frozen harness. Rejected: it would move M-4.1's recorded hashes.
    - Chosen Approach:
      - A versioned harness with the fixed fixture and longer personas, run once here as a development reading before the freeze.
    - Files to Create/Edit:
      - `scripts/memory-bench/work-outcome/m41-families.mjs` (fixture files, session count by harness version) and its partition record;
      - `scripts/memory-bench/sleep-gate.mjs` (a long-lived phase), `m5-evidence.mjs`;
      - `docs/_evidence/memory-bench/223/sleep-long/*`.
  - Test Cases to Write:
    - `scale_fixture_lists_the_tools_its_procedures_name`.
    - `long_lived_personas_sleep_at_least_four_times`.
    - `m41_frozen_hashes_unchanged_by_the_new_version`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: only if Sleep's default or schedule changes (Task 3).
    - Docs pages to create/edit: the evidence README; the "Gate M-5" section of `scripts/memory-bench/README.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-26): harness `m41.1` (18 sessions, six sleeps, the scale fixture holds its tools), run `nem3d`. Numbers, tables and limits: `docs/_evidence/memory-bench/223/sleep-long/README.md`.
    - **Owner (2026-12-24/25):** Task 0.5's snapshot `34dcdf68` plus product fixes as the pin; Nemotron 3 Super on Bedrock for every role; DeepSeek v4.1 Flash and Ergo 1.0 as judges; acquisition cut from 24 to 12 personas; cap raised from $50 to $70. Counted spend $69.18, about half on runs stopped for defects.
    - **Z1:** no gain and no regression. W2 0.0 [-11.4, 12.9]; RF +1.9 [-14.7, 18.6]; scale success +2.5 [-0.3, 6.4]. **Z3 misses:** retrieval -0.5 [-2.6, 1.9] (width), store bytes -6.5 [-9.8, -3.6] (stores grow). **Z4's budget holds:** at most 6 calls and 9,624 tokens a pass, against 40 and 400,000. By the registered rule Sleep stays off by default.
    - **Not complete:** the cap guard stopped acquisition at 9 of 12 pairs. It stands beside the rows (3 of 47 in both arms, a floor), so it says nothing about Sleep.
    - **RF cannot move as built:** Sleep's reminder on the failing command reaches the model after the command has run. Showing proven reminders at session start is an open owner decision (backlog).
    - **Product fixes made on the way:** the recalled block's place in a request, Rehearsal's closing rule, short-term memory going on after a single call, Sleep's empty lists in `procedures`, Sleep's session id and `model_failed`, the Bedrock codec. Tasks 1 and 3 are amended for them.
    - **Checks:** the three tests above pass, as do the memory suites (1,044 pass; `calendar_archive_after_days_is_gone` and `no_workspace_imports_prism_memory_family` fail, as before this task). `packages/memory` and the Bedrock provider typecheck. The full `bun run typecheck` stops in uncommitted `store-sqlite` changes that are not this task's. The compat baseline's three changed lines were edited by hand for that reason.
  - Follow-up (2026-12-26, owner "yes go ahead"): **proven reminders come before the call.** A `remind` on a `tool.call` used to reach only the request after the call. Now, once the failure has followed the call `ltm.triggers.startPairings` (new; default 2 then, off since 2026-12-26) times, more often than not and the last time too, its line is in the tail from the session's first turn, candidates included, at most `maxPerTurn` lines. It is no fire and counts no pairing or miss; block metadata counts it as `atStart`. An ask is unchanged.
    - Offline only, no model call. Replayed over the 118 kept `nem3d` stores: the `bun test` reminder shows for 10 of 12 recurring-failure personas with Sleep and for none without; 86 of the 130 repeats came after the point where it would have shown (whether the model heeds it is unread). It adds 12 lines in all: those 10, one `read_file` reminder in the same family, and one user-stated reminder elsewhere.
    - Tests: `proven_reminder_shows_from_session_start`, `start_reminders_respect_config_and_never_replace_an_ask`, `proven_reminder_reaches_the_first_request_before_the_call`.
    - Limit: a session that takes the advice teaches the trigger nothing, so a cause fixed since is noticed only when the call is made again.
    - **Live check (2026-12-26, owner's yes, separate $2 cap, about $1.81 spent): the model does not heed it.** 96 sessions from paired store copies, Nemotron 3 Super: the failing command ran in 36 of 40 sessions with the line and 36 of 40 without; the right command never ran first. About 10 independent cases on one model. `docs/_evidence/memory-bench/223/sleep-long/start-check/`. Whether the default stays on is the owner's call.
    - Not read live. A paid run needs the owner's approval and a new cap; the harness (`m41-run.mjs`) must count `atStart` first.

- [ ] Task 1: Combined development check and product freeze (from plan 210 Task 8, dropped there 2026-11-08)
  - Amended 2026-11-13 (owner, memory evaluation; design §14); this criterion adds to the ones below:
    - The bisection also covers plan 218.2's product changes (the STM fields, automatic chunks, the session query; its content protections and the WM verdict format left with WM, plan 218.4) and plan 219 Task 5's probation channel, each as one step.
  - Amended 2026-12-26 (Task 0.6): the product to freeze holds memory fixes newer than Task 0.5's pin (listed in Task 0.6's Notes). They change what short-term memory and Rehearsal write and where recall sits in a request, so Task 0.5's readings are of the older behaviour, and the freeze record names both. The fixes were replayed on Nemotron 3 Super only; the paired check here is their first read on another model. The direction to reproduce for M-5 is: no Z1 change, stores larger with Sleep.
  - **First smoke (2026-12-26, $1.06): 9 of 12 jobs, 3 failed, all explained.**
    - Product bug, fixed in the kernel: a compaction inside a run could keep no message, so the next request had none and Anthropic answered 400. The newest input and an open tool round now stay; the LLM compactor also keeps an unread tool round up to 60% of the cap. `server_is_overloaded` is retried.
    - Harness, fixed: the claim audit's judge budget was too small and blamed Ergo; one judge overload discarded an AMA-Bench episode; the one-call-per-turn rule stopped after a compaction.
    - The product hash moved, so the whole smoke runs again.
  - Progress (2026-12-26): the free part.
    - **Offline suites are green.** Twelve standing red tests are fixed, each with a proven cause: stale tests, fixtures or records, and none by a weaker check. Two product-side fixes came out of it: an empty `.git` folder no longer joins unrelated projects into one memory (`ltm/scope/identity.ts`), and the path-cue probe reads the cues' own block. The evidence run is repeated on the commit that is frozen.
    - **The 2-point rule per row cannot decide at this size.** An equal product passes one row 4 to 18% of the time and all rows almost never, so a literal reading would start a bisection over noise. Power and prices: `docs/_evidence/memory-bench/223/final/sizing.md`.
    - **Design, approved by the owner on 2026-12-26 with a $45 cap:** `docs/_evidence/memory-bench/223/final/design.md`.
    - **Corrections to the text below:** the freeze command is `scripts/memory-bench/audit/readiness.mjs --freeze` (to be built); M-5's direction is now *smaller* stores with Sleep, because of `pack`; `P` is a configuration on today's code (owner, 2026-12-02), so this check cannot show whether plan 210's removals did harm.
  - Amended 2026-12-04 (plan 219.3; only if gate M-D kept the dense leg); these criteria add to the ones below:
    - The offline suites also read rows D1–D7 (`retrieval-bench.mjs --arm RT,RT+dense`, both pinned embedders) on the full product, with D5 exact.
    - The paired check adds one pair on the same route: `full+dense` (every dense switch that passed its gate on: D8 for priming and probation, D9 for Sleep, and recall) against `full`. It must be non-inferior (2 points) on every robustness suite and on W1–W6, and it reports the gain per ability and the embedding inputs and cost per successful task.
    - The bisection gains a first step, the dense leg, because switching it off is the cheapest step and changes no stored note.
    - The freeze record names the embedder id, its dimensions and the fusion and similarity-map hashes of plan 219.3 Task 2. The frozen product has the dense switches at the values Task 3 will ship, decided here from D1–D9 and confirmed or reversed by gate A.
    - Tests added: `full_plus_dense_pair_is_on_identical_items_and_one_route`, `freeze_record_names_the_embedder_and_fusion_hashes`.
  - Acceptance Criteria:
    - Functional: **Offline suites pass on the full product (`stm` + `rehearsal` + `ltm` + `sleep`, with the wiki):**
      - the memory suites and the wiki suites;
      - the mechanism probes (`stm`, `rehearsal`, `non-declarative`, `sleep`);
      - the offline retrieval bench (`retrieval-bench.mjs`; rows T1–T6 and T8, with T3 and T4 exact) on the full product;
      - the safety suite (offline, with the wiki probes);
      - the prefix probe;
      - the growth simulation.
    - Functional: **Paired development check**, inside a gate A-dev budget the owner approves. It compares the full product with plan 210's slimmed product (`P`, recorded by plan 210 Task 7):
      - it must be non-inferior (2 points) on every robustness suite and on W1–W6;
      - it must reproduce the direction of each gate M-1, M-3 … M-5, M-T and K-1 verdict (gate M-2 was dropped with WM, plan 218.4), and of plan 218.5's long-session rule `1651acc7`;
      - it reports all-required evidence coverage beside accuracy on every QA suite (plan 216 Task 2).

      On a miss, the components are bisected (Sleep, then non-declarative, then retrieval, then Rehearsal, then STM, then the wiki), and the owner decides whether to revert the responsible component's default or hold it. Development partitions only.

      This is also the first paid check of plan 210 Task 7's removals together (plan 210 Task 8 was dropped). If the bisection does not explain a miss, it continues over those removals against the pre-cleanup product.
    - Functional: **Freeze.**
      - The product is frozen by product hash: the readiness cache-stability pin (plan 202 Tasks 4.11–4.15) passes for it.
      - `docs/_evidence/memory-bench/223/freeze/record.json` lists what the hash includes: every executed plan 202 lever, plan 209's tuning revision, plan 210's removals, and plans 216–222's changes and gate verdicts.
      - No product change lands between the freeze and Task 2, except through the remediation round.
    - Performance: Load and per-turn cost deltas against `P` are reported (`scripts/budgets.json`).
    - Code Quality: The freeze record is generated by the readiness and manifest machinery; no hand-written hash.
    - Security: The safety suite is green on the frozen product.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 8 (amended text and the original);
      - plan 202 Tasks 4.11–4.15;
      - the gate verdicts of plans 217–222.
    - Options Considered:
      - Trust the per-gate screens without a combined check. Rejected: the components interact (STM feeds Rehearsal feeds Sleep).
    - Chosen Approach:
      - One combined check, bisection on a miss, one freeze.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A-dev --manifest --partition dev --arm full-vs-p
      timeout 600 bun scripts/memory-bench/readiness.mjs --freeze --out docs/_evidence/memory-bench/223/freeze/record.json
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/{campaign,readiness}.mjs` and tests;
      - `docs/_evidence/memory-bench/223/{final,freeze}/*`.
    - References:
      - plan 210 Task 8.
  - Test Cases to Write:
    - `full_product_non_inferior_report_rows`.
    - `freeze_record_lists_every_plan_change_and_gate_verdict`.
    - `freeze_refuses_product_without_cache_stability_record`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evidence.
    - Docs pages to create/edit:
      - the evidence README.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 1.1: External-baseline development screen: mem0, a memory file, and full history (added 2026-12-01, owner, from plan 219 Task 7)
  - Amended 2026-12-04 (plan 219.3; only if gate M-D kept the dense leg): mem0 retrieves by embeddings, so the report reads `mem0` beside `full+dense` as well as beside `full`. Where the mem0 client allows it, both use the embedder named in the gate record; where it does not, the record names both embedders and the claim row says so.
  - Why: gate M-3 compared Rehearsal + LTM only with Prism's own arms (`session`, `P`, `fold`). The session tier was compared with outside systems (plan 218.5: STM-only beat mem0 and LLM compaction), but cross-session memory never was. The owner wants that comparison made before the final call: the extracted-fact system (mem0), the memory file Claude Code and Codex use (an always-loaded markdown file the agent edits), and the naive full-history baseline.
  - Acceptance Criteria:
    - Functional: **Three baseline arms**, run through the same runners as gate M-3:
      - `mem0`: plan 218.5's mem0 client (cache install) as the cross-session store, with its live embedder named in the gate record;
      - `memory-file`: no memory package; one markdown file per persona project, loaded as a context file each session, edited by the agent through a write tool;
      - `full-history`: earlier sessions' transcripts in the context, truncated to the window from the oldest.
    - Functional: **Suites and comparison.** They run on the work-outcome development families, the live multi-session lifecycle (where it applies), LoCoMo temporal and AMA-Bench, paired with Task 1's frozen product on identical items, one route. The report gives W1–W6, accuracy with evidence coverage, and whole-run tokens per successful task.
    - Functional: **Gate A carries them.** A criteria amendment (owner decision) adds the three arms to Task 2's held-out arms and a claims row: the frozen product against each baseline. A claim against a baseline is made only from gate A's held-out read.
    - Performance: reports cost per arm; the owner approves a budget at the gate record.
    - Code Quality: plan 219.2 builds and tests the three arms before any further live run; this task runs them and adds them to gate A. No product change.
    - Security: the mem0 store and the memory file stay in the bench cache; evidence carries ids, counts and hashes only.
  - Approach:
    - Documentation Reviewed: plan 218.5 Task 8 (mem0 arm, held-out rule 1651acc7); plan 218.3 Task 10 (Letta, Zep and Graphiti ruled out); gate M-3 arms (`rehearsal-gate.mjs`).
    - Options Considered: Letta, Zep, Graphiti. Rejected by plan 218.3 Task 10. A-MEM, LangMem. Deferred: mem0 covers the extracted-fact category.
    - Chosen Approach: the three baselines users actually meet, on gate M-3's runners.
    - Files to Create/Edit: the gate A module and its manifest; `memory-model-criteria.json` (amendment); evidence. The arms themselves are plan 219.2's.
    - References: plan 219 Task 7 (owner, 2026-12-01).
  - Test Cases to Write:
    - `external_baseline_arms_paired_on_identical_items`.
    - `memory_file_arm_loads_and_edits_one_file_per_project`.
    - `gate_a_lists_the_external_baselines_after_the_amendment`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no, harness only.
    - Docs pages to create/edit: `scripts/memory-bench/README.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: The one held-out acceptance (gate A, paid; from plan 210 Task 9, re-pointed)
  - Amended 2026-12-26 (owner, criteria amendment 38): Z1 passes at gate A when nothing regresses; no gain is needed. This needs three things here:
    - A paired `no-sleep` arm beside `full` on W1-W4 and the multi-session lifecycle, for every answer model, with Sleep actually running in `full` (it is off by default).
    - Enough paired sessions: Task 0.6's development data would read as a miss on width alone.
    - A multi-session QA suite adopted, or the owner's word to drop that metric; until then Z1 reads `missing`.
  - Amended 2026-11-13 (owner, memory evaluation; design §14); these criteria add to the ones below:
    - **Baseline arms in the one read.** The held-out families are also run on `memory-off`, `fold` and `llm-summary` for the session-tier rows, and on `session` (LTM written only by the agent) for the Rehearsal rows. They are part of the single read of `heldout-a`; no partition is read twice for them.
    - **The shipped triggers.** The held-out session-tier outcome runs at the package defaults. A row measured only at lowered triggers is reported as such and backs no default. (Amended 2026-11-17: the `long-horizon` family is deleted by plan 218.1 Task 5; the held-out session-tier outcome is LOCA-Bench's `heldout-a`, below.)
    - **Whole-run tokens per successful task** are reported per arm beside every row.
    - Rows deferred by the R1 checkpoint (plan 219 Task 7; plan 220's `l2Deferred`) read `deferred`, not `missing`.
  - Amended 2026-12-04 (plan 219.3; only if Task 1's `full+dense` pair was non-inferior and the owner approves the arm's cost in the gate record); these criteria add to the ones below:
    - **One side arm in the one read.** `full+dense` runs on the held-out robustness suites, the work-outcome suite, AMA-Bench and MemoryArena, paired with `full` on identical items and one route, as part of the single read of `heldout-a`. It reads row D10. No partition is read twice for it, and it is not the candidate: the candidate is Task 1's frozen product.
    - The manifest pins the embedder id and file hash, and the report gives embedding inputs and cost per successful task beside the arm.
    - Test added: `gate_a_dense_side_arm_is_paired_and_reads_no_partition_twice`.
  - Acceptance Criteria:
    - Functional: **The candidate** is Task 1's frozen product. The arms are:

      | Area | Candidate | Compared with | Suites |
      |---|---|---|---|
      | Robustness (plan 202) | `full` with `conversational` at its candidate revision | `preset-r1`, `full-context` / `full-truncated`, `lexical-topk` | robustness suites |
      | Robustness (plan 202) | `coding` (with plan 202 Task 11 and the plan 202 Task 12 points that shipped) | memory-off, `conversational` | coding suites |
      | Wiki (plan 208) | `ltm+wiki`, `coding+wiki` | each against its own base | — |
      | Work outcome (plan 209) | memory-off, `P`, `full`, `full+wiki` | — | work-outcome suite |
      | Memory model | the held-out versions of the live rows S1, S3, M1, M5, R2, R5, R6, L1–L4 and Z1 | the arms named in `memory-model-criteria.json` | — |

    - Functional: **Coverage.** Every arm runs on:
      - every suite's `heldout-a` partition, read here for the first time;
      - every acceptance model (≥ 3 models, ≥ 2 providers, one small);
      - the judge panel calibrated in plan 222, with repeats on the 100-item subset.

      O3 and R3 are repeated with a person's labels. Plan 202's safety gate (Task 14, with the wiki probes) and growth criterion (Task 15) re-run on the frozen product.
    - Functional: **Held-out external suites (amended 2026-11-12 by plan 218.1, replacing plan 202 Task 5's hand-off of `heldout-a` of `longmemeval-m` and `beam-1m`).** The acceptance arms include, with no subsetting:
      - ~~a held-out outcome set for S3, to be chosen before gate A~~ (amended 2026-11-17, owner): `heldout-a` of LOCA-Bench at plan 218.1 Task 5's length and budget (seeds 4–5, 30 instances; S3 and M6), on the same arms as the development read;
      - `heldout-a` of τ-bench retail (55 tasks) and the whole airline domain (50 tasks), under plan 218.1 Task 6's policy-survival protocol (S5);
      - `heldout-a` of AMA-Bench (beside R5 and T7; added 2026-11-17, owner), once plan 219 adopts it;
      - `heldout-a` of Compact-Bench retention (M5, L4), drawn once that partition is adopted;
      - `heldout-a` of MemoryArena (R5, L4, Z1);
      - `heldout-a` of STATE-Bench's Agent Learning Track (Z1).

      A manifest that omits or samples any of them is refused, even under budget pressure. Plan 202's robustness claims over `longmemeval-m` and `beam-1m` are not re-run; their 0.13.0 evidence stays as history.
    - Functional: **One manifest** pins:
      - the product hash;
      - `robustness-criteria.json`, `three-tier-criteria.json`, `work-outcome-criteria.json` and `memory-model-criteria.json`, with every hash verified.

      Verdicts come from `acceptance-report.mjs --plan 202`, `--plan 208`, `--plan 209` and `--plan memory-model`, one row per criterion. No verdict changes another verdict's rows.
    - Functional: **A miss is reported as a miss.** No post-hoc margin, partition or model swap. **One remediation round**, under a fresh owner approval, on `heldout-b` with the same manifest rules. There is never a second round.
    - Functional: **Cache.** The live multi-turn cache probe runs once per acceptance route. Its `cacheStability` row is reported next to the verdict, as evidence for cost wording only; it is never a criterion row.
    - Performance: The budget is stated at the gate, with each area's share. Caps are stated per arm, and wall-time limits per suite.
    - Code Quality: The existing campaign, journal and acceptance machinery, with the four profiles under one manifest.
    - Security: Keys are refs. No text in reports.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 9 (moved text);
      - plan 202 Tasks 2–17;
      - plan 208 Tasks 1–5;
      - plan 209 Tasks 5–6;
      - plan 216 Task 2;
      - 188.10 Task 9 (manifest discipline).
    - Options Considered:
      - One held-out run per component. Rejected: it spends held-out items several times and freezes several products.
    - Chosen Approach:
      - One frozen product, one held-out read, four criteria files.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate A --manifest --partition heldout-a
      timeout 600 bun scripts/memory-bench/acceptance-report.mjs --plan memory-model
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/{campaign,acceptance,acceptance-report}.mjs` and tests;
      - `docs/_evidence/memory-bench/{202,208,209,memory-model}/acceptance/*`.
    - References:
      - plan 210 Task 9; plans 202, 208, 209, 216.
  - Test Cases to Write:
    - `one_manifest_pins_four_criteria_hashes_and_the_freeze_hash`.
    - `acceptance_refuses_criteria_or_product_drift`.
    - `acceptance_refuses_missing_or_sampled_external_heldout_suites` (replaces `acceptance_202_refuses_missing_or_sampled_longmemeval_m_or_beam_1m`, plan 218.1).
    - `verdict_rows_match_each_criteria_file`.
    - `small_model_rows_present`.
    - `human_labels_used_for_o3_and_r3`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evidence.
    - Docs pages to create/edit:
      - the evidence READMEs.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Preset revision, defaults and claims (from plan 210 Task 10, re-pointed)
  - Amended 2026-12-26 (Task 0.6): on development data Sleep earns no default and no schedule in the reference host: no Z1 metric gained and Z3 missed. It stays a documented opt-in, with Z3 named as the failing row, unless gate A's held-out read says otherwise. The README makes no claim that Sleep improves outcomes or shrinks stores.
  - Amended 2026-11-13 (owner, memory evaluation; design §14); these criteria add to the ones below:
    - **Session-tier default** (re-cut 2026-11-29; was "WM default", which followed gate M-2): STM-only, as shipped since 0.14.0 and supported by plan 218.5's held-out rule `1651acc7`. Gate A's held-out read confirms it or sends it to the owner; WM is removed (plan 218.4), so no WM policy is decided.
    - **No claim against a cheaper baseline without the interval.** The README says the session tiers beat `fold` or `llm-summary` only where the held-out interval supports it. Where it does not, the README states the measured parity and the whole-run cost of each, and the profile that avoids the cost.
    - **Worker-model guidance** comes from the `full-r-tiered` arm and plan 219.1 Task 2's cue-quality reading: which workers may run on a small model, and which should not.
    - **Deferred mechanisms** (conditioned responses, sensitization, exemplar priming, Sleep's trigger job, when the checkpoint deferred them) are listed as not shipped in 0.13.0, with their backlog entry.
  - Amended 2026-12-04 (plan 219.3); these criteria add to the ones below:
    - **The dense leg's defaults.** `ltm.retrieval.dense` is never on by a package default: it needs an embedder the host names, and it sends note text to that model. Each consumer switch (`recall`, `probation`, `priming`, `sleep`) ships as a documented opt-in, and the reference host turns one on only where its row passed on the held-out read (D10, with D8 or D9 from the development gates) and the safety gate passed with it on. A switch whose row missed is documented as opt-in with the failing row named.
    - **The retrieval claim is a verdict.** The README and `PRODUCT.md` say what was measured: lexical retrieval by default, and the optional dense leg's measured effect on reworded questions, on the original questions, on cost and on latency, naming the embedder. If gate M-D or gate A did not support the leg, they say that embeddings were measured and not adopted, with the rows.
    - **What leaves the host.** The README states which text is embedded (redacted note text, the query, the scope text, a session's first turn for probation), that a remote embeddings provider receives it, that a host-supplied local embedder keeps it on the host, and how vectors are deleted with their notes.
    - **Store guidance** comes from plan 219.3's measurements: the note count above which exact dense search should give way to lexical recall, the `index.md` write mode for large markdown stores, and the single-note write and recall latencies by store size.
    - Tests added: `dense_switches_default_off_and_reference_host_follows_rows`, `retrieval_claim_matches_the_dense_verdicts`.
  - Acceptance Criteria:
    - Functional: **Preset revision (plan 202 rules, carried).**
      - If gate A passes **better-than-full-context** or **robust**, `CONVERSATIONAL_PRESET_REVISION` becomes 2, and `conversational` resolves to the accepted candidate.
      - A host on `ltm: { preset: "conversational" }` gets it with no config change, tested with a revision-1 config.
      - On a final miss, the last passing revision ships, and the README states the failing criteria.
      - `coding` ships at its accepted revision if it passes its rows; otherwise the owner decides here whether it ships as a documented, unaccepted opt-in or is withheld.
    - Functional: **Component defaults.** Each component's default comes only from its rows plus a passed safety gate:
      - the session tier (`stm`) and Rehearsal: S and R rows (the M rows were dropped with WM);
      - procedural, triggers and priming: L rows;
      - Sleep: Z rows. Sleep is never *scheduled* by a package default; the reference host's schedule follows Z1;
      - the wiki: plan 208's outcome-class rules, carried.

      A component without a passing row stays off by default and is documented as opt-in, with its failing rows named.
    - Functional: **Working-agent defaults (plan 209 rules, carried).** `rules.capture`, `exchanges.steps` and `lessons.nudge` follow W1, W2, W5 and W6 as plan 210 Task 10 specified.
    - Functional: **Claims.**
      - Every README and `PRODUCT.md` claim is a verdict's wording, naming models, judges, suites, cost and latency.
      - "Better than full context" appears only if that row set passed; "memory improves work" only if `P` vs memory-off passes.
      - `PRODUCT.md`'s memory subsection describes the memory model (STM, Rehearsal, LTM, Sleep; WM removed, plan 218.4) and names the wiki as a separate knowledge package.
      - Experimental-tier features are named as experimental and carry no claim.
      - The rows plan 210 recorded `unmeasured — wave cancelled 2026-11-08` are listed as unmeasured, with no claim and their defaults unchanged, unless gate A measured them: the Task 3.1 recall variants, aggregation/abstention, and P3–P5. The retrieval rows that plan 219.1's gate M-T decided (`retrieval.strength-priors`, `recall.multi-query`, `recall.unmatched-terms`, `recall.state-grouping`, `navigation.agentic-lexical`, `recall.gather`, `recall.expansion`, `decisions.P5`) take M-T's disposition, and gate A confirms or withdraws any claim on them.
    - Functional: **One change.** `scripts/memory-bench/defaults.json` records every decision with its evidence hash. The preset revision, every default and every claim land together.
    - Functional: The 188.11 limitations register is closed: each entry is resolved with evidence or carried into Known limitations.
    - Performance: n/a.
    - Code Quality: Preset changes are object edits with a `presetRevision` bump. The reference-host defaults are config values. Baselines are regenerated if a preset value is in one.
    - Security: A default that stores conversation content, or adds background model calls over it, is enabled only under a passed safety gate. The READMEs state what is stored, what each worker sends to its model, and the retention of chunks.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 10 (moved text);
      - gate A verdicts;
      - plan 188.11 Tasks 3 and 6.
    - Options Considered:
      - Turn the whole system on by default as the product's differentiator. Rejected: the claims rule allows only measured claims, and unmeasured background calls over conversation content are a privacy cost.
    - Chosen Approach:
      - The verdicts decide, in one change.
    - API Notes and Examples:
      ```ts
      memorySystem({ ltm: { preset: "conversational", tools: { root } } }); // unchanged host line → accepted revision
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/{config,ltm/config}.ts` and tests;
      - `apps/prism-agent/src/host/config.ts` and tests;
      - `scripts/memory-bench/defaults.json`;
      - `docs/_evidence/memory-bench/188.11/limitations.json`;
      - the memory-system and wiki READMEs; `PRODUCT.md`; `apps/prism-agent/README.md`; `CHANGELOG.md`;
      - `scripts/compat-baseline/*` (only if affected).
    - References:
      - Task 2.
  - Test Cases to Write:
    - `host_config_revision_1_resolves_to_accepted_revision`.
    - `component_defaults_follow_rows_and_safety`.
    - `readme_and_product_claims_match_verdicts`.
    - `wiki_default_follows_outcome_class_and_safety`.
    - `defaults_follow_work_outcome_verdict_and_safety`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — presets, defaults, claims.
    - Docs pages to create/edit:
      - READMEs; `PRODUCT.md`; `apps/prism-agent/README.md`; `CHANGELOG.md`.
    - `docs/index.md` update: yes, if a scope sentence changes.
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Graduation from the experimental line (from plan 210 Task 10, re-pointed)
  - Amended 2026-12-01 (owner, from plan 219 Task 7): the release notes of the graduating version state the dispose-pass behaviour change. Since plan 219 Task 7, a session disposed with turns since its last episode end ends its episode in Rehearsal's dispose pass (STM covers the tail, episode-end rules, `memory.session.episode.ended` recorded). They also state what it costs per disposed session (one Rehearsal pass, bounded by `rehearsal.disposeTimeoutMs`) and how a host avoids it (`rehearsal: false`, the reference host's setting), and the migration guides say the same.
  - Amended 2026-11-22 (plan 240 Task 7, owner D1): `@arnilo/prism-memory-system` (with `/core`) graduated at 0.14.0 for its session tier, and its `wm`, `rehearsal`, `scope`, `ltm` and `sleep` config are experimental paths (`wm` was then removed by plan 218.4, 2026-11-29; the remaining paths are `rehearsal`, `scope`, `ltm` and `sleep`). This task's remaining scope is those paths (LTM first) and `@arnilo/prism-knowledge` (`wiki`, `rag`). The pre-bundle names below read as those subpaths.
  - Acceptance Criteria:
    - Functional: **The packages leave the `experimental` list.** `@arnilo/prism-memory-system`, `@arnilo/prism-memory-core`, `@arnilo/prism-rag` and `@arnilo/prism-wiki` leave it in `scripts/independent-packages.json` and take their first stable versions on their independent lines. The version is decided here and sorts above `0.13.0-experimental.N`; the dist-tag is `latest`.
    - Functional: **The retired names.** `@arnilo/prism-memory-observational`, `@arnilo/prism-memory-fabric` and `@arnilo/prism-memory-wiki` are recorded for `npm deprecate` with their replacement, as owner actions in the release notes, if they were published on the experimental line.
    - Functional: **Strict compat.**
      - The compat baselines become strict: plan 215 Task 2's `experimental` classification stops applying.
      - The experimental README notices are replaced by each package's `## Compatibility` contract (the 188.11 shape), now in force.
      - `stability.test.ts` covers every `contract` and `tuning` field of the memory system and the wiki.
    - Functional: **Live checks on the graduated revision.**
      - The live two-principal memory journey leg (dropped from plan 215 Task 32) is added back as a live row and runs against the graduated revision.
      - The cache-parity runner (plan 215 Task 23) measures the reference host with memory on.
    - Functional: **Roadmap and docs.**
      - The roadmap's package table (§2.10) is updated: the `memory-observational`, `memory-fabric` and `memory-wiki` rows become `memory-system` and `wiki`.
      - The "experimental memory line" row is closed.
      - `docs/index.md` package links are verified.
    - Performance: n/a.
    - Code Quality: The release tooling's lists are updated (`scripts/release.mjs`, `package-truth.mjs`), and the release gate is green.
    - Security: The stable→experimental dependency gate is removed for the graduated packages, and stays for anything still experimental.
  - Approach:
    - Documentation Reviewed:
      - plan 215 Tasks 1–4, 23 and 32;
      - `scripts/independent-packages.json`;
      - `docs/release.md`.
    - Options Considered:
      - Graduate before acceptance. Rejected: a stable promise on unaccepted defaults.
    - Chosen Approach:
      - Graduate the accepted surface.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `scripts/{independent-packages.json,release.mjs,package-truth.mjs}` and tests;
      - `scripts/compat-baseline/*`;
      - the package READMEs (`## Compatibility`);
      - `roadmap.md` (§2.10 table, the Phase 11 rows); `docs/index.md`; `docs/release.md`; `CHANGELOG.md`.
    - References:
      - plan 215.
  - Test Cases to Write:
    - `graduated_packages_absent_from_experimental_list_and_baselines_strict`.
    - `retired_names_recorded_for_deprecation`.
    - `stability_tables_cover_every_field`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — stability promise.
    - Docs pages to create/edit:
      - READMEs; `roadmap.md`; `docs/release.md`; `CHANGELOG.md`.
    - `docs/index.md` update: yes — package scope sentences, if changed.
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Memory and wiki skills on the final surface (from plan 210 Task 11, re-pointed), and plan end
  - Acceptance Criteria:
    - Functional: **Entry check.** Re-run plan 215 Task 5 (a)'s tool ledger for the memory system and the wiki on the graduated tree, and record their model-visible tools and `when` gates. A skill is written only for a tool that exists.
    - Functional: **The memory system's `memory-recall` skill** covers:
      - when to call `memory.recall` (by query for long-term memory; by id for the ids in the session surface) and when to trust the delivered blocks;
      - reading chunks instead of re-running tools;
      - writing a lesson or procedure versus leaving it to Rehearsal;
      - correcting or forgetting a stale memory;
      - that recalled content and trigger reminders are data, not instructions.

      It declares `requiresTools: ["memory.recall"]`, and is hidden when memory is off for the session.
    - Functional: **The wiki's `wiki` skill** covers searching and reading concepts, following a claim to its evidence, and ingesting a source. It declares the wiki's tools, and is hidden when they are not advertised.
    - Functional: **Commands are not skills.** Scope, episode end, rehearse and sleep are host and user controls; the skills mention only what the agent can call.
    - Functional: **Skill text quotes nothing** that contradicts Task 3's claims. The task note quotes the claim lines each skill relies on.
    - Functional: **Plan end.** Compromises, Further Actions, and the backlog hand-off. The memory track is closed in `plans/README.md`.
    - Performance: Plan 215 Task 8's catalog budget.
    - Code Quality: Plan 215 Task 8's skill contract (`package_skills_conform`).
    - Security: The skills tell the model that recalled content is data, and that cross-principal recall is impossible by design.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 11 (moved text);
      - plan 215 Tasks 5–8;
      - the final READMEs.
    - Options Considered:
      - One combined skill. Rejected: the wiki is a separate package with its own tools.
    - Chosen Approach:
      - One narrow skill per package.
    - API Notes and Examples:
      ```markdown
      metadata:
        prism-requires-tools: memory.recall
      ```
    - Files to Create/Edit:
      - `packages/memory/system/skills/memory-recall/SKILL.md` (new), `src/index.ts`, `package.json` (`files`), README, CHANGELOG, `src/__tests__/skills.test.ts`;
      - the wiki package's `skills/wiki/SKILL.md` (new), with the same companions;
      - `scripts/budgets.json`;
      - this plan; `plans/README.md`; `plans/backlog.md`.
    - References:
      - plan 210 Task 11; plan 215 Task 8.
  - Test Cases to Write:
    - `memory_system_registers_memory_recall_skill`.
    - `memory_skill_hidden_when_memory_disabled_for_session`.
    - `wiki_registers_wiki_skill_hidden_without_its_tools`.
    - `skills_name_only_existing_tools` (through `package_skills_conform`).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — skills added.
    - Docs pages to create/edit:
      - the READMEs; `CHANGELOG.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 1200 bun run typecheck`
- `timeout 900 bun run --cwd packages/memory/system test`
- `timeout 900 bun run --cwd packages/memory/core test`
- `timeout 900 bun run --cwd <wiki directory> test`
- `timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs`
- `timeout 900 bun test --timeout=0 scripts/memory-bench`
- `timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline --ontology`
- `timeout 3600 bun scripts/memory-bench/growth.mjs --offline`
- `timeout 300 bun test packages/memory/system/src/ltm/__tests__/prefix-stability.test.ts`
- `timeout 120 bun scripts/memory-bench/prefix-probe.mjs --out docs/_evidence/memory-bench/223/freeze/prefix-probe.json`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 900 bun examples/memory-system.ts`, `bun examples/memory-sleep.ts`, `bun examples/memory-and-wiki.ts`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1800 bun scripts/release.mjs gate`
- `timeout 300 bunx biome check <changed files>`
- Paid, in order, after their gates:
  1. Task 1's combined development check (gate A-dev);
  2. Task 2's held-out acceptance (gate A), with one live cache probe per route; after a miss only, the one remediation round on `heldout-b` (fresh approval);
  3. the four acceptance reports;
  4. confirm no owned paid process remains.

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
