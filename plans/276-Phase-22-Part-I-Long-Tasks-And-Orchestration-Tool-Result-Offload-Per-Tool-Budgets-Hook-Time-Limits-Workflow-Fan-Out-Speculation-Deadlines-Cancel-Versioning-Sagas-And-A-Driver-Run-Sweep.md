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

- [x] Task 1: Phase review (read-only)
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
  - Notes (executed 2026-12-24): seven read-only reviewers and one critic. The dependency plans (243, 249, 255, 256, 257, 260) have landed. The probe cases K8 (d) and (e) still hang on this tree, so Tasks 2 and 3 are needed. Line numbers in the task texts are from 2026-12-05 and stale.
    - Kernel placement confirmed for the result cap, offload, per-tool budgets and hook time limits (reasons as in (e); a package count is stored on the branch and does persist, but it is not in the run checkpoint and cannot make an author limit hold without that package).
    - Owner defaults used: `maxToolResultBytes` 512 KiB (decision 1), no model-decided merge (decision 2), a small in-agent `schedules` subpath (decision 3). `packages/hosts/headless` already has a durable cron scheduler; the README states the boundary.
    - Order: wave 1 = Tasks 2+3, 5 (contract), 7, 14, 16; wave 2 = 4+6, 5 (stores), 12+10, 9 (delegate side); wave 3 = 5 (kernel), 11+13, 15; wave 4 = 8 + 9 (workflow side), 17.
    - **Re-cuts. They replace the matching text in the tasks below.** The critic corrections come last and win over the others.
      - Task 1
        - Task 1 (e) says a package's own counts reset on suspend/resume. Package state is stored on the branch and does persist. Record the budget proof as: a package count is not part of the run checkpoint, costs a store write per call, and cannot make a tool author's maxCallsPerRun hold when no policy package is loaded.
        - Task 1 (c) asked where the store capability, the conditional tool and the scoping live. The plan assumed contracts-protocol.ts, session-stores.ts:429-435 and create-agent.ts; the code has them in src/contracts-core/session.ts (:66-112, :209), src/session-stores.ts:472-482 and src/agent-session/session/assemble.ts:455-471. Task 1 changes to record: schema version is 24, so Task 5 adds step 025; the session stores scope by the session's owner columns; forkedFrom holds entry ids; encryption is whole-value and bound to the row id; the archive format needs a new name; resultRef is written but never read.
        - Task 1 (f) assumed renewal and cancel polling at run/main.ts:211-245, humanGate at gate.ts:82-111 and terminal paths in main.ts. Current places: lease renewal run/main.ts:213-250; hash check run/main.ts:413-416; terminal paths run/shell.ts:132-155 and 200-231; all engine writes through run/checkpoint.ts:476. Run order for this file set, one implementer, strictly in sequence: 7, 12, 10, 11, 13, then 8 and 9.
        - Task 1 (g) assumed a delegate child can learn its root from the delegation record; the code records only parentSessionId (delegate/src/runtime.ts:63-71) and SessionContext has no root id (src/session-context.ts:10-38); Task 1 (g) records: the root is derived inside the delegate package from session.opened, following only parents that are open on the same package instance and have the same tenant, account and user. Cross-tenant answer: not reachable under that rule; reachable if parentSessionId is trusted unverified. Task 1 (i) records: a package reads leases with prism.services.consume('leases') and treats absence as 'no cross-process lease'; WorkflowRuntime.leases must not be used for that, because it falls back to memory. Router selection happens in two places (router.ts resolve after a slice, and the attemptIndex walk in around.ts).
      - Task 2
        - Task 2 assumed the turn can call return() and wait up to 1 s for it. The code wraps streams in async generators, whose return() stays pending behind a pending next(). Task 2 changes to: on abort, call return() once, attach a no-op catch, and do not wait at all. On a normal close (done, or a consumer throw) await return(), raced against the turn signal. No 1 s timer exists.
        - Task 2 assumed `await raceAbort(iterator.next(), signal)` per event also gives one abort listener per turn. raceAbort (abort-race.ts:20-33) adds and removes a listener on every call. Task 2 changes to one generator helper, `untilAborted(stream, signal)`, in src/provider-kit/abort-race.ts beside raceAbort, with one listener for the whole stream and a replaceable reject slot. raceAbort stays for one-shot awaits. No export and no move.
        - Task 2 assumed it has to race the model.call around dispatch itself. That await is a bus dispatch, which Task 3 races. Task 2 changes to: at provider-round.ts:519 pass `signal: turnAbort.signal` in the identity, so a soft-interrupt steer also cuts the handler. If Task 2 lands before Task 3, wrap the call in raceAbort(..., turnAbort.signal) and remove the wrap in Task 3. Preferred: one implementer does Tasks 2 and 3 together.
        - Task 2 assumed nothing else in the turn holds after the abort. src/models/retry.ts:180 awaits a host retry policy with no race, and generateProviderTurn's catch reaches it after an abort (:632). Task 2 changes to race it: `decided ??= await raceAbort(policy!.decide({...}), signal)`. The probe at :632 already catches to false. In the loop itself the reason propagates and the run ends aborted. Add test `abort_ends_a_run_stuck_in_a_retry_policy`.
        - Task 2 assumed nothing new reaches the provider after an abandon. The credential caller token is never revoked for an abandoned stream. Task 2 changes to also edit callerContext in src/packages/credential-callers.ts:75-79 so an aborted caller signal drops the identity on both paths: `const found = toolContext ?? (token && credentialCallers.get(token)); const context = found?.signal?.aborted ? undefined : found;`. Test: a provider that wakes after the abort and resolves a credential gets no sessionId or principal.
      - Task 3
        - Task 3 assumed the bound bus already knows the run signal. bound() gets only sessionFor and onEvent (bus.ts:406, types.ts:307), and eight dispatch sites pass no signal. Task 3 changes to: add a third bound() argument, `runFor?: (runId: string) => { signal: AbortSignal; maxHookTimeMs: number | null } | undefined`, supplied from session.runScope. Precedence is identity.signal first, then runFor(context.runId).signal. Both loops get it because both dispatch through session.hooks(). No call-site edits are needed for turn.before, context.build, model.request, model.response, compaction.when, steers or package calls.
        - Task 3 assumed every handler is raced against the run's signal. message.append, tool.execute and tool.result also run after an abort, to record calls that already ran. Racing them on the aborted signal loses real results. Task 3 changes to: these three dispatches pass a settle signal that aborts 1 s after the run signal, with the same reason. That single 1 s budget is shared by the whole run. All other hooks are cut at once. The 100 ms criterion applies to those other hooks, including tool.call; the three settle hooks end within about 1.1 s. The transform wall-limit test must use context.build, not message.append.
        - Task 3 assumed a rejected tool.call dispatch only ends the run. For dispose() and close(), executeTools must return per-call `agent_disposed` / `session_closed` results (agent-dispose.test.ts:179-217). Task 3 changes the catch at run-controller.ts:494-499: after deleting the calls from outstanding, `if (terminalAbort()) return settleCalls(calls, terminalAbortResult);`, then the existing settle and rethrow. A plain abort still settles the calls and throws.
        - Task 3 assumed observe's async part is raced against the run signal. observe is never awaited, so it cannot hold a run, and an abort race would emit a false hook.error for every pending observer. Task 3 changes to: observe gets only the time limit (unref'd timer, then hook.error), no abort race, and HookContext.signal stays absent on observers. A timed-out hook.error observer stays silent, as its throws do today (bus.ts:260).
        - Task 3 assumed pausing the timer during next() is enough for around hooks. An abandoned handler can call next() or context.call later and run a tool or open a stream after the run moved on. Task 3 changes to: once a handler's dispatch has ended by timeout or abort, its next() throws that same error and never reaches the terminal. provider-round's inner `call` starts with throwIfAborted(turnAbort.signal), and a failed turn aborts turnAbort in its finally. Add test `late_next_after_timeout_never_runs_the_tool`.
        - Task 3 assumed the limit on a model.call around covers a wrapped stream. The handler returns an iterable, usually a generator that runs only while the turn reads it, so the limit covers only the time until it returns the iterable. Task 3 changes to document this: time between stream events is bounded by the abort and the wall limit (Task 2), not by maxHookTimeMs.
        - Task 3 listed src/contracts-protocol.ts for the limit field and src/packages/api.ts for option validation. The field is in src/contracts-core/run-limits.ts and the validation is in src/hooks/bus.ts register(). Task 3's file list changes to: src/hooks/{bus,types,errors}.ts, src/contracts-core/run-limits.ts, src/run-limits.ts, src/agent-session/config-shape.ts, src/agent-session/session.ts, src/loop/run-controller.ts, src/agent-session/session/provider-round.ts, packages/hosts/remote/src/wire.ts, packages/extensions/delegate/src/config.ts and its test, src/__tests__/run-limits.test.ts, the arnilo__prism and arnilo__prism-extensions baselines, host-builder api.json, docs/hooks.md, docs/agent.md, CHANGELOG.md. docs/limits.md and scripts/limits-inventory.json change only if the inventory gate reports the new numeric constants.
        - Task 3 covers hooks only, but two one-line awaits beside them hold a run the same way: the host UI confirm (assemble.ts:245) and the compactor (compaction-runner.ts:228). Suggested addition, not required by the criteria: wrap each in raceAbort with ctx.controller.signal and signal respectively. The confirm rejection lands in executeTools' catch, which settles the calls. The compactor rejection lands in compactBranchResilient (compaction-runner.ts:192), and the next turn's throwIfAborted ends the run. If left out, record both under Further Actions with the remaining unraced awaits.
      - Task 4
        - Task 4 assumed one check in dispatchToolCallInScope plus one after the tool.result transform covers every result. The code has results that skip both: {respond} decisions (run-controller.ts:572), nested child outcomes (tool-round.ts:221, and :319-323 on resume), and driver-reported results (run-controller.ts:692-737, :760-786). Task 4 changes to one function, capToolResult, called at five places: (A) executeToolCall, right after redaction and before completeEffect; (B) settleToolCall, for results whose status is not 'finished'; (C) the return of dispatchOne inside executeTools, which covers respond, tool.execute and tool.result output; (D) driveNested's settled return; (E) observe's tool.completed result and the tool_result blocks of an observed message.
        - Task 4 assumed the size is text plus value. The code also stores error.message, error.cause and metadata in the branch, events and ledger, so 30 MB in any of them passes the cap. Task 4 changes the measured size to: UTF-8 bytes of text blocks + JSON bytes of value + bytes of error.message and error.cause + JSON bytes of metadata. Media blocks stay uncounted.
        - Task 4 assumed '60% head + 20% tail, value dropped when it alone is over the cap' keeps the result under the cap. A value just under the cap plus 80% of text is about 1.8 times the cap, and a value-only 30 MB result would leave the model nothing. Task 4 changes to: when the total is over the cap, keep value only if it is at most 10% of the cap, else drop it. The cut text is the text blocks; it also includes the serialized value when that value was dropped and does not already carry the text; it is the error message when there is neither. Head 60% and tail 20% of the cap stay as written. The remaining 20% is the allowance for a small value, metadata, error and the marker. The acceptance test asserts measured total <= cap.
        - Task 4 assumed the cut always happens after redaction. Thrown-error messages and hook output are not redacted yet at their cap points (src/tools.ts:647, run-controller.ts:603-622), so a cut could leave part of a secret. Task 4 changes capToolResult to take an optional redactor and to redact the result before cutting, only when it is over the cap. Call A passes none (already redacted); B, C, D and E pass the run's redactor. Add test cut_never_splits_a_secret for a thrown error and for a tool.result transform.
        - Task 4 assumed metadata can be extended freely. metadata.trust decides the untrusted envelope (src/input.ts:446-449). Task 4 changes to: always keep trust; keep source when it is short; keep the other metadata only when its JSON is at most 3% of the cap; then set truncated. Add test capped_untrusted_result_keeps_its_envelope. metadata.truncated may already be a boolean from a tool (browser tools.ts:412), so the second cap reads a previous originalBytes only when truncated is an object with a numeric originalBytes.
        - Task 4 assumed any positive cap works. A cap smaller than the marker cannot hold a result. Task 4 changes validation to: a safe integer of at least 4,096, or null. The axis goes beside maxToolTimeMs as a non-counter policy limit with its own default constant, not into DEFAULT_RUN_LIMITS, whose keys are the counter axes. Extra files: packages/hosts/remote/src/wire.ts, packages/extensions/delegate/src/config.ts and its package.test.ts, src/agent-session/config-shape.ts, src/contracts-core/run-limits.ts (not contracts-protocol.ts), src/__tests__/run-limits.test.ts, scripts/limits-inventory.mjs.
        - Task 4 does not say what happens to tool.progress. Decision: progress is not capped. It never reaches the branch, the effect store or the model. docs/tools.md states that progress chunks are the tool author's to bound. The docs must also say that a result between the effect store's own limit (64 KiB by default) and the cap still completes without a replayable result, and that MCP results and extracted documents over 512 KiB are now cut by default.
        - Task 4 assumed one cap point in dispatch covers every result; the code has three paths around it: a replayed effect (src/tools.ts:703), a `respond` decision (src/loop/run-controller.ts dispatchOne), and the tool.result transform, which runs after dispatch. Task 4 changes to: one pure helper `capToolResult(result, maxBytes, ref?)`, called (1) in executeToolCall right after `redacted` (:601), before completeEffect; (2) on replay; (3) after a respond decision and after the transform. Call (3) only truncates and never offloads, because that output was not redacted by dispatch; it keeps an existing metadata.resultRef. The helper must keep metadata.trust. The marker text takes the optional ref.
      - Task 5
        - Task 5 (outside my scope, but it depends on this path) assumed three things the code contradicts. (1) metadata.resultRef tells the model where the full result is; the model never sees metadata, so the ref and the read_tool_result hint must be in the marker text. (2) A random ref in that text defeats the stall axis (toolResultHash, tool-round.ts:477-493), so toolResultHash must remove the ref (known from metadata.resultRef) from the text before hashing. (3) Completing an effect with resultRef only for results over the cap leaves the 64 KiB to 512 KiB range with the plan 243 fallback, so completeEffect should, on ERR_PRISM_TOOL_EFFECT_LIMIT with the capability present, store the result and retry complete({ resultRef }). replayEffectResult (tools.ts:742) and continue.ts settleCall must then also read resultRef. Also clamp read_tool_result's page so its own result stays under the run's cap.
        - Task 5 assumed the store mints and returns the ref, and that readToolResult takes offset and length and returns text plus totalBytes; the code encrypts whole values bound to the row id, so a store cannot range-read an encrypted row or copy one in SQL. Task 5 changes to a smaller contract in src/contracts-core/session.ts: `putToolResult?({ ref, sessionId, toolCallId, body, ownership? }): Promise<void>` and `readToolResult?({ ref, sessionId, ownership? }): Promise<string | undefined>`. The kernel mints `prism-result:` + randomBytes(16).toString("hex"). body is an opaque JSON string of the full redacted ToolResult. The kernel slices pages. The performance criterion becomes: answers are ranged, the store reads the whole value, and the branch and snapshot never hold it.
        - Task 5 assumed read_tool_result may read a parent session's refs through metadata.forkedFrom; the code stores entry ids there. Task 5 changes to: only refs of the calling session are readable, and fork copies the results under the same ref (unique key is (session_id, ref)), so the copied marker text stays valid. In src/agent-session/session/fork.ts, after the entries are copied (:40-41), collect the distinct metadata.resultRef values from the copied messages, then readToolResult from the source and putToolResult to the fork, with session.scope. Skip refs that are already missing. If a put fails, delete the fork on a best-effort basis and rethrow, as appendForkEntries does. Do the same in copySessions (src/session-transfer.ts) when both stores have the capability. exportSession and importSession stay entries-only; document that.
        - Task 5 assumed create-agent.ts registers the tool whenever the capability and cap exist; the code registers load_skill per run in assemble.ts:460-471, and the default memory store would have the capability, so every agent would advertise a new tool. Task 5 changes to: register in assemble.ts at :469 (after load_skill and selectRunTools) when both store methods exist, maxToolResultBytes is not null, activeToolList is not empty and loop.usesModel !== false; but advertise only once the session has a ref. Seed a RunScope flag from session.history messages with metadata.resultRef, and set it at the first successful offload. turnTools() (src/agent-session/session/turn-request.ts:110) picks between two prebuilt arrays, so array identity stays stable for the token cache (assemble.ts:102-113). Apply hidden tools, turnAllow and clampTurnToolNames to the chosen array. Add the name to RESERVED_TOOL_NAMES (src/packages/registrations.ts:15).
        - Task 5 assumed completing the effect with resultRef is enough for replay; the code's replayEffectResult (src/tools.ts:742) ignores resultRef and throws. Task 5 changes to: completeEffect (:611) with a ref sends `complete({ ...transition, resultRef: ref })` without result, because the truncated result usually exceeds the effect store's 64 KiB. If there was no ref and the store refuses with ERR_PRISM_TOOL_EFFECT_LIMIT, offload then and complete with resultRef, while returning the real result. replayEffectResult becomes async and takes the call and the offload closure: with no record.result and a resultRef matching /^prism-result:[0-9a-f]{32}$/, read it, cap it again with the same ref (no second put), and set toolCallId and name from the call. A missing body or a host's own ref form keeps ERR_PRISM_TOOL_EFFECT_COMPLETED.
        - Task 5 assumed the migration touches only ddl, migrations and persistence; the code also has a checksummed contract, encryption, RLS, a tenant guard, re-encryption, holds, session-state counts and an archive. Task 5 changes to step `025_tool_results` with the full edit list in the design. Rows are removed by ON DELETE CASCADE from prism_sessions (the precedent is run feedback), so deleteSession and retention need no new delete statement. The archive writes `prism-session-archive-v2`, and the reader accepts v1 and v2.
        - Task 5 assumed a hook.error-style event named tool.result_offload_failed; the kernel already sends such signals as package events (history.repaired uses packageEventFor("kernel", ...)). Task 5 changes to `packageEventFor("kernel", ..., "tool.result_offload_failed", { toolCallId, name, code })`: no message and no content. The offload closure never throws, and it does not receive the run's abort signal, because the tool's side effect has already happened.
        - Task 5 assumed storeConformance can test ranged read and fork copy; both are kernel behavior in the recut contract. Task 5 changes the `tool-results` leg (before `restart` in STORE_CONFORMANCE_STEPS, src/testing/store-conformance.ts:33) to: put and read round trip; unknown ref, foreign session and foreign owner all answer undefined; put to an absent or foreign-owned session rejects; a second put of the same (session, ref) rejects; the same ref in two sessions works; deleting one session keeps the other's; and a read after reopen. Paging, trust and fork copy become kernel tests in src/__tests__/tool-result-offload.test.ts. The capability check loop (just after :107) needs a special case, because the capability name is not a method name.
        - Task 5 did not mention the reserved-name set; the code reserves only load_skill (src/packages/registrations.ts:15); Task 5 changes to: add read_tool_result to RESERVED_TOOL_NAMES and fix that constant's comment, which says load_skill is the only name left.
      - Task 6
        - Task 6 assumed counters can live in the run-state counters. Every counters member must be a number (run-limits.ts:418, agent-run-state.ts:289) and state objects hold at most 256 properties. Task 6 changes to an optional sibling field on StoredAgentRunState, toolBudgets: readonly { name, used, max }[], following toolRoundDigests. It is written by suspendDurable and writeRunCheckpoint, copied by runCheckpointValue, parsed fail-closed, and stripped by publicState. schemaVersion stays 1.
        - Task 6 assumed budgets come only from config on each start. RunOptions are not stored, so session.resume(decisions) would drop a run-level budget while the run is still the same run. Task 6 changes to persist max beside used and to narrow by min on restore, so a resume or continuation can narrow but not widen, as toolNames does. Add test run_budget_survives_resume_without_options.
        - Task 6 assumed tools.only fails before any event. It fails after run.started and the start ledger row (assemble.ts:415, :436, :455). Task 6 changes to validate RunOptions.tools.budgets names in assertRunStartable (session.ts:601), beside assertRunSkills: run() rejects with a TypeError, no event is emitted, and a refused resume leaves its suspension resumable. Names are checked against agentToolList(agent), not the tools.only subset. load_skill is registered per run and is therefore an unknown name. tools.only itself is not changed by this task.
        - Task 6 does not cover unknown names in AgentConfig.tools.budgets. They cannot fail createAgent or a run, because tools from an MCP source come and go. Task 6 changes to: ignore them, and emit one kernel package.event tool_budget.unknown { names } per run after run.started, so a typo is visible. Vendor built-in tools of a driver are never budgeted; only Prism tools a vendor calls are. State both in docs/tools.md.
        - Task 6 assumed the charge belongs where maxToolCalls is charged (tools.ts:426). That line runs before the unknown-tool, deny, argument, trust and validator checks, so five malformed calls would use up a five-call budget with nothing run. Task 6 changes to charge in resolveToolCall after options.validate and before prepareToolEffect. Refused calls stay bounded by maxToolCalls. The result comes from blockedSettlement (tools.ts:488), since blocked() in run-controller.ts is the hook-denied helper. An approval prompt for an over-budget call can still appear, because the ask gate runs before dispatch; document it.
        - Task 6 assumed session.limits() has a place for per-tool counts. It reports session-wide limits across runs. Task 6 changes to: RunResult.toolBudgets (present only when non-empty) is the main report. SessionLimitsStatus gains an optional toolBudgets, present only while a run is live, holding that run's counts. Both use conditional spreads so existing deep-equal tests keep passing.
      - Task 7
        - Task 7 assumed the pool must return settled outcomes with failFast as 'the pool throwing'. The code does: runFanOutPool already gives index-ordered results, sibling abort and profile_busy requeue, and only needs its `run` callback to return or throw. Task 7 changes to: leave nodes/fan-out.ts unchanged; put settle, itemRetries and reuse of recorded items in the callback in executeFanOutNode. Under 'all' the callback returns {ok:false,error} instead of throwing. It still throws, in both modes, for checkpoint failures, abort errors, an aborted signal, and profile_busy.
        - Task 7 assumed itemRetries max 10. The code does: plan 239's rule in limits.ts:4-7 (no hidden ceiling on host-set values), with `retries` validated as any non-negative safe integer. Task 7 changes to: itemRetries is a non-negative safe integer with no maximum, validated in define.ts beside `retries`.
        - Task 7 assumed `items[index]` identifies an item. The code does: re-run items() on every resume, and reuse one nodeState across visits of a cyclic node. Task 7 changes to: each record carries `index` and `key` (hash of the redacted item); a record is reused only when the key at that index still matches; records are cleared when the node succeeds and kept when it fails, aborts or is interrupted.
        - Task 7 assumed plan 260's size check can be applied to an item. The code does: projectCheckpointBytes projects only a settled node or a loop step, and the per-output check throws a different code (ERR_PRISM_WORKFLOW_CHECKPOINT). Task 7 changes to: add recordNodeItem in run/checkpoint.ts, which installs the record, measures the real checkpoint, and rolls back if it is over the limit. Both over-size cases map to WorkflowRuntimeError ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS on that item, which is never retried.
        - Task 7 assumed a finished item is always recorded. The code does: leave a timed-out attempt running detached, and abort checkpoint saves with the run signal. Task 7 changes to: an item that finishes after ctx.signal is aborted is not recorded (it re-runs on resume), and item writes are saved without the run signal so an abort cannot turn one into a checkpoint failure.
        - Task 7 did not state the effect on node `retries`. The code does: a node retry calls executeFanOutNode again in the same nodeState. Task 7 changes to: with checkpointItems on, a node retry and a resume of a FAILED run both reuse the items that succeeded and run only the rest. This is a behaviour change for existing durable fan-outs (today a retry re-runs every item); put it in the changelog under Changed. `checkpointItems: false` keeps today's behaviour.
        - Task 7's file list is incomplete. Also edit run/checkpoint.ts, run/main.ts (RuntimeNodeState, rebuildSingleNodeState), checkpoints.ts (redactCheckpointOutputs), define.ts (validation next to maxFanOut) and index.ts (type exports). nodes/fan-out.ts needs no change. Regenerate packages/hosts/host-builder/data/api.json with the compat baseline.
      - Task 8
        - Task 8 assumed attempts 2-8. The code does: no hidden ceilings on host values, but a real workspace limit of 4 live worktrees by default. Task 8 changes to: attempts is a safe integer >= 2, bounded at run time by resolveMaxFanOut. The README says workspace.maxWorktrees must be at least `attempts` (default 4). A workspace_limit error fails the node; it is not recorded as a failed attempt.
        - Task 8 assumed any agentNode with worktree:true. The code does: a literal branch, a supplied session, or dispose:'dispose' each break N parallel attempts. Task 8 changes to: definition errors for node.kind !== 'agent', falsy worktree, worktree.dispose === 'dispose', a string worktree.branch, or a supplied node.session. A branch FUNCTION is allowed and must give a distinct name per ctx.nodeId (`<node>[<index>]`).
        - Task 8 assumed it could be built by routing the fan-out node. The code does: executeNode withholds durability from items, and a failed agent attempt exposes its session and worktree only through executeAgentNode's `durable` argument. Task 8 changes to: nodes/speculate.ts calls runFanOutPool and executeAgentNode directly, passing one synthetic RuntimeNodeState per attempt as `durable`. That yields the worktree on success and failure and gives a hook (`opened`) to persist the attempt before the agent runs. No second worktree lifecycle.
        - Task 8 assumed merge(path,{into,commit}) simply succeeds. The code does: return {status:'conflict'} or throw, and `into` must be a branch name. Task 8 changes to: merge?: boolean | { into?: string; message?: string }. `into` defaults to the worktree handle's parentBranch; 'HEAD' (detached) fails the node. A conflict fails the node with ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT, and a thrown workspace error keeps its own code. In both cases losers are disposed, the winner's worktree and record are KEPT, and a resume retries only the merge.
        - Task 8 did not cover a crash between choosing and settling. The code does: re-run the node, which would call `select` again and could merge a second, different attempt. Task 8 changes to: mark the winner's record `chosen: true` and persist it before merging; a resume that finds a chosen record skips the pool and select. The remaining window (merged but not yet settled) produces at most an empty merge commit of the same attempt; document it.
        - Task 8 left open whether select may return an attempt that did not pass. Task 8 changes to: select receives every result but must return the index of one with pass: true, or undefined. Anything else is ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED. A host that wants a softer rule returns pass: true with a score from check. This keeps the code check as the deciding check (roadmap.md:2804).
        - Task 8 assumed output worktree: { branch }. The code does: with merge:false the host needs the path to merge later. Task 8 changes to: output { chosen, commit?, attempts: [{ index, pass, score?, error?, worktree?: { path, branch } }] }. The README notes that losing paths no longer exist, and that a losing branch survives only if the agent committed to it.
        - Task 8 assumed 'every worktree is disposed' on all failures. The code does: allow a lost lease, where another process may already have adopted the worktrees. Task 8 changes to the cleanup table in the design: on a checkpoint failure dispose nothing; on abort or timeout dispose unfinished attempts and keep finished ones only when the run is durable.
        - Task 8's file list is incomplete. Also edit scoped.ts, graph-export.ts, loop.ts (assertNoForeignAgents must reject speculate), agent-node.ts (export and extend WorkspaceLike, extract the bound-or-rebind helper) and index.ts. Update the roadmap citation from :2650 to :2804.
      - Task 9
        - Task 9 assumed the root comes from the delegation record; the code has no root anywhere; Task 9 changes to a `roots` map kept by delegate/src/scratchpad.ts, filled on session.opened and resolved lazily by the same rule when a session has no entry. root(session) = roots.get(parentSessionId) if that parent is present in the map AND tenantId/accountId/userId match, else the session's own id. Capture the ownership at first sight and compare later callers with it; do not put the current ownership in the key.
        - Task 9 assumed children get the tool 'when the parent has it' through the existing allow-list; the code gives children only inherited tools plus depth-gated DELEGATE_TOOL_NAMES; Task 9 changes to: in allowListFor, compute `const shared = scratchpadEnabled ? ['scratchpad'] : []` and append it on BOTH returns ([...own, ...delegating, ...shared] and [...kept, ...delegating, ...shared]). Do not add the name to DELEGATE_TOOL_NAMES: that would hide it at maxDepth. `child.agent` children run on another Agent and do not get it; say so in the README.
        - Task 9 assumed the package can always register the tool; delegate setup returns early with zero children, before most registration (delegate/src/index.ts ~:143-150), and a new always-on tool would change the tool menu and prompt cache of every delegate host; Task 9 changes to: provide the `scratchpad` service at the top of setup, next to DELEGATE_AGENTS_SERVICE (~:119) and before that return, and register the tool only when the new config key `scratchpad` is true or an object (default false). Register it without the `depth < maxDepth` predicate.
        - Task 9 assumed effects can be ['write'] only for set and append; ToolDefinition.effects is one static list per tool (src/contracts-protocol.ts:639); Task 9 changes to `effects: ['write']` for the whole tool, which fails closed. Consequence to document: in approval `ask` mode `get` and `list` ask as well, and `edits` mode allows a write only when the call counts as inside the roots (approval/src/decide.ts:26).
        - Task 9 assumed values are not echoed into events; the kernel puts tool arguments and results in its own tool events; Task 9 changes the criterion to: 'the package emits no package.event carrying a key or a value; the kernel's own tool events carry the call as for any tool, under the host's redactor'.
        - Task 9 assumed agent nodes can use the same scope through the tool; a node's agent may be a different Agent with its own delegate instance; Task 9 changes to a module-level binding map in delegate/src/scratchpad.ts: `bindings: Map<sessionId, {store, scope, ownership}>`, written through `service.bind(session, scope): () => void`. The tool checks the binding of the session's root first and refuses on an ownership mismatch. In agent-node.ts bind right after `activeSessions.set(ctx.nodeId, session)` (:106) and unbind in the `finally` beside stopObserve() (~:221). The node's agent must itself load delegate with `scratchpad` on; otherwise the node simply has no tool. This works only within one process.
        - Task 9 assumed a scope can be keyed by 'the workflow run id'; nested workflows run under a derived childRunId with copied options (executeNestedWorkflowNode, workflows/src/run/node-execution.ts:~960); Task 9 changes to the ROOT run id: add an internal option `scratchpadScope?: string` to RunWorkflowOptions beside nestedDepth, set childOptions.scratchpadScope = options.scratchpadScope ?? `workflow:${ctx.runId}`, and use the same expression in createContext. Drop the scope only for a top-level run (!options.nestedDepth), and keep it when the result is `suspended`. runWorkflow throws on failed and aborted, so the drop must be in a `finally`, not after the return.
        - Task 9 assumed optional persistence through `checkpoints` is a small addition; saves are optimistic (saveCheckpoint takes version and expectedVersion, workflows/src/contracts.ts), which makes every operation async and needs conflict handling and a delete policy; Task 9 changes to: ship in-memory only, state in the README that a scope is lost on process exit (including a suspended workflow resumed elsewhere), and move persistence to Further Actions. If it must stay in the task: one record per scope in namespace `scratchpad`, load on first use, save with expectedVersion after each mutation, on a conflict reload and reapply once, then fail with `scratchpad_conflict`.
      - Task 10
        - Task 10 assumed `timeoutMs` is a new option on humanGate; the code already has it on every node as an attempt timeout that fails the run (types.ts:130, node-execution.ts:191). Task 10 changes to: for kind `human_gate`, `timeoutMs` is the human deadline and is NOT raced by raceAttemptTimeout. Record this in the changelog under Changed. Other kinds keep the attempt timeout, and their human deadline comes from `suspend({timeoutMs, onTimeout})`.
        - Task 10 assumed both humanGate and suspend can take `{route}`; only a gate turns an outcome into a route, and a function node activates all its successors. Task 10 changes to: humanGate takes `"fail" | "pass" | {route}`; suspend takes `"fail" | "pass"`. humanGate `fail` is a failed gate with reason `timeout` (routes to onFail or the predecessor, like `declined`). suspend `fail` fails the node with ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT and is not retried. suspend `pass` re-enters the node with `ctx.resume = {resumedAt, timedOut: true}` and no input.
        - Task 10 assumed bounds of 1 s to 30 days; plan 239's owner decision is that a host-set value is the cap, a 1 s minimum makes the tests slow, and a 30-day setTimeout fires at once (over 2^31-1 ms, measured). Task 10 changes to: any positive safe integer (the existing validateWorkflowLimit), and an inline timer that re-arms in steps of at most 2,147,483,647 ms.
        - Task 10 assumed the signal might be passed to `ui.request`; HostUi has no signal parameter (src/host/types.ts:105-107). Task 10 changes to: race the detached request against both the deadline and `ctx.signal`. A late answer is ignored and the host's dialog is not withdrawn (state this in the README). Racing ctx.signal is required for Task 11: today an open dialog blocks an abort.
        - Task 10 assumed a resume after `deadlineAt` always applies onTimeout instead of the given input; with `onTimeout: "pass"` that would turn a reviewer's late `deny` into a pass. Task 10 changes to: a late `approve` becomes the timeout outcome; a late `deny` stays a deny.
        - Task 10 assumed `expireHumanSteps({prism|checkpoints, ownership, now?})` can resume runs; resumeWorkflow needs the WorkflowDefinition. Task 10 changes to: `expireHumanSteps` also takes `workflows: readonly WorkflowDefinition[] | ((workflowId) => WorkflowDefinition | undefined)`. A run whose definition is not given is returned in `skipped`.
        - Task 10 assumed one list page per call is enough; the list is newest first, so expired runs sit on the last pages and would never be reached. Task 10 changes to: both functions accept `cursor` and return `nextCursor`, one page per call; the caller loops until it is undefined. Resumed runs leave the filter, so an offset cursor can miss a few rows in one sweep; the next sweep picks them up (documented).
        - Task 10 assumed the sweep can resume with an ordinary approve; if the resume's clock disagreed with the sweep's `now`, an approve with no input would PASS the gate. Task 10 changes to: a third request decision `"expire"` that throws WorkflowCheckpointError when the deadline has not passed, plus one clock `RunWorkflowOptions.now?: () => number` used for writing and for checking deadlines and inherited by nested runs.
        - Task 10 assumed listing is ownership-scoped by the adapter; an omitted ownership field is a wildcard in `list`. Task 10 changes to: drop every row where `ownershipExactlyMatches(input.ownership, record.ownership)` is false, and drop nested child rows (metadata.parentRunId set and runId starts with `${parentRunId}~`), whose steps the parent row already lists.
      - Task 11
        - Task 11 assumed a live run always has checkpoint writes and lease renewals; a fresh runWorkflow holds no lease, and a superstep wave writes only at its barrier, so a long node would not see the cancel until it ended. Task 11 changes to: check at each checkpoint write AND on one poll timer in the run shell, every `(leaseTtlMs ?? 30 s) / 2`, for top-level runs with an adapter that has isCancelRequested. The timer replaces the renewal-time read (same cadence, same cost), so the lease renewal in main.ts:224-235 is unchanged.
        - Task 11 assumed `cancelWorkflow` only calls requestCancel; that lets another tenant occupy the cancel row for a run id and block the owner's cancel. Task 11 changes to: load the run with exact ownership first; no record throws WorkflowCheckpointError; a settled run is not written. It returns `{ requested: boolean, status: WorkflowRunStatus }`.
        - Task 11 assumed the error class alone marks a cancel; a nested child receives the parent's reason through ctx.signal and would report itself cancelled. Task 11 changes to: `state.status === "cancelled"` is the only marker. A child stopped by its parent ends `aborted` as today and is settled afterwards by settleNestedChildren (design step 4).
        - Task 11 assumed `cancelled` in the status union needs a check in apps/prism-agent; the app needs nothing. Task 11 changes to: also edit packages/hosts/headless/src/scheduler/firing.ts:6 and :83, packages/extensions/observability/src/summary.ts:268-279 and job.ts, with a test for each (a cancelled command firing is recorded `cancelled`, not `completed`).
        - Task 11 (outside my scope, found while reading) assumed a new status stays inside workflows; packages/hosts/headless/src/scheduler/firing.ts:6 and :83 hold fixed status lists; if Task 11 adds `cancelled`, it must also change both lists, throwIfTerminalFailure (workflows/src/run/shell.ts) and finish() in workflows/src/job.ts.
      - Task 12
        - Task 12 assumed chains can be derived from migrations keyed by the earlier revision; revisions are opaque strings, so `{"1": f, "2": g}` at revision 3 does not say whether f leads to 2 or 3. Task 12 changes to: the migration output has an optional `to` (default: the current revision). The loop looks up `migrations[to]` until the current revision is reached, and a repeated revision is an error. The field must not be called `revision`, because the documented `{...r, nodeMap}` spread would copy the old one.
        - Task 12 assumed the migrated record is written as its own checkpoint version; that makes the reviewer's expectedVersion stale and writes before the resume is validated. Task 12 changes to: migrate in memory inside loadForResume. The scheduler shell's first write (shell.ts:87) persists the migrated record as version+1 under the existing compare-and-swap. No extra write, and any failure before it leaves the stored checkpoint unchanged.
        - Task 12 assumed any node can be renamed; a live `workflow` or `fan_out` node's child run ids are built from its node id. Task 12 changes to: refuse with ERR_PRISM_WORKFLOW_MIGRATION to rename or drop a workflow or fan_out node unless its status is succeeded, skipped, denied or pending without an iteration. Also refuse a migration between DAG and superstep execution (value.execution present on one side only).
        - Task 12 assumed every in-flight run can be migrated; records written before this task have no revision. Task 12 changes to: a record without `revision` keeps today's hash-mismatch refusal, as does a hash mismatch at the SAME revision. A parent whose nested definition changed must bump its own revision, because its hash includes the child's. replayWorkflow keeps its refusal.
      - Task 13
        - Task 13 assumed completion order is already in the node state; it is not stored anywhere. Task 13 changes to: a new optional checkpoint field `completions`, in completion order, holding one entry per completion of a node that has a `compensate` (per iteration for a loop). Workflows without `compensate` store nothing.
        - Task 13 assumed 'at most once each' and also one mark written after each compensation; a crash between the call and the mark repeats that one call. Task 13 changes to: a compensation whose mark was saved never runs again; one interrupted by a crash runs again, with the same `ctx.iterationId` as an idempotency key. The README says a `compensate` must be idempotent for its key. Marking before the call would lose a void, which is worse.
        - Task 13 assumed the run result carries the report; a failed run throws. Task 13 changes to: denied and cancelled results have `compensation`; for a failed run the thrown WorkflowRuntimeError has an optional `compensation` property. The stored record has it in every case.
        - Task 13 assumed nothing about resuming a failed run; today a resume retries the failed node. Task 13 changes to: once a run has a compensation record, a resume only finishes the remaining compensations and then throws the original failure again, and never runs a node. A failed run with no completed compensable node stays retryable as today.
        - Task 13 assumed `compensate` on function, agent, workflow and loop body; an inline loop has no body, and a fan-out item would accept the option and ignore it. Task 13 changes to: accept it on function, agent, workflow, fan_out, the inline loop node and a loop body. Executing a fan-out item that has its own `compensate` throws ERR_PRISM_WORKFLOW_FANOUT. defineWorkflow rejects it on any other kind, and rejects `limits.maxIterationRecords` together with any `compensate` (eviction would drop the output).
        - Task 13 assumed compensation runs with 'the run's signal'; the run's internal signal is already aborted on failure and on cancel. Task 13 changes to: `ctx.signal` is the caller's `options.signal` only. If that aborts, the pass stops before the next entry and the record stays pending for a resume. An `aborted` run starts no compensation.
      - Task 14
        - Task 14 assumed a run.pid of { hostPid, hostStartedAt, vendorPgid, vendorStartedAt, createdAt } plus 'the existing writers' remove paths' is enough to remove a dead run's overlays and exclude block; the code keeps worktree, overlay files and exclude path only in memory (materialize.ts:76-78) and has no cross-process block removal (git-exclude.ts:181-189); Task 14 changes to: run.pid also holds `scope` and `overlays: [{ worktree, exclude, files: [{ path, sha256 }] }]`, written atomically BEFORE the overlay files, and git-exclude.ts gains an internal removeExcludeBlock(path, id) that ExcludeBlock.dispose() also uses.
        - Task 14 assumed the pidfile is written when the vendor is spawned; the code writes overlays before the spawn (driver.ts:212 vs :280) and other drivers call createRunDirectory directly; Task 14 changes to: createRunDirectory writes the host part of run.pid itself, right after mkdir/chmod, and the driver adds the vendor part after spawn through a new RunDirectory.trackVendor(pid). The 'no run.pid, older than 24 h' rule then covers only directories made by older versions or cut off between mkdir and the first write.
        - Task 14 assumed the plan 256 ladder can be sent to the orphan group; the code's ladder needs a ChildProcess and its exit event (signals.ts:67-84); Task 14 changes to: a private poll-based stopGroup(pgid) in run-sweep.ts: verify, SIGTERM, poll every 25 ms up to 2 s, SIGKILL, poll up to 1 s. Do not export it and do not change signals.ts.
        - Task 14 assumed a vendor group is either verifiable or gone; in fact a stdio vendor usually exits on stdin EOF and leaves descendants in a group whose leader pid no longer exists, so its start time cannot be checked; Task 14 changes to: signal only when the LEADER exists, its pgrp equals its pid, and its start time matches. With the leader gone, send nothing, still clean overlays, block and directory, and state in docs/drivers.md and the plan's Compromises that shell tools left by a vendor that exited on its own are not stopped. Record a Further Action: a per-run env marker checked in /proc/<pid>/environ would identify them on Linux.
        - Task 14 assumed a start time alone defeats pid reuse and that a pid not found means a dead host; Linux start times are ticks since boot, and a profile home can be shared across containers; Task 14 changes to: the start time is an opaque string token `<boot_id>:<ticks>` on Linux and the UTC lstart text on macOS, and the record stores `scope` (Linux: hostname + '|' + readlink /proc/self/ns/pid; elsewhere ''). A record whose scope differs from ours is always skipped, never aged out. An alive pid whose start time cannot be read counts as alive (skip).
        - Task 14 assumed overlay files can simply be removed; dispose() may do that because the run is live, but a sweep can run days later, when the user may have replaced the file; Task 14 changes to: the sweep removes an overlay file only when it is a regular file reached without links and its sha256 equals the recorded one. A changed file is left in place; the exclude block is removed either way, so git status shows it. Document this.
        - Task 14 did not cover two processes sweeping one profile home at once: a slow second sweeper could delete an overlay that a new run has just written with the same content; Task 14 changes to: after the group is stopped, the sweeper claims the directory by rename runs/<id> -> runs/<id>~<own pid> and only the winner cleans up (ENOENT on rename means another process won). A later sweep retakes a `~` directory whose claiming pid is dead.
        - Task 14 assumed the driver reports 'info'; status.note exists only at setup, before the profile home is known; Task 14 changes to: run.observe({ kind: 'notice', level: 'info', code: 'driver_runs_swept', message: 'stopped N, removed N, skipped N' }) from the run that triggered the sweep, only when stopped + removed > 0. A failed sweep never fails the run; it is reported as a warn notice with code driver_sweep_failed.
        - Task 14 placed the kit test at src/__tests__/driver-run-sweep.test.ts; driver-kit tests live in src/driver-kit/__tests__/ (materialize.test.ts, git-exclude.test.ts); either runs, but the plan's Verification command names src/__tests__/driver-run-sweep.test.ts, so keep the plan's path.
      - Task 15
        - Task 15 assumed hosts register workflows and jobs with the `workflows` service and that it exposes runWorkflow/runAgentJob; it has neither (workflows/src/services.ts:11-59); Task 15 changes to a new file workflows/src/targets.ts and a second service `workflows.targets` (WORKFLOW_TARGETS_SERVICE), provided in workflows setup beside index.ts:258. WorkflowRuntime stays unchanged because createWorkflowRuntime is also called ad hoc, so a registry on it would not be shared. A job target is a host-written starter function, since runAgentJob needs a Session and callbacks. Add workflows/src/index.ts, targets.ts, its test and the workflows README to Task 15's file list.
        - Task 15 assumed cron parsing must be written; Bun has Bun.cron.parse and hosts/headless/src/scheduler/cron.ts already uses it; Task 15 changes cron.ts to a thin wrapper: reject unless expression.trim().split(/\s+/).length === 5 (Bun accepts @daily), always pass { tz: timezone ?? 'UTC' } (no tz means host local time), rethrow parse and timezone errors as `schedule "<id>": <message>`, and treat a null result (0 0 31 2 *) as a setup error 'never fires'. Keep the table test, aimed at the wrapper.
        - Task 15 assumed no scheduler exists; hosts/headless has a durable one; Task 15 keeps the subpath but its README must state the boundary: headless createScheduler for durable schedules, history and missed-tick policy; `schedules` for in-agent, config-declared cron and package-event triggers with no replay. No import from packages/hosts.
        - Task 15 assumed setup can check the target and the leases service; services are provided during other packages' setup, so a later package's service is not visible yet, and requires.services would fail packageConformance, which loads the package alone (src/packages/loader.ts ~:186, src/testing/package-conformance.ts); Task 15 changes to: do not declare requires.services. Setup validates only the config. At the first firing, consume both services: a missing registry or target emits schedules.failed and one `warn` note per schedule; a missing `leases` gives one `warn` note that every process fires.
        - Task 15 assumed 'a lease per tick' is enough for one firing; if the lease is released after the start, a process whose timer runs slightly later acquires it and fires again; Task 15 changes to: namespace `schedules`, key `<id>/<\tick ISO time>`, ttlMs 600_000, never renewed and never released; a tick handled more than 60 s late is skipped as `late`. null from tryAcquireLease = another process fired. A thrown error = do not fire, warn. Pass the target's registered ownership consistently, or LeaseConflictError follows.
        - Task 15 assumed event triggers also run under a lease; a package event exists in one process only, so a lease adds nothing; Task 15 changes to: event triggers take no lease. Guards: ignore events from this package, reject at setup a trigger whose package is `@arnilo/prism-extensions/schedules`, and allow one active start per schedule (extra ones emit schedules.skipped reason `busy`). The last guard also stops a loop where a job schedule listens to workflow job events. `input: 'event'` is valid only with `event`.
      - Task 16
        - Task 16 assumed the config key `selection` and candidates of the form { model: 'a/x', tier }; the code has `select` and object candidates need provider and model; Task 16 changes to extending the enum: select: 'ordered' | 'cost-latency' | 'tier', candidates `"provider/model"` or `{ provider, model, tier? }`. Correct example: { "candidates": [{ "provider": "a", "model": "x", "tier": 2 }, { "provider": "b", "model": "y", "tier": 1 }], "select": "tier", "sticky": true }. Strip `tier` before parseModelRef.
        - Task 16 assumed ordering is one function already; the order is applied inside resolve() after a slice to maxAttempts, while around.ts walks the list by configured index; Task 16 changes to `orderCandidates(list, policy, stickyModel)` in model-router/src/router/selection.ts, called once where buildCandidateList is used in createModelCallAroundHandler. For select 'tier' the list is sorted there (descending, stable, missing tier last), so list order is try order, and no rank policy is needed in resolve. Leave cost-latency behaviour as is in this task; record its skipped-candidate effect in Further Actions, unless the fix is wanted here.
        - Task 16 assumed a sticky model only has to be put first; resolve() with a cost-latency policy ranks it away again, and around.ts:~174 turns an empty fallback list into the router's default list; Task 16 changes to: pass `fallbacks: remainingFallbacks` always (never undefined), and resolve the sticky first attempt with `fallbacks: []`, so it is tried alone. A denial (circuit open, budget, rate) then goes to the next candidate through the existing `return undefined` path. Add tests `last_candidate_has_no_default_fallbacks` and `package_side_call_never_changes_model`; run them against the old line first to confirm the defect.
        - Task 16 assumed the probe event can carry { probe: true, outcome } when the probe is sent; the outcome is known only at settlement; Task 16 changes to emitting it at the top of recordCircuitOutcome (around.ts:~234), BEFORE the early return for abort and early_close, when attempt.selection.circuitProbeToken is set: emit('router.decision', { candidate, probe: true, outcome, attempt, attemptId }), outcome being success | error | abort | early_close. It is an additional event; the `selected` and `error` decisions stay. A held `request_not_sent` admission emits nothing until it settles. Tests that count router.decision events must filter on probe.
        - Task 16 assumed the counter goes in observability/src/index.ts; the handler is in observability/src/instrumentation.ts and returns early without a tracer; Task 16 changes to: create `prism.router.probe` beside costCounter, and increment it in packageHandlers['package.event'] BEFORE `if (!tracer) return;`, only when event.package is '@arnilo/prism-extensions/model-router', event.name is 'router.decision' and data.probe === true. Attributes: provider, model, outcome. Add 'probe' to the copied span-event fields.
      - Task 17
        - Task 17 assumed new example files automatically run under examples_demos_run_to_completion_and_emit_no_secret; that test runs only the EXECUTED_EXAMPLES list; Task 17 changes to: add "examples/long-task-limits.ts" and "examples/workflow-saga.ts" to EXECUTED_EXAMPLES in src/__tests__/docs.test.ts (this also removes them from the plain spawn gate). scripts/examples-manifest.json stays unchanged.
        - Task 17 assumed scripts/e2e-coverage.json lists examples; it maps export subpaths to suites; Task 17 changes to: append long-task-limits.ts to the suites of @arnilo/prism '.', and workflow-saga.ts to the suites of @arnilo/prism-extensions './workflows'. Edit by hand; the './schedules' annotation belongs to Task 15.
        - Task 17 assumed prism-agent might switch on WorkflowRunStatus; it does not. Task 17 changes to: no status change in apps/prism-agent. The `cancelled` handling moves to Task 11, which must update packages/hosts/headless/src/scheduler/firing.ts:83 (otherwise a cancelled scheduled workflow throws invalid_workflow_result), packages/hosts/evals/src/calibration.ts:213, packages/extensions/workflows/src/run/main.ts:258 (a cancelled record is terminal) and workflows/src/job.ts:350-376 (map cancelled to the job's aborted stop). Extend packages/hosts/headless/src/__tests__/recover.test.ts:73, which enumerates the statuses.
        - Task 17 assumed prism-agent only may count kernel tools; it does pin one: one-shot.golden.jsonl has tools.count 4 with an idsHash and token numbers on a SQLite store. Task 17 changes to: after Task 5 lands, re-pin that fixture if read_tool_result is registered for sqlite-backed sessions (expected count 5). Do it in Task 5 if that task runs the prism-agent suite, so the tree is never red between tasks.
      - Critic corrections
        - CONFLICT, read_tool_result registration (store-offload vs drivers-host). Drivers-host says always advertise it and re-pin apps/prism-agent's one-shot golden. Rejected. Decision: Task 5 registers the tool per run in src/agent-session/session/assemble.ts:469-471, after load_skill, so it is in the registry and in ctx.tools. turnTools() (src/agent-session/session/turn-request.ts:110-146) hides it until the session has a stored ref. The golden keeps tools.count 4 and existing tool-list tests stay green. The price is one prompt-cache miss, at the first offload. Traps: (1) dispatchFilter (tool-round.ts:564-571) uses ctx.tools when ctx.turnAllow is undefined. Hiding only the reader must therefore leave turnAllow undefined, so a call by name still works. (2) advertisedToolNames (tool-round.ts:557) falls back to ctx.tools, so exclude the reader there while it is hidden. (3) Prebuild both arrays so array identity stays stable for the token cache.
        - NOBODY COVERED: driver runs. A vendor sees only the tools in spec.prismTools (packages/hosts/driver-process/src/driver.ts:327), so it could be told to call read_tool_result without having it. Task 5 changes to: build no put side when ctx.loop.usesModel === false. The result is plainly truncated with no ref, and a large durable effect keeps the plan 243 fallback. The read side stays available for replays.
        - CONFLICT, capToolResult signature. The tool-result review has (result, cap, redactor); store-offload has (result, maxBytes, ref). Use one contract in src/tool-result-cap.ts, internal only: ```ts export interface CapOptions { readonly maxBytes: number | null | undefined; readonly redactor?: SecretRedactor; readonly ref?: string } export function isOverResultCap(result: ToolResult, maxBytes: number | null | undefined): boolean; export function capToolResult(result: ToolResult, options: CapOptions): ToolResult; ``` The marker is `[tool result truncated: N of M bytes shown]`, plus `; read the rest with read_tool_result, ref prism-result:<32 hex>` when there is a ref. With no `ref` option it reuses metadata.resultRef if that matches /^prism-result:[0-9a-f]{32}$/. That way a second cut, after a tool.result transform, keeps the ref in the text. Always keep metadata.trust and resultRef. Task 4 ships `ref` in the type, so Task 5 only passes it.
        - CONFLICT, cap call sites. Use the tool-result review's five sites, not store-offload's three: A executeToolCall (src/tools.ts:601), B settleToolCall for a status other than finished (:452), C the return of dispatchOne (run-controller.ts:512-519), D driveNested's settled return (tool-round.ts:221), E observe() results. Only A may offload. Order at A: redact; if isOverResultCap and an offload exists, ref = await offload.put(redacted); then cap; then completeEffect. Add a sixth site, the replay at tools.ts:430, because a replayed result returns before settleToolCall.
        - TASK 3 DESIGN DEFECT, run.input. raceHandler throws at once when the signal is already aborted. The run-start run.input transform passes controller.signal (assemble.ts:491-497). The code there promises that an abort at the model change still stores the input (comment at assemble.ts:486; test an_abort_at_the_model_change_still_stores_the_input, src/__tests__/append-signal.test.ts:157). That test probably stays green because it needs a registered run.input handler to fail, but with one the user's input would be lost. Task 3 changes to: put the 1 s settle signal on RunScope instead of inside createRunController, which is built later (assemble.ts:681). In createRunScope (src/agent-session/session/run-scope.ts) build a settle AbortController that aborts 1,000 ms after controller.signal, with the same reason and an unref'd timer, and expose `readonly settleSignal: AbortSignal`. Pass it to the run-start run.input, message.append, tool.execute and tool.result. Give createRunController a `settleSignal` internal. Add test abort_before_run_input_with_a_handler_still_stores_the_input.
        - TASK 3, consequence to document. tool.result handlers receive internals.signal today (run-controller.ts:610). With the settle signal their ctx.signal aborts up to 1 s after the run's abort. That is intended, since the handler can still sanitize a result that already ran, but it is a behavior change for the CHANGELOG. Also document that a handler blocking the thread synchronously cannot be cut by either the timer or the abort.
        - REFUTED: drivers-host says packages/hosts/evals/src/calibration.ts:213 needs `cancelled`. That code reads a kernel run-ledger row (`runs.find(...)` at :195, mapped to a kernel RunResult), not a workflow run. Do not change it. The real edits for Task 11 are packages/hosts/headless/src/scheduler/firing.ts:6 and :83, packages/extensions/observability/src/summary.ts:268-279 (an unknown status falls through to succeeded), WF/job.ts, WF/run/main.ts:258 and WF/run/checkpoint.ts:765.
        - PERSISTED FORMAT, not covered: workflow-lifecycle keeps checkpoint schemaVersion at 2 for every new field. An older process sharing the store treats only succeeded and denied as settled (WF/run/main.ts:258). In a rolling deploy it would resume a cancelled run, or a failed run whose work was already compensated, and execute nodes again. Tasks 11 and 13 change to: write schemaVersion 3 only when status is `cancelled` or `compensation` is present, and keep 2 otherwise. Keep WORKFLOW_CHECKPOINT_SCHEMA_VERSION = 2 as the write default, because WF/testing.ts imports it. Add WORKFLOW_CHECKPOINT_MAX_SCHEMA_VERSION = 3 for every read check: main.ts:410, prepareCheckpointRecord in checkpoint-core.ts, and any check in parseCheckpointValue or replay. Set the version at both checkpoint.ts:662 and :716. An old reader then fails closed with `Unsupported checkpoint schemaVersion 3`. __tests__/cyclic-durability.test.ts:395-450 pins version 3 as unsupported, so move it to 4. Tasks 7, 10 and 12 stay on version 2.
        - SECURITY, not covered: run.pid is an untrusted instruction to a later sweep. It sits in a run directory under lease.home, which the vendor process can normally write. An edited record could name any worktree, file and matching sha256, or another live process group with its start time, and the next unsandboxed host would delete or signal it. Task 14 changes to: (1) The sweep removes an overlay file only when its hash matches AND its `/path` line is inside that worktree's own `# prism-overlay <runId>` block. (2) Read the block before removing it. (3) Require runId in the record to equal the directory name without its `~pid` suffix. (4) Require the vendor leader's startedAt to be later than or equal to the host's on Linux (same boot id, ticks compared as numbers). (5) State in docs/drivers.md that a vendor running as the same user can still forge a group id, so the sweep is not a security boundary. Add test forged_record_does_not_delete_a_file_outside_the_block.
        - TASK 14, write order. overlay() writes files first and the exclude block after (src/driver-kit/materialize.ts:109-126). With the block as evidence, a crash in between would leave files the sweep must refuse. Task 14 changes the order to: run record, exclude block, files. A block line for a file that was never written is harmless. On failure remove the files this call wrote. Dispose the new block only if this run had no earlier overlay in that worktree; otherwise leave the extra lines for dispose(), because blocks are unioned per run id. An existing-file conflict is still found in the planning loop, before anything is written.
        - TASK 15, lease design replaced. A lease key per tick adds one lease row per tick for good: the SQL release only sets expires_at (packages/extensions/store-codecs/src/lease-store.ts:135-139) and the contract keeps expired rows for fencing. Use one key per schedule instead: namespace `schedules`, key `<id>`, a random ownerId per process, ttlMs = max(1000, min(600_000, floor(0.9 * (nextTick - tick)))), never renewed or released. Expiry uses the database clock. The next tick finds the lease expired, a slower process on the same tick gets null, and changing the cron expression blocks a new schedule for at most 10 minutes. Keep the late-tick skip but bound it by the TTL: skip when now - tick > min(60_000, ttlMs / 2). Both memory and SQL return null while any owner, including the same one, holds the lease, so this also prevents a double fire inside one process.
        - TASK 9, contradictory ownership rule. The scratch review says a later call with a different userId throws scratchpad_scope, and also asks for the test narrowed_run_ownership_keeps_the_same_scope. A narrowed run has a userId the first call may not have had, so both cannot hold. Rule: the scope of the session's own root needs no ownership check, because the session id is the key. Check ownership in two places only: linking a child to an open parent (tenantId, accountId and userId from session.opened must match), and workflow bindings, where every field the binding's ownership defines must equal the caller's.
        - TASK 9, persistence must not be dropped silently. The plan's criterion says a scope is dropped `unless the host persists it through the checkpoints service`. Moving that to Further Actions removes an accepted requirement, and a suspended workflow resumed in another process would see an empty pad. Minimal design: config `scratchpad: { persist: true }`, default off. The service gains `save(id, { ownership, redactor }): Promise<void>` and `restore(id, { ownership }): Promise<void>`, and drop() also deletes the record. The top-level workflow run calls save when it ends suspended and restore at the start of a resume; the delegate package calls save on the root's session.closed instead of dropping. One record per scope: namespace `scratchpad`, key = scope id, saved with expectedVersion; on a conflict fail with scratchpad_conflict. Operations stay synchronous. Values must pass the redactor before the save.
        - TASK 13 GAP. A fan_out that fails after some items finished never succeeds as a node, so its `compensate` never runs, and items may not carry their own. Those items' side effects are not undone. Keep the design, but state this in WF's README next to `compensate`, recommend settle: "all" for fan-outs with side effects, and record per-item compensation under Further Actions.
        - TASK 12 x 13. A migration that drops a node, or maps it to one without `compensate`, would lose an outstanding compensation. Task 12's validation changes to refuse with ERR_PRISM_WORKFLOW_MIGRATION when a `completions` entry without `compensated` would end on a dropped node or on one with no compensator. Task 12 runs before Task 13, so Task 13 adds this check and the completions mapping to run/migrate.ts.
        - TASK 8 x 13. The lifecycle review rejects `compensate` on any kind outside its list, and speculate is not on it, although a merge is a real side effect. Task 8 lands after Task 13 and changes to: accept `compensate` on speculate, whose output has `chosen` and `commit`, and wrap it in scoped.ts. For a run ending `cancelled`, or failed with a compensation record, dispose every attempt worktree, because that run never executes nodes again.
        - TASK 13 x retries, a trap to document and test. Once a nested child has compensated, resuming it throws the stored failure. A parent workflow node's `retries`, or Task 7's itemRetries on a workflow item, therefore no longer re-runs that child (executeNestedWorkflowNode resumes an existing child, WF/run/node-execution.ts:~985-1025). This happens only when the child declares `compensate`. Add test retry_of_a_compensated_child_repeats_its_failure.
        - TASK 4/3 FILE OWNERSHIP. Both reviews edit the same axis lists: src/contracts-core/run-limits.ts, src/run-limits.ts, src/agent-session/config-shape.ts, packages/hosts/remote/src/wire.ts, packages/extensions/delegate/src/config.ts with its package.test.ts, and src/__tests__/run-limits.test.ts. One agent adds maxHookTimeMs AND maxToolResultBytes to all of them in wave 1 (type, resolve, validate, key lists, exact-shape tests). Until Task 4 lands the second axis has no effect. Task 4 then touches none of these files.

- [x] Task 2: Abort and the wall limit end a run stuck in a provider stream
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
  - Notes (executed 2026-12-24)
    - The provider stream is read through one internal helper, `untilAborted` (`src/provider-kit/abort-race.ts`): one abort listener per stream, `return()` called once and not awaited after an abort. The `model.call` dispatch, a custom retry policy, the host confirm and the compactor are raced too.
    - A failed turn also aborts its own provider request. A provider that wakes after the abort no longer resolves credentials as the run's session or principal (`src/packages/credential-callers.ts`).
    - Tests: `abort-aware-provider.test.ts` (19). 18 of them failed on the old source. The bounds are 900 ms or more, not 100 ms, because the machine was under heavy load.

- [x] Task 3: Hook time limits and abort-aware hook dispatch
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
  - Notes (executed 2026-12-24)
    - One `raceHandler` in `src/hooks/bus.ts` serves transform, decide and around. The bound bus looks up the run signal and limit, so the default loop and a custom loop both get them. Observers get only the time limit: they are never awaited.
    - `run.input` at the run start, `message.append`, `tool.execute` and `tool.result` share one second after an abort (`RunScope.settleSignal`), so results of tools that already ran and the user's input are not lost. All other hooks are cut at once.
    - A late `next()` after a timeout never runs the tool. Hooks of a package's own model call follow that call's signal (review finding, fixed).
    - `maxHookTimeMs` is not accepted over the remote wire: a client could set 1 ms and skip every `onError: "ignore"` transform.
    - `session-close-active-run.test.ts` used a `tool.call` handler that ignores the signal to hold a run. Such a handler is now cut, so the test holds the run with `message.append`.
    - Tests: `hook-time-limits.test.ts` (29). 25 of them failed on the old source.

- [x] Task 4: A kernel cap on tool result size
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
  - Notes (executed 2026-12-24)
    - `src/tool-result-cap.ts` (internal) is applied at six places: before the effect record, on results of calls that did not run, on the return of `dispatchOne` (covers `respond` and hook output), on nested child results, on results a driver reports, and on a replayed durable effect. A result within the cap is returned unchanged.
    - The measured size also counts error, metadata and citation bytes. The total never exceeds the cap. `metadata.trust` always survives, so untrusted output keeps its envelope. Output that is not redacted yet is redacted before a cut.
    - The default is 512 KiB (owner decision 1, proposed value). It newly cuts MCP results and extracted documents above that size, and a cut result can lose its `value`.
    - Review found two defects, both fixed: a value with a million rows made the cap throw, and an error given as a string counted as 0 bytes.
    - Tests: `tool-result-cap.test.ts`. With the cap switched off, 15 of its first 18 tests fail.

- [x] Task 5: Offload oversized results to the session store, and `read_tool_result`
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
  - Notes (executed 2026-12-24)
    - The store contract is `putToolResult({ ref, sessionId, toolCallId, body, ownership })` and `readToolResult({ ref, sessionId, ownership })`. The kernel mints the random ref and cuts the pages, because an encrypted row cannot be read in ranges. The memory, SQLite, Postgres and JSONL stores implement it.
    - Schema step `025_tool_results`, covered by encryption, row-level security, the tenant guard, holds, retention, delete and the rollback drill. Session archives are now format v2; v1 files still read.
    - `read_tool_result` is sent to the model only after the session has a stored ref, so the tool list and prompt cache of other sessions do not change. The model sees the ref in the marker line. Only refs of the calling session can be read.
    - A driver run gets a plain cut without a ref, because the vendor may not have the read tool.
    - A durable effect completes with `resultRef` when its result was cut or was too large for the effect store. Replay and `session.continue()` read it back. `fork()` and `copySessions` copy the stored results.
    - `ceilings.storedToolResultBytes` (32 MiB) bounds one stored result. `tool.result_offload_failed` reports a result that could not be kept.
    - Review findings, both fixed: the conformance leg passed stores that check only the tenant; `read_tool_result` could not show a long error next to a value.
    - A store test that builds the Postgres store without a driver failed after wave 2; the shared helper now reads the driver only when it is used.
    - Tests: `tool-result-offload.test.ts`, the `tool-results` conformance leg on all four stores, and live Postgres 17 runs of the touched store files.

- [x] Task 6: Per-tool call budgets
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
  - Notes (executed 2026-12-24)
    - The smallest of `ToolDefinition.maxCallsPerRun`, `AgentConfig.tools.budgets` and `RunOptions.tools.budgets` applies. A call is charged only when it is about to run; refused or malformed calls do not use the budget.
    - Counts and limits are in an optional `toolBudgets` field of the stored run state. A resume without options keeps the run's own budget. An older process ignores the field, which only loosens the limit.
    - An unknown name in `RunOptions` rejects the run before any event. An unknown name in the agent config emits `tool_budget.unknown` once per run, because MCP tools come and go.
    - Tests: `tool-budgets.test.ts`. With blocking switched off, 9 of its first 16 tests fail.

- [x] Task 7: Fan-out failure policy and per-item durability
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
  - Notes (executed 2026-12-24)
    - `fanOut` takes `settle`, `itemRetries` (no maximum) and `checkpointItems`. The item logic is in the new `run/fan-out-items.ts`; the pool is unchanged. A record is reused only while the hash of its item still matches.
    - With checkpoints on, a node retry and a resume of a failed run now also reuse finished items. `checkpointItems: false` keeps the old behaviour.
    - Review found four defects, all fixed: a size failure left no room for its own failure record; the adapter's own output limit was ignored; a changed item routed to a workflow node returned the old child's output; the record overhead was not documented.
    - Tests: `fan-out-policy.test.ts`; all 293 workflow tests passed.

- [x] Task 8: Speculative attempts in worktrees, chosen by code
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
  - Notes (executed 2026-12-24)
    - `speculate({ attempts, node, check, select?, merge?, keepFailed?, maxConcurrency? })` in `workflows/src/nodes/speculate.ts`. The check and the choice are host code; no model picks (owner decision 2).
    - The number of attempts is capped by the workflow's `limits.maxFanOut`, not by a fixed 8: the host's value is the cap.
    - Finished attempts, the choice and the merge commit are in the checkpoint. A resume runs only unfinished attempts and never picks again.
    - Attempt worktrees are removed after a cancel, a denial, an undo and a final failure, also those of nested runs. A run waits for a merge that has started, and `compensate` gets its commit.
    - Review found seven defects, all fixed. The most serious: worktrees of a nested `speculate` stayed behind, and a merge that landed after `timeoutMs` was never undone.
    - Tests: `speculate.test.ts`, one of them with the real coding workspace on a temporary git repository; the whole workflows directory passed (450).

- [x] Task 9: A shared scratchpad for delegate children and fan-out items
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
  - Notes (executed 2026-12-24)
    - Delegate side: opt-in `scratchpad` tool and `scratchpad` service, 256 keys, 64 KiB per value and 1 MiB in total by default, set by the host. With `persist` it is saved to the `checkpoints` service.
    - Workflow side: `ctx.scratchpad`, one scope per top-level run, shared by nodes, fan-out items, attempts, nested runs and the tool of agent nodes. Saved on suspend, restored on resume, dropped at any other end.
    - The scope id is `workflow:<tenant>/<account>/<user>/<workflow id>/<run id>`, not `workflow:<run id>`: two owners may use the same run id.
    - A failed or aborted run drops its scratchpad even when it can be resumed (README).
    - Tests: `scratchpad.test.ts` in both packages; the workflow tests use the real delegate package.

- [x] Task 10: Human-step deadlines and a pending query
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
  - Notes (executed 2026-12-24)
    - `humanGate.timeoutMs` is now the human deadline. Before, it was an attempt timeout that failed the run. `suspend` takes `timeoutMs` and `onTimeout: "fail" | "pass"`; only a gate can route.
    - A late `deny` stays a deny; a late `approve` becomes the timeout outcome.
    - `listPendingHumanSteps` and `expireHumanSteps` read one page per call and return `nextCursor`. `expireHumanSteps` also takes the workflow definitions, because a resume needs them. A row is listed only when its owner matches exactly.
    - Review finding, fixed: an approval of a nested step that arrived in time could be discarded when the child run read the clock again.
    - Tests: `human-deadlines.test.ts`.

- [x] Task 11: Cross-process cancel reads the stored request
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
  - Notes (executed 2026-12-24)
    - `cancelWorkflow` loads the run with its exact owner before it writes the request, and returns `{ requested, status }`. A live run checks the flag at every checkpoint write and on one timer (half the lease time), because a fresh run holds no lease and a long node writes nothing.
    - A `cancelled` checkpoint has schema version 3, so an older process refuses it instead of running its nodes again. All other checkpoints stay on version 2 unless they hold a compensation record.
    - The headless scheduler and the observability summary know the new status. `apps/prism-agent` needed no change.
    - Old bug fixed on the same path: an abort during a resume that denied a step stored the run as `aborted`, and the next resume ran the steps behind the denied one.

- [x] Task 12: Workflow versioning for in-flight runs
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
  - Notes (executed 2026-12-24)
    - A migration's output has an optional `to` revision, which defines chains. The migrated record is kept in memory, and the run's first write saves it, so a failure leaves the stored checkpoint unchanged.
    - Refused with `ERR_PRISM_WORKFLOW_MIGRATION`: dropping a node that is under way, renaming a started `workflow` or `fan_out` node, and changing between DAG and superstep execution. A record without a revision keeps the old refusal.
    - Review found four defects, all fixed: a new node on an unselected branch ran; dropping a finished superstep node lost the activation it had sent; a renamed suspended nested step could not be answered; a failed run's nodes that never started could not be dropped.
    - Two older superstep resume bugs in `run/main.ts` are fixed as well, because migrated runs depend on a correct ready set. Both were reproduced on the old source.
    - Tests: `workflow-migrations.test.ts`. The whole workflows suite passed (359).

- [x] Task 13: Saga compensation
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
  - Notes (executed 2026-12-24)
    - `compensate` is accepted on function, agent, workflow and fan-out nodes, an inline loop, and a loop body. Completion order is a new `completions` field in the checkpoint; a workflow without `compensate` stores nothing.
    - A compensation whose mark is saved never runs again. One that a crash interrupts runs again with the same `iterationId`, so it must be idempotent. This differs from the criterion "at most once": marking before the call could lose it.
    - A denied or cancelled result has `compensation`; a failed run throws, and the error carries it. After compensation started, a resume only finishes the remaining ones and never runs a node.
    - Finished items of a failed fan-out are not undone. The README says so and recommends `settle: "all"`.
    - Review found five defects, all fixed. Among them: an aborted resume could lose the compensation, and steps of a nested run without checkpoints were never undone.
    - Tests: `cross-process-cancel.test.ts`, `compensation.test.ts`; the whole workflows suite passed (405).

- [x] Task 14: Driver run sweep — a pidfile per run and a startup sweep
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
  - Notes (executed 2026-12-24)
    - `run.pid` also records the scope (host name and pid namespace), the overlays with file hashes, and the exclude path. It is written before the overlay files, in the order record, exclude block, files.
    - The sweep removes a file only when its hash matches and its path is inside that run's own exclude block. It signals a group only when the leader is alive, leads the group, and its start time matches. A record from another pid namespace is always skipped.
    - Review found four defects, all fixed: a live host running as PID 1 lost its run directory after 24 h; an unreadable record counted as no record; a live run's identical file could be deleted; a host killed between creating and filling a file left an empty one.
    - The macOS path was not run.

- [x] Task 15: `@arnilo/prism-extensions/schedules` — schedules and triggers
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
  - Notes (executed 2026-12-24)
    - Targets are registered through a new service, `workflows.targets`, because the `workflows` service had no registry. A job target is a starter function the host writes.
    - One lease row per schedule, not one per tick: a row per tick would never be deleted. The key includes a digest of the target's owner, because the stores refuse a key another owner used.
    - Cron expressions go through `Bun.cron.parse`, with exactly five fields and UTC by default. A timer waits at most 10 seconds at a time, so a sleeping machine does not lose a later tick.
    - The README says when to use this package and when to use the durable `createScheduler` in `packages/hosts/headless`.
    - Review found three defects, all fixed: a new target owner stopped the schedule for good, a sleep lost the next tick, and the README said process where the rule is per agent.
    - Tests: 20 in the package.

- [x] Task 16: Model router — session-sticky choice, a quality tier, and half-open probe events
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
  - Notes (executed 2026-12-24)
    - Config is `select: "tier"`, candidate `tier`, and `sticky`. The probe event is an extra `router.decision` with `probe: true` and `outcome`, sent when the attempt settles. `prism.router.probe` counts it, also without a tracer.
    - Defect found in the old code and fixed: the last candidate fell back to the router's default list, so a package's own model call could move to another model.
    - Review finding (high), fixed: a provider `error` event with no fallback left settled as `early_close`, so the circuit never opened and a sticky session stayed on the failing model.

- [x] Task 17: Examples and the reference host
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
  - Notes (executed 2026-12-24)
    - `examples/long-task-limits.ts` and `examples/workflow-saga.ts`, both offline and on public imports only. Each asserts what it shows and exits non-zero otherwise. Both exit 0.
    - The stuck hook is a `model.request` transform, not an observer: nobody waits for an observer, so it would not show the limit.
    - Both are in `EXECUTED_EXAMPLES` and `scripts/e2e-coverage.json`. The gate test `examples_demos_run_to_completion_and_emit_no_secret` is still red: 27 old type errors in other examples stop it before any demo runs.
    - Reference host: `prism-agent.schema.json` regenerated for the router's `tier` and `sticky`.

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

### Results (2026-12-24)

Every suite was compared with a copy of the tree taken before the plan. No failure is new. The tree was already red from earlier work, so several listed commands cannot pass yet.

- Passed: the six named kernel test files (161), Postgres 17 (274 of 274), `@arnilo/prism-agent` (135), `@arnilo/prism-ai` (412), the workflows tests (450), the host-builder tests (102), `host-builder-index --check`, and both examples run directly.
- `bun run build:core` and `bun run typecheck`: red as before. The same 10 type errors (`store-sqlite`) in the kernel build, 19 in extensions and 27 in examples; hosts, tools and the agent have none.
- Kernel suite: 3,229 pass, 10 fail. Eight fail in the copy with the same message. `manifest_load_time_with_shared_tree` failed under load and passes alone. `examples_demos_run_to_completion_and_emit_no_secret` stops at the 27 old type errors, so the gate has not run the two new examples.
- Extensions: 2,445 pass, 4 fail. Hosts: 1,927 pass, 5 fail. All are time limits on a loaded machine, except `retired_map_is_current`, which passes after the final regeneration. `detectors_scan_linear_time` also fails alone; `guardrail-packs` is unchanged by this plan.
- Tools: 2 fail; knowledge: 1; memory: 4. All fail in the copy too.
- `bun run test` was run suite by suite, not as one command. `scripts/` tests: the same failures as in the copy, less one (this plan added the missing `prism-hosts ./kit` coverage row).
- `bun scripts/release.mjs gate`: blocked before its checks by missing evidence (Anthropic and Bedrock coverage, Postgres evidence), as before. The API diff was run on its own: the kernel and extensions baselines are regenerated and hold only rows of this plan; no export was removed; hosts is unchanged.
- Budgets already over their ceilings grew and were not raised: kernel exports 2,021 to 2,063 (ceiling 1,907), extensions exports 2,303 to 2,435 (1,595), root package 1.88 to 1.92 MB packed. The number of functions over the complexity limit did not grow.

## Compromises Made

- **Bound the remaining waits of an aborted run** (P2): Session store and ledger writes, `resourceLoader`, a tool's `validate`, `describeModel`, custom compaction triggers, `catalogCost`, a stored-result read during a replay, and a custom loop that ignores `run.signal` can still hold a run after an abort. A host whose store hangs still has a run that does not end. A handler or provider that lost its race keeps running; only its result is dropped.
- **Shorten what an aborted run waits for** (P3): Recording hooks share one second after the abort, and those that start later share one more. `putToolResult` gets half a second. An aborted run can take about two seconds when a handler hangs. A call whose own recording handler hangs gets the abort error although its tool ran.
- **Give stored tool results an off switch** (P3): The 512 KiB default cap is on for every host (owner decision 1). Storing the full result can only be made ineffective with `ceilings.storedToolResultBytes: 1`, which emits `tool.result_offload_failed` for each cut. A stored result is the redacted output before `tool.result` handlers. MCP results and extracted documents over 512 KiB are cut by default. A handler that removes content by tool name must also handle `read_tool_result`.
- **Read a stored result without loading it whole** (P3): Each `read_tool_result` page reads, parses and redacts the whole stored result. An archive or a retention delete holds a session and its stored results in memory. Paging through a result near 32 MiB is slow and costs memory for each page.
- **Undo the finished items of a failed fan-out** (P2): `compensate` does not run for the items of a `fanOut` that fails, and child runs of its items or of a loop body are not ended with the parent. Items with side effects need `settle: "all"` (README), or they stay done.
- **Make workflow compensation at most once** (P3): A compensation that a crash interrupts runs again with the same `iterationId`. A step that finishes after its `timeoutMs` counts as not completed and is not undone. `compensate` functions must be idempotent (README).
- **Tighten the clean-up of speculative attempts** (P3): `speculate` removes attempt worktrees best effort and reports no failure. A process killed between creating a worktree and recording it leaves one behind. `items()` and `route()` of an unfinished fan-out are called once more when a run ends, to find its child runs. A run waits for a merge that has started. Worktrees can be left on disk without a note, and a run can end later than its `timeoutMs`.
- **Keep a scratchpad through a crash** (P3): A persisted delegate scratchpad is saved only when the root session closes, a workflow scratchpad only on suspend. A failed run drops it. A crash loses the notes. A failed run that is resumed starts with an empty scratchpad.
- **Find every vendor process the driver sweep should stop** (P3): The sweep skips a process group whose leader has exited, a vendor whose host died before `trackVendor`, and records of another host name or pid namespace. The macOS path was not run. Tools left by a vendor can keep running, and a restarted container keeps old run directories (docs/drivers.md names the manual clean-up).
- **Start each schedule tick once across owners and clocks** (P3): `schedules` has one lease per schedule and target owner, replays no missed tick, and needs clocks within 25 seconds of each other. Agents that register a target with different owners, for example in a rolling deploy, each start the tick.
- **Rebaseline the export and size budgets** (P2): This plan added 42 kernel and 132 extensions exports to budgets that were already over their ceilings; `scripts/budgets.json` was not raised. The budget gate cannot show new growth until an owner sets new ceilings.

Recorded in plans/backlog.md.

## Further Actions

- **Decide between the two schedulers** (P2): Decide whether `@arnilo/prism-extensions/schedules` (plan decision 3) and the durable `createScheduler` of `@arnilo/prism-hosts/headless` both stay. They overlap. The review found the second one only after the plan had named the first. Their READMEs say when to use which.
- **Decide whether a context overflow counts against a circuit** (P2): In the model router, a thrown context overflow, or one reported while a fallback remains, counts as a provider failure. One long session can open the circuit of a healthy model for everybody. The behavior is older than plan 276.
- **Check `cost-latency` routing in the package config** (P2): The schema refuses `cost` on a candidate, so the policy probably ranks nothing when it is set by config. After a pick, candidates listed before it are skipped on failure. The policy may not work, and a request can have no fallback. The behavior is older than plan 276.
- **Clamp `maxToolTimeMs` to the longest timer** (P3): A `limits.maxToolTimeMs` above about 24.8 days fires at once in `src/tools.ts`. Clamp it, as `maxHookTimeMs` does. A host that sets a very long limit gets an immediate timeout.
- **Store the full result of a resumed child run** (P3): A nested child that settles on resume is cut without a stored copy. Offload it as the direct path does. The model cannot read the rest of that result.
- **Cap results answered to a vendor through `run.ask()`** (P3): A `{ respond }` decision returned to an external agent is not capped. It never reaches the transcript, but a very large one still goes to the vendor.
- **Say why a plain agent node could not get its worktree back** (P3): On resume, an `agentNode` reports every rebind error, `workspace_limit` included, as `worktree_lost`. Tell them apart as `speculate` does. The host is told that work is gone when only a limit is reached.
- **Give packages a redaction call and a session-deleted hook** (P3): Add both to `PackageAPI`, with an agent identity that is stable over a reload. The scratchpad cannot save values written through its service without them, and a deleted session keeps its scratchpad record until the host calls `drop`.
- **Move two old literal limits into constants** (P3): `bytes ?? 4` in `workflows/src/checkpoint-core.ts` and `workflows/src/run/checkpoint.ts`. The limits inventory reports them. They are older than plan 276.

Recorded in plans/backlog.md.
