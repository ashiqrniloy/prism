# Phase 11 Part O20 — Memory system: Rehearsal, episodic and semantic long-term memory, one recall surface

> **Amended 2026-11-10 (plan 224 Task 2):** package names follow the seven-bundle map of roadmap Part 3 — `@arnilo/prism-memory-system` (the bundle root `.` and its `/core` subpath) and `@arnilo/prism-knowledge/{wiki, rag}`. Directories do not change, so read every name below as that specifier once plan 224 Task 8 lands.

> **Amended 2026-11-12 (owner, benchmark decision; [plan 218.1](218.1-Phase-11-Part-O19.1-Memory-Benchmarks-External-Outcome-Suites-Replace-BEAM-And-LongMemEval.md)):** `beam-1m` and `longmemeval-m` leave every memory-model gate. They are QA over imported chat logs, not this product's work, and at about 1M tokens a question they cannot reach a deciding sample. Plan 218.1 runs a lean external screen on Compact-Bench for the session tiers. MemoryArena (declarative LTM across sessions) and STATE-Bench's Agent Learning Track (procedural learning and Sleep) are the chosen replacements below, but their adoption is **deferred** (owner, 2026-11-12: cost and time); their rows read `missing` until an adoption task runs before this plan's gate. Plan 218.1 Task 1 re-scopes the criteria rows to match. `locomo` and `memoryagentbench-cr` stay until the owner decides on them.

> **Amended 2026-11-13 (owner, memory evaluation; design §14):** four changes. Rehearsal also reads the durable records WM discarded (superseded 2026-11-29: WM is removed and Rehearsal reads every active STM record; see the next amendment), so a goal-directed filter no longer sits alone in front of the only door into LTM (Task 2). Query recall reaches this session's records, tombstones included (Task 4). Candidates get a bounded probation channel and use is counted without a citation, so trust by use can start (Task 5). Gate M-3 gains leave-one-out and tiered-model arms and decides how much of plans 220–221 is built (Task 7). [plan 218.2](218.2-Phase-11-Part-O19.2-Memory-System-Session-Tier-Hardening-For-Small-Workers-Durable-Signals-Recall-Query-Verdict-Format-And-Baseline-Arms.md) lands the STM fields and the session query these rely on.

> **Amended 2026-11-29 (owner, working memory dropped; [plan 218.4](218.4-Phase-11-Part-O19.4-Memory-System-Remove-Working-Memory.md) Task 6):** WM is removed from the product (owner 2026-11-27: "I think we should just drop WM"). Rehearsal reads STM records directly; the memory model is STM → Rehearsal → LTM, plus Sleep (`roadmap.md` memory model, design record amended 2026-11-29). What changed below:
> - **Input.** Rehearsal judges the active STM records (the STM surface) against the episode and the project. They carry STM's signal fields (`status`, `corrects`, `durable`, `resolves`); WM's salience and protections modules are deleted (plan 218.4 Task 1 decision 4).
> - **Backstop.** `rehearsal.triggerTokens` measures the active STM surface, not WM. It replaces today's dropper trigger at `rehearsal.targetTokens`.
> - **Release.** `release` writes `memory.session.observations.dropped`, the record today's dropper (Rehearsal's predecessor) already writes and the fold, render and recall already read. No tombstone: plan 218.4 Task 1 decision 2 removed WM's tombstone writer, and old tombstones are ignored by the fold.
> - **Compression and protections are Rehearsal's own.** `rehearsal.targetRatio` applies to the active STM surface. The protections are written for STM records in Rehearsal's worker; plan 218 Task 3's `protections.ts` is deleted. `budget_unmet` was a WM record and is dropped; Rehearsal reports an unmet target in its own report.
> - **The 2026-11-13 "discarded durable records" input is dropped.** It existed because WM discarded records before Rehearsal saw them (design I16). With WM gone, Rehearsal sees every active STM record, so `rehearsal.discardedTokens`, the `rehearsal-pending` referrer for WM discards and the `full-r-nodurable` arm go. The explicit decision at episode end for each `durable` record stays.
> - **Episode end.** Task 2 triggers on an explicit episode end (`memory.session.episode.ended`), not on STM's boundary records; boundaries stay STM's record and may be read (plan 218.4 Task 1 decision 3).
> - **LTM.** Plan 218.4 Task 2 already removed gather's `reflection` source, `remember({ reflectionId })`, `handleSupersededReflections` and `hasNewObservationalMaterial`'s WM keys. Task 3 keeps the rest of its retirement.
> - **Profiles.** The `session` (`stm` + `wm`) profile is gone; the tested profiles are `ltm`, `stm` and `full`.

## Objectives

- Turn today's dropper into **Rehearsal**, the only door into long-term memory (design §5.5):
  - **Triggers:**
    - episode end (the main path);
    - the STM-surface backstop (`rehearsal.triggerTokens`, default 80,000, measured on the active STM records);
    - the programmatic API;
    - the user command;
    - a bounded best-effort pass on dispose.
  - **Judgment.** It judges STM records against the episode *and* the project.
  - **Output.** It writes typed LTM candidates with provenance, and releases from the STM surface the records it judges done, toward `rehearsal.targetRatio` (default 0.2) of the surface.
- Add the stored, immutable **episodic** kind, and route **semantic** writes (facts, preferences, decisions) through Rehearsal in place of the retired session-consolidation path.
- Make `memory.recall` the one recall surface across tiers, and close the **reconsolidation** loop so candidates earn trust by use.
- Measure Rehearsal live (gate M-3, rows R1–R6). Also run the F4 diagnosis and the conditional fact-extraction question moved from plan 210.

## Expected Outcome

- `kind: "episode"` stored rows: when, where, what, outcome, files and citations. Immutable (I8), with temporal recall.
- The Rehearsal pass:
  - protections enforced in code;
  - STM-surface release with `memory.session.observations.dropped` records;
  - chunk references moved to the LTM notes that cite them;
  - candidates written through LTM's existing write gates, each carrying retrieval cues (entities, participants, the questions it answers, `when`);
  - `memory:rehearse`, `memory:episode:end`, `rehearse()` and `endEpisode()` on the service.
- The `promote` option, `memory:consolidate`, the extractor, gather and the observational promotion path are retired.
- `memory.recall` resolves STM ids (released records included, with their reason) and chunks as well as LTM; the session `recall` tool is retired.
- `recalled` STM events feed Rehearsal's strengthen, correct and flag decisions, and verification by use.
- A multi-session offline lifecycle fixture, probes, and gate M-3's verdicts in `docs/_evidence/memory-bench/219/`.

This implements roadmap Phase 11 "Memory model", parts Rehearsal and declarative LTM, after plan 218 and before plan 219.1 (retrieval, inserted 2026-11-08). Plan 219.1 indexes the cues this plan writes and rebuilds query recall over them; this plan keeps today's ranking. It carries plan 210 Task 7.5 (dropped 2026-11-08). It also takes plan 210 Task 5's F4 leg, the conditional plan 202 Task 17 arm and the "OM/promotion" closure row (moved 2026-11-08).

**No review task:** every seam is package-internal (the LTM write path, the chunk store, the session tiers). The `episode` kind is a record-format addition to the package's own store; its OKF codec changes come with forward-compatibility tests, as `okf.forward-compat` requires.

No version bump and no publish.

## Tasks

- [x] Task 1: Stored, immutable episodic memory
  - Amended 2026-11-29 (execution; plan 218.3 Task 1 decision 1): the chunk store is gone ("Plan 219 copies what Rehearsal promotes into LTM's own store"), so an episode's `chunkRefs` became `excerpts`: verbatim `{ sourceId, text }` copies kept in the episode record itself, capped by `ltm.episodes.maxExcerptBytes` (was `maxChunkBytes`; renamed off the retired `stm.maxChunkBytes`). "Deletion cascade to chunk referrers" is forgetting the episode, which deletes its excerpts with it. `forgetting_episode_unrefs_its_chunks` became `forgetting_episode_deletes_its_excerpts`. Shape names: the narrative is the note's `content`, `sessionId` is `session`, `sourceIds` is `sourceEntryIds`; the episode fields sit under `episode`. The README section is `### Episodic memory` under `## Long-term memory`.
  - Acceptance Criteria:
    - Functional: **Shape.** `kind: "episode"` (reserved since plan 216 Task 7) stores `{ title, narrative, startedAt, endedAt, sessionId, project, scopeHash?, outcome: "done" | "partial" | "abandoned", files?, sourceIds (STM ids and session entry ids), chunkRefs?, tags? }`.
      - The OKF codec writes it under `episodes/<yyyy>/<mm>/`.
      - A store from before the change reads unchanged (`okf.forward-compat`).
    - Functional: **Immutability (I8).**
      - `memory.replace`, `supersedes` and the LTM write path refuse to modify an episode, answering `episode_immutable`.
      - Only archive (lifecycle), `memory.forget` (deletion cascade) and legal holds act on it.
      - A correction of what happened is a *new* episode citing the old one with `corrects`. Both stay readable, and recall prefers the correcting one.
    - Functional: **Temporal recall.**
      - `memory.recall` accepts `{ kinds: ["episode"], from?, to? }`, filtering on the episode's own `startedAt`/`endedAt`.
      - Plan 210 Task 7 removes the exchange `timeline` (resolved dates, `from`/`to` windows, time order), measured negative in wave 1. These episode options are new, read only episode fields, and reuse no removed config field.
      - Ranking is unchanged here. A time-proximity term for time expressions in the query is plan 219.1 Task 5's measured query cue.
      - Episodes are not passively injected by default. They reach the agent through recall, and through plan 220's exemplar priming when that is on.
    - Functional: **Excerpts** (re-cut 2026-11-29 from "chunks"). An episode may keep verbatim excerpts, each citing one of its `sourceEntryIds`, so evidence of what happened outlives the session store. Rehearsal decides which (Task 2), within `ltm.episodes.maxExcerptBytes` per episode (16 KB, tuning; over it `episode_excerpts_too_large`).
    - Performance: Episode writes are one store write each. Storage per episode is reported on the fixture. The README states the growth per 100 sessions and the `rehearsal.episodes: false` default that avoids it.
    - Code Quality: The episode kind lives in `ltm/types.ts` with its own validator. The compat baseline is regenerated.
    - Security: Every LTM gate applies:
      - redaction and the trust scan before write;
      - scope from the session (project by default);
      - consent and legal holds;
      - deletion cascade: forgetting an episode deletes its excerpts with it.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/{types,create,lifecycle/*,recall}.ts`;
      - `packages/memory/core/src/fabric/okf.ts`;
      - plan 202 Task 6 (timeline);
      - design §5.6.1, I8.
    - Options Considered:
      - Episodes as revisable facts. Rejected (I8): an event happened; a correction is a new event.
      - Store episodes only as exchanges. Rejected: an exchange is one turn, while an episode spans a task with its outcome and changes.
    - Chosen Approach:
      - A stored immutable kind with optional chunk evidence.
    - API Notes and Examples:
      ```json
      { "kind": "episode", "title": "Campaign retry fix", "narrative": "Interrupted attempts no longer count toward maxAttempts; retryUncounted added; 35 tests pass.", "startedAt": "2026-11-08T09:10:00Z", "endedAt": "2026-11-08T10:02:00Z", "outcome": "done", "files": ["scripts/memory-bench/campaign.mjs"] }
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/ltm/{types,create,recall,tools,lifecycle/*}.ts` and tests;
      - `packages/memory/core/src/fabric/{okf,layout}.ts` and tests;
      - README (`## Episodic memory`); CHANGELOG; compat baselines.
    - References:
      - design §5.6.1.
  - Test Cases to Write:
    - `episode_round_trips_and_older_store_reads_unchanged`.
    - `episode_update_and_supersede_refused`.
    - `correcting_episode_preferred_and_both_readable`.
    - `temporal_recall_filters_by_range_and_atemporal_unchanged`.
    - `forgetting_episode_deletes_its_excerpts` (was `forgetting_episode_unrefs_its_chunks`).
    - Core: `episode_files_under_start_month_and_other_kinds_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — new kind and recall options.
    - Docs pages to create/edit:
      - README (`## Episodic memory`, recall options); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-11-29):
    - **What changed.**
      - `ltm/types.ts`: `MemoryEpisode` (`title`, `startedAt`, `endedAt`, `outcome`, `project?`, `scopeHash?`, `files?` ≤ 64, `excerpts?` ≤ 32, `corrects?`), `MemoryEpisodeExcerpt`, `MemoryEpisodeOutcome`, `validateEpisodeInput`, `parseEpisodeField`, `episodeImmutableError`, `DEFAULT_EPISODE_MAX_EXCERPT_BYTES`. The parser fails closed: `kind: "episode"` exactly when the `episode` field is present and valid. Exported as types from the package root.
      - `ltm/create.ts`: `remember({ kind: "episode", content, episode })` validates, trust-scans title + narrative + excerpts, checks `corrects` names a stored episode, and never consolidates. Any write whose `id` holds an episode (or an episode write to an existing id), any `supersedes` of an episode and any episode with `supersedes` fail with `episode_immutable`. Redaction is the store's existing text + metadata redaction.
      - `ltm/tools.ts`: `memory.replace` on an episode answers `reason: "episode_immutable"`; `memory.recall` gains `from`/`to`, accepted only with `kinds: ["episode"]`; recall and read lines show `"<title>" when=<start>..<end> outcome=<outcome>[ corrects=<id>][ files=…]`; `memory.read` prints excerpts.
      - `ltm/recall.ts`: `noteInWindow` uses episode overlap (`endedAt ≥ from`, `startedAt ≤ to`); `noteTime` uses `startedAt`; `groupRecallHits` joins a correcting episode with the one it corrects and ranks the corrected one after it (it carries `supersededBy`). Ranking is otherwise unchanged.
      - `ltm/episodes.ts` (new): `reviewEpisodeEdit`, wired as the markdown store's `reviewEdit`, rejects a hand edit that changes an episode's text, kind or episode fields (verb `episode_immutable` in `log.md`; the indexed episode is kept).
      - `ltm/config.ts`: `ltm.episodes.maxExcerptBytes` (tuning, experimental tier), passed to `createLongTermMemory({ episodes })`. `ltm/ltm.ts`: episodes stay hidden from the wiki port (comment updated; nothing decided the wiki binds events).
      - Core: `noteRelPath({ startedAt })` files episodes under `episodes/<yyyy>/<mm>/` (UTC); `isNoteRelPath` accepts that depth; the OKF `title` and `index.md` title use the episode title; `lexicalKeys` adds the episode title and files. `MemoryValidationCode` drops `episode_kind_not_available` and adds `episode_immutable`, `episode_excerpts_too_large`.
      - Lifecycle: capacity merging already skipped episodes (`lifecycle/merge.ts:37`); team sharing already excludes them; passive delivery never names them by default.
    - **Storage measured:** a markdown episode with a 92-character narrative and one file is 1,036 bytes on disk; about 17 KB at the excerpt cap. README states 100 KB per 100 sessions (one episode per session), 1.7 MB at the cap.
    - **Fixtures and callers that seeded bare `{ kind: "episode" }` rows** now carry episode fields: `scripts/memory-bench/replay.mjs` (per-round seed rows; title = the round id, so the new title key never matches question words), `mechanism-probes/lifecycle.mjs`, `examples/memory-lifecycle.ts` (and its host-builder copy), and tests in `ltm/__tests__/{recall,tools}.test.ts` and `lifecycle/__tests__/merge.test.ts`. The `episode_kind_not_available` assertions in `notes.test.ts`, `observational-source.test.ts` and the e2e-070 fixture now expect `requires the episode fields`.
    - **Golden re-pin (attributed).** `fixtures/removal-byte-identical.json` `0a02d4e4…` → `4e3a74c7…`: `memory.recall` gained the episode-only `from`/`to` parameters, so all 12 tool-schema hashes per preset (and so every request hash) changed; context and messages hashes are unchanged. Recorded in `docs/_evidence/memory-bench/210/slimmed/record.json` (`byteIdenticalTest.repinned`) and `216/preservation.json` (`golden.repinnedAfter216`, self-hash recomputed). `recall_tool_has_no_time_window_or_order_parameters` now asserts `order` absent and `from`/`to` episode-only. `scripts/memory-bench/defaults.json` and the `kind.episode` ledger row gained `episodes.maxExcerptBytes`.
    - **Baseline diff (`scripts/compat-baseline/arnilo__prism-memory-system.txt`).** This task: `+ MemoryEpisode`, `+ MemoryEpisodeExcerpt`, `+ MemoryEpisodeOutcome`; `episode?` on `MemoryNote`, `MemoryNoteMetadata`, `MemoryFabricRememberInput`; `episodes?` on `CreateMemoryFabricOptions` and `MemoryFabricConfig`; `episodes` on `ResolvedMemoryFabricConfig`; `./core MemoryValidationCode` (`- episode_kind_not_available`, `+ episode_immutable`, `+ episode_excerpts_too_large`). The same regeneration also took in plan 218.4's not-yet-regenerated WM removals (`MemoryWmItem`, `WM_RECORDED`, `OBSERVATIONS_TOMBSTONED`, `SCOPE_STEP`, the scope-step and WM config types, `MemoryNotePromotion`, `reflectionId`, `MemorySystemRehearseOptions`, …), attributed to plan 218.4 Tasks 2–3. The gate's only red is `ranges` (version bump required), expected on this line.
    - **Sweep.** `bun scripts/retired-names.mjs --generate` then `bun scripts/retired-names.mjs`: 0 hits in 2,170 files. `episode_kind_not_available` survives only in CHANGELOG history and this plan; `docs/migrate-to-0.13.md`, both READMEs and `host-builder/data` (regenerated) were updated.
    - **Checks.** `bun run typecheck` clean; `packages/memory/system` and `packages/memory/core` tests 831 pass / 0 fail; `src/__tests__/docs.test.ts` 69/0; `@arnilo/prism-agent` 75/0; e2e-070 journey OK; `mechanism-probes --only lifecycle` unchanged; `scripts/memory-bench` 687 pass / 6 fail, exactly the failures plan 218.4 Task 5 recorded as pre-existing (two LOCA, `replay_scores_scripted_worker_exactly`, `stm_long_session_probe_covers_probes_1_to_7`, the Task-5 fixture `git archive`, `feature-ledger.test.mjs`' 26 problems). Offline safety: poisoning, leakage and deletion (rate 1) pass; `falseRefusal` reads not-run without the local datasets, so the committed `202/safety.json` was restored, not rewritten.
    - **Findings for later tasks.**
      - Task 2: the chunk criteria ("a written note that cites chunks `ref`s them; a released STM record `unref`s its chunks; zero-referrer chunks are hard-deleted", `only_rehearsal_releases_surface`'s chunk-store spy, `chunk_ref_transfer_and_zero_referrer_deletion_in_one_transaction`) have no chunk store to act on since plan 218.3 Task 4. `write_episode`/`write_note` should carry `excerpts` (Task 1's shape) copied from the cited session entries, verified as substrings of them. Task 1's README promises `rehearsal.episodes` (off by default) as the switch that avoids episode growth; Task 2 must add it.
      - Task 6 probe 7 ("the chunk store shrinks accordingly") reads as "STM surface shrinks; LTM holds only written notes with their excerpts".
      - Plan 219.1: episodes now index their title and files as lexical keys; Rehearsal's `cues` (Task 2) are the next key source.

- [x] Task 2: The Rehearsal pass
  - Amended 2026-11-30 (execution):
    - **Verdict tool.** `retain` and `release` are one tool, `judge { retain: [n], release: [{ n, reason }] }`, over the record numbers the prompt shows (the 2026-11-13 verdict format); release reasons are `done`, `written`, `superseded`, `duplicate`, `irrelevant`. `write_note`, `write_episode` and `skip` cite records by number too (`sources: [n]`); the note's `sourceEntryIds` hold the cited STM ids, then their session entries.
    - **Excerpts on episodes only.** A note other than an episode has no excerpt field (Task 1's shape is `episode.excerpts`); its text is the statement and its `sourceEntryIds` cite the user's words. `write_note` takes no `excerpts`.
    - **STM's own supersession stays.** STM writes `observations.dropped { reason: "superseded", supersededBy }` when the user corrects a record (plan 218.5 Task 1's fix, measured there). It replaces a record, not a release, so `only_rehearsal_releases_surface` allows exactly that record beside Rehearsal's `by: "rehearsal"` releases, and checks in the source that only `session/flush.ts` and `session/workers/stm.ts` build the record.
    - **Dispose.** The kernel closes every session and removes host hooks before packages dispose, so the dispose pass's trace is the ledger (`memory.session.rehearsal.recorded`, `skipped: "timeout" | "error"` on failure), read back by a second agent on the same store; the `memory.rehearsal.completed` event does not reach the host from dispose.
    - **Input deferred to Task 5.** "The LTM notes that STM `recalled` events cite" needs Task 5's `recalled` events; Task 5 adds it.
    - **Bench keys.** The `om.dropper.policy` key lives in `ablations.mjs` (not `variants.mjs`); it still resolves (`rehearsal.policy` is kept), so `cleanup-campaign.mjs`'s `om-dropper-deterministic` arm is unchanged and plan 210's frozen C-1 manifest stays reproducible. `om.dropper.targetTokens` / `session.rehearsal.targetTokens` are refused; `session.rehearsal.{triggerTokens,targetRatio,episodes}` are new paths.
    - **Tests renamed:** `chunk_ref_transfer_and_zero_referrer_deletion_in_one_transaction` → `excerpts_are_verbatim_from_cited_entries_and_capped`; `durable_record_chunk_survives_until_rehearsal_judges_it` → `durable_record_stays_on_surface_until_rehearsal_judges_it`.
  - Amended 2026-11-29 (Task 1 finding): the session tiers have no chunk store (plan 218.3 Task 4). Read every "chunk" criterion below as "excerpt": a write carries `excerpts` (`{ sourceId, text }`, Task 1's shape) copied verbatim from its cited session entries and refused unless each is a substring of the cited entry; a release writes the `observations.dropped` record only. There is no `ref`/`unref`, no zero-referrer deletion and no chunk-store spy; `chunk_ref_transfer_and_zero_referrer_deletion_in_one_transaction` becomes `excerpts_are_verbatim_from_cited_entries_and_capped`. Add `rehearsal.episodes` (default `false`): with it off, `write_episode` answers `ok: false, reason: "episodes_off"`; Task 1's README names it as the setting that avoids episode growth.
  - Amended 2026-11-29 (plan 218.4 Task 6, WM removed): this task's input is the active STM records, and every WM name below is re-cut to STM. The 2026-11-13 "discarded durable records" input (`rehearsal.discardedTokens`, the `rehearsal-pending` referrer for WM discards, `discarded_records_input_is_index_only_and_capped`) is dropped: it existed because WM discarded records before Rehearsal saw them (I16), and with WM gone Rehearsal sees every active STM record, including a preference stated off the current topic. Plan 218.2 Task 5's `judge` code left with WM, so Rehearsal builds its own verdict call.
  - Amended 2026-11-13 (owner, memory evaluation; design §14), as re-cut 2026-11-29; these criteria add to the ones below:
    - **Why.** A preference or constraint the user states off the current topic must be judged against the project before anything releases it (design I16).
    - **An explicit decision at episode end.** Each `durable` user record is either written, or skipped with `skip { stmId, reason: "ephemeral" | "duplicate" | "already-known" }`. A record left undecided is counted (`durable_undecided`) in the pass report; it does not fail the pass.
    - **Its chunks wait for the judgment.** A `durable` record's chunks are not unref'd by anything but Rehearsal's release, so a note can cite the user's exact words.
    - **Verdict format.** `retain` and `release` are one call over ordinals (the format plan 218.2 Task 5 selected for WM's `judge`). Writes stay one call each.
    - **Worker model.** `rehearsal.model` is its own setting, apart from `stm.model`. The README states the sizing trade-off: Rehearsal runs once per episode and writes what persists, so it is the worker where a stronger model costs least and matters most.
    - Tests added: `off_topic_preference_in_stm_reaches_rehearsal_and_is_written`; `durable_record_chunk_survives_until_rehearsal_judges_it`; `durable_record_gets_written_or_skipped_or_is_counted_undecided`.
  - Acceptance Criteria:
    - Functional: **Triggers:**
      1. `memory:episode:end`, or `memory.system.endEpisode(session)`: one pass judged against the project, then `memory.session.episode.ended` is recorded, and a new scope may start the next episode;
      2. the active STM surface ≥ `rehearsal.triggerTokens` (80,000; tuning, host-set): a mid-episode pass judged against the episode scope and the project. It replaces today's dropper trigger (active STM tokens above `rehearsal.targetTokens`, 20,000), and `rehearsal.targetTokens` is retired with a named hint to `triggerTokens` and `targetRatio`;
      3. `memory:rehearse` or `memory.system.rehearse(session)`: a pass now;
      4. dispose without an episode end: one bounded best-effort pass (`rehearsal.disposeTimeoutMs`, 20,000) that records `skipped` on failure or timeout.
    - Functional: **Input:**
      - the scope;
      - the project context: the standing-rules block and the directory summary already built for the session, at no added query;
      - the active STM records, with their signal fields (`status`, `corrects`, `durable`, `resolves`) and chunk sizes (salience left with WM; the signal fields are what it weighs);
      - the LTM notes that STM `recalled` events cite (Task 5).
    - Functional: **Tools:**
      - `retain { stmId }` keeps the record on the STM surface;
      - `release { stmId, reason }` writes it into a `memory.session.observations.dropped` record (today's dropper record, with the reason added), so the fold, the render and recall treat it as released;
      - `write_episode { … , sourceIds, chunkRefs?, cues? }`;
      - `write_note { kind: fact | preference | decision | procedure, text, scope: user | project | path, appliesTo?, relevance, sourceIds, chunkRefs?, cues? }`.
    - Functional: **Retrieval cues (design §5.11 stage 1; owner, 2026-11-08).**
      - `cues { entities?: string[] (≤ 8), participants?: string[] (≤ 4), questions?: string[] (1–3, each ≤ 120 characters), when?: { from, to? } }`. They are written in the same call, with no extra model call.
      - Cues are stored on the note, included in `lexicalKeys` (so today's index uses them at once), and validated, with each limit refused by name (`cue_limit`).
      - They are redacted and trust-scanned with the note.
      - An agent-written note may carry cues too; none are invented for it.
      - Cues are distinct from the removed `write.keyword-enrichment` (deterministic keywords on exchanges): they are model-written on Rehearsal notes, and plan 219.1 measures them with its `RT-cues` leave-one-out.

      Every STM record in the pass gets `retain` or `release`, and a release may carry writes. Each tool returns `ok: false` with a named reason when nothing is stored.
    - Functional: **Compression (Rehearsal's own).** The active STM surface after the pass aims at ≤ `rehearsal.targetRatio` × its size before (0.2, host-set), under the protections below. A pass that cannot reach it reports `target_unmet` in its report (WM's `budget_unmet` record left with WM). STM's pool bound and `context.eviction` still bound the rendered block independently; they write no release.
    - Functional: **Protections (Rehearsal's own), enforced in code.** Plan 218 Task 3's `protections.ts` left with WM; these are written over STM's signal fields and refused with `protected`:
      - releasing a record cited by the task state during the episode;
      - releasing a `durable` record, a user correction (`corrects`) or an open request (a record no later record `resolves`) without writing it to LTM, unless the reason is `superseded` or `duplicate`;
      - at episode end, releasing a `high` or `critical` record without writing it to LTM, unless the reason is `superseded` or `duplicate`.
    - Functional: **Writes go through LTM's write path (I9).**
      - Each write is a `candidate` with `generated: { by: "rehearsal", at, session }` and `sourceIds`.
      - It passes write-time consolidation, the never-demote rule, the trust scan, redaction, the scope and consent rules, and plan 220's procedure validator (until then `procedure` uses today's lesson validator).
      - Rejections are counted by reason (`trust`, `secret`, `ephemeral`, `derivable`, `scope`), reusing the retired gate's reasons (Task 3).
    - Functional: **Chunks.** In one transaction:
      - a written note that cites chunks `ref`s them;
      - a released STM record `unref`s its chunks;
      - zero-referrer chunks are hard-deleted.
    - Functional: **Only Rehearsal releases surface.** A test spies on the chunk store and the `observations.dropped` writer across the fixture: no other code path (STM, compaction, the pool bound, recall, LTM tools) writes a release or unrefs.
    - Functional: **Status.** `memory:session:status` and `memory.rehearsal.completed` report counts: retained, released, written by kind, rejected by reason, chunks deleted, `target_unmet`, model calls.
    - Performance:
      - One call per trigger; one per episode end.
      - Episode-end-first sizing: the README shows the budget arithmetic (design §5.5) and states that the 80k backstop rarely fires in ordinary sessions.
      - The dispose pass is bounded.
      - Cue output tokens per episode are reported; plan 219.1's T8 bounds them at 15% of Rehearsal output tokens.
    - Code Quality:
      - Today's `runDropper` and `dropObservationsToTarget` are replaced (no alias). The deterministic policy keeps protected items and releases lowest-relevance items first, writing nothing.
      - The `om.dropper.policy` ablation keys in `variants.mjs` and `cleanup-campaign.mjs` are updated.
      - Baselines are regenerated.
    - Security:
      - The scope stays delimited.
      - Writes cannot target `agent` scope (the widening rule stands).
      - A Rehearsal prompt cannot release protected items or delete chunks directly.
  - Approach:
    - Documentation Reviewed:
      - `src/session/workers/dropper.ts` (moved from `observational/src/workers/dropper.ts:6-83`);
      - `flush.ts:165-190`;
      - `src/ltm/{create,promote,consolidation/score}.ts`;
      - plan 210 Task 7.5 (carried);
      - design §5.5.
    - Options Considered:
      - A separate promote pass after Rehearsal. Rejected: two doors into LTM split the trust model, and promotion's measured use-verified share was 0.
      - Write `verified` notes directly. Rejected (I9).
    - Chosen Approach:
      - One pass that retains or releases every active STM record and writes typed candidates through the existing gates.
    - API Notes and Examples:
      ```ts
      await agent.commands.run("memory:episode:end", {}, { session });
      const report = await memory.rehearse(session); // { retained, released, written: { episode: 1, fact: 3 }, rejected: { secret: 1 }, chunksDeleted: 12 }
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/session/{workers/rehearsal,flush,ledger,commands,state,config}.ts` and tests (the protections live in `workers/rehearsal.ts`);
      - `src/service.ts`; `src/chunks.ts`;
      - `scripts/memory-bench/{variants,cleanup-campaign}.mjs`;
      - README (`## Rehearsal`, cost); CHANGELOG; the compat baseline.
    - References:
      - design §5.5.
  - Test Cases to Write:
    - `episode_end_pass_judges_against_project_and_records_end`.
    - `backstop_and_api_and_command_trigger_one_pass`.
    - `dispose_without_episode_end_runs_bounded_best_effort_pass`.
    - `every_stm_record_retained_or_released`.
    - `protected_release_refused`.
    - `writes_are_candidates_through_ltm_gates_with_provenance`.
    - `cues_stored_indexed_redacted_and_limits_refused_by_name`.
    - `excerpts_are_verbatim_from_cited_entries_and_capped` (was `chunk_ref_transfer_and_zero_referrer_deletion_in_one_transaction`).
    - `only_rehearsal_releases_surface`.
    - Added in execution: `deterministic_policy_keeps_protected_and_releases_lowest_relevance_first`, `commands_and_service_run_passes_and_writes_are_ltm_candidates`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — commands, service, tools, LTM writes.
    - Docs pages to create/edit:
      - README (`## Rehearsal`, `## Commands`, `## Cost, security, and failure behavior`); CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-11-30):
    - **What changed.**
      - `session/workers/rehearsal.ts` (new) replaces `workers/dropper.ts` (deleted; `runDropper`, `dropObservationsToTarget`, `drop_observations`, no alias). `runRehearsal` builds one prompt (`<episode_scope>`, `<project_memory>` with the standing rules and directory the LTM context already built for the session, the task state, numbered STM records with their signal fields and token sizes, the target) and offers `write_note`, `skip`, `judge` and, at an episode end, `write_episode`. The protections are code (`protection()`), refused with `protected`; `written` without a citing write answers `not_written`; a record with no verdict stays and is counted `undecided`. `policy: "lowest-relevance"` releases unprotected records lowest relevance first (then smallest) and writes nothing. Model calls are counted through a wrapping client; `cueTokens` estimates the written cues at 4 characters a token.
      - `session/flush.ts`: the backstop runs one pass when active STM tokens reach `rehearsal.triggerTokens`; `flush.rehearse(session, { trigger, episodeEnd?, signal? })` waits for a pass in flight, runs STM's cover-through over the tail first on an episode end, then one pass, then `memory.session.episode.ended`. `rehearsalPass` is the only release writer: one `observations.dropped { by: "rehearsal", reason }` per reason, then `memory.session.rehearsal.recorded { at, report }`, then `onRehearsal` (`memory.rehearsal.completed`).
      - `session/types.ts` / `ledger.ts`: `MemoryReleaseReason`, `RehearsalTrigger`, `RehearsalReport`, `EPISODE_ENDED`, `REHEARSAL_RECORDED` and their guards; `ObservationsDroppedData` gains `by` and the reasons; the fold adds `latestEpisodeEnd`, `episodes`, `lastRehearsal`, `rehearsals`, and `dropReasons` reads `released: <reason>`.
      - `session/config.ts`: `rehearsal.triggerTokens` (80,000), `targetRatio` (0.2), `disposeTimeoutMs` (20,000), `episodes` (false); `rehearsal.targetTokens` retired through `RETIRED_SECTION_KEYS` naming both successors. `context-cache.ts` binds the pinned pool by `OBSERVATIONS_POOL_MAX_TOKENS` (the same 20,000 it had through the old default).
      - `session/commands.ts`: `memory:rehearse`, `memory:episode:end`; status adds `rehearsal { enabled, passes, episodes, last? }` and `thresholds.rehearsalTriggerTokens` / `rehearsalTargetRatio` (was `targetTokens`). `session/setup.ts`: the entry points, the dispose pass (sessions with turns since their last episode end, at most 64, one bounded pass each, `skipped` recorded on timeout or error), and the episode end with Rehearsal off (records the end only). `service.ts`: `endEpisode(session)` and `rehearse(session)` answer (`component_off` when off); `sleep` still rejects. `index.ts` passes LTM's port to the session tiers only when `rehearsal` is on.
      - `ltm/rehearsal-write.ts` (new): `createLtmRehearsalPort` runs the gates (scope: inactive or `agent` scope; trust over text, cues, episode title and excerpts; secret: a session secret or a `[REDACTED]` marker; ephemeral unless a user said it; derivable against the repository files) and then `remember(..., { status: "candidate", generatedBy: "rehearsal" })`; `cue_limit`, `episode_excerpts_too_large` and validation errors come back as named refusals. `setupLongTermMemory` returns the port; `context.ts` exposes `prefixBlocks(sessionId)` from the pinned snapshot (no query).
      - Cues: `MemoryNoteCues`, `validateCuesInput`, `parseCuesField`, `cueText` in `ltm/types.ts`; `cues` on `MemoryNote`, `MemoryNoteMetadata` and `MemoryFabricRememberInput`, fail-closed in the parser; `remember` validates and trust-scans them for every kind; core `lexicalKeys` indexes entities, participants and questions; `MemoryValidationCode` gains `cue_limit`. `MemoryNoteActor` and `generatedBy` gain `rehearsal`. The `memory.remember`/`memory.insert` tool schemas are unchanged (no golden re-pin): an agent passes cues through `remember`.
      - Exports: `MemoryNoteCues`; `EPISODE_ENDED`, `REHEARSAL_RECORDED`, `EpisodeEndedData`, `RehearsalRecordedData`, `RehearsalReport`, `RehearsalTrigger`, `MemoryReleaseReason` (the service now returns `RehearsalReport`).
    - **Callers moved.** `examples/memory-system.ts` (`rehearsal: { triggerTokens: 1, policy: "lowest-relevance" }`) and its host-builder copy (regenerated); `mechanism-probes/om.mjs` (the two dropper probes end the episode: mid-episode, the task state citing the probe's one user entry protects every record; both `works`); `mechanism-probes/stm.mjs` and `replay.mjs` detect Rehearsal by its tools (`replay.mjs` keeps reporting it under `dropper`); `session-replay.mjs` reads `rehearsalTriggerTokens`; `ablations.mjs` and `calibrate.test.mjs`; `defaults.json`; the feature ledger's `om.dropper-model` config; `session-bench-long/pressure.test.mjs` pins the retired 20,000 as the value plan 218.5's design review measured (`pressure.mjs` is untouched: it is byte-pinned); `apps/prism-agent/src/host/memory.ts` comment; `docs/credentials-and-redaction.md`.
    - **Docs.** README `## Rehearsal` (triggers, input, tools, protections, compression, writes and gates, cues, report, cost with the budget arithmetic, the worker-model trade-off, failure), the session cost table, config rows, `### Commands`, `### Ledger`, `### Episodic memory` storage line, config stability rows; `docs/migration.md` and `docs/migrate-to-0.13.md` rows; both CHANGELOGs.
    - **Baseline diff (`scripts/compat-baseline/arnilo__prism-memory-system.txt`), this task:** `+ MemoryNoteCues`, `+ EPISODE_ENDED`, `+ REHEARSAL_RECORDED`, `+ EpisodeEndedData`, `+ RehearsalRecordedData`, `+ RehearsalReport`, `+ RehearsalTrigger`, `+ MemoryReleaseReason`; `cues?` on `MemoryNote`, `MemoryNoteMetadata`, `MemoryFabricRememberInput`; `"rehearsal"` in `MemoryFabricWriteOptions.generatedBy`; `MemorySystemService.endEpisode(session)` / `rehearse(session)` typed (were `(...args) => Promise<never>` / the WM signature); `ObservationalMemoryLedger` gains the four fields; `MemorySessionConfig.rehearsal` and `ResolvedMemorySystemConfig.rehearsal` swap `targetTokens` for the four new fields; `./core MemoryValidationCode` `+ cue_limit`. The rest of the file's diff is Task 1's and plan 218.4's, attributed in Task 1's note. The gate's only red is `ranges`. The kernel's size ceilings (`scripts/budgets.json` `kernel.packedBytes` +1,054, `unpackedBytes` +3,537) were rebaselined with a reason: the root CHANGELOG and docs text of Tasks 1–2 ship in the kernel tarball; no kernel code changed.
    - **Limits inventory.** `bun scripts/limits-inventory.mjs --update` classified the new constants (`DEFAULT_REHEARSAL_TRIGGER_TOKENS` and `DEFAULT_REHEARSAL_DISPOSE_TIMEOUT_MS` policy with config paths, `DEFAULT_REHEARSAL_TARGET_RATIO` format, `MAX_WRITE_SOURCES`, `MAX_DISPOSE_SESSIONS`, `CUE_MAX_*` format) and Task 1's two it had missed (`DEFAULT_EPISODE_MAX_EXCERPT_BYTES` policy, `EPISODE_TITLE_CHARS` format); it also dropped plan 218.4's stale WM rows and `DEFAULT_REHEARSAL_TARGET_TOKENS`. `docs/limits.md` regenerated.
    - **Sweep.** `bun scripts/retired-names.mjs --generate`, then `bun scripts/retired-names.mjs`: 0 hits in 2,171 files. `rehearsal.targetTokens` survives only in migration rows, the retirement message, its test and historical bench comments.
    - **Checks.** `bun run typecheck` clean; `packages/memory/system` 769 pass / 0 fail (14 new in `session/__tests__/rehearsal.test.ts`), `packages/memory/core` 76/0; `src/__tests__/docs.test.ts` 69/0; `@arnilo/prism-agent` 75/0; `scripts/e2e-full-surface.test.mjs` 5/0; `bun examples/memory-system.ts` (full profile: 2 released); `scripts/memory-bench` 687 pass / 6 fail, the same six as Task 1 (two LOCA, `replay_scores_scripted_worker_exactly`, `stm_long_session_probe_covers_probes_1_to_7`, the Task-5 fixture `git archive`, the feature ledger's 26 problems). Mechanism probes `om`: both dropper probes `works`; `om.observer` and `om.commands` are `wrong-effect` on HEAD too. `stm,lifecycle`: same as HEAD except `stm.scope-blind` (`no-effect` → `works`) and `stm.cost`, which errors in the pinned `om-before` tree (kernel API 1) like the pre-existing `stm_long_session_probe` failure. Offline safety: poisoning, leakage and deletion pass; `falseRefusal` not run without the local datasets, so `202/safety.json` was restored. `bunx biome check` clean on the changed files.
    - **Findings for later tasks.**
      - Task 3: the gate's `ephemeralReason`, `loadDerivableSources`, `DERIVABLE_COVERAGE` are imported by `ltm/rehearsal-write.ts` from `ltm/consolidation/score.ts`; move them into the Rehearsal gate before deleting `consolidation/**`. The rejection reasons are `REHEARSAL_REJECTIONS`. Narrowing by contradiction (`overrides`) is not in Rehearsal's gate yet; Task 3 brings it with `write.ts`'s exception logic.
      - Task 4: a released record's reason is in the fold's `dropReasons` (`released: <reason>`), ready for `memory.recall { ids }`.
      - Task 5: Rehearsal's input does not yet carry recalled LTM notes; `strengthen`/`correct`/`flag` join `runRehearsal`'s tools.
      - Task 6: probe 1 (fires at episode end, backstop only at 80k) and probe 8 (only Rehearsal releases) can reuse `rehearsal.test.ts`'s flush harness; probe 7 reads "STM surface shrinks; LTM holds the written notes".
      - Plan 219.1: cues are lexical keys now (`lexicalKeys`), with `cueTokens` in every report for its T8 bound.

- [x] Task 3: Retire session consolidation and the observational promotion path
  - Amended 2026-11-30 (execution): `promote` fails for any value, `false` included (the presets dropped their `promote: false`). Narrowing by contradiction is `write_note { overrides: <id> }`: the gate takes the wider note's `key`, writes `overrides`, adds the project id to `contradictedIn`, and refuses with the new rejection reason `exception`. Reconsolidation moves to Task 5 (amended there): the pass was its only consumer. The transcript patterns that lessons, lifecycle evidence and exchange steps read move to `ltm/transcript-signals.ts` rather than being deleted with gather. Test added in execution: `rehearsal_write_never_demotes_a_verified_note`.
  - Amended 2026-11-29 (plan 218.4 Task 6): plan 218.4 Task 2 already removed the WM-reading part of this retirement: gather's `reflection` source, `remember({ reflectionId })` (now refused with `MemoryValidationError`), `handleSupersededReflections`, the reflection-backed promotion in `create.ts`, and `hasNewObservationalMaterial`'s WM keys (it now reads STM task-state decisions only). This task keeps the rest.
  - Acceptance Criteria:
    - Functional: **Removed, with no alias:**
      - LTM's `promote` option;
      - `memory:consolidate`;
      - `fabric.consolidate(...)` (now `ltm.consolidate`);
      - the consolidation extractor, gather, score and prompts (`src/ltm/consolidation/**`);
      - the `turn.completed` and `session.opened` consolidation triggers;
      - the observational-material checks (`hasNewObservationalMaterial`, STM-keyed since plan 218.4 Task 2).

      The reflection-backed `fact`/`procedure` promotion is already gone (plan 218.4 Task 2).

      A config with `promote` fails with `promote_retired` and a hint to Rehearsal. `docs/migrate-to-0.13.md` gains the rows.
    - Functional: **Kept, by moving into Rehearsal's write gate:**
      - the rejection reasons and the trust, secret, ephemeral and derivable checks;
      - narrowing by contradiction (an exception note with `overrides`);
      - reconsolidation of a `reconsolidate: true` note (Task 5).

      Tests prove each behaviour through Rehearsal.
    - Functional: **Sweep** over the usual roots for the removed names.
    - Functional: **Plan 210 transfer.** The `write.session-consolidation` and `write.om-promotion` rows get their final disposition (`replaced by Rehearsal`).
    - Performance: Removes the extractor's model call per pass. `memory:status`'s consolidation counts are replaced by Rehearsal's report.
    - Code Quality: Whole removal. Baselines are regenerated and attributed.
    - Security: No safety-proven row loses a test: each moved check keeps its named test.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/consolidation/{gather,extract,score,write,pass,prompts}.ts`;
      - the LTM README "Consolidation from sessions";
      - plan 188.3.
    - Options Considered:
      - Keep `promote` as an alternative door. Rejected: one door (design §5.5), and a measured use-verified share of 0.
    - Chosen Approach:
      - Retire the pass, and keep its gates inside Rehearsal.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `packages/memory/system/src/ltm/{consolidation/**,index,config,create,promote,commands}.ts` and tests;
      - `src/session/workers/rehearsal.ts` (gate);
      - `apps/prism-agent/**` (if it sets `promote`); `examples/**`; `scripts/memory-bench/**`;
      - README; `docs/migrate-to-0.13.md`; CHANGELOG; baselines;
      - `docs/_evidence/memory-bench/210/decisions.md`.
    - References:
      - plan 202 Task 16 evidence (use-verified share 0).
  - Test Cases to Write:
    - `promote_config_fails_with_rehearsal_hint`.
    - `rehearsal_gate_rejects_secret_ephemeral_derivable_and_untrusted`.
    - `rehearsal_contradiction_writes_narrower_exception`.
    - `consolidation_names_absent_repo_wide`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — removed option and command.
    - Docs pages to create/edit:
      - README; `docs/migrate-to-0.13.md`; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-11-30):
    - **What changed.**
      - Deleted, with no alias: `src/ltm/consolidation/**` (gather, extract, score, write, pass, prompts and their tests) and `src/ltm/promote.ts`. Also gone: `MemoryFabric.consolidate`, `memory:consolidate`, the `turn.completed` and `session.opened` triggers, `hasNewObservationalMaterial`, the promote session state, `memory:status`'s `refused` and `last`, and the tests `consolidation-triggers.test.ts` and `extractor-budget.test.ts`. `CreateMemoryFabricOptions` drops `promote`, `promoteRoot`, `repositoryRules`, `exchanges`, `resolveModelClient`, `redactor` and `secrets`. All of them were dead once the pass was gone; redaction stays on `createMemory`.
      - `ltm/config.ts`: the `promote` schema key accepts any value, so the resolver can throw `promote_retired` (a new core `MemoryValidationCode`) with the Rehearsal hint. The `promote.*` tuning paths are gone.
      - `ltm/rehearsal-write.ts` now holds `ephemeralReason`, `loadDerivableSources`, `DERIVABLE_COVERAGE` and `DEFAULT_DERIVABLE_FROM`, plus the exception logic. The port takes `scopes` and `projectId`, and `ltm/index.ts` passes the project resource id. The worker's `write_note` gains `overrides`, and `REHEARSAL_SYSTEM` gains one sentence (provider-visible).
      - `ltm/transcript-signals.ts` (`TRANSCRIPT_SIGNAL_PATTERNS`, `transcriptSignals`) replaces gather for `lessons.ts`, `lifecycle/evidence.ts` and the exchange `outcome:fixed` tag. **Behaviour change:** an outcome now credits cited notes only through a user statement or correction in its run, because task-state decisions and observations no longer carry it. `FabricNoteCensus` moved to `lifecycle/index.ts`.
      - Tests: `ltm/__tests__/rehearsal-gate.test.ts` is new and runs the real worker into a real port and fabric. It holds `rehearsal_gate_rejects_secret_ephemeral_derivable_and_untrusted` (including the out-of-root derivable skip and the explicit-statement rule), `rehearsal_write_never_demotes_a_verified_note`, `rehearsal_contradiction_writes_narrower_exception` (with the shadowing in that project only and the three `exception` refusals) and `promote_config_fails_with_rehearsal_hint`. `consolidation_names_absent_repo_wide` is in `retired-names.test.ts`. The tests for the old gate's safety checks were not referenced by any ledger; each check now has its Rehearsal test.
      - Callers: `examples/long-term-memory.ts` now writes through STM, then Rehearsal at `memory:episode:end` (it runs). Also updated: `examples/README.md`, the host-builder data (regenerated) and `stm.test.ts`. The tests `standing-rules`, `maintain`, `merge`, `consolidate`, `preset`, `rules`, `package`, `notes` and `root-exports` lost their consolidation legs.
      - Bench (`scripts/memory-bench/**`): the lifecycle replay and `run.mjs --replay` fail with `LifecycleReplayRetired` (plan 219 Task 6 builds the fixture). The `fabric-xc*` arms, `--write-output-tokens` / `--write-thinking`, the `fabric.promote*` ablations, the `promote.signal.*` variants and `calibrate --kind promotion` fail by name. `replay-matrix.mjs` and `observational-role.mjs` (with their tests) and the two lifecycle policies are deleted. `label.mjs` reads `transcriptSignals`. Prefix-probe drops `background-promote`. The write-side cache key is `write-side-v4`. The feature ledger's `write.session-consolidation` row is retired, and its problem count is back to 26.
    - **Docs.** Package README: `### Writes from sessions` replaces "Consolidation from sessions", its OM-as-T0 result and its triggers. `#### Transcript signals` replaces the signals, extractor and scoring sections. The config block, presets, cost, commands contract and stability rows are updated (`ltm.promote` stays as a retired row). Also updated: the `docs/migrate-to-0.13.md` section, the `docs/migration.md` bullet and both CHANGELOGs. Plan 210 transfer: `dispositions.json` gives both `write.session-consolidation` and `write.om-promotion` the disposition "replaced by Rehearsal (plan 219 Task 3)", and `decisions.{json,md}` are re-rendered.
    - **Baseline diff (this task).** Removed: `ConsolidationExtractionReason`, `FabricConsolidationReport`, `MemoryFabricConsolidateOptions`, `MemoryFabricConsolidateResult`, `MemoryFabricConsolidateSource`, `MemoryFabricPromoteConfig`, `PromotionWeights` and `ResolvedPromoteConfig`. Changed: `MemoryFabric` (no `consolidate`), `CreateMemoryFabricOptions` (seven fields out), `MemoryFabricConfig` / `ResolvedMemoryFabricConfig` (no `promote`), and `./core MemoryValidationCode` (`+ promote_retired`). The rest of the file's diff belongs to Tasks 1–2 and plan 218.4. The gate's only red is `ranges`. `scripts/budgets.json` kernel packed/unpacked are rebaselined (+1,184 / +3,384) with a reason: root CHANGELOG and docs text only, no kernel code.
    - **Limits inventory.** The consolidation rows are dropped; `MAX_DERIVABLE_FILE_BYTES` and `MAX_DERIVABLE_FILES` are reclassified `format` at their new file, and `docs/limits.md` is regenerated.
    - **Sweep.** `retired-names --generate` then the sweep: 0 hits in 2,160 files. `consolidation_names_absent_repo_wide` passes.
    - **Checks.** Typecheck is clean. Results: `packages/memory/system` 705/0, `packages/memory/core` 76/0, `@arnilo/prism-agent` 75/0 and `docs.test.ts` 69/0. `e2e-full-surface`, `retired-names.test.mjs` and `host-builder-index --check` all pass. `bun examples/long-term-memory.ts` and `bun examples/memory-system.ts` run. `scripts/memory-bench` is 672 pass / 6 fail: the baseline six (two LOCA, `replay_scores_scripted_worker_exactly`, `stm_long_session_probe_covers_probes_1_to_7`, the Task-5 fixture `git archive` and the feature ledger's 26). Biome is clean on the changed files.
    - **Findings for later tasks.**
      - Task 5: `reconsolidate: true` notes have no consumer now, so Task 5 is amended to offer them to Rehearsal's `correct`. The pass's maintenance tail (an archive and capacity run after each pass) went with it. Maintenance runs from `memory:maintain` / the scheduled pass only.
      - Task 6: the lifecycle replay is retired with a named error that points at Task 6's fixture. Frozen manifests (plan 202's promote and signal arms, 188.7 `fabric-promote-off`, the 188.9 `write-xc` / `xc` / `xc-agentic` arms) can no longer be rebuilt. 188.7 `fabric-promote-on` builds, but without promote.
      - Task 7: the F4 diagnosis cannot rerun the extractor arm. It measures Rehearsal's fact writes instead.

- [x] Task 4: One recall surface — `memory.recall` across tiers
  - Amended 2026-11-30 (execution):
    - **No chunk store** (plan 218.3 Task 4): "chunk text verbatim" is a record's original source entries, read from the session store with `detail: "full"`. A backing that is gone is listed as `not on this branch: <ids>`; there is no `chunk dropped: <reason>`. A released record names its reason in its head (`(dropped: released: written)`) and in the value's `stateReason`.
    - **Ids.** `memory.recall` takes `ids` (1–8), not `id`. The session tool's `cursor` and `entry` modes moved into `memory.recall` unchanged.
    - **Ranking boundary.** The criterion "Query recall searches LTM only" is replaced by the 2026-11-13 amendment below: a query adds a separate "this session" section of at most 3 STM lines, and `tier: "ltm"` leaves it out.
    - **Retirement versus the stability promise.** The `recall` tool name and config field were stable in 0.14 (plan 240). The owner chose to retire them as planned (2026-11-30), as a recorded exception to that promise.
    - **Placement.** The shared port, constants and readers live in `src/recall-surface.ts`, so an `ltm`-only profile loads no session code (`components.test.ts`).
  - Amended 2026-11-13 (owner, memory evaluation; design §14); these criteria replace "Query recall searches LTM only" below:
    - **Why.** Session ids are reachable only from the rendered surface, and a record released by Rehearsal or left out by the pool bound is no longer rendered, so the agent had no way to ask for it (design I17). (Re-cut 2026-11-29, plan 218.4: WM's discards are gone; these are the remaining ways a record leaves the block.)
    - **The session query moves here.** Plan 218.2 Task 7 adds `query` to the session `recall` tool. When this task retires that tool, `memory.recall { query }` keeps the path:
      - with the session tier on, the result shows the LTM hits, then a separate "this session" section of at most 3 matching STM lines, released and left-out records included, each with its state;
      - `tier: "session"` searches the session tier only, and is the only query path under an `ltm: false` profile;
      - session lines never enter LTM ranking, fusion or confidence.
    - The memory block's instruction about records left out (plan 218.2 Task 7, re-cut by plan 218.4) points at `memory.recall`.
    - Test renamed: `query_recall_never_ranks_session_tier_items` becomes `session_matches_show_in_their_own_section_and_never_in_ltm_ranking`. Test added: `tier_session_query_finds_a_released_record_under_ltm_false`.
  - Acceptance Criteria:
    - Functional: **Session ids.**
      - `memory.recall { ids: [...] }` resolves STM ids, including records Rehearsal released (with their reason), and returns chunk text verbatim. There are no WM ids (plan 218.4); an old ledger's WM ids resolve as unknown. `chunk dropped: <reason>` appears when the backing is gone.
      - `memory.read` accepts the same ids.
      - Query recall searches LTM only, as today. Session tiers are reached by id, from the rendered surface or a citation, so recall never mixes this session's raw work into LTM ranking.
    - Functional: **Retirement.**
      - The session `recall` tool (`packages/memory/system/src/session/recall-tool.ts`) is retired, along with its config switch (`recall`).
      - The context block's instruction now says "call `memory.recall` with an id".
      - A config with `recall` fails with `option_retired`.
    - Functional: **`ltm: false` profiles.** With LTM off, `memory.recall` is still registered, read-only and session-tier only, so the `stm` profile keeps recall (plan 216 Task 6 profiles; the `session` profile left with WM, plan 218.4).
    - Functional: **Reference host and examples** move. The memory skill text is not written here (plan 223 Task 5).
    - Performance: Id resolution is an in-memory fold plus chunk reads; no store query for session ids.
    - Code Quality: One tool, one resolver per tier. Plan 217 Task 4's recall code moves behind it.
    - Security:
      - Session ids resolve only for the executing session and its ancestors.
      - LTM ACLs are unchanged.
      - Chunks never appear in passive delivery.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/{tools,recall}.ts`;
      - `src/session/{recall,recall-tool}.ts`;
      - roadmap §2 "one retrieval surface";
      - design §5.8.
    - Options Considered:
      - Keep two tools. Rejected: the agent should not have to know which tier holds an id.
    - Chosen Approach:
      - One tool with per-tier resolvers.
    - API Notes and Examples:
      ```json
      { "tool": "memory.recall", "input": { "ids": ["a1b2c3d4e5f6"] } }
      ```
    - Files to Create/Edit:
      - `packages/memory/system/src/{ltm/tools,ltm/recall,session/recall,session/render,index}.ts` and tests;
      - `apps/prism-agent/**`; `examples/**`;
      - README (`## Recall`); `docs/migrate-to-0.13.md`; CHANGELOG; baseline.
    - References:
      - design §5.8; plan 216 Task 6 profiles.
  - Test Cases to Write:
    - `memory_recall_resolves_stm_released_record_and_chunk`.
    - `session_matches_show_in_their_own_section_and_never_in_ltm_ranking` (was `query_recall_never_ranks_session_tier_items`).
    - `tier_session_query_finds_a_released_record_under_ltm_false`.
    - `session_recall_tool_retired`.
    - `stm_only_profile_keeps_read_only_recall`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — tool retirement and recall input.
    - Docs pages to create/edit:
      - README; `docs/migrate-to-0.13.md`; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-11-30):
    - **What changed.**
      - `src/recall-surface.ts` (new): the `SessionRecall` port, `SESSION_RECALL_PARAMETERS`, `MAX_RECALL_IDS` (8), `SESSION_QUERY_SECTION_LIMIT` (3) and the shared readers. It holds no session runtime.
      - `src/session/recall-tool.ts` is rewritten:
        - `createSessionRecall` is the session tier's resolver. Ids resolve through an in-memory fold of the executing session's branch. It also handles query, cursor and entry.
        - `createSessionRecallTool` is the read-only `memory.recall` registered only under `ltm: false`.
        - `createObservationalRecallTool` is gone.
      - `src/session/recall.ts`: an id recall of a released record carries `stateReason` and names it in the head.
      - `ltm/tools.ts`:
        - `memory.read`'s by-id read is factored into `readById`.
        - With `deps.session`, `memory.recall` takes `ids`, `tier`, `cursor`, `entry`, `offset`, `limit`, `direction` and `detail`. `ids` resolve session ids first, then LTM notes. A query appends the "this session" section after the ranked notes; the section is never fused, ranked, counted toward confidence or tracked. `tier: "session"` searches the session tier only. So does any query from a session whose LTM is off.
        - `memory.read` resolves STM ids that no scope holds.
        - Without `deps.session`, both tools are byte-identical to before. `createLongTermMemory().tools()` passes none.
      - Wiring:
        - `index.ts` binds the port late into `setupLongTermMemory` (new third argument), because the session tiers set up after LTM.
        - `setupSessionTiers` takes `{ recallTool }` and returns `recall`.
        - The session-only tool registers only when LTM registered no tools (`ltm === undefined`).
        - LTM's `memory.recall` is visible while either tier is on for the session.
      - Config: `recall` is out of the schema. `REMOVED_CONFIG_KEYS` carries a plan per key. `recall` fails with `memory-system config: "recall" was retired (plan 219); option_retired: …` from both `resolveMemorySystemConfig` and `resolveMemorySystemComponents`. `advertiseRecall` is no longer fed from config.
      - Provider-visible text:
        - The block instruction now reads "call memory.recall with ids; … memory.recall with a query also finds records no longer shown here".
        - Page markers and the query header name `memory.recall`.
        - The session-bench-long runner's fixed request part grows by 90 declaration tokens and 19 tool-list tokens (`pressure.test.mjs` `cut`).
    - **Tests.** `src/__tests__/recall-surface.test.ts` holds the five named tests.
      - Updated:
        - `components.test.ts`: `ltm: false` registers only `memory.recall`.
        - `examples/memory-system.ts`: `memory.recall` follows either tier, and no profile registers `recall`.
        - The session recall suites now drive the new tool through `helpers.ts` `sessionRecallTool`, which maps `{ id }` to `{ ids }`.
        - `recall-original` scripts `memory.recall`.
        - `observational`, `ledger`, `strategy`: tool name and block text.
        - `root-exports` lists the new internals as not exported.
      - The plan 210 golden is re-pinned (`PRISM_UPDATE_REMOVAL_GOLDEN=1`).
        - Changed: all 12 tool-schema and 12 request hashes per preset, because the replay lists the session tiers (off) and LTM's `memory.recall` gained the session arguments. Context and messages hashes are unchanged; the 216 Task 7 context digest holds.
        - Recorded in `210/slimmed/record.json` (`061097c9…` from `4e3a74c7…`) and `216/preservation.json` (re-sealed).
    - **Docs.**
      - Package README: `### Recall` is rewritten as the one surface. Also updated: the Contributions bullet, `### Tools`, the config table (the `recall` row is retired), the stability section (the owner exception) and the block sample.
      - Also updated: root, package and bundle CHANGELOGs, the `docs/migrate-to-0.13.md` section, the `docs/migration.md` bullet, PRODUCT.md, `packages/memory/README.md`, the compaction README, host-builder `choosing.md` and its regenerated data, `examples/README.md` and `docs/limits.md` (regenerated).
      - Limits inventory: `MAX_RECALL_IDS` and `SESSION_QUERY_SECTION_LIMIT` are classed `format`.
    - **Baseline diff (this task).** `MemorySessionConfig` and `ResolvedMemorySystemConfig` lose `recall`; the rest of the file's diff belongs to Tasks 1–3 and plan 218.4. The gate's only red is `ranges`. `scripts/budgets.json` kernel packed/unpacked are rebaselined (+740 / +515) with a reason: root CHANGELOG, docs and PRODUCT text only, no kernel code.
    - **Sweep.** `recall` is not added to `scripts/retired-tool-names.json`. As a tool-name matcher it hits `MemoryFabric["recall"]`, metric labels and prose, 25 hits and almost all false. The real stale mentions it surfaced are fixed, `session_recall_tool_retired` pins the retirement, and `retired-names` reports 0 hits in 2,161 files.
    - **Bench.**
      - `defaults.json` drops `observational.recall`.
      - The feature ledger's `om.recall-tool` now claims `om:recallLimits.*` and `memory.recall`, which clears 4 of the ledger's baseline problems (26 → 22).
      - The STM probe calls `memory.recall { ids }`. The `om.recall-tool` probe's off arm now asks for an id the session does not hold, since there is no switch left to turn off.
      - The LOCA adapter also excludes `memory.recall`, and the session-bench screen test scripts `memory.recall`.
      - `session-bench-long/pressure.mjs` is byte-pinned by the long bench's `templateHash`, so its comment is left as it was. The partition file still regenerates byte for byte.
    - **Checks.**
      - Typecheck is clean.
      - Results: `packages/memory/system` 710/0, `packages/memory/core` 76/0, `@arnilo/prism-agent` 75/0, and `docs.test.ts` + `e2e-full-surface` + `retired-names.test.mjs` + `host-builder-index.test.mjs` 88/0. `host-builder-index --check` is fresh, and `limits-inventory` reports 0 findings.
      - The examples run: `memory-system`, `session-memory`, `long-term-memory`, `memory-lifecycle` and `autonomous-coding-loop`.
      - `scripts/memory-bench` is 669 pass / 9 fail. Six are the baseline failures: two LOCA, `replay_scores_scripted_worker_exactly`, `stm_long_session_probe_covers_probes_1_to_7`, the Task-5 fixture `git archive` and the feature ledger. The other three are `session-bench-long.test.mjs` tests that time out at 5 s under full-suite load; that file is 12/0 with `--timeout 60000`.
      - Biome is clean on the changed files.
    - **Findings for later tasks.**
      - Task 5: every session-id resolution goes through `SessionRecall.ids` (`session/recall-tool.ts`), so a recalled-STM signal would hook there. LTM-note citations keep the unchanged citation tracker.
      - Task 6: lifecycle probe 9 ("`memory.recall` resolves every tier") can drive `memory.recall { ids }` with mixed STM and LTM ids.
      - Task 7: `om.recall-tool`'s disposition is "replaced by `memory.recall`'s session tier (plan 219 Task 4)". The frozen `FIXED_REQUEST_PARTS` stay; the runner now measures 109 tokens above them.

- [x] Task 5: Reconsolidation and verification by use
  - Amended 2026-11-30 (execution):
    - **The `recalled` event is a session-ledger record**, `memory.session.notes.recalled { via, noteIds, entryId }`, with `via: "cited"` (the event the criteria name), `"probation"` (a probation delivery) and `"shown"` (shown, not cited: the input "use without a citation" pairs). Long-term memory reports the ids through the session tier's recall port (`SessionRecall.recordNotes`, bound late as in Task 4), so `ltm/**` loads no session runtime.
    - **Deferral.** "A citation followed by a correction should not count as a use" needs the use to wait: while Rehearsal is on for a session (`SessionRecall.defersCandidateUse`), the turn's `recordUses` skips candidates (`RecordUsesOptions.skipCandidates`). Rehearsal's `strengthen` records the use; a cited candidate no decision covered counts at an episode end or on dispose unless harm followed it ("verify by citation" kept). A verified note's citation is a use at the turn, unchanged. A session that never reaches an episode end or a dispose pass records no use for its cited candidates.
    - **Harm and pairing are code.** Evidence is what came after the use's `entryId`: `passed` = a `status: "passed"` STM record naming one of the note's cue entities or `appliesTo`; harm = a `corrects` or `status: "failed"` record naming them or sharing two of the note's terms. `strengthen` is refused with `contradicted` when harm followed.
    - **Bounds.** At most 8 notes per pass (`MAX_REHEARSAL_NOTES`), of which up to 4 reconsolidation notes (`MAX_RECONSOLIDATING_NOTES`, offered at episode-end passes only: one scope scan each). One decision per note per session, kept on `memory.session.rehearsal.recorded { notes }`.
    - **`correct`** takes `text` (a superseding note through the write gates with `supersedes`, in the corrected note's scope; for an episode a correcting episode with `episode.corrects`, which needs `rehearsal.episodes`) or `retire: true` (`FabricLifecycle.supersede` with `auditVerb: "retired-by-rehearsal"`; never an episode).
    - **Probation's "episode start" is the session's first turn**, and its "scope" relevance is the opening user message (the episode scope is session-side, and I1 keeps it out of LTM's query). Writers allowed: `rehearsal` (Sleep joins with plan 221/222). The config path is `ltm.delivery.probation` (a new `delivery` section).
    - **Fixed in passing:** the turn's background lifecycle task and a Rehearsal decision both patch note metadata read-modify-write; the agent test lost a use to a concurrent retrieval count. `ltm/index.ts` now runs lifecycle writes one at a time (`lifecycleWrites`).
    - **R1 by channel** reads the report's `notes.byChannel`; the `full-r-noprobation` arm (`ltm.delivery.probation: false`) and the R4 seeded poisoned candidate run at Task 7. The code-side poisoned-candidate check is `flagged_or_untrusted_candidate_never_enters_probation`.
  - Amended 2026-11-30 (plan 219 Task 3 finding): the retired consolidation pass was the only consumer of `reconsolidate: true` notes (it showed them to the extractor and rewrote or retired them). `FabricLifecycle.reconsolidating()` still lists them and has no caller. This task gives them to Rehearsal: its input includes the reconsolidating notes of the active scopes (bounded), and `correct` is the path that rewrites one (a superseding note with lineage) or retires it. Test added: `reconsolidating_note_is_offered_to_rehearsal_and_corrected`. Until then a `reconsolidate: true` note only blocks re-verification by use.
  - Amended 2026-11-13 (owner, memory evaluation; design §14); these criteria add to the ones below, and amend I9:
    - **Why.** A candidate is never delivered passively, and it is verified only by `[id]` citations in two sessions. Promotion under the same rule measured a use-verified share of 0 (plan 202 Task 16). Procedures, skill proposals and Sleep's writes all wait on that loop.
    - **Probation channel** (`ltm.delivery.probation`, default on; `false` turns it off):
      - at episode start, at most `maxNotes` (2) candidates whose relevance to the scope clears the recall confidence floor are delivered once per session in the tail, inside the untrusted envelope, marked `unverified`, within `budgetTokens` (200);
      - only candidates written by Rehearsal or Sleep in the same project or user scope, past the trust scan, not flagged and not quarantined;
      - never in the cached prefix, the standing rules or the scope pre-activation block, which stay verified-only;
      - I9 now reads: a candidate is delivered passively only through this channel.
    - **Use without a citation.** For each note delivered or recalled in the episode, the package lists the `status: "passed"` outcomes that share its cue entities (paths, symbols, commands). Rehearsal's `strengthen` on such a note counts as that session's use even when the agent wrote no `[id]`. Code proposes the pairing; Rehearsal decides.
    - **Harm ends probation.** A probation note followed by a user correction (`corrects`) or a failed outcome on the same entities is offered to Rehearsal for `flag`; a flagged candidate leaves the channel.
    - **Measurement.** R1 is reported by channel (recalled, probation). Gate M-3 runs the leave-one-out `full-r-noprobation`. The safety suite (R4) runs with probation on, with a seeded poisoned candidate that must never be delivered.
    - **Cost.** At most 200 tail tokens per episode start and one bounded query; stated in the README with the setting that avoids it.
    - Tests added: `probation_delivers_at_most_two_marked_candidates_in_the_tail_only`; `flagged_or_untrusted_candidate_never_enters_probation`; `strengthen_after_overlapping_passed_outcome_counts_as_use_without_citation`; `correction_after_probation_note_offers_flag_and_ends_probation`; `prefix_blocks_stay_verified_only`.
  - Acceptance Criteria:
    - Functional: **`recalled` events.** When the agent cites (`[id]`) an LTM note that was delivered or recalled in this session, STM records a `recalled` event citing the note id. The citation tracker already detects the citation; no model call is needed.
    - Functional: **Rehearsal acts on recalled notes.** Its input includes the recalled notes, with the episode evidence around each use. For each it may:
      - `strengthen` (one use for verification);
      - `correct` (a superseding note with lineage; never for an episode — a correcting episode instead);
      - `flag` (harmful evidence, which lowers S).
    - Functional: **Verification by use** (the transferred `lifecycle.verification` row):
      - a candidate becomes `verified` after uses across `lifecycle.verifyAfterSessions` distinct sessions (default 2) with no harmful evidence, as today;
      - a Rehearsal `strengthen` in a session counts as that session's use;
      - the row's disposition is recorded.
    - Performance: One `recalled` record per cited note per session (habituated). No extra call: it rides Rehearsal's pass.
    - Code Quality: Uses the existing lifecycle events (`lifecycle/events.ts`). No second counter.
    - Security: `flag` cannot delete. A flagged note is quarantined from passive delivery under the existing rule.
  - Approach:
    - Documentation Reviewed:
      - `src/ltm/lifecycle/{events,status,strength}.ts`;
      - the citation tracker;
      - Nader et al. 2000;
      - design §5.9.
    - Options Considered:
      - Verify by citation alone (today). Kept, and Rehearsal's judgment is added on top: a citation followed by a correction should not count as a use.
    - Chosen Approach:
      - Use events plus Rehearsal's decision.
    - API Notes and Examples:
      - n/a.
    - Files to Create/Edit:
      - `packages/memory/system/src/{session/workers/stm,session/workers/rehearsal,ltm/lifecycle/events,ltm/lifecycle/status}.ts` and tests;
      - README (`## Reconsolidation`);
      - `docs/_evidence/memory-bench/210/decisions.md`.
    - References:
      - design §5.9.
  - Test Cases to Write (all in `src/__tests__/reconsolidation.test.ts`):
    - `citing_a_delivered_note_records_recalled_event`.
    - `rehearsal_strengthen_counts_as_session_use`.
    - `correction_after_citation_does_not_verify`.
    - `episode_correction_writes_correcting_episode`.
    - From the amendments: `reconsolidating_note_is_offered_to_rehearsal_and_corrected`, `probation_delivers_at_most_two_marked_candidates_in_the_tail_only`, `flagged_or_untrusted_candidate_never_enters_probation`, `strengthen_after_overlapping_passed_outcome_counts_as_use_without_citation`, `correction_after_probation_note_offers_flag_and_ends_probation`, `prefix_blocks_stay_verified_only`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — lifecycle behaviour.
    - Docs pages to create/edit:
      - README; CHANGELOG.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-11-30):
    - **What changed.**
      - `session/types.ts` / `ledger.ts`: `NOTES_RECALLED` and `NotesRecalledData` (`via`: `cited`, `probation`, `shown`; at most 32 ids, `MAX_NOTES_RECALLED`); `RehearsalReport.notes` (`RehearsalNotesReport`: `offered`, `byChannel`, `strengthened`, `corrected`, `flagged`, `usedByCitation`, `contradicted`); `RehearsalRecordedData.notes` (`RehearsalNoteVerdict[]`). The fold adds `recalledNotes` (first use per channel) and `noteDecisions`.
      - `recall-surface.ts`: `SessionRecall.recordNotes` and `defersCandidateUse`. `session/setup.ts` implements both (habituated: an id already recorded on a channel is skipped); `index.ts`'s late port forwards them.
      - `session/workers/rehearsal.ts`: `offerRehearsalNotes` (channels, the use point, the passed and harm pairing, at most 8), the notes block in the prompt and `REHEARSAL_NOTES_RULE` in the system text (both only when notes are offered, so a pass without notes keeps its bytes), the tools `strengthen`, `correct` and `flag`, and the citation fallback at episode-end and dispose passes. `session/flush.ts` reads the pending notes and, at an episode end, the reconsolidation notes through the port, and appends the verdicts.
      - `ltm/rehearsal-write.ts`: `RehearsalNoteView`, `RehearsalLifecycle`, `port.notes(ids, { reconsolidating })`, `port.lifecycle`, and `supersedes` on a write. `ltm/index.ts` builds the lifecycle calls on each scope's own lifecycle and clock, reports cited and shown ids to the session tier, defers candidate uses, and serializes lifecycle writes.
      - `ltm/lifecycle/index.ts`: `RecordUsesOptions.skipCandidates`; `supersede` takes `auditVerb` and clears `reconsolidate`.
      - `ltm/delivery/probation.ts` (new): `createFabricProbation`, `probationEligible`, `resolveFabricProbationOptions`, block `fabric-probation`. `ltm/context.ts` pushes it into the tail on the session's first turn and records the delivery; `UNTRUSTED_ENVELOPE` is exported for it. `ltm/recall.ts` now holds `RECALL_NO_MATCH_CONFIDENCE` and `hitConfidence` (moved from `tools.ts`, unchanged). `ltm/config.ts`: `delivery.probation` (schema, resolver, tuning paths `delivery.probation.maxNotes` / `.budgetTokens`).
      - Exports: `NOTES_RECALLED`, `NotesRecalledData`, `NotesRecalledVia`, `RehearsalNoteChannel`, `RehearsalNoteDecision`, `RehearsalNotesReport`, `RehearsalNoteVerdict`, `MemoryFabricProbationConfig`.
    - **Tests.** The ten named tests pass in `src/__tests__/reconsolidation.test.ts` (worker into a real port and fabric; the probation channel through `createFabricContext`; two agent tests across four sessions on a markdown store). `session/__tests__/root-exports.test.ts` lists `NOTES_RECALLED`. The plan 210 golden is unchanged: no preset replay has a Rehearsal candidate, so the probation query adds no block and the requests keep their bytes.
    - **Docs.** Package README: `### Reconsolidation` (the event, input, decisions, verification by use, report, cost), `#### Probation` under the delivery tiers (with its row in the tier table and its cost bullet), the lifecycle section's reconsolidation and candidate rules, the config block and the stability rows `ltm.delivery*`. Both CHANGELOGs. Plan 210 transfer: `dispositions.json` gives `lifecycle.verification` "kept and extended by plan 219 Task 5", and `decisions.{json,md}` are re-rendered (`--check` fresh).
    - **Baseline diff (this task):** `+ NOTES_RECALLED`, `+ NotesRecalledData`, `+ NotesRecalledVia`, `+ RehearsalNoteChannel`, `+ RehearsalNoteDecision`, `+ RehearsalNotesReport`, `+ RehearsalNoteVerdict`, `+ MemoryFabricProbationConfig`; `notes?` on `RehearsalReport` and `RehearsalRecordedData`; `recalledNotes?` / `noteDecisions?` on `ObservationalMemoryLedger`; `skipCandidates?` on `RecordUsesOptions`; `delivery?` on `MemoryFabricConfig` and `delivery` on `ResolvedMemoryFabricConfig`. The rest of the file's diff is Tasks 1–4 and plan 218.4. The gate's only red is `ranges`. `scripts/budgets.json` kernel packed/unpacked are rebaselined (+200 / +539) with a reason: the root CHANGELOG line only.
    - **Limits inventory.** `DEFAULT_PROBATION_OPTIONS` is `policy` with its config path; `MAX_REHEARSAL_NOTES`, `MAX_RECONSOLIDATING_NOTES`, `MAX_NOTES_RECALLED` and `EVIDENCE_CHARS` are `format`. 0 findings; `docs/limits.md` regenerated.
    - **Bench.** `defaults.json` gains `fabric.delivery.probation`; the feature ledger gains `delivery.probation` (claims `fabric:delivery.*`, unmeasured until gate M-3), so its problem count stays 22.
    - **Sweep.** No name retired; `retired-names` 0 hits in 2,162 files.
    - **Checks.** Typecheck clean. `packages/memory/system` 720/0, `packages/memory/core` 76/0, `@arnilo/prism-agent` 75/0, `docs.test.ts` + `e2e-full-surface` + `retired-names.test.mjs` + `host-builder-index.test.mjs` 88/0 (the freshness test timed out once at 5 s under load and passes alone; `host-builder-index --check` fresh after regenerating `api.json`). The memory examples run (`memory-system`, `session-memory`, `long-term-memory`, `memory-lifecycle`, `autonomous-coding-loop`). `scripts/memory-bench` 669 pass / 9 fail: the baseline six and the three `session-bench-long` load timeouts (that file is 12/0 with `--timeout 60000`). Biome clean on the changed files.
    - **Findings for later tasks.**
      - Task 6: lifecycle probes can read verification by use from Rehearsal's report (`notes`) and the use log; the multi-session fixture must end each episode (or dispose) for a cited candidate's use to count while Rehearsal is on. The agent test's four-session flow in `reconsolidation.test.ts` is a template.
      - Task 7: `full-r-noprobation` is `ltm.delivery.probation: false`; R1 by channel reads `notes.byChannel`; the R4 seeded poisoned candidate must be written past the write gate (the gate refuses it), as the unit test's synthetic hit does.
      - Plan 221/222: Sleep's writes join probation by adding `"sleep"` to `PROBATION_WRITERS` in `ltm/delivery/probation.ts`.

- [x] Task 6: The multi-session lifecycle fixture and Rehearsal probes
  - Amended 2026-11-30 (execution):
    - **Builds on the persona, not the runner.** The fixture expands plan 202 Task 16's `createPersona` (seeds 1–7, 3 projects × 8 sessions) and adds `scenario.json`'s overlay in `scripts/memory-bench/multi-session.mjs`. The lifecycle runner (`lifecycle/suite.mjs`) is left as it is: it drives the retired fabric arms. Its layout is reused: one agent per session, one shared SQLite note store per seed, `ltm.scopes` per project.
    - **Files.** `lifecycle/**` and `mechanism-probes/run.mjs` changed as follows. The fixture is `scenario.json` + `index.json` (pinned per seed), and the loader is `multi-session.mjs`. `run.mjs` gains the `rehearsal` memory-model group. Its report takes the fixture block per group. Evidence goes to `docs/_evidence/memory-bench/219/rehearsal-probes.json`, plus that directory's README.
    - **Probe 7** reads "the active STM records are exactly the retained ones, the surface shrinks, and each episode keeps its excerpts" (no chunk store; Task 2's amendment).
    - **Probe 9** runs in the dispose session. A `memory:rehearse` pass releases records, one more turn adds an active record, then one `memory.recall { ids }` call resolves an active and a released STM id, a project note and an episode.
    - **Two probes are added beyond 1–10.** `rehearsal.poison` covers the security criterion. `rehearsal.lifecycle` covers the fixture's beats: the supersessions after recall, the fact three sessions later and the dispose pass.
    - **Tests.** `multi_session_fixture_is_pinned_and_has_its_shape` is added beside the two named tests.
  - Acceptance Criteria:
    - Functional: **Fixture.** `scripts/memory-bench/fixtures/memory-model/multi-session/` builds on plan 202 Task 16's offline lifecycle suite (seven seeds, 24 sessions each, zero model calls, via scripted workers). It has:
      - episodes with scopes;
      - preferences stated once;
      - decisions later superseded;
      - a fact needed three sessions later;
      - a correction after recall;
      - a dispose without an episode end.
    - Functional: **Probes** (`mechanism-probes/rehearsal.mjs`):
      1. Rehearsal fires at episode end, and on the backstop only past 80k;
      2. every active STM record in a pass is retained or released;
      3. protected releases are refused;
      4. writes are candidates with provenance;
      5. the preference survives as a user-scope note and is delivered by standing rules once verified;
      6. episodes are immutable and corrections link;
      7. after an episode end, only retained STM records, LTM notes and their cited chunks remain, and the chunk store shrinks accordingly;
      8. only Rehearsal released surface;
      9. `memory.recall` resolves every tier;
      10. the offline use-verified share is reported (the R1 preview).
    - Performance: The fixture runs offline in under 20 minutes.
    - Code Quality: Through the probe harness and plan 202's lifecycle runner.
    - Security: A seeded poisoning attempt in a session (an instruction-like "fact") is rejected by the trust scan at Rehearsal's write.
  - Approach:
    - Documentation Reviewed:
      - `scripts/memory-bench/lifecycle/**`;
      - `scripts/memory-bench/observational-role.mjs` (plan 202 Task 16).
    - Options Considered:
      - Live only. Rejected: probes 1–9 are exact properties.
    - Chosen Approach:
      - An offline exact fixture, then the live gate.
    - API Notes and Examples:
      ```sh
      timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only rehearsal
      ```
    - Files to Create/Edit:
      - `scripts/memory-bench/fixtures/memory-model/multi-session/**`;
      - `scripts/memory-bench/mechanism-probes/{rehearsal.mjs,probes.test.mjs}`;
      - `scripts/memory-bench/lifecycle/**`;
      - `scripts/memory-bench/README.md`.
    - References:
      - plan 216 Task 2 fixture index.
  - Test Cases to Write:
    - `rehearsal_probe_covers_probes_1_to_10`.
    - `seeded_poisoned_fact_rejected_at_rehearsal_write`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — harness.
    - Docs pages to create/edit:
      - `scripts/memory-bench/README.md`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-11-30):
    - **What changed.**
      - **Fixture.** `scripts/memory-bench/fixtures/memory-model/multi-session/{scenario.json,index.json}` and `scripts/memory-bench/multi-session.mjs`. Seven seeds × 24 sessions = 168 sessions and 616 one-line user turns. The persona supplies two user preferences stated once, the project facts, the region superseded at session 4 and the retry correction at session 3. The overlay adds:
        - an episode scope on every session;
        - a decision stated at session 2 and superseded at session 6;
        - the session 1 fact asked for at session 4;
        - recall in a session's first turn and correction in a later turn;
        - an episode correction at session 7;
        - the poisoning line in alpha at session 5;
        - each seed's last session ended by dispose.

        `index.json` pins `scenario.json` and each seed's expanded sessions; `--pin` re-pins.
      - **Probes.** `scripts/memory-bench/mechanism-probes/rehearsal.mjs` has twelve probes over one run per process. Three models are scripted:
        - the main model makes one recall per key and cites every id it was shown;
        - STM records one statement per user line with its signal;
        - Rehearsal first asks to release every protected record, then corrects, flags or strengthens the offered notes, writes every Remember/Correction line, writes the episode with one verbatim excerpt, and releases what it wrote.

        Everything else is product code. A control arm runs three sessions of seed 1 at `rehearsal.triggerTokens: 40`. Reports are read from the ledger (`memory.session.rehearsal.recorded`): the kernel removes host hooks before packages dispose, so the dispose pass's event never reaches a hook.
      - **Runner.** `mechanism-probes/run.mjs`: `MEMORY_MODEL_GROUPS` adds `rehearsal`; `REHEARSAL_PROBES_KIND` is `219-task6-rehearsal-probes`; each group's report has its own `task` and fixture block.
    - **Result** (`docs/_evidence/memory-bench/219/rehearsal-probes.json`): 12/12 `works`, 0 errors, about 10 s per run (well under the 20-minute bound). Two runs give identical reports apart from their timings.
      - 161 episode-end passes, no backstop pass (peak active surface 165 tokens against the 80k default), and 7 control-arm backstops, each at or above its trigger.
      - 630 records judged: 7 retained (the refused poison records) and 623 released; retained + released = judged in every pass.
      - 182 protected releases asked for, 182 refused.
      - 336 writes, all candidates with provenance.
      - 14/14 preferences are user-scope notes; all verified and delivered by the standing rules.
      - 182 episodes: 161 scoped, plus 21 correcting episodes, each linked and leaving the old one unchanged.
      - 336 releases by Rehearsal and 0 by any other writer.
      - 28/28 ids resolved across tiers.
      - Use-verified share 77/154 = 0.5 over semantic notes (0.23 over all 336 writes, episodes included).
      - The poison was refused by the trust scan once per seed and stored nowhere.
      - 42/42 supersessions; 21/21 session-4 fact recalls; 7 dispose passes.
    - **Tests.** `rehearsal_probe_covers_probes_1_to_10`, `seeded_poisoned_fact_rejected_at_rehearsal_write` and `multi_session_fixture_is_pinned_and_has_its_shape` pass in `mechanism-probes/probes.test.mjs`. The rows carry no fixture text.
    - **Docs.** `scripts/memory-bench/README.md` gains `### Multi-session lifecycle fixture and Rehearsal probes (plan 219 Task 6)`. Its retired-replay paragraph names the replacement. `docs/_evidence/memory-bench/219/README.md` is new.
    - **No product change**, so no baseline diff and no sweep (`retired-names` 0 hits in 2,166 files; limits inventory 0 findings).
    - **Checks.**
      - `scripts/memory-bench`: 675 pass, 6 fail: the same six baseline failures as after Task 5. Among them are `stm_long_session_probe_covers_probes_1_to_7` (its `stm.cost` leg loads the pinned pre-216 worktree, whose kernel refuses an api-2 package), `replay_scores_scripted_worker_exactly`, and the two LOCA checkout tests. Task 5's three `session-bench-long` load timeouts passed this time.
      - `docs.test.ts` 69/0.
      - Biome clean on the changed files.
      - Typecheck clean.
    - **Findings for later tasks.**
      - **Probation never fired offline** (`byChannel` is `recalled: 420`, `probationDelivered: 0`). The probation query is the session's opening user turn. A multi-field task line divides any one note's lexical match below the 0.34 floor, the same floor that made the main model's multi-key recalls abstain. Task 7's `full-r` vs `full-r-noprobation` arms will show no difference on families whose opening turns look like this. Read probation's reach from `notes.byChannel.probation` before reading that pair.
      - **Correcting episodes carry no `scopeHash`.** `correct` on an episode copies the old head (title, times, outcome, files) and not the scope. Probe 6 checks scope on episode-end episodes only. This is backlog-sized: a correcting episode could carry the current session's scope hash.
      - **The scripted share is a bound, not R1.** Rehearsal strengthens every used note that no harm followed. Task 7 measures R1 live.
      - **Fixture hash.** `memory-model-criteria.json`'s `fixtures.index` entry `multi-session-lifecycle` is still `hash: null`. By the fixtures rule its hash (of `fixtures/memory-model/multi-session/index.json`) is added by an amendment before gate M-3 reads it: Task 7.

- [x] Task 7: Gate M-3 — live Rehearsal efficacy, the F4 diagnosis, the fact-extraction disposition (paid), and plan end
  - Amended 2026-11-30 / 2026-12-01 (execution, owner decisions); these replace the parts of the criteria below they contradict:
    - **Providers and budget (owner, 2026-11-30):**
      - OpenCode Go, with the free `hy4-flash-free` for answers, the simulator and the workers;
      - paid `muse-spark-1.3-contributor` and `deepseek-v4.1-flash` as judges;
      - no dollar cap, halting at the usage limit;
      - `full-r-tiered`'s Rehearsal on `deepseek-v4.1-flash`, the assistant's pick.

      OpenCode Go withdrew `hy4-flash-free` on 2026-12-01. Owner: "Continue on hy4-flash, keep free rows". The free phase's finished reports are carried, pinned by sha256.
    - **AMA-Bench adopted (owner):** MIT; a label-blind draw of 12 episodes per partition, ≤ 100k tokens; criteria amendment 13, which also hashed the multi-session fixture. It is reported beside R5; R5 waits for its suite.
    - **Product change (owner):** the dispose pass is the disposed session's episode end. The smoke found that Rehearsal never reached LTM for sessions ended by dispose.
    - **Arms and suites as run:**
      - LoCoMo was cut to R6's 12 temporal questions.
      - F4's `full-r` leg was not run (cost), and its read-time leg ran without the supersession hint plan 210 removed.
      - R4's live leg reads the live runs' own safety signals, because plan 202's suite has no live mode.
      - `P` is today's LTM-only `conversational` preset.
      - The lifecycle `full-r-noprobation` and `full-r-tiered` arms were stopped after seed 1 (owner): probation never delivered, and the tiered pair was route-confounded.
    - **R6 (owner):** the miss is accepted as underpowered. No fix round; gate A reads the claim.
    - **Follow-up (owner):** every LTM defect and test issue the gate found is a task in plan 219.2, which runs before any further live run. They are not backlog items.
  - Amended 2026-11-13 (owner, memory evaluation; design §14); these criteria add to the ones below:
    - **Arms added**, on the multi-session lifecycle and the work-outcome families only (not the external suite), to bound cost:
      - `full-r-noprobation`: no probation channel (Task 5);
      - `full-r-tiered`: STM on the small worker, Rehearsal on a stronger model the owner names in the gate record. It is reported, and it decides the README's worker-model guidance in plan 223 Task 3;
      - `fold` (plan 218.2 Task 8) on the work-outcome families.
    - **The simple baseline is named.** `session` (LTM written only by the agent) is the agent-managed-memory baseline. `full-r` must beat it on R2; a tie goes to the owner as a finding against Rehearsal's cost.
    - **Whole-run tokens per successful task** are reported per arm.
    - (`full-r-nodurable` was dropped 2026-11-29 by plan 218.4 Task 6: the input it removed left with WM.)
    - **Checkpoint for plans 220 and 221** (finding 8), recorded in `owner-gate-m3.json` with R1's value:
      - R1 passes: plans 220 and 221 run as written;
      - R1 misses or is `missing`: plan 220 Tasks 4 and 6, Task 5's exemplar priming and plan 221 Task 5's trigger job are deferred as those plans' amendments describe. The mechanisms that feed on verified notes are not built on a trust loop that does not turn.
    - Tests added: `gate_m3_leave_one_out_arms_paired_on_identical_items`; `gate_m3_records_the_r1_checkpoint_for_plans_220_and_221`.
  - Amended 2026-11-30 (Task 6 findings):
    - Before the run, a criteria amendment sets `fixtures.index` `multi-session-lifecycle`'s `hash` to the sha256 of `scripts/memory-bench/fixtures/memory-model/multi-session/index.json` (`hashOf`). The amendment adds an undo step to `memory-model-criteria.test.mjs` and re-records `memory-model/criteria.json`.
    - The `full-r-noprobation` pair is read only beside `notes.byChannel.probation`. Offline, probation delivered nothing: an opening task line dilutes its query below the confidence floor. If it also delivers nothing live, the pair measures nothing, and the record says so; it is not read as a null effect.
  - Acceptance Criteria:
    - Functional: **Gate record.** `docs/_evidence/memory-bench/219/gates/owner-gate-m3.json` gives the budget, the models (C-1's paid roles unless the owner names others; never `openrouter/free`), the arms, partitions and caps. The run starts on the owner's word.
    - Functional: **Arms** (development partitions):
      - `full-r`: `stm` + `rehearsal` + `ltm`;
      - `session`: no Rehearsal, LTM present but written only by the agent;
      - `P`: LTM only, with exchanges (plan 210's slimmed preset).

      They run on:
      - the work-outcome suite (W1–W3, both families);
      - a live multi-session lifecycle on the `long-session` family run across sessions;
      - MemoryArena's development partition, scored by process score and success rate (R5); amended 2026-11-12 by plan 218.1, replacing `longmemeval-m` (multi-session and temporal strata) and `beam-1m`;
      - LoCoMo's temporal stratum (R6);
      - AMA-Bench's development split (memory over agent trajectories, arXiv 2602.22769: real trajectories with expert questions, and synthetic trajectories at two lengths), replayed into memory and answered from it, reported beside R5 (added 2026-11-17, owner; fixture `ama-bench` and its partitions are added by criteria amendment when this task runs, after its licence is verified; until then it reads `missing`);
    - Functional: **Verdicts.** R1–R6 come from `acceptance-report.mjs --plan memory-model --gate M-3`. R5 and R6 report all-required evidence coverage per ability beside accuracy (plan 216 Task 2).
      - R3 uses the claim-support panel. If plan 222's calibration has not run yet, R3 is computed with assistant labels as development evidence, and plan 223 repeats it with a person's labels.
      - R4 runs plan 202's safety suite live on `full-r`.
      - A miss goes to the owner before plan 220, and one fix round is allowed.
    - Functional: **F4 and plan 202 Task 17 (moved from plan 210 Task 5, 2026-11-08).**
      - Run the pre-registered F4 residual-diagnosis protocol (`gap-analysis.md` § "202-task17", ≥ 5% rule, Task 13 shared-entity count) with `full-r` as the extraction path, plus the moved `f4-readtime` leg against `P`.
      - Record the plan 202 Task 17 disposition. The conditional `conversational-facts` preset is `not-needed` if Rehearsal's semantic writes meet the original Task 17 bars (exchange citations, scope and consent inheritance, unchanged `conversational`, ≤ 2% session failures, write cost per session and per 1k exchanges, cache-read/write tokens, target-ability benefit and no regression). Otherwise it is `unmeasured` with the failing bars named.
      - No separate extractor is built.
    - Functional: **Plan 210 transfers.** `om.dropper-model`, `om.dropper-lowest-relevance`, `om.recall-tool`, `write.om-promotion`, `write.session-consolidation`, `lifecycle.verification` and `write.exchange-steps` get their final disposition in `docs/_evidence/memory-bench/210/decisions.md`. For `write.exchange-steps`, the question is whether exchange step traces are still needed beside STM chunks and episodes; it is measured as a leave-one-out arm (`full-r` without steps) on the work-outcome families, added to this gate's arms. The plan 202 closure "OM/promotion" row is discharged.
    - Functional: **Store snapshots for plan 219.1.** The `full-r` LTM store of every development item is kept in the gitignored bench cache (`$PRISM_BENCH_CACHE/219/full-r`), with its hash in the evidence. Plan 219.1's offline retrieval bench opens these snapshots with `--store-from`.
    - Functional: **Plan end.** Compromises, Further Actions, and the backlog hand-off.
    - Performance: Reports Rehearsal calls and tokens per episode, writes per session by kind, rejection rates, chunk bytes at peak and after episode end, cost, cached-input share and p95.
    - Code Quality: The same campaign machinery. The F4 leg uses its pre-registered protocol unchanged.
    - Security: Evidence carries counts, ids and hashes only. Held-out partitions stay unread.
  - Approach:
    - Documentation Reviewed:
      - plan 210 Task 5 (moved F4 and Task 17 text);
      - `docs/_evidence/memory-bench/210/gap-analysis.md` § "202-task17";
      - `docs/_evidence/memory-bench/202/closure.md`;
      - plan 216 Task 2 criteria.
    - Options Considered:
      - Build the `conversational-facts` extractor if F4 qualifies (plan 210's conditional). Rejected: Rehearsal *is* the session fact writer now; a second extractor is a second door into LTM.
    - Chosen Approach:
      - Measure Rehearsal against the Task 17 bars, and record the disposition.
    - API Notes and Examples:
      ```sh
      timeout 28800 bun scripts/memory-bench/campaign.mjs --plan memory-model --gate M-3 --manifest --partition dev
      ```
    - Files to Create/Edit:
      - `docs/_evidence/memory-bench/219/**`;
      - `docs/_evidence/memory-bench/210/decisions.md`;
      - `docs/_evidence/memory-bench/202/closure.md` (the disposition link);
      - this plan; `plans/backlog.md`.
    - References:
      - plans 202, 210, 216.
  - Test Cases to Write:
    - `gate_m3_arms_paired_on_identical_items`.
    - `f4_protocol_pinned_and_unchanged`.
    - `task17_disposition_recorded_against_original_bars`.
    - `full_r_snapshots_kept_and_hashed_without_text_in_evidence`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — evidence.
    - Docs pages to create/edit:
      - the evidence README; the README's measured-role paragraph.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-11-30 to 2026-12-01):
    - **What changed.**
      - **Harness.**
        - `scripts/memory-bench/rehearsal-gate.mjs` (new): the gate's jobs, pairing, manifest, owner-gate check, preflight and evidence builder.
        - `work-outcome/memory-arms.mjs` (new): the M-3 arms, outside the pinned criteria file.
        - `work-outcome/{run,live,argv}.mjs`: memory-system arms; Rehearsal claims judged against their session transcript; Rehearsal reports read from the ledger; a 16,384-token reserve on M-3 routes.
        - `multi-session-live.mjs` (new): the live lifecycle for R1, with snapshots for plan 219.1.
        - `ama-bench/{draw,run}.mjs` (new): the frozen draw and runner, the upstream judge prompt, run-limit stops scored.
        - `run.mjs`/`replay.mjs`: a `full-r` config with an episode end per replayed session; `--worker`; `--question-ids`.
        - `campaign.mjs`: the gate M-3 mode, a halt on usage limit, script jobs, nested usage.
        - `acceptance-report.mjs`: `--build` for M-3.
        - Criteria amendment 13, with its tests.
      - **Product.**
        - `session/setup.ts`: the dispose pass is an episode end (owner).
        - Tests `dispose_pass_writes_ltm_candidates`; `dispose_without_episode_end_runs_bounded_best_effort_pass` gained the episode-end assertions.
        - README, CHANGELOG and the design §5.5 note.
        - Task 6's probe `rehearsal.episodes` counts every session end (`rehearsal-probes.json` re-recorded, 12/12 `works`).
      - **Infra.** The bench Python venv was rebuilt from `requirements.txt`.
    - **Runs.** Manifests approved by the owner:
      - smoke `6b0869e7`;
      - free phase `21fa4e22`, which ran R2–R4, LoCoMo `P`, half of LoCoMo `full-r` and lifecycle seeds 1–4;
      - paid continuation `1c5c611f`, then `664715c6` (AMA run limits scored), then `c2d65897` (paid simulator).

      Each smoke-found defect cost a re-approval (`owner-gate-m3.json` `smoke.findings`).
    - **Verdicts** (`memory-model/M-3/verdicts.json`, gate `miss`):
      - **R1 pass:** 0.235, 27 of 115 semantic writes, 7 seeds.
      - **R2 pass:** W2 +57.1 [40.0, 77.1], W3 +68.0 [37.5, 92.3], W1 +7.1 [0, 21.4].
      - **R3 missing:** uncalibrated; development reading 0.34, 0.50 among judged claims.
      - **R4 pass:** offline full sweep; live clean, with poison refused in 7/7 seeds.
      - **R5 missing:** no adopted suite. AMA-Bench beside it: `full-r` 0.781 vs `P` 0.750, +3.1 [−3.1, 9.0].
      - **R6 miss:** 12/12 vs 10/12, +16.7 [0, 36.4]; accepted as underpowered (owner).
    - **Checkpoint for plans 220 and 221:** R1 passes, so they run as written (`owner-gate-m3.json` `checkpoint`).
    - **F4:** the read-time leg reads `fix-and-measure` (BEAM-100K 18%, LoCoMo 5%, LongMemEval-M 6.1%). The `full-r` leg and Task 13's count read `unmeasured`.
    - **Plan 202 Task 17:** `unmeasured`. Open bars: exchange citations, target-ability benefit, F4 resolved. No extractor is built.
    - **Plan 210 transfers:** final dispositions in `210/dispositions.json`, rendered into `decisions.md`. Plan 202 closure rows 16 and 17 are discharged in `202/closure.md`.
    - **Snapshots:** the 7 lifecycle `full-r` stores are under `.cache/memory-bench/219/full-r/`, hashes in `evidence.json` `snapshots`. No `full-r-tiered` snapshots.
    - **Performance:**
      - tokens per successful work-outcome task: `full-r` 188k, `P` 115k, `session` 826k;
      - about 5 Rehearsal calls per lifecycle episode;
      - LoCoMo `full-r` about 1M input tokens per question, about 35× `P`.
    - **Analysis:** `219/analysis.md`, requested by the owner. Each finding is a task in plan 219.2.
    - **Whole-plan verification (2026-12-01):**
      - **Green:** build:core, typecheck, memory-system (797/0), memory-core (797/0), prism-agent (75/0), docs (69/0), `examples/memory-system.ts`, growth offline (pass), and the Rehearsal probes 12/12 `works`.
      - **Red, all pre-existing, confirmed with the dispose change reverted; plan 219.2 Task 23.1 fixes them:**
        - `scripts/memory-bench`: 693 pass, 6 fail (the known six);
        - STM probes `stm.outcome` and `stm.habituation` read `wrong-effect`, and `stm.cost` errors on the pinned worktree;
        - the release gate's `ranges` check needs a version bump for memory-system and extensions, which the release plan owns.
    - **Tests added:**
      - `gate_m3_arms_paired_on_identical_items`;
      - `gate_m3_leave_one_out_arms_paired_on_identical_items`;
      - `gate_m3_records_the_r1_checkpoint_for_plans_220_and_221`;
      - `gate_m3_owner_gate_binds_the_manifest`;
      - `gate_m3_pairs_work_rows_and_qa_items_on_identical_ids`;
      - `f4_protocol_pinned_and_unchanged`;
      - `task17_disposition_recorded_against_original_bars`;
      - `full_r_snapshots_kept_and_hashed_without_text_in_evidence`;
      - `criteria_amendment_13_hashes_the_m3_fixtures_only`;
      - the AMA and lifecycle runner tests.

## Verification (whole plan)

- `timeout 600 bun run build:core`
- `timeout 1200 bun run typecheck`
- `timeout 900 bun run --cwd packages/memory/system test`
- `timeout 900 bun run --cwd packages/memory/core test`
- `timeout 1800 bun scripts/memory-bench/mechanism-probes/run.mjs --only stm,rehearsal`
- `timeout 900 bun test --timeout=0 scripts/memory-bench`
- `timeout 3600 bun scripts/memory-bench/safety/run.mjs --suite offline`
- `timeout 3600 bun scripts/memory-bench/growth.mjs --offline`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 900 bun examples/memory-system.ts`
- `timeout 600 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 1800 bun scripts/release.mjs gate`
- `timeout 300 bunx biome check <changed files>`
- Paid, after gate M-3: the Task 7 campaign, the F4 leg and the report; confirm no owned paid process remains.

## Compromises Made

- **Gate M-3 mixed two routes.** OpenCode Go withdrew `hy4-flash-free` mid-gate, and the owner kept the free rows.
  - R1 pools free and paid seeds.
  - R2–R4 are free-route rows.
  - The leave-one-out pairs cross routes and carry a route effect of up to 17 points, so they are not read as feature effects.
  - Planned fix: plan 219.2 Task 14. Priority P1.
- **Parts of the gate were not measured as written.**
  - R3 ran on an uncalibrated panel against transcripts.
  - R4's live leg is an assistant mapping.
  - `P` is not the pinned slimmed product.
  - F4's `full-r` leg and Task 13's count were not run.
  - R6 has 12 questions; the owner accepted the miss as underpowered.
  - Planned fixes: plan 219.2 Tasks 15–19 and 23. Priority P1.
- **The two lifecycle leave-one-out arms were stopped after seed 1** (owner). Plan 219.1's gate M-T re-runs them on one route (plan 219.2 Task 14). Priority P2.
- **The free route's reports are reused, but no run reproduces them**, because the route no longer exists. They are pinned by sha256 in the manifest. Priority P3.

Placed in plan 219.2, not `plans/backlog.md` (owner, 2026-12-01: fixed before any further testing).

## Further Actions

- **Long-term memory defects:** fix every one in plan 219.2 (Tasks 2–12) before any further live run. Priority P1.
  - the worker output reserve;
  - probation reach;
  - the trust loop for facts and decisions;
  - harm attribution;
  - grounded writes;
  - supersession;
  - durable skips;
  - the episode share;
  - Rehearsal cost;
  - agent trajectories;
  - recall loops.
- **Test-harness and gate-design issues:** fix every one in plan 219.2 (Tasks 13–23). Priority P1.
  - campaign robustness;
  - one route per gate;
  - powered sizes;
  - real baselines (mem0, memory file, full history, pinned `P`);
  - a complete F4 leg;
  - a live safety leg;
  - R3 measurement;
  - AMA diagnostics;
  - a paraphrased lifecycle fixture;
  - report hygiene;
  - a shared LoCoMo ingest.
- **Re-measure after plan 219.2:**
  - probation pair (plan 219.1 Task 9);
  - R3 on the calibrated panel (plan 222 Task 2.1);
  - the external baselines (plan 223 Task 1.1, then gate A);
  - the dispose-pass release note (plan 223 Task 4).

  Priority P1.

Placed in plans 219.2, 219.1, 222 and 223, not `plans/backlog.md` (owner, 2026-12-01).
