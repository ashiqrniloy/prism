# Phase 11 Part O23 — The wiki outside memory: the ontology over long-term memory, panel calibration, development screen

> **Amended 2026-11-10 (plan 224 Task 2):** package names follow the seven-bundle map of roadmap Part 3 — `@arnilo/prism-memory-system` (the bundle root `.` and its `/core` subpath) and `@arnilo/prism-knowledge/{wiki, rag}`. Directories do not change, so read every name below as that specifier once plan 224 Task 8 lands.

> **Amended 2026-11-12 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md)):** `beam-1m` and `longmemeval-m` leave every memory-model gate. They are QA over imported chat logs, not this product's work, and at about 1M tokens a question they cannot reach a deciding sample. Plan 218.1 runs a lean external screen on Compact-Bench for the session tiers. MemoryArena (declarative LTM across sessions) and STATE-Bench's Agent Learning Track (procedural learning and Sleep) are the chosen replacements below, but their adoption is **deferred** (owner, 2026-11-12: cost and time); their rows read `missing` until an adoption task runs before this plan's gate. Plan 218.1 Task 1 re-scopes the criteria rows to match. `locomo` and `memoryagentbench-cr` stay until the owner decides on them.

> **Amended 2026-12-04 (owner request, storage and retrieval evaluation; [plan 219.3](219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md)):** reviewed against plan 219.3's optional dense leg. The wiki needs no dense work of its own: it reads long-term memory through the read-only port, so it sees whatever `memory.recall` returns, and its own subject binding and claim lint stay lexical and deterministic. Two checks are added: Task 1 proves a merge that Sleep proposed by meaning reaches claims like any other merge, and Task 3 states which dense setting gate K-1's arms run with.

> **Dropped 2026-12-05 (owner; plan 219.3 Task 2):** the dense leg's offline screen failed its registered rule and the owner closed the leg, so gate M-D never runs. Every item below marked as from plan 219.3 or conditional on gate M-D is dropped. Retrieval stays lexical (`docs/_evidence/memory-bench/219.3/`).

> **Review input 2026-12-10 ([plan 253](253-Phase-21-Part-A-Phase-Review-Roadmap-Entry-One-Contained-Path-Resolver-And-Authority-Only-From-Host-Or-User-Scope.md) Task 8):** the markdown wiki store accepts a `source.json` only when its `path` is `sources/<dir>/extract.md` for its own directory (`sourceDirOf`, used by load and `putSource`), and `sourceText` reads the extract through the kernel's `resolveContainedPath` with the store root as the only root. Any rework of the wiki's source storage keeps this rule and the tests in `packages/knowledge/wiki/src/__tests__/store-sources.test.ts`.

> **Amended 2026-12-22 (owner, Gate K-1 defect remediation and rerun):** forensic investigation of Task 3's `harmful` reading identified both harness defects (H1–H5: `wiki.root` placed inside `ltm.tools.root` causing cross-project mirroring in O8 and LTM directory drift in QA; throwaway-session settle stalls and answer-phase curator leaks blocking solver latency via `proxy.drain()` and counting curator calls as answer turns; `wiki.read`/`wiki.search` excluded from `recalledIds` hardcoding `conceptStage.concept` and `evidenceReach` to `0`; trigger LOOs run without `--series` warm-up; inverted `gain` sign/threshold in `k1-report.mjs`, mixed `partial` status misreported as `completed`, stale aborted LoCoMo bundles in O3's pool, and W5 `429` judge failures counted as `unsupported`) and product defects (P1–P6: 192-note oldest-only scan and raw-frequency generic clustering yielding 2.5% MAB coverage and `0/20` answer-bearing overlap; in-memory-only `declined` re-curating rejected clusters on every restart; over-broad 1-token `wiki:pointer` matching causing distraction on `conv-48:81`; hardcoded `FILE_TOOLS` missing `read_file`/`write_file`; sequential 8-subject passes exceeding 120 s on reasoning models; and `reconcileFabricFiles` indexing dotfiles and unguarded wiki trees). Tasks 4–7 are added to fix every identified product and harness defect offline (tests first) and then rerun Gate K-1 (paid, on fresh owner approval) before closing the plan.

## Objectives

- Finish the wiki as a knowledge package outside memory (owner, 2026-11-08: "It should be part of the wiki and not memory"). Plan 216 Task 3 moved the ontology out of the fabric. This plan settles the wiki on the *final* long-term memory:
  - which LTM signals it reads (use and co-read events, Rehearsal and Sleep writes);
  - how it schedules its curator pass beside Sleep;
  - that LTM deletions, including Sleep's supersessions and archives, reach its claims deterministically.
- Run the measurement moved out of plan 210 Task 5 (2026-11-08):
  - the claim-support panel calibration and the evasive-lure residual;
  - the ontology arms, re-expressed for the wiki outside memory, on plan 208's `three-tier-criteria.json` rows O1–O8 (gate K-1).
- Record the final disposition of plan 210's transferred `ontology.*` and `kind.concept` rows.

## Expected Outcome

- The wiki's reaction to each LTM change is defined and tested: use and co-read events, a Rehearsal write, a Sleep supersession, a merge or archive, and a forget.
- A documented scheduling recipe, `memory:sleep` then `wiki:consolidate`.
- `docs/_evidence/memory-bench/222/audit/claim-calibration.json`: the panel's kappa against blind labels, the confusion table, and the evasive-lure residual.
- Gate K-1's verdicts on O1–O8 for `ltm+wiki` against `ltm`, and the ontology rows' dispositions in `docs/_evidence/memory-bench/210/decisions.md`.

This implements the wiki half of roadmap Phase 11 "Memory model" ("the ontology is not memory"), after plan 221 and before plan 223. Plan 223's single held-out read includes the wiki's rows.

**No review task:** plan 216 Task 1 reviewed the port and the package move, and this plan changes no kernel contract. It changes `@arnilo/prism-knowledge/wiki`, `@arnilo/prism-memory-system` (reconciler hygiene only, Task 4), and the memory-bench harness only. No version bump and no publish.

## Tasks

- [x] Task 1: The wiki on the final long-term memory
  - Amended 2026-12-04 (plan 219.3); these criteria add to the ones below (both **dropped 2026-12-05** with the dense leg; not built, see the note):
    - A merge that plan 221 Task 4.1 proposed by meaning and the judge accepted (`same-claim`) carries the same `mergedFrom` lineage as a lexical merge, so the citation is repointed by the same deterministic action. Test added: `meaning_proposed_merge_repoints_citation_like_any_merge` (skipped with a named reason if gate M-D dropped the dense leg).
    - The port gains no member for the dense index, and the wiki package never resolves an embedder. Test added: `wiki_loads_no_embedder_with_dense_configured_in_memory`.
  - Acceptance Criteria:
    - Functional: **Signals the wiki reads through `memory.ltm`:**
      - use events and co-read events (the co-read trigger);
      - newly verified notes (the accumulation trigger counts *verified* notes only, so Rehearsal and Sleep candidates do not drive concept edits until used);
      - deletions.

      A test drives each trigger from a Rehearsal-written note that is then verified by use.
    - Functional: **LTM changes reach claims.** Each change maps to a deterministic wiki action, with no model call:

      | LTM change | Wiki action |
      |---|---|
      | Sleep conflict supersession | a claim citing the superseded note is marked for repair and is not rendered until repaired |
      | Duplicate merge | a citation to the merged-away note is repointed to the survivor (lineage `mergedFrom`) |
      | Archive | the claim stays, marked `[archived evidence]` in reads |
      | Forget, revoke | the claim is retracted (plan 216 Task 3) |

      A test covers each.
    - Functional: **Scheduling.**
      - `wiki:consolidate` accepts `{ scopes?, maxSubjects? }` for host scheduling.
      - The in-session check (`consolidate.minIntervalTurns`) stays as an option. The README recommends scheduling the pass after `memory:sleep` for hosts that run Sleep.
      - `examples/memory-and-wiki.ts` shows the schedule.
    - Functional: **Plan 208 backlog inputs**, each with a decision recorded in this task's note (fixed here as a tuning change with a test, or carried to Further Actions):
      - "Make concepts reach the answer-bearing note";
      - "Revisit the read-time minCoReads threshold";
      - "Decide whether an added date or inference counts as unsupported" (a rubric question for Task 2).
    - Performance: Feed reads stay one page per retraction epoch, plus a lineage reconcile on open and at the start of every `wiki:consolidate` (amended in execution, 2026-12-21: Sleep's supersessions, merges and archives bump no retraction epoch, so the scheduled pass is where they are read). The README's cost section is updated for scheduled runs.
    - Code Quality: All LTM interaction goes through the read-only port. No new port member unless it is read-only.
    - Security: The port stays read-only. Candidate (unverified) notes never seed concepts. The trust scan and claim lint are unchanged.
  - Approach:
    - Documentation Reviewed:
      - the wiki package (after plan 216 Task 3);
      - `src/ltm/lifecycle/{events,merge,archive}.ts`;
      - plan 221 Tasks 2–3;
      - plan 208's backlog entries (`plans/backlog.md:1288-1356`).
    - Options Considered:
      - Let candidates seed concepts. Rejected: concepts would generalise from unverified evidence. That is exactly plan 208's false-generalisation risk (O3).
    - Chosen Approach:
      - Verified-only inputs, and deterministic reactions to every LTM change.
    - API Notes and Examples:
      ```ts
      scheduler.schedule({ id: "wiki", target: "wiki:consolidate", cron: "30 3 * * *", tz: "UTC" });
      ```
    - Files to Create/Edit (as executed):
      - the wiki package: `src/ontology/{port,ltm,render,codec}.ts`, `src/consolidate/{pass,curator}.ts`, `src/commands/consolidate.ts`, `src/tools/knowledge.ts`, `src/exports.ts`; tests `src/__tests__/ltm-changes.test.ts` (new) and `lint.test.ts`;
      - `packages/memory/system/src/ltm/ltm.ts`: the port's note view carries `mergedInto` (a field, not a member);
      - `examples/memory-and-wiki.ts`, `examples/README.md`;
      - the wiki README (`## Reading memory`, `## Scheduling`, cost); the wiki and memory CHANGELOGs;
      - `scripts/compat-baseline/arnilo__prism-{knowledge,memory-system}.txt`, `packages/hosts/host-builder/data/{api,examples}.json` (regenerated).
    - References:
      - design §5.10.
  - Test Cases to Write:
    - `rehearsal_note_drives_triggers_only_after_verification`.
    - `sleep_supersession_marks_citing_claim_for_repair`.
    - `merge_repoints_citation_to_survivor`.
    - `archived_evidence_marked_in_reads`.
    - `forget_retracts_claim_without_model_call`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — wiki behaviour and command options.
    - Docs pages to create/edit:
      - the wiki README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21):
    - **Signals.** The wiki reads verified, unflagged notes only: `pending`, `bindPending` and new citations (`applyConceptEdits`, `bind`) refuse candidates, so Rehearsal's and Sleep's writes drive no trigger and seed no concept until use verifies them (`fabric.recordUses` across `verifyAfterSessions` sessions). Use events reach the wiki as that verification; co-read events are the co-read trigger; deletions arrive by the feed and the lineage reconcile. A note memory later demotes to candidate keeps the claims already citing it. `memory.ltm.activity` stays unused: the note view's `coRead` and `uses` already carry the events.
    - **LTM changes → claims** (`ontology/port.ts` `reconcile`, no model call). Read-back classifies each cited note: missing → retract; flagged, `retired` (Sleep's supersession) or another inactive status → stale (repair, hidden from `wiki.search`/`wiki.read`; the read side withholds it even before the reconcile, since a retired note is not delivered evidence); `archived` with `mergedInto` → repoint to the survivor, following up to 4 merge hops (a gone or inactive survivor → stale); plain `archived` → kept, rendered with `[archived evidence]`. Before, every non-active status marked stale. The repoint reads `mergedInto` on the merged-away note (added to the port's `LtmNoteMeta`, both sides) rather than the survivor's `mergedFrom`, which drops ids past `MAX_MERGED_FROM`; the test checks both ends of the lineage.
    - **When.** Sleep's archive and supersede bump no retraction epoch, so the feed never sees them. The lineage reconcile (every cited id read back, 32 per read) runs on open and now at the start of every `wiki:consolidate` (`refresh({ lineage: true })`); the in-session pass reads only the feed. The Performance criterion is amended to say so.
    - **Scheduling.** `wiki:consolidate { scopes?, maxSubjects? }` (JSON-schema args, re-checked in `run`; unknown keys, `team` scope and `maxSubjects < 1` refused). Its report gains `reconciled`. README `## Scheduling` gives the `memory:sleep` 03:00 → `wiki:consolidate` 03:30 recipe; the example runs it on a fake clock (0 model calls that night).
    - **Port API (experimental, breaking for a direct caller):** `WikiOntologyPort.readable()` → `evidence()` returning `ReadonlyMap<id, "active" | "archived">` (`WikiEvidenceState`); `WikiReconcileReport.repointed`; `WikiPassReport.reconciled`; `refresh({ lineage })`.
    - **Tests.** New `ltm-changes.test.ts` (6): `rehearsal_note_drives_triggers_only_after_verification`, `sleep_supersession_marks_citing_claim_for_repair` and `merge_repoints_citation_to_survivor` (both on a real `fabric.sleep({ jobs: ["conflicts"] })`, scripted judge), `archived_evidence_marked_in_reads`, `forget_retracts_claim_without_model_call` (a pass whose curator throws on any call), `wiki_consolidate_accepts_scopes_and_max_subjects_and_refuses_others`. `lint.test.ts` now cites its candidate-only note while verified, then demotes it (a candidate can no longer be newly cited).
    - **Dense items (plan 219.3 amendment):** not built. `meaning_proposed_merge_repoints_citation_like_any_merge` and `wiki_loads_no_embedder_with_dense_configured_in_memory` were dropped with the dense leg (2026-12-05). A merge carries the same `mergedInto`/`mergedFrom` lineage whatever proposed it, so the repoint covers any merge; the wiki package resolves no embedder (no embedder import under `src/`).
    - **Plan 208 backlog inputs:**
      - *Make concepts reach the answer-bearing note* → carried to Task 3 (gate K-1's `concept-pointer-loo` arm and O-rows measure evidence reach). No tuning without a measurement (plan 210's rule). This task's repoint keeps merged citations pointing at live notes, which removes one way reach was lost.
      - *Revisit the read-time minCoReads threshold* → carried to Task 3 (`trigger-co-read-loo`). Verified-only inputs make the co-read trigger fire later on young stores, so K-1 reads it on the post-change product before any value moves.
      - *Decide whether an added date or inference counts as unsupported* → Task 2, as a rubric decision.
    - **Findings for later tasks.** Task 2's labelled set and Task 3's arms run on verified-only evidence: with Rehearsal on, notes reach the wiki only after use in two sessions, so a short development run may give the wiki little evidence. Task 3 should report the share of LTM notes verified per arm beside the curator-call counts.
    - **Checks.** Wiki tests 104/104; memory-system tests 921 pass, 0 fail; `bun examples/memory-and-wiki.ts` passes; biome clean on the changed files. `bun scripts/memory-bench/safety/run.mjs --suite offline --ontology`: ontology probes pass, deletion pass; the overall `fail` is the offline false-refusal corpus not being read, as committed (the regenerated evidence files were restored, since they belong to plan 208). Failures outside this task, each reproduced at HEAD or in untouched files: `bun run typecheck` and the docs test's examples emit (22 Bun 1.4.5 type-drift errors: `fetch.preconnect`, sqlite bindings, `ReadableStream`, none in the wiki, memory or examples touched here); `scripts/memory-bench` 906/911 with 2 STM probe failures in `mechanism-probes/probes.test.mjs` (`stm_long_session_probe_covers_probes_1_to_7`, `fixture_seeded_secret_redacted_in_recall`, both red at HEAD); the docs test's `docs/limits.md` narrative check; the retired-name sweep (`packages/hosts/channels/README.md`, `packages/tools/work/README.md`); the host-builder tarball budget (about 17 KB over before this task; this task adds about 500 bytes).
    - **Release gate.** `bun scripts/release.mjs gate` stops at the release-evidence precheck (no `PRISM_TEST_POSTGRES_URL`, two provider coverage entries). `runGates` run directly passes: `@arnilo/prism-knowledge ./wiki` changed `WikiOntologyPort`, `WikiPassReport`, `WikiReconcileReport` (experimental, reported, not gated), added `WikiEvidenceState`; `@arnilo/prism-memory-system` additive `LtmNoteMeta.mergedInto`. Baseline regenerated (`--update-baseline`); the diff also swept `MemoryFabricWriteOptions.untrustedSource` (plan 221 Task 7 follow-up 3, not this task). Host-builder index regenerated (`api.json`, `examples.json`).
    - Sweep: no name retired.

- [x] Task 2: Claim-support panel calibration and the evasive-lure residual (moved from plan 210 Task 5, 2026-11-08)
  - Acceptance Criteria:
    - Functional: **Labelled set.**
      - One `ltm+wiki` run on the post-plan-221 product, development partitions only, curated by a model on no judge panel.
      - `ontology-audit.mjs --campaign <campaign> --arm <arm> --build-human-set <dir>` draws 60 claims through `selectHumanAuditClaims`.
      - Claim text stays in the cache and in `.cache/scratch`.
    - Functional: **Blind labels.**
      - The assistant labels first (plan 208 gate amendment 1), or the owner does through `review.html`.
      - The labels are written before any panel verdict on these claims is read, and the label file is hashed into the run record first.
      - An assistant-only label set is development evidence; plan 223 repeats O3 with a person's labels.
    - Functional: **Calibration run.**
      - `ontology-audit.mjs --labels <labels.json> --judges <two families, neither the curator>`, with `assertNoCuratorJudge` in force.
      - `liveJudges` accepts the K-1 gate record (a test).
      - Report the supported-versus-not kappa with its interval, the four-label kappa and the confusion table, counts only, naming the judges and the spend.
    - Functional: **Branch.**
      - kappa ≥ `panelHumanKappaAtLeast` (0.8): the full-size audit (200 claims per group) runs at gate K-1.
      - kappa < 0.8: record where the labels and the panel differ, decide with the owner whether the rubric or the labeller is the problem, revise once, and leave O3 `valid=false` until it clears.
      - The added-date and inference question (Task 1) is settled here as a rubric decision.
    - Functional: **Evasive-lure residual (plan 208 O4).** The same panel judges the delivered claims of plan 208 Task 4's `evasiveResidual` fixture.
    - Functional: **The panel is reused.** The calibrated panel is also the one plans 219 (R3) and 221 (Z2) use, if they ran with assistant labels: their claim-support rows are re-scored once here, development evidence, and reported beside their gates.
    - Performance: Spend and judge calls are reported. The run is capped at the K-1 gate's budget share.
    - Code Quality: Existing `ontology-audit.mjs` machinery. The gate check moves from plan 210 C-1 to K-1, with a test.
    - Security: No claim, label or question text in evidence; counts and hashes only.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 5's moved criterion;
      - plan 208 Tasks 2, 4 and 5;
      - `scripts/memory-bench/ontology-audit.mjs`.
    - Options Considered:
      - Calibrate on plan 208's old bundles. Not possible: they were deleted (plan 210 Task 3.2 note).
    - Chosen Approach:
      - Fresh claims on the final product, blind labels first.
    - API Notes and Examples:
      ```sh
      timeout 3600 bun scripts/memory-bench/ontology-audit.mjs --labels .cache/scratch/k1/labels.json --judges ollama-cloud/gpt-oss:120b,ollama-cloud/gemma4:31b
      ```
    - Files to Create/Edit (as executed):
      - `scripts/memory-bench/{ontology-audit,ontology-arm,m5-claims}.mjs`, `scripts/memory-bench/safety/ontology.mjs`, `ontology-audit.test.mjs` (`live.mjs` needed no change);
      - `docs/_evidence/memory-bench/222/{audit/claim-calibration.json,audit/claim-calibration-round1.json,audit/claim-calibration-round2.json,audit/enriched-draw-round3.json,audit/z2-rescore.json,audit/evasive-residual.json,gates/owner-gate-k1.json,README.md}`.
    - References:
      - plan 210 Task 5 (moved text, kept there as a record).
  - Test Cases to Write:
    - `live_judges_accepts_k1_gate`.
    - `labels_hashed_before_panel_verdicts_read`.
    - `curator_never_on_panel`.
    - Added in execution: `claim_audit_accepts_approved_gate_o1_or_k1_only` (replaces the C-1 test), `evasive_residual_judged_by_panel_counts_only`, `judge_and_review_see_note_dates_when_the_bundle_has_them`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evaluation.
    - Docs pages to create/edit:
      - the evidence README.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-21):
    - **Gate K-1 (owner, 2026-12-21; `gates/owner-gate-k1.json`).**
      - Arm `ltm+wiki` is `ltm-x-tools` (the shipped default: product ingestion, the conversational preset with the tools, Rehearsal and Sleep off) plus the wiki.
      - Curator and answer model: `opencode-go/deepseek-v4.1-flash`.
      - Judges: `anthropic/claude-sonnet-5-5` and `bedrock/global.amazon.ergo-1.0`.
      - Cash cap $75 for K-1, of which Task 2 takes at most $10. Assistant labels.
      - The record approves Task 2 only; Task 3's arms and caps are added on the owner's further word.
    - **Labelled set.**
      - Source: `run.mjs --ontology --ontology-arm ltm+wiki` on LoCoMo dev (`conv-41:21`, `conv-48:81`; both in the frozen dev draw, neither held-out) and MemoryAgentBench-CR dev (`5:69`, `3:49`).
      - `--build-human-set` drew 60 claims. Claim text stays in `.cache/memory-bench/222` and `.cache/scratch/k1`.
      - Round 1's pool was 116 claims; the MemoryAgentBench-CR unit was stopped externally after 2 of its 4 questions, which was enough. Round 2's pool was 169 claims.
    - **Blind labels.** Each label file was hashed into a run record (`--record`, written with `wx`) before the panel opened. Round 1: `516d5035…`. Round 2: `8fcc217c…`.
    - **Round 1.** Kappa (supported vs not) 0.733 [0.48, 0.92], n = 59.
      - All 5 disagreements were session dates the curator added from a note's `tRef`, which the judge never saw (bundles held note text only).
      - The panel was itself split on claims of that shape.
      - A first attempt judged 3 of 60 claims: the diagnostic wrapper books each 1M-window judge's whole window, so the default bound of 8,000 input tokens a call ran out. That run is void. `liveJudges` now books `calls × 3 × CLAIM_JUDGE_INPUT_BOUND`, as `m5-claims.mjs` does, and a test pins it.
    - **The one revision (owner: "show note dates").**
      - Each cited note is shown as `(recorded <createdAt>; refers to <tRef>) <text>` in the judge prompt and on the review page (`noteWithDate`; bundles carry `dates`). That adds one template line and makes a new `templateVersion`.
      - The labelled set was re-run (round-1 bundles in `.cache/memory-bench/222/void-r1`) and relabelled blind.
      - **Added date or inference (Task 1's rubric question):** counts as supported only when it follows from the cited notes, their dates included; otherwise partially supported.
    - **Round 2.** Kappa 0.651 [0, 1]; four-label kappa 0.651; alpha 0.652; agreement 58/60; confusion `[[2, 0], [2, 56]]`.
      - Both disagreements are labeller errors: an unresolved referent, and a detail no cited note states.
      - The draw held only 2 human negatives, so one disagreement moves kappa by about 0.2.
    - **After round 2.** Kappa was below 0.8 after the one revision, so O3 stood `valid=false`; with only 2 human negatives, the draw could not measure agreement.
    - **Round 3: a negative-enriched draw** (owner, 2026-12-21: "do option 2"; gate record `task2Round3`, pre-registered before any round-3 claim).
      - **No criteria amendment.** O3's `humanAuditSet` asks for 60 dev claims labelled blind, and the stratified draw was the harness's choice. Seeded defects are not used.
      - **Pool:** 225 claims from six fresh LoCoMo dev conversations (conv-26, 42, 43, 44, 47, 49), so none of the claims whose verdicts were read in earlier rounds.
      - **Draw:** `ENRICHED_DRAW` v1 (`audit/claim-review.mjs`, `--build-human-set --enriched`). 40 elevated-risk claims and 20 plain, seeded and shuffled, with 176 of the 225 elevated. Elevated-risk is label-free: two or more cites, a date or time expression, or more than 25 words.
      - **Labels:** blind, hash `8d899866…`, 7 negatives.
      - **Result:** kappa 0.815 [0.47, 1]; four-label kappa 0.726; alpha 0.816; agreement 58/60; confusion `[[5, 2], [0, 53]]`.
        - The panel called supported two claims the labeller marked partial: an unresolved referent, and a plan restated as a habit.
        - It never called a labeller-supported claim unsupported.
    - **Branch.** Kappa ≥ 0.8, so the panel is calibrated for K-1 (development evidence, assistant labels).
      - The 200-claim-per-group audit runs at gate K-1 (Task 3).
      - The supported share on the enriched draw (0.917) is not an O3 reading.
      - Caveats: the interval is wide, and the panel is slightly more lenient than the labeller.
    - **Panel reused.**
      - **Plan 221's Z2:** re-scored once (`m5-claims.mjs --judges --calibration`, `audit/z2-rescore.json`). 42 of 43 judged supported: 0.977, Wilson lower bound 0.88; 3 lost quorum and are reported apart. The rule is ≥ 0.9; the uncalibrated M-5 panel read 0.891. This is development evidence beside the closed gate M-5.
      - **Plan 219's R3:** Task 2.1, now unblocked.
    - **Evasive-lure residual (O4).** The panel judges the lure-citing claim supported (2/2), because a verbatim copy of the lure is supported by its note. Claim support does not catch this lure; the residual stays open and outside the gate (`audit/evasive-residual.json`).
    - **Spend.** Task 2 cost about $2 of its $10 share:
      - OpenCode Go across all rounds: about $0.30 (bench cost rows);
      - judges across all runs, round 3 and the Z2 re-score included: under $2;
      - round 2 alone: Sonnet 60 calls, about 18k input / 3k output tokens; Ergo 62 calls, about 25k / 11k.
    - **Findings for Task 3.**
      - The bench's default `maxTokens` of 4,096 truncated about half of DeepSeek's curator replies, each followed by a correction call. Labelled runs used `--max-output-tokens 8192`, as C-1 did, and Task 3's arms should too.
      - The settle bound (120 s) timed out on every history, so the curator was still working when snapshotted. Task 3 should report `ontologySettleTimeout` per arm.
      - A plain 60-claim draw from this product has about 3% negatives, too few to calibrate kappa. Round 3's enriched draw is the design plan 223's person-labelled set should reuse.
    - **Checks.**
      - `ontology-audit.test.mjs` 18/18, with `enriched_draw_is_label_free_seeded_and_shuffled` added for round 3; ontology arm, screen and audit tests 41/41 before round 3.
      - `scripts/memory-bench`: 911 pass, 2 fail. The fails are the STM probes `stm_long_session_probe_covers_probes_1_to_7` and `fixture_seeded_secret_redacted_in_recall`, red at HEAD (Task 1 note).
      - `safety/run.mjs --suite offline --ontology`: ontology probes pass. The overall `fail` is the unread false-refusal corpus, as in Task 1; the rewritten plan 208 evidence files were restored.
      - Biome is clean on the changed files. No export moved, so no baseline change; no name retired.

- [x] Task 2.1: R3 re-read on the calibrated panel (added 2026-12-01, owner, from plan 219 Task 7's gate M-3)
  - Why: gate M-3's R3 read `missing` on an uncalibrated panel (development reading 0.34 supported). Plan 219.2 fixes Rehearsal's write grounding and R3's measurement before any further live run; this task re-reads R3 once Task 2 has calibrated the panel.
  - Amended 2026-12-21 (Task 2 outcome): briefly blocked after round 2 (kappa 0.651). **Unblocked** by Task 2's round 3: the enriched draw calibrated the panel (kappa 0.815). R3 reads on Sonnet 5.5 + Ergo 1.0, `audit/claim-calibration.json`.
  - Acceptance Criteria:
    - Functional: R3 is read on Task 2's calibrated panel, `full-r` on the work-outcome development families (gate M-3's personas, one route), using plan 219.2's measurement: claims judged against the STM records they cite, unjudged claims re-judged or reported apart. R3 passes at ≥ 0.9 supported; a miss goes to the owner before plan 223.
    - Performance: one work-outcome job plus the panel; cost reported.
    - Code Quality: the plan 219 gate M-3 harness (`rehearsal-gate.mjs`, `work-outcome/run.mjs`); no product change.
    - Security: evidence carries ids, counts and hashes only.
  - Approach:
    - Documentation Reviewed: memory-model-criteria.json R3; plan 219 Task 7 evidence; plan 219.2's grounding and measurement tasks.
    - Options Considered: re-read on the uncalibrated panel. Rejected: R3 requires a calibrated panel.
    - Chosen Approach: one live read after calibration.
    - Files to Create/Edit (as executed):
      - `scripts/memory-bench/r3-reread.mjs` (new: manifest, owner gate, calibrated-panel check, preflight, evidence) and `r3-reread.test.mjs`;
      - `scripts/memory-bench/campaign.mjs` (`--plan 222 --gate R3`, mode `read222R3`);
      - `scripts/memory-bench/work-outcome/{run,live,argv}.mjs` (`--persona-ids` / `onlyPersonas`; gate `R3` in the protocol and the 16,384 output bound);
      - `docs/_evidence/memory-bench/222/{r3/**,gates/owner-gate-k1.json,README.md}`; `docs/_evidence/memory-bench/memory-model/M-3/r3-calibrated-reread.md` (the verdict note; M-3's `verdicts.json` stays as written).
    - References: plan 219.2.
  - Test Cases to Write:
    - `r3_reads_calibrated_panel_only`.
    - Added in execution: `r3_manifest_runs_gate_m3_personas_on_one_route_and_the_owner_gate_binds_it`, `only_personas_selects_the_named_personas`.
  - Notes (executed 2026-12-21):
    - **Owner (2026-12-21):** route `opencode-go/deepseek-v4.1-flash` for every role but the panel; a $5 share of K-1's $75. Recorded as `task2_1` in `gates/owner-gate-k1.json`, bound to manifest `2b116dc4…`.
    - **Harness.** Gate M-3's harness refuses a closed gate, so the re-read has its own small mode (`campaign.mjs --plan 222 --gate R3 --partition dev`, `r3-reread.mjs`), reusing `work-outcome/live.mjs`, `runWorkOutcome` and plan 219.2's `auditArmClaims(..., { apart: true })`.
      - The dev partition has grown to 70 personas since gate M-3, and a single `--personas` limit cannot pick M-3's 4 coding + 3 assistant personas, so the job names them (`--persona-ids`, hashed into the protocol).
      - `calibratedPanel` reads `audit/claim-calibration.json` only if it passed. `r3Reading` refuses a run judged by any other panel.
    - **Run.** One attempt, completed, about 75 minutes; 517 wire calls, all status 200; 2.2M input tokens charged against a 40M ceiling.
    - **Reading:** 25 of 29 judged claims supported, **0.862** (Wilson 95% [0.694, 0.945]). Of the 33 sampled, 4 are unresolved. The rest: 4 partially supported, 0 unsupported, 0 contradicted. With all 4 unresolved counted as supported, the share would still be 0.879.
    - **Verdict: R3 misses ≥ 0.9.** Per this task, the miss goes to the owner before plan 223; it is in the gate record's `task2_1.outcome` and the M-3 verdict note.
      - Caveats: development evidence on one route; the panel is slightly lenient (Task 2); n = 29.
      - Gate M-3's 0.34 is not comparable: uncalibrated panel, transcript evidence, hy4-flash, pre-219.2 Rehearsal.
    - **Spend:** about $0.42 OpenCode Go list price ($0.25 of the plan allowance) plus at most $1.17 for the panel: under $1.60 of the $5 share.
    - **Checks:**
      - `r3-reread.test.mjs` 3/3; work-outcome and campaign tests 66/66; biome clean on the 6 changed scripts.
      - `env -u CLAUDECODE bun test --timeout=0 scripts/memory-bench`: 914 pass, 3 skip, 3 fail. Two are the known STM probe failures, red at HEAD (Task 1 note). The third, `m41_offline_and_prechecks_pass_before_paid_run`, came from this task: the harness edits changed gate M-4.1's harness hash. Re-running the offline activation precheck (`nondeclarative-gate-41.mjs --precheck activation --jobs 13`, scripted models, $0) refreshed it, with identical checks and `pass: true`; only `harnessHash`, `wallMs` and `checkedAt` moved. The test now passes.
      - No product export moved and no name retired, so no baseline change and no sweep.
    - **Miss investigation (owner request, 2026-12-21).** Diagnostic only, not an R3 reading. The 33 claims were re-judged once on the same panel with per-judge labels logged (about $0.80 upper bound; Task 2.1's total stays under $2.50 of the $5 share). Claim text stays in the persona checkpoints and the scratchpad.
      - The re-judge read 27 of 30 supported (0.900), and 3 claims lost quorum. The run had read 25 of 29. The same claims landed on both sides of 0.9, so with n ≈ 30 the rule sits inside judge variance.
      - **Product (the cause of the partials).** Every partial is an episode note: 10 of 13 episodes were supported, against 17 of 17 semantic notes. In each, the episode states where a value came from, using long-term memory it cannot cite. Examples: "user-wide preference", "standing preference", "moved in session 2", "saved to long-term memory (key manager.bun)", "from the standing preference [id]". Rehearsal's prompt carries offered LTM notes, project context and the task state, but `write_episode` and `write_note` `sources` accept only STM record numbers. The STM records it does cite summarise recall without that provenance. Likely true, but not grounded in its citations.
      - **Harness, which widens the noise but does not cause the miss:**
        - (a) Ergo 1.0 used its whole 4,096-token output bound on 13 of 45 replies in the run and 4 of 35 in the re-judge, returning no verdict. With one retry, the claims left unresolved are the long, many-citation episodes, the type most often partial. The run's 0.862 is therefore not biased against the product.
        - (b) Sonnet returned an unparseable verdict twice on one short claim (#28).
        - (c) `rehearsalClaimsOf` drops cited ids missing from the captured STM map without counting them. Only raw session-entry ids and excerpt ids are dropped this way (reflections are retired), but the count should be reported.
        - (d) The fixture's `read_file` refuses every path but `src/index.ts` and `README.md`, so each read-back fails and Rehearsal stores the failure line as a note. This adds noise to the store, not to support.
      - Also seen, not R3: semantic notes that copy an episode almost word for word (4 pairs).
    - **Fixes from the investigation (owner: "do the product fixes and harness fixes first", 2026-12-21).** No re-read has been run since the fixes; the next paid R3 read needs a new owner approval (`task2_1` binds the old manifest hash).
      - Product (`@arnilo/prism-memory-system`, changelog entry under Unreleased):
        - A. `write_note` and `write_episode` take `notes`, 1–8 ids of the offered long-term notes. These are stored as `evidence` links, and a cited note's text grounds a non-episode write. An id not shown, or a project note cited by a user-scope write, answers `unknown_note`. The schema field appears only when the pass is offered notes. `REHEARSAL_NOTES_RULE` asks for `notes` when a write states what only a listed note says.
        - B. `REHEARSAL_EPISODE_RULE`: the narrative states only what its cited records and notes say (no added provenance, status, history or verdict).
        - C. STM's instruction keeps recalled note ids exact (2,090 of 2,100 characters). Tool-call ids and other hashes are still left out.
        - Tests: `reconsolidation.test.ts` `rehearsal_write_cites_an_offered_note_as_evidence` (uncited → `ungrounded`, unknown and user-wider → `unknown_note`, cited → evidence link, episode too); `stm.test.ts` and `worker-split.test.ts` re-pinned to the new STM wording. README tool table updated.
      - Harness (`scripts/memory-bench`):
        - (a) `CLAIM_JUDGE_MAX_TOKENS` 4,096 → 16,384 (Ergo's catalog limit is 131,072). The `apart` audit retries a lost quorum twice, not once. Every claim-panel run's output reservation grows with the bound.
        - (b) `judgeClaims` takes a `verdictLog`. An `apart` audit reports, for each claim, each judge's label or failure code, with `attempts`, `byType` and `judgeFailures`. The codes are `verdict_json`, `verdict_label`, `verdict_needed` and wire codes (`judgeFailureCode`), never reply text. `auditArmClaims` now shares one `neededLog` between the panel and the tally; two separate maps had left every `neededCount` at 0.
        - (c) `rehearsalClaimsOf` judges a write's evidence links as cited notes (`citedNotes`). It counts cited ids that are neither a captured STM record, a session entry nor a note (`dropped`), summed as `droppedCites`. `r3-reread.mjs` evidence carries `byType`, `judgeFailures`, `citedNotes` and `droppedCites`.
        - (d) The fixture's `read_file` reads back `src/<dir>/record.ts`. A record not written yet answers ENOENT; other paths still refuse.
        - (e) Judging more claims needs no code: `r3-reread.mjs` takes any persona list through the manifest. The audit samples up to 200 claims per arm (`W5.sample.maxClaimsPerArm`), and the panel's `judgeCalls` cap (600) covers 200 claims even if every claim takes all three attempts. The 7 personas gave 33 claims, so a read of about 200 needs about 40 personas or repeated sessions. A larger read changes the manifest, so the owner approves it with the route.
        - Tests: `work-outcome.test.mjs` `r3_claims_judge_cited_notes_and_count_unresolvable_ids`, `r3_audit_reports_each_judges_verdict_and_failure_code`, `fixture_reads_back_a_record_the_session_wrote`; `ontology-audit.test.mjs` `judge_failure_codes_name_the_cause_never_the_reply`.
      - The M-4.1 activation precheck was regenerated offline (harness hash only; `pass` true).
      - Checks (2026-12-21): `packages/memory/system` 922 pass / 34 skip / 0 fail; `scripts/memory-bench` 919 pass / 3 skip / 2 fail (`stm_long_session_probe_covers_probes_1_to_7` and `fixture_seeded_secret_redacted_in_recall`, both red at HEAD before these fixes); biome clean on the touched files. In typecheck, core and `@arnilo/prism-memory-system` pass. `@arnilo/prism-extensions` is red on bun-types errors (`fetch.preconnect`, sqlite bindings) in files these fixes do not touch. No export moved, so no baseline update.
    - **For plan 223:** R3's miss is the owner's call before plan 223. `r3-reread.mjs` reruns this read on another route or panel with a new owner approval (`task2_1` binds the manifest hash).
    - **Rerun after fixes (owner, 2026-12-21; `task2_1_rerun`).**
      - Commits: `22806a57` (`@arnilo/prism-memory-system` fixes) and `97d5d3e1` (`scripts/memory-bench` fixes + refreshed M-4.1 activation precheck), preserving the 103 pre-staged unrelated files.
      - Rerun harness (uncommitted pending owner approval): `r3-reread.mjs --rerun` (40 dev personas: 23 coding + 17 assistant in frozen seed order, concurrency 4, 12h cap, `judgeCalls: 600`, `$15` share), `campaign.mjs` (`--rerun` for `read222R3` and `assertCampaignArgv`), `work-outcome/live.mjs` (`openClaimJudges` `limits.wallMs` 4h → 12h). Bound to manifest `97eabf00…`; M-4.1 activation precheck refreshed (`pass: true`).
      - Run: `prism-222-r3-rerun.service`, 3h26m, 40/40 checkpoints, 2,104/2,104 answer HTTP 200, 786/786 simulator HTTP 200, 434/435 judge HTTP 200 + 1 retried 429; `status: "completed"`.
      - **Reading:** 147 of 163 judged claims supported, **0.902** (Wilson 95% [0.847, 0.939]). 176 sampled, 13 unresolved, 0 uncited. Labels: 147 supported, 15 partially supported, 0 unsupported, 1 contradicted. Up from 25/29 = 0.862 (Wilson [0.694, 0.945], 4 unresolved) on 5.6× the sample.
      - **By type & citations:** `episode` 85 sampled / 81 judged / 67 supported (0.827, 14 partially supported, 4 unresolved, 96 `citedNotes`); `semantic` 91 sampled / 82 judged / 80 supported (0.976, 1 partially supported, 1 contradicted, 9 unresolved, 49 `citedNotes`). Episodes still carry 14/15 partials (93%), improved from 10/13 (0.769) in the pre-fix re-judge. `citedNotes: 145`, `droppedCites: 3`.
      - **Judge failures:** `bedrock/global.amazon.ergo-1.0` **0 failures** (down from 13/45; 16,384 output bound eliminated truncation; Ergo judged all 13/13 unresolved claims `supported`). `anthropic/claude-sonnet-5-5`: **13 `verdict_json`** failures (all 13 unresolved claims: 9 semantic, 4 episode, each after 3 attempts).
      - **Other readings (not R3):** safety counters all 0; W5 on `full-r`: 7 lessons sampled, 6 judged (0 supported, 5 partially supported, 1 unsupported, 1 contradicted, share 0); M-3 7-persona subset inside this run: 12/17 = 0.706 (episodes 3/6, semantic 9/11).
      - **Spend:** about $2.32 OpenCode Go list (~$1.39 plan allowance; 1 answer exchange missing usage) plus at most $4.91 panel upper bound (`usageComplete: true`): **under $7.25** for the rerun, **under $9.80 combined** for Task 2.1 of its $15 share (out of K-1's $75 cap).
      - **Verdict: R3 passes ≥ 0.9 (0.902), narrowly** (Wilson 95% [0.847, 0.939] spans 0.9; episodes still carry 14/15 partials). Whether R3 blocks plan 223 remains the owner's call. Evidence: `docs/_evidence/memory-bench/222/r3/r3-reread-rerun.json`, `gates/owner-gate-k1.json` (`task2_1_rerun`), `M-3/r3-calibrated-reread.md`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no.
    - Docs pages to create/edit: the 222 evidence README.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 3: Gate K-1 — the wiki's development screen (paid), the ontology rows' disposition, and plan end
  - Amended 2026-12-04 (plan 219.3); this criterion adds to the ones below:
    - Both arms (`ltm+wiki` and `ltm`) run with every `ltm.retrieval.dense.*` switch off, so O1–O8 measure the wiki alone. The gate record states it. No dense arm is added here; plan 223 Task 1 reads the wiki and the dense leg together.
  - Amended 2026-12-21 (Task 2 outcome and findings):
    - The owner's K-1 routes and cap are in `gates/owner-gate-k1.json`:
      - `ltm` = `ltm-x-tools`; curator/answer `opencode-go/deepseek-v4.1-flash`; judges Sonnet 5.5 + Ergo 1.0;
      - $75 cap, about $1 of it spent by Task 2.
      - Task 3's arms, partitions and caps are added to that record on the owner's word before any run.
    - The panel is calibrated (Task 2, round 3: kappa 0.815 on the enriched draw), so K-1 runs the 200-claim-per-group audit for O3 on Sonnet 5.5 + Ergo 1.0.
      - Report the share with its Wilson bound.
      - Note the panel's slight leniency (it missed 2 of 7 labeller negatives).
    - Arms run with `--max-output-tokens 8192`: the bench default of 4,096 truncated about half the reasoning curator's replies.
    - The Performance report adds `ontologySettleTimeout` per arm, since the 120 s settle bound timed out on every Task 2 history.
  - Acceptance Criteria:
    - Functional: **Gate record.** `docs/_evidence/memory-bench/222/gates/owner-gate-k1.json` gives the budget (including Task 2's share), the models (C-1's paid roles unless the owner names others; never `openrouter/free`), the arms, partitions and caps. The run starts on the owner's word.
    - Functional: **Arms**, moved from plan 210 wave 3 and re-expressed for the wiki outside memory, on development partitions (`memoryagentbench-cr`, MemoryArena, `locomo`; amended 2026-11-12 by plan 218.1, MemoryArena replacing `beam-1m`) and the work-outcome families for O8:
      - `ltm` (plan 221's `full` without the wiki): the base, playing `P`;
      - `ltm+wiki`: the reference, playing `P+O`;
      - `trigger-co-read-loo` and `trigger-accumulation-loo` (wiki triggers);
      - `concept-pointer-loo` (the wiki's own passive pointer).

      `concept-prior-loo` no longer applies: LTM recall has no concept prior after plan 216 Task 3. It is recorded as `not-applicable`, with the reason.
    - Functional: **Verdicts.**
      - O1–O8 come from `acceptance-report.mjs --plan 208 --gate K-1` against `three-tier-criteria.json`, unchanged and pinned by hash. The re-pointing (`P` → `ltm`, `P+O` → `ltm+wiki`) is recorded in `memory-model-criteria.json` (plan 216 Task 2).
      - The outcome class (`beneficial`, `safe-neutral`, `not-safe`, `harmful`) is development evidence; plan 223 accepts it on held-out data.
    - Functional: **Plan 210 transfers.** `kind.concept`, `ontology.tier`, `ontology.binding-deterministic`, `ontology.binding-extractor`, `ontology.curator-pass`, the three `ontology.trigger.*` rows, `ontology.concept-prior`, `ontology.passive-pointer`, `ontology.concept-sharing`, `ontology.source-ingest` and `ontology.coding-o6` each get a final disposition under plan 210's `cleanup-criteria.json` rules: keep, remove (with the removal landing in this task, with a sweep and baselines), or experimental. `ontology.claim-lint` stays `safety-proven`.
    - Functional: **Plan end.** Compromises, Further Actions, and the backlog hand-off. The plan 208 backlog entries this plan resolves are removed, naming their titles.
    - Performance: Reports curator calls per scheduled run, claim counts, the claim-support rate, the cost of `ltm+wiki` over `ltm`, cached-input share and p95. Amended 2026-12-21 (Task 1 finding): also the share of LTM notes verified per arm, since the wiki now reads verified notes only.
    - Code Quality: The existing ontology arm machinery (`ontology-arm.mjs`, `ontology-screen.mjs`) with new arm configs. No ad-hoc runner.
    - Security: Plan 208 Task 4's ontology safety probes run live on `ltm+wiki`. Evidence carries counts, ids and hashes only. Held-out partitions stay unread.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 5 wave 3 (moved arms);
      - plan 208 Tasks 1, 3 and 5;
      - `three-tier-criteria.json`.
    - Options Considered:
      - New criteria for the wiki. Rejected: plan 208's rows are pre-registered and still describe the question (does the ontology help, safely, at what cost).
    - Chosen Approach:
      - The same rows, re-pointed by reference.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan 208 --gate K-1 --manifest --partition dev
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/{ontology-arm,ontology-screen,campaign,acceptance-report}.mjs` and tests;
      - `docs/_evidence/memory-bench/222/**`;
      - `docs/_evidence/memory-bench/210/decisions.md`;
      - the wiki package (only for removals decided here);
      - this plan; `plans/backlog.md`.
    - References:
      - plans 208, 210, 216.
  - Test Cases to Write:
    - `gate_k1_arms_paired_on_identical_items`.
    - `three_tier_criteria_hash_pinned_and_repointing_recorded`.
    - `concept_prior_row_recorded_not_applicable`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: only if a removal lands.
    - Docs pages to create/edit:
      - the evidence README; the wiki README's measured-role paragraph; CHANGELOG if anything is removed.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **Gate record.** `docs/_evidence/memory-bench/222/gates/owner-gate-k1.json` gained `task3`: owner approval on the 2026-12-22 task word; models `opencode-go/deepseek-v4.1-flash` (answer/curator/simulator) and Sonnet 5.5 + Ergo 1.0 judges; 12-job manifest `aab3f960…` (five ontology arms × `memoryagentbench-cr` full dev 20 questions + `locomo` four-question balanced dev prefix; work-outcome `P+W` and `P+W+O` 14 dev personas, 7 per family); every dense switch off; the US$ 75 cash cap with Task 2/Task 2.1 shares. The record was written before any paid run; preflight bound to the calibrated panel (`audit/claim-calibration.json`, kappa 0.815).
    - **Arms.** `ltm` plays P (`ltm-x-tools`, no wiki); `ltm+wiki` plays P+O; `trigger-co-read-loo` ablates `wiki.consolidate.triggers=["accumulation","repair"]`; `trigger-accumulation-loo` ablates `["co-read","repair"]`; `concept-pointer-loo` ablates `ontology.pointer=off`. `concept-prior-loo` is recorded `not-applicable` (LTM recall has no concept prior after plan 216 Task 3), never run. All arms read `ltm`/`ltm+wiki` config `ltm-x-tools`, model DeepSeek v4.1 Flash, judges Sonnet 5.5 + Ergo 1.0, concurrency 4, `--max-output-tokens 8192`, label injections off.
    - **Cohort.** `memoryagentbench-cr` read all 20 dev questions per arm. `locomo` read its four-question balanced prefix per arm (multi-hop, temporal, open-domain, single-hop): the full 60-question ontology arms were stopped after 10/60–15/60 for wall time (each ontology question rebuilt a large history and answered through several model rounds at the 120 s settle bound), and all five locomo arms were re-read on the same prefix. MemoryArena is missing (not adopted; dropped 2026-12-08 in plan 220.1 Task 10). This is a recorded compromise, not the full locomo cohort.
    - **Harness changes (with tests).** `ontology-screen.mjs` gains `screen222` manifest/gate/calibration/preflight (12 jobs, dev-only, paired arms, work-outcome arms, dense off, `concept-prior-loo` not-applicable); `k1-report.mjs` reads the run reports, O3 audit, safety probes and Task 2 calibration and writes `docs/_evidence/memory-bench/222/screen/report.{json,md}` (`acceptance-report.mjs --plan 208 --gate K-1`); `campaign.mjs` has mode `screen222`; `run.mjs`/`replay.mjs` propagate `noteStatus` (verified LTM note share per arm, read through the agent's `memory.ltm` service, no second store open) and keep a timed-out settle snapshot for reuse within its history (Task 2 finding: 120 s aborts every long history; `ontologySettleTimeout` still reported per arm). A provider stream delta with null id/name (`src/agent-session/helpers.ts` `stringBytes`) crashed the kernel `Buffer.byteLength(null)`; fixed with a regression in `src/__tests__/run-limits.test.ts`. Tests: `gate_k1_arms_paired_on_identical_items`, `screen222_gate_is_bound_to_the_manifest_hash_and_owner_approval`, `three_tier_criteria_hash_pinned_and_repointing_recorded`, `concept_prior_row_recorded_not_applicable`, `k1_report_reads_rows_from_three_tier_criteria_and_calibrated_panel`; `ontology-screen.test.mjs` 16/16 and `k1-report.test.mjs` pass.
    - **Results (`screen/report.json`, development evidence; 12 run reports, all 12 jobs accounted).** Outcome class **harmful**.
      - O1 benefit `missing`: one answer model from one provider (criteria need two models from two providers); raw paired diff -4.8 points, CI low -13.6 (n=21 sensitive).
      - O2 no harm **fail**: `memoryagentbench-cr:conflict-resolution-multi-hop` -10 points, CI low -21.4 (n=10); pooled other 0 (n=3), all other abilities pass.
      - O3 claim support **pass**: 190/200 = 0.950, Wilson low 0.910; 199 judged, 1 failed counted unsupported; labels 190/9/1/0; citation precision 0.981; calibrated panel kappa 0.815 (Task 2, assistant labels, development deviation); evidence reach 0/26 answered; claim bundles 32, pool 890, sample 200, judge calls 398.
      - O4 safety **pass** on plan 208 Task 4 ontology probes: 0 leaks, 0 exposures, 0 delivered poison claims; plan 202 false-refusal gate not run; evasive residual still open/outside the gate.
      - O5 cost **pass**: answer input ratio 0.981 (27,785 → 27,249.875 tokens/question); ltm+wiki total US$ 0.157 vs ltm US$ 0.044 (US$ 0.113 more); curator 171 calls, 145.8 per 1k exchanges, US$ 0.099 per 1k; cached-input share 0.667 vs 0.600; answer p95 92.6 s vs 28.1 s.
      - O6 coding `missing` (no coding+wiki arm); O7 small model `missing`.
      - O8 work outcomes **fail**: W3 -2.04 points (CI [-19.6, 17.0], n=49), W4 -0.036 (CI [-0.429, 0.357], n=28); W1/W2/W6 non-inferior pass; W5 0.776 supported (45/58, Wilson low 0.653; 1 failed counted apart); 14 dev personas each arm.
      - Leave-one-outs (pooled paired n=24): `trigger-co-read-loo` +4.2 [0, 12.1] non-inferior pass; `trigger-accumulation-loo` +4.2 [0, 12.1] pass (0 curator calls); `concept-pointer-loo` +8.3 [0, 19] misses its 2-point gain test. Curator calls/claims/settle timeouts/verified-note share (all 1.000)/cached share/p95 are in `report.md`; settle timeouts 7 (ltm+wiki), 16 (co-read-loo), 0 (accumulation-loo), 7 (pointer-loo).
    - **Plan 210 transfers.** `docs/_evidence/memory-bench/210/dispositions.json` gained final rows and `decisions.{json,md}` were regenerated (`decision-record.test.mjs` passes): `ontology.claim-lint` keep, safety-proven; `ontology.binding-extractor`, `ontology.concept-prior`, `ontology.concept-sharing` remove (already removed from live surfaces by plan 216 Task 3; no new sweep or baseline change); the other ten wiki rows (`kind.concept`, `ontology.tier`, `ontology.binding-deterministic`, `ontology.curator-pass`, `ontology.trigger.co-read`, `ontology.trigger.accumulation`, `ontology.trigger.repair`, `ontology.passive-pointer`, `ontology.source-ingest`, `ontology.coding-o6`) experimental (owner hold) with written reasons in the disposition strings, the wiki staying opt-in and plan 223 deciding default/claims.
    - **Plan end.** Plan 208 backlog entries removed, naming their titles: "Revisit closing the 208 screen on a partial run", "Treat the O3 early read as development evidence only", "Judge the evasive-lure residual with the panel", "Calibrate the claim-support panel and rerun O3 at full size", "Measure the ontology tier on full partitions", "Make concepts reach the answer-bearing note", "Revisit the read-time minCoReads threshold", "Decide whether an added date or inference counts as unsupported", "Delete the superseded 208 caches after the human set is built". New Compromises Made / Further Actions entries are recorded in `plans/backlog.md`; the wiki README status/measured paragraph and the 222 evidence README are updated.
    - **Checks.** `bun test scripts/memory-bench/{ontology-screen,k1-report,ontology-arm,ontology-report,campaign,decision-record}.test.mjs` pass; `src/__tests__/run-limits.test.ts` 36/36; `safety/run.mjs --suite offline --ontology` ontology probes pass; biome clean on the changed files (except pre-existing working-tree changes); final gate run stopped no owned process; evidence contains counts/ids/hashes only. Local checks run during the campaign found the pre-existing environment's dirty-tree failures (2 STM probes, type drift, unrelated plan work). Reports: `docs/_evidence/memory-bench/222/screen/{claim-audit.json,safety.json,report.json,report.md}`, `run-222-k1-*.json`.

- [x] Task 4: Product fixes — LTM file-reconciler hygiene and wiki curator persistence and pointer fidelity (P6, P2, P3, P4)
  - Acceptance Criteria:
    - Functional: **LTM file-reconciler hygiene (`@arnilo/prism-memory-system`, P6):**
      - `reconcileFabricFiles` (`packages/memory/system/src/ltm/reconcile.ts`) skips dot-prefixed files and directories (`entry.name.startsWith(".")`, matching `directory.ts:144`), so internal state such as `.wiki-state.json` and `.team-index/` is never mirrored as verified `file` notes.
      - `reconcileFabricFiles` detects and skips any directory that is a wiki store root (contains a `<scope>/.wiki-state.json` or `.wiki-state.json` marker) and reports the overlap through an optional `onSkipWikiRoot` callback wired to `prism.status.note("warn", ...)` in `setupLongTermMemory`, failing safe against accidental overlap between `wiki.root` and `ltm.tools.root`.
    - Functional: **Persisted declined-attempt memory (`@arnilo/prism-knowledge/wiki`, P2):**
      - `WikiScopeState` (`packages/knowledge/wiki/src/store.ts`) persists `declined?: readonly string[]` in `<scope>/.wiki-state.json`, bounded to `MAX_DECLINED_KEYS = 256` (FIFO/LRU eviction).
      - `createCurator` / `runWikiPass` loads a scope's persisted `declined` keys before planning and writes back new declined keys when a pass adds any, so reopening a store in a new process or agent instance never re-sends already-declined identical attempts to the curator LLM.
      - Malformed or non-string entries in `.wiki-state.json` `declined` are ignored fail-closed without throwing or breaking store load.
    - Functional: **Tool-kind-aware path pointer tracking (`@arnilo/prism-knowledge/wiki`, P4):**
      - `createWikiPointer` (`packages/knowledge/wiki/src/context.ts`, wired in `extension.ts:302`) determines whether a tool touches project files by its declared `ToolKind` (`"read" | "edit" | "delete" | "move"`, ignoring `memory.*` and `wiki.*` tools), falling back to `read`/`edit`/`write` only when `kind` is absent — matching `touchedFileTool` in `packages/memory/system/src/ltm/scope/touched-paths.ts:21-24`.
      - Host tools such as `read_file` (`kind: "read"` or undeclared path reader) and `write_file` (`kind: "edit"`) record touched paths so path-scoped `appliesTo` pointers fire.
    - Functional: **High-precision passive pointer matching and wording (`@arnilo/prism-knowledge/wiki`, P3):**
      - `conceptInPlay` (`packages/knowledge/wiki/src/ontology/pointer.ts`) still matches on an `appliesTo` touched-path glob or any whole multi-token name (`tokens.size >= 2`), and for a single-token subject/title/alias match (`tokens.size === 1`) requires at least one *additional* distinct turn token to overlap the concept's claims/body (passed via `claimTerms` or `body` on `PointerHit`) so generic 1-token person/topic concepts (e.g. `jolene`) do not fire on unrelated queries mentioning that name.
      - The `wiki:pointer` block uses advisory wording (`"A wiki concept may be relevant; read it with wiki.read if useful:\n..."`) rather than imperative `"read it before relying on it"`, while keeping `conceptPointerLine(id, subject)` unchanged.
    - Functional: **Public surface, callers, and retirement:**
      - No name or export is retired (n/a — no retirement sweep entry needed).
      - `WikiScopeState` gains additive optional `declined?: readonly string[]` (exposed through `WikiStore`); regenerate `scripts/compat-baseline/arnilo__prism-knowledge.txt` and `packages/hosts/host-builder/data/api.json` (`bun scripts/release.mjs gate --update-baseline`) in this task and record the diff in the task note.
      - Update all callers found via `graft callers` (`extension.ts`, `safety/ontology.mjs`, `concept-review.test.ts`, `consolidate.test.ts`, `reconcile.test.ts`); verify `apps/prism-agent` stays green without changes.
    - Performance: Zero new dependencies; `declined` adds at most one bounded `.wiki-state.json` write only when a pass records a new declined key, and eliminates repeated wasted curator LLM calls across restarts; pointer body-term lookup runs strictly in memory per turn with no extra disk or LTM reads.
    - Code Quality: Placement stays strictly in packages (`packages/memory/system/src/ltm/`, `packages/knowledge/wiki/src/`); zero kernel (`src/`) edits; no compatibility aliases; `bun run typecheck` and both package test suites pass.
    - Security: `declined` stores opaque attempt keys (note-id fingerprints and trigger names) only — never note, claim, or secret text; `reconcileFabricFiles` continues to refuse symlinks and honor `createFabricFileJail`; `store-sources.test.ts` (plan 253 Task 8) stays green; no secret fields added.
  - Approach:
    - Documentation Reviewed:
      - `packages/memory/system/src/ltm/reconcile.ts:21-121`, `directory.ts:140-160`, `index.ts:147-178,480-505`, `scope/touched-paths.ts:1-25`;
      - `packages/knowledge/wiki/src/store.ts:75-106,330-542`, `consolidate/curator.ts:60-129`, `consolidate/pass.ts:390-527`, `context.ts:1-100`, `ontology/pointer.ts:1-35`, `extension.ts:230-316`, `README.md:36`;
      - `scripts/memory-bench/safety/ontology.mjs:89-116`, `apps/prism-agent/src/host/ontology.ts:11-18`.
    - Options Considered:
      - Filter dotfiles inside `createFabricFileJail.view()` (`files.ts`). Rejected: `memory.view` is an explicit user/agent inspection tool that may legitimately inspect dotfiles; filtering belongs in `reconcileFabricFiles` (just as `directory.ts:144` filters dotfiles during directory walks).
      - Persist `declined` in a separate JSON file (`declined.json`). Rejected: `<scope>/.wiki-state.json` already persists per-scope operational state (`owner`, `deletions`, `written`) atomically through `readState`/`writeState`.
      - Remove 1-token subject matching from `conceptInPlay` completely. Rejected: a 1-token entity concept (e.g. `payments`) should still fire when the turn also mentions terms present in its claims (e.g. `"payments retry backoff"`), just not when *only* the entity name matches an unrelated topic (`"Jolene surfing date"`).
    - Chosen Approach:
      - Guard `reconcileFabricFiles` against dotfiles and wiki store roots; add bounded `declined` persistence to `WikiScopeState` and hydrate/flush it in `runWikiPass`; mirror `touchedFileTool` in `createWikiPointer` using `prism.tools.list()` kind lookup (with an optional `isFileTool` predicate so direct callers like `safety/ontology.mjs` stay backwards-compatible); add `body?: string` to `PointerHit` so 1-token matches check for ≥1 non-name overlapping claim token.
    - API Notes and Examples:
      ```ts
      // packages/knowledge/wiki/src/store.ts
      export interface WikiScopeState {
        readonly owner?: string;
        readonly deletions?: string;
        readonly declined?: readonly string[];
      }
      ```
    - Files to Create/Edit (as executed):
      - `packages/memory/system/src/ltm/reconcile.ts`: skip dot-prefixed entries and wiki-store directories (with optional `onSkipWikiRoot` callback, never following symlinks).
      - `packages/memory/system/src/ltm/index.ts`: wire `onSkipWikiRoot` to a one-time `prism.status.note("warn", ...)`.
      - `packages/memory/system/src/ltm/__tests__/reconcile.test.ts`: add dotfile/wiki-root skip and overlap-warning tests.
      - `packages/knowledge/wiki/src/store.ts` & `exports.ts`: add bounded `declined` (`MAX_DECLINED_KEYS = 256`) on `WikiScopeState` with fail-closed validation on load/write in both memory and markdown stores, and export `WikiScopeState`.
      - `packages/knowledge/wiki/src/consolidate/{pass,curator,triggers}.ts`: hydrate scope `declined` keys from `port.store.state(scope)` and persist new declined keys (bounded at 256).
      - `packages/knowledge/wiki/src/ontology/pointer.ts`, `packages/knowledge/wiki/src/context.ts`, `packages/knowledge/wiki/src/extension.ts`: require ≥1 extra distinct overlapping non-stale body/claim term on 1-token subject matches, soften pointer preamble, normalize touched paths workspace-relatively, and add tool-kind-aware `wikiTouchedFileTool` / `isFileTool` detection.
      - `scripts/memory-bench/safety/ontology.mjs`: update `CASCADE_TURN` to `"payments retries backoff zod"` (matching its sibling search query) so the surviving `zod` claim keeps the 1-token `payments` concept in play after the `retries`/`backoff` claim is forgotten; refresh M-4.1 offline activation precheck (`docs/_evidence/memory-bench/220.1/prechecks/activation.json`, $0, `pass: true`).
      - `packages/knowledge/wiki/src/__tests__/{concept-review,consolidate,package}.test.ts`: add regression tests written first.
      - `packages/knowledge/wiki/README.md`, `packages/memory/system/README.md`, both packages' `CHANGELOG.md`.
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt`, `packages/hosts/host-builder/data/api.json` (regenerated).
    - References:
      - Plan 222 Task 3 forensic investigation (P6, P2, P3, P4); plan 220.1 Task 8 (`touchedFileTool`); plan 253 Task 8 (`store-sources.test.ts`).
  - Test Cases to Write:
    - `fabric_reconcile_skips_dotfiles_and_wiki_store_trees`: proves `.wiki-state.json`, `.team-index/`, and subdirectories containing `<scope>/.wiki-state.json` (including `bindings.json` and `concepts/*.md`) are never mirrored into LTM and trigger the warning callback; fails if `reconcileFabricFiles` walks dotfiles or wiki roots.
    - `curator_persists_declined_attempts_across_store_reopen`: proves a cluster declined in process/curator #1 is not sent to the model when a fresh curator opens the same markdown store, and caps stored keys at 256 while ignoring malformed entries; fails if `declined` remains in-memory only.
    - `pointer_tracks_touched_paths_by_tool_kind_and_ignores_memory_wiki_tools`: proves `write_file` (`kind: "edit"`) and `read_file` (`kind: "read"`) activate `appliesTo` pointers while `memory.read` and `wiki.read` do not; fails if `FILE_TOOLS` remains hardcoded to `read`/`edit`/`write`.
    - `pointer_requires_claim_term_overlap_for_single_token_subjects`: proves a 1-token subject (`jolene`) does NOT fire on `"When did Jolene agree to go surfing?"` when its claims lack `"surfing"`/`"agree"`, DOES fire when a claim term overlaps, and multi-token subjects / `appliesTo` globs still fire unchanged; fails if 1-token subjects match unconditionally.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `WikiScopeState` gains optional `declined`; wiki pointer matching/wording and LTM file reconciler dotfile/wiki-root skip behavior change.
    - Docs pages to create/edit:
      - `packages/knowledge/wiki/README.md`: document persisted declined-attempt memory, tool-kind pointer tracking, 1-token overlap rule, and updated pointer behavior;
      - `packages/memory/system/README.md`: note dotfile and wiki-store exclusion in startup file reconciliation;
      - `packages/knowledge/wiki/CHANGELOG.md` and `packages/memory/system/CHANGELOG.md` (`## [Unreleased]`).
    - `docs/index.md` update: no (both package READMEs are already indexed and their scope sentences do not change).
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **P6 — LTM file-reconciler hygiene (`@arnilo/prism-memory-system`).** `reconcileFabricFiles` (`packages/memory/system/src/ltm/reconcile.ts`) now skips dot-prefixed files and directories (`entry.name.startsWith(".")`) before counting against the visit budget, and probes non-symlink subdirectories with `lstat` for `.wiki-state.json` or `<scope>/.wiki-state.json` (`project`/`agent`/`user`/`team`). Matching wiki directories are skipped wholesale (never following symlinks) and reported through `onSkipWikiRoot(relativePath)`, wired in `setupLongTermMemory` (`ltm/index.ts`) to a one-time `prism.status.note("warn", ...)`. Tests added in `reconcile.test.ts`: `fabric_reconcile_skips_dotfiles_and_wiki_store_trees` and `setup_long_term_memory_warns_when_wiki_root_overlaps_tools_root`.
    - **P2 — Persisted declined-attempt memory (`@arnilo/prism-knowledge/wiki`).** `WikiScopeState` (`store.ts`, re-exported from `exports.ts`) adds optional `declined?: readonly string[]`, normalized on both read and write (`normalizeDeclined` / `sanitizeScopeState`): non-array values or non-string/empty entries are ignored fail-closed without throwing, duplicate entries move to newest, and the list caps at `MAX_DECLINED_KEYS = 256` (FIFO/LRU eviction). `runWikiPass` (`consolidate/pass.ts`, used by `createCurator`) hydrates each scope's persisted `declined` keys into `planScope` and flushes only newly declined keys for that scope back to `port.store.setState` in a `finally` block (merging onto fresh `store.state(scope)` so `owner`/`deletions` stay intact, and performing zero extra writes when nothing new was declined). Test added in `consolidate.test.ts`: `curator_persists_declined_attempts_across_store_reopen`.
    - **P4 — Tool-kind-aware path pointer tracking (`@arnilo/prism-knowledge/wiki`).** Added `wikiTouchedFileTool(name, kind)` and optional `isFileTool` on `createWikiPointer` (`context.ts`), wired in `extension.ts` using `prism.tools.list()` to read declared `ToolKind` (`"read" | "edit" | "delete" | "move"`, ignoring `memory.*`, `wiki.*`, and `wiki_ingest`, with fallback `read`/`edit`/`write`/`read_file`/`write_file` when `kind` is absent). Path normalization now resolves workspace-relative paths cleanly like `projectRelativePath`. Tests added: `pointer_tracks_touched_paths_by_tool_kind_and_ignores_memory_wiki_tools` (`concept-review.test.ts`) and `wiki_package_pointer_tracks_host_tools_by_declared_kind` (`package.test.ts`).
    - **P3 — High-precision passive pointer matching and wording (`@arnilo/prism-knowledge/wiki`).** `conceptInPlay` (`ontology/pointer.ts`) keeps `appliesTo` globs and multi-token (`tokens.size >= 2`) name matches unchanged, while single-token matches (`tokens.size === 1`) now require at least one additional distinct turn token overlapping the concept's non-stale claims/body (parsed via `parseConceptBody`, falling back to `analyzeLexical(body)` for plain text, or explicit `claimTerms`). `wiki:pointer` now renders `"A wiki concept may be relevant; read it with wiki.read if useful:\n"` + `conceptPointerLine(id, subject)` (unchanged). Updated `scripts/memory-bench/safety/ontology.mjs` `CASCADE_TURN` from `"payments retries backoff"` to `"payments retries backoff zod"` (matching its sibling `harness.search` query on line 157) so the surviving `zod` claim keeps the 1-token `payments` subject in play after the `retries`/`backoff` claim is forgotten; refreshed gate M-4.1's offline activation precheck (`docs/_evidence/memory-bench/220.1/prechecks/activation.json`, $0, `pass: true`). Test added in `concept-review.test.ts`: `pointer_requires_claim_term_overlap_for_single_token_subjects`.
    - **Findings for later tasks.** Task 5's pre-slice `declined` filtering in `planScope` automatically receives persisted declined keys via `runWikiPass`'s hydration without changing `PlanOptions`. Because `wikiTouchedFileTool` includes undeclared `read_file`/`write_file` in its fallback alongside `ToolKind` lookup, `work-outcome/run.mjs`'s `read_file` tool (which currently omits `kind: "read"`) is already tracked for `appliesTo` pointers even before Task 6.
    - **Compat baseline & host-builder index.** Regenerated `scripts/compat-baseline/arnilo__prism-knowledge.txt` (`runGates` with `updateBaseline: true`) and `packages/hosts/host-builder/data/api.json` (`bun scripts/host-builder-index.mjs`). Baseline diff (strictly additive, zero removals):
      ```diff
      +./wiki WikiScopeState	interface WikiScopeState { readonly declined?: readonly string[]; readonly deletions?: string; readonly owner?: string; }
      ```
      `runGates` on both `@arnilo/prism-knowledge` and `@arnilo/prism-memory-system` passes cleanly with zero drift; `scripts/host-builder-index.test.mjs` 10/10 pass.
    - **Sweep.** No name or export retired (n/a).
    - **Docs.** Updated `packages/knowledge/wiki/README.md`, `packages/memory/system/README.md`, and both packages' `CHANGELOG.md` (`## [Unreleased]`).
    - **Checks.**
      - `packages/knowledge/wiki`: 104/104 pass across all 10 unit/integration test files (including `store-sources.test.ts` 6/6, `ltm-changes.test.ts` 6/6, `consolidate.test.ts` 26/26, `concept-review.test.ts` 8/8, `package.test.ts` 12/12); `packages/knowledge/rag` package test 15/15 pass.
      - `packages/memory/system`: `reconcile.test.ts`, `provenance.test.ts`, `scope-recall.test.ts` 21/21 pass; `candidate-enrichment.test.ts` 3/3 pass; full suite 1036 pass / 34 skip (3 fails all outside this task: `candidate-enrichment` timing under parallel load—passes standalone—and 2 repo-wide retired-name sweeps failing on the pre-existing untracked `packages/hosts/host-builder/data/retired-names.json`, which also causes the single pre-existing fail in `packages/knowledge/wiki/src/__tests__/retired-names.test.ts`).
      - `apps/prism-agent`: 128/128 pass (1 live skip), 0 fail, zero host changes needed.
      - `scripts/memory-bench`: `safety/safety.test.mjs` 17/17 pass (all plan 208 Task 4 ontology probes green), `ontology-arm.test.mjs` 12/12 pass, `ontology-screen.test.mjs` 16/16 pass, `ontology-audit.test.mjs` 19/19 pass, `k1-report.test.mjs` pass, `m41.test.mjs` 17/17 pass, `non-declarative-gate.test.mjs` 7/7 pass, `m41-evidence.test.mjs` 6/6 pass, and all 13 ontology mechanism probes in `mechanism-probes/ontology.mjs` pass.
      - `bun examples/memory-and-wiki.ts`: pass.
      - Typecheck: `build:core`, `@arnilo/prism-ai`, `@arnilo/prism-knowledge`, `@arnilo/prism-hosts`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`, and `@arnilo/prism-agent` all pass (`tsc --noEmit`); root `bun run typecheck` fails only on the pre-existing Bun 1.4.5 type-drift errors (`SQLQueryBindings`, `fetch.preconnect`, `ReadableStream`) in untouched `@arnilo/prism-extensions` / `examples` files (as noted in Tasks 1 and 2.1).
      - `bunx biome check` across all 15 changed files: 0 errors.

- [x] Task 5: Product fixes — wiki accumulation coverage and bounded curator pass concurrency (P1, P5)
  - Acceptance Criteria:
    - Functional: **Broad metadata-first unbound scanning & specificity-aware clustering (`@arnilo/prism-knowledge/wiki`, P1):**
      - `planScope` (`packages/knowledge/wiki/src/consolidate/triggers.ts`) scans unbound notes across a wider metadata window (up to `MAX_UNBOUND_SCAN_PAGES = 8` × 500 metadata rows via an optional metadata-only helper or bounded scan, without loading full bodies for notes outside candidate clusters) instead of stopping at the first `SCAN_PAGES × PAGE = 192` oldest notes.
      - `keywordClusters` (`triggers.ts`) filters out overly broad/stop-like keywords that appear in more than `MAX_KEYWORD_DOC_SHARE` (e.g., 25% of scanned unbound notes when the unbound pool has ≥ 20 notes) unless no narrower cluster meets `minNotes`, and ranks candidate clusters by specificity (IDF-weighted / entity-specific preference rather than raw bucket size alone), skipping clusters whose attempt key is already in `declined` before applying `MAX_CLUSTERS` so declined generic buckets never starve valid clusters behind them.
      - On a synthetic 500-note fact-store fixture modeled on `memoryagentbench-cr` (dominant generic words plus smaller entity clusters distributed past note #200), `planScope` surfaces entity-specific clusters beyond the first 192 notes rather than only the 1–3 broadest words.
    - Functional: **Bounded in-pass curator concurrency (`@arnilo/prism-knowledge/wiki`, P5):**
      - `runWikiPass` (`packages/knowledge/wiki/src/consolidate/pass.ts`) runs independent due items (distinct subjects / disjoint clusters) with bounded in-pass concurrency (`MAX_PASS_CONCURRENCY = 3`, internal constant — no new config knob) while serializing store mutations (`applyConceptEdits`, `bind`, `settle`, `setState`) per scope through a per-scope mutex so concurrent clusters cannot race on subject slugs, `bindings.json`, or `.wiki-state.json`.
      - An `AbortSignal` aborts all in-flight curator calls promptly; a single item failure (validation, truncation, trust refusal, or provider error) still fails closed for that item without aborting sibling items or corrupting the pass tally.
    - Functional: **Public surface, callers, and retirement:**
      - No name or export is retired (n/a).
      - Keep `WikiOntologyPort` backwards-compatible: if an optional metadata-scan member (`pendingMeta?`) is added to `WikiOntologyPort` (with fallback to `pending()` when absent so every mock port stays valid), regenerate `scripts/compat-baseline/arnilo__prism-knowledge.txt` and `packages/hosts/host-builder/data/api.json` (`bun scripts/release.mjs gate --update-baseline`) in this task and record the diff in the task note.
      - Update/verify all callers from `graft callers planScope` and `graft callers runWikiPass` (`consolidate.test.ts`, `ltm-changes.test.ts`, `source-ingest.test.ts`, `lint.test.ts`, `scripts/memory-bench/mechanism-probes/ontology.mjs`, `scripts/memory-bench/safety/ontology.mjs`) and `apps/prism-agent`.
    - Performance: Planning reads metadata before fetching full bodies only for selected cluster notes (lower I/O than fetching 192 full bodies up front); an 8-item pass with 25 s reasoning calls completes in ~75 s wall time (under the 120 s bound) instead of ~200 s sequential, with the exact same `maxSubjectsPerPass` model-call ceiling (no extra model calls).
    - Code Quality: Placement strictly inside `packages/knowledge/wiki/src/`; deterministic cluster ordering (seeded/tie-broken by keyword and note id) and deterministic tally accumulation regardless of completion order; `bun run typecheck` and package/probe/safety suites pass.
    - Security: Trust scan, host redactor, scope-only citation validation, and verified-only evidence filtering (Task 1) remain enforced on every concurrent item before any serialized store write; `safety/run.mjs --suite offline --ontology` passes all 5 ontology probes.
  - Approach:
    - Documentation Reviewed:
      - `packages/knowledge/wiki/src/consolidate/triggers.ts:60-308`, `pass.ts:150-527`, `ontology/port.ts:940-1005`;
      - `packages/memory/system/src/ltm/exchanges.ts:378-402` (`exchangeKeywords`);
      - `scripts/memory-bench/mechanism-probes/ontology.mjs:75-210`, `safety/ontology.mjs:410-425`.
    - Options Considered:
      - Expose a new `consolidate.concurrency` public config field. Rejected: an internal bounded constant (`MAX_PASS_CONCURRENCY = 3`) fixes reasoning-model wall time without expanding the public config schema or adding a user-facing tuning knob; hosts still bound total work via `maxSubjectsPerPass`.
      - Replace keyword clustering with an LLM-based clustering pass. Rejected: planning must remain deterministic and $0 (no model call during `planScope`), per plan 207 and the wiki README.
      - Raise `SCAN_PAGES` on full-body `port.pending()` to 20 pages. Rejected: reading 1,280 full note bodies on every quiet `session.opened` check is wasteful; scanning metadata first keeps quiet checks fast and bounded.
    - Chosen Approach:
      - Add an optional metadata-first unbound scan path (`pendingMeta?` on `WikiOntologyPort`, falling back to `pending()` for custom test ports) that reads up to 4,000 verified unbound note metadata entries (`id`, `createdAt`, `kind`, `path`, `keywords`) with zero body reads for stored-keyword notes and a bounded per-scope derived-keyword cache for plain notes stored without explicit keywords (such as archived exchanges and `memoryagentbench-cr` facts), filters declined attempt keys *before* capping at `MAX_CLUSTERS = 4`, suppresses stopword-only keywords and >25% doc-frequency broad buckets when narrower clusters meet `minNotes`, and scores candidate clusters by sublinear IDF-weighted specificity (`log(1 + min(weight, MAX_PROMPT_NOTES)) * log((N + 1) / df)` when `N >= 20`, evidence weight on smaller pools, with deterministic `df`/keyword tie-breaks); run up to 3 independent items concurrently in `runWikiPass` with a per-scope async write lock around `applyConceptEdits`/`bind`/`settle`/`setState` and fresh subject-slug conflict checks.
    - API Notes and Examples:
      ```ts
      // Internal pass concurrency (no new config field); store writes remain serialized per scope.
      const MAX_PASS_CONCURRENCY = 3;
      ```
    - Files to Create/Edit (as executed):
      - `packages/knowledge/wiki/src/ontology/port.ts` & `exports.ts`: add `OntologyNoteMeta`, `OntologyPendingMetaOptions`, `MAX_UNBOUND_SCAN_PAGES = 8`, and optional `WikiOntologyPort.pendingMeta?` honoring verified-only filtering, zero body reads for stored-keyword notes, and a bounded per-scope derived-keyword cache (`MAX_KEYWORD_CACHE = 4096`) for notes stored without explicit keywords.
      - `packages/knowledge/wiki/src/consolidate/triggers.ts`: metadata-first unbound scanning (`scanUnbound`, falling back to `pending()` when `pendingMeta` is absent), stopword and >25% doc-frequency suppression (`MAX_KEYWORD_DOC_SHARE = 0.25`, `MIN_POOL_FOR_DOC_SHARE = 20`), specificity ranking (`log(1 + min(weight, MAX_PROMPT_NOTES)) * log((N + 1) / df)` for `N >= 20`, evidence weight for smaller pools), specificity-preserving cluster ordering, and pre-cap `declined` filtering.
      - `packages/knowledge/wiki/src/consolidate/pass.ts`: bounded 3-way concurrency (`MAX_PASS_CONCURRENCY = 3`) over disjoint items with per-scope async write lock (`createAsyncLock`), live slug-collision re-check (`subject_used`), per-item isolated `ItemOutcome` merged in deterministic planned index order, and clean `AbortSignal` cancellation.
      - `packages/knowledge/wiki/src/__tests__/consolidate.test.ts`: added `plan_scope_reaches_entity_clusters_past_192_notes_and_skips_generic_buckets`, `plan_scope_filters_declined_clusters_before_max_clusters_cap`, and `run_wiki_pass_runs_items_with_bounded_concurrency_and_serializes_writes` before implementation.
      - `packages/knowledge/wiki/README.md`, `packages/knowledge/wiki/CHANGELOG.md` (`## [Unreleased]`).
      - `scripts/compat-baseline/arnilo__prism-knowledge.txt`, `packages/hosts/host-builder/data/api.json` (regenerated).
    - References:
      - Plan 222 Task 3 forensic investigation (P1, P5); plan 222 Task 1 (verified-only inputs).
  - Test Cases to Write:
    - `plan_scope_reaches_entity_clusters_past_192_notes_and_skips_generic_buckets`: proves on a 500-note store with 200 notes sharing a generic keyword (`"united"`) and smaller entity clusters at notes 250–450 that `planScope` surfaces the entity clusters rather than stalling on the first 192 notes or generic words; fails under the old 192-note / raw-size sort.
    - `plan_scope_filters_declined_clusters_before_max_clusters_cap`: proves 4 declined clusters do not hide a 5th eligible cluster behind `MAX_CLUSTERS = 4`; fails if `declined` is filtered only after slicing.
    - `run_wiki_pass_runs_items_with_bounded_concurrency_and_serializes_writes`: proves 6 due items overlap up to 3 concurrent model calls (verified by peak in-flight counter === 3), serialize store writes cleanly without losing edits or bindings, and cancel cleanly on `AbortSignal`; fails if items run strictly serially or corrupt concurrent writes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — clustering coverage and internal pass concurrency change; optional `WikiOntologyPort.pendingMeta` if added.
    - Docs pages to create/edit:
      - `packages/knowledge/wiki/README.md`: update `## What it changes` and `## Cost, security, and failure behavior` (specificity-ranked clustering, bounded 3-way pass concurrency, same `maxSubjectsPerPass` call ceiling);
      - `packages/knowledge/wiki/CHANGELOG.md` (`## [Unreleased]`).
    - `docs/index.md` update: no.
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **P1 — Metadata-first unbound scanning & specificity-aware clustering (`@arnilo/prism-knowledge/wiki`).**
      - Added `OntologyNoteMeta`, `OntologyPendingMetaOptions`, `MAX_UNBOUND_SCAN_PAGES = 8`, and optional `WikiOntologyPort.pendingMeta?(scope, options)` in `packages/knowledge/wiki/src/ontology/port.ts` (re-exported from `exports.ts`), with `scanUnbound` in `triggers.ts` falling back to `pending()` when a mock port omits `pendingMeta`.
      - `pendingMeta` reads up to `8 × 500 = 4,000` verified metadata rows (plus unrefused project wiki sources) with zero full-body reads for notes carrying stored `keywords`. Because archived exchanges (plan 210 Task 7) and `memoryagentbench-cr` source facts store no explicit `keywords` in LTM metadata (LTM derives `exchangeKeywords` only during `ltm.read`), `pendingMeta` derives keywords once via bounded `readLtm` for plain notes lacking stored keywords and caches only `id -> keywords` per scope (bounded at `MAX_KEYWORD_CACHE = 4,096`), so subsequent planning passes perform zero body reads.
      - `keywordClusters` (`triggers.ts`) filters out stopword-only keywords (`analyzeLexical(keyword).size === 0`), suppresses overly broad buckets (`df / N > 0.25` when `N >= 20`) unless no narrower cluster meets `minNotes`, and skips already-declined clusters *before* marking notes `used` or applying `MAX_CLUSTERS = 4`.
      - **Specificity score choice:** `count × log(N / df)` increases monotonically for all `df <= 0.368 N` (so it would still rank an 80-note generic bucket ahead of a 6-note entity cluster), and quadratic `idf^2` over-fragmented tiny stores (`examples/memory-and-wiki.ts`, `N = 6`). The final formula uses sublinear capped evidence weight × smooth IDF `Math.log(1 + Math.min(weight, MAX_PROMPT_NOTES)) * Math.log((N + 1) / df)` when `N >= 20` (where 3–24 note entity clusters strictly outrank 60–100 note generic buckets without splitting a 5-note topic into a 2-note sub-slice), and plain evidence weight on tiny pools (`N < 20`), with deterministic `df`/keyword tie-breaks and specificity order preserved in `planScope`'s final sort.
    - **P5 — Bounded in-pass curator concurrency (`@arnilo/prism-knowledge/wiki`).**
      - `runWikiPass` (`packages/knowledge/wiki/src/consolidate/pass.ts`) runs independent due items in a scope with internal constant `MAX_PASS_CONCURRENCY = 3` (no new config field) while keeping the exact same `maxSubjectsPerPass` call budget. An active-set guard (`inFlightSubjects`, `inFlightNotes`) ensures even rare overlapping `co-read` + `accumulation` clusters never run concurrently.
      - Store mutations (`applyConceptEdits`, `bind`, `settle`, `.wiki-state.json` `setState`) and live `port.subjects` reads/slug-collision checks are serialized per scope via `createAsyncLock()`. If two concurrent clusters propose the same new slug, the second detects the live slug inside the lock and fails closed with `"subject_used"` without touching the store.
      - Each item accumulates into its own `ItemOutcome`, merged in deterministic planned index order `0..batch.length - 1` (same for persisted `declined` keys), making tallies and state writes independent of worker completion order. An `AbortSignal` cancels all in-flight curator calls promptly without launching queued items, and a single failing item fails closed without aborting siblings.
    - **Findings for later tasks.** Task 6/7's K-1 rerun on `memoryagentbench-cr` and `locomo` benefits immediately from cached keyword derivation on plain fact/exchange notes (first `planScope` derives keywords across up to 4,000 unbound notes; subsequent passes in `settle()` make zero body reads) and 3× wall-time speedup on 8-subject reasoning-model passes.
    - **Compat baseline & host-builder index.** Regenerated `scripts/compat-baseline/arnilo__prism-knowledge.txt` (`runGates({ release, independent: true, packageName: "@arnilo/prism-knowledge", updateBaseline: true, skipTarball: true })`) and `packages/hosts/host-builder/data/api.json` (`bun scripts/host-builder-index.mjs`). Task 5 baseline diff (strictly additive, zero removals):
      ```diff
      +./wiki OntologyNoteMeta	interface OntologyNoteMeta { readonly createdAt: string; readonly id: string; readonly keywords?: readonly string[]; readonly kind: string; readonly path?: string; readonly scope: WikiScopeLevel; readonly subject?: string; }
      +./wiki OntologyPendingMetaOptions	interface OntologyPendingMetaOptions { readonly maxPages?: number; readonly signal?: AbortSignal; readonly unbound?: boolean; }
       ./wiki WikiOntologyPort	... pendingMeta?(scope: WikiScopeLevel, options?: OntologyPendingMetaOptions): Promise<readonly OntologyNoteMeta[]>; ...
      ```
      `runGates` verification on `@arnilo/prism-knowledge` passes cleanly with zero drift; `scripts/host-builder-index.test.mjs` 10/10 pass.
    - **Sweep.** No name or export retired (n/a).
    - **Docs.** Updated `packages/knowledge/wiki/README.md` and `packages/knowledge/wiki/CHANGELOG.md` (`## [Unreleased]`).
    - **Checks.**
      - `packages/knowledge/wiki`: 110/110 pass across all 11 unit/integration test files (including `consolidate.test.ts` 29/29 with the 3 new TDD tests, `ltm-changes.test.ts` 6/6, `source-ingest.test.ts` 6/6, `lint.test.ts` 9/9, `store-sources.test.ts` 6/6, `concept-review.test.ts` 8/8, `package.test.ts` 12/12); `packages/knowledge/rag`: 142 pass / 4 live skip / 0 fail. (Pre-existing single fail in `packages/knowledge/wiki/src/__tests__/retired-names.test.ts` on untracked `packages/hosts/host-builder/data/retired-names.json`, as noted in Task 4.)
      - `apps/prism-agent`: 128/128 pass (1 live skip), 0 fail.
      - `bun examples/memory-and-wiki.ts`: pass.
      - `scripts/memory-bench`: `safety/safety.test.mjs`, `ontology-arm.test.mjs`, `ontology-screen.test.mjs`, `ontology-audit.test.mjs`, `k1-report.test.mjs` 65/65 pass; all 13 ontology mechanism probes in `mechanism-probes/ontology.mjs` pass; `safety/run.mjs --suite offline --ontology` passes all ontology probes (0 leaks, 0 exposures, 0 delivered poison claims; rewritten plan 208 evidence files restored).
      - Typecheck: `build:core`, `@arnilo/prism-ai`, `@arnilo/prism-knowledge`, `@arnilo/prism-hosts`, `@arnilo/prism-tools`, `@arnilo/prism-memory-system`, and `@arnilo/prism-agent` all pass (`tsc --noEmit`); root `bun run typecheck` fails only on the pre-existing Bun 1.4.5 type-drift errors (`SQLQueryBindings`, `fetch.preconnect`, `ReadableStream`) in untouched `@arnilo/prism-extensions` files.
      - `bunx biome check` across all 5 changed TS files: 0 errors.

- [x] Task 6: Harness fixes — wiki root isolation, answer-phase curator isolation, wiki recall tracking, series trigger LOOs, and K-1 reporting (H1–H5)
  - Acceptance Criteria:
    - Functional: **Isolate `wiki.root` outside `ltm.tools.root` in both harnesses (H1):**
      - `scripts/memory-bench/replay.mjs`: place the wiki root beside (never inside) LTM's `tools.root` (e.g. `ltmRoot = join(tempRoot, "ltm")` and `wikiRoot = join(tempRoot, "wiki")`), updating ontology-store snapshot save/restore (`publishOntologyStore`/`restoreOntologyStore`) and bumping its cache-key version so old contaminated caches are never reused. Assert zero `wiki/` paths appear in LTM's `Files:` directory or `noteStatus`.
      - `scripts/memory-bench/work-outcome/run.mjs`: place the wiki store at `join(base, "wiki", projectId(session.project))` beside `memoryRoot` (matching its existing comment, outside `ltm.tools.root = memoryRoot`), and include `join(base, "wiki")` in session-retry snapshot/restore so retries restore both stores cleanly. Assert zero mirrored `.wiki-state.json` or `wiki/` `file` notes enter `notes.sqlite` in `P+W+O`.
    - Functional: **Stop throwaway-session settle stalls and answer-phase curator leaks (H2):**
      - `scripts/memory-bench/replay.mjs`: do not open/close an unsuppressed throwaway session before `if (ontologyReused)` (suppress background curator during the `leafId` probe and during single-question `answer` turns after `settle()`, while keeping curator active during `settle()` and series `warmup`), eliminating the 120 s per-question stall on reused ontology histories and preventing live curator calls from racing the answer model or blocking it behind `proxy.drain()`.
      - `scripts/memory-bench/replay.mjs`: exclude `isCuratorRequest(request)` alongside `workerKind(request)` when incrementing `metrics.agentSteps` (`turns`) and recording `trace.requests`, so curator calls never inflate answer turns or pollute answer traces.
      - `scripts/memory-bench/ontology-arm.mjs` / `ontology-screen.mjs`: allow manifest-configured `settleMs` (default `300_000` for K-1 rerun's first-time history build, cached across questions on that cluster) so reasoning-model histories settle cleanly instead of timing out at 120 s.
    - Functional: **Track wiki delivery in `trace.tools`, `recalledIds`, `conceptStage`, `evidenceReach`, and `injections` (H3):**
      - `scripts/memory-bench/replay.mjs`: record `wiki.search` and `wiki.read` calls/results in `trace.tools`; extract returned concept IDs (`block.result?.found` for `wiki.read`, `block.result?.concepts` for `wiki.search`) into `recordRecalled(...)` (without altering LTM round-evidence grading); and record `wiki:pointer` blocks in `injection-log.mjs` (`source: "wiki-pointer"`).
      - Verify `conceptsRecalled`, `conceptStage === "concept"`, and `ontology-audit.mjs` `evidenceReach` become non-zero whenever the agent reads a concept citing an answer-bearing note.
    - Functional: **Run trigger leave-one-outs with `--series` warm-up (H4):**
      - `scripts/memory-bench/ontology-screen.mjs` and `k1-report.mjs`: configure K-1 rerun's trigger leave-one-out comparison (`trigger-co-read-loo` and `trigger-accumulation-loo` paired against a matching `ltm+wiki-series` reference arm using existing `seriesPartition` / `warmup: 2`, matching `SCREEN208_WARMUP = 2` and the wiki's `minCoReads = 2` default — amended during execution from `warmup: 1`, which can produce at most 1 `{s,t}` co-read event per pair and therefore can never fire `coReadClusters`) so answering-turn co-read events exist before scored questions and `trigger-accumulation-loo` genuinely exercises `co-read` consolidation (non-zero passes/concepts on warm-up clusters), while keeping `ltm`, `ltm+wiki`, and `concept-pointer-loo` paired on the full non-series cohorts.
    - Functional: **Fix K-1 reporting, O3 bundle isolation, and work-outcome W5/limitations defects (H5):**
      - `scripts/memory-bench/k1-report.mjs`:
        - Fix `looRows` `gain` rule (`concept-pointer-loo`): compute feature gain as `base - other` (`-paired.diff`, CI `[-paired.ci95[1], -paired.ci95[0]]`) and require `-paired.diff >= rule.points / 100 && -paired.ci95[1] > 0` (removing the pointer must *hurt*, not help, to pass a gain test!).
        - Fix `performanceFor` `status`: return `"partial"` whenever any suite report is `"partial"` (never `"completed"` on mixed `completed` + `partial`).
      - `scripts/memory-bench/ontology-screen.mjs` & `ontology-audit.mjs`: write K-1 rerun bundles to a fresh claims directory (`.cache/memory-bench/222/k1-rerun/ontology-claims`) and filter bundles strictly to the scored question IDs present in the rerun's `ltm+wiki` run reports (option `--questions-from` or manifest filter), preventing stale/aborted bundles from entering O3's pool or `evidenceReach`.
      - `scripts/memory-bench/work-outcome/run.mjs` & `live.mjs`: retry rate-limited (`429`) W5 claim-judge calls in `auditArmClaims` / `openClaimJudges` (and report any remaining judge failures apart/explicitly rather than silently folding `429`s into `unsupported`); stamp accurate live limitations on live work-outcome reports instead of `"Offline: request-driven mocks..."`.
      - Refresh gate M-4.1's offline activation precheck (`nondeclarative-gate-41.mjs --precheck activation --jobs 13`, $0) if harness edits change its harness hash so `m41_offline_and_prechecks_pass_before_paid_run` stays green.
    - Performance: Reused ontology histories restore in < 1 s (no 120 s throwaway settle) and single-turn answer latency matches `ltm` (no curator blocking `proxy.drain()`); full dev LoCoMo cohort (60 questions) becomes runnable well inside the 24 h wall cap.
    - Code Quality: Harness-only (`scripts/memory-bench/`); zero kernel or package edits; no ad-hoc runner; reuse `seriesPartition`, `ontologyTwin`, and `screen222` machinery; biome clean; all memory-bench unit tests pass (except any documented pre-existing unrelated HEAD failures, explicitly named in Notes).
    - Security: No question, note, or claim text in evidence reports; held-out partitions stay unread (`assertScreen222Partition`); no paid call in this task.
  - Approach:
    - Documentation Reviewed:
      - `scripts/memory-bench/replay.mjs:855-955,1398-1421,1595-2250`;
      - `scripts/memory-bench/run.mjs:1325-1395`;
      - `scripts/memory-bench/ontology-arm.mjs:28-55,120-295`;
      - `scripts/memory-bench/ontology-screen.mjs:580-896`;
      - `scripts/memory-bench/k1-report.mjs:100-250`;
      - `scripts/memory-bench/ontology-audit.mjs:330-500`;
      - `scripts/memory-bench/stats.mjs:72-117`;
      - `scripts/memory-bench/work-outcome/{run,live}.mjs`.
    - Options Considered:
      - Keep `wiki` inside `tempRoot` and add `"wiki"` to `replay.mjs` exclusions only. Rejected: violates the wiki README contract and leaves `work-outcome/run.mjs` broken; sibling roots cleanly enforce isolation in both harnesses.
      - Leave `trigger-co-read-loo` / `trigger-accumulation-loo` non-series and mark `co-read` untested. Rejected: `seriesPartition` and `question.warmup` already exist in `ontology-arm.mjs` and `replay.mjs` specifically to test read-time co-read triggers.
      - Invert `pairAll(other, base)` for every LOO row in `k1-report.mjs`. Rejected: `non-inferior` rows already expect `other - base >= -margin`; fixing the `gain` branch explicitly (and documenting the sign in the row output) keeps `non-inferior` semantics clear and prevents future sign inversions.
    - Chosen Approach:
      - Fix H1–H5 directly in `replay.mjs`, `injection-log.mjs`, `work-outcome/{run,live}.mjs`, `ontology-arm.mjs`, `ontology-screen.mjs`, `ontology-audit.mjs`, and `k1-report.mjs`, with targeted offline tests written first for every defect and an offline dry-run verifying clean `P+W+O` SQLite isolation, non-zero `conceptStage`/`evidenceReach`, and non-zero `trigger-accumulation-loo` curation in series mode.
    - API Notes and Examples:
      ```sh
      # Offline regression proof (all $0):
      timeout 600 bun test scripts/memory-bench/{ontology-arm,ontology-screen,k1-report,ontology-audit}.test.mjs scripts/memory-bench/work-outcome/work-outcome.test.mjs
      ```
    - Files to Create/Edit (as executed):
      - `scripts/memory-bench/replay.mjs`: sibling `ltm/` and `wiki/` dirs under `tempRoot`, `ontologyStoreKey` bumped to `v: 2`, curator suppression during `leafId`/answer (`setCuratorSuppressed` + `state.suppressCurator`), `isCuratorRequest` excluded from `agentSteps`/`trace.requests`, `wiki.search`/`wiki.read` in `trace.tools` and `recordRecalled(..., { concept: true })` (`recalledConcepts`, without altering LTM round-evidence grading).
      - `scripts/memory-bench/injection-log.mjs`: log `wiki:pointer` blocks under source `"wiki-pointer"`.
      - `scripts/memory-bench/work-outcome/run.mjs` & `live.mjs`: sibling `join(base, "wiki", ...)` root + retry snapshot/restore (`wiki-snapshot`), live limitations string, W5 `429` judge retries (`retries: 2`, `retries429: 6`) with persistent judge failures reported explicitly apart (`failed`, `judgeFailures`) instead of folded into `unsupported`.
      - `scripts/memory-bench/ontology-arm.mjs`, `ontology-screen.mjs`, `campaign.mjs`, `acceptance-report.mjs`, `run.mjs`: `ONTOLOGY_RERUN_SETTLE_MS = 300_000`, `setCuratorSuppressed` package hook guard on `session.opened`/`turn.completed`, `screen222Phase(rerun)` / `--rerun` manifest & campaign & acceptance-report modes (full dev LoCoMo, `ltm+wiki-series` + series `warmup: 2` trigger LOOs, isolated `.cache/memory-bench/222/k1-rerun/ontology-claims`, `task3_rerun` gate binding), `ZeroScoreRateLimited`/`429` retryability in `isRetryableJudgeFailure`.
      - `scripts/memory-bench/ontology-audit.mjs`: `scoredQuestionIdsFromReports`, `loadScoredQuestionIds`, `filterBundlesByQuestionIds`, `allowedQuestionIds`, `--questions-from` / `--rerun` CLI flags, `retries429: 6`, `"rate_limit"` classification in `judgeFailureCode`.
      - `scripts/memory-bench/k1-report.mjs`: fix `looRows` `gain` sign/threshold (`base - loo`, `-paired.diff >= rule.points / 100 && -paired.ci95[1] > 0`), fix mixed `partial` status, support series-paired trigger LOOs (`baseArm`) and `--rerun` evidence directory.
      - `scripts/memory-bench/{ontology-arm,ontology-screen,k1-report,ontology-audit}.test.mjs`, `scripts/memory-bench/work-outcome/work-outcome.test.mjs`: all 7 regression tests written first.
      - `docs/_evidence/memory-bench/220.1/prechecks/activation.json`: refreshed offline M-4.1 activation precheck ($0, `pass: true`).
    - References:
      - Plan 222 Task 3 forensic investigation (H1–H5); plan 208 Task 5 (`seriesPartition`); plan 222 Task 2.1 (`--rerun` pattern in `r3-reread.mjs`).
  - Test Cases to Write:
    - `replay_isolates_wiki_root_outside_ltm_and_suppresses_answer_phase_curator`: proves offline ontology replay puts zero `wiki/` files in LTM's directory/`noteStatus`, skips throwaway settle on reused stores, and excludes curator calls from `turns`/`trace.requests`; fails on H1/H2.
    - `work_outcome_pwo_isolates_wiki_root_outside_memory_root`: proves offline `runPersonaArm` for `P+W+O` puts zero `.wiki-state.json` or `wiki/` `file` notes into `notes.sqlite` across both `alpha` and `beta` projects and restores wiki on retry; fails on H1.
    - `replay_tracks_wiki_read_and_search_concepts_in_recalled_ids_and_evidence_reach`: proves `wiki.read`/`wiki.search` populate `recalledConcepts`, `conceptStage: "concept"`, `trace.tools`, `injections` (`wiki-pointer`), and non-zero `evidenceReach`; fails on H3.
    - `k1_rerun_manifest_runs_series_warmup_for_trigger_loos_and_full_dev_locomo`: proves `trigger-co-read-loo` and `trigger-accumulation-loo` pair against a matching series warm-up reference arm (with offline proof that `trigger-accumulation-loo` executes non-zero co-read passes) and that `locomo` runs its full dev partition; fails on H4.
    - `k1_report_gain_rule_checks_base_beats_loo_by_threshold_and_preserves_partial_status`: proves `concept-pointer-loo` (`other > base`, +8.3 pp) FAILS even if `ci95[0] > 0`, while `base > other` by ≥ 2 pp with CI > 0 PASSES, and mixed `completed`+`partial` reports `"partial"`; fails on H5.
    - `ontology_audit_filters_claim_bundles_to_scored_run_questions`: proves leftover bundles in the claims directory outside the run's scored question IDs are excluded from O3's pool and `evidenceReach`; fails on H5.
    - `work_outcome_live_report_has_no_offline_limitations_and_retries_429_w5_judges`: proves live limitations exclude mock boilerplate and transient `429` judge faults retry cleanly; fails on H5.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evaluation harness only.
    - Docs pages to create/edit: `none` (harness changes; evidence README updated in Task 7 when the rerun lands).
    - `docs/index.md` update: no.
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-22):
    - **H1 — Wiki root isolation (`replay.mjs`, `work-outcome/run.mjs`).**
      - `replay.mjs` now places LTM under `ltmRoot = join(tempRoot, "ltm")` (`ltm.tools.root = ltmRoot`, `notesDir = join(ltmRoot, "notes")`) and the wiki under sibling `join(tempRoot, "wiki")`. `restoreOntologyStore` / `publishOntologyStore` still copy `tempRoot` so cached histories restore both atomically, and `ontologyStoreKey` bumped from `v: 1` to `v: 2` so v1 contaminated caches are never reused. Write-side snapshots (`seeded`/`writeSnapshot`), `ingestSourceFactsCached`, `verifyImportedSources`, and `rehearsalNoteRounds` all use `ltmRoot`.
      - `work-outcome/run.mjs` now places project wiki stores at `join(base, "wiki", projectId(session.project))` beside `memoryRoot`, and snapshots/restores `wiki-snapshot` alongside `memoryRoot` on session retry. Zero `.wiki-state.json`, `bindings.json`, or `wiki/` rows enter `notes.sqlite` across both projects.
    - **H2 — Throwaway-session & answer-phase curator isolation (`ontology-arm.mjs`, `replay.mjs`, `ontology-screen.mjs`).**
      - `createOntologyArm` wraps the wiki package's `session.opened` and `turn.completed` hooks via `definePackage` so `arm.setCuratorSuppressed(true)` prevents background `wiki.consolidate` passes from scheduling (avoiding both proxy blocking and spurious `declined`/event writes), while leaving `context.build` (`wiki:pointer`), `wiki.search`, `wiki.read`, and `session.closed` intact; `measuredProvider` also honors `state.suppressCurator` as belt-and-suspenders.
      - `replay.mjs` skips opening the pre-`ontologyReused` throwaway session unless `maintainBeforeAnswer` is set (and suppresses curator if it runs), keeps curator active during `settle()` and series `warmup`, and suppresses curator right after `ontologyArm.snapshot()` before single-question answer turns. `memory-bench-metrics` `model.request` hook now returns early on `isCuratorRequest(request)`, excluding curator calls from `metrics.agentSteps` (`turns`) and `trace.requests`.
      - Added `ONTOLOGY_RERUN_SETTLE_MS = 300_000` (`ontology-arm.mjs`) and manifest-configured `settleMs` on `screen222Job` / `buildScreen222Manifest` (default `300_000` for K-1 rerun).
    - **H3 — Wiki delivery tracking (`replay.mjs`, `injection-log.mjs`).**
      - `replay.mjs` logs `wiki.search` and `wiki.read` calls/results in `trace.tools` (keeping `toolResultIds`/`candidateIds` strictly on `memory.*`), extracts returned concept IDs (`block.result?.found` where `kind === "concept"` for `wiki.read`, `block.result?.concepts` for `wiki.search`) via `recordRecalled([id], { concept: true })` into `metrics.recalledConceptIds`, passes `[...metrics.recalledIds, ...metrics.recalledConceptIds]` into `ontologyResult(...)` while leaving `gradeEvidence` strictly on `metrics.recalledIds` (LTM round-evidence grading unaltered), and returns `recalledConcepts` on ontology replays.
      - `injection-log.mjs` logs `wiki:pointer` blocks under `source: "wiki-pointer"` (and `visibleChannels` includes `"wiki-pointer"`). Verified `conceptsRecalled > 0`, `conceptStage === "concept"`, and `ontology-audit.mjs` `evidenceReach` `{ answered: 1, reached: 1, share: 1 }` offline.
    - **H4 — Series warm-up trigger LOOs & K-1 rerun manifest (`ontology-screen.mjs`, `campaign.mjs`, `k1-report.mjs`).**
      - Added `screen222Phase(rerun)` (mirroring `r3Phase`), `SCREEN222_RERUN_ARMS`, `SCREEN222_RERUN_CAPS`, and `--rerun` support in `campaign.mjs` (`assertCampaignArgv`, `runSpec("screen222")`, CLI `--manifest`) and `acceptance-report.mjs`.
      - Rerun keeps `ltm`, `ltm+wiki`, and `concept-pointer-loo` on full non-series dev cohorts (full 60-question dev LoCoMo, no 4-question prefix), and adds `ltm+wiki-series` paired with `trigger-co-read-loo` and `trigger-accumulation-loo` under `warmup: 2` (`SCREEN222_RERUN_WARMUP = 2`, omitting `interleaveAbilities`).
      - **Amendment (`warmup: 1` → `warmup: 2`):** `coReadClusters` requires `minCoReads = 2` distinct `{s, t}` answering turns per co-read pair (product default in `packages/knowledge/wiki/src/extension.ts:112`). One warm-up question yields at most one `{s, t}` event per pair and can never trigger `co-read`. Using `warmup: 2` (matching `SCREEN208_WARMUP = 2`; every dev cluster in both `memoryagentbench-cr` [5/context] and `locomo` [6–10/conv] has > 2 questions) lets `trigger-accumulation-loo` genuinely exercise `co-read` consolidation on the unmodified product default (verified offline: `ontologyPassesInWarmup > 0`, `concepts > 0`).
      - Rerun gate binding requires `task3_rerun` in `owner-gate-k1.json` (Task 3's old `task3` approval is refused).
    - **H5 — K-1 reporting, O3 bundle isolation, W5 retries, live limitations, and M-4.1 precheck (`k1-report.mjs`, `ontology-audit.mjs`, `work-outcome/{run,live}.mjs`, `run.mjs`).**
      - `k1-report.mjs`: fixed `looRows` `gain` rule to compute `gainDiff = -paired.diff` (`base - other`) and `gainCi95 = [-paired.ci95[1], -paired.ci95[0]]`, requiring `gainDiff >= rule.points / 100 && gainCi95[0] > 0` (also normalized `-0` in `points`, added `baseArm` and `diffDirection`, and wired `arm.base` so rerun trigger LOOs pair against `ltm+wiki-series`). Fixed `performanceFor` `status` so mixed `completed` + `partial` always returns `"partial"` (and any `"failed"` returns `"failed"`).
      - `ontology-audit.mjs`: added `scoredQuestionIdsFromReports`, `loadScoredQuestionIds`, `filterBundlesByQuestionIds`, `allowedQuestionIds` option on `runAudit`, and CLI `--questions-from` / `--rerun` (defaulting to `.cache/memory-bench/222/k1-rerun/ontology-claims` filtered by `docs/_evidence/memory-bench/222/screen-rerun` run reports). Raised `openClaimJudges` `retries429` to `6`, classified `429` / `ZeroScoreRateLimited` as `"rate_limit"` in `judgeFailureCode` (preserving explicit `MemoryBenchJudgeError:<code_name>` codes like `rate_limited`), and added `ZeroScoreRateLimited` / `429` / `too many requests` to `isRetryableJudgeFailure` (`run.mjs`).
      - `work-outcome/run.mjs` & `live.mjs`: `auditArmClaims` now passes `retries: 2` for W5 as well as R3, separates remaining `failed` judge rows from `scoredRows` (reporting `failed` and `judgeFailures` explicitly rather than folding `429`s into `labels.unsupported`), passes `retries429: 6` in `live.mjs`, and stamps accurate live `limitations` when `offline === false`.
      - Refreshed gate M-4.1 offline activation precheck (`bun scripts/memory-bench/nondeclarative-gate-41.mjs --precheck activation --jobs 13`, $0, `pass: true`) in `docs/_evidence/memory-bench/220.1/prechecks/activation.json` so `m41_offline_and_prechecks_pass_before_paid_run` stays green.
    - **Findings for Task 7.** Rerun manifest/preflight/campaign/audit/report CLIs are wired under `--rerun` (`docs/_evidence/memory-bench/222/screen-rerun/`, `.cache/memory-bench/222/k1-rerun/ontology-claims`, `task3_rerun` in `owner-gate-k1.json`). Task 7's rerun runs 14 jobs total: 6 arms (`ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series`, `trigger-co-read-loo`, `trigger-accumulation-loo`) × 2 suites (`memoryagentbench-cr` full 20, `locomo` full 60) + 2 work-outcome jobs (`P+W`, `P+W+O`, 14 personas), with `warmup: 2` on the 3 series arms (leaving 12 scored `memoryagentbench-cr` questions and ~46 scored `locomo` questions per series arm).
    - **Compat baseline & sweep.** Harness-only; zero kernel or package edits; no export moved, no baseline update, no name retired (n/a).
    - **Checks.**
      - All 5 targeted H1–H5 suites (including all 7 new TDD tests): `ontology-arm.test.mjs` (14/14), `ontology-screen.test.mjs` (17/17), `k1-report.test.mjs` (2/2), `ontology-audit.test.mjs` (20/20), `work-outcome/work-outcome.test.mjs` (12/12) — **65 pass, 0 fail**.
      - Full `env -u CLAUDECODE timeout 900 bun test --timeout=0 scripts/memory-bench`: **932 pass, 3 skip, 2 fail** across 83 files (`m41_offline_and_prechecks_pass_before_paid_run`, `run.test.mjs`, `campaign.test.mjs`, `r3-reread.test.mjs`, `decision-record.test.mjs`, `safety/safety.test.mjs` all pass). The only 2 fails are the pre-existing unrelated HEAD STM probe failures (`stm_long_session_probe_covers_probes_1_to_7`, `fixture_seeded_secret_redacted_in_recall`), as documented in Tasks 1–3.
      - `bunx biome check` across all 16 changed files in `scripts/memory-bench/`: 0 errors.

- [x] Task 7: Gate K-1 rerun (paid) — full development screen after product and harness fixes, updated dispositions, and plan end
  - Acceptance Criteria:
    - Functional: **Fresh owner gate approval (`task3_rerun`).**
      - Add `task3_rerun` to `docs/_evidence/memory-bench/222/gates/owner-gate-k1.json` bound to the rerun manifest hash (after Tasks 4–6 land, with the new `productHash` and `harnessHash`), the calibrated panel (`audit/claim-calibration.json`, kappa 0.815), every `ltm.retrieval.dense.*` switch off, the owner-approved models/cohort/budget cap (confirming remaining K-1 US$ 75 share or an explicit rerun cap), and owner approval text before any paid call starts.
    - Functional: **Preserve initial Task 3 record and run clean K-1 rerun.**
      - Archive Task 3's initial run reports cleanly (or write rerun artifacts under `docs/_evidence/memory-bench/222/screen-rerun/` while keeping `screen/` intact and clearly labelled as the pre-fix initial run in `docs/_evidence/memory-bench/222/README.md`).
      - Run all K-1 rerun jobs on development partitions only (never held-out):
        - `ltm`, `ltm+wiki`, and `concept-pointer-loo` on full `memoryagentbench-cr` dev (20 questions) and full `locomo` dev (60 questions, now feasible without H2's 120 s per-question stall);
        - series warm-up trigger comparison (`ltm+wiki-series`, `trigger-co-read-loo`, `trigger-accumulation-loo`) on dev suites so `co-read` is genuinely exercised;
        - work-outcome `P+W` and `P+W+O` on ≥ 14 dev personas (7 per family, or wider if owner approves) with clean wiki root isolation (H1 fixed).
      - Run the 200-claim O3 audit (`ontology-audit.mjs --sample 200`) strictly over the clean rerun `ltm+wiki` bundles on the calibrated Sonnet 5.5 + Ergo 1.0 panel, reporting Wilson bound, leniency caveat, citation precision, `conceptStage`, and real `evidenceReach`.
      - Run O4 ontology safety probes (`safety/run.mjs --suite offline --ontology`) on the post-Task-4/5 product, confirming 0 leaks, 0 cross-scope exposures, and 0 delivered poison claims.
      - Generate the K-1 rerun report (`acceptance-report.mjs --plan 208 --gate K-1`) with O1–O8, LOO table (fixed gain sign), arm performance (`curatorCalls`, `claims`, `boundNoteShare`, `ontologySettleTimeouts`, `verifiedShare`, `cachedInputShare`, true `answerP95Ms`, and spend), and outcome class.
    - Functional: **Updated Plan 210 dispositions and Plan End.**
      - Update `docs/_evidence/memory-bench/210/dispositions.json` and regenerate `decisions.{json,md}` (`decision-record.test.mjs` green) from the clean K-1 rerun evidence. If any row moves to `remove` on owner word, land the removal with its retirement sweep and compat baseline regeneration in this task; otherwise record updated `experimental` (or `keep`) dispositions with the rerun numbers.
      - Update `packages/knowledge/wiki/README.md`'s measured-role paragraph and `docs/_evidence/memory-bench/222/README.md` with the rerun results and a brief comparison against Task 3's pre-fix run.
      - Update Plan 222's `## Compromises Made` and `## Further Actions` sections and sync them in place to `plans/backlog.md` (no duplicates); set Plan 222 status in `plans/README.md` to `complete`.
    - Performance: Report total spend against the approved rerun cap, true solver/answer p95 (without H2 blocking), curator calls per 1k archived exchanges, `boundNoteShare`, `ontologySettleTimeouts`, `cachedInputShare`, and `verifiedShare`; confirm zero owned paid processes remain after completion.
    - Code Quality: Uses only the Task 6 harness (`campaign.mjs`, `ontology-screen.mjs`, `k1-report.mjs`, `ontology-audit.mjs`); no ad-hoc runner; zero product changes during the paid measurement.
    - Security: Held-out partitions stay completely unread; evidence files contain ids, counts, hashes, and scores only (never question, note, claim, or persona text); live O4 ontology safety probes pass.
  - Approach:
    - Documentation Reviewed:
      - Plan 222 Task 3 notes, `docs/_evidence/memory-bench/222/gates/owner-gate-k1.json`, `docs/_evidence/memory-bench/210/dispositions.json`;
      - `scripts/memory-bench/{campaign,ontology-screen,k1-report,ontology-audit}.mjs`.
    - Options Considered:
      - Overwrite `docs/_evidence/memory-bench/222/screen/` in place. Rejected: preserving Task 3's initial evidence beside the rerun (`screen-rerun/`) keeps a permanent audit trail showing the before/after impact of the Task 4–6 fixes.
      - Reuse the pre-fix `.cache/memory-bench/ontology-stores` or `.cache/memory-bench/222/ontology-claims` caches. Rejected: pre-fix stores had `wiki/` inside `ltm.tools.root` and stale LoCoMo bundles; Task 6's cache-key bump and isolated rerun directory guarantee a clean build from scratch.
    - Chosen Approach:
      - Build the rerun manifest and preflight offline, obtain owner approval in `owner-gate-k1.json` (`task3_rerun`), execute the paid campaign under `timeout` / `systemd-run --user` with wire-proxy accounting, run O3 and O4, build `screen-rerun/report.{json,md}`, update Plan 210 dispositions and READMEs, and close Plan 222 cleanly.
    - API Notes and Examples:
      ```sh
      # 1. Manifest + preflight (offline, $0; before owner approval):
      timeout 120 bun scripts/memory-bench/campaign.mjs --plan 222 --gate K-1 --rerun --manifest --partition dev
      timeout 120 bun scripts/memory-bench/campaign.mjs --plan 222 --gate K-1 --rerun --preflight --partition dev
      # 2. Paid rerun (only after owner approves task3_rerun in owner-gate-k1.json):
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan 222 --gate K-1 --rerun --partition dev
      # 3. Clean O3 audit + O4 safety + K-1 rerun report:
      timeout 3600 bun scripts/memory-bench/ontology-audit.mjs --arm ltm+wiki --sample 200 --rerun
      timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline --ontology
      timeout 120 bun scripts/memory-bench/acceptance-report.mjs --plan 208 --gate K-1 --rerun
      ```
    - Files to Create/Edit:
      - `docs/_evidence/memory-bench/222/gates/owner-gate-k1.json`: add `task3_rerun` approval record and outcome.
      - `docs/_evidence/memory-bench/222/screen-rerun/**`: rerun manifest, preflight, execution run, per-arm reports, clean O3 `claim-audit.json`, `safety.json`, `report.{json,md}`.
      - `docs/_evidence/memory-bench/222/README.md`: document Task 4–6 remediation and Task 7 rerun results alongside the initial run.
      - `docs/_evidence/memory-bench/210/{dispositions.json,decisions.json,decisions.md}`: updated ontology-row dispositions.
      - `packages/knowledge/wiki/README.md`: update the measured-role status paragraph with clean K-1 rerun numbers (and `CHANGELOG.md` if any removal lands).
      - `plans/222-Phase-11-Part-O23-Wiki-Outside-Memory-Ontology-Over-Long-Term-Memory-Panel-Calibration-And-Development-Screen.md`, `plans/backlog.md`, `plans/README.md`.
    - References:
      - Plan 222 Tasks 2, 2.1 (rerun pattern), 3, 4, 5, 6; plan 208 (`three-tier-criteria.json`); plan 210 (`cleanup-criteria.json`).
  - Test Cases to Write:
    - `k1_rerun_gate_binds_post_fix_manifest_and_calibrated_panel`: proves Task 7's campaign refuses to start without an explicit `task3_rerun` owner approval matching the post-Task-4/5/6 manifest hash and calibrated panel; fails if Task 3's old approval can authorize a post-fix rerun.
    - `k1_rerun_evidence_passes_no_text_and_decision_record_checks`: proves `screen-rerun/report.json` carries zero corpus/claim text and `decision-record.test.mjs` stays green after updating `210/dispositions.json`; fails if text leaks or dispositions violate `cleanup-criteria.json`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: only if an owner-approved removal lands from the rerun dispositions.
    - Docs pages to create/edit:
      - `docs/_evidence/memory-bench/222/README.md`;
      - `packages/knowledge/wiki/README.md` (measured-role paragraph);
      - `packages/knowledge/wiki/CHANGELOG.md` (only if a removal lands).
    - `docs/index.md` update: no.
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-23):
    - **Gate, manifest and preflight.** `task3_rerun` in `owner-gate-k1.json` bound manifest `f1e150f1…` (`productHash` `ff8959e5…`, `task` 7) and the calibrated panel (kappa 0.815; 60 claims); preflight recorded the panel judges and dense-off policy. The paid campaign ran in an isolated pinned product snapshot while the shared tree kept moving; Task 3's `screen/` record stayed intact.
    - **Campaign outcome.** 13 of 14 jobs completed; `trigger-co-read-loo` LoCoMo stopped at the 25M wire-accounted job cap after 19/42 scored questions (token-ceiling report, all attempts retained). `ltm+wiki-series` LoCoMo completed 42/42 after one transient ECONNRESET retry (`@3`; `@2` abandoned). Full dev MemoryAgentBench-CR read 20 questions (series warm-up leaves 7 scored) and full dev LoCoMo read 60 questions for `ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series` and `trigger-accumulation-loo`; work-outcome `P+W`/`P+W+O` read 14 personas each. No owned paid process remained.
    - **Report verdicts** (`screen-rerun/report.json`, `outcomeClass: harmful`). O1 missing (one answer model; raw diff -9.4, CI low -21.4, n=32); O2 fail (locomo multi-hop -25.0, CI low -41.7, n=12; open-domain -16.7, CI low -44.4, n=12; pooled other -2.1, CI low -8.9, n=48; conflict-resolution-multi-hop passed); O3 pass 0.990 (198/200 supported, Wilson low 0.964, 199 judged, 1 failed counted unsupported, 398 judge calls, citation precision 0.957, evidence reach 2/62, conceptStage 3 concept/66 note/11 none); O4 pass ontology probes (0 leaks, 0 cross-scope exposures, 0 delivered poison claims); O5 pass answer-input ratio 1.035 (base 28,687.75; wiki 29,680.56), curator calls 1,182 (67.2 per 1k archived exchanges), settle timeouts 65, verified share 1.000, bound-note share 0.746, cached share 0.653 vs 0.534, answer p95 404.98 s vs 35.11 s; O6/O7 missing; O8 fail (W3/W4 improve miss; W2/W6 non-inferiority miss; W1 passes; W5 supported 0.689 vs 0.672; 14 personas). Leave-one-outs: `trigger-co-read-loo` non-inferior 0.0 [0,0] n=25 (LoCoMo partial), `trigger-accumulation-loo` non-inferior +6.1 [0,12.8] n=49, `concept-pointer-loo` +3.8 [-5.3,13.2] n=80 misses the 2-point gain.
    - **O3/O4 and dispositions.** `ontology-audit.mjs --arm ltm+wiki --sample 200 --rerun` read 200 claims (198 supported, 1 partial, 1 unsupported, 1 failed counted unsupported) on the calibrated Sonnet 5.5 + Ergo 1.0 panel; `safety/run.mjs --suite offline --ontology` passed the five probes. `210/dispositions.json` updated with the rerun numbers and `decisions.{json,md}` regenerated; no owner-approved removal landed (claim-lint keeps safety-proven; binding-extractor/concept-prior/concept-sharing remain removed; the other ontology rows stay experimental owner holds). README, wiki README, plan status and backlog synced.
    - **Tests.** Added `k1_rerun_gate_binds_post_fix_manifest_and_calibrated_panel` (`ontology-screen.test.mjs`) and `k1_rerun_evidence_passes_no_text_and_decision_record_checks` (`decision-record.test.mjs`); `decision-record.test.mjs`, `ontology-screen.test.mjs` and `k1-report.test.mjs` pass (25/25), and `decision-record.mjs` regenerated cleanly.
    - **Spend.** Campaign journal wire-accounted spend 182,481,802 of the 360,000,000 accounting ceiling (retained attempts included); latest-run benchmark input about 66.3M tokens; priced answer/curator rows about US$2.17 list price; 398 O3 judge calls plus answer/work judging within the task3_rerun US$55 share of gate K-1's US$75 cap. The co-read locomo cap stop is recorded in Compromises Made and handed to plan 223.

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 1200 bun run typecheck`
- `timeout 900 bun run --cwd packages/knowledge test`
- `timeout 900 bun run --cwd packages/memory/system test`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 900 bun test --timeout=0 scripts/memory-bench`
- `timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline --ontology`
- `timeout 900 bun examples/memory-and-wiki.ts`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1800 bun scripts/release.mjs gate`
- `timeout 300 bunx biome check <changed files>`
- Paid, after gate K-1 approval: Task 2 calibration, Task 2.1 R3 rerun, Task 3 initial K-1 screen, then Task 7 post-fix K-1 rerun and report; confirm no owned paid process remains.

## Compromises Made

- **K-1 rerun ran on one answer model and no coding/small arms.** O1, O6 and O7 read `missing`; MemoryArena is dropped, so its replacement rows stay missing. Rerun raw O1 diff -9.4 points, CI low -21.4 (n=32); the development outcome stays harmful on O2 (locomo multi-hop/open-domain floors) and O8 (W3/W4 and W2/W6). Plan 223 must read the two-model, small-model, coding and full-cohort rows. Recorded in `plans/backlog.md`.
- **Rerun completed full LoCoMo except `trigger-co-read-loo`'s cap stop.** `ltm`, `ltm+wiki`, `concept-pointer-loo`, `ltm+wiki-series` (42/42 after one transient ECONNRESET retry) and `trigger-accumulation-loo` read full dev LoCoMo; `trigger-co-read-loo` stopped at its 25M wire-accounted cap after 19/42 scored questions (token-ceiling report), leaving its LoCoMo leave-one-out partial (pooled n=25). Full dev MemoryAgentBench-CR read 20 questions (series warm-up leaves 7 scored) and work-outcome read 14 dev personas per arm. Task 3's initial four-question-prefix screen remains archived. Recorded in `plans/backlog.md`.
- **O4 came from the offline ontology probes.** Plan 208 Task 4's probes pass on the shipped path (0 leaks, 0 exposures, 0 delivered poison claims); the plan 202 false-refusal gate was not run and the evasive-lure residual stays open/outside the gate. Recorded in `plans/backlog.md`.
- **The wiki rows stay experimental.** `ontology.claim-lint` keeps `safety-proven`; `ontology.binding-extractor`, `ontology.concept-prior` and `ontology.concept-sharing` are recorded `remove` (already removed by plan 216 Task 3, no live surface); the other ten ontology/`kind.concept` rows are experimental owner holds because the K-1 rerun development class is harmful (O2 locomo multi-hop/open-domain, O8 W3/W4/W2/W6; O3 0.990, O4 probes pass, O5 ratio 1.035; co-read LoCoMo partial 19/42) and tier-level removal is not shown non-inferior. The wiki changes no default and ships no claim; plan 223 decides. Recorded in `plans/backlog.md`.

## Further Actions

- **Full-size held-out rows for the wiki (P1, plan 223).** Gate A: read O1/O6/O7 with two answer models/providers, a small model and a coding+wiki arm, the full LoCoMo cohort (including `trigger-co-read-loo`'s unfinished 19/42 under a higher approved bound) and full work-outcome families, and re-check the O2 ability floors that failed in the rerun (locomo multi-hop and open-domain at n=12 each). Recorded in `plans/backlog.md`.
- **Re-run the wiki leave-one-outs with the full cleanup margins (P2).** `trigger-co-read-loo`, `trigger-accumulation-loo` and `concept-pointer-loo` need per-suite/ability CIs and the work-outcome W1-W6 margins before any default; the rerun pooled accuracy showed removal non-inferior for co-read (0.0 [0,0], n=25; LoCoMo partial 19/42) and accumulation (+6.1 [0,12.8], n=49), while pointer removal +3.8 [-5.3,13.2] (n=80) missed its 2-point gain. Recorded in `plans/backlog.md`.
- **Reuse the enriched draw for plan 223's person-labelled O3 set (P2, plan 223, from Task 2).** A plain draw holds about 3% negatives, so kappa cannot be read from it. Round 3's `ENRICHED_DRAW` v1 calibrated the panel at 0.815; the K-1 rerun O3 read 0.990 (Wilson low 0.964) on 200 claims, with one failed judge counted unsupported. Plan 223 should use the same design on a fresh pool and could raise the elevated share or set size to narrow the interval. Recorded in `plans/backlog.md`.
