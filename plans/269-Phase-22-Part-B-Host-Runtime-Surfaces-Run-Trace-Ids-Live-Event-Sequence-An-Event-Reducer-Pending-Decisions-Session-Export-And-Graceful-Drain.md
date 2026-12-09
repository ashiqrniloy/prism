# Phase 22 Part B — host runtime surfaces: run trace ids, live event sequence numbers, an event reducer, pending-decision listing, session export and import, and graceful drain

## Objectives

- Give hosts the runtime surfaces the 2026-12-05 review found missing (REPORT §7.1 rows for the event reducer, sequence numbers, run trace id, pending-decision listing, session export/import, and the graceful-drain and health/readiness half of the "Host kit" row; the "Feature suggestions" of `areas/kernel-run.md` and `areas/hosts-protocol.md` except the A2A bullets):
  - **Run trace id end to end (absorbs kernel-run K10).** The review said `traceId` "is typed on four ledger records and never written". On today's tree the four fields (`src/contracts-core/persistence.ts:77, 92, 108, 142`) are on `RunFeedbackRecord`, `AppendRunFeedbackInput`, `RunFeedbackQuery` and `EvaluationRecord` — the feedback and evaluation records — not on the run ledger. `RunOptions` (`src/contracts-protocol.ts:74-140`), `RunRecord` (`:747`), `AgentEventRecord` (`:772`), `ToolCallRecord` (`:847`) and `UsageRecord` (`:880`) have no trace field, and the SQLite `prism_runs` table has no column for one (`packages/extensions/store-sqlite/src/ddl.ts:103-122`). So a host cannot join a run, its children, its ledger rows and its feedback by one id.
  - **Sequence numbers on live events.** Only `AgentEventRecord.sequence` (optional, `:778`) and `DurableAgentEventRecord.sequence` (`:790`) carry a position, and the kernel's own `recordToLedger` writes no `sequence` (`src/agent-session/session.ts:1263-1275`). A subscriber under `overflow: "drop_oldest"` or `"drop_newest"` loses events silently (`src/agent-session/event-subscriber.ts:96-102`), so a client cannot see a gap.
  - **An event reducer for UIs** (`AgentEvent[]` → messages, tool calls, pending decisions, usage). No reducer is exported from the kernel or the host libraries; AG-UI has its own mapper and projectors for its wire (`packages/hosts/ag-ui/src/ag-ui-mapper.ts`, `projectors.ts`), and every other client writes its own fold.
  - **Pending-decision listing.** A host learns a suspended session's approval ids only from that session's `run.suspended` event; the reference host's `resume` finds sessions through `sessionIndex(storePath).list()` and its 20 newest (`apps/prism-agent/src/cli/resume.ts:15-20`). Backlog "A read of a stored session's pending decisions" (`plans/backlog.md:1823`, P3) asks for `agent.sessions.pending(id)`.
  - **Session export and import between stores, and a JSONL → SQLite/Postgres migrator**, on `readJsonlSessionEntries` (`packages/extensions/store-jsonl/src/jsonl-store.ts:514`) and `SessionStore.appendMany` (`src/contracts-core/session.ts:105`).
  - **Graceful drain and health/readiness on every handler.** Today `close()` stops at once: remote's network transport closes every connection and calls `server.stop(true)` (`packages/hosts/remote/src/transports/network.ts:261-266`), and the AG-UI handler has no close at all; no host library serves a health or readiness route.
  - **The remaining `hosts-protocol` features**: remote re-authentication and token expiry on long-lived WebSocket/SSE connections (auth runs once at upgrade, `network.ts:112-127`), admin calls to list and abort runs across principals, and a per-principal run quota; the scheduler's sweep for firings stuck `running`, per-schedule firing history, and a lease by default (`leases` is optional, `packages/hosts/headless/src/scheduler/index.ts:25,141-150`); MCP server modern-era elicitation (on the 2026 era `elicitInput` throws, so mid-run package elicitation answers `unavailable`, `packages/hosts/mcp-server/README.md:181-184`).

## Expected Outcome

- `RunOptions.traceId` (or one generated per run) is stamped on `run.started`, `RunResult`, and every `RunRecord`, `AgentEventRecord`, `ToolCallRecord` and `UsageRecord` the run writes; a child run started with `chargeTo` inherits it; SQLite and Postgres store and filter runs by it; observability uses it as the OpenTelemetry trace id when it is W3C-shaped.
- Every event a run emits carries `seq`, strictly increasing per run from 1; the kernel's ledger rows carry the same number as `sequence`; a client sees a dropped event as a gap, and a merged delta says which numbers it absorbed.
- `@arnilo/prism-hosts/reducer` exports `reduceAgentEvent(state, event)` and its state type, with no runtime import of the kernel, so a browser UI can use it.
- `agent.sessions.pending(id)` returns a stored session's pending decisions; `agent.sessions.list({ suspended: true })` pages the suspended sessions on stores that declare `listSuspended`; the reference host gains `prism-agent pending` and `prism-agent sessions`.
- `exportSession`, `importSession` and `copySessions` move sessions between any two stores; `examples/migrate-sessions.ts` moves a JSONL directory into SQLite.
- `@arnilo/prism-hosts/kit` exports `createHostLifecycle`; AG-UI, remote, A2A, the MCP web handler and devtools refuse new work while draining, let in-flight runs finish within a bound, and serve `/healthz` and `/readyz`; ACP, the scheduler, channels, the reference host's `serve` and the `server` scaffold drain on SIGTERM.
- Remote connections close or re-authenticate when their credential expires; admins can list and abort runs; a principal's concurrent runs are capped. The scheduler sweeps stuck firings, keeps a bounded firing history, and needs a lease store unless the host opts out. `serveMcp` answers mid-run package elicitation on the modern era through a parked request.

This plan implements roadmap **Phase 22 Part B** (entry written by plan 268 Task 2; Phase 22 is not in `roadmap.md` until that task lands). It changes kernel contracts — `RunOptions.traceId`, a trace field on four ledger record types and `run.started`, `seq` on live events, `SessionIndex.pending`, a session-list filter and store capability, and new session export/import functions — so **Task 1 is the phase review** for this plan (plan 268 Task 1 reviews the phase as a whole). **Released after 0.15.0; no version bump or publish.**

Dependencies: plan **255** Task 12 (`RunScope` replaces the session's `active*` fields) before Tasks 2–3, which keep the per-run trace id and sequence counter on that scope; plan **255** Task 2 (closed subscribers leave the set) before Task 3. Plan **262** Task 2 (the kit subpath) before Task 7, Task 3 (the session registry) before Tasks 7–8, Task 4 (`pendingSuspensionOf` exported, the pending mapping in the kit) before Task 5. Plan **247** Task 5 (scheduler `onError`) before Task 10. Plan **254** (`hosts-protocol HP-S4` per-method `authorize` in remote; `hosts-protocol HP-08` MCP ownership) before Tasks 9 and 11. Plan **262** Task 6 (MCP approvals resume through sealed `requestState`) before Task 11, which reuses its codec. Plan **268** Tasks 4, 6 and 15 (CLI kit, `server` scaffold, `prism-agent serve`) before Task 8, which wires drain into them. Plan **261** (stores remaining) edits the same SQLite/Postgres persistence files as Tasks 2 and 5; run after it.

Placed elsewhere and not planned here: the shared host kit and its session registry with idle TTL (plan 262); idle session eviction and `await using` (kernel-run K17, plan 255 Task 5); resume claim and lease for suspensions (kernel-run K1, plan 241 Task 9); hook time limits, tool result offload and per-tool budgets (kernel-run K8 and K11, plan 276); durable AG-UI interrupts (`hosts-protocol HP-06`, plan 262 Task 4; A2A's task registry goes with the A2A features to plan 270); remote per-method `authorize` (`hosts-protocol HP-S4`, plan 254) and `sessions.close` (plan 247 Task 4); the scheduler's error hook (plan 247 Task 5); MCP server tenant ownership (`hosts-protocol HP-08`, plan 254), command allow-list (plan 247 Task 8: no agent command becomes an MCP prompt unless the host lists it) and session TTL (plan 262 Task 3); A2A push notifications, `ListTasks`, card verification and the OpenAI-compatible endpoint (plan 270). The host-builder-app event-reducer bullet's "small TUI example" is not planned (roadmap "Out of scope": no TUI in the kernel or the reference host; plan 268 Task 2 records it).

There are no reproducing probes for features; kernel-run K10 was confirmed by grep, and Task 2's first test is that grep turned into an assertion.

Cost knobs: Task 2 adds one optional column and index on `prism_runs`; Task 3 adds one integer per event; Task 5's `listSuspended` adds one column maintained on append in SQLite and Postgres; Task 7's `drainTimeoutMs` (default 30,000) keeps a process alive up to that long after SIGTERM; Task 10's firing history keeps the last `historyLimit` (default 20) firings per schedule; Task 11's parked requests hold a live run in memory up to `parkedTtlMs` (default 300,000). Each is a host setting with a documented default and a row in `docs/limits.md`.

## Tasks

- [ ] Task 1: Phase review (read-only)
  - Acceptance Criteria:
    - Functional: The task note records, citing `file:line` on the tree after the plans named in the header:
      - (a) **Run trace id.** Every `traceId` in `src/` and the store packages (`timeout 60 git grep -n "traceId\|trace_id"`), confirming the correction above (feedback and evaluation records only); where `run.started` and `RunResult` are built (`src/agent-session/session/assemble.ts:360-370`, `persist.ts:340-355`); how `chargeTo` reaches the ancestor's run (the `RunScope` of plan 255); the store DDL and migration lists for `prism_runs`, `prism_events`, `prism_tool_calls`, `prism_usage` in SQLite and Postgres and how a column is added (`packages/extensions/store-sqlite/src/migrations.ts`); the run-ledger conformance kit (`src/testing/run-ledger-conformance.ts`); how observability picks a trace id (`packages/extensions/observability/src/instrumentation.ts:150-180, 335-345`).
      - (b) **Live sequence.** `dispatchEvent`, `observeOnly`, `emitBetweenRuns` and `recordToLedger` (`src/agent-session/session.ts:1210-1290`); every event type that carries `runId` and those that do not (session lifecycle, `background.*`, agent-scoped events); the subscriber's coalescing of `message.delta` and `tool.progress` (`event-subscriber.ts`, `coalesce.ts`); every host that forwards events (`remote` `run.event`, AG-UI mapper, devtools, ACP) and whether any re-serialises events in a way that would drop a new field; whether a durable event source assigns `sequence` itself (`AgentEventSource` implementations) so the kernel's number would conflict.
      - (c) **Reducer.** What the AG-UI mapper and projectors, devtools' UI and the remote client already fold, so the reducer's state shape matches them; what a pending decision looks like in `run.suspended` and in plan 262's `pendingFromRunSuspended`.
      - (d) **Pending listing.** `SessionIndex` (`src/contracts-core/agent.ts:204-213`), `createSessionIndex` (`src/agent/sessions.ts:54-95`), `SessionStoreCapability` (`src/contracts-core/session.ts:199`), the `listSessions` implementations (memory, JSONL, SQLite, Postgres) and where a session's tip is known on append in each (for a `suspended` marker), `pendingSuspensionOf` after plan 262 Task 4, and `PendingDecision`'s shape.
      - (e) **Export/import.** `SessionEntry` fields that tie an entry to its store (ids, `parentId`, ownership, idempotency keys), `appendMany`'s all-or-nothing rule and its missing tip check (`src/contracts-core/session.ts:99-105`), what each store does when an entry id already exists, and `readJsonlSessionEntries`'s quarantine output.
      - (f) **Drain.** Each host's request entry and `close()`: AG-UI handler (no close), remote network (`network.ts:255-266`), A2A `serve.ts`, MCP web handler (`mcp-server/src/server.ts`), devtools `serve.ts:98`, ACP `serve.ts:123`, headless scheduler `stop()`, channels adapters' `close()`; which already track in-flight runs.
      - (g) **Remote, scheduler, MCP.** Remote `authenticate` result type and where the principal is bound per connection (`network.ts:112-140`), plan 254's per-method `authorize`; the scheduler's state row (`scheduler/state.ts`, `lastFiring`), `holdFiringLease` (`scheduler/lease.ts`); the MCP SDK's modern-era elicitation surface (`input_required`, request state) as plan 262 Task 1 (d) recorded it.
      - (h) **Kernel placement proof** for each kernel addition: `RunOptions.traceId` and the record fields (run options and the ledger are kernel contracts; no hook can stamp a field on records the kernel writes; observability, evals and every store need it); live `seq` (events are a kernel contract, `docs/events.md`; a package cannot number events another package or the kernel emits); `SessionIndex.pending` and the `suspended` list filter (the session index is the kernel's host API over the store slot, roadmap §2.3; the tip rule is the kernel's `pendingSuspensionOf`); `exportSession`/`importSession`/`copySessions` (pure functions over the `SessionStore` contract, like `createSessionIndex`; needed by every store package's migration path and by hosts). The reducer, the drain lifecycle and the remote/scheduler/MCP features are host-library work and need no proof.
      - (i) **Assumptions the later tasks make**, each confirmed or corrected (one line per task 2–11), and a verdict.
    - Performance: n/a — read-only.
    - Code Quality: Each correction is written as "Task N assumed X; the code does Y; Task N changes to Z".
    - Security: Records whether any new field can carry host data across tenants (a host-supplied `traceId` is stamped on rows of the run's own scope only; `seq` reveals event counts to the run's own subscribers).
  - Approach:
    - Documentation Reviewed:
      - `code-reviews/2026-12-05-non-memory/REPORT.md` §7.1; `areas/kernel-run.md` (K10 and "Feature suggestions"), `areas/hosts-protocol.md` ("Feature suggestions")
      - `roadmap.md` §2.3, §2.4, §2.8; `docs/events.md`, `docs/agent.md`, `docs/host.md`
      - Plans 241 Task 9, 247 Tasks 4–5 and 8, 254, 255 Tasks 2, 5 and 12, 261, 262, 268
    - Options Considered:
      - Skip the review because plan 268 Task 1 reviews the phase — rejected: this plan changes five kernel contracts and the phase review records them one line each only.
    - Chosen Approach:
      - Read, record, confirm or re-cut Tasks 2–11.
    - API Notes and Examples:
      ```bash
      timeout 60 git grep -n "traceId\|trace_id" -- src packages/extensions
      timeout 60 graft callers recordToLedger --depth all
      timeout 60 graft callers createSessionIndex --depth all
      ```
    - Files to Create/Edit:
      - `plans/269-…md`: the task note only
    - References:
      - kernel-run K10 (correction: the four fields are on feedback and evaluation records); REPORT §7.1
  - Test Cases to Write:
    - none — read-only
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no
    - Docs pages to create/edit:
      - none
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: A run trace id end to end
  - Acceptance Criteria:
    - Functional:
      - `RunOptions.traceId?: string` (1–128 printable ASCII characters; anything else fails the run before any event with `AgentConfigError` `invalid_trace_id`). Absent, the kernel generates one per run: 32 lowercase hex characters, so it is a valid W3C trace id.
      - A run started with `chargeTo` and no `traceId` takes the ancestor's active run trace id; with no active ancestor run, it generates one.
      - The trace id is stamped on `run.started` (`traceId`), `RunResult.traceId`, and on every `RunRecord`, `AgentEventRecord`, `ToolCallRecord` and `UsageRecord` the run writes (new optional `traceId` field on each). Resume and continue keep the suspended or checkpointed run's trace id (stored in the run state) unless the caller passes a new one.
      - `RunQuery.traceId?: string` filters runs. SQLite and Postgres add a nullable `trace_id` column to `prism_runs` with an index `(tenant_id, trace_id)`, written by `appendRun` and read by `queryRuns`, through a new migration in each store; the events, tool-call and usage tables keep it in their existing row JSON (Task 1 (a) records whether each has a JSON column; where none exists a nullable column is added in the same migration). The run-ledger conformance kit asserts the field round-trips.
      - Observability: when the run's trace id is 32 hex characters and not all zeros, the run span uses it as its OpenTelemetry trace id (instead of `hex(32)`, `instrumentation.ts:156`); otherwise it records it as attribute `prism.trace_id`.
      - The delegate package passes nothing new: `chargeTo` already reaches the child (`packages/extensions/delegate/src/runtime.ts:318,360`), so inheritance covers it.
    - Performance: One string per record; one indexed column per run row.
    - Code Quality: The trace id lives on plan 255's `RunScope`; no module global. Feedback and evaluation records keep their existing `traceId` fields, now fillable from `RunResult.traceId`.
    - Security: A host-supplied trace id is validated and length-bounded; it is not a secret and is not redacted; it never widens ownership.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-protocol.ts:74-140` (`RunOptions`, `chargeTo` doc), `:744-800`, `:847-897`; `src/contracts-core/persistence.ts:60-150, 320-345`
      - `src/agent-session/session/assemble.ts:360-370`, `persist.ts:340-355`, `session.ts:1263-1290`
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence}.ts:100-125, 780-800`; `packages/extensions/store-postgres/src/{ddl,persistence}.ts:111, 683-700`
      - `packages/extensions/observability/src/instrumentation.ts:110-180, 335-345`, `propagation.ts:29-33`
      - W3C Trace Context (trace-id: 32 lowercase hex, not all zeros)
    - Options Considered:
      - Stamp only `RunRecord` and join everything else by `runId` — rejected: a ledger reader without the run table (event-only exports) loses the trace; the review asked for every row.
      - Use the observability package's generated trace id — rejected: it exists only when the package is loaded; the kernel must own the id so a host without observability still has it.
    - Chosen Approach:
      - A kernel run trace id, generated or host-supplied, inherited through `chargeTo`, stamped on every row and the run events.
    - API Notes and Examples:
      ```ts
      const result = await session.run("summarise", { traceId: incomingTraceparent.traceId });
      const page = await store.queryRuns({ traceId: result.traceId });
      ```
    - Files to Create/Edit:
      - `src/contracts-protocol.ts`, `src/contracts-core/persistence.ts`, `src/agent-session/session/{assemble,persist}.ts`, `src/agent-session/session.ts` (or plan 255's `run-scope.ts`), `src/agent-run-state.ts` (trace id in stored state), `src/testing/run-ledger-conformance.ts`
      - `src/__tests__/run-trace-id.test.ts`: new
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence}.ts`, `packages/extensions/store-postgres/src/{ddl,migrations,persistence}.ts` (migration file names tentative), their tests
      - `packages/extensions/observability/src/instrumentation.ts`, `src/__tests__/trace-id.test.ts` (in the package): new
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`: `bun scripts/release.mjs gate --update-baseline` (additive; diff in the note)
      - `packages/hosts/host-builder/data/api.json`: regenerate
      - `docs/agent.md` (`RunOptions.traceId`), `docs/events.md` (`run.started.traceId`), store READMEs (column, migration), `packages/extensions/observability/README.md`, `CHANGELOG.md`
    - References:
      - kernel-run K10; REPORT §7.1 "Run trace id end to end"; kernel-run feature bullet "Run trace id end to end"
  - Test Cases to Write:
    - `run_ledger_records_carry_trace_id` (the K10 check as a test: a run writes run, event, tool-call and usage rows; each has the same `traceId`). Fails today (no field).
    - `child_run_inherits_trace_id_through_charge_to`.
    - `resume_keeps_the_suspended_runs_trace_id`.
    - `invalid_trace_id_fails_before_any_event`.
    - `sqlite_and_postgres_query_runs_by_trace_id` (Postgres leg under `PRISM_TEST_POSTGRES_URL`).
    - `observability_span_uses_w3c_trace_id`.
    - Run-ledger conformance passes for the memory, SQLite and Postgres ledgers.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a run option, record fields, an event field, a store column
    - Docs pages to create/edit:
      - `docs/agent.md`, `docs/events.md`; `packages/extensions/{store-sqlite,store-postgres,observability}/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Sequence numbers on live events
  - Acceptance Criteria:
    - Functional:
      - Every `AgentEvent` that carries a `runId` also carries `seq: number`, assigned in `dispatchEvent` before fan-out from a counter on the run's `RunScope`, starting at 1 and increasing by 1 per event of that run. Events without a `runId` (session lifecycle, agent-scoped, between-run `background.*`) carry no `seq`.
      - The kernel's `recordToLedger` writes the same number as `AgentEventRecord.sequence`, so a durable read and a live stream agree; a durable source that assigns its own positions keeps them (Task 1 (b) records any such source, and `docs/events.md` states which number wins).
      - A coalesced `message.delta` or `tool.progress` keeps the `seq` of the last event it absorbed and gains `seqFrom` (the first absorbed number), so a consumer can tell a merge from a loss. A subscriber under `drop_oldest`/`drop_newest` delivers events unchanged; the gap is visible from `seq`.
      - Hosts that forward events (remote `run.event`, devtools, ACP and AG-UI mapping inputs) pass the field through; AG-UI maps it into its event `rawEvent` only (its wire has no sequence field).
    - Performance: One integer increment and field per event.
    - Code Quality: The counter lives on the run scope; no second numbering in any host.
    - Security: n/a — a count of the run's own events, visible only to the run's subscribers.
  - Approach:
    - Documentation Reviewed:
      - `src/agent-session/session.ts:1210-1290`; `src/agent-session/event-subscriber.ts:1-130`, `coalesce.ts`
      - `src/contracts-protocol.ts:765-795` (`AgentEventRecord.sequence`, `DurableAgentEventRecord`)
      - `packages/hosts/remote/src/protocol.ts:84-85`, `packages/hosts/ag-ui/src/ag-ui-mapper.ts`, `packages/hosts/devtools/src/serve.ts`
      - kernel-run feature bullet ("only `DurableAgentEventRecord` has `sequence`")
    - Options Considered:
      - A per-session counter across runs — rejected: durable records number per run, and a per-run number lets a client resume from the durable source with the same value.
      - A synthetic `events.dropped` event from the subscriber — rejected: `event-subscriber.ts:103-105` records why the kernel does not inject synthetic events mid-run.
    - Chosen Approach:
      - Per-run `seq` on live events, the same number in the kernel's ledger rows.
    - API Notes and Examples:
      ```ts
      let last = 0;
      for await (const event of session.subscribe({ overflow: "drop_oldest" })) {
        if (event.seq !== undefined && (event.seqFrom ?? event.seq) > last + 1) markGap(last + 1, (event.seqFrom ?? event.seq) - 1);
        last = event.seq ?? last;
      }
      ```
    - Files to Create/Edit:
      - `src/contracts-protocol.ts` (event base fields), `src/agent-session/session.ts` (or plan 255's run scope), `src/agent-session/coalesce.ts`
      - `src/__tests__/event-sequence.test.ts`: new
      - `packages/hosts/remote/src/{wire,protocol}.ts` (pass-through check), `packages/hosts/ag-ui/src/ag-ui-mapper.ts` (`rawEvent`), their tests
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate
      - `docs/events.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "sequence numbers on live events"; kernel-run feature bullet "Sequence numbers on live `AgentEvent`s"
  - Test Cases to Write:
    - `run_events_carry_increasing_seq_from_one`.
    - `drop_oldest_subscriber_sees_a_gap_in_seq` (a slow subscriber with `maxQueuedEvents: 4`).
    - `coalesced_delta_carries_seq_from`.
    - `ledger_sequence_equals_live_seq`.
    - `events_without_run_have_no_seq`.
    - Remote and devtools suites stay green with the new field.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — two optional event fields
    - Docs pages to create/edit:
      - `docs/events.md`: `seq`, `seqFrom`, gaps under drop policies, relation to `sequence`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: An event reducer for UIs — `@arnilo/prism-hosts/reducer`
  - Acceptance Criteria:
    - Functional:
      - New host library subpath `@arnilo/prism-hosts/reducer` (`packages/hosts/reducer/`, `kind: "library"`) exports `initialAgentView()`, `reduceAgentEvent(view, event)` (pure; returns a new view) and the types `AgentView`, `ViewMessage`, `ViewToolCall`, `ViewPendingDecision`.
      - `AgentView` holds, per session: `messages` (user and assistant messages, assistant text built from `message.delta` and replaced by the final message), `toolCalls` by call id (`started` → `progress` → `completed` with status, result summary and duration), `pending` decisions from `run.suspended` (cleared by the next `run.started` on that session or a `decision.resolved`), `usage` totals (from usage-bearing events), `runs` by run id with status and `traceId` (Task 2), and `gaps` (seq ranges missing per run, from Task 3).
      - Unknown event types are kept in a bounded `other` list (last 100) and never throw.
      - The module imports `@arnilo/prism` types only (`import type`); a test bundles it with `Bun.build({ target: "browser" })` and fails on any `node:` or runtime kernel import.
      - Devtools' UI and the AG-UI reference renderer are not migrated in this task (Task 1 (c) records whether either can use it; Further Actions if so).
    - Performance: Each event is O(1) amortised in the view (maps by id); the view is bounded by the messages and calls of the sessions it holds.
    - Code Quality: One pure function with a table of handlers per event type; no I/O.
    - Security: The reducer holds what the host's subscription already redacted; it adds no field.
  - Approach:
    - Documentation Reviewed:
      - `docs/events.md` (event catalog); `packages/hosts/ag-ui/src/{ag-ui-mapper,projectors}.ts`, `packages/hosts/ag-ui/src/renderer/core.ts:66` (`reduceA2UiOps`, a UI reducer for A2UI ops only)
      - Plan 262 Task 4 (`pendingFromRunSuspended`)
      - host-builder-app feature bullet "Event reducer for UIs"
    - Options Considered:
      - Put it in the kernel root — rejected: no run path needs it, and the root imports `node:` modules a browser bundle refuses (references/prism.md §1: host-facing protocol code is a host library).
      - Put it in `@arnilo/prism-hosts/kit` — rejected: the kit holds server code (gate, body reader, SSE writer); a browser client should not bundle it.
    - Chosen Approach:
      - A small browser-safe library subpath.
    - API Notes and Examples:
      ```ts
      import { initialAgentView, reduceAgentEvent } from "@arnilo/prism-hosts/reducer";
      let view = initialAgentView();
      for await (const event of session.subscribe()) view = reduceAgentEvent(view, event);
      render(view.sessions[session.id]?.messages ?? []);
      ```
    - Files to Create/Edit:
      - `packages/hosts/reducer/src/{index,reduce,types}.ts`, `packages/hosts/reducer/src/__tests__/{reduce,browser-bundle}.test.ts`, `packages/hosts/reducer/README.md`, `packages/hosts/reducer/LICENSE`, `packages/hosts/reducer/bunfig.toml`: new
      - `scripts/bundles.json`, `packages/hosts/package.json` (`exports`, `files`), `packages/hosts/README.md`, `src/__tests__/packaging.test.ts` package list, `scripts/bundles.test.mjs`, `scripts/hosts-bundle.test.mjs`, `scripts/bundles-packed.test.mjs`
      - `examples/event-reducer.ts`: new (a mock-provider run folded into a view and printed); `examples/README.md`, `scripts/e2e-coverage.json`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate (additive)
      - `packages/hosts/host-builder/data/{api,examples}.json`: regenerate
      - `docs/index.md`, `CHANGELOG.md`, `packages/hosts/CHANGELOG.md`
    - References:
      - REPORT §7.1 "Event reducer for UIs"; host-builder-app feature bullet "Event reducer for UIs" (the TUI example is not planned: roadmap "Out of scope")
  - Test Cases to Write:
    - `reducer_builds_messages_from_deltas_and_final`.
    - `reducer_tracks_tool_call_lifecycle`.
    - `reducer_lists_and_clears_pending_decisions`.
    - `reducer_records_seq_gaps`.
    - `reducer_ignores_unknown_events_boundedly`.
    - `reducer_bundles_for_the_browser`.
    - `examples_demos_run_to_completion_and_emit_no_secret` covers `examples/event-reducer.ts`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new host library subpath
    - Docs pages to create/edit:
      - `packages/hosts/reducer/README.md`: new, package page structure
      - `docs/index.md`: link under "Host libraries"
      - `examples/README.md`, `CHANGELOG.md`
    - `docs/index.md` update: yes — "`@arnilo/prism-hosts/reducer`: a browser-safe reducer from agent events to messages, tool calls, pending decisions and usage."
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Pending-decision listing — `sessions.pending(id)`, a suspended filter, and `prism-agent pending`
  - Acceptance Criteria:
    - Functional:
      - `SessionIndex.pending(id)` → `readonly PendingDecision[]` (empty when the session is not suspended), reading one session's entries with the store's baseline `list(id)` (or `readBranchPath` when present) under the agent's ownership scope and applying `pendingSuspensionOf` (plan 262 Task 4). A session outside the scope or absent → `SessionNotFoundError`.
      - `SessionListQuery.suspended?: boolean`. With `suspended: true`, `list` returns only sessions whose tip is a pending suspension. A store serves it when it declares the new capability `listSuspended` (`SessionStoreCapability`); otherwise `list({ suspended: true })` throws `UnsupportedStoreCapabilityError("listSuspended")` — no scan fallback, as the index's rule says (`src/contracts-core/agent.ts:198-203`).
        - SQLite and Postgres maintain a nullable `suspended_at` on the session row, set when a `suspended_run` entry is appended at the tip and cleared when any later non-`package_state` entry is appended (one migration each; existing rows are backfilled by the migration from each session's leaf). The memory store computes it on its in-memory tip; JSONL keeps it in its session index (Task 1 (d) records the JSONL layout; if JSONL has no index, it does not declare the capability).
        - The store conformance suite gains the case for stores that declare the capability.
      - `SessionSummary.suspended?: true` is set on summaries a `listSuspended` store returns.
      - Reference host: `prism-agent sessions [--agent <name>] [--suspended] [--limit n]` and `prism-agent pending [--session <id>]` print one JSONL line per session or pending decision (`{ sessionId, approvalId, kind, tool?, summary }`) through the CLI kit (plan 268 Task 4); `resume` without `--agent` uses `sessions.get` instead of scanning 20 summaries (fixes the lookup plan 266 Task 4 patched).
    - Performance: `pending(id)` reads one branch; `list({ suspended: true })` is one indexed query on SQL stores.
    - Code Quality: One tip rule (the kernel's); the reference host deletes its own scan.
    - Security: Every read applies the agent's ownership scope; `PendingDecision` carries the redacted argument preview only.
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/agent.ts:198-213`, `src/contracts-core/session.ts:170-200`, `src/agent/sessions.ts:54-95`
      - `src/suspended-run.ts` (`pendingSuspensionOf`), plan 262 Task 4
      - SQLite/Postgres `listSessions` and session-row writes (Task 1 (d))
      - `apps/prism-agent/src/cli/resume.ts:15-20`; `plans/backlog.md:1823` "A read of a stored session's pending decisions"
    - Options Considered:
      - List through the run ledger (`queryRuns({ status: "suspended" })`) — rejected: the ledger is optional and a later run on the session does not clear an older run's status; the session tip is the truth.
      - Scan every session in the index — rejected: the index contract forbids a scan fallback.
    - Chosen Approach:
      - A per-session kernel read, a store-maintained marker for listing, and reference host commands.
    - API Notes and Examples:
      ```ts
      const page = await agent.sessions.list({ suspended: true, limit: 50 });
      for (const s of page.items) console.log(s.sessionId, await agent.sessions.pending(s.sessionId));
      ```
    - Files to Create/Edit:
      - `src/contracts-core/{agent,session}.ts`, `src/agent/sessions.ts`, `src/session-stores.ts` (memory store), `src/testing/` store conformance (file named in Task 1 (d))
      - `src/__tests__/sessions-pending.test.ts`: new
      - `packages/extensions/store-sqlite/src/{ddl,migrations,persistence}.ts`, `packages/extensions/store-postgres/src/{ddl,migrations,persistence}.ts`, `packages/extensions/store-jsonl/src/jsonl-store.ts` (capability or not), their tests
      - `apps/prism-agent/src/cli/{sessions,pending}.ts`: new; `apps/prism-agent/src/cli/{args,resume}.ts`, `bin/prism-agent.ts`, `apps/prism-agent/src/__tests__/pending.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism.txt`, `arnilo__prism-extensions.txt`: regenerate
      - `packages/hosts/host-builder/data/api.json`
      - `docs/agent.md` (sessions index), store READMEs, `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Pending-decision listing"; host-builder-app feature bullet "`prism-agent sessions` / `pending`"; backlog "A read of a stored session's pending decisions" (folded in)
  - Test Cases to Write:
    - `sessions_pending_returns_stored_decisions` (a suspended run, a new agent over the same store).
    - `sessions_pending_outside_scope_is_not_found`.
    - `list_suspended_returns_only_suspended_sessions` (memory, SQLite, Postgres leg).
    - `suspended_marker_clears_after_resume`.
    - `list_suspended_on_store_without_capability_throws`.
    - `prism_agent_pending_prints_decision_lines`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — index method, query field, store capability, reference host commands
    - Docs pages to create/edit:
      - `docs/agent.md`: `sessions.pending`, `suspended` filter, capability
      - `packages/extensions/{store-sqlite,store-postgres,store-jsonl}/README.md`; `apps/prism-agent/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Session export and import between stores, and a JSONL → SQLite/Postgres migrator
  - Acceptance Criteria:
    - Functional:
      - Kernel exports, beside `createSessionIndex`:
        - `exportSession(store, id, { ownership? })` → `AsyncIterable<SessionEntry>` in append order, refusing a session outside `ownership` (`SessionNotFoundError`).
        - `importSession(store, entries, { ownership?, onExisting: "fail" | "skip" })`: validates that the entries form one session with parent links inside the batch, that every entry is inside `ownership`, and that the target holds no entry of that session (`onExisting: "fail"` → `SessionImportError` `session_exists`; `"skip"` → returns `skipped`). Writes with `appendMany` when the store has it (all or nothing), else `append` in order with a final check; a partial write is reported with the last written id.
        - `copySessions({ from, to, ids?, ownership?, onExisting, onProgress? })`: copies the given ids, or every id `from.listSessions` pages through, and returns `{ copied, skipped, failed: [{ id, error }] }`; one failed session does not stop the rest.
      - Entry ids, parent ids, timestamps and ownership fields are kept byte-for-byte, so a copied session resumes in the target (a pending suspension stays resumable).
      - `examples/migrate-sessions.ts` copies a JSONL directory (`createJsonlSessionStore`) into SQLite (`store-sqlite`), then opens one migrated session with an agent on the mock provider and runs a turn; listed in `examples/README.md` and `scripts/e2e-coverage.json`.
      - Run-ledger rows are not part of session export (the tenant ledger export is plan 272); `docs/agent.md` says so.
    - Performance: Streams entries; memory bounded by one session's entries when the target has `appendMany` (it needs the whole batch), by one entry otherwise.
    - Code Quality: Pure functions over the `SessionStore` contract; no store-specific branches.
    - Security: Ownership is checked on both sides; nothing is re-stamped, so an import cannot move a session into another tenant unless the caller passes entries already in that scope (refused otherwise).
  - Approach:
    - Documentation Reviewed:
      - `src/contracts-core/session.ts:60-110` (`SessionStore`, `appendMany`), `src/agent/sessions.ts`, `src/session-stores.ts` (`entriesInScope`)
      - `packages/extensions/store-jsonl/src/jsonl-store.ts:340, 514` (`appendMany`, `readJsonlSessionEntries`), `store-sqlite/src/persistence.ts:735`, `store-postgres/src/persistence.ts:615`
      - Backlog "Append-only JSONL `appendMany` for an existing session" (`plans/backlog.md:1735`): unchanged; import creates sessions, it does not append to an existing one
    - Options Considered:
      - A `prism sessions migrate` CLI in the kernel — rejected: the kernel CLI cannot import store packages (references/prism.md §1); the example is the runnable migrator, and plan 268's scaffolds can call `copySessions`.
      - Re-stamp ownership during import — rejected: moving a session between tenants is a decision the caller makes explicitly by transforming entries, not a default.
    - Chosen Approach:
      - Three store-generic kernel functions and an example.
    - API Notes and Examples:
      ```ts
      import { copySessions } from "@arnilo/prism";
      const report = await copySessions({ from: jsonl, to: sqlite, onExisting: "skip" });
      ```
    - Files to Create/Edit:
      - `src/session-transfer.ts`: new; `src/index.ts` (exports), `src/__tests__/public-export-contract.test.ts` (root-export freeze, deliberately), `src/contracts-core/session.ts` (`SessionImportError`)
      - `src/__tests__/session-transfer.test.ts`: new (memory → memory, JSONL → SQLite, suspended session resumable after copy)
      - `examples/migrate-sessions.ts`: new; `examples/README.md`, `scripts/e2e-coverage.json`
      - `scripts/compat-baseline/arnilo__prism.txt`: regenerate; `scripts/budgets.json` (root export count, if the budget needs the new exports; diff in the note)
      - `packages/hosts/host-builder/data/{api,errors,examples}.json`
      - `docs/agent.md` (or the sessions section Task 1 names), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Session export and import between stores, and a JSONL → SQLite/Postgres migrator"
  - Test Cases to Write:
    - `exported_session_imports_identically` (entry ids and parents equal).
    - `copied_suspended_session_resumes_in_target`.
    - `import_into_existing_session_fails_or_skips`.
    - `import_refuses_entries_outside_ownership`.
    - `copy_sessions_reports_one_failure_and_continues`.
    - `examples_demos_run_to_completion_and_emit_no_secret` covers `examples/migrate-sessions.ts`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — kernel exports and an error class
    - Docs pages to create/edit:
      - `docs/agent.md`: export, import, copy; what is not included
      - `examples/README.md`, `CHANGELOG.md`
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Graceful drain and health/readiness in the host kit and every HTTP host
  - Acceptance Criteria:
    - Functional:
      - `@arnilo/prism-hosts/kit` exports `createHostLifecycle({ drainTimeoutMs = 30_000, ready?: () => Promise<boolean | { ok: boolean; detail?: string }> })` → `{ track(work: Promise<unknown>, abort: () => void): void; admit(): boolean; draining: boolean; drain(): Promise<{ finished: number; aborted: number }>; respond(request): Response | undefined }`.
        - `admit()` is false once `drain()` starts; a host then answers 503 with `Retry-After: 5` (or its protocol's busy error).
        - `drain()` waits for tracked work up to `drainTimeoutMs`, then calls each remaining `abort` (the run ends with abort code `host_draining`) and waits for those to settle (bounded by the same timeout once more).
        - `respond(request)` answers `GET /healthz` (200 `{ status: "ok" }` while the process runs) and `GET /readyz` (200 when not draining and `ready()` is ok; 503 with `detail` otherwise); any other path returns `undefined`. The paths are configurable (`healthPath`, `readyPath`).
      - AG-UI (`createAgUiHandler`), remote network transport, A2A `serveA2A`, the MCP web handler and devtools accept `lifecycle?: HostLifecycle`; each admits new runs through it, tracks each run with its abort, and serves `respond` before its own routing. Remote's and devtools' `close()` call `lifecycle.drain()` before closing connections when a lifecycle is given; without one, `close()` behaves as today.
      - An in-flight SSE or WebSocket stream stays open until its run ends or is aborted by the drain.
    - Performance: One set insert and delete per tracked run; health and readiness do no store I/O unless the host's `ready` does.
    - Code Quality: One lifecycle object; hosts pass it, they do not reimplement draining.
    - Security: Health and readiness bodies carry no internal detail beyond the host's `detail` string; they bypass auth only for these two paths and only when the host passes a lifecycle (documented).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/transports/network.ts:96-140, 255-266`, `dispatcher.ts:270-280`; `packages/hosts/ag-ui/src/handler.ts:129-190, 355-380`; `packages/hosts/a2a/src/serve.ts`; `packages/hosts/mcp-server/src/server.ts`; `packages/hosts/devtools/src/serve.ts:90-110`
      - Plan 262 Tasks 2–3 (kit, registry); `docs/operations.md` (replicas and fencing)
      - hosts-protocol feature bullet "Health/readiness and graceful drain on every handler; today `close()` aborts"
    - Options Considered:
      - Drain inside each host separately — rejected: five copies again, the pattern the kit removes.
      - Abort in-flight runs at once on SIGTERM — rejected: that is today's behaviour; a run that can finish in seconds is lost and must be recovered.
    - Chosen Approach:
      - A kit lifecycle every HTTP host accepts.
    - API Notes and Examples:
      ```ts
      const lifecycle = createHostLifecycle({ drainTimeoutMs: 20_000, ready: async () => store.ping() });
      const handler = createAgUiHandler({ agent, lifecycle });
      Bun.serve({ fetch: (request) => lifecycle.respond(request) ?? handler(request) });
      process.on("SIGTERM", async () => { await lifecycle.drain(); process.exitCode = 0; });
      ```
    - Files to Create/Edit:
      - `packages/hosts/kit/src/lifecycle.ts`, `packages/hosts/kit/src/__tests__/lifecycle.test.ts`: new; `packages/hosts/kit/src/index.ts`
      - `packages/hosts/ag-ui/src/handler.ts`, `packages/hosts/remote/src/transports/network.ts`, `packages/hosts/a2a/src/serve.ts`, `packages/hosts/mcp-server/src/server.ts`, `packages/hosts/devtools/src/serve.ts`, and each host's types and tests
      - `scripts/limits-inventory.json`, `docs/limits.md` (`drainTimeoutMs`; `--update` then `--emit-docs`)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate (additive)
      - `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/kit/README.md`, the five host READMEs, `docs/host.md`, `docs/operations.md` (rolling restart), `CHANGELOG.md`
    - References:
      - REPORT §7.1 "Host kit and host CLI kit … with graceful drain and health/readiness on every handler"; hosts-protocol feature bullet "Health/readiness and graceful drain"
  - Test Cases to Write:
    - `drain_lets_in_flight_run_finish_and_refuses_new` (AG-UI: one run in a slow tool; drain; a new request gets 503; the first run completes).
    - `drain_aborts_after_timeout_with_host_draining`.
    - `readyz_is_503_while_draining_and_healthz_stays_200`.
    - `remote_close_with_lifecycle_drains_first`.
    - `host_without_lifecycle_behaves_as_before` (each host).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a kit export and an option on five hosts
    - Docs pages to create/edit:
      - `packages/hosts/kit/README.md`; `packages/hosts/{ag-ui,remote,a2a,mcp-server,devtools}/README.md`
      - `docs/host.md`, `docs/operations.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Drain for ACP, the scheduler and channels, and in the reference host and the server scaffold
  - Acceptance Criteria:
    - Functional:
      - ACP (`serveAcp`), the headless scheduler and the channels adapters accept `lifecycle?: HostLifecycle`: ACP refuses a new `session/prompt` with its busy error while draining; the scheduler claims no new firing and lets running firings finish (a firing aborted by the drain is recorded `failed` with reason `host_draining`, through plan 247 Task 5's path); channels stop receiving new messages (Socket Mode / polling paused) and let in-flight replies finish.
      - `runHostCommand` (plan 268 Task 4) accepts `lifecycle` and calls `drain()` on the first signal before disposing the agent.
      - The reference host's `serve` (plan 268 Task 15) mounts `respond` and drains on SIGTERM; `schedule` drains on SIGTERM. The `server` scaffold template (plan 268 Task 6) mounts `/healthz`/`/readyz` and drains; `scripts/host-templates.test.mjs` asserts both routes.
    - Performance: as Task 7.
    - Code Quality: The same lifecycle object; no per-host drain code beyond admit/track calls.
    - Security: n/a beyond Task 7.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/acp/src/serve.ts:100-130`; `packages/hosts/headless/src/scheduler/index.ts:240-290, 370-395`; `packages/hosts/channels/src/{slack,telegram,discord,signal}.ts` (`close()`)
      - Plan 268 Tasks 4, 6, 15
    - Options Considered:
      - Leave stdio and scheduler hosts to stop at once — rejected: a scheduled job killed mid-firing is the case drain exists for.
    - Chosen Approach:
      - Extend Task 7's lifecycle to the non-HTTP hosts and wire it where the reference host and scaffold stop.
    - API Notes and Examples:
      ```ts
      const lifecycle = createHostLifecycle();
      const scheduler = createScheduler({ checkpoints, targets, ownership, leases, lifecycle });
      ```
    - Files to Create/Edit:
      - `packages/hosts/acp/src/serve.ts`, `packages/hosts/headless/src/scheduler/index.ts`, `packages/hosts/channels/src/{runtime,slack,telegram,discord,signal}.ts` (file list tentative until Task 1 (f)), their tests
      - `packages/hosts/cli/src/run.ts`
      - `apps/prism-agent/src/cli/{serve,schedule}.ts`, `apps/prism-agent/src/__tests__/serve.test.ts`
      - `templates/host-server/**`, `scripts/host-templates.test.mjs`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate
      - the host READMEs, `packages/hosts/cli/README.md`, `apps/prism-agent/README.md`, `CHANGELOG.md`
    - References:
      - REPORT §7.1 host kit row (drain on every handler); hosts-protocol feature bullet "Health/readiness and graceful drain"
  - Test Cases to Write:
    - `scheduler_drain_finishes_running_firing_and_claims_no_new`.
    - `acp_prompt_refused_while_draining`.
    - `channel_stops_receiving_while_draining`.
    - `run_host_command_drains_before_dispose`.
    - `reference_serve_drains_on_sigterm`; `server_scaffold_serves_health_and_ready`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — an option on three hosts and the CLI kit
    - Docs pages to create/edit:
      - `packages/hosts/{acp,headless,channels,cli}/README.md`, `apps/prism-agent/README.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Remote — credential expiry and re-authentication, admin run listing and abort, a per-principal run cap
  - Acceptance Criteria:
    - Functional:
      - `authenticate(request)` may return `expiresAt` (ISO time) with the principal. The network transport schedules a close of that connection at `expiresAt` with a `reauth_required` notice frame first; a client may send the new method `auth.refresh` with a new bearer token before then, which runs `authenticate` again and, if it returns the same principal id and kind, extends the connection's expiry; a different principal or a failure closes the connection with `unauthorized`. A run in flight at expiry is not aborted; its events still reach the connection until `run.settled`, then the connection closes.
      - Admin methods `admin.runs.list({ principal?, sessionId?, status? })` and `admin.runs.abort({ runId })` run only when the host passes `authorizeAdmin(principal, method)` and it answers true (on top of plan 254's per-method `authorize`); without the callback they answer `method_not_found`. `list` returns active runs from the dispatcher's run table (run id, session id, principal id, started at, trace id); `abort` aborts through the session with code `admin_abort`.
      - `limits.maxActiveRunsPerPrincipal` (default 4): a `run`, `sessions.resume` or `sessions.continue` beyond it answers `busy` with the limit named; plan 247 Task 4's `maxSessionsPerPrincipal` is unchanged.
      - `connectRemote` (the client) handles `reauth_required` by calling an optional `refreshToken()` the caller supplies, then `auth.refresh`.
    - Performance: One timer per connection with an expiry; one counter per principal.
    - Code Quality: Methods are added to `CLIENT_METHODS` (`packages/hosts/remote/src/protocol.ts:13-27`) and the method table; the capability list advertises `auth.refresh` and `admin`.
    - Security: An expired credential no longer keeps a socket authorised; admin calls are off unless the host authorises them; a principal cannot start unbounded concurrent runs.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/remote/src/transports/network.ts:96-140`, `protocol.ts:10-90`, `dispatcher.ts`, `limits.ts:1-30`, `connect.ts`, `auth.ts`
      - Plan 254 (`hosts-protocol HP-S4` per-method `authorize`), plan 247 Task 4 (registry, `maxSessionsPerPrincipal`)
      - hosts-protocol feature bullet "remote: per-method `authorize`, re-authentication or token expiry …, `sessions.close`, admin calls to list and abort runs, per-principal quotas"
    - Options Considered:
      - Close every connection on a fixed interval — rejected: it ignores the credential's own lifetime and breaks long runs for no reason.
      - Abort runs at expiry — rejected: the run was authorised when it started; ending its delivery at settle is enough.
    - Chosen Approach:
      - Expiry from the authenticator, an in-band refresh, admin methods behind a host callback, and a per-principal run cap.
    - API Notes and Examples:
      ```ts
      serveRemote({ agent, authenticate: async (req) => ({ principal, expiresAt: claims.exp }), authorizeAdmin: (p) => p.roles?.includes("ops") === true, limits: { maxActiveRunsPerPrincipal: 2 } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/remote/src/{protocol,dispatcher,limits,connect,serve,types}.ts`, `packages/hosts/remote/src/transports/network.ts`
      - `packages/hosts/remote/src/__tests__/{reauth,admin,principal-runs}.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate
      - `packages/hosts/remote/README.md`, `docs/host-security.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol feature bullet "remote: … re-authentication or token expiry on long-lived WebSocket/SSE (auth runs once at upgrade, network.ts:112-135), … admin calls to list and abort runs, per-principal quotas" (`sessions.close` is plan 247 Task 4; per-method `authorize` is plan 254, `hosts-protocol HP-S4`)
  - Test Cases to Write:
    - `connection_closes_at_credential_expiry_with_reauth_notice`.
    - `auth_refresh_extends_expiry_for_same_principal`; `auth_refresh_with_other_principal_closes`.
    - `run_in_flight_at_expiry_settles_before_close`.
    - `admin_methods_absent_without_callback`; `admin_abort_aborts_another_principals_run`.
    - `fifth_concurrent_run_is_busy`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — protocol methods, options, a limit
    - Docs pages to create/edit:
      - `packages/hosts/remote/README.md`: expiry, `auth.refresh`, admin methods, the run cap
      - `docs/host-security.md`, `docs/limits.md`
      - `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: Scheduler — a sweep for stuck firings, firing history, and a lease by default
  - Acceptance Criteria:
    - Functional:
      - **Sweep.** At start and every `sweepEveryMs` (default 60,000), a schedule whose `lastFiring.status` is `running`, whose firing started more than `staleFiringMs` ago (default 3,600,000) and whose lease (when leases are on) is not held is set `lastFiring.status: "failed"` with reason `interrupted`, and reported through `onError` (plan 247 Task 5) with phase `"sweep"`. The schedule continues on its cron.
      - **History.** Each schedule keeps its last `historyLimit` firings (default 20; `{ firingId, startedAt, finishedAt?, status, reason? }`) in its state row; `scheduler.history(id)` returns them newest first.
      - **Lease by default.** `createScheduler` requires `leases` (a `LeaseStore`) unless the host passes `leases: false`; omitting both fails with `SchedulerConfigError` naming the option and the reason (two processes on one store would double-fire). The reference host passes its SQLite lease store, or `false` for its single-process tests.
    - Performance: The sweep reads the schedule rows the loop already reads; history adds bounded bytes per row.
    - Code Quality: The option list check (`scheduler/index.ts:46`) adds `historyLimit`, `staleFiringMs`, `sweepEveryMs`.
    - Security: n/a — the lease default prevents duplicate side effects across replicas.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/headless/src/scheduler/{index,state,lease,firing}.ts` (`:25, 46, 136-190`), plan 247 Task 5
      - Backlog "Revisit scheduler claim-to-start crash loss if stronger durability is required" (`plans/backlog.md:1028`): not changed; the sweep marks the lost firing instead of replaying it
      - hosts-protocol feature bullet "Scheduler: error hook, sweep for firings stuck `running`, per-schedule firing history, lease on by default" (the error hook is plan 247 Task 5)
    - Options Considered:
      - Replay a stuck firing — rejected: the target may not be idempotent (same reason as plan 247 Task 5).
      - Keep leases optional with a warning — rejected: a silent double fire is the failure the lease exists to stop; an explicit `false` keeps single-process hosts simple.
    - Chosen Approach:
      - Sweep and record, bounded history, lease required unless declined.
    - API Notes and Examples:
      ```ts
      createScheduler({ checkpoints, targets, ownership, leases: sqliteLeases, historyLimit: 50 });
      createScheduler({ checkpoints, targets, ownership, leases: false });   // single process, explicit
      ```
    - Files to Create/Edit:
      - `packages/hosts/headless/src/scheduler/{index,state,firing,errors}.ts` (errors file tentative)
      - `packages/hosts/headless/src/__tests__/scheduler-sweep-history.test.ts`: new; existing scheduler tests set `leases: false` where they had none
      - `apps/prism-agent/src/host/schedule.ts`, its tests
      - `scripts/limits-inventory.json`, `docs/limits.md`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate
      - `packages/hosts/headless/README.md`, `packages/hosts/CHANGELOG.md`, `CHANGELOG.md` (Changed: `leases` is required or `false`)
    - References:
      - hosts-protocol feature bullet "Scheduler: … sweep for firings stuck `running`, per-schedule firing history, lease on by default"
  - Test Cases to Write:
    - `stuck_running_firing_is_swept_to_failed` (fake clock).
    - `held_lease_is_not_swept`.
    - `history_keeps_last_n_newest_first`.
    - `scheduler_without_leases_option_fails_closed`; `leases_false_runs_single_process`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — options, a method, a required option
    - Docs pages to create/edit:
      - `packages/hosts/headless/README.md`: sweep, history, the lease rule
      - `docs/limits.md`; `CHANGELOG.md`: `## [Unreleased]`, Added and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: MCP server — mid-run package elicitation on the modern era
  - Acceptance Criteria:
    - Functional:
      - On the 2026-era transport, when a package's `host.ui` `confirm`/`select`/`input` arrives during a `tools/call`, `serveMcp` parks the run: it answers the in-flight call with the SDK's `input_required` result carrying the elicitation (form schema from the request) and a sealed request state (plan 262 Task 6's codec) naming the parked id; the run stays alive in memory, awaiting the answer.
      - The client's retry with `inputResponses` resolves the package's pending `host.ui` promise and the server continues to answer that retried call with the run's outcome (or the next `input_required`). A retry that lands on another process (request state from another server instance) gets a tool error naming the parked request as unavailable there; the run on the original process is aborted after `parkedTtlMs`.
      - Bounds: `limits.maxParkedRuns` (default 16) and `parkedTtlMs` (default 300,000); beyond the cap the request answers `unavailable` as today; on TTL the run is aborted with code `elicitation_timeout` and the package's promise rejects with `HostUiUnavailableError`.
      - The 2025-era `elicitInput` path is unchanged; the README's "Phase 14+ gap" sentence is replaced.
    - Performance: Memory per parked run until answered or expired; one timer per parked run.
    - Code Quality: Reuses plan 262 Task 6's request-state codec; one parked-run table with the kit's registry semantics (idle expiry, cap).
    - Security: The request state is sealed and bound to the MCP session and principal (plan 254 ownership); an answer from another principal is refused; elicitation text is the package's redacted request (plan 256 Task 5 redacts `host.ui` text).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/mcp-server/README.md:168-190`, `packages/hosts/mcp-server/src/{serve,host-ui,server}.ts`
      - Plan 262 Task 1 (d) (SDK `createRequestStateCodec`, `inputRequired`, `ctx.mcpReq.requestState`) and Task 6; plan 256 Task 5
      - hosts-protocol feature bullet "MCP server: … modern-era elicitation (README names the gap)" (tenant ownership is plan 254 `hosts-protocol HP-08`, command allow-list plan 247 Task 8, session TTL plan 262 Task 3)
    - Options Considered:
      - Turn every package `host.ui` request into a kernel suspension — rejected: package UI requests are awaited promises inside package code, not suspendable asks; that would be a kernel contract change for one host.
      - Keep answering `unavailable` — rejected: packages that confirm before acting (MCP OAuth sign-in, coding guard) cannot run over a modern-era client.
    - Chosen Approach:
      - Park the live run behind a sealed request state, bounded and expiring.
    - API Notes and Examples:
      ```ts
      serveMcp({ agent, http: { authorize }, limits: { maxParkedRuns: 8, parkedTtlMs: 120_000 } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/mcp-server/src/{serve,host-ui,server,limits}.ts` (limits file per plan 262 Task 3), `packages/hosts/mcp-server/src/parked.ts`: new
      - `packages/hosts/mcp-server/src/__tests__/modern-elicitation.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md`
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate
      - `packages/hosts/mcp-server/README.md`, `CHANGELOG.md`
    - References:
      - hosts-protocol feature bullet "MCP server: … modern-era elicitation"
  - Test Cases to Write:
    - `modern_era_package_confirm_round_trips_through_input_required`.
    - `parked_run_expires_with_elicitation_timeout`.
    - `retry_on_other_instance_is_reported_unavailable`.
    - `answer_from_other_principal_is_refused`.
    - `parked_cap_answers_unavailable`.
    - The 2025-era elicitation tests stay green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — behaviour on the modern era and two limits
    - Docs pages to create/edit:
      - `packages/hosts/mcp-server/README.md`: modern-era elicitation, bounds, single-process caveat
      - `docs/limits.md`; `CHANGELOG.md`: `## [Unreleased]`, Added
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun test --timeout=0 src/__tests__/run-trace-id.test.ts src/__tests__/event-sequence.test.ts src/__tests__/sessions-pending.test.ts src/__tests__/session-transfer.test.ts`
- `bun run --filter @arnilo/prism-extensions test` (stores, observability)
- `PRISM_TEST_POSTGRES_URL=… bun run test:postgres` (Postgres legs of Tasks 2 and 5; `env -u CLAUDECODE` per the repo's reporter note)
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-templates.test.mjs`
- `bun scripts/limits-inventory.mjs` (check mode; `--update` and `--emit-docs` were run in the tasks) and `bun test scripts/limits-inventory.test.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
