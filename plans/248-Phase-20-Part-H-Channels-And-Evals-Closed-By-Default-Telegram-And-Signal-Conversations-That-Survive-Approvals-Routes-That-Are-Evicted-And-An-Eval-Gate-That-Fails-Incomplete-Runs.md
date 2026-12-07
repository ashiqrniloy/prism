# Phase 20 Part H — channels and evals: closed-by-default Telegram and Signal, conversations that survive approvals, routes that are evicted, and an eval gate that fails incomplete runs

## Objectives

- Close the open defaults. Without `authorize`, the channel runtime gives every sender a `verified: true` identity (`packages/hosts/channels/src/runtime-core.ts:156-170`), and `connectTelegram`/`connectSignal` pass `authorize` through as optional (`telegram.ts:1164, 1209-1218`; `signal.ts:712-714, 740-747`), while Slack and Discord force a deny (`slack.ts:813`, `discord.ts:831`). Without `webhookSecret`, `connectTelegram`'s `handle(Request)` admits `await update.json()` with no signature and no size cap (`telegram.ts:1256-1263`). The README shows exactly this setup (`packages/hosts/channels/README.md:74-86`) under a "Deny by default" claim (`README.md:11`).
- Stop a conversation from failing every turn after an approval or a `/cancel` of a suspended run. The binding's `leafId` is only updated from a non-suspended `session.run` result (`runtime-turn.ts:567`); the resume path never updates it (`:266-388`), and the next turn opens `agent.session({ id, leafId })` at the stale leaf (`:537-541`), which fails the kernel's tip check. The stale leaf is persisted in the binding record (`runtime-core.ts:356-366`), so a restart does not help.
- Stop a turn with previews on from hanging when `session.run` rejects before emitting (`runtime-turn.ts:469-488`).
- Stop routes from filling the 1,000-route map for good (`runtime-core.ts:205-225`; no `routes.delete` in the package).
- Make `assertEvaluationThreshold` fail on failed and aborted experiments (`packages/hosts/evals/src/threshold.ts:15-103` never reads `report.status` or item errors).

## Expected Outcome

- `connectTelegram` and `connectSignal` without an `authorize` function fail at connect with `ChannelAuthorizeRequiredError` (`ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`). `createChannelRuntime` without `authorize` denies every sender with the new denial reason `no_authorizer`. A Telegram `handle(Request)` without `webhookSecret` answers `401` and reads no body. The README's "deny by default" sentence is then true, and its Telegram and Signal examples pass `authorize` (and `webhookSecret` for the webhook).
- After every channel run — completed, failed, suspended, resumed (allow or deny) or cancelled — the binding holds the session's current leaf. A turn that hits a tip conflict at its first append adopts the store's current leaf and retries once, which also heals bindings already persisted with a stale leaf by 0.14.x.
- A preview turn whose run rejects before its first event settles as failed, sends the failure notice, and frees its slot; `drain()` settles.
- Idle routes whose state can be rebuilt are evicted least-recently-used when the map is full; `capacity` is answered only when every route is busy or not rebuildable. The 1,001st Slack mention is admitted.
- `assertEvaluationThreshold` fails unless the experiment's `status` is `succeeded` (opt-out `allowIncomplete: true`), fails when more items than `maximumFailedItems` (default 0) have no run result, and supports `minimumScoredItems`. `runExperiment`'s aggregate reports `failedItemCount`.

This plan implements roadmap **Phase 20 Part H** (entry written by plan 241 Task 2). Ships in 0.15.0. It changes two host libraries (`@arnilo/prism-hosts/channels`, `@arnilo/prism-hosts/evals`) and adds no kernel contract, hook, slot, primitive, `PackageAPI` member or manifest field, and creates or moves no package, so **there is no phase review task**. Task 1 changes a default (open → closed) and is listed first because it is the security fix. The remaining channel and evals findings (`hosts-channels-evals CH-4` to `CH-11`, `CH-S2` to `CH-S4`, `EV-2` to `EV-5`, `CH-P1`, `EV-P1`, the channel adapter kit) are plan 263's, released after 0.15.0; ownership end to end is plan 254's. No version bump or publish; plan 252 holds the 0.15.0 release. Cost knobs: none added; Task 2's single retry adds at most one extra store append attempt (no model call) per turn that hits a stale leaf. The probes named below lived in a git-ignored folder, so each task restates its scenario.

## Tasks

- [ ] Task 1: Telegram and Signal are closed by default, and an unsigned Telegram webhook is refused
  - Acceptance Criteria:
    - Functional:
      - `connectTelegram` and `connectSignal` throw `ChannelAuthorizeRequiredError` (code `ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`, message naming the connect function and the `authorize` option) when `options.authorize` is not a function, before any token resolution, network call or lease.
      - `createChannelRuntime` without `authorize` denies every inbound event with reason `no_authorizer` (new member of `ChannelDenialReason`, `types.ts:11-21`) and counts it in `diagnostics().denied`. The fabricated `verified: true` identity (`runtime-core.ts:156-170`) is deleted.
      - `connectTelegram(...).handle(request: Request)` with no `webhookSecret` returns `new Response(null, { status: 401 })` without reading the body. With `webhookSecret`, the existing signed handler runs (`createTelegramWebhookHandler`, constant-time secret compare, bounded body). The unsigned `update.json()` branch (`telegram.ts:1258-1263`) is deleted.
      - Slack and Discord keep their current deny-by-default (`() => false`); their behavior does not change in this task.
      - `README.md:11` "Deny by default" stays and becomes true; the Telegram and Signal usage examples (`README.md:65-110`) pass an `authorize` that checks the sender and a `webhookSecret: "env:TELEGRAM_WEBHOOK_SECRET"` for the webhook mount, and a sentence states the two refusals and the error code.
      - Every caller that relied on the open default is updated in this task: `packages/hosts/channels/src/__tests__/connect.test.ts` (11 `connect*` calls), `host-ui.test.ts` where needed. `apps/prism-agent/src/scenarios/headless-approval.ts:60-77` and `examples/headless-host.ts:55-70` already pass `authorize`; `examples/telegram-agent.ts` and `examples/signal-agent.ts` take options from their caller and only gain a comment that `authorize` is required.
    - Performance: n/a — one type check at connect; the 401 path reads no body.
    - Code Quality: One error class in `secret-ref.ts`'s style (a stable `code`, exported from `./channels`), no alias for the old behavior and no "allow all" helper.
    - Security: The default moves from admit-all to refuse. A forged webhook POST without the Telegram secret header can no longer impersonate a user id, with or without `authorize`. The error and the denial carry no message text or transport payload.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-core.ts:63-71` (`denial`), `:130-171` (`authorizeEvent` and the open fallback)
      - `packages/hosts/channels/src/telegram.ts:1149-1176` (`TelegramConnectOptions`), `:1179-1295` (`connectTelegram`: the webhook handler is built only when `webhookSecret` is set, `:1220-1236`; the unsigned branch `:1256-1263`)
      - `packages/hosts/channels/src/signal.ts:700-782` (`connectSignal`)
      - `packages/hosts/channels/src/slack.ts:813`, `packages/hosts/channels/src/discord.ts:831` (`() => false` default)
      - `packages/hosts/channels/src/secret-ref.ts:4-12` (`ChannelTokenLiteralError`, the error-code pattern)
      - `packages/hosts/channels/README.md:1-110`; `scripts/compat-baseline/arnilo__prism-hosts.txt:243` (`ChannelDenialReason`)
      - Probe `p4-routes.ts` second block (review of 2026-12-05): `connectTelegram(agent, { token: "env:TG_TOKEN", fetch })` as in the README, then `bot.handle(new Request(..., { method: "POST", body: JSON.stringify({ update_id: 1, message: { chat: { id: 999, type: "private" }, from: { id: 999 }, text: "run something" } }) }))` → `204`; the agent ran and a `sendMessage` to chat 999 went out.
    - Options Considered:
      - Deny silently in `connectTelegram`/`connectSignal`, as Slack and Discord do — rejected: a bot that silently refuses everyone after an upgrade is hard to diagnose; a connect-time error names the fix. The runtime still denies (`no_authorizer`) for direct `createChannelRuntime` users, whose runtime cannot throw per event.
      - Make `authorize` a required property in the TypeScript types — rejected as the only guard: JavaScript callers and `as` casts bypass it. The runtime check is the control; the types may also mark it required (tentative, decided in the task by the baseline diff it causes).
      - Accept unsigned webhooks when `authorize` is set — rejected: without the secret, anyone who can reach the URL can forge any user id, which `authorize` then trusts.
    - Chosen Approach:
      - Fail at connect for Telegram and Signal, deny in the runtime, refuse unsigned webhook requests, and correct the README.
    - API Notes and Examples:
      ```ts
      const bot = await connectTelegram(agent, {
        token: "env:TELEGRAM_BOT_TOKEN",
        webhookSecret: "env:TELEGRAM_WEBHOOK_SECRET",
        authorize: ({ externalActorId }) => (allowed.has(externalActorId) ? { identity: identityFor(externalActorId), grantRevision: "1" } : false),
      });
      await connectSignal(agent, { account: "env:SIGNAL_ACCOUNT", socketPath }); // throws ChannelAuthorizeRequiredError
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/secret-ref.ts` (or a new `errors.ts` if the class does not fit there; tentative), `packages/hosts/channels/src/index.ts` (export), `packages/hosts/channels/src/types.ts` (`no_authorizer`)
      - `packages/hosts/channels/src/runtime-core.ts`, `packages/hosts/channels/src/telegram.ts`, `packages/hosts/channels/src/signal.ts`
      - `packages/hosts/channels/src/__tests__/connect.test.ts`, `packages/hosts/channels/src/__tests__/telegram.test.ts`, `packages/hosts/channels/src/__tests__/signal.test.ts`, `packages/hosts/channels/src/__tests__/runtime.test.ts`, `packages/hosts/channels/src/__tests__/host-ui.test.ts`
      - `examples/telegram-agent.ts`, `examples/signal-agent.ts` (comment only)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (new error class and code constant, `ChannelDenialReason` member): `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `packages/hosts/host-builder/data/api.json`, `packages/hosts/host-builder/data/errors.json` (regenerated by `bun scripts/host-builder-index.mjs`)
      - `packages/hosts/channels/README.md`, `CHANGELOG.md`
    - References:
      - `hosts-channels-evals CH-S1`; REPORT §3.8 "Fail-open defaults"; probe `p4-routes.ts` (Telegram block)
  - Test Cases to Write:
    - `unsigned_telegram_webhook_is_refused` (the probe): the forged POST gets `401`, no `sendMessage` call, no turn. Fails on the old unsigned branch.
    - `connect_telegram_without_authorize_throws` and `connect_signal_without_authorize_throws`: `ChannelAuthorizeRequiredError`, code `ERR_PRISM_CHANNEL_AUTHORIZE_REQUIRED`, no `fetch` call made.
    - `runtime_without_authorize_denies_every_sender`: `admit` → `{ status: "denied", reason: "no_authorizer" }`, no model call. Fails while the fabricated identity remains.
    - `signed_webhook_still_admits`: with `webhookSecret` and the right header, an authorized sender's update runs one turn.
    - `forged_webhook_with_authorize_but_no_secret_is_refused`: `authorize` set, no secret → `401`.
    - `bun run --filter @arnilo/prism-agent test` stays green (headless approval scenario).
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a default (open → refused), a new error code, a new denial reason
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: the overview sentence, the Telegram and Signal examples, a "Configuration" note that `authorize` is required for `connectTelegram`/`connectSignal` and `webhookSecret` for `handle(Request)`
      - `CHANGELOG.md`: `## [Unreleased]`, Security (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 2: The binding follows the session's leaf after every run, and a stale leaf heals
  - Acceptance Criteria:
    - Functional:
      - Scenario (probes `p1-approval-leaf.ts`, `p2-cancel-suspended.ts`): an agent with `askEveryTool()`; turn 1 completes; turn 2 calls a tool and suspends; the user clicks Allow (or sends `/cancel`); turns 3, 4 and 5 each reply `Request failed: session append conflict: expected parent entry_… does not match current leaf entry_…` until `/new`. Only a suspension on the first turn worked, which is the case the tests covered.
      - `runTurn` sets `route.leafId = session.leafId` after every `session.run` outcome, suspended included, and in its `catch` when a session was opened (`runtime-turn.ts:535-612`), then persists the binding as today.
      - `resumeSuspended` sets `route.leafId = session.leafId` after the resume stream ends, whatever the status (succeeded, denied, failed, cancelled, suspended again), before `persistBinding` (`:304-363`).
      - The `/cancel` path (`action === "command"`, `:294-300`) opens `agent.session({ id })` for the bound session, reads `leafId`, and stores it before persisting. It still does not resume the run (no model call), as today.
      - A turn whose first append fails with a session append conflict that carries `currentLeafId` and is not `idempotencyDuplicate` (`isSessionAppendConflict`, `src/contracts-core/session.ts:691-693`; on a thrown error or on `result.error.code === SESSION_APPEND_CONFLICT_CODE`) adopts `currentLeafId`, persists the binding, and runs the turn once more at that leaf. A second conflict fails the turn as today. This repairs bindings that 0.14.x already persisted with a stale leaf.
      - A host-supplied `resolveBinding` leaf (`runtime-core.ts:300-311`) is still used for the binding's first turn.
    - Performance: No added store round trips on the normal path (`session.leafId` is in memory); `/cancel` opens one session; the retry happens only after a conflict, before any model call (the conflicting append is the run's first, the user message).
    - Code Quality: One `recordLeaf(route, session)` helper used by every path; no second resume implementation.
    - Security: The retry reuses the turn's authorization, ownership and principal; it never widens scope (`agent.session({ id, leafId })` still applies the agent's ownership check). An `idempotencyDuplicate` conflict is never retried, so a duplicated event cannot run twice.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-turn.ts:266-388` (`resumeSuspended`), `:490-612` (`runTurn`), `:649-667` (`startResume`)
      - `packages/hosts/channels/src/runtime-admit.ts:150-180` (`/new` clears `leafId`; `/cancel` of a suspended run calls `startResume(..., "command")`)
      - `packages/hosts/channels/src/runtime-core.ts:300-366` (`resolveBinding`, `hydrateRoute`, `persistBinding`: `leafId` round-trips through the binding record)
      - `src/agent-session/session.ts:332-334` (`Session.leafId` getter), `src/contracts-core/session.ts:675-693` (`SessionAppendConflictError`, `currentLeafId`, `idempotencyDuplicate`)
      - `docs/migration.md:112-117` (re-opening at a saved leaf is a tip-checked writer; "Retry it; it reads the real tip")
    - Options Considered:
      - Stop pinning a leaf unless `resolveBinding` supplied one — rejected: it drops the documented `ChannelBinding.leafId` contract (`types.ts:158-162`) for hosts that map a conversation to a branch, and it does not repair bindings already persisted with a stale leaf.
      - Resume the run with `reject_once` on `/cancel` — rejected: it would call the model again after the user asked to stop; the current "will not continue" reply is kept.
    - Chosen Approach:
      - Record the session's leaf after every path, and treat a tip conflict at the first append as the documented retry case.
    - API Notes and Examples:
      ```ts
      function recordLeaf(route: RouteState, session: Session): void {
        if (session.leafId !== undefined) route.leafId = session.leafId;
      }
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/runtime-turn.ts`
      - `packages/hosts/channels/src/__tests__/runtime.test.ts`, `packages/hosts/channels/src/__tests__/recovery.test.ts` (persisted stale binding)
      - `packages/hosts/channels/README.md` (durable journal paragraph), `CHANGELOG.md`
    - References:
      - `hosts-channels-evals CH-1`; probes `p1-approval-leaf.ts`, `p2-cancel-suspended.ts`; plan 230 Task 2 (tip check)
  - Test Cases to Write:
    - `turns_after_an_approved_suspension_succeed` (probe `p1`): turns 3–5 reply `answer-N`. Fails without the resume leaf update.
    - `turns_after_cancelling_a_suspension_succeed` (probe `p2`).
    - `turns_after_a_denied_suspension_succeed`.
    - `stale_persisted_binding_heals_on_the_next_turn`: a checkpoint store holding a binding whose `leafId` is behind the session tip (as 0.14.x wrote it); a fresh runtime's next turn succeeds and the stored binding's `leafId` equals the new tip. Fails without the conflict retry.
    - `idempotency_duplicate_is_not_retried`.
    - `resolve_binding_leaf_is_used_for_the_first_turn`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — conversations no longer break after approvals; a stale stored leaf is repaired
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: "Durable journal" bullet (the binding's leaf follows the session; one retry on a stale leaf)
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 3: A preview turn whose run rejects before emitting settles instead of hanging
  - Acceptance Criteria:
    - Functional:
      - `runWithPreview` (`runtime-turn.ts:469-488`) takes the subscription's iterator, attaches `runPromise.then(close, close)` that calls the iterator's `return()`, and only then iterates; after the loop it returns `await runPromise`. A run that rejects before its first event ends the loop, and the rejection reaches `runTurn`'s `catch` (failure notice, `runtime_error`, slot released).
      - The run promise has a handler attached before any `await`, so its rejection is never unhandled.
      - Scenario (probe `p3-preview-hang.ts`): `onAssistantDelta` set and a `resolveBinding` mapping every user of a thread to one session id; alice's turn completes; bob's turn hits a scope mismatch (`SessionNotFoundError`) before emitting. Before: bob gets no reply, `drain({ deadlineMs: 2000 })` does not settle, `diagnostics().active` stays 1 (one of 4 `maxActiveSessions` slots leaked), and the rejection is unhandled. Without previews the same input already gave a failure notice. After: bob gets the failure notice and `drain()` settles with `active: 0`.
    - Performance: n/a — one promise handler per preview turn.
    - Code Quality: The kernel's `ownedStream` (`src/agent-session/session.ts:960-985`) is the model: settle the run, close the subscriber.
    - Security: n/a — no trust boundary changes; the failure notice keeps its current redaction.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-turn.ts:464-488, 550-566, 603-611`
      - `src/agent-session/session.ts:960-985` (`ownedStream`: `start(runOptions).finally(() => subscriber.close())`), `packages/hosts/evals/src/scenario-runner.ts:87-108` (`collectWhileRunning`, the same guard)
      - Probe `p3-preview-hang.ts` (scenario above)
    - Options Considered:
      - Use `session.stream` — rejected: it yields events but not the `RunResult` (`status`, `pending`, `leafId`, `error`) that `runTurn` needs.
      - A timeout on the preview loop — rejected: it would cut long legitimate runs and does not fix the leak.
    - Chosen Approach:
      - Close the run-scoped subscription when the run settles, as the kernel and evals do.
    - API Notes and Examples:
      ```ts
      const iterator = session.subscribe()[Symbol.asyncIterator]();
      const settled = runPromise.then(() => iterator.return?.(), () => iterator.return?.());
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/runtime-turn.ts`
      - `packages/hosts/channels/src/__tests__/runtime.test.ts`
      - `CHANGELOG.md`
    - References:
      - `hosts-channels-evals CH-2`; probe `p3-preview-hang.ts`
  - Test Cases to Write:
    - `preview_turn_with_preflight_rejection_settles` (the probe): bob gets one failure notice, `drain()` resolves within the deadline, `diagnostics().active === 0`, no unhandled rejection (a `process.on("unhandledRejection")` spy stays empty). Fails with the current loop.
    - `preview_turn_still_streams_deltas`: a normal run still calls `onAssistantDelta` with cumulative text and returns the `RunResult`.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — a hang becomes a failure notice
    - Docs pages to create/edit:
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
      - `packages/hosts/channels/README.md`: none — the preview contract is unchanged
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 4: Idle routes are evicted, so new conversations are not refused for capacity
  - Acceptance Criteria:
    - Functional:
      - A route is evictable when it is idle (`queue` empty, no `active` turn, not `pumping`, not `resuming`, not `suspended`, no held `lease`) and its state can be rebuilt: a journal is configured and the route is `hydrated` (its binding record holds `sessionId`, `leafId`, `generation`, `suspended`), or no journal is configured, `generation === 0`, and the runtime has no `resolveBinding` (its session id is re-derived from the event).
      - `ensureRoute` moves a found route to the most-recent end of the map. When the map holds `maxRoutes` routes, it evicts the least-recently-used evictable route before creating the new one; it answers `capacity` only when no route is evictable.
      - Scenario (probe `p4-routes.ts` first block): one Slack top-level `@mention` per iteration, each with `threadId` = its own `ts` (`slack.ts:212`), so each mention is a new route; every turn is drained before the next. Before: mention #1001 is denied `capacity` although all 1,000 earlier turns had finished; Slack then gets `503` for every event and Discord and Signal drop silently. After: 1,005 mentions are all accepted, the map never exceeds `maxRoutes`, and a later message in an evicted thread rehydrates its binding (same session id).
      - `maxRoutes` keeps its meaning as the bound on routes held in memory; the README (which does not describe it today) gains one sentence saying idle routes are evicted and `capacity` means every route is busy.
    - Performance: Eviction scans from the least-recently-used end and stops at the first evictable route; worst case one pass over `maxRoutes` (1,000) when every route is busy.
    - Code Quality: Map-order LRU (delete and re-set on use); no timer and no new option.
    - Security: An evicted route keeps no approval state in memory (suspended routes are never evicted); a rehydrated route goes through the same `authorize` and ownership checks as a new one.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/channels/src/runtime-core.ts:173-226` (`recentEvents`, `ensureRoute`, `findRoute`), `:300-366` (`resolveBinding`, `hydrateRoute`, `persistBinding`)
      - `packages/hosts/channels/src/runtime-turn.ts:614-643` (`pumpRoute`, `scheduleRoute`: an idle route releases its lease)
      - `packages/hosts/channels/src/limits.ts:11` (`maxRoutes: 1_000`), `packages/hosts/channels/src/slack.ts:212`
      - `telegram.ts:1189`, `slack.ts:798`, `discord.ts:813` (every `connect*` defaults to a memory checkpoint store, so connect-made runtimes always have a journal)
      - Probe `p4-routes.ts` first block (scenario above)
    - Options Considered:
      - Count only busy routes against `maxRoutes` and never evict — rejected: memory grows without bound with distinct conversation keys.
      - Evict every idle route — rejected: without a journal, a route after `/new` (`generation > 0`) or with a host `resolveBinding` would come back bound to a different session.
      - An idle TTL timer — rejected: adds a timer and an option; eviction on demand is enough to keep admission working.
    - Chosen Approach:
      - On-demand LRU eviction of idle routes whose state is durable or derivable.
    - API Notes and Examples:
      ```ts
      // ensureRoute: hit → routes.delete(key); routes.set(key, route); miss at cap → evictOneIdleRoute() ?? deny("capacity")
      ```
    - Files to Create/Edit:
      - `packages/hosts/channels/src/runtime-core.ts`
      - `packages/hosts/channels/src/__tests__/runtime.test.ts`
      - `packages/hosts/channels/README.md` (`maxRoutes` sentence near the "Acknowledgement" bullets, which already name `capacity`), `CHANGELOG.md`
    - References:
      - `hosts-channels-evals CH-3`; probe `p4-routes.ts` (routes block)
  - Test Cases to Write:
    - `mention_1001_is_admitted_after_earlier_turns_finish` (the probe, with `maxRoutes` lowered to 10 and 15 mentions to keep it fast, plus one run at the default 1,000 in the same file): every admission `accepted`. Fails with no eviction.
    - `evicted_route_rehydrates_its_binding`: a second message in the first thread after its route was evicted runs in the same session id.
    - `busy_and_suspended_routes_are_not_evicted`: with every route busy or suspended, the next new key is denied `capacity`.
    - `route_after_new_is_not_evicted_without_a_journal`: `generation > 0`, no checkpoints → kept.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — `capacity` denials only when routes are busy
    - Docs pages to create/edit:
      - `packages/hosts/channels/README.md`: the `maxRoutes` sentence
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

- [ ] Task 5: The eval gate fails on failed and aborted experiments and counts items without a run result
  - Acceptance Criteria:
    - Functional:
      - For an experiment report, `assertEvaluationThreshold` adds the failure `experiment status <status>` unless `report.status === "succeeded"` or `thresholds.allowIncomplete === true`.
      - New thresholds: `maximumFailedItems` (integer ≥ 0, default 0) — items in `report.items` with no `result` (the run threw before a `RunResult`, or never started because of an abort); `minimumScoredItems` (integer ≥ 0, opt-in) — items with at least one `scored` evaluation record. Invalid values throw `EvalThresholdError` (`ERR_PRISM_EVAL_THRESHOLD`) like the existing ones.
      - `runExperiment`'s aggregate gains `failedItemCount` (optional in `ExperimentAggregate` so externally built score-only reports stay valid); the gate counts from `report.items`, so it works for those reports too.
      - Comparison reports are unchanged here (`hosts-channels-evals EV-2`, forfeits, is plan 263's).
      - Scenario (probe `e1-gate.ts`): (a) 10 items, the agent factory throws for 5 of them before a `RunResult`: `status: "failed"`, `failedCount: 0`, `macroMean: 1`, a Wilson interval over the 5 survivors; `assertEvaluationThreshold(a, { minimumMacroMean: 0.95, minimumByScorer: { exact: 0.95 }, minimumLowerBound: { exact: 0.5 } })` passed. (b) the run is aborted after 2 of 10 items (a CI timeout): `status: "aborted"`, mean 1 over 2 items; the gate passed. After: both throw, naming the status and `failed items 5 > 0` (a) or `failed items 8 > 0` (b).
      - The reference host's gates (`apps/prism-agent/src/evals/suite.ts:428-446`, `apps/prism-agent/evals/live.test.ts:90`) keep passing on succeeded reports, and `apps/prism-agent/evals/baseline.json` is not rewritten.
    - Performance: One pass over `report.items` per gate call.
    - Code Quality: The new checks sit with the existing ones in `threshold.ts`; the opt-out is one boolean, no per-status list.
    - Security: n/a — the gate's inputs are the host's own reports; the change is fail-closed by default.
  - Approach:
    - Documentation Reviewed:
      - `packages/hosts/evals/src/threshold.ts:15-103`; `packages/hosts/evals/src/experiment.ts:25-32` (aggregate over scored records only), `:120-126` (`failedCount` is failed scorer records), `:440-480` (settle-all: unstarted items get an error and no result), `:506-530` (`status`)
      - `packages/hosts/evals/src/types.ts:315-355` (`ExperimentAggregate`, `ExperimentReport.status`), `:557-587` (`EvaluationThresholds`)
      - `packages/hosts/evals/README.md:225-229, 384` (gate description)
      - Probe `e1-gate.ts` (scenario above); its statistics checks matched hand-computed values and need no change.
    - Options Considered:
      - Fail only on `status` — rejected: with `allowIncomplete: true` a host still needs a bound on how many items are missing, and `minimumScoredItems` guards a gate against a tiny surviving sample; counting items without a run result is the direct measure both probe cases need.
      - Count failed items inside `macroMean` as zeros — rejected: it mixes infrastructure failures into the quality score, which is `EV-2`'s problem in reverse.
    - Chosen Approach:
      - Status check with an explicit opt-out, plus item-level failure and coverage thresholds with a fail-closed default.
    - API Notes and Examples:
      ```ts
      assertEvaluationThreshold(report, { minimumMacroMean: 0.95, minimumScoredItems: 10 });            // throws on (a) and (b)
      assertEvaluationThreshold(report, { allowIncomplete: true, maximumFailedItems: 2, minimumScoredItems: 8 });
      ```
    - Files to Create/Edit:
      - `packages/hosts/evals/src/threshold.ts`, `packages/hosts/evals/src/experiment.ts`, `packages/hosts/evals/src/types.ts`
      - `packages/hosts/evals/src/__tests__/evals.test.ts` (gate cases)
      - `scripts/compat-baseline/arnilo__prism-hosts.txt` (additive threshold fields and aggregate field): `bun scripts/release.mjs gate --update-baseline`, diff in the task note
      - `packages/hosts/host-builder/data/api.json` (regenerated)
      - `packages/hosts/evals/README.md`, `apps/prism-agent/README.md:394-405` (gate example, if it states which failures the gate catches), `CHANGELOG.md`
    - References:
      - `hosts-channels-evals EV-1`; probe `e1-gate.ts`
  - Test Cases to Write:
    - `gate_fails_when_runs_throw_before_a_result` (probe part a): throws `ERR_PRISM_EVAL_THRESHOLD` naming `experiment status failed` and `failed items 5 > 0`. Fails on the current gate.
    - `gate_fails_on_an_aborted_experiment` (probe part b).
    - `allow_incomplete_with_bounded_failed_items_passes`: `allowIncomplete: true, maximumFailedItems: 5` passes (a); `maximumFailedItems: 4` fails.
    - `minimum_scored_items_guards_a_small_sample`.
    - `external_score_only_report_without_failed_item_count_is_gated_from_items`.
    - `invalid_item_thresholds_throw`.
    - `bun run --filter @arnilo/prism-agent test` (host eval gate) stays green and `baseline.json` is unchanged.
  - Documentation/Wiki Assessment:
    - Public API or behavior impacted: yes — the gate fails where it passed; new threshold fields; an aggregate field
    - Docs pages to create/edit:
      - `packages/hosts/evals/README.md`: the threshold list (`:384`) and the CI gating section
      - `CHANGELOG.md`: `## [Unreleased]`, Fixed (behavior-changing)
    - `docs/index.md` update: no
    - Documentation structure reference: `.agents/skills/create-plan/references/prism-wiki.md`

## Verification (whole plan)

- `bun run build:core`
- `bun run typecheck`
- `bun run --filter @arnilo/prism-hosts test`
- `bun run --filter @arnilo/prism-agent test`
- `bun scripts/host-builder-index.mjs --check`
- `bun test --timeout=0 src/__tests__/docs.test.ts`
- `env -u CLAUDECODE bun run test`
- `bun scripts/release.mjs gate`

## Compromises Made

- To be filled after tasks are completed and tests pass.

## Further Actions

- To be filled after task completion with improvements, rationale, and priority.
