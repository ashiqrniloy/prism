# Phase 20 Part I — workflows and model router: one-shot resumes, nested runs per visit, child state deltas, durable command runs, aborts that are not failures, and request caps that are not budgets

## Objectives

- Stop an approved resume from being replayed. `state.resume` is never cleared once the node it released has used it, and later resumes reload it from the checkpoint, so every later visit of that node passes as approved (`ext-orchestration W2`).
- Give a `workflowNode` a new child run on each visit. The child run id is `<runId>~<nodeId>` on every visit, so with checkpoints on, a revisit loads the first visit's finished child and returns its result (`ext-orchestration W3`).
- Stop a finished nested workflow from overwriting the parent state. A `workflowNode` without `scope` writes the child's whole final state with `mode: "replace"`, dropping updates a sibling made while the child ran (`ext-orchestration W4`).
- Make `workflowCommand` runs durable when the host loads a store package. The README says checkpoints resolve through `prism`; only `resumeWorkflow` and the job driver do that (`ext-orchestration W5`).
- Stop the model router from counting a user abort or an early stream close as a provider failure, which opens the circuit after three cancelled turns (`ext-orchestration R1`).
- Stop the model router from turning a per-request token cap into a 24-hour cumulative budget when no window budget is configured (`ext-orchestration R2`).

## Expected Outcome

- In `build → review (humanGate) → verify (gate, fails → build) → ship`, approving review #1 does not approve review #2: the run suspends again at review after the second build.
- A `workflowNode` in a cycle runs its child once per visit, with or without checkpoints, and a suspended child on any visit resumes on that visit's run id.
- A sibling's state update made while a nested workflow runs is still in the parent state after the child finishes.
- A `workflowCommand` run on an agent with a `checkpoints` service writes checkpoints, a `humanGate` without a UI suspends durably, and the run resumes with `resumeWorkflow(def, runId, { prism })`.
- Three cancelled turns leave the circuit closed; a provider error still counts.
- With no `budgets` configured, a model whose `limits.maxOutputTokens` is 1,000 serves any number of 500-token turns.

This plan implements roadmap **Phase 20 Part I** (entry written by plan 241 Task 2; Phase 20 does not exist in `roadmap.md` until that task lands). It ships in 0.15.0. It changes behavior inside two packages (`@arnilo/prism-extensions/workflows`, `@arnilo/prism-extensions/model-router`) and adds no kernel contract, package, or package move, so **there is no phase review task**. Dependency: plan **241** must be in the tree before Tasks 1–4. Its `ext-orchestration W1` task rewrites the resume ready-set computation in `packages/extensions/workflows/src/run/main.ts:399-418`, and Tasks 1–4 edit `run/main.ts` (`resumeUnleased`, `runWorkflow`) and `run/node-execution.ts` in the same areas. Tasks 5–6 have no dependency. No version bump or publish (plan 252 holds the 0.15.0 release). The review's probes are in a git-ignored folder, so every scenario is restated below and each task turns its probe into a named test first. The remaining orchestration findings (`ext-orchestration` R3, W6–W12, D1, D2, A1, S3–S5, P1–P4) are in plans 260 and 276.

Cost knobs: Task 4 turns on checkpoint writes for `workflowCommand` runs on agents that load a store package: two or three checkpoint writes per node (start, finish, superstep barrier), each the size of the run's state, outputs, and history. An agent without a `checkpoints` service writes nothing, as today.

## Tasks

- [x] Task 1: A resume releases its node once
  - Acceptance Criteria:
    - Functional:
      - Precondition: plan 241's `ext-orchestration W1` task is in the tree.
      - `state.resume` and `state.resumeInput` are cleared when the node the resume released (`suspensionOwner(...).nodeId`) settles: succeeded, failed, denied, or suspended again. The next checkpoint write then carries no `resume`.
      - `resumeUnleased` takes `record.value.resume` only when that node has not settled yet (the process died after the resume but before the node finished). Today it always reloads it (`run/main.ts:473-475`).
      - `createContext` (`run/node-execution.ts:361-364`) passes `ctx.resume` only while the resume is unconsumed, so `executeHumanGate` (`nodes/gate.ts:89`), a nested `workflowNode` (`node-execution.ts:594-625`), and an agent node's `resumeChild` (`nodes/agent-node.ts:144-146`, `:212`) see an approval only on the visit it was given for. An agent node revisited after an approval opens a fresh `session.run` instead of replaying old decisions to `session.resume`.
      - The run result's `resume` field and the `workflow_resumed` event still report the resume record of the current `resumeWorkflow` call.
      - Scenario, probe `p2b.ts`: nodes `build` (function, `activation: "any"`), `review` (`humanGate`, `onFail: "build"`), `verify` (gate: fails on its first check, passes on its second, `onFail: "build"`), `ship`; edges `build→review`, `review→build`, `review→verify`, `verify→build`, `verify→ship`; memory checkpoints. The first run suspends at `review`. `resumeWorkflow(..., { decision: "approve", input: true })` runs `review` (passes), `verify` (fails), `build` again, and then suspends at `review` again with `ship` not run. Today it ends `ran: build,build,SHIP` with no pending suspension.
    - Performance: No extra checkpoint writes; one fewer field in later checkpoints.
    - Code Quality: One "resume consumed" point, in the node-settle path that already clears owned suspensions; no new checkpoint field.
    - Security: An approval covers exactly the visit it was given for; a later visit asks again.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/main.ts:248-520` (`resumeUnleased`; `resume`/`resumeInput` at `:473-475`)
      - `packages/extensions/workflows/src/run/node-execution.ts:198-249` (suspension and success paths), `:255-316` (`onNodeSucceeded`), `:344-366` (`createContext`), `:586-627` (nested resume)
      - `packages/extensions/workflows/src/nodes/gate.ts:80-111`, `nodes/agent-node.ts:144-146`, `:205-225`
      - `packages/extensions/workflows/src/run/checkpoint.ts:120-135` (`resume: state.resume` is persisted), `run/scheduler.ts:106-115` and `run/superstep.ts:79-88` (`workflow_resumed`), `run/superstep.ts:307` (result `resume`)
      - `packages/extensions/workflows/README.md` (suspend and resume section)
    - Options Considered:
      - Add a persisted `resumeConsumed` flag — rejected: it changes the checkpoint shape for a state that clearing already expresses.
      - Clear `state.resume` as soon as `createContext` hands it out — rejected: a node that fails and retries inside the same visit (`retries`) must see the approval on each attempt.
    - Chosen Approach:
      - Clear on settle of the owning node, and do not reload a consumed record.
    - API Notes and Examples:
      ```ts
      const first = await runWorkflow(wf, {}, { checkpoints, runId: "run1" });               // suspended at review
      const second = await resumeWorkflow(wf, "run1", { checkpoints, resume: { decision: "approve", input: true, expectedVersion: first.version } });
      // second.status === "suspended", Object.keys(second.suspensions) === ["review"]
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/main.ts`, `run/node-execution.ts`, `run/superstep.ts`, `run/scheduler.ts` (the result/event reporting reads the in-memory `SchedulerState.resumed`)
      - `packages/extensions/workflows/src/__tests__/resume-once.test.ts`: new
      - `packages/extensions/workflows/README.md`: an approval covers one visit of the node
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration W2`; probe `probes/ext-orchestration/p2b.ts`; plan 241 (`ext-orchestration W1`)
  - Test Cases to Write:
    - `approved_resume_is_not_replayed_on_revisit` (probe p2b): fails on today's code, which runs `SHIP` with no second suspension.
    - `approved_resume_survives_retry_within_one_visit`: a released function node with `retries: 1` that throws once still sees `ctx.resume` on its second attempt.
    - `crash_after_resume_before_settle_keeps_resume`: a checkpoint saved with the node `running` and a `resume` record resumes without input and the node still sees the approval.
    - `consumed_resume_in_an_old_checkpoint_is_not_reloaded`: a checkpoint written before the fix (owner node already settled, `resume` still saved) does not replay the approval.
    - `agent_node_revisit_runs_fresh_after_approval`: an agent node approved via `resumeChild` and revisited in a cycle calls `session.run`, not `session.resume`.
    - Existing `human-gate.test.ts`, `suspensions.test.ts`, `kill-resume.test.ts`, `cyclic-durability.test.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — resume semantics on revisits
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - What changed: `SchedulerState.resume` is now the live, unused approval; new in-memory `SchedulerState.resumed` holds the record this `resumeWorkflow` call applied and feeds the result's `resume` and the `workflow_resumed` event (`run/scheduler.ts`, `run/superstep.ts`). `consumeResume(state, nodeId)` in `run/node-execution.ts` clears `resume`/`resumeInput` when the owning node settles: in `onNodeSucceeded`, on the final failure (after retries), and on the suspension path next to `clearOwnedSuspensions`. An abort does not consume it (the node is retried on resume). A deny starts with no live resume (the node is set `denied` at resume time). `resumeUnleased` reloads `record.value.resume` only when it is an approval and its owner's saved status is `ready`, `running` or `aborted`; this also covers checkpoints written before the fix, which still carry a consumed record. No checkpoint field was added; `resume` drops out of checkpoints once consumed.
    - `createContext` needed no change: it reads `state.resume`, which is now cleared on settle, so `executeHumanGate`, the nested `workflowNode` resume and `resumeChild` see an approval only on its visit.
    - Finding: `agent_node_revisit_runs_fresh_after_approval` already passed on the old code, because `executeAgentNode` resets `nodeState.resumeSession` after its first use, so a revisit never reopened the session for `session.resume`. The test stays as a guard. `approved_resume_survives_retry_within_one_visit` also passed before (it guards the chosen clear-on-settle point). The p2b, crash and legacy tests failed before the fix.
    - Checks: `bun test src` in `packages/extensions/workflows` (226 pass, including 5 new in `resume-once.test.ts`), `apps/prism-agent` `workflow.test.ts` (5 pass), `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on the touched files. No export moved, so no baseline change; no retired name.

- [x] Task 2: A nested workflow gets a child run per visit
  - Acceptance Criteria:
    - Functional:
      - One helper `childRunId(runId, nodeId, visit)` builds every nested run id. `visit` is the top-level node's `iteration` in superstep mode (`onNodeSucceeded` increments it per success, `run/node-execution.ts:274-292`), plus the loop iteration when the `workflowNode` is a loop body. Visit 0 with no loop keeps today's id `<runId>~<encoded nodeId>`, so checkpoints written before this change resume unchanged; later visits append `@<visit>`.
      - The `workflow` case of `executeNode` (`node-execution.ts:566-643`) and the deny path in `resumeUnleased` (`run/main.ts:502-530`, which today rebuilds `<runId>~<nodeId>`) both use the helper. The deny path takes the visit from the saved node state.
      - A fan-out item of kind `workflow` keeps its item suffix (`<node>[<index>]`) and also gets the visit, so a fan-out node revisited in a cycle does not reuse its items' children.
      - Scenario, probe `p2.ts` P3: `sub` (`workflowNode` over a one-node child that increments a counter, `activation: "any"`) → `gate` (fails twice, then passes, back edge to `sub`) → `end`. Without checkpoints the child runs 3 times; with memory checkpoints it also runs 3 times (today once, and visits 2 and 3 return visit 1's output).
      - A child suspended on visit k ≥ 1 resumes on visit k's run id after a parent `resumeWorkflow`.
      - The loop-node case is checked, not changed: the executor runs the W3 fixture with a `loop` node in the cycle (`node-execution.ts:528-530` returns the last done iteration when the counts match) and records in the task note whether a revisit replays; a replay there goes to Further Actions.
    - Performance: Unchanged; one checkpoint record per visit instead of one per node, bounded by `maxSupersteps`.
    - Code Quality: One id helper; no string building elsewhere.
    - Security: n/a — run ids are internal; ownership checks on load are unchanged.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/node-execution.ts:473-510` (fan-out item ids), `:524-563` (loop bodies), `:566-643` (`workflow` case), `:255-316`
      - `packages/extensions/workflows/src/run/main.ts:502-530`
      - `packages/extensions/workflows/src/checkpoints.ts` (adapter load by `workflowId`/`runId`)
    - Options Considered:
      - Change every child id to include the visit — rejected: a parent suspended on visit 0 before the upgrade would look for its child under a new id and start a fresh child.
      - Delete the child checkpoint when the child succeeds — rejected: it removes the audit trail of the nested run and does not cover a revisit whose child is still suspended.
    - Chosen Approach:
      - A visit-aware id that leaves visit 0 unchanged.
    - API Notes and Examples:
      ```ts
      childRunId("run1", "sub", 0); // "run1~sub"
      childRunId("run1", "sub", 2); // "run1~sub@2"
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/node-execution.ts`, `run/main.ts`, `util.ts` (helper; tentative location)
      - `packages/extensions/workflows/src/__tests__/nested-visits.test.ts`: new
      - `packages/extensions/workflows/README.md`: nested run ids per visit
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration W3`; probe `probes/ext-orchestration/p2.ts` (P3)
  - Test Cases to Write:
    - `nested_workflow_reruns_on_each_visit_with_checkpoints` (probe P3): fails on today's fixed id.
    - `nested_workflow_suspended_on_later_visit_resumes_on_that_visit`.
    - `nested_workflow_first_visit_id_unchanged`: a checkpoint fixture written with `run1~sub` resumes its suspended child.
    - `nested_deny_path_targets_the_visits_child`.
    - `fan_out_workflow_items_get_visit_ids`.
    - Existing `composition-replay.test.ts`, `cyclic-execution.test.ts`, `scoped-state.test.ts` pass.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — nested runs and their checkpoint ids
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

  - Notes (executed 2026-12-08):
    - What changed: `childRunId(runId, nodeId, visit)` in `util.ts` (internal, not exported from the package) builds every nested run id: `<runId>~<encoded nodeId>` for visit 0, `…@<visit>` after (`@` is always percent-encoded inside a node id, so no collision). The `workflow` case of `executeNode` takes the visit from `nodeVisit(state, ctx)` in `run/node-execution.ts`: the top-level node's `iteration` (advanced per success in superstep mode; a suspension or abort leaves it, so a resumed or crashed visit finds its own child; DAG runs stay 0), or, for a fan-out item, the fan-out node's visit, recorded per item context in a module `WeakMap` (an item id `<node>[<i>]` is not in `state.nodes`). The deny path in `resumeUnleased` (`run/main.ts`) takes the visit from the saved `record.value.nodes[owner].iteration`.
    - Approach change: the "plus the loop iteration when the `workflowNode` is a loop body" criterion does not apply: a loop `body` is `WorkflowLoopBodyDefinition` (a function sub-step by type), so a nested workflow cannot be a loop body; no loop branch was added.
    - Loop-node check (W3 fixture with a `loop` node in the cycle, `loop_node_revisit_in_a_cycle_replays_its_last_output`): a revisited loop whose last iteration is `done` returns that output without running its body, with or without checkpoints (3 visits, body runs once). This is the `node-execution.ts` loop-case early return (`lastIteration.done && firstIteration === iterations.length`), not the child id; the test pins today's behavior and the fix goes to Further Actions.
    - Tests: `src/__tests__/nested-visits.test.ts` (6). With the visit suffix disabled, the P3, later-visit resume, deny and fan-out tests fail; `nested_workflow_first_visit_id_unchanged` passes either way (guard).
    - Compatibility: a parent suspended before the change on visit k ≥ 1 of a cycle looks for its child under `…@k` and starts a fresh child; on old code that visit had loaded visit 0's record, so no correct pre-fix state is lost.
    - Checks: `bun test src` in `packages/extensions/workflows` (232 pass), `apps/prism-agent` `workflow.test.ts` (5 pass), `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on touched files. No export moved, no baseline change, no retired name.

- [x] Task 3: A finished nested workflow merges its changes into the parent state
  - Acceptance Criteria:
    - Functional:
      - For a `workflowNode` without `scope`, the parent applies the child's delta instead of `updateState(result.state, { mode: "replace" })` (`run/node-execution.ts:638-642`). The delta is computed between the child's starting state and `result.state`, by top-level key: a key whose value changed (canonical JSON comparison) or was added is set; a key the child removed is removed; every other key of the parent's current state is kept.
      - The child's starting state is `childOptions.initialState` for a fresh child, and the child checkpoint's `stateHistory["0"]` for a resumed child (the record already loaded at `:586-593`). When neither is available the parent state at the node's start is used, and the README says so.
      - When the child and a sibling both changed one key, the child's value wins (it finished later). The README states this.
      - The delta is applied inside the state chain as one state version, through an internal helper next to `updateWorkflowState` (`run/validation.ts:43-71`), so it computes against the current parent state. `maxStateBytes`, `maxStateHistory`, `validateState`, and the redactor apply as for any update.
      - `scope` keeps today's behavior (`{ [scope]: result.state }`, merge).
      - Scenario, probe `p2.ts` P4: `sub` (a child that waits 50 ms, then writes `{ child: 1 }`) and `sibling` (waits 10 ms, then writes `{ sibling: "important" }`) run in parallel with no edges and `state.initial: {}`. The final state is `{ "child": 1, "sibling": "important" }` (today `{ "child": 1 }`).
    - Performance: One extra shallow comparison over the child's top-level keys.
    - Code Quality: The public `WorkflowStateUpdateOptions` is unchanged; the delta helper is internal.
    - Security: n/a — no trust boundary; state bounds and redaction still apply.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/run/node-execution.ts:566-643`, `run/validation.ts:43-71`, `run/checkpoint.ts:205-213` (`parseStateHistory` keeps version 0), `types.ts:80-82`, `:105`
      - `packages/extensions/workflows/README.md` (nested workflows, `scope`)
    - Options Considered:
      - Require `scope` on every `workflowNode` — rejected: it breaks every definition that relies on a shared state today, and the review's fix allows either.
      - Deep merge of nested objects — rejected: a child that replaces an object would not be able to remove a nested key; top-level keys match how `merge` mode already works.
    - Chosen Approach:
      - A top-level delta against the child's own starting point, applied atomically.
    - API Notes and Examples:
      ```ts
      // parent before: { a: 1 }; child starts from { a: 1 }, ends { a: 1, child: 1 }; sibling wrote { sibling: "important" } meanwhile
      // parent after:  { a: 1, sibling: "important", child: 1 }
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/node-execution.ts`, `run/validation.ts`
      - `packages/extensions/workflows/src/__tests__/scoped-state.test.ts`: add the cases
      - `packages/extensions/workflows/README.md`: how a nested run's state reaches the parent
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration W4`; probe `probes/ext-orchestration/p2.ts` (P4)
  - Test Cases to Write:
    - `nested_workflow_keeps_sibling_state_updates` (probe P4): fails on today's `replace`.
    - `nested_workflow_removed_key_is_removed`.
    - `nested_workflow_conflicting_key_child_wins`.
    - `resumed_nested_workflow_delta_uses_child_initial_state`.
    - `scoped_nested_workflow_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — how a nested run writes parent state
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - What changed: `run/validation.ts` gains internal `applyWorkflowStateDelta(state, base, final, options)`; it and `updateWorkflowState` share one `commitWorkflowState` path (state chain, redactor, `maxStateHistory`, `validateState`/`maxStateBytes`, history), so the delta is computed against the current parent state inside the chain as one version. Top-level keys compare by `stableStringify` (`util.ts`). The `workflow` case of `executeNode` calls it for a `workflowNode` without `scope`, with base `childOptions.initialState` for a fresh child and the loaded child record's `stateHistory["0"]` for a resumed one (falling back to `childOptions.initialState`, the parent state at the node's start). It writes through `state` directly, as `ctx.updateState` did; scoped nodes keep `{ [scope]: result.state }` merge. `WorkflowStateUpdateOptions` unchanged, nothing exported.
    - Tests: 5 new in `scoped-state.test.ts` (`nested workflow state delta`). With the old `replace` restored, the P4, removed-key, conflict and resume tests fail; with the resumed base switched to the current parent state, the resume test fails; `scoped_nested_workflow_unchanged` is a guard.
    - Checks: `bun test src` in `packages/extensions/workflows` (237 pass), `apps/prism-agent` `workflow.test.ts` (5 pass), `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on touched files. No export moved, no baseline change, no retired name.

- [x] Task 4: `workflowCommand` and `startWorkflow` runs use the store's checkpoints
  - Acceptance Criteria:
    - Functional:
      - `runWorkflow` resolves checkpoints as `options.checkpoints`, else, when `options.prism ?? options.parent?.prism` has a `checkpoints` service, `createWorkflowRuntime(prism).checkpoints`. The resolved adapter is put into the options object passed to the scheduler, so nested child runs load and save through the same adapter. Without the service nothing changes: no in-memory fallback is created for a fresh run.
      - `startWorkflow` (`parent-session.ts:67-90`) and `workflowCommand` (`command.ts:44-67`) need no change beyond passing `prism`, which they already do; the README sentence at `README.md:239` becomes true.
      - Scenario: an agent with `@arnilo/prism-extensions/store-sqlite` (which provides `checkpoints`, `store-sqlite/src/index.ts:106`) registers `workflowCommand(prism, "review", () => def)` where `def` has a `humanGate` and the agent has no UI. Running the command returns `{ status: "suspended", workflowRunId }` (today it fails with `ERR_PRISM_WORKFLOW_SUSPEND` "Durable workflow suspension requires checkpoints", `run/node-execution.ts:203`). A new agent on the same file resumes it with `resumeWorkflow(def, workflowRunId, { prism, resume: { decision: "approve", input: true, expectedVersion } })`.
      - Reference host: `apps/prism-agent/src/host/orchestrator.ts` loads `sqlitePackage` and registers the `build` command, so its runs become durable. Its suites stay green. The executor measures the largest `build` checkpoint in the host's tests. If any exceeds `DEFAULT_MAX_CHECKPOINT_BYTES` (1 MiB, `limits.ts:16`) the run would now fail where it used to run without checkpoints; in that case the checkpoint-size part of `ext-orchestration W6` (check the projected checkpoint size before marking a node succeeded) is pulled into this task under the enabling rule, and the task note says so.
    - Performance: Two or three checkpoint writes per node for command runs on agents with a store (the cost stated in the header and the README); none without a store.
    - Code Quality: One resolution point in `runWorkflow`, the same rule `resumeWorkflow` (`run/main.ts:205-210`) and the job driver (`job.ts:387-391`) use, except for the in-memory fallback.
    - Security: Checkpoints are written with the run's `ownership` and `redactor`, as for any durable run.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/workflows/src/command.ts:25-70`, `parent-session.ts:43-90`, `run/main.ts:107-190` (`runWorkflow`), `:198-246` (`resumeWorkflow` resolution), `services.ts:16-47` (`createWorkflowRuntime`), `index.ts:257-262` (the "not durable" status note), `job.ts:387-391`
      - `packages/extensions/workflows/README.md:225-239`
      - `apps/prism-agent/src/host/orchestrator.ts:21-60`, `apps/prism-agent/src/__tests__/workflow.test.ts`
    - Options Considered:
      - Resolve only in `startWorkflow` (the review's fix) — rejected: a host calling `runWorkflow(def, input, { prism })` has the same gap, and one resolution point is simpler.
      - Fall back to in-memory checkpoints for every run with `prism` — rejected: each `createWorkflowRuntime` call makes its own memory adapter (`services.ts:31-43`), so a later `resumeWorkflow` would not find the run, and memory would grow per run.
    - Chosen Approach:
      - Use the store's checkpoints when a store provides them; otherwise behave as today.
    - API Notes and Examples:
      ```ts
      packages: [sqliteStore({ path: storePath }), workflows, definePackage({ name: "host", version: "0.0.0", requires: { api: 2 },
        setup: (prism) => prism.commands.register(workflowCommand(prism, "review", () => def)) })]
      ```
    - Files to Create/Edit:
      - `packages/extensions/workflows/src/run/main.ts`
      - `packages/extensions/workflows/src/__tests__/command.test.ts`: the durable cases
      - `packages/extensions/workflows/README.md`: commands section, the checkpoint cost
      - `apps/prism-agent/src/__tests__/workflow.test.ts`: only if a test asserted a non-durable command run (tentative)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration W5`; `ext-orchestration W6` (conditional, see criteria)
  - Test Cases to Write:
    - `workflow_command_uses_store_checkpoints`: the scenario above with the SQLite store; fails on today's code with the `ERR_PRISM_WORKFLOW_SUSPEND` error.
    - `workflow_command_run_resumes_in_new_agent`.
    - `run_workflow_with_prism_and_no_store_writes_no_checkpoints`.
    - `nested_child_of_command_run_uses_same_adapter`.
    - `bun run --filter @arnilo/prism-agent test` stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — durability of command runs
    - Docs pages to create/edit:
      - `packages/extensions/workflows/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - What changed: new internal `storeCheckpoints(prism)` in `services.ts` (not exported from the package) returns `createWorkflowCheckpoints({ store })` over the `checkpoints` service, or `undefined` when no package provides it; unlike `createWorkflowRuntime(...).checkpoints` it never falls back to memory. `runWorkflow` (`run/main.ts`) resolves `options.checkpoints ?? storeCheckpoints(options.prism ?? options.parent?.prism)` and puts the adapter into the options it hands the scheduler, so nested children save and load through it. `startWorkflow` and `workflowCommand` unchanged.
    - Tests: 4 new in `command.test.ts` (`workflowCommand with a store`): `workflow_command_uses_store_checkpoints`, `workflow_command_run_resumes_in_new_agent` (second agent on the same SQLite file, `resumeWorkflow(def, id, { prism, resume })`), `nested_child_of_command_run_uses_same_adapter` (child record at `<runId>~sub`, suspended), `run_workflow_with_prism_and_no_store_writes_no_checkpoints` (no service: the `ERR_PRISM_WORKFLOW_SUSPEND` failure stays). With the resolution removed the first three fail; the fourth is a guard. A `humanGate` needs a back edge to its predecessor (`gateFailTargets`), so the test fixture is `build (activation: any) → review → ship` with `review → build`.
    - Reference host: `bun run --filter @arnilo/prism-agent test` green (81 pass, 1 skip); its `build` runs now write checkpoints. Largest `prism-agent.build` checkpoint in the suite, measured with a temporary size probe on the save path (reverted): 3,320 bytes, far under `DEFAULT_MAX_CHECKPOINT_BYTES` (1 MiB), so the W6 checkpoint-size check was not pulled in.
    - Checks: `bun test src` in `packages/extensions/workflows` (241 pass), `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on touched files. No export moved, no baseline change, no retired name.

- [x] Task 5: Model router — a cancelled or abandoned turn is not a provider failure
  - Acceptance Criteria:
    - Functional:
      - `settle("abort")` and `settle("early_close")` (`model-router/src/around.ts:148-161`, called at `:341` and `:351`) record no circuit outcome and no latency sample. `settle("error")` and `settle("success")` record as today.
      - An abort is a request signal the caller aborted (`streamAborted`, or the error is `request.signal.reason`); a provider's own timeout arrives as an error from the transport (`src/provider-kit/transport.ts:176-190`) and still counts as a failure.
      - A half-open probe whose call is aborted keeps its probe token until it expires after `coolDownMs` (`router/state.ts:338-341`); the next call after that is admitted as a new probe. The README states this.
      - Budget handling on abort is unchanged: a reservation with no output is released, one with output is charged.
      - Scenario, probe `p4.ts` B: `circuit` with the default threshold of three; three turns on one model are each aborted by the caller before any output; the fourth turn runs (today it fails `circuit open: p/m` for 30 s, or falls through to another model).
    - Performance: Removes one state write per aborted turn.
    - Code Quality: The outcome mapping is one table in `settle`; `around.ts`'s generator is not restructured here (plan 260).
    - Security: A user cannot open a circuit, or move traffic to a fallback model, by cancelling turns.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/around.ts:82-367`
      - `packages/extensions/model-router/src/router/router.ts:529-549` (`recordOutcome`), `router/state.ts:330-385` (`admitCircuit`, `recordCircuitOutcome`, probe token)
      - `packages/extensions/model-router/README.md:39`, `:49`
    - Options Considered:
      - Add a neutral outcome to `recordOutcome` that releases a probe token — rejected: it changes the `ModelRouterStateStore` interface that durable state stores implement, for a probe that expires on its own after `coolDownMs`.
      - Count an abort only after output began — rejected: a cancelled turn says nothing about the provider at any point.
    - Chosen Approach:
      - No circuit outcome for abort and early close.
    - API Notes and Examples:
      ```ts
      import modelRouter from "@arnilo/prism-extensions/model-router";
      modelRouter({ candidates: ["mock/fast", "other/large"], circuit: { failureThreshold: 3, cooldownMs: 30_000 } }); // aborts no longer count toward the 3
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/around.ts`
      - `packages/extensions/model-router/src/__tests__/package.test.ts`: the cases below
      - `packages/extensions/model-router/README.md`: what counts as a failure
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration R1`; probe `probes/ext-orchestration/p4.ts` (B)
  - Test Cases to Write:
    - `router_user_aborts_do_not_open_circuit` (probe B): fails on today's code.
    - `router_early_close_does_not_count_as_failure`.
    - `router_provider_error_still_opens_circuit`: three provider errors open it; guards the failure path.
    - `router_aborted_reservation_without_output_is_released`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — circuit accounting
    - Docs pages to create/edit:
      - `packages/extensions/model-router/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - What changed: `settle` in `around.ts` maps the outcome through one table (`success` → true, `error` → false, `abort`/`early_close` → no record) and calls `router.recordOutcome` only for the first two, so an abort or early close writes no circuit outcome and no latency sample (`selection.observe` is fed from `recordOutcome`, so it skips them too). Budget release/charge on abort is unchanged. `ModelRouterStateStore` unchanged; an aborted half-open probe's token expires after `cooldownMs` (`claimCircuitProbe`).
    - Approach change (small): the abort test is "the caller's `request.signal` is aborted when the error arrives", not only `streamAborted` or `err === request.signal.reason`. A provider that rejects on the caller's abort with its own error (an `AbortError`, a wrapped reason) was settled as `error` and, before output, fell through to the next candidate. Now the `iterator.next()` catch and the call-time catch settle `abort` and rethrow without fallback when the caller's signal fired. A provider's own timeout (`provider-kit/transport.ts`) aborts its own controller, not `request.signal`, so it still counts as a failure.
    - Tests: 4 new in `src/__tests__/package.test.ts` (`model router circuit accounting`), driven through a package `ModelClient` with a stalling provider. With the old `around.ts`, `router_user_aborts_do_not_open_circuit` and `router_early_close_does_not_count_as_failure` fail; `router_provider_error_still_opens_circuit` and `router_aborted_reservation_without_output_is_released` are guards.
    - Checks: `bun test src` in `packages/extensions/model-router` (50 pass), `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on touched files (`--write` also sorted two pre-existing import orders in them). No export moved, no baseline change, no retired name.

- [x] Task 6: Model router — a per-request cap is checked per request, and only a configured window is a budget
  - Acceptance Criteria:
    - Functional:
      - In `assertBudget` (`router/router.ts:247-327`), a token reservation is made only when `budgets.maxTokens` is configured, and a cost reservation only when `budgets.maxCostUsd` is configured. The window capacity is always the configured budget; the request cap is never used as the capacity (today `maxTokens: windowMaxTokens ?? requestMaxTokens`, `:307`, and the same for cost at `:308`).
      - With a window budget configured, the reserved amount is the request cap, which `around.ts:103` takes from `extra.maxTokens` or else the candidate's `limits.maxOutputTokens`. The fallback stays for that use only: without an amount, a window budget falls back to read-then-compare admission (`:322-326`), which lets concurrent calls overshoot.
      - With no window budget, a request cap reserves nothing and records nothing against a window. A cap of 0 still denies (`:297-299`); a negative or non-finite cap still fails with `ERR_PRISM_MODEL_ROUTER_BUDGET`. `budgets.strict` is unchanged.
      - Scenario, probe `p4.ts` A: no `budgets`; a package side call (`origin.kind: "package"`) on a model with `limits: { maxOutputTokens: 1000 }`; each turn reports 500 total tokens. Turns 1, 2, and 3 all succeed (today turns 2 and 3 fail `model budget exhausted`, and the window is 24 hours by default).
      - The code comment at `:241-246` and `:303-306` describing "the 0.2.1 used >= cap denial" is replaced by the new rule.
    - Performance: Fewer state writes: no reservation per call when no budget is configured (usage is still recorded for `readBudget`, see the task note).
    - Code Quality: Token and cost dimensions follow one rule; no new option.
    - Security: Budgets still fail closed where configured; nothing about `strict` relaxes.
  - Approach:
    - Documentation Reviewed:
      - `packages/extensions/model-router/src/around.ts:96-109`
      - `packages/extensions/model-router/src/router/router.ts:236-327`, `:495-560` (`recordUsage`, `releaseBudget`)
      - `packages/extensions/model-router/src/router/__tests__/model-router.test.ts:85-110`, `:160-190`, `:510-530` (existing budget tests; each configures `budgets`)
      - `examples/model-router-aggregate-budgets.ts:215`, `:297` (configures `budgets`, unaffected)
      - `packages/extensions/model-router/README.md:37`
    - Options Considered:
      - Drop the `maxOutputTokens` fallback entirely (the review's fix) — rejected: under a configured window it is the reservation amount that keeps concurrent calls from overshooting; the defect is using a request cap as the window, which this task removes.
      - Keep cap-as-capacity but shorten the default window — rejected: a per-request cap is not a budget at any window length.
    - Chosen Approach:
      - Reserve only against configured windows; the request cap is the amount, never the capacity.
    - API Notes and Examples:
      ```ts
      createModelRouter({ resolver });                                    // no budgets: caps are per request, nothing accumulates
      createModelRouter({ resolver, budgets: { maxTokens: 100_000 } });   // window budget: each call reserves its cap against 100k
      ```
    - Files to Create/Edit:
      - `packages/extensions/model-router/src/router/router.ts`
      - `packages/extensions/model-router/src/router/__tests__/model-router.test.ts`, `src/__tests__/package.test.ts`
      - `packages/extensions/model-router/README.md`: the `budgets` row and a sentence on request caps
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - References:
      - `ext-orchestration R2`; probe `probes/ext-orchestration/p4.ts` (A)
  - Test Cases to Write:
    - `router_request_cap_is_not_a_window_budget` (probe A): fails on today's code at turn 2.
    - `router_window_budget_reserves_request_cap`: with `budgets.maxTokens: 1000` and caps of 600, a second concurrent call is refused until the first settles.
    - `router_zero_request_cap_still_denies`.
    - `router_strict_mode_unchanged`.
    - Existing `model-router.test.ts`, `aggregate-accounting.test.ts`, and `examples/model-router-aggregate-budgets.ts` pass; any test that asserted cap-as-capacity is named in the task note with the reason it changed.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — budget semantics without configured budgets
    - Docs pages to create/edit:
      - `packages/extensions/model-router/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`
  - Notes (executed 2026-12-08):
    - What changed: `assertBudget` in `router/router.ts` reserves a dimension only when its window budget is configured and the request carries a cap for it (`maxTokens: windowMaxTokens, tokens: requestMaxTokens`; same for cost); the request cap is never the capacity. A configured window dimension with no request cap goes through read-then-compare, now also when the other dimension is reserved (before, any request cap skipped the read-then-compare, so `budgets.maxCostUsd` with only a token cap was never checked); the read runs before the reservation so a denial leaks none. With no window budget a cap reserves nothing. The zero, negative and non-finite cap checks and `strict` are unchanged. The "0.2.1 used >= cap" comments are replaced by the new rule. `around.ts` unchanged (the `limits.maxOutputTokens` fallback stays as the reservation amount).
    - Approach change (small): the Performance line said no usage row per call without budgets. `recordUsage` still calls `addUsage` for a call with no reservation, as cap-less calls always did, because the public `router.readBudget` reports that usage (attribution); it is recorded but never compared against anything. No reservation row is written without a window budget.
    - Tests: `router_request_cap_is_not_a_window_budget` twice (package-level probe A in `src/__tests__/package.test.ts`: side call on `{ limits: { maxOutputTokens: 1000 } }`, three 500-token turns; router-level in `router/__tests__/model-router.test.ts`), `router_window_budget_reserves_request_cap`, `router_zero_request_cap_still_denies`, `router_strict_mode_unchanged` (strict with only a request cap admits and reserves nothing). With `router.ts` at HEAD both probe-A tests and the strict test fail; the other two are guards. No existing test asserted cap-as-capacity, so none changed. biome `--write` also sorted the pre-existing import order in `model-router.test.ts`.
    - Checks: `bun test src` in `packages/extensions/model-router` (55 pass, incl. `aggregate-accounting.test.ts`), `src/__tests__/model-router-aggregate-budgets-example.test.ts` (4 pass), `examples/model-router-aggregate-budgets.ts` and `examples/model-router.ts` exit 0, `bun run typecheck` green, `bun test --timeout=0 src/__tests__/docs.test.ts` (69 pass), biome clean on touched files. The reference host does not load the router. No export moved, no baseline change, no retired name.

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-extensions test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun scripts/host-builder-index.mjs --check`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- An aborted half-open circuit probe keeps its probe token until it expires after `cooldownMs` (Task 5). A neutral outcome that releases the token would change the `ModelRouterStateStore` interface. After a cancelled probe, the model stays closed to traffic for one more cool-down. Priority: P3. Recorded in plans/backlog.md.
- With no window budget, the router still records usage per call through `addUsage` (Task 6). The public `router.readBudget` reports that usage. It is never compared against a cap, and no reservation row is written. Priority: P3. Recorded in plans/backlog.md.
- When a child workflow and a sibling change the same top-level state key, the child's value wins (Task 3). The sibling's write to that key is lost. The README states the rule. Priority: P3. Recorded in plans/backlog.md.
- A parent suspended before the upgrade on visit k ≥ 1 of a cycle looks for its child under `…@k` and starts a fresh child (Task 2). On the old code that visit had loaded visit 0's record, so no correct state is lost. Priority: P3. Recorded in plans/backlog.md.
- Command runs on an agent with a store now write checkpoints, but there is still no projected checkpoint-size check before a node is marked succeeded (Task 4, `ext-orchestration W6`). The largest reference-host `build` checkpoint measured 3,320 bytes against the 1 MiB limit, so the check was not pulled in. A larger command run fails at save time. Priority: P3. Owner: plan 260 (W6). Recorded in plans/backlog.md.

## Further Actions

- Fix a `loop` node revisited in a cycle (Task 2). Today it returns its last done iteration's output without running its body, with or without checkpoints (`run/node-execution.ts` loop case, `lastIteration.done && firstIteration === iterations.length`). A revisit should start a new loop run. Flip `loop_node_revisit_in_a_cycle_replays_its_last_output` in `nested-visits.test.ts` with the fix. Priority: P2. Candidate home: plan 260 (W6–W12). Recorded in plans/backlog.md.
- Run this plan's whole-plan verification (`bun run test`, `bun scripts/release.mjs gate`) on the consolidated tree (Tasks 1–6). Each task ran only its package suites, typecheck and the docs test. Priority: P2. Owner: plan 252. Recorded in plans/backlog.md.
