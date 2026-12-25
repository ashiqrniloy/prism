# @arnilo/prism-hosts/headless

Host library routing Prism `HostUi` requests through ordered routes. Import it in your host; it is not a native package and does not belong in an agent's `packages` list. It registers no tools, hooks, slots, commands, or services.

## Install

```sh
bun add @arnilo/prism @arnilo/prism-hosts
```

## Host example

Run `bun examples/headless-host.ts` from the repository for an offline host using a disconnected `remoteHostUi()`, a scripted paired Telegram channel, and `policyDefault()`. It persists an unanswered approval in SQLite, answers a fresh channel offer through `resumeWhenAnswered`, and runs one cron workflow on a fake clock. Assertions verify routing order, no tool execution before approval, one approved execution, the next deadline, and an indexed child under the schedule session. Its dummy bot token is an `env:` ref; the transport never contacts Telegram.

## What it changes

The host chooses where people answer requests and when agent or workflow runs start. Agent tool policy and kernel validation still govern execution. Routing exhausts to `unavailable`; only approval asks and elicitations then suspend durably. The library supplies no provider, store, transport, or background process.

## Routing

```ts
import { routeHostUi, policyDefault } from "@arnilo/prism-hosts/headless";

const ui = routeHostUi([
  { name: "client", ui: attachedClient, kinds: ["confirm", "select", "input", "terminal", "notify"] },
  { name: "channel", ui: channelUi, kinds: ["confirm", "select", "input"], timeoutMs: 120_000 },
  policyDefault(),
]);
// Pass host: { ui } when creating your agent.
const answers = await ui.answers();
```

Routes are plain `HostUi`s, tried sequentially once per request. `unavailable`, a thrown error, an invalid response, or a timeout moves to the next route. The first `answered` or `dismissed` response wins. Exhausting routes returns `unavailable`.

| `HostUiRoute` field | Default | Meaning |
| --- | --- | --- |
| `name` | required | Unique, nonempty route label, recorded in the log. Use a non-sensitive label. |
| `ui` | required | Public `HostUi` implementation. |
| `kinds` | all except `secret`, `terminal` | Allowed request kinds. Secret and terminal always require explicit inclusion. |
| `timeoutMs` | no timeout | Integer from 1 to 600,000 milliseconds. |

`HostUi.request` has no cancellation signal. A timeout cannot cancel the underlying prompt: a late response is logged as `late` and discarded. A late rejection records `error`. Routes should expire their own prompts. Offering a suspended decision again later can produce a duplicate prompt. The approval package first prompts inline, and an unavailable answer becomes a kernel approval ask, which can prompt again before suspension. The offline example deliberately shows both timeouts and a fresh resume offer. Hosts should expire or correlate prompts; a late inline reply is discarded and cannot resume the run.

## Policy default

`policyDefault(answers?)` returns the route named `policy`. Each kind defaults to `"unavailable"`; `"dismiss"` declines it, and `notify: "ack"` acknowledges a notification. `confirm: "allow"` throws `HeadlessError` with code `policy_allow_refused`. Unknown actions or kinds throw `invalid_policy`. Defaults never approve. Like any route, the policy needs explicit `kinds` if you want it to receive secret or terminal requests.

| `policyDefault` setting | Default | Meaning |
| --- | --- | --- |
| `answers[kind]` | `"unavailable"` | Per-kind action; `"dismiss"` returns dismissed. |
| `answers.notify` | `"unavailable"` | Also accepts `"ack"` to acknowledge. |
| `answers.confirm` | `"unavailable"` | `"allow"` is refused; policy never approves. |

## Answer log

| `routeHostUi` option | Default | Meaning |
| --- | --- | --- |
| `limits.maxAnswers` | 1,000 | Maximum in-memory records and returned rows; integer 1–100,000. |
| `answerLog` | absent | Optional `CheckpointStore` from `@arnilo/prism-extensions/workflows`. |
| `ownership` | absent | Exact tenant/account/user scope for persisted rows; when resuming, these fields must match the authority’s agent scope. |
| `resumeAuthority` | absent | `createResumeAuthority(agent)`; required for `resumeWhenAnswered`. |

`await ui.answers({ sessionId?, limit? })` returns the latest retained rows, oldest first. A row holds only `{ route, kind, status, sessionId?, approvalId?, at }`. Status is `answered`, `dismissed`, `unavailable`, `late`, or `error`. Each attempted route records a row, including a timeout as `unavailable`; skipped routes record nothing. A later settlement creates another row. Inline `HostUi` requests do not carry an approval id, so inline rows omit `approvalId`.

No request title, tool arguments, answer value, secret ref, or error message is recorded. Metadata identifiers and route labels are host supplied and should not contain secrets. Returned rows are copies.

With `answerLog`, each record adds one awaited checkpoint write in namespace `headless.answers`; `answers()` reads paginated checkpoint rows, so a new router can read the same log after a restart. Reads enforce exact ownership even when the store treats omitted query fields as wildcards. `maxAnswers` bounds durable storage too: the log keeps the newest `maxAnswers` rows of its ownership scope and deletes the oldest when a write passes the bound. A new router reads the scope's rows once, on its first write, and prunes them to its own bound; after that each record costs one write and at most one delete, and `answers()` reads at most `maxAnswers` rows of the scope. Rows of other scopes are never deleted. A row under a legal hold stays stored, next to the newest `maxAnswers`; a new router tries again to delete it. Two routers writing the same scope at once can each hold the bound until the next router starts. Without `answerLog`, there is no persistence cost. Write failures reject the request; failures writing late settlements surface on `answers()`.

## Suspension and later answers

Only approval asks and elicitations suspend durably when no route answers; other package requests fail closed under their own contracts. Configure a persistent store on the agent to recover after restart.

Create one authority for the agent and share it with every router and `serveAgent` that can resume it:

```ts
import { createResumeAuthority, routeHostUi } from "@arnilo/prism-hosts/headless";

// agent was created with host.ui: routeHostUi(routes), for inline routing.
const resumeAuthority = createResumeAuthority(agent);
const ui = routeHostUi(routes, { resumeAuthority });
const session = await agent.session({ id: suspendedId });
const outcome = await ui.resumeWhenAnswered(session, undefined, { signal });
if (outcome.status === "resumed") {
  for await (const event of outcome.events) render(event);
}
// If this agent is also served remotely:
// serveAgent(agent, { transport, hostUi: clientUi, resumeAuthority });
```

`ResumeAuthority.session(id)` returns a handle the caller owns and closes. `ResumeAuthority.resume` opens its own handle and closes it when the event stream ends or is closed.

`resumeWhenAnswered(session, pending?, { signal? }?)` reopens the id through the authority's agent, checks its scoped session index, and reads the current branch tip via the public suspended-entry parser. It skips package-state entries; an older suspension below another entry is already resolved. The caller's session object never supplies entries or executes a resume. The handle it reads with closes before the method returns, whatever the result; the resume runs on the authority's own handle. Optional `pending` must match the current approval ids; authoritative descriptors supply the prompts and schemas.

Each pending decision is offered sequentially through the configured kind-filtered routes. Approvals use `confirm`; an elicitation with one required string-enum property uses `select`; other object schemas use `input` with a JSON object answer. The kernel revalidates elicitation values before dispatch. Prompts contain the redacted reason and elicitation schema, never tool arguments. Dismissal becomes `reject_once` with reason `dismissed via <route>`. Every attempt records its `approvalId` without storing the answer value.

Resume offers ignore `timeoutMs`. There is no polling: a route that never answers waits until the supplied signal aborts. Routes that all return unavailable yield `{ status: "unavailable" }` and leave the suspension intact. Aborting returns `{ status: "aborted" }`; a late settlement is discarded and logged. `HostUi` has no cancellation port, so the underlying route can remain pending and must manage its own resource expiry. A fresh offer after an inline timeout may display the prompt twice.

With no pending suspension the result is `{ status: "already_resolved" }`. Once every decision has an answer, it returns `{ status: "resumed", events }`. Consume the stream promptly: validation and execution start on iteration, and a competing resume can still win before iteration. Concurrent offers on one router fail with `resume_busy`. The shared authority claims each session before asynchronous preparation and holds the claim until the stream finishes or is closed; another resume fails with `resume_busy`, or the kernel's stale-decision error after completion. Validation failures release the claim and leave the suspension pending.

After restart, recreate the agent, authority, and router over the same durable store and call the same method. The authority keeps only an in-process guard, adds no model calls or durable writes, and reads the session index/branch before resume; optional answer logging retains its per-attempt checkpoint-write cost. Use one authority per agent across every resume entry point. Direct `session.resume`, independent authorities, and separate processes bypass that guard and are not coordinated. Channel bindings and scheduling are separate capabilities.

## Recovering interrupted runs

A run whose process died leaves its run-ledger record at `status: "running"` with no `finishedAt`. At startup, list those runs and continue them:

```ts
import { continueInterrupted, findInterruptedRuns } from "@arnilo/prism-hosts/headless";
import { createSqlitePersistence } from "@arnilo/prism-extensions/store-sqlite";

const persistence = createSqlitePersistence({ filename }); // also the agent's `runLedger`
const runs = await findInterruptedRuns(persistence, { ownership: agent.config.ownership ?? {}, olderThanMs: 60_000 });
const outcomes = await continueInterrupted(agent, runs, { concurrency: 2 });
```

`findInterruptedRuns` takes anything with `queryRuns` (a `ProductionPersistenceStore`); a `RunLedger` alone is write-only and fails with `ledger_query_unsupported`. It pages `queryRuns({ status: "running", ...ownership })`, then checks every row again: a row outside the exact ownership scope, a finished row, or one that started less than `olderThanMs` ago (default 60 000) is dropped. Age is measured from `startedAt`, because `RunRecord` has no last-activity field and not every store applies `toStartedAt`. Pick an `olderThanMs` longer than your longest run when another process might still be driving it: the ledger holds no lease. One entry is returned per session, its newest run.

`continueInterrupted` opens each session on the agent, calls `session.continue()` and closes the handle, at most `concurrency` at once. Each outcome is `continued` (with the `RunResult`), `skipped` (`nothing_to_continue` when the session no longer owes a model turn, `session_not_found` when this agent cannot open it), or `failed` (with the error). It never throws for one run. A continuation without a turn checkpoint runs under a new run id, so the old `running` row stays and the next sweep skips that session as `nothing_to_continue`. With `durability: "turn"` it reuses the run id and the row is finished.

The sweep costs one paged ledger read plus each continuation's own work. Nothing runs unless the host calls it.

## Failures and security

Construction rejects empty routes (`no_routes`), duplicate labels (`duplicate_route`), unknown kinds (`unknown_kind`), invalid timeouts (`invalid_timeout`), invalid limits (`invalid_limit`), and malformed routes (`invalid_route`). The recovery sweep rejects a store without `queryRuns` (`ledger_query_unsupported`), a missing ownership scope (`invalid_ownership`), and a bad `olderThanMs`, `pageSize` or `concurrency` (`invalid_limit`). Missing resume authority rejects with `resume_authority_required`; a foreign id or mismatched ownership rejects with `session_not_found` before any offer; stale supplied ids reject with `stale_decisions`. Route errors are treated as unavailable without logging their messages. Configure finite timeouts for routes that might never settle. The library opens no network connection and adds no kernel contract.

## Scheduling

`createScheduler` drives agents and workflows through their public APIs. It starts no model run or timer until `trigger()` or `start()` is called.

```ts
import { createScheduler } from "@arnilo/prism-hosts/headless";

const scheduler = createScheduler({
  checkpoints, // CheckpointStore supplied by the host's store package
  leases, // the same store's LeaseStore, or `false` when only this process schedules on it
  ownership: { tenantId: "ops" }, // must exactly match every target agent
  targets: {
    report: { kind: "agent", agent: reporter, input: "Write today's report" },
    nightly: { kind: "workflow", agent: host, command: "nightly-build", input: { goal: "nightly" } },
    // A package command, run on its own: no model turn, no prompt.
    sleep: { kind: "command", agent: memory, command: "memory:sleep", input: {} },
  },
});
await scheduler.schedule({ id: "daily-report", target: "report", cron: "0 9 * * *", tz: "UTC" });
await scheduler.schedule({ id: "build-once", target: "nightly", at: "2026-12-01T02:00:00Z" });
await scheduler.schedule({ id: "memory-sleep", target: "sleep", cron: "0 3 * * *", tz: "UTC" });
scheduler.start();
const firing = await scheduler.trigger("nightly", { input: { goal: "manual" } });
const recent = await scheduler.history("daily-report"); // newest first
// Later, before shutting down the host:
await scheduler.stop();
```

The workflow target's `command` must already be registered on `agent` using `workflowCommand(prism, "nightly-build", definition, { args: schema })` from `@arnilo/prism-extensions/workflows`. Declare the input properties in that command's schema. The scheduler invokes `agent.commands.run` on the schedule session; the command supplies the real package and session context to `startWorkflow`. It does not register commands or construct agents. Workflow input is a JSON object; agent input is a string, with optional `runOptions` on the target.

The command target runs **one registered package command** on the schedule session and nothing else: no model turn, no prompt, no agent loop. Register the command in a package (or on the host with `prism.commands.register`) and name it; `{ kind: "command", agent, command, input: {} }` passes `input` as the command's arguments, validated by the command's own schema before it runs. The firing status comes from the command's result — a `status` from `completed`/`stopped`/`suspended`/`failed`/`aborted`/`succeeded`/`denied`/`cancelled`, else `ok: false` ⇒ `failed`, else `completed` — and a throw records `failed` without persisting the error or the result. This is how a package with an offline pass (`memory:sleep` in `@arnilo/prism-memory-system`, whose `forget` job makes no model call) runs nightly. Sleep takes its own lease per memory scope, so a manual `trigger()` (which takes no firing lease) or a second scheduler cannot run it twice at once.

| `createScheduler` option | Default | Meaning |
| --- | --- | --- |
| `checkpoints` | required | Ownership-scoped `CheckpointStore` with atomic version CAS. |
| `targets` | required | Named agent, workflow-command, or package-command targets. |
| `ownership` | required | Exact tenant/account/user scope, including omitted fields. Use `{}` for unscoped agents. |
| `leases` | required | Ownership-scoped `LeaseStore` (acquire before claim, renew while running, release afterward), or `false` for a store only one process schedules on. Omitting it throws `SchedulerConfigError`. |
| `historyLimit` | 20 | Firings kept per schedule for `history(id)`; integer ≥ 1. |
| `staleFiringMs` | 3,600,000 | A firing still `running` this long after its start is swept; integer ≥ 1. See "Stuck firings and history". |
| `sweepEveryMs` | 60,000 | How often a started scheduler sweeps, besides at `start()`; integer ≥ 1. Each sweep is one read of the schedule rows. |
| `missed` | `"skip"` | On start, skip overdue occurrences or coalesce the gap with `"run-once"`. |
| `limits.firingLeaseMs` | 30,000 | Lease TTL in ms, integer 1–86,400,000; renew every TTL/3. |
| `clock` | system clock | `{ now(): number, sleep(ms, signal): Promise<void> }`; sleep must settle and clean up on abort. |
| `limits.maxSchedules` | 1,000 | Integer 1–10,000, excluding deleted tombstones; admission is serialized within an instance. |
| `limits.maxConcurrentFirings` | 4 | Integer 1–1,000; includes scheduled and manually triggered firings. |
| `onError` | absent | `(error, { scheduleId?, phase })` for each failure the scheduler records and keeps running past; see "Failed firings". A throwing callback is ignored. |
| `lifecycle` | absent | Shared `HostLifecycle` from `@arnilo/prism-hosts/kit`. Once draining, no new firing is claimed; tracked firings finish, or are aborted with `host_draining` after its bound. |

Cron uses `Bun.cron.parse` exclusively with an explicit time zone (default `UTC`), including Bun's daylight-saving behavior. Invalid expressions, expressions with no occurrence in Bun's search horizon, and invalid zones are rejected. One-offs accept an ISO date string at or after now, `Date`, or epoch milliseconds (also at or after now). Supply exactly one of `cron` and `at`. Schedule ids must be nonempty and at most 256 characters.

`await scheduler.list()` reads persisted state and returns copies of live schedules, including paused, completed and failed ones. Rows use `schemaVersion: 1` in namespace `headless.schedules`, with the input snapshot, next deadline, schedule session id, and latest firing id/status plus its agent session id or workflow run id. Every store operation carries ownership; wildcard list results are filtered to exact scope. A row that does not decode is never trusted: `list()` and the loop skip it (and report it, see "Failed firings"), and `pause`/`resume`/`delete` of its id reject with `invalid_schedule_state`. Target agents must retain their session store across restarts, and the host must recreate the same target names and workflow commands.

`pause(id)` suppresses future claims; `resume(id)` enables a paused schedule. A completed one-off and a failed schedule cannot resume. `delete(id)` hides the row and prevents further claims, retaining a tombstone so stale readers cannot recreate an old firing. A deleted id may be scheduled again. These changes do not cancel a firing already claimed. Completion merges with current state, preserving concurrent pause/delete changes. Schedule/trigger parents carry `actor: { kind: "prism", agent: agent.id }`, making them durable before the first firing. Agent children link to the schedule parent; workflow runs write on that parent through the command. `trigger` uses a durable per-target triggers parent and returns its firing result without creating a schedule row. Trigger parents are reused after restart.

`start()` is idempotent. It arms one cancellable timer for the earliest eligible deadline or the next sweep (`sweepEveryMs`), whichever comes first, and re-arms on local changes. Long system-clock waits re-arm at the platform timer maximum. When concurrency is full, no firing starts until one settles. Manual triggers at capacity reject with `firing_limit`. `stop()` cancels the timer, drains admitted work, and reports background checkpoint/clock failures. It does not abort targets. A successful stop permits another start.

Pass the same `lifecycle` used by the host CLI. Once `drain()` starts, the loop claims no new firing; a firing already running is tracked through its completion record, so `drain()` resolves only after `lastFiring` is written. Past the lifecycle bound the target run is aborted with `host_draining` and the firing is recorded `{ status: "failed", reason: "host_draining" }` through the same claim-to-finish path as any failed firing. Target execution errors record `failed` without persisting the error message; suspended results record `suspended` and are left for the host to resume. A command target that reports `suspended` is left alone the same way: the scheduler never retries a firing.

Each scheduled firing costs one CAS claim write, one completion write, checkpoint reads, and the target's own work. Creation adds a schedule write and the parent's initial session metadata entry. Input is snapshotted when scheduled, stored as given, and passed through the target's normal validation and policy gates: **never put secrets in schedule input, ids, target names, or workflow command arguments**. There is no scheduler-specific model call or dependency.

## Running more than one process

`createScheduler` requires `leases`: the shared store's `LeaseStore`, or an explicit `false`. Omitting the option throws `SchedulerConfigError` (`code: "scheduler_config"`, `option: "leases"`), because two processes on one store without leases can fire the same occurrence twice. Each scheduler generates a unique owner id. Before advancing a due schedule with CAS, it acquires `headless.firing:<scheduleId>:<dueAt ISO>` in the scheduler's exact ownership scope. The lease token authenticates renewal/release; its fencing counter is recorded in `lastFiring.fencingToken`. Use non-sensitive schedule ids.

With live workers, one process claims and starts each occurrence. The CAS advances before target start: a crash after that write can lose the firing. A durable `running` firing is an uncertain attempt: it is never replayed, and the sweep later marks it `interrupted` (see "Stuck firings and history"). Leases do not make external model/tool effects transactional.

With `leases: false` a single-process host avoids lease costs and keeps CAS protection; do not start a second process on that store, since its sweep cannot see that this one is still running a long firing. Each contender adds one acquire per attempt; the winning firing adds renewals every `limits.firingLeaseMs / 3` and one release. `limits.firingLeaseMs` defaults to 30,000 ms (integer 1–86,400,000). Renewal failure lets the target finish, records `lease_lost`, and never replays that occurrence. A contended lease retries after at most one second.

`missed` defaults to `"skip"`; `"run-once"` is the other accepted value. Each `start()` captures the current time and applies the policy to active schedules whose deadline is strictly earlier:
- `skip`: record `lastFiring.status: "skipped"`, the missed occurrence count and policy, and advance past now (or complete a one-off).
- `run-once`: execute one firing for the gap, recording the missed count and policy, then advance past now.

A deadline exactly at startup time fires normally. Missed counts include occurrences through startup time. During normal running, delayed cron firings coalesce into one firing and advance after now. Manual `trigger()` calls are independent invocations and do not share a scheduled-firing lease.

Each instance sees external schedule changes when it next reads; hosts must coordinate external edits/restart rather than expecting cross-process push notifications. A strict capacity limit across simultaneous creators requires host single-writer admission. Tombstone and trigger-session retention belongs to the host/store.

### Stuck firings and history

A process killed between its claim and its completion write leaves a firing `running` with no one to finish it. At `start()` and every `sweepEveryMs`, the scheduler looks at the rows for a firing that has been `running` for more than `staleFiringMs`, including one that a later occurrence has already replaced as `lastFiring`. It records such a firing `{ status: "failed", reason: "interrupted" }` and calls `onError` with a `firing_interrupted` error and `phase: "sweep"`. The schedule's own status and next deadline do not change, and the firing is not run again.

Two kinds of long firing are left alone: one this process is still running, and, with `leases`, one whose lease another process still holds. A process that lost its lease but finishes later overwrites `interrupted` with the real outcome. A lease lookup or write that fails is reported with `phase: "sweep"` and tried again at the next sweep; it does not stop the loop.

`await scheduler.history(id)` returns the schedule's last `historyLimit` firings, newest first, each `{ firingId, dueAt?, startedAt, finishedAt?, status, reason? }`. It includes occurrences skipped by `missed: "skip"` and firings that failed because the target was removed; for those both times are when they were recorded. For an `interrupted` firing `finishedAt` is when the sweep found it. An unknown or deleted id rejects with `schedule_not_found`. The history lives in the schedule's row (about 200 bytes per entry), so it is written with the claim and completion writes and adds none of its own; a lower `historyLimit` trims at the next firing. Rows written before this version have no history until their next firing and stay readable. Manual `trigger()` firings are not part of any schedule's history.

### Failed firings

One schedule's failure never stops the others. Once a firing is claimed, anything that throws — the firing's session open, the target, the session close, the lease renewal — records `lastFiring.status: "failed"` on that schedule (with `reason: "host_draining"` when a host drain aborted it) and the loop goes on; the schedule's `status` and next deadline are those the claim wrote (a one-off stays `completed`, a cron schedule stays `active`). A schedule whose target name is no longer configured (or whose stored input no longer fits the target) is set `status: "failed"`, `nextRunAt: null`, with a failed `lastFiring`; it never fires again and can only be deleted. A failed manual `trigger()` rejects its caller's promise and nothing else. The scheduler retries nothing: the target may not be idempotent, and a cron schedule's next occurrence runs as scheduled.

`onError(error, { scheduleId?, phase })` reports each of these: `phase: "firing"` for a firing that threw (no `scheduleId` for a `trigger()` firing) or a schedule with a removed target, `"sweep"` for a stuck firing (see above), `"decode"` once per undecodable row version that is skipped, and `"storage"` when writing a failure record fails. The error object is handed to the callback only; the schedule row keeps the status, never the error. A trigger whose parent session open fails rejects the caller without calling `onError`. Storage and clock failures outside any firing (reading rows, the claim write, acquiring a lease) still stop the loop and surface from `stop()`.

Scheduler errors include `scheduler_config` (a `SchedulerConfigError` with the `option` it names), `firing_interrupted` (only through `onError`), `invalid_missed_policy`, `unknown_target`, `duplicate_schedule`, `past_one_off`, `invalid_cron`, `invalid_timezone`, `schedule_limit`, `invalid_schedule`, `invalid_schedule_state`, `schedule_not_found`, `scheduler_ownership`, `unknown_workflow_command`, `unknown_command`, `firing_limit`, and `scheduler_stopping`. Storage failures outside a firing propagate from `stop()`; a malformed workflow command result records a failed firing. Error messages contain codes rather than arbitrary input or target exception text.
