# @arnilo/prism-hosts/remote

Host library that serves a Prism `Agent` to remote clients and connects to remote agents over `prism.remote/1`.

## Install

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

This is a host library, not a native package: import it in the host; do not add it to an agent's manifest or `packages` list. Network serving requires Bun. It registers no tools, skills, commands, hooks, slots, or services and declares no package capabilities.

## What it does

- `serveAgent(agent, { transport, authenticate?, authorize?, authorizeAdmin?, ownershipFor?, operator?, allowModifiedArguments?, hostUi?, resumeAuthority?, limits?, endpointId? })` serves any `Agent` over `prism.remote/1`: open, list, and resume sessions; `run` with events streamed as unchanged `run.event` notifications, then `run.settled`; `steer`, `abort`, `commands.*`, `inspect`, `models.list`, and `sessions.messages`.
- `remoteHostUi()` is a plain `HostUi`. Create the agent with it as `host.ui` and pass the same object to `serveAgent({ hostUi })`. Session-scoped requests route to a connection of the session's owning principal; agent-scoped requests (`sessionId` absent) route only to operator connections (`operator(principal) === true`, or single-principal connections). With no matching connection, or after a disconnect, it answers `unavailable`, so the kernel suspends the run durably (`suspended_run`). Package requests that do not suspend fail closed under their own contract.
- When the owning principal next initializes or reopens a suspended session, the server sends one `hostUi.request` per pending decision (read from the session's branch, so it works after a restart). The answers become `session.resume(decisions)`.
- Notifications for a run can arrive before the `run` response. Route them by `sessionId`.

- A network credential can expire: see [Credential expiry](#credential-expiry-and-re-authentication). Operators can list and abort runs: see [Admin runs](#admin-runs). One principal has at most `limits.maxActiveRunsPerPrincipal` runs active: see [Run cap](#run-cap).
- `connectAgent(endpoint, { host?, mirror?, ownership?, endpointId?, limits?, refreshToken? })` returns an `Agent` proxy (`endpoint` is `{ kind: "stdio", command, env?, cwd? }` `{ kind: "memory", transport }`, `{ kind: "websocket", url, token? }`, or `{ kind: "http", url, token? }`). Use it anywhere an `Agent` goes, for example `agentNode({ agent: remote })`.
  - Forwarded events keep their catalog `type` and gain `origin.remote`. An event that already has a nested `origin` keeps it. Every `tool.*` event carries `origin.executedBy: "external"`: the remote ran the tool under its own `tool.call` gate, so no local hook fires.
  - The remote's `hostUi.request`s go to `host.ui`. With no local UI they answer `unavailable`, the remote run suspends, and `run()` resolves `status: "suspended"` with the pending decisions; `session.resume(decisions)` continues it.
  - `mirror: store` archives each remote session into `store`: one links `metadata` entry (the session's `parent`, plus `actor: { kind: "prism", agent }`), then one `message` entry per `message.completed` (never per delta). `createSessionIndex(store).search({ query, workflowRunId })` finds them. Mirroring trusts the remote's redaction: entries are stored as received.
  - `run`/`stream` send only `metadata`, `limits`, and `interactive`; `principal`, `ownership`, `redactor`, `runLedger`, and `signal` stay local (an aborted `signal` sends `abort`).
  - Unsupported on a remote: `fork`, `checkout`, `compact`, `contextMeter`, `entries()` without a mirror, `models.resolve`, and `sessions.get/delete/search`. They fail with `remote_unsupported`.
  - A disconnect rejects the active run with `disconnected`; the remote run suspends at its next ask.

## When to use it

Serve an agent in another process, connect a workflow to a remote worker, or route a remote approval to the host's UI. The remote agent owns its packages, tools, persistence, and gates.

## Configuration

### `serveAgent(agent, options)`

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `transport` | stdio, WebSocket, HTTP, or `RemoteTransport` | required | Listener or frame transport. |
| `hostUi` | `HostUi` from `remoteHostUi()` | absent | Same object used as the agent's `host.ui`. |
| `resumeAuthority` | `RemoteResumeAuthority` | absent | Host-owned resume coordinator shared with other entry points, such as a headless router. |
| `authenticate` | `(Request) => { principal, expiresAt? } \| undefined`, optionally async | bearer auth | Network authentication override; throwing denies access. `expiresAt` is an ISO time, see [Credential expiry](#credential-expiry-and-re-authentication). |
| `authorize` | `RemoteAuthorize` (`({ principal?, method, params, sessionId? }) => boolean \| Promise<boolean>`) | absent | Optional per-method authorizer checked before every dispatched RPC request, before `initialize` includes `agent.inspection` (with `method: "inspect"`), and before reconnect/reopen pending-decision auto-resume (with `method: "sessions.resume"`). Refusal or throw fails closed (`forbidden`, `-32016`; `initialize` omits `inspection`; auto-resume leaves decisions pending). |
| `authorizeAdmin` | `RemoteAuthorizeAdmin` (`(principal, method) => boolean \| Promise<boolean>`) | absent | Turns on `admin.runs.list` / `admin.runs.abort`, see [Admin runs](#admin-runs). |
| `ownershipFor` | `(principal: Principal) => OwnershipScope` | `{ userId: principalKeyOf(principal) }` (no `userId` when the agent's own `ownership` sets one) | Derives the kernel `OwnershipScope` for an authenticated principal across `sessions.open`, `sessions.list`, `run`, `sessions.resume`, and pending-decision resume. `() => ({})` turns principal isolation of stored sessions off: every principal shares them. |
| `operator` | `(principal: Principal) => boolean` | absent | Marks a principal as an operator allowed to receive agent-scoped `hostUi` requests and `agent.event` notifications. |
| `allowModifiedArguments` | `boolean` | `false` | Allows clients to send `Decision.modifiedArguments` in `sessions.resume` (re-gated by the kernel before execution). |
| `endpointId` | string | random id | Endpoint attribution sent to clients. |
| `limits` | `RemoteLimitOptions` | below | Bounds shared by dispatchers and transports. |

Network `transport` fields:

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `kind` | `"websocket" \| "http"` | required | WebSocket or HTTP with SSE. |
| `hostname` | string | `127.0.0.1` | Non-loopback requires `authenticate`. |
| `port` | number | `0` | Ephemeral port. |
| `token` | secret ref only (`env:` / `keyring:`) | generated | Resolved once; literals refused. |
| `allowedHosts` | string[] | loopback hosts with bound port | Exact Host allow-list. An empty list refuses every request. |
| `allowedOrigins` | string[] | loopback HTTP origins | Exact Origin allow-list when Origin is present. An empty list refuses every request. |
| `maxRequestBytes` | number | `limits.maxFrameBytes` | Can narrow, never exceed the frame cap. |
| `lifecycle` | `HostLifecycle` from `@arnilo/prism-hosts/kit` | absent | Serves `GET /healthz` and `GET /readyz` before the Host/Origin gate and auth, refuses new network requests and run/resume/continue calls with HTTP 503 `busy` + `Retry-After: 5` (or JSON-RPC `busy`) while draining, tracks each network run, and aborts remaining runs with `host_draining` after `drainTimeoutMs`. `served.close()` drains first when set. |

Stdio accepts optional `input` and `output`, defaulting to process stdin/stdout. Keep stdout reserved for protocol frames.

### `connectAgent(endpoint, options?)`

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `endpoint` | stdio, WebSocket, HTTP, or memory endpoint | required | Stdio: `{ kind: "stdio", command: string[], env?, cwd? }`; network: `{ kind, url, token? }`; memory: `{ kind: "memory", transport }`. |
| `host.ui` | `HostUi` | absent | Answers remote requests; absent answers `unavailable`. |
| `mirror` | `SessionStore` | absent | Opt-in local archive. |
| `ownership` | `OwnershipScope` | absent | Scope stamped on mirrored entries. |
| `endpointId` | string | server endpoint id | Override attribution for this connection. |
| `refreshToken` | `() => string \| Promise<string>` | absent | Returns a fresh bearer value when the server sends `reauth_required`; it is passed to `auth.refresh`. |
| `limits` | `RemoteLimitOptions` | below | Client dispatcher bounds. |

Network endpoint `token` is the resolved bearer value (for example `served.token`), unlike the server transport's ref-only `token`. Stdio `command` is an argv array, never shell text; its `env` overlays the inherited environment. Dispose the proxy to close the connection and terminate its owned child.

### Limits

| Field | Default | Hard maximum | Purpose |
| --- | --- | --- | --- |
| `maxFrameBytes` | 1,048,576 | 16,777,216 | UTF-8 bytes per frame (minimum 1024). |
| `maxConnections` | 64 | 1024 | Network connections. |
| `keepAliveMs` | 15,000 | 60,000 | Idle time before an SSE keep-alive comment. |
| `maxStalledMs` | 30,000 | none | An HTTP event stream whose client reads nothing for this long is closed. |
| `maxConcurrentRequests` | 16 | 256 | Concurrent inbound handlers. |
| `maxPendingRequests` | 64 | 1024 | Outstanding outbound requests. |
| `maxQueuedEvents` | 1000 | 100,000 | Queued transport events. |
| `idleSessionMs` | 900,000 | none | A held session handle not running for this long is closed. |
| `maxSessionsPerPrincipal` | 32 | none | Session handles one principal holds; at the cap the least recently used idle one is closed, else `sessions.open` fails `overloaded`. |
| `maxActiveRunsPerPrincipal` | 4 | none | Runs, resumes and continues one principal has active at once; beyond it they fail `busy`. |
| `reauthNoticeMs` | 30,000 | none | How long before a credential expires the server sends `reauth_required` (half the remaining lifetime when that is shorter). |

All limits are positive safe integers, and the host's value is the cap. Slow consumers disconnect rather than grow an unbounded queue.

## Protocol

JSON-RPC 2.0 frames negotiate `prism.remote/1` in `initialize`. Unsupported versions fail with `protocol_unsupported` before sessions open. Capabilities are the intersection of both peers' known `hostUi`, `hostUi.secret`, `agentEvents`, `settled.compact`, `auth.refresh` (offered by the server on a connection with `authenticate`) and `admin` (offered to an authenticated connection when `authorizeAdmin` is set) flags; unknown flags are ignored.

A connection initializes once. A second `initialize`, after or while the first succeeds, gets `invalid_request` (`-32600`, "already initialized") and changes nothing: the host-UI binding, the `agent.event` subscription and the `authorize` result of the first stay. A failed `initialize` (`protocol_unsupported`, `invalid_params`) may be retried. Over HTTP, a `POST /rpc` body that is not a JSON-RPC 2.0 object is answered `400` with a JSON-RPC `invalid_frame` error (`-32600`, id `null`).

| Method | Direction | Behavior |
| --- | --- | --- |
| `initialize` | client → server | Protocol, capabilities, the client's inbound `maxFrameBytes` (optional, at least 1024), endpoint and agent descriptors (`agent.inspection` is omitted when `authorize` refuses `inspect`). |
| `sessions.open` | client → server | Create or reopen a session, optionally with parent links. An id the principal already holds returns that handle without reopening it. |
| `sessions.close` | client → server | Close and forget the principal's handle (`session_not_found` for another principal's id). The proxy's `Session.close()` sends it and ignores `method_not_found` from an older server. |
| `sessions.list` | client → server | List sessions with a query. |
| `sessions.resume` | client → server | Resume pending decisions. |
| `sessions.continue` | client → server | `Session.continue()`: a run with no new input on a branch that owes a model turn. Rejects with `nothing_to_continue` when nothing is owed; the proxy turns that into `SessionContinueError`. |
| `sessions.messages` | client → server | Read branch messages, without the raw vendor data (`wire`) of provider-run tools. |
| `run` | client → server | Start a run; returns run id. `input` is a string or `user` messages whose content blocks are `text`, `image`, `audio`, `file`, `document` or `video`; any other role or block type is `invalid_params` naming the field (for example `input[0].role must be "user"`). History comes from the session store. |
| `steer` | client → server | Steer an active session. `input` follows the `run` rule. |
| `abort` | client → server | Abort an active session. |
| `commands.list` | client → server | List command descriptors. |
| `commands.run` | client → server | Run a command, optionally in a session. |
| `inspect` | client → server | Agent inspection. |
| `models.list` | client → server | List models. |
| `auth.refresh` | client → server | `{ token }`: renew the connection's credential before it expires. Answers `{ expiresAt? }`. Only with `authenticate`. |
| `admin.runs.list` | client → server | `{ principal?, sessionId?, status? }`: active runs of every principal. Only with `authorizeAdmin`. |
| `admin.runs.abort` | client → server | `{ runId }`: abort any principal's run. Only with `authorizeAdmin`. |
| `reauth_required` | server → client notification | `{ expiresAt }`: the credential is about to expire. |
| `hostUi.request` | server → client | Request a negotiated UI answer. |
| `run.event` | server → client notification | Unchanged catalog event with session/run ids. |
| `run.event.omitted` | server → client notification | `{ sessionId, runId, type, bytes }` in place of a `run.event` whose frame would exceed the frame bound. Read the full message with `sessions.messages`. |
| `run.settled` | server → client notification | Final run result. Always sent, see [Frame bound](#frame-bound). |
| `agent.event` | server → client notification | Negotiated agent-scoped event. |

### Frame bound

The server measures every frame it sends before handing it to the transport, so stdio, WebSocket, and SSE behave the same. The bound is the server's `limits.maxFrameBytes`, lowered to the `maxFrameBytes` the client announced in `initialize`; a client's value never raises it. A response over the bound becomes a `frame_too_large` error for that request. An event over the bound becomes a `run.event.omitted` notice and forwarding continues.

`run.settled` always arrives, in the largest form that fits:

1. The full result (`text`, `content`, `message`, `messages`, …), unless the client negotiated `settled.compact`.
2. The compact result: no `text`, `content`, or `messages`. The client rebuilds `text` and `content` from `message`, and `messages` from the `message.completed` events it received. `connectAgent` offers `settled.compact` and does this.
3. The compact result without `message`, with `truncated: true`.
4. Only `sessionId`, `runId`, `status`, `leafId`, and `truncated: true`.

A WebSocket send that meets backpressure waits for Bun's `drain` before the next frame instead of closing the connection.

### Wire parameter allow-lists (`wire.ts`)

Every inbound wire payload is validated before reaching the kernel; unknown or out-of-range fields fail closed with `invalid_params`:

| Surface | Allowed fields & bounds | Rejected / stripped |
| --- | --- | --- |
| `run.options` / `sessions.resume.options` / `sessions.continue.options` | `metadata` (object), `limits` (object: run-limit axes that only narrow the agent's resolved limits; `null`, `maxHookTimeMs` (host only: a short one would skip `onError: "ignore"` hooks), an unknown axis, or a value above the agent's is `invalid_params`), `interactive` (boolean) | `principal`, `ownership`, `redactor`, `runLedger`, `signal`, and any unknown key (`invalid_params`). |
| `sessions.resume.decisions[]` | `approvalId` (non-empty string ≤ 256), `outcome` (`allow_once` \| `allow_for_run` \| `reject_once` \| `reject_for_run`), `reason` (string ≤ 2 KiB), `elicitation` (JSON object, only for pending `elicitation` decisions), `modifiedArguments` (JSON object, only when `allowModifiedArguments: true`) | `modifiedArguments` when `allowModifiedArguments` is omitted/`false`, `elicitation` on `tool_approval` decisions, and any extra key (`invalid_params`). |
| `steer.options` | `softInterrupt` (boolean) | Any other key or non-boolean `softInterrupt` (`invalid_params`). |
| `sessions.list.query` | `cursor` (non-empty string ≤ 512), `limit` (integer `1..100`), `order` (`"asc"` \| `"desc"`), `agentId`, `parentSessionId`, `workflowRunId`, `delegationId`, `actorAgent` (non-empty strings ≤ `MAX_SESSION_LINK_ID_LENGTH`), `actorKind` (`"prism"` \| `"external"`) | Client-supplied `tenantId`, `accountId`, `userId` are stripped (server `ownershipFor` scope applies); any other key or out-of-range value is `invalid_params`. |
| `sessions.open.parent` | `sessionId`, `agentId`, `workflowRunId`, `delegationId` (non-empty strings ≤ `MAX_SESSION_LINK_ID_LENGTH`) | Any other key, empty string, or string > 256 chars (`invalid_params`). |

Stdio uses newline-delimited JSON; WebSocket uses one frame per message; HTTP uses JSON POST bodies and SSE `data` frames. A run's notifications can precede its request response: route by session id.

## Session handles

The server holds one session handle per session id, owned by the principal that opened it. `run`, `sessions.resume`, `sessions.continue`, and the other session methods use that handle.

- A repeat `sessions.open` of a held id returns the held handle. Two concurrent first opens both open, and the one that loses closes its handle.
- `sessions.close { sessionId }` (the proxy's `Session.close()`) closes the handle. A disconnect does not: a client may reconnect.
- A handle with no run in progress for `limits.idleSessionMs` is closed; the next `sessions.open` reopens it from the store. One timer serves the whole server.
- `limits.maxSessionsPerPrincipal` bounds the handles one principal holds. A new open at the cap closes that principal's least recently used idle handle, or fails with `overloaded` when every one is running.
- `served.close()` closes every handle (a running one is aborted first). With a network `lifecycle`, it calls `lifecycle.drain()` before closing connections; health and readiness routes bypass the gate and auth only when the lifecycle is given.

## Run cap

One principal has at most `limits.maxActiveRunsPerPrincipal` (default 4) runs active at once, counted over all its connections: `run`, `sessions.resume`, `sessions.continue` and the pending-decision auto-resume. The next one fails `busy` with the limit named in the message, and the slot is free again when a run's events end. Connections without `authenticate` share one principal. `maxSessionsPerPrincipal` separately bounds open handles.

## Credential expiry and re-authentication

`authenticate` may return `expiresAt` (ISO time) with the principal. An unreadable or past value refuses the request (`401`). Without `expiresAt`, a connection is authenticated once, when it opens.

With it, on a WebSocket or HTTP+SSE connection:

1. `reauth_required { expiresAt }` is sent `limits.reauthNoticeMs` before the expiry.
2. `auth.refresh { token }` before the expiry runs `authenticate` again, on a request with the opening request's URL and headers, `authorization: Bearer <token>`, and no cookie. The same principal `kind` and `id` moves the connection to the new expiry, with `ownershipFor` and `operator` recomputed. Another principal or a refusal closes the connection with `unauthorized` (over HTTP the close can overtake the reply, so the client may see `disconnected`). `authorize` is asked for `auth.refresh` with empty `params`: it never sees the token.
3. At the expiry, every further request fails `unauthorized`, `agent.event` and `hostUi.request` stop, and a question already asked resolves `unavailable` (the run suspends). A run in flight is not aborted: its `run.event`s and `run.settled` still arrive, then the connection closes. With no run in flight it closes at once.

`connectAgent({ ... }, { refreshToken })` does step 2 itself. Over HTTP it sends `auth.refresh` with the old bearer, then uses the new one for later requests. An HTTP request sent after the expiry is refused `401`, which closes that client's connection.

## Admin runs

`authorizeAdmin(principal, method)` turns on two methods. Both see every principal's runs, so only return `true` for operators. It is asked on each call, after `authorize`; `false` or a throw fails `forbidden`. Without it, or on a connection without `authenticate`, they fail `method_not_found`.

- `admin.runs.list { principal?, sessionId?, status? }` returns `{ runs: [{ runId, sessionId, principalId, principalKind, status, startedAt, traceId? }] }`. `principal` matches a principal id; `status` is `running` or `aborting` (an admin or drain abort is pending). A run appears once its first event has named it.
- `admin.runs.abort { runId }` aborts the run with error code `admin_abort`; its owner receives `run.settled` with status `aborted`. An id that is not active fails `not_found`. The run is aborted through its session and through `RunOptions.signal`, so a `resumeAuthority` that runs its own session handle must pass `options` to it.

```ts
serveAgent(agent, {
  transport: { kind: "websocket" },
  authenticate: async (request) => {
    const claims = await verifyBearer(request.headers.get("authorization"));
    return claims && { principal: { kind: "user", id: claims.sub }, expiresAt: new Date(claims.exp * 1000).toISOString() };
  },
  authorizeAdmin: (principal) => operators.has(principal.id),
  limits: { maxActiveRunsPerPrincipal: 2 },
});
```

## Attribution and mirroring

An event without an origin gains `{ kind: "prism", agent, agentId, remote: endpointId, depth: 0 }`. Existing origins keep every field and gain `remote` only if absent: the innermost endpoint wins across multiple hops. Every forwarded `tool.*` event sets `origin.executedBy: "external"`, even when `origin.kind` is `"prism"`. This means external to the connecting host: the remote's tool gate ran, and no local `tool.call` hook fires.

Mirroring is off by default. Enabling it adds one links metadata write when a session is new and one write per completed message, never per delta. Entries chain through `parentId`, retain workflow `parent` links, and carry `metadata.remote` and optional local ownership. Only `message.completed` is archived; user inputs and remote internal entries are not copied. Search with `createSessionIndex(store).search({ query: "report", workflowRunId })`. Run settlement waits for mirror writes; a write failure rejects locally even if execution completed remotely.

Mirroring trusts the remote's redaction and stores messages as received, without a second redactor. Choose a trusted remote and scope the local store appropriately.

## Suspension and failure behavior

`remoteHostUi()` is a plain `HostUi`. Pass the same object to `createAgent({ host: { ui } })` and `serveAgent(agent, { hostUi: ui })`. No attached client or a lost connection answers `unavailable`. Only kernel asks and elicitations have durable suspension semantics; other package requests fail closed under their own contract. Use a persistent store on the served agent to survive restarts.

A later client initializes and opens the suspended session; the server reads pending decisions from the remote branch and sends UI requests, then resumes from answers. Unavailable answers leave decisions pending. Explicit `session.resume(decisions)` also works. A disconnected active proxy run rejects with `disconnected`; reconnect and reopen the session to inspect or continue it. Disposing a stdio proxy terminates its owned child, so persistence is needed for later recovery.

Events are forwarded unchanged. A provider attempt that ends with `turn.completed { error }` may be retried after it streamed output; a remote client discards that attempt's deltas ([Events](../../../docs/events.md#failed-attempts)).

The proxy caches `inspect()` and command descriptors at initialization. Unsupported local operations fail with `remote_unsupported`; there is no local execution fallback. No extra model calls are made by this library.

## Network transports

```ts
const served = serveAgent(agent, { transport: { kind: "http", port: 0 }, hostUi: ui });
const remote = await connectAgent({ kind: "http", url: served.url!, token: served.token });
// Use remote as an Agent, then await remote.dispose() and served.close().
```

Use `kind: "websocket"` on both sides for WebSocket. Each socket or SSE stream owns a dispatcher connection. HTTP uses `GET /events` for notifications and server requests; its `x-prism-connection` header identifies the stream. `POST /rpc?connection=<id>` carries client frames, returning RPC responses in the POST body. Server-request answers and notifications return 202.

The default bind is `127.0.0.1` on an ephemeral port, with a random 32-byte bearer token available only on `served.token`. Server configuration accepts `token: "env:NAME"` or `"keyring:name"`; literals fail with `literal_secret`. Keyring uses Bun's OS secret store, service `prism`; await `served.ready` before reading `url` or `token` for a keyring ref. Resolution failure rejects `ready` without opening a listener. Env refs resolve synchronously once at startup.

`authenticate(request)` on `serveAgent` replaces bearer authentication and must return `{ principal, expiresAt? }` or `undefined`. Throws deny access. Non-loopback binds require this hook. Its principal supplies every run and resume; HTTP reauthenticates every POST and requires the same principal as the SSE stream. Wire callers cannot choose a principal.

Authorization travels only in `Authorization: Bearer`, never query parameters. Browser WebSocket clients cannot set this header: use a host authentication hook or HTTP with SSE. The client rejects credential-bearing URLs and redirects.

Host matching includes the port and is exact, case insensitive. Default allowed hosts are `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>`. Default allowed origins are their `http://` origins. Missing Origin is accepted; a present unlisted Origin is rejected. Set `allowedHosts`/`allowedOrigins` on the transport to customize; an explicit empty list refuses every request. The gate is the host kit's `hostOriginGate` ([kit](../kit/README.md)).

`maxRequestBytes` defaults to `limits.maxFrameBytes` and can only narrow it. Bodies are capped while reading. With a network `lifecycle` (kit `createHostLifecycle`), `GET /healthz` and `GET /readyz` answer before the gate/auth, new work answers `503 busy` with `Retry-After: 5` on HTTP or JSON-RPC `busy` over an open connection while draining, and the drain aborts remaining runs with `host_draining`. Authentication, Host and Origin gates run before dispatch, including WebSocket upgrades. Errors use fixed codes and do not echo credentials or hook errors. A handler failure that is not a `RemoteError` answers `internal_error` with the text `Internal error` and `data.correlationId`; the original message and cause go to the agent's `host.log` under that id.

`limits.maxConnections` defaults to 64 (hard maximum 1024); `limits.keepAliveMs` defaults to 15000 (hard maximum 60000). An SSE comment is sent after `keepAliveMs` of idle time, and cancellation releases its dispatcher and HostUi binding. A full SSE buffer (`maxQueuedEvents` frames) makes the sender wait; a client that reads nothing for `limits.maxStalledMs` (default 30000) is disconnected. Queues and WebSocket backpressure are bounded.

## Multi-user deployments

Every connection opened on a served agent is partitioned by its authenticated `Principal` (`kind` and `id`). Single-principal transports (`stdio`, memory, or loopback bearer authentication where `authenticate` is omitted) share the default single-principal partition, which also acts as operator.

- **Session isolation floor:** `ServerState.sessions` is keyed by principal and session id, backed by an $O(1)$ `sessionOwners` map. For sessions open in this process, independently of `ownershipFor`, any wire call (`sessions.open(id)`, `sessions.messages`, `run`, `steer`, `abort`, `sessions.resume`, `sessions.continue`, or `commands.run` with `sessionId`) for a session owned by another principal rejects with `session_not_found`.
- **Kernel ownership scope (`ownershipFor`):** Sessions in the store, including ones evicted, written before a restart, or written by another replica, are isolated by the kernel ownership scope. With `authenticate` set and no `ownershipFor`, the scope is `{ userId: principalKeyOf(principal) }`, minus a `userId` the agent's own `ownership` already sets; `ownershipFor: () => ({})` shares sessions between principals. The scope is passed into `sessions.open` (`SessionOptions.ownership`), `sessions.list` (stripping any client-supplied ownership keys), `run`, `sessions.resume`, `sessions.continue`, and reconnect pending-decision resume (`RunOptions.ownership`).
- **Owner-routed `remoteHostUi` and pending delivery:** Requests carrying `request.sessionId` route in $O(1)$ to a bound connection of that session's owning principal, or return `unavailable` (suspending the run durably) if that principal has no bound connection. On connect, `deliverPending` delivers only the connecting principal's suspended sessions. When `authorize` is configured, this reconnect/reopen auto-resume path runs through the same `"sessions.resume"` policy: it checks `authorize({ principal, method: "sessions.resume", params: { sessionId }, sessionId })` before sending `hostUi.request` prompts and re-checks with `params: { sessionId, decisions }` before resuming; a refusal or throw leaves pending decisions unresumed.
- **Per-method authorization (`authorize`):** Recommended on every multi-user deployment. `authorize({ principal?, method, params, sessionId? })` runs before every dispatched request (`commands.list`, `commands.run`, `inspect`, `models.list`, `sessions.open`, `sessions.close`, `sessions.list`, `sessions.messages`, `sessions.resume`, `sessions.continue`, `run`, `steer`, `abort`), independently before `initialize` projects `agent.inspection` (`method: "inspect"`), and on reconnect/reopen pending-decision auto-resume (`method: "sessions.resume"`). A refusal or thrown error answers JSON-RPC `-32016` (`forbidden`) and runs nothing; for `initialize`, a refused `inspect` omits `agent.inspection` rather than failing the connection (and `connectAgent` falls back to `[]` if `commands.list` is forbidden). Session visibility boundaries still answer `session_not_found` (`-32010`), never `forbidden`. Without `authorize`, behavior is unchanged.
- **Operator-only agent-scoped requests and events (`operator`):** `hostUi` requests without a `sessionId` and `agent.event` notifications without a `sessionId` (or from host-local sessions not owned by a remote principal) route only to connections where `operator(principal) === true` (or single-principal connections). Session-scoped `agent.event` notifications (`session.opened`, `background.*`) reach only that session's owning principal.

```ts
serveAgent(agent, {
  transport: { kind: "websocket", hostname: "0.0.0.0", port: 8443 },
  authenticate: verifyJwt,
  authorize: ({ principal, method }) =>
    (method !== "commands.run" && method !== "inspect" && method !== "models.list") || principal?.kind === "service",
  ownershipFor: (p) => ({ userId: p.id }),
  operator: (p) => p.kind === "service",
  hostUi,
});
```

## Conformance

`@arnilo/prism-hosts/remote/testing` exercises run, stream, steer, abort, resume,
inline HostUi answers, commands, and suspension on disconnect over stdio,
WebSocket, and HTTP with SSE. Every collected event must carry `origin.remote`
and must exclude the network bearer token. Results identify each transport and leg.

```ts
import { remoteConformance } from "@arnilo/prism-hosts/remote/testing";

const result = await remoteConformance({
  module: new URL("./fixture-agent.ts", import.meta.url).href,
  prompts: { run: "hello", approve: "write the file" },
});
if (result.failures.length) throw new Error(JSON.stringify(result.failures));
```

The module exports `async create({ hostUi, stateDirectory })`, returning a fresh
Agent with the supplied HostUi. The `run` prompt must complete without approval;
`approve` must request approval before completing. Include at least one command
that accepts no arguments and returns a deterministic result. The suite compares
stream event types and order with a fresh in-process agent.

Use `stateDirectory` for the fixture's persistent store. Stdio reconnect starts a
new child using the same directory; its fixture drains the pending approval before
exiting. The fixture module is loaded in both the caller and a Bun child process,
so its imports must resolve in both. The suite creates and removes its temporary
directories; it never constructs an agent or imports kernel testing helpers.

The optional second argument accepts `transports` (default all three) and
`timeoutMs` (default 2000 per leg). A timeout reports the transport and leg name.
The stdio fixture ships under `src/testing-fixtures` with the package.

## Example

A manifest-free host can serve an already constructed agent:

```ts
import { createAgent, providerDone, providerTextDelta } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { connectAgent, remoteHostUi, serveAgent } from "@arnilo/prism-hosts/remote";

const ui = remoteHostUi();
const agent = await createAgent({
  model: { provider: "mock", model: "demo" },
  packages: [mockProvider([[providerTextDelta("Hello"), providerDone()]])],
  host: { ui },
});
const served = serveAgent(agent, { transport: { kind: "http", port: 0 }, hostUi: ui });
await served.ready;
const remote = await connectAgent({ kind: "http", url: served.url!, token: served.token });
try {
  console.log((await (await remote.session()).run("hello")).text);
} finally {
  await remote.dispose();
  await served.close();
  await agent.dispose();
}
```

Run `bun examples/remote-agent.ts` from the repository for the offline stdio example: a child mock agent asks approval through local scripted UI, runs beside a local workflow agent, prints the merged event stream with `origin.remote`, and finds both replies in one SQLite search. The paired `remote-agent-server.ts` owns stdout for protocol traffic.

When a headless router can also resume this agent, pass the same `createResumeAuthority(agent)` instance to `serveAgent` and `routeHostUi` as `resumeAuthority`. Both reconnect delivery and explicit `sessions.resume` then use its guarded resume stream while preserving connection principal and stream limits. The remote library imports no headless implementation. Without this option the existing remote-only guard applies; separate authorities or direct kernel resumes are not coordinated. Cross-process arbitration remains outside this guard.
