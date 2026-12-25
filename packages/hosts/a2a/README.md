# @arnilo/prism-hosts/a2a

Host library for the [A2A protocol](https://a2a-protocol.org) 1.0, JSON-RPC binding: `serveA2A` serves one Prism `Agent` to agents built on other frameworks, and `connectA2A` calls such an agent as a local `Agent`.

## Install

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

This is a host library, not a native package: import it in the host; do not add it to an agent's manifest or `packages` list. It registers no tools, skills, commands, hooks, slots, or services, and importing it opens no socket and starts no timer.

## What it does

`serveA2A(agent, options)` returns a web handler `(request: Request) => Promise<Response>`. Mount it on any server that speaks `Request`/`Response`, for example `Bun.serve({ fetch: handle })`. It constructs no agent.

- `GET /.well-known/agent-card.json` serves the Agent Card. `capabilities` is filled from what the handler implements: `streaming: true`, `pushNotifications` (`true` only with the `push` option), `extendedAgentCard: false`, and the Prism decisions extension.
- `POST` to the path of the card's JSONRPC interface serves these methods:

| Method | What runs |
| --- | --- |
| `SendMessage` | `session.stream(input)` (or `session.resume(decisions)` on a task that waits for input); answers once the task is terminal or interrupted. `configuration.returnImmediately: true` answers with the `TASK_STATE_WORKING` task as soon as the run starts. |
| `SendStreamingMessage` | Same, as SSE. The first frame is the task; then `artifactUpdate` frames carry assistant text deltas (`append: true` after the first chunk) and a final `statusUpdate` closes the stream. |
| `GetTask` | The task snapshot; a working task's artifacts include the one still being written, with its text so far. `historyLength` adds up to that many stored user and assistant messages of the context (capped by `limits.maxHistory`). |
| `ListTasks` | The caller's tasks, newest status first; see [Listing tasks](#listing-tasks). |
| `CancelTask` | `session.abort()` on a working task, then answers the `TASK_STATE_CANCELED` task. |
| `SubscribeToTask` | The task first, with the answer's text so far, then the live frames of a working task until it ends. Later text appends to the same `artifactId`, so a client that reconnects mid-answer misses nothing. |
| `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, `DeleteTaskPushNotificationConfig` | Webhooks on the caller's own tasks, only with `push`; see [Push notifications](#push-notifications). |

Every call runs through `session.stream` / `session.resume`, so approvals, hooks, guardrails, and run limits apply. The handler never dispatches a tool itself.

### Contexts and tasks

- A `contextId` is one session: `agent.session({ id: contextId, create: true, ownership })`. A message without `contextId` gets a new one.
- A task is one run plus every resume that continues it. Its id is issued by the server and names its context and run.
- The handler keeps a bounded in-process task registry. A task suspended for input survives a restart: `GetTask` or a follow-up message reads the suspension back from the session, for the principal that started the task. A settled task that is no longer in the registry answers `-32001` TaskNotFound.
- A context runs one task at a time, and refuses a new task while one of its tasks waits for decisions (`-32602`). Answer the decisions, or reject them, first.

### Listing tasks

`ListTasks` answers the calling principal's tasks in its own ownership scope, and no others. An unknown `contextId` and another caller's both answer an empty list.

- A task belongs to the principal that started it, also when `authorize` or `ownershipFor` gives several principals one scope. Such principals share the stored context, not its tasks: after a restart, only the principal that started a waiting task can list it, read it or answer its decisions. The start is recorded as a digest of the principal in the metadata of the stored input message (`a2aStartedBy`). A waiting run without that record, from an earlier version or another host over the same store, is given back only in the scope derived from the principal (`userId` equal to its key); in any other scope it answers `-32001`, and a new message in its context starts a fresh run without running the waiting tool. A `run.input` hook that rebuilds the message must keep its `metadata`, or its tasks have no record either.
- Filters: `contextId`, `status`, and `statusTimestampAfter` (inclusive). `historyLength` works as in `GetTask`. `artifacts` is left out unless `includeArtifacts` is `true`.
- `pageSize` is 1 to 100, 50 by default. `nextPageToken` is `""` on the last page. A page also ends early when its next task would take the response past `maxResponseBytes`. A task too large for a page of its own is listed without history and artifacts, and without its status message if that is still too large, so paging always goes on. `totalSize` counts the caller's matching tasks.
- A page token works only for the same caller and the same filters, and only until the process restarts. Paging runs over a live list: a task that changes state between two pages moves to the front and can be skipped.
- The list covers the in-process registry. A task that waits for input and is no longer registered, for example after a restart, is listed only when `contextId` names its context. A settled task that was evicted is not listed.

### Push notifications

With `push`, a caller can register a webhook on its own task, either as `configuration.taskPushNotificationConfig` of a message or with `CreateTaskPushNotificationConfig`. Without it, every push config is refused with `-32003`.

```ts
serveA2A(agent, { card, authorize, push: { enabled: true, signingKey: "env:A2A_PUSH_KEY", allowHosts: ["hooks.partner.example"] } });
```

- **What is sent.** One HTTPS `POST` per webhook each time a task's state changes: it resumes, waits for input, or ends. The body is `{ "task": … }`, the task as `GetTask` answers it (without artifacts when it is over `maxResponseBytes`). Text deltas are not pushed. A state that is still waiting to be sent when the next one arrives is replaced by it.
- **Headers.** `Authorization` from the config's `authentication` (`Bearer` or `Basic`), `X-A2A-Notification-Token` from its `token`, `X-Prism-Signature`, and `X-Prism-Event-Id`, which stays the same across retries. The A2A spec names no header for `token`; this one is Prism's choice.
- **Retries.** A network error, a timeout, 429 and 5xx are tried again, up to `pushMaxAttempts` in all, with a doubling wait. Any other answer ends the delivery. Deliveries never delay the task. A delivery that fails is logged to the agent's `host.log` with the task id, the config id and a fixed reason.
- **Fairness.** A delivery holds one of the `maxConcurrentPushes` slots only while a request runs, not between retries. One principal gets at most all slots but one, and a free slot goes to the principal with the fewest requests running. So one caller with silent webhooks does not hold up another. Several such callers together can fill every slot; a notification then waits up to `pushTimeoutMs` for the next free one. With `maxConcurrentPushes: 1` there is no slot to keep free, and one caller alone can do that.
- **Webhook addresses.** The `url` must be `https:` and resolve to a public address, without credentials or a fragment, and be on `allowHosts` when that is set. The address is checked at registration and again on every attempt, the socket is pinned to it, and redirects are refused.
- **Configs.** The server assigns the `id`. Results hold only `id`, `taskId` and `url`, never the token or the credentials. Configs live in memory with their task: a restart or an eviction loses them, and they are dropped five minutes after the task ends or as soon as it is evicted. Register them again after a restart.
- **Cost.** One request per state change per webhook, plus retries.
- **Shutdown.** With a `lifecycle`, `close()` waits for deliveries until its drain bound. Without one, `close()` stops them, so the last state may not arrive.

Check the signature in the receiver before trusting a notification, on the body exactly as received:

```ts
import { verifyA2APushSignature } from "@arnilo/prism-hosts/a2a";

const body = await request.text();
if (!verifyA2APushSignature(request.headers.get("x-prism-signature"), body, pushKey)) return new Response(null, { status: 401 });
```

The header is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. A signature more than 300 seconds old is refused (`toleranceSeconds`). To drop duplicates, use the event id, or the signed task id and `status.timestamp`.

### Run status → task state

| Run | Task state |
| --- | --- |
| `completed`, or `stopped` for any reason but `denied` | `TASK_STATE_COMPLETED` |
| `stopped` with `stopReason: "denied"` | `TASK_STATE_REJECTED` |
| `suspended` | `TASK_STATE_INPUT_REQUIRED` |
| `failed` | `TASK_STATE_FAILED` (the redacted error message in `status.message`) |
| aborted by `CancelTask` | `TASK_STATE_CANCELED` |

`TASK_STATE_AUTH_REQUIRED` is never emitted.

### Approvals: `TASK_STATE_INPUT_REQUIRED`

A run that suspends reports `TASK_STATE_INPUT_REQUIRED`. `status.message.parts` holds one `data` part per pending decision: `{ approvalId, kind, toolName?, reason, heldBy?, elicitationSchema? }`. The reason is already redacted by the kernel. `heldBy` (at most 16 names) means that a package holds the call: an allow only checks again.

The peer answers with a follow-up `SendMessage` on the same `taskId` that lists the Prism decisions extension in `message.extensions` and carries one `data` part `{ decisions: [{ approvalId, outcome, reason?, elicitation? }] }`. `outcome` is `allow_once`, `allow_for_run`, `reject_once`, or `reject_for_run`. The handler calls `session.resume(decisions)`.

```json
{
  "messageId": "m-2",
  "role": "ROLE_USER",
  "taskId": "<task id>",
  "extensions": ["https://prism.arnilo.dev/a2a/extensions/decisions/v1"],
  "parts": [{ "data": { "decisions": [{ "approvalId": "<approval id>", "outcome": "allow_once" }] } }]
}
```

A follow-up without decisions answers `-32602` and the task stays `TASK_STATE_INPUT_REQUIRED`. `CancelTask` on a waiting task answers `-32002`: send reject decisions instead. `modifiedArguments` is refused unless `allowModifiedArguments: true`, and the kernel re-gates it.

### Parts

| Part | Becomes |
| --- | --- |
| `text` | a text block |
| `data` (other than decisions) | one canonical-JSON text block |
| `raw` with `image/*` | an image block, only if the model declares `image` input |
| `raw` with `audio/*` | an audio block, only if the model declares `audio` |
| `raw` with `application/pdf` or `text/*` | a document block, only if the model declares `document` |
| other `raw` | a file block, only if the model declares `file` |
| `url` | refused with `-32005`; never fetched |

Declared input kinds are `agent.config.model.capabilities.input` (text only when absent). A kind the model does not declare answers `-32005`.

### Unsupported

| Call | Error |
| --- | --- |
| push-notification config methods, or `configuration.taskPushNotificationConfig`, without the `push` option | `-32003` PushNotificationNotSupported |
| `GetExtendedAgentCard` | `-32007` ExtendedAgentCardNotConfigured |
| `SendMessage`, `SubscribeToTask` or `CreateTaskPushNotificationConfig` on a terminal task | `-32004` |
| an unknown method | `-32601` |
| `A2A-Version` other than `1.0` (a missing header means 0.3) | `-32009` VersionNotSupported |

The gRPC and HTTP+JSON bindings, and replay of past events after a restart, are not served.

## Configuration

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `card` | `A2AAgentCard` | required | The card to serve. Each interface must be `JSONRPC`, `protocolVersion: "1.0"`, and `https:` (`http:` only on a loopback host). The first interface's path is the RPC path. |
| `authorize` | `({ request, method, signal }) => { principal, ownership? } \| false`, optionally async | required | Verifies the caller. Without it, or when it returns `false` or throws, every call answers HTTP 401. |
| `ownershipFor` | `(principal) => OwnershipScope` | `{ userId: "<kind length>:<kind>:<id>" }` (no `userId` when the agent's own `ownership` sets one) | Ownership when `authorize` returns none. `() => ({})` shares stored contexts between all principals; a task stays with the principal that started it. |
| `signing` | `{ key, keyId }` | absent | Signs the served card with ES256, over the canonical card of A2A §8.4.1. `key` is an `env:` / `keyring:` ref to a PKCS#8 P-256 PEM. |
| `push` | `{ enabled: true, signingKey, allowHosts?, allowLoopback? }` | absent | Push notifications. `signingKey` is an `env:` / `keyring:` ref to the HMAC key. `allowHosts` lists the exact webhook hostnames callers may register. `allowLoopback` admits a loopback webhook, for tests. |
| `credentials` | `CredentialResolver` | the agent's credentials slot, else `env:` | Resolves `signing.key` and `push.signingKey`. |
| `allowModifiedArguments` | boolean | `false` | Accept `modifiedArguments` in decisions. |
| `redactor` | `SecretRedactor` | absent | Passed to every run, and applied to failure messages. |
| `limits` | `A2ALimitOptions` | below | Bounds; each must be a positive integer, and the host's value is the cap (hours for `taskTimeoutMs` are allowed). A resume's decision count is bounded by the agent's `ceilings.pendingDecisions`. |
| `lifecycle` | `HostLifecycle` from `@arnilo/prism-hosts/kit` | absent | Serves `GET /healthz` and `GET /readyz` before routing and `authorize`, refuses new messages/resumes with HTTP 503 and JSON-RPC `-32000` while draining, tracks each task/run, and aborts remaining runs with `host_draining` after `drainTimeoutMs`. |

| Limit | Default |
| --- | --- |
| `maxRequestBytes` | 64 KiB |
| `maxResponseBytes` | 1 MiB |
| `maxStreamBytes` | 10 MiB |
| `maxStreamEvents` | 10,000 |
| `maxStreamMs` | 120 s |
| `keepAliveMs` (served SSE, idle time before a `: keep-alive` comment) | 15 s |
| `maxFrameBytes` (`connectA2A`, one SSE frame) | 1 MiB |
| `taskTimeoutMs` | 120 s |
| `maxConcurrentTasks` (working, per principal) | 16 |
| `maxSubscribersPerTask` (SSE responses following one task) | 8 |
| `maxTasks` (registry; a new task evicts only its own principal's oldest settled record) | 1,024 |
| `maxContexts` (open sessions) | 256 |
| `maxParts` | 32 |
| `maxHistory` | 100 |
| `maxPushConfigsPerTask` | 8 |
| `maxConcurrentPushes` (requests in flight, all tasks; above 1, one principal holds at most all but one) | 16 |
| `maxQueuedPushes` (notifications of one principal's tasks waiting for a first or a further attempt; past it a new one is dropped and logged) | 256 |
| `pushMaxAttempts` | 3 |
| `pushTimeoutMs` (one attempt) | 10 s |
| `pushRetryDelayMs` (before the second attempt; doubles after) | 500 ms |

`maxStreamMs` closes one SSE response; the task keeps running and can be resubscribed. `taskTimeoutMs` aborts a run segment and fails the task. Too many concurrent tasks, tasks, contexts, or subscribers of one task answers HTTP 429 with `-32000`. A stream client that goes away frees its subscriber slot at once, and frames it has not read are bounded by `maxStreamEvents`. An unexpected failure answers `-32603` `Internal error` with `error.data.correlationId`; the original message goes to the agent's `host.log` under that id, and never to the caller.

The handler's `close()` drains tracked tasks first when a `lifecycle` is set, then aborts working tasks and closes every open session; every later request, the Agent Card included, answers HTTP 503. Without a lifecycle it behaves as before and serves neither health route. With one, health/readiness bypass routing and `authorize`; other RPC calls still authorize first, and `drainTimeoutMs` defaults to 30,000.

## Security

- **Deny by default.** `authorize` is required. The card is public discovery; every RPC call needs `authorize`. `securitySchemes` on the card only declares what `authorize` checks.
- **Ownership comes from `authorize`, never from the request.** A context opens under the caller's ownership. A task or context of another principal, or of the same principal under another scope, answers `-32001` TaskNotFound, never "forbidden". When neither `authorize` nor `ownershipFor` gives a scope, the scope is derived from the principal, so an evicted context stays with its principal. A task recovered after a restart stays with the principal that started it under any scope (see [Listing tasks](#listing-tasks)).
- **Secrets stay refs.** `signing.key` and `push.signingKey` must be `env:` or `keyring:` refs; a literal throws `A2ALiteralSecretError` at construction. No key material reaches the card, a response, or an error.
- **Errors carry fixed text.** JSON-RPC errors never echo request or agent data. A failed run's message passes the kernel redactor and `options.redactor` and is bounded to 2 KiB.
- **Bounded.** Request, response, stream, history, registry, and concurrency limits are enforced; see Configuration.

## Example

```ts
import { serveA2A } from "@arnilo/prism-hosts/a2a";

const handle = serveA2A(agent, {
  card: {
    name: "Reviewer",
    description: "Reviews diffs.",
    version: "1.0.0",
    supportedInterfaces: [{ url: "https://agents.example.com/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "review", name: "Review", description: "Reviews a diff.", tags: ["code"] }],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
  },
  authorize: ({ request }) => verifyBearer(request), // → { principal, ownership } | false
});
Bun.serve({ port: 8790, fetch: handle });
```

Runnable, offline: [`examples/a2a-server.ts`](../../../examples/a2a-server.ts).

## Connecting to an A2A agent

`connectA2A(endpoint, options?)` reads a peer's Agent Card and returns an `Agent` proxy. It goes wherever an `Agent` goes, for example a workflow node:

```ts
import { connectA2A } from "@arnilo/prism-hosts/a2a";
import { agentNode } from "@arnilo/prism-extensions/workflows";

const reviewer = await connectA2A({ url: "https://agents.example.com/reviewer", token: "env:REVIEWER_TOKEN" });
agentNode({ agent: reviewer, input: (ctx) => ctx.upstream.diff });
```

- **Card.** Unless `url` ends in `agent-card.json`, the card is read from the URL origin's `/.well-known/agent-card.json` (one fetch per connection, at most 1 MiB). `endpoint.card` supplies a card instead. Either way, the card must name a JSONRPC `1.0` interface on the card URL's origin. Another origin is refused with `a2a_invalid_card`, unless it is listed in `options.allowedOrigins`.
- **Card signature.** Pin the peer's card-signing keys to refuse a card that was changed on the way:

  ```ts
  await connectA2A(
    { url: "https://agents.example.com/reviewer", token: "env:REVIEWER_TOKEN" },
    { trustedKeys: [{ kid: "peer-2026", jwk: { kty: "EC", crv: "P-256", x: "…", y: "…" } }] },
  );
  ```

  Get the public key from the peer's operator, not from the card. One valid ES256 signature with a trusted `kid` is enough, so list the old and the new key during a rotation. An unsigned card, an unknown `kid`, another algorithm or a wrong signature fails `a2a_card_signature` before any request to the endpoint; a `jku` or `x5u` URL in the card is never fetched. Without `trustedKeys`, signatures are not checked and `inspect().statusNotes` says `card signature not verified`. The signature is checked over the canonical card the A2A 1.0.1 spec defines (§8.4.1). The official JavaScript and Python SDKs also drop every empty string, list and object, at any depth, where the spec keeps required ones. So a card with such a value, for example `skills: []`, a skill with `tags: []`, or a `securityRequirements` entry without scopes, does not verify between Prism and those SDKs, in either direction. Leave no empty value in a card you sign for their clients.
- **Sessions and tasks.** `agent.session({ id? })` is one A2A context: `id` is the `contextId`, and a new one is generated when it is absent. `parent`, `ownership`, `actor` and `metadata` are accepted and stay local, because A2A has no equivalent. Each `run`/`stream` sends one message and follows the task it starts. Over SSE (`SendStreamingMessage`) when the card declares `streaming`; otherwise it calls blocking `SendMessage`, and polls `GetTask` once a second only while the peer reports the task working. A stream that ends before the task does, for example at `maxStreamMs`, is read back with `GetTask` and followed with `SubscribeToTask`; when the task ends, the proxy reads it once more, and the final text is the task's artifacts, so text the peer sent while no stream was open is not lost.
- **Events.** The proxy emits `run.started`, `message.delta` (artifact text), `message.completed`, and then `run.completed`, `run.failed`, or `run.suspended`. Each event carries `origin: { kind: "external", agent: <card name>, vendor: "a2a", remote: <endpoint origin or options.endpointId>, executedBy: "external" }`. The peer ran the work, so no local `tool.call` hook gated it. `session.subscribe()` sees the same events.
- **Task state → `RunResult.status`.** `COMPLETED` → `completed`; `REJECTED` → `stopped` with `stopReason: "denied"`; `CANCELED` → `aborted`; `FAILED` → `failed` (the peer's status text, with the token scrubbed out); `AUTH_REQUIRED` → `failed` with code `a2a_auth_required`; `INPUT_REQUIRED` → `suspended`.
- **Input required.** A peer's `TASK_STATE_INPUT_REQUIRED` becomes a suspended `RunResult` whose `pending` lists the status message's `data` items (`{ approvalId, kind, toolName?, reason, heldBy? }`, as `serveA2A` writes them). `session.resume(decisions)` sends them back through the Prism decisions extension, and the task continues. With `options.host.ui`, each decision is asked locally instead (a `confirm` per approval, an `input` per elicitation) and the task continues in the same run; an `unavailable` answer leaves the run suspended. A held call is checked again at most once per run this way; then the run ends suspended and `session.resume` checks again. The task a context waits on is held in this process until it reaches a final state: a `resume` that fails in transit (`a2a_transport`) keeps it, so calling `resume` again retries the same task. After a restart, `resume` throws `a2a_no_pending_task`.
- **Abort.** `session.abort()`, the run's `signal`, or a consumer that stops reading a stream sends `CancelTask` and settles the run `aborted`. `taskTimeoutMs` bounds one run's wall clock; when it fires, the proxy cancels the task and fails the run with `a2a_timeout`.
- **Input.** Text blocks become `text` parts. Image, audio, document and file blocks with inline base64 `data` become `raw` parts. Anything else, or a non-user message, throws `a2a_unsupported`.
- **Unsupported.** `commands`, `models`, `reload`, `sessions.*`, and the session members `continue`, `continueStream`, `steer`, `entries`, `compact`, `checkout`, `fork` and `contextMeter` throw `A2AClientError` with code `a2a_unsupported`. `messages()` returns the local transcript: the inputs sent and the replies received. `tools` and `skills` are empty, and `inspect()` returns an `a2a` block with the endpoint, `protocolVersion` and the card's name, version and skill ids.

| Option | Default | Purpose |
| --- | --- | --- |
| `endpoint.url` | required | The card URL, or any URL on the peer's origin. |
| `endpoint.token` | absent | `env:` / `keyring:` ref to a Bearer token. A literal throws `A2ALiteralSecretError`. |
| `endpoint.card` | absent | A card to use instead of fetching one. |
| `host.ui` | absent | Answers input-required decisions locally. |
| `limits` | `A2A_LIMITS` | Uses `maxRequestBytes`, `maxResponseBytes`, `maxStreamBytes`, `maxStreamEvents`, `maxStreamMs`, `maxFrameBytes`, `taskTimeoutMs` and `maxParts`; the host's values are the caps. A stream frame over `maxFrameBytes` fails `a2a_transport`. |
| `allowLoopback` | `false` | Allow a loopback peer, including `http:`. |
| `allowedOrigins` | none | More origins the card's endpoint may be on. |
| `trustedKeys` | none | The peer's card-signing keys: `{ kid, jwk }`, EC P-256 public keys. |
| `requireSignedCard` | `true` with `trustedKeys` | Set `false` to accept an unsigned or wrongly signed card and only note it, for example while a peer starts signing. |
| `credentials` | the kernel `env:` resolver | Resolves `token`. Pass a keyring-capable resolver for `keyring:` refs. |
| `endpointId` | the endpoint origin | `origin.remote` on events. |

Security:

- **SSRF.** Every request goes through the kernel's DNS-pinned `pinnedFetch` (`@arnilo/prism/net`). Private, link-local and metadata addresses are refused, redirects are refused, and the socket is pinned to the checked address. Plain `http:` is allowed only for a loopback peer with `allowLoopback`. The endpoint is checked at connect, so a bad card fails before any run.
- **The token** is resolved once at connect. It is sent only to the card's JSON-RPC endpoint, never with the card fetch, and is scrubbed from peer text that the proxy forwards (deltas, failure messages, decision reasons, JSON-RPC errors).
- **Bounds.** Responses, streams (bytes, frames, duration) and run duration are bounded by `limits`. Errors are `A2AError` (a JSON-RPC error from the peer, with its spec code) or `A2AClientError` (`a2a_transport`, `a2a_invalid_card`, `a2a_card_signature`, `a2a_invalid_response`, `a2a_busy`, `a2a_no_pending_task`, `a2a_unsupported`).

Runnable, offline (Bun, loopback peer): [`examples/a2a-client.ts`](../../../examples/a2a-client.ts).
