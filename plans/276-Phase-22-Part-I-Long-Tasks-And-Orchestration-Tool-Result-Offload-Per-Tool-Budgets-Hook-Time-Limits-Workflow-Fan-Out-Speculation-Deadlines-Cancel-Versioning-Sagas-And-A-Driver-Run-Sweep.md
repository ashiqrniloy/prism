# Phase 22 Part I — long tasks and orchestration: tool-result offload, per-tool budgets, hook time limits, workflow fan-out, speculation, deadlines, cancel, versioning, sagas, and a driver run sweep

## Objectives

- Let `session.abort()` and `maxWallTimeMs` end a run stuck in a provider stream or a hook (kernel-run K8). The provider loop checks the abort only when an event arrives (`src/agent-session/session/provider-round.ts:429-430`, `for await (const event of stream) { throwIfAborted(turnAbort.signal); … }`), and the hook bus awaits each handler with no signal and no timer (`src/hooks/bus.ts:255-343`). Tools are raced (`executeInterruptibly`, `src/tools.ts:347-391`); these are not. Add per-hook time limits on the same race.
- Cap the size of a tool result in the kernel, and offload what is over the cap to a stored reference the model can page through (kernel-run K11). Nothing in the limits contract bounds a result (`DEFAULT_RUN_LIMITS`, `src/run-limits.ts:43-70`); a tool that returns tens of megabytes is cloned into history, the snapshot cache and the store, and the next request fails on `maxRequestBytes`.
- Let a tool author or host bound how often one tool runs per run. Only the global `maxToolCalls` (`src/run-limits.ts:47,61`) and per-call `timeoutMs` exist.
- Give `fanOut` a failure policy and per-item durability. Today one failed item fails the node (`packages/extensions/workflows/src/nodes/fan-out.ts:82-94`) and a resume re-runs every item.
- Add speculative attempts: N agent attempts in separate worktrees, and a choice of the one to merge, within the roadmap's rule that a model's judgment is never the deciding check.
- Give delegate children and fan-out items a shared scratchpad.
- Give human steps deadlines (`timeoutMs`, `onTimeout`) and a listable pending query.
- Make the stored cancel request do something (ext-orchestration W11): `requestCancel`/`isCancelRequested`/`clearCancelRequest` (`workflows/src/checkpoints.ts:99-158`, declared at `types.ts:466-468`) have no caller in `packages/`, `apps/` or `src/`.
- Let an in-flight run continue on a new revision of its workflow through a declared migration, instead of the hard refusal on a definition hash mismatch (`workflows/src/run/main.ts:270-273`).
- Add saga compensation: a per-node `compensate`, run in reverse on failure or deny. Loop iterations already carry an `iterationId` "compensation key" (`workflows/src/types.ts:115-117,343-345`) that nothing uses.
- Sweep orphaned driver runs at startup: a pidfile per run directory, and a sweep of vendor process groups, overlays and exclude blocks a killed host left behind (pairs with kernel-plumbing KP-8, whose live-process part is plan 256 Task 14).
- Close the remaining ext-orchestration feature bullets no §7 row covers: schedules and triggers for workflows and jobs, and model-router session-sticky choice, a quality tier, and half-open probe metrics.

## Expected Outcome

- With a custom provider whose stream never yields, `session.abort()` settles `run()` within 100 ms with `aborted`, and `maxWallTimeMs: 100` ends it with the wall-time breach. A `tool.call` handler that never resolves is cut off the same way; with `limits.maxHookTimeMs` (or a registration's `timeoutMs`) a slow handler times out and is handled by its kind's error policy (observe: `hook.error`; transform with `onError: "ignore"`: value kept; transform and around otherwise: `HookError` with code `ERR_PRISM_HOOK_TIMEOUT`; `tool.call`: deny).
- `limits.maxToolResultBytes` (proposed default 512 KiB) bounds the text and value of every tool result before it reaches events, the ledger, the effect store and the branch. An oversized result keeps a head and a tail and says how much was cut. When the session store implements the new `toolResults` capability, the full result is stored, the branch carries the preview plus a `prism-result:` reference, and the kernel registers `read_tool_result { ref, offset?, length? }`.
- `ToolDefinition.maxCallsPerRun` and `AgentConfig.tools.budgets` / `RunOptions.tools.budgets` bound calls per tool per run; a call over budget gets a `tool_budget_exhausted` tool error and the run goes on. The counters survive suspend, resume and turn checkpoints with the run's other counters.
- `fanOut({ settle: "all" })` returns one `{ ok: true, value } | { ok: false, error }` per item; `settle: "failFast"` (default) keeps today's behavior plus sibling abort (plan 260 Task 8). With checkpoints, finished items are recorded and a resume runs only unfinished items; `itemRetries` retries one item without restarting the others.
- `speculate({ attempts, node, check, select? })` runs N agent attempts, each in its own worktree, runs a deterministic `check` (host code, typically named `coding_check` commands) in each, and picks the attempt by code: the first that passes, or a host `select` function over the check results. A model may run in an `agentNode` before it and its output is data `select` can read, but it never decides by itself. The losing worktrees are disposed; the winner is merged through the workspace service.
- A `scratchpad` service and tool, scoped to the root session of a delegation tree or a workflow run, holds up to 256 bounded keys that delegate children and fan-out items read and write.
- `humanGate({ timeoutMs, onTimeout })` fails, passes, or routes when nobody answers in time, with or without a UI; `listPendingHumanSteps` lists suspended human steps with their deadlines; `expireHumanSteps` resumes those past their deadline.
- `cancelWorkflow({ workflowId, runId })` writes the stored request; a live run checks it at every checkpoint write and lease renewal and stops with status `cancelled`; a suspended run that is resumed after a cancel request ends `cancelled` without running a node.
- `defineWorkflow({ …, revision, migrations })` lets `resumeWorkflow` load a checkpoint written by an earlier revision when a migration from that revision exists; otherwise the hash mismatch error stays.
- A node's `compensate(ctx, output)` runs, newest first and at most once each, for every succeeded node when the run fails or is denied; the result reports which compensations ran and failed.
- Each driver run directory holds `run.pid` (host pid, vendor process group id, start time). `sweepDriverRuns(profileHome)` (called by `prism-driver-process` at startup, and exported for hosts) stops vendor groups whose host is gone, removes their overlays and exclude blocks, and deletes the run directory.
- `@arnilo/prism-extensions/schedules` starts `runWorkflow`/`runAgentJob` on a cron expression or a package event, under a lease so one process fires each tick.
- The model router keeps a session on the model it last chose while that model is healthy (prompt-cache friendly), can rank candidates by a configured `tier`, and emits half-open probe outcomes as `router.decision` events.

This plan implements roadmap **Phase 22 Part I** (the Phase 22 entry is written by plan 268 Task 2; Phase 22 does not exist in `roadmap.md` until that task lands). **Released after 0.15.0; no version bump or publish.** It changes kernel contracts — a run-limits axis and its error code, the hook bus's abort and timeout behavior with a new registration option and error code, a `ToolDefinition` field and a tools config field, a `SessionStore` optional capability, and a kernel-registered tool — and creates a package subpath (`schedules`), so **Task 1 is the phase review** and carries the kernel-placement proof (`.claude/skills/create-plan/references/prism.md` §1) for every kernel candidate: tool-result cap and offload, per-tool budgets, hook time limits. Dependencies: plan **243** Task 5 (a large durable result completes without its result) before Task 5; plan **255** Tasks 12–13 (the per-run `RunScope` and the split `dispatchToolCallInScope`) before Tasks 2–6, which put their state on the run scope; plan **257** Task 4 (`raceAbort` in the provider kit) before Task 2; plans **249** and **260** (workflow resume fixes, sibling abort and `timeoutMs` enforcement, agent nodes that close what they open, checkpoint size checks) before Tasks 7–13; plan **256** Task 14 (driver exit hooks) before Task 14. kernel-run K8 and K11 come to this plan from plan 255's scope; ext-orchestration W11 from plan 260's.

Not in this plan: the "durable approval grants and an audit event per decision" bullet of the ext-orchestration feature list is plan 271's approvals work (plan 260's header records the same split). REPORT §7.3's Workflows row and §7.2's "Human-step deadlines …" row are both planned here.

Roadmap check for Task 8 (2026-12-05): "Out of scope — Gates that use a model's judgment as the deciding check. `gateNode` is deterministic code; a host can run a model in an `agentNode` before a gate." (`roadmap.md:2650`). The report's version of speculative attempts has advisor `validateCompletion` (one model call, `packages/extensions/advisor/src/validate.ts:186-191`) "picking the branch to merge", which is a model's judgment deciding. Task 8 plans the compliant shape (a code `check`, an optional code `select`, model output only as data from an `agentNode`) and records the model-picks-the-branch version as an owner decision; it is not planned.

Owner decisions this plan needs: (1) Task 4 — the default for `limits.maxToolResultBytes` (proposed 512 KiB; `null` disables); (2) Task 8 — whether a model judge may ever decide the merge (proposed: no, per the out-of-scope line; a yes needs a roadmap change first); (3) Task 15 — the new `schedules` subpath in the `@arnilo/prism-extensions` bundle (a subpath, not a bundle, so not strictly an owner decision; named because it adds a long-running timer to hosts that load it).

Cost knobs: Task 5 writes one store row per oversized tool result (none without the capability); Task 7's per-item durability adds one checkpoint write per finished item (`checkpointItems: false` keeps today's writes); Task 8 runs `attempts` agent runs instead of one (N times the model calls and tokens of the node) and one check per attempt; Task 10's `expireHumanSteps` reads one checkpoint page per call; Task 11 adds one cancel-flag read per checkpoint write and lease renewal; Task 13 runs one host function per succeeded node on failure; Task 15 holds one timer and one lease renewal per schedule. Each task states its cost in the owning README or docs page.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` on the tree at the time of execution:
      - (a) **Provider stream and hook dispatch.** Every await in the provider turn that a non-cooperating provider or `model.call` handler can hold (`provider-round.ts:411-430` and the stream's `return()`); every bus dispatch path (`observe`, `transform`, `decide`, `around` in `src/hooks/bus.ts:238-343`) and the identity each receives (`contextFor(payload, identity)`); where the run signal and the wall-time limit live after plan 255's `RunScope`; whether plan 257's `raceAbort` is in the tree and fits.
      - (b) **Tool result path.** Every place a `ToolResult` is copied or measured between `executeInterruptibly` and the branch: redaction, the effect store (`src/tools.ts:488-500`, `src/tool-effects.ts:39,151,323-328`), `tool.completed`, `appendToolCallRecord`, the `tool.execute` around hook and the `tool.result` transform (`src/loop/run-controller.ts:474-532`), history append, the snapshot cache; and the size rule plan 243 Task 5 left (`ERR_PRISM_TOOL_EFFECT_LIMIT` fallback).
      - (c) **Store capability seam.** How `sessionStoreCapabilities` derives capabilities (`src/session-stores.ts:429-435`), how `inspect().store` and `storeConformance` (`src/testing/store-conformance.ts`) use them, and what each shipped store (memory in `src/session-stores.ts`; `packages/extensions/store-sqlite`, `store-postgres`, `store-jsonl`) does on `deleteSession` and `fork`, so a blob written for a session is deleted and forked with it.
      - (d) **Per-tool counters.** How `RunLimitTracker` counters are checkpointed in suspended runs and turn checkpoints (`src/run-limits.ts:202,590`, `src/agent-run-state.ts`), and where a blocked tool result with a code is produced (`blocked(...)`, `src/tools.ts`).
      - (e) **Kernel placement proof** for each kernel candidate, written as "can an existing hook, slot, `PackageAPI` member or primitive express it?":
        - Tool-result cap: a `tool.result` transform runs after `tool.completed`, the ledger row and the effect store have already received the full result (`run-controller.ts:521`), so no package can bound those copies; it is a safety floor every agent needs without a policy package (roadmap §1 "safety floor"). Kernel.
        - Offload: the blob must be written before the same copies and deleted with the session; only the session store sees session deletion and fork. Proposed: an optional `SessionStore` capability plus a kernel tool registered only when it exists, as `load_skill` is registered only for progressive disclosure (`docs/tools.md:329-341`). Record any alternative found (for example a host-supplied object on `AgentConfig` like `effectStore`, `src/contracts-protocol.ts:102`) with its rejection reason.
        - Per-tool budgets: a package can count calls in a `tool.call` handler, but its counts are not in the run state, so they reset on suspend/resume and on continuation after a crash, while `maxToolCalls` does not; and a tool author's `maxCallsPerRun` must hold without a policy package. Kernel, on the existing `RunLimitTracker`.
        - Hook time limits: only the bus awaits a handler; nothing outside it can race it. Kernel.
      - (f) **Workflows.** The fan-out pool and node-state shape after plan 260 Task 8 (`nodes/fan-out.ts`, `run/node-execution.ts:474-512`); the checkpoint node-state fields a per-item record and a `compensated` mark can use (`checkpoint-core.ts`, `run/checkpoint.ts`); the suspension record a human step writes (`run/suspensions.ts`, `nodes/gate.ts:82-111`) and whether `host.ui.request` accepts a signal (`src/host/types.ts`); the lease renewal loop (`run/main.ts:211-245`) and every checkpoint write site for cancel polling; `hashWorkflowDefinition` (`util.ts:26`) and `revision` (`types.ts:332`).
      - (g) **Speculation and scratchpad.** What the workspace service offers for create, diff, merge and dispose (`packages/tools/coding/src/workspace/service.ts:113,510`), how an agent node binds a worktree (`workflows/src/nodes/agent-node.ts:61-187`); how a delegate child gets its tool allow-list and whether it can learn its root session (`delegate/src/runtime.ts:282-352`, `delegate/src/activity.ts:18`, `tools.ts:140,174`), which decides where the scratchpad is scoped.
      - (h) **Driver runs.** The run directory layout (`src/driver-kit/materialize.ts:44`), the overlay and exclude writers (`src/driver-kit/git-exclude.ts`), the spawn with its own group (`packages/hosts/driver-process/src/driver.ts:255-271`), and what plan 256 Task 14 already did on the live-process path.
      - (i) **Schedules and router.** Leases available to a package (`workflows/src/memory-leases.ts`, the store packages' `leases.ts`); the router's candidate selection and circuit state (`model-router/src/around.ts`, `router/types.ts:305`).
    - Performance: n/a — read-only.
    - Code Quality: each finding that changes a later task is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: records whether an offloaded result could be read across sessions or owners under each store's current scoping (needed by Task 5's criteria), and whether a scratchpad key could cross tenants.
  - Approach:
    - Documentation Reviewed:
      - `roadmap.md` §1 (kernel rules), §2.4 (hooks), §2.5 (loop primitives), Out of scope (`:2634`, `:2650`)
      - `docs/hooks.md`, `docs/tools.md`, `docs/limits.md`, `docs/agent.md` (limits table), `docs/slots.md` (store capabilities), `docs/drivers.md`
      - `code-reviews/2026-12-05-non-memory/areas/kernel-run.md` K8, K11 and its "Feature suggestions"; `areas/ext-orchestration.md` W11 and its "Feature suggestions"; REPORT §7.2–7.3
    - Options Considered:
      - Skip the review — rejected: four kernel additions and a new subpath need the placement proof first.
    - Chosen Approach:
      - Read, record, then confirm or re-cut Tasks 2–17.
    - API Notes and Examples:
      ```bash
      timeout 60 graft callers dispatchToolCallInScope --depth all
      timeout 60 graft callers sessionStoreCapabilities --depth all
      timeout 60 graft grep "isCancelRequested"
      ```
    - Files to Create/Edit:
      - `plans/276-…md`: the task note only
    - References:
      - kernel-run K8, kernel-run K11, ext-orchestration W11; plans 243, 249, 255, 256, 257, 260
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none — the review changes no behavior
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Abort and the wall limit end a run stuck in a provider stream
  - Acceptance Criteria:
    - Functional:
      - The provider turn reads the stream through its iterator and races each `next()` against the turn's abort signal (`turnAbort.signal`, which the run signal and the wall-time limit already abort). When the signal wins, the turn calls the iterator's `return()` without awaiting it past 1 s, and raises the abort the run's catch already handles (`aborted` for `session.abort()`, the wall-time `RunLimitError` for `maxWallTimeMs`). A late event from the abandoned stream is dropped.
      - The same race covers the `model.call` around dispatch that returns the stream (a handler that never returns its iterable).
      - Scenario (probe `kernel-run/p4.ts` case d): a custom provider whose `generate` returns an iterable that never yields, or a `model.call` wrapper that ignores `request.signal`. Today `session.abort()` and `maxWallTimeMs: 100` both left `run()` pending past 1.5 s.
    - Performance: no timer is armed per event; one abort listener per turn.
    - Code Quality: the race uses plan 257 Task 4's `raceAbort` (or the same function moved into the kernel if it is in the provider kit only); one helper for stream reads.
    - Security: a provider cannot hold a run past its wall limit; nothing new reaches the provider.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session/provider-round.ts:403-450`; `src/tools.ts:347-391` (`executeInterruptibly`, the pattern); plan 257 Task 4 (`raceAbort`)
    - Options Considered:
      - Require providers to honour `request.signal` — rejected: custom providers and wrappers are host code the kernel must survive.
      - A per-event timeout — rejected: slow but live streams are legitimate; the abort and the wall limit are the bounds.
    - Chosen Approach:
      - Race `next()` against the turn signal and close the iterator.
    - API Notes and Examples:
      ```ts
      const next = await raceAbort(iterator.next(), turnAbort.signal); // throws signal.reason on abort
      ```
    - Files to Create/Edit:
      - `src/agent-session/session/provider-round.ts`
      - `src/__tests__/abort-aware-provider.test.ts`: new
      - `docs/agent.md` (abort and wall limit cover a silent provider), `docs/provider-kit.md` (custom providers), `CHANGELOG.md`
    - References:
      - kernel-run K8 (provider part); probe `kernel-run/p4.ts` case d
  - Test Cases to Write:
    - `abort_ends_a_run_on_a_silent_provider` (probe first): settles within 100 ms with `aborted`. Fails today.
    - `wall_limit_ends_a_run_on_a_silent_provider`.
    - `model_call_wrapper_that_never_returns_is_aborted`.
    - `abandoned_stream_return_is_called_and_late_events_dropped`.
    - Loop conformance (`src/testing/loop-conformance.ts`) passes on the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — abort and wall-limit behavior
    - Docs pages to create/edit:
      - `docs/agent.md`, `docs/provider-kit.md`; `CHANGELOG.md` `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Hook time limits and abort-aware hook dispatch
  - Acceptance Criteria:
    - Functional:
      - Every handler call in `observe` (async part), `transform`, `decide` and `around` is raced against the run's signal when the dispatch belongs to a run (the bound bus knows the session; the run scope gives the signal). On abort the dispatch rejects with the run's abort reason; the handler's promise is detached and its late result dropped.
      - New run-limits axis `maxHookTimeMs` (default `null`, narrowing like `maxToolTimeMs`) and a registration option `timeoutMs` on `prism.hooks.on(...)` (the smaller applies). A handler that exceeds it is treated as a throw with `HookError` code `ERR_PRISM_HOOK_TIMEOUT`, so each kind keeps its documented error policy: observe emits `hook.error`; transform with `onError: "ignore"` keeps the current value and emits `hook.error`; other transforms and `around` fail the run naming the package and hook; `tool.call` denies with `"<package>:tool.call timed out"` (plan 255 Task 9's deny text shape).
      - For `around`, the limit applies to the handler's own time, not to the time spent in `next()` (the onward call has its own bounds), measured by pausing the timer while `next()` runs.
      - Scenario (probe `kernel-run/p4.ts` case e): a `tool.call` handler that never resolves. Today `session.abort()` and `maxWallTimeMs: 100` both left `run()` pending past 1.5 s.
      - Dispatches outside a run (package setup, `agent.inspect`) are not raced and are not limited.
    - Performance: one timer per handler call only when a limit is set; no timer otherwise.
    - Code Quality: one `raceHandler` helper in `bus.ts` used by all four dispatchers; the catalog rows in `docs/hooks.md` gain the timeout policy.
    - Security: a slow or hostile handler cannot hold a run past its wall limit; a timed-out `tool.call` handler denies (fails closed), never allows.
  - Approach:
    - Documentation Reviewed:
      - `src/hooks/bus.ts:238-343`, `src/hooks/types.ts:55-75` (registration options), `docs/hooks.md:25-40` (`onError`, priority, fail-closed rules)
      - `src/run-limits.ts:280-330` (`maxToolTimeMs` narrowing, the model for `maxHookTimeMs`)
    - Options Considered:
      - Timeouts only, no abort race — rejected: the abort must work with no limit configured.
      - One fixed kernel timeout — rejected: hosts differ; default stays off and the abort race is always on.
    - Chosen Approach:
      - Abort race always, timeout when set, each kind's existing error policy on timeout.
    - API Notes and Examples:
      ```ts
      prism.hooks.on("tool.call", handler, { id: "policy", timeoutMs: 2_000 });
      createAgent({ model, limits: { maxHookTimeMs: 10_000 } });
      ```
    - Files to Create/Edit:
      - `src/hooks/bus.ts`, `src/hooks/types.ts`, `src/run-limits.ts`, `src/contracts-protocol.ts` (`RunLimits.maxHookTimeMs`), `src/packages/api.ts` (registration option validation)
      - `src/__tests__/hook-time-limits.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive; regenerate with `bun scripts/release.mjs gate --update-baseline`, diff and attribution in the note
      - `docs/hooks.md`, `docs/limits.md`, `docs/agent.md` (limits table), `CHANGELOG.md`
    - References:
      - kernel-run K8 (hook part); probe `kernel-run/p4.ts` case e; kernel-run "Feature suggestions" ("Hook time limits and abort-aware hook dispatch … `limits.maxHookTimeMs`"); REPORT §7.3 row "Tool result cap with offload …, per-tool budgets, and hook time limits"
  - Test Cases to Write:
    - `abort_ends_a_run_stuck_in_tool_call_handler` (probe first). Fails today.
    - `wall_limit_ends_a_run_stuck_in_a_transform`.
    - `observe_timeout_emits_hook_error_and_run_continues`.
    - `ignore_transform_timeout_keeps_value`; `transform_timeout_fails_the_run_naming_the_package`.
    - `tool_call_timeout_denies`.
    - `around_timeout_excludes_time_in_next`.
    - `registration_timeout_narrows_the_run_limit`.
    - Invariants from `references/prism.md` §4: deny wins; observer timeouts never fail a run; tested from the default loop and a custom loop.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a limits axis, a registration option, an error code
    - Docs pages to create/edit:
      - `docs/hooks.md` (timeout per kind, abort), `docs/limits.md`, `docs/agent.md`; `CHANGELOG.md` `## [Unreleased]`, Added and Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: A kernel cap on tool result size
  - Acceptance Criteria:
    - Functional:
      - New run-limits axis `maxToolResultBytes` (default per owner decision 1, proposed 524,288; `null` disables; narrowing by min). The size is the UTF-8 bytes of the result's text blocks plus the JSON bytes of `value`; media blocks keep their own media limits and are not counted.
      - In `dispatchToolCallInScope`, after redaction and before the effect store, `tool.completed`, the ledger and the branch, an oversized result is replaced by a truncated one: the first 60% and last 20% of the cap from the text (cut on UTF-8 boundaries), a marker line `[tool result truncated: <N> of <M> bytes shown]`, `value` dropped when it alone is over the cap, and `metadata.truncated = { originalBytes, shownBytes }`. The same check runs again after the `tool.result` transform (a transform can enlarge a result).
      - An error result is capped the same way. A result under the cap is unchanged byte for byte.
      - Scenario (read, K11): a tool returns 30 MB of text; today it is cloned into history, the snapshot cache and the store, and the next request fails on `maxRequestBytes`. After the fix the branch holds at most the cap and the next request is sent.
    - Performance: one size measurement per result (a running byte count over text blocks; `JSON.stringify` of `value` only when present).
    - Code Quality: one `capToolResult(result, cap)` function in `src/tools.ts` (or a small `src/tool-result-cap.ts`), used at both points.
    - Security: the cap applies after redaction, so a cut never splits a redaction marker into a partial secret; the marker carries counts only.
  - Approach:
    - Documentation Reviewed:
      - `src/tools.ts:476-560` (dispatch order), `src/loop/run-controller.ts:474-532`, `src/run-limits.ts:43-70,280-330`, `docs/limits.md`
    - Options Considered:
      - Cap in a package `tool.result` transform — rejected by Task 1 (e): events, ledger and effect store already hold the full result by then.
      - Fail the call over the cap — rejected: the tool's side effect has happened; a truncated success is more useful than an error.
    - Chosen Approach:
      - Truncate-and-mark at dispatch and after the transform, as a run-limits axis.
    - API Notes and Examples:
      ```ts
      createAgent({ model, limits: { maxToolResultBytes: 256 * 1024 } });
      ```
    - Files to Create/Edit:
      - `src/tools.ts`, `src/loop/run-controller.ts`, `src/run-limits.ts`, `src/contracts-protocol.ts`
      - `src/__tests__/tool-result-cap.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive
      - `docs/limits.md`, `docs/tools.md` ("A call always has a result"), `docs/agent.md`, `CHANGELOG.md` (Changed: behavior-changing default)
      - `apps/prism-agent`: none expected; its suite must stay green
    - References:
      - kernel-run K11; kernel-run "Feature suggestions" ("Tool result cap with truncation or offload … `limits.maxToolResultBytes`"); REPORT §7.3 row "Tool result cap with offload"
  - Test Cases to Write:
    - `thirty_megabyte_result_is_capped_before_the_branch` (the K11 scenario as a test). Fails today (no cap).
    - `capped_result_keeps_head_and_tail_and_marker`.
    - `transform_that_enlarges_is_capped_again`.
    - `under_cap_result_is_unchanged`.
    - `cap_cuts_on_utf8_boundaries`.
    - `null_disables_the_cap`; `run_limit_narrows_agent_limit`.
    - Tool conformance (`src/testing/tool-conformance.ts`) passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a limits axis with a default
    - Docs pages to create/edit:
      - `docs/limits.md`, `docs/tools.md`, `docs/agent.md`; `CHANGELOG.md` `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Offload oversized results to the session store, and `read_tool_result`
  - Acceptance Criteria:
    - Functional:
      - `SessionStore` gains an optional capability `toolResults`: `putToolResult({ sessionId, toolCallId, ownership, content, value? }) → { ref }` and `readToolResult({ ref, sessionId, ownership, offset, length }) → { text, totalBytes }`. `sessionStoreCapabilities` derives it from method presence; `inspect().store` lists it.
      - When the cap of Task 4 is hit and the store has the capability, the kernel stores the full (redacted) result first, then the branch, events, ledger and effect store get the truncated result with `metadata.resultRef = "prism-result:<ref>"`. A failed `put` falls back to plain truncation and emits `hook.error`-style `tool.result_offload_failed` on the run (no secret, no content).
      - With the capability present and `maxToolResultBytes` set, the kernel registers `read_tool_result { ref, offset?, length? }` (`effects: ["read"]`, `length` at most 64 KiB, default 32 KiB), as it registers `load_skill` only when needed. It reads only refs of the calling session (or of a session it was forked from, through `metadata.forkedFrom`), with the same ownership scope; anything else returns `tool_result_not_found`.
      - A durable-effect tool whose result was offloaded completes its effect record with `resultRef` instead of the plan 243 Task 5 "without result" fallback, so a replay returns the stored result through the ref.
      - The memory store (`src/session-stores.ts`), `store-sqlite`, `store-postgres` and `store-jsonl` implement it. SQLite and Postgres add a `prism_tool_results` table (migration) keyed by session and ref, with the session's ownership columns, deleted by `deleteSession` and by retention with the session; JSONL writes `<session>.results/<ref>.json` beside the session file, removed with it. Fork copies the rows (or files) for the forked session.
      - `storeConformance` gains a `tool-results` leg: put, ranged read, cross-session refusal, cross-owner refusal, delete with session, fork copy.
    - Performance: one store write per oversized result; reads are ranged; the branch and snapshot cache never hold the full result.
    - Code Quality: one capability in the store contract, one kernel tool module; stores share the conformance leg. Ref format is opaque to the model.
    - Security: refs are random (128-bit), never derived from content; reads check session and ownership in the store query, not only in the kernel; stored content is the redacted result.
  - Approach:
    - Documentation Reviewed:
      - `src/session-stores.ts:429-435`, `docs/slots.md:12-20` (store capabilities by method presence), `src/testing/store-conformance.ts`
      - `src/contracts-protocol.ts:675-735` (`ToolEffectRecord.resultRef`, `ToolEffectStore.complete`), `src/tool-effects.ts:148-210`
      - `docs/tools.md:329-341` (`load_skill` registered on demand)
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence}.ts`, `store-postgres/src/{ddl,migrations,persistence}.ts`, `store-jsonl/src/jsonl-store.ts`
      - plan 243 Task 5 ("the kernel has no blob store to write the result to; tool result offload is plan 276")
    - Options Considered:
      - A new entry kind on the branch — rejected: whole-branch reads and the snapshot cache would load the blob again.
      - A host object on `AgentConfig` (like `effectStore`) — rejected unless Task 1 finds otherwise: it would not be deleted, forked or scoped with the session.
      - A package `tool.result` transform plus a package tool — rejected by Task 1 (e): too late for events, ledger and effect store.
    - Chosen Approach:
      - An optional store capability with a kernel read tool, so the blob lives and dies with its session.
    - API Notes and Examples:
      ```json
      { "name": "read_tool_result", "arguments": { "ref": "prism-result:7f3c…", "offset": 32768, "length": 32768 } }
      ```
    - Files to Create/Edit:
      - `src/contracts-protocol.ts` (store methods), `src/session-stores.ts` (memory store, capability list), `src/tools.ts`, `src/tool-result-read.ts` (new: the kernel tool), `src/agent-session/create-agent.ts` (conditional registration)
      - `src/testing/store-conformance.ts`: `tool-results` leg
      - `packages/extensions/store-sqlite/src/ddl.ts`, `migrations.ts`, `persistence.ts`; `store-postgres/src/ddl.ts`, `migrations.ts`, `persistence.ts`; `store-jsonl/src/jsonl-store.ts`; each package's tests run the leg
      - `src/__tests__/tool-result-offload.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`: additive
      - `docs/slots.md` (store capability), `docs/tools.md`, `docs/limits.md`, store READMEs (`packages/extensions/store-*/README.md`: table, migration, cost of one row per oversized result), `CHANGELOG.md`, `packages/extensions/CHANGELOG.md`
    - References:
      - kernel-run K11 (offload part); kernel-run "Feature suggestions" ("the effect store's `resultRef` already models a reference"); REPORT §7.3 row "Tool result cap with offload to a resource ref"
  - Test Cases to Write:
    - `oversized_result_is_offloaded_and_readable_in_pages`.
    - `read_tool_result_refuses_other_session` and `…_other_owner`.
    - `offload_failure_falls_back_to_truncation`.
    - `durable_effect_completes_with_result_ref_and_replays_full_result`.
    - `no_capability_registers_no_read_tool`.
    - Store conformance `tool-results` leg green on memory, SQLite, Postgres (`env -u CLAUDECODE bun run test:postgres` via podman) and JSONL.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a store capability, a kernel tool, effect-store replay
    - Docs pages to create/edit:
      - `docs/slots.md`, `docs/tools.md`, `docs/limits.md`; store READMEs; `CHANGELOG.md`, `packages/extensions/CHANGELOG.md` `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Per-tool call budgets
  - Acceptance Criteria:
    - Functional:
      - `ToolDefinition.maxCallsPerRun?: number` (positive integer); `AgentConfig.tools.budgets?: Record<string, { maxCallsPerRun: number }>` and `RunOptions.tools.budgets` (narrowing by min, cannot raise, unknown tool names fail the run closed before any event as `tools.only` does).
      - `RunLimitTracker` keeps one counter per budgeted tool name, charged where `maxToolCalls` is charged; a call over budget is not executed and gets a blocked result with code `tool_budget_exhausted` and message `<tool> may run at most N times per run`; the run continues. The counters are in the run state, so they survive suspend/resume, turn checkpoints and continuation.
      - `session.limits()` and `RunResult` report per-tool counts for budgeted tools.
    - Performance: one map lookup per call.
    - Code Quality: budgets live in the run-limits module beside the counters table, not in the tool registry.
    - Security: a tool author's budget holds whatever policy packages are loaded; a run can narrow but not widen.
  - Approach:
    - Documentation Reviewed:
      - `src/run-limits.ts:43-70,202,590`; `src/tools.ts:476-480` (charge point); `src/contracts-protocol.ts:117-123` (`RunOptions.tools`), `:583-600` (`ToolDefinition`); `src/agent-run-state.ts`
    - Options Considered:
      - A cost axis per tool — rejected for this task: tools have no priced cost today; call counts are what the report asks for.
      - Fail the run on a budget breach — rejected: the model can do other work; a breach of the global `maxToolCalls` already ends runs.
    - Chosen Approach:
      - Per-name counters in the existing tracker, a blocked result on breach.
    - API Notes and Examples:
      ```ts
      createAgent({ model, tools: { budgets: { web_search: { maxCallsPerRun: 5 } } } });
      ```
    - Files to Create/Edit:
      - `src/run-limits.ts`, `src/tools.ts`, `src/contracts-protocol.ts`, `src/agent-run-state.ts`, `src/agent-session/config-shape.ts`
      - `src/__tests__/tool-budgets.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive
      - `docs/tools.md`, `docs/limits.md`, `docs/agent.md`, `CHANGELOG.md`
    - References:
      - kernel-run "Feature suggestions" ("Per-tool budgets … `ToolDefinition.maxCallsPerRun`"); REPORT §7.3 row "Tool result cap with offload, per-tool budgets, and hook time limits"
  - Test Cases to Write:
    - `sixth_call_of_a_five_call_tool_is_blocked_and_run_continues`.
    - `budget_survives_suspend_and_resume`.
    - `run_budget_narrows_agent_budget`; `unknown_budget_tool_fails_closed_before_events`.
    - `tool_definition_budget_applies_without_policy_package`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a tool field and config fields
    - Docs pages to create/edit:
      - `docs/tools.md`, `docs/limits.md`, `docs/agent.md`; `CHANGELOG.md` `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Fan-out failure policy and per-item durability
  - Acceptance Criteria:
    - Functional:
      - `FanOutNodeDefinition` gains `settle?: "failFast" | "all"` (default `"failFast"`), `itemRetries?: number` (default 0, max 10, with the node's backoff) and `checkpointItems?: boolean` (default `true` when the run has checkpoints).
      - `"failFast"`: the first item failure aborts the siblings (plan 260 Task 8) and fails the node. `"all"`: every item runs; the output is an array of `{ ok: true, value } | { ok: false, error: { code?, message } }` in item order; the node succeeds.
      - With `checkpointItems`, each finished item's outcome is stored in the node's checkpoint state (`items[index]`) when it finishes; on resume after a crash, finished items are not re-run. Item outputs count against the checkpoint size checks of plan 260 Task 7; an item output that would breach them fails that item with `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS` (under `"all"` it is recorded as a failed item).
      - An item that is retried gets a new attempt in the same slot; profile-busy requeueing is unchanged.
    - Performance: one checkpoint write per finished item with `checkpointItems` (stated in the README); none without.
    - Code Quality: the pool returns settled outcomes; `failFast` is the pool throwing on the first rejected outcome. Item records reuse the node-state shape; no second checkpoint namespace.
    - Security: an item's error message is the item's own error text, redacted as node errors are.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/nodes/fan-out.ts:18-98`, `run/node-execution.ts:474-512`, `types.ts:226-238`, `run/checkpoint.ts`, `checkpoint-core.ts`; plan 260 Tasks 7–8
    - Options Considered:
      - `Promise.allSettled` semantics only — rejected: map-reduce over large inputs needs durability too.
      - A checkpoint per item in its own key — rejected: a separate namespace complicates resume and ownership checks.
    - Chosen Approach:
      - Settled outcomes in the pool, recorded per item in the node's checkpoint state.
    - API Notes and Examples:
      ```ts
      fanOut({ items: (ctx) => files, route: () => review, settle: "all", itemRetries: 2 })
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/nodes/fan-out.ts`, `run/node-execution.ts`, `types.ts`, `nodes.ts` (validation), `checkpoint-core.ts` (item record validation)
      - `packages/extensions/workflows/src/__tests__/fan-out-policy.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/workflows/README.md`, `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.3 row "Workflows: fan-out failure policy and per-item durability"; ext-orchestration "Feature suggestions" ("fanOut item durability and failure policy")
  - Test Cases to Write:
    - `settle_all_returns_every_outcome`.
    - `fail_fast_aborts_siblings_and_fails_node`.
    - `resume_after_crash_skips_finished_items` (process kill simulated by aborting after three of eight items).
    - `item_retry_does_not_restart_siblings`.
    - `item_output_over_checkpoint_bounds_fails_that_item`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — fan-out options and output shape under `"all"`
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md` (options, cost of per-item writes); changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Speculative attempts in worktrees, chosen by code
  - Acceptance Criteria:
    - Functional:
      - New node `speculate({ attempts, node, check, select?, merge? })`: `attempts` 2–8; `node` an `agentNode` with `worktree: true`; `check(ctx, attempt) → { pass: boolean; score?: number; output? }` is host code run once per finished attempt in that attempt's worktree (it may call named `coding_check` commands or any host function); `select?(results) → index | undefined` is host code over the check results (default: the first attempt that passed, in attempt order); `merge` (default `true`) merges the chosen worktree through the workspace service (`merge(path, { into, commit })`).
      - Attempts run concurrently up to the node's `maxConcurrency`, each in its own worktree; the losing worktrees are disposed; with no passing or selected attempt the node fails with `ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED` and every worktree is disposed (or kept with `keepFailed: true` for inspection).
      - A model may contribute only as data: a host that wants a model's opinion runs an `agentNode` (or advisor `validateCompletion`) inside `check` or before the node and returns its verdict as `score`/`output`; `select` is code that decides. The README quotes the roadmap's out-of-scope line and says a model-decided merge is not offered (owner decision 2).
      - The node's output is `{ chosen, attempts: [{ index, pass, score?, worktree: { branch } }] }`; with checkpoints, each attempt's outcome is recorded so a resume re-runs only unfinished attempts.
    - Performance: N agent runs and N checks per node (the README states it: N times the node's model calls and tokens).
    - Code Quality: built on `agentNode`'s worktree binding and the fan-out pool (Task 7, `settle: "all"`); no second worktree lifecycle.
    - Security: each attempt is confined to its worktree by the coding package's per-session routing; merge goes through the workspace service's checks; `check` and `select` are host code, never model-supplied.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/nodes/agent-node.ts:49-187` (worktree create, diff, dispose), `packages/tools/coding/src/workspace/service.ts:113,510-560` (`merge`)
      - `packages/extensions/advisor/src/validate.ts:186-200` (`validateCompletion`, one model call, fails closed)
      - `roadmap.md:2650` (model judgment as the deciding check is out of scope)
    - Options Considered:
      - Advisor `validateCompletion` picks the branch (the report's shape) — rejected: a model's judgment would be the deciding check; recorded as owner decision 2.
      - Merge every passing attempt — rejected: conflicting changes; one winner is the point.
    - Chosen Approach:
      - Concurrent attempts, a host check per attempt, a code selection, one merge.
    - API Notes and Examples:
      ```ts
      speculate({ attempts: 3, node: agentNode({ agent: "coder", worktree: true }),
        check: async (ctx, a) => ({ pass: (await runCheck(a.worktree.path, "test")).exitCode === 0 }) })
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/nodes/speculate.ts`: new; `nodes.ts`, `types.ts`, `run/node-execution.ts`, `define.ts` (validation)
      - `packages/extensions/workflows/src/__tests__/speculate.test.ts`: new (stub workspace service)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/workflows/README.md`, changelogs
    - References:
      - REPORT §7.3 row "Workflows … speculative attempts in worktrees with a judge picking the branch"; ext-orchestration "Feature suggestions" ("Speculative attempts with a judge"); `roadmap.md:2650`
  - Test Cases to Write:
    - `first_passing_attempt_is_merged_and_others_disposed`.
    - `select_function_decides_by_score`.
    - `no_passing_attempt_fails_and_disposes_all`.
    - `resume_reruns_only_unfinished_attempts`.
    - `speculate_requires_worktree_agent_node` (definition error).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new node
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md` (node, cost, the out-of-scope sentence); changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: A shared scratchpad for delegate children and fan-out items
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-extensions/delegate` provides a `scratchpad` service and registers a `scratchpad { op: "get" | "set" | "append" | "list", key?, value? }` tool (`effects: ["write"]` for `set`/`append`). Its scope is the root session of the delegation tree (a child's root is resolved from the delegation record, per Task 1 (g)); a session outside any delegation uses its own id. Children get the tool on their allow-list when the parent has it.
      - Workflows pass the run's scratchpad to fan-out items and speculative attempts as `ctx.scratchpad` (scope: the workflow run id) and to agent nodes as the same tool scope.
      - Bounds: 256 keys per scope, 64 KiB per value, 1 MiB per scope; over a bound the call fails with `scratchpad_limit`. A scope is dropped on its root session's `session.closed` (or when the workflow run ends), unless the host persists it through the `checkpoints` service when one is provided.
    - Performance: in-memory map per scope; no store writes unless persisted.
    - Code Quality: one `Scratchpad` type exported by delegate and consumed by workflows through the service; no second store.
    - Security: scopes are keyed by session id and ownership scope; a child of tenant A cannot name tenant B's scope; values are JSON only and are not echoed into events.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/delegate/src/runtime.ts:282-352` (child tool allow-list), `delegate/src/activity.ts:18,72-78`, `delegate/src/tools.ts:140,174` (`parentSessionId`); `workflows/src/types.ts:97-110` (`WorkflowNodeContext`)
    - Options Considered:
      - A kernel service — rejected: two packages need it, but it is a capability an agent may or may not have, so a package (roadmap §1).
      - A new subpath — rejected: delegate already owns the delegation tree the scope depends on.
    - Chosen Approach:
      - A delegate-provided service and tool, consumed by workflows.
    - API Notes and Examples:
      ```json
      { "name": "scratchpad", "arguments": { "op": "append", "key": "findings", "value": "auth.ts:42 uses a weak hash" } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/delegate/src/scratchpad.ts`: new; `delegate/src/index.ts`, `runtime.ts`
      - `packages/extensions/workflows/src/types.ts`, `run/node-execution.ts`
      - `packages/extensions/delegate/src/__tests__/scratchpad.test.ts`, `workflows/src/__tests__/scratchpad.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/delegate/README.md`, `workflows/README.md`, changelogs
    - References:
      - REPORT §7.3 row "Workflows … a shared scratchpad for children"; ext-orchestration "Feature suggestions" ("Shared scratchpad for delegate children and fan-out items")
  - Test Cases to Write:
    - `child_reads_what_parent_wrote`; `siblings_share_one_scope`.
    - `fan_out_items_share_ctx_scratchpad`.
    - `scope_is_dropped_on_root_session_close`.
    - `other_tenant_scope_is_unreachable`.
    - `limits_fail_with_scratchpad_limit`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a service, a tool, a node context field
    - Docs pages to create/edit:
      - `packages/extensions/delegate/README.md`, `workflows/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: Human-step deadlines and a pending query
  - Acceptance Criteria:
    - Functional:
      - `humanGate` and `suspend` gain `timeoutMs?` (1 s to 30 days) and `onTimeout?: "fail" | "pass" | { route: string }` (default `"fail"`, reason `timeout`).
      - With a UI, the request is raced against the deadline (with the signal passed to `ui.request` if Task 1 (f) finds it accepts one, else detached); on timeout `onTimeout` applies.
      - Without a UI, the suspension records `deadlineAt` (ISO time). `resumeWorkflow` after `deadlineAt` applies `onTimeout` instead of the given input.
      - `listPendingHumanSteps({ prism | checkpoints, ownership, before? }) → [{ workflowId, runId, nodeId, kind, deadlineAt? }]` pages `checkpoints.list({ status: "suspended" })`. `expireHumanSteps({ …, now? })` resumes each suspended step past its deadline with the timeout outcome, under the run lease, and returns what it resumed.
    - Performance: `expireHumanSteps` reads one list page per call (bounded by `maxListLimit`) and resumes at most `limit` runs (default 20).
    - Code Quality: the deadline rides the existing suspension data; no new checkpoint namespace.
    - Security: `onTimeout: "pass"` is an explicit definition choice (documented as such); listing is ownership-scoped through the checkpoint adapter.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/nodes/gate.ts:78-111`, `run/suspensions.ts`, `types.ts:282-289,455-475` (`list`), `run/main.ts:195-245` (lease on resume)
    - Options Considered:
      - A timer in the process for durable suspensions — rejected: the process may be gone; the deadline is enforced at resume and by the expiry sweep the host schedules (Task 15 can run it).
    - Chosen Approach:
      - Deadline on the step, enforced inline with a UI, at resume without one, and by a host-called sweep.
    - API Notes and Examples:
      ```ts
      humanGate({ request: { kind: "confirm", message: "Ship?" }, timeoutMs: 86_400_000, onTimeout: "fail" })
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/nodes/gate.ts`, `run/suspensions.ts`, `run/main.ts`, `types.ts`, `index.ts` (exports)
      - `packages/extensions/workflows/src/__tests__/human-deadlines.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/workflows/README.md`, changelogs
    - References:
      - REPORT §7.2 row "Human-step deadlines in workflows (`timeoutMs`, `onTimeout`)"; ext-orchestration "Feature suggestions" ("Human-step deadlines … a listable pending-approvals query")
  - Test Cases to Write:
    - `ui_request_past_deadline_fails`; `on_timeout_route_routes`.
    - `resume_after_deadline_applies_on_timeout`.
    - `list_pending_returns_deadlines`; `expire_resumes_only_expired_steps`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — node options and two functions
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Cross-process cancel reads the stored request
  - Acceptance Criteria:
    - Functional:
      - `WorkflowRunStatus` gains `"cancelled"`. New export `cancelWorkflow({ prism | checkpoints, workflowId, runId, ownership })` calls `requestCancel`.
      - A running workflow checks `isCancelRequested` before each checkpoint write and at each lease renewal (`run/main.ts:222-234`); when set, it aborts the run's internal controller (plan 260 Task 8) with `WorkflowCancelledError` (`ERR_PRISM_WORKFLOW_CANCELLED`), writes a final checkpoint with status `cancelled`, clears the request, and returns `cancelled`. Compensation (Task 13) runs as for a failure.
      - `resumeWorkflow` on a run with a pending cancel request writes `cancelled` and runs no node.
      - A checkpoint adapter without the cancel methods: `cancelWorkflow` throws `ERR_PRISM_WORKFLOW_CANCEL_UNSUPPORTED`; runs behave as today.
      - Scenario (code, W11): the three methods are implemented in `checkpoints.ts:99-158` and declared in `types.ts:466-468` with no caller anywhere.
    - Performance: one flag read per checkpoint write and per lease renewal (the README states it).
    - Code Quality: one `checkCancel` helper used by both points.
    - Security: the request is ownership-scoped like the checkpoint; a tenant cannot cancel another tenant's run.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/checkpoints.ts:99-158`, `types.ts:17,455-470`, `run/main.ts:195-245`, `run/checkpoint.ts`
    - Options Considered:
      - Delete the unused methods (the finding's alternative) — rejected: the owner chose to plan the cancel feature.
    - Chosen Approach:
      - Poll at existing write and renewal points; a new terminal status.
    - API Notes and Examples:
      ```ts
      await cancelWorkflow({ prism, workflowId: "release", runId });
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/main.ts`, `run/checkpoint.ts`, `errors.ts`, `types.ts`, `index.ts`, `job.ts` (job driver honours `cancelled`)
      - `packages/extensions/workflows/src/__tests__/cross-process-cancel.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive; `ERR_PRISM_WORKFLOW_CANCELLED` documented
      - `packages/extensions/workflows/README.md`, changelogs
      - `apps/prism-agent`: check for exhaustive switches over `WorkflowRunStatus` (tentative)
    - References:
      - ext-orchestration W11; ext-orchestration "Feature suggestions" ("Cross-process cancel and pause, using the stored cancel flag (W11)"); REPORT §7.2 row "… cross-process cancel using the stored flag"
  - Test Cases to Write:
    - `cancel_from_another_process_stops_a_running_workflow` (two runtimes sharing a memory checkpoint store). Fails today (flag never read).
    - `cancel_of_a_suspended_run_ends_it_on_resume`.
    - `cancel_is_ownership_scoped`.
    - `adapter_without_cancel_methods_throws_unsupported`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a status, a function, an error code
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Workflow versioning for in-flight runs
  - Acceptance Criteria:
    - Functional:
      - Checkpoints record the definition's `revision` beside `definitionHash`. `defineWorkflow` accepts `migrations?: Record<string, (record: WorkflowMigrationInput) => WorkflowMigrationOutput>` keyed by the earlier `revision` they migrate from; the output maps old node ids to new ones (or drops them), and may rewrite state.
      - On resume with a hash mismatch: if the recorded revision has a migration, it is applied, the migrated record is validated against the new definition (every running/suspended node exists, every mapped node id exists), written as a new checkpoint version, and the run continues; otherwise today's `Workflow definition hash mismatch on resume` stays. Chains (A→B→C) apply in order when each step exists.
      - A migration that throws or produces an invalid record fails the resume with `ERR_PRISM_WORKFLOW_MIGRATION` and leaves the stored checkpoint unchanged.
    - Performance: one extra checkpoint write per migrated resume.
    - Code Quality: migration runs in `resumeUnleased` before ready-set computation; one validation function shared with the existing load checks.
    - Security: migrations are definition code; the stored record is never trusted beyond the existing checks.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/main.ts:248-300` (`resumeUnleased`, hash check at `:270-273`), `util.ts:26` (`hashWorkflowDefinition`), `types.ts:330-339` (`revision`), `checkpoint-core.ts`
    - Options Considered:
      - Ignore the hash when node ids match — rejected: changed node behavior under the same id silently changes in-flight runs.
    - Chosen Approach:
      - Explicit, revision-keyed migrations; refusal otherwise.
    - API Notes and Examples:
      ```ts
      defineWorkflow({ id: "release", revision: "3", nodes, edges, migrations: { "2": (r) => ({ ...r, nodeMap: { build: "compile" } }) } })
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/define.ts`, `run/main.ts`, `run/checkpoint.ts`, `checkpoint-core.ts`, `types.ts`, `errors.ts`
      - `packages/extensions/workflows/src/__tests__/workflow-migrations.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/workflows/README.md`, changelogs
    - References:
      - REPORT §7.2 row "… workflow versioning for in-flight runs"; ext-orchestration "Feature suggestions" ("Workflow versioning … instead of the hard hash refusal (main.ts:270-273)")
  - Test Cases to Write:
    - `resume_on_new_revision_with_migration_continues`.
    - `resume_without_migration_still_refuses`.
    - `migration_chain_applies_in_order`.
    - `throwing_migration_leaves_checkpoint_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a definition field and resume behavior
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: Saga compensation
  - Acceptance Criteria:
    - Functional:
      - Every node kind that runs host code or an agent (`function`, `agent`, `workflow`, `loop` body) accepts `compensate?(ctx, output)`. When a run ends `failed`, `denied` or `cancelled`, compensations run for every succeeded node that has one, newest completion first (loop iterations each with their `iterationId`), each at most once: a `compensated` mark is checkpointed before the next one runs, so a crash mid-compensation resumes where it stopped.
      - A compensation that throws is recorded and the next one still runs. The run result gains `compensation: { ran: string[]; failed: { nodeId; message }[] }`.
      - Compensation is not run for `suspended` runs or on a successful run.
    - Performance: one host call and one checkpoint write per compensated node (the README states it).
    - Code Quality: one `runCompensations` function called from the run's terminal paths; completion order is recorded in the node state that already exists.
    - Security: compensation runs with the run's ownership and signal; its errors are redacted as node errors.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/types.ts:113-120,341-350` (`iterationId` "compensation key"), `run/node-execution.ts:46-120`, `run/main.ts` terminal paths, `checkpoint-core.ts`
    - Options Considered:
      - Compensation as extra graph edges — rejected: the reverse order depends on completion order, not on the graph.
    - Chosen Approach:
      - Per-node hooks run newest first with a durable mark.
    - API Notes and Examples:
      ```ts
      functionNode({ run: createInvoice, compensate: async (ctx, invoice) => voidInvoice(invoice.id) })
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/compensation.ts`: new; `run/main.ts`, `types.ts`, `checkpoint-core.ts`, `nodes.ts`
      - `packages/extensions/workflows/src/__tests__/compensation.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/workflows/README.md`, changelogs
    - References:
      - REPORT §7.2 row "… saga compensation"; ext-orchestration "Feature suggestions" ("Compensation (saga): `compensate(ctx)` per node … `iterationId` is already described as a compensation key")
  - Test Cases to Write:
    - `failure_compensates_succeeded_nodes_newest_first`.
    - `crash_mid_compensation_resumes_without_repeating`.
    - `throwing_compensation_is_recorded_and_others_run`.
    - `loop_iterations_compensate_with_their_iteration_ids`.
    - `success_and_suspension_run_no_compensation`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a node option and a result field
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: Driver run sweep — a pidfile per run and a startup sweep
  - Acceptance Criteria:
    - Functional:
      - When a process-driver run spawns its vendor, it writes `<runDir>/run.pid` (`0600`): `{ hostPid, hostStartedAt, vendorPgid, vendorStartedAt, createdAt }`, where the start times come from `/proc/<pid>/stat` on Linux and `ps -o lstart=` on macOS (so a reused pid is not mistaken for the original).
      - New driver-kit export `sweepDriverRuns({ profileHome, olderThanMs? }) → { stopped, removed, skipped }`. For each `<profileHome>/runs/*` directory: if the host process is alive with the same start time, skip; otherwise send the vendor group the plan 256 Task 14 ladder (`SIGTERM`, then `SIGKILL`) when the group exists with the recorded start time, remove the run's overlay files and its `info/exclude` block (through the existing writers' remove paths), and delete the directory. A directory with no `run.pid` older than `olderThanMs` (default 24 h) is removed without signalling.
      - `prism-driver-process` runs the sweep once per profile home at first use in a process, and reports `info` with the counts when anything was swept.
    - Performance: one directory listing and at most two process probes per run directory at startup.
    - Code Quality: the sweep lives in `src/driver-kit/` beside `materialize.ts`; the driver only calls it.
    - Security: only processes whose group id and start time match the pidfile are signalled; the sweep never follows a link out of `<profileHome>/runs`; it never signals the current process's own group.
  - Approach:
    - Documentation Reviewed:
      - `src/driver-kit/materialize.ts:19-60` (run directory), `src/driver-kit/git-exclude.ts` (exclude block writer), `packages/hosts/driver-process/src/driver.ts:150-200,255-271`, `abort.ts`; plan 256 Task 14 (exit hooks, group ladder in the kit)
      - `plans/backlog.md` "Give the run ledger a liveness signal for interrupted-run sweeps" (related, ledger side; not folded in)
    - Options Considered:
      - Rely on `--die-with-parent`-style `PR_SET_PDEATHSIG` — rejected: Linux only, and the vendor runs in its own group by design.
      - A lock file only — rejected: it says a run existed, not which process to stop.
    - Chosen Approach:
      - Pidfile with start times, swept at first use.
    - API Notes and Examples:
      ```ts
      import { sweepDriverRuns } from "@arnilo/prism/driver-kit";
      const report = await sweepDriverRuns({ profileHome });
      ```
    - Files to Create/Edit:
      - `src/driver-kit/run-sweep.ts`: new; `src/driver-kit/index.ts` (export), `src/driver-kit/materialize.ts` (pidfile writer)
      - `packages/hosts/driver-process/src/driver.ts` (write pidfile, run sweep once)
      - `src/__tests__/driver-run-sweep.test.ts`, `packages/hosts/driver-process/src/__tests__/startup-sweep.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`: additive
      - `docs/drivers.md`, `packages/hosts/driver-process/README.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - kernel-plumbing KP-8 (SIGKILL part, paired with plan 256 Task 14); REPORT §7.3 row "Driver run sweep: a pidfile per run and a startup sweep of orphaned vendor process groups, overlays and exclude blocks"
  - Test Cases to Write:
    - `sigkilled_host_leaves_group_that_the_sweep_stops`: a child host process starts a run with a long-lived vendor stub and is `SIGKILL`ed; a new process sweeps and the group is gone, overlays and exclude block removed.
    - `live_host_run_is_skipped`.
    - `reused_pid_with_other_start_time_is_not_signalled`.
    - `orphan_dir_without_pidfile_is_removed_after_age`.
    - `sweep_does_not_follow_links_out_of_runs`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kit export and startup behavior
    - Docs pages to create/edit:
      - `docs/drivers.md`, `packages/hosts/driver-process/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: `@arnilo/prism-extensions/schedules` — schedules and triggers
  - Acceptance Criteria:
    - Functional:
      - New subpath package. Config: `schedules: [{ id, cron?, event?: { package?, name }, target: { workflow: string } | { job: string }, input?, timezone? }]`, where `target` names a workflow or job the host registered with the `workflows` service. A five-field cron expression (minute to weekday, with `*`, lists, ranges, steps) is parsed at setup; an invalid one fails the load naming the schedule.
      - Each tick or matching package event starts the target through the `workflows` service (`runWorkflow`/`runAgentJob`) under a lease `schedules:<id>:<tick time>` from the `leases` service, so with several processes one fires. Without a `leases` service, setup notes `warn` that schedules fire in every process.
      - Missed ticks while no process ran are not replayed (documented); each start emits `schedules.fired` with the run id.
      - Timers are created at setup and cleared on agent dispose.
    - Performance: one timer per schedule (next tick), one lease call per tick.
    - Code Quality: cron parsing is a small pure module with table tests; no cron dependency.
    - Security: schedules come from package config (host scope, per plan 253 Task 9's rule); event triggers carry only the event's JSON as input when `input` is `"event"`.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/index.ts`, `services.ts`, `job.ts`, `memory-leases.ts`; store packages' `leases.ts`
      - `scripts/bundles.json` (extensions bundle rows), `packages/extensions/package.json` (`exports`, `files`)
    - Options Considered:
      - Inside the workflows package — rejected: a timer per agent for hosts that do not schedule; an opt-in subpath loads nothing unless listed.
      - A cron library — rejected: five-field parsing is small and dependency-free.
    - Chosen Approach:
      - A small opt-in subpath over the workflows and leases services.
    - API Notes and Examples:
      ```jsonc
      { "name": "@arnilo/prism-extensions/schedules",
        "config": { "schedules": [{ "id": "nightly", "cron": "0 2 * * *", "target": { "workflow": "triage" } }] } }
      ```
    - Files to Create/Edit:
      - `packages/extensions/schedules/src/index.ts`, `src/cron.ts`, `src/__tests__/`, `README.md`: new
      - `packages/extensions/package.json` (`exports` `./schedules`, `files`), `scripts/bundles.json` (row), `src/__tests__/packaging.test.ts` (package list), `docs/index.md` (one link)
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/CHANGELOG.md`, `CHANGELOG.md`
    - References:
      - ext-orchestration "Feature suggestions" ("Schedules and triggers: a small cron/event package starting `runWorkflow`/`runAgentJob` under leases"); owner decision 3
  - Test Cases to Write:
    - `cron_parser_table` (fields, ranges, steps, invalid forms).
    - `tick_starts_the_workflow_once_across_two_processes` (shared memory leases).
    - `event_trigger_starts_the_job`.
    - `timers_cleared_on_dispose`.
    - Package conformance (`src/testing/package-conformance.ts`) passes; `not_loaded_unless_listed`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new package subpath
    - Docs pages to create/edit:
      - `packages/extensions/schedules/README.md` (package page structure; cost: a timer and a lease call per tick); `docs/index.md` link; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: yes — one line for the new package README
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 16: Model router — session-sticky choice, a quality tier, and half-open probe events
  - Acceptance Criteria:
    - Functional:
      - Config `sticky?: boolean` (default `false`): the router remembers the model it chose per session and prefers it on the next request while its circuit is closed and its budget allows; the memory is dropped on `session.closed`.
      - Candidates may carry `tier?: number` (higher is better); with `selection: "tier"`, candidates are tried in descending tier, ties in configured order.
      - When a half-open circuit sends its probe, the router emits `router.decision` with `{ probe: true, outcome }`, and the observability package's metrics count probes by outcome.
    - Performance: one map entry per open session with `sticky`.
    - Code Quality: selection order is one function after plan 260 Task 4's split of the around generator.
    - Security: the sticky map is keyed by session id and never crosses principals (budgets stay per principal).
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/around.ts`, `config.ts:10-30`, `router/types.ts:305` (half-open probe), `packages/extensions/observability/src/index.ts`; plan 260 Task 4
    - Options Considered:
      - Sticky by default — rejected: it changes routing for every host; opt-in.
    - Chosen Approach:
      - Three opt-in additions on the split router.
    - API Notes and Examples:
      ```jsonc
      { "candidates": [{ "model": "a/x", "tier": 2 }, { "model": "b/y", "tier": 1 }], "selection": "tier", "sticky": true }
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/around.ts`, `config.ts`, `router/*.ts`; `packages/extensions/observability/src/index.ts` (probe counter)
      - `packages/extensions/model-router/src/__tests__/sticky-tier.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-extensions.txt`: additive
      - `packages/extensions/model-router/README.md`, `observability/README.md`, changelogs
    - References:
      - ext-orchestration "Feature suggestions" ("Router: session-sticky model choice to keep the prompt cache, a quality/tier axis, half-open probe metrics")
  - Test Cases to Write:
    - `sticky_session_keeps_its_model_while_healthy`; `sticky_falls_over_when_circuit_opens`.
    - `tier_selection_orders_candidates`.
    - `half_open_probe_emits_decision_event`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — config fields and an event field
    - Docs pages to create/edit:
      - `packages/extensions/model-router/README.md`, `observability/README.md`; changelogs `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 17: Examples and the reference host
  - Acceptance Criteria:
    - Functional:
      - `examples/long-task-limits.ts` (mock provider): a tool returning 2 MiB with the memory store's offload and `read_tool_result`, a per-tool budget, and a hook time limit.
      - `examples/workflow-saga.ts` (mock provider, memory checkpoints): `fanOut({ settle: "all" })`, a human step with a deadline, a cancel from a second runtime, and a compensation.
      - Both run under the examples gate with no secret; `examples/README.md` and `scripts/e2e-coverage.json` list them.
      - `apps/prism-agent` stays green; if it switches on `WorkflowRunStatus` or counts kernel-registered tools, it handles `cancelled` and `read_tool_result`.
    - Performance: each example finishes in under 5 s.
    - Code Quality: public exports only.
    - Security: no secret; temp directories only.
  - Approach:
    - Documentation Reviewed:
      - `examples/README.md`, `scripts/e2e-coverage.json`, `src/__tests__/docs.test.ts`
    - Options Considered:
      - One example — rejected: kernel limits and workflow features are separate audiences.
    - Chosen Approach:
      - Two examples.
    - API Notes and Examples:
      ```bash
      bun examples/long-task-limits.ts && bun examples/workflow-saga.ts
      ```
    - Files to Create/Edit:
      - `examples/long-task-limits.ts`, `examples/workflow-saga.ts`: new; `examples/README.md`; `scripts/e2e-coverage.json`
      - `packages/hosts/host-builder/data/examples.json`, `api.json`, `errors.json`: regenerate with `bun scripts/host-builder-index.mjs`
    - References:
      - Probes 9 and 11 of `.claude/skills/create-plan/references/prism.md` §3
  - Test Cases to Write:
    - `examples_demos_run_to_completion_and_emit_no_secret` passes with both.
    - `bun run --filter @arnilo/prism-agent test` passes.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — examples
    - Docs pages to create/edit:
      - `examples/README.md`: two lines
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/abort-aware-provider.test.ts src/__tests__/hook-time-limits.test.ts src/__tests__/tool-result-cap.test.ts src/__tests__/tool-result-offload.test.ts src/__tests__/tool-budgets.test.ts src/__tests__/driver-run-sweep.test.ts`
- `bun run --filter @arnilo/prism-extensions test`
- `env -u CLAUDECODE bun run test:postgres` (Postgres via podman, for the store leg)
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
