# @arnilo/prism-hosts/ag-ui

Host library that serves a Prism `Agent` over AG-UI, plus the framework-free protocol adapters, a reference renderer and a chat widget for web pages. Import is inert: no network, listener, run, tool, state, filesystem, or editor capability starts or appears on import.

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
- A suspended run ends in `RUN_FINISHED` with `outcome: { type: "interrupt", interrupts }`. Each interrupt stands for one pending decision and carries its tool call id, its redacted reason, and in `metadata` its `approvalId`, `kind`, `toolName`, `heldBy` (when a package holds the call) and the redacted `arguments`. See [Approval arguments](#approval-arguments).
- A later request resumes per `@ag-ui/core` `ResumeEntry`: `{ interruptId, status: "resolved" | "cancelled", payload? }`. `status: "cancelled"` is `reject_once`; a resolved payload is exactly `{ outcome: ApprovalOutcome }`. The batch becomes `session.resume(decisions, { ownership: authorization.ownership })` after opening `agent.session({ id: threadId, ownership: authorization.ownership })`. The resumed stream starts with `RUN_STARTED`, and its message ids differ from those of the suspended stream.
- AG-UI clients send back the `state` they were given. The handler accepts its own snapshot (`{ prism }`), and any state when `projection.state`, `stateSnapshot` or `stateDelta` is set, and discards it. Other client state and frontend `tools` are a `400`.
- A client disconnect (or the request's `signal`) aborts the run through `session.abort()` and returns the thread's handle.
- `authorize` is the per-request gate and defaults to **default-deny**: omit it, or return `false`, and the request is `403` before any session opens.
- `lifecycle` (from `@arnilo/prism-hosts/kit` `createHostLifecycle`) answers `GET /healthz` and `GET /readyz` before routing and `authorize`, refuses new POST runs with `503 ERR_PRISM_AG_UI_CLOSED` and `Retry-After: 5` while draining, tracks each run, and aborts remaining runs with `host_draining` after `drainTimeoutMs`. `close()` drains tracked runs before closing handles. Omitted, the handler behaves as before and serves neither route.

`allow_once` / `allow_for_run` / `reject_once` / `reject_for_run` map straight through to the kernel's `ApprovalOutcome`; the kernel re-validates every decision against the recorded pending set under CAS, so a foreign interrupt id, an unknown id, or a drifted agent fails closed before any tool runs. For a call with `heldBy`, an allow only checks again: the run ends in a new interrupt while the call is [held](../../../docs/hooks.md#holding-a-call), so show "check again", not "allow".

Other root exports:

- `createAgUiEventMapper()` — ordered current AG-UI lifecycle/step/text/tool/state/activity/reasoning/raw/custom mapper through safe host projection.
- `createReasoningEncryptedValue()` — bounded `REASONING_ENCRYPTED_VALUE` fragment from a host-owned `encrypt` function; fails closed, never infers from reasoning signatures.
- `createPersistenceAgUiReplay()` / `createAgentEventSourceAgUiReplay()` / `createCoWorkReplay()` — ownership-scoped durable replay and co-work page adapters (host-wired; the handler only projects one bounded co-work page after the run when `coWork` is set).
- `createMessagesFromSessionProjection` / `createStateFromStoreProjection` / `createActivityFromToolProgressProjection` / `composeAgUiProjections` — standard projectors. `Awaitable<T>` hooks are awaited in event order, never `Promise.all`.
- `createAgUiMcpAdapter()` — host-selected reviewed Prism MCP tools for a host-assembled agent; linked Apps emit standard activity.
- `createAgUiMcpAppHandler()` / `createAgUiMcpAppSandbox()` — authenticated single-bridge Apps JSON-RPC proxy plus renderer sandbox/CSP config; never executes HTML.
- `@arnilo/prism-hosts/ag-ui/renderer` — framework-free reference renderer: `createA2UiRenderer({ stream, catalog?, limits?, onAction?, onError?, dom? })` consumes an AG-UI event stream and renders `a2ui-surface` snapshots/deltas into DOM surfaces from a host component catalog. DOM-free `reduceA2UiOps` core, thin DOM binding with default text/container catalog, server-side A2UI caps enforced client-side, fail-closed drops with bounded error events, unknown components render explicit placeholders, never executes remote HTML. Main entry stays runtime-agnostic.

- `@arnilo/prism-hosts/ag-ui/widget` — `mountPrismChat()`, a chat for a web page. See [Embedding a chat on a web page](#embedding-a-chat-on-a-web-page).

Hosts supply authorization, redaction, safe projections, and replay correlation storage. Raw tool args/results/progress, state, activity, reasoning, and raw events stay absent unless a bounded projector returns safe data; the one exception is the arguments of a call that waits for approval. Secrets never reach an SSE frame. A source event's live `seq`/`seqFrom` rides each mapped event's optional `rawEvent` as `{ seq, seqFrom? }`; AG-UI has no sequence field of its own.

## Approval arguments

The person who approves a call must see it, so each `tool_approval` interrupt carries the complete arguments or none:

- `metadata.arguments` is JSON text with sorted keys, redacted with the handler's `redactor` (or the agent's when the handler has none). Invisible and direction-changing characters are written as `\uXXXX`. `JSON.parse` reads it.
- `metadata.argumentsOmitted` replaces it: `too_long` (longer than the agent's `ceilings.askPreviewChars`, or the interrupts would exceed `maxStateBytes` or `maxEventBytes`), `unreadable` (an elicitation, or a call of a delegated agent), or `withheld`. A client should then offer no Allow.
- `approvalArguments: false` withholds them for every call.

## Embedding a chat on a web page

`mountPrismChat(element, options)` shows a chat with the agent behind `createAgUiHandler`: messages with streaming Markdown, an input box, approval requests, and A2UI surfaces. It is a browser module with no framework.

```ts
import { mountPrismChat } from "@arnilo/prism-hosts/ag-ui/widget";

const chat = mountPrismChat(document.getElementById("chat")!, { endpoint: "/agent", getToken: () => session.token });
// when the page removes it
chat.dispose();
```

The package ships TypeScript source, so bundle the module and serve it with your page. It is under 30 KiB minified, and `@ag-ui/core` is the only dependency it needs:

```ts
await Bun.build({ entrypoints: ["./chat-page.ts"], target: "browser", minify: true, outdir: "./public" });
```

| Option | Meaning |
| --- | --- |
| `endpoint` | URL of the handler's route. |
| `getToken` | Called before every request; the value is sent as `Authorization: Bearer <token>`. The widget does not store it. |
| `title` | Heading over the messages. |
| `theme` | `"auto"` (default, follows the browser), `"light"` or `"dark"`. |
| `threadId` | The conversation to continue. Default: a random id for each mount. Let your server choose it when users must find their thread again. |
| `onAction` | Receives a click in an A2UI surface. Without it the click does nothing. |

**Same origin.** The handler answers no CORS preflight, so serve it from the page's origin. If you add CORS in front of it, name the allowed origins, and never combine a wildcard with cookie sign-in. Without `getToken` the browser sends the page's cookies, and your `authorize` checks them. The handler refuses a body that is not `application/json`, so a plain cross-site form cannot start a run.

**Content Security Policy.** The widget needs no `unsafe-inline`, neither for scripts nor for styles:

```text
default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'
```

It applies its styles as a constructed stylesheet in the cascade layer `prism-chat`, so any rule in your own stylesheet wins. Set the custom properties `--prism-chat-background`, `-text`, `-muted`, `-border`, `-surface` and `-accent` on `.prism-chat-root` for your colors.

**Model text is never HTML.** It goes into the page as text nodes. Links open only for `https:`, `http:` and `mailto:`, with `rel="noopener noreferrer"`; everything else stays text.

**Approvals.** A card shows the tool name, the reason and the full arguments, with Allow once and Deny. For a call that a package holds it names the holder and offers Check again instead of Allow once. When the arguments are missing (see above), or the request is an elicitation, it offers Deny only. With several requests, the run continues after the last answer. A denial does not end it: the allowed calls run, the agent learns which ones were denied, and its reply appears. The card appears once the server has finished the request, so an answer does not meet a busy thread. The input box waits meanwhile.

**Messages that were not accepted.** When the server refuses a message or cannot be reached, its text goes back into the input box. If the box holds newer text by then, the message stays in the list, marked "Not sent". After a lost connection the server may still have received it.

**Not included.** Earlier messages are not loaded when a page continues a thread, and an approval that was open when the page was closed is not shown again. The page sends only the new message; the history is the server's session.

Run `bun examples/ag-ui-widget.ts --serve` to try it in a browser with a mock agent. If you already use React, a client built on `@ag-ui/client` 1.x also works with the handler; send the resume payload `{ outcome: "allow_once" }`, not `{ approved: true }`.

## ACP

ACP v1 serving lives in [`@arnilo/prism-hosts/acp`](../acp/README.md) (plan 161). `@arnilo/prism-hosts/ag-ui` no longer ships the `./acp` subpath: `serveAcp(agent, …)` and `acpHost()` serve any Prism `Agent`, and the ACP event mapper lives there too. See [docs/acp.md](../acp/README.md) for the released 0.12 contract.

## Thread sessions

The handler holds one session handle per `threadId` and ownership scope (`authorization.ownership`), so two scopes never share a handle.

- A run or resume request leases the handle for its SSE stream and returns it when the stream ends, is cancelled, or the request aborts. A second request for a thread whose handle is leased answers `409 ERR_PRISM_AG_UI_BUSY`.
- A handle idle for `limits.idleSessionMs` (default 900,000, 15 minutes) is closed; the thread's next request reopens it from the store. One timer serves the whole handler.
- At `limits.maxOpenSessions` (default 256) handles, a request for a new thread closes the least recently used idle handle. With every handle leased, it answers `429 ERR_PRISM_AG_UI_OVERLOADED`.
- `await handler.close()` drains tracked runs first when a `lifecycle` is set, then closes every handle (a leased one is aborted first). Requests after it answer `503 ERR_PRISM_AG_UI_CLOSED`. Call it when the server shuts down.

Memory cost: up to `maxOpenSessions` idle handles, each with its history snapshot and per-session package state, for up to `idleSessionMs`. A lower `idleSessionMs` trades that memory for a store read on the next request of an idle thread. A session deleted from the store while its handle is held is not seen until the handle is closed.

```ts
const handler = createAgUiHandler(agent, { authorize, limits: { idleSessionMs: 600_000, maxOpenSessions: 128 } });
// on shutdown
await handler.close();
```

## Cost, security, and failure behavior

- **Retried provider attempts:** a `turn.completed` with `error` is not a `RUN_ERROR` (the run may retry it; a final failure arrives as `run.failed`). The mapper ends the failed attempt's text and reasoning messages, and the retry's `turn.started` emits a `prism.retry` custom event (with `includeCustomEvents`) whose `discardMessageIds` names them, since AG-UI cannot retract text. Without `includeCustomEvents`, as in `createAgUiHandler`, the event is sent only when there are messages to drop and holds only `discardMessageIds`. The widget removes them; another client must do so itself, or it shows the partial text next to the final reply.
- **Denied approvals:** a denial does not end the stream. One state snapshot reports it (`prism.run.status: "denied"`), and the next one says `running` again, because the kernel hands the denial to the model as the call's result (`TOOL_CALL_RESULT`). The reply follows and the stream ends in `RUN_FINISHED`. `RUN_ERROR` means that the run failed.
- **Narrow-only session ownership:** `createAgUiHandler` passes `authorization.ownership` both when opening the session (`agent.session({ id: threadId, create, ownership: authorization.ownership })`) and on `session.stream` / `session.resume`. A session open happens before the SSE response starts.
- **Indistinguishable `404` on absent or foreign sessions:** `SessionNotFoundError` and `OwnershipScopeError` map to `404 ERR_PRISM_AG_UI_NOT_FOUND` (`{"error":{"code":"ERR_PRISM_AG_UI_NOT_FOUND","message":"Session not found"}}`) before the SSE stream opens, so a response never distinguishes an absent thread from another user's thread.
- **Durable interrupts:** a resume reads its interrupts from the thread session's stored `suspended_run` entry (the kernel's `pendingSuspensionOf`, through the kit's `pendingFromSuspension`), not from handler memory. An interrupt id is the `approvalId` of its pending decision, new for every suspension, so an answer that arrives twice never settles a later request, and a resume works on a new handler after a restart or on another replica over the same store, and the handler keeps nothing per suspension. The thread is opened with the caller's ownership first, so a resume from another scope is the same `404 ERR_PRISM_AG_UI_NOT_FOUND` as an absent thread; an interrupt id that does not match the stored suspension (stale, foreign, repeated) is `400 ERR_PRISM_AG_UI_INPUT` "Resume does not match the pending interrupt". A resume costs one branch read, from the open handle's cached branch when the thread is open.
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
- Sessions: a thread's handle closes after 15 minutes idle; 256 open handles per handler. With a kit lifecycle, `drainTimeoutMs` defaults to 30,000 for the drain bound and `/healthz` and `/readyz` are served.
- Resume: each decision matches a distinct pending interrupt of the thread's stored suspension, so the count is bounded by the agent's `ceilings.pendingDecisions`; a payload is exactly `{ outcome }` and at most 64 KiB.

SSE only; WebSocket, protobuf and push stay undeclared.

Run the demos with `bun examples/ag-ui-server.ts` (approval interrupt/resume), `bun examples/ag-ui-widget.ts` (a chat page), `bun examples/ag-ui-a2ui.ts` (A2UI painting), and `bun examples/ag-ui-mcp-apps.ts` (MCP Apps proxy).

Protocol dependencies are optional peers of `@arnilo/prism-hosts`. Install `@ag-ui/core@1.0.4` and `zod@^4.6.6` for the handler's protocol validation. The renderer and the widget only need `@ag-ui/core`. See the [bundle dependency table](../README.md).
