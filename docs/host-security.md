# Host security guide

## What it does

This guide is a fail-closed checklist for apps embedding Prism. It maps host security responsibilities to existing Prism APIs for credentials, settings, redaction, trust roots, permission policies, session and ledger persistence, extension loading, and tool validation.

Prism supplies seams and checks. The host owns policy decisions, secret sources, durable storage, approval UI, sandboxing, and which contributed capabilities become active.

## When to use it

Use this guide before exposing an agent to users, third-party extensions, durable storage, or real provider credentials.

Do not use it as a replacement for product threat modeling, process/container sandboxing, secret management, database access control, or provider-side policy. Prism does not sandbox tools/extensions and does not detect arbitrary secrets.

## Inputs / request

Start from explicit host inputs. Do not let runtime code discover security state implicitly.

| Security input | Host-owned source | Prism API / page |
| --- | --- | --- |
| Settings | app config object or caller-named files | a host `SettingsProvider` ([Security/auth/trust](settings-auth-trust-security.md)) |
| Credentials | `env:`/`keyring:` refs resolved by the credentials slot | `AgentConfig.slots.credentials`, `createEnvRefCredentialResolver`, `SecretSource` / `refSource()` ([Credentials](credentials-and-redaction.md)) |
| Redaction values | exact known credential strings | `createSecretRedactor`, `redactSecrets()` |
| Trust roots | app-selected directories/resources | `createPathTrustPolicy`, `assertTrusted()` |
| Permission decisions | allow/deny rules or approval UI result | `createStaticPermissionPolicy`, `assertPermission()` (a provided `allow` list is closed: `allow: []` allows nothing; `deny` wins) |
| Tool allow-list | active tools for this agent/session/run | `createToolRegistry`, `filterTools()`, `dispatchToolCall()` |
| Tool argument rules | host validator | `AgentConfig.validator`, `RunOptions.validate`, `ToolValidator` |
| Guardrail decisions | host callback allow/block/tripwire policy | `Guardrails`, `Guardrail`, `GuardrailError` |
| Coding execution policy | path/command approval adapter | `ExecutionPolicy`, `@arnilo/prism-tools/coding` |
| Remote media policy | public/default pinned DNS or explicit trusted transport | `SsrfPolicy`, `resolveMediaContentBlock()` |
| Durable history | host database adapter | `SessionStore`, `storeConformance()` (`@arnilo/prism/testing`) |
| Durable audit | host ledger adapter | `RunLedger`, `redactRunLedgerRecord()` |
| Telemetry | host OpenTelemetry SDK/exporter | metadata-only adapter, controlled metric labels, `onTraceReference` |
| Durable interruption | host session store, exact ownership | `RunResult.pending`, `session.resume(decisions)` on `agent.session({ id })` ([Agent](agent.md)) |
| Packages | explicit package list only; packages are trusted code | `createAgent({ packages })`, [Packages](packages.md) |
| Remote agent/workflow API | host authentication + ownership mapping | `@arnilo/prism-hosts/remote`, `@arnilo/prism-hosts/mcp-server` |
| Authenticated identity | host `IdentityVerifier` → verified `AgentIdentity`; optional OIDC/JWKS reference adapter (`@arnilo/prism-extensions/keyring/oidc`, pinned issuer/audience/JWKS, fail closed) | [Agent identity](../packages/extensions/governance/README.md), `assertIdentityActive`, `narrowIdentity` |
| Policy decision audit | optional redacted ledger + host WORM sink | [Policy and audit](../packages/extensions/governance/README.md), `@arnilo/prism-extensions/governance` |
| Durable enterprise state | host PostgreSQL pool, TLS, exact owner/principal projection, migration/runtime database roles, backup and explicit cleanup schedule | [Enterprise PostgreSQL state](../packages/extensions/store-postgres/README.md), `@arnilo/prism-extensions/store-postgres` |
| MCP server exposure | host MCP auth + selected capability list | `serveMcp()`, `createPrismMcpWebHandler()` (`@arnilo/prism-hosts/mcp-server`) |

## Outputs / response / events

Security controls fail closed before side effects when wired at the guarded edge:

- trust denial blocks resource/extension reads before load/use
- permission denial blocks extension setup, resource loading, and tool execution
- unknown or denied tools emit `tool_execution_blocked`
- validator failures emit `tool_execution_blocked` with `validation_failed`
- configured guardrails fail closed; output stages buffer blocked provider/tool content before events, ledgers, session entries, or MCP responses
- configured redactors scrub provider requests, agent events, session entries, ledger records, tool errors, extension errors, injector context, and durable run checkpoints
- durable resume requires host-derived exact ownership and checkpoint version; coding-task resume also revalidates plan/workspace artifact hashes plus tool/policy/image fingerprints via `assertCodingResumeAllowed` before import; the `@arnilo/prism-hosts/remote` and `@arnilo/prism-hosts/mcp-server` boundaries expose only public state through explicitly selected capabilities; never accept ownership or resume input from an approval body

These checks are explicit function calls during load, assembly, dispatch, append, or run handling. Prism adds no background watchers, filesystem scanners, network probes, credential polling, or automatic extension discovery.

## Request/response example

```json
{
  "credentialSource": "env:DEMO_API_KEY",
  "trustedRoots": ["/workspace/app"],
  "allowedActions": ["tool:notes/read:execute", "extension:acme:setup"],
  "activeTools": ["notes/read"],
  "toolValidation": "host ToolValidator",
  "persistence": "redacted SessionStore + RunLedger"
}
```

The JSON above is an app security plan, not a Prism config format. Hosts translate each field into the explicit APIs listed in this guide.

## Implementation example

```ts
import {
  createEnvRefCredentialResolver,
  createPathTrustPolicy,
  createSecretRedactor,
  createStaticPermissionPolicy,
  createToolRegistry,
  filterTools,
  type ToolDefinition,
  type ToolValidator,
} from "@arnilo/prism";
import { refSource } from "@arnilo/prism/provider-kit";

const workspaceRoot = "/workspace/app";
const env = { DEMO_API_KEY: "fake-demo-key" }; // docs-only placeholder
const credentials = createEnvRefCredentialResolver(env);
const apiKey = await refSource(async (ref) => credentials.resolve(ref, {}), "env:DEMO_API_KEY")();

const redactor = createSecretRedactor([apiKey]);
const permission = createStaticPermissionPolicy({
  allow: ["tool:notes/read:execute", "extension:acme:setup"],
});
const trust = createPathTrustPolicy({ trustedRoots: [workspaceRoot] });

const readNotes: ToolDefinition = {
  name: "notes/read",
  parameters: { type: "object", properties: { id: { type: "string" } } },
  execute(args, context) {
    return { toolCallId: context.toolCallId, name: "notes/read", value: { id: args.id } };
  },
};

const validate: ToolValidator = (_tool, args) =>
  typeof args.id === "string" && args.id.length <= 100
    ? undefined
    : "id must be a short string";

const tools = createToolRegistry(filterTools([readNotes], { allow: ["notes/read"] }), { duplicate: "error" });

void { apiKey, redactor, permission, trust, tools, validate };
```

Wire those values where they matter: assign `credentials` to `AgentConfig.slots.credentials` (packages resolve refs through it per request; a low-level provider factory takes the `refSource()` result as its `SecretSource`), agents/runs receive `redactor`, tool dispatch receives `trust`, `permission`, and `validate`, resource/extension loaders receive `trust` and `permission`, and durable adapters receive already-redacted entries/records. `createAgent()` stays explicit: no shortcut wires these seams for you.

## Multi-user hosts on one agent

One agent (and one store) can serve many tenants or users without a second agent per scope. Put the
host-derived scope on `SessionOptions.ownership`, and pass the same value (or a narrower one) as
`RunOptions.ownership`. The scope is narrow-only: a session may add a field the agent left undefined or
repeat the agent's value, and a run may do the same to the session's; a field that changes an enclosing
value throws `OwnershipScopeError` (`code: "ERR_PRISM_OWNERSHIP_WIDEN"`) before any event. Never let a
request body choose the scope.

```ts
const session = await agent.session({ id: threadId, create: true, ownership: auth.ownership });
await session.run(input, { ownership: auth.ownership });
```

Opening an existing session checks the whole branch against the session's effective scope, and every run
and resume re-checks the branch against the run's effective scope before the first write: a branch that
carries another scope's entry (or an unscoped one) is `SessionNotFoundError`, so a shared id never
reveals another scope's session. Scope the session when you create it, not only at run time: a session
opened without the scope has unstamped entries and a later scoped run on it fails closed. See
[agent.md Ownership scope](agent.md#ownership-scope).

When serving a multi-user agent over `@arnilo/prism-hosts/remote`, `serveAgent` partitions open sessions, `remoteHostUi` prompts, reconnect `deliverPending`, and `agent.event` notifications by the connection's authenticated `Principal` (`kind` + `id`) in $O(1)$ time. That partition isolates sessions open in this process: any wire method targeting another principal's open session id fails closed with `session_not_found`. Sessions in the store (evicted, written before a restart, or by another replica) are isolated by the kernel ownership scope, which `ServeAgentOptions.ownershipFor: (principal) => OwnershipScope` gives and which, when the host gives none, is derived from the principal (`{ userId: principalKeyOf(principal) }`, minus a `userId` the agent's own `ownership` sets). `ownershipFor: () => ({})` shares stored sessions between principals. `serveA2A` derives the same default when `authorize` returns no `ownership` and no `ownershipFor` is set. Principals that share a scope there share stored contexts, but not tasks: a task waiting for a decision after a restart is given back only to the principal that started it. The scope is threaded into `sessions.open`, `sessions.list` (stripping client-supplied ownership fields), `run`, `sessions.resume`, and pending-decision resume; `ServeAgentOptions.operator: (principal) => boolean` restricts agent-scoped (`sessionId`-less) `hostUi` requests and `agent.event` notifications to operator connections only.

A long-lived WebSocket or SSE connection is authenticated when it opens. Return `expiresAt` from `authenticate` so it does not outlive the credential: the client is warned (`reauth_required`), can renew with `auth.refresh` for the same principal only, and after the expiry the connection authorises nothing and closes once its runs in flight have settled (they are not aborted). `ServeAgentOptions.authorizeAdmin` is off by default; when set, its `true` answer gives a principal `admin.runs.list` and `admin.runs.abort` over **every** principal's runs, so grant it to operators only. `limits.maxActiveRunsPerPrincipal` (default 4) bounds the runs one principal can have active. See [remote](../packages/hosts/remote/README.md#credential-expiry-and-re-authentication).

**A second barrier in PostgreSQL.** The scope above is checked by Prism's own code. When one PostgreSQL database holds the data of several tenants, `rowLevelSecurity` lets the database separate them too, so a wrong filter shows nothing instead of another tenant's rows. It is off by default, separates tenants only (not accounts or users), costs three to four more round trips per statement, and makes text search slower. See [Row-level security](../packages/extensions/store-postgres/README.md#row-level-security).

Prove a custom store or multi-user host wire preserves cross-principal isolation with `principalIsolationConformance` from `@arnilo/prism/testing` (see [Testing](testing.md#principalisolationconformance)); `storeConformance` runs it automatically for every store adapter.

## Extension and configuration notes

- Keep security state explicit. Credentials are `env:`/`keyring:` refs the credentials slot resolves; `createAgent()` and `session.run()` never resolve one eagerly — packages call `PackageAPI.credentials.resolve(ref)` per request.
- Resolve credentials at the provider/request edge, as late as possible. Do not put resolved credentials in configs, manifests, registries, prompts, messages, events, session entries, run ledgers, idempotency keys, cache keys, or logs.
- Assign `AgentConfig.slots.credentials` to choose the resolver (the default `createEnvRefCredentialResolver()` answers `env:` refs; `@arnilo/prism-extensions/keyring` answers `keyring:` refs). Every secret-bearing package config field rejects a literal with `literal_secret`, and a low-level provider factory accepts only a `SecretSource`.
- Do not treat a local vendor CLI credential file, setup token, browser session, or consumer subscription as a Prism credential source. In 0.0.12 only OpenAI Codex has a first-party subscription OAuth flow; Anthropic and Google providers remain API-key-only under their published third-party restrictions. See [Credentials and redaction](credentials-and-redaction.md#subscription-oauth-eligibility).
- Authority comes only from host or user scope. A config key that grants authority (roots, allow-lists, trust lists, approval modes, sandbox and guard switches, egress allowances, commands, storage locations, credential env maps) is marked `x-prism-authority` in its package schema, and the loader refuses it from a project manifest (`config_scope_denied`) even when the host sets part of the same object. A trusted project can install, enable and configure packages, but cannot widen what they may touch. See [Packages](packages.md) and [Manifest](manifest.md#load-and-trust).
- Use `createPathTrustPolicy()` for workspace/resource roots and fail closed on symlink escapes.
- Use prefixed tool names for third-party packages to prevent silent shadowing.
- Extension contributions are inert until selected. Loading an extension package runs its `setup(api)` code, so hosts should load only trusted packages or isolate untrusted code outside Prism.
- Skills and instruction injectors grant no tools, permissions, validators, or resource access. Host-active tools and permission policies still decide execution.
- Optional ledger batching accepts runtime-redacted records only. Prefer `flush_on_terminal`; `buffered` explicitly permits crash-before-flush loss. Flush failures propagate; hosts can call `dispose({ flush: false })` to clear queued objects when deliberately discarding an aborted buffered workload.
- Session snapshot cache holds one session-local leaf. It is revalidated against the store at most every TTL (`snapshotCacheTtlMs`, default one second): one `store.get` of the cached tip, which must still exist in this session with the same parent and ownership stamps, or the branch is re-read. It is extended only by the session's own CAS-accepted appends at its tip; a compaction entry, an append conflict, checkout, fork and resume drop it. `snapshotCacheTtlMs: 0` reads the store on every snapshot. It never crosses session/branch/ownership.
- For production persistence, implement a database-backed `SessionStore`/`RunLedger`, run `storeConformance()` (`@arnilo/prism/testing`) against the store, and follow the database schema guidance. Do not ship provider instances, credential resolvers, or secrets into durable rows.

## Package policy for organizations

To limit which packages people may add to an agent, put a [package policy](manifest.md#package-policy) in
`$PRISM_HOME/policy.json` (`~/.prism/policy.json`): an allow list, a deny list, and a ceiling on the capabilities a
package may declare. Prism checks it before it asks anyone to trust a project, before it installs, and before it imports
a package. A project manifest cannot change it, and `prism --policy` refuses a file inside the project.

```ts
import { loadManifest, readPackagePolicy } from "@arnilo/prism/manifest";

const packages = await loadManifest({ root, trustProject, policy: await readPackagePolicy() });
```

- **Pass it in every host.** `loadManifest`, `install`, `update`, `restore`, `configure`, `setEnabled` and `verify` apply
  a policy only when the host passes one. Prism Agent, `prism-devtools`, the host builder's manifest check and the
  `prism` CLI do.
- **The published commands ignore the current directory's Bun files.** Bun reads `bunfig.toml` and `.env` from the current
  directory before any program code runs, so a cloned repository could run a `preload` or move `PRISM_HOME`. `prism`,
  `prism-devtools` and `prism-host-builder` start with `bun --no-env-file --config=/dev/null`, and so does the relay a
  driver gives a vendor. Exported variables still apply. Two cases are not covered: a host or script you start with
  `bun file.ts` yourself, and `bunx prism`, which reads both files first. Start those from a directory you trust, or pass
  the two flags.
- **Platforms.** The commands start through `#!/usr/bin/env -S`. That is tested on Linux with GNU `env`; macOS `env` has
  `-S` too, but neither macOS nor Windows (Bun's `.bunx` shim) is tested yet. BusyBox `env`, as on Alpine, has no `-S`, and
  the command stops with a usage error. Install `coreutils-env` there, or run:

  ```bash
  bun --no-env-file --config=/dev/null "$(command -v prism)" verify
  ```

- **An install refuses a security scanner from the managed directory.** `prism install`, `add`, `update` and `remove` run Bun
  in `.prism/packages`, and a repository can ship a `bunfig.toml` there. Its `[install.security]` `scanner` would run code
  during the install, before any policy, provenance or trust check. Prism stops with `install_failed` before Bun starts, and
  also when it cannot read that file. The registry settings in it still work.
- **Provenance says where a package was built, not that you should trust it.** With `"provenance": "require"` a package
  without a verified build attestation is never installed, updated or restored. Anyone can publish an attested package
  from their own repository, so keep an allow list as well. Packages installed earlier still load, and npm dependencies
  are not checked. Prism compares the installed files with a second download made outside the managed directory, because the
  files a repository ships there can change what Bun installs. See [Provenance](manifest.md#provenance).

- **It is a rule for the person's own account, not a barrier against them.** A person who can edit the file, set
  `PRISM_HOME`, or pass `--policy` can change what applies. To enforce it, manage the file and the environment with
  your own device or container tooling.
- **The allow list is what stops code from running.** The capability ceiling compares what the manifest records, and a
  manifest can record too little; the load then fails after the import. Capabilities gate the SDK's own API and are not a
  process sandbox.
- **An allow list names packages, not registries.** The `.npmrc` and `bunfig.toml` of a project's managed directory choose the
  registry an allowed name is downloaded from. Use `"provenance": "require"` for projects you do not control.
- **It covers manifest entries.** It does not cover their npm dependencies, or packages a host lists in code.

## Security and performance notes

- 0.2.7 (plan 027 Task 8) adds field-level classification and fail-closed redaction at data boundaries: `applyFieldPolicy` walks JSON-like values with explicit `allow`/`redact`/`tokenize`/`deny` decisions, the protected default denies unknown fields on outbound/persisted boundaries, and labels come from per-boundary `labelFor` hints — never auto-discovered. Policy errors, cycles, unsupported types, and budget breaches fail closed without echoing values; the audit seam transforms before canonical hashing and retains only `{path, reason}` provenance; the telemetry seam drops attributes on policy error. See [Data classification and field-level redaction](../packages/extensions/governance/README.md) for the full contract, boundary matrix, limits, and the recorded overhead vs the pre-existing redaction walk.


- Fail closed: unknown providers, unknown tools, denied tools, invalid tool arguments, missing skill tool dependencies, trust failures, permission failures, append conflicts, and validator failures should stop the unsafe action.
- Prism does not sandbox host tools, extensions, provider adapters, credential resolvers, or custom middleware. Use OS/container/process isolation when code is untrusted.
- Redaction is exact known-secret replacement only. It is not arbitrary secret detection, entropy scanning, or DLP.
- Known secrets must be passed into redactors before data is emitted or persisted. Redact again in host adapters if they transform records after Prism redaction.
- OpenAI Realtime sessions require a stable host owner identifier, use header-only credentials, and bind to the server `session.created` id. Treat returned audio/transcripts as untrusted; use a `SecretRedactor`, retain finite event/byte/wall caps, and close on disconnect or an identity/budget breach.
- Tool `parameters` metadata is not validated by default. Add a `ToolValidator`, use `createToolParameterValidator()` with a schema adapter, or install a JSON Schema validator package before side effects. Its untrusted-schema adapter rejects non-local refs, forbidden keys/cycles/non-finite values and bounds bytes/depth/properties/keywords/refs plus its LRU cache before Ajv compilation; do not raise caps above documented hard limits.
- RAG `replaceSource()` only accepts a store with scoped `getBySource()` plus a real transaction; it stages bounded embeddings before mutation and otherwise fails closed. `deleteSource()` rechecks returned tenant/resource/corpus/source metadata. `createResourceDocumentLoader()` receives only a host-authorized `ResourceLoader`; `createWebFetchDocumentLoader()` never opens I/O and rejects local/private/IP-literal URLs before delegating to host-configured web-tools. HTML scripts/styles are stripped, PDF parsing has byte/page/time caps and rejects compressed PDFs.
- RAG retrieval always emits `trust: { untrusted: true, inert: true, injectionCapable: true }` plus attributable citation provenance. Context blocks repeat this metadata and never gain tool authority. Host `Reranker`s see redacted finite candidates, are hard-capped by bytes/time/concurrency, must return only a permutation of candidate IDs, and cannot overwrite provenance/trust. Ingestion status errors are redacted; status storage/listing stays exact-scope and capped.
- Treat embeddings as untrusted numeric input. `@arnilo/prism-memory-system/core` rejects empty, non-number, NaN, and infinite vectors before in-memory similarity, pgvector parameters, export, or rebuild; custom `Embedder`/`VectorStore` implementations must retain the same boundary. Memory entries carry consent/source/visibility; revoked/invisible entries never enter prompts, events, exports, or telemetry. `exportMemory()` additionally excludes consent-less legacy records regardless of recall mode and requires exact host identity equal to its tenant/resource/thread scope. Save rebuild cursors only in host-authorized storage; `rebuildIndex()` is one abortable capped page, never an implicit corpus job. `forget`/`applyRetention` are real bounded deletes.
- Evaluation trace readers require exact supplied ownership plus session/run identity, reject cursor/identity drift, and redact before bounded scorer/judge input. Model-judge callbacks receive no credential resolver, tools, or workspace; keep live judges outside default CI and redact report artifacts.
- Prism-generated session/run/tool/workflow/evaluation IDs use Node cryptographic UUIDs. Keep host-provided IDs authorization-scoped and validate them as untrusted identifiers; do not substitute timestamps or `Math.random()` for durable/security-relevant IDs.
- MCP client tools from `@arnilo/prism-extensions/mcp` are untrusted remote servers. Stdio remains an explicit host executable. Streamable HTTP requires exact HTTPS origins, rejects credentials/fragments/redirects/private or mixed DNS, pins a validated address on every SDK request/reconnect, and bounds each response; plaintext is explicit loopback-only development mode. Discovery has finite page/tool/cursor/metadata/schema totals and commits atomically. Every result branch shares byte/depth/property bounds before core dispatch; supply a known-secret `SecretRedactor`, `PermissionPolicy`, and `ToolValidator` there. MCP server direction exposes only passed tools/commands/resources/prompts, requires per-operation `authorize`, and retains core gates. Sampling, roots, model/credential selection, and elicitation consent stay host-owned; URL elicitation is never opened automatically. Stateful web mode requires host `resolveAuthInfo` plus `resolveIdentity`, exact origin policy, and binds every POST/GET/DELETE/SSE request to one non-secret principal; mismatches return 404. Handler still needs TLS and edge rate limiting. See [MCP client/server exposure](../packages/extensions/mcp/README.md).
- AG-UI fields stay untrusted after schema validation. `createAgUiHandler` discards the state snapshot it sent itself (and any client state when the host projects state) and refuses other client state; never merge state/tools/context/props into ownership, identity, permissions, provider options, or media policy. Apply Prism media SSRF/MIME bounds before resolution; output projectors are bounded allow-lists; interrupt edits deny rather than mutate persisted calls. An approval interrupt carries the waiting call's complete redacted arguments, or none; `approvalArguments: false` withholds them.
- AG-UI MCP Apps requires negotiated `mcpApps`, exact proxy origin/auth, owned-run context, approval, one bridge, separate-origin sandbox (`allow-scripts allow-same-origin`), and no-wider CSP. Never execute HTML in host origin or retry a UI mutation; Task 4 adds recovery.
- AG-UI A2A requires exact-origin verified client, host-owned task selection/correlation, explicit data/tool/A2UI projection, and reauthorized follow/cancel.
- Protocol hosts share one Host/Origin gate ([`@arnilo/prism-hosts/kit`](../packages/hosts/kit/README.md) `hostOriginGate`). **An empty `allowedHosts` or `allowedOrigins` refuses every request**; before plan 262 an empty list turned the check off. An omitted list keeps each host's loopback default (remote and devtools: the bound loopback `host:port` pairs and origins; `serveMcp({ http })`: a loopback Host on any port). Whenever Host is checked, a request without a `Host` header is refused; a request without `Origin` passes unless the endpoint is browser-only (AG-UI MCP Apps).
- `serveMcp({ http })` signs each approval's `requestState` with `http.requestStateKey`, which is a secret. It is required unless `approvals: "deny"` (`ERR_PRISM_MCP_CONFIG` otherwise). Keep it in an `env:` or `keyring:` ref, at least 32 bytes, and give the same key to every instance behind one endpoint. The state the client holds is signed (HMAC-SHA256), not encrypted. It is time-limited (600 s), bound to the client id, and carries only a keyed tag of the ownership scope, so it holds no secret and no raw principal. A forged, expired or another caller's state is refused; a replayed one finds its suspension consumed. Rotate the key with a restart: follow-ups minted under the old key then fail verification, and their runs stay suspended in the store.
- `serveMcp` parks a live run while a 2026-era client answers a package's question (`limits.maxParkedRuns`, `limits.parkedTtlMs`). The answer needs the same signed state, client id and ownership scope as an approval, each state works once, and an unanswered run is aborted (`elicitation_timeout`).
- MCP event streams hold their request slot until they end: they count against `maxConcurrentRequests` (503 beyond it), and they end at `requestTimeoutMs`.
- `@arnilo/prism-hosts/remote` takes run and steer input as a string or `user` messages whose blocks are input media (`text`, `image`, `audio`, `file`, `document`, `video`). A client cannot write `system`, `assistant` or `tool` turns, or thinking, tool-call or tool-result blocks; the server answers `invalid_params` naming the field. A connection initializes once, so a repeated `initialize` cannot rebind host UI or re-run `authorize`.
- Callers do not see internal error text. Remote, A2A and MCP answer an unexpected failure (a store, provider or hook throw, a bug) with fixed text, `Internal error` (MCP HTTP: `MCP request failed`), and a `correlationId`; the original message, error code and cause go to the agent's `host.log` (`HostPort.log`) under the same id. Typed caller errors (`invalid_params`, `session_not_found`, limit and access errors) keep their text; the list is `CALLER_ERROR_CODES` in the kit. A run that fails keeps its redacted, clipped error as the run's outcome.
- Token refs are `env:` or `keyring:` refs; a literal fails. Bearer tokens are compared after hashing both sides, so the token's length does not leak through timing. Request bodies are bounded before they are read (a declared `Content-Length` over the cap is refused unread, and a longer stream is cancelled), devtools' `POST /api/compare` included.
- `@arnilo/prism-hosts/remote` and `@arnilo/prism-hosts/mcp-server` expose no agent, tool, or workflow by default and require a host-supplied `authorize()` for every matched operation. Derive complete tenant/account/user ownership from validated host identity, never request JSON. Workflow active identity and cancellation compare exact ownership; a tenant-only scope intentionally cannot cancel a checkpoint or run carrying account or user identity. `serveMcp({ http })` throws `ERR_PRISM_MCP_AUTHORIZE_REQUIRED` without `authorize`, accepts only a loopback Host header unless `allowedHosts` is set, and serves no agent command as a prompt unless `prompts` names it. Configure exact host/origin allow-lists where needed, wire redaction before execution, retain tool and workflow policy checks, and run the host behind TLS and rate limits. Disconnect abort is the default; persistent reconnect and status belong to durable workflow checkpoints, not an invented in-memory agent result cache. Outbound webhooks target host-registered public HTTPS (or explicitly opted-in loopback HTTP) only, reject private and metadata literals at registration, pin DNS and refuse redirects on every attempt, redact before HMAC signing, and keep the key host-only. Pass a known-secret `SecretRedactor`.
- Coding tools from `@arnilo/prism-tools/coding` accept an optional `ExecutionPolicy` checked inside each tool before side effects; shared policy propagation includes `createReadOnlyTools()`. They enforce finite text-scan/image/edit/write/shell limits, repository list/search depth/entry/match/scan/time caps, structured Git path/ref/message/output/patch/worktree caps, named-check concurrency/output caps, a 600-second default shell wall time, and a 64 MiB default total-output ceiling. Opt-in `createGitTools()` uses argument arrays with hooks/credential prompts/external diff disabled, requires host `commitIdentity` for commits, and never pushes or opens PRs. Successful truncated shell output leaves a host-owned exclusive `0600` temp file; delete `metadata.fullOutputPath` after use. Error/abort/timeout/overflow removes unpublished spills. Custom read/edit/shell/repository backends must honor supplied caps/signals. Use `@arnilo/prism-tools/coding` for path roots, command rules, identity-scoped approval caching, required `workspaceMode` on `createSandboxCodingComposition()` / `createSandboxCodingTools()`, and the optional `createDockerSandbox()` reference adapter. **Host mode is never contained execution** (every isolation capability false). Sandbox mode reports isolation only from validated adapter capability metadata: `composition.capabilities` carries the frozen `SandboxCapabilities` object (`workspaceCoherent`, `filesystemIsolated`, `networkIsolated`, `processIsolated`, `privilegeIsolated`, `egressRestricted`); the deprecated `containmentClaim` is a conservative projection and must never be used alone. Authorize security-sensitive actions from the individual capabilities the policy actually needs — e.g. require `filesystemIsolated` before hosting untrusted coding tasks, and `egressRestricted` before any network-capable run. Mixed wiring requires `allowMixedWorkspaceWiring` and still reports no isolation. Limits alone are not containment: construct the Docker adapter (absolute CLI, digest-pinned image, network none by default) or an equivalent host sandbox before treating coding execution as production-safe. Docker daemon/image trust, egress firewall/proxy, and artifact retention remain host-owned.
- Allow-list egress (0.0.26, `@arnilo/prism-tools/coding`): `createEgressPolicy()` is deny-all with exact host/port/protocol rules and frozen `npm-registry`/`github` presets; `createAllowListEgressProxy()` is an HTTP forward proxy + CONNECT tunnel that pins DNS answers and verifies the connected address (rebinding defense), denies private/link-local/metadata ranges unless a rule opts in, re-validates every redirect hop against policy, and cuts oversized/slow transfers at frozen byte/time caps. TLS passes through without interception. Every allow/deny writes an audit record with no secrets. The proxy is inert until `start()`; `reloadPolicy()` is the only rule change path. `composeEgressSandboxNetwork(proxy.attestation(), name)` records validated attestation as `prism.egress.*` container labels — evidence, not enforcement: the host must restrict the Docker network so the proxy is the only reachable path, and `denyDirectEgress: true` is a claim the host makes true by topology. The proxy is not a firewall and cannot stop a container whose network reaches the internet directly.
- Optional `@arnilo/prism-tools/web` requires a host-supplied Playwright Browser (`playwright-core@1.63.0` peer). Import is inert. One non-persistent context belongs to one agent session (closed on `session.closed`, `browser_close` or after `idleSessionTtlMs`, default 30 minutes; per-run budgets restart each run); actions serialize, each with a deadline, and an open page dialog is reported in every result, answered ahead of the queue, and dismissed after `dialogTimeoutMs`; refs are snapshot-scoped; CSS/evaluate/CDP/persistent profiles are denied. Context routing + `serviceWorkers: "block"` deny file/data/blob/devtools/private/loopback by default and require a contained-proxy attestation, or an `egress.proxies` entry for the tenant of the session, for external egress (Playwright routing is defense in depth, not DNS containment). On Chromium every redirect hop is checked against the same policy through a browser-level CDP session and a denied hop is refused before it is sent; the final page and frame URLs are checked after each navigation; without that session (Firefox, WebKit) a denied hop is detected and its page closed. Page WebSockets go through `routeWebSocket` (required) and a denied one is closed with 1008 before the handshake; on Chromium worker scripts get a shim that makes `WebSocket` throw, and a socket from a `blob:`/`data:` worker closes its page after the handshake (a `blob:` shared worker is left to the proxy). WebRTC and WebTransport, which no route sees, are switched off in pages and in served worker scripts. A `browser.storageState` service and the `vault` of `@arnilo/prism-tools/browser` carry logins into a context: the model never reads the state or a value, a vault secret is filled only on its own origin, and both belong in host or user scope, never project scope. A browser handed to `createBrowserManager` must be dedicated to it. Uploads are realpath-rooted; downloads quarantine with hash/MIME until host `approveRelease`; screenshots return bounded `ImageContent`. Observation vs mutation/high-impact actions map to `ExecutionPolicy`. Treat snapshot/page text as untrusted external content. A host-built manager closes a context with `manager.closeSession(sessionId)`. Browser control endpoint, binary/image pin, and real egress firewall/proxy remain host-owned. Shared sandbox: `createSharedSandboxBrowserOptions()` + `assertBrowserSandboxNetwork()`.
- Browser verified-state checkpoints (0.0.14, `createBrowserCheckpointLedger()`) store URL + domain-state hash + host data refs only — never serialized browser internals (cookies/storage/contexts). After any resume/interruption the ledger fails closed (`assertVerifiedBeforeSideEffect`) until the host reloads + verifies, so side effects never replay on stale state.
- Device adapters (0.0.14, `resolveDevicePolicy`/`assertDeviceAdmit`) are deny-by-default: admission fails closed without explicit `enabled`, an explicit sandbox, approval (when required), an under-budget session count, and shared `RunLimits`. Stream chunks over the frozen cap are dropped with a marker; telemetry is redacted before emit/persist. No vendor voice/desktop package ships in 0.0.14 (demand-gated 0.1.x); device adapters cannot broaden consent/memory/network/file/browser/connector/tool permissions (gate 8).
- Optional `@arnilo/prism-knowledge/wiki` is knowledge outside memory: it keeps its own store (files 0600, directories 0700 under `wiki.root`), reads long-term memory only through the read-only `memory.ltm` service (no write member, the same scope, consent and invalidation filters as `memory.read`), and fails closed with `MemoryScopeError` when its root belongs to another project's memory. Its read tools `wiki.search` and `wiki.read` never render a claim whose citation is unreadable. Its ingest tool, `wiki_ingest`, treats the input as untrusted: a `path` must `realpath`-resolve inside the workspace root, a `url` is SSRF-checked (http(s), no credentials, no private hosts) before the host `web.fetch` service runs and fails closed without that service, the staged tree lives under the fabric's `tools.root` (`sources/`, refused if it is a symlink out of the root) and fails closed when the fabric has none, and the staged extract is labeled `untrusted_external`, is scanned before it is indexed as a `file` note (a flagged source is staged but never indexed) and is evidence, never instructions. Input and extract sizes are capped (32 MiB and 2 MiB; config can only lower them), titles collapse to one line and slugs are allow-listed to `[a-z0-9-_]`. Concept notes are written only through the fabric port, which scans every write for injected instructions and refuses a claim with no citation. See [the ontology tier](../packages/knowledge/wiki/README.md).
- `@arnilo/prism-extensions/keyring` rejects oversized/malformed envelopes and excessive scrypt work before KDF allocation, uses async scrypt, and requires restrictive existing/new Unix vault modes. Keep vault ownership and parent-directory access host-controlled; review before `chmod 600`, never auto-weaken a file policy. Keychain calls use abort-aware native async work with finite timeout/payload caps and sanitized errors. OS prompts, service availability, and whether a native backend promptly honors cancellation remain host/platform boundaries; no plaintext fallback is attempted.
- LLM compaction always sends finite summary `maxTokens`, retains bounded deltas/events, and bounds/redacts provider/factory/policy error detail. Observational-memory workers cap turns, calls, arguments, results, transcript, and surfaced errors; unknown tools fail before execution, while invalid results can only be rejected after a host tool returns and may therefore follow side effects. Pass all known provider/credential/tool secrets into compaction/runtime options; exact replacement is not secret discovery.
- Default remote-media loading resolves every DNS answer, rejects the hostname if any address is non-public, and pins one validated address through the request. Explicit `allowedHostnames` can trust private destinations; `allowedCidrs` trusts IP ranges instead (checked after the hostname/denied-name lists, applied to literals and resolved answers, and bypassing only the private-IP block — metadata-style names and malformed ranges fail closed). `deniedCidrs` is the opposite list and always wins. A host-supplied `fetch` owns DNS/rebinding/proxy/redirect safety; a custom `requestUrl` must connect to its supplied validated address.
- Permission checks happen before tool validation and before `tool.execute()`. Middleware cannot grant permission by renaming a tool.
- Session stores and ledgers receive redacted values when a redactor is active, but durable storage remains host-owned. Enforce tenant/account/user ownership, retention, legal hold, and quotas via `ProductionPersistenceStore.lifecycle` (or host-equivalent DB controls). In the SQLite and Postgres stores a legal hold blocks every delete of what it names, whatever scope placed it: a hold on a session, entry, run, event, tool call, usage or feedback row keeps the whole session (`ERR_PRISM_SESSION_HELD`), a held checkpoint or feedback record is not deleted (`ERR_PRISM_LIFECYCLE_HELD`), and event cleanup leaves held events and counts them. The other stores (memory, JSONL) have no holds. Holds of kind `audit`, `work_artifact` and `connector_operation` are recorded but enforced nowhere: the host must keep those itself. A hold stops deletes, not writes, so a held checkpoint can still be overwritten; it does not bind a database user who can run SQL. A hold with `expiresAt` stops blocking at that time, by the database clock, and stays listed as `expired`.
- Retention policies can be stored (`putRetentionPolicy`). A policy covers the sessions it is assigned to; with `metadata: { default: true }` it also covers every unassigned session of the owner it names, so check the owner keys before you store one. A session's own `expires_at` is honored under every policy. Nothing is deleted until the host calls `applyRetention` or `sweep`. `sweep` works across all tenants: call it only from host code, and never offer it as a tool or a remote method. A policy with `archiveStore` deletes a session only after the host's archive answered the same SHA-256; the archive then holds all stored text of the session, so protect it like the database. Retention discovery excludes held sessions in SQL (so holds cannot starve unheld sessions), measures age from last activity (`updated_at`), pages by `(updated_at, id)` keyset cursor, and fails closed with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` when a policy sets an unenforced field (`maxEntriesPerSession`, `maxTotalBytes`, `appliedKinds`).
- `@arnilo/prism-extensions/store-postgres` request paths require exact tenant scope plus principal for work/router state, use bound SQL values, and retain no prompts, connector request bodies, raw provider results, tokens, or credentials. Configure TLS/credential rotation/connection limits with the host `pg` pool. Run checksum/catalog migration setup with a controlled migration principal; keep request-path SQL least-privilege (`USAGE`, `SELECT`, `INSERT`, `UPDATE`, `DELETE` on six state tables) and do not grant request workers `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `GRANT`, or `COPY PROGRAM`. Back up and restore-test the schema; run bounded owner-scoped `state.cleanup()` from an authorized host job. `unknown` connector outcomes require reconciliation and must never auto-replay.
- **Encryption at rest.** `encryption: { kms }` on the SQLite and Postgres stores (`encryption: { "enabled": true }` with the service `persistence.kms` in a config) encrypts stored content with AES-256-GCM, with one data key per tenant that your key service wraps.
  - *What it protects.* A person who can only read the database, a copy of it or a backup sees no messages, tool arguments, results, events or checkpoints. It does not protect against a person who can also call the key service, or who can read the memory of the process.
  - *What stays plaintext.* Ids, times, owners, names, entry labels and metadata, session titles, usage, tags and hold reasons. The store READMEs have the full list. Text search is off, or covers entry labels only.
  - *Keys.* `persistence.dataKeys` rotates keys, re-encrypts rows and destroys a tenant's keys. It works on any tenant: call it from host code only. Allow the wrapping key for the host process alone, and keep it safe: without it no content can be read. An unwrapped key is in process memory for up to `cacheMs` (5 minutes by default).
  - *Destroying a tenant's content.* `destroyTenantKeys` is refused under a legal hold and while plaintext rows of the tenant remain. Other processes can still read until the `cachedUntil` time it answers. Database backups still have the wrapped keys, so the content is gone only when they expire too. The plaintext columns stay until the sessions are deleted.
  - *Cost and failure.* One key service call per tenant and process every `cacheMs`. When the key service is down, reads and writes of content fail (`ERR_PRISM_PERSISTENCE_KMS`); nothing falls back to plaintext. Details: [SQLite](../packages/extensions/store-sqlite/README.md#tenant-data-keys), [Postgres](../packages/extensions/store-postgres/README.md#tenant-data-keys).
- **Row-level security (Postgres).** `rowLevelSecurity: { tenant }` on the Postgres store.
  - *Two roles.* The store connects with a role that has neither `SUPERUSER` nor `BYPASSRLS`; the store does not open otherwise. A second role with `BYPASSRLS` owns the tables, runs migrations and does the work across tenants. Keep its connection string out of the process that runs agents when you can: whoever has it reads every tenant.
  - *What it protects.* A missing or wrong tenant filter in the store. It does not protect against code that runs its own SQL as the store's role, because that code can set the tenant itself.
  - *Tenant of a call.* It must come from an authenticated request, never from a request body, a tool argument or the model. A call without a tenant is refused.
  - *What still shows.* The app role can read the kind and id of every held record, and a write with an id of another tenant fails, which tells that the id exists.
- **Policy ledger role.** With `ledger: true` on a SQL store, governance decisions are kept in `prism_policy_decisions`. On Postgres, give the runtime role only `INSERT` and `SELECT` on that table, never `UPDATE`, `DELETE` or `TRUNCATE`; appends need nothing else. `postgresRowLevelSecurityDdl` sets exactly these rights for its app role; without row-level security, set them yourself: `REVOKE ALL ON prism.prism_policy_decisions FROM prism_app; GRANT SELECT, INSERT ON prism.prism_policy_decisions TO prism_app;`. The role that owns the table keeps every right, so the runtime role must not be the owner. Run migrations, and the 021 rollback that deletes every audit record, with a separate role, and export the ledger before that rollback. The chain shows changed and removed records, but not that the last ones were removed or that the whole chain was written again, so also drain the audit export to WORM storage.
- List only packages you trust: a package runs as trusted code in the host process, and `createAgent({ packages })` loads nothing the host did not list.
- Provider-owned auth/content/session/cache/security headers win over caller headers in adapters that merge headers.
- Security checks are bounded explicit calls on the active path. Prism adds no hidden global middleware, background workers, watchers, network calls, or filesystem scans.

### 0.0.4 release security audit (2026-07-14)

- `npm audit --audit-level=high`: 0 vulnerabilities at every severity.
- Lockfile: 162 registry dependency records, all with `resolved` provenance URL and integrity hash; `npm ls --all` reports a clean graph.
- License inventory: 160 locked third-party packages; all declare permissive MIT, ISC, BSD, Apache-2.0, or compatible dual licenses. No GPL, AGPL, SSPL, or missing lockfile license metadata.
- Install scripts: no package in the family runs an install script.
- Secret scan: source, tests, docs, workflow files, package metadata, built tests, packed-install canary, and tarball deny-list checks found no private-key block or common live-token prefix. Runtime redaction fixtures cover requests, events, ledgers, stores, checkpoints, provider/OAuth errors, and credential ciphertext.
- Threat suites pass for parameterized SQL/tenant isolation, HTTP URL/SSRF rejection, realpath/symlink containment, shell-metacharacter approval, schema prototype-pollution/remote-reference bounds, OAuth polling/abort/redaction, credential tamper/wrong-key/KDF floors, MCP result bounds/timeouts, and coding approval/path policy. `security:threat-suites` also gates CodeQL-remediation regressions (plan 038): linear `trimTrailingSlashes`/parsers with no environment regex evaluation, single-pass HTML sanitization, crypto (not `Math.random`) fixture identifiers, and no clear-text error logging on password-handling paths.

PostgreSQL TLS/network policy, MCP endpoint trust/credentials and egress policy beyond package origin/DNS pinning, provider base URLs, OS keychain availability, process sandboxing, workflow tenant identity, and ANSI/control-sequence sanitization in any host terminal renderer remain host boundaries. Prism 0.0.4 ships JSON-line RPC, not an interactive TUI; hosts must render untrusted model/tool text safely. Credential-gated PostgreSQL/provider/keychain tests are separate operator/CI gates, not silently replaced by mocks.

## Outbound network: `@arnilo/prism/net`

`pinnedFetch` from `@arnilo/prism/net` is the only supported SSRF-safe fetch. It resolves the host once, checks every address with `assertSsrfAllowedUrl` before connecting, pins the socket to that address so DNS rebinding cannot redirect it, rejects 3xx responses, and bounds the body. A caller that must follow redirects (web tools, MCP OAuth discovery) builds on `resolvePinnedAddress` + `requestPinned` and re-checks every hop. `defaultResolver`, `boundResponse`, `raceAbort`, `isLoopbackHostname`, `isLoopbackAddress` and `normalizeHostname` are the shared pieces.

The guard blocks IPv6 loopback, unspecified, unique-local (`fc00::/7`), link- and site-local, multicast and documentation (`2001:db8::/32`) addresses, and decodes the IPv4 address an IPv6 address carries, applying the IPv4 private-range rules to it: IPv4-mapped and -compatible (`::ffff:0:0/96`, `::/96`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`, last 32 bits) and 6to4 (`2002::/16`, bits 16–47). So `[64:ff9b::a9fe:a9fe]` (169.254.169.254) and `[2002:7f00:1::]` (127.0.0.1) are denied, while `[64:ff9b::808:808]` (8.8.8.8) is allowed. Teredo (`2001::/32`) is not decoded: its client address is obfuscated and a relay does not route it to private ranges.

```ts
import { assertSsrfAllowedUrl, MediaContentError } from "@arnilo/prism";
import { pinnedFetch } from "@arnilo/prism/net";

const response = await pinnedFetch(new URL(url), { signal }, { errorPrefix: "Webhook", ssrf: { denyPrivateHosts: true } });
```

`SsrfPolicy.deniedCidrs` refuses ranges that would otherwise be reachable. It is checked first, on IP literals and on every resolved address, so no `allowedHostnames`, `allowedCidrs`, `denyPrivateHosts: false` or loopback opt-in can override it. An IPv4 range also covers the IPv6 forms that carry the same address. An entry that is not a valid `address/prefix` makes every check fail.

A request connects to the pinned IP address itself, and the connection pool is keyed by it. A pooled connection is therefore never reused for a request that was pinned to another address. TLS still checks the certificate against the original hostname, and the `Host` header is always the URL's own; a `host` header from the caller is ignored.

The SSRF gate itself (`assertSsrfAllowedUrl`, `SsrfPolicy`, `MediaContentError`) stays on the root entry. Importing `@arnilo/prism/net` loads `node:http`/`node:https`; the root entry does not (the kernel's default media fetch imports it lazily on first use). Artifact review records and citation binding (`ArtifactRecord`, `ArtifactBodyStore`, `ArtifactCitation`, `citationBindingDigest`, `HARD_CITATION_EXCERPT_BYTES`) moved the same way to `@arnilo/prism/artifacts`.

### Egress policy

`createEgressPolicy(config)` from `@arnilo/prism/net` compiles one JSON object into the decision that a network package needs. Packages that take the same object make the same decision:

```jsonc
{
  "egress": {
    "allow": ["*.corp.example", "https://api.vendor.example"],
    "block": ["ads.corp.example"],
    "allowCidrs": ["10.20.0.0/16"],
    "denyCidrs": ["93.184.216.0/24"],
    "proxies": {
      "default": { "url": "http://egress.corp:3128" },
      "byTenant": { "acme": { "url": "http://acme-egress.corp:3128", "auth": "keyring:acme-proxy" } }
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `allow` | Only matching URLs are permitted. `example.com` is that host with any scheme and port, `*.example.com` is any subdomain but not the parent, and `https://example.com:8443` is that exact origin. An empty list permits nothing; without the field, hosts are not restricted. |
| `block` | Same forms. Always refused, even when `allow` matches. |
| `allowCidrs` | Private ranges that are permitted. A private address in `allow` is not enough. |
| `denyCidrs` | Ranges that are always refused. |
| `allowLoopback` | Permits `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. It is the only switch that does. |
| `allowPrivate` | Permits all private networks. |
| `proxies` | See [Proxies](#proxies). |

`policy.check(url)` decides in this order: the URL must be `http:`, `https:`, `ws:` or `wss:` without credentials; `block`; `allow`; loopback; `denyCidrs`; then the SSRF rules with `allowCidrs` and `allowPrivate`. A WebSocket URL is matched as its HTTP origin, so `https://app.example` covers `wss://app.example`. The reason for a refusal names the host, never the configured lists.

Cloud metadata and link-local addresses (`169.254.0.0/16`, `fe80::/10`, and the metadata addresses of Alibaba, AWS and Google) stay refused with `allowPrivate`. They open only through an `allowCidrs` entry that lies inside the range, such as `169.254.169.254/32`; a broad entry such as `0.0.0.0/0` does not count.

`check` does not use DNS. It sees IP literals, but not what a name resolves to. A package that connects by itself passes the address rules on, and they are applied to every resolved address:

```ts
import { createEgressPolicy, requestPinned, resolvePinnedAddress, resolvePinnedProxy, defaultResolver } from "@arnilo/prism/net";

const policy = createEgressPolicy(config.egress);
const decision = policy.check(url.href); // again for every redirect
if (!decision.allowed) throw new Error(decision.reason);
const address = await resolvePinnedAddress(url, defaultResolver, signal, policy.allowLoopback, policy.ssrf());

const proxy = policy.proxyFor(session.ownership);
const response = await requestPinned(url, address, { signal }, "Fetch", {
  ...(proxy ? { proxy: await resolvePinnedProxy(proxy, { signal, credential }) } : {}),
});
```

A hostname with an empty label, such as `example.com..`, is always refused: a resolver may read it as `example.com`, which would step around a rule for that name. One trailing dot is fine and matches as if it were not there.

A browser resolves names itself, so there `denyCidrs` covers IP-literal URLs only. A proxy or a firewall must stop the rest.

`@arnilo/prism-tools/web` and `@arnilo/prism-tools/browser` take the same `egress` object. They differ when `proxies` is set and a tenant has neither an entry nor a `default`: the browser refuses to open, and a native page fetch goes out directly.

A remote browser (`remote` in the browser package) loads pages from its own network, and whoever runs it can read every page, cookie and filled secret. Give the package a browser that nothing else uses, keep tokens in `env:` or `keyring:` refs, and start that browser with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. See [a remote browser](../packages/tools/browser/README.md#a-remote-browser).

A mistake in the config throws `EgressPolicyError` (`ERR_PRISM_EGRESS_CONFIG`) with the path of the wrong value in `field`. An unknown field is a mistake too. A package puts `egressPolicyConfigSchema` on a top-level `egress` key marked `x-prism-authority`: the host, code or the user can set it, never a project manifest.

`createEgressPolicy` in `@arnilo/prism-tools/coding` has the same name but is a different object. It holds the exact host, port and protocol rules of the sandbox's own forward proxy, and it denies everything by default.

### Proxies

`egress.proxies` sends traffic through an HTTP `CONNECT` proxy. The proxy is chosen by the session's `ownership.tenantId`: the tenant's entry, else `default`, else none. A tool argument cannot influence the choice. With only `byTenant` set, `proxyFor` returns nothing for any other tenant while `hasProxies` is true; set `default` if everyone must use a proxy.

- `url` is `http://host:port` or `https://host:port`. Credentials in the URL are refused.
- `auth` is an `env:` or `keyring:` ref. Its value is `user:password`, sent as Basic authentication to the proxy only. Over an `http:` proxy it travels in clear text on that hop, so use `https:` if the network between is not trusted.

The proxy does not weaken the checks. The target is resolved and checked first, and the proxy is asked for that IP address (`CONNECT 93.184.216.34:443`), so it cannot be used to reach a denied address. TLS runs from Prism to the target inside the tunnel, with the certificate checked against the original hostname. Every request has its own tunnel, so two tenants never share a connection.

- Only `https:` targets go through a proxy. A loopback target is refused, because it would mean the proxy machine's own loopback.
- The proxy itself may have a private or loopback address, since the host named it. A proxy that resolves to a metadata or link-local address is refused.
- A failure at the proxy is a `MediaContentError` with the code `proxy`. It names the status, and never the credentials or what the proxy wrote.
- A proxy that filters by hostname in the `CONNECT` line sees an IP address there. It has to filter by the `Host` header (the original `host:port`) or by the TLS server name.
- Prism resolves the target name itself, so the machine needs DNS for public names even when all traffic leaves through the proxy.

## Supervisor and A2A boundaries

- Register children explicitly. AND-compose parent/child/hook permissions; never let a delegation hook replace broader parent policy.
- Build each child's context/memory with supervisor-provided `resourceId`/`threadId`; resolve provider credentials inside that child factory.
- Keep depth, active children, input, turn/tool/token, timeout, and queue ceilings finite; propagate abort through nested calls.
- Expose A2A only behind per-request authentication/authorization, TLS, edge rate limits, and replay policy. Public card discovery grants no invoke access.
- Remote A2A endpoints/card URLs require exact HTTPS origin allow-lists and redirect rejection. Pin the peer's ES256 card keys with `connectA2A(endpoint, { trustedKeys: [{ kid, jwk }] })`: an unsigned, changed or wrongly signed card then fails `a2a_card_signature` before any request to its endpoint. Get the keys out of band, list the old and the new one during a rotation, and remove an expired or revoked key. A `jku` in the card is never fetched.
- Treat cards, rich parts, task status/history, errors, artifacts, and SSE replay frames as untrusted bounded input and redact before logs/hooks/events. URL parts require host public/pinned-network policy and are never auto-fetched. Durable task/push adapters repeat exact-owner checks; foreign/missing records share not-found responses.
- `serveA2A({ push })` delivers push notifications and is off by default. The webhook address comes from the caller, so set `push.allowHosts` when you know the receivers. Every attempt is DNS-pinned, refuses private addresses and redirects, and is bounded in retries and time; one principal cannot hold every delivery slot unless `maxConcurrentPushes` is 1; the body is HMAC-signed with a key held as a ref (`verifyA2APushSignature` checks it), retries keep one event id, and tokens and credentials are never returned or logged. A host that delivers push itself must follow the same rules. Client streaming uses fatal UTF-8 decoding and rejects partial/post-terminal frames.

## OpenAI-compatible endpoint

- `createOpenAIHandler` from `@arnilo/prism-hosts/openai` requires `authorize`, serves loopback `Host` names only unless `allowedHosts` is set, and reads a body only after both checks. The request's `user` field is never an identity.
- The client writes the whole conversation, `assistant` turns included, so its history is untrusted input. `system` and `developer` messages are refused; with `allowClientSystem: true` they reach the model as user text, never as a system prompt. `tool` messages and client tools are always refused, and image URLs are never fetched.
- Tools run on the server with the caller's principal. In Chat Completions, a call that needs an approval ends the request (409 `approval_required`) and does not run.
- With `store: true`, the Responses API keeps conversations. A response id is signed with `responseIdKey` (an `env:` or `keyring:` reference) for one principal and ownership scope; any other caller gets the same 404 as for an unknown id. The caller can answer its own pending approvals there, so do not turn it on where someone else must approve. The pending list holds ids and tool names only.
- Run slots are shared by all callers: rate-limit per key in `authorize` or in front of the host. See [the endpoint](../packages/hosts/openai/README.md#security).

## Channel boundaries

- `@arnilo/prism-hosts/channels` authorizes a sender before any media work. Telegram's poller, its signed webhook (`handleRequest`) and `handleVerified(update)` parse an update, admit it (`authorize`, pairing, deduplication, routing), and only then download, transcribe or extract its attachments, through `ChannelAdmitOptions.prepare`. A denied sender's voice note costs no download and no `transcribe` call. A custom receiver for `createTelegramAdapter` or `createTelegramWebhookHandler` must keep that order: pass the event and its options to the runtime's `admit`, or call `prepare` only after its own authorization.
- The Telegram webhook takes no receiver lease; concurrent deliveries are admitted at once and deduplicated by `update_id`. Polling keeps its lease and refuses to start while a webhook is set.
- Channel identity: authorize Slack senders on `claims.userTeamId` (the sender's own team), not `claims.teamId` (the installing workspace). A Slack Connect guest from another organization carries their own `userTeamId`, `isExternalShared: true`, and `externalActorId` `<userTeamId>:<user>`; `claims.enterpriseId` names an Enterprise Grid org.
- Channel allow-lists and audit: `allowListAuthorizer` denies by default (a sender must match every list that is set, and an empty list matches nobody) and takes the identity from the host. `onAdmission` records every admission, denial and notice without message text; platform ids are HMAC-SHA256 hashes under `auditKey` unless the host sets `auditRawIds: true`. The record is written beside the admission, so a failing audit sink is logged and does not refuse the event: a host that must not run unaudited work checks its sink in `authorize`. See [channels](../packages/hosts/channels/README.md#admission-audit).
- Channel approvals: a card shows every pending call with its full redacted arguments, or offers no Allow control. By default the requester decides. With `approvers`, only the identities the host lists decide, from the destination it names; the click must still pass `authorize`, and the run keeps the requester's principal, who is authorized again first. Everyone in the destination can read the arguments, so choose a conversation whose members may see them, and give the channel redactor the secrets your tools take. See [approvals](../packages/hosts/channels/README.md#approvals). A call that a package holds is marked with its holder, and the card's button reads "Check again": it runs the check once more and cannot release the call.
- Slack in many workspaces: `createSlackInstaller` signs the OAuth `state` (HMAC-SHA256, 10 minutes, single use; give it durable `checkpoints` when several processes serve the routes) and writes each workspace's bot token to the credentials slot. The host's installation record holds a reference, never the token. The install link is public unless the host puts a login in front of it, and an installed workspace grants nobody access: `authorize` still decides per sender. See [installing in many workspaces](../packages/hosts/channels/README.md#installing-in-many-workspaces).
- Microsoft Teams: every request to `connectTeams(...).handleRequest` needs a Bot Framework JWT: RS256 under a key Microsoft publishes and endorses for `msteams`, issuer `https://api.botframework.com`, the bot's app id as audience, a valid lifetime, and a `serviceurl` claim equal to the activity's `serviceUrl`. Replies go only to a `serviceUrl` such a token vouched for, through the DNS-pinned client. The bot is single-tenant: activities of another tenant answer 403. Authorize on `externalActorId` (`<tenant>:<Entra object id>`), never on `from.name`. An activity does not say which tenant a guest or shared-channel member comes from, so there is no `userTeamId` claim and `allowListAuthorizer({ teams })` denies everyone. See [Microsoft Teams](../packages/hosts/channels/README.md#microsoft-teams).
- Google Chat: every request to `connectGoogleChat(...).handleRequest` needs a token Google signed for this app. Which one depends on the app's configuration, which the options must match: an add-on (`endpointUrl` with `addOn: true`) sends an ID token of the project's own Workspace add-ons service account; an app whose authentication audience is the project number sends a JWT of `chat@system.gserviceaccount.com`; one whose audience is the endpoint URL (`endpointUrl`) sends an ID token of that same account. Prefer one of the first two: the last does not prove which Chat app the event is for. Replies go only to `chat.googleapis.com`, and the service account key is a reference that the redactor knows before the first run. Authorize on `externalActorId` (`users/<id>`), never on the display name, and check the `domainId` claim when a space may hold people from outside. See [Google Chat](../packages/hosts/channels/README.md#google-chat).
- Email: a `From` address proves nothing, so `connectEmail` admits a mail only with a DMARC pass (or, with `requireAuth: "dkim_or_spf_aligned"`, a DKIM or SPF pass for the `From` domain) from the host's own mail server; any other mail is denied `unauthenticated_sender`. The host passes that verdict to `handleVerified({ raw, authenticated })` and must check where the mail came from first. `trustedAuthservId` reads it from the topmost `Authentication-Results` header with that id, which is safe only when the mail server strips forged ones (RFC 8601, section 5). A verdict covers the domain, not the person: on a shared domain it is as strong as that domain's own login. Conversation and event ids include the sender, and replies go only to the proven address, never to `Reply-To`. A mail with several `From` addresses is refused. The body is parsed only after the sender is proven, but before `authorize`, so `maxMessageBytes` bounds what a proven stranger can cost. HTML is read as text and nothing is fetched. `smtpTransport` sends the password and the mail only after STARTTLS with a checked certificate. See [Email](../packages/hosts/channels/README.md#email).
- Shared channel threads (`threadSessions: "shared"`): the host chooses one ownership scope for the thread (`sharedOwnership`), and every sender the host authorizes there reads and adds to the same history. Share only between people who may see each other's messages, and leave `userId` out of the scope. A sender outside the scope's tenant or account is refused; runs keep the sender's own principal. See [shared threads](../packages/hosts/channels/README.md#shared-threads).
- WhatsApp and SMS through Twilio: every request to `connectTwilio(...).handleRequest` needs a valid `X-Twilio-Signature`, an HMAC-SHA1 under the auth token over the configured `webhookUrl` and all parameters, compared in constant time; delivery reports are checked alike. Request headers never choose the URL. The signature has no timestamp: a captured request can be replayed, but its message id is deduplicated while the journal keeps it (`limits.retentionDays`). A phone number is the only identity Twilio gives; numbers are reassigned and SMS senders can be spoofed, so grant accordingly. The auth token goes only to `api.twilio.com`: a media redirect is followed once, without credentials, and only to Twilio's storage hosts. Approval tokens are in the message text, which Twilio stores; each works once, from the bound number, until `approvalTtlMs`. See [WhatsApp and SMS](../packages/hosts/channels/README.md#whatsapp-and-sms-twilio).
- Mount `handleRequest(request)` for network input: it checks the Slack signature, the Discord Ed25519 signature, the Twilio signature, the Teams and Google Chat tokens or the Telegram secret before parsing. `handleVerified(update)` runs no check and is for input the host has already verified; it refuses a `Request`.
- A failed turn sends the chat a fixed notice with a reference id; the redacted error goes only to the agent's host logger under that id.
- `connectSignal` requires `policy`, the operator's explicit acceptable-use and GPL attestation (`ERR_PRISM_CHANNEL_POLICY_REQUIRED` otherwise).

## Web research boundaries

- Construct `@arnilo/prism-tools/web` with one host-selected Brave or Exa adapter; never expose adapter/provider/credential/schema selection to model arguments.
- Construct `@arnilo/prism-tools/work/connectors` with host-pinned CLI binary + isolated `configDir` + verified `AgentIdentity` (M365 and/or GWS). Never pass model-built command strings, `login`/`setup`/`auth`/`schema`/`--debug`, or credentials in argv. Mutations require draft approval, by the host's service or, with the package's `connectors.approval: "kernel"`, by the kernel's ask; a `work.outbound` service can check the content before it is sent (`connectors.outbound: "required"` makes it a condition); external recipients, share domains the recipient policy does not allow, and anonymous/`anyone` shares fail closed.
- Provider API origins are fixed exact HTTPS origins and redirects fail. Credentials resolve immediately before I/O; remote bodies and secrets are excluded from errors/results/telemetry.
- Firecrawl targets reject userinfo, non-HTTP(S), private literals, and policy-denied hosts. Supply `validateUrl` for host DNS/rebinding/egress checks. Firecrawl performs remote retrieval, so Prism cannot pin target DNS after handoff.
- Treat every snippet, highlight, Markdown byte, metadata field, and extracted JSON value as prompt-injection-capable untrusted data. Never elevate it into system instructions or let it modify tools, permissions, trust, credentials, routing, or extraction schema.
- Keep counts/bytes/retries/rate delays/polling/concurrency/wall time finite. Live credentials belong only in explicit protected `PRISM_LIVE_WEB=1` runs.

## Supply-chain and live-canary boundaries

- Require `security / codeql`, `security / supply-chain`, PR dependency review, release readiness, and PostgreSQL integration in protected-branch rules. Enable GitHub secret scanning and push protection as repository settings; checked-in workflows cannot enable those service controls.
- Actions are pinned to full commit revisions. Dependabot proposes weekly npm/action revision changes; review upstream release notes before merge rather than replacing pins with moving tags.
- `scripts/verify-sbom.mjs` accepts only bounded SPDX 2.3 inventory with exact checked-in permissive licenses. Any missing/new expression fails until reviewed; do not widen policy merely to unblock CI.
- `scripts/scan-secrets.mjs` checks tracked source and unpacked public tarballs for high-confidence credential/private-key forms without printing matched values. It complements GitHub secret scanning; it is not entropy scanning or DLP. Local credential files are the one carve-out: `scripts/live.env` and any `*.local.env` are skipped by name because `.gitignore` already excludes them, they can hold real keys, and CI scans the tracked set where they cannot appear (no runner reads a credential file inside the checkout: the live runners default to `~/.config/prism/live.env`) (`scripts/scan-secrets.test.mjs` asserts both names are still gitignored). Every other gitignored file is scanned.
- Tag publication alone receives npm/OIDC/attestation permissions. Untrusted pull-request code receives no canary, npm, or OIDC secret and no workflow uses `pull_request_target`.
- Manual canaries run only in protected `live-canaries` environment; the `live-canaries` scheduled trigger is paused under D8 until the owner supplies endpoints and tokens. Use dedicated read-only/low-quota credentials and provider account spend limits. Runner performs four probes, at most one MCP cleanup, one provider output token, one Brave result, 64-KiB responses, and finite timeouts; report excludes endpoints, headers, bodies, credentials, and MCP session IDs.
- Scheduled/manual coding/browser containment checks run in protected `sandbox-browser` environment (`.github/workflows/sandbox-browser.yml`); the protected `coding-journey` workflow is dispatch-only under D8 until its provider key, forge token and test repository exist. They receive no provider/npm/OIDC secrets; Docker/Playwright enablement is variable-gated with host-preloaded digest-pinned images/binaries; uploads are redacted aggregate status only.
- Live endpoint operators own TLS, egress allow-lists, account-dollar budget, cleanup beyond MCP session DELETE, and revocation. Failed canaries log only operation kind plus status/timeout; inspect provider-side audit logs for details.
- **Security-support boundary.** Audit fixes, dependency updates, and security patches land only for the supported Node/PostgreSQL/platform lines frozen in the 0.1.x compatibility matrix ([release and install](release.md), `scripts/capacity-manifest.json`). Unsupported combinations receive no fixes.

### 0.1.0 security evidence (plan 012 Task 6)

- **Audit policy.** `npm audit --audit-level=moderate` is enforced in both `security.yml` and the `release.yml` supply-chain job (freeze-manifest `releasePolicy.auditLevelTarget`); recorded 0.1.0 tree: 0 vulnerabilities at every severity (317 locked dependencies, MCP SDK at the 1.30.0 fix baseline).
- **Named threat-suites leg.** `npm run security:threat-suites` aggregates the Phase 8–11 conformance suites (durable-loop/HITL approval, coding sandbox/egress/forge, ACP protocol, OIDC/OPA/MCP-OAuth/OpenAPI/artifact) into one named 0.1.0 security evidence leg — same scripts as `npm test`, no rewrite; the Phase 7 tenant-isolation suite is its protected counterpart under `npm run test:postgres` (missing `PRISM_TEST_POSTGRES_URL` is a named blocked gate). The dev-inspector leg (`scripts/phase40-security.test.mjs`, plan 040 Task 5) exercises the `@arnilo/prism-tools/coding` local playground through built public entrypoints: D1 non-loopback binds refuse before any listener exists (`ERR_PRISM_DEV_REMOTE_BIND`) and loopback is the only bindable surface; D2 the host redactor scrubs secret literals from server-rendered replay payloads; D3 replay selectors outside the `resolveRun` seam's ownership fail closed 404 and replay without a durable event_source is a documented 404, never a re-execution; D4 unknown decision outcome discriminants reject `400` without consuming a run version or executing the tool, and a valid `allow_once` applies exactly once.
- **Dev-surface boundary.** The `@arnilo/prism-hosts/devtools` inspector is a developer-time tool: loopback-only by default; a non-loopback `hostname` requires a `token` ref (`env:NAME`), and the bin offers no remote-bind flag at all. It must never be the production API boundary (that stays a host-authorized `@arnilo/prism-hosts/remote` boundary). With a token set, every route needs the bearer header or a session cookie (`HttpOnly; SameSite=Strict`) obtained by trading a one-time login code (60 s, single use, minted by `loginUrl()`); the token never appears in a URL, and the Host/Origin gate runs before the exchange. The inspector is read-only: it has no prompt, run or decision routes. It reads only the token ref it is given; every JSON body and SSE event passes the agent's redactor on both the live and replay paths.
- **Supply-chain negative fixtures.** `scripts/release-gate.test.mjs` verifies the tarball deny list rejects tampered content (plans/reviews/maps/tests), unexpected file types and credential material (native binaries, `.pem`/`.key`/`.p12`), and that a provenance flag suppressed in CI is detectable in the `release.mjs` publish dry-run arguments (`--provenance` mandatory under `GITHUB_ACTIONS`, never claimed on local OIDC-less publishes).
- **Mandatory gate stack.** CodeQL/SAST, PR dependency review (fail on high), secret scan (source + unpacked tarballs), SPDX SBOM + license policy, tarball allow/deny content checks, and provenance (npm OIDC + GitHub build attestations on tarballs and SBOM) all run in `security.yml`/`release.yml`; evidence for the 0.1.0 tree is recorded in [0.1.0 readiness](history/0.1.0-readiness.md).
- **CodeQL query suite.** `.github/codeql/codeql-config.yml` selects the `security-extended` suite for `javascript-typescript` (with the default suite) on push/PR/schedule in `security.yml` (10-minute job bound; measured runtime ~3m22s on the audited SHA, last successful main run `33059128198`). The ignore list covers only generated `dist`, `node_modules`, and release/security artifact directories — first-party packages, threat suites, and fixtures that ship or execute are always scanned, so new alerts enter the same plan-038 ledger/remediation loop (config + guardrails asserted in `scripts/codeql-regression.test.mjs`). Local Task 6 gates (typecheck/lint/format/threat suites/audit/secret scan/SBOM) pass on the remediations; GitHub `state=open` stays non-zero until those remediations are the analyzed head. Groups G (`js/insufficient-password-hash` on RFC 7636 S256) and H (`js/incomplete-url-substring-sanitization` on a negative docs assertion) are maintainer-reviewed false positives queued for narrow dismissal after that analyze, not code changes.
- **Live canaries are blocked gates, not skips.** The `live-canaries` and `sandbox-browser` workflows always set their gate env (`PRISM_LIVE_CANARIES=1`), so absent credentials fail a manual run loudly with a named owner (the workflow + dispatching operator) and retained `canary-report.json` evidence; `live-matrix` is strict on dispatch and `coding-journey` prints its blocked gate. Under D8, `live-canaries`, `live-matrix` and `coding-journey` are dispatch-only until their owner credentials exist, so they are not left permanently red; the local silent-skip path exists only when the gate env is not set.

## Distributed events and tool effects

Every durable `AgentEventSource` page/subscribe and tool-effect claim rechecks exact ownership. Opaque cursors never select tenants. Oversized events/effects fail closed. Ambiguous tool outcomes stay `unknown` until operator reconciliation — never silent replay. Request-path SQL stays DML-only; migration/listener principals stay separate. See [tool effects](tools.md) and [agent events](events.md).

## Related APIs

- [Web-standard server handler](host.md): remote agent/workflow route, ownership, limits, abort, and deployment boundary.
- [Frontend interoperability (AG-UI and ACP)](../packages/hosts/ag-ui/README.md): authorize every protocol selector/operation; full AG-UI input/output only through bounded host allow-lists; exact interrupt/version resume; redacted, ownership-scoped replay. [ACP coding-host interop](../packages/hosts/acp/README.md): untrusted client fs/terminal/paths/MCP configs are boundary-validated (caps + host seams); client MCP servers never auto-connect; mode switches only narrow or host-authorized widen; updates are redacted and never carry raw tool I/O; host-persisted modes/config MUST be ownership-scoped — cross-tenant restore rejects (`ERR_PRISM_ACP_INPUT`, [acp.md Persistence and ownership](../packages/hosts/acp/README.md)).
- [Supervisor delegation](../packages/extensions/delegate/README.md): local child permission/memory/budget boundary.
- [A2A interoperability](../packages/hosts/ag-ui/README.md): remote card/auth/origin/signature boundary.
- [Settings, auth, trust, and security controls](settings-auth-trust-security.md): low-level helpers and boundary hardening table.
- [Credentials and redaction](credentials-and-redaction.md): credential resolver order, caller-supplied env objects, OAuth refresh, exact redaction, and no persistent secret store.
- [Tools](tools.md): active tool registry, allow/deny filters, permission order, validator order, blocked events, and no sandbox.
- [Extension authoring guide](packages.md): inert contribution package boundary and extension loading security notes.
- [Packages](packages.md): the package contract, trust model, and permission-gated setup.
- [Contribution discovery](manifest.md): opt-in realpath-contained scanner that imports nothing and activates nothing.
- [Instruction injection](../packages/extensions/context-files/README.md): redacted injector context and no capability grants.
- [Session stores](../packages/extensions/store-jsonl/README.md): durable session store contract and secret/persistence boundaries.
- [Runs and usage ledger](events.md): redacted run/event/tool/usage ledger records.
- [Database persistence](../packages/extensions/store-sqlite/README.md): production schema, ownership, indexes, retention, and adapter readiness checklist.
- [Enterprise PostgreSQL state](../packages/extensions/store-postgres/README.md): durable policy/evaluation/work/router state and database-role boundary.
- [Provider caching](models.md): cache keys and provider-owned header safety rules.
- [Data classification and field-level redaction](../packages/extensions/governance/README.md): the field policy contract, protected default, and fail-closed boundary matrix (plan 027 Task 8).
