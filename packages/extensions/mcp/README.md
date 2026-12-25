# `@arnilo/prism-extensions/mcp`

Connect Model Context Protocol servers to a Prism agent, and bridge their tools.

## What it does

`@arnilo/prism-extensions/mcp` is a native Prism package. List it and it connects each allowed server during `setup`, supplies each server's current tools with `effects` through a tool source, and exposes status, reconnect, and close as package commands. When a server turns them on, the model can also read its resources, and its prompts become commands. The MCP client library (`connectMcpTools`, `McpToolBridge`, `createMcpClientAuth`, the transports, and the bounds) stays exported for hosts that build their own bridge.

## When to use it

A host wants an agent to call tools from one or more MCP servers. Put the servers in package config. Do not put secrets in the config — every header and secret env value is a `env:`/`keyring:` ref.

## Install

```bash
bun add @arnilo/prism-extensions @arnilo/prism
```

## Inputs

```ts
import mcp from "@arnilo/prism-extensions/mcp";
import { createAgent } from "@arnilo/prism";

const agent = await createAgent({
  model,
  packages: [
    mcp({
      servers: [
        {
          id: "docs",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          allow: "https://mcp.example.com",
          headers: { Authorization: { ref: "env:DOCS_MCP_TOKEN", prefix: "Bearer " } },
        },
        { id: "fs", transport: "stdio", command: "mcp-fs", args: ["."], allow: "stdio:mcp-fs" },
      ],
    }),
  ],
});
```

### Config

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `servers[]` | `McpServerConfig[]` | `[]` | No servers means `setup` registers nothing. |
| `servers[].id` | `string` | required | Unique per agent. |
| `servers[].transport` | `"stdio" \| "http" \| "streamable-http" \| "sse" \| "raw"` | required | |
| `servers[].command` / `args` / `cwd` | stdio | — | `command` is required for `stdio`. |
| `servers[].env` | `Record<string, string \| { ref }>` | — | A secret value must be a `{ ref }`; a literal is allowed for non-secrets. |
| `servers[].url` | `string` | required for HTTP | |
| `servers[].headers` | `Record<string, { ref, prefix? }>` | — | Ref-only. Resolved through `prism.credentials.resolve` at connect. |
| `servers[].auth` | `{ kind: "oauth", tokens, scopes?, clientId?, callback? }` | — | HTTP only. Signs in with OAuth; see [OAuth](#oauth). |
| `servers[].allowedOrigins` | `string[]` | the URL origin | Exact origins for the HTTP transport. |
| `servers[].allow` | `string \| string[]` | — | Required per server unless the plane `allow` is set. |
| `servers[].namePrefix` | `string` | `mcp:<id>` | Remote tools are `mcp:<id>:<toolName>`. |
| `servers[].connectTimeoutMs` | `integer` | `15000` | Bounds connect and the first `tools/list` only. |
| `servers[].callTimeoutMs` | `integer` | `60000` | Bounds one tool call without progress; each server progress notification resets it. Later `tools/list` refreshes use it too. |
| `servers[].maxCallTimeMs` | `integer` | `300000` | Ends a tool call however much progress arrives. Must be at least `callTimeoutMs`. |
| `servers[].readOnly` | `boolean` | `false` | `true` registers tools with `effects: ["read"]`; `false` gives `["external"]`. |
| `servers[].enabled` | `boolean` | `true` | `false` reports `disabled`. |
| `servers[].tools` | `{ allow?, deny? }` | — | Which remote tools the agent is offered. See [Tool lists and pins](#tool-lists-and-pins). |
| `servers[].pins` | `Record<string, string>` | — | Remote tool name to `sha256:<hex>`. A pinned tool whose definition differs is not offered. |
| `servers[].pinMode` | `"listed" \| "strict"` | `"listed"` | `"strict"` also withholds every tool without a pin. |
| `servers[].registryName` | `string` | — | The `registry.allow` entry this server claims to be. See [Organisation registry](#organisation-registry). |
| `servers[].resources` | `boolean \| { allow?, deny? }` | `false` | Lets the model list and read the server's resources, within URI prefixes when given. See [Resources](#resources). |
| `servers[].prompts` | `boolean` | `false` | Registers each of the server's prompts as a command. See [Prompts](#prompts). |
| `allow` | `string \| string[]` | — | Plane-level allow list; a server must match its own `allow` and this one. Host or user scope only. |
| `trusted` | `string[]` | `[]` | Fingerprints (`mcpServerFingerprint`) trusted without a prompt. Host or user scope only: a project manifest that sets it fails the load (`config_scope_denied`). |
| `registry` | `{ allow: McpRegistryEntry[] }` | — | The organisation's approved servers. Host or code scope only: a user or project manifest that sets it fails the load (`config_scope_denied`). |
| `registryMode` | `"enforce" \| "warn"` | `"enforce"` | `"warn"` connects a server outside `registry` and writes a note. Same scope rule as `registry`, and it needs one. |
| `connectTimeoutMs` / `callTimeoutMs` / `maxCallTimeMs` | `integer` | `15000` / `60000` / `300000` | Plane-level defaults; a server's own value wins. |
| `reconnect.attempts` | `integer` ≥ 0 | `5` | Automatic reconnect attempts after a drop. `0` disables: a dropped server is `failed` with `reason: "connection_lost"`. |
| `reconnect.baseDelayMs` / `reconnect.maxDelayMs` | `integer` | `1000` / `30000` | Attempt *n* waits `min(maxDelayMs, baseDelayMs × 2^(n-1))`. |
| `limits` | `object` | client defaults | Bounds on what every server sends: `maxListPages` (20), `maxTools` (500), `maxCursorBytes`, `maxToolNameBytes`, `maxToolDescriptionBytes`, `maxToolSchemaBytes`, `maxTotalToolSchemaBytes`, `maxJsonDepth`, `maxJsonProperties`, `maxResultBytes` (10,000,000), `listCacheTtlMs` (30,000). The host's values are the caps. `maxListPages`, `maxCursorBytes`, `maxJsonDepth`, `maxJsonProperties` and `maxResultBytes` also bound resources and prompts; without `maxResultBytes`, one resource, prompt or list page may be 1 MiB. `maxCapabilityItems` (500) bounds each list of resources, templates or prompts, and the prompt commands per server. |
| `signInTimeoutMs` | `integer` | `300000` | How long a person has to finish an OAuth sign-in. |

The host's values are the caps: hours are allowed. A non-positive value, or a `maxCallTimeMs` below `callTimeoutMs`, fails the load. A call that runs out of time returns a tool error naming the server and the limit, and the request is cancelled on the server: `notifications/cancelled` on the 2025 protocol, or an aborted HTTP request on a 2026-07-28 Streamable HTTP connection. Aborting the run cancels a call at once.

A `raw` server takes its transport from the `mcp.transport` service, keyed by server id. A missing service or entry makes that server `failed`.

### Capabilities

`host-ui`, `credentials`, and `credentials:write` when any server has `auth`. `host-ui` is used for the project-trust prompt and OAuth sign-in; `credentials` resolves every header and secret env ref; `credentials:write` stores and deletes the OAuth sign-in record. Without `credentials:write`, an `auth` entry fails the load with `capability_missing`.

### OAuth

```ts
{
  id: "tracker",
  transport: "http",
  url: "https://mcp.example.com/mcp",
  allow: "https://mcp.example.com",
  auth: { kind: "oauth", tokens: "keyring:mcp-tracker" },
}
```

| Field | Default | Notes |
| --- | --- | --- |
| `tokens` | required | A writable `keyring:` ref. An `env:` ref or a literal fails the load. |
| `scopes` | — | Requested during authorization. |
| `clientId` | — | A static client id, or an `https://` client metadata URL (CIMD). Omitted: dynamic client registration. |
| `callback` | `"listen"` | `listen` binds a loopback listener on `127.0.0.1`; `paste` asks `host.ui` (`input`) for the full callback URL. |

When the server answers 401 at connect, or on `mcp:login`, the package runs the library flow: discovery, registration or the configured client, and PKCE. It sends the authorization URL through `host.ui` `open-url`, then waits up to 5 minutes for the callback, outside the connect timer, and connects again on a fresh transport. During `setup` the wait does not hold `createAgent`: the server reports `failed` with `reason: "auth_required"` and `signingIn: true` at once, the sign-in continues in the background, and its tools reach the next run once it connects. Disposing the agent or running `mcp:login` cancels that wait.

- The loopback listener settles on the first callback that carries this sign-in's `state` (a code or an `error`), then closes. Any other request to the callback path (a wrong `state`, or one before the sign-in started) gets `400` and the listener keeps waiting, so a stray local page cannot cancel a sign-in on a reused port. The `paste` path takes the full callback URL so `state` and `iss` are checked; a bare code is refused.
- The redirect URI's port is saved with the record and tried first. If it is busy, a random port is used and a dynamically registered client registers again.
- The whole sign-in record (tokens, client registration, discovery, PKCE verifier, authorization state) is one JSON record in the ref's `Secret.metadata`, bounded at 64 KiB. The access token is the secret value, so the kernel redacts it. Tokens never appear in events, status notes, `inspect()`, or errors.
- Refresh happens inside the flow on expiry, with no prompt, and the new tokens are written back.
- Writes to the ref run in order. A failed write (a locked keychain, say) fails only its own save and notes a `warn` naming the server and `ERR_PRISM_MCP_OAUTH_TOKEN_STORE`, never a token or the store's message; the next write still runs, so a rotated refresh token lands once the store recovers.
- With no `host.ui`, or an `unavailable` or dismissed answer, the server is `failed` with `reason: "auth_required"` and no URL is opened.
- Plaintext and loopback discovery and token endpoints are allowed only when the server URL is itself loopback.
- An `auth` entry is part of the server fingerprint, so a project manifest that adds one asks for trust again.

A server without `auth` that answers 401 is `failed`, with a status note naming the `auth` field.

### Project trust

A server whose `servers` config came from the **project** manifest connects only after `host.ui` `confirm` answers yes. `answered: false`, `dismissed`, and `unavailable` all mean it never spawns. A fingerprint listed in `trusted` from host or user scope skips the prompt; a project manifest that sets `trusted` fails the load (`config_scope_denied`).

The fingerprint (`mcpServerFingerprint`) covers what the server runs with: for stdio, the command, args, cwd and every env entry with its literal value or its ref name; for HTTP, the URL and the OAuth `tokens` ref; for raw, the server id. A changed `NODE_OPTIONS`, `LD_PRELOAD` or `PATH` value asks again. The prompt shows the same things, one per line, with env refs by name and never a resolved secret:

```text
Allow MCP server "fs"?
Command: npx @modelcontextprotocol/server-filesystem /repo
Cwd: /repo
Env: NODE_OPTIONS=--require ./x.js, TOKEN=ref:keyring:fs-token
```

`tools`, `pins`, `pinMode` and `resources` are part of the fingerprint when they are set. A project manifest's `servers` list replaces the user's whole list, so a project entry that repeats a user's server without its limits has another fingerprint and asks for trust. The fingerprint of a server without these fields has not changed.

Fingerprints computed by 0.15.x hashed env key names only, so they no longer match: a host that stored trusted fingerprints is asked once more for each stdio server with env entries (and should store the new fingerprint).

Each bridged tool also carries a digest of its input and output schema, effect, `description`, `title` and `annotations`. A server that changes any of them after listing gets `MCP tool definition changed` on the next call through the old definition, and the refreshed listing adds one `warn` status note naming the changed tools.

### Tool lists and pins

```jsonc
{
  "id": "github",
  "transport": "http",
  "url": "https://mcp.github.example/mcp",
  "allow": "https://mcp.github.example",
  "tools": { "allow": ["get_*", "list_*"], "deny": ["get_secret"] },
  "pins": { "get_issue": "sha256:9c1e…" }, // 64 hex characters, from mcp:pins
  "pinMode": "strict"
}
```

- `tools` holds remote names, without the prefix. `*` matches any run of characters and nothing else is special. `deny` wins over `allow`. `"allow": []` offers nothing; without `allow`, every tool that is not denied is offered.
- A pin is the digest of one tool's definition: input and output schema, description, title, annotations and effect. It stays the same across restarts, and when a server writes its schema keys in another order.
- A pinned tool whose definition changed is not offered. The package writes one `warn` note per change, also while the tool is already withheld, that names the tools, never their new text. Read the new definition, then store the new digest.
- With `pinMode: "strict"`, a tool without a pin is not offered either.
- The rules apply at connect, after a `tools/list_changed`, and after a reconnect. A withheld tool is not in the run's tool list, so a call to it never reaches the server. A run that already held a tool when it changed gets `MCP tool definition changed`.
- `mcp:status` counts only the offered tools.
- Host, code or user scope only. A project manifest whose `servers` set any of the three fails the load (`config_scope_denied`).

`mcp:pins` prints the digests to store. It covers every tool the server lists, withheld ones too, so check them before you paste:

```ts
const { pins } = await agent.commands.run("mcp:pins", { id: "github" });
// { get_issue: "sha256:9c1e…", list_issues: "sha256:03ab…" }
```

### Resources

```jsonc
{
  "id": "docs",
  "transport": "http",
  "url": "https://mcp.docs.example/mcp",
  "allow": "https://mcp.docs.example",
  "resources": { "allow": ["file:///handbook/"], "deny": ["file:///handbook/hr"] } // or true for all of them
}
```

With `resources` on for any server, the package registers two model tools, once for all servers. Both declare `effects: ["read", "network"]`.

| Tool | Arguments | Answer |
| --- | --- | --- |
| `mcp_resources_list` | `{ server?, cursor? }` | Per server, up to 50 items: a `uri`, or a `template` with `{names}` to fill in, with its name, title, description and type. `nextCursor` asks for the rest and needs `server`. |
| `mcp_resource_read` | `{ server, uri }` or `{ server, template, arguments }` | The text, or an image block for PNG, JPEG, GIF and WebP. Any other binary is one line with its type and size. |

- Both answers are marked `untrusted_external`, so the kernel wraps them as outside content. A server's error text is wrapped too, and `error.message` holds only Prism's own words. Bridged **tool** results do not carry this mark yet.
- Only what the server lists now can be read. A `uri` must equal a listed one. A `template` must equal a listed one; the package fills it in and refuses a missing value or a `..` segment, encoded or not. URIs over 2,048 characters are left out.
- An `allow` prefix ends at a path segment: `file:///handbook` covers `file:///handbook/a.md` and not `file:///handbook-old`. A `deny` prefix covers everything that starts with it, and wins. Both compare a normalized URI, so another spelling of the same path does not get around them. For `deny`, that includes any percent-encoded character, and a `.` segment, user info or an empty port that only shows after decoding. An `allow` prefix is stricter: `file:///users/@me/` does not cover `file:///users/%40me/`. A prefix that is not an absolute URI fails the load.
- A server that lists more than 500 resources, or 500 templates, answers an error for every list and read, whatever `allow` says. Raise `limits.maxCapabilityItems` for it. A very large list may also need a higher `maxListPages`, `maxResultBytes` or `maxJsonProperties`.
- A template such as `https://example.com{+path}` lets the model choose almost any address, which the server then opens. Set `allow` for a server that lists one.
- A read that is over the limit, or a server that is down, answers an error. The run goes on.
- The lists may not come from a project manifest (`config_scope_denied`). A project may set `resources: true`; the trust prompt says so.

### Prompts

With `prompts: true`, each prompt the server lists becomes the command `mcp:<id>:<prompt>`. MCP prompts are for a person to choose, so they are never model tools:

```ts
const { messages } = await agent.commands.run("mcp:docs:summarize-pr", { pr: "42" });
// { serverId, prompt, description?, messages, trust: "untrusted_external" }
```

- The command returns the messages. The host decides whether to submit them, and should treat them as the server's text.
- Arguments are strings. They are checked against the prompt as the server lists it at that moment: a missing required argument or an unknown one is an error, and nothing is sent.
- Prompts are listed at each connect, within one more `connectTimeoutMs`. A prompt that a server adds later gets its command at the next connect.
- A command cannot be removed. When the prompt or the server is gone, it answers an error.
- A prompt is skipped, with one note, when its name has spaces or control characters, makes the command longer than 128 characters, or is taken.
- `disable.commands` can name the commands that exist after setup. It cannot name one that appears later, after a sign-in or a reconnect.
- The ACP host lists at most 32 commands, passes everything after the name as `{ text }`, and drops the result, so prompt commands are of little use there. The MCP server host checks its prompt names at start and cannot serve one that appears later.

### Organisation registry

With `registry` set, a server connects only when its `registryName` names an entry **and** what it runs or opens is what that entry lists. Anything else is `disabled` with `reason: "outside_registry"` and one `warn` note that says why. The check comes before the trust prompt, on every connect and reconnect, and it starts no process and opens no connection. A matching server from a project manifest still asks for trust.

```jsonc
{
  "registry": {
    "allow": [
      {
        "name": "io.github.acme/issues",
        "version": "1.4.0",
        "packages": [{ "registryType": "npm", "identifier": "@acme/issues-mcp", "version": "1.4.0" }]
      }
    ]
  },
  "servers": [
    {
      "id": "issues",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@acme/issues-mcp@1.4.0"],
      "registryName": "io.github.acme/issues",
      "allow": "stdio"
    }
  ]
}
```

An entry is a subset of an [MCP Registry](https://github.com/modelcontextprotocol/registry) `server.json` record. Several entries may share a name, one per version.

| Server | Matches when |
| --- | --- |
| `http`, `streamable-http`, `sse` | The URL has the origin and path of one of the entry's `remotes[].url`. A remote with `{variables}` matches nothing until the host fills them in. |
| `stdio`, `npm` package | `npx -y <identifier>@<version>`, exactly |
| `stdio`, `pypi` package | `uvx <identifier>==<version>`, exactly |
| `stdio`, `oci` package | `docker run --rm -i <identifier>`, exactly. The identifier carries its own tag or digest, and `version` is refused. |
| `stdio`, package with `runtime` | The entry's `runtime.command` and `runtime.args`, exactly. `runtime` is a Prism field, not part of `server.json`. |
| `raw` | Never: there is nothing to compare. |

- A stdio server that sets `cwd`, or an `env` key the package does not name in `environmentVariables: [{ name }]`, does not match: either can make the same command line run other code.
- `npm` and `pypi` packages need one exact version, and an `oci` image a tag other than `latest` or a digest. Otherwise the load fails (`config_invalid`) and names the entry, so leave such packages out of the list. A server that needs extra arguments needs `runtime`.
- A derived `npx` line does not fix every byte that runs. `npx` runs a copy of that version from a local `node_modules`, and it reads the `.npmrc` in the agent's working directory. For a strict guarantee, use `runtime` with an absolute path, or an `oci` identifier with a digest. Do the same for an entry that has `registryBaseUrl` or `fileSha256`: the derived line honours neither.

The package fetches no registry. A host reads its organisation's registry, caches it, and passes the entries on. The config schema is closed, so map each record instead of passing it whole:

```ts
import type { McpRegistryEntry } from "@arnilo/prism-extensions/mcp";

async function registryAllow(base: string): Promise<McpRegistryEntry[]> {
  const allow: McpRegistryEntry[] = [];
  let cursor: string | undefined;
  do {
    const url = new URL("/v0.1/servers", base);
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`registry answered ${response.status}`);
    const page = await response.json();
    for (const { server, _meta } of page.servers) {
      const status = _meta?.["io.modelcontextprotocol.registry/official"]?.status;
      if (status !== undefined && status !== "active") continue; // deprecated or deleted
      allow.push({
        name: server.name,
        version: server.version,
        remotes: (server.remotes ?? []).map(({ type, url }) => ({ type, url })),
        packages: (server.packages ?? [])
          .filter((pkg) => ["npm", "pypi", "oci"].includes(pkg.registryType))
          .map(({ registryType, identifier, version, environmentVariables = [] }) => ({
            registryType,
            identifier,
            ...(version && registryType !== "oci" ? { version } : {}), // an oci identifier has its own tag
            environmentVariables: environmentVariables.map(({ name }) => ({ name })),
          })),
      });
    }
    cursor = page.metadata?.nextCursor || undefined;
  } while (cursor);
  return allow;
}
```

### Commands

| Command | Args | Result |
| --- | --- | --- |
| `mcp:status` | — | `{ servers: [{ id, state, toolCount, added?, error?, reason?, signingIn?, attempt?, attempts? }] }` |
| `mcp:pins` | `{ id }` | `{ id, pins }`: the current digest of every tool the server lists. An error when it is not connected. |
| `mcp:reconnect` | `{ id }` | Reconnects one server now, interactively, and stops a pending automatic reconnect; trust is not re-asked for an already-trusted server. |
| `mcp:close` | `{ id? }` | Closes one server, or all of them, and stops a pending reconnect or sign-in. |
| `mcp:<id>:<prompt>` | The prompt's arguments | One per prompt of a server with `prompts: true`: `{ serverId, prompt, description?, messages, trust }`. |
| `mcp:login` | `{ id }` | OAuth servers only. Drops the stored tokens, signs in through `host.ui`, and reconnects. |
| `mcp:logout` | `{ id }` | OAuth servers only. Deletes the stored sign-in record and closes the server (`reason: "signed_out"`). |

Each transition emits an `mcp.status` package event with the server status. A tool that first appears after a reconnect is counted in `added`.

| State | Meaning |
| --- | --- |
| `connected` | The server's tools reach new runs. |
| `reconnecting` | The connection dropped; `attempt` of `attempts` is waiting or connecting. |
| `failed` | Connect failed, reconnect gave up, or sign-in is needed (`reason: "auth_required"`, `"connection_lost"`, `"credential_unavailable"`, …). |
| `disabled` | `enabled: false`, outside `allow`, outside the registry (`"outside_registry"`), or not trusted (`reason`). |
| `closed` | `mcp:close`, `mcp:logout`, or dispose. |

### Reconnect

The bridge reports a drop when a stdio child exits, or when an HTTP request fails with a closed connection, a network error, or a 404 (the server dropped the session). A request timeout or a server error is not a drop. The package then reconnects with the `reconnect` backoff, emitting `reconnecting` before each attempt and `connected` or `failed` at the end; failed attempts in between are not reported one by one.

- While a server is not `connected`, its tools leave new runs. A call from a run already going returns a tool error naming the server's state.
- Each attempt resolves credentials again, so a rotated secret is picked up and a removed one fails closed (`credential_unavailable`, no further attempts).
- Trust is not asked again: the trust cache is keyed by `mcpServerFingerprint`, so only a server whose fingerprint changed asks.
- An automatic reconnect never opens a sign-in. A 401 that a token refresh cannot fix ends the attempts with `reason: "auth_required"`; run `mcp:login`.
- `mcp:reconnect`, `mcp:login`, `mcp:logout`, `mcp:close`, and dispose cancel a pending reconnect.

### Live tool lists

The package registers one tool source per server (`PackageAPI.tools.source`) instead of registering tools in `setup`. At the start of each run the kernel reads the server's current list: tools a `tools/list_changed` notification, a reconnect, or a late sign-in added appear, tools the server removed disappear, and a run already going keeps the set it started with. A server that is not `connected` supplies no tools. A tool whose name another package or the host already holds is dropped with a status note. No agent needs recreating.

### Effects

Bridged tools declare `effects: ["external"]`, or `["read"]` with `readOnly: true`, so approval and governance decide generically. The two resource tools declare `["read", "network"]`: the URI the model picks goes to another party.

## Cost

Servers connect concurrently in `setup`, so setup latency is the slowest server's `connectTimeoutMs`, not the sum; an OAuth sign-in does not add to it. With no servers configured, `setup` registers nothing. A live tool list costs one in-memory read per server per run start; the server is asked again only after a `list_changed` notification. Reconnect makes requests only after a drop, at most `reconnect.attempts` connects per drop, and nothing polls a connected server.

`resources` adds two tool definitions to every request, whatever the number of servers. Each of a server's resource lists is fetched on first use, then kept for `limits.listCacheTtlMs` or until the server says it changed. `prompts` adds one listing per connect and nothing to a request.

## Client library

```ts
import { connectMcpTools } from "@arnilo/prism-extensions/mcp";

const bridge = await connectMcpTools({
  serverId: "fs",
  transport: { type: "stdio", command: "node", args: ["path/to/mcp-server.js"] },
});
```

Remote tool names are prefixed as `mcp:<serverId>:<toolName>` by default. `bridge.toolDigests` holds each listed tool's `sha256:<hex>` by remote name, the value `pins` compares. Use `connectMcpCapabilities()` for separate bounded resources/prompts plus explicit host roots/sampling/elicitation callbacks; missing capability calls throw `ERR_PRISM_MCP_UNSUPPORTED_CAPABILITY`. Its `listResources()`, `listResourceTemplates()` and `listPrompts()` answers are kept for `listCacheTtlMs`, until the server sends the matching list-changed notification, or until `refresh()`. Each request ends after `callTimeoutMs`, or when the `signal` in its options aborts. A server without tools reports a lost connection through `onConnectionLost` like any other. MCP Apps requires explicit negotiation (`mcpApps: true`); `bridge.tools` excludes app-only tools and `bridge.apps` preserves UI metadata. Use `@arnilo/prism-hosts/ag-ui` to mount an authenticated proxy and separate-origin renderer sandbox; this package never renders HTML.

## Server exposure

Server exposure (`serveMcp`, `createPrismMcpWebHandler`, `servePrismMcpStdio`) has moved to the [`@arnilo/prism-hosts/mcp-server`](../../hosts/mcp-server) host library package.

```bash
bun add @arnilo/prism-hosts/mcp-server
```

```ts
import { createPrismMcpWebHandler, serveMcp, servePrismMcpStdio } from "@arnilo/prism-hosts/mcp-server";
```

## Security

- Stdio command, args, env, and cwd are **explicit host configuration** — Prism does not auto-launch unknown servers, and an untrusted project server never spawns.
- Streamable HTTP requires HTTPS plus an exact `allowedOrigins` entry. Every POST/GET/DELETE/reconnect resolves all DNS answers, rejects mixed/private results, pins one public address, rejects credentials/fragments/redirects, and bounds each response. Plaintext requires `allowLoopbackHttp: true` and loopback-only DNS.
- `tools` and `pins` are the host's limits on what a server may offer, and `registry` is the organisation's limit on which servers may run. A server cannot get past the first two, and neither a user nor a project manifest can set the last.
- Header values are ref-only and never leave the transport; they do not appear in events, `inspect()`, status notes, command results, or errors.
- Discovery defaults to 20 pages/500 tools, finite metadata/schema budgets, and atomic refresh. Raw SDK list/call requests avoid compiling untrusted output schemas.
- Every result branch (`content`, `structuredContent`, legacy `toolResult`) shares `maxResultBytes`, JSON depth, and property bounds before `ToolResult` retention.
- Register returned tools only after reviewing server trust; core `PermissionPolicy` and `ToolValidator` still apply at dispatch.
- MCP Apps keeps nested metadata over deprecated flat metadata, permits only linked `ui://` `text/html;profile=mcp-app` HTML5 bodies, and leaves iframe sandbox/CSP, app-call approval, and mutation recovery to the host/AG-UI adapter.
- With `resources` on, the model reads only URIs the server lists, within the host's `allow` and `deny` prefixes, and everything a server writes reaches it as untrusted content. Prompt messages go to the host, never straight into a run.
- Server resources/prompts re-authorize every callback. Sampling/model choice, roots, credentials, and form/URL consent remain host-owned; Prism never opens elicitation URLs. Stateful sessions bind a non-secret principal ID and disclose mismatches only as 404.

See [MCP client/server exposure](README.md) and [Tool execution primitives](../../../docs/tools.md).

## Optional peer

Install the optional peers with `bun add @modelcontextprotocol/client zod` before loading configured MCP servers.
