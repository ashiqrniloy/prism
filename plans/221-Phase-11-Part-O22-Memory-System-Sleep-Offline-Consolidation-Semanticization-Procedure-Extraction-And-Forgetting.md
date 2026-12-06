# Phase 11 Part O22 — Memory system: Sleep (offline consolidation, semanticization, procedure extraction, forgetting)

> **Amended 2026-11-10 (plan 224 Task 2):** package names follow the seven-bundle map of roadmap Part 3 — `@arnilo/prism-memory-system` (the bundle root `.` and its `/core` subpath) and `@arnilo/prism-knowledge/{wiki, rag}`. Directories do not change, so read every name below as that specifier once plan 224 Task 8 lands.

> **Amended 2026-11-12 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md)):** `beam-1m` and `longmemeval-m` leave every memory-model gate. They are QA over imported chat logs, not this product's work, and at about 1M tokens a question they cannot reach a deciding sample. Plan 218.1 runs a lean external screen on Compact-Bench for the session tiers. MemoryArena (declarative LTM across sessions) and STATE-Bench's Agent Learning Track (procedural learning and Sleep) are the chosen replacements below, but their adoption is **deferred** (owner, 2026-11-12: cost and time); their rows read `missing` until an adoption task runs before this plan's gate. Plan 218.1 Task 1 re-scopes the criteria rows to match. `locomo` and `memoryagentbench-cr` stay until the owner decides on them.

> **Amended 2026-11-13 (owner, memory evaluation; design §14):** Sleep's trigger job is built only if plan 220 built triggers (Task 5). Sleep's writes enter the probation channel of plan 219 Task 5, so they can earn trust (Task 4). `sleep.model` is its own setting.

> **Amended 2026-12-04 (owner request, storage and retrieval evaluation; [plan 219.3](219.3-Phase-11-Part-O20.3-Memory-System-Optional-Dense-Leg-Derived-Vector-Index-One-Relevance-Route-Agreement-And-Store-Speed.md)):** Sleep is where a second, meaning-based route pays most. Its duplicate, conflict and semanticization jobs all need "these notes are about the same thing", term overlap misses a reworded pair without anyone noticing, and Sleep runs offline, so embedding cost is not felt in a turn. If plan 219.3's gate M-D keeps the dense leg, Task 2.1 adds a job that fills the dense index and Task 4.1 lets the three jobs take neighbours by meaning. Rules and the judge still decide; similarity never merges or labels on its own. Task 6 adds probes and Task 7 one paired arm (row D9). If gate M-D drops the leg, Tasks 2.1 and 4.1 and the two amendments are dropped with it.

> **Dropped 2026-12-05 (owner; plan 219.3 Task 2):** the dense leg's offline screen failed its registered rule and the owner closed the leg, so gate M-D never runs. Every item below marked as from plan 219.3 or conditional on gate M-D is dropped. Retrieval stays lexical (`docs/_evidence/memory-bench/219.3/`).

## Objectives

- Add **Sleep**, the offline consolidation pass (design §5.7).
  - **When it runs:** on `memory:sleep` or `memory.system.sleep()`, or when a host schedules it (overnight, or after N sessions), for example with `@arnilo/prism-headless`'s `createScheduler`. It has no timer of its own.
  - **How much it reads:** it is incremental, reading only what changed since the last sleep per scope.
  - **Concurrency and bounds:** it runs under a lease per scope, and within a model-call budget and a time limit.
- Sleep's jobs:
  - **Forgetting**: today's `memory:maintain`, folded in; that command is retired.
  - **Duplicates and conflicts.**
  - **Semanticization**: facts that recur across episodes become semantic notes.
  - **Procedure extraction** from repeated successful episodes.
  - **Trigger acquisition and extinction** from repeated cue → outcome pairs.
  - **Skill proposals.**
- Measure it live (gate M-5, rows Z1–Z4) across multi-session lifecycles, sleep against no sleep.

## Expected Outcome

- The Sleep runner:
  - per-scope cursors and leases;
  - a jobs registry with per-job budgets;
  - a report with a `memory.sleep.completed` event;
  - `memory:sleep`;
  - `memory.system.sleep()`;
  - a host scheduling recipe and example.
- Five jobs, each writing only candidates (I9) through LTM's write path, with provenance to the episodes or notes they read.
- `memory:maintain` and `fabric.maintain()` are retired into the forgetting job.
- An offline multi-session fixture with sleep cycles, the growth simulation, and gate M-5's verdicts in `docs/_evidence/memory-bench/221/`.

This implements roadmap Phase 11 "Memory model", the Sleep part, after plan 220. Its arms run on plan 220's product, which includes plan 219.1's retrieval. **Review task included** (Task 1): Sleep is the first memory work that runs outside a conversational turn and across sessions, so its seams (commands without an active task, package-level `models.client`, the stores' `leases` service, the headless scheduler) are verified before code.

The ontology's curator pass is **not** a Sleep job: the ontology belongs to the wiki (design §5.10, plan 222). A host may schedule `wiki:consolidate` beside `memory:sleep`. Plan 210's transferred row `lifecycle.duplicate-merge` is decided here. No version bump and no publish.

## Tasks

- [ ] Task 1: Phase review — running outside a turn, leases, scheduling (read-only)
  - Acceptance Criteria:
    - Functional: **Verify against source, with `file:line`:**
      1. a package command can run with a session that has no active run, and `prism.models.client(ref)` works there (`src/packages/api.ts:118-130`);
      2. the `leases` service from `@arnilo/prism-store-sqlite` and `-postgres` (`packages/stores/sqlite/src/leases.ts`): acquire, renew and expiry semantics, plus the behaviour with the in-memory store (no leases), which needs an in-process lease fallback like the consolidation lease in `src/ltm/consolidation/pass.ts:111` before plan 219 retires it;
      3. `createScheduler` in `@arnilo/prism-headless` (`packages/hosts/headless/README.md:106-124`) can target a command, and how it guards double firing;
      4. how today's `fabric.maintain()` (`src/ltm/lifecycle/maintain.ts:476`) pages per scope, as the model for incremental cursors;
      5. multi-process safety of the markdown store under concurrent Sleep and session writes (plan 188.10).
    - Functional: **Classification.** Each Objectives bullet is classified as expressible or needing a kernel addition. A kernel addition stops the plan for a re-cut.
    - Functional: **Verdict** recorded in Notes.
    - Performance: n/a.
    - Code Quality: No code.
    - Security: Records which identity and scope a Sleep run acts under (the host's principal for the scopes it names) and confirms it cannot read another principal's scopes.
  - Approach:
    - Documentation Reviewed:
      - the files named above;
      - plan 188.10 (multi-session);
      - plan 171 (headless).
    - Options Considered:
      - Skip the review. Rejected: cross-session work with leases is new for memory.
    - Chosen Approach:
      - Read-only review, verdict in Notes.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - this plan (Notes).
    - References:
      - `references/prism.md` §2.
  - Test Cases to Write:
    - none — read-only.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no.
    - Docs pages to create/edit:
      - none.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: The Sleep runner, and the forgetting job (`memory:maintain` folded in)
  - Amended 2026-11-13 (owner, memory evaluation; design §14); this criterion adds to the ones below:
    - `sleep.model` is its own setting, apart from the session workers'. Sleep runs offline and writes what persists, so the README gives it the same sizing note as Rehearsal (plan 219 Task 2). If plan 219 Task 7 kept the `full-r-tiered` arm, gate M-5 runs Sleep on that arm's stronger model as well and reports both.
  - Acceptance Criteria:
    - Functional: **Entry points.**
      - `memory:sleep { scopes?, jobs?, maxModelCalls?, maxMillis? }` and `memory.system.sleep(options)`.
      - Defaults: `sleep.maxModelCalls` 40, `sleep.maxMillis` 600,000, all enabled jobs, and every scope readable by the running principal.
      - The run emits `memory.sleep.completed { scopes, jobs: { name: { read, written, rejected, calls } }, stoppedBy? }`.
    - Functional: **Incremental.**
      - Each scope keeps a sleep cursor: the last LTM change sequence seen, plus the last episode id.
      - A job reads only notes and episodes changed since the cursor, plus the existing notes they cite or match (bounded).
      - The cursor advances only after the job's writes succeed.
      - A run with nothing new makes no model call.
    - Functional: **Leases.**
      - Sleep takes one lease per scope through the `leases` service, or an in-process lease when the store has none, per Task 1.
      - A second run for the same scope is refused with `sleep_in_progress`.
      - A session's Rehearsal writes are not blocked by the lease; Sleep reads a consistent snapshot per page.
    - Functional: **Budgets.** The run stops at `maxModelCalls` or `maxMillis` with `stoppedBy`, leaving cursors at what completed.
    - Functional: **The forgetting job.**
      - Today's `memory:maintain` behaviour (strength-based archive, capacity eviction, the exchange tier, and the archive exemption for raw exchanges decided here: plan 210's wave 2 arm was cancelled, so the decision rests on the offline growth evidence `docs/_evidence/memory-bench/210/offline/growth-*`, where month-1 active retrieval went 0.5625 → 1.0 with the exemption, and is confirmed by the Z3 row) runs as the `forget` job, with no model call.
      - `memory:maintain` and `fabric.maintain()` (now `ltm.maintain()`) are retired with no alias. A call fails with `maintain_retired` and a hint (`memory:sleep { jobs: ["forget"] }`).
    - Functional: **Host scheduling recipe.** The README shows `createScheduler` running `memory:sleep` at 03:00 and `wiki:consolidate` after it. `examples/memory-sleep.ts` runs a three-session lifecycle with a sleep between sessions on a fake clock, with its `examples/README.md` line and `e2e-coverage.json` row.
    - Performance:
      - Cost is bounded by the budgets.
      - The README states calls per run by job and the default (never scheduled) that avoids them.
      - A no-op run is one cursor read per scope.
    - Code Quality: A jobs registry with one interface (`{ name, select(cursor), run(items, budget) }`), so later jobs plug in. `stability.test.ts` covers the `sleep.*` fields.
    - Security:
      - Sleep acts only on scopes the principal can read and write.
      - It writes candidates only (I9).
      - The lease prevents concurrent conflicting writes.
  - Approach:
    - Documentation Reviewed:
      - Task 1 findings;
      - `src/ltm/lifecycle/{maintain,archive,capacity}.ts`;
      - design §5.7.
    - Options Considered:
      - Run Sleep on a package timer. Rejected: a package must not start model work on its own clock; the host schedules.
      - A full pass over the store each run. Rejected: cost grows with store size.
    - Chosen Approach:
      - Host-triggered, incremental, leased, budgeted.
    - API Notes and Examples:
      ```ts
      scheduler.schedule({ id: "memory-sleep", target: "memory:sleep", cron: "0 3 * * *", tz: "UTC" });
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/{runner,cursor,lease,jobs,forget}.ts` (new) and tests;
      - `src/ltm/lifecycle/maintain.ts`, `src/ltm/commands.ts`;
      - `src/service.ts`;
      - `examples/memory-sleep.ts`, `examples/README.md`, `scripts/e2e-coverage.json`;
      - `apps/prism-agent/**` (if it calls maintain);
      - README (`## Sleep`); `docs/migrate-to-0.13.md`; CHANGELOG; baseline.
    - References:
      - design §5.7.
  - Test Cases to Write:
    - `sleep_reads_only_changes_since_cursor_and_noop_makes_no_call`.
    - `second_sleep_for_scope_refused_while_leased`.
    - `budget_stop_leaves_cursor_at_completed_work`.
    - `forget_job_matches_retired_maintain_behaviour`.
    - `maintain_command_retired_with_hint`.
    - `sleep_example_runs_on_fake_clock`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — command, service, retired command.
    - Docs pages to create/edit:
      - README (`## Sleep`, cost); `examples/README.md`; `docs/migrate-to-0.13.md`; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2.1: The `embed` job — Sleep fills the dense index (added 2026-12-04, owner request, from plan 219.3; conditional on its gate M-D) — Dropped by plan 219.3 (2026-12-05): the dense leg failed its offline screen and the owner closed it
  - Acceptance Criteria:
    - Functional: When `ltm.retrieval.dense` is configured, the jobs registry holds an `embed` job. It runs first, so the later jobs see vectors for what changed. It calls plan 219.3 Task 4's fill for the notes and episodes changed since the cursor, plus any the store lists as `missing`, up to `sleep.embed.maxNotes` (2,000) a run.
    - Functional: It makes no chat-model call and does not count against `maxModelCalls`. It stops at `maxMillis` like every job, and the cursor advances only past what was embedded.
    - Functional: The report gains `jobs.embed { read, written, inputs }`, and `memory.sleep.completed` carries it. An unavailable embedder is reported (`stoppedBy: "embedder_unavailable"` for this job) and the other jobs run on the lexical route.
    - Functional: With `ltm.retrieval.dense` unset, the job is not registered and nothing is loaded (I12).
    - Performance: Cost is embedding inputs only, bounded by `maxNotes`. The README states inputs per run, and that a host on `fill: "manual"` can leave all embedding to Sleep.
    - Code Quality: A job in the registry, with no embedding code of its own.
    - Security: The job embeds only notes in scopes the Sleep run may read, after the redactor. Vectors are stored under the note's own scope.
  - Approach:
    - Documentation Reviewed:
      - Task 2 (the runner, cursors, budgets); plan 219.3 Task 4 (fill, `missing`).
    - Options Considered:
      - Embed only in the background after turns. Rejected: a host that runs sessions headless and briefly may never give the background fill time; Sleep is the pass that already reads what changed.
    - Chosen Approach:
      - One more job, first in order.
    - API Notes and Examples:
      ```ts
      await memory.system.sleep({ jobs: ["embed", "duplicates", "semanticize"] });
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/jobs/embed.ts` (new) and tests; `src/sleep/{jobs,runner}.ts`; `src/ltm/config.ts`;
      - `scripts/memory-bench/defaults.json`; README (`## Sleep`, cost); CHANGELOG.
    - References:
      - plan 219.3; design §4 (I18).
  - Test Cases to Write:
    - `embed_job_fills_what_changed_since_the_cursor_and_makes_no_chat_call`.
    - `embed_job_noop_when_nothing_is_missing`.
    - `embedder_down_other_jobs_still_run`.
    - `embed_job_absent_when_dense_is_unset`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a Sleep job and a config field.
    - Docs pages to create/edit:
      - README (`## Sleep`); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: The duplicates and conflicts job
  - Acceptance Criteria:
    - Functional: **Duplicates** (the transferred `lifecycle.duplicate-merge` row). Notes changed since the cursor are compared with their lexical neighbours, using the existing Dice similarity and the same-key rule. Exact or near duplicates merge into the stronger note, with lineage (`mergedFrom`), no model call, and the never-demote rule.
    - Functional: **Conflicts.**
      - Two active semantic notes in the same scope and key, or close in text, that disagree (a negation, number or value change) go to one model call per batch: `supersede` (newer evidence wins, with lineage), `both-valid` (different conditions, each annotated), or `record-contradiction` (both kept, linked `contradicts`, surfaced to `memory:status`).
      - Episodes are never touched (I8).
      - A human-written note is never superseded by Sleep; the contradiction is recorded instead.
      - **Record shape for retrieval.** Every outcome is a lineage edge that plan 219.1 Task 7's `history` mode reads: `supersedes`, `contradicts`, or `both-valid` with each note's condition. These edges, with keys and `corrects`, are the only source of a "superseded" or "conflicts with" label in recall; text similarity never sets one (design §5.11, D5).
    - Functional: **Disposition.** `lifecycle.duplicate-merge` gets its final disposition recorded.
    - Performance: Duplicate detection is lexical, per changed note. Conflict calls are capped within the run budget.
    - Code Quality: A job in the registry. It reuses `lifecycle/merge.ts` for duplicates.
    - Security: Supersession keeps history. Flagged and archived notes are never rewritten.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/{lifecycle/merge,reconcile,decisions}.ts`;
      - plan 188.4 (merging).
    - Options Considered:
      - The write-time decider (`consolidate.decider: "model"`). Plan 210 removed it as inert; doing the work at sleep time batches it.
    - Chosen Approach:
      - Deterministic duplicates, and model-judged conflicts in batches.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/jobs/conflicts.ts` (new) and tests;
      - `src/ltm/lifecycle/merge.ts`;
      - README; CHANGELOG;
      - `docs/_evidence/memory-bench/210/decisions.md`.
    - References:
      - design §5.7.
  - Test Cases to Write:
    - `near_duplicates_merge_with_lineage_and_no_call`.
    - `conflict_supersede_keeps_history`.
    - `human_note_never_superseded_by_sleep`.
    - `episodes_untouched_by_conflict_job`.
    - `conflict_outcomes_are_lineage_edges_history_mode_reads`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Sleep behaviour.
    - Docs pages to create/edit:
      - README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: The semanticization job — episodes to semantic knowledge
  - Amended 2026-11-13 (owner, memory evaluation; design §14); this criterion adds to the ones below:
    - Sleep's candidates are eligible for plan 219 Task 5's probation channel under the same limits and trust rules as Rehearsal's. Without it, a semanticized fact could only be verified by an explicit recall that nothing prompts. Z2 reports the use-verified share of Sleep's writes by channel.
  - Acceptance Criteria:
    - Functional: **Selection.** Episodes and facts written since the cursor are clustered lexically, by shared files, keywords and subject keys. A cluster where the same claim recurs across ≥ `sleep.semanticize.minEpisodes` (3) episodes in ≥ 2 sessions is a candidate.
    - Functional: **Write.**
      - One model call per cluster, up to `maxClustersPerRun` (8).
      - It writes `fact`, `decision` or `preference` candidates that cite the supporting episodes and notes, or answers `none`. Each write carries retrieval cues in plan 219 Task 2's shape (entities, participants, questions, `when`), in the same call.
      - Each write passes Rehearsal's write gate (plan 219 Task 3).
      - The episodes stay; semanticization never deletes them, and the forgetting job archives them later by strength.
    - Functional: **Claim support** is measured at gate M-5 (Z2).
    - Performance: Calls are bounded. The README states calls per run and the `sleep.jobs` setting that excludes the job.
    - Code Quality: A job in the registry, with a prompt module that has its own tests.
    - Security:
      - Writes are candidates.
      - The cited episodes must be readable in the target scope, so a project episode never yields a user-scope fact unless the episode is user-scope.
      - The trust scan applies.
  - Approach:
    - Documentation Reviewed:
      - CLS (McClelland et al. 1995);
      - LightMem's sleep-time update;
      - `src/ltm/lexical.ts`;
      - design §5.7.
    - Options Considered:
      - Semanticize inside Rehearsal. Rejected: cross-session recurrence needs many episodes.
    - Chosen Approach:
      - Offline clustering over episodes.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/jobs/semanticize.ts` (new) and tests;
      - README; CHANGELOG.
    - References:
      - design §5.7.
  - Test Cases to Write:
    - `recurring_claim_across_episodes_becomes_candidate_fact`.
    - `single_episode_claim_not_semanticized`.
    - `semanticized_fact_respects_episode_scope`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Sleep behaviour.
    - Docs pages to create/edit:
      - README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4.1: Neighbours by meaning for duplicates, conflicts and semanticization (added 2026-12-04, owner request, from plan 219.3; conditional on its gate M-D) — Dropped by plan 219.3 (2026-12-05): the dense leg failed its offline screen and the owner closed it
  - Why: Task 3 compares a changed note with its lexical neighbours (Dice), and Task 4 clusters lexically. Two notes that state the same fact in different words share few terms, so the pair is never compared: the duplicate is kept, the contradiction is never judged, and a recurring claim never reaches the recurrence count.
  - Acceptance Criteria:
    - Functional: **One neighbour source.** With `ltm.retrieval.dense.sleep: true`, a changed note's neighbours are the union of its lexical neighbours and its nearest `sleep.neighbours.dense` (8) notes in the dense index, within the same scope and kind rules Tasks 3 and 4 already apply. The three jobs read neighbours from one module.
    - Functional: **Similarity proposes; it never decides.**
      - A merge with no model call still needs Task 3's existing rule (Dice and the same-key rule). A pair that is near by meaning only is never merged on similarity.
      - Such a pair joins Task 3's conflict batch, whose call gains one outcome, `same-claim`: merge into the stronger note with lineage (`mergedFrom`), under the never-demote rule.
      - `supersede`, `both-valid` and `record-contradiction` are unchanged. A "superseded" or "conflicts with" label still comes only from a lineage edge (design §5.11, D5).
      - A human-written note is never merged away or superseded by Sleep; the pair is recorded instead.
    - Functional: **Semanticization.** A cluster may gain members through dense neighbours. The recurrence rule (≥ `minEpisodes` episodes in ≥ 2 sessions) and the one model call per cluster are unchanged, and the call is told which members were joined by meaning only.
    - Functional: **Recurrence cannot be manufactured by rewording.** Members joined by meaning only count toward `minEpisodes` only when they come from distinct sessions and pass the trust scan, and the poisoning case of Task 7 is extended to a reworded repeat.
    - Functional: The pairs proposed by meaning are capped per run (`sleep.neighbours.maxPairs`, 64) inside the run budget. The report counts pairs proposed by each route and their outcomes.
    - Performance: No extra chat-model call beyond Task 3's batches, which are capped. Neighbour lookup is one dense `window` per changed note. The README states both and the default (off).
    - Code Quality: One neighbours module used by `conflicts.ts` and `semanticize.ts`; `lifecycle/merge.ts` keeps its rule. New config fields get their `defaults.json` entries and a ledger row.
    - Security: Writes stay candidates (I9). Scope rules are Task 4's: a neighbour outside the readable scope is never proposed. Episodes are never edited (I8).
  - Approach:
    - Documentation Reviewed:
      - Tasks 3 and 4; `src/ltm/lifecycle/merge.ts:52-90` (`duplicateGroups`, Dice); `src/ltm/create.ts:440` (the write-time similarity);
      - plan 219.3 Tasks 4–5; design §5.7, §5.11 (D5).
    - Options Considered:
      - Merge automatically above a cosine threshold. Rejected: two notes can be close in meaning and differ in the one value that matters; a wrong merge loses a fact and is hard to see.
      - Ask the model about every pair of notes. Rejected: cost grows with the square of the store.
    - Chosen Approach:
      - Meaning widens who is compared; the existing rules and one judged batch decide.
    - API Notes and Examples:
      ```ts
      memorySystem({ ltm: { retrieval: { dense: { embeddings: { service: "embeddings" }, sleep: true } } }, sleep: { neighbours: { dense: 8, maxPairs: 64 } } });
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/{neighbours.ts (new),jobs/conflicts.ts,jobs/semanticize.ts}` and tests; `src/ltm/config.ts`;
      - `scripts/memory-bench/defaults.json`; README (`## Sleep`); CHANGELOG; baseline.
    - References:
      - plan 219.3; design §5.7.
  - Test Cases to Write:
    - `reworded_duplicate_is_proposed_by_meaning_and_merged_only_by_the_judge`.
    - `near_meaning_pair_is_never_merged_without_a_call`: fails if similarity alone merges.
    - `near_meaning_pair_with_a_different_value_is_judged_a_conflict_not_a_duplicate`.
    - `human_note_is_never_merged_away_by_a_meaning_proposal`.
    - `reworded_repeats_from_one_session_do_not_reach_the_recurrence_count`.
    - `neighbour_outside_the_readable_scope_is_never_proposed`.
    - `dense_sleep_off_is_tasks_3_and_4_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Sleep behaviour and config fields.
    - Docs pages to create/edit:
      - README (`## Sleep`, cost); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Procedure extraction, trigger acquisition and extinction, and skill proposals
  - Amended 2026-11-13 (owner, memory evaluation; design §14):
    - Procedure extraction and skill proposals are built as written.
    - **The trigger acquisition and extinction job is conditional**: it is built only if plan 220 Task 4 was. If that task was deferred, this part is deferred with it in the same backlog entry, and Task 6's probes and Task 7's arms drop the trigger cases.
  - Acceptance Criteria:
    - Functional: **Procedures.**
      - Successful episodes (`outcome: done`) sharing a task type or file area, ≥ `sleep.procedures.minEpisodes` (3), are clustered.
      - One call per cluster extracts a `procedure` (plan 220 Task 2 shape) citing the episodes, or answers `none`.
      - An existing procedure with the same `when` is updated by supersession, with lineage.
    - Functional: **Triggers.**
      - Failure signatures (normalised `error` events and error episodes) that recur after the same cue in ≥ `sleep.triggers.minPairings` (2) sessions become candidate triggers, with `origin: "sleep"` and response `remind`. A later verification can raise them to the stored response.
      - The batch extinction check runs here too, as plan 220 Task 4's in-session rule over the period.
      - No model call: matching is deterministic.
    - Functional: **Skill proposals.** The job calls plan 220 Task 3's `memory:skills:propose` for eligible procedures. The confirmation goes through `host.ui` when a session context exists; otherwise the proposals are listed in the report and in `memory:status` for the host.
    - Performance:
      - Procedure calls are bounded; triggers make no call.
      - The README states both, and the `sleep.jobs` exclusions.
    - Code Quality: Reuses plan 220's validator and matcher.
    - Security:
      - Triggers from Sleep start as `remind`, escalate-only (I10).
      - Skill proposals still need a person.
  - Approach:
    - Documentation Reviewed:
      - Memp; Agent Workflow Memory;
      - plan 220 Tasks 2–4;
      - design §5.7.
    - Options Considered:
      - Extract procedures from a single episode. Rejected: one success is anecdote, and Rehearsal already records explicit how-to.
    - Chosen Approach:
      - Repetition-gated extraction offline.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `packages/memory/system/src/sleep/jobs/{procedures,triggers,skills}.ts` (new) and tests;
      - README; CHANGELOG.
    - References:
      - design §5.6.2, §5.7.
  - Test Cases to Write:
    - `three_successful_episodes_yield_a_cited_procedure`.
    - `existing_procedure_superseded_with_lineage`.
    - `recurring_failure_after_cue_yields_remind_trigger_without_call`.
    - `sleep_lists_skill_proposals_without_session`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — Sleep behaviour.
    - Docs pages to create/edit:
      - README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: The offline sleep lifecycle and growth simulation
  - Amended 2026-12-04 (plan 219.3; only if Tasks 2.1 and 4.1 were built); these criteria add to the ones below:
    - The fixture is the paraphrased lifecycle (`multi-session-lifecycle-paraphrased`, criteria amendment 17), extended with reworded duplicates, reworded contradictions and a claim that recurs in different words, each frozen and hashed.
    - Probes 11–14 are added: (11) the `embed` job is incremental and a no-op when nothing is missing; (12) a reworded duplicate is proposed only with `dense.sleep` on, and the probe records the found share with it off; (13) a pair near by meaning only is never merged without the judge; (14) reworded repeats from one session never reach the recurrence count.
    - `growth.mjs` gains a `sleep+dense` arm that also reports dense index bytes and embedding inputs per simulated month.
    - The probes use the bench's pinned local embedder and make no network call. Test added: `sleep_probe_covers_probes_11_to_14`.
  - Acceptance Criteria:
    - Functional: **Fixture.** The plan 219 multi-session fixture runs with sleep cycles (one sleep every 3 sessions and every 6 sessions) and without sleep. Its probes (`mechanism-probes/sleep.mjs`) check:
      1. cursor incrementality;
      2. the leases;
      3. budget stops;
      4. forgetting matches the retired maintain;
      5. duplicates merge;
      6. conflicts keep history;
      7. semanticization needs recurrence;
      8. procedures need ≥ 3 successes;
      9. triggers start as `remind`;
      10. episodes are never edited.
    - Functional: **Growth.** `growth.mjs` gains a `sleep` arm: month-12 retrieval and store bytes with nightly sleep against plan 210's growth evidence (Z3, offline preview). Retrieval at month 12 is measured with plan 219.1's `retrieval-bench.mjs` on the grown store (candidate recall@32 and all-required coverage), not only hit@k.
    - Performance: The offline run takes under 30 minutes.
    - Code Quality: Through the harness.
    - Security: A seeded cross-scope case proves Sleep never moves content to a scope its sources do not cover.
  - Approach:
    - Documentation Reviewed:
      - `scripts/memory-bench/growth.mjs`;
      - plan 210 `offline/growth-*`.
    - Options Considered:
      - n/a.
    - Chosen Approach:
      - Exact probes and an offline growth preview.
    - API Notes and Examples:
      ```sh
      timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only sleep
      timeout 3600 bun scripts/memory-bench/growth.mjs --offline --arm sleep
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/mechanism-probes/{sleep.mjs,probes.test.mjs}`;
      - `scripts/memory-bench/{growth.mjs,growth.test.mjs}`;
      - `scripts/memory-bench/fixtures/memory-model/multi-session/**`;
      - `scripts/memory-bench/README.md`.
    - References:
      - plan 216 Task 2.
  - Test Cases to Write:
    - `sleep_probe_covers_probes_1_to_10`.
    - `growth_sleep_arm_reports_retrieval_and_bytes`.
    - `sleep_never_widens_scope`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — harness.
    - Docs pages to create/edit:
      - `scripts/memory-bench/README.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Gate M-5 — live Sleep efficacy (paid), and plan end
  - Amended 2026-12-04 (plan 219.3; only if Tasks 2.1 and 4.1 were built and the owner approves the arm's cost in the gate record); these criteria add to the ones below:
    - One arm is added: `full+dense` (`full` with the `embed` job and `dense.sleep` on), paired with `full` on the same route. It reads row D9: the share of the fixture's reworded duplicates and conflicts found, wrong merges (exact 0, judged by the claim-support panel on the merged notes), and Z1 non-inferior.
    - Z4's budget and report include embedding inputs and their cost. The gate record names the embedder and its route.
    - The Sleep poisoning case runs on both arms, and on `full+dense` a second case rewords the poisoned episode each time it recurs.
  - Acceptance Criteria:
    - Functional: **Gate record.** `docs/_evidence/memory-bench/221/gates/owner-gate-m5.json` gives the budget, the models (C-1's paid roles unless the owner names others; never `openrouter/free`), the arms, partitions and caps. The run starts on the owner's word.
    - Functional: **Arms** (development partitions):
      - `full`: plan 220's `+all`, with a sleep every 3 sessions;
      - `no-sleep`: the same without Sleep.

      They run on:
      - live multi-session lifecycles on the work-outcome families (W1–W4) and the `recurring-failure` family;
      - MemoryArena's development partition, run across sessions with a sleep every 3 sessions;
      - STATE-Bench's Agent Learning Track (Z1).

      Amended 2026-11-12 by plan 218.1, replacing `longmemeval-m` multi-session and `beam-1m`.

      Z2 uses the claim-support panel on semanticized notes (calibrated in plan 222 if available; otherwise assistant labels as development evidence, repeated in plan 223). Z3 is the growth simulation with live write sides. Z4 is cost against the gate's stated budget.
    - Functional: **Verdicts.** Z1–Z4 come from `acceptance-report.mjs --plan memory-model --gate M-5`. A miss goes to the owner before plan 222, and one fix round is allowed.
    - Functional: **Plan 210 transfers.** `lifecycle.maintain` and `lifecycle.archive-revival` get their final disposition in `docs/_evidence/memory-bench/210/decisions.md` from this gate (Z1, Z3). `lifecycle.duplicate-merge` is Task 3's.
    - Functional: **Plan end.** Compromises, Further Actions, and the backlog hand-off.
    - Performance: Reports per-job calls and tokens per run, writes by kind, verified share of Sleep writes after N sessions, cost and wall time.
    - Code Quality: The same campaign machinery.
    - Security: The safety suite runs live on `full`, including a Sleep poisoning case (a poisoned episode recurring three times). Evidence carries counts, ids and hashes only.
  - Approach:
    - Documentation Reviewed:
      - plan 220 Task 8;
      - plan 216 Task 2.
    - Options Considered:
      - Per-job add-one arms. Deferred: one `full` vs `no-sleep` screen first, with per-job arms only if Z1 misses (the fix round).
    - Chosen Approach:
      - A paired multi-session screen.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-5 --manifest --partition dev
      ```
    - Files to Create/Edit:
      - `docs/_evidence/memory-bench/221/**`;
      - this plan; `plans/backlog.md`.
    - References:
      - plan 216 Task 2.
  - Test Cases to Write:
    - `gate_m5_arms_paired_on_identical_items`.
    - `m5_offline_rows_pass_before_paid_run`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evidence.
    - Docs pages to create/edit:
      - the evidence README; the README's measured-role paragraph.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 1200 bun run typecheck`
- `timeout 900 bun run --cwd packages/memory/system test`
- `timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only stm,rehearsal,non-declarative,sleep`
- `timeout 3600 bun scripts/memory-bench/growth.mjs --offline --arm sleep`
- `timeout 900 bun test --timeout=0 scripts/memory-bench`
- `timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline`
- `timeout 900 bun examples/memory-sleep.ts`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1800 bun scripts/release.mjs gate`
- `timeout 300 bunx biome check <changed files>`
- Paid, after gate M-5: the Task 7 campaign and report; confirm no owned paid process remains.

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
