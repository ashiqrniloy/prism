# @arnilo/prism-hosts/ag-ui

Host library that serves a Prism `Agent` over AG-UI, plus the framework-free protocol adapters and a reference renderer. Import is inert: no network, listener, run, tool, state, filesystem, or editor capability starts or appears on import.

> Released in 0.0.12 as an event mapper; Phase 8 HITL/A2UI in 0.0.25. Phase 10 (plan 161) reshapes it into a host library over the public `Agent`/`Session` API and moves it to `packages/hosts/ag-ui`. Install it with the matching `@arnilo/prism` version.

## AG-UI

```ts
import { createAgUiHandler } from "@arnilo/prism-hosts/ag-ui";

const handle = createAgUiHandler(agent, { authorize: (req) => checkBearer(req) });
Bun.serve({ port: 8787, fetch: handle });
```

`createAgUiHandler(agent, options?)` returns a `(request: Request) => Promise<Response>`, a schema-validated `capabilities` snapshot, and `close()`:

- `threadId` selects the session: `agent.session({ id: threadId, create: true, ownership: authorization.ownership })`. The handler keeps that one handle for the thread and its ownership scope across requests, so a thread's per-session package state (a background `shell`, a worktree binding) lives as long as the conversation, not one request. See [Thread sessions](#thread-sessions).
- The run streams `session.stream(messages, { ownership: authorization.ownership, interactive: false })` as bounded AG-UI SSE through `createAgUiEventMapper`.
- A suspended run ends in `RUN_FINISHED` with `outcome: { type: "interrupt", interrupts }`. Each interrupt stands for one pending decision and carries its `approvalId`, tool call id, tool name, and redacted reason in `metadata`.
- A later request resumes per `@ag-ui/core` `ResumeEntry`: `{ interruptId, status: "resolved" | "cancelled", payload? }`. `status: "cancelled"` is `reject_once`; a resolved payload is exactly `{ outcome: ApprovalOutcome }`. The batch becomes `session.resume(decisions, { ownership: authorization.ownership })` after opening `agent.session({ id: threadId, ownership: authorization.ownership })`.
- A client disconnect (or the request's `signal`) aborts the run through `session.abort()` and returns the thread's handle.
- `authorize` is the per-request gate and defaults to **default-deny**: omit it, or return `false`, and the request is `403` before any session opens.

`allow_once` / `allow_for_run` / `reject_once` / `reject_for_run` map straight through to the kernel's `ApprovalOutcome`; the kernel re-validates every decision against the recorded pending set under CAS, so a foreign interrupt id, an unknown id, or a drifted agent fails closed before any tool runs.

Other root exports:

- `createAgUiEventMapper()` — ordered current AG-UI lifecycle/step/text/tool/state/activity/reasoning/raw/custom mapper through safe host projection.
- `createReasoningEncryptedValue()` — bounded `REASONING_ENCRYPTED_VALUE` fragment from a host-owned `encrypt` function; fails closed, never infers from reasoning signatures.
- `createPersistenceAgUiReplay()` / `createAgentEventSourceAgUiReplay()` / `createCoWorkReplay()` — ownership-scoped durable replay and co-work page adapters (host-wired; the handler only projects one bounded co-work page after the run when `coWork` is set).
- `createMessagesFromSessionProjection` / `createStateFromStoreProjection` / `createActivityFromToolProgressProjection` / `composeAgUiProjections` — standard projectors. `Awaitable<T>` hooks are awaited in event order, never `Promise.all`.
- `createAgUiMcpAdapter()` — host-selected reviewed Prism MCP tools for a host-assembled agent; linked Apps emit standard activity.
- `createAgUiMcpAppHandler()` / `createAgUiMcpAppSandbox()` — authenticated single-bridge Apps JSON-RPC proxy plus renderer sandbox/CSP config; never executes HTML.
- `@arnilo/prism-hosts/ag-ui/renderer` — framework-free reference renderer: `createA2UiRenderer({ stream, catalog?, limits?, onAction?, onError?, dom? })` consumes an AG-UI event stream and renders `a2ui-surface` snapshots/deltas into DOM surfaces from a host component catalog. DOM-free `reduceA2UiOps` core, thin DOM binding with default text/container catalog, server-side A2UI caps enforced client-side, fail-closed drops with bounded error events, unknown components render explicit placeholders, never executes remote HTML. Main entry stays runtime-agnostic.

Hosts supply authorization, redaction, safe projections, and replay correlation storage. Raw tool args/results/progress, state, activity, reasoning, and raw events stay absent unless a bounded projector returns safe data. Secrets never reach an SSE frame.

## ACP

ACP v1 serving lives in [`@arnilo/prism-hosts/acp`](../acp/README.md) (plan 161). `@arnilo/prism-hosts/ag-ui` no longer ships the `./acp` subpath: `serveAcp(agent, …)` and `acpHost()` serve any Prism `Agent`, and the ACP event mapper lives there too. See [docs/acp.md](../acp/README.md) for the released 0.12 contract.

## Thread sessions

The handler holds one session handle per `threadId` and ownership scope (`authorization.ownership`), so two scopes never share a handle.

- A run or resume request leases the handle for its SSE stream and returns it when the stream ends, is cancelled, or the request aborts. A second request for a thread whose handle is leased answers `409 ERR_PRISM_AG_UI_BUSY`.
- A handle idle for `limits.idleSessionMs` (default 900,000, 15 minutes) is closed; the thread's next request reopens it from the store. One timer serves the whole handler.
- At `limits.maxOpenSessions` (default 256) handles, a request for a new thread closes the least recently used idle handle. With every handle leased, it answers `429 ERR_PRISM_AG_UI_OVERLOADED`.
- `await handler.close()` closes every handle (a leased one is aborted first). Requests after it answer `503 ERR_PRISM_AG_UI_CLOSED`. Call it when the server shuts down.

Memory cost: up to `maxOpenSessions` idle handles, each with its history snapshot and per-session package state, for up to `idleSessionMs`. A lower `idleSessionMs` trades that memory for a store read on the next request of an idle thread. A session deleted from the store while its handle is held is not seen until the handle is closed.

```ts
const handler = createAgUiHandler(agent, { authorize, limits: { idleSessionMs: 600_000, maxOpenSessions: 128 } });
// on shutdown
await handler.close();
```

## Cost, security, and failure behavior

- **Retried provider attempts:** a `turn.completed` with `error` is not a `RUN_ERROR` (the run may retry it; a final failure arrives as `run.failed`). The mapper ends the failed attempt's text and reasoning messages, and the retry's `turn.started` emits a `prism.retry` custom event (with `includeCustomEvents`) whose `discardMessageIds` names them, since AG-UI cannot retract text.
- **Narrow-only session ownership:** `createAgUiHandler` passes `authorization.ownership` both when opening the session (`agent.session({ id: threadId, create, ownership: authorization.ownership })`) and on `session.stream` / `session.resume`. A session open happens before the SSE response starts.
- **Indistinguishable `404` on absent or foreign sessions:** `SessionNotFoundError` and `OwnershipScopeError` map to `404 ERR_PRISM_AG_UI_NOT_FOUND` (`{"error":{"code":"ERR_PRISM_AG_UI_NOT_FOUND","message":"Session not found"}}`) before the SSE stream opens, so a response never distinguishes an absent thread from another user's thread.
- **Durable interrupts:** a resume reads its interrupts from the thread session's stored `suspended_run` entry (the kernel's `pendingSuspensionOf`, through the kit's `pendingFromSuspension`), not from handler memory. An interrupt id is `<runId>:<version>:<index>` of that suspension, so a resume works on a new handler after a restart or on another replica over the same store, and the handler keeps nothing per suspension. The thread is opened with the caller's ownership first, so a resume from another scope is the same `404 ERR_PRISM_AG_UI_NOT_FOUND` as an absent thread; an interrupt id that does not match the stored suspension (stale, foreign, repeated) is `400 ERR_PRISM_AG_UI_INPUT` "Resume does not match the pending interrupt". A resume costs one branch read, from the open handle's cached branch when the thread is open.
- **Thread-id squatting avoidance:** because `create: true` on a `threadId` already owned by another scope fails closed with `404 ERR_PRISM_AG_UI_NOT_FOUND`, multi-user hosts should generate `threadId` values on the server or namespace client-supplied ids by principal/scope (for example `${tenantId}:${userId}:${clientThreadId}`).

## Limits and security

Input bounds apply per message: `maxJsonProperties` (default 128) and `maxInputTextBytes` (default 64 KiB) bound each entry of `messages` on its own, and a refusal names it (`413 ERR_PRISM_AG_UI_LIMIT` "messages[2] exceeds maxJsonProperties"). `maxInputTotalBytes` (default 1 MiB) bounds all messages together and `maxInputMessages` (default 128) their count. `maxRequestBytes` (default 64 KiB) still bounds the whole body, so a host that accepts long histories raises it with `maxInputTotalBytes`:

```ts
createAgUiHandler(agent, { authorize, limits: { maxRequestBytes: 1_048_576, maxInputMessages: 128, maxInputTotalBytes: 1_048_576 } });
```

A first run and a resume use the same session-run options: non-interactive approvals (a gated tool suspends the run into an interrupt), `maxQueuedEvents`, and coalescing overflow.

Every limit is host-set: the value you pass to `limits` is the cap, with no hidden ceiling above it (plan 239), and a value below the minimum (1, or 1 KiB for byte limits; 16 bytes for `maxTextBytes`/`maxErrorBytes`) throws `ERR_PRISM_AG_UI_LIMIT` at construction. Defaults:

- Request: body 64 KiB; 128 messages, 64 KiB text per message, 1 MiB all messages; 32 tools and 32 contexts (16 KiB each); 8 interrupts; 16 media parts (64 KiB each); state 64 KiB, 128 patch operations; JSON depth 16, 128 properties, 512 array items; cursor 4 KiB; request wall time 120 seconds.
- Stream: event, activity, reasoning and raw event 64 KiB; text 64 KiB, errors 8 KiB; replay 100 records; queue 4,096 events (a lagging client's adjacent deltas are coalesced; overflow fails the stream and the run still settles); 10,000 events and 10 MiB per stream. Overflow closes with a bounded `RUN_ERROR`.
- Sessions: a thread's handle closes after 15 minutes idle; 256 open handles per handler.
- Resume: each decision matches a distinct pending interrupt of the thread's stored suspension, so the count is bounded by the agent's `ceilings.pendingDecisions`; a payload is exactly `{ outcome }` and at most 64 KiB.

SSE only; WebSocket, protobuf and push stay undeclared.

Run the demos with `bun examples/ag-ui-server.ts` (approval interrupt/resume), `bun examples/ag-ui-a2ui.ts` (A2UI painting), and `bun examples/ag-ui-mcp-apps.ts` (MCP Apps proxy).

Protocol dependencies are optional peers of `@arnilo/prism-hosts`. Install `@ag-ui/core@1.0.4` and `zod@^4.6.6` for the handler's protocol validation. The renderer only needs `@ag-ui/core`. See the [bundle dependency table](../README.md).
