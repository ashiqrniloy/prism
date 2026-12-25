# @arnilo/prism-hosts/reducer

A browser-safe, pure event reducer for Prism host UIs. Fold a session's `AgentEvent` stream into one plain view of messages, tool calls, pending decisions, usage, runs, and missing sequence ranges.

It imports only types from `@arnilo/prism`: no runtime kernel, Node built-ins, protocol SDKs, I/O, or timers are loaded. The view therefore contains only what the host's already-redacted subscription delivered; the reducer adds no raw field, request arguments, or secret.

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

```ts
import { initialAgentView, reduceAgentEvent } from "@arnilo/prism-hosts/reducer";

let view = initialAgentView();
for await (const event of session.subscribe()) view = reduceAgentEvent(view, event);

const sessionView = view.sessions[session.id];
console.log(sessionView?.messages ?? []);
console.log(sessionView?.toolCalls ?? {});
```

The package is a host library, not a native package. It has no dependency on another `@arnilo/prism-hosts` subpath and needs none of the optional protocol peers.

## Exports

### `initialAgentView()`

Returns `{ sessions: {}, other: [] }`.

`AgentView.sessions` is a record keyed by session id. Each `ViewSession` holds:

- `messages`: user and assistant `ViewMessage`s, with `text`, `id`, `role`, `runId`, and `streaming`. Assistant text grows from `message.delta` text blocks and is replaced by the final `message.completed` assistant message.
- `toolCalls`: `ViewToolCall`s keyed by call id. `tool.started` creates the call with status `"started"`; `tool.progress` updates `progress`/`progressMetadata`; `tool.completed` sets the event status (`"finished"`, `"error"`, or `"blocked"`), the bounded `summary` from the tool result, `durationMs` from the metadata, and `error`/`reason` when present.
- `pending`: `ViewPendingDecision[]` from `run.suspended`, cleared by the next `run.started` on that session or by `decision.resolved`.
- `usage`: accumulated `inputTokens`, `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `cost`/`currency` totals from usage-bearing events. Turn usage is summed; a later `run.completed` usage total only adds what turns did not already count.
- `runs`: `ViewRun`s keyed by run id with `status` (`"running"`, `"completed"`, `"stopped"`, `"failed"`, `"suspended"`) and the `traceId` from `run.started`.
- `gaps`: inclusive `{ runId, from, to }` ranges of sequence numbers not delivered for that run, derived from `AgentEvent.seq` and `seqFrom` (see [`docs/events.md`](../../../docs/events.md)). A coalesced/replaced event starts its range at `seqFrom`; dropped events leave a visible gap.

`AgentView.other` keeps unknown event types in arrival order, bounded to the last 100 events. Unknown types never throw.

### `reduceAgentEvent(view, event)`

Pure fold: it returns a new `AgentView` and never mutates `view` or its nested values. Each event is dispatched through a per-type handler table; the work is O(1) map/record updates plus the copied message/tool-call collections the view exposes. The view is bounded by the messages, tool calls, pending decisions, and runs of the sessions it holds.

`examples/event-reducer.ts` folds a mock-provider run into a view and prints it.

## Security and performance notes

- The reducer is browser-bundle safe: its only kernel import is `import type`, erased before bundling, so there is no `node:` or runtime `@arnilo/prism` import in a `Bun.build({ target: "browser" })` output.
- Tool results are reduced to a bounded text summary (2,000 characters) instead of retaining raw payloads.
- Only `event.seq`/`event.seqFrom` values are observed for gaps. Events without a run id carry no sequence and do not create gap state.
- The module has no timers, sockets, storage, or mutation of event objects.

## Related APIs

- [`docs/events.md`](../../../docs/events.md): event catalog, `seq`/`seqFrom`, and drop/coalescing semantics.
- [`@arnilo/prism-hosts/ag-ui`](../ag-ui/README.md): AG-UI event mapping and reference renderer.
- [`@arnilo/prism-hosts/kit`](../kit/README.md): pending-decision helpers and shared host parts.
