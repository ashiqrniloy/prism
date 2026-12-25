# @arnilo/prism-extensions/workflows

Typed graph workflows (DAG and cyclic) that orchestrate any set of `Agent`s from outside their sessions, with checkpoints, suspend/resume, replay, and graph export.

## Install

```bash
prism add @arnilo/prism-extensions/workflows
```

```jsonc
// manifest entry — no config fields
{ "packages": ["@arnilo/prism-extensions/workflows"] }
```

## Configuration

None. The package reads no config and registers no schema.

## What it changes

- **Hooks:** none. `runCheckpointRestoreHooks` and `createEventMultiplexer` live here, not on the kernel.
- **Tools, skills, providers:** none.
- **Commands:** none by itself; `workflowCommand(prism, name, def, { args? })` builds one for your package to register (see Commands).
- **Slot:** none by itself; `workflowLoop(def)` is a separate package that claims `slot:loop` (see Single-agent loops).
- **Capabilities:** `session-state` for the parent transition log.
- **Events:** `workflow.*` package events (see Events below).
- **Services provided:** `workflows` — the resolved `WorkflowRuntime` (`{ checkpoints, leases, log, events }`), so a host package or the Part B command runs a workflow without re-wiring the services; and `workflows.targets`, a registry of workflows and jobs that another package may start by name (see Start targets by name).
- **Services consumed:** `checkpoints` and `leases`; `workspace` for an `agentNode` with `worktree` and for `speculate`; and `scratchpad` when it is present (see Shared scratchpad). `@arnilo/prism-extensions/store-sqlite` and `@arnilo/prism-extensions/store-postgres` provide both. With neither present the package falls back to the in-memory defaults and adds one `info` status note: `no checkpoints service; workflow runs are not durable across processes`.

## The engine

`defineWorkflow({ id, revision, nodes, edges, limits?, state?, execution?, migrations? })` builds a frozen, revision-hashed definition. Node kinds:

| Factory | Runs |
| --- | --- |
| `functionNode` | a function over the node context |
| `conditionalNode` | `when()` picks `then`/`else` successors; the rest are skipped |
| `routeNode` | `select()` returns the declared successors to activate (or suspends) |
| `joinNode` | reduces the upstream fan-out's array |
| `agentNode` | any `Agent` (including a driver agent) in a child session linked to the run; see below |
| `gateNode` | a deterministic `check()`; a failure routes back (see below) |
| `humanGate` | a `host.ui` request; no UI suspends the run durably (see below) |
| `fanOut` | routes each item to an agent, function, or workflow node, under `maxFanOut`, `maxConcurrency`, and profile pacing, with a failure policy and durable items (see below) |
| `speculate` | one agent node several times, each in its own worktree; host code checks every attempt and picks the one that is merged (see below) |
| `loopNode` | an inline `execute` or a `body` sub-step, bounded by `maxIterations` |
| `workflowNode` | a nested definition, with optional scoped state |

A graph with a cycle, a route node, or `limits.maxSupersteps` runs on the superstep scheduler; every other graph runs on the Kahn scheduler. `limits` bounds nodes, fan-out, concurrency, supersteps, node output bytes, checkpoint bytes, nesting depth, state bytes, state history, and replay depth. Each is the host's value: there is no hidden ceiling above it (plan 239). `limits.maxSupersteps: null` leaves a cyclic workflow unbounded, the host's explicit choice for a job that ends on its own condition or on abort. `limits.maxIterationRecords` keeps only the newest per-execution records of each node in a cycle (unset keeps all), so a long-lived cycle's checkpoint stays bounded; replay reaches only kept records. `limits.maxStateHistory` (default 32) is the number of state versions kept, not a cap on updates: the run keeps version 0 (its initial state) and the newest `maxStateHistory` versions, and an update past that drops the oldest kept version. A replay from a node whose starting version was dropped fails with `WorkflowCheckpointError` code `ERR_PRISM_WORKFLOW_STATE_EVICTED`.

The byte defaults agree under `maxNodeOutputBytes + maxStateBytes × (maxStateHistory + 1) ≤ maxCheckpointBytes`: one 4 MiB node output plus a full 33-version state history (33 × 64 KiB ≈ 2.06 MiB) fits inside the 8 MiB checkpoint default (`DEFAULT_MAX_CHECKPOINT_BYTES`). Nothing throws at definition time when a host sets custom values (the host's value is the cap); at run time, whenever checkpoints are enabled, the engine projects the checkpoint size before recording a node as succeeded (and before persisting a loop iteration). If the projected size exceeds `maxCheckpointBytes` (the stricter of `limits.maxCheckpointBytes` and the checkpoint adapter's `maxCheckpointBytes`), the node fails with `WorkflowRuntimeError` code `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS` (`checkpoint would exceed maxCheckpointBytes (<projected> > <max>)`) without recording its output, so the failed checkpoint fits, the run ends `failed`, and `resumeWorkflow` refuses without re-running the node.

| Bound | Default | Where the host sets it |
| --- | --- | --- |
| Node output size | 4 MiB (`DEFAULT_MAX_NODE_OUTPUT_BYTES`) | `limits.maxNodeOutputBytes`, adapter `maxNodeOutputBytes` |
| State size | 64 KiB (`DEFAULT_MAX_STATE_BYTES`) | `limits.maxStateBytes` |
| State history versions kept | 32 (+ version 0, `DEFAULT_MAX_STATE_HISTORY`) | `limits.maxStateHistory` |
| Checkpoint write size | 8 MiB (`DEFAULT_MAX_CHECKPOINT_BYTES`) | `limits.maxCheckpointBytes`, adapter `maxCheckpointBytes` |
| Node retries backoff | 25 ms × attempt, at most 1,000 ms | `node.retryBackoff: { stepMs, maxMs }` |
| Gate executions | 64 | `gateNode({ maxIterations })` |
| Loop-step tool rounds | 16 | `workflowLoop(def, { maxToolRounds })`, or `loopAgentNode({ maxToolRounds })` per step |
| Checkpoint list page | 100, at most 500 | `list({ limit })`; `createWorkflowCheckpointAdapter({ maxListLimit })` |
| Graph export size | 10,000 nodes | `workflowGraphToMermaid(view, { maxNodes })` / `workflowGraphToDot(view, { maxNodes })` |

`runWorkflow(def, input, options)` runs; `resumeWorkflow(def, { runId }, { checkpoints, resume })` answers one pending suspension of a run exactly once; `suspend({ reason, data?, resumeSchema?, timeoutMs?, onTimeout? })` returns from a node to pause durably; `replayWorkflow(def, { sourceRunId, fromNodeId }, { checkpoints })` forks a new run from one completed node without mutating the source; `serializeWorkflowGraph` / `workflowGraphToMermaid` / `workflowGraphToDot` project the definition for a UI.

**Failure cancellation and `timeoutMs`.** Each run creates one internal abort source combined into every node attempt's `ctx.signal` (alongside the caller's `signal` and any `timeoutMs`). The first fatal error of a run — a node failing with no retries left, a fatal checkpoint error, or a superstep limit — aborts that internal source with `WorkflowRuntimeError("sibling failed: <node>", "ERR_PRISM_WORKFLOW_SIBLING_FAILED")` before waiting for other workers, stopping active child sessions and cancelling sibling `ctx.signal`s. Siblings that stop on this reason are recorded `aborted` (not `failed`), and the run rejects with the first failure. Every node with `timeoutMs`, except a `humanGate` (see Human deadlines), races each attempt against the deadline: at expiry, the attempt fails with `WorkflowRuntimeError("node <id> timed out after <n> ms", "ERR_PRISM_WORKFLOW_NODE_TIMEOUT")` and its signal is aborted (even when a function node ignores `ctx.signal`); a timeout is a failure, not a run abort, so `retries` apply. A detached attempt's late result or throw is ignored and logged once at `debug` via `prism.log` when present.

### Suspensions

A suspended node blocks only its own successors. The scheduler keeps starting every other ready node, and the run ends `suspended` only when nothing else can run and at least one suspension is pending. Each suspended node keeps its own descriptor (`reason`, `data`, `resumeSchema`):

- `WorkflowRunResult.suspensions` and the checkpoint's `suspensions` map node ids to descriptors, in request order. `suspension` is deprecated and holds the first one.
- `resumeWorkflow(def, { runId }, { checkpoints, resume: { nodeId, decision, input, expectedVersion } })` releases that node only, with its own `input`; the other suspended nodes stay suspended. `nodeId` may be omitted only when exactly one suspension is pending; otherwise, or for an id that is not pending, the resume fails with `WorkflowCheckpointError`. `deny` denies the whole run, as before.
- An approval covers one visit of the node it releases. It stays in force while that visit runs, including its `retries` and a resume without input after a process died inside the node, and is used up when the node settles (succeeds, fails, or suspends again). A later visit of the same node in a cycle (a gate that sends the run back, for example) asks again; an agent node on that visit opens a fresh `session.run` instead of replaying the old decisions. The result's `resume` field and the `workflow_resumed` event report the resume of the current call; later checkpoints carry no `resume`.
- A `workflowNode` starts a new child run on each visit. The child's run id is `<runId>~<nodeId>` on the first visit and `<runId>~<nodeId>@<n>` on later ones (`n` is the node's visit count in a cyclic run; a fan-out item uses `<node>[<index>]` as its node id), so a revisit never returns an earlier visit's finished child, and a child suspended on any visit resumes (or is denied) on that visit's run. A checkpoint written before 0.15.0 resumes its first-visit child unchanged.
- A `loopNode` revisited in a cycle starts a new visit instead of replaying its previous visit's final output. Its checkpoint record stores `visitStart` (the iteration index where the current visit began; omitted checkpoints load as `0`). When a succeeded `loopNode` is activated again, `visitStart` advances to its current iteration count, `previousOutput` starts `undefined` for the new visit, `maxIterations` counts per visit (`iteration - visitStart`), and iteration indices and `iterationId`s keep counting up so they stay unique across the run. Crash-resume protection still applies within the active visit: a run killed after a `done: true` iteration at or past `visitStart` was persisted (before the superstep barrier) returns that output once on resume without re-running the body.
- A finished `workflowNode` without `scope` merges its changes into the parent state as one state version: each top-level key the child added or changed (compared as canonical JSON against the child's starting state) is set, each key the child removed is removed, and every other key of the parent's current state is kept, so a sibling's update made while the child ran survives. On a key both changed, the child's value wins (it finished later). The child's starting state is the parent state it was given; a resumed child uses its own saved version 0, and the parent state at the node's start when that record has none. `maxStateBytes`, `maxStateHistory`, `validateState` and the redactor apply as for any update. With `scope`, the child's final state replaces `state[scope]` (merge at the top level), as before.
- A `workflowNode` whose child run holds several suspensions surfaces each under its child-qualified id `<node>/<child id>` (for example `t3/await`), and `resume.nodeId: "t3/await"` resumes that one inside the child.
- `workflow_suspended` (and the `workflow.suspended` package event, with `suspensionId` for a nested one) is emitted once per suspension.
- A run killed while other branches still ran is saved as `running` with its suspensions; `resumeWorkflow` without `resume` continues those branches and keeps every suspension pending.
- A checkpoint written before per-node suspensions (only `suspension`) still resumes.
- A resumed run continues only the branches the run had selected. In a routed, gated or cyclic workflow (superstep mode) the checkpoint's ready set, its pending activations, the interrupted and failed nodes and the released node decide what runs next, so a branch a route did not select, or a deploy behind a gate that failed, stays unrun after a suspend (or an abort) and resume. A checkpoint without a `readyNodeIds` array fails the load with `WorkflowCheckpointError`.

### Human deadlines

A step that waits for a person can carry a deadline. `timeoutMs` is any positive integer; unset waits forever.

```ts
humanGate({ request: { kind: "confirm", title: "Ship?" }, timeoutMs: 86_400_000, onTimeout: "fail" })
suspend({ reason: "review", timeoutMs: 3_600_000, onTimeout: "pass" })
```

| `onTimeout` | `humanGate` | a node that returned `suspend()` |
| --- | --- | --- |
| `"fail"` (default) | a failed gate with reason `timeout`; it routes to `onFail` or the predecessor, like `declined` | the node fails with `ERR_PRISM_WORKFLOW_SUSPEND_TIMEOUT` and is not retried |
| `"pass"` | the gate passes with no output | the node runs again with `ctx.resume = { resumedAt, timedOut: true }` and no `input` |
| `{ route: "<node>" }` | a failed gate that routes to that successor | not allowed |

`"pass"` means that silence approves the step. Choose it only where that is safe. The `route` target must be a declared successor, and a gate that passes never activates it: use `"pass"` to continue on the normal path.

- **With a UI**, the gate races the request against the deadline and the run's abort. The host's dialog is not withdrawn, and a later answer is ignored. `timeoutMs` on a `humanGate` is this deadline, not an attempt timeout, so it no longer fails the run with `ERR_PRISM_WORKFLOW_NODE_TIMEOUT`.
- **Without a UI**, the suspension stores `deadlineAt` (ISO time) and `onTimeout`. Nothing runs at the deadline itself. The next resume after it applies `onTimeout` (an answer accepted in time stays valid, also when the process dies before the step uses it): a late `approve` loses its `input` and is not validated, and the result's `resume.timedOut` says so. A late `deny` still denies.
- `resume.decision: "expire"` applies `onTimeout` without an answer. It is refused before the deadline.
- A run that failed on its deadline can be resumed like any failed run: the step asks again with a new deadline.
- `RunWorkflowOptions.now` (epoch ms) is the clock for `deadlineAt`, in nested runs too. Processes that share a store should agree on the time.

`listPendingHumanSteps` shows what suspended runs wait for, and `expireHumanSteps` resumes the steps that are too late. The host calls it on a schedule:

```ts
const { items } = await listPendingHumanSteps({ prism, ownership, before: new Date() });
// [{ workflowId, runId, nodeId, version, reason, kind?, requestedAt, deadlineAt? }]

let cursor: string | undefined;
do {
  const page = await expireHumanSteps({ prism, ownership, workflows: [release, triage], ...(cursor ? { cursor } : {}) });
  for (const step of page.expired) log(step.runId, step.nodeId, step.status, step.error?.message);
  cursor = page.nextCursor;
} while (cursor);
```

- Both take `prism` (a store package must provide `checkpoints`) or `checkpoints`, read one page per call, and return `nextCursor`. `workflowId` narrows them to one workflow.
- `ownership` is matched exactly. A field left out means runs saved without it, so a call without `ownership` never returns a tenant's runs.
- A step in a nested run is listed once, under its top-level run, as `<node>/<child id>`.
- `workflows` is a list or `(workflowId) => definition`, because the store holds no definitions. It also takes the options a resume needs (`leases`, `principal`, `redactor`, `limits`, `validateState`, `restoreHooks`, …).
- `limit` (default 20) is the number of suspended runs one `expireHumanSteps` call reads, and so the most it resumes. With `prism` or `leases`, each run is resumed under its lease; it has ended or suspended again before the next one starts.
- `expired` has one entry per step tried, with the run's status and, if it failed, the `error`. `skipped` names the runs left alone: `no_definition`, `claimed` (another process holds the lease) or `changed` (someone answered meanwhile).
- A resumed run leaves the list, so the next page starts a few rows later and one sweep can miss some runs. The next sweep finds them.

### `agentNode`

```ts
agentNode({ agent: uiEngineer, worktree: true, input: (ctx) => ctx.workflowInput, output: (result) => result.text })
```

`agentNode({ agent, session?, input?, runOptions?, worktree?, output?, profilePacing?, maxProfileBackoffMs? })` runs any `Agent` through its public session API. By default each attempt opens a new child session with `parent: { sessionId: <host parent session>, agentId: agent.id, workflowRunId }`, so `createSessionIndex(store).list({ workflowRunId })` finds it, and closes that session in `finally` when the attempt ends (on success, failure, or suspension — a durable resume reopens it by id). `session(ctx)` supplies one instead, which the node never closes. `output(result, ctx)` maps the child's `RunResult`; the default is the final assistant text. A child run that suspends (an approval) suspends the workflow with reason `child_session_suspended` and the child session id in the suspension data. A remote agent works too: `connectA2A` (`@arnilo/prism-hosts/a2a`) and `connectAgent` (`@arnilo/prism-hosts/remote`) return `Agent` proxies, and their events carry `origin.executedBy: "external"`.

`worktree: true` (or `{ dispose: "keep" | "dispose" }`) creates a worktree through the `workspace` service (`@arnilo/prism-tools/coding`) bound to the child session, so its tools resolve to it. After the run the node calls `workspace.diff(path)`, emits each change as an `agent.file` package event (`source: "diff"`, with `sessionId`, `workflowRunId`, `nodeId`), and returns `{ output, worktree: { path, branch, truncated } }` for a merge gate. Without the `workspace` service, or without a host parent, the node fails with `WorkflowRuntimeError` code `missing_service`; it never falls back to the main tree. The worktree is kept by default for the merge gate, so the host or the gate disposes it; `dispose: "dispose"` force-disposes it when the node ends (and after a failed attempt that created it, before any retry; suspended runs keep their worktree until resumed). Cost: one child session per attempt and one `diff` call per worktree node.

`worktree: { branch?, base?, dispose? }` names the branch and the start commit of a new worktree. Each of `branch` and `base` is a string or a function of the node context, for example `` branch: () => `factory/${taskId}` ``. A literal branch that is not a valid git branch name throws `WorkflowDefinitionError` from `agentNode(...)`. A function that returns one fails the node with `invalid_worktree_branch` (`invalid_worktree_base` for `base`) before any worktree is created. The default branch is `prism/<short id>` from `HEAD`.

**Worktree lifetime.** A worktree belongs to the node's session, and the workspace service holds at most one live worktree per session:

- **Fresh session** (no `session` supplied): every execution opens a new session and therefore a new worktree. This includes a gate back edge and a `retries` attempt. When a failed attempt created its worktree with `dispose: "dispose"`, that worktree is disposed before the retry; with `dispose: "keep"` (default), the failed attempt's kept worktree is recorded on the node's checkpoint `iterations` record (`worktree: { path, branch }`) so it is not silently orphaned when the retry creates a fresh one.
- **Supplied session** (`session: () => taskSession`): the first execution creates the worktree. Every later execution, whether a gate back edge (`onFail: "work"`) or a retry, finds it through `workspace.worktree.bound(session.id)` and continues in it. `worktree.create` runs once, and the attempt sees the files the last one left. The `agent.file` diff runs against the worktree's base, so after a retry it covers every attempt. If the held worktree is on a different branch than `branch` asks for, the node fails with `worktree_branch_mismatch`. A worktree the host created and bound to that session itself is reused the same way.
- **Durable resume** after a process kill: the node rebinds its recorded worktree (see below).
- With `dispose: "dispose"`, the worktree is removed after every completed execution and after any failed attempt that created it (not on suspension), so the next execution starts from a new one even with a supplied session. Keep the default `"keep"` when a back edge should fix what the gate found.

**Profile pacing.** A node whose child run is refused with the driver kit's `profile_busy` (two parallel nodes on one CLI profile with `maxConcurrentRuns: 1`) gives its scheduler slot back, waits until another node settles or a backoff passes (100 ms doubling to `maxProfileBackoffMs`, default 2000), then takes a free slot and starts again. The wait is never a failure and never a `retries` attempt. `profilePacing: false` fails the node instead. Any other driver error, including `profile_principal_mismatch`, fails the node. A fan-out item is paced by its `fanOut` (below).

### `fanOut`

`fanOut({ items, route, maxConcurrency })` evaluates `items(ctx)` (at most `maxFanOut`), asks `route(item, index, ctx)` for the node that runs each item (an `agentNode`, `functionNode`, or `workflowNode`), and outputs the item results in item order. At most `maxConcurrency` items run at once (also capped by the workflow's `maxConcurrency`); an item cannot suspend.

**Profile pacing.** An item whose run start fails with the driver kit's `profile_busy` (a structured `code`, never parsed from the message) is re-queued behind the other items, so a waiting item holds no process or session. It starts again when a sibling item finishes, or after a bounded backoff (100 ms doubling to `maxProfileBackoffMs`, default 2000) when the holder is outside the workflow. The workflow never surfaces `profile_busy`, and the driver kit's process-wide cap per profile home means no more than `maxConcurrentRuns` runs are ever active on one profile, even across agents. Any other driver error, including `profile_principal_mismatch`, is a failure of that item (below).

```ts
fanOut({ items: (ctx) => ctx.upstream.plan.tasks, maxConcurrency: 3,
  route: (task) => agentNode({ agent: task.ui ? uiEngineer : host, worktree: true, input: () => task.prompt }) });
```

**Failed items.** `settle` picks what one failed item does:

- `"failFast"` (default): the first failed item aborts the other items' signals before the node waits for them, and the node fails with that item's error. Agent items stop; a function item that ignores its signal still finishes, and its result is not part of the output. The output of a node that succeeds is the array of item values.
- `"all"`: every item runs and the node succeeds. The output is one `FanOutItemOutcome` per item, in item order: `{ ok: true, value }` or `{ ok: false, error: { message, code? } }`. The error text passes the run's redactor. A `joinNode` receives these outcomes unchanged, so its `reduce` must read `ok`. An abort, a `timeoutMs` expiry and a failed checkpoint write still end the node.

`itemRetries` (default 0) runs a failed item again in its own slot, with the node's `retryBackoff`; the other items are not restarted, and a `profile_busy` wait does not count. The routed node's own `retries`, `retryBackoff`, `timeoutMs` and `idempotent` have no effect inside a fan-out.

```ts
fanOut({ items: (ctx) => files, route: () => review, settle: "all", itemRetries: 2 })
```

**Finished items are durable.** With `checkpoints`, each finished item is recorded in the node's checkpoint. A resume, and a `retries` attempt of the node itself, run only the items without a record. Under `"all"` a recorded failure is a finished item too. The records are dropped when the node succeeds, so a later visit in a cycle runs every item.

- **Cost:** one checkpoint write per finished item, on top of the node's own writes. Each write stores the whole checkpoint, item outputs included. `checkpointItems: false` turns the records off: no extra write, and a resume or node retry runs every item again (a workflow item continues its own child run, see below).
- **Same items on resume.** `items()` and `route()` run again on a resume, so they must be deterministic. A record is reused only while the item at its index is unchanged (compared by a hash of its redacted JSON); a changed item runs again. Items should be plain JSON data: an item JSON cannot carry (a function, a `BigInt`, a cycle) still runs but is never recorded.
- **Workflow items.** The child run of a `workflowNode` item has checkpoints of its own, whatever `checkpointItems` says. An item that runs again continues that child run, and one that had finished returns its saved output. A changed item starts a new child run.
- **Size.** An item output fails that item with `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`, and is not retried, when it is over `maxNodeOutputBytes`, when the outputs so far would be, or when the checkpoint would pass `maxCheckpointBytes` (for each limit, the lower of the workflow's and the checkpoint adapter's). A record adds about 90 bytes to its output, so many small items can reach `maxCheckpointBytes` where their outputs alone would not; raise the limit or set `checkpointItems: false`. Under `"failFast"` that ends the run for good, as for any node. A superstep run stores a finished node's output up to three times, so a fan-out whose items all fit can still fail this check when the node settles.
- An item that finishes after the run was aborted, or after the node's `timeoutMs`, is not recorded and runs again.
- `idempotent: "fail"` on the fan-out still refuses a resume after a crash inside it.
- A failed fan-out does not undo what its finished items did. Use `settle: "all"` for items with side effects and handle the failed ones in the next node.

### `speculate`

`speculate({ attempts, node, check })` runs one `agentNode` several times at once, each in a worktree of its own. Host code checks every attempt and picks one. That one is merged, and the other worktrees are removed.

```ts
fix: speculate({
  attempts: 3,
  node: agentNode({ agent: coder, worktree: true, input: (ctx) => `Fix the bug: ${ctx.workflowInput}` }),
  check: async (ctx, { worktree }) => {
    const run = await runTests(worktree.path, ctx.signal);
    return { pass: run.failed === 0, score: -run.changedLines };
  },
  select: (results) => results.filter((r) => r.pass).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]?.index,
})
```

| Option | Meaning |
| --- | --- |
| `attempts` | How often the node runs. At least 2, and at most `limits.maxFanOut`, which fails the node with `ERR_PRISM_WORKFLOW_FANOUT`. |
| `node` | An `agentNode` with `worktree`. It cannot have a `session`, a `compensate`, a literal `worktree.branch` or `dispose: "dispose"`. |
| `check(ctx, attempt)` | Runs once per finished attempt, while its worktree is in place, and returns `{ pass, score?, output? }`. `attempt` is `{ index, sessionId, worktree, output }`, and `ctx.nodeId` is `<node>[<index>]`. |
| `select(results)` | Returns the index of one attempt that passed. Default: the first that passed, in attempt order. |
| `merge` | `true` (default) merges into the branch the main tree had checked out. `{ into?, message? }` sets the branch and the commit message. `false` merges nothing and keeps the chosen worktree for a later step. |
| `keepFailed` | Keeps all worktrees when no attempt was chosen; the error names them. Default `false`. |
| `maxConcurrency`, `maxProfileBackoffMs` | As for `fanOut`. |

The output is `{ chosen, commit?, attempts }`. Each entry of `attempts` has `index`, `pass`, `score?`, `error?` and `worktree?`. The paths are for reference: only the chosen worktree of a `merge: false` node still exists.

**Host code decides.** `check` and `select` are functions of the host, such as a test run. A gate that uses a model's judgment as the deciding check is out of scope, and so is a merge that a model decides. `select` cannot pick an attempt that did not pass.

**Failures.**

- An attempt whose run fails, whose child run suspends (`child_session_suspended`), or whose `check` throws or returns something else (`check_threw`) counts as not passed. The others go on.
- When no attempt is chosen, the node fails with `ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED`, and a resume or retry starts with new attempts.
- When a worktree cannot be created (`workspace_limit`), the node fails and removes the ones it made.
- When the main tree is on no branch and `merge.into` is not set, the node fails with `merge_target_missing` before a model call.
- On a merge conflict the node fails with `ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT` and keeps the chosen worktree, unless the run undoes its steps. Fix the target branch or the worktree; a resume or `retries` attempt then only merges.
- When a finished attempt's worktree is gone, a resume runs that attempt again, or fails with `worktree_lost` if it was the chosen one. When it only cannot be bound now (`workspace_limit`), the resume fails and loses nothing; resume again later.
- A merge that has started is never cut off. At `timeoutMs` or a cancel, the run waits for it before it ends. If the run undoes its steps, `compensate` then gets that merge too.

**Resume.** With `checkpoints`, a finished attempt is recorded with its verdict and is not run or checked again. An unfinished one starts over in a new worktree. The choice is stored before the merge, so a resume never picks again. A crash between the merge and its record repeats the merge, which adds at most an empty merge commit.

**Clean-up.** A run that is cancelled, denied, undoing its steps, or failed for good removes the worktrees of its attempts. So does any unfinished run without `checkpoints`, except for a chosen attempt that did not merge. A run that can be resumed keeps its finished attempts. This covers nested workflows that did not finish. For an unfinished `fanOut` it calls `items()` and `route()` once more to find the workflows of its items. Removal is best effort. A chosen worktree kept by `merge: false` is yours to remove. So is the branch of a losing attempt whose agent committed to it: git keeps a branch with unmerged commits.

**Cost and limits.**

- `attempts` times the model calls and tokens of the node, and one `check` each.
- Two checkpoint writes per attempt, one for the choice, and one after the merge.
- `workspace.maxWorktrees` (default 4) must allow all attempts that run, and every finished attempt keeps its worktree until the choice. Lower `maxConcurrency` does not reduce that number.
- `retries`, `retryBackoff`, `timeoutMs` and `idempotent` of the inner node have no effect; set them on `speculate`.
- What `check` returns as `output` is stored with the attempt until the choice and passes the run's redactor. A verdict too large for the checkpoint fails its attempt.
- Leave `worktree.branch` unset, or return a different name for each `ctx.nodeId`.
- `agent.file` events and other effects also come from attempts that lose. Only their worktrees are undone.

### Gates

```ts
planOk: gateNode({ check: (ctx) => validatePlan(ctx.upstream.plan) }),
approve: humanGate({ request: { kind: "confirm", title: "Execute this plan?" } }),
```

`gateNode({ check, onFail?, maxIterations? })` runs `check(ctx)` and returns `{ pass: true, output? }` or `{ pass: false, reason, route? }`. A pass activates the gate's successors except the failure target; a failure activates only the failure target: `route`, else `onFail`, else the gate's predecessor. The target must be a declared successor, so the graph needs the back edge (`["planOk", "plan"]`), and the node it returns to needs `activation: "any"` plus an entry node upstream. A graph with a back edge already requires `limits.maxSupersteps`; exceeding it throws `WorkflowSuperstepLimitError`, and exceeding the gate's own `maxIterations` (default and cap 64) throws `WorkflowLoopLimitError`. A gate never calls a model, and a `check` that throws or returns a malformed result is a failed gate with reason `check_threw` / `check_invalid` (fail closed; the error text is dropped). The gate's output is `{ pass, output? | reason, route }`. Each gate finish emits `workflow.gate` with `pass`, and with `reason` and `route` on a failure. `reason` is persisted in the parent log (256 characters, redacted), so a check must not put node inputs or outputs in it. A gate adds no write beyond its transition records.

`humanGate({ request, onFail?, maxIterations?, timeoutMs?, onTimeout? })` sends `request` through `host.ui` as `@arnilo/prism-extensions/workflows` (the kernel stamps the package and session). Any kind except `terminal` and `secret` is allowed; those two throw `WorkflowDefinitionError` at `humanGate()`, since a gate never runs a terminal or collects secrets. `answered` stores the value as the node output (a `confirm` answer of `false` is a failed gate with reason `declined`); `dismissed` is a failed gate with reason `dismissed`, and a passed deadline applies `onTimeout` (see Human deadlines). With no UI, or an `unavailable` answer, the workflow suspends with reason `human_gate_unavailable` (this needs a `checkpoints` service); `resumeWorkflow(def, { runId }, { checkpoints, resume: { decision: "approve", input: answer, expectedVersion } })` continues it with `input` as the answer. The package declares `host-ui` for this; a host that strips the capability gets `WorkflowDefinitionError` when the gate first asks.

## Events

`startWorkflow(def, input, { prism, session: ctx.session, ...runOptions })` takes the caller's host
session as the workflow parent. `prism` is the caller package's API and `ctx.session` is the bound
context passed to its command, hook, or tool. Persistence and observe-hook emission use the workflows
service's own package API, so records and events remain namespaced to `@arnilo/prism-extensions/workflows`. The returned handle has `id`, `parentSessionId`,
`result()` (a promise), `stream()`, `steer(nodeId, input)`, and `abort(reason?)`. The run id is the `workflowRunId`.
`workflowCommand` will open or bind this session in Part B Task 8; automatic parent creation is not part of this entry point. `runWorkflow` remains the headless engine entry point.

Names are exported once in `WORKFLOW_EVENTS`:

| Name | Meaning |
| --- | --- |
| `workflow.node.started` | Node execution starts |
| `workflow.node.completed` | Node succeeds, or is skipped (`status: "skipped"`) |
| `workflow.node.failed` | Node fails or aborts |
| `workflow.gate` | A conditional or route node selects successor ids |
| `workflow.suspended` | Durable review is requested (once per suspended node) |
| `workflow.notice` | Stream-only, never persisted: the live stream closed because the consumer fell behind |

Each event contains bounded JSON (at most 16 KiB before the session's additional redaction):
`workflowRunId`, `nodeId`, `attempt`, `superstep`, and `status`, with `childSessionId`, `route`, or
`reason` where applicable. Reasons are fixed codes (`node_failed`, `review_required`), never error
messages or review text. Node inputs, outputs, and review data are excluded. A gate's `route` contains
only declared successor ids. The parent log and live channel both use the stored, redacted payload.

Transitions append to `prism.state.log("workflow")` on the parent's current branch before
`prism.events.emit(name, data)` and live publication. A failed append fails the run before the node
can proceed. Reopening the session restores the runtime service's `log.entries(ctx.session)`.
There are **two writes per executed node** (start and completion/failure/suspension), one per skipped
node, plus one decision record per conditional/route node. Retries inside an execution update the
terminal attempt; loop iterations do not add parent records. Child events never add parent log writes.
Checkpoint service writes are separate.

```ts
// Inside a host command, with workflows installed and a bound ctx.session:
const run = startWorkflow(def, input, { prism, session: ctx.session, checkpoints: runtime.checkpoints });
for await (const event of run.stream()) render(event.origin?.agent ?? "workflow", event);
await run.steer("execute", "prefer the existing Button component");
const result = await run.result();
```

### Running a workflow: `stream`, `steer`, `abort`

`run.stream()` is one single-consumer async iterable that merges, in arrival order, the redacted
`workflow.*` package events with every child session's `AgentEvent`s. Child events keep their
`origin` (external agents, sub-agent scopes) and are already redacted by the child session. Each child
is subscribed when its session opens, before its first run, through public `Session.subscribe` (one
subscription per child, closed when the node's attempt ends), so a child that starts late loses nothing.
Narrow with `event.type === "package.event"` for transitions.

The queue is bounded (`maxQueuedEvents`, default `DEFAULT_EVENT_BUFFER`). On overflow the stream
**closes** after a single stream-only `workflow.notice` (`reason: "slow_consumer"`); the parent log stays
the durable source. `run.steer(nodeId, text)` calls `session.steer()` on that node's active child
sessions (every active item of a `fanOut`) and rejects with `WorkflowRuntimeError` code
`node_not_running` when none is active. A driver child that cannot take steering reports it as its own
`agent.notice` (`steer_unsupported`); the workflow continues. `run.abort(reason?)` aborts the run and
every active child (each driver within its abort ladder); `result()` then reports `aborted`.

`prism.events.emit` supplies the host observe-hook channel; `session.subscribe(parent)` does not carry
these events. No kernel catalog event is added.

The former event bus and engine callback option are retired with no aliases. Engine observers use
`createWorkflowTransitionChannel({ workflowId, runId })`, pass it as `transitions`, and consume
`channel.subscribe()` with `for await`; the outer scheduler closes it, including on failure or
suspension. Nested workflows share it until the outer run finishes. `channel.stream()` exposes the
persisted parent package transitions merged with child events; `subscribe()` retains scheduler diagnostics for graph/timeline
projectors and observes child sessions through public `Session.subscribe`.

## Checkpoints and leases

The package owns two service contracts (roadmap §2.12.13):

- `CheckpointStore` — `saveCheckpoint` / `loadCheckpoint` / `listCheckpoints` / `deleteCheckpoint` over a versioned, ownership-scoped record. `version` strictly increases; `expectedVersion` is the compare-and-swap guard (`0` is create-only); `fencingToken` stops a stale worker from replacing a fenced record.
- `LeaseStore` — `tryAcquireLease` / `renewLease` / `releaseLease` / `getLease`. Expired rows retain their `fencingToken`, so a new holder always fences higher than the last.

`createMemoryCheckpointStore()` and `createMemoryLeaseStore()` are the bounded in-process defaults: 10 000 records / 1 MiB per value for generic checkpoints (`createMemoryWorkflowCheckpoints(options)` forwards `maxCheckpointBytes`, default 8 MiB, to its backing memory store's `maxValueBytes`), and a lease map that sweeps expired rows only at 1024 entries. They make no I/O and are not durable across processes. A store package provides the durable implementations under the `checkpoints` and `leases` service names; the engine consumes them through `createWorkflowRuntime(prism)`.

Both contracts ship a conformance suite in `@arnilo/prism-extensions/workflows/testing`:

```ts
import { createMemoryCheckpointStore, createMemoryLeaseStore } from "@arnilo/prism-extensions/workflows";
import { checkpointConformance, leaseConformance } from "@arnilo/prism-extensions/workflows/testing";

await checkpointConformance(() => createMemoryCheckpointStore());
await leaseConformance(() => createMemoryLeaseStore());
```

`checkpointConformance` covers create, CAS on `expectedVersion`, create-only, fencing tokens, ownership isolation, list pagination, and delete. `leaseConformance` covers acquire, exclusive hold, renew, release, foreign-owner rejection, and a fencing counter that survives release and expiry.

Sizing: a durable store writes one checkpoint per node completion and one lease renew per `ttlMs/2` while a run is claimed. The memory default writes nothing but loses runs on restart — the package notes that once when no `checkpoints` service is present.

## Durable resume after a process kill

`resumeWorkflow(def, runId | { runId, workflowId? }, options)` continues a run whose process died (SIGKILL, OOM, host restart) or that suspended for a review. Pass `prism` (a `PackageAPI`) to resolve the registered `checkpoints` and `leases` services, or pass `checkpoints` and `leases` directly.

1. **Claim.** The run is claimed through the `leases` service under `workflow-run` / `<workflowId>/<runId>`, scoped by `ownership`. One resumer wins; a second gets `LeaseConflictError` (`ERR_PRISM_LEASE_CONFLICT`). The lease is renewed every `leaseTtlMs / 2` (default TTL 30 s), its fencing token guards every checkpoint write, losing it aborts the run, and it is released at the end. The lease token is never logged or placed in an event.
2. **Read.** One checkpoint is read for the run; completed nodes take their outputs from it and never run again. The definition hash must match (`WorkflowCheckpointError` otherwise) unless a migration covers the change (see Changing a workflow with runs in flight), and the resumer's `ownership` must equal the run's: a foreign tenant cannot claim it.
3. **Decide per node.** A node left `running` is decided by its `idempotent` field:

| Policy | Default for | On resume |
| --- | --- | --- |
| `"rerun"` | every kind but `agent` | runs again |
| `"resume-session"` | `agentNode` (valid only there) | reopens the same child session and calls `session.continue()` instead of re-sending the input; if nothing owes a turn and the branch leaf moved since the checkpoint, reads the completed result from the branch (`branchRunResult`); if the leaf is unchanged, runs the input; if a pending approval exists, suspends the node |
| `"fail"` | none | the run fails with `WorkflowRuntimeError` code `not_idempotent`; the node stays failed, so a second resume refuses too |

A suspended `agentNode` resumes through the child: pass the reviewer's **complete** `Decision[]` batch as `resume.input` and the child continues with `session.resume(decisions)`. A partial, unknown, or duplicated batch is rejected by the session, and a non-array `resume.input` fails with `invalid_resume`.

A worktree node that died mid-run resumes only in its recorded worktree, including a node with a supplied session and a named branch. The node first asks the workspace service for its binding, then calls `workspace.worktree.rebind` to re-adopt the recorded path after a process kill; if neither yields that worktree (gone, or not the service's), the node fails with `worktree_lost`. It never creates a new worktree or runs in the main tree.

Cost: one checkpoint read per resume, one lease held per run, one extra checkpoint write per agent attempt (after its session and worktree are recorded, so a kill can find them), and one extra write at node start for a `"fail"` node on the superstep scheduler. A node that finishes between the last checkpoint and the kill is indistinguishable from one that never started: that is the window `idempotent` exists for.

## Cancel a run from another process

`cancelWorkflow({ prism | checkpoints, workflowId, runId, ownership? })` asks a run to stop. The caller needs the store and the ids, not the process that runs the workflow.

```ts
import { cancelWorkflow } from "@arnilo/prism-extensions/workflows";

const { requested, status } = await cancelWorkflow({ prism, workflowId: "nightly-build", runId, ownership });
```

- **A run in progress** ends with status `cancelled`: it finds the request at its next checkpoint write, or at a poll every `leaseTtlMs / 2` (15 s by default). `ctx.signal` then aborts with a `WorkflowCancelledError`, no further node starts, and nested runs stop too. `runWorkflow` returns the result with `status: "cancelled"`; it does not throw.
- **A suspended, failed or interrupted run** ends `cancelled` when it is resumed. The resume runs no node and ignores its `resume` answer. Until then the run stays listed as pending.
- **A run that has ended** returns `{ requested: false, status }`. A failed run counts as ended only when its steps were undone (see below).
- The `ownership` must equal the run's. For another owner the run does not exist, and nothing is written. An adapter that cannot store a request throws `ERR_PRISM_WORKFLOW_CANCEL_UNSUPPORTED`.
- An `execute` that ignores `ctx.signal` delays the end until it returns. A step that finishes meanwhile is still recorded.
- The run deletes the request after it has ended. A request made in the instant between its last look and its last write stays in the store; it does nothing unless a later run has the same id.
- A cancelled run is stored with checkpoint `schemaVersion` 3, which earlier versions refuse to read. Update every process that resumes runs before you cancel one.

Cost: with an adapter that has the cancel methods, one flag read per checkpoint write and one per poll. A failed read is ignored; the next one asks again.

## Undo completed steps

A step with side effects can say how to undo them. When a run ends `failed`, `denied` or `cancelled`, the `compensate` functions of its completed nodes run, newest completion first.

```ts
const order = defineWorkflow({
  id: "order",
  revision: "1",
  nodes: {
    reserve: functionNode({
      execute: (ctx) => stock.reserve(ctx.workflowInput),
      compensate: (ctx, output) => stock.release(output, { idempotencyKey: ctx.iterationId }),
    }),
    charge: functionNode({
      execute: (ctx) => payments.charge(ctx.upstream.reserve),
      compensate: (ctx, output) => payments.refund(output, { idempotencyKey: ctx.iterationId }),
    }),
    ship: functionNode({ execute: (ctx) => carrier.book(ctx.upstream.charge) }),
  },
  edges: [["reserve", "charge"], ["charge", "ship"]],
});
```

- **Where.** `functionNode`, `agentNode`, `workflowNode`, `fanOut`, `speculate` (its `output` has the merge `commit`), and `loopNode` (on `body` when the loop has one). Each loop iteration and each visit in a superstep graph is undone on its own, with its own output.
- **Write it idempotent.** Each compensation is stored after it ran. If the process dies in between, the resume runs it again with the same `ctx.iterationId`: use that as the idempotency key.
- **Output.** `output` is the stored output, so redaction has removed its secrets and anything JSON cannot carry. Return the ids the undo needs.
- **Errors.** A `compensate` that throws is recorded and the next one runs. It is not tried again.
- **Report.** `compensation: { ran, failed }` is on the result of a denied or cancelled run and on the error a failed run throws. An entry is the node id, or the `iterationId` of a loop iteration.
- **Afterwards** the run is over. A resume runs no node: it finishes the compensations that are left and then returns, or throws, the same outcome. A failed run in which no step with `compensate` had completed can still be retried as before, unless its failure is one that every resume repeats (`not_idempotent` or `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`).
- **An aborted run undoes nothing**, because it can be resumed. An abort of `signal` while steps are being undone stops after the current one; the next resume continues.
- **Timeouts.** A step that passed its `timeoutMs` did not complete, so what it still does is not undone: let `execute` stop on `ctx.signal`. The exception is the merge of a `speculate` node, which is undone. A loop iteration that finishes late is undone right after it.
- **Large errors.** Near `maxCheckpointBytes`, an error message that would leave no room for the marks is stored as `error too large to store`.

Nested runs and fan-outs:

- A `workflowNode` whose child succeeded is undone by the node's own `compensate`. A child that did not succeed undoes its own steps; its failures appear in the parent's report as `<node>/<step>`. A suspended or stopped child of a run that is over is ended with it. A failed run that can still be retried keeps its child for the retry.
- Without `checkpoints` a run cannot be resumed, so a child that its parent stopped is undone at once. A retry of the node undoes the stopped child first and then runs a new one.
- With `checkpoints`, a retry of a `workflowNode` or of a fan-out item whose child was undone repeats the child's failure, because the child is over. Put `retries` on the steps inside the child.
- `compensate` on a `fanOut` gets the outputs of all items, once the fan-out has succeeded. An item's own node cannot have one, and the finished items of a failed fan-out are not undone: use `settle: "all"` so that the fan-out succeeds and its output says what each item did. Child runs of its items, and of a loop's body, are not ended with the parent.

Limits: `compensate` cannot be combined with `limits.maxIterationRecords`, which drops outputs the undo needs. A migration cannot drop a completed step that is still to be undone, or map it to a node without `compensate`. Adding or removing `compensate` does not change the definition hash, so give the definition a new `revision` with a migration when you do either.

Cost: one call of the host function and one checkpoint write per undone step, and one checkpoint read per nested run that did not succeed. The checkpoint gains one small entry per completion, and keeps 512 bytes free, plus 80 for each. A run that undoes steps is stored with checkpoint `schemaVersion` 3.

## Shared scratchpad

When the host loads `@arnilo/prism-extensions/delegate`, `ctx.scratchpad` is a small key-value store for the whole run. Every node, fan-out item, speculative attempt, loop step, `compensate` function and nested workflow uses the same one. An `agentNode`'s agent that has that package with `scratchpad` on, and its delegate children, read and write it with the `scratchpad` tool. Without the service, `ctx.scratchpad` is undefined.

```ts
plan: functionNode({ execute: (ctx) => ctx.scratchpad?.set("conventions", ["no new dependencies"]) }),
build: agentNode({ agent: coder, input: () => "Read `conventions` in the scratchpad, then build." }),
```

- **Scope.** One per run: two workflows, or two owners, that use the same run id do not share it.
- **Not a result.** Use node outputs and `ctx.state` for what the run depends on. The scratchpad is not in the checkpoint, so after a crash a resume may find it empty or older. Parallel nodes write in no fixed order.
- **Suspend and resume.** With `scratchpad.persist` and a `checkpoints` service, a suspended run saves it through the run's redactor, and a resume reads it back, also in another process. Without `persist` it survives a suspension only in this process. If the save fails, the run stays suspended and a `warn` status note says so. If the read fails, the resume fails; a cancel still works.
- **End.** A run that succeeds, fails, or is cancelled, denied or aborted drops it, and so does a resume that is refused for good. A failed or aborted run that you resume starts with an empty one.
- **Limits** are those of the delegate package (`scratchpad.maxKeys`, `maxValueBytes`, `maxScopeBytes`); a write over one throws `scratchpad_limit`.

Cost: no model call. With `persist`, one write per suspension, one read per resume and one delete at the end.

## Changing a workflow with runs in flight

A checkpoint records the definition's `revision`. When a definition changes, give it a new `revision`, and a migration for each earlier one whose runs should continue:

```ts
defineWorkflow({
  id: "release",
  revision: "3",
  nodes,
  edges,
  migrations: {
    "1": (r) => ({ to: "2", state: { ...r.state, channel: "beta" } }),
    "2": () => ({ nodeMap: { build: "compile", lint: null } }),
  },
});
```

- The key is the revision to migrate from. `to` is the revision it leads to, by default the current one, so the run above goes 1 → 2 → 3.
- `nodeMap` maps an old node id to its new one, or to `null` to drop the node. An id not named keeps its id. `state` replaces the workflow state and is saved as a new state version.
- The input is a copy: `{ workflowId, runId, revision, nodes, state, workflowInput }`. Only the returned `to`, `nodeMap` and `state` count. A migration is synchronous and must have no side effects: it runs again on every resume until the migrated run is saved.
- `resumeWorkflow` migrates the run in memory and checks it against the new definition. The run's first checkpoint then saves it, with no extra write, and `resume.expectedVersion` stays the version the reviewer saw.
- A migration that throws, returns a promise, or gives a run that does not fit fails with `WorkflowCheckpointError` code `ERR_PRISM_WORKFLOW_MIGRATION`. The stored run does not change.

The migrated run continues as if its finished nodes had finished in the new graph:

- A node that has not started runs when its predecessors in the new graph selected it. A new node on a branch that a finished `conditionalNode` or `routeNode` did not select stays unrun, and a stored route choice never selects a new node.
- A node that a DAG run skipped stays skipped.
- Dropping a finished node does not stop the nodes after it, if the new edges connect them to another finished node.
- A suspended step that was renamed is answered under the id the stored run shows (`listPendingHumanSteps`), nested steps included. Its new id works too, except inside a nested run.

What does not migrate:

- **No migration.** A run whose revision has no migration, a run saved without a `revision` (before this field existed), and a definition that changed but kept its `revision` still fail with `Workflow definition hash mismatch on resume`.
- **Dropping a node that is under way.** Only a node that finished or never started can be dropped; in a failed run that includes the steps after the failed one. Keep the id of a waiting or failed node, or rename it. A node that a loop waits to run again, and the node that activated it, cannot be dropped either.
- **Renaming a `workflowNode` or `fanOut` that is under way.** Its child runs are named after the node, so they would be lost. Rename it when it has finished.
- **Changing the scheduler.** A run cannot move between the DAG and the superstep scheduler.
- **New nodes before a finished one, in a superstep graph.** A new node that leads to a node that already started does not run, because that node would run again. If a node that has not started needs it too, the migration is refused.
- **Nested definitions.** A parent's hash covers its nested definitions, so a changed child needs a new `revision` and a migration on both. The child's applies when its node resumes; if it fails then, the parent run fails at that node and a later resume asks again. A parent's `nodeMap` cannot name a child's node.
- **Replay.** `replayWorkflow` still needs the exact definition.

## Start targets by name

A package that starts workflows (a scheduler, for example) cannot hold their definitions. The host registers them with the `workflows.targets` service, in the setup of a package listed after this one:

```ts
setup(prism) {
  const targets = prism.services.require<WorkflowTargets>(WORKFLOW_TARGETS_SERVICE);
  targets.registerWorkflow("triage", () => triage, { ownership: { tenantId: "acme" } });
  targets.registerJob("nightly", async ({ runId, signal }) => {
    const session = await agent.session();
    return runAgentJob(session, { jobId: runId, input: "Run the nightly checks.", done, prism, signal });
  });
}
```

- `registerWorkflow(name, definition, { ownership? })` runs the definition with this package's API, so its runs are durable when a store package provides `checkpoints`. A function is called at each start.
- `registerJob(name, start, { ownership? })` takes the code that starts the job, because a job needs a session and callbacks. It receives `{ runId, input, signal }`.
- Both return a function that removes the target. A name that is taken throws `WorkflowRuntimeError` code `ERR_PRISM_WORKFLOW_TARGET`. A workflow and a job may share a name.
- `start({ workflow } | { job }, { runId, input?, signal })` resolves to `{ status }`, and rejects when the workflow fails or is aborted, or when the name is unknown. `get(target)` returns the registered options, or `undefined`.
- Targets are per agent, and any package of the agent can start them. Register only what those packages may run.

## Commands

`workflowCommand` returns a `PackageCommand` that starts a workflow on the caller's session.

```ts
setup: (prism) =>
  prism.commands.register(
    workflowCommand(prism, "build", () => build, { args: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } } }),
  ),
```

- The kernel validates the arguments against `args` before `run`; a failure starts nothing. The validated arguments are the workflow input.
- `run` calls `startWorkflow` with the command's bound `ctx.session` as the parent. With no caller session it opens one on the agent, runs the command in it, and closes it.
- It returns `{ workflowRunId, status }`. `checkpoints`, `leases`, `workspace`, and `host` resolve at call time through the `prism` you pass.
- The run is durable when a store package provides `checkpoints` (`store-sqlite`, `store-postgres`): `runWorkflow` and `startWorkflow` with `prism` (or a `parent`) and no `checkpoints` option use the store's, and nested child runs save through the same adapter. A `humanGate` with no UI then suspends the run (`{ status: "suspended" }`), and `resumeWorkflow(def, workflowRunId, { prism, resume })` continues it, in this process or a new one. Cost: two or three checkpoint writes per node (start, finish, superstep barrier), each the size of the run's state, outputs, and history. Without a `checkpoints` service nothing is written and no in-memory fallback is made, so a suspension fails with `ERR_PRISM_WORKFLOW_SUSPEND`.
- `onRun(run)` receives the live `WorkflowRun` before the command awaits its result, so the host can render `run.stream()`, `steer`, or `abort` without re-implementing the command. The command resolves when the run ends, so consume the stream inside the hook or hand `run` to another task. A throw aborts the run and fails the command.
- `() => def` is resolved on the first run, so the definition can name agents created after `setup`.

## Single-agent loops

`workflowLoop(def)` returns a package that claims `slot:loop` and runs `def` inside one agent's run. `loopAgentNode({ input?, tools?, system?, output?, activation?, maxToolRounds? })` is its agent step: it appends the optional `input` as a user message, then runs `run.turn()` and `run.executeTools()` until the model stops calling tools, so every tool call fires `tool.call` and is gated by `@arnilo/prism-extensions/approval` or any host gate. Gates, functions, routes, and conditionals run as usual; a failed `gateNode` routes back for a revision.

```ts
packages: [workflowLoop(generateValidateRevise), approvalPackage({ mode: "ask" })]
```

- A loop is one agent and one session: an `agentNode` or `speculate` node anywhere in the definition (including a nested workflow) fails `workflowLoop(def)` with `WorkflowDefinitionError`. Use `workflowCommand` to orchestrate several agents. A `loopAgentNode` in a `fanOut` route or loop body is not bound; place it at the top level.
- Steps of parallel branches take turns on the run. The run's `limits` and `tool.call` gates apply as in any run.
- The loop adds no model call beyond its steps' turns. It is not resumable: an `ask` with no `host.ui` denies instead of suspending. It keeps no checkpoints (an in-memory run).
- A step that keeps calling tools fails with `loop_tool_rounds` after `maxToolRounds` rounds (default 16; `workflowLoop(def, { maxToolRounds })` for every step).
- `workflowLoopStrategy(def, { maxToolRounds? })` returns the bare `LoopStrategy`, which `loopConformance` from `@arnilo/prism/testing` takes.
- Runnable: [`examples/workflow-loop.ts`](../../../examples/workflow-loop.ts).

## Agent jobs

`runAgentJob(session, spec)` runs one agent session until a host predicate says done, across runs and process restarts. It is the bounded iterate-until-done loop, with checkpoints, backoff, and stop rules a host would otherwise write itself. [docs/long-running.md](../../../docs/long-running.md) covers the whole setup: session limits, the stall axis, durability, compaction, and stores.

```ts
import { resumeAgentJob, runAgentJob } from "@arnilo/prism-extensions/workflows";

const session = await agent.session({ limits: { maxCost: { amount: 40, currency: "USD" }, deadline: "2026-11-20T00:00:00Z" } });
const result = await runAgentJob(session, {
  input: "Migrate every service to the new auth client.",
  next: () => "Continue with the next service.",
  done: ({ lastRunResult }) => lastRunResult?.text.includes("ALL SERVICES MIGRATED") ?? false,
  maxRuns: null,
  checkpoints, // or `prism`, which resolves the `checkpoints` service
});
// result: { jobId, status: "done", reason: "done", runs, usage, lastRun }

// In a new process, over the same session store and checkpoints:
await resumeAgentJob(session, spec, result.jobId);
```

- **Each run.** If the branch owes a model turn (a crash, a provider failure, a limit breach), the job calls `session.continue()`. Otherwise it sends `next(view)`, or `input` for the first run. `next` returning `undefined` with nothing to continue stops the job with `nothing_to_continue`.
- **Stops.** `done(view)` true (checked after each run that did not fail; it may call a model), a session limit (`session_limit`), `maxRuns` (default 100; `null` is unbounded), `maxConsecutiveFailures` failed runs in a row (default 3), `maxIdenticalOutcomes` runs in a row with the same final text and tool calls and results (default 3), or `spec.signal` (`aborted`). `cancelWorkflow({ workflowId: AGENT_JOB_WORKFLOW_ID, runId: jobId })` from another process ends the job with status `cancelled`. A run that dies on `maxRepeatedToolRounds` is a failed run.
- **Backoff.** After a failed run, the next one waits `retry.baseMs × 2^(failures − 1)`, at most `retry.maxMs` (default 30 s to 15 min). The wait is abortable. The job retries whole runs only; provider retries stay the kernel's.
- **Approvals.** A run that suspends on an approval suspends the job (`status: "suspended"`, `pending`). `resumeAgentJob(session, spec, jobId, { decisions })` continues the run through `session.resume`.
- **Restarts.** `resumeAgentJob` reads the newest checkpoint. A run that was in flight is continued, not restarted. A run that finished after the last checkpoint is recorded from the branch, not sent again. `spec` must match the original's `maxRuns` (the definition hash includes it).
- **Events.** With `prism`, the job emits `job.started`, `job.run`, and `job.stopped` as this package's events, each with `jobId` and `sessionId`.
- **Shape.** The job is a cyclic workflow (`AGENT_JOB_WORKFLOW_ID`) of one function node and a route back to it, with `maxSupersteps` from `maxRuns` and `maxIterationRecords: 4`, so its checkpoint stays bounded over thousands of runs. Its state (counters, usage, the newest run's id, status, and error code) is the step's output. No message content is checkpointed.
- **Security.** The job runs with the session's principal and limits and cannot raise either: `runOptions` narrow like any run's. `done` and `next` are host code.

| Cost | When |
| --- | --- |
| One workflow checkpoint write | per run (plus one per route step) |
| One SHA-256 over the final text and tool calls | per run that did not fail |
| No model call | the driver makes none; `done` costs what the host makes it cost |
| One store append | per run end, only when session limits are set (the kernel's, not the driver's) |

## Capabilities

`session-state` (the parent-session transition log) and `host-ui` (`humanGate` requests).

## Cost, security, and failure behavior

- **Cost:** one checkpoint write per node transition and per loop iteration; no model calls of its own. A `fanOut` adds concurrency, not calls, and with `checkpoints` one write per finished item (`checkpointItems: false` turns that off). `speculate` multiplies the model calls of its node by `attempts`. Cancel adds one flag read per write and per poll, and `compensate` one write per undone step.
- **Security:** checkpoint values are bounded and redacted through the run's `SecretRedactor`; ownership (`tenantId`/`accountId`/`userId`) is part of every key, so a foreign tenant gets a miss, never an ownership-shaped oracle. `WorkflowDefinitionError` never echoes node input values.
- **Failure:** an unknown node kind, an unknown edge target, a cycle without `maxSupersteps`, and a bad limit all fail at `defineWorkflow`. A resume with a mismatched definition hash and no migration for it, a stale expected version, a foreign tenant's resume, or an interrupted `idempotent: "fail"` node fails closed (`WorkflowCheckpointError`, or `not_idempotent`).
- **Durability:** with the `checkpoints` service, a suspended run survives a process restart. Without it, runs stay in memory and the package notes that once.

## Example

```ts
import workflows, { defineWorkflow, functionNode, routeNode, runWorkflow } from "@arnilo/prism-extensions/workflows";
import { createAgent } from "@arnilo/prism";

const triage = defineWorkflow({
  id: "triage",
  revision: "1",
  nodes: {
    classify: functionNode({ execute: (ctx) => ({ kind: "bug" }) }),
    route: routeNode({ select: (ctx) => [ctx.upstream.classify.kind] }),
    fix: functionNode({ execute: () => "fixed" }),
  },
  edges: [["classify", "route"], ["route", "fix"]],
});

const agent = await createAgent({ model: "mock/main", packages: [workflows] });
const result = await runWorkflow(triage, { text: "…" });
console.log(result.status, result.outputs);
```

### A multi-agent build

`examples/build-workflow.ts` runs the full orchestration offline: a mock host agent, a planner and a UI engineer on the `stream-cli` reference adapter, and a validator on the `rpc-server` reference adapter, all over `createScriptedCli`, with sessions, vendor state, checkpoints, and leases in one SQLite file and a temp git repository behind the `workspace` service.

```ts
const build = defineWorkflow({
  id: "build", revision: "1", limits: { maxSupersteps: 24 },
  nodes: {
    research: agentNode({ agent: host, input: (ctx) => `Research: ${ctx.workflowInput}` }),
    plan: agentNode({ agent: planner, activation: "any" }),
    planOk: gateNode({ check: (ctx) => validatePlan(ctx.upstream.plan) }),       // fails once, routes back to plan
    approve: humanGate({ request: { kind: "confirm", title: "Execute this plan?" }, onFail: "plan" }),
    execute: fanOut({ activation: "any", items: () => tasks, maxConcurrency: 4,
      route: (task) => agentNode({ agent: task.ui ? uiEngineer : host, worktree: true, input: () => task.prompt }) }),
    merge: gateNode({ check: mergeWorktrees }),                                    // workspace.merge per worktree
    validate: agentNode({ agent: validator, activation: "any" }),
    tests: gateNode({ check: runTests }),
  },
  edges: [["research", "plan"], ["plan", "planOk"], ["planOk", "plan"], ["planOk", "approve"], ["approve", "plan"],
          ["approve", "execute"], ["execute", "merge"], ["merge", "execute"], ["merge", "validate"],
          ["validate", "tests"], ["tests", "validate"]],
});
```

Every gate needs a back edge to its failure target, and a node a gate routes back to needs `activation: "any"`. A failed child run fails its `agentNode` carrying the child's error code, so a driver's `profile_busy` makes the `fanOut` item wait. Native children carry no `origin`; an external child's `origin.agent` is its adapter name, and a sub-agent's events carry `depth` and `subagentId`.
