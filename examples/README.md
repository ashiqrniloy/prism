# prism examples

Compile-checked typed examples and runnable end-to-end mock demos. No network,
no real credentials — every demo uses the built-in `mock` provider or a fake key.

## Typecheck

Examples are part of `bun run typecheck` (separate `examples/tsconfig.json`,
`noEmit`, strict). They typecheck against package source, so no workspace
build is required to typecheck.

## Start here

Host and package examples come first. Each runs offline on the mock provider.

- [`sdk-basics.ts`](sdk-basics.ts): `createAgent({ packages })`, `agent.session()`, the mock provider.
- [`define-package.ts`](define-package.ts): two `definePackage` packages on one agent.
- [`custom-loop.ts`](custom-loop.ts): a `LoopStrategy` through `slots.loop`.
- [`manifest.ts`](manifest.ts): install a package, `loadManifest`, disable and reload.
- [`headless-host.ts`](headless-host.ts): a headless host with approval suspend and resume.
- [`external-agent.ts`](external-agent.ts) and [`custom-adapter.ts`](custom-adapter.ts): drive an external agent through `@arnilo/prism/driver-kit`.
- [`build-workflow.ts`](build-workflow.ts): the `/build` orchestration over external agents, offline. The execution gate runs it.
- [`long-task-limits.ts`](long-task-limits.ts): limits for long tasks: a 2 MiB tool result read in part, a per-tool budget, a hook time limit.
- [`workflow-saga.ts`](workflow-saga.ts): a workflow that keeps good items, gives up on an unanswered human step, and undoes its steps after a failure or a cancel.
- Host libraries: [`a2a-server.ts`](a2a-server.ts), [`a2a-client.ts`](a2a-client.ts), [`channel-slack.ts`](channel-slack.ts), [`channel-discord.ts`](channel-discord.ts), [`channel-teams.ts`](channel-teams.ts), [`channel-google-chat.ts`](channel-google-chat.ts), [`channel-twilio.ts`](channel-twilio.ts), [`channel-email.ts`](channel-email.ts), [`acp.ts`](acp.ts), [`ag-ui-server.ts`](ag-ui-server.ts), [`ag-ui-widget.ts`](ag-ui-widget.ts), [`mcp-server.ts`](mcp-server.ts), [`openai-endpoint.ts`](openai-endpoint.ts), [`remote-agent.ts`](remote-agent.ts).
- [`host-kit-http.ts`](host-kit-http.ts): a custom HTTP/SSE host from `@arnilo/prism-hosts/kit`: Host gate, `env:` bearer, bounded body, session registry, SSE writer.
- [`event-reducer.ts`](event-reducer.ts): fold a mock-provider run into a UI view with `@arnilo/prism-hosts/reducer`.
- [`migrate-sessions.ts`](migrate-sessions.ts): copy sessions from JSONL to SQLite with `copySessions`, skip `.jsonl.torn`/`.idempotency.json` sidecars, report parse errors, and resume a migrated session on the mock provider.

Examples import only `@arnilo/prism`, its public subpaths, and published packages
(`examples/adapters/` is host code on `prism-driver-process`).

The [deployment recipes](deploy/README.md) cover container builds, Compose with PostgreSQL, and a systemd worker.

## Execution gate

`bun run test` runs `scripts/examples-execution.test.mjs`. It does not respawn an
example already executed by the `docs.test.ts` demo list or by a dedicated
`spawnSync(process.execPath, ["examples/<file>.ts"])` test. Every other
`examples/*.ts` must exit 0 within 60s, or be named in
`scripts/examples-manifest.json` with reason `env-gated`, `network`,
`interactive`, `long-running`, or `known-broken:<ref>`. A new file in none of
those buckets fails until triaged. The gate adds no credentials (`NODE_ENV=test`
at most). Exit 0 is the assertion; output is not parsed.

## Run a demo by hand

Bun runs every demo straight from its TypeScript source; the packages resolve
through the workspace, so nothing is built first:

```bash
bun examples/compaction.ts
bun examples/coding-compaction.ts
bun examples/cli-manifest.ts # Bun-only (the manifest commands run under Bun)
bun examples/provider-registration.ts
bun examples/provider-resolver.ts
bun examples/cache-aware-prompt-assembly.ts
bun examples/attention-compiler.ts
bun examples/skills-progressive-disclosure.ts
bun examples/package-skills.ts
bun examples/caveman-ponytail.ts
bun examples/hooks-json.ts
bun examples/external-app-db-backed.ts
bun examples/session-search.ts
bun examples/minimal-host-app.ts
bun examples/custom-builders.ts
bun examples/custom-session-store.ts
bun examples/custom-tools-skills-context.ts
bun examples/define-package.ts
bun examples/manifest.ts
bun examples/evals.ts
bun examples/evaluation-gate.ts
bun examples/evals-ci.ts
bun examples/execution-timeline.ts
bun examples/host-step-loop-timeline.ts
bun examples/behavior-evaluation.ts
bun examples/guardrail-packs.ts
bun examples/guardrail-content.ts
bun examples/governance-deny.ts
bun examples/governance-quorum.ts
bun examples/coding-browser-evaluation.ts
bun examples/web-research.ts
bun examples/run-feedback.ts
bun examples/delegate.ts
bun examples/advisor.ts
bun examples/validator.ts
bun examples/structured-output.ts
bun examples/semantic-memory.ts
bun examples/rag.ts
bun examples/drive-rag-sync.ts
bun examples/scanned-document-rag.ts
bun examples/revocation-propagation.ts
bun examples/mcp-server.ts
bun examples/serve-tools.ts
bun examples/acp.ts
bun examples/connected-slack-mcp.ts
bun examples/mcp-oauth.ts
bun examples/workflow-research-and-review.ts
bun examples/workflow-multimodal-document.ts
bun examples/workflow-saga.ts
bun examples/workflow-postgres-resume.ts # skips unless PRISM_TEST_POSTGRES_URL is set
bun examples/coding-goal-verify.ts
bun examples/autonomous-coding-loop.ts
bun examples/coding-tools-capability-gaps.ts
bun examples/phase9-coding-intelligence.ts
bun examples/agent-durable-approval.ts
bun examples/durable-loops-and-approvals.ts
bun examples/continue-after-failure.ts
bun examples/long-running-job.ts
bun examples/long-task-limits.ts
bun examples/custom-loop.ts
bun examples/define-package.ts
bun examples/manifest.ts
bun examples/session.ts
bun examples/parallel-tools.ts
bun examples/approval.ts
bun examples/coding-approval.ts
bun examples/coding-edit-loop.ts
bun examples/sqlite-resume.ts
bun examples/encrypted-store.ts
bun examples/migrate-sessions.ts
bun examples/durable-approval.ts
bun examples/host-hooks.ts
bun examples/openai-compatible.ts # Bun-only (Bun.serve fake endpoint)
bun examples/custom-provider.ts
bun examples/side-call.ts
bun examples/decision-models.ts
bun examples/durable-investigation.ts
bun examples/ag-ui-server.ts
bun examples/a2a-server.ts
bun examples/a2a-client.ts # Bun-only (Bun.serve loopback peer)
bun examples/channel-slack.ts
bun examples/channel-discord.ts
bun examples/channel-teams.ts
bun examples/channel-google-chat.ts
bun examples/channel-twilio.ts
bun examples/channel-email.ts
bun examples/ag-ui-widget.ts # Bun-only (Bun.build); add --serve to open the chat in a browser
bun examples/openai-endpoint.ts
bun examples/ag-ui-a2ui.ts
bun examples/event-reducer.ts
bun examples/ag-ui-mcp-apps.ts
bun examples/secure-agent.ts
bun examples/enterprise-identity.ts
bun examples/enterprise-policy-audit.ts
bun examples/enterprise-work-connectors.ts
bun examples/docker-process-session.ts
bun examples/hosted-sandbox.ts
```

Each demo prints a single JSON line with its result.

## Files

- `sdk-basics.ts` — createAgent / agent.session() / mock provider.
- `secure-agent.ts` — fail-closed agent composition with validation, trust, redaction, limits, ownership, and `@arnilo/prism-extensions/governance`'s `require: { principal, ownership }` (which replaced `createSecureAgent` in plan 159 Task 7).
- `enterprise-identity.ts` — **demo**: verified `AgentIdentity`, `narrowIdentity`, and propagation guards (network-free).
- `enterprise-policy-audit.ts` — **demo**: `@arnilo/prism-extensions/governance` evaluate → append → cursor export with fake identity.
- `enterprise-work-connectors.ts` — **demo**: fake M365/GWS CLI adapters, shared mail normalizers, and draft-gated work tools.
- `model-router.ts` — **demo**: `@arnilo/prism-extensions/model-router` native package over `model.call` with multi-candidate failover, `router.decision` package events, and `turn.completed` usage settlement (network-free).
- `model-router-aggregate-budgets.ts` — **demo**: one `taskId` aggregate token pool across three `session.run()` calls plus an auxiliary compaction call on a pinned model — atomic reservation, renewal fencing, and unknown-usage liability read via `router.readBudget` (network-free).
- `observability.ts` — **demo**: `@arnilo/prism-extensions/observability` over a host-registered `@opentelemetry/api` tracer provider; prints the `invoke_agent` > `chat` > `execute_tool` span tree for a mock run (network-free, the package exports nothing itself).
- `messaging-agent.ts` — **demo**: sqlite journal + mock agent through `createChannelRuntime`; admit → drain → persisted reply → opt-in `notify` notice to the bound pair, then stop (network-free).
- `telegram-agent.ts` — explicit host composition helper: polling via `startTelegramChannel`, webhook mount via `mountTelegramWebhook`, which forwards each event and its media `prepare` to a channel runtime's `admit` (media is downloaded and transcribed only after `authorize` admits the sender); the caller supplies authorization, agent resolution, durable stores and Bot token source. `startTelegramChannel` wires the runtime's opt-in preview callback and media seam to the adapter, so `telegram.sendDrafts: true` is all a host needs for streaming drafts and `transcribe`/`extractDocumentText`/`maxAttachmentBytes` handle inbound voice and documents (override `runtime.onAssistantDelta`/`runtime.fetchAttachment` to compose your own).
- `signal-agent.ts` — explicit host composition helper for an externally supervised pinned signal-cli socket: the caller supplies authorization, agent resolution, durable stores, socket/account and the operator policy attestation; calling it subscribes.
- `docker-process-session.ts` — **demo**: long-running process management inside a Docker sandbox with durable recovery, attested reconnect, and fail-closed isolation.
- `hosted-sandbox.ts` — **demo**: fake E2B client through `createE2BSandbox` / `connectE2BSandbox` (filesystem-only pause, no auto-resume; network-free).
- `agent-durable-approval.ts` — suspend before a tool side effect, then resume once with durable CAS approval.
- `manifest.ts` — **demo**: `install` a `file:` fixture package, `loadManifest` it into an agent, `setEnabled(false)` and reload, then show a skipped untrusted project manifest, `configure` refusing a literal secret, and `integrity_mismatch` after one byte changes (`@arnilo/prism/manifest`, real `bun add`).
- `define-package.ts` — **demo**: two `definePackage` packages on one agent with no host wiring — a `tool.call` deny, an observer, a status note, a config schema with an `env:` secret ref, a per-session `when` tool, a command, `package_state` session state kept across a fork and a reopen, a tracked background task, then `agent.inspect()` (which shows the ref, never the value) and `dispose()` (network-free).
- `durable-loops-and-approvals.ts` — **demo**: durable custom-loop snapshot + parallel batch approvals (network-free).
- `continue-after-failure.ts` — **demo** (plan 231): a run fails after a tool round when its provider goes down; a second agent over the same store calls `session.continue()` with no new input, the tool is not run again, and a second `continue()` rejects with `nothing_to_continue` (network-free).
- `long-running-job.ts` — **demo** (plan 239): a 30-run job through `runAgentJob` with session limits (`sessionLimits`) as the spend guard and the stall axis at its default; the process "dies" inside run 12, after its tool round, and a fresh agent over the same JSONL session directory resumes it with `resumeAgentJob`, which continues the in-flight run (its tool is not run again) and runs to `done` (network-free).
- `long-task-limits.ts` — **demo**: a tool returns 2 MiB; the model sees a cut result with a ref and reads one line from the middle with `read_tool_result`. `tools.budgets` blocks the second `web_search` with `tool_budget_exhausted` while the run goes on, and `limits.maxHookTimeMs` ends a hook that never settles (network-free).
- `workflow-saga.ts` — **demo**: `fanOut({ settle: "all" })` with one failed item; a `humanGate` whose deadline passes, found with `listPendingHumanSteps` and resumed by `expireHumanSteps`; and an order whose `compensate` functions run newest first, once after a failed step and once after `cancelWorkflow` from a caller that has only the store and the ids (network-free).
- `session.ts` — **demo** (Phase 3): `agent.session()`, a streamed run, the `RunResult` status and the messages it appended, then the same session reopened by id through the `store` slot and listed through `agent.sessions` (imports only `@arnilo/prism` and `@arnilo/prism/testing`, network-free).
- `parallel-tools.ts` — **demo** (plan 226): four tool calls of one model turn run at once under the default `tools.concurrency`, `concurrency: 1` restores serial dispatch, and one `exclusive` tool keeps its round serial; results append in call order (imports only `@arnilo/prism` and `@arnilo/prism/testing`, network-free).
- `coding-approval.ts` — **demo**: `toolsCoding` + `approval` in `ask` mode + `contextFiles` on one agent (a scripted host answers, the file changes), then `disable: { tools: ["shell"] }` removes the shell and a scripted call is blocked as an unknown tool (network-free).
- `coding-edit-loop.ts` — **demo**: the coding package's edit loop. `apply_patch` changes two files in one call, a `write` to a file someone else changed is refused (`staleWrites: "refuse"`), the host command `coding:rewind` undoes the patch, and `repo_map` lists the declarations.
- `approval.ts` — **demo** (Phase 3): a tool gated by a host `tool.call` hook returning `{ ask }`, resolved inline by a scripted `HostUi`, then with no UI: the run suspends (`status: "suspended"`, `pending`) and a new agent over the same store finishes it with `agent.session({ id })` and `session.resume(decisions)` (network-free).
- `sqlite-resume.ts` — **demo** (Phase 6): a session survives a process restart on `sqliteStore({ path })` — process A runs two turns and bumps a counter kept in `prism.state.session`, then spawns process B, which reopens the session with `agent.session({ id })` and reads the same messages and counter; A asserts B's output (imports only `@arnilo/prism`, `@arnilo/prism/testing`, and `@arnilo/prism-extensions/store-sqlite`, network-free).
- `encrypted-store.ts` — **demo**: encryption at rest on `sqliteStore({ path, encryption: { enabled: true } })` with an in-memory `HostKms` as the `persistence.kms` service — the prompt is not in the database file, the tenant key is rotated and `reencrypt` moves the rows, and after `destroyTenantKeys` a read fails with `ERR_PRISM_PERSISTENCE_KEY_DESTROYED` (network-free).
- `durable-approval.ts` — **demo** (Phase 6): a tool gated by an `ask` hook with no `host.ui` suspends into SQLite, process B reopens the session and calls `session.resume([{ approvalId, outcome: "allow_once" }])` (the id comes from `RunResult.pending` only), and the side effect happens only after the approval (network-free).
- `host-hooks.ts` — **demo** (Phase 3): host hooks as an inline package — a `tool.call` deny on `network` effects, a `turn.before` budget stop, a `disable` of one tool — and `agent.inspect().hooks` (network-free).
- `openai-compatible.ts` — **demo** (Phase 5): the kernel's built-in `openai-compatible` provider against a local `Bun.serve` fake endpoint that requires a bearer token; the `ModelSpec` object carries `baseUrl` and an `env:` credential ref, one streamed turn plus a second `RunResult`, and the endpoint asserting the token arrived (imports only `@arnilo/prism`, network-free).
- `custom-provider.ts` — **demo**: routed provider built with `createRoutedProvider` running offline against a recorded wire fixture via `replayFetch` (network-free).
- `side-call.ts` — **demo** (Phase 5): a `models`-capability package whose tool calls `prism.models.client("side/side")` mid-turn on two `mockProvider` packages, with the side provider called exactly once (imports only `@arnilo/prism` and `@arnilo/prism/testing`, network-free).
- `decision-models.ts` — **demo** (Phase 18): a `models`-capability package calls `prism.models.decisions()` from a `run.input` hook to route a ticket with `noul`/`choice`/`score` questions, prints the raw probabilities, and proves a model without `decisions` throws `DecisionsError("unsupported_model")` (imports only `@arnilo/prism` and `@arnilo/prism/testing`, network-free).
- `custom-loop.ts` — **demo**: plan-then-act `LoopStrategy` through `slots.loop` with a host `tool.call` gate denying a `network` tool, the denial reaching the model as a tool result (network-free).
- `durable-investigation.ts` — **demo**: `checkpointPolicy: "every-turn"` turn checkpoints, simulated worker death, and `decision: "continue"` crash recovery with no tool re-dispatch (network-free).
- `a2a-server.ts` — **demo**: `serveA2A` serves an approval-gated agent to A2A 1.0 peers over JSON-RPC: the Agent Card, a blocking `SendMessage` that stops at `TASK_STATE_INPUT_REQUIRED`, a decision through the Prism decisions extension, and a streamed second task (network-free).
- `channel-slack.ts` — **demo**: `connectSlack` binds an approval-gated agent to a Slack app over the Events API on a scripted Web API: a signed `app_mention` runs a turn that posts Allow/Deny buttons in the thread, an unsigned request answers 401, and the signed button click resumes the run once (network-free).
- `channel-discord.ts` — **demo**: `connectDiscord` binds an approval-gated agent to a Discord bot on a scripted Gateway and REST API: the client identifies with the message-content intents and becomes ready, a guild mention runs a turn that posts Allow/Deny buttons, another user's click is refused, and the bound user's click resumes the run once (network-free).
- `channel-teams.ts` — **demo**: `connectTeams` binds an approval-gated agent to a Microsoft Teams bot on scripted signing keys, token endpoint and connector: an unsigned activity answers 401, a signed channel mention posts an Adaptive Card with Allow/Deny, and the button's activity resumes the run in the same thread (network-free).
- `channel-google-chat.ts` — **demo**: `connectGoogleChat` binds an approval-gated agent to a Google Chat app on scripted signing keys, token endpoint and Chat API: an unsigned event answers 401, a signed mention posts a card with Allow/Deny, and the button's event resumes the run in the same thread (network-free).
- `channel-twilio.ts` — **demo**: `connectTwilio` binds an approval-gated agent to a WhatsApp number on a scripted Twilio API: an unsigned webhook answers 403, a signed message asks for approval, the `/approve <token>` reply resumes the run, and a signed delivery report marks the answer `delivery_failed` (network-free).
- `channel-email.ts` — **demo**: `connectEmail` binds an approval-gated agent to an email address with a recording transport: a forged mail is denied, an authenticated one gets an approval card in its thread, and replying with the card's `/approve` line resumes the run (network-free).
- `ag-ui-widget.ts` — **demo**: a page with `mountPrismChat` and the `createAgUiHandler` it talks to, under a CSP without `unsafe-inline`: the module is bundled and measured, and an approval interrupt carries the arguments the chat shows; `--serve` opens it in a browser (network-free).
- `openai-endpoint.ts` — **demo**: `createOpenAIHandler` serves an approval-gated agent to OpenAI API clients: a wrong key answers 401, a chat completion and a streamed one answer, a run that needs an approval ends in 409 `approval_required` without running its tool, through the Responses API a stored conversation continues by id, waits for an approval, runs the tool once it is allowed, and is deleted, and no session is left behind (network-free).
- `a2a-client.ts` — **demo**: `connectA2A` reads a loopback `serveA2A` peer's Agent Card and returns an `Agent` proxy; the peer's `TASK_STATE_INPUT_REQUIRED` becomes a suspended run that `session.resume` answers, and streamed events carry `origin.kind: "external"` (Bun-only, loopback).
- `ag-ui-server.ts` — authorized Web `Request` → bounded AG-UI SSE run with a host-owned mock session.
- `ag-ui-a2ui.ts` — opt-in A2UI painting middleware: tool-result `a2ui_operations` → `a2ui-surface` ACTIVITY_SNAPSHOT.
- `ag-ui-mcp-apps.ts` — **demo**: authenticated single-bridge MCP Apps resource proxy plus separate-origin sandbox/CSP configuration (network-free).
- `evals.ts` — deterministic scorers, dataset snapshot, and bounded `runExperiment` over mock agent results.
- `eval-injection.ts` — **demo**: sandboxed prompt-injection suite with three rates and Wilson intervals; scripted model falls for one attack (network-free).
- `eval-judges.ts` — **demo**: reference rubric grading, distinct-model panel, five-item calibration, and position-swapped comparison with a Bradley–Terry ranking (mock providers, network-free).
- `evaluation-gate.ts` — network-free experiment threshold that exits non-zero on regression.
- `evals-ci.ts` — **demo**: evals in CI with a baseline file. It writes a baseline, compares two candidates with `maximumRegression` and `maximumCostRegression`, and writes JUnit XML and Markdown to a temporary folder. The second candidate fails both gates (mock provider, network-free).
- `execution-timeline.ts` — **demo**: offline workflow execution timeline projection, cockpit summary, and Mermaid diagram export (network-free).
- `host-step-loop-timeline.ts` — **demo**: eight-step host loop correlating host action/attempt ids with Prism session/run ids, incremental per-step `ExecutionTimeline` projection, metadata-only NDJSON host ledger with `sha256:` tool-arg hashes, display-only legacy prose beside structural fields, and external host commit evidence kept out of Prism effects (network-free).
- `guardrail-packs.ts` — **demo**: guardrail packs end to end — two built-in packs refusing a `shell`/`write` call with the rule named, `createGuardrailPackScorer()` grading the denial, a durable `ask` rule suspending and being approved, and a `secrets-hygiene` refusal that never echoes the token (network-free).
- `guardrail-content.ts` — **demo**: guardrail content stages — `pii` redacting an email address in model output before the append, `injection-markers` flagging an instruction-override phrase in an untrusted tool result, and the same pack with `action: "deny"` turning that result into a `guardrail_denied` error result while the run continues (network-free).
- `external-agent.ts` — **demo** (Phase 13): an external agent driven through `@arnilo/prism/driver-kit` against the scripted `jsonl-stream` CLI, offline. An account profile signs in through a scripted `terminal` request; a run shows a replaced prompt, two bridged tools, a materialized skill, thinking and text deltas, a skill activation, a nested sub-agent, a steer, a write gated through `prism relay` (then a fail-closed write with the broker stopped), a suspension resumed with `allow_once`, a `createSessionIndex` search, and the `plan_login_not_permitted`, `profile_principal_mismatch`, and `profile_busy` refusals. `--conformance` runs `driverConformance` on the same driver for both dialects (network-free).
- `serve-tools.ts` — **demo** (Phase 14): serving a run's tools to an external agent's own loop, offline. Inside one `session.run` an inline `defineDriver` driver binds a `workspace` worktree for the run's session, materializes the vendor's MCP config into it with `excludeOverlay`, and serves `read`, `edit`, and the permission tool with `serveTools` over `loopback-http` and then `stdio-relay`, driving the scripted `jsonl-stream` CLI as the vendor binary. It shows an allowed `edit` that changes the file in the worktree, a declined `edit` under `@arnilo/prism-extensions/approval` in `ask` mode, permission-tool deny and allow, an unserved name as a JSON-RPC error, a call after `close()` refused, the served calls' `origin` on the run's events, the worktree diff with the overlay excluded, and a conflicting `merge` reported unresolved (network-free).
- `custom-adapter.ts` — **demo** (Phase 15 Part B): extending a reference adapter with `extendAdapter`. A host derives a new adapter from `adapters/rpc-server.ts` — one extra launch flag, one bound-worktree overlay, a decoder that turns the base's `agent.raw` frame into `agent.file`, and a policy narrowed to the base's api-key modes — then runs it through `processDriver` with `@arnilo/prism-tools/coding` and `@arnilo/prism-extensions/approval` (`ask`). The rpc-server dialect calls the served `edit` twice (one allowed, one declined by a scripted `HostUi`) and emits the custom frame, and the example prints the captured activity with its `origin`, both decisions, the worktree diff with the overlay excluded, the materialized skill, and `agent.inspect()` notes naming the base and the extension (network-free).
- `governance-deny.ts` — **demo**: deny-by-default `@arnilo/prism-extensions/governance` — the allow-listed `read_file` runs, the unlisted `write_file` is blocked with a `hook_denied` naming the policy, and the audit ledger holds both decisions (network-free).
- `governance-quorum.ts` — **demo**: a `deploy` call that needs two leads (`rules[].approval`). The requester's own yes only checks again, one lead is not enough, and after the second lead approves through the `governance.approvals` service the resumed call runs once. The audit record names both leads and the digest of the approved arguments (network-free).
- `behavior-evaluation.ts` — **demo**: host-journey packs that execute `trials: 3` (`sampleCount`, per-scorer statistics), a `write_record` call gated by a `tool.call` `ask` and approved inline (graded by `createApprovalBeforeEffectScorer({ tools })`), `runScenario` clarify/refuse, denyTools/unknownEffect/failStore injection, Task 8 stale draft revision, revoked-ACL citations, and `validateReleaseEvalManifest` (network-free).
- `coding-browser-evaluation.ts` — network-free coding/browser adversarial dataset + scorers + CI threshold, plus a test-oracle `toEnvironment` file-hash gate (no Docker/Playwright binary).
- `web-research.ts` — network-free host-selected Brave search → Firecrawl Markdown route with fake fetch, stable citation, untrusted marker, and fixed host extraction schema.
- `web-no-key.ts` — **demo**: a `toolsWeb` package whose `env:` key ref does not resolve registers no `web_*` tool and writes a `warn` status note naming the ref (the run still completes on the coding tools), and `toolsWeb({ backend: "native" })` registering `web_fetch` with no key and no status note; both halves are network-free.
- `run-feedback.ts` — immutable owned run feedback linked to an evaluation, bounded query, safe low-cardinality OpenTelemetry projection, and judge calibration against a human rating with mock providers.
- `delegate.ts` — **demo**: `@arnilo/prism-extensions/delegate` `delegate` tool; the `reviewer` child is a session of the same agent linked to the parent session, with only the tools of `@arnilo/prism-tools/coding` (its tool list proves the subset); the parent gets the child's answer as the tool result, `delegate.step` events record start and finish, and the child's transcript stays in the store under the parent. The second half runs a `coder` child with `isolation: "worktree"` in a throwaway repository: it writes in its own worktree and the delegate merges its commit into `main` (network-free, needs `git`) The third half is a two-level tree (`maxDepth: 2`) under `report: "stream"`: the `lead` child delegates to a `worker` grandchild, each level's activity arrives as `delegate.activity` events, and the root run's usage holds every level's turns.
- `advisor.ts` — **demo**: `@arnilo/prism-extensions/advisor` — the parent model calls `advise` once (one model call, no tools, over the branch slice) and gets the advice plus an `[advisor: …]` line; `triggers.beforeFinish` then reviews the final answer, says `revise`, and the run continues with that advice as a steer before a second review says `proceed`. The `advisor.consult` events are printed (network-free).
- `validator.ts` — **demo**: completion validation with `validate`: the run's task is captured and pinned, the first validator review answers `incomplete` with what is missing (the run continues with that list as a steer), the second answers `complete`, and the host reads `verified` from the last `validator.verdict` event (network-free; the child engine variant uses a hidden `delegate` child with its own tools).
- `structured-output.ts` — **demo**: `providerOptions.structuredOutput` on a model without the capability: `mode: "auto"` sends the schema as one prompted instruction block, the first reply misses a required field, the kernel sends one repair message listing the violation's path, and the second reply (fenced) lands in `RunResult.output` (network-free).
- `semantic-memory.ts` — semantic recall with a hash embedder, adjacent entries, and context injection (long-term working memory was retired in 0.13.0).
- `long-term-memory.ts` — **demo**: short-term memory records an explicit statement and Rehearsal writes it at the episode end (`memory:episode:end`) as a typed candidate note, a second agent over the same markdown store recalls it, and a third agent rooted in another project at that store sees the shared user preference but not the first project's fact (network-free).
- `memory-lifecycle.ts` — **demo** (plans 188.4, 188.5): one note's whole life in a single deterministic run — a user preference written in project A and cited in B, a procedure verified by use in both projects (the `agent` scope stays closed to model tools), a project exception that shadows the preference, an unused episode archived by the two strengths and revived through archive search, and a capacity budget that folds duplicates then evicts the weakest note; the scope clock is the store's session counter, so time is sessions, never calendar days. It then drives the three delivery tiers through a real agent: the standing rules in the prefix stay byte-identical across ten quiet turns, a `read` under a path note's glob injects that note in the tail exactly once, and `memory:share` writes a team note after a scripted `host.ui` confirm (network-free, no model call).
- `rag.ts` — optional bounded Markdown chunk/index/retrieve/citation flow using Phase 7 in-memory vector primitives.
- `drive-rag-sync.ts` — **demo**: fake Drive connector through `syncKnowledge` (checkpointed cursor, ACL grants, hash skip; network-free).
- `scanned-document-rag.ts` — **demo**: fake Mistral OCR `fetch` through `createMistralOcrParser` into `replaceDocument` (no default parser, usage hook; network-free).
- `memory-and-wiki.ts` — **demo** (plan 216 Task 3; plan 207 wrote its first form): memory and the wiki as separate packages in one deterministic run — `@arnilo/prism-memory-system`'s session tiers observe and its long-term memory (`ltm`) keeps fact notes and verbatim exchanges (read by the wiki only through the read-only `memory.ltm` port), and `@arnilo/prism-knowledge/wiki` keeps concepts in its own store. Three sessions write facts; `wiki:consolidate` creates a `payments` concept whose claims each cite an LTM note id, and memory gains no concept; a fourth session's note is bound by the wiki's next pass and cited; `wiki.search` returns the concept with the ids its claims cite and `wiki.read` drills down to cited memory notes; `memory.forget` on a cited note removes the claim that rested on it (the wiki reads memory's deletion feed); then the nightly schedule (plan 222 Task 1): a `@arnilo/prism-hosts/headless` scheduler on a fake clock fires `memory:sleep` and then `wiki:consolidate { scopes, maxSubjects }`, whose lineage reconcile applies Sleep's changes before the curator plans (nothing is due, so the night makes no model call). The main, observer, curator and Sleep models are scripted in one inline provider (network-free, no credential).
- `revocation-propagation.ts` — **demo**: cross-layer revocation proof — grant loss vs. deletion, lineage-closed `createDeletionPropagator` with the RAG handler, the `listInvalidatedIds` read path (the same tombstones retire the observational-memory projection), a mid-rerank revoke withheld by the post-rerank gate, and a redacted fail-closed denial (network-free).
- `mcp-server.ts` — **demo**: serve a Prism agent over MCP as one `prompt` tool with `serveMcp` + `mcpHost`; runs over in-memory (default) or stdio (`--stdio`), with a commented modern HTTP wiring through `createPrismMcpWebHandler`.
- `host-builder-agent.ts` — **demo** (plan 215 Task 19): a Prism agent as the builder of a host. `prism-host-builder install --target prism` copies the skill into a temp project, then an agent with `tools-coding`, `contextFiles` (which discovers the skill under `.agents/skills`) and `@arnilo/prism-extensions/mcp` (stdio to `prism-host-builder mcp --root <project> --entry src/agent.ts#createInspectionAgent`, started by the host) runs a scripted turn: `load_skill`, `prism_api({ symbol: "createAgent" })` and `prism_inspect_host`. Mock provider, no credential, no network; one MCP server and one check child.
- `connected-slack-mcp.ts` — **demo**: network-free connected-app Slack MCP wrap with read/write effect classification and an exact allowlist.
- `mcp-oauth.ts` — **demo**: an MCP server behind OAuth is signed in to through `host.ui` (`open-url`, then a loopback callback), the whole sign-in record lands in one `keyring:` ref through the credentials slot, no token reaches events or `inspect()`, and `mcp:logout` deletes the record (network-free).
- `mcp-trust.ts` — **demo**: an untrusted project stdio server never spawns (host.ui `confirm` denied) and a `env:` header ref is never echoed into events, `inspect()`, or command results (network-free).
- `open-connector-sidecar.ts` — **demo**: network-free Open Connector sidecar admission — loopback `streamable-http` transport, exact `allowTools`, unclassified `execute_action`, and a denied `select` (recipe in [`open-connector-sidecar/`](open-connector-sidecar/README.md)).
- `minimal-host-app.ts` — **demo**: canonical minimal host embed; stream events while a prompt runs via concurrent `Promise.all([drain, session.run])`.
- `event-reducer.ts` — **demo**: fold a mock-provider run (one tool call, streamed answer) into an `AgentView` with `@arnilo/prism-hosts/reducer`; messages, tool call summary/status, usage, trace id, and sequence gaps (network-free).
- `custom-builders.ts` — **demo**: compose host context through a `context.build` hook and rewrite assembled input through a `run.input` hook.
- `migrate-sessions.ts` — **demo** (plan 269 Task 6): JSONL → SQLite session migration through `copySessions`; skips `.jsonl.torn` and `.idempotency.json` sidecars, reports a corrupt JSONL line in `failed`, and reopens the migrated session on a mock agent for another turn (network-free).
- `custom-session-store.ts` — **demo**: implement the `SessionStore` contract (append + list) and assign it as the `store` slot; observe the entry kinds the runtime appends.
- `custom-tools-skills-context.ts` — **demo**: host-owned tool + skill + context provider in one agent, with a tool-call loop (no filesystem/shell/browser coding tools).
- `define-package.ts` — **demo**: two packages on one agent. Listing a package is the wiring.
- `manifest.ts` — **demo**: install a local fixture package, load it, run a turn with its tool, disable and reload, then an untrusted project manifest, a literal secret, and a tampered byte all fail closed (real `bun add`, Bun only).
- `provider-registration.ts` — **demo**: register a provider package via the
  extension kernel; resolve providers/models from host-owned registries.
- `provider-resolver.ts` — **demo**: resolve an agent's provider from a mix of
  first-party package providers and a third-party own provider via `providerPackage`.
- `api-key-auth.ts` — env + memory credential resolvers in host-defined order.
- `cache-aware-prompt-assembly.ts` — **demo**: cache-aware stable-prefix assembly and hit-rate reporting across Hyper explicit cache hints and OpenCode Go implicit prefix caching, using mocked SSE responses.
- `attention-compiler.ts` — **demo**: opt-in attention compiler (`@arnilo/prism-extensions/context-engineering`) — an under-ratio pass identical to a compiler-off one, then a stub plus the `attention.compiled` report once the request crosses the ratio (network-free).
- `tool-narrowing-planes.ts` — **demo**: plane-switched tool narrowing (knowledge/metric/scenario/objects) on one continuing session via a `context.build` handler plus a `tool.call` gate; `metadata.tools` count + `idsHash` (network-free).
- `tools.ts` — host-owned tool registry: allow/deny filter + dispatch.
- `context.ts` — ordered context-provider pipeline.
- `skills.ts` — skill registry + progressive disclosure activation.
- `skills-progressive-disclosure.ts` — **demo**: many-skill catalog under budget + `load_skill` body load (network-free).
- `package-skills.ts` — **demo** (plan 215 Task 12): package skills and availability. `@arnilo/prism-tools/web` ships `web-research`, which `requiresTools` `web_fetch`. `inspect().skills` shows its `package` and `requiresTools`; a run with `tools: { only: ["read"] }` drops it from the catalog and a scripted `load_skill("web-research")` returns `skill_unavailable` (network-free).
- `caveman-ponytail.ts` — **demo**: host-owned persona extensions built from a `SKILL.md` directory (`loadSkillDirectory`), progressive catalog, injector mode slices, session-entry mode persistence, `load_skill` (network-free).
- `hooks-json.ts` — **demo**: `@arnilo/prism-extensions/hooks-json` loads a Claude/Codex `hooks.json`. `SessionStart` is `session.opened`. `PreToolUse` denies a `.env` write. Commands are hash-pinned. The fixture spawns with no shell (network-free).
- `system-prompts.ts` — layered system-prompt composition; disabling layers.
- `system-project-prompts.ts` — **demo**: auto-load `AGENTS.md`/`SYSTEM.md` via
  `@arnilo/prism-extensions/context-files` (trust-gated) and prove the composed prompt reaches the provider.
- `discover-skills.ts` — **demo**: `@arnilo/prism-extensions/context-files` discovers and registers the project `SKILL.md` tree, then the discovered instructions reach a mock provider request (network-free).
- `instruction-injection.ts` — compile-checked host-selected instruction injector wiring.
- `jsonl-stores-branching.ts` — in-memory store + branching; JSONL persistence.
- `session-search.ts` — **demo**: workspace-scoped session search — SQLite FTS5 hit pointers (`entryId`/`runId`/`turn`/`score`/snippet), annotation search via `kind`, and the JSONL linear-scan fallback returning the same hits (network-free).
- `compaction.ts` — **demo**: LLM compaction with a mock summarizer provider.
- `memory-system.ts` — **demo** (plan 216 Task 6): `@arnilo/prism-memory-system`'s three partial-use profiles, each on its own agent — `ltm` (long-term memory alone: no session tiers, no `compaction` slot claim), `stm` (observed, no `memory.*` tool) and `full` (observed, rehearsed, plus a long-term note); per profile it asserts the tools, commands, slot claim and capabilities the package holds and reads the `memory.system` service's `status()` (inline mock provider, network-free).
- `memory-sleep.ts` — **demo** (plan 221 Task 2): Sleep over long-term memory — three sessions each write a note through `memory.insert`, and a `@arnilo/prism-hosts/headless` scheduler on a fake clock fires the `memory:sleep` command target each night; each sleep's `forget` job reads the notes written so far (one, two, three), a second sleep the same night reads nothing (its cursor matches the store's change sequence), no night calls a model, and every run emits `memory.sleep.completed` (inline mock provider, network-free).
- `session-memory.ts` — **demo** (Phase 8; plan 216 Task 4): `@arnilo/prism-memory-system`'s session tiers on a temp SQLite store — the STM worker on `mock/observer` while the turns run on `mock/main`, `session.compact()` summarizing from the ledger, the per-session `memory:session` toggle, a second process resuming the session (toggle, worker model, ledger, `memory.recall`), and a second compaction system failing closed beside session memory's (imports only `@arnilo/prism`, the two memory packages, and `@arnilo/prism-extensions/store-sqlite`, network-free).
- `coding-compaction.ts` — **demo**: coding-focused LLM compaction preset with a mock summarizer; raw history remains intact.
- `external-app-db-backed.ts` — **demo**: end-to-end external app with a DB-backed
  adapter reference mock (`SessionStore` + `RunLedger` + `ProductionPersistenceStore`
  reads), `storeConformance(createDbBackedReferenceStore)`,
  explicit tools/skills, branch-handle checkout + fork, and prior-run timeline
  resume from the ledger — no real DB, no network.
- `cli-manifest.ts` — **demo**: the kernel's `prism` bin as it is: package-manifest commands (`add`, `list`, `remove`, `enable`/`disable`, `config`, `slot`, `verify`, `new package`) and the vendor `relay`. It runs `bun src/cli.ts` from source, one child per command, against a temporary `PRISM_HOME` and project root: `list --json` is empty, `add file:<dir> --yes` records a local package it writes, and `list --json` shows it. Each step asserts, so a failed command exits non-zero (network-free).
- `workflow-research-and-review.ts` — **demo**: three sequential agent nodes (research → draft → review) with in-memory checkpoints and redaction.
- `workflow-parallel-research.ts` — **demo**: bounded fan-out/join plus three concurrently scheduled research branches and downstream agent synthesis.
- `workflow-sqlite-resume.ts` — **demo**: durable SQLite checkpoint via `persistence.checkpoints`, fresh run, and resume on a temp database.
- `workflow-postgres-resume.ts` — **demo**: opt-in PostgreSQL failed-run resume through a new pool; safely skips unless `PRISM_TEST_POSTGRES_URL` is set.
- `workflow-multimodal-document.ts` — **demo**: bounded inline PDF workflow with caller-supplied credential resolver and secret redaction.
- `workflow-event-sink.ts` — **demo**: `WorkflowTransitionChannel` async subscribers collecting events through a conditional-skip path.
- `workflow-loop.ts` — **demo**: `workflowLoop` runs a generate-validate-revise `gateNode` loop in one agent session; its tool call is denied under `approval({ mode: "deny" })` and allowed once under `ask` with a scripted `HostUi`.
- `build-workflow.ts` — **demo**: the §2.11 `/build` orchestration offline: a mock host, `stream-cli` planner and UI engineer and an `rpc-server` validator over `createScriptedCli`, one SQLite file, and a temp git repo. A plan gate fails once and routes back, a `humanGate` confirms, a `fanOut` runs six tasks in worktrees under a profile cap of two, a merge gate runs `workspace.merge`, and the demo asserts the merged stream's origins, the cap, and a cross-agent session search.
- `coding-goal-verify.ts` — **demo**: `runCodingGoalVerify` thin goal→verify helper (failing check → suspend → approve → bounded handoff; no Goal table / network).
- `autonomous-coding-loop.ts` — **demo**: composite autonomous build loop (goal → roadmap → bounded one-shot child agents with their own models → `runCodingGoalVerify`-style validation → the memory system's session tiers (toggle, STM worker, ledger-backed compaction, `memory:session:status`/`memory:session:view`) → a `suspend`-based human gate with simulated restart → host-side bounded iterate-until-done and budget exhaustion). Mock providers only.
- `coding-tools-capability-gaps.ts` — **demo**: `outputMode`, `glob`, read-before-write, `delete`/`move` smoke (network-free).
- `phase9-coding-intelligence.ts` — **demo**: composed Phase 9 scenario (network-free): Git-aware enumeration, approved LSP rename, managed process session, idempotent forge PR (fake GitHub), and allow-list egress (github+registry presets).
- `acp.ts` — **demo**: one agent served over ACP with `@arnilo/prism-hosts/acp` (`serveAcp` + `acpHost`), an approval answered `allow_once` over in-memory streams (network-free).
- `obscura.ts` — Obscura composition illustration (compile-checked): one host-installed binary feeding web tools, managed CDP + Playwright browser tools, and the full MCP surface as one generic `ToolDefinition[]` across every Prism host.
- `tsconfig.json` — typecheck-only config.

**demo** = the file has a runnable `main()`; the others are compile-checked
illustrations only.

- [`adapters/stream-cli.ts`](adapters/stream-cli.ts): offline flag-configured stream adapter, with a scripted dialect and recorded fixture; verified by `packages/hosts/driver-process/src/__tests__/stream-cli.test.ts`.
- [`adapters/rpc-server.ts`](adapters/rpc-server.ts): offline JSON-RPC app-server adapter, with a scripted dialect and recorded fixture; verified by `packages/hosts/driver-process/src/__tests__/rpc-server.test.ts`.
- [`adapters/workspace-config.ts`](adapters/workspace-config.ts): offline workspace-file-configured stream adapter that writes its configuration as a bound-worktree overlay, with a scripted dialect and recorded fixture.
- [`adapters/conformance.ts`](adapters/conformance.ts): runs `adapterConformance` for all three reference adapters and prints one JSON leg summary per adapter; spawned by `packages/hosts/driver-process/src/__tests__/reference-adapters.test.ts`.
- [`custom-adapter.ts`](custom-adapter.ts): a host extension of `adapters/rpc-server.ts` through `extendAdapter` — one extra flag, one decoded frame, and a narrowed policy — run through `processDriver` with the coding tools and the approval package; asserted by the demo gate in `src/__tests__/docs.test.ts`.

- [`remote-agent.ts`](remote-agent.ts): offline stdio remote worker and local workflow reviewer, scripted approval, attributed merged stream, and SQLite mirror search. Run `bun examples/remote-agent.ts`; its child is [`remote-agent-server.ts`](remote-agent-server.ts).

- [`headless-host.ts`](headless-host.ts): offline client → scripted paired channel → policy routing, SQLite approval suspension and later resume, then one cron workflow firing on a fake clock with an indexed child session. Run `bun examples/headless-host.ts`.
- [`research-ledger.ts`](research-ledger.ts): offline source ledger — two mock fetches, one resolved citation, one unknown id that fails the check. Run `bun examples/research-ledger.ts`.
