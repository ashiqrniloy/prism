# Phase 21 Part H — orchestration: budgets that survive a window roll, bounded workflow histories and checkpoints, failures that stop their siblings, resumable delegations, and one transcript kit

## Objectives

- Keep a model-router reservation alive when another call rolls the budget window, and never turn a finished response into an error at settle (`ext-orchestration R3`); fold the four fresh-window blocks into one (simplification).
- Stop the in-memory router store from evicting live budget and rate rows at capacity (`ext-orchestration S4`, `P4` router part).
- Make `maxStateHistory` a window, not a lifetime cap (`ext-orchestration W7`); make checkpoint cost linear over a run (`P1`); check a checkpoint's size before a node is recorded as succeeded and align the default limits (`W6`).
- Cancel sibling work when a node or a fan-out item fails, and enforce `timeoutMs` even when a node ignores its signal (`W8`, `W9`).
- Close the sessions agent nodes open, release a failed attempt's worktree, and continue an interrupted node's session instead of re-sending its input (`W10`, `W12`).
- Stop a `loop` node revisited in a cycle from replaying its last iteration, if plan 249 Task 2 recorded that it does (`W3` class).
- Let a suspended isolated delegate child resume after a restart, and let an async child that suspends return its answer and settle its worktree (`D1`, `D2`).
- Keep advisor per-run caps under more than 16 concurrent runs (`A1`).
- Settle what the approval package does with a tool that declares no effects, and delete its dead grant state (`S3`, simplification).
- Bound root `AGENTS.md`/`SYSTEM.md` layers and release per-session context-file caches (`S5`, `P4` context-files part).
- Make tool-result folding cache its sizes, run its summaries concurrently, and stop retrying a failed summary every turn; run compaction's two summaries concurrently (`P2`, `P3`, `P4` compaction part).
- Replace five copies of "transcript to text" and "last assistant text" with one kernel helper set (REPORT §6.1 transcript rendering), split the three closures the review called too tangled to change safely, and delete the dead code the review listed.

## Expected Outcome

- A call that reserved budget before a window rolled commits its usage after another call opened the new window; a successful turn whose usage cannot be recorded still returns its response, with a status note.
- 5,000 principals on one model in one window keep their spend; the 4,097th new key fails closed with `ERR_PRISM_MODEL_ROUTER_STATE` while no window has expired.
- A cyclic workflow that updates state once per iteration runs past 32 iterations; replay from an evicted version fails with a named error instead of restoring the wrong state.
- Two 600 KB node outputs with checkpoints on fail the second node before its success is recorded, with `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`; a resume does not re-run it in a loop. Default limits no longer contradict each other.
- When one of eight fan-out agent items fails, the other in-flight items are aborted at once. A `functionNode({ timeoutMs: 50 })` that ignores its signal fails at about 50 ms.
- An isolated delegate child suspended before a restart resumes in its recorded worktree; an async child resumed through the `delegate` service delivers its answer to `delegate_wait` and merges its branch.
- Delegate, advisor, and workflows import `renderTranscript`, `messageText`, and `finalAssistantMessage` from `@arnilo/prism`.

This plan implements roadmap **Phase 21 Part H** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). It is released after 0.15.0; no version bump or publish. It changes behavior inside seven packages of `@arnilo/prism-extensions` and adds three pure helper exports to the kernel next to the existing `selectTranscript` export (Task 1). It adds no hook, slot, primitive, `PackageAPI` member, host API, or manifest field, and creates or moves no package, so **there is no phase review task**; Task 1 carries the kernel placement proof. Dependencies: plan **241** (Task 6, the superstep resume ready set) and plan **249** (Tasks 1–6: resume once, child runs per visit, child deltas, durable command runs, router aborts and request caps) must be in the tree before Tasks 2–11; plan **244** (Task 7 rewrites `approval/src/decide.ts`) before Task 15; plan **243** (session-unique tool-call ids) before Task 17. Not in this plan: `ext-orchestration W1` (plan 241), `W2–W5, R1, R2` (plan 249), `S1, S2` (plan 244), `W11` and the feature bullets (plan 276); the "durable approval grants" feature bullet is plan 271's approvals work. The review's probes are in a git-ignored folder, so every scenario is restated below and each defect task turns its probe into a named test first.

Cost knobs: Task 17 runs up to `fold.summaryConcurrency` (default 4) fold summaries at once instead of one at a time; the number of model calls is unchanged, and a failed summary is no longer retried every turn, which removes calls. Task 18 runs the history and split-turn summaries concurrently (two calls, as today). Task 6 lowers checkpoint CPU; no extra writes.

## Tasks

- [ ] Task 1: One transcript kit in the kernel, used by delegate, advisor, and workflows
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism` exports, from `src/agent-session/transcript.ts` beside `selectTranscript` (`src/index.ts:408`):
        - `messageText(message, options?)`: the text blocks of one message joined by `options.separator` (default `"\n"`), with `options.imagePlaceholder` (default `"[image omitted]"`) for image blocks and nothing for other blocks, trimmed.
        - `renderTranscript(slice)`: a `TranscriptSlice` as plain text, summaries first (`Summary of earlier conversation:\n…`), then pinned and other messages as `<role>: <text>`, skipping empty messages.
        - `finalAssistantMessage(history)`: today's internal helper (`src/agent-session/helpers.ts:64-79`) moved to `transcript.ts` and exported. It is what `RunResult.text` is computed from (`session.ts:1014`, `:1022`), so a package's "last assistant text" equals the kernel's.
      - Callers switch and their local copies are deleted: `packages/extensions/delegate/src/context.ts:57-88` (`summarize` transcript and `messageText`), `delegate/src/runtime.ts:218-226` (`lastAssistantText`), `advisor/src/consult.ts:33-50` (`renderSlice`, `messageText`), `workflows/src/loop.ts:56-63` (`lastAssistantText`), `workflows/src/nodes/agent-node.ts:231-245` (`branchRunResult` text). The advisor's exported `renderSlice`/`messageText` (if in the compat baseline) are removed with a baseline regeneration and the sweep.
      - Delegate's summary prompt now joins a message's text blocks with `"\n"` (today `""`); the task note records the byte change in that one model input.
      - Placement proof (`.agents/skills/create-plan/references/prism.md` §1): the helpers operate on kernel types (`Message`, `TranscriptSlice`) that the kernel already selects and exports; three packages need them; no hook, slot, or `PackageAPI` member could carry a pure function; and `RunResult.text` already lives in the kernel, so the kernel is the one place whose definition cannot drift from it. They are not the kernel util subpath of plan 267 (generic helpers such as `isRecord`), because they are transcript semantics.
    - Performance: Unchanged; the same loops in one place.
    - Code Quality: No aliases for the removed package-local names; one definition per helper.
    - Security: n/a — text rendering only; redaction happens before entries are stored, as today.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/transcript.ts:1-210` (`selectTranscript`, `textOf` at `:202`), `src/agent-session/helpers.ts:60-80`, `src/agent-session/session.ts:1010-1025`, `src/index.ts:400-410`
      - `packages/extensions/delegate/src/context.ts:50-95`, `delegate/src/runtime.ts:215-227`, `advisor/src/consult.ts:30-60`, `workflows/src/loop.ts:50-65`, `workflows/src/nodes/agent-node.ts:228-245`
      - REPORT §6.1 (transcript rendering row)
      - `src/__tests__/public-export-contract.test.ts` (root-export freeze)
    - Options Considered:
      - A library subpath in `@arnilo/prism-extensions` (like `store-codecs`) — rejected: `finalAssistantMessage` is the kernel's own definition of `RunResult.text`; a package copy is the drift this kit removes.
      - Leave the copies — rejected: they already differ (separator, image placeholder), so a delegate child and an advisor see the same transcript differently.
    - Chosen Approach:
      - Export three pure helpers next to `selectTranscript`; delete the copies.
    - API Notes and Examples:
      ```ts
      import { finalAssistantMessage, messageText, renderTranscript, selectTranscript } from "@arnilo/prism";
      const text = renderTranscript(selectTranscript(entries, { lastTurns: 4 }));
      ```
    - Files to Create/Edit:
      - `src/agent-session/transcript.ts`, `src/agent-session/helpers.ts` (move), `src/agent-session/session.ts` (import), `src/index.ts`
      - `src/__tests__/transcript-render.test.ts`: new; `src/__tests__/public-export-contract.test.ts` (freeze updated deliberately)
      - `packages/extensions/{delegate,advisor,workflows}/src/…` (the five sites above)
      - `scripts/compat-baseline/arnilo__prism.txt` (three additions) and `arnilo__prism-extensions.txt` (advisor removals, if listed); regenerate with `bun scripts/release.mjs gate --update-baseline`, then `bun scripts/retired-names.mjs --generate`; record the diff and attribution in the task note
      - `docs/sessions.md` or the page that documents `selectTranscript` (grep at execution): the three helpers
      - `CHANGELOG.md`
    - References:
      - REPORT §6.1 (transcript rendering); `ext-orchestration` simplification (transcript bullet)
  - Test Cases to Write:
    - `final_assistant_message_matches_run_result_text`: for a run with text, tool calls, and thinking blocks, `finalAssistantMessage(history).text === result.text`.
    - `render_transcript_orders_summaries_then_messages`, `message_text_uses_placeholder_for_images`.
    - The delegate, advisor, and workflows suites pass; `examples/delegate.ts` and `examples/advisor.ts` run under the examples gate.
    - Kernel size budget and the "kernel imports no package" gate pass in `bun scripts/release.mjs gate`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — three kernel exports
    - Docs pages to create/edit:
      - the `/docs` page that documents `selectTranscript` (find with `rg selectTranscript docs`): add the three helpers in the API page structure
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Model router — one window rule that carries live reservations, and a success that is never turned into an error
  - Acceptance Criteria:
    - Functional:
      - Preconditions: plan 249 Tasks 5 and 6 are in the tree (they edit `settle` and `assertBudget`).
      - One `windowState(entry, input)` in `router/state.ts` replaces the four fresh-window blocks (`:89-99`, `:127-137`, `:163-173`, `:233-242`). When it opens a new window, reservations of the old window that are still live (`expiresAt > now`) move into the new one and count against its capacity. Today `reserveBudget` replaces the state with `reservations: []`, so another call's live reservation is lost.
      - `commitBudget` finds a carried reservation and charges it into the current window.
      - `settle("success")` in `around.ts` never rethrows a usage-recording error (`:197-199`). It records the reserved amount as unknown usage when the commit fails, notes `warn` (`model router could not record usage for <provider>/<model>: <code>`), and the response reaches the caller.
      - Probe `p3.ts` AR6: `budgets: { maxTokens: 1_000_000, windowMs: 60_000, reservationTtlMs: 120_000 }`; call A reserves 1,000; the clock moves 60,001 ms; call B on the same key reserves; A's `recordUsage` of 500 tokens succeeds and the budget shows A's 500 and B's reservation (today A fails `reservation not found; outcome unknown`, `ERR_PRISM_MODEL_ROUTER_STATE`, and a completed response becomes an error).
    - Performance: One function instead of four blocks; no extra state writes.
    - Code Quality: `windowState` is the only place a window opens.
    - Security: Budgets still fail closed where configured; a carried reservation still counts, so a window roll cannot be used to double-spend.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/router/state.ts:54-260` (`consumeRate`, `readBudget`, `reserveBudget`, `commitBudget`, `addUsage`)
      - `packages/extensions/model-router/src/around.ts:140-215` (`settle`)
      - `plans/249-…md` Tasks 5–6
    - Options Considered:
      - Look the reservation up in the previous window on commit — rejected: the previous window's state is gone once replaced; carrying live reservations keeps one source of truth.
      - Keep throwing on a success settle under `budgets.strict` — rejected: the provider already served and billed the response; failing the turn hides it from the user and does not un-spend it.
    - Chosen Approach:
      - One window function that carries live reservations; settle never fails a served response.
    - API Notes and Examples:
      ```ts
      function windowState(prev: BudgetState | undefined, input: { now: number; windowMs: number }): BudgetState; // carries prev.reservations with expiresAt > now
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/router/state.ts`, `around.ts`
      - `packages/extensions/model-router/src/router/__tests__/model-router.test.ts`, `src/__tests__/package.test.ts`
      - `packages/extensions/model-router/README.md` (window rule), `CHANGELOG.md`
    - References:
      - `ext-orchestration R3`; probe `probes/ext-orchestration/p3.ts` (AR6); `ext-orchestration` simplification (fresh-window block repeated four times)
  - Test Cases to Write:
    - `router_reservation_survives_window_roll` (probe AR6): fails on today's store.
    - `router_carried_reservation_counts_against_new_window`.
    - `router_success_settle_never_throws`: a state store whose commit throws; the stream completes and a `warn` note is emitted; fails on today's rethrow.
    - Existing `model-router.test.ts`, `aggregate-accounting.test.ts`, and `examples/model-router-aggregate-budgets.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — budget accounting across window rolls, settle failure behavior
    - Docs pages to create/edit:
      - `packages/extensions/model-router/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Model router store — evict only expired windows, otherwise fail closed
  - Acceptance Criteria:
    - Functional:
      - `evictLruRate` and `evictLruBudget` (`router/state.ts:451-468`) evict only a row whose window has expired (`now - windowStart >= windowMs`), least recently used first. With no expired row, the new key fails with `ModelRouterError("router state capacity exhausted", "ERR_PRISM_MODEL_ROUTER_STATE")`, as circuits already do (`evictClosedCircuit`, `:443-449`). Today a live rate or budget row is evicted and that principal's count and spend reset.
      - The scan is one pass that keeps the best candidate (O(n)), not a sort of the whole map per new key (`:453-466`).
      - The README states the capacity (`maxRateKeys`, `maxBudgetKeys`, default 4,096, `router/limits.ts:9-10`), that it is per process, and that a host with more principals per window sets it higher or uses a durable state store.
      - Scenario: `budgets: { maxTokens: 1000, windowMs: 60_000 }`, `maxBudgetKeys: 4`; four principals each spend 900 tokens; a fifth principal's call fails `ERR_PRISM_MODEL_ROUTER_STATE`; the first principal's next 200-token call is still refused for budget (today the fifth call evicts the first principal and its spend resets to 0).
    - Performance: Eviction is O(n) per new key at capacity instead of O(n log n).
    - Code Quality: One `pickEvictable(records, now)` used by rates and budgets.
    - Security: A caller cannot reset another principal's spend or rate count by creating keys (one per `taskId` or principal).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/router/state.ts:54-100`, `:425-470`; `router/limits.ts:1-20`; `router/router.ts:300-340`
    - Options Considered:
      - Keep LRU eviction and log it — rejected: the limit bypass stays.
      - Grow without bound — rejected: one key per `taskId` makes memory unbounded.
    - Chosen Approach:
      - Evict expired only; fail closed at capacity.
    - API Notes and Examples:
      ```ts
      modelRouter({ budgets: { maxTokens: 100_000 }, limits: { maxBudgetKeys: 50_000 } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/router/state.ts`
      - `packages/extensions/model-router/src/router/__tests__/model-router.test.ts`
      - `packages/extensions/model-router/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration S4`, `ext-orchestration P4` (router eviction sort)
  - Test Cases to Write:
    - `router_capacity_does_not_reset_live_budget` (the scenario): fails on today's LRU eviction.
    - `router_capacity_does_not_reset_live_rate_count`.
    - `router_expired_window_is_evicted_first`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — capacity behavior
    - Docs pages to create/edit:
      - `packages/extensions/model-router/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Model router — the around generator split into selection, stream, and settle
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 2–3 and plan 249 Tasks 5–6 are in the tree.
      - `createModelCallAroundHandler`'s generator (`around.ts:82-367`, cognitive complexity 142) becomes: `selectCandidate` (resolution, fallback list, circuit and budget admission), `streamAttempt` (one attempt's stream with its five flags held in one `AttemptState` object), and `settleAttempt` (the outcome table from plan 249 Task 5 and Task 2's success rule). The generator loops over candidates and calls the three.
      - No behavior change: every model-router suite passes unmodified.
    - Performance: Unchanged.
    - Code Quality: No function in `around.ts` above Biome's cognitive complexity of 25 (checked with `biome lint --only=complexity/noExcessiveCognitiveComplexity` on the file).
    - Security: n/a — structure only.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/around.ts` (whole file); REPORT §5 (router generator row)
    - Options Considered:
      - Leave it — rejected: R1–R3 all sat inside its flags and nested `try/finally`.
    - Chosen Approach:
      - Three functions and one state object.
    - API Notes and Examples:
      ```ts
      for (const candidate of plan) { const attempt = await selectCandidate(…); yield* streamAttempt(attempt); await settleAttempt(attempt); }
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/around.ts`
    - References:
      - `ext-orchestration` complexity ("model-router/src/around.ts:82-367: one generator, five flags, nested try/finally")
  - Test Cases to Write:
    - The model-router suites and `examples/model-router.ts` pass unmodified; a test that had to change is a behavior change and is named in the task note.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — internal structure
    - Docs pages to create/edit:
      - none — no behavior change
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Workflows — `maxStateHistory` keeps the newest versions
  - Acceptance Criteria:
    - Functional:
      - `updateWorkflowState` (`run/validation.ts:43-71`) no longer throws `ERR_PRISM_WORKFLOW_STATE_HISTORY` when `stateVersion + 1 >= maxStateHistory`. It records the new version and, when the history holds more than `maxStateHistory` versions, deletes the oldest version except version 0 (the run's initial state, which plan 249 Task 3 reads for a resumed child's delta).
      - Replay (`replay.ts:90-91`) from a `stateVersionBefore` that was evicted fails with `WorkflowCheckpointError("state version <n> is no longer kept (maxStateHistory <m>)", "ERR_PRISM_WORKFLOW_STATE_EVICTED")`. Today it would silently fall back to `source.value.state`, the current state.
      - The `WorkflowLimits.maxStateHistory` doc comment (`types.ts:321`) and the README say it is the number of versions kept.
      - Scenario (code-read finding, now a test): a cyclic workflow (`a` → gate fails 40 times → `a`) whose `a` calls `updateState` once per visit, default limits. It runs 41 visits and succeeds (today it fails at update 31).
      - `ERR_PRISM_WORKFLOW_STATE_HISTORY` is no longer thrown anywhere; it goes through the retired-names sweep.
    - Performance: Bounded memory per run: at most `maxStateHistory + 1` versions.
    - Code Quality: Eviction lives in the one state update path.
    - Security: n/a — no trust boundary; state bytes and redaction still apply per version.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/validation.ts:43-71`, `run/checkpoint.ts:133`, `:205-213`, `run/main.ts:88`, `:182`, `:478`, `replay.ts:85-100`, `types.ts:315-330`, `limits.ts:22-23`
      - `plans/249-…md` Task 3 (reads `stateHistory["0"]`)
    - Options Considered:
      - Raise the default — rejected: a long-running cycle still hits it.
      - Evict version 0 too — rejected: a resumed nested child computes its delta from it.
    - Chosen Approach:
      - A sliding window that pins version 0; replay fails closed on an evicted version.
    - API Notes and Examples:
      ```ts
      defineWorkflow({ id, revision, nodes, edges, limits: { maxStateHistory: 64 } }); // keeps version 0 and the newest 64
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/validation.ts`, `replay.ts`, `types.ts` (doc comment), `errors.ts` (new code)
      - `packages/extensions/workflows/src/__tests__/cyclic-execution.test.ts`, `composition-replay.test.ts`
      - `scripts/retired-names.json` via `bun scripts/retired-names.mjs --generate` (the retired error code)
      - `packages/extensions/workflows/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration W7`
  - Test Cases to Write:
    - `state_history_is_a_window_not_a_lifetime_cap` (the scenario): fails on today's throw at update 31.
    - `state_history_keeps_version_zero`.
    - `replay_from_evicted_version_fails_closed`.
    - `no_retired_name_in_live_tree` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — limit semantics and an error code
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Workflows — checkpoint cost grows with new data, not with the run
  - Acceptance Criteria:
    - Functional:
      - Each node output is redacted, serialized, and measured once, when the node settles; its byte count is kept on the node state and its serialized form is reused by later checkpoints. Today every checkpoint re-measures every output (`checkpoint-core.ts:74-87`) and stable-stringifies the whole value (`boundCheckpointValue`).
      - Each state history version is serialized and measured once when it is recorded (versions are immutable); `persistCheckpoint` (`run/checkpoint.ts:82-133`) builds the value from the kept serialized parts instead of cloning the whole history (`:133`).
      - The checkpoint size check sums the kept byte counts plus the changed parts; the written bytes are unchanged.
      - The value written is byte-identical to today's for the same run (a golden test over `checkpoint-conformance` fixtures).
    - Performance: For a 200-node DAG with 16 KB outputs, the bytes serialized across all checkpoint writes grow linearly in the node count (instrumented counter), where today they grow quadratically.
    - Code Quality: One `CheckpointParts` cache on the scheduler state; adapters are unchanged.
    - Security: Redaction runs on every part before it is cached; the cache never holds unredacted data.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/checkpoint.ts:70-140`, `checkpoint-core.ts:60-120`, `run/node-execution.ts:244-316`
      - REPORT §4 (workflow checkpoints row)
    - Options Considered:
      - Write history incrementally through the adapter — rejected: every adapter (memory, SQLite, Postgres, JSONL) stores whole values; an incremental format is an adapter contract change.
      - Drop `stateHistory` from checkpoints — rejected: replay needs it.
    - Chosen Approach:
      - Serialize and measure each immutable part once.
    - API Notes and Examples:
      ```ts
      state.parts.outputs.set(nodeId, { json, bytes }); state.parts.history.set(version, { json, bytes });
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/checkpoint.ts`, `checkpoint-core.ts`, `run/main.ts` (state field), `run/node-execution.ts`, `run/validation.ts`
      - `packages/extensions/workflows/src/__tests__/checkpoint-cost.test.ts`: new
    - References:
      - `ext-orchestration P1`
  - Test Cases to Write:
    - `checkpoint_bytes_serialized_grow_linearly`: fails on today's code (quadratic counter).
    - `checkpoint_value_unchanged_by_part_cache` (golden).
    - `checkpoint_parts_are_redacted`.
    - `checkpoint-conformance.test.ts`, `kill-resume.test.ts`, `cyclic-durability.test.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same checkpoints, less CPU
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Workflows — the checkpoint size is checked before success is recorded, and the default limits agree
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 6 is in the tree. Read plan 249 Task 4's note first: if it pulled in the checkpoint-size check under the enabling rule, this task keeps that check, switches its projection to Task 6's kept sizes, and does only the default alignment below.
      - Before `onNodeSucceeded` records a success (`run/node-execution.ts:244-248`), the projected checkpoint size (kept parts plus the new output and the current state) is compared with `maxCheckpointBytes`. Over it, the node fails with `WorkflowRuntimeError("checkpoint would exceed maxCheckpointBytes (<projected> > <max>)", "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS")`; the failure goes through the normal failed path, whose checkpoint (without the output) fits, so the run ends `failed` and a resume does not re-run the node. Today the success is recorded, the checkpoint write throws a fatal error, and every resume re-runs the node and fails again.
      - Default `maxCheckpointBytes` becomes 8 MiB, so one default node output (4 MiB) plus a full default state history (32 × 64 KiB = 2 MiB) fits. The README states the rule `maxNodeOutputBytes + maxStateBytes × (maxStateHistory + 1) ≤ maxCheckpointBytes` for the defaults and that the projection enforces it for host values (plan 239: the host's value is the cap; nothing throws at definition time).
      - Probe `p2.ts` P7: nodes `a → b`, each returning 600,000 bytes, memory checkpoints, default limits. With the old 1 MiB checkpoint limit set explicitly, `b` fails with the named code before its success is recorded, and a `resumeWorkflow` of the failed run does not run `b` again. With the new defaults the run succeeds.
    - Performance: One addition per node settle (Task 6's sizes).
    - Code Quality: The projection is one function in `checkpoint.ts`.
    - Security: n/a — limits only.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/limits.ts:9-28`, `checkpoint-core.ts:60-95`, `run/node-execution.ts:161-253`
      - `plans/249-…md` Task 4 (conditional W6 pull-in)
    - Options Considered:
      - Lower the default node output limit to fit 1 MiB — rejected: runs without checkpoints would lose outputs they handle today.
      - Check at definition time — rejected: plan 239 keeps the host's value as the cap; contradictions are found at run time where the actual sizes are known.
    - Chosen Approach:
      - Project before recording; raise the checkpoint default so the defaults agree.
    - API Notes and Examples:
      ```ts
      // ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS: checkpoint would exceed maxCheckpointBytes (1250000 > 1048576)
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/limits.ts`, `run/checkpoint.ts`, `run/node-execution.ts`
      - `packages/extensions/workflows/src/__tests__/checkpoint-bounds.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (`DEFAULT_MAX_CHECKPOINT_BYTES` value, if the baseline records literal values); regenerate and record the diff
      - `packages/extensions/workflows/README.md` (limits table, the rule, checkpoint write size), `CHANGELOG.md`
    - References:
      - `ext-orchestration W6`; probe `probes/ext-orchestration/p2.ts` (P7); plan 249 Task 4
  - Test Cases to Write:
    - `oversized_checkpoint_fails_node_before_success` (probe P7 with an explicit 1 MiB limit): fails on today's code (fatal after the side effect, re-run on resume).
    - `failed_for_checkpoint_bounds_is_not_rerun_on_resume`.
    - `default_limits_fit_one_max_output_and_full_history`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a default and a failure point
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Workflows — a failure aborts sibling work, and `timeoutMs` is enforced
  - Acceptance Criteria:
    - Functional:
      - Each run creates one internal `AbortController` (`state.runAbort`). Every node attempt's signal combines it with the run signal and the node timeout (`run/node-execution.ts:95-97`); every fan-out item gets an item signal derived from it plus a fan-out controller.
      - The first fatal error of a run (a failed node with no retries left, a fatal checkpoint error, a superstep limit) aborts `state.runAbort` with reason `WorkflowRuntimeError("sibling failed: <node>", "ERR_PRISM_WORKFLOW_SIBLING_FAILED")` before waiting for other workers (`run/superstep.ts:150-156`, `run/scheduler.ts:128-131`). Siblings that stop on this reason are recorded `aborted`, not `failed`, and the run's error stays the first failure.
      - In `runFanOutPool` (`nodes/fan-out.ts:54-95`), the first failing item aborts the fan-out controller before `Promise.allSettled` waits, so in-flight agent items stop. Function items that ignore their signal still finish, and their results are discarded as today.
      - `timeoutMs`: each attempt races its execution against the timeout; at expiry the attempt fails with `WorkflowRuntimeError("node <id> timed out after <n> ms", "ERR_PRISM_WORKFLOW_NODE_TIMEOUT")`, the node's signal is aborted, and retries apply (a timeout is a failure, not a run abort; today a signal-honouring node that throws on the timeout signal's `TimeoutError` is treated the same way, and one that ignores it runs on). The detached attempt's late result or throw is ignored and logged once at `debug` through the emitter.
      - Probe `p2.ts` P6: `functionNode({ timeoutMs: 50, execute: () => sleep 600 then "finished anyway" })` fails at about 50 ms with the timeout code (today it succeeds after 631 ms).
      - Scenario (code-read): a fan-out of eight agent items whose first item fails at once; the other in-flight sessions receive an abort within one event-loop turn (today they run to completion, then their results are discarded).
    - Performance: Failed runs stop sooner; no cost on runs that succeed.
    - Code Quality: One abort source per run; `abortAllSessions` becomes a listener on it.
    - Security: n/a — no trust boundary; less work after a failure.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/node-execution.ts:46-253`, `nodes/fan-out.ts` (whole file), `run/superstep.ts:120-215`, `run/scheduler.ts:50-140`, `util.ts:125-164` (`combineSignals`, `isAbortError`)
    - Options Considered:
      - Kill function nodes that ignore their signal — rejected: JavaScript cannot stop a running promise; racing and discarding is the only bound.
      - Treat a timeout as a run abort — rejected: retries exist for exactly this; an abort is the caller's decision.
    - Chosen Approach:
      - One run-internal abort, a fan-out controller, a race on `timeoutMs`.
    - API Notes and Examples:
      ```ts
      functionNode({ timeoutMs: 5_000, retries: 1, execute: (ctx) => fetchReport(ctx.signal) }); // fails at 5 s, retried once
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/{node-execution,superstep,scheduler,main}.ts`, `nodes/fan-out.ts`, `errors.ts`
      - `packages/extensions/workflows/src/__tests__/fan-out.test.ts`, `run.test.ts`
      - `packages/extensions/workflows/README.md` (`timeoutMs`, failure behavior), `CHANGELOG.md`
    - References:
      - `ext-orchestration W8`, `ext-orchestration W9`; probe `probes/ext-orchestration/p2.ts` (P6)
  - Test Cases to Write:
    - `node_timeout_is_enforced_when_signal_is_ignored` (probe P6): fails on today's code.
    - `node_timeout_is_retried`.
    - `fan_out_failure_aborts_in_flight_items`: fails on today's pool (items run to completion).
    - `dag_failure_aborts_running_function_node_signal`.
    - `siblings_stopped_by_failure_are_aborted_not_failed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — timeout and failure semantics, two error codes
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Agent nodes close what they open and continue what was interrupted
  - Acceptance Criteria:
    - Functional:
      - `executeAgentNode` (`nodes/agent-node.ts:51-188`) closes the session it opened (not one supplied by `node.session`) in its `finally`, also when the node suspends: every resume reopens the session by id (`:77-78`, `run/main.ts:374-392`).
      - A failed attempt that created its worktree (`createdHere`) disposes it before the retry when `node.worktree.dispose` is `"dispose"`, and keeps it with `"keep"` (today's default) — but a retry then reuses that worktree through the new session only if the node supplies the session; otherwise the kept worktree of the failed attempt is recorded in the node's `iterations` record so it is not orphaned silently, and the README says so.
      - An interrupted node resumed with `resumeSession` and no approval (`priorSessionId && !ctx.resume`) calls `session.continue(runOptions)` instead of re-sending the input (`:144-147`). `SessionContinueError` (nothing to continue) with a leaf that changed since the checkpoint reads the result from the branch (`branchRunResult`); with an unchanged leaf it runs the input, as `job.ts:275-295` does.
      - Unverified assumption checked first: an unclosed session keeps its subscribers and per-session hook state (`agent.session()` keeps it in `openSessions` until `close()`, REPORT §3.5). The task note records the measured open-session count after 100 agent-node runs before and after.
    - Performance: Open sessions no longer grow with agent-node runs.
    - Code Quality: The continue-or-run rule is one helper shared with `job.ts`.
    - Security: n/a — lifecycle only.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/nodes/agent-node.ts` (whole file), `job.ts:270-300`, `run/main.ts:360-400`
      - `src/agent-session/session.ts:872-901` (`continue`), REPORT §3.5
    - Options Considered:
      - Close only on success — rejected: a failed or suspended node's session leaks the same way.
      - Dispose every worktree on failure — rejected: `dispose: "keep"` exists so a person can inspect a failed attempt.
    - Chosen Approach:
      - Close what the node opened; dispose per the node's setting; continue instead of re-send.
    - API Notes and Examples:
      ```ts
      agentNode({ agent, worktree: { dispose: "dispose" }, retries: 2 }); // each failed attempt's worktree is released before the next
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/nodes/agent-node.ts`, `job.ts` (shared helper)
      - `packages/extensions/workflows/src/__tests__/agent-node.test.ts`, `agent-node-worktree.test.ts`, `kill-resume.test.ts`
      - `packages/extensions/workflows/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration W10`, `ext-orchestration W12`; REPORT §3.5
  - Test Cases to Write:
    - `agent_node_closes_opened_session`: `agent.inspect()` (or the session registry) shows no open child session after the run; fails on today's code.
    - `agent_node_does_not_close_supplied_session`.
    - `failed_attempt_worktree_disposed_before_retry`.
    - `interrupted_agent_node_continues_not_resends`: the provider sees the input once across the kill and resume; fails on today's `session.run`.
    - `examples/workflow-sqlite-resume.ts` runs under the examples gate.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — session lifetime and resume input
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: A `loop` node revisited in a cycle runs a new visit (conditional on plan 249 Task 2's note)
  - Acceptance Criteria:
    - Functional:
      - Precondition: read plan 249 Task 2's note. If it recorded that a `loop` node revisited in a cycle does **not** replay, this task adds the regression test below and closes with that note. Otherwise the rest applies.
      - The defect, read on 2026-12-05: in superstep mode `onNodeSucceeded` does not reset a loop node's `iteration`/`iterations` (`run/node-execution.ts:279-298` skips loop nodes), so on a revisit `executeNode`'s guard `lastIteration?.done && firstIteration === iterations.length` (`:527-531`) returns the previous visit's last output without running the body. Same class as `ext-orchestration W3`.
      - A loop node's state gains `visitStart` (the iteration index where the current visit began), persisted in its checkpoint record. When a loop node that has succeeded is activated again (`resolvePendingActivations`, `run/superstep.ts:255-290`), `visitStart` is set to `iterations.length`. The replay guard applies only when the last done record's index is at or past `visitStart`; `maxIterations` counts per visit (`iteration - visitStart`); iteration ids keep counting up, so they stay unique in the run.
      - A checkpoint without `visitStart` loads as `visitStart: 0` (today's behavior for a first visit).
      - The crash-resume protection is kept: a run killed after a done iteration was persisted but before the barrier still returns that output once.
      - Scenario: `loop` (body increments a counter, `until` true after 2 iterations, `activation: "any"`) → gate (fails twice, then passes, back edge to `loop`) → `end`; memory checkpoints. The body runs 6 times (today 2, if 249 Task 2 confirms the replay).
    - Performance: Unchanged.
    - Code Quality: The visit rule lives in the loop case and the activation step only.
    - Security: n/a — no trust boundary.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/node-execution.ts:46-160`, `:255-317`, `:524-565`; `run/superstep.ts:240-295`; `run/checkpoint.ts:82-105`; `types.ts` (`WorkflowNodeCheckpoint`)
      - `plans/249-…md` Task 2 (records whether the loop case replays)
    - Options Considered:
      - Reset `iteration` and `iterations` to empty on revisit — rejected: iteration ids would repeat inside one run, and `iterationId` is described as a compensation key.
      - Give each visit a separate checkpoint record — rejected: the node's record is one entry in the run's checkpoint.
    - Chosen Approach:
      - A persisted visit start that scopes the replay guard and the iteration cap.
    - API Notes and Examples:
      ```ts
      // checkpoint node record: { nodeId: "loop", status: "succeeded", iteration: 4, visitStart: 2, iterations: [ … ] }
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/{node-execution,superstep,checkpoint,main}.ts`, `types.ts`
      - `packages/extensions/workflows/src/__tests__/loop.test.ts`, `cyclic-durability.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `visitStart?`); regenerate and record the diff
      - `packages/extensions/workflows/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration W3` (the loop-node case found while drafting plan 249; plan 249 Task 2 tests it)
  - Test Cases to Write:
    - `loop_node_revisit_runs_a_new_visit` (the scenario): fails on today's guard if 249 Task 2 confirmed the replay.
    - `loop_node_crash_after_done_iteration_returns_it_once`.
    - `loop_node_max_iterations_counts_per_visit`.
    - `loop_checkpoint_without_visit_start_loads`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes, if the defect is confirmed — loop revisits
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Workflows run modules — one scheduler shell and a split resume, without dead code
  - Acceptance Criteria:
    - Functional:
      - Preconditions: Tasks 5–10 and plan 241 Task 6 (`resumeReadySet`) are in the tree.
      - The setup and finalization that `run/scheduler.ts` and `run/superstep.ts` repeat (concurrency, nested-depth and node-count checks, `validateState`, bus and emitter, abort listener, terminal persist, `workflow_finished`, the error mapping; about 100 lines) move into one `runSchedulerShell(state, options, body)`; each scheduler keeps only its wave or ready-set loop.
      - `resumeUnleased` (`run/main.ts:248-526`) is split into `loadForResume` (load, hash, ownership, lease), `rebuildNodeStates` (the per-node loop at `:340-400`), the existing `resumeReadySet`, and `applyNestedDeny`. No behavior change.
      - `exactOwnershipKey` (`util.ts:105`, no caller) and `releaseSuccessors`'s unused `emit` parameter (`run/skip.ts:89`, `void emit` at `:105`) are deleted, with their callers updated.
    - Performance: Unchanged.
    - Code Quality: No function in `run/` above cognitive complexity 40 (checked with Biome on the directory); the workflows suites pass unmodified.
    - Security: n/a — structure only.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/scheduler.ts` (whole file), `run/superstep.ts` (whole file), `run/main.ts:248-526`, `run/skip.ts:85-117`, `util.ts:100-110`
      - REPORT §5 (`resumeUnleased` row)
    - Options Considered:
      - Merge the two schedulers into one — rejected: the DAG ready-set and the superstep wave are different algorithms; only their shell is shared.
    - Chosen Approach:
      - Shared shell, named resume steps, dead code removed.
    - API Notes and Examples:
      ```ts
      export async function executeSuperstepScheduler(state, options) { return runSchedulerShell(state, options, superstepWaves); }
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/{scheduler,superstep,main,skip,node-execution}.ts`, `run/shell.ts` (new, tentative name), `util.ts`
    - References:
      - `ext-orchestration` complexity ("workflows/src/run/main.ts:248-526 `resumeUnleased`"; "node-execution.ts … scheduler.ts and superstep.ts repeat about 100 lines"); `ext-orchestration` simplification (dead `exactOwnershipKey`, unused `emit`)
  - Test Cases to Write:
    - Every workflows suite passes unmodified; a test that had to change is a behavior change and is named in the task note.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — internal structure (`exactOwnershipKey` is not exported from the subpath; confirm with the compat baseline)
    - Docs pages to create/edit:
      - none — no behavior change
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Delegate — a suspended isolated child resumes after a restart
  - Acceptance Criteria:
    - Functional:
      - `SuspendedChild` (`delegate/src/runtime.ts:119-126`) gains `worktree?: { path: string; branch: string; parentBranch: string }`, written by `finishLeg` when an isolated child suspends.
      - `resume` (`:719-731`): when no held worktree exists in memory and the record has one, it calls `workspace.worktree.rebind?.({ path, sessionId: childSessionId, branch })` (the method workflows uses, `workflows/src/nodes/agent-node.ts:96-101`). A rebind that is missing, throws, or returns another path fails closed with today's `isolation_unavailable` message; nothing runs in the parent's tree.
      - A child resumed this way settles its branch on completion through `settle` (merge, conflict, refused) as an in-process resume does.
      - Scenario (code-read): a parent with a sync isolated child that suspends; the process ends (the agent is disposed); a new agent on the same store resumes the parent with an approval; the child resumes in its worktree and its branch is merged (today it fails `isolation_unavailable`).
    - Performance: One rebind call per cross-process resume.
    - Code Quality: The record shape change is additive; old records without `worktree` behave as today.
    - Security: A resumed isolated child never writes into the parent's tree; the recorded path is checked by the workspace service, not trusted from the record alone.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/delegate/src/runtime.ts:119-200`, `:480-560`, `:700-812`; `delegate/README.md:147`, `:228-231`
      - `packages/extensions/workflows/src/nodes/agent-node.ts:90-110`; the workspace service's `rebind` (`packages/tools/coding` workspace service; `graft callers rebind --depth all` at execution)
    - Options Considered:
      - Recreate a fresh worktree on the recorded branch — rejected: uncommitted edits in the old worktree would be lost or conflict.
    - Chosen Approach:
      - Record the worktree; rebind through the service; fail closed otherwise.
    - API Notes and Examples:
      ```ts
      { child: "coder", delegationId: "dlg_3_ab12cd34", brief: "Fix the parser", worktree: { path: "/repo/.prism/worktrees/s_9", branch: "prism/s_9", parentBranch: "main" } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/delegate/src/runtime.ts`
      - `packages/extensions/delegate/src/__tests__/isolation-resume.test.ts`: new (tentative name)
      - `packages/extensions/delegate/README.md` (line 147's sentence), `CHANGELOG.md`
    - References:
      - `ext-orchestration D1`; `plans/backlog.md` "Rebind a recorded worktree after a process kill" (done for workflows; this task applies the same rebind to delegate) and "Resume a suspended delegated child" (`plans/backlog.md:668`; the runtime now has `resume`, so the entry is partly stale — the executor checks it after Tasks 12–13 and updates or removes it, naming the change in the task note)
  - Test Cases to Write:
    - `isolated_child_resumes_after_restart`: fails on today's `isolation_unavailable`.
    - `isolated_child_rebind_mismatch_fails_closed`.
    - `old_suspended_record_without_worktree_behaves_as_before`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — cross-process resume of isolated children
    - Docs pages to create/edit:
      - `packages/extensions/delegate/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: Delegate — an async child that suspends returns its answer, and the three leg tails become one
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 12 is in the tree.
      - An async child that suspends is recorded on the parent session like a sync child (`recordSuspended`, today sync only, `runtime.ts:524-530`), with `mode: "async"`, and its delegation entry stays open with status `suspended`: `delegate_wait` reports `suspended` (as today) but no longer releases the entry (`tools.ts:91-99`).
      - The `delegate` service gains `resume({ childSessionId, decisions, session, signal? })`, the runtime's existing `resume` opened to async records. It re-enters `finishLeg`: the answer is stored on the delegation entry, an isolated child's branch is settled, and `delegate_wait` then returns the final text.
      - The README's async paragraph (`README.md:230`) changes from "the host resumes that session directly with `agent.session({ id }).resume(decisions)`" to the service call. A host that still resumes the child session directly gets today's behavior (no answer to the parent), and the README says so.
      - `run`, `runOnAgent`, and `resume` (`runtime.ts:229-912`) share one `runLeg(input)` for the part they repeat (open or reopen, watch, drain events into a `ChildEnd`, last text, close, `finishLeg`).
    - Performance: One retained entry per suspended async delegation until it settles or the parent session closes.
    - Code Quality: One leg tail; `lastAssistantText` uses Task 1's `finalAssistantMessage`.
    - Security: The service resumes only children recorded on the calling session; an unknown id fails closed as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/delegate/src/runtime.ts:483-560`, `:580-700`, `:719-812`, `:815-870` (`start`), `tools.ts:85-175`, `README.md:185-200`, `:226-231`
    - Options Considered:
      - Observe the child session's `run.completed` to catch a host's direct resume — rejected: the child session can be resumed in another agent or process where the parent's runtime is not listening.
    - Chosen Approach:
      - Resume through the service, which owns the delegation; one shared leg.
    - API Notes and Examples:
      ```ts
      await prism.services.consume<DelegateService>("delegate")?.resume({ childSessionId, decisions, session: context.session });
      ```
    - Files to Create/Edit:
      - `packages/extensions/delegate/src/{runtime,tools,service}.ts` (service file name as at execution)
      - `packages/extensions/delegate/src/__tests__/async-suspend.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive service method); regenerate and record the diff
      - `packages/extensions/delegate/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration D2`; `ext-orchestration` complexity ("delegate/src/runtime.ts:229-912: one closure; run, runOnAgent, resume repeat the same leg tail")
  - Test Cases to Write:
    - `async_child_resumed_through_service_delivers_answer`: `delegate_wait` after the service resume returns the child's text; fails on today's released entry.
    - `async_isolated_child_resume_settles_branch`.
    - `async_child_resumed_directly_keeps_old_behavior` (documented limit).
    - The delegate suites and `examples/delegate.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a service method and async suspension behavior
    - Docs pages to create/edit:
      - `packages/extensions/delegate/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: Advisor — per-run caps end with the run, not with the 17th concurrent run
  - Acceptance Criteria:
    - Functional:
      - `createConsultLedger` (`advisor/src/consult.ts:77-100`) drops a run's `consults` and `revised` entries on `run.completed` and `run.failed` for that run id. A suspended run keeps them (its resume continues the same run).
      - The count-based `trim` (`MAX_LEDGER_RUNS = 16`) is replaced by a safety bound of 1,024 runs; past it, the oldest entry is dropped with a `warn` status note naming the bound.
      - Scenario (code-read): 17 concurrent runs on one agent, `maxConsultsPerRun: 1`; run 1 consults, then 16 more runs start and consult; run 1's second consult is refused (today run 1's entry is trimmed and it consults again).
    - Performance: State size follows live runs.
    - Code Quality: Cleanup in the package's own observe hooks.
    - Security: n/a — a cost cap, not a trust boundary.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/advisor/src/consult.ts:60-110`, `advisor/src/index.ts` (hook registration); `src/hooks/catalog.ts:8-31` (`run.completed`, `run.failed`, `run.suspended` observe hooks)
    - Options Considered:
      - Raise `MAX_LEDGER_RUNS` — rejected: any count is wrong under enough concurrency.
    - Chosen Approach:
      - Evict on run end; keep a large safety bound.
    - API Notes and Examples:
      ```ts
      prism.hooks.on("run.completed", (event) => ledger.end(event.runId));
      ```
    - Files to Create/Edit:
      - `packages/extensions/advisor/src/consult.ts`, `index.ts`
      - `packages/extensions/advisor/src/__tests__/consult.test.ts` (or the existing ledger test file)
      - `CHANGELOG.md`
    - References:
      - `ext-orchestration A1`
  - Test Cases to Write:
    - `consult_cap_holds_under_seventeen_concurrent_runs`: fails on today's trim.
    - `consult_ledger_entry_dropped_on_run_end`, `consult_ledger_kept_across_suspension`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — cap correctness under concurrency
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
      - `packages/extensions/advisor/README.md`: only if it states the 16-run bound (grep at execution)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: Approval — what `effects: []` means, stated and tested, and no dead grant state
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 244 Task 7 (token-wise grants) is in the tree.
      - Verified on 2026-12-05, the finding holds only in part: the kernel reports a tool with no `effects` declaration as every kind (`resolveToolEffects`, `src/tools.ts:170-176`, used by `effectsFor` at `src/agent-session/session/assemble.ts:696-699`), and the process driver maps an empty external list to every kind (`packages/hosts/driver-process/src/driver.ts:166-167`). So an undeclared tool is never "no effects". An empty list arrives only from a tool that declares `effects: []` (today `todo`, the coding `ask_user` decision tool, and research `cite`).
      - `decideApproval` (`approval/src/decide.ts:18-19`) keeps allowing a tool that declares `effects: []` in every mode, including `deny`: the declaration is the tool author's statement that it has no side effect. The doc comment and README say this, and that a tool author who is not sure must omit `effects` (which the kernel treats as every kind).
      - A test pins that an undeclared tool is decided as risky (asks in `ask`, denied in `deny`).
      - The `grants` session state (`approval/src/index.ts:162`, written at `:197`, never read) is deleted; grants stay in process memory as today. Durable grants are plan 271's approvals work.
    - Performance: One fewer state write per "always" grant.
    - Code Quality: No new option.
    - Security: The fail-open path the review suspected does not exist for undeclared tools; the test keeps it that way.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/approval/src/decide.ts:1-27`, `index.ts:150-200`, `README.md` (modes table)
      - `src/tools.ts:170-176`, `src/agent-session/session/assemble.ts:696-699`, `packages/hosts/driver-process/src/driver.ts:160-170`
      - `packages/tools/coding/src/agent/todo.ts:175`, `ask-user-decision.ts:389`, `packages/tools/research/src/index.ts:98`
    - Options Considered:
      - Treat `effects: []` as risky (the review's fix) — rejected: `todo` and `ask_user` would be denied in `deny` mode and asked in `ask` mode, for tools that change nothing outside the session; the kernel default already covers the undeclared case the review worried about.
    - Chosen Approach:
      - Keep the declared-empty rule, document it, pin the undeclared case, delete the dead state.
    - API Notes and Examples:
      ```ts
      { name: "todo", effects: [], … }   // allowed in every mode
      { name: "my_tool", … }             // no effects declared → every kind → asks or denies by mode
      ```
    - Files to Create/Edit:
      - `packages/extensions/approval/src/decide.ts` (comment), `index.ts` (grants state removed)
      - `packages/extensions/approval/src/__tests__/approval.test.ts`
      - `packages/extensions/approval/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration S3`; `ext-orchestration` simplification (approval `grants` written and never read); REPORT §3.8 (fail-open defaults row, now resolved as stated)
  - Test Cases to Write:
    - `undeclared_effects_tool_is_denied_in_deny_mode`: guards the kernel default.
    - `declared_empty_effects_tool_is_allowed_in_deny_mode`: pins the documented rule.
    - `always_grant_writes_no_session_state`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — documented rule; one session-state key no longer written
    - Docs pages to create/edit:
      - `packages/extensions/approval/README.md`: the effects rule
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Context files — root layers are bounded, and per-session caches are released
  - Acceptance Criteria:
    - Functional:
      - Root layers (`AGENTS.md`, `SYSTEM.md`, and any configured layer read by `readLayer`, `context-files/src/layers.ts:133-152`) are read through a bounded reader: at most `maxLayerBytes + 1` bytes (new config field, default 65,536). Over the bound, the layer text is cut at the last line break before the bound, followed by `[truncated: <n> bytes omitted from <file>]`, and the package notes `warn` once per file and size. Today the whole file is read and injected (`readFileOrUndefined`, `:176-183`); nested files already have 16 KiB (`nested.ts:18`).
      - `composeSystemPrompt` was checked and does not cap a layer (recorded in the task note with the file read).
      - The per-session caches `sessions` (`index.ts:98`) and `nested-sessions` (`nested.ts:73`) delete a session's entry on `session.closed`.
    - Performance: A layer read is bounded; cache memory follows open sessions.
    - Code Quality: One bounded reader shared by root and nested layers.
    - Security: A repository cannot push an unbounded file into every system prompt.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/context-files/src/layers.ts:120-185`, `index.ts:90-110`, `nested.ts:15-80`, `config.ts:60-80`
    - Options Considered:
      - Skip an oversized layer — rejected: losing all project instructions for one long file is worse than its head; the note names the cut.
    - Chosen Approach:
      - Bounded read with a visible cut; release caches on close.
    - API Notes and Examples:
      ```jsonc
      { "maxLayerBytes": 131072 }
      ```
    - Files to Create/Edit:
      - `packages/extensions/context-files/src/{layers,index,nested,config}.ts`
      - `packages/extensions/context-files/src/__tests__/layers.test.ts` (or the existing layer test file)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive config); regenerate and record the diff
      - `packages/extensions/context-files/README.md`, `CHANGELOG.md`
    - References:
      - `ext-orchestration S5`, `ext-orchestration P4` (context-files caches); REPORT §3.6
  - Test Cases to Write:
    - `root_layer_over_bound_is_cut_and_noted`: a 1 MiB `AGENTS.md` yields at most `maxLayerBytes` plus the marker; fails on today's whole read.
    - `root_layer_read_is_bounded` (spy: bytes read ≤ bound + 1).
    - `session_caches_released_on_close`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a config field and truncation
    - Docs pages to create/edit:
      - `packages/extensions/context-files/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 17: Tool-result folding — sizes cached per call, summaries concurrent, failures not retried every turn
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 243 (session-unique tool-call ids) is in the tree; every cache below is per session, keyed by call id.
      - The fold text, its byte size, and its token estimate are computed once per tool-call id and cached per session (bounded to the session's tool results; dropped on `session.closed`). `planToolResultFoldBatch` (`fold.ts:115-152`) and `foldToolResultMessage` (`:154-185`) read the cache; the exclude, keep-last, age, and size gates run before any serialization of a row that a gate rejects. Today every row is serialized on every `context.build`, twice in batch mode (`handler.ts:72-90`).
      - Model fold summaries run with bounded concurrency (`fold.summaryConcurrency`, default 4) instead of one at a time (`foldToolResultHistory`, `:96-103`).
      - A summary that fails is recorded in the fold log for that call id with `failed: true`; the row then gets the deterministic stub (`foldedToolResultStub` with no summary) on this and later turns, and the summary is not retried. Today `maybeFold` swallows the error and retries on every turn (`:205-214`).
      - `formatFoldedToolResult` (`:217-223`, deprecated, in the compat baseline at `./context-engineering formatFoldedToolResult`) is deleted with a baseline regeneration and the sweep.
    - Performance: `context.build` cost per turn is proportional to new tool results, not to history length; fold summaries take about the slowest call's time instead of their sum.
    - Code Quality: One per-session `FoldRowCache`.
    - Security: n/a — the stub never includes the original payload, as today.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/context-engineering/src/fold.ts:84-230`, `handler.ts:55-110`, `config.ts` (fold options), `state.ts`
      - REPORT §4 (fold row)
    - Options Considered:
      - Retry a failed summary after N turns — rejected: a summary that failed once (content refused, provider error) costs a model call per retry; the stub is a correct fold.
      - Unbounded concurrency — rejected: a long history could start dozens of model calls at once.
    - Chosen Approach:
      - Cache per call id, bounded concurrency, record failures.
    - API Notes and Examples:
      ```ts
      contextEngineering({ fold: { model: "mock/small", summaryConcurrency: 4 } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/context-engineering/src/{fold,handler,config,state}.ts`
      - `packages/extensions/context-engineering/src/__tests__/fold-cache.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (removal of `formatFoldedToolResult`, additive option); regenerate, then `bun scripts/retired-names.mjs --generate`; attribute in the task note
      - `packages/extensions/context-engineering/README.md` (concurrency knob and its cost), `CHANGELOG.md`
    - References:
      - `ext-orchestration P2`, `ext-orchestration P3`; `ext-orchestration` simplification (dead `formatFoldedToolResult`)
  - Test Cases to Write:
    - `fold_serializes_each_row_once`: 200 tool results over 50 turns serialize each row once (spy); fails on today's per-build serialization.
    - `fold_summaries_run_concurrently`: four 100 ms summaries finish in under 250 ms; fails on today's serial loop.
    - `fold_failed_summary_is_not_retried`: a summarizer that throws is called once across five turns; fails on today's retry.
    - `no_retired_name_in_live_tree` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a knob, failure behavior, a removed export
    - Docs pages to create/edit:
      - `packages/extensions/context-engineering/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Changed and Removed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 18: Compaction — the two summaries run concurrently, and a dead type is removed
  - Acceptance Criteria:
    - Functional:
      - `createLlmCompactor.compact` (`compaction/src/strategy.ts:76-95`) starts the history summary and the split-turn prefix summary together (`Promise.all`) when both are needed; the combined summary text and order are unchanged.
      - An abort cancels both; a failure of either fails the compaction as today.
      - `ProviderRequestTransform` (`strategy.ts:28-34`, deprecated, not exported from the subpath) is deleted.
    - Performance: Compaction with a split turn takes about the longer call's time instead of the sum; the number of model calls is unchanged.
    - Code Quality: No new option.
    - Security: n/a — secrets redaction of the combined text is unchanged.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/compaction/src/strategy.ts:25-120`
      - REPORT §4 (summaries row)
    - Options Considered:
      - Summarize the prefix first and feed it to the history summary — rejected: today's prompts are independent; chaining would change output and add latency.
    - Chosen Approach:
      - Run the independent calls together.
    - API Notes and Examples:
      ```ts
      const [summary, turnPrefix] = await Promise.all([summarizeHistory(…), prep.turnPrefixEntries.length ? summarizeTurnPrefix(…) : ""]);
      ```
    - Files to Create/Edit:
      - `packages/extensions/compaction/src/strategy.ts`
      - `packages/extensions/compaction/src/__tests__/strategy.test.ts` (or the existing compactor test)
      - `CHANGELOG.md`
    - References:
      - `ext-orchestration P4` (compaction part); `ext-orchestration` simplification (dead `ProviderRequestTransform`)
  - Test Cases to Write:
    - `split_turn_summaries_run_concurrently`: two 100 ms summary calls finish in under 180 ms; fails on today's sequence.
    - `combined_summary_text_unchanged`.
    - `examples/compaction.ts` and `examples/coding-compaction.ts` run under the examples gate.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same output, lower latency (an internal type removed)
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (performance)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test src/__tests__/transcript-render.test.ts src/__tests__/public-export-contract.test.ts`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/host-builder-index.mjs --check` (regenerate `packages/hosts/host-builder/data/` if stale)
- `bun scripts/retired-names.mjs --generate`, then `bun test --timeout=0 scripts/retired-names.test.mjs`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
