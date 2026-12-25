# Host port

## What it does

`HostPort` is the only way a package reaches a person: approvals, `ask_user`, MCP trust, OAuth
URLs, secret entry, and pickers. `HostUi.request` sends one request and gets one answer.

The kernel stamps every request with `{ package, sessionId? }` before it reaches the host. A
package-supplied `package` or `sessionId` is overwritten, so one package cannot speak as another.

## When to use it

A package calls `host.ui.request` when it cannot proceed without a person's answer. Anything else —
config, logs, status notes — goes through its own surface. A host implements `HostUi` to be asked;
a package consumes it. A host with no `ui` answers every request `unavailable`, so a package must
fail closed on `unavailable` rather than assume an answer.

## Inputs / request

| `kind` | Fields | Answer value |
| --- | --- | --- |
| `confirm` | `title`, `detail?` | `boolean` |
| `select` | `title`, `options`, `multiple?`, `detail?` | `string`, or `readonly string[]` when `multiple` |
| `input` | `title`, `detail?`, `placeholder?`, `value?` | `string` |
| `secret` | `title`, `ref`, `detail?` | the value the host captured — see below |
| `open-url` | `title`, `url` | `undefined` |
| `notify` | `level` (`"info" \| "warn" \| "error"`), `message` | `undefined` |
| `terminal` | `title`, `command`, `env?`, `cwd?` | `{ exitCode: number }` — see below |

Every request also carries `package` and `sessionId?`, both set by the kernel.

When a `tool.call` handler returns `{ ask }`, the kernel sends its own `confirm`: `title` is `Approve tool "<name>"`
and `detail` is the ask reason, a newline, and the call's arguments as indented JSON with sorted keys; the whole
confirm (reason included) passes through the run's redactor, and the arguments are never cut. A call whose rendered arguments are longer than
`AgentConfig.ceilings.askPreviewChars` (default 32,768 characters) is not prompted: it is handled as an
`unavailable` answer — it suspends with the full call in its pending decision for the host's own review path, or
is denied under `approvals: "deny"`. A host never approves a call from a cut-down view.

### Terminal

A `terminal` request asks the host to run an interactive command (a vendor login) where the person can see it:

```ts
const answer = await prism.host.ui.request({ kind: "terminal", title: "Sign in", command: ["vendor-cli", "login"], env: { VENDOR_HOME: profileDir } });
if (answer.status !== "answered" || answer.value.exitCode !== 0) throw new Error("auth_required");
```

The terminal's input and output never reach the kernel or the package: the answer carries only `exitCode`, and
the kernel drops every other field a host returns (a non-integer `exitCode` becomes `unavailable`). `command`
is untrusted package text a host shows and never shell-interprets. `env` holds non-secret values such as
paths; a value starting `env:` or `keyring:` is refused with `terminal_env_secret` before the host is asked.
A package without `host-ui` is refused like any other kind. The ACP host and the MCP server answer
`unavailable` today; the Prism Agent reference host passes `terminal` to its attached client, so its `acp` mode
answers `unavailable` too.

### Responses

| Status | Meaning |
| --- | --- |
| `answered` | The host captured the kind's value. |
| `dismissed` | The host showed it and the person declined. Treat it as a deny. |
| `unavailable` | No UI is attached, the surface is not implemented, or the run is non-interactive. **Fail closed.** |

The kernel validates every answer before a package or its own approval path sees it: an unknown `status`, or an
`answered` value of the wrong shape for its kind (a non-boolean `confirm`, a `terminal` answer without an integer
`exitCode`), becomes `unavailable`. A host answers a request kind it does not implement with `unavailable`; later
minors may add kinds ([compatibility.md](compatibility.md)).

### Secrets

A `secret` request names where the value goes, not the value itself:

```ts
const res = await prism.host.ui.request({ kind: "secret", title: "Brave API key", ref: "keyring:brave" });
if (res.status !== "answered") {
  prism.status.note("warn", "web search needs a key");
  return; // fail closed
}
// Stored at "keyring:brave" through the credentials slot. res carries no value.
```

The kernel owns the value. It stores the answer at `ref` through the credentials slot, adds it to
the agent's secret set so every event, note, log, and error of that run masks it, and returns
`{ status: "answered", value: undefined }` to the package. A package cannot read back a secret it
asked for.

Three things fail closed before a host is asked:

- a `ref` that is not an `env:`/`keyring:` ref throws `PackageLoadError` with code
  `invalid_secret_ref`
- a credentials slot with no `store` answers `unavailable` — the default `env:`-only resolver is one
- no attached UI answers `unavailable`

### Interactivity

`RunOptions.interactive` (default `true`) decides whether a run may ask at all. On `false`, an
`ask` suspends the run without a `confirm` request, so an ACP or AG-UI host can hold a queued
decision it cannot show yet and answer it later with `resume(decisions)`.

### Untrusted text

`title`, `detail`, `options`, and `notify.message` are authored by the package, which may be
third-party. A host renders them as text: never as markup, never as a command, never as a path.
`ref` is not free text — it is validated against the ref grammar before any host sees it.

Before a package's request reaches the host, the kernel passes its display text — `title`, `detail`,
`message`, `placeholder`, and each option's `label` — through the agent's redactor, which includes the
secrets the credentials slot resolved or stored during this run. A known secret shows as `[REDACTED]`.
Data the host acts on is not changed: `url`, `command`, `env`, `cwd`, `ref`, `value`, and option `value`.
Redaction removes known secret values only; it does not make package text trusted.

## Outputs / response / events

`request` returns one `HostUiResponse`. It does not throw for an absent surface: `unavailable` and
`dismissed` are answers, not errors. A `secret` request can throw `PackageLoadError`
(`invalid_secret_ref`); everything else fails closed through the status.

A `HostPort` without `ui` answers `unavailable` for every kind. `HostPort.log` is optional too; a
package's log calls reach the host's logger redacted, or nowhere when there is none.

## Request/response example

```json
[
  {
    "kind": "confirm",
    "package": "@acme/web",
    "sessionId": "s-1",
    "title": "Approve tool \"web_search\""
  }
]
```

## Implementation example

```ts
// Host side.
const ui: HostUi = {
  async request(request) {
    switch (request.kind) {
      case "confirm":
        return (await prompt(request.title)) ? { status: "answered", value: true } : { status: "dismissed" };
      case "secret":
        // The value goes back to the kernel once; it is stored at `request.ref` and never
        // reaches the asking package.
        return { status: "answered", value: await readSecret(request.title) };
      default:
        return render(request);
    }
  },
};
const agent = await createAgent({ host: { ui } });
```

The same `HostUi` answers an `ask` from a `tool.call` hook inline. With no UI (or `unavailable`) the run
suspends instead, and `session.resume(decisions)` finishes it; `examples/approval.ts` runs both paths with
`createScriptedHostUi` and then resumes from a new agent over the same store:

```ts
const scripted = createScriptedHostUi({ confirm: true });
const agent = await createAgent({
  model,
  packages: [mockProvider(script)], // the package that registers the model's provider
  host: { ui: scripted.ui },
  hooks: (hooks) => hooks.on("tool.call", (call) => (call.name === "delete_file" ? { ask: "Delete a file?" } : undefined)),
});
await (await agent.session()).run("Clean up tmp/scratch.txt"); // one confirm request, then the tool runs
```

## Start a host

| Command | Host |
| --- | --- |
| `prism new host cli support-bot` | JSONL command with `run` and `resume` |
| `prism new host worker daily-report` | Scheduled job that drains on SIGTERM |
| `prism new host server my-api` | AG-UI over HTTP on loopback, with bearer authentication and per-token session ownership |
| `prism new host slack my-bot` | Slack Socket Mode bot with an allowlisted workspace member and in-thread approvals |

Each scaffold includes an approval policy, a SQLite session store, and a typed `host.json`.
Set the environment variable referenced by `apiKey` before starting the host. The server
also needs `PRISM_HOST_TOKEN`, and the Slack bot needs `SLACK_BOT_TOKEN` and
`SLACK_APP_TOKEN`. The generated README describes configuration and startup for that shape.

Use `--dir <path>` to choose the destination and `--no-install` to write files without installing
dependencies. From the generated directory, run `bun test` and `bunx tsc --noEmit` after installing.

## Build a host

A protocol host is a request handler in front of an agent. To serve clients that already speak the OpenAI API, use
[`@arnilo/prism-hosts/openai`](../packages/hosts/openai/README.md) instead of writing one. The first-party hosts
(remote, devtools, MCP server, AG-UI, A2A, OpenAI) are built from [`@arnilo/prism-hosts/kit`](../packages/hosts/kit/README.md), and a custom
one should be too. `examples/host-kit-http.ts` serves one agent over HTTP with server-sent events, in this
order: the Host/Origin gate, the bearer, a bounded body, the session registry, the SSE writer.

```ts
import {
  bearerMatches, createSessionRegistry, createSseWriter, hostErrorBody, hostOriginGate,
  principalKeyOf, readBoundedBody, resolveTokenRef,
} from "@arnilo/prism-hosts/kit";

const gate = hostOriginGate({ allowedHosts: ["agent.example.com"] }); // an empty list refuses everything
const token = await resolveTokenRef("env:AGENT_TOKEN"); // a literal token throws
const sessions = createSessionRegistry<string, Session>({
  idleMs: 900_000,
  maxOpen: 256,
  close: async (session, { held }) => {
    if (held) session.abort("closed");
    await session.close();
  },
});

async function fetch(request: Request): Promise<Response> {
  if (gate(request)) return new Response(null, { status: 403 });
  if (!bearerMatches(request.headers.get("authorization"), token)) return new Response(null, { status: 401 });
  const { sessionId, prompt } = JSON.parse(new TextDecoder().decode(await readBoundedBody(request, 16_384, request.signal)));
  const session = await sessions.acquire(sessionId, principalKeyOf({ kind: "bearer", id: "default" }), () =>
    agent.session({ id: sessionId, create: true }),
  );
  async function* frames() {
    for await (const event of session.stream(prompt, { signal: request.signal })) yield { event: event.type, data: JSON.stringify(event) };
  }
  return createSseWriter({
    source: frames(),
    signal: request.signal,
    onError: (error) => ({ event: "error", data: JSON.stringify(hostErrorBody(error, { logger: agent.config.host?.log })) }),
    onClose: async (ended) => {
      try { await ended; } finally { sessions.release(sessionId, session); }
    },
  }).response();
}
```

The example also maps a `BodyReadError` to 413 or 400 and a `RegistryError` to 429 or 409. Serve `fetch` with
`Bun.serve({ fetch })` or any fetch-style server; the demo calls it in-process. Before it listens beyond
loopback, give each caller its own principal and `ownership` ([host security](host-security.md)). For CLI hosts,
use [`@arnilo/prism-hosts/cli`](../packages/hosts/cli/README.md) (`createJsonlWriter`, `runHostCommand`,
`HOST_EXIT_CODES`, `exitCodeFor`, `streamRun`, and `parseDecisionArgs`).

To expose a self-check in your host, call `doctor({ agent })` from `@arnilo/prism/manifest` with your
constructed `Agent` (plus an optional `credentials` resolver if you want `keyring:` refs checked). It
validates the Bun floor, installed `@arnilo/*` peer ranges, manifest integrity, configured secret refs,
store open/delete health, and `agent.inspect()` warnings without making a model call or exposing secret
values. See [Doctor](manifest.md#doctor).

### Graceful drain and health/readiness

Every host accepts an optional `lifecycle` from `@arnilo/prism-hosts/kit`: the HTTP hosts (AG-UI, the remote
network transport, A2A, the MCP web handler and devtools), plus ACP (`serveAcp`), the headless scheduler, the
channel adapters and the CLI kit (`runHostCommand`). One shared `createHostLifecycle({ drainTimeoutMs, ready, healthPath, readyPath })`
answers probes, refuses new work while draining, tracks in-flight runs and aborts the rest after the bound:

```ts
import { createHostLifecycle } from "@arnilo/prism-hosts/kit";
import { createAgUiHandler } from "@arnilo/prism-hosts/ag-ui";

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

- `GET /healthz` (`healthPath`) answers `200 {"status":"ok"}` while the process runs; `GET /readyz` (`readyPath`)
  answers `200` when not draining and `ready()` is ok, otherwise `503` with `{ status, detail }` (`detail` is
  the host probe's string, or fixed `"draining"` / `"not ready"` / `"ready check failed"` text — never an
  internal error message). Pass `respond` before the host's own routing and gates; only these two paths
  bypass auth, and only when a lifecycle is passed.
- New work is refused once `drain()` starts: HTTP hosts answer `503` with `Retry-After: 5`; ACP refuses
  `session/prompt` with JSON-RPC `-32001`; channels deny with `reason: "stopped"` and pause their receivers;
  the scheduler claims no new firing; `runHostCommand` drains before disposing the agent. Each host tracks its runs with an abort callback that ends the run with error code
  `host_draining`; `drain()` waits `drainTimeoutMs` (default 30,000 ms) for tracked work, aborts what remains,
  then waits the same bound again. In-flight SSE/WebSocket streams stay open until their run settles or is
  aborted. Remote, A2A, the MCP web host and devtools call `lifecycle.drain()` before closing connections in
  `close()`; without a lifecycle they behave as before and serve no probe routes. The reference host's
  `serve` and the `prism new host server` scaffold mount the probes and drain on `SIGTERM`; `prism-agent`'s
  `schedule` and `acp` commands drain through the CLI kit. The scheduler records a firing aborted by the drain
  as `{ status: "failed", reason: "host_draining" }`.

## Extension and configuration notes

- Building your own protocol host (an HTTP or SSE endpoint in front of an agent)? Start from
  [`@arnilo/prism-hosts/kit`](../packages/hosts/kit/README.md): the Host/Origin gate, `env:`/`keyring:`
  token refs and constant-time bearer checks, the bounded body reader, the SSE writer (keep-alives,
  backpressure) and parser, and `hostErrorBody` for caller-safe errors are the parts every first-party
  host uses. [Build a host](#build-a-host) composes them. For CLI hosts, start from
  [`@arnilo/prism-hosts/cli`](../packages/hosts/cli/README.md) for backpressured JSONL output, exit codes,
  signal handling with LIFO cleanup, event streaming, and `--decision` flag parsing.

- The `host-ui` capability gates `host.ui.request`. A package without it gets
  `PackageLoadError` code `capability_missing`.
- `createScriptedHostUi(script)` from `@arnilo/prism/testing` builds a `HostUi` that answers per
  kind, records every request, and defaults to `unavailable` — the fail-closed answer. See
  [testing](testing.md).
- `packageConformance` runs `unavailable_fails_closed`: setup, one mock session, and every
  registered command run against a host that answers `unavailable` to everything, and an untyped
  throw fails the check.
- [Driver kit](drivers.md): the `terminal` request a profile's sign-in sends to the host, and the `unavailable` fallback
  that names the login command.

### Provider login

A provider that signs in with OAuth declares it as an `AuthMethod`; the host runs it, because nothing in the kernel
constructs an `AuthContext`. Build one from the host's UI and a writable credentials slot, then call `login`:

```ts
import type { Secret } from "@arnilo/prism";
import { createKeyringCredentialResolver } from "@arnilo/prism-extensions/keyring";

const resolver = createKeyringCredentialResolver({ store }); // the store the host opened
const credentials = {
  store: (ref: string, secret: Secret) => resolver.store!(ref, secret, {}),
  delete: (ref: string) => resolver.delete!(ref, {}),
};
const provider = agent.models.resolve("openai-codex/gpt-6.1-sol").provider;
for (const method of provider.auth ?? []) {
  if (method.kind !== "oauth") continue;
  // open-url sends the person to the provider; input takes a pasted callback URL back.
  await method.login({ host: { ui }, credentials });
}
```

The login reads the current record through the same slot on its own, so the host passes only what a login cannot
invent: `host.ui` and the store/delete handle. What a host shows is the provider's URL, never a token; a host that
answers `open-url` or `input` `unavailable` is refused, and the provider stays signed out rather than storing a
partial grant.

### Remote UI binding

`remoteHostUi()` from `@arnilo/prism-hosts/remote` returns a `HostUi`. Pass the same object to the served agent's `host.ui` and to `serveAgent(agent, { hostUi: ui, transport })`. A connected client's local `host.ui` answers requests. Without a client, or when it disconnects, the remote UI answers `unavailable`, driving the existing kernel ask and elicitation suspension paths. Other package requests fail closed under their own contracts; the transport does not add suspension to them. Durable recovery after a server restart requires a persistent store on the served agent. See the [remote host library](../packages/hosts/remote/README.md).
