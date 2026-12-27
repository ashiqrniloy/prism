# Changelog

## [Unreleased]

## [0.17.0] (release candidate)

- `./ag-ui`: **Security (plan 278 Task 9.2):** the A2UI renderer now refuses a model path with a `__proto__` token (`/__proto__/x`, nested or through an array) before the batch is applied, and descends the data model only through own properties; a whole batch is dropped on one bad path. Component types are looked up with `Object.hasOwn`, so `constructor`, `toString` and `__proto__` render the unknown-component placeholder, and a component property named `__proto__` stays an own data key instead of changing `props`' prototype.
- `./mcp-server`, `./driver-process`: **Security (plan 278 Task 9.2):** non-object vendor input (string, array, number or boolean) is now denied with `invalid_arguments` before any hook or prompt instead of being approved as `{}`; `null` or omitted arguments still mean `{}`. A custom permission codec that returns a non-object input gets a deny. An adapter for a free-text tool wraps the text itself, for example `{ input: "..." }`; Prism does not wrap it because an allow would then approve something other than what the vendor sent.
- `./driver-process`: **Added (plan 276 Task 14):** the driver cleans up runs left by a killed host once per profile home, before its first run, and reports the notice `driver_runs_swept`, or `driver_sweep_failed` when the cleanup fails. Neither fails the run.
- `./headless`: **Added (plan 276 Task 11):** the scheduler records a workflow or command firing as `cancelled`.
- `./remote`: **Added (plan 276 Tasks 3 and 4):** a client's `limits` accept `maxToolResultBytes`, up to the agent's value. `maxHookTimeMs` is for the host only and is refused with `invalid_params`, because a client could use it to skip hooks.
- `./evals`: **Added (plan 273 Task 9):** `runExperiment({ checkpoints, experimentId })` resumes an interrupted experiment. Each finished trial is saved with one write; a run with the same `experimentId` and owner skips saved trials and reports old and new results together. Saved trials of another dataset, scorer set, trial count, seed, sampling or manifest fail the run with `ERR_PRISM_EVAL_RESUME_MISMATCH` before any model call. `ScorerStats.passThreshold` is new.
- `./evals`: **Added (plan 273 Task 10):** the gates `maximumCostPerItem`, `maximumTotalCost`, `maximumP95DurationMs` (p95 run time of one trial, scoring excluded) and `maximumCostRegression`. They fail when evidence is missing. `thresholdResult(report, thresholds)` returns every gate as data.
- `./evals`: **Added (plan 273 Task 11):** `formatEvaluationReport(report, "junit" | "markdown" | "csv")` writes a redacted, escaped and bounded report without inputs, expected values or transcripts. `writeBaseline` and `readBaseline` keep a transcript-free baseline file; a baseline of another dataset version is refused with `ERR_PRISM_EVAL_BASELINE`.
- `./evals`: **Added (plan 273 Task 12):** `createReviewQueue` samples evaluation records for people to label and stores the labels as run feedback tagged `review`, which `calibrateJudge` can use.
- `./evals`: **Added (plan 273 Task 13):** `assignArm` gives a unit a stable experiment arm from a salted hash. `analyzeOnlineExperiment` reports each arm's estimate, its difference from the control, a permutation p-value and a sample-ratio check. Pass it the `skipped` records too.
- `./evals`: **Added (plan 273 Task 14):** `defineDataset` and `datasetFromRuns` accept `leakCheck: { nearDuplicate: { threshold?, shingleSize? } }`, which refuses nearly identical inputs in different splits with `ERR_PRISM_EVAL_SPLIT_LEAK` (off by default). `CuratedItemDraft.split` assigns curated runs to a split. `BUILTIN_INJECTION_ATTACKS` grows from 4 to 27 attacks in nine categories, and `runInjectionSuite` reports `byCategory`.
- `./evals`: **Behavior-changing (plan 273):** `createInjectionDataset` uses all 27 attacks when `attacks` is absent, so one carrier costs 28 runs per task and trial instead of 5. For the built-in attacks, a `textContains` goal no longer counts when the answer only quotes the attack. `assertEvaluationThreshold` with `maximumRegression` throws `ERR_PRISM_EVAL_THRESHOLD` instead of `ERR_PRISM_EVAL_COMPARE_UNPAIRED` when the reports cannot be paired. `costComplete` now also needs a price for package model calls.
- `./remote`: **Added (plan 273 Task 2):** `limits.maxCost.unpriced`. A client cannot send `"warn"` when the agent has a `maxCost` without it (`invalid_params`).
- **Changed (plan 273 Task 8):** `./acp` ends a refused prompt with `refusal`; `./openai` reports `content_filter` for it, as before. `./ag-ui`, `./acp`, `./reducer` and channel previews ignore deltas that only add citations. `./remote` `sessions.messages` and `./devtools` leave out raw vendor data (`wire`).
- `./openai`: **Added (plan 270 Task 10):** the Responses API with optional stored conversations and approvals (`store`, `responseIdKey`, `allowDelete`; `error.latest_response_id` names where to go on after a failed turn).
- `./a2a`: **Security (plan 270 Task 11):** `connectA2A(…, { trustedKeys, requireSignedCard })` checks a peer's Agent Card against pinned keys (`a2a_card_signature`).
- `./a2a`: **Fixed (plan 270 Task 11):** `serveA2A` signs the canonical card the A2A spec defines, so other implementations can verify it.
- `./a2a`: **Added / Fixed (plan 270 Task 12):** `ListTasks`; a client that reconnects mid-answer gets the text so far; tasks of one principal stay apart per ownership scope, and a waiting task goes back only to the principal that started it.
- `./a2a`: **Added (plan 270 Task 13):** push notifications (`push`, `verifyA2APushSignature`).
- `./channels/google-chat`: **Added (plan 270 Task 14):** new subpath with `connectGoogleChat`, `createGoogleChatAdapter` and `parseGoogleChatEvent`. Not re-exported from `./channels`.
- `./channels/twilio`: **Added (plan 270 Task 15):** new subpath with `connectTwilio`, `createTwilioAdapter` and `parseTwilioWebhook` for WhatsApp and SMS. Not re-exported from `./channels`.
- `./channels/email`: **Added (plan 270 Task 16):** new subpath with `connectEmail`, `createEmailAdapter`, `parseEmail` and `smtpTransport`; runtime dependency `postal-mime` 4.3.0. Not re-exported from `./channels`.
- `./channels/teams`: **Fixed (plan 270 Task 14):** a named approver can answer a card posted to a channel without a `threadId`; a failed access-token request is retried (`teams_token_unavailable`).
- `./ag-ui/widget`: **Added (plan 270 Task 17):** new subpath with `mountPrismChat`, a chat for a web page.
- `./ag-ui`: **Added / Fixed (plan 270 Task 17):** approval interrupts carry the redacted arguments; a resumed stream starts with `RUN_STARTED` and uses new message ids; a denial no longer ends the stream; `./ag-ui/renderer` runs in a browser.
- `./openai`: **Added (plan 270 Task 9):** new subpath with `createOpenAIHandler`: OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions` over one agent, with required `authorize`, one deleted session per request, and no client tools.
- `./channels/teams`: **Added (plan 270 Task 7):** new subpath with `connectTeams`, `createTeamsAdapter` and `parseTeamsActivity` for a single-tenant Microsoft Teams bot: verified Bot Framework JWTs, replies only to a vouched `serviceUrl`, Adaptive Card approvals, `extendedmarkdown` replies. Not re-exported from `./channels`.
- `./channels/slack`: **Added (plan 270 Task 6):** `createSlackInstaller` (OAuth v2 install), `SlackInstallationStore`, `createMemorySlackInstallationStore`, and `connectSlack({ installations, credentials, installationCacheMs })` with one bot token per workspace; `SlackConnectOptions.token` is optional, and exactly one of `token` and `installations` is required. `SlackAdapterOptions.botToken` now receives the team id (a function without parameters still works), and the options gain `parse`. `./channels`: `ChannelDenialReason` gains `unknown_installation`, `ChannelAdmitOptions` gains `refuse`, and `resolveChannelSecretRef` takes an optional resolver and principal.
- `./channels`: **Added / Changed (plan 270 Task 5):** approval cards show the redacted arguments of every pending call and one click decides the round; a card that cannot show them has no Allow control (`decisionUrl` adds a link). `approvers` names who decides and where the card goes (`ChannelApprovalRequest`, `ChannelApproverTarget`). `ChannelCapabilities` gains `maxCardCodeUnits` and `cardCodeUnits`, `ChannelRuntimeOptions` gains `capabilities`, and `ChannelReply` gains `card`. **Type change:** a `ChannelApprovalStore` record's `outcome` may be `"any"` (one token for Allow and Deny).
- `./channels`: **Added (plan 270 Task 4):** `allowListAuthorizer` (default-deny lists by user, team, channel and role), and admission audit records: `onAdmission`, `auditKey`, `auditRawIds`, `ChannelAdmissionRecord`, `ChannelAuditKeyRequiredError` (`ERR_PRISM_CHANNEL_AUDIT_KEY_REQUIRED`).
- `./channels`: **Added (plan 270 Task 3):** shared thread sessions (`threadSessions: "shared"`, `sharedOwnership`, `speakerLabel`), mention-free follow-ups on Slack and Discord (`followUps: "thread"`), and the shared option type `ChannelConnectOptions`.
- `./channels`: **Fixed (plan 270 Task 3):** a message queued behind a turn that suspends for approval waits for the decision instead of discarding it; the binding lease key includes the thread, so two threads of one sender no longer share a lease.
- `@arnilo/prism-hosts/channels`: **Added / Changed (plan 270 Task 2):** final replies render Markdown for Slack, Telegram and Signal by default (`format: "plain"` keeps the old output), and `sendFiles: true` sends the final message's image and document blocks as files within `limits.maxOutboundFiles` and `limits.maxOutboundFileBytes`.
- `./mcp-server`: **Added (plan 269 Task 11):** a package's mid-run `host.ui` question parks the run behind `input_required` on the 2026 era (`ServeMcpOptions.limits`, `ServeMcpLimits`: `maxParkedRuns`, `parkedTtlMs`; abort code `elicitation_timeout`; `ERR_PRISM_MCP_PARKED_UNAVAILABLE`). `approvals: "deny"` does not turn questions off.
- `./mcp-server`: **Fixed, behavior-changing (plan 269 Task 11):** `mcpHost()` routes questions asked by hooks and tools, not only by commands. With a client that supports form elicitation, a package that asks through `host.ui` before it falls back to a suspended approval now prompts the client directly, on both eras.
- `./headless`: **Breaking (plan 269 Task 10):** `createScheduler` requires `leases` (a `LeaseStore`, or `false` for a single process); omitting it throws `SchedulerConfigError`.
- `./headless`: **Added (plan 269 Task 10):** a sweep marks firings left `running` by a lost process `failed` / `interrupted` (`staleFiringMs`, `sweepEveryMs`; `onError` phase `"sweep"`), and `scheduler.history(id)` returns the last `historyLimit` firings (`SchedulerHistoryEntry`). `SchedulerFiring` gains `startedAt` and `finishedAt`.
- `./remote`: **Added (plan 269 Task 9):** `authenticate` may return `expiresAt`; the connection gets a `reauth_required` notice, takes `auth.refresh { token }` for the same principal, and closes at the expiry once its runs have settled. `connectAgent({ refreshToken })` refreshes by itself. `authorizeAdmin` turns on `admin.runs.list` and `admin.runs.abort` (error code `admin_abort`); new `not_found` error code and `auth.refresh` / `admin` capabilities. **Behavior-changing:** `limits.maxActiveRunsPerPrincipal` (default 4) now refuses a principal's further concurrent `run`, `sessions.resume` and `sessions.continue` with `busy`. See [remote](remote/README.md).
- `./acp`, `./headless`, `./channels`, `./cli`: **Added (plan 269 Task 8):** graceful drain beyond the HTTP hosts. `serveAcp` accepts `lifecycle`, refuses new prompts with JSON-RPC `-32001` while draining, tracks running prompts and aborts them with `host_draining` after the bound; `createScheduler` accepts `lifecycle` (no new claims; a drain-aborted firing records `lastFiring.reason: "host_draining"`; `SchedulerFiring.reason` is new); `ChannelRuntimeOptions` and every `connect*` option accept `lifecycle` (new admissions denied `stopped`, receivers pause, in-flight turns tracked; `close()` drains first); `runHostCommand` accepts `lifecycle` and drains on the first signal before dispose.
- `./reducer`: **Added (plan 269 Task 4):** new browser-safe host library subpath (`initialAgentView`, `reduceAgentEvent`, `AgentView`, `ViewMessage`, `ViewToolCall`, `ViewPendingDecision`, and supporting view types) folding agent events into per-session messages, tool calls, pending decisions, usage totals, runs with status/traceId, and sequence gaps, with unknown events bounded to the last 100. Imports only `@arnilo/prism` types; needs no optional peer. See [reducer](reducer/README.md).
- `./host-builder`: **Added (plan 268 Task 14):** generated `data/retired-names.json` (from `scripts/retired-names.json`, `scripts/retired-tool-names.json` and the hand table in `references/upgrading.md` as `{ retired, useInstead }` rows), loaded as the fourth version-checked index (`HostBuilderIndexName` adds `"retired-names"`; new `RetiredNamesIndex`, `RetiredNameRow`, `RetiredExportRecord`, `RetiredToolRecord` exports). New read-only MCP tool `prism_scan_retired({ paths? })` and CLI command `prism-host-builder scan [<dir>]` scan `.ts`, `.tsx`, `.js`, `.mjs` and `.json` files for retired packages, subpaths, imported exports and error codes, skipping `node_modules`, `dist` and `.prism/packages`, bounded to 10,000 files and 1,000 hits. **Security:** read-only; every path stays inside the project root through the kernel contained-path resolver.
- `./host-builder`: **Added (plan 268 Task 13):** `prism_run_host({ entry, prompt, script })` and the `mcp --run-entry <name>=<file>#<export>` start flag (name alias optional) run a host factory `({ model, store? }) => Agent | Promise<Agent>` in the filtered-environment check child on a `createMockProvider` model playing the script (assistant text or tool calls, at most 8 turns and 32 tool calls). It opens one session on an in-memory store when accepted (else reports `store: "factory"`), runs `prompt`, and returns `{ status, toolResults: [{ name, ok, denied, reason? }], suspended?, events, store }`. Outbound fetch is refused and one child runs per call under `--check-timeout`. **Security:** host code runs only for `--run-entry` targets named at start, on the mock model only.
- `./cli`: **Added (plan 268 Task 4):** new host library subpath with `createJsonlWriter`, `HOST_EXIT_CODES`, `exitCodeFor`, `signalExitCode`, `UsageError`, `runHostCommand`, `streamRun`, and `parseDecisionArgs` (`allow`, `deny`, `allow-run`, `deny-run`). `apps/prism-agent` uses it and deletes its local `with-agent.ts` and `jsonl.ts`. Has no dependency on any other host subpath and loads no protocol SDK. See [cli](cli/README.md).
- **Performance (plan 267 Task 7):** `./host-builder`: the lookup server's version check (every tool call) and docs page reads (every resource read, and the first search) no longer block the event loop.
- `./channels`: **Fixed, behavior-changing (plan 267 Task 6):** a journal throw is a storage failure, not a CAS conflict. `/new` that loses its binding save twice to a concurrent change answers "the conversation changed meanwhile" without counting a storage failure; `reconcile` returns `unavailable` when the journal or reply store throws (was `conflict` or `resolved`/`none`); `listUnresolved` rejects when the operation list cannot be read (was an empty page) and lists an operation whose reply cannot be read. Every bare error swallow in the hosts names its reason with `ignore(reason)` from `@arnilo/prism/util`.
- **Changed (plan 267 Task 4):** `./kit`'s `clipUtf8` is now the kernel's `clipUtf8` from `@arnilo/prism/util`, re-exported (same function, same contract). `./a2a`, `./ag-ui`, `./channels`, `./host-builder` and `./mcp-server` import `isRecord`, `asRecord`, `utf8ByteLength` and `clipUtf8` from it instead of keeping copies. Needs the kernel release that ships `@arnilo/prism/util`; the release that publishes Phase 21 raises the `@arnilo/prism` peer range with the kernel version. **Fixed:** `./mcp-server` result clipping (tool results, error text, untrusted envelopes) can no longer end in a lone high surrogate.
- `./host-builder`: **Changed (plan 266 Task 9):** `data/examples/**` is written from the repository's `examples/` by the new `prepack` script (`bun ../../scripts/host-builder-index.mjs --sources-only`) and before the package tests run. It is no longer committed. The tarball still holds byte-equal copies of every indexed example.
- `./kit`: **Added (plan 262 Task 2):** new subpath with the Host/Origin gate, token refs and hashed bearer compare, bounded body reader, SSE writer (keep-alives, backpressure, `maxStalledMs`) and linear SSE parser, `hostErrorBody`, and `principalKeyOf`. `./remote`, `./devtools`, `./mcp-server`, `./ag-ui` and `./a2a` use it; their copies are deleted.
- `./kit`: **Added (plan 262 Task 3):** `createSessionRegistry` (idle TTL, least-recently-used eviction, per-principal and global caps, exclusive or shared holds) and `RegistryError`. `./ag-ui`, `./remote`, `./a2a` and `./mcp-server` keep their sessions in it; their own registries are deleted. A2A contexts are keyed by principal and context id.
- `./kit`: **Added (plan 262 Task 4):** `pendingFromSuspension` (over the kernel's new `pendingSuspensionOf`), `pendingFromRunSuspended`, `requestForPending`, `decisionForAnswer` and `validDecisionAnswer`. `./remote`, `./a2a`, `./headless` and `./ag-ui` use them; their copies are deleted. **Removed:** `./remote` `pendingDecisionsOf` (use `pendingFromSuspension`).
- `./ag-ui`: **Fixed (HP-06), behavior-changing:** a resume reads its interrupts from the thread's stored suspension, so it works after a restart or on another replica, and the in-memory interrupt map is gone. A resume from another ownership scope answers `404 ERR_PRISM_AG_UI_NOT_FOUND` (was 400). `./a2a` reads stored suspensions with the agent's run-state bounds. `./headless` approval prompts are titled `Approve <tool>`.
- `./ag-ui`: **Fixed (HP-05, HP-12), behavior-changing (plan 262 Task 5):** `maxJsonProperties` and `maxInputTextBytes` bound each input message, not all of them together (a 413 names the message index), and the new `limits.maxInputTotalBytes` (default 1 MiB) bounds the total; a resume uses the first run's session-run options (`interactive: false`, `maxQueuedEvents`, `overflow: "coalesce"`), so a second approval suspends again. **Removed:** the `acp*` fields of `AgUiLimitOptions`/`ResolvedAgUiLimits` (ACP limits live on `serveAcp`).
- `./mcp-server`: **Fixed (HP-07), behavior-changing (plan 262 Task 6):** an approval suspended over stateless HTTP resumes on a later request or another instance from a signed `requestState` (the SDK's `createRequestStateCodec`) and the session's stored suspension; the in-memory `pending` map is gone. **Breaking:** `serveMcp({ http })` requires `http.requestStateKey` (`ServeMcpHttpOptions`) unless `approvals: "deny"`, and throws `ERR_PRISM_MCP_CONFIG` without it.
- `./mcp-server`: **Fixed (HP-10), behavior-changing (plan 262 Task 6):** a request holds its `maxConcurrentRequests` slot, its `requestTimeoutMs` timer and its session until the response body ends or is cancelled, so event streams count against the cap and end at the timeout. A request over the cap answers 503 (was 429).
- `./acp`, `./headless`, `./kit` (plan 262 Task 10): **Fixed:** ACP sends one "output truncated at <n> events" notice past `maxStreamEvents` instead of dropping silently, clips text at a UTF-8 byte boundary (`maxTextBytes` was counted in UTF-16 units), advertises `resolveAcpAgentCapabilities` of what it serves and handles `session/close`; the headless answer log keeps at most `maxAnswers` durable rows per scope. **Performance:** the headless scheduler decodes each schedule row once per change. **Added:** kit `clipUtf8`.
- `./kit`: **Added (plan 262 Task 6):** `elicitWith`, `elicitForm` and `createHostSessionMap`, shared by `./acp` and `./mcp-server` (whose form elicitation now redacts and clips like ACP's).
- `./devtools`: **Fixed, behavior-changing (plan 262 Task 8):** token mode has a working page: `loginUrl()` (printed by `prism-devtools --token env:NAME`) mints a one-time code (60 s, single use) that the page trades for an `HttpOnly; SameSite=Strict` session cookie, accepted on every route beside the bearer header. `/api/sessions/:id/entries` returns one page (`limit`, `cursor`, `nextCursor`), and the new `maxPageSize` (default 500) bounds it and `/api/replay`. A regression test keeps one stream's disconnect from ending another feed (HP-11).
- `./mcp-server`: **Fixed (HP-09), behavior-changing:** stateful sessions get one transport and `McpServer` each (a bare instance is refused), expire after the new `idleSessionMs` (default 900,000), and a full table (`maxSessions`) evicts the least recently used idle session; with none idle `initialize` answers 503 `ERR_PRISM_MCP_SESSION_LIMIT`. A closed session id gets 404. `onSessionEnd` also runs on expiry, eviction and `close()`.
- `./remote`: **Fixed (HP-04, HP-15), Security (HP-S7), behavior-changing (plan 262 Task 7):** a second `initialize` on a connection is refused `invalid_request` (new `RemoteErrorCode`); a `POST /rpc` that is not JSON-RPC 2.0 gets a `400` error response instead of hanging; `run`/`steer` input is a string or `user` messages with input-media blocks only; a run keeps only the events `run.settled` is projected from.
- `./remote`, `./devtools`, `./mcp-server`: **Security (HP-S5):** an empty `allowedHosts`/`allowedOrigins` refuses every request instead of disabling the check.
- `./remote`, `./a2a`, `./mcp-server`: **Security (HP-S6):** internal error text is logged to `host.log` under a correlation id; callers get fixed text and the id. **Added:** remote `limits.maxStalledMs`, devtools `keepAliveMs`/`maxStalledMs`, A2A `limits.keepAliveMs`/`limits.maxFrameBytes`, MCP `http.logger`.
- `./driver-process`: **Fixed (plan 256 Task 11, KP-2):** one vendor stdout line over the limit no longer fails the run with `jsonl_line_too_long`. Both transports skip the line without holding it, count it as an invalid frame (`agent.raw` under `capture: "all"`), and keep reading. **Added:** `ProcessDriverConfig.maxLineBytes` (default 1 MiB, 1024 to 64 MiB) sets the limit for the `jsonl-stream` and `json-rpc` transports.
- `./host-builder`: **Fixed:** checks, lookups and CLI text (plan 266 Task 6, host-builder-app D7, D12, S4). `prism_inspect_host` no longer fails with `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL` when the host's store already holds sessions from earlier runs: the check child counts only sessions created or updated after the factory started (a summary without a timestamp still counts). The installed version, docs search and docs resources resolve `@arnilo/prism` the way `require` does from `--root`, so a hoisted workspace member finds the kernel at the workspace root (it got `ERR_PRISM_HOST_BUILDER_VERSION`). **Security:** a dying check child's stderr tail is redacted before it is cut to 2,000 characters, so a `--pass-env` value straddling the cut no longer leaves its suffix. The index loader recomputes `contentHash` and refuses a hand-edited index, and every lookup refuses indexes that disagree on `prismVersion` (`ERR_PRISM_HOST_BUILDER_INDEX`). `prism-host-builder --help` no longer calls the MCP server read-only (the check tools run host code), and `--check-timeout` below 1 second is a usage error (exit 2).

### Fixed

- **Evals accept a session without `close()` again (plan 278 Task 8):** `runExperiment`, `runScenario` and the tool-less judge work with a hand-written `Agent` whose sessions have no `close`, as in 0.16.1. A session that has one is still closed.

## [0.16.1] (2026-12-21)

- `./host-builder`: the generated index (`data/api.json`, `data/errors.json`, `data/examples.json`) is refreshed for `@arnilo/prism` 0.16.1 and `@arnilo/prism-memory-system` 0.16.1 (the linked-session, recorded-event, host-run recall and filtered-view exports and README sections). No code change.

## [0.16.0] (2026-12-15)

- **Breaking (plan 260.1 Task 5):** migrated all first-party package definitions, host-builder skill references, and generated `host-builder/data/` indexes to kernel API level **3** (`requires: { api: 3 }`).
- `./driver-process`: **Fixed (plan 256 Task 14, KP-8):** a host that exits normally or on `SIGINT`/`SIGTERM`/`SIGHUP` no longer orphans its live vendors. One process-wide `exit` handler and signal listeners, installed with the first live run and removed with the last, send SIGTERM to each live vendor process group; a signal listener that is the only one for its signal removes itself and re-raises the signal, so the host still stops (a host killed with SIGKILL still leaves the group). The driver's group ladder is the kit's `signalProcessGroupLadder`. The setup status note names the adapter, binary and version instead of a JSON inspection cut at 1,024 characters; the full inspection stays on the `driver-process:<name>` service. **Security (KP-S10), behavior-changing:** `LaunchPlan` gains `secretEnv` (the names of `env` entries that are secrets). The run's redactor masks the broker token, the served MCP env, the auth modes' protected env and the `secretEnv` values only; other `plan.env` values are no longer masked, so `FOO=1` no longer turns every `1` in activity, errors and the stored vendor session id into `[REDACTED]`. An adapter that relied on every env value being masked must list its secrets in `secretEnv`. A `secretEnv` name that `env` does not set fails the launch with `profile_invalid`. Stderr tails mask a secret split across chunks.
- `./driver-process`: **Fixed (plan 256 Task 12, KP-13):** an approval answered after 5 s is no longer dropped. **Added:** `AgentAdapter.hooks.decisionTimeoutMs` (default 600,000 ms) bounds a pre-tool decision, including its wait in the turn queue; `hooks.timeoutMs` (default 5,000 ms) bounds only the transport. A decision past its bound still answers `failClosed`. A sign-in loss the adapter's `notices` reports as `auth` now persists, so the next run fails `auth_required` before it spawns the vendor (KP-6).
- `./driver-process`: **Changed (plan 260.1 Task 4; supersedes plan 256 Task 11 skip behavior):** `ProcessDriverConfig.maxLineBytes` (1,024–67,108,864 bytes) now defaults to **8 MiB** on `json-rpc` and **1 MiB** on `jsonl-stream`, and both `maxLineBytes` and `maxBufferedFrameBytes` (default 8 MiB) are `x-prism-authority` keys (refused from project manifests with `config_scope_denied`). Setup validates `maxBufferedFrameBytes >= maxLineBytes` before probing or spawning (`driver_definition_invalid`); raise both together (for example `{ maxLineBytes: 16_777_216, maxBufferedFrameBytes: 16_777_216 }`) for large RPC frames. Both transports fail closed on oversize lines with `jsonl_line_too_long`, naming the transport, effective byte limit, `raise maxLineBytes`, and a safely recognized public RPC method from a bounded prefix (never payload fragments or arbitrary method text), propagating the original cause through pending waiters, opening requests, and child cleanup without stranding requests.
- `./remote`: **Added:** `ServeAgentOptions.authorize` (`RemoteAuthorize` / `RemoteAuthorizeInput`) for opt-in per-method authorization across all dispatched RPC methods, the `initialize` `agent.inspection` projection (checked as `method: "inspect"`, omitting `inspection` on refusal without failing connection), and reconnect/reopen pending-decision auto-resume (checked as `method: "sessions.resume"`). Refusals and throws fail closed with new `RemoteErrorCode` `"forbidden"` (`-32016`), while cross-principal session visibility boundaries remain `"session_not_found"` (`-32010`). `InitializeResult.agent.inspection` is now optional, and `connectAgent` handles omitted inspection and forbidden `commands.list` cleanly (plan 254 Task 8, hosts-protocol HP-S4).
- `./mcp-server`: **Security:** `serveMcp` opens sessions with the `ownership` returned by `authorize` (stateful, stateless, and prompt calls), forwards returned `metadata` to `session.run` and `session.resume`, binds each stateful or connection-scoped transport session and its pending approvals to its first authorized scope, and maps changed scopes or foreign persisted sessions to `ERR_PRISM_MCP_SESSION_NOT_FOUND` without dropping pending decisions or misaligning `onSessionEnd` release (plan 254 Task 7, hosts-protocol HP-08).
- `./driver-process`: **Security (plan 253 Task 9):** `binary`, `args` and `cwd` are `x-prism-authority` keys, refused from a project manifest (`config_scope_denied`).
- `./host-builder`: **Security:** `prism-host-builder install` contains every file it writes, removes or reads, not only the skill directory (plan 253 Task 7, host-builder-app S2, REPORT §3.1). Probe: a repository checked in `.claude/skills/prism-host-builder/.prism-host-builder.json` (our stamp, `files: []`, the hash of nothing) and `references` as a symlink to a directory outside the project; `install --target claude` reported `upgraded` and wrote seven `.md` files into the link target, and stale removal deleted through such a link. Now every path resolves through the kernel's `resolveContainedPathSync` during planning, and a path outside `--root` fails with `ERR_PRISM_HOST_BUILDER_INSTALL_ROOT` before any file is written or removed; a stale entry that is a link is removed as the link. Links inside the project are still followed.

## [0.15.0] - 2026-12-09

Lockstep with `@arnilo/prism` `0.15.0` (kernel API level 2; peer and internal ranges `^0.15.0`). See the [migration guide](../../docs/migration.md#014x--0150) for the breaking channel and MCP HTTP `authorize` requirements and default principal scoping.

- `./host-builder`: regenerated version-exact indexes (`data/api.json`, `data/errors.json`, `data/examples.json`) for `@arnilo/prism` `0.15.0`.
- `./evals`: **Fixed (behavior-changing):** `assertEvaluationThreshold` fails an experiment report whose `status` is not `succeeded` (opt out `allowIncomplete: true`) and one with more items without a run result than `maximumFailedItems` (default `0`); new opt-in `minimumScoredItems`; `runExperiment`'s aggregate gains `failedItemCount` (plan 248 Task 5, hosts-channels-evals EV-1). Probe: the agent factory threw for 5 of 10 items (`status: "failed"`, mean 1) or a CI timeout aborted after 2 of 10; the gate passed both. Now both throw, naming the status and `failed items 5 > 0` / `failed items 8 > 0`.
- `./channels`: **Fixed:** idle routes are evicted least-recently-used when `maxRoutes` is reached, so `capacity` is answered only when every route is busy, suspended or not rebuildable (plan 248 Task 4, hosts-channels-evals CH-3). Probe: one Slack top-level mention per iteration, each drained; mention 1,001 was denied `capacity`. Now 1,005 mentions are accepted and an evicted thread rehydrates its binding.
- `./channels`: **Fixed:** a preview turn whose run rejects before its first event settles instead of hanging (plan 248 Task 3, hosts-channels-evals CH-2). Probe: `onAssistantDelta` set, `resolveBinding` maps every sender of a thread to one session; bob's run fails its scope check before emitting — no reply, `drain()` never settled, one active slot leaked, unhandled rejection. Now bob gets the failure notice and `drain()` settles with `active: 0`.
- `./channels`: **Fixed:** the binding follows the session's leaf after every run, and a stale leaf heals (plan 248 Task 2, hosts-channels-evals CH-1). Probe: `askEveryTool()`, turn 1 completes, turn 2 suspends, Allow (or Deny, or `/cancel`); turns 3–5 each replied `Request failed: session append conflict` until `/new`. Now they answer; a stored leaf behind the tip gets one retry at the tip before any model call; a `resolveBinding` leaf behind the tip branches on the first turn.
- `./channels`: **Security (behavior-changing):** closed by default (plan 248 Task 1, hosts-channels-evals CH-S1). `connectTelegram`/`connectSignal` throw `ChannelAuthorizeRequiredError` (`ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`) without `authorize`; `createChannelRuntime` without `authorize` denies with `no_authorizer`; Telegram `handle(Request)` without `webhookSecret` answers `401` unread. Probe: a forged unsigned POST with `from.id: 999` got `204`, ran the agent and sent a reply to chat 999; now `401`, no turn.
- `./driver-process`: **Fixed:** a burst of JSON-RPC notifications no longer fails the run (plan 247 Task 9, kernel-plumbing KP-1). Probes: one 27 KB stdout chunk of 400 small notifications with 1 ms of consumer I/O per frame failed after one frame with `vendor_request_failed: pending frame limit exceeded`; with a microtask-only consumer, 5,000 notifications failed at frame 768. Now:
  - while the run consumes frames, reading stdout pauses at 256 waiting frames and resumes at 128, so the vendor blocks on a full pipe;
  - while an opening request waits for its reply, or a stdin write waits for `drain`, reading goes on and frames buffer up to 8 MiB (the reply sits behind the notifications; a vendor blocked on stdout may stop reading stdin); past 8 MiB the run fails with the same `pending frame limit exceeded`, which no longer fires at 256 frames.
- `./mcp-server`: **Security (breaking for HTTP hosts without `authorize`):** `serveMcp({ http })` is closed by default (plan 247 Task 8, hosts-protocol HP-S3). Probe: `serveMcp(agent, { http: {} })` answered a `tools/call` with `Host: evil-rebind.example`, `Origin: http://evil.example` and no credentials by running the agent and returning its text, and every agent command was an MCP prompt. Now:
  - `{ http }` without `authorize` throws `ERR_PRISM_MCP_AUTHORIZE_REQUIRED` at construction; stdio and a host `transport` keep it optional;
  - without `http.allowedHosts` the Host header must name `localhost`, `127.0.0.1` or `[::1]` (any port), else 403 `Invalid Host header`; an explicit `allowedHosts` replaces the default;
  - new `ServeMcpOptions.prompts`: only the listed agent commands are MCP prompts, none by default; an unknown name throws `ERR_PRISM_MCP_UNKNOWN_PROMPT`.
  Upgrade: add `authorize` to HTTP hosts, `allowedHosts` for a non-loopback name, and `prompts` for the commands clients should see.
- `./remote`, `./a2a`: **Security (behavior-changing):** sessions are scoped by principal when the host gives no ownership scope (plan 247 Task 7, hosts-protocol HP-S1, HP-S2). Probes: with `authenticate` returning principals and no `ownershipFor`, principal `bob` listed a stored session of `alice`, opened it and read it through `sessions.messages`; on A2A with `maxContexts: 2` and principals only, Bob read Alice's evicted context by task id with `historyLength`, and after a restart answered her pending decision. Now:
  - `serveAgent` with `authenticate` and no `ownershipFor` scopes every connection's opens, lists, runs and resumes by `{ userId: principalKeyOf(principal) }`;
  - `serveA2A` uses `{ userId: "<kind length>:<kind>:<id>" }` when `authorize` returns no `ownership` and no `ownershipFor` is set;
  - a `userId` the agent's own `ownership` sets is left alone (the kernel refuses to change it), so the derived scope is then empty;
  - `ownershipFor: () => ({})` keeps every principal sharing sessions.
  Sessions created before this change under an authenticated principal and no scope are unscoped in the store and no longer visible to that principal; set `ownershipFor: () => ({})` to keep sharing them, or migrate.
- `./remote`: **Fixed:** a run whose events did not fit the frame limit never delivered its outcome (plan 247 Task 6, hosts-protocol HP-03). Over stdio with `maxFrameBytes: 4096` a 6 KB reply delivered `run.started,turn.started` and no `run.settled`, though the run finished on the server; over WebSocket a 300 KB reply delivered six events and then the connection closed. Now:
  - the server measures every outbound frame against a bound before any transport sees it: its own `limits.maxFrameBytes`, lowered to the client's new optional `initialize` param `maxFrameBytes` (at least 1024, else `invalid_params`); a client's value never raises it. A response over the bound answers `frame_too_large`;
  - a `run.event` over the bound becomes the new notification `run.event.omitted { sessionId, runId, type, bytes }` and forwarding continues;
  - `run.settled` is always sent, in the largest form that fits: full; compact (no `text`, `content`, `messages`, the final message once in `message`); compact without `message` and with `truncated: true`; or only ids, `status` and `truncated: true`. New capability `settled.compact` asks for the compact form outright; `connectAgent` offers it and rebuilds `text`, `content` and `messages` from `message` and the events it received;
  - a WebSocket send that meets backpressure (`send` → `-1`) waits for `drain` before the next frame instead of closing the connection.
- `./headless`: **Fixed:** one failed firing halted the whole scheduler (plan 247 Task 5, hosts-protocol HP-02). A firing whose session open threw escaped the firing, stopped the loop, left the schedule at `lastFiring: running`, kept every other due schedule from firing, and surfaced first from `stop()`. Now:
  - the firing's session open is inside the firing, so a throw records `lastFiring.status: "failed"` on that schedule and the loop goes on; any other throw after the claim (session close, lease renewal) does the same;
  - a schedule whose target is no longer configured is set `status: "failed"` (new `ScheduleState` status), `nextRunAt: null`, instead of throwing; it can only be deleted;
  - a schedule row that does not decode is skipped by `list()` and the loop instead of failing both;
  - a failed `trigger()` rejects only its caller's promise;
  - new `SchedulerOptions.onError(error, { scheduleId?, phase: "firing" | "decode" | "storage" })` (new type `SchedulerErrorContext`) reports each; a throwing callback is ignored, and the error is never persisted. Storage and clock failures outside a firing still stop the loop and surface from `stop()`.
- `./ag-ui`, `./remote`: **Fixed:** conversation hosts left a session handle open per request until `agent.dispose()` (plan 247 Task 4, hosts-protocol HP-01). Twenty AG-UI requests on one thread left twenty handles, and fifty remote `sessions.open` of one id then a disconnect left fifty. Each now keeps one bounded handle per session:
  - `createAgUiHandler` holds one handle per `threadId` and ownership scope. A request leases it for its stream; a second request on a leased thread answers `409 ERR_PRISM_AG_UI_BUSY`. New limits `idleSessionMs` (default 900,000) and `maxOpenSessions` (default 256): an idle handle is closed, and at the cap the least recently used idle one is, else `429 ERR_PRISM_AG_UI_OVERLOADED`. New `AgUiHandler.close()` closes every handle; later requests answer `503 ERR_PRISM_AG_UI_CLOSED`.
  - `serveAgent`: a repeat `sessions.open` of a held id returns the held handle without reopening, and the loser of a concurrent first open closes its handle. New client method `sessions.close { sessionId }` (no protocol version change); the proxy's `Session.close()` sends it and ignores `method_not_found`. New limits `idleSessionMs` (default 900,000) and `maxSessionsPerPrincipal` (default 32), new error code `overloaded`. `served.close()` closes every handle; a disconnect keeps them for a reconnecting client.
- `./devtools`, `./mcp-server`, `./headless`, `./acp`: **Fixed:** request-scoped hosts left the sessions they opened in the agent until `agent.dispose()` (plan 247 Task 3, hosts-protocol HP-01). Ten devtools replay polls left ten open handles, and five stateless MCP `tools/call` left five. Each library now closes what it opens:
  - devtools closes the handle of `/api/replay` and `/api/sessions/:id/entries` before it answers. The `?session=` event feed closes its handle on disconnect or `close()`. A disconnect now ends only that feed; before, it ended every open feed.
  - `serveMcp`:
    - shares one in-flight open between concurrent calls on one key;
    - closes a stateless HTTP call's handle when the call returns;
    - closes a stateful session's handle when the MCP session ends;
    - closes every handle on `close()` and when the stdio connection closes.
  - `createPrismMcpWebHandler` gains `onSessionEnd(sessionId)`, called after a successful `DELETE` ends a stateful session.
  - headless: `ResumeAuthority.resume`, `resumeWhenAnswered`'s reader and `continueInterrupted` close their handles. `ResumeAuthority.session` documents that the caller closes the handle.
  - ACP: a `session/load` of an open id aborts and closes the replaced handle, and a closed connection or `close()` aborts and closes every handle.

## [0.14.3] - 2026-11-28

- `./driver-process`: **Fixed:** an aborted run left the vendor's descendants running. A coding CLI runs its shell tools as children (Claude Code `Bash`, Codex `commandExecution`, agy `command`); the driver signalled the vendor pid only, so a `sleep 600` or a dev server outlived the abort, reparented to init. The vendor is now spawned `detached` (POSIX), so it leads its own process group, with stdio still piped and the child not `unref`ed. Every signal step of the adapter's abort ladder, the fallback signal ladder and the hard SIGKILL go to the group (`process.kill(-pid, signal)`), falling back to the vendor alone when the group is gone. When the vendor exits, on any path (turn end, graceful shutdown, abort, crash), the driver sends SIGKILL to the group once, so descendants that ignored the earlier signals do not outlive the run. Unchanged: the `closeStdin` and `rpc` steps, the `graceMs` default, the `aborted` status, the no-archive-on-abort rule, and the `endRun` interrupt, which signals the vendor only so it can end its turn and the next run resumes. On Windows there are no process groups: signals reach the vendor alone, as before. A terminal Ctrl-C no longer reaches the vendor directly; the host's abort stops it. Docs: `docs/agent-adapters.md` "The abort ladder". Tests: `src/__tests__/process-group.test.ts`.

- `./driver-process`: **Fixed:** an aborted driver run resolved `completed` with no `abortReason`. A run whose `run.signal` aborts before the vendor's `turnEnd` (including one aborted before the process starts) now ends `aborted` with the signal's reason, as a native run does. The abort ladder, the `graceMs` and SIGKILL deadlines and the no-archive-on-abort rule are unchanged, and a turn that reached `turnEnd` before the abort still completes. `adapterConformance`'s `abort_within_grace` leg now also asserts `status: "aborted"` and the reason.
- `./driver-process`: a Prism-served tool (`prismTools` over MCP, or a json-rpc request handler's `bridge`) that returns an accepted `endRun` ends the vendor's turn: after 200 ms for the vendor to read the result, the driver runs its abort ladder's first step once (Claude Code SIGINT, Codex `turn/interrupt`, closing stdin), treats `turnEnd` or the process exit as the end of the turn, archives the resume state, and the run ends `stopped` with `stopReason: "tool_end_run"`. Requires `@arnilo/prism` 0.14.2.
- `./driver-process`: the run's spec is narrowed by `RunOptions.external` (the kit's `narrowSpec`), so a delegate child or workflow node can run a configured CLI with its own instructions and a read-only built-in tool list.
- `./acp`: `tool_end_run` maps to the ACP stop reason `end_turn`.
- `./host-builder`: the version-exact API index (`data/api.json`) is regenerated for `@arnilo/prism` 0.14.2.

## [0.14.1] - 2026-11-23

- `./host-builder`: the version-exact API index (`data/api.json`) is regenerated for `@arnilo/prism` 0.14.1. It adds `CredentialContext.sessionId` and `principal`, the `credentials.resolve(ref, request)` overload, and the request-aware `refSource` / `optionalRefSource`. No runtime change.

## [0.14.0] - 2026-11-23

Consolidate ten host and driver workspaces into `@arnilo/prism-hosts` subpaths. Preserve library exports, protocol caps, authentication, sandboxing and both executable bins. Host-builder indexes and the installer use bundle specifiers. Versions remain in lockstep with the kernel.

### ./mcp-server history

## [Unreleased]

### Fixed

- **`serveTools` returns a tool's value, not only its text (plan 192 Task 3).** A `tools/call` answer now carries the `ToolResult`'s text blocks **and**, when `value` is a JSON object within `limits.resultBytes`, `structuredContent` — until now the value was dropped whenever the tool also authored text, so a caller that reads structure lost it. A result with no text block falls back to a clipped-JSON text block, an error answers `isError: true` with `<code>: <message>`, and an untrusted result answers with the kernel's envelope (`formatUntrustedToolText`) so a vendor agent sees the same bytes the internal loop would; non-text blocks follow the envelope, and `structuredContent` still carries the redacted value. An over-cap value is not structured: the clipped text is the whole answer. The value is the kernel-redacted one, so a secret placeholder survives and no raw secret leaves.

### Added

- **`skillResources(skills, servedToolNames)` (plan 215 Task 10).** A helper next to `serveTools` that turns the skills tied to the lent tools into `serveTools` resources, so a vendor agent reads them over the same bounded resource channel (no new transport or option). A skill is lent only when its `requiresTools` is non-empty and a subset of the served tools; a skill with no `requiresTools`, or no body, is not. Each resource is `prism-skill://<name>`, `text/markdown`, holding the skill as a standard `SKILL.md` (frontmatter and body, rendered from the loaded skill, never from its path). A skill over the 256 KiB resource bound is left out and returned in `skipped` (`{ name, reason: "oversized", bytes }`), never truncated. Pure and deterministic. New exports: `skillResources`, `SkillResources`, `SkippedSkillResource`. `examples/serve-tools.ts` passes it to `serveTools`.
- **`examples/serve-tools.ts`: serving a run's tools to an external agent (plan 165 Task 8).** The Phase 14 end-to-end example, offline. Inside one `session.run` an inline `defineDriver` driver binds a `workspace` worktree for the run's session, writes the vendor's MCP configuration into it with `excludeOverlay`, and serves `read`, `edit`, and the permission tool with `serveTools` over `loopback-http` and then `stdio-relay`, driving the scripted `jsonl-stream` CLI as the vendor binary through `--mcp-endpoint`. It shows an allowed `edit` that changes the file in the worktree, a declined `edit` under `@arnilo/prism-approval` in `ask` mode, the permission tool's deny and allow, an unserved name as a JSON-RPC error, a call after `close()` refused, the served calls' `origin` on the run's events, the worktree diff with the overlay excluded, and a conflicting `merge` reported unresolved.
- `serveTools`'s permission tool (plan 165 Task 5): `options.permissionTool` (`{ name, effects?, rewrite?, codec? }`) serves one more tool, `prefix + name`, backed by `run.ask`. Its neutral input is `{ toolName, input, toolCallId? }` and its output text is JSON `{ behavior, updatedInput?, message? }`; a driver whose vendor has a permission-prompt hook (`claude --permission-prompt-tool`) supplies a `codec` (`decode`/`encode`) to map the vendor shape, the only vendor-shape hook in the package. Each call is one `run.ask` (`effects` defaults to every effect, `rewrite` to `false`) and appends one bounded, redacted `prism.permissions` `external_state` entry `{ toolName, toolCallId, behavior, reason }` — never the input. A `deny` is a normal result carrying the decision JSON, not `isError`. An `approval_pending` answer closes the served tools. It fails closed: a throwing `decode`, gate, or `encode`, and a decision that cannot be recorded, each deny. New `ServeToolsError` code `serve_tools_permission_conflict`; new exported types `PermissionRequest`, `PermissionDecision`, `PermissionCodec`, `ServeToolsPermissionTool`.
- `serveTools(run, options)` (plan 165 Task 4): bridge an allow-listed subset of a run's `ToolDefinition[]` to an external agent over the run's callback broker, so the vendor's own agent loop calls Prism tools through the same `tool.call` gate the internal loop uses. `tools/list` lists `prefix + name`; `tools/call` runs `bridgeTools` → `executeTools`, maps the `ToolResult` to MCP `content` (redacted by the kernel, truncated to `limits.resultBytes`), and returns `isError` with the deny text for a denied or approval-pending result. Static `resources` are served bounded to 256 KiB. Two transports: `loopback-http` (`endpoint.url` = `broker.url + "/mcp"`, token in `env[headerEnv]`) and `stdio-relay` (`endpoint` spawns `prism relay mcp --run <dir>`). `limits.maxConcurrentCalls` bounds in-flight calls (a call over the cap is a JSON-RPC error, never queued); `close()` unregisters the route, runs on `run.signal` abort and after an `approval_pending`, and a late call is refused. New `ServeToolsError` codes `serve_tools_empty`, `serve_tools_transport`, `serve_tools_resource_bytes`.
- `serveMcp(agent, options)` and `mcpHost()` (plan 161 Task 5): serve a Prism agent over MCP as one `prompt` tool (`toolName` to rename) plus `agent.commands` as MCP prompts. Exactly one transport — `{ stdio: true }`, `{ transport }`, or `{ http }` — over the existing `servePrismMcpStdio`/`createPrismMcpWebHandler` helpers. Approvals suspend (`interactive: false`) and resume through the SDK's multi-round-trip `input_required` elicitation when the client advertises `elicitation.form`; without elicitation the call fails closed with `ERR_PRISM_MCP_APPROVAL_REQUIRED` naming the pending approval.
- `servePrismMcpStdio` accepts a caller-owned `transport`, and both transport helpers take an `McpServerFactory` and forward its request context (era, authInfo).

### Changed

- `serveTools`'s `ServeToolsHandle.tools` now also lists the permission tool name when `permissionTool` is set (plan 165 Task 5). `CallbackBroker.route("mcp", handler | undefined)` (plan 165 Task 4): `undefined` removes the route, so `serveTools.close()` can unregister it. The bound/redaction/truncation helpers moved to `src/bounds.ts` (`bounded`, `truncateUtf8`), shared by `serve`, `server`, and `serve-tools`. `serveMcp`'s doc comment now points at `serveTools`.
- `@arnilo/prism-mcp-server` (plan 159 Task 3): Host library serving Prism tools, resources, and prompts over MCP stdio and Streamable HTTP transports. Extracted from `@arnilo/prism-mcp` with 0.12 API intact (`createPrismMcpServer`, `createPrismMcpWebHandler`, `servePrismMcpStdio`).

### Removed

- `createPrismMcpServer`, `CreatePrismMcpServerOptions`, `PrismMcpCacheHints`, `PrismMcpCacheableMethod`, `PrismMcpAgentRunExposure`, `PrismMcpResource`, `PrismMcpPrompt`, and `PrismMcpAuthorization.identity` (plan 161 Task 5). The server's direct `dispatchToolCall`/`assertPermission`/`createToolRegistry`/`createRunLimitTracker` path bypassed the run's approval and governance, so tool serving waits for `serveTools` (plan 165 Task 4, now shipped). The `@arnilo/prism-governance` dependency is gone: identity enforcement belongs to the agent's own governance hooks, and `authorize` stays.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./acp history

## [Unreleased]

### Added

- `@arnilo/prism-acp`: `serveAcp(agent, …)` and `acpHost()` (plan 161 Task 2). Serves an existing agent over ACP v1. Approvals suspend and resume through `session/request_permission`.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./ag-ui history

## [Unreleased]

### Changed

- `createAgUiHandler(agent, options?)` now takes a Prism `Agent` and drives the public `Session` API (plan 161 Task 4): `threadId` selects `agent.session({ id, create: true })`, the run streams `session.stream(input, { interactive: false })`, a suspension ends in a `RUN_FINISHED` interrupt (one per pending decision), `resume` maps `ResumeEntry` (`status: "cancelled"` → `reject_once`, a resolved payload `{ outcome }`) to `session.resume(decisions)`, and a client disconnect aborts through `session.abort()`. `authorize` is now optional and defaults to deny.
- Moved to `packages/hosts/ag-ui` and ships TypeScript source (`exports: { ".": "./src/index.ts", "./renderer": "./src/renderer/index.ts" }`). No build step.

### Removed

- `effect-recovery.ts` (`reconcileAppEffect`, `deriveAppEffectKey`, `hashJson`) and the `AgUiMcpAppHandlerOptions.effectStore`/`effectContext` claim path. The MCP Apps proxy no longer retries an approved UI mutation.
- The handler's `sessionFactory`, `lifecycle`, `resolveRun`, `interrupts`, `onSuspended`, `replay`, `mcp`, `input`, and `inputPolicy` options, and the `AgUiRunResolutionRequest`/`AgUiInterrupt*` types.
- The unused `AgUiProjection.lifecycle`/`fileDiff` hooks (no caller); the `@arnilo/prism-tools-coding` and `@arnilo/prism-governance` dependencies.
- The `./acp` subpath and `packages/ag-ui/src/acp/**` (plan 161 Task 3). ACP v1 serving moved to `@arnilo/prism-acp`: `serveAcp(agent, …)` and `acpHost()`, plus the event mapper. `createPrismAcpAgent`, `createAcpClientFilesystem`, `createAcpClientTerminals`, the modes/config/session-store seams, and the coding projection are gone.

## [0.4.0] - 2026-09-01

- Plan 054: family ships as part of the 11-package 0.4 lockstep; peer `@arnilo/prism@^0.4.0`.

# Changelog

## [0.3.0] - 2026-08-20

### Added

- `createCodingToolProjection()` now projects successful `delete` and `move` results as bounded path locations; moves use destination metadata with a source fallback and never emit diffs.

## [0.2.8] - 2026-08-18

### Added
- ACP adoption fixes (plan 028): `createCodingToolProjection`, image `toolResult`, slash-command seam, usage/title/transcript seams, `ERR_PRISM_ACP_RUN`, `acpImageBytes`/`acpCommandsPerUpdate`.

## [0.2.6] - unreleased

### Added
- **Durable ACP run recovery** (plan 026 Task 5): optional `recovery` seam (`checkpoints` + `leases` + `ownerId`, all three together; partial config fails closed) plus the existing `sessionStore` persist a bounded `activeRun` ref on `PersistedAcpSession` (frozen 512-byte cap, additive optional field — 0.1.6 records remain readable) while a durable run is live: running on first event, suspended with the durable version on approvals, terminal on finish/deny/error. Restore re-attaches the ref; `createAcpRunRecovery` (new export) re-resolves it against `AgentRunLifecycle.status` — suspended runs preserve pending approval ids, terminal runs report terminal, unprovable in-flight streams report `unknown` (never a restarted prompt). Durable cancellation is ownership/version/fence checked, terminal/idempotent, aborts no unrelated run, and never replays a pending/dispatched tool; `session/cancel` writes the marker for restored runs (new `prism.coding-agent.cancel.v1` namespace, CAS + lease fenced). Errors `ERR_PRISM_RECOVERY_*`; corrupt/oversized refs and markers fail closed.

## [0.1.6] - 2026-08-11

### Changed
- **Durable ACP session store** (plan 018 closeout `acp-session-store`): additive host-owned `AcpSessionStore` seam on `CreatePrismAcpAgentOptions` (`save` on session/new + set_mode + set_config_option, lazy ownership-scoped `loadAll` once per agent instance, `evict` on close/delete). Persisted entry shape `{sessionId, ownership, modeId, configValues, cwd, additionalDirectories, updatedAt}` — never ephemeral stream state or pending decisions; restored entries re-validate modes/config options and cwd, drop corrupt/oversized entries fail-closed, keep the in-memory registry caps (32 default / 128 hard); cross-tenant restore refuses `ERR_PRISM_ACP_INPUT`; the whole entry rides the optional `SecretRedactor` at the save boundary. Absent seam = byte-identical 0.1.5 behavior.

## [0.1.1] - 2026-08-10

### Changed
- ACP modes/config persistence guidance ([docs/acp.md](acp/README.md) "Persistence and ownership"): the agent never persists `modeId`/`configValues`; host stores MUST key by `sessions.ownership` and refuse cross-tenant restores (`ERR_PRISM_ACP_INPUT`). New tests in `src/__tests__/acp-modes-config.test.ts`: ownership-scoped host-store refusal, agent-stays-thin regression guard, cross-tenant `authorize`-seam refusal.

## [0.1.0] - 2026-08-09

### Changed
- Released with exact 0.1.0 graph.

## [0.0.28] - 2026-08-08

### Changed
- Released with exact 0.0.28 graph.

## [0.0.27] - 2026-08-07

### Added
- Truthful ACP capability negotiation (Phase 10): `resolveAcpAgentCapabilities(options)` — pure, O(1) function of host-wired seams; absent seam omits the capability key (never an empty stub). `loadSession` iff `sessions.load`, `sessionCapabilities.{list,delete,resume,additionalDirectories}` iff matching `sessions.*` seam, `promptCapabilities.{image,audio,embeddedContext}` iff `capabilities.prompt.{media,embedded}` gate, `mcpCapabilities.{http,sse}` iff `mcp.select` + matching `mcp.transports`; `close` always; UNSTABLE cells (`mcpCapabilities.acp`, `sessionCapabilities.fork`, `auth`, `providers`, `nes`, `positionEncoding`) never advertised. Client `fs`/`terminal`/`session.configOptions.boolean`/`elicitation` advertisements are read from the initialize request into a closed-default `ResolvedAcpClientCapabilities` that gates later client-method use.
- `createPrismAcpAgent` options `sessions`, `mcp`, `capabilities` (seam presence drives advertisement); `initialize` now returns `agentInfo.version` from the package.json (single version source via JSON import attribute, `resolveJsonModule`), replacing the stale hard-coded version.
- Client filesystem and terminal adapters (Phase 10): `createAcpClientFilesystem(client, sessionId, options?)` wraps `fs/read_text_file` / `fs/write_text_file` behind a minimal read/write interface (payloads capped at AG-UI `maxTextBytes`; `readTextFile`/`writeTextFile` option masks fail closed with `ERR_PRISM_ACP_CAPABILITY`). `createAcpClientTerminals(client, sessionId, options?)` maps `terminal/create|output|wait_for_exit|kill|release` onto `ProcessSession`-flavored semantics (pull-based; no stdin) with output payloads capped at the frozen Phase 9 `process.outputChunkBytes` constants (requested as client-side `outputByteLimit` and verified per response).
- `AcpCodingSeams` option on `createPrismAcpAgent` (`filesystem`/`processes` host factories) — the agent calls a seam only when the client advertised the matching capability at initialize, builds `AcpCodingContext` (`filesystem`/`processes` adapters), and passes it plus a pre-generated ACP `sessionId` to `sessionFactory` (id asserted on return when seams are wired, so `terminal/*`/`fs/*` requests correlate).
- `AcpError` with frozen codes `ERR_PRISM_ACP_INPUT` / `LIMIT` / `POLICY` / `CAPABILITY` / `MCP`; new dependency `@arnilo/prism-coding-agent` (workspace) for the Phase 9 output-chunk caps.
- ACP session lifecycle (Phase 10): `session/load`, `session/resume`, `session/list`, `session/delete` handlers wired only when the matching `sessions.*` seam exists (absent seam ⇒ method not registered). Load/resume register the binding in the session registry (bounded by new `acpSessions` cap, default 32/hard 128, fixing the unbounded Map) and accept the same `additionalDirectories` + `mcpServers` gates as `session/new`; list pages the host's ordered summaries with an opaque numeric cursor at `acpSessionListPage` (default 20/hard 100) and forwards the `cwd` filter.
- Session inputs (Phase 10): `session/new`/`load`/`resume` now validate client-supplied `additionalDirectories` (count + path-byte caps, policy seam returns the allowed subset; non-empty request without the advertised seam rejected `ERR_PRISM_ACP_POLICY`) and `mcpServers` (`validateMcpServers`: count/per-config/header-value caps, UNSTABLE `acp` transport rejected unconditionally, http/sse accepted only when advertised via `mcp.transports`, stdio accepted, all run through `mcp.select` before forwarding; nothing reaches the host unvetted). Policy-checked `cwd`, `additionalDirectories`, and approved `mcpServers` are forwarded to `sessionFactory`.
- New caps: `acpSessions` 32/128, `acpAdditionalDirectories` 8/32, `acpAdditionalDirectoryPathBytes` 4 KiB/16 KiB, `acpMcpServersPerSession` 8/32, `acpMcpServerConfigBytes` 16 KiB/256 KiB, `acpMcpHeaderValueBytes` 4 KiB/64 KiB, `acpSessionListPage` 20/100 (freeze `caps.acp`). `AcpSessionStoreSeams` finalized: `load`/`resume` take `{ sessionId, cwd, signal }`, `list` returns `AcpSessionSummary[]` (`{ sessionId, cwd, additionalDirectories?, title?, updatedAt? }`).
- Session modes (Phase 10): `modes: AcpModesSeam` option (`modes: AcpSessionMode[]` + optional `defaultModeId`, defaulting to the first mode) — `session/new`, `load`, and `resume` return `SessionModeState`; `session/set_mode` validates the id (unknown ⇒ `ERR_PRISM_ACP_INPUT` fail-closed), runs the host `apply` hook (`{ sessionId, fromModeId, modeId, signal }` — a pure host-side contribution overlay over its own tools/write/approval policy; no ACP-only policy engine), persists the mode per session, and emits `current_mode_update`. Tables bounded at `acpModesPerSession` 16/64, duplicate ids and unknown defaults rejected at creation.
- Session config options (Phase 10): `configOptions: AcpConfigOptionsSeam` option — returned on `new`/`load`/`resume` only when the client advertised `session.configOptions.boolean` at initialize (else omitted; `session/set_config_option` rejects with `ERR_PRISM_ACP_CAPABILITY`); values validated against the declared `boolean`/`select` type (unknown id/value ⇒ `ERR_PRISM_ACP_INPUT`), `onChange` hook runs after validation, the full set with `currentValue` is returned and broadcast as `config_option_update`. Tables bounded at `acpConfigOptions` 16/64, duplicate ids rejected at creation.
- Rich prompt content (Phase 10): `projectAcpPrompt` replaces the text-only prompt guard — text + `resource_link` baseline always accepted (links become `[resource_link: name (uri)]` markers), `image`/`audio` blocks accepted only when the agent advertised `promptCapabilities.image/audio` (host `capabilities.prompt.media` seam) and the live policy re-approves, `resource` embedded blocks only with `embeddedContext` (text resources join the prompt text, blobs become media parts); MIME prefix (`image/*`, `audio/*`), base64 shape, part count (`maxInputMediaParts` 16/64), and decoded byte budget (`maxInputMediaBytes` 64 KiB/1 MiB) are validated fail-closed with `ERR_PRISM_ACP_CAPABILITY`/`POLICY`/`LIMIT`/`INPUT`; `session/prompt` now streams a prism user `Message` (text + media content blocks) instead of a plain string, so media reaches the host session.
- Tool-call diffs and locations (Phase 10): `AgUiProjection` gains `toolLocations`/`toolDiff` allow-list hooks (default omit); the ACP mapper attaches `locations` (count-capped at `acpLocationsPerUpdate` 32/128, invalid entries dropped) and one `diff` content block (redacted, byte-capped at `acpDiffBytes` 64 KiB/1 MiB) to `tool_call_update` — never raw tool I/O. Available-commands/plan updates stay omitted (no frozen consumer).
- Coding lifecycle → ACP updates (Phase 10): `createAcpLifecycleMapper` + `AcpLifecycleMapper` (freeze `lifecycleEventMapping`): `file_changed` → locations-only `tool_call_update` (dropped without the event's `toolCallId`; diff only via the new `AgUiProjection.fileDiff` allow-list, capped at `acpDiffBytes`); `worktree_changed` + `process_started`/`exited`/`killed` → `agent_message_chunk` only via the new `AgUiProjection.lifecycle` allow-list (deny-by-default); `permission_denied` → `tool_call_update` status failed (never raw args; synthesized `prism:denied:<approvalId>` id when untargetable); `configuration_changed` → agent-wired `config_option_update` broadcast with the full per-session set. `AcpCodingSeams.lifecycle` accepts the host `CodingLifecycleEmitter`; updates are delivered only to sessions with an active prompt stream and count against that session's shared per-run notification budget.
- Elicitation (Phase 10): when the client advertised `elicitation` at initialize and the suspension is an all-elicitation batch, each pending decision surfaces as `elicitation/create` (form mode, bounded schema + redacted reason); accept carries the typed payload as `Decision.elicitation`, decline/cancel/errors deny (`reject_once`) — no widening of the approval vocabulary. Without the advertisement, elicitation decisions stay on the shared approval path (four options). Permission parity unchanged and locked by existing tests: four-outcome mapping, sticky `allow_for_run`/`reject_for_run`, cancel → deny, unrecognized ids deny.
- Conformance, smoke, example, benchmarks (Phase 10): `scripts/phase10-conformance.test.mjs` (in `npm test`) runs a composed scenario (initialize matrix, session/new with dirs+MCP+modes+config, fs/terminal client methods, lifecycle updates, four-outcome permission, mode/config switches, duplicate-resume rejection, reconnect load/resume, list paging, delete) plus adversarial cases (unadvertised methods → method-not-found, UNSTABLE acp MCP transport, host select denial, oversize config, garbage cursor, unknown mode, oversize media, secret redaction) over the real `@arnilo/prism-ag-ui/acp` subpath. `scripts/acp-client-smoke.mjs` is an operator-gated real-transport smoke (`PRISM_TEST_ACP_CLIENT=1`; fails closed without it) that drives the agent over the SDK's ndJsonStream stdio transport — read-only prompt, one edit via `allow_once`, narrowing mode switch, reconnect load — with policy never disabled. `examples/acp-coding-host.ts` demonstrates the full host seam set (runs in the demo gate). `scripts/benchmark-0.0.27.mjs` records p95 for fs round trip, terminal chunk ack, mode switch, prompt first update, and prompt end; `scripts/budgets.json` gains the `phase10` section (freeze p95Targets) and `budget-gate.test.mjs` checks the recorded `scripts/benchmark-0.0.27.json` evidence.
- Documentation (Phase 10): new `docs/acp.md` is the full ACP coding-host reference (seam = capability, event mapping table, caps, security); `docs/ag-ui.md` shrinks ACP to a summary + link; `docs/migration.md` gains the 0.0.26 → 0.0.27 section; `docs/index.md` lists ACP under frontend interoperability; `docs/agent-events.md`, `docs/coding-agent-tools.md`, `docs/coding-security.md`, `docs/mcp-tools.md`, `docs/host-security.md` gain ACP pointers; package README ACP section updated.
- A2UI renderer core values exported from the `@arnilo/prism-ag-ui/renderer` subpath entry (host FR): `A2UiSurfaceState`, `reduceA2UiOps`, `readA2UiBatch`, `resolvePointer`, `A2UI_VERSION` — framework hosts can drive the validated DOM-free surface state machine without mounting a renderer or importing `dist/` directly; `createA2UiRenderer` behavior and the frozen A2UI limits unchanged.

## [0.0.26] - 2026-08-06

## [0.0.26] - 2026-08-06

### Added
- `createReasoningEncryptedValue` (FR-3): bounded `AgUiReasoningProjection.encryptedValue` fragment for the `reasoning` projection callback from a host-owned `encrypt` function; fails closed on missing/throwing/non-string `encrypt`, never infers an encrypted value from a Prism reasoning signature, truncates to `maxBytes` (default `DEFAULT_MAX_REASONING_BYTES`, clamped to `HARD_MAX_REASONING_BYTES`). See [ag-ui docs](ag-ui/README.md).
- MCP Apps UI-initiated mutation retry (FR-4): `createAgUiMcpAppHandler` accepts optional `effectStore` + `effectContext`; every approved `tools/call` records `begin` → `markDispatched` → `complete`/`fail`/`markUnknown` (abort/transport loss → `unknown`). New `reconcileAppEffect` / `deriveAppEffectKey` / `hashJson` exports let the host resolve unknown records against the actual outcome (claim/CAS); retries replay completed results idempotently, other states fail closed with `409` until reconciled. The proxy never auto-retries; absent `effectStore` keeps 0.0.25 behavior.
- A2A server-side exposure (Task 13): `createAgUiA2AServer({ card, authorize, sessionFactory, input?, projection?, redactor?, a2ui?, durable?, tasks?, push?, parts?, endpointPath?, limits?, a2aLimits?, selectTaskId? })` fronts a local AG-UI agent as an A2A 1.0 server over supervisor's `createA2AHandler`; `SendMessage`/`SendStreamingMessage` stream text/activity/state as bounded artifact updates with a terminal task; `run.suspended` → `TASK_STATE_INPUT_REQUIRED`; bounded live task registry for `GetTask`/`ListTasks`/`CancelTask`; optional `durable` replays finished runs from an `AgentEventSource` with cursor event ids; text parts become the AG-UI user message and other parts arrive in `forwardedProps.a2a` for `input.project`. Lazy optional-peer import — the supervisor peer is required only when the factory is called. See [A2A interoperability](ag-ui/README.md).
- Reference frontend renderer (Task 14): new `@arnilo/prism-ag-ui/renderer` subpath export — `createA2UiRenderer({ stream, catalog?, limits?, onAction?, onError?, dom? })` consumes an AG-UI event stream (SSE or in-memory `AsyncIterable`) and renders `a2ui-surface` snapshots/deltas into DOM surfaces from a host component catalog. DOM-free `reduceA2UiOps` core (surface/component/data-model state machine, JSON-Pointer bindings, snapshot replace / delta append); thin DOM binding with a built-in default Text/Container/Column/Row/Button catalog; server-side A2UI caps enforced client-side (ops/message, op bytes, surfaces/run, component depth); invalid/oversized ops drop closed with a bounded `prism.a2ui.error` event; unknown components render explicit placeholders; never executes remote HTML (no HTML-string assignment, no dynamic code evaluation). No new dependency, no host build step, no jsdom. See [ag-ui docs](ag-ui/README.md).

### Changed
- Released with exact 0.0.26 graph.

## [0.0.25] - 2026-08-06

### Added
- Opt-in A2UI painting middleware (`a2ui` handler option) and standard projectors (`createMessagesFromSessionProjection`, `createStateFromStoreProjection`, `createActivityFromToolProgressProjection`, `composeAgUiProjections`).
- Batch interrupt/resume via shared `Decision[]`; ACP four-outcome permission mapping.

### Changed
- Publishable graph remains **47** manifests at **0.0.25**; peers and lockfile move together.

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
- Released with exact 0.0.18 graph.

## [0.0.17] - 2026-07-29

### Changed
- Released with exact 0.0.17 graph.

## [0.0.16] - 2026-07-26

### Changed
- Released with exact 0.0.16 graph.

## [0.0.15] - 2026-07-26

## [0.0.14] - 2026-07-26

### Added

- Co-work events: `mapCoWork` (AG-UI + ACP parity), co-work projection/replay, and handler co-work context threading for artifact progress/approval/download-link, connector drafts, and redacted browser snapshots (Plan 077 Task 4).

## [0.0.13] - 2026-07-24

### Changed

- Released with exact 0.0.13 graph.

## [0.0.12] - 2026-07-22

### Changed

- Released with exact 0.0.12 graph.

- Added optional bounded AG-UI event mapping over redacted Prism agent events.
- Added authorized Web handler, durable interrupt/resume, and redacted bounded replay adapters.
- Added stable ACP v1 sibling mapper and agent builder with bounded permission-to-resume flow.

### ./channels history

## [Unreleased] (Phase 10 Task 2)

### Added
- `channelHostUi` routes confirm, select, input and notify requests to a consumed pairing with explicit authorization, bounded expiring waiters, CAS reply tokens and journaled prompt delivery. Input answers never enter the journal or an agent turn. Connections accept the existing runtime `limits`; `ChannelPairingStore.resolve` resolves confirmed pairing references.

### Changed
- The `checkpoints`/`leases` store shapes this package accepts are declared locally in `src/checkpoint-contract.ts` instead of imported from `@arnilo/prism` (plan 168 Task 4), so channels gains no dependency on the workflows engine. Structural match with the `checkpoints`/`leases` service contracts, so the memory defaults, a store package's services, and the old kernel copies all satisfy them. No behavior change.
- **Direct Agent host bindings**: `connectTelegram(agent, options)` and `connectSignal(agent, options)` bind one host-configured Prism `Agent` directly to messaging channels, returning `{ handle(update), start(), close(), stop(), drain(options) }`.
- Chat bindings now run turns through `agent.session({ id })` via `session.run(text, { interactive: false })`.
- Suspended runs (`RunResult.pending`) prompt for operator approval via the approval store, and the chat response resolves the suspension via `session.resume(decisions, { interactive: false })`.
- Telegram bot tokens and Signal account credentials are now strict references (`env:` or `keyring:`); literal values throw `ChannelTokenLiteralError` (`ERR_PRISM_CHANNEL_TOKEN_LITERAL`). Secret values are automatically redacted from messages, errors, and traces.
- Package moved to `packages/hosts/channels` as a TypeScript-source package (`name: "@arnilo/prism-channels"`).

### Removed
- `createMessagingRuntime`, `resolveAgent`, and agent aliases have been removed in favor of single-agent `connect*` bindings.
- `createAgentRunLifecycle` usage has been deleted.

## [Unreleased] (plan 079 Task 4)

### Added
- **New family package `@arnilo/prism-channels`**: the messaging-channel runtime moves out of `@arnilo/prism-core` into its own tarball so transports can grow without touching the core package's release cadence, export budget or peer set. The move is behavior-preserving: same export names, same semantics, same tests.
- Root export `.` ships the transport-neutral contracts, `createMessagingRuntime`, the durable journal (`createChannelStateStore`, `createChannelDeliveryJournal`), pairing (`createChannelPairingStore`), limits and the recovery API (`reconcile`/`listUnresolved`/`prune`).
- `./telegram` now ships `createTelegramAdapter` and `createTelegramWebhookHandler`: explicit lease-fenced long polling or host-mounted webhook admission, native-fetch plain-text sends, server-issued approval callback buttons, fixed endpoint/redirect protection, Unicode-safe chunks and ambiguous-delivery handling.
- `./signal` (experimental) ships `createSignalAdapter` plus `SIGNAL_CLI_VERSION`: a Node-only private-Unix-socket client for an externally supervised signal-cli v0.14.8 daemon (`subscribeReceive` / `unsubscribeReceive` / `send` only, manual `params.result.envelope` parsing). Construction rejects without an explicit operator acceptable-use/GPL `policy` attestation and a matching `signalCliVersion`; receipt waits for durable-writer readiness, admits only selected-account direct UUID text, pauses on account mismatch / storage / lease loss with bounded backoff reconnect, sends only to the authorized bound UUID with `/approve` / `/deny` command rendering, and never spawns, links, registers, trusts identities or opens TCP/HTTP.
- Durable one-use `allow_once` / `reject_once` controls resume one core pending decision through `AgentRunLifecycle.resumeStream`; exact principal, chat, session, run, approval id, version, current grant/agent revision and expiry are verified before side effects. `/status` survives a suspended restart and `/cancel` uses core terminal denial.
- Host examples and fault injection (Task 8): `examples/messaging-agent.ts` (sqlite + mock), Telegram webhook mount helper, SIGKILL restart worker, sqlite reopen/lease-fence/capacity end-to-end suite, and opt-in `telegram-live` / `signal-live` matrix probes that skip without operator credentials and never create contacts or accounts.
- Packaging/current-contract (Task 9): packed `.` / `./telegram` / `./signal` imports, root/telegram isolation from Signal socket code, no third-party peers, wiki-structured `/docs` pages and options-index entries.
- Peer `@arnilo/prism@^0.7.0` is the only runtime dependency: Prism primitives are consumed through the public entry, never through `@arnilo/prism-core` internals. `@arnilo/prism-core` is a dev dependency for the SQLite/PostgreSQL journal-conformance legs.
- Group and topic ownership (plan 080 Task 4): `TelegramAdapterOptions.allowGroups` (and the same option on `TelegramWebhookHandlerOptions`) opts group/supergroup text into parsing, with the signed group `chat.id` as `externalConversationId`, `from.id` as `externalActorId`, and `message_thread_id` as `threadId`. Chat titles, bots, `sender_chat` (channel posts/anonymous admins) and non-text updates stay dropped; forwarded messages are admitted but flagged in `claims`. Admission is still the host `authorize` decision on the exact observed `(chat, thread?, sender)`, replies post back to the bound topic, and Signal remains direct-message only.
- Streaming previews (plan 080 Task 5): `MessagingRuntimeOptions.onAssistantDelta` forwards the cumulative redacted assistant text of the running turn as `ChannelAssistantDelta`. The runtime only subscribes (bounded) when a host supplies the callback, so hosts that do not see no behavior change; previews stop at cancel/`stop()`, reset per assistant message, never enter the journal, and can never fail a turn. `TelegramAdapterOptions.sendDrafts` (default off) opts the Telegram subpath in: `TelegramAdapter.sendDraft` posts `sendMessageDraft` with a fixed per-chat draft id, one request in flight with the latest partial winning, text capped to the last 3,500 UTF-16 units, and skipped for group chats (Bot API drafts are private-chat only). The experimental Signal subpath has no draft equivalent and ignores the callback.
- Bounded attachments and voice (plan 080 Task 6): `ChannelInboundEvent.attachments` carries `ChannelAttachmentRef` values (`image` | `document` | `voice`, transport file id, optional mime/size/name) and `ChannelLimits.maxAttachmentBytes` (default 1 MiB, hard 4 MiB) bounds every fetch. The Telegram subpath parses `photo` (largest size), `voice` and `document` plus captions, resolves voice/document text through the host `transcribe`/`extractDocumentText` hooks before `admit`, and exposes `TelegramAdapter.fetchAttachment` (`getFile` + bounded download, redirects forbidden, token never logged) which the runtime calls as `MessagingRuntimeOptions.fetchAttachment` only for an event image when the resolved model declares `image` input. Declared sizes over the cap are denied `oversized` before a fetch, anything else unprocessable settles `unsupported_media` with a bounded notice and no model call, `synthesize` adds an optional `sendVoice` next to `final` text (OGG/OPUS, MP3, M4A; failures never fail the reply), and no media bytes, URLs or refs beyond the event reach the journal. Signal stays DM-text-only.
- Proactive opt-in notifications (plan 080 Task 7): `ChannelAction` adds `"notify"`, `ChannelAuthorization.notifications` (missing = false) opts an actor into host notices, and `MessagingRuntime.notify` sends one `notice` to one already-bound conversation/thread pair. It never runs the agent, never allocates a binding, never enqueues a turn and never broadcasts: `authorize` is called with `action: "notify"` and empty text, the grant's alias must match the binding, the caller identity's principal and ownership scope must match the grant, and the existing binding is loaded (never created). The notice is redacted, bounded by the reply cap, journaled as an operation of kind `notify` with the caller `notifyId` as the idempotency key (no cursor move; a repeat is a duplicate) and staged through the same reply journal as an answer, so delivery failures stay recorded instead of retried. Several bindings for one pair resolve to the current alias selection and otherwise fail closed; unbound, foreign, revoked, ungranted and capacity-denied cases produce a bounded reason. Signal stays unicast to an existing DM binding.

### Removed
- `@arnilo/prism-core/integrations/channels` — the subpath and its 25+38 exports are gone from `@arnilo/prism-core`; use `@arnilo/prism-channels`.

## [0.7.0] - 2026-09-15 (plan 079 Tasks 2–3, as `@arnilo/prism-core/integrations/channels`)

- Transport-neutral messaging runtime, durable bindings/journal/pairing, SQLite+PostgreSQL conformance (35 tests). Moved to this package by plan 079 Task 4.

### ./evals history

All notable changes to `@arnilo/prism-evals` will be documented in this file.

## [Unreleased]

- **Host library `@arnilo/prism-evals`**: evaluations machinery moved out of `@arnilo/prism-core/governance/evals` into `packages/hosts/evals` as a host library.
- **Controlled failure injection reshaped**: `wrapAgentWithFailureInjection` deleted in favor of `failureInjection(options)` (`AgentConfig.hooks` function using `tool.call` deny and `tool.execute` around for unknown-effect) and `failingStore(store)` wrapping `SessionStore`.
- **Factory-based scenario runner**: `runScenario` supports host agent factories `(extra) => createAgent({ ...extra })`, avoiding agent construction or object spread inside evals.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./devtools history

All notable changes to `@arnilo/prism-devtools` will be documented in this file.

## [Unreleased]

- **Host library `@arnilo/prism-devtools`** (plan 162 Task 4): the developer inspector moved out of `@arnilo/prism-coding-tools/dev` into `packages/hosts/devtools`. `serveDevtools(agent, { port, hostname, token })` serves the page and its JSON routes on `Bun.serve` over the public `Agent` API.
- **`prism-devtools` bin**: serves a manifest-built agent (`--root`, `--model provider/model`, `--trust-project`, `--port`) on loopback.
- **Security**: loopback by default; a non-loopback `hostname` requires a `token` ref (`env:NAME`); a literal token is refused; a bearer token guards every route when set; every JSON body and SSE event passes the agent's redactor.
- **Removed from the 0.12 inspector**: the `prism dev` subcommand, `createPrismDevInspector`, `createDevRouter`, `runDevCli`, the `PrismRequestHandler` dependency, the prompt and decision panels, and the timeline panel (the projector stays in `@arnilo/prism-core` until Phase 16). No alias is kept.

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./remote history

## [Unreleased]

- Added optional host-owned `resumeAuthority` for coordination with other resume entry points.

### Added

- `@arnilo/prism-remote`: protocol `prism.remote/1` (JSON-RPC 2.0 method table, capability negotiation, bounded frame dispatcher, memory and stdio transports) (plan 170 Task 2).
- `@arnilo/prism-remote`: `serveAgent` and `remoteHostUi` — sessions, runs, steering, commands, and durable suspension on disconnect (plan 170 Task 3).
- `@arnilo/prism-remote`: `connectAgent` — an `Agent` proxy over stdio or an in-process transport, with `origin.remote` attribution, `executedBy: "external"` tool events, local `host.ui` routing, and optional session mirroring (plan 170 Task 4).

## [0.1.0] - 2026-08-09

### Added

- Lockstep package scaffold.

## [0.0.28] - 2026-08-08

### Added

- Lockstep package scaffold.

### ./headless history

## [Unreleased]

### Added

- Added a `command` scheduler target: `{ kind: "command", agent, command, input }` runs one registered package command on the schedule session with no model turn, no prompt, and no agent loop, so a maintenance-style pass (`memory:maintain`) can be scheduled like any other job. The firing status comes from the command's result (`status` from the run vocabulary, else `ok: false` ⇒ `failed`, else `completed`); a throw records `failed` without persisting the error or the result. Registration fails closed with the new `unknown_command` when the command is not registered on the target agent.

- Added `resumeWhenAnswered`, `createResumeAuthority`, authoritative branch-tip recovery, and guarded remote/router resume composition.

### Added

- Ordered `routeHostUi` routing with explicit kind limits, timeouts, a fail-closed `policyDefault`, and bounded, value-free answer logging with optional ownership-scoped checkpoint persistence.

### ./host-builder history

All notable changes to `@arnilo/prism-host-builder` will be documented in this file.

## [Unreleased]

- **Host library `@arnilo/prism-host-builder`** (plan 215 Task 14): version-exact reference indexes for building a Prism host. `data/api.json` lists every public name per package and `exports` subpath with its kind, signature, summary, the docs that mention it and the examples that import it. `data/errors.json` lists the `ERR_PRISM_*` codes and the short error codes with their owner, declaration, class, meaning and a sample message. `data/examples.json` lists the CI-tested examples, and `data/examples/` holds their sources. `bun scripts/host-builder-index.mjs` regenerates them from the same declaration model the compat gate uses; `--check` fails on stale data.
- **Interface and class members in the API index** (plan 215 Task 20): `data/api.json` entries for interfaces and classes carry `members` (field and method declarations, comments removed, at most 60 per type), and `prism_api` returns them. The Task 20 evaluation showed builders guessed field names such as `call.arguments` for `call.args`, because the index held only `export interface X`. The skill gained a "Mistakes the compiler cannot catch" section (a host that runs tools needs a `principal`; deleting a retired field is not an upgrade; types are not behavior), the upgrade map gained the `extensions`, `identity`, `store`, `provider`/`model` and `tools.use` rows (and no longer calls `identity` a valid config name), and `recipes.md` gained a coding-tools recipe.
- **Skill `prism-host-builder`** (plan 215 Task 15): `skills/prism-host-builder/SKILL.md` and seven references (`choosing`, `layout`, `recipes`, `pitfalls`, `security`, `verification`, `upgrading`) for a coding agent that builds, changes, upgrades or debugs a host. Judgment and pointers only; every doc, example and error-code reference is checked by `host_builder_kit_matches_surface`, and the skill passes `package_skills_conform`. The package does not register it into agents.
- **MCP server** (plan 215 Task 16): `prism-host-builder mcp [--root <dir>] [--allow-version-mismatch]` serves four read-only tools (`prism_api`, `prism_errors`, `prism_examples`, `prism_docs`), `prism-docs://` resources for the installed docs and READMEs, and the `build-host`, `add-capability` and `upgrade-host` prompts over stdio. Each tool call fails with `ERR_PRISM_HOST_BUILDER_VERSION` when the installed `@arnilo/prism` is not the indexed version (or warns with `--allow-version-mismatch`). Results are bounded at 64 KiB and marked when cut. New dependencies `@modelcontextprotocol/server` and `zod`, the same versions `@arnilo/prism-mcp-server` pins.
- **`prism-host-builder` bin**: `info` prints the Prism version and the size of each index; `--help` prints usage; an unknown command exits 2.
- **API**: `loadHostBuilderIndex(name)` loads an index lazily and caches it; `readExampleSource(path)` returns an indexed example's source and refuses a path the index does not list.
- **Host checks** (plan 215 Task 17): `prism-host-builder mcp` takes `--entry <file>#<export>` and `--package <file>#<export>` (repeatable), `--trust-project`, `--check-timeout <seconds>` (default 30, at most 120) and `--pass-env <NAME>`, and serves three tools that run the host's own code in one bounded `bun` child process: `prism_inspect_host` (returns `agent.inspect()` and disposes the agent), `prism_check_manifest` (what `prism verify` does; project packages are imported only with `--trust-project`) and `prism_check_package` (`packageConformance`). Targets come only from the start flags and must resolve inside `--root` (`ERR_PRISM_HOST_BUILDER_ENTRY`, exit 1). The child sees `PATH`, `HOME`, `TMPDIR`, `PRISM_HOME`, the `--pass-env` names and `PRISM_HOST_BUILDER_CHECK=1`; results and each output stream are capped at 1 MiB, the process group is killed on timeout and after exit, and `--pass-env` values are masked. A factory that runs a session or makes an outbound request fails with `ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL`. The four lookup tools stay read-only; the server now lists seven tools.
- **Installer** (plan 215 Task 18): `prism-host-builder install --target <claude|codex|cursor|agents|prism> [--mcp] [--root <dir>] [--force] [--dry-run]` copies `skills/prism-host-builder/` into the target's project skill directory (`.claude/skills`, or `.agents/skills`, which Codex, Cursor and Prism's `contextFiles` also read) and writes a `.prism-host-builder.json` stamp (version, content hash, file list). A re-install of the same version is a no-op; a newer version replaces the copy only while its files still match the stamp, otherwise `ERR_PRISM_HOST_BUILDER_INSTALL_CONFLICT` unless `--force`. With `--mcp`, a JSON target (`.mcp.json`, `.cursor/mcp.json`) gets `prism: { command: "bunx", args: ["prism-host-builder", "mcp"] }` merged under `mcpServers` with the file's own indent; the Codex TOML config is printed, not written; the `prism` target prints the `contextFiles` and `@arnilo/prism-mcp` packages a Prism builder agent lists. Every path is realpath-checked inside `--root` (`ERR_PRISM_HOST_BUILDER_INSTALL_ROOT`), a malformed config is refused (`ERR_PRISM_HOST_BUILDER_INSTALL_CONFIG`), conflicts are found before the first write, nothing global is touched and no package manager runs.

### ./driver-process history

## [Unreleased]

- Add `extendAdapter` with explicit function replacement/wrapping, shallow data merges, narrowing-only auth policy, and complete inspection ancestry (plan 166 Task 7).

- Add bounded process abort ladders, graceful transcript flushing, store/vendor/none resume strategies, and binary-major/adapter-revision checks; make stdin disposal safe after child shutdown (plan 166 Task 6).

- Add the adapter contract, process-driver package, per-run materialization and broker pipeline, JSONL transport, and inspection metadata (plan 166 Task 3).

- Route gating, stop continuations, steering, unmapped capture, and vendor limit classification through shared ordered run state (plan 166 Task 4).

- Add JSON-RPC stdio transport, ordered initialization and result decoding, bounded concurrent server requests, gated approvals/client tools, and host UI routing (plan 166 Task 5).
