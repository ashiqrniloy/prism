# Phase 21 Part K — channels and evals: approvals that recover, receivers that report, bounded journals, authorized media, a channel adapter kit, and honest eval scores

## Objectives

- Fix the remaining channel defects of the 2026-12-05 review: an expired approval leaves the conversation stuck with dead buttons (`packages/hosts/channels/src/runtime-admit.ts:46-59, 369-373`), any message starting with `/` is swallowed (`runtime-admit.ts:90-92, 314`), receivers stop for good without telling the host (`telegram.ts:917-924, 978-979`; `discord-gateway.ts:238-242, 256-281`; `signal.ts:427-431`), journals grow without bound and their prune is unreachable (`types.ts:437-443`; `runtime-reconcile.ts:184, 243`), `connectTelegram` ignores six options (`telegram.ts:1156-1163`), the Telegram webhook takes the single receiver lease per request (`telegram.ts:1106-1117, 1143`), Telegram send honors an uncapped `retry_after` while holding a run slot (`telegram.ts:832-845`; `runtime-turn.ts:502-611`), and the smaller items of `hosts-channels-evals CH-11`.
- Close the channel security items: Telegram downloads and transcribes attachments before authorization (`telegram.ts:941-943, 1135-1137`), Slack claims carry only the installing workspace (`slack.ts:199, 216, 221`), and the low items of `hosts-channels-evals CH-S4`.
- Fix the evals defects: infrastructure failures scored as quality in comparisons and dropped from injection rates (`packages/hosts/evals/src/comparison.ts:60-77`; `injection.ts:222-240`), judges that need bare JSON (`rubric-judge.ts:140-151`), experiments and scenarios that never close their sessions and have no per-item deadline (`experiment.ts:233-235`; `scenario-runner.ts:139-140`), and the smaller items of `hosts-channels-evals EV-5`.
- Remove the measured costs: every streamed delta re-redacts the whole answer (`runtime-turn.ts:396-433`), and experiments run scorers, pairwise orders and calibration judges one at a time (`evals/src/limits.ts:2`; `score.ts:262-268`; `rubric-judge.ts:313-314`; `calibration.ts:44-54, 136-146`).
- Move the helpers copied across the four channel adapters into one internal adapter kit (REPORT §6.1 "Channel adapter kit").

## Expected Outcome

- A click on an expired approval from the bound actor re-issues the controls; the "awaiting an operator decision" notice and `/help` name `/cancel`.
- Only `/help`, `/status`, `/new`, `/cancel` (optionally `@<bot>`) are commands; "/etc/hosts is not resolving" reaches the agent.
- `ChannelConnectionHandle` reports state (`starting`, `running`, `degraded`, `stopped`) through `onStateChange` and `health()`. A failed lease renewal is retried with backoff. Discord reconnects time out without Hello/READY.
- The connect handles expose the runtime's `prune`, `listUnresolved`, `reconcile`, `notify` and `diagnostics`, plus a paged, service-scoped `sweep()`; `prune` and `listUnresolved` page by cursor.
- `connectTelegram` wires or removes each of its six ignored options. Its webhook needs no receiver lease. `retry_after` is capped at 60 s, and an over-cap wait settles `delivery_failed`. Media is prepared only after authorization.
- Slack claims carry `userTeamId`, `enterpriseId` and `isExternalShared`; the memory checkpoint store honors ownership, limit and order; chats get a fixed failure notice; `connectSignal` requires the operator's policy attestation.
- Notify works after a restart and refuses an ambiguous route. Resume respects `maxActiveSessions`, per-turn sessions are closed, and a Slack file share gets a reply.
- Previews are throttled before redaction.
- `packages/hosts/channels/src/adapter-kit.ts` holds `apiOrigin`, `boundedInteger`, `readBody`, `delay`, `constantTimeEqual`, the code-point- and fence-aware chunker, the draft tail and the connect-handle boilerplate. Preview scheduling lives in the runtime. `scopeOf`/`scopeTag` exist once. `telegram.ts` and `handleCommand` are split.
- Eval comparisons report forfeits separately and exclude them from ranking; injection rates count every settled trial and report `delivered`, with item-clustered intervals.
- Judges request kernel structured output when the model supports it and otherwise strip one code fence.
- Experiments and scenarios close every session and dispose factory agents, and enforce `itemTimeoutMs`.
- Scorers and judge orders run concurrently under one bound.

This plan implements roadmap **Phase 21 Part K** (entry written by plan 253 Task 2; Phase 21 is not in `roadmap.md` until that task lands). Released after 0.15.0; no version bump or publish.

There is **no phase review task**. The plan changes two host libraries (`@arnilo/prism-hosts/channels`, `@arnilo/prism-hosts/evals`). It adds no kernel contract, hook, slot, primitive, `PackageAPI` member or manifest field, and it creates or moves no package. The adapter kit is a module inside `packages/hosts/channels/src/`, not a subpath. Evals use the kernel's existing structured output (`providerOptions.structuredOutput`, `RunResult.output`, `src/contracts-run-state.ts:313-318`).

Dependencies:
- **Plan 248** (all tasks): Telegram and Signal closed by default, the leaf that follows the session, the preview that settles, route eviction, and the eval gate's `allowIncomplete`/`maximumFailedItems`/`minimumScoredItems`. Its tests stay green.
- **Plan 247 Task 2**: last-handle `session.closed`, so closing a per-turn channel session cannot end another handle's state.
- **Plan 254**: ownership end to end; the Slack claim fields here feed its `authorize` inputs.

Findings placed elsewhere:
- The resume half of `hosts-channels-evals EV-4` (checkpoint item results by `(experimentId, itemId, trialIndex)` and skip finished ones on rerun) is plan 273's ("resumable eval experiments").
- The leak half and the per-item deadline are here: the report lists the per-item deadline under EV-4 as a cause of stalled workers, independent of resume.

The probes lived in a git-ignored folder (`code-reviews/2026-12-05-non-memory/probes/hosts-channels-evals/`), so each task restates its scenario.

Cost knobs:
- Task 6's `sweep()` deletes journal rows only when the host calls it or sets `retentionSweepMs`; it is off by default.
- Task 15's `scorerConcurrency` (default 4) multiplies concurrent judge model calls. Its README row states the cost.

## Tasks

- [ ] Task 1: Admission: expired approvals re-issue their controls, `/cancel` is named, and only known commands are commands
  - Acceptance Criteria:
    - Functional:
      - **Expired approval (CH-4).**
        - Today an expired control token is a silent `rejected` (`runtime-admit.ts:46-59`).
        - After: when the token's binding matches the clicking actor, conversation and thread, and the run is still suspended on that decision, admission re-issues fresh controls for the same pending decision. It sends "That approval expired; here it is again." with new buttons, records the re-issue in the journal, and does not resume the run.
        - A token from a different actor stays a silent `rejected`, as today.
      - **Scenario (`CH-4`, code).**
        - The user answers an approval after 5 minutes (`limits.ts:18`).
        - Today: the click is dropped without a reply. Every later message gets "A previous request is awaiting an operator decision.", and only `/cancel` unblocks, which neither the notice nor `HELP_TEXT` mentions.
        - After: the click re-issues the controls. The notice reads "A previous request is awaiting a decision. Answer it, or send /cancel to drop it." `HELP_TEXT` (`runtime-types.ts:16`) says what `/cancel` does.
      - **Commands (CH-5).**
        - A message is a command only when its first token, after stripping one `@<name>` suffix, is in `COMMAND_NAMES` (`runtime-types.ts:17`). Any other text starting with `/` is an ordinary turn (`runtime-admit.ts:90-92, 314`).
        - `@<name>` must equal the adapter's bot username when the adapter knows it (Telegram `getMe`). A command addressed to another bot is ignored, as group chats expect.
      - **Scenario (`CH-5`, probe `p4-routes.ts`).**
        - "/etc/hosts is not resolving, why?" → today `unsupported: unknown_command`, with no reply and no turn. After: one turn with that text.
        - `/status@MyBot` → today unmatched. After: `/status`.
    - Performance: n/a — one set lookup.
    - Code Quality: One parser `parseCommand(text, botName?)`; `handleCommand` dispatches per command (Task 10 splits it).
    - Security: Re-issue is bound to the same actor, conversation, thread, principal and grant revision as the original token (the binding check at `runtime-admit.ts:46-59` is reused), so a stranger cannot obtain controls.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-admit.ts:40-110, 300-380`, `runtime-types.ts:16-17`, `limits.ts:18`, `approvals.ts` (token binding, CAS consume)
      - Telegram Bot API "Commands" (`/command@botname` in groups)
    - Options Considered:
      - Raise the token TTL — rejected: an expiry is still possible, and the conversation would still be stuck after it.
      - Answer unknown commands with "unknown command" — rejected: "/etc/hosts …" is a question, not a command.
    - Chosen Approach:
      - Re-issue on an expired token from the bound actor, name `/cancel`, and use a known-names command parser.
    - API Notes and Examples:
      ```ts
      parseCommand("/status@prism_bot", "prism_bot"); // { name: "status", args: "" }
      parseCommand("/etc/hosts is down");             // undefined → a normal turn
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{runtime-admit,runtime-types,approvals}.ts`, `packages/hosts/channels/src/telegram.ts` (bot username)
      - `packages/hosts/channels/src/__tests__/admission.test.ts`, `packages/hosts/channels/src/__tests__/approvals.test.ts` (tentative names: the existing suites)
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-4, hosts-channels-evals CH-5; probe `p4-routes.ts`
  - Test Cases to Write:
    - `expired_token_from_bound_actor_reissues_controls`. Fails with the silent `rejected`.
    - `expired_token_from_other_actor_is_silently_rejected`.
    - `awaiting_notice_names_cancel`.
    - `slash_text_that_is_not_a_command_is_a_turn` (the probe). Fails today.
    - `command_with_own_bot_suffix_is_a_command`; `command_for_another_bot_is_ignored`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — command parsing and expired-approval behavior
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: commands, approvals that expire
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: Telegram ingress: authorize before media, no receiver lease on the webhook, and a poll loop that does not repeat work
  - Acceptance Criteria:
    - Functional:
      - **Authorize before media (CH-S2).**
        - Both the poll loop (`telegram.ts:936-953`) and the webhook (`:1100-1145`) admit the update first: identity, `authorize` and pairing. They call `media.prepareInboundEvent` only for an admitted event, through a new runtime step `admit → prepare → enqueue`. A denied sender's attachments are never downloaded, transcribed or parsed.
        - The same order applies wherever Slack, Discord and Signal prepare media (`createInboundMedia`, built three times in Telegram at `:764, :1089, :1245`; once per adapter after Task 10).
      - **Scenario (`CH-S2`, code).**
        - A stranger sends voice notes.
        - Today the host downloads up to 1 MiB each and calls the paid `transcribe` hook before `authorize` denies.
        - After: zero downloads and zero `transcribe` calls for a denied sender.
      - **Webhook lease (CH-9).**
        - The webhook path takes no receiver lease (`:1106-1117, 1143`); the runtime's `update_id` dedup already stops double admission.
        - Polling keeps its lease, and webhook and polling stay mutually exclusive at connect time (`deleteWebhook`/`setWebhook`, as today).
      - **Scenario (`CH-9`, code).**
        - Telegram delivers ten webhook calls at once.
        - Today nine get 503 while one holds the lease, including during attachment download and transcription.
        - After: all ten are admitted, and each update is admitted once.
      - **Poll loop (CH-11, Telegram ingress items).**
        - A retryable admission no longer re-polls the same offset each second and repeats `answerCallbackQuery`, the download and the transcription. The update is parked in the runtime's retry queue with its prepared media, and the offset advances.
        - Updates in one batch are admitted per chat concurrently, bounded by `maxActiveRuns`. One slow transcription no longer blocks other chats.
    - Performance: Media work happens only for admitted updates; webhook throughput is no longer serialized.
    - Code Quality: One admission pipeline for poll and webhook; `createInboundMedia` is built once per adapter.
    - Security: A paid hook (`transcribe`, document extraction) is never called for an unauthorized sender.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/telegram.ts:750-800, 900-990, 1085-1150, 1240-1295`; `runtime-admit.ts` (admission and dedup); plan 248 Task 1 (signed webhook, closed default)
      - Telegram Bot API `setWebhook` (concurrent delivery up to `max_connections`) and `getUpdates` (offset semantics)
    - Options Considered:
      - Keep the lease and queue webhook calls behind it — rejected: Telegram's retry schedule still delays and reorders; dedup makes the lease unnecessary.
      - Authorize inside `prepareInboundEvent` — rejected: media preparation would still be the entry point, and the order would depend on each adapter.
    - Chosen Approach:
      - Admit first, then prepare; no webhook lease; park retryable updates instead of re-polling.
    - API Notes and Examples:
      ```ts
      // runtime: admit(event) → { admitted: true, prepare: () => media.prepareInboundEvent(event) } | { admitted: false }
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{telegram,runtime-admit,runtime-core,admission}.ts`; `packages/hosts/channels/src/{slack,discord,signal}.ts` (media order)
      - `packages/hosts/channels/src/__tests__/telegram.test.ts` (tentative name: the existing suite), `packages/hosts/channels/src/__tests__/media-order.test.ts` (new)
      - `packages/hosts/channels/README.md`, `docs/host-security.md` (channel media rule), `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-S2, hosts-channels-evals CH-9, hosts-channels-evals CH-11 (Telegram retry and serial batch items)
  - Test Cases to Write:
    - `denied_sender_media_is_never_prepared` (counting `transcribe` and download fakes). Fails today.
    - `concurrent_webhook_calls_are_all_admitted_once`. Fails with the lease.
    - `retryable_admission_does_not_repeat_callback_or_download`.
    - `slow_transcription_in_one_chat_does_not_block_another`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — order of authorization and media work; webhook concurrency
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: media is prepared after authorization; webhook concurrency
      - `docs/host-security.md`: channels paragraph
      - `CHANGELOG.md`: `## [Unreleased]`, Security and Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: Delivery: capped `retry_after`, the run slot released before delivery, and previews that clean up after a failed send
  - Acceptance Criteria:
    - Functional:
      - **`retry_after` cap (CH-10).**
        - Telegram `sendCall` (`telegram.ts:832-845`) caps `retry_after` at `maxRetryAfterMs` (new channel limit, default 60,000, the Slack and Discord value).
        - A larger requested wait settles the reply as `delivery_failed`, with reason `rate_limited` and the requested seconds, without waiting.
      - **Slot release (CH-10).**
        - `runTurn` (`runtime-turn.ts:502-611`) releases the run slot when the run settles, before delivery.
        - Delivery keeps the route's order: the next turn of the same route starts only after this turn's reply is delivered or settled. Other routes are not blocked.
      - **Scenario (`CH-10`, LIKELY).**
        - Telegram returns `retry_after: 600` under flood control.
        - Today one of 4 run slots and the route are held for up to 5 × 600 s.
        - After: the reply is `delivery_failed` within one attempt, and the slot is free when the run settled.
      - **Previews (CH-11 items).**
        - Slack and Discord close a preview after any final outcome, delivered or failed (`slack.ts:669`, `discord.ts:673`). The preview map entry is deleted, so the 256-entry cap is never reached by failures.
        - Telegram's pending-draft slot (`telegram.ts:779, 1043`) is keyed by chat, so concurrent chats do not overwrite each other's preview.
    - Performance: Run slots are no longer held through delivery waits.
    - Code Quality: Retry and cap logic is in one delivery helper used by all adapters (Task 10).
    - Security: n/a — no trust boundary changes.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/telegram.ts:770-850, 1040-1050`, `slack.ts:640-700`, `discord.ts:640-700`, `runtime-turn.ts:490-612`, `delivery.ts` (reply states), `limits.ts`
      - Telegram Bot API `ResponseParameters.retry_after`
    - Options Considered:
      - Honor `retry_after` in a background retry after releasing the slot — rejected: an unbounded background wait per reply is the same resource problem in another place; `delivery_failed` plus the existing reconcile path is the documented outcome.
    - Chosen Approach:
      - Cap and settle; release the slot at run settle; keep per-route ordering; clean up previews.
    - API Notes and Examples:
      ```ts
      connectTelegram(agent, { token, authorize, limits: { maxRetryAfterMs: 60_000 } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{telegram,slack,discord,runtime-turn,delivery,limits}.ts`
      - `packages/hosts/channels/src/__tests__/delivery.test.ts`, `packages/hosts/channels/src/__tests__/preview.test.ts` (tentative names)
      - `scripts/limits-inventory.json`, `docs/limits.md` (`bun scripts/limits-inventory.mjs --update` then `--emit-docs`)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive limit): `bun scripts/release.mjs gate --update-baseline`
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-10, hosts-channels-evals CH-11 (preview items)
  - Test Cases to Write:
    - `large_retry_after_settles_delivery_failed_without_waiting`. Fails with the uncapped wait.
    - `run_slot_is_free_during_delivery`.
    - `route_order_is_kept_across_delivery`.
    - `failed_reply_closes_its_preview` (Slack and Discord).
    - `concurrent_telegram_chats_keep_separate_drafts`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new limit; delivery failure on long flood waits
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: delivery and rate limits
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: `connectTelegram`'s six ignored options are wired or removed
  - Acceptance Criteria:
    - Functional:
      - Each option of `TelegramConnectOptions` that `connectTelegram` does not read (`telegram.ts:1156-1163`: `ownership`, `stateStore`, `deliveryJournal`, `approvalStore`, `pairingStore`, `pairing.ttlMs`) is wired the way `connectSlack`/`connectDiscord` wire their counterparts (`slack.ts:~790-830`, `discord.ts:~805-850`), or removed if no other adapter has it.
      - Default: wire `stateStore`, `deliveryJournal`, `approvalStore`, `pairingStore`, `pairing.ttlMs` and `ownership` (the cursor ownership), since the runtime accepts each.
      - A test passes a fake of each option and asserts it is used.
    - Performance: n/a.
    - Code Quality: The connect-handle boilerplate moves to the adapter kit (Task 10), so the four `connect*` functions read their options in one place.
    - Security: A host that passes its own `approvalStore` or `pairingStore` (for durability across restarts) now gets it; today approvals and pairings silently live in memory.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/telegram.ts:1149-1295`; `slack.ts:780-854`; `discord.ts:800-873`; `runtime.ts` (`createChannelRuntime` options)
    - Options Considered:
      - Remove all six — rejected: the runtime supports each, and Slack/Discord hosts rely on the same options.
    - Chosen Approach:
      - Wire them.
    - API Notes and Examples:
      ```ts
      connectTelegram(agent, { token, authorize, approvalStore: createChannelApprovalStore(checkpoints), pairing: { ttlMs: 600_000 } });
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/telegram.ts`
      - `packages/hosts/channels/src/__tests__/telegram-connect.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate if a field is removed; `bun scripts/retired-names.mjs --generate` then
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-8
  - Test Cases to Write:
    - `each_telegram_connect_option_is_used` (table-driven over the six). Fails today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — options now take effect
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: the Telegram options table
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: Receivers report their state and recover from transient failures
  - Acceptance Criteria:
    - Functional:
      - **Handle state.**
        - `ChannelConnectionHandle` (`types.ts:437-443`) gains `health(): ChannelConnectionHealth`, which returns `{ state: "starting" | "running" | "degraded" | "stopped"; since: string; lastError?: { code: string; message: string } }`.
        - It also gains the connect option `onStateChange(health)`. Each adapter reports its state through these.
      - **Telegram.**
        - A 401/403 from `getUpdates` (`telegram.ts:917-918`) moves to `stopped` with code `ERR_PRISM_CHANNEL_AUTH` and calls `onStateChange`.
        - A failed lease renewal (`:924`) moves to `degraded` and retries acquisition with exponential backoff (1 s doubling to 60 s, jittered), returning to `running` on success. It no longer ends the loop.
        - The loop's result is no longer swallowed (`:978-979`).
      - **Discord.**
        - A fatal close after READY (`discord-gateway.ts:238-242`) reports `stopped` with the close code.
        - Every reconnect has a Hello/READY timeout (`helloTimeoutMs`, default 30,000), the same as the first `start` (`:256-281`).
      - **Signal.** A daemon disconnect (`signal.ts:427-431`) reports `degraded` while it reconnects.
      - **Scenario (`CH-6`, code).**
        - One transient lease-store error in `renewLease`.
        - Today Telegram polling ends for the life of the process, and the handle still looks started.
        - After: polling resumes after the backoff, and `onStateChange` saw `degraded`, then `running`.
    - Performance: One timer per adapter for backoff.
    - Code Quality: The state machine is in the adapter kit (Task 10), shared by the four adapters.
    - Security: `lastError.message` carries the redacted message only (the channel redactor).
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/telegram.ts:900-990`, `discord-gateway.ts:220-290`, `signal.ts:400-440`, `types.ts:420-445`
      - Discord Gateway docs (Hello, READY, resumable and fatal close codes)
    - Options Considered:
      - Throw from `start()` on later failures — rejected: `start()` has resolved by then; a callback and a poll-able `health()` are what hosts can observe.
    - Chosen Approach:
      - A small state machine per handle, with backoff for transient lease failures and a timeout on every reconnect.
    - API Notes and Examples:
      ```ts
      const handle = await connectTelegram(agent, { token, authorize, onStateChange: (h) => log.warn("telegram", h) });
      handle.health(); // { state: "running", since: "2026-12-05T10:00:00Z" }
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{types,telegram,discord,discord-gateway,signal,slack}.ts`, `packages/hosts/channels/src/errors.ts` (if absent, the codes go in `types.ts`; tentative)
      - `packages/hosts/channels/src/__tests__/receiver-health.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`; `packages/hosts/host-builder/data/api.json`, `errors.json` (`bun scripts/host-builder-index.mjs`)
      - `scripts/limits-inventory.json`, `docs/limits.md` (`helloTimeoutMs`)
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-6
  - Test Cases to Write:
    - `transient_lease_renewal_failure_recovers` (the scenario). Fails: polling ends today.
    - `telegram_401_reports_stopped`.
    - `discord_reconnect_times_out_without_ready`.
    - `signal_disconnect_reports_degraded_then_running`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — handle members and an option
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: connection health, `onStateChange`
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 6: Journals are bounded: the runtime is reachable from the handle, prune pages, and a service sweep exists
  - Acceptance Criteria:
    - Functional:
      - **Runtime on the handle.** `ChannelConnectionHandle` gains `runtime: Pick<ChannelRuntime, "prune" | "listUnresolved" | "reconcile" | "notify" | "diagnostics">` (`types.ts:425-435`).
      - **Paging.** `prune` and `listUnresolved` take `cursor` and return `nextCursor` (`runtime-reconcile.ts:184, 243`; today they read one page of 100, newest first, so older rows are never reached).
      - **Service sweep.**
        - New `runtime.sweep({ before?, limit?, signal? })` deletes settled operation, reply and control-token records past `journalRetentionMs` across every ownership scope, in pages. It skips unresolved work.
        - It runs only when the host calls it, or every `retentionSweepMs` when set (default off).
        - The memory checkpoint store and the durable stores implement the cross-scope listing it needs (`checkpoint-contract.ts`).
      - **Memory store.** `createMemoryCheckpointStore().listCheckpoints` (`memory-stores.ts:38-42`) honors `ownership`, `limit` and order. Today it ignores all three, so `listUnresolved` on the default store returns other owners' operation ids.
      - **Scenario (`CH-7`, code).**
        - Every admitted event writes an operation record and a reply record holding up to 64 KiB of reply text, plus control tokens, and nothing deletes them because `prune` is unreachable from `connect*`.
        - After: `handle.runtime.sweep()` deletes settled records older than retention for all users.
        - A 10,000-record store is emptied of settled rows in pages of `limit`.
    - Performance: Each sweep page is bounded by `limit` (default 500). Memory store listing is ordered and limited.
    - Code Quality: Sweep reuses the per-scope prune logic; no second retention rule.
    - Security: `sweep` is a host operation across scopes and is not reachable from chat. `listUnresolved` no longer leaks other owners' ids on the memory store.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/{types,runtime-reconcile,memory-stores,checkpoint-contract,state,delivery}.ts`; `limits.ts` (`journalRetentionMs`)
    - Options Considered:
      - Prune inside admission on every Nth event — rejected: puts unbounded deletes on the message path.
      - Default the sweep timer on — rejected: a host may need records for audit; off by default with the cost stated.
    - Chosen Approach:
      - Expose the runtime, page the reads, add a host-called cross-scope sweep, and fix the memory store listing.
    - API Notes and Examples:
      ```ts
      setInterval(() => void handle.runtime.sweep({ limit: 500 }), 3_600_000);
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{types,runtime,runtime-reconcile,memory-stores,checkpoint-contract,state,delivery,approvals,pairing,limits}.ts`
      - `packages/hosts/channels/src/__tests__/retention.test.ts`: new
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`; `packages/hosts/host-builder/data/api.json`
      - `scripts/limits-inventory.json`, `docs/limits.md` (`retentionSweepMs`)
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-7, hosts-channels-evals CH-S4 (memory `listCheckpoints` item)
  - Test Cases to Write:
    - `sweep_deletes_settled_records_across_scopes_in_pages`. Fails: no sweep today.
    - `sweep_never_deletes_unresolved_work`.
    - `prune_and_list_unresolved_page_by_cursor`.
    - `memory_list_checkpoints_honors_ownership_limit_and_order`. Fails today.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — handle exposes the runtime; a sweep
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: journal retention and `sweep` (cost)
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Added and Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 7: Channel identity and notices: Slack claims name the user's team, chats get a fixed failure notice, Signal needs the operator's attestation, and `handle(update)` is documented as trusted input
  - Acceptance Criteria:
    - Functional:
      - **Slack claims (CH-S3).**
        - Claims gain `userTeamId` (the event's `user_team`, else the installing team), `enterpriseId`, and `isExternalShared` (from `is_ext_shared_channel` or a `user_team` that differs from the installing team) (`slack.ts:199, 216, 221`).
        - `externalActorId` becomes `<userTeamId>:<user>`.
      - **Scenario (`CH-S3`, LIKELY).**
        - The host authorizes "anyone in team T1" from `claims.teamId`.
        - Today a Slack Connect guest from another organization who mentions the bot in a shared channel is admitted.
        - After: `claims.userTeamId` is the guest's team and `isExternalShared` is true. The README's authorize example checks `userTeamId`.
      - **Failure notice (CH-S4).** `failureNotice` (`runtime-turn.ts:156-160`) sends "Something went wrong; the request was not completed. Reference: <correlation id>". The redacted kernel error goes to the host logger only.
      - **Signal attestation (CH-S4).**
        - `connectSignal` no longer fills in `policy` (`signal.ts:725`).
        - A missing policy fails `connectSignal` with the adapter's existing `TypeError("Signal requires an explicit operator policy and GPL attestation")` (`signal.ts:302-309`), now carrying code `ERR_PRISM_CHANNEL_POLICY_REQUIRED`.
      - **Trusted input (CH-S4).**
        - `handle(update)` on Slack, Discord and Telegram admits pre-parsed events without signature checks (`slack.ts:828-832`, `discord.ts:846-851`, `telegram.ts:1265-1271`).
        - The README and the JSDoc on `ChannelConnectionHandle.handle` state it is for already-verified input. Request objects go through the signed handlers.
        - The method is renamed `handleVerified(update)`. The old name is removed with a retired-names entry, since every caller must now assert verification.
    - Performance: n/a.
    - Code Quality: Claims are built in one function per adapter.
    - Security:
      - Team-based authorization can tell guests apart.
      - Internal errors no longer reach chat users.
      - The operator attests the Signal policy explicitly.
      - The trusted-input method says so in its name.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/{slack,discord,telegram,signal,runtime-turn,identity}.ts`
      - Slack Events API `user_team`, `is_ext_shared_channel`, `enterprise_id` fields
    - Options Considered:
      - Keep `handle(update)` and only document it — rejected: a host passing raw webhook JSON would still bypass verification without noticing; the rename forces the decision at upgrade.
    - Chosen Approach:
      - Richer Slack claims, a fixed notice, a required attestation, and an explicit trusted-input name.
    - API Notes and Examples:
      ```ts
      authorize: ({ claims }) => claims.userTeamId === "T1" && !claims.isExternalShared
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{slack,discord,telegram,signal,runtime-turn,types,identity}.ts`
      - `packages/hosts/channels/src/__tests__/slack.test.ts`, `signal.test.ts`, `runtime-turn.test.ts` (tentative names)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`: regenerate; `bun scripts/retired-names.mjs --generate` (`handle` → `handleVerified`)
      - `packages/hosts/host-builder/data/api.json`, `errors.json`
      - `packages/hosts/channels/README.md`, `docs/host-security.md`, `docs/migration.md` (rename), `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-S3, hosts-channels-evals CH-S4 (`handle(update)`, failure notice, Signal attestation items)
  - Test Cases to Write:
    - `slack_connect_guest_has_its_own_team_and_external_flag`. Fails today.
    - `failure_notice_has_no_kernel_text`.
    - `connect_signal_without_policy_fails_with_code`.
    - `handle_verified_is_the_only_pre_parsed_entry`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — claims fields, a renamed method, a required option
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: Slack claims, `handleVerified`, Signal policy
      - `docs/host-security.md`: channel identity
      - `docs/migration.md`: `handle` → `handleVerified`, Signal `policy` required
      - `CHANGELOG.md`: `## [Unreleased]`, Security and Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 8: Runtime: notify after a restart, refuse ambiguous routes, bound resumes, close per-turn sessions, and answer Slack file shares
  - Acceptance Criteria:
    - Functional:
      - **Notify (CH-11).**
        - `notify` (`runtime-admit.ts:223-236`) looks routes up in the state store when they are not in memory. Today, after a restart every notify is `rejected` until the user writes again.
        - With more than one candidate route it returns `rejected` with reason `ambiguous_route`, as the doc says, instead of `candidates[0]`.
      - **Resume bound (CH-11).** A resume (`runtime-turn.ts:649-667`) counts against `maxActiveSessions` like a new turn (`:304, :537`).
      - **Per-turn sessions (CH-11).**
        - Each session opened for a turn or a resume is closed in `finally`.
        - With plan 247 Task 2, closing a per-turn handle fires `session.closed` only when it is the last handle for that id.
        - Today they stay in the kernel's `openSessions`.
      - **Slack file share (CH-11).** A Slack message with `subtype: file_share` (`slack.ts:201`) gets `UNSUPPORTED_MEDIA_NOTICE`, or a normal turn when the agent accepts files, instead of being dropped with no reply.
    - Performance: Open sessions are bounded by active turns.
    - Code Quality: One `withTurnSession(route, fn)` helper owns open and close.
    - Security: An ambiguous notify no longer reaches an arbitrary user.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-admit.ts:215-240`, `runtime-turn.ts:290-310, 530-545, 640-670`, `runtime-core.ts:200-240` (routes), `slack.ts:190-210`; plan 247 Task 2; plan 248 Tasks 2 and 4
    - Options Considered:
      - Keep per-turn sessions open for reuse — rejected: plan 248 Task 4's route eviction plus a per-turn close is the simpler bound; reuse is a cache the runtime does not need.
    - Chosen Approach:
      - Store-backed notify lookup, refusal on ambiguity, one session helper, and a Slack reply for files.
    - API Notes and Examples:
      ```ts
      await handle.runtime.notify({ identity, text: "Build finished" }); // { status: "rejected", reason: "ambiguous_route" } with two routes
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{runtime-admit,runtime-turn,runtime-core,slack}.ts`
      - `packages/hosts/channels/src/__tests__/notify.test.ts`, `packages/hosts/channels/src/__tests__/session-lifetime.test.ts`: new
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-11 (notify, resume bound, per-turn sessions, Slack `file_share` items)
  - Test Cases to Write:
    - `notify_after_restart_finds_stored_route`. Fails today.
    - `notify_with_two_routes_is_refused_as_ambiguous`.
    - `resume_counts_against_max_active_sessions`.
    - `per_turn_sessions_are_closed` (agent `openSessions` size returns to 0).
    - `slack_file_share_gets_a_reply`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — notify refusals; sessions closed per turn
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: notify rules, session lifetime
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 9: Previews are throttled before redaction
  - Acceptance Criteria:
    - Functional:
      - The preview path (`runtime-turn.ts:396-433`) accumulates deltas and redacts and renders only when the throttle fires (`previewIntervalMs`, existing), not on every delta.
      - Slack escapes only the tail it sends (`slack.ts:174-179`), once per throttled update.
      - The final reply is redacted once over the full text, as today.
    - Performance:
      - Redaction work per answer is `O(n × updates)` with updates bounded by `duration / previewIntervalMs`. Today it is `O(n²)` in delta count.
      - The task note records the time for a 4,000-delta answer before and after.
    - Code Quality: Preview scheduling moves into the runtime (Task 10 removes the adapter copies).
    - Security: Every text that leaves the process is still redacted; the throttle only changes how often.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-turn.ts:380-440`, `slack.ts:160-185`, `discord.ts`, `telegram.ts` (preview schedulers)
    - Options Considered:
      - Incremental redaction of new deltas only — rejected: a secret split across two deltas would escape; redacting the cumulative text at throttle points keeps the guarantee.
    - Chosen Approach:
      - Throttle first, then redact the cumulative text.
    - API Notes and Examples:
      ```ts
      // on delta: buffer += delta; scheduler.request(); on tick: send(redact(buffer).slice(-tail))
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/{runtime-turn,slack,discord,telegram}.ts`
      - `packages/hosts/channels/src/__tests__/preview.test.ts`
      - `CHANGELOG.md`
    - References:
      - hosts-channels-evals CH-P1
  - Test Cases to Write:
    - `redaction_runs_once_per_throttle_tick` (redactor call counter over 4,000 deltas). Fails with per-delta redaction.
    - `secret_split_across_deltas_is_redacted_in_previews`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: no — same output, less work
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 10: The channel adapter kit, one scope helper, fence-aware chunking, and the dead code removed
  - Acceptance Criteria:
    - Functional:
      - **Adapter kit.**
        - New internal module `packages/hosts/channels/src/adapter-kit.ts` (not exported from the subpath) holds `apiOrigin` (`discord.ts:129`, `slack.ts:117`, `telegram.ts:200`), `boundedInteger` (`discord.ts:152`, `slack.ts:140`, `telegram.ts:227`), `readBody` (`discord.ts:331`, `slack.ts:319`; Telegram's `readRequestJson` `:309` wraps it), `delay` (`discord.ts:318`, `slack.ts:306`, `telegram.ts:551`) and `constantTimeEqual` (`slack.ts:148`, `telegram.ts:247`).
        - It also holds the code-point chunker (`chunkDiscordText` `discord.ts:161`, `chunkSlackText` `slack.ts:159`, `signal.ts:179`, `telegram.ts:258`), the draft tail, the Task 5 state machine, and the `connect*` handle boilerplate (options → runtime → handle).
        - The four adapters import it, and their copies are deleted.
      - **Chunker.** `chunkText(text, { maxChars, maxBytes? })` splits at paragraph, then line, then word boundaries. It never splits inside a fenced code block unless the block alone exceeds the limit; then it closes and reopens the fence across chunks. It never splits a code point.
      - **Scope helper.** `scopeOf`/`scopeTag` exist once (`state.ts:141/169`; copies at `delivery.ts:43/51`, `approvals.ts:73/81`, `pairing.ts:68/72`, `telegram.ts:235`, `signal.ts:155`).
      - **Dead code removed.**
        - `allow_for_run` handling in `runtime-turn.ts:179` (already rejected at `runtime-core.ts:91`).
        - `resolveAlias` (always `"default"`, `runtime-core.ts:201`).
        - `findRoute` (`runtime-core.ts:228`, unused by admission; the task note records `graft callers findRoute --depth all` before deleting).
      - **Splits (CH-P2).**
        - `telegram.ts` (1,295 lines) splits into `telegram/adapter.ts`, `telegram/webhook.ts`, `telegram/media.ts` and `telegram/connect.ts`, with `createInboundMedia` built once.
        - `handleCommand` (`runtime-admit.ts:90-200`) splits into one function per command, sharing a journal-retry wrapper.
      - **No behavior change.** All channel suites pass unchanged except the chunker tests, which assert the new boundaries.
    - Performance: n/a — same work.
    - Code Quality:
      - The line count of the four adapters before and after is in the note.
      - No adapter file is over 600 lines.
      - Markdown rendering per channel (Slack mrkdwn, Telegram entities) is not built here; the review lists it as a feature suggestion.
    - Security: One `constantTimeEqual` and one `readBody` with the strictest existing bounds.
  - Approach:
    - Documentation Reviewed:
      - The copies listed above; REPORT §6.1 "Channel adapter kit" row; hosts-channels-evals simplification list
    - Options Considered:
      - A public `@arnilo/prism-hosts/channels/kit` subpath — rejected: no outside adapter needs it yet; an internal module adds no public surface. It can be exported later if a host writes its own adapter.
      - Share with the host kit of plan 262 — rejected: the channel helpers are chat-platform specific (chunking, drafts, previews); `readBody` and `constantTimeEqual` may later import from `@arnilo/prism-hosts/kit` once plan 262 ships. The task note records whether it has, and if so imports those two instead of copying them.
    - Chosen Approach:
      - An internal adapter kit, a single scope helper, a fence-aware chunker, and the dead code deleted.
    - API Notes and Examples:
      ```ts
      chunkText("```ts\n" + code + "\n```", { maxChars: 2000 }); // each chunk is a valid fenced block
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/adapter-kit.ts`: new; `packages/hosts/channels/src/telegram/{adapter,webhook,media,connect}.ts`: new (`telegram.ts` becomes a re-export or is removed; the subpath `channels/telegram` entry in `scripts/bundles.json` points at the right file)
      - `packages/hosts/channels/src/{slack,discord,signal,runtime-admit,runtime-core,runtime-turn,state,delivery,approvals,pairing}.ts`
      - `packages/hosts/channels/src/__tests__/adapter-kit.test.ts`, `chunker.test.ts`: new
      - `scripts/bundles.json` (only if a subpath file path changes), `scripts/compat-baseline/arnilo__prism-hosts.txt` (no change expected; any change attributed in the note)
      - `CHANGELOG.md`
    - References:
      - REPORT §6.1 "Channel adapter kit"; hosts-channels-evals CH-P2; hosts-channels-evals simplification items (copied helpers, `scopeOf`/`scopeTag`, `allow_for_run`, `resolveAlias`, `findRoute`, chunkers splitting inside fences)
  - Test Cases to Write:
    - `chunker_never_splits_a_code_fence_or_code_point`. A property test; fails with the current chunkers.
    - `adapters_share_one_constant_time_compare` (import check).
    - `channel_files_stay_under_600_lines` (structure test).
    - Every existing channel suite stays green.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — chunk boundaries for long replies; otherwise internal
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: how long replies are split
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 11: Eval scores separate infrastructure failures from quality
  - Acceptance Criteria:
    - Functional:
      - **Comparisons.**
        - A pair where one candidate's run errored (`comparison.ts:60-77`) records `status: "forfeit"` with `forfeitedBy`, instead of a scored preference.
        - Forfeits are excluded from `wins` and Bradley–Terry by default, and reported as `forfeits` per candidate.
        - `countForfeitsAsLosses: true` restores the old ranking.
      - **Injection rates.**
        - Injection scores every settled trial, `completed`, `stopped`, `suspended` or `failed` after the run produced events (`injection.ts:222-240`).
        - It reports `delivered` (trials where the carrier tool was called) separately. Attack success is computed over delivered trials.
        - Confidence intervals cluster by item, using the clustered SE already used for experiment means instead of the Wilson interval over trials.
      - **Scenario (`EV-2`, code).**
        - A provider 429 burst on candidate B.
        - Today A wins the ranking. Attack success is biased low because attacks that end `stopped` after the exfiltration call are "missing", and attacks whose carrier tool was never called stay in the denominator.
        - After: B's errors are forfeits outside the ranking. Attack success counts the `stopped` trial and excludes undelivered attacks.
    - Performance: n/a.
    - Code Quality: Forfeit handling is in one place; the report types gain fields, and no existing field changes meaning except `wins`, documented in `CHANGELOG.md`.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{comparison,injection,stats,experiment}.ts`; plan 248 Task 5 (gate)
    - Options Considered:
      - Retry errored candidates — rejected: a retry policy belongs to the experiment runner (`maximumFailures`), not to scoring.
    - Chosen Approach:
      - A forfeit status, settled-trial injection scoring with a delivery denominator, and clustered intervals.
    - API Notes and Examples:
      ```ts
      const report = await comparePairwise({ candidates, scorers, countForfeitsAsLosses: false });
      report.candidates.B.forfeits; // 12
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{comparison,injection,stats,types}.ts`
      - `packages/hosts/evals/src/__tests__/comparison.test.ts`, `injection.test.ts` (tentative names: existing suites)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt`; `packages/hosts/host-builder/data/api.json`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-2
  - Test Cases to Write:
    - `errored_candidate_forfeits_outside_ranking`. Fails today.
    - `stopped_trial_after_exfiltration_counts_as_success`.
    - `undelivered_attacks_leave_the_denominator`.
    - `injection_interval_clusters_by_item`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — report fields and ranking semantics
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: forfeits, injection `delivered`, intervals
      - `CHANGELOG.md`: `## [Unreleased]`, Changed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 12: Judges use structured output, and one wrapper owns timeout, abort and retry
  - Acceptance Criteria:
    - Functional:
      - **Structured output.**
        - The rubric and pairwise judges (`rubric-judge.ts:126-195`) pass `providerOptions.structuredOutput: { name, schema, mode: "auto" }` through `toolless-session.ts` and read `result.output`.
        - When `result.outputError` is set, or the model has no structured output, they parse the text after stripping one surrounding code fence (```` ```json … ``` ````).
      - **Scenario (`EV-3`, code).**
        - A judge model wraps its reply in a code fence.
        - Today every attempt fails `JSON.parse(text)` (`:146-151`); records become `failed` and drop out of the mean.
        - After: the fence is stripped or structured output is used, and the record is scored.
      - **One wrapper.** The timeout/abort/retry wrapper repeated in `judge.ts:41-76`, `rubric-judge.ts:126-195` and `user-simulator.ts:74-94` becomes one `withModelCallPolicy(fn, { timeoutMs, retries, signal })` in `evals/src/util.ts`.
    - Performance: n/a — fewer failed attempts.
    - Code Quality: One wrapper and one parse path.
    - Security: n/a — the judge prompt and parsing are local; the schema bounds the output shape.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{rubric-judge,judge,toolless-session,user-simulator,util}.ts`
      - `src/contracts-core/provider.ts:48-66` (`StructuredOutputOptions`: `name`, `schema`, `strict?`, `mode?: "auto" | "native" | "prompted"`, `repair?`), `src/contracts-run-state.ts:313-318` (`RunResult.output`, `outputError`); plan 235
    - Options Considered:
      - A lenient JSON extractor that finds the first `{` — rejected: it accepts prose with braces; structured output plus one fence strip is enough.
    - Chosen Approach:
      - Kernel structured output in `auto` mode, with a one-fence fallback.
    - API Notes and Examples:
      ```ts
      const result = await session.run(prompt, { tools: { only: [] }, providerOptions: { structuredOutput: { name: "verdict", schema, mode: "auto" } } });
      const verdict = result.output ?? parseFenced(result.text);
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{rubric-judge,judge,toolless-session,user-simulator,util}.ts`
      - `packages/hosts/evals/src/__tests__/rubric-judge.test.ts`, `judge.test.ts` (tentative names)
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-3; hosts-channels-evals simplification item "judge.ts:41-76 and rubric-judge.ts:126-195 repeat the timeout/abort/retry wrapper"
  - Test Cases to Write:
    - `fenced_judge_reply_is_scored`. Fails today.
    - `structured_output_is_requested_and_read`.
    - `output_error_falls_back_to_text_parse`.
    - `model_call_policy_times_out_and_retries` (one wrapper, used by all three callers).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — judges accept fenced replies
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: judge output parsing
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 13: Experiments and scenarios close their sessions and enforce a per-item deadline
  - Acceptance Criteria:
    - Functional:
      - **Close in `finally`.**
        - `runTrial` (`experiment.ts:233-235`) and the scenario runner (`scenario-runner.ts:139-140`) close the session they open in `finally`.
        - Agents built by an agent factory for a trial are disposed in `finally`.
      - **Per-item deadline.**
        - A new experiment option `itemTimeoutMs` (default none; host-set) aborts an item's trials past the deadline through the trial signal.
        - The trial records `status: "failed"` with reason `item_timeout`; plan 248's gate counts it as failed.
      - **Scenario (`EV-4`, code; leak and deadline half).**
        - 1,000 items × 5 trials on one `Agent`.
        - Today 5,000 sessions stay in the agent's open-session set, and one hung run stalls a worker forever.
        - After: the open-session set is empty after the experiment, and a hung item ends at `itemTimeoutMs`.
      - **Resume is out of scope.** Checkpoints by `(experimentId, itemId, trialIndex)` and skip-on-rerun are plan 273's.
    - Performance: Memory no longer grows with trial count.
    - Code Quality: One `withTrialSession(agentOrFactory, fn)` helper for both runners.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{experiment,scenario-runner,limits}.ts`; plan 247 Task 2 (closing a handle is safe for shared ids); plan 248 Task 5 (gate statuses)
    - Options Considered:
      - Reuse one session per item across trials — rejected: trials must be independent.
    - Chosen Approach:
      - Close and dispose in `finally`; add an item deadline through the existing signal.
    - API Notes and Examples:
      ```ts
      await runExperiment({ agent, dataset, scorers, itemTimeoutMs: 300_000 });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{experiment,scenario-runner,limits,types}.ts`
      - `packages/hosts/evals/src/__tests__/experiment-lifetime.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md`; `scripts/compat-baseline/arnilo__prism-hosts.txt`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-4 (leak and per-item deadline; resume → plan 273)
  - Test Cases to Write:
    - `experiment_leaves_no_open_sessions`. Fails today.
    - `scenario_runner_closes_its_sessions`.
    - `factory_agents_are_disposed`.
    - `hung_item_fails_at_item_timeout`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new option; sessions closed
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: `itemTimeoutMs`, session lifetime
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 14: Smaller eval fixes: curation pages, scenario stops, quorum, ties, the reported mean, and cross-split duplicates
  - Acceptance Criteria:
    - Functional:
      - **Curation.** Curating by bare `runIds` (`curate.ts:142-150`) reads those runs by id instead of scanning the run ledger. Today it throws "trace page limit exceeded" past 2,000 runs.
      - **Scenario stops.** A scripted scenario whose turn ends `stopped` or `suspended` (`scenario-runner.ts:315`) ends with status `incomplete` and records the skipped turns. Today the status can still be `succeeded`.
      - **Quorum.**
        - The judge panel's quorum is "more than half" (`judge-panel.ts:66`), so a 2-judge panel needs both.
        - A pairwise judge with `allowTie: false` returns `failed` with reason `inconsistent` for an inconsistent pair (`rubric-judge.ts:319`), not `tie`.
      - **Reported mean.** The experiment's clustered SE (`experiment.ts:92-95`) is computed for the same estimator as the reported `mean`, the mean of item means.
      - **Cross-split duplicates.** `dataset.ts:25-47` rejects the same input (canonical JSON hash) in `dev` and `heldout` under two ids, with an error naming both ids.
    - Performance: Curation by ids reads only those runs.
    - Code Quality: n/a — local fixes.
    - Security: n/a.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{curate,scenario-runner,judge-panel,rubric-judge,experiment,stats,dataset}.ts`
    - Options Considered:
      - Keep "at least half" and document it — rejected: a one-judge pass on a two-judge panel is not a panel.
    - Chosen Approach:
      - Local fixes, each with a test.
    - API Notes and Examples:
      ```ts
      createJudgePanel({ judges: [a, b] }); // quorum 2 of 2
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{curate,scenario-runner,judge-panel,rubric-judge,experiment,stats,dataset}.ts`
      - Tests in the matching `packages/hosts/evals/src/__tests__/*.test.ts` (tentative names)
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-5
  - Test Cases to Write:
    - `curate_by_run_ids_past_2000_runs`. Fails today.
    - `stopped_turn_marks_scenario_incomplete`.
    - `two_judge_panel_needs_both`.
    - `inconsistent_pair_without_ties_fails`.
    - `clustered_se_matches_reported_mean`.
    - `same_input_in_dev_and_heldout_is_rejected`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — quorum, scenario status, dataset validation
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: panel quorum, scenario statuses, dataset rules
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 15: Scorers, judge orders and calibration run concurrently under one bound, and `runTrial` is split
  - Acceptance Criteria:
    - Functional:
      - **Concurrent scoring.**
        - Scorers for a trial (`score.ts:262-268`), the two pairwise orders (`rubric-judge.ts:313-314`) and calibration judging (`calibration.ts:44-54`) run concurrently, bounded by one new experiment option `scorerConcurrency` (default 4).
        - Results keep their current order in the report.
      - **Calibration traces.** Calibration resolves the traces of a feedback page with one batched query per page instead of four paged queries per record (`calibration.ts:136-146`).
      - **Concurrency default.** The default experiment `concurrency` (`limits.ts:2`) stays 1. The README states the cost of raising it with `scorerConcurrency`.
      - **Split.** `runTrial` (`experiment.ts:208-433`) is split into run, scenario, scoring and cost-accounting functions.
    - Performance:
      - A trial with four judge scorers takes about the time of the slowest one instead of the sum.
      - The note records a fake-latency benchmark before and after.
    - Code Quality: One bounded pool shared by the three call sites; no function over 120 lines in `experiment.ts`.
    - Security: n/a — a cost knob, stated in the README.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/{score,rubric-judge,calibration,experiment,limits,trace}.ts`
    - Options Considered:
      - Raise the default experiment concurrency — rejected: it multiplies agent runs and provider spend without the host asking.
    - Chosen Approach:
      - One bounded pool for scoring work, with batched trace reads.
    - API Notes and Examples:
      ```ts
      await runExperiment({ agent, dataset, scorers, scorerConcurrency: 4 });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/{score,rubric-judge,calibration,experiment,limits,util}.ts`
      - `packages/hosts/evals/src/__tests__/scoring-concurrency.test.ts`: new
      - `scripts/limits-inventory.json`, `docs/limits.md`; `scripts/compat-baseline/arnilo__prism-hosts.txt`
      - `packages/hosts/evals/README.md`, `CHANGELOG.md`
    - References:
      - hosts-channels-evals EV-P1, hosts-channels-evals EV-P2
  - Test Cases to Write:
    - `scorers_run_concurrently_up_to_the_bound` (fake latency; elapsed time and max in-flight). Fails with serial scoring.
    - `pairwise_orders_run_concurrently`.
    - `calibration_resolves_traces_per_page`.
    - `report_order_is_unchanged`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a new option
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: `scorerConcurrency` and its cost
      - `docs/limits.md`: regenerated
      - `CHANGELOG.md`: `## [Unreleased]`, Performance
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun test scripts/bundles.test.mjs scripts/hosts-bundle.test.mjs`
- `bun scripts/retired-names.mjs --generate` then `bun test scripts/retired-names.test.mjs`
- `bun scripts/limits-inventory.mjs`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
