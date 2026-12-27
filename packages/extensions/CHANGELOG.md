# Changelog

## [Unreleased]

## [0.17.0] (release candidate)

- **Changed (plan 223 Task 1):** `./compaction`: at the default `maxKeptShare`, a tool round the model has not read yet stays whole while it fits 60% of the model's input cap. Before, a round over 40% was dropped, and the model read the same files again. A `maxKeptShare` of your own is still the bound, and a compaction after a provider refused the request for size keeps to 40%.
- **Fixed (plan 223 Task 1):** `./compaction`: the kept tail never starts on a tool result whose call was summarized, also when a suspension's own entries sit between the two.
- **Fixed (plan 278 Task 9.1):** a key named `__proto__` is no longer lost. `./approval` shows it in the prompt; `./hooks-json` runs `PreToolUse` again when it is added to a call; `./guardrail-packs` and `./governance` keep and redact it; `./workflows` covers it in hashes and size limits.
- **Changed (plan 278 Task 3):** `./store-sqlite`: a value SQLite cannot bind (an object, array, `Date`, function or `DataView`) is refused with a `TypeError` that names its position and type, before the statement runs.
- **Added (plan 277 Task 9):** `./hooks-json`: the Claude name `WebFetch` also matches the new `web_crawl` tool, so a hook that denies `WebFetch` denies a crawl.
- **Added (plan 276 Task 7):** `./workflows`: `fanOut({ settle: "all" })` runs every item and returns one `{ ok: true, value }` or `{ ok: false, error: { message, code? } }` per item (type `FanOutItemOutcome`); `settle: "failFast"` stays the default. `itemRetries` runs a failed item again in its own slot with the node's `retryBackoff`. With `checkpoints`, each finished item is recorded (type `WorkflowNodeItemRecord`), so a resume runs only the rest; `checkpointItems: false` turns that off. Cost: one checkpoint write per finished item.
- **Added (plan 276 Task 8):** `./workflows`: `speculate({ attempts, node, check, select?, merge? })` runs one `agentNode` several times, each in its own worktree, checks every attempt with host code, merges the one host code picks and removes the others. With `checkpoints`, a resume runs only unfinished attempts and never picks again. Codes: `ERR_PRISM_WORKFLOW_NO_ATTEMPT_PASSED`, `ERR_PRISM_WORKFLOW_ATTEMPT_CONFLICT`, `merge_target_missing`. Cost: `attempts` times the node's model calls, and two checkpoint writes per attempt plus two.
- **Added (plan 276 Task 9):** `./workflows`: `ctx.scratchpad`, one shared scratchpad per run for nodes, fan-out items, speculative attempts, nested workflows and the `scratchpad` tool of agent nodes, when the delegate package is loaded. With `scratchpad: { persist: true }` it is saved when the run suspends and read back on resume.
- **Added (plan 276 Task 10):** `./workflows`: human-step deadlines. `humanGate({ timeoutMs, onTimeout })` and `suspend({ timeoutMs, onTimeout })` apply `"fail"` (default), `"pass"` or, for a gate, `{ route }` when nobody answers in time. A durable suspension stores `deadlineAt`; a late approval becomes the timeout outcome, a late denial still denies. `listPendingHumanSteps` pages through the steps that suspended runs wait for, and `expireHumanSteps` resumes the ones past their deadline; both match `ownership` exactly. `RunWorkflowOptions.now` sets the clock.
- **Added (plan 276 Task 11):** `./workflows`: `cancelWorkflow` stops a run from any process that shares its store. The run ends with the new status `cancelled`; a suspended, failed or interrupted run ends when it is resumed. Agent jobs report `cancelled` too.
- **Added (plan 276 Task 12):** `./workflows`: `defineWorkflow({ migrations })` lets `resumeWorkflow` continue a run of an earlier `revision`. A migration maps old node ids to new ones, or drops them, and may replace the state; migrations chain through `to`. One that fails, or gives a run that does not fit, throws `ERR_PRISM_WORKFLOW_MIGRATION` and leaves the stored run unchanged. Checkpoints now record `revision`; runs saved without one cannot be migrated.
- **Added (plan 276 Task 13):** `./workflows`: `compensate(ctx, output)` on function, agent, nested workflow, fan-out and loop steps undoes completed steps, newest first, when a run ends failed, denied or cancelled. The result, or the error a failed run throws, carries `compensation: { ran, failed }`.
- **Added (plan 276 Task 15):** `./workflows`: the `workflows.targets` service (`WORKFLOW_TARGETS_SERVICE`), where a host registers workflows and jobs that another package may start by name.
- **Added (plan 276 Task 15):** `./schedules`: new subpath. It starts workflows and jobs registered with `workflows.targets` on a five-field cron expression or a package event. With a `leases` service one agent starts each cron tick; without one, every agent that loads the package does, and a status note says so. Missed ticks are not replayed. For stored schedules with history, use `createScheduler` in `@arnilo/prism-hosts/headless`.
- **Added (plan 276 Task 9):** `./delegate`: opt-in `scratchpad` tool and a `scratchpad` service. A session and every child it delegates to share up to 256 keys (64 KiB per value, 1 MiB in total; the host sets the caps with `scratchpad: { maxKeys, maxValueBytes, maxScopeBytes }`). It survives `agent.reload()` and is dropped when the root session closes, or saved to the `checkpoints` service with `scratchpad: { persist: true }`.
- **Added (plan 276 Tasks 3 and 4):** `./delegate`: child `limits` accept `maxHookTimeMs` and `maxToolResultBytes`.
- **Added (plan 276 Task 16):** `./model-router`: `sticky: true` keeps a session on the model that last answered it, while its circuit, rate limit and budget admit it. The choice is kept per session and identity and dropped when the session closes. `select: "tier"` tries candidates by descending `tier` (an integer on `{ provider, model, tier }`); ties keep their order and a candidate without a tier comes last.
- **Added (plan 276 Task 16):** `./model-router`: one more `router.decision` event with `probe: true` and an `outcome` when the probe call of a half-open circuit ends. Filter on `probe` when you count decisions. `./observability` counts these probes as `prism.router.probe` by provider, model and outcome, also without a tracer.
- **Added (plan 276 Task 5):** `./store-sqlite`, `./store-postgres`: full tool results (`putToolResult`, `readToolResult`; the `toolResults` capability), one row each in `prism_tool_results`, encrypted when the store is, separated by row-level security, and deleted with the session. Migration `025_tool_results` (`PERSISTENCE_SCHEMA_VERSION` 25), with `ROLLBACK_025_TOOL_RESULTS` (SQLite) and `buildRollback025Ddl(schema)` (Postgres). The rollback drops the stored tool results.
- **Added (plan 276 Task 5):** `./store-jsonl`: the same capability. A result is one file, `<sessionId>.results/<32 hex digits>.json`, beside the session file and with its mode. `deleteSession` removes the directory, and now waits for the writes already queued on the same store instance. Back it up or move it together with the session file.
- **Behavior-changing (plan 276 Task 10):** `./workflows`: `timeoutMs` on a `humanGate` is the person's deadline. It used to fail the whole run with `ERR_PRISM_WORKFLOW_NODE_TIMEOUT`; now the gate fails with reason `timeout` and routes back, unless `onTimeout` says otherwise. It also counts while the run is suspended.
- **Behavior-changing (plan 276 Task 8):** `./workflows`: `WorkflowNodeKind` includes `speculate`; an exhaustive switch over node kinds needs a new case.
- **Behavior-changing (plan 276 Task 7):** `./workflows`: a `retries` attempt of a durable `fanOut`, and a resume of a failed run, reuse the items that succeeded instead of running every item again. An item output that would pass `maxNodeOutputBytes` or `maxCheckpointBytes` (the lower of the workflow's and the checkpoint adapter's limit) fails that item with `ERR_PRISM_WORKFLOW_CHECKPOINT_BOUNDS`. Each record adds about 90 bytes to its output, so many small items that fitted before can now reach `maxCheckpointBytes`. `checkpointItems: false` restores the old behavior.
- **Behavior-changing (plan 276 Tasks 11 and 13):** `./workflows`: `WorkflowRunStatus`, `AgentJobStatus` and `AgentJobStopReason` include `cancelled`; an exhaustive switch over them needs a new case. A cancelled run and a run that undoes steps are stored with checkpoint `schemaVersion` 3, which earlier versions refuse to read. Update every process that resumes runs first.
- **Changed (plan 276 Task 10):** `./workflows`: `resumeWorkflow` refuses a `resume.decision` other than `approve`, `deny` or `expire`.
- **Changed (plan 276 Task 11):** `./observability`: `summarizeSession` reports `cancelled` when a run was cancelled.
- **Changed (plan 276 Task 5):** `./store-codecs`, `./store-sqlite`, `./store-postgres`: session archives are written as `prism-session-archive-v2`, which includes stored tool results. `readSessionArchive` still reads v1 files.
- **Behavior-changing (plan 276 Task 5):** `./store-postgres`: with `rowLevelSecurity`, run the statements of `postgresRowLevelSecurityDdl` again after the upgrade. Until then the store refuses to open.
- **Fixed (plan 276 Tasks 10–12):** `./workflows`: aborting a run ends a `humanGate` that waits for an answer in the UI; before, the run hung until the person answered. When the signal aborted during a resume that denied a step, the run was stored as `aborted` and the next resume could run the steps behind the denied one; it now ends `denied`. A routed, gated or cyclic run that failed, was resumed and then suspended no longer runs an unselected branch on the next resume, and a node that was stopped because another node failed runs again on resume instead of being skipped.
- **Fixed (plan 276 Task 7):** `./workflows`: on a resume, a `fanOut` item routed to a `workflowNode` whose item has changed starts a new child run instead of returning the old item's result.
- **Fixed (plan 276 Task 16):** `./model-router`: a package's own model call, and the last candidate of a request, could be sent to another configured model when their circuit was open. A provider failure reported as an `error` event after output, or on the last candidate, now counts against that model's circuit; before, it was recorded as an early close, so the circuit never opened. A context overflow with no fallback left does not count, because the kernel compacts and sends the request again.
- **Added (plan 274):** `./mcp`: each server takes `tools: { allow?, deny? }` (remote names, `*` wildcard, `deny` wins), `pins` (remote tool name to `sha256:<hex>`) and `pinMode` (`"listed"` or `"strict"`). A withheld tool is never offered, and a pinned tool whose definition changed is withheld with one `warn` note per change. The new command `mcp:pins { id }` prints the current digests. `McpToolBridge.toolDigests` exposes them to hosts that build their own bridge.
- **Added (plan 274):** `./mcp`: `registry: { allow }` is an organisation allow-list in a subset of the MCP Registry `server.json`, `registryMode` is `"enforce"` (default) or `"warn"`, and each server takes `registryName`. A server that does not match its entry is `disabled` with `reason: "outside_registry"` before the trust prompt; no process starts and no connection opens.
- **Added (plan 274):** `./mcp`: `servers[].resources` (`true`, or `{ allow?, deny? }` URI prefixes) registers two model tools, `mcp_resources_list` and `mcp_resource_read`. The model reads only what a server lists, by `uri` or by a listed `template` with `arguments`, and both results are marked `untrusted_external`. Off by default.
- **Added (plan 274):** `./mcp`: `servers[].prompts: true` registers each prompt a server lists as the agent command `mcp:<id>:<prompt>`. It returns the prompt's messages for the host to submit.
- **Added (plan 274):** `./mcp`: `McpCapabilityBridge` gains `listResourceTemplates()`, and its methods take `{ signal }`. It now also exposes `isClosed`, `protocolEra`, `protocolVersion` and `apps`.
- **Added (plan 274):** `./mcp`: `limits.maxCapabilityItems` (default 500) bounds each list of resources, resource templates and prompts, and the prompt commands per server.
- **Changed (plan 274):** `./mcp`: the identity digest of a bridged tool now also covers `outputSchema` and ignores the order of schema keys. A server that changes a tool's output schema after listing gets `MCP tool definition changed` on calls through the old definition. Nothing stored before this release is affected.
- **Changed (plan 274):** `./mcp`: `listResources()` and `listPrompts()` of `connectMcpCapabilities()` keep their answer for `listCacheTtlMs` (default 30 s), until the server sends its list-changed notification, or until `refresh()`. Migration: call `refresh()` first when a host needs a fresh list. Each request now ends after `callTimeoutMs`. Code that implements `McpCapabilityBridge` itself must add `listResourceTemplates()`.
- **Changed (plan 274):** `./mcp`: `tools` on a closed capability bridge throws `McpBridgeClosedError` also when the server has no tools, as the tool bridge does.
- **Changed (plan 274):** `./mcp`: `maxJsonDepth` and `maxJsonProperties` now also apply to the resource and prompt answers of `connectMcpCapabilities()`, which had fixed bounds of 64 and 10,000. The defaults are the same.
- **Fixed (plan 274):** `./mcp`: the capability bridge reports a lost connection for a server without tools, applies `maxCapabilityPages` from the first page, and refreshes its tools after `tools/list_changed` on 2025-protocol servers.
- **Fixed (plan 274):** `./mcp`: a `tools/list_changed` that arrives while the tools are being listed is no longer lost.
- **Fixed (plan 274):** `./mcp`: a JSON-RPC error whose text looks like a network failure no longer closes the connection.
- **Security (plan 274):** `./mcp`: a project manifest that sets `tools`, `pins` or `pinMode` on a server fails the load (`config_scope_denied`), and `registry` and `registryMode` are refused from both project and user manifests. `mcpServerFingerprint` covers `tools`, `pins` and `pinMode` when they are set, so a project entry that repeats a user's server without its limits asks for trust again. Fingerprints of servers without these fields do not change, so no migration is needed.
- **Security (plan 274):** `./mcp`: a project manifest that sets `resources` lists fails the load (`config_scope_denied`). `mcpServerFingerprint` covers `resources` when it is set, so a project entry that turns resources on, or drops a user's lists, asks for trust again. Fingerprints of servers without the field do not change.
- **Security (plan 274):** `./mcp`: a `deny` resource prefix also covers a URI whose `.` segment, user info or empty port only shows after percent-decoding.
- **Added (plan 273 Task 3):** `./governance` accepts `budgets` and `budgetStore`. Turns, package model calls and decision calls are charged at the kernel's price. `maxRuns` counts every new run except a child run that reports to its running parent through `chargeTo`. Owner ids missing on the session come from the verified identity. A store that does not answer within 5 seconds counts as failed, and the request is denied (allowed in observe mode). New exports: `createMemoryGovernanceBudgetStore`, `governanceBudgetStoreConformance`, `GovernanceBudgetError`, `GOVERNANCE_BUDGET_CODE`, `GOVERNANCE_BUDGETS_SERVICE`.
- **Added (plan 273 Task 4):** `./observability`: `gen_ai.conversation.id` on spans; with `content: "metadata"` also `gen_ai.response.model`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens`, `prism.response.request_id`, `prism.cost` and `prism.cost.currency`. A `prism.cost` counter covers turns, package model calls and decision calls; group it by currency, it has no unit. `metricLabels: { tenant: true }` adds the tenant id. `content: "redacted"` exports the run's input, its last answer, and tool arguments and results as the `tool.result` hooks left them, cut to `maxContentEventBytes` (default 8,192). The redactor removes known secrets, not personal data.
- **Added (plan 273 Task 5):** `./observability`: `export: { otlp: { endpoint, headers, protocol, signals }, shutdownTimeoutMs }` sends spans and metrics to an OTLP collector. It needs five optional OpenTelemetry packages and `@opentelemetry/api` 1.10 or later, and reads no `OTEL_*` variable.
- **Security, behavior-changing (plan 273 Tasks 4 and 5):** `./observability`: a project manifest can no longer set `content`, `fieldPolicy`, `usageMetadata` or the new `maxContentEventBytes`, `metricLabels` and `export` (`config_scope_denied`). The package declares the `credentials` and `session-state` capabilities and holds each only while `export` or `content: "redacted"` is set.
- **Changed (plan 273):** `./model-router` charges its rate limit, budget and circuit once when a native token count stops a request and it is sent again. `./delegate` and `./workflows` no longer return an earlier message as the answer of a refused child. `./guardrail-packs` keeps citations through streaming holdback and drops them when a rule changes the text. `./compaction` summaries include provider-run tools without raw vendor data. `./delegate` children accept `limits.maxCost.unpriced`.
- **Security, behavior-changing (plan 275):** `./guardrail-packs`: `coding-standard` and `validation-respect` cover the new coding tools `apply_patch` (every file its diff names; two new rules, `no-unrelated-patches` and `no-test-patches`), `notebook_edit`, and `rename_symbol` (its `path` only). `./hooks-json`: Claude matchers `Edit`, `MultiEdit`, and `Write` match `apply_patch`, `Edit` matches `rename_symbol`, and `NotebookEdit` matches `notebook_edit`.
- **Run trace ids and schema v19 (`019_run_trace_id`, plan 269 Task 2):** `@arnilo/prism-extensions/store-codecs`, `@arnilo/prism-extensions/store-sqlite` and `@arnilo/prism-extensions/store-postgres`: `PERSISTENCE_SCHEMA_VERSION` advances to 19; all four ledger tables (`prism_runs`, `prism_agent_events`, `prism_tool_calls`, `prism_usage`) gain a nullable `trace_id` column, `prism_runs` gains `prism_runs_tenant_trace_idx (tenant_id, trace_id)` for `queryRuns({ traceId })`, and the row codecs round-trip `traceId`. Exported rollbacks: `ROLLBACK_019_RUN_TRACE_ID` (SQLite) and `buildRollback019Ddl(schema)` (PostgreSQL). `@arnilo/prism-extensions/observability`: `PrismTracer.startSpan` accepts a W3C `traceId`; `run.started.traceId` becomes the OpenTelemetry run span's trace id when W3C-shaped (32 lowercase hex, not all zeros), else attribute `prism.trace_id`; `wrapOpenTelemetryApi` uses `trace.setSpanContext`.
- **Performance, breaking for direct callers (plan 267 Task 7):** `./hooks-json`: the re-check before every hook spawn hashes pinned scripts asynchronously (`hookCommandHash` stays synchronous for hosts computing pins), and an oversized `additionalContext` spills asynchronously: `ContextQueue.drain()` returns `Promise<string>` and `SpillDir.path()`/`dispose()` return promises. `./keyring`: the encrypted store stats, reads, locks and writes its file asynchronously on every resolve and write; `createFileCredentialStore` stays synchronous by contract. `./approval` awaits the `coding.targets` service, which may now return a promise.
- **Fix, behavior-changing (plan 267 Task 6):** `./delegate`: when an isolated child's uncommitted edits cannot be recorded on its kept branch, the worktree is kept (not disposed) and the merge says so: `DelegationMerge` gains `unrecorded?: DelegationUnrecorded` (`{ error, worktree }`, new type export), the tool text names the kept worktree, and a parent-close settle emits a `warn` status note. Before, the failure was dropped and the worktree holding the only copy of the edits was deleted. **Changed:** every bare error swallow in the extensions names its reason with `ignore(reason)` from `@arnilo/prism/util`.
- **Removed (plan 267 Task 5):** `./store-sqlite` and `./store-postgres`: `verifyMigrationIdempotency`. It read the applied-migration list twice and compared the reads, which proved nothing, so store open now skips it and does two fewer migration-table reads. Check a database with `assertSqliteSchemaReady`/`assertPostgresSchemaReady`. The workflows-internal `isNodeTimeoutError` (no caller, not on the entry) is deleted.
- **Changed (plan 267 Task 4):** the packages' private copies of `errorMessage`, `isRecord`, `utf8ByteLength` and the UTF-8 byte cut are gone; they import `errorMessage`, `isRecord`, `utf8ByteLength` and `clipUtf8` from the kernel's `@arnilo/prism/util`. Needs the kernel release that ships `@arnilo/prism/util`; the release that publishes Phase 21 raises the `@arnilo/prism` peer range with the kernel version. One visible difference: an error that is not an `Error` but carries a string `message` now reports that message instead of `[object Object]` (`./context-files`, `./governance` audit export, `./keyring`, `./store-jsonl`, `./workflows`).

## [0.16.0] (2026-12-15)

- **Breaking (plan 260.1 Task 5):** migrated all first-party extension packages to kernel API level **3** (`requires: { api: 3 }`). See `docs/migration.md` for removed exports (`formatFoldedToolResult`, `governancePackage`, `defaultHookOutputDir`) and updated signatures.
- **Changed (plan 259 Task 14):** `./guardrail-packs`: `tool.call` guardrails are built once per session and rebuilt only when the persisted pack state changes (a `session.closed` observer drops them), not on every call; `tool_call` and content patterns share one compile path and one 4 KiB bound (`MAX_PATTERN_BYTES`, now in `patterns.ts`); the `tripwire` doc says what it does on `tool_call` (denies the call; the run goes on). Decisions unchanged.
- **Fix, behavior-changing (plan 259 Task 12):** `./observability`: `run.suspended` ends the run's spans `ok` with `prism.run.suspended: true` and records the agent duration with `prism.run.outcome: "suspended"` (it ended them `error` and dropped the sample); `decision.resolved` ends nothing. `gen_ai.response.finish_reasons` is a string array. A timeline past `maxSteps` drops later steps and reports `truncated: true` and `droppedSteps` instead of throwing `ERR_PRISM_TIMELINE_BOUNDS`. Added `PrismAttributeValue`; `PrismSpan.setAttribute` and `RecordedSpan.attributes` take it; `SpanTracker.finish`/`finishWhere` take `attributes?` and `finishWhere` takes the status. `handleAgentEvent` dispatches through a handler table.
- **Security, behavior-changing (plan 259 Task 11):** `./keyring`: vault and KMS envelopes are version 2 and bind associated data (label + KDF fields / label + wrapped DEK); version 1 still decrypts and a vault upgrades on its next write. `DEFAULT_SCRYPT_N` 2^15 → 2^17 (`MIN_SCRYPT_N` unchanged). The KMS DEK is zeroed when `wrapKey` throws. Credential-file writes fsync the file and the directory. The encrypted and plaintext stores share one store body (`vault-store.ts`).
- **Fix, Security (plan 259 Task 10):** `./mcp`: a failed OAuth record write fails only its own save (the next write still runs, so a rotated refresh token lands after a keychain failure) and notes a `warn` naming the server and `ERR_PRISM_MCP_OAUTH_TOKEN_STORE`. The loopback callback listener answers a wrong-`state` or too-early request with `400` and keeps listening; only the expected `state` settles the sign-in.
- **Security, behavior-changing (plan 259 Task 8):** `./hooks-json`: handlers take `onFailure?: "continue" | "block"` (default `"continue"`; `"block"` on a sync handler only) — a failed, timed-out or truncated handler then denies `PreToolUse`, rejects `UserPromptSubmit`, withholds `PostToolUse`, and continues a run once from `Stop`. A stdout over `maxOutputChars` is a failure, not an empty decision. Oversized context spills to a per-agent `mkdtemp(<tmpdir>/prism-hooks-)` (0700, files 0600 `wx`, removed on dispose); a host `hookOutputDir` that is a symlink or group/world-writable fails the load. Command hooks get a base environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TERM`, `TMPDIR`, `PWD`) plus `env`; the factory option `inheritEnv` (`"all"` or names) widens it. Added `HookFailurePolicy`, `SpillDir`, `CommandHandlerOptions.baseEnv`; `createContextQueue` takes a required `outputDir`; removed `defaultHookOutputDir`.
- **Fix (plan 259 Task 9):** `./hooks-json`: Claude/Codex compatibility. `Stop` sends `stop_hook_active: continuations > 0` and `turn: payload.turn` (it sent the transcript length for both, so the flag was always true). Tool calls match their Claude names too (`Bash`, `Read`, `Write`, `Edit`/`MultiEdit`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `Task`). A literal tool matcher naming no registered tool warns once (`matcher_matches_nothing`, added to `HooksWarning.code`). Matchers compile once at load.
- **Fix (plan 259 Task 7):** `./hooks-json`: a command hook's `timeout` bounds the turn. The hook leads its own process group (POSIX). On timeout or on the run's abort (`HookContext.signal`) the whole group is killed and the handler returns at once. An aborted hook takes no decision (`handler_failed`, `aborted`). Windows uses `taskkill /T /F`. `CommandHandlerOptions` gains `signal?`.
- **Removed (plan 259 Task 6):** `./governance`: the deprecated `governancePackage` factory and `GovernanceEvaluation` type; use the default export `governance(config)`. Approval text errors now read `<label> required` / `<label> exceeds N bytes` (codes unchanged).
- **Security (plan 259 Task 5):** `./governance`: `verifyAuditBatch` takes the signature hash from its input (`signatureAlgorithm`, default `"sha256"`), not from the artifact; an artifact naming another hash fails with `signature algorithm mismatch`. A host with a non-default `signer.algorithm` passes the same value to the verifier. `createAuditExporter`'s `exportNext` is split into module-level steps (`readPage`, `buildBatch`, `signAndWrite`, `deliver`, `commitCursor`) with unchanged behavior.
- **Changed (plan 259 Task 4):** `./governance`: OPA decisions carrying `expiresAt` are cached under the canonical input document until `expiresAt` or `opa.cacheMaxAgeMs` (default 60,000), at most `opa.cacheMaxEntries` (default 1,024, LRU; `0` off). No `expiresAt`, a failure, or a failure deny is never cached. A hit makes no request and no header resolve, and is audited with `opa_cache:hit`. `createOpaPolicyEvaluator` gains `cacheMaxEntries?` / `cacheMaxAgeMs?`.
- **Fix (plan 259 Task 3):** `./governance`: `createMemoryApprovalStore` `decide` re-checks the record after the authority call, so a racing decision fails (`approval revision is stale`) instead of overwriting (a reject is never lost); the file ledger moves a torn tail to `<path>.torn` and keeps appending, fails a corrupt middle line with `ERR_PRISM_POLICY_LEDGER_CORRUPT`, serializes appends (single-process), and creates the file `0600` / directory `0700`; new `onWarning` on `createFilePolicyDecisionStore` and `createAudit` (`PolicyLedgerWarning`, `CreateAuditOptions`); both ledgers index records per owner.
- **Fix, Security (plan 259 Task 2):** `./governance`: `opa.ssrf` (`allowedHostnames` / `allowedCidrs`, each at most 32; metadata names refused) lets package-config OPA reach a host-named private endpoint (a listed loopback host over plaintext `http:`); an SSRF refusal is a recorded deny `ERR_PRISM_OPA_SSRF_DENIED`; `opa.headers` resolve per decision (`ERR_PRISM_OPA_CREDENTIAL_UNAVAILABLE` deny when a ref is unavailable) and ride on the DNS-pinned fetch instead of the global `fetch`. `createOpaPolicyEvaluator` gains `headers?` and returns the SSRF code instead of rethrowing `MediaContentError`.
- **Fix, behavior-changing (plan 259 Task 1):** `./governance`: inline rules apply only to the decision point they name. `GovernanceRule` gains `on?: "tool" | "run" | "model"` (default `"tool"`) and `models?` (model rules); `GovernanceRuleKind` is exported; `GovernanceCallContext.effects` is optional (absent on run and model requests). Run/model hooks no longer crash on an `effects` rule, a tool rule no longer admits a run, and a tool field on a run/model rule fails `createAgent` with `config_invalid`. With `default: "deny"` and `hooks.runInput`, add an `on: "run"` allow rule.
- **Security (plan 257 Task 14):** `./store-postgres`: the pool error listener masks the connection string and password through the kernel `redactSecrets` (longest first, short secrets as whole tokens). The placeholder in the logged message is now `[REDACTED]`, not `[redacted]`.
- **Security, breaking for stored tokens:** `./governance`: field-policy `tokenize` now computes `HMAC-SHA256(tokenKey, "<path>\0<value>")` truncated to 32 hex characters (`tok_<32 hex>`) instead of the unsalted 32-bit FNV-1a hash; stored tokens from 0.15.x do not match new tokens. `ApplyFieldPolicyOptions` and `AuditFieldRedactorOptions` accept a host-supplied `tokenKey` (`string | Uint8Array`), and any policy selecting `tokenize` without a non-empty `tokenKey` fails closed with `FieldPolicyError`. `GovernanceConfig` gains ref-only `tokenKey` (`x-prism-secret` and `x-prism-authority`), resolved once at setup (failing closed when unavailable or empty) and bound inside the new `governance.fieldPolicy` service (`GovernanceFieldPolicyService`).
- `./governance`: `PolicyDecisionQuery` and `PolicyExportOptions` accept `scope: "tenant"` for tenant-wide auditor queries (`{ tenantId, scope: "tenant" }`) while keeping `{ tenantId }` alone refused without the flag; `sessionIdentity` uses `SessionContext.ownership` (falling back to `local/<principal or session id>` only for unscoped agents); closing `tool_approval` records preserve the session actor across approvers, tenant-only scope, and restarts and record the kernel-set `resolvedBy` principal from `decision.resolved`.
- **Security, behavior-changing (plan 253 Task 9):** authority keys are marked `x-prism-authority` and refused from a project manifest (`config_scope_denied`): `./approval` `mode`/`roots`/`rules`; `./governance` `default`/`rules`/`opa`/`audit`/`hooks`/`require`/`identity`; `./mcp` `allow`/`trusted`; `./model-router` `allow`/`candidates`/`budgets`/`residency`; `./context-files` `root`/`globalRoot`/`trustedRoots`/`skills`; `./delegate` `children`/`agentsRoot`/`defaultInherit`; `./guardrail-packs` `packs`; `./keyring` `backend`/`file`; `./store-sqlite` `path`; `./store-jsonl` `dir`. `./mcp` drops its own provenance branch: project `trusted` now fails the load, and user-scope `trusted` now takes effect.

## [0.15.0] - 2026-12-09

Requires `@arnilo/prism` `^0.15.0` (kernel API level 2). Full details are in the root [CHANGELOG](../../CHANGELOG.md#0150---2026-12-09) and [migration guide](../../docs/migration.md#014x--0150):

- `./hooks-json` (**Security, breaking**): `allowCommands` and `env` move from `HooksJsonConfig` to `HooksJsonOptions` factory options (in config they fail with `config_unknown_key`); `hookCommandHash(handler, { cwd })` hashes workspace scripts and re-verifies before spawn; new `parseHooksConfig` export; per-session context queues and argument-checked `PreToolUse` caches (plans 241 Task 5, 244 Task 2).
- `./store-sqlite` & `./store-postgres` (**Security, schema v15**): `PERSISTENCE_SCHEMA_VERSION` advances to 15 with migrations `014_legal_hold_resource_index` and `015_session_owner_columns` (plus `ROLLBACK_015_SESSION_OWNER_COLUMNS` / `buildRollback015Ddl`); `deleteSession` enforces legal holds across all scopes (`ERR_PRISM_SESSION_HELD`); `applyRetention({ candidates })` is entry-scoped; `prism_sessions` owner columns stay indexed with entry stamps; SQLite migrations use `BEGIN IMMEDIATE` with WAL busy retries; Postgres pool installs an error listener (`logger` option) and uses per-run `NOTIFY` wake keys (plans 241 Task 8, 246 Tasks 1–5).
- `./store-jsonl`: torn-tail recovery (`<sessionId>.jsonl.torn`), `corrupt_session_file` error code, and `(size, mtimeMs)` parse-cached appends (plan 246 Tasks 6–7).
- `./approval` (**Security, behavior-changing**): full-argument approval prompts capped by `promptMaxChars` (default 32,768); whole-token prefix matching that never covers chained commands (plan 244 Tasks 6–7).
- `./guardrail-packs` (**Security**): linear-time bounded detectors, updated secret/PII shapes, Unicode/homoglyph normalization, tokenized `destructive-commands`, and scan-bound enforcement past `maxScanChars` (plan 244 Tasks 4–5).
- `./governance` (**Security, fixed**): `AuditCursor.pageOffset` prevents dropped records when `maxBytes` splits a page; UUID ledger ids per evaluation stop duplicate-id denials on re-gated calls (plans 241 Task 7, 244 Task 1).
- `./keyring`: file-locked atomic encrypted/plaintext writes with reload-on-change and `lockTimeoutMs` (`credential_store_busy`) (plan 244 Task 3).
- `./workflows`: superstep resume runs only selected nodes (`parseCheckpointValue` requires `readyNodeIds`), `humanGate` approvals release one visit only, cyclic `workflowNode` visits get distinct child run ids, unscoped child workflows merge deltas without clobbering siblings, and `runWorkflow` with `prism` checkpoints automatically when a store service is loaded (plans 241 Task 6, 249 Tasks 1–4).
- `./model-router`: per-request `maxTokens`/`maxOutputTokens` no longer acts as a 24-hour budget when `budgets` is unset; cancelled/aborted turns no longer count as circuit failures (plan 249 Tasks 5–6).
- `./context-engineering`: `toolResultFoldText` reads untrusted envelopes ahead of errors and takes optional message `metadata` (plan 250 Task 5).

## [0.14.1] - 2026-11-26

- **`workflows`: per-node suspensions; a suspension no longer halts independent branches.** **Fixed:** two nodes that suspended in one run overwrote each other's descriptor, a resume released every suspended node with one input (the other re-asked, or an `agentNode` resumed with no decision batch), and one suspension stopped the scheduler from starting any other ready node. Now:
  - A suspended node blocks only its own successors. The run ends `suspended` only when nothing else can run.
  - `WorkflowRunResult.suspensions` and the checkpoint's `suspensions` hold one descriptor per node, in request order. `suspension` is deprecated and holds the first.
  - `resumeWorkflow(..., { resume: { nodeId, decision, input, expectedVersion } })` releases that node only (new `WorkflowResumeRequest.nodeId`). **Behaviour change:** with several pending, a resume without `nodeId` fails with `WorkflowCheckpointError`. With one pending it may still be omitted.
  - A `workflowNode` whose child run holds several suspensions surfaces each as `<node>/<child id>`.
  - `workflow_suspended` and `workflow.suspended` are emitted once per suspension.
  - A run killed mid-branch keeps every pending suspension on resume. A checkpoint with only `suspension` still resumes.
  - Tests: `workflows/src/__tests__/suspensions.test.ts`.
- **`workflows`: `profile_busy` pacing for every `agentNode`.** A top-level `agentNode` whose child run is refused with the driver kit's `profile_busy` gives its scheduler slot back, waits for another node to settle or a backoff (`maxProfileBackoffMs`, default 2000), then starts again. The wait is never a failure and never a retry. **Behaviour change:** two parallel nodes on one profile with `maxConcurrentRuns: 1` now both succeed instead of failing one. `agentNode({ profilePacing: false })` fails fast as before.
- **`delegate`: children on a host-supplied agent.** `children.<name>.agent` names an agent supplied with `delegateWithAgents(agents, config)` (new) or registered through the `delegate.agents` service (new; `DELEGATE_AGENTS_SERVICE`, `DelegateAgentRegistry`, `DelegateAgentSource`). The child runs as a session of that agent (an external CLI on `driver-process`, another native agent), linked to the parent session, with the same queueing, limits, ceilings, paging, report modes, `hidden` and service. For a driver, `instructions`, `model`, `tools.only` (registered names become `prismTools`, the rest its built-in allow-list) and `limits.maxTurns` narrow its spec through `RunOptions.external`. Under a non-interactive parent its approvals are denied, never suspended. Its usage is charged to the parent run. `inherit` is now optional when `agent` is set; `agent` with `inherit`, `isolation: "worktree"` or `context` fails `createAgent`. Requires `@arnilo/prism` 0.14.2; the peer window stays `>=0.14.0`, and on an older kernel an agent child's run fails on the unknown run option. Tests: `delegate/src/__tests__/agent-child.test.ts`.

## [0.14.0] - 2026-11-23

- **`compaction`: an empty summary is asked again with thinking off (plan 240 Task 10).** A reasoning summary model that ignores a low effort can spend its whole output thinking and answer no text. The summary call is now retried once with `thinkingLevel: "none"`, as session memory's STM worker is, and only a second empty answer falls back to the kernel default. Seen live on opencode-go/hy4-flash-free: before, most compactions fell back; after, every compaction was an LLM summary.

- **`compaction`: the kept tail fits the window (plan 240 Task 5).** **Fixed:** one turn whose input exceeded the model's window (a large tool output) left every later compaction keeping that same oversized tail, so the retry and every later run of the session failed `context_overflow`. The cut now keeps at most `maxKeptShare` (new, default 0.4) of the model's input cap and summarizes the rest, and a tail never starts on an orphaned tool result. **Behaviour change:** `keepRecentTokens` defaults to 20% of the input cap, at most 20,000 (it was always 20,000), so small-window models keep a proportionate tail. With no resolvable cap, both behave as before.

- **One compaction system per agent (plan 218.3 Task 2).** `./compaction` provides the `compaction.system` service (`{ name: "llm-compaction" }`) and fails setup when another compaction system already provides it, naming it; the memory system's session compaction provides it as `session-memory`. `./context-engineering` with `fold` or `attention` fails setup beside session memory's compaction and otherwise provides `context.fold`, so the memory system fails setup when it loads second. To keep LLM compaction or folding beside the memory system, set its `context.compaction: false`.

## [0.13.2] - 2026-11-14

Requires `@arnilo/prism` 0.13.1 for the hook-plane behaviour below. The peer window stays `>=0.13.0 <1.0.0`; `model-router` throws `model-router: the hook context carries no onward call` against a 0.13.0 kernel.

### ./model-router

#### Changed

- A package's model call (a `model.call` whose `request.origin.kind` is `"package"`) keeps the model the package chose: the router adds no fallbacks and does not re-route it. The onward call goes through `context.call`, so it no longer re-enters `model.call`. Run-turn routing is unchanged.

### ./context-engineering, ./compaction, ./advisor, ./delegate

#### Changed

- Their model calls pass the run's `session`, so they run through `model.request` / `model.call` and are charged to that run's token and cost limits, and a `model.call` `package.event` reports on the session's stream. `context-engineering` accounting ignores package calls. A synchronous `delegate` child's turns count toward the parent run.

### ./governance, ./observability

#### Changed

- Documentation only: a package call now reaches the `model.request` gate (governance) and joins the run's trace (observability) when its caller passes `session`.

## [0.13.1] - 2026-11-12

### ./advisor

#### Added

- **Independent completion validation.** `validateCompletion({ model, task, criteria?, evidence?, evidenceMaxChars?, signal? })` validates with one tool-less model call whose prompt holds only the task, the criteria and evidence blocks the host assembles (for example a worktree diff and a check log). It reads no session, history or final answer, so a workflow `gateNode` can judge the change instead of the worker's claim. The result is `complete`, `incomplete` with a bounded `missing` list, or `error` with a closed reason code (`model_error`, `unparseable_verdict`, `task_unavailable`, `invalid_input`). It fails closed: there is no `complete` without a parsed verdict.
- **The `advisor` service.** `validateCompletion` resolves a `ModelRef` through the agent and defaults to the advisor's model.
- **Evidence is bounded.** All blocks share 48,000 characters by default, with a hard cap of 120,000, and at most 16 blocks are accepted. A cut block, or a block the host marks `truncated`, is labelled in the prompt. The task and the criteria are each capped at 16,000 characters.
- **`validate.inputs: { transcript?, finalAnswer? }`** removes the `CONVERSATION` and `FINAL ANSWER` sections from the in-run validator. `finalAnswer: false` also removes `FINAL ANSWER` from the child engine's brief.
- **`validate.evidenceMaxChars`** sets the in-run evidence budget.
- **`advisorPackage({ ..., validate: { evidence } })`** takes a host evidence source `(payload, session) => ValidationEvidence[]`. A throwing source is the `error` reason `evidence_failed`.
- The defaults are unchanged: `inputs` defaults to `true/true`, and the default prompt is byte-identical to 0.13.0.

### ./workflows

#### Added

- `agentNode({ worktree: { branch?, base? } })` names the branch and the start commit of a new worktree. Each is a string or a function of the node context. An invalid literal branch throws `WorkflowDefinitionError`. A function result that is not a valid branch fails the node with `invalid_worktree_branch` (`invalid_worktree_base` for `base`) before anything is created.

#### Fixed

- **Behaviour fix: `agentNode` reuses the worktree its session already holds.** Before this fix, every execution called `workspace.worktree.create`, including a gate back edge or a retry with a supplied `session`. The retry started from `HEAD` in a new worktree and lost the previous attempt's work. It also left two live worktrees bound to one session and spent `maxWorktrees`. Now an execution whose session holds a live worktree (`workspace.worktree.bound(session.id)`) continues in it, so `create` runs once per session and the `agent.file` diff covers every attempt. A held worktree on a different branch than `worktree.branch` fails with `worktree_branch_mismatch`. Nodes without a supplied session still get one fresh worktree per fresh session, and `resumeWorkflow` still rebinds the recorded worktree. An admission-refused (`profile_busy`) run disposes only a worktree it created itself.

## [Unreleased]

Consolidated eighteen extension packages into exported subpaths.

### ./context-engineering

## [Unreleased]

### Changed

- The `compaction.when` handler abstains (`undefined`) below `attention.compactRatio` instead of owning the decision (plan 194 Task 2), so a host trigger or the kernel `thresholdEntries` fallback still fires; past the ratio it asks for compaction as before.
- The fold stub now names the tool, the call id, and the original payload size and tells the model it may re-run the tool (plan 194 Task 4); the attention compiler's own stub is unchanged.
### Added

- `accounting` and `context.accounted` (plan 194 Task 5): one estimate pass per provider request with per-source counts (system, instructions, skills, history, tool results, folded, input, prefix blocks, tail blocks), counts and source names only. Any configured stage emits the event.
- `blocks.maxShare` (plan 194 Task 5): caps injected prefix and tail context blocks at a fraction of the model input cap, dropping whole blocks by lowest priority then latest-added and reporting each drop. Mutually exclusive with `budget`; the system prompt and instruction layers are never counted or dropped.
- `fold.clearAtLeastTokens`, `fold.keepLast` and `fold.excludeTools` (plan 194 Task 4): cache-aware fold batching with a per-session cleared-id frontier, so the provider prefix moves once per batch instead of once per turn. `0` keeps the previous per-turn behavior.
- `assertToolDisclosureConforms` and `ToolDisclosureConformanceOptions` (plan 158 Task 8): the tool-disclosure conformance helper moves here with the activation tool it asserts (the kernel's `@arnilo/prism/testing/tool-conformance` keeps the dispatch/validation probes). The package now also exports its own `ToolSearchState` type rather than reading the kernel's.


- `@arnilo/prism-extensions/context-engineering` (plan 158 Task 7): the four context-engineering stages as one
  package on the lockstep line, built from the retired kernel modules `context-budget.ts`,
  `tool-result-fold.ts`, `tool-search.ts`, `attention-compiler.ts`, and
  `contracts-core/attention.ts`. One `context.build` handler composes the configured stages in a
  fixed order — fold → tool search → attention or budget — at the lowest first-party priority, so a
  budget sees every block another handler added this turn. The kernel modules stay in place for one
  task (the plan's duplication window) and are deleted in Task 8.
- Config is `{ budget?, fold?, toolSearch?, attention? }`, every stage off unless configured. A
  package with no config registers no hook and no tool, so the request bytes are unchanged.
  `budget` and `attention` are mutually exclusive and fail the load with a message naming both.
- Budget: the whole draft is measured (messages, context blocks, tool declarations) and droppable
  rows are evicted oldest-first, tool results before other history, then the lowest-priority context
  block. The leading system block is the mandatory prefix — never dropped, and an unfittable prefix
  rejects the transform with the 0.12 `context budget exceeded: mandatory prefix cannot fit` message.
  `budget.reportOmissions` emits a `context.omissions` package event.
- Fold: old tool-result messages are rewritten in the provider view only. `summarize` is `"truncate"`
  (deterministic, no model call) or `{ model }` (one call per newly folded result, cached per session
  by tool-call id in the session's own state). The store keeps the full result.
- Tool search: `toolSearch.disclosure: "search"` narrows `draft.tools` to the activated and top-k set
  and registers `search_tools`. The index is built from `draft.tools`, so a tool the kernel hid with a
  `when` predicate or `disable.tools` can never be returned; activations are session state.
- Attention: the ported compiler strips old thinking and stubs old tool results past `triggerRatio`,
  fails closed with `AttentionBudgetError` when the gate still fires, keeps its sticky frontier and
  fold ledger in session state, and emits `attention.compiled` as a package event. `compaction.when`
  requests compaction past `compactRatio`.
- The algorithms are exported as a library (`applyDraftBudget`, `compileAttention`,
  `createAttentionCompiler`, `foldToolResultHistory`, `selectDisclosedTools`, the frontier and ledger
  codecs, and the truncation follow-up policy), so a host can compose its own handler.
- `RESERVED_TOOL_NAMES` drops `search_tools` (the kernel no longer generates it exclusively): the
  package owns the activation tool now, and the 0.12 run-assembly path that still appends its own
  `search_tools` fails closed with a duplicate tool when a host configures both.
- Two kernel helpers were dropped with the port rather than copied: `foldToolResults` /
  `foldToolResultValue` (an in-flight entry point whose age gate is always zero, so it never folds)
  and the kernel run-overlay helpers (`resolveRunAttentionCompiler`, `mergeAttentionRunOverlay`),
  whose run field is deleted in Task 8.

## [0.1.0] - 2026-08-09

### Added

- Initial package scaffold on the lockstep release line.

## [0.0.28] - 2026-08-08

### Added

- Package created in the pre-release manifest sweep.

### ./context-files

## [Unreleased]

### Fixed

- A `grep` or `glob` call whose `path` names a single file no longer fails the run with `ENOTDIR` (`stat '<file>/AGENTS.md'` in the `context.build` hook). The nested-instructions hook now uses the file's directory for these two tools, and treats `ENOTDIR` on a probe as "no instructions here". Found by the host-builder evaluation (plan 215 Task 20), where it ended 5 of 9 builder runs that searched a source file.

### Added

- Nested instruction files (plan 190 Task 7): a directory deeper than `root` contributes its
  `AGENTS.md` (or `CLAUDE.md` when absent) just in time, as one extra text part on the first coding
  tool result that touches its subtree — not a system-prompt change and not a new message. `read`,
  `edit`, `write`, and `diagnostics` use `path`; `grep`/`glob` use their directory `path`; `move`
  uses `from`/`to`; paths outside `root` are ignored. The first insertion's bytes are frozen in
  package session state, so a later file edit cannot rewrite an earlier message; compaction removes
  the anchor and the next touch reinserts the current file. Config `nested` defaults to `true`;
  `false` restores root-only behavior, and `{ maxFileBytes, maxFiles }` lowers the defaults
  (16 KiB / 16 files; hard caps 64 KiB / 16). Over a limit the file is skipped with one
  `status.note("info", …)`; a realpath escaping the trusted roots is skipped with a warning. The
  shared tool-result serializer now appends trailing text parts so both the OpenAI Chat and
  Anthropic Messages codecs carry the insertion. The package now declares `session-state`.

 `contextFiles({ root })` scans the standard project roots
  `<root>/.agents/skills` and `<root>/.claude/skills`, plus `<globalRoot>/.agents/skills`,
  `<globalRoot>/.claude/skills` and `<globalRoot>/.codex/skills` when `globalRoot` is set. Each
  `<name>/SKILL.md` is parsed with `parseSkillFile` and registered through `prism.skills.register`;
  roots are de-duplicated by realpath, the project root wins a global duplicate, and custom
  `skills.roots` replace the defaults. A malformed, oversized, untrusted or conflicting skill is
  skipped with one `status.note` naming its path, never a failed setup. Config also accepts
  `CLAUDE.md` as the per-directory fallback when `AGENTS.md` is absent.
- `@arnilo/prism-extensions/context-files` (plan 154 Task 7): the instruction-file plane as a source-exported
  package on the lockstep line, built from the retired kernel `node/instruction-sources` and
  `node/system-prompts` adapters and the agent-SDK instructions plane. One `context.build` transform
  (`@arnilo/prism-extensions/context-files:context.build`) composes `SYSTEM.md` (`source: "user"`) and
  `AGENTS.md` / explicit `files` (`source: "app"`) over the agent's base instructions through the
  kernel's `composeSystemPrompt`, so the 0.12 rank order is preserved with no copy of the composer.
- Config is `{ root (required), agentsMd?, systemMd?, globalRoot?, trustedRoots?, files?, skills? }`. There is
  no home-directory scan unless `globalRoot` is set, and a missing `root` fails the load naming the
  field instead of a schema `required`.
- Trust: a candidate file is loaded only when its realpath is inside a trusted root; a symlinked
  `AGENTS.md` / `SKILL.md` escaping the roots is skipped with a `status.note("warn", …)` naming the path. A global
  `SYSTEM.md` outside `workspaceRoot` stays user-owned and ungated. A missing file is silent.
- Caching: files are read once per session into agent state keyed by path and mtime; a new run
  re-checks mtimes (one `stat` per candidate path) and re-reads only what changed.
- Library exports for hosts that compose the prompt themselves: `readContextFileLayers` /
  `resolveContextFileLayers` and `resolveInstructionSources` / `resolveInstructionSource`.

## [0.1.0] - 2026-08-09

### Added

- Initial package scaffold on the lockstep release line.

## [0.0.28] - 2026-08-08

### Added

- Package created in the pre-release manifest sweep.

### ./keyring

## [Unreleased]

### Added

- New package (plan 152 Task 7): `@arnilo/prism-extensions/keyring` claims the `credentials` slot
  with the OS keyring (`@napi-rs/keyring`, imported lazily) or an encrypted file
  (`backend: "file"` with `file.path` + `file.keyRef`), resolves `keyring:<name>` refs, and delegates
  `env:` refs to `prism.slots.credentials.default`. `store`/`delete` persist host-captured `secret`
  answers and provider OAuth tokens. An unavailable backend records a `warn` status note, still
  claims the slot, answers `undefined` for reads, and throws `KeyringUnavailableError` on writes —
  never a plaintext fallback. Moves the credential stores out of
  `@arnilo/prism-core/credentials/node` (`keychain-store`, `encrypted-store`, `file-store`,
  `envelope`, `file-io`, `vault`, `types`, `limits`, `errors`, `resolver`, and the host KMS
  envelope); `prism-core` drops its `@napi-rs/keyring` dependency and keeps OIDC, OAuth2, workload
  scopes, the M365/Google Workspace providers, and the work-token helper.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package is introduced on the lockstep line by plan 152 Part B.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate the 0.12 line.

### ./advisor

## [Unreleased]

### Changed

- Task capture runs on `run.input` (it now receives the run id on its hook context) instead of re-reading the session branch from a `turn.before` hook: the validator pins the input the run was actually given, a mid-run steer cannot replace it, and no branch read is spent. Requires a kernel whose transform hooks carry `context.runId` (0.13.0 line, plan 191 follow-up).

### Added

- `@arnilo/prism-extensions/advisor` (plan 191 Task 8): a second model's advice and completion validation as one integration package.
  - The `advise` tool makes one `models.client` call, with no tools, over `selectTranscript(<branch>, context)` and the question; the result is the advice plus `[advisor: <model>, <tokens> tokens]`, capped by `adviceMaxChars` (4,000 default, 16,000 ceiling).
  - `triggers.beforeTools` consults before each named tool: a `revise` verdict denies the call with `Advisor: <advice>` as the result, and a retry of the same tool with the same arguments is allowed without a second consult, so a revise cannot loop.
  - `triggers.beforeFinish` reviews the final answer at the natural end of a run and continues with the advice as a steer.
  - `validate` adds completion validation on `run.end`: a captured (or inferred) task pinned into the slice, an `incomplete`/`complete` verdict from a model engine or a hidden `delegate` child through the `delegate` service, `missing` items as the continuation steer, and `unverified` after `maxRounds` (2 default, 10 ceiling). It fails closed: errors, timeouts, unparseable verdicts and an unavailable engine never yield `verified`.
  - Events: `advisor.consult` and `validator.verdict`, neither carrying the transcript, the advice, or the final answer. `maxConsultsPerRun` (3 default, 20 ceiling) caps consults per run; validation rounds are counted separately.
  - Every failure of an advisor consult allows the tool call or ends the run normally: an advisor outage cannot block work. `triggers.beforeFinish` and `validate` together are a config error, because the first `run.end` continuation wins.

### ./delegate

## [Unreleased]

### Added

- **`delegating-work` skill (plan 215 Tasks 9 and 11).** The package registers a bundled skill from `skills/delegating-work` with `skills.addDir` (first in `setup`), and `package.json` `files` lists `skills`. It declares `prism-requires-tools: delegate delegate_wait delegate_cancel`, so a config with only hidden children, or a request without the tools, does not list it. The body is eight lines: a child sees only the brief, never put a secret in it, do a one- or two-call job yourself, read the status line, check a claim before repeating it, send a second brief rather than the same one, cancel what you no longer need. Kept on a measured hazard effect, not a pooled gain: `delegate-trivial-no-child` 9/9 with the skill against 1/9 without across three runs, the other 14 items at ceiling (owner override of the pooled ship rule; evidence in `docs/_evidence/skill-evals/211/v3/`).
- `children.<name>.skills: "inherit"` (the default) now leaves out a parent skill that requires `delegate`: a child never sees that tool, and an inherited skill would add the `load_skill` bridge to a child that could not use it.

- Delegate children are choosable and bounded (plan 191 Task 2): `children.<name>.description` turns the `delegate` description into one `- <name>: <description>` line per child (falling back to the first sentence of `instructions`, else `(no description)` with a setup note), the schema documents `child`, `input` (a self-contained brief) and `mode`, the child's instructions always start with the report contract, and every result is the child's answer plus one status line.
- `children.<name>.resultMaxChars` (default 12,000, at most 64,000) caps the answer the parent sees; a longer one ends with a `delegate_wait { offset }` hint and the delegation keeps up to 256,000 chars (`HARD_RETAINED_RESULT_CHARS`) to page. New exports: `DEFAULT_RESULT_MAX_CHARS`, `HARD_MAX_RESULT_MAX_CHARS`, `HARD_RETAINED_RESULT_CHARS`, `resolveResultMaxChars`, `DEFAULT_CHILD_INSTRUCTIONS`.
- `@arnilo/prism-extensions/delegate` (plan 160 Task 4): native package adding `delegate`, `delegate_wait`, and `delegate_cancel` tools. Each child runs as its own `createAgent` over the packages named in its `inherit`, reports `delegate.step` package events, and ends or is disposed with the delegation or the parent session. Replaces the in-process supervisor, `createSpawnAgentTool`, and `createDelegatedAgentStep`.
- `@arnilo/prism-extensions/observability` (plan 160 Task 3): native package turning run, turn, and tool events into OpenTelemetry spans and metrics through observe handlers. Moved the agent-event instrumentation (`createOpenTelemetryInstrumentation`, `wrapOpenTelemetryApi`, `createInMemoryTelemetry`) out of `@arnilo/prism-core/governance/observability`. Exports nothing itself.

### Added

- Children can see the parent's conversation (plan 191 Task 7): `children.<name>.context` is `"none"` (default), `"summary"`, or `{ lastTurns, maxChars? }`. A `lastTurns` child is seeded from the parent's branch with the kernel's new `selectTranscript` (portable text, tool activity rendered inline, dangling calls and thinking dropped), under its own session id in its own memory store; a `"summary"` child gets one summarization call instead. Only messages and summaries travel, so inherited package state never hydrates from the parent. A child configured with `context` fails `context_unavailable` instead of running blind, and the tool description marks which children see the conversation. New exports: `DelegateContextConfig`, `resolveChildContext`, `DEFAULT_CONTEXT_MAX_CHARS`, `HARD_CONTEXT_MAX_CHARS`, `HARD_CONTEXT_LAST_TURNS`, `SUMMARY_INSTRUCTION`, `ContextUsed`.
- The delegate runtime is provided as the `"delegate"` service (`DelegateService`: `start`, `wait`) for a package that runs a configured child the model never sees. `children.<name>.hidden: true` keeps a child out of the tool and its `child` enum; when every child is hidden the tools are not registered and the service still is. The package declares `session-state` for the branch read.
- Children from subagent files (plan 191 Task 6): `agentsRoot` reads `<root>/.agents/agents/*.md` then `<root>/.claude/agents/*.md` with `parseAgentFile`, so an existing Claude Code subagent file becomes a delegate child; `defaultInherit` (required with `agentsRoot`) is the only package set such a child gets. `name`, `description`, and the body are the child; `tools` maps through the frozen `AGENT_TOOL_NAMES` (`Read`→`read`, `Write`→`write`, `Edit`→`edit`, `Grep`→`grep`, `Glob`→`glob`, `Bash`→`shell`) into `tools.only`; `model` is `provider/model`, and an alias or bare id means the parent's model. Configured children win, then `.agents`, then `.claude`; duplicates are an `info` note. A malformed file or a `tools` list that maps to nothing is skipped with a `warn` note, and a mapped tool the agent does not register is dropped at the first run with one note.
- `children.<name>.isolation: "worktree"` (plan 191 Task 5): the child runs in its own worktree of the inherited coding package's repository, bound to its session, and its branch is merged into the parent's checked-out branch when it completes. The merge outcome (`merged`/`conflict`/`refused`/`skipped`, with the kept branch) is summarized in the result's status line. `WorkspaceWorktree.parentBranch` records the merge target; `workspace.commit` records a kept worktree's pending changes on its branch. A child without a `workspace` service, or a sandboxed one, fails with `isolation_unavailable` before running.
- `ownership` config: the scope child agents append under.

### Changed

- Children reach the parent's host (plan 191 Task 4): `buildAgent` passes `host: { ui }` built from `prism.host.ui`, prefixing `[<child>] ` into the request's `title`, `detail`, and `message`. An `ask` inside a child is now answered by the person instead of suspending the child, and the package declares the `host-ui` capability.
- `children.<name>.skills` (default `"inherit"`): the child gets the parent's skills at delegation time, `"none"`, or the named subset. An unknown name fails the delegation.
- Kernel: registering a skill whose name is taken by a skill with the same `path` and the same `instructions` is a no-op instead of `skill_conflict`, for `prism.skills.register`, `AgentConfig.skills.add`, and `skills.dirs`. A same-name skill with a different path or body is still a conflict.

- Delegation budgets finish the work (plan 191 Task 3): `DEFAULT_CHILD_LIMITS` is now 50 turns / 200 tool calls / 500,000 tokens / 15 minutes and `HARD_CHILD_LIMITS` 200 / 1,000 / 2,000,000 / 60 minutes. The old defaults could not complete a coding task: plan 189's tool schemas alone cost several thousand tokens per call.
- `mode: "async"` always runs as the parent session's background work and ends with it; `mode: "sync"` stays part of the calling tool call and aborts with it.
- A delegation entry leaves the map when its retained answer was fully served (a `delegate_wait` with no `nextOffset`, or an untruncated sync return) and when the parent session closes. A truncated sync result keeps its entry so the paging hint can be followed.

### Removed

- `children.<name>.budgetShare` (use `limits` directly) and `children.<name>.lifetime` (use `mode`), plus the `DelegateLifetime` type and `resolveChildLimits`'s `budgetShare` parameter. A config that still sets either fails `createAgent` with the kernel's config error.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./hooks-json

## [0.9.0] - 2026-09-21

### Added

- New capability package (plan 106 R4): `parseHooksConfig()` validates the Claude flat
  and Codex `{ "hooks": { ... } }` shapes and rejects unknown events, unsupported
  handler types, shell interpolation, and bad timeouts with `ERR_PRISM_HOOKS_CONFIG`.
- `createHooksExtension()` compiles the config onto public seams — `session_start`
  context injection, `UserPromptSubmit` input guardrail, `PreToolUse`/`PostToolUse`
  middleware plus guardrails, and a `Stop` stop hook — with `command` handlers spawned
  shell-free and `mcp_tool` handlers delegating to a host-provided client.
- Hash-pinned handler trust (`hookCommandHash()`, host-configurable algorithm), a
  logged `"all"` escape hatch, seconds-based timeouts, Codex-style context spill to
  `<tmpdir>/hook_outputs/`, and detached `async` handler delivery.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.
  This package's first published version is 0.10.0, the lockstep cut that adds it to the release graph.

## [0.0.28] - 2026-08-08

- Release-graph anchor (see above); no published artifacts predate 0.9.0.

### ./mcp

## [Unreleased]

### Changed
- **Native package (plan 159 Task 4).** The package now default-exports a `definePackage` definition (`capabilities: ["host-ui", "credentials"]`). `mcp({ servers })` connects each allowed server during `setup`, registers the discovered tools with `effects: ["external"]` (or `["read"]` with `readOnly: true`), and closes every bridge on dispose. A project-declared server connects only after `host.ui` `confirm` answers yes; a connect failure is a `failed` status plus an `mcp.status` event and a `warn` note. Header values and secret stdio `env` values are `env:`/`keyring:` refs resolved through the credentials slot. `mcp:status`, `mcp:reconnect { id }`, and `mcp:close { id? }` are package commands.
- **Server half moved (plan 159 Task 3).** `createPrismMcpServer`, `createPrismMcpWebHandler`, and `servePrismMcpStdio` now live in `@arnilo/prism-mcp-server`.

## [0.4.0] - 2026-09-01

- Plan 054: family ships as part of the 11-package 0.4 lockstep; peer `@arnilo/prism@^0.4.0`.

# Changelog
## [Unreleased] — 2026-07-28 adoption (plan 063)

### Changed
- **Modular TypeScript SDK v2 (plan 063 task 1):** `@modelcontextprotocol/sdk` 1.30.0 → exact pins `@modelcontextprotocol/client` + `@modelcontextprotocol/server` 2.0.0. All client/server/transport/auth imports moved to the modular packages; `CompatibilityCallToolResultSchema` (`toolResult` member) is gone from the client codec; unknown tools now error (`-32602`) instead of `isError` results; OAuth persistence is SDK issuer-stamped (`StoredOAuthTokens`/`StoredOAuthClientInformation`) with issuer-keyed reads.
- **Modern client negotiation + subscriptions (plan 063 task 2):** `connectMcpTools`/`connectMcpCapabilities` gain `protocolVersion` (`"legacy" | "auto | {pin}`) with one bounded `server/discover` probe per auto connection; the bridge exposes the negotiated `protocolEra`/`protocolVersion`; modern tool calls emit SDK-managed standard headers with `Mcp-Param-*` mirrors from retained `x-mcp-header` declarations; SDK `listChanged` + explicit-cursor list APIs + `callTool({toolDefinition})` replace custom wire handling; SEP-2549 list-cache hints honored (`ttlMs` ceiling = min(hint, configured), absent/zero = refetch-always), cache is private per principal by default.
- **MRTR auto-fulfilment (plan 063 task 3):** elicitation works across eras — legacy `elicitation/create` dispatch, or SDK `input_required` auto-fulfilment on 2026-07-28 (`inputRequired: {autoFulfill: true, maxRounds}` capped by the new `maxMrtrRounds` option, default and hard cap 10). Roots/sampling callbacks are `@deprecated` (SEP-2577) and kept for legacy callers.
- **Dual-era serving (plan 063 task 4):** `createPrismMcpWebHandler(factory)` serves 2026-07-28 via SDK `createMcpHandler` (fresh `McpServer` per request) with the stateless fallback for 2025 traffic, and gains `fetch`/`close`/`notify`/`bus` lifecycle; host/origin allowlists run before body parsing and auth; `servePrismMcpStdio` replaces hand-wired stdio; `cacheHints` option emits SEP-2549 hints. `relayStatelessBody` removed (obsolete).
- **OAuth 2026-07-28 conformance (plan 063 task 5):** `finishAuth(URLSearchParams)` validates persisted `state` fail-closed then RFC 9207 `iss`; issuer-keyed credential storage; CIMD preferred, DCR deprecated (`application_type` defaults `"native"`); explicit `onInsufficientScope: "reauthorize" | "throw"`; server challenges carry the configured scope.
- **Tool schema fidelity + no-arg prompts (found by the official conformance suite, plan 063 task 7):** registered tool `inputSchema` now reaches the wire verbatim via SDK `fromJsonSchema` (`$schema`/`$defs`/`$ref`/`additionalProperties` survive the `tools/list` round-trip; AJV-backed argument validation); prompt `argsSchema` defaults to `{}` so callers may omit the arguments object.

### Added
- `scripts/mcp-conformance-2026.mjs` deterministic official-conformance runner with the recorded boundary baseline (`scripts/mcp-conformance-2026-baseline.yaml`); conformance matrix and performance record in `docs/mcp-tools.md` / `docs/migration.md` (plan 063 task 7). Tasks (`io.modelcontextprotocol/tasks`) intentionally not advertised; draft vocabulary fails closed.

## [0.2.1] - 2026-08-13

### Changed
- 0.2.1 (plan 021): transport pinning lifted to the core pinnedFetch primitive — createSecureMcpFetch and OAuth discovery re-route through it with byte-identical McpBridgeError/McpOAuthError behavior and redirects rejected; boundResponse/defaultResolver/isLoopbackAddress/isLoopbackHostname/normalizeHostname/raceAbort/requestPinned/resolvePinnedAddress remain exported as re-exports from @arnilo/prism (same names/signatures).



## [0.1.1] - 2026-08-10

### Changed
- Stateless SSE relay extracted into `relayStatelessBody` (internal module export, not in the package entry surface) with deterministic unit + E2E tests (`src/__tests__/sse-relay.test.ts`); behavior-preserving.

## [0.1.0] - 2026-08-09

### Changed
- Released with exact 0.1.0 graph.

## [0.0.28] - 2026-08-08

### Added
- MCP OAuth client/server integration (RFC 9728 + RFC 8414 discovery, PKCE, token refresh, RFC 7591 DCR, RFC 8707 resource binding, RFC 7009 revocation): `createMcpClientAuth`, `McpClientAuthOptions`, `McpClientAuthState` persistence seam, `McpOAuthRegistrationStrategy` (static | dcr), `McpOAuthError` (ERR_PRISM_MCP_OAUTH_*), `createMcpOAuthFetch`/`createMcpOAuthTransport` (SSRF-checked, DNS-pinned, redirect-free, byte-bounded discovery fetch; bearer tokens never leave the allowed server origin), `protectedResource` option on `createPrismMcpWebHandler` serving `/.well-known/oauth-protected-resource` with `WWW-Authenticate` challenges on unauthenticated requests.
- `createPrismMcpWebHandler` stateless mode now requires a server factory and creates a fresh SDK transport per request (SDK stateless transports cannot be reused); `McpProtectedResource.resource` is required (RFC 9728, SDK PRM schema).

## [0.0.27] - 2026-08-07

### Changed
- Released with exact 0.0.27 graph.

## [0.0.26] - 2026-08-06

### Changed
- Released with exact 0.0.26 graph.

## [0.0.25] - 2026-08-06

### Added
- `mcpElicitationDecision` / `mcpElicitationResultFromDecision` map MCP elicitation onto the shared pending-decision model (humanInteraction fail-closed).

### Changed
- Released with exact 0.0.25 graph.

See [migration guide](../../docs/migration.md) for the 0.0.24 → 0.0.25 notes.

## [0.0.24] - 2026-08-04

### Added
- Durable `AgentEventSource` (memory + PostgreSQL LISTEN/NOTIFY), recoverable `ToolEffectStore`, and AG-UI MCP/MCP Apps/A2A fronting for Phase 7.

### Changed
- Publishable graph remains **47** manifests at **0.0.24**; peers and lockfile move together.

See [migration guide](../../docs/migration.md) for the 0.0.23 → 0.0.24 notes.

## [0.0.23] - 2026-08-03

### Changed
- Released with exact 0.0.23 graph.

## [0.0.22] - 2026-07-31

### Changed
- Released with exact 0.0.22 graph.

## [0.0.21] - 2026-07-31

### Changed
- Released with exact 0.0.21 graph.

## [0.0.20] - 2026-07-31

### Changed
- Released with exact 0.0.20 graph.

## [0.0.19] - 2026-07-30

### Changed
- Released with exact 0.0.19 graph.

## [0.0.18] - 2026-07-30

### Changed
- Dependency: `@modelcontextprotocol/sdk` 1.29.0 → 1.30.0 (clears moderate `@hono/node-server` path-traversal advisory on the MCP HTTP stack).

## [0.0.17] - 2026-07-29

### Changed
- Released with exact 0.0.17 graph.

## [0.0.16] - 2026-07-26

### Changed
- Released with exact 0.0.16 graph.

## [0.0.15] - 2026-07-26

### Changed

- Released with exact 0.0.15 graph.

## [0.0.14] - 2026-07-26

### Changed

- Released with exact 0.0.14 graph.

## [0.0.13] - 2026-07-24

### Changed

- Released with exact 0.0.13 graph.

## [0.0.12] - 2026-07-22

### Changed

- Released with exact 0.0.12 graph.

## [0.0.11] - 2026-07-22

### Changed

- Released with exact 0.0.11 graph.

## [0.0.10] - 2026-07-21

### Changed

- Released with exact 0.0.10 graph.

## [0.0.96] - 2026-07-21

### Changed

- Released with exact 0.0.96 graph.

## [0.0.9] - 2026-07-21

- Released with the exact 0.0.9 first-party package graph.

## [0.0.8] - 2026-07-20

- Pinned official MCP SDK 1.29.0 and added bounded capability bridge for resources, prompts, roots, sampling, and form/URL elicitation with stable unsupported errors.
- Added explicitly selected, per-call-authorized server resources/prompts and official list-change capability declarations.
- Added opt-in Streamable HTTP sessions bound on every request to host-validated principal identity; stateless mode remains default and Last-Event-ID replay remains unsupported.

## [0.0.7] - 2026-07-19

- `CreatePrismMcpServerOptions.guardrails` applies shared core tool-input/output guardrails to registered Prism tools; commands remain explicit host callbacks.
- `CreatePrismMcpServerOptions.limits` applies shared core tool-call accounting to registered Prism tools.
- Explicit `agentRuns` capabilities register bounded `agent.<id>.status` and `agent.<id>.resume` tools backed by core durable lifecycle CAS; no lifecycle tool is registered by default.

## [0.0.6] - 2026-07-19

- Added finite page/tool/cursor/metadata/schema/JSON/result/client-option limits and atomic discovery refresh using raw SDK list/call requests.
- Streamable HTTP now requires exact HTTPS origins, rejects credentials/fragments/redirects/private or mixed DNS, pins a validated address for every request, and bounds responses; plaintext is loopback-only and explicit.
- Structured content, compatibility `toolResult`, content blocks, and remote error summaries now enter Prism through one aggregate byte/depth/property boundary.

## [0.0.5] - 2026-07-16

- Added explicit authorized Prism tool/command MCP server registration and bounded Web-standard Streamable HTTP handling.

## [0.0.4] - 2026-07-14

- Added stdio/Streamable HTTP transports, paginated listing/cache refresh, deterministic name collision checks, bounded result mapping, abort forwarding, and attributable call timeouts.

## [0.0.3]

- Initial release: `connectMcpTools` MCP client bridge for Plan 055 Task 3.

### ./observability

## [Unreleased]

### Added

- Trace-context propagation (`propagateTraceContext`, plan 214 Task 4): one `model.request` transform injects
  the active chat/run span as W3C `traceparent`/`tracestate` through the API's `propagation.inject`, writing only
  those two headers, never overwriting a caller's value, and falling back to the span ids when no propagator is
  registered or it throws. `usageMetadata` names dotted `Usage.metadata` paths exported as `prism.usage.<path>`
  scalars on the chat span (`content: "metadata"`, subject to `fieldPolicy`). Both default off and cost no request.
  `rawOpenTelemetrySpan`, `injectTraceContext`, `activeTraceSpan` and `formatTraceparent` are exported for hosts.
- `@arnilo/prism-extensions/observability` (plan 160 Task 3): native package turning run, turn, and tool events into OpenTelemetry spans and metrics through observe handlers. Moved the agent-event instrumentation (`createOpenTelemetryInstrumentation`, `wrapOpenTelemetryApi`, `createInMemoryTelemetry`) out of `@arnilo/prism-core/governance/observability`. Exports nothing itself.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./workflows

## [Unreleased]

### Added

- `@arnilo/prism-extensions/workflows` (plan 168 Task 2): native package porting the 0.12 graph workflow engine out of `@arnilo/prism-core/runtime/workflows`. Definitions, revision hash, limits, Kahn and superstep scheduling, `functionNode`, `conditionalNode`, `routeNode`, `joinNode`, `loopNode`, `workflowNode`, checkpoints, suspend/resume, replay, and graph export. The `toolNode` kind is retired; a definition using `kind: "tool"` fails `defineWorkflow` with `WorkflowDefinitionError`. Sagas, schedules, the coordinator, swarm, commands, active-run status, and the 0.12 event facade stay behind. The package provides a `workflows` service and consumes `checkpoints`/`leases`, falling back to the in-memory defaults with an `info` status note.

- The `checkpoints` and `leases` service contracts (plan 168 Task 3): `CheckpointStore`, `LeaseStore`, their key/record/input/query types, `CheckpointConflictError`/`CHECKPOINT_CONFLICT_CODE`, `LeaseConflictError`/`LEASE_CONFLICT_CODE`, and the bounded in-memory defaults `createMemoryCheckpointStore`/`createMemoryLeaseStore`. `@arnilo/prism-extensions/workflows/testing` exports `checkpointConformance` and `leaseConformance`.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./approval

## [Unreleased]

### Added

- `@arnilo/prism-extensions/approval` (plan 154 Task 6): `deny` / `ask` / `edits` / `auto` over tool effects and roots, as one `tool.call` handler. An `ask` confirms through `host.ui` or suspends the run. An always answer is a follow-up `select` stored as a per-session grant.

### Changed

- The `tool.call` handler passes the payload's `sessionId` to `coding.targets` (plan 165 Task 7), so "inside roots" follows the calling session: a session bound to a worktree reports that worktree as its root, and a write to the package root from that session counts as outside. Sessions with no worktree are unchanged.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./governance

## [Unreleased]

### Added

- `@arnilo/prism-extensions/governance` (plan 159 Task 6): the `packages/prism-core/src/governance/policy` surface (evaluator, OPA REST adapter, memory/file decision ledgers, approvals, audit export, canonical JSON, limits) moved out of `@arnilo/prism-core`'s `./governance/policy` and `./governance/policy/opa` subpaths, and composed into one package: a `tool.call` gate (deny by default, inline rules or OPA, `approval` → `{ ask }`), opt-in `run.input` / `model.request` gates, an observe-side audit ledger, and the `governance.policy` / `governance.audit` services.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./guardrail-packs

## [Unreleased]

### Added

- `@arnilo/prism-extensions/guardrail-packs` (plan 159 Task 5): the built-in guardrail packs (`coding-standard`, `destructive-commands`, `validation-respect`, `secrets-hygiene`) moved out of the kernel, as restrictive-only `tool.call` / `tool.result` rules with their state in `state.session("packs")` so an `ask` rule survives a durable resume. Pack refs are package config (`guardrailPacks({ packs })`), not a `SessionOptions.guardrailPacks` session option.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./model-router

## [Unreleased]

### Added

- `@arnilo/prism-extensions/model-router` (plan 160 Task 2): native model router package over `model.call`. Routes turns between candidate models using ordered or cost/latency selection, admits budgets atomically, enforces rate and circuit limits, and falls through to fallback candidates on errors before output. Retired the `@arnilo/prism-core/governance/model-router` subpath and `createGovernedProvider`/`providerSource` facades.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./store-codecs

## [Unreleased]

### Changed

- `rowToSessionEntry` keeps any numeric `schema_version` instead of dropping everything but `1`, so a SQL store
  returns an entry from a newer schema unchanged (plan 215 Task 29, `docs/compatibility.md`).

### Added

- `@arnilo/prism-extensions/store-codecs` (plan 153 Task 4): the row codecs, cursor codecs, ownership-scope
  helpers, and SQL query-semantics helper moved out of `@arnilo/prism-core/sessions/codecs` and
  `@arnilo/prism-core/sessions/query-semantics` into a plain library workspace that the SQL store
  packages share. It default-exports no `definePackage` and claims no slot.
- `@arnilo/prism-core/sessions/codecs` is deleted, so the SQL codecs now have exactly one home.
  `@arnilo/prism-core` depends on this package while its Postgres tree is still in the family package
  (it moves to `@arnilo/prism-extensions/store-postgres` in plan 153 Task 5).

### Changed

- The checkpoint and lease conflict errors are defined here instead of imported from `@arnilo/prism`
  (plan 168 Task 4): `CheckpointConflictError`/`CHECKPOINT_CONFLICT_CODE` and
  `LeaseConflictError`/`LEASE_CONFLICT_CODE`. The **code** is the cross-package contract, so consumers
  match `error.code` and a store package never loads the workflows engine.

## [0.1.0] - 2026-08-09

Initial published surface for the lockstep line. See the root `CHANGELOG.md`.

## [0.0.28] - 2026-08-08

Prior line. See the root `CHANGELOG.md`.

### ./store-jsonl

## [Unreleased]

### Added

- Forward compatibility (plan 215 Task 29): a line of an unknown `kind` with a valid envelope, or with a
  `schemaVersion` newer than the kernel's, is returned unchanged as an opaque entry instead of being reported in
  `errors`. The store warns once through the new `logger` option (`createJsonlSessionStore({ dir, logger })`;
  the package passes `prism.log`). A structurally invalid line is still an error. See `docs/compatibility.md`.
- `@arnilo/prism-extensions/store-jsonl` (plan 153 Task 3): the JSONL session store moved out of the kernel's
  `./node/session-store-jsonl` subpath. The package default-exports a `definePackage` definition with
  `capabilities: ["slot:store"]` and config `{ dir }`, and claims the slot with
  `prism.slots.store.provide(createJsonlSessionStore({ dir }))`.
- One JSONL file per session (`<dir>/<sessionId>.jsonl`) instead of the 0.12 single caller-named file.
  `listSessions` and `deleteSession` join the store, and `searchSessions`/`list`/`get` work across the
  directory.
- `listSessions` samples the first and last line of each file (never the transcript) and applies the
  ownership scope from those lines; `deleteSession` removes one file and refuses a session outside the
  scope.
- A session id outside the accepted alphabet fails closed with `JsonlSessionStoreError`
  (`invalid_session_id`) before any filesystem call, covering `..` and path separators.
- Exact-retry dedup survives a restart: the keys live in `<dir>/.idempotency.json`, written atomically
  and read fail-soft.
- `readJsonlSessionEntries(path)` is a named export, so a host can parse a file (quarantining bad
  lines) without constructing a store.

## [0.1.0] - 2026-08-09

- Release-graph anchor: every first-party manifest carries `0.1.0` and `0.0.28` changelog sections.

## [0.0.28] - 2026-08-08

- Prior release anchor carried by the lockstep line.

### ./store-postgres

## [Unreleased]

### Added

- `@arnilo/prism-extensions/store-postgres` (plan 153 Task 5): the PostgreSQL session store moved out of
  `@arnilo/prism-core/sessions/postgres` into a source-exported package on the lockstep line. The
  default export is a `definePackage` definition (`capabilities: ["slot:store", "credentials"]`, config
  `{ url, schema?, pool? }` with `url` a ref-only `x-prism-secret`, and the `postgresStore({ url })`
  instance shorthand) whose `setup` resolves the `url` ref through `prism.credentials.resolve` and
  claims the slot with the persistence object. `pg` is a dependency of this package alone and loads
  lazily; the kernel and `@arnilo/prism-core` never load it. A missing `url` (without a caller-owned
  pool) fails the load with a field-naming error rather than a schema `required`.
- The store gained `listSessions` (one indexed page on `prism_sessions(updated_at, id)`, keyset
  cursor, ownership scope from entry metadata, leaf id plus message count per page),
  `deleteSession` (one transaction, fail-closed scope check, no row left behind), and
  `mergeSessionMetadata` (the session-record merge the kernel's title path writes through).

### Changed

- `setup` registers `prism.services.provide("checkpoints", …)` and `prism.services.provide("leases", …)`
  over the same pool the store slot uses (plan 168 Task 4), so a listed workflows package gets durable
  checkpoints and leases with no second connection. The store contracts (`CheckpointStore`,
  `LeaseStore`) now come from `@arnilo/prism-extensions/workflows` as `import type` only.

## [0.1.0] - 2026-08-09

- Initial `@arnilo/prism-extensions/store-postgres` package skeleton.

## [0.0.28] - 2026-08-08

- Pre-release line, kept for the lockstep changelog anchors the docs gate pins.

### ./store-sqlite

## [Unreleased]

### Added

- `@arnilo/prism-extensions/store-sqlite` (plan 153 Task 4): the SQLite session store moved out of
  `@arnilo/prism-core/sessions/sqlite` into a source-exported package on the lockstep line. The
  default export is a `definePackage` definition (`capabilities: ["slot:store"]`, config
  `{ path, busyTimeoutMs? }`, and the `sqliteStore({ path })` instance shorthand) whose `setup` claims
  the slot with the `SessionStore` facet of `createSqlitePersistence`. A missing `path` fails the load
  with a field-naming error rather than a schema `required` (plan 152 Task 6's config rule).
- The store gains the two optional `SessionStore` capabilities: `listSessions` (one indexed page on
  `prism_sessions(updated_at, id)`, newest-first with a keyset cursor, entry-metadata ownership scope,
  and the title/`workspaceRoot`/message-count/tip summary fields, with one leaf and one count query per
  page) and `deleteSession` (one transaction over entries, FTS rows, idempotency keys, branches, runs,
  events, tool calls, usage, and the record row; fail-closed and non-enumerating for an absent,
  entry-less, or foreign-scope session). The store now passes `storeConformance` with `reopen` and
  `exerciseConcurrentParentAppend`.
- Companion stores stay named exports from the same package (`createSqliteCheckpointStore`,
  `createSqliteLeaseStore`, `createSqlitePersistenceLifecycle`, the migration and DDL constants, and
  the migration appliers) because they share one database and one migration history; their contracts
  are the `checkpoints`/`leases` service contracts in `@arnilo/prism-extensions/workflows` (plan 168 Task 4).
- `@arnilo/prism-core/sessions/sqlite` and `/sessions/codecs` are deleted with no alias. The shared
  codecs now live in `@arnilo/prism-extensions/store-codecs`; importers migrate to the packages
  (`@arnilo/prism-core` keeps the codecs as a dependency for its Postgres tree until plan 153 Task 5).

### Changed

- `setup` registers `prism.services.provide("checkpoints", …)` and `prism.services.provide("leases", …)`
  over the same `SqlitePersistence` it puts in the store slot (plan 168 Task 4), so a listed workflows
  package gets durable checkpoints and leases with no second `Database`. The store contracts
  (`CheckpointStore`, `LeaseStore`) now come from `@arnilo/prism-extensions/workflows` as `import type` only.

## [0.1.0] - 2026-08-09

Initial published surface for the lockstep line. See the root `CHANGELOG.md`.

## [0.0.28] - 2026-08-08

Prior line. See the root `CHANGELOG.md`.

### ./compaction

## [Unreleased]

### Changed

- `trigger` (plan 157 Task 5): set it to a JSON-safe `CompactionTrigger` and the package registers it as the session's `compaction.when` vote, so the auto gate travels with the package instead of the host. Past the gate it returns `{ compact: true }`, below it `{ compact: false }` (plan 194 Task 2), so the kernel's `compaction.thresholdEntries` fallback — now used only when every handler abstains — cannot override it. Omitted, no handler is registered and the fallback owns the decision. The model-ref config key now accepts a model object as well as a `"provider/model"` string (the outer schema node stays open so the `anyOf` branch validates the keys).

### Added

- The LLM compactor's stored `compaction` entry now carries `data.trigger` (`"manual"`, `"auto"`, or `"overflow"`), matching the kernel compactor, so a host can tell why a branch was compacted (plan 194 Task 3). Progress events (`compaction.completed`) carry the same value.
- `@arnilo/prism-extensions/compaction` (plan 157 Task 3): the LLM summarization compactor moved out of
  `@arnilo/prism-memory`'s `./compaction/llm` subpath into a source-exported package on the lockstep
  line. The default export is a `definePackage` definition that claims the `compaction` slot and
  summarizes the dropped history with one model call per compaction, through
  `prism.models.client(config.model ?? ctx.session.model)`. Config: `{ model?, profile?, keepRecentTokens?, maxSummaryTokens?, summaryPrompt? }`.
  Installing the package is the opt-in; without it the kernel's deterministic compactor makes no
  model call.
- The `compaction.fallback` package event: a failed summary falls back to
  `prism.slots.compaction.default` with a redacted, bounded reason instead of failing the run or
  leaving the branch uncompacted. An aborted signal still propagates and appends nothing.
- The coding profile keeps the latest plan turn (`todo_write` result plus its call) out of the cut,
  so the plan survives any number of compactions.

### Removed

- `@arnilo/prism-memory`'s `./compaction/llm` subpath and the inert `llmCompaction` package. The
  moved module surface (`prepareLlmCompaction`, `serializeCompactionConversation`,
  `collectFileOperations`, the limits and token estimators, the prompts) stays available as named
  exports of the new package's modules for tests and hosts that build their own compactor.
- The `provider`, `summaryProvider`, `summaryModel`, `credential`, `credentialRequest`,
  `providerOptions`, `requestTransforms`, `thinkingLevel`, and `maxOutputTokens` compactor options.
  The model call is the kernel's (`models.client`), the credential is the credentials slot's, and
  the request budget is derived from `maxSummaryTokens`.

## [0.1.0] - 2026-08-09

Initial published surface for the lockstep line. See the root `CHANGELOG.md`.

## [0.0.28] - 2026-08-08

The LLM compactor shipped inside `@arnilo/prism-compaction-llm` and then `@arnilo/prism-memory`'s
`./compaction/llm` subpath before this package existed; see those packages' changelogs for the
pre-split history.
