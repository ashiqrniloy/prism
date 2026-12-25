# @arnilo/prism-hosts/acp

Host library that serves one existing Prism `Agent` over ACP v1. It does not construct an agent.

## What it does

`serveAcp(agent, options)` speaks ACP on stdio or an in-memory `Stream`. Prompts call `session.stream` with `interactive: false`. An approval suspends the run. The library sends one `session/request_permission` per pending decision and continues with `session.resume`.

`acpHost()` is the optional `HostPort` for package `host.ui` requests. Kernel asks (no `package` field) answer `unavailable`, so they take the permission path instead of a boolean confirm.

## When to use it

A process that already has an `Agent` and needs an ACP client (an editor, a test, the retired `prism` ACP adapter) to drive it.

## Inputs / request

```ts
serveAcp(agent, { stdio: true });
serveAcp(agent, { stream, authorize?, lifecycle? });
```

`authorize` returning false is a JSON-RPC error. No session is created. The default allows the peer.

`lifecycle` is the shared `HostLifecycle` from `@arnilo/prism-hosts/kit`. While it drains, a new `session/prompt` is refused with JSON-RPC `-32001` ("Agent is busy: host is draining"); running prompts are tracked and aborted with `host_draining` after the drain bound. `close()` drains the lifecycle before closing the connection.

Each `session/new` or `session/load` holds one handle per session id. A `session/load` of an id that is already open aborts and closes the old handle. `session/close` aborts and closes one session's handle; a later prompt on that id is an `unknown session` error until it is loaded again. When the connection ends, from either side or through `close()`, every handle is aborted and closed.

`initialize` advertises `resolveAcpAgentCapabilities` of what the server serves: `loadSession: true` and `sessionCapabilities: { close: {} }`. It advertises no method it has no handler for.

`session/new` and `session/load` accept `mcpServers: []`. A non-empty list is a JSON-RPC error and creates no session. This library does not advertise `mcpCapabilities`.

## Outputs / response / events

ACP chunks are append-only, so the mapper holds each provider attempt's `agent_message_chunk` and `agent_thought_chunk` updates until its `turn.completed` and drops them when it ends with `error`: the run may retry an attempt that failed after output ([Events](../../../docs/events.md#failed-attempts)). Clients receive each attempt's chunks when it completes rather than token by token.

`serveAcp` returns `{ closed, close() }`. A prompt resolves with an ACP `StopReason`:

| Run | StopReason |
| --- | --- |
| completed, or no finish reason | `end_turn` |
| `token_limit` | `max_tokens` |
| `turn_limit` | `max_turn_requests` |
| `refusal`, `denied` | `refusal` |
| `hook_stop`, `hook_limit` | `end_turn` |
| abort or `session/cancel` | `cancelled` |
| failed | JSON-RPC error, not a fake `end_turn` |

Approval kinds:

| ACP `kind` | `ApprovalOutcome` |
| --- | --- |
| `allow_once` | `allow_once` |
| `allow_always` | `allow_for_run` |
| `reject_once` | `reject_once` |
| `reject_always` | `reject_for_run` |
| cancelled, unknown option | `reject_once` |

A call that a package holds (see [Holding a call](../../../docs/hooks.md#holding-a-call)) names its holder in the title and offers "Check again", "Reject once" and "Reject always". Checking again never releases it. After `limits.maxHeldChecks` checks in one prompt (default 5) the client gets a message that says who holds the call, and the turn ends. The call has not run and stays pending in the stored session. ACP cannot resume it: the client's next prompt starts a new run and drops the call. A host that keeps the session can use `session.resume`.

HostUi kind:

| Kind | ACP |
| --- | --- |
| kernel ask `confirm` (no `package`) | `unavailable`, then `session/request_permission` |
| package `confirm` / `select` / `input` | `elicitation/create` when the client advertised elicitation, else `unavailable` |
| `notify` / `open-url` | `session/update` text |
| `secret` / `terminal` | `unavailable` |
| unbound session | `unavailable` |

## Implementation example

```ts
import { createAgent } from "@arnilo/prism";
import { acpHost, serveAcp } from "@arnilo/prism-hosts/acp";
import approval from "@arnilo/prism-extensions/approval";

const agent = await createAgent({
  model,
  packages: [approval({ mode: "ask" })],
  host: acpHost(),
});
const server = serveAcp(agent, { stdio: true });
await server.closed;
```

## Security and performance notes

Unknown session, rejected or cancelled permission, a client without elicitation, and `authorize: false` fail closed. Nothing is allowed by default. Package titles and elicitation text are sent as plain text. Events pass through the agent's redactor.

No work per connection beyond the agent's own runs and one lifecycle set entry per active prompt. Notification text is capped at 64 KiB (`maxTextBytes`), cut at a UTF-8 byte boundary that never splits a character. A prompt forwards at most 10,000 updates (`maxStreamEvents`); past that it sends one `agent_message_chunk` "output truncated at <n> events" and drops the rest of the prompt's updates, so the client can tell its output is incomplete. The prompt still ends with its own stop reason. Load replays at most 100 message chunks (`maxReplayEvents`). Diffs are capped at 64 KiB, images at 256 KiB, and command lists at 32. These are the `ACP_LIMITS` defaults; `serveAcp(agent, { limits })` sets each, and the host's value is the cap.

## Related APIs

- `session.resume`: continues a suspended approval
- `@arnilo/prism-extensions/approval`: ask mode that suspends when the host cannot confirm inline

Protocol dependencies are optional peers of `@arnilo/prism-hosts`. Install `@agentclientprotocol/sdk@1.4.0`. Protocol entrypoints require these peers; see the [bundle dependency table](../README.md).
