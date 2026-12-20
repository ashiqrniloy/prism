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

- [x] Task 1: One transcript kit in the kernel, used by delegate, advisor, and workflows
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism` exports, from `src/agent-session/transcript.ts` beside `selectTranscript` (`src/index.ts:408`):
        - `messageText(message, options?)`: the text blocks of one message joined by `options.separator` (default `"\n"`), with `options.imagePlaceholder` (default `"[image omitted]"`) for image blocks and nothing for other blocks, trimmed.
        - `renderTranscript(slice)`: a `TranscriptSlice` as plain text, summaries first (`Summary of earlier conversation:\n…`), then pinned and other messages as `<role>: <text>`, skipping empty messages.
        - `finalAssistantMessage(history)`: today's internal helper (`src/agent-session/helpers.ts:64-79`) moved to `transcript.ts` and exported. It is what `RunResult.text` is computed from (`session/lifecycle.ts` `buildRunResult`, and `session/assemble.ts` for structured output; the plan's `session.ts:1014` moved with plan 255 Task 12), so a package's "last assistant text" equals the kernel's.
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
      - `src/agent-session/transcript.ts`, `src/agent-session/helpers.ts` (move), `src/agent-session/session/lifecycle.ts` and `session/assemble.ts` (imports), `src/index.ts`
      - `src/__tests__/transcript-render.test.ts`: new; `src/__tests__/public-export-contract.test.ts` (freeze updated deliberately)
      - `packages/extensions/{delegate,advisor,workflows}/src/…` (the five sites above, plus advisor `tool.ts`, `triggers.ts`, `task-capture.ts` and `validate.ts`, which imported the advisor copies)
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
  - Notes (executed 2026-12-14):
    - What changed: `src/agent-session/transcript.ts` exports `messageText`, `renderTranscript`, `finalAssistantMessage` and the `MessageTextOptions` type. `finalAssistantMessage` moved out of `helpers.ts` (its `TextContent` import went with it). `session/lifecycle.ts` (`buildRunResult`, the `RunResult.text` source) and `session/assemble.ts` now import it from `transcript.ts`. `src/index.ts` re-exports all four beside `selectTranscript`. Deleted copies:
      - delegate `context.ts`: `messageText` and the inline summary render (now `renderTranscript`)
      - delegate `runtime.ts`: `lastAssistantText` (now `finalAssistantMessage(await session.messages()).text`)
      - advisor `consult.ts`: `renderSlice` and `messageText`. They were not public and not in the compat baseline, so there are no package-side removal rows.
      - workflows `loop.ts`: `lastAssistantText`
      - workflows `agent-node.ts`: the text, content and message reads in `branchRunResult`, now one `finalAssistantMessage` call
      Advisor `tool.ts` and `triggers.ts` use `renderTranscript`; `task-capture.ts` and `validate.ts` use the kernel `messageText`.
    - Advisor validator transcript (`validate.ts`): a sixth inline copy that the task did not list. It deliberately leaves out the pinned task messages, because the task is its own prompt section, so it is now `renderTranscript({ ...slice, pinned: [] })`. The only change is that a message with no text is skipped. `validate.ts` `finalAnswer` (the last *non-empty* assistant text, joined with `"\n"`) was kept: it is a different rule from `RunResult.text`, and it now uses the kernel `messageText`.
    - Delegate summary prompt byte change (the one model input that changes): a message's text blocks are joined with `"\n"` instead of `""`, each message's text is trimmed, and a message with no text is skipped instead of being rendered as `<role>: `. `selectTranscript` already merges each message into one text block, so for the slices it builds the join change has no effect in practice; the visible change is the dropped empty lines. `renderTranscript` also includes pinned messages, but the summary slice is selected without `pinned`, so nothing is added there.
    - Tests:
      - New `src/__tests__/transcript-render.test.ts`, 4 tests, all pass: `final_assistant_message_matches_run_result_text` (a run with thinking, text, a tool call and a two-block final reply), empty history, `message_text_uses_placeholder_for_images`, and `render_transcript_orders_summaries_then_messages`.
      - `transcript.test.ts` passes. `public-export-contract.test.ts` passes; its freeze lists gain `finalAssistantMessage`, `messageText`, `renderTranscript` and `MessageTextOptions`.
      - Delegate, advisor and workflows suites: 391/391 pass. `bun run typecheck` is green. `biome lint` and `biome format` are clean on the touched files.
      - `examples/delegate.ts`, `examples/advisor.ts` and `examples/workflow-loop.ts` exit 0 when run directly.
      - `docs.test.ts`: 69/71. Two tests timed out at a host load average of about 47 and reported no assertion failure: `examples_demos_run_to_completion_and_emit_no_secret` (60 s limit) and the retired 0.3-era names test (5 s limit).
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`), this task's rows: `arnilo__prism.txt` gains `MessageTextOptions`, `finalAssistantMessage`, `messageText` and `renderTranscript`; nothing is removed. The same regeneration also rewrote rows in `arnilo__prism{,-ai,-extensions,-hosts,-knowledge,-memory-system,-tools}.txt`. Those rows come from other uncommitted work in the tree (plans 253–259), not from this task.
    - Gate: the release gate still reports these reds:
      - the kernel budget ceilings: `rootExports` (1845 vs 1736, +109), `packedBytes`, `unpackedBytes`, `fileCount` (+6) and `sourceLines`
      - the `@arnilo/prism-extensions` bundle `packedBytes`
      They come from the uncommitted Phase 21 work; this task adds 4 root exports and no files. `budgets.json` was not rebaselined, because that needs an owner reason; it is carried to the Phase 21 release rebaseline. The "kernel imports no package" check passed.
    - Sweep: `bun scripts/retired-names.mjs --generate` removed `finalAssistantMessage` from the retired list (it was retired from `@arnilo/prism` after v0.12.1 and is now exported again). It also added `assertPathInsideRoots` and `createAllTools`, which come from other in-flight baseline removals. `bun scripts/retired-names.mjs` reports 0 hits in 2,311 files.
    - Docs: `docs/agent.md` § Handing a conversation to another agent documents the three helpers (an example and a table). `CHANGELOG.md` has an entry under `[Unreleased]` › Added.
    - Later tasks:
      - Task 13: `lastAssistantText` is gone. The delegate resume tail already calls `finalAssistantMessage(await session.messages()).text` at its one site (`runtime.ts`, the `end.status === "suspended"` branch), so Task 13 moves that call into its single leg tail.
      - Task 9: `branchRunResult` in `agent-node.ts`, which Task 9 edits around, now reads the reply through `finalAssistantMessage`.

- [x] Task 2: Model router — one window rule that carries live reservations, and a success that is never turned into an error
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
  - Notes (executed 2026-12-14):
    - What changed, `router/state.ts`:
      - New `windowState(prev, { now, windowMs })` is the only place a budget window opens. It returns `prev` while its window is current. Otherwise it opens a window at `now` with zero spend and new attributions, carrying `prev.reservations` with `expiresAt > now`. `readBudget`, `addUsage`, `reserveBudget` and `commitBudget` call it; the four fresh-window blocks are gone.
      - `commitBudget` looks the reservation up (and checks its fencing token) in the stored row, then rolls through `windowState` and charges the current window. A live reservation charges its actual usage (`unknownUsage: false`), even across a roll. Before, a rolled window always charged the reserved amount as unknown usage. An expired reservation, or a commit without amounts, still charges the reserved amount as unknown usage. One charge path replaces the three branches. A `windowMs` mismatch or a missing reservation still throws `ERR_PRISM_MODEL_ROUTER_STATE`.
      - Prerequisite fix, not listed in the task: `cleanup` → `removeExpiredWindows` no longer deletes a rolled budget row that still holds a live reservation. Before, it did, which loses the carry the same way.
      - `releaseBudget` and `renewBudget` are unchanged. They find a reservation in the stored row, which is the carried one after a roll.
    - What changed, `around.ts` `settle`:
      - When the commit of a reserved call fails, `settle` no longer rethrows on `success`, or on any other outcome. It charges the reserved amount (the `maxTokens` and `maxCostUsd` passed to `resolve`, else the actual usage) through `recordUsage` without a reservation (`addUsage`), best effort. Then it notes `warn` `model router could not record usage for <provider>/<model>: <code>`. The code is the `ModelRouterError` code, else `ERR_PRISM_MODEL_ROUTER_STATE`.
      - An unreserved call whose `addUsage` fails gets the same note and no rethrow.
      - Behavior change: a non-success outcome after output used to swallow the error silently. It now adds the note too.
      - `requestMaxTokens` and `requestMaxCostUsd` are computed once per attempt and passed to `resolve`.
    - `router/types.ts`: the `commitBudget` contract doc states the carry rule. `api.json` does not hold that doc text, so nothing was regenerated.
    - Tests: `router_reservation_survives_window_roll` (probe AR6, through `createModelRouter` with `now`), `router_carried_reservation_counts_against_new_window` (store level: 800 carried, 300 denied and 200 admitted in the new window; an expired reservation is not carried; cleanup keeps a rolled row with a live reservation), and `router_success_settle_never_throws` (`createModelCallAroundHandler` with a store whose `commitBudget` throws: the stream yields `done`, 100 reserved tokens are charged, and one `warn` note is added). All three fail against HEAD's `state.ts` and `around.ts`: checked by swapping in the HEAD files, then restoring them. The model-router suite (58), including `aggregate-accounting.test.ts`, passes. `model-router-aggregate-budgets-example.test.ts` and `src/testing` (26) pass, and `examples/model-router-aggregate-budgets.ts` exits 0. `bun run typecheck` is green.
    - Lint: `biome lint` is clean on the touched source and test files; the new test code is formatted. `biome check` still reports organize-imports findings in `index.ts`, `router/types.ts`, `aggregate-accounting.test.ts` and `selection.test.ts`, on import lines this task did not touch. They were already there before this task.
    - Store implementations: only `createMemoryModelRouterStateStore` implements `ModelRouterStateStore` in the tree. The 0.12 Postgres state store is archived. A host's durable store must apply the same carry rule; the `commitBudget` contract doc now says so.
    - No export moved: no baseline change, no sweep.
    - Docs: README § behavior (window rule and settle rule); `CHANGELOG.md` `[Unreleased]` › Fixed.
    - Later tasks:
      - Task 3: `evictLruBudget` already skips rows that hold a live reservation, and rolled rows now keep carried reservations, so `pickEvictable` must keep that pin as well as the expired-window rule.
      - Task 4: `settleAttempt` takes over the non-throwing commit path and `noteUsageFailure`, and `selectCandidate` takes over `requestMaxTokens` and `requestMaxCostUsd`.

- [x] Task 3: Model router store — evict only expired windows, otherwise fail closed
  - Acceptance Criteria:
    - Functional:
      - `evictLruRate` and `evictLruBudget` (`router/state.ts:451-468`) evict only a row whose window has expired (`now - windowStart >= windowMs`), least recently used first. With no expired row, the new key fails with `ModelRouterError("router state capacity exhausted", "ERR_PRISM_MODEL_ROUTER_STATE")`, as circuits already do (`evictClosedCircuit`, `:443-449`). Today a live rate or budget row is evicted and that principal's count and spend reset.
      - A budget row that holds a live reservation is never evictable, even when its window has expired: since Task 2 a rolled window carries live reservations, and `cleanup` already keeps such rows (amended by Task 2).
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
  - Notes (executed 2026-12-14):
    - What changed, `router/state.ts`: `evictLruRate` and `evictLruBudget` are replaced by `evictExpiredRate` and `evictExpiredBudget`, two three-line guards (`maxKeys` undefined or not reached → nothing) over one `pickEvictable(records, now)`. It scans the map once and keeps the least recently used row whose own window has expired (`now - windowStart >= windowMs`) and that holds no live reservation (`expiresAt > now`; rate rows have none). The tie-break is the same `keyOf` `localeCompare` the other sorts use. With no candidate it throws `router state capacity exhausted` (`ERR_PRISM_MODEL_ROUTER_STATE`), as `evictClosedCircuit` does. `consumeRate` now passes `now` to the rate evictor. Circuits, `cleanup` and `removeExpiredWindows` are unchanged.
    - `router/types.ts`: the five `maxRateKeys` / `maxBudgetKeys` docs said "LRU eviction on insert"; they now state the expired-only rule and the fail-closed error. `api.json` holds no doc text, so nothing was regenerated.
    - Tests (`model-router.test.ts`, new `describe` "model router store capacity (plan 260 Task 3)"): `router_capacity_does_not_reset_live_budget` (the scenario, through `createModelRouter` with `limits: { maxBudgetKeys: 4 }`: p5 fails `ERR_PRISM_MODEL_ROUTER_STATE`, p1's 200-token call fails `ERR_PRISM_MODEL_ROUTER_BUDGET`, p1 still reads 900), `router_capacity_does_not_reset_live_rate_count` (`rateLimit: { maxRequests: 1 }`, `maxRateKeys: 2`: p3 fails closed, p1's second request is still `ERR_PRISM_MODEL_ROUTER_RATE_LIMIT`), and `router_expired_window_is_evicted_first` (store level, budgets and rates: the expired row goes even though a live row is less recently used). All three fail with the pre-task evictors swapped back into today's `state.ts` (HEAD's file lacks Task 2's uncommitted work, so only the two functions were swapped), then pass after restore.
    - Existing test changed: "caps and LRU-evicts rate/budget maps…" is renamed "caps rate/budget maps, evicting only expired windows and never a held reservation's row". Its m3 insert moved from `now: 2` to `now: 3`: at 2, m2's 2 ms window was still live, which the old LRU rule evicted and the new rule refuses. The rest of its sequence holds as written.
    - Checks: model-router suite 61 pass; `model-router-aggregate-budgets-example.test.ts` 4 pass and `examples/model-router-aggregate-budgets.ts` exits 0; `src/testing` 22 pass; `bun run typecheck` green. `biome lint` clean on the touched files; the test file was formatted.
    - Docs: README § behavior gains the state-capacity rule (limits, default 4,096, per process, raise the limit or use a durable `stateStore`); `CHANGELOG.md` `[Unreleased]` › Security, behavior-changing.
    - No export moved: no baseline change, no sweep. `docs/limits.md` and `scripts/limits-inventory.json` record only the defaults, which did not change.
    - Later tasks: none affected. Task 4 does not touch the store.

- [x] Task 4: Model router — the around generator split into selection, stream, and settle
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
      while (hasNextCandidate(route)) { const attempt = await selectCandidate(route); if (!attempt) continue; if ((yield* streamAttempt(route, attempt)) === "returned") return; }
      ```
      `settleAttempt` is called from inside `streamAttempt` (on `done`, on failure, and in its `finally` for an early close), not after `yield*`: a `done` event settles before it is yielded, and a consumer that stops early never resumes the generator.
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
  - Notes (executed 2026-12-14):
    - What changed, `around.ts` only. The handler builds one `RouteState` (request, `next`, context, identity, candidate list, `taskId`, `kind`, and the cross-attempt `attemptIndex`, `attemptCount`, `lastAttemptError`, `calledNext`). The generator is a five-line loop over `selectCandidate` and `streamAttempt`, then rethrows the last attempt error through `toHookError`.
      - `selectCandidate(route)`: the request caps (`requestMaxTokens`, `requestMaxCostUsd`), `resolve`, the `denied` and `selected` decisions, and the skip past the selected fallback. It returns an `AttemptState`, or `undefined` when the candidate is denied and another remains; the last denial throws.
      - `AttemptState` holds the selection and the flags that were loose `let`s: `hasEmittedOutput`, `usage`, `invocationError`, `streamAborted`, `shouldFallback`, `settled`.
      - `streamAttempt(route, attempt)` returns `"returned"` or `"fallback"`. It is built from `openAttemptStream` (transform, `next` once for the same provider, else `context.call`), `pumpAttempt` (relays events; `nextInnerEvent`, `throwIfStreamAborted`, `observeEvent`), `finishAttempt`, and `failAttempt`; its `finally` settles `early_close` and closes the inner iterator.
      - `settleAttempt(route, attempt, outcome)`: idempotent; `recordCircuitOutcome`, then `settleReserved` (release when no output and not success, else commit, with Task 2's non-throwing unknown-usage path and `noteUsageFailure`) or `settleUnreserved`.
      - Small helpers: `usageTokens` replaces the two copies of the token sum; `larger` brings `mergeUsage` from complexity 17 to under 15; `resolveIdentity` and `buildCandidateList` come out of the handler.
    - Approach amended: `settleAttempt` runs inside `streamAttempt`, not after `yield*` as the original sketch had it (reason in API Notes).
    - Complexity: before, `biome lint --only=complexity/noExcessiveCognitiveComplexity` on the file reported 151 (generator), 127 (`settle`), 17 (handler) and 17 (`mergeUsage`) against Biome's default maximum of 15. After, it reports nothing: every function is at or under 15, below the task's bar of 25. The rule stays `off` in `biome.json`, so the check needs `--only`.
    - Checks: model-router suites 61 pass, unmodified; `src/__tests__/model-router-aggregate-budgets-example.test.ts` 4 pass; `examples/model-router.ts` and `examples/model-router-aggregate-budgets.ts` exit 0; `bun run typecheck` green; `biome lint` and `biome check` clean on `around.ts`. No test changed, so no behavior change. The kernel `src/testing` suite (22) passes.
    - No export moved (`index.ts` still re-exports only `isOutputEvent` and `createModelCallAroundHandler`): no baseline change, no sweep. No docs change.
    - Later tasks: none affected.

- [x] Task 5: Workflows — `maxStateHistory` keeps the newest versions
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
  - Notes (executed 2026-12-14):
    - What changed:
      - `run/validation.ts`: the `ERR_PRISM_WORKFLOW_STATE_HISTORY` throw in `commitWorkflowState` is gone. After the new version is stored, `evictStateHistory(state)` drops every version other than 0 older than `stateVersion - maxStateHistory + 1`, so the map holds version 0 plus the newest `maxStateHistory`, at most `maxStateHistory + 1`. It is the one update path (`updateWorkflowState` and `applyWorkflowStateDelta` both go through `commitWorkflowState`). It checks every key instead of deleting one, so a checkpoint saved with more versions than the current window is trimmed on its next update too.
      - `replay.ts`: when the source checkpoint has `stateHistory` and it has no entry for the target `stateVersionBefore`, replay throws `WorkflowCheckpointError("state version <n> is no longer kept (maxStateHistory <m>)", "ERR_PRISM_WORKFLOW_STATE_EVICTED")`. A checkpoint with no `stateHistory` at all keeps the old fallback to `state`.
      - `errors.ts`: `WorkflowCheckpointError(message, code = "ERR_PRISM_WORKFLOW_CHECKPOINT")`; `code` is now typed `string`, not the literal type.
      - `types.ts`: a doc comment on `WorkflowLimits.maxStateHistory` (versions kept, version 0 pinned, the eviction error, default 32).
    - Tests: `cyclic-execution.test.ts` `state_history_is_a_window_not_a_lifetime_cap` (41 visits, default `maxStateHistory`; `maxSupersteps: 200` because a cycle requires it). Against HEAD's `validation.ts` it fails with `ERR_PRISM_WORKFLOW_STATE_HISTORY`. `composition-replay.test.ts` `state_history_keeps_version_zero` (window 2 after 5 updates keeps `0`, `4`, `5`) and `replay_from_evicted_version_fails_closed` (window 1; replay from the second node fails with the exact message and code; replay from the first node still restores version 0). The old `maxStateHistory: 2` rejection in "enforces inherited nesting and state ceilings" was removed: it asserted the behavior this task drops. `WorkflowRunResult` has no `stateVersion`, so the scenario asserts `state.visits` instead.
    - Checks: workflows suite 244 pass; `bun run typecheck` green; `biome check` clean on the six files; `bun scripts/host-builder-index.mjs --check` fresh (its test hit the 5 s timeout under load, not a stale index); `bun scripts/retired-names.mjs` 0 hits.
    - Baseline diff (`--update-baseline`): this task's row is `./workflows WorkflowCheckpointError`, `constructor(message: string); readonly code = "ERR_PRISM_WORKFLOW_CHECKPOINT"` → `constructor(message: string, code?: string); readonly code: string`. The update also rewrote rows in the other six baselines from the uncommitted work already in the tree (plans 253–260), none from this task. The gate's budget reds (kernel packed/unpacked bytes, file count, root exports, source lines; the extensions tarball packed bytes) were there before this task: `src/` is untouched and no export was added.
    - Sweep: `bun scripts/retired-names.mjs --generate` added `ERR_PRISM_WORKFLOW_STATE_HISTORY` to `errorCodes`. The regeneration also picked up export rows from other uncommitted work (for example `defaultHookOutputDir`, `assertPathInsideRoots`) and dropped `finalAssistantMessage` (back as a live export since Task 1). The host-builder data (`api.json`, `errors.json`) was regenerated so the retired code leaves `errors.json`; that diff also carries other work's rows.
    - Docs: workflows README (limits paragraph: versions kept, version 0, the eviction error); `CHANGELOG.md` `[Unreleased]` → Changed, a behavior-changing entry with the removed code.
    - Later tasks: Task 7's default-checkpoint arithmetic now counts 33 versions (amended above); 8 MiB still fits. Task 6 (checkpoint cost) can rely on the history being at most `maxStateHistory + 1` entries.

- [x] Task 6: Workflows — checkpoint cost grows with new data, not with the run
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
      - `packages/extensions/workflows/src/run/checkpoint.ts`, `checkpoint-core.ts`, `run/main.ts` (state field), `run/node-execution.ts`, `run/validation.ts`, `util.ts` (`tryStableStringify`, `measureNodeOutput`)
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
  - Notes (executed 2026-12-14):
    - What changed:
      - `util.ts`: added `tryStableStringify` (canonical JSON or `undefined` for omitted values) and `measureNodeOutput` (redacts, serializes, and enforces `maxNodeOutputBytes` once, returning `{ value, json, bytes, omitted }`; `boundNodeOutput` delegates to it).
      - `checkpoint-core.ts`: defined `CheckpointParts` (`outputs`, `lastOutputs`, `iterations`, `history`, `nodes`, `completedNodeIds`, `workflowInput`, `metadata`, running byte totals, and per-adapter-redactor secondary cache `adapterCaches`) and a module-private `WeakMap<WorkflowCheckpointValue, PreparedCheckpointMeta>` (`attachPreparedCheckpoint`) so `saveCheckpoint` passes pre-measured sizes to `prepareCheckpointRecord` without changing any `WorkflowCheckpointAdapter` or `WorkflowCheckpointSaveInput` contract. `measureEnvelopeBytes` computes the exact canonical JSON UTF-8 byte length by substituting `0` (1 byte) for cached subtrees and summing their exact byte deltas. `prepareCheckpointRecord` uses the cached totals when attached (checking `meta.maxNodeOutputBytes` and `meta.totalBytes` in O(1), and running incremental per-part redaction when an adapter sets its own `redactor`), while preserving the full uncached path for direct adapter/test saves.
      - `run/main.ts`: added `outputBytes?: number` to `RuntimeNodeState` and `parts: CheckpointParts` to `SchedulerState`, initialized with version `0` in `runWorkflow` and populated (with run-level redaction) in `resumeUnleased`.
      - `run/checkpoint.ts`: added `createCheckpointParts`, `cacheNodeOutput`, `cacheNodeLastOutput`, `recordStateHistoryPart`, `deleteStateHistoryPart`, and incremental `syncNodeCheckpoint` / `syncNodeIterations` / `syncStaticParts` / `syncCompletedNodeIds`. Unchanged nodes and unchanged `stateHistory` versions are reused without re-cloning, re-redacting, or re-serializing; `workflowInput` and `metadata` are redacted once before caching so `state.parts` never holds unredacted data when `options.redactor` is configured.
      - `run/node-execution.ts`: node settlement and loop iterations call `measureNodeOutput` once, record `nodeState.outputBytes`, and store the `SerializedPart` in `state.parts.outputs` / `state.parts.lastOutputs` (reusing the loop's final `outputPart` instead of re-measuring it on loop completion).
      - `run/validation.ts`: `commitWorkflowState` serializes the redacted next state once, passes its pre-measured bytes to `validateState`, stores the `SerializedPart` via `recordStateHistoryPart`, and `evictStateHistory` removes dropped versions via `deleteStateHistoryPart`.
    - Measurements (instrumented `JSON.stringify` byte counter over `createWorkflowCheckpoints` with a raw map `CheckpointStore`, 16 KiB per node output):
      - Before: 50 nodes = 84,908,902 B; 200 nodes = 1,328,454,109 B (ratio 15.65x, quadratic; 4.26 s). State history (11 × 8 KiB versions across 50 nodes) = 9,655,908 B.
      - After: 50 nodes = 869,180 B (506 calls); 200 nodes = 3,475,286 B (2,006 calls; ratio 4.00x, linear; 38 ms — 382x fewer bytes serialized). State history < 512 KiB and `stateHistory` object reused across unchanged checkpoints.
    - Tests: new `packages/extensions/workflows/src/__tests__/checkpoint-cost.test.ts` (5 tests: `checkpoint_bytes_serialized_grow_linearly`, `state_history_is_serialized_once_and_not_recloned_across_checkpoints`, `checkpoint_value_unchanged_by_part_cache`, `checkpoint_exact_byte_bound_enforced_with_cache`, `checkpoint_parts_are_redacted` including adapter-redactor linear scaling). The 3 scaling/redaction tests failed against baseline before the edit and all 5 pass after.
    - Checks: workflows suite 249/249 pass (including `checkpoint-conformance.test.ts`, `checkpoints.test.ts`, `kill-resume.test.ts`, `cyclic-durability.test.ts`); `bun run typecheck` green; `biome check` clean across all 7 touched files; `biome lint --only=complexity/noExcessiveCognitiveComplexity` reports 0 findings in `run/checkpoint.ts`.
    - No public export moved or changed: no compat baseline change, no retired-names sweep.
    - Docs: `CHANGELOG.md` `[Unreleased]` › Changed.
    - Later tasks:
      - Task 7: `state.parts` now maintains `nodesEntriesBytes`, `historyEntriesBytes`, `completedIdsBytes`, `currentStatePart`, `workflowInput`, and `metadataPart`, plus `nodeState.outputBytes`, so Task 7's pre-success projection helper in `run/checkpoint.ts` can sum the kept byte counts plus the candidate output in O(1). Note also that `createMemoryWorkflowCheckpoints` (`checkpoints.ts:162`) currently constructs `createMemoryCheckpointStore()` without passing `maxValueBytes` (which defaults to 1 MiB in `memory-checkpoints.ts:31`); when Task 7 raises `DEFAULT_MAX_CHECKPOINT_BYTES` to 8 MiB, `createMemoryWorkflowCheckpoints` will need to forward `maxValueBytes: limits.maxCheckpointBytes` (or raise the store default) so 8 MiB checkpoints do not fail inside `createMemoryCheckpointStore`.

- [x] Task 7: Workflows — the checkpoint size is checked before success is recorded, and the default limits agree
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 6 is in the tree. Read plan 249 Task 4's note first: if it pulled in the checkpoint-size check under the enabling rule, this task keeps that check, switches its projection to Task 6's kept sizes, and does only the default alignment below.
      - Before `onNodeSucceeded` records a success (`run/node-execution.ts:244-248`), the projected checkpoint size (kept parts plus the new output and the current state) is compared with `maxCheckpointBytes`. Over it, the node fails with `WorkflowRuntimeError("checkpoint would exceed maxCheckpointBytes (<projected> > <max>)", "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS")`; the failure goes through the normal failed path, whose checkpoint (without the output) fits, so the run ends `failed` and a resume does not re-run the node. Today the success is recorded, the checkpoint write throws a fatal error, and every resume re-runs the node and fails again.
      - Default `maxCheckpointBytes` becomes 8 MiB, so one default node output (4 MiB) plus a full default state history (version 0 plus the newest 32, 33 × 64 KiB ≈ 2.06 MiB; plan 260 Task 5) fits. The README states the rule `maxNodeOutputBytes + maxStateBytes × (maxStateHistory + 1) ≤ maxCheckpointBytes` for the defaults and that the projection enforces it for host values (plan 239: the host's value is the cap; nothing throws at definition time).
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
      - `packages/extensions/workflows/src/limits.ts`, `types.ts`, `checkpoint-core.ts`, `checkpoints.ts`, `run/checkpoint.ts`, `run/node-execution.ts`, `run/main.ts`
      - `packages/extensions/workflows/src/__tests__/checkpoint-bounds.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md`, `packages/hosts/host-builder/data/` (regenerated for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`)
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
      - `docs/limits.md` (via `scripts/limits-inventory.json`)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - Plan 249 Task 4 check: its note recorded that the largest `prism-agent.build` checkpoint was 3,320 bytes, so W6 was not pulled in there; this task implements both the pre-success projection check and the 8 MiB default alignment.
    - What changed:
      - `limits.ts`: raised `DEFAULT_MAX_CHECKPOINT_BYTES` from `1 * 1024 * 1024` (1 MiB) to `8 * 1024 * 1024` (8 MiB).
      - `types.ts`: documented `WorkflowLimits.maxCheckpointBytes` (default 8 MiB, pre-success projection, `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`).
      - `checkpoint-core.ts`: added `iterationsArrayBytes?: number` to `CachedNodePart` (for O(1) projection) and a module-private `WeakMap` (`registerAdapterLimits` / `getAdapterMaxCheckpointBytes`) so `run/checkpoint.ts` can read the adapter's configured `maxCheckpointBytes` without changing the public `WorkflowCheckpointAdapter` interface.
      - `checkpoints.ts`: `createWorkflowCheckpoints` registers its `limits` via `registerAdapterLimits`; `createMemoryWorkflowCheckpoints` forwards `maxValueBytes: limits.maxCheckpointBytes` to `createMemoryCheckpointStore` so default 8 MiB (and larger host-configured) checkpoints do not hit the memory store's 1 MiB default.
      - `run/checkpoint.ts`: added `resolveMaxCheckpointBytes` (stricter of `workflow.limits?.maxCheckpointBytes` and adapter `maxCheckpointBytes`, defaulting to `DEFAULT_MAX_CHECKPOINT_BYTES`) and one projection function `projectCheckpointBytes(state, nodeId, measured, result, options, extra?)` built on Task 6's cached byte counts in `state.parts` (handling DAG settlement, superstep non-loop settlement including `lastOutput` + appended `iterations` record under `maxIterationRecords`, and `loop` iteration checkpoints). Exported `syncNodeCheckpoint` so `onNodeSucceeded` updates `state.parts` synchronously for concurrent siblings (especially within a superstep wave). `saveCheckpoint` also checks `state.workflow.limits?.maxCheckpointBytes` before advancing `state.version`.
      - `run/node-execution.ts`: extracted `failNode` for the normal failed path; before `onNodeSucceeded` (when `options.checkpoints` is present), compares `projectCheckpointBytes` against `resolveMaxCheckpointBytes` and on breach fails the node through `failNode` with `WorkflowRuntimeError("checkpoint would exceed maxCheckpointBytes (<projected> > <max>)", "ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS")` without recording success or retrying; `onLoopIteration` applies the same projection before mutating `nodeState` / persisting, and `runNode`'s catch skips retries for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`; `onNodeSucceeded` calls `syncNodeCheckpoint` immediately after updating `nodeState`.
      - `run/main.ts`: `resumeUnleased`'s `refusedBefore` check now refuses runs with a node failed under `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS` (as it already does for `not_idempotent`), throwing the saved `WorkflowRuntimeError` without re-running the node.
    - Tests: new `packages/extensions/workflows/src/__tests__/checkpoint-bounds.test.ts` (4 tests: `oversized_checkpoint_fails_node_before_success` covering both adapter-level and `workflow.limits`-level 1 MiB caps plus `retries: 2` non-retry, `failed_for_checkpoint_bounds_is_not_rerun_on_resume`, `default_limits_fit_one_max_output_and_full_history` covering probe P7 under defaults and 1 × 4 MiB output + 33 × 64 KiB full state history, and `superstep_and_loop_nodes_enforce_checkpoint_bounds_before_success`). All 4 failed against the pre-task code and pass after.
    - Checks: workflows suite 253/253 pass (including `checkpoint-cost.test.ts` unmodified); `apps/prism-agent/src/__tests__/workflow.test.ts` 5/5 pass; `bun run typecheck` green across all workspaces and `examples`; `biome check` clean on all 8 touched files; `biome lint --only=complexity/noExcessiveCognitiveComplexity` reports 0 findings in `run/checkpoint.ts`, `checkpoints.ts`, and `limits.ts`; `bun scripts/retired-names.mjs` 0 hits in 2,311 files; `bun scripts/host-builder-index.mjs --check` fresh (regenerated `packages/hosts/host-builder/data/` for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`).
    - Compat baseline: `scripts/compat-baseline/arnilo__prism-extensions.txt` records `DEFAULT_MAX_CHECKPOINT_BYTES` by type (`const DEFAULT_MAX_CHECKPOINT_BYTES: number`), not literal value, and no public export or signature changed; no baseline update needed.
    - Docs & inventory: updated `DEFAULT_MAX_CHECKPOINT_BYTES` to `8388608` in `scripts/limits-inventory.json` and `docs/limits.md` (verified `docs/limits.md` matches `renderDocs(readInventory())`); updated `packages/extensions/workflows/README.md` (limits table, `maxNodeOutputBytes + maxStateBytes × (maxStateHistory + 1) ≤ maxCheckpointBytes` rule, pre-success projection, and `createMemoryWorkflowCheckpoints` forwarding) and `CHANGELOG.md` `[Unreleased]` › Fixed.
    - Later tasks:
      - Task 8: `run/node-execution.ts` now routes terminal node failures through `failNode`; keep the non-retry guard for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`.
      - Task 10: if `visitStart?` is added to `WorkflowNodeCheckpoint`, include it in `measureProjectedNodeBytes`'s `nodeSkeleton` in `run/checkpoint.ts` so projection stays byte-exact.
      - Task 11: `resumeUnleased`'s `refusedBefore` check in `run/main.ts` now refuses both `"not_idempotent"` and `"ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS"`.

- [x] Task 8: Workflows — a failure aborts sibling work, and `timeoutMs` is enforced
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
      - `packages/extensions/workflows/src/run/{node-execution,superstep,scheduler,main}.ts`, `nodes/{fan-out,agent-node}.ts`, `errors.ts`
      - `packages/extensions/workflows/src/__tests__/fan-out.test.ts`, `run.test.ts`
      - `packages/hosts/host-builder/data/errors.json` (regenerated for the two new error codes)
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
  - Notes (executed 2026-12-14):
    - What changed:
      - `errors.ts`: added internal constants and helpers `WORKFLOW_SIBLING_FAILED_CODE` (`ERR_PRISM_WORKFLOW_SIBLING_FAILED`), `WORKFLOW_NODE_TIMEOUT_CODE` (`ERR_PRISM_WORKFLOW_NODE_TIMEOUT`), `siblingFailedError`, `nodeTimeoutError`, `isSiblingFailedError`, and `isNodeTimeoutError`. No public export changed.
      - `run/main.ts`: added `runAbort: AbortController` to `SchedulerState`, initialized in `runWorkflow` and `resumeUnleased`.
      - `run/scheduler.ts` and `run/superstep.ts`: `abortAllSessions` is now a single listener on `state.runAbort.signal` (cleaned up in `finally`), and `options.signal` forwards into `state.runAbort`. On the first fatal error (exhausted node failure, fatal checkpoint failure, or `maxSupersteps`), `state.runAbort` is aborted with `siblingFailedError(source)` before waiting for other workers; sibling-abort errors caught from cancelled workers never overwrite `fatalError` or `state.status`, and final error throwing preserves the first failure (`fatalError`) over map-iteration order.
      - `run/node-execution.ts`: every node attempt combines `[options.signal, state.runAbort.signal, timeoutAbort?.signal]`, and retry backoff `sleep` listens to `[options.signal, state.runAbort.signal]`. Added `raceAttemptTimeout` for `timeoutMs`: settles at expiry with `nodeTimeoutError(nodeId, timeoutMs)`, aborts `timeoutAbort` and any active session for the node, allows retries (timeouts are not treated as run aborts), clears the timer on normal settlement, and catches any late resolve/reject of a detached attempt (logging once at `debug` through `(options.parent?.prism ?? options.prism)?.log.debug` with redacted error text, never raw output). In `runNode`'s `catch`, siblings stopped on `ERR_PRISM_WORKFLOW_SIBLING_FAILED` (or `AbortError` while `state.runAbort.signal.reason` is `ERR_PRISM_WORKFLOW_SIBLING_FAILED` and `!options.signal?.aborted`) are recorded `aborted` without overwriting `state.status`. `failNode` sets `state.status = "failed"` and aborts `state.runAbort` before awaiting event/checkpoint I/O, keeping Task 7's non-retry guard for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`. Nested `workflowNode` now forwards `signal: ctx.signal` so sibling failure and `timeoutMs` propagate into child runs.
      - `nodes/fan-out.ts`: `runFanOutPool` creates a per-pool `fanOutAbort`, derives `itemSignal = combineSignals([options.signal, fanOutAbort.signal])`, passes `itemSignal` to `run(index, itemSignal)` and `wait(backoff)`, and aborts `fanOutAbort` with `siblingFailedError(<nodeId>[<index>])` on the first non-`profile_busy` failure before `Promise.allSettled(runners)` waits, rethrowing the first failing item's error.
      - Prerequisite fix in `nodes/agent-node.ts`: `Session.run` resolves with `{ status: "aborted" }` on abort rather than throwing, so `executeAgentNode` previously treated an aborted child session as succeeded. It now throws `ctx.signal.reason` (when an `Error`) or `WorkflowAbortError` on `runResult.status === "aborted"`, and its `finally` guards `activeSessions.delete(ctx.nodeId)` by session identity (`activeSessions.get(ctx.nodeId) === session`) so a timed-out detached attempt's `finally` cannot evict a retry attempt's session.
    - Note on detached-attempt debug logging: `WorkflowEvent` is a closed public union with no debug log variant, so detached late settlements log once at `debug` via `(options.parent?.prism ?? options.prism)?.log.debug(...)` (the package logger on `PackageAPI`).
    - Tests: added 4 tests in `packages/extensions/workflows/src/__tests__/run.test.ts` (`node_timeout_is_enforced_when_signal_is_ignored` covering probe P6 plus late resolve/reject debug logging, `node_timeout_is_retried` covering signal-ignoring retry, signal-honouring `AbortError` retry, and retry exhaustion, `dag_failure_aborts_running_function_node_signal`, and `siblings_stopped_by_failure_are_aborted_not_failed` across both DAG and supersteps with function + agent siblings ordered before the failing node) and 1 test in `packages/extensions/workflows/src/__tests__/fan-out.test.ts` (`fan_out_failure_aborts_in_flight_items` covering 8 concurrent agent items and signal-ignoring function items). All 5 failed against the pre-task code and pass after (606 ms total).
    - Checks: workflows suite 258/258 pass; `apps/prism-agent/src/__tests__/workflow.test.ts` 5/5 pass; `bun run typecheck` green across all workspaces and `examples`; `biome check` clean across all 9 touched source/test files; `bun scripts/retired-names.mjs` 0 hits in 2,312 files; `bun scripts/host-builder-index.mjs` regenerated `packages/hosts/host-builder/data/errors.json` for `ERR_PRISM_WORKFLOW_SIBLING_FAILED` and `ERR_PRISM_WORKFLOW_NODE_TIMEOUT` and `--check` reports fresh.
    - No public export moved or changed: no compat baseline change, no retired-names sweep additions.
    - Docs: updated `packages/extensions/workflows/README.md` (failure cancellation, `timeoutMs`, and `fanOut` item abort) and `CHANGELOG.md` `[Unreleased]` › Fixed.
    - Later tasks:
      - Task 9: `nodes/agent-node.ts` now throws on `runResult.status === "aborted"` and checks session identity in `finally` before deleting from `activeSessions`; preserve both when adding `session.close()` and `session.continue()`.
      - Task 11: both `run/scheduler.ts` and `run/superstep.ts` now wire `abortAllSessions` as a listener on `state.runAbort.signal`, forward `options.signal` to `state.runAbort`, and share identical fatal-error recording and first-failure throw logic — fold that into `runSchedulerShell`.

- [x] Task 9: Agent nodes close what they open and continue what was interrupted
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
      - `packages/extensions/workflows/src/nodes/agent-node.ts`, `job.ts` (shared helper), `types.ts` (additive `WorkflowLoopIterationRecord.worktree?`), `checkpoints.ts` & `run/checkpoint.ts` (redact `iteration.worktree`), `run/node-execution.ts` (pass `maxIterationRecords`)
      - `packages/extensions/workflows/src/__tests__/agent-node.test.ts`, `agent-node-worktree.test.ts`, `kill-resume.test.ts`
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`, `packages/hosts/host-builder/data/api.json`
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
  - Notes (executed 2026-12-14):
    - Unverified assumption measurement (100 sequential `agentNode` runs on one worker agent via `worker.inspect().sessions.open`): **100 before → 0 after**.
    - What changed:
      - `nodes/agent-node.ts`:
        - Tracks `ownedSession = !node.session` and closes `session` (`await session.close().catch(() => undefined)`) in `finally`, including on failure and suspension (preserving Task 8's `activeSessions.get(ctx.nodeId) === session` identity guard and `runResult.status === "aborted"` throw). Supplied sessions (`node.session`) are never closed.
        - Tracks `outcome` (`"succeeded" | "suspended" | "failed"`) and `worktreeDisposed` with one idempotent `disposeWorktree()` helper (preventing double-dispose on `profile_busy` + `dispose: "dispose"` and clearing `durable.nodeState.worktree` when disposed). Suspended runs keep their worktree until resumed; completed runs dispose under `dispose: "dispose"`; failed attempts that created their worktree (`createdHere`) dispose it before retry under `dispose: "dispose"`, reuse it via `workspace.worktree.bound` under `dispose: "keep"` when `node.session` is supplied, and otherwise record `{ path, branch }` on `durable.nodeState.iterations` (`recordFailedAttemptWorktree`, honouring `maxIterationRecords` and incrementing `nodeState.iteration` so `validateLoopCheckpointFields` stays valid).
        - Extracted `continueOrRunSession({ session, priorLeafId, runOptions, nextInput })` (shared with `job.ts`) and `continueInterruptedChild`. On an interrupted `agentNode` resume with `resumeSession` and no `ctx.resume`, preserves `priorLeafId` (not overwritten during `durable.opened()` so a second kill before settle still sees the original pre-run leaf), calls `session.continue(runOptions)`, maps `AgentDecisionError` to a suspended `RunResult` (`child_session_suspended`), and on `SessionContinueError` reads `branchRunResult` when the leaf advanced (checking `messages.length > 0` if `priorLeafId` was absent, so a legacy/synthetic checkpoint without `leafId` whose session only has its `links` metadata entry still runs the input) or runs the input when the leaf is unchanged.
      - `job.ts`: `startRun` now delegates its continue-or-run rule to `continueOrRunSession` imported from `./nodes/agent-node.js`.
      - `types.ts`, `checkpoints.ts`, `run/checkpoint.ts`, `run/node-execution.ts`: added additive `readonly worktree?: AgentNodeWorktreeOutput;` to `WorkflowLoopIterationRecord` (redacted in `serializeIterationRecord` and `redactCheckpointOutputs`), and forwarded `maxIterationRecords: state.workflow.limits?.maxIterationRecords` in `AgentNodeDurability`.
    - Tests: added `agent_node_closes_opened_session` (success, suspend + resume, and failure) and `agent_node_does_not_close_supplied_session` in `agent-node.test.ts`; `failed_attempt_worktree_disposed_before_retry` (`dispose: "dispose"`, `dispose: "keep"` fresh-session `iterations` record, and `dispose: "keep"` supplied-session reuse) in `agent-node-worktree.test.ts`; and `interrupted_agent_node_continues_not_resends` (in-flight kill continue, completed-before-checkpoint branch read, unchanged-leaf fresh run, and suspended-before-checkpoint suspension) in `kill-resume.test.ts`. All three new defect tests failed against pre-change code and pass after.
    - Checks: workflows suite 262/262 pass (including `agent-job.test.ts`); `apps/prism-agent/src/__tests__/workflow.test.ts` 5/5 pass; `examples/workflow-sqlite-resume.ts` exits 0; `bun run typecheck` green across all workspaces and `examples`; `biome check` clean across all 9 touched source/test files; `bun scripts/retired-names.mjs` 0 hits in 2,311 files; `bun scripts/host-builder-index.mjs` regenerated `packages/hosts/host-builder/data/api.json` and `--check` reports fresh.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`): this task's only row is `./workflows WorkflowLoopIterationRecord`, adding `readonly worktree?: AgentNodeWorktreeOutput;` (additive, 0 removals). The release gate's pre-existing kernel / extensions budget ceiling reds from earlier uncommitted Phase 21 work remain unchanged (`src/` untouched).
    - Docs: updated `packages/extensions/workflows/README.md` (`agentNode` session lifetime, failed-attempt worktree disposal/recording, and `"resume-session"` continue behavior) and `CHANGELOG.md` `[Unreleased]` › Fixed.
    - Later tasks:
      - Task 10: `WorkflowLoopIterationRecord` now has optional `worktree?`; loop iteration records are unaffected.
      - Task 12: delegate's `rebind` worktree resume follows the same `workspace.worktree.rebind` pattern kept intact in `agent-node.ts`.

- [x] Task 10: A `loop` node revisited in a cycle runs a new visit (conditional on plan 249 Task 2's note)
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
      - `packages/extensions/workflows/src/run/{node-execution,superstep,checkpoint,main}.ts`, `checkpoint-core.ts`, `types.ts`
      - `packages/extensions/workflows/src/__tests__/cyclic-durability.test.ts`, `nested-visits.test.ts` (note: `loop.test.ts` tests `workflowLoop`, not `loopNode`)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive `visitStart?`), `packages/hosts/host-builder/data/api.json`; regenerate and record the diff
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
  - Notes (executed 2026-12-14):
    - Precondition checked: plan 249 Task 2's note (`plans/249-…md:136`) confirmed the replay defect (`loop_node_revisit_in_a_cycle_replays_its_last_output` in `nested-visits.test.ts` ran the body once across 3 visits, with or without checkpoints, and noted "Plan 249 Further Actions holds the fix; flip this then").
    - What changed:
      - `types.ts`: added additive `readonly visitStart?: number;` to `WorkflowNodeCheckpoint`.
      - `checkpoint-core.ts`: preserved `visitStart` in `redactNodeForAdapter` (so adapters sharing a redactor do not strip it on save), included `visitStart` in `measureRedactedNodeBytes` skeleton for exact byte accounting, and validated `visitStart` in `validateLoopCheckpointFields` (non-negative safe integer and `visitStart <= (node.iteration ?? 0)`).
      - `run/main.ts`: added `visitStart?: number` to `RuntimeNodeState` and extracted `hasDoneLoopVisit(node)` (`last?.done && last.iteration >= (node.visitStart ?? 0) && (node.iteration ?? 0) === last.iteration + 1`). Updated `resumeUnleased`'s `interrupted` filter to use `hasDoneLoopVisit` (so an `idempotent: "fail"` loop killed mid-visit-2 before visit 2 finishes is properly refused with `not_idempotent` rather than fooled by visit 1's done record), restored `visitStart`, and guarded `lastOutput` fallback to `saved.iterations.at(-1).output` so a resume at the start of a new visit (`last.iteration < visitStart`) starts with `lastOutput: undefined`. Prerequisite fix in `resumeReadySet`: in superstep mode, included `saved.status === "running"` alongside `saved.status === "failed"` so a `loop` node that crashed after persisting its done iteration and before the superstep wave barrier (excluded from `interrupted` and with `readyNodeIds: []`) is scheduled to replay its done output once instead of being silently skipped.
      - `run/checkpoint.ts`: checked `node.visitStart !== c.visitStart` in `nodeMatchesCached`, and included `visitStart` in `syncNodeCheckpoint` (checkpoint and `nodeSkeleton`) and `measureProjectedNodeBytes` (`nodeSkeleton`) so cached and projected checkpoint byte counts remain exact.
      - `run/superstep.ts`: in `resolvePendingActivations`, when a `loop` node with `status === "succeeded"` is activated again, sets `nodeState.visitStart = nodeState.iteration ?? nodeState.iterations?.length ?? 0` before setting `status = "ready"`.
      - `run/node-execution.ts`: in `executeNode` `case "loop"`, scoped the replay guard via `hasDoneLoopVisit(nodeState)`, initialized `previousOutput = firstIteration > visitStart ? nodeState?.lastOutput : undefined`, and counted `maxIterations` per visit (`iteration - visitStart < maxIterations`) while keeping `iteration` and `iterationId` monotonically increasing across visits.
    - Tests:
      - Added 4 tests in `packages/extensions/workflows/src/__tests__/cyclic-durability.test.ts` (`loop node revisits in cycles (plan 260 Task 10)`): `loop_node_revisit_runs_a_new_visit` (both with and without checkpoints, asserting 6 body runs, 6 unique `iterationId`s, per-visit `previousOutput` reset, and persisted `iteration: 6, visitStart: 4`), `loop_node_crash_after_done_iteration_returns_it_once` (first visit crash after done before superstep barrier, revisit crash after done at `visitStart: 2`, revisit crash mid-visit with `idempotent: "fail"` rejecting `not_idempotent`, and kill right after the wave barrier with `visitStart: 2` resuming fresh), `loop_node_max_iterations_counts_per_visit` (6 iterations across 3 visits with `maxIterations: 2`, and `WorkflowLoopLimitError` after 2 iterations on visit 2), and `loop_checkpoint_without_visit_start_loads` (legacy checkpoint without `visitStart` resuming as `visitStart: 0`, plus fail-closed parse validation of negative / out-of-range `visitStart`).
      - Flipped `loop_node_revisit_in_a_cycle_replays_its_last_output` → `loop_node_revisit_in_a_cycle_runs_each_visit` (`bodyRuns === 3`) in `packages/extensions/workflows/src/__tests__/nested-visits.test.ts`.
      - All 5 tests failed against pre-change code and pass after.
    - Checks: workflows suite 266/266 pass; `apps/prism-agent/src/__tests__/workflow.test.ts` 5/5 pass; `bun run typecheck` green across all workspaces and `examples`; `biome check` clean across all 8 touched source/test files; `bun scripts/retired-names.mjs` 0 hits in 2,313 files; `bun scripts/host-builder-index.mjs` regenerated `packages/hosts/host-builder/data/api.json` and `--check` reports fresh.
    - Baseline diff (`bun scripts/release.mjs gate --update-baseline`): this task's only row is `./workflows WorkflowNodeCheckpoint`, adding `readonly visitStart?: number;` (additive, 0 removals). The release gate's pre-existing kernel / extensions budget ceiling reds from earlier uncommitted Phase 21 work remain unchanged (`src/` untouched).
    - Docs: updated `packages/extensions/workflows/README.md` (loop revisits, `visitStart`, per-visit `maxIterations`, and crash-resume within the active visit) and `CHANGELOG.md` `[Unreleased]` › Fixed.
    - Later tasks:
      - Task 11: `resumeUnleased` now calls `hasDoneLoopVisit(node)` in `interrupted`, restores `visitStart` with the `visitStart`-guarded `lastOutput` fallback, and `resumeReadySet` schedules `saved.status === "running"` in superstep mode; preserve all three when splitting `resumeUnleased` into `loadForResume` / `rebuildNodeStates`.

- [x] Task 11: Workflows run modules — one scheduler shell and a split resume, without dead code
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
      - `packages/extensions/workflows/src/run/{scheduler,superstep,main,skip,node-execution}.ts`, `run/shell.ts` (new), `util.ts`
      - `packages/hosts/host-builder/data/errors.json` (regenerated: error-site file/line moves only)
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
  - Notes (executed 2026-12-14):
    - What changed:
      - New `run/shell.ts`: `runSchedulerShell(state, options, body)` owns everything the two schedulers repeated: concurrency (`state.concurrency` is now set for superstep runs too; nothing in superstep mode read it before, because pacing reads it only when it is set), the nested-depth and node-count checks, `validateState`, the bus and emitter, the `abortAllSessions` listener on `state.runAbort` (Task 8), forwarding `options.signal`, `workflow_started` / `workflow_resumed`, the first checkpoint, the terminal persist, `workflow_finished`, the error mapping (`throwIfTerminalFailure`) and the result (`formatRunResult`). The body gets a `SchedulerShellContext` with three shared fatal-error writers: `recordNodeFailure` (Task 8's sibling-skip and first-failure rule, once instead of twice), `abortFromSignal`, and `failRun` (the `maxSupersteps` breach). `onAbort(cb)` lets the DAG loop register its `kick` so an abort still wakes it, as before.
      - `run/scheduler.ts`: `executeScheduler` routes supersteps as before; the DAG path is `runSchedulerShell(state, options, dagReadyLoop)`, with `dagReadyLoop` (the ready-set loop plus kick/wait) and `finalizeDagState` (the status table). `executeSchedulerBody` is gone.
      - `run/superstep.ts`: `executeSuperstepScheduler` initialises `superstep` / `pendingActivations`, then `runSchedulerShell(state, options, superstepWaves)`. The wave loop calls `finishIdleSuperstep`, `runSuperstepWave` (the worker pool) and `emitWaveFinished`. The local `formatResult` copy is gone. `abortRemaining` and `resolvePendingActivations` (with Task 10's `visitStart` rule) are unchanged.
      - `run/main.ts`: `resumeUnleased` is now a ~90-line sequence: `loadForResume` (validate options, load, ownership, schemaVersion, definition hash), `checkInterruptedNodes` (Task 10's `hasDoneLoopVisit` filter, Task 7's `refusedBefore` check for `not_idempotent` and `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`, and the `not_idempotent` save), `resolveResumeDecision` (resume input, saved approval, owner, suspensions), `rebuildNodeStates` / `rebuildSingleNodeState` (the per-node loop, keeping Task 10's `visitStart` restore and its guarded `lastOutput` fallback; `interrupted.some` became a `Set` lookup), the existing `resumeReadySet` (unchanged, so Task 10's `saved.status === "running"` superstep rule stays), `runRestoreHooks`, `restoreStateHistory`, and `applyNestedDeny`. `runWorkflow`'s ready-set build moved into `initialReadyNodes` / `collectReachable`. The lease wrapper (`resumeWorkflow`) is unchanged.
      - `run/node-execution.ts` (needed to meet the complexity bar): `runNode` (92) is split into `hydrateLoopIterations`, `executeNodeAttempt` (signal, context and timeout race), `createLoopIterationStart` / `createLoopIterationFinish` (the two loop closures, Task 7's projection check unchanged), `handleAttemptFailure` + `waitForRetryBackoff` + `abortNode` (the sibling / abort / retry / `failNode` table; the three copies of the `aborted` + `node_failed` emit are now one helper), `suspendNode`, and `settleNodeOutput` (Task 7's pre-success projection). `executeNode` (100) is a dispatch over `executeRouteNode`, `executeFanOutNode`, `executeJoinNode`, `executeLoopNode`, and `executeNestedWorkflowNode`; one `NodeExecutionResult` interface replaces the inline return type.
      - Dead code: `exactOwnershipKey` deleted from `util.ts` (no callers per `graft callers` / `graft grep`). `releaseSuccessors` lost its unused `emit` parameter and its `void emit`; its two callers (`skipNode`, `onNodeSucceeded`) were updated.
    - Complexity (`biome lint --only=complexity/noExcessiveCognitiveComplexity packages/extensions/workflows/src/run/`): before, the largest were `resumeUnleased` 127, `executeNode` 100, `executeSuperstepScheduler` 98, `runNode` 92, `executeSchedulerBody` 79, the superstep `worker` 65, `runWorkflow` 40. After, the highest is 32 (`onNodeSucceeded`, untouched), then `resolvePendingActivations` 31, `superstepWaves` 30, `executeNestedWorkflowNode` 29. Every function is below the task's bar of 40.
    - Checks: workflows suite 266/266 pass, unmodified (same count as before the task); `apps/prism-agent/src/__tests__/workflow.test.ts` and `observability/src/__tests__/workflow-spans.test.ts` pass (272/272 together with the workflows suite); `examples/workflow-sqlite-resume.ts`, `workflow-parallel-research.ts` and `workflow-event-sink.ts` exit 0; `bun run typecheck` is green across all workspaces and `examples`; `biome check` is clean on `run/` and `util.ts`; `bun scripts/retired-names.mjs` reports 0 hits in 2,312 files. No test changed, so there is no behavior change.
    - Host-builder data: `bun scripts/host-builder-index.mjs` regenerated `errors.json`. The diff only moves error sites: `ERR_PRISM_WORKFLOW_FAILED` and `ERR_PRISM_WORKFLOW_NESTED_DEPTH` from `scheduler.ts` to `shell.ts`, plus `main.ts` line shifts for `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS` and `ERR_PRISM_WORKFLOW_SUSPEND`. `--check` now reports fresh.
    - Compat baseline: `exactOwnershipKey` is not exported from `@arnilo/prism-extensions/workflows` (it is absent from `arnilo__prism-extensions.txt`). Its only baseline row is in the archived 0.12 `arnilo__prism-core.txt`, which has no live package. No export moved, so there is no baseline regeneration and no sweep addition.
    - Docs: none (internal structure).
    - Later tasks: none affected. Tasks 12–18 do not touch `run/`.

- [x] Task 12: Delegate — a suspended isolated child resumes after a restart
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
      - `packages/extensions/delegate/src/{runtime,isolation}.ts`
      - `packages/extensions/delegate/src/__tests__/{isolation,package}.test.ts` (reuse the Git and nested approval fixtures)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` and `packages/hosts/host-builder/data/api.json`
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
  - Notes (executed 2026-12-14):
    - `finishLeg` saves the checkout path, child branch and parent branch. The parent close hook previously removed the checkout during agent disposal. It now leaves a suspended sync checkout intact when the workspace supports rebind. Abandoning that suspension leaves the checkout on disk. Async cleanup remains unchanged for Task 13.
    - Resume uses the held handle first. After restart it asks the workspace to verify and bind the saved checkout once. Missing or throwing rebind, missing worktree data for an isolated child, changed isolation, and path or branch mismatches fail with `isolation_unavailable`. Checking the parent branch prevents a switch of the main checkout from redirecting the merge. Completion uses the existing `settle` and disposal path.
    - The real Git test reproduced the old failure before the fix. Two agents on one store now preserve an uncommitted file, run the approved write in isolation, merge and release the checkout. The package tests cover missing, throwing and mismatched rebinds and a legacy record without worktree fields. The existing non-isolated restart test still passes.
    - Checks passed for all 141 delegate and coding workspace tests (outside the sandbox for the CLI callback socket), `bun run typecheck`, Biome on the four TypeScript files, and the extensions compatibility gate with `--skip-tarball`.
    - Baseline diff from `bun scripts/release.mjs gate --update-baseline --package @arnilo/prism-extensions` adds only `rebind?(request: { path: string; sessionId: string; branch: string; }): Promise<IsolatedWorktree>;` to `./delegate IsolationWorkspace.worktree`. No removals. Regenerated the host-builder API index. The full packaging check still reports the extensions packed size and five kernel budget overages recorded in Task 7. Budgets are unchanged.
    - Updated the delegate README and Unreleased changelog. Reviewed the backlog entry “Resume a suspended delegated child”. Sync resume now covers isolated children. Reconcile the remaining async case after Task 13 as planned.

- [x] Task 13: Delegate — an async child that suspends returns its answer, and the three leg tails become one
  - Acceptance Criteria:
    - Functional:
      - Precondition: Task 12 is in the tree.
      - An async child that suspends is recorded on the parent session like a sync child (`recordSuspended`, today sync only, `runtime.ts:524-530`), with `mode: "async"`, and its delegation entry stays open with status `suspended`: `delegate_wait` reports `suspended` (as today) but no longer releases the entry (`tools.ts:91-99`).
      - The `delegate` service gains `resume({ childSessionId, decisions, session, signal? })`, the runtime's existing `resume` opened to async records. It re-enters `finishLeg`: the answer is stored on the delegation entry, an isolated child's branch is settled, and `delegate_wait` then returns the final text.
      - The README's async paragraph (`README.md:230`) changes from "the host resumes that session directly with `agent.session({ id }).resume(decisions)`" to the service call. A host that still resumes the child session directly gets today's behavior (no answer to the parent), and the README says so.
      - `run`, `runOnAgent`, and `resume` (`runtime.ts:229-912`) share one `runLeg(input)` for the part they repeat (open or reopen, watch, drain events into a `ChildEnd`, last text, close, `finishLeg`).
    - Performance: One retained entry per suspended async delegation until it settles or the parent session closes.
    - Code Quality: One leg tail; the child's answer is Task 1's `finalAssistantMessage(await session.messages()).text` (`lastAssistantText` was deleted in Task 1).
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
      - `packages/extensions/delegate/src/{runtime,tools,service}.ts`
      - `packages/extensions/delegate/src/__tests__/async-suspend.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt` (additive service method); regenerate and record the diff
      - `packages/hosts/host-builder/data/api.json`, `packages/extensions/delegate/README.md`, `CHANGELOG.md`, `plans/backlog.md`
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
  - Notes (executed 2026-12-14):
    - `runLeg` handles local starts, host-supplied agents and resumes. Starts retain the kernel run result for status, usage and errors. Resumes drain the event stream into the same `ChildEnd`. All paths share the watcher, final assistant text, close, settlement and slot release.
    - The parent records the mode. Legacy records default to sync. The service checks the calling session's async record and rejects concurrent resumes. A suspended wait keeps the delegation id until the answer is fully served or the parent closes. A direct child resume bypasses answer delivery and branch settlement.
    - All 112 delegate tests passed outside the sandbox for the CLI callback socket. The three new cases cover answer delivery, worktree merge and disposal with a test workspace, and direct resume. They also check foreign sessions, duplicate resume and final release. `bun examples/delegate.ts`, `bun run typecheck`, Biome on the four TypeScript files, the extensions compatibility gate with `--skip-tarball` and the regenerated host-builder index check passed.
    - Baseline diff from `bun scripts/release.mjs gate --update-baseline --package @arnilo/prism-extensions` adds only `resume(input: { readonly childSessionId: string; readonly decisions: readonly Decision[]; readonly session: SessionContext; readonly signal?: AbortSignal; }): Promise<DelegationOutcome>;` to `./delegate DelegateService`. No removals. Packaging still reports the extensions packed-size and five kernel budget overages from Task 12. Budgets are unchanged.
    - Updated the README and Unreleased changelog and marked “Resume a suspended delegated child” done in `plans/backlog.md`.

- [x] Task 14: Advisor — per-run caps end with the run, not with the 17th concurrent run
  - Acceptance Criteria:
    - Functional:
      - `createConsultLedger` (`advisor/src/consult.ts:55-85`) drops a run's `consults` and `revised` entries on `run.completed` and `run.failed` for that run id. A suspended run keeps them (its resume continues the same run).
      - The count-based `trim` (`MAX_LEDGER_RUNS = 16`) is replaced by a safety bound of 1,024 runs; past it, the oldest entry is dropped with a `warn` status note naming the bound.
      - Scenario (code-read): 17 concurrent runs on one agent, `maxConsultsPerRun: 1`; run 1 consults, then 16 more runs start and consult; run 1's second consult is refused (today run 1's entry is trimmed and it consults again).
    - Performance: State size follows live runs.
    - Code Quality: Cleanup in the package's own observe hooks.
    - Security: n/a — a cost cap, not a trust boundary.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/advisor/src/consult.ts:60-110`, `advisor/src/index.ts` (ledger setup); `src/hooks/catalog.ts:8-31` (`run.completed`, `run.failed`, `run.suspended` observe hooks)
    - Options Considered:
      - Raise `MAX_LEDGER_RUNS` — rejected: any count is wrong under enough concurrency.
    - Chosen Approach:
      - Evict on run end; keep a large safety bound.
    - API Notes and Examples:
      ```ts
      prism.hooks.on("run.completed", end);
      prism.hooks.on("run.failed", end);
      ```
    - Files to Create/Edit:
      - `packages/extensions/advisor/src/consult.ts`
      - `packages/extensions/advisor/src/__tests__/consult.test.ts`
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
  - Notes (executed 2026-12-14):
    - The ledger registers its own terminal hooks during package setup, so `index.ts` stays unchanged. One insertion-ordered map per agent holds each run's count and revision keys together. Suspension preserves both. A late revision cannot recreate a released entry.
    - The 17-run test reproduced the extra consult before the fix. All 50 advisor tests passed, including completion, failure, suspension and eviction with a warning on run 1,025. `bun run typecheck`, `bun examples/advisor.ts` and Biome lint and format passed.
    - Updated Unreleased in the changelog. The README's 16-block limit concerns evidence only. No public exports or retired names changed.

- [x] Task 15: Approval — what `effects: []` means, stated and tested, and no dead grant state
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
    - `undeclared_effects_tool_asks_in_ask_mode` verifies a confirm prompt.
    - `declared_empty_effects_tool_is_allowed_in_deny_mode`: pins the documented rule.
    - `always_grant_writes_no_session_state`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — documented rule; one session-state key no longer written
    - Docs pages to create/edit:
      - `packages/extensions/approval/README.md`: the effects rule
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-14):
    - Verified plan 244 Task 7's token matching. Documented the existing effects rule in `decideApproval`, the README and Unreleased. The mode table tests explicit `[]` in all four modes. Agent tests cover explicit `[]` in `deny` and omitted effects in `deny` and `ask`.
    - Extended the per-session grant test to inspect the memory store. It caught the `grants` entry before the fix. Removed the write and unused `session-state` capability. The in-memory grant still skips the next prompt only in the same session. Durable grants remain with plan 271.
    - All 23 approval tests passed. The combined approval and docs run passed all 94 tests outside the sandbox after the sandboxed host-builder demo failed to load MCP tools. `bun run typecheck`, Biome and the host-builder index check passed. No public exports changed.

- [x] Task 16: Context files — root layers are bounded, and per-session caches are released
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
      - `packages/extensions/context-files/src/__tests__/package.test.ts` and `packages/hosts/host-builder/data/api.json`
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
  - Notes (executed 2026-12-14):
    - Checked `composeSystemPrompt` in `src/system-prompts.ts:18-38`. It sorts and combines layers without a byte cap. Root and nested files now share a reader limited to the configured bytes plus one. Root layers keep complete lines and a marker, with one warning per path and size per agent. Nested files retain the skip policy. Both maps delete the closed session.
    - All three new tests failed before the fix. All 57 context-files tests passed, including the 1 MiB file, the five-byte read at a four-byte limit, exact fit, warning deduplication and independent cleanup of two sessions. Workspace typecheck, Biome, the regenerated host-builder index check and the extensions compatibility gate with `--skip-tarball` passed.
    - Baseline diff from `bun scripts/release.mjs gate --update-baseline --package @arnilo/prism-extensions` adds `readonly maxLayerBytes?: number` to `ContextFilesConfig` and `ContextFileLayerOptions`, plus `readonly onTruncate?: (path: string, size: number, omitted: number) => void` to `ContextFileLayerOptions`. No removals. Packaging still reports the extensions packed-size and five kernel budget overages recorded in Tasks 12 and 13. Budgets are unchanged.

- [x] Task 17: Tool-result folding — sizes cached per call, summaries concurrent, failures not retried every turn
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
      contextEngineering({ fold: { summarize: { model: "mock/small" }, summaryConcurrency: 4 } });
      ```
    - Files to Create/Edit:
      - `packages/extensions/context-engineering/src/{fold,fold-row,handler,config,state,attention}.ts`
      - `packages/extensions/context-engineering/src/__tests__/fold-cache.test.ts` (new) and `fold.test.ts`
      - `packages/hosts/host-builder/data/api.json`, `scripts/retired-names.json`, and the caller fixture in `scripts/context-rot/run.test.mjs`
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
  - Notes (executed 2026-12-14):
    - Verified session-unique IDs in `src/agent-session/tool-call-ids.ts`. Batch planning, projection and attention share one session cache. Closing a session releases the cache. Exclusion, recency and age checks precede serialization. A conservative bound skips obviously short strings. Exact JSON sizes for other new payloads require one serialization. Building the provider view still walks the draft in order, while serialization and measurement scale with newly eligible rows.
    - Workers preserve message order and default to four simultaneous summaries. A failure writes `{ id, failed: true }` and yields a summary-free stub. Reopening restores model outcomes beyond the attention ledger's 64-body window. Corrected the example to use `fold.summarize.model`.
    - All three named regressions failed before the change. The 200-row test covers 50 builds and session cleanup. Four 100 ms calls finished within 250 ms, and an explicit limit of two held. The failure test covers five builds and a reopen after 65 more records. The context-rot grader now creates its missing fixture directory before writing records.
    - All 111 context-engineering and context-rot tests passed. Workspace typecheck, extension typecheck, Biome, host-builder index check and the extensions compatibility gate with `--skip-tarball` passed. Regenerated the retired-name list. The sweep found zero hits in 2,314 files and all seven tests passed.
    - Baseline diff from `bun scripts/release.mjs gate --update-baseline --package @arnilo/prism-extensions` adds optional `summaryConcurrency` to `ContextEngineeringFoldConfig` and `ToolResultFoldOptions`, its resolved value to both resolved types, and optional `rowCache` to `ResolvedToolResultFoldOptions`. Task 17 removes only `./context-engineering formatFoldedToolResult`, the deprecated identity function. Packaging still reports the extensions packed-size and five kernel budget overages recorded in Task 16. No budget changed.

- [x] Task 18: Compaction — the two summaries run concurrently, and a dead type is removed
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
      - `packages/extensions/compaction/src/__tests__/strategy.test.ts`
      - `packages/extensions/compaction/src/__tests__/runtime.test.ts`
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
  - Notes (executed 2026-12-14):
    - History and the optional split-turn prefix now run together with `Promise.all`. History still comes first in the combined text. Redaction, file operations, output limits and sequential history chunks are unchanged. Deleted the unused internal `ProviderRequestTransform`. No public baseline changed.
    - The two 100 ms calls took 243 ms before the change and 101 ms in the final focused run. The regression checks both prompts and exact output order. The strategy and runtime tests now identify prompts independently of arrival order because the history call resolves its input limit first. A separate scripted check confirmed that abort reaches both requests and either failure rejects compaction.
    - All 63 offline compaction tests passed. The live provider smoke test was skipped. Both compaction examples passed in the docs gate. Workspace typecheck, Biome on the changed files, host-builder index, transcript and export checks passed. The regenerated retired-name list yielded zero hits in 2,321 files and all seven sweep tests passed.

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

### Verification results (2026-12-14)

- Core build, typecheck, transcript and public export tests, docs and examples, host-builder index and retired-name checks passed. The extensions suite passed 1,552 tests with 71 skips. Prism Agent passed 84 with one skip.
- `bun run test` passed five of nine stages, including workspace suites and examples. Failures remain in performance budgets, timing benchmarks, root suites (network and host import checks) and gate suites (including inventory, manifest, lint and generated docs checks). After the unused-export report refreshed, the deprecation check passed. The evidence check flags the unclassified workflow export `isNodeTimeoutError`.
- `bun scripts/release.mjs gate` still reports the extensions packed-size and five kernel budget overages recorded in Tasks 16–17. No ceilings changed.

## Compromises Made

- Split-turn compaction can have two model requests in flight. A caller abort cancels both. If one request fails, compaction rejects and the other request can still finish.

## Further Actions

- Before release, resolve the repository checks listed above and rerun whole-plan verification.
