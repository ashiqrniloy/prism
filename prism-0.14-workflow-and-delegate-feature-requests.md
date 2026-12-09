# Bug reports and feature requests: parallel workflow suspension, turn-ending tools, agent-node pacing, external delegate children, aborted driver runs

> Status: **draft for filing** against `@arnilo/prism-extensions` (workflows, delegate) and the driver kit.
> Found against: `@arnilo/prism@0.14.1`, `@arnilo/prism-extensions@0.14.0`, `@arnilo/prism-tools@0.14.0`, `@arnilo/prism-hosts@0.14.1`.
> Filed by: Clay (consumer). Date: 2026-11-26.
> Clay plans affected: 215 (spikes S1, S4, S5), 217, 218, 219, 221, 223.

## Summary

| # | Kind | Package | Title | Clay blocked? |
|---|---|---|---|---|
| 1 | **Bug** + feature | `extensions/workflows` | Concurrent suspensions in one run overwrite each other; one suspension halts all independent branches | No (workaround) |
| 2 | Feature | kernel + driver kit | A tool result that ends the run after its round | No (workaround) |
| 3 | Feature | `extensions/workflows` | `profile_busy` pacing for every `agentNode`, not only `fanOut` items | No (workaround) |
| 4 | Feature | `extensions/delegate` | Delegate children backed by a host-supplied `Agent` (external CLI via `driver-process`) | Partly (Clay ships a stopgap tool) |
| 5 | **Bug** | `hosts/driver-process` | An aborted driver run resolves as `completed`, with no `abortReason` | No (workaround) |

`web_search` was checked and is already available. See [Already available](#already-available-no-request).

Clay is building a coding pipeline on Prism workflows. A build compiles a plan's task dependencies into an acyclic outer graph, with one nested `workflowNode` per task, and runs independent tasks in parallel. A brainstorm is a workflow in which the interviewer, native or external, asks the user questions turn by turn. These five items are the gaps Clay found while designing it and running its feasibility spikes. The Clay workaround for each one is listed, so none of them blocks Clay, but each workaround costs something.

---

## 1. Bug: concurrent suspensions in one run overwrite each other; one suspension halts independent branches

### Observed (source, 0.14.0)

1. **The run keeps only one suspension descriptor.** In `packages/extensions/workflows/src/run/node-execution.ts:229`, a suspending node runs `state.suspension = descriptor`. A second node that suspends in the same wave replaces the first one's descriptor, together with its `reason`, `data` and `resumeSchema`.
2. **Resume releases every suspended node with one input.** In `run/main.ts:353`, `if (status === "suspended" && resumeRecord?.decision === "approve") status = "ready";` runs for **every** suspended node. Only the node named in the single descriptor receives `resume.input` (`run/node-execution.ts:358`, `state.resume?.nodeId === nodeId`). The other node runs again without its answer.
   - For a suspended `agentNode` this either re-asks the same question or resumes the child with no decision batch. `run/main.ts:351` treats any suspended agent node as `sameSession`, and `agent-node.ts:215` requires the complete `Decision[]` batch.
3. **A suspension stops independent branches from starting.** In the Kahn scheduler (`run/scheduler.ts:118`), `while (state.ready.length > 0 && state.running.size < concurrency && state.status === "running")` stops starting ready nodes as soon as any node sets `state.status = "suspended"`. Nodes already running finish; nothing new starts. One branch waiting for a human, or for a quota reset, freezes every unrelated branch.

### Reproduction (offline)

```ts
const wf = defineWorkflow({ id: "two-suspends", revision: "1",
  nodes: {
    a: functionNode({ execute: () => suspend({ reason: "ask_a", data: { q: "A?" } }) }),
    b: functionNode({ execute: () => suspend({ reason: "ask_b", data: { q: "B?" } }) }),
    c: functionNode({ execute: async () => { await sleep(50); return "c" } }),
    d: functionNode({ execute: () => "d" }),        // depends on c only
  },
  edges: [["c", "d"]],
});
const r = await runWorkflow(wf, {}, { checkpoints });
// Expected: two pending suspensions (a, b); c and d complete.
// Actual:   r.suspension is a single descriptor (a or b, whichever wrote last); d never starts.
await resumeWorkflow(wf, { runId: r.runId }, { checkpoints, resume: { decision: "approve", input: "answer-for-a", expectedVersion } });
// Actual: both a and b become ready; only the descriptor's node receives the input.
```

### Requested

- **Per-node suspensions.** The checkpoint holds `suspensions: Record<nodeId, SuspensionDescriptor>`. `RunResult` exposes all of them. Keep `suspension` as a deprecated alias for the first, so existing hosts keep working.
- **Resume by node.** `resumeWorkflow(def, { runId }, { resume: { nodeId, decision, input, expectedVersion } })` releases that node only; the other suspended nodes stay suspended. `nodeId` may be omitted only when exactly one suspension is pending.
- **Branch-local suspension.** A suspended node blocks only its own successors. The scheduler keeps starting other ready nodes. The run reaches `status: "suspended"` only when nothing is ready or running and at least one suspension is pending.
- **Nested runs.** A `workflowNode` whose child run holds several suspensions surfaces them all with child-qualified ids, for example `t3/await`.
- **Events.** `workflow.suspended` is emitted once per node, so hosts can show each pending request separately.

### Acceptance

- The reproduction ends with two pending suspensions while `c` and `d` succeed.
- Resuming `a` leaves `b` suspended, and resuming `b` then completes the run.
- A suspended `agentNode` next to a suspended function node: each resumes with its own input.
- Durable resume after SIGKILL restores every pending suspension.
- A checkpoint written by the single-descriptor version still resumes.

### Clay workaround until then

Builds never suspend. A task waiting for quota waits **inside** its node (an abortable timer, re-armed by durable resume), and agent runs use `interactive: false`. Cost: a waiting branch holds a concurrency slot, and a build whose branches are all waiting still holds its host slot.

---

## 2. Feature: a tool result that ends the run after its round

### Need

A brainstorm interviewer calls `brainstorm_ask` to post questions to the user. The answers arrive later, as the next turn of the same session. After the tool returns, the run should end: no more provider rounds and no more tool calls. This applies to native agents and to external CLIs on `driver-process`.

### Observed

No tool result can end the run. The only stop reasons come from the provider round (`src/agent-session/session/provider-round.ts:88-92`), limits or abort. An abort is not equivalent: it marks the run aborted and gives in-flight calls `tool_aborted`.

### Requested

- A tool result field `endRun: { reason: string }` (or `control: "end_run"`). The kernel finishes the current round, records every result, makes no further provider call, and ends the run with stop reason `tool_end_run` and the given reason. The session stays resumable, and the next run continues normally.
- Only a tool whose definition declares it may end the run (for example `effects` includes `"end-run"`, or `endsRun: true` on the definition), so an untrusted tool cannot cut runs short.
- **Driver agents.** When a Prism-served tool (`prismTools` over the broker's MCP endpoint, or the json-rpc `item/tool/call` bridge) returns `endRun`, the driver ends the vendor turn using the adapter's existing controls: the abort ladder's interrupt step (Claude Code SIGINT ends the current turn; Codex `turn/interrupt`; Antigravity closing stdin after the current turn). It then records the vendor resume state as for any completed turn.
- The driver run result carries the same stop reason.

### Acceptance

- **Native agent:** a tool returning `endRun` produces no further provider call, and the next `session.run` continues the conversation.
- **Driver (scripted-CLI conformance):** the turn ends, resume state is archived, and the next run resumes the vendor conversation.
- **Undeclared tool:** a tool that does not declare the capability has `endRun` ignored, with a note.

### Clay workaround until then

The tool's result tells the model to end its turn, and Clay's `tool.call` hook denies every further call in that run (`brainstorm_turn_ended`). Gap: Codex's read-only built-in tools are not gated through Prism, so Codex may read a little more before it stops.

---

## 3. Feature: `profile_busy` pacing for every `agentNode`

### Observed

Only `fanOut` items re-queue on the driver kit's `profile_busy` (`nodes/fan-out.ts:8-25`). A plain `agentNode` that runs in parallel with a sibling on the same profile fails with `profile_busy` (`nodes/agent-node.ts:159-162`). In a parallel graph without `fanOut`, two independent nodes routed to one CLI profile with `maxConcurrentRuns: 1` therefore fail one of the nodes. Clay's build graph cannot use `fanOut` because fan-out items cannot suspend (`run/node-execution.ts:434`).

### Requested

- The same pacing for every `agentNode`: on `profile_busy`, release the scheduler slot, wait until a run on that profile ends or a bounded backoff passes (reusing `maxProfileBackoffMs`), and start again. It is never surfaced as a failure and never counted as a node retry.
- Opt-out per node (`agentNode({ profilePacing: false })`) for hosts that prefer to fail fast.

### Acceptance

- Two parallel `agentNode`s on one profile with `maxConcurrentRuns: 1` both succeed, one after the other, with no `profile_busy` failure.
- `profile_principal_mismatch` and any other driver error still fail the node.

### Clay workaround until then

Before every agent node, Clay acquires a per-agent slot sized by `maxConcurrentRuns`, inside the node.

---

## 4. Feature: delegate children backed by a host-supplied `Agent`

### Need

Clay's interviewer usually runs on the native Prism agent. The owner wants that native agent to hand specific analysis jobs to an external CLI as a sub-agent. Examples: a codebase deep-dive on named paths, evaluating the options for a pending decision, library documentation research, and architecture-impact assessment. The native agent then cites the CLI's report. This is especially needed when a CLI cannot be the interviewer itself, because it fails the interactive question round trip, but is still the model the user wants doing the analysis.

### Observed

`@arnilo/prism-extensions/delegate` children are sessions of the parent's **own** agent, running on its own providers ("A child is a session of the agent that loaded this package… No second agent is built", `packages/extensions/delegate/README.md:36`). A child cannot be a `driver-process` agent, a `connectAgent` proxy or an A2A agent, even though workflows already accept any `Agent` in `agentNode`.

### Requested

- **Configure the child with an agent.** In code config, `children.<name>.agent: Agent` (or `agent: () => Agent | Promise<Agent>`). The child then runs as a session of **that** agent, linked to the parent session (`SessionLinks`, `depth + 1`), instead of a session of the parent's agent. JSON config can reference a host-registered agent by name, through a service such as `delegate.agents.register(name, agent)`.
- **Same guarantees as today:**
  - `maxConcurrent` queueing, `queueTimeoutMs`, `limits` and ceilings;
  - `resultMaxChars` and paging, `report` modes and `delegate.activity` events;
  - `hidden`, the `delegate` service, and `effects: ["external"]` on the tools.
- **Mapping to the driver spec:**
  - `instructions` → `systemPrompt`;
  - `tools.only`, `inherit` → `prismTools` / `builtinTools` (a read-only allow-list must be expressible);
  - `model` → `model` (on the child's agent, not the parent's providers);
  - `limits` → driver limits plus kernel wall and tool-round limits.
- **Interaction.** A child's approval requests follow the parent's policy, or are denied when the run is `interactive: false`. They never open a terminal.
- **Isolation.** `isolation: "worktree"` binds the worktree to the external child's session through the `workspace` service, which the driver already resolves per session.
- **Usage and origin.** The child's usage, including adapter-reported subscription usage, is charged to the parent run. Events carry `origin.executedBy: "external"` and the adapter name.
- **Memory.** No memory tiers are created for an external child, since it has no Prism-side memory.

### Acceptance

- A native parent delegates to a `stream-cli` reference-adapter child (scripted CLI) and receives its bounded report.
- `tools.only` with a read-only list produces a driver launch with no write tools.
- `interactive: false` denies the child's approval request without suspending.
- Usage appears on the parent run.
- An existing same-agent child is unchanged.

### Clay workaround until then

Clay adds its own tool on the native interviewer, `delegate_analysis { job, brief, paths? }`, which runs a one-shot read-only, non-interactive turn on the routed external CLI and returns a bounded report. It will be removed in favour of `delegate` once this ships.

---

## 5. Bug: an aborted driver run resolves as `completed`, with no `abortReason`

### Observed (live, 2026-11-26)

Found in Clay's plan 215 spike S1. Evidence is in `test-plan/artifacts/215-dev-system/spikes/results/s1-claude.json` (`driverAbort`) and `s1-results.md` (finding F1).

- **Setup.** A `processDriver` agent runs a Claude Code adapter (`claude` 2.1.332, `jsonl-stream`, abort ladder `[SIGINT, SIGTERM]`). It is told to run `sleep 60` with the Bash tool.
- **Abort.** At the first `tool.started` event, the host calls `session.abort("spike abort")`.
- **Result.** The vendor process is reaped correctly: the run settles 2.9 s after the abort, at `graceMs` 3000 and at 8000, and no `sleep` process is left behind. But the `RunResult` has `status: "completed"` and no `abortReason`. The same happened in both runs.
- **Expected.** `status: "aborted"` and `abortReason: "spike abort"`, as for a native-loop run.

### Cause (source, `@arnilo/prism-hosts@0.14.1`)

`packages/hosts/driver-process/src/driver.ts`, `converse`, treats an abort as a normal return:
- it returns `false` when the signal is already aborted at entry (`:224`);
- it leaves the frame loop on abort (`:273`) and returns `ended && !run.signal.aborted` (`:288`);
- it swallows a thrown error on abort: `catch { if (run.signal.aborted) return false; … }` (`:290`).

`runAdapter` then skips the archive and resolves normally. The loop slot therefore reports success to the kernel, and the run is recorded as completed even though the signal fired.

### Requested

- **Status.** A driver run whose `run.signal` aborted resolves as aborted: the loop throws the signal's reason, or reports the abort through `RunController`, so `RunResult.status` is `"aborted"`, `abortReason` is set, and the ledger's run record matches.
- **Unchanged parts.** Keep the abort ladder, the `graceMs` and SIGKILL deadlines, and the "no archive on abort" rule.
- **Conformance.** `adapterConformance`'s `abort` leg also asserts `status: "aborted"`, not only that the binary exits within the grace bound.

### Acceptance

- The scripted-CLI conformance `abort` leg ends with `status: "aborted"` and the given `abortReason`.
- Aborting before the process starts (the signal is already aborted at `converse` entry) also reports `aborted`.
- A run that reaches `turnEnd` before the abort arrives still reports `completed`.

### Clay workaround until then

Clay keeps its own record of every abort it requests, from its own `AbortController` or a cancel flag on the build or sub-task. It classifies a driver run as cancelled from that record, never from `RunResult.status`. Cost: every caller of a driver agent has to carry that bookkeeping, and an abort Clay did not issue (for example, agent dispose) is invisible to it.

---

## Already available (no request)

**`web_search`.** `@arnilo/prism-tools@0.14.0` `web` already registers `web_search` (`packages/tools/web/README.md:31,57`):

- **Keyed backends:** `brave`, `exa`, `tavily` and `kagi`.
- **Keyless backends:** `searxng`, a self-hosted origin, and `obscura`, a local binary that searches the DuckDuckGo HTML page.
- **Fetch:** keyless `native` `web_fetch`.
- **Domain rules:** `domains` allow and block lists.

Clay will load it for native research and interviewer runs, with the backend the user configures. No change is requested.
