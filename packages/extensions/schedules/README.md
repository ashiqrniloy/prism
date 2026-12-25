# @arnilo/prism-extensions/schedules

Installing this package lets an agent start registered workflows and jobs on a cron expression or when a package emits an event.

## Which scheduler

Prism has two:

- **This package** reads its schedules from package config and runs inside an agent. It keeps no records: a tick that passes while no such agent runs is lost, and there is no history, pause or manual trigger. It is the only one that starts work on a package event.
- **`createScheduler` in [`@arnilo/prism-hosts/headless`](../../hosts/headless/README.md#scheduling)** is host code. It stores schedules, so they survive a restart, and it has one-off times, history, a missed-tick policy, pause and drain. It drives agents, workflow commands and package commands.

Use `createScheduler` when a lost tick matters. Do not declare the same work in both.

## Install

```bash
prism add @arnilo/prism-extensions/schedules
```

```jsonc
{
  "name": "@arnilo/prism-extensions/schedules",
  "config": {
    "schedules": [
      { "id": "nightly", "cron": "0 2 * * *", "timezone": "Europe/Berlin", "target": { "workflow": "triage" } },
      { "id": "on-deploy", "event": { "package": "my-deploys", "name": "deploy.finished" }, "target": { "job": "smoke" }, "input": "event" }
    ]
  }
}
```

A target is a name, not code. Register the workflow or job from a package of your own, listed after [`@arnilo/prism-extensions/workflows`](../workflows/README.md):

```ts
import { definePackage } from "@arnilo/prism";
import { WORKFLOW_TARGETS_SERVICE, type WorkflowTargets } from "@arnilo/prism-extensions/workflows";

const targets = definePackage({
  name: "my-targets",
  version: "1.0.0",
  requires: { api: 2, packages: { "@arnilo/prism-extensions/workflows": "*" } },
  setup(prism) {
    const registry = prism.services.require<WorkflowTargets>(WORKFLOW_TARGETS_SERVICE);
    registry.registerWorkflow("triage", triage, { ownership: { tenantId: "ops" } });
    registry.registerJob("smoke", ({ runId, input, signal }) => runSmokeJob(runId, input, signal));
  },
});
```

## Configuration

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `schedules` | array | `[]` | The schedules. Host or user scope only; a project manifest cannot set it. |
| `schedules[].id` | string | required | Unique in this config. The lease key is made from it, so it must be unique among all schedules that share one `leases` store. |
| `schedules[].cron` | string | none | Five fields: minute, hour, day of month, month, weekday, with `*`, lists, ranges, steps and names (`mon-fri`). Nicknames such as `@daily` are refused. |
| `schedules[].timezone` | string | `UTC` | IANA time zone of `cron`. |
| `schedules[].event` | `{ package?, name }` | none | Starts on each `package.event` with this name. Without `package`, any package's event matches. |
| `schedules[].target` | `{ workflow }` or `{ job }` | required | A name registered with the `workflows.targets` service. |
| `schedules[].input` | JSON | none | Input of the target. On an event schedule, `"event"` passes `{ package, name, sessionId, runId, data }`. |

Each schedule sets exactly one of `cron` and `event`. An invalid schedule, or a cron expression that never matches, fails the load and names the schedule.

## What it changes

It registers no tool, skill or command. With an event schedule it adds one `package.event` handler. With a cron schedule it holds one timer per schedule, which looks at the clock at least every 10 seconds until the next tick. The timers do not keep the process alive. When the agent is disposed, they are cleared and the `signal` of every running start is aborted; dispose does not wait for those runs to end.

It consumes two services when a schedule is due, so load order does not matter to it: `workflows.targets` (from `@arnilo/prism-extensions/workflows`) and `leases` (from the SQLite or Postgres store package).

Events of this package:

| Event | Data | When |
| --- | --- | --- |
| `schedules.fired` | `{ id, runId, target }` | A start. `runId` is the workflow's run id or the job's call id. |
| `schedules.failed` | `{ id, runId?, code }` | The target was not registered (`target_not_registered`), the lease failed, or the start rejected. A failed or aborted workflow rejects. `runId` is absent when nothing started. |
| `schedules.skipped` | `{ id, reason }` | `busy`: the last start of this schedule still runs in this agent. `late`: the tick was handled too late. |

A start that ends without an error, including a suspended workflow or a job that reports a failure as its result, emits nothing more here. Its own events and records carry the outcome.

## Several agents or processes

Each agent that loads this package runs its own timers, also when several agents share one process. Load it in one long-lived agent per process.

With a `leases` service, one agent starts each cron tick. It takes a lease in the namespace `schedules` under the target's ownership and lets it expire after 90% of the time to the next tick, at most 10 minutes after this one. A slower agent finds it held and does nothing. The lease key is the schedule's `id`, plus a digest of the ownership when the target has one. So register a target with the same ownership everywhere: agents that disagree on it each start the tick. The lease only decides who starts: a run that is still going in one agent does not stop another agent from starting the next tick, so make the target safe to overlap or let it take a lease of its own.

The clocks of the processes must agree to within 25 seconds. After you change a schedule's `cron`, its first tick can be lost if it comes within 10 minutes of the last start.

Without a `leases` service, every agent that loads this package starts every tick. The package says so in a `warn` status note at the first tick.

An event exists in one process only, so event schedules take no lease. Two agents in that process see only the events of their own packages.

## Missed and late ticks

A tick that passes while no agent with this package runs is not replayed. When the machine sleeps and wakes before the tick, the tick starts at most 10 seconds late. When the tick passes while the machine sleeps or the process is blocked, only the tick it was waiting for can still start. It is skipped as `late` when it is more than a minute old, or older than 45% of the interval if that is shorter. The next start is at the next tick from now.

## Capabilities

None.

## Cost, security, and failure behavior

- Cost: one timer per cron schedule and one lease write per tick in each agent. No model call, no store row per tick. The target's own work is extra.
- `schedules` starts work with no person present, so only the host or the user can set it, never a project manifest.
- Event data can come from a model or a remote system. With `"input": "event"`, treat the target's input as untrusted, and name the `package` you expect.
- An event schedule runs its target under the ownership given at registration, not under that of the session that emitted the event.
- An event of this package never triggers a schedule, and a schedule has one start at a time, so a target cannot restart itself through its own events. Two schedules that listen to each other's targets can still go round for ever.
- A failed lease call starts nothing. A missing target or a failed lease adds one `warn` status note per schedule and emits `schedules.failed` each time. Events and notes carry codes, never input or error text.
- A failed start is not retried. A cron schedule starts again at its next tick.

## Example

```ts
import { createAgent } from "@arnilo/prism";
import schedules from "@arnilo/prism-extensions/schedules";
import sqliteStore from "@arnilo/prism-extensions/store-sqlite";
import workflows from "@arnilo/prism-extensions/workflows";

const agent = await createAgent({
  model: { provider: "openai-compatible", model: "local" },
  packages: [
    sqliteStore({ path: ".prism/sessions.db" }),
    workflows,
    targets, // registers "triage", see Install
    schedules({ schedules: [{ id: "nightly", cron: "0 2 * * *", target: { workflow: "triage" } }] }),
  ],
});
// Runs until the agent is disposed.
await agent.dispose();
```
