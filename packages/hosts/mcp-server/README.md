# @arnilo/prism-hosts/mcp-server

Host library serving a Prism **agent** over the Model Context Protocol (MCP).

`serveMcp(agent, options)` exposes the agent as one tool (`prompt`, rename with `toolName`) and lists
the agent commands named in `prompts` as MCP prompts (none by default). It never dispatches a bare tool: every call runs
`session.run(prompt)` on the session bound to the MCP session, so approvals, governance hooks, and
limits all fire. Serving a generic `ToolDefinition[]` to a vendor's own agent is
[`serveTools`](#serving-tools-and-permissions-to-an-external-agent), built beside `serveMcp` on the
same transport helpers.

```ts
import { createAgent } from "@arnilo/prism";
import { mcpHost, serveMcp } from "@arnilo/prism-hosts/mcp-server";

const agent = await createAgent({ model, packages, host: mcpHost() });
await serveMcp(agent, { stdio: true }).closed;
```

## Transports

`serveMcp` takes exactly one of:

| Option | Transport | Handler |
| --- | --- | --- |
| `{ stdio: true }` | dual-era stdio subprocess | `servePrismMcpStdio` |
| `{ transport }` | caller-owned `Transport` (in-process tests, embedded hosts) | `servePrismMcpStdio` |
| `{ http: { … } }` | MCP 2026-07-28 Streamable HTTP + 2025 legacy fallback | `createPrismMcpWebHandler` |

The returned handle carries `closed`, `close()`, and — for `{ http }` — a web-standard
`handler(request) => Promise<Response>`.

`{ http }` is closed by default:

- **`authorize` is required.** Without it `serveMcp` throws `ERR_PRISM_MCP_AUTHORIZE_REQUIRED` at
  construction. stdio and a host `transport` keep it optional: the host owns that pipe.
- **Loopback Host by default.** Without `http.allowedHosts`, the Host header (or, when a web-standard
  request carries none, the request URL's host) must be `localhost`, `127.0.0.1` or `[::1]`, on any
  port; anything else answers 403 `Invalid Host header`, so a DNS-rebound page cannot reach a local
  server. An explicit `allowedHosts` replaces the default (exact `host[:port]` match); an empty list
  refuses every request.
- **`http.requestStateKey` is required** unless `approvals: "deny"`. It signs the `requestState` that lets an
  approval resume on a later request (see [Sessions and approvals](#sessions-and-approvals)). Pass an `env:` or
  `keyring:` ref (a literal string is refused) or the key bytes, at least 32 bytes. Without it `serveMcp` throws
  `ERR_PRISM_MCP_CONFIG` at construction. Every instance that can receive a follow-up needs the same key.
- **Streams hold their slot.** A request holds one of `maxConcurrentRequests` (default 32) until its response body
  ends or the client cancels it, so an open event stream (a 2025-era `GET` stream, a `subscriptions/listen`
  stream) counts against the cap, and a request over the cap answers 503 `MCP server is busy`. A stream is
  ended at `requestTimeoutMs` (default 60,000) like any other request; the client reconnects.
- **Lifecycle and probes.** `http.lifecycle` (kit `createHostLifecycle`) adds `GET /healthz` and `GET /readyz`
  before the Host/Origin gate and auth on both `serveMcp({ http })` and `createPrismMcpWebHandler`, refuses new
  requests with `503` and `Retry-After: 5` while draining, tracks each agent run/request, and aborts remaining
  work with `host_draining` after `drainTimeoutMs`. `close()` drains first. Without a lifecycle, the handler
  serves no health route and behaves as before; any other path still checks the gate and auth.

```ts
serveMcp(agent, {
  http: { requestStateKey: "env:PRISM_MCP_STATE_KEY" },
  authorize: ({ authInfo }) => {
    const claims = verify(authInfo);
    return claims
      ? { allowed: true, ownership: { tenantId: claims.tenantId, userId: claims.userId }, metadata: { clientId: authInfo?.clientId } }
      : false;
  },
  prompts: ["summarize"],
});
```

`prompts` lists the agent commands served as MCP prompts. The default is none: a command is host
functionality a client sees only when the host names it. A name that is not an agent command throws
`ERR_PRISM_MCP_UNKNOWN_PROMPT` at construction. Both transport helpers stay public and can be used
directly with any `McpServer` factory. `createPrismMcpWebHandler` takes a factory, not an instance: it
serves one fresh `McpServer` per stateless request or per stateful session.

## Serving tools and permissions to an external agent

`serveTools(run, options)` bridges a subset of a run's tools to an external agent over the run's
callback broker, so the vendor's own agent loop calls Prism tools through the same `tool.call` gate
the internal loop uses. It is what a Prism *driver* hands its vendor binary; the vendor maps the
neutral `endpoint` into its own MCP configuration.

```ts
import { serveTools } from "@arnilo/prism-hosts/mcp-server";

const served = await serveTools(run, {
  broker,
  tools: definitions,
  allow: ["read", "edit"],
  transport: "loopback-http",
  origin: { kind: "external", agent: "claude", agentId: "claude", vendor: "anthropic", depth: 0 },
});
try {
  // spawn the binary with served.endpoint in its MCP config and served.env in its environment
} finally {
  await served.close();
}
```

| Option | Meaning |
| --- | --- |
| `broker` | The run's callback broker. `serveTools` mounts its handler on `broker.route("mcp")`. |
| `tools` | The `ToolDefinition[]` the allow list resolves against (there is no run-time registry read). |
| `allow` | Tool names to serve. Empty fails with `serve_tools_empty`; an unknown name fails with `unknown_tool` before anything is served. |
| `transport` | `"loopback-http"` or `"stdio-relay"`. |
| `origin` | The bridge origin every served call is attributed to. |
| `prefix` | Prepended to each served tool name in `tools/list` and `tools/call`. |
| `resources` | Static `{ uri, name, mimeType?, text }` resources, each bounded to 256 KiB. `skillResources` builds the entries for skills that go with the served tools ([below](#lending-skills-with-tools)). |
| `limits` | `{ maxConcurrentCalls?, resultBytes? }`. Defaults 8 / 1 MiB; the host's values are the caps. Caps text, `structuredContent`, and the envelope body alike. |
| `permissionTool` | `{ name, effects?, rewrite?, codec? }`: also serve a permission-prompt tool backed by `run.ask`. |
| `relay` | `{ command }`, required for `stdio-relay`. |
| `headerEnv` | The bearer-token variable name. Default `PRISM_MCP_TOKEN`. |

The handle returns `endpoint`, `env`, `tools`, and `close()`:

| Transport | `endpoint` | `env` |
| --- | --- | --- |
| `loopback-http` | `{ transport: "http", url: <broker>/mcp, headerEnv }` | `{ [headerEnv]: <broker token> }` |
| `stdio-relay` | `{ transport: "stdio", command, args: […, "relay", "mcp", "--run", <run dir>] }` | `{}` |

The token is never part of `endpoint`. Only the allow-listed tools are registered, so every other
tool is absent from `tools/list` and a `tools/call` naming one is a JSON-RPC error that never reaches
`executeTools`. A call over `maxConcurrentCalls` is a JSON-RPC error, never queued. `close()` is
idempotent, unregisters the route (later relay frames get the broker's `no MCP route is registered`),
and closes the handler; it runs on `run.signal` abort and after an `approval_pending` result. A call
after close is refused with JSON-RPC `-32000` and `served tools are closed`.

### What a served call returns

A `tools/call` answer carries both halves of the `ToolResult`:

| `ToolResult` | Served as |
| --- | --- |
| text content | a `text` content block |
| `value`, a JSON object within `limits.resultBytes` | `structuredContent` (the same value, unmodified) |
| `value`, with no text content | a `text` block holding the clipped JSON |
| `error` | `isError: true` and one `text` block, `<code>: <message>` |
| `metadata.trust === "untrusted_external"` | one `text` block holding the kernel envelope (`formatUntrustedToolText`), so a vendor agent sees exactly what the internal loop would; `structuredContent` still carries the value, and any non-text blocks follow the envelope |
| nothing | an empty `content` array |

`structuredContent` is only sent for a JSON object: a client that advertises no output schema
validates nothing, so a bare array or primitive would be rejected by strict clients, and the value
already reaches them as JSON text. An over-cap value is not structured either — the clipped text is
the whole answer. Redaction happens in the kernel before the bridge, so both halves are the
redacted ones.

### Lending skills with tools

`skillResources(skills, servedToolNames)` turns the skills that go with the served tools into `resources` entries, so a vendor agent that lists MCP resources can read how to use what it was lent. A driver passes its run context's skills and the same list it gives `serveTools` as `allow`:

```ts
import { serveTools, skillResources } from "@arnilo/prism-hosts/mcp-server";

const lent = skillResources(context.skills.list(), allow);
const served = await serveTools(run, { broker, tools: context.tools, allow, transport: "loopback-http", origin, resources: lent.resources });
for (const skill of lent.skipped) log(`skill ${skill.name} not lent: ${skill.reason}`);
```

- **Only skills tied to the lent tools.** A skill is lent when its `requiresTools` is non-empty and every name is in `servedToolNames`. A skill with no `requiresTools` is not lent (nothing says it applies to these tools), and neither is one that needs a tool you did not serve, so guidance for a tool the vendor does not have never leaves the process.
- **Standard Agent Skills markdown.** Each resource is `prism-skill://<name>`, `text/markdown`, and holds the skill as a `SKILL.md`: frontmatter (`name`, `description`, `metadata`) and the body. It is built from the loaded skill, never from the file path, and the path is not sent.
- **Never truncated.** A skill whose rendered text is over the 256 KiB resource bound is left out and listed in `skipped` (`{ name, reason: "oversized", bytes }`).
- **Pure.** It reads nothing and sends nothing; the resources travel only through the endpoint you serve. With `prefix` set, the vendor sees prefixed tool names while a skill names the registered ones; the helper does not rewrite skill text.
- **Resource text is served verbatim.** Skills are package files and carry no secrets, but a host skill is whatever its author wrote: do not lend one that holds a secret.

### Permission tool

`permissionTool` serves one more tool, `prefix + name`, for a vendor whose binary has a
permission-prompt hook (`claude --permission-prompt-tool`). It only **asks**; it never executes. Each
call is one `run.ask`, and one bounded `prism.permissions` `external_state` entry holding
`{ toolName, toolCallId, behavior, reason }` — never the input.

Neutral input: `{ toolName: string, input: object, toolCallId?: string }`. Neutral output text:
JSON `{ behavior: "allow" | "deny", updatedInput?, message? }`.

| `run.ask` answer | Output |
| --- | --- |
| `{ allow: true }` | `{ behavior: "allow" }` |
| `{ allow: true, args }` | `{ behavior: "allow", updatedInput: args }`, only with `rewrite: true` |
| `{ allow: false, reason: "approval_pending" }` | `{ behavior: "deny", message }` — the run is suspended; the server then closes |
| `{ allow: false, reason: "non_interactive" }` | `{ behavior: "deny", message }` — no one can approve |
| any other reason | `{ behavior: "deny", message: "denied: <reason>" }` |

| Option | Meaning |
| --- | --- |
| `name` | The served tool name, `prefix + name`. Must not collide with an allow-listed tool. |
| `effects` | `(toolName) => effects` for `run.ask`. Default every effect, as `effectsTable` treats an unknown name. |
| `rewrite` | Pass `rewrite: true` to `run.ask` so a gate rewrite becomes `updatedInput`. Default `false`. |
| `codec` | `{ decode(args): PermissionRequest; encode(decision): CallToolResult }`, the only vendor-shape hook. |

```ts
import { effectsTable } from "@arnilo/prism/driver-kit";

permissionTool: {
  name: "permission",
  effects: effectsTable({ Bash: ["execute"], Write: ["write"] }),
  rewrite: true,
};
```

A `codec` replaces the neutral input and output — its `decode` receives the raw `tools/call`
arguments and its `encode` returns the whole MCP result. When a codec is set, the tool registers an
open object input schema, so any vendor shape reaches `decode`.

**It fails closed.** A throwing `decode` or gate, an `encode` that throws, and a decision that cannot
be recorded each answer `deny` in the neutral shape (`isError` only when even that cannot be built).
A custom codec that returns a non-object `input` (string, array, number or boolean) is denied as
`invalid_arguments` before any hook or prompt; wrap free text in an object such as `{ input: "..." }`.
A `deny` is a normal result, not `isError`: the vendor reads the JSON as a decision. The tool cannot
bypass `tool.call` — it only asks, so nothing runs without the gate's own answer.

## Sessions and approvals

One Prism session per MCP session: `ctx.sessionId` selects `agent.session({ id, create: true, ownership })`,
and a transport without session ids (stdio, in-process, stateless HTTP) opens `agent.session({ ownership })`
using the `ownership` returned by `authorize`. Concurrent calls on one MCP session share one handle.
Each stateful or connection-scoped transport session binds its cached handle and pending approvals to its
first authorized ownership scope; a later request on the same transport whose authorized scope differs, or
a persisted session owned by another scope, fails closed with `ERR_PRISM_MCP_SESSION_NOT_FOUND` without
reusing the handle or consuming pending decisions. Returned `metadata` is forwarded as run metadata to
`session.run` and `session.resume`.

The library closes every handle it opens:

- **Stateless HTTP** (no MCP session id): each call has its own handle, closed when the call returns. A
  run that suspends stays in the store, and the approval follow-up reopens it by id (below).
- **Stateful HTTP:** each MCP session gets its own transport and `McpServer` from the factory, and
  the handle closes when the MCP session ends: a successful `DELETE`, `idleSessionMs` without a request
  (default 900,000, 15 minutes), or eviction when a new `initialize` finds `maxSessions` (default 32)
  open, which closes the least recently used idle session. A session with a request in flight is never
  evicted; with every session in use the `initialize` answers 503 `ERR_PRISM_MCP_SESSION_LIMIT`. A
  request with a closed session id gets 404, which tells the client to initialize again. Memory is
  bounded by `maxSessions` transports, servers and Prism handles. `createPrismMcpWebHandler` reports each
  end through `onSessionEnd(sessionId)`, which `serveMcp` wraps. It calls the host's own `onSessionEnd`
  first. An open `GET` event stream counts as use until it ends, so a listening session is not idle; it
  ends at `requestTimeoutMs`, and the session idles out `idleSessionMs` after its last request or stream.
- **stdio / in-process:** the handle closes when the connection closes.
- `close()` closes every handle still open; with `http.lifecycle` it calls `lifecycle.drain()` first.
`session.run` always runs with `interactive: false`, so a kernel ask suspends instead of prompting.

A suspended run answers the tool call with the SDK's multi-round-trip `input_required` result when
the client advertised `elicitation.form`. The result carries a `requestState` sealed with the SDK's
`createRequestStateCodec`: the suspended session id, its pending decision ids and a keyed tag of the
ownership scope, signed with HMAC-SHA256, valid for 600 seconds, and bound to the method and the caller's
`authInfo.clientId`. The client's follow-up echoes it with `inputResponses`. On any request, server instance
or process with the same key, the follow-up reopens the session by id, reads its stored suspension
(`pendingFromSuspension` from the [kit](../kit/README.md)), and maps the answers to
`session.resume(decisions)`. Nothing is kept in memory between the two calls. The `requestedSchema` is
`{ outcome: "allow_once" | "allow_for_run" | "reject_once" | "reject_for_run" }`; anything missing or
unrecognized resumes as `reject_once`. For a call that a package
[holds](../../../docs/hooks.md#holding-a-call), the message names the holder and `allow_for_run` is not
offered: `allow_once` only checks again, and the client is asked again while the call is held.

A follow-up never runs the prompt again. It fails closed in these cases:

- A forged, expired, or another client's `requestState` gets the SDK's JSON-RPC `-32602` "Invalid or
  expired requestState".
- A state minted under another ownership scope answers `ERR_PRISM_MCP_SESSION_NOT_FOUND`.
- A state whose decisions are no longer pending (already resumed, or replayed) answers
  `ERR_PRISM_MCP_APPROVAL_REQUIRED`.
- `inputResponses` without a state resume only the session already bound to this MCP session or
  connection (2025-era sessions, stdio). Anywhere else they answer `ERR_PRISM_MCP_APPROVAL_REQUIRED`.

stdio and a host `transport` sign with a per-process random key, since one process serves the connection.
Without elicitation, or with `approvals: "deny"`, the tool result is `isError: true` naming the pending
approval, and **no gated tool runs**.

### Package questions during a run

`mcpHost()` is the `HostPort` passed to `createAgent`. A package's `confirm`, `select` or `input` reaches the client
that made the call when it advertised `elicitation.form`: the port finds the client from the run the request is made
in (or the session id of a command's request). The title and detail are redacted and clipped (the kit's `elicitWith`,
as in ACP). It answers `unavailable` for `terminal` and `secret` requests, kernel asks (`package` absent), requests
made outside a run, and every notification.

- **2025 era:** the question is a server-to-client `elicitation/create` while the call is in flight.
- **2026 era:** the server cannot call the client, so the run is **parked**. The call answers `input_required` with one
  form per waiting question and a `requestState` naming the parked request; the run stays alive in memory. The
  client's follow-up answers the questions and gets the run's outcome, or its next questions.

| Limit | Default | Behavior |
| --- | --- | --- |
| `limits.maxParkedRuns` | 16 | Runs waiting at once. At the cap a new question answers `unavailable`; a waiting run is never evicted. |
| `limits.parkedTtlMs` | 300,000 | Wait per question round. Then the question answers `unavailable`, the run is aborted with code `elicitation_timeout`, and its session closes. |

```ts
serveMcp(agent, { http: { requestStateKey: "env:PRISM_MCP_STATE_KEY" }, authorize, limits: { maxParkedRuns: 8, parkedTtlMs: 120_000 } });
```

- **One process.** A parked run lives only in the process that started it. With several replicas, route a client's
  follow-up to the same one. Anywhere else, and for a request already answered or expired, the follow-up answers
  `ERR_PRISM_MCP_PARKED_UNAVAILABLE`; the parked run then ends at `parkedTtlMs`. Approvals do not have this limit:
  they suspend into the store.
- **Same caller.** The state is signed like an approval's and bound to `authInfo.clientId` and the ownership scope. Another
  client gets `-32602`, another scope `ERR_PRISM_MCP_SESSION_NOT_FOUND`, and neither consumes the question. Each state
  is single-use. A declined, cancelled or missing answer is `dismissed`.
- **The run keeps its own clock.** Its time limits and any timeout of the asking package keep counting while it is parked.
  The caller's cancel and `requestTimeoutMs` apply only while a call is waiting.
- **Shutdown.** `close()` ends parked runs at once with `host_draining`, since their follow-ups would be refused. A host
  that calls `lifecycle.drain()` itself waits for them up to `drainTimeoutMs`. While draining, a new question answers `unavailable`.
- **`approvals: "deny"`** does not turn questions off. Over HTTP without a `requestStateKey` their state is signed with a
  per-process random key, so a follow-up on another instance gets `-32602`.
- **State lifetime.** A `parkedTtlMs` over 600,000 also extends how long an approval's `requestState` stays valid.

## Security

- `authorize` runs before any session is opened and before any run or prompt. It is required with `{ http }`;
  on stdio or a host transport, absent allows the peer. A throwing callback denies. `PrismMcpAuthorization.ownership`
  scopes the opened session (both stateful and stateless), and `PrismMcpAuthorization.metadata` reaches `session.run`
  and `session.resume`. Each stateful or connection-scoped transport session stays bound to its first authorized scope;
  a changed scope or foreign persisted session answers `ERR_PRISM_MCP_SESSION_NOT_FOUND`. Identity enforcement still
  belongs to the agent's own governance hooks.
- `http.requestStateKey` is a secret: keep it in `env:` or `keyring:`, never in config or argv. It is never logged
  or sent. The `requestState` the client holds is signed, not encrypted: it names the session id and decision
  ids, and carries only keyed tags of the client id and ownership scope. Rotate the key with a restart. Follow-ups
  minted under the old key then fail verification, and their runs stay suspended in the store.
- Results and errors are redacted with `options.redactor` (default `agent.config.redactor`) and
  truncated to `maxResultBytes` (default 1 MiB). `maxPromptBytes` bounds one prompt
  (default 64 KiB). The host's values are the caps.
- `serveTools` results are already redacted by the kernel (`dispatchToolCall` applies the agent's
  redactor) and truncated to `limits.resultBytes` here. Its resource `text` is host-supplied and
  served verbatim, so **never put a secret in a `resources` entry**.
- The HTTP helper keeps exact `allowedHosts`/`allowedOrigins` checks ahead of body parsing, bounded
  request/response bytes, per-principal session binding, and RFC 9728 protected-resource challenges.
  An empty `allowedHosts` or `allowedOrigins` refuses every request (the host kit's `hostOriginGate`,
  [kit](../kit/README.md)).
- Internal error text does not reach the caller. An unexpected HTTP failure answers 500
  `{ error: { message: "MCP request failed", correlationId } }`, and a tool call that throws (rather than
  failing as a run) answers `ERR_PRISM_MCP_RUN: Internal error (correlation id …)`. The original message
  and cause go to `http.logger`, which `serveMcp` defaults to the agent's `host.log`. A failed run keeps
  its redacted, clipped error as the tool result.
  `serveTools` sets no Host/Origin allowlist: the broker's no-`Origin` 403 and bearer 401 already
  gate every relayed frame.

## Example

`examples/serve-tools.ts` serves a run's tools to an external agent's own loop, offline. Inside one
`session.run` an inline `defineDriver` driver binds a `workspace` worktree for the run's session,
materializes the vendor's MCP configuration into it with `excludeOverlay` (so the file never reaches
a diff), and serves `read`, `edit`, and the permission tool with `serveTools` — first over
`loopback-http`, then over `stdio-relay` — driving the scripted `jsonl-stream` CLI as the vendor
binary through `--mcp-endpoint`. It prints, per transport: the served names, an allowed `edit` that
changes the file in the worktree, a declined `edit` under `@arnilo/prism-extensions/approval` in `ask` mode, the
permission tool's `deny` and `allow`, an unserved name as a JSON-RPC error, a call after `close()`
refused, and the served calls' `origin` on the run's events. Then the worktree diff (the edit, not
the overlay) and a conflicting `merge` reported unresolved. `bun examples/serve-tools.ts` prints the
result as JSON; the served environment is printed as `[redacted]`, never with the token.

`examples/external-agent.ts` is the Phase 13 counterpart: it bridges tools to a vendor through the
broker's MCP route itself, without `serveTools`.

Protocol dependencies are optional peers of `@arnilo/prism-hosts`. Install `@modelcontextprotocol/server@^2.3.0` and `zod@^4.6.2`. Protocol entrypoints require these peers; see the [bundle dependency table](../README.md).
