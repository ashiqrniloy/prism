# @arnilo/prism-hosts/devtools

A loopback developer inspector over one Prism `Agent`. It reads the agent's own surface, `inspect()`,
`sessions`, `session.entries()`, and `subscribe()`, and serves it as a page and a small JSON API. It
starts no run, builds no agent, and imports only the public `@arnilo/prism` surface
([allow-list](../../../scripts/host-surface-allowlist.json)).

## Use

```ts
import { createAgent } from "@arnilo/prism";
import { serveDevtools } from "@arnilo/prism-hosts/devtools";

const agent = await createAgent({ model, packages });
const devtools = serveDevtools(agent, {
  port: 4311,
  // Optional host/origin overrides (defaults to bound loopback pairs):
  // allowedHosts: ["127.0.0.1:4311", "localhost:4311", "[::1]:4311"],
  // allowedOrigins: ["http://127.0.0.1:4311", "http://localhost:4311", "http://[::1]:4311"],
});
console.log(devtools.url); // http://127.0.0.1:4311
```

`serveDevtools` is synchronous and returns `{ url, hostname, port, loginUrl(), close() }`. `close()` ends
the live event streams and the listener; with `lifecycle` it calls `lifecycle.drain()` first. `maxPageSize`
(default 500) bounds every replay and entries page. `lifecycle` (kit `createHostLifecycle`) adds
`GET /healthz` and `GET /readyz` before the Host/Origin gate and token auth, refuses other new requests with
`503 ERR_PRISM_DEVTOOLS_DRAINED` and `Retry-After: 5` while draining, and bypasses gate/auth only for those
two probe paths. Without it, neither route exists and behavior is unchanged.

The `prism-devtools` bin serves a manifest-built agent:

```bash
prism-devtools --model anthropic/claude-sonnet-4-5 --root . [--trust-project] [--port 4311] [--token env:DEVTOOLS_TOKEN]
```

`--model` is `provider/model`. The project scope loads only with `--trust-project` (roadmap §2.7). The
bin binds loopback only; a remote bind is a programmatic `serveDevtools(agent, { hostname, token })` call.
With `--token` the bin prints a one-time login URL next to the server URL:

```
prism-devtools → http://127.0.0.1:4311 (press Ctrl+C to stop)
open http://127.0.0.1:4311/?code=4f1c… (one-time login code, valid 60 s)
```

## Token mode

A browser cannot put an `Authorization` header on `EventSource`, and a token in a URL lands in logs and
history. So with `token` set, a browser logs in once:

1. The host calls `devtools.loginUrl()` (the bin does this for you). It returns the page URL with a fresh
   random code, valid for 60 s and one use. The token itself is never in the URL.
2. Opening it trades the code for a session cookie (`HttpOnly; SameSite=Strict; Path=/`) and redirects to
   `/`, so the code leaves the address bar. A spent, unknown or expired code answers 401.
3. The page's `fetch` and `EventSource` calls carry the cookie. Every route accepts the cookie or the
   bearer header. A cookie session lasts 12 hours, or until the server closes.

Call `loginUrl()` again for another browser or after a code expires. The Host/Origin gate runs before
the exchange, so a page on another origin can neither spend a code nor use the cookie.

## Routes

| Route | Answers with |
| --- | --- |
| `GET /` | the page (strict CSP; no inline script) |
| `GET /api/inspect` | `agent.inspect()`, redacted |
| `GET /api/sessions?limit&cursor` | `agent.sessions.list()`, one page (`limit` 1–200) |
| `GET /api/sessions/:id` | `agent.sessions.get(id)`, or 404 |
| `GET /api/sessions/:id/entries?limit&cursor` | `{ sessionId, entries, nextCursor? }`: one page of the stored session's entries (`limit` 1–`maxPageSize`, default `maxPageSize`), or 404 |
| `GET /api/replay?session&cursor&limit` | one page of the session's stored entries (`limit` 1–`maxPageSize`, default 100); starts no run |
| `GET /api/events?session=` | server-sent events: `agent` for `agent.subscribe()`, and `session` for the session's `subscribe()` |
| `POST /api/compare` | `{ left, right }` metadata compared: winners and the invariant block (body at most 64 KiB, refused 413 before it is read) |

Quality compares `aggregate.macroMean`. When both sides supply the same scorer ids and every scorer has `ci95: { low, high }`, a winner requires every interval to support that direction without overlap; overlap (including touching bounds) or conflicting directions gives `tie`. Missing intervals fall back to means. A failed invariant still blocks quality winners.

Unknown sessions answer 404 with `ERR_PRISM_DEVTOOLS_NOT_FOUND`. A malformed query answers 400 with
`ERR_PRISM_DEVTOOLS_QUERY`. Errors never carry an internal message.

## What is not here

- **No prompt, decision, or run routes.** The inspector observes; it does not drive a run or resolve an
  approval. Those belong to the host that owns the session.
- **No timeline panel.** The page renders raw entries and events. The timeline projector stays in
  the 0.12 family package until Phase 16 moves it to `@arnilo/prism-extensions/observability`.
- **The session feed sees its own session object.** A `Session`'s subscribers belong to the instance that
  emitted the events. The `?session=` feed follows the `Session` the route opened (`acrossRuns: true`), so a
  run driven through a different instance of the same id is not visible through the public API. The agent
  feed still carries `session.opened` and `session.closed`. A cross-instance session feed is a kernel
  change, not a host one.
- **No session stays open after a read.** `/api/replay` and `/api/sessions/:id/entries` open a handle and
  close it before they answer. The `?session=` feed holds one handle while it streams and closes it when the
  client disconnects or `close()` runs. A live host's own handle of the same id keeps its session state:
  `session.closed` reaches packages only when the last handle of an id closes.
- **A session with no entries is not stored**, so it has no entries to replay and no stream route for it
  until it has run once.

## Security

- **Loopback by default.** `hostname` defaults to `127.0.0.1`. Any non-loopback `hostname` throws
  `ERR_PRISM_DEVTOOLS_REMOTE_BIND` unless `token` is set, before a listener exists.
- **Host and Origin gate.** Every route validates the `Host` and `Origin` headers. By default, only bound loopback addresses (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) and loopback origins are allowed, blocking DNS-rebinding attacks from browser pages against loopback inspectors. Mismatched `Host` headers return 403 `ERR_PRISM_DEVTOOLS_FORBIDDEN_HOST`, and untrusted `Origin` headers return 403 `ERR_PRISM_DEVTOOLS_FORBIDDEN_ORIGIN`. `ServeDevtoolsOptions.allowedHosts` and `allowedOrigins` override the defaults for custom network topologies; an empty list refuses every request. The gate is the host kit's `hostOriginGate` ([kit](../kit/README.md)).
- **Tokens are refs.** `token` takes `env:NAME`, read from the environment at serve time. A literal token
  throws `ERR_PRISM_DEVTOOLS_TOKEN_LITERAL`, and an unset ref throws `ERR_PRISM_DEVTOOLS_TOKEN_UNSET`.
- **Every route is guarded when a token is set**, the page included, except `GET /healthz` and `GET /readyz` when a `lifecycle` is passed (their bodies carry only status and the host's `ready` detail). A request needs `Authorization: Bearer
  <token>` (compared in constant time after hashing both sides) or the session cookie from a one-time login
  ([token mode](#token-mode)). The server keeps only SHA-256 digests of codes and session ids.
- **Redacted output.** Every JSON body and every SSE event passes the agent's redactor on the way out. A
  secret the agent holds is not in any route's body; `devtools_entries_redacted` asserts this.

## Bounds

- Replay and entries pages are at most `maxPageSize` entries (default 500); the page shows 100 at a time.
  The public `Agent` has no paged entry read, so each request still loads the session's branch once and
  cuts the page from it.
- The live feed keeps the newest 500 rows on screen. Each subscription uses the agent's bounded queue
  (`SubscribeOptions.maxQueuedEvents`, default 4096; `overflow` default `coalesce`).
- `GET /api/events` sends a `: keep-alive` comment after `keepAliveMs` (default 15,000; `0` for none) of idle
  time. A slow client makes the feed wait rather than drop events; one that reads nothing for `maxStalledMs`
  (default 30,000) is closed, and only its own feed ends.
- The browser module is transpiled once per process and cached. The package ships source, so there is no
  build step and no `dist/`.

## Tests

`bun test src` from this package covers the routes, the redaction, the token and loopback rules, the
replay paging, the token-mode login (`token-ui.test.ts`), per-stream feeds (`feeds.test.ts`), the bin serving a manifest-built agent, and the host-surface scan.
