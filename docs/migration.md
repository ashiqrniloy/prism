# Migration guide

## 0.16.0 → 0.16.1

Additive patch: nothing to change. Upgrade `@arnilo/prism`, `@arnilo/prism-hosts` and `@arnilo/prism-memory-system` to `0.16.1`; AI, extensions and tools stay at `0.16.0`, and knowledge at `0.16.0-experimental.0`. Peers stay `^0.16.0` and the API level stays 3. A session with no linked sessions and no recorded events behaves exactly as in 0.16.0. The new memory-system surface is opt-in: see [Linked sessions](../packages/memory/system/README.md#linked-sessions).

## 0.15.x → 0.16.0

Upgrade the kernel, hosts, AI, extensions, tools and memory-system together to `0.16.0`. If you use knowledge, pin it to `0.16.0-experimental.0` from the `experimental` dist-tag. Third-party packages that support this kernel should peer `@arnilo/prism` at `^0.16.0`. These are the release candidate versions. Publication is pending.

### Package definitions and host lifecycle

- **Kernel API level advances to 3 (`KERNEL_API_LEVEL = 3`).** The kernel removes `isPathInsideReal` (replaced by `resolveContainedPath`) and advances `KERNEL_API_LEVEL` / `SUPPORTED_API_LEVELS` from `2` to `3`. A package declaring `requires: { api: 2 }` fails to load with `PackageLoadError` code `kernel_api` before `setup` runs. All first-party packages, templates, examples, and host-builder snippets now declare `requires: { api: 3 }`. Before updating `requires: { api: 3 }` in third-party packages, check the removed exports and signature changes below:
  - `@arnilo/prism`: `isPathInsideReal` removed — call `resolveContainedPath(target, { roots: [root] })` and act on its returned `path` (lexical `isPathInside` remains). `Session` now extends `AsyncDisposable` (`[Symbol.asyncDispose]()`).
  - `@arnilo/prism/driver-kit`: `GitExcludeFs` replaces `writeFile` with `open`/`rename`/`rm`, `MaterializeFs` adds `realpath`/`open`/`rename`, and `ProfileFs` adds `rename`.
  - `@arnilo/prism/manifest`: `ManifestTrustRequest` now requires `digest` and `slots`, and expands `packages` to `ManifestTrustPackage[]`.
  - `@arnilo/prism/provider-kit`: `anthropicMessagesEvents(body, options?)` drops the legacy bare `AbortSignal` second argument (pass `{ signal }`), and `serializeOpenAIChatMessage(message, options?, model?)` drops legacy `ModelCapabilities`/`boolean` forms.
  - `@arnilo/prism-tools/coding`: `assertPathInsideRoots`, `isPathInside`, and `isPathInsideReal` removed (use kernel `resolveContainedPath` / `isPathInside`); `createAllTools` removed (use `createCodingTools`); `hasShellMetacharacters` and `evaluateCommandRules`'s third `options?: { denyMetacharacters?: boolean }` parameter removed (use `evaluateCommandRules(command, rules)`).
  - `@arnilo/prism-extensions/context-engineering`: `formatFoldedToolResult` removed (use the summary string directly).
  - `@arnilo/prism-extensions/governance`: `governancePackage` (and internal `GovernanceEvaluation`) removed (use default export `governance(config)`).
  - `@arnilo/prism-extensions/hooks-json`: `defaultHookOutputDir` removed; pass an explicit `outputDir: string | SpillDir` to `createContextQueue(limitTokens, outputDir)` or let the package own its private spill directory.

- **`@arnilo/prism-extensions/hooks-json` command hooks get a base environment.** A hook no longer inherits every variable of the host process: it starts from `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR` and `PWD` (on Windows also `SystemRoot`, `windir`, `PATHEXT`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`), plus the `env` refs. A hook that read another parent variable (`GIT_DIR`, `SSH_AUTH_SOCK`, a token) sees nothing now. Name it in host code: `hooksJson({ config, allowCommands, inheritEnv: ["GIT_DIR", "SSH_AUTH_SOCK"] })`, or pass a credential through an explicit `env` ref. `inheritEnv` is a factory option, never hooks-file config. Also: oversized hook context now spills to a private per-agent directory removed on dispose, not `<tmpdir>/hook_outputs`; `defaultHookOutputDir` is gone, and `createContextQueue` needs its `outputDir`. A `hookOutputDir` that is a symlink or group- or world-writable now fails the load. A handler that should fail closed sets `onFailure: "block"`. See [hooks-json](../packages/extensions/hooks-json/README.md#failure-behavior).

### Package activation, authority and trust

A disabled package now skips loading and setup entirely. If the host used `disable: { packages: [name] }` to hide contributions while retaining a service, provider or slot, keep the package enabled and disable the individual contributions by ID. A dependent can now fail with `missing_package` or `missing_service`. Use `agent.inspect()` to check the disabled package status. Packages that read another package's config through `prism.packages.instances()` must declare the `packages` capability. The returned config is a detached snapshot with secret refs.

Move fields marked `x-prism-authority` from the project `.prism/packages.json` to the user manifest or trusted host code. A field left in the project layer fails with `config_scope_denied`, even if the host also supplies it. For example, move a project coding root into the host's package entry:

```ts
// 0.15.x: packages: ["@arnilo/prism-tools/coding"]
// The project manifest supplied config.root.

// 0.16.0: remove config.root from the project manifest.
import coding from "@arnilo/prism-tools/coding";

const packages = [coding({ root: workspaceRoot })];
```

Review each package schema for authority fields, including driver limits, policy rules, trusted MCP servers, credential storage and memory-system `ltm`. Use host code or the user manifest for those fields. Session memory remains available with LTM omitted or set to false.

Installed optional dependencies and optional peers now contribute to package integrity. On an `integrity_mismatch`, compare the installed package and dependency closure with the reviewed versions and artifacts. Once verified, run `prism add <name>@<reviewed-version>` in its original scope, review the capability prompt and run `prism verify` again. Review project trust again against the new digest, package list and slot owners. The `trustProject` callback now receives these fields. `prism config` also requires trust before importing a project-installed package. See [manifest integrity](manifest.md#integrity).

### Sessions and orchestration

Serialize mutations on each session and finish or abort an active run before starting another, forking or compacting. Await `session.close()` or use `await using` so close can settle the active run and background work. A closed session rejects further work. Pass explicit session and principal context from the host when handling events, tools and credentials. On upgrade, drain outstanding work where possible. Test suspended workflows and delegations against a copy of their store before resuming them. Workflow limits now bound checkpoints and histories, and a fatal workflow failure cancels siblings.

### Governance, hooks and work tools

A field policy with `action: "tokenize"` now requires a nonempty host key. Configure `tokenKey: "env:PRISM_GOVERNANCE_TOKEN_KEY"` or a `keyring:` ref in the host or user scope. For direct field-policy helpers, pass the resolved key in the helper options. Missing keys fail closed. **Stored 0.15.x tokens cannot match 0.16.0 tokens.** The new tokens are keyed HMAC-SHA256 values. If you need to rebuild an index for token lookups, regenerate it from authorized original values using the new key. If those values are unavailable, retain the legacy data separately. See [governance](../packages/extensions/governance/README.md).

Change upload tool calls from `{ filePath: "/host/workspace/report.pdf" }` to `{ sandboxPath: "report.pdf" }`, or pass an approved `artifact`. Configure the work filesystem on the host. Direct adapter construction needs its `filesystem` option for drafts backed by a file. Adapters recheck containment and the content hash at execution. Use `rootKind: "remote"` for a container root that exists only in the sandbox, and `"host"` for a root resolved on the host. See [work tools](../packages/tools/work/README.md).

- **`@arnilo/prism-hosts/driver-process` line limits and fail-closed oversize handling.** `ProcessDriverConfig.maxLineBytes` (1,024–67,108,864 bytes) now defaults to **8 MiB** on `json-rpc` (1 MiB on `jsonl-stream`), and both `maxLineBytes` and `maxBufferedFrameBytes` (default 8 MiB) are `x-prism-authority` keys (refused from project manifests with `config_scope_denied`). Setup validates `maxBufferedFrameBytes >= maxLineBytes` before probing or spawning (`driver_definition_invalid`), so hosts that lower `maxBufferedFrameBytes` below the default line limit or raise `maxLineBytes` above 8 MiB must set both together (for example `{ maxLineBytes: 16_777_216, maxBufferedFrameBytes: 16_777_216 }`). Both transports now fail with `jsonl_line_too_long` (naming the transport, limit, `raise maxLineBytes`, and a recognized public RPC method when present) rather than silently skipping an oversized line. Standalone `readJsonl` and `createJsonRpcPeer` defaults are unchanged. See [driver-process README](../packages/hosts/driver-process/README.md#transports) and [drivers.md](drivers.md#process-and-protocol-helpers).

### Rollback

Before switching versions, stop writes and back up the manifests and lockfile, session stores, workflow checkpoints, audit data and credential vaults. An upgraded vault can write the version 2 envelope. To roll back, restore the 0.15.x package set and its matching pre-upgrade data snapshot. Retain newer audit records separately according to your retention policy.

## 0.14.x → 0.15.0

0.15.0 is a hardening and memory-track release under semver 0.x ([compatibility.md](compatibility.md)). The kernel keeps API level **2** with no removed or narrowed kernel exports; several bundles introduce breaking security defaults, removals, and schema migrations listed below.

### Versions, peers, API level, and new providers

- **Versions:** `@arnilo/prism`, `@arnilo/prism-hosts`, `@arnilo/prism-ai`, `@arnilo/prism-extensions`, `@arnilo/prism-tools`, and `@arnilo/prism-memory-system` move to **0.15.0**; `@arnilo/prism-knowledge` moves to **`0.15.0-experimental.0`**.
- **Peer ranges:** every first-party bundle's peer and internal ranges move from `^0.14.0` (or `^0.14.1`) to `^0.15.0`. Upgrade `@arnilo/prism` and its first-party bundles together.
- **Kernel API level:** stays **2** (`KERNEL_API_LEVEL = 2`). Third-party packages declaring `requires: { api: 2 }` continue to load without manifest changes.
- **Optional peer (`fast-xml-parser`):** `@arnilo/prism-tools` moves its optional `fast-xml-parser` peer from `5.11.1` to **`5.12.1`** (fixes GHSA-7cfw-w2rf-f3jc and GHSA-474x-hrwr-fgx4). Hosts using the Office/diagram peers should run:
  ```bash
  bun add fast-xml-parser@5.12.1
  ```
- **New providers in `@arnilo/prism-ai`:** `@arnilo/prism-ai/anthropic` (first-party Claude API) and `@arnilo/prism-ai/bedrock` (Amazon Bedrock on `bedrock-runtime`).

### Kernel run path, approvals, call ids, and session lifetime

- **One approval is one execution, and one suspension resumes once** (plan 241 Task 9):
  - A resumed `allow_once` answers its pending call once. After dispatch, a repeat call with the same id and arguments asks or suspends again; share the mock provider across suspending and resuming agents in tests, or answer with `allow_for_run`.
  - `session.resume()` appends a tip-checked `run_checkpoint` claim entry (`status: "running"`, carrying the suspended run's id) between `suspended_run` and the resumed run's messages before `decision.resolved` or any tool call. Code that counts entries or inspects the entry immediately after a suspension sees it (it never reaches `messages()` or provider input).
  - A second resumer on the same suspension (over any store with `tipCheck`, or a second `resume()` on the same session handle) now rejects with `ERR_PRISM_DECISION_STALE` before emitting any event or running any tool (previously it ran the tool and failed with `session_conflict`). Webhook-retry handlers can treat `ERR_PRISM_DECISION_STALE` as already handled.
- **Session-unique tool-call ids** (plan 243 Tasks 2–3):
  - The kernel keeps a provider's call id when it has not appeared on the branch, in appended messages, earlier in the run, or in a resumed suspension; otherwise it mints `call_<uuid>` and stores the wire id on `ToolCallContent.providerId` / `ToolCallDeltaContent.providerId` (and after compaction every provider call gets `call_<uuid>`). Built-in codecs replay `providerId ?? id` via `toWireToolCallIds`. External-agent driver calls (`RunController.ask`, `observe`, `bridgeTools`) follow the same mapping.
  - Ids are unique per session, not globally: hosts and packages storing call-keyed state across sessions must key by `(sessionId, callId)`.
- **`session.opened` and `session.closed` fire once per session id** (plan 247 Task 2):
  - `session.opened` now fires when the first handle for a session id opens, and `session.closed` fires when the last handle closes. Hosts that hold a session handle open keep that session's package state (background processes, worktree bindings, language servers, caches) until they close it.
- **Errored untrusted tool results stay wrapped** (plan 250 Task 5):
  - Any tool result carrying `metadata.trust: "untrusted_external"` is now wrapped in the untrusted envelope even when it errored (`formatUntrustedToolText` accepts `error`).
- **Store conformance `owner-scope` step** (plan 246 Task 1):
  - `STORE_CONFORMANCE_STEPS` adds `"owner-scope"`. Third-party `SessionStore` implementations tested against `storeConformance` must pass owner-scoped `listSessions`, `searchSessions`, `deleteSession`, and retention.
- **Provider retry, media budget, and reasoning provenance** (plan 245):
  - `Retry-After` now paces retries across routed providers (`providerHttpError` sets enumerable `retryAfterMs`).
  - A 429 is classified `rate_limited` (retried) unless structured quota evidence (a quota error code, or a quota phrase with no `Retry-After`) says `quota`.
  - Requests exceeding 32 inline media items or 32 MiB now omit the oldest items in steps of 8 (`budgetProviderMedia`) on the Messages, Ollama native, and System One wires instead of failing with `too_many_items`.
  - `ThinkingContent.provider` restricts opaque `redacted_thinking`, signed `thinking`, and Chat `reasoning_details` replay to the originating provider.

### `@arnilo/prism-extensions/hooks-json`: trust moves to host code

`@arnilo/prism-extensions/hooks-json` config is the hooks file and defines hooks only (plan 241 Task 5).

| 0.14.x | 0.15.0 |
| --- | --- |
| `allowCommands` in package config (`HooksJsonConfig`) | `hooksJson({ allowCommands })` factory option (`HooksJsonOptions`); in config it fails with `config_unknown_key` |
| `env` in package config (`HooksJsonConfig`) | `hooksJson({ env })` factory option (refs only, else `secret_literal`) |
| `hookCommandHash(handler)` hashes argv only | `hookCommandHash(handler, { cwd })` also hashes workspace scripts the argv names (≤ 4 MiB); 0.14.x pins fail load — re-pin |
| Reference host passes `.prism/hooks.json` whole | Pins and refs come from host config's `hooks` field; a workspace file with `allowCommands`/`env` stops the coding worker with `HostStartError` |

```ts
import hooksJson, { hookCommandHash, parseHooksConfig } from "@arnilo/prism-extensions/hooks-json";

const cwd = process.cwd();
const config = parseHooksConfig(rawJson);
const handler = { type: "command" as const, command: ["./lint.sh"] };

// 0.15.0: supply allowCommands and env as factory options, never inside config
const pkg = hooksJson({
  cwd,
  config,
  allowCommands: { "./lint.sh": hookCommandHash(handler, { cwd }) },
  env: { CI_TOKEN: "env:CI_TOKEN" },
});
```

### Stores: schema v15, legal holds, and scoped deletion/retention

Applies to `@arnilo/prism-extensions/store-sqlite` and `@arnilo/prism-extensions/store-postgres` (plan 241 Task 8, plan 246 Tasks 1–6). `PERSISTENCE_SCHEMA_VERSION` advances from **13** to **15**.

- **Migration `014_legal_hold_resource_index`:** adds `prism_legal_holds_resource_idx (resource_kind, resource_id)` on first open. Rewrites no rows.
- **Migration `015_session_owner_columns`:** runs once on first open, reading `prism_session_entries` to backfill `prism_sessions` `tenant_id`/`account_id`/`user_id` to the value every entry carries in `metadata` (a non-null value already on the row counts as one more), else `NULL`. Previous values of changed rows are saved in `prism_session_owner_backup`, and `prism_sessions_owner_updated_idx` is added. Scoped `searchSessions`, `listSessions`, and tenant retention now see sessions written before 0.15.0; a session with unstamped or disagreeing entries leaves every named scope for that key.
  - **Rollback to 0.14.x:** with every store closed, run `ROLLBACK_015_SESSION_OWNER_COLUMNS` (SQLite) or `buildRollback015Ddl(schema)` (Postgres). Once rollback is no longer needed, `DROP TABLE prism_session_owner_backup` reclaims space.
- **`deleteSession` on a held session throws `ERR_PRISM_SESSION_HELD`:** a legal hold placed under *any* scope now blocks deletion (`PersistenceLifecycleError`, code `ERR_PRISM_SESSION_HELD`), and nothing is deleted. `agent.sessions.delete` passes the error through; absent or out-of-scope sessions still throw `SessionNotFoundError`.
- **`applyRetention({ candidates })` is scoped:** caller-named candidates are deleted only when their entries are inside the caller's scope (out-of-scope, absent, or entry-less candidates are ignored; use discovery via `policy.maxAgeDays` without `candidates` to expire entry-less sessions). Held candidates are reported in `skippedHeld` regardless of which scope placed the hold.
- **`store-postgres`:** `NOTIFY` now sends a per-run SHA-256 wake key (0.14.x `"wake"` payloads still wake subscribers during rolling upgrades), and `maxQueuedEvents` no longer applies to the Postgres event source. New optional `PostgresPersistenceOptions.logger`.
- **`store-jsonl`:** a torn last line is moved to `<sessionId>.jsonl.torn` on the next append instead of failing; corruption on any earlier line throws `JsonlSessionStoreError` with code `corrupt_session_file`.

### Host libraries: closed-by-default auth, principal scoping, and evals

- **`@arnilo/prism-hosts/channels` (breaking; plan 248 Task 1):**
  - `connectTelegram` and `connectSignal` now **require** `authorize` in `TelegramConnectOptions` / `SignalConnectOptions`; omitting it throws `ChannelAuthorizeRequiredError` (`ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`, `CHANNEL_AUTHORIZE_REQUIRED_CODE`).
  - `createChannelRuntime` without `authorize` denies every inbound event with reason `"no_authorizer"`.
  - Telegram `handle(Request)` without `webhookSecret` answers `401` without reading the body.
  ```ts
  import { connectTelegram } from "@arnilo/prism-hosts/channels/telegram";

  const allowedUsers = new Set(["123456789"]);
  const connection = await connectTelegram(agent, {
    token: "env:TELEGRAM_BOT_TOKEN",
    webhookSecret: "env:TELEGRAM_WEBHOOK_SECRET",
    authorize: ({ sender }) =>
      allowedUsers.has(sender.id)
        ? { principal: { kind: "user", id: sender.id, verified: true } }
        : false,
  });
  ```
- **`@arnilo/prism-hosts/mcp-server` (breaking for HTTP hosts without `authorize`; plan 247 Task 8):**
  - `serveMcp(agent, { http })` requires `authorize` (`ERR_PRISM_MCP_AUTHORIZE_REQUIRED` at construction). `stdio` and custom `transport` keep `authorize` optional.
  - Without `http.allowedHosts`, only loopback `Host` headers (`localhost`, `127.0.0.1`, `[::1]`) are accepted; others answer `403`.
  - Agent commands are no longer exposed as MCP prompts by default; pass `prompts: ["<command>"]` to opt in (an unknown name throws `ERR_PRISM_MCP_UNKNOWN_PROMPT`).
  ```ts
  import { serveMcp } from "@arnilo/prism-hosts/mcp-server";

  const server = serveMcp(agent, {
    http: { allowedHosts: ["mcp.internal:8080"] },
    authorize: ({ authInfo }) => (authInfo?.token ? { allowed: true } : false),
    prompts: ["summarize"],
  });
  ```
- **`@arnilo/prism-hosts/remote` and `/a2a` (behavior-changing; plan 247 Task 7):**
  - When `authenticate` (`serveAgent`) or `authorize` (`serveA2A`) yields a principal and neither `ownership` nor `ownershipFor` is configured, sessions are now automatically scoped to `{ userId: <principal key> }` (unless the agent already fixes `userId`). Pre-0.15.0 unscoped sessions are no longer visible to authenticated principals unless you set `ownershipFor: () => ({})` or backfill owner columns.
- **`@arnilo/prism-hosts/evals` (behavior-changing; plan 248 Task 5):**
  - `assertEvaluationThreshold` now fails when `report.status !== "succeeded"` (opt out with `allowIncomplete: true`) or when items without a run result exceed `maximumFailedItems` (default `0`).

### Policy, workflows, and model router

- **`@arnilo/prism-extensions/approval` (plan 244 Tasks 6–7):**
  - `commandPrefix` rules and "always" grants match whole leading tokens and never cover chained commands (`;`, `&`, `|`, backticks, `$`, `(`, `)`, `<`, `>`, newlines).
  - Prompts render full arguments up to `promptMaxChars` (default `32_768`) and deny calls exceeding it without prompting.
- **`@arnilo/prism-extensions/guardrail-packs` (plan 244 Tasks 4–5):**
  - Content exceeding `maxScanChars` is now denied by content `deny` rules and withheld (`[redacted:<id>:unscanned <n> chars]`) by `redact` rules rather than passing unscanned; raise `maxScanChars` if needed.
  - `destructive-commands` uses token predicates instead of `pattern` regexes (`no-long-flag-force-delete` is folded into `no-recursive-force-delete`; `no-find-delete` is added). New secret/PII patterns and Unicode/homoglyph normalization may catch content that previously passed.
- **`@arnilo/prism-extensions/governance` (plan 241 Task 7, plan 244 Task 1):**
  - Custom `AuditCursorStore` implementations must persist `AuditCursor.pageOffset` (treating absent values as `0`), and `AuditPageSource` must permit one re-read of an in-flight token after restart.
  - Ledger record ids are now fresh UUIDs per evaluation (linked via `tool_call:<sessionId>/<callId>`); existing ledgers need no migration.
- **`@arnilo/prism-extensions/workflows` (plan 241 Task 6, plan 249 Tasks 1–4):**
  - An approved `resume` releases its `humanGate` for one visit only; later cycle visits suspend again.
  - `runWorkflow` with `prism` (and no explicit `checkpoints`) now checkpoints automatically when the agent has a `checkpoints` service.
  - `parseCheckpointValue` requires a `readyNodeIds` array (`WorkflowCheckpointError` if absent).
- **`@arnilo/prism-extensions/model-router` (plan 249 Tasks 5–6):**
  - Without `budgets`, per-request `maxTokens` / `maxOutputTokens` is no longer reserved as a 24-hour capacity. Cancelled or aborted turns no longer record circuit failures.

### Tools: coding, browser, web, work, and OpenAPI

- **`@arnilo/prism-tools/coding` (plan 241 Tasks 3–4, plan 242):**
  - Root containment now resolves `~`, `@`, `file://`, and Unicode spaces the same way the tools do; paths outside roots (including `diagnostics` with `~`/`file://`) are denied.
  - Every git operation runs a `git config --includes --show-scope` preflight and refuses unsafe repo/worktree/included keys (`UNSAFE_GIT_CONFIG_KEYS`) with `GitUnsafeConfigError`; `status`/`diff` pass `--ignore-submodules=all`; writes under any `.git/` segment are denied.
  - Protected paths inside roots (`.env`, `.env.*` except examples/samples/templates, `.npmrc`, `*.pem`/`*.key`, `.github/workflows/`, `.prism/`, `package.json`, etc.) now prompt for approval even under `approval({ mode: "auto" })` or `guard: "off"`.
  - `edit` refuses binary and non-UTF-8 files and preserves existing line endings and BOM; `write`/`edit` preserve file mode and follow symlinks (refusing dangling symlinks).
  - `git_commit` registers only when a commit identity is configured (`git.commitIdentity`, repo config, or user global config).
  - Container sandboxes: `sandbox: "e2b"` requires `e2b.apiKey` (ref only); `SANDBOX_FS_SCRIPTS` replaces `write`/`append`/`truncate`/`read`/`stat`/`kind` with `writeTemp`/`appendTemp`/`commit`/`readSized`/`batch`/`grepList`.
- **`@arnilo/prism-tools/browser` (breaking; plan 250):**
  - **Removed:** `classifyHost` (use `classifyBrowserUrl`, backed by kernel `assertSsrfAllowedUrl`) and `NetworkBudget.redirects`.
  - **Renamed (no aliases) — contexts are now keyed by session, not run:**

    | 0.14.x | 0.15.0 |
    | --- | --- |
    | `BrowserManager.open(runId, ...)` (and `snapshot`/`act`/`evaluate`/`observe`) | `BrowserManager.open({ sessionId, runId }, ...)` (`BrowserOwner`) |
    | `closeRun(runId)` / `hasRun(runId)` / `listDownloads(runId)` | `closeSession(sessionId)` / `hasSession(sessionId)` / `listDownloads(sessionId)` |
    | `BrowserLimitOptions.idleRunTtlMs` / `DEFAULT_IDLE_RUN_TTL_MS` | `BrowserLimitOptions.idleSessionTtlMs` (default 30 min) / `DEFAULT_IDLE_SESSION_TTL_MS` |
    | `BrowserOpenResult.runId` | `BrowserOpenResult.sessionId` |
    | `browser_close` value `{ runId, closed }` | `{ sessionId, closed }` |

  - Custom Playwright contexts must expose `routeWebSocket` (`ERR_PRISM_BROWSER` otherwise); a browser passed to `createBrowserManager` must be dedicated to that manager; redirect hops and WebSockets enforce egress policy (`ERR_PRISM_BROWSER_POLICY`).
  - Local proxy-free browsing is available via opt-in `toolsBrowser({ directEgress: true, allowOrigins: [...] })` (mutually exclusive with `containedProxy`).
  ```ts
  import toolsBrowser, { DEFAULT_IDLE_SESSION_TTL_MS } from "@arnilo/prism-tools/browser";

  const browserPkg = toolsBrowser({
    directEgress: true,
    allowOrigins: ["https://example.com"],
    limits: { idleSessionTtlMs: DEFAULT_IDLE_SESSION_TTL_MS },
  });
  ```
- **`@arnilo/prism-tools/web` (plan 250 Task 9):**
  - HTML pages deeper than `limits.maxHtmlDepth` (256) or over `limits.maxHtmlElements` (20,000) convert straight to plain text (`conversion: "text"`), and other HTML pages convert in a worker thread under `limits.convertTimeoutMs` (10 s). Raise `maxHtmlElements` to keep Markdown on larger pages.
- **`@arnilo/prism-tools/work` (plan 251):**
  - Connector write tools (`*_draft_*`, mail send, file share) now register only when the host provides `work.idempotency` plus `work.approval` or `work.drafts` (and `work.recipients` for send/share) along with agent `ownership`.
  - `work_exec` returns combined output text bounded by `work.maxOutputBytes` (64 KiB) and honors `work.timeoutMs` (120 s) and run abort.
  - OOXML parsing checks ZIP central directory and part inflate bounds (`maxUncompressedBytes` 64 MiB, `maxCompressionRatio` 200, cell/block/slide caps) and throws `DocumentsCapError`.
- **`@arnilo/prism-tools/openapi` (plan 251 Task 1):**
  - Empty, `.`, and `..` path parameter values are refused with `ERR_PRISM_OPENAPI_SCHEMA_BOUNDS`.

### `@arnilo/prism-memory-system`: working memory removed, unified `memory.recall`, and experimental retrieval updates

`@arnilo/prism-memory-system` moves to STM → Rehearsal → LTM with no compatibility aliases (plans 218.4, 219, 219.1, 219.3, 220, 220.1).

- **Working memory removed (plan 218.4):**
  - **Config:** a `wm` key (or `components.wm`) fails closed (`"wm" was retired (plan 218.4); session memory is STM-only`). Delete `wm` and every `wm.*` setting; the retired `reflector` key now points to `stm`.
  - **Commands & API:** `memory:session:model` takes `{ stm? }`; `memory:session:status` and `memory:session:view` drop `wm*` fields; `memory:scope` drops `finished`; `remember({ reflectionId })` fails with `MemoryValidationError`.
  - **Removed exports:** `WM_RECORDED`, `OBSERVATIONS_TOMBSTONED`, `SCOPE_STEP`, `activeWmItems`, `MemoryWmItem`, `MemoryWmItemKind`, `WmRecordedData`, `WmRejudge`, `WmLookAhead`, `WmCompression`, `WmBudgetUnmet`, `MemoryTombstone`, `ObservationsTombstonedData`, `ScopeProgress`, `ScopeStep`, `ScopeStepData`, `ScopeStepState`, `MemorySystemWmPolicy`, `MemorySystemWmPassResult`, `MemorySystemRehearseOptions`, `MemoryNotePromotion`, and `FabricLifecycle.handleSupersededReflections`.
  - **Old ledgers:** stored WM, tombstone, and scope-step records are ignored on fold, returning tombstoned records to the STM surface.
- **Session `recall` tool retired (plan 219 Task 4; breaking, owner stability exception):**
  - `memory.recall` is the one recall surface across tiers (`{ ids }` replaces `recall { id }`, `tier: "session"` scopes to the session tier, and `cursor`/`entry` carry over). A config that sets `recall` fails with `option_retired`. See [migrate-to-0.13.md](migrate-to-0.13.md#session-recall-tool-retired-one-recall-surface-plan-219-task-4).
- **Rehearsal replaces dropper & session consolidation (experimental; plan 219 Tasks 2–3):**
  - Omitted `rehearsal` defaults on when both `stm` and `ltm` are on (set `rehearsal: false` to opt out). `rehearsal.targetTokens` fails naming `rehearsal.triggerTokens` (80,000) and `rehearsal.targetRatio` (0.2).
  - `ltm.promote` (any value) fails with `promote_retired`; `memory:consolidate`, `fabric.consolidate`, and the 8 consolidation exports (`MemoryFabricPromoteConfig`, `ResolvedPromoteConfig`, `FabricConsolidationReport`, `ConsolidationExtractionReason`, `PromotionWeights`, `MemoryFabricConsolidateOptions`, `MemoryFabricConsolidateResult`, `MemoryFabricConsolidateSource`) are removed. See [migrate-to-0.13.md](migrate-to-0.13.md#long-term-memory-session-consolidation-retired-plan-219-task-3).
- **`@arnilo/prism-memory-system/core`, retrieval, and priming (experimental; plans 219.1, 220):**
  - `lexicalTerms` is renamed `analyzeLexical`, and `tokenizeLexical` is removed. `VectorStore.lexicalQuery` takes analyzed `terms` and adds `lexicalStats`. SQLite moves to schema v5/v6 and Postgres backfills `lex_*` columns and `*_assoc` tables on open.
  - `ltm.scopes.priors` and `ltm.lifecycle.recall` fail with `recall_priors_moved` (use `ltm.retrieval.levels` / `ltm.retrieval.terms`; `ScopePriors` and `StrengthWeights` removed).
  - `MemoryFabricRecallOptions.tRef` is replaced by `time`; `ltm.recall.gather`, `MemoryFabricRecallOptions.order`, `groupRecallHits`, `DEFAULT_SUBJECT_DICE`, `RECALL_NO_MATCH_CONFIDENCE`, and `ARCHIVE_SEARCH_COVERAGE` are removed.
  - `ltm.directory`, `ltm.rules`, `ltm.cues`, and `ltm.inject` move under `ltm.delivery.priming` (`priming_fields_moved`). See [migrate-to-0.13.md](migrate-to-0.13.md#priming-config-plan-220-task-5).

## 0.13.x → 0.14.0: a breaking release

0.14.0 is a breaking release. Before 1.0.0, Prism follows semver for 0.x: a `0.Y.0` release may break, and a
`0.Y.Z` patch only adds ([compatibility.md](compatibility.md)).

**Versions, peers and the API level.**
- Every package is at 0.14.0, except `@arnilo/prism-knowledge` at `0.14.0-experimental.0`.
- Every first-party package peers `@arnilo/prism` at `^0.14.0` (it was `>=0.13.0 <1.0.0`).
- The kernel's API level is now 2. A package declaring `requires: { api: 1 }` fails to load with `kernel_api`, so
  set `requires: { api: 2 }` in your own packages after checking the removals below.

**Session memory is the compaction system.** `@arnilo/prism-memory-system` left the
experimental line: install it from `latest` (`bun add @arnilo/prism-memory-system`).
- **It still installs off.** Set `enabled: true` to make STM the agent's compaction, or let a session run
  `memory:session`.
- **WM is off unless configured.** An omitted `wm` component is now off (it followed `stm`). WM was later removed
  (see the section above).
- **Experimental config.** `rehearsal.*`, `scope.*`, `ltm.*` and `sleep.*` are marked experimental in the
  package's config stability table.
- **Verbatim user messages.** STM keeps each user message of up to `stm.verbatimUserChars` characters (2,000)
  word for word, as one `request` record marked `verbatim`. Set `stm.verbatimUserChars: 0` for the old behaviour.
- **Removed: the chunk store.** `ChunkStore`, `SqliteChunkStore`, `createSqliteChunkStore`,
  `MEMORY_CHUNK_STORE_SERVICE`, `MemoryChunkRef` and their types are gone. `recall` reads the original entries
  from the session store.

**LLM compaction is the alternative to session memory.** `@arnilo/prism-extensions/compaction` and session memory are
each a compaction system, and an agent runs one: listing both fails `createAgent`. Set the memory system's
`context.compaction: false` to keep LLM compaction beside long-term memory.
- `keepRecentTokens` now defaults to 20% of the model's input cap (at most 20,000); it was always 20,000.
- The new `maxKeptShare` (default 0.4) keeps the kept tail inside the window, so a session recovers after a turn
  with one very large tool output. Set `keepRecentTokens` and `maxKeptShare: 1` for the old cut.

**Removed exports.** Compared with 0.13.1:
- **Limit constants.** About 350 `HARD_*` and `DEFAULT_*` exports are gone: in the kernel (for example
  `HARD_MAX_SESSION_SEARCH_*`, `HARD_MAX_PENDING_STEERS`, `DEFAULT_MAX_PENDING_DECISIONS`), `@arnilo/prism-tools`
  (mostly `./browser`), `@arnilo/prism-extensions`, `@arnilo/prism-hosts`, `@arnilo/prism-knowledge`,
  `@arnilo/prism-memory-system` and `@arnilo/prism-ai/litellm`. Every limit is now host configuration: [limits.md](limits.md) lists each one with
  its config path and default. Set the value in config instead of reading the constant.
- **Provider kit.** `readRetryAfterMs` is replaced by `parseRetryAfterMs`. `withoutStructuredOutput` and
  `artifactStructuredOutputRequest` are removed; structured output is validated on `RunResult.output`
  ([models.md](models.md)).
- **Governance.** `AUDIT_EXPORT_HARD_LIMITS` is removed.

**The reference host and the kit.** `apps/prism-agent`'s coding and research agents default to session memory;
`compaction: "llm"` opts into LLM compaction. The host-builder kit recommends session memory.

The Phase 19 behaviour changes follow. The [CHANGELOG](../CHANGELOG.md) `[0.14.0]` section lists every change.

## 0.13.x → 0.14.0: default run limits

`DEFAULT_RUN_LIMITS` is sized for agent work (plan 229 Task 2). An axis no layer sets now resolves to:

| Axis | Was | Now |
| --- | --- | --- |
| `maxTurns` | 16 | 50 |
| `maxProviderAttempts` | 24 | 75 (still never below `maxTurns`) |
| `maxToolRounds` | 8 | 49 |
| `maxToolCalls` | 32 | 200 |
| `maxWallTimeMs` | 120,000 | 900,000 (15 min) |
| `maxInputTokens` / `maxOutputTokens` / `maxTotalTokens` | 40,000 / 10,000 / 50,000 | none (`null`) |

What a host must check:

- **Spend.** A host that set no `maxCost` and no token axis had the old token defaults as an implicit spend guard. It now has none: set `limits.maxTotalTokens` or `limits.maxCost` on the agent.
- **Side effects.** `maxToolCalls` bounded side-effecting calls (shell, writes) at 32 per run; it is now 200. Set it lower if a run must stay small.
- **Time.** A run may now take 15 minutes instead of 2. Set `maxWallTimeMs` if a request path needs the old bound.
- The reference host (`apps/prism-agent`) sets none of these axes, so its coding and research agents get the new defaults. Delegate children keep their own defaults (50 turns, 200 calls, 500,000 total tokens, 15 minutes); they no longer also inherit the kernel's 8 tool rounds and 40,000 input tokens.
- **Stall axis (plan 239 Task 9).** A new axis, `maxRepeatedToolRounds`, defaults to 5: a run whose tool rounds repeat a recent round (same calls, same results) five times in a row now fails with `limit: "maxRepeatedToolRounds"`. Set it to `null` to keep the old behaviour.
- Narrowing, `null`, validation and the byte caps are unchanged. `DEFAULT_RUN_LIMITS`'s declared type now allows `null` on the token axes.

## 0.13.x → 0.14.0: one writer per session

A session's appends at its own tip are tip-checked (plan 230 Task 2). Where a second writer used to fork the
branch silently, the run now fails with `error.code: "session_conflict"` and writes nothing from that append
on; the session then moves to the store's current leaf, so the next `run()` continues after the other
writer. What a host must check:

- **Re-opening at a saved leaf.** `agent.session({ id, leafId })` is a tip-checked writer at that leaf. If the
  saved leaf is no longer the tip (another process or session appended after it), the first run conflicts.
  To branch from that entry on purpose, call `await session.checkout(leafId)` before the run. The first
  append after `checkout(leafId)` is a branch; `fork()` copies are never tip-checked.
- **Two session objects on one id**, in one process or in two, no longer both append: the second one's run
  fails with `session_conflict`. Retry it; it reads the real tip.
- **Custom stores.** `SessionAppendOptions.tip` is new. A store opts in by setting `tipCheck: true` and
  rejecting a `tip: true` append whose `expectedParentId` already has a tip-checked child (see
  [slots.md](slots.md)). A store without it behaves as before.
- **SQL stores.** Migration `012_session_entry_linear` adds `prism_session_entries.linear` (`INTEGER NOT NULL
  DEFAULT 0`) and the partial unique index `prism_session_entries_linear_parent_unique` on `(session_id,
  parent_id) WHERE linear = 1`. Existing rows are not rewritten and stay `0`, so existing sibling branches
  are valid. It runs automatically when the store opens.
- **PostgreSQL: migration `013_session_entry_seq`** (plan 230 Task 4) adds `prism_session_entries.seq`, a
  `BIGINT` identity that orders entries instead of `timestamp, ctid`, and the `(session_id, seq)` index.
  Unlike 012 it **updates every existing entry row once** to number it in the old order, inside the
  migration's transaction and lock, so on a large table schedule the first open of the new version. On SQLite
  it is a no-op (`rowid` already orders entries). Nothing else changes for a host: each Postgres append is now
  one statement, with the same errors.

## 0.13.0 → 0.13.1 (package model calls run on the hook plane)

**Nothing to change in a host.** 0.13.1 is a patch of the kernel and its bundles; no export moved and every addition is optional.

What changes at runtime:

- **A package's model call now fires `model.request` and `model.call`** (never `context.build`). A hook that gates, redacts or traces model calls sees these calls too, and tells them apart by `request.origin`, which the kernel stamps as `{ kind: "package", package }`. A `model.call` handler now has `context.sessionId` and `context.runId` set, and `context.call(request)` for an unhooked onward call to any model. `model-router` uses it, so it does not re-enter itself.
- **Limits apply when the package passes the session.** `models.client(ref).generate(request, { session })` charges the call to the active run (`maxTotalTokens`, cost limits, `RunResult.usage`, a `package_call` ledger row) and reports a `model.call` `package.event` on that session. Without `session` the call runs the hooks and reports to `agent.subscribe()`, but nothing is charged. A host tool added through `AgentConfig.tools` gets no `context.session`; only package tools can pass one today.
- **Hook events reach only their own session** (a security fix), and **every tool call of an assistant message has a tool result** when a round stops early.

For a package author: pass `{ session }` from a tool's `context.session` or a hook's `hook.session` to `generate` whenever the call serves a run. `ModelCallOptions` is the type. `embeddings` and `decisions` are unchanged.

## 0.10.0 → 0.11.0 (behavior persona and graft subpath removals)

**Prism 0.11.0 removes three public subpaths** that shipped through 0.10.0. Both capabilities stay supported on public seams — only the vendored convenience subpaths are gone. Compat baselines are regenerated for this line: 106 names removed (58 in `@arnilo/prism-memory`, 48 in `@arnilo/prism-coding-tools`) with no consumer-visible signature break; the only non-barrel signature changes are the widened `runCheckpointRestoreHooks` parameter and `describeBudgetExhaustion` return, plus two internal modules that no `exports` entry reaches. The 0.11.0 cut's own declaration change is `version` `"0.10.0"` → `"0.11.0"`. Plan 120 added no public name.

What a 0.10.0 host must check before upgrading:

- **`@arnilo/prism-coding-tools/caveman` and `/ponytail` are gone**, with their vendored upstream fixtures and the `@dietrichgebert/ponytail` optional peer. Load the upstream skill tree with the new `loadSkillDirectory(directory, { maxSkillBytes? })` on `@arnilo/prism/node/contribution-discovery`, then register the skills, a `/caveman`-style command, an every-turn injector, and session-entry mode persistence from a host extension — [examples/caveman-ponytail.ts](../examples/caveman-ponytail.ts) is the ported reference. `@arnilo/prism-coding-tools/impeccable` is unchanged.
- **`@arnilo/prism-memory/graft` is gone**, with its `@nanonets/graft` optional peer, the `prism-graft` fixture CLI, and the `/graft-init` / `/graft-build` / `/graft-build-deep` commands; `@arnilo/prism-memory` now declares only its required `@arnilo/prism` peer. Integrate graft as a host-exposed graft **MCP server**, or author the tools and commands against `registerTool` / `registerCommand` — the deleted extension was a subprocess CLI plus a retrieval-pack context provider plus blast-radius middleware, all host-composable. `/rag`, `/compaction/*`, `/fabric`, `/wiki`, and `/scoped` are unchanged.
- **Additive in the same line:** `CheckpointRestoreHandler` / `CheckpointRestoreCompensation` (a restore hook may now compensate) and the `BudgetExhaustionAttribution` on `describeBudgetExhaustion`'s return, `SubagentFailure` / `SubagentRecovery` / `SubagentRecoveryOutcome` lifecycle events, and `scorePrefixStability`. A host passing a plain restore hook to `runCheckpointRestoreHooks` needs no change — the new parameter type is that hook, widened.
- **Idempotency window and lease fence.** Memory and JSONL stores remember the latest 4,096 dedup keys; replaying an older key appends a new entry. The in-memory lease store deletes expired rows once the map reaches 1,024, and a swept key's next acquire starts at fencing 1. Durable SQLite and Postgres adapters still keep the counter. Full steps: [migrate-to-0.11.md](migrate-to-0.11.md).

## 0.9.0 → 0.10.0 (hook lifecycle completion, scoped agent memory)

**Prism 0.10.0 is a lockstep minor for all twelve publishable packages** — `@arnilo/prism-hooks` is new. Node `>=22` stays the floor. Nothing was removed in 0.10.0 itself: no import path moved and no export was dropped (compat baseline: +47 names, zero removals, zero renames); the persona and graft subpath removals recorded for this line land in **0.11.0** — see the section above. Scoped memory is a new opt-in subpath that stays inert until a host constructs a policy.

What a 0.9.0 host must check before upgrading:

- **One type-level addition: `AgentSession.close(): Promise<void>`.** Hosts that implement or proxy the interface (not only consume it) must add a `close()`; `async close() {}` satisfies the type, and a proxy should forward to the wrapped session so `session_shutdown` fires once. The in-repo precedent is the observational-memory proxy in `@arnilo/prism-memory`, which forwards it.
- **`session_start` and `session_shutdown` are now emitted.** Both names were declared in 0.9.0 but had no call site, so extension handlers registered against them never ran. `session_start` fires once per session at the first turn of the first run (durable resumes included); `session_shutdown` fires from `session.close()` and is idempotent — a host that never calls `close()` never sees it.
- **`hook_limit` is a new `AgentFinishReason`** (and a `StoredAgentRunState.stopReason`). Exhaustive switches over finish reasons must handle it; a `hook_limit` stop stays resumable only under `checkpointPolicy: "every-turn"`.
- **Stop hooks are bounded by default.** `RunLimits.maxStopContinuations` defaults to 3 (`0` disables continuation, `null` uncaps), and only a run that registers stop hooks can reach the limit.
- **`compaction_request` runs before the compaction strategy** when a handler is registered (entries and budget are rewritable); with no handler the compaction path is unchanged.
- **Additive, inert by default:** `AgentConfig.stopHooks` / `RunOptions.stopHooks` and `ExtensionAPI.registerStopHook()`, `forwardAgentEvents()`, the `@arnilo/prism-hooks` adapter, and the whole `@arnilo/prism-memory/scoped` surface (reviewer, promotion ladder, GC proposals, bounded facts block, approval gate, audit mirror, eval harness).

## 0.8.0 → 0.9.0 (attention budget axes, turn traces, tool narrowing, guardrail packs, background agents, session search, deterministic turns, shared scopes)

**Prism 0.9.0 is a lockstep minor for all eleven publishable packages.** Node `>=22` stays the floor. Nothing was removed: no import path moved, no export was dropped, and every new surface defaults to 0.8 behavior. The full guide — the four deltas inside existing surfaces, every new option with its sizing line, upgrade steps, and rollback — is [migrate-to-0.9.md](migrate-to-0.9.md).

What a 0.8.0 host must check before upgrading:

- **A limit death no longer ends a stream early.** `run_limit_exceeded` and `budget_exhausted` are not terminal; keep reading until `error` (or `isTerminalAgentEventType(type)` is true) to see the breach, its attribution, and the run's outcome in order.
- **`provider_turn_finished` metadata grew** (`stopReason`, `budgets`, `tools`, `cache`), and `agent_finished` now carries `finishReason` / `stopDetail`; consumers that deep-equal `metadata` must allow the new fields.
- **`AgentConfig.usageEstimation` defaults to `"fallback"`**: a provider that reports no usage is charged one labeled estimate (`estimated: true` + `confidence`) instead of zero. Set `"off"` for the old behavior; billing code must read the label.
- **Progressive disclosure is cache-stable**: skill bodies and deferred schemas append at the tail instead of rewriting the prefix. Defaults keep 0.8 bytes for hosts that never load late context.
- **One type-level change**: the `recordUsage` callback of `generateProviderTurn` / `generateWithRetry` returns `Promise<Usage | undefined>` instead of `Promise<void>`.
- **Additive, inert by default**: attention `trigger` axes and `durable` folding, per-turn `toolNarrowing`, `guardrailPacks`, session-lifetime child agents with child-event passthrough, `checkpointMetadata` / `restoreHooks`, `searchSessions`, `beforeProviderTurn` deterministic turns, observability shared work scopes, deletion propagation, and the local reranker. One additive migration (004) adds the session-search index; no existing table or column changes.

## 0.7.0 → 0.8.0 (messaging channels, connected apps, work family, durable runs)

**Prism 0.8.0 is a lockstep minor for all eleven publishable packages.** Node `>=22` stays the floor. The only import-map break is `@arnilo/prism-office` → `@arnilo/prism-work` (plus the work/document-reader subpath moves). A host that never imported those paths upgrades by moving every `@arnilo/*` dependency and peer to `^0.8.0`. The full guide — per-item actions, opt-in activation, and rollback — is [migrate-to-0.8.md](migrate-to-0.8.md).

What a 0.7.0 host must check before upgrading:

- **One import-map break.** Replace `@arnilo/prism-office/*`, `@arnilo/prism-core/integrations/work*`, and `@arnilo/prism-coding-tools/document-reader` with `@arnilo/prism-work` subpaths. Catch work-idempotency by `error.code`, not class. No pre-1.0 shim.
- **Eleventh package.** `@arnilo/prism-hosts/channels` is new and optional; omit it if the host has no messaging ingress.
- **Additive, inert by default:** connected-app MCP sessions, work HTTP adapters, turn-boundary checkpoints / `decision: "continue"`, turn-stop policy, run-bundle snapshots, claim-grounding guardrail, work sandbox/skills.
- **Behavioral pins inside existing surfaces:** observational-memory workers stay tool-only (text-only turns are successful no-ops); channel lease release clears in-memory state only after the store acknowledges; AG-UI `inputPolicy.clientState: "ignore"` is opt-in (default honor matches 0.7.0); a foreign checkpoint/run-status load is a miss, not an existence leak.

## 0.12.1 → 0.13.0 (kernel freeze, package split, and docs promotion)

**Prism 0.13.0 is the kernel freeze.** `@arnilo/prism` is a small SDK kernel on Bun — an agent/session runtime, one hook bus, four slots, the package system, and the safety floor — and every capability is a package built on the same API a third party uses. The cut is a **documented break against 0.12.1** with no compatibility aliases: every 0.12 mechanism is re-expressed as a hook or a slot, and the old field, package, or export is deleted in the same release. The full guide — the `createAgent` and `defineAgent` maps, the family-package map, the removed root exports, and the upgrade steps — is [migrate-to-0.13.md](migrate-to-0.13.md).

What a 0.12.1 host must check before upgrading:

- **`createAgent` is async and takes `packages`.** `await createAgent({ model, packages: [...] })`; a package changes behavior by being listed, and nothing is copied in through `activateKernel()`.
- **`defineAgent` and `@arnilo/prism-agent-sdk` are retired.** Their planes map onto `createAgent` and the native packages.
- **The 0.12 family packages are replaced by native packages.** Move every `@arnilo/*` dependency and peer to the native name (or to the kernel window `>=0.13.0 <1.0.0` for the `@arnilo/prism` peer of a reused name).
- **The eight 0.12 interception mechanisms become hooks.** `middleware`, `guardrails`, `stopHooks`, `turnPolicy`, `providerRequestPolicies`, `instructionInjectors`, `context`, `toolNarrowing`, `inputBuilder`, `promptBuilder`, `permission`, and the `loop` options are removed, not aliased.
- **The removed root exports moved or were deleted.** Import the wire helpers from `@arnilo/prism/provider-kit`, and the moved modules from their owning package.
- **`prism -p` is gone.** The `prism` bin is the manifest CLI plus `prism relay`; run an agent through the reference host or your own host.
- **`@arnilo/prism-code` is gone from the repository.** The reference host is the private `apps/prism-agent`.
- **Secrets are refs.** Config and the manifest carry `env:` / `keyring:` refs; a literal secret fails closed.

### Kernel checkpoint, lease, and workflow-engine moves

This is a break for hosts that used the kernel's checkpoint/lease contracts, the `@arnilo/prism-core/runtime/workflows` engine, or the `@arnilo/prism-core/governance/observability` subpath. No compatibility aliases ship.

- **The kernel checkpoint, lease, and checkpoint-backed run-state surface is gone** (plan 168 Task 5). `@arnilo/prism-core`/`@arnilo/prism` no longer export `CheckpointStore`, `LeaseStore`, their record/key/query types, `createMemoryCheckpointStore`, `createMemoryLeaseStore`, `CheckpointConflictError`, `LeaseConflictError`, `AgentConfig.runState`, `RunOptions.runState`, `AgentRunStateOptions`, `createAgentRunLifecycle`, `resumeAgentRun`, or `resumeAgentRunStream`. The contracts and the memory/durable implementations live in `@arnilo/prism-extensions/workflows` (types plus `checkpoints`/`leases` services, with `@arnilo/prism-extensions/store-sqlite` and `@arnilo/prism-extensions/store-postgres` providing them); durable runs anchor on the store slot's `suspended_run` entry and resume through `session.resume(decisions)`, which requires a decision for every pending request. `runCheckpointRestoreHooks` stays in the kernel.
- **`@arnilo/prism-core/runtime/workflows` is deleted** (plan 168 Task 7). Install `@arnilo/prism-extensions/workflows` and import the same names from its root: `defineWorkflow`, `buildGraph`, `functionNode`, `agentNode`, `fanOutNode`, `joinNode`, `loopNode`, `conditionalNode`, `routeNode`, `workflowNode`, `runWorkflow`, `resumeWorkflow`, `suspend`, `replayWorkflow`, `createWorkflowCheckpoints`, `createMemoryWorkflowCheckpoints`, `serializeWorkflowGraph`, `workflowGraphToMermaid`, `projectWorkflowGraphRun`, `createWorkflowEventBus`, the `Workflow*` types, and the limit constants. `toolNode` is retired — a `kind: "tool"` definition fails `defineWorkflow`, and a function node that dispatches the `ToolDefinition` is the replacement. The coordinator, schedules, sagas, swarm, commands, active-run status, and the 0.12 workflow event facade have no 0.13 replacement yet (Phase 16 Part B); `@arnilo/prism-core/runtime/server` drops the workflow, schedule, and operator endpoints with them and keeps its agent run/stream/status/resume/events routes, artifacts, conversations, health, drain, rate limit, replay, deployment lease, and agent-event webhooks. `@arnilo/prism-core/governance/evals` (the 0.12 workflow experiment) is deleted too, and `@arnilo/prism-core` no longer depends on `@arnilo/prism-extensions/workflows`.
- **`@arnilo/prism-core/governance/observability` is deleted** (plan 168 Task 6). The workflow spans (`createWorkflowInstrumentation`), the execution timeline (`createTimelineFolder`, `createWorkflowTimelineFolder`, `projectAgentTimeline`, `projectTraceTimeline`, `projectWorkflowTimeline`, `TimelineError`), the summaries (`summarizeTimeline`, `summarizeSession`, `addUsage`, `capToolCounts`), and the RAG telemetry seam (`createRagTelemetry`) move to `@arnilo/prism-extensions/observability`. Retarget imports and add that package; its workflow types are a type-only reference to `@arnilo/prism-extensions/workflows`.

## Work family package move (0.8.0 detail)

`@arnilo/prism-office` and the work/document-reader subpaths are removed with no pre-1.0 compatibility shim. Install `@arnilo/prism-work` with `@arnilo/prism` and update imports:

| Old import | Replacement |
| --- | --- |
| `@arnilo/prism-office/documents` | `@arnilo/prism-work/documents` |
| `@arnilo/prism-office/sheets` | `@arnilo/prism-work/sheets` |
| `@arnilo/prism-office/diagrams` | `@arnilo/prism-work/diagrams` |
| `@arnilo/prism-core/integrations/work` | `@arnilo/prism-work/connectors` |
| `@arnilo/prism-core/integrations/work/microsoft365` | `@arnilo/prism-work/connectors/microsoft365` |
| `@arnilo/prism-core/integrations/work/google-workspace` | `@arnilo/prism-work/connectors/google-workspace` |
| `@arnilo/prism-core/integrations/work/drafts` | `@arnilo/prism-work/connectors/drafts` |
| `@arnilo/prism-coding-tools/document-reader` | `@arnilo/prism-work/document-reader` |

The coding `createReadTool({ documentReader })` injection seam is unchanged; pass the reader created by the new subpath. Core keeps its durable adapter behind `createPostgresEnterpriseState({ pool }).workIdempotency` at `@arnilo/prism-core/enterprise/postgres` with type-only structural coupling.

**Match work-idempotency conflicts by `code`, not by error class.** The portable codes are unchanged across the move — `ERR_PRISM_WORK_IDEMPOTENCY` for a rejected claim/transition and `ERR_PRISM_WORK_IDEMPOTENCY_CONFLICT` for a lost race or stale claim token — and a host that catches them by `error.code` (the pattern `docs/work-tools.md` documents) needs no change. The *class* is adapter-specific: `createMemoryIdempotencyStore()` throws `WorkToolError` (an upstream `Error` subclass) while the PostgreSQL adapter throws `EnterprisePostgresError`, since `@arnilo/prism-core` cannot depend on `@arnilo/prism-work` at runtime. A pre-existing adapter that caught the old import path's error by `instanceof` must switch to `code` matching; `packages/prism-core/src/enterprise/postgres/__tests__/work-idempotency.integration.test.ts` runs both adapters through the same conflict scenarios and asserts the two agree.

## 0.6.0 → 0.7.0 (host completeness, evidence, and capability boundaries)

**Prism 0.7.0 is a lockstep minor for all ten publishable packages.** Node `>=22` stays the floor; no import path was removed and no store schema changed, so a host that does not touch the ACP agent or the model-router facade upgrades by moving every `@arnilo/*` dependency and peer to `^0.7.0`. The full guide — per-item migration actions, opt-in activation, and rollback — is [migrate-to-0.7.md](migrate-to-0.7.md).

What a 0.6.0 host must check before upgrading:

- **Two hard refusals inside existing surfaces (the only host-breaking changes).** `@arnilo/prism-acp-agent` now matches `mcp.allow` destinations by WHATWG origin plus path-segment subtree (prefix lookalikes such as `https://mcp.example.com.attacker.invalid` no longer match, and allow entries with userinfo/query/fragment/ambiguous encodings fail `ConfigError` at parse time); `router.providerSource(model)` throws `ERR_PRISM_MODEL_ROUTER_ASYNC_REQUIRED` / `ERR_PRISM_MODEL_ROUTER_ASYNC_STATE` instead of silently bypassing budgets, rate limits, circuits, fallbacks, selection policies, or durable state — move those call sites to `await router.resolve(...)`. An ACP deployment without an explicit provider no longer silently runs `createMockProvider()`; mock mode is explicit.
- **Behavioral tightenings inside existing surfaces** (agent tool narrowing is monotonic per run, RAG queries are authorized in both legs, memory corrections/revocations propagate, import-fidelity reports replace silent drops, model-router/worker accounting is aggregated): these need a host read-through, not a code change.
- **Additive declarations only.** No export was removed in 0.7.0; the compat baselines were regenerated because existing declaration groups gained members (new fields on options/results and new subpath exports for the attention compiler, memory fabric, work scopes, and supervisor spawn tools).
- **Opt-in additions are inert by default**: attention compiler (`AgentConfig`/`RunOptions`), `@arnilo/prism-memory/fabric`, the observational-memory work-scope index, and the supervisor `spawn_agent`/`wait_agent`/`cancel_agent` tools. Omitted, request bytes, stores, and tool lists are unchanged.
- **Channel adapters (Telegram/Signal) are not in 0.7.0.**

## 0.5.6 → 0.6.0 (Node 22 floor; folds the never-published 0.5.7)

**Prism 0.6.0 requires Node `>=22`.** Every publishable package declares `"engines": { "node": ">=22" }`; a Node 20 host gets an `EBADENGINE` warning from npm (a hard failure under `engine-strict`) and an unsupported runtime. Node 20 reached upstream end-of-life on 2026-04-30, so the 0.6.0 line moves to Node 22 (maintenance LTS to 2027-04-30) while Node 24 stays the CI default (active LTS to 2028-04-30). The full 0.5.6 → 0.6.0 guide — third-party floors, the removed office peer, the additive host knobs, and upgrade/rollback steps — lives in [migrate-to-0.6.md](migrate-to-0.6.md).

What a 0.5.x host must check before upgrading:

- **Runtime.** Move the host process and any container image to Node 22.6+ (the docs/test harness strips TypeScript natively from 22.6; Node 22 LTS or later is the supported answer). `engines.node` is now `>=22`, so `npm install` fails closed on older runtimes with `engine-strict` enabled. (The Node floor retired in 0.12.0 — the manifests declare `engines.bun >=1.4.2`; see [history/retire-node-runtime.md](history/retire-node-runtime.md).)
- **CI legs.** The release workflow's compatibility leg is renamed `node20-compat` → `node22-compat` and runs on `node-version: "22"`; branch-protection required-check lists that name the old job id must be updated.
- **Development types.** `@types/node` (dev) moves `^20.19.0` → `^22.20.0` in the root and `@arnilo/prism-coding-tools`, tracking the declared floor. Hosts building Prism from source should not pin their own `@types/node` below 22 while the floor is `>=22`.
- **No migration step for Prism itself.** No import path, store schema, event shape, or public signature changed for the floor; it is one of the two host-visible deltas in this cut (`scripts/phase12-freeze-manifest.json` deviation `dev-006`), the other being the third-party peer floors and the removed `@arnilo/prism-office` `playwright-core` peer listed in [migrate-to-0.6.md](migrate-to-0.6.md#3-arniloprim-office-is-peer-free).

### Folded 0.5.7 content (no import, store, or event-shape break)

The 0.5.7 cut was never published, so its content ships in 0.6.0. Third-party ranges moved; hosts that pin these themselves must move with them:

- `pg` **`^8.22.0` → `^8.23.0`** — driver dependency of `@arnilo/prism-core/sessions/postgres` and `@arnilo/prism-memory`, and its optional peer in core. Hosts on 8.22 see a peer warning until they upgrade.
- `playwright-core` optional exact peer **`1.61.0` → `1.63.0`** in `@arnilo/prism-web-tools` (the exact pin is deliberate — browser control is version-sensitive, and the host still owns the browser binary/image). `@arnilo/prism-office` **drops** its optional `playwright-core` peer: no office subpath ever imported it at runtime (the diagrams embed takes a host-supplied iframe), so it becomes a devDependency behind the gated live draw.io test. Hosts that installed it for office can remove it.
- `@ai-sdk/provider` exact peer **`4.0.10` → `4.0.13`** in the historical AI SDK provider adapter. The supported-version matrix gained a `4.0.13` row; `4.0.3`, `4.0.4`, and `4.0.10` stay listed. Unlisted versions fail closed.
- `@nanonets/graft` optional peer **`^0.16.0` → `^0.16.0 || ^0.18.0`** in `@arnilo/prism-memory/graft` (upstream published no 0.17; both listed floors pass the offline peer-contract smoke).
- `@agentclientprotocol/sdk` exact pin **`1.3.0` → `1.4.0`** in `@arnilo/prism-hosts/ag-ui/acp` and `@arnilo/prism-acp-agent`. Wire protocol stays v1 (`PROTOCOL_VERSION === 1`); 1.4.0 stabilizes elicitation (the SDK's `unstable_createElicitation`/`unstable_completeElicitation` helpers become `createElicitation`/`completeElicitation`, wire method names unchanged — Prism never called the unstable helpers) and adds `compaction` session-update kinds, which Prism does not advertise or map.
- `@office-open/*` **`0.13.1` → `0.14.5`** in `@arnilo/prism-office`. Upstream made `parseDocument`/`parsePresentation`/`parseWorkbook` async; Prism's synchronous document adapters now call the new `parse*Sync` variants, so no Prism signature changed — but the office package requires the 0.14.5 line.
- `zod` **`^4.4.3` → `^4.6.2`** in `@arnilo/prism-extensions/mcp` (AG-UI's `^3.25.0 || ^4.0.0` peer range is unchanged and still admits it).
- `@biomejs/biome` dev **`2.5.11` → `2.5.13`** (lint/format only; 0 findings on the repo).

Dev-tooling and release-gate changes in the same cut (no host action required):

- **`@types/node` dev `^26.1.1` → `^20.19.0` at the 0.5.7 cut, then `^22.20.0` here.** Development types track the declared runtime floor, so a Node-22+-only API fails the build instead of compiling clean against a newer type surface. `docs/release-and-install.md` records the policy: the types package tracks the floor, and raising the floor is a support-matrix change (freeze manifest + CI legs), not a dependency bump. The `^20.19.0` pin immediately caught four runnable examples using `import.meta.main` (Node ≥22.18/≥24.2) on a Node-20 floor — they now use the house `import.meta.url === \`file://${process.argv[1]}\`` guard, so they no longer silently no-op below Node 22.18.
- **Node 20 floor removed in 0.6.0.** The never-published 0.5.7 deliberately kept `engines.node >=20` (both Node floors retired in 0.12.0) because dropping a supported line is a host-breaking support-matrix change that does not belong in a patch release; the 0.6.0 minor is the right vehicle (Node 22 is maintenance LTS to 2027-04-30, Node 24 active LTS to 2028-04-30).
- **Internal first-party ranges are gated at the cut version exactly.** `release.mjs validateRelease` (lockstep mode, which `release.mjs gate --lockstep --version` and the publish path both use) requires every `@arnilo/*` range to be the cut version (exact `0.6.0` or caret `^0.6.0`). A range that merely *satisfies* it — `^0.5.5` alongside `^0.5.6`, which is what the pre-cut tree carried — now fails the gate closed, because it lets two installs of the same release line resolve different first-party minors.

## 0.5.3 → 0.5.4 (export-shape break in `@arnilo/prism`)


Run-limit process ceilings split from host policy (plan 067). `HARD_RUN_LIMITS` shrinks to the two process-safety axes (`maxRequestBytes`/`maxResponseBytes`, 64 MiB) and `HARD_MAX_RUN_COST` is removed — delete imports; no replacement exists because product axes have no hard cap. `RunLimits` policy axes (turns, attempts, tool rounds/calls, wall time, tokens) now accept `number | null`, where `null` explicitly disables the axis and omitted keys keep the `DEFAULT_RUN_LIMITS` fence; byte axes reject `null`. Resolution stays narrowing-only (`null` acts as +Infinity), an omitted `maxProviderAttempts` lifts to at least a raised/disabled `maxTurns`, and the former `$10k` `maxCost` ceiling is gone (any finite non-negative amount is valid). `resolveRunLimits` returns the new `ResolvedRunLimits` type (policy axes `number | null`). Durable run state without a wall limit omits `deadlineAt`; older checkpoints carrying one still resume with it. `DEFAULT_RUN_LIMITS` values and all breach semantics are unchanged.

## 0.5.2 → 0.5.3 (additive)


Content-only tool results fold onto `tool_result.result` at construction. Serializers join sibling `type:text` blocks when `result` is missing, so coding tools that return `content` (not `value`) no longer reach the model as JSON `"null"`. No import, store, or peer-range break; bump `@arnilo/prism*` to `^0.5.3`.

## 0.5.1 → 0.5.2 (additive)


Stream tokens coalesce on persist (adjacent `text`/`thinking` deltas merge). Replay serializers join those parts with an empty string instead of a newline. No import, store, or peer-range break; bump `@arnilo/prism*` to `^0.5.2`.

## 0.5.0 → 0.5.1 (additive)


Kernel constructs valid provider requests: session correlation, default cache breakpoints, and `thinkingLevel` on `AgentConfig` / `RunOptions`. Hosts may drop a host-side `createSessionCachePolicy` overlay. OpenCode Go raw `generate` without `sessionId` throws `ProviderRequirementError` (`ERR_PRISM_PROVIDER_REQUIREMENT`) before fetch instead of an upstream 400. Observational memory uses derived `om:{session.id}`; LLM compaction uses the agent session id. See [migrate-to-0.5.md](migrate-to-0.5.md#8-provider-request-construction--additive-plan-066--051).

## What it does


Prism 0.0.6 preserves documented 0.0.3 agent construction except for two intentional Phase 3 public-API cleanups:

1. **`session.run()` / `session.prompt()` return `AgentRunResult`** and `session.stream()` starts one owned run after subscribing. Callers that ignored the previous `Promise<void>` keep working; failed/aborted runs reject with `AgentRunError` (`.result` attached).
2. **`AgentConfig.extensions` / `settings` / `credentials` are removed.** Wire extensions through `createExtensionKernel()`, read settings in the host, and pass credential resolvers to the provider edge.

## When to use it


Read this page when:

- you are taking an app from the `createMemorySessionStore()` / `createJsonlSessionStore()` path to a multi-process, multi-tenant, or durable database backend;
- you are hardening an agent that previously relied on "every scoped tool/skill is active" and need to name capabilities explicitly;
- you are adopting 0.0.6 persistence, checkpoints/leases, workflows, structured output, multimodality, or explicit tool safety for the first time.

If you are new to Prism, start at [Session stores](../packages/extensions/store-jsonl/README.md) and [Agent/session runtime](agent.md) instead.

## Inputs / request


There is no runtime import for this page. The migrations below use these surfaces:

| Surface | Where | Migration role |
| --- | --- | --- |
| `SessionStore` | `@arnilo/prism` | Runtime seam swapped from memory/JSONL to DB. |
| `createSqlitePersistence` | `@arnilo/prism-session-store-sqlite` | Local durable session, ledger, query, checkpoint, and lease adapter. |
| `createPostgresPersistence` | `@arnilo/prism-session-store-postgres` | Multi-process pooled persistence with advisory-lock migrations. |
| `ProductionPersistenceStore` | `@arnilo/prism` | Adapter-facing contract for paginated, multi-tenant reads (`query*`, optional `readBranchPath`). |
| `RunLedger` / `RunLedgerRecord` | `@arnilo/prism` | Durable run/event/tool-call/usage ledger attached via `AgentConfig.runLedger` / `RunOptions.runLedger`. |
| `SessionAppendOptions` / `SessionAppendConflictError` / `SessionBranchHandle` | `@arnilo/prism` | Atomic append, retry dedup, durable branch handles. |
| `AgentDefinition.tools` / `skills` | `@arnilo/prism` | Named, fail-closed capability activation (Phase 38). |
| `activateAllCapabilities` | — | Removed in 0.13.0 (plan 215 Task 27). List `tools` / `skills` by name. |

## Outputs / response / events


These migrations are configuration swaps: they do not add `AgentEvent` variants or change runtime event order. The observable differences are:

- reads come from a database instead of an in-memory map / JSONL file;
- branches are addressable by a storable `(sessionId, leafId)` handle;
- a run leaves durable `RunRecord` / `AgentEventRecord` / `ToolCallRecord` / `UsageRecord` rows;
- an agent with omitted `tools`/`skills` activates **no** capabilities instead of every in-scope one.

## Request/response example


Persistence migration (before/after):

```json
// Before — development SessionStore, single process, no ledger.
{
  "store": "createMemorySessionStore() | createJsonlSessionStore(path)",
  "runLedger": null,
  "ownership": null
}
```

```json
// After — host-implemented database-backed adapter + durable ledger.
{
  "store": "createDbSessionStore({ pool })",
  "runLedger": "createDbRunLedger({ pool })",
  "ownership": { "tenantId": "t1", "accountId": "a1", "userId": "u1" }
}
```

Capability migration (before/after):

```json
// Before (pre-Phase 38) — omitted tools/skills could receive every scoped capability.
{ "name": "doc", "model": "openai/gpt-4o" }

// After — explicit names; omitted means none.
{ "name": "doc", "model": "openai/gpt-4o", "tools": ["read"], "skills": ["brief"] }
```

## Implementation example


### Migration 1 — in-memory / JSONL → database-backed persistence

Runnable references: [`examples/workflow-sqlite-resume.ts`](../examples/workflow-sqlite-resume.ts), credential-gated [`examples/workflow-postgres-resume.ts`](../examples/workflow-postgres-resume.ts), and the network-free custom-adapter example [`examples/external-app-db-backed.ts`](../examples/external-app-db-backed.ts).

Step 1: replace the development store with a first-party adapter. Use PostgreSQL instead when multiple processes or sustained concurrent writers matter.

```ts
// Before: development store, single process.
import { createJsonlSessionStore } from "@arnilo/prism/node/session-store-jsonl";
const oldStore = createJsonlSessionStore("./sessions.jsonl");

// After: local durable adapter. The same object implements SessionStore,
// RunLedger, ProductionPersistenceStore, checkpoints, and leases.
import { createSqlitePersistence } from "@arnilo/prism-session-store-sqlite";
const store = createSqlitePersistence({ filename: "./prism.db" });
```

Custom adapters remain supported through `SessionStore` / `ProductionPersistenceStore`; implement indexed `readBranchPath()` rather than full-session scans.

Step 2: optionally attach a durable run/event/tool/usage ledger and ownership scope so a process exit leaves enough to resume and bill:

```ts
import { createAgent, type RunLedger } from "@arnilo/prism";

const runLedger: RunLedger = {
  // appendRun / appendEvent / appendToolCall / appendUsage — redact before storage, preserve per-run order
  async appendRun(record) { /* insert prism_runs */ },
  async appendEvent(record) { /* insert prism_agent_events with monotonic sequence per run_id */ },
  async appendToolCall(record) { /* insert prism_tool_calls */ },
  async appendUsage(record) { /* insert prism_usage */ },
};

const agent = createAgent({
  model,
  provider,
  store,
  runLedger,
  ownership: { tenantId: "t1", accountId: "a1", userId: "u1" },
});
```

Step 3: store branch handles `(sessionId, leafId)` in your app state and use checkout to move an existing session to a previous or sibling leaf. The runtime's branch helpers (`getSessionBranchEntries`, `rebuildSessionContext`) consume `readBranchPath` so large sessions never require a full `list(sessionId)` load.

What you leave behind and why:

- `createMemorySessionStore()` — process-local maps; lost on restart, no cross-process locking. Keep for tests.
- `createJsonlSessionStore()` — single-process file adapter; reads are linear in file size, no cross-process lock, no durable idempotency table, two writers to the same file can race. Keep for local/dev only.

Prism 0.0.5 persistence adapters automatically apply additive schema step `002_usage_scope`, then `003_run_feedback`. Migration 003 creates immutable owned run/trace feedback with a run FK, cascade deletion, JSON tag/scorer/evaluation ID lists, and owner/run/trace cursor indexes. Existing rows are unchanged. Custom adapters may omit optional `ProductionPersistenceStore.feedback`; adopters implement `RunFeedbackStore` append/query/delete semantics and must verify exact linked-run ownership before insert.

Plan 201 adds optional `ProductionPersistenceStore.evaluations?: EvaluationStore` and
`experiments?: ExperimentReportStore`. The evaluation contracts and experiment summary contracts
are kernel types from `@arnilo/prism`; import memory implementations from
`@arnilo/prism-extensions/store-codecs`. This replaces evals' former type and memory-store exports without
aliases. Queries match all ownership fields exactly; unscoped queries see only unowned records.
Experiment summaries are capped at 1 MiB and retain numeric aggregate statistics and item scorer
means, without item input/output, reasons, or record metadata. `experiments.latest` finds the newest
matching dataset/owner and optional manifest fields. SQL adapters may omit these capabilities until
they implement the tables; existing adapters remain structurally valid.


See [Database persistence](../packages/extensions/store-sqlite/README.md) for the full reference schema, indexes, conditional-append transaction pattern, retention, and NoSQL mapping; [Session stores](../packages/extensions/store-jsonl/README.md) for the `SessionStore` contract and branch helpers; [Session stores and branching](agent.md) for branch semantics; [Runs and usage ledger](events.md) for the `RunLedger` record shapes and ordering rules.

### Migration 2 — permissive capability defaults → explicit capability activation

Pre-Phase 38 behavior could treat an omitted `tools` list as "every scoped tool"; some hosts also expected all scoped skills to be available. Phase 38 changes the safe default: omitted `tools` and omitted `skills` mean no active capabilities.

```ts
import { resolveAgentDefinition } from "@arnilo/prism";

// Before: omitted tools could receive every scoped tool.
resolveAgentDefinition({ name: "doc", model: "openai/gpt-4o" }, context);

// After: list the capabilities this agent may use.
resolveAgentDefinition(
  { name: "doc", model: "openai/gpt-4o", tools: ["read"], skills: ["brief"] },
  context,
);
```

List capability names explicitly (the 0.12 `activateAllCapabilities` opt-in is removed in 0.13.0) and use strict contribution registries so a third-party package cannot silently shadow a capability name:

```ts
import { createContributionRegistries } from "@arnilo/prism";

const registries = createContributionRegistries({ duplicate: "error" });
```

Runtime skill activation remains explicit: `RunOptions.activeSkills` narrows per run after an agent has a skill registry configured, and `Skill.toolNames` is enforced fail-closed before the first provider turn. See [Agent definitions](agent.md), [Context and skills](../packages/extensions/context-files/README.md), and [Contribution registries](packages.md) for the full capability semantics.

## Extension and configuration notes


- **Persistence remains host-configured.** Optional SQLite/PostgreSQL packages ship adapters and versioned setup, but hosts choose connection paths/pools, TLS, credentials, retention, tenant policy, and lifecycle. Core only consumes `SessionStore`, `RunLedger`, feedback, checkpoint, and lease contracts.
- **`RunLedger` is not a `SessionStore` replacement.** Messages, branches, and session entries still flow through `SessionStore.append()`; the ledger records run/event/tool/usage facts. See [Runs and usage ledger](events.md).
- **Capability activation is config over code.** Every seam lives on `AgentDefinition` / `AgentDefinitionResolutionContext` / `RunOptions`; no auto-activation, no privilege grant. A declaration cannot grant permissions or bypass `toolNames`.
- **Migration order is decoupled.** You can adopt database persistence without changing capability activation, and vice versa. Both migrations are independent config swaps.
- **Strict duplicate mode for new registries.** `createContributionRegistries({ duplicate: "error" })` makes a third-party package fail loud instead of silently shadowing a capability name during migration.

## Security and performance notes


- **Never store provider credentials or secrets in the persistence contract.** `ProductionPersistenceStore`, `RunLedger`, `AgentEventRecord`, `ToolCallRecord`, `UsageRecord`, and `AgentDefinitionRecord` never require API keys, resolvers, or provider instances. Redact `SessionEntry` / event / tool-call / usage payloads before storage; the runtime redacts `AgentEvent`s via `redactAgentEvent` and ledger records via `redactRunLedgerRecord` before calling the adapter.
- **JSONL is a development-only adapter.** No cross-process lock, no durable idempotency table, no tenant isolation, no retention enforcement, no migrations. Do not use it as a production multi-writer store.
- **Avoid full-session scans in production.** Implement `readBranchPath(query)` with a recursive CTE / ancestor query and cursor-paginate `query*` from indexed columns. `list(sessionId)` + in-memory parent walk is the development fallback only.
- **`toolNames` enforcement is fail-closed.** A skill demanding an inactive tool throws at activation, before any provider turn — for both the old and new migration paths.

## Related APIs


- [Evaluations](../packages/hosts/evals/README.md): optional `@arnilo/prism-hosts/evals` scorers/datasets/experiments over `AgentRunResult`.
- [Provider kit](provider-kit.md): shared foundation for building model provider packages on `@arnilo/prism/provider-kit`.
- [Working and semantic memory](../packages/memory/system/README.md): optional `@arnilo/prism-memory` working/semantic recall primitives.
- [Retrieval-augmented generation](../packages/knowledge/rag/README.md): optional text/Markdown chunk, index, retrieval, and citation helpers.
- [Web-standard server handler](host.md): optional authorized agent/workflow HTTP routes.
- [Supervisor delegation](../packages/extensions/delegate/README.md) and [A2A interoperability](../packages/hosts/ag-ui/README.md): optional install only; core agent/workflow behavior is unchanged. Child factories now receive package-derived memory IDs and narrowing permission, while remote endpoints require exact HTTPS origin allow-lists.
- [MCP client/server exposure](../packages/extensions/mcp/README.md): selected MCP tools/commands and bounded Web transport.
- [Database persistence](../packages/extensions/store-sqlite/README.md): production contracts, reference schema, indexes, conditional append, retention, migrations, and custom adapters.
- [SQLite persistence](../packages/extensions/store-sqlite/README.md): local durable first-party adapter and writer ceiling.
- [PostgreSQL persistence](../packages/extensions/store-postgres/README.md): pooled multi-process adapter, TLS/pool ownership, and live gate.
- [Session stores](../packages/extensions/store-jsonl/README.md): `SessionStore` contract, `SessionAppendOptions`, `SessionAppendConflictError`, branch handles, `readBranchPath`.
- [Session stores and branching](agent.md): detailed branch semantics and helper reference.
- [Runs and usage ledger](events.md): `RunLedger` record shapes, redaction, and event/usage ordering.
- [Node JSONL session store](../packages/extensions/store-jsonl/README.md): development-only JSONL adapter and its limits.
- [Agent definitions](agent.md): declarative `AgentDefinition`, `resolveAgentDefinition`, and the explicit-capability-activation migration.
- [Context and skills](../packages/extensions/context-files/README.md): `RunOptions.activeSkills`, `Skill.context`, `toolNames` enforcement.
- [Contribution registries](packages.md): strict `duplicate: "error"` mode for capability shadowing prevention.
- [Release and install](release.md): packaged surfaces and the offline test budget that gate these migrations.

Historical release migrations live in [history/](history/README.md).
