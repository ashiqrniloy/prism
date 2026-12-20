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

When serving a multi-user agent over `@arnilo/prism-hosts/remote`, `serveAgent` partitions open sessions, `remoteHostUi` prompts, reconnect `deliverPending`, and `agent.event` notifications by the connection's authenticated `Principal` (`kind` + `id`) in $O(1)$ time. That partition isolates sessions open in this process: any wire method targeting another principal's open session id fails closed with `session_not_found`. Sessions in the store (evicted, written before a restart, or by another replica) are isolated by the kernel ownership scope, which `ServeAgentOptions.ownershipFor: (principal) => OwnershipScope` gives and which, when the host gives none, is derived from the principal (`{ userId: principalKeyOf(principal) }`, minus a `userId` the agent's own `ownership` sets). `ownershipFor: () => ({})` shares stored sessions between principals. `serveA2A` derives the same default when `authorize` returns no `ownership` and no `ownershipFor` is set. The scope is threaded into `sessions.open`, `sessions.list` (stripping client-supplied ownership fields), `run`, `sessions.resume`, and pending-decision resume; `ServeAgentOptions.operator: (principal) => boolean` restricts agent-scoped (`sessionId`-less) `hostUi` requests and `agent.event` notifications to operator connections only.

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
- AG-UI fields stay untrusted after schema validation. `input.project` returns host-selected messages/handoffs only; never merge state/tools/context/props into ownership, identity, permissions, provider options, or media policy. Apply Prism media SSRF/MIME bounds before resolution; output projectors are bounded allow-lists; interrupt edits deny rather than mutate persisted calls.
- AG-UI MCP Apps requires negotiated `mcpApps`, exact proxy origin/auth, owned-run context, approval, one bridge, separate-origin sandbox (`allow-scripts allow-same-origin`), and no-wider CSP. Never execute HTML in host origin or retry a UI mutation; Task 4 adds recovery.
- AG-UI A2A requires exact-origin verified client, host-owned task selection/correlation, explicit data/tool/A2UI projection, and reauthorized follow/cancel.
- Protocol hosts share one Host/Origin gate ([`@arnilo/prism-hosts/kit`](../packages/hosts/kit/README.md) `hostOriginGate`). **An empty `allowedHosts` or `allowedOrigins` refuses every request**; before plan 262 an empty list turned the check off. An omitted list keeps each host's loopback default (remote and devtools: the bound loopback `host:port` pairs and origins; `serveMcp({ http })`: a loopback Host on any port). Whenever Host is checked, a request without a `Host` header is refused; a request without `Origin` passes unless the endpoint is browser-only (AG-UI MCP Apps).
- `serveMcp({ http })` signs each approval's `requestState` with `http.requestStateKey`, which is a secret. It is required unless `approvals: "deny"` (`ERR_PRISM_MCP_CONFIG` otherwise). Keep it in an `env:` or `keyring:` ref, at least 32 bytes, and give the same key to every instance behind one endpoint. The state the client holds is signed (HMAC-SHA256), not encrypted. It is time-limited (600 s), bound to the client id, and carries only a keyed tag of the ownership scope, so it holds no secret and no raw principal. A forged, expired or another caller's state is refused; a replayed one finds its suspension consumed. Rotate the key with a restart: follow-ups minted under the old key then fail verification, and their runs stay suspended in the store.
- MCP event streams hold their request slot until they end: they count against `maxConcurrentRequests` (503 beyond it), and they end at `requestTimeoutMs`.
- `@arnilo/prism-hosts/remote` takes run and steer input as a string or `user` messages whose blocks are input media (`text`, `image`, `audio`, `file`, `document`, `video`). A client cannot write `system`, `assistant` or `tool` turns, or thinking, tool-call or tool-result blocks; the server answers `invalid_params` naming the field. A connection initializes once, so a repeated `initialize` cannot rebind host UI or re-run `authorize`.
- Callers do not see internal error text. Remote, A2A and MCP answer an unexpected failure (a store, provider or hook throw, a bug) with fixed text, `Internal error` (MCP HTTP: `MCP request failed`), and a `correlationId`; the original message, error code and cause go to the agent's `host.log` (`HostPort.log`) under the same id. Typed caller errors (`invalid_params`, `session_not_found`, limit and access errors) keep their text; the list is `CALLER_ERROR_CODES` in the kit. A run that fails keeps its redacted, clipped error as the run's outcome.
- Token refs are `env:` or `keyring:` refs; a literal fails. Bearer tokens are compared after hashing both sides, so the token's length does not leak through timing. Request bodies are bounded before they are read (a declared `Content-Length` over the cap is refused unread, and a longer stream is cancelled), devtools' `POST /api/compare` included.
- `@arnilo/prism-hosts/remote` and `@arnilo/prism-hosts/mcp-server` expose no agent, tool, or workflow by default and require a host-supplied `authorize()` for every matched operation. Derive complete tenant/account/user ownership from validated host identity, never request JSON. Workflow active identity and cancellation compare exact ownership; a tenant-only scope intentionally cannot cancel a checkpoint or run carrying account or user identity. `serveMcp({ http })` throws `ERR_PRISM_MCP_AUTHORIZE_REQUIRED` without `authorize`, accepts only a loopback Host header unless `allowedHosts` is set, and serves no agent command as a prompt unless `prompts` names it. Configure exact host/origin allow-lists where needed, wire redaction before execution, retain tool and workflow policy checks, and run the host behind TLS and rate limits. Disconnect abort is the default; persistent reconnect and status belong to durable workflow checkpoints, not an invented in-memory agent result cache. Outbound webhooks target host-registered public HTTPS (or explicitly opted-in loopback HTTP) only, reject private and metadata literals at registration, pin DNS and refuse redirects on every attempt, redact before HMAC signing, and keep the key host-only. Pass a known-secret `SecretRedactor`.
- Coding tools from `@arnilo/prism-tools/coding` accept an optional `ExecutionPolicy` checked inside each tool before side effects; shared policy propagation includes `createReadOnlyTools()`. They enforce finite text-scan/image/edit/write/shell limits, repository list/search depth/entry/match/scan/time caps, structured Git path/ref/message/output/patch/worktree caps, named-check concurrency/output caps, a 600-second default shell wall time, and a 64 MiB default total-output ceiling. Opt-in `createGitTools()` uses argument arrays with hooks/credential prompts/external diff disabled, requires host `commitIdentity` for commits, and never pushes or opens PRs. Successful truncated shell output leaves a host-owned exclusive `0600` temp file; delete `metadata.fullOutputPath` after use. Error/abort/timeout/overflow removes unpublished spills. Custom read/edit/shell/repository backends must honor supplied caps/signals. Use `@arnilo/prism-tools/coding` for path roots, command rules, identity-scoped approval caching, required `workspaceMode` on `createSandboxCodingComposition()` / `createSandboxCodingTools()`, and the optional `createDockerSandbox()` reference adapter. **Host mode is never contained execution** (every isolation capability false). Sandbox mode reports isolation only from validated adapter capability metadata: `composition.capabilities` carries the frozen `SandboxCapabilities` object (`workspaceCoherent`, `filesystemIsolated`, `networkIsolated`, `processIsolated`, `privilegeIsolated`, `egressRestricted`); the deprecated `containmentClaim` is a conservative projection and must never be used alone. Authorize security-sensitive actions from the individual capabilities the policy actually needs — e.g. require `filesystemIsolated` before hosting untrusted coding tasks, and `egressRestricted` before any network-capable run. Mixed wiring requires `allowMixedWorkspaceWiring` and still reports no isolation. Limits alone are not containment: construct the Docker adapter (absolute CLI, digest-pinned image, network none by default) or an equivalent host sandbox before treating coding execution as production-safe. Docker daemon/image trust, egress firewall/proxy, and artifact retention remain host-owned.
- Allow-list egress (0.0.26, `@arnilo/prism-tools/coding`): `createEgressPolicy()` is deny-all with exact host/port/protocol rules and frozen `npm-registry`/`github` presets; `createAllowListEgressProxy()` is an HTTP forward proxy + CONNECT tunnel that pins DNS answers and verifies the connected address (rebinding defense), denies private/link-local/metadata ranges unless a rule opts in, re-validates every redirect hop against policy, and cuts oversized/slow transfers at frozen byte/time caps. TLS passes through without interception. Every allow/deny writes an audit record with no secrets. The proxy is inert until `start()`; `reloadPolicy()` is the only rule change path. `composeEgressSandboxNetwork(proxy.attestation(), name)` records validated attestation as `prism.egress.*` container labels — evidence, not enforcement: the host must restrict the Docker network so the proxy is the only reachable path, and `denyDirectEgress: true` is a claim the host makes true by topology. The proxy is not a firewall and cannot stop a container whose network reaches the internet directly.
- Optional `@arnilo/prism-tools/web` requires a host-supplied Playwright Browser (`playwright-core@1.63.0` peer). Import is inert. One non-persistent context belongs to one agent session (closed on `session.closed`, `browser_close` or after `idleSessionTtlMs`, default 30 minutes; per-run budgets restart each run); actions serialize, each with a deadline, and an open page dialog is reported in every result, answered ahead of the queue, and dismissed after `dialogTimeoutMs`; refs are snapshot-scoped; CSS/evaluate/CDP/persistent profiles are denied. Context routing + `serviceWorkers: "block"` deny file/data/blob/devtools/private/loopback by default and require contained-proxy attestation for external egress (Playwright routing is defense in depth, not DNS containment). On Chromium every redirect hop is checked against the same policy through a browser-level CDP session and a denied hop is refused before it is sent; the final page and frame URLs are checked after each navigation; without that session (Firefox, WebKit) a denied hop is detected and its page closed. Page WebSockets go through `routeWebSocket` (required) and a denied one is closed with 1008 before the handshake; on Chromium worker scripts get a shim that makes `WebSocket` throw, and a socket from a `blob:`/`data:` worker closes its page after the handshake (a `blob:` shared worker is left to the proxy). A browser handed to `createBrowserManager` must be dedicated to it. Uploads are realpath-rooted; downloads quarantine with hash/MIME until host `approveRelease`; screenshots return bounded `ImageContent`. Observation vs mutation/high-impact actions map to `ExecutionPolicy`. Treat snapshot/page text as untrusted external content. A host-built manager closes a context with `manager.closeSession(sessionId)`. Browser control endpoint, binary/image pin, and real egress firewall/proxy remain host-owned. Shared sandbox: `createSharedSandboxBrowserOptions()` + `assertBrowserSandboxNetwork()`.
- Browser verified-state checkpoints (0.0.14, `createBrowserCheckpointLedger()`) store URL + domain-state hash + host data refs only — never serialized browser internals (cookies/storage/contexts). After any resume/interruption the ledger fails closed (`assertVerifiedBeforeSideEffect`) until the host reloads + verifies, so side effects never replay on stale state.
- Device adapters (0.0.14, `resolveDevicePolicy`/`assertDeviceAdmit`) are deny-by-default: admission fails closed without explicit `enabled`, an explicit sandbox, approval (when required), an under-budget session count, and shared `RunLimits`. Stream chunks over the frozen cap are dropped with a marker; telemetry is redacted before emit/persist. No vendor voice/desktop package ships in 0.0.14 (demand-gated 0.1.x); device adapters cannot broaden consent/memory/network/file/browser/connector/tool permissions (gate 8).
- Optional `@arnilo/prism-knowledge/wiki` is knowledge outside memory: it keeps its own store (files 0600, directories 0700 under `wiki.root`), reads long-term memory only through the read-only `memory.ltm` service (no write member, the same scope, consent and invalidation filters as `memory.read`), and fails closed with `MemoryScopeError` when its root belongs to another project's memory. Its read tools `wiki.search` and `wiki.read` never render a claim whose citation is unreadable. Its ingest tool, `wiki_ingest`, treats the input as untrusted: a `path` must `realpath`-resolve inside the workspace root, a `url` is SSRF-checked (http(s), no credentials, no private hosts) before the host `web.fetch` service runs and fails closed without that service, the staged tree lives under the fabric's `tools.root` (`sources/`, refused if it is a symlink out of the root) and fails closed when the fabric has none, and the staged extract is labeled `untrusted_external`, is scanned before it is indexed as a `file` note (a flagged source is staged but never indexed) and is evidence, never instructions. Input and extract sizes are capped (32 MiB and 2 MiB; config can only lower them), titles collapse to one line and slugs are allow-listed to `[a-z0-9-_]`. Concept notes are written only through the fabric port, which scans every write for injected instructions and refuses a claim with no citation. See [the ontology tier](../packages/knowledge/wiki/README.md).
- `@arnilo/prism-extensions/keyring` rejects oversized/malformed envelopes and excessive scrypt work before KDF allocation, uses async scrypt, and requires restrictive existing/new Unix vault modes. Keep vault ownership and parent-directory access host-controlled; review before `chmod 600`, never auto-weaken a file policy. Keychain calls use abort-aware native async work with finite timeout/payload caps and sanitized errors. OS prompts, service availability, and whether a native backend promptly honors cancellation remain host/platform boundaries; no plaintext fallback is attempted.
- LLM compaction always sends finite summary `maxTokens`, retains bounded deltas/events, and bounds/redacts provider/factory/policy error detail. Observational-memory workers cap turns, calls, arguments, results, transcript, and surfaced errors; unknown tools fail before execution, while invalid results can only be rejected after a host tool returns and may therefore follow side effects. Pass all known provider/credential/tool secrets into compaction/runtime options; exact replacement is not secret discovery.
- Default remote-media loading resolves every DNS answer, rejects the hostname if any address is non-public, and pins one validated address through the request. Explicit `allowedHostnames` can trust private destinations; `allowedCidrs` trusts IP ranges instead (checked after the hostname/denied-name lists, applied to literals and resolved answers, and bypassing only the private-IP block — metadata-style names and malformed ranges fail closed). A host-supplied `fetch` owns DNS/rebinding/proxy/redirect safety; a custom `requestUrl` must connect to its supplied validated address.
- Permission checks happen before tool validation and before `tool.execute()`. Middleware cannot grant permission by renaming a tool.
- Session stores and ledgers receive redacted values when a redactor is active, but durable storage remains host-owned. Enforce tenant/account/user ownership, retention, legal hold, and quotas via `ProductionPersistenceStore.lifecycle` (or host-equivalent DB controls). Hold always blocks delete; retention discovery excludes held sessions in SQL (so holds cannot starve unheld sessions), measures age from last activity (`updated_at`), pages by `(updated_at, id)` keyset cursor, and fails closed with `ERR_PRISM_LIFECYCLE_POLICY_UNSUPPORTED` when a policy sets an unenforced field (`maxEntriesPerSession`, `maxTotalBytes`, `archiveStore`, `appliedKinds`).
- `@arnilo/prism-extensions/store-postgres` request paths require exact tenant scope plus principal for work/router state, use bound SQL values, and retain no prompts, connector request bodies, raw provider results, tokens, or credentials. Configure TLS/credential rotation/connection limits with the host `pg` pool. Run checksum/catalog migration setup with a controlled migration principal; keep request-path SQL least-privilege (`USAGE`, `SELECT`, `INSERT`, `UPDATE`, `DELETE` on six state tables) and do not grant request workers `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `GRANT`, or `COPY PROGRAM`. Back up and restore-test the schema; run bounded owner-scoped `state.cleanup()` from an authorized host job. `unknown` connector outcomes require reconciliation and must never auto-replay.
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

The SSRF gate itself (`assertSsrfAllowedUrl`, `SsrfPolicy`, `MediaContentError`) stays on the root entry. Importing `@arnilo/prism/net` loads `node:http`/`node:https`; the root entry does not (the kernel's default media fetch imports it lazily on first use). Artifact review records and citation binding (`ArtifactRecord`, `ArtifactBodyStore`, `ArtifactCitation`, `citationBindingDigest`, `HARD_CITATION_EXCERPT_BYTES`) moved the same way to `@arnilo/prism/artifacts`.

## Supervisor and A2A boundaries

- Register children explicitly. AND-compose parent/child/hook permissions; never let a delegation hook replace broader parent policy.
- Build each child's context/memory with supervisor-provided `resourceId`/`threadId`; resolve provider credentials inside that child factory.
- Keep depth, active children, input, turn/tool/token, timeout, and queue ceilings finite; propagate abort through nested calls.
- Expose A2A only behind per-request authentication/authorization, TLS, edge rate limits, and replay policy. Public card discovery grants no invoke access.
- Remote A2A endpoints/card URLs require exact HTTPS origin allow-lists and redirect rejection. Pin ES256 card keys/expiry; never auto-fetch untrusted `jku`.
- Treat cards, rich parts, task status/history, errors, artifacts, and SSE replay frames as untrusted bounded input and redact before logs/hooks/events. URL parts require host public/pinned-network policy and are never auto-fetched. Durable task/push adapters repeat exact-owner checks; foreign/missing records share not-found responses.
- Push delivery remains host-owned: validate every attempt/redirect against SSRF/rebinding policy, cap retries/time/output, authenticate webhook payloads, deduplicate event IDs, and keep token/auth credentials out of configs returned over A2A. Client streaming uses fatal UTF-8 decoding and rejects partial/post-terminal frames.

## Channel boundaries

- `@arnilo/prism-hosts/channels` authorizes a sender before any media work. Telegram's poller, its signed webhook (`handleRequest`) and `handleVerified(update)` parse an update, admit it (`authorize`, pairing, deduplication, routing), and only then download, transcribe or extract its attachments, through `ChannelAdmitOptions.prepare`. A denied sender's voice note costs no download and no `transcribe` call. A custom receiver for `createTelegramAdapter` or `createTelegramWebhookHandler` must keep that order: pass the event and its options to the runtime's `admit`, or call `prepare` only after its own authorization.
- The Telegram webhook takes no receiver lease; concurrent deliveries are admitted at once and deduplicated by `update_id`. Polling keeps its lease and refuses to start while a webhook is set.
- Channel identity: authorize Slack senders on `claims.userTeamId` (the sender's own team), not `claims.teamId` (the installing workspace). A Slack Connect guest from another organization carries their own `userTeamId`, `isExternalShared: true`, and `externalActorId` `<userTeamId>:<user>`; `claims.enterpriseId` names an Enterprise Grid org.
- Mount `handleRequest(request)` for network input: it checks the Slack signature, the Discord Ed25519 signature or the Telegram secret before parsing. `handleVerified(update)` runs no check and is for input the host has already verified; it refuses a `Request`.
- A failed turn sends the chat a fixed notice with a reference id; the redacted error goes only to the agent's host logger under that id.
- `connectSignal` requires `policy`, the operator's explicit acceptable-use and GPL attestation (`ERR_PRISM_CHANNEL_POLICY_REQUIRED` otherwise).

## Web research boundaries

- Construct `@arnilo/prism-tools/web` with one host-selected Brave or Exa adapter; never expose adapter/provider/credential/schema selection to model arguments.
- Construct `@arnilo/prism-tools/work/connectors` with host-pinned CLI binary + isolated `configDir` + verified `AgentIdentity` (M365 and/or GWS). Never pass model-built command strings, `login`/`setup`/`auth`/`schema`/`--debug`, or credentials in argv. Mutations require draft approval; external recipients and anonymous/`anyone` shares fail closed.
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
- Scheduled/manual canaries run only in protected `live-canaries` environment. Use dedicated read-only/low-quota credentials and provider account spend limits. Runner performs four probes, at most one MCP cleanup, one provider output token, one Brave result, 64-KiB responses, and finite timeouts; report excludes endpoints, headers, bodies, credentials, and MCP session IDs.
- Scheduled/manual coding/browser containment checks run in protected `sandbox-browser` environment (`.github/workflows/sandbox-browser.yml`). They receive no provider/npm/OIDC secrets; Docker/Playwright enablement is variable-gated with host-preloaded digest-pinned images/binaries; uploads are redacted aggregate status only.
- Live endpoint operators own TLS, egress allow-lists, account-dollar budget, cleanup beyond MCP session DELETE, and revocation. Failed canaries log only operation kind plus status/timeout; inspect provider-side audit logs for details.
- **Security-support boundary.** Audit fixes, dependency updates, and security patches land only for the supported Node/PostgreSQL/platform lines frozen in the 0.1.x compatibility matrix ([release and install](release.md), `scripts/phase12-freeze-manifest.json`). Unsupported combinations receive no fixes.

### 0.1.0 security evidence (plan 012 Task 6)

- **Audit policy.** `npm audit --audit-level=moderate` is enforced in both `security.yml` and the `release.yml` supply-chain job (freeze-manifest `releasePolicy.auditLevelTarget`); recorded 0.1.0 tree: 0 vulnerabilities at every severity (317 locked dependencies, MCP SDK at the 1.30.0 fix baseline).
- **Named threat-suites leg.** `npm run security:threat-suites` aggregates the Phase 8–11 conformance suites (durable-loop/HITL approval, coding sandbox/egress/forge, ACP protocol, OIDC/OPA/MCP-OAuth/OpenAPI/artifact) into one named 0.1.0 security evidence leg — same scripts as `npm test`, no rewrite; the Phase 7 tenant-isolation suite is its protected counterpart under `npm run test:postgres` (missing `PRISM_TEST_POSTGRES_URL` is a named blocked gate). The dev-inspector leg (`scripts/phase40-security.test.mjs`, plan 040 Task 5) exercises the `@arnilo/prism-tools/coding` local playground through built public entrypoints: D1 non-loopback binds refuse before any listener exists (`ERR_PRISM_DEV_REMOTE_BIND`) and loopback is the only bindable surface; D2 the host redactor scrubs secret literals from server-rendered replay payloads; D3 replay selectors outside the `resolveRun` seam's ownership fail closed 404 and replay without a durable event_source is a documented 404, never a re-execution; D4 unknown decision outcome discriminants reject `400` without consuming a run version or executing the tool, and a valid `allow_once` applies exactly once.
- **Dev-surface boundary.** The `@arnilo/prism-hosts/devtools` inspector is a developer-time tool: loopback-only by default; a non-loopback `hostname` requires a `token` ref (`env:NAME`), and the bin offers no remote-bind flag at all. It must never be the production API boundary (that stays a host-authorized `@arnilo/prism-hosts/remote` boundary). With a token set, every route needs the bearer header or a session cookie (`HttpOnly; SameSite=Strict`) obtained by trading a one-time login code (60 s, single use, minted by `loginUrl()`); the token never appears in a URL, and the Host/Origin gate runs before the exchange. The inspector is read-only: it has no prompt, run or decision routes. It reads only the token ref it is given; every JSON body and SSE event passes the agent's redactor on both the live and replay paths.
- **Supply-chain negative fixtures.** `scripts/release-gate.test.mjs` verifies the tarball deny list rejects tampered content (plans/reviews/maps/tests), unexpected file types and credential material (native binaries, `.pem`/`.key`/`.p12`), and that a provenance flag suppressed in CI is detectable in the `release.mjs` publish dry-run arguments (`--provenance` mandatory under `GITHUB_ACTIONS`, never claimed on local OIDC-less publishes).
- **Mandatory gate stack.** CodeQL/SAST, PR dependency review (fail on high), secret scan (source + unpacked tarballs), SPDX SBOM + license policy, tarball allow/deny content checks, and provenance (npm OIDC + GitHub build attestations on tarballs and SBOM) all run in `security.yml`/`release.yml`; evidence for the 0.1.0 tree is recorded in [0.1.0 readiness](history/0.1.0-readiness.md).
- **CodeQL query suite.** `.github/codeql/codeql-config.yml` selects the `security-extended` suite for `javascript-typescript` (with the default suite) on push/PR/schedule in `security.yml` (10-minute job bound; measured runtime ~3m22s on the audited SHA, last successful main run `33059128198`). The ignore list covers only generated `dist`, `node_modules`, and release/security artifact directories — first-party packages, threat suites, and fixtures that ship or execute are always scanned, so new alerts enter the same plan-038 ledger/remediation loop (config + guardrails asserted in `scripts/phase38-codeql-regression.test.mjs`). Local Task 6 gates (typecheck/lint/format/threat suites/audit/secret scan/SBOM) pass on the remediations; GitHub `state=open` stays non-zero until those remediations are the analyzed head. Groups G (`js/insufficient-password-hash` on RFC 7636 S256) and H (`js/incomplete-url-substring-sanitization` on a negative docs assertion) are maintainer-reviewed false positives queued for narrow dismissal after that analyze, not code changes.
- **Live canaries are blocked gates, not skips.** The `live-canaries` and `sandbox-browser` workflows always set their gate env (`PRISM_LIVE_CANARIES=1`), so absent credentials fail the job loudly with a named owner (the workflow + dispatching operator) and retained `canary-report.json` evidence; the local silent-skip path exists only when the gate env is not set.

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
