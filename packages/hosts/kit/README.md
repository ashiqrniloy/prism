# @arnilo/prism-hosts/kit

The shared parts of a Prism protocol host: the Host/Origin gate, bearer tokens, a bounded body reader, a server-sent-events writer and parser, caller-safe error bodies, the host lifecycle, and the principal key. The first-party hosts (`remote`, `devtools`, `mcp-server`, `ag-ui`, `a2a`, `openai`) are built on it, and a custom host can be too.

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

```ts
import { hostOriginGate, readBoundedBody, createSseWriter } from "@arnilo/prism-hosts/kit";
```

This is a host library, not a native package: import it in the host. Importing it opens no socket, starts no timer and loads no protocol SDK, so it needs none of the optional peers.

## Exports

### `hostOriginGate(options)`

Returns `(request) => "forbidden_host" | "forbidden_origin" | undefined`. Run it before auth and body parsing; render the refusal in your own wire format.

```ts
const gate = hostOriginGate({ allowedHosts: ["agent.example.com"], allowedOrigins: ["https://app.example.com"] });
const refused = gate(request);
if (refused) return Response.json({ error: refused }, { status: 403 });
```

- Lists are exact and case-insensitive; a Host entry includes its port.
- **An empty list refuses every request.** An omitted list uses the `loopback` default, or checks nothing when there is none.
- `loopback: { port }` allows `127.0.0.1`, `localhost` and `[::1]` on that port, for Host and for Origin (`http://`). `loopback: "any-port"` allows those names on any port, for Host only.
- Whenever Host is checked, a request with no `Host` header is refused. `hostFromUrl: true` checks the request URL's host instead, for handlers that also take requests built in-process.
- A request with no `Origin` passes, because non-browser clients send none, unless `requireOrigin: true` or `allowedOrigins: []`.

### `resolveTokenRef(ref, options?)` and `bearerMatches(header, token)`

`resolveTokenRef` turns a secret ref into the token: `env:NAME` synchronously, `keyring:NAME` (Bun secrets, service `prism`) as a promise. A literal token throws `TokenRefError` with `reason: "literal"`; a ref that resolves to nothing throws `reason: "unset"`; `{ keyring: false }` refuses keyring refs (`reason: "unsupported"`). What an omitted ref means is the host's choice: remote mints a random token, devtools runs unguarded on loopback.

`bearerMatches(request.headers.get("authorization"), token)` is `true` for `Bearer <token>`. Both sides are hashed before a constant-time compare, so neither the token nor its length leaks through timing.

### `readBoundedBody(request, maxBytes, signal?)`

Reads at most `maxBytes` and returns the bytes. A declared `Content-Length` over the cap is refused before any byte is read; a body that grows past the cap cancels its stream; aborting `signal` cancels it too. Failures are `BodyReadError` with `reason` `"too_large"`, `"aborted"` or `"missing"`, which each host maps to its own status (413, 408 or 400). It also reads a `Response`, for clients.

### `createSseWriter(options)`

A `text/event-stream` body in one of two modes. Frames are `{ data, event?, id? }` or a string; multi-line data becomes one `data:` line per line.

```ts
// Push: write() waits while the client's buffer is full.
const writer = createSseWriter({ highWaterMark: 64, keepAliveMs: 15_000, maxStalledMs: 30_000, openComment: "connected" });
await writer.write({ event: "agent", data: JSON.stringify(event) }); // false once the stream is closed
return writer.response();

// Pull: the source is read only as fast as the client reads.
return createSseWriter({ source: frames(), onError: () => ({ event: "error", data: "failed" }) }).response();
```

- `keepAliveMs` (default 15,000; `0` for none): a `: keep-alive` comment after that much idle time. Cost: one small frame per idle stream per interval.
- Push mode: `highWaterMark` (default 64 frames) is the buffer; a `write` that waits longer than `maxStalledMs` (default 30,000) closes the stream and returns `false`. Nothing is dropped and the stream does not close on the first full buffer.
- `signal` aborts the stream; `onClose(sourceEnded)` runs once however it ends. In pull mode a source with a read in flight is ended without waiting, so `onClose` must wake that read or await `sourceEnded`.

### `parseSseStream(body, { maxFrameBytes })`

An async iterator of `{ data, event?, id? }` frames from an SSE body. It scans each byte once, so a large frame costs linear time. Comments and events with no `data` are skipped. An event larger than `maxFrameBytes`, terminated or not, throws `SseFrameTooLargeError`. The reader is cancelled when iteration ends.

### `hostErrorBody(error, options?)`

What a caller is told about a failure. A typed error whose code is in `CALLER_ERROR_CODES` (`invalid_params`, `session_not_found`, `limit`, `busy`, `unauthorized` and the rest) keeps its message; pass `expose` to name your host's typed errors, and the kernel's limit and session-not-found errors are recognised without it. Anything else becomes `{ code: "internal_error", message: "Internal error", correlationId }`, and the original message, error code and `cause` go to `logger.error` under the same id. Pass `agent.config.host?.log` as the logger.

```ts
const body = hostErrorBody(error, { logger: agent.config.host?.log, expose: (e) => (e instanceof MyError ? e : undefined) });
```

### `principalKeyOf(principal)`

A collision-free string key: `${kind.length}:${kind}:${id}` (`""` for no principal). Remote and A2A use it to partition sessions and derive the default `userId`.

### Pending decisions: `pendingFromSuspension`, `pendingFromRunSuspended`, `requestForPending`, `decisionForAnswer`, `heldByLabel`, `validDecisionAnswer`

One mapping between a suspended run's pending decisions and host-UI requests; remote, A2A, headless and AG-UI use it.

- `pendingFromSuspension(branch, bounds?)` reads the suspension a session's branch waits on through the kernel's `pendingSuspensionOf` and returns `{ runId, version, pending }`, or `undefined` when nothing is pending. A malformed entry or an empty suspension is `undefined`, so it never resumes. Pass `runStateBounds(resolveCeilings(agent.config.ceilings))` so a host with raised ceilings reads its own suspensions.
- `pendingFromRunSuspended(event)` is the decision list of a live `run.suspended` event: `interruption.pendingDecisions`, or one decision keyed by the run id for a bare tool interruption. It may be empty; the host decides what that means.
- `requestForPending(sessionId, pending, { selectEnum? })` returns `{ request, property? }`: a `confirm` titled `Approve <tool>` with the reason as detail, a `confirm` titled `Check <tool> again` when a package holds the call (`heldBy`), or an `input` carrying the elicitation schema. With `selectEnum`, a schema of one required string-enum property becomes a `select`, and `property` names it.
- `decisionForAnswer(pending, answer, { onDismiss?, property?, dismissReason? })` returns the `Decision`, or `undefined` to leave it pending. A dismissed approval is `reject_once`; a dismissed elicitation stays pending unless `onDismiss: "reject"`. An elicitation answer is a JSON object, or the `property` value.
- `heldByLabel(pending)` names who holds a call, or is `undefined`. No answer releases a held call, so never word its allow as an approval.
- `validDecisionAnswer(request, answer)` checks an answer's shape against the request kind; an unknown kind accepts no value.

```ts
const suspension = pendingFromSuspension(await session.entries(), runStateBounds(resolveCeilings(agent.config.ceilings)));
for (const item of suspension?.pending ?? []) {
  const { request } = requestForPending(session.id, item);
  const answer = await ui.request(request);
  const decision = validDecisionAnswer(request, answer) ? decisionForAnswer(item, answer) : undefined;
}
```

### `createHostLifecycle({ drainTimeoutMs?, ready?, healthPath?, readyPath? })`

One process-lifecycle object for a host: admission control, tracked in-flight runs, a bounded graceful drain, and health/readiness responses.

```ts
const lifecycle = createHostLifecycle({
  drainTimeoutMs: 20_000,
  ready: async () => ({ ok: await store.ping(), detail: "session store" }),
});
const handler = createAgUiHandler(agent, { authorize, lifecycle });
Bun.serve({ fetch: (request) => lifecycle.respond(request) ?? handler(request) });
process.on("SIGTERM", async () => {
  await lifecycle.drain();
  process.exitCode = 0;
});
```

- `track(work, abort)` records one run's settlement promise and how to abort it; settlement removes it from the Set. A rejected or resolved promise both count as settled.
- `admit()` is `true` until `drain()` starts. `drain()` sets `draining = true`, waits up to `drainTimeoutMs` (default 30,000) for tracked work, calls every remaining `abort` (hosts pass a run abort with code `host_draining`), and waits again for the same bound. It is idempotent and returns `{ finished, aborted }` counts.
- `respond(request)` answers only `GET` requests for the two paths and returns `undefined` for everything else. `healthPath` defaults to `/healthz` and answers `200 { "status": "ok" }`, even while draining. `readyPath` defaults to `/readyz` and answers `200` when not draining and the optional `ready()` returns `true` or `{ ok: true, detail? }`; while draining or when not ready it answers `503` with `detail` (from `ready()` when given, else `"draining"` / `"not ready"`). A throwing `ready()` becomes `503` with fixed detail text and never echoes the error. Without `ready`, readiness is healthy until drain. Health/readiness perform no I/O unless `ready()` does.
- Mount `respond` before the host's own routing. The two routes bypass the host's gate/auth only when a lifecycle is passed; every other path still authenticates. Bodies carry no internal state beyond the host's own `detail` string.
- Limits: `drainTimeoutMs` is the host-set policy row in [Limits](../../../docs/limits.md) — keep the supervisor's stop timeout above twice that bound.

### `createSessionRegistry({ idleMs?, maxOpen?, maxPerPrincipal?, close, now? })`

Open sessions with an idle TTL, least-recently-used eviction and per-principal and global caps. AG-UI threads, remote sessions, A2A contexts and MCP stateful sessions all live in one. Each entry has a key and the principal key that owns it (`principalKeyOf`), so two principals never share an entry.

- `acquire(key, principal, open, { hold })` returns the entry, opening it with `open` when absent (concurrent first acquires share one open). `hold` is `"exclusive"` (default: a second hold is refused), `"shared"` (counted, for concurrent requests on one session) or `false` (open or touch only). `hold(key, principal, mode?)` holds an entry that is already open, synchronously.
- `release(key, value?)` drops a hold and marks the entry used. A key that is gone, or holds another value now, is ignored.
- A held or opening entry is never evicted. At `maxPerPrincipal` that principal's least recently used idle entry is closed; at `maxOpen` the least recently used idle entry. With none idle, `acquire` throws `RegistryError` with `reason: "full"`; the other reasons are `busy`, `closed` (after `closeAll`) and `foreign` (the key belongs to another principal). Map each reason to your host's own answer.
- `close(value, { held, reason })` runs for every dropped entry (`idle`, `evicted`, `closed`); abort a held session's run before closing it. `close(key, principal?)` and `closeAll()` drop entries on purpose.

One timer per registry, armed for the oldest idle entry and unref'd. Memory is bounded by `maxOpen` (or `maxPerPrincipal` × principals) open sessions.

```ts
const threads = createSessionRegistry<string, Session>({
  idleMs: 900_000,
  maxOpen: 256,
  close: async (session, { held }) => {
    if (held) session.abort("closed");
    await session.close();
  },
});
const session = await threads.acquire(threadKey, principalKeyOf(principal), () => agent.session({ id: threadId, ownership }));
try { /* run */ } finally { threads.release(threadKey, session); }
```

### `elicitWith(request, send, { clip? })`, `elicitForm(request, { clip? })` and `createHostSessionMap()`

A host whose `HostPort.ui` asks its client form questions uses these. `elicitForm` turns a `confirm`, `select`
or `input` request into one JSON-schema form: one `approved` boolean, or one `value` string (with an `enum`
for a select). The message is `title`, then `detail` on a new line, both passed through `clip` (redact,
then bound). `elicitWith` sends that form through the host's own `send`, such as MCP `elicitInput` or ACP
`elicitation/create`, and maps the answer:

- anything but `accept` is `dismissed`
- a confirm counts as answered only with `approved: true`
- a select or input counts as answered only with a string `value`
- a `send` that throws gives `unavailable`

`createHostSessionMap<T>()` holds, for each host port, the protocol connection each agent session runs
under. The port's `ui.request` sees only the kernel-stamped `sessionId`, and this map gets it to the right
client. `brand(port)` marks a port the host built, `isHost(port)` checks it, and `bind`/`unbind` bracket a
run. ACP and the MCP server both use it.

```ts
const sessions = createHostSessionMap<{ ask(request: ElicitRequest): Promise<ElicitResult> }>();
const port: HostPort = {
  ui: {
    request: async (request) => {
      const bound = sessions.get(port, request.sessionId);
      if (!bound || (request.kind !== "confirm" && request.kind !== "select" && request.kind !== "input")) return { status: "unavailable" };
      return bound.ask({ kind: request.kind, title: request.title, detail: "detail" in request ? request.detail : undefined });
    },
  },
};
sessions.brand(port);
// Per run: sessions.bind(port, session.id, { ask: (request) => elicitWith(request, sendToClient, { clip }) });
```

### `clipUtf8(text, maxBytes)`

The longest prefix of `text` that fits in `maxBytes` UTF-8 bytes. It never splits a code point (a surrogate
pair is kept or dropped whole), and costs O(`maxBytes`). ACP's notification text, ACP's mapper and AG-UI's
error messages clip with it. It is the kernel's `clipUtf8` from [`@arnilo/prism/util`](../../../docs/util.md),
re-exported here (plan 267 Task 4).

```ts
clipUtf8("😀😀", 5); // "😀" (4 bytes), never a lone surrogate
```

### Host config: `defineHostConfig`, `loadHostConfig`, `writeHostConfigSchema`, `HostConfigError`

Typed host configuration validated by the kernel's `validateJsonSchema`, with secret refs and paths relative to the config file.

```ts
import { defineHostConfig, loadHostConfig, writeHostConfigSchema } from "@arnilo/prism-hosts/kit";

const Config = defineHostConfig<{ storePath: string; slackToken: string }>({
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["storePath", "slackToken"],
    properties: {
      storePath: { type: "string", minLength: 1 },
      slackToken: { type: "string", "x-prism-secret": true },
    },
  },
  paths: ["/storePath"],
  title: "my-host.json",
});

const { config, file, secrets } = await loadHostConfig(Config, "./host.json");
const token = await secrets.resolve("/slackToken");
await writeHostConfigSchema(Config, "./host.schema.json");
```

- **Schema and defaults:** `schema` stays in the kernel's supported JSON Schema subset. Top-level `"$schema"` is accepted in both the definition and the file, and stripped before validation. `defaults` are deep-merged beneath the parsed file before validation. Read, parse, and validation failures throw `HostConfigError` (`code: "ERR_PRISM_HOST_CONFIG"`) naming `file` and each failing JSON pointer (`issues`), never the offending value.
- **Secret rule:** fields marked `"x-prism-secret": true` accept only `env:NAME` or `keyring:name` refs (`validateJsonSchema` rejects literals without echoing them). `config` keeps the ref; `secrets.resolve(pointer)` resolves `env:` refs through the kernel's `createEnvRefCredentialResolver` (`options.env` or `process.env`) and `keyring:` refs through `options.resolveRef`, throwing `CredentialUnavailableError` when a `keyring:` ref has no resolver or nothing resolves.
- **Path rule:** `paths` lists JSON pointers (for example `"/storePath"`, `"/sandbox/image/dockerfile"`). Non-empty relative strings at those pointers resolve against the config file's directory; absolute paths and absent pointers are untouched. No custom schema keyword is needed.
- **Editor schema:** `writeHostConfigSchema(definition, out)` writes the JSON Schema with a draft-07 `"$schema"` marker for editor completion.

## Limits

`keepAliveMs`, `highWaterMark`, `maxStalledMs` and `drainTimeoutMs` are host-set rows in [Limits](../../../docs/limits.md). See [Host security](../../../docs/host-security.md) for how the first-party hosts use the gate and error bodies.
